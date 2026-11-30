//! What is left of a coding plan bought behind a key.
//!
//! Kimi For Coding, Zhipu GLM, MiniMax, ZenMux, Volcengine Ark, OpenCode Go and Command Code, each asked the way
//! it publishes. The answer uses `subscription`'s `SubscriptionQuota` and `QuotaTier`.

use crate::subscription::{
    CredentialStatus, QuotaTier, SubscriptionQuota, TIER_FIVE_HOUR, TIER_MONTHLY, TIER_WEEKLY_LIMIT,
};
use std::time::{SystemTime, UNIX_EPOCH};

/// A base URL read the way the HTTP client reads it. Tolerates the loose forms users paste into the provider form:
/// a bare host (`example.com`) is read as `https://example.com`.
fn parse_address(url_or_host: &str) -> Option<url::Url> {
    let trimmed = url_or_host.trim();
    url::Url::parse(trimmed)
        .ok()
        .filter(url::Url::has_host)
        .or_else(|| url::Url::parse(&format!("https://{trimmed}")).ok())
}

/// Host component of a base URL (or a bare host), lowercased, without scheme,
/// userinfo, port, path or query (`https://user@Example.com:8443/v1` gives
/// `example.com`): the host a request to that URL goes to.
fn url_host(url_or_host: &str) -> String {
    parse_address(url_or_host)
        .and_then(|url| {
            url.host_str().map(|host| {
                host.trim_matches(['[', ']'])
                    .trim_end_matches('.')
                    .to_ascii_lowercase()
            })
        })
        .unwrap_or_default()
}

/// Whether the URL's host IS one of `hosts` or a subdomain of it, matched on
/// DNS label boundaries. Vendor host lists must go through this rather than a
/// substring `contains`: a 4-char entry like `z.ai` would otherwise also match
/// `api.xyz.ai` / `viz.ai` and silently push an unrelated provider onto a
/// vendor-specific code path.
pub(crate) fn url_host_matches_any(url_or_host: &str, hosts: &[&str]) -> bool {
    let host = url_host(url_or_host);
    if host.is_empty() {
        return false;
    }
    hosts.iter().any(|candidate| {
        let candidate = candidate.trim_start_matches('.').to_ascii_lowercase();
        host == candidate || host.ends_with(&format!(".{candidate}"))
    })
}

#[derive(Debug, PartialEq)]
enum CodingPlanProvider {
    Kimi,
    ZhipuCn,
    ZhipuEn,
    MiniMaxCn,
    MiniMaxEn,
    ZenMux,
    /// Volcengine Ark's Agent Plan or Coding Plan: a base_url such as
    /// `https://ark.cn-beijing.volces.com/api/plan[/v3]` (Agent Plan)
    /// or `/api/coding[/v3]` (Coding Plan).
    Volcengine,
    /// OpenCode Go ($10 a month, a dollar allowance over three windows). The base_url has two entrances:
    /// `https://opencode.ai/inference/go/anthropic` (the Anthropic side, the address in the current docs)
    /// and `https://opencode.ai/zen/go` (the old one); the OpenAI Chat side adds `/v1` to either.
    OpencodeGo,
    /// Command Code (Claude uses `/provider`, Codex uses `/provider/v1`).
    CommandCode,
}

/// The plan behind an address, told by its host (and, where one host serves several kinds of key, its path): the
/// key is then sent to that vendor's own quota endpoint, so a vendor's name in another host's path, or in a host
/// that only looks like the vendor's, tells nothing.
fn detect_provider(base_url: &str) -> Option<CodingPlanProvider> {
    let host_is = |hosts: &[&str]| url_host_matches_any(base_url, hosts);
    let path = parse_address(base_url)
        .map(|url| url.path().to_ascii_lowercase())
        .unwrap_or_default();
    if host_is(&["api.kimi.com"]) && path.starts_with("/coding") {
        Some(CodingPlanProvider::Kimi)
    } else if host_is(&["bigmodel.cn"]) {
        Some(CodingPlanProvider::ZhipuCn)
    } else if host_is(&["api.z.ai"]) {
        Some(CodingPlanProvider::ZhipuEn)
    } else if host_is(&["api.minimaxi.com", "api.minimax.cn"]) {
        Some(CodingPlanProvider::MiniMaxCn)
    } else if host_is(&["api.minimax.io"]) {
        Some(CodingPlanProvider::MiniMaxEn)
    } else if base_url.to_lowercase().contains("zenmux") {
        // ZenMux's query asks the address it is given (the one written in the usage query), never a host of its
        // own, so its name anywhere in the address sends the key nowhere else
        Some(CodingPlanProvider::ZenMux)
    } else if host_is(&["opencode.ai"])
        && (path.starts_with("/zen/go") || path.starts_with("/inference/go"))
    {
        // Covers /zen/go, /zen/go/v1, /inference/go, /inference/go/v1 and /inference/go/anthropic. Zen paid by
        // use (/zen/v1 or /inference/v1) has no usage or balance API (it answers 404) and is left out on purpose.
        Some(CodingPlanProvider::OpencodeGo)
    } else if host_is(&["api.commandcode.ai"]) && path.starts_with("/provider") {
        Some(CodingPlanProvider::CommandCode)
    } else if host_is(&["volces.com"])
        && (path.starts_with("/api/plan") || path.starts_with("/api/coding"))
    {
        // Only the Agent Plan (/api/plan[/v3]) and Coding Plan (/api/coding[/v3]) entrances. DouBaoSeed paid by
        // use goes through /api/v3 and /api/compatible and has no plan quota, so it does not match. The usage
        // query tries both plans itself (GetAFPUsage, then GetCodingPlanUsage), so they need not be told apart
        // here.
        Some(CodingPlanProvider::Volcengine)
    } else {
        None
    }
}

/// The plan told by its address, with the ids the page's `CodingPlanProviderEntry.id` uses (it is stored in a
/// card's `usage_script.coding_plan_provider`, and the usage dialog's list shows it). Zhipu's team plan has the
/// same address as the personal one and cannot be told apart, so this always answers the personal one.
pub fn detect_provider_id(base_url: &str) -> Option<&'static str> {
    Some(match detect_provider(base_url)? {
        CodingPlanProvider::Kimi => "kimi",
        CodingPlanProvider::ZhipuCn | CodingPlanProvider::ZhipuEn => "zhipu",
        CodingPlanProvider::MiniMaxCn | CodingPlanProvider::MiniMaxEn => "minimax",
        CodingPlanProvider::ZenMux => "zenmux",
        CodingPlanProvider::Volcengine => "volcengine",
        CodingPlanProvider::OpencodeGo => "opencode_go",
        CodingPlanProvider::CommandCode => "command_code",
    })
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn millis_to_iso8601(ms: i64) -> Option<String> {
    let secs = ms / 1000;
    let nsecs = ((ms % 1000) * 1_000_000) as u32;
    chrono::DateTime::from_timestamp(secs, nsecs).map(|dt| dt.to_rfc3339())
}

/// A reset time from a JSON value, as a string or a number:
/// - a string is returned as it is (ISO 8601)
/// - a number is taken as seconds or milliseconds and turned into ISO 8601
fn extract_reset_time(value: &serde_json::Value) -> Option<String> {
    if let Some(s) = value.as_str() {
        return Some(s.to_string());
    }
    if let Some(n) = value.as_i64() {
        // A zero or negative timestamp (Volcengine answers -1 for a session with no open window) is no reset time
        if n <= 0 {
            return None;
        }
        // Seconds are below 1e12, milliseconds at or above it
        let ms = if n < 1_000_000_000_000 { n * 1000 } else { n };
        return millis_to_iso8601(ms);
    }
    None
}

/// A JSON value as f64, whether it is a number or a string (`100` and `"100"`)
fn parse_f64(value: &serde_json::Value) -> Option<f64> {
    value
        .as_f64()
        .or_else(|| value.as_str().and_then(|s| s.parse().ok()))
}

fn make_error(msg: String) -> SubscriptionQuota {
    SubscriptionQuota {
        tool: "coding_plan".to_string(),
        credential_status: CredentialStatus::Valid,
        credential_message: None,
        success: false,
        tiers: vec![],
        extra_usage: None,
        reset_credits: None,
        credits_balance: None,
        source: None,
        error: Some(msg),
        queried_at: Some(now_millis()),
    }
}

/// What a plan query found. A personal Zhipu account with no Coding Plan (paid by use) comes back as
/// `ZhipuNoPlan`, carrying the failed result, so that the usage query asks for the account balance instead (the
/// token-plan branch of `provider`); a caller that does not fall back uses [`Self::into_quota`].
pub(crate) enum CodingPlanOutcome {
    Quota(SubscriptionQuota),
    ZhipuNoPlan(SubscriptionQuota),
}

impl CodingPlanOutcome {
    pub(crate) fn into_quota(self) -> SubscriptionQuota {
        match self {
            Self::Quota(quota) | Self::ZhipuNoPlan(quota) => quota,
        }
    }
}

async fn query_kimi(api_key: &str) -> Result<SubscriptionQuota, String> {
    query_kimi_at("https://api.kimi.com/coding/v1", api_key).await
}

/// `base_url` is the Kimi Code API root (`https://api.kimi.ai/coding/v1` for
/// global accounts); `token` is an API key or an official OAuth access token.
pub(crate) async fn query_kimi_at(
    base_url: &str,
    token: &str,
) -> Result<SubscriptionQuota, String> {
    let client = shoal_base::http_client::get();
    let api_key = token;

    let resp = client
        .get(format!("{}/usages", base_url.trim_end_matches('/')))
        .header("Authorization", format!("Bearer {api_key}"))
        .header("Accept", "application/json")
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await;

    let resp = match resp {
        Ok(r) => r,
        Err(e) => return Err(format!("Network error: {e}")),
    };

    let status = resp.status();
    if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
        return Ok(SubscriptionQuota {
            tool: "coding_plan".to_string(),
            credential_status: CredentialStatus::Expired,
            credential_message: Some("Invalid API key".to_string()),
            success: false,
            tiers: vec![],
            extra_usage: None,
            reset_credits: None,
            credits_balance: None,
            source: None,
            error: Some(format!("Authentication failed (HTTP {status})")),
            queried_at: Some(now_millis()),
        });
    }

    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        return Ok(make_error(format!("API error (HTTP {status}): {body}")));
    }

    // Read the bytes, then parse: a body that cannot be read (timed out, connection lost) may pass, so it is an
    // Err; a whole body that does not parse will not. reqwest's json() reports both as a decode error.
    let raw = match resp.bytes().await {
        Ok(b) => b,
        Err(e) => return Err(format!("Failed to read response: {e}")),
    };
    let body: serde_json::Value = match serde_json::from_slice(&raw) {
        Ok(v) => v,
        Err(e) => return Ok(make_error(format!("Failed to parse response: {e}"))),
    };

    let mut tiers = Vec::new();

    // The 5-hour window comes first
    if let Some(limits) = body.get("limits").and_then(|v| v.as_array()) {
        for limit_item in limits {
            if let Some(detail) = limit_item.get("detail") {
                let limit = detail.get("limit").and_then(parse_f64).unwrap_or(1.0);
                let remaining = detail.get("remaining").and_then(parse_f64).unwrap_or(0.0);
                let resets_at = detail.get("resetTime").and_then(extract_reset_time);

                let used = (limit - remaining).max(0.0);
                let utilization = if limit > 0.0 {
                    (used / limit) * 100.0
                } else {
                    0.0
                };
                tiers.push(QuotaTier {
                    name: "five_hour".to_string(),
                    utilization,
                    resets_at,
                    used_value_usd: None,
                    max_value_usd: None,
                });
            }
        }
    }

    // Overall usage: the weekly limit
    if let Some(usage) = body.get("usage") {
        let limit = usage.get("limit").and_then(parse_f64).unwrap_or(1.0);
        let remaining = usage.get("remaining").and_then(parse_f64).unwrap_or(0.0);
        let resets_at = usage.get("resetTime").and_then(extract_reset_time);

        let used = (limit - remaining).max(0.0);
        let utilization = if limit > 0.0 {
            (used / limit) * 100.0
        } else {
            0.0
        };
        tiers.push(QuotaTier {
            name: "weekly_limit".to_string(),
            utilization,
            resets_at,
            used_value_usd: None,
            max_value_usd: None,
        });
    }

    Ok(SubscriptionQuota {
        tool: "coding_plan".to_string(),
        credential_status: CredentialStatus::Valid,
        credential_message: None,
        success: true,
        tiers,
        extra_usage: None,
        reset_credits: None,
        credits_balance: None,
        source: None,
        error: None,
        queried_at: Some(now_millis()),
    })
}

/// The window a Zhipu TOKENS_LIMIT entry says it is, by its `unit` field.
enum ZhipuWindow {
    FiveHour,
    Weekly,
}

/// The window of a TOKENS_LIMIT entry, by its `unit` field.
///
/// As measured (bigmodel.cn and z.ai share one backend and the same fields):
/// - `unit: 3, number: 5` is the rolling 5-hour window (old and new plans have it)
/// - `unit: 6, number: 7` and `unit: 6, number: 1` are the weekly window (both values were seen, so only `unit`
///   decides, not `number`)
///
/// With `unit` missing or unknown this answers None and the caller falls back to guessing from reset times.
fn classify_zhipu_window(item: &serde_json::Value) -> Option<ZhipuWindow> {
    match item.get("unit").and_then(|v| v.as_i64()) {
        Some(3) => Some(ZhipuWindow::FiveHour),
        Some(6) => Some(ZhipuWindow::Weekly),
        _ => None,
    }
}

/// The `limits[]` of Zhipu's `data` as a list of tiers.
///
/// What decides the window, in order:
/// 1. The explicit field: `unit` names the window (see [`classify_zhipu_window`]). Sorting by `nextResetTime`
///    cannot stand in for it: at the end of a week the weekly window resets before the 5-hour one (issue #3036),
///    and sorting by time then labels the two the wrong way round.
/// 2. The fallback guess (`unit` missing or unknown): an entry with no `nextResetTime` is taken as five_hour
///    first (the 5-hour bucket may have no reset at 0%), and the rest fill the empty slots by rising reset time.
///
/// An old plan (bought before 2026-02-12) answers a single `TOKENS_LIMIT`, which shows as `five_hour` alone; a
/// new plan answers two.
fn parse_zhipu_token_tiers(data: &serde_json::Value) -> Vec<QuotaTier> {
    type Entry = (Option<i64>, f64, Option<String>);
    let mut five_hour: Option<Entry> = None;
    let mut weekly: Option<Entry> = None;
    let mut unclassified: Vec<Entry> = Vec::new();

    if let Some(limits) = data.get("limits").and_then(|v| v.as_array()) {
        for limit_item in limits {
            let limit_type = limit_item
                .get("type")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            // Compared without case, so "TOKENS_LIMIT" in lower or camel case is still known
            if !(limit_type.eq_ignore_ascii_case("TOKENS_LIMIT")
                || limit_type.eq_ignore_ascii_case("CREDIT_LIMIT"))
            {
                continue;
            }
            let percentage = limit_item
                .get("percentage")
                .and_then(|v| v.as_f64())
                .unwrap_or(0.0);
            let reset_ms = limit_item.get("nextResetTime").and_then(|v| v.as_i64());
            let reset_iso = reset_ms.and_then(millis_to_iso8601);
            let entry = (reset_ms, percentage, reset_iso);
            match classify_zhipu_window(limit_item) {
                Some(ZhipuWindow::FiveHour) if five_hour.is_none() => five_hour = Some(entry),
                Some(ZhipuWindow::Weekly) if weekly.is_none() => weekly = Some(entry),
                _ => unclassified.push(entry),
            }
        }
    }

    unclassified.sort_by_key(|(reset, _, _)| (reset.is_some(), reset.unwrap_or(i64::MIN)));
    for entry in unclassified {
        if five_hour.is_none() {
            five_hour = Some(entry);
        } else if weekly.is_none() {
            weekly = Some(entry);
        }
        // Zhipu has at most two TOKENS_LIMIT entries today; any more are ignored
    }

    let mut tiers = Vec::new();
    for (name, slot) in [(TIER_FIVE_HOUR, five_hour), (TIER_WEEKLY_LIMIT, weekly)] {
        if let Some((_, percentage, resets_at)) = slot {
            tiers.push(QuotaTier {
                name: name.to_string(),
                utilization: percentage,
                resets_at,
                used_value_usd: None,
                max_value_usd: None,
            });
        }
    }
    tiers
}

/// Resolve the Zhipu quota endpoint from the user's configured `base_url`.
///
/// Zhipu ships as two distinct presets (Zhipu GLM = `open.bigmodel.cn`,
/// Zhipu GLM en = `api.z.ai`) that share the same quota path and JSON shape.
/// The quota endpoint lives on the same host as the user's coding endpoint,
/// so we route by `base_url` and let the caller's existing reachability
/// (they're already using this host to run coding) determine success — no
/// cross-host fallback, no auth-error heuristics.
fn zhipu_quota_base(base_url: &str) -> &'static str {
    if url_host_matches_any(base_url, &["bigmodel.cn"]) {
        "https://open.bigmodel.cn"
    } else {
        "https://api.z.ai"
    }
}

async fn query_zhipu(base_url: &str, api_key: &str) -> Result<CodingPlanOutcome, String> {
    let url = format!(
        "{}/api/monitor/usage/quota/limit",
        zhipu_quota_base(base_url)
    );
    query_zhipu_at(&url, api_key).await
}

