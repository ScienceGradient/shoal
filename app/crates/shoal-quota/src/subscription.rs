//! How much of each client's plan is used.
//!
//! A reading comes one of the ways in [`Source`]: what the client itself reports (its own usage command, or what
//! it wrote on disk), or what the vendor answers when asked with the client's sign-in (`direct`). Which way a
//! client is read is the caller's choice, passed in from the person's settings; with no choice, a client is read
//! the way it reports itself, and a client that reports nothing has no reading. Whatever the way, the result has
//! one shape, the one the page, the tray and the record of past windows read.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use shoal_base::app_config::AppType;

use crate::usage_cache::UsageCache;

/// Whether the client's sign-in could be used.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CredentialStatus {
    Valid,
    Expired,
    /// The access token has expired but the refresh token still works: the client gets a new one the next time
    /// it runs, with no new sign-in.
    RefreshPending,
    NotFound,
    ParseError,
}

/// One rate-limit window (the 5-hour session, the 7-day week).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaTier {
    /// The window's name: five_hour, seven_day, seven_day_fable, seven_day_opus and so on
    pub name: String,
    /// The percentage used, 0 to 100
    pub utilization: f64,
    /// When it resets, ISO 8601
    pub resets_at: Option<String>,
    /// ZenMux: the amount used, in USD
    #[serde(skip_serializing_if = "Option::is_none")]
    pub used_value_usd: Option<f64>,
    /// ZenMux: the window's cap, in USD
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_value_usd: Option<f64>,
}

/// Usage beyond the plan.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtraUsage {
    pub is_enabled: bool,
    pub monthly_limit: Option<f64>,
    pub used_credits: Option<f64>,
    pub utilization: Option<f64>,
    pub currency: Option<String>,
}

/// The limit resets a ChatGPT plan has saved (Codex's "keep a reset, use it when needed").
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResetCredits {
    /// When each usable reset expires (ISO 8601), the earliest first; one that never expires is None and comes
    /// last. The length is how many there are (only those available and not yet expired when asked).
    pub expires_at: Vec<Option<String>>,
}

/// The way a reading was taken. A new way is a new variant here and a reader behind it: callers pass the
/// person's choice through and need no change.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Source {
    /// What the client itself reports: its own usage command, or what it wrote on disk.
    Client,
    /// What the vendor answers when asked with the client's sign-in.
    Credential,
}

/// A plan's usage as one reading found it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionQuota {
    pub tool: String,
    pub credential_status: CredentialStatus,
    /// Why the sign-in could not be used; on a reading the client reported, the plan's name ("Claude Max").
    pub credential_message: Option<String>,
    pub success: bool,
    pub tiers: Vec<QuotaTier>,
    pub extra_usage: Option<ExtraUsage>,
    /// Only a ChatGPT plan has these; None when they were not found, which does not affect the quota itself
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset_credits: Option<ResetCredits>,
    /// The Codex Credits a ChatGPT plan bought (spent only once the quota is used up); None when there are none,
    /// they are unlimited, or the balance is 0
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credits_balance: Option<f64>,
    /// The way this reading was taken; None when nothing was read
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<Source>,
    pub error: Option<String>,
    pub queried_at: Option<i64>,
}

impl SubscriptionQuota {
    /// Nothing to read: the page shows nothing for it.
    pub fn not_found(tool: &str) -> Self {
        Self {
            tool: tool.to_string(),
            credential_status: CredentialStatus::NotFound,
            credential_message: None,
            success: false,
            tiers: vec![],
            extra_usage: None,
            reset_credits: None,
            credits_balance: None,
            source: None,
            error: None,
            queried_at: None,
        }
    }

    pub fn error(tool: &str, status: CredentialStatus, message: String) -> Self {
        Self {
            tool: tool.to_string(),
            credential_status: status,
            credential_message: Some(message.clone()),
            success: false,
            tiers: vec![],
            extra_usage: None,
            reset_credits: None,
            credits_balance: None,
            source: None,
            error: Some(message),
            queried_at: Some(now_millis()),
        }
    }
}

/// The names of Claude's windows; an unknown window of the old shape keeps the name it came with.
pub const TIER_FIVE_HOUR: &str = "five_hour";
pub const TIER_SEVEN_DAY: &str = "seven_day";
/// The name used here for Fable's week; in a reading it is a row of `limits[]` whose `scope.model` says Fable.
pub const TIER_SEVEN_DAY_FABLE: &str = "seven_day_fable";
pub const TIER_SEVEN_DAY_OPUS: &str = "seven_day_opus";
pub const TIER_SEVEN_DAY_SONNET: &str = "seven_day_sonnet";

/// The weekly window of a coding plan (Kimi, MiniMax). The plan queries, the tray and the flattening into a
/// usage result share this one name.
pub const TIER_WEEKLY_LIMIT: &str = "weekly_limit";

/// The monthly window. Volcengine Ark's Agent Plan and Coding Plan show 5 hours, a week and a month (Kimi and
/// MiniMax only 5 hours and a week); the page's `TIER_I18N_KEYS` maps it to `subscription.monthly`.
pub const TIER_MONTHLY: &str = "monthly";

/// The rolling 30-day window of Codex's free plan (a paid plan's second window is 7 days, `seven_day`).
/// `window_seconds_to_tier_name`, the tray's monthly group and the page's `TIER_I18N_KEYS`
/// (`subscription.thirtyDay`) share this one name. See #3651.
pub const TIER_THIRTY_DAY: &str = "30_day";

/// The fallback name of Grok's credit window. Grok's billing endpoint answers one credit window, which
/// `direct::grok::tier_name_for_reset` maps to `weekly_limit` or `monthly` by how far the reset is, and to this
/// when neither fits; the page's `TIER_I18N_KEYS` maps it to `subscription.credits`.
pub const TIER_CREDITS: &str = "credits";

/// Gemini's groups, by model rather than by time (`direct::classify_gemini_model`).
pub const TIER_GEMINI_PRO: &str = "gemini_pro";
pub const TIER_GEMINI_FLASH: &str = "gemini_flash";
pub const TIER_GEMINI_FLASH_LITE: &str = "gemini_flash_lite";

/// Claude's windows in the order they are listed.
pub(crate) const KNOWN_TIERS: &[&str] = &[
    TIER_FIVE_HOUR,
    TIER_SEVEN_DAY,
    TIER_SEVEN_DAY_FABLE,
    TIER_SEVEN_DAY_OPUS,
    TIER_SEVEN_DAY_SONNET,
];

/// A row of Claude's `limits[]`, which gives `percent` where the old top-level windows gave `utilization`.
#[derive(Deserialize)]
struct ApiScopedUsageWindow {
    percent: f64,
    resets_at: Option<String>,
}

/// Usage beyond the plan as Claude reports it.
#[derive(Deserialize)]
struct ApiExtraUsage {
    is_enabled: Option<bool>,
    monthly_limit: Option<f64>,
    used_credits: Option<f64>,
    utilization: Option<f64>,
    currency: Option<String>,
}

pub(crate) fn extra_usage_from(value: &serde_json::Value) -> Option<ExtraUsage> {
    serde_json::from_value::<ApiExtraUsage>(value.clone())
        .ok()
        .map(|e| ExtraUsage {
            is_enabled: e.is_enabled.unwrap_or(false),
            monthly_limit: e.monthly_limit,
            used_credits: e.used_credits,
            utilization: e.utilization,
            currency: e.currency,
        })
}

/// A row of `limits[]` as the window `name`; None when its percent or reset time is not what a row has.
fn limit_tier(name: &str, limit: &serde_json::Value) -> Option<QuotaTier> {
    let window = serde_json::from_value::<ApiScopedUsageWindow>(limit.clone()).ok()?;
    // As in Claude Code, `is_active` does not filter: 0% with no reset time can be a real allowance, and an
    // allowance that does not exist is left out of the list.
    (window.percent.is_finite() && window.percent >= 0.0).then(|| QuotaTier {
        name: name.to_string(),
        utilization: window.percent,
        resets_at: window.resets_at,
        used_value_usd: None,
        max_value_usd: None,
    })
}

/// One model's week from a row of `limits[]`; None for any other row.
pub(crate) fn weekly_scoped_tier(limit: &serde_json::Value) -> Option<QuotaTier> {
    if limit.get("kind").and_then(serde_json::Value::as_str) != Some("weekly_scoped")
        || limit.get("group").and_then(serde_json::Value::as_str) != Some("weekly")
        // A sub-limit of one surface is not folded into the model's whole week.
        || limit.pointer("/scope/surface").is_some_and(|v| !v.is_null())
    {
        return None;
    }
    let model = limit
        .pointer("/scope/model/display_name")
        .and_then(serde_json::Value::as_str)?;
    let tier_name = match model.trim().to_ascii_lowercase().as_str() {
        "fable" => TIER_SEVEN_DAY_FABLE,
        "opus" => TIER_SEVEN_DAY_OPUS,
        "sonnet" => TIER_SEVEN_DAY_SONNET,
        _ => return None,
    };
    limit_tier(tier_name, limit)
}

pub(crate) fn sort_claude_tiers(tiers: &mut [QuotaTier]) {
    tiers.sort_by_key(|tier| {
        KNOWN_TIERS
            .iter()
            .position(|&name| name == tier.name)
            .unwrap_or(KNOWN_TIERS.len())
    });
}

/// A window's length in seconds as a tier name (Claude's names, so the page's labels are reused).
pub(crate) fn window_seconds_to_tier_name(secs: i64) -> String {
    match secs {
        18000 => TIER_FIVE_HOUR.to_string(),
        604800 => TIER_SEVEN_DAY.to_string(),
        // The 30-day window of Codex's free plan, mapped to the constant the tray's monthly group and the page's
        // TIER_I18N_KEYS use (the fallback below would give the same "30_day", but from a string spread over
        // several places). See #3651.
        2_592_000 => TIER_THIRTY_DAY.to_string(),
        s => {
            let hours = s / 3600;
            if hours >= 24 {
                format!("{}_day", hours / 24)
            } else {
                format!("{}_hour", hours)
            }
        }
    }
}

/// A Unix timestamp in seconds as ISO 8601.
pub(crate) fn unix_ts_to_iso(ts: i64) -> Option<String> {
    chrono::DateTime::from_timestamp(ts, 0).map(|dt| dt.to_rfc3339())
}

pub(crate) fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

/// The `usage_report` in what `claude -p /usage --output-format stream-json` printed: one JSON row a line, the
/// report on the row that answers the command.
fn claude_usage_report(stdout: &str) -> Option<serde_json::Value> {
    stdout
        .lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .find_map(|mut row| row.get_mut("usage_report").map(serde_json::Value::take))
}

/// Whether the run ended in an error, by its `result` row.
fn claude_run_failed(stdout: &str) -> bool {
    stdout
        .lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .any(|row| {
            row.get("type").and_then(serde_json::Value::as_str) == Some("result")
                && row.get("is_error").and_then(serde_json::Value::as_bool) == Some(true)
        })
}

