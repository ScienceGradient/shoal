//! The Usage page: tokens and cost by day, source and model, the request log, model prices, and reading the
//! clients' session logs on demand. The crate runs its own database work off the main thread.

use shoal_base::database::Database;
use shoal_base::error::AppError;
use shoal_usage::commands as usage;
use shoal_usage::model_pricing::{ModelPricingInfo, ModelsDevSyncConfig, ModelsDevSyncState};
use shoal_usage::session_usage::SessionSyncResult;
use shoal_usage::usage_stats::{
    DailyStats, LogFilters, ModelStats, PaginatedLogs, ProviderStats, RequestLogDetail,
    UsageSummary, UsageSummaryByApp,
};
use std::sync::Arc;
use tauri::State;

#[tauri::command]
pub async fn get_usage_summary(
    db: State<'_, Arc<Database>>,
    start_date: Option<i64>,
    end_date: Option<i64>,
    app_type: Option<String>,
    provider_name: Option<String>,
    model: Option<String>,
) -> Result<UsageSummary, AppError> {
    usage::get_usage_summary(&db, start_date, end_date, app_type, provider_name, model).await
}

#[tauri::command]
pub async fn get_session_usage_summary(
    db: State<'_, Arc<Database>>,
    app_type: String,
    session_id: String,
) -> Result<UsageSummary, AppError> {
    usage::get_session_usage_summary(&db, app_type, session_id).await
}

#[tauri::command]
pub async fn get_usage_summary_by_app(
    db: State<'_, Arc<Database>>,
    start_date: Option<i64>,
    end_date: Option<i64>,
    provider_name: Option<String>,
    model: Option<String>,
) -> Result<Vec<UsageSummaryByApp>, AppError> {
    usage::get_usage_summary_by_app(&db, start_date, end_date, provider_name, model).await
}

#[tauri::command]
pub async fn get_usage_trends(
    db: State<'_, Arc<Database>>,
    start_date: Option<i64>,
    end_date: Option<i64>,
    app_type: Option<String>,
    provider_name: Option<String>,
    model: Option<String>,
) -> Result<Vec<DailyStats>, AppError> {
    usage::get_usage_trends(&db, start_date, end_date, app_type, provider_name, model).await
}

#[tauri::command]
pub async fn get_usage_first_date(
    db: State<'_, Arc<Database>>,
    app_type: Option<String>,
    provider_name: Option<String>,
    model: Option<String>,
) -> Result<Option<String>, AppError> {
    usage::get_usage_first_date(&db, app_type, provider_name, model).await
}

#[tauri::command]
pub async fn get_provider_stats(
    db: State<'_, Arc<Database>>,
    start_date: Option<i64>,
    end_date: Option<i64>,
    app_type: Option<String>,
    provider_name: Option<String>,
    model: Option<String>,
) -> Result<Vec<ProviderStats>, AppError> {
    usage::get_provider_stats(&db, start_date, end_date, app_type, provider_name, model).await
}

#[tauri::command]
pub async fn get_model_stats(
    db: State<'_, Arc<Database>>,
    start_date: Option<i64>,
    end_date: Option<i64>,
    app_type: Option<String>,
    provider_name: Option<String>,
    model: Option<String>,
) -> Result<Vec<ModelStats>, AppError> {
    usage::get_model_stats(&db, start_date, end_date, app_type, provider_name, model).await
}

#[tauri::command]
pub async fn get_request_logs(
    db: State<'_, Arc<Database>>,
    filters: LogFilters,
    page: u32,
    page_size: u32,
) -> Result<PaginatedLogs, AppError> {
    usage::get_request_logs(&db, filters, page, page_size).await
}

#[tauri::command]
pub async fn get_request_detail(
    db: State<'_, Arc<Database>>,
    request_id: String,
) -> Result<Option<RequestLogDetail>, AppError> {
    usage::get_request_detail(&db, request_id).await
}

#[tauri::command]
pub async fn get_model_pricing(
    db: State<'_, Arc<Database>>,
) -> Result<Vec<ModelPricingInfo>, AppError> {
    usage::get_model_pricing(&db).await
}

#[tauri::command]
pub async fn update_model_pricing(
    db: State<'_, Arc<Database>>,
    model_id: String,
    display_name: String,
    input_cost: String,
    output_cost: String,
    cache_read_cost: String,
    cache_creation_cost: String,
) -> Result<(), AppError> {
    usage::update_model_pricing(
        &db,
        model_id,
        display_name,
        input_cost,
        output_cost,
        cache_read_cost,
        cache_creation_cost,
    )
    .await
}

#[tauri::command]
pub async fn update_model_pricing_batch(
    db: State<'_, Arc<Database>>,
    entries: Vec<ModelPricingInfo>,
) -> Result<usize, AppError> {
    usage::update_model_pricing_batch(&db, entries).await
}

#[tauri::command]
pub async fn delete_model_pricing(
    db: State<'_, Arc<Database>>,
    model_id: String,
) -> Result<(), AppError> {
    usage::delete_model_pricing(&db, model_id).await
}

#[tauri::command]
pub async fn get_models_dev_sync_config(
    db: State<'_, Arc<Database>>,
) -> Result<ModelsDevSyncState, AppError> {
    usage::get_models_dev_sync_config(&db).await
}

#[tauri::command]
pub async fn save_models_dev_sync_config(
    db: State<'_, Arc<Database>>,
    config: ModelsDevSyncConfig,
) -> Result<(), AppError> {
    usage::save_models_dev_sync_config(&db, config).await
}

#[tauri::command]
pub async fn record_models_dev_sync_result(
    db: State<'_, Arc<Database>>,
    synced_at: Option<i64>,
    error: Option<String>,
) -> Result<(), AppError> {
    usage::record_models_dev_sync_result(&db, synced_at, error).await
}

#[tauri::command]
pub async fn sync_session_usage(
    db: State<'_, Arc<Database>>,
) -> Result<SessionSyncResult, AppError> {
    usage::sync_session_usage(&db).await
}

#[tauri::command]
pub async fn rebuild_codex_usage(
    db: State<'_, Arc<Database>>,
) -> Result<SessionSyncResult, AppError> {
    usage::rebuild_codex_usage(&db).await
}

#[tauri::command]
pub fn get_session_usage_last_sync() -> Option<i64> {
    usage::get_session_usage_last_sync()
}
