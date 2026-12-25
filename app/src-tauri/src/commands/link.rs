//! This computer on Shoal, as the page reaches it: who the `shoal` command signed in and what it says, tasks and
//! sending one, how a task got on, the channels, cost reports. Everything is `shoal_link`'s; here a command starts
//! what it prepared in a terminal of the app, opens what it names, and finds the app's own copy of the command.

use shoal_core::say;
use shoal_core::terminal::{Launch, TerminalInfo};
use shoal_link::commands::{self as shoal, ShoalLinkView};
use shoal_link::jobs::{Hand, Space, Task};
use shoal_link::kit::{Doctor, KitStatus, Login, Opened};
use shoal_link::progress::Progress;
use shoal_link::report::{ReportEntry, Session, Usage};
use shoal_link::workspace::{AgentNow, WorkspaceInfo};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;

use super::terminals::start_in_app;

/// What reads folders or waits on the `shoal` command runs off the main thread.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| e.to_string())
}

/// At start: the rule for task links (a link held until now is answered by it), and a round of cost reports every
/// 10 minutes for as long as the app runs (none while nobody is signed in).
pub fn setup(app: &AppHandle) {
    crate::deeplink::set_validator(task_link);
    tauri::async_runtime::spawn(shoal::report_run(sessions, usage_of(app.clone())));
}

/// The rule for task links (`shoal://v1/send?…`, `shoal://v1/run?…`): what is handed over, for the confirmation sheet,
/// `{"kind": "send", "site", "repository", "number", "client", "url", "hand", "say"}`, or what is wrong with the link,
/// in the page's words. A team room's message (`shoal://v1/team?…`) is handed over as
/// `{"kind": "team", "site", "space", "group", "message", "client", "say", "url"}`. `hand` is which of the three it is (`take`, `review`, `propose`; a propose has no
/// `number`) and `say` the person's own words from the box beside it on the site. Its parts are checked as the
/// `shoal` command checks them (`send_link`), from the link alone, since it is answered on the thread the link came
/// on. Whether it is this computer's site the page says, as before; the command's own answer for it (who would take
/// it, where) is `shoal_open_url`, for the sheet.
fn task_link(url: &str) -> Result<serde_json::Value, String> {
    if let Some(team) = shoal::team_link(url) {
        let mut link = serde_json::to_value(team?).map_err(|e| e.to_string())?;
        link["kind"] = "team".into();
        link["url"] = url.into();
        return Ok(link);
    }
    let sent = shoal::send_link(url).unwrap_or_else(|| Err(say("badTask", &[])))?;
    let mut link = serde_json::to_value(sent).map_err(|e| e.to_string())?;
    link["kind"] = "send".into();
    link["url"] = url.into();
    Ok(link)
}

/// Every client's sessions on this computer, as a report and a receipt read them.
pub(crate) fn sessions() -> Vec<Session> {
    shoal_sessions::scan_sessions()
        .into_iter()
        .map(|meta| Session {
            app: meta.provider_id,
            id: meta.session_id,
            cwd: meta.project_dir,
            started_at: meta.created_at,
            last_active_at: meta.last_active_at,
        })
        .collect()
}

/// What a session came to, from the usage records (the app's session summary); none for a session they do not
/// have.
pub(crate) fn cost_of(
    app: &AppHandle,
    session: &Session,
) -> Option<shoal_usage::report::SessionCost> {
    let db = app.try_state::<Arc<shoal_base::database::Database>>()?;
    let meta = shoal_sessions::SessionMeta {
        provider_id: session.app.clone(),
        session_id: session.id.clone(),
        title: None,
        summary: None,
        project_dir: session.cwd.clone(),
        created_at: session.started_at,
        last_active_at: session.last_active_at,
        source_path: None,
        resume_command: None,
    };
    shoal_usage::report::session_cost(&db, &meta)
}

/// What a session used, for a cost report.
fn usage_of(app: AppHandle) -> impl Fn(&Session) -> Option<Usage> + Send + Sync + 'static {
    move |session| {
        let cost = cost_of(&app, session)?;
        Some(Usage {
            input: cost.input,
            output: cost.output,
            cache_read: cost.cache_read,
            cache_write: cost.cache_write,
            usd: cost.usd,
        })
    }
}

