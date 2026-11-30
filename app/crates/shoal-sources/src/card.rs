//! Model sources: the cards a session starts on. They are the rows of the `providers` table, as the old app wrote
//! them and still reads them. A card is one of three kinds ([`Kind`]): the client as it is on this computer (its own
//! sign-in and configuration), a key card (its own address, key and models, handed to one launch alone), or
//! something only the old app's router or a switch of the client's own files could run, which is listed and never
//! started.

use indexmap::IndexMap;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use shoal_base::app_config::AppType;
use shoal_base::database::{lock_conn, Database};
use shoal_base::error::AppError;

use crate::codex_project::{self, Route};

/// The clients a session is started in on a source of the app's choosing; every other client starts as it is
/// (`launch::tool_launch`).
pub const SOURCED_CLIENTS: [&str; 4] = ["claude", "codex", "gemini", "opencode"];

/// The id of a client's own card: the one the old app made from the client's files at its first start.
pub const OWN_ID: &str = "default";

/// How a session starts on a card.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    /// The client's own sign-in and configuration: it starts as it is on this computer.
    Own,
    /// The card's own address, key and models, for that launch alone.
    Key,
    /// Cannot start here: it needed the old app's router, an account the old app managed, or a switch of the
    /// client's own files.
    #[default]
    Unavailable,
}

/// One card, in the shape the page has always read.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Provider {
    pub id: String,
    pub name: String,
    #[serde(rename = "settingsConfig")]
    pub settings_config: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(rename = "websiteUrl")]
    pub website_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(rename = "createdAt")]
    pub created_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(rename = "sortIndex")]
    pub sort_index: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    /// What the old app kept beside the settings, as it wrote it: only a few of its fields are read here.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub meta: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(rename = "iconColor")]
    pub icon_color: Option<String>,
    #[serde(default)]
    #[serde(rename = "inFailoverQueue")]
    pub in_failover_queue: bool,
    /// How a session starts on it, for the client it was listed for.
    #[serde(default)]
    pub kind: Kind,
}

impl Provider {
    pub fn with_id(
        id: String,
        name: String,
        settings_config: Value,
        website_url: Option<String>,
    ) -> Self {
        Self {
            id,
            name,
            settings_config,
            website_url,
            category: None,
            created_at: None,
            sort_index: None,
            notes: None,
            meta: None,
            icon: None,
            icon_color: None,
            in_failover_queue: false,
            kind: Kind::default(),
        }
    }

    fn meta_str(&self, key: &str) -> Option<&str> {
        self.meta.as_ref()?.get(key)?.as_str()
    }

    pub fn provider_type(&self) -> Option<&str> {
        self.meta_str("providerType")
    }

    pub fn api_format(&self) -> Option<&str> {
        self.meta_str("apiFormat")
    }

    pub fn is_xai_oauth(&self) -> bool {
        self.provider_type() == Some("xai_oauth")
    }

    pub fn is_github_copilot(&self) -> bool {
        self.provider_type() == Some("github_copilot")
            || self
                .settings_config
                .pointer("/env/ANTHROPIC_BASE_URL")
                .and_then(Value::as_str)
                .is_some_and(|base_url| base_url.contains("githubcopilot.com"))
    }

    /// A managed sign-in other than OpenAI's own (xAI, GitHub Copilot): the old app's router put the credential
    /// into each request, so the card has no key of its own.
    pub fn uses_proxy_injected_oauth(&self) -> bool {
        self.is_xai_oauth() || self.is_github_copilot()
    }

    /// The account of `auth_provider` this card was bound to in the old app.
    pub fn managed_account_id_for(&self, auth_provider: &str) -> Option<String> {
        let meta = self.meta.as_ref()?;
        if let Some(binding) = meta.get("authBinding") {
            if binding.get("source").and_then(Value::as_str) == Some("managed_account")
                && binding.get("authProvider").and_then(Value::as_str) == Some(auth_provider)
            {
                return binding
                    .get("accountId")
                    .and_then(Value::as_str)
                    .map(str::to_string);
            }
        }
        if auth_provider == "github_copilot" {
            return meta
                .get("githubAccountId")
                .and_then(Value::as_str)
                .map(str::to_string);
        }
        None
    }
}

/// A setting as text: trimmed, none when empty or not a string.
fn text(value: Option<&Value>) -> Option<&str> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty())
}

const MANAGED_OAUTH_PROVIDER_TYPES: &[&str] = &["github_copilot", "codex_oauth", "xai_oauth"];

/// A card for the client's own sign-in, as the old app marked it. Its earliest Codex cards bound to an account had
/// no category and are told by what they hold.
fn is_official_account(app: &str, provider: &Provider) -> bool {
    provider.category.as_deref() == Some("official")
        || (app == "codex" && codex_project::is_codex_official_provider(provider))
}

/// The current provider's `wire_api` in a Codex config; where the TOML cannot be read, its one assignment.
fn codex_wire_api(config_text: &str) -> Option<String> {
    if let Ok(doc) = config_text.parse::<toml::Value>() {
        if let Some(active) = doc.get("model_provider").and_then(|v| v.as_str()) {
            if let Some(wire_api) = doc
                .get("model_providers")
                .and_then(|providers| providers.get(active))
                .and_then(|provider| provider.get("wire_api"))
                .and_then(|v| v.as_str())
            {
                return Some(wire_api.to_string());
            }
        }
        return doc
            .get("wire_api")
            .and_then(|v| v.as_str())
            .map(str::to_string);
    }
    let mut found = config_text.lines().filter_map(|line| {
        let (key, value) = line.split_once('=')?;
        (key.trim() == "wire_api").then(|| {
            value
                .trim()
                .trim_matches(|c| c == '"' || c == '\'')
                .to_string()
        })
    });
    let first = found.next()?;
    found.next().is_none().then_some(first)
}

fn is_chat_or_anthropic_wire_api(value: &str) -> bool {
    matches!(
        value.trim().to_ascii_lowercase().as_str(),
        "chat"
            | "chat_completions"
            | "chat-completions"
            | "openai_chat"
            | "openai-chat"
            | "openai_chat_completions"
            | "anthropic"
            | "anthropic_messages"
            | "anthropic-messages"
            | "messages"
            | "claude"
    )
}

