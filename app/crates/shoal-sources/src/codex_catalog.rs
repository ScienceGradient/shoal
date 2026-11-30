//! The model catalog Codex is handed for one launch on a card: the card's own models (or the one it names), each
//! as an entry Codex can load. An OpenAI model keeps Codex's own entry for it, a vendor that publishes a catalog for
//! Codex keeps the vendor's, and anything else is built on a template bundled here.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

#[cfg(not(test))]
use once_cell::sync::OnceCell;
use serde_json::{json, Value};

use shoal_base::config::get_home_dir;
use shoal_base::error::AppError;

use crate::card::Provider;
use crate::codex_project::is_codex_official_provider;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

/// Image-input capability shared by Codex catalog generation and proxy request
/// rectification.
///
/// `Unknown` is intentionally distinct from `Supported`: callers may choose
/// different execution policies without duplicating the model-name registry.
/// The Codex catalog treats unknown models as image-capable (fail open), while
/// the media rectifier leaves their request bodies untouched.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ImageInputCapability {
    Supported,
    Unsupported,
    Unknown,
}

/// Resolve image-input capability from an explicit declaration first, then the
/// confirmed text-only model registry when the caller enables registry lookup.
pub(crate) fn resolve_image_input_capability(
    model: &str,
    declared_support: Option<bool>,
    use_confirmed_registry: bool,
) -> ImageInputCapability {
    match declared_support {
        Some(true) => ImageInputCapability::Supported,
        Some(false) => ImageInputCapability::Unsupported,
        None if use_confirmed_registry && is_confirmed_text_only_model(model) => {
            ImageInputCapability::Unsupported
        }
        None => ImageInputCapability::Unknown,
    }
}

/// Convert a catalog row's explicit modality list into the shared capability
/// representation, falling back to the text-only registry when omitted.
pub(crate) fn image_input_capability_from_modalities(
    model: &str,
    modalities: Option<&[String]>,
) -> ImageInputCapability {
    let declared_support = modalities.map(|items| {
        items
            .iter()
            .any(|item| item.trim().eq_ignore_ascii_case("image"))
    });
    resolve_image_input_capability(model, declared_support, true)
}

/// Models that Shoal Workbench is willing to advertise to clients as text-only.
///
/// This registry is deliberately exact and fail-open. A new suffix is not
/// inherited automatically: it remains image-capable until its capability is
/// confirmed, preventing a future `-vision`/`-vl` variant from being blocked by
/// the Codex client before a request can reach the proxy.
pub(crate) fn is_confirmed_text_only_model(model: &str) -> bool {
    let normalized = normalize_model_id(model);
    let tail = normalized.rsplit('/').next().unwrap_or(normalized.as_str());

    const CONFIRMED_TAILS: &[&str] = &[
        "ark-code-latest",
        "deepseek-chat",
        "deepseek-reasoner",
        // `deepseek-v4-flash` is intentionally absent: it is a legacy alias the
        // vendor still accepts and routes to the vision-capable `deepseek-flash`
        // (api-docs.deepseek.com/guides/vision), so it must fail open.
        // `deepseek-v4-pro` likewise stays out of this global registry: the
        // official API continues serving V4 Pro after September 14, 2026
        // (api-docs.deepseek.com), but hosted aliases can differ. First-party
        // presets declare text-only explicitly; unknown gateways fail open.
        // `deepseek-v4-flash-0731` is OpenRouter's dated alias for the
        // 2026-07-31 Flash release, still listed there as text-only; it is not
        // one of the legacy names the official API accepts. Keep this exact: a
        // future `-vision` / `-vl` sibling must fail open.
        "deepseek-v4-flash-0731",
        "glm-5.1",
        // Exact rather than prefix matching: GLM visual models use a `v`
        // suffix (for example glm-5.2v), which must remain image-capable.
        "glm-5.2",
        "glm-5.3",
        "kat-coder",
        "kat-coder-pro",
        "kat-coder-pro v1",
        "kat-coder-pro v2",
        "kat-coder-pro-v1",
        "kat-coder-pro-v2",
        "ling-2.5-1t",
        // Ant Ling ships vision as separate `-VL` models (Ling-3.0-flash-VL);
        // Ling-2.6-1T is text-only (developer.ant-ling.com model docs).
        "ling-2.6-1t",
        "longcat-2.0",
        "longcat-flash-chat",
        "minimax-m2.7",
        "minimax-m2.7-highspeed",
        "mimo-v2.5-pro",
        "qwen3-coder-480b",
        "qwen3-coder-480b-a35b-instruct",
        "qwen3-coder-flash",
        "qwen3-coder-next",
        "qwen3-coder-plus",
        "step-3.5-flash",
        "step-3.5-flash-2603",
        "us.deepseek.r1-v1",
    ];

    CONFIRMED_TAILS.contains(&tail)
}

fn normalize_model_id(value: &str) -> String {
    let mut normalized = value
        .trim()
        .trim_start_matches("models/")
        .trim()
        .to_ascii_lowercase();
    if let Some(stripped) = normalized.strip_suffix(crate::claude::ONE_M_CONTEXT_MARKER) {
        normalized = stripped.trim().to_string();
    }
    normalized
}

/// Native `/responses` gateways whose first-party models do NOT support the Codex
/// `web_search` hosted tool. A BLACKLIST (default-on): everything not listed keeps
/// Codex's default, so relays/aggregators fronting real GPT — and any unknown
/// provider — are never touched. This avoids a whitelist's dangerous failure mode
/// (a fragile "is this GPT?" heuristic wrongly keeping web_search ON → hard 400);
/// the blacklist's failure mode is the safe, recoverable one (a not-yet-listed
/// broken gateway errors once → add it here).
///
/// Matched two ways so an aggregator (e.g. SiliconFlow) fronting these vendors'
/// models is also caught:
/// - `base_url` host substring, and
/// - the model id's brand prefix (after stripping any `vendor/` path segment).
///
/// Verified 2026-06-28 doc audit — reject: MiMo (hard 400), LongCat (official
/// config ships `web_search = "disabled"`), MiniMax (tool-type enum `['function']`
/// only), and Qwen3-Coder models (Bailian marks built-in tools unsupported for
/// the coder series). Deliberately NOT listed by host: Volcengine Ark Doubao, general
/// Alibaba Bailian Qwen models that support built-in web_search, and GPT-native relays.
const CODEX_WEB_SEARCH_REJECT_HOSTS: &[&str] = &[
    "xiaomimimo.com", // Xiaomi MiMo (api.xiaomimimo.com, token-plan-cn.xiaomimimo.com)
    "longcat.chat",   // Meituan LongCat (api.longcat.chat)
    "minimax.io",     // MiniMax global (api.minimax.io)
    "minimax.cn",     // MiniMax CN (current official endpoint)
    "minimaxi.com",   // MiniMax CN (legacy endpoint)
    // StepFun Responses API currently supports only `function` tools:
    // platform.stepfun.com/docs/zh/api-reference/responses/responses-create
    "stepfun.com",
    "stepfun.ai",
    // Conservative (unverified, not a confirmed reject): Baidu Qianfan's
    // pay-as-you-go Responses guide documents only `function` / `mcp` tools
    // (cloud.baidu.com/doc/qianfan-docs/s/4mi400l1m). Host-exact; Qianfan's
    // Chat plans on the same domain are ProxyChat and never consult this list.
    "qianfan.baidubce.com",
    // Conservative (unverified): iFlytek Astron Coding Plan fronts third-party
    // models behind one Responses gateway with no documented hosted-tool
    // support (www.xfyun.cn/doc/spark/CodingPlan.html).
    "xf-yun.com",
    // Zhipu GLM CN / global (open.bigmodel.cn, api.z.ai): the native Responses
    // gateway's tool-type enum is `function | web_search_preview |
    // code_interpreter | mcp` (verbatim from the #6944 400 body) — Codex's
    // `web_search` hosted tool is not in it. Matched on host labels (see
    // `codex_url_host_matches_any`), so `xyz.ai` never collides with `z.ai`.
    "bigmodel.cn",
    "z.ai",
];

/// Brand prefixes of models whose native gateways reject `web_search`, matched
/// against the model id's last `/`-segment so aggregator ids like
/// `MiniMaxAI/MiniMax-M3` are caught. Exact brand names (not a fuzzy heuristic),
/// so a supporting gateway is never wrongly matched.
const CODEX_WEB_SEARCH_REJECT_MODEL_PREFIXES: &[&str] =
    &["mimo", "longcat", "minimax", "qwen3-coder", "glm"];

/// Host component of a base URL (or a bare host), lowercased, without scheme,
/// userinfo, port, path or query. Tolerates the loose forms users paste into
/// the provider form (`example.com`, `https://user@Example.com:8443/v1`).
pub(crate) fn codex_url_host(url_or_host: &str) -> String {
    let trimmed = url_or_host.trim();
    let rest = trimmed
        .split_once("://")
        .map_or(trimmed, |(_scheme, rest)| rest);
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host_port = authority.rsplit('@').next().unwrap_or(authority);
    let host = if let Some(ipv6) = host_port.strip_prefix('[') {
        ipv6.split(']').next().unwrap_or(ipv6)
    } else {
        host_port.split(':').next().unwrap_or(host_port)
    };
    host.trim_end_matches('.').to_ascii_lowercase()
}

/// Whether the URL's host IS one of `hosts` or a subdomain of it, matched on
/// DNS label boundaries. Vendor host lists must go through this rather than a
/// substring `contains`: a 4-char entry like `z.ai` would otherwise also match
/// `api.xyz.ai` / `viz.ai` and silently push an unrelated provider onto a
/// vendor-specific code path.
pub(crate) fn codex_url_host_matches_any(url_or_host: &str, hosts: &[&str]) -> bool {
    let host = codex_url_host(url_or_host);
    if host.is_empty() {
        return false;
    }
    hosts.iter().any(|candidate| {
        let candidate = candidate.trim_start_matches('.').to_ascii_lowercase();
        host == candidate || host.ends_with(&format!(".{candidate}"))
    })
}

/// Top-level `model` id from a Codex `config.toml`.
fn codex_top_level_model(config_text: &str) -> Option<String> {
    let doc = config_text.parse::<toml::Value>().ok()?;
    doc.get("model")
        .and_then(|value| value.as_str())
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

/// Whether a native `/responses` provider's gateway is known to reject the Codex
/// `web_search` hosted tool — by `base_url` host OR by the active model's brand
/// (so an aggregator fronting a reject vendor's model is caught too). Driven by
/// the live `config.toml`, so it applies to existing providers without a re-save.
pub(crate) fn codex_native_gateway_rejects_web_search(config_text: &str) -> bool {
    if let Some(base_url) = extract_codex_base_url(config_text) {
        if codex_url_host_matches_any(&base_url, CODEX_WEB_SEARCH_REJECT_HOSTS) {
            return true;
        }
    }
    codex_top_level_model(config_text).is_some_and(|model| codex_model_rejects_web_search(&model))
}

/// Whether `model`'s brand is on the reject list. Strips any aggregator
/// "vendor/" prefix first, e.g. "MiniMaxAI/MiniMax-M3" or "qwen/qwen3-coder-plus".
pub(crate) fn codex_model_rejects_web_search(model: &str) -> bool {
    let model = model.trim().to_ascii_lowercase();
    let model = model.rsplit('/').next().unwrap_or(model.as_str());
    CODEX_WEB_SEARCH_REJECT_MODEL_PREFIXES
        .iter()
        .any(|prefix| model.starts_with(prefix))
}

/// Which Codex tool surface the generated model catalog should target.
///
/// - `ProxyChat`: Shoal Workbench's proxy takes over and converts Responses<->Chat,
///   so the catalog keeps Codex's default tool set (incl. the freeform
///   `apply_patch` custom tool, which the proxy rewrites to a function tool).
/// - `NativeResponses`: Codex talks directly to a provider's native
///   `/responses` endpoint (no proxy). Such gateways (e.g. Xiaomi MiMo,
///   MiniMax) reject `type=="custom"` tools, so the catalog must suppress the
///   freeform `apply_patch` and rely on `shell_type="shell_command"` for edits.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodexCatalogToolProfile {
    ProxyChat,
    /// Copilot selects Responses or Chat per model, but both paths run through
    /// the local proxy. Keep proxy-compatible tools while disabling Codex's
    /// hosted web-search endpoint, which Copilot does not expose.
    Copilot,
    NativeResponses,
    /// Codex talks (through Shoal Workbench's proxy) to a native Anthropic Messages
    /// gateway. Like `NativeResponses` it must suppress Codex's freeform custom
    /// tools — the Responses→Anthropic transform keeps only `function` tools.
    /// Additionally the Codex `web_search` hosted tool is unusable on this path
    /// (the transform drops it), so it is always disabled — see
    /// `codex_disables_web_search`.
    Anthropic,
}

impl CodexCatalogToolProfile {
    /// Pick the catalog tool profile from a provider's `apiFormat` meta value.
    ///
    /// Prefer [`resolve_codex_catalog_tool_profile`],
    /// which also honors settings-level `apiFormat` and the TOML `wire_api` (matching
    /// the proxy router). This string-only mapping is the fallback for non-Anthropic
    /// cases.
    pub fn from_api_format(api_format: Option<&str>) -> Self {
        match api_format {
            Some("anthropic") => CodexCatalogToolProfile::Anthropic,
            // Native (direct) Responses gateways reject Codex's freeform custom
            // tools (apply_patch, etc.); strip them via the NativeResponses profile.
            Some("openai_responses") => CodexCatalogToolProfile::NativeResponses,
            _ => CodexCatalogToolProfile::ProxyChat,
        }
    }
}

/// Extract the upstream base URL from a Codex `config.toml` string.
///
/// Prefers the active `[model_providers.<model_provider>].base_url`, falling
/// back to a top-level `base_url`. Deliberately never reads a non-active
/// `[model_providers.*]` section — the frontend `extractCodexBaseUrl`
/// (`getRecoverableBaseUrlAssignments`) excludes those too, and a leftover
/// section unrelated to the active provider must not leak into `{{baseUrl}}`.
pub fn extract_codex_base_url(config_text: &str) -> Option<String> {
    let doc = config_text.parse::<toml::Value>().ok()?;

    if let Some(active_provider) = doc.get("model_provider").and_then(|v| v.as_str()) {
        if let Some(base_url) = doc
            .get("model_providers")
            .and_then(|providers| providers.get(active_provider))
            .and_then(|provider| provider.get("base_url"))
            .and_then(|v| v.as_str())
        {
            return Some(base_url.to_string());
        }
    }

    doc.get("base_url")
        .and_then(|v| v.as_str())
        .map(ToString::to_string)
}

fn parse_codex_positive_u64(value: Option<&Value>) -> Option<u64> {
    match value {
        Some(Value::Number(n)) => n.as_u64().filter(|v| *v > 0),
        Some(Value::String(s)) => s.trim().parse::<u64>().ok().filter(|v| *v > 0),
        _ => None,
    }
}

fn extract_codex_top_level_u64(config_text: &str, field: &str) -> Option<u64> {
    let doc = config_text.parse::<toml::Value>().ok()?;
    doc.get(field)
        .and_then(|value| value.as_integer())
        .and_then(|value| u64::try_from(value).ok())
        .filter(|value| *value > 0)
}

fn codex_catalog_input_modalities(
    model: &str,
    declared_modalities: Option<&[String]>,
) -> Vec<String> {
    let modalities = match image_input_capability_from_modalities(model, declared_modalities) {
        ImageInputCapability::Unsupported => &["text"][..],
        ImageInputCapability::Supported | ImageInputCapability::Unknown => &["text", "image"][..],
    };
    modalities.iter().map(|item| (*item).to_string()).collect()
}

/// Canonical reasoning effort levels Codex understands, with the same
/// descriptions the official gpt-5.5 template uses. `none` disables thinking.
const CODEX_REASONING_LEVEL_DESCRIPTIONS: &[(&str, &str)] = &[
    ("none", "Disable Thinking"),
    ("minimal", "Minimal reasoning"),
    ("low", "Fast responses with lighter reasoning"),
    (
        "medium",
        "Balances speed and reasoning depth for everyday tasks",
    ),
    ("high", "Greater reasoning depth for complex problems"),
    ("xhigh", "Extra high reasoning depth for complex problems"),
    ("max", "Maximum reasoning depth for the hardest problems"),
    ("ultra", "Ultra reasoning depth"),
];

