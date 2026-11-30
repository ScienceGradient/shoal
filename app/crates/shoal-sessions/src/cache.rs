//! `TranscriptCache`, the cache of parsed sessions.
//!
//! Opening the same session again (switching back to it, fetching the whole text after a streamed read, copying a
//! whole passage) does not have to parse it again. A hit needs the same condition as `FileParseCache`: the source's
//! `(mtime, len)` has not changed. LRU eviction keeps the cache within 8 sessions and about 96MB in total (estimated
//! from the serialized length).

use std::collections::VecDeque;
use std::fs;
use std::io;
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::SystemTime;

use super::content::{SourceLocation, ValidatedSource, GROK_CHAT_HISTORY};
use super::model::{EventKind, SessionBlock, SessionMessage, ToolStatus, TurnIndex};

/// Maximum number of sessions kept in the cache
pub const MAX_ENTRIES: usize = 8;
/// Upper limit on the total serialized bytes of all sessions in the cache
pub const MAX_TOTAL_BYTES: usize = 96 * 1024 * 1024;
/// Maximum number of characters of a preview in the question index
const QUESTION_PREVIEW_CHARS: usize = 80;

/// The result of one complete parse.
#[derive(Debug, Default)]
pub struct Transcript {
    pub messages: Vec<SessionMessage>,
    pub turns: Vec<TurnIndex>,
    /// Bytes of all messages once serialized (used to estimate the cache's size and for `Done.payload_bytes`)
    pub approx_bytes: usize,
    /// Bytes of each message once serialized; streaming cuts its chunks by these, so nothing is serialized twice
    pub message_bytes: Vec<usize>,
}

impl Transcript {
    pub fn new(messages: Vec<SessionMessage>) -> Self {
        let message_bytes: Vec<usize> = messages
            .iter()
            .map(|message| serde_json::to_vec(message).map(|v| v.len()).unwrap_or(0))
            .collect();
        let approx_bytes = message_bytes.iter().sum();
        let turns = build_turns(&messages);
        Self {
            messages,
            turns,
            approx_bytes,
            message_bytes,
        }
    }
}

/// A source's fingerprint: modified time + length. A directory / SQLite source takes a value combined from several
/// files.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Fingerprint {
    pub modified: Option<SystemTime>,
    pub len: u64,
}

impl Fingerprint {
    fn of_metadata(meta: &fs::Metadata) -> Self {
        Self {
            modified: meta.modified().ok(),
            len: meta.len(),
        }
    }

    /// Merge another file in: take the newer mtime and add up the lengths
    fn merge(&mut self, other: Fingerprint) {
        self.modified = match (self.modified, other.modified) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (a, b) => a.or(b),
        };
        self.len = self.len.wrapping_add(other.len);
    }
}

/// Compute a source's fingerprint.
///
/// - Regular file: its own mtime / len
/// - Directory (OpenCode's legacy message directory): the directory itself + its first-level entries; adding, removing
///   or rewriting an entry changes the fingerprint
/// - SQLite: the database file + the `-wal` file (in WAL mode a new write lands in the wal first, and the main
///   database's mtime does not change)
pub fn fingerprint(location: &SourceLocation) -> io::Result<Fingerprint> {
    match location {
        SourceLocation::Path { path, .. } => {
            let meta = fs::metadata(path)?;
            let mut fp = Fingerprint::of_metadata(&meta);
            if meta.is_dir() {
                for entry in fs::read_dir(path)?.flatten() {
                    if let Ok(child) = entry.metadata() {
                        fp.merge(Fingerprint::of_metadata(&child));
                        // Count the entries too, so that "remove one, add one of the same size" does not leave
                        // the fingerprint unchanged
                        fp.len = fp.len.wrapping_add(1);
                    }
                }
            }
            Ok(fp)
        }
        SourceLocation::Sqlite { db, .. } => {
            let mut fp = Fingerprint::of_metadata(&fs::metadata(db)?);
            if let Some(wal) = sqlite_wal_path(db) {
                if let Ok(meta) = fs::metadata(wal) {
                    fp.merge(Fingerprint::of_metadata(&meta));
                }
            }
            Ok(fp)
        }
    }
}

