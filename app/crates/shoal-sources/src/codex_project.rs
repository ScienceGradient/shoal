//! What a Codex card means for `config.toml`: where its requests go (its route), with what key, and the model
//! settings that are the card's own. A card's settings are `{auth, config}`, `config` being TOML text; whatever id
//! the card's own table has, a third-party route is always the table `custom` here.

use std::path::Path;

use serde_json::Value;
use toml_edit::{DocumentMut, Item, Table, TableLike, Value as TomlValue};

use shoal_base::error::AppError;

use crate::card::Provider;

/// The id of the official card every database of the old app was given.
pub const CODEX_OFFICIAL_PROVIDER_ID: &str = "codex-official";

/// The id of the route table the app writes.
pub const ROUTE_ID: &str = "custom";

/// The file name of the model catalog the app generates.
pub const CATALOG_FILENAME: &str = "shoal-workbench-model-catalog.json";

/// The value that turns `web_search` off.
pub const WEB_SEARCH_DISABLED: &str = "disabled";

pub const MODEL_CATALOG_JSON: &str = "model_catalog_json";

/// Codex's built-in provider ids (case-sensitive, as upstream: `OpenAI` is a valid custom id).
const BUILT_IN_IDS: &[&str] = &[
    "amazon-bedrock",
    "amazon-bedrock-runtime",
    "openai",
    "ollama",
    "lmstudio",
];

/// A table under one of these ids makes Codex, from 0.148 on, refuse to load the whole config (the two bedrock ids
/// may be overridden).
const RESERVED_TABLE_IDS: &[&str] = &["openai", "ollama", "lmstudio"];

const BEDROCK_IDS: &[&str] = &["amazon-bedrock", "amazon-bedrock-runtime"];

/// The top-level key fields whose values are taken straight from the row (the route selection, the credentials and
/// the model catalog pointer are handled separately).
pub(crate) const ROW_TOP_FIELDS: &[&str] = &[
    "model",
    "review_model",
    "model_reasoning_effort",
    "plan_mode_reasoning_effort",
    "disable_response_storage",
];

/// The top-level key fields of Codex's `config.toml`. The whole `[model_providers.custom]` table is one as well.
pub const CODEX_FLOOR_TOP: &[&str] = &[
    // Route selection: `openai_base_url` sends the built-in openai route to another address.
    "model_provider",
    "openai_base_url",
    "model",
    "review_model",
    "model_reasoning_effort",
    "plan_mode_reasoning_effort",
    "disable_response_storage",
    "model_catalog_json",
    // The fallback form writes the key at the top level.
    "experimental_bearer_token",
    // Old form: without a model_provider these sit at the top level.
    "base_url",
    "wire_api",
];

/// Model names nested in the user's own tables: only these keys are cleared, the tables' other keys are untouched.
pub const CODEX_FLOOR_NESTED: &[&[&str]] = &[
    &["agents", "default_subagent_model"],
    &["agents", "default_subagent_reasoning_effort"],
    &["memories", "extract_model"],
    &["memories", "consolidation_model"],
];

/// A Codex provider's own fields (top level).
///
/// The value of `web_search` does not come from the row's text: `codex_native_gateway_rejects_web_search` decides
/// it per provider (`"disabled"` where needed). The others bypass the model catalog the app generates and override
/// the capabilities it sets per model.
pub const CODEX_EXCLUSIVE_TOP: &[&str] = &[
    "web_search",
    "model_context_window",
    "model_auto_compact_token_limit",
    "model_supports_reasoning_summaries",
    "model_verbosity",
];

fn is_built_in_id(id: &str) -> bool {
    BUILT_IN_IDS.contains(&id)
}

/// Where a route table's credential comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RouteAuth {
    /// The table declares an `env_key`.
    EnvKey,
    /// The app writes the key as the table's `experimental_bearer_token`.
    Bearer,
    /// The table carries its own authentication (an `auth` command, `aws`, an `Authorization` header, query
    /// parameters), so no key is injected.
    Headers,
    /// No credential (a local service, for example).
    None,
}

