//! What a Claude Code card means for one session: which of Claude Code's settings are the card's own (where its
//! requests go, with what credential, to which models, in which protocol), and the temporary settings file a
//! session on a card is started with (`--settings`), which lies over the person's own `settings.json`.

use std::path::Path;

use serde_json::{json, Map, Value};

use shoal_base::config::{atomic_write_private, get_claude_settings_path};
use shoal_base::database::{lock_conn, Database};
use shoal_base::error::AppError;

use crate::live::parse_json;

/// How Claude Code marks a model as having the window of a million tokens, at the end of its name.
pub const ONE_M_CONTEXT_MARKER: &str = "[1m]";

/// Claude Code's protocol selectors.
///
/// `CLAUDE_CODE_USE_` cannot be matched by prefix: the same prefix also has feature switches that have nothing to
/// do with a provider, such as `USE_POWERSHELL_TOOL`, `USE_NATIVE_FILE_SEARCH`, `USE_COWORK_PLUGINS` and
/// `USE_CCR_V2` (checked against Claude Code 2.1.282). Every `CLAUDE_CODE_USE_*` that a preset uses must be here.
pub const CLAUDE_PROTOCOL_SELECTORS: &[&str] = &[
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "CLAUDE_CODE_USE_GATEWAY",
    "CLAUDE_CODE_USE_MANTLE",
    "CLAUDE_CODE_USE_ANTHROPIC_AWS",
    "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
];

/// The prefixes in `env` under which every key belongs to connection and authentication: `ANTHROPIC_*` is the
/// address, the credentials, the model name of each tier and custom headers; `AWS_*` is Bedrock's region and
/// credentials; `VERTEX_REGION_*` is Vertex's per-model regions.
pub const CLAUDE_FLOOR_ENV_PREFIXES: &[&str] = &["ANTHROPIC_", "AWS_", "VERTEX_REGION_"];

/// The key fields in `env` that are listed by name (besides the protocol selectors).
pub const CLAUDE_FLOOR_ENV_KEYS: &[&str] = &[
    "CLAUDE_CODE_SUBAGENT_MODEL",
    "CLAUDE_CODE_SUBAGENT_MODEL_FORCE",
    "CLOUD_ML_REGION",
    // The path of the Vertex credentials.
    "GOOGLE_APPLICATION_CREDENTIALS",
    // A subscription account's long-lived token and the keys that go with it.
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
    "CLAUDE_CODE_OAUTH_SCOPES",
    // Goes with the top-level apiKeyHelper.
    "CLAUDE_CODE_API_KEY_HELPER_TTL_MS",
];

/// Whether this key, in the `env` of Claude Code's `settings.json`, is a key field.
///
/// The frontend's preset scan (`tests/config/claudeKeyFields.json`) mirrors this list, and the tests below keep
/// the two the same.
pub fn claude_floor_env(key: &str) -> bool {
    CLAUDE_FLOOR_ENV_PREFIXES
        .iter()
        .any(|prefix| key.starts_with(prefix))
        || CLAUDE_PROTOCOL_SELECTORS.contains(&key)
        || CLAUDE_FLOOR_ENV_KEYS.contains(&key)
        || (key.starts_with("CLAUDE_CODE_SKIP_") && key.ends_with("_AUTH"))
}

/// The key fields at the top level of Claude Code's `settings.json`.
pub const CLAUDE_FLOOR_TOP: &[&str] = &[
    "apiKeyHelper",
    "apiBaseUrl",
    "primaryModel",
    "smallFastModel",
    // The real key that the old Bedrock API Key preset wrote at the top level.
    "apiKey",
    // The choice `/model` saves, which belongs to the provider in use at the time.
    "model",
    // The fallback model chain; model IDs mapped to provider-specific IDs (such as a Bedrock ARN).
    "fallbackModel",
    "modelOverrides",
    // The rows of the `/model` picker: in stack mode the Stack models the app lists, otherwise not kept.
    "modelPicker",
    // The advisor is only available on the Anthropic API.
    "advisorModel",
    // The credential commands of Bedrock / Vertex.
    "awsAuthRefresh",
    "awsCredentialExport",
    "gcpAuthRefresh",
];