fn codex_reasoning_level_description(effort: &str) -> Option<&'static str> {
    CODEX_REASONING_LEVEL_DESCRIPTIONS
        .iter()
        .find(|(candidate, _)| *candidate == effort)
        .map(|(_, description)| *description)
}

/// User-declared levels reduced to the canonical efforts Codex understands,
/// in canonical (lowest → highest) order regardless of declaration order.
/// Unknown efforts are dropped so a typo can never produce an entry Codex
/// would reject.
fn codex_canonical_efforts(levels: &[String]) -> Vec<&str> {
    CODEX_REASONING_LEVEL_DESCRIPTIONS
        .iter()
        .filter(|(effort, _)| levels.iter().any(|candidate| candidate == effort))
        .map(|(effort, _)| *effort)
        .collect()
}

/// Build a `supported_reasoning_levels` array from user-declared effort values.
fn codex_supported_reasoning_levels(levels: &[String]) -> Value {
    let entries: Vec<Value> = codex_canonical_efforts(levels)
        .into_iter()
        .map(|effort| {
            let description = codex_reasoning_level_description(effort)
                .expect("canonical effort always has a description");
            json!({ "effort": effort, "description": description })
        })
        .collect();
    json!(entries)
}

/// Apply a per-model reasoning-level override onto a catalog entry. Returns
/// true when the override was applied (so callers can skip further work).
/// `template_default` is the base entry's `default_reasoning_level` (from the
/// profile template or an official vendor entry) used as the fallback when the
/// user did not declare one explicitly.
fn apply_codex_reasoning_level_override(
    entry_obj: &mut serde_json::Map<String, Value>,
    template_default: Option<&str>,
    spec: &CodexCatalogModelSpec,
) -> bool {
    let Some(levels) = spec.reasoning_levels.as_deref() else {
        return false;
    };
    let canonical = codex_canonical_efforts(levels);
    if canonical.is_empty() {
        return false;
    }
    let supported = codex_supported_reasoning_levels(levels);
    entry_obj.insert("supported_reasoning_levels".to_string(), supported);

    // Default: explicit user value wins; otherwise keep the base default when
    // it is still supported; otherwise fall back to the highest supported
    // level in canonical order. All candidates are validated against the
    // canonical set so the default can never reference a dropped effort.
    let default_level = spec
        .default_reasoning_level
        .as_deref()
        .filter(|level| canonical.contains(level))
        .or_else(|| template_default.filter(|level| canonical.contains(level)))
        .or_else(|| canonical.last().copied());
    if let Some(default_level) = default_level {
        entry_obj.insert("default_reasoning_level".to_string(), json!(default_level));
    }
    true
}

fn codex_catalog_model_entry(
    template: &Value,
    spec: &CodexCatalogModelSpec,
    priority: usize,
    profile: CodexCatalogToolProfile,
    default_context_window: u64,
) -> Value {
    let mut entry = template.clone();
    let Some(entry_obj) = entry.as_object_mut() else {
        return json!({});
    };

    let display_name = spec.display_name.as_deref().unwrap_or(&spec.model);
    let context_window = spec.context_window.unwrap_or(default_context_window);
    entry_obj.insert("slug".to_string(), json!(spec.model));
    // Explicitly configured models must be listed even when the cached template is hidden.
    entry_obj.insert("visibility".to_string(), json!("list"));
    entry_obj.insert("display_name".to_string(), json!(display_name));
    entry_obj.insert("description".to_string(), json!(display_name));
    entry_obj.insert("context_window".to_string(), json!(context_window));
    entry_obj.insert("max_context_window".to_string(), json!(context_window));
    entry_obj.insert("priority".to_string(), json!(1000 + priority));
    entry_obj.insert("additional_speed_tiers".to_string(), json!([]));
    entry_obj.insert("service_tiers".to_string(), json!([]));
    entry_obj.insert("availability_nux".to_string(), Value::Null);
    entry_obj.insert("upgrade".to_string(), Value::Null);

    // Image support is a model capability, not a tool-profile capability.
    // Trust hidden preset metadata first, then the confirmed text-only registry;
    // every unknown model fails open so GPT/relay aliases are never declared
    // text-only merely because a template had a conservative default.
    entry_obj.insert(
        "input_modalities".to_string(),
        json!(codex_catalog_input_modalities(
            &spec.model,
            spec.input_modalities.as_deref(),
        )),
    );

    if !matches!(
        profile,
        CodexCatalogToolProfile::ProxyChat | CodexCatalogToolProfile::Copilot
    ) {
        // Native `/responses` and Anthropic gateways reject / drop Codex's freeform
        // `apply_patch` (type=="custom") tool. Strip any key that would make Codex
        // emit a custom/freeform tool, and rely on shell_type="shell_command" for
        // edits. Defensive even though the native template is already clean
        // (guards against template drift / an accidental classic-template clone).
        //
        // NOTE: `base_instructions` is NOT stripped — Codex's catalog parser
        // treats it as a REQUIRED field and refuses to load the file without
        // it ("missing field `base_instructions`"). The template carries a
        // neutral identity default; per-vendor official text overrides below.
        for key in [
            "apply_patch_tool_type",
            "web_search_tool_type",
            "tools",
            "model_messages",
        ] {
            entry_obj.remove(key);
        }
        entry_obj.insert("shell_type".to_string(), json!("shell_command"));

        if let Some(base_instructions) = spec
            .base_instructions
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            entry_obj.insert("base_instructions".to_string(), json!(base_instructions));
        }
        if let Some(parallel) = spec.supports_parallel_tool_calls {
            entry_obj.insert("supports_parallel_tool_calls".to_string(), json!(parallel));
        }
    }
    if profile == CodexCatalogToolProfile::Copilot {
        entry_obj.insert(
            "supports_parallel_tool_calls".to_string(),
            json!(spec.supports_parallel_tool_calls.unwrap_or(false)),
        );
    }

    if matches!(
        profile,
        CodexCatalogToolProfile::ProxyChat | CodexCatalogToolProfile::Copilot
    ) {
        // Codex's `original` image detail (full-resolution) is rejected by
        // strict Chat gateways with `400 invalid_request_error`, param
        // `messages.N.content`. Copilot can also select Chat per model, so
        // neither proxy profile may advertise it; Codex keeps to auto/high.
        entry_obj.insert("supports_image_detail_original".to_string(), json!(false));
    }

    // Per-model reasoning levels override the template's conservative
    // none/high default (e.g. a LiteLLM gateway serving a model that accepts
    // low/medium/high/xhigh/max). Applies to every profile.
    let template_default = template
        .get("default_reasoning_level")
        .and_then(|value| value.as_str());
    apply_codex_reasoning_level_override(entry_obj, template_default, spec);

    entry
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct CodexCatalogModelSpec {
    model: String,
    /// Explicit user value only. Entries fall back to the model id — except
    /// official vendor catalog entries, which keep the vendor's display name.
    display_name: Option<String>,
    /// Explicit user value only. Entries fall back to the config's
    /// `model_context_window` (or 128k) — except official vendor catalog
    /// entries, which keep the vendor's declared window.
    context_window: Option<u64>,
    /// Per-row override for `supports_parallel_tool_calls` on native and
    /// Anthropic profiles, and Copilot's conservative false default.
    supports_parallel_tool_calls: Option<bool>,
    /// Hidden per-row capability declaration from built-in provider metadata.
    /// When omitted, all catalog profiles consult the shared text-only model
    /// registry and otherwise default to `["text", "image"]`.
    input_modalities: Option<Vec<String>>,
    /// Per-row override for the native template's `base_instructions` (the
    /// model identity / system preamble). Carries each vendor's OFFICIAL value
    /// (e.g. MiMo "developed by Xiaomi", MiniMax "based on MiniMax-M3"); falls
    /// back to the template default when absent. Only consulted for
    /// `NativeResponses`.
    base_instructions: Option<String>,
    /// Per-row override for the generated catalog's `supported_reasoning_levels`
    /// (e.g. ["none", "low", "medium", "high", "xhigh", "max"]). When omitted
    /// the template's conservative default (none/high) is kept. Consulted for
    /// every profile; the vendor-catalog path applies it on top of the
    /// official entry.
    reasoning_levels: Option<Vec<String>>,
    /// Per-row override for the generated catalog's `default_reasoning_level`.
    /// Only meaningful together with `reasoning_levels`; when absent the
    /// template default is kept if it is still in the list, otherwise the last
    /// (highest) declared level wins.
    default_reasoning_level: Option<String>,
}

fn codex_catalog_model_specs(settings: &Value) -> Vec<CodexCatalogModelSpec> {
    let Some(models) = settings
        .get("modelCatalog")
        .and_then(|catalog| catalog.get("models"))
        .and_then(|models| models.as_array())
    else {
        return Vec::new();
    };

    let mut seen = std::collections::HashSet::new();
    let mut specs = Vec::new();

    for model_config in models {
        let Some(model) = model_config
            .get("model")
            .and_then(|value| value.as_str())
            .map(str::trim)
            .filter(|model| !model.is_empty())
        else {
            continue;
        };

        if !seen.insert(model.to_string()) {
            continue;
        }

        let display_name = model_config
            .get("displayName")
            .or_else(|| model_config.get("display_name"))
            .and_then(|value| value.as_str())
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_string);
        let context_window = parse_codex_positive_u64(
            model_config
                .get("contextWindow")
                .or_else(|| model_config.get("context_window")),
        );

        let supports_parallel_tool_calls = model_config
            .get("supportsParallelToolCalls")
            .or_else(|| model_config.get("supports_parallel_tool_calls"))
            .and_then(|value| value.as_bool());
        let input_modalities = model_config
            .get("inputModalities")
            .or_else(|| model_config.get("input_modalities"))
            .and_then(|value| value.as_array())
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| item.as_str())
                    .map(str::to_string)
                    .collect::<Vec<_>>()
            })
            .filter(|items| !items.is_empty());

        let base_instructions = model_config
            .get("baseInstructions")
            .or_else(|| model_config.get("base_instructions"))
            .and_then(|value| value.as_str())
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(str::to_string);

        let reasoning_levels = model_config
            .get("reasoningLevels")
            .or_else(|| model_config.get("reasoning_levels"))
            .and_then(|value| value.as_array())
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| item.as_str())
                    .map(str::trim)
                    .filter(|level| !level.is_empty())
                    .map(str::to_string)
                    .collect::<Vec<_>>()
            })
            .filter(|levels| !levels.is_empty());
        let default_reasoning_level = model_config
            .get("defaultReasoningLevel")
            .or_else(|| model_config.get("default_reasoning_level"))
            .and_then(|value| value.as_str())
            .map(str::trim)
            .filter(|level| !level.is_empty())
            .map(str::to_string);

        specs.push(CodexCatalogModelSpec {
            model: model.to_string(),
            display_name,
            context_window,
            supports_parallel_tool_calls,
            input_modalities,
            base_instructions,
            reasoning_levels,
            default_reasoning_level,
        });
    }

    specs
}

/// Fixed candidates for locating the `codex` CLI when it is not on the process
/// PATH (common in GUI apps launched outside a terminal).
const CODEX_CLI_FIXED_CANDIDATES: &[&str] = &[
    "codex",                                // PATH (all platforms)
    "/opt/homebrew/bin/codex",              // macOS Apple Silicon Homebrew
    "/usr/local/bin/codex",                 // macOS Intel Homebrew / Linux
    "/home/linuxbrew/.linuxbrew/bin/codex", // Linux Homebrew
];

/// Bundle names of the macOS desktop app, newest first. It was called Codex.app before the rename, and the
/// migration sometimes leaves both bundles in place (openai/codex#48052); ChatGPT.app is then the newer one.
const CODEX_DESKTOP_APP_BUNDLES: &[&str] = &["ChatGPT.app", "Codex.app"];

/// The Codex CLI that ships inside the bundle, newest layout first: `codex-cli/bin/codex` is a shim script that
/// points at `CodexCLI.app` in the same directory, and earlier versions put the binary directly at
/// `Resources/codex`. Someone who installed only the desktop app has no `codex` on PATH, so this CLI is the only
/// way to get Codex's bundled model list (#8087).
const CODEX_DESKTOP_CLI_IN_BUNDLE: &[&str] = &[
    "Contents/Resources/codex-cli/bin/codex",
    "Contents/Resources/codex",
];

fn push_codex_cli_candidate(
    candidates: &mut Vec<PathBuf>,
    seen: &mut HashSet<String>,
    candidate: PathBuf,
) {
    let key = candidate.to_string_lossy().into_owned();
    if seen.insert(key) {
        candidates.push(candidate);
    }
}

fn push_existing_codex_cli_candidate(
    candidates: &mut Vec<PathBuf>,
    seen: &mut HashSet<String>,
    candidate: PathBuf,
) {
    if candidate.exists() {
        push_codex_cli_candidate(candidates, seen, candidate);
    }
}

fn push_codex_cli_candidates_from_version_dirs(
    candidates: &mut Vec<PathBuf>,
    seen: &mut HashSet<String>,
    versions_dir: PathBuf,
    suffix: &[&str],
) {
    let Ok(entries) = fs::read_dir(versions_dir) else {
        return;
    };

    let mut discovered = entries
        .filter_map(Result::ok)
        .map(|entry| {
            let mut candidate = entry.path();
            for component in suffix {
                candidate.push(component);
            }
            candidate
        })
        .filter(|candidate| candidate.exists())
        .collect::<Vec<_>>();

    // Prefer newer-looking version directories before older global installs.
    discovered.sort_by(|a, b| b.cmp(a));
    for candidate in discovered {
        push_codex_cli_candidate(candidates, seen, candidate);
    }
}

fn push_home_codex_cli_candidates(
    candidates: &mut Vec<PathBuf>,
    seen: &mut HashSet<String>,
    home: &Path,
) {
    for relative in [
        ".nvm/current/bin/codex",
        ".volta/bin/codex",
        ".asdf/shims/codex",
        ".local/share/mise/shims/codex",
        ".config/mise/shims/codex",
        ".local/bin/codex",
        ".npm-global/bin/codex",
        ".npm-packages/bin/codex",
        ".local/share/pnpm/codex",
        "Library/pnpm/codex",
    ] {
        push_existing_codex_cli_candidate(candidates, seen, home.join(relative));
    }

    push_codex_cli_candidates_from_version_dirs(
        candidates,
        seen,
        home.join(".nvm/versions/node"),
        &["bin", "codex"],
    );
    push_codex_cli_candidates_from_version_dirs(
        candidates,
        seen,
        home.join(".local/share/fnm/node-versions"),
        &["installation", "bin", "codex"],
    );
    push_codex_cli_candidates_from_version_dirs(
        candidates,
        seen,
        home.join("Library/Application Support/fnm/node-versions"),
        &["installation", "bin", "codex"],
    );
}

fn push_env_codex_cli_candidates(candidates: &mut Vec<PathBuf>, seen: &mut HashSet<String>) {
    for (env_key, suffix) in [
        ("NPM_CONFIG_PREFIX", &["bin", "codex"][..]),
        ("VOLTA_HOME", &["bin", "codex"][..]),
        ("ASDF_DATA_DIR", &["shims", "codex"][..]),
        ("MISE_DATA_DIR", &["shims", "codex"][..]),
        ("PNPM_HOME", &["codex"][..]),
    ] {
        let Some(prefix) = std::env::var_os(env_key) else {
            continue;
        };
        let mut candidate = PathBuf::from(prefix);
        for component in suffix {
            candidate.push(component);
        }
        push_existing_codex_cli_candidate(candidates, seen, candidate);
    }

    if let Some(nvm_dir) = std::env::var_os("NVM_DIR") {
        push_codex_cli_candidates_from_version_dirs(
            candidates,
            seen,
            PathBuf::from(nvm_dir).join("versions/node"),
            &["bin", "codex"],
        );
    }

    if let Some(fnm_dir) = std::env::var_os("FNM_DIR") {
        push_codex_cli_candidates_from_version_dirs(
            candidates,
            seen,
            PathBuf::from(fnm_dir).join("node-versions"),
            &["installation", "bin", "codex"],
        );
    }

    #[cfg(windows)]
    {
        if let Some(appdata) = std::env::var_os("APPDATA") {
            let npm_dir = PathBuf::from(appdata).join("npm");
            for name in ["codex.cmd", "codex.exe", "codex"] {
                push_existing_codex_cli_candidate(candidates, seen, npm_dir.join(name));
            }
        }
    }
}

