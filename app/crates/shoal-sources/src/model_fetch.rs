//! Service that fetches model lists.
//!
//! Fetches the list of models a provider offers through the OpenAI-compatible GET /v1/models endpoint.
//! It mainly serves third-party aggregators (SiliconFlow, OpenRouter and others), and official providers
//! that serve the Anthropic protocol on a compatibility sub-path (DeepSeek, Kimi, Zhipu GLM and others).

use reqwest::header::{
    HeaderMap, HeaderName, HeaderValue, InvalidHeaderValue, AUTHORIZATION, USER_AGENT,
};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::time::Duration;

/// Information about a fetched model.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchedModel {
    pub id: String,
    pub owned_by: Option<String>,
}

/// The formats accepted for a model list response.
///
/// OpenAI-compatible APIs and the Anthropic API use the `data` field; a Codex remote model catalog
/// (`{base}/models`, which is the format of Zhipu's /api/v1) uses `models[].slug`.
///
/// `models` is taken as a `Value` rather than a strong type: some providers attach a `models` of arbitrary
/// shape next to `data`, and serde deserializes the struct as a whole, so a strongly typed field that does
/// not match would make `data` fail to parse along with it (#7593).
#[derive(Debug, Deserialize)]
struct ModelsResponse {
    data: Option<Vec<ModelEntry>>,
    models: Option<serde_json::Value>,
}

#[derive(Debug, Deserialize)]
struct ModelEntry {
    id: String,
    owned_by: Option<String>,
}

/// The model ids of the `models[]` entries: `slug` first, falling back to the OpenAI-style `id`. Anything
/// that is not an array, not an object, not a string, or is an empty string is skipped and never raises an error.
fn catalog_model_ids(models: Option<serde_json::Value>) -> Vec<String> {
    let Some(serde_json::Value::Array(entries)) = models else {
        return Vec::new();
    };
    entries
        .iter()
        .filter_map(|m| {
            ["slug", "id"]
                .iter()
                .find_map(|k| m.get(k)?.as_str().filter(|s| !s.is_empty()))
                .or_else(|| {
                    m.get("name")?
                        .as_str()?
                        .strip_prefix("models/")
                        .filter(|s| !s.is_empty())
                })
        })
        .map(str::to_string)
        .collect()
}

const FETCH_TIMEOUT_SECS: u64 = 15;
const MAX_REQUEST_HEADERS: usize = 64;
const MAX_HEADER_NAME_BYTES: usize = 256;
const MAX_HEADER_VALUE_BYTES: usize = 16 * 1024;

/// Length at which a 404/405 response body is truncated, so that an HTML 404 page of tens of KB is not kept
/// whole in the error string.
const ERROR_BODY_MAX_CHARS: usize = 512;

/// Known suffixes of Anthropic-protocol compatibility sub-paths, in descending order of length so that the
/// longest suffix is matched first. When the baseURL ends with one of them, the candidate list also gets the
/// versions with the suffix stripped and /v1/models or /models appended.
const KNOWN_COMPAT_SUFFIXES: &[&str] = &[
    "/api/claudecode",
    "/api/anthropic",
    "/apps/anthropic",
    "/api/coding",
    "/claudecode",
    "/anthropic",
    "/step_plan",
    "/coding",
    "/claude",
];

