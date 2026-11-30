//! Usage from DeepSeek Harness (DSH) session logs.
//!
//! DSH writes each session to
//! `$DSH_HOME/sessions/<project folder>/<session folder>/session.v4.jsonl.zstd`
//! (`session.v4.jsonl` with compression off). A `.zstd` file is a run of zstd frames end to end, each
//! decodable on its own: every batch of events appends one frame. So the file cannot be decompressed
//! in one go; it is decoded frame by frame, and the last frame may be only half written.
//!
//! The usage of one model call is on an `assistant/message` event:
//!
//! ```json
//! {"type":"assistant/message","time":1792746645334,"data":{
//!   "turn":1,"step":1,
//!   "message":{"id":"...","source":{"kind":"model","provider":"deepseek-account","model":"deepseek-flash"}},
//!   "usage":{"inputTokens":1895,"outputTokens":561,"cacheReadTokens":8704,"cacheWriteTokens":0,"totalTokens":11160},
//!   "stream":[...]}}
//! ```
//!
//! `inputTokens` is fresh input **without the cache** (DSH's token kinds do not overlap:
//! `totalTokens = input + output + cacheRead + cacheWrite`), so rows are stored with fresh-input
//! semantics. Latency is estimated as the time from `step/start` to `assistant/message`, and the first
//! token is the earliest chunk timestamp in `stream`.
//!
//! ```text
//! ~/.dsh/sessions/*/*/session.v4.jsonl.zstd → decode frame by frame → read assistant/message
//!   → drop duplicates → cost → proxy_request_logs
//! ```

