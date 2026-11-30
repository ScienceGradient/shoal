//! Codex on a key card: `codex` is started on the card for that one process, and `config.toml` is not written.
//!
//! It is done with `codex -c key=value`, but `-c` merges into `config.toml` level by level (tested on 0.164):
//! given a whole table for `model_providers.custom`, the keys of the table on disk that it does not override
//! (request headers, query parameters, the bearer token) stay, and a top-level key can only be changed, not
//! removed. So every key a card owns is written out explicitly here:
//!
//! - The route table: the key is passed through an environment variable named by `env_key`, which keeps it off the
//!   command line and also beats an `experimental_bearer_token` left in the table on disk (tested: `env_key` comes
//!   first). If that table still has keys that cannot be overridden, the launch is refused, so that another
//!   provider's credentials or parameters are not sent to this one.
//! - Top-level key fields and the provider's own fields: those on the card are written as they are. Those the card
//!   lacks but the person's file has belong to something else (the old app wrote a card's settings into the file
//!   when it switched to it); where possible they get a value that acts as if unset (this model's default in the
//!   model catalog; without a catalog, see [`CODEX_DEFAULT_EFFORT`]), and where there is no such value the launch
//!   is refused.
//!
//! On the client's own card plain `codex` is run: the file is Codex's own, and the model and effort level the
//! person chose in Codex apply. Any other card that follows Codex's own sign-in (an official card, a card without
//! a route) cannot be given to one process and is refused, as is a card that worked only through the old app's
//! local router. Every launch points `CODEX_HOME` at the folder the app knows as Codex's, so Codex reads the same
//! file that was checked here.

use serde_json::Value;
use toml_edit::{DocumentMut, Item, Table, TableLike, Value as TomlValue};

use shoal_base::config::{get_codex_config_dir, get_codex_config_path};
use shoal_base::error::AppError;

use crate::card::{provider_needs_routing, Provider};
use crate::codex_catalog::{
    codex_disables_web_search, codex_single_model_catalog, plan_codex_model_catalog,
    resolve_codex_catalog_tool_profile,
};
use crate::codex_project::{
    is_codex_official_provider, requires_openai_auth, row_catalog_pointer, CodexProjection, Route,
    RouteAuth, RowInput, CODEX_EXCLUSIVE_TOP, CODEX_FLOOR_NESTED, CODEX_FLOOR_TOP, ROUTE_ID,
    WEB_SEARCH_DISABLED,
};

/// The card's key is handed to Codex through this environment variable (the route table's `env_key`).
pub(crate) const API_KEY_ENV: &str = "SHOAL_WORKBENCH_CODEX_API_KEY";

/// The value written when the previous provider left a reasoning effort and this card has no model catalog. Left
/// unset, Codex sends no `reasoning.effort` for a model outside the catalog (tested on 0.164); `-c` cannot express
/// "send none", so this falls back to medium, which every provider accepts and which is better than carrying the
/// previous provider's xhigh. With a catalog, the model's default level in it is used, the same as when unset.
const CODEX_DEFAULT_EFFORT: &str = "medium";
/// The value written when the previous provider left an output verbosity: Codex sends it only for models that
/// support it and ignores it for the rest.
const CODEX_DEFAULT_VERBOSITY: &str = "medium";