fn codex_cli_candidates() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    let mut seen = HashSet::new();

    for candidate in CODEX_CLI_FIXED_CANDIDATES {
        push_codex_cli_candidate(&mut candidates, &mut seen, PathBuf::from(candidate));
    }

    let home = get_home_dir();
    push_env_codex_cli_candidates(&mut candidates, &mut seen);
    push_home_codex_cli_candidates(&mut candidates, &mut seen, &home);
    push_desktop_codex_cli_candidates(&mut candidates, &mut seen, &home);

    candidates
}

/// The CLI that ships inside the desktop app. It comes last: someone with a standalone CLI still uses that first.
///
/// - macOS: ChatGPT.app and Codex.app under `/Applications` and `~/Applications`, the newer bundle first
///   whichever directory it is installed in (the paths do not exist on other systems and are simply skipped);
/// - Windows: `%LOCALAPPDATA%\OpenAI\Codex\bin\<version>\codex.exe`; the version directory changes whenever
///   the desktop app updates.
fn push_desktop_codex_cli_candidates(
    candidates: &mut Vec<PathBuf>,
    seen: &mut HashSet<String>,
    home: &Path,
) {
    for bundle in CODEX_DESKTOP_APP_BUNDLES {
        for applications in [PathBuf::from("/Applications"), home.join("Applications")] {
            for layout in CODEX_DESKTOP_CLI_IN_BUNDLE {
                push_existing_codex_cli_candidate(
                    candidates,
                    seen,
                    applications.join(bundle).join(layout),
                );
            }
        }
    }

    #[cfg(windows)]
    {
        if let Some(local_appdata) = std::env::var_os("LOCALAPPDATA") {
            push_codex_cli_candidates_newest_first(
                candidates,
                seen,
                &PathBuf::from(local_appdata)
                    .join("OpenAI")
                    .join("Codex")
                    .join("bin"),
                "codex.exe",
            );
        }
    }
}

/// The `exe` in each version directory under `versions_dir`, ordered by its modification time from newest to
/// oldest (by directory name when the times are equal). The order does not go by directory name: version
/// numbers compared as strings would put `0.99.0` ahead of `0.153.4`.
#[cfg(any(windows, test))]
fn push_codex_cli_candidates_newest_first(
    candidates: &mut Vec<PathBuf>,
    seen: &mut HashSet<String>,
    versions_dir: &Path,
    exe: &str,
) {
    let Ok(entries) = fs::read_dir(versions_dir) else {
        return;
    };

    let mut discovered = entries
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let candidate = entry.path().join(exe);
            let modified = fs::metadata(&candidate).ok()?.modified().ok()?;
            Some((modified, candidate))
        })
        .collect::<Vec<_>>();

    discovered.sort_by(|(a_time, a), (b_time, b)| b_time.cmp(a_time).then_with(|| a.cmp(b)));
    for (_, candidate) in discovered {
        push_codex_cli_candidate(candidates, seen, candidate);
    }
}

fn codex_bundled_models_command(candidate: &Path) -> Command {
    let mut command = Command::new(candidate);
    command
        .args(["debug", "models", "--bundled"])
        .stdin(Stdio::null());

    // A release build uses the Windows GUI subsystem, so a console child that
    // is created without this flag gets its own transient console window. npm
    // installs Codex as `codex.cmd`, which Windows launches through cmd.exe.
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    command
}

/// Codex's bundled model list could not be obtained.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum CodexBundledModelsError {
    /// None of the candidates could be started: there is no Codex command line on this machine.
    NoCli,
    /// A command line was found, but it did not produce a usable list (non-zero exit code, output that is not
    /// JSON, or an empty list). Carries what happened with the last candidate, for the log.
    Failed(String),
}

impl std::fmt::Display for CodexBundledModelsError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NoCli => f.write_str("本机找不到 Codex 命令行"),
            Self::Failed(detail) => f.write_str(detail),
        }
    }
}

/// The full model list bundled with the Codex on this machine (`codex debug models --bundled`). It does not
/// depend on the account, and its version matches that binary. The command must not be run without `--bundled`:
/// that would read the model catalog the app itself wrote.
#[cfg_attr(test, allow(dead_code))]
pub(crate) fn load_codex_bundled_models() -> Result<Vec<Value>, CodexBundledModelsError> {
    first_bundled_catalog(codex_cli_candidates(), |catalog| {
        catalog
            .get("models")
            .and_then(Value::as_array)
            .filter(|models| !models.is_empty())
            .cloned()
    })
}

/// Runs `codex debug models --bundled` on each candidate in turn and returns the first result from which `pick`
/// gets something. The candidates include paths that may not exist (fixed locations, the bare name on PATH), so
/// a candidate that cannot be started is not a failure; the command line counts as not found only when none of
/// them can be started.
fn first_bundled_catalog<T>(
    candidates: Vec<PathBuf>,
    pick: impl Fn(&Value) -> Option<T>,
) -> Result<T, CodexBundledModelsError> {
    let mut failure = None;
    for candidate in candidates {
        let candidate_label = candidate.to_string_lossy();
        let output = match codex_bundled_models_command(&candidate).output() {
            Ok(output) => output,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(err) => {
                log::debug!("failed to run `{candidate_label} debug models --bundled`: {err}");
                failure = Some(format!("`{candidate_label}` 启动失败: {err}"));
                continue;
            }
        };

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            log::debug!("`{candidate_label} debug models --bundled` failed: {stderr}");
            failure = Some(format!(
                "`{candidate_label} debug models --bundled` 失败（{}）: {}",
                output.status,
                stderr.trim()
            ));
            continue;
        }

        let catalog: Value = match serde_json::from_slice(&output.stdout) {
            Ok(catalog) => catalog,
            Err(e) => {
                log::debug!(
                    "Failed to parse `{candidate_label} debug models --bundled` output: {e}"
                );
                failure = Some(format!(
                    "`{candidate_label} debug models --bundled` 的输出不是 JSON: {e}"
                ));
                continue;
            }
        };
        if let Some(found) = pick(&catalog) {
            return Ok(found);
        }
        failure = Some(format!(
            "`{candidate_label} debug models --bundled` 的输出里没有模型"
        ));
    }

    Err(failure.map_or(
        CodexBundledModelsError::NoCli,
        CodexBundledModelsError::Failed,
    ))
}

/// Official native rows: each row gets the fields Codex's parser requires (existing values are not overwritten)
/// and the old instructions field filled in, and is then validated. Every native field is kept (no profile is
/// applied, and `comp_hash` and the tool definitions are left alone). If one row is invalid the whole list is
/// discarded (`None`) rather than dropping just that row, which would silently lose an official model.
pub(crate) fn normalize_codex_native_rows(rows: Vec<Value>) -> Option<Vec<Value>> {
    if rows.is_empty() {
        return None;
    }
    rows.into_iter()
        .map(|mut row| {
            fill_template_fields_from_static(&mut row);
            backfill_codex_base_instructions(&mut row);
            codex_native_row_is_valid(&row).then_some(row)
        })
        .collect()
}

/// Codex has a new and an old way to write the instructions: the new `model_messages.instructions_template` and
/// the old top-level `base_instructions`; either one is enough to parse. What newer Codex writes to its cache and
/// what the server returns carry only the new one, while earlier Codex reads only the old one. When the old field
/// is missing and a template is present, the template is copied as is (an empty string too), as the codex-rs
/// serializer does; an existing old field is left alone, since newer Codex goes by the template.
fn backfill_codex_base_instructions(row: &mut Value) {
    let Some(obj) = row.as_object_mut() else {
        return;
    };
    if obj.get("base_instructions").is_some_and(Value::is_string) {
        return;
    }
    if let Some(template) = obj
        .get("model_messages")
        .and_then(|messages| messages.get("instructions_template"))
        .and_then(Value::as_str)
        .map(str::to_string)
    {
        obj.insert("base_instructions".to_string(), json!(template));
    }
}

fn codex_native_row_is_valid(row: &Value) -> bool {
    let Some(obj) = row.as_object() else {
        return false;
    };
    let has_slug = obj
        .get("slug")
        .and_then(Value::as_str)
        .is_some_and(|slug| !slug.trim().is_empty());
    let has_required = CODEX_CATALOG_PARSER_REQUIRED_FIELDS
        .iter()
        .all(|key| obj.contains_key(*key));
    let has_instructions = obj.get("base_instructions").is_some_and(Value::is_string)
        || obj
            .get("model_messages")
            .and_then(|messages| messages.get("instructions_template"))
            .is_some_and(Value::is_string);
    has_slug && has_required && has_instructions
}

/// The classic tool contract template: the skeleton that ProxyChat and Copilot copy when they generate model
/// catalog entries for third-party models. It is taken from Codex's bundled gpt-5.5 entry for the sake of its
/// tool shapes (freeform apply_patch, unified_exec, no `tool_mode` and no v2 sub-agents), which the conversion
/// layer was written against; the name, context window and visibility are all rewritten, so it does not depend
/// on which model is called. Only this copy in the repository is used, without reading `models_cache.json` or
/// running `codex`: a change OpenAI makes to the entry there (hiding it, adding a new tool mode, retiring it)
/// would silently carry over to third-party models. When Codex adds a field its parser requires, add it here and
/// to `CODEX_CATALOG_PARSER_REQUIRED_FIELDS`. It is also the only official gpt-5.5 entry when there is no `codex`.
fn load_codex_classic_tool_template() -> Value {
    let text = include_str!("resources/gpt5_5_template.json");
    serde_json::from_str(text).expect("bundled classic tool template must be valid JSON")
}

/// Bundled clean template for native `/responses` providers. Unlike the
/// classic tool template it carries NO freeform `apply_patch` / `web_search` tool
/// declarations and no GPT-5 base_instructions, so Codex never emits a
/// `type=="custom"` tool that native gateways (MiMo/MiniMax/…) reject. Edits
/// flow through `shell_type="shell_command"` instead. We deliberately do NOT
/// fall back to the classic tool template here (that would reintroduce its
/// freeform apply_patch).
fn load_codex_native_responses_template() -> Value {
    let text = include_str!("resources/codex_native_responses_template.json");
    serde_json::from_str(text).expect("bundled codex native responses template must be valid JSON")
}

/// Hosts whose native `/responses` gateway publishes an OFFICIAL Codex model
/// catalog (models.json) that Shoal Workbench mirrors verbatim. Matched against
/// `base_url` ONLY — deliberately NOT by model brand, unlike
/// `CODEX_WEB_SEARCH_REJECT_MODEL_PREFIXES`: the official entries GRANT
/// capabilities (freeform `apply_patch`, vendor harness), and an aggregator
/// merely hosting the same model may not honor them. The safe failure
/// direction for aggregators is the neutral template (degraded but working);
/// wrongly granting freeform apply_patch would reintroduce the custom-tool
/// rejection bug.
const CODEX_DEEPSEEK_OFFICIAL_CATALOG_HOSTS: &[&str] = &["deepseek.com"];

/// Bundled copy of DeepSeek's official Codex models.json — the exact file
/// their one-click integration script writes (api-docs.deepseek.com →
/// quick_start/agent_integrations/codex): freeform apply_patch, GPT-5 harness
/// base_instructions, low/high/max reasoning levels, web_search supported,
/// 1m context. Declares `minimal_client_version` 0.144.0.
fn load_codex_deepseek_official_catalog_models() -> Vec<Value> {
    let text = include_str!("resources/codex_deepseek_catalog_template.json");
    let catalog: Value =
        serde_json::from_str(text).expect("bundled DeepSeek official catalog must be valid JSON");
    catalog
        .get("models")
        .and_then(|models| models.as_array())
        .cloned()
        .unwrap_or_default()
}

/// Official vendor catalog entries for the provider in `config_text`, if its
/// gateway ships one. Only the `NativeResponses` profile qualifies: ProxyChat
/// runs through Shoal Workbench's converter (classic tool template contract) and the
/// Anthropic transform drops custom tools, so both must keep their existing
/// templates. Host-driven like the web_search blacklist, so existing providers
/// pick it up on their next switch without a re-save.
fn codex_official_vendor_catalog_models(
    config_text: &str,
    profile: CodexCatalogToolProfile,
) -> Option<Vec<Value>> {
    if profile != CodexCatalogToolProfile::NativeResponses {
        return None;
    }
    let base_url = extract_codex_base_url(config_text)?.to_ascii_lowercase();
    if CODEX_DEEPSEEK_OFFICIAL_CATALOG_HOSTS
        .iter()
        .any(|host| base_url.contains(host))
    {
        let models = load_codex_deepseek_official_catalog_models();
        if !models.is_empty() {
            return Some(models);
        }
    }
    None
}

/// Build one catalog entry from an official vendor catalog: match the user's
/// model id against the vendor entries by slug; an unknown id clones the
/// vendor's first (flagship) entry so it keeps the gateway's capability
/// profile without impersonating the flagship. The official entry is
/// authoritative — no tool-profile stripping — but explicit per-row user
/// overrides still win.
fn codex_vendor_catalog_model_entry(
    vendor_models: &[Value],
    spec: &CodexCatalogModelSpec,
    priority: usize,
) -> Value {
    let matched = vendor_models.iter().find(|entry| {
        entry
            .get("slug")
            .and_then(|slug| slug.as_str())
            .is_some_and(|slug| slug.eq_ignore_ascii_case(&spec.model))
    });
    let mut entry = match matched {
        Some(found) => found.clone(),
        None => vendor_models.first().cloned().unwrap_or_else(|| json!({})),
    };
    // Capture before the mutable borrow: the vendor entry's own default is the
    // fallback when the user declares reasoning levels without a default.
    let vendor_default = entry
        .get("default_reasoning_level")
        .and_then(|value| value.as_str())
        .map(str::to_string);
    let Some(entry_obj) = entry.as_object_mut() else {
        return json!({});
    };

    if matched.is_none() {
        let display_name = spec.display_name.as_deref().unwrap_or(&spec.model);
        entry_obj.insert("slug".to_string(), json!(spec.model));
        entry_obj.insert("display_name".to_string(), json!(display_name));
        entry_obj.insert("description".to_string(), json!(display_name));
        entry_obj.insert("priority".to_string(), json!(1000 + priority));
        // Unknown model: don't inherit the flagship entry's modalities —
        // resolve from the registry/fail-open logic instead, so a vision
        // variant (e.g. deepseek-v4-flash-vision-exp) is not declared
        // text-only merely because the flagship is.
        entry_obj.insert(
            "input_modalities".to_string(),
            json!(codex_catalog_input_modalities(
                &spec.model,
                spec.input_modalities.as_deref(),
            )),
        );
    }

    // Explicit user overrides win over the official entry; absent values keep
    // the vendor's declarations (context window, modalities, harness, ...).
    if let Some(display_name) = spec.display_name.as_deref() {
        entry_obj.insert("display_name".to_string(), json!(display_name));
    }
    if let Some(context_window) = spec.context_window {
        entry_obj.insert("context_window".to_string(), json!(context_window));
        entry_obj.insert("max_context_window".to_string(), json!(context_window));
    }
    if let Some(parallel) = spec.supports_parallel_tool_calls {
        entry_obj.insert("supports_parallel_tool_calls".to_string(), json!(parallel));
    }
    if let Some(modalities) = spec.input_modalities.as_deref() {
        entry_obj.insert("input_modalities".to_string(), json!(modalities));
    }
    if let Some(base_instructions) = spec
        .base_instructions
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty())
    {
        entry_obj.insert("base_instructions".to_string(), json!(base_instructions));
    }

    // Per-model reasoning levels win over the official vendor entry too.
    // The vendor file is the base (its own levels stay when no override is
    // declared); its default_reasoning_level is the fallback.
    apply_codex_reasoning_level_override(entry_obj, vendor_default.as_deref(), spec);

    // Defensive: if a future codex parser requires a field the vendor file
    // predates, backfill only whitelisted parser-required keys.
    fill_template_fields_from_static(&mut entry);
    entry
}

