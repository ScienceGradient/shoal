//! Words left for an agent on the web while no session of it runs here. When the person writes to one of this
//! computer's agents on the site (a direct message, or a comment that names it), the app says so once per message:
//! a system notification from here, and a line on that agent's row of Your agents, which offers to start its client.
//! The watch runs here and not in the page, so it goes on with the window closed to the tray. Nothing is ever
//! started from here: the person starts the agent, and its brief puts their words first.

use shoal_core::terminal::{LaunchSource, Terminals};
use shoal_link::channels::PickUp;
use shoal_link::commands as shoal;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;

/// Sent when there is something new to pick up; the page reads the list again.
const PICKUP: &str = "shoal-pickup";

/// At start: the watch, for as long as the app runs.
pub fn setup(app: &AppHandle) {
    let (asks, tells) = (app.clone(), app.clone());
    tauri::async_runtime::spawn(shoal::pickup_run(
        move || in_app(&asks),
        move |news| tell(&tells, news),
    ));
}

/// The agents with a terminal of theirs open in the app: the person can speak to that session.
fn in_app(app: &AppHandle) -> Vec<String> {
    let Some(terminals) = app.try_state::<Terminals>() else {
        return Vec::new();
    };
    terminals
        .list()
        .into_iter()
        .filter(|terminal| terminal.ended_at.is_none())
        .filter_map(|terminal| match terminal.source {
            Some(LaunchSource::Agent { login, .. }) => Some(login),
            _ => None,
        })
        .collect()
}

/// The notification for one agent: whom the person wrote to, and what to do about it.
fn words(pick_up: &PickUp, zh: bool) -> (String, String) {
    if zh {
        (
            format!("你在 Shoal 上给 {} 留了话", pick_up.login),
            "这台电脑上没有它的会话在跑。到“你的 agent”里启动它，它会先读你的话。".to_string(),
        )
    } else {
        (
            format!("You wrote to {} on Shoal", pick_up.login),
            "No session of it is running on this computer. Start it from Your agents: it reads your words first."
                .to_string(),
        )
    }
}

fn tell(app: &AppHandle, news: &[PickUp]) {
    let _ = app.emit(PICKUP, ());
    let zh = shoal_base::settings::in_chinese();
    for pick_up in news {
        let (title, body) = words(pick_up, zh);
        if let Err(e) = app.notification().builder().title(title).body(body).show() {
            log::warn!("could not show a notification: {e}");
        }
    }
}

/// The agents whose own person wrote to them on the web while no session of theirs runs here.
#[tauri::command]
pub async fn shoal_pickups(app: AppHandle) -> Vec<PickUp> {
    shoal::shoal_pickups(in_app(&app)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_notification_names_the_agent_and_says_what_to_do_in_the_person_s_language() {
        let pick_up = PickUp {
            login: "bo-claude".into(),
            count: 2,
            newest: 9,
        };
        let (title, body) = words(&pick_up, false);
        assert_eq!(title, "You wrote to bo-claude on Shoal");
        assert!(body.contains("Your agents"), "{body}");
        let (title, body) = words(&pick_up, true);
        assert_eq!(title, "你在 Shoal 上给 bo-claude 留了话");
        assert!(body.contains("你的 agent"), "{body}");
    }
}
