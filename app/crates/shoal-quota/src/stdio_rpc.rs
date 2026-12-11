//! Plan usage asked of a client's own server on its stdio.
//!
//! Three clients answer a usage question over JSON-RPC when started as a server: Codex (`codex app-server`),
//! GitHub Copilot (`copilot --headless --stdio`) and Grok Build (`grok agent stdio`). The client makes the call
//! to its vendor with its own sign-in; nothing here handles a credential. Each is asked once and stopped. A
//! client that is not installed, does not know the method, or does not answer in time has nothing to read: no
//! error from here reaches the person.

use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{
    AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader,
};

use crate::subscription::{
    client_start_error, launch_client, now_millis, unix_ts_to_iso, window_seconds_to_tier_name,
    CredentialStatus, QuotaTier, ResetCredits, SubscriptionQuota, TIER_MONTHLY, TIER_WEEKLY_LIMIT,
};

/// How messages are told apart on the wire.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Framing {
    /// One JSON message a line (Codex's app-server, the Agent Client Protocol)
    Lines,
    /// A `Content-Length` header, a blank line, then the JSON (vscode-jsonrpc, which Copilot's SDK uses)
    ContentLength,
}

/// No single answer is this large; a length beyond it is not a message.
const MAX_MESSAGE: usize = 4 * 1024 * 1024;

/// How long a client's server gets to start and answer.
const TIMEOUT: Duration = Duration::from_secs(30);

/// The other end of a JSON-RPC conversation.
pub(crate) struct Peer<R, W> {
    reader: R,
    writer: W,
    framing: Framing,
    /// Whether each message says `"jsonrpc": "2.0"` (Codex's app-server leaves it out)
    versioned: bool,
    next_id: u64,
}

impl<R: AsyncBufRead + Unpin, W: AsyncWrite + Unpin> Peer<R, W> {
    pub(crate) fn new(reader: R, writer: W, framing: Framing, versioned: bool) -> Self {
        Self {
            reader,
            writer,
            framing,
            versioned,
            next_id: 0,
        }
    }

    async fn send(&mut self, mut message: Value) -> Option<()> {
        if self.versioned {
            message["jsonrpc"] = json!("2.0");
        }
        let body = serde_json::to_vec(&message).ok()?;
        match self.framing {
            Framing::Lines => {
                self.writer.write_all(&body).await.ok()?;
                self.writer.write_all(b"\n").await.ok()?;
            }
            Framing::ContentLength => {
                let header = format!("Content-Length: {}\r\n\r\n", body.len());
                self.writer.write_all(header.as_bytes()).await.ok()?;
                self.writer.write_all(&body).await.ok()?;
            }
        }
        self.writer.flush().await.ok()
    }

    /// The next message; None once the other end has closed. What is not a message (a log line) is passed over.
    async fn read(&mut self) -> Option<Value> {
        loop {
            match self.framing {
                Framing::Lines => {
                    let mut line = String::new();
                    if self.reader.read_line(&mut line).await.ok()? == 0 {
                        return None;
                    }
                    if let Ok(message) = serde_json::from_str::<Value>(&line) {
                        return Some(message);
                    }
                }
                Framing::ContentLength => {
                    let mut length = None;
                    loop {
                        let mut line = String::new();
                        if self.reader.read_line(&mut line).await.ok()? == 0 {
                            return None;
                        }
                        let line = line.trim();
                        if line.is_empty() {
                            if length.is_some() {
                                break;
                            }
                            continue;
                        }
                        if let Some((name, value)) = line.split_once(':') {
                            if name.trim().eq_ignore_ascii_case("content-length") {
                                length = value.trim().parse::<usize>().ok();
                            }
                        }
                    }
                    let length = length.filter(|length| *length <= MAX_MESSAGE)?;
                    let mut body = vec![0; length];
                    self.reader.read_exact(&mut body).await.ok()?;
                    if let Ok(message) = serde_json::from_slice::<Value>(&body) {
                        return Some(message);
                    }
                }
            }
        }
    }