/// Fields Codex's external-catalog parser REQUIRES (no serde default): when
/// one is missing Codex rejects the whole catalog file at startup ("missing
/// field ..."). `base_instructions` is the other known required field; the
/// templates always carry it and `codex_catalog_model_entry` handles it.
/// When Codex requires a new field, add it here AND to the static templates.
const CODEX_CATALOG_PARSER_REQUIRED_FIELDS: &[&str] = &[
    "supports_reasoning_summaries",
    // codex 0.148.0 rejects the catalog without it (#6661); official rows from
    // `codex debug models --bundled` and vendor files can lack it.
    "supports_parallel_tool_calls",
];

/// Rows that come from outside this repo (official rows from whichever `codex`
/// binary is on the machine, bundled vendor files) follow their writer's
/// `ModelInfo` shape and cannot be assumed to satisfy the current
/// external-catalog schema (observed live: 0.144.5 requires
/// `supports_reasoning_summaries` while a coexisting build omitted it).
/// Backfill ONLY parser-required fields from the classic tool template:
/// optional capability fields keep their missing-means-default semantics, and
/// existing values always win.
fn fill_template_fields_from_static(template: &mut Value) {
    let static_template = load_codex_classic_tool_template();
    let (Some(template_obj), Some(static_obj)) =
        (template.as_object_mut(), static_template.as_object())
    else {
        return;
    };
    for key in CODEX_CATALOG_PARSER_REQUIRED_FIELDS {
        if !template_obj.contains_key(*key) {
            if let Some(value) = static_obj.get(*key) {
                template_obj.insert((*key).to_string(), value.clone());
            }
        }
    }
}

#[cfg(test)]
fn codex_model_catalog_from_specs(
    specs: &[CodexCatalogModelSpec],
    template: &Value,
    profile: CodexCatalogToolProfile,
    default_context_window: u64,
) -> Value {
    let entries: Vec<Value> = specs
        .iter()
        .enumerate()
        .map(|(index, spec)| {
            codex_catalog_model_entry(template, spec, index, profile, default_context_window)
        })
        .collect();

    json!({ "models": entries })
}

fn codex_model_catalog_from_settings(
    settings: &Value,
    config_text: &str,
    profile: CodexCatalogToolProfile,
) -> Result<Option<Value>, AppError> {
    let specs = codex_catalog_model_specs(settings);
    if specs.is_empty() {
        return Ok(None);
    }
    let mut catalog = codex_catalog_from_specs_for_row(&specs, config_text, profile)?;
    if let Some(model) = codex_card_auto_review_model(settings) {
        apply_codex_auto_review_model(&mut catalog, model);
    }
    Ok(Some(catalog))
}

/// The auto-review model chosen on the card (`modelCatalog.autoReviewModel`); an empty string counts as none
/// chosen. It applies only in direct and routed modes: Stack mode uses the one in the Stack settings
/// (`settings::codex_stack_auto_review_model`).
fn codex_card_auto_review_model(settings: &Value) -> Option<&str> {
    settings
        .get("modelCatalog")
        .and_then(|catalog| catalog.get("autoReviewModel"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|model| !model.is_empty())
}

/// The model Codex uses for Auto Review: written to `auto_review_model_override` on every row of the model
/// catalog. Codex picks the review model from this field on the main model's row (codex-rs
/// `ext/guardian-reviewer/src/model.rs`), and the main model can be any row of the catalog, so every row gets it.
/// Review requests go to the same provider as the main conversation: in direct and routed modes only a model
/// from this provider's catalog can be chosen, while Stack mode can choose a `ccs-*` model published by another
/// provider.
///
/// When the field is not written, Codex uses the provider's default `codex-auto-review`, and if the catalog does
/// not have it (a third-party catalog) the main model does the review itself. Nothing is written when `model` is
/// not in the catalog: Codex would still send requests under that name, and the upstream would most likely not
/// accept it. Returns whether the field was written.
pub(crate) fn apply_codex_auto_review_model(catalog: &mut Value, model: &str) -> bool {
    let Some(entries) = catalog.get_mut("models").and_then(Value::as_array_mut) else {
        return false;
    };
    if !entries
        .iter()
        .any(|entry| entry.get("slug").and_then(Value::as_str) == Some(model))
    {
        return false;
    }
    for entry in entries.iter_mut() {
        if let Some(obj) = entry.as_object_mut() {
            obj.insert("auto_review_model_override".to_string(), json!(model));
        }
    }
    true
}

/// OpenAI's official model list bundled with Codex (`codex debug models --bundled`), used to find the official
/// entry by model name for a third-party provider's GPT rows. Only a list that was read successfully is cached:
/// after a Codex upgrade the app has to be restarted to pick up the new one.
#[cfg(not(test))]
static CODEX_OPENAI_OFFICIAL_MODELS_CACHE: OnceCell<Vec<Value>> = OnceCell::new();

#[cfg(test)]
thread_local! {
    /// The official list used in tests (when `None`, only the gpt-5.5 built in at compile time); the local
    /// `codex` is not run.
    static CODEX_OPENAI_OFFICIAL_MODELS_OVERRIDE: std::cell::RefCell<Option<Vec<Value>>> =
        const { std::cell::RefCell::new(None) };
}

/// The gpt-5.5 built in at compile time: the only official entry when this machine has no usable `codex`.
fn codex_static_official_models() -> Vec<Value> {
    normalize_codex_native_rows(vec![load_codex_classic_tool_template()]).unwrap_or_default()
}

/// OpenAI's official model list, independent of the account. `models_cache.json` is not used: there is no way
/// to prove which account and which version wrote it (see `codex_official_models`).
#[cfg(not(test))]
fn codex_openai_official_models() -> Vec<Value> {
    CODEX_OPENAI_OFFICIAL_MODELS_CACHE
        .get_or_try_init(|| {
            load_codex_bundled_models()
                .ok()
                .and_then(normalize_codex_native_rows)
                .ok_or(())
        })
        .cloned()
        .unwrap_or_else(|_| codex_static_official_models())
}

#[cfg(test)]
fn codex_openai_official_models() -> Vec<Value> {
    CODEX_OPENAI_OFFICIAL_MODELS_OVERRIDE
        .with(|rows| rows.borrow().clone())
        .unwrap_or_else(codex_static_official_models)
}

/// Finds the official entry by the rule Codex itself uses to look up model info
/// (`construct_model_info_from_candidates` in codex-rs `models-manager/src/manager.rs`): the longest prefix
/// first, and if there is none, a retry with one namespace level removed (`openai/gpt-5.5`); the match is
/// case-sensitive. The result is the entry Codex would use if the app's model catalog were not there.
fn find_codex_official_model<'a>(model: &str, candidates: &'a [Value]) -> Option<&'a Value> {
    fn longest_prefix<'a>(model: &str, candidates: &'a [Value]) -> Option<&'a Value> {
        candidates
            .iter()
            .filter_map(|candidate| {
                let slug = candidate.get("slug").and_then(Value::as_str)?;
                (!slug.is_empty() && model.starts_with(slug)).then_some((slug.len(), candidate))
            })
            .max_by_key(|(len, _)| *len)
            .map(|(_, candidate)| candidate)
    }

    longest_prefix(model, candidates).or_else(|| {
        let (namespace, suffix) = model.split_once('/')?;
        let simple_namespace = !namespace.is_empty()
            && namespace
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
        if suffix.contains('/') || !simple_namespace {
            return None;
        }
        longest_prefix(suffix, candidates)
    })
}

/// A GPT row on a third-party provider that matches an official entry: it keeps the official prompt, tools and
/// reasoning levels; the context window takes an explicit override and otherwise stays at the official default.
/// Apart from that, only the fields that belong to the official account or the official backend are changed.
fn codex_official_model_entry(
    official: &Value,
    model: &str,
    priority: usize,
    profile: CodexCatalogToolProfile,
    context_window: Option<u64>,
) -> Value {
    let mut entry = official.clone();
    let Some(obj) = entry.as_object_mut() else {
        return json!({});
    };
    // An alias matched by prefix or namespace (`gpt-5.5-high`) does not take over the official display name.
    if obj.get("slug").and_then(Value::as_str) != Some(model) {
        obj.insert("display_name".to_string(), json!(model));
    }
    obj.insert("slug".to_string(), json!(model));
    obj.insert("priority".to_string(), json!(1000 + priority));
    if let Some(window) = context_window {
        obj.insert("context_window".to_string(), json!(window));
        // Codex clamps model_context_window to max_context_window. A stale
        // official maximum would silently cap the user's explicit window.
        obj.insert("max_context_window".to_string(), json!(window));
    }
    // An entry that OpenAI hides must still show up in the picker when the user wrote it explicitly.
    obj.insert("visibility".to_string(), json!("list"));
    // Speed tiers and upgrade prompts belong to the official account.
    obj.insert("service_tiers".to_string(), json!([]));
    obj.insert("additional_speed_tiers".to_string(), json!([]));
    obj.insert("availability_nux".to_string(), Value::Null);
    obj.insert("upgrade".to_string(), Value::Null);
    // Third-party providers do not support the Responses Lite protocol.
    obj.insert("use_responses_lite".to_string(), Value::Bool(false));
    if profile == CodexCatalogToolProfile::ProxyChat {
        // Same as `codex_catalog_model_entry`: strict Chat gateways reject images at `original` detail.
        obj.insert("supports_image_detail_original".to_string(), json!(false));
    }
    entry
}

/// The catalog for one provider's models: its official vendor catalog when the
/// gateway ships one, otherwise the profile's template.
fn codex_catalog_from_specs_for_row(
    specs: &[CodexCatalogModelSpec],
    config_text: &str,
    profile: CodexCatalogToolProfile,
) -> Result<Value, AppError> {
    let windows = RowWindows::of(config_text);
    // Vendors that publish an OFFICIAL Codex models.json for their native
    // `/responses` gateway get it mirrored verbatim instead of the neutral
    // template: its freeform apply_patch, vendor harness base_instructions and
    // reasoning levels are load-bearing (the harness tells the model to use
    // apply_patch, so catalog and harness must stay consistent).
    if let Some(vendor_models) = codex_official_vendor_catalog_models(config_text, profile) {
        let entries: Vec<Value> = specs
            .iter()
            .enumerate()
            .map(|(index, spec)| {
                let mut entry = codex_vendor_catalog_model_entry(&vendor_models, spec, index);
                if windows.window.is_some()
                    || windows.limit.is_some()
                    || spec.context_window.is_some()
                {
                    sink_row_windows(&mut entry, &windows, true);
                }
                entry
            })
            .collect();
        return Ok(json!({ "models": entries }));
    }

    let configured_context_window = windows.window;
    let default_context_window = configured_context_window.unwrap_or(128_000);

    // Native providers use the bundled clean template (no freeform apply_patch);
    // ProxyChat and Copilot clone the bundled classic tool template so their
    // proxy paths retain custom<->function tool support.
    let template = match profile {
        CodexCatalogToolProfile::NativeResponses | CodexCatalogToolProfile::Anthropic => {
            load_codex_native_responses_template()
        }
        CodexCatalogToolProfile::ProxyChat | CodexCatalogToolProfile::Copilot => {
            load_codex_classic_tool_template()
        }
    };
    // A row that matches an official OpenAI entry copies that entry (once a model catalog is written, Codex only
    // goes by the entries in the file, and the generic template would replace GPT's own prompt); the other rows
    // are still generated from the template. The Responses→Anthropic conversion drops the custom tools in an
    // official entry, so that path does not copy it. Copilot is still generated from its own catalog settings,
    // keeping the context window and parallel tool support of the account's models instead of taking on official
    // GPT's capabilities.
    let official = match profile {
        CodexCatalogToolProfile::Anthropic | CodexCatalogToolProfile::Copilot => Vec::new(),
        CodexCatalogToolProfile::NativeResponses | CodexCatalogToolProfile::ProxyChat => {
            codex_openai_official_models()
        }
    };
    let entries: Vec<Value> = specs
        .iter()
        .enumerate()
        .map(|(index, spec)| {
            let mut entry = match find_codex_official_model(&spec.model, &official) {
                Some(found) => codex_official_model_entry(
                    found,
                    &spec.model,
                    index,
                    profile,
                    // Match Codex's global override and Stack's sink_row_windows:
                    // a provider-wide window takes precedence over a model's.
                    configured_context_window.or(spec.context_window),
                ),
                None => codex_catalog_model_entry(
                    &template,
                    spec,
                    index,
                    profile,
                    default_context_window,
                ),
            };
            // A changed window needs a matching compaction threshold in single-provider
            // catalogs too. Otherwise an official/template threshold can stay at 244800
            // even after the user requests 1M. Keep untouched official defaults intact.
            if windows.window.is_some() || windows.limit.is_some() || spec.context_window.is_some()
            {
                sink_row_windows(&mut entry, &windows, true);
            }
            entry
        })
        .collect();
    Ok(json!({ "models": entries }))
}

/// The model catalog of one provider: `None` when no models are configured, in which case no catalog file is
/// generated or pointed to. `web_search` is worked out separately by [`codex_disables_web_search`] (when
/// switching away it has to be worked out for the previous provider, and no catalog needs to be generated).
pub(crate) struct CodexCatalogPlan {
    pub catalog: Option<Value>,
}

/// Whether to turn web_search off. The Responses→Anthropic conversion drops this built-in tool and Copilot does
/// not offer this hosted tool, so both always turn it off; a native Responses gateway is judged by the reject
/// list (MiMo, LongCat, MiniMax and others by host or model brand, Qwen3-Coder by model); everything else keeps
/// Codex's default. The list is consulted only when there is a model catalog.
pub(crate) fn codex_disables_web_search(
    settings: &Value,
    config_text: &str,
    profile: CodexCatalogToolProfile,
) -> bool {
    match profile {
        CodexCatalogToolProfile::Anthropic | CodexCatalogToolProfile::Copilot => true,
        CodexCatalogToolProfile::NativeResponses => {
            !codex_catalog_model_specs(settings).is_empty()
                && codex_native_gateway_rejects_web_search(config_text)
        }
        CodexCatalogToolProfile::ProxyChat => false,
    }
}

/// Works out the model catalog in memory, without writing to disk. `config_text` is the normalized config (route
/// choice, routing table address, model name, context window); see `CodexProjection::catalog_input_text`.
pub(crate) fn plan_codex_model_catalog(
    settings: &Value,
    config_text: &str,
    profile: CodexCatalogToolProfile,
) -> Result<CodexCatalogPlan, AppError> {
    Ok(CodexCatalogPlan {
        catalog: codex_model_catalog_from_settings(settings, config_text, profile)?,
    })
}

/// A model catalog with a single model (a GPT model still mirrors its official entry): used when the row has no
/// catalog configured and the catalog pointer left by another provider still has to be overridden (`-c` cannot
/// remove a key).
pub(crate) fn codex_single_model_catalog(
    model: &str,
    config_text: &str,
    profile: CodexCatalogToolProfile,
) -> Result<Value, AppError> {
    let spec = CodexCatalogModelSpec {
        model: model.to_string(),
        ..CodexCatalogModelSpec::default()
    };
    codex_catalog_from_specs_for_row(&[spec], config_text, profile)
}

/// The global context-window keys configured in one provider's row (see [`sink_row_windows`]).
struct RowWindows {
    window: Option<u64>,
    limit: Option<u64>,
}

impl RowWindows {
    fn of(config_text: &str) -> Self {
        Self {
            window: extract_codex_top_level_u64(config_text, "model_context_window"),
            limit: extract_codex_top_level_u64(config_text, "model_auto_compact_token_limit"),
        }
    }
}

