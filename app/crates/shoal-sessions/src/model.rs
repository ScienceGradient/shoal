//! The unified data model of the session reader page.
//!
//! Each provider's parser turns source records into [`SessionMessage`]: structured content goes in `blocks`, and
//! `content` is a plain-text projection derived from the blocks ([`project_content`]), which the old search / copy /
//! index logic goes on using. The page's types are in `src/types.ts`, and the fields on the two sides correspond one
//! to one; `tests/fixtures/sessions/*.messages.json` holds the contract examples the two sides share.

use serde::{Deserialize, Serialize, Serializer};

/// For the serialization rule see the hand-written [`Serialize`] implementation below: `content` is not sent when
/// there are blocks.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMessage {
    /// user | assistant | tool | system (the old values are kept; the page already has roleLabel)
    pub role: String,
    /// Plain-text projection (for the rule see [`project_content`]), used inside the back end (index previews and the
    /// like); it is not serialized when blocks is non-empty, as the page derives it from the blocks, and only an old
    /// back end (no blocks) relies on it as the fallback
    #[serde(default)]
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ts: Option<i64>,
    /// Source record id (Claude uuid / Codex payload.id / OpenCode message id / Pi entry id)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// Identifier shared by the messages of one turn: Codex turn_id; for the rest the parser generates `t{n}`,
    /// counting up at each user message
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    /// Injected content (AGENTS.md, environment_context, system-reminder, the developer role…)
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub injected: bool,
    /// Empty means the parser does not output structured content yet, and the page falls back on `content`
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub blocks: Vec<SessionBlock>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meta: Option<MessageMeta>,
}

/// Omits `content` when there are blocks (it is only a projection of the blocks, and in a large session it takes up
/// about a quarter of the payload).
impl Serialize for SessionMessage {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Wire<'a> {
            role: &'a str,
            #[serde(skip_serializing_if = "Option::is_none")]
            content: Option<&'a str>,
            #[serde(skip_serializing_if = "Option::is_none")]
            ts: Option<i64>,
            #[serde(skip_serializing_if = "Option::is_none")]
            id: Option<&'a str>,
            #[serde(skip_serializing_if = "Option::is_none")]
            turn_id: Option<&'a str>,
            #[serde(skip_serializing_if = "std::ops::Not::not")]
            injected: bool,
            #[serde(skip_serializing_if = "<[SessionBlock]>::is_empty")]
            blocks: &'a [SessionBlock],
            #[serde(skip_serializing_if = "Option::is_none")]
            meta: Option<&'a MessageMeta>,
        }
        Wire {
            role: &self.role,
            content: self.blocks.is_empty().then_some(self.content.as_str()),
            ts: self.ts,
            id: self.id.as_deref(),
            turn_id: self.turn_id.as_deref(),
            injected: self.injected,
            blocks: &self.blocks,
            meta: self.meta.as_ref(),
        }
        .serialize(serializer)
    }
}

impl SessionMessage {
    /// Build a message from blocks; `content` is derived by [`project_content`].
    pub fn from_blocks(
        role: impl Into<String>,
        ts: Option<i64>,
        blocks: Vec<SessionBlock>,
    ) -> Self {
        Self {
            role: role.into(),
            content: project_content(&blocks),
            ts,
            blocks,
            ..Self::default()
        }
    }

