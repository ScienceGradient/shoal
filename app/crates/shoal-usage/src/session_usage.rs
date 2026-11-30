//! Usage from Claude Code's session logs.
//!
//! Token counts are read from the JSONL session files under ~/.claude/projects/, so usage is counted
//! without anything standing between the client and its provider.
//!
//! ```text
//! ~/.claude/projects/*/*.jsonl → read what was appended → drop duplicates → cost → proxy_request_logs
//! ```

use crate::calculator::{CostCalculator, ModelPricing};
use crate::parser::{claude_cache_creation_1h_tokens, TokenUsage};
use crate::usage_stats::{
    effective_usage_log_filter, find_model_pricing, has_matching_proxy_usage_log, DedupKey,
};
use rusqlite::OptionalExtension;
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use shoal_base::config::get_claude_config_dir;
use shoal_base::database::{lock_conn, Database};
use shoal_base::error::AppError;
use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::OnceLock;
use std::time::SystemTime;

/// What one sync did.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSyncResult {
    pub imported: u32,
    pub skipped: u32,
    pub files_scanned: u32,
    pub suspected_duplicates: u32,
    pub deferred_files: u32,
    pub errors: Vec<String>,
}

impl SessionSyncResult {
    pub fn merge(&mut self, other: SessionSyncResult) {
        self.imported = self.imported.saturating_add(other.imported);
        self.skipped = self.skipped.saturating_add(other.skipped);
        self.files_scanned = self.files_scanned.saturating_add(other.files_scanned);
        self.suspected_duplicates = self
            .suspected_duplicates
            .saturating_add(other.suspected_duplicates);
        self.deferred_files = self.deferred_files.saturating_add(other.deferred_files);
        self.errors.extend(other.errors);
    }
}

pub fn session_sync_mutex() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

/// When the last full scan ([`sync_all_unlocked`], which the timed sync and "Sync now" both run)
/// finished, in milliseconds; 0 means none has since the app started. Kept in memory only: a scan runs
/// right at start.
static LAST_SYNC_COMPLETED_AT_MS: AtomicI64 = AtomicI64::new(0);

/// Records when a scan finished. The time only moves forward (a concurrent call cannot overwrite it
/// with an earlier one).
pub(crate) fn record_sync_completed(at_ms: i64) {
    LAST_SYNC_COMPLETED_AT_MS.fetch_max(at_ms, Ordering::Relaxed);
}

/// When the last full scan finished, in milliseconds; `None` when none has since the app started.
pub fn last_sync_completed_at() -> Option<i64> {
    let value = LAST_SYNC_COMPLETED_AT_MS.load(Ordering::Relaxed);
    (value > 0).then_some(value)
}

/// One row of the session_log_sync table, in memory.
///
/// Each importer fetches the whole table once at the start of a round with [`load_sync_cursors`],
/// instead of one query per file (the number of files only grows, and a query per file means a
/// thousand lock takes a round). For Pi, `last_synced_at` is an encoded revision; for the others it is
/// the real time of the sync.
#[derive(Debug, Clone, Default)]
pub(crate) struct SyncCursor {
    pub last_modified: i64,
    pub last_line_offset: i64,
    pub last_byte_offset: Option<i64>,
    /// A fingerprint of the bytes just before the cursor (written for Claude only), which shows that a
    /// file was rewritten from outside; NULL means there is none to check.
    pub last_tail_fingerprint: Option<i64>,
    /// Parser context at the byte offset (DSH's unfinished steps). Committed with the cursor.
    pub parser_state: Option<String>,
    pub last_synced_at: i64,
}

/// Fetches every cursor of the session_log_sync table at once.
///
/// A failure must stop the round. Falling back to an empty table, as for a new database, is not
/// allowed: `rollup_and_prune` rolls detail rows older than 30 days up and deletes them, and the
/// request_id check looks only at detail rows, so it cannot see pruned ones. An empty table would
/// mean a full re-import, and the pruned old entries would be added to the rollups again at the next
/// rollup, inflating the statistics for good.
pub(crate) fn load_sync_cursors(db: &Database) -> Result<HashMap<String, SyncCursor>, AppError> {
    let conn = lock_conn!(db.conn);
    let mut stmt = conn
        .prepare(
            "SELECT file_path, last_modified, last_line_offset, last_synced_at, last_byte_offset,
                    last_tail_fingerprint, parser_state
             FROM session_log_sync",
        )
        .map_err(|e| AppError::Database(format!("预取同步游标失败: {e}")))?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            SyncCursor {
                last_modified: row.get(1)?,
                last_line_offset: row.get(2)?,
                last_synced_at: row.get(3)?,
                last_byte_offset: row.get(4)?,
                last_tail_fingerprint: row.get(5)?,
                parser_state: row.get(6)?,
            },
        ))
    });
    rows.and_then(|rows| rows.collect::<Result<HashMap<_, _>, _>>())
        .map_err(|e| AppError::Database(format!("预取同步游标失败: {e}")))
}

fn merge_sync_step(
    aggregate: &mut SessionSyncResult,
    name: &str,
    step: Result<SessionSyncResult, AppError>,
) {
    match step {
        Ok(result) => aggregate.merge(result),
        Err(error) => aggregate.errors.push(format!("{name} 同步失败: {error}")),
    }
}

/// The caller must hold [`session_sync_mutex`]. This is the sync itself, shared by the background
/// task, "Sync now" and the Codex rebuild, so that none of them takes the tokio mutex twice.
pub fn sync_all_unlocked(db: &Database) -> SessionSyncResult {
    let mut result = SessionSyncResult::default();
    merge_sync_step(&mut result, "Claude", sync_claude_session_logs(db));
    merge_sync_step(
        &mut result,
        "Codex",
        crate::session_usage_codex::sync_codex_usage(db),
    );
    merge_sync_step(
        &mut result,
        "Gemini",
        crate::session_usage_gemini::sync_gemini_usage(db),
    );
    merge_sync_step(
        &mut result,
        "OpenCode",
        crate::session_usage_opencode::sync_opencode_usage(db),
    );
    merge_sync_step(
        &mut result,
        "Grok Build",
        crate::session_usage_grokbuild::sync_grokbuild_usage(db),
    );
    merge_sync_step(
        &mut result,
        "Pi",
        crate::session_usage_pi::sync_pi_usage(db),
    );
    merge_sync_step(
        &mut result,
        "Oh My Pi",
        crate::session_usage_omp::sync_omp_usage(db),
    );
    merge_sync_step(
        &mut result,
        "MCode",
        crate::session_usage_mcode::sync_mcode_usage(db),
    );
    merge_sync_step(
        &mut result,
        "Antigravity",
        crate::session_usage_agy::sync_agy_usage(db),
    );
    merge_sync_step(
        &mut result,
        "Kimi Code",
        crate::session_usage_kimi::sync_kimi_usage(db),
    );
    // Web and Desktop share `$DSH_HOME/sessions`: one scan covers both
    merge_sync_step(
        &mut result,
        "DeepSeek Harness",
        crate::session_usage_dsh::sync_dsh_usage(db),
    );
    notify_sync_result(&result);
    record_sync_completed(chrono::Utc::now().timestamp_millis());
    result
}

pub(crate) fn notify_sync_result(result: &SessionSyncResult) {
    if result.imported > 0 {
        crate::usage_events::notify_log_recorded();
    }
}

/// How the usage divides by data source.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataSourceSummary {
    pub data_source: String,
    pub request_count: u32,
    pub total_cost_usd: String,
}

/// The usage of one assistant message read from a JSONL file.
#[derive(Debug)]
struct ParsedAssistantUsage {
    message_id: String,
    model: String,
    input_tokens: u32,
    output_tokens: u32,
    cache_read_tokens: u32,
    cache_creation_tokens: u32,
    cache_creation_1h_tokens: u32,
    stop_reason: Option<String>,
    timestamp: Option<String>,
    session_id: Option<String>,
}

/// An estimated request time shorter than this many milliseconds is dropped: no real request is this
/// fast, so the start was most likely taken wrong.
const MIN_PLAUSIBLE_LATENCY_MS: i64 = 100;

/// One longer than this many milliseconds is dropped too: a sleep or a long wait for a retry most
/// likely lay in between.
const MAX_PLAUSIBLE_LATENCY_MS: i64 = 60 * 60 * 1000;

/// A session log does not time requests, so the time is estimated as the difference of two timestamps
/// (the wait for the first token included). Outside the plausible range it is None, stored as 0,
/// which means "not timed".
///
/// Shared by the Claude and Codex session parsers.
pub(crate) fn estimated_latency_ms(start_ms: i64, end_ms: i64) -> Option<i64> {
    let latency = end_ms.checked_sub(start_ms)?;
    (MIN_PLAUSIBLE_LATENCY_MS..=MAX_PLAUSIBLE_LATENCY_MS)
        .contains(&latency)
        .then_some(latency)
}