use crate::{calculator::CostCalculator, parser::TokenUsage};
use crate::{
    session_usage::{
        estimated_first_token_ms, estimated_latency_ms, load_sync_cursors, metadata_modified_nanos,
        SessionSyncResult, SyncCursor,
    },
    sql_helpers::INPUT_TOKEN_SEMANTICS_FRESH,
    usage_stats::find_model_pricing,
};
use rust_decimal::Decimal;
use serde_json::Value;
use sha2::{Digest, Sha256};
use shoal_base::database::{lock_conn, Database};
use shoal_base::error::AppError;
use std::{
    collections::HashMap,
    ffi::OsStr,
    fs,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

/// The app name written to `proxy_request_logs.app_type`.
///
/// DSH usage comes only from session logs. Web and Desktop share `$DSH_HOME/sessions`, and a session
/// does not say which of them made it, so the usage of both is recorded under `dsh`.
pub(crate) const DSH_APP_TYPE: &str = "dsh";

/// The source name in `session_usage_dedup` and `proxy_request_logs.data_source`.
const DSH_DATA_SOURCE: &str = "dsh_session";
/// A placeholder provider ID: a session log does not know which source the person set up in the app.
/// The other apps do the same.
const DSH_PROVIDER_ID: &str = "_dsh_session";
/// `provider_type`: the detail panel says by it that the record was imported from a session log.
const DSH_PROVIDER_TYPE: &str = "dsh_session";
/// Requests that went through a DeepSeek account (OAuth sign-in) get a placeholder provider of their
/// own, so the Usage page shows the signed-in account and API-key providers apart. Web and Desktop
/// share one sign-in.
const DSH_ACCOUNT_PROVIDER_ID: &str = "_dsh_account_session";
const DSH_ACCOUNT_PROVIDER_TYPE: &str = "dsh_account_session";
/// The name of DSH's account route in a session log's `source.provider`
/// (`@deepseek-ai/dsh-llm-deepseek-account`).
const DSH_ACCOUNT_ROUTE: &str = "deepseek-account";

/// The zstd frame magic number (little-endian).
const ZSTD_MAGIC: u32 = 0xFD2F_B528;

/// One request read from a session log and not yet stored.
struct PendingRequest {
    request_id: String,
    model: String,
    usage: TokenUsage,
    created_at_ms: i64,
    latency_ms: i64,
    first_token_ms: Option<i64>,
    session_id: String,
    /// It went through a DeepSeek account (OAuth)
    via_account: bool,
}

/// Scans and imports DSH session usage (for the timed sync and for "Sync now").
pub fn sync_dsh_usage(db: &Database) -> Result<SessionSyncResult, AppError> {
    sync_dsh_usage_from(db, &dsh_sessions_root())
}

/// DSH's session root: `$DSH_HOME/sessions`, or `~/.dsh/sessions` when the variable is not set.
///
/// The same rule as DSH itself and the session browser (`dsh_config::data_dir`), so the statistics
/// follow a home the person moved.
pub(crate) fn dsh_sessions_root() -> PathBuf {
    shoal_sessions::dsh_config::data_dir().join("sessions")
}

/// [`sync_dsh_usage`] with the root given, so tests can use a temp folder.
pub(crate) fn sync_dsh_usage_from(
    db: &Database,
    root: &Path,
) -> Result<SessionSyncResult, AppError> {
    let mut result = SessionSyncResult::default();
    let cursors = load_sync_cursors(db)?;
    // The folders: sessions/<project>/<session>/session.v4.jsonl(.zstd)
    let Ok(projects) = fs::read_dir(root) else {
        return Ok(result);
    };
    for project in projects.flatten() {
        let Ok(sessions) = fs::read_dir(project.path()) else {
            continue;
        };
        for session in sessions.flatten() {
            let session_dir = session.path();
            if !session_dir.is_dir() {
                continue;
            }
            // The session folder's name is the encoded session id (`session-<uuid>`). Taking it from the
            // folder name is stable without waiting for the file's header.
            let session_id = session.file_name().to_string_lossy().into_owned();
            let Ok(entries) = fs::read_dir(&session_dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if !is_session_log(&path) {
                    continue;
                }
                let key = format!("dsh:{}", path.to_string_lossy());
                match sync_file(db, &path, &session_id, &key, &cursors) {
                    Ok(part) => result.merge(part),
                    Err(error) => result
                        .errors
                        .push(format!("DeepSeek Harness 会话 {}: {error}", path.display())),
                }
            }
        }
    }
    Ok(result)
}

/// Only DSH's session log files count: `session.<version>.jsonl` or `session.<version>.jsonl.zstd`.
fn is_session_log(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    let Some(name) = path.file_name().and_then(OsStr::to_str) else {
        return false;
    };
    name.starts_with("session.") && (name.ends_with(".jsonl") || name.ends_with(".jsonl.zstd"))
}

/// What one sync read from a session log since the last one.
struct SessionChunk {
    /// JSONL text made only of whole frames (`.zstd`) or whole lines (plain JSONL).
    text: Vec<u8>,
    /// Where each whole frame or line ends in `text`, and where it ends in the file.
    boundaries: Vec<(usize, i64)>,
    /// Whether reading resumed on a valid boundary. If not, the file was rewritten and is scanned again
    /// from the start.
    boundary_ok: bool,
}

fn sync_file(
    db: &Database,
    path: &Path,
    session_id: &str,
    key: &str,
    cursors: &HashMap<String, SyncCursor>,
) -> Result<SessionSyncResult, AppError> {
    let metadata = fs::metadata(path).map_err(|error| AppError::io(path, error))?;
    let modified = metadata_modified_nanos(&metadata);
    let size = metadata.len() as i64;
    let cursor = cursors.get(key);
    // Already read to the end last time and the file has not changed: skip it.
    if cursor.is_some_and(|cursor| {
        cursor.last_modified == modified
            && cursor.last_byte_offset == Some(size)
            && cursor.parser_state.is_some()
    }) {
        return Ok(SessionSyncResult::default());
    }

    // Resume at the byte reached last time. A session log only grows, and reading or decompressing the
    // whole of it again costs O(file length) for nothing: a long session would decode its whole history
    // on every sync.
    let mut start = cursor
        // Older cursors did not save step timestamps. Replay once to recover the context;
        // the durable request ledger prevents previously imported usage from being counted twice.
        .filter(|cursor| cursor.parser_state.is_some())
        .and_then(|cursor| cursor.last_byte_offset)
        .filter(|offset| (0..=size).contains(offset))
        .unwrap_or(0);
    let mut chunk = read_chunk(path, start)?;
    if !chunk.boundary_ok {
        // A resume point that is not at a frame header means the file was rewritten: scan from the start (the
        // dedup ledger keeps anything from being stored twice).
        start = 0;
        chunk = read_chunk(path, 0)?;
    }
    // No whole frame yet (just created, its first frame being written) or nothing new: leave the cursor
    // for the next round, and do not count it as a sync error.
    if chunk.text.is_empty() {
        return Ok(SessionSyncResult {
            files_scanned: 1,
            ..Default::default()
        });
    }
    let mut step_starts: HashMap<(u64, u64), i64> = if start > 0 {
        serde_json::from_str::<Vec<((u64, u64), i64)>>(
            cursor
                .and_then(|cursor| cursor.parser_state.as_deref())
                .unwrap_or("[]"),
        )
        .map_err(|error| AppError::Config(format!("Invalid DSH session parser state: {error}")))?
        .into_iter()
        .collect()
    } else {
        HashMap::new()
    };
    let pending = collect_requests(&chunk.text, session_id, &mut step_starts);
    let parser_state = serde_json::to_string(&step_starts.into_iter().collect::<Vec<_>>())
        .map_err(|error| AppError::Config(error.to_string()))?;
    // The cursor moves to the end of the last whole frame of this batch, so the next round reads only what
    // was appended. In tests and in real logs one append is one frame, so a window always ends on a frame
    // boundary.
    let next_offset = chunk
        .boundaries
        .last()
        .map(|(_, file_end)| *file_end)
        .unwrap_or(start);

    let mut result = SessionSyncResult {
        files_scanned: 1,
        ..Default::default()
    };
    let mut conn = lock_conn!(db.conn);
    let tx = conn.transaction()?;
    for request in pending {
        // Write the lasting receipt first: after the log is rewritten or forked, or the detail row is rolled
        // up and pruned, the request is not imported again.
        if tx.execute(
            "INSERT OR IGNORE INTO session_usage_dedup (data_source, request_id, semantic_id, has_entry_id)
             VALUES (?1, ?2, ?2, 1)",
            rusqlite::params![DSH_DATA_SOURCE, request.request_id],
        )? == 0
        {
            result.skipped += 1;
            continue;
        }
        // A DSH model id may have a `<route>:<model>` prefix (such as `global:deepseek-v4.1-flash`). The price
        // is looked up by the name without the prefix, and the id actually priced by is recorded in
        // pricing_model. The page groups models by it too, so one model is not split into two rows.
        let pricing_model = resolve_pricing_model(&tx, &request.model);
        let priced_as = pricing_model.as_deref().unwrap_or(&request.model);
        let amounts = costs(&tx, priced_as, &request.usage);
        tx.execute(
            "INSERT OR IGNORE INTO proxy_request_logs (
                request_id, provider_id, app_type, model, request_model, pricing_model,
                input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
                input_cost_usd, output_cost_usd, cache_read_cost_usd, cache_creation_cost_usd, total_cost_usd,
                latency_ms, first_token_ms, status_code, session_id, provider_type, is_streaming,
                cost_multiplier, created_at, data_source, input_token_semantics
            ) VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, 200, ?17, ?18, 1, '1', ?19, ?20, ?21)",
            rusqlite::params![
                request.request_id,
                if request.via_account {
                    DSH_ACCOUNT_PROVIDER_ID
                } else {
                    DSH_PROVIDER_ID
                },
                DSH_APP_TYPE,
                request.model,
                pricing_model,
                request.usage.input_tokens,
                request.usage.output_tokens,
                request.usage.cache_read_tokens,
                request.usage.cache_creation_tokens,
                amounts[0],
                amounts[1],
                amounts[2],
                amounts[3],
                amounts[4],
                request.latency_ms,
                request.first_token_ms,
                request.session_id,
                if request.via_account {
                    DSH_ACCOUNT_PROVIDER_TYPE
                } else {
                    DSH_PROVIDER_TYPE
                },
                request.created_at_ms / 1000,
                DSH_DATA_SOURCE,
                INPUT_TOKEN_SEMANTICS_FRESH,
            ],
        )?;
        result.imported += 1;
    }
    update_dsh_sync_state(&tx, key, modified, size, next_offset, &parser_state)?;
    tx.commit()?;
    Ok(result)
}

