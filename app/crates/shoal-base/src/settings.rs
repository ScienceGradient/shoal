use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{OnceLock, RwLock};
use std::time::Duration;

use crate::app_config::AppType;
use crate::error::AppError;

fn default_true() -> bool {
    true
}

/// Which clients the page lists.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisibleApps {
    #[serde(default = "default_true")]
    pub claude: bool,
    /// The old app's Claude Desktop entry; kept so that a file it wrote reads and writes back whole.
    #[serde(
        rename = "claude-desktop",
        alias = "claudeDesktop",
        alias = "claude_desktop",
        default = "default_true"
    )]
    pub claude_desktop: bool,
    #[serde(default = "default_true")]
    pub codex: bool,
    #[serde(default = "default_true")]
    pub gemini: bool,
    #[serde(default = "default_true")]
    pub grokbuild: bool,
    #[serde(default = "default_true")]
    pub opencode: bool,
    #[serde(default = "default_true")]
    pub openclaw: bool,
    #[serde(default)]
    pub hermes: bool,
    #[serde(default = "default_true")]
    pub pi: bool,
    #[serde(default)]
    pub omp: bool,
    #[serde(default = "default_true")]
    pub mcode: bool,
    #[serde(default = "default_true")]
    pub kimi: bool,
    #[serde(default = "default_true")]
    pub dsh: bool,
    #[serde(default = "default_true")]
    pub agy: bool,
    // The clients the old app did not know: written only once hidden, so a file the old app wrote goes back as it came
    #[serde(default = "default_true", skip_serializing_if = "shown")]
    pub copilot: bool,
    #[serde(
        rename = "qwen-code",
        default = "default_true",
        skip_serializing_if = "shown"
    )]
    pub qwen_code: bool,
    #[serde(default = "default_true", skip_serializing_if = "shown")]
    pub cursor: bool,
}

fn shown(visible: &bool) -> bool {
    *visible
}

impl Default for VisibleApps {
    fn default() -> Self {
        Self {
            claude: true,
            claude_desktop: true,
            codex: true,
            gemini: true,
            grokbuild: true,
            opencode: true,
            openclaw: true,
            // Hermes is shown only once a person turns it on
            hermes: false,
            pi: true,
            mcode: true,
            kimi: true,
            dsh: true,
            agy: true,
            omp: true,
            copilot: true,
            qwen_code: true,
            cursor: true,
        }
    }
}

impl VisibleApps {
    /// Check if the specified app is visible
    pub fn is_visible(&self, app: &AppType) -> bool {
        match app {
            AppType::Claude => self.claude,
            AppType::Codex => self.codex,
            AppType::Gemini => self.gemini,
            AppType::GrokBuild => self.grokbuild,
            AppType::OpenCode => self.opencode,
            AppType::OpenClaw => self.openclaw,
            AppType::Hermes => self.hermes,
            AppType::Pi => self.pi,
            AppType::Mcode => self.mcode,
            AppType::Kimi => self.kimi,
            AppType::Dsh => self.dsh,
            AppType::Agy => self.agy,
            AppType::Omp => self.omp,
            AppType::Copilot => self.copilot,
            AppType::QwenCode => self.qwen_code,
            AppType::Cursor => self.cursor,
        }
    }
}

/// How usage amounts are shown. Costs are kept in US dollars and converted with `exchange_rates` for display; the
/// page checks that a currency is known and a rate is positive.
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageDisplaySettings {
    /// The display currency ("USD", "CNY", "JPY", …); US dollars when unset
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub currency: Option<String>,
    /// How much of each currency one US dollar is, kept per currency so a rate typed once survives a change away
    /// and back
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub exchange_rates: BTreeMap<String, f64>,
    /// What the side bar's Today row shows ("cost", "tokens", "requests", "hitRate"; two at most). Unset shows the
    /// cost; an empty list shows nothing, so an empty list is written to the file too
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sidebar_today_items: Option<Vec<String>>,
    /// Shown and hidden columns of the request log: only the columns a person changed (column id → shown), the
    /// rest follow each column's default
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub request_log_columns: BTreeMap<String, bool>,
    /// The usage trend chart's style ("bar" or "area"); bars when unset
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trend_chart_type: Option<String>,
}

/// What the person is told about their plans' quota, and how much of every window they keep for themselves. The
/// shell reads plans while the window is closed, so these are kept here and not in the page.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct QuotaNotices {
    /// A system notification when a window of a plan runs low. On by default.
    pub low: bool,
    /// What spare time is for: `"ask"` (Spare time lists what fits, and a notification says when a window is about
    /// to reset with quota that will go unused) or `"off"`.
    pub spare: String,
    /// The share of every window the person keeps for themselves, in percent.
    pub keep: u8,
}

impl Default for QuotaNotices {
    fn default() -> Self {
        Self {
            low: true,
            spare: "ask".to_string(),
            keep: 20,
        }
    }
}

impl QuotaNotices {
    fn unset(&self) -> bool {
        *self == Self::default()
    }
}

