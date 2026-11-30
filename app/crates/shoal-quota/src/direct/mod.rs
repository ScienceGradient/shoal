//! Plan usage asked of the vendor with the client's own sign-in.
//!
//! Each client's OAuth credential is read where the client keeps it (the macOS Keychain, or its credential file)
//! and the vendor's usage endpoint is asked with it. Nothing here signs in, renews a token or writes a
//! credential: a token that has expired stays expired until the client itself has run. This way is used only
//! for a client the person chose it for.

pub mod grok;

use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::subscription::{
    extra_usage_from, now_millis, sort_claude_tiers, unix_ts_to_iso, weekly_scoped_tier,
    window_seconds_to_tier_name, CredentialStatus, QuotaTier, ResetCredits, SubscriptionQuota,
    KNOWN_TIERS, TIER_GEMINI_FLASH, TIER_GEMINI_FLASH_LITE, TIER_GEMINI_PRO,
};

/// The entry of Claude's OAuth credential, as it sits inside the credential JSON
#[derive(Deserialize)]
struct ClaudeOAuthEntry {
    #[serde(rename = "accessToken")]
    access_token: Option<String>,
    #[serde(rename = "expiresAt")]
    expires_at: Option<serde_json::Value>,
    #[serde(rename = "refreshToken")]
    refresh_token: Option<String>,
    #[serde(rename = "refreshTokenExpiresAt")]
    refresh_token_expires_at: Option<serde_json::Value>,
}

/// Claude's OAuth credential.
///
/// The places it is looked for, in order:
/// 1. The macOS Keychain (the current user's account first, then by service alone)
/// 2. The credential file ~/.claude/.credentials.json
///
/// The JSON, under either key:
/// {"claudeAiOauth": {"accessToken": "...", "expiresAt": ...}}
/// {"claude.ai_oauth": {"accessToken": "...", "expiresAt": ...}}
fn read_claude_credentials() -> (Option<String>, CredentialStatus, Option<String>) {
    // First the macOS Keychain
    #[cfg(target_os = "macos")]
    {
        if let Some(result) = read_claude_credentials_from_keychain() {
            return result;
        }
    }

    // Then the credential file
    read_claude_credentials_from_file()
}

/// Claude's credential from the macOS Keychain
#[cfg(target_os = "macos")]
fn read_claude_credentials_from_keychain(
) -> Option<(Option<String>, CredentialStatus, Option<String>)> {
    let account = std::env::var("USER").ok().filter(|user| !user.is_empty());
    read_claude_credentials_from_keychain_with(account.as_deref(), |command| command.output())
}

#[cfg(target_os = "macos")]
fn read_claude_credentials_from_keychain_with(
    account: Option<&str>,
    run: impl FnMut(&mut std::process::Command) -> std::io::Result<std::process::Output>,
) -> Option<(Option<String>, CredentialStatus, Option<String>)> {
    claude_keychain_json_with(account, run).map(|json| parse_claude_credentials_json(&json))
}

/// The Keychain item that holds Claude's sign-in, as JSON; `None` when the Keychain cannot be read or has none
/// (the file is tried next).
#[cfg(target_os = "macos")]
fn claude_keychain_json_with(
    account: Option<&str>,
    mut run: impl FnMut(&mut std::process::Command) -> std::io::Result<std::process::Output>,
) -> Option<String> {
    for account in account.into_iter().map(Some).chain(std::iter::once(None)) {
        let mut command = std::process::Command::new("security");
        command.args(["find-generic-password", "-s", "Claude Code-credentials"]);
        if let Some(account) = account {
            command.args(["-a", account]);
        }
        command.arg("-w");

        let output = match run(&mut command) {
            Ok(output) if output.status.success() => output,
            Ok(output) if output.status.code() == Some(SECURITY_ITEM_NOT_FOUND) => continue,
            _ => return None,
        };
        let Ok(json_str) = String::from_utf8(output.stdout) else {
            continue;
        };
        let json = json_str.trim();
        // An item of the same name may hold only mcpOAuth: with no Claude token the search goes on, and falls
        // back to the file in the end. An expired Claude token is still this account's credential, and keeps
        // its expired or refresh-pending state.
        if parse_claude_credentials_json(json).0.is_some() {
            return Some(json.to_string());
        }
    }
    None
}

/// Claude's credential from the file
fn read_claude_credentials_from_file() -> (Option<String>, CredentialStatus, Option<String>) {
    let cred_path = shoal_base::config::get_claude_config_dir().join(".credentials.json");

    if !cred_path.exists() {
        return (None, CredentialStatus::NotFound, None);
    }

    let content = match std::fs::read_to_string(&cred_path) {
        Ok(c) => c,
        Err(e) => {
            return (
                None,
                CredentialStatus::ParseError,
                Some(format!("Failed to read credentials file: {e}")),
            );
        }
    };

    parse_claude_credentials_json(&content)
}

/// Parses Claude's credential JSON (the Keychain's and the file's alike)
fn parse_claude_credentials_json(
    content: &str,
) -> (Option<String>, CredentialStatus, Option<String>) {
    let parsed: serde_json::Value = match serde_json::from_str(content) {
        Ok(v) => v,
        Err(e) => {
            return (
                None,
                CredentialStatus::ParseError,
                Some(format!("Failed to parse credentials JSON: {e}")),
            );
        }
    };

    // Either key name
    let entry_value = parsed
        .get("claudeAiOauth")
        .or_else(|| parsed.get("claude.ai_oauth"));

    let entry_value = match entry_value {
        Some(v) => v,
        None => {
            return (
                None,
                CredentialStatus::ParseError,
                Some("No OAuth entry found in credentials".to_string()),
            );
        }
    };

    let entry: ClaudeOAuthEntry = match serde_json::from_value(entry_value.clone()) {
        Ok(e) => e,
        Err(e) => {
            return (
                None,
                CredentialStatus::ParseError,
                Some(format!("Failed to parse OAuth entry: {e}")),
            );
        }
    };

    let access_token = match entry.access_token {
        Some(t) if !t.is_empty() => t,
        _ => {
            return (
                None,
                CredentialStatus::ParseError,
                Some("accessToken is empty or missing".to_string()),
            );
        }
    };

    // Has the token expired?
    if let Some(expires_at) = entry.expires_at {
        if is_token_expired(&expires_at) {
            // The access token changes every few hours, and Claude Code renews it with the refresh token the
            // next time it runs; while the refresh token is there the sign-in has not expired.
            let refreshable = entry.refresh_token.is_some_and(|t| !t.is_empty())
                && !entry
                    .refresh_token_expires_at
                    .as_ref()
                    .is_some_and(is_token_expired);
            return if refreshable {
                (
                    Some(access_token),
                    CredentialStatus::RefreshPending,
                    Some(
                        "Access token has expired; Claude Code refreshes it the next time it runs"
                            .to_string(),
                    ),
                )
            } else {
                (
                    Some(access_token),
                    CredentialStatus::Expired,
                    Some("OAuth token has expired".to_string()),
                )
            };
        }
    }

    (Some(access_token), CredentialStatus::Valid, None)
}

