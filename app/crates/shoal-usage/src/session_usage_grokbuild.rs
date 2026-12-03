//! Usage from Grok Build (Grok CLI) sessions.
//!
//! Usage is read from the `turn_completed` events in
//! `~/.grok/{sessions,archived_sessions}/<enc-cwd>/<session-id>/updates.jsonl` and written to
//! proxy_request_logs, so a Grok signed in directly (no router rows) has statistics too.
//!
//! ```text
//! updates.jsonl (one turn_completed per turn) → settle window and router guard → cost → proxy_request_logs
//! ```
//!
//! What the events mean (measured on 2026-07-23 with two prompts in one process, and confirmed from the
//! CLI binary):
//! - The usage of a `sessionUpdate == "turn_completed"` event is the total of that one user prompt's
//!   turn: it adds up the inference loops inside the turn (`modelCalls`/`numTurns` = the loops of this
//!   turn), and the next turn starts from zero. It is not a running total of the process or the
//!   session: that goes through another channel inside the CLI (`GetSessionUsage`, "since start or
//!   last resume") and is not in updates.jsonl. Do not go back to differences between neighbouring
//!   events: that takes each turn's total for a running snapshot and records the second turn as the
//!   difference of two turns, losing most of it (this was done once and disproved by the two-prompt
//!   measurement).
//! - Recording each event at face value is the right per-turn record. Two turns with the same numbers
//!   are two real uses, and both are recorded.
//! - `reasoningTokens` is part of `outputTokens` (totalTokens = input + output, and costUsdTicks worked
//!   backwards shows output is not charged again for reasoning), so it is not priced.
//! - `costUsdTicks` (1 tick = 1e-10 USD) is the exact cost of the turn as the CLI reports it; six
//!   measured samples match the local prices of grok-4.5-build (2/6/0.30) to the last digit. **When the
//!   report is there and complete, total_cost is the reported one** (the backfill only fills rows with
//!   total <= 0 and never corrects a wrong price, so once stored there is no way to repair it, and a
//!   window of price drift must not rest on the local price). The local prices give the parts and the
//!   drift warning. `costIsPartial` marks the report as a lower bound: with a local price the full
//!   amount is worked out locally and the drift warning is silenced; only without a price is the lower
//!   bound stored (the parts are 0).
//! - Double counting with the old router is not prevented by fingerprints: with the router in between
//!   the CLI still wrote updates.jsonl, but a turn event is a sum over several loops and can never
//!   equal the router's per-request rows. Instead there is a settle window and a guard on the time
//!   around router activity: only events old enough are imported (by then the router's rows are
//!   stored), and before an insert the rows the router recorded near the event's time are looked up
//!   (see `has_recent_grokbuild_proxy_activity`).

use crate::calculator::CostCalculator;
use crate::parser::TokenUsage;
use crate::session_usage::{metadata_modified_nanos, update_byte_sync_state, SessionSyncResult};
use crate::sql_helpers::INPUT_TOKEN_SEMANTICS_TOTAL;
use crate::usage_stats::{
    find_model_pricing, has_recent_grokbuild_proxy_activity, SESSION_PROXY_DEDUP_WINDOW_SECONDS,
};
use rust_decimal::Decimal;
use shoal_base::database::{lock_conn, Database};
use shoal_base::error::AppError;
use std::fs;
use std::io::{self, BufRead, BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// The settle window: only events older than "now − the window" are imported.
///
/// With the router in between the CLI still wrote updates.jsonl while the router recorded the same
/// requests one by one. A router row and the session event appear at almost the same time; if an
/// import ran before the router row was stored, the guard would find no router row, let the event
/// through, and the double count would stay for good. Letting events settle first means the guard
/// always sees the stored router rows, so there is no race. The price: usage of a directly signed-in
/// Grok shows up to about one window plus one background sync (60s) late.
///
/// The window only has to cover the few seconds by which a router row is stored later than
/// turn_completed is written: each request's router row is written when its response ends, and
/// turn_completed waits for the last request to end. Do not tie it to the guard's
/// ±`SESSION_PROXY_DEDUP_WINDOW_SECONDS` as one constant again: they mean different things, and tying
/// them once delayed directly signed-in usage by more than 10 minutes for nothing.
const SETTLE_WINDOW_SECONDS: i64 = 60;

// A router row stored while an event settles is at most one settle window later than the event, and
// must still fall inside the guard's window.
const _: () = assert!(SETTLE_WINDOW_SECONDS < SESSION_PROXY_DEDUP_WINDOW_SECONDS);

/// One model's usage in a turn (from `modelUsage` or the top-level usage; both are per turn)
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct GrokCounters {
    input: u64,
    output: u64,
    cached: u64,
    api_ms: u64,
    model_calls: u64,
    /// The cost of the turn as the CLI reports it, 1 tick = 1e-10 USD; 0 = not given
    cost_ticks: u64,
    /// The upstream marks cost_ticks as only part of the cost (`costIsPartial`): it is then a lower bound
    cost_partial: bool,
}

impl GrokCounters {
    fn is_zero(&self) -> bool {
        self.input == 0 && self.output == 0 && self.cached == 0
    }

    fn reported_cost_usd(&self) -> Option<Decimal> {
        (self.cost_ticks > 0)
            .then(|| Decimal::from(self.cost_ticks) / Decimal::from(10_000_000_000u64))
    }
}

/// One `turn_completed` usage event
#[derive(Debug)]
struct GrokUsageEvent {
    created_at: i64,
    prompt_id: String,
    /// The event's `costIsPartial` (seen on the top-level usage; it holds for every model of the event)
    cost_is_partial: bool,
    per_model: Vec<(String, GrokCounters)>,
}

/// Imports Grok Build usage from the updates.jsonl session logs.
pub fn sync_grokbuild_usage(db: &Database) -> Result<SessionSyncResult, AppError> {
    let files = collect_grok_updates_files();

    let mut result = SessionSyncResult {
        files_scanned: files.len() as u32,
        ..Default::default()
    };

    let cursors = crate::session_usage::load_sync_cursors(db)?;

    for file_path in &files {
        match sync_single_grok_file(db, file_path, &cursors) {
            Ok(file_result) => result.merge(file_result),
            Err(e) => {
                let msg = format!("Grok Build 会话文件解析失败 {}: {e}", file_path.display());
                log::warn!("[GROK-SYNC] {msg}");
                result.errors.push(msg);
            }
        }
    }

    if result.imported > 0 {
        log::info!(
            "[GROK-SYNC] Done: imported {}, skipped {}, scanned {} files, deferred {} files",
            result.imported,
            result.skipped,
            result.files_scanned,
            result.deferred_files
        );
    }

    Ok(result)
}

/// The updates.jsonl of every Grok session (archived ones too; the same roots as the session browser)
fn collect_grok_updates_files() -> Vec<PathBuf> {
    let mut files = Vec::new();
    for root in shoal_sessions::providers::grokbuild::session_roots() {
        collect_files_named(&root, "updates.jsonl", &mut files, 0);
    }
    files
}

/// The longest line read. A turn_completed usage event is a few KiB; longer lines are tool results or
/// message payloads and are skipped unparsed. Never `read_to_string` the whole file: the updates.jsonl
/// of an active Grok session reaches tens to hundreds of MiB in days, and a 50 MiB cap on the whole
/// file would lose every token after it.
const MAX_GROK_LINE_BYTES: usize = 8 * 1024 * 1024;
/// The deepest folder level when collecting session logs, so a symlink loop cannot overflow the stack.
const MAX_COLLECT_DEPTH: usize = 16;

/// Collects the files of a given name under a folder, at any depth (the layout's depth may change; the
/// session browser does the same)
fn collect_files_named(root: &Path, name: &str, files: &mut Vec<PathBuf>, depth: usize) {
    if depth > MAX_COLLECT_DEPTH {
        log::warn!(
            "Grok session directory traversal exceeded max depth {} at {}",
            MAX_COLLECT_DEPTH,
            root.display()
        );
        return;
    }
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        // `entry.metadata()` does not follow symlinks (unlike `path.is_dir()`), and by it **every symlink is
        // skipped**: a folder symlink is not entered (no loops) and a file symlink is not collected either,
        // since a file of the same name reached through a symlink outside the sessions root would be read as
        // a session log the person never expected. The price: someone who made the whole sessions folder a
        // symlink gets no data, so each skip is logged, to explain "usage is silently missing".
        let metadata = entry.metadata();
        if metadata.as_ref().map(|m| m.is_symlink()).unwrap_or(false) {
            log::info!(
                "[GROK-SYNC] Skipped a symlink (not followed): {}",
                path.display()
            );
            continue;
        }
        let is_dir = metadata.as_ref().map(|m| m.is_dir()).unwrap_or(false);
        if is_dir {
            collect_files_named(&path, name, files, depth + 1);
        } else if path.file_name().and_then(|n| n.to_str()) == Some(name) {
            files.push(path);
        }
    }
}