/// The settings of this computer, kept in `~/.shoal-workbench/settings.json`.
///
/// The file is the old app's: every key this app does not use is kept in `extra` and written back as it was.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    #[serde(default = "default_show_in_tray")]
    pub show_in_tray: bool,
    #[serde(default = "default_minimize_to_tray_on_close")]
    pub minimize_to_tray_on_close: bool,
    #[serde(default)]
    pub use_app_window_controls: bool,
    #[serde(default)]
    pub launch_on_startup: bool,
    /// Start without showing the main window, in the tray only
    #[serde(default)]
    pub silent_startup: bool,
    /// User has confirmed the usage query first-run notice
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage_confirmed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage_dashboard_refresh_interval_ms: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage_display: Option<UsageDisplaySettings>,
    /// Scan the clients' session logs for usage in the background (on by default). Off, they are scanned only when
    /// a person asks for a sync.
    #[serde(default = "default_session_auto_sync_enabled")]
    pub session_auto_sync_enabled: bool,
    /// Check installed CLI tools for new versions at startup (off by default:
    /// many users do not want to chase every release).
    #[serde(default)]
    pub check_tool_updates_on_startup: bool,
    /// A click on the tray icon opens the native menu, not the tray panel (macOS and Windows; Linux has only the
    /// native menu). Off by default.
    #[serde(default)]
    pub native_tray_menu: bool,
    /// A system notification when a client in the workbench's terminal waits for the person and the workbench is
    /// not in front. On by default.
    #[serde(default = "default_true")]
    pub notify_when_waiting: bool,
    /// What a Claude Code session in the workbench's terminal asks leave for can be allowed or denied away from
    /// its terminal: on Now, in the side bar, in the tray and on the notification. On by default.
    #[serde(default = "default_true")]
    pub answer_outside_terminal: bool,
    /// A system notification, and a line on Your agents, when the person wrote to one of this computer's agents on
    /// the web while no session of it runs here. On by default.
    #[serde(default = "default_true")]
    pub notify_pick_up: bool,
    /// Keep the computer from idle sleep while a task taken from the site is at work in the app. On by default.
    #[serde(default = "default_true")]
    pub keep_awake: bool,
    /// Take a login a client signed in to on its own (only Antigravity's, read from the keychain) into the accounts
    /// as soon as it is seen. Off by default: the accounts page asks first. Switching accounts still takes in the
    /// login it replaces, so none is lost.
    #[serde(default)]
    pub auto_import_logins: bool,
    /// Mark a local project's route worktrees as trusted in the client before a session starts there, so it does
    /// not ask (the workbench made those folders). On by default; off, the client asks as it would anywhere.
    #[serde(default = "default_true")]
    pub trust_local_projects: bool,
    /// Run official Codex providers under the shared "custom" model_provider id
    /// so official sessions share one resume-history bucket with third-party
    /// providers. Opt-in: defaults to false.
    #[serde(default)]
    pub unify_codex_session_history: bool,
    /// User has confirmed the first-run welcome notice
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_run_notice_confirmed: Option<bool>,
    /// Highest app version whose "what's new" summary the user has seen on this device
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub whats_new_seen_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    /// Whether a plan's quota is written as what is left or what is used (`"left"` or `"used"`; left when unset).
    /// The cards and the tray follow it; balances and credits do not.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota_display: Option<String>,
    /// How each client's plan is read, by client id: `"client"` (what the client itself reports) or `"credential"`
    /// (its vendor asked with the client's sign-in). A client not listed is read the way it reports itself.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub quota_read_ways: HashMap<String, String>,
    #[serde(default, skip_serializing_if = "QuotaNotices::unset")]
    pub quota_notices: QuotaNotices,

    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub visible_apps: Option<VisibleApps>,
    /// The order of the clients on the page (client ids). The page puts a missing client back in its default
    /// place and ignores one it does not know.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_order: Option<Vec<String>>,

    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claude_config_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codex_config_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gemini_config_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grok_config_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opencode_config_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub openclaw_config_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hermes_config_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pi_config_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub omp_config_dir: Option<String>,

    /// Auto-backup interval in hours (default 24, 0 = disabled)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backup_interval_hours: Option<u32>,
    /// Maximum number of backup files to retain (default 10)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backup_retain_count: Option<u32>,

    /// Every key of the file this app does not use (the old app's router, sync, skills and the rest), as it stands
    /// in the file.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

fn default_show_in_tray() -> bool {
    true
}

fn default_minimize_to_tray_on_close() -> bool {
    true
}

fn default_session_auto_sync_enabled() -> bool {
    true
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            show_in_tray: true,
            minimize_to_tray_on_close: true,
            use_app_window_controls: false,
            launch_on_startup: false,
            silent_startup: false,
            usage_confirmed: None,
            usage_dashboard_refresh_interval_ms: None,
            usage_display: None,
            session_auto_sync_enabled: true,
            check_tool_updates_on_startup: false,
            native_tray_menu: false,
            notify_when_waiting: true,
            answer_outside_terminal: true,
            notify_pick_up: true,
            keep_awake: true,
            auto_import_logins: false,
            trust_local_projects: true,
            unify_codex_session_history: false,
            first_run_notice_confirmed: None,
            whats_new_seen_version: None,
            language: None,
            quota_display: None,
            quota_read_ways: HashMap::new(),
            quota_notices: QuotaNotices::default(),
            visible_apps: None,
            app_order: None,
            claude_config_dir: None,
            codex_config_dir: None,
            gemini_config_dir: None,
            grok_config_dir: None,
            opencode_config_dir: None,
            openclaw_config_dir: None,
            hermes_config_dir: None,
            pi_config_dir: None,
            omp_config_dir: None,
            backup_interval_hours: None,
            backup_retain_count: None,
            extra: serde_json::Map::new(),
        }
    }
}

/// The old app's keys that hold a password or a secret key. This app does not use them; the page is not handed
/// them.
const SECRET_KEYS: [&str; 3] = ["webdavSync", "s3Sync", "webdavBackup"];

impl AppSettings {
    /// A plan's quota is written as what is used (as what is left by default)
    pub fn quota_shows_used(&self) -> bool {
        self.quota_display.as_deref() == Some("used")
    }

    fn settings_path() -> Option<PathBuf> {
        // This crate's own tests never read or write the file in the real home
        #[cfg(test)]
        if std::env::var_os("SHOAL_WORKBENCH_TEST_HOME").is_none() {
            return None;
        }
        Some(
            crate::config::get_home_dir()
                .join(".shoal-workbench")
                .join("settings.json"),
        )
    }

    fn normalize_paths(&mut self) {
        let trimmed = |value: &mut Option<String>| {
            *value = value
                .as_ref()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string());
        };
        trimmed(&mut self.claude_config_dir);
        trimmed(&mut self.codex_config_dir);
        trimmed(&mut self.gemini_config_dir);
        trimmed(&mut self.grok_config_dir);
        trimmed(&mut self.opencode_config_dir);
        trimmed(&mut self.openclaw_config_dir);
        trimmed(&mut self.hermes_config_dir);
        trimmed(&mut self.pi_config_dir);
        trimmed(&mut self.omp_config_dir);