/// Writes the global context-window keys configured in one provider's row into that provider's own catalog row:
/// `model_context_window` becomes the row's context window and `model_auto_compact_token_limit` its compaction
/// threshold. A third-party row with no compaction threshold gets 90% of the context window (Codex's own default
/// is also 90%; it is written out so that other sources cannot affect it); an official native row gets only the
/// values explicitly configured in the provider's row, and everything else stays as it is.
fn sink_row_windows(entry: &mut Value, windows: &RowWindows, third_party: bool) {
    let Some(obj) = entry.as_object_mut() else {
        return;
    };
    if let Some(window) = windows.window {
        obj.insert("context_window".to_string(), json!(window));
        obj.insert("max_context_window".to_string(), json!(window));
    }
    let limit = windows.limit.or_else(|| {
        third_party
            .then(|| obj.get("context_window").and_then(Value::as_u64))
            .flatten()
            .filter(|window| *window > 0)
            .map(|window| (u128::from(window) * 9 / 10) as u64)
    });
    if let Some(limit) = limit {
        obj.insert("auto_compact_token_limit".to_string(), json!(limit));
    }
}

/// Vendors whose OFFICIAL Codex integration is a native `/responses` gateway that
/// rejects Codex's freeform custom tools (`apply_patch` with `type: "custom"`,
/// #6944). This is intentionally separate from `CODEX_WEB_SEARCH_REJECT_HOSTS`:
/// web-search compatibility alone must not change a stored Chat provider's
/// protocol or catalog. Matched on
/// host labels via `codex_url_host_matches_any`, never by substring.
const CODEX_NATIVE_RESPONSES_HOSTS: &[&str] = &[
    "bigmodel.cn",
    "z.ai",
    "xiaomimimo.com",
    "minimaxi.com",
    "minimax.cn",
    "minimax.io",
    "longcat.chat",
];

/// Path markers of a listed vendor's OpenAI *Chat Completions* endpoint, which is
/// NOT its Responses endpoint. Zhipu documents three separate base URLs per site
/// (Anthropic `/api/anthropic`, Chat `/api/coding/paas/v4` + pay-as-you-go
/// `/api/paas/v4`, Responses `/api/v1`) and warns that the wrong one cannot use
/// Coding Plan quota. A stored provider still pointing at a Chat path is a
/// pre-2026-09 Chat-route record: it keeps its `ProxyChat` catalog (the proxy
/// route converts it correctly; direct connect fails loudly with the #6944 400
/// until the preset is re-imported) instead of being silently steered onto the
/// wrong endpoint with a native catalog.
const CODEX_NATIVE_RESPONSES_CHAT_PATH_MARKERS: &[&str] = &["/paas/v4"];

/// Whether `base_url` points at a listed vendor's native Responses gateway, so a
/// provider whose stored `apiFormat` predates the preset's switch to
/// `openai_responses` still gets the `NativeResponses` catalog without a re-save.
pub fn is_codex_native_responses_url(base_url: &str) -> bool {
    if !codex_url_host_matches_any(base_url, CODEX_NATIVE_RESPONSES_HOSTS) {
        return false;
    }
    if is_chat_completions_url(base_url) {
        return false;
    }
    let lower = base_url.to_ascii_lowercase();
    !CODEX_NATIVE_RESPONSES_CHAT_PATH_MARKERS
        .iter()
        .any(|marker| lower.contains(marker))
}

fn is_chat_completions_url(value: &str) -> bool {
    value
        .trim_end_matches('/')
        .to_ascii_lowercase()
        .ends_with("/chat/completions")
}

fn is_anthropic_wire_api(value: &str) -> bool {
    matches!(
        value.trim().to_ascii_lowercase().as_str(),
        "anthropic" | "anthropic_messages" | "anthropic-messages" | "claude" | "messages"
    )
}

fn extract_codex_wire_api_from_toml(config_text: &str) -> Option<String> {
    let doc = config_text.parse::<toml::Value>().ok()?;

    if let Some(active_provider) = doc.get("model_provider").and_then(|v| v.as_str()) {
        if let Some(wire_api) = doc
            .get("model_providers")
            .and_then(|providers| providers.get(active_provider))
            .and_then(|provider| provider.get("wire_api"))
            .and_then(|v| v.as_str())
        {
            return Some(wire_api.to_string());
        }
    }

    doc.get("wire_api")
        .and_then(|v| v.as_str())
        .map(ToString::to_string)
}

/// Whether this Codex provider's real upstream speaks the native Anthropic
/// Messages protocol (`/v1/messages`). The local Codex client always talks to CC
/// Switch through the Responses API, so Shoal Workbench bridges Responses ⇄ Anthropic.
///
/// Determined solely from explicit config (apiFormat / wire_api); no base_url
/// guessing — Anthropic gateway addresses vary widely and guessing easily misfires.
pub fn codex_provider_uses_anthropic(provider: &Provider) -> bool {
    if let Some(api_format) = provider
        .api_format()
        .or_else(|| {
            provider
                .settings_config
                .get("api_format")
                .and_then(|v| v.as_str())
        })
        .or_else(|| {
            provider
                .settings_config
                .get("apiFormat")
                .and_then(|v| v.as_str())
        })
    {
        return is_anthropic_wire_api(api_format);
    }

    provider
        .settings_config
        .get("config")
        .and_then(|v| v.as_str())
        .and_then(extract_codex_wire_api_from_toml)
        .map(|wire_api| is_anthropic_wire_api(&wire_api))
        .unwrap_or(false)
}