/// A session source's fingerprint: [`fingerprint`], plus the cases where "the transcript is not inside sourcePath".
///
/// - Grok Build's sourcePath is `summary.json` and the transcript is in `chat_history.jsonl` in the same directory,
///   while `summary.json` is rewritten only when a turn ends: looking at it alone, a refresh in the middle of a turn
///   would hit the old cache.
/// - The sourcePath of OpenCode's legacy storage is `storage/message/{sessionID}/` and the transcript is under
///   `storage/part/{messageID}/`; streaming output rewrites only the part files and leaves the message files alone.
pub fn source_fingerprint(source: &ValidatedSource) -> io::Result<Fingerprint> {
    let mut fp = fingerprint(&source.location)?;
    let SourceLocation::Path { path, .. } = &source.location else {
        return Ok(fp);
    };
    match source.provider_id.as_str() {
        "grokbuild" => {
            let history = path.with_file_name(GROK_CHAT_HISTORY);
            if let Ok(meta) = fs::metadata(&history) {
                fp.merge(Fingerprint::of_metadata(&meta));
            }
        }
        "opencode" if path.is_dir() => merge_opencode_parts(path, &mut fp),
        _ => {}
    }
    Ok(fp)
}

/// Merge the `storage/part/{messageID}/` directories and the part files in them into the fingerprint.
/// A message file's name is just `{messageID}.json`; the directory is found by file name, so no JSON has to be read
/// to compute the fingerprint.
fn merge_opencode_parts(message_dir: &Path, fp: &mut Fingerprint) {
    let Some(part_root) = message_dir
        .parent()
        .and_then(Path::parent)
        .map(|storage| storage.join("part"))
    else {
        return;
    };
    let Ok(messages) = fs::read_dir(message_dir) else {
        return;
    };
    for message in messages.flatten() {
        let path = message.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
            continue;
        }
        let Some(message_id) = path.file_stem() else {
            continue;
        };
        let part_dir = part_root.join(message_id);
        let Ok(meta) = fs::metadata(&part_dir) else {
            continue;
        };
        fp.merge(Fingerprint::of_metadata(&meta));
        let Ok(parts) = fs::read_dir(&part_dir) else {
            continue;
        };
        for part in parts.flatten() {
            if let Ok(child) = part.metadata() {
                fp.merge(Fingerprint::of_metadata(&child));
                fp.len = fp.len.wrapping_add(1);
            }
        }
    }
}

fn sqlite_wal_path(db: &Path) -> Option<std::path::PathBuf> {
    let name = db.file_name()?.to_string_lossy().into_owned();
    Some(db.with_file_name(format!("{name}-wal")))
}

/// Cache key: (provider_id, sourcePath). sourcePath is the original value the page sent, the same one deletion uses.
pub type CacheKey = (String, String);

struct Entry {
    key: CacheKey,
    fingerprint: Fingerprint,
    transcript: Arc<Transcript>,
}

/// An LRU cache that judges freshness by `(mtime, len)`; the back of the queue is the most recently used.
pub struct TranscriptCache {
    entries: Mutex<VecDeque<Entry>>,
    max_entries: usize,
    max_bytes: usize,
}

impl TranscriptCache {
    pub fn new(max_entries: usize, max_bytes: usize) -> Self {
        Self {
            entries: Mutex::new(VecDeque::new()),
            max_entries,
            max_bytes,
        }
    }

