//! What in the person's team spaces is for them, while the app runs: every 30 seconds the app asks the site (as the
//! person, `GET /api/desktop/attention`) what came since it last asked: a message that mentions them, a person's to
//! everyone, an answer to theirs. Each is kept as unread until the person opens its room in the Team tab, the tray's
//! icon carries its dot while any is, and with the person's switch on (`team_prefs::notify`), a system notification
//! says it when the window is not in front. Where the app last asked from is kept in its data folder, per site; the
//! first ask starts from then, so nothing old is announced.

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use shoal_link::commands as shoal;

/// The page hears it when new items came (`useTeamAttention`), with the newest
pub const ATTENTION: &str = "team-attention";
const EVERY: Duration = Duration::from_secs(30);
/// Unread items kept, newest last
const KEPT: usize = 50;
/// Notifications for one round at most; more come as one that says how many
const SAID: usize = 3;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Item {
    pub id: u64,
    pub space: String,
    pub group: u64,
    pub room: String,
    pub by: String,
    pub text: String,
    /// `mention`, `everyone` or `reply`
    pub why: String,
}

static UNREAD: Mutex<Vec<Item>> = Mutex::new(Vec::new());

fn lock() -> std::sync::MutexGuard<'static, Vec<Item>> {
    UNREAD.lock().unwrap_or_else(|e| e.into_inner())
}

/// The unread items, oldest first.
pub fn unread() -> Vec<Item> {
    lock().clone()
}

#[derive(Default, Serialize, Deserialize)]
struct Cursor {
    site: String,
    after: u64,
}

fn cursor_path() -> PathBuf {
    shoal_base::config::get_app_config_dir().join("team-attention.json")
}

fn read_cursor(site: &str) -> Option<u64> {
    let text = std::fs::read_to_string(cursor_path()).ok()?;
    let cursor: Cursor = serde_json::from_str(&text).ok()?;
    (cursor.site == site).then_some(cursor.after)
}

fn write_cursor(site: &str, after: u64) {
    if let Ok(text) = serde_json::to_vec(&Cursor { site: site.to_string(), after }) {
        let _ = shoal_core::atomic_write(&cursor_path(), &text);
    }
}

/// Adds what came, once each; the oldest go beyond `KEPT`. True when any was new.
fn keep(list: &mut Vec<Item>, came: Vec<Item>) -> bool {
    let before = list.len();
    for item in came {
        if !list.iter().any(|x| x.id == item.id) {
            list.push(item);
        }
    }
    let over = list.len().saturating_sub(KEPT);
    list.drain(..over);
    list.len() != before || over > 0
}

/// The items of one room are read: the person opened it.
pub fn seen(app: &AppHandle, space: &str, group: u64) {
    let changed = {
        let mut list = lock();
        let before = list.len();
        list.retain(|x| !(x.space == space && x.group == group));
        list.len() != before
    };
    if changed {
        told(app);
    }
}

/// All of them are read, or the person signed out.
pub fn clear(app: &AppHandle) {
    let had = !lock().is_empty();
    lock().clear();
    if had {
        told(app);
    }
}

/// The tray and the page take the new list.
fn told(app: &AppHandle) {
    crate::tray::set_team_unread(app, lock().len());
    let _ = app.emit(ATTENTION, unread());
}

/// A notification's words: who, where, and why it is the person's, in the app's language.
fn words(item: &Item, zh: bool) -> (String, String) {
    let title = match (item.why.as_str(), zh) {
        ("reply", true) => format!("{} 在 #{} 回复了你", item.by, item.room),
        ("everyone", true) => format!("{} 在 #{} @了所有人", item.by, item.room),
        (_, true) => format!("{} 在 #{} @了你", item.by, item.room),
        ("reply", false) => format!("{} answered you in #{}", item.by, item.room),
        ("everyone", false) => format!("{} wrote to everyone in #{}", item.by, item.room),
        (_, false) => format!("{} mentioned you in #{}", item.by, item.room),
    };
    (title, item.text.clone())
}