/// The url is an argument so that a local server can test the refused-key and no-plan paths.
async fn query_zhipu_at(url: &str, api_key: &str) -> Result<CodingPlanOutcome, String> {
    let client = shoal_base::http_client::get();
    let resp = client
        .get(url)
        .header("Authorization", api_key) // Zhipu takes the key with no Bearer prefix
        .header("Content-Type", "application/json")
        .header("Accept-Language", "en-US,en")
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await;

    let resp = match resp {
        Ok(r) => r,
        Err(e) => return Err(format!("Network error: {e}")),
    };

    let status = resp.status();
    if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
        return Ok(CodingPlanOutcome::Quota(zhipu_auth_error(status)));
    }

    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        return Ok(CodingPlanOutcome::Quota(make_error(format!(
            "API error (HTTP {status}): {body}"
        ))));
    }

    // Read the bytes, then parse: a body that cannot be read (timed out, connection lost) may pass, so it is an
    // Err; a whole body that does not parse will not. reqwest's json() reports both as a decode error.
    let raw = match resp.bytes().await {
        Ok(b) => b,
        Err(e) => return Err(format!("Failed to read response: {e}")),
    };
    let body: serde_json::Value = match serde_json::from_slice(&raw) {
        Ok(v) => v,
        Err(e) => {
            return Ok(CodingPlanOutcome::Quota(make_error(format!(
                "Failed to parse response: {e}"
            ))))
        }
    };

    Ok(zhipu_outcome_from_body(&body))
}

fn zhipu_auth_error(status: reqwest::StatusCode) -> SubscriptionQuota {
    SubscriptionQuota {
        tool: "coding_plan".to_string(),
        credential_status: CredentialStatus::Expired,
        credential_message: Some("Invalid API key".to_string()),
        success: false,
        tiers: vec![],
        extra_usage: None,
        reset_credits: None,
        credits_balance: None,
        source: None,
        error: Some(format!("Authentication failed (HTTP {status})")),
        queried_at: Some(now_millis()),
    }
}

/// Zhipu's personal plan: an account with no Coding Plan (paid by use) is told apart, for the caller to ask for
/// the balance instead.
fn zhipu_outcome_from_body(body: &serde_json::Value) -> CodingPlanOutcome {
    let quota = zhipu_quota_from_body(body);
    if zhipu_body_has_no_plan(body) {
        CodingPlanOutcome::ZhipuNoPlan(quota)
    } else {
        CodingPlanOutcome::Quota(quota)
    }
}

/// Asked for a plan, a pay-by-use account answers HTTP 200 with a business error (measured on the China site,
/// 2026-10-18): `{"code":500,"msg":"当前用户不存在coding plan","success":false}`.
/// Only a msg that mentions the coding plan and says there is none counts. A bad key (HTTP 401 or 403), a network
/// error and any other business error do not, so that a real fault never shows as a balance. The English site's
/// wording was not measured; a few ways of saying it are accepted.
fn zhipu_body_has_no_plan(body: &serde_json::Value) -> bool {
    if body.get("success").and_then(|v| v.as_bool()) != Some(false) {
        return false;
    }
    let msg = body
        .get("msg")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_lowercase();
    let compact: String = msg
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '_' && *c != '-')
        .collect();
    compact.contains("codingplan")
        && [
            "不存在",
            "没有",
            "未开通",
            "not exist",
            "not found",
            "not have",
            "doesn't have",
            "no coding plan",
            "not subscribed",
        ]
        .iter()
        .any(|kw| msg.contains(kw))
}

/// Parses the body of Zhipu's quota answer (the personal and team plans share the shape). Called only after HTTP
/// success with the whole body read and parsed as JSON: nothing here touches the network, so there is no failure
/// that may pass, and a failure goes straight to `Ok(success: false)`.
fn zhipu_quota_from_body(body: &serde_json::Value) -> SubscriptionQuota {
    // A business-level error
    if body.get("success").and_then(|v| v.as_bool()) == Some(false) {
        let msg = body
            .get("msg")
            .and_then(|v| v.as_str())
            .unwrap_or("Unknown error");
        return make_error(format!("API error: {msg}"));
    }

    let data = match body.get("data") {
        Some(d) => d,
        None => return make_error("Missing 'data' field in response".to_string()),
    };

    let tiers = parse_zhipu_token_tiers(data);

    // The plan's level goes into credential_message
    let level = data
        .get("level")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    SubscriptionQuota {
        tool: "coding_plan".to_string(),
        credential_status: CredentialStatus::Valid,
        credential_message: level,
        success: true,
        tiers,
        extra_usage: None,
        reset_credits: None,
        credits_balance: None,
        source: None,
        error: None,
        queried_at: Some(now_millis()),
    }
}

async fn query_minimax(api_key: &str, is_cn: bool) -> Result<SubscriptionQuota, String> {
    let client = shoal_base::http_client::get();

    // The quota endpoint is only published for api.minimaxi.com and api.minimax.io. No document shows it on the
    // new inference host in China, api.minimax.cn, so the old host is used (same accounts and keys)
    let api_domain = if is_cn {
        "api.minimaxi.com"
    } else {
        "api.minimax.io"
    };
    let url = format!("https://{api_domain}/v1/api/openplatform/coding_plan/remains");

    let resp = client
        .get(&url)
        .header("Authorization", format!("Bearer {api_key}"))
        .header("Content-Type", "application/json")
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await;

    let resp = match resp {
        Ok(r) => r,
        Err(e) => return Err(format!("Network error: {e}")),
    };

    let status = resp.status();
    if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
        return Ok(SubscriptionQuota {
            tool: "coding_plan".to_string(),
            credential_status: CredentialStatus::Expired,
            credential_message: Some("Invalid API key".to_string()),
            success: false,
            tiers: vec![],
            extra_usage: None,
            reset_credits: None,
            credits_balance: None,
            source: None,
            error: Some(format!("Authentication failed (HTTP {status})")),
            queried_at: Some(now_millis()),
        });
    }

    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        return Ok(make_error(format!("API error (HTTP {status}): {body}")));
    }

    // Read the bytes, then parse: a body that cannot be read (timed out, connection lost) may pass, so it is an
    // Err; a whole body that does not parse will not. reqwest's json() reports both as a decode error.
    let raw = match resp.bytes().await {
        Ok(b) => b,
        Err(e) => return Err(format!("Failed to read response: {e}")),
    };
    let body: serde_json::Value = match serde_json::from_slice(&raw) {
        Ok(v) => v,
        Err(e) => return Ok(make_error(format!("Failed to parse response: {e}"))),
    };

    // A business-level error
    if let Some(base_resp) = body.get("base_resp") {
        let status_code = base_resp
            .get("status_code")
            .and_then(|v| v.as_i64())
            .unwrap_or(-1);
        if status_code != 0 {
            let msg = base_resp
                .get("status_msg")
                .and_then(|v| v.as_str())
                .unwrap_or("Unknown error");
            return Ok(make_error(format!("API error (code {status_code}): {msg}")));
        }
    }

    // A pure function, so that it is tested without a mock; the new endpoint gives the percentage left, turned
    // here into the percentage used
    let tiers = parse_minimax_tiers(&body);

    Ok(SubscriptionQuota {
        tool: "coding_plan".to_string(),
        credential_status: CredentialStatus::Valid,
        credential_message: None,
        success: true,
        tiers,
        extra_usage: None,
        reset_credits: None,
        credits_balance: None,
        source: None,
        error: None,
        queried_at: Some(now_millis()),
    })
}

async fn query_zenmux(base_url: &str, api_key: &str) -> Result<SubscriptionQuota, String> {
    let client = shoal_base::http_client::get();

    let resp = client
        .get(base_url)
        .header("Authorization", format!("Bearer {api_key}"))
        .header("Accept", "application/json")
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await;

    let resp = match resp {
        Ok(r) => r,
        Err(e) => return Err(format!("Network error: {e}")),
    };

    let status = resp.status();
    if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
        return Ok(SubscriptionQuota {
            tool: "coding_plan".to_string(),
            credential_status: CredentialStatus::Expired,
            credential_message: Some("Invalid API key".to_string()),
            success: false,
            tiers: vec![],
            extra_usage: None,
            reset_credits: None,
            credits_balance: None,
            source: None,
            error: Some(format!("Authentication failed (HTTP {status})")),
            queried_at: Some(now_millis()),
        });
    }

    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        return Ok(make_error(format!("API error (HTTP {status}): {body}")));
    }

    // Read the bytes, then parse: a body that cannot be read (timed out, connection lost) may pass, so it is an
    // Err; a whole body that does not parse will not. reqwest's json() reports both as a decode error.
    let raw = match resp.bytes().await {
        Ok(b) => b,
        Err(e) => return Err(format!("Failed to read response: {e}")),
    };
    let body: serde_json::Value = match serde_json::from_slice(&raw) {
        Ok(v) => v,
        Err(e) => return Ok(make_error(format!("Failed to parse response: {e}"))),
    };

    // A business-level error
    if body.get("success").and_then(|v| v.as_bool()) != Some(true) {
        let msg = body
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("Unknown error");
        return Ok(make_error(format!("API error: {msg}")));
    }

    let data = match body.get("data") {
        Some(d) => d,
        None => return Ok(make_error("Missing 'data' field in response".to_string())),
    };

    let mut tiers = Vec::new();

    // The 5-hour window
    if let Some(q5h) = data.get("quota_5_hour") {
        let usage_pct = q5h
            .get("usage_percentage")
            .and_then(parse_f64)
            .unwrap_or(0.0);
        let resets_at = q5h
            .get("resets_at")
            .and_then(|v| v.as_str())
            .map(String::from);
        let used_usd = q5h.get("used_value_usd").and_then(parse_f64);
        let max_usd = q5h.get("max_value_usd").and_then(parse_f64);
        tiers.push(QuotaTier {
            name: "five_hour".to_string(),
            utilization: usage_pct * 100.0,
            resets_at,
            used_value_usd: used_usd,
            max_value_usd: max_usd,
        });
    }

    // The 7-day window
    if let Some(q7d) = data.get("quota_7_day") {
        let usage_pct = q7d
            .get("usage_percentage")
            .and_then(parse_f64)
            .unwrap_or(0.0);
        let resets_at = q7d
            .get("resets_at")
            .and_then(|v| v.as_str())
            .map(String::from);
        let used_usd = q7d.get("used_value_usd").and_then(parse_f64);
        let max_usd = q7d.get("max_value_usd").and_then(parse_f64);
        tiers.push(QuotaTier {
            name: "weekly_limit".to_string(),
            utilization: usage_pct * 100.0,
            resets_at,
            used_value_usd: used_usd,
            max_value_usd: max_usd,
        });
    }

    // The plan's level and the account's state go into credential_message
    let plan_tier = data
        .get("plan")
        .and_then(|p| p.get("tier"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let account_status = data
        .get("account_status")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let plan_info = if !plan_tier.is_empty() {
        format!("{plan_tier} ({account_status})")
    } else {
        String::new()
    };

    Ok(SubscriptionQuota {
        tool: "coding_plan".to_string(),
        credential_status: CredentialStatus::Valid,
        credential_message: if plan_info.is_empty() {
            None
        } else {
            Some(plan_info)
        },
        success: true,
        tiers,
        extra_usage: None,
        reset_credits: None,
        credits_balance: None,
        source: None,
        error: None,
        queried_at: Some(now_millis()),
    })
}

/// The tiers of a MiniMax coding plan from the `/coding_plan/remains` answer.
///
/// In the new endpoint `current_*_remaining_percent` is the percentage left (0-100). The `model_remains` array
/// has `general` (the coding plan) and other models such as `video`; only `general` is taken.
///
/// The 5-hour bucket is always there. Not every plan has a weekly one, and `current_weekly_status` tells:
/// 1 = counting as usual, 2 = the week is used up (still shown), 3 = no weekly limit (`remaining_percent` is
/// then always 100 and must not be shown).
fn parse_minimax_tiers(body: &serde_json::Value) -> Vec<QuotaTier> {
    let mut tiers = Vec::new();

    let Some(model_remains) = body.get("model_remains").and_then(|v| v.as_array()) else {
        return tiers;
    };

    // Only the entry with model_name == "general"; video and other non-coding models are skipped
    let Some(item) = model_remains.iter().find(|item| {
        item.get("model_name")
            .and_then(|v| v.as_str())
            .map(|s| s == "general")
            .unwrap_or(false)
    }) else {
        return tiers;
    };

    // The 5-hour bucket: percentage left to percentage used
    if let Some(remain_pct) = item
        .get("current_interval_remaining_percent")
        .and_then(|v| v.as_f64())
    {
        let resets_at = item
            .get("end_time")
            .and_then(|v| v.as_i64())
            .and_then(millis_to_iso8601);
        tiers.push(QuotaTier {
            name: TIER_FIVE_HOUR.to_string(),
            utilization: 100.0 - remain_pct,
            resets_at,
            used_value_usd: None,
            max_value_usd: None,
        });
    }

    // The weekly bucket: status 1 counts as usual; status 2 means the week is used up (0% left; the official
    // console still shows the bucket and limits by it), shown as used up; status 3 means the plan has no weekly
    // limit (remaining_percent is always 100), skipped
    let weekly_status = item.get("current_weekly_status").and_then(|v| v.as_i64());
    if weekly_status == Some(1) || weekly_status == Some(2) {
        if let Some(remain_pct) = item
            .get("current_weekly_remaining_percent")
            .and_then(|v| v.as_f64())
        {
            let resets_at = item
                .get("weekly_end_time")
                .and_then(|v| v.as_i64())
                .and_then(millis_to_iso8601);
            tiers.push(QuotaTier {
                name: TIER_WEEKLY_LIMIT.to_string(),
                utilization: 100.0 - remain_pct,
                resets_at,
                used_value_usd: None,
                max_value_usd: None,
            });
        }
    }

    tiers
}

/// The tiers in the answer of OpenCode Go's usage endpoint.
///
/// The shape (upstream `packages/console/app/src/routes/zen/go/v1/usage.ts`):
/// `{"usage":{"rolling"|"weekly"|"monthly":{"status":"ok"|"rate-limited",
/// "percent": whole number used 0-100,"resetsAt":ISO8601}}}`. The three windows are the documented $12 per 5
/// hours, $30 a week and $60 a month (the endpoint gives percentages, not amounts).
///
/// The endpoint is first-party but not documented, and its shape changed on the day it went live (2026-08-11;
/// the old flat `rollingUsage/usagePercent/resetInSec` is gone). So each window is parsed on its own: one that
/// is missing or whose percent cannot be read is skipped, and the rest still count.
///
/// With `status == "rate-limited"` upstream already pins percent at 100, so it needs no special case. With
/// percent at 0, upstream's `resetsAt` is a placeholder of now plus the window's length (a rolling window is
/// cleared whole from the last charge, and it ended long ago), so it is dropped and no countdown shows.
fn parse_opencode_go_tiers(body: &serde_json::Value) -> Vec<QuotaTier> {
    const WINDOWS: [(&str, &str); 3] = [
        ("rolling", TIER_FIVE_HOUR),
        ("weekly", TIER_WEEKLY_LIMIT),
        ("monthly", TIER_MONTHLY),
    ];
    let Some(usage) = body.get("usage") else {
        return Vec::new();
    };
    let mut tiers = Vec::new();
    for (key, tier_name) in WINDOWS {
        let Some(window) = usage.get(key) else {
            continue;
        };
        let Some(percent) = window.get("percent").and_then(parse_f64) else {
            continue;
        };
        let resets_at = if percent > 0.0 {
            window.get("resetsAt").and_then(extract_reset_time)
        } else {
            None
        };
        tiers.push(QuotaTier {
            name: tier_name.to_string(),
            utilization: percent,
            resets_at,
            used_value_usd: None,
            max_value_usd: None,
        });
    }
    tiers
}

async fn query_opencode_go(api_key: &str) -> Result<SubscriptionQuota, String> {
    let client = shoal_base::http_client::get();

    // The usage endpoint only takes `Authorization: Bearer`, the opposite of the inference side's /messages,
    // which only takes x-api-key. The two cannot be swapped.
    let resp = client
        .get("https://opencode.ai/zen/go/v1/usage")
        .header("Authorization", format!("Bearer {api_key}"))
        .header("Accept", "application/json")
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await;

    let resp = match resp {
        Ok(r) => r,
        Err(e) => return Err(format!("Network error: {e}")),
    };

    let status = resp.status();
    // 403 EntitlementError: the key is good (Zen and Go share one workspace API key) but the workspace has no Go
    // subscription. It gets its own message, apart from a 401.
    if status == reqwest::StatusCode::FORBIDDEN {
        return Ok(make_error(
            "API key is valid but has no OpenCode Go subscription (HTTP 403)".to_string(),
        ));
    }
    if status == reqwest::StatusCode::UNAUTHORIZED {
        return Ok(SubscriptionQuota {
            tool: "coding_plan".to_string(),
            credential_status: CredentialStatus::Expired,
            credential_message: Some("Invalid API key".to_string()),
            success: false,
            tiers: vec![],
            extra_usage: None,
            reset_credits: None,
            credits_balance: None,
            source: None,
            error: Some(format!("Authentication failed (HTTP {status})")),
            queried_at: Some(now_millis()),
        });
    }
    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        return Ok(make_error(format!("API error (HTTP {status}): {body}")));
    }

    let raw = match resp.bytes().await {
        Ok(b) => b,
        Err(e) => return Err(format!("Failed to read response: {e}")),
    };
    let body: serde_json::Value = match serde_json::from_slice(&raw) {
        Ok(v) => v,
        Err(e) => return Ok(make_error(format!("Failed to parse response: {e}"))),
    };

    let tiers = parse_opencode_go_tiers(&body);
    // Not one of the three windows parsed: the shape is unknown (an undocumented endpoint may change again).
    // Say so rather than draw an empty card.
    if tiers.is_empty() {
        return Ok(make_error("Unexpected usage response shape".to_string()));
    }

    Ok(SubscriptionQuota {
        tool: "coding_plan".to_string(),
        credential_status: CredentialStatus::Valid,
        credential_message: None,
        success: true,
        tiers,
        extra_usage: None,
        reset_credits: None,
        credits_balance: None,
        source: None,
        error: None,
        queried_at: Some(now_millis()),
    })
}

