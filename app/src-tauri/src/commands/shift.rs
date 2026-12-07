//! A shift as the page reaches it, and what the shift asks of the app beyond starting sessions: a client's plan
//! windows, what a session used, when the person last typed into a terminal, and telling the page it changed. The
//! work is `shoal_mas::shift`'s; its beat is the local projects' scheduler's (`commands::mas`).

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};

use shoal_base::database::Database;
use shoal_core::terminal::Terminals;
use shoal_mas::shift::run::{self, Ask};
use shoal_mas::shift::{Budget, Cost, Reading, Shift, Source};
use shoal_quota::UsageCache;
use shoal_usage::usage_stats::UsageStats;
use tauri::{AppHandle, Emitter, Manager};

use super::mas::Shell;

/// Sent with the shift, each time it changes.
const SHIFT_CHANGED: &str = "shift-changed";

/// When the person last typed into each terminal, ms: a line for the maintainer waits a few seconds after a key of
/// theirs, so it is never typed into the middle of their own words.
static TYPED: Mutex<Option<HashMap<String, i64>>> = Mutex::new(None);

/// What the page's terminal sends by itself, which nobody typed: that focus came or went (a client that asked to be
/// told: Claude Code does, and the page then writes `ESC [ I` / `ESC [ O` each time the window or the pane gains or
/// loses focus), and its answers to what the client asks of it (colours, what it is, where the cursor is).
fn report(data: &str) -> bool {
    let Some(rest) = data.strip_prefix('\u{1b}') else {
        return false;
    };
    rest == "[I"
        || rest == "[O"
        || rest.starts_with(']')
        || rest.starts_with('P')
        || (rest.starts_with('[') && rest.ends_with(['R', 'c', 'n', 'y']))
}

/// What the page typed into a terminal: anything but a lone escape (which only stops the client's turn) and the
/// terminal's own reports is the person's, a paste and the arrow keys among it.
pub fn typed(id: &str, data: &str) {
    if data == "\u{1b}" || report(data) {
        return;
    }
    if let Ok(mut typed) = TYPED.lock() {
        typed
            .get_or_insert_with(HashMap::new)
            .insert(id.to_string(), chrono::Utc::now().timestamp_millis());
    }
}

pub(super) fn typed_at(id: &str) -> Option<i64> {
    TYPED.lock().ok()?.as_ref().and_then(|t| t.get(id).copied())
}

pub(super) fn changed(app: &AppHandle, shift: &Shift) {
    let _ = app.emit(SHIFT_CHANGED, shift);
}

/// A client's plan windows, as the Spare page reads them: from the reader's last reading unless one is due, or now
/// (`fresh`, when one of the shift's sessions in that client ended).
pub(super) async fn quota(
    app: &AppHandle,
    client: &str,
    fresh: bool,
) -> Result<Vec<Reading>, String> {
    if app.try_state::<UsageCache>().is_none() {
        return Ok(Vec::new());
    }
    let read = super::quota::get_subscription_quota(
        app.clone(),
        app.state::<UsageCache>(),
        client.to_string(),
        Some(fresh),
    )
    .await?;
    if !read.success {
        return Ok(Vec::new());
    }
    let keep = shoal_quota::rule::keep();
    let now = chrono::Utc::now().timestamp_millis();
    Ok(read
        .tiers
        .iter()
        .map(|tier| {
            let resets_at = shoal_quota::rule::reset_ms(tier.resets_at.as_deref());
            Reading {
                window: tier.name.clone(),
                used: tier.utilization,
                resets_at,
                keep,
                // what the Spare page's notice says Shoal may use before the reset, by the same rule
                spare: shoal_quota::rule::spare_soon(
                    &tier.name,
                    tier.utilization,
                    resets_at,
                    keep,
                    now,
                ),
                // when shoal-quota took it: a reading from its cache is as old as it is
                taken_at: read.queried_at,
            }
        })
        .collect())
}

