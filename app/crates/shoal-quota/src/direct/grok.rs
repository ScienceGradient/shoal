//! Grok (xAI) plan usage, asked of xAI with Grok's own sign-in.
//!
//! Reads the Grok CLI's OAuth credential (~/.grok/auth.json) and asks grok.com's gRPC-web billing endpoint for
//! the credit usage of a SuperGrok subscription.
//!
//! It follows the Grok provider of CodexBar (steipete/CodexBar):
//! - The credential (`GrokAuth.swift`): auth.json is a map keyed by OIDC scope URL. SuperGrok's
//!   `https://auth.x.ai::<client-id>` entry comes first, then the legacy session entry; its `key` field is the
//!   Bearer token.
//! - The query (`GrokWebBillingFetcher.swift`): POST an empty gRPC-web frame to `GetGrokCreditsConfig`. There is
//!   no public .proto, so a general protobuf scan picks the percentage used and the reset time by field path.
//! - The Grok CLI refreshes its own token (the access token lasts about 6 hours; the CLI renews it with the
//!   refresh token the next time it runs). This module reads and never refreshes: an expired token with a
//!   refresh token is "refresh pending", and only when the refresh token is gone too is the person told to run
//!   `grok login` again.

use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::subscription::{
    CredentialStatus, QuotaTier, SubscriptionQuota, TIER_CREDITS, TIER_MONTHLY, TIER_WEEKLY_LIMIT,
};

const GROK_BILLING_ENDPOINT: &str =
    "https://grok.com/grok_api_v2.GrokBuildBilling/GetGrokCreditsConfig";

/// The scope prefix of a SuperGrok (OIDC) entry
const OIDC_SCOPE_PREFIX: &str = "https://auth.x.ai::";
/// The session scope of the old `grok login`
const LEGACY_SESSION_SCOPE: &str = "https://accounts.x.ai/sign-in";

const RELOGIN_HINT: &str = "Please re-login with `grok login`.";

/// (access_token, status, message)
type GrokCredentials = (Option<String>, CredentialStatus, Option<String>);

/// The Grok CLI's OAuth credential (~/.grok/auth.json; the folder can be set elsewhere)
fn read_grok_credentials() -> GrokCredentials {
    let auth_path = shoal_base::config::get_grok_config_dir().join("auth.json");

    if !auth_path.exists() {
        return (None, CredentialStatus::NotFound, None);
    }

    let content = match std::fs::read_to_string(&auth_path) {
        Ok(c) => c,
        Err(e) => {
            return (
                None,
                CredentialStatus::ParseError,
                Some(format!("Failed to read Grok auth file: {e}")),
            );
        }
    };

    parse_grok_auth_json(&content)
}

/// Parses auth.json: the top level maps a scope to an entry; picks the preferred entry and checks its expiry
fn parse_grok_auth_json(content: &str) -> GrokCredentials {
    let parsed: serde_json::Value = match serde_json::from_str(content) {
        Ok(v) => v,
        Err(e) => {
            return (
                None,
                CredentialStatus::ParseError,
                Some(format!("Failed to parse Grok auth JSON: {e}")),
            );
        }
    };

    let root = match parsed.as_object() {
        Some(o) => o,
        None => {
            return (
                None,
                CredentialStatus::ParseError,
                Some("Grok auth.json root is not an object".to_string()),
            );
        }
    };

    let entry = match select_preferred_entry(root) {
        Some(e) => e,
        None => {
            return (
                None,
                CredentialStatus::ParseError,
                Some("Grok auth.json contains no usable access token".to_string()),
            );
        }
    };

    // select_preferred_entry has made sure the key is not empty
    let access_token = entry
        .get("key")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();

    if let Some(expires_at) = entry.get("expires_at").and_then(|v| v.as_str()) {
        if is_iso_expired(expires_at) {
            // The access token changes every few hours; Grok renews it with the refresh token the next time it
            // runs and writes auth.json. When the refresh token is refused for good Grok deletes the record, so
            // while it is there the sign-in has not expired.
            let refreshable = entry
                .get("refresh_token")
                .and_then(|v| v.as_str())
                .is_some_and(|t| !t.is_empty());
            return if refreshable {
                (
                    Some(access_token),
                    CredentialStatus::RefreshPending,
                    Some(
                        "Access token has expired; Grok refreshes it the next time it runs"
                            .to_string(),
                    ),
                )
            } else {
                (
                    Some(access_token),
                    CredentialStatus::Expired,
                    Some("Grok OAuth token has expired".to_string()),
                )
            };
        }
    }

    (Some(access_token), CredentialStatus::Valid, None)
}