/// Command Code's `/alpha` control endpoints are fixed on the root domain; only the inference side uses
/// `/provider` and `/provider/v1`. The provider's base_url must not be reused here.
const COMMAND_CODE_API_BASE: &str = "https://api.commandcode.ai";

enum CommandCodeFetch {
    Body(serde_json::Value),
    AuthExpired,
    Error(String),
}

fn command_code_url(base_url: &str, path: &str, params: &[(&str, &str)]) -> Result<String, String> {
    let mut url = url::Url::parse(&format!("{}{}", base_url.trim_end_matches('/'), path))
        .map_err(|e| format!("Invalid Command Code endpoint: {e}"))?;
    if !params.is_empty() {
        let mut query = url.query_pairs_mut();
        for (key, value) in params {
            query.append_pair(key, value);
        }
    }
    Ok(url.into())
}

/// `/alpha` is a private route the official CLI uses, not documented; it is parsed loosely.
async fn fetch_command_code_json(
    client: &reqwest::Client,
    base_url: &str,
    path: &str,
    params: &[(&str, &str)],
    api_key: &str,
) -> Result<CommandCodeFetch, String> {
    let url = command_code_url(base_url, path, params)?;
    let response = client
        .get(url)
        .header("Authorization", format!("Bearer {api_key}"))
        .header("Accept", "application/json")
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| format!("Network error: {e}"))?;

    let status = response.status();
    if status == reqwest::StatusCode::UNAUTHORIZED {
        return Ok(CommandCodeFetch::AuthExpired);
    }

    let raw = response
        .bytes()
        .await
        .map_err(|e| format!("Failed to read response: {e}"))?;
    if !status.is_success() {
        let body = String::from_utf8_lossy(&raw);
        return Ok(CommandCodeFetch::Error(format!(
            "API error (HTTP {status}): {body}"
        )));
    }

    match serde_json::from_slice(&raw) {
        Ok(body) => Ok(CommandCodeFetch::Body(body)),
        Err(e) => Ok(CommandCodeFetch::Error(format!(
            "Failed to parse response: {e}"
        ))),
    }
}

fn command_code_auth_error() -> SubscriptionQuota {
    SubscriptionQuota {
        tool: "coding_plan".to_string(),
        credential_status: CredentialStatus::Expired,
        credential_message: Some("Invalid API key".to_string()),
        success: false,
        tiers: vec![],
        extra_usage: None,
        reset_credits: None,
        credits_balance: None,
        source: None,
        error: Some("Authentication failed (HTTP 401 Unauthorized)".to_string()),
        queried_at: Some(now_millis()),
    }
}

fn command_code_window_tier(window: Option<&serde_json::Value>, name: &str) -> Option<QuotaTier> {
    let window = window?;
    let used = window.get("used").and_then(parse_f64)?;
    let cap = window.get("cap").and_then(parse_f64)?;
    if cap <= 0.0 {
        return None;
    }
    Some(QuotaTier {
        name: name.to_string(),
        utilization: used / cap * 100.0,
        resets_at: window.get("resetAt").and_then(extract_reset_time),
        used_value_usd: None,
        max_value_usd: None,
    })
}

fn parse_command_code_quota(
    credits_response: &serde_json::Value,
    subscription_response: Option<&serde_json::Value>,
    summary_response: &serde_json::Value,
) -> SubscriptionQuota {
    let Some(credit_root) = credits_response.get("credits") else {
        return make_error("Missing 'credits' field in response".to_string());
    };
    let credit_values = credit_root;

    // Command Code's monthly tier is the plan's monthly allowance. Purchased and free credits count only toward
    // the monthly percentage, not the 5-hour or weekly rolling windows. As for OpenCode Go, the page shows only
    // the three windows' percentages and reset countdowns.
    let monthly_remaining = credit_values
        .get("monthlyCredits")
        .and_then(parse_f64)
        .unwrap_or(0.0)
        .max(0.0);
    let purchased_remaining = credit_values
        .get("purchasedCredits")
        .and_then(parse_f64)
        .unwrap_or(0.0)
        .max(0.0);
    let free_remaining = credit_values
        .get("freeCredits")
        .and_then(parse_f64)
        .unwrap_or(0.0)
        .max(0.0);
    let total_remaining = monthly_remaining + purchased_remaining + free_remaining;
    let Some(total_spent) = summary_response.get("totalCost").and_then(parse_f64) else {
        return make_error("Missing 'totalCost' field in response".to_string());
    };
    let total_spent = total_spent.max(0.0);
    let total_pool = total_spent + total_remaining;

    let subscription = subscription_response.and_then(|body| body.get("data"));
    let period_end = subscription
        .and_then(|data| data.get("currentPeriodEnd"))
        .and_then(extract_reset_time);
    let plan_id = subscription
        .and_then(|data| data.get("planId"))
        .and_then(|value| value.as_str())
        .or_else(|| credit_root.get("planId").and_then(|value| value.as_str()))
        .map(str::to_string);

    let mut tiers = Vec::new();
    // A real credits answer has windowLimits beside credits; the nested place is kept for the variants that
    // have been seen.
    if let Some(window_limits) = credits_response
        .get("windowLimits")
        .or_else(|| credit_root.get("windowLimits"))
    {
        if window_limits
            .get("limited")
            .and_then(|value| value.as_bool())
            .unwrap_or(false)
        {
            if let Some(tier) =
                command_code_window_tier(window_limits.get("fiveHour"), TIER_FIVE_HOUR)
            {
                tiers.push(tier);
            }
            if let Some(tier) =
                command_code_window_tier(window_limits.get("weekly"), TIER_WEEKLY_LIMIT)
            {
                tiers.push(tier);
            }
        }
    }

    tiers.push(QuotaTier {
        name: TIER_MONTHLY.to_string(),
        utilization: if total_pool > 0.0 {
            total_spent / total_pool * 100.0
        } else {
            0.0
        },
        resets_at: period_end,
        used_value_usd: None,
        max_value_usd: None,
    });

    SubscriptionQuota {
        tool: "coding_plan".to_string(),
        credential_status: CredentialStatus::Valid,
        credential_message: plan_id,
        success: true,
        tiers,
        extra_usage: None,
        reset_credits: None,
        credits_balance: None,
        source: None,
        error: None,
        queried_at: Some(now_millis()),
    }
}

async fn query_command_code_at(base_url: &str, api_key: &str) -> Result<SubscriptionQuota, String> {
    let client = shoal_base::http_client::get();

    let whoami = match fetch_command_code_json(
        &client,
        base_url,
        "/alpha/whoami",
        &[("limits", "1")],
        api_key,
    )
    .await?
    {
        CommandCodeFetch::Body(body) => body,
        CommandCodeFetch::AuthExpired => return Ok(command_code_auth_error()),
        CommandCodeFetch::Error(error) => return Ok(make_error(error)),
    };

    let org_id = whoami
        .get("org")
        .and_then(|org| org.get("id"))
        .and_then(|id| id.as_str())
        .map(str::to_string);
    let org_params: Vec<(&str, &str)> = org_id
        .as_deref()
        .map(|id| vec![("orgId", id)])
        .unwrap_or_default();

    let credits = match fetch_command_code_json(
        &client,
        base_url,
        "/alpha/billing/credits",
        &org_params,
        api_key,
    )
    .await?
    {
        CommandCodeFetch::Body(body) => body,
        CommandCodeFetch::AuthExpired => return Ok(command_code_auth_error()),
        CommandCodeFetch::Error(error) => return Ok(make_error(error)),
    };

    let subscription = match fetch_command_code_json(
        &client,
        base_url,
        "/alpha/billing/subscriptions",
        &org_params,
        api_key,
    )
    .await?
    {
        CommandCodeFetch::Body(body) => Some(body),
        CommandCodeFetch::AuthExpired => return Ok(command_code_auth_error()),
        CommandCodeFetch::Error(error) => return Ok(make_error(error)),
    };

    let period_start = subscription
        .as_ref()
        .and_then(|body| body.get("data"))
        .and_then(|data| data.get("currentPeriodStart"))
        .and_then(|value| value.as_str())
        .map(str::to_string);
    let mut summary_params: Vec<(&str, &str)> = Vec::new();
    if let Some(period_start) = period_start.as_deref() {
        summary_params.push(("since", period_start));
    }
    if let Some(org_id) = org_id.as_deref() {
        summary_params.push(("orgId", org_id));
    }
    let summary = match fetch_command_code_json(
        &client,
        base_url,
        "/alpha/usage/summary",
        &summary_params,
        api_key,
    )
    .await?
    {
        CommandCodeFetch::Body(body) => body,
        CommandCodeFetch::AuthExpired => return Ok(command_code_auth_error()),
        CommandCodeFetch::Error(error) => return Ok(make_error(error)),
    };

    Ok(parse_command_code_quota(
        &credits,
        subscription.as_ref(),
        &summary,
    ))
}

async fn query_command_code(api_key: &str) -> Result<SubscriptionQuota, String> {
    query_command_code_at(COMMAND_CODE_API_BASE, api_key).await
}

// Volcengine Ark's Agent Plan and Coding Plan.
//
// Unlike Kimi and MiniMax (a balance endpoint on the data side, with Bearer), Volcengine's usage is a control-side
// OpenAPI: the one gateway `open.volcengineapi.com` (not the inference host `ark.cn-beijing.volces.com`), called as
// `POST https://open.volcengineapi.com/?Action=...&Version=2024-01-01&Region=cn-beijing`,
// and it requires Volcengine Signature V4 (AK/SK). The inference Bearer key is refused by the gateway with
// `400 InvalidAuthorization` (refused for its form, not for permission). So the person enters the Volcengine
// account's AccessKey ID and Secret in the usage query (a second pair, apart from the inference key). Both plans
// use the same AK/SK, so a refused credential stops at once and the other plan is not tried.
//
// The plan is found by trying: `GetAFPUsage` first (Agent Plan; it answers absolute Quota and Used), then, when
// there is no such subscription, `GetCodingPlanUsage` (Coding Plan; it answers percentages).

/// The one gateway of the control-side OpenAPI (not the inference host ark.cn-beijing.volces.com).
const VOLCENGINE_OPENAPI_HOST: &str = "open.volcengineapi.com";
const VOLCENGINE_API_VERSION: &str = "2024-01-01";
/// The default Region of ark's control-side OpenAPI (Agent and Coding Plan are in cn-beijing today).
const VOLCENGINE_DEFAULT_REGION: &str = "cn-beijing";

/// What one OpenAPI call came to.
enum VolcCall {
    /// 2xx, JSON that parses, and no OpenAPI-level error (the business Result may still be empty: not subscribed).
    Body(serde_json::Value),
    /// The credential was refused (HTTP 401 or 403, or a code such as AccessDenied or Signature). Both plans
    /// share the credential, so this stops at once.
    Auth(String),
    /// An HTTP error that is not about the credential, or a body that is not JSON: noted, and the other plan
    /// may still be tried.
    Soft(String),
    /// A transport failure that may pass (network, timeout, the body cut short). The other plan on the same
    /// host would most likely fail the same way, so the caller returns `Err` at once (the page retries and keeps
    /// the last good answer).
    Transient(String),
}

/// The Region the control-side OpenAPI needs, from the data-side base_url (`ark.cn-beijing.volces.com` gives
/// `cn-beijing`); cn-beijing when it cannot be told. The control-side host is the fixed gateway
/// (`VOLCENGINE_OPENAPI_HOST`) whatever the base_url.
fn volcengine_region(base_url: &str) -> String {
    let host = base_url
        .split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or(base_url)
        .split('/')
        .next()
        .unwrap_or("");
    host.split('.')
        .find(|p| p.starts_with("cn-") || p.starts_with("ap-"))
        .map(|p| p.to_string())
        .unwrap_or_else(|| VOLCENGINE_DEFAULT_REGION.to_string())
}

/// Whether an OpenAPI error code is about the credential (stop, and ask for another AK/SK).
fn volcengine_is_auth_error_code(code: &str) -> bool {
    let c = code.to_lowercase();
    c.contains("auth")
        || c.contains("signature")
        || c.contains("accessdenied")
        || c.contains("denied")
        || c.contains("unauthorized")
        || c.contains("forbidden")
        || c.contains("credential")
        || c.contains("token")
}

/// The `ResponseMetadata.Error` (or a top-level `Error`) of a Volcengine OpenAPI answer.
fn volcengine_response_error(body: &serde_json::Value) -> Option<(String, String)> {
    let err = body
        .get("ResponseMetadata")
        .and_then(|m| m.get("Error"))
        .or_else(|| body.get("Error"))?;
    let code = err
        .get("Code")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let msg = err
        .get("Message")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if code.is_empty() && msg.is_empty() {
        None
    } else {
        Some((code, msg))
    }
}

/// The hint added after an error when the credential was refused.
const VOLCENGINE_AKSK_HINT: &str =
    "Check the AccessKey ID / Secret are correct and the account has Ark usage-query (OpenAPI) permission.";

// Volcengine Signature V4 (AK/SK).
//
// The algorithm is Volcengine's variant of AWS SigV4 (checked against the official
// volc-openapi-demos/signature/java/Sign.java). It differs from standard SigV4 in two places, and either one
// makes a standard signature fail:
//   1. The canonical headers and SignedHeaders are in a fixed order,
//      `host;x-date;x-content-sha256;content-type`, not sorted by name.
//   2. The algorithm string is `HMAC-SHA256` (no `AWS4` prefix), the credential scope ends in `request` (not
//      `aws4_request`), and the signing key starts from `kDate=HMAC(SK, date)` (the SK takes no `AWS4` prefix).
// The canonical query is still sorted by key, as in standard SigV4; service=`ark`, POST, empty body.

const VOLCENGINE_SERVICE: &str = "ark";
const VOLCENGINE_CONTENT_TYPE: &str = "application/json; charset=utf-8";
const VOLCENGINE_SIGNED_HEADERS: &str = "host;x-date;x-content-sha256;content-type";

fn volc_hmac_sha256(key: &[u8], data: &[u8]) -> Vec<u8> {
    use hmac::{Hmac, Mac};
    type HmacSha256 = Hmac<sha2::Sha256>;
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

fn volc_sha256_hex(data: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(data))
}

/// Everything outside RFC 3986's unreserved set as `%XX` (for the canonical query string).
fn volc_uri_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => {
                use std::fmt::Write;
                let _ = write!(out, "%{byte:02X}");
            }
        }
    }
    out
}

/// The canonical query string: sorted by key, each part URL-encoded. The same string is signed and used in the
/// request URL, so the two always agree.
fn volcengine_canonical_query(action: &str, region: &str) -> String {
    let mut pairs = [
        ("Action", action),
        ("Region", region),
        ("Version", VOLCENGINE_API_VERSION),
    ];
    pairs.sort_by(|a, b| a.0.cmp(b.0));
    pairs
        .iter()
        .map(|(k, v)| format!("{}={}", volc_uri_encode(k), volc_uri_encode(v)))
        .collect::<Vec<_>>()
        .join("&")
}

