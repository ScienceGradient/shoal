//! What each plan has left: a client's subscription, read the way Settings chooses for that client, and the built-in
//! usage query of a model source. The crate puts every reading it takes into the managed `UsageCache` and tells the
//! page as `usage-cache-updated`.
//!
//! Plans are read here in the background, with the window open or closed to the tray (`start_reader`), so the page
//! and the tray show the cache. Every reading, whoever asked for it, is written into the history on disk and may
//! call for a notice (`after_reading`).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::Value;
use shoal_base::app_config::AppType;
use shoal_base::database::Database;
use shoal_core::terminal::{TerminalInfo, Terminals};
use shoal_core::terminal_state::Activity;
use shoal_quota::history::Window;
use shoal_quota::{
    Ask, History, Notice, Reader, Source, SubscriptionQuota, UsageCache, UsageQuery, UsageResult,
    Wants,
};
use tauri::{AppHandle, Emitter, Manager, State};

use super::clients::emitter;

/// Sent with every window's history when a reading added to it.
const HISTORY_UPDATED: &str = "quota-history-updated";
/// Sent with a notice when the person was told of it by a system notification.
const QUOTA_NOTICE: &str = "shoal-quota-notice";

/// The clients whose plan can be read (the page's `QUOTA_APPS`).
const READ: [AppType; 6] = [
    AppType::Claude,
    AppType::Codex,
    AppType::Gemini,
    AppType::GrokBuild,
    AppType::Agy,
    AppType::Copilot,
];
/// The reader's first look waits until the window is up: a reading may start a client, which takes seconds.
const FIRST_LOOK: Duration = Duration::from_secs(10);
/// How often the reader looks for a reading that is due.
const LOOK_EVERY: Duration = Duration::from_secs(60);

/// At start: the last reading of each plan and each card (empty until the first query; the tray reads it too), the
/// history of this computer's windows, and the reader that keeps both current.
pub fn setup(app: &AppHandle) {
    app.manage(UsageCache::new());
    app.manage(History::of_this_computer());
    start_reader(app.clone());
}

/// Reads the plan of each client shown in the sidebar when its reading is due (`Reader`, on the quota crate's
/// cadence), for as long as the app runs. One client at a time: a reading may start the client.
fn start_reader(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut reader = Reader::default();
        tokio::time::sleep(FIRST_LOOK).await;
        loop {
            let shown = shoal_base::settings::get_settings()
                .visible_apps
                .unwrap_or_default();
            for client in READ.iter().filter(|client| shown.is_visible(client)) {
                let tool = client.as_str();
                let now = chrono::Utc::now().timestamp_millis();
                if !reader.may_be_due(tool, now) {
                    continue;
                }
                let session = session_at(&app, tool).await;
                let last = app
                    .state::<UsageCache>()
                    .with_subscription(client, Clone::clone);
                if !reader.due(tool, now, session, last.as_ref()) {
                    continue;
                }
                let read = get_subscription_quota(
                    app.clone(),
                    app.state::<UsageCache>(),
                    tool.to_string(),
                    None,
                )
                .await;
                match read {
                    Ok(quota) => log::info!(
                        "quota: read {tool}'s plan in the background ({} windows)",
                        quota.tiers.len()
                    ),
                    Err(e) => log::debug!("could not read {tool}'s plan in the background: {e}"),
                }
            }
            tokio::time::sleep(LOOK_EVERY).await;
        }
    });
}

/// A client's plan usage (`claude`, `codex`, `gemini`, `grokbuild`, `agy`…). `refresh` is a person asking for a
/// reading now, whatever the cadence says.
#[tauri::command]
pub async fn get_subscription_quota(
    app: AppHandle,
    cache: State<'_, UsageCache>,
    tool: String,
    refresh: Option<bool>,
) -> Result<SubscriptionQuota, String> {
    let ask = Ask {
        way: read_way(&tool),
        refresh: refresh.unwrap_or(false),
        session_at: session_at(&app, &tool).await,
    };
    let quota =
        shoal_quota::get_subscription_quota(&cache, &emitter(app.clone()), &tool, ask).await?;
    after_reading(&app, &quota).await;
    Ok(quota)
}