/// The preferred credential entry: OIDC (SuperGrok) first, the legacy session as the fallback.
///
/// Only an entry with a `key` that is not empty counts, so that a broken OIDC record cannot hide a healthy
/// legacy one (as CodexBar's `selectPreferredEntry`).
fn select_preferred_entry(
    root: &serde_json::Map<String, serde_json::Value>,
) -> Option<&serde_json::Map<String, serde_json::Value>> {
    let mut oidc_candidate = None;
    let mut legacy_candidate = None;

    for (scope, value) in root {
        let entry = match value.as_object() {
            Some(e) => e,
            None => continue,
        };
        let has_key = entry
            .get("key")
            .and_then(|v| v.as_str())
            .is_some_and(|k| !k.is_empty());
        if !has_key {
            continue;
        }
        if scope.starts_with(OIDC_SCOPE_PREFIX) {
            oidc_candidate = Some(entry);
        } else if scope == LEGACY_SESSION_SCOPE || scope.contains("/sign-in") {
            legacy_candidate = Some(entry);
        }
    }

    oidc_candidate.or(legacy_candidate)
}

/// Whether an ISO 8601 time has passed; one that cannot be parsed has not
fn is_iso_expired(iso: &str) -> bool {
    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;

    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(iso) {
        dt.timestamp() < now_secs
    } else if let Ok(dt) = chrono::NaiveDateTime::parse_from_str(iso, "%Y-%m-%dT%H:%M:%S%.f") {
        dt.and_utc().timestamp() < now_secs
    } else {
        false
    }
}

/// The fields a protobuf scan found (a path is the chain of field numbers from the root to the field)
#[derive(Default)]
struct ProtobufScan {
    /// (path, float value, order of appearance)
    fixed32_fields: Vec<(Vec<u64>, f32, usize)>,
    /// (path, varint value)
    varint_fields: Vec<(Vec<u64>, u64)>,
}

fn read_varint(bytes: &[u8], index: &mut usize) -> Option<u64> {
    let mut value: u64 = 0;
    let mut shift: u32 = 0;
    while *index < bytes.len() && shift < 64 {
        let byte = bytes[*index];
        *index += 1;
        value |= u64::from(byte & 0x7F) << shift;
        if byte & 0x80 == 0 {
            return Some(value);
        }
        shift += 7;
    }
    None
}

/// Scans a protobuf message through its nested messages, collecting varint and fixed32 fields.
///
/// With no .proto, every length-delimited field is tried as a nested message (to a depth of 4); bytes that do
/// not parse start again one byte after the field's start. Returns the next fixed32 ordinal.
fn scan_protobuf(
    bytes: &[u8],
    depth: usize,
    path: &[u64],
    order: usize,
    scan: &mut ProtobufScan,
) -> usize {
    let mut index = 0;
    let mut next_order = order;

    while index < bytes.len() {
        let field_start = index;
        let key = match read_varint(bytes, &mut index) {
            Some(k) if k != 0 => k,
            _ => {
                index = field_start + 1;
                continue;
            }
        };
        let field_number = key >> 3;
        let wire_type = key & 0x07;
        let mut field_path = path.to_vec();
        field_path.push(field_number);

        match wire_type {
            0 => match read_varint(bytes, &mut index) {
                Some(value) => scan.varint_fields.push((field_path, value)),
                None => index = field_start + 1,
            },
            1 => {
                if index + 8 > bytes.len() {
                    return next_order;
                }
                index += 8;
            }
            2 => {
                let length = match read_varint(bytes, &mut index) {
                    Some(l) if l <= (bytes.len() - index) as u64 => l as usize,
                    _ => {
                        index = field_start + 1;
                        continue;
                    }
                };
                let end = index + length;
                if depth < 4 {
                    next_order =
                        scan_protobuf(&bytes[index..end], depth + 1, &field_path, next_order, scan);
                }
                index = end;
            }
            5 => {
                if index + 4 > bytes.len() {
                    return next_order;
                }
                let bits = u32::from_le_bytes([
                    bytes[index],
                    bytes[index + 1],
                    bytes[index + 2],
                    bytes[index + 3],
                ]);
                scan.fixed32_fields
                    .push((field_path, f32::from_bits(bits), next_order));
                next_order += 1;
                index += 4;
            }
            _ => index = field_start + 1,
        }
    }

    next_order
}