/// Whether a token has expired; the time may be a Unix timestamp (seconds or milliseconds) or an ISO string
fn is_token_expired(expires_at: &serde_json::Value) -> bool {
    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();

    match expires_at {
        serde_json::Value::Number(n) => {
            if let Some(ts) = n.as_u64() {
                // Seconds or milliseconds (a timestamp in milliseconds is above 1e12)
                let ts_secs = if ts > 1_000_000_000_000 {
                    ts / 1000
                } else {
                    ts
                };
                ts_secs < now_secs
            } else {
                false
            }
        }
        serde_json::Value::String(s) => {
            // Try ISO 8601
            if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(s) {
                (dt.timestamp() as u64) < now_secs
            } else if let Ok(dt) = chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%dT%H:%M:%S%.f")
            {
                (dt.and_utc().timestamp() as u64) < now_secs
            } else {
                false // a time that cannot be parsed has not passed
            }
        }
        _ => false,
    }
}

/// One window in the answer of Claude's OAuth usage API
#[derive(Deserialize)]
struct ApiUsageWindow {
    utilization: Option<f64>,
    resets_at: Option<String>,
}

/// Claude's plan usage, asked of Anthropic.
///
/// A transport failure that may pass (network, timeout, the body cut short) is an `Err` (the page retries and
/// keeps the last good answer); a failure that will not pass (refused, a status other than 2xx, a body that is
/// not JSON) is `Ok(success: false)`. The codex and gemini queries keep the same rule.
async fn query_claude_quota(access_token: &str) -> Result<SubscriptionQuota, String> {
    let client = shoal_base::http_client::get();

    let resp = client
        .get("https://api.anthropic.com/api/oauth/usage")
        .header("Authorization", format!("Bearer {access_token}"))
        .header("anthropic-beta", "oauth-2025-04-20")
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
        return Ok(SubscriptionQuota::error(
            "claude",
            CredentialStatus::Expired,
            format!("Authentication failed (HTTP {status}). Please re-login with Claude CLI."),
        ));
    }

    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        return Ok(SubscriptionQuota::error(
            "claude",
            CredentialStatus::Valid,
            format!("API error (HTTP {status}): {body}"),
        ));
    }

    // Read the bytes, then parse: a body that cannot be read (timed out, connection lost) may pass, so it is an
    // Err; a whole body that does not parse will not. reqwest's json() reports both as a decode error.
    let raw = match resp.bytes().await {
        Ok(b) => b,
        Err(e) => return Err(format!("Failed to read API response: {e}")),
    };
    let body: serde_json::Value = match serde_json::from_slice(&raw) {
        Ok(v) => v,
        Err(e) => {
            return Ok(SubscriptionQuota::error(
                "claude",
                CredentialStatus::Valid,
                format!("Failed to parse API response: {e}"),
            ));
        }
    };

    Ok(parse_claude_quota(&body))
}

/// Reads both the old top-level windows and the newer per-model weekly limits into `QuotaTier`s, the one shape
/// the query, the cache and the page share.
pub(crate) fn parse_claude_quota(body: &serde_json::Value) -> SubscriptionQuota {
    // The known windows
    let mut tiers = Vec::new();
    for &tier_name in KNOWN_TIERS {
        if let Some(window) = body.get(tier_name) {
            if let Ok(w) = serde_json::from_value::<ApiUsageWindow>(window.clone()) {
                if let Some(util) = w.utilization {
                    tiers.push(QuotaTier {
                        name: tier_name.to_string(),
                        utilization: util,
                        resets_at: w.resets_at,
                        used_value_usd: None,
                        max_value_usd: None,
                    });
                }
            }
        }
    }

    // And any unknown one (the API may answer a new kind of window)
    if let Some(obj) = body.as_object() {
        for (key, value) in obj {
            if key == "extra_usage" || key == "limits" || KNOWN_TIERS.contains(&key.as_str()) {
                continue;
            }
            if let Ok(w) = serde_json::from_value::<ApiUsageWindow>(value.clone()) {
                if let Some(util) = w.utilization {
                    tiers.push(QuotaTier {
                        name: key.clone(),
                        utilization: util,
                        resets_at: w.resets_at,
                        used_value_usd: None,
                        max_value_usd: None,
                    });
                }
            }
        }
    }

    // A newer per-model limit replaces the old window of the same name. Each row is parsed on its own, so one
    // bad row does not cost the others.
    let mut scoped_tiers = HashSet::new();
    if let Some(limits) = body.get("limits").and_then(serde_json::Value::as_array) {
        for limit in limits {
            let Some(tier) = weekly_scoped_tier(limit) else {
                continue;
            };
            if !scoped_tiers.insert(tier.name.clone()) {
                continue;
            }
            if let Some(existing) = tiers.iter_mut().find(|t| t.name == tier.name) {
                *existing = tier;
            } else {
                tiers.push(tier);
            }
        }
    }
    sort_claude_tiers(&mut tiers);

    // Usage beyond the plan
    let extra_usage = body.get("extra_usage").and_then(extra_usage_from);

    SubscriptionQuota {
        tool: "claude".to_string(),
        credential_status: CredentialStatus::Valid,
        credential_message: None,
        success: true,
        tiers,
        extra_usage,
        reset_credits: None,
        credits_balance: None,
        source: None,
        error: None,
        queried_at: Some(now_millis()),
    }
}

#[derive(Deserialize)]
struct CodexAuthJson {
    auth_mode: Option<String>,
    tokens: Option<CodexTokens>,
    last_refresh: Option<String>,
}

#[derive(Deserialize)]
struct CodexTokens {
    access_token: Option<String>,
    account_id: Option<String>,
}

/// (access_token, account_id, status, message)
pub(crate) type CodexCredentials = (
    Option<String>,
    Option<String>,
    CredentialStatus,
    Option<String>,
);

/// Codex's OAuth credential.
///
/// The places it is looked for, in order:
/// 1. The macOS Keychain (service "Codex Auth", the account named after Codex's config folder)
/// 2. The credential file ~/.codex/auth.json
///
/// It counts only with auth_mode == "chatgpt" (OAuth); in API-key mode there is no usage to ask for.
fn read_codex_credentials() -> CodexCredentials {
    #[cfg(target_os = "macos")]
    {
        if let Some(result) = read_codex_credentials_from_keychain() {
            return result;
        }
    }

    read_codex_credentials_from_file()
}

/// Codex's credential from the macOS Keychain
#[cfg(target_os = "macos")]
fn read_codex_credentials_from_keychain() -> Option<CodexCredentials> {
    read_codex_keychain_secret()
        .ok()
        .flatten()
        .map(|json_str| parse_codex_credentials_json(&json_str))
}