/// Imports one updates.jsonl file. The cursor comes from the caller's prefetch.
fn sync_single_grok_file(
    db: &Database,
    file_path: &Path,
    cursors: &std::collections::HashMap<String, crate::session_usage::SyncCursor>,
) -> Result<SessionSyncResult, AppError> {
    let file_path_str = file_path.to_string_lossy().to_string();

    let metadata = fs::metadata(file_path)
        .map_err(|e| AppError::Config(format!("无法读取文件元数据: {e}")))?;
    let file_modified = metadata_modified_nanos(&metadata);
    let file_size = metadata.len() as i64;

    let cursor = cursors.get(&file_path_str);
    let last_modified = cursor.map_or(0, |c| c.last_modified);
    if file_modified <= last_modified {
        return Ok(SessionSyncResult::default());
    }

    // The session ID is the session folder's name (the same as info.id in summary.json). The request_id
    // is unique because that UUIDv7 is: an archived and an active copy with the same ID meet in one row
    // through the UPSERT (on purpose), and the same ID under two <enc-cwd> folders is taken as impossible.
    let session_id = file_path
        .parent()
        .and_then(|dir| dir.file_name())
        .and_then(|n| n.to_str())
        .unwrap_or("unknown")
        .to_string();

    let last_byte_offset = cursor.and_then(|c| c.last_byte_offset);
    // Before the upgrade Grok's last_line_offset held "events parsed", not a line or byte number. Once
    // there is a byte cursor it is no longer read. While the byte cursor is NULL the first N
    // turn_completed events are skipped, which brings in the later turns the 50 MiB cap had lost. A
    // re-import from the start is not possible: after the rollup pruned detail rows it would count twice.
    let skip_events = if last_byte_offset.is_some() {
        0
    } else {
        cursor.map_or(0, |c| c.last_line_offset.max(0))
    };

    let start_byte = last_byte_offset.unwrap_or(0);
    if start_byte > file_size {
        log::warn!(
            "[GROK-SYNC] The file was truncated; the cursor is pinned to its end and the old range is not replayed: {}",
            file_path.display()
        );
        update_byte_sync_state(db, &file_path_str, file_modified, file_size)?;
        return Ok(SessionSyncResult::default());
    }

    let mut file =
        fs::File::open(file_path).map_err(|e| AppError::Config(format!("无法打开文件: {e}")))?;
    if start_byte > 0 {
        file.seek(SeekFrom::Start(start_byte as u64))
            .map_err(|e| AppError::Config(format!("无法定位会话日志: {e}")))?;
    }
    let mut reader = BufReader::new(file);

    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    let mut result = SessionSyncResult::default();
    let mut deferred = false;
    let mut committed_offset = start_byte;
    let mut event_idx: i64 = 0;

    loop {
        let line_start = committed_offset;
        let line = match read_capped_jsonl_line(&mut reader, MAX_GROK_LINE_BYTES) {
            Ok(GrokLine::Eof) => break,
            Ok(line) => line,
            Err(e) => {
                log::warn!(
                    "[GROK-SYNC] Reading stopped {} @{}: {e}",
                    file_path.display(),
                    line_start
                );
                break;
            }
        };

        let consumed = match &line {
            GrokLine::Complete(buf) => buf.len() as i64,
            GrokLine::Oversized { consumed } => *consumed,
            GrokLine::Eof => 0,
        };

        let buf = match line {
            GrokLine::Oversized { .. } => {
                committed_offset = line_start + consumed;
                continue;
            }
            GrokLine::Complete(buf) => buf,
            GrokLine::Eof => break,
        };

        if !buf.ends_with(b"\n") {
            // An unfinished last line: the cursor stays at its start and it is parsed next round, once complete.
            break;
        }

        let event = std::str::from_utf8(&buf)
            .ok()
            .and_then(parse_grok_usage_event_line);
        let Some(event) = event else {
            committed_offset = line_start + consumed;
            continue;
        };

        event_idx += 1;
        if event_idx <= skip_events {
            committed_offset = line_start + consumed;
            continue;
        }

        // The settle window: events are appended in time order, so stop at the first one that has not
        // settled; the events after it wait with it for the next round (which keeps the simple rule "a prefix
        // of the file is imported"). The cursor does not pass that line, so the next round resumes there
        // instead of scanning the whole file again.
        if now.saturating_sub(event.created_at) < SETTLE_WINDOW_SECONDS {
            deferred = true;
            break;
        }

        // The router guard decides once by the event's time, and all model rows of the event go the same
        // way. Tokens the guard skips were recorded by router rows, and the skip is final (the sync state
        // moves on as usual). A known limit: the guard does not look at the session; see usage_stats.rs.
        let takeover_active = {
            let conn = lock_conn!(db.conn);
            has_recent_grokbuild_proxy_activity(&conn, event.created_at)?
        };

        for (model, turn) in &event.per_model {
            if turn.is_zero() {
                continue;
            }
            if takeover_active {
                // Counted as skipped (as with Gemini's fingerprint skips: not recorded, the router row stands). Do
                // not use suspected_duplicates: for Codex it means the opposite (recorded, to be checked), and
                // merge() adds the two meanings together.
                result.skipped += 1;
                continue;
            }

            // The idempotency key rests on a stable upstream ID (prompt_id is a UUID of its own per turn), not on
            // a position in the file. When the prefix of updates.jsonl is rewritten (a rewind truncates it, say)
            // and event positions move forward, surviving turns still hit their rows and nothing is counted
            // twice; the rows of removed turns stay, since a rewind does not give back the tokens used, and
            // keeping them is the right record. If the upstream ever wrote several turn_completed events for one
            // prompt_id (not seen), the UPSERT keeps the later one, erring towards less, not double. Without a
            // prompt_id the key falls back to "idx{N}" (a UUID-shaped prompt_id cannot collide with it). When
            // resuming, the position in the whole file is not known, so the line's starting byte offset is used
            // instead, which cannot collide with an idx from the front of the file.
            let turn_key = if event.prompt_id.is_empty() {
                if start_byte == 0 {
                    format!("idx{}", event_idx - 1)
                } else {
                    format!("off{line_start}")
                }
            } else {
                event.prompt_id.clone()
            };
            let request_id = format!("grok_session:{session_id}:{turn_key}:{model}");
            match insert_grok_session_entry(
                db,
                &request_id,
                turn,
                event.cost_is_partial || turn.cost_partial,
                model,
                &session_id,
                event.created_at,
            ) {
                Ok(true) => result.imported += 1,
                Ok(false) => result.skipped += 1,
                Err(e) => {
                    log::warn!("[GROK-SYNC] Insert failed ({request_id}): {e}");
                    result.skipped += 1;
                }
            }
        }

        committed_offset = line_start + consumed;
    }

    if deferred {
        result.deferred_files += 1;
        // Move the byte cursor on and keep the old mtime, so a file that no longer grows is still read on
        // once the settle window has passed.
        update_byte_sync_state(db, &file_path_str, last_modified, committed_offset)?;
    } else {
        update_byte_sync_state(db, &file_path_str, file_modified, committed_offset)?;
    }

    Ok(result)
}

enum GrokLine {
    Eof,
    Complete(Vec<u8>),
    Oversized { consumed: i64 },
}