    /// Whether there is nothing at all to show (replaces the old `content.trim().is_empty()` test)
    pub fn is_empty(&self) -> bool {
        self.blocks.is_empty() && self.content.trim().is_empty()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageMeta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_read_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_write_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_usd: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<String>,
}

/// A block of message content. The `type` tag is snake_case and the fields inside a block are camelCase (the same as
/// on the page).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum SessionBlock {
    Text {
        /// The text; with `full` it is only a preview (very large injected text, see `blocks::text_block`)
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        full: Option<ContentRef>,
    },
    Thinking {
        /// Preview of the visible text (may be empty: Claude with only signature / Codex with only encrypted_content)
        text: String,
        /// A short summary such as Codex summary_text or Gemini thoughts.subject
        #[serde(default, skip_serializing_if = "Option::is_none")]
        summary: Option<String>,
        /// The text is not visible (encrypted / only the signature kept)
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        redacted: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        duration_ms: Option<u64>,
        /// When the text is longer than the preview, a reference to fetch the whole text on demand
        #[serde(default, skip_serializing_if = "Option::is_none")]
        full: Option<ContentRef>,
    },
    ToolCall {
        /// Pairing key: Claude tool_use.id / Codex call_id / OpenCode callID / Pi toolCall.id
        id: String,
        raw_name: String,
        kind: ToolKind,
        /// Main part of the title (command, path, search term, URL, question…), already distilled by kind, ≤ 200
        /// characters
        title: String,
        /// Secondary information (workdir, line range, description, agent description…)
        #[serde(default, skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
        /// MCP server name (when kind = mcp)
        #[serde(default, skip_serializing_if = "Option::is_none")]
        server: Option<String>,
        /// Preview of the arguments (≤ 1200 characters) and a reference to the whole text; `input_total_len` is the
        /// character count of the whole text
        input_preview: String,
        input_total_len: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        input_full: Option<ContentRef>,
        /// Summary of the file changes (Edit/Write/apply_patch/FileChange)
        #[serde(default, skip_serializing_if = "Option::is_none")]
        diff: Option<DiffSummary>,
        /// A command the user ran themselves (Pi bashExecution, Codex "You ran")
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        by_user: bool,
    },
    ToolResult {
        /// Matches ToolCall.id; empty means the source data has no pairing information (the page shows it as a generic
        /// "tool output" step)
        call_id: String,
        status: ToolStatus,
        /// Preview: the first 12 lines and ≤ 1200 characters
        preview: String,
        /// Character count and line count of the whole text
        total_len: u32,
        line_count: u32,
        truncated: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        full: Option<ContentRef>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        exit_code: Option<i32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        duration_ms: Option<u64>,
        /// Images carried in the result (MCP screenshots, images from Read)
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        images: Vec<ImageRef>,
        /// Path of the complete output the tool wrote to disk (Claude persistedOutputPath / Pi fullOutputPath)
        #[serde(default, skip_serializing_if = "Option::is_none")]
        saved_path: Option<String>,
    },
    Image {
        image: ImageRef,
    },
    Event {
        kind: EventKind,
        /// Explanatory text; with `full` it is only a preview (long text such as a compaction summary)
        #[serde(default, skip_serializing_if = "Option::is_none")]
        text: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        url: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        full: Option<ContentRef>,
    },
    /// OpenCode step-start / step-finish; other agents do not produce it
    Step {
        phase: StepPhase,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tokens: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cost_usd: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
}

impl SessionBlock {
    /// A Text block holding the complete text
    pub fn text(text: impl Into<String>) -> Self {
        Self::Text {
            text: text.into(),
            full: None,
        }
    }