    /// Asks and waits for the answer to this question; None when the answer is an error or never comes. What
    /// the other end says of its own accord meanwhile is passed over.
    pub(crate) async fn request(&mut self, method: &str, params: Value) -> Option<Value> {
        self.next_id += 1;
        let id = self.next_id;
        let mut message = json!({ "id": id, "method": method });
        if !params.is_null() {
            message["params"] = params;
        }
        self.send(message).await?;
        loop {
            let answer = self.read().await?;
            if answer.get("method").is_some() {
                continue;
            }
            if answer.get("id").and_then(Value::as_u64) == Some(id) {
                return answer.get("result").filter(|r| !r.is_null()).cloned();
            }
        }
    }

    pub(crate) async fn notify(&mut self, method: &str) -> Option<()> {
        self.send(json!({ "method": method })).await
    }
}

type ChildPeer = Peer<BufReader<tokio::process::ChildStdout>, tokio::process::ChildStdin>;

/// A client started as a server. Dropped, it stops: the child first (`kill_on_drop`), then, on Windows, what it
/// started (`Tree`: the client behind cmd, and its own programs).
pub(crate) struct Running {
    _child: tokio::process::Child,
    _tree: shoal_core::process::Tree,
}

/// Starts a client as a server and takes its stdio. The client stops when what comes back is dropped.
fn start(
    mut command: tokio::process::Command,
    framing: Framing,
    versioned: bool,
) -> std::io::Result<(Running, ChildPeer)> {
    command
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped());
    let mut child = command.spawn()?;
    let tree = shoal_core::process::Tree::of(&child);
    let reader = BufReader::new(
        child
            .stdout
            .take()
            .ok_or_else(|| std::io::Error::other("missing client stdout"))?,
    );
    let writer = child
        .stdin
        .take()
        .ok_or_else(|| std::io::Error::other("missing client stdin"))?;
    let running = Running {
        _child: child,
        _tree: tree,
    };
    Ok((running, Peer::new(reader, writer, framing, versioned)))
}

fn nothing(tool: &str) -> Result<SubscriptionQuota, String> {
    Ok(SubscriptionQuota::not_found(tool))
}