pub(crate) fn parse_timestamp_millis(timestamp: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(timestamp)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

/// Where a log line stands in the conversation chain: only the three things the latency estimate needs.
struct ChainNode {
    parent: Option<uuid::Uuid>,
    timestamp_ms: Option<i64>,
    /// The timestamp of an `attachment` line cannot be trusted (some are added after the reply began),
    /// so these lines are skipped when looking for a request's start.
    is_attachment: bool,
}

type ChainNodes = HashMap<uuid::Uuid, ChainNode>;

fn parse_line_uuid(value: &serde_json::Value, key: &str) -> Option<uuid::Uuid> {
    value
        .get(key)
        .and_then(|v| v.as_str())
        .and_then(|s| uuid::Uuid::parse_str(s).ok())
}

fn record_chain_node(chain: &mut ChainNodes, value: &serde_json::Value) {
    let Some(uuid) = parse_line_uuid(value, "uuid") else {
        return;
    };
    chain.insert(
        uuid,
        ChainNode {
            parent: parse_line_uuid(value, "parentUuid"),
            timestamp_ms: value
                .get("timestamp")
                .and_then(|v| v.as_str())
                .and_then(parse_timestamp_millis),
            is_attachment: value.get("type").and_then(|t| t.as_str()) == Some("attachment"),
        },
    );
}

/// How many bytes before the cursor an incremental read looks back. The first block of a reply often
/// comes right after the cursor while its starting line (a user message, a tool result) is before it:
/// the tool result reaches disk first, and the reply is written in one go when it is complete. When
/// the starting line is larger than this window (a tool result with an image, say), that request gets
/// no latency estimate.
const CHAIN_SEED_BYTES: i64 = 256 * 1024;

/// Records the lines in a short stretch before the cursor into the conversation chain and the reply
/// timings (only those two; nothing is imported). The first blocks of a reply may have been read by
/// the round before, and this round needs them to know where the reply began. On return the file
/// position is at `offset`. A look-back that cannot be read is not an error; a few latencies just go
/// unestimated.
fn read_chain_seed(
    file: &mut fs::File,
    offset: i64,
    chain: &mut ChainNodes,
    timings: &mut HashMap<String, MessageTiming>,
) -> Result<(), AppError> {
    let len = offset.clamp(0, CHAIN_SEED_BYTES);
    if len == 0 {
        return Ok(());
    }
    let mut window = vec![0u8; len as usize];
    let read_ok = file
        .seek(SeekFrom::Start((offset - len) as u64))
        .and_then(|_| file.read_exact(&mut window))
        .is_ok();
    file.seek(SeekFrom::Start(offset as u64))
        .map_err(|e| AppError::Config(format!("无法定位文件偏移: {e}")))?;
    if !read_ok {
        return Ok(());
    }

    let mut lines = window.split(|b| *b == b'\n');
    if offset > len {
        // The window does not start at the head of the file, so its first piece is most likely half a line
        lines.next();
    }
    for line in lines {
        if let Ok(value) = serde_json::from_slice::<serde_json::Value>(line) {
            record_chain_node(chain, &value);
            if let Some(msg_id) = assistant_message_id(&value) {
                record_block_timing(timings, &value, msg_id);
            }
        }
    }
    Ok(())
}

/// The `message.id` of an assistant line; None for any other line.
fn assistant_message_id(value: &serde_json::Value) -> Option<&str> {
    if value.get("type").and_then(|t| t.as_str()) != Some("assistant") {
        return None;
    }
    value.get("message")?.get("id")?.as_str()
}

/// What is known about the timing of one reply (all content blocks with the same message.id).
struct MessageTiming {
    /// The parent line of the block that appears first in the file; the request's start is looked for
    /// upwards from it.
    first_parent: Option<uuid::Uuid>,
    /// Whether the block that appears first is the reply's first block. If it is not (the earlier blocks
    /// are outside the look-back window) the start would be taken late and the speed come out high, so
    /// no estimate is made. Old logs have no `apiBlockIndex` and are taken as yes.
    starts_at_first_block: bool,
    /// When the reply began to produce output, the first token: if the first block is a thinking block,
    /// the time it was written minus the `thinkingDurationMs` Claude Code records (from this block's
    /// content_block_start to its content_block_stop). If the first block is text or a tool call, its
    /// timestamp is only when it was finished, which gives no first token: None.
    first_output_ms: Option<i64>,
    /// The latest of the blocks' timestamps (when each was finished): the end of the reply.
    end_ms: Option<i64>,
}

/// Records one content block into the timing of its reply: the block that appears first sets the
/// start, the latest of all blocks the end.
fn record_block_timing(
    timings: &mut HashMap<String, MessageTiming>,
    value: &serde_json::Value,
    msg_id: &str,
) {
    let block_end_ms = value
        .get("timestamp")
        .and_then(|v| v.as_str())
        .and_then(parse_timestamp_millis);
    let timing = timings.entry(msg_id.to_string()).or_insert_with(|| {
        let starts_at_first_block = value
            .get("apiBlockIndex")
            .is_none_or(|index| index.as_u64() == Some(0));
        MessageTiming {
            first_parent: parse_line_uuid(value, "parentUuid"),
            starts_at_first_block,
            first_output_ms: starts_at_first_block
                .then(|| thinking_block_start_ms(value, block_end_ms?))
                .flatten(),
            end_ms: None,
        }
    });
    timing.end_ms = timing.end_ms.max(block_end_ms);
}

/// When a thinking block began: the time it was finished minus `thinkingDurationMs`. None when it is
/// not a thinking block or the field is missing (older Claude Code).
fn thinking_block_start_ms(value: &serde_json::Value, block_end_ms: i64) -> Option<i64> {
    let duration_ms = value.get("thinkingDurationMs")?.as_i64()?;
    let first_block_type = value
        .get("message")?
        .get("content")?
        .get(0)?
        .get("type")?
        .as_str()?;
    (first_block_type == "thinking" && duration_ms > 0).then(|| block_end_ms - duration_ms)
}

/// The time to the first token: from the start to the first output. It must lie in (0, latency], or
/// the start or the first token was taken wrong.
pub(crate) fn estimated_first_token_ms(
    start_ms: i64,
    first_output_ms: i64,
    latency_ms: i64,
) -> Option<i64> {
    let first_token = first_output_ms.checked_sub(start_ms)?;
    (first_token > 0 && first_token <= latency_ms).then_some(first_token)
}

/// The most lines to walk up the parent chain.
const MAX_CHAIN_HOPS: usize = 32;

/// A request's start: going up from the parent of the reply's first block and skipping `attachment`
/// lines, the timestamp of the first other line (a user message, a tool result, or the system line of
/// a retry after an error).
fn resolve_request_start_ms(chain: &ChainNodes, first_parent: Option<uuid::Uuid>) -> Option<i64> {
    let mut cursor = first_parent?;
    for _ in 0..MAX_CHAIN_HOPS {
        let node = chain.get(&cursor)?;
        if !node.is_attachment {
            return node.timestamp_ms;
        }
        cursor = node.parent?;
    }
    None
}

/// Imports Claude Code's session logs into the usage database.
pub fn sync_claude_session_logs(db: &Database) -> Result<SessionSyncResult, AppError> {
    let projects_dir = get_claude_config_dir().join("projects");
    if !projects_dir.exists() {
        return Ok(SessionSyncResult {
            imported: 0,
            skipped: 0,
            files_scanned: 0,
            suspected_duplicates: 0,
            deferred_files: 0,
            errors: vec![],
        });
    }

    let mut result = SessionSyncResult {
        imported: 0,
        skipped: 0,
        files_scanned: 0,
        suspected_duplicates: 0,
        deferred_files: 0,
        errors: vec![],
    };

    // Every .jsonl file
    let jsonl_files = collect_jsonl_files(&projects_dir);
    let cursors = load_sync_cursors(db)?;

    for file_path in &jsonl_files {
        result.files_scanned += 1;

        let cursor = cursors.get(file_path.to_string_lossy().as_ref());
        match sync_single_file(db, file_path, cursor) {
            Ok(file_sync) => {
                result.imported += file_sync.imported;
                result.skipped += file_sync.skipped;
                if file_sync.incomplete_tail || file_sync.read_error.is_some() {
                    result.deferred_files += 1;
                }
                if let Some(err) = file_sync.read_error {
                    let msg = format!(
                        "{}: 读取中断，已入库部分保留、下轮从断点续读: {err}",
                        file_path.display()
                    );
                    log::warn!("[SESSION-SYNC] {msg}");
                    result.errors.push(msg);
                }
                if let Some(reason) = file_sync.pinned_rewrite {
                    // Skipped for good (so pruned detail rows are not counted twice), with no retry next round. Someone
                    // who pressed "Sync now" must see it; it cannot look like a success in which nothing happened
                    result.errors.push(format!(
                        "{}: 检测到文件被外部{reason}，改写区间已跳过以防重复计数（不会再导入）",
                        file_path.display()
                    ));
                }
            }
            Err(e) => {
                let msg = format!("{}: {e}", file_path.display());
                log::warn!("[SESSION-SYNC] File could not be parsed: {msg}");
                result.errors.push(msg);
            }
        }
    }

    if result.imported > 0 {
        log::info!(
            "[SESSION-SYNC] Done: imported {}, skipped {}, scanned {} files",
            result.imported,
            result.skipped,
            result.files_scanned
        );
    }

    Ok(result)
}

/// Every .jsonl file under the folder (subagent files too).
///
/// The scan goes to a fixed depth and does not recurse, so it cannot loop:
///   projects_dir/<project>/*.jsonl                                      (the main session)
///   projects_dir/<project>/SESSION_ID/subagents/*.jsonl                  (a Task/Agent subagent)
///   projects_dir/<project>/SESSION_ID/subagents/workflows/wf_*/*.jsonl   (a Workflow subagent)
///
/// The last level holds the subagent transcripts of Claude Code's Workflow feature, nested one level
/// deeper than ordinary subagents, in `workflows/wf_<ID>/`. Missing it would leave a Workflow's tokens
/// out of the statistics altogether. `journal.jsonl` has no `type=="assistant"` lines and
/// `sync_single_file` skips it by itself, so no filter by file name is needed here.
fn collect_jsonl_files(projects_dir: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();

    let entries = match fs::read_dir(projects_dir) {
        Ok(e) => e,
        Err(_) => return files,
    };

    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        // The .jsonl files of each project folder
        if let Ok(sub_entries) = fs::read_dir(&path) {
            for sub_entry in sub_entries.flatten() {
                let sub_path = sub_entry.path();
                if sub_path.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                    // A main session's JSONL file
                    files.push(sub_path);
                } else if sub_path.is_dir() {
                    // The subagent folder: <project>/SESSION_ID/subagents/*.jsonl
                    let subagents_dir = sub_path.join("subagents");
                    if subagents_dir.is_dir() {
                        push_jsonl_children(&subagents_dir, &mut files);

                        // One level further for Workflow subagents:
                        // <project>/SESSION_ID/subagents/workflows/wf_<ID>/*.jsonl
                        let workflows_dir = subagents_dir.join("workflows");
                        if workflows_dir.is_dir() {
                            if let Ok(wf_entries) = fs::read_dir(&workflows_dir) {
                                for wf_entry in wf_entries.flatten() {
                                    let wf_path = wf_entry.path();
                                    if wf_path.is_dir() {
                                        push_jsonl_children(&wf_path, &mut files);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    files
}

/// Adds every `.jsonl` file directly under `dir` to `files` (no recursion).
fn push_jsonl_children(dir: &Path, files: &mut Vec<PathBuf>) {
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                files.push(path);
            }
        }
    }
}

/// What syncing one file did.
#[derive(Debug, Default)]
struct ClaudeFileSync {
    imported: u32,
    skipped: u32,
    /// The file ends with a piece not closed by `\n` (the writer may still be appending). If the piece
    /// parses it is imported all the same (the request_id check prevents a duplicate), but the cursor
    /// does not pass it, and it is confirmed again next round once complete.
    incomplete_tail: bool,
    /// An IO read error in the middle of parsing. What was committed is stored as usual and the cursor
    /// keeps the old mtime so the next round reads on, but the caller must be told: "Sync now" has no
    /// "next round", and returning silently would make a file not read to its end look synced.
    read_error: Option<String>,
    /// The file was truncated or rewritten from outside and the cursor is pinned to its current end (the
    /// value says which). The old range is skipped for good so pruned detail rows are not counted twice.
    /// This is not a deferral (the next round will not retry) and must be reported through errors, so
    /// the person knows something was skipped that cannot be recovered.
    pinned_rewrite: Option<&'static str>,
}

/// How many trailing bytes the cursor fingerprint covers (the same as Pi's `REVISION_TAIL_BYTES`).
const TAIL_FINGERPRINT_BYTES: i64 = 4096;

/// The fingerprint of the bytes just before the cursor. The domain tag keeps it apart from hashes
/// made for other purposes.
fn claude_tail_fingerprint(tail: &[u8]) -> i64 {
    let mut hasher = Sha256::new();
    hasher.update(b"claude-session-tail-v1");
    hasher.update(tail);
    let digest = hasher.finalize();
    i64::from(u32::from_be_bytes(
        digest[..4].try_into().unwrap_or_default(),
    ))
}

/// Reads at most [`TAIL_FINGERPRINT_BYTES`] bytes before `end`. On return the file position is
/// exactly at `end`, so the incremental path can read on from there.
fn read_tail_before(file: &mut fs::File, end: i64) -> Result<Vec<u8>, AppError> {
    let len = end.clamp(0, TAIL_FINGERPRINT_BYTES);
    let mut tail = vec![0u8; len as usize];
    file.seek(SeekFrom::Start((end - len) as u64))
        .map_err(|e| AppError::Config(format!("无法定位文件偏移: {e}")))?;
    if len > 0 {
        file.read_exact(&mut tail)
            .map_err(|e| AppError::Config(format!("无法读取游标边界尾部: {e}")))?;
    }
    Ok(tail)
}

/// Adds committed line bytes to the rolling tail buffer and keeps only the last fingerprint window.
fn push_committed_tail(tail_buf: &mut Vec<u8>, bytes: &[u8]) {
    tail_buf.extend_from_slice(bytes);
    let max = TAIL_FINGERPRINT_BYTES as usize;
    if tail_buf.len() > max {
        tail_buf.drain(..tail_buf.len() - max);
    }
}

/// Syncs one JSONL file.
///
/// It is incremental: the cursor is a byte offset (`last_byte_offset`), and when the file has grown
/// the read seeks to the cursor and takes only the new tail, so an active session file is not read
/// whole every round. The cursor only moves past the last complete line (one ending in `\n`). The old
/// cursor counted lines and counted an unfinished half line too, so once that line was completed it
/// was skipped and its record lost for good.
///
/// When `last_byte_offset` is NULL (a line-number cursor from before the upgrade), the first L lines
/// are skipped by the old line number, which is turned into a byte position, and the read goes on
/// incrementally. Falling back to a full re-read is not allowed: `rollup_and_prune` rolls detail rows
/// older than 30 days up and deletes them, the request_id check looks only at detail rows and cannot
/// see pruned ones, and a re-import would be added again at the next rollup, inflating the statistics
/// for good. The price is that lines the old half-line bug swallowed cannot be recovered (without a
/// lasting ledger they cannot be told from pruned entries, and counting twice is worse than losing
/// lines).
///
/// The same risk of counting twice decides what happens on a change that is not an append (Claude
/// Code itself only appends, so this comes from outside): on a truncation (the cursor is past the
/// file's size) and on a rewrite (the fingerprint of the bytes before the cursor does not match; a
/// replacement of the same or a larger size cannot be seen from the size) the cursor is pinned to the
/// current end and no old range is replayed. Later appends are read incrementally as usual.
fn sync_single_file(
    db: &Database,
    file_path: &Path,
    cursor: Option<&SyncCursor>,
) -> Result<ClaudeFileSync, AppError> {
    let file_path_str = file_path.to_string_lossy().to_string();

    // The file's metadata
    let metadata = fs::metadata(file_path)
        .map_err(|e| AppError::Config(format!("无法读取文件元数据: {e}")))?;
    let file_modified = metadata_modified_nanos(&metadata);
    let file_size = metadata.len() as i64;

    let last_modified = cursor.map_or(0, |c| c.last_modified);
    let last_byte_offset = cursor.and_then(|c| c.last_byte_offset);
    let last_fingerprint = cursor.and_then(|c| c.last_tail_fingerprint);

    // Skip a file that has not changed
    if file_modified <= last_modified {
        return Ok(ClaudeFileSync::default());
    }

    let mut file =
        fs::File::open(file_path).map_err(|e| AppError::Config(format!("无法打开文件: {e}")))?;

    // Detect a change that is not an append (byte cursors only). When found, the cursor is pinned to the
    // current end and no old offset is replayed (see the function's doc: a replay would count pruned
    // detail rows into the rollups twice). With a NULL fingerprint (before the first round after an
    // old row was converted) there is nothing to check and the change is taken as an append. The old
    // line-number cursor was exposed in the same way, and after the first round there is a fingerprint.
    let mut chain = ChainNodes::new();
    let mut timings: HashMap<String, MessageTiming> = HashMap::new();
    let (start_byte, legacy_lines, mut tail_buf) = match last_byte_offset {
        Some(offset) => {
            let truncated = !(0..=file_size).contains(&offset);
            // The seed serves both the fingerprint check and the rolling tail buffer. After reading it the file
            // position is exactly at offset, so no seek is needed
            let seed = if truncated {
                None
            } else {
                Some(read_tail_before(&mut file, offset)?)
            };
            let rewritten = match (&seed, last_fingerprint) {
                (Some(seed), Some(expected)) => claude_tail_fingerprint(seed) != expected,
                _ => false,
            };
            if truncated || rewritten {
                let reason = if truncated { "截断" } else { "重写" };
                log::warn!(
                    "[SESSION-SYNC] The file was changed from outside ({reason}); the cursor is pinned to its end and the old range is not replayed: {}",
                    file_path.display()
                );
                let tail = read_tail_before(&mut file, file_size)?;
                let fingerprint = claude_tail_fingerprint(&tail);
                let conn = lock_conn!(db.conn);
                update_claude_sync_state_on_conn(
                    &conn,
                    &file_path_str,
                    file_modified,
                    file_size,
                    Some(fingerprint),
                )?;
                return Ok(ClaudeFileSync {
                    pinned_rewrite: Some(reason),
                    ..Default::default()
                });
            }
            read_chain_seed(&mut file, offset, &mut chain, &mut timings)?;
            (offset, 0, seed.unwrap_or_default())
        }
        // An old line-number cursor: converted line by line from the start (below); the tail buffer starts
        // empty
        None => (
            0,
            cursor.map_or(0, |c| c.last_line_offset.max(0)),
            Vec::new(),
        ),
    };

    let mut reader = BufReader::new(file);

    // The cursor only moves past the last complete line
    let mut committed_offset = start_byte;
    let mut incomplete_tail = false;
    let mut buf: Vec<u8> = Vec::new();

    // Old line number → byte position: bytes are only counted, nothing is parsed or imported. The old
    // `lines()` counted a last piece without a newline as a line too, and each return of read_until
    // counts as one line here, so the byte position matches the old cursor exactly. If the file has fewer
    // than L lines (truncated), this stops at the end, which equals the old cursor's behaviour on a
    // truncated file ("new content with smaller line numbers is skipped"). The conversion must run to
    // its end before the cursor is written: if a read error in the middle were stored as usual,
    // last_line_offset would be cleared to 0, the number of lines still to skip would be lost, and the
    // next round would re-import lines the old code had already imported as new. So an error here fails
    // the whole file.
    let mut skipped_legacy_lines: i64 = 0;
    while skipped_legacy_lines < legacy_lines {
        buf.clear();
        let read = reader
            .read_until(b'\n', &mut buf)
            .map_err(|e| AppError::Config(format!("转换旧行号游标失败: {e}")))?;
        if read == 0 {
            break;
        }
        push_committed_tail(&mut tail_buf, &buf);
        committed_offset += read as i64;
        skipped_legacy_lines += 1;
    }

    let mut read_error: Option<String> = None;
    let mut messages: HashMap<String, ParsedAssistantUsage> = HashMap::new();
    let mut current_session_id: Option<String> = None;

    loop {
        buf.clear();
        let read = match reader.read_until(b'\n', &mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) => {
                // An IO error: what was committed is stored as usual, and the cursor is written with the old mtime
                // so the next round passes the mtime check and reads on from committed_offset (see where it is
                // written). The error message goes back to the caller: "Sync now" has no next round, and the person
                // must see it
                read_error = Some(e.to_string());
                break;
            }
        };
        if buf.ends_with(b"\n") {
            push_committed_tail(&mut tail_buf, &buf);
            committed_offset += read as i64;
        } else {
            incomplete_tail = true;
        }

        if buf.iter().all(u8::is_ascii_whitespace) {
            continue;
        }

        let value: serde_json::Value = match serde_json::from_slice(&buf) {
            Ok(v) => v,
            Err(_) => continue,
        };

        // The session ID (from the system line or the first message)
        if current_session_id.is_none() {
            if let Some(sid) = value.get("sessionId").and_then(|v| v.as_str()) {
                current_session_id = Some(sid.to_string());
            }
        }

        // Every line goes into the conversation chain; a request's start is looked for along it
        record_chain_node(&mut chain, &value);

        // Only assistant messages are handled
        if value.get("type").and_then(|t| t.as_str()) != Some("assistant") {
            continue;
        }

        let message = match value.get("message") {
            Some(m) => m,
            None => continue,
        };

        let msg_id = match message.get("id").and_then(|v| v.as_str()) {
            Some(id) => id.to_string(),
            None => continue,
        };

        record_block_timing(&mut timings, &value, &msg_id);

        let usage = match message.get("usage") {
            Some(u) => u,
            None => continue,
        };

        let parsed = ParsedAssistantUsage {
            message_id: msg_id.clone(),
            model: message
                .get("model")
                .and_then(|v| v.as_str())
                .unwrap_or("unknown")
                .to_string(),
            input_tokens: usage
                .get("input_tokens")
                .and_then(|v| v.as_u64())
                .unwrap_or(0) as u32,
            output_tokens: usage
                .get("output_tokens")
                .and_then(|v| v.as_u64())
                .unwrap_or(0) as u32,
            cache_read_tokens: usage
                .get("cache_read_input_tokens")
                .and_then(|v| v.as_u64())
                .unwrap_or(0) as u32,
            cache_creation_tokens: usage
                .get("cache_creation_input_tokens")
                .and_then(|v| v.as_u64())
                .unwrap_or(0) as u32,
            cache_creation_1h_tokens: claude_cache_creation_1h_tokens(usage),
            stop_reason: message
                .get("stop_reason")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            timestamp: value
                .get("timestamp")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            session_id: current_session_id.clone(),
        };

        // One entry per message.id: one with a stop_reason is preferred, otherwise the latest
        let should_replace = match messages.get(&msg_id) {
            None => true,
            Some(existing) => {
                // The new entry has a stop_reason and the old one has none → replace
                if parsed.stop_reason.is_some() && existing.stop_reason.is_none() {
                    true
                }
                // Both or neither have a stop_reason → the one with more output_tokens
                else if parsed.stop_reason.is_some() == existing.stop_reason.is_some() {
                    parsed.output_tokens > existing.output_tokens
                } else {
                    false
                }
            }
        };

        if should_replace {
            messages.insert(msg_id, parsed);
        }
    }

    // Write to the database with one lock and one transaction: the inserts and the cursor move are
    // committed together, and the connection lock is not fought over row by row
    let mut imported: u32 = 0;
    let mut skipped: u32 = 0;

    let conn = lock_conn!(db.conn);
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| AppError::Database(format!("启动会话用量导入事务失败: {e}")))?;
    // Prices (and models found to have none) are reused only within this file's transaction, while the
    // connection lock is held. The next file or round starts a new cache, so a price added or changed
    // between transactions is seen at once.
    let mut pricing_cache = SessionPricingCache::default();

    for msg in messages.values() {
        // Anything with real billable tokens is imported; a stop_reason or output > 0 is no longer required.
        //
        // Anthropic bills input + cache_read + cache_creation as soon as it accepts a request (they are
        // fixed when the request starts), and output by what is generated. The short parallel requests of
        // Workflows and subagents often write only the message_start snapshot (output=1, stop_reason=None)
        // and never the final block, yet their cache and input cost was really billed. The old filter
        // (stop_reason present and output > 0) dropped such requests whole; measured, that undercounted by
        // about 4.1%, 92% of it in workflows and subagents. Now "any billable count > 0" is imported.
        //
        // Which entry represents a message (above: by message.id, a stop_reason first, else the largest
        // output) is unchanged: the input and cache counts of the chosen line were always right. The
        // primary key request_id = session:msg_id with INSERT OR IGNORE still stores a message only once, so
        // the looser gate counts nothing twice.
        let has_billable_tokens = msg.input_tokens > 0
            || msg.output_tokens > 0
            || msg.cache_read_tokens > 0
            || msg.cache_creation_tokens > 0;
        if !has_billable_tokens {
            continue;
        }

        let request_id = format!(
            "{}{}",
            crate::parser::SESSION_REQUEST_ID_PREFIX,
            msg.message_id
        );

        // The latency estimate is made only for replies written in full (with a stop_reason) whose first
        // block can be seen (in this batch or in the look-back window before the cursor); otherwise the
        // start cannot be matched
        let timing = timings
            .get(&msg.message_id)
            .filter(|timing| msg.stop_reason.is_some() && timing.starts_at_first_block)
            .and_then(|timing| {
                let start_ms = resolve_request_start_ms(&chain, timing.first_parent)?;
                let latency_ms = estimated_latency_ms(start_ms, timing.end_ms?)?;
                let first_token_ms = timing.first_output_ms.and_then(|first_output_ms| {
                    estimated_first_token_ms(start_ms, first_output_ms, latency_ms)
                });
                Some(EstimatedTiming {
                    latency_ms,
                    first_token_ms,
                })
            });

        match upsert_session_log_entry_on_conn(&tx, &request_id, msg, timing, &mut pricing_cache) {
            // Completing a row that already exists counts as imported too: the data changed and the page
            // must reload
            Ok(SessionRowOutcome::Inserted | SessionRowOutcome::Updated) => imported += 1,
            Ok(SessionRowOutcome::Skipped) => skipped += 1,
            Err(e) => {
                log::warn!("[SESSION-SYNC] Insert failed ({}): {e}", msg.message_id);
                skipped += 1;
            }
        }
    }

    // Write the sync state (the byte cursor). After a read error the old mtime is written, not the
    // current one: with the current one the next round would be skipped at the mtime check, and the
    // complete lines not yet read would wait until the file changes again. incomplete_tail needs no such
    // care: a half line is completed by an append, which raises the mtime.
    let stamped_modified = if read_error.is_some() {
        last_modified
    } else {
        file_modified
    };
    // tail_buf is always exactly the last bytes before committed_offset: the incremental path starts it
    // from the seed at the boundary, and after that it only grows when the cursor moves (complete lines)
    let fingerprint = claude_tail_fingerprint(&tail_buf);
    update_claude_sync_state_on_conn(
        &tx,
        &file_path_str,
        stamped_modified,
        committed_offset,
        Some(fingerprint),
    )?;
    tx.commit()
        .map_err(|e| AppError::Database(format!("提交会话用量导入事务失败: {e}")))?;

    Ok(ClaudeFileSync {
        imported,
        skipped,
        incomplete_tail,
        read_error,
        pinned_rewrite: None,
    })
}

/// Writes Claude's byte cursor. `last_line_offset` is always written as 0: with a byte cursor the
/// line number is no longer kept, and 0 says plainly "there is no line-number cursor".
fn update_claude_sync_state_on_conn(
    conn: &rusqlite::Connection,
    file_path: &str,
    last_modified: i64,
    byte_offset: i64,
    tail_fingerprint: Option<i64>,
) -> Result<(), AppError> {
    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    conn.prepare_cached(
        "INSERT OR REPLACE INTO session_log_sync
             (file_path, last_modified, last_line_offset, last_synced_at, last_byte_offset,
              last_tail_fingerprint)
         VALUES (?1, ?2, 0, ?3, ?4, ?5)",
    )
    .and_then(|mut stmt| {
        stmt.execute(rusqlite::params![
            file_path,
            last_modified,
            now,
            byte_offset,
            tail_fingerprint
        ])
    })
    .map_err(|e| AppError::Database(format!("更新同步状态失败: {e}")))?;
    Ok(())
}

/// The sync progress of one entry of the session_log_sync table.
///
/// The app itself now fetches all cursors at once with [`load_sync_cursors`]; this one-row query is
/// kept for tests that check a cursor's state.
#[cfg(test)]
pub(crate) fn get_sync_state(db: &Database, file_path: &str) -> Result<(i64, i64), AppError> {
    let conn = lock_conn!(db.conn);
    let result = conn.query_row(
        "SELECT last_modified, last_line_offset FROM session_log_sync WHERE file_path = ?1",
        rusqlite::params![file_path],
        |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
    );
    Ok(result.unwrap_or((0, 0)))
}

/// A file's mtime in nanoseconds.
///
/// Old `session_log_sync.last_modified` values are in seconds. Writing nanoseconds needs no schema
/// migration: an old value causes one incremental rescan by itself, and the row offset still keeps
/// anything from being imported twice.
pub(crate) fn metadata_modified_nanos(metadata: &fs::Metadata) -> i64 {
    metadata
        .modified()
        .ok()
        .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos().min(i64::MAX as u128) as i64)
        .unwrap_or(0)
}

/// Writes the sync progress of one entry of the session_log_sync table.
///
/// Shared by all session_usage_* parsers.
pub(crate) fn update_sync_state(
    db: &Database,
    file_path: &str,
    last_modified: i64,
    last_offset: i64,
) -> Result<(), AppError> {
    let conn = lock_conn!(db.conn);
    update_sync_state_on_conn(&conn, file_path, last_modified, last_offset)
}

/// [`update_sync_state`] without taking the lock, for a caller that already holds it in a transaction
/// and commits the cursor move together with its inserts.
pub(crate) fn update_sync_state_on_conn(
    conn: &rusqlite::Connection,
    file_path: &str,
    last_modified: i64,
    last_offset: i64,
) -> Result<(), AppError> {
    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    conn.prepare_cached(
        "INSERT OR REPLACE INTO session_log_sync (file_path, last_modified, last_line_offset, last_synced_at)
         VALUES (?1, ?2, ?3, ?4)",
    )
    .and_then(|mut stmt| stmt.execute(rusqlite::params![file_path, last_modified, last_offset, now]))
    .map_err(|e| AppError::Database(format!("更新同步状态失败: {e}")))?;
    Ok(())
}

/// Writes a byte cursor (for Grok and others that scan line by line). `last_line_offset` is set to 0,
/// which says the line-number or event-count cursor is retired. The event count of an old Grok row is
/// used once, while `last_byte_offset` is still NULL, and never read again after it is turned into a
/// byte position.
pub(crate) fn update_byte_sync_state(
    db: &Database,
    file_path: &str,
    last_modified: i64,
    byte_offset: i64,
) -> Result<(), AppError> {
    let conn = lock_conn!(db.conn);
    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    conn.prepare_cached(
        "INSERT OR REPLACE INTO session_log_sync
         (file_path, last_modified, last_line_offset, last_synced_at, last_byte_offset)
         VALUES (?1, ?2, 0, ?3, ?4)",
    )
    .and_then(|mut stmt| {
        stmt.execute(rusqlite::params![
            file_path,
            last_modified,
            now,
            byte_offset
        ])
    })
    .map_err(|e| AppError::Database(format!("更新同步状态失败: {e}")))?;
    Ok(())
}

/// What writing one reply to the database did.
#[derive(Debug, PartialEq, Eq)]
enum SessionRowOutcome {
    Inserted,
    /// The reply had been stored from a middle block and its usage or latency was completed now; or,
    /// once completed, it turned out to be the same request a router row records, and the earlier row was
    /// deleted.
    Updated,
    Skipped,
}

/// Timing estimated from log timestamps: the latency (the wait for the first token included) and the
/// time to the first token (None when it cannot be told). Shared by the Claude and Codex imports.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct EstimatedTiming {
    pub(crate) latency_ms: i64,
    pub(crate) first_token_ms: Option<i64>,
}

/// The parts of a row already in the database that decide whether it needs completing.
struct StoredSessionRow {
    data_source: String,
    output_tokens: i64,
    latency_ms: i64,
    first_token_ms: Option<i64>,
}

fn find_stored_session_row(
    conn: &rusqlite::Connection,
    request_id: &str,
) -> Result<Option<StoredSessionRow>, AppError> {
    conn.prepare_cached(
        "SELECT COALESCE(data_source, 'proxy'), output_tokens, latency_ms, first_token_ms
         FROM proxy_request_logs WHERE request_id = ?1",
    )
    .and_then(|mut stmt| {
        stmt.query_row([request_id], |row| {
            Ok(StoredSessionRow {
                data_source: row.get(0)?,
                output_tokens: row.get(1)?,
                latency_ms: row.get(2)?,
                first_token_ms: row.get(3)?,
            })
        })
        .optional()
    })
    .map_err(|e| AppError::Database(format!("查询已入库的会话日志失败: {e}")))
}

/// The prices cached for one file's import transaction. It is dropped when the connection lock is
/// released: no old price and no "not found" outlives a transaction.
#[derive(Default)]
struct SessionPricingCache {
    entries: HashMap<String, Option<ModelPricing>>,
    #[cfg(test)]
    lookup_count: usize,
}

impl SessionPricingCache {
    fn get(&mut self, conn: &rusqlite::Connection, model: &str) -> Option<&ModelPricing> {
        let Self {
            entries,
            #[cfg(test)]
            lookup_count,
        } = self;
        entries
            .entry(model.to_string())
            .or_insert_with(|| {
                #[cfg(test)]
                {
                    *lookup_count += 1;
                }
                find_model_pricing_for_session(conn, model)
            })
            .as_ref()
    }
}

/// The five costs of a reply by its prices: input, output, cache read, cache write, total.
fn session_costs(
    conn: &rusqlite::Connection,
    msg: &ParsedAssistantUsage,
    pricing_cache: &mut SessionPricingCache,
) -> [String; 5] {
    let usage = TokenUsage {
        input_tokens: msg.input_tokens,
        output_tokens: msg.output_tokens,
        cache_read_tokens: msg.cache_read_tokens,
        cache_creation_tokens: msg.cache_creation_tokens,
        cache_creation_1h_tokens: msg.cache_creation_1h_tokens,
        model: Some(msg.model.clone()),
        message_id: None,
    };
    match pricing_cache.get(conn, &msg.model) {
        Some(pricing) => {
            let cost = CostCalculator::calculate(&usage, pricing, Decimal::from(1));
            [
                cost.input_cost.to_string(),
                cost.output_cost.to_string(),
                cost.cache_read_cost.to_string(),
                cost.cache_creation_cost.to_string(),
                cost.total_cost.to_string(),
            ]
        }
        None => std::array::from_fn(|_| "0".to_string()),
    }
}

/// Completes a reply that is already in the database.
///
/// A subagent's log is written block by block, and the earlier blocks carry only the usage so far (a
/// few output tokens). A sync that falls in the middle of a reply stores those middle values; when the
/// final block arrives, the output tokens, the cost and the latency must be filled in, or the reply's
/// output stays undercounted for good. The input and cache tokens are right from the first block.
///
/// Only detail rows imported from session logs are touched. Detail rows older than 30 days have been
/// rolled up and deleted, but the blocks of one reply are never written that far apart, so "complete
/// a reply that was already rolled up" does not happen.
fn refresh_session_log_entry_on_conn(
    conn: &rusqlite::Connection,
    request_id: &str,
    msg: &ParsedAssistantUsage,
    timing: Option<EstimatedTiming>,
    stored: &StoredSessionRow,
    dedup_key: &DedupKey,
    pricing_cache: &mut SessionPricingCache,
) -> Result<SessionRowOutcome, AppError> {
    if stored.data_source != "session_log" {
        return Ok(SessionRowOutcome::Skipped);
    }
    let output_grew = i64::from(msg.output_tokens) > stored.output_tokens;
    let latency_ms = timing.map_or(stored.latency_ms, |timing| {
        timing.latency_ms.max(stored.latency_ms)
    });
    // The first token depends only on the first block and does not change when later blocks arrive; it
    // is filled in only where it could not be told before
    let first_token_ms = stored
        .first_token_ms
        .or(timing.and_then(|timing| timing.first_token_ms));
    if !output_grew && latency_ms == stored.latency_ms && first_token_ms == stored.first_token_ms {
        return Ok(SessionRowOutcome::Skipped);
    }

    if !output_grew {
        conn.execute(
            "UPDATE proxy_request_logs SET latency_ms = ?1, first_token_ms = ?2
             WHERE request_id = ?3",
            rusqlite::params![latency_ms, first_token_ms, request_id],
        )
        .map_err(|e| AppError::Database(format!("更新会话日志耗时失败: {e}")))?;
        return Ok(SessionRowOutcome::Updated);
    }

    // When stored, the usage was still a middle value and did not match the row the router recorded.
    // Completed, it matches: the router had recorded this request, and the row stored earlier is a
    // duplicate
    if has_matching_proxy_usage_log(conn, dedup_key)? {
        conn.execute(
            "DELETE FROM proxy_request_logs WHERE request_id = ?1",
            [request_id],
        )
        .map_err(|e| AppError::Database(format!("删除重复的会话日志失败: {e}")))?;
        return Ok(SessionRowOutcome::Updated);
    }

    let [input_cost, output_cost, cache_read_cost, cache_creation_cost, total_cost] =
        session_costs(conn, msg, pricing_cache);
    conn.execute(
        "UPDATE proxy_request_logs SET
            input_tokens = ?1, output_tokens = ?2, cache_read_tokens = ?3,
            cache_creation_tokens = ?4, input_cost_usd = ?5, output_cost_usd = ?6,
            cache_read_cost_usd = ?7, cache_creation_cost_usd = ?8, total_cost_usd = ?9,
            latency_ms = ?10, first_token_ms = ?11
         WHERE request_id = ?12",
        rusqlite::params![
            msg.input_tokens,
            msg.output_tokens,
            msg.cache_read_tokens,
            msg.cache_creation_tokens,
            input_cost,
            output_cost,
            cache_read_cost,
            cache_creation_cost,
            total_cost,
            latency_ms,
            first_token_ms,
            request_id,
        ],
    )
    .map_err(|e| AppError::Database(format!("补全会话日志失败: {e}")))?;
    Ok(SessionRowOutcome::Updated)
}

/// Writes one reply into proxy_request_logs: inserted if it is not there yet, completed as needed if
/// it is (see [`refresh_session_log_entry_on_conn`]).
///
/// The caller holds the connection lock (usually inside a transaction). `timing` is the request's
/// latency (the wait for the first token included) and time to first token as estimated from log
/// timestamps, or None when there is no estimate.
fn upsert_session_log_entry_on_conn(
    conn: &rusqlite::Connection,
    request_id: &str,
    msg: &ParsedAssistantUsage,
    timing: Option<EstimatedTiming>,
    pricing_cache: &mut SessionPricingCache,
) -> Result<SessionRowOutcome, AppError> {
    let created_at = msg
        .timestamp
        .as_ref()
        .and_then(|ts| {
            chrono::DateTime::parse_from_rfc3339(ts)
                .ok()
                .map(|dt| dt.timestamp())
        })
        .unwrap_or_else(|| {
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0)
        });

    let dedup_key = DedupKey {
        app_type: "claude",
        model: &msg.model,
        input_tokens: msg.input_tokens,
        output_tokens: msg.output_tokens,
        cache_read_tokens: msg.cache_read_tokens,
        cache_creation_tokens: msg.cache_creation_tokens,
        created_at,
    };
    if let Some(stored) = find_stored_session_row(conn, request_id)? {
        return refresh_session_log_entry_on_conn(
            conn,
            request_id,
            msg,
            timing,
            &stored,
            &dedup_key,
            pricing_cache,
        );
    }
    if has_matching_proxy_usage_log(conn, &dedup_key)? {
        return Ok(SessionRowOutcome::Skipped);
    }

    let [input_cost, output_cost, cache_read_cost, cache_creation_cost, total_cost] =
        session_costs(conn, msg, pricing_cache);

    let inserted_rows = conn
        .execute(
            "INSERT OR IGNORE INTO proxy_request_logs (
            request_id, provider_id, app_type, model, request_model,
            input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
            input_cost_usd, output_cost_usd, cache_read_cost_usd, cache_creation_cost_usd, total_cost_usd,
            latency_ms, first_token_ms, status_code, error_message, session_id,
            provider_type, is_streaming, cost_multiplier, created_at, data_source
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24)",
            rusqlite::params![
                request_id,
                "_session",         // provider_id: marks the row as coming from a session log
                "claude",           // app_type
                msg.model,
                msg.model,          // request_model = model
                msg.input_tokens,
                msg.output_tokens,
                msg.cache_read_tokens,
                msg.cache_creation_tokens,
                input_cost,
                output_cost,
                cache_read_cost,
                cache_creation_cost,
                total_cost,
                timing.map_or(0, |t| t.latency_ms), // latency_ms: estimated from timestamps, 0 = not timed
                timing.and_then(|t| t.first_token_ms), // first_token_ms: estimated from timestamps, NULL when it cannot be told
                200i64,             // status_code: a request in a session log counts as a success once it has billable tokens
                Option::<String>::None, // error_message
                msg.session_id,
                Some("session_log"), // provider_type
                1i64,               // is_streaming: Claude Code usually streams
                "1.0",              // cost_multiplier
                created_at,
                "session_log",      // data_source
            ],
        )
        .map_err(|e| AppError::Database(format!("插入会话日志失败: {e}")))?;

    Ok(if inserted_rows > 0 {
        SessionRowOutcome::Inserted
    } else {
        SessionRowOutcome::Skipped
    })
}