        self.language = self
            .language
            .as_ref()
            .map(|s| s.trim())
            // Only the two languages the page has; another one saved by an older version counts as unset, and the
            // system's language is followed
            .filter(|s| matches!(*s, "en" | "zh"))
            .map(|s| s.to_string());

        self.quota_display = self
            .quota_display
            .as_ref()
            .map(|s| s.trim())
            .filter(|s| matches!(*s, "left" | "used"))
            .map(|s| s.to_string());
    }

    fn load_from_file() -> Self {
        let Some(path) = Self::settings_path() else {
            return Self::default();
        };
        let loaded = load_settings_from_path(&path);
        if loaded.lossy {
            // The file was not read whole: a copy of it as it stands is kept first, so that a later save cannot
            // wipe the person's settings. When the copy cannot be made now (another process holds the file), that
            // is remembered and tried again before the first save.
            match backup_settings_file(&path) {
                Ok(dest) => log::warn!(
                    "The settings file could not be read whole; the original is kept at {}",
                    dest.display()
                ),
                Err(err) => {
                    log::error!(
                        "The settings file could not be read whole and could not be copied either; a save will try again first: {}: {err}",
                        path.display()
                    );
                    SETTINGS_BACKUP_PENDING.store(true, Ordering::SeqCst);
                }
            }
        }
        let mut settings = loaded.settings;
        settings.normalize_paths();
        settings
    }
}

/// Set when settings.json was not read whole and the original has not been copied yet. While it is set, every save
/// copies the original first and is refused when that fails, so defaults never overwrite a person's settings.
static SETTINGS_BACKUP_PENDING: AtomicBool = AtomicBool::new(false);

/// An I/O error while reading is mostly passing (on Windows an antivirus or a sync folder holds the file for a
/// moment), so the read is tried a few times.
const SETTINGS_READ_ATTEMPTS: u32 = 5;
const SETTINGS_READ_RETRY_DELAY: Duration = Duration::from_millis(200);

struct LoadedSettings {
    settings: AppSettings,
    /// The file is there but was not read whole: unreadable, not JSON, or some invalid fields were left out.
    lossy: bool,
}

fn load_settings_from_path(path: &Path) -> LoadedSettings {
    let bytes = match read_settings_bytes(path) {
        Ok(Some(bytes)) => bytes,
        Ok(None) => {
            return LoadedSettings {
                settings: AppSettings::default(),
                lossy: false,
            }
        }
        Err(err) => {
            log::error!(
                "The settings file could not be read; the defaults are used this time. Path: {}, error: {err}",
                path.display()
            );
            return LoadedSettings {
                settings: AppSettings::default(),
                lossy: true,
            };
        }
    };
    let (text, bad_utf8) = match String::from_utf8(bytes) {
        Ok(text) => (text, false),
        Err(err) => (String::from_utf8_lossy(err.as_bytes()).into_owned(), true),
    };
    let (settings, parse_lossy) = parse_settings_lenient(&text);
    LoadedSettings {
        settings,
        lossy: bad_utf8 || parse_lossy,
    }
}

/// `None` when there is no file; another I/O error only after a few tries.
fn read_settings_bytes(path: &Path) -> std::io::Result<Option<Vec<u8>>> {
    let mut attempt = 1;
    loop {
        match fs::read(path) {
            Ok(bytes) => return Ok(Some(bytes)),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(err) if attempt >= SETTINGS_READ_ATTEMPTS => return Err(err),
            Err(err) => {
                log::warn!(
                    "Reading the settings file failed (try {attempt}), trying again: {}: {err}",
                    path.display()
                );
                std::thread::sleep(SETTINGS_READ_RETRY_DELAY);
                attempt += 1;
            }
        }
    }
}

/// Parses the settings. When the whole does not parse, each field that still does is kept and only the invalid
/// ones are left out. The second value says whether anything was left out.
fn parse_settings_lenient(content: &str) -> (AppSettings, bool) {
    // Notepad and its like write a UTF-8 byte order mark, which serde_json does not take; dropping it loses nothing.
    let content = content.strip_prefix('\u{feff}').unwrap_or(content);
    let err = match serde_json::from_str::<AppSettings>(content) {
        Ok(settings) => return (settings, false),
        Err(err) => err,
    };
    // On some Windows computers an old version saved without shortening the file, and the tail of the older
    // content stayed after the new. The whole object at the start is the last save: only it is read, and the
    // settings are not thrown away for the tail.
    let first = serde_json::Deserializer::from_str(content)
        .into_iter::<serde_json::Value>()
        .next();
    let Some(Ok(serde_json::Value::Object(map))) = first else {
        log::warn!(
            "The settings file is not a JSON object; the defaults are used this time: {err}"
        );
        return (AppSettings::default(), true);
    };

    // Every field has a default, so a key that parses on its own is valid.
    let mut kept = serde_json::Map::new();
    let mut dropped = Vec::new();
    for (key, value) in map {
        let single =
            serde_json::Value::Object(serde_json::Map::from_iter([(key.clone(), value.clone())]));
        if serde_json::from_value::<AppSettings>(single).is_ok() {
            kept.insert(key, value);
        } else {
            dropped.push(key);
        }
    }
    log::warn!(
        "The settings file has invalid fields; {dropped:?} left out, the rest read as usual: {err}"
    );
    let settings = serde_json::from_value(serde_json::Value::Object(kept)).unwrap_or_default();
    (settings, true)
}

/// Copies the file as it stands to `settings.json.broken-<time>.bak` beside it.
fn backup_settings_file(path: &Path) -> std::io::Result<PathBuf> {
    let file_name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "settings.json".to_string());
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S");
    let dest = path.with_file_name(format!("{file_name}.broken-{stamp}.bak"));
    // On Unix fs::copy copies the permission bits too, so the copy is mode 600 like the original.
    fs::copy(path, &dest)?;
    Ok(dest)
}

fn save_settings_file(settings: &AppSettings) -> Result<(), AppError> {
    let Some(path) = AppSettings::settings_path() else {
        return Err(AppError::Config("无法获取用户主目录".to_string()));
    };
    write_settings_to_path(&path, settings, &SETTINGS_BACKUP_PENDING)
}