/// Reads one line. One that is too long is dropped and only its bytes are counted, so a tool payload
/// cannot fill the process's memory.
fn read_capped_jsonl_line<R: BufRead>(reader: &mut R, max: usize) -> io::Result<GrokLine> {
    let mut buf = Vec::new();
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            return Ok(if buf.is_empty() {
                GrokLine::Eof
            } else {
                GrokLine::Complete(buf)
            });
        }
        if let Some(nl) = available.iter().position(|&b| b == b'\n') {
            let take = nl + 1;
            let total = buf.len() + take;
            if total > max {
                reader.consume(take);
                return Ok(GrokLine::Oversized {
                    consumed: total as i64,
                });
            }
            buf.extend_from_slice(&available[..take]);
            reader.consume(take);
            return Ok(GrokLine::Complete(buf));
        }
        if buf.len() + available.len() > max {
            let mut consumed = (buf.len() + available.len()) as i64;
            let n = available.len();
            reader.consume(n);
            loop {
                let available = reader.fill_buf()?;
                if available.is_empty() {
                    return Ok(GrokLine::Oversized { consumed });
                }
                if let Some(nl) = available.iter().position(|&b| b == b'\n') {
                    let take = nl + 1;
                    reader.consume(take);
                    consumed += take as i64;
                    return Ok(GrokLine::Oversized { consumed });
                }
                let n = available.len();
                reader.consume(n);
                consumed += n as i64;
            }
        }
        let n = available.len();
        buf.extend_from_slice(available);
        reader.consume(n);
    }
}

/// Every per-turn usage event in the content of an updates.jsonl, in file order
#[cfg(test)]
fn parse_grok_usage_events(content: &str) -> Vec<GrokUsageEvent> {
    content
        .lines()
        .filter_map(parse_grok_usage_event_line)
        .collect()
}

