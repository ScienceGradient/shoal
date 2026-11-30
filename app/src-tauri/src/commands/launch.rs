//! Starting a session in a terminal of the app: a client on a card, an installed client as it is, an ended terminal
//! again with its session, a session from outside as a copy of it, a client's own sign-in. The crates assemble the
//! launch; the terminals start it (`terminals::start_in_app`).

use std::sync::Arc;

use shoal_base::database::Database;
use shoal_core::say;
use shoal_core::terminal::{claude_session, LaunchSource, TerminalInfo, Terminals};
use shoal_sources::launch;
use tauri::{AppHandle, Manager, State};

use super::sources::blocking;
use super::terminals::start_in_app;

/// Starts a client on a card, in a terminal of the app: the card's variables go to that client alone, and its
/// temporary settings are deleted when it ends.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn open_provider_terminal_in_app(
    handle: AppHandle,
    db: State<'_, Arc<Database>>,
    app: String,
    provider_id: String,
    cwd: Option<String>,
    skip_permissions: Option<bool>,
    extra_args: Option<String>,
    cols: u16,
    rows: u16,
    record: Option<bool>,
) -> Result<TerminalInfo, String> {
    let db = db.inner().clone();
    let launch = blocking(move || {
        launch::open_provider_terminal_in_app(
            &db,
            &app,
            &provider_id,
            cwd,
            skip_permissions,
            extra_args,
            record,
        )
    })
    .await?;
    start_in_app(&handle, launch, (cols, rows)).await
}

/// Starts an installed client other than Claude Code and Codex as it is configured on this computer: the program
/// the Machines page reports, in the folder given or else the app's blank workspace.
#[tauri::command]
pub async fn shoal_open_tool_in_app(
    handle: AppHandle,
    tool: String,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
    record: Option<bool>,
) -> Result<TerminalInfo, String> {
    let tool = launch::harness(&tool)?;
    let launch = blocking(move || {
        let program = shoal_base::env::default_tool_program(tool);
        launch::tool_launch(tool, program, cwd, record.unwrap_or(false))
    })
    .await?;
    start_in_app(&handle, launch, (cols, rows)).await
}

/// Starts an ended terminal's client again with its session, from the same card or agent and folder. The old record
/// gives way to the new terminal. A second click while it starts is refused.
#[tauri::command]
pub async fn shoal_terminal_resume(
    handle: AppHandle,
    db: State<'_, Arc<Database>>,
    terminals: State<'_, Terminals>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<TerminalInfo, String> {
    if !terminals.begin_resume(&id) {
        return Err(say("resuming", &[]));
    }
    let result = resume(&handle, db.inner().clone(), &terminals, &id, (cols, rows)).await;
    terminals.end_resume(&id);
    result
}

async fn resume(
    handle: &AppHandle,
    db: Arc<Database>,
    terminals: &Terminals,
    id: &str,
    size: (u16, u16),
) -> Result<TerminalInfo, String> {
    let info = terminals.info(id).ok_or_else(|| say("noTerminal", &[]))?;
    if info.ended_at.is_none() {
        return Err(say("stillRunning", &[]));
    }
    let codex_session = codex_session(&info).await;
    let launch = match info.source.clone() {
        // an agent's: the Shoal link says whose client it is; the words, folder, budget and sandbox are the ended
        // terminal's own, so a claimed task stays one, watched and recorded again with its budget anew
        Some(LaunchSource::Agent { login, job }) => {
            let mut launch = shoal_link::commands::shoal_agent_launch(&login, job.as_deref())?;
            launch.args = launch::resume_words(&info, codex_session.as_deref())?;
            launch.cwd = info.cwd.clone().map(Into::into);
            launch.budget_seconds = info.budget_seconds;
            launch.sandbox = info.sandbox;
            launch.session = codex_session;
            launch.record = info.recording;
            launch.record_from = Some(id.to_string());
            launch
        }
        _ => blocking(move || launch::resume_launch(&db, &info, codex_session)).await?,
    };
    let started = start_in_app(handle, launch, size).await?;
    let _ = super::terminals::shoal_terminal_close(handle.clone(), handle.state(), id.to_string())
        .await;
    Ok(started)
}

/// The Codex session an ended Codex terminal ran: its own record of it, else the one Codex's files show for its
/// folder and time. Without either, Codex's own picker for the folder opens.
async fn codex_session(info: &TerminalInfo) -> Option<String> {
    if info.app != "codex" {
        return None;
    }
    if info.session.is_some() {
        return info.session.clone();
    }
    // a record kept from an earlier run has no true end: that run may have quit while it worked
    let ended = if info.restored { None } else { info.ended_at };
    let (cwd, started) = (info.cwd.clone()?, info.started_at);
    tauri::async_runtime::spawn_blocking(move || {
        let sessions = shoal_sessions::providers::codex::scan_sessions();
        let listed = sessions.iter().filter_map(|s| {
            Some((
                s.project_dir.as_deref()?,
                s.created_at?,
                s.session_id.as_str(),
            ))
        });
        launch::pick_codex_session(listed, &cwd, started, ended)
    })
    .await
    .ok()
    .flatten()
}

/// Continues a session at work outside the app in a terminal of its own, as a copy of it
/// (`outside::continue_words`), on the client's own card: the one the session ran on.
#[tauri::command]
pub async fn shoal_continue_outside(
    handle: AppHandle,
    db: State<'_, Arc<Database>>,
    app: String,
    session: String,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
) -> Result<TerminalInfo, String> {
    // the copy is a session of the app's: Claude Code's gets an id of ours, as every launch of it does (Codex names
    // its copy itself)
    let copy = claude_session(Vec::new()).1.unwrap_or_default();
    let words = shoal_sessions::outside::continue_words(&app, &session, &copy)
        .ok_or_else(|| say("cannotResume", &[]))?;
    let db = db.inner().clone();
    let launch = blocking(move || launch::continue_outside_launch(&db, &app, words, cwd)).await?;
    start_in_app(&handle, launch, (cols, rows)).await
}

/// Signs a client in with its own command (`launch::sign_in_launch`), in a terminal in the app: the person follows
/// its steps there (a link to open, a code to paste). The app never sees the account.
#[tauri::command]
pub async fn shoal_client_sign_in(
    handle: AppHandle,
    app: String,
    cols: u16,
    rows: u16,
) -> Result<TerminalInfo, String> {
    start_in_app(&handle, launch::sign_in_launch(&app)?, (cols, rows)).await
}