/// What follows a reading, whoever asked for it (the reader, the page, the tray): it is written into the history,
/// and the person is told what it calls for, each thing once per window.
async fn after_reading(app: &AppHandle, quota: &SubscriptionQuota) {
    if !quota.success {
        return;
    }
    let (app, quota) = (app.clone(), quota.clone());
    let done = tauri::async_runtime::spawn_blocking(move || {
        let Some(history) = app.try_state::<History>() else {
            return;
        };
        let now = chrono::Utc::now().timestamp_millis();
        if history.record(&quota, now) {
            let _ = app.emit(HISTORY_UPDATED, history.windows());
        }
        for notice in history.notices(&quota, &wants(), now) {
            tell(&app, &notice);
        }
    })
    .await;
    if let Err(e) = done {
        log::warn!("could not write a reading into the quota history: {e}");
    }
}

/// The notices Settings ask for, and the share of every window the person keeps. Spare time is for a computer
/// connected to Shoal: with no agent of the person's here, there is nothing a window's spare quota could do.
fn wants() -> Wants {
    let set = shoal_base::settings::get_settings().quota_notices;
    Wants {
        low: set.low,
        spare: set.spare != "off"
            && shoal_link::commands::shoal_link()
                .agents
                .iter()
                .any(|agent| agent.key),
        keep: shoal_quota::rule::keep(),
    }
}

/// Tells the person by a system notification, in Settings' language.
fn tell(app: &AppHandle, notice: &Notice) {
    use tauri_plugin_notification::NotificationExt;
    let zh = shoal_base::settings::in_chinese();
    let (title, body) = shoal_quota::notices::words(notice, zh, &chrono::Local::now());
    // coming back to the window after a spare notice opens Spare time (src/shoal/agents.ts, `useSpareOnReturn`)
    let _ = app.emit(QUOTA_NOTICE, notice);
    if let Err(e) = app.notification().builder().title(title).body(body).show() {
        log::warn!("could not show a notification: {e}");
    }
}

/// What each plan's windows came to, by `<client>:<window>`: the past windows, and the readings of the one running.
#[tauri::command]
pub async fn quota_history(
    history: State<'_, History>,
) -> Result<BTreeMap<String, Window>, String> {
    Ok(history.windows())
}

/// Takes in the record the page kept in its own storage before the history was a file, and answers the history
/// with it in.
#[tauri::command]
pub async fn quota_history_import(
    history: State<'_, History>,
    tide: Value,
) -> Result<BTreeMap<String, Window>, String> {
    history.take_in(&tide);
    Ok(history.windows())
}

/// What is left behind a model source's key, by the card's built-in usage query: a coding plan's quota, a balance,
/// or the plan of the client's own sign-in. A query the person wrote as a script is not run.
#[allow(non_snake_case)]
#[tauri::command]
pub async fn queryProviderUsage(
    app_handle: AppHandle,
    db: State<'_, Arc<Database>>,
    cache: State<'_, UsageCache>,
    provider_id: String,
    app: String,
) -> Result<UsageResult, String> {
    let app_type = AppType::from_str(&app).map_err(|e| e.to_string())?;
    let cards = shoal_sources::list_sources(&db, app_type.as_str())
        .map_err(|e| format!("Failed to get providers: {e}"))?;
    let query = cards
        .get(&provider_id)
        .and_then(|card| usage_query(&app_type, card));
    let ask = Ask {
        way: read_way(app_type.as_str()),
        ..Ask::default()
    };
    shoal_quota::query_provider_usage(
        &cache,
        &emitter(app_handle),
        app_type,
        &provider_id,
        query.as_ref(),
        ask,
    )
    .await
}

/// The way Settings chooses to read this client's plan (`quotaReadWays`); none reads what the client reports.
fn read_way(tool: &str) -> Option<Source> {
    match shoal_base::settings::get_settings()
        .quota_read_ways
        .get(tool)
        .map(String::as_str)
    {
        Some("client") => Some(Source::Client),
        Some("credential") => Some(Source::Credential),
        _ => None,
    }
}

