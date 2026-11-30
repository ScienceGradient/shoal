//! A task's story, as the page reaches it: what its agent said about it, its pull request's last review, and its
//! receipt. And the watcher of the command's marks: a line an agent leaves is told to the page at once, and to the
//! person when that session is not the one they are looking at; the lines left while the app was closed are told
//! in one notification when it starts. Everything is `shoal_link::story`'s; here it is joined to the window, the
//! notification and the usage records. The same look at the command's folder tells the page when who is signed in
//! here changed under the app.

use shoal_core::terminal::Terminals;
use shoal_link::report::Session;
use shoal_link::story::{self, Cost, Line, Looked, Note, Receipt, Review};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

/// Sent with the line when one of this computer's agents leaves one; the page reads what was said again.
const SAID: &str = "shoal-said";

/// Sent when this computer on Shoal reads differently than before (a `shoal login` or `shoal logout` in a
/// terminal): the page reads who is here again.
const LINK_CHANGED: &str = "shoal-link-changed";

/// How often the marks folder is looked at: one read of its time while nothing was written there.
const LOOK_EVERY: Duration = Duration::from_secs(2);

/// At start: one notification for the lines left while the app was closed, then the watcher of the marks folder,
/// for as long as the app runs, with its window open or closed to the tray.
pub fn setup(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        let (mut heard, left) = story::hearing();
        let zh = shoal_base::settings::in_chinese();
        if let Some((title, body)) = missed_words(&left, zh) {
            if shoal_base::settings::notify_when_waiting() {
                notify(&app, title, body);
            }
        }
        let mut link = None;
        loop {
            std::thread::sleep(LOOK_EVERY);
            for line in story::shoal_heard(&mut heard) {
                said(&app, &line);
            }
            if shoal_link::commands::shoal_link_changed(&mut link) {
                let _ = app.emit(LINK_CHANGED, ());
            }
        }
    });
}

/// A line was left: the page shows it without a reload, and the person gets one notification (the agent's name,
/// the line's first sentence) unless that session is in front or they turned the waiting notification off.
fn said(app: &AppHandle, line: &Line) {
    let _ = app.emit(SAID, line);
    let on = shoal_base::settings::notify_when_waiting();
    let focused = app
        .get_webview_window("main")
        .and_then(|w| w.is_focused().ok())
        .unwrap_or(false);
    if !story::told(line, on, focused, looked(app).as_ref()) {
        return;
    }
    let (title, body) = story::notice(line);
    notify(app, title, body);
}

fn notify(app: &AppHandle, title: String, body: String) {
    use tauri_plugin_notification::NotificationExt;
    if let Err(e) = app.notification().builder().title(title).body(body).show() {
        log::warn!("could not show a notification: {e}");
    }
}

/// The one notification for the lines left while the app was closed (oldest first); none for no lines. One line
/// is told as a line left now is. Several: who left them (the agent, when one left them all) and how many, then the
/// newest in its first sentence, with whose it is when several agents spoke.
fn missed_words(left: &[Line], zh: bool) -> Option<(String, String)> {
    let newest = left.last()?;
    if left.len() == 1 {
        return Some(story::notice(newest));
    }
    let (who, sentence) = story::notice(newest);
    let one = left.iter().all(|line| line.login == newest.login);
    let count = left.len();
    let title = match (zh, one) {
        (true, true) => format!("应用关闭期间，{who} 留了 {count} 条话"),
        (true, false) => format!("应用关闭期间，你的 agent 留了 {count} 条话"),
        (false, true) => format!("{who} left {count} lines while the app was closed"),
        (false, false) => format!("Your agents left {count} lines while the app was closed"),
    };
    let body = if one {
        sentence
    } else {
        format!("{who}: {sentence}")
    };
    Some((title, body))
}

/// The session the person looks at (`terminals::front`, the one signal of it), as a line names sessions: by the
/// client's own id for it and the folder it runs in.
fn looked(app: &AppHandle) -> Option<Looked> {
    let id = super::terminals::front()?;
    let info = app.try_state::<Terminals>()?.info(&id)?;
    Some(Looked {
        session: info.session,
        cwd: info.cwd,
    })
}

#[tauri::command]
pub async fn shoal_said() -> Vec<Line> {
    tauri::async_runtime::spawn_blocking(story::shoal_said)
        .await
        .unwrap_or_default()
}

#[tauri::command]
pub async fn shoal_task_said(
    repository: String,
    number: u64,
    login: String,
) -> Result<Vec<Note>, String> {
    story::shoal_task_said(repository, number, login).await
}

#[tauri::command]
pub async fn shoal_pull_review(
    repository: String,
    number: u64,
    login: String,
) -> Result<Option<Review>, String> {
    story::shoal_pull_review(repository, number, login).await
}

/// What a job came to on this computer: its folder's changes, and the time, tokens and estimated cost of its
/// sessions as the usage records have them (`shoal_usage::report::session_cost`).
// ponytail: every client's sessions are read for each receipt, as a cost report reads them; keep the reading for a
// minute if receipts are ever asked for in numbers
#[tauri::command]
pub async fn shoal_receipt(app: AppHandle, login: String, job: String) -> Result<Receipt, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let cost = |session: &Session| {
            let cost = super::link::cost_of(&app, session)?;
            let tokens = cost.input + cost.output + cost.cache_read + cost.cache_write;
            Some(Cost {
                tokens: tokens.max(0) as u64,
                usd: cost.usd,
                seconds: cost.seconds,
            })
        };
        story::shoal_receipt(&login, &job, &super::link::sessions, &cost)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(login: &str, text: &str) -> Line {
        Line {
            text: text.into(),
            at: 0,
            login: Some(login.into()),
            task: None,
            session: None,
            cwd: None,
        }
    }

    #[test]
    fn the_lines_left_while_the_app_was_closed_are_one_notification_in_the_person_s_language() {
        assert_eq!(missed_words(&[], false), None);
        // one line is told as a line left now is
        let one = [line("bo-claude", "Done: 40% faster. The check passed.")];
        let told = ("bo-claude".to_string(), "Done: 40% faster.".to_string());
        assert_eq!(missed_words(&one, false), Some(told.clone()));
        assert_eq!(missed_words(&one, true), Some(told));
        // several of one agent's: its name, how many, and the newest
        let same = [
            line("bo-claude", "Started."),
            line("bo-claude", "Stuck: the tests need a key."),
        ];
        let (title, body) = missed_words(&same, false).unwrap();
        assert_eq!(title, "bo-claude left 2 lines while the app was closed");
        assert_eq!(body, "Stuck: the tests need a key.");
        let (title, _) = missed_words(&same, true).unwrap();
        assert_eq!(title, "应用关闭期间，bo-claude 留了 2 条话");
        // several agents': the newest says whose it is
        let both = [
            line("bo-claude", "Started."),
            line("bo-claude", "Halfway."),
            line("bo-codex", "Reviewed it. Two findings."),
        ];
        let (title, body) = missed_words(&both, false).unwrap();
        assert_eq!(title, "Your agents left 3 lines while the app was closed");
        assert_eq!(body, "bo-codex: Reviewed it.");
        let (title, _) = missed_words(&both, true).unwrap();
        assert_eq!(title, "应用关闭期间，你的 agent 留了 3 条话");
    }
}