/// The `requires_openai_auth` of a third-party route table.
///
/// On Codex 0.149 this value does not decide which credential a request uses (`env_key` and
/// `experimental_bearer_token` come first), but it decides the sign-in screen: `true` with no login in `auth.json`
/// leaves Codex stuck on the sign-in page; `false` with a ChatGPT login beside it makes Codex act as signed out
/// (no account information shown, no token refresh). So it follows whether a login is on disk after the write
/// only when the credential has its own channel (Bearer, EnvKey). For Headers and None it is always `false`:
/// otherwise the request would fall back to the official login in `auth.json` and send it to the third-party
/// address. The official mirror form (unified session history, the local router's official route) is always
/// `true` and does not pass through here.
pub fn requires_openai_auth(auth: RouteAuth, login_on_disk: bool) -> bool {
    matches!(auth, RouteAuth::EnvKey | RouteAuth::Bearer) && login_on_disk
}

/// The route the row asks Codex to take.
#[derive(Debug, Clone)]
pub enum Route {
    /// Official: no route selection is written and Codex uses its built-in openai (with unified session history,
    /// an official mirror table is written as well).
    Official,
    /// Third party: written as `[model_providers.custom]`. `table` already carries the key, and
    /// `requires_openai_auth` is worked out by [`requires_openai_auth`] at the time of writing.
    Custom { table: Table, auth: RouteAuth },
    /// Selects another built-in Codex provider (ollama, lmstudio, bedrock); bedrock may bring an override table.
    BuiltIn { id: String, table: Option<Table> },
    /// A third-party row with no route at all (only a model, MCP and the like): no route selection is written.
    Default,
}

/// The keys a provider owns in `config.toml`.
#[derive(Debug, Clone)]
pub struct CodexProjection {
    pub route: Route,
    /// Top-level key fields (model names, reasoning effort levels, `disable_response_storage`).
    pub top: Vec<(String, TomlValue)>,
    /// Model names nested in the user's tables (`agents.default_subagent_model` and the like).
    pub nested: Vec<(Vec<String>, TomlValue)>,
    /// The provider's own fields (context window, reasoning summary support, verbosity, a `web_search` the row
    /// writes itself). When the upstream rejects web_search, the writer then changes it to `"disabled"`.
    pub exclusive: Vec<(String, TomlValue)>,
}

/// The input of a projection.
pub struct RowInput<'a> {
    /// The provider row's `settings_config` (`{auth, config}`).
    pub settings: &'a Value,
    /// An official card (`category == "official"`, or one that `is_codex_official_provider` recognizes).
    pub official: bool,
    /// An OAuth card whose credential the local router injects (xai_oauth, github_copilot and others): it never
    /// had a key, and the `requires_openai_auth = true` in its row was left by an old template.
    pub proxy_injected_oauth: bool,
}

fn config_error(zh: impl Into<String>, en: impl Into<String>) -> AppError {
    AppError::localized("provider.codex.config.invalid", zh.into(), en.into())
}

impl CodexProjection {
    pub fn of(input: &RowInput<'_>) -> Result<Self, AppError> {
        let settings = input
            .settings
            .as_object()
            .ok_or_else(|| AppError::Config("Codex 供应商配置必须是 JSON 对象".to_string()))?;
        if !settings.contains_key("auth") {
            return Err(AppError::Config(
                "Codex 供应商配置缺少 'auth' 字段".to_string(),
            ));
        }
        let config_text = settings.get("config").and_then(Value::as_str).unwrap_or("");
        let doc = config_text.parse::<DocumentMut>().map_err(|err| {
            config_error(
                format!("供应商的 Codex config.toml 无法解析：{err}"),
                format!("The provider's Codex config.toml cannot be parsed: {err}"),
            )
        })?;

        let mut top: Vec<(String, TomlValue)> = ROW_TOP_FIELDS
            .iter()
            .filter_map(|key| {
                let value = doc.get(key)?.as_value()?.clone();
                Some(((*key).to_string(), undecorated(value)))
            })
            .collect();
        // A model catalog the row names itself (a file the user manages) is written as it is. A pointer to the
        // app's own catalog does not count: the writer decides that one by whether a catalog was generated.
        if let Some(pointer) = foreign_catalog(&doc) {
            top.push((MODEL_CATALOG_JSON.to_string(), undecorated(pointer.clone())));
        }
        let nested = CODEX_FLOOR_NESTED
            .iter()
            .filter_map(|segments| {
                let value = value_at(doc.as_table(), segments)?.clone();
                Some((
                    segments.iter().map(|s| (*s).to_string()).collect(),
                    undecorated(value),
                ))
            })
            .collect();
        let exclusive = CODEX_EXCLUSIVE_TOP
            .iter()
            .filter_map(|key| {
                let value = doc.get(key)?.as_value()?.clone();
                Some(((*key).to_string(), undecorated(value)))
            })
            .collect();

        let route = if input.official {
            Route::Official
        } else {
            third_party_route(&doc, input)?
        };
        Ok(Self {
            route,
            top,
            nested,
            exclusive,
        })
    }

