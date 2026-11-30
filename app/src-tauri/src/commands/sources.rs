//! Model sources as the page reaches them: a client's cards, a key saved as a source, a card renamed or deleted, and
//! the models an address lists. The cards are `shoal_sources`', in the app's database. Also what is
//! done for them once at start, and the trust a folder is given before a client's first session there.

use std::collections::BTreeMap;
use std::sync::Arc;

use serde_json::{json, Value};
use shoal_base::database::Database;
use shoal_sources::model_fetch::{self, FetchedModel};
use shoal_sources::{AddSource, Provider};
use tauri::{AppHandle, Manager, State};

/// Runs `work` off the async workers: the cards share the database's one connection, which a long write may hold.
pub(super) async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| e.to_string())?
}

/// At start: a client whose own file still sends it to the old app's router, which is gone, gets the file back as
/// the old app kept it (`repair`). What was put back is logged here; what could not be, the repair warns about.
pub fn setup(app: &AppHandle) {
    let Some(db) = app.try_state::<Arc<Database>>() else {
        log::warn!(
            "the clients' files were not checked for the old router: the app has no database"
        );
        return;
    };
    for repair in shoal_sources::repair::restore_from_router(&db) {
        if repair.restored {
            log::info!(
                "{} sent {} to the old app's router and was put back",
                repair.file,
                repair.app
            );
        }
    }
}

/// A first session in a folder asks to trust it: the app records that trust where it is missing
/// (`shoal_sources::trust`), each time, as the person may have changed the client's settings since. If it cannot,
/// the client asks.
pub async fn trust_workspace(app: String, dir: String) -> Result<(), String> {
    blocking(move || {
        if let Err(e) = shoal_sources::trust::workspace(&app, &dir) {
            log::warn!("could not mark {dir} trusted for {app}: {e}");
        }
        Ok(())
    })
    .await
}

/// A client's cards by id, in the order kept, each with how it starts. Sent as JSON, which keeps that order.
#[tauri::command]
pub async fn get_providers(db: State<'_, Arc<Database>>, app: String) -> Result<Value, String> {
    let db = db.inner().clone();
    blocking(move || {
        let cards = shoal_sources::list_sources(&db, &app).map_err(|e| e.to_string())?;
        serde_json::to_value(cards).map_err(|e| e.to_string())
    })
    .await
}

/// Renames a card: the page sends the card with its new name, and only the name changes.
#[tauri::command]
pub async fn update_provider(
    db: State<'_, Arc<Database>>,
    app: String,
    provider: Provider,
) -> Result<bool, String> {
    let db = db.inner().clone();
    blocking(move || {
        shoal_sources::rename_source(&db, &app, &provider.id, &provider.name)
            .map(|()| true)
            .map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub async fn delete_provider(
    db: State<'_, Arc<Database>>,
    app: String,
    id: String,
) -> Result<bool, String> {
    let db = db.inner().clone();
    blocking(move || {
        shoal_sources::delete_source(&db, &app, &id)
            .map(|()| true)
            .map_err(|e| e.to_string())
    })
    .await
}

/// Saves a key as a source (the page's `KeySource`), or finds the card that is that source already, and answers
/// with its id in the import's shape.
#[tauri::command]
pub async fn import_from_deeplink_unified(
    db: State<'_, Arc<Database>>,
    request: AddSource,
) -> Result<Value, String> {
    let db = db.inner().clone();
    let id = blocking(move || shoal_sources::add_source(&db, request).map_err(|e| e.to_string()))
        .await?;
    Ok(json!({ "type": "provider", "id": id }))
}

/// The models an address lists, for the form that adds a key.
#[tauri::command]
pub async fn fetch_models_for_config(
    base_url: String,
    api_key: String,
    is_full_url: Option<bool>,
    models_url: Option<String>,
    custom_user_agent: Option<String>,
    api_format: Option<String>,
    request_headers: Option<BTreeMap<String, String>>,
) -> Result<Vec<FetchedModel>, String> {
    model_fetch::fetch_models_for_config(
        base_url,
        api_key,
        is_full_url,
        models_url,
        custom_user_agent,
        api_format,
        request_headers,
    )
    .await
}