/// The headers of a Volcengine Signature V4: `(Authorization, X-Date, X-Content-Sha256)`, all three to be sent.
/// `canonical_query` must be exactly the query of the request URL. `now` is an argument so that a test gets the
/// same signature every time.
fn volcengine_sign(
    access_key_id: &str,
    secret_access_key: &str,
    region: &str,
    canonical_query: &str,
    body: &[u8],
    now: chrono::DateTime<chrono::Utc>,
) -> (String, String, String) {
    let x_date = now.format("%Y%m%dT%H%M%SZ").to_string();
    let short_date = now.format("%Y%m%d").to_string();
    let x_content_sha256 = volc_sha256_hex(body);

    // The canonical headers in their fixed order (Volcengine's own: not sorted).
    let canonical_headers = format!(
        "host:{VOLCENGINE_OPENAPI_HOST}\nx-date:{x_date}\nx-content-sha256:{x_content_sha256}\ncontent-type:{VOLCENGINE_CONTENT_TYPE}\n"
    );
    let canonical_request = format!(
        "POST\n/\n{canonical_query}\n{canonical_headers}\n{VOLCENGINE_SIGNED_HEADERS}\n{x_content_sha256}"
    );

    let credential_scope = format!("{short_date}/{region}/{VOLCENGINE_SERVICE}/request");
    let string_to_sign = format!(
        "HMAC-SHA256\n{x_date}\n{credential_scope}\n{}",
        volc_sha256_hex(canonical_request.as_bytes())
    );

    // The signing key: kDate=HMAC(SK, date) (the SK takes no AWS4 prefix), ending in `request`.
    let k_date = volc_hmac_sha256(secret_access_key.as_bytes(), short_date.as_bytes());
    let k_region = volc_hmac_sha256(&k_date, region.as_bytes());
    let k_service = volc_hmac_sha256(&k_region, VOLCENGINE_SERVICE.as_bytes());
    let k_signing = volc_hmac_sha256(&k_service, b"request");
    let signature: String = volc_hmac_sha256(&k_signing, string_to_sign.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();

    let authorization = format!(
        "HMAC-SHA256 Credential={access_key_id}/{credential_scope}, SignedHeaders={VOLCENGINE_SIGNED_HEADERS}, Signature={signature}"
    );
    (authorization, x_date, x_content_sha256)
}

async fn volcengine_openapi_call(
    region: &str,
    access_key_id: &str,
    secret_access_key: &str,
    action: &str,
) -> VolcCall {
    let client = shoal_base::http_client::get();
    // The canonical query is both signed and sent, so the two agree to the letter (or the signature fails).
    let canonical_query = volcengine_canonical_query(action, region);
    let url = format!("https://{VOLCENGINE_OPENAPI_HOST}/?{canonical_query}");
    let body: &[u8] = b"";
    let (authorization, x_date, x_content_sha256) = volcengine_sign(
        access_key_id,
        secret_access_key,
        region,
        &canonical_query,
        body,
        chrono::Utc::now(),
    );

    let resp = client
        .post(&url)
        .header("X-Date", x_date)
        .header("X-Content-Sha256", x_content_sha256)
        .header("Content-Type", VOLCENGINE_CONTENT_TYPE)
        .header("Authorization", authorization)
        .body(body.to_vec())
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await;

    let resp = match resp {
        Ok(r) => r,
        Err(e) => return VolcCall::Transient(format!("Network error: {e}")),
    };

    let status = resp.status();
    if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
        return VolcCall::Auth(format!(
            "Authentication failed (HTTP {status}). {VOLCENGINE_AKSK_HINT}"
        ));
    }
    if !status.is_success() {
        // For a signature or credential error the gateway often answers 4xx (mostly HTTP 400) with the same
        // ResponseMetadata.Error envelope as on a 200, not 401 or 403. The envelope is read here too, so that a
        // refused Bearer key still gets the AK/SK hint and marks the credential as bad, not as a plain API error.
        let raw = resp.text().await.unwrap_or_default();
        if let Ok(body) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some((code, msg)) = volcengine_response_error(&body) {
                if volcengine_is_auth_error_code(&code) {
                    return VolcCall::Auth(format!(
                        "Authentication failed (HTTP {status}, {code}): {msg}. {VOLCENGINE_AKSK_HINT}"
                    ));
                }
                return VolcCall::Soft(format!("API error (HTTP {status}, {code}): {msg}"));
            }
        }
        return VolcCall::Soft(format!("API error (HTTP {status}): {raw}"));
    }

    // As on the Bearer path: read the bytes, then parse. A body that cannot be read may pass (Transient); one
    // that does not parse will not (Soft). reqwest's json() reports both as a decode error.
    let raw = match resp.bytes().await {
        Ok(b) => b,
        Err(e) => return VolcCall::Transient(format!("Failed to read response: {e}")),
    };
    let body: serde_json::Value = match serde_json::from_slice(&raw) {
        Ok(v) => v,
        Err(e) => return VolcCall::Soft(format!("Failed to parse response: {e}")),
    };

    // A business error often comes as 200 with ResponseMetadata.Error.
    if let Some((code, msg)) = volcengine_response_error(&body) {
        if volcengine_is_auth_error_code(&code) {
            return VolcCall::Auth(format!(
                "Authentication failed ({code}): {msg}. {VOLCENGINE_AKSK_HINT}"
            ));
        }
        return VolcCall::Soft(format!("API error ({code}): {msg}"));
    }

    VolcCall::Body(body)
}

/// The tiers in the `Result` of `GetAFPUsage`.
///
/// The 5-hour, weekly and monthly windows are shown, as in the console. `AFPDaily` is hidden by the official
/// console (its Quota is often above the weekly cap: an old default, not an enforced limit), so it is skipped.
/// `Quota` and `Used` are absolute AFP values, and the percentage used is Used/Quota×100. A window with
/// `Quota<=0` is not subscribed or not switched on and is skipped; this is also how "signed, but no Agent Plan"
/// comes out empty, so that the Coding Plan is tried next.
fn parse_afp_tiers(result: &serde_json::Value) -> Vec<QuotaTier> {
    let mut tiers = Vec::new();
    for (key, name) in [
        ("AFPFiveHour", TIER_FIVE_HOUR),
        ("AFPWeekly", TIER_WEEKLY_LIMIT),
        ("AFPMonthly", TIER_MONTHLY),
    ] {
        let Some(win) = result.get(key) else { continue };
        let quota = win.get("Quota").and_then(parse_f64).unwrap_or(0.0);
        if quota <= 0.0 {
            continue;
        }
        let used = win.get("Used").and_then(parse_f64).unwrap_or(0.0);
        // The percentage used, not clamped, as in parse_zhipu_token_tiers and parse_minimax_tiers (how it is
        // shown is for the page to decide).
        let utilization = used / quota * 100.0;
        let resets_at = win.get("ResetTime").and_then(extract_reset_time);
        tiers.push(QuotaTier {
            name: name.to_string(),
            utilization,
            resets_at,
            used_value_usd: None,
            max_value_usd: None,
        });
    }
    tiers
}

/// A window label of `GetCodingPlanUsage` as a tier name.
fn volcengine_coding_window(label: &str) -> Option<&'static str> {
    match label.to_lowercase().as_str() {
        "session" | "5h" | "fivehour" | "five_hour" | "rolling_5h" => Some(TIER_FIVE_HOUR),
        "weekly" | "week" | "7d" => Some(TIER_WEEKLY_LIMIT),
        "monthly" | "month" => Some(TIER_MONTHLY),
        _ => None,
    }
}

/// The tiers in the `Result` of `GetCodingPlanUsage`, read loosely.
///
/// The official docs give no field-by-field shape. By the official ark-cli's description it answers session,
/// weekly and monthly windows, percentages only (used), and reset times in seconds. So the arrays `QuotaUsage`,
/// `Usages` and `Details` and several field names are accepted: what matches is used, the rest skipped.
fn parse_coding_plan_tiers(result: &serde_json::Value) -> Vec<QuotaTier> {
    let mut tiers = Vec::new();
    let arr = result
        .get("QuotaUsage")
        .and_then(|v| v.as_array())
        .or_else(|| result.get("Usages").and_then(|v| v.as_array()))
        .or_else(|| result.get("Details").and_then(|v| v.as_array()));
    let Some(arr) = arr else { return tiers };

    for item in arr {
        // The real field is `Level` (measured 2026-06-21: session, weekly, monthly); the others are fallbacks.
        let label = item
            .get("Level")
            .and_then(|v| v.as_str())
            .or_else(|| item.get("Type").and_then(|v| v.as_str()))
            .or_else(|| item.get("Period").and_then(|v| v.as_str()))
            .or_else(|| item.get("Label").and_then(|v| v.as_str()))
            .or_else(|| item.get("Window").and_then(|v| v.as_str()))
            .unwrap_or("");
        let Some(name) = volcengine_coding_window(label) else {
            continue;
        };
        let utilization = item
            .get("Percent")
            .and_then(parse_f64)
            .or_else(|| item.get("UsedPercent").and_then(parse_f64))
            .or_else(|| item.get("UsagePercent").and_then(parse_f64))
            .unwrap_or(0.0);
        // Seconds, milliseconds or a string (extract_reset_time tells seconds from milliseconds).
        let resets_at = item
            .get("ResetTime")
            .or_else(|| item.get("ResetTimestamp"))
            .and_then(extract_reset_time);
        tiers.push(QuotaTier {
            name: name.to_string(),
            utilization,
            resets_at,
            used_value_usd: None,
            max_value_usd: None,
        });
    }
    tiers
}

fn volcengine_success(tiers: Vec<QuotaTier>, plan: Option<String>) -> SubscriptionQuota {
    SubscriptionQuota {
        tool: "coding_plan".to_string(),
        credential_status: CredentialStatus::Valid,
        credential_message: plan,
        success: true,
        tiers,
        extra_usage: None,
        reset_credits: None,
        credits_balance: None,
        source: None,
        error: None,
        queried_at: Some(now_millis()),
    }
}

fn volcengine_auth_error(detail: String) -> SubscriptionQuota {
    SubscriptionQuota {
        tool: "coding_plan".to_string(),
        credential_status: CredentialStatus::Expired,
        credential_message: Some("Invalid API key".to_string()),
        success: false,
        tiers: vec![],
        extra_usage: None,
        reset_credits: None,
        credits_balance: None,
        source: None,
        error: Some(detail),
        queried_at: Some(now_millis()),
    }
}

async fn query_volcengine(
    base_url: &str,
    access_key_id: &str,
    secret_access_key: &str,
) -> Result<SubscriptionQuota, String> {
    let region = volcengine_region(base_url);
    let mut soft_errors: Vec<String> = Vec::new();
    // On 2xx with no Error envelope but no quota that parses, a cut of the raw answer is kept for diagnosis (to
    // tell "really not subscribed" from "wrong field name or wrapper"). A failed signature goes to the Auth or
    // Soft branch and never gets here.
    let mut empty_responses: Vec<String> = Vec::new();
    let summarize = |action: &str, body: &serde_json::Value| -> String {
        let raw: String = body.to_string().chars().take(700).collect();
        format!("{action}={raw}")
    };

    // 1) Agent Plan: GetAFPUsage
    match volcengine_openapi_call(&region, access_key_id, secret_access_key, "GetAFPUsage").await {
        VolcCall::Auth(detail) => return Ok(volcengine_auth_error(detail)),
        VolcCall::Transient(detail) => return Err(format!("GetAFPUsage: {detail}")),
        VolcCall::Soft(detail) => soft_errors.push(format!("GetAFPUsage: {detail}")),
        VolcCall::Body(body) => {
            let result = body.get("Result").unwrap_or(&body);
            let tiers = parse_afp_tiers(result);
            if !tiers.is_empty() {
                let plan = result
                    .get("PlanType")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| format!("Agent Plan {s}"));
                return Ok(volcengine_success(tiers, plan));
            }
            empty_responses.push(summarize("GetAFPUsage", &body));
        }
    }

    // 2) Coding Plan: GetCodingPlanUsage
    match volcengine_openapi_call(
        &region,
        access_key_id,
        secret_access_key,
        "GetCodingPlanUsage",
    )
    .await
    {
        VolcCall::Auth(detail) => return Ok(volcengine_auth_error(detail)),
        VolcCall::Transient(detail) => return Err(format!("GetCodingPlanUsage: {detail}")),
        VolcCall::Soft(detail) => soft_errors.push(format!("GetCodingPlanUsage: {detail}")),
        VolcCall::Body(body) => {
            let result = body.get("Result").unwrap_or(&body);
            let tiers = parse_coding_plan_tiers(result);
            if !tiers.is_empty() {
                return Ok(volcengine_success(tiers, Some("Coding Plan".to_string())));
            }
            empty_responses.push(summarize("GetCodingPlanUsage", &body));
        }
    }

    if !soft_errors.is_empty() {
        Ok(make_error(soft_errors.join("; ")))
    } else if !empty_responses.is_empty() {
        // The signature passed and the request reached the business layer, but the answer has no quota that
        // parses. The raw answer goes along, to check the real field names or wrapper, or to confirm that there
        // is no subscription.
        Ok(make_error(format!(
            "No active subscription found (signature OK). Raw: {}",
            empty_responses.join(" || ")
        )))
    } else {
        Ok(make_error(
            "No active Agent Plan or Coding Plan subscription found for this credential"
                .to_string(),
        ))
    }
}

/// The failed result for a missing credential or an address that is not known (NotFound, with a clear error).
fn coding_plan_not_found(error: &str) -> SubscriptionQuota {
    SubscriptionQuota {
        tool: "coding_plan".to_string(),
        credential_status: CredentialStatus::NotFound,
        credential_message: None,
        success: false,
        tiers: vec![],
        extra_usage: None,
        reset_credits: None,
        credits_balance: None,
        source: None,
        error: Some(error.to_string()),
        queried_at: None,
    }
}

// Zhipu's Team Plan.
//
// It differs from the personal plan only in how the request is built (after
// token-monitor/src/shared/zaiTeamLimits.js):
// - always the China site open.bigmodel.cn (the team plan exists only there; z.ai has no team tier)
// - the same quota path with `?type=2`
// - two more headers, bigmodel-organization and bigmodel-project (both are needed, with the api_key)
// The answer has the same shape as the personal plan's, so zhipu_quota_from_body and parse_zhipu_token_tiers
// are reused.
const ZHIPU_TEAM_QUOTA_URL: &str = "https://open.bigmodel.cn/api/monitor/usage/quota/limit";

async fn query_zhipu_team(
    api_key: &str,
    organization_id: &str,
    project_id: &str,
) -> Result<SubscriptionQuota, String> {
    query_zhipu_team_at(ZHIPU_TEAM_QUOTA_URL, api_key, organization_id, project_id).await
}

/// The team plan's quota. `quota_url_base` is the quota endpoint without a query; the team plan has the same
/// path as the personal one and is told apart by `?type=2`, added here. The url is an argument so that a local
/// server can test the shape of the request.
async fn query_zhipu_team_at(
    quota_url_base: &str,
    api_key: &str,
    organization_id: &str,
    project_id: &str,
) -> Result<SubscriptionQuota, String> {
    let client = shoal_base::http_client::get();
    let url = format!("{quota_url_base}?type=2");

    let resp = client
        .get(&url)
        .header("Authorization", api_key) // as for the personal plan: no Bearer prefix
        .header("bigmodel-organization", organization_id)
        .header("bigmodel-project", project_id)
        .header("Content-Type", "application/json")
        .header("Accept-Language", "en-US,en")
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await;

    let resp = match resp {
        Ok(r) => r,
        Err(e) => return Err(format!("Network error: {e}")),
    };

    let status = resp.status();
    if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
        return Ok(zhipu_auth_error(status));
    }

    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        return Ok(make_error(format!("API error (HTTP {status}): {body}")));
    }

    // Read the bytes, then parse: a body that cannot be read (timed out, connection lost) may pass, so it is an
    // Err; a whole body that does not parse will not. reqwest's json() reports both as a decode error.
    let raw = match resp.bytes().await {
        Ok(b) => b,
        Err(e) => return Err(format!("Failed to read response: {e}")),
    };
    let body: serde_json::Value = match serde_json::from_slice(&raw) {
        Ok(v) => v,
        Err(e) => return Ok(make_error(format!("Failed to parse response: {e}"))),
    };

    // A team with no plan does not fall back to the balance: the person chose the team plan, and the balance
    // endpoint takes no organization or project header, so what it found might not be this team's money.
    Ok(zhipu_quota_from_body(&body))
}

/// The quota of a coding plan. A transport failure that may pass (network, timeout, the body cut short) is an
/// `Err` (the page retries and keeps the last good answer); a failure that will not pass (missing credential,
/// unknown address, refused, a status other than 2xx, a business error) is `Ok(success: false)`, shown at once.
/// Which of the two it is comes from the kind of the reqwest error.
///
/// `coding_plan_provider` names a provider that its base_url cannot tell (today Zhipu's team plan,
/// `zhipu_team`, whose base_url is the personal plan's); everything else goes through `detect_provider`.
pub async fn get_coding_plan_quota(
    base_url: &str,
    api_key: &str,
    access_key_id: Option<&str>,
    secret_access_key: Option<&str>,
    coding_plan_provider: Option<&str>,
    team_organization_id: Option<&str>,
    team_project_id: Option<&str>,
) -> Result<SubscriptionQuota, String> {
    query_coding_plan(
        base_url,
        api_key,
        access_key_id,
        secret_access_key,
        coding_plan_provider,
        team_organization_id,
        team_project_id,
    )
    .await
    .map(CodingPlanOutcome::into_quota)
}