/// Whether the card worked only through the old app's router: a sign-in the router put into each request, or a
/// format the client does not speak itself.
pub fn provider_needs_routing(app: &str, provider: &Provider) -> bool {
    if is_official_account(app, provider) {
        return false;
    }
    let managed_oauth = provider
        .provider_type()
        .is_some_and(|kind| MANAGED_OAUTH_PROVIDER_TYPES.contains(&kind));
    let full_url = provider
        .meta
        .as_ref()
        .and_then(|meta| meta.get("isFullUrl"))
        .and_then(Value::as_bool)
        == Some(true);
    let api_format = provider.api_format().filter(|fmt| !fmt.is_empty());
    match app {
        "claude" => managed_oauth || full_url || api_format.is_some_and(|f| f != "anthropic"),
        "codex" | "grokbuild" => {
            managed_oauth
                || full_url
                || matches!(api_format, Some("openai_chat" | "anthropic"))
                || provider
                    .settings_config
                    .get("config")
                    .and_then(|config| config.as_str())
                    .and_then(codex_wire_api)
                    .is_some_and(|wire_api| is_chat_or_anthropic_wire_api(&wire_api))
        }
        _ => false,
    }
}

/// The account of the old app's auth center this card is bound to, if any: such a card ran on that account's
/// sign-in, which the app no longer keeps.
fn bound_account(app: &str, provider: &Provider) -> bool {
    let auth_provider = match app {
        "claude" => "claude_official",
        "codex" => "codex_oauth",
        _ => return false,
    };
    provider
        .managed_account_id_for(auth_provider)
        .is_some_and(|id| !id.trim().is_empty())
}

/// Where each client's card keeps its key.
fn card_key<'a>(app: &str, settings: &'a Value) -> Option<&'a str> {
    match app {
        "claude" => text(settings.pointer("/env/ANTHROPIC_AUTH_TOKEN"))
            .or_else(|| text(settings.pointer("/env/ANTHROPIC_API_KEY"))),
        "codex" => text(settings.pointer("/auth/OPENAI_API_KEY")),
        "gemini" => text(settings.pointer("/env/GEMINI_API_KEY")),
        "opencode" => text(settings.pointer("/options/apiKey")),
        _ => None,
    }
}

/// The address a card sends requests to.
fn card_address(app: &str, settings: &Value) -> Option<String> {
    match app {
        "claude" => text(settings.pointer("/env/ANTHROPIC_BASE_URL")).map(str::to_string),
        "gemini" => text(settings.pointer("/env/GOOGLE_GEMINI_BASE_URL")).map(str::to_string),
        "opencode" => text(settings.pointer("/options/baseURL")).map(str::to_string),
        "codex" => text(settings.get("config"))
            .and_then(crate::codex_catalog::extract_codex_base_url)
            .map(|url| url.trim().to_string())
            .filter(|url| !url.is_empty()),
        _ => None,
    }
}

/// The model a card names for its client.
fn card_model(app: &str, settings: &Value) -> Option<String> {
    match app {
        "codex" => text(settings.get("config"))
            .and_then(|config| config.parse::<toml::Value>().ok())
            .and_then(|doc| text_owned(doc.get("model").and_then(|v| v.as_str()))),
        "gemini" => text(settings.pointer("/env/GEMINI_MODEL")).map(str::to_string),
        "opencode" => settings
            .get("models")
            .and_then(Value::as_object)
            .and_then(|models| models.keys().next())
            .map(|model| model.trim().to_string())
            .filter(|model| !model.is_empty()),
        _ => text(settings.pointer("/env/ANTHROPIC_MODEL"))
            .or_else(|| text(settings.get("model")))
            .map(str::to_string),
    }
}

fn text_owned(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
}

/// The address (without a trailing slash) and the key a card's usage query asks with, where each client's card keeps
/// them. Only for the clients whose cards the page asks about (`PLAN_APPS` in `src/shoal/PlansPage.tsx`). The
/// client's own card keeps none: for it they are read from the client's own settings at the moment of the query, and
/// kept nowhere (Claude Code: the `env` of its `settings.json`, where the old app's copy came from; the other
/// clients: none).
pub fn card_credentials(app: &AppType, card: &Provider) -> (String, String) {
    let own;
    let settings = if card.kind == Kind::Own {
        own = own_settings_now(app);
        &own
    } else {
        &card.settings_config
    };
    let text = |at: &str| {
        settings
            .pointer(at)
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };
    // The first that is set: presets leave some of them present but empty
    let first = |at: &[&str]| {
        at.iter()
            .map(|&at| text(at))
            .find(|value| !value.is_empty())
            .unwrap_or_default()
    };
    let (base_url, api_key) = match app {
        AppType::Claude => (
            text("/env/ANTHROPIC_BASE_URL"),
            first(&[
                "/env/ANTHROPIC_AUTH_TOKEN",
                "/env/ANTHROPIC_API_KEY",
                "/env/OPENROUTER_API_KEY",
                "/env/GOOGLE_API_KEY",
            ]),
        ),
        AppType::Codex => {
            let config = settings.get("config").and_then(Value::as_str);
            let key = text("/auth/OPENAI_API_KEY").trim().to_string();
            (
                config
                    .and_then(crate::codex_catalog::extract_codex_base_url)
                    .unwrap_or_default(),
                Some(key)
                    .filter(|key| !key.is_empty())
                    .or_else(|| {
                        config.and_then(codex_project::extract_codex_experimental_bearer_token)
                    })
                    .unwrap_or_default(),
            )
        }
        AppType::Gemini | AppType::Agy => (
            text("/env/GOOGLE_GEMINI_BASE_URL"),
            first(&["/env/GEMINI_API_KEY", "/env/GOOGLE_API_KEY"]),
        ),
        AppType::OpenCode | AppType::Mcode => (text("/options/baseURL"), text("/options/apiKey")),
        AppType::Kimi => (text("/provider/base_url"), text("/provider/api_key")),
        _ => Default::default(),
    };
    (base_url.trim_end_matches('/').to_string(), api_key)
}

/// What a client's own settings hold now, for its own card's usage query: Claude Code's `settings.json` as it is
/// (read, never written); nothing for the other clients.
fn own_settings_now(app: &AppType) -> Value {
    if *app != AppType::Claude {
        return Value::Null;
    }
    let path = shoal_base::config::get_claude_settings_path();
    let read = crate::live::read_current(&path).ok().flatten();
    read.and_then(|pre| crate::live::parse_json(&path, Some(&pre)).ok())
        .map(|(settings, _)| settings)
        .unwrap_or_default()
}

/// Whether the card is the client as it is on this computer: the client's own card, or a card the old app kept
/// for the client's own sign-in with no account or key of its own.
fn own_like(app: &str, card: &Provider) -> bool {
    if card.id == OWN_ID {
        return true;
    }
    if is_official_account(app, card) {
        return !bound_account(app, card) && card_key(app, &card.settings_config).is_none();
    }
    // OpenCode with neither a key nor a model on the card is OpenCode as it is
    app == "opencode"
        && card_key(app, &card.settings_config).is_none()
        && card_model(app, &card.settings_config).is_none()
}