fn write_settings_to_path(
    path: &Path,
    settings: &AppSettings,
    backup_pending: &AtomicBool,
) -> Result<(), AppError> {
    if backup_pending.load(Ordering::SeqCst) {
        match backup_settings_file(path) {
            Ok(dest) => {
                log::warn!(
                    "Before saving the settings, the original that could not be read was kept at {}",
                    dest.display()
                );
                backup_pending.store(false, Ordering::SeqCst);
            }
            // The original is gone: nothing to protect.
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                backup_pending.store(false, Ordering::SeqCst);
            }
            Err(err) => {
                return Err(AppError::Config(format!(
                    "设置文件之前没能读取，备份原文件也失败，为免覆盖已取消保存 (The settings file could not be read earlier and backing it up failed; saving was cancelled to avoid overwriting it): {}: {err}",
                    path.display()
                )));
            }
        }
    }

    let mut normalized = settings.clone();
    normalized.normalize_paths();
    let json = serde_json::to_string_pretty(&normalized)
        .map_err(|e| AppError::JsonSerialize { source: e })?;
    // A temporary file and a rename: when the process is killed half way, the file is still whole.
    crate::config::atomic_write_private(path, json.as_bytes())
}

static SETTINGS_STORE: OnceLock<RwLock<AppSettings>> = OnceLock::new();

fn settings_store() -> &'static RwLock<AppSettings> {
    SETTINGS_STORE.get_or_init(|| RwLock::new(AppSettings::load_from_file()))
}

pub fn resolve_override_path(raw: &str) -> PathBuf {
    let join_home = |home: PathBuf, suffix: &str| {
        suffix
            .split(['/', '\\'])
            .filter(|component| !component.is_empty())
            .fold(home, |path, component| path.join(component))
    };

    if raw == "~" {
        if let Some(home) = dirs::home_dir() {
            return home;
        }
    } else if let Some(stripped) = raw.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return join_home(home, stripped);
        }
    } else if let Some(stripped) = raw.strip_prefix("~\\") {
        if let Some(home) = dirs::home_dir() {
            return join_home(home, stripped);
        }
    }

    PathBuf::from(raw)
}

pub fn get_settings() -> AppSettings {
    settings_store()
        .read()
        .unwrap_or_else(|e| {
            log::warn!("The settings lock was poisoned; using what it holds: {e}");
            e.into_inner()
        })
        .clone()
}

/// The settings as the page gets them: without the old app's passwords and secret keys.
pub fn get_settings_for_frontend() -> AppSettings {
    let mut settings = get_settings();
    settings
        .extra
        .retain(|key, _| !SECRET_KEYS.contains(&key.as_str()));
    settings
}

/// Saves the settings. A key this app does not use stays as the file has it unless `new_settings` carries it.
pub fn update_settings(mut new_settings: AppSettings) -> Result<(), AppError> {
    let mut guard = settings_store().write().unwrap_or_else(|e| {
        log::warn!("The settings lock was poisoned; using what it holds: {e}");
        e.into_inner()
    });
    keep_unknown_keys(&mut new_settings, &guard);
    new_settings.normalize_paths();
    save_settings_file(&new_settings)?;
    *guard = new_settings;
    Ok(())
}

fn keep_unknown_keys(incoming: &mut AppSettings, existing: &AppSettings) {
    for (key, value) in &existing.extra {
        if !incoming.extra.contains_key(key) {
            incoming.extra.insert(key.clone(), value.clone());
        }
    }
}

/// Reads the settings from the file again, after something else wrote it.
pub fn reload_settings() -> Result<(), AppError> {
    let fresh_settings = AppSettings::load_from_file();
    let mut guard = settings_store().write().unwrap_or_else(|e| {
        log::warn!("The settings lock was poisoned; using what it holds: {e}");
        e.into_inner()
    });
    *guard = fresh_settings;
    Ok(())
}

pub fn get_claude_override_dir() -> Option<PathBuf> {
    let settings = settings_store().read().ok()?;
    settings
        .claude_config_dir
        .as_ref()
        .map(|p| resolve_override_path(p))
}

pub fn get_codex_override_dir() -> Option<PathBuf> {
    let settings = settings_store().read().ok()?;
    settings
        .codex_config_dir
        .as_ref()
        .map(|p| resolve_override_path(p))
}

pub fn get_gemini_override_dir() -> Option<PathBuf> {
    let settings = settings_store().read().ok()?;
    settings
        .gemini_config_dir
        .as_ref()
        .map(|p| resolve_override_path(p))
}

pub fn get_grok_override_dir() -> Option<PathBuf> {
    let settings = settings_store().read().ok()?;
    settings
        .grok_config_dir
        .as_ref()
        .map(|p| resolve_override_path(p))
}

pub fn get_opencode_override_dir() -> Option<PathBuf> {
    let settings = settings_store().read().ok()?;
    settings
        .opencode_config_dir
        .as_ref()
        .map(|p| resolve_override_path(p))
}

pub fn get_openclaw_override_dir() -> Option<PathBuf> {
    let settings = settings_store().read().ok()?;
    settings
        .openclaw_config_dir
        .as_ref()
        .map(|p| resolve_override_path(p))
}

pub fn get_hermes_override_dir() -> Option<PathBuf> {
    let settings = settings_store().read().ok()?;
    settings
        .hermes_config_dir
        .as_ref()
        .map(|p| resolve_override_path(p))
}

pub fn get_pi_override_dir() -> Option<PathBuf> {
    let settings = settings_store().read().ok()?;
    settings
        .pi_config_dir
        .as_ref()
        .map(|path| resolve_override_path(path))
}

pub fn get_omp_override_dir() -> Option<PathBuf> {
    let settings = settings_store().read().ok()?;
    settings
        .omp_config_dir
        .as_ref()
        .map(|path| resolve_override_path(path))
}

pub fn unify_codex_session_history() -> bool {
    settings_store()
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .unify_codex_session_history
}

