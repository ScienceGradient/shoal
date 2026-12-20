//! The person signed in through the app, and their team spaces: everything is `shoal_link`'s (person.rs, team.rs);
//! here each is a command of the same name.

use shoal_link::commands as shoal;
use shoal_link::person::{Answer as SignIn, Asked, Person};
use shoal_link::team::{Answer, Ask, Attached};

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
pub async fn shoal_team_request(ask: Ask) -> Result<Answer, String> {
    shoal::shoal_team_request(ask).await
}

#[tauri::command]
pub async fn shoal_team_upload(path: String, fields: Vec<(String, String)>, files: Vec<Attached>) -> Result<Answer, String> {
    shoal::shoal_team_upload(path, fields, files).await
}

#[tauri::command]
pub async fn shoal_team_blob(path: String) -> Result<String, String> {
    shoal::shoal_team_blob(path).await
}

#[tauri::command]
pub fn shoal_team_url(path: String) -> Result<String, String> {
    shoal::shoal_team_url(path)
}