/// How a session starts on `card` in `app`'s client.
pub fn kind(app: &str, card: &Provider) -> Kind {
    if !SOURCED_CLIENTS.contains(&app) {
        return Kind::Unavailable;
    }
    if own_like(app, card) {
        return Kind::Own;
    }
    if provider_needs_routing(app, card) || bound_account(app, card) {
        return Kind::Unavailable;
    }
    let launchable = match app {
        // every key of the session is the card's or blank, whatever the card leaves out
        "claude" | "opencode" => true,
        // only a card with a route of its own can be given to one Codex process
        "codex" => crate::codex_terminal::project(card)
            .is_ok_and(|p| matches!(p.route, Route::Custom { .. } | Route::BuiltIn { .. })),
        "gemini" => card_key(app, &card.settings_config).is_some(),
        _ => false,
    };
    if launchable {
        Kind::Key
    } else {
        Kind::Unavailable
    }
}

fn row_to_card(row: &rusqlite::Row<'_>) -> rusqlite::Result<Provider> {
    let settings: String = row.get(2)?;
    let meta: String = row.get(10)?;
    Ok(Provider {
        id: row.get(0)?,
        name: row.get(1)?,
        settings_config: serde_json::from_str(&settings).unwrap_or(Value::Null),
        website_url: row.get(3)?,
        category: row.get(4)?,
        created_at: row.get(5)?,
        sort_index: row.get(6)?,
        notes: row.get(7)?,
        icon: row.get(8)?,
        icon_color: row.get(9)?,
        meta: Some(serde_json::from_str(&meta).unwrap_or_else(|_| json!({}))),
        in_failover_queue: row.get(11)?,
        kind: Kind::default(),
    })
}

const CARD_COLUMNS: &str = "id, name, settings_config, website_url, category, created_at, sort_index, notes, icon, icon_color, meta, in_failover_queue";

/// Every row of a client, in the old app's order.
fn all_rows(db: &Database, app: &str) -> Result<Vec<Provider>, AppError> {
    let conn = lock_conn!(db.conn);
    let mut stmt = conn.prepare(&format!(
        "SELECT {CARD_COLUMNS} FROM providers WHERE app_type = ?1
         ORDER BY COALESCE(sort_index, 999999), created_at ASC, id ASC"
    ))?;
    let rows = stmt.query_map(params![app], row_to_card)?;
    let mut cards = Vec::new();
    for row in rows {
        let mut card = row?;
        card.kind = kind(app, &card);
        cards.push(card);
    }
    Ok(cards)
}

/// The settings of a client's own card when the app makes it: nothing is read out of the client's files.
fn own_settings(app: &str) -> Value {
    match app {
        "codex" => json!({ "auth": {}, "config": "" }),
        "opencode" => json!({ "options": {}, "models": {} }),
        _ => json!({ "env": {} }),
    }
}

fn insert(db: &Database, app: &str, card: &Provider) -> Result<(), AppError> {
    insert_as(db, app, card, "INSERT")
}

/// `verb` is `INSERT`, or `INSERT OR IGNORE` for the client's own card, which two readers of the list may both find
/// missing and both make: the page asks for it from several places at once.
fn insert_as(db: &Database, app: &str, card: &Provider, verb: &str) -> Result<(), AppError> {
    let conn = lock_conn!(db.conn);
    conn.execute(
        &format!(
            "{verb} INTO providers (
            id, app_type, name, settings_config, website_url, category,
            created_at, sort_index, notes, icon, icon_color, meta, is_current, in_failover_queue
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 0, 0)"
        ),
        params![
            card.id,
            app,
            card.name,
            card.settings_config.to_string(),
            card.website_url,
            card.category,
            card.created_at,
            card.sort_index,
            card.notes,
            card.icon,
            card.icon_color,
            card.meta.clone().unwrap_or_else(|| json!({})).to_string(),
        ],
    )?;
    Ok(())
}

/// The id of the client's own card among `cards`: the one called [`OWN_ID`], else the first that is the client as
/// it is.
fn own_among(cards: &[Provider]) -> Option<&str> {
    cards
        .iter()
        .find(|card| card.id == OWN_ID)
        .or_else(|| cards.iter().find(|card| card.kind == Kind::Own))
        .map(|card| card.id.as_str())
}

/// A client's rows with its own card among them: made here, empty, where the database has none.
fn rows_with_own(db: &Database, app: &str) -> Result<(Vec<Provider>, Option<String>), AppError> {
    let mut cards = all_rows(db, app)?;
    if !SOURCED_CLIENTS.contains(&app) {
        return Ok((cards, None));
    }
    if own_among(&cards).is_none() {
        let mut own = Provider::with_id(
            OWN_ID.to_string(),
            OWN_ID.to_string(),
            own_settings(app),
            None,
        );
        own.category = Some("custom".to_string());
        own.created_at = Some(chrono::Utc::now().timestamp_millis());
        own.meta = Some(json!({}));
        insert_as(db, app, &own, "INSERT OR IGNORE")?;
        cards = all_rows(db, app)?;
    }
    let own = own_among(&cards).map(str::to_string);
    Ok((cards, own))
}

/// A client's cards (the old `get_providers`): its own card, and every other card with how it starts. A second
/// card for the client's own sign-in (the old app kept an "official" one beside the one it read from the client's
/// files) is the same thing under another name and is left out. The client's own card is listed without what the
/// old app copied into it from the client's files: it starts the client as it is, whatever that copy says.
pub fn list_sources(db: &Database, app: &str) -> Result<IndexMap<String, Provider>, AppError> {
    let (cards, own) = rows_with_own(db, app)?;
    Ok(cards
        .into_iter()
        .filter(|card| card.kind != Kind::Own || Some(&card.id) == own.as_ref())
        .map(|mut card| {
            if card.kind == Kind::Own {
                card.settings_config = own_settings(app);
            }
            (card.id.clone(), card)
        })
        .collect())
}

/// The id of a client's own card (the old `get_current_provider`: the card that is the client's own files). Empty
/// for a client that starts only as it is.
pub fn own_source_id(db: &Database, app: &str) -> Result<String, AppError> {
    Ok(rows_with_own(db, app)?.1.unwrap_or_default())
}

/// One card by its id, listed or not, with how it starts.
pub fn source(db: &Database, app: &str, id: &str) -> Result<Option<Provider>, AppError> {
    let conn = lock_conn!(db.conn);
    let card = conn
        .query_row(
            &format!("SELECT {CARD_COLUMNS} FROM providers WHERE id = ?1 AND app_type = ?2"),
            params![id, app],
            row_to_card,
        )
        .optional()?;
    Ok(card.map(|mut card| {
        card.kind = kind(app, &card);
        card
    }))
}