/// Get the effective auto-backup interval in hours (default 24)
pub fn effective_backup_interval_hours() -> u32 {
    settings_store()
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .backup_interval_hours
        .unwrap_or(24)
}

/// Get the effective backup retain count (default 10, minimum 1)
pub fn effective_backup_retain_count() -> usize {
    settings_store()
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .backup_retain_count
        .map(|n| (n as usize).max(1))
        .unwrap_or(10)
}

/// Whether a client waiting in the workbench's terminal is told by a system notification
pub fn notify_when_waiting() -> bool {
    settings_store()
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .notify_when_waiting
}

/// Whether a session's question is held for the person to allow or deny away from its terminal
pub fn answer_outside_terminal() -> bool {
    settings_store()
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .answer_outside_terminal
}

/// Whether words the person left for an agent on the web, while no session of it runs here, are told of
pub fn notify_pick_up() -> bool {
    settings_store()
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .notify_pick_up
}

/// Whether the computer is kept from idle sleep while a task taken from the site is at work
pub fn keep_awake() -> bool {
    settings_store()
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .keep_awake
}

/// Whether a login a client signed in to on its own is taken into the accounts without asking
pub fn auto_import_logins() -> bool {
    settings_store()
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .auto_import_logins
}

pub fn trust_local_projects() -> bool {
    settings_store()
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .trust_local_projects
}

/// Whether the shell words things in Chinese (the tray, notifications): the language chosen in Settings, else the
/// system's as the page reads it.
pub fn in_chinese() -> bool {
    let chosen = settings_store()
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .language
        .clone();
    match chosen {
        Some(language) => language.starts_with("zh"),
        None => sys_locale::get_locale().is_none_or(|locale| chinese_locale(&locale)),
    }
}