pub fn claude_floor_top(key: &str) -> bool {
    CLAUDE_FLOOR_TOP.contains(&key)
}

/// A Claude Code provider's own fields (in `env`).
pub const CLAUDE_EXCLUSIVE_ENV: &[&str] = &[
    // AtlasCloud, Soshow and others do not accept experimental beta headers.
    "CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS",
    // DeepSeek and others validate tool schemas strictly; with the Artifact tool every request gets a 400.
    "CLAUDE_CODE_DISABLE_ARTIFACT",
    // Off by default on a third-party address; it can only be on when the upstream forwards tool_reference blocks.
    "ENABLE_TOOL_SEARCH",
    // Compatibility options that the official docs give for proxies, gateways and third parties.
    "CLAUDE_CODE_DISABLE_THINKING",
    "DISABLE_INTERLEAVED_THINKING",
    "CLAUDE_CODE_ALWAYS_ENABLE_EFFORT",
    "CLAUDE_CODE_EXTRA_BODY",
    "CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING",
    // Only the official endpoint supports auto mode's server-side classifier; behind a gateway it must be set to
    // 0, or the session gets stuck on a blocking prompt (a compatibility option the official docs give for
    // proxies and gateways).
    "CLAUDE_CODE_AUTO_MODE_SERVER",
    // Window settings: their values depend on the upstream model's context window.
    "CLAUDE_CODE_MAX_CONTEXT_TOKENS",
    "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
    "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
    "CLAUDE_CODE_DISABLE_1M_CONTEXT",
    "CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT",
    // Fetches the model list from ANTHROPIC_BASE_URL: a gateway needs it (including the Stack models in local
    // router mode), and the user may also have set it globally themselves.
    "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY",
];

pub fn claude_exclusive_env(key: &str) -> bool {
    CLAUDE_EXCLUSIVE_ENV.contains(&key)
}

/// Leftovers in Claude Code's `env` (the key, and the values the app once wrote for it).
pub const CLAUDE_RESIDUE_ENV: &[(&str, &[&str])] = &[
    (
        "CLAUDE_CODE_MAX_CONTEXT_TOKENS",
        &["262144", "372000", "983616"],
    ),
    (
        "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
        &["262144", "372000", "1000000"],
    ),
    ("CLAUDE_CODE_MAX_OUTPUT_TOKENS", &["131072"]),
];

/// The ways a leftover value may be written in JSON: presets write a string, and a few old rows wrote a number.
pub fn residue_values(values: &[&str]) -> Vec<Value> {
    values
        .iter()
        .flat_map(|value| {
            let number = value.parse::<u64>().ok().map(Value::from);
            std::iter::once(Value::String((*value).to_string())).chain(number)
        })
        .collect()
}

/// The old Bedrock API Key preset wrote the key in a top-level `apiKey`; this is the variable Claude Code reads.
const BEDROCK_BEARER_ENV: &str = "AWS_BEARER_TOKEN_BEDROCK";

/// The keys a provider owns in `settings.json`.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ClaudeProjection {
    /// The top-level key fields (`model`, `apiKeyHelper` and so on).
    pub top: Map<String, Value>,
    /// The key fields in `env` (address, credentials, model names, protocol selectors).
    pub env: Map<String, Value>,
    /// The provider's own fields in `env` (compatibility switches, window sizes).
    pub exclusive: Map<String, Value>,
}