/// A key to add as a source: the client it is for, how it is listed, its address as the client takes it, its key,
/// and the models chosen for it (Claude Code: a main one and one for each of its tiers).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddSource {
    pub app: String,
    pub name: String,
    pub endpoint: String,
    pub api_key: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub haiku_model: Option<String>,
    #[serde(default)]
    pub sonnet_model: Option<String>,
    #[serde(default)]
    pub opus_model: Option<String>,
}

/// The site a source's address belongs to: its host without a leading `api.` or `api-`.
fn infer_homepage_from_endpoint(endpoint: &str) -> Option<String> {
    let url = url::Url::parse(endpoint).ok()?;
    let host = url.host_str()?;
    let clean_host = host
        .strip_prefix("api.")
        .or_else(|| host.strip_prefix("api-"))
        .unwrap_or(host);
    Some(format!("https://{clean_host}"))
}

/// What OpenCode would read as a variable or a file in a value of its config.
fn has_dynamic_reference(value: &str) -> bool {
    value.contains("${") || value.contains("{env:") || value.contains("{file:")
}

fn claude_settings(request: &AddSource) -> Value {
    let mut env = Map::new();
    env.insert("ANTHROPIC_AUTH_TOKEN".to_string(), json!(request.api_key));
    env.insert("ANTHROPIC_BASE_URL".to_string(), json!(request.endpoint));
    if let Some(model) = &request.model {
        env.insert("ANTHROPIC_MODEL".to_string(), json!(model));
    }
    if let Some(haiku_model) = &request.haiku_model {
        env.insert(
            "ANTHROPIC_DEFAULT_HAIKU_MODEL".to_string(),
            json!(haiku_model),
        );
    }
    if let Some(sonnet_model) = &request.sonnet_model {
        env.insert(
            "ANTHROPIC_DEFAULT_SONNET_MODEL".to_string(),
            json!(sonnet_model),
        );
    }
    if let Some(opus_model) = &request.opus_model {
        env.insert(
            "ANTHROPIC_DEFAULT_OPUS_MODEL".to_string(),
            json!(opus_model),
        );
    }
    let mut settings = json!({ "env": env });
    normalize_claude_models_in_value(&mut settings);
    settings
}

/// Fills the tiers a Claude Code card leaves out from the model it names, and drops the old name for the small
/// model. Returns whether anything changed.
fn normalize_claude_models_in_value(settings: &mut Value) -> bool {
    let mut changed = false;
    let env = match settings.get_mut("env").and_then(|v| v.as_object_mut()) {
        Some(obj) => obj,
        None => return changed,
    };
    let get = |env: &Map<String, Value>, key: &str| {
        env.get(key).and_then(|v| v.as_str()).map(str::to_string)
    };
    let model = get(env, "ANTHROPIC_MODEL");
    let small_fast = get(env, "ANTHROPIC_SMALL_FAST_MODEL");
    let target_haiku = get(env, "ANTHROPIC_DEFAULT_HAIKU_MODEL")
        .or_else(|| small_fast.clone())
        .or_else(|| model.clone());
    let target_sonnet = get(env, "ANTHROPIC_DEFAULT_SONNET_MODEL")
        .or_else(|| model.clone())
        .or_else(|| small_fast.clone());
    let target_opus = get(env, "ANTHROPIC_DEFAULT_OPUS_MODEL")
        .or_else(|| model.clone())
        .or_else(|| small_fast.clone());
    for (key, target) in [
        ("ANTHROPIC_DEFAULT_HAIKU_MODEL", target_haiku),
        ("ANTHROPIC_DEFAULT_SONNET_MODEL", target_sonnet),
        ("ANTHROPIC_DEFAULT_OPUS_MODEL", target_opus),
    ] {
        if env.get(key).is_none() {
            if let Some(v) = target {
                env.insert(key.to_string(), Value::String(v));
                changed = true;
            }
        }
    }
    if env.shift_remove("ANTHROPIC_SMALL_FAST_MODEL").is_some() {
        changed = true;
    }
    changed
}

fn codex_settings(request: &AddSource) -> Value {
    let provider_display_name = request
        .name
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .to_string();
    let provider_display_name = if provider_display_name.is_empty() {
        "custom".to_string()
    } else {
        provider_display_name
    };
    let model_name = request.model.as_deref().unwrap_or("gpt-5-codex");
    let endpoint = request.endpoint.trim().trim_end_matches('/');

    let provider_display_name = toml_edit::Value::from(provider_display_name.as_str()).to_string();
    let model_name = toml_edit::Value::from(model_name).to_string();
    let endpoint = toml_edit::Value::from(endpoint).to_string();
    let config_toml = format!(
        r#"model_provider = "custom"
model = {model_name}
model_reasoning_effort = "high"
disable_response_storage = true

[model_providers.custom]
name = {provider_display_name}
base_url = {endpoint}
wire_api = "responses"
requires_openai_auth = true
"#
    );
    json!({
        "auth": {
            "OPENAI_API_KEY": request.api_key,
        },
        "config": config_toml
    })
}

fn gemini_settings(request: &AddSource) -> Value {
    let mut env = Map::new();
    env.insert("GEMINI_API_KEY".to_string(), json!(request.api_key));
    env.insert(
        "GOOGLE_GEMINI_BASE_URL".to_string(),
        json!(request.endpoint),
    );
    if let Some(model) = &request.model {
        env.insert("GEMINI_MODEL".to_string(), json!(model));
    }
    json!({ "env": env })
}

fn opencode_settings(request: &AddSource) -> Value {
    let mut options = Map::new();
    if !request.endpoint.is_empty() {
        options.insert("baseURL".to_string(), json!(request.endpoint));
    }
    options.insert("apiKey".to_string(), json!(request.api_key));
    let mut models = Map::new();
    if let Some(model) = &request.model {
        models.insert(model.clone(), json!({ "name": model }));
    }
    json!({
        "npm": "@ai-sdk/openai-compatible",
        "options": options,
        "models": models
    })
}