    fn lock(&self) -> MutexGuard<'_, VecDeque<Entry>> {
        // When the lock is poisoned (a panic while it was last held), drop the old cache and start over
        self.entries.lock().unwrap_or_else(|poisoned| {
            let mut guard = poisoned.into_inner();
            guard.clear();
            guard
        })
    }

    /// When the fingerprint matches, return the cached transcript and move it to the back of the queue; when it does
    /// not match, remove the stale entry along the way.
    pub fn get(&self, key: &CacheKey, fingerprint: Fingerprint) -> Option<Arc<Transcript>> {
        let mut entries = self.lock();
        let index = entries.iter().position(|entry| &entry.key == key)?;
        let entry = entries.remove(index)?;
        if entry.fingerprint != fingerprint {
            return None;
        }
        let transcript = Arc::clone(&entry.transcript);
        entries.push_back(entry);
        Some(transcript)
    }

    /// Insert (replacing the old value under the same key), then evict from the front of the queue down to the entry
    /// count and byte limits.
    /// A single session that is over the byte limit by itself is not cached.
    pub fn insert(&self, key: CacheKey, fingerprint: Fingerprint, transcript: Arc<Transcript>) {
        let mut entries = self.lock();
        entries.retain(|entry| entry.key != key);
        if transcript.approx_bytes > self.max_bytes || self.max_entries == 0 {
            return;
        }
        entries.push_back(Entry {
            key,
            fingerprint,
            transcript,
        });
        let mut total: usize = entries.iter().map(|e| e.transcript.approx_bytes).sum();
        while entries.len() > self.max_entries || total > self.max_bytes {
            match entries.pop_front() {
                Some(evicted) => total -= evicted.transcript.approx_bytes,
                None => break,
            }
        }
    }

    /// On a hit, return `(cached, true)`; otherwise call `load` to parse, insert the result and return
    /// `(new value, false)`.
    /// Parsing runs outside the lock: opening the same session concurrently may parse it one extra time, but the
    /// callers do not block each other.
    pub fn get_or_load<F>(
        &self,
        key: CacheKey,
        fingerprint: Fingerprint,
        load: F,
    ) -> Result<(Arc<Transcript>, bool), String>
    where
        F: FnOnce() -> Result<Transcript, String>,
    {
        if let Some(hit) = self.get(&key, fingerprint) {
            return Ok((hit, true));
        }
        let transcript = Arc::new(load()?);
        self.insert(key, fingerprint, Arc::clone(&transcript));
        Ok((transcript, false))
    }

    pub fn remove(&self, provider_id: &str, source_path: &str) {
        self.lock()
            .retain(|entry| !(entry.key.0 == provider_id && entry.key.1 == source_path));
    }

    #[cfg(test)]
    fn keys(&self) -> Vec<String> {
        self.lock().iter().map(|e| e.key.1.clone()).collect()
    }
}

static GLOBAL: LazyLock<TranscriptCache> =
    LazyLock::new(|| TranscriptCache::new(MAX_ENTRIES, MAX_TOTAL_BYTES));

/// The cache shared by the whole process
pub fn global() -> &'static TranscriptCache {
    &GLOBAL
}

// Streaming chunks (§5.1)

/// Upper limit on the serialized bytes of one `Messages` chunk
pub const CHUNK_MAX_BYTES: usize = 256 * 1024;
/// Upper limit on the number of messages in one `Messages` chunk
pub const CHUNK_MAX_MESSAGES: usize = 150;

/// Cut chunks of ≤ 256KB or ≤ 150 messages and return each chunk's `[start, end)`. A single message over the byte
/// limit takes a chunk to itself.
pub fn chunk_ranges(message_bytes: &[usize]) -> Vec<(usize, usize)> {
    let mut ranges = Vec::new();
    let mut start = 0;
    let mut bytes = 0;
    for (i, size) in message_bytes.iter().enumerate() {
        let count = i - start;
        if count > 0 && (count >= CHUNK_MAX_MESSAGES || bytes + size > CHUNK_MAX_BYTES) {
            ranges.push((start, i));
            start = i;
            bytes = 0;
        }
        bytes += size;
    }
    if start < message_bytes.len() {
        ranges.push((start, message_bytes.len()));
    }
    ranges
}

/// Build the question index from the message list (§3.4 / §6.2).
///
/// - Turn key: a message's own `turn_id` is used directly when it has one; otherwise each non-injected user message
///   with content starts a new turn `t{n}`, and whatever comes before the first question goes to `t0`
/// - `question_preview`: the turn's first non-injected user message, ≤ 80 characters after whitespace is collapsed
/// - A turn that holds only injected content is left out of the index
pub fn build_turns(messages: &[SessionMessage]) -> Vec<TurnIndex> {
    struct Building {
        index: TurnIndex,
        has_visible: bool,
        reply_pending: bool,
    }

    let mut turns: Vec<Building> = Vec::new();
    let mut generated = 0usize;
    let mut current_key: Option<String> = None;

    for (i, message) in messages.iter().enumerate() {
        let is_question = message.role == "user" && !message.injected && !message.is_empty();
        let key = match &message.turn_id {
            Some(turn_id) => turn_id.clone(),
            None if is_question => {
                generated += 1;
                format!("t{generated}")
            }
            None => current_key.clone().unwrap_or_else(|| "t0".to_string()),
        };

        if current_key.as_deref() != Some(key.as_str()) || turns.is_empty() {
            turns.push(Building {
                index: TurnIndex {
                    turn_id: key.clone(),
                    first_message_index: i,
                    last_message_index: i,
                    question_preview: String::new(),
                    ts: None,
                    step_count: 0,
                    error_count: 0,
                    has_final_reply: false,
                    aborted: false,
                },
                has_visible: false,
                reply_pending: false,
            });
            current_key = Some(key);
        }

        let Some(turn) = turns.last_mut() else {
            continue;
        };
        turn.index.last_message_index = i;
        if !message.injected {
            turn.has_visible = true;
        }
        if is_question && turn.index.question_preview.is_empty() {
            turn.index.question_preview = question_preview(message);
            turn.index.ts = message.ts;
        }

        for block in &message.blocks {
            match block {
                SessionBlock::ToolCall { .. } => {
                    turn.index.step_count += 1;
                    turn.reply_pending = false;
                }
                SessionBlock::ToolResult { status, .. } if *status == ToolStatus::Error => {
                    turn.index.error_count += 1;
                }
                SessionBlock::Text { text, .. }
                    if message.role == "assistant" && !text.trim().is_empty() =>
                {
                    turn.reply_pending = true;
                }
                SessionBlock::Event {
                    kind: EventKind::Aborted,
                    ..
                } => turn.index.aborted = true,
                _ => {}
            }
        }
        // Old parsers (no blocks): an assistant's non-tool text counts as a reply
        if message.blocks.is_empty() && message.role == "assistant" {
            let content = message.content.trim();
            if content.starts_with("[Tool:") {
                turn.reply_pending = false;
            } else if !content.is_empty() {
                turn.reply_pending = true;
            }
        }
        turn.index.has_final_reply = turn.reply_pending;
    }

    turns
        .into_iter()
        .filter(|turn| turn.has_visible)
        .map(|turn| turn.index)
        .collect()
}