impl ClaudeProjection {
    /// Takes the key fields and the provider's own fields from a provider row (or the editor's full config).
    ///
    /// Existing Bedrock API Key rows are converted here: when Bedrock is selected and the top level has an
    /// `apiKey`, it is projected as `env.AWS_BEARER_TOKEN_BEDROCK` (a value already in `env` wins); the row itself
    /// is not rewritten.
    pub fn of(settings: &Value) -> Self {
        let mut projection = Self::default();
        if let Some(root) = settings.as_object() {
            for (key, value) in root {
                if claude_floor_top(key) {
                    projection.top.insert(key.clone(), value.clone());
                }
            }
        }
        if let Some(env) = settings.get("env").and_then(Value::as_object) {
            for (key, value) in env {
                if claude_floor_env(key) {
                    projection.env.insert(key.clone(), value.clone());
                } else if claude_exclusive_env(key) {
                    projection.exclusive.insert(key.clone(), value.clone());
                }
            }
        }

        if projection
            .env
            .get("CLAUDE_CODE_USE_BEDROCK")
            .is_some_and(is_truthy)
        {
            if let Some(key) = projection.top.shift_remove("apiKey") {
                projection
                    .env
                    .entry(BEDROCK_BEARER_ENV.to_string())
                    .or_insert(key);
            }
        }
        projection
    }
}

fn is_truthy(value: &Value) -> bool {
    match value {
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().is_some_and(|n| n != 0.0),
        Value::String(text) => matches!(
            text.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        ),
        _ => false,
    }
}

/// Claude Code declares a context window of one million tokens with the `[1M]` suffix; upstream APIs usually do
/// not accept this local capability marker, so it has to be stripped before forwarding.
pub fn strip_one_m_suffix_for_upstream(model: &str) -> &str {
    let trimmed = model.trim_end();
    let marker = ONE_M_CONTEXT_MARKER.as_bytes();
    let bytes = trimmed.as_bytes();
    if bytes.len() >= marker.len()
        && bytes[bytes.len() - marker.len()..].eq_ignore_ascii_case(marker)
    {
        return trimmed[..trimmed.len() - marker.len()].trim_end();
    }
    model
}

/// The description of a Stack model in the picker: `<upstream model> · <window>`. The display name may be one the
/// user made up and the id carries a prefix, so this is the only place that shows the real upstream model name;
/// the provider's name is already in the display name and is not repeated. With the window unknown (`0`), only
/// the model name is written.
pub fn model_description(model: &str, window: u64) -> String {
    match window_label(window) {
        Some(window) => format!("{model} · {window}"),
        None => model.to_string(),
    }
}

/// A model's description in "Open terminal"'s menu: `<provider> · <upstream model> · <window>`; without a provider
/// name, the same as [`model_description`].
pub fn provider_model_description(provider_name: &str, model: &str, window: u64) -> String {
    let description = model_description(model, window);
    match provider_name.trim() {
        "" => description,
        name => format!("{name} · {description}"),
    }
}

/// The short form of a window: whole millions as `1M`, otherwise thousands as `256K`, under a thousand as it is.
fn window_label(window: u64) -> Option<String> {
    match window {
        0 => None,
        w if w % 1_000_000 == 0 => Some(format!("{}M", w / 1_000_000)),
        w if w >= 1_000 => Some(format!("{}K", (w + 500) / 1_000)),
        w => Some(w.to_string()),
    }
}