/// Resolve the model-catalog tool profile for a Codex provider using the SAME
/// Anthropic detection as the proxy router ([`codex_provider_uses_anthropic`]), so the
/// generated catalog never disagrees with the routed transform. A provider whose
/// Anthropic upstream is declared only via settings `apiFormat` or TOML `wire_api`
/// (not `meta.api_format`) would otherwise get a `ProxyChat` catalog and emit the
/// freeform `apply_patch` tool that the Anthropic transform then silently drops.
/// Non-Anthropic providers keep the existing `meta.api_format` classification.
pub fn resolve_codex_catalog_tool_profile(provider: &Provider) -> CodexCatalogToolProfile {
    if is_codex_official_provider(provider) {
        return CodexCatalogToolProfile::NativeResponses;
    }
    // xAI OAuth pins the native Responses profile regardless of editable
    // api_format, mirroring the Claude-side managed-provider invariant.
    if provider.is_xai_oauth() {
        return CodexCatalogToolProfile::NativeResponses;
    }
    if provider.is_github_copilot() {
        return CodexCatalogToolProfile::Copilot;
    }
    if codex_provider_uses_anthropic(provider) {
        return CodexCatalogToolProfile::Anthropic;
    }

    // Defensive fallback for providers saved in SQLite before their preset
    // switched to `openai_responses` (the #6944 reporter reinstalled to no
    // effect precisely because the stale `apiFormat` lives in the DB row): a
    // base_url on a listed vendor's native Responses gateway forces the
    // NativeResponses catalog. Chat-endpoint paths are deliberately excluded —
    // see `CODEX_NATIVE_RESPONSES_CHAT_PATH_MARKERS`.
    if let Some(base_url) = provider
        .settings_config
        .get("config")
        .and_then(|v| v.as_str())
        .and_then(extract_codex_base_url)
        .or_else(|| {
            provider
                .settings_config
                .get("base_url")
                .or_else(|| provider.settings_config.get("baseURL"))
                .and_then(|v| v.as_str())
                .map(ToString::to_string)
        })
    {
        if is_codex_native_responses_url(&base_url) {
            return CodexCatalogToolProfile::NativeResponses;
        }
    }

    let api_format = provider
        .api_format()
        .or_else(|| {
            provider
                .settings_config
                .get("api_format")
                .and_then(|v| v.as_str())
        })
        .or_else(|| {
            provider
                .settings_config
                .get("apiFormat")
                .and_then(|v| v.as_str())
        });
    CodexCatalogToolProfile::from_api_format(api_format)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use serial_test::serial;

    use crate::testing::TestHome as CodexLiveTestHome;

    fn auto_review_overrides(catalog: &Value) -> Vec<Option<&str>> {
        catalog["models"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| {
                row.get("auto_review_model_override")
                    .and_then(Value::as_str)
            })
            .collect()
    }

    /// The shape of an official GPT entry: the prompt is in `model_messages`, and it has freeform tools, the Lite
    /// protocol and speed tiers.
    fn official_gpt_row(slug: &str, prompt: &str) -> Value {
        native_row(
            slug,
            json!({
                "display_name": slug.to_uppercase(),
                "model_messages": { "instructions_template": prompt },
                "apply_patch_tool_type": "freeform",
                "web_search_tool_type": "text_and_image",
                "tool_mode": "code_mode_only",
                "use_responses_lite": true,
                "visibility": "hide",
                "service_tiers": [{ "id": "priority", "name": "Fast" }],
                "additional_speed_tiers": ["fast"],
                "upgrade": { "model": "gpt-next" },
                "context_window": 272_000,
                "max_context_window": 872_000,
                "auto_compact_token_limit": 244_800,
                "effective_context_window_percent": 95,
                "supports_image_detail_original": true,
                "supported_reasoning_levels": [
                    { "effort": "low", "description": "l" },
                    { "effort": "xhigh", "description": "x" }
                ],
                "default_reasoning_level": "low",
            }),
        )
    }

    fn official_gpt_rows() -> Vec<Value> {
        normalize_codex_native_rows(vec![
            official_gpt_row("gpt-6", "GPT-6 base prompt"),
            official_gpt_row("gpt-6-sol", "GPT-6 Sol prompt"),
            official_gpt_row("gpt-5.5", "GPT-5.5 prompt"),
        ])
        .unwrap()
    }

    fn catalog_for(models: Value, config: &str, profile: CodexCatalogToolProfile) -> Vec<Value> {
        let settings = json!({ "modelCatalog": { "models": models } });
        codex_model_catalog_from_settings(&settings, config, profile)
            .unwrap()
            .unwrap()["models"]
            .as_array()
            .unwrap()
            .clone()
    }

    fn create_cli_candidate(path: &Path) {
        std::fs::create_dir_all(path.parent().expect("candidate parent"))
            .expect("create candidate parent");
        std::fs::write(path, "").expect("create candidate");
    }

    fn desktop_cli(applications: &Path, bundle: &str, layout: &str) -> PathBuf {
        applications.join(bundle).join(layout)
    }

    fn set_mtime(path: &Path, time: std::time::SystemTime) {
        std::fs::File::options()
            .write(true)
            .open(path)
            .expect("open")
            .set_times(std::fs::FileTimes::new().set_modified(time))
            .expect("set mtime");
    }

    const DEEPSEEK_NATIVE_CONFIG: &str = r#"model = "deepseek-v4-flash"
model_provider = "custom"

[model_providers.custom]
name = "deepseek"
base_url = "https://api.deepseek.com"
wire_api = "responses"
"#;

    fn native_row(slug: &str, extra: Value) -> Value {
        let mut row = json!({
            "slug": slug,
            "priority": 1,
            "comp_hash": "3000",
            "supports_reasoning_summaries": true,
            "supports_parallel_tool_calls": false,
        });
        for (key, value) in extra.as_object().unwrap() {
            if value.is_null() {
                row.as_object_mut().unwrap().remove(key);
            } else {
                row[key] = value.clone();
            }
        }
        row
    }

    #[test]
    fn catalog_tool_profile_from_api_format() {
        assert_eq!(
            CodexCatalogToolProfile::from_api_format(Some("anthropic")),
            CodexCatalogToolProfile::Anthropic
        );
        assert_eq!(
            CodexCatalogToolProfile::from_api_format(Some("openai_responses")),
            CodexCatalogToolProfile::NativeResponses
        );
        assert_eq!(
            CodexCatalogToolProfile::from_api_format(Some("openai_chat")),
            CodexCatalogToolProfile::ProxyChat
        );
        assert_eq!(
            CodexCatalogToolProfile::from_api_format(None),
            CodexCatalogToolProfile::ProxyChat
        );
    }

    #[test]
    fn extract_base_url_prefers_active_provider_section() {
        let input = r#"model_provider = "azure"

[model_providers.azure]
base_url = "https://azure.example.com/v1"

[model_providers.other]
base_url = "https://other.example.com/v1"
"#;

        assert_eq!(
            extract_codex_base_url(input).as_deref(),
            Some("https://azure.example.com/v1")
        );
    }

    #[test]
    fn extract_base_url_falls_back_to_top_level_only() {
        let top_level = r#"base_url = "https://top-level.example.com/v1""#;
        assert_eq!(
            extract_codex_base_url(top_level).as_deref(),
            Some("https://top-level.example.com/v1")
        );
    }

    // Mirrors the frontend extractCodexBaseUrl: a non-active provider section
    // is never a credential source, whether the active provider points
    // elsewhere (e.g. the built-in "openai") or none is selected at all.
    #[test]
    fn extract_base_url_ignores_non_active_provider_sections() {
        let mismatched = r#"model_provider = "openai"

[model_providers.custom]
base_url = "https://leftover.example.com/v1"
"#;
        assert_eq!(extract_codex_base_url(mismatched), None);

        let no_active = r#"[model_providers.any]
base_url = "https://single.example.com/v1"
"#;
        assert_eq!(extract_codex_base_url(no_active), None);
    }

    #[test]
    fn dynamic_template_backfills_parser_required_fields_from_static() {
        // Simulate an official row from a Codex build whose ModelInfo lacks parser-side required fields such
        // as `supports_reasoning_summaries` (codex >= 0.144.5 rejects the
        // whole catalog file without it).
        let mut template = json!({
            "slug": "gpt-5.5",
            "context_window": 272_000,
            "supports_parallel_tool_calls": false
        });
        fill_template_fields_from_static(&mut template);

        assert_eq!(
            template
                .get("supports_reasoning_summaries")
                .and_then(Value::as_bool),
            Some(true)
        );
        // Keys already present in the dynamic template are never overwritten.
        assert_eq!(
            template
                .get("supports_parallel_tool_calls")
                .and_then(Value::as_bool),
            Some(false)
        );
        assert_eq!(
            template.get("context_window").and_then(Value::as_u64),
            Some(272_000)
        );
        // Optional capability fields must NOT be backfilled: for the catalog
        // parser "missing" means the parser default, not the static
        // template's value.
        assert!(template.get("supports_search_tool").is_none());
        assert!(template.get("supports_image_detail_original").is_none());
        assert!(template.get("web_search_tool_type").is_none());

        // A cache template missing supports_parallel_tool_calls gets the
        // static gpt-5.5 default backfilled (codex 0.148.0 rejects the
        // catalog without it, #6661).
        let mut stale = json!({ "slug": "gpt-5.5" });
        fill_template_fields_from_static(&mut stale);
        assert_eq!(
            stale
                .get("supports_parallel_tool_calls")
                .and_then(Value::as_bool),
            Some(true)
        );
    }

    #[test]
    fn proxy_chat_catalog_entries_carry_reasoning_summaries_flag() {
        // End to end: a stale dynamic template, once backfilled, must yield
        // catalog entries codex 0.144.5+ can parse.
        let mut template = json!({ "slug": "gpt-5.5" });
        fill_template_fields_from_static(&mut template);
        let specs = vec![CodexCatalogModelSpec {
            model: "k3".to_string(),
            display_name: Some("Kimi K3".to_string()),
            context_window: Some(262_144),
            supports_parallel_tool_calls: None,
            input_modalities: None,
            base_instructions: None,
            reasoning_levels: None,
            default_reasoning_level: None,
        }];
        let catalog = codex_model_catalog_from_specs(
            &specs,
            &template,
            CodexCatalogToolProfile::ProxyChat,
            128_000,
        );
        assert_eq!(
            catalog["models"][0]
                .get("supports_reasoning_summaries")
                .and_then(Value::as_bool),
            Some(true)
        );
        assert_eq!(
            catalog["models"][0]
                .get("supports_parallel_tool_calls")
                .and_then(Value::as_bool),
            Some(true)
        );
    }

    #[test]
    fn provider_catalog_models_do_not_inherit_hidden_template_visibility() {
        let template = json!({ "slug": "gpt-5.5", "visibility": "hide" });
        let settings = json!({
            "modelCatalog": { "models": [
                { "model": "glm-5.3-flash" },
                { "model": "glm-5.3" }
            ] }
        });
        let specs = codex_catalog_model_specs(&settings);
        let catalog = codex_model_catalog_from_specs(
            &specs,
            &template,
            CodexCatalogToolProfile::ProxyChat,
            128_000,
        );
        let models = catalog["models"].as_array().unwrap();
        assert_eq!(models.len(), 2);
        for model in models {
            assert_eq!(model["visibility"], "list");
        }
        assert_eq!(template["visibility"], "hide");
    }

    #[test]
    fn codex_model_catalog_uses_provider_models_and_context() {
        let template = json!({
            "slug": "gpt-5.5",
            "display_name": "GPT-5.5",
            "description": "Frontier model",
            "base_instructions": "gpt-5.5 base instructions",
            "model_messages": {
                "instructions_template": "gpt-5.5 instructions template",
                "instructions_variables": {
                    "personality_default": "",
                    "personality_friendly": "",
                    "personality_pragmatic": ""
                }
            },
            "additional_speed_tiers": ["fast"],
            "service_tiers": [
                {
                    "id": "priority",
                    "name": "Fast",
                    "description": "1.5x speed, increased usage"
                }
            ],
            "availability_nux": {
                "message": "GPT-5.5 is now available."
            },
            "upgrade": {
                "target": "gpt-5.5"
            },
            "context_window": 272000,
            "max_context_window": 272000
        });
        let settings = json!({
            "modelCatalog": {
                "models": [
                    {
                        "model": "deepseek-v4-flash",
                        "displayName": "DeepSeek V4 Flash",
                        "contextWindow": "64000"
                    },
                    {
                        "model": "kimi-k2",
                        "display_name": "Kimi K2"
                    }
                ]
            }
        });
        let specs = codex_catalog_model_specs(&settings);
        let catalog = codex_model_catalog_from_specs(
            &specs,
            &template,
            CodexCatalogToolProfile::ProxyChat,
            128_000,
        );
        let models = catalog
            .get("models")
            .and_then(|value| value.as_array())
            .expect("models should be an array");

        assert_eq!(models.len(), 2);
        assert_eq!(
            models[0].get("slug").and_then(|value| value.as_str()),
            Some("deepseek-v4-flash")
        );
        assert_eq!(
            models[0]
                .get("context_window")
                .and_then(|value| value.as_u64()),
            Some(64_000)
        );
        assert_eq!(
            models[1]
                .get("context_window")
                .and_then(|value| value.as_u64()),
            Some(128_000)
        );
        assert!(
            models[0].get("model_messages").is_some(),
            "Codex requires model_messages in custom catalogs"
        );
        assert_eq!(
            models[0]
                .get("base_instructions")
                .and_then(|value| value.as_str()),
            Some("gpt-5.5 base instructions")
        );
        assert_eq!(
            models[0].get("model_messages"),
            template.get("model_messages"),
            "custom catalog entries should keep the gpt-5.5 agent template"
        );
        assert_eq!(
            models[0].get("additional_speed_tiers"),
            Some(&json!([])),
            "generated third-party entries should not inherit OpenAI speed tiers"
        );
        assert!(
            models[0]
                .get("availability_nux")
                .is_some_and(|value| value.is_null()),
            "generated third-party entries should not inherit GPT-5.5 launch messaging"
        );
    }

    #[test]
    fn native_responses_catalog_honors_per_model_reasoning_levels() {
        // The native template only declares none/high. A per-model
        // reasoningLevels override must replace supported_reasoning_levels and
        // pick a sensible default_reasoning_level.
        let settings = json!({
            "modelCatalog": {
                "models": [
                    {
                        "model": "deepseek-v4-flash",
                        "reasoningLevels": ["none", "low", "medium", "high", "xhigh", "max"],
                        "defaultReasoningLevel": "xhigh"
                    },
                    {
                        "model": "no-default-model",
                        "reasoningLevels": ["low", "medium", "high"]
                    },
                    {
                        "model": "template-default-model",
                        "reasoningLevels": ["none", "high", "xhigh"]
                    },
                    {
                        "model": "dirty-levels",
                        "reasoningLevels": ["none", "bogus", "high", ""]
                    },
                    {
                        "model": "unordered-model",
                        "reasoningLevels": ["xhigh", "low", "bogus", "low"],
                        "defaultReasoningLevel": "bogus"
                    },
                    {
                        "model": "single-none-model",
                        "reasoningLevels": ["none"]
                    },
                    {
                        "model": "absent-levels-model"
                    }
                ]
            }
        });

        let catalog = codex_model_catalog_from_settings(
            &settings,
            "",
            CodexCatalogToolProfile::NativeResponses,
        )
        .expect("catalog generation should not error")
        .expect("non-empty modelCatalog must yield a catalog");

        let models = catalog["models"].as_array().expect("models array");
        let efforts = |index: usize| -> Vec<String> {
            models[index]["supported_reasoning_levels"]
                .as_array()
                .expect("supported_reasoning_levels array")
                .iter()
                .filter_map(|level| level.get("effort").and_then(|v| v.as_str()))
                .map(str::to_string)
                .collect()
        };

        // Explicit default wins.
        assert_eq!(
            efforts(0),
            vec!["none", "low", "medium", "high", "xhigh", "max"]
        );
        assert_eq!(
            models[0]
                .get("default_reasoning_level")
                .and_then(|v| v.as_str()),
            Some("xhigh")
        );

        // No explicit default: falls back to the last (highest) declared level.
        assert_eq!(efforts(1), vec!["low", "medium", "high"]);
        assert_eq!(
            models[1]
                .get("default_reasoning_level")
                .and_then(|v| v.as_str()),
            Some("high")
        );

        // Template default ("high") is kept when it is still in the list.
        assert_eq!(efforts(2), vec!["none", "high", "xhigh"]);
        assert_eq!(
            models[2]
                .get("default_reasoning_level")
                .and_then(|v| v.as_str()),
            Some("high")
        );

        // Unknown / empty efforts are dropped; the default still resolves to
        // a supported level (the template default, "high").
        assert_eq!(efforts(3), vec!["none", "high"]);
        assert_eq!(
            models[3]
                .get("default_reasoning_level")
                .and_then(|v| v.as_str()),
            Some("high")
        );

        // Declaration order is normalized to canonical order, duplicates and
        // an unknown explicit default are dropped, and the fallback picks the
        // highest supported level in canonical order (not the last declared
        // one, and never an unknown effort).
        assert_eq!(efforts(4), vec!["low", "xhigh"]);
        assert_eq!(
            models[4]
                .get("default_reasoning_level")
                .and_then(|v| v.as_str()),
            Some("xhigh")
        );

        // A single declared level collapses the picker: Codex applies the only
        // level directly instead of offering a choice. The template default
        // ("high") is no longer in the list, so the default falls back to the
        // highest supported level, i.e. "none". This is how a model that
        // ignores reasoning effort must be declared — leaving
        // `reasoningLevels` out inherits the template's none/high pair and
        // re-exposes the very picker we want to avoid.
        assert_eq!(efforts(5), vec!["none"]);
        assert_eq!(
            models[5]
                .get("default_reasoning_level")
                .and_then(|v| v.as_str()),
            Some("none")
        );

        // Guards the inheritance the comment above depends on: with no
        // declaration at all the entry keeps the native template's none/high
        // pair and its "high" default.
        assert_eq!(efforts(6), vec!["none", "high"]);
        assert_eq!(
            models[6]
                .get("default_reasoning_level")
                .and_then(|v| v.as_str()),
            Some("high")
        );
    }

    #[test]
    fn vendor_catalog_honors_per_model_reasoning_levels() {
        // The DeepSeek official catalog declares low/high/max; a per-model
        // override must win over the official entry.
        let settings = json!({
            "modelCatalog": {
                "models": [
                    {
                        "model": "deepseek-v4-flash",
                        "reasoningLevels": ["none", "low", "medium", "high", "xhigh", "max"],
                        "defaultReasoningLevel": "xhigh"
                    }
                ]
            }
        });

        let catalog = codex_model_catalog_from_settings(
            &settings,
            DEEPSEEK_NATIVE_CONFIG,
            CodexCatalogToolProfile::NativeResponses,
        )
        .expect("vendor catalog generation should not error")
        .expect("non-empty modelCatalog must yield a catalog");

        let entry = &catalog["models"][0];
        let efforts: Vec<&str> = entry["supported_reasoning_levels"]
            .as_array()
            .expect("supported_reasoning_levels array")
            .iter()
            .filter_map(|level| level.get("effort").and_then(|v| v.as_str()))
            .collect();
        assert_eq!(
            efforts,
            vec!["none", "low", "medium", "high", "xhigh", "max"]
        );
        assert_eq!(
            entry
                .get("default_reasoning_level")
                .and_then(|v| v.as_str()),
            Some("xhigh")
        );
    }

    #[test]
    fn vendor_catalog_unknown_model_does_not_inherit_flagship_modalities() {
        // A vision variant not in the official DeepSeek catalog must not
        // inherit the flagship entry's text-only modalities; the registry /
        // fail-open logic should resolve it as image-capable instead.
        let settings = json!({
            "modelCatalog": {
                "models": [
                    {
                        "model": "deepseek-v4-flash-vision-exp",
                        "displayName": "DeepSeek V4 Flash Vision Exp"
                    }
                ]
            }
        });

        let catalog = codex_model_catalog_from_settings(
            &settings,
            DEEPSEEK_NATIVE_CONFIG,
            CodexCatalogToolProfile::NativeResponses,
        )
        .expect("vendor catalog generation should not error")
        .expect("non-empty modelCatalog must yield a catalog");

        let modalities: Vec<&str> = catalog["models"][0]["input_modalities"]
            .as_array()
            .expect("input_modalities array")
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert_eq!(
            modalities,
            vec!["text", "image"],
            "unknown vision model must not inherit the flagship's text-only modalities"
        );
    }

    #[test]
    fn vendor_catalog_unknown_model_explicit_modalities_override() {
        // An explicit user inputModalities declaration must win over the
        // registry/fail-open resolution even for unmatched models.
        let settings = json!({
            "modelCatalog": {
                "models": [
                    {
                        "model": "deepseek-v4-flash-vision-exp",
                        "inputModalities": ["text"]
                    }
                ]
            }
        });

        let catalog = codex_model_catalog_from_settings(
            &settings,
            DEEPSEEK_NATIVE_CONFIG,
            CodexCatalogToolProfile::NativeResponses,
        )
        .expect("vendor catalog generation should not error")
        .expect("non-empty modelCatalog must yield a catalog");

        let modalities: Vec<&str> = catalog["models"][0]["input_modalities"]
            .as_array()
            .expect("input_modalities array")
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert_eq!(modalities, vec!["text"]);
    }

    #[test]
    fn vendor_catalog_matched_model_keeps_vendor_modalities() {
        // A model that IS in the official catalog must keep the vendor's
        // declared modalities verbatim (deepseek-v4-pro is text-only there).
        let settings = json!({
            "modelCatalog": {
                "models": [
                    {
                        "model": "deepseek-v4-pro",
                        "displayName": "DeepSeek V4 Pro"
                    }
                ]
            }
        });

        let catalog = codex_model_catalog_from_settings(
            &settings,
            DEEPSEEK_NATIVE_CONFIG,
            CodexCatalogToolProfile::NativeResponses,
        )
        .expect("vendor catalog generation should not error")
        .expect("non-empty modelCatalog must yield a catalog");

        let modalities: Vec<&str> = catalog["models"][0]["input_modalities"]
            .as_array()
            .expect("input_modalities array")
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert_eq!(modalities, vec!["text"]);
    }

    #[test]
    fn catalog_infers_image_input_independently_of_tool_profile() {
        // Start from a deliberately text-only template to prove that every
        // profile overwrites template defaults with shared capability logic.
        let template = json!({
            "input_modalities": ["text"],
            "apply_patch_tool_type": "freeform"
        });
        let specs = vec![
            CodexCatalogModelSpec {
                model: "gpt-5.4".to_string(),
                display_name: Some("GPT 5.4".to_string()),
                context_window: Some(128_000),
                supports_parallel_tool_calls: None,
                input_modalities: None,
                base_instructions: None,
                reasoning_levels: None,
                default_reasoning_level: None,
            },
            CodexCatalogModelSpec {
                model: "qwen/qwen3-coder-plus".to_string(),
                display_name: Some("Qwen3 Coder Plus".to_string()),
                context_window: Some(128_000),
                supports_parallel_tool_calls: None,
                input_modalities: None,
                base_instructions: None,
                reasoning_levels: None,
                default_reasoning_level: None,
            },
            CodexCatalogModelSpec {
                model: "deepseek/deepseek-v4-flash-0731".to_string(),
                display_name: Some("DeepSeek V4 Flash 0731".to_string()),
                context_window: Some(128_000),
                supports_parallel_tool_calls: None,
                input_modalities: None,
                base_instructions: None,
                reasoning_levels: None,
                default_reasoning_level: None,
            },
            CodexCatalogModelSpec {
                model: "glm-5.2v".to_string(),
                display_name: Some("GLM 5.2V".to_string()),
                context_window: Some(128_000),
                supports_parallel_tool_calls: None,
                input_modalities: None,
                base_instructions: None,
                reasoning_levels: None,
                default_reasoning_level: None,
            },
            CodexCatalogModelSpec {
                model: "deepseek-v4-flash".to_string(),
                display_name: Some("Explicit Visual Override".to_string()),
                context_window: Some(128_000),
                supports_parallel_tool_calls: None,
                input_modalities: Some(vec!["text".to_string(), "image".to_string()]),
                base_instructions: None,
                reasoning_levels: None,
                default_reasoning_level: None,
            },
            CodexCatalogModelSpec {
                model: "custom-text-alias".to_string(),
                display_name: Some("Explicit Text Override".to_string()),
                context_window: Some(128_000),
                supports_parallel_tool_calls: None,
                input_modalities: Some(vec!["text".to_string()]),
                base_instructions: None,
                reasoning_levels: None,
                default_reasoning_level: None,
            },
        ];

        for profile in [
            CodexCatalogToolProfile::ProxyChat,
            CodexCatalogToolProfile::Copilot,
            CodexCatalogToolProfile::NativeResponses,
            CodexCatalogToolProfile::Anthropic,
        ] {
            let catalog = codex_model_catalog_from_specs(&specs, &template, profile, 128_000);
            let models = catalog["models"].as_array().expect("models array");
            let modalities = |slug: &str| {
                models
                    .iter()
                    .find(|entry| entry["slug"] == slug)
                    .and_then(|entry| entry.get("input_modalities"))
                    .cloned()
                    .unwrap_or(Value::Null)
            };

            assert_eq!(modalities("gpt-5.4"), json!(["text", "image"]));
            assert_eq!(modalities("qwen/qwen3-coder-plus"), json!(["text"]));
            assert_eq!(
                modalities("deepseek/deepseek-v4-flash-0731"),
                json!(["text"]),
                "OpenRouter's dated DeepSeek Flash alias is text-only"
            );
            assert_eq!(modalities("glm-5.2v"), json!(["text", "image"]));
            assert_eq!(
                modalities("deepseek-v4-flash"),
                json!(["text", "image"]),
                "explicit provider metadata must override the text-only registry"
            );
            assert_eq!(modalities("custom-text-alias"), json!(["text"]));
        }
    }

    #[test]
    fn native_responses_catalog_always_carries_base_instructions() {
        // Regression guard for the "missing field `base_instructions`" parse
        // error: Codex refuses to load a model catalog whose entries lack
        // base_instructions. Synthesized presets carry no per-row override, so
        // the entry MUST inherit the template's neutral default rather than
        // dropping the field entirely.
        let settings = json!({
            "modelCatalog": { "models": [{ "model": "qwen3-coder-plus" }] }
        });

        let catalog = codex_model_catalog_from_settings(
            &settings,
            "",
            CodexCatalogToolProfile::NativeResponses,
        )
        .expect("native catalog generation should not error")
        .expect("non-empty modelCatalog must yield a catalog");

        let base = catalog["models"][0]
            .get("base_instructions")
            .and_then(|v| v.as_str());
        assert!(
            base.is_some_and(|s| !s.trim().is_empty()),
            "every native entry must carry a non-empty base_instructions (Codex requires it)"
        );
    }

    #[test]
    fn deepseek_host_native_catalog_mirrors_official_entries() {
        // DeepSeek publishes an official Codex models.json (freeform
        // apply_patch + GPT-5 harness + low/high/max reasoning levels). For a
        // deepseek.com native provider the generated catalog must mirror it
        // verbatim instead of the stripped neutral template — the harness
        // tells the model to use apply_patch, so stripping the tool while
        // keeping the harness would be self-inconsistent.
        let settings = json!({
            "modelCatalog": {
                "models": [
                    { "model": "deepseek-flash", "displayName": "DeepSeek Flash" },
                    { "model": "deepseek-v4-pro", "contextWindow": 500_000 }
                ]
            }
        });

        let catalog = codex_model_catalog_from_settings(
            &settings,
            DEEPSEEK_NATIVE_CONFIG,
            CodexCatalogToolProfile::NativeResponses,
        )
        .expect("vendor catalog generation should not error")
        .expect("non-empty modelCatalog must yield a catalog");

        let flash = &catalog["models"][0];
        assert_eq!(
            flash.get("slug").and_then(|v| v.as_str()),
            Some("deepseek-flash")
        );
        assert_eq!(
            flash.get("apply_patch_tool_type").and_then(|v| v.as_str()),
            Some("freeform"),
            "official DeepSeek entries keep the freeform apply_patch grant"
        );
        assert!(
            flash
                .get("base_instructions")
                .and_then(|v| v.as_str())
                .is_some_and(|s| s.starts_with("You are Codex, an agent based on GPT-5")),
            "official GPT-5 harness must survive verbatim"
        );
        let efforts: Vec<&str> = flash["supported_reasoning_levels"]
            .as_array()
            .expect("official reasoning levels array")
            .iter()
            .filter_map(|level| level.get("effort").and_then(|v| v.as_str()))
            .collect();
        assert_eq!(efforts, vec!["low", "high", "max"]);
        // DeepSeek has no tool_search support; `true` makes Codex defer MCP
        // tools behind tool search, so none can ever be called (#6647).
        assert_eq!(flash.get("supports_search_tool"), Some(&json!(false)));
        assert_eq!(
            flash.get("web_search_tool_type").and_then(|v| v.as_str()),
            Some("text")
        );
        assert_eq!(
            flash.get("supports_reasoning_summaries"),
            Some(&json!(true))
        );
        // deepseek-flash accepts image input per the vendor's own catalog and
        // vision guide (api-docs.deepseek.com/guides/vision); the legacy
        // deepseek-v4-flash alias routes to it and must not be gated (#7283).
        assert_eq!(
            flash.get("input_modalities"),
            Some(&json!(["text", "image"]))
        );
        assert!(
            flash.get("model_messages").is_some(),
            "official entries are mirrored verbatim, incl. model_messages"
        );
        // No explicit contextWindow on the row: the official 1m window must
        // survive instead of being clobbered by the 128k default.
        assert_eq!(
            flash.get("context_window").and_then(|v| v.as_u64()),
            Some(1_048_576)
        );
        // Explicit user display name still wins over the official one.
        assert_eq!(
            flash.get("display_name").and_then(|v| v.as_str()),
            Some("DeepSeek Flash")
        );

        let pro = &catalog["models"][1];
        assert_eq!(
            pro.get("slug").and_then(|v| v.as_str()),
            Some("deepseek-v4-pro")
        );
        // Explicit user context window override wins…
        assert_eq!(
            pro.get("context_window").and_then(|v| v.as_u64()),
            Some(500_000)
        );
        assert_eq!(
            pro.get("max_context_window").and_then(|v| v.as_u64()),
            Some(500_000)
        );
        // …while the untouched official display name is kept.
        assert_eq!(
            pro.get("display_name").and_then(|v| v.as_str()),
            Some("DeepSeek-V4-Pro")
        );
    }

    #[test]
    fn deepseek_official_catalog_unknown_model_clones_flagship() {
        // A user-added model id the official file doesn't know keeps the
        // gateway's capability profile (clone of the flagship entry) without
        // impersonating it: own slug/name, demoted priority, and the official
        // context window rather than the 128k synthetic default.
        let settings = json!({
            "modelCatalog": { "models": [{ "model": "deepseek-v4-lite" }] }
        });

        let catalog = codex_model_catalog_from_settings(
            &settings,
            DEEPSEEK_NATIVE_CONFIG,
            CodexCatalogToolProfile::NativeResponses,
        )
        .expect("vendor catalog generation should not error")
        .expect("non-empty modelCatalog must yield a catalog");

        let entry = &catalog["models"][0];
        assert_eq!(
            entry.get("slug").and_then(|v| v.as_str()),
            Some("deepseek-v4-lite")
        );
        assert_eq!(
            entry.get("display_name").and_then(|v| v.as_str()),
            Some("deepseek-v4-lite")
        );
        assert!(
            entry
                .get("priority")
                .and_then(|v| v.as_u64())
                .is_some_and(|p| p >= 1000),
            "clones must sort after official entries"
        );
        assert_eq!(
            entry.get("apply_patch_tool_type").and_then(|v| v.as_str()),
            Some("freeform")
        );
        assert_eq!(
            entry.get("context_window").and_then(|v| v.as_u64()),
            Some(1_048_576),
            "absent contextWindow keeps the flagship's official window"
        );
        assert!(entry
            .get("base_instructions")
            .and_then(|v| v.as_str())
            .is_some_and(|s| !s.trim().is_empty()));
    }

    #[test]
    fn deepseek_official_catalog_legacy_flash_alias_stays_image_capable() {
        // The vendor's catalog now ships `deepseek-flash` only; the legacy
        // `deepseek-v4-flash` id the preset defaulted to is still accepted by
        // the API and routes to the same vision-capable Flash model, so it must
        // clone the flagship and resolve image-capable instead of being gated
        // text-only (#7283).
        let settings = json!({
            "modelCatalog": { "models": [{ "model": "deepseek-v4-flash" }] }
        });

        let catalog = codex_model_catalog_from_settings(
            &settings,
            DEEPSEEK_NATIVE_CONFIG,
            CodexCatalogToolProfile::NativeResponses,
        )
        .expect("vendor catalog generation should not error")
        .expect("non-empty modelCatalog must yield a catalog");

        let entry = &catalog["models"][0];
        assert_eq!(
            entry.get("slug").and_then(|v| v.as_str()),
            Some("deepseek-v4-flash")
        );
        assert_eq!(
            entry.get("input_modalities"),
            Some(&json!(["text", "image"])),
            "the legacy alias routes to the vision-capable Flash model and must fail open"
        );
    }

    #[test]
    fn official_vendor_catalog_gated_by_native_profile_and_host() {
        // The official mirror is a capability GRANT, so the gate must be
        // narrow: native `/responses` profile AND the vendor's own host. Chat
        // runs through the proxy converter (gpt-5.5 contract), the Anthropic
        // transform drops custom tools, and aggregators hosting the same
        // model may reject freeform tools — all of them keep their templates.
        assert!(codex_official_vendor_catalog_models(
            DEEPSEEK_NATIVE_CONFIG,
            CodexCatalogToolProfile::NativeResponses
        )
        .is_some_and(|models| !models.is_empty()));

        for profile in [
            CodexCatalogToolProfile::ProxyChat,
            CodexCatalogToolProfile::Copilot,
            CodexCatalogToolProfile::Anthropic,
        ] {
            assert!(
                codex_official_vendor_catalog_models(DEEPSEEK_NATIVE_CONFIG, profile).is_none(),
                "only the NativeResponses profile may mirror the official catalog"
            );
        }

        let minimax_config = r#"model = "MiniMax-M3"
model_provider = "custom"

[model_providers.custom]
name = "minimax"
base_url = "https://api.minimaxi.com/v1"
wire_api = "responses"
"#;
        assert!(
            codex_official_vendor_catalog_models(
                minimax_config,
                CodexCatalogToolProfile::NativeResponses
            )
            .is_none(),
            "non-DeepSeek native hosts keep the neutral template"
        );
        assert!(
            codex_official_vendor_catalog_models("", CodexCatalogToolProfile::NativeResponses)
                .is_none()
        );
    }

    #[test]
    fn proxy_catalog_profiles_keep_apply_patch_and_disable_original_image_detail() {
        let template = load_codex_native_responses_template();
        let specs = vec![CodexCatalogModelSpec {
            model: "x".to_string(),
            display_name: Some("x".to_string()),
            context_window: Some(128_000),
            supports_parallel_tool_calls: None,
            input_modalities: None,
            base_instructions: None,
            reasoning_levels: None,
            default_reasoning_level: None,
        }];
        let mut proxy_template = template.clone();
        proxy_template["apply_patch_tool_type"] = json!("freeform");
        proxy_template["supports_image_detail_original"] = json!(true);
        for profile in [
            CodexCatalogToolProfile::ProxyChat,
            CodexCatalogToolProfile::Copilot,
        ] {
            let catalog = codex_model_catalog_from_specs(&specs, &proxy_template, profile, 128_000);
            assert_eq!(
                catalog["models"][0]["apply_patch_tool_type"],
                json!("freeform")
            );
            assert_eq!(
                catalog["models"][0]["supports_image_detail_original"],
                json!(false)
            );
        }
    }

    #[test]
    fn catalog_web_search_policy_keeps_copilot_and_anthropic_disabled_without_models() {
        let config = "model = \"MiniMax-M3\"\n";
        for (settings, has_catalog) in [
            (json!({}), false),
            (
                json!({"modelCatalog": {"models": [{"model": "MiniMax-M3"}]}}),
                true,
            ),
        ] {
            for (profile, disabled) in [
                (CodexCatalogToolProfile::Copilot, true),
                (CodexCatalogToolProfile::Anthropic, true),
                (CodexCatalogToolProfile::ProxyChat, false),
                (CodexCatalogToolProfile::NativeResponses, has_catalog),
            ] {
                assert_eq!(
                    codex_disables_web_search(&settings, config, profile),
                    disabled,
                    "{profile:?}, catalog={has_catalog}"
                );
                if !has_catalog {
                    assert!(plan_codex_model_catalog(&settings, config, profile)
                        .unwrap()
                        .catalog
                        .is_none());
                }
            }
        }
    }

    #[test]
    fn copilot_catalog_preserves_context_and_explicit_parallel_capabilities() {
        let settings = json!({
            "modelCatalog": {
                "models": [
                    { "model": "claude-sonnet-5", "contextWindow": 400000 },
                    { "model": "parallel-model", "supportsParallelToolCalls": true },
                    { "model": "serial-model", "supports_parallel_tool_calls": false }
                ]
            }
        });
        let template = load_codex_classic_tool_template();
        assert_eq!(template["supports_parallel_tool_calls"], json!(true));
        let catalog = codex_model_catalog_from_specs(
            &codex_catalog_model_specs(&settings),
            &template,
            CodexCatalogToolProfile::Copilot,
            128_000,
        );
        let models = catalog["models"].as_array().unwrap();
        assert_eq!(models.len(), 3);
        assert_eq!(models[0]["context_window"], json!(400000));
        assert_eq!(models[0]["max_context_window"], json!(400000));
        for (entry, parallel) in models.iter().zip([false, true, false]) {
            assert_eq!(entry["supports_parallel_tool_calls"], json!(parallel));
            assert!(entry["base_instructions"].is_string());
            for key in CODEX_CATALOG_PARSER_REQUIRED_FIELDS {
                assert!(entry.get(*key).is_some(), "{key} is required by Codex");
            }
        }
    }

    #[test]
    fn web_search_blacklist_disables_only_known_reject_gateways() {
        let cfg = |model: &str, base_url: &str| {
            format!(
                "model_provider = \"custom\"\nmodel = \"{model}\"\n\n[model_providers.custom]\nname = \"x\"\nbase_url = \"{base_url}\"\nwire_api = \"responses\"\n"
            )
        };

        // Blacklisted by host (first-party reject gateways) → disable.
        for (model, host) in [
            ("mimo-v2.5-pro", "https://api.xiaomimimo.com/v1"),
            ("mimo-v2.5", "https://token-plan-cn.xiaomimimo.com/v1"),
            ("LongCat-2.0", "https://api.longcat.chat/openai/v1"),
            ("MiniMax-M3", "https://api.minimax.io/v1"),
            ("MiniMax-M3", "https://api.minimaxi.com/v1"),
            // Use an alias to exercise host detection independently of the
            // MiniMax model-prefix fallback.
            ("custom-model", "https://api.minimax.cn/v1"),
            ("step-4-flash", "https://api.stepfun.com/v1"),
            ("step-4-flash", "https://api.stepfun.ai/v1"),
            ("deepseek-v4-pro", "https://qianfan.baidubce.com/v2"),
            (
                "astron-code-latest",
                "https://maas-coding-api.cn-huabei-1.xf-yun.com/v1",
            ),
            ("glm-5.3", "https://open.bigmodel.cn/api/v1"),
            ("glm-5.3", "https://api.z.ai/api/v1"),
        ] {
            assert!(
                codex_native_gateway_rejects_web_search(&cfg(model, host)),
                "{host} should be blacklisted"
            );
        }

        // Blacklisted by MODEL brand even on an aggregator host (SiliconFlow
        // fronting a reject vendor's model) → disable.
        for (model, host) in [
            ("MiniMax-M3", "https://api.siliconflow.cn/v1"),
            ("MiniMaxAI/MiniMax-M3", "https://api.siliconflow.cn/v1"),
            ("mimo-v2.5-pro", "https://some-aggregator.example/v1"),
            ("zai-org/glm-5.3", "https://some-aggregator.example/v1"),
            (
                "qwen/qwen3-coder-plus",
                "https://some-aggregator.example/v1",
            ),
        ] {
            assert!(
                codex_native_gateway_rejects_web_search(&cfg(model, host)),
                "{model} @ {host} should be blacklisted by model brand"
            );
        }

        // Qwen3-Coder is blacklisted by model, not by DashScope host. This keeps
        // general Qwen models that support built-in web_search on the same host
        // enabled while protecting the native qwen3-coder-plus preset.
        assert!(codex_native_gateway_rejects_web_search(&cfg(
            "qwen3-coder-plus",
            "https://dashscope.aliyuncs.com/compatible-mode/v1",
        )));
        assert!(!codex_native_gateway_rejects_web_search(&cfg(
            "qwen3.7-plus",
            "https://dashscope.aliyuncs.com/compatible-mode/v1",
        )));

        // NOT blacklisted → keep Codex default (relays/GPT, DouBao, general Qwen,
        // and any unknown provider incl. an aggregator serving a non-reject model).
        for (model, host) in [
            ("gpt-5.5", "https://www.packyapi.com/v1"),
            ("gpt-5-codex", "https://aihubmix.com/v1"),
            (
                "doubao-seed-2-1-pro-260628",
                "https://ark.cn-beijing.volces.com/api/v3",
            ),
            ("Pro/moonshotai/Kimi-K2.6", "https://api.siliconflow.cn/v1"),
            // Host-label matching: `z.ai` / `bigmodel.cn` must not swallow
            // unrelated domains that merely contain them as a substring.
            ("gpt-5.5", "https://api.xyz.ai/v1"),
            ("gpt-5.5", "https://viz.ai/v1"),
            ("gpt-5.5", "https://notbigmodel.cn/v1"),
            ("gpt-5.5", "https://z.ai.example.com/v1"),
            ("gpt-5.5", "https://api.stepfun.com.example.com/v1"),
        ] {
            assert!(
                !codex_native_gateway_rejects_web_search(&cfg(model, host)),
                "{model} @ {host} should NOT be blacklisted"
            );
        }
    }

    #[test]
    fn url_host_matcher_uses_label_boundaries() {
        let hosts = &["z.ai", "bigmodel.cn"];
        for url in [
            "https://api.z.ai/api/v1",
            "https://open.bigmodel.cn/api/v1",
            "https://Open.BigModel.cn/api/coding/paas/v4",
            "https://user:pw@api.z.ai:8443/api/v1?x=1#f",
            "z.ai",
            "api.z.ai.",
        ] {
            assert!(codex_url_host_matches_any(url, hosts), "{url}");
        }
        for url in [
            "https://api.xyz.ai/v1",
            "https://viz.ai/v1",
            "https://z.ai.example.com/v1",
            "https://notbigmodel.cn/v1",
            "https://example.com/z.ai/v1",
            "https://example.com/?next=https://api.z.ai",
            "",
        ] {
            assert!(!codex_url_host_matches_any(url, hosts), "{url}");
        }
        assert_eq!(codex_url_host("https://[::1]:8080/v1"), "::1");
        assert_eq!(codex_url_host("HTTP://Example.COM:80"), "example.com");
    }

    /// The auto-review model chosen on a card is written to every row of that card's model catalog (the main model
    /// can be any row); when it is not in the model list nothing is written and Codex's default is used.
    #[test]
    fn card_auto_review_model_is_written_to_every_catalog_row() {
        let config = "model = \"deepseek-v4-pro\"\n";
        let settings = |auto_review: &str| {
            json!({
                "modelCatalog": {
                    "models": [
                        { "model": "deepseek-v4-pro" },
                        { "model": "deepseek-v4-flash" }
                    ],
                    "autoReviewModel": auto_review
                }
            })
        };
        let profile = CodexCatalogToolProfile::NativeResponses;

        let catalog =
            codex_model_catalog_from_settings(&settings(" deepseek-v4-flash "), config, profile)
                .unwrap()
                .expect("catalog");
        assert_eq!(
            auto_review_overrides(&catalog),
            vec![Some("deepseek-v4-flash"); 2]
        );

        for not_written in ["", "codex-auto-review"] {
            let catalog =
                codex_model_catalog_from_settings(&settings(not_written), config, profile)
                    .unwrap()
                    .expect("catalog");
            assert_eq!(
                auto_review_overrides(&catalog),
                vec![None; 2],
                "{not_written:?}"
            );
        }
    }

    /// Runs `f` with the official list replaced by `rows` (on this thread).
    fn with_official_models<T>(rows: Vec<Value>, f: impl FnOnce() -> T) -> T {
        CODEX_OPENAI_OFFICIAL_MODELS_OVERRIDE.with(|slot| *slot.borrow_mut() = Some(rows));
        let out = f();
        CODEX_OPENAI_OFFICIAL_MODELS_OVERRIDE.with(|slot| *slot.borrow_mut() = None);
        out
    }

    #[test]
    fn official_models_match_like_codex() {
        let rows = official_gpt_rows();
        let found = |model: &str| {
            find_codex_official_model(model, &rows)
                .and_then(|row| row["slug"].as_str())
                .map(str::to_string)
        };
        // Longest prefix.
        assert_eq!(found("gpt-6-sol").as_deref(), Some("gpt-6-sol"));
        assert_eq!(found("gpt-6-sol-high").as_deref(), Some("gpt-6-sol"));
        assert_eq!(found("gpt-6-luna").as_deref(), Some("gpt-6"));
        // One simple namespace level removed.
        assert_eq!(found("openai/gpt-5.5").as_deref(), Some("gpt-5.5"));
        assert_eq!(found("my_relay-1/gpt-6-sol").as_deref(), Some("gpt-6-sol"));
        assert_eq!(found("a/b/gpt-5.5"), None);
        assert_eq!(found("bad ns/gpt-5.5"), None);
        assert_eq!(found("/gpt-5.5"), None);
        // Case-sensitive, the same as Codex.
        assert_eq!(found("GPT-5.5"), None);
        assert_eq!(found("gpt-5"), None);
        assert_eq!(found("glm-5"), None);
    }

    #[test]
    fn official_gpt_rows_honor_explicit_context_windows() {
        with_official_models(official_gpt_rows(), || {
            for profile in [
                CodexCatalogToolProfile::NativeResponses,
                CodexCatalogToolProfile::ProxyChat,
            ] {
                let models = catalog_for(
                    json!([
                        { "model": "gpt-6-sol", "contextWindow": 1_050_000 },
                        { "model": "openai/gpt-5.5", "contextWindow": "512000" },
                        { "model": "gpt-6-sol-high", "contextWindow": 128_000 },
                        { "model": "gpt-6", "contextWindow": "" }
                    ]),
                    "",
                    profile,
                );
                for (model, window) in models.iter().zip([1_050_000, 512_000, 128_000]) {
                    assert_eq!(model["context_window"], window);
                    assert_eq!(model["max_context_window"], window);
                    assert_eq!(model["auto_compact_token_limit"], window * 9 / 10);
                    assert_eq!(model["effective_context_window_percent"], 95);
                    assert_eq!(model["apply_patch_tool_type"], "freeform");
                }
                assert_eq!(
                    models[0]["model_messages"]["instructions_template"],
                    "GPT-6 Sol prompt"
                );
                assert_eq!(models[3]["context_window"], 272_000);
                assert_eq!(models[3]["max_context_window"], 872_000);
                assert_eq!(models[3]["auto_compact_token_limit"], 244_800);
            }
        });
    }

    #[test]
    fn official_gpt_rows_honor_global_context_window_overrides() {
        with_official_models(official_gpt_rows(), || {
            let models = catalog_for(
                json!([
                    { "model": "gpt-6-sol" },
                    { "model": "gpt-5.5", "contextWindow": 512_000 }
                ]),
                "model_context_window = 1000000\nmodel_auto_compact_token_limit = 900000\n",
                CodexCatalogToolProfile::NativeResponses,
            );
            for model in models {
                // Codex clamps config overrides to max_context_window, so both must match.
                assert_eq!(model["context_window"], 1_000_000);
                assert_eq!(model["max_context_window"], 1_000_000);
                assert_eq!(model["auto_compact_token_limit"], 900_000);
            }
        });
    }

    #[test]
    fn anthropic_and_deepseek_rows_do_not_mirror_openai() {
        let (anthropic, deepseek) = with_official_models(official_gpt_rows(), || {
            (
                catalog_for(
                    json!([{ "model": "gpt-6-sol" }]),
                    "",
                    CodexCatalogToolProfile::Anthropic,
                ),
                catalog_for(
                    json!([{ "model": "gpt-6-sol" }]),
                    DEEPSEEK_NATIVE_CONFIG,
                    CodexCatalogToolProfile::NativeResponses,
                ),
            )
        });
        // The Responses→Anthropic conversion drops custom tools: the generic template is still used.
        assert!(anthropic[0].get("model_messages").is_none());
        assert!(anthropic[0].get("apply_patch_tool_type").is_none());
        // DeepSeek's official gateway goes by its own model catalog.
        assert_ne!(
            deepseek[0]["model_messages"]["instructions_template"],
            "GPT-6 Sol prompt"
        );
    }

    #[test]
    #[serial]
    fn codex_cli_candidates_are_non_empty() {
        let _home = CodexLiveTestHome::new();
        let candidates = codex_cli_candidates();
        assert!(
            candidates
                .iter()
                .any(|candidate| candidate == Path::new("codex")),
            "codex CLI candidates must include the PATH entry"
        );
    }

    #[test]
    fn bundled_models_tell_a_missing_cli_apart_from_a_failing_one() {
        let dir = tempfile::tempdir().expect("create temp dir");
        let missing = dir.path().join("missing-codex");
        let pick = |catalog: &Value| catalog.get("models").cloned();
        assert_eq!(
            first_bundled_catalog(vec![missing.clone()], pick).err(),
            Some(CodexBundledModelsError::NoCli)
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let script = |name: &str, body: &str| {
                let path = dir.path().join(name);
                fs::write(&path, format!("#!/bin/sh\n{body}\n")).expect("write script");
                fs::set_permissions(&path, fs::Permissions::from_mode(0o755))
                    .expect("chmod script");
                path
            };
            let failing = script("failing-codex", "echo boom >&2; exit 1");
            let working = script("working-codex", r#"echo '{"models":[{"slug":"x"}]}'"#);

            // A command line was found but failed to run: this must not be reported as not found.
            assert!(matches!(
                first_bundled_catalog(vec![missing.clone(), failing.clone()], pick),
                Err(CodexBundledModelsError::Failed(detail)) if detail.contains("boom")
            ));
            // Earlier failures do not get in the way of a later candidate that works.
            assert_eq!(
                first_bundled_catalog(vec![missing, failing, working], pick).ok(),
                Some(json!([{ "slug": "x" }]))
            );
        }
    }

    #[test]
    fn codex_bundled_models_command_uses_expected_program_and_args() {
        let command = codex_bundled_models_command(Path::new("codex"));
        assert_eq!(command.get_program(), "codex");
        assert_eq!(
            command
                .get_args()
                .map(|arg| arg.to_string_lossy().into_owned())
                .collect::<Vec<_>>(),
            ["debug", "models", "--bundled"]
        );
    }

    #[test]
    fn codex_cli_candidates_include_user_node_manager_bins() {
        let temp_home = tempfile::tempdir().expect("create temp home");
        let home = temp_home.path();
        let expected = [
            home.join(".nvm/versions/node/v22.14.0/bin/codex"),
            home.join(".volta/bin/codex"),
            home.join(".asdf/shims/codex"),
            home.join(".local/share/mise/shims/codex"),
            home.join(".local/share/fnm/node-versions/v22.14.0/installation/bin/codex"),
        ];

        for candidate in &expected {
            std::fs::create_dir_all(candidate.parent().expect("candidate parent"))
                .expect("create candidate parent");
            std::fs::write(candidate, "").expect("create candidate");
        }

        let mut candidates = Vec::new();
        let mut seen = HashSet::new();
        push_home_codex_cli_candidates(&mut candidates, &mut seen, home);

        for candidate in expected {
            assert!(
                candidates.contains(&candidate),
                "user-level Codex CLI candidate should be discovered: {}",
                candidate.display()
            );
        }
    }

    #[test]
    fn codex_cli_candidates_deduplicate_entries() {
        let temp_home = tempfile::tempdir().expect("create temp home");
        let home = temp_home.path();
        let candidate = home.join(".volta/bin/codex");
        std::fs::create_dir_all(candidate.parent().expect("candidate parent"))
            .expect("create candidate parent");
        std::fs::write(&candidate, "").expect("create candidate");

        let mut candidates = Vec::new();
        let mut seen = HashSet::new();
        push_existing_codex_cli_candidate(&mut candidates, &mut seen, candidate.clone());
        push_home_codex_cli_candidates(&mut candidates, &mut seen, home);

        assert_eq!(
            candidates.iter().filter(|path| **path == candidate).count(),
            1,
            "duplicate candidates should be removed"
        );
    }

    #[test]
    fn codex_cli_candidates_include_desktop_app_bundles_and_layouts() {
        let temp_home = tempfile::tempdir().expect("create temp home");
        let applications = temp_home.path().join("Applications");
        let current_layout = CODEX_DESKTOP_CLI_IN_BUNDLE[0];
        let legacy_layout = CODEX_DESKTOP_CLI_IN_BUNDLE[1];
        let chatgpt_current = desktop_cli(&applications, "ChatGPT.app", current_layout);
        let chatgpt_legacy = desktop_cli(&applications, "ChatGPT.app", legacy_layout);
        // Codex.app, from before the rename, only has the old layout (openai/codex#48052).
        let codex_legacy = desktop_cli(&applications, "Codex.app", legacy_layout);
        for path in [&chatgpt_current, &chatgpt_legacy, &codex_legacy] {
            create_cli_candidate(path);
        }

        let mut candidates = Vec::new();
        let mut seen = HashSet::new();
        push_desktop_codex_cli_candidates(&mut candidates, &mut seen, temp_home.path());

        let position = |path: &Path| {
            candidates
                .iter()
                .position(|candidate| candidate == path)
                .unwrap_or_else(|| panic!("missing desktop candidate {}", path.display()))
        };
        assert!(position(&chatgpt_current) < position(&chatgpt_legacy));
        // When both are present ChatGPT.app is the newer one and is used first.
        assert!(position(&chatgpt_legacy) < position(&codex_legacy));
    }

    #[test]
    fn codex_cli_candidates_try_the_newest_desktop_version_first() {
        let temp = tempfile::tempdir().expect("create temp dir");
        let root = temp.path();
        let now = std::time::SystemTime::now();
        // Sorted by directory name in descending order, 0.99.0 would come first.
        let older = root.join("0.99.0").join("codex.exe");
        let newer = root.join("0.162.0").join("codex.exe");
        create_cli_candidate(&older);
        create_cli_candidate(&newer);
        set_mtime(&older, now - std::time::Duration::from_secs(3600));
        set_mtime(&newer, now);
        std::fs::create_dir_all(root.join("logs")).expect("create dir without codex.exe");

        let mut candidates = Vec::new();
        let mut seen = HashSet::new();
        push_codex_cli_candidates_newest_first(&mut candidates, &mut seen, root, "codex.exe");

        assert_eq!(candidates, vec![newer, older]);
    }

    #[test]
    #[serial]
    fn codex_cli_candidates_try_the_desktop_app_cli_after_standalone_installs() {
        let test_home = CodexLiveTestHome::new();
        let home = test_home.dir.path();
        let standalone = home.join(".volta/bin/codex");
        let desktop = desktop_cli(
            &home.join("Applications"),
            "ChatGPT.app",
            CODEX_DESKTOP_CLI_IN_BUNDLE[0],
        );
        create_cli_candidate(&standalone);
        create_cli_candidate(&desktop);

        let candidates = codex_cli_candidates();
        let position = |path: &Path| {
            candidates
                .iter()
                .position(|candidate| candidate == path)
                .unwrap_or_else(|| panic!("missing candidate {}", path.display()))
        };

        // Someone with a standalone CLI still uses it first; the desktop app's CLI is only the fallback.
        assert!(position(&standalone) < position(&desktop));
    }

    #[test]
    fn classic_tool_template_keeps_the_classic_tool_contract() {
        let template = load_codex_classic_tool_template();
        assert_eq!(template["slug"], "gpt-5.5");
        // The conversion layer is written against this set of tools: freeform apply_patch and unified_exec, with
        // the Skills and plugin usage instructions.
        assert_eq!(template["apply_patch_tool_type"], "freeform");
        assert_eq!(template["shell_type"], "unified_exec");
        assert_eq!(template["include_skills_usage_instructions"], true);
        assert_eq!(template["include_plugin_usage_instructions"], true);
        // Code mode, v2 sub-agents and experimental tools exist only in newer official entries and must not be
        // carried over to third-party models.
        assert!(template.get("tool_mode").is_none());
        assert!(template.get("multi_agent_version").is_none());
        assert_eq!(template["experimental_supported_tools"], json!([]));
        assert_eq!(template["visibility"], "list");
    }

    #[test]
    #[serial]
    fn proxy_chat_catalog_ignores_codex_models_cache() {
        let home = CodexLiveTestHome::new();
        let codex_dir = home.dir.path().join(".codex");
        std::fs::create_dir_all(&codex_dir).expect("create codex dir");
        std::fs::write(
            codex_dir.join("models_cache.json"),
            json!({ "models": [{
                "slug": "gpt-5.5",
                "visibility": "hide",
                "shell_type": "shell_command",
                "tool_mode": "code_mode_only",
                "base_instructions": "cached"
            }] })
            .to_string(),
        )
        .expect("write models cache");

        let settings = json!({ "modelCatalog": { "models": [{ "model": "glm-5.3" }] } });
        let config_text = "model_provider = \"custom\"\nmodel = \"glm-5.3\"\n\n[model_providers.custom]\nname = \"x\"\nbase_url = \"https://open.bigmodel.cn/api/coding/paas/v4\"\nwire_api = \"chat\"\n";
        let catalog = codex_model_catalog_from_settings(
            &settings,
            config_text,
            CodexCatalogToolProfile::ProxyChat,
        )
        .expect("build catalog")
        .expect("catalog");
        let entry = &catalog["models"][0];
        assert_eq!(entry["slug"], "glm-5.3");
        assert_eq!(entry["shell_type"], "unified_exec");
        assert!(entry.get("tool_mode").is_none());
        assert_ne!(entry["base_instructions"], "cached");
    }

    #[test]
    fn static_template_has_required_keys() {
        let template = load_codex_classic_tool_template();
        for key in &[
            "model_messages",
            "base_instructions",
            "context_window",
            "display_name",
        ] {
            assert!(
                template.get(key).is_some(),
                "static template must contain key '{key}'"
            );
        }
    }
}