/// The card a key becomes, as the old app's import wrote it (the row's bytes are the same, so the old app reads
/// it too), without its id.
fn key_card(request: &AddSource) -> Result<Provider, AppError> {
    let app = request.app.as_str();
    if request.api_key.is_empty() {
        return Err(AppError::InvalidInput(
            "API key cannot be empty".to_string(),
        ));
    }
    if request.endpoint.trim().is_empty() {
        return Err(AppError::InvalidInput(
            "Endpoint cannot be empty".to_string(),
        ));
    }
    let homepage = infer_homepage_from_endpoint(request.endpoint.trim()).ok_or_else(|| {
        AppError::InvalidInput("Homepage is required (either in URL or config file)".to_string())
    })?;
    let (settings_config, meta) = match app {
        "claude" => (
            claude_settings(request),
            json!({ "commonConfigEnabled": true }),
        ),
        "codex" => (
            codex_settings(request),
            json!({ "commonConfigEnabled": true }),
        ),
        "gemini" => (
            gemini_settings(request),
            json!({ "commonConfigEnabled": true }),
        ),
        "opencode" => {
            let fields = [
                ("name", Some(request.name.as_str())),
                ("endpoint", Some(request.endpoint.as_str())),
                ("apiKey", Some(request.api_key.as_str())),
                ("model", request.model.as_deref()),
            ];
            for (field, value) in fields {
                if value.is_some_and(has_dynamic_reference) {
                    return Err(AppError::InvalidInput(format!(
                        "The link's '{field}' uses syntax that opencode would expand into a command, an \
                         environment variable or a local file; it cannot be imported from a link. Add the \
                         provider manually instead."
                    )));
                }
            }
            // kept out of OpenCode's own config, as the old app marked a card it had not written there
            (
                opencode_settings(request),
                json!({ "liveConfigManaged": false }),
            )
        }
        other => {
            return Err(AppError::InvalidInput(format!("Invalid app type: {other}")));
        }
    };
    let mut card = Provider::with_id(
        String::new(),
        request.name.clone(),
        settings_config,
        Some(homepage),
    );
    card.meta = Some(meta);
    Ok(card)
}

/// A new card's id, as the old app's import made it.
fn new_id(app: &str, name: &str) -> String {
    if app == "opencode" {
        // an OpenCode id is also a provider's id in its config: a slug
        let slug = name
            .split(|c: char| !c.is_ascii_alphanumeric())
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join("-")
            .to_ascii_lowercase();
        let slug = if slug.is_empty() { "provider" } else { &slug };
        format!("{slug}-{}", uuid::Uuid::new_v4().simple())
    } else {
        let timestamp = chrono::Utc::now().timestamp_millis();
        let sanitized_name = name
            .chars()
            .filter(|c| c.is_alphanumeric() || *c == '-' || *c == '_')
            .collect::<String>()
            .to_lowercase();
        format!("{sanitized_name}-{timestamp}")
    }
}

/// The same source: the same address (a trailing slash aside), key and model.
fn same_source(app: &str, a: &Value, b: &Value) -> bool {
    let address = |settings: &Value| {
        card_address(app, settings).map(|address| address.trim_end_matches('/').to_string())
    };
    let (address_a, key_a) = (address(a), card_key(app, a));
    address_a.is_some()
        && key_a.is_some()
        && address_a == address(b)
        && key_a == card_key(app, b)
        && card_model(app, a).unwrap_or_default() == card_model(app, b).unwrap_or_default()
}

/// Adds a source from a key and returns its card's id; the card that is the same source already (address, key and
/// model, and one a session can start on) is returned instead of a second one. Only the app's own list changes:
/// nothing of the client's configuration is written.
pub fn add_source(db: &Database, request: AddSource) -> Result<String, AppError> {
    let app = request.app.clone();
    let mut card = key_card(&request)?;
    if let Some(same) = all_rows(db, &app)?.into_iter().find(|existing| {
        existing.kind == Kind::Key
            && same_source(&app, &existing.settings_config, &card.settings_config)
    }) {
        return Ok(same.id);
    }
    card.id = new_id(&app, &request.name);
    insert(db, &app, &card)?;
    Ok(card.id)
}

/// Gives a card another name. Only the name changes; the rest of the row stays byte for byte.
pub fn rename_source(db: &Database, app: &str, id: &str, name: &str) -> Result<(), AppError> {
    let name = name.trim();
    if name.is_empty() {
        return Err(AppError::InvalidInput("Name cannot be empty".to_string()));
    }
    let conn = lock_conn!(db.conn);
    let changed = conn.execute(
        "UPDATE providers SET name = ?1 WHERE id = ?2 AND app_type = ?3",
        params![name, id, app],
    )?;
    if changed == 0 {
        return Err(AppError::Message(format!("提供商 {id} 不存在")));
    }
    Ok(())
}