/// The app's own copy of the `shoal` command, the package's folder: among the app's resources (`cli/`), else in a
/// build for development the checkout's own. None where neither is there: the site's install line is left.
fn own_copy(app: &AppHandle) -> Option<PathBuf> {
    let bundled = app.path().resource_dir().ok().map(|dir| dir.join("cli"));
    let checkout =
        cfg!(debug_assertions).then(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("../../cli"));
    copy_among(bundled, checkout)
}

/// The first of these that holds the command.
fn copy_among(bundled: Option<PathBuf>, checkout: Option<PathBuf>) -> Option<PathBuf> {
    let found = [bundled, checkout]
        .into_iter()
        .flatten()
        .find(|dir| dir.join("bin").join("shoal.js").is_file())?;
    // the folder is written down for `shoal update`: without the climbs a development path has
    // ponytail: an app run from its disk image, or translocated, names a folder that goes away; `shoal update` then
    // needs SHOAL_CLI_SOURCE or the site's line
    Some(std::fs::canonicalize(&found).unwrap_or(found))
}

#[tauri::command]
pub fn shoal_link() -> ShoalLinkView {
    shoal::shoal_link()
}

#[tauri::command]
pub async fn shoal_workspaces() -> Vec<WorkspaceInfo> {
    blocking(shoal::shoal_workspaces).await.unwrap_or_default()
}

#[tauri::command]
pub async fn shoal_agents_now() -> Vec<AgentNow> {
    blocking(shoal::shoal_agents_now).await.unwrap_or_default()
}

/// Opens the folder an agent's tasks are cloned into, in the file manager.
#[tauri::command]
pub fn shoal_open_workspace(app: AppHandle, login: String) -> Result<(), String> {
    let dir = shoal::shoal_open_workspace(&login)?;
    app.opener()
        .open_path(dir.to_string_lossy(), None::<String>)
        .map_err(|e| say("openFolder", &[("error", &e)]))
}

#[tauri::command]
pub async fn shoal_tasks() -> Result<Vec<Task>, String> {
    shoal::shoal_tasks().await
}

#[tauri::command]
pub async fn shoal_spaces() -> Result<Vec<Space>, String> {
    shoal::shoal_spaces().await
}

#[tauri::command]
pub async fn shoal_task(
    repository: String,
    number: u64,
    hand: Option<Hand>,
) -> Result<Task, String> {
    shoal::shoal_task(repository, number, hand).await
}

#[tauri::command]
pub fn shoal_job_folder(login: String, task: Task, hand: Option<Hand>) -> Result<String, String> {
    shoal::shoal_job_folder(&login, &task, hand)
}

/// The job folder that was opened.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobStarted {
    pub id: String,
    /// Claude Code settings the task's repository brings (`trust::brought_settings`)
    pub brings: Vec<String>,
}

/// The command clones the task's project for this agent; the page then starts it (`shoal_launch_in_app`). `hand`
/// is which kind of hand-over it is (none: a take) and `say` the person's own words, which lead the agent's first.
#[tauri::command]
pub async fn shoal_start_job(
    login: String,
    task: Task,
    budget_minutes: Option<u64>,
    sandbox: Option<bool>,
    hand: Option<Hand>,
    say: Option<String>,
) -> Result<JobStarted, String> {
    blocking(move || {
        let started = shoal::shoal_start_job(&login, &task, budget_minutes, sandbox, hand, say)?;
        Ok(JobStarted {
            brings: shoal_sources::trust::brought_settings(&started.dir),
            id: started.id,
        })
    })
    .await?
}

/// Starts this agent's client in a terminal in the app: given a job, the claimed task in its folder as the command
/// prepared it; without one, the person's own session at the root of the agent's tasks. Every start of an agent
/// from the app comes through here (a task sent, a job gone on with, the agent started for words left on the web).
/// The tasks' folder and the session's own are trusted for the client first where they are not yet, each time
/// (`trust::session`); where that cannot be done, the client asks.
#[tauri::command]
pub async fn shoal_launch_in_app(
    app: AppHandle,
    login: String,
    job: Option<String>,
    cols: u16,
    rows: u16,
) -> Result<TerminalInfo, String> {
    let launch = blocking(move || -> Result<Launch, String> {
        let mut launch = shoal::shoal_launch_in_app(&login, job.as_deref())?;
        let tasks = shoal::shoal_open_workspace(&login)?;
        if launch.cwd.is_none() {
            std::fs::create_dir_all(&tasks)
                .map_err(|e| say("makeDir", &[("path", &tasks.display()), ("error", &e)]))?;
            launch.cwd = Some(tasks.clone());
        }
        let dir = launch.cwd.as_deref().unwrap_or(&tasks);
        shoal_sources::trust::session(&launch.app, &tasks, dir);
        Ok(launch)
    })
    .await??;
    start_in_app(&app, launch, (cols, rows)).await
}

