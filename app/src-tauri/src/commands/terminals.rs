//! Terminals in the app, as the page reaches them: the list, one terminal's screen and output over a channel, what
//! the person types, a claimed task's control and budget, its end. The sessions are `shoal_core`'s (`Terminals`);
//! here they are joined to the window: what changes is told to the page, and to the person when a client waits. What
//! a Claude Code session asks leave for is answered from here too, for the page, the tray and the notification
//! (`answer`); the sessions hold a question only while they are told that this app answers and the person is not at
//! that terminal (`say_front`). The workbench's other system notifications (`shoal_notify`) go out from here too.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use shoal_core::terminal::{Change, Control, Launch, TerminalEvent, TerminalInfo, Terminals};
use shoal_core::terminal_state::Activity;
#[cfg(test)]
use shoal_core::terminal_state::Asking;
use tauri::{AppHandle, Emitter, Manager};

/// Sent when a terminal starts, ends, is closed or its client's activity changes; the page reads the list again.
const TERMINALS_CHANGED: &str = "shoal-terminals-changed";

/// Sent with a terminal's id when the person was notified that it waits for them.
const TERMINAL_WAITING: &str = "shoal-terminal-waiting";

/// At start: the app's terminals on its data folder, those the last run kept among them. What changes in them is
/// told to the page, and to the person when a client waits for them. A session host that still runs is joined.
pub fn setup(app: &AppHandle) {
    let handle = app.clone();
    app.manage(Terminals::new(
        shoal_base::config::get_app_config_dir(),
        Arc::new(move |change| match change {
            Change::Listed => terminals_changed(&handle),
            Change::Waiting(info) => notify_waiting(&handle, &info),
        }),
    ));
    answer_on_notifications(app);
    join(app);
}

/// Off the main thread, a session host that still runs is joined, so that what its terminals do is heard from now
/// on; recordings no record points to any more are deleted (`Terminals::sweep_recordings`); and the temporary
/// settings (with keys) that a run which did not end cleanly left behind are deleted, unless clients still run:
/// theirs are among those files, written by an app that is gone, and the host deletes them as each client ends.
/// The sessions that already wait are counted from the start (the Dock badge, the tray).
fn join(app: &AppHandle) {
    // before anything can be sent: a send keeps a job's terms before its folder is there
    if let Err(e) = shoal_link::commands::sweep_terms() {
        log::warn!("could not forget the terms of jobs that are gone: {e}");
    }
    let app = app.clone();
    std::thread::spawn(move || {
        // kept for the host a launch starts, and said to one that already runs
        say_front(&app);
        let running = app.try_state::<Terminals>().is_some_and(|terminals| {
            terminals.connect();
            terminals.sweep_recordings();
            terminals.runs_clients()
        });
        if !running {
            shoal_sources::launch::sweep_stale_launch_files();
        }
        terminals_changed(&app);
    });
}

/// When the app quits on purpose: the person's own terminals are hung up and their temporary settings deleted now;
/// claimed tasks go on in the session host. (An app that dies or restarts does not come here: the host keeps them
/// all running.)
pub fn before_exit(app: &AppHandle) {
    if let Some(terminals) = app.try_state::<Terminals>() {
        terminals.close_all();
    }
}

/// Starts the server the terminals' hooks report to, once (`terminal_state::serve`), where the sessions run in the
/// app itself (Windows). On macOS and Linux the session host serves them.
async fn ensure_hook_server(terminals: &Terminals) {
    let Some(sessions) = terminals.local() else {
        return;
    };
    if sessions.hook_port().is_some() {
        return;
    }
    static STARTING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _one = STARTING.lock().await;
    if sessions.hook_port().is_some() {
        return;
    }
    let (reports, asks) = (sessions.clone(), sessions.clone());
    let report = Arc::new(move |id: &str, token: &str, activity: Activity| {
        reports.report(id, token, activity)
    });
    let ask = Arc::new(move |id: &str, token: &str, asked: &serde_json::Value| {
        asks.ask(id, token, asked)
    });
    match shoal_core::terminal_state::serve(report, ask).await {
        Ok(port) => sessions.set_hook_port(port),
        // the terminals still run; their clients' activity is then unknown
        Err(e) => log::warn!("could not start the terminals' hook server: {e}"),
    }
}