/// What a session used, from the client's own logs read now (that client's part of the usage sync, rather than the
/// ten-minute round): its tokens in and out, and what they come to at API prices. A Codex session whose id the
/// terminal does not know is found by its folder, each of a shift's sessions having one of its own.
pub(super) async fn spent(
    app: &AppHandle,
    client: &str,
    session: Option<&str>,
    dir: &Path,
) -> Result<Option<Cost>, String> {
    let Some(db) = app
        .try_state::<Arc<Database>>()
        .map(|db| db.inner().clone())
    else {
        return Ok(None);
    };
    let (client, session, dir) = (
        client.to_string(),
        session.map(str::to_string),
        dir.to_string_lossy().into_owned(),
    );
    let _one = shoal_usage::session_usage::session_sync_mutex()
        .lock()
        .await;
    tauri::async_runtime::spawn_blocking(move || {
        let synced = match client.as_str() {
            "claude" => shoal_usage::session_usage::sync_claude_session_logs(&db).map(|_| ()),
            "codex" => shoal_usage::session_usage_codex::sync_codex_usage(&db).map(|_| ()),
            _ => Ok(()),
        };
        if let Err(e) = synced {
            log::warn!("shift: could not read {client}'s session logs: {e}");
        }
        let session = session.or_else(|| {
            shoal_sessions::providers::codex::scan_sessions()
                .into_iter()
                .filter(|s| {
                    s.provider_id == client && s.project_dir.as_deref() == Some(dir.as_str())
                })
                .max_by_key(|s| s.created_at.unwrap_or(0))
                .map(|s| s.session_id)
        });
        let Some(session) = session else {
            return Ok(None);
        };
        let used = db
            .get_session_usage_summary(&client, &session)
            .map_err(|e| e.to_string())?;
        Ok(Some(Cost {
            tokens: used.total_input_tokens + used.total_output_tokens,
            usd: used.total_cost.parse().unwrap_or(0.0),
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The shift that runs, or the last one that ended until another starts; none before the first.
#[tauri::command]
pub async fn shift_now() -> Option<Shift> {
    tauri::async_runtime::spawn_blocking(run::current)
        .await
        .ok()
        .flatten()
}

/// The shifts that ended, newest first, without their lines.
#[tauri::command]
pub async fn shift_past() -> Vec<Shift> {
    tauri::async_runtime::spawn_blocking(run::past)
        .await
        .unwrap_or_default()
}

#[tauri::command]
pub async fn shift_start(
    handle: AppHandle,
    asked: String,
    source: Source,
    budget: Budget,
) -> Result<Shift, String> {
    let ask = Ask {
        asked,
        source,
        budget,
    };
    let terminals = handle.state::<Terminals>();
    run::start(&Shell(handle.clone()), terminals.inner(), ask).await
}

#[tauri::command]
pub async fn shift_confirm(handle: AppHandle, id: String) -> Result<Shift, String> {
    run::confirm(&Shell(handle), &id).await
}

#[tauri::command]
pub async fn shift_pause(handle: AppHandle, id: String) -> Result<Shift, String> {
    run::pause(&Shell(handle), &id).await
}

#[tauri::command]
pub async fn shift_resume(handle: AppHandle, id: String) -> Result<Shift, String> {
    run::resume(&Shell(handle), &id).await
}

#[tauri::command]
pub async fn shift_end(handle: AppHandle, id: String) -> Result<Shift, String> {
    let terminals = handle.state::<Terminals>();
    run::end(&Shell(handle.clone()), terminals.inner(), &id).await
}

#[derive(serde::Serialize)]
pub struct CardSaved {
    path: String,
}

/// The summary's card the page drew (`png`, base64), saved under the person's Pictures folder in `Shoal`; never over a
/// file that is there.
#[tauri::command]
pub async fn shift_card_save(id: String, name: String, png: String) -> Result<CardSaved, String> {
    let path = tauri::async_runtime::spawn_blocking(move || run::save_card_for(&id, &name, &png))
        .await
        .map_err(|e| e.to_string())??;
    Ok(CardSaved {
        path: path.to_string_lossy().into_owned(),
    })
}

/// The shift in the tray's one line; none when none runs or waits.
#[tauri::command]
pub async fn shift_tray() -> Option<shoal_mas::shift::Tray> {
    tauri::async_runtime::spawn_blocking(run::tray)
        .await
        .ok()
        .flatten()
}

/// Types a `[person] …` line to the maintainer, once its turn is over.
#[tauri::command]
pub async fn shift_say(handle: AppHandle, id: String, text: String) -> Result<Shift, String> {
    run::say(&Shell(handle), &id, &text).await
}

#[tauri::command]
pub async fn shift_wake(handle: AppHandle, id: String, on: bool) -> Result<Shift, String> {
    run::wake(&Shell(handle), &id, on).await
}

#[derive(serde::Serialize)]
pub struct TakenBack {
    branch: String,
}

/// An own project's merged work, in a branch of the person's repository.
#[tauri::command]
pub async fn shift_take_back(id: String) -> Result<TakenBack, String> {
    Ok(TakenBack {
        branch: run::take_back(&id).await?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn everything_the_person_types_counts_but_a_lone_escape() {
        typed("t-paste", "\u{1b}[200~fix it\u{1b}[201~");
        assert!(typed_at("t-paste").is_some(), "a bracketed paste");
        typed("t-arrow", "\u{1b}[A");
        assert!(typed_at("t-arrow").is_some(), "an arrow key");
        typed("t-esc", "\u{1b}");
        assert!(
            typed_at("t-esc").is_none(),
            "a lone escape only stops the turn"
        );
        // what the terminal says by itself is nobody's typing: a line for the lead would wait on it for ever
        for (i, own) in [
            "\u{1b}[I",
            "\u{1b}[O",
            "\u{1b}]11;rgb:ffff/ffff/ffff\u{1b}\\",
            "\u{1b}[?1;2c",
            "\u{1b}[12;40R",
        ]
        .iter()
        .enumerate()
        {
            let id = format!("t-own-{i}");
            typed(&id, own);
            assert!(typed_at(&id).is_none(), "{own:?} is the terminal's own");
        }
    }
}

#[tauri::command]
pub fn shift_receiver(enable: Option<bool>) -> Result<bool, String> {
    run::receiver_setting(enable)
}

fn cli_receivers() -> std::path::PathBuf {
    std::env::var_os("SHOAL_HOME")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| shoal_base::config::get_home_dir().join(".shoal"))
        .join("receivers")
}

#[tauri::command]
pub fn shift_cli_orders() -> Vec<serde_json::Value> {
    let mut orders = Vec::new();
    if let Ok(entries) = std::fs::read_dir(cli_receivers()) {
        for entry in entries.flatten() {
            let Ok(bytes) = std::fs::read(entry.path().join("order.json")) else {
                continue;
            };
            let Ok(order) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
                continue;
            };
            if order["id"].is_string() {
                orders.push(serde_json::json!({"receiver":entry.file_name().to_string_lossy(),"id":order["id"],"name":order["name"],"state":order["state"],"used":order["used"],"cap":order["cap"],"budgetUnit":order["budgetUnit"],"percent":order["percent"],"limit":order["limit"],"lastContact":order["lastContact"],"task":order["seen"].as_array().and_then(|a|a.last()).unwrap_or(&order["first"])}));
            }
        }
    }
    orders
}

#[tauri::command]
pub fn shift_cli_control(receiver: String, id: String, command: String) -> Result<(), String> {
    if receiver.len() != 16
        || !receiver.bytes().all(|b| b.is_ascii_hexdigit())
        || !matches!(command.as_str(), "pause" | "resume" | "stop")
    {
        return Err("Invalid receiver command".into());
    }
    let message = serde_json::json!({"id":id,"command":command,"seq":std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos().to_string()});
    shoal_core::atomic_write(
        &cli_receivers().join(receiver).join("command.json"),
        message.to_string().as_bytes(),
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn shift_report_time(id: String) -> Option<i64> {
    run::report_time(&id)
}