    /// An Event block without a reference
    pub fn event(kind: EventKind, text: Option<String>, url: Option<String>) -> Self {
        Self::Event {
            kind,
            text,
            url,
            full: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolKind {
    Shell,
    Read,
    Search,
    Edit,
    Write,
    Web,
    Mcp,
    Agent,
    Ask,
    Todo,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolStatus {
    Success,
    Error,
    Interrupted,
    Pending,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EventKind {
    /// Interrupted by the user / turn_aborted
    Aborted,
    /// Context compaction (Codex compaction/compacted, Pi compaction, Claude /compact)
    Compaction,
    /// Pi model_change, Codex thread_settings_applied
    ModelChange,
    /// Pi thinking_level_change
    ThinkingLevel,
    /// Claude system.stop_hook_summary (produced only when there is an error)
    Hook,
    /// Claude pr-link
    PrLink,
    /// Claude <command-name>
    SlashCommand,
    /// Gemini info
    Info,
    /// Gemini error
    Error,
    /// Codex agent_message / SubAgentActivity
    SubAgent,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StepPhase {
    Start,
    Finish,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffSummary {
    pub files: Vec<DiffFile>,
    pub added: u32,
    pub removed: u32,
    /// Reference to the complete unified diff (when present, the diff can be expanded and read)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub full: Option<ContentRef>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffFile {
    pub path: String,
    pub op: DiffOp,
    pub added: u32,
    pub removed: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiffOp {
    Add,
    Update,
    Delete,
    Rename,
}

/// A "fetch on demand" reference to large content. The page sends it back as it is, and the back end validates it
/// and then reads.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ContentRef {
    /// JSONL: the line's byte range + a JSON Pointer within the line (RFC 6901)
    Jsonl {
        offset: u64,
        len: u32,
        pointer: String,
    },
    /// SQLite: table + primary key + column + a JSON Pointer within the column (an empty string means the whole
    /// column, used when the column itself is not JSON)
    Sqlite {
        table: String,
        id: String,
        column: String,
        pointer: String,
    },
    /// A standalone JSON file (a part in OpenCode's file storage): a path relative to the storage root that the
    /// session's sourcePath belongs to
    File { rel_path: String, pointer: String },
    /// The complete output file a tool wrote to disk (allowed only inside the directories attached to the session)
    Sidecar { rel_path: String },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageRef {
    pub source: ImageSource,
    pub media_type: String,
    /// Estimated bytes after decoding (base64 length × 3/4); for a local file the file size, 0 when unknown
    pub size: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alt: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ImageSource {
    /// base64 inlined in the source record (Claude image / tool_result image, Codex input_image data URL, Pi
    /// toolResult image)
    Inline { content: ContentRef },
    /// A local file (Codex ImageView, Claude tool-results/*.jpg, file:// in Markdown)
    LocalFile { path: String },
}

/// Chunked transfer (§5): `stream_session_messages` sends these one after another over a Channel.
#[derive(Debug, Clone, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum TranscriptChunk {
    /// The first chunk: the total and the turn index, so the page can draw the skeleton first
    Header {
        total: usize,
        turns: Vec<TurnIndex>,
        cached: bool,
        parse_ms: u64,
    },
    Messages {
        start: usize,
        messages: Vec<SessionMessage>,
    },
    Done {
        payload_bytes: u64,
    },
    Error {
        message: String,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnIndex {
    pub turn_id: String,
    pub first_message_index: usize,
    pub last_message_index: usize,
    /// ≤ 80 characters
    pub question_preview: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ts: Option<i64>,
    pub step_count: u32,
    pub error_count: u32,
    pub has_final_reply: bool,
    pub aborted: bool,
}

/// Derive the plain-text `content` from blocks (§3.4):
///
/// - `Text` → the text as it is
/// - `ToolCall` → `[Tool: {raw_name}] {title}` (the old prefix is kept, so an old page still recognizes a tool line)
/// - `ToolResult` → the preview (not the whole text)
/// - `Image` → `[Image: {media_type} {size}]`
/// - `Event` → `text` (skipped when there is none)
/// - `Thinking` / `Step` → left out
///
/// The parts are joined with a blank line between them; empty parts are skipped.
pub fn project_content(blocks: &[SessionBlock]) -> String {
    let mut parts: Vec<String> = Vec::new();
    for block in blocks {
        let part = match block {
            SessionBlock::Text { text, .. } => text.clone(),
            SessionBlock::ToolCall {
                raw_name, title, ..
            } => {
                if title.is_empty() {
                    format!("[Tool: {raw_name}]")
                } else {
                    format!("[Tool: {raw_name}] {title}")
                }
            }
            SessionBlock::ToolResult { preview, .. } => preview.clone(),
            SessionBlock::Image { image } => {
                format!("[Image: {} {}]", image.media_type, image.size)
            }
            SessionBlock::Event { text, .. } => text.clone().unwrap_or_default(),
            SessionBlock::Thinking { .. } | SessionBlock::Step { .. } => continue,
        };
        if !part.trim().is_empty() {
            parts.push(part);
        }
    }
    parts.join("\n\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn text(s: &str) -> SessionBlock {
        SessionBlock::text(s)
    }

    fn tool_call(raw_name: &str, title: &str) -> SessionBlock {
        SessionBlock::ToolCall {
            id: "call_1".into(),
            raw_name: raw_name.into(),
            kind: ToolKind::Shell,
            title: title.into(),
            detail: None,
            server: None,
            input_preview: "{}".into(),
            input_total_len: 2,
            input_full: None,
            diff: None,
            by_user: false,
        }
    }

    #[test]
    fn project_content_follows_projection_rules() {
        let blocks = vec![
            SessionBlock::Thinking {
                text: "secret plan".into(),
                summary: None,
                redacted: false,
                duration_ms: None,
                full: None,
            },
            text("先看看构建输出。"),
            tool_call("Bash", "cargo build"),
            tool_call("Write", ""),
            SessionBlock::ToolResult {
                call_id: "call_1".into(),
                status: ToolStatus::Error,
                preview: "error[E0433]".into(),
                total_len: 12,
                line_count: 1,
                truncated: false,
                full: None,
                exit_code: Some(101),
                duration_ms: None,
                images: vec![],
                saved_path: None,
            },
            SessionBlock::Image {
                image: ImageRef {
                    source: ImageSource::LocalFile {
                        path: "/tmp/a.png".into(),
                    },
                    media_type: "image/png".into(),
                    size: 2048,
                    alt: None,
                },
            },
            SessionBlock::event(EventKind::Aborted, None, None),
            SessionBlock::Step {
                phase: StepPhase::Finish,
                tokens: Some(10),
                cost_usd: None,
                reason: None,
            },
        ];
        assert_eq!(
            project_content(&blocks),
            "先看看构建输出。\n\n[Tool: Bash] cargo build\n\n[Tool: Write]\n\nerror[E0433]\n\n[Image: image/png 2048]"
        );
    }

    #[test]
    fn serializes_with_snake_case_tags_and_camel_case_fields() {
        let msg = SessionMessage::from_blocks(
            "assistant",
            Some(1),
            vec![SessionBlock::ToolResult {
                call_id: "c".into(),
                status: ToolStatus::Interrupted,
                preview: String::new(),
                total_len: 0,
                line_count: 0,
                truncated: false,
                full: Some(ContentRef::Sidecar {
                    rel_path: "tool-results/c.txt".into(),
                }),
                exit_code: None,
                duration_ms: Some(5),
                images: vec![],
                saved_path: None,
            }],
        );
        let value = serde_json::to_value(&msg).unwrap();
        assert_eq!(
            value,
            json!({
                "role": "assistant",
                "ts": 1,
                "blocks": [{
                    "type": "tool_result",
                    "callId": "c",
                    "status": "interrupted",
                    "preview": "",
                    "totalLen": 0,
                    "lineCount": 0,
                    "truncated": false,
                    "full": { "kind": "sidecar", "relPath": "tool-results/c.txt" },
                    "durationMs": 5
                }]
            })
        );

        let chunk = TranscriptChunk::Header {
            total: 0,
            turns: vec![],
            cached: true,
            parse_ms: 3,
        };
        assert_eq!(
            serde_json::to_value(&chunk).unwrap(),
            json!({ "type": "header", "total": 0, "turns": [], "cached": true, "parseMs": 3 })
        );
    }

    #[test]
    fn legacy_message_serializes_like_before() {
        let legacy = |content: &str| SessionMessage {
            role: "user".into(),
            content: content.into(),
            ..SessionMessage::default()
        };
        let msg = legacy("hi");
        assert_eq!(
            serde_json::to_value(&msg).unwrap(),
            json!({ "role": "user", "content": "hi" })
        );
        assert!(!msg.is_empty());
        assert!(legacy("  ").is_empty());
    }

    /// The fixtures the page and the back end share must round-trip through the Rust types without loss (including
    /// the omission rule "no content when there are blocks").
    /// Note: do not write an f64 field (costUsd) as an integer in a fixture, or it becomes `x.0` after the round trip
    /// and the two are no longer equal.
    #[test]
    fn shared_fixtures_round_trip() {
        let fixtures = [
            (
                "claude",
                include_str!("../tests/fixtures/sessions/claude.messages.json"),
            ),
            (
                "codex",
                include_str!("../tests/fixtures/sessions/codex.messages.json"),
            ),
            (
                "gemini",
                include_str!("../tests/fixtures/sessions/gemini.messages.json"),
            ),
            (
                "opencode",
                include_str!("../tests/fixtures/sessions/opencode.messages.json"),
            ),
            (
                "pi",
                include_str!("../tests/fixtures/sessions/pi.messages.json"),
            ),
            (
                "generic",
                include_str!("../tests/fixtures/sessions/generic.messages.json"),
            ),
        ];
        for (name, raw) in fixtures {
            let original: Value = serde_json::from_str(raw).unwrap();
            let messages: Vec<SessionMessage> =
                serde_json::from_value(original.clone()).unwrap_or_else(|e| panic!("{name}: {e}"));
            let round_trip = serde_json::to_value(&messages).unwrap();
            assert_eq!(round_trip, original, "{name}: fixture 往返后不一致");

            // A message with blocks carries no content (the page derives it from the blocks); only old-format
            // messages carry it
            for (i, msg) in original.as_array().unwrap().iter().enumerate() {
                let has_blocks = msg.get("blocks").is_some();
                assert_eq!(
                    msg.get("content").is_some(),
                    !has_blocks,
                    "{name}[{i}]: 有 blocks 时不应带 content"
                );
            }
        }
    }
}
