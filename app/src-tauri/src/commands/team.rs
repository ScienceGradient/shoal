//! The person signed in through the app, and this computer's part in their team spaces: everything is `shoal_link`'s
//! (person.rs, deliver.rs); here each is a command of the same name. The spaces' pages themselves are team_view.rs.

use shoal_link::commands as shoal;
use shoal_link::person::{Answer as SignIn, Asked, Person};

#[tauri::command]
pub async fn shoal_person() -> Result<Person, String> {
    tauri::async_runtime::spawn_blocking(shoal::shoal_person).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn shoal_person_sign_in(app: tauri::AppHandle) -> Result<Asked, String> {
    let name = format!("Shoal Workbench {}", app.package_info().version);
    shoal::shoal_person_sign_in(name).await
}

#[tauri::command]
pub async fn shoal_person_sign_in_poll() -> Result<SignIn, String> {
    shoal::shoal_person_sign_in_poll().await
}

#[tauri::command]
pub async fn shoal_person_sign_out() -> Result<(), String> {
    shoal::shoal_person_sign_out().await;
    Ok(())
}

#[tauri::command]
pub async fn shoal_person_me() -> Result<Option<serde_json::Value>, String> {
    shoal::shoal_person_me().await
}

#[tauri::command]
pub async fn shoal_standby(space: String, action: String, client: String, trust: Option<String>) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || shoal::shoal_standby(space, action, client, trust))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn shoal_team_delivery() -> bool {
    shoal::shoal_team_delivery()
}

#[tauri::command]
pub fn shoal_set_team_delivery(on: bool) -> Result<bool, String> {
    shoal::shoal_set_team_delivery(on)
}

/// While the person lets it, the app says every second which client sessions its terminals run, and types the
/// prompts the listener left for them into their terminal (`shoal_link::deliver`).
pub fn setup(app: &tauri::AppHandle) {
    use shoal_core::terminal::Terminals;
    use shoal_link::deliver::{self, Handoff, Running};
    use std::time::Duration;
    use tauri::Manager;

    let app = app.clone();
    std::thread::spawn(move || {
        let home = shoal_base::config::get_home_dir();
        let data = shoal_base::config::get_app_config_dir();
        let handoff = Handoff::under(&home);
        let mut was_on = false;
        loop {
            std::thread::sleep(Duration::from_secs(1));
            if !deliver::is_on(&data) {
                if was_on {
                    handoff.withdraw();
                }
                was_on = false;
                continue;
            }
            was_on = true;
            let Some(terminals) = app.try_state::<Terminals>() else { continue };
            let running: Vec<Running> = terminals
                .list()
                .into_iter()
                .filter(|i| i.ended_at.is_none())
                .filter_map(|i| Some(Running { session: i.session?, terminal: i.id, app: i.app }))
                .collect();
            if let Err(e) = handoff.publish(&running) {
                log::warn!("could not say which sessions the app runs: {e}");
                continue;
            }
            for prompt in handoff.pending() {
                let Some(at) = running.iter().find(|r| r.session == prompt.session) else {
                    let _ = handoff.answer(&prompt.id, false, Some("The session is not in a terminal of the app."));
                    continue;
                };
                let (paste, enter) = deliver::keystrokes(&prompt.text);
                let typed = terminals.write(&at.terminal, &paste).and_then(|_| {
                    std::thread::sleep(Duration::from_millis(300));
                    terminals.write(&at.terminal, &enter)
                });
                if let Err(e) = &typed {
                    log::warn!("could not type a team prompt into terminal {}: {e}", at.terminal);
                }
                let _ = handoff.answer(&prompt.id, typed.is_ok(), typed.as_ref().err().map(String::as_str));
            }
        }
    });
}