/// The cursor records both the file's size (to tell "nothing new this round") and the byte reached (to
/// resume from next round).
fn update_dsh_sync_state(
    conn: &rusqlite::Connection,
    file_path: &str,
    last_modified: i64,
    file_size: i64,
    byte_offset: i64,
    parser_state: &str,
) -> Result<(), AppError> {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0);
    conn.prepare_cached(
        "INSERT OR REPLACE INTO session_log_sync
             (file_path, last_modified, last_line_offset, last_synced_at, last_byte_offset, parser_state)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
    )
    .and_then(|mut stmt| {
        stmt.execute(rusqlite::params![
            file_path,
            last_modified,
            file_size,
            now,
            byte_offset,
            parser_state
        ])
    })
    .map_err(|error| AppError::Database(format!("更新同步状态失败: {error}")))?;
    Ok(())
}

/// Reads from `start` to the end of the file and keeps only whole frames or whole lines.
fn read_chunk(path: &Path, start: i64) -> Result<SessionChunk, AppError> {
    let mut file = fs::File::open(path).map_err(|error| AppError::io(path, error))?;
    if start > 0 {
        file.seek(SeekFrom::Start(start as u64))
            .map_err(|error| AppError::io(path, error))?;
    }
    let mut tail = Vec::new();
    file.read_to_end(&mut tail)
        .map_err(|error| AppError::io(path, error))?;
    if path.extension().and_then(OsStr::to_str) == Some("zstd") {
        decode_zstd_frames(&tail, start, path)
    } else {
        Ok(complete_lines(&tail, start))
    }
}

/// Decodes a run of zstd frames one by one: it moves on only past a whole frame, and a half-written
/// last frame is left for the next round.
fn decode_zstd_frames(tail: &[u8], start: i64, path: &Path) -> Result<SessionChunk, AppError> {
    let boundary_ok =
        tail.len() < 4 || u32::from_le_bytes([tail[0], tail[1], tail[2], tail[3]]) == ZSTD_MAGIC;
    let (frames, _torn) = scan_zstd_frames(tail);
    let mut text = Vec::new();
    let mut boundaries = Vec::with_capacity(frames.len());
    for (frame_start, frame_end) in frames {
        let decoded = zstd::stream::decode_all(&tail[frame_start..frame_end]).map_err(|error| {
            AppError::Message(format!(
                "解压 DSH 会话日志帧失败（{} 第 {} 字节处）: {error}",
                path.display(),
                start + frame_start as i64
            ))
        })?;
        text.extend_from_slice(&decoded);
        boundaries.push((text.len(), start + frame_end as i64));
    }
    Ok(SessionChunk {
        text,
        boundaries,
        boundary_ok,
    })
}

/// Plain JSONL: read up to the last newline; an unfinished line is left for the next round.
fn complete_lines(tail: &[u8], start: i64) -> SessionChunk {
    let end = tail
        .iter()
        .rposition(|byte| *byte == b'\n')
        .map(|index| index + 1)
        .unwrap_or(0);
    let text = tail[..end].to_vec();
    SessionChunk {
        text,
        boundaries: vec![(end, start + end as i64)],
        boundary_ok: true,
    }
}

/// Scans a run of zstd frames by their structure and returns the byte ranges of the whole frames and
/// the start of a broken last frame, if there is one.
///
/// It only reads the structure and decodes nothing: that is how "is the last frame complete" can be
/// told without decoding.
fn scan_zstd_frames(buffer: &[u8]) -> (Vec<(usize, usize)>, Option<usize>) {
    let mut frames = Vec::new();
    let mut offset = 0usize;
    while offset < buffer.len() {
        let start = offset;
        if buffer.len() - offset < 4 {
            return (frames, Some(start));
        }
        let magic = u32::from_le_bytes([
            buffer[offset],
            buffer[offset + 1],
            buffer[offset + 2],
            buffer[offset + 3],
        ]);
        if magic != ZSTD_MAGIC {
            return (frames, Some(start));
        }
        offset += 4;
        if offset == buffer.len() {
            return (frames, Some(start));
        }
        let descriptor = buffer[offset];
        offset += 1;
        if descriptor & 0x18 != 0 {
            // A reserved bit is set: not a valid frame header. Stop here as at a broken last frame.
            return (frames, Some(start));
        }
        let content_size_flag = descriptor >> 6;
        let single_segment = descriptor & 0x20 != 0;
        let checksum = descriptor & 0x04 != 0;
        let dictionary_flag = descriptor & 0x03;
        let dictionary_bytes = if dictionary_flag == 3 {
            4
        } else {
            usize::from(dictionary_flag)
        };
        let content_size_bytes = if content_size_flag == 0 {
            if single_segment {
                1
            } else {
                0
            }
        } else {
            1usize << content_size_flag
        };
        let window_descriptor_bytes = if single_segment { 0 } else { 1 };
        let remaining = window_descriptor_bytes + dictionary_bytes + content_size_bytes;
        if buffer.len() - offset < remaining {
            return (frames, Some(start));
        }
        offset += remaining;

        loop {
            if buffer.len() - offset < 3 {
                return (frames, Some(start));
            }
            let header = u32::from(buffer[offset])
                | (u32::from(buffer[offset + 1]) << 8)
                | (u32::from(buffer[offset + 2]) << 16);
            offset += 3;
            let last_block = header & 1 != 0;
            let block_type = (header >> 1) & 0x03;
            let block_size = (header >> 3) as usize;
            if block_type == 0x03 {
                // A reserved block type: the structure is damaged. Scan no further.
                return (frames, Some(start));
            }
            let payload_bytes = if block_type == 0x01 { 1 } else { block_size };
            if buffer.len() - offset < payload_bytes {
                return (frames, Some(start));
            }
            offset += payload_bytes;
            if last_block {
                break;
            }
        }
        if checksum {
            if buffer.len() - offset < 4 {
                return (frames, Some(start));
            }
            offset += 4;
        }
        frames.push((start, offset));
    }
    (frames, None)
}