/// Fetches the list of models a provider offers.
///
/// Uses the OpenAI-compatible GET /v1/models endpoint, trying the candidates in list order.
pub async fn fetch_models(
    base_url: &str,
    api_key: &str,
    is_full_url: bool,
    models_url_override: Option<&str>,
    user_agent: Option<HeaderValue>,
    api_format: Option<&str>,
    request_headers: Option<&BTreeMap<String, String>>,
) -> Result<Vec<FetchedModel>, String> {
    let candidates = if api_format == Some("google-generative-ai")
        && models_url_override.is_none()
        && !is_full_url
    {
        let base = base_url.trim_end_matches('/');
        let base = base
            .strip_suffix("/v1beta")
            .or_else(|| base.strip_suffix("/v1"))
            .unwrap_or(base);
        vec![format!("{base}/v1beta/models")]
    } else {
        build_models_url_candidates(base_url, is_full_url, models_url_override)?
    };
    let headers =
        build_model_fetch_headers(api_key, api_format, user_agent.as_ref(), request_headers)?;
    let mut last_err: Option<String> = None;
    let mut off_site: Option<String> = None;
    let mut known_secrets = vec![api_key.to_string()];
    if let Some(request_headers) = request_headers {
        known_secrets.extend(request_headers.values().cloned());
    }

    for url in &candidates {
        log::debug!(
            "[ModelFetch] Trying endpoint: {}",
            redact_url_for_log_with_secrets(url, &known_secrets)
        );
        // The key may travel in a header of its own, which a redirect to another site would carry along
        let request = shoal_base::http_client::same_site_for_url(url)?
            .get(url)
            .headers(headers.clone())
            .timeout(Duration::from_secs(FETCH_TIMEOUT_SECS));
        let response = match request.send().await {
            Ok(r) => r,
            Err(e) => {
                return Err(format!("Request failed: {e}"));
            }
        };

        if let Some(target) = shoal_base::http_client::redirected_off_site(&response) {
            off_site = Some(redact_known_secrets_strict(
                &format!(
                    "Redirected to {target}, which is another site, so the key was not sent there. If the \
                     source has moved there, enter its new address."
                ),
                &known_secrets,
            ));
            continue;
        }

        let status = response.status();

        if status.is_success() {
            let resp: ModelsResponse = response
                .json()
                .await
                .map_err(|e| format!("Failed to parse response: {e}"))?;

            let mut models: Vec<FetchedModel> = if let Some(data) = resp.data {
                data.into_iter()
                    .map(|m| FetchedModel {
                        id: m.id,
                        owned_by: m.owned_by,
                    })
                    .collect()
            } else {
                catalog_model_ids(resp.models)
                    .into_iter()
                    .map(|id| FetchedModel { id, owned_by: None })
                    .collect()
            };

            models.sort_by(|a, b| a.id.cmp(&b.id));
            return Ok(models);
        }

        if status == StatusCode::NOT_FOUND || status == StatusCode::METHOD_NOT_ALLOWED {
            let body = redact_model_fetch_error_body(
                response.text().await.unwrap_or_default(),
                &known_secrets,
            );
            last_err = Some(format!("HTTP {status}: {body}"));
            continue;
        }

        let body = redact_model_fetch_error_body(
            response.text().await.unwrap_or_default(),
            &known_secrets,
        );
        return Err(format!("HTTP {status}: {body}"));
    }

    Err(off_site.unwrap_or_else(|| {
        format!(
            "All candidates failed: {}",
            last_err.unwrap_or_else(|| "no candidates".to_string())
        )
    }))
}

fn redact_model_fetch_error_body(body: String, known_secrets: &[String]) -> String {
    truncate_body(redact_known_secrets_strict(&body, known_secrets))
}

fn build_model_fetch_headers(
    api_key: &str,
    api_format: Option<&str>,
    user_agent: Option<&HeaderValue>,
    request_headers: Option<&BTreeMap<String, String>>,
) -> Result<HeaderMap, String> {
    let custom_count = request_headers.map_or(0, BTreeMap::len);
    if api_key.is_empty() && custom_count == 0 {
        return Err("API Key or request headers are required to fetch models".to_string());
    }
    if custom_count > MAX_REQUEST_HEADERS {
        return Err(format!(
            "Too many model-fetch request headers (maximum {MAX_REQUEST_HEADERS})"
        ));
    }

    let mut headers = HeaderMap::new();
    if !api_key.is_empty() {
        let (name, value) = match api_format {
            Some("anthropic-messages") => (
                HeaderName::from_static("x-api-key"),
                HeaderValue::from_str(api_key)
                    .map_err(|error| format!("Invalid API Key header value: {error}"))?,
            ),
            Some("google-generative-ai") => (
                HeaderName::from_static("x-goog-api-key"),
                HeaderValue::from_str(api_key)
                    .map_err(|error| format!("Invalid API Key header value: {error}"))?,
            ),
            _ => (
                AUTHORIZATION,
                HeaderValue::from_str(&format!("Bearer {api_key}"))
                    .map_err(|error| format!("Invalid API Key header value: {error}"))?,
            ),
        };
        headers.insert(name, value);
    }

    if let Some(user_agent) = user_agent {
        headers.insert(USER_AGENT, user_agent.clone());
    }

    if let Some(request_headers) = request_headers {
        for (raw_name, raw_value) in request_headers {
            let name = raw_name.trim();
            if name.is_empty() || name.len() > MAX_HEADER_NAME_BYTES {
                return Err(format!("Invalid model-fetch header name: {raw_name}"));
            }
            if raw_value.len() > MAX_HEADER_VALUE_BYTES {
                return Err(format!("Model-fetch header value is too large: {name}"));
            }
            let name = HeaderName::from_bytes(name.as_bytes())
                .map_err(|error| format!("Invalid model-fetch header name {name}: {error}"))?;
            let value = HeaderValue::from_str(raw_value)
                .map_err(|error| format!("Invalid model-fetch header value for {name}: {error}"))?;
            headers.insert(name, value);
        }
    }

    Ok(headers)
}