/// Claude's plan usage from the report's `rate_limits`: the session is the 5-hour window, `weekly_all` the week,
/// and each known model's `weekly_scoped` row its own week. A row of any other kind is left out.
fn claude_report_quota(rate_limits: &serde_json::Value, plan: Option<String>) -> SubscriptionQuota {
    let mut tiers: Vec<QuotaTier> = Vec::new();
    let limits = rate_limits
        .get("limits")
        .and_then(serde_json::Value::as_array);
    for limit in limits.into_iter().flatten() {
        let tier = match limit.get("kind").and_then(serde_json::Value::as_str) {
            Some("session") => limit_tier(TIER_FIVE_HOUR, limit),
            Some("weekly_all") => limit_tier(TIER_SEVEN_DAY, limit),
            _ => weekly_scoped_tier(limit),
        };
        if let Some(tier) = tier {
            if !tiers.iter().any(|t| t.name == tier.name) {
                tiers.push(tier);
            }
        }
    }
    sort_claude_tiers(&mut tiers);

    SubscriptionQuota {
        tool: "claude".to_string(),
        credential_status: CredentialStatus::Valid,
        credential_message: plan,
        success: true,
        tiers,
        extra_usage: rate_limits.get("extra_usage").and_then(extra_usage_from),
        reset_credits: None,
        credits_balance: None,
        source: None,
        error: None,
        queried_at: Some(now_millis()),
    }
}

/// What a finished `claude -p /usage` run says. A run with no plan limits in it (no sign-in to a plan, or a
/// Claude Code too old to answer) has nothing to read; a run that ended in an error is a failed query, and the
/// error never carries the client's own output.
fn claude_quota_from_stream(stdout: &str, plan: Option<String>) -> SubscriptionQuota {
    let report = claude_usage_report(stdout);
    match report
        .as_ref()
        .and_then(|report| report.get("rate_limits"))
        .filter(|limits| limits.is_object())
    {
        Some(rate_limits) => claude_report_quota(rate_limits, plan),
        None if claude_run_failed(stdout) => SubscriptionQuota::error(
            "claude",
            CredentialStatus::Valid,
            "Claude Code did not report usage. Sign in with claude and try again.".to_string(),
        ),
        None => SubscriptionQuota::not_found("claude"),
    }
}

/// What a reading takes from Claude Code's `.claude.json`: the plan's name, and the usage Claude Code cached for
/// its own display. Nothing else of the file is kept. It holds no credential, and the account's ids in it are
/// never read.
#[derive(Deserialize)]
struct ClaudeOwn {
    #[serde(rename = "oauthAccount", default)]
    account: Option<ClaudeOwnAccount>,
    #[serde(rename = "cachedUsageUtilization", default)]
    cached: Option<ClaudeOwnUsage>,
}

#[derive(Deserialize)]
struct ClaudeOwnAccount {
    #[serde(rename = "planDisplayName", default)]
    plan: Option<serde_json::Value>,
}

#[derive(Deserialize)]
struct ClaudeOwnUsage {
    #[serde(rename = "fetchedAtMs", default)]
    fetched_at_ms: Option<serde_json::Value>,
    #[serde(default)]
    utilization: Option<serde_json::Value>,
}

impl ClaudeOwn {
    fn read(claude_json: &Path) -> Option<Self> {
        serde_json::from_str(&std::fs::read_to_string(claude_json).ok()?).ok()
    }

    /// The plan's name as Claude Code shows it (`oauthAccount.planDisplayName`).
    fn plan_name(&self) -> Option<String> {
        let name = self.account.as_ref()?.plan.as_ref()?.as_str()?.trim();
        (!name.is_empty()).then(|| format!("Claude {name}"))
    }

    /// The usage Claude Code last fetched for itself, as a reading taken when it fetched it. Its `utilization`
    /// carries the rows of the `/usage` report in `limits`, and those are read as the report is, so a meter
    /// stays put when the reading switches between the two. Only without rows are the vendor's top-level
    /// windows read, by that parser: a window that is null is no window, and one with none at all has no tiers.
    fn cached_quota(&self) -> Option<SubscriptionQuota> {
        let cached = self.cached.as_ref()?;
        let fetched_at = cached.fetched_at_ms.as_ref()?.as_f64()? as i64;
        let utilization = cached.utilization.as_ref().filter(|u| u.is_object())?;
        let has_rows = utilization
            .get("limits")
            .and_then(serde_json::Value::as_array)
            .is_some_and(|rows| !rows.is_empty());
        let mut quota = if has_rows {
            claude_report_quota(utilization, None)
        } else {
            crate::direct::parse_claude_quota(utilization)
        };
        quota.credential_message = self.plan_name();
        quota.queried_at = Some(fetched_at);
        Some(quota)
    }
}

fn claude_plan_name(claude_json: &Path) -> Option<String> {
    ClaudeOwn::read(claude_json)?.plan_name()
}

/// The environment a client's own command starts from: the one given, without what marks a process as running
/// inside Claude Code (the command would take itself for a nested session).
fn client_env(base: impl IntoIterator<Item = (String, String)>) -> Vec<(String, String)> {
    base.into_iter()
        .filter(|(key, _)| key != "CLAUDECODE" && !key.starts_with("CLAUDE_CODE_"))
        .collect()
}

/// A client's own command, started from the login shell's environment (an app opened from the Dock has only
/// launchd's, and would not find the client), outside any project folder so that no project's hooks run, with
/// nothing to read on stdin. `SHOAL_INNER` tells Shoal's own hooks in the client that the run is a reading, not
/// a session, as the `shoal` command marks the clients it starts.
pub(crate) fn client_command(
    program: &Path,
    base_env: Vec<(String, String)>,
) -> tokio::process::Command {
    let env = client_env(base_env);
    #[cfg(windows)]
    let mut command = windows_client(program, &env);
    #[cfg(not(windows))]
    let mut command = tokio::process::Command::new(program);
    command
        .env_clear()
        .envs(env)
        .env("SHOAL_INNER", "1")
        .current_dir(std::env::temp_dir())
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    command
}

/// Start a resolved Windows executable directly, including the Node script behind an npm shim.
/// Other batch files use Rust's cmd handling. A quota check never opens its own console.
#[cfg(windows)]
fn windows_client(program: &Path, env: &[(String, String)]) -> tokio::process::Command {
    use shoal_core::terminal::{is_batch, npm_launcher};
    let path = env
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case("PATH"))
        .map(|(_, value)| std::ffi::OsStr::new(value));
    let npm = if is_batch(program) {
        npm_launcher(program, path)
    } else {
        None
    };
    let mut command = match npm {
        Some((node, words)) => {
            let mut command = tokio::process::Command::new(node);
            command.args(words);
            command
        }
        None => tokio::process::Command::new(program),
    };
    shoal_core::process::no_window_async(&mut command);
    command
}

/// Environment and executable discovery can read the system or run a login shell off the async
/// threads. On Windows a missing tool stays missing; a bare executable name can make Windows look
/// in directories the workbench's probe deliberately skipped.
pub(crate) async fn launch_client(
    tool: &'static str,
) -> Result<Option<tokio::process::Command>, String> {
    #[cfg(all(windows, not(test)))]
    {
        tokio::task::spawn_blocking(move || {
            use shoal_base::env::{resolve_default_tool, CommandDeadline, INSTALL_PROBE_TIMEOUT};

            let deadline = CommandDeadline::from_timeout(Some(INSTALL_PROBE_TIMEOUT));
            let program = resolve_default_tool(tool, deadline)?;
            Ok(program.map(|program| client_command(&program, shoal_base::env::launch_base_env())))
        })
        .await
        .map_err(|_| format!("Could not resolve {tool} for a quota reading"))?
    }
    #[cfg(all(windows, test))]
    {
        // Unit tests must never launch an installed client.
        let _ = tool;
        Ok(None)
    }
    #[cfg(not(windows))]
    {
        #[cfg(test)]
        let env = vec![("PATH".to_string(), String::new())];
        #[cfg(not(test))]
        let env = tokio::task::spawn_blocking(shoal_base::env::launch_base_env)
            .await
            .unwrap_or_else(|_| std::env::vars().collect());
        Ok(Some(client_command(Path::new(tool), env)))
    }
}

/// A missing command (also reported by spawn on Unix) has no quota. Any other launch failure is
/// a failed reading, so callers can diagnose it and keep a previously successful quota.
pub(crate) fn client_start_error(
    tool: &str,
    error: std::io::Error,
) -> Result<SubscriptionQuota, String> {
    if error.kind() == std::io::ErrorKind::NotFound {
        Ok(SubscriptionQuota::not_found(tool))
    } else {
        Err(format!(
            "Could not start {tool} for a quota reading: {error}"
        ))
    }
}

const CLAUDE_USAGE_TIMEOUT: Duration = Duration::from_secs(90);

/// How old the usage Claude Code cached for itself may be and still be the reading. Claude Code rewrites it at
/// most once a minute while it runs.
const CLAUDE_OWN_FRESH_MS: i64 = 5 * 60_000;
/// For a person's refresh it must be younger than this; an older one is read again with the command.
const CLAUDE_OWN_FRESH_ON_REFRESH_MS: i64 = 60_000;

/// Claude Code's plan usage, as Claude Code itself has it: the figure it cached for its own display while that
/// is fresh (a file read, and no process), and otherwise its `/usage` command, on the cadence (it starts Claude
/// Code, which takes seconds). Past that, whichever of the two readings is newer is the answer.
async fn read_claude<F>(
    cache: &UsageCache,
    app: &AppType,
    ask: Ask,
    claude_json: PathBuf,
    read: impl FnOnce() -> F,
) -> (Result<SubscriptionQuota, String>, bool)
where
    F: std::future::Future<Output = Result<SubscriptionQuota, String>>,
{
    let own = tokio::task::spawn_blocking(move || ClaudeOwn::read(&claude_json)?.cached_quota())
        .await
        .ok()
        .flatten();
    let own_age = own
        .as_ref()
        .map(|own| (now_millis() - own.queried_at.unwrap_or(0)).abs());
    if let (Some(own), Some(age)) = (&own, own_age) {
        let fresh = if ask.refresh {
            age < CLAUDE_OWN_FRESH_ON_REFRESH_MS
        } else {
            age <= CLAUDE_OWN_FRESH_MS
        };
        if fresh {
            // Claude Code is running and has just asked: with no window in its answer there is nothing to read
            let quota = if own.tiers.is_empty() {
                SubscriptionQuota::not_found("claude")
            } else {
                own.clone()
            };
            return (Ok(stamped(quota, Source::Client)), true);
        }
    }
    let (live, taken) = read_on_cadence(cache, app, ask, read).await;
    let own = own.filter(|own| !own.tiers.is_empty());
    let own_is_newer = match (&live, &own) {
        // Claude Code ran after the command was last run: what it cached then is the newer reading
        (Ok(read), Some(own)) if read.success => own.queried_at > read.queried_at,
        // The command failed: a cache a plain reading would take still stands (a person's refresh runs the command
        // on one over a minute old)
        (_, Some(_)) => own_age.is_some_and(|age| age <= CLAUDE_OWN_FRESH_MS),
        _ => false,
    };
    match own {
        Some(own) if own_is_newer => (Ok(stamped(own, Source::Client)), true),
        _ => (live, taken),
    }
}

/// Asks Claude Code for its plan usage with its own `/usage` command, which makes no model call. Without Claude
/// Code installed there is nothing to read; a run that does not finish in time is a failure that may pass.
async fn read_claude_usage() -> Result<SubscriptionQuota, String> {
    let claude_json = shoal_base::config::get_claude_mcp_path();
    let Some(command) = launch_client("claude").await? else {
        return Ok(SubscriptionQuota::not_found("claude"));
    };
    claude_usage_with(command, &claude_json).await
}