/// The gRPC-web data frames (a trailer frame, with the 0x80 flag bit, is skipped). Empty when any frame's length
/// is wrong: the caller then tries the body as bare protobuf.
fn grpc_web_data_frames(data: &[u8]) -> Vec<&[u8]> {
    let mut frames = Vec::new();
    let mut index = 0;
    while index < data.len() {
        if index + 5 > data.len() {
            return Vec::new();
        }
        let flags = data[index];
        let length = u32::from_be_bytes([
            data[index + 1],
            data[index + 2],
            data[index + 3],
            data[index + 4],
        ]) as usize;
        let start = index + 5;
        let end = start + length;
        if end > data.len() {
            return Vec::new();
        }
        if flags & 0x80 == 0 {
            frames.push(&data[start..end]);
        }
        index = end;
    }
    frames
}

/// When the body has no frame header: whether its first byte looks like a valid protobuf tag (some successful
/// requests answer bare protobuf)
fn looks_like_protobuf_payload(data: &[u8]) -> bool {
    match data.first() {
        Some(&first) => {
            let field_number = first >> 3;
            let wire_type = first & 0x07;
            field_number > 0 && matches!(wire_type, 0 | 1 | 2 | 5)
        }
        None => false,
    }
}

/// The fields of a trailer frame (flags & 0x80), such as `grpc-status` and `grpc-message`
fn grpc_web_trailer_fields(data: &[u8]) -> HashMap<String, String> {
    let mut fields = HashMap::new();
    let mut index = 0;
    while index + 5 <= data.len() {
        let flags = data[index];
        let length = u32::from_be_bytes([
            data[index + 1],
            data[index + 2],
            data[index + 3],
            data[index + 4],
        ]) as usize;
        let start = index + 5;
        let end = start + length;
        if end > data.len() {
            break;
        }
        if flags & 0x80 != 0 {
            if let Ok(text) = std::str::from_utf8(&data[start..end]) {
                for line in text.lines().filter(|l| !l.is_empty()) {
                    if let Some((key, value)) = line.split_once(':') {
                        fields.insert(key.trim().to_lowercase(), percent_decode(value.trim()));
                    }
                }
            }
        }
        index = end;
    }
    fields
}