/// Builds the list of candidate URLs for the model list endpoint.
///
/// Candidate order:
/// 1. `models_url_override` is not empty → only it is returned
/// 2. baseURL plus `/v1/models`; if it already ends with a version segment `/v{N}` (`/v1`, Zhipu's
///    `/api/coding/paas/v4` and the like), the version is already in the path and `/models` is appended instead
/// 3. when the version segment is not `/v1` (for example `/v4`), `/v1/models` is added as a second, fallback
///    candidate
/// 4. if the baseURL ends with one of [`KNOWN_COMPAT_SUFFIXES`], the suffix is stripped and `/v1/models` and
///    `/models` are appended
///
/// The result has no duplicates and keeps the order of first appearance.
pub fn build_models_url_candidates(
    base_url: &str,
    is_full_url: bool,
    models_url_override: Option<&str>,
) -> Result<Vec<String>, String> {
    if let Some(raw) = models_url_override {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return Ok(vec![trimmed.to_string()]);
        }
    }

    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("Base URL is empty".to_string());
    }

    let mut candidates: Vec<String> = Vec::new();

    if is_full_url {
        if let Some(idx) = trimmed.find("/v1/") {
            candidates.push(format!("{}/v1/models", &trimmed[..idx]));
        } else if let Some(idx) = trimmed.rfind('/') {
            let root = &trimmed[..idx];
            if root.contains("://") && root.len() > root.find("://").unwrap() + 3 {
                candidates.push(format!("{root}/v1/models"));
            }
        }
        if candidates.is_empty() {
            return Err("Cannot derive models endpoint from full URL".to_string());
        }
        return Ok(candidates);
    }

    // When the baseURL already ends with a version segment /v{N} (such as `/v1` or Zhipu's
    // `/api/coding/paas/v4`), the models endpoint by OpenAI convention is `{base}/models`, and `/v1` must not
    // be added again (otherwise .../coding/paas/v4/v1/models → 404).
    if ends_with_version_segment(trimmed) {
        candidates.push(format!("{trimmed}/models"));
        // When the version segment is not /v1, the old /v1/models is kept as a second, fallback candidate (the
        // correct path already comes first).
        if !trimmed.ends_with("/v1") {
            candidates.push(format!("{trimmed}/v1/models"));
        }
    } else {
        candidates.push(format!("{trimmed}/v1/models"));
    }

    if let Some(stripped) = strip_compat_suffix(trimmed) {
        let root = stripped.trim_end_matches('/');
        if !root.is_empty() && root.contains("://") {
            candidates.push(format!("{root}/v1/models"));
            candidates.push(format!("{root}/models"));
            // Alibaba Cloud Bailian / Qwen Token Plan: the `/apps/anthropic` entry point does not serve
            // /v1/models; the model list is only under the OpenAI-compatible path `/compatible-mode/v1/models`.
            if trimmed.ends_with("/apps/anthropic") {
                candidates.push(format!("{root}/compatible-mode/v1/models"));
            }
        }
    }

    // There are at most 4 candidates, so a linear scan is enough to remove duplicates; a HashSet is not worth it.
    let mut unique: Vec<String> = Vec::with_capacity(candidates.len());
    for url in candidates {
        if !unique.iter().any(|u| u == &url) {
            unique.push(url);
        }
    }

    Ok(unique)
}

/// Truncates the response body to [`ERROR_BODY_MAX_CHARS`] characters, so that an HTML 404 page does not
/// fill the error string.
fn truncate_body(body: String) -> String {
    if body.chars().count() <= ERROR_BODY_MAX_CHARS {
        body
    } else {
        let mut s: String = body.chars().take(ERROR_BODY_MAX_CHARS).collect();
        s.push('…');
        s
    }
}

/// If the baseURL ends with any known compatibility sub-path, returns what is left after stripping it;
/// otherwise `None`.
///
/// Relies on [`KNOWN_COMPAT_SUFFIXES`] being in descending order of length, so that the longest suffix is
/// matched first (otherwise `/anthropic` would match too early in the `/api/anthropic` case).
fn strip_compat_suffix(base_url: &str) -> Option<&str> {
    for suffix in KNOWN_COMPAT_SUFFIXES {
        if base_url.ends_with(*suffix) {
            return Some(&base_url[..base_url.len() - suffix.len()]);
        }
    }
    None
}

/// Tells whether the baseURL ends with an OpenAI-style version segment `/v{N}` (`N` being one or more digits),
/// for example `/v1` or `.../paas/v4`. Such a URL already has the version in its path, so the models endpoint
/// is `{base}/models` and `/v1` must not be added again (Zhipu's Coding Plan is `.../coding/paas/v4`).
fn ends_with_version_segment(url: &str) -> bool {
    let last = url.rsplit('/').next().unwrap_or("");
    last.strip_prefix('v')
        .is_some_and(|digits| !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()))
}