/// As [`get_coding_plan_quota`], but "the Zhipu account has no Coding Plan" comes back on its own, for the usage
/// query to ask for the balance instead.
pub(crate) async fn query_coding_plan(
    base_url: &str,
    api_key: &str,
    access_key_id: Option<&str>,
    secret_access_key: Option<&str>,
    coding_plan_provider: Option<&str>,
    team_organization_id: Option<&str>,
    team_project_id: Option<&str>,
) -> Result<CodingPlanOutcome, String> {
    use CodingPlanOutcome::Quota;

    // Zhipu's team plan has the personal plan's base_url (open.bigmodel.cn), which detect_provider cannot tell
    // apart, so only an explicit coding_plan_provider == "zhipu_team" leads here. It needs the api_key, the
    // organization ID and the project ID; without any one of them it answers NotFound and asks for the rest.
    if coding_plan_provider
        .map(|p| p.eq_ignore_ascii_case("zhipu_team"))
        .unwrap_or(false)
    {
        let organization_id = team_organization_id.unwrap_or("").trim();
        let project_id = team_project_id.unwrap_or("").trim();
        if api_key.trim().is_empty() || organization_id.is_empty() || project_id.is_empty() {
            return Ok(Quota(coding_plan_not_found(
                "Zhipu team plan needs the API key + organization ID + project ID",
            )));
        }
        return query_zhipu_team(api_key, organization_id, project_id)
            .await
            .map(Quota);
    }

    let provider = match detect_provider(base_url) {
        Some(p) => p,
        // The address is no known plan provider (a third-party relay, say): a clear error, not a silent failure
        None => return Ok(Quota(coding_plan_not_found("Unknown coding plan provider"))),
    };

    // Volcengine Ark signs with a control-side AK/SK (the others use a data-side Bearer api_key). Its credential
    // check and its query both differ, so it is handled first, on its own.
    if let CodingPlanProvider::Volcengine = provider {
        let ak = access_key_id.unwrap_or("").trim();
        let sk = secret_access_key.unwrap_or("").trim();
        if ak.is_empty() || sk.is_empty() {
            return Ok(Quota(coding_plan_not_found(
                "Volcengine usage query needs the account AccessKey ID + Secret (not the inference API key)",
            )));
        }
        return query_volcengine(base_url, ak, sk).await.map(Quota);
    }

    // The other providers: a data-side Bearer api_key.
    // As in balance::get_balance: a clear error, so that the card does not show a failure with no reason
    if api_key.trim().is_empty() {
        return Ok(Quota(coding_plan_not_found("API key is empty")));
    }

    let quota = match provider {
        CodingPlanProvider::ZhipuCn | CodingPlanProvider::ZhipuEn => {
            return query_zhipu(base_url, api_key).await
        }
        CodingPlanProvider::Kimi => query_kimi(api_key).await,
        CodingPlanProvider::MiniMaxCn => query_minimax(api_key, true).await,
        CodingPlanProvider::MiniMaxEn => query_minimax(api_key, false).await,
        CodingPlanProvider::ZenMux => query_zenmux(base_url, api_key).await,
        CodingPlanProvider::OpencodeGo => query_opencode_go(api_key).await,
        CodingPlanProvider::CommandCode => query_command_code(api_key).await,
        // Volcengine returned above, in the AK/SK branch; this cannot be reached.
        CodingPlanProvider::Volcengine => {
            unreachable!("volcengine handled via AK/SK branch above")
        }
    };
    quota.map(Quota)
}

#[cfg(test)]
mod tests {
    use super::{
        detect_provider, parse_afp_tiers, parse_coding_plan_tiers, parse_command_code_quota,
        parse_minimax_tiers, parse_opencode_go_tiers, parse_zhipu_token_tiers,
        query_command_code_at, query_zhipu_at, query_zhipu_team_at, volcengine_canonical_query,
        volcengine_is_auth_error_code, volcengine_region, volcengine_response_error,
        volcengine_sign, zhipu_outcome_from_body, zhipu_quota_base, CodingPlanOutcome,
        CodingPlanProvider, CredentialStatus, TIER_FIVE_HOUR, TIER_MONTHLY, TIER_WEEKLY_LIMIT,
    };
    use serde_json::json;

    #[test]
    fn minimax_cn_detects_current_and_legacy_hosts() {
        for base_url in [
            "https://api.minimax.cn/v1",
            "https://API.MINIMAX.CN/anthropic",
            "https://api.minimaxi.com/v1",
        ] {
            assert!(matches!(
                detect_provider(base_url),
                Some(CodingPlanProvider::MiniMaxCn)
            ));
        }
        assert!(matches!(
            detect_provider("https://api.minimax.io/v1"),
            Some(CodingPlanProvider::MiniMaxEn)
        ));
        assert!(detect_provider("https://api.minimax.cn.example.com/v1").is_none());
        assert!(detect_provider("https://api.minimax.io.example.com/v1").is_none());
    }

    #[test]
    fn command_code_detects_both_provider_base_variants() {
        assert!(matches!(
            detect_provider("https://api.commandcode.ai/provider"),
            Some(CodingPlanProvider::CommandCode)
        ));
        assert!(matches!(
            detect_provider("https://api.commandcode.ai/provider/v1"),
            Some(CodingPlanProvider::CommandCode)
        ));
        assert!(detect_provider("https://commandcode.ai/provider").is_none());
    }

    #[test]
    fn command_code_maps_balance_and_window_limits() {
        let credits = json!({
            "credits": {
                "planId": "provider",
                "monthlyCredits": 12.5,
                "purchasedCredits": 3.0,
                "freeCredits": 0.5,
                "windowLimits": {
                    "limited": true,
                    "fiveHour": {
                        "used": 4.0,
                        "cap": 14.0,
                        "resetAt": "2026-09-12T18:00:00.000Z"
                    },
                    "weekly": {
                        "used": 12.0,
                        "cap": 40.0,
                        "resetAt": "2026-09-16T00:00:00.000Z"
                    }
                }
            }
        });
        let subscription = json!({
            "data": {
                "planId": "goat",
                "status": "active",
                "currentPeriodStart": "2026-09-01T00:00:00.000Z",
                "currentPeriodEnd": "2026-10-01T00:00:00.000Z"
            }
        });
        let summary = json!({ "totalCost": 7.0 });

        let quota = parse_command_code_quota(&credits, Some(&subscription), &summary);

        assert!(quota.success);
        assert!(matches!(quota.credential_status, CredentialStatus::Valid));
        assert_eq!(quota.credential_message.as_deref(), Some("goat"));
        assert_eq!(quota.tiers.len(), 3);
        assert_eq!(quota.tiers[0].name, TIER_FIVE_HOUR);
        assert!((quota.tiers[0].utilization - (4.0 / 14.0 * 100.0)).abs() < 1e-9);
        assert_eq!(
            quota.tiers[0].resets_at.as_deref(),
            Some("2026-09-12T18:00:00.000Z")
        );
        assert_eq!(quota.tiers[1].name, TIER_WEEKLY_LIMIT);
        assert!((quota.tiers[1].utilization - 30.0).abs() < 1e-9);
        assert_eq!(quota.tiers[2].name, TIER_MONTHLY);
        assert!((quota.tiers[2].utilization - (7.0 / 23.0 * 100.0)).abs() < 1e-9);
        assert_eq!(quota.tiers[2].used_value_usd, None);
        assert_eq!(quota.tiers[2].max_value_usd, None);
        assert_eq!(
            quota.tiers[2].resets_at.as_deref(),
            Some("2026-10-01T00:00:00.000Z")
        );
    }

    #[test]
    fn command_code_parses_real_goat_subscription_shape() {
        let credits = json!({
            "credits": {
                "belowThreshold": false,
                "creditThreshold": 0,
                "monthlyCredits": 70,
                "purchasedCredits": 0,
                "freeCredits": 0
            },
            "windowLimits": {
                "limited": true,
                "exceeded": null,
                "fiveHour": {
                    "used": 0,
                    "cap": 14,
                    "exceeded": false,
                    "resetAt": 0
                },
                "weekly": {
                    "used": 0,
                    "cap": 35,
                    "exceeded": false,
                    "resetAt": 0
                }
            }
        });
        let subscription = json!({
            "success": true,
            "data": {
                "status": "active",
                "currentPeriodStart": "2026-09-13T01:01:27.000Z",
                "currentPeriodEnd": "2026-10-13T01:01:27.000Z",
                "planId": "individual-goat"
            }
        });
        let summary = json!({
            "totalCost": 0,
            "periodBasis": "billing-period"
        });

        let quota = parse_command_code_quota(&credits, Some(&subscription), &summary);

        assert!(quota.success);
        assert!(matches!(quota.credential_status, CredentialStatus::Valid));
        assert_eq!(quota.credential_message.as_deref(), Some("individual-goat"));
        assert_eq!(quota.tiers.len(), 3);
        assert_eq!(quota.tiers[0].name, TIER_FIVE_HOUR);
        assert!((quota.tiers[0].utilization - 0.0).abs() < 1e-9);
        assert!(quota.tiers[0].resets_at.is_none());
        assert_eq!(quota.tiers[1].name, TIER_WEEKLY_LIMIT);
        assert!((quota.tiers[1].utilization - 0.0).abs() < 1e-9);
        assert!(quota.tiers[1].resets_at.is_none());
        assert_eq!(quota.tiers[2].name, TIER_MONTHLY);
        assert!((quota.tiers[2].utilization - 0.0).abs() < 1e-9);
        assert_eq!(quota.tiers[2].used_value_usd, None);
        assert_eq!(quota.tiers[2].max_value_usd, None);
        assert_eq!(
            quota.tiers[2].resets_at.as_deref(),
            Some("2026-10-13T01:01:27.000Z")
        );
    }

    #[test]
    fn command_code_pay_as_you_go_has_balance_without_subscription() {
        let credits = json!({
            "credits": {
                "planId": "provider",
                "monthlyCredits": 0,
                "purchasedCredits": 18.25,
                "freeCredits": 0,
                "windowLimits": { "limited": false }
            }
        });

        let quota = parse_command_code_quota(
            &credits,
            None,
            &json!({
                "totalCost": 0
            }),
        );

        assert!(quota.success);
        assert_eq!(quota.credential_message.as_deref(), Some("provider"));
        assert_eq!(quota.tiers.len(), 1);
        assert_eq!(quota.tiers[0].name, TIER_MONTHLY);
        assert_eq!(quota.tiers[0].used_value_usd, None);
        assert_eq!(quota.tiers[0].max_value_usd, None);
        assert!(quota.tiers[0].resets_at.is_none());
    }

    #[test]
    fn command_code_skips_malformed_windows() {
        let credits = json!({
            "credits": {
                "monthlyCredits": 1,
                "purchasedCredits": 0,
                "freeCredits": 0,
                "windowLimits": {
                    "limited": true,
                    "fiveHour": { "used": 1, "cap": 0 },
                    "weekly": { "used": 1, "cap": 10, "resetAt": "2026-09-16T00:00:00Z" }
                }
            }
        });

        let quota = parse_command_code_quota(
            &credits,
            None,
            &json!({
                "totalCost": 1
            }),
        );

        assert!(quota.success);
        assert_eq!(quota.tiers.len(), 2);
        assert_eq!(quota.tiers[0].name, TIER_WEEKLY_LIMIT);
        assert_eq!(quota.tiers[1].name, TIER_MONTHLY);
    }

    #[test]
    fn command_code_missing_credits_is_deterministic_error() {
        let quota = parse_command_code_quota(&json!({}), None, &json!({}));
        assert!(!quota.success);
        assert!(quota
            .error
            .expect("error")
            .contains("Missing 'credits' field"));
    }

    #[test]
    fn command_code_missing_total_cost_is_deterministic_error() {
        let quota = parse_command_code_quota(&json!({ "credits": {} }), None, &json!({}));

        assert!(!quota.success);
        assert!(quota
            .error
            .expect("error")
            .contains("Missing 'totalCost' field"));
    }

    #[tokio::test]
    async fn command_code_401_maps_to_expired_credentials() {
        ensure_no_proxy_for_loopback();
        let (base_url, handle) = spawn_once_server(Some(http_response("401 Unauthorized", "{}")));

        let quota = query_command_code_at(&base_url, "k")
            .await
            .expect("auth failure must be deterministic");

        assert!(!quota.success);
        assert!(matches!(quota.credential_status, CredentialStatus::Expired));
        assert!(quota
            .error
            .expect("error")
            .contains("Authentication failed (HTTP 401"));
        handle.join().expect("server thread");
    }

    #[tokio::test]
    async fn command_code_403_is_reported_with_body() {
        ensure_no_proxy_for_loopback();
        let (base_url, handle) = spawn_once_server(Some(http_response(
            "403 Forbidden",
            r#"{"error":{"code":"upgrade_required"}}"#,
        )));

        let quota = query_command_code_at(&base_url, "k")
            .await
            .expect("403 must be deterministic");

        assert!(!quota.success);
        assert!(quota.error.expect("error").contains("HTTP 403"));
        handle.join().expect("server thread");
    }

    #[tokio::test]
    async fn command_code_429_is_reported_as_deterministic_error() {
        ensure_no_proxy_for_loopback();
        let (base_url, handle) =
            spawn_once_server(Some(http_response("429 Too Many Requests", "slow down")));

        let quota = query_command_code_at(&base_url, "k")
            .await
            .expect("non-2xx must remain a deterministic result");

        assert!(!quota.success);
        assert!(quota.error.expect("error").contains("HTTP 429"));
        handle.join().expect("server thread");
    }

    #[tokio::test]
    async fn command_code_invalid_json_is_deterministic_parse_error() {
        ensure_no_proxy_for_loopback();
        let (base_url, handle) = spawn_once_server(Some(http_response("200 OK", "not-json")));

        let quota = query_command_code_at(&base_url, "k")
            .await
            .expect("invalid JSON must be deterministic");

        assert!(!quota.success);
        assert!(quota
            .error
            .expect("error")
            .contains("Failed to parse response"));
        handle.join().expect("server thread");
    }

    #[tokio::test]
    async fn command_code_subscription_transient_is_err() {
        ensure_no_proxy_for_loopback();
        let responses = vec![
            Some(http_response(
                "200 OK",
                r#"{"success":true,"user":{"id":"u-1"},"org":{"id":"org-1"}}"#,
            )),
            Some(http_response(
                "200 OK",
                r#"{"credits":{"monthlyCredits":70,"purchasedCredits":0,"freeCredits":0},"windowLimits":{"limited":true,"fiveHour":{"used":0,"cap":14},"weekly":{"used":0,"cap":35}}}"#,
            )),
            None,
        ];
        let (base_url, _, handle) = spawn_sequence_server(responses);

        query_command_code_at(&base_url, "k").await.expect_err(
            "a transport failure on subscription must be an Err, not \"no subscription\"",
        );
        handle.join().expect("server thread");
    }

    #[tokio::test]
    async fn command_code_summary_transient_is_err() {
        ensure_no_proxy_for_loopback();
        let responses = vec![
            Some(http_response(
                "200 OK",
                r#"{"success":true,"user":{"id":"u-1"},"org":{"id":"org-1"}}"#,
            )),
            Some(http_response(
                "200 OK",
                r#"{"credits":{"monthlyCredits":70,"purchasedCredits":0,"freeCredits":0},"windowLimits":{"limited":true,"fiveHour":{"used":0,"cap":14},"weekly":{"used":0,"cap":35}}}"#,
            )),
            Some(http_response(
                "200 OK",
                r#"{"success":true,"data":{"status":"active","currentPeriodStart":"2026-09-13T01:01:27.000Z","currentPeriodEnd":"2026-10-13T01:01:27.000Z","planId":"individual-goat"}}"#,
            )),
            None,
        ];
        let (base_url, _, handle) = spawn_sequence_server(responses);

        query_command_code_at(&base_url, "k")
            .await
            .expect_err("a transport failure on summary must be an Err, not a usage of 0");
        handle.join().expect("server thread");
    }

    #[tokio::test]
    async fn command_code_summary_http_error_is_deterministic() {
        ensure_no_proxy_for_loopback();
        let responses = vec![
            Some(http_response(
                "200 OK",
                r#"{"success":true,"user":{"id":"u-1"},"org":{"id":"org-1"}}"#,
            )),
            Some(http_response(
                "200 OK",
                r#"{"credits":{"monthlyCredits":70,"purchasedCredits":0,"freeCredits":0},"windowLimits":{"limited":true,"fiveHour":{"used":0,"cap":14},"weekly":{"used":0,"cap":35}}}"#,
            )),
            Some(http_response(
                "200 OK",
                r#"{"success":true,"data":{"status":"active","currentPeriodStart":"2026-09-13T01:01:27.000Z","currentPeriodEnd":"2026-10-13T01:01:27.000Z","planId":"individual-goat"}}"#,
            )),
            Some(http_response("500 Internal Server Error", "{}")),
        ];
        let (base_url, _, handle) = spawn_sequence_server(responses);

        let quota = query_command_code_at(&base_url, "k")
            .await
            .expect("a summary status other than 2xx must be a result that will not pass");
        assert!(!quota.success);
        assert!(quota.error.expect("error").contains("HTTP 500"));
        handle.join().expect("server thread");
    }

    #[tokio::test]
    async fn command_code_queries_all_four_alpha_endpoints_in_order() {
        ensure_no_proxy_for_loopback();
        let responses = vec![
            Some(http_response(
                "200 OK",
                r#"{"success":true,"user":{"id":"u-1"},"org":{"id":"org-1"}}"#,
            )),
            Some(http_response(
                "200 OK",
                r#"{"credits":{"belowThreshold":false,"creditThreshold":0,"monthlyCredits":70,"purchasedCredits":0,"freeCredits":0},"windowLimits":{"limited":true,"exceeded":null,"fiveHour":{"used":0,"cap":14,"exceeded":false,"resetAt":0},"weekly":{"used":0,"cap":35,"exceeded":false,"resetAt":0}}}"#,
            )),
            Some(http_response(
                "200 OK",
                r#"{"success":true,"data":{"status":"active","currentPeriodStart":"2026-09-13T01:01:27.000Z","currentPeriodEnd":"2026-10-13T01:01:27.000Z","planId":"individual-goat"}}"#,
            )),
            Some(http_response(
                "200 OK",
                r#"{"totalCost":0,"periodBasis":"billing-period"}"#,
            )),
        ];
        let (base_url, captured_paths, handle) = spawn_sequence_server(responses);

        let quota = query_command_code_at(&base_url, "k")
            .await
            .expect("the whole chain must succeed");

        let paths = captured_paths.lock().unwrap().clone();
        assert_eq!(
            paths,
            vec![
                "/alpha/whoami?limits=1",
                "/alpha/billing/credits?orgId=org-1",
                "/alpha/billing/subscriptions?orgId=org-1",
                "/alpha/usage/summary?since=2026-09-13T01%3A01%3A27.000Z&orgId=org-1"
            ]
        );
        assert!(quota.success);
        assert_eq!(quota.tiers.len(), 3);
        assert_eq!(quota.tiers[0].name, TIER_FIVE_HOUR);
        assert_eq!(quota.tiers[1].name, TIER_WEEKLY_LIMIT);
        assert_eq!(quota.tiers[2].name, TIER_MONTHLY);
        handle.join().expect("server thread");
    }