/// What one terminal launch adds. With `overrides` empty, plain `codex` is run.
#[derive(Debug, Default)]
pub(crate) struct CodexTerminalLaunch {
    /// The values for `-c`, each one a `key path=TOML value`.
    pub overrides: Vec<String>,
    /// Environment variables for this process only.
    pub env: Vec<(&'static str, Option<String>)>,
    /// A model catalog for this launch only: the launcher writes it to a temporary file and points to it with
    /// [`catalog_override`].
    pub catalog: Option<Vec<u8>>,
}

pub(crate) fn terminal_launch(
    provider: &Provider,
    own: bool,
) -> Result<CodexTerminalLaunch, AppError> {
    if provider_needs_routing("codex", provider) {
        return Err(AppError::localized(
            "codex.terminal.needs_routing",
            format!("「{}」要经本地路由才能用，终端不能直连它", provider.name),
            format!(
                "\"{}\" only works through the local router, so a terminal can't connect to it directly",
                provider.name
            ),
        ));
    }
    // The client's own card is Codex's own files: `codex` as it is
    let mut launch = if own {
        CodexTerminalLaunch::default()
    } else {
        build(provider, &read_config_text())?
    };
    // What was checked is the directory the app manages (it can be changed in the settings), so Codex has to read
    // that directory too, not the default one or the one CODEX_HOME names in the shell.
    launch.env.push((
        CODEX_HOME_ENV,
        Some(get_codex_config_dir().to_string_lossy().into_owned()),
    ));
    Ok(launch)
}

const CODEX_HOME_ENV: &str = "CODEX_HOME";

/// The `-c` value that points to the temporary model catalog.
pub(crate) fn catalog_override(path: &str) -> String {
    format!("model_catalog_json={}", toml_string(path))
}

fn build(provider: &Provider, live_text: &str) -> Result<CodexTerminalLaunch, AppError> {
    let live = live_text.parse::<DocumentMut>().map_err(|err| {
        AppError::localized(
            "codex.terminal.live_unparsable",
            format!("Codex 的 config.toml 无法解析：{err}"),
            format!("Codex's config.toml cannot be parsed: {err}"),
        )
    })?;
    if live.get("profile").and_then(Item::as_str).is_some() {
        return Err(AppError::localized(
            "codex.terminal.profile_selected",
            "Codex 的 config.toml 选了 profile，它的设置会盖过终端的覆盖。请先切换到这张卡，再打开终端",
            "Codex's config.toml selects a profile, whose settings would override the terminal's. Switch to this provider first, then open the terminal",
        ));
    }
    let projection = project(provider)?;
    let mut launch = CodexTerminalLaunch::default();
    let mut uncovered = Vec::new();

    match &projection.route {
        Route::Custom { table, auth } => {
            let mut table = table.clone();
            if *auth == RouteAuth::Bearer {
                let key = table
                    .remove("experimental_bearer_token")
                    .and_then(|item| item.as_str().map(str::to_string));
                table.insert("env_key", toml_edit::value(API_KEY_ENV));
                launch.env.push((API_KEY_ENV, key));
            }
            let base = provider_table(&live, ROUTE_ID);
            // Whether a login is on disk was already worked into the live table when it was written.
            let login = base
                .and_then(|base| base.get("requires_openai_auth"))
                .and_then(Item::as_bool)
                .unwrap_or(false);
            table.insert(
                "requires_openai_auth",
                toml_edit::value(requires_openai_auth(*auth, login)),
            );
            if !table.contains_key("wire_api") {
                table.insert("wire_api", toml_edit::value("responses"));
            }
            if !table.contains_key("supports_websockets") {
                table.insert("supports_websockets", toml_edit::value(false));
            }
            if let Some(base) = base {
                uncovered_keys(
                    base,
                    &table,
                    &format!("model_providers.{ROUTE_ID}"),
                    true,
                    &mut uncovered,
                );
            }
            set(&mut launch, "model_provider", toml_string(ROUTE_ID));
            set(
                &mut launch,
                &format!("model_providers.{ROUTE_ID}"),
                render_table(&table),
            );
        }
        Route::BuiltIn { id, table } => {
            set(&mut launch, "model_provider", toml_string(id));
            if let Some(table) = table {
                if let Some(base) = provider_table(&live, id) {
                    uncovered_keys(
                        base,
                        table,
                        &format!("model_providers.{id}"),
                        true,
                        &mut uncovered,
                    );
                }
                set(
                    &mut launch,
                    &format!("model_providers.{id}"),
                    render_table(table),
                );
            }
        }
        Route::Official | Route::Default => {
            return Err(AppError::localized(
                "codex.terminal.follows_login",
                format!(
                    "「{}」跟着 Codex 自己的登录走，终端没法只对这一次换成它。请先切换到这张卡，再打开终端",
                    provider.name
                ),
                format!(
                    "\"{}\" uses Codex's own sign-in, which can't be swapped for a single terminal. Switch to this provider first, then open the terminal",
                    provider.name
                ),
            ));
        }
    }

    let mut top = projection.top.clone();
    top.extend(exclusive_of(provider, &projection));
    for (key, value) in &mut top {
        if key == "model_catalog_json" {
            *value = absolute_catalog_pointer(value);
        }
    }
    let model = top
        .iter()
        .find(|(key, _)| key == "model")
        .and_then(|(_, value)| value.as_str())
        .map(str::to_string);

    if row_catalog_pointer(&projection.top).is_none() {
        let config_text = projection.catalog_input_text();
        let profile = resolve_codex_catalog_tool_profile(provider);
        let mut catalog =
            plan_codex_model_catalog(&provider.settings_config, &config_text, profile)?.catalog;
        // On a switch, a card without a catalog removes `model_catalog_json`, which `-c` cannot do. So when the
        // previous provider left a pointer, a catalog is generated for this card's model to override it; otherwise
        // Codex would only know the previous provider's models.
        if catalog.is_none() && live.get("model_catalog_json").is_some() {
            if let Some(model) = model.as_deref() {
                catalog = Some(codex_single_model_catalog(model, &config_text, profile)?);
            }
        }
        launch.catalog = catalog
            .map(|catalog| serde_json::to_vec(&catalog))
            .transpose()
            .map_err(|err| AppError::Message(format!("序列化 Codex 模型目录失败: {err}")))?;
    }
    let entry = launch
        .catalog
        .as_deref()
        .and_then(|bytes| serde_json::from_slice::<Value>(bytes).ok())
        .and_then(|catalog| catalog_entry(&catalog, model.as_deref()?).cloned());
    let neutral = Neutral {
        model: model.as_deref(),
        entry: entry.as_ref(),
        catalog: launch.catalog.is_some(),
    };

    for (key, value) in &top {
        set(&mut launch, key, render_value(value));
    }
    for key in CODEX_FLOOR_TOP.iter().chain(CODEX_EXCLUSIVE_TOP) {
        if live.get(key).is_none() || top.iter().any(|(set_key, _)| set_key == key) {
            continue;
        }
        match neutral.top(key) {
            Leftover::Ignore => {}
            Leftover::Set(value) => set(&mut launch, key, value),
            Leftover::Uncovered => uncovered.push((*key).to_string()),
        }
    }

    for (path, value) in &projection.nested {
        set(&mut launch, &path.join("."), render_value(value));
    }
    for segments in CODEX_FLOOR_NESTED {
        let targeted = projection
            .nested
            .iter()
            .any(|(path, _)| path.iter().map(String::as_str).eq(segments.iter().copied()));
        if targeted || value_at(live.as_table(), segments).is_none() {
            continue;
        }
        let path = segments.join(".");
        match neutral.nested(segments) {
            Leftover::Ignore => {}
            Leftover::Set(value) => set(&mut launch, &path, value),
            Leftover::Uncovered => uncovered.push(path),
        }
    }

    if !uncovered.is_empty() {
        let keys = uncovered.join(", ");
        return Err(AppError::localized(
            "codex.terminal.uncovered",
            format!(
                "Codex 的 config.toml 里有当前供应商留下的 {keys}，终端覆盖不掉，可能把它的设置带给「{}」。请先切换到这张卡，再打开终端",
                provider.name
            ),
            format!(
                "Codex's config.toml has {keys} left by the current provider. The terminal can't override them, so they could carry over to \"{}\". Switch to this provider first, then open the terminal",
                provider.name
            ),
        ));
    }
    Ok(launch)
}

fn set(launch: &mut CodexTerminalLaunch, path: &str, value: String) {
    launch.overrides.push(format!("{path}={value}"));
}

/// What to do with a key the previous provider left in the live file and this card does not have.
enum Leftover {
    /// It does not affect this provider (the route selection is already overridden, an old form Codex ignores, or
    /// harmless to keep).
    Ignore,
    /// Written as this value, which has the same effect as Codex not having it set.
    Set(String),
    /// There is no equivalent value.
    Uncovered,
}

struct Neutral<'a> {
    model: Option<&'a str>,
    /// This model's entry in the model catalog generated for this launch.
    entry: Option<&'a Value>,
    /// A model catalog was generated for this launch (the launcher points to it with `model_catalog_json`).
    catalog: bool,
}