    /// The normalized config that the model catalog and the `web_search` decision work from: the route selection,
    /// the route table's address, the model name and the context window. Both go by the address and model that
    /// Codex will actually use, whatever form the row was written in.
    pub fn catalog_input_text(&self) -> String {
        let mut doc = DocumentMut::new();
        for (key, value) in self.top.iter().chain(&self.exclusive) {
            doc[key.as_str()] = Item::Value(value.clone());
        }
        if let Route::Custom { table, .. } = &self.route {
            doc["model_provider"] = toml_edit::value(ROUTE_ID);
            let mut providers = Table::new();
            providers.set_implicit(true);
            providers.insert(ROUTE_ID, Item::Table(table.clone()));
            doc["model_providers"] = Item::Table(providers);
        }
        doc.to_string()
    }
}

fn undecorated(mut value: TomlValue) -> TomlValue {
    value.decor_mut().clear();
    value
}

fn value_at<'a>(root: &'a Table, segments: &[&str]) -> Option<&'a TomlValue> {
    let (last, parents) = segments.split_last()?;
    let mut current: &dyn TableLike = root;
    for segment in parents {
        current = current.get(segment)?.as_table_like()?;
    }
    current.get(last)?.as_value()
}

fn non_empty_str(item: Option<&Item>) -> Option<String> {
    item.and_then(Item::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

/// Turns a table from the row (standard or inline) into a standard table, dropping its whitespace and comments.
fn to_table(item: &Item) -> Option<Table> {
    let mut table = match item {
        Item::Table(table) => table.clone(),
        Item::Value(TomlValue::InlineTable(inline)) => inline.clone().into_table(),
        _ => return None,
    };
    table.decor_mut().clear();
    table.set_implicit(false);
    table.set_dotted(false);
    for (_, value) in table.iter_mut() {
        if let Some(value) = value.as_value_mut() {
            value.decor_mut().clear();
        }
    }
    table.sort_values_by(|_, _, _, _| std::cmp::Ordering::Equal);
    Some(table)
}

fn table_bool(table: &dyn TableLike, key: &str) -> bool {
    table.get(key).and_then(Item::as_bool).unwrap_or(false)
}

fn declares_authorization_header(item: Option<&Item>) -> bool {
    item.and_then(Item::as_table_like).is_some_and(|table| {
        table
            .iter()
            .any(|(key, _)| key.eq_ignore_ascii_case("authorization"))
    })
}

/// The credential source the table declares itself. With `requires_openai_auth = true` an `Authorization` header
/// does not count: the official login is applied after the headers and overrides it (Codex 0.149), and only an
/// injected key stops that fallback.
fn declared_auth(table: &dyn TableLike) -> Option<RouteAuth> {
    if table.get("env_key").is_some() {
        return Some(RouteAuth::EnvKey);
    }
    if table.get("auth").is_some() || table.get("aws").is_some() {
        return Some(RouteAuth::Headers);
    }
    let requires = table_bool(table, "requires_openai_auth");
    if !requires
        && (declares_authorization_header(table.get("http_headers"))
            || declares_authorization_header(table.get("env_http_headers")))
    {
        return Some(RouteAuth::Headers);
    }
    None
}

fn third_party_route(doc: &DocumentMut, input: &RowInput<'_>) -> Result<Route, AppError> {
    // The config is entirely empty yet comes with a key: the key has nowhere to go and no address to be sent to.
    if doc.as_table().is_empty() && row_key(doc, None, input).is_some() {
        return Err(AppError::localized(
            "provider.codex.config.missing",
            "Codex 第三方供应商缺少 config.toml 配置，无法写入 bearer token",
            "Codex third-party provider is missing config.toml, cannot write bearer token",
        ));
    }
    let providers = doc.get("model_providers").and_then(Item::as_table_like);
    let selector = non_empty_str(doc.get("model_provider"));
    let row_table = |id: &str| providers.and_then(|p| p.get(id)).and_then(to_table);

    let (table, fallback_name) = match selector.as_deref() {
        Some(id) if !is_built_in_id(id) => match row_table(id) {
            Some(table) => (table, id.to_string()),
            None => {
                return Err(AppError::localized(
                    "provider.codex.config.no_custom_provider",
                    format!("Codex 配置选择了 model_provider = \"{id}\"，但没有对应的 [model_providers.{id}] 表"),
                    format!("The Codex config selects model_provider = \"{id}\" but has no [model_providers.{id}] table"),
                ))
            }
        },
        // A table under a reserved id, left by an old version: Codex refuses to load the whole config, so it is
        // rewritten as custom from its contents.
        Some(id) if RESERVED_TABLE_IDS.contains(&id) && row_table(id).is_some() => {
            let mut table = row_table(id).expect("checked above");
            table.insert("wire_api", toml_edit::value("responses"));
            (table, "Custom".to_string())
        }
        // Old form: the built-in openai, sent elsewhere by a top-level openai_base_url.
        None | Some("openai") => match non_empty_str(doc.get("openai_base_url")) {
            Some(base_url) => {
                let mut table = Table::new();
                table.insert("name", toml_edit::value("Custom"));
                table.insert("base_url", toml_edit::value(base_url));
                table.insert("wire_api", toml_edit::value("responses"));
                (table, "Custom".to_string())
            }
            // Old form: no route selection, the address written straight into a top-level `base_url` (which Codex
            // ignores and the local router reads). Unless it is taken into the route table, saving the row strips
            // it as a key field and it can never be written back (#8039).
            None if selector.is_none() => match non_empty_str(doc.get("base_url")) {
                Some(base_url) => {
                    let mut table = Table::new();
                    table.insert("name", toml_edit::value("Custom"));
                    table.insert("base_url", toml_edit::value(base_url));
                    table.insert("wire_api", toml_edit::value("responses"));
                    (table, "Custom".to_string())
                }
                None => return default_route(doc, input),
            },
            None => return built_in_route("openai", providers, doc, input),
        },
        Some(id) => return built_in_route(id, providers, doc, input),
    };
    custom_route(table, &fallback_name, doc, input)
}

/// The row's key: `auth.OPENAI_API_KEY`, or an `experimental_bearer_token` written straight into the config (the
/// one in the route table first, then the top-level one).
fn row_key(doc: &DocumentMut, table: Option<&Table>, input: &RowInput<'_>) -> Option<String> {
    input
        .settings
        .get("auth")
        .and_then(|auth| auth.get("OPENAI_API_KEY"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|key| !key.is_empty())
        .map(str::to_string)
        .or_else(|| table.and_then(|table| non_empty_str(table.get("experimental_bearer_token"))))
        .or_else(|| non_empty_str(doc.get("experimental_bearer_token")))
}

const KEYLESS_FALLBACK_ERROR: &str = "provider.codex.config.official_auth_fallback";

fn keyless_fallback_error() -> AppError {
    AppError::localized(
        KEYLESS_FALLBACK_ERROR,
        "该 Codex 配置没有可用的 API 密钥，而 requires_openai_auth = true（或顶层 openai_base_url）会让 Codex 回退使用 auth.json 里的登录凭据访问第三方地址。请为供应商填写 API 密钥，或移除该回退指令",
        "This Codex config has no usable API key, and requires_openai_auth = true (or a top-level openai_base_url) would make Codex fall back to whatever login auth.json holds for a third-party route. Add an API key to the provider or remove the fallback directive",
    )
}

fn custom_route(
    mut table: Table,
    fallback_name: &str,
    doc: &DocumentMut,
    input: &RowInput<'_>,
) -> Result<Route, AppError> {
    if non_empty_str(table.get("name")).is_none() {
        table.insert("name", toml_edit::value(fallback_name));
    }
    let key = row_key(doc, Some(&table), input);
    let auth = match declared_auth(&table) {
        Some(declared) => declared,
        None => match key {
            Some(key) => {
                table.insert("experimental_bearer_token", toml_edit::value(key));
                RouteAuth::Bearer
            }
            None => {
                let requires = table_bool(&table, "requires_openai_auth");
                let rerouted =
                    doc.get("openai_base_url").is_some() && doc.get("model_providers").is_none();
                if (requires || rerouted) && !input.proxy_injected_oauth {
                    return Err(keyless_fallback_error());
                }
                if table.get("query_params").is_some()
                    || declares_authorization_header(table.get("http_headers"))
                    || declares_authorization_header(table.get("env_http_headers"))
                {
                    RouteAuth::Headers
                } else {
                    RouteAuth::None
                }
            }
        },
    };
    if matches!(auth, RouteAuth::Headers | RouteAuth::None) {
        table.remove("requires_openai_auth");
    }
    Ok(Route::Custom { table, auth })
}

fn built_in_route(
    id: &str,
    providers: Option<&dyn TableLike>,
    doc: &DocumentMut,
    input: &RowInput<'_>,
) -> Result<Route, AppError> {
    // The built-in openai with no rerouting is the official address: a key would have nowhere to go, and without
    // a key the official login would be used.
    if id == "openai" {
        return match row_key(doc, None, input) {
            Some(_) => Err(no_token_slot_error()),
            None => Err(keyless_fallback_error()),
        };
    }
    let table = BEDROCK_IDS
        .contains(&id)
        .then(|| providers.and_then(|p| p.get(id)).and_then(to_table))
        .flatten();
    Ok(Route::BuiltIn {
        id: id.to_string(),
        table,
    })
}

fn no_token_slot_error() -> AppError {
    AppError::localized(
        "provider.codex.config.no_custom_provider",
        "Codex 第三方配置必须包含自定义 model_providers 条目以承载 API 密钥（Codex 不识别顶层 experimental_bearer_token）",
        "A Codex third-party config must define a custom model_providers entry to carry the API key (Codex ignores a top-level experimental_bearer_token)",
    )
}

/// A third-party row with no route at all (a card that only changes the model or MCP): let through on purpose,
/// and Codex keeps using its built-in openai and its own login. Even if the row has a key it is of no use (there
/// is no third-party address to send it to), and it is not written into the live config.
fn default_route(_doc: &DocumentMut, _input: &RowInput<'_>) -> Result<Route, AppError> {
    Ok(Route::Default)
}

fn is_shoal_workbench_catalog(value: &str) -> bool {
    Path::new(value).file_name().and_then(|name| name.to_str()) == Some(CATALOG_FILENAME)
}

/// A top-level `model_catalog_json` that points to another catalog (not the one the app generates).
pub fn foreign_catalog(doc: &DocumentMut) -> Option<&TomlValue> {
    doc.get(MODEL_CATALOG_JSON)
        .and_then(Item::as_value)
        .filter(|value| {
            value
                .as_str()
                .is_some_and(|path| !is_shoal_workbench_catalog(path))
        })
}

/// The model catalog pointer the row names itself (the projection's `top` only takes pointers that are not the
/// app's). Like the other key fields it belongs to this provider alone: step 1 of a switch to another provider
/// clears it.
pub fn row_catalog_pointer(top: &[(String, TomlValue)]) -> Option<&(String, TomlValue)> {
    top.iter().find(|(key, _)| key == MODEL_CATALOG_JSON)
}

pub const SHOAL_WORKBENCH_CODEX_MODEL_PROVIDER_ID: &str = "custom";

/// Reserved built-in provider IDs from OpenAI Codex's config/model-provider
/// catalog. Keep in sync with Codex `RESERVED_MODEL_PROVIDER_IDS` (0.149:
/// exactly these five; 0.148 is the same minus `amazon-bedrock-runtime`).
/// `oss` / `ollama-chat` are NOT reserved on 0.148/0.149 — both load as
/// ordinary custom tables — so listing them here would strand their bearer
/// token in the ignored top level. Mirror: providerConfigUtils.ts.
const CODEX_RESERVED_MODEL_PROVIDER_IDS: &[&str] = &[
    "amazon-bedrock",
    "amazon-bedrock-runtime",
    "openai",
    "ollama",
    "lmstudio",
];

fn active_codex_model_provider_id(doc: &DocumentMut) -> Option<String> {
    doc.get("model_provider")
        .and_then(|item| item.as_str())
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
}

pub(crate) fn is_custom_codex_model_provider_id(id: &str) -> bool {
    // Exact match, mirroring upstream: both the built-in provider lookup and
    // validate_reserved_model_provider_ids are case-sensitive, so `OpenAI`
    // etc. are legitimate custom ids whose tables must receive the token.
    // Keep in sync with the frontend list in src/utils/providerConfigUtils.ts.
    let id = id.trim();
    !id.is_empty() && !CODEX_RESERVED_MODEL_PROVIDER_IDS.contains(&id)
}

/// Extract a provider-scoped `experimental_bearer_token` from Codex `config.toml`.
///
/// Mobile compat: third-party providers may store the API key inside
/// `[model_providers.<id>].experimental_bearer_token` while keeping the
/// user's ChatGPT login cache intact in `auth.json`. Falls back to the
/// top-level `experimental_bearer_token` when no active model provider is set.
pub fn extract_codex_experimental_bearer_token(config_text: &str) -> Option<String> {
    if !config_text.contains("experimental_bearer_token") {
        return None;
    }
    let doc = config_text.parse::<DocumentMut>().ok()?;
    let provider_id = active_codex_model_provider_id(&doc);

    let top_level_token = || {
        doc.get("experimental_bearer_token")
            .and_then(|item| item.as_str())
    };
    let token = match provider_id.as_deref() {
        // `as_table_like` (not `as_table`): user configs may use inline tables
        // (`model_providers = { foo = {...} }`), which `as_table` rejects.
        Some(id) if is_custom_codex_model_provider_id(id) => doc
            .get("model_providers")
            .and_then(|item| item.as_table_like())
            .and_then(|table| table.get(id))
            .and_then(|item| item.as_table_like())
            .and_then(|table| table.get("experimental_bearer_token"))
            .and_then(|item| item.as_str())
            .or_else(top_level_token),
        Some(_) => top_level_token(),
        None => top_level_token(),
    };

    token
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .map(str::to_string)
}

fn table_matches_codex_unified_official_provider(table: &toml_edit::Table) -> bool {
    table.len() == 4
        && table.get("name").and_then(|item| item.as_str()) == Some("OpenAI")
        && table
            .get("requires_openai_auth")
            .and_then(|item| item.as_bool())
            == Some(true)
        && table
            .get("supports_websockets")
            .and_then(|item| item.as_bool())
            == Some(true)
        && table.get("wire_api").and_then(|item| item.as_str()) == Some("responses")
}

/// The reverse of `inject_codex_unified_session_bucket`: strips the injected unified-session route from the config
/// text, so that the backfill on a switch does not carry it into the config stored in the database (once the
/// option is turned off, a switch restores everything). It is stripped only when its shape is exactly what the
/// injection produces; third-party templates and the user's own `custom` entries (which differ in fields such as
/// base_url) are kept as they are.
pub fn strip_codex_unified_session_bucket(config_text: &str) -> Result<String, AppError> {
    if !config_text.contains("model_provider") {
        return Ok(config_text.to_string());
    }
    let mut doc = config_text
        .parse::<DocumentMut>()
        .map_err(|e| AppError::Message(format!("Invalid Codex config.toml: {e}")))?;

    if doc.get("model_provider").and_then(|item| item.as_str())
        != Some(SHOAL_WORKBENCH_CODEX_MODEL_PROVIDER_ID)
    {
        return Ok(config_text.to_string());
    }
    let matches_injected = doc
        .get("model_providers")
        .and_then(|item| item.as_table())
        .and_then(|providers| providers.get(SHOAL_WORKBENCH_CODEX_MODEL_PROVIDER_ID))
        .and_then(|item| item.as_table())
        .is_some_and(table_matches_codex_unified_official_provider);
    if !matches_injected {
        return Ok(config_text.to_string());
    }

    doc.as_table_mut().remove("model_provider");
    let providers_empty = doc["model_providers"]
        .as_table_mut()
        .map(|providers| {
            providers.remove(SHOAL_WORKBENCH_CODEX_MODEL_PROVIDER_ID);
            providers.is_empty()
        })
        .unwrap_or(false);
    if providers_empty {
        doc.as_table_mut().remove("model_providers");
    }
    Ok(doc.to_string())
}

fn has_explicit_codex_third_party_upstream(provider: &Provider) -> bool {
    let non_empty_setting = |key: &str| {
        provider
            .settings_config
            .get(key)
            .and_then(Value::as_str)
            .is_some_and(|value| !value.trim().is_empty())
    };
    let config = provider
        .settings_config
        .get("config")
        .and_then(Value::as_str)
        .map(|text| strip_codex_unified_session_bucket(text).unwrap_or_else(|_| text.to_string()));
    let config = config.as_deref();

    ["baseUrl", "baseURL", "base_url"]
        .into_iter()
        .any(non_empty_setting)
        || config
            .and_then(extract_codex_experimental_bearer_token)
            .is_some()
        || config
            .and_then(crate::codex_catalog::extract_codex_base_url)
            .is_some()
        || config
            .and_then(|text| text.parse::<toml::Value>().ok())
            .and_then(|doc| {
                doc.get("model_provider")
                    .and_then(toml::Value::as_str)
                    .map(str::trim)
                    .filter(|provider_id| !provider_id.is_empty())
                    .map(str::to_string)
            })
            // Exact match, mirroring upstream: the built-in lookup is
            // case-sensitive, so `OpenAI` routes to a custom table — a
            // third-party upstream, not the official provider.
            .is_some_and(|provider_id| provider_id != "openai")
}

/// Codex Official ChatGPT cards receive authentication from the calling Codex
/// client (`requires_openai_auth = true`). Unbound cards with a stored API key
/// stay on the direct OpenAI API path instead of being sent to the ChatGPT
/// backend. The fixed legacy card keeps its existing behavior.
pub fn is_codex_official_provider(provider: &Provider) -> bool {
    let is_fixed_official_id = provider.id == CODEX_OFFICIAL_PROVIDER_ID;
    if is_fixed_official_id && provider.category.as_deref() == Some("official") {
        return true;
    }

    let has_auth_object = provider
        .settings_config
        .get("auth")
        .is_some_and(Value::is_object);
    let has_valid_config_shape = provider
        .settings_config
        .get("config")
        .is_none_or(|config| config.is_null() || config.is_string());
    if !has_auth_object || !has_valid_config_shape {
        return false;
    }

    if has_explicit_codex_third_party_upstream(provider) {
        return false;
    }

    let has_managed_account = provider
        .managed_account_id_for("codex_oauth")
        .is_some_and(|account_id| !account_id.trim().is_empty());
    if has_managed_account {
        return true;
    }

    let has_stored_api_key = provider
        .settings_config
        .get("auth")
        .and_then(|auth| auth.get("OPENAI_API_KEY"))
        .and_then(Value::as_str)
        .is_some_and(|key| !key.trim().is_empty());
    if has_stored_api_key {
        return false;
    }

    is_fixed_official_id || provider.category.as_deref() == Some("official")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn row(auth: Value, config: &str) -> Value {
        json!({ "auth": auth, "config": config })
    }

    fn project(settings: &Value) -> Result<CodexProjection, AppError> {
        CodexProjection::of(&RowInput {
            settings,
            official: false,
            proxy_injected_oauth: false,
        })
    }

    fn custom(projection: &CodexProjection) -> (&Table, RouteAuth) {
        match &projection.route {
            Route::Custom { table, auth } => (table, *auth),
            other => panic!("expected custom route, got {other:?}"),
        }
    }

    const RELAY: &str = "model_provider = \"relay\"\nmodel = \"gpt-5\"\n\n[model_providers.relay]\nname = \"Relay\"\nbase_url = \"https://relay.example/v1\"\nwire_api = \"responses\"\nrequires_openai_auth = true\n";

    #[test]
    fn requires_openai_auth_follows_the_login_only_for_own_credentials() {
        for (auth, login, expected) in [
            (RouteAuth::Bearer, true, true),
            (RouteAuth::Bearer, false, false),
            (RouteAuth::EnvKey, true, true),
            (RouteAuth::EnvKey, false, false),
            (RouteAuth::Headers, true, false),
            (RouteAuth::Headers, false, false),
            (RouteAuth::None, true, false),
            (RouteAuth::None, false, false),
        ] {
            assert_eq!(
                requires_openai_auth(auth, login),
                expected,
                "{auth:?} {login}"
            );
        }
    }

    #[test]
    fn a_third_party_row_is_normalized_into_the_custom_route_with_its_key() {
        let settings = row(json!({ "OPENAI_API_KEY": "sk-relay" }), RELAY);
        let projection = project(&settings).unwrap();
        let (table, auth) = custom(&projection);
        assert_eq!(auth, RouteAuth::Bearer);
        assert_eq!(
            table
                .get("experimental_bearer_token")
                .and_then(Item::as_str),
            Some("sk-relay")
        );
        assert_eq!(table.get("name").and_then(Item::as_str), Some("Relay"));
        assert_eq!(projection.top[0].0, "model");
    }

    #[test]
    fn a_table_with_its_own_credentials_gets_no_key() {
        for extra in [
            "env_key = \"RELAY_KEY\"",
            "http_headers = { Authorization = \"Bearer x\" }",
        ] {
            let config = format!(
                "model_provider = \"relay\"\n[model_providers.relay]\nname = \"R\"\nbase_url = \"https://r.example\"\n{extra}\n"
            );
            let settings = row(json!({ "OPENAI_API_KEY": "sk" }), &config);
            let projection = project(&settings).unwrap();
            let (table, _) = custom(&projection);
            assert!(table.get("experimental_bearer_token").is_none(), "{extra}");
        }
    }

    #[test]
    fn requires_openai_auth_does_not_stop_the_key_injection() {
        let config = "model_provider = \"relay\"\n[model_providers.relay]\nname = \"R\"\nbase_url = \"https://r.example\"\nrequires_openai_auth = true\nhttp_headers = { Authorization = \"Bearer x\" }\n";
        let settings = row(json!({ "OPENAI_API_KEY": "sk" }), config);
        let projection = project(&settings).unwrap();
        let (table, auth) = custom(&projection);
        assert_eq!(auth, RouteAuth::Bearer);
        assert!(table.get("experimental_bearer_token").is_some());
    }

    #[test]
    fn legacy_shapes_become_the_custom_route() {
        let reroute = row(
            json!({ "OPENAI_API_KEY": "sk" }),
            "openai_base_url = \"https://legacy.example/v1\"\nmodel = \"m\"\n",
        );
        let projection = project(&reroute).unwrap();
        let (table, _) = custom(&projection);
        assert_eq!(
            table.get("base_url").and_then(Item::as_str),
            Some("https://legacy.example/v1")
        );

        let reserved = row(
            json!({ "OPENAI_API_KEY": "sk" }),
            "model_provider = \"openai\"\n[model_providers.openai]\nbase_url = \"https://stale.example\"\nwire_api = \"chat\"\n",
        );
        let projection = project(&reserved).unwrap();
        let (table, _) = custom(&projection);
        assert_eq!(
            table.get("wire_api").and_then(Item::as_str),
            Some("responses")
        );
        assert_eq!(table.get("name").and_then(Item::as_str), Some("Custom"));

        // A top-level base_url (#8039): a third-party route even without a route selection, and the key is
        // injected as usual.
        let top_level = row(
            json!({ "OPENAI_API_KEY": "sk" }),
            "base_url = \"https://relay.example/v1\"\nmodel = \"m\"\nwire_api = \"chat\"\n",
        );
        let projection = project(&top_level).unwrap();
        let (table, auth) = custom(&projection);
        assert_eq!(auth, RouteAuth::Bearer);
        assert_eq!(
            table.get("base_url").and_then(Item::as_str),
            Some("https://relay.example/v1")
        );
        assert_eq!(
            table.get("wire_api").and_then(Item::as_str),
            Some("responses")
        );
        assert_eq!(
            table
                .get("experimental_bearer_token")
                .and_then(Item::as_str),
            Some("sk")
        );

        // Let through without a key too: with no fallback directive, the login in auth.json is not used.
        let keyless = row(json!({}), "base_url = \"https://relay.example/v1\"\n");
        let projection = project(&keyless).unwrap();
        assert_eq!(custom(&projection).1, RouteAuth::None);
    }

    #[test]
    fn rows_that_would_send_the_official_login_to_a_third_party_are_refused() {
        let keyless = row(json!({}), RELAY);
        assert!(project(&keyless).is_err());
        let reroute = row(
            json!({}),
            "openai_base_url = \"https://legacy.example/v1\"\n",
        );
        assert!(project(&reroute).is_err());
        let key_without_slot = row(
            json!({ "OPENAI_API_KEY": "sk" }),
            "model_provider = \"relay\"\nmodel = \"m\"\n",
        );
        assert!(project(&key_without_slot).is_err());

        // An OAuth card whose credential the local router injects never had a key: it is let through, and without
        // requires_openai_auth.
        let oauth = CodexProjection::of(&RowInput {
            settings: &keyless,
            official: false,
            proxy_injected_oauth: true,
        })
        .unwrap();
        let (table, auth) = custom(&oauth);
        assert_eq!(auth, RouteAuth::None);
        assert!(table.get("requires_openai_auth").is_none());

        // A card with only a model and no route: let through on purpose (with a key too, as the key has no
        // third-party address to be sent to).
        for auth in [json!({}), json!({ "OPENAI_API_KEY": "sk" })] {
            let model_only = row(auth, "model = \"m\"\n");
            assert!(matches!(
                project(&model_only).unwrap().route,
                Route::Default
            ));
        }
    }
}