async fn claude_usage_with(
    mut command: tokio::process::Command,
    claude_json: &Path,
) -> Result<SubscriptionQuota, String> {
    command
        // In safe mode none of the person's hooks or plugins run, and with no session persistence the run leaves
        // no session behind
        .args([
            "-p",
            "/usage",
            "--safe-mode",
            "--no-session-persistence",
            "--output-format",
            "stream-json",
            "--verbose",
        ]);
    let child = match command.stdout(std::process::Stdio::piped()).spawn() {
        Ok(child) => child,
        Err(error) => return client_start_error("claude", error),
    };
    // A reading that ends or times out must also clean up any descendants on Windows.
    let _tree = shoal_core::process::Tree::of(&child);
    let output = match tokio::time::timeout(CLAUDE_USAGE_TIMEOUT, child.wait_with_output()).await {
        Ok(Ok(output)) => output,
        Ok(Err(error)) => return Err(format!("Could not read Claude Code quota: {error}")),
        Err(_) => return Err("Claude Code usage query timed out".to_string()),
    };
    let quota = claude_quota_from_stream(
        &String::from_utf8_lossy(&output.stdout),
        claude_plan_name(claude_json),
    );
    if !output.status.success() && !quota.success && quota.error.is_none() {
        return Err(format!(
            "Claude Code quota command exited with {}",
            output.status
        ));
    }
    Ok(quota)
}

/// How many of the newest rollout files are looked at for a reading.
const CODEX_ROLLOUTS_READ: usize = 5;
/// A reading is nearly always in the last part of a rollout: this much is read first, the whole file only when
/// it holds none.
const ROLLOUT_TAIL: u64 = 256 * 1024;

/// The newest rollout files under Codex's `sessions/<year>/<month>/<day>`, the newest first.
fn codex_rollouts(sessions: &Path) -> Vec<PathBuf> {
    fn walk(dir: &Path, depth: usize, files: &mut Vec<(SystemTime, PathBuf)>) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if depth < 3 {
                walk(&path, depth + 1, files);
                continue;
            }
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name.starts_with("rollout-") && name.ends_with(".jsonl") {
                if let Ok(modified) = entry.metadata().and_then(|meta| meta.modified()) {
                    files.push((modified, path));
                }
            }
        }
    }
    let mut files = Vec::new();
    walk(sessions, 0, &mut files);
    files.sort_by_key(|b| std::cmp::Reverse(b.0));
    files
        .into_iter()
        .take(CODEX_ROLLOUTS_READ)
        .map(|(_, path)| path)
        .collect()
}

/// The last `rate_limits` Codex wrote in this text, with when it wrote them (milliseconds). Codex records the
/// limits the server sent with each turn, in the `payload` of a row.
fn last_rate_limits(text: &str) -> Option<(serde_json::Value, Option<i64>)> {
    text.lines()
        .rev()
        .filter(|line| line.contains("\"rate_limits\""))
        .find_map(|line| {
            let mut row: serde_json::Value = serde_json::from_str(line).ok()?;
            let at = row
                .get("timestamp")
                .and_then(serde_json::Value::as_str)
                .and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok())
                .map(|at| at.timestamp_millis());
            let limits = row.pointer_mut("/payload/rate_limits")?.take();
            limits.is_object().then_some((limits, at))
        })
}

/// The last `rate_limits` in a rollout file, and when they were written: the row's own time, else the file's.
fn rollout_rate_limits(path: &Path) -> Option<(serde_json::Value, i64)> {
    use std::io::{Read, Seek, SeekFrom};

    let mut file = std::fs::File::open(path).ok()?;
    let meta = file.metadata().ok()?;
    let read_from = |file: &mut std::fs::File, start: u64| -> Option<String> {
        file.seek(SeekFrom::Start(start)).ok()?;
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).ok()?;
        let text = String::from_utf8_lossy(&bytes).into_owned();
        // A read that starts inside a row drops that row's remains
        Some(match (start, text.find('\n')) {
            (0, _) | (_, None) => text,
            (_, Some(end)) => text[end + 1..].to_string(),
        })
    };
    let start = meta.len().saturating_sub(ROLLOUT_TAIL);
    let found = read_from(&mut file, start)
        .as_deref()
        .and_then(last_rate_limits)
        .or_else(|| {
            (start > 0)
                .then(|| read_from(&mut file, 0))
                .flatten()
                .as_deref()
                .and_then(last_rate_limits)
        })?;
    let written = found.1.or_else(|| {
        let modified = meta.modified().ok()?;
        Some(modified.duration_since(UNIX_EPOCH).ok()?.as_millis() as i64)
    });
    Some((found.0, written.unwrap_or_else(now_millis)))
}

/// Codex's plan usage from the `rate_limits` it recorded at `read_at`. A window whose reset has passed since is
/// left out: what was used of it no longer holds. None when no window is left.
fn codex_recorded_quota(
    rate_limits: &serde_json::Value,
    read_at: i64,
    now_secs: i64,
) -> Option<SubscriptionQuota> {
    let mut tiers = Vec::new();
    for window in [rate_limits.get("primary"), rate_limits.get("secondary")]
        .into_iter()
        .flatten()
    {
        let number = |key: &str| window.get(key).and_then(serde_json::Value::as_f64);
        let (Some(used), Some(resets_at)) = (number("used_percent"), number("resets_at")) else {
            continue;
        };
        let resets_at = resets_at as i64;
        if resets_at <= now_secs {
            continue;
        }
        tiers.push(QuotaTier {
            name: number("window_minutes")
                .map(|minutes| window_seconds_to_tier_name(minutes as i64 * 60))
                .unwrap_or_else(|| "unknown".to_string()),
            utilization: used,
            // With nothing used the server may send now plus the window's length; that placeholder is hidden,
            // or it would start a countdown that means nothing.
            resets_at: if used == 0.0 {
                None
            } else {
                unix_ts_to_iso(resets_at)
            },
            used_value_usd: None,
            max_value_usd: None,
        });
    }
    if tiers.is_empty() {
        return None;
    }
    let plan = rate_limits
        .get("plan_type")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|plan| !plan.is_empty())
        .map(|plan| {
            let mut letters = plan.chars();
            let first = letters.next().map(|c| c.to_ascii_uppercase());
            format!("ChatGPT {}{}", first.unwrap_or_default(), letters.as_str())
        });
    Some(SubscriptionQuota {
        tool: "codex".to_string(),
        credential_status: CredentialStatus::Valid,
        credential_message: plan,
        success: true,
        tiers,
        extra_usage: None,
        reset_credits: None,
        credits_balance: rate_limits
            .get("credits")
            .and_then(crate::direct::parse_codex_credits_balance),
        source: None,
        error: None,
        queried_at: Some(read_at),
    })
}

/// Codex's plan usage as Codex last recorded it: no process, the newest rollout files under its `sessions`. The
/// reading is as old as Codex's last turn, and `queried_at` says so. With it comes whether every window the
/// record lists is still open; None when no window is.
fn read_codex_record(codex_dir: &Path, now_secs: i64) -> Option<(SubscriptionQuota, bool)> {
    let (limits, read_at) = codex_rollouts(&codex_dir.join("sessions"))
        .iter()
        .find_map(|path| rollout_rate_limits(path))?;
    let quota = codex_recorded_quota(&limits, read_at, now_secs)?;
    let listed = [limits.get("primary"), limits.get("secondary")]
        .into_iter()
        .flatten()
        .filter(|window| {
            window
                .get("used_percent")
                .is_some_and(|used| used.is_number())
        })
        .count();
    let whole = quota.tiers.len() == listed;
    Some((quota, whole))
}

/// Codex's plan usage, as Codex itself has it: its own record while that is fresh, and otherwise its own server
/// (`codex app-server`), asked on the cadence. The record is stale once a window it lists has reset, or once it
/// is older than the cadence lets a reading be. Whichever of the two readings is newer is the answer.
async fn read_codex(
    cache: &UsageCache,
    app: &AppType,
    ask: Ask,
) -> (Result<SubscriptionQuota, String>, bool) {
    let codex_dir = shoal_base::config::get_codex_config_dir();
    let now = now_millis();
    let recorded = tokio::task::spawn_blocking(move || read_codex_record(&codex_dir, now / 1000))
        .await
        .ok()
        .flatten();
    if let Some((quota, true)) = &recorded {
        let resets = reset_times(quota);
        if !reading_due(now, quota.queried_at, ask.session_at, &resets, ask.refresh) {
            return (Ok(stamped(quota.clone(), Source::Client)), true);
        }
    }
    let (live, taken) =
        read_on_cadence(cache, app, ask, crate::stdio_rpc::read_codex_app_server).await;
    // A readable local record is still useful after a failed live check. With no record,
    // preserve the failure so a broken launcher does not look like an uninstalled client.
    if recorded.is_none() && live.is_err() {
        return (live, taken);
    }
    let live = live.ok().filter(|quota| quota.success);
    let recorded = recorded.map(|(quota, _)| stamped(quota, Source::Client));
    match (recorded, live) {
        // Codex has run a turn since its server was asked: the record is the newer reading. The saved resets
        // are only in the server's answer, and are kept.
        (Some(mut recorded), Some(live)) if recorded.queried_at > live.queried_at => {
            recorded.reset_credits = live.reset_credits;
            (Ok(recorded), true)
        }
        (_, Some(live)) => (Ok(live), taken),
        (Some(recorded), None) => (Ok(recorded), true),
        (None, None) => (
            Ok(stamped(
                SubscriptionQuota::not_found("codex"),
                Source::Client,
            )),
            true,
        ),
    }
}

/// A reading that starts a client is taken at most this often while the client is in use or a window is about
/// to reset.
pub const BUSY_INTERVAL_MS: i64 = 5 * 60_000;
/// And at most this often otherwise.
pub const IDLE_INTERVAL_MS: i64 = 30 * 60_000;
/// How recent a session, or how near a reset, counts as "in use" and "about to".
pub const NEAR_MS: i64 = 15 * 60_000;

/// Whether a reading that costs a process start is due now.
///
/// `last_read_at` is when the last one finished, `session_at` when a session of the client last ran, and
/// `resets_at` the reset times of the windows the last reading found (all in milliseconds). A person's own
/// refresh always reads. A reset that passed less than [`NEAR_MS`] ago counts as near, so the window that just
/// reset is read again soon after.
pub fn reading_due(
    now: i64,
    last_read_at: Option<i64>,
    session_at: Option<i64>,
    resets_at: &[i64],
    manual: bool,
) -> bool {
    let Some(last) = last_read_at else {
        return true;
    };
    if manual || now < last {
        return true;
    }
    let busy = session_at.is_some_and(|at| now - at <= NEAR_MS)
        || resets_at.iter().any(|at| (at - now).abs() <= NEAR_MS);
    now - last
        >= if busy {
            BUSY_INTERVAL_MS
        } else {
            IDLE_INTERVAL_MS
        }
}

/// How one reading is asked for.
#[derive(Debug, Clone, Copy, Default)]
pub struct Ask {
    /// An explicit choice fixes the source. None tries the client's report and falls back to its
    /// sign-in when the report has no windows and the vendor can read the plan.
    pub way: Option<Source>,
    /// A person asked for it: read now, whatever the cadence says.
    pub refresh: bool,
    /// When a session of this client last ran, in milliseconds: the cadence reads more often while it is in use.
    pub session_at: Option<i64>,
}