/// Starts a launch in a terminal in the app, from the person's environment (read off the main thread).
pub async fn start_in_app(
    app: &AppHandle,
    launch: Launch,
    size: (u16, u16),
) -> Result<TerminalInfo, String> {
    let terminals = app.state::<Terminals>();
    ensure_hook_server(&terminals).await;
    let base = tauri::async_runtime::spawn_blocking(shoal_base::env::launch_base_env)
        .await
        .map_err(|e| e.to_string())?;
    let inherited: Vec<String> = std::env::vars().map(|(k, _)| k).collect();
    let info = terminals.start(launch, base, &inherited, size)?;
    terminals_changed(app);
    Ok(info)
}

/// How many sessions in the app wait for the person.
static WAITING: AtomicUsize = AtomicUsize::new(0);

/// Told when that number changes (the tray, which carries a dot while any waits).
static WAITING_CHANGED: OnceLock<fn(&AppHandle, usize)> = OnceLock::new();

/// How many sessions in the app wait for the person, as of the last change.
pub fn waiting_count(_app: &AppHandle) -> usize {
    WAITING.load(Ordering::SeqCst)
}

/// Has `hook` told, with the new number, each time the number of waiting sessions changes.
pub fn on_waiting_changed(hook: fn(&AppHandle, usize)) {
    let _ = WAITING_CHANGED.set(hook);
}

/// Of these terminals, those whose client runs and waits for an approval or an answer.
fn waiting_of(list: &[TerminalInfo]) -> usize {
    list.iter()
        .filter(|t| t.ended_at.is_none() && t.activity == Some(Activity::Waiting))
        .count()
}

/// The sessions that wait for the person changed in number: the Dock icon carries the count (where a desktop shows
/// no badge this does nothing), and the tray is told.
fn set_waiting(app: &AppHandle, count: usize) {
    if WAITING.swap(count, Ordering::SeqCst) == count {
        return;
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_badge_count((count > 0).then_some(count as i64));
    }
    if let Some(hook) = WAITING_CHANGED.get() {
        hook(app, count);
    }
}

/// Tells the page, and keeps the terminals that can be resumed for the next run (`Terminals::keep`: one reading
/// of them for that and for how many wait). A command that changes the list itself calls it after, as a resume does
/// once it has closed the record it resumed.
pub fn terminals_changed(app: &AppHandle) {
    if let Some(terminals) = app.try_state::<Terminals>().filter(|t| !t.quitting()) {
        set_waiting(app, waiting_of(&terminals.keep()));
    }
    // Settings' switch was turned since the sessions were last told: they hear of it with the next thing that changes
    if HOLDS.load(Ordering::SeqCst) != shoal_base::settings::answer_outside_terminal() {
        say_front(app);
    }
    let _ = app.emit(TERMINALS_CHANGED, ());
}

/// The session the person looks at now, as the page last said (`shoal_terminal_front`).
static FRONT: Mutex<Option<String>> = Mutex::new(None);