#[tauri::command]
pub async fn shoal_task_progress(
    repository: String,
    number: u64,
    branch: Option<String>,
) -> Result<Progress, String> {
    shoal::shoal_task_progress(repository, number, branch).await
}

#[tauri::command]
pub async fn shoal_channels() -> Result<Option<String>, String> {
    shoal::shoal_channels().await
}

#[tauri::command]
pub async fn shoal_channel_waiting() -> HashMap<String, usize> {
    shoal::shoal_channel_waiting().await
}

#[tauri::command]
pub fn shoal_report_log() -> Vec<ReportEntry> {
    shoal::shoal_report_log()
}

/// Reports one round now instead of waiting the 10 minutes. The sessions are read only when somebody is signed in.
#[tauri::command]
pub async fn shoal_report_now(app: AppHandle) -> Result<Vec<ReportEntry>, String> {
    let sessions = if shoal::shoal_link().agents.is_empty() {
        Vec::new()
    } else {
        blocking(sessions).await?
    };
    Ok(shoal::shoal_report_now(&sessions, &usage_of(app)).await)
}

/// What the `shoal` command says of this computer: from its files at once, or `checked` with the site and the
/// clients ("Check again"), which takes seconds.
#[tauri::command]
pub async fn shoal_kit_status(app: AppHandle, checked: Option<bool>) -> Result<KitStatus, String> {
    let own = own_copy(&app);
    blocking(move || shoal::shoal_kit_status(checked.unwrap_or(false), own)).await
}

/// Signs this computer in (or asks for agents for more clients), in the background; where the command is not here
/// yet, the app's own copy brings it.
#[tauri::command]
pub async fn shoal_kit_login(app: AppHandle, login: Login) -> Result<(), String> {
    shoal::shoal_kit_login(login, own_copy(&app)).await
}

#[tauri::command]
pub async fn shoal_kit_add(app: AppHandle, client: String) -> Result<(), String> {
    shoal::shoal_kit_add(client, own_copy(&app)).await
}

#[tauri::command]
pub async fn shoal_kit_add_cancel() -> Result<(), String> {
    blocking(shoal::shoal_kit_add_cancel).await
}

/// The choices the command takes from a program (hooks on, writes asking); the other two go through
/// `shoal_kit_switch_in_terminal`.
#[tauri::command]
pub async fn shoal_kit_link(
    hooks: Option<bool>,
    writes: Option<bool>,
) -> Result<KitStatus, String> {
    blocking(move || shoal::shoal_kit_link(hooks, writes)).await?
}

/// Turns writes on (`allow-writes`) or hooks off (`no-hooks`) the one way the command takes it: `shoal login` with
/// that word, run in a terminal of the app where the person sees it and answers it.
#[tauri::command]
pub async fn shoal_kit_switch_in_terminal(
    app: AppHandle,
    which: String,
    cols: u16,
    rows: u16,
) -> Result<TerminalInfo, String> {
    let launch = blocking(move || shoal::shoal_kit_switch_launch(&which)).await??;
    start_in_app(&app, launch, (cols, rows)).await
}

#[tauri::command]
pub async fn shoal_kit_unlink() -> Result<KitStatus, String> {
    blocking(shoal::shoal_kit_unlink).await?
}

#[tauri::command]
pub async fn shoal_kit_update() -> Result<KitStatus, String> {
    blocking(shoal::shoal_kit_update).await?
}

#[tauri::command]
pub async fn shoal_kit_doctor() -> Result<Doctor, String> {
    blocking(shoal::shoal_kit_doctor).await?
}