/// A gRPC message is percent-encoded; a sequence that does not decode is kept as it is
fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            // Slice the bytes, then check UTF-8: slicing a &str by bytes panics inside a multi-byte character
            // (the server decides the trailer's content, and it may be any UTF-8)
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(b) = u8::from_str_radix(hex, 16) {
                    out.push(b);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// The billing figures read from an answer
struct GrokBillingSnapshot {
    used_percent: f64,
    /// Unix seconds
    resets_at: Option<i64>,
}

/// The percentage used and the reset time from a response body (after CodexBar's `parseGRPCWebResponse`).
///
/// How they are picked:
/// - The percentage: among wire-type 5 (float) fields whose path ends in 1 and whose value is in [0,100], the
///   one with the shortest path that appears first.
/// - The reset time: among varints that are a plausible Unix time in seconds and later than now, the exact path
///   [1,5,1] first, else the nearest time ahead.
/// - Zero usage: proto3 leaves out a percent of 0. If there is a reset time and a usage-period mark (path
///   [1,6,*], or [1,8,1] equal to 1 or 2), it is taken as 0%.
fn parse_billing_payload(data: &[u8], now_secs: i64) -> Result<GrokBillingSnapshot, String> {
    let mut payloads = grpc_web_data_frames(data);
    if payloads.is_empty() && looks_like_protobuf_payload(data) {
        payloads = vec![data];
    }
    if payloads.is_empty() {
        return Err("Grok billing response contained no protobuf payload".to_string());
    }

    let mut scan = ProtobufScan::default();
    for payload in payloads {
        // As in CodexBar: the fixed32 ordinal starts from 0 in each top-level data frame
        scan_protobuf(payload, 0, &[], 0, &mut scan);
    }

    let parsed_percent = scan
        .fixed32_fields
        .iter()
        .filter(|(path, value, _)| {
            path.last() == Some(&1) && value.is_finite() && *value >= 0.0 && *value <= 100.0
        })
        .min_by_key(|(path, _, order)| (path.len(), *order))
        .map(|(_, value, _)| f64::from(*value));

    let reset_candidates: Vec<(&[u64], i64)> = scan
        .varint_fields
        .iter()
        .filter(|(_, value)| (1_700_000_000..=2_100_000_000).contains(value))
        .map(|(path, value)| (path.as_slice(), *value as i64))
        .filter(|(_, ts)| *ts > now_secs)
        .collect();
    let reset = reset_candidates
        .iter()
        .filter(|(path, _)| *path == [1, 5, 1])
        .map(|(_, ts)| *ts)
        .min()
        .or_else(|| reset_candidates.iter().map(|(_, ts)| *ts).min());

    let has_usage_period = scan.varint_fields.iter().any(|(path, value)| {
        path.starts_with(&[1, 6]) || (path.as_slice() == [1, 8, 1] && (*value == 1 || *value == 2))
    });
    let no_usage_yet = parsed_percent.is_none()
        && scan.fixed32_fields.is_empty()
        && reset.is_some()
        && has_usage_period;

    let used_percent = match parsed_percent.or(if no_usage_yet { Some(0.0) } else { None }) {
        Some(p) => p,
        None => return Err("Could not locate usage percent in Grok billing response".to_string()),
    };

    Ok(GrokBillingSnapshot {
        used_percent,
        resets_at: reset,
    })
}

/// Whether a gRPC status is a failed sign-in (a token that is invalid or expired), after CodexBar's
/// `GrokWebBillingError.isAuthenticationFailure`
fn is_grpc_auth_failure(status: i64, message: &str) -> bool {
    if status == 16 {
        return true;
    }
    if status != 7 {
        return false;
    }
    let lower = message.to_lowercase();
    lower.contains("bad-credentials")
        || lower.contains("unauthenticated")
        || (lower.contains("oauth2") && lower.contains("could not be validated"))
        || (lower.contains("access token")
            && (lower.contains("invalid")
                || lower.contains("expired")
                || lower.contains("could not be validated")))
}

/// xAI has no usage endpoint for a team principal yet; its own failure is told apart to give a message that
/// reads
fn is_team_billing_unavailable(status: i64, message: &str) -> bool {
    status == 9
        && matches!(
            message.trim().to_lowercase().as_str(),
            "no personal team" | "no personal team."
        )
}

/// gRPC statuses that may pass: DEADLINE_EXCEEDED(4), UNAVAILABLE(14), and CANCELLED(1) with a timeout message.
/// They mean what HTTP 504 and 503 mean, as in the rpcFailed branch of CodexBar's `shouldRetry`
fn is_transient_grpc_status(status: i64, message: &str) -> bool {
    match status {
        4 | 14 => true,
        1 => {
            let lower = message.to_lowercase();
            lower.contains("timeout") || lower.contains("deadline") || lower.contains("expired")
        }
        _ => false,
    }
}

/// A gRPC status other than 0 as a failure.
///
/// A status that may pass (timeout, unavailable) is an `Err`: the page retries and keeps the last good answer,
/// and the tray keeps its old snapshot. Folded into `Ok(success: false)` it would match none of the page's
/// `isTransientUsageError` patterns and count as a failure that will not pass, and one hiccup of the server would
/// clear the shown value and the last good snapshot. Any other status is a failed snapshot. Both the header path
/// (a trailers-only response) and the body trailer must come through here.
fn grpc_status_failure(
    status: i64,
    message: &str,
    tool_label: &str,
    relogin_hint: &str,
) -> Result<SubscriptionQuota, String> {
    if is_transient_grpc_status(status, message) {
        return Err(format!(
            "Transient gRPC failure (grpc-status {status}): {message}"
        ));
    }
    Ok(grpc_status_error(status, message, tool_label, relogin_hint))
}

/// A gRPC status other than 0 as a failed snapshot that will not pass
fn grpc_status_error(
    status: i64,
    message: &str,
    tool_label: &str,
    relogin_hint: &str,
) -> SubscriptionQuota {
    if is_grpc_auth_failure(status, message) {
        return SubscriptionQuota::error(
            tool_label,
            CredentialStatus::Expired,
            format!("Grok credentials were rejected (grpc-status {status}). {relogin_hint}"),
        );
    }
    if is_team_billing_unavailable(status, message) {
        return SubscriptionQuota::error(
            tool_label,
            CredentialStatus::Valid,
            "Grok team usage is not available from the billing API yet".to_string(),
        );
    }
    SubscriptionQuota::error(
        tool_label,
        CredentialStatus::Valid,
        format!("Grok billing RPC failed (grpc-status {status}): {message}"),
    )
}

/// The window's tier name, guessed from the days until the reset (the thresholds of CodexBar's `primaryLabel`):
/// 4 to 12 days is the weekly window, 20 to 45 days the monthly one, anything else the general credit allowance
pub(crate) fn tier_name_for_reset(resets_at: Option<i64>, now_secs: i64) -> &'static str {
    if let Some(ts) = resets_at {
        let days = ((ts - now_secs) as f64 / 86400.0).round() as i64;
        if (4..=12).contains(&days) {
            return TIER_WEEKLY_LIMIT;
        }
        if (20..=45).contains(&days) {
            return TIER_MONTHLY;
        }
    }
    TIER_CREDITS
}