/// The `/model` menu in the temporary `--settings` file of "Open terminal". `modelPicker` wins whole by level and
/// is never merged: left out, the menu that routing or stack mode put in the user-level `settings.json` would leak
/// into this terminal, which reaches one provider only. Lists only the tiers the card sets itself (connected
/// directly, Claude Code does not fall an alias back to `ANTHROPIC_MODEL`), each by its alias, as the built-in menu
/// does; with none set, an empty menu, which shows the built-in one.
pub(crate) fn terminal_model_picker(env: &Map<String, Value>, provider_name: &str) -> Value {
    // In the order of Claude Code's own menu
    const TIERS: [(&str, &str); 4] = [
        ("opus", "Opus"),
        ("fable", "Fable"),
        ("sonnet", "Sonnet"),
        ("haiku", "Haiku"),
    ];
    let rows: Vec<Value> = TIERS
        .into_iter()
        .filter_map(|(alias, label)| {
            let key = format!("ANTHROPIC_DEFAULT_{}_MODEL", alias.to_ascii_uppercase());
            let upstream = env_string(env, &key)?;
            let model = strip_one_m_suffix_for_upstream(upstream).trim();
            let name = env_string(env, &format!("{key}_NAME"))
                .or(Some(model).filter(|model| !model.is_empty()))
                .unwrap_or(upstream);
            let description = env_string(env, &format!("{key}_DESCRIPTION"))
                .map(str::to_string)
                .unwrap_or_else(|| {
                    let window = if has_one_m_marker(upstream) {
                        1_000_000
                    } else {
                        0
                    };
                    provider_model_description(provider_name, model, window)
                });
            Some(json!({
                "model": alias,
                "label": format!("{label} · {name}"),
                "description": description,
            }))
        })
        .collect();
    // With rows, only the Default row and these are shown
    json!({ "replaceBuiltInOptions": !rows.is_empty(), "options": rows })
}

pub(crate) fn env_string<'a>(env: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    env.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

pub(crate) fn has_one_m_marker(model: &str) -> bool {
    model
        .trim_end()
        .to_ascii_lowercase()
        .ends_with(ONE_M_CONTEXT_MARKER)
}

/// The keys the person's settings have and a session on a card must not take over: the card reaches one source
/// only, and these belong to another (with the values they have now).
#[derive(Debug, Default, PartialEq)]
pub struct SwitchDrops {
    pub env: Map<String, Value>,
    pub top: Map<String, Value>,
}

/// What of `live` (the person's `settings.json`) a session on `card` shadows. The card's temporary `--settings`
/// file lies over the user-level file, `env` merged key by key and the top level overridden key by key, so a key of
/// another source comes into the session unless the file blanks it: every key that says where requests go, with
/// what credential, to which model and in which protocol, where the card does not set it itself; a source's own
/// compatibility switches and window sizes, where `prev` (the card the old app last wrote into the file) brought
/// them and they still have its value; and the window sizes older versions wrote that would overrun any other
/// source. The person's own global settings stay.
pub fn switch_drops(live: &Value, prev: Option<&Value>, card: &Value) -> SwitchDrops {
    let target = ClaudeProjection::of(card);
    let brought = prev.map(ClaudeProjection::of).unwrap_or_default().exclusive;
    let mut drops = SwitchDrops::default();
    for (key, value) in live.as_object().into_iter().flatten() {
        if claude_floor_top(key) && !target.top.contains_key(key) {
            drops.top.insert(key.clone(), value.clone());
        }
    }
    for (key, value) in live
        .get("env")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
    {
        if target.env.contains_key(key) || target.exclusive.contains_key(key) {
            continue;
        }
        let residue = CLAUDE_RESIDUE_ENV
            .iter()
            .any(|(name, values)| name == key && residue_values(values).contains(value));
        if claude_floor_env(key) || brought.get(key) == Some(value) || residue {
            drops.env.insert(key.clone(), value.clone());
        }
    }
    drops
}

/// [`switch_drops`] for the person's settings as they are now. The card the old app last wrote into them is the
/// one its database still marks as current: the app itself writes none.
pub fn claude_switch_drops(db: &Database, card: &Value) -> Result<SwitchDrops, AppError> {
    let path = get_claude_settings_path();
    let pre = crate::live::read_current(&path)?;
    let (live, _) = parse_json(&path, pre.as_deref())?;
    let prev: Option<Value> = {
        let conn = lock_conn!(db.conn);
        conn.query_row(
            "SELECT settings_config FROM providers WHERE app_type = 'claude' AND is_current = 1 LIMIT 1",
            [],
            |row| row.get::<_, String>(0),
        )
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
    };
    Ok(switch_drops(&live, prev.as_ref(), card))
}