/// Minimum length for a known secret to take part in substring redaction: a value that is too short (such as
/// "api") would, as a substring, hit unrelated text, so only values that are long enough to be almost
/// certainly not an ordinary word are replaced.
const MIN_KNOWN_SECRET_LEN: usize = 8;

/// The only primitive for redacting secrets: replaces every occurrence in the string of a secret value that
/// we actually hold with [REDACTED]. It makes no guess about what "looks like a secret" by its shape; it hides
/// only known values, so it is bounded by nature and does not damage ordinary paths.
fn redact_known_secrets(text: &str, known_secrets: &[String]) -> String {
    redact_known_secrets_with_min_length(text, known_secrets, MIN_KNOWN_SECRET_LEN)
}

/// Exact-value redaction for user-visible error text. Unlike URL logging, a
/// short known credential must still be hidden because the result reaches the
/// UI rather than a diagnostic-only path.
fn redact_known_secrets_strict(text: &str, known_secrets: &[String]) -> String {
    redact_known_secrets_with_min_length(text, known_secrets, 1)
}

fn redact_known_secrets_with_min_length(
    text: &str,
    known_secrets: &[String],
    minimum_chars: usize,
) -> String {
    let mut output = text.to_string();
    for secret in known_secrets {
        if secret.chars().count() >= minimum_chars {
            output = output.replace(secret.as_str(), "[REDACTED]");
        }
    }
    output
}

/// Strips the userinfo from a bare authority with no scheme (such as `user:pass@host/path`): the part before
/// `@` is treated as credentials only when the `@` comes before the first `/`.
fn strip_bare_userinfo(input: &str) -> &str {
    let authority_end = input.find('/').unwrap_or(input.len());
    match input[..authority_end].rfind('@') {
        Some(at) => &input[at + 1..],
        None => input,
    }
}

/// Redacts a URL for the log: strips the userinfo (user:pass@) and the whole query/fragment, keeps
/// scheme/host/port/path for diagnosis (for example a 404 caused by a wrong path in base_url), and finally
/// wipes known secret values.
fn redact_url_for_log_with_secrets(url_str: &str, known_secrets: &[String]) -> String {
    let scheme_relative = url_str.starts_with("//");
    let parsed = if scheme_relative {
        url::Url::parse(&format!("https:{url_str}"))
    } else {
        url::Url::parse(url_str)
    };

    let sanitized = match parsed {
        Ok(mut url) if url.has_host() => {
            let _ = url.set_username("");
            let _ = url.set_password(None);
            url.set_query(None);
            url.set_fragment(None);
            let rendered = url.as_str();
            if scheme_relative {
                rendered
                    .strip_prefix("https:")
                    .unwrap_or(rendered)
                    .to_string()
            } else {
                rendered.to_string()
            }
        }
        _ => {
            // Parsing failed (a relative path, an invalid URL with bare userinfo, and so on): drop the
            // query/fragment, strip the userinfo as far as possible, and keep the rest as it is.
            let without_tail = url_str.split(['?', '#']).next().unwrap_or(url_str);
            strip_bare_userinfo(without_tail).to_string()
        }
    };

    redact_known_secrets(&sanitized, known_secrets)
}

/// Parses the provider-level custom User-Agent string (the single source of truth).
///
/// Three paths share the same rule: forwarding (forwarder), the stream check (stream_check) and fetching the
/// model list (model_fetch). This avoids the inconsistency of one path using the UA while another does not, or
/// reports an error.
///
/// Validity is decided by `http::HeaderValue::from_str` **byte by byte** (`b >= 32 && b != 127 || b == '\t'`),
/// exactly as in the front end's `src/lib/userAgent.ts::isValidUserAgentHeader`:
/// - `Ok(None)`: not set, or whitespace only (empty after trim).
/// - `Ok(Some(hv))`: valid. Tabs, visible ASCII (0x20–0x7E) and any non-ASCII character (all of its UTF-8
///   bytes are ≥ 0x80) are valid.
/// - `Err(_)`: only when it contains a control character: 0x00–0x1F other than `\t` (line breaks included),
///   or 0x7F (DEL).
///
/// How an invalid value is handled: all three runtime paths **ignore it silently** (`.ok().flatten()`; one
/// path must never report an error while another lets the value through), and the front end shows a
/// non-blocking hint at the input box. For now saving is **not blocked**: paths that are not forms, such as
/// deeplink import, should be lenient, and silently ignoring the value at runtime is the safety net.
fn parse_custom_user_agent(raw: Option<&str>) -> Result<Option<HeaderValue>, InvalidHeaderValue> {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        Some(ua) => HeaderValue::from_str(ua).map(Some),
        None => Ok(None),
    }
}

