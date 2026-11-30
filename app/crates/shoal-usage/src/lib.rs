//! Tokens and cost, counted from the clients' own session logs

pub mod calculator;
pub mod commands;
pub mod model_pricing;
pub mod parser;
pub mod report;
pub mod session_usage;
pub mod session_usage_agy;
pub mod session_usage_codex;
pub mod session_usage_dsh;
pub mod session_usage_gemini;
pub mod session_usage_grokbuild;
pub mod session_usage_kimi;
pub mod session_usage_mcode;
pub mod session_usage_omp;
pub mod session_usage_opencode;
pub mod session_usage_pi;
pub mod sql_helpers;
pub mod usage_events;
pub mod usage_rollup;
pub mod usage_stats;

use shoal_base::database::{lock_conn, Database};
use shoal_base::error::AppError;
use std::sync::Arc;
use usage_rollup::UsageRollup;
use usage_stats::UsageStats;

/// What follows `Database::init` for the usage tables, once per start: the person's own prices in
/// `model-pricing.json` are applied, request log rows older than 30 days are rolled up into daily totals, and the
/// pages that frees are given back to the file system. A step that fails only warns.
pub fn after_init(db: &Database) -> Result<(), AppError> {
    if let Err(e) = model_pricing::sync_local_model_pricing(db) {
        log::warn!("Failed to sync local model pricing file: {e}");
    }
    if let Err(e) = db.rollup_and_prune(30) {
        log::warn!("Startup rollup_and_prune failed: {e}");
    }
    let conn = lock_conn!(db.conn);
    if let Err(e) = Database::incremental_vacuum_on_conn(&conn) {
        log::warn!("Startup incremental vacuum failed: {e}");
    }
    Ok(())
}

/// The daily upkeep of the request log, run beside the periodic backup: rows older than 30 days are rolled up
/// into daily totals, and the pages that frees are given back.
pub fn periodic_maintenance(db: &Database) -> Result<(), AppError> {
    match db.rollup_and_prune(30) {
        Ok(deleted) if deleted > 0 => {
            let conn = lock_conn!(db.conn);
            if let Err(e) = Database::incremental_vacuum_on_conn(&conn) {
                log::warn!("Periodic incremental vacuum failed: {e}");
            }
        }
        Ok(_) => {}
        Err(e) => log::warn!("Periodic rollup_and_prune failed: {e}"),
    }
    Ok(())
}

/// One round of reading the clients' session logs. The first round of a start passes `backfill`, which also fills
/// in costs that were missing when their rows were written.
pub async fn run_session_sync(db: Arc<Database>, backfill: bool) {
    // With scanning set to manual the timed rounds are skipped. The first round still runs for its backfill,
    // which only repairs rows already in the database and reads no session file.
    if !backfill && !shoal_base::settings::get_settings().session_auto_sync_enabled {
        return;
    }
    let _guard = session_usage::session_sync_mutex().lock().await;
    let task = tokio::task::spawn_blocking(move || {
        if backfill {
            if let Err(error) = db.backfill_missing_usage_costs() {
                log::warn!("Usage cost startup backfill failed: {error}");
            }
        }
        if !shoal_base::settings::get_settings().session_auto_sync_enabled {
            return session_usage::SessionSyncResult::default();
        }
        session_usage::sync_all_unlocked(&db)
    });
    match task.await {
        Ok(result) if !result.errors.is_empty() => {
            log::warn!(
                "Session usage sync completed with {} error(s)",
                result.errors.len()
            );
        }
        Ok(_) => {}
        Err(error) => log::warn!("Session usage blocking task failed: {error}"),
    }
}

/// Reads the session logs once at start and then every 10 minutes, so that nothing is missed before a client
/// clears its old session files. While the Usage page is open, the page asks for more scans at the interval the
/// person chose. Never returns.
pub async fn run_session_sync_loop(db: Arc<Database>) {
    const SESSION_SYNC_INTERVAL_SECS: u64 = 10 * 60;

    run_session_sync(db.clone(), true).await;

    let mut interval =
        tokio::time::interval(std::time::Duration::from_secs(SESSION_SYNC_INTERVAL_SECS));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    interval.tick().await;
    loop {
        interval.tick().await;
        run_session_sync(db.clone(), false).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[serial_test::serial]
    fn after_init_applies_the_persons_own_prices_then_rolls_up_old_rows() {
        let temp = tempfile::tempdir().expect("tempdir");
        let previous = std::env::var_os("SHOAL_WORKBENCH_TEST_HOME");
        std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", temp.path());

        let db = Database::memory().expect("memory database");
        let path = model_pricing::model_pricing_file_path();
        std::fs::create_dir_all(path.parent().expect("data folder")).expect("create data folder");
        std::fs::write(
            &path,
            r#"{"version":1,"models":[{"modelId":"my-own-model","displayName":"Mine",
                "inputCostPerMillion":"3","outputCostPerMillion":"0",
                "cacheReadCostPerMillion":"0","cacheCreationCostPerMillion":"0"}]}"#,
        )
        .expect("write the price file");
        {
            let conn = db.conn.lock().expect("lock");
            conn.execute(
                "INSERT INTO proxy_request_logs (
                    request_id, provider_id, app_type, model, request_model, pricing_model,
                    input_tokens, output_tokens, total_cost_usd,
                    latency_ms, status_code, created_at
                ) VALUES ('old', 'p1', 'claude', 'my-own-model', 'my-own-model', 'my-own-model',
                          1000000, 0, '0', 100, 200, ?1)",
                [chrono::Utc::now().timestamp() - 40 * 86400],
            )
            .expect("insert an old row");
        }

        let result = after_init(&db);

        match previous {
            Some(value) => std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", value),
            None => std::env::remove_var("SHOAL_WORKBENCH_TEST_HOME"),
        }
        result.expect("after_init");

        let conn = db.conn.lock().expect("lock");
        let detail_rows: i64 = conn
            .query_row("SELECT COUNT(*) FROM proxy_request_logs", [], |row| {
                row.get(0)
            })
            .expect("count detail rows");
        let rolled_up_cost: f64 = conn
            .query_row(
                "SELECT CAST(total_cost_usd AS REAL) FROM usage_daily_rollups
                 WHERE model = 'my-own-model'",
                [],
                |row| row.get(0),
            )
            .expect("the rolled-up day");
        assert_eq!(detail_rows, 0, "the 40-day-old row is rolled up and pruned");
        assert!(
            (rolled_up_cost - 3.0).abs() < 1e-6,
            "priced by the person's own price before the rollup, got {rolled_up_cost}"
        );
        drop(conn);
        assert_eq!(periodic_maintenance(&db).ok(), Some(()));
    }
}