/// The reset times of a reading's windows, in milliseconds.
pub(crate) fn reset_times(quota: &SubscriptionQuota) -> Vec<i64> {
    quota
        .tiers
        .iter()
        .filter_map(|tier| tier.resets_at.as_deref())
        .filter_map(|at| chrono::DateTime::parse_from_rfc3339(at).ok())
        .map(|at| at.timestamp_millis())
        .collect()
}

/// A reading that starts a client's own command, taken on the cadence and never twice at once: a second caller
/// waits for the reading in flight and gets its answer.
async fn read_on_cadence<F>(
    cache: &UsageCache,
    app: &AppType,
    ask: Ask,
    read: impl FnOnce() -> F,
) -> (Result<SubscriptionQuota, String>, bool)
where
    F: std::future::Future<Output = Result<SubscriptionQuota, String>>,
{
    let asked_at = now_millis();
    let gate = cache.reading_gate(app);
    let mut last = gate.lock().await;
    if let Some((read_at, outcome)) = last.as_ref() {
        // A refresh that waited on a reading in flight takes that reading: it is newer than the request
        let fresh = if ask.refresh {
            *read_at >= asked_at
        } else {
            let resets = outcome.as_ref().map(reset_times).unwrap_or_default();
            !reading_due(now_millis(), Some(*read_at), ask.session_at, &resets, false)
        };
        if fresh {
            return (outcome.clone(), false);
        }
    }
    let mut outcome = read().await;
    if let Ok(quota) = outcome.as_mut() {
        quota.source = Some(Source::Client);
    }
    *last = Some((now_millis(), outcome.clone()));
    (outcome, true)
}

/// The plan usage of one client (`claude`, `codex`, `agy`, `copilot`, `grokbuild`, `gemini`), read the way `ask`
/// says. By default, prefer the client's own report. Claude, Codex, Gemini and Grok can also be
/// read with the client's sign-in when that is the explicit choice or the client's report has no windows.
///
/// A reading that was taken (a success, or a failure that will not pass by itself) goes into `cache` and out to
/// the page as `usage-cache-updated`, so the page and the tray show the same one. A failure that may pass is an
/// `Err`, kept out of both: the page retries and goes on showing the last reading.
///
/// Reading Codex's own record is a file read and happens on every call. Any other reading the client reports
/// starts the client, so it follows [`reading_due`], and between such readings the last one is returned.
pub async fn get_subscription_quota(
    cache: &UsageCache,
    emit: &shoal_base::Emit,
    tool: &str,
    ask: Ask,
) -> Result<SubscriptionQuota, String> {
    let Ok(app) = AppType::from_str(tool) else {
        return Ok(SubscriptionQuota::not_found(tool));
    };
    read_subscription_with(cache, emit, app.clone(), ask.way, |way| {
        read_subscription_source(cache, &app, ask, way)
    })
    .await
}

type QuotaReading = (Result<SubscriptionQuota, String>, bool);

fn supports_credential(app: &AppType) -> bool {
    matches!(
        app,
        AppType::Claude | AppType::Codex | AppType::Gemini | AppType::GrokBuild
    )
}

async fn read_subscription_source(
    cache: &UsageCache,
    app: &AppType,
    ask: Ask,
    way: Source,
) -> QuotaReading {
    match (way, app) {
        (Source::Client, AppType::Claude) => {
            let claude_json = shoal_base::config::get_claude_mcp_path();
            read_claude(cache, app, ask, claude_json, read_claude_usage).await
        }
        (Source::Client, AppType::Agy) => {
            read_on_cadence(cache, app, ask, crate::agy::get_agy_subscription_quota).await
        }
        (Source::Client, AppType::Codex) => read_codex(cache, app, ask).await,
        (Source::Client, AppType::Copilot) => {
            read_on_cadence(cache, app, ask, crate::stdio_rpc::read_copilot_quota).await
        }
        (Source::Client, AppType::GrokBuild) => {
            read_on_cadence(cache, app, ask, crate::stdio_rpc::read_grok_billing).await
        }
        (Source::Credential, app) if supports_credential(app) => (
            crate::direct::get_subscription_quota(app.as_str())
                .await
                .map(|quota| stamped(quota, way)),
            true,
        ),
        // No reader this way for this client: nothing to read
        _ => (Ok(SubscriptionQuota::not_found(app.as_str())), false),
    }
}

fn has_windows(quota: &SubscriptionQuota) -> bool {
    quota.success && !quota.tiers.is_empty()
}

/// Report a concrete sign-in problem before a generic failure. An account with no windows is
/// still a more useful answer than a missing CLI or sign-in.
fn failure_priority(quota: &SubscriptionQuota) -> u8 {
    match quota.credential_status {
        CredentialStatus::Expired
        | CredentialStatus::RefreshPending
        | CredentialStatus::ParseError => 3,
        CredentialStatus::Valid if !quota.success => 2,
        CredentialStatus::Valid => 1,
        CredentialStatus::NotFound => 0,
    }
}

async fn read_subscription_with<F, Fut>(
    cache: &UsageCache,
    emit: &shoal_base::Emit,
    app: AppType,
    way: Option<Source>,
    mut read: F,
) -> Result<SubscriptionQuota, String>
where
    F: FnMut(Source) -> Fut,
    Fut: std::future::Future<Output = QuotaReading>,
{
    let (mut outcome, mut taken) = read(way.unwrap_or(Source::Client)).await;
    if way.is_none() && supports_credential(&app) {
        // A transient error should be retried using the same source, without using credentials.
        if let Ok(first) = &outcome {
            if !has_windows(first) {
                let (fallback, fallback_taken) = read(Source::Credential).await;
                let second = fallback?;
                if has_windows(&second)
                    || first.source.is_none()
                    || failure_priority(&second) > failure_priority(first)
                {
                    outcome = Ok(second);
                    taken = fallback_taken;
                }
            }
        }
    }
    if let Ok(snapshot) = &outcome {
        if snapshot.source.is_none() {
            return outcome;
        }
        let cached_source = cache.with_subscription(&app, |quota| quota.source);
        if taken || cached_source.is_some_and(|source| source != snapshot.source) {
            emit(
                "usage-cache-updated",
                serde_json::json!({
                    "kind": "subscription",
                    "appType": app.as_str(),
                    "data": snapshot,
                }),
            );
            cache.put_subscription(app, snapshot.clone());
        } else if cached_source.is_none() {
            // The cache was emptied since this reading was taken: it is still the latest
            cache.put_subscription(app, snapshot.clone());
        }
    }
    outcome
}