fn notify(app: &AppHandle, came: &[Item]) {
    use tauri_plugin_notification::NotificationExt;
    let in_front = app
        .get_webview_window("main")
        .and_then(|w| w.is_focused().ok())
        .unwrap_or(false);
    let on = shoal::shoal_team_prefs().notify;
    log::debug!("team: {} new for the person (window in front: {in_front}, notifications on: {on})", came.len());
    if in_front || !on {
        return;
    }
    let zh = shoal_base::settings::in_chinese();
    let mut said: Vec<(String, String)> = came.iter().take(SAID).map(|i| words(i, zh)).collect();
    if came.len() > SAID {
        let more = came.len() - SAID;
        said.push(if zh {
            ("Shoal 团队".into(), format!("还有 {more} 条消息找你"))
        } else {
            ("Shoal team".into(), format!("{more} more messages for you"))
        });
    }
    for (title, body) in said {
        if let Err(e) = app.notification().builder().title(title).body(body).show() {
            log::warn!("a team notification could not be shown: {e}");
        }
    }
}

/// One ask: what came since the last, kept, announced. While the app is not signed in as the person there is
/// nothing to ask, and nothing stays unread.
async fn round(app: &AppHandle) {
    let Some((site, _)) = shoal::shoal_person_session() else {
        clear(app);
        return;
    };
    let after = read_cursor(&site);
    let answer = match shoal::shoal_team_attention(after).await {
        Ok(Some(answer)) => answer,
        Ok(None) => return,
        Err(e) => {
            log::debug!("the team's attention could not be asked: {e}");
            return;
        }
    };
    let latest = answer.get("latest").and_then(|v| v.as_u64()).unwrap_or(0);
    let came: Vec<Item> = answer
        .get("items")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    let to = came.iter().map(|i| i.id).chain([latest, after.unwrap_or(0)]).max().unwrap_or(0);
    write_cursor(&site, to);
    if came.is_empty() || !keep(&mut lock(), came.clone()) {
        return;
    }
    told(app);
    notify(app, &came);
}

/// Asks every 30 seconds for as long as the app runs.
pub fn start(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(EVERY);
        loop {
            interval.tick().await;
            round(&app).await;
        }
    });
}

/// `shoal_team_attention`: the unread items, oldest first.
#[tauri::command]
pub fn shoal_team_attention() -> Vec<Item> {
    unread()
}

/// `shoal_team_attention_seen`: the person opened a room (`group`) of `space`; with neither, they read them all.
#[tauri::command]
pub fn shoal_team_attention_seen(app: AppHandle, space: Option<String>, group: Option<u64>) {
    match (space, group) {
        (Some(space), Some(group)) => seen(&app, &space, group),
        _ => clear(&app),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(id: u64, group: u64) -> Item {
        Item { id, space: "lab".into(), group, room: "Ops".into(), by: "bo".into(), text: "@ada look".into(), why: "mention".into() }
    }

    #[test]
    fn an_item_is_kept_once_and_the_oldest_go_past_fifty() {
        let mut list = vec![item(1, 4)];
        assert!(!keep(&mut list, vec![item(1, 4)]));
        assert!(keep(&mut list, vec![item(2, 4), item(3, 5)]));
        assert_eq!(list.iter().map(|i| i.id).collect::<Vec<_>>(), [1, 2, 3]);
        keep(&mut list, (10..70).map(|n| item(n, 4)).collect());
        assert_eq!(list.len(), KEPT);
        assert_eq!(list.first().map(|i| i.id), Some(20));
    }

    #[test]
    fn a_notification_says_who_where_and_why() {
        assert_eq!(words(&item(1, 4), true).0, "bo 在 #Ops @了你");
        assert_eq!(words(&Item { why: "reply".into(), ..item(1, 4) }, false).0, "bo answered you in #Ops");
        assert_eq!(words(&Item { why: "everyone".into(), ..item(1, 4) }, false), ("bo wrote to everyone in #Ops".into(), "@ada look".into()));
    }
}