/// A model's prices from the model_pricing table (close matches allowed).
fn find_model_pricing_for_session(
    conn: &rusqlite::Connection,
    model_id: &str,
) -> Option<ModelPricing> {
    find_model_pricing(conn, model_id)
}

/// How the usage divides by data source.
pub fn get_data_source_breakdown(db: &Database) -> Result<Vec<DataSourceSummary>, AppError> {
    let conn = lock_conn!(db.conn);

    let effective_filter = effective_usage_log_filter("l");
    let sql = format!(
        "SELECT COALESCE(l.data_source, 'proxy') as ds, COUNT(*) as cnt,
                COALESCE(SUM(CAST(l.total_cost_usd AS REAL)), 0) as cost
         FROM proxy_request_logs l
         WHERE {effective_filter}
         GROUP BY ds
         ORDER BY cnt DESC"
    );

    let mut stmt = conn.prepare(&sql)?;

    let rows = stmt.query_map([], |row| {
        Ok(DataSourceSummary {
            data_source: row.get(0)?,
            request_count: row.get::<_, i64>(1)? as u32,
            total_cost_usd: format!("{:.6}", row.get::<_, f64>(2)?),
        })
    })?;

    let mut summaries = Vec::new();
    for row in rows {
        summaries.push(row.map_err(|e| AppError::Database(e.to_string()))?);
    }

    Ok(summaries)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pricing_test_message(model: &str) -> ParsedAssistantUsage {
        ParsedAssistantUsage {
            message_id: "pricing-test".to_string(),
            model: model.to_string(),
            input_tokens: 100,
            output_tokens: 20,
            cache_read_tokens: 10,
            cache_creation_tokens: 5,
            cache_creation_1h_tokens: 2,
            stop_reason: Some("end_turn".to_string()),
            timestamp: Some("2026-06-07T13:01:23Z".to_string()),
            session_id: Some("pricing-session".to_string()),
        }
    }

    fn seed_test_pricing(conn: &rusqlite::Connection, model: &str, factor: u32) {
        conn.execute(
            "INSERT OR REPLACE INTO model_pricing (
                model_id, display_name, input_cost_per_million, output_cost_per_million,
                cache_read_cost_per_million, cache_creation_cost_per_million
             ) VALUES (?1, ?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![
                model,
                factor.to_string(),
                (2 * factor).to_string(),
                (3 * factor).to_string(),
                (4 * factor).to_string(),
            ],
        )
        .unwrap();
    }

    fn assert_test_costs(costs: &[String; 5], factor: u32, output_tokens: u32) {
        let output = Decimal::from(output_tokens * 2 * factor) / Decimal::from(1_000_000);
        let expected = [
            Decimal::new(100 * i64::from(factor), 6),
            output,
            Decimal::new(30 * i64::from(factor), 6),
            // 3 five-minute tokens + 2 one-hour tokens at 1.6x the write rate.
            Decimal::new(248 * i64::from(factor), 7),
            Decimal::new(1548 * i64::from(factor), 7) + output,
        ];
        let actual: [Decimal; 5] = std::array::from_fn(|index| costs[index].parse().unwrap());
        assert_eq!(actual, expected);
    }

    #[test]
    fn test_transaction_pricing_cache_reuses_hits_misses_and_streamed_updates(
    ) -> Result<(), AppError> {
        let db = Database::memory()?;
        let conn = lock_conn!(db.conn);
        let tx = conn.unchecked_transaction()?;
        let models = [
            "pricing-model-a",
            "pricing-model-b",
            "pricing-model-missing",
        ];
        seed_test_pricing(&tx, models[0], 1);
        seed_test_pricing(&tx, models[1], 2);
        let mut cache = SessionPricingCache::default();
        let mut uncached_lookups = 0;

        for index in 0..100 {
            for (model_index, model) in models.iter().enumerate() {
                let msg = pricing_test_message(model);
                // A fresh cache per response reproduces the old lookup frequency.
                let mut uncached = SessionPricingCache::default();
                let expected = session_costs(&tx, &msg, &mut uncached);
                uncached_lookups += uncached.lookup_count;
                if model_index < 2 {
                    assert_test_costs(&expected, model_index as u32 + 1, msg.output_tokens);
                } else {
                    assert_eq!(expected, std::array::from_fn(|_| "0".to_string()));
                }
                let id = format!("session:pricing-{model_index}-{index}");
                assert_eq!(
                    upsert_session_log_entry_on_conn(&tx, &id, &msg, None, &mut cache)?,
                    SessionRowOutcome::Inserted
                );
                let stored: [String; 5] = tx.query_row(
                    "SELECT input_cost_usd, output_cost_usd, cache_read_cost_usd,
                            cache_creation_cost_usd, total_cost_usd
                     FROM proxy_request_logs WHERE request_id = ?1",
                    [&id],
                    |row| {
                        Ok([
                            row.get(0)?,
                            row.get(1)?,
                            row.get(2)?,
                            row.get(3)?,
                            row.get(4)?,
                        ])
                    },
                )?;
                assert_eq!(stored, expected);
            }
        }
        assert_eq!(uncached_lookups, 300);
        assert_eq!(cache.lookup_count, 3);

        // Completing a partial reply shares the same model lookup with inserts.
        let mut completed = pricing_test_message(models[0]);
        completed.output_tokens = 40;
        assert_eq!(
            upsert_session_log_entry_on_conn(
                &tx,
                "session:pricing-0-0",
                &completed,
                None,
                &mut cache,
            )?,
            SessionRowOutcome::Updated
        );
        let total: String = tx.query_row(
            "SELECT total_cost_usd FROM proxy_request_logs WHERE request_id = ?1",
            ["session:pricing-0-0"],
            |row| row.get(0),
        )?;
        assert_eq!(total.parse::<Decimal>().unwrap(), Decimal::new(2348, 7));
        assert_eq!(cache.lookup_count, 3);
        tx.commit()?;
        Ok(())
    }

    #[test]
    fn test_new_transaction_observes_updated_and_previously_missing_pricing() -> Result<(), AppError>
    {
        let db = Database::memory()?;
        let conn = lock_conn!(db.conn);
        let priced = pricing_test_message("pricing-model-existing");
        let missing = pricing_test_message("pricing-model-new");
        seed_test_pricing(&conn, &priced.model, 1);
        {
            let tx = conn.unchecked_transaction()?;
            let mut cache = SessionPricingCache::default();
            for _ in 0..2 {
                assert_test_costs(&session_costs(&tx, &priced, &mut cache), 1, 20);
                assert_eq!(
                    session_costs(&tx, &missing, &mut cache),
                    std::array::from_fn(|_| "0".to_string())
                );
            }
            assert_eq!(cache.lookup_count, 2);
            tx.commit()?;
        }
        seed_test_pricing(&conn, &priced.model, 2);
        seed_test_pricing(&conn, &missing.model, 3);
        {
            let tx = conn.unchecked_transaction()?;
            let mut cache = SessionPricingCache::default();
            assert_test_costs(&session_costs(&tx, &priced, &mut cache), 2, 20);
            assert_test_costs(&session_costs(&tx, &missing, &mut cache), 3, 20);
            assert_eq!(cache.lookup_count, 2);
            tx.commit()?;
        }
        Ok(())
    }

    #[test]
    fn sync_result_notification_is_coalesced_to_one_call() {
        crate::usage_events::take_test_notify_count();
        notify_sync_result(&SessionSyncResult::default());
        let result = SessionSyncResult {
            imported: 25,
            ..SessionSyncResult::default()
        };
        notify_sync_result(&result);
        assert_eq!(crate::usage_events::take_test_notify_count(), 1);
    }

    #[test]
    fn last_sync_completed_at_only_moves_forward() {
        // Other tests run sync_all_unlocked and record "now"; a time an hour later keeps clear of them
        let later = chrono::Utc::now().timestamp_millis() + 3_600_000;
        record_sync_completed(later);
        assert_eq!(last_sync_completed_at(), Some(later));

        record_sync_completed(later - 1_000);
        assert_eq!(last_sync_completed_at(), Some(later));
    }

    #[tokio::test]
    async fn session_sync_mutex_serializes_callers() {
        let first = session_sync_mutex().lock().await;
        assert!(session_sync_mutex().try_lock().is_err());
        drop(first);
        assert!(session_sync_mutex().try_lock().is_ok());
    }

    #[test]
    fn test_parse_usage_from_jsonl_line() {
        let line = r#"{"type":"assistant","message":{"id":"msg_test123","model":"claude-opus-4-6","usage":{"input_tokens":3,"output_tokens":150,"cache_read_input_tokens":5000,"cache_creation_input_tokens":10000},"stop_reason":"end_turn"},"timestamp":"2026-04-05T12:00:00Z","sessionId":"session-abc"}"#;

        let value: serde_json::Value = serde_json::from_str(line).unwrap();
        assert_eq!(
            value.get("type").and_then(|t| t.as_str()),
            Some("assistant")
        );

        let message = value.get("message").unwrap();
        let usage = message.get("usage").unwrap();

        assert_eq!(usage.get("input_tokens").unwrap().as_u64().unwrap(), 3);
        assert_eq!(usage.get("output_tokens").unwrap().as_u64().unwrap(), 150);
        assert_eq!(
            usage
                .get("cache_read_input_tokens")
                .unwrap()
                .as_u64()
                .unwrap(),
            5000
        );
        assert_eq!(
            usage
                .get("cache_creation_input_tokens")
                .unwrap()
                .as_u64()
                .unwrap(),
            10000
        );
        assert_eq!(
            message.get("stop_reason").unwrap().as_str().unwrap(),
            "end_turn"
        );
    }

    #[test]
    fn test_dedup_by_message_id() {
        // With several entries for one message.id, the one with a stop_reason is taken
        let mut messages: HashMap<String, ParsedAssistantUsage> = HashMap::new();

        // A middle entry (no stop_reason)
        let intermediate = ParsedAssistantUsage {
            message_id: "msg_1".to_string(),
            model: "claude-opus-4-6".to_string(),
            input_tokens: 3,
            output_tokens: 26,
            cache_read_tokens: 5000,
            cache_creation_tokens: 10000,
            cache_creation_1h_tokens: 0,
            stop_reason: None,
            timestamp: Some("2026-04-05T12:00:00Z".to_string()),
            session_id: None,
        };
        messages.insert("msg_1".to_string(), intermediate);

        // The final entry (with a stop_reason)
        let final_entry = ParsedAssistantUsage {
            message_id: "msg_1".to_string(),
            model: "claude-opus-4-6".to_string(),
            input_tokens: 3,
            output_tokens: 1349,
            cache_read_tokens: 5000,
            cache_creation_tokens: 10000,
            cache_creation_1h_tokens: 0,
            stop_reason: Some("end_turn".to_string()),
            timestamp: Some("2026-04-05T12:00:00Z".to_string()),
            session_id: None,
        };

        // It should replace
        let should_replace = final_entry.stop_reason.is_some()
            && messages.get("msg_1").unwrap().stop_reason.is_none();
        assert!(should_replace);

        messages.insert("msg_1".to_string(), final_entry);
        assert_eq!(messages.get("msg_1").unwrap().output_tokens, 1349);
    }

    #[test]
    fn test_insert_claude_session_skips_matching_proxy_log() -> Result<(), AppError> {
        let db = Database::memory()?;
        {
            let conn = lock_conn!(db.conn);
            conn.execute(
                "INSERT INTO proxy_request_logs (
                    request_id, provider_id, app_type, model, request_model,
                    input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
                    total_cost_usd, latency_ms, status_code, created_at, data_source
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                rusqlite::params![
                    "proxy-different-id",
                    "openai-compatible",
                    "claude",
                    "claude-sonnet-4-5",
                    "claude-sonnet-4-5",
                    100,
                    20,
                    10,
                    5,
                    "0.10",
                    100,
                    200,
                    1000,
                    "proxy"
                ],
            )?;
        }

        let msg = ParsedAssistantUsage {
            message_id: "msg_1".to_string(),
            model: "claude-sonnet-4-5".to_string(),
            input_tokens: 100,
            output_tokens: 20,
            cache_read_tokens: 10,
            cache_creation_tokens: 5,
            cache_creation_1h_tokens: 0,
            stop_reason: Some("end_turn".to_string()),
            timestamp: Some("1970-01-01T00:16:45Z".to_string()),
            session_id: Some("session-1".to_string()),
        };

        let outcome = {
            let conn = lock_conn!(db.conn);
            upsert_session_log_entry_on_conn(
                &conn,
                "session:msg_1",
                &msg,
                None,
                &mut SessionPricingCache::default(),
            )?
        };
        assert_eq!(outcome, SessionRowOutcome::Skipped);

        let conn = lock_conn!(db.conn);
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM proxy_request_logs", [], |row| {
            row.get(0)
        })?;
        assert_eq!(count, 1);

        Ok(())
    }

    #[test]
    fn test_collect_jsonl_files_includes_subagents() {
        let tmp =
            std::env::temp_dir().join(format!("shoal-workbench-test-{}", uuid::Uuid::new_v4()));
        let project = tmp.join("project");
        let session_dir = project.join("test-session");
        let subagents_dir = session_dir.join("subagents");
        fs::create_dir_all(&subagents_dir).unwrap();

        fs::write(project.join("main.jsonl"), "{}").unwrap();
        fs::write(subagents_dir.join("agent-abc.jsonl"), "{}").unwrap();

        let files = collect_jsonl_files(&tmp);
        assert_eq!(files.len(), 2);
        let paths: Vec<String> = files
            .iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect();
        assert!(paths.iter().any(|p| p.contains("main.jsonl")));
        assert!(paths.iter().any(|p| p.contains("agent-abc.jsonl")));

        fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn test_collect_jsonl_files_includes_workflow_subagents() {
        // A Claude Code Workflow nests its subagent transcripts under
        // <project>/SESSION_ID/subagents/workflows/wf_<ID>/, one level deeper than ordinary subagents.
        let tmp =
            std::env::temp_dir().join(format!("shoal-workbench-test-{}", uuid::Uuid::new_v4()));
        let project = tmp.join("project");
        let session_dir = project.join("test-session");
        let subagents_dir = session_dir.join("subagents");
        let wf_dir = subagents_dir.join("workflows").join("wf_test123");
        fs::create_dir_all(&wf_dir).unwrap();

        fs::write(project.join("main.jsonl"), "{}").unwrap();
        fs::write(subagents_dir.join("agent-plain.jsonl"), "{}").unwrap();
        fs::write(wf_dir.join("agent-wf.jsonl"), "{}").unwrap();
        // journal.jsonl is collected too, but yields 0 records since it has no assistant lines
        fs::write(wf_dir.join("journal.jsonl"), "{}").unwrap();

        let files = collect_jsonl_files(&tmp);
        let paths: Vec<String> = files
            .iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect();

        // Main session + ordinary subagent + Workflow subagent (agent-wf + journal) = 4
        assert_eq!(files.len(), 4);
        assert!(paths.iter().any(|p| p.contains("main.jsonl")));
        assert!(paths.iter().any(|p| p.contains("agent-plain.jsonl")));
        assert!(
            paths.iter().any(|p| p.contains("agent-wf.jsonl")),
            "the Workflow subagent transcript must be collected"
        );

        fs::remove_dir_all(&tmp).ok();
    }

    /// One assistant JSONL line with billable tokens
    fn assistant_line(msg_id: &str, output_tokens: u32) -> String {
        format!(
            r#"{{"type":"assistant","message":{{"id":"{msg_id}","model":"claude-opus-4-8","usage":{{"input_tokens":10,"output_tokens":{output_tokens},"cache_read_input_tokens":100,"cache_creation_input_tokens":50}},"stop_reason":"end_turn"}},"timestamp":"2026-06-07T13:01:23Z","sessionId":"session-x"}}"#
        )
    }

    fn byte_cursor(db: &Database, path: &Path) -> Option<i64> {
        load_sync_cursors(db)
            .unwrap()
            .get(path.to_string_lossy().as_ref())
            .and_then(|c| c.last_byte_offset)
    }

    fn sync_with_cursor(db: &Database, path: &Path) -> Result<ClaudeFileSync, AppError> {
        let cursors = load_sync_cursors(db)?;
        let cursor = cursors.get(path.to_string_lossy().as_ref()).cloned();
        sync_single_file(db, path, cursor.as_ref())
    }

    fn bump_mtime(path: &Path) {
        // Two writes in a test may fall into one tick of the file system's mtime precision; the mtime is
        // moved on explicitly so the second scan is not stopped by the mtime check
        let later = SystemTime::now() + std::time::Duration::from_secs(2);
        let file = fs::OpenOptions::new().append(true).open(path).unwrap();
        file.set_times(fs::FileTimes::new().set_modified(later))
            .unwrap();
    }

    #[test]
    fn test_incremental_append_advances_byte_cursor() -> Result<(), AppError> {
        let db = Database::memory()?;
        let tmp =
            std::env::temp_dir().join(format!("shoal-workbench-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let file = tmp.join("session.jsonl");

        fs::write(
            &file,
            format!(
                "{}\n{}\n",
                assistant_line("msg_a", 5),
                assistant_line("msg_b", 6)
            ),
        )
        .unwrap();
        let first = sync_with_cursor(&db, &file)?;
        assert_eq!(first.imported, 2);
        assert!(!first.incomplete_tail);
        let size_after_first = fs::metadata(&file).unwrap().len() as i64;
        assert_eq!(byte_cursor(&db, &file), Some(size_after_first));

        // After two lines are appended only they are imported, and the cursor moves to the new end
        let mut content = fs::read(&file).unwrap();
        content.extend_from_slice(format!("{}\n", assistant_line("msg_c", 7)).as_bytes());
        fs::write(&file, &content).unwrap();
        bump_mtime(&file);
        let second = sync_with_cursor(&db, &file)?;
        assert_eq!((second.imported, second.skipped), (1, 0));
        let size_after_second = fs::metadata(&file).unwrap().len() as i64;
        assert_eq!(byte_cursor(&db, &file), Some(size_after_second));

        fs::remove_dir_all(&tmp).ok();
        Ok(())
    }

    #[test]
    fn test_complete_tail_without_newline_imports_but_holds_cursor() -> Result<(), AppError> {
        // The last piece is complete JSON without a newline: it is imported (no data lost), but the cursor
        // stays at the end of the last complete line. Once the newline is added, the rescan counts nothing
        // twice thanks to the request_id check
        let db = Database::memory()?;
        let tmp =
            std::env::temp_dir().join(format!("shoal-workbench-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let file = tmp.join("session.jsonl");

        let first_line = format!("{}\n", assistant_line("msg_a", 5));
        fs::write(
            &file,
            format!("{first_line}{}", assistant_line("msg_tail", 6)),
        )
        .unwrap();
        let first = sync_with_cursor(&db, &file)?;
        assert_eq!(
            first.imported, 2,
            "a complete last piece without a newline must be imported too"
        );
        assert!(first.incomplete_tail);
        assert_eq!(
            byte_cursor(&db, &file),
            Some(first_line.len() as i64),
            "the cursor must not pass a piece that is not closed"
        );

        // Add the newline and append a new line: the last piece is scanned again but dropped as a duplicate,
        // and only the new line is imported
        let mut content = fs::read(&file).unwrap();
        content.extend_from_slice(format!("\n{}\n", assistant_line("msg_c", 7)).as_bytes());
        fs::write(&file, &content).unwrap();
        bump_mtime(&file);
        let second = sync_with_cursor(&db, &file)?;
        assert_eq!((second.imported, second.skipped), (1, 1));
        assert!(!second.incomplete_tail);

        fs::remove_dir_all(&tmp).ok();
        Ok(())
    }

    #[test]
    fn test_partial_line_completed_later_is_not_lost() -> Result<(), AppError> {
        // Regression (the line-number cursor's data loss): when the writer stopped in the middle of a line,
        // the old code counted the half line in the line cursor, and once completed the line was skipped for
        // good because line_offset had counted it. The byte cursor only moves past the last complete line, so
        // the completed line must be imported
        let db = Database::memory()?;
        let tmp =
            std::env::temp_dir().join(format!("shoal-workbench-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let file = tmp.join("session.jsonl");

        let first_line = format!("{}\n", assistant_line("msg_a", 5));
        let full_second = assistant_line("msg_partial", 6);
        let (head, rest) = full_second.split_at(full_second.len() / 2);
        fs::write(&file, format!("{first_line}{head}")).unwrap();
        let first = sync_with_cursor(&db, &file)?;
        assert_eq!(
            first.imported, 1,
            "a half line cannot be parsed; only the complete line is imported"
        );
        assert!(first.incomplete_tail);
        assert_eq!(byte_cursor(&db, &file), Some(first_line.len() as i64));

        let mut content = fs::read(&file).unwrap();
        content.extend_from_slice(format!("{rest}\n").as_bytes());
        fs::write(&file, &content).unwrap();
        bump_mtime(&file);
        let second = sync_with_cursor(&db, &file)?;
        assert_eq!(
            second.imported, 1,
            "the completed line must be imported and not lost to the cursor"
        );

        let conn = lock_conn!(db.conn);
        let exists: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM proxy_request_logs WHERE request_id = 'session:msg_partial')",
            [],
            |row| row.get(0),
        )?;
        assert!(exists);
        drop(conn);

        fs::remove_dir_all(&tmp).ok();
        Ok(())
    }

    #[test]
    fn test_truncated_file_pins_cursor_at_eof_without_replay() -> Result<(), AppError> {
        // The file was truncated from outside (the cursor is past the new size): the cursor is pinned to the
        // current end and no old range is replayed. The case that matters: the detail rows were pruned by
        // rollup_and_prune (here they are deleted after the import), so the request_id check is blind. A
        // rescan from the start would re-import the msg_a left in the truncated file and add it again at the
        // next rollup. The price, on purpose: msg_a is not replayed either; losing a line is better than
        // counting twice
        let db = Database::memory()?;
        let tmp =
            std::env::temp_dir().join(format!("shoal-workbench-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let file = tmp.join("session.jsonl");

        fs::write(
            &file,
            format!(
                "{}\n{}\n",
                assistant_line("msg_a", 5),
                assistant_line("msg_b", 6)
            ),
        )
        .unwrap();
        assert_eq!(sync_with_cursor(&db, &file)?.imported, 2);

        // As if the rollup had pruned the detail rows
        {
            let conn = lock_conn!(db.conn);
            conn.execute("DELETE FROM proxy_request_logs", [])?;
        }

        fs::write(&file, format!("{}\n", assistant_line("msg_a", 5))).unwrap();
        bump_mtime(&file);
        let rescan = sync_with_cursor(&db, &file)?;
        assert_eq!(
            (rescan.imported, rescan.skipped),
            (0, 0),
            "no old range is replayed after a truncation"
        );
        assert_eq!(
            rescan.pinned_rewrite,
            Some("截断"),
            "a skip for good must be reported, not pass as a silent success"
        );
        let size = fs::metadata(&file).unwrap().len() as i64;
        assert_eq!(
            byte_cursor(&db, &file),
            Some(size),
            "the cursor is pinned to the current end"
        );
        {
            let conn = lock_conn!(db.conn);
            let rows: i64 =
                conn.query_row("SELECT COUNT(*) FROM proxy_request_logs", [], |r| r.get(0))?;
            assert_eq!(rows, 0, "pruned detail rows must not be imported again");
        }

        // Once pinned, appends are read incrementally again
        let mut content = fs::read(&file).unwrap();
        content.extend_from_slice(format!("{}\n", assistant_line("msg_c", 7)).as_bytes());
        fs::write(&file, &content).unwrap();
        bump_mtime(&file);
        let after = sync_with_cursor(&db, &file)?;
        assert_eq!(
            (after.imported, after.skipped),
            (1, 0),
            "appends are incremental again"
        );

        fs::remove_dir_all(&tmp).ok();
        Ok(())
    }

    #[test]
    fn test_same_size_rewrite_detected_by_tail_fingerprint() -> Result<(), AppError> {
        // A rewrite of the same size cannot be seen from the size (the cursor is still in range); only the
        // fingerprint of the bytes before the cursor finds it. When found, the cursor is pinned to the end
        // in the same way and nothing is replayed: the rewritten content may contain pruned old events, and
        // both cutting in at the old offset and scanning again from the start would count twice
        let db = Database::memory()?;
        let tmp =
            std::env::temp_dir().join(format!("shoal-workbench-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let file = tmp.join("session.jsonl");

        fs::write(&file, format!("{}\n", assistant_line("msg_a", 5))).unwrap();
        assert_eq!(sync_with_cursor(&db, &file)?.imported, 1);
        let original_size = fs::metadata(&file).unwrap().len() as i64;

        // A rewrite with different content of the same length (msg_x has as many bytes as msg_a)
        fs::write(&file, format!("{}\n", assistant_line("msg_x", 5))).unwrap();
        bump_mtime(&file);
        assert_eq!(
            fs::metadata(&file).unwrap().len() as i64,
            original_size,
            "precondition: the file's size is unchanged after the rewrite"
        );
        let rescan = sync_with_cursor(&db, &file)?;
        assert_eq!(
            (rescan.imported, rescan.skipped),
            (0, 0),
            "rewritten content is not replayed after the fingerprint fails to match"
        );
        assert_eq!(
            rescan.pinned_rewrite,
            Some("重写"),
            "a skip for good must be reported, not pass as a silent success"
        );
        {
            let conn = lock_conn!(db.conn);
            let msg_x_rows: i64 = conn.query_row(
                "SELECT COUNT(*) FROM proxy_request_logs WHERE request_id = ?1",
                rusqlite::params![format!("{}msg_x", crate::parser::SESSION_REQUEST_ID_PREFIX)],
                |row| row.get(0),
            )?;
            assert_eq!(msg_x_rows, 0, "rewritten content must not be stored");
        }
        assert_eq!(byte_cursor(&db, &file), Some(original_size));

        // The fingerprint now follows the new content: later appends are incremental again
        let mut content = fs::read(&file).unwrap();
        content.extend_from_slice(format!("{}\n", assistant_line("msg_c", 7)).as_bytes());
        fs::write(&file, &content).unwrap();
        bump_mtime(&file);
        let after = sync_with_cursor(&db, &file)?;
        assert_eq!(
            (after.imported, after.skipped),
            (1, 0),
            "appends are incremental again"
        );

        fs::remove_dir_all(&tmp).ok();
        Ok(())
    }

    #[test]
    fn test_legacy_line_cursor_converts_without_reimport() -> Result<(), AppError> {
        // The upgrade path: an old row has only a line-number cursor (last_byte_offset is NULL) → the first L
        // lines are skipped by line number, which becomes a byte position, and only the new lines after it
        // are imported. The case that matters: msg_a's detail row was pruned by rollup_and_prune (here it
        // is left out on purpose), so the request_id check cannot see it. A full re-read would re-import
        // msg_a and add it again at the next rollup
        let db = Database::memory()?;
        let tmp =
            std::env::temp_dir().join(format!("shoal-workbench-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let file = tmp.join("session.jsonl");
        let file_path_str = file.to_string_lossy().to_string();

        fs::write(
            &file,
            format!(
                "{}\n{}\n",
                assistant_line("msg_a", 5),
                assistant_line("msg_b", 6)
            ),
        )
        .unwrap();

        // A cursor from the old version: line number 1 (the old code imported msg_a, and its detail row is
        // pruned), no byte cursor, an old mtime
        {
            let conn = lock_conn!(db.conn);
            conn.execute(
                "INSERT INTO session_log_sync (file_path, last_modified, last_line_offset, last_synced_at)
                 VALUES (?1, 1, 1, 1)",
                rusqlite::params![file_path_str],
            )?;
        }

        let result = sync_with_cursor(&db, &file)?;
        assert_eq!(
            (result.imported, result.skipped),
            (1, 0),
            "only msg_b after the line cursor is imported; the pruned msg_a is not imported again"
        );
        let conn = lock_conn!(db.conn);
        let msg_a_rows: i64 = conn.query_row(
            "SELECT COUNT(*) FROM proxy_request_logs WHERE request_id = ?1",
            rusqlite::params![format!("{}msg_a", crate::parser::SESSION_REQUEST_ID_PREFIX)],
            |row| row.get(0),
        )?;
        drop(conn);
        assert_eq!(msg_a_rows, 0, "msg_a must not be imported again");
        let size = fs::metadata(&file).unwrap().len() as i64;
        assert_eq!(
            byte_cursor(&db, &file),
            Some(size),
            "the byte cursor is written after the conversion"
        );

        fs::remove_dir_all(&tmp).ok();
        Ok(())
    }

    #[test]
    fn test_legacy_line_cursor_beyond_eof_imports_nothing() -> Result<(), AppError> {
        // A line cursor beyond the file's lines (shorter after a truncation or rewrite): the conversion stops
        // at the end and imports nothing, which equals the old line cursor's behaviour on a truncated file
        // ("new content with smaller line numbers is skipped")
        let db = Database::memory()?;
        let tmp =
            std::env::temp_dir().join(format!("shoal-workbench-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let file = tmp.join("session.jsonl");
        let file_path_str = file.to_string_lossy().to_string();

        fs::write(&file, format!("{}\n", assistant_line("msg_a", 5))).unwrap();
        {
            let conn = lock_conn!(db.conn);
            conn.execute(
                "INSERT INTO session_log_sync (file_path, last_modified, last_line_offset, last_synced_at)
                 VALUES (?1, 1, 5, 1)",
                rusqlite::params![file_path_str],
            )?;
        }

        let result = sync_with_cursor(&db, &file)?;
        assert_eq!((result.imported, result.skipped), (0, 0));
        let size = fs::metadata(&file).unwrap().len() as i64;
        assert_eq!(
            byte_cursor(&db, &file),
            Some(size),
            "the cursor stops at the end"
        );

        fs::remove_dir_all(&tmp).ok();
        Ok(())
    }

    #[test]
    fn test_sync_imports_billable_message_without_stop_reason() -> Result<(), AppError> {
        // Regression: a message without a stop_reason but with real cache or input cost (common for Workflows
        // and subagents: only the message_start snapshot, no final block) must be counted, not dropped whole
        // for the missing stop_reason or output == 0. A placeholder line with all token counts 0 is still
        // skipped.
        let db = Database::memory()?;
        let tmp =
            std::env::temp_dir().join(format!("shoal-workbench-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let file = tmp.join("agent-wf.jsonl");

        // Line 1: no stop_reason, output=1, but large cache_read and cache_creation → imported
        // Line 2: every token count 0 → skipped (nothing to bill)
        let billable = r#"{"type":"assistant","message":{"id":"msg_nostop","model":"claude-opus-4-8","usage":{"input_tokens":2,"output_tokens":1,"cache_read_input_tokens":48719,"cache_creation_input_tokens":2061}},"timestamp":"2026-06-07T13:01:23Z","sessionId":"session-wf"}"#;
        let empty = r#"{"type":"assistant","message":{"id":"msg_empty","model":"claude-opus-4-8","usage":{"input_tokens":0,"output_tokens":0,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}},"timestamp":"2026-06-07T13:01:24Z","sessionId":"session-wf"}"#;
        fs::write(&file, format!("{billable}\n{empty}\n")).unwrap();

        let file_sync = sync_single_file(&db, &file, None)?;
        assert_eq!(
            file_sync.imported, 1,
            "a message with cache cost but no stop_reason must be imported"
        );

        let conn = lock_conn!(db.conn);
        let cache_read: i64 = conn.query_row(
            "SELECT cache_read_tokens FROM proxy_request_logs WHERE request_id = 'session:msg_nostop'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(cache_read, 48719, "cache_read must be recorded in full");
        let empty_exists: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM proxy_request_logs WHERE request_id = 'session:msg_empty')",
            [],
            |row| row.get(0),
        )?;
        assert!(
            !empty_exists,
            "a message with all token counts 0 is skipped"
        );
        drop(conn);

        fs::remove_dir_all(&tmp).ok();
        Ok(())
    }

    #[test]
    fn test_sync_bills_1h_cache_writes_at_1h_rate() -> Result<(), AppError> {
        let db = Database::memory()?;
        let tmp =
            std::env::temp_dir().join(format!("shoal-workbench-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let file = tmp.join("session.jsonl");

        // cache_creation_input_tokens = the 5-minute writes + the 1-hour writes
        let line = r#"{"type":"assistant","message":{"id":"msg_1h","model":"claude-opus-4-8","usage":{"input_tokens":2,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":1000,"cache_creation":{"ephemeral_5m_input_tokens":400,"ephemeral_1h_input_tokens":600}},"stop_reason":"end_turn"},"timestamp":"2026-06-07T13:01:23Z","sessionId":"session-1h"}"#;
        fs::write(&file, format!("{line}\n")).unwrap();
        assert_eq!(sync_single_file(&db, &file, None)?.imported, 1);

        let conn = lock_conn!(db.conn);
        let cache_creation_cost: String = conn.query_row(
            "SELECT cache_creation_cost_usd FROM proxy_request_logs WHERE request_id = 'session:msg_1h'",
            [],
            |row| row.get(0),
        )?;
        // claude-opus-4-8: 400 × $6.25/M + 600 × $10/M = 0.0085
        assert_eq!(
            cache_creation_cost.parse::<Decimal>().unwrap(),
            Decimal::new(85, 4)
        );
        drop(conn);

        fs::remove_dir_all(&tmp).ok();
        Ok(())
    }

    fn chain_uuid(n: u8) -> String {
        format!("00000000-0000-4000-8000-0000000000{n:02x}")
    }

    /// A log line without usage (a user message, a tool result, an attachment): only chain information
    fn chain_line(kind: &str, uuid: u8, parent: Option<u8>, timestamp: &str) -> String {
        let parent = parent.map_or("null".to_string(), |p| format!("\"{}\"", chain_uuid(p)));
        format!(
            r#"{{"parentUuid":{parent},"type":"{kind}","uuid":"{}","timestamp":"{timestamp}","sessionId":"session-t"}}"#,
            chain_uuid(uuid)
        )
    }

    /// One content block of a reply. The blocks of a reply share the message.id and the final usage (the
    /// way a main session writes: the whole reply at once when it ends)
    fn assistant_block(
        msg_id: &str,
        uuid: u8,
        parent: u8,
        block_index: u32,
        timestamp: &str,
    ) -> String {
        assistant_block_with(msg_id, uuid, parent, block_index, timestamp, 900, true)
    }

    /// A subagent writes block by block: a block that is not the last carries only the output tokens so
    /// far and no stop_reason
    fn assistant_block_with(
        msg_id: &str,
        uuid: u8,
        parent: u8,
        block_index: u32,
        timestamp: &str,
        output_tokens: u32,
        finished: bool,
    ) -> String {
        let stop_reason = if finished { "\"tool_use\"" } else { "null" };
        format!(
            r#"{{"parentUuid":"{}","type":"assistant","uuid":"{}","apiBlockIndex":{block_index},"message":{{"id":"{msg_id}","model":"claude-opus-4-8","usage":{{"input_tokens":10,"output_tokens":{output_tokens},"cache_read_input_tokens":0,"cache_creation_input_tokens":0}},"stop_reason":{stop_reason}}},"timestamp":"{timestamp}","sessionId":"session-t"}}"#,
            chain_uuid(parent),
            chain_uuid(uuid)
        )
    }

    /// The reply's first block is a thinking block, with the `thinkingDurationMs` Claude Code records
    fn thinking_block(
        msg_id: &str,
        uuid: u8,
        parent: u8,
        timestamp: &str,
        thinking_duration_ms: i64,
        finished: bool,
    ) -> String {
        let stop_reason = if finished { "\"tool_use\"" } else { "null" };
        format!(
            r#"{{"parentUuid":"{}","type":"assistant","uuid":"{}","message":{{"id":"{msg_id}","model":"claude-opus-4-8","content":[{{"type":"thinking","thinking":""}}],"usage":{{"input_tokens":10,"output_tokens":900,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}},"stop_reason":{stop_reason}}},"thinkingDurationMs":{thinking_duration_ms},"apiBlockIndex":0,"timestamp":"{timestamp}","sessionId":"session-t"}}"#,
            chain_uuid(parent),
            chain_uuid(uuid)
        )
    }

    fn first_token_of(db: &Database, msg_id: &str) -> Option<i64> {
        let conn = db.conn.lock().unwrap();
        conn.query_row(
            "SELECT first_token_ms FROM proxy_request_logs WHERE request_id = ?1",
            [format!("session:{msg_id}")],
            |row| row.get(0),
        )
        .unwrap()
    }

    fn append_lines(file: &Path, lines: &[String]) {
        let mut content = fs::read(file).unwrap_or_default();
        content.extend_from_slice((lines.join("\n") + "\n").as_bytes());
        fs::write(file, &content).unwrap();
        bump_mtime(file);
    }

    /// (output tokens, total cost, latency)
    fn stored_row(db: &Database, msg_id: &str) -> Option<(i64, String, i64)> {
        let conn = db.conn.lock().unwrap();
        conn.query_row(
            "SELECT output_tokens, total_cost_usd, latency_ms FROM proxy_request_logs
             WHERE request_id = ?1",
            [format!("session:{msg_id}")],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .unwrap()
    }

    fn latency_of(db: &Database, msg_id: &str) -> i64 {
        let conn = db.conn.lock().unwrap();
        conn.query_row(
            "SELECT latency_ms FROM proxy_request_logs WHERE request_id = ?1",
            [format!("session:{msg_id}")],
            |row| row.get(0),
        )
        .unwrap()
    }

    fn temp_session_file() -> (PathBuf, PathBuf) {
        let tmp =
            std::env::temp_dir().join(format!("shoal-workbench-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let file = tmp.join("session.jsonl");
        (tmp, file)
    }

    #[test]
    fn test_latency_spans_from_tool_result_to_last_block() -> Result<(), AppError> {
        let db = Database::memory()?;
        let (tmp, file) = temp_session_file();
        let lines = [
            // The start: a tool result
            chain_line("user", 1, None, "2026-06-07T13:00:00.000Z"),
            chain_line("attachment", 2, Some(1), "2026-06-07T13:00:00.003Z"),
            // An attachment added after the reply began, with a timestamp later than the first block: it cannot
            // be the start
            chain_line("attachment", 3, Some(2), "2026-06-07T13:00:05.001Z"),
            assistant_block("msg_t", 4, 3, 0, "2026-06-07T13:00:05.000Z"),
            assistant_block("msg_t", 5, 4, 1, "2026-06-07T13:00:07.000Z"),
            // Parallel tool calls: the earlier tool's result sits between two blocks of the same reply
            chain_line("user", 6, Some(5), "2026-06-07T13:00:08.000Z"),
            assistant_block("msg_t", 7, 6, 2, "2026-06-07T13:00:12.500Z"),
        ];
        fs::write(&file, lines.join("\n") + "\n").unwrap();

        let file_sync = sync_single_file(&db, &file, None)?;
        assert_eq!(file_sync.imported, 1);
        assert_eq!(latency_of(&db, "msg_t"), 12_500);

        fs::remove_dir_all(&tmp).ok();
        Ok(())
    }

    #[test]
    fn test_first_token_is_derived_from_a_leading_thinking_block() -> Result<(), AppError> {
        let db = Database::memory()?;
        let (tmp, file) = temp_session_file();
        let lines = [
            // Thinking took 3 seconds and was finished at 5 seconds: the first token is at 2 seconds
            chain_line("user", 1, None, "2026-06-07T13:00:00.000Z"),
            thinking_block("msg_think", 2, 1, "2026-06-07T13:00:05.000Z", 3_000, true),
            assistant_block("msg_think", 3, 2, 1, "2026-06-07T13:00:09.000Z"),
            // The first block is a tool call: its timestamp is only when it was finished, which gives no first
            // token
            chain_line("user", 4, Some(3), "2026-06-07T13:00:10.000Z"),
            assistant_block("msg_tool", 5, 4, 0, "2026-06-07T13:00:14.000Z"),
            // The thinking time is longer than the whole span, so the start does not fit: dropped
            chain_line("user", 6, Some(5), "2026-06-07T13:00:20.000Z"),
            thinking_block("msg_bad", 7, 6, "2026-06-07T13:00:22.000Z", 5_000, true),
        ];
        fs::write(&file, lines.join("\n") + "\n").unwrap();

        sync_single_file(&db, &file, None)?;
        assert_eq!(latency_of(&db, "msg_think"), 9_000);
        assert_eq!(first_token_of(&db, "msg_think"), Some(2_000));
        assert_eq!(latency_of(&db, "msg_tool"), 4_000);
        assert_eq!(first_token_of(&db, "msg_tool"), None);
        assert_eq!(latency_of(&db, "msg_bad"), 2_000);
        assert_eq!(first_token_of(&db, "msg_bad"), None);

        fs::remove_dir_all(&tmp).ok();
        Ok(())
    }

    #[test]
    fn test_first_token_is_filled_in_when_a_partial_reply_completes() -> Result<(), AppError> {
        let db = Database::memory()?;
        let (tmp, file) = temp_session_file();
        // A subagent writes block by block: the sync falls after the first block, when there is no
        // stop_reason yet, and no timing is estimated
        fs::write(
            &file,
            [
                chain_line("user", 1, None, "2026-06-07T13:00:00.000Z"),
                thinking_block("msg_sub", 2, 1, "2026-06-07T13:00:04.000Z", 2_500, false),
            ]
            .join("\n")
                + "\n",
        )
        .unwrap();
        sync_with_cursor(&db, &file)?;
        assert_eq!(first_token_of(&db, "msg_sub"), None);

        // The last block has arrived: the latency and the first token are filled in together (the first
        // token from the first block, seen by looking back before the cursor)
        append_lines(
            &file,
            &[assistant_block_with(
                "msg_sub",
                3,
                2,
                1,
                "2026-06-07T13:00:08.000Z",
                900,
                true,
            )],
        );
        sync_with_cursor(&db, &file)?;
        assert_eq!(latency_of(&db, "msg_sub"), 8_000);
        assert_eq!(first_token_of(&db, "msg_sub"), Some(1_500));

        fs::remove_dir_all(&tmp).ok();
        Ok(())
    }

    #[test]
    fn test_latency_start_is_found_before_the_cursor() -> Result<(), AppError> {
        // The tool result reaches disk first and is read by the round before; the reply is written whole
        // when it ends, so its starting line is before the cursor
        let db = Database::memory()?;
        let (tmp, file) = temp_session_file();
        let before = [
            chain_line("user", 1, None, "2026-06-07T13:00:00.000Z"),
            chain_line("attachment", 2, Some(1), "2026-06-07T13:00:00.003Z"),
        ];
        fs::write(&file, before.join("\n") + "\n").unwrap();
        let first = sync_with_cursor(&db, &file)?;
        assert_eq!(first.imported, 0);

        let mut content = fs::read(&file).unwrap();
        content.extend_from_slice(
            format!(
                "{}\n",
                assistant_block("msg_t", 3, 2, 0, "2026-06-07T13:00:09.000Z")
            )
            .as_bytes(),
        );
        fs::write(&file, &content).unwrap();
        bump_mtime(&file);
        let second = sync_with_cursor(&db, &file)?;
        assert_eq!(second.imported, 1);
        assert_eq!(latency_of(&db, "msg_t"), 9_000);

        fs::remove_dir_all(&tmp).ok();
        Ok(())
    }

    #[test]
    fn test_latency_is_not_estimated_without_a_reliable_start() -> Result<(), AppError> {
        let db = Database::memory()?;
        let (tmp, file) = temp_session_file();
        let lines = [
            chain_line("user", 1, None, "2026-06-07T13:00:00.000Z"),
            // The first block cannot be seen: block 2 appears first, and its parent is the tool result that came
            // in between
            assistant_block("msg_no_first", 2, 1, 2, "2026-06-07T13:00:09.000Z"),
            // The parent line is not in the file
            assistant_block("msg_orphan", 3, 9, 0, "2026-06-07T13:00:20.000Z"),
            // The start and the end are too close for a real request
            chain_line("user", 4, None, "2026-06-07T13:01:00.000Z"),
            assistant_block("msg_instant", 5, 4, 0, "2026-06-07T13:01:00.020Z"),
        ];
        fs::write(&file, lines.join("\n") + "\n").unwrap();

        let file_sync = sync_single_file(&db, &file, None)?;
        assert_eq!(file_sync.imported, 3);
        assert_eq!(latency_of(&db, "msg_no_first"), 0);
        assert_eq!(latency_of(&db, "msg_orphan"), 0);
        assert_eq!(latency_of(&db, "msg_instant"), 0);

        fs::remove_dir_all(&tmp).ok();
        Ok(())
    }

    #[test]
    fn test_partial_subagent_reply_is_completed_by_its_final_block() -> Result<(), AppError> {
        let first_block = [
            chain_line("user", 1, None, "2026-06-07T13:00:00.000Z"),
            // Written block by block: when the first block reaches disk the output tokens are only the first few
            assistant_block_with("msg_s", 2, 1, 0, "2026-06-07T13:00:02.000Z", 5, false),
        ];
        let final_block = [assistant_block_with(
            "msg_s",
            3,
            2,
            1,
            "2026-06-07T13:00:30.000Z",
            4_660,
            true,
        )];

        // The sync falls exactly between two blocks
        let db = Database::memory()?;
        let (tmp, file) = temp_session_file();
        append_lines(&file, &first_block);
        assert_eq!(sync_with_cursor(&db, &file)?.imported, 1);
        assert_eq!(
            stored_row(&db, "msg_s").map(|row| (row.0, row.2)),
            Some((5, 0))
        );
        append_lines(&file, &final_block);
        let second = sync_with_cursor(&db, &file)?;
        assert_eq!((second.imported, second.skipped), (1, 0));

        // For comparison: the whole reply read in one round
        let whole_db = Database::memory()?;
        let (whole_tmp, whole_file) = temp_session_file();
        append_lines(&whole_file, &first_block);
        append_lines(&whole_file, &final_block);
        sync_with_cursor(&whole_db, &whole_file)?;

        let completed = stored_row(&db, "msg_s");
        assert_eq!(completed, stored_row(&whole_db, "msg_s"));
        assert_eq!(completed.map(|row| (row.0, row.2)), Some((4_660, 30_000)));

        // Another round does not fill in again
        bump_mtime(&file);
        let third = sync_with_cursor(&db, &file)?;
        assert_eq!((third.imported, third.skipped), (0, 0));

        fs::remove_dir_all(&tmp).ok();
        fs::remove_dir_all(&whole_tmp).ok();
        Ok(())
    }

    #[test]
    fn test_latency_is_extended_when_later_blocks_arrive() -> Result<(), AppError> {
        // Every block of a main session carries the final usage. When a sync reads in the middle of one
        // write, a shorter latency is worked out from the first blocks, and it must be corrected when the
        // later blocks arrive
        let db = Database::memory()?;
        let (tmp, file) = temp_session_file();
        append_lines(
            &file,
            &[
                chain_line("user", 1, None, "2026-06-07T13:00:00.000Z"),
                assistant_block("msg_t", 2, 1, 0, "2026-06-07T13:00:05.000Z"),
            ],
        );
        sync_with_cursor(&db, &file)?;
        assert_eq!(latency_of(&db, "msg_t"), 5_000);

        append_lines(
            &file,
            &[
                chain_line("user", 3, Some(2), "2026-06-07T13:00:06.000Z"),
                assistant_block("msg_t", 4, 3, 1, "2026-06-07T13:00:12.500Z"),
            ],
        );
        let second = sync_with_cursor(&db, &file)?;
        assert_eq!(second.imported, 1);
        assert_eq!(latency_of(&db, "msg_t"), 12_500);

        fs::remove_dir_all(&tmp).ok();
        Ok(())
    }

    #[test]
    fn test_completed_reply_matching_a_proxy_log_is_removed() -> Result<(), AppError> {
        let db = Database::memory()?;
        let (tmp, file) = temp_session_file();
        append_lines(
            &file,
            &[
                chain_line("user", 1, None, "2026-06-07T13:00:00.000Z"),
                assistant_block_with("msg_p", 2, 1, 0, "2026-06-07T13:00:02.000Z", 5, false),
            ],
        );
        // The middle value does not match the row the router recorded, so it was stored first
        sync_with_cursor(&db, &file)?;
        assert!(stored_row(&db, "msg_p").is_some());

        // After the request ended the router recorded the same request
        {
            let conn = lock_conn!(db.conn);
            conn.execute(
                "INSERT INTO proxy_request_logs (
                    request_id, provider_id, app_type, model, request_model,
                    input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
                    total_cost_usd, latency_ms, status_code, created_at, data_source
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                rusqlite::params![
                    "proxy-id",
                    "p1",
                    "claude",
                    "claude-opus-4-8",
                    "claude-opus-4-8",
                    10,
                    4_660,
                    0,
                    0,
                    "0.10",
                    30_000,
                    200,
                    parse_timestamp_millis("2026-06-07T13:00:30.000Z").unwrap() / 1000,
                    "proxy"
                ],
            )?;
        }
        append_lines(
            &file,
            &[assistant_block_with(
                "msg_p",
                3,
                2,
                1,
                "2026-06-07T13:00:30.000Z",
                4_660,
                true,
            )],
        );
        sync_with_cursor(&db, &file)?;

        assert_eq!(stored_row(&db, "msg_p"), None);
        let conn = lock_conn!(db.conn);
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM proxy_request_logs", [], |row| {
            row.get(0)
        })?;
        assert_eq!(count, 1);
        drop(conn);

        fs::remove_dir_all(&tmp).ok();
        Ok(())
    }
}