/// Reads a session log line by line and collects every `assistant/message` that has usage.
fn collect_requests(
    text: &[u8],
    session_id: &str,
    step_starts: &mut HashMap<(u64, u64), i64>,
) -> Vec<PendingRequest> {
    let mut requests = Vec::new();
    // (turn, step) → the step/start time, for estimating the request's latency and first token.
    for line in text.split(|byte| *byte == b'\n') {
        if line.iter().all(|byte| byte.is_ascii_whitespace()) {
            continue;
        }
        let Ok(value) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        match value.get("type").and_then(Value::as_str) {
            Some("step/start") => {
                let data = &value["data"];
                let key = (
                    data.get("turn").and_then(Value::as_u64).unwrap_or(u64::MAX),
                    data.get("step").and_then(Value::as_u64).unwrap_or(u64::MAX),
                );
                if let Some(time) = value.get("time").and_then(Value::as_i64) {
                    step_starts.insert(key, time);
                }
            }
            Some("assistant/message") => {
                if let Some(request) = parse_assistant_message(&value, session_id, step_starts) {
                    requests.push(request);
                    step_starts.remove(&(
                        value["data"]["turn"].as_u64().unwrap_or(u64::MAX),
                        value["data"]["step"].as_u64().unwrap_or(u64::MAX),
                    ));
                }
            }
            _ => {}
        }
    }
    requests
}

fn parse_assistant_message(
    value: &Value,
    session_id: &str,
    step_starts: &HashMap<(u64, u64), i64>,
) -> Option<PendingRequest> {
    let data = value.get("data")?;
    let usage = data.get("usage")?;
    let input_tokens = token_count(usage.get("inputTokens"));
    let output_tokens = token_count(usage.get("outputTokens"));
    let cache_read_tokens = token_count(usage.get("cacheReadTokens"));
    let cache_creation_tokens = token_count(usage.get("cacheWriteTokens"));
    if input_tokens == 0
        && output_tokens == 0
        && cache_read_tokens == 0
        && cache_creation_tokens == 0
    {
        return None;
    }
    let created_at_ms = value.get("time").and_then(Value::as_i64)?;
    let message = data.get("message");
    let message_id = message
        .and_then(|message| message.get("id"))
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        // Without a message id, a fingerprint of the whole line stands in, which also keeps it from being
        // stored twice.
        .unwrap_or_else(|| format!("{:x}", Sha256::digest(value.to_string().as_bytes())));
    let model = message
        .and_then(|message| message.pointer("/source/model"))
        .and_then(Value::as_str)
        .filter(|model| !model.is_empty())
        .unwrap_or("unknown");
    let via_account = message
        .and_then(|message| message.pointer("/source/provider"))
        .and_then(Value::as_str)
        == Some(DSH_ACCOUNT_ROUTE);

    let step_start = step_starts.get(&(
        data.get("turn").and_then(Value::as_u64).unwrap_or(u64::MAX),
        data.get("step").and_then(Value::as_u64).unwrap_or(u64::MAX),
    ));
    let latency_ms = step_start
        .and_then(|start| estimated_latency_ms(*start, created_at_ms))
        .unwrap_or(0);
    let first_token_ms = match (step_start, first_output_time(data.get("stream"))) {
        (Some(start), Some(first_output)) if latency_ms > 0 => {
            estimated_first_token_ms(*start, first_output, latency_ms)
        }
        _ => None,
    };

    Some(PendingRequest {
        // Duplicates are dropped by message id, not by session: a forked session copies the parent's prefix
        // into the new log as it is (header.seedLength), so one model call appears in both files and must
        // count once.
        request_id: format!("dsh:{message_id}"),
        model: model.to_owned(),
        usage: TokenUsage {
            input_tokens,
            output_tokens,
            cache_read_tokens,
            cache_creation_tokens,
            cache_creation_1h_tokens: 0,
            model: Some(model.to_owned()),
            message_id: Some(message_id),
        },
        created_at_ms,
        latency_ms,
        first_token_ms,
        session_id: session_id.to_owned(),
        via_account,
    })
}

/// The earliest chunk timestamp in `stream`: `time` is when a chunk was sent, `time0` when a packed
/// chunk began.
fn first_output_time(stream: Option<&Value>) -> Option<i64> {
    stream?
        .as_array()?
        .iter()
        .flat_map(|entry| [entry.get("time"), entry.get("time0")])
        .flatten()
        .filter_map(Value::as_i64)
        .min()
}

fn token_count(value: Option<&Value>) -> u32 {
    value
        .and_then(Value::as_u64)
        .unwrap_or(0)
        .min(u64::from(u32::MAX)) as u32
}

/// A DSH model id may have a `<route>:<model>` prefix (such as `global:deepseek-v4.1-flash`, written
/// by the gateway). If a price is found for the id as it is, nothing changes; if not, the bare model
/// name goes into the `pricing_model` column.
///
/// The bare name is recorded **whether or not it had a price at the time**. With `pricing_model`
/// empty, `backfill_missing_usage_costs` falls back to the `model` column, and
/// `clean_model_id_for_pricing` takes the part **before** the `:`, so `global:<new model>` would be
/// looked up as `global` and the cost could never be filled in even after `<new model>` gets a price.
/// With the bare name recorded, the backfill finds it by `pricing_model`.
///
/// The `model` column is not rewritten: the request log still shows the id DSH wrote, as the other
/// session importers do. Only pricing and the grouping by model use the clean name.
fn resolve_pricing_model(conn: &rusqlite::Connection, model: &str) -> Option<String> {
    if find_model_pricing(conn, model).is_some() {
        return None;
    }
    let (_, stripped) = model.split_once(':')?;
    (!stripped.is_empty()).then(|| stripped.to_string())
}