/// The models a source lists, for the form that adds a key (the old `fetch_models_for_config` command, with its
/// arguments). An exact `models_url` is used as given; otherwise the candidates made from the base address are
/// tried in turn.
pub async fn fetch_models_for_config(
    base_url: String,
    api_key: String,
    is_full_url: Option<bool>,
    models_url: Option<String>,
    custom_user_agent: Option<String>,
    api_format: Option<String>,
    request_headers: Option<BTreeMap<String, String>>,
) -> Result<Vec<FetchedModel>, String> {
    // a User-Agent that is not a valid header is left out: the models are still asked for
    let user_agent = parse_custom_user_agent(custom_user_agent.as_deref())
        .ok()
        .flatten();
    fetch_models(
        &base_url,
        &api_key,
        is_full_url.unwrap_or(false),
        models_url.as_deref(),
        user_agent,
        api_format.as_deref(),
        request_headers.as_ref(),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_fetch_headers_follow_pi_api_format() {
        let anthropic =
            build_model_fetch_headers("anthropic-key", Some("anthropic-messages"), None, None)
                .unwrap();
        assert_eq!(anthropic["x-api-key"], "anthropic-key");
        assert!(!anthropic.contains_key(AUTHORIZATION));

        let google =
            build_model_fetch_headers("google-key", Some("google-generative-ai"), None, None)
                .unwrap();
        assert_eq!(google["x-goog-api-key"], "google-key");
        assert!(!google.contains_key(AUTHORIZATION));

        let openai =
            build_model_fetch_headers("openai-key", Some("openai-responses"), None, None).unwrap();
        assert_eq!(openai[AUTHORIZATION], "Bearer openai-key");
    }

    #[test]
    fn model_fetch_headers_allow_validated_header_only_auth_and_overrides() {
        let custom = BTreeMap::from([
            ("Authorization".to_string(), "Token literal".to_string()),
            ("X-Tenant".to_string(), "tenant-a".to_string()),
        ]);
        let headers =
            build_model_fetch_headers("", Some("openai-completions"), None, Some(&custom)).unwrap();
        assert_eq!(headers[AUTHORIZATION], "Token literal");
        assert_eq!(headers["x-tenant"], "tenant-a");

        let override_default =
            BTreeMap::from([("x-api-key".to_string(), "header-managed-key".to_string())]);
        let headers = build_model_fetch_headers(
            "provider-key",
            Some("anthropic-messages"),
            None,
            Some(&override_default),
        )
        .unwrap();
        assert_eq!(headers["x-api-key"], "header-managed-key");
    }

    #[test]
    fn model_fetch_headers_reject_invalid_or_missing_credentials() {
        assert!(build_model_fetch_headers("", None, None, None).is_err());
        let invalid = BTreeMap::from([("bad header".to_string(), "literal-value".to_string())]);
        assert!(build_model_fetch_headers("", None, None, Some(&invalid)).is_err());
    }

    #[test]
    fn model_fetch_error_body_redacts_known_header_credentials() {
        let secrets = vec![
            "short".to_string(),
            "Bearer literal-header-secret".to_string(),
        ];
        let body = redact_model_fetch_error_body(
            "invalid short / Bearer literal-header-secret".to_string(),
            &secrets,
        );
        assert_eq!(body, "invalid [REDACTED] / [REDACTED]");
    }

    #[test]
    fn test_candidates_plain_root() {
        let c = build_models_url_candidates("https://api.siliconflow.cn", false, None).unwrap();
        assert_eq!(c, vec!["https://api.siliconflow.cn/v1/models"]);
    }

    #[test]
    fn test_candidates_trailing_slash() {
        let c = build_models_url_candidates("https://api.example.com/", false, None).unwrap();
        assert_eq!(c, vec!["https://api.example.com/v1/models"]);
    }

    #[test]
    fn test_candidates_with_v1() {
        let c = build_models_url_candidates("https://api.example.com/v1", false, None).unwrap();
        assert_eq!(c, vec!["https://api.example.com/v1/models"]);
    }

    #[test]
    fn test_candidates_zhipu_coding_paas_v4() {
        // The Zhipu Coding Plan endpoint ends with the version segment /v4: the models endpoint is
        // {base}/models, and the correct path must come before .../v4/v1/models (404).
        let c =
            build_models_url_candidates("https://open.bigmodel.cn/api/coding/paas/v4", false, None)
                .unwrap();
        assert_eq!(
            c,
            vec![
                "https://open.bigmodel.cn/api/coding/paas/v4/models",
                "https://open.bigmodel.cn/api/coding/paas/v4/v1/models",
            ]
        );
    }

    #[test]
    fn test_candidates_zai_coding_paas_v4() {
        let c = build_models_url_candidates("https://api.z.ai/api/coding/paas/v4", false, None)
            .unwrap();
        assert_eq!(
            c,
            vec![
                "https://api.z.ai/api/coding/paas/v4/models",
                "https://api.z.ai/api/coding/paas/v4/v1/models",
            ]
        );
    }

    #[test]
    fn test_ends_with_version_segment() {
        assert!(ends_with_version_segment("https://x.com/v1"));
        assert!(ends_with_version_segment(
            "https://open.bigmodel.cn/api/coding/paas/v4"
        ));
        assert!(ends_with_version_segment("https://x.com/v10"));
        assert!(!ends_with_version_segment("https://x.com/api"));
        assert!(!ends_with_version_segment("https://x.com/vX"));
        assert!(!ends_with_version_segment("https://x.com/models"));
        assert!(!ends_with_version_segment("https://api.siliconflow.cn"));
    }

    #[test]
    fn test_candidates_full_url() {
        let c = build_models_url_candidates(
            "https://proxy.example.com/v1/chat/completions",
            true,
            None,
        )
        .unwrap();
        assert_eq!(c, vec!["https://proxy.example.com/v1/models"]);
    }

    #[test]
    fn test_candidates_empty() {
        assert!(build_models_url_candidates("", false, None).is_err());
    }

    #[test]
    fn test_candidates_override_returns_single() {
        let c = build_models_url_candidates(
            "https://api.deepseek.com/anthropic",
            false,
            Some("https://api.deepseek.com/models"),
        )
        .unwrap();
        assert_eq!(c, vec!["https://api.deepseek.com/models"]);
    }

    #[test]
    fn test_candidates_override_empty_falls_through() {
        let c =
            build_models_url_candidates("https://api.siliconflow.cn", false, Some("   ")).unwrap();
        assert_eq!(c, vec!["https://api.siliconflow.cn/v1/models"]);
    }

    #[test]
    fn test_candidates_deepseek_strip_anthropic() {
        let c =
            build_models_url_candidates("https://api.deepseek.com/anthropic", false, None).unwrap();
        assert_eq!(
            c,
            vec![
                "https://api.deepseek.com/anthropic/v1/models",
                "https://api.deepseek.com/v1/models",
                "https://api.deepseek.com/models",
            ]
        );
    }

    #[test]
    fn test_candidates_zhipu_strip_api_anthropic() {
        let c = build_models_url_candidates("https://open.bigmodel.cn/api/anthropic", false, None)
            .unwrap();
        assert_eq!(
            c,
            vec![
                "https://open.bigmodel.cn/api/anthropic/v1/models",
                "https://open.bigmodel.cn/v1/models",
                "https://open.bigmodel.cn/models",
            ]
        );
    }

    #[test]
    fn test_candidates_bailian_strip_apps_anthropic() {
        let c = build_models_url_candidates(
            "https://dashscope.aliyuncs.com/apps/anthropic",
            false,
            None,
        )
        .unwrap();
        assert_eq!(
            c,
            vec![
                "https://dashscope.aliyuncs.com/apps/anthropic/v1/models",
                "https://dashscope.aliyuncs.com/v1/models",
                "https://dashscope.aliyuncs.com/models",
                "https://dashscope.aliyuncs.com/compatible-mode/v1/models",
            ]
        );
    }

    #[test]
    fn test_candidates_qianwen_token_plan_compatible_mode() {
        let c = build_models_url_candidates(
            "https://token-plan.maas.qianwenaiapi.com/apps/anthropic/",
            false,
            None,
        )
        .unwrap();
        assert_eq!(
            c.last().map(String::as_str),
            Some("https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1/models")
        );
    }

    #[test]
    fn test_candidates_plain_anthropic_suffix_skips_compatible_mode() {
        let c =
            build_models_url_candidates("https://api.example.com/anthropic", false, None).unwrap();
        assert!(!c.iter().any(|u| u.contains("compatible-mode")));
    }

    #[test]
    fn test_candidates_stepfun_strip_step_plan() {
        let c =
            build_models_url_candidates("https://api.stepfun.com/step_plan", false, None).unwrap();
        assert_eq!(
            c,
            vec![
                "https://api.stepfun.com/step_plan/v1/models",
                "https://api.stepfun.com/v1/models",
                "https://api.stepfun.com/models",
            ]
        );
    }

    #[test]
    fn test_candidates_doubao_strip_api_coding() {
        let c = build_models_url_candidates(
            "https://ark.cn-beijing.volces.com/api/coding",
            false,
            None,
        )
        .unwrap();
        assert_eq!(
            c,
            vec![
                "https://ark.cn-beijing.volces.com/api/coding/v1/models",
                "https://ark.cn-beijing.volces.com/v1/models",
                "https://ark.cn-beijing.volces.com/models",
            ]
        );
    }

    #[test]
    fn test_candidates_rightcode_strip_claude() {
        let c = build_models_url_candidates("https://www.right.codes/claude", false, None).unwrap();
        assert_eq!(
            c,
            vec![
                "https://www.right.codes/claude/v1/models",
                "https://www.right.codes/v1/models",
                "https://www.right.codes/models",
            ]
        );
    }

    #[test]
    fn test_candidates_longer_suffix_wins() {
        // When the baseURL ends with /api/anthropic, the whole /api/anthropic should be stripped, not just
        // /anthropic (which would leave a broken https://.../api root).
        let c = build_models_url_candidates("https://api.z.ai/api/anthropic", false, None).unwrap();
        assert_eq!(
            c,
            vec![
                "https://api.z.ai/api/anthropic/v1/models",
                "https://api.z.ai/v1/models",
                "https://api.z.ai/models",
            ]
        );
    }

    #[test]
    fn test_candidates_no_suffix_no_strip() {
        let c = build_models_url_candidates("https://openrouter.ai/api", false, None).unwrap();
        assert_eq!(c, vec!["https://openrouter.ai/api/v1/models"]);
    }

    #[test]
    fn test_candidates_deduplicate() {
        // A made-up case: the baseURL is just "scheme://host", with no sub-path to strip, so there should be only
        // one candidate.
        let c = build_models_url_candidates("https://host.example.com", false, None).unwrap();
        assert_eq!(c.len(), 1);
    }

    #[test]
    fn test_parse_response() {
        let json = r#"{"object":"list","data":[{"id":"gpt-4","object":"model","owned_by":"openai"},{"id":"claude-3-sonnet","object":"model","owned_by":"anthropic"}]}"#;
        let resp: ModelsResponse = serde_json::from_str(json).unwrap();
        let data = resp.data.unwrap();
        assert_eq!(data.len(), 2);
        assert_eq!(data[0].id, "gpt-4");
        assert_eq!(data[0].owned_by.as_deref(), Some("openai"));
        assert_eq!(data[1].id, "claude-3-sonnet");
    }

    #[test]
    fn test_parse_response_no_owned_by() {
        let json = r#"{"object":"list","data":[{"id":"my-model","object":"model"}]}"#;
        let resp: ModelsResponse = serde_json::from_str(json).unwrap();
        let data = resp.data.unwrap();
        assert_eq!(data[0].id, "my-model");
        assert!(data[0].owned_by.is_none());
    }

    #[test]
    fn test_parse_response_empty_data() {
        let json = r#"{"object":"list","data":[]}"#;
        let resp: ModelsResponse = serde_json::from_str(json).unwrap();
        assert!(resp.data.unwrap().is_empty());
    }

    #[test]
    fn test_parse_response_with_non_zhipu_models_field() {
        // Regression test for #7593: some providers' /models responses carry a top-level `models` field besides
        // the standard `data` (its entries are OpenAI-style {id, ...}, with no slug). Deserializing the whole
        // response should not fail because of it.
        let json = r#"{
            "data": [
                {"id": "model-a", "name": "model-a", "max_tokens": 32000, "context_window": 400000},
                {"id": "model-b", "name": "model-b", "max_tokens": 32000, "context_window": 1000000}
            ],
            "models": [
                {"id": "model-a", "name": "model-a", "max_tokens": 32000, "context_window": 400000},
                {"id": "model-b", "name": "model-b", "max_tokens": 32000, "context_window": 1000000}
            ],
            "success": true
        }"#;
        let resp: ModelsResponse = serde_json::from_str(json).unwrap();
        let data = resp.data.unwrap();
        assert_eq!(data.len(), 2);
        assert_eq!(data[0].id, "model-a");
        assert_eq!(data[1].id, "model-b");
    }

    #[test]
    fn agy_google_model_catalog_keeps_other_protocol_ids() {
        let models = catalog_model_ids(Some(serde_json::json!([
            {"name":"models/gemini-test"}, {"id":"models/custom-id"},
            {"slug":"slug","name":"models/ignored"}, {"name":"Display name"}
        ])));
        assert_eq!(models, ["gemini-test", "models/custom-id", "slug"]);
    }

    #[test]
    fn test_catalog_model_ids_slug_then_id() {
        // Parsing `models` entries: slug first, falling back to id; an entry with neither is skipped.
        let json = r#"{"models": [
            {"slug": "glm-4.7"},
            {"id": "openai-shaped"},
            {"name": "neither-slug-nor-id"},
            {}
        ]}"#;
        let resp: ModelsResponse = serde_json::from_str(json).unwrap();
        let ids = catalog_model_ids(resp.models);
        assert_eq!(
            ids,
            vec!["glm-4.7".to_string(), "openai-shaped".to_string()]
        );
    }

    #[test]
    fn test_parse_response_tolerates_any_models_shape() {
        // #7593: when data is valid, a models of any shape must not make the whole parse fail.
        for models in [
            r#"["a","b"]"#,
            r#"{"count":1}"#,
            "2",
            r#"[{"slug":"glm","id":123}]"#,
            r#"[{"slug":1}]"#,
        ] {
            let json = format!(r#"{{"data":[{{"id":"model-a"}}],"models":{models}}}"#);
            let resp: ModelsResponse = serde_json::from_str(&json).unwrap();
            assert_eq!(resp.data.unwrap()[0].id, "model-a");
        }
        // Without data: a non-string id is skipped and the slug still works.
        let resp: ModelsResponse =
            serde_json::from_str(r#"{"models":[{"slug":"glm","id":123}]}"#).unwrap();
        assert_eq!(catalog_model_ids(resp.models), vec!["glm".to_string()]);
    }

    type Heads = std::sync::Arc<std::sync::Mutex<Vec<String>>>;

    /// A local HTTP server that answers each request with `answer(path)` and keeps the head of each request it got.
    fn serve(answer: impl Fn(&str) -> String + Send + 'static) -> (String, Heads) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let heads = Heads::default();
        let seen = heads.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let mut head = Vec::new();
                let mut buf = [0u8; 1024];
                while !head.ends_with(b"\r\n\r\n") {
                    match stream.read(&mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => head.extend_from_slice(&buf[..n]),
                    }
                }
                let head = String::from_utf8_lossy(&head).to_string();
                let path = head.split_whitespace().nth(1).unwrap_or("/").to_string();
                seen.lock().unwrap().push(head);
                let _ = stream.write_all(answer(&path).as_bytes());
            }
        });
        (origin, heads)
    }

    fn redirect_to(location: &str) -> String {
        format!(
            "HTTP/1.1 307 Temporary Redirect\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        )
    }

    fn models_answer() -> String {
        let body = r#"{"data":[{"id":"m1"}]}"#;
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    }

    #[tokio::test]
    async fn a_key_in_a_header_of_its_own_is_not_carried_to_another_site() {
        let (elsewhere, reached) = serve(|_| models_answer());
        // this computer under another name is another host to the client
        let target = format!("{}/v1/models", elsewhere.replace("127.0.0.1", "localhost"));
        let to = target.clone();
        let (source, asked) = serve(move |_| redirect_to(&to));
        let headers = BTreeMap::from([("X-Tenant-Key".to_string(), "tenant-secret".to_string())]);

        let err = fetch_models(
            &source,
            "source-key",
            false,
            None,
            None,
            Some("anthropic-messages"),
            Some(&headers),
        )
        .await
        .unwrap_err();

        assert!(err.contains(&target), "the error names where it led: {err}");
        assert!(
            !err.contains("source-key") && !err.contains("tenant-secret"),
            "{err}"
        );
        let asked = asked.lock().unwrap();
        assert!(asked[0].contains("x-api-key: source-key"), "{}", asked[0]);
        assert!(
            reached.lock().unwrap().is_empty(),
            "the other site was asked"
        );
    }

    #[tokio::test]
    async fn a_redirect_on_the_same_host_is_followed_with_the_key_headers() {
        let (other_port, reached) = serve(|_| models_answer());
        let target = format!("{other_port}/models/");
        // a new path on the source itself, then another port of the same host, with a trailing slash
        let (source, _) = serve(move |path| match path {
            "/v1/models" => redirect_to("/list"),
            _ => redirect_to(&target),
        });
        let headers = BTreeMap::from([("x-api-key".to_string(), "header-key".to_string())]);

        let models = fetch_models(
            &source,
            "bearer-key",
            false,
            None,
            None,
            None,
            Some(&headers),
        )
        .await
        .unwrap();

        assert_eq!(
            models.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            ["m1"]
        );
        let reached = reached.lock().unwrap();
        let head = reached[0].to_ascii_lowercase();
        assert!(head.starts_with("get /models/ "), "{head}");
        assert!(head.contains("x-api-key: header-key"), "{head}");
        // the standard header keeps reqwest's own rule: another port takes it off
        assert!(!head.contains("authorization:"), "{head}");
    }

    #[tokio::test]
    async fn a_redirect_to_another_site_still_lets_the_next_candidate_answer() {
        let (elsewhere, reached) = serve(|_| models_answer());
        let to = format!("{}/v1/models", elsewhere.replace("127.0.0.1", "localhost"));
        let (source, _) = serve(move |path| match path {
            "/anthropic/v1/models" => redirect_to(&to),
            "/v1/models" => models_answer(),
            _ => "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_string(),
        });

        let models = fetch_models(
            &format!("{source}/anthropic"),
            "source-key",
            false,
            None,
            None,
            Some("anthropic-messages"),
            None,
        )
        .await
        .unwrap();

        assert_eq!(
            models.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            ["m1"]
        );
        assert!(
            reached.lock().unwrap().is_empty(),
            "the other site was asked"
        );
    }
}