    #[test]
    fn opencode_go_detects_current_and_legacy_bases_but_not_zen() {
        // Claude Desktop's preset base is /inference/go/anthropic; Codex, OpenCode and Pi use /inference/go/v1.
        // The old entrance /zen/go[/v1] still works and must match too. Zen paid by use (/zen/v1) has no usage
        // API and must not match.
        assert!(matches!(
            detect_provider("https://opencode.ai/inference/go/anthropic"),
            Some(CodingPlanProvider::OpencodeGo)
        ));
        assert!(matches!(
            detect_provider("https://opencode.ai/inference/go/v1"),
            Some(CodingPlanProvider::OpencodeGo)
        ));
        assert!(matches!(
            detect_provider("https://opencode.ai/zen/go"),
            Some(CodingPlanProvider::OpencodeGo)
        ));
        assert!(matches!(
            detect_provider("https://opencode.ai/zen/go/v1"),
            Some(CodingPlanProvider::OpencodeGo)
        ));
        assert!(detect_provider("https://opencode.ai/zen/v1").is_none());
        assert!(detect_provider("https://opencode.ai/inference/v1").is_none());
    }

    #[test]
    fn opencode_go_three_windows_map_to_known_tiers() {
        let body = json!({
            "usage": {
                "rolling": { "status": "ok", "percent": 37, "resetsAt": "2026-08-26T14:12:03.000Z" },
                "weekly":  { "status": "ok", "percent": 62, "resetsAt": "2026-08-31T00:00:00.000Z" },
                "monthly": { "status": "rate-limited", "percent": 100, "resetsAt": "2026-09-11T00:00:00.000Z" }
            }
        });
        let tiers = parse_opencode_go_tiers(&body);
        assert_eq!(tiers.len(), 3);
        assert_eq!(tiers[0].name, TIER_FIVE_HOUR);
        assert_eq!(tiers[0].utilization, 37.0);
        assert_eq!(
            tiers[0].resets_at.as_deref(),
            Some("2026-08-26T14:12:03.000Z")
        );
        assert_eq!(tiers[1].name, TIER_WEEKLY_LIMIT);
        assert_eq!(tiers[1].utilization, 62.0);
        assert_eq!(tiers[2].name, TIER_MONTHLY);
        assert_eq!(tiers[2].utilization, 100.0);
    }

    #[test]
    fn opencode_go_zero_percent_drops_placeholder_reset_time() {
        // With percent == 0 upstream's resetsAt is a placeholder of now plus the window's length (the window was
        // cleared whole long ago); it must not be shown as a real reset countdown.
        let body = json!({
            "usage": {
                "rolling": { "status": "ok", "percent": 0, "resetsAt": "2026-08-26T15:00:00.000Z" }
            }
        });
        let tiers = parse_opencode_go_tiers(&body);
        assert_eq!(tiers.len(), 1);
        assert_eq!(tiers[0].utilization, 0.0);
        assert!(tiers[0].resets_at.is_none());
    }

    #[test]
    fn opencode_go_partial_windows_skip_malformed() {
        // The undocumented endpoint changed shape on the day it went live: a bad window is skipped and the good
        // ones kept, and a percent written as a string counts.
        let body = json!({
            "usage": {
                "rolling": { "status": "ok" },
                "weekly":  { "status": "ok", "percent": "12" },
                "monthly": null
            }
        });
        let tiers = parse_opencode_go_tiers(&body);
        assert_eq!(tiers.len(), 1);
        assert_eq!(tiers[0].name, TIER_WEEKLY_LIMIT);
        assert_eq!(tiers[0].utilization, 12.0);
    }

    #[test]
    fn opencode_go_legacy_flat_shape_returns_empty() {
        // The old flat shape that lived for 53 minutes on 2026-08-11 is not accepted: it comes out empty, and
        // the caller reports an unknown shape.
        let body = json!({
            "useBalance": false,
            "rollingUsage": { "status": "ok", "usagePercent": 37, "resetInSec": 3600 }
        });
        assert!(parse_opencode_go_tiers(&body).is_empty());
    }

    #[test]
    fn zhipu_new_plan_two_tiers_sorted_by_reset_time() {
        // A new plan: two TOKENS_LIMIT entries, the nearer nextResetTime is five_hour and the farther one
        // weekly_limit. The weekly one is put first in the array on purpose, to show the order does not matter.
        let data = json!({
            "limits": [
                { "type": "TOKENS_LIMIT", "percentage": 53.0, "nextResetTime": 2_000_000_000_000_i64 },
                { "type": "TOKENS_LIMIT", "percentage": 44.0, "nextResetTime": 1_000_000_000_000_i64 },
                { "type": "TIME_LIMIT",   "percentage":  7.0 },
            ]
        });
        let tiers = parse_zhipu_token_tiers(&data);
        assert_eq!(tiers.len(), 2);
        assert_eq!(tiers[0].name, TIER_FIVE_HOUR);
        assert_eq!(tiers[0].utilization, 44.0);
        assert_eq!(tiers[1].name, TIER_WEEKLY_LIMIT);
        assert_eq!(tiers[1].utilization, 53.0);
    }

    #[test]
    fn zhipu_old_plan_single_tier_falls_back_to_five_hour() {
        // An old plan (bought before 2026-02-12): one TOKENS_LIMIT, no weekly limit.
        let data = json!({
            "limits": [
                {
                    "type": "TOKENS_LIMIT",
                    "percentage": 2.0,
                    "nextResetTime": 1_774_967_594_803_i64
                },
                { "type": "TIME_LIMIT", "percentage": 0.0 }
            ]
        });
        let tiers = parse_zhipu_token_tiers(&data);
        assert_eq!(tiers.len(), 1);
        assert_eq!(tiers[0].name, TIER_FIVE_HOUR);
        assert_eq!(tiers[0].utilization, 2.0);
    }

    #[test]
    fn zhipu_no_token_limits_returns_empty() {
        let data = json!({ "limits": [{ "type": "TIME_LIMIT", "percentage": 5.0 }] });
        assert!(parse_zhipu_token_tiers(&data).is_empty());
    }

    #[test]
    fn zhipu_missing_reset_time_is_five_hour_when_weekly_has_reset() {
        // As reported: the 5-hour bucket at 0% may have no nextResetTime while the weekly one has a reset.
        // Sorting by reset must not take the weekly bucket for five_hour here.
        let data = json!({
            "limits": [
                { "type": "TOKENS_LIMIT", "percentage": 25.0, "nextResetTime": 2_000_000_000_000_i64 },
                { "type": "TOKENS_LIMIT", "percentage": 0.0 }
            ]
        });
        let tiers = parse_zhipu_token_tiers(&data);
        assert_eq!(tiers.len(), 2);
        assert_eq!(tiers[0].name, TIER_FIVE_HOUR);
        assert_eq!(tiers[0].utilization, 0.0);
        assert!(tiers[0].resets_at.is_none());
        assert_eq!(tiers[1].name, TIER_WEEKLY_LIMIT);
        assert_eq!(tiers[1].utilization, 25.0);
        assert!(tiers[1].resets_at.is_some());
    }

    #[test]
    fn zhipu_type_is_case_insensitive() {
        // If upstream writes "tokens_limit" (only the case changed) it is still known.
        // A different separator ("TokensLimit", no underscore) is not covered.
        let data = json!({
            "limits": [
                { "type": "tokens_limit", "percentage": 12.0, "nextResetTime": 1_000_000_000_000_i64 },
                { "type": "Tokens_Limit", "percentage": 34.0, "nextResetTime": 2_000_000_000_000_i64 }
            ]
        });
        let tiers = parse_zhipu_token_tiers(&data);
        assert_eq!(tiers.len(), 2);
        assert_eq!(tiers[0].name, TIER_FIVE_HOUR);
        assert_eq!(tiers[0].utilization, 12.0);
        assert_eq!(tiers[1].name, TIER_WEEKLY_LIMIT);
        assert_eq!(tiers[1].utilization, 34.0);
    }

    #[test]
    fn zhipu_invalid_percentage_falls_back_to_zero() {
        // A percentage that is a string or null must not crash; it counts as 0 (the tier still shows, at 0 used).
        let data = json!({
            "limits": [
                { "type": "TOKENS_LIMIT", "percentage": "invalid", "nextResetTime": 1_000_000_000_000_i64 },
                { "type": "TOKENS_LIMIT", "percentage": null,      "nextResetTime": 2_000_000_000_000_i64 }
            ]
        });
        let tiers = parse_zhipu_token_tiers(&data);
        assert_eq!(tiers.len(), 2);
        assert_eq!(tiers[0].utilization, 0.0);
        assert_eq!(tiers[1].utilization, 0.0);
    }

    #[test]
    fn zhipu_extreme_percentage_values_pass_through() {
        // A negative value or one above 100 is not clamped: how it is shown is for the page, the parser only
        // carries it faithfully.
        let data = json!({
            "limits": [
                { "type": "TOKENS_LIMIT", "percentage": -5.0,  "nextResetTime": 1_000_000_000_000_i64 },
                { "type": "TOKENS_LIMIT", "percentage": 150.0, "nextResetTime": 2_000_000_000_000_i64 }
            ]
        });
        let tiers = parse_zhipu_token_tiers(&data);
        assert_eq!(tiers.len(), 2);
        assert_eq!(tiers[0].utilization, -5.0);
        assert_eq!(tiers[1].utilization, 150.0);
    }

    #[test]
    fn zhipu_unit_field_overrides_reset_order_when_weekly_resets_sooner() {
        // A real case (issue #3036, seen again on 2026-06-10): at the end of a week the weekly bucket resets
        // before the 5-hour one. The site's real values: 5 hours at 1% (resets in about 5 hours), weekly at 42%
        // (resets in about 1 hour). Sorting by reset labels them the wrong way round, so unit comes first.
        let data = json!({
            "limits": [
                { "type": "TOKENS_LIMIT", "unit": 6, "number": 7, "percentage": 42.0, "nextResetTime": 1_000_003_600_000_i64 },
                { "type": "TOKENS_LIMIT", "unit": 3, "number": 5, "percentage": 1.0,  "nextResetTime": 1_000_018_000_000_i64 }
            ]
        });
        let tiers = parse_zhipu_token_tiers(&data);
        assert_eq!(tiers.len(), 2);
        assert_eq!(tiers[0].name, TIER_FIVE_HOUR);
        assert_eq!(tiers[0].utilization, 1.0);
        assert_eq!(tiers[1].name, TIER_WEEKLY_LIMIT);
        assert_eq!(tiers[1].utilization, 42.0);
    }

    #[test]
    fn zhipu_weekly_unit_six_number_one_variant() {
        // z.ai has also shown (unit:6, number:1) for the weekly window (counted as "1 week"); only unit decides,
        // whatever number is.
        let data = json!({
            "limits": [
                { "type": "TOKENS_LIMIT", "unit": 6, "number": 1, "percentage": 30.0, "nextResetTime": 1_000_000_000_000_i64 },
                { "type": "TOKENS_LIMIT", "unit": 3, "number": 5, "percentage": 10.0, "nextResetTime": 2_000_000_000_000_i64 }
            ]
        });
        let tiers = parse_zhipu_token_tiers(&data);
        assert_eq!(tiers.len(), 2);
        assert_eq!(tiers[0].name, TIER_FIVE_HOUR);
        assert_eq!(tiers[0].utilization, 10.0);
        assert_eq!(tiers[1].name, TIER_WEEKLY_LIMIT);
        assert_eq!(tiers[1].utilization, 30.0);
    }

    #[test]
    fn zhipu_partial_unit_fields_fill_remaining_slot() {
        // When only the weekly bucket has a unit, the other one, without it, fills the five_hour slot that is
        // left, even though its reset is later: an explicit window is not disturbed by sorting on time.
        let data = json!({
            "limits": [
                { "type": "TOKENS_LIMIT", "unit": 6, "number": 7, "percentage": 42.0, "nextResetTime": 1_000_000_000_000_i64 },
                { "type": "TOKENS_LIMIT", "percentage": 1.0, "nextResetTime": 2_000_000_000_000_i64 }
            ]
        });
        let tiers = parse_zhipu_token_tiers(&data);
        assert_eq!(tiers.len(), 2);
        assert_eq!(tiers[0].name, TIER_FIVE_HOUR);
        assert_eq!(tiers[0].utilization, 1.0);
        assert_eq!(tiers[1].name, TIER_WEEKLY_LIMIT);
        assert_eq!(tiers[1].utilization, 42.0);
    }

    #[test]
    fn zhipu_unknown_unit_values_fall_back_to_reset_order() {
        // An unknown unit value is not guessed at: the whole falls back to the old guess from reset times.
        let data = json!({
            "limits": [
                { "type": "TOKENS_LIMIT", "unit": 9, "percentage": 44.0, "nextResetTime": 1_000_000_000_000_i64 },
                { "type": "TOKENS_LIMIT", "unit": 9, "percentage": 53.0, "nextResetTime": 2_000_000_000_000_i64 }
            ]
        });
        let tiers = parse_zhipu_token_tiers(&data);
        assert_eq!(tiers.len(), 2);
        assert_eq!(tiers[0].name, TIER_FIVE_HOUR);
        assert_eq!(tiers[0].utilization, 44.0);
        assert_eq!(tiers[1].name, TIER_WEEKLY_LIMIT);
        assert_eq!(tiers[1].utilization, 53.0);
    }

    #[test]
    fn zhipu_duplicate_unit_classification_fills_other_slot() {
        // If both are marked as the 5-hour window (an upstream fault), the first takes five_hour and the second
        // falls back into weekly, so nothing is lost and nothing panics.
        let data = json!({
            "limits": [
                { "type": "TOKENS_LIMIT", "unit": 3, "number": 5, "percentage": 10.0, "nextResetTime": 1_000_000_000_000_i64 },
                { "type": "TOKENS_LIMIT", "unit": 3, "number": 5, "percentage": 20.0, "nextResetTime": 2_000_000_000_000_i64 }
            ]
        });
        let tiers = parse_zhipu_token_tiers(&data);
        assert_eq!(tiers.len(), 2);
        assert_eq!(tiers[0].name, TIER_FIVE_HOUR);
        assert_eq!(tiers[0].utilization, 10.0);
        assert_eq!(tiers[1].name, TIER_WEEKLY_LIMIT);
        assert_eq!(tiers[1].utilization, 20.0);
    }

    #[test]
    fn zhipu_more_than_two_token_limits_keeps_first_two() {
        // Zhipu has at most two TOKENS_LIMIT entries today; a third one from upstream is dropped, so that no
        // window is left without a name.
        let data = json!({
            "limits": [
                { "type": "TOKENS_LIMIT", "percentage": 1.0, "nextResetTime": 1_000_000_000_000_i64 },
                { "type": "TOKENS_LIMIT", "percentage": 2.0, "nextResetTime": 2_000_000_000_000_i64 },
                { "type": "TOKENS_LIMIT", "percentage": 3.0, "nextResetTime": 3_000_000_000_000_i64 }
            ]
        });
        let tiers = parse_zhipu_token_tiers(&data);
        assert_eq!(tiers.len(), 2);
        assert_eq!(tiers[0].name, TIER_FIVE_HOUR);
        assert_eq!(tiers[1].name, TIER_WEEKLY_LIMIT);
    }

    #[test]
    fn minimax_general_two_tiers_from_remaining_percent() {
        // The main path: the general bucket has 98% of 5 hours and 95% of the week left: 2% and 5% used
        let body = json!({
            "model_remains": [
                {
                    "model_name": "general",
                    "current_interval_remaining_percent": 98.0,
                    "current_weekly_remaining_percent": 95.0,
                    "current_interval_status": 1,
                    "current_weekly_status": 1,
                    "end_time": 1_780_329_600_000_i64,
                    "weekly_end_time": 1_780_848_000_000_i64
                },
                {
                    "model_name": "video",
                    "current_interval_remaining_percent": 100.0,
                    "current_weekly_remaining_percent": 100.0
                }
            ],
            "base_resp": { "status_code": 0, "status_msg": "success" }
        });
        let tiers = parse_minimax_tiers(&body);
        assert_eq!(tiers.len(), 2);
        assert_eq!(tiers[0].name, TIER_FIVE_HOUR);
        assert_eq!(tiers[0].utilization, 2.0);
        assert!(tiers[0].resets_at.is_some());
        assert_eq!(tiers[1].name, TIER_WEEKLY_LIMIT);
        assert_eq!(tiers[1].utilization, 5.0);
        assert!(tiers[1].resets_at.is_some());
    }

    #[test]
    fn minimax_skips_video_and_finds_general_in_any_position() {
        // Even with video first in the array and general after it, general is the one found.
        let body = json!({
            "model_remains": [
                {
                    "model_name": "video",
                    "current_interval_remaining_percent": 50.0,
                    "current_weekly_remaining_percent": 50.0
                },
                {
                    "model_name": "general",
                    "current_interval_remaining_percent": 80.0,
                    "current_weekly_remaining_percent": 70.0,
                    "current_interval_status": 1,
                    "current_weekly_status": 1
                }
            ]
        });
        let tiers = parse_minimax_tiers(&body);
        assert_eq!(tiers.len(), 2);
        // The general bucket is taken, not video (20% and 30%, not 50% and 50%)
        assert_eq!(tiers[0].utilization, 20.0);
        assert_eq!(tiers[1].utilization, 30.0);
    }