/// The account name Codex keeps its sign-in under in the Keychain: `cli|` and the first 16 hex digits of the
/// SHA-256 of the canonical path of Codex's config folder (`compute_store_key` in codex-rs
/// `login/src/auth/storage.rs`). When the path cannot be made canonical it is used as it is, as upstream does.
#[cfg(target_os = "macos")]
fn codex_keychain_account(codex_home: &std::path::Path) -> String {
    use sha2::{Digest, Sha256};

    let canonical = codex_home
        .canonicalize()
        .unwrap_or_else(|_| codex_home.to_path_buf());
    let hex: String = Sha256::digest(canonical.to_string_lossy().as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    format!("cli|{}", &hex[..16])
}

/// The exit code of `security` when it finds no item (errSecItemNotFound).
#[cfg(target_os = "macos")]
const SECURITY_ITEM_NOT_FOUND: i32 = 44;

/// The sign-in JSON of the current Codex config folder in the Keychain. Every config folder shares the service
/// name, so the account name must be given: asked by service alone, `security` answers the first match, which
/// may be the sign-in of another config folder on this computer.
///
/// `Ok(None)`: there is certainly no such item. `Err`: it could not be read (access refused, `security` would
/// not run), and what is in it is unknown.
#[cfg(target_os = "macos")]
fn read_codex_keychain_secret() -> Result<Option<String>, String> {
    let account = codex_keychain_account(&shoal_base::config::get_codex_config_dir());
    let output = std::process::Command::new("security")
        .args([
            "find-generic-password",
            "-s",
            "Codex Auth",
            "-a",
            &account,
            "-w",
        ])
        .output()
        .map_err(|error| format!("security could not be run: {error}"))?;
    if output.status.code() == Some(SECURITY_ITEM_NOT_FOUND) {
        return Ok(None);
    }
    if !output.status.success() {
        return Err(format!(
            "security exited with {:?}: {}",
            output.status.code(),
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    let secret = String::from_utf8_lossy(&output.stdout);
    let secret = secret.trim();
    Ok((!secret.is_empty()).then(|| secret.to_string()))
}

/// Codex's credential from the file
fn read_codex_credentials_from_file() -> CodexCredentials {
    let auth_path = shoal_base::config::get_codex_auth_path();

    if !auth_path.exists() {
        return (None, None, CredentialStatus::NotFound, None);
    }

    let content = match std::fs::read_to_string(&auth_path) {
        Ok(c) => c,
        Err(e) => {
            return (
                None,
                None,
                CredentialStatus::ParseError,
                Some(format!("Failed to read Codex auth file: {e}")),
            );
        }
    };

    parse_codex_credentials_json(&content)
}

/// Parses Codex's credential JSON (the Keychain's and the file's alike)
pub(crate) fn parse_codex_credentials_json(content: &str) -> CodexCredentials {
    let auth: CodexAuthJson = match serde_json::from_str(content) {
        Ok(a) => a,
        Err(e) => {
            return (
                None,
                None,
                CredentialStatus::ParseError,
                Some(format!("Failed to parse Codex auth JSON: {e}")),
            );
        }
    };

    // Only OAuth mode has usage
    if auth.auth_mode.as_deref() != Some("chatgpt") {
        return (
            None,
            None,
            CredentialStatus::NotFound,
            Some("Codex not using OAuth mode".to_string()),
        );
    }

    let tokens = match auth.tokens {
        Some(t) => t,
        None => {
            return (
                None,
                None,
                CredentialStatus::ParseError,
                Some("No tokens in Codex auth".to_string()),
            );
        }
    };

    let access_token = match tokens.access_token {
        Some(t) if !t.is_empty() => t,
        _ => {
            return (
                None,
                None,
                CredentialStatus::ParseError,
                Some("access_token is empty or missing".to_string()),
            );
        }
    };

    // The token may be stale (more than 8 days since the last refresh)
    if let Some(ref last_refresh) = auth.last_refresh {
        if is_codex_token_stale(last_refresh) {
            return (
                Some(access_token),
                tokens.account_id,
                CredentialStatus::Expired,
                Some("Codex token may be stale (>8 days since last refresh)".to_string()),
            );
        }
    }

    (
        Some(access_token),
        tokens.account_id,
        CredentialStatus::Valid,
        None,
    )
}

/// Whether Codex's token may be stale (the Codex CLI refreshes it by itself after 8 days)
fn is_codex_token_stale(last_refresh: &str) -> bool {
    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();

    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(last_refresh) {
        let age_secs = now_secs.saturating_sub(dt.timestamp() as u64);
        age_secs > 8 * 24 * 3600
    } else {
        false
    }
}

#[derive(Deserialize)]
struct CodexRateLimitWindow {
    used_percent: Option<f64>,
    limit_window_seconds: Option<i64>,
    reset_at: Option<i64>,
}

#[derive(Deserialize)]
struct CodexRateLimit {
    primary_window: Option<CodexRateLimitWindow>,
    secondary_window: Option<CodexRateLimitWindow>,
}

#[derive(Deserialize)]
struct CodexUsageResponse {
    rate_limit: Option<CodexRateLimit>,
    /// Taken as it comes and picked apart later: a wrong shape only hides the balance and must not fail the
    /// parse of the whole quota
    credits: Option<serde_json::Value>,
}

/// The `credits` of `wham/usage`: `{has_credits, unlimited, balance}`. The balance is a string as measured
/// ("62500"); a number is accepted too (as CodexBar does). Nothing is shown when it is unlimited, absent or 0
pub(crate) fn parse_codex_credits_balance(credits: &serde_json::Value) -> Option<f64> {
    if credits.get("has_credits").and_then(|v| v.as_bool()) != Some(true)
        || credits.get("unlimited").and_then(|v| v.as_bool()) == Some(true)
    {
        return None;
    }
    let balance = match credits.get("balance")? {
        serde_json::Value::Number(n) => n.as_f64()?,
        serde_json::Value::String(s) => s.trim().parse::<f64>().ok()?,
        _ => return None,
    };
    (balance.is_finite() && balance > 0.0).then_some(balance)
}

#[derive(Deserialize)]
struct CodexResetCreditsResponse {
    #[serde(default)]
    credits: Vec<CodexResetCreditEntry>,
}

#[derive(Deserialize)]
struct CodexResetCreditEntry {
    status: Option<String>,
    expires_at: Option<String>,
}

/// Parses `wham/rate-limit-reset-credits`. `available_count` is not trusted: the entries with status ==
/// "available" that have not expired are counted here (as CodexBar does), the earliest expiry first
fn parse_codex_reset_credits(
    raw: &[u8],
    now: chrono::DateTime<chrono::Utc>,
) -> Option<ResetCredits> {
    let body: CodexResetCreditsResponse = serde_json::from_slice(raw).ok()?;
    let mut expiries: Vec<Option<chrono::DateTime<chrono::Utc>>> = body
        .credits
        .into_iter()
        .filter(|credit| credit.status.as_deref() == Some("available"))
        .filter_map(|credit| match credit.expires_at {
            None => Some(None),
            // An expiry that cannot be read counts as never: better one shown too many than one swallowed
            Some(raw) => match chrono::DateTime::parse_from_rfc3339(&raw) {
                Ok(at) => {
                    let at = at.with_timezone(&chrono::Utc);
                    (at > now).then_some(Some(at))
                }
                Err(_) => Some(None),
            },
        })
        .collect();
    // None (never expires) comes last
    expiries.sort_by_key(|at| (at.is_none(), *at));
    Some(ResetCredits {
        expires_at: expiries
            .into_iter()
            .map(|at| at.map(|at| at.to_rfc3339()))
            .collect(),
    })
}

/// The saved limit resets. It rides along with the quota: any failure only answers None and never costs the
/// quota itself
async fn query_codex_reset_credits(
    access_token: &str,
    account_id: Option<&str>,
) -> Option<ResetCredits> {
    let mut req = shoal_base::http_client::get()
        .get("https://chatgpt.com/backend-api/wham/rate-limit-reset-credits")
        .header("Authorization", format!("Bearer {access_token}"))
        .header("User-Agent", "codex-cli")
        .header("Accept", "application/json")
        .header("OpenAI-Beta", "codex-1");
    if let Some(id) = account_id {
        req = req.header("ChatGPT-Account-Id", id);
    }
    let resp = req
        .timeout(std::time::Duration::from_secs(8))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        log::debug!("Codex reset credits query failed: HTTP {}", resp.status());
        return None;
    }
    let raw = resp.bytes().await.ok()?;
    parse_codex_reset_credits(&raw, chrono::Utc::now())
}

/// The usage of a Codex / ChatGPT plan, with the saved resets (the two requests run side by side).
///
/// `tool_label` and `expired_message` are arguments so that a second caller with another sign-in can share
/// this function; Codex's own credential uses `"codex"` and "Please re-login with Codex CLI.".
pub(crate) async fn query_codex_quota(
    access_token: &str,
    account_id: Option<&str>,
    tool_label: &str,
    expired_message: &str,
) -> Result<SubscriptionQuota, String> {
    let (quota, reset_credits) = tokio::join!(
        query_codex_usage(access_token, account_id, tool_label, expired_message),
        query_codex_reset_credits(access_token, account_id),
    );
    let mut quota = quota?;
    if quota.success {
        quota.reset_credits = reset_credits;
    }
    Ok(quota)
}

async fn query_codex_usage(
    access_token: &str,
    account_id: Option<&str>,
    tool_label: &str,
    expired_message: &str,
) -> Result<SubscriptionQuota, String> {
    let client = shoal_base::http_client::get();

    let mut req = client
        .get("https://chatgpt.com/backend-api/wham/usage")
        .header("Authorization", format!("Bearer {access_token}"))
        .header("User-Agent", "codex-cli")
        .header("Accept", "application/json");

    if let Some(id) = account_id {
        req = req.header("ChatGPT-Account-Id", id);
    }

    let resp = match req.timeout(std::time::Duration::from_secs(15)).send().await {
        Ok(r) => r,
        Err(e) => return Err(format!("Network error: {e}")),
    };

    let status = resp.status();

    if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
        return Ok(SubscriptionQuota::error(
            tool_label,
            CredentialStatus::Expired,
            format!("{expired_message} (HTTP {status})"),
        ));
    }

    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        return Ok(SubscriptionQuota::error(
            tool_label,
            CredentialStatus::Valid,
            format!("API error (HTTP {status}): {body}"),
        ));
    }

    let raw = match resp.bytes().await {
        Ok(b) => b,
        Err(e) => return Err(format!("Failed to read API response: {e}")),
    };
    let body: CodexUsageResponse = match serde_json::from_slice(&raw) {
        Ok(v) => v,
        Err(e) => {
            return Ok(SubscriptionQuota::error(
                tool_label,
                CredentialStatus::Valid,
                format!("Failed to parse API response: {e}"),
            ));
        }
    };

    let mut tiers = Vec::new();

    if let Some(rate_limit) = body.rate_limit {
        for window in [rate_limit.primary_window, rate_limit.secondary_window]
            .into_iter()
            .flatten()
        {
            if let Some(used) = window.used_percent {
                tiers.push(QuotaTier {
                    name: window
                        .limit_window_seconds
                        .map(window_seconds_to_tier_name)
                        .unwrap_or_else(|| "unknown".to_string()),
                    utilization: used,
                    // With nothing used, upstream may answer now plus the window's length. That placeholder
                    // is hidden, or it would start a countdown that means nothing. The raw usage decides, so a
                    // usage above zero that rounds to 100% left keeps its countdown.
                    resets_at: if used == 0.0 {
                        None
                    } else {
                        window.reset_at.and_then(unix_ts_to_iso)
                    },
                    used_value_usd: None,
                    max_value_usd: None,
                });
            }
        }
    }

    Ok(SubscriptionQuota {
        tool: tool_label.to_string(),
        credential_status: CredentialStatus::Valid,
        credential_message: None,
        success: true,
        tiers,
        extra_usage: None,
        reset_credits: None,
        credits_balance: body.credits.as_ref().and_then(parse_codex_credits_balance),
        source: None,
        error: None,
        queried_at: Some(now_millis()),
    })
}

/// Gemini's OAuth credential file (~/.gemini/oauth_creds.json)
#[derive(Deserialize)]
struct GeminiOAuthCredsFile {
    access_token: Option<String>,
    refresh_token: Option<String>,
    expiry_date: Option<i64>, // a timestamp in milliseconds
}

/// (access_token, refresh_token, status, message)
type GeminiCredentials = (
    Option<String>,
    Option<String>,
    CredentialStatus,
    Option<String>,
);

/// Gemini's OAuth credential.
///
/// The places it is looked for, in order:
/// 1. The macOS Keychain (service "gemini-cli-oauth", account "main-account")
/// 2. The credential file ~/.gemini/oauth_creds.json (the legacy form)
///
/// It counts only with OAuth sign-in (`oauth-personal`); in API-key mode there is no plan usage to ask for.
fn read_gemini_credentials() -> GeminiCredentials {
    #[cfg(target_os = "macos")]
    {
        if let Some(result) = read_gemini_credentials_from_keychain() {
            return result;
        }
    }

    read_gemini_credentials_from_file()
}

/// Gemini's credential from the macOS Keychain
#[cfg(target_os = "macos")]
fn read_gemini_credentials_from_keychain() -> Option<GeminiCredentials> {
    let output = std::process::Command::new("security")
        .args([
            "find-generic-password",
            "-s",
            "gemini-cli-oauth",
            "-a",
            "main-account",
            "-w",
        ])
        .output()
        .ok()?;

    if !output.status.success() {
        return None;
    }

    let json_str = String::from_utf8(output.stdout).ok()?;
    let json_str = json_str.trim();
    if json_str.is_empty() {
        return None;
    }

    Some(parse_gemini_keychain_json(json_str))
}

/// Parses Gemini's credential in the Keychain's form (keytar):
/// ```json
/// { "token": { "accessToken": "...", "refreshToken": "...", "expiresAt": 1234 }, "updatedAt": ... }
/// ```
#[cfg(target_os = "macos")]
fn parse_gemini_keychain_json(content: &str) -> GeminiCredentials {
    let parsed: serde_json::Value = match serde_json::from_str(content) {
        Ok(v) => v,
        Err(e) => {
            return (
                None,
                None,
                CredentialStatus::ParseError,
                Some(format!("Failed to parse Gemini keychain JSON: {e}")),
            )
        }
    };

    let token = match parsed.get("token") {
        Some(t) => t,
        None => {
            // The Keychain may hold the flat form: try it as the file's form
            return parse_gemini_file_json(content);
        }
    };

    let access_token = token
        .get("accessToken")
        .and_then(|v| v.as_str())
        .map(String::from);
    let refresh_token = token
        .get("refreshToken")
        .and_then(|v| v.as_str())
        .map(String::from);
    let expires_at = token.get("expiresAt").and_then(|v| v.as_i64());

    match access_token {
        Some(at) if !at.is_empty() => {
            // expiresAt is a timestamp in milliseconds
            if let Some(exp_ms) = expires_at {
                if exp_ms < now_millis() {
                    return (
                        Some(at),
                        refresh_token,
                        CredentialStatus::Expired,
                        Some("Gemini access token has expired".to_string()),
                    );
                }
            }
            (Some(at), refresh_token, CredentialStatus::Valid, None)
        }
        _ => (
            None,
            refresh_token,
            CredentialStatus::ParseError,
            Some("accessToken is empty or missing".to_string()),
        ),
    }
}

/// Gemini's credential from the file
fn read_gemini_credentials_from_file() -> GeminiCredentials {
    let cred_path = shoal_base::config::get_gemini_dir().join("oauth_creds.json");
    if !cred_path.exists() {
        return (None, None, CredentialStatus::NotFound, None);
    }

    let content = match std::fs::read_to_string(&cred_path) {
        Ok(c) => c,
        Err(e) => {
            return (
                None,
                None,
                CredentialStatus::ParseError,
                Some(format!("Failed to read Gemini credentials: {e}")),
            )
        }
    };

    parse_gemini_file_json(&content)
}

/// Parses Gemini's credential in the file's form (oauth_creds.json):
/// ```json
/// { "access_token": "...", "refresh_token": "...", "expiry_date": 1234 }
/// ```
fn parse_gemini_file_json(content: &str) -> GeminiCredentials {
    let creds: GeminiOAuthCredsFile = match serde_json::from_str(content) {
        Ok(c) => c,
        Err(e) => {
            return (
                None,
                None,
                CredentialStatus::ParseError,
                Some(format!("Failed to parse Gemini credentials: {e}")),
            )
        }
    };

    let access_token = match creds.access_token {
        Some(t) if !t.is_empty() => t,
        _ => {
            return (
                None,
                creds.refresh_token,
                CredentialStatus::ParseError,
                Some("access_token is empty or missing".to_string()),
            )
        }
    };

    // expiry_date is a timestamp in milliseconds
    if let Some(exp_ms) = creds.expiry_date {
        if exp_ms < now_millis() {
            return (
                Some(access_token),
                creds.refresh_token,
                CredentialStatus::Expired,
                Some("Gemini access token has expired".to_string()),
            );
        }
    }

    (
        Some(access_token),
        creds.refresh_token,
        CredentialStatus::Valid,
        None,
    )
}

/// The answer of loadCodeAssist
#[derive(Deserialize)]
struct GeminiLoadCodeAssistResponse {
    #[serde(rename = "cloudaicompanionProject")]
    cloudaicompanion_project: Option<serde_json::Value>,
}

/// A quota bucket
#[derive(Deserialize)]
struct GeminiBucketInfo {
    #[serde(rename = "remainingFraction")]
    remaining_fraction: Option<f64>,
    #[serde(rename = "resetTime")]
    reset_time: Option<String>,
    #[serde(rename = "modelId")]
    model_id: Option<String>,
}

/// The answer of retrieveUserQuota
#[derive(Deserialize)]
struct GeminiQuotaResponse {
    buckets: Option<Vec<GeminiBucketInfo>>,
}

/// The project ID in the answer of loadCodeAssist
fn extract_project_id(value: &serde_json::Value) -> Option<String> {
    match value {
        serde_json::Value::String(s) => Some(s.clone()),
        serde_json::Value::Object(obj) => obj
            .get("id")
            .or_else(|| obj.get("projectId"))
            .and_then(|v| v.as_str())
            .map(String::from),
        _ => None,
    }
}

/// A Gemini model ID as Pro, Flash or Flash Lite
fn classify_gemini_model(model_id: &str) -> &str {
    if model_id.contains("flash-lite") {
        TIER_GEMINI_FLASH_LITE
    } else if model_id.contains("flash") {
        TIER_GEMINI_FLASH
    } else if model_id.contains("pro") {
        TIER_GEMINI_PRO
    } else {
        model_id
    }
}

/// Gemini's plan usage, asked of Google in two calls:
/// 1. loadCodeAssist gives the cloudaicompanionProject
/// 2. retrieveUserQuota gives the quota in buckets by model
async fn query_gemini_quota(access_token: &str) -> Result<SubscriptionQuota, String> {
    let client = shoal_base::http_client::get();

    // Step 1: loadCodeAssist, for the project ID
    let load_resp = client
        .post("https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist")
        .header("Authorization", format!("Bearer {access_token}"))
        .header("Content-Type", "application/json")
        .json(&serde_json::json!({
            "metadata": {
                "ideType": "GEMINI_CLI",
                "pluginType": "GEMINI"
            }
        }))
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await;

    let load_resp = match load_resp {
        Ok(r) => r,
        Err(e) => return Err(format!("Network error (loadCodeAssist): {e}")),
    };

    let load_status = load_resp.status();
    if load_status == reqwest::StatusCode::UNAUTHORIZED
        || load_status == reqwest::StatusCode::FORBIDDEN
    {
        return Ok(SubscriptionQuota::error(
            "gemini",
            CredentialStatus::Expired,
            format!("Authentication failed (HTTP {load_status}). Please re-login with Gemini CLI."),
        ));
    }
    if !load_status.is_success() {
        let body = load_resp.text().await.unwrap_or_default();
        return Ok(SubscriptionQuota::error(
            "gemini",
            CredentialStatus::Valid,
            format!("loadCodeAssist failed (HTTP {load_status}): {body}"),
        ));
    }

    let load_raw = match load_resp.bytes().await {
        Ok(b) => b,
        Err(e) => return Err(format!("Failed to read loadCodeAssist response: {e}")),
    };
    let load_body: GeminiLoadCodeAssistResponse = match serde_json::from_slice(&load_raw) {
        Ok(v) => v,
        Err(e) => {
            return Ok(SubscriptionQuota::error(
                "gemini",
                CredentialStatus::Valid,
                format!("Failed to parse loadCodeAssist response: {e}"),
            ));
        }
    };

    let project_id = load_body
        .cloudaicompanion_project
        .as_ref()
        .and_then(extract_project_id);

    // Step 2: retrieveUserQuota, for the quota
    let mut quota_body = serde_json::json!({});
    if let Some(ref pid) = project_id {
        quota_body["project"] = serde_json::Value::String(pid.clone());
    }

    let quota_resp = client
        .post("https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota")
        .header("Authorization", format!("Bearer {access_token}"))
        .header("Content-Type", "application/json")
        .json(&quota_body)
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await;

    let quota_resp = match quota_resp {
        Ok(r) => r,
        Err(e) => return Err(format!("Network error (retrieveUserQuota): {e}")),
    };

    let quota_status = quota_resp.status();
    if quota_status == reqwest::StatusCode::UNAUTHORIZED
        || quota_status == reqwest::StatusCode::FORBIDDEN
    {
        return Ok(SubscriptionQuota::error(
            "gemini",
            CredentialStatus::Expired,
            format!("Authentication failed (HTTP {quota_status})."),
        ));
    }
    if !quota_status.is_success() {
        let body = quota_resp.text().await.unwrap_or_default();
        return Ok(SubscriptionQuota::error(
            "gemini",
            CredentialStatus::Valid,
            format!("retrieveUserQuota failed (HTTP {quota_status}): {body}"),
        ));
    }

    let quota_raw = match quota_resp.bytes().await {
        Ok(b) => b,
        Err(e) => return Err(format!("Failed to read quota response: {e}")),
    };
    let quota_data: GeminiQuotaResponse = match serde_json::from_slice(&quota_raw) {
        Ok(v) => v,
        Err(e) => {
            return Ok(SubscriptionQuota::error(
                "gemini",
                CredentialStatus::Valid,
                format!("Failed to parse quota response: {e}"),
            ));
        }
    };

    // Gathered by kind of model, the lowest remainingFraction of each kind
    let mut category_map: HashMap<String, (f64, Option<String>)> = HashMap::new();

    if let Some(buckets) = quota_data.buckets {
        for bucket in buckets {
            let model_id = bucket.model_id.as_deref().unwrap_or("unknown");
            let category = classify_gemini_model(model_id).to_string();
            let remaining = bucket.remaining_fraction.unwrap_or(1.0).clamp(0.0, 1.0);

            let entry = category_map
                .entry(category)
                .or_insert((remaining, bucket.reset_time.clone()));
            if remaining < entry.0 {
                entry.0 = remaining;
                if bucket.reset_time.is_some() {
                    entry.1.clone_from(&bucket.reset_time);
                }
            }
        }
    }

    // Into tiers (remainingFraction becomes utilization, the percentage used)
    let sort_order = |name: &str| -> usize {
        match name {
            TIER_GEMINI_PRO => 0,
            TIER_GEMINI_FLASH => 1,
            TIER_GEMINI_FLASH_LITE => 2,
            _ => 3,
        }
    };

    let mut tiers: Vec<QuotaTier> = category_map
        .into_iter()
        .map(|(name, (remaining, reset_time))| QuotaTier {
            name,
            utilization: (1.0 - remaining) * 100.0,
            resets_at: reset_time,
            used_value_usd: None,
            max_value_usd: None,
        })
        .collect();

    tiers.sort_by_key(|t| sort_order(&t.name));

    Ok(SubscriptionQuota {
        tool: "gemini".to_string(),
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

/// Asks for the quota with the Claude credential that was read. With an expired access token it still tries
/// once (the token may in fact still be good).
async fn claude_quota_from(
    (token, status, message): (Option<String>, CredentialStatus, Option<String>),
) -> Result<SubscriptionQuota, String> {
    match status {
        CredentialStatus::NotFound => Ok(SubscriptionQuota::not_found("claude")),
        CredentialStatus::ParseError => Ok(SubscriptionQuota::error(
            "claude",
            CredentialStatus::ParseError,
            message.unwrap_or_else(|| "Failed to parse credentials".to_string()),
        )),
        CredentialStatus::Expired | CredentialStatus::RefreshPending => {
            if let Some(token) = token {
                let result = query_claude_quota(&token).await?;
                if result.success {
                    return Ok(result);
                }
            }
            Ok(SubscriptionQuota::error(
                "claude",
                status,
                message.unwrap_or_else(|| "OAuth token has expired".to_string()),
            ))
        }
        CredentialStatus::Valid => {
            let token = token.expect("token must be Some when status is Valid");
            query_claude_quota(&token).await
        }
    }
}

/// The plan usage of one client, asked of its vendor with the client's own sign-in.
///
/// A transport failure that may pass goes out as an `Err` (the page retries and keeps the last good answer).
/// The "try even when expired" attempt of the Expired branch passes such an error on with `?` as well: folded
/// into "expired", one network hiccup would be reported as a sign-in that has certainly expired.
pub async fn get_subscription_quota(tool: &str) -> Result<SubscriptionQuota, String> {
    match tool {
        "claude" => claude_quota_from(read_claude_credentials()).await,
        "codex" => {
            let (token, account_id, status, message) = read_codex_credentials();

            match status {
                CredentialStatus::NotFound => Ok(SubscriptionQuota::not_found("codex")),
                CredentialStatus::ParseError => Ok(SubscriptionQuota::error(
                    "codex",
                    CredentialStatus::ParseError,
                    message.unwrap_or_else(|| "Failed to parse credentials".to_string()),
                )),
                CredentialStatus::Expired | CredentialStatus::RefreshPending => {
                    // Try the API even when the token may have expired
                    if let Some(token) = token {
                        let result = query_codex_quota(
                            &token,
                            account_id.as_deref(),
                            "codex",
                            "Authentication failed. Please re-login with Codex CLI.",
                        )
                        .await?;
                        if result.success {
                            return Ok(result);
                        }
                    }
                    Ok(SubscriptionQuota::error(
                        "codex",
                        CredentialStatus::Expired,
                        message.unwrap_or_else(|| "Codex OAuth token may be stale".to_string()),
                    ))
                }
                CredentialStatus::Valid => {
                    let token = token.expect("token must be Some when status is Valid");
                    query_codex_quota(
                        &token,
                        account_id.as_deref(),
                        "codex",
                        "Authentication failed. Please re-login with Codex CLI.",
                    )
                    .await
                }
            }
        }
        "gemini" => {
            let (token, _, status, message) = read_gemini_credentials();

            match status {
                CredentialStatus::NotFound => Ok(SubscriptionQuota::not_found("gemini")),
                CredentialStatus::ParseError => Ok(SubscriptionQuota::error(
                    "gemini",
                    CredentialStatus::ParseError,
                    message.unwrap_or_else(|| "Failed to parse credentials".to_string()),
                )),
                CredentialStatus::Expired | CredentialStatus::RefreshPending => {
                    // A Gemini access_token lasts about an hour, and only Gemini CLI renews it: the token
                    // is never renewed here. It is tried as it is (the clock may be off), and an expired
                    // one is a state the page shows until the person has run Gemini once.
                    if let Some(ref token) = token {
                        let result = query_gemini_quota(token).await?;
                        if result.success {
                            return Ok(result);
                        }
                    }
                    Ok(SubscriptionQuota::error(
                        "gemini",
                        CredentialStatus::Expired,
                        message.unwrap_or_else(|| "Gemini OAuth token has expired".to_string()),
                    ))
                }
                CredentialStatus::Valid => {
                    let token = token.expect("token must be Some when status is Valid");
                    query_gemini_quota(&token).await
                }
            }
        }
        "grokbuild" => grok::get_grok_subscription_quota().await,
        _ => Ok(SubscriptionQuota::not_found(tool)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::subscription::{
        TIER_FIVE_HOUR, TIER_SEVEN_DAY, TIER_SEVEN_DAY_FABLE, TIER_SEVEN_DAY_OPUS,
        TIER_SEVEN_DAY_SONNET,
    };

    #[cfg(target_os = "macos")]
    fn claude_keychain_output(code: i32, secret: &str) -> std::process::Output {
        use std::os::unix::process::ExitStatusExt;
        std::process::Output {
            status: std::process::ExitStatus::from_raw(code << 8),
            stdout: secret.as_bytes().to_vec(),
            stderr: Vec::new(),
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn claude_keychain_prefers_the_current_account() {
        let mut calls = 0;
        let (token, status, _) =
            read_claude_credentials_from_keychain_with(Some("alice"), |command| {
                calls += 1;
                assert_eq!(command.get_program(), "security");
                assert_eq!(
                    command.get_args().collect::<Vec<_>>(),
                    [
                        "find-generic-password",
                        "-s",
                        "Claude Code-credentials",
                        "-a",
                        "alice",
                        "-w"
                    ]
                );
                Ok(claude_keychain_output(
                    0,
                    r#"{"claudeAiOauth":{"accessToken":"current-user-token"}}"#,
                ))
            })
            .unwrap();
        assert_eq!(calls, 1);
        assert_eq!(token.as_deref(), Some("current-user-token"));
        assert!(matches!(status, CredentialStatus::Valid));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn claude_keychain_tries_legacy_query_when_account_has_no_usable_oauth() {
        for (code, secret) in [
            (SECURITY_ITEM_NOT_FOUND, ""),
            (0, r#"{"mcpOAuth":{}}"#),
            (0, "invalid JSON"),
            (0, r#"{"claudeAiOauth":{}}"#),
        ] {
            let mut calls = 0;
            let (token, status, _) =
                read_claude_credentials_from_keychain_with(Some("alice"), |command| {
                    calls += 1;
                    if calls == 1 {
                        return Ok(claude_keychain_output(code, secret));
                    }
                    assert_eq!(
                        command.get_args().collect::<Vec<_>>(),
                        [
                            "find-generic-password",
                            "-s",
                            "Claude Code-credentials",
                            "-w"
                        ]
                    );
                    Ok(claude_keychain_output(
                        0,
                        r#"{"claude.ai_oauth":{"accessToken":"legacy-token"}}"#,
                    ))
                })
                .unwrap();
            assert_eq!(calls, 2);
            assert_eq!(token.as_deref(), Some("legacy-token"));
            assert!(matches!(status, CredentialStatus::Valid));
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn claude_keychain_without_oauth_allows_file_fallback() {
        for (account, code, expected_calls) in
            [(Some("alice"), 0, 2), (None, 0, 1), (Some("alice"), 1, 1)]
        {
            let mut calls = 0;
            let result = read_claude_credentials_from_keychain_with(account, |_| {
                calls += 1;
                Ok(claude_keychain_output(code, r#"{"mcpOAuth":{}}"#))
            });
            assert!(result.is_none());
            assert_eq!(calls, expected_calls);
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn claude_keychain_preserves_expired_account_credentials() {
        let mut calls = 0;
        let (token, status, _) = read_claude_credentials_from_keychain_with(Some("alice"), |_| {
            calls += 1;
            Ok(claude_keychain_output(
                0,
                r#"{"claudeAiOauth":{"accessToken":"expired-token","expiresAt":1}}"#,
            ))
        })
        .unwrap();
        assert_eq!(calls, 1);
        assert_eq!(token.as_deref(), Some("expired-token"));
        assert!(matches!(status, CredentialStatus::Expired));
    }

    #[test]
    fn codex_reset_credits_count_only_unexpired_available() {
        let now = chrono::DateTime::parse_from_rfc3339("2026-10-04T00:00:00Z")
            .unwrap()
            .with_timezone(&chrono::Utc);
        let raw = br#"{
            "available_count": 9,
            "credits": [
                {"id":"a","reset_type":"weekly","status":"available","granted_at":"2026-09-20T00:00:00Z","expires_at":"2026-10-20T00:00:00Z"},
                {"id":"b","reset_type":"weekly","status":"available","granted_at":"2026-09-01T00:00:00Z","expires_at":"2026-10-03T00:00:00Z"},
                {"id":"c","reset_type":"weekly","status":"redeemed","granted_at":"2026-09-01T00:00:00Z","expires_at":"2026-10-30T00:00:00Z"},
                {"id":"d","reset_type":"weekly","status":"available","granted_at":"2026-09-01T00:00:00Z","expires_at":null},
                {"id":"e","reset_type":"weekly","status":"available","granted_at":"2026-09-25T00:00:00.123Z","expires_at":"2026-10-08T12:00:00.123Z"}
            ]
        }"#;
        let credits = parse_codex_reset_credits(raw, now).unwrap();
        // b has expired and c is used; the rest come by expiry, the one that never expires last
        assert_eq!(credits.expires_at.len(), 3);
        assert!(credits.expires_at[0]
            .as_deref()
            .unwrap()
            .starts_with("2026-10-08T12:00:00.123"));
        assert!(credits.expires_at[1]
            .as_deref()
            .unwrap()
            .starts_with("2026-10-20"));
        assert_eq!(credits.expires_at[2], None);
    }

    #[test]
    fn codex_reset_credits_empty_and_malformed() {
        let now = chrono::Utc::now();
        let empty = parse_codex_reset_credits(br#"{"available_count":0,"credits":[]}"#, now);
        assert_eq!(empty.unwrap().expires_at.len(), 0);
        assert!(parse_codex_reset_credits(b"<html>", now).is_none());
        // A field added to the shape is optional for a snapshot serialized before it
        let quota: SubscriptionQuota = serde_json::from_str(
            r#"{"tool":"codex","credentialStatus":"valid","credentialMessage":null,
                "success":true,"tiers":[],"extraUsage":null,"error":null,"queriedAt":1}"#,
        )
        .unwrap();
        assert!(quota.reset_credits.is_none());
        assert!(quota.credits_balance.is_none());
    }

    #[test]
    fn codex_credits_balance_from_usage_response() {
        let parse = |raw: &str| {
            let body: CodexUsageResponse = serde_json::from_str(raw).unwrap();
            body.credits.as_ref().and_then(parse_codex_credits_balance)
        };
        // The shape as measured: the balance is a string
        assert_eq!(
            parse(
                r#"{"credits":{"has_credits":true,"unlimited":false,"overage_limit_reached":false,
                    "balance":"62500","approx_local_messages":[15625,81250]}}"#
            ),
            Some(62500.0)
        );
        assert_eq!(
            parse(r#"{"credits":{"has_credits":true,"unlimited":false,"balance":42.5}}"#),
            Some(42.5)
        );
        // 0, unlimited, none, a missing field, a wrong shape: nothing is shown, and the quota still parses
        assert_eq!(
            parse(r#"{"credits":{"has_credits":true,"unlimited":false,"balance":"0"}}"#),
            None
        );
        assert_eq!(
            parse(r#"{"credits":{"has_credits":true,"unlimited":true,"balance":"10"}}"#),
            None
        );
        assert_eq!(
            parse(r#"{"credits":{"has_credits":false,"unlimited":false,"balance":"10"}}"#),
            None
        );
        assert_eq!(parse(r#"{"credits":{"has_credits":true}}"#), None);
        assert_eq!(parse(r#"{"credits":"weird","rate_limit":null}"#), None);
        assert_eq!(parse(r#"{}"#), None);
    }

    /// The same algorithm as `compute_store_key` in codex-rs: a path that does not exist is used as it is, one
    /// that exists is made canonical first (a symlink and the folder it points to are one account).
    #[cfg(target_os = "macos")]
    #[test]
    fn codex_keychain_account_matches_codex() {
        assert_eq!(
            codex_keychain_account(std::path::Path::new("/nonexistent/codex-home")),
            "cli|b5d85b424b15c4d9"
        );

        let dir = tempfile::TempDir::new().unwrap();
        let real = dir.path().join("codex-home");
        std::fs::create_dir(&real).unwrap();
        let link = dir.path().join("link");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        assert_eq!(codex_keychain_account(&link), codex_keychain_account(&real));
    }

    #[test]
    fn claude_expired_access_token_with_live_refresh_token_is_refresh_pending() {
        let past = now_millis() - 60_000;
        let future = now_millis() + 3_600_000;
        let status = |entry: serde_json::Value| {
            parse_claude_credentials_json(
                &serde_json::json!({ "claudeAiOauth": entry }).to_string(),
            )
            .1
        };

        assert!(matches!(
            status(serde_json::json!({
                "accessToken": "a", "expiresAt": past,
                "refreshToken": "r", "refreshTokenExpiresAt": future
            })),
            CredentialStatus::RefreshPending
        ));
        // An old credential has no expiry for the refresh token: with a refresh token it counts as renewable.
        assert!(matches!(
            status(serde_json::json!({
                "accessToken": "a", "expiresAt": past, "refreshToken": "r"
            })),
            CredentialStatus::RefreshPending
        ));
        // The refresh token has expired too, or there is none: the person really has to sign in again.
        assert!(matches!(
            status(serde_json::json!({
                "accessToken": "a", "expiresAt": past,
                "refreshToken": "r", "refreshTokenExpiresAt": past
            })),
            CredentialStatus::Expired
        ));
        assert!(matches!(
            status(serde_json::json!({ "accessToken": "a", "expiresAt": past })),
            CredentialStatus::Expired
        ));
        assert!(matches!(
            status(serde_json::json!({
                "accessToken": "a", "expiresAt": future, "refreshToken": "r"
            })),
            CredentialStatus::Valid
        ));
    }

    fn scoped_limit(model: &str, percent: f64) -> serde_json::Value {
        serde_json::json!({
            "kind": "weekly_scoped",
            "group": "weekly",
            "percent": percent,
            "resets_at": "2026-09-12T00:00:00Z",
            "is_active": true,
            "scope": { "model": { "id": null, "display_name": model }, "surface": null }
        })
    }

    #[test]
    fn claude_quota_preserves_legacy_windows_and_extra_usage() {
        let quota = parse_claude_quota(&serde_json::json!({
            "five_hour": { "utilization": 12.0, "resets_at": "2026-09-09T15:00:00Z" },
            "seven_day": { "utilization": 25.0, "resets_at": null },
            "seven_day_opus": { "utilization": 8.0 },
            "seven_day_sonnet": null,
            "other_window": { "utilization": 4.0 },
            "extra_usage": { "is_enabled": true, "monthly_limit": 100.0,
                "used_credits": 9.0, "utilization": 9.0, "currency": "USD" }
        }));
        assert!(quota.success);
        assert_eq!(quota.tool, "claude");
        assert_eq!(
            quota
                .tiers
                .iter()
                .map(|t| (t.name.as_str(), t.utilization))
                .collect::<Vec<_>>(),
            vec![
                (TIER_FIVE_HOUR, 12.0),
                (TIER_SEVEN_DAY, 25.0),
                (TIER_SEVEN_DAY_OPUS, 8.0),
                ("other_window", 4.0)
            ]
        );
        assert_eq!(
            quota.tiers[0].resets_at.as_deref(),
            Some("2026-09-09T15:00:00Z")
        );
        let extra = quota.extra_usage.unwrap();
        assert!(extra.is_enabled);
        assert_eq!(extra.used_credits, Some(9.0));
        assert_eq!(extra.monthly_limit, Some(100.0));
        assert_eq!(extra.currency.as_deref(), Some("USD"));
    }

    #[test]
    fn claude_quota_adds_fable_from_limits_array() {
        let quota = parse_claude_quota(&serde_json::json!({
            "five_hour": { "utilization": 12.0 },
            "seven_day": { "utilization": 25.0 },
            "seven_day_opus": null,
            "seven_day_sonnet": null,
            "limits": [scoped_limit("Fable", 37.5)]
        }));
        assert_eq!(quota.tiers.len(), 3);
        let tier = &quota.tiers[2];
        assert_eq!(tier.name, TIER_SEVEN_DAY_FABLE);
        assert_eq!(tier.utilization, 37.5);
        assert_eq!(tier.resets_at.as_deref(), Some("2026-09-12T00:00:00Z"));
        // The page and the cache use the same camelCase data; no extra field is needed.
        let serialized = serde_json::to_value(&quota).unwrap();
        assert_eq!(serialized["tiers"][2]["resetsAt"], "2026-09-12T00:00:00Z");
    }

    #[test]
    fn claude_quota_scoped_windows_override_legacy_and_deduplicate() {
        let mut fable = scoped_limit("  fAbLe  ", 0.0);
        fable["is_active"] = serde_json::json!(false);
        fable["resets_at"] = serde_json::Value::Null;
        let quota = parse_claude_quota(&serde_json::json!({
            "seven_day_fable": { "utilization": 80.0, "resets_at": "2026-09-11T00:00:00Z" },
            "seven_day_opus": { "utilization": 20.0 },
            "seven_day_sonnet": { "utilization": 30.0 },
            "limits": [scoped_limit("Sonnet", 5.0), fable, scoped_limit("Fable", 90.0), scoped_limit("Opus", 6.0)]
        }));
        assert_eq!(
            quota
                .tiers
                .iter()
                .map(|t| (t.name.as_str(), t.utilization))
                .collect::<Vec<_>>(),
            vec![
                (TIER_SEVEN_DAY_FABLE, 0.0),
                (TIER_SEVEN_DAY_OPUS, 6.0),
                (TIER_SEVEN_DAY_SONNET, 5.0)
            ]
        );
        assert_eq!(quota.tiers[0].resets_at, None);
    }

    #[test]
    fn claude_quota_skips_invalid_or_unrelated_scoped_rows() {
        let valid = scoped_limit("Fable", 37.0);
        let mut invalid = vec![serde_json::Value::Null, serde_json::json!("invalid")];
        for (pointer, value) in [
            ("/kind", serde_json::json!("spend")),
            ("/group", serde_json::json!("daily")),
            ("/percent", serde_json::Value::Null),
            ("/percent", serde_json::json!("37")),
            ("/percent", serde_json::json!(-1)),
            ("/resets_at", serde_json::json!(123)),
            ("/scope/model/display_name", serde_json::Value::Null),
            ("/scope/model/display_name", serde_json::json!("Unknown")),
            ("/scope/surface", serde_json::json!("claude_code")),
        ] {
            let mut row = valid.clone();
            *row.pointer_mut(pointer).unwrap() = value;
            invalid.push(row);
        }
        let mut body = serde_json::json!({
            "five_hour": { "utilization": 12.0 },
            "seven_day_fable": { "utilization": 8.0 },
            "limits": invalid
        });
        let fallback = parse_claude_quota(&body);
        assert_eq!(fallback.tiers.len(), 2);
        assert_eq!(fallback.tiers[1].utilization, 8.0);
        body["limits"].as_array_mut().unwrap().push(valid);
        let quota = parse_claude_quota(&body);
        assert_eq!(quota.tiers.len(), 2);
        assert_eq!(quota.tiers[0].utilization, 12.0);
        assert_eq!(quota.tiers[1].utilization, 37.0);
    }

    #[test]
    fn claude_quota_does_not_invent_missing_fable_usage() {
        for limits in [
            serde_json::Value::Null,
            serde_json::json!([]),
            serde_json::json!({}),
        ] {
            let quota = parse_claude_quota(&serde_json::json!({
                "five_hour": { "utilization": 12.0 },
                "limits": limits
            }));
            assert_eq!(quota.tiers.len(), 1);
            assert_eq!(quota.tiers[0].name, TIER_FIVE_HOUR);
        }
        let quota =
            parse_claude_quota(&serde_json::json!({ "limits": [scoped_limit("Fable", 100.0)] }));
        assert_eq!(quota.tiers.len(), 1);
        assert_eq!(quota.tiers[0].name, TIER_SEVEN_DAY_FABLE);
        assert_eq!(quota.tiers[0].utilization, 100.0);
    }
}