fn question_preview(message: &SessionMessage) -> String {
    let text_blocks: Vec<&str> = message
        .blocks
        .iter()
        .filter_map(|block| match block {
            SessionBlock::Text { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    let source = if text_blocks.is_empty() {
        message.content.clone()
    } else {
        text_blocks.join(" ")
    };
    let collapsed = source.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() <= QUESTION_PREVIEW_CHARS {
        return collapsed;
    }
    let mut out: String = collapsed.chars().take(QUESTION_PREVIEW_CHARS - 1).collect();
    out.push('…');
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{ToolKind, ToolStatus};
    use std::time::Duration;
    use tempfile::tempdir;

    fn transcript_of_bytes(bytes: usize) -> Transcript {
        Transcript {
            approx_bytes: bytes,
            ..Transcript::default()
        }
    }

    fn key(name: &str) -> CacheKey {
        ("claude".to_string(), name.to_string())
    }

    fn fp(len: u64) -> Fingerprint {
        Fingerprint {
            modified: Some(SystemTime::UNIX_EPOCH),
            len,
        }
    }

    #[test]
    fn chunk_ranges_split_by_count_and_bytes() {
        assert!(chunk_ranges(&[]).is_empty());

        let ranges = chunk_ranges(&vec![10; 320]);
        assert_eq!(ranges, vec![(0, 150), (150, 300), (300, 320)]);

        let big = CHUNK_MAX_BYTES;
        let ranges = chunk_ranges(&[100, big, 100, big / 2, big / 2, 1]);
        assert_eq!(ranges, vec![(0, 1), (1, 2), (2, 4), (4, 6)]);
    }

    /// Review #7825: in the middle of a turn Grok only appends to chat_history.jsonl and summary.json does not change,
    /// yet the fingerprint must change; other providers are not affected
    /// OpenCode's legacy storage: streaming output rewrites only the files under `part/{messageID}/` and the message
    /// directory does not change, yet the fingerprint must change
    #[test]
    fn opencode_legacy_fingerprint_follows_part_files() {
        let dir = tempdir().unwrap();
        let storage = dir.path().join("storage");
        let message_dir = storage.join("message").join("ses_1");
        let part_dir = storage.join("part").join("msg_1");
        std::fs::create_dir_all(&message_dir).unwrap();
        std::fs::create_dir_all(&part_dir).unwrap();
        std::fs::write(message_dir.join("msg_1.json"), "{\"id\":\"msg_1\"}").unwrap();
        let part = part_dir.join("prt_1.json");
        std::fs::write(&part, "{\"text\":\"a\"}").unwrap();
        let source = ValidatedSource {
            provider_id: "opencode".to_string(),
            raw: message_dir.to_string_lossy().into_owned(),
            location: SourceLocation::Path {
                path: message_dir.clone(),
                root: storage.clone(),
            },
        };

        let before = source_fingerprint(&source).unwrap();
        assert_ne!(
            before,
            fingerprint(&source.location).unwrap(),
            "part 应计入指纹"
        );

        // The same part file grows longer
        std::fs::write(&part, "{\"text\":\"ab\"}").unwrap();
        let grown = source_fingerprint(&source).unwrap();
        assert_ne!(grown, before);

        // A new part file is added
        std::fs::write(part_dir.join("prt_2.json"), "{}").unwrap();
        assert_ne!(source_fingerprint(&source).unwrap(), grown);
    }

    #[test]
    fn grok_fingerprint_follows_chat_history() {
        use std::io::Write;

        let dir = tempdir().unwrap();
        let summary = dir.path().join("summary.json");
        let history = dir.path().join(GROK_CHAT_HISTORY);
        std::fs::write(&summary, "{}").unwrap();
        std::fs::write(&history, "{\"role\":\"user\"}\n").unwrap();
        let source = |provider: &str| ValidatedSource {
            provider_id: provider.to_string(),
            raw: summary.to_string_lossy().into_owned(),
            location: SourceLocation::Path {
                path: summary.clone(),
                root: dir.path().to_path_buf(),
            },
        };

        let grok_before = source_fingerprint(&source("grokbuild")).unwrap();
        let other_before = source_fingerprint(&source("claude")).unwrap();
        std::fs::OpenOptions::new()
            .append(true)
            .open(&history)
            .unwrap()
            .write_all(b"{\"role\":\"assistant\"}\n")
            .unwrap();

        assert_ne!(
            source_fingerprint(&source("grokbuild")).unwrap(),
            grok_before
        );
        assert_eq!(source_fingerprint(&source("claude")).unwrap(), other_before);
    }

    #[test]
    fn cache_hits_until_file_mtime_changes() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("s.jsonl");
        std::fs::write(&path, "{}\n").unwrap();
        let location = SourceLocation::Path {
            path: path.clone(),
            root: dir.path().to_path_buf(),
        };
        let cache = TranscriptCache::new(MAX_ENTRIES, MAX_TOTAL_BYTES);
        let mut loads = 0;

        let first = fingerprint(&location).unwrap();
        let (_, cached) = cache
            .get_or_load(key("s"), first, || {
                loads += 1;
                Ok(Transcript::default())
            })
            .unwrap();
        assert!(!cached);

        let (_, cached) = cache
            .get_or_load(key("s"), fingerprint(&location).unwrap(), || {
                loads += 1;
                Ok(Transcript::default())
            })
            .unwrap();
        assert!(cached, "未变化的文件应命中缓存");

        // A change of mtime alone, with the length unchanged, must invalidate the entry too
        let file = std::fs::File::options().write(true).open(&path).unwrap();
        file.set_modified(SystemTime::now() + Duration::from_secs(60))
            .unwrap();
        drop(file);
        let changed = fingerprint(&location).unwrap();
        assert_ne!(changed, first);
        let (_, cached) = cache
            .get_or_load(key("s"), changed, || {
                loads += 1;
                Ok(Transcript::default())
            })
            .unwrap();
        assert!(!cached);
        assert_eq!(loads, 2);
    }

    #[test]
    fn load_error_is_not_cached() {
        let cache = TranscriptCache::new(MAX_ENTRIES, MAX_TOTAL_BYTES);
        let err = cache
            .get_or_load(key("bad"), fp(1), || Err("boom".to_string()))
            .unwrap_err();
        assert_eq!(err, "boom");
        assert!(cache.keys().is_empty());
    }

    #[test]
    fn lru_evicts_least_recently_used_by_count() {
        let cache = TranscriptCache::new(2, MAX_TOTAL_BYTES);
        cache.insert(key("a"), fp(1), Arc::new(transcript_of_bytes(1)));
        cache.insert(key("b"), fp(1), Arc::new(transcript_of_bytes(1)));
        // Access a, which makes b the least recently used
        assert!(cache.get(&key("a"), fp(1)).is_some());
        cache.insert(key("c"), fp(1), Arc::new(transcript_of_bytes(1)));
        assert_eq!(cache.keys(), vec!["a", "c"]);
    }

    #[test]
    fn lru_evicts_by_total_bytes_and_skips_oversized() {
        let cache = TranscriptCache::new(8, 100);
        cache.insert(key("a"), fp(1), Arc::new(transcript_of_bytes(60)));
        cache.insert(key("b"), fp(1), Arc::new(transcript_of_bytes(30)));
        cache.insert(key("c"), fp(1), Arc::new(transcript_of_bytes(30)));
        assert_eq!(cache.keys(), vec!["b", "c"]);

        cache.insert(key("huge"), fp(1), Arc::new(transcript_of_bytes(101)));
        assert_eq!(cache.keys(), vec!["b", "c"]);
    }

    #[test]
    fn remove_drops_entry() {
        let cache = TranscriptCache::new(8, 100);
        cache.insert(key("a"), fp(1), Arc::new(transcript_of_bytes(1)));
        cache.remove("claude", "a");
        assert!(cache.get(&key("a"), fp(1)).is_none());
    }

    #[test]
    fn sqlite_fingerprint_includes_wal() {
        let dir = tempdir().unwrap();
        let db = dir.path().join("state.db");
        std::fs::write(&db, "x").unwrap();
        let location = SourceLocation::Sqlite {
            db: db.clone(),
            session_id: "s".into(),
        };
        let before = fingerprint(&location).unwrap();
        std::fs::write(dir.path().join("state.db-wal"), "wal").unwrap();
        assert_ne!(fingerprint(&location).unwrap(), before);
    }

    fn text(role: &str, text: &str) -> SessionMessage {
        SessionMessage::from_blocks(role, None, vec![SessionBlock::text(text.to_string())])
    }

    fn tool_call(id: &str) -> SessionBlock {
        SessionBlock::ToolCall {
            id: id.to_string(),
            raw_name: "Bash".into(),
            kind: ToolKind::Shell,
            title: "ls".into(),
            detail: None,
            server: None,
            input_preview: String::new(),
            input_total_len: 0,
            input_full: None,
            diff: None,
            by_user: false,
        }
    }

    fn tool_result(id: &str, status: ToolStatus) -> SessionBlock {
        SessionBlock::ToolResult {
            call_id: id.to_string(),
            status,
            preview: "out".into(),
            total_len: 3,
            line_count: 1,
            truncated: false,
            full: None,
            exit_code: None,
            duration_ms: None,
            images: vec![],
            saved_path: None,
        }
    }

    #[test]
    fn build_turns_groups_by_question_and_counts_steps() {
        let mut injected = text("user", "# AGENTS.md instructions");
        injected.injected = true;
        let messages = vec![
            injected,
            text("user", "  first\n question  "),
            SessionMessage::from_blocks("assistant", None, vec![tool_call("c1")]),
            SessionMessage::from_blocks("tool", None, vec![tool_result("c1", ToolStatus::Error)]),
            text("assistant", "done"),
            text("user", &"x".repeat(200)),
            SessionMessage::from_blocks("assistant", None, vec![tool_call("c2")]),
            SessionMessage::from_blocks(
                "assistant",
                None,
                vec![SessionBlock::event(EventKind::Aborted, None, None)],
            ),
        ];

        let turns = build_turns(&messages);
        // t0, which holds only injected content, is left out of the index
        assert_eq!(turns.len(), 2);
        assert_eq!(turns[0].turn_id, "t1");
        assert_eq!(turns[0].question_preview, "first question");
        assert_eq!(
            (turns[0].first_message_index, turns[0].last_message_index),
            (1, 4)
        );
        assert_eq!(turns[0].step_count, 1);
        assert_eq!(turns[0].error_count, 1);
        assert!(turns[0].has_final_reply);
        assert!(!turns[0].aborted);

        assert_eq!(turns[1].question_preview.chars().count(), 80);
        assert!(turns[1].question_preview.ends_with('…'));
        assert!(!turns[1].has_final_reply);
        assert!(turns[1].aborted);
    }

    #[test]
    fn build_turns_prefers_native_turn_ids() {
        let mut q = text("user", "hi");
        q.turn_id = Some("turn-a".into());
        let mut a = text("assistant", "hello");
        a.turn_id = Some("turn-a".into());
        let mut q2 = text("user", "again");
        q2.turn_id = Some("turn-b".into());
        let turns = build_turns(&[q, a, q2]);
        assert_eq!(
            turns.iter().map(|t| t.turn_id.as_str()).collect::<Vec<_>>(),
            vec!["turn-a", "turn-b"]
        );
        assert!(turns[0].has_final_reply);
    }

    #[test]
    fn transcript_records_serialized_sizes() {
        let messages = vec![text("user", "hi"), text("assistant", "hello")];
        let expected: usize = messages
            .iter()
            .map(|m| serde_json::to_vec(m).unwrap().len())
            .sum();
        let transcript = Transcript::new(messages);
        assert_eq!(transcript.approx_bytes, expected);
        assert_eq!(transcript.message_bytes.len(), 2);
    }
}
