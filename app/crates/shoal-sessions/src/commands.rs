//! What the Sessions page and the reader ask for, each as a plain function that blocks while it reads.
//!
//! The shell gives each one a command of the same name and runs it off the main thread. Arguments and results keep
//! the shapes the page already sends and reads.

use std::fmt::Display;
use std::path::PathBuf;

use crate::cache::chunk_ranges;
use crate::content::{self, BlockContent};
use crate::model::{ContentRef, ImageRef, TranscriptChunk};
use crate::outside::OutsideSession;
use crate::{DeleteSessionOutcome, DeleteSessionRequest, SessionMessage, SessionMeta};

/// `list_sessions`: every session of every client, the latest first.
pub fn list_sessions() -> Vec<SessionMeta> {
    crate::scan_sessions()
}

/// `get_session_messages`: all of a session's messages at once, through the parse cache.
pub fn get_session_messages(
    provider_id: &str,
    source_path: &str,
) -> Result<Vec<SessionMessage>, String> {
    crate::load_transcript(provider_id, source_path)
        .map(|loaded| loaded.transcript.messages.clone())
}

/// `stream_session_messages`: a `Header`, then `Messages` in batches, then `Done`, each handed to `on_chunk`.
///
/// When the session cannot be read, an `Error` chunk goes out first and the same words come back as the error, so
/// the page may handle either.
pub fn stream_session_messages<E: Display>(
    provider_id: &str,
    source_path: &str,
    on_chunk: impl Fn(TranscriptChunk) -> Result<(), E>,
) -> Result<(), String> {
    let loaded = match crate::load_transcript(provider_id, source_path) {
        Ok(loaded) => loaded,
        Err(message) => {
            let _ = on_chunk(TranscriptChunk::Error {
                message: message.clone(),
            });
            return Err(message);
        }
    };
    let transcript = loaded.transcript;
    let send = |chunk: TranscriptChunk| {
        on_chunk(chunk).map_err(|e| format!("Failed to send session chunk: {e}"))
    };

    send(TranscriptChunk::Header {
        total: transcript.messages.len(),
        turns: transcript.turns.clone(),
        cached: loaded.cached,
        parse_ms: loaded.parse_ms,
    })?;
    for (start, end) in chunk_ranges(&transcript.message_bytes) {
        send(TranscriptChunk::Messages {
            start,
            messages: transcript.messages[start..end].to_vec(),
        })?;
    }
    send(TranscriptChunk::Done {
        payload_bytes: transcript.approx_bytes as u64,
    })
}

/// `get_session_block_content`: the whole text a [`ContentRef`] points at (a tool's output or arguments, thinking,
/// a diff), a page of at most 512K characters at a time.
pub fn get_session_block_content(
    provider_id: &str,
    source_path: &str,
    content_ref: &ContentRef,
    offset: Option<u32>,
    limit: Option<u32>,
) -> Result<BlockContent, String> {
    let source = content::validate_source(provider_id, source_path)?;
    let full = content::resolve_content_ref(&source, content_ref)?;
    Ok(content::paginate(&full, offset, limit))
}

/// `get_session_image`: an image's raw bytes; the page makes a Blob of them by `ImageRef.mediaType`.
pub fn get_session_image(
    provider_id: &str,
    source_path: &str,
    image: &ImageRef,
) -> Result<Vec<u8>, String> {
    let source = content::validate_source(provider_id, source_path)?;
    content::load_image(&source, image)
}

/// `reveal_session_path`: the checked path of a file or folder that exists, for the shell to show in the file
/// manager. Nothing is opened.
pub fn reveal_session_path(path: &str) -> Result<PathBuf, String> {
    content::resolve_reveal_path(path)
}

/// `delete_session`: removes one session the person chose on the Sessions page.
pub fn delete_session(
    provider_id: &str,
    session_id: &str,
    source_path: &str,
) -> Result<bool, String> {
    crate::delete_session(provider_id, session_id, source_path)
}

/// `delete_sessions`: removes several, and says for each whether it went.
pub fn delete_sessions(items: &[DeleteSessionRequest]) -> Vec<DeleteSessionOutcome> {
    crate::delete_sessions(items)
}

/// `shoal_outside_sessions`: the sessions of Claude Code and Codex at work outside the app, as of now.
pub fn shoal_outside_sessions() -> Vec<OutsideSession> {
    crate::outside::outside_sessions(chrono::Utc::now().timestamp_millis())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[test]
    #[serial_test::serial]
    fn a_session_streams_as_a_header_its_messages_and_done() {
        let _agent = crate::omp_config::test_support::TestAgentDir::new();
        // The variable would move Oh My Pi's sessions elsewhere; the tests that set it run one at a time with this one
        let moved = std::env::var_os("PI_CODING_AGENT_SESSION_DIR");
        std::env::remove_var("PI_CODING_AGENT_SESSION_DIR");
        let file = crate::providers::omp::session_roots()
            .remove(0)
            .join("project")
            .join("2026-10-10_s.jsonl");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        let line = |id: &str, parent: Option<&str>, role: &str, text: &str| serde_json::json!({"type":"message","id":id,"parentId":parent,"timestamp":"2026-10-10T18:00:01Z","message":{"role":role,"content":[{"type":"text","text":text}]}});
        std::fs::write(
            &file,
            format!(
                "{}\n{}\n{}\n",
                serde_json::json!({"type":"session","version":3,"id":"s","timestamp":"2026-10-10T18:00:00Z","cwd":"/repo"}),
                line("u1", None, "user", "Fix the build"),
                line("a1", Some("u1"), "assistant", "Done"),
            ),
        )
        .unwrap();
        let source = file.to_string_lossy();

        let chunks = RefCell::new(Vec::new());
        let streamed = stream_session_messages("omp", &source, |chunk| {
            chunks
                .borrow_mut()
                .push(serde_json::to_value(chunk).unwrap());
            Ok::<(), String>(())
        });
        let all = get_session_messages("omp", &source);
        if let Some(moved) = moved {
            std::env::set_var("PI_CODING_AGENT_SESSION_DIR", moved);
        }

        streamed.unwrap();
        let chunks = chunks.into_inner();
        let kinds: Vec<&str> = chunks.iter().map(|c| c["type"].as_str().unwrap()).collect();
        assert_eq!(kinds, ["header", "messages", "done"]);
        assert_eq!(chunks[0]["total"], 2);
        assert_eq!(chunks[1]["start"], 0);
        assert_eq!(
            chunks[1]["messages"][0]["blocks"][0]["text"],
            "Fix the build"
        );
        assert_eq!(chunks[1]["messages"][1]["blocks"][0]["text"], "Done");
        assert!(chunks[2]["payloadBytes"].as_u64().unwrap() > 0);
        assert_eq!(
            serde_json::to_value(all.unwrap()).unwrap(),
            chunks[1]["messages"]
        );
    }

    #[test]
    fn a_session_that_cannot_be_read_sends_an_error_chunk_and_the_same_words_back() {
        let chunks = RefCell::new(Vec::new());
        let error = stream_session_messages("no-such-client", "/nowhere", |chunk| {
            chunks
                .borrow_mut()
                .push(serde_json::to_value(chunk).unwrap());
            Ok::<(), String>(())
        })
        .unwrap_err();
        assert_eq!(
            chunks.into_inner(),
            vec![serde_json::json!({"type": "error", "message": error})]
        );
    }
}