impl Neutral<'_> {
    fn entry_str(&self, field: &str) -> Option<&str> {
        self.entry?.get(field)?.as_str()
    }

    fn model(&self) -> Leftover {
        self.model.map_or(Leftover::Uncovered, |model| {
            Leftover::Set(toml_string(model))
        })
    }

    fn effort(&self) -> Leftover {
        let effort = self
            .entry_str("default_reasoning_level")
            .unwrap_or(CODEX_DEFAULT_EFFORT);
        Leftover::Set(toml_string(effort))
    }

    fn top(&self, key: &str) -> Leftover {
        match key {
            // The route selection is already written; `experimental_bearer_token`, `base_url` and `wire_api` are
            // old top-level forms that Codex ignores; `web_search` is a tool switch, and leaving it only means one
            // tool more or fewer.
            "model_provider"
            | "openai_base_url"
            | "experimental_bearer_token"
            | "base_url"
            | "wire_api"
            | "web_search" => Leftover::Ignore,
            // With a catalog generated, the launcher points to it; with none, the card has no model name and the
            // pointer cannot be overridden.
            "model_catalog_json" if self.catalog => Leftover::Ignore,
            "model_catalog_json" => Leftover::Uncovered,
            "model" => Leftover::Uncovered,
            "review_model" => self.model(),
            "model_reasoning_effort" | "plan_mode_reasoning_effort" => self.effort(),
            "disable_response_storage" => Leftover::Set("false".to_string()),
            "model_supports_reasoning_summaries" => Leftover::Set(
                self.entry
                    .and_then(|entry| entry.get("supports_reasoning_summaries"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
                    .to_string(),
            ),
            "model_verbosity" => Leftover::Set(toml_string(
                self.entry_str("default_verbosity")
                    .unwrap_or(CODEX_DEFAULT_VERBOSITY),
            )),
            "model_context_window" => self
                .entry
                .and_then(|entry| entry.get("context_window"))
                .and_then(Value::as_u64)
                .map_or(Leftover::Uncovered, |window| {
                    Leftover::Set(window.to_string())
                }),
            _ => Leftover::Uncovered,
        }
    }

    fn nested(&self, segments: &[&str]) -> Leftover {
        match segments.last().copied() {
            Some("default_subagent_reasoning_effort") => self.effort(),
            // The models for subagents and memories, when unset, are the main model.
            Some(_) => self.model(),
            None => Leftover::Uncovered,
        }
    }
}

fn provider_table<'a>(doc: &'a DocumentMut, id: &str) -> Option<&'a dyn TableLike> {
    doc.get("model_providers")?
        .as_table_like()?
        .get(id)?
        .as_table_like()
}