/// Grok's plan usage.
///
/// As for claude, codex and gemini: a transport failure that may pass is an `Err` (the page retries and keeps
/// the last good answer), a failure that will not pass is `Ok(success: false)`.
///
/// `tool_label` and `relogin_hint` are arguments so that a second caller with another sign-in to the same
/// billing endpoint can share this function (as `query_codex_quota`); the Grok CLI's credential uses
/// `"grokbuild"` and "grok login".
pub(crate) async fn query_grok_quota(
    access_token: &str,
    tool_label: &str,
    relogin_hint: &str,
) -> Result<SubscriptionQuota, String> {
    let client = shoal_base::http_client::get();

    // An empty gRPC-web frame: 1 byte of flags and 4 bytes of big-endian length 0
    let resp = client
        .post(GROK_BILLING_ENDPOINT)
        .header("Authorization", format!("Bearer {access_token}"))
        .header("Origin", "https://grok.com")
        .header("Referer", "https://grok.com/?_s=usage")
        .header("Accept", "*/*")
        .header("Content-Type", "application/grpc-web+proto")
        .header("x-grpc-web", "1")
        .header("x-user-agent", "connect-es/2.1.1")
        .header("User-Agent", "shoal-workbench")
        .body(vec![0u8; 5])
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
            tool_label,
            CredentialStatus::Expired,
            format!("Authentication failed (HTTP {status}). {relogin_hint}"),
        ));
    }

    // HTTP 408, like grpc-status 4, is a server timeout and goes out as an Err (the page retries and keeps the
    // last good answer). In the general branch below it would clear the last good answer, because the page's
    // isTransientUsageError only counts 5xx and 429 as passing. CodexBar's shouldRetry retries 408 too. The page
    // already takes 502, 503 and 504 as passing, so they stay Ok(success: false).
    if status == reqwest::StatusCode::REQUEST_TIMEOUT {
        return Err(format!("Transient HTTP failure (HTTP {status})"));
    }

    // A gRPC error may come in the HTTP headers (a trailers-only response); check them before the body
    let header_status = resp
        .headers()
        .get("grpc-status")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<i64>().ok());
    let header_message = resp
        .headers()
        .get("grpc-message")
        .and_then(|v| v.to_str().ok())
        .map(percent_decode)
        .unwrap_or_default();

    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        let body: String = body.chars().take(400).collect();
        return Ok(SubscriptionQuota::error(
            tool_label,
            CredentialStatus::Valid,
            format!("API error (HTTP {status}): {body}"),
        ));
    }

    if let Some(code) = header_status {
        if code != 0 {
            return grpc_status_failure(code, &header_message, tool_label, relogin_hint);
        }
    }

    let raw = match resp.bytes().await {
        Ok(b) => b,
        Err(e) => return Err(format!("Failed to read API response: {e}")),
    };

    let trailers = grpc_web_trailer_fields(&raw);
    if let Some(code) = trailers
        .get("grpc-status")
        .and_then(|v| v.parse::<i64>().ok())
    {
        if code != 0 {
            let message = trailers
                .get("grpc-message")
                .map(String::as_str)
                .unwrap_or("");
            return grpc_status_failure(code, message, tool_label, relogin_hint);
        }
    }

    let now_secs = now_secs();
    let snapshot = match parse_billing_payload(&raw, now_secs) {
        Ok(s) => s,
        Err(e) => {
            return Ok(SubscriptionQuota::error(
                tool_label,
                CredentialStatus::Valid,
                format!("Failed to parse API response: {e}"),
            ));
        }
    };

    let tier = QuotaTier {
        name: tier_name_for_reset(snapshot.resets_at, now_secs).to_string(),
        utilization: snapshot.used_percent.clamp(0.0, 100.0),
        resets_at: snapshot
            .resets_at
            .and_then(|ts| chrono::DateTime::from_timestamp(ts, 0))
            .map(|dt| dt.to_rfc3339()),
        used_value_usd: None,
        max_value_usd: None,
    };

    Ok(SubscriptionQuota {
        tool: tool_label.to_string(),
        credential_status: CredentialStatus::Valid,
        credential_message: None,
        success: true,
        tiers: vec![tier],
        extra_usage: None,
        reset_credits: None,
        credits_balance: None,
        source: None,
        error: None,
        queried_at: Some(now_millis()),
    })
}