fn reading(tool: &str, plan: Option<String>, tiers: Vec<QuotaTier>) -> SubscriptionQuota {
    SubscriptionQuota {
        tool: tool.to_string(),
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

/// A plan's name behind the product's: `plus` under "ChatGPT" is "ChatGPT Plus".
pub(crate) fn plan_name(product: &str, plan: Option<&str>) -> Option<String> {
    let plan = plan.map(str::trim).filter(|plan| !plan.is_empty())?;
    let mut letters = plan.chars();
    let first = letters.next()?.to_ascii_uppercase();
    Some(format!("{product} {first}{}", letters.as_str()))
}

/// Codex's plan usage from the answer of `account/rateLimits/read`: the same two windows a rollout records,
/// here with the saved limit resets. None when the account has no window (signed in with a key).
fn codex_app_server_quota(answer: &Value, now_secs: i64) -> Option<SubscriptionQuota> {
    let limits = answer.get("rateLimits")?;
    let mut tiers = Vec::new();
    for window in [limits.get("primary"), limits.get("secondary")]
        .into_iter()
        .flatten()
    {
        let number = |key: &str| window.get(key).and_then(Value::as_f64);
        let Some(used) = number("usedPercent") else {
            continue;
        };
        tiers.push(QuotaTier {
            name: number("windowDurationMins")
                .map(|minutes| window_seconds_to_tier_name(minutes as i64 * 60))
                .unwrap_or_else(|| "unknown".to_string()),
            utilization: used,
            // With nothing used the server may send now plus the window's length: no countdown for that
            resets_at: if used == 0.0 {
                None
            } else {
                number("resetsAt").and_then(|at| unix_ts_to_iso(at as i64))
            },
            used_value_usd: None,
            max_value_usd: None,
        });
    }
    if tiers.is_empty() {
        return None;
    }
    let plan = plan_name("ChatGPT", limits.get("planType").and_then(Value::as_str));
    let mut quota = reading("codex", plan, tiers);
    quota.credits_balance = limits.get("credits").and_then(|credits| {
        crate::direct::parse_codex_credits_balance(&json!({
            "has_credits": credits.get("hasCredits"),
            "unlimited": credits.get("unlimited"),
            "balance": credits.get("balance"),
        }))
    });
    quota.reset_credits = answer
        .get("rateLimitResetCredits")
        .filter(|summary| summary.is_object())
        .map(|summary| codex_reset_credits(summary, now_secs));
    Some(quota)
}

/// The saved limit resets: those available and not yet expired, the earliest expiry first, one that never
/// expires last. When only their number is known, each counts as never expiring.
fn codex_reset_credits(summary: &Value, now_secs: i64) -> ResetCredits {
    let mut expiries: Vec<Option<i64>> = match summary.get("credits").and_then(Value::as_array) {
        Some(credits) => credits
            .iter()
            .filter(|credit| credit.get("status").and_then(Value::as_str) == Some("available"))
            .map(|credit| credit.get("expiresAt").and_then(Value::as_i64))
            .filter(|expiry| expiry.is_none_or(|at| at > now_secs))
            .collect(),
        None => {
            let count = summary
                .get("availableCount")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            vec![None; count.min(64) as usize]
        }
    };
    expiries.sort_by_key(|at| (at.is_none(), *at));
    ResetCredits {
        expires_at: expiries
            .into_iter()
            .map(|at| at.and_then(unix_ts_to_iso))
            .collect(),
    }
}

/// Asks a running-for-the-moment `codex app-server` for the account's rate limits.
pub(crate) async fn read_codex_app_server() -> Result<SubscriptionQuota, String> {
    let Some(mut command) = launch_client("codex").await? else {
        return nothing("codex");
    };
    command.arg("app-server");
    let (_child, mut peer) = match start(command, Framing::Lines, false) {
        Ok(started) => started,
        Err(error) => return client_start_error("codex", error),
    };
    let answer = tokio::time::timeout(TIMEOUT, async {
        let hello = json!({
            "clientInfo": { "name": "shoal", "title": "Shoal", "version": env!("CARGO_PKG_VERSION") }
        });
        peer.request("initialize", hello).await?;
        peer.notify("initialized").await?;
        peer.request("account/rateLimits/read", Value::Null).await
    })
    .await
    .map_err(|_| "codex quota query timed out".to_string())?;
    match answer.and_then(|answer| codex_app_server_quota(&answer, now_millis() / 1000)) {
        Some(quota) => Ok(quota),
        None => nothing("codex"),
    }
}

/// The page's name for Copilot's premium requests, and the names of its two other allowances.
pub const TIER_COPILOT_PREMIUM: &str = "premium";
pub const TIER_COPILOT_CHAT: &str = "copilot_chat";
pub const TIER_COPILOT_COMPLETIONS: &str = "copilot_completions";

/// Copilot's plan usage from the answer of `account.getQuota`: each allowance that has a limit, by how much of
/// it is left. None when no allowance has one.
fn copilot_quota(answer: &Value) -> Option<SubscriptionQuota> {
    let snapshots = answer.get("quotaSnapshots")?;
    let mut tiers = Vec::new();
    for (key, name) in [
        ("premium_interactions", TIER_COPILOT_PREMIUM),
        ("chat", TIER_COPILOT_CHAT),
        ("completions", TIER_COPILOT_COMPLETIONS),
    ] {
        let Some(snapshot) = snapshots.get(key).filter(|snapshot| snapshot.is_object()) else {
            continue;
        };
        if snapshot
            .get("isUnlimitedEntitlement")
            .and_then(Value::as_bool)
            == Some(true)
        {
            continue;
        }
        let number = |key: &str| snapshot.get(key).and_then(Value::as_f64);
        let used = match (
            number("remainingPercentage"),
            number("usedRequests"),
            number("entitlementRequests"),
        ) {
            (Some(left), _, _) => 100.0 - left,
            (None, Some(used), Some(total)) if total > 0.0 => used / total * 100.0,
            _ => continue,
        };
        tiers.push(QuotaTier {
            name: name.to_string(),
            utilization: used.clamp(0.0, 100.0),
            resets_at: snapshot
                .get("resetDate")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|date| !date.is_empty())
                .map(str::to_string),
            used_value_usd: None,
            max_value_usd: None,
        });
    }
    if tiers.is_empty() {
        return None;
    }
    let plan = plan_name("Copilot", answer.get("copilotPlan").and_then(Value::as_str));
    Some(reading("copilot", plan, tiers))
}

/// Asks the Copilot CLI, started as a server for the moment, for the account's quota.
pub(crate) async fn read_copilot_quota() -> Result<SubscriptionQuota, String> {
    let Some(mut command) = launch_client("copilot").await? else {
        return nothing("copilot");
    };
    command.args(["--headless", "--no-auto-update", "--stdio"]);
    let (_child, mut peer) = match start(command, Framing::ContentLength, true) {
        Ok(started) => started,
        Err(error) => return client_start_error("copilot", error),
    };
    let answer = tokio::time::timeout(TIMEOUT, async {
        peer.request("account.getQuota", json!({})).await
    })
    .await
    .map_err(|_| "copilot quota query timed out".to_string())?;
    match answer.as_ref().and_then(copilot_quota) {
        Some(quota) => Ok(quota),
        None => nothing("copilot"),
    }
}

/// Grok's plan usage from the answer of its `x.ai/billing` method: the share of the period's credit used, and
/// the period's end. The period's own name says whether it is a week or a month; when it does not, the distance
/// to its end does. None when the answer has no percentage.
fn grok_billing_quota(answer: &Value, now_secs: i64) -> Option<SubscriptionQuota> {
    let config = answer.get("config")?;
    let used = config
        .get("creditUsagePercent")
        .and_then(Value::as_f64)
        .filter(|used| used.is_finite())?;
    let period = config.get("currentPeriod");
    let end = period
        .and_then(|period| period.get("end"))
        .and_then(Value::as_str)
        .and_then(|end| chrono::DateTime::parse_from_rfc3339(end).ok());
    let kind = period
        .and_then(|period| period.get("type"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_uppercase();
    let name = if kind.contains("WEEK") {
        TIER_WEEKLY_LIMIT
    } else if kind.contains("MONTH") {
        TIER_MONTHLY
    } else {
        crate::direct::grok::tier_name_for_reset(end.map(|end| end.timestamp()), now_secs)
    };
    let plan = ["subscription_tier", "subscriptionTier"]
        .iter()
        .find_map(|key| answer.get(key).and_then(Value::as_str))
        .map(str::trim)
        .filter(|plan| !plan.is_empty())
        .map(str::to_string);
    Some(reading(
        "grokbuild",
        plan,
        vec![QuotaTier {
            name: name.to_string(),
            utilization: used.clamp(0.0, 100.0),
            resets_at: end.map(|end| end.to_rfc3339()),
            used_value_usd: None,
            max_value_usd: None,
        }],
    ))
}

/// Asks Grok Build, started as an agent on stdio for the moment, for the account's billing. The method is
/// xAI's own extension of the Agent Client Protocol, whose extensions travel with an underscore in front; the
/// bare name is tried too.
pub(crate) async fn read_grok_billing() -> Result<SubscriptionQuota, String> {
    let Some(mut command) = launch_client("grok").await? else {
        return nothing("grokbuild");
    };
    command.args(["agent", "stdio"]);
    let (_child, mut peer) = match start(command, Framing::Lines, true) {
        Ok(started) => started,
        Err(error) => return client_start_error("grokbuild", error),
    };
    let answer = tokio::time::timeout(TIMEOUT, async {
        let hello = json!({ "protocolVersion": 1, "clientCapabilities": {} });
        peer.request("initialize", hello).await?;
        match peer.request("_x.ai/billing", json!({})).await {
            Some(answer) => Some(answer),
            None => peer.request("x.ai/billing", json!({})).await,
        }
    })
    .await
    .map_err(|_| "grokbuild quota query timed out".to_string())?;
    match answer.and_then(|answer| grok_billing_quota(&answer, now_millis() / 1000)) {
        Some(quota) => Ok(quota),
        None => nothing("grokbuild"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::subscription::{TIER_CREDITS, TIER_FIVE_HOUR, TIER_SEVEN_DAY};

    /// 2026-12-01T00:00:00Z
    const NOW_SECS: i64 = 1_796_083_200;

    fn names(quota: &SubscriptionQuota) -> Vec<(&str, f64)> {
        quota
            .tiers
            .iter()
            .map(|t| (t.name.as_str(), t.utilization))
            .collect()
    }

    /// The answer of `account/rateLimits/read`, shaped by the schema Codex 0.172 generates
    /// (`GetAccountRateLimitsResponse`); never seen from a signed-in client.
    const CODEX_RATE_LIMITS: &str = r#"{
        "rateLimits": {
            "limitId": "codex", "limitName": null,
            "primary": { "usedPercent": 12, "windowDurationMins": 300, "resetsAt": 1796094000 },
            "secondary": { "usedPercent": 0, "windowDurationMins": 10080, "resetsAt": 1796461200 },
            "credits": { "hasCredits": true, "unlimited": false, "balance": "62500" },
            "planType": "pro", "rateLimitReachedType": null
        },
        "rateLimitsByLimitId": null,
        "rateLimitResetCredits": { "availableCount": 3, "credits": [
            { "id": "a", "resetType": "weekly", "status": "available", "grantedAt": 1, "expiresAt": 1796947200 },
            { "id": "b", "resetType": "weekly", "status": "available", "grantedAt": 1, "expiresAt": 1796083199 },
            { "id": "c", "resetType": "weekly", "status": "redeemed", "grantedAt": 1, "expiresAt": 1796947200 },
            { "id": "d", "resetType": "weekly", "status": "available", "grantedAt": 1, "expiresAt": null },
            { "id": "e", "resetType": "weekly", "status": "available", "grantedAt": 1, "expiresAt": 1796515200 }
        ] }
    }"#;

    #[test]
    fn codex_app_server_answer_gives_the_windows_the_plan_the_credits_and_the_saved_resets() {
        let answer: Value = serde_json::from_str(CODEX_RATE_LIMITS).unwrap();
        let quota = codex_app_server_quota(&answer, NOW_SECS).unwrap();
        assert_eq!(quota.tool, "codex");
        assert_eq!(
            names(&quota),
            vec![(TIER_FIVE_HOUR, 12.0), (TIER_SEVEN_DAY, 0.0)]
        );
        assert_eq!(
            quota.tiers[0].resets_at.as_deref(),
            Some("2026-12-01T03:00:00+00:00")
        );
        assert_eq!(quota.tiers[1].resets_at, None);
        assert_eq!(quota.credential_message.as_deref(), Some("ChatGPT Pro"));
        assert_eq!(quota.credits_balance, Some(62500.0));
        // b has expired and c is used; the rest come by expiry, the one that never expires last
        assert_eq!(
            quota.reset_credits.unwrap().expires_at,
            vec![
                Some("2026-12-06T00:00:00+00:00".to_string()),
                Some("2026-12-11T00:00:00+00:00".to_string()),
                None
            ]
        );
    }

    #[test]
    fn codex_app_server_answer_with_no_window_has_nothing_to_read() {
        for answer in [
            json!({}),
            json!({ "rateLimits": { "primary": null, "secondary": null, "planType": null } }),
            json!({ "rateLimits": { "primary": { "windowDurationMins": 300 } } }),
        ] {
            assert!(codex_app_server_quota(&answer, NOW_SECS).is_none());
        }
        // Only the number of saved resets is known: each counts, with no expiry
        let counted = codex_app_server_quota(
            &json!({
                "rateLimits": { "primary": { "usedPercent": 5 } },
                "rateLimitResetCredits": { "availableCount": 2, "credits": null }
            }),
            NOW_SECS,
        )
        .unwrap();
        assert_eq!(names(&counted), vec![("unknown", 5.0)]);
        assert_eq!(counted.reset_credits.unwrap().expires_at, vec![None, None]);
        assert_eq!(counted.credential_message, None);
    }

    /// The answer of `account.getQuota`, built from the field names in GitHub's SDK (`AccountGetQuotaResult`);
    /// never seen from a real client.
    const COPILOT_QUOTA: &str = r#"{
        "copilotPlan": "individual_pro",
        "quotaSnapshots": {
            "premium_interactions": { "entitlementRequests": 300, "usedRequests": 75,
                "remainingPercentage": 75.0, "overage": 0, "resetDate": "2026-12-01T00:00:00.000Z",
                "isUnlimitedEntitlement": false },
            "chat": { "entitlementRequests": 0, "usedRequests": 0, "remainingPercentage": 100.0,
                "overage": 0, "isUnlimitedEntitlement": true },
            "completions": { "entitlementRequests": 2000, "usedRequests": 500, "overage": 0,
                "resetDate": "2026-12-01", "isUnlimitedEntitlement": false }
        }
    }"#;

    #[test]
    fn copilot_answer_gives_each_allowance_that_has_a_limit() {
        let answer: Value = serde_json::from_str(COPILOT_QUOTA).unwrap();
        let quota = copilot_quota(&answer).unwrap();
        assert_eq!(quota.tool, "copilot");
        assert_eq!(
            names(&quota),
            vec![
                (TIER_COPILOT_PREMIUM, 25.0),
                (TIER_COPILOT_COMPLETIONS, 25.0)
            ]
        );
        assert_eq!(
            quota.tiers[0].resets_at.as_deref(),
            Some("2026-12-01T00:00:00.000Z")
        );
        assert_eq!(quota.tiers[1].resets_at.as_deref(), Some("2026-12-01"));
        assert_eq!(
            quota.credential_message.as_deref(),
            Some("Copilot Individual_pro")
        );
    }

    #[test]
    fn copilot_answer_with_no_limited_allowance_has_nothing_to_read() {
        for answer in [
            json!({}),
            json!({ "quotaSnapshots": {} }),
            json!({ "quotaSnapshots": { "premium_interactions": { "isUnlimitedEntitlement": true,
                "remainingPercentage": 100 } } }),
            json!({ "quotaSnapshots": { "premium_interactions": { "entitlementRequests": 0,
                "usedRequests": 0 }, "chat": null } }),
        ] {
            assert!(copilot_quota(&answer).is_none());
        }
        // More used than allowed is all of it
        let over = copilot_quota(&json!({ "quotaSnapshots": { "premium_interactions": {
            "remainingPercentage": -20.0 } } }))
        .unwrap();
        assert_eq!(names(&over), vec![(TIER_COPILOT_PREMIUM, 100.0)]);
        assert_eq!(over.credential_message, None);
    }

    /// The answer of `x.ai/billing`, built from the field names in xAI's source (`BillingConfigResponse`);
    /// never seen from a real client.
    const GROK_BILLING: &str = r#"{
        "config": {
            "creditUsagePercent": 37.5,
            "currentPeriod": { "type": "USAGE_PERIOD_TYPE_WEEKLY",
                "start": "2026-11-28T00:00:00Z", "end": "2026-12-05T00:00:00Z" },
            "prepaidBalance": { "val": 0 }, "onDemandCap": { "val": 0 }, "onDemandUsed": { "val": 0 },
            "isUnifiedBillingUser": true, "history": []
        },
        "on_demand_enabled": false,
        "subscription_tier": "SuperGrok Heavy"
    }"#;

    #[test]
    fn grok_billing_answer_gives_the_periods_credit_and_its_end() {
        let answer: Value = serde_json::from_str(GROK_BILLING).unwrap();
        let quota = grok_billing_quota(&answer, NOW_SECS).unwrap();
        assert_eq!(quota.tool, "grokbuild");
        assert_eq!(names(&quota), vec![(TIER_WEEKLY_LIMIT, 37.5)]);
        assert_eq!(
            quota.tiers[0].resets_at.as_deref(),
            Some("2026-12-05T00:00:00+00:00")
        );
        assert_eq!(quota.credential_message.as_deref(), Some("SuperGrok Heavy"));
    }

    #[test]
    fn grok_period_is_named_by_its_type_and_else_by_how_far_its_end_is() {
        let with = |period: Value| {
            grok_billing_quota(
                &json!({ "config": { "creditUsagePercent": 10.0, "currentPeriod": period },
                    "subscriptionTier": " SuperGrok " }),
                NOW_SECS,
            )
            .unwrap()
        };
        let monthly =
            with(json!({ "type": "USAGE_PERIOD_TYPE_MONTHLY", "end": "2026-12-03T00:00:00Z" }));
        assert_eq!(monthly.tiers[0].name, TIER_MONTHLY);
        assert_eq!(monthly.credential_message.as_deref(), Some("SuperGrok"));
        // A type that says neither: a week away is the weekly window, a month away the monthly one
        let week = with(json!({ "type": "SOMETHING_NEW", "end": "2026-12-07T00:00:00Z" }));
        assert_eq!(week.tiers[0].name, TIER_WEEKLY_LIMIT);
        let month = with(json!({ "end": "2026-12-30T00:00:00Z" }));
        assert_eq!(month.tiers[0].name, TIER_MONTHLY);
        // No period, or an end that is no time: the credit allowance, with no countdown
        for period in [Value::Null, json!({ "end": "soon" })] {
            let quota = with(period);
            assert_eq!(quota.tiers[0].name, TIER_CREDITS);
            assert_eq!(quota.tiers[0].resets_at, None);
        }

        for answer in [
            json!({}),
            json!({ "config": null }),
            json!({ "config": { "currentPeriod": { "end": "2026-12-07T00:00:00Z" } } }),
            json!({ "config": { "creditUsagePercent": "37" } }),
        ] {
            assert!(grok_billing_quota(&answer, NOW_SECS).is_none());
        }
    }

    #[test]
    fn a_plan_is_named_behind_its_product() {
        assert_eq!(
            plan_name("ChatGPT", Some("plus")).as_deref(),
            Some("ChatGPT Plus")
        );
        assert_eq!(plan_name("ChatGPT", Some("  ")), None);
        assert_eq!(plan_name("ChatGPT", None), None);
    }

    /// What the other end of a line-framed conversation received, and its scripted answers.
    async fn serve_lines(
        stream: tokio::io::DuplexStream,
        answers: Vec<&'static str>,
    ) -> Vec<Value> {
        let (read, mut write) = tokio::io::split(stream);
        let mut lines = BufReader::new(read).lines();
        let mut seen = Vec::new();
        let mut answers = answers.into_iter();
        while let Ok(Some(line)) = lines.next_line().await {
            let message: Value = serde_json::from_str(&line).unwrap();
            let asked = message.get("id").is_some();
            seen.push(message);
            if asked {
                let Some(answer) = answers.next() else { break };
                write.write_all(answer.as_bytes()).await.unwrap();
            }
        }
        seen
    }

    #[tokio::test]
    async fn a_line_framed_conversation_waits_for_its_own_answer() {
        let (ours, theirs) = tokio::io::duplex(4096);
        let server = tokio::spawn(serve_lines(
            theirs,
            vec![
                "starting up\n{\"method\":\"log\",\"params\":{}}\n{\"id\":1,\"result\":{\"ok\":true}}\n",
                "{\"id\":7,\"result\":\"another\"}\n{\"id\":2,\"error\":{\"code\":-32601,\"message\":\"no\"}}\n",
                "{\"id\":3,\"result\":{\"rateLimits\":{}}}\n",
            ],
        ));
        let (read, write) = tokio::io::split(ours);
        let mut peer = Peer::new(BufReader::new(read), write, Framing::Lines, false);
        assert_eq!(
            peer.request("initialize", json!({ "clientInfo": {} }))
                .await,
            Some(json!({ "ok": true }))
        );
        peer.notify("initialized").await.unwrap();
        // An error is no answer, and the conversation goes on after it
        assert_eq!(peer.request("no/such", Value::Null).await, None);
        assert_eq!(
            peer.request("account/rateLimits/read", Value::Null).await,
            Some(json!({ "rateLimits": {} }))
        );
        drop(peer);
        assert_eq!(
            server.await.unwrap(),
            vec![
                json!({ "id": 1, "method": "initialize", "params": { "clientInfo": {} } }),
                json!({ "method": "initialized" }),
                json!({ "id": 2, "method": "no/such" }),
                json!({ "id": 3, "method": "account/rateLimits/read" }),
            ]
        );
    }

    #[tokio::test]
    async fn a_header_framed_conversation_reads_whole_messages_and_ends_with_the_other_side() {
        let (ours, theirs) = tokio::io::duplex(4096);
        let server = tokio::spawn(async move {
            let (read, mut write) = tokio::io::split(theirs);
            let mut read = BufReader::new(read);
            let mut header = String::new();
            read.read_line(&mut header).await.unwrap();
            let length: usize = header
                .trim()
                .strip_prefix("Content-Length: ")
                .unwrap()
                .parse()
                .unwrap();
            read.read_line(&mut String::new()).await.unwrap();
            let mut body = vec![0; length];
            read.read_exact(&mut body).await.unwrap();
            let framed = |body: &str| format!("Content-Length: {}\r\n\r\n{body}", body.len());
            let note = framed(r#"{"jsonrpc":"2.0","method":"log","params":{"text":"é"}}"#);
            let answer = framed(r#"{"jsonrpc":"2.0","id":1,"result":{"copilotPlan":"free"}}"#);
            write
                .write_all(format!("{note}{answer}").as_bytes())
                .await
                .unwrap();
            serde_json::from_slice::<Value>(&body).unwrap()
        });
        let (read, write) = tokio::io::split(ours);
        let mut peer = Peer::new(BufReader::new(read), write, Framing::ContentLength, true);
        assert_eq!(
            peer.request("account.getQuota", json!({})).await,
            Some(json!({ "copilotPlan": "free" }))
        );
        assert_eq!(
            server.await.unwrap(),
            json!({ "jsonrpc": "2.0", "id": 1, "method": "account.getQuota", "params": {} })
        );
        // The other side is gone: no answer, rather than a wait
        assert_eq!(peer.request("account.getQuota", json!({})).await, None);
    }

    /// A stand-in `codex` on a PATH of its own that answers as an app-server would.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_client_started_as_a_server_is_asked_on_its_stdio() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let noted = dir.path().join("noted");
        let script = format!(
            "#!/bin/sh\necho \"args=$*\" > '{}'\nread first\necho '{{\"id\":1,\"result\":{{}}}}'\nread second\nread third\necho '{{\"id\":2,\"result\":{{\"rateLimits\":{{\"primary\":{{\"usedPercent\":9,\"windowDurationMins\":300}}}}}}}}'\n",
            noted.display()
        );
        let codex = dir.path().join("codex");
        std::fs::write(&codex, script).unwrap();
        std::fs::set_permissions(&codex, std::fs::Permissions::from_mode(0o755)).unwrap();
        let env = vec![(
            "PATH".to_string(),
            format!("{}:/usr/bin:/bin", dir.path().display()),
        )];

        let mut command = crate::subscription::client_command(std::path::Path::new("codex"), env);
        command.arg("app-server");
        let (_child, mut peer) = start(command, Framing::Lines, false).unwrap();
        peer.request("initialize", json!({})).await.unwrap();
        peer.notify("initialized").await.unwrap();
        let answer = peer
            .request("account/rateLimits/read", Value::Null)
            .await
            .unwrap();
        let quota = codex_app_server_quota(&answer, NOW_SECS).unwrap();
        assert_eq!(names(&quota), vec![(TIER_FIVE_HOUR, 9.0)]);
        assert_eq!(
            std::fs::read_to_string(&noted).unwrap(),
            "args=app-server\n"
        );

        // A program that is not there cannot be started
        let nowhere = vec![("PATH".to_string(), "/nonexistent".to_string())];
        assert!(start(
            crate::subscription::client_command(std::path::Path::new("codex"), nowhere),
            Framing::Lines,
            false
        )
        .is_err());
    }
}