    #[test]
    fn minimax_missing_general_returns_empty() {
        // model_remains with only video, empty, or missing: no crash, and no tiers
        let body = json!({
            "model_remains": [
                {
                    "model_name": "video",
                    "current_interval_remaining_percent": 100.0,
                    "current_weekly_remaining_percent": 100.0
                }
            ]
        });
        assert!(parse_minimax_tiers(&body).is_empty());

        let body_empty: serde_json::Value = json!({ "model_remains": [] });
        assert!(parse_minimax_tiers(&body_empty).is_empty());

        let body_no_field = json!({});
        assert!(parse_minimax_tiers(&body_no_field).is_empty());
    }

    #[test]
    fn minimax_missing_percent_fields_skips_tier() {
        // A missing field only skips its own bucket; the other still shows
        let body = json!({
            "model_remains": [{
                "model_name": "general",
                "current_interval_remaining_percent": 60.0,
                "current_weekly_status": 1
                // no current_weekly_remaining_percent
            }]
        });
        let tiers = parse_minimax_tiers(&body);
        assert_eq!(tiers.len(), 1);
        assert_eq!(tiers[0].name, TIER_FIVE_HOUR);
        assert_eq!(tiers[0].utilization, 40.0);
    }

    #[test]
    fn minimax_negative_percent_passes_through() {
        // As agreed with parse_zhipu_token_tiers: a negative value or one above 100 is not clamped
        let body = json!({
            "model_remains": [{
                "model_name": "general",
                "current_interval_remaining_percent": -5.0,
                "current_weekly_remaining_percent": 150.0,
                "current_interval_status": 1,
                "current_weekly_status": 1
            }]
        });
        let tiers = parse_minimax_tiers(&body);
        assert_eq!(tiers.len(), 2);
        assert_eq!(tiers[0].utilization, 105.0); // 100 - (-5)
        assert_eq!(tiers[1].utilization, -50.0); // 100 - 150
    }

    #[test]
    fn minimax_weekly_status_3_skips_weekly_tier() {
        // A plan with no weekly limit: current_weekly_status=3 and remaining_percent always 100. No
        // weekly_limit tier may come out of it (or a false weekly bucket would show "0% used")
        let body = json!({
            "model_remains": [
                {
                    "model_name": "general",
                    "start_time": 1_780_347_600_000_i64,
                    "end_time": 1_780_365_600_000_i64,
                    "remains_time": 4_161_372_i64,
                    "current_interval_remaining_percent": 99,
                    "current_interval_status": 1,
                    "current_weekly_total_count": 0,
                    "current_weekly_usage_count": 0,
                    "weekly_start_time": 1_780_243_200_000_i64,
                    "weekly_end_time": 1_780_848_000_000_i64,
                    "weekly_remains_time": 486_561_372_i64,
                    "current_weekly_status": 3,
                    "current_weekly_remaining_percent": 100
                },
                {
                    "model_name": "video",
                    "current_interval_remaining_percent": 100,
                    "current_weekly_status": 3,
                    "current_weekly_remaining_percent": 100
                }
            ],
            "base_resp": { "status_code": 0, "status_msg": "success" }
        });
        let tiers = parse_minimax_tiers(&body);
        assert_eq!(tiers.len(), 1);
        assert_eq!(tiers[0].name, TIER_FIVE_HOUR);
        assert_eq!(tiers[0].utilization, 1.0);
        assert!(tiers[0].resets_at.is_some());
    }

    #[test]
    fn minimax_weekly_status_2_keeps_exhausted_weekly_tier() {
        // status=2: the week is used up (remaining_percent=0 as measured; the official console shows a red bar
        // and limits by the week). The weekly bucket still shows, as used up, and must not be skipped
        let body = json!({
            "model_remains": [{
                "model_name": "general",
                "current_interval_remaining_percent": 80.0,
                "current_weekly_remaining_percent": 0.0,
                "current_weekly_status": 2
            }]
        });
        let tiers = parse_minimax_tiers(&body);
        assert_eq!(tiers.len(), 2);
        assert_eq!(tiers[0].name, TIER_FIVE_HOUR);
        assert_eq!(tiers[0].utilization, 20.0);
        assert_eq!(tiers[1].name, TIER_WEEKLY_LIMIT);
        assert_eq!(tiers[1].utilization, 100.0);
    }

    #[test]
    fn zhipu_quota_base_routes_bigmodel_url_to_cn_endpoint() {
        assert_eq!(
            zhipu_quota_base("https://open.bigmodel.cn/api/paas/v4"),
            "https://open.bigmodel.cn"
        );
    }

    #[test]
    fn zhipu_quota_base_routes_z_ai_url_to_en_endpoint() {
        assert_eq!(
            zhipu_quota_base("https://api.z.ai/api/paas/v4"),
            "https://api.z.ai"
        );
    }

    #[test]
    fn zhipu_quota_base_defaults_to_en_for_unknown_url() {
        // With nothing that says Zhipu in the address, the international site is used (the more general entrance)
        assert_eq!(
            zhipu_quota_base("https://example.com/zhipu"),
            "https://api.z.ai"
        );
    }

    #[test]
    fn zhipu_quota_base_routes_uppercase_cn_url_to_cn_endpoint() {
        // Case does not matter, as in detect_provider, so that a preset URL in capitals is not quietly sent to
        // the international site
        assert_eq!(
            zhipu_quota_base("HTTPS://OPEN.BIGMODEL.CN/api/paas/v4"),
            "https://open.bigmodel.cn"
        );
        assert_eq!(
            zhipu_quota_base("https://Open.BigModel.cn/api/paas/v4"),
            "https://open.bigmodel.cn"
        );
    }