/// The plan usage of Grok Build's own sign-in
pub(crate) async fn get_grok_subscription_quota() -> Result<SubscriptionQuota, String> {
    let (token, status, message) = read_grok_credentials();

    match status {
        CredentialStatus::NotFound => Ok(SubscriptionQuota::not_found("grokbuild")),
        CredentialStatus::ParseError => Ok(SubscriptionQuota::error(
            "grokbuild",
            CredentialStatus::ParseError,
            message.unwrap_or_else(|| "Failed to parse Grok credentials".to_string()),
        )),
        CredentialStatus::Expired | CredentialStatus::RefreshPending => {
            // Try the API even when expired (with a skewed clock the token may still be good)
            if let Some(ref token) = token {
                let result = query_grok_quota(token, "grokbuild", RELOGIN_HINT).await?;
                if result.success {
                    return Ok(result);
                }
            }
            let message = message.unwrap_or_else(|| "Grok OAuth token has expired.".to_string());
            let message = if matches!(status, CredentialStatus::Expired) {
                format!("{message} {RELOGIN_HINT}")
            } else {
                message
            };
            Ok(SubscriptionQuota::error("grokbuild", status, message))
        }
        CredentialStatus::Valid => {
            let token = token.expect("token must be Some when status is Valid");
            query_grok_quota(&token, "grokbuild", RELOGIN_HINT).await
        }
    }
}

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

#[cfg(test)]
mod tests {
    use super::*;

    // Helpers that build protobuf

    fn varint(mut value: u64) -> Vec<u8> {
        let mut out = Vec::new();
        loop {
            let byte = (value & 0x7F) as u8;
            value >>= 7;
            if value == 0 {
                out.push(byte);
                break;
            }
            out.push(byte | 0x80);
        }
        out
    }

    fn field_varint(number: u64, value: u64) -> Vec<u8> {
        let mut out = varint(number << 3);
        out.extend(varint(value));
        out
    }

    fn field_float(number: u64, value: f32) -> Vec<u8> {
        let mut out = varint((number << 3) | 5);
        out.extend(value.to_bits().to_le_bytes());
        out
    }

    fn field_message(number: u64, payload: &[u8]) -> Vec<u8> {
        let mut out = varint((number << 3) | 2);
        out.extend(varint(payload.len() as u64));
        out.extend(payload);
        out
    }

    fn grpc_web_frame(flags: u8, payload: &[u8]) -> Vec<u8> {
        let mut out = vec![flags];
        out.extend((payload.len() as u32).to_be_bytes());
        out.extend(payload);
        out
    }

    const NOW: i64 = 1_750_000_000;