/// Writes the claude config file (it holds credentials, 0600).
///
/// This file lies over the user-level `settings.json`: `env` is merged key by key and the top level is overridden
/// key by key. So:
/// - `modelPicker` must always be written: it wins whole by level, and left out, the menu of routing / stack mode
///   would leak into this terminal, where picking from it sends another provider's model to this card;
/// - the keys a switch would clear and the card does not have (`drops`) are written as empty values to block them:
///   Claude Code treats an empty string as unset (tested on 2.1.314: the local router's placeholder credential is
///   no longer sent with requests, and a tier that is not configured goes back to the built-in model).
pub(crate) fn write_claude_config(
    config_file: &Path,
    env_vars: &[(String, String)],
    provider_name: &str,
    drops: &SwitchDrops,
) -> Result<(), String> {
    let mut config_obj = serde_json::Map::new();
    let mut env_obj = serde_json::Map::new();

    for (key, value) in env_vars {
        env_obj.insert(key.clone(), Value::String(value.clone()));
    }

    let model_picker = terminal_model_picker(&env_obj, provider_name);
    for key in drops.env.keys() {
        env_obj
            .entry(key.clone())
            .or_insert_with(|| Value::String(String::new()));
    }
    for (key, value) in &drops.top {
        let empty = match value {
            Value::String(_) => Value::String(String::new()),
            Value::Object(_) => Value::Object(serde_json::Map::new()),
            Value::Array(_) => Value::Array(Vec::new()),
            _ => continue,
        };
        config_obj.insert(key.clone(), empty);
    }
    config_obj.insert("env".to_string(), Value::Object(env_obj));
    config_obj.insert("modelPicker".to_string(), model_picker);

    let config_json =
        serde_json::to_string_pretty(&config_obj).map_err(|e| format!("序列化配置失败: {e}"))?;

    atomic_write_private(config_file, config_json.as_bytes())
        .map_err(|e| format!("写入配置文件失败: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_floor_covers_connection_keys() {
        for key in [
            "ANTHROPIC_BASE_URL",
            "ANTHROPIC_AUTH_TOKEN",
            "ANTHROPIC_DEFAULT_FABLE_MODEL",
            "ANTHROPIC_CUSTOM_HEADERS",
            "CLAUDE_CODE_USE_BEDROCK",
            "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
            "AWS_REGION",
            "AWS_BEARER_TOKEN_BEDROCK",
            "VERTEX_REGION_CLAUDE_4_5_SONNET",
            "CLOUD_ML_REGION",
            "GOOGLE_APPLICATION_CREDENTIALS",
            "CLAUDE_CODE_OAUTH_TOKEN",
            "CLAUDE_CODE_SUBAGENT_MODEL",
        ] {
            assert!(claude_floor_env(key), "{key} should be a key field");
        }
        for key in ["apiKeyHelper", "apiKey", "model", "modelOverrides"] {
            assert!(claude_floor_top(key), "{key} should be a key field");
        }
    }

    #[test]
    fn claude_floor_leaves_feature_switches_alone() {
        for key in [
            "CLAUDE_CODE_USE_POWERSHELL_TOOL",
            "CLAUDE_CODE_USE_NATIVE_FILE_SEARCH",
            "CLAUDE_CODE_USE_COWORK_PLUGINS",
            "CLAUDE_CODE_USE_CCR_V2",
            "CLAUDE_CODE_SKIP_PROMPT_HISTORY",
            "API_TIMEOUT_MS",
            "DISABLE_TELEMETRY",
            // A provider's own fields are not key fields.
            "CLAUDE_CODE_DISABLE_ARTIFACT",
            "CLAUDE_CODE_MAX_CONTEXT_TOKENS",
        ] {
            assert!(!claude_floor_env(key), "{key} must stay a user key");
        }
        for key in [
            "hooks",
            "enabledPlugins",
            "permissions",
            "statusLine",
            "env",
        ] {
            assert!(!claude_floor_top(key), "{key} must stay a user key");
        }
    }

    #[test]
    fn exclusive_fields_never_overlap_key_fields() {
        for key in CLAUDE_EXCLUSIVE_ENV {
            assert!(!claude_floor_env(key), "{key} is listed twice");
        }
        for key in crate::codex_project::CODEX_EXCLUSIVE_TOP {
            assert!(
                !crate::codex_project::CODEX_FLOOR_TOP.contains(key),
                "{key} is listed twice"
            );
        }
    }

    #[test]
    fn residue_keys_are_provider_exclusive_fields() {
        for (key, _) in CLAUDE_RESIDUE_ENV {
            assert!(CLAUDE_EXCLUSIVE_ENV.contains(key), "{key}");
        }
        let pairs: usize = CLAUDE_RESIDUE_ENV
            .iter()
            .map(|(_, values)| values.len())
            .sum();
        assert_eq!(pairs, 7, "the list is frozen");
    }

    #[test]
    fn residue_matches_string_and_number_spellings() {
        assert_eq!(
            residue_values(&["131072"]),
            vec![json!("131072"), json!(131072)]
        );
    }

    #[test]
    fn switch_drops_are_what_the_switch_clears() {
        // The person's file as the old app's router left it: the router's address and placeholder credential, its
        // ids on the tiers, the menu, `/model`'s choice, the window limit it brought; and the person's own global
        // settings.
        let live = json!({
            "env": {
                "ANTHROPIC_BASE_URL": "http://127.0.0.1:15821",
                "ANTHROPIC_AUTH_TOKEN": "SHOAL_WORKBENCH_PROXY",
                "ANTHROPIC_DEFAULT_OPUS_MODEL": "ccs-claude-kimi--k3[1M]",
                "ANTHROPIC_DEFAULT_SONNET_MODEL": "ccs-claude-kimi--k3[1M]",
                "CLAUDE_CODE_MAX_CONTEXT_TOKENS": "128000",
                "CLAUDE_CODE_DISABLE_ARTIFACT": "1",
                "API_TIMEOUT_MS": "600000"
            },
            "model": "ccs-claude-kimi--k3[1M]",
            "modelPicker": { "replaceBuiltInOptions": true, "options": [] },
            "hooks": {}
        });
        let prev = json!({ "env": { "CLAUDE_CODE_MAX_CONTEXT_TOKENS": "128000" } });
        let card = json!({ "env": {
            "ANTHROPIC_BASE_URL": "https://api.deepseek.com/anthropic",
            "ANTHROPIC_API_KEY": "sk",
            "ANTHROPIC_DEFAULT_SONNET_MODEL": "deepseek-v4-pro"
        }});
        let drops = switch_drops(&live, Some(&prev), &card);
        let keys = |map: &Map<String, Value>| map.keys().cloned().collect::<Vec<_>>();
        // Not what the card has (the address, sonnet); not the person's own global settings and the rest
        assert_eq!(
            keys(&drops.env),
            [
                "ANTHROPIC_AUTH_TOKEN",
                "ANTHROPIC_DEFAULT_OPUS_MODEL",
                "CLAUDE_CODE_MAX_CONTEXT_TOKENS"
            ]
        );
        assert_eq!(keys(&drops.top), ["model", "modelPicker"]);
        assert_eq!(drops.top["model"], "ccs-claude-kimi--k3[1M]");
        // with no card known to have brought it, a window size is the person's own, unless it is one of the sizes
        // older versions wrote
        assert!(!switch_drops(&live, None, &card)
            .env
            .contains_key("CLAUDE_CODE_MAX_CONTEXT_TOKENS"));
        let old = json!({ "env": { "CLAUDE_CODE_MAX_CONTEXT_TOKENS": 983616, "CLAUDE_CODE_MAX_OUTPUT_TOKENS": "64000" } });
        assert_eq!(
            keys(&switch_drops(&old, None, &card).env),
            ["CLAUDE_CODE_MAX_CONTEXT_TOKENS"]
        );
    }
}