    /// Every address the app knows a vendor by (see `balance`'s tests for where they come from).
    fn known_addresses() -> impl Iterator<Item = &'static str> {
        include_str!("../tests/fixtures/vendor_addresses.txt")
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty() && !line.starts_with('#'))
    }

    /// The host as a plain split of the address: before the first `/`, `?` or `#`, after the last `@`, before `:`.
    fn split_host(url: &str) -> String {
        let trimmed = url.trim();
        let rest = trimmed.split_once("://").map_or(trimmed, |(_, rest)| rest);
        let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
        let host_port = authority.rsplit('@').next().unwrap_or(authority);
        let host = match host_port.strip_prefix('[') {
            Some(ipv6) => ipv6.split(']').next().unwrap_or(ipv6),
            None => host_port.split(':').next().unwrap_or(host_port),
        };
        host.trim_end_matches('.').to_ascii_lowercase()
    }

    /// The plan whose host appears anywhere in the address, as a plain substring (MiniMax by the split host).
    fn named_anywhere(base_url: &str) -> Option<CodingPlanProvider> {
        let url = base_url.to_lowercase();
        let host = split_host(base_url);
        let split_host_is = |hosts: &[&str]| {
            !host.is_empty()
                && hosts
                    .iter()
                    .any(|h| host == *h || host.ends_with(&format!(".{h}")))
        };
        if url.contains("api.kimi.com/coding") {
            Some(CodingPlanProvider::Kimi)
        } else if url.contains("bigmodel.cn") {
            Some(CodingPlanProvider::ZhipuCn)
        } else if url.contains("api.z.ai") {
            Some(CodingPlanProvider::ZhipuEn)
        } else if split_host_is(&["api.minimaxi.com", "api.minimax.cn"]) {
            Some(CodingPlanProvider::MiniMaxCn)
        } else if split_host_is(&["api.minimax.io"]) {
            Some(CodingPlanProvider::MiniMaxEn)
        } else if url.contains("zenmux") {
            Some(CodingPlanProvider::ZenMux)
        } else if url.contains("opencode.ai/zen/go") || url.contains("opencode.ai/inference/go") {
            Some(CodingPlanProvider::OpencodeGo)
        } else if url.contains("api.commandcode.ai/provider") {
            Some(CodingPlanProvider::CommandCode)
        } else if url.contains("volces.com/api/plan") || url.contains("volces.com/api/coding") {
            Some(CodingPlanProvider::Volcengine)
        } else {
            None
        }
    }

    #[test]
    fn every_known_address_names_the_same_plan_and_zhipu_site_by_its_host() {
        let mut differ = Vec::new();
        for address in known_addresses() {
            let (by_host, by_name) = (detect_provider(address), named_anywhere(address));
            if by_host != by_name {
                differ.push(format!(
                    "{address}: {by_host:?} by host, {by_name:?} by substring"
                ));
            }
            let zhipu = matches!(
                by_host,
                Some(CodingPlanProvider::ZhipuCn | CodingPlanProvider::ZhipuEn)
            );
            let cn_by_name = address.to_lowercase().contains("bigmodel.cn");
            if zhipu && (zhipu_quota_base(address) == "https://open.bigmodel.cn") != cn_by_name {
                differ.push(format!(
                    "{address}: Zhipu site {}",
                    zhipu_quota_base(address)
                ));
            }
        }
        assert!(differ.is_empty(), "{}", differ.join("\n"));
    }

    #[test]
    fn a_plan_named_outside_the_host_is_not_sent_the_key() {
        for address in [
            "https://gateway.example.com/open.bigmodel.cn/api/anthropic",
            "https://notbigmodel.cn/v1",
            "https://bigmodel.cn.example.com/api/paas/v4",
            "https://example.com/?next=https://api.z.ai",
            "https://api.z.ai.example.com/api/paas/v4",
            "https://gateway.example.com/api.kimi.com/coding/v1",
            "https://myopencode.ai/zen/go/v1",
            "https://gateway.example.com/opencode.ai/inference/go/v1",
            "https://gateway.example.com/api.commandcode.ai/provider",
            "https://notvolces.com/api/coding",
            "https://gateway.example.com/ark.cn-beijing.volces.com/api/plan/v3",
        ] {
            assert!(named_anywhere(address).is_some(), "{address}");
            assert_eq!(detect_provider(address), None, "{address}");
        }
        // the international site, with the China site's name in its query, is asked as the international site
        let address = "https://api.z.ai/api/paas/v4?mirror=open.bigmodel.cn";
        assert_eq!(named_anywhere(address), Some(CodingPlanProvider::ZhipuCn));
        assert_eq!(detect_provider(address), Some(CodingPlanProvider::ZhipuEn));
        assert_eq!(zhipu_quota_base(address), "https://api.z.ai");
    }

    #[test]
    fn volcengine_afp_three_windows_from_official_example() {
        // The example answer of GetAFPUsage in the official docs, word for word: 5 hours 25%, weekly 30%,
        // monthly 42.525%. AFPDaily is hidden by the console and must be skipped.
        let result = json!({
            "PlanType": "Large",
            "AFPFiveHour": { "Quota": 50.0,   "Used": 12.5,  "SubscribeTime": 1778788800000_i64, "ResetTime": 1778806800000_i64 },
            "AFPDaily":    { "Quota": 100.0,  "Used": 22.5,  "SubscribeTime": 1778716800000_i64, "ResetTime": 1778803200000_i64 },
            "AFPWeekly":   { "Quota": 500.0,  "Used": 150.0, "SubscribeTime": 1778457600000_i64, "ResetTime": 1779062400000_i64 },
            "AFPMonthly":  { "Quota": 2000.0, "Used": 850.5, "SubscribeTime": 1777939200000_i64, "ResetTime": 1780531200000_i64 }
        });
        let tiers = parse_afp_tiers(&result);
        assert_eq!(
            tiers.len(),
            3,
            "daily is skipped, leaving 5 hours, week and month"
        );
        assert_eq!(tiers[0].name, TIER_FIVE_HOUR);
        assert!((tiers[0].utilization - 25.0).abs() < 1e-9);
        assert!(tiers[0].resets_at.is_some());
        assert_eq!(tiers[1].name, TIER_WEEKLY_LIMIT);
        assert!((tiers[1].utilization - 30.0).abs() < 1e-9);
        assert_eq!(tiers[2].name, TIER_MONTHLY);
        assert!((tiers[2].utilization - 42.525).abs() < 1e-9);
        assert!(tiers[2].resets_at.is_some());
    }

    #[test]
    fn volcengine_afp_zero_quota_windows_treated_as_unbound() {
        // Signed, but no Agent Plan: every window has Quota=0, so the result is empty and the caller tries the
        // Coding Plan.
        let result = json!({
            "PlanType": "",
            "AFPFiveHour": { "Quota": 0.0, "Used": 0.0 },
            "AFPWeekly":   { "Quota": 0.0, "Used": 0.0 },
            "AFPMonthly":  { "Quota": 0.0, "Used": 0.0 }
        });
        assert!(parse_afp_tiers(&result).is_empty());
    }

    #[test]
    fn volcengine_afp_partial_windows_only_subscribed_ones() {
        // Only the 5-hour window has an allowance (no weekly or monthly): one tier comes out.
        let result = json!({
            "AFPFiveHour": { "Quota": 40.0, "Used": 10.0, "ResetTime": 1778806800000_i64 },
            "AFPWeekly":   { "Quota": 0.0,  "Used": 0.0 }
        });
        let tiers = parse_afp_tiers(&result);
        assert_eq!(tiers.len(), 1);
        assert_eq!(tiers[0].name, TIER_FIVE_HOUR);
        assert!((tiers[0].utilization - 25.0).abs() < 1e-9);
    }

    #[test]
    fn volcengine_coding_plan_real_response_levels() {
        // A real GetCodingPlanUsage answer (measured by a user, 2026-06-21): the field is `Level` (not `Type`),
        // percentages only, ResetTimestamp in seconds; a session with no open window answers -1: no reset time.
        let result = json!({
            "Status": "Running",
            "UpdateTimestamp": 1782053286_i64,
            "QuotaUsage": [
                { "Level": "session", "Percent": 0.0,      "ResetTimestamp": -1_i64 },
                { "Level": "weekly",  "Percent": 1.672568, "ResetTimestamp": 1782057600_i64 },
                { "Level": "monthly", "Percent": 0.836284, "ResetTimestamp": 1784303999_i64 }
            ]
        });
        let tiers = parse_coding_plan_tiers(&result);
        assert_eq!(tiers.len(), 3);
        assert_eq!(tiers[0].name, TIER_FIVE_HOUR);
        assert!((tiers[0].utilization - 0.0).abs() < 1e-9);
        assert!(
            tiers[0].resets_at.is_none(),
            "a session with ResetTimestamp=-1 has no reset time"
        );
        assert_eq!(tiers[1].name, TIER_WEEKLY_LIMIT);
        assert!((tiers[1].utilization - 1.672568).abs() < 1e-6);
        assert!(tiers[1].resets_at.is_some());
        assert_eq!(tiers[2].name, TIER_MONTHLY);
        assert!((tiers[2].utilization - 0.836284).abs() < 1e-6);
    }

    #[test]
    fn volcengine_coding_plan_unknown_window_skipped_and_missing_array_empty() {
        let result = json!({
            "QuotaUsage": [
                { "Level": "daily", "Percent": 9.0 },
                { "Level": "weekly", "Percent": 20.0 }
            ]
        });
        let tiers = parse_coding_plan_tiers(&result);
        assert_eq!(tiers.len(), 1, "the unknown daily window is skipped");
        assert_eq!(tiers[0].name, TIER_WEEKLY_LIMIT);

        assert!(parse_coding_plan_tiers(&json!({})).is_empty());
    }

    #[test]
    fn volcengine_region_derivation() {
        assert_eq!(
            volcengine_region("https://ark.cn-beijing.volces.com/api/coding"),
            "cn-beijing"
        );
        // The data-side host of another region is read by its part of the name.
        assert_eq!(
            volcengine_region("https://ark.cn-shanghai.volces.com/api/coding/v3"),
            "cn-shanghai"
        );
        // With no part that names a region, the default cn-beijing.
        assert_eq!(
            volcengine_region("https://example.com/api/coding"),
            "cn-beijing"
        );
    }

    #[test]
    fn volcengine_canonical_query_is_sorted_and_encoded() {
        // Sorted by key: Action < Region < Version; a `-` in a value is unreserved and is not encoded.
        assert_eq!(
            volcengine_canonical_query("GetAFPUsage", "cn-beijing"),
            "Action=GetAFPUsage&Region=cn-beijing&Version=2024-01-01"
        );
    }

    #[test]
    fn volcengine_sign_structure_and_determinism() {
        // There is no reference vector from the server, so this fixes the signature's structure and that it is
        // the same every time (enough to catch a wrong header order, scope suffix, algorithm prefix or empty-body
        // hash). That it is really right rests on users' measurements.
        let now = chrono::DateTime::parse_from_rfc3339("2024-06-21T00:00:00Z")
            .unwrap()
            .with_timezone(&chrono::Utc);
        let region = "cn-beijing";
        let query = volcengine_canonical_query("GetAFPUsage", region);
        let (auth, x_date, x_content) =
            volcengine_sign("AKLTtest", "secretkey", region, &query, b"", now);

        // The SHA-256 of an empty body (a fixed value) shows the body was empty.
        assert_eq!(
            x_content,
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        // X-Date looks like 20240621T000000Z.
        assert_eq!(x_date, "20240621T000000Z");
        // The Authorization's structure: an algorithm with no AWS4 prefix, a scope ending in ark/request, the
        // fixed SignedHeaders.
        assert!(
            auth.starts_with("HMAC-SHA256 Credential=AKLTtest/20240621/cn-beijing/ark/request,"),
            "unexpected credential/scope: {auth}"
        );
        assert!(
            auth.contains("SignedHeaders=host;x-date;x-content-sha256;content-type,"),
            "unexpected signed headers: {auth}"
        );
        // The Signature is 64 hex digits.
        let sig = auth.rsplit("Signature=").next().unwrap();
        assert_eq!(sig.len(), 64);
        assert!(sig.bytes().all(|b| b.is_ascii_hexdigit()));

        // The same input gives the same output.
        let (auth2, _, _) = volcengine_sign("AKLTtest", "secretkey", region, &query, b"", now);
        assert_eq!(auth, auth2);
    }

    #[test]
    fn volcengine_auth_error_code_detection_and_extraction() {
        assert!(volcengine_is_auth_error_code("AccessDenied"));
        assert!(volcengine_is_auth_error_code("SignatureDoesNotMatch"));
        assert!(volcengine_is_auth_error_code("InvalidAuthorization"));
        assert!(volcengine_is_auth_error_code("Unauthorized"));
        assert!(!volcengine_is_auth_error_code("InvalidParameter.Action"));
        assert!(!volcengine_is_auth_error_code("InternalError"));

        // Taking out ResponseMetadata.Error
        let body = json!({
            "ResponseMetadata": { "RequestId": "x", "Error": { "Code": "AccessDenied", "Message": "no permission" } }
        });
        let (code, msg) = volcengine_response_error(&body).expect("an Error is taken out");
        assert_eq!(code, "AccessDenied");
        assert_eq!(msg, "no permission");

        // None when there is no Error
        let ok_body = json!({ "ResponseMetadata": { "RequestId": "x" }, "Result": {} });
        assert!(volcengine_response_error(&ok_body).is_none());
    }

    // Which way a transport failure goes: one that may pass is an Err (the page retries), one that will not is
    // Ok(success: false).
    //
    // The ZenMux branch can point at any base_url, so a local listener drives the real HTTP path and fixes where
    // a failed send, a body cut short, a 4xx and bad JSON each end up. The balance and subscription services fold
    // errors the same way, so these cases stand for all three.

    use super::get_coding_plan_quota;
    use std::io::{Read, Write};

    /// Another test in this process may set HTTP_PROXY for a while (the http client's loopback test); NO_PROXY
    /// keeps requests to this computer direct.
    fn ensure_no_proxy_for_loopback() {
        static ONCE: std::sync::Once = std::sync::Once::new();
        ONCE.call_once(|| {
            std::env::set_var("NO_PROXY", "127.0.0.1,localhost");
            std::env::set_var("no_proxy", "127.0.0.1,localhost");
        });
    }

    /// A local HTTP server that serves one connection. `response=None` reads the request and hangs up (a
    /// connection lost before the answer). Returns a base_url that reaches the ZenMux branch.
    fn spawn_once_server(response: Option<String>) -> (String, std::thread::JoinHandle<()>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind local listener");
        let port = listener.local_addr().expect("local addr").port();
        let handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 2048];
                let _ = stream.read(&mut buf);
                if let Some(resp) = response {
                    let _ = stream.write_all(resp.as_bytes());
                    let _ = stream.flush();
                }
            }
        });
        (format!("http://127.0.0.1:{port}/zenmux"), handle)
    }

    fn http_response(status_line: &str, body: &str) -> String {
        format!(
            "HTTP/1.1 {status_line}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
            body.len()
        )
    }

    /// A local HTTP server that answers with `responses` in order and notes the path of each request.
    fn spawn_sequence_server(
        responses: Vec<Option<String>>,
    ) -> (
        String,
        std::sync::Arc<std::sync::Mutex<Vec<String>>>,
        std::thread::JoinHandle<()>,
    ) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind local listener");
        let port = listener.local_addr().expect("local addr").port();
        let captured_paths = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let captured_paths_clone = captured_paths.clone();
        let handle = std::thread::spawn(move || {
            for response in responses {
                if let Ok((mut stream, _)) = listener.accept() {
                    let mut buf = [0u8; 2048];
                    let _ = stream.read(&mut buf);
                    let text = String::from_utf8_lossy(&buf).to_string();
                    let path = text
                        .lines()
                        .next()
                        .and_then(|line| line.split_whitespace().nth(1))
                        .map(|path| path.to_string())
                        .unwrap_or_default();
                    captured_paths_clone.lock().unwrap().push(path);
                    if let Some(response) = response {
                        let _ = stream.write_all(response.as_bytes());
                        let _ = stream.flush();
                    }
                }
            }
        });
        (format!("http://127.0.0.1:{port}"), captured_paths, handle)
    }

    #[tokio::test]
    async fn transient_connection_refused_returns_err() {
        ensure_no_proxy_for_loopback();
        // The port is released right after binding: the connection is refused (the send fails)
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("local addr").port();
        drop(listener);

        let result = get_coding_plan_quota(
            &format!("http://127.0.0.1:{port}/zenmux"),
            "k",
            None,
            None,
            None,
            None,
            None,
        )
        .await;
        let err = result.expect_err("a failed send must be an Err (it may pass; the page retries)");
        assert!(err.contains("Network error"), "err={err}");
    }

    #[tokio::test]
    async fn transient_connection_closed_before_response_returns_err() {
        ensure_no_proxy_for_loopback();
        let (base_url, handle) = spawn_once_server(None);

        let result = get_coding_plan_quota(&base_url, "k", None, None, None, None, None).await;
        let err =
            result.expect_err("a connection lost before the answer must be an Err (it may pass)");
        assert!(err.contains("Network error"), "err={err}");
        handle.join().expect("server thread");
    }

    #[tokio::test]
    async fn transient_truncated_body_returns_err() {
        ensure_no_proxy_for_loopback();
        // Declares content-length: 100, writes a little and hangs up: the body is cut short.
        // This fixes that bytes() comes before parsing: such a failure must be an Err (it may pass), and must not
        // be taken for a "Failed to parse response" that will not, because reqwest reports it as a decode error.
        let (base_url, handle) = spawn_once_server(Some(
            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\npartial"
                .to_string(),
        ));

        let result = get_coding_plan_quota(&base_url, "k", None, None, None, None, None).await;
        let err =
            result.expect_err("a body cut short must be an Err (it may pass; the page retries)");
        assert!(err.contains("Failed to read response"), "err={err}");
        handle.join().expect("server thread");
    }

    #[tokio::test]
    async fn deterministic_http_401_stays_ok_with_auth_error() {
        ensure_no_proxy_for_loopback();
        let (base_url, handle) = spawn_once_server(Some(http_response("401 Unauthorized", "{}")));

        let quota = get_coding_plan_quota(&base_url, "k", None, None, None, None, None)
            .await
            .expect(
                "a refused credential will not pass: it stays Ok(success: false) with its text",
            );
        assert!(!quota.success);
        assert!(matches!(quota.credential_status, CredentialStatus::Expired));
        let err = quota.error.expect("an error text");
        assert!(err.contains("Authentication failed (HTTP 401"), "err={err}");
        handle.join().expect("server thread");
    }

    #[tokio::test]
    async fn deterministic_http_429_stays_ok_with_status_in_error() {
        ensure_no_proxy_for_loopback();
        let (base_url, handle) =
            spawn_once_server(Some(http_response("429 Too Many Requests", "slow down")));

        let quota = get_coding_plan_quota(&base_url, "k", None, None, None, None, None)
            .await
            .expect("a status other than 2xx stays Ok(success: false), the status kept in the text for the page to sort");
        assert!(!quota.success);
        // The page's isTransientUsageError takes the status from /http\s+(\d{3})/ to count a 429 as passing.
        // The wording is a contract between the two sides: do not change it.
        let err = quota.error.expect("an error text");
        assert!(err.contains("HTTP 429"), "err={err}");
        handle.join().expect("server thread");
    }

    #[tokio::test]
    async fn deterministic_invalid_json_body_stays_ok_with_parse_error() {
        ensure_no_proxy_for_loopback();
        // The whole body was read but is not JSON: a decode error, a parse failure that will not pass
        let (base_url, handle) = spawn_once_server(Some(http_response("200 OK", "not-json")));

        let quota = get_coding_plan_quota(&base_url, "k", None, None, None, None, None)
            .await
            .expect("a whole body that is not valid will not pass: it stays Ok(success: false)");
        assert!(!quota.success);
        let err = quota.error.expect("an error text");
        assert!(err.contains("Failed to parse response"), "err={err}");
        handle.join().expect("server thread");
    }

    /// A local HTTP server that serves one connection and keeps the raw request text (request line and headers),
    /// to check the URL query and the organization and project headers a team query sends. With `response=None`
    /// it only keeps the request and answers nothing.
    fn spawn_request_capturing_server(
        response: Option<String>,
    ) -> (
        String,
        std::sync::Arc<std::sync::Mutex<Option<String>>>,
        std::thread::JoinHandle<()>,
    ) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind local listener");
        let port = listener.local_addr().expect("local addr").port();
        let captured = std::sync::Arc::new(std::sync::Mutex::new(None::<String>));
        let captured_clone = captured.clone();
        let handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf: Vec<u8> = Vec::new();
                let mut tmp = [0u8; 4096];
                // A GET has no body: read up to the end of the headers (\r\n\r\n)
                while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    match stream.read(&mut tmp) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            buf.extend_from_slice(&tmp[..n]);
                            if buf.len() > 16 * 1024 {
                                break;
                            }
                        }
                    }
                }
                *captured_clone.lock().unwrap() = Some(String::from_utf8_lossy(&buf).into_owned());
                if let Some(resp) = response {
                    let _ = stream.write_all(resp.as_bytes());
                    let _ = stream.flush();
                }
            }
        });
        (format!("http://127.0.0.1:{port}/team"), captured, handle)
    }

    #[tokio::test]
    async fn zhipu_team_missing_creds_returns_not_found() {
        // The team plan needs the api_key, the organization ID and the project ID; without any one it answers
        // NotFound before touching the network.
        let cases: [(&str, Option<&str>, Option<&str>); 3] = [
            ("key", Some("org"), None),        // no project
            ("key", None, Some("proj")),       // no organization
            ("  ", Some("org"), Some("proj")), // empty api_key
        ];
        for (api_key, org, project) in cases {
            let q = get_coding_plan_quota(
                "https://open.bigmodel.cn/api/coding",
                api_key,
                None,
                None,
                Some("zhipu_team"),
                org,
                project,
            )
            .await
            .expect("a missing credential will not pass: it stays Ok(success: false)");
            assert!(!q.success, "must fail: api_key={api_key:?}");
            assert!(
                matches!(q.credential_status, CredentialStatus::NotFound),
                "must be NotFound: api_key={api_key:?}"
            );
        }

        // The name is compared without case (eq_ignore_ascii_case): in capitals it still reaches the team branch
        // and answers with the hint.
        let msg = get_coding_plan_quota(
            "https://open.bigmodel.cn/api/coding",
            "key",
            None,
            None,
            Some("Zhipu_Team"),
            None,
            None,
        )
        .await
        .expect("ok")
        .error
        .expect("an error text");
        assert!(
            msg.contains("API key + organization ID + project ID"),
            "err={msg}"
        );
    }

    #[tokio::test]
    async fn zhipu_team_request_carries_type2_and_org_project_headers() {
        ensure_no_proxy_for_loopback();
        // The answer has the personal plan's shape: two TOKENS_LIMIT entries (unit 3 and 6) give five_hour and
        // weekly.
        let body = serde_json::json!({
            "success": true,
            "data": {
                "level": "max",
                "limits": [
                    { "type": "TOKENS_LIMIT", "unit": 3, "number": 5, "percentage": 26.0 },
                    { "type": "TOKENS_LIMIT", "unit": 6, "number": 1, "percentage": 5.0 }
                ]
            }
        });
        let body_str = body.to_string();
        let resp = format!(
            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body_str}",
            body_str.len()
        );
        let (base, captured, handle) = spawn_request_capturing_server(Some(resp));

        let quota = query_zhipu_team_at(&base, "team-key", "org-xxx", "proj_xxx")
            .await
            .expect("2xx with a valid body succeeds");
        handle.join().expect("server thread");

        // The shape of the request (as in token-monitor's zaiTeamLimits): the same path with ?type=2, the
        // bigmodel-organization and bigmodel-project headers, and the authorization header. reqwest and hyper
        // send header names in lower case, so the whole text is lowered before matching.
        let raw = captured
            .lock()
            .unwrap()
            .clone()
            .expect("the request was kept");
        let raw_lc = raw.to_lowercase();
        assert!(raw_lc.contains("/team?type=2"), "no ?type=2: {raw}");
        assert!(
            raw_lc.contains("bigmodel-organization: org-xxx"),
            "no organization header: {raw}"
        );
        assert!(
            raw_lc.contains("bigmodel-project: proj_xxx"),
            "no project header: {raw}"
        );
        assert!(
            raw_lc.contains("authorization: team-key"),
            "no authorization header: {raw}"
        );

        // Parsing reuses the personal plan's zhipu_quota_from_body and parse_zhipu_token_tiers.
        assert!(quota.success);
        assert_eq!(quota.tiers.len(), 2);
        assert_eq!(quota.tiers[0].name, TIER_FIVE_HOUR);
        assert_eq!(quota.tiers[0].utilization, 26.0);
        assert_eq!(quota.tiers[1].name, TIER_WEEKLY_LIMIT);
        assert_eq!(quota.tiers[1].utilization, 5.0);
    }

    /// The body as measured on 2026-10-18 with a pay-by-use key of the China site that has no plan.
    const ZHIPU_NO_PLAN_BODY: &str =
        r#"{"code":500,"msg":"当前用户不存在coding plan","success":false}"#;

    #[test]
    fn zhipu_no_plan_body_is_told_apart_from_other_errors() {
        let no_plan: serde_json::Value = serde_json::from_str(ZHIPU_NO_PLAN_BODY).unwrap();
        match zhipu_outcome_from_body(&no_plan) {
            CodingPlanOutcome::ZhipuNoPlan(quota) => {
                // A caller that does not fall back (the dialog's test) still gets the original failure text
                assert!(!quota.success);
                assert!(quota.error.unwrap().contains("coding plan"));
            }
            CodingPlanOutcome::Quota(_) => panic!("no plan must come back on its own"),
        }

        for body in [
            json!({ "code": 500, "msg": "The current user does not have a coding plan", "success": false }),
            json!({ "code": 500, "msg": "Coding Plan not exist", "success": false }),
        ] {
            assert!(
                matches!(
                    zhipu_outcome_from_body(&body),
                    CodingPlanOutcome::ZhipuNoPlan(_)
                ),
                "{body}"
            );
        }

        // Another business error, a mention of the plan that does not say "none", and a success that is not
        // false: none of these is "no plan"
        for body in [
            json!({ "code": 1001, "msg": "令牌已过期或验证不正确", "success": false }),
            json!({ "code": 500, "msg": "coding plan 查询超时", "success": false }),
            json!({ "code": 500, "msg": "当前用户不存在coding plan" }),
            json!({ "success": true, "data": { "limits": [] } }),
        ] {
            assert!(
                matches!(zhipu_outcome_from_body(&body), CodingPlanOutcome::Quota(_)),
                "{body}"
            );
        }
    }

    #[tokio::test]
    async fn zhipu_personal_query_routes_plan_no_plan_and_auth_failure() {
        ensure_no_proxy_for_loopback();

        // With a plan: the plan's tiers
        let plan_body = json!({
            "success": true,
            "data": {
                "level": "pro",
                "limits": [{ "type": "TOKENS_LIMIT", "unit": 3, "number": 5, "percentage": 12.0 }]
            }
        })
        .to_string();
        let (base, handle) = spawn_once_server(Some(http_response("200 OK", &plan_body)));
        let outcome = query_zhipu_at(&base, "key").await.expect("ok");
        handle.join().unwrap();
        let CodingPlanOutcome::Quota(quota) = outcome else {
            panic!("with a plan there is no fallback to the balance");
        };
        assert!(quota.success);
        assert_eq!(quota.tiers[0].name, TIER_FIVE_HOUR);
        assert_eq!(quota.tiers[0].utilization, 12.0);

        // No plan (HTTP 200 with a business error): ZhipuNoPlan
        let (base, handle) = spawn_once_server(Some(http_response("200 OK", ZHIPU_NO_PLAN_BODY)));
        let outcome = query_zhipu_at(&base, "key").await.expect("ok");
        handle.join().unwrap();
        assert!(matches!(outcome, CodingPlanOutcome::ZhipuNoPlan(_)));

        // A bad key is still a refused credential, with no fallback to the balance
        let (base, handle) = spawn_once_server(Some(http_response(
            "401 Unauthorized",
            r#"{"error":{"code":"1000","message":"身份验证失败。"}}"#,
        )));
        let outcome = query_zhipu_at(&base, "bad").await.expect("ok");
        handle.join().unwrap();
        let CodingPlanOutcome::Quota(quota) = outcome else {
            panic!("a refused credential does not fall back to the balance");
        };
        assert!(!quota.success);
        assert!(matches!(quota.credential_status, CredentialStatus::Expired));
        assert!(quota.error.unwrap().contains("Authentication failed"));
    }
}