/// When a session of this client last worked, for the cadence of the readings that start the client: now while one
/// of the app's terminals of it is at work, else the last time its session files were written, which covers the
/// app's own terminals as well as sessions outside the app. Only the files' times are read, never what is in them.
async fn session_at(app: &AppHandle, tool: &str) -> Option<i64> {
    let client = AppType::from_str(tool).ok()?;
    let terminals = app
        .try_state::<Terminals>()
        .map(|terminals| terminals.list())
        .unwrap_or_default();
    if at_work(&terminals, &client) {
        return Some(chrono::Utc::now().timestamp_millis());
    }
    tauri::async_runtime::spawn_blocking(move || last_written(&session_roots(&client)))
        .await
        .ok()
        .flatten()
}

/// Whether one of the app's terminals runs this client and the client is at work now, as its hooks say.
fn at_work(terminals: &[TerminalInfo], client: &AppType) -> bool {
    terminals.iter().any(|t| {
        t.ended_at.is_none()
            && t.activity == Some(Activity::Working)
            && AppType::from_str(&t.app).is_ok_and(|app| app == *client)
    })
}

/// Where the clients that are read by starting them write their sessions.
fn session_roots(client: &AppType) -> Vec<PathBuf> {
    use shoal_sessions::providers::{agy, codex, grokbuild};
    match client {
        AppType::Claude => vec![shoal_base::config::get_claude_config_dir().join("projects")],
        AppType::Codex => codex::session_roots(),
        AppType::Agy => agy::session_roots(),
        AppType::GrokBuild => grokbuild::session_roots(),
        _ => Vec::new(),
    }
}

/// The last time a file in these folders was written, in milliseconds: files up to four levels down, as deep as
/// Codex's `sessions/<year>/<month>/<day>/` and Claude Code's `<project>/<session>/subagents/` go.
fn last_written(roots: &[PathBuf]) -> Option<i64> {
    fn newest(dir: &Path, depth: u8) -> Option<SystemTime> {
        let mut newest_at = None;
        for entry in std::fs::read_dir(dir).ok()?.flatten() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let at = if kind.is_dir() {
                if depth == 0 {
                    continue;
                }
                newest(&entry.path(), depth - 1)
            } else {
                entry.metadata().and_then(|meta| meta.modified()).ok()
            };
            newest_at = newest_at.max(at);
        }
        newest_at
    }
    let at = roots.iter().filter_map(|root| newest(root, 3)).max()?;
    Some(at.duration_since(UNIX_EPOCH).ok()?.as_millis() as i64)
}