/// The session the person looks at now: its terminal drawn to be typed in, in a window that has the focus; none
/// while they look at another page or another app. The one signal of it, for whatever holds back what that
/// session already shows them.
pub(crate) fn front() -> Option<String> {
    FRONT.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

/// Whether the sessions were last told that this app answers questions.
static HOLDS: AtomicBool = AtomicBool::new(false);

/// Tells the sessions whether this app answers what Claude Code asks leave for (Settings' switch) and which session
/// the person looks at: a question is held for Now, the tray and the notification only while they are not at its
/// terminal, and one held for the session now in front is let go.
fn say_front(app: &AppHandle) {
    let Some(terminals) = app.try_state::<Terminals>() else {
        return;
    };
    let hold = shoal_base::settings::answer_outside_terminal();
    HOLDS.store(hold, Ordering::SeqCst);
    terminals.front(hold, front().as_deref());
}

/// The person's answer to the question a session holds, from the page, the tray or the notification: allowed or
/// denied for this one call. The lists are read again either way: a question that is gone leaves its row.
pub fn answer(app: &AppHandle, id: &str, question: &str, allow: bool) -> Result<(), String> {
    let terminals = app
        .try_state::<Terminals>()
        .ok_or_else(|| shoal_core::say("noTerminal", &[]))?;
    let answered = terminals.answer(id, question, allow);
    terminals_changed(app);
    answered
}

/// The notification's two actions, in the person's language. On macOS two actions fold into one "Options" button,
/// and a click on that button itself counts as the first: there the first is the one that can be taken back.
fn ask_actions(zh: bool) -> tauri_plugin_notification::ActionType {
    use tauri_plugin_notification::{Action, ActionType};
    let (allow, deny) = if zh {
        ("允许", "拒绝")
    } else {
        ("Allow", "Deny")
    };
    let mut actions = vec![
        Action::builder("allow", allow).build(),
        Action::builder("deny", deny).build(),
    ];
    if cfg!(target_os = "macos") {
        actions.reverse();
    }
    ActionType::builder(ASK_ACTIONS).actions(actions).build()
}

/// The notifications that carry a question: their actions answer it.
const ASK_ACTIONS: &str = "shoal-ask";

/// Has an action on a question's notification answer that question (the notification carries the session and the
/// question, see `notify_waiting`).
fn answer_on_notifications(app: &AppHandle) {
    use tauri_plugin_notification::NotificationExt;
    let handle = app.clone();
    let listening = app.notification().on_action(move |performed| {
        let allow = match performed.action_id() {
            "allow" => true,
            "deny" => false,
            _ => return,
        };
        let word = |key: &str| {
            let said = performed.notification()?.extra().get(key)?.as_str()?;
            Some(said.to_string())
        };
        if let (Some(id), Some(question)) = (word("terminal"), word("question")) {
            if let Err(e) = answer(&handle, &id, &question, allow) {
                log::info!("an answer from a notification found no question: {e}");
            }
        }
    });
    if let Err(e) = listening {
        log::warn!("notifications cannot answer questions: {e}");
    }
}

/// The notification for a client that waits: who waits, and the session as the sidebar names it (the client's own
/// title, else where it was started from), with what it asks when the question is held for an answer.
fn waiting_words(info: &TerminalInfo, zh: bool) -> (String, String) {
    let client = match info.app.as_str() {
        "claude" => "Claude Code",
        "codex" => "Codex",
        other => other,
    };
    let folder = info
        .cwd
        .as_deref()
        .and_then(|c| std::path::Path::new(c).file_name())
        .map(|f| f.to_string_lossy().into_owned())
        .unwrap_or_default();
    let title = if zh {
        format!("{client} 在等你")
    } else {
        format!("{client} is waiting for you")
    };
    let body = match info
        .name
        .as_deref()
        .map(str::trim)
        .filter(|n| !n.is_empty())
    {
        Some(name) => name.to_string(),
        None => [info.title.as_str(), folder.as_str()]
            .iter()
            .filter(|s| !s.is_empty())
            .copied()
            .collect::<Vec<_>>()
            .join(" · "),
    };
    let body = match &info.asking {
        Some(asking) => format!("{body} · {}", asking.line())
            .chars()
            .take(200)
            .collect(),
        None => body,
    };
    (title, body)
}

/// Tells the person a client waits for them, when the workbench is not in front.
fn notify_waiting(app: &AppHandle, info: &TerminalInfo) {
    use tauri_plugin_notification::NotificationExt;
    let in_front = app
        .get_webview_window("main")
        .and_then(|w| w.is_focused().ok())
        .unwrap_or(false);
    if info.asking.is_some() {
        // A question held although Settings say no, or although the person is at that terminal (the word of it got
        // lost on the way): said again, and the sessions let it go at once for the terminal to ask
        let at_it = in_front && front().as_deref() == Some(info.id.as_str());
        if at_it || !shoal_base::settings::answer_outside_terminal() {
            say_front(app);
        }
    }
    if in_front || !shoal_base::settings::notify_when_waiting() {
        return;
    }
    let zh = shoal_base::settings::in_chinese();
    let (title, body) = waiting_words(info, zh);
    // coming back to the window after this opens that session (src/shoal/terminal.ts, `useAnswerOnReturn`)
    let _ = app.emit(TERMINAL_WAITING, &info.id);
    let mut notification = app.notification().builder().title(title).body(body);
    if let Some(asking) = &info.asking {
        // worded again each time, as the language may have changed
        let _ = app
            .notification()
            .register_action_types(vec![ask_actions(zh)]);
        notification = notification
            .action_type_id(ASK_ACTIONS)
            .extra("terminal", &info.id)
            .extra("question", &asking.id);
    }
    if let Err(e) = notification.show() {
        log::warn!("could not show a notification: {e}");
    }
}

/// A system notification in the workbench's name: the site's verdict on a task (checks passed or failed, adopted).
#[tauri::command]
pub fn shoal_notify(app: AppHandle, title: String, body: String) {
    use tauri_plugin_notification::NotificationExt;
    let clip = |s: String| s.chars().take(200).collect::<String>();
    if let Err(e) = app
        .notification()
        .builder()
        .title(clip(title))
        .body(clip(body))
        .show()
    {
        log::warn!("could not show a notification: {e}");
    }
}

#[tauri::command]
pub async fn shoal_terminals(
    terminals: tauri::State<'_, Terminals>,
) -> Result<Vec<TerminalInfo>, String> {
    Ok(terminals.list())
}

/// The page shows a terminal: one snapshot of what it holds now, then its output as it comes. A page that only
/// looks (`screen_only`) is sent the screen without the lines above it, which it would not keep. Returns the
/// attach's number, for acknowledging and detaching.
#[tauri::command]
pub async fn shoal_terminal_attach(
    terminals: tauri::State<'_, Terminals>,
    id: String,
    channel: tauri::ipc::Channel<TerminalEvent>,
    screen_only: Option<bool>,
) -> Result<u64, String> {
    terminals.attach(
        &id,
        Box::new(move |event| channel.send(event).is_ok()),
        screen_only.unwrap_or(false),
    )
}

#[tauri::command]
pub async fn shoal_terminal_detach(
    terminals: tauri::State<'_, Terminals>,
    id: String,
    attach: u64,
) -> Result<(), String> {
    terminals.detach(&id, attach);
    Ok(())
}

/// The page has drawn `bytes` more of what this attach was sent: the client is read no faster than the page draws.
#[tauri::command]
pub async fn shoal_terminal_ack(
    terminals: tauri::State<'_, Terminals>,
    id: String,
    attach: u64,
    bytes: usize,
) -> Result<(), String> {
    terminals.ack(&id, attach, bytes);
    Ok(())
}

#[tauri::command]
pub async fn shoal_terminal_write(
    terminals: tauri::State<'_, Terminals>,
    id: String,
    data: String,
) -> Result<(), String> {
    // a shift's maintainer is not typed to in the middle of the person's own words
    super::shift::typed(&id, &data);
    terminals.write(&id, data.as_bytes())
}

#[tauri::command]
pub async fn shoal_terminal_resize(
    terminals: tauri::State<'_, Terminals>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    terminals.resize(&id, cols, rows)
}

/// The person takes over a claimed task's terminal: what they type reaches the client from now on.
#[tauri::command]
pub async fn shoal_terminal_take_over(
    terminals: tauri::State<'_, Terminals>,
    id: String,
) -> Result<TerminalInfo, String> {
    terminals.control(&id, Control::Taken)
}

/// The person hands a claimed task's terminal back: they only watch again.
#[tauri::command]
pub async fn shoal_terminal_hand_back(
    terminals: tauri::State<'_, Terminals>,
    id: String,
) -> Result<TerminalInfo, String> {
    terminals.control(&id, Control::Watching)
}

/// Sets a running terminal's time budget, in minutes from its start, or clears it (`null`). When it runs out the
/// client is ended as "End" would, with `endedBy: budget`.
#[tauri::command]
pub async fn shoal_terminal_budget(
    terminals: tauri::State<'_, Terminals>,
    id: String,
    minutes: Option<u64>,
) -> Result<TerminalInfo, String> {
    terminals.budget(&id, minutes)
}

/// Where a terminal's recording is (an asciicast file), if it has one.
#[tauri::command]
pub async fn shoal_terminal_recording(
    terminals: tauri::State<'_, Terminals>,
    id: String,
) -> Result<Option<String>, String> {
    Ok(terminals
        .recording(&id)
        .map(|file| file.to_string_lossy().into_owned()))
}

/// The page says which session the person looks at: its page open in a focused window, or none (`null`).
#[tauri::command]
pub async fn shoal_terminal_front(app: AppHandle, id: Option<String>) -> Result<(), String> {
    *FRONT.lock().unwrap_or_else(|e| e.into_inner()) = id;
    say_front(&app);
    Ok(())
}

/// Allows or denies, this once, what a session asks leave for (`TerminalInfo.asking`, by its id).
#[tauri::command]
pub async fn shoal_terminal_answer(
    app: AppHandle,
    id: String,
    question: String,
    allow: bool,
) -> Result<(), String> {
    answer(&app, &id, &question, allow)
}

/// Ends a running client, as closing a terminal window does (it stays listed, to resume); forgets an ended one.
#[tauri::command]
pub async fn shoal_terminal_close(
    app: AppHandle,
    terminals: tauri::State<'_, Terminals>,
    id: String,
) -> Result<(), String> {
    terminals.close(&id)?;
    terminals_changed(&app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(app: &str, title: &str, cwd: Option<&str>, name: Option<&str>) -> TerminalInfo {
        TerminalInfo {
            app: app.into(),
            title: title.into(),
            cwd: cwd.map(Into::into),
            name: name.map(Into::into),
            ..TerminalInfo::default()
        }
    }

    #[test]
    fn a_waiting_session_is_told_by_its_client_and_named_as_the_sidebar_names_it() {
        let named = session(
            "claude",
            "bo-claude",
            Some("/Users/me/Shoal/bo-claude"),
            Some("  Fix the tests "),
        );
        assert_eq!(
            waiting_words(&named, false),
            (
                "Claude Code is waiting for you".to_string(),
                "Fix the tests".to_string()
            )
        );
        // without a title of the client's own: where it was started from
        let plain = session("codex", "DeepSeek", Some("/Users/me/work/site"), Some(" "));
        assert_eq!(
            waiting_words(&plain, true),
            ("Codex 在等你".to_string(), "DeepSeek · site".to_string())
        );
        let bare = session("agy", "agy", None, None);
        assert_eq!(
            waiting_words(&bare, false),
            ("agy is waiting for you".to_string(), "agy".to_string())
        );
        // a question held for an answer is said with it, on one line
        let asking = TerminalInfo {
            asking: Some(Asking {
                id: "q1".into(),
                tool: "Bash".into(),
                what: "npm test &&\n  npm run lint".into(),
            }),
            ..named
        };
        assert_eq!(
            waiting_words(&asking, false).1,
            "Fix the tests · Bash: npm test && npm run lint"
        );
    }

    #[test]
    fn a_question_s_notification_offers_allow_and_deny_in_the_person_s_language() {
        let titles = |zh: bool| -> Vec<(String, String)> {
            ask_actions(zh)
                .actions()
                .iter()
                .map(|a| (a.id().to_string(), a.title().to_string()))
                .collect()
        };
        let mut en = titles(false);
        let mut zh = titles(true);
        // where two actions fold into one button, a click on the button itself is the first: never Allow
        if cfg!(target_os = "macos") {
            assert_eq!(en[0].0, "deny");
        }
        en.sort();
        zh.sort();
        assert_eq!(
            en,
            [
                ("allow".to_string(), "Allow".to_string()),
                ("deny".to_string(), "Deny".to_string())
            ]
        );
        assert_eq!(
            zh,
            [
                ("allow".to_string(), "允许".to_string()),
                ("deny".to_string(), "拒绝".to_string())
            ]
        );
        assert_eq!(ask_actions(false).id(), ASK_ACTIONS);
    }

    #[test]
    fn only_running_sessions_that_wait_are_counted() {
        let at = |activity, ended_at| TerminalInfo {
            activity,
            ended_at,
            ..TerminalInfo::default()
        };
        let list = [
            at(Some(Activity::Waiting), None),
            at(Some(Activity::Working), None),
            at(Some(Activity::Waiting), Some(1)),
            at(None, None),
            at(Some(Activity::Waiting), None),
        ];
        assert_eq!(waiting_of(&list), 2);
        assert_eq!(waiting_of(&[]), 0);
    }
}