/// The five amounts from the model's prices; 0 for a model without a price (as the other session
/// importers do).
fn costs(conn: &rusqlite::Connection, model: &str, usage: &TokenUsage) -> [String; 5] {
    find_model_pricing(conn, model)
        .map(|pricing| {
            let cost =
                CostCalculator::calculate_for_app(DSH_APP_TYPE, usage, &pricing, Decimal::ONE);
            [
                cost.input_cost,
                cost.output_cost,
                cost.cache_read_cost,
                cost.cache_creation_cost,
                cost.total_cost,
            ]
        })
        .unwrap_or([Decimal::ZERO; 5])
        .map(|value| value.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::usage_stats::UsageStats;
    use serde_json::json;
    use serial_test::serial;

    /// One frame is one batch of events. The real writer appends a frame per batch, and the tests use the
    /// same shape.
    fn frame(events: &[Value]) -> Vec<u8> {
        let text = events
            .iter()
            .map(|event| format!("{event}\n"))
            .collect::<String>();
        zstd::stream::encode_all(text.as_bytes(), 3).unwrap()
    }

    fn header() -> Value {
        json!({"type":"session","version":4,"id":"session-test","createdAt":1_792_746_632_526i64,
               "cwd":"D:\\proj","isSeeded":false,"delegationDepth":0,"agentPreset":"standard"})
    }

    fn step_start(turn: u64, step: u64, time: i64) -> Value {
        json!({"type":"step/start","seq":1,"time":time,"data":{"turn":turn,"step":step}})
    }

    #[allow(clippy::too_many_arguments)]
    fn assistant_message(
        turn: u64,
        step: u64,
        id: &str,
        time: i64,
        model: &str,
        input: u64,
        output: u64,
        cache_read: u64,
        first_output: i64,
    ) -> Value {
        json!({
            "type":"assistant/message","seq":2,"time":time,
            "data":{
                "turn":turn,"step":step,
                "message":{"role":"assistant","id":id,
                    "source":{"kind":"model","provider":"deepseek-account","model":model},
                    "content":[{"type":"text","text":"ok"}]},
                "usage":{"inputTokens":input,"outputTokens":output,
                         "cacheReadTokens":cache_read,"cacheWriteTokens":0},
                "stream":[{"type":"chunk","time":first_output,"chunk":{"type":"block-start","index":0}}]
            }
        })
    }

    fn write_lines(path: &Path, events: &[Value]) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(
            path,
            events
                .iter()
                .map(|event| format!("{event}\n"))
                .collect::<String>(),
        )
        .unwrap();
    }

    fn row_count(db: &Database) -> i64 {
        db.conn
            .lock()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM proxy_request_logs", [], |row| {
                row.get(0)
            })
            .unwrap()
    }

    #[test]
    fn dsh_usage_imports_messages_with_tokens_timing_and_dedup() {
        let db = Database::memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let path = dir
            .path()
            .join("--proj--")
            .join("session-test")
            .join("session.v4.jsonl");
        let events = vec![
            header(),
            step_start(1, 1, 1_700_000_000_000),
            assistant_message(
                1,
                1,
                "m1",
                1_700_000_003_000,
                "deepseek-flash",
                100,
                50,
                900,
                1_700_000_000_200,
            ),
            step_start(1, 2, 1_700_000_010_000),
            // The second call goes through an API-key provider (the pi-ai route), not a DeepSeek account
            {
                let mut message = assistant_message(
                    1,
                    2,
                    "m2",
                    1_700_000_012_500,
                    "deepseek-pro",
                    20,
                    10,
                    1_000,
                    1_700_000_010_300,
                );
                message["data"]["message"]["source"]["provider"] = json!("gateway");
                message
            },
        ];
        write_lines(&path, &events);

        let first = sync_dsh_usage_from(&db, dir.path()).unwrap();
        assert_eq!(first.files_scanned, 1);
        assert_eq!(first.imported, 2);
        assert!(first.errors.is_empty(), "{:?}", first.errors);
        assert_eq!(row_count(&db), 2);

        {
            let conn = db.conn.lock().unwrap();
            let mut stmt = conn
                .prepare(
                    "SELECT app_type, provider_id, model, input_tokens, output_tokens,
                            cache_read_tokens, latency_ms, first_token_ms, session_id,
                            input_token_semantics, data_source, created_at
                     FROM proxy_request_logs ORDER BY created_at, first_token_ms",
                )
                .unwrap();
            let rows = stmt
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, i64>(3)?,
                        row.get::<_, i64>(4)?,
                        row.get::<_, i64>(5)?,
                        row.get::<_, i64>(6)?,
                        row.get::<_, Option<i64>>(7)?,
                        row.get::<_, Option<String>>(8)?,
                        row.get::<_, i64>(9)?,
                        row.get::<_, String>(10)?,
                        row.get::<_, i64>(11)?,
                    ))
                })
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap();
            assert_eq!(
                rows,
                vec![
                    (
                        "dsh".to_string(),
                        "_dsh_account_session".to_string(),
                        "deepseek-flash".to_string(),
                        100,
                        50,
                        900,
                        3_000,
                        Some(200),
                        Some("session-test".to_string()),
                        INPUT_TOKEN_SEMANTICS_FRESH,
                        "dsh_session".to_string(),
                        1_700_000_003,
                    ),
                    (
                        "dsh".to_string(),
                        "_dsh_session".to_string(),
                        "deepseek-pro".to_string(),
                        20,
                        10,
                        1_000,
                        2_500,
                        Some(300),
                        Some("session-test".to_string()),
                        INPUT_TOKEN_SEMANTICS_FRESH,
                        "dsh_session".to_string(),
                        1_700_000_012,
                    ),
                ]
            );
        }

        // Nothing changed, so nothing is scanned again.
        let unchanged = sync_dsh_usage_from(&db, dir.path()).unwrap();
        assert_eq!(unchanged.files_scanned, 0);
        assert_eq!(unchanged.imported, 0);
    }

    #[test]
    fn dsh_usage_skips_already_imported_messages_after_growth() {
        let db = Database::memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let path = dir
            .path()
            .join("--proj--")
            .join("session-test")
            .join("session.v4.jsonl");
        let mut events = vec![
            header(),
            step_start(1, 1, 1_700_000_000_000),
            assistant_message(
                1,
                1,
                "m1",
                1_700_000_003_000,
                "deepseek-flash",
                100,
                50,
                900,
                1_700_000_000_200,
            ),
        ];
        write_lines(&path, &events);
        assert_eq!(sync_dsh_usage_from(&db, dir.path()).unwrap().imported, 1);

        events.push(assistant_message(
            1,
            2,
            "m2",
            1_700_000_012_500,
            "deepseek-flash",
            20,
            10,
            1_000,
            1_700_000_010_300,
        ));
        write_lines(&path, &events);
        let second = sync_dsh_usage_from(&db, dir.path()).unwrap();
        assert_eq!(second.imported, 1);
        // Resuming reads only what was appended; the earlier one is not read again, so it is not counted
        // as skipped
        assert_eq!(second.skipped, 0);
        assert_eq!(row_count(&db), 2);
    }

    #[test]
    fn dsh_usage_decodes_concatenated_frames_and_waits_for_torn_tail() {
        let db = Database::memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let path = dir
            .path()
            .join("--proj--")
            .join("session-test")
            .join("session.v4.jsonl.zstd");
        fs::create_dir_all(path.parent().unwrap()).unwrap();

        let first = frame(&[
            header(),
            step_start(1, 1, 1_700_000_000_000),
            assistant_message(
                1,
                1,
                "m1",
                1_700_000_003_000,
                "deepseek-flash",
                100,
                50,
                900,
                1_700_000_000_200,
            ),
        ]);
        let second = frame(&[assistant_message(
            1,
            2,
            "m2",
            1_700_000_012_500,
            "deepseek-flash",
            20,
            10,
            1_000,
            1_700_000_010_300,
        )]);
        let third = frame(&[assistant_message(
            1,
            3,
            "m3",
            1_700_000_020_000,
            "deepseek-flash",
            30,
            15,
            1_100,
            1_700_000_019_200,
        )]);

        // Two whole frames and a third half written: the state of a session that is running.
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&first);
        bytes.extend_from_slice(&second);
        bytes.extend_from_slice(&third[..third.len() / 2]);
        fs::write(&path, &bytes).unwrap();

        let partial = sync_dsh_usage_from(&db, dir.path()).unwrap();
        assert_eq!(partial.imported, 2);

        bytes.extend_from_slice(&third[third.len() / 2..]);
        fs::write(&path, &bytes).unwrap();
        let complete = sync_dsh_usage_from(&db, dir.path()).unwrap();
        assert_eq!(complete.imported, 1);
        // The first two frames were handled last round; this round resumes at the cursor and does not decode
        // them again
        assert_eq!(complete.skipped, 0);
        assert_eq!(row_count(&db), 3);
    }

    #[test]
    fn dsh_usage_prices_known_models_and_keeps_unknown_models_at_zero() {
        let db = Database::memory().unwrap();
        {
            let conn = db.conn.lock().unwrap();
            // Override the built-in price: this checks "priced by the pricing table", not one version's seed.
            conn.execute(
                "INSERT OR REPLACE INTO model_pricing (model_id, display_name, input_cost_per_million,
                    output_cost_per_million, cache_read_cost_per_million, cache_creation_cost_per_million)
                 VALUES ('deepseek-flash', 'DeepSeek V4.1 Flash', '0.3', '1.2', '0.006', '0')",
                [],
            )
            .unwrap();
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir
            .path()
            .join("--proj--")
            .join("session-test")
            .join("session.v4.jsonl");
        write_lines(
            &path,
            &[
                header(),
                step_start(1, 1, 1_700_000_000_000),
                assistant_message(
                    1,
                    1,
                    "m1",
                    1_700_000_003_000,
                    "deepseek-flash",
                    1_000_000,
                    1_000_000,
                    1_000_000,
                    1_700_000_000_200,
                ),
                assistant_message(
                    1,
                    2,
                    "m2",
                    1_700_000_012_500,
                    "unpriced-model",
                    1_000_000,
                    1_000_000,
                    0,
                    1_700_000_010_300,
                ),
            ],
        );
        assert_eq!(sync_dsh_usage_from(&db, dir.path()).unwrap().imported, 2);

        let conn = db.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT model, input_cost_usd, output_cost_usd, cache_read_cost_usd, total_cost_usd
                 FROM proxy_request_logs ORDER BY model",
            )
            .unwrap();
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                ))
            })
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            rows[0],
            (
                "deepseek-flash".to_string(),
                "0.3".to_string(),
                "1.2".to_string(),
                "0.006".to_string(),
                "1.506".to_string(),
            )
        );
        assert_eq!(rows[1].0, "unpriced-model");
        assert_eq!(rows[1].4, "0");
    }

    #[test]
    fn dsh_usage_prices_route_prefixed_models_by_the_bare_model_name() {
        let db = Database::memory().unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT OR REPLACE INTO model_pricing (model_id, display_name, input_cost_per_million,
                    output_cost_per_million, cache_read_cost_per_million, cache_creation_cost_per_million)
                 VALUES ('deepseek-v4.1-flash', 'DeepSeek V4.1 Flash', '1', '2', '0.1', '0')",
                [],
            )
            .unwrap();
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir
            .path()
            .join("--proj--")
            .join("session-test")
            .join("session.v4.jsonl");
        write_lines(
            &path,
            &[
                header(),
                step_start(1, 1, 1_700_000_000_000),
                assistant_message(
                    1,
                    1,
                    "m1",
                    1_700_000_003_000,
                    "global:deepseek-v4.1-flash",
                    1_000_000,
                    1_000_000,
                    0,
                    1_700_000_000_200,
                ),
            ],
        );
        assert_eq!(sync_dsh_usage_from(&db, dir.path()).unwrap().imported, 1);

        let conn = db.conn.lock().unwrap();
        let row = conn
            .query_row(
                "SELECT model, pricing_model, total_cost_usd FROM proxy_request_logs",
                [],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(row.0, "global:deepseek-v4.1-flash");
        assert_eq!(row.1.as_deref(), Some("deepseek-v4.1-flash"));
        assert_eq!(row.2, "3");
    }

    #[test]
    fn dsh_usage_reprices_prefixed_models_after_pricing_is_added() {
        let db = Database::memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let path = dir
            .path()
            .join("--proj--")
            .join("session-test")
            .join("session.v4.jsonl");
        write_lines(
            &path,
            &[
                header(),
                step_start(1, 1, 1_700_000_000_000),
                assistant_message(
                    1,
                    1,
                    "m1",
                    1_700_000_003_000,
                    "global:brand-new-model",
                    1_000_000,
                    500_000,
                    0,
                    1_700_000_000_200,
                ),
            ],
        );
        assert_eq!(sync_dsh_usage_from(&db, dir.path()).unwrap().imported, 1);

        // At import the model has no price yet: the cost is 0, but the bare model name must already be
        // stored, or a later backfill would fall back to the `model` column and look up `global` as the model.
        {
            let conn = db.conn.lock().unwrap();
            let (pricing_model, total): (Option<String>, String) = conn
                .query_row(
                    "SELECT pricing_model, total_cost_usd FROM proxy_request_logs",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap();
            assert_eq!(pricing_model.as_deref(), Some("brand-new-model"));
            assert_eq!(total, "0");
        }

        // The price is added later: the backfill finds the row by pricing_model and prices it again.
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO model_pricing (model_id, display_name, input_cost_per_million,
                    output_cost_per_million, cache_read_cost_per_million, cache_creation_cost_per_million)
                 VALUES ('brand-new-model', 'Brand New Model', '1', '2', '0', '0')",
                [],
            )
            .unwrap();
        }
        assert_eq!(db.backfill_missing_usage_costs().unwrap(), 1);

        let conn = db.conn.lock().unwrap();
        let (pricing_model, total): (Option<String>, String) = conn
            .query_row(
                "SELECT pricing_model, total_cost_usd FROM proxy_request_logs",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(pricing_model.as_deref(), Some("brand-new-model"));
        assert_eq!(total, "2.000000");
    }

    /// The byte position the sync cursor recorded, to check where a round resumed.
    fn cursor_byte_offset(db: &Database, path: &Path) -> Option<i64> {
        db.conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT last_byte_offset FROM session_log_sync WHERE file_path = ?1",
                rusqlite::params![format!("dsh:{}", path.to_string_lossy())],
                |row| row.get::<_, Option<i64>>(0),
            )
            .unwrap()
    }

    #[test]
    fn dsh_usage_preserves_timing_across_syncs_and_database_reopen() {
        use std::io::Write;
        let open_db = |path: &Path| {
            let db = Database {
                conn: std::sync::Mutex::new(rusqlite::Connection::open(path).unwrap()),
                log_count_cache: std::sync::Mutex::new(None),
            };
            db.create_tables().unwrap();
            db
        };
        for compressed in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let db_path = dir.path().join("usage.db");
            let db = open_db(&db_path);
            let root = dir.path().join("sessions");
            // Match the separators produced by read_dir, including in Windows cursor keys.
            let path = root
                .join("project")
                .join("session-test")
                .join(if compressed {
                    "session.v4.jsonl.zstd"
                } else {
                    "session.v4.jsonl"
                });
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            let encode = |events: &[Value]| {
                if compressed {
                    frame(events)
                } else {
                    events
                        .iter()
                        .map(|event| format!("{event}\n"))
                        .collect::<String>()
                        .into_bytes()
                }
            };
            let start = 1_700_000_000_000;
            fs::write(&path, encode(&[header(), step_start(1, 1, start)])).unwrap();
            let initial = sync_dsh_usage_from(&db, &root).unwrap();
            assert!(initial.errors.is_empty(), "{:?}", initial.errors);
            assert_eq!(initial.files_scanned, 1);
            assert_eq!(initial.imported, 0);
            assert_eq!(
                cursor_byte_offset(&db, &path),
                Some(fs::metadata(&path).unwrap().len() as i64)
            );
            drop(db);
            let db = open_db(&db_path);
            let message = assistant_message(
                1,
                1,
                "split",
                start + 3000,
                "test-model",
                10,
                5,
                0,
                start + 200,
            );
            fs::OpenOptions::new()
                .append(true)
                .open(&path)
                .unwrap()
                .write_all(&encode(&[message]))
                .unwrap();
            let result = sync_dsh_usage_from(&db, &root).unwrap();
            assert_eq!(result.imported, 1);
            assert_eq!(result.skipped, 0);
            let conn = db.conn.lock().unwrap();
            let timings: (i64, Option<i64>) = conn
                .query_row(
                    "SELECT latency_ms, first_token_ms FROM proxy_request_logs",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap();
            assert_eq!(timings, (3000, Some(200)));
        }
    }

    /// After one more record is appended only the appended part is read: with the dedup ledger emptied,
    /// a sync still imports just 1. (A full re-read would import the earlier ones again once the ledger is
    /// empty.)
    #[test]
    fn dsh_usage_resumes_from_the_cursor_instead_of_rescanning() {
        let db = Database::memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let path = dir
            .path()
            .join("--proj--")
            .join("session-test")
            .join("session.v4.jsonl.zstd");
        fs::create_dir_all(path.parent().unwrap()).unwrap();

        let mut bytes = frame(&[
            header(),
            step_start(1, 1, 1_700_000_000_000),
            assistant_message(
                1,
                1,
                "m1",
                1_700_000_003_000,
                "deepseek-flash",
                100,
                50,
                900,
                1_700_000_000_200,
            ),
        ]);
        fs::write(&path, &bytes).unwrap();
        assert_eq!(sync_dsh_usage_from(&db, dir.path()).unwrap().imported, 1);
        assert_eq!(
            cursor_byte_offset(&db, &path),
            Some(bytes.len() as i64),
            "after whole frames are synced the cursor is at the end of the file"
        );

        // Append a frame and empty the dedup ledger: only a true incremental read still imports just 1
        bytes.extend_from_slice(&frame(&[assistant_message(
            1,
            2,
            "m2",
            1_700_000_012_500,
            "deepseek-flash",
            20,
            10,
            1_000,
            1_700_000_010_300,
        )]));
        fs::write(&path, &bytes).unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute("DELETE FROM session_usage_dedup", [])
            .unwrap();

        let second = sync_dsh_usage_from(&db, dir.path()).unwrap();
        assert_eq!(second.imported, 1, "only the appended record is imported");
        assert_eq!(row_count(&db), 2);
        assert_eq!(
            cursor_byte_offset(&db, &path),
            Some(bytes.len() as i64),
            "the cursor moves to the new end of the file"
        );
    }

    /// A half-written last frame must not let the cursor pass it, or that frame would never be read.
    #[test]
    fn dsh_usage_cursor_stops_before_a_torn_tail_frame() {
        let db = Database::memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let path = dir
            .path()
            .join("--proj--")
            .join("session-test")
            .join("session.v4.jsonl.zstd");
        fs::create_dir_all(path.parent().unwrap()).unwrap();

        let complete = frame(&[
            header(),
            step_start(1, 1, 1_700_000_000_000),
            assistant_message(
                1,
                1,
                "m1",
                1_700_000_003_000,
                "deepseek-flash",
                100,
                50,
                900,
                1_700_000_000_200,
            ),
        ]);
        let pending = frame(&[assistant_message(
            1,
            2,
            "m2",
            1_700_000_012_500,
            "deepseek-flash",
            20,
            10,
            1_000,
            1_700_000_010_300,
        )]);
        let mut bytes = complete.clone();
        bytes.extend_from_slice(&pending[..pending.len() / 2]);
        fs::write(&path, &bytes).unwrap();

        assert_eq!(sync_dsh_usage_from(&db, dir.path()).unwrap().imported, 1);
        assert_eq!(
            cursor_byte_offset(&db, &path),
            Some(complete.len() as i64),
            "the cursor stops at the end of the last whole frame"
        );

        // Once the half frame is finished, reading goes on and imports the new record
        bytes.extend_from_slice(&pending[pending.len() / 2..]);
        fs::write(&path, &bytes).unwrap();
        assert_eq!(sync_dsh_usage_from(&db, dir.path()).unwrap().imported, 1);
        assert_eq!(row_count(&db), 2);
    }

    /// A log that was rewritten (and got shorter) is scanned from the start, and requests already stored
    /// are not imported again.
    #[test]
    fn dsh_usage_rescans_a_truncated_log_without_duplicates() {
        let db = Database::memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let path = dir
            .path()
            .join("--proj--")
            .join("session-test")
            .join("session.v4.jsonl");
        let header_event = header();
        write_lines(
            &path,
            &[
                header_event.clone(),
                step_start(1, 1, 1_700_000_000_000),
                assistant_message(
                    1,
                    1,
                    "m1",
                    1_700_000_003_000,
                    "deepseek-flash",
                    100,
                    50,
                    900,
                    1_700_000_000_200,
                ),
                step_start(1, 2, 1_700_000_010_000),
                assistant_message(
                    1,
                    2,
                    "m2",
                    1_700_000_012_500,
                    "deepseek-flash",
                    20,
                    10,
                    1_000,
                    1_700_000_010_300,
                ),
            ],
        );
        assert_eq!(sync_dsh_usage_from(&db, dir.path()).unwrap().imported, 2);

        // The person rewrites the log into a shorter one: m1 stays, m2 goes
        write_lines(
            &path,
            &[
                header_event,
                step_start(1, 1, 1_700_000_000_000),
                assistant_message(
                    1,
                    1,
                    "m1",
                    1_700_000_003_000,
                    "deepseek-flash",
                    100,
                    50,
                    900,
                    1_700_000_000_200,
                ),
            ],
        );
        let rewritten = sync_dsh_usage_from(&db, dir.path()).unwrap();
        assert_eq!(
            rewritten.imported, 0,
            "nothing is imported twice after a rewrite"
        );
        assert_eq!(rewritten.skipped, 1);
        assert_eq!(row_count(&db), 2);
    }

    #[test]
    fn dsh_usage_reports_missing_session_root_as_empty() {
        let db = Database::memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("does-not-exist");
        let result = sync_dsh_usage_from(&db, &missing).unwrap();
        assert_eq!(result.files_scanned, 0);
        assert_eq!(result.imported, 0);
        assert!(result.errors.is_empty());
    }

    #[test]
    fn dsh_usage_counts_a_forked_message_only_once() {
        let db = Database::memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let parent = dir
            .path()
            .join("--proj--")
            .join("session-parent")
            .join("session.v4.jsonl");
        write_lines(
            &parent,
            &[
                header(),
                step_start(1, 1, 1_700_000_000_000),
                assistant_message(
                    1,
                    1,
                    "m1",
                    1_700_000_003_000,
                    "deepseek-flash",
                    100,
                    50,
                    900,
                    1_700_000_000_200,
                ),
            ],
        );

        // A forked session: the parent's prefix is copied into the new log as it is (header.seedLength), so
        // m1 appears twice.
        let forked = dir
            .path()
            .join("--proj--")
            .join("session-fork")
            .join("session.v4.jsonl");
        let mut seed_header = header();
        seed_header["seedLength"] = json!(3);
        write_lines(
            &forked,
            &[
                seed_header,
                step_start(1, 1, 1_700_000_000_000),
                assistant_message(
                    1,
                    1,
                    "m1",
                    1_700_000_003_000,
                    "deepseek-flash",
                    100,
                    50,
                    900,
                    1_700_000_000_200,
                ),
                step_start(1, 2, 1_700_000_010_000),
                assistant_message(
                    1,
                    2,
                    "m2",
                    1_700_000_012_500,
                    "deepseek-flash",
                    20,
                    10,
                    1_000,
                    1_700_000_010_300,
                ),
            ],
        );

        let result = sync_dsh_usage_from(&db, dir.path()).unwrap();
        assert_eq!(result.imported, 2);
        assert_eq!(result.skipped, 1);
        assert_eq!(row_count(&db), 2);
    }

    #[test]
    #[serial]
    fn dsh_usage_reads_session_root_from_env_override() {
        let dir = tempfile::tempdir().unwrap();
        let previous = std::env::var_os("DSH_HOME");
        set_dsh_home(Some(dir.path().as_os_str()));
        assert_eq!(dsh_sessions_root(), dir.path().join("sessions"));
        set_dsh_home(previous.as_deref());
    }

    /// Unit tests run in parallel: this variable is changed only inside this test and restored at its end.
    fn set_dsh_home(value: Option<&std::ffi::OsStr>) {
        match value {
            Some(value) => std::env::set_var("DSH_HOME", value),
            None => std::env::remove_var("DSH_HOME"),
        }
    }
}