    #[test]
    fn parses_percent_and_reset_from_framed_payload() {
        // message { 1: { 1: 37.5f, 5: { 1: reset_ts } } }
        let reset_ts = (NOW + 30 * 86400) as u64;
        let inner = [
            field_float(1, 37.5),
            field_message(5, &field_varint(1, reset_ts)),
        ]
        .concat();
        let payload = field_message(1, &inner);
        let data = grpc_web_frame(0, &payload);

        let snapshot = parse_billing_payload(&data, NOW).expect("parse ok");
        assert_eq!(snapshot.used_percent, 37.5);
        assert_eq!(snapshot.resets_at, Some(reset_ts as i64));
    }

    #[test]
    fn parses_bare_protobuf_without_frame_header() {
        let payload = field_message(1, &field_float(1, 12.0));
        let snapshot = parse_billing_payload(&payload, NOW).expect("parse ok");
        assert_eq!(snapshot.used_percent, 12.0);
        assert_eq!(snapshot.resets_at, None);
    }

    #[test]
    fn prefers_shallowest_percent_candidate() {
        // The deeper [1,2,1]=99.0 must not win over the shallower [1,1]=25.0
        let inner = [
            field_message(2, &field_float(1, 99.0)),
            field_float(1, 25.0),
        ]
        .concat();
        let payload = field_message(1, &inner);
        let data = grpc_web_frame(0, &payload);

        let snapshot = parse_billing_payload(&data, NOW).expect("parse ok");
        assert_eq!(snapshot.used_percent, 25.0);
    }

    #[test]
    fn zero_usage_period_without_percent_field_reads_as_zero() {
        // proto3 leaves out a percent of 0: only the reset time at [1,5,1] and the period mark at [1,6,1]
        let reset_ts = (NOW + 7 * 86400) as u64;
        let inner = [
            field_message(5, &field_varint(1, reset_ts)),
            field_message(6, &field_varint(1, 3)),
        ]
        .concat();
        let payload = field_message(1, &inner);
        let data = grpc_web_frame(0, &payload);

        let snapshot = parse_billing_payload(&data, NOW).expect("parse ok");
        assert_eq!(snapshot.used_percent, 0.0);
        assert_eq!(snapshot.resets_at, Some(reset_ts as i64));
    }

    #[test]
    fn missing_percent_without_period_marker_is_parse_error() {
        let payload = field_message(1, &field_varint(7, 42));
        let data = grpc_web_frame(0, &payload);
        assert!(parse_billing_payload(&data, NOW).is_err());
    }

    #[test]
    fn trailer_frames_are_excluded_from_payload_and_expose_status() {
        let payload = field_message(1, &field_float(1, 50.0));
        let mut data = grpc_web_frame(0, &payload);
        data.extend(grpc_web_frame(0x80, b"grpc-status: 0\r\ngrpc-message: ok"));

        let snapshot = parse_billing_payload(&data, NOW).expect("parse ok");
        assert_eq!(snapshot.used_percent, 50.0);

        let trailers = grpc_web_trailer_fields(&data);
        assert_eq!(trailers.get("grpc-status").map(String::as_str), Some("0"));
        assert_eq!(trailers.get("grpc-message").map(String::as_str), Some("ok"));
    }

    #[test]
    fn percent_decode_unescapes_grpc_message() {
        assert_eq!(percent_decode("no%20personal%20team"), "no personal team");
        assert_eq!(percent_decode("plain"), "plain");
        // A sequence that is not valid is kept as it is
        assert_eq!(percent_decode("50%ZZ"), "50%ZZ");
        // '%', ASCII and a multi-byte character: slicing must not panic inside the character
        assert_eq!(percent_decode("bad%1é"), "bad%1é");
        assert_eq!(percent_decode("%1é"), "%1é");
    }