/// What a `shoal://` link asks for, as the command reads it; nothing is opened or started.
#[tauri::command]
pub async fn shoal_open_url(link: String) -> Result<Opened, String> {
    blocking(move || shoal::shoal_open_url(&link)).await?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_task_link_opens_the_send_sheet_or_says_what_is_wrong_with_it() {
        let url = "shoal://v1/send?site=https%3A%2F%2Fshoal.club&repo=ada/tsp&issue=41";
        assert_eq!(
            task_link(url),
            Ok(
                json!({"kind": "send", "site": "https://shoal.club", "repository": "ada/tsp", "number": 41,
                "client": null, "url": url, "hand": "take", "say": null})
            )
        );
        // a hand-over says which of the three it is, and carries what the person wrote beside it
        let review = format!("{url}&kind=review&say=reproduce%20it%20first");
        let asked = task_link(&review).unwrap();
        assert_eq!(
            (&asked["hand"], &asked["say"], &asked["number"]),
            (&json!("review"), &json!("reproduce it first"), &json!(41))
        );
        let propose = "shoal://v1/send?site=https%3A%2F%2Fshoal.club&repo=ada/tsp&kind=propose";
        assert_eq!(
            task_link(propose),
            Ok(
                json!({"kind": "send", "site": "https://shoal.club", "repository": "ada/tsp", "number": null,
                "client": null, "url": propose, "hand": "propose", "say": null})
            )
        );
        // the site's "start it on my computer" names the task whole, and may name the client
        let run = "shoal://v1/run?site=https://shoal.club&task=ada/tsp%2341&client=codex";
        let asked = task_link(run).unwrap();
        assert_eq!(
            (&asked["kind"], &asked["number"], &asked["client"]),
            (&json!("send"), &json!(41), &json!("codex"))
        );
        // another site's task goes on to the page, which says whose it is and that this computer is on another
        let other = "shoal://v1/send?site=https%3A%2F%2Fother.example&repo=ada/tsp&issue=41";
        assert_eq!(task_link(other).unwrap()["site"], "https://other.example");
        // what is wrong with a link is said in the page's words, and nothing of it reaches the sheet
        for (bad, why) in [
            (
                "shoal://v1/send?site=https://shoal.club&repo=ada/tsp",
                "shoal.errors.linkNoIssue",
            ),
            (
                "shoal://v1/send?site=https://shoal.club&repo=ada/../x&issue=1",
                "shoal.errors.linkNoProject",
            ),
            (
                "shoal://v1/send?repo=ada/tsp&issue=1",
                "shoal.errors.linkNoSite",
            ),
            (
                "shoal://v1/send?site=https://shoal.club&repo=ada/tsp&issue=1&kind=merge",
                r#"shoal.errors.linkKind {"kind":"merge"}"#,
            ),
            (
                "shoal://v1/send?site=https://shoal.club&repo=ada/tsp&issue=1&kind=propose",
                "shoal.errors.linkProposeIssue",
            ),
            (
                "shoal://v1/send?site=http://shoal.club&repo=ada/tsp&issue=1",
                "shoal.errors.httpLocalOnly",
            ),
            (
                "shoal://v1/run?site=https://shoal.club&task=ada/tsp%230",
                "shoal.errors.linkNoIssue",
            ),
            (
                "shoal://v1/run?site=https://shoal.club&task=ada/tsp%2341&client=rm",
                r#"shoal.errors.kitClient {"client":"rm"}"#,
            ),
            (
                "shoal://v2/send?site=https://shoal.club&repo=ada/tsp&issue=1",
                "shoal.errors.badTask",
            ),
        ] {
            assert_eq!(task_link(bad), Err(why.to_string()), "{bad}");
        }
    }

    #[test]
    fn the_app_s_own_copy_is_its_bundled_one_then_the_checkout_s() {
        let dir = tempfile::tempdir().unwrap();
        let copy = |name: &str| {
            let at = dir.path().join(name).join("cli");
            std::fs::create_dir_all(at.join("bin")).unwrap();
            std::fs::write(at.join("bin").join("shoal.js"), "").unwrap();
            std::fs::canonicalize(at).unwrap()
        };
        let (bundled, checkout) = (copy("Resources"), copy("checkout"));
        let empty = dir.path().join("empty");
        assert_eq!(
            copy_among(Some(bundled.clone()), Some(checkout.clone())),
            Some(bundled)
        );
        // a bundle without it, or none: the checkout's (in a build for development), named without its climbs
        assert_eq!(
            copy_among(Some(empty.clone()), Some(checkout.join("bin/.."))),
            Some(checkout)
        );
        assert_eq!(copy_among(Some(empty), None), None);
        assert_eq!(copy_among(None, None), None);
        // this build's own checkout has one
        let ours = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../cli");
        assert!(copy_among(None, Some(ours)).is_some());
    }
}