fn stamped(mut quota: SubscriptionQuota, way: Source) -> SubscriptionQuota {
    quota.source = Some(way);
    quota
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    /// The stream `claude -p /usage --output-format stream-json --verbose` printed (Claude Code 2.1.332), every
    /// value that says whose it is or what was used replaced.
    const CLAUDE_USAGE: &str = include_str!("../tests/fixtures/claude_usage.jsonl");
    /// A rollout row shaped after the fields the `shoal` command reads (`payload.rate_limits`).
    const CODEX_ROLLOUT: &str = include_str!("../tests/fixtures/codex_rollout.jsonl");

    /// 2026-12-01T00:00:00Z, before every reset in the fixtures
    const NOW_SECS: i64 = 1_796_083_200;

    fn names(quota: &SubscriptionQuota) -> Vec<(&str, f64)> {
        quota
            .tiers
            .iter()
            .map(|t| (t.name.as_str(), t.utilization))
            .collect()
    }

    fn session_limit(percent: f64) -> serde_json::Value {
        serde_json::json!({
            "kind": "session", "group": "session", "percent": percent,
            "resets_at": "2026-12-01T05:00:00.000000+00:00",
            "scope": null, "severity": "normal", "is_active": true
        })
    }

    #[test]
    fn claude_usage_stream_gives_the_week_and_each_models_week() {
        let quota = claude_quota_from_stream(CLAUDE_USAGE, Some("Claude Max".to_string()));
        assert!(quota.success);
        assert_eq!(quota.tool, "claude");
        assert!(matches!(quota.credential_status, CredentialStatus::Valid));
        assert_eq!(
            names(&quota),
            vec![(TIER_SEVEN_DAY, 41.0), (TIER_SEVEN_DAY_FABLE, 12.0)]
        );
        assert_eq!(
            quota.tiers[0].resets_at.as_deref(),
            Some("2026-12-04T09:00:00.000000+00:00")
        );
        assert_eq!(quota.credential_message.as_deref(), Some("Claude Max"));
        let extra = quota.extra_usage.unwrap();
        assert!(!extra.is_enabled);
        assert_eq!(extra.monthly_limit, None);
        assert!(quota.queried_at.is_some());
    }

    #[test]
    fn claude_session_row_is_the_five_hour_window_and_comes_first() {
        let mut report = claude_usage_report(CLAUDE_USAGE).unwrap();
        report["rate_limits"]["limits"]
            .as_array_mut()
            .unwrap()
            .push(session_limit(23.0));
        let quota = claude_report_quota(&report["rate_limits"], None);
        assert_eq!(
            names(&quota),
            vec![
                (TIER_FIVE_HOUR, 23.0),
                (TIER_SEVEN_DAY, 41.0),
                (TIER_SEVEN_DAY_FABLE, 12.0)
            ]
        );
        assert_eq!(quota.credential_message, None);
    }

    #[test]
    fn claude_report_skips_rows_it_does_not_know_and_keeps_the_first_of_each() {
        let quota = claude_report_quota(
            &serde_json::json!({ "limits": [
                session_limit(10.0),
                session_limit(90.0),
                { "kind": "spend", "group": "monthly", "percent": 50 },
                { "kind": "weekly_all", "group": "weekly", "percent": "41" },
                { "kind": "weekly_scoped", "group": "weekly", "percent": 7, "resets_at": null,
                  "scope": { "model": { "display_name": "Unknown" }, "surface": null } },
                { "kind": "weekly_scoped", "group": "weekly", "percent": 7, "resets_at": null,
                  "scope": { "model": { "display_name": "Opus" }, "surface": "claude_code" } },
                { "kind": "weekly_scoped", "group": "weekly", "percent": 0, "resets_at": null,
                  "is_active": false,
                  "scope": { "model": { "display_name": " sonnet " }, "surface": null } },
                null
            ]}),
            None,
        );
        assert_eq!(
            names(&quota),
            vec![(TIER_FIVE_HOUR, 10.0), (TIER_SEVEN_DAY_SONNET, 0.0)]
        );
        assert_eq!(quota.tiers[1].resets_at, None);
        assert!(quota.extra_usage.is_none());
    }

    #[test]
    fn claude_run_with_no_plan_limits_has_nothing_to_read() {
        for stdout in [
            "",
            "not json\n",
            r#"{"type":"result","subtype":"success","is_error":false}"#,
            r#"{"type":"assistant","usage_report":{"session":{},"rate_limits":null}}"#,
        ] {
            let quota = claude_quota_from_stream(stdout, None);
            assert!(!quota.success);
            assert!(matches!(
                quota.credential_status,
                CredentialStatus::NotFound
            ));
            assert_eq!(quota.queried_at, None);
        }
        // A plan with no window open is a reading with nothing in it, not a missing one
        let empty = claude_quota_from_stream(
            r#"{"type":"assistant","usage_report":{"rate_limits":{"limits":[]}}}"#,
            None,
        );
        assert!(empty.success);
        assert!(empty.tiers.is_empty());
    }

    #[test]
    fn claude_run_that_ended_in_an_error_is_a_failed_query() {
        let quota = claude_quota_from_stream(
            "{\"type\":\"system\",\"subtype\":\"init\"}\n{\"type\":\"result\",\"is_error\":true,\"result\":\"secret text\"}\n",
            None,
        );
        assert!(!quota.success);
        assert!(matches!(quota.credential_status, CredentialStatus::Valid));
        let error = quota.error.unwrap();
        assert!(error.contains("did not report usage"));
        assert!(!error.contains("secret text"));
    }

    #[test]
    fn claude_plan_name_is_read_from_the_account_and_nothing_else() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".claude.json");
        assert_eq!(claude_plan_name(&path), None);
        std::fs::write(
            &path,
            r#"{"oauthAccount":{"emailAddress":"person@example.com","planDisplayName":" Max "}}"#,
        )
        .unwrap();
        assert_eq!(claude_plan_name(&path).as_deref(), Some("Claude Max"));
        std::fs::write(&path, r#"{"oauthAccount":{"planDisplayName":""}}"#).unwrap();
        assert_eq!(claude_plan_name(&path), None);
        std::fs::write(&path, "not json").unwrap();
        assert_eq!(claude_plan_name(&path), None);
    }

    /// Claude Code's `.claude.json` with the usage it cached for itself; the ids stand for the ones a real file
    /// carries.
    fn claude_own_file(path: &Path, fetched_at: i64, utilization: serde_json::Value) {
        let file = serde_json::json!({
            "oauthAccount": { "accountUuid": "who-it-is", "emailAddress": "person@example.com",
                "planDisplayName": "Max" },
            "cachedUsageUtilization": { "fetchedAtMs": fetched_at, "accountUuid": "who-it-is",
                "utilization": utilization }
        });
        std::fs::write(path, file.to_string()).unwrap();
    }

    fn cache_seen_on_a_real_client() -> serde_json::Value {
        serde_json::json!({
            "five_hour": null,
            "seven_day": { "utilization": 41.0, "resets_at": "2026-12-04T09:00:00.000000+00:00" },
            "seven_day_opus": null,
            "seven_day_sonnet": null,
            "seven_day_oauth_apps": null,
            "extra_usage": { "is_enabled": false, "monthly_limit": null, "used_credits": null,
                "utilization": null, "currency": null },
            "limits": [
                { "kind": "weekly_all", "group": "weekly", "percent": 41, "severity": "normal",
                  "resets_at": "2026-12-04T09:00:00.000000+00:00", "scope": null, "is_active": false },
                { "kind": "weekly_scoped", "group": "weekly", "percent": 12, "severity": "normal",
                  "resets_at": "2026-12-04T09:00:00.000000+00:00",
                  "scope": { "model": { "display_name": "Fable" }, "surface": null }, "is_active": true }
            ]
        })
    }

    fn cached_reading(utilization: serde_json::Value) -> SubscriptionQuota {
        ClaudeOwn {
            account: None,
            cached: Some(ClaudeOwnUsage {
                fetched_at_ms: Some(serde_json::json!(7)),
                utilization: Some(utilization),
            }),
        }
        .cached_quota()
        .unwrap()
    }

    #[test]
    fn claude_own_cache_seen_on_a_real_client_gives_the_rows_of_the_usage_command() {
        let rows = |quota: &SubscriptionQuota| {
            quota
                .tiers
                .iter()
                .map(|t| (t.name.clone(), t.utilization, t.resets_at.clone()))
                .collect::<Vec<_>>()
        };
        let command = claude_quota_from_stream(CLAUDE_USAGE, None);
        let cached = cached_reading(cache_seen_on_a_real_client());
        assert!(cached.success);
        assert_eq!(rows(&cached), rows(&command));
        assert_eq!(
            serde_json::to_value(&cached.extra_usage).unwrap(),
            serde_json::to_value(&command.extra_usage).unwrap()
        );
        assert_eq!(cached.queried_at, Some(7));

        // With rows in the list, the top-level windows are not read, whatever they say
        let mut disagreeing = cache_seen_on_a_real_client();
        disagreeing["five_hour"] = serde_json::json!({ "utilization": 5.0, "resets_at": null });
        disagreeing["seven_day"]["utilization"] = serde_json::json!(99.0);
        assert_eq!(rows(&cached_reading(disagreeing.clone())), rows(&command));

        // With no rows, the top-level windows are the reading
        let mut without = disagreeing.clone();
        without.as_object_mut().unwrap().remove("limits");
        for limits in [serde_json::json!([]), serde_json::Value::Null] {
            let mut empty = disagreeing.clone();
            empty["limits"] = limits;
            for utilization in [empty, without.clone()] {
                assert_eq!(
                    names(&cached_reading(utilization)),
                    vec![(TIER_FIVE_HOUR, 5.0), (TIER_SEVEN_DAY, 99.0)]
                );
            }
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn claude_own_cache_is_the_reading_while_fresh_and_the_command_runs_once_it_is_stale() {
        use std::os::unix::fs::PermissionsExt;
        use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};

        let dir = tempfile::tempdir().unwrap();
        let claude = dir.path().join("claude");
        let fixture = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/claude_usage.jsonl"
        );
        std::fs::write(&claude, format!("#!/bin/sh\ncat '{fixture}'\n")).unwrap();
        std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o755)).unwrap();
        let claude_json = dir.path().join(".claude.json");
        let started = AtomicUsize::new(0);
        let read = || async {
            started.fetch_add(1, SeqCst);
            let path = format!("{}:/usr/bin:/bin", dir.path().display());
            claude_usage_with(
                client_command(Path::new("claude"), vec![("PATH".to_string(), path)]),
                &claude_json,
            )
            .await
        };
        let refresh = Ask {
            refresh: true,
            ..Ask::default()
        };

        // Four minutes old: it is the reading, as of when Claude Code fetched it
        let fetched_at = now_millis() - 4 * 60_000;
        claude_own_file(&claude_json, fetched_at, cache_seen_on_a_real_client());
        let cache = UsageCache::new();
        let (quota, taken) = read_claude(
            &cache,
            &AppType::Claude,
            Ask::default(),
            claude_json.clone(),
            read,
        )
        .await;
        let quota = quota.unwrap();
        assert!(taken);
        assert!(quota.success);
        assert_eq!(
            names(&quota),
            vec![(TIER_SEVEN_DAY, 41.0), (TIER_SEVEN_DAY_FABLE, 12.0)]
        );
        assert_eq!(quota.queried_at, Some(fetched_at));
        assert_eq!(quota.source, Some(Source::Client));
        assert_eq!(quota.credential_message.as_deref(), Some("Claude Max"));
        assert!(!quota.extra_usage.as_ref().unwrap().is_enabled);
        assert!(!serde_json::to_string(&quota).unwrap().contains("who-it-is"));

        // For a person's refresh it is the reading only while it is under a minute old
        let fetched_at = now_millis() - 30_000;
        claude_own_file(&claude_json, fetched_at, cache_seen_on_a_real_client());
        let (quota, _) =
            read_claude(&cache, &AppType::Claude, refresh, claude_json.clone(), read).await;
        assert_eq!(quota.unwrap().queried_at, Some(fetched_at));

        // Fresh, with every window null: nothing to read, not windows at zero
        let nulls =
            serde_json::json!({ "five_hour": null, "seven_day": null, "extra_usage": null });
        claude_own_file(&claude_json, now_millis() - 60_000, nulls);
        let (quota, _) = read_claude(
            &cache,
            &AppType::Claude,
            Ask::default(),
            claude_json.clone(),
            read,
        )
        .await;
        let quota = quota.unwrap();
        assert!(!quota.success);
        assert!(quota.tiers.is_empty());
        assert!(matches!(
            quota.credential_status,
            CredentialStatus::NotFound
        ));
        assert_eq!(started.load(SeqCst), 0);
        assert!(cache
            .reading_gate(&AppType::Claude)
            .try_lock()
            .unwrap()
            .is_none());

        // A minute old is too old for a refresh: the command is run, and its report is the reading
        let fetched_at = now_millis() - 60_000;
        claude_own_file(&claude_json, fetched_at, cache_seen_on_a_real_client());
        let (quota, taken) =
            read_claude(&cache, &AppType::Claude, refresh, claude_json.clone(), read).await;
        let quota = quota.unwrap();
        assert!(taken);
        assert_eq!(started.load(SeqCst), 1);
        assert!(quota.queried_at > Some(fetched_at));
        assert_eq!(
            names(&quota),
            vec![(TIER_SEVEN_DAY, 41.0), (TIER_SEVEN_DAY_FABLE, 12.0)]
        );

        // When the command fails, a cache that a plain reading would take still stands, and an older one does not
        let failing = || async { Err::<SubscriptionQuota, String>("timed out".to_string()) };
        let cache = UsageCache::new();
        let fetched_at = now_millis() - 2 * 60_000;
        claude_own_file(&claude_json, fetched_at, cache_seen_on_a_real_client());
        let (quota, _) = read_claude(
            &cache,
            &AppType::Claude,
            refresh,
            claude_json.clone(),
            failing,
        )
        .await;
        assert_eq!(quota.unwrap().queried_at, Some(fetched_at));
        claude_own_file(
            &claude_json,
            now_millis() - 6 * 60_000,
            cache_seen_on_a_real_client(),
        );
        let (quota, _) = read_claude(
            &cache,
            &AppType::Claude,
            refresh,
            claude_json.clone(),
            failing,
        )
        .await;
        assert_eq!(quota.unwrap_err(), "timed out");

        // Six minutes old: the command is run whoever asks
        let cache = UsageCache::new();
        claude_own_file(
            &claude_json,
            now_millis() - 6 * 60_000,
            cache_seen_on_a_real_client(),
        );
        let (quota, taken) = read_claude(
            &cache,
            &AppType::Claude,
            Ask::default(),
            claude_json.clone(),
            read,
        )
        .await;
        let quota = quota.unwrap();
        assert!(taken);
        assert_eq!(started.load(SeqCst), 2);
        assert_eq!(
            names(&quota),
            vec![(TIER_SEVEN_DAY, 41.0), (TIER_SEVEN_DAY_FABLE, 12.0)]
        );

        // The command last ran twenty minutes ago and is not due; Claude Code ran since and cached a figure ten
        // minutes ago: that one is the newer reading, and nothing is started
        let cache = UsageCache::new();
        let mut earlier = quota.clone();
        earlier.queried_at = Some(now_millis() - 20 * 60_000);
        *cache.reading_gate(&AppType::Claude).lock().await =
            Some((now_millis() - 20 * 60_000, Ok(earlier)));
        let fetched_at = now_millis() - 10 * 60_000;
        let mut later = cache_seen_on_a_real_client();
        later["limits"][0]["percent"] = serde_json::json!(45);
        claude_own_file(&claude_json, fetched_at, later);
        let (quota, _) = read_claude(
            &cache,
            &AppType::Claude,
            Ask::default(),
            claude_json.clone(),
            read,
        )
        .await;
        let quota = quota.unwrap();
        assert_eq!(started.load(SeqCst), 2);
        assert_eq!(quota.queried_at, Some(fetched_at));
        assert_eq!(
            names(&quota),
            vec![(TIER_SEVEN_DAY, 45.0), (TIER_SEVEN_DAY_FABLE, 12.0)]
        );
    }

    #[tokio::test]
    #[serial_test::serial]
    async fn claude_own_fresh_cache_is_read_with_no_claude_to_start() {
        let home = tempfile::tempdir().unwrap();
        let saved = std::env::var_os("SHOAL_WORKBENCH_TEST_HOME");
        std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", home.path());
        let fetched_at = now_millis() - 2 * 60_000;
        claude_own_file(
            &shoal_base::config::get_claude_mcp_path(),
            fetched_at,
            cache_seen_on_a_real_client(),
        );

        // No test has a claude on its PATH: a reading can only have come from the file
        let cache = UsageCache::new();
        let (emit, seen) = collecting_emit();
        let quota = get_subscription_quota(&cache, &emit, "claude", Ask::default()).await;
        match saved {
            Some(value) => std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", value),
            None => std::env::remove_var("SHOAL_WORKBENCH_TEST_HOME"),
        }

        let quota = quota.unwrap();
        assert_eq!(
            names(&quota),
            vec![(TIER_SEVEN_DAY, 41.0), (TIER_SEVEN_DAY_FABLE, 12.0)]
        );
        assert_eq!(quota.queried_at, Some(fetched_at));
        assert_eq!(
            cache.with_subscription(&AppType::Claude, |q| q.queried_at),
            Some(Some(fetched_at))
        );
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].1["appType"], "claude");
        assert_eq!(seen[0].1["data"]["source"], "client");
        assert_eq!(seen[0].1["data"]["queriedAt"], fetched_at);
        assert!(!seen[0].1.to_string().contains("who-it-is"));
    }

    #[test]
    fn a_clients_command_starts_without_claude_codes_own_marks() {
        let env = client_env([
            ("PATH".to_string(), "/bin".to_string()),
            ("CLAUDECODE".to_string(), "1".to_string()),
            ("CLAUDE_CODE_ENTRYPOINT".to_string(), "cli".to_string()),
            ("CLAUDE_CONFIG_DIR".to_string(), "/x".to_string()),
        ]);
        assert_eq!(
            env,
            vec![
                ("PATH".to_string(), "/bin".to_string()),
                ("CLAUDE_CONFIG_DIR".to_string(), "/x".to_string())
            ]
        );

        let command = client_command(
            Path::new("claude"),
            vec![("CLAUDECODE".to_string(), "1".to_string())],
        );
        let command = command.as_std();
        assert_eq!(
            command.get_current_dir(),
            Some(std::env::temp_dir().as_path())
        );
        assert!(command.get_envs().all(|(key, _)| key != "CLAUDECODE"));
        assert!(command
            .get_envs()
            .any(|(key, value)| key == "SHOAL_INNER" && value == Some("1".as_ref())));
    }

    #[test]
    fn a_broken_client_launch_is_distinct_from_a_missing_client() {
        use std::io::{Error, ErrorKind};
        let absent = client_start_error("claude", Error::from(ErrorKind::NotFound)).unwrap();
        assert!(matches!(
            absent.credential_status,
            CredentialStatus::NotFound
        ));
        let denied =
            client_start_error("claude", Error::from(ErrorKind::PermissionDenied)).unwrap_err();
        assert!(denied.contains("Could not start claude"));
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn a_resolved_client_outside_path_can_be_run_for_usage() {
        let dir = tempfile::tempdir().unwrap();
        let program = dir.path().join("claude.cmd");
        std::fs::write(&program, "@echo off\r\necho %SHOAL_INNER%\r\n").unwrap();
        let output = client_command(&program, vec![("PATH".to_string(), String::new())])
            .output()
            .await
            .unwrap();
        assert!(output.status.success());
        assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "1");
    }

    /// A stand-in `claude` on a PATH of its own: it notes how it was started and prints the fixture.
    #[cfg(unix)]
    #[tokio::test]
    async fn claude_is_asked_with_its_usage_command_outside_any_project() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("bin");
        std::fs::create_dir(&bin).unwrap();
        let noted = dir.path().join("noted");
        let fixture = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/claude_usage.jsonl"
        );
        let script = format!(
            "#!/bin/sh\n{{ echo \"args=$*\"; echo \"inner=$SHOAL_INNER\"; echo \"nested=${{CLAUDECODE:-none}}\"; echo \"cwd=$(pwd -P)\"; }} > '{}'\ncat '{fixture}'\n",
            noted.display()
        );
        let claude = bin.join("claude");
        std::fs::write(&claude, script).unwrap();
        std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o755)).unwrap();
        let claude_json = dir.path().join(".claude.json");
        std::fs::write(
            &claude_json,
            r#"{"oauthAccount":{"planDisplayName":"Max"}}"#,
        )
        .unwrap();

        let env = vec![
            (
                "PATH".to_string(),
                format!("{}:/usr/bin:/bin", bin.display()),
            ),
            ("CLAUDECODE".to_string(), "1".to_string()),
        ];
        let quota = claude_usage_with(client_command(Path::new("claude"), env), &claude_json)
            .await
            .unwrap();
        assert!(quota.success);
        assert_eq!(
            names(&quota),
            vec![(TIER_SEVEN_DAY, 41.0), (TIER_SEVEN_DAY_FABLE, 12.0)]
        );
        assert_eq!(quota.credential_message.as_deref(), Some("Claude Max"));

        let noted = std::fs::read_to_string(&noted).unwrap();
        let temp = std::env::temp_dir().canonicalize().unwrap();
        assert_eq!(
            noted,
            format!(
                "args=-p /usage --safe-mode --no-session-persistence --output-format stream-json --verbose\ninner=1\nnested=none\ncwd={}\n",
                temp.display()
            )
        );

        // With no claude to start there is nothing to read
        let nowhere = vec![("PATH".to_string(), dir.path().display().to_string())];
        let quota = claude_usage_with(client_command(Path::new("claude"), nowhere), &claude_json)
            .await
            .unwrap();
        assert!(matches!(
            quota.credential_status,
            CredentialStatus::NotFound
        ));
    }

    fn rollout_at(dir: &Path, day: &str, name: &str, text: &str) -> PathBuf {
        let folder = dir.join("sessions").join("2026").join("11").join(day);
        std::fs::create_dir_all(&folder).unwrap();
        let path = folder.join(name);
        std::fs::write(&path, text).unwrap();
        path
    }

    #[test]
    fn codex_rollout_gives_both_windows_the_plan_and_when_it_was_written() {
        let dir = tempfile::tempdir().unwrap();
        rollout_at(dir.path(), "29", "rollout-a.jsonl", CODEX_ROLLOUT);
        let (quota, whole) = read_codex_record(dir.path(), NOW_SECS).unwrap();
        assert!(whole);
        assert!(quota.success);
        assert_eq!(quota.tool, "codex");
        assert_eq!(
            names(&quota),
            vec![(TIER_FIVE_HOUR, 12.5), (TIER_SEVEN_DAY, 34.0)]
        );
        assert_eq!(
            quota.tiers[0].resets_at.as_deref(),
            Some("2026-12-01T03:00:00+00:00")
        );
        assert_eq!(quota.credential_message.as_deref(), Some("ChatGPT Plus"));
        // The last row with limits in the file is the one read, and its own time is the reading's
        assert_eq!(
            quota.queried_at,
            Some(
                chrono::DateTime::parse_from_rfc3339("2026-11-30T22:10:00.000Z")
                    .unwrap()
                    .timestamp_millis()
            )
        );
        assert_eq!(quota.credits_balance, Some(62500.0));
        assert!(quota.reset_credits.is_none());
    }

    #[test]
    fn codex_window_that_has_reset_since_is_left_out() {
        let limits = serde_json::json!({
            "primary": { "used_percent": 80.0, "window_minutes": 300, "resets_at": NOW_SECS - 1 },
            "secondary": { "used_percent": 0.0, "window_minutes": 43200, "resets_at": NOW_SECS + 60 },
            "plan_type": "free"
        });
        let quota = codex_recorded_quota(&limits, 7, NOW_SECS).unwrap();
        assert_eq!(names(&quota), vec![(TIER_THIRTY_DAY, 0.0)]);
        // Nothing used: the server's placeholder reset is not shown
        assert_eq!(quota.tiers[0].resets_at, None);
        assert_eq!(quota.credential_message.as_deref(), Some("ChatGPT Free"));
        assert_eq!(quota.queried_at, Some(7));
        assert_eq!(quota.credits_balance, None);

        // Every window past, an old shape with no reset time, or no window at all: nothing to read
        for limits in [
            serde_json::json!({ "primary": { "used_percent": 80.0, "window_minutes": 300, "resets_at": NOW_SECS } }),
            serde_json::json!({ "primary": { "used_percent": 80.0, "window_minutes": 300, "resets_in_seconds": 60 } }),
            serde_json::json!({ "primary": null, "secondary": null }),
        ] {
            assert!(codex_recorded_quota(&limits, 7, NOW_SECS).is_none());
        }
    }

    #[test]
    fn codex_reads_the_newest_rollout_that_has_limits() {
        let dir = tempfile::tempdir().unwrap();
        assert!(read_codex_record(dir.path(), NOW_SECS).is_none());

        let row = |used: f64| {
            format!(
                "{{\"timestamp\":\"2026-11-30T20:00:00.000Z\",\"type\":\"event_msg\",\"payload\":{{\"type\":\"token_count\",\"rate_limits\":{{\"primary\":{{\"used_percent\":{used},\"window_minutes\":300,\"resets_at\":{}}}}}}}}}\n",
                NOW_SECS + 3600
            )
        };
        let old = rollout_at(dir.path(), "28", "rollout-old.jsonl", &row(11.0));
        let new = rollout_at(dir.path(), "29", "rollout-new.jsonl", &row(22.0));
        // A newer file that only mentions the words, and one signed in with a key (no limits), are passed over
        let talk = rollout_at(
            dir.path(),
            "29",
            "rollout-talk.jsonl",
            "{\"type\":\"response_item\",\"payload\":{\"text\":\"the \\\"rate_limits\\\" field\"}}\n{\"type\":\"event_msg\",\"payload\":{\"type\":\"token_count\",\"rate_limits\":null}}\n",
        );
        rollout_at(dir.path(), "29", "notes.jsonl", &row(99.0));
        let at = |secs: u64| SystemTime::UNIX_EPOCH + Duration::from_secs(secs);
        for (path, secs) in [(&old, 1_000), (&new, 2_000), (&talk, 3_000)] {
            std::fs::File::options()
                .write(true)
                .open(path)
                .unwrap()
                .set_modified(at(secs))
                .unwrap();
        }
        let (quota, whole) = read_codex_record(dir.path(), NOW_SECS).unwrap();
        assert!(whole);
        assert_eq!(names(&quota), vec![(TIER_FIVE_HOUR, 22.0)]);
    }

    #[test]
    fn codex_limits_are_found_at_the_end_of_a_long_rollout_and_before_a_long_tail() {
        let dir = tempfile::tempdir().unwrap();
        let limits = format!(
            "{{\"timestamp\":\"2026-11-30T20:00:00.000Z\",\"payload\":{{\"rate_limits\":{{\"primary\":{{\"used_percent\":5.0,\"window_minutes\":300,\"resets_at\":{}}}}}}}}}\n",
            NOW_SECS + 60
        );
        let filler = format!("{{\"payload\":{{\"text\":\"{}\"}}}}\n", "x".repeat(1024));
        let long = filler.repeat(ROLLOUT_TAIL as usize / 1024 + 8);

        let at_end = rollout_at(
            dir.path(),
            "29",
            "rollout-end.jsonl",
            &format!("{long}{limits}"),
        );
        assert!(rollout_rate_limits(&at_end).is_some());

        let before_tail = rollout_at(
            dir.path(),
            "29",
            "rollout-start.jsonl",
            &format!("{limits}{long}"),
        );
        let (found, read_at) = rollout_rate_limits(&before_tail).unwrap();
        assert_eq!(found["primary"]["used_percent"], 5.0);
        assert_eq!(
            read_at,
            chrono::DateTime::parse_from_rfc3339("2026-11-30T20:00:00.000Z")
                .unwrap()
                .timestamp_millis()
        );
    }

    #[test]
    fn window_seconds_map_to_expected_tier_names() {
        // The official windows
        assert_eq!(window_seconds_to_tier_name(18000), TIER_FIVE_HOUR);
        assert_eq!(window_seconds_to_tier_name(604800), TIER_SEVEN_DAY);
        // The second window of Codex's free plan is 30 days (30 * 24 * 3600 = 2_592_000 seconds). The page's
        // TIER_I18N_KEYS and the tray's monthly group both need to know "30_day", see #3651.
        assert_eq!(window_seconds_to_tier_name(2_592_000), TIER_THIRTY_DAY);
        // Any other window is named by its hours or days
        assert_eq!(window_seconds_to_tier_name(3600), "1_hour");
        assert_eq!(window_seconds_to_tier_name(86400), "1_day");
    }

    #[test]
    fn a_reading_keeps_the_shape_the_page_reads_and_says_how_it_was_taken() {
        let mut quota = claude_quota_from_stream(CLAUDE_USAGE, Some("Claude Max".to_string()));
        quota.queried_at = Some(1);
        quota.source = Some(Source::Client);
        assert_eq!(
            serde_json::to_value(&quota).unwrap(),
            serde_json::json!({
                "tool": "claude",
                "credentialStatus": "valid",
                "credentialMessage": "Claude Max",
                "success": true,
                "tiers": [
                    { "name": "seven_day", "utilization": 41.0,
                      "resetsAt": "2026-12-04T09:00:00.000000+00:00" },
                    { "name": "seven_day_fable", "utilization": 12.0,
                      "resetsAt": "2026-12-04T09:00:00.000000+00:00" }
                ],
                "extraUsage": { "isEnabled": false, "monthlyLimit": null, "usedCredits": null,
                    "utilization": null, "currency": null },
                "source": "client",
                "error": null,
                "queriedAt": 1
            })
        );
        let dir = tempfile::tempdir().unwrap();
        rollout_at(dir.path(), "29", "rollout-a.jsonl", CODEX_ROLLOUT);
        let (codex, _) = read_codex_record(dir.path(), NOW_SECS).unwrap();
        assert_eq!(
            serde_json::to_value(stamped(codex, Source::Client)).unwrap(),
            serde_json::json!({
                "tool": "codex",
                "credentialStatus": "valid",
                "credentialMessage": "ChatGPT Plus",
                "success": true,
                "tiers": [
                    { "name": "five_hour", "utilization": 12.5,
                      "resetsAt": "2026-12-01T03:00:00+00:00" },
                    { "name": "seven_day", "utilization": 34.0,
                      "resetsAt": "2026-12-05T09:00:00+00:00" }
                ],
                "extraUsage": null,
                "creditsBalance": 62500.0,
                "source": "client",
                "error": null,
                "queriedAt": 1_796_076_600_000_i64
            })
        );
        // Nothing to read is the state the page shows nothing for, with no way named
        assert_eq!(
            serde_json::to_value(SubscriptionQuota::not_found("gemini")).unwrap(),
            serde_json::json!({
                "tool": "gemini",
                "credentialStatus": "not_found",
                "credentialMessage": null,
                "success": false,
                "tiers": [],
                "extraUsage": null,
                "error": null,
                "queriedAt": null
            })
        );
        assert_eq!(
            serde_json::to_value(Source::Credential).unwrap(),
            "credential"
        );
    }

    const MIN: i64 = 60_000;

    #[test]
    fn a_first_reading_and_a_persons_refresh_are_always_due() {
        assert!(reading_due(0, None, None, &[], false));
        assert!(reading_due(10 * MIN, Some(10 * MIN), None, &[], true));
        // A clock set back does not hold the next reading off
        assert!(reading_due(10 * MIN, Some(20 * MIN), None, &[], false));
    }

    #[test]
    fn an_idle_client_is_read_every_half_hour() {
        let last = Some(100 * MIN);
        assert!(!reading_due(100 * MIN + 5 * MIN, last, None, &[], false));
        assert!(!reading_due(
            100 * MIN + 30 * MIN - 1,
            last,
            None,
            &[],
            false
        ));
        assert!(reading_due(100 * MIN + 30 * MIN, last, None, &[], false));
        // A session that ended more than a quarter of an hour ago, and a reset hours away, change nothing
        let stale_session = Some(100 * MIN - 11 * MIN);
        let far_reset = [100 * MIN + 300 * MIN];
        assert!(!reading_due(
            100 * MIN + 5 * MIN,
            last,
            stale_session,
            &far_reset,
            false
        ));
    }

    #[test]
    fn a_client_in_use_is_read_every_five_minutes() {
        let last = Some(100 * MIN);
        let now = 100 * MIN + 5 * MIN;
        assert!(reading_due(now, last, Some(now - 15 * MIN), &[], false));
        assert!(!reading_due(
            now,
            last,
            Some(now - 15 * MIN - 1),
            &[],
            false
        ));
        assert!(!reading_due(now - 1, last, Some(now - MIN), &[], false));
    }

    #[test]
    fn a_window_about_to_reset_or_just_reset_is_read_every_five_minutes() {
        let last = Some(100 * MIN);
        let now = 100 * MIN + 5 * MIN;
        assert!(reading_due(now, last, None, &[now + 15 * MIN], false));
        assert!(!reading_due(now, last, None, &[now + 15 * MIN + 1], false));
        assert!(reading_due(
            now,
            last,
            None,
            &[now + 600 * MIN, now - 15 * MIN],
            false
        ));
        assert!(!reading_due(now, last, None, &[now - 15 * MIN - 1], false));
    }

    /// What was emitted, by event name, in order.
    type Emitted = Arc<Mutex<Vec<(String, serde_json::Value)>>>;

    fn collecting_emit() -> (shoal_base::Emit, Emitted) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let sink = seen.clone();
        let emit: shoal_base::Emit = Arc::new(move |name: &str, payload: serde_json::Value| {
            sink.lock().unwrap().push((name.to_string(), payload));
        });
        (emit, seen)
    }

    fn reading(used: f64) -> Result<SubscriptionQuota, String> {
        let mut quota = SubscriptionQuota::not_found("claude");
        quota.success = true;
        quota.credential_status = CredentialStatus::Valid;
        quota.queried_at = Some(now_millis());
        quota.tiers = vec![QuotaTier {
            name: TIER_SEVEN_DAY.to_string(),
            utilization: used,
            resets_at: None,
            used_value_usd: None,
            max_value_usd: None,
        }];
        Ok(quota)
    }

    #[tokio::test]
    async fn between_readings_the_last_one_is_returned_and_a_refresh_reads_again() {
        let cache = UsageCache::new();
        let runs = std::sync::atomic::AtomicUsize::new(0);
        let read = || async {
            let n = runs.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            reading(n as f64)
        };
        let ask = Ask::default();

        let (first, taken) = read_on_cadence(&cache, &AppType::Claude, ask, read).await;
        assert!(taken);
        let first = first.unwrap();
        assert_eq!(first.tiers[0].utilization, 0.0);
        assert_eq!(first.source, Some(Source::Client));

        let (again, taken) = read_on_cadence(&cache, &AppType::Claude, ask, read).await;
        assert!(!taken);
        assert_eq!(again.unwrap().tiers[0].utilization, 0.0);
        assert_eq!(runs.load(std::sync::atomic::Ordering::SeqCst), 1);

        // Each client has its own cadence
        let (other, taken) = read_on_cadence(&cache, &AppType::Agy, ask, read).await;
        assert!(taken);
        assert_eq!(other.unwrap().tiers[0].utilization, 1.0);

        tokio::time::sleep(Duration::from_millis(5)).await;
        let refresh = Ask {
            refresh: true,
            ..ask
        };
        let (fresh, taken) = read_on_cadence(&cache, &AppType::Claude, refresh, read).await;
        assert!(taken);
        assert_eq!(fresh.unwrap().tiers[0].utilization, 2.0);
    }

    #[tokio::test]
    async fn a_failure_that_may_pass_is_also_held_until_the_next_reading_is_due() {
        let cache = UsageCache::new();
        let runs = std::sync::atomic::AtomicUsize::new(0);
        let read = || async {
            runs.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Err::<SubscriptionQuota, _>("timed out".to_string())
        };
        for _ in 0..3 {
            let (outcome, _) =
                read_on_cadence(&cache, &AppType::Claude, Ask::default(), read).await;
            assert_eq!(outcome.unwrap_err(), "timed out");
        }
        assert_eq!(runs.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn two_callers_at_once_share_one_reading() {
        let cache = Arc::new(UsageCache::new());
        let running = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let most = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let runs = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let mut callers = Vec::new();
        for refresh in [false, true, false, true] {
            let (cache, running, most, runs) =
                (cache.clone(), running.clone(), most.clone(), runs.clone());
            callers.push(tokio::spawn(async move {
                use std::sync::atomic::Ordering::SeqCst;
                let ask = Ask {
                    refresh,
                    ..Ask::default()
                };
                let read = || async {
                    most.fetch_max(running.fetch_add(1, SeqCst) + 1, SeqCst);
                    tokio::time::sleep(Duration::from_millis(30)).await;
                    running.fetch_sub(1, SeqCst);
                    reading(runs.fetch_add(1, SeqCst) as f64)
                };
                read_on_cadence(&cache, &AppType::Claude, ask, read)
                    .await
                    .0
                    .unwrap()
                    .tiers[0]
                    .utilization
            }));
        }
        let mut seen = Vec::new();
        for caller in callers {
            seen.push(caller.await.unwrap());
        }
        use std::sync::atomic::Ordering::SeqCst;
        assert_eq!(most.load(SeqCst), 1);
        // The callers that waited, a refresh among them, took the reading that was in flight
        assert_eq!(runs.load(SeqCst), 1);
        assert_eq!(seen, vec![0.0; 4]);
    }

    /// A rollout row written `age_ms` ago, whose 5-hour window resets `primary_in` seconds from now.
    fn codex_row(age_ms: i64, primary_in: i64) -> String {
        let now = now_millis();
        let written = chrono::DateTime::from_timestamp_millis(now - age_ms)
            .unwrap()
            .to_rfc3339();
        format!(
            "{{\"timestamp\":\"{written}\",\"payload\":{{\"rate_limits\":{{\"primary\":{{\"used_percent\":9.0,\"window_minutes\":300,\"resets_at\":{}}},\"secondary\":{{\"used_percent\":30.0,\"window_minutes\":10080,\"resets_at\":{}}}}}}}}}\n",
            now / 1000 + primary_in,
            now / 1000 + 86_400
        )
    }

    #[tokio::test]
    #[serial_test::serial]
    async fn codex_server_is_asked_only_when_its_record_is_stale() {
        let home = tempfile::tempdir().unwrap();
        let saved = std::env::var_os("SHOAL_WORKBENCH_TEST_HOME");
        std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", home.path());
        let codex = home.path().join(".codex");
        let asked = |cache: &UsageCache| {
            cache
                .reading_gate(&AppType::Codex)
                .try_lock()
                .unwrap()
                .is_some()
        };

        // Nothing recorded: the server is asked (none answers in a test), and there is nothing to read
        let cache = UsageCache::new();
        let (nothing, _) = read_codex(&cache, &AppType::Codex, Ask::default()).await;
        let nothing = nothing.unwrap();
        assert!(asked(&cache));

        // A record a minute old with both windows open is the reading, and no client is started
        rollout_at(&codex, "29", "rollout-a.jsonl", &codex_row(60_000, 3600));
        let cache = UsageCache::new();
        let (fresh, taken) = read_codex(&cache, &AppType::Codex, Ask::default()).await;
        let fresh = fresh.unwrap();
        let was_asked_for_fresh = asked(&cache);

        // A person's refresh asks the server whatever the record's age
        let refresh = Ask {
            refresh: true,
            ..Ask::default()
        };
        read_codex(&cache, &AppType::Codex, refresh)
            .await
            .0
            .unwrap();
        let was_asked_on_refresh = asked(&cache);

        // A record older than the cadence allows, and one whose 5-hour window has reset since: the server is
        // asked, and with no answer the record still stands with the windows that are open
        let mut stale = Vec::new();
        for row in [codex_row(31 * 60_000, 3600), codex_row(60_000, -10)] {
            rollout_at(&codex, "29", "rollout-a.jsonl", &row);
            let cache = UsageCache::new();
            let (quota, _) = read_codex(&cache, &AppType::Codex, Ask::default()).await;
            stale.push((quota.unwrap(), asked(&cache)));
        }
        match saved {
            Some(value) => std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", value),
            None => std::env::remove_var("SHOAL_WORKBENCH_TEST_HOME"),
        }

        assert!(matches!(
            nothing.credential_status,
            CredentialStatus::NotFound
        ));
        assert!(taken);
        assert_eq!(fresh.source, Some(Source::Client));
        assert_eq!(
            names(&fresh),
            vec![(TIER_FIVE_HOUR, 9.0), (TIER_SEVEN_DAY, 30.0)]
        );
        assert!(!was_asked_for_fresh);
        assert!(was_asked_on_refresh);
        assert!(stale[0].1 && stale[1].1);
        assert_eq!(stale[0].0.tiers.len(), 2);
        assert_eq!(names(&stale[1].0), vec![(TIER_SEVEN_DAY, 30.0)]);
    }

    #[tokio::test]
    async fn default_read_falls_back_and_publishes_the_source_that_returned_windows() {
        for app in [AppType::Claude, AppType::Gemini] {
            let cache = UsageCache::new();
            let (emit, events) = collecting_emit();
            let mut ways = Vec::new();
            let quota = read_subscription_with(&cache, &emit, app.clone(), None, |way| {
                ways.push(way);
                let reading = match way {
                    Source::Client if app == AppType::Gemini => {
                        (Ok(SubscriptionQuota::not_found(app.as_str())), false)
                    }
                    Source::Client => (
                        Ok(stamped(SubscriptionQuota::not_found(app.as_str()), way)),
                        true,
                    ),
                    Source::Credential => {
                        let mut quota = claude_quota_from_stream(CLAUDE_USAGE, None);
                        quota.tool = app.as_str().into();
                        (Ok(stamped(quota, way)), true)
                    }
                };
                std::future::ready(reading)
            })
            .await
            .unwrap();

            assert_eq!(ways, [Source::Client, Source::Credential]);
            assert!(has_windows(&quota));
            assert_eq!(quota.source, Some(Source::Credential));
            assert_eq!(
                cache.with_subscription(&app, |quota| quota.source),
                Some(Some(Source::Credential))
            );
            let events = events.lock().unwrap();
            assert_eq!(events.len(), 1);
            assert_eq!(events[0].1["data"]["source"], "credential");
        }
    }

    #[tokio::test]
    async fn explicit_sources_and_transient_client_failures_never_fall_back() {
        let cache = UsageCache::new();
        let (emit, _) = collecting_emit();
        for explicit in [Source::Client, Source::Credential] {
            let quota =
                read_subscription_with(&cache, &emit, AppType::Claude, Some(explicit), |way| {
                    assert_eq!(way, explicit);
                    std::future::ready((
                        Ok(stamped(SubscriptionQuota::not_found("claude"), way)),
                        true,
                    ))
                })
                .await
                .unwrap();
            assert_eq!(quota.source, Some(explicit));
        }

        let failure = read_subscription_with(&cache, &emit, AppType::Claude, None, |way| {
            assert_eq!(way, Source::Client);
            std::future::ready((Err("client timed out".into()), true))
        })
        .await
        .unwrap_err();
        assert_eq!(failure, "client timed out");
    }

    #[tokio::test]
    async fn cached_client_read_becomes_visible_after_switching_from_the_fallback() {
        let cache = UsageCache::new();
        let (emit, events) = collecting_emit();
        let app = AppType::Claude;
        cache.put_subscription(
            app.clone(),
            stamped(
                claude_quota_from_stream(CLAUDE_USAGE, None),
                Source::Credential,
            ),
        );
        let quota =
            read_subscription_with(&cache, &emit, app.clone(), Some(Source::Client), |way| {
                assert_eq!(way, Source::Client);
                std::future::ready((
                    Ok(stamped(claude_quota_from_stream(CLAUDE_USAGE, None), way)),
                    false,
                ))
            })
            .await
            .unwrap();

        assert_eq!(quota.source, Some(Source::Client));
        assert_eq!(
            cache.with_subscription(&app, |quota| quota.source),
            Some(Some(Source::Client))
        );
        assert_eq!(events.lock().unwrap()[0].1["data"]["source"], "client");
    }

    #[tokio::test]
    async fn two_readings_without_windows_return_the_more_informative_result() {
        let cache = UsageCache::new();
        let (emit, _) = collecting_emit();
        for status in [CredentialStatus::Expired, CredentialStatus::NotFound] {
            let expect_credential = matches!(status, CredentialStatus::Expired);
            let quota = read_subscription_with(&cache, &emit, AppType::Claude, None, |way| {
                let quota = match way {
                    Source::Client => SubscriptionQuota::error(
                        "claude",
                        CredentialStatus::Valid,
                        "no report from CLI".into(),
                    ),
                    Source::Credential if expect_credential => SubscriptionQuota::error(
                        "claude",
                        status.clone(),
                        "sign-in has expired".into(),
                    ),
                    Source::Credential => SubscriptionQuota::not_found("claude"),
                };
                std::future::ready((Ok(stamped(quota, way)), true))
            })
            .await
            .unwrap();
            assert_eq!(
                quota.source,
                Some(if expect_credential {
                    Source::Credential
                } else {
                    Source::Client
                })
            );
            assert_eq!(
                quota.error.as_deref(),
                Some(if expect_credential {
                    "sign-in has expired"
                } else {
                    "no report from CLI"
                })
            );
        }
    }

    #[tokio::test]
    #[serial_test::serial]
    async fn a_client_that_is_not_installed_has_nothing_to_read() {
        // An empty home: Claude Code has cached nothing there
        let home = tempfile::tempdir().unwrap();
        let saved = std::env::var_os("SHOAL_WORKBENCH_TEST_HOME");
        std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", home.path());
        let cache = UsageCache::new();
        let (emit, _) = collecting_emit();
        let mut read = Vec::new();
        let client = Ask {
            way: Some(Source::Client),
            ..Ask::default()
        };
        for tool in ["claude", "agy", "copilot", "grokbuild"] {
            read.push(get_subscription_quota(&cache, &emit, tool, client).await);
        }
        // Antigravity and Copilot have no reading by sign-in: chosen, it is nothing rather than another way
        let credential = Ask {
            way: Some(Source::Credential),
            ..Ask::default()
        };
        let mut by_sign_in = Vec::new();
        for tool in ["agy", "copilot"] {
            by_sign_in.push(get_subscription_quota(&cache, &emit, tool, credential).await);
        }
        match saved {
            Some(value) => std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", value),
            None => std::env::remove_var("SHOAL_WORKBENCH_TEST_HOME"),
        }

        for quota in read {
            let quota = quota.unwrap();
            assert!(!quota.success, "{}", quota.tool);
            assert!(
                matches!(quota.credential_status, CredentialStatus::NotFound),
                "{}",
                quota.tool
            );
            assert_eq!(quota.error, None, "{}", quota.tool);
        }
        for quota in by_sign_in {
            let quota = quota.unwrap();
            assert_eq!(quota.source, None);
            assert!(matches!(
                quota.credential_status,
                CredentialStatus::NotFound
            ));
        }
    }

    #[tokio::test]
    #[serial_test::serial]
    async fn codex_reading_is_cached_and_told_to_the_page() {
        let home = tempfile::tempdir().unwrap();
        let saved = std::env::var_os("SHOAL_WORKBENCH_TEST_HOME");
        std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", home.path());
        let far = format!(
            "{{\"timestamp\":\"2026-11-30T20:00:00.000Z\",\"payload\":{{\"rate_limits\":{{\"primary\":{{\"used_percent\":9.0,\"window_minutes\":300,\"resets_at\":{}}},\"plan_type\":\"pro\"}}}}}}\n",
            now_millis() / 1000 + 3600
        );
        rollout_at(&home.path().join(".codex"), "29", "rollout-a.jsonl", &far);

        let cache = UsageCache::new();
        let (emit, seen) = collecting_emit();
        let quota = get_subscription_quota(&cache, &emit, "codex", Ask::default())
            .await
            .unwrap();
        let gemini = get_subscription_quota(
            &cache,
            &emit,
            "gemini",
            Ask {
                way: Some(Source::Client),
                ..Ask::default()
            },
        )
        .await
        .unwrap();
        let unknown = get_subscription_quota(&cache, &emit, "no-such-client", Ask::default())
            .await
            .unwrap();
        match saved {
            Some(value) => std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", value),
            None => std::env::remove_var("SHOAL_WORKBENCH_TEST_HOME"),
        }

        assert!(quota.success);
        assert_eq!(quota.source, Some(Source::Client));
        assert_eq!(names(&quota), vec![(TIER_FIVE_HOUR, 9.0)]);
        assert_eq!(
            cache.with_subscription(&AppType::Codex, |q| q.tiers.len()),
            Some(1)
        );
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].0, "usage-cache-updated");
        assert_eq!(seen[0].1["kind"], "subscription");
        assert_eq!(seen[0].1["appType"], "codex");
        assert_eq!(seen[0].1["data"]["source"], "client");
        assert_eq!(seen[0].1["data"]["credentialMessage"], "ChatGPT Pro");

        // A client that reports nothing, and a name that is no client, have nothing to read and leave no trace
        for nothing in [&gemini, &unknown] {
            assert!(matches!(
                nothing.credential_status,
                CredentialStatus::NotFound
            ));
            assert_eq!(nothing.source, None);
        }
        assert!(cache.with_subscription(&AppType::Gemini, |_| ()).is_none());
    }
}