    #[test]
    fn auth_json_prefers_oidc_entry_over_legacy() {
        let content = r#"{
            "https://accounts.x.ai/sign-in": {"key": "legacy-token"},
            "https://auth.x.ai::client-id": {"key": "oidc-token"}
        }"#;
        let (token, status, _) = parse_grok_auth_json(content);
        assert_eq!(token.as_deref(), Some("oidc-token"));
        assert!(matches!(status, CredentialStatus::Valid));
    }

    #[test]
    fn auth_json_empty_oidc_key_falls_back_to_legacy() {
        // A broken OIDC record does not hide a healthy legacy entry
        let content = r#"{
            "https://auth.x.ai::client-id": {"key": ""},
            "https://accounts.x.ai/sign-in": {"key": "legacy-token"}
        }"#;
        let (token, status, _) = parse_grok_auth_json(content);
        assert_eq!(token.as_deref(), Some("legacy-token"));
        assert!(matches!(status, CredentialStatus::Valid));
    }

    #[test]
    fn auth_json_expired_entry_reports_expired() {
        let content = r#"{
            "https://auth.x.ai::client-id": {
                "key": "token",
                "expires_at": "2020-01-01T00:00:00.000Z"
            }
        }"#;
        let (token, status, message) = parse_grok_auth_json(content);
        assert_eq!(token.as_deref(), Some("token"));
        assert!(matches!(status, CredentialStatus::Expired));
        assert!(message.is_some());
    }

    #[test]
    fn auth_json_expired_entry_with_refresh_token_is_refresh_pending() {
        let status = |refresh_token: &str| {
            let content = serde_json::json!({
                "https://auth.x.ai::client-id": {
                    "key": "token",
                    "expires_at": "2020-01-01T00:00:00.000Z",
                    "refresh_token": refresh_token
                }
            })
            .to_string();
            parse_grok_auth_json(&content).1
        };
        assert!(matches!(status("rt"), CredentialStatus::RefreshPending));
        // An empty refresh token cannot get a new token: the person really has to sign in again.
        assert!(matches!(status(""), CredentialStatus::Expired));
    }

    #[test]
    fn auth_json_without_usable_entry_is_parse_error() {
        let (token, status, _) = parse_grok_auth_json(r#"{"other-scope": {"key": "x"}}"#);
        assert!(token.is_none());
        assert!(matches!(status, CredentialStatus::ParseError));
    }

    #[test]
    fn tier_name_follows_reset_distance() {
        assert_eq!(
            tier_name_for_reset(Some(NOW + 7 * 86400), NOW),
            TIER_WEEKLY_LIMIT
        );
        assert_eq!(
            tier_name_for_reset(Some(NOW + 30 * 86400), NOW),
            TIER_MONTHLY
        );
        assert_eq!(tier_name_for_reset(Some(NOW + 86400), NOW), TIER_CREDITS);
        assert_eq!(tier_name_for_reset(None, NOW), TIER_CREDITS);
    }

    #[test]
    fn grpc_auth_and_team_failures_classify_correctly() {
        assert!(is_grpc_auth_failure(16, ""));
        assert!(is_grpc_auth_failure(7, "Bad-Credentials: token rejected"));
        assert!(!is_grpc_auth_failure(7, "quota exceeded"));
        assert!(is_team_billing_unavailable(9, " No Personal Team "));
        assert!(!is_team_billing_unavailable(9, "other precondition"));
    }

    #[test]
    fn transient_grpc_statuses_propagate_as_err() {
        // DEADLINE_EXCEEDED and UNAVAILABLE always may pass
        assert!(is_transient_grpc_status(4, ""));
        assert!(is_transient_grpc_status(14, ""));
        // CANCELLED only with a timeout message
        assert!(is_transient_grpc_status(1, "context deadline exceeded"));
        assert!(!is_transient_grpc_status(1, "cancelled by user"));
        // A sign-in, team or other status does not
        assert!(!is_transient_grpc_status(16, ""));
        assert!(!is_transient_grpc_status(9, "no personal team"));
        assert!(!is_transient_grpc_status(13, "internal"));

        // One that may pass is an Err (the page retries and keeps the last good answer); one that will not is
        // Ok(success: false)
        assert!(grpc_status_failure(4, "deadline exceeded", "grokbuild", RELOGIN_HINT).is_err());
        assert!(grpc_status_failure(14, "unavailable", "grokbuild", RELOGIN_HINT).is_err());
        let determinate = grpc_status_failure(13, "internal", "grokbuild", RELOGIN_HINT)
            .expect("determinate is Ok");
        assert!(!determinate.success);
        // tool_label is an argument: the label given ends up in the snapshot
        let auth =
            grpc_status_failure(16, "", "xai_oauth", "re-login").expect("auth failure is Ok");
        assert!(matches!(auth.credential_status, CredentialStatus::Expired));
        assert_eq!(auth.tool, "xai_oauth");
    }
}