/// Deletes a card. The client's own card stays: it is what the client starts on as it is. Nothing of the client's
/// configuration is touched.
pub fn delete_source(db: &Database, app: &str, id: &str) -> Result<(), AppError> {
    if rows_with_own(db, app)?.1.as_deref() == Some(id) {
        return Err(AppError::Message(
            "无法删除当前正在使用的供应商".to_string(),
        ));
    }
    let conn = lock_conn!(db.conn);
    conn.execute(
        "DELETE FROM providers WHERE id = ?1 AND app_type = ?2",
        params![id, app],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn provider(meta: Value, settings: Value) -> Provider {
        let mut provider = Provider::with_id("p".into(), "P".into(), settings, None);
        provider.meta = Some(meta);
        provider
    }

    fn db() -> Database {
        Database::memory().expect("an empty database")
    }

    fn request(app: &str, name: &str, endpoint: &str, key: &str, model: Option<&str>) -> AddSource {
        AddSource {
            app: app.into(),
            name: name.into(),
            endpoint: endpoint.into(),
            api_key: key.into(),
            model: model.map(str::to_string),
            ..AddSource::default()
        }
    }

    /// A row as the database holds it: the columns the old app's own rows are compared by.
    fn stored(
        db: &Database,
        app: &str,
        id: &str,
    ) -> (String, String, Option<String>, String, bool) {
        let conn = db.conn.lock().unwrap();
        conn.query_row(
            "SELECT name, settings_config, website_url, meta, is_current FROM providers WHERE id = ?1 AND app_type = ?2",
            params![id, app],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
        )
        .unwrap()
    }

    #[test]
    fn needs_routing_mirrors_the_frontend_rule() {
        let plain = provider(json!({}), json!({}));
        for app in ["claude", "codex", "gemini", "grokbuild", "opencode"] {
            assert!(!provider_needs_routing(app, &plain), "{app:?}");
        }

        let copilot = provider(json!({"providerType": "github_copilot"}), json!({}));
        for app in ["claude", "codex", "grokbuild"] {
            assert!(provider_needs_routing(app, &copilot), "{app:?}");
        }
        assert!(!provider_needs_routing("gemini", &copilot));

        let openai_chat = provider(json!({"apiFormat": "openai_chat"}), json!({}));
        assert!(provider_needs_routing("claude", &openai_chat));
        assert!(provider_needs_routing("codex", &openai_chat));
        let anthropic = provider(json!({"apiFormat": "anthropic"}), json!({}));
        assert!(!provider_needs_routing("claude", &anthropic));
        assert!(provider_needs_routing("codex", &anthropic));
        let full_url = provider(json!({"isFullUrl": true}), json!({}));
        assert!(provider_needs_routing("claude", &full_url));

        let codex_config = |wire_api: &str| {
            json!({
                "auth": {"OPENAI_API_KEY": "sk"},
                "config": format!(
                    "model_provider = \"x\"\n[model_providers.x]\nbase_url = \"https://x.example/v1\"\nwire_api = \"{wire_api}\"\n"
                )
            })
        };
        let chat_wire = provider(json!({}), codex_config("chat"));
        assert!(provider_needs_routing("codex", &chat_wire));
        let responses_wire = provider(json!({}), codex_config("responses"));
        assert!(!provider_needs_routing("codex", &responses_wire));

        // an official card never does
        let mut official = copilot.clone();
        official.category = Some("official".to_string());
        assert!(!provider_needs_routing("claude", &official));
    }

    #[test]
    fn codex_wire_api_falls_back_to_a_single_assignment_when_toml_is_broken() {
        assert_eq!(
            codex_wire_api("wire_api = \"chat\"\nbroken = [").as_deref(),
            Some("chat")
        );
        assert_eq!(
            codex_wire_api("wire_api = \"chat\"\nwire_api = \"responses\"\nx = ["),
            None
        );
    }

    #[test]
    fn a_card_is_the_client_s_own_a_key_card_or_one_that_cannot_start_here() {
        let card =
            |id: &str, settings: Value| Provider::with_id(id.into(), id.into(), settings, None);
        let official = |id: &str, settings: Value| {
            let mut card = card(id, settings);
            card.category = Some("official".into());
            card
        };
        // the client's own card, whatever the old app copied into it, and its official cards
        let copied = json!({ "env": { "ANTHROPIC_BASE_URL": "https://r.example", "ANTHROPIC_AUTH_TOKEN": "sk" } });
        assert_eq!(kind("claude", &card(OWN_ID, copied.clone())), Kind::Own);
        assert_eq!(
            kind("claude", &official("claude-official", json!({ "env": {} }))),
            Kind::Own
        );
        assert_eq!(
            kind(
                "codex",
                &official("codex-official", json!({ "auth": {}, "config": "" }))
            ),
            Kind::Own
        );
        assert_eq!(
            kind(
                "gemini",
                &official("gemini-official", json!({ "env": {}, "config": {} }))
            ),
            Kind::Own
        );
        // a key card of each client
        assert_eq!(kind("claude", &card("relay", copied)), Kind::Key);
        let codex = codex_settings(&request(
            "codex",
            "Relay",
            "https://r.example/v1",
            "sk",
            Some("gpt-5"),
        ));
        assert_eq!(kind("codex", &card("relay", codex.clone())), Kind::Key);
        assert_eq!(
            kind(
                "gemini",
                &card("relay", json!({ "env": { "GEMINI_API_KEY": "g" } }))
            ),
            Kind::Key
        );
        assert_eq!(
            kind(
                "opencode",
                &card(
                    "relay",
                    json!({ "options": { "apiKey": "sk" }, "models": {} })
                )
            ),
            Kind::Key
        );
        // OpenCode with nothing of its own on the card is OpenCode as it is
        assert_eq!(
            kind("opencode", &card("bare", json!({ "options": {} }))),
            Kind::Own
        );

        // what follows the client's sign-in without being its own card: only a switch of the client's files ran it
        assert_eq!(
            kind(
                "codex",
                &card(
                    "model-only",
                    json!({ "auth": {}, "config": "model = \"m\"\n" })
                )
            ),
            Kind::Unavailable
        );
        assert_eq!(
            kind("gemini", &card("keyless", json!({ "env": {} }))),
            Kind::Unavailable
        );
        // what the router ran: another format, a sign-in it put into each request, an account it managed
        let mut chat = card("chat", codex);
        chat.meta = Some(json!({ "apiFormat": "openai_chat" }));
        assert_eq!(kind("codex", &chat), Kind::Unavailable);
        let mut copilot = card("copilot", json!({ "env": {} }));
        copilot.meta = Some(json!({ "providerType": "github_copilot" }));
        assert_eq!(kind("claude", &copilot), Kind::Unavailable);
        let mut account = official("max", json!({ "env": {} }));
        account.meta = Some(json!({ "authBinding": {
            "source": "managed_account", "authProvider": "claude_official", "accountId": "a1"
        } }));
        assert_eq!(kind("claude", &account), Kind::Unavailable);
        // a client that only starts as it is has no card to start on
        assert_eq!(
            kind("grokbuild", &card(OWN_ID, json!({}))),
            Kind::Unavailable
        );
    }

    #[test]
    fn deeplink_claude_rows() {
        let db = db();
        let id = add_source(
            &db,
            AddSource {
                haiku_model: Some("claude-haiku-4-5".into()),
                sonnet_model: Some("claude-sonnet-4-5".into()),
                opus_model: Some("claude-opus-4-1".into()),
                ..request(
                    "claude",
                    "Relay A",
                    "https://api.relay-a.example/anthropic",
                    "sk-relay-a",
                    Some("claude-sonnet-4-5"),
                )
            },
        )
        .unwrap();
        assert!(id.starts_with("relaya-"), "{id}");
        assert_eq!(
            stored(&db, "claude", &id),
            (
                "Relay A".to_string(),
                r#"{"env":{"ANTHROPIC_AUTH_TOKEN":"sk-relay-a","ANTHROPIC_BASE_URL":"https://api.relay-a.example/anthropic","ANTHROPIC_MODEL":"claude-sonnet-4-5","ANTHROPIC_DEFAULT_HAIKU_MODEL":"claude-haiku-4-5","ANTHROPIC_DEFAULT_SONNET_MODEL":"claude-sonnet-4-5","ANTHROPIC_DEFAULT_OPUS_MODEL":"claude-opus-4-1"}}"#.to_string(),
                Some("https://relay-a.example".to_string()),
                r#"{"commonConfigEnabled":true}"#.to_string(),
                false,
            )
        );
        // without models, the address and the key alone
        let id = add_source(
            &db,
            request(
                "claude",
                "Relay B",
                "https://api.relay-b.example",
                "sk-relay-b",
                None,
            ),
        )
        .unwrap();
        assert_eq!(
            stored(&db, "claude", &id).1,
            r#"{"env":{"ANTHROPIC_AUTH_TOKEN":"sk-relay-b","ANTHROPIC_BASE_URL":"https://api.relay-b.example"}}"#
        );
    }

    #[test]
    fn deeplink_codex_rows() {
        let db = db();
        let id = add_source(
            &db,
            request(
                "codex",
                "Relay Codex",
                "https://api.relay.example/v1",
                "sk-relay-codex",
                Some("gpt-5-codex"),
            ),
        )
        .unwrap();
        assert!(id.starts_with("relaycodex-"), "{id}");
        assert_eq!(
            stored(&db, "codex", &id),
            (
                "Relay Codex".to_string(),
                r#"{"auth":{"OPENAI_API_KEY":"sk-relay-codex"},"config":"model_provider = \"custom\"\nmodel = \"gpt-5-codex\"\nmodel_reasoning_effort = \"high\"\ndisable_response_storage = true\n\n[model_providers.custom]\nname = \"Relay Codex\"\nbase_url = \"https://api.relay.example/v1\"\nwire_api = \"responses\"\nrequires_openai_auth = true\n"}"#.to_string(),
                Some("https://relay.example".to_string()),
                r#"{"commonConfigEnabled":true}"#.to_string(),
                false,
            )
        );
    }

    #[test]
    fn deeplink_gemini_rows() {
        let db = db();
        let id = add_source(
            &db,
            request(
                "gemini",
                "Relay Gemini",
                "https://api.relay.example",
                "g-relay",
                Some("gemini-2.5-pro"),
            ),
        )
        .unwrap();
        assert_eq!(
            stored(&db, "gemini", &id),
            (
                "Relay Gemini".to_string(),
                r#"{"env":{"GEMINI_API_KEY":"g-relay","GOOGLE_GEMINI_BASE_URL":"https://api.relay.example","GEMINI_MODEL":"gemini-2.5-pro"}}"#.to_string(),
                Some("https://relay.example".to_string()),
                r#"{"commonConfigEnabled":true}"#.to_string(),
                false,
            )
        );
    }

    #[test]
    fn an_opencode_key_is_a_card_of_the_app_alone_under_a_slug() {
        let db = db();
        let id = add_source(
            &db,
            request(
                "opencode",
                "Relay 中转",
                "https://relay.example/v1",
                "sk-x",
                Some("glm-4.6"),
            ),
        )
        .unwrap();
        assert!(id.starts_with("relay-"), "{id}");
        let (_, settings, _, meta, _) = stored(&db, "opencode", &id);
        assert_eq!(
            settings,
            r#"{"npm":"@ai-sdk/openai-compatible","options":{"baseURL":"https://relay.example/v1","apiKey":"sk-x"},"models":{"glm-4.6":{"name":"glm-4.6"}}}"#
        );
        assert_eq!(meta, r#"{"liveConfigManaged":false}"#);
        // what OpenCode would read as a variable or a file is refused
        let refused = add_source(
            &db,
            request(
                "opencode",
                "Relay",
                "https://relay.example/v1",
                "{env:HOME}",
                None,
            ),
        );
        assert!(refused.is_err());
        // a client that takes no key card
        assert!(add_source(
            &db,
            request("grokbuild", "X", "https://x.example/v1", "sk", None)
        )
        .is_err());
        assert!(add_source(&db, request("claude", "X", "not an address", "sk", None)).is_err());
        assert!(add_source(&db, request("claude", "X", "https://x.example", "", None)).is_err());
    }

    #[test]
    fn the_same_address_key_and_model_is_one_source() {
        let db = db();
        let add = |endpoint: &str, key: &str, model: Option<&str>| {
            add_source(&db, request("codex", "Relay", endpoint, key, model)).unwrap()
        };
        let first = add("https://r.example/v1", "sk-1", Some("gpt-5"));
        std::thread::sleep(std::time::Duration::from_millis(2));
        // a trailing slash aside
        assert_eq!(add("https://r.example/v1/", "sk-1", Some("gpt-5")), first);
        // another model, key or address is a source of its own
        let other_model = add("https://r.example/v1", "sk-1", Some("gpt-5-mini"));
        std::thread::sleep(std::time::Duration::from_millis(2));
        let other_key = add("https://r.example/v1", "sk-2", Some("gpt-5"));
        std::thread::sleep(std::time::Duration::from_millis(2));
        let other_address = add("https://s.example/v1", "sk-1", Some("gpt-5"));
        let ids = [&first, &other_model, &other_key, &other_address];
        assert_eq!(
            ids.iter().collect::<std::collections::HashSet<_>>().len(),
            4
        );
        // only a card a session can start on counts: the same source behind the router is not this one
        let routed = add("https://t.example/v1", "sk-9", Some("gpt-5"));
        db.conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE providers SET meta = '{\"apiFormat\":\"openai_chat\"}' WHERE id = ?1",
                params![routed],
            )
            .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(2));
        assert_ne!(add("https://t.example/v1", "sk-9", Some("gpt-5")), routed);
    }

    /// A database as the old app left it: the card it read from the client's files, its official card, a key
    /// card, and a card only its router ran.
    fn old_rows(db: &Database) {
        let conn = db.conn.lock().unwrap();
        for (id, name, settings, category, meta, current, sort) in [
            (
                "default",
                "default",
                r#"{"env":{"ANTHROPIC_AUTH_TOKEN":"sk-own"},"permissions":{}}"#,
                Some("custom"),
                "{}",
                1,
                None,
            ),
            (
                "claude-official",
                "Claude Official",
                r#"{"env":{}}"#,
                Some("official"),
                "{}",
                0,
                Some(1),
            ),
            (
                "relay-1",
                "Relay",
                r#"{"env":{"ANTHROPIC_BASE_URL":"https://r.example","ANTHROPIC_AUTH_TOKEN":"sk-r"}}"#,
                None,
                r#"{"commonConfigEnabled":true,"usage_script":{"enabled":false}}"#,
                0,
                Some(2),
            ),
            (
                "chat-1",
                "Chat",
                r#"{"env":{"ANTHROPIC_BASE_URL":"https://c.example","ANTHROPIC_AUTH_TOKEN":"sk-c"}}"#,
                None,
                r#"{"apiFormat":"openai_chat"}"#,
                0,
                Some(3),
            ),
        ] {
            conn.execute(
                "INSERT INTO providers (id, app_type, name, settings_config, category, meta, is_current, sort_index)
                 VALUES (?1, 'claude', ?2, ?3, ?4, ?5, ?6, ?7)",
                params![id, name, settings, category, meta, current, sort],
            )
            .unwrap();
        }
    }

    #[test]
    fn rows_of_the_old_app_are_listed_with_one_card_for_the_client_itself() {
        let db = db();
        old_rows(&db);
        let cards = list_sources(&db, "claude").unwrap();
        let listed: Vec<(&str, Kind)> = cards.values().map(|c| (c.id.as_str(), c.kind)).collect();
        assert_eq!(
            listed,
            [
                ("relay-1", Kind::Key),
                ("chat-1", Kind::Unavailable),
                ("default", Kind::Own),
            ]
        );
        assert_eq!(own_source_id(&db, "claude").unwrap(), "default");
        // what the old app copied from the client's files stays in its row and does not reach the page
        assert_eq!(cards["default"].settings_config, json!({ "env": {} }));
        assert!(stored(&db, "claude", "default").1.contains("sk-own"));
        // the official card is the same thing: not listed, and still a card a session of before resumes on
        assert_eq!(
            source(&db, "claude", "claude-official")
                .unwrap()
                .unwrap()
                .kind,
            Kind::Own
        );
        // the page reads a card as before, and what the old app kept beside it comes back as it was
        let relay = serde_json::to_value(&cards["relay-1"]).unwrap();
        assert_eq!(
            relay["settingsConfig"]["env"]["ANTHROPIC_AUTH_TOKEN"],
            "sk-r"
        );
        assert_eq!(relay["meta"]["usage_script"]["enabled"], false);
        assert_eq!(relay["kind"], "key");
        assert_eq!(relay["sortIndex"], 2);
    }

    #[test]
    fn a_client_without_a_card_of_its_own_gets_one_that_holds_nothing() {
        let db = db();
        for app in SOURCED_CLIENTS {
            assert_eq!(own_source_id(&db, app).unwrap(), OWN_ID);
            let cards = list_sources(&db, app).unwrap();
            assert_eq!(cards.len(), 1, "{app}");
            assert_eq!(cards[OWN_ID].kind, Kind::Own);
        }
        assert_eq!(stored(&db, "codex", OWN_ID).1, r#"{"auth":{},"config":""}"#);
        assert_eq!(stored(&db, "claude", OWN_ID).1, r#"{"env":{}}"#);
        // where the old app left only its official card, that one is the client's own
        let other = Database::memory().unwrap();
        other
            .conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO providers (id, app_type, name, settings_config, category, meta)
                 VALUES ('codex-official', 'codex', 'OpenAI Official', '{\"auth\":{},\"config\":\"\"}', 'official', '{}')",
                [],
            )
            .unwrap();
        assert_eq!(own_source_id(&other, "codex").unwrap(), "codex-official");
        assert_eq!(list_sources(&other, "codex").unwrap().len(), 1);
        // a client that starts only as it is has no card of its own
        assert_eq!(own_source_id(&db, "grokbuild").unwrap(), "");
        assert!(list_sources(&db, "grokbuild").unwrap().is_empty());
    }

    #[test]
    fn a_card_is_renamed_and_deleted_and_the_client_s_own_card_stays() {
        let db = db();
        old_rows(&db);
        let before = stored(&db, "claude", "relay-1");
        rename_source(&db, "claude", "relay-1", "  My relay ").unwrap();
        let after = stored(&db, "claude", "relay-1");
        assert_eq!(after.0, "My relay");
        // nothing else of the row changes
        assert_eq!((&after.1, &after.3), (&before.1, &before.3));
        assert!(rename_source(&db, "claude", "relay-1", " ").is_err());
        assert!(rename_source(&db, "claude", "nobody", "x").is_err());

        assert!(delete_source(&db, "claude", "default").is_err());
        delete_source(&db, "claude", "relay-1").unwrap();
        assert!(source(&db, "claude", "relay-1").unwrap().is_none());
        // a card that cannot start here can still be cleared away
        delete_source(&db, "claude", "chat-1").unwrap();
        assert_eq!(list_sources(&db, "claude").unwrap().len(), 1);
    }

    /// The client's own card keeps no key: its usage query asks with the one in the client's own settings, read at
    /// that moment and written nowhere (not into the file, the card, its row or any other file of the home).
    #[test]
    #[serial_test::serial]
    fn the_own_card_s_query_asks_with_the_key_of_the_client_s_own_settings_and_keeps_it_nowhere() {
        let home = crate::testing::TestHome::new();
        let db = db();
        let settings = home.path().join(".claude").join("settings.json");
        std::fs::create_dir_all(settings.parent().unwrap()).unwrap();
        let text = r#"{"env":{"ANTHROPIC_BASE_URL":"https://relay.example/","ANTHROPIC_AUTH_TOKEN":"sk-live"},"model":"opus"}"#;
        std::fs::write(&settings, text).unwrap();
        let written = std::fs::metadata(&settings).unwrap().modified().unwrap();

        let claude = list_sources(&db, "claude").unwrap();
        let none = (String::new(), String::new());
        assert_eq!(
            card_credentials(&AppType::Claude, &claude[OWN_ID]),
            ("https://relay.example".to_string(), "sk-live".to_string())
        );
        // read, not written
        assert_eq!(std::fs::read_to_string(&settings).unwrap(), text);
        assert_eq!(
            std::fs::metadata(&settings).unwrap().modified().unwrap(),
            written
        );
        assert_eq!(claude[OWN_ID].settings_config, json!({ "env": {} }));
        assert!(!stored(&db, "claude", OWN_ID).1.contains("sk-live"));
        fn files(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
            for entry in std::fs::read_dir(dir).unwrap().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    files(&path, out);
                } else {
                    out.push(path);
                }
            }
        }
        let mut all = Vec::new();
        files(&home.path(), &mut all);
        for file in all.iter().filter(|file| **file != settings) {
            let bytes = std::fs::read(file).unwrap();
            assert!(
                !String::from_utf8_lossy(&bytes).contains("sk-live"),
                "{}",
                file.display()
            );
        }

        // a key card asks with its own, whatever the client's settings say; Codex's own card asks with none
        let relay = add_source(
            &db,
            request("claude", "Relay", "https://r.example", "sk-card", None),
        )
        .unwrap();
        let cards = list_sources(&db, "claude").unwrap();
        assert_eq!(
            card_credentials(&AppType::Claude, &cards[&relay]),
            ("https://r.example".to_string(), "sk-card".to_string())
        );
        let codex = list_sources(&db, "codex").unwrap();
        assert_eq!(card_credentials(&AppType::Codex, &codex[OWN_ID]), none);
        // no settings, no key
        std::fs::remove_file(&settings).unwrap();
        assert_eq!(card_credentials(&AppType::Claude, &claude[OWN_ID]), none);
    }

    #[test]
    fn readers_who_all_find_the_own_card_missing_make_it_once_and_none_fails() {
        let db = std::sync::Arc::new(db());
        // seen on the page: it asks for the list from several places as it opens, on an empty database
        let readers: Vec<_> = (0..8)
            .map(|_| {
                let db = db.clone();
                std::thread::spawn(move || list_sources(&db, "claude").map(|cards| cards.len()))
            })
            .collect();
        for reader in readers {
            assert_eq!(reader.join().unwrap().unwrap(), 1);
        }
        // and the one that made it second is no error either
        let own = source(&db, "claude", OWN_ID).unwrap().unwrap();
        insert_as(&db, "claude", &own, "INSERT OR IGNORE").unwrap();
        assert_eq!(own_source_id(&db, "claude").unwrap(), OWN_ID);
    }
}
