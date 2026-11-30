//! What the Usage page asks for, each under the name the page calls.

use crate::model_pricing::{ModelPricingInfo, ModelsDevSyncConfig, ModelsDevSyncState};
use crate::session_usage::SessionSyncResult;
use crate::usage_stats::*;
use shoal_base::database::{lock_conn, Database};
use shoal_base::error::AppError;
use std::sync::Arc;

/// Database work runs on the blocking pool: a scan over the request log would freeze the window, and so would a
/// small query that waits for the lock a session sync holds.
async fn run_db_query<T, F>(db: &Arc<Database>, query: F) -> Result<T, AppError>
where
    T: Send + 'static,
    F: FnOnce(&Database) -> Result<T, AppError> + Send + 'static,
{
    let db = db.clone();
    tokio::task::spawn_blocking(move || query(&db))
        .await
        .map_err(|error| AppError::Message(format!("用量查询任务失败: {error}")))?
}

pub async fn get_usage_summary(
    db: &Arc<Database>,
    start_date: Option<i64>,
    end_date: Option<i64>,
    app_type: Option<String>,
    provider_name: Option<String>,
    model: Option<String>,
) -> Result<UsageSummary, AppError> {
    run_db_query(db, move |db| {
        db.get_usage_summary(
            start_date,
            end_date,
            app_type.as_deref(),
            provider_name.as_deref(),
            model.as_deref(),
        )
    })
    .await
}

/// One session's usage, for the head of the session reading page.
pub async fn get_session_usage_summary(
    db: &Arc<Database>,
    app_type: String,
    session_id: String,
) -> Result<UsageSummary, AppError> {
    run_db_query(db, move |db| {
        db.get_session_usage_summary(&app_type, &session_id)
    })
    .await
}

pub async fn get_usage_summary_by_app(
    db: &Arc<Database>,
    start_date: Option<i64>,
    end_date: Option<i64>,
    provider_name: Option<String>,
    model: Option<String>,
) -> Result<Vec<UsageSummaryByApp>, AppError> {
    run_db_query(db, move |db| {
        db.get_usage_summary_by_app(
            start_date,
            end_date,
            provider_name.as_deref(),
            model.as_deref(),
        )
    })
    .await
}

pub async fn get_usage_trends(
    db: &Arc<Database>,
    start_date: Option<i64>,
    end_date: Option<i64>,
    app_type: Option<String>,
    provider_name: Option<String>,
    model: Option<String>,
) -> Result<Vec<DailyStats>, AppError> {
    run_db_query(db, move |db| {
        db.get_daily_trends(
            start_date,
            end_date,
            app_type.as_deref(),
            provider_name.as_deref(),
            model.as_deref(),
        )
    })
    .await
}

/// The earliest local date (`YYYY-MM-DD`) with usage, or null when there is none.
pub async fn get_usage_first_date(
    db: &Arc<Database>,
    app_type: Option<String>,
    provider_name: Option<String>,
    model: Option<String>,
) -> Result<Option<String>, AppError> {
    run_db_query(db, move |db| {
        db.get_first_usage_date(
            app_type.as_deref(),
            provider_name.as_deref(),
            model.as_deref(),
        )
    })
    .await
}

pub async fn get_provider_stats(
    db: &Arc<Database>,
    start_date: Option<i64>,
    end_date: Option<i64>,
    app_type: Option<String>,
    provider_name: Option<String>,
    model: Option<String>,
) -> Result<Vec<ProviderStats>, AppError> {
    run_db_query(db, move |db| {
        db.get_provider_stats(
            start_date,
            end_date,
            app_type.as_deref(),
            provider_name.as_deref(),
            model.as_deref(),
        )
    })
    .await
}

pub async fn get_model_stats(
    db: &Arc<Database>,
    start_date: Option<i64>,
    end_date: Option<i64>,
    app_type: Option<String>,
    provider_name: Option<String>,
    model: Option<String>,
) -> Result<Vec<ModelStats>, AppError> {
    run_db_query(db, move |db| {
        db.get_model_stats(
            start_date,
            end_date,
            app_type.as_deref(),
            provider_name.as_deref(),
            model.as_deref(),
        )
    })
    .await
}

pub async fn get_request_logs(
    db: &Arc<Database>,
    filters: LogFilters,
    page: u32,
    page_size: u32,
) -> Result<PaginatedLogs, AppError> {
    run_db_query(db, move |db| db.get_request_logs(&filters, page, page_size)).await
}

pub async fn get_request_detail(
    db: &Arc<Database>,
    request_id: String,
) -> Result<Option<RequestLogDetail>, AppError> {
    run_db_query(db, move |db| db.get_request_detail(&request_id)).await
}

pub async fn get_model_pricing(db: &Arc<Database>) -> Result<Vec<ModelPricingInfo>, AppError> {
    run_db_query(db, get_model_pricing_blocking).await
}

