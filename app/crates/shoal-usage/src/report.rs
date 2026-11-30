//! What one session cost: its tokens, what they come to at API prices, and the time it took. A report of a task's
//! cost is made of this.

use crate::usage_stats::UsageStats;
use shoal_base::database::Database;
use shoal_sessions::SessionMeta;

#[derive(Debug, Clone, PartialEq)]
pub struct SessionCost {
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub usd: f64,
    pub seconds: i64,
}

fn ms(t: i64) -> i64 {
    if t < 1_000_000_000_000 {
        t * 1000
    } else {
        t
    }
}

/// A session's usage, from the app's own session summary: it counts tokens the way each client does (Codex's input
/// includes the cache, Claude's does not) and counts only rows imported from session logs. Sessions that went
/// through local routing are not in it, as on the Sessions page.
pub fn session_cost(db: &Database, meta: &SessionMeta) -> Option<SessionCost> {
    let sum = db
        .get_session_usage_summary(&meta.provider_id, &meta.session_id)
        .ok()?;
    if sum.total_requests == 0 {
        return None;
    }
    let started = meta.created_at.map(ms).unwrap_or(0);
    let last = meta.last_active_at.map(ms).unwrap_or(started);
    Some(SessionCost {
        input: sum.total_input_tokens as i64,
        output: sum.total_output_tokens as i64,
        cache_read: sum.total_cache_read_tokens as i64,
        cache_write: sum.total_cache_creation_tokens as i64,
        usd: sum.total_cost.parse().unwrap_or(0.0),
        seconds: ((last - started) / 1000).max(0),
    })
}

/// What a report looked like: if any part of it changes, report again.
pub fn signature(c: &SessionCost) -> String {
    format!(
        "{}|{}|{}|{}|{:.4}|{}",
        c.input, c.output, c.cache_read, c.cache_write, c.usd, c.seconds
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn meta(provider: &str, dir: &str, title: Option<&str>, created: Option<i64>) -> SessionMeta {
        SessionMeta {
            provider_id: provider.into(),
            session_id: "s1".into(),
            title: title.map(str::to_string),
            summary: None,
            project_dir: Some(dir.into()),
            created_at: created,
            last_active_at: created.map(|t| t + 52 * 60_000),
            source_path: None,
            resume_command: None,
        }
    }

    #[test]
    fn a_codex_sessions_cost_counts_its_cached_input_once() {
        let db = Database::memory().unwrap();
        {
            let conn = db.conn.lock().unwrap();
            for (id, input, cached) in [("r1", 1000_i64, 400_i64), ("r2", 500, 100)] {
                conn.execute(
                    "INSERT INTO proxy_request_logs (request_id, provider_id, app_type, model, input_tokens, output_tokens,
                        cache_read_tokens, cache_creation_tokens, input_token_semantics, total_cost_usd, latency_ms,
                        status_code, created_at, data_source, session_id)
                     VALUES (?1, 'p', 'codex', 'gpt-6', ?2, 50, ?3, 0, 1, '0.01', 1, 200, 1800000000, 'codex_session', 's1')",
                    rusqlite::params![id, input, cached],
                )
                .unwrap();
            }
        }
        let cost = session_cost(&db, &meta("codex", "/x", None, Some(1_800_000_000_000))).unwrap();
        assert_eq!(cost.input, 1000, "fresh input: (1000 - 400) + (500 - 100)");
        assert_eq!(cost.cache_read, 500);
        assert_eq!(cost.output, 100);
        assert!((cost.usd - 0.02).abs() < 1e-9);
        assert_eq!(cost.seconds, 52 * 60);
        assert!(session_cost(&db, &meta("claude", "/x", None, None)).is_none());
        assert_ne!(
            signature(&cost),
            signature(&SessionCost {
                seconds: 1,
                ..cost.clone()
            })
        );
    }
}