/// A system locale the page reads as zh: any Chinese one, or one that says nothing; every other reads en.
fn chinese_locale(locale: &str) -> bool {
    let locale = locale.to_lowercase();
    locale.is_empty() || locale.starts_with("zh")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn locale_maps_every_chinese_variant_to_zh() {
        for locale in [
            "zh",
            "zh-CN",
            "zh-SG",
            "zh-Hans",
            "zh-Hans-CN",
            "zh-TW",
            "zh-HK",
            "zh-Hant-TW",
            "zh-hant-hk",
        ] {
            assert!(chinese_locale(locale), "expected {locale} -> zh");
        }
    }

    #[test]
    fn locale_of_a_language_not_offered_maps_to_en() {
        // the page offers only languages it has every word of: a Japanese or Turkish system reads English
        for locale in ["tr-TR", "tr", "ja-JP", "ja", "en-US", "en"] {
            assert!(!chinese_locale(locale), "expected {locale} -> en");
        }
    }

    #[test]
    fn locale_unknown_falls_back_to_en() {
        // as the page's first language: an unknown language reads English, only an empty locale the default zh
        for locale in ["de-DE", "fr", "ko-KR"] {
            assert!(!chinese_locale(locale), "expected {locale} -> en");
        }
        assert!(chinese_locale(""));
    }

    #[test]
    fn a_waiting_client_notifies_and_a_found_login_is_asked_about_unless_set_otherwise() {
        // settings saved before these two existed
        let old: AppSettings = serde_json::from_value(serde_json::json!({})).expect("old settings");
        assert!(old.notify_when_waiting);
        assert!(!old.auto_import_logins);
        assert!(AppSettings::default().notify_when_waiting);
        assert!(!AppSettings::default().auto_import_logins);

        let set: AppSettings = serde_json::from_value(
            serde_json::json!({ "notifyWhenWaiting": false, "autoImportLogins": true }),
        )
        .expect("set settings");
        assert!(!set.notify_when_waiting);
        assert!(set.auto_import_logins);
    }

    #[test]
    fn a_session_s_question_is_answered_away_from_its_terminal_unless_set_otherwise() {
        let old: AppSettings = serde_json::from_value(serde_json::json!({})).expect("old settings");
        assert!(old.answer_outside_terminal);
        assert!(AppSettings::default().answer_outside_terminal);
        let set: AppSettings =
            serde_json::from_value(serde_json::json!({ "answerOutsideTerminal": false }))
                .expect("set");
        assert!(!set.answer_outside_terminal);
    }

    #[test]
    fn words_left_for_an_agent_on_the_web_are_told_of_unless_set_otherwise() {
        let old: AppSettings = serde_json::from_value(serde_json::json!({})).expect("old settings");
        assert!(old.notify_pick_up && AppSettings::default().notify_pick_up);
        let set: AppSettings =
            serde_json::from_value(serde_json::json!({ "notifyPickUp": false })).expect("set");
        assert!(!set.notify_pick_up);
        assert_eq!(serde_json::to_value(&set).unwrap()["notifyPickUp"], false);
    }

    #[test]
    fn the_computer_is_kept_awake_for_a_task_at_work_unless_set_otherwise() {
        let old: AppSettings = serde_json::from_value(serde_json::json!({})).expect("old settings");
        assert!(old.keep_awake && AppSettings::default().keep_awake);
        let set: AppSettings =
            serde_json::from_value(serde_json::json!({ "keepAwake": false })).expect("set");
        assert!(!set.keep_awake);
        assert_eq!(serde_json::to_value(&set).unwrap()["keepAwake"], false);
    }

    #[test]
    fn local_projects_folders_are_trusted_unless_set_otherwise() {
        let old: AppSettings = serde_json::from_value(serde_json::json!({})).expect("old settings");
        assert!(old.trust_local_projects);
        assert!(AppSettings::default().trust_local_projects);
        let set: AppSettings =
            serde_json::from_value(serde_json::json!({ "trustLocalProjects": false }))
                .expect("set");
        assert!(!set.trust_local_projects);
    }

    #[test]
    fn usage_display_round_trips_and_stays_out_of_old_files() {
        let old: AppSettings = serde_json::from_value(serde_json::json!({})).expect("old settings");
        assert!(old.usage_display.is_none());
        assert!(serde_json::to_value(&old)
            .expect("serialize")
            .get("usageDisplay")
            .is_none());

        let saved: AppSettings = serde_json::from_value(serde_json::json!({
            "usageDisplay": {
                "currency": "CNY",
                "exchangeRates": { "CNY": 6.8 },
                "sidebarTodayItems": ["cost", "requests"],
                "requestLogColumns": { "statusCode": true, "app": false },
                "trendChartType": "area"
            }
        }))
        .expect("usage display");
        let display = saved.usage_display.as_ref().expect("usage display");
        assert_eq!(display.currency.as_deref(), Some("CNY"));
        assert_eq!(display.exchange_rates.get("CNY"), Some(&6.8));
        assert_eq!(
            display.sidebar_today_items.as_deref(),
            Some(&["cost".to_string(), "requests".to_string()][..])
        );
        assert_eq!(display.request_log_columns.get("app"), Some(&false));
        assert_eq!(display.trend_chart_type.as_deref(), Some("area"));
        assert_eq!(
            serde_json::to_value(&saved).expect("serialize")["usageDisplay"],
            serde_json::json!({
                "currency": "CNY",
                "exchangeRates": { "CNY": 6.8 },
                "sidebarTodayItems": ["cost", "requests"],
                "requestLogColumns": { "app": false, "statusCode": true },
                "trendChartType": "area"
            })
        );

        // With nothing ticked the Today row shows nothing: the empty list is written back as it is, not as unset
        let hidden: UsageDisplaySettings =
            serde_json::from_value(serde_json::json!({ "sidebarTodayItems": [] }))
                .expect("hidden today label");
        assert_eq!(
            serde_json::to_value(&hidden).expect("serialize"),
            serde_json::json!({ "sidebarTodayItems": [] })
        );
    }

    #[test]
    fn quota_read_ways_are_saved_as_the_page_sends_them_and_stay_out_of_old_files() {
        let old: AppSettings = serde_json::from_value(serde_json::json!({})).expect("old settings");
        assert!(old.quota_read_ways.is_empty());
        assert!(serde_json::to_value(&old)
            .expect("serialize")
            .get("quotaReadWays")
            .is_none());

        // the page sends the whole settings object back: what it sent is what the file keeps
        let from_page: AppSettings = serde_json::from_value(serde_json::json!({
            "quotaReadWays": { "claude": "credential", "codex": "client" }
        }))
        .expect("read ways");
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("settings.json");
        write_settings_to_path(&path, &from_page, &AtomicBool::new(false)).expect("save");
        let loaded = load_settings_from_path(&path).settings;
        assert_eq!(loaded.quota_read_ways, from_page.quota_read_ways);
        assert_eq!(
            loaded.quota_read_ways.get("claude").map(String::as_str),
            Some("credential")
        );
    }

    #[test]
    fn quota_notices_are_on_with_a_fifth_kept_until_set_and_stay_out_of_old_files() {
        let old: AppSettings = serde_json::from_value(serde_json::json!({})).expect("old settings");
        assert_eq!(old.quota_notices, QuotaNotices::default());
        assert!(old.quota_notices.low);
        assert_eq!(
            (old.quota_notices.spare.as_str(), old.quota_notices.keep),
            ("ask", 20)
        );
        assert!(serde_json::to_value(&old)
            .expect("serialize")
            .get("quotaNotices")
            .is_none());

        // the page sends what changed; the rest keeps its default
        let set: AppSettings = serde_json::from_value(serde_json::json!({
            "quotaNotices": { "spare": "off", "keep": 35 }
        }))
        .expect("set settings");
        assert!(set.quota_notices.low);
        assert_eq!(
            serde_json::to_value(&set).expect("serialize")["quotaNotices"],
            serde_json::json!({ "low": true, "spare": "off", "keep": 35 })
        );
    }

    #[test]
    fn app_order_round_trips_as_camel_case() {
        let settings: AppSettings = serde_json::from_value(serde_json::json!({
            "appOrder": ["codex", "claude", "future-app"]
        }))
        .expect("parse settings");
        assert_eq!(
            settings.app_order.as_deref(),
            Some(
                &[
                    "codex".to_string(),
                    "claude".to_string(),
                    "future-app".to_string()
                ][..]
            )
        );
        let value = serde_json::to_value(&settings).expect("serialize settings");
        assert_eq!(
            value["appOrder"],
            serde_json::json!(["codex", "claude", "future-app"])
        );
        let default = serde_json::to_value(AppSettings::default()).expect("serialize default");
        assert!(default.get("appOrder").is_none());
    }

    #[test]
    fn visible_apps_old_settings_default_claude_desktop_visible() {
        let visible: VisibleApps = serde_json::from_value(serde_json::json!({
            "claude": true,
            "codex": true,
            "gemini": true,
            "opencode": true,
            "openclaw": true,
            "hermes": true
        }))
        .expect("visible apps");

        assert!(visible.claude_desktop);
        // clients the old app did not know are shown until a person hides them
        assert!(
            visible.is_visible(&AppType::Copilot)
                && visible.is_visible(&AppType::QwenCode)
                && visible.is_visible(&AppType::Cursor)
        );
    }

    #[test]
    fn hiding_one_of_the_clients_the_old_app_did_not_know_is_kept() {
        let visible: VisibleApps = serde_json::from_value(
            serde_json::json!({ "copilot": false, "qwen-code": false, "cursor": true }),
        )
        .expect("visible apps");
        assert!(!visible.is_visible(&AppType::Copilot) && !visible.is_visible(&AppType::QwenCode));
        let written = serde_json::to_value(&visible).unwrap();
        assert_eq!(
            (written["copilot"].clone(), written["qwen-code"].clone()),
            (serde_json::json!(false), serde_json::json!(false))
        );
    }

    #[test]
    fn visible_apps_accepts_claude_desktop_aliases() {
        let visible: VisibleApps = serde_json::from_value(serde_json::json!({
            "claude": true,
            "claudeDesktop": false,
            "codex": true,
            "gemini": true,
            "opencode": true,
            "openclaw": true,
            "hermes": true
        }))
        .expect("visible apps");

        assert!(!visible.claude_desktop);
        assert!(visible.is_visible(&AppType::Hermes));
        assert!(visible.is_visible(&AppType::Copilot));
    }

    #[test]
    fn override_paths_expand_windows_style_tilde_separators() {
        let home = dirs::home_dir().expect("home directory");
        assert_eq!(
            resolve_override_path(r"~\pi\agent"),
            home.join("pi").join("agent")
        );
    }

    #[test]
    fn native_tray_menu_defaults_off_and_keeps_a_saved_menu_choice() {
        assert!(!AppSettings::default().native_tray_menu);
        let missing: AppSettings = serde_json::from_str("{}").unwrap();
        assert!(!missing.native_tray_menu);
        let menu: AppSettings = serde_json::from_str(r#"{"nativeTrayMenu":true}"#).unwrap();
        assert!(menu.native_tray_menu);
    }

    #[test]
    fn lenient_parse_keeps_valid_fields_when_one_is_invalid() {
        let content = serde_json::json!({
            "claudeConfigDir": r"\\wsl$\Ubuntu\home\me\.claude",
            "visibleApps": { "hermes": true, "pi": false },
            "backupIntervalHours": -1,
            "language": "zh"
        })
        .to_string();

        let (settings, lossy) = parse_settings_lenient(&content);
        assert!(lossy);
        assert_eq!(
            settings.claude_config_dir.as_deref(),
            Some(r"\\wsl$\Ubuntu\home\me\.claude")
        );
        let visible = settings.visible_apps.expect("visible apps kept");
        assert!(visible.hermes);
        assert!(!visible.pi);
        assert_eq!(settings.language.as_deref(), Some("zh"));
        assert!(settings.backup_interval_hours.is_none());
    }

    #[test]
    fn lenient_parse_keeps_first_object_when_old_tail_is_left_behind() {
        // A shorter save that did not shorten the file: valid JSON followed by the tail of the older content.
        let content = format!(
            "{}\n}}\n  \"tail\": true\n}}",
            serde_json::json!({
                "claudeConfigDir": "/tmp/claude",
                "visibleApps": { "claude-desktop": false, "gemini": false }
            })
        );
        assert!(serde_json::from_str::<AppSettings>(&content).is_err());

        let (settings, lossy) = parse_settings_lenient(&content);
        assert!(
            lossy,
            "trailing data still counts as lossy so the file is backed up"
        );
        assert_eq!(settings.claude_config_dir.as_deref(), Some("/tmp/claude"));
        let visible = settings.visible_apps.expect("visible apps kept");
        assert!(!visible.claude_desktop);
        assert!(!visible.gemini);
        assert!(visible.codex);
    }

    #[test]
    fn lenient_parse_strips_utf8_bom_without_losing_anything() {
        let content = format!(
            "\u{feff}{}",
            serde_json::json!({ "claudeConfigDir": "/tmp/claude" })
        );
        let (settings, lossy) = parse_settings_lenient(&content);
        assert!(!lossy);
        assert_eq!(settings.claude_config_dir.as_deref(), Some("/tmp/claude"));
    }

    #[test]
    fn load_reports_missing_file_as_clean_and_garbage_as_lossy() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("settings.json");
        assert!(!load_settings_from_path(&path).lossy);

        fs::write(&path, "{\"claudeConfigDir\": \"/x\"").expect("write truncated");
        let loaded = load_settings_from_path(&path);
        assert!(loaded.lossy);
        assert!(loaded.settings.claude_config_dir.is_none());
    }

    #[test]
    fn backup_copies_the_original_bytes() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("settings.json");
        fs::write(&path, "not json").expect("write");
        let dest = backup_settings_file(&path).expect("backup");
        assert_ne!(dest, path);
        assert_eq!(fs::read_to_string(&dest).expect("read backup"), "not json");
    }

    #[test]
    fn pending_backup_is_taken_before_overwriting() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("settings.json");
        fs::write(&path, "original").expect("write");
        let pending = AtomicBool::new(true);

        write_settings_to_path(&path, &AppSettings::default(), &pending).expect("save");

        assert!(!pending.load(Ordering::SeqCst));
        let backups: Vec<_> = fs::read_dir(dir.path())
            .expect("read dir")
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".broken-"))
            .collect();
        assert_eq!(backups.len(), 1);
        assert_eq!(
            fs::read_to_string(backups[0].path()).expect("read backup"),
            "original"
        );
        let saved: AppSettings =
            serde_json::from_str(&fs::read_to_string(&path).expect("read saved")).expect("parse");
        assert!(saved.claude_config_dir.is_none());
    }

    #[test]
    fn save_is_refused_when_pending_backup_fails() {
        let dir = tempfile::tempdir().expect("tempdir");
        // The target is a folder: the copy fails (and not as "not found"), so the save must be refused and the
        // place left alone.
        let path = dir.path().join("settings.json");
        fs::create_dir(&path).expect("mkdir");
        let pending = AtomicBool::new(true);

        assert!(write_settings_to_path(&path, &AppSettings::default(), &pending).is_err());
        assert!(pending.load(Ordering::SeqCst));
        assert!(path.is_dir());
    }

    #[test]
    fn save_without_pending_backup_writes_atomically() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("settings.json");
        let settings = AppSettings {
            claude_config_dir: Some("/tmp/claude".to_string()),
            ..AppSettings::default()
        };

        write_settings_to_path(&path, &settings, &AtomicBool::new(false)).expect("save");

        let loaded = load_settings_from_path(&path);
        assert!(!loaded.lossy);
        assert_eq!(
            loaded.settings.claude_config_dir.as_deref(),
            Some("/tmp/claude")
        );
        let entries = fs::read_dir(dir.path()).expect("read dir").count();
        assert_eq!(entries, 1, "no temp or backup files left behind");
    }

    /// What the earlier app writes for a person who used its router, sync and skills.
    fn old_app_file() -> serde_json::Value {
        serde_json::from_str(
            r#"{
            "showInTray": true,
            "minimizeToTrayOnClose": false,
            "useAppWindowControls": false,
            "enableClaudePluginIntegration": true,
            "skipClaudeOnboarding": true,
            "launchOnStartup": true,
            "silentStartup": true,
            "lightweightMode": false,
            "enableLocalProxy": true,
            "enableStackMode": false,
            "proxyConfirmed": true,
            "usageConfirmed": true,
            "sessionAutoSyncEnabled": false,
            "enableFailoverToggle": true,
            "showProfileSwitcher": false,
            "showProviderSearch": true,
            "checkToolUpdatesOnStartup": true,
            "nativeTrayMenu": true,
            "notifyWhenWaiting": false,
            "autoImportLogins": false,
            "preserveCodexOfficialAuthOnSwitch": true,
            "unifyCodexSessionHistory": true,
            "codexStackClassicTools": true,
            "firstRunNoticeConfirmed": true,
            "whatsNewSeenVersion": "4.1.0",
            "language": "zh",
            "quotaDisplay": "used",
            "visibleApps": { "claude": true, "claude-desktop": false, "codex": true, "gemini": false,
                "grokbuild": true, "opencode": true, "openclaw": true, "hermes": false, "pi": true, "omp": false,
                "mcode": true, "kimi": true, "dsh": true, "agy": true },
            "appOrder": ["codex", "claude"],
            "codexConfigDir": "~/work/.codex",
            "currentProviderClaude": "card-1",
            "currentProviderCodex": "card-2",
            "proxyClientHost": "172.20.0.1",
            "skillSyncMethod": "symlink",
            "skillStorageLocation": "unified",
            "webdavSync": { "enabled": true, "autoSync": false, "baseUrl": "https://dav.example.com",
                "username": "me", "password": "kept", "remoteRoot": "shoal-workbench-sync", "profile": "default",
                "status": {} },
            "backupIntervalHours": 12,
            "backupRetainCount": 3,
            "preferredTerminal": "iterm2",
            "localMigrations": { "codexOfficialHistoryUnifyV1": { "completedAt": "2026-11-01T00:00:00Z",
                "targetProviderId": "custom", "migratedJsonlFiles": 4, "migratedStateRows": 2 } }
        }"#,
        )
        .expect("the old app's file")
    }

    #[test]
    fn a_file_the_old_app_wrote_reads_whole_and_writes_back_with_every_key() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("settings.json");
        let old = old_app_file();
        fs::write(&path, serde_json::to_string_pretty(&old).unwrap()).expect("write");

        let loaded = load_settings_from_path(&path);
        assert!(
            !loaded.lossy,
            "nothing in the old app's file is invalid here"
        );
        let settings = loaded.settings;
        assert!(!settings.minimize_to_tray_on_close);
        assert!(settings.launch_on_startup && settings.silent_startup);
        assert!(settings.native_tray_menu && !settings.notify_when_waiting);
        assert!(settings.check_tool_updates_on_startup);
        assert!(settings.quota_shows_used());
        assert_eq!(settings.language.as_deref(), Some("zh"));
        assert_eq!(settings.first_run_notice_confirmed, Some(true));
        assert_eq!(settings.codex_config_dir.as_deref(), Some("~/work/.codex"));
        assert_eq!(settings.backup_retain_count, Some(3));
        assert_eq!(settings.extra["currentProviderClaude"], "card-1");
        assert_eq!(settings.extra["webdavSync"]["password"], "kept");

        write_settings_to_path(&path, &settings, &AtomicBool::new(false)).expect("save");
        let written: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&path).expect("read")).expect("json");
        for (key, value) in old.as_object().unwrap() {
            assert_eq!(written.get(key), Some(value), "{key} changed or was lost");
        }
    }

    #[test]
    fn a_save_from_the_page_keeps_the_keys_the_page_was_not_given() {
        let existing: AppSettings = serde_json::from_value(old_app_file()).expect("old file");
        // the page's copy: no secrets, one setting changed, one key of its own
        let mut incoming = existing.clone();
        incoming
            .extra
            .retain(|key, _| !SECRET_KEYS.contains(&key.as_str()));
        incoming.notify_when_waiting = true;
        incoming
            .extra
            .insert("preferredTerminal".into(), "ghostty".into());

        keep_unknown_keys(&mut incoming, &existing);

        assert!(incoming.notify_when_waiting);
        assert_eq!(incoming.extra["webdavSync"]["password"], "kept");
        assert_eq!(incoming.extra["preferredTerminal"], "ghostty");
        assert_eq!(incoming.extra["currentProviderCodex"], "card-2");
    }

    #[test]
    #[serial_test::serial]
    fn the_old_app_s_settings_are_read_from_the_home_and_saved_without_losing_a_key() {
        let _home = crate::database::tests::TestHomeGuard::new();
        let path = crate::config::get_home_dir()
            .join(".shoal-workbench")
            .join("settings.json");
        let old = old_app_file();
        fs::write(&path, serde_json::to_string_pretty(&old).unwrap()).expect("write");
        reload_settings().expect("reload");

        let settings = get_settings();
        assert!(!notify_when_waiting());
        assert!(settings.quota_shows_used());
        assert_eq!(effective_backup_retain_count(), 3);
        // the folder set for Codex is used, and a client with none set is in the home
        assert_eq!(
            crate::config::get_codex_config_dir(),
            dirs::home_dir().expect("home").join("work").join(".codex")
        );
        assert_eq!(
            crate::config::get_claude_config_dir(),
            crate::config::get_home_dir().join(".claude")
        );

        // the page's copy has no secrets; saved back with one change, the file still has every key
        let mut from_page = get_settings_for_frontend();
        assert!(from_page.extra.get("webdavSync").is_none());
        assert_eq!(from_page.extra["currentProviderClaude"], "card-1");
        from_page.notify_when_waiting = true;
        update_settings(from_page).expect("save");

        assert!(notify_when_waiting());
        let written: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&path).expect("read")).expect("json");
        for (key, value) in old.as_object().unwrap() {
            if key == "notifyWhenWaiting" {
                assert_eq!(written[key], true);
            } else {
                assert_eq!(written.get(key), Some(value), "{key} changed or was lost");
            }
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn the_settings_file_is_private() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("settings.json");
        write_settings_to_path(&path, &AppSettings::default(), &AtomicBool::new(false))
            .expect("save");
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
}