/// Keys the live table has that the terminal's table cannot override. `root` marks the route table's own level.
fn uncovered_keys(
    base: &dyn TableLike,
    ours: &dyn TableLike,
    prefix: &str,
    root: bool,
    out: &mut Vec<String>,
) {
    for (key, item) in base.iter() {
        let path = format!("{prefix}.{key}");
        match ours.get(key) {
            Some(mine) => {
                if let (Some(base), Some(mine)) = (item.as_table_like(), mine.as_table_like()) {
                    uncovered_keys(base, mine, &path, false, out);
                }
            }
            None => {
                let neutralized = root
                    && ((key == "experimental_bearer_token" && ours.contains_key("env_key"))
                        || PROXY_KEPT_CLIENT_KEYS.contains(&key));
                if !neutralized {
                    out.push(path);
                }
            }
        }
    }
}

fn value_at<'a>(root: &'a Table, segments: &[&str]) -> Option<&'a TomlValue> {
    let (last, parents) = segments.split_last()?;
    let mut current: &dyn TableLike = root;
    for segment in parents {
        current = current.get(segment)?.as_table_like()?;
    }
    current.get(last)?.as_value()
}

fn catalog_entry<'a>(catalog: &'a Value, model: &str) -> Option<&'a Value> {
    catalog
        .get("models")?
        .as_array()?
        .iter()
        .find(|entry| entry.get("slug").and_then(Value::as_str) == Some(model))
}