/// A card's usage query as the quota crate takes it, with the address and key the card's client uses; none when the
/// card has no query. A card on an xAI sign-in the old app managed gets none: the plan behind it is not the client's
/// own, so the client's figures would be another plan's.
fn usage_query(app: &AppType, card: &shoal_sources::Provider) -> Option<UsageQuery> {
    if card.is_xai_oauth() {
        return None;
    }
    let script = card.meta.as_ref()?.get("usage_script")?;
    let text = |key: &str| script.get(key).and_then(Value::as_str).map(str::to_string);
    let (base_url, api_key) = shoal_sources::card::card_credentials(app, card);
    Some(UsageQuery {
        template_type: text("templateType").unwrap_or_default(),
        enabled: script
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        base_url,
        api_key,
        usage_base_url: text("baseUrl"),
        usage_api_key: text("apiKey"),
        access_key_id: text("accessKeyId"),
        secret_access_key: text("secretAccessKey"),
        coding_plan_provider: text("codingPlanProvider"),
        team_organization_id: text("teamOrganizationId"),
        team_project_id: text("teamProjectId"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn card(settings: Value, meta: Value) -> shoal_sources::Provider {
        let mut card = shoal_sources::Provider::with_id("c".into(), "c".into(), settings, None);
        card.meta = Some(meta);
        card
    }

    #[test]
    fn a_cards_query_carries_the_address_and_key_its_client_uses() {
        let plan = json!({ "usage_script": {
            "enabled": true, "templateType": "token_plan", "codingPlanProvider": "zenmux",
            "baseUrl": "https://script.example", "apiKey": "sk-script", "code": "ignored"
        }});
        let claude = usage_query(
            &AppType::Claude,
            &card(
                json!({ "env": { "ANTHROPIC_BASE_URL": "https://relay.example/", "ANTHROPIC_AUTH_TOKEN": "",
                    "ANTHROPIC_API_KEY": "sk-claude" } }),
                plan.clone(),
            ),
        )
        .unwrap();
        assert_eq!(
            (claude.base_url.as_str(), claude.api_key.as_str()),
            ("https://relay.example", "sk-claude")
        );
        assert_eq!(
            (claude.template_type.as_str(), claude.enabled),
            ("token_plan", true)
        );
        assert_eq!(claude.coding_plan_provider.as_deref(), Some("zenmux"));
        assert_eq!(
            (
                claude.usage_base_url.as_deref(),
                claude.usage_api_key.as_deref()
            ),
            (Some("https://script.example"), Some("sk-script"))
        );

        let config = "model_provider = \"relay\"\n[model_providers.relay]\nbase_url = \"https://codex.example/v1\"\n";
        let codex = usage_query(
            &AppType::Codex,
            &card(
                json!({ "auth": { "OPENAI_API_KEY": " sk-codex " }, "config": config }),
                plan.clone(),
            ),
        )
        .unwrap();
        assert_eq!(
            (codex.base_url.as_str(), codex.api_key.as_str()),
            ("https://codex.example/v1", "sk-codex")
        );

        let kimi = usage_query(
            &AppType::Kimi,
            &card(
                json!({ "provider": { "base_url": "https://kimi.example", "api_key": "sk-kimi" } }),
                plan.clone(),
            ),
        )
        .unwrap();
        assert_eq!(
            (kimi.base_url.as_str(), kimi.api_key.as_str()),
            ("https://kimi.example", "sk-kimi")
        );

        // No query on the card, and a card whose plan is an xAI account's, have none
        assert!(usage_query(&AppType::Claude, &card(json!({}), json!({}))).is_none());
        let mut xai = card(json!({}), plan);
        xai.meta.as_mut().unwrap()["providerType"] = json!("xai_oauth");
        assert!(usage_query(&AppType::Codex, &xai).is_none());
    }

    #[test]
    fn a_client_works_now_while_its_terminal_does_and_else_when_its_files_were_last_written() {
        let terminal = |app: &str, activity, ended_at| TerminalInfo {
            app: app.into(),
            activity,
            ended_at,
            ..TerminalInfo::default()
        };
        let list = [
            terminal("claude", Some(Activity::Done), None),
            terminal("codex", Some(Activity::Working), Some(1)),
            terminal("grok", Some(Activity::Working), None),
        ];
        assert!(!at_work(&list, &AppType::Claude));
        assert!(!at_work(&list, &AppType::Codex));
        assert!(at_work(&list, &AppType::GrokBuild));

        let dir = tempfile::tempdir().unwrap();
        let at = |secs: u64| UNIX_EPOCH + std::time::Duration::from_secs(secs);
        let write = |path: &str, secs: u64| {
            let path = dir.path().join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::File::create(&path)
                .unwrap()
                .set_modified(at(secs))
                .unwrap();
        };
        write("2026/11/30/rollout-a.jsonl", 2_000);
        write("project/session.jsonl", 1_000);
        write("project/session/subagents/agent-a.jsonl", 3_000);
        // deeper than any client writes a session
        write("a/b/c/d/e.jsonl", 9_000);
        let roots = [dir.path().to_path_buf(), dir.path().join("missing")];
        assert_eq!(last_written(&roots), Some(3_000_000));
        assert_eq!(last_written(&[dir.path().join("missing")]), None);
    }
}