fn get_model_pricing_blocking(db: &Database) -> Result<Vec<ModelPricingInfo>, AppError> {
    log::info!("Reading the model price list");
    db.ensure_model_pricing_seeded()?;
    crate::model_pricing::sync_local_model_pricing(db)?;

    let conn = lock_conn!(db.conn);

    let table_exists: bool = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='model_pricing'",
            [],
            |row| row.get::<_, i64>(0).map(|count| count > 0),
        )
        .unwrap_or(false);

    if !table_exists {
        log::error!("The model_pricing table is missing; restarting the app may run the migration that adds it");
        return Ok(Vec::new());
    }

    let mut stmt = conn.prepare(
        "SELECT model_id, display_name, input_cost_per_million, output_cost_per_million,
                cache_read_cost_per_million, cache_creation_cost_per_million
         FROM model_pricing
         ORDER BY display_name",
    )?;

    let rows = stmt.query_map([], |row| {
        Ok(ModelPricingInfo {
            model_id: row.get(0)?,
            display_name: row.get(1)?,
            input_cost_per_million: row.get(2)?,
            output_cost_per_million: row.get(3)?,
            cache_read_cost_per_million: row.get(4)?,
            cache_creation_cost_per_million: row.get(5)?,
        })
    })?;

    let mut pricing = Vec::new();
    for row in rows {
        pricing.push(row?);
    }

    log::info!("Read {} model prices", pricing.len());
    Ok(pricing)
}

pub async fn update_model_pricing(
    db: &Arc<Database>,
    model_id: String,
    display_name: String,
    input_cost: String,
    output_cost: String,
    cache_read_cost: String,
    cache_creation_cost: String,
) -> Result<(), AppError> {
    run_db_query(db, move |db| {
        crate::model_pricing::update_model_pricing(
            db,
            ModelPricingInfo {
                model_id,
                display_name,
                input_cost_per_million: input_cost,
                output_cost_per_million: output_cost,
                cache_read_cost_per_million: cache_read_cost,
                cache_creation_cost_per_million: cache_creation_cost,
            },
        )?;
        Ok(())
    })
    .await
}

/// Many prices at once: the models.dev sync on the page fills in past costs once, not once per model.
pub async fn update_model_pricing_batch(
    db: &Arc<Database>,
    entries: Vec<ModelPricingInfo>,
) -> Result<usize, AppError> {
    run_db_query(db, move |db| {
        crate::model_pricing::update_model_pricing_batch(db, entries)
    })
    .await
}

pub async fn get_models_dev_sync_config(
    db: &Arc<Database>,
) -> Result<ModelsDevSyncState, AppError> {
    run_db_query(db, crate::model_pricing::get_models_dev_sync_state).await
}

pub async fn save_models_dev_sync_config(
    db: &Arc<Database>,
    config: ModelsDevSyncConfig,
) -> Result<(), AppError> {
    run_db_query(db, move |db| {
        crate::model_pricing::save_models_dev_sync_config(db, config)
    })
    .await
}

pub async fn record_models_dev_sync_result(
    db: &Arc<Database>,
    synced_at: Option<i64>,
    error: Option<String>,
) -> Result<(), AppError> {
    run_db_query(db, move |db| {
        crate::model_pricing::record_models_dev_sync_result(db, synced_at, error)
    })
    .await
}

pub async fn delete_model_pricing(db: &Arc<Database>, model_id: String) -> Result<(), AppError> {
    run_db_query(db, move |db| {
        crate::model_pricing::delete_model_pricing(db, &model_id)?;
        log::info!("Deleted the price of model {model_id}");
        Ok(())
    })
    .await
}

/// "Sync now": reads every client's session logs once.
pub async fn sync_session_usage(db: &Arc<Database>) -> Result<SessionSyncResult, AppError> {
    let db = db.clone();
    let _guard = crate::session_usage::session_sync_mutex().lock().await;
    tokio::task::spawn_blocking(move || crate::session_usage::sync_all_unlocked(&db))
        .await
        .map_err(|error| AppError::Message(format!("会话用量同步任务失败: {error}")))
}

/// When the last scan of the session logs finished (the timed one or "Sync now"), in milliseconds; null when
/// none has finished since the app started.
pub fn get_session_usage_last_sync() -> Option<i64> {
    crate::session_usage::last_sync_completed_at()
}

/// Once the reset has gone through, the page must reload whether or not the re-import brought rows or failed.
/// Call this only after a reset that succeeded, so that nothing is announced that did not happen.
fn finish_codex_rebuild(
    result: Result<SessionSyncResult, AppError>,
) -> Result<SessionSyncResult, AppError> {
    crate::usage_events::notify_log_recorded();
    result
}

/// Backs the database up, then rebuilds only the usage imported from Codex sessions. The lock is held across
/// backup, reset and import, so the timed sync cannot write rows between the clearing and the re-import.
pub async fn rebuild_codex_usage(db: &Arc<Database>) -> Result<SessionSyncResult, AppError> {
    let db = db.clone();
    let _guard = crate::session_usage::session_sync_mutex().lock().await;
    tokio::task::spawn_blocking(move || {
        db.backup_database_file()?;
        crate::session_usage_codex::reset_codex_usage(&db)?;
        let result = crate::session_usage_codex::sync_codex_usage(&db);
        finish_codex_rebuild(result)
    })
    .await
    .map_err(|error| AppError::Message(format!("Codex 用量重建任务失败: {error}")))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codex_rebuild_notifies_when_reimport_is_empty() {
        crate::usage_events::take_test_notify_count();

        let result = finish_codex_rebuild(Ok(SessionSyncResult::default()))
            .expect("an empty re-import succeeds");

        assert_eq!(result.imported, 0);
        assert_eq!(crate::usage_events::take_test_notify_count(), 1);
    }

    #[test]
    fn codex_rebuild_notifies_when_reimport_fails_after_reset() {
        crate::usage_events::take_test_notify_count();

        let result = finish_codex_rebuild(Err(AppError::Message(
            "synthetic reimport failure".to_string(),
        )));

        assert!(result.is_err());
        assert_eq!(crate::usage_events::take_test_notify_count(), 1);
    }
}