/// A relative path in `-c` is resolved against the current directory, one in `config.toml` against Codex's
/// directory: make it absolute.
fn absolute_catalog_pointer(value: &TomlValue) -> TomlValue {
    match value.as_str() {
        Some(path) if std::path::Path::new(path).is_relative() => TomlValue::from(
            get_codex_config_dir()
                .join(path)
                .to_string_lossy()
                .into_owned(),
        ),
        _ => value.clone(),
    }
}

/// A TOML string: a single-quoted literal where possible (double quotes cannot be passed in a Windows .bat),
/// otherwise a basic string.
fn toml_string(text: &str) -> String {
    let literal_ok = !text.contains('\'') && !text.chars().any(|c| c.is_control() && c != '\t');
    if literal_ok {
        format!("'{text}'")
    } else {
        let mut value = TomlValue::from(text);
        value.decor_mut().clear();
        value.to_string()
    }
}

fn toml_key(key: &str) -> String {
    let bare = !key.is_empty()
        && key
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    if bare {
        key.to_string()
    } else {
        toml_string(key)
    }
}

fn render_value(value: &TomlValue) -> String {
    match value {
        TomlValue::String(text) => toml_string(text.value()),
        TomlValue::Array(array) => {
            let items: Vec<String> = array.iter().map(render_value).collect();
            format!("[{}]", items.join(","))
        }
        TomlValue::InlineTable(table) => render_table(table),
        other => {
            let mut other = other.clone();
            other.decor_mut().clear();
            other.to_string()
        }
    }
}

fn render_table(table: &dyn TableLike) -> String {
    let entries: Vec<String> = table
        .iter()
        .filter_map(|(key, item)| {
            let value = match item {
                Item::Value(value) => render_value(value),
                Item::Table(table) => render_table(table),
                _ => return None,
            };
            Some(format!("{}={value}", toml_key(key)))
        })
        .collect();
    format!("{{{}}}", entries.join(","))
}

pub(crate) fn project(provider: &Provider) -> Result<CodexProjection, AppError> {
    CodexProjection::of(&RowInput {
        settings: &provider.settings_config,
        official: provider.category.as_deref() == Some("official")
            || is_codex_official_provider(provider),
        proxy_injected_oauth: provider.uses_proxy_injected_oauth(),
    })
}

/// This provider's own fields, including `web_search` (`"disabled"` where needed).
fn exclusive_of(provider: &Provider, projection: &CodexProjection) -> Vec<(String, TomlValue)> {
    let mut exclusive = projection.exclusive.clone();
    let profile = resolve_codex_catalog_tool_profile(provider);
    if codex_disables_web_search(
        &provider.settings_config,
        &projection.catalog_input_text(),
        profile,
    ) {
        exclusive.retain(|(key, _)| key != "web_search");
        exclusive.push((
            "web_search".to_string(),
            TomlValue::from(WEB_SEARCH_DISABLED),
        ));
    }
    exclusive
}

/// The client keys that the route table of the local router's contract copies as they are from the row's route
/// table: Codex's own retries and its stream idle timeout.
const PROXY_KEPT_CLIENT_KEYS: &[&str] = &[
    "request_max_retries",
    "stream_max_retries",
    "stream_idle_timeout_ms",
];