fn parse_grok_usage_event_line(line: &str) -> Option<GrokUsageEvent> {
    let line = line.trim();
    if line.is_empty() {
        return None;
    }
    let record = serde_json::from_str::<serde_json::Value>(line).ok()?;
    if record.get("method").and_then(|v| v.as_str()) != Some("_x.ai/session/update") {
        return None;
    }
    let update = record.get("params").and_then(|p| p.get("update"));
    // Only turn_completed counts (every event measured with usage is one; the field that tells is
    // sessionUpdate, serde internally tagged). An event without the field is let through for
    // compatibility, but one explicitly marked as another kind is not imported even with usage: a
    // mid-turn snapshot beside the turn's final event would count twice.
    let kind = update
        .and_then(|u| u.get("sessionUpdate"))
        .and_then(|v| v.as_str());
    if kind.is_some() && kind != Some("turn_completed") {
        return None;
    }
    let usage = update
        .and_then(|u| u.get("usage"))
        .filter(|u| u.is_object())?;
    // The settle window and the router guard both need the event's time; an event without a timestamp
    // cannot be imported safely.
    let created_at = parse_event_timestamp(record.get("timestamp"))?;

    let prompt_id = update
        .and_then(|u| u.get("prompt_id"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let mut per_model: Vec<(String, GrokCounters)> = usage
        .get("modelUsage")
        .and_then(|m| m.as_object())
        .map(|map| {
            map.iter()
                .map(|(model, counters)| (model.clone(), parse_grok_counters(counters)))
                .collect()
        })
        .unwrap_or_default();
    if per_model.is_empty() {
        // Without modelUsage, fall back to the top-level per-turn values; the model is unknown and left to
        // the price lookup.
        per_model.push(("unknown".to_string(), parse_grok_counters(usage)));
    }
    // modelUsage is a JSON object whose order is not guaranteed; sorting keeps the insert order and the
    // logs the same from scan to scan.
    per_model.sort_by(|a, b| a.0.cmp(&b.0));

    Some(GrokUsageEvent {
        created_at,
        prompt_id,
        cost_is_partial: usage
            .get("costIsPartial")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        per_model,
    })
}

fn parse_grok_counters(value: &serde_json::Value) -> GrokCounters {
    let get = |key: &str| value.get(key).and_then(|v| v.as_u64()).unwrap_or(0);
    GrokCounters {
        input: get("inputTokens"),
        output: get("outputTokens"),
        cached: get("cachedReadTokens"),
        api_ms: get("apiDurationMs"),
        model_calls: get("modelCalls"),
        cost_ticks: get("costUsdTicks"),
        cost_partial: value
            .get("costIsPartial")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
    }
}

/// The top-level `timestamp` of updates.jsonl is, as measured, a number of epoch seconds (not the
/// RFC3339 string of summary.json); the string form is only a guard.
fn parse_event_timestamp(value: Option<&serde_json::Value>) -> Option<i64> {
    let value = value?;
    if let Some(n) = value.as_i64() {
        // In case it ever becomes milliseconds: above 1e11 it is taken as milliseconds
        return Some(if n > 100_000_000_000 { n / 1000 } else { n });
    }
    value
        .as_str()
        .and_then(|ts| chrono::DateTime::parse_from_rfc3339(ts).ok())
        .map(|dt| dt.timestamp())
}

/// Writes one Grok session record into proxy_request_logs
fn insert_grok_session_entry(
    db: &Database,
    request_id: &str,
    turn: &GrokCounters,
    cost_is_partial: bool,
    model: &str,
    session_id: &str,
    created_at: i64,
) -> Result<bool, AppError> {
    let conn = lock_conn!(db.conn);

    let clamp = |v: u64| v.min(u32::MAX as u64) as u32;
    let usage = TokenUsage {
        input_tokens: clamp(turn.input),
        output_tokens: clamp(turn.output),
        cache_read_tokens: clamp(turn.cached),
        cache_creation_tokens: 0,
        cache_creation_1h_tokens: 0,
        model: Some(model.to_string()),
        message_id: None,
    };

    let pricing = find_model_pricing(&conn, model);
    let multiplier = Decimal::from(1);
    let reported = turn.reported_cost_usd();
    // Logged only after an insert that changed something, so a rescan does not repeat the log
    let mut deferred_warn: Option<String> = None;

    // Which value total_cost takes, in order. (The backfill only fills rows with total <= 0 and never
    // corrects a positive one, see backfill_missing_usage_costs, and this importer's UPSERT does not
    // update a row for a change of cost alone. So it must be right when stored; there is no repair later.)
    // 1. Reported and complete → the reported cost (the upstream's own figure, right even while prices
    //    drift; the local prices give the parts and the drift warning, and for a while the parts and the
    //    total may not add up);
    // 2. Reported but partial (costIsPartial) → with a local price, the full amount worked out locally
    //    (the token counts are complete), and the drift warning, meaningless here, is silenced; without
    //    a price, the reported lower bound (better than 0);
    // 3. Not reported → worked out locally; only with no price at all is the whole row 0.
    let (input_cost, output_cost, cache_read_cost, cache_creation_cost, total_cost) = match pricing
    {
        Some(p) => {
            let cost = CostCalculator::calculate_for_app("grokbuild", &usage, &p, multiplier);
            let total = match reported {
                Some(reported) if !cost_is_partial => {
                    // A difference above 1% (with a floor of 1e-6 for tiny amounts) means the local price has drifted:
                    // the earliest sign that xAI changed prices, and a reminder to update the seed and repair.
                    let tolerance = (reported * Decimal::new(1, 2)).max(Decimal::new(1, 6));
                    if (cost.total_cost - reported).abs() > tolerance {
                        deferred_warn = Some(format!(
                            "The local price and the cost the CLI reports differ by more than the threshold; total uses the reported cost, please update the local price: model={model} local={} reported={reported} request_id={request_id}",
                            cost.total_cost
                        ));
                    }
                    reported
                }
                _ => cost.total_cost,
            };
            (
                cost.input_cost.to_string(),
                cost.output_cost.to_string(),
                cost.cache_read_cost.to_string(),
                cost.cache_creation_cost.to_string(),
                total.to_string(),
            )
        }
        None => {
            // A new alias not yet seeded: the tokens are recorded as usual. With a reported cost it is used as
            // it is (the parts are 0); only with no price at all is the whole row 0. xAI's internal aliases
            // change from time to time (grok-4.5-build was one), and both cases must leave a trace to follow.
            let total = match reported {
                Some(reported) => {
                    if model != "unknown" {
                        let partial_note = if cost_is_partial {
                            " (marked partial by the upstream: a lower bound)"
                        } else {
                            ""
                        };
                        deferred_warn = Some(format!(
                            "No price for the model; the cost the CLI reports is recorded{partial_note}: model={model} total={reported} request_id={request_id}"
                        ));
                    }
                    reported.to_string()
                }
                None => {
                    if model != "unknown" {
                        deferred_warn = Some(format!(
                            "No price for the model and no reported cost; the cost is recorded as 0: model={model} request_id={request_id}"
                        ));
                    }
                    "0".to_string()
                }
            };
            (
                "0".to_string(),
                "0".to_string(),
                "0".to_string(),
                "0".to_string(),
                total,
            )
        }
    };

    // UPSERT: a rescan changes nothing, and a rescan after a parsing fix updates the existing rows
    // (tokens, cost, latency; created_at keeps the value of the first insert, so a row does not drift
    // across the settle window or the rollup boundary). The data_source guard in the WHERE is defence in
    // depth: the request_id prefix already keeps the namespaces apart, and should a row of another
    // importer ever collide it is never rewritten. input_token_semantics is written as TOTAL explicitly:
    // xAI's inputTokens include cache reads, the same meaning as the grokbuild rows the router wrote. Do
    // not rely on the column's default.
    conn.execute(
        "INSERT INTO proxy_request_logs (
            request_id, provider_id, app_type, model, request_model,
            input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
            input_cost_usd, output_cost_usd, cache_read_cost_usd, cache_creation_cost_usd, total_cost_usd,
            latency_ms, first_token_ms, status_code, error_message, session_id,
            provider_type, is_streaming, cost_multiplier, created_at, data_source,
            input_token_semantics
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25)
        ON CONFLICT(request_id) DO UPDATE SET
            model = excluded.model,
            input_tokens = excluded.input_tokens,
            output_tokens = excluded.output_tokens,
            cache_read_tokens = excluded.cache_read_tokens,
            input_cost_usd = excluded.input_cost_usd,
            output_cost_usd = excluded.output_cost_usd,
            cache_read_cost_usd = excluded.cache_read_cost_usd,
            cache_creation_cost_usd = excluded.cache_creation_cost_usd,
            total_cost_usd = excluded.total_cost_usd,
            latency_ms = excluded.latency_ms
        WHERE data_source = 'grok_session'
          AND (input_tokens != excluded.input_tokens
           OR output_tokens != excluded.output_tokens
           OR cache_read_tokens != excluded.cache_read_tokens
           OR latency_ms != excluded.latency_ms
           OR model != excluded.model)",
        rusqlite::params![
            request_id,
            "_grok_session",     // provider_id
            "grokbuild",         // app_type
            model,
            model,               // request_model = model
            usage.input_tokens,
            usage.output_tokens,
            usage.cache_read_tokens,
            0i64,                // cache_creation_tokens
            input_cost,
            output_cost,
            cache_read_cost,
            cache_creation_cost,
            total_cost,
            turn.api_ms.min(i64::MAX as u64) as i64, // latency_ms (the API time of this turn)
            Option::<i64>::None, // first_token_ms
            200i64,              // status_code
            Option::<String>::None, // error_message
            session_id,
            Some("grok_session"), // provider_type
            1i64,                // is_streaming
            "1.0",               // cost_multiplier
            created_at,
            "grok_session",      // data_source
            INPUT_TOKEN_SEMANTICS_TOTAL,
        ],
    )
    .map_err(|e| AppError::Database(format!("插入 Grok Build 会话日志失败: {e}")))?;

    // changes() > 0 means inserted or updated; == 0 means the values were the same and nothing changed
    let changed = conn.changes() > 0;
    if changed {
        if let Some(msg) = deferred_warn {
            log::warn!("[GROK-SYNC] {msg}");
        }
    }
    Ok(changed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_usage::get_sync_state;
    use std::io::Write;
    use tempfile::tempdir;

    /// A fixed moment older than the settle window (2023-11-14T22:13:20Z)
    const OLD_EPOCH: i64 = 1_700_000_000;

    fn epoch_to_rfc3339(epoch: i64) -> String {
        chrono::DateTime::from_timestamp(epoch, 0)
            .expect("valid epoch")
            .to_rfc3339()
    }

    /// The top-level timestamp in its real form, a number of epoch seconds (the parses test covers the
    /// RFC3339 fallback)
    fn usage_event_line(epoch: i64, prompt_id: &str, model_usage: &str) -> String {
        format!(
            r#"{{"timestamp":{epoch},"method":"_x.ai/session/update","params":{{"update":{{"sessionUpdate":"turn_completed","prompt_id":"{prompt_id}","stop_reason":"end_turn","usage":{{"modelUsage":{{{model_usage}}}}}}}}}}}"#
        )
    }

    /// A variant with the event's costIsPartial mark
    fn usage_event_line_partial(epoch: i64, prompt_id: &str, model_usage: &str) -> String {
        format!(
            r#"{{"timestamp":{epoch},"method":"_x.ai/session/update","params":{{"update":{{"sessionUpdate":"turn_completed","prompt_id":"{prompt_id}","stop_reason":"end_turn","usage":{{"costIsPartial":true,"modelUsage":{{{model_usage}}}}}}}}}}}"#
        )
    }

    fn model_counters(model: &str, input: u64, output: u64, cached: u64, calls: u64) -> String {
        model_counters_with_ticks(model, input, output, cached, calls, 0)
    }

    fn model_counters_with_ticks(
        model: &str,
        input: u64,
        output: u64,
        cached: u64,
        calls: u64,
        ticks: u64,
    ) -> String {
        format!(
            r#""{model}":{{"inputTokens":{input},"outputTokens":{output},"cachedReadTokens":{cached},"reasoningTokens":0,"modelCalls":{calls},"apiDurationMs":1000,"costUsdTicks":{ticks}}}"#
        )
    }

    fn write_session_file(dir: &Path, session_id: &str, lines: &[String]) -> PathBuf {
        let session_dir = dir.join("sessions").join("enc-project").join(session_id);
        std::fs::create_dir_all(&session_dir).expect("create session dir");
        let path = session_dir.join("updates.jsonl");
        let mut file = std::fs::File::create(&path).expect("create updates.jsonl");
        for line in lines {
            writeln!(file, "{line}").expect("write line");
        }
        path
    }

    /// (request_id, input, output, cache_read, input_token_semantics)
    type GrokSessionRow = (String, u32, u32, u32, i64);

    fn query_rows(db: &Database) -> Result<Vec<GrokSessionRow>, AppError> {
        let conn = lock_conn!(db.conn);
        let mut stmt = conn
            .prepare(
                "SELECT request_id, input_tokens, output_tokens, cache_read_tokens, input_token_semantics
                 FROM proxy_request_logs WHERE data_source = 'grok_session' ORDER BY request_id",
            )
            .expect("prepare");
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            })
            .expect("query")
            .filter_map(Result::ok)
            .collect();
        Ok(rows)
    }

    fn query_costs(db: &Database) -> Result<Vec<(String, String)>, AppError> {
        let conn = lock_conn!(db.conn);
        let mut stmt = conn
            .prepare(
                "SELECT request_id, total_cost_usd FROM proxy_request_logs
                 WHERE data_source = 'grok_session' ORDER BY created_at, request_id",
            )
            .expect("prepare");
        let rows = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .expect("query")
            .filter_map(Result::ok)
            .collect();
        Ok(rows)
    }

    #[test]
    fn parses_turn_completed_and_ignores_noise_and_other_kinds() {
        let content = concat!(
            "{\"timestamp\":\"2026-07-20T13:26:10Z\",\"method\":\"session/update\",\"params\":{\"update\":{\"sessionUpdate\":\"agent_message_chunk\",\"content\":{}}}}\n",
            "not json at all\n",
            // Explicitly not turn_completed, yet with usage: must not be imported, against double-counted
            // mid-turn snapshots
            "{\"timestamp\":\"2026-07-20T13:26:20Z\",\"method\":\"_x.ai/session/update\",\"params\":{\"update\":{\"sessionUpdate\":\"usage_snapshot\",\"prompt_id\":\"px\",\"usage\":{\"inputTokens\":9999,\"outputTokens\":9,\"cachedReadTokens\":0}}}}\n",
            "{\"timestamp\":\"2026-07-20T13:26:24Z\",\"method\":\"_x.ai/session/update\",\"params\":{\"update\":{\"sessionUpdate\":\"turn_completed\",\"prompt_id\":\"p1\",\"usage\":{\"inputTokens\":16632,\"outputTokens\":104,\"cachedReadTokens\":0,\"modelUsage\":{\"grok-4.5-build\":{\"inputTokens\":16632,\"outputTokens\":104,\"cachedReadTokens\":0,\"apiDurationMs\":5342,\"costUsdTicks\":338880000}}}}}}\n",
        );
        let events = parse_grok_usage_events(content);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].prompt_id, "p1");
        assert_eq!(events[0].per_model.len(), 1);
        assert_eq!(events[0].per_model[0].0, "grok-4.5-build");
        assert_eq!(
            events[0].per_model[0].1,
            GrokCounters {
                input: 16632,
                output: 104,
                cached: 0,
                api_ms: 5342,
                model_calls: 0,
                cost_ticks: 338_880_000,
                cost_partial: false,
            }
        );
    }

    #[test]
    fn missing_model_usage_falls_back_to_top_level_counters() {
        // Also covers: an event without the sessionUpdate field is let through for compatibility
        let line = format!(
            r#"{{"timestamp":"{}","method":"_x.ai/session/update","params":{{"update":{{"prompt_id":"p1","usage":{{"inputTokens":100,"outputTokens":10,"cachedReadTokens":5}}}}}}}}"#,
            epoch_to_rfc3339(OLD_EPOCH)
        );
        let events = parse_grok_usage_events(&line);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].per_model[0].0, "unknown");
        assert_eq!(events[0].per_model[0].1.input, 100);
    }

    #[test]
    fn two_turns_import_at_face_value_matching_reported_ticks() -> Result<(), AppError> {
        use std::str::FromStr;
        // The values measured on 2026-07-23 with two prompts in one process: turn_completed is each turn's
        // own total. Taken as differences, the second turn would be recorded as a false increase of
        // 53/28/6144 (this was done once). Each turn's ticks pin down both the per-turn meaning and the
        // 2/6/0.30 prices:
        //   turn 1 (17294-11136)×2 + 11136×0.30 + 28×6 = 15824.8 µUSD = 158248000 ticks
        //   turn 2 (17347-17280)×2 + 17280×0.30 + 56×6 =  5654.0 µUSD =  56540000 ticks
        let db = Database::memory()?;
        let temp = tempdir().expect("tempdir");
        let lines = vec![
            usage_event_line(
                OLD_EPOCH,
                "p1",
                &model_counters_with_ticks("grok-4.5-build", 17294, 28, 11136, 1, 158_248_000),
            ),
            usage_event_line(
                OLD_EPOCH + 60,
                "p2",
                &model_counters_with_ticks("grok-4.5-build", 17347, 56, 17280, 1, 56_540_000),
            ),
        ];
        let path = write_session_file(temp.path(), "sess-two-turns", &lines);

        let result = sync_single_grok_file(
            &db,
            &path,
            &crate::session_usage::load_sync_cursors(&db).unwrap(),
        )?;
        assert_eq!(result.imported, 2);
        assert_eq!(result.deferred_files, 0);

        let rows = query_rows(&db)?;
        assert_eq!(rows.len(), 2);
        assert_eq!((rows[0].1, rows[0].2, rows[0].3), (17294, 28, 11136));
        assert_eq!((rows[1].1, rows[1].2, rows[1].3), (17347, 56, 17280));
        // The semantics column is TOTAL explicitly, as on the router's rows
        assert!(rows.iter().all(|r| r.4 == INPUT_TOKEN_SEMANTICS_TOTAL));

        // The cost worked out from local prices must equal the CLI's reported ticks to the last digit (the
        // drift warning is silent within its threshold)
        let costs = query_costs(&db)?;
        let expected1 = Decimal::from(158_248_000u64) / Decimal::from(10_000_000_000u64);
        let expected2 = Decimal::from(56_540_000u64) / Decimal::from(10_000_000_000u64);
        assert_eq!(Decimal::from_str(&costs[0].1).expect("decimal"), expected1);
        assert_eq!(Decimal::from_str(&costs[1].1).expect("decimal"), expected2);
        Ok(())
    }

    #[test]
    fn second_turn_with_smaller_counters_imports_at_face_value() -> Result<(), AppError> {
        // The values measured on 2026-07-23 across processes (process A's one turn 27386/74/15360, the
        // --resume process B's one turn 13793/21/13696). With per-turn totals "the second turn is smaller"
        // is normal, whether or not the process changed, and each is recorded at face value.
        let db = Database::memory()?;
        let temp = tempdir().expect("tempdir");
        let lines = vec![
            usage_event_line(
                OLD_EPOCH,
                "p1",
                &model_counters("grok-4.5-build", 27386, 74, 15360, 2),
            ),
            usage_event_line(
                OLD_EPOCH + 15,
                "p2",
                &model_counters("grok-4.5-build", 13793, 21, 13696, 1),
            ),
        ];
        let path = write_session_file(temp.path(), "sess-resume", &lines);

        let result = sync_single_grok_file(
            &db,
            &path,
            &crate::session_usage::load_sync_cursors(&db).unwrap(),
        )?;
        assert_eq!(result.imported, 2);

        let rows = query_rows(&db)?;
        assert_eq!(rows.len(), 2);
        assert_eq!((rows[0].1, rows[0].2, rows[0].3), (27386, 74, 15360));
        assert_eq!((rows[1].1, rows[1].2, rows[1].3), (13793, 21, 13696));
        Ok(())
    }

    #[test]
    fn identical_turns_both_import() -> Result<(), AppError> {
        // Regression (per-turn totals): two turns with the same numbers are two real uses and both must be
        // recorded. Taking differences would skip the second as a zero increase: the disproved old behaviour.
        let db = Database::memory()?;
        let temp = tempdir().expect("tempdir");
        let lines = vec![
            usage_event_line(
                OLD_EPOCH,
                "p1",
                &model_counters("grok-4.5-build", 100, 10, 0, 1),
            ),
            usage_event_line(
                OLD_EPOCH + 60,
                "p2",
                &model_counters("grok-4.5-build", 100, 10, 0, 1),
            ),
        ];
        let path = write_session_file(temp.path(), "sess-identical", &lines);

        let result = sync_single_grok_file(
            &db,
            &path,
            &crate::session_usage::load_sync_cursors(&db).unwrap(),
        )?;
        assert_eq!(
            result.imported, 2,
            "two turns with the same numbers are both real usage"
        );
        assert_eq!(query_rows(&db)?.len(), 2);
        Ok(())
    }

    #[test]
    fn multi_model_event_produces_row_per_model() -> Result<(), AppError> {
        let db = Database::memory()?;
        let temp = tempdir().expect("tempdir");
        let both = format!(
            "{},{}",
            model_counters("grok-4.5-build", 100, 10, 0, 1),
            model_counters("grok-4.3", 30, 3, 0, 1)
        );
        let lines = vec![usage_event_line(OLD_EPOCH, "p1", &both)];
        let path = write_session_file(temp.path(), "sess-multi", &lines);

        let result = sync_single_grok_file(
            &db,
            &path,
            &crate::session_usage::load_sync_cursors(&db).unwrap(),
        )?;
        assert_eq!(result.imported, 2);
        let rows = query_rows(&db)?;
        assert!(rows[0].0.ends_with(":grok-4.3"));
        assert!(rows[1].0.ends_with(":grok-4.5-build"));
        Ok(())
    }

    #[test]
    fn settle_window_defers_recent_events_without_recording_sync_state() -> Result<(), AppError> {
        let db = Database::memory()?;
        let temp = tempdir().expect("tempdir");
        let now = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .expect("now")
            .as_secs() as i64;
        let lines = vec![
            usage_event_line(
                OLD_EPOCH,
                "p1",
                &model_counters("grok-4.5-build", 100, 10, 0, 1),
            ),
            // A new event that has not settled: deferred this round, and no sync state is written so the next
            // round reads it again
            usage_event_line(now, "p2", &model_counters("grok-4.5-build", 250, 30, 0, 1)),
        ];
        let path = write_session_file(temp.path(), "sess-settle", &lines);

        let result = sync_single_grok_file(
            &db,
            &path,
            &crate::session_usage::load_sync_cursors(&db).unwrap(),
        )?;
        assert_eq!(result.imported, 1);
        assert_eq!(result.deferred_files, 1);
        assert_eq!(query_rows(&db)?.len(), 1);

        let (last_modified, _) = get_sync_state(&db, &path.to_string_lossy())?;
        assert_eq!(last_modified, 0, "a deferral must not record sync state");

        // Next round: the byte cursor is at the start of p2's line and p1 is not passed again; p2 has still
        // not settled and stays deferred
        let rerun = sync_single_grok_file(
            &db,
            &path,
            &crate::session_usage::load_sync_cursors(&db).unwrap(),
        )?;
        assert_eq!(rerun.imported, 0);
        assert_eq!(rerun.skipped, 0);
        assert_eq!(rerun.deferred_files, 1);
        assert_eq!(query_rows(&db)?.len(), 1);

        // Let p2 settle: give it an old timestamp of the same length (10 digits of seconds too) and leave
        // p1's line alone. Resuming at the cursor must bring in only p2 and not scan p1 again.
        let settled = vec![
            lines[0].clone(),
            usage_event_line(
                OLD_EPOCH + 120,
                "p2",
                &model_counters("grok-4.5-build", 250, 30, 0, 1),
            ),
        ];
        assert_eq!(settled[1].len(), lines[1].len());
        write_session_file(temp.path(), "sess-settle", &settled);
        let settled_run = sync_single_grok_file(
            &db,
            &path,
            &crate::session_usage::load_sync_cursors(&db).unwrap(),
        )?;
        assert_eq!(settled_run.imported, 1);
        assert_eq!(settled_run.skipped, 0);
        assert_eq!(settled_run.deferred_files, 0);
        let rows = query_rows(&db)?;
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().any(|row| row.0.contains(":p2:")));
        Ok(())
    }

    fn unix_now() -> i64 {
        SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .expect("now")
            .as_secs() as i64
    }

    #[test]
    fn settled_event_imports_without_waiting_for_dedup_window() -> Result<(), AppError> {
        let db = Database::memory()?;
        let temp = tempdir().expect("tempdir");
        // A turn that ended a minute and a half ago (far from the guard's 10 minutes) should be imported
        // already. A fixed offset is used, not one derived from the settle window, so this test fails if
        // the window is set back to a large value
        let event_at = unix_now() - 90;
        let lines = vec![usage_event_line(
            event_at,
            "p1",
            &model_counters("grok-4.5-build", 100, 10, 0, 1),
        )];
        let path = write_session_file(temp.path(), "sess-settled", &lines);

        let result = sync_single_grok_file(
            &db,
            &path,
            &crate::session_usage::load_sync_cursors(&db).unwrap(),
        )?;
        assert_eq!(result.imported, 1);
        assert_eq!(result.deferred_files, 0);
        assert_eq!(query_rows(&db)?.len(), 1);
        Ok(())
    }

    #[test]
    fn proxy_row_landing_after_event_still_blocks_import() -> Result<(), AppError> {
        let db = Database::memory()?;
        let event_at = unix_now() - SETTLE_WINDOW_SECONDS - 5;
        {
            // With the router in between: its row is stored a few seconds later than turn_completed
            let conn = lock_conn!(db.conn);
            conn.execute(
                "INSERT INTO proxy_request_logs (
                    request_id, provider_id, app_type, model, request_model,
                    input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
                    total_cost_usd, latency_ms, status_code, created_at, data_source
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                rusqlite::params![
                    "grok-proxy-late",
                    "some-provider",
                    "grokbuild",
                    "grok-4.5",
                    "grok-4.5",
                    100,
                    10,
                    0,
                    0,
                    "0.01",
                    100,
                    200,
                    event_at + 3,
                    "proxy"
                ],
            )?;
        }
        let temp = tempdir().expect("tempdir");
        let lines = vec![usage_event_line(
            event_at,
            "p1",
            &model_counters("grok-4.5-build", 100, 10, 0, 1),
        )];
        let path = write_session_file(temp.path(), "sess-late-proxy", &lines);

        let result = sync_single_grok_file(
            &db,
            &path,
            &crate::session_usage::load_sync_cursors(&db).unwrap(),
        )?;
        assert_eq!(result.imported, 0);
        assert_eq!(
            result.skipped, 1,
            "the router row recorded it; the session event must not be recorded again"
        );
        assert!(query_rows(&db)?.is_empty());
        Ok(())
    }

    #[test]
    fn takeover_guard_skips_events_near_proxy_activity() -> Result<(), AppError> {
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
                    "grok-proxy-req",
                    "some-provider",
                    "grokbuild",
                    "grok-4.5",
                    "grok-4.5",
                    999,
                    88,
                    0,
                    0,
                    "0.01",
                    100,
                    200,
                    OLD_EPOCH + 30,
                    "proxy"
                ],
            )?;
        }
        let temp = tempdir().expect("tempdir");
        let lines = vec![
            // The event's time is within ± the window of a router row → the router handled it; skip (the router
            // row stands)
            usage_event_line(
                OLD_EPOCH,
                "p1",
                &model_counters("grok-4.5-build", 100, 10, 0, 1),
            ),
            // A later event far from the router window is imported at face value as usual
            usage_event_line(
                OLD_EPOCH + SESSION_PROXY_DEDUP_WINDOW_SECONDS + 3600,
                "p2",
                &model_counters("grok-4.5-build", 250, 30, 0, 1),
            ),
        ];
        let path = write_session_file(temp.path(), "sess-guard", &lines);

        let result = sync_single_grok_file(
            &db,
            &path,
            &crate::session_usage::load_sync_cursors(&db).unwrap(),
        )?;
        assert_eq!(
            result.skipped, 1,
            "a guard skip counts as skipped (not recorded)"
        );
        assert_eq!(result.imported, 1);

        let rows = query_rows(&db)?;
        assert_eq!(rows.len(), 1);
        assert_eq!(
            rows[0].1, 250,
            "an event outside the guard is recorded at the turn's face value"
        );
        Ok(())
    }

    #[test]
    fn rescan_is_idempotent() -> Result<(), AppError> {
        let db = Database::memory()?;
        let temp = tempdir().expect("tempdir");
        let lines = vec![
            usage_event_line(
                OLD_EPOCH,
                "p1",
                &model_counters("grok-4.5-build", 100, 10, 0, 1),
            ),
            usage_event_line(
                OLD_EPOCH + 60,
                "p2",
                &model_counters("grok-4.5-build", 250, 30, 50, 1),
            ),
        ];
        let path = write_session_file(temp.path(), "sess-idem", &lines);

        let first = sync_single_grok_file(
            &db,
            &path,
            &crate::session_usage::load_sync_cursors(&db).unwrap(),
        )?;
        assert_eq!(first.imported, 2);

        // mtime unchanged → nothing is read
        let second = sync_single_grok_file(
            &db,
            &path,
            &crate::session_usage::load_sync_cursors(&db).unwrap(),
        )?;
        assert_eq!(second.imported + second.skipped, 0);

        // Force a re-read (clear the sync state) → the UPSERT changes nothing
        {
            let conn = lock_conn!(db.conn);
            conn.execute("DELETE FROM session_log_sync", [])?;
        }
        let third = sync_single_grok_file(
            &db,
            &path,
            &crate::session_usage::load_sync_cursors(&db).unwrap(),
        )?;
        assert_eq!(third.imported, 0);
        assert_eq!(third.skipped, 2);
        assert_eq!(query_rows(&db)?.len(), 2);
        Ok(())
    }

    #[test]
    fn rewind_truncation_does_not_double_count() -> Result<(), AppError> {
        // Regression (found in a comparing review): if the idempotency key held a position in the file, then
        // after the prefix of updates.jsonl is rewritten (a rewind truncates it) the surviving events move
        // forward and get new request_ids, counting twice. With the key resting on prompt_id, surviving
        // turns hit their rows, and the rows of removed turns stay (a rewind does not give back tokens
        // used; keeping them is right).
        let db = Database::memory()?;
        let temp = tempdir().expect("tempdir");
        let full = vec![
            usage_event_line(
                OLD_EPOCH,
                "p1",
                &model_counters("grok-4.5-build", 100, 10, 0, 1),
            ),
            usage_event_line(
                OLD_EPOCH + 60,
                "p2",
                &model_counters("grok-4.5-build", 200, 20, 0, 1),
            ),
            usage_event_line(
                OLD_EPOCH + 120,
                "p3",
                &model_counters("grok-4.5-build", 300, 30, 0, 1),
            ),
        ];
        let path = write_session_file(temp.path(), "sess-rewind", &full);
        assert_eq!(
            sync_single_grok_file(
                &db,
                &path,
                &crate::session_usage::load_sync_cursors(&db).unwrap()
            )?
            .imported,
            3
        );

        // A rewind cuts p2 away: p3 moves from idx2 to idx1
        let truncated = vec![full[0].clone(), full[2].clone()];
        write_session_file(temp.path(), "sess-rewind", &truncated);
        {
            let conn = lock_conn!(db.conn);
            conn.execute("DELETE FROM session_log_sync", [])?;
        }

        let rescan = sync_single_grok_file(
            &db,
            &path,
            &crate::session_usage::load_sync_cursors(&db).unwrap(),
        )?;
        assert_eq!(
            rescan.imported, 0,
            "a surviving turn must not be recorded again because its position moved"
        );

        let rows = query_rows(&db)?;
        assert_eq!(
            rows.len(),
            3,
            "the row of a turn cut away stays (its tokens were really used)"
        );
        let p3: Vec<_> = rows.iter().filter(|r| r.0.contains(":p3:")).collect();
        assert_eq!(p3.len(), 1);
        assert_eq!(p3[0].1, 300);
        Ok(())
    }

    #[test]
    fn empty_prompt_id_falls_back_to_index_key() -> Result<(), AppError> {
        let db = Database::memory()?;
        let temp = tempdir().expect("tempdir");
        let lines = vec![usage_event_line(
            OLD_EPOCH,
            "",
            &model_counters("grok-4.5-build", 100, 10, 0, 1),
        )];
        let path = write_session_file(temp.path(), "sess-noprompt", &lines);

        assert_eq!(
            sync_single_grok_file(
                &db,
                &path,
                &crate::session_usage::load_sync_cursors(&db).unwrap()
            )?
            .imported,
            1
        );
        let rows = query_rows(&db)?;
        assert!(
            rows[0].0.contains(":idx0:"),
            "an empty prompt_id falls back to the position key"
        );
        Ok(())
    }

    #[test]
    fn cost_matches_cli_reported_ticks_for_seeded_grok45_build() -> Result<(), AppError> {
        use std::str::FromStr;
        // A real sample: inputTokens=16632, outputTokens=104, cache=0, costUsdTicks=338880000 (1 tick = 1e-10
        // USD). The seeded grok-4.5-build prices (2/6) should reproduce the CLI's reported cost exactly. The
        // fixture leaves the ticks out on purpose: what is checked is the cost worked out from local prices
        // alone.
        let db = Database::memory()?;
        let temp = tempdir().expect("tempdir");
        let lines = vec![usage_event_line(
            OLD_EPOCH,
            "p1",
            &model_counters("grok-4.5-build", 16632, 104, 0, 1),
        )];
        let path = write_session_file(temp.path(), "sess-ticks", &lines);

        let result = sync_single_grok_file(
            &db,
            &path,
            &crate::session_usage::load_sync_cursors(&db).unwrap(),
        )?;
        assert_eq!(result.imported, 1);

        let conn = lock_conn!(db.conn);
        let total: String = conn.query_row(
            "SELECT total_cost_usd FROM proxy_request_logs WHERE data_source = 'grok_session'",
            [],
            |row| row.get(0),
        )?;
        let expected = Decimal::from(338_880_000u64) / Decimal::from(10_000_000_000u64);
        assert_eq!(Decimal::from_str(&total).expect("decimal"), expected);
        Ok(())
    }

    #[test]
    fn cost_matches_cli_reported_ticks_with_cache_reads() -> Result<(), AppError> {
        use std::str::FromStr;
        // A sample with cache measured on 2026-07-23: 13793/21/13696, costUsdTicks=44288000. It pins the
        // measured cache read price of 0.30: billable_input=(13793-13696)×2/1M + 21×6/1M + 13696×0.30/1M =
        // 0.0044288. If the seed went back to 0.50 this test would fail.
        let db = Database::memory()?;
        let temp = tempdir().expect("tempdir");
        let lines = vec![usage_event_line(
            OLD_EPOCH,
            "p1",
            &model_counters("grok-4.5-build", 13793, 21, 13696, 1),
        )];
        let path = write_session_file(temp.path(), "sess-ticks-cache", &lines);

        let result = sync_single_grok_file(
            &db,
            &path,
            &crate::session_usage::load_sync_cursors(&db).unwrap(),
        )?;
        assert_eq!(result.imported, 1);

        let conn = lock_conn!(db.conn);
        let total: String = conn.query_row(
            "SELECT total_cost_usd FROM proxy_request_logs WHERE data_source = 'grok_session'",
            [],
            |row| row.get(0),
        )?;
        let expected = Decimal::from(44_288_000u64) / Decimal::from(10_000_000_000u64);
        assert_eq!(Decimal::from_str(&total).expect("decimal"), expected);
        Ok(())
    }

    #[test]
    fn reported_ticks_override_stale_local_pricing() -> Result<(), AppError> {
        use std::str::FromStr;
        // A window of price drift: the CLI reports twice the locally worked-out cost (338880000 ticks), as
        // when xAI changes prices and the seed is not updated. total must be the reported cost (the backfill
        // does not correct positive rows, so a wrong local price would stay wrong for good); the parts
        // still follow the local prices (they do not add up for a while, and the drift warning says so).
        let db = Database::memory()?;
        let temp = tempdir().expect("tempdir");
        let lines = vec![usage_event_line(
            OLD_EPOCH,
            "p1",
            &model_counters_with_ticks("grok-4.5-build", 16632, 104, 0, 1, 677_760_000),
        )];
        let path = write_session_file(temp.path(), "sess-drift", &lines);

        let result = sync_single_grok_file(
            &db,
            &path,
            &crate::session_usage::load_sync_cursors(&db).unwrap(),
        )?;
        assert_eq!(result.imported, 1);

        let conn = lock_conn!(db.conn);
        let (input_cost, total): (String, String) = conn.query_row(
            "SELECT input_cost_usd, total_cost_usd FROM proxy_request_logs
             WHERE data_source = 'grok_session'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        let expected_total = Decimal::from(677_760_000u64) / Decimal::from(10_000_000_000u64);
        assert_eq!(
            Decimal::from_str(&total).expect("decimal"),
            expected_total,
            "total is the reported cost"
        );
        assert!(
            Decimal::from_str(&input_cost).expect("decimal") > Decimal::ZERO,
            "the parts still follow the local prices"
        );
        Ok(())
    }

    #[test]
    fn partial_reported_cost_prefers_local_pricing_when_priced() -> Result<(), AppError> {
        use std::str::FromStr;
        // costIsPartial=true: the report is only a lower bound and cannot be the total. The token counts
        // are complete, so with a local price the full amount is worked out locally (here it should equal
        // 338880000 ticks).
        let db = Database::memory()?;
        let temp = tempdir().expect("tempdir");
        let lines = vec![usage_event_line_partial(
            OLD_EPOCH,
            "p1",
            &model_counters_with_ticks("grok-4.5-build", 16632, 104, 0, 1, 1_000),
        )];
        let path = write_session_file(temp.path(), "sess-partial", &lines);

        let result = sync_single_grok_file(
            &db,
            &path,
            &crate::session_usage::load_sync_cursors(&db).unwrap(),
        )?;
        assert_eq!(result.imported, 1);

        let conn = lock_conn!(db.conn);
        let total: String = conn.query_row(
            "SELECT total_cost_usd FROM proxy_request_logs WHERE data_source = 'grok_session'",
            [],
            |row| row.get(0),
        )?;
        let expected = Decimal::from(338_880_000u64) / Decimal::from(10_000_000_000u64);
        assert_eq!(Decimal::from_str(&total).expect("decimal"), expected);
        Ok(())
    }

    #[test]
    fn unpriced_model_falls_back_to_reported_ticks() -> Result<(), AppError> {
        use std::str::FromStr;
        // A new alias not yet seeded: total_cost takes the ticks the CLI reports (the parts are 0) and the
        // whole row is no longer 0.
        let db = Database::memory()?;
        let temp = tempdir().expect("tempdir");
        let lines = vec![usage_event_line(
            OLD_EPOCH,
            "p1",
            &model_counters_with_ticks("grok-6-future-alias", 1000, 100, 0, 1, 56_540_000),
        )];
        let path = write_session_file(temp.path(), "sess-unpriced", &lines);

        let result = sync_single_grok_file(
            &db,
            &path,
            &crate::session_usage::load_sync_cursors(&db).unwrap(),
        )?;
        assert_eq!(result.imported, 1);

        let conn = lock_conn!(db.conn);
        let (input_cost, total): (String, String) = conn.query_row(
            "SELECT input_cost_usd, total_cost_usd FROM proxy_request_logs
             WHERE data_source = 'grok_session'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        assert_eq!(
            Decimal::from_str(&input_cost).expect("decimal"),
            Decimal::ZERO
        );
        let expected = Decimal::from(56_540_000u64) / Decimal::from(10_000_000_000u64);
        assert_eq!(Decimal::from_str(&total).expect("decimal"), expected);
        Ok(())
    }

    #[test]
    fn oversized_line_is_skipped_and_following_event_is_imported() -> Result<(), AppError> {
        let db = Database::memory()?;
        let temp = tempdir().expect("tempdir");
        let session_dir = temp
            .path()
            .join("sessions")
            .join("enc-project")
            .join("sess-huge-line");
        std::fs::create_dir_all(&session_dir).expect("create session dir");
        let path = session_dir.join("updates.jsonl");
        let mut file = std::fs::File::create(&path).expect("create");
        // A very long tool payload line: it must not be read into memory whole, nor block the usage events
        // after it.
        let junk = vec![b'x'; MAX_GROK_LINE_BYTES + 1];
        file.write_all(&junk).expect("junk");
        file.write_all(b"\n").expect("nl");
        writeln!(
            file,
            "{}",
            usage_event_line(
                OLD_EPOCH,
                "p-after-junk",
                &model_counters("grok-4.5-build", 100, 10, 0, 1),
            )
        )
        .expect("event");
        drop(file);

        let result = sync_single_grok_file(
            &db,
            &path,
            &crate::session_usage::load_sync_cursors(&db).unwrap(),
        )?;
        assert_eq!(result.imported, 1);
        assert_eq!(query_rows(&db)?.len(), 1);
        Ok(())
    }

    #[test]
    fn sparse_no_newline_file_does_not_load_entire_file() -> Result<(), AppError> {
        let db = Database::memory()?;
        let temp = tempdir().expect("tempdir");
        let path = write_session_file(temp.path(), "sess-sparse", &[]);
        let huge = std::fs::OpenOptions::new()
            .write(true)
            .truncate(true)
            .open(&path)
            .expect("open");
        huge.set_len((MAX_GROK_LINE_BYTES as u64) * 4)
            .expect("set_len");
        drop(huge);

        let result = sync_single_grok_file(
            &db,
            &path,
            &crate::session_usage::load_sync_cursors(&db).unwrap(),
        )?;
        assert_eq!(result.imported, 0);
        assert_eq!(result.skipped, 0);
        Ok(())
    }

    #[test]
    fn legacy_event_count_cursor_imports_turns_after_skip() -> Result<(), AppError> {
        let db = Database::memory()?;
        let temp = tempdir().expect("tempdir");
        let lines = vec![
            usage_event_line(
                OLD_EPOCH,
                "p1",
                &model_counters("grok-4.5-build", 100, 10, 0, 1),
            ),
            usage_event_line(
                OLD_EPOCH + 60,
                "p2",
                &model_counters("grok-4.5-build", 200, 20, 0, 1),
            ),
        ];
        let path = write_session_file(temp.path(), "sess-legacy", &lines);
        {
            let conn = lock_conn!(db.conn);
            conn.execute(
                "INSERT INTO session_log_sync (file_path, last_modified, last_line_offset, last_synced_at)
                 VALUES (?1, 0, 1, 0)",
                rusqlite::params![path.to_string_lossy().as_ref()],
            )?;
        }

        let result = sync_single_grok_file(
            &db,
            &path,
            &crate::session_usage::load_sync_cursors(&db).unwrap(),
        )?;
        assert_eq!(
            result.imported, 1,
            "only the turns after the event-count cursor are brought in"
        );
        let rows = query_rows(&db)?;
        assert_eq!(rows.len(), 1);
        assert!(rows[0].0.contains(":p2:"));
        Ok(())
    }

    #[test]
    fn grok46_build_uses_seeded_pricing_for_itemized_cost() -> Result<(), AppError> {
        use std::str::FromStr;
        let db = Database::memory()?;
        let temp = tempdir().expect("tempdir");
        let lines = vec![usage_event_line(
            OLD_EPOCH,
            "p1",
            &model_counters("grok-4.6-build", 16632, 104, 0, 1),
        )];
        let path = write_session_file(temp.path(), "sess-46", &lines);
        assert_eq!(
            sync_single_grok_file(
                &db,
                &path,
                &crate::session_usage::load_sync_cursors(&db).unwrap()
            )?
            .imported,
            1
        );
        let conn = lock_conn!(db.conn);
        let (input_cost, total): (String, String) = conn.query_row(
            "SELECT input_cost_usd, total_cost_usd FROM proxy_request_logs
             WHERE data_source = 'grok_session'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        assert_ne!(
            Decimal::from_str(&input_cost).expect("decimal"),
            Decimal::ZERO,
            "grok-4.6-build must find a price, and the parts cannot be 0"
        );
        let expected = Decimal::from(338_880_000u64) / Decimal::from(10_000_000_000u64);
        assert_eq!(Decimal::from_str(&total).expect("decimal"), expected);
        Ok(())
    }

    #[test]
    fn symlink_cycle_does_not_cause_stack_overflow() {
        let temp = tempdir().expect("tempdir");
        let sessions = temp.path().join("sessions");
        let enc = sessions.join("enc-project");
        let sub = enc.join("sub");
        std::fs::create_dir_all(&sub).expect("create dirs");

        // Build a loop: sub/cycle -> the enc parent folder
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(&enc, sub.join("cycle"));
        #[cfg(windows)]
        let linked = std::os::windows::fs::symlink_dir(&enc, sub.join("cycle"));
        if let Err(err) = linked {
            // Windows makes a symbolic link only in Developer Mode or for an administrator (error 1314 otherwise),
            // and none on \\wsl.localhost (Incorrect function), so the fixture cannot be built there
            assert!(
                err.raw_os_error() == Some(1314) || shoal_base::config::is_wsl_path(temp.path()),
                "symlink: {err}"
            );
            eprintln!("skipped: no symbolic link can be made here ({err})");
            return;
        }

        // A real target file too, to see that the ordinary walk still works
        std::fs::write(enc.join("updates.jsonl"), b"{}\n").expect("write real file");

        let mut files = Vec::new();
        collect_files_named(&sessions, "updates.jsonl", &mut files, 0);

        assert_eq!(
            files.len(),
            1,
            "only the real updates.jsonl should be collected; symlink cycle must not crash"
        );
    }
}