/// The live `config.toml` (empty when it cannot be read).
fn read_config_text() -> String {
    std::fs::read(get_codex_config_path())
        .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn provider(config: &str, key: &str) -> Provider {
        Provider::with_id(
            "kimi".to_string(),
            "Kimi".to_string(),
            json!({ "auth": { "OPENAI_API_KEY": key }, "config": config }),
            None,
        )
    }

    const KIMI: &str = r#"model = "kimi-k2"
model_provider = "kimi"

[model_providers.kimi]
name = "Kimi"
base_url = "https://api.moonshot.cn/v1"
wire_api = "responses"
requires_openai_auth = true
"#;

    #[test]
    fn third_party_card_overrides_route_and_passes_key_by_env() {
        let live = r#"model = "gpt-6-astra"
model_reasoning_effort = "xhigh"

[model_providers.custom]
name = "Old"
base_url = "http://127.0.0.1:15821/v1"
wire_api = "responses"
experimental_bearer_token = "SHOAL_WORKBENCH_PROXY"
"#;
        let launch = build(&provider(KIMI, "sk-kimi"), live).unwrap();
        assert_eq!(launch.env, vec![(API_KEY_ENV, Some("sk-kimi".to_string()))]);
        assert!(launch
            .overrides
            .contains(&"model_provider='custom'".to_string()));
        let table = launch
            .overrides
            .iter()
            .find(|o| o.starts_with("model_providers.custom="))
            .expect("route table");
        assert!(table.contains("base_url='https://api.moonshot.cn/v1'"));
        assert!(table.contains(&format!("env_key='{API_KEY_ENV}'")));
        assert!(
            !table.contains("sk-kimi"),
            "the key must not be on the command line"
        );
        // The previous provider's model and reasoning effort must not carry over.
        assert!(launch.overrides.contains(&"model='kimi-k2'".to_string()));
        assert!(launch
            .overrides
            .contains(&"model_reasoning_effort='medium'".to_string()));
        assert!(launch.overrides.iter().all(|o| !o.contains('"')));
    }

    #[test]
    fn leftover_headers_in_the_live_table_refuse_to_open() {
        let live = r#"model_provider = "custom"

[model_providers.custom]
name = "Other"
base_url = "https://other.example/v1"
http_headers = { "X-Api-Key" = "other-secret" }
"#;
        let err = build(&provider(KIMI, "sk-kimi"), live).unwrap_err();
        assert!(err
            .to_string()
            .contains("model_providers.custom.http_headers"));
    }

    #[test]
    fn keyless_card_cannot_mask_a_leftover_bearer() {
        let config = r#"model = "llama"
model_provider = "local"

[model_providers.local]
name = "Local"
base_url = "http://localhost:8080/v1"
"#;
        let live = r#"[model_providers.custom]
name = "Paid"
base_url = "https://paid.example/v1"
experimental_bearer_token = "sk-paid"
"#;
        let err = build(&provider(config, ""), live).unwrap_err();
        assert!(err
            .to_string()
            .contains("model_providers.custom.experimental_bearer_token"));
    }

    #[test]
    fn leftover_window_without_a_catalog_refuses_but_subagent_model_follows() {
        let live = r#"model = "other"
model_context_window = 1000000

[agents]
default_subagent_model = "other-mini"
"#;
        let err = build(&provider(KIMI, "sk-kimi"), live).unwrap_err();
        assert!(err.to_string().contains("model_context_window"));

        let live = "[agents]\ndefault_subagent_model = \"other-mini\"\n";
        let launch = build(&provider(KIMI, "sk-kimi"), live).unwrap();
        assert!(launch
            .overrides
            .contains(&"agents.default_subagent_model='kimi-k2'".to_string()));
    }

    // On a switch, a card without a catalog removes the pointer; the terminal cannot remove it, so it generates a
    // catalog for this card's model to override it.
    #[test]
    fn leftover_catalog_pointer_is_replaced_by_the_cards_own_model() {
        let live = "model_catalog_json = \"/old/catalog.json\"\n";
        let launch = build(&provider(KIMI, "sk-kimi"), live).unwrap();
        let catalog: Value = serde_json::from_slice(&launch.catalog.expect("catalog")).unwrap();
        let slugs: Vec<&str> = catalog["models"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|entry| entry["slug"].as_str())
            .collect();
        assert_eq!(slugs, vec!["kimi-k2"]);
        assert!(launch
            .overrides
            .iter()
            .all(|o| !o.starts_with("model_catalog_json=")));
    }

    #[test]
    fn official_card_needs_a_switch_first() {
        let mut official = provider("", "");
        official.category = Some("official".to_string());
        let err = build(&official, "").unwrap_err();
        assert!(err.to_string().contains("Codex"));
    }

    #[test]
    fn strings_with_single_quotes_fall_back_to_basic_strings() {
        assert_eq!(toml_string("plain"), "'plain'");
        assert_eq!(toml_string("it's"), "\"it's\"");
        assert_eq!(toml_key("api-version"), "api-version");
        assert_eq!(toml_key("X.Y"), "'X.Y'");
    }

    #[test]
    fn what_the_old_app_s_switch_left_in_config_toml_does_not_reach_a_key_card() {
        // `config.toml` as the old app left it after a switch to another third-party card
        let live = r#"model_provider = "custom"
model = "old-model"
model_reasoning_effort = "xhigh"
disable_response_storage = true
model_catalog_json = "/home/me/.codex/shoal-workbench-model-catalog.json"
web_search = "disabled"

[model_providers.custom]
name = "Old"
base_url = "https://old.example/v1"
wire_api = "responses"
requires_openai_auth = false
experimental_bearer_token = "sk-old"
"#;
        let launch = build(&provider(KIMI, "sk-kimi"), live).unwrap();
        let table = launch
            .overrides
            .iter()
            .find(|o| o.starts_with("model_providers.custom="))
            .expect("route table");
        // every key of the old table is replaced or masked: its address, its name, its key
        assert!(table.contains("base_url='https://api.moonshot.cn/v1'"));
        assert!(table.contains("name='Kimi'"));
        assert!(table.contains(&format!("env_key='{API_KEY_ENV}'")));
        assert!(launch.overrides.iter().all(|o| !o.contains("sk-old")
            && !o.contains("old.example")
            && !o.contains("sk-kimi")));
        assert_eq!(launch.env, vec![(API_KEY_ENV, Some("sk-kimi".to_string()))]);
        // the old card's model, effort and catalog give way to the card's own
        assert!(launch.overrides.contains(&"model='kimi-k2'".to_string()));
        assert!(launch
            .overrides
            .iter()
            .all(|o| !o.contains("old-model") && !o.contains("xhigh")));
        assert!(launch
            .overrides
            .contains(&"disable_response_storage=false".to_string()));
        let catalog: Value = serde_json::from_slice(&launch.catalog.expect("catalog")).unwrap();
        assert_eq!(catalog["models"][0]["slug"], "kimi-k2");
    }

    #[test]
    #[serial_test::serial]
    fn the_client_s_own_card_is_codex_as_it_is_and_no_other_card_follows_its_sign_in() {
        let _home = crate::testing::TestHome::new();
        let mut official = provider("", "");
        official.category = Some("official".to_string());
        // on its own card nothing is overridden: only the folder Codex reads is named
        let launch = terminal_launch(&official, true).unwrap();
        assert!(launch.overrides.is_empty() && launch.catalog.is_none());
        assert_eq!(launch.env.len(), 1);
        assert_eq!(launch.env[0].0, "CODEX_HOME");
        // a card that needed the router is refused before anything is read
        let mut chat = provider(KIMI, "sk-kimi");
        chat.meta = Some(json!({ "apiFormat": "openai_chat" }));
        let err = terminal_launch(&chat, false).unwrap_err();
        assert!(err.to_string().contains("local router"));
    }
}
