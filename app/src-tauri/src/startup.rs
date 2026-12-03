//! What the app starts before the other areas' parts, in the old order: where its data lives, the log, the database
//! and the work that keeps it, the way out to the network, links from outside. Last of all (`show_window`), the
//! window. Also the helpers that keep secrets out of the log.

use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use serde::Serialize;
use shoal_base::database::{Database, SCHEMA_VERSION};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

use crate::window_fit;

/// Starts the app's own parts. False when the database is from a newer app: then only the window is shown, where the
/// page says so, and nothing else may start (it would read a database it does not know).
pub fn start(app: &tauri::App) -> Result<bool, Box<dyn std::error::Error>> {
    // A data folder the person moved, before anything looks for its files there (the log, the database)
    shoal_base::config::set_app_config_dir_override(moved_data_folder(app.handle()));
    shoal_base::panic_hook::init_app_config_dir(shoal_base::config::get_app_config_dir());
    start_log(app)?;
    #[cfg(unix)]
    raise_open_file_limit();
    // Read again now that the log is there, so that a broken store file or a folder that is gone is written down
    let _ = moved_data_folder(app.handle());

    let handle = app.handle().clone();
    shoal_usage::usage_events::init(Arc::new(move |event, payload| {
        let _ = handle.emit(event, payload);
    }));

    let db_path = shoal_base::config::get_app_config_dir().join("shoal-workbench.db");
    // Before anything writes to it (creating the tables alters them): a database a newer app wrote is left untouched
    match Database::stored_user_version_exceeds_supported(&db_path) {
        Ok(Some(version)) => {
            log::warn!(
                "the database is from a newer app (version {version}): the page asks for an update"
            );
            set_init_error(InitErrorPayload {
                path: db_path.display().to_string(),
                error: format!(
                    "The database is version {version}; this app reads up to version {SCHEMA_VERSION}. Update \
                     the app and try again."
                ),
                kind: Some(DB_VERSION_TOO_NEW.to_string()),
                db_version: Some(version),
                supported_version: Some(SCHEMA_VERSION),
            });
            // the window starts hidden, and this screen is all there is
            crate::lifecycle::show_main_window(app.handle());
            return Ok(false);
        }
        Ok(None) => {}
        Err(e) => log::warn!("could not read the database's version, starting as usual: {e}"),
    }

    let db = loop {
        match Database::init() {
            Ok(db) => break Arc::new(db),
            Err(e) => {
                log::error!("Failed to init database: {e}");
                if !show_database_init_error_dialog(app.handle(), &db_path, &e.to_string()) {
                    log::info!("the person chose to quit");
                    std::process::exit(1);
                }
                log::info!("the person chose to try the database again");
            }
        }
    };
    // The level the person chose, now that the database is open; one that does not read is Info
    match saved_log_level(&db) {
        Ok(level) => {
            log::set_max_level(level);
            log::info!("log level: {level}");
        }
        Err(e) => {
            log::set_max_level(log::LevelFilter::Info);
            log::warn!("could not read the log level, Info is used: {e}");
        }
    }
    if let Err(e) = shoal_usage::after_init(&db) {
        log::warn!("the usage tables' start-up work failed: {e}");
    }
    app.manage(db.clone());
    shoal_base::http_client::init_from_database(&db);

    tauri::async_runtime::spawn(async move {
        upkeep(&db);
        tauri::async_runtime::spawn(daily_upkeep(db.clone()));
        // usage from the clients' session logs: now (with the costs missing from earlier rows), then every 10 minutes
        shoal_usage::run_session_sync_loop(db).await;
    });

    crate::deeplink::setup(app);
    Ok(true)
}

/// Last in start-up: the window, at the size it should have (`window_fit`), shown unless the app starts silently
/// (in the tray only). A start that came with a link shows it all the same, for the link's sake.
pub fn show_window(app: &tauri::App) {
    let settings = shoal_base::settings::get_settings();
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    window_fit::heal_restored_size(&window);
    // the decorations are set before the window first shows, so the title bar does not change under the person
    #[cfg(target_os = "linux")]
    let _ = window.set_decorations(!settings.use_app_window_controls);
    #[cfg(target_os = "windows")]
    {
        // the page's own window buttons, with the system's shadow and resizing edges
        let _ = window.set_decorations(false);
        let _ = window.set_shadow(true);
    }
    if settings.silent_startup && !crate::deeplink::started_by_link() {
        let _ = window.hide();
        #[cfg(target_os = "windows")]
        let _ = window.set_skip_taskbar(true);
        #[cfg(target_os = "macos")]
        crate::lifecycle::apply_tray_policy(app.handle(), false);
        log::info!("silent start: the main window stays hidden");
    } else {
        let _ = window.show();
        log::info!("the main window is shown");
    }
}

/// The database's backup when one is due, and the request log's upkeep: at start and then once a day.
fn upkeep(db: &Database) {
    if let Err(e) = db.periodic_backup_if_needed() {
        log::warn!("Periodic backup failed: {e}");
    }
    if let Err(e) = shoal_usage::periodic_maintenance(db) {
        log::warn!("Periodic maintenance failed: {e}");
    }
}

async fn daily_upkeep(db: Arc<Database>) {
    let mut interval = tokio::time::interval(Duration::from_secs(24 * 60 * 60));
    // the first tick is at once, and the start has just done the work
    interval.tick().await;
    loop {
        interval.tick().await;
        upkeep(&db);
    }
}

/// The log: to the terminal and to `<data folder>/logs/shoal-workbench.log`, kept across starts and turned over by
/// size (20 MiB, four old files, so at most about 100 MiB). Info until the database says otherwise.
fn start_log(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    use tauri_plugin_log::{RotationStrategy, Target, TargetKind, TimezoneStrategy};

    let log_dir = shoal_base::panic_hook::get_log_dir();
    if let Err(e) = std::fs::create_dir_all(&log_dir) {
        eprintln!("could not make the log folder {}: {e}", log_dir.display());
    }
    app.handle().plugin(
        tauri_plugin_log::Builder::default()
            // Trace underneath, so the level can be raised once the person's choice is read; the global level is
            // set to Info right below
            .level(log::LevelFilter::Trace)
            // what the page logs goes to the logger directly, past the `log` macros' global level: it is checked
            // here as well, so the level holds for the page too
            .filter(|metadata| runtime_log_level_allows(metadata.level(), log::max_level()))
            .targets([
                Target::new(TargetKind::Stdout),
                Target::new(TargetKind::Folder {
                    path: log_dir,
                    file_name: Some("shoal-workbench".into()),
                }),
            ])
            .rotation_strategy(RotationStrategy::KeepSome(4))
            .max_file_size(20 * 1024 * 1024)
            .timezone_strategy(TimezoneStrategy::UseLocal)
            .build(),
    )?;
    log::set_max_level(log::LevelFilter::Info);
    log::info!(
        "=== Shoal Workbench v{} started ===",
        env!("CARGO_PKG_VERSION")
    );
    Ok(())
}

fn runtime_log_level_allows(level: log::Level, max_level: log::LevelFilter) -> bool {
    max_level.to_level().is_some_and(|maximum| level <= maximum)
}

/// The log level saved in the database (`log_config`: `{"enabled": bool, "level": "error" … "trace"}`): Info when
/// none is saved or the level is not one of those, off when the log was turned off.
fn saved_log_level(db: &Database) -> Result<log::LevelFilter, String> {
    #[derive(serde::Deserialize)]
    struct LogConfig {
        #[serde(default = "on")]
        enabled: bool,
        #[serde(default)]
        level: String,
    }
    fn on() -> bool {
        true
    }
    let Some(json) = db.get_setting("log_config").map_err(|e| e.to_string())? else {
        return Ok(log::LevelFilter::Info);
    };
    let config: LogConfig = serde_json::from_str(&json).map_err(|e| e.to_string())?;
    Ok(if config.enabled {
        config.level.parse().unwrap_or(log::LevelFilter::Info)
    } else {
        log::LevelFilter::Off
    })
}

/// The data folder the person moved `~/.shoal-workbench` to. The old app kept it in its store file `app_paths.json`
/// in the app's system data folder, which is read here as it stands.
fn moved_data_folder(app: &AppHandle) -> Option<PathBuf> {
    // a home of the app's own has its data there, wherever the person moved theirs
    if crate::own_home::active() {
        return None;
    }
    read_moved_data_folder(&app.path().app_data_dir().ok()?.join("app_paths.json"))
}

fn read_moved_data_folder(file: &Path) -> Option<PathBuf> {
    let text = match std::fs::read_to_string(file) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return None,
        Err(e) => {
            log::warn!("could not read {}: {e}", file.display());
            return None;
        }
    };
    let store: serde_json::Value = match serde_json::from_str(&text) {
        Ok(store) => store,
        Err(e) => {
            log::warn!(
                "{} is not JSON, the default data folder is used: {e}",
                file.display()
            );
            return None;
        }
    };
    match store.get("app_config_dir_override") {
        None => None,
        Some(serde_json::Value::String(raw)) if raw.trim().is_empty() => None,
        Some(serde_json::Value::String(raw)) => {
            let path = shoal_base::settings::resolve_override_path(raw.trim());
            if path.exists() {
                log::info!("the data folder is {}", path.display());
                Some(path)
            } else {
                log::warn!(
                    "the data folder {} names is not there: {}; the default one is used",
                    file.display(),
                    path.display()
                );
                None
            }
        }
        Some(_) => {
            log::warn!(
                "the data folder in {} is not a string; the default one is used",
                file.display()
            );
            None
        }
    }
}

/// What this process may keep open at once (soft limit). macOS's `setrlimit` takes no more than `OPEN_MAX` (10240).
#[cfg(unix)]
const OPEN_FILE_SOFT_LIMIT_TARGET: libc::rlim_t = 10240;

/// An app started from the Finder or as a login item inherits launchd's soft limit of 256 open files, which
/// terminals, the session host's connections, the database and the log can run out of (EMFILE). The soft limit is
/// raised to the hard one, at most `OPEN_FILE_SOFT_LIMIT_TARGET`; left alone when that is lower or already reached.
#[cfg(unix)]
fn raise_open_file_limit() {
    let mut limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: a valid rlimit pointer; the call only reads and writes that struct.
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } != 0 {
        log::warn!(
            "could not read the open-file limit: {}",
            std::io::Error::last_os_error()
        );
        return;
    }
    let target = OPEN_FILE_SOFT_LIMIT_TARGET.min(limit.rlim_max);
    if limit.rlim_cur >= target {
        return;
    }
    let previous = limit.rlim_cur;
    limit.rlim_cur = target;
    // SAFETY: as above; the soft limit stays within the hard one, which needs no privilege.
    if unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &limit) } != 0 {
        log::warn!(
            "could not raise the open-file limit (now {previous}): {}",
            std::io::Error::last_os_error()
        );
    } else {
        log::info!("open-file limit {previous} → {target}");
    }
}

/// `InitErrorPayload::kind` when the database is from a newer app.
const DB_VERSION_TOO_NEW: &str = "db_version_too_new";

/// Why the app could not start as usual, for the page to show (`get_init_error`).
#[derive(Debug, Clone, Serialize)]
pub struct InitErrorPayload {
    pub path: String,
    pub error: String,
    /// `db_version_too_new`: the database is from a newer app, and the page shows its own screen for it instead of
    /// quitting
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// The database's `user_version` (when it is too new)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub db_version: Option<i32>,
    /// The `SCHEMA_VERSION` this app reads (when the database is too new). Still lower after an update, the
    /// database was made by another program.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub supported_version: Option<i32>,
}

static INIT_ERROR: RwLock<Option<InitErrorPayload>> = RwLock::new(None);

fn set_init_error(payload: InitErrorPayload) {
    if let Ok(mut error) = INIT_ERROR.write() {
        *error = Some(payload);
    }
}

pub fn get_init_error() -> Option<InitErrorPayload> {
    INIT_ERROR.read().ok()?.clone()
}

/// Whether the database is from a newer app, and only the window that says so runs.
pub fn from_a_newer_app() -> bool {
    get_init_error().is_some_and(|error| error.kind.as_deref() == Some(DB_VERSION_TOO_NEW))
}

/// Whether the shell's own dialogs speak Chinese: the one rule the tray, the notifications and the page share.
fn is_chinese_locale() -> bool {
    shoal_base::settings::in_chinese()
}

/// The database could not be opened or brought up to date: says so, and why. True to try again, false to quit.
fn show_database_init_error_dialog(app: &AppHandle, db_path: &Path, error: &str) -> bool {
    let zh = is_chinese_locale();
    let title = if zh {
        "数据库初始化失败"
    } else {
        "Database Initialization Failed"
    };
    let message = if zh {
        format!(
            "初始化数据库或迁移数据库结构时发生错误：\n\n{error}\n\n\
            数据库文件路径：\n{db}\n\n\
            您的数据尚未丢失，应用不会自动删除数据库文件。\n\
            常见原因包括：数据库版本过新、文件损坏、权限不足、磁盘空间不足等。\n\n\
            建议：\n\
            1) 先备份整个配置目录（包含 shoal-workbench.db）\n\
            2) 如果提示“数据库版本过新”，请升级到更新版本\n\
            3) 如果刚升级出现异常，可回退旧版本导出/备份后再升级\n\n\
            点击「重试」重新尝试初始化\n\
            点击「退出」关闭程序",
            db = db_path.display()
        )
    } else {
        format!(
            "An error occurred while initializing or migrating the database:\n\n{error}\n\n\
            Database file path:\n{db}\n\n\
            Your data is NOT lost - the app will not delete the database automatically.\n\
            Common causes include: newer database version, corrupted file, permission issues, or low disk space.\n\n\
            Suggestions:\n\
            1) Back up the entire config directory (including shoal-workbench.db)\n\
            2) If you see “database version is newer”, please upgrade Shoal Workbench\n\
            3) If this happened right after upgrading, consider rolling back to export/backup then upgrade again\n\n\
            Click 'Retry' to attempt initialization again\n\
            Click 'Exit' to close the program",
            db = db_path.display()
        )
    };
    let (retry, exit) = if zh {
        ("重试", "退出")
    } else {
        ("Retry", "Exit")
    };
    // waits for the answer: the first button (Retry) is true, the second (Exit) false
    app.dialog()
        .message(message)
        .title(title)
        .kind(MessageDialogKind::Error)
        .buttons(MessageDialogButtons::OkCancelCustom(
            retry.to_string(),
            exit.to_string(),
        ))
        .blocking_show()
}

/// A URL as the log shows it, without its secrets (see `redact_url_for_log_with_secrets`). It is worked out only
/// when the line is written.
pub struct RedactedUrl<'a> {
    url: &'a str,
    known_secrets: &'a [String],
}

impl fmt::Display for RedactedUrl<'_> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&redact_url_for_log_with_secrets(
            self.url,
            self.known_secrets,
        ))
    }
}

/// A URL for the log, without its credentials, query or fragment.
pub fn url_for_log(url: &str) -> RedactedUrl<'_> {
    RedactedUrl {
        url,
        known_secrets: &[],
    }
}

/// The same for a caller that holds the very secrets: each is hidden wherever it stands, before the rest.
pub fn url_for_log_with_secrets<'a>(url: &'a str, known_secrets: &'a [String]) -> RedactedUrl<'a> {
    RedactedUrl { url, known_secrets }
}

/// The shortest known secret hidden inside other text: a shorter one ("api") would hide ordinary words, so only one
/// long enough not to be one is replaced.
const MIN_KNOWN_SECRET_LEN: usize = 8;

/// The one way secrets are hidden: each value we hold that stands in the text becomes `[REDACTED]`. Nothing is
/// guessed from what looks like a key, so only what is known goes, and ordinary paths stay.
pub fn redact_known_secrets(text: &str, known_secrets: &[String]) -> String {
    redact_known_secrets_with_min_length(text, known_secrets, MIN_KNOWN_SECRET_LEN)
}

/// Exact-value redaction for error text the person sees. Unlike the log's, a short known credential is hidden too:
/// the text reaches the window, not only a diagnostic file.
pub fn redact_known_secrets_strict(text: &str, known_secrets: &[String]) -> String {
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

/// A bare authority without a scheme (`user:pass@host/path`) loses its user part: an `@` before the first `/` only.
fn strip_bare_userinfo(input: &str) -> &str {
    let authority_end = input.find('/').unwrap_or(input.len());
    match input[..authority_end].rfind('@') {
        Some(at) => &input[at + 1..],
        None => input,
    }
}

pub fn redact_url_for_log(url_str: &str) -> String {
    redact_url_for_log_with_secrets(url_str, &[])
}

/// A URL for the log: the user part (`user:pass@`) and the whole query and fragment go; scheme, host, port and path
/// stay, to tell what was asked for (a base URL with a wrong path answering 404). Last, the known secrets are hidden.
pub fn redact_url_for_log_with_secrets(url_str: &str, known_secrets: &[String]) -> String {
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
            // not a URL that parses (a relative path, a bare user part that is invalid): the query and fragment go,
            // the user part as well as it can be found, the rest stays
            let without_tail = url_str.split(['?', '#']).next().unwrap_or(url_str);
            strip_bare_userinfo(without_tail).to_string()
        }
    };

    redact_known_secrets(&sanitized, known_secrets)
}

/// Only `scheme://host:port`: path, query and user part go. For a caller that holds no secret to hide in the path,
/// where a credential may stand whole (in a base URL), so only the origin can be logged safely.
pub fn redact_url_origin_for_log(url_str: &str) -> String {
    let scheme_relative = url_str.starts_with("//");
    let parsed = if scheme_relative {
        url::Url::parse(&format!("https:{url_str}"))
    } else {
        url::Url::parse(url_str)
    };

    match parsed {
        Ok(url) if url.has_host() => {
            let authority = &url[url::Position::BeforeHost..url::Position::AfterPort];
            if scheme_relative {
                format!("//{authority}")
            } else {
                format!("{}://{authority}", url.scheme())
            }
        }
        _ => "[invalid target]".to_string(),
    }
}

/// An error for the log, without the source lines a TOML parser quotes (`1 | key = "..."` and the `|` and `^` lines
/// around it): that line is the person's own file, and the one in error may be the key's. Line, column and reason
/// stay.
pub fn error_for_log(error: &str) -> String {
    error
        .lines()
        .filter(|line| {
            !line
                .trim_start()
                .trim_start_matches(|c: char| c.is_ascii_digit())
                .trim_start()
                .starts_with('|')
        })
        .collect::<Vec<_>>()
        .join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn raise_open_file_limit_lifts_soft_limit_to_target_or_hard_limit() {
        fn current() -> libc::rlimit {
            let mut limit = libc::rlimit {
                rlim_cur: 0,
                rlim_max: 0,
            };
            assert_eq!(
                unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) },
                0
            );
            limit
        }

        let before = current();
        raise_open_file_limit();
        let after = current();
        let expected = OPEN_FILE_SOFT_LIMIT_TARGET.min(after.rlim_max);
        assert!(after.rlim_cur >= expected);
        assert!(after.rlim_cur >= before.rlim_cur);
        assert_eq!(after.rlim_max, before.rlim_max);
    }

    #[test]
    fn log_error_drops_toml_source_lines_but_keeps_position() {
        let secret = "sk-review-only-secret";
        let toml_edit_error = format!("experimental_bearer_token = \"{secret}\" !\n")
            .parse::<toml_edit::DocumentMut>()
            .unwrap_err()
            .to_string();
        let toml_error = toml::from_str::<toml::Table>(&format!("token = \"{secret}\" !\n"))
            .unwrap_err()
            .to_string();
        for error in [toml_edit_error, toml_error] {
            assert!(error.contains(secret), "the parser quotes the source line");
            let logged = error_for_log(&format!("could not read: {error} (cannot parse: {error})"));
            assert!(!logged.contains(secret), "{logged}");
            assert!(logged.contains("line 1"), "{logged}");
        }
        // an ordinary error stays as it is
        assert_eq!(
            error_for_log("there is no source a"),
            "there is no source a"
        );
    }

    #[test]
    fn log_url_redaction_strips_credentials_and_query_keeps_path() {
        // the user part and the whole query go; the path stays, to tell a base URL with a wrong path
        assert_eq!(
            redact_url_for_log(
                "https://user:secret@example.com:8443/v1/models?key=top-secret&alt=sse"
            ),
            "https://example.com:8443/v1/models"
        );
        // scheme-relative stays so, without its user part
        assert_eq!(
            redact_url_for_log("//user:sk-secret@gw.example.com/v1"),
            "//gw.example.com/v1"
        );
        // a bare user part without a scheme
        assert_eq!(
            redact_url_for_log("user:sk-secret@gw.example.com/v1"),
            "gw.example.com/v1"
        );
        // not an absolute URL: the query goes, the rest stays
        assert_eq!(redact_url_for_log("not-a-url?token=secret"), "not-a-url");
        // nothing is guessed from a path's look: an ordinary path stays whole
        assert_eq!(
            redact_url_for_log("https://host.example/v1/models/gemini-2.5-pro"),
            "https://host.example/v1/models/gemini-2.5-pro"
        );
    }

    #[test]
    fn log_url_redaction_replaces_known_secret_values() {
        // a known secret is hidden wherever it stands, in the path as well
        let secrets = vec!["k-9f3a7c2b1e".to_string()];
        assert_eq!(
            redact_url_for_log_with_secrets("https://gw.example.com/k-9f3a7c2b1e/v1", &secrets),
            "https://gw.example.com/[REDACTED]/v1"
        );
        // a known value shorter than 8 is not hidden inside other text, or /v1/ and its like would go too
        let short_secrets = vec!["api".to_string()];
        assert_eq!(
            redact_url_for_log_with_secrets("https://api.example.com/v1", &short_secrets),
            "https://api.example.com/v1"
        );
        assert_eq!(
            url_for_log_with_secrets("https://gw.example.com/k-9f3a7c2b1e/v1?x=1", &secrets)
                .to_string(),
            "https://gw.example.com/[REDACTED]/v1"
        );
        assert_eq!(
            redact_known_secrets_strict("key api failed", &short_secrets),
            "key [REDACTED] failed"
        );
    }

    #[test]
    fn log_url_origin_drops_path_for_credential_in_path() {
        // with no known secret to hide, a credential may stand whole in the path: only the origin is logged
        assert_eq!(
            redact_url_origin_for_log("https://gw.example.com/k-9f3a7c2b1e/v1"),
            "https://gw.example.com"
        );
        assert_eq!(
            redact_url_origin_for_log("https://user:pass@gw.example.com:8443/secret/v1"),
            "https://gw.example.com:8443"
        );
        assert_eq!(
            redact_url_origin_for_log("//gw.example.com/secret/v1"),
            "//gw.example.com"
        );
    }

    #[test]
    fn runtime_log_filter_honors_dynamic_max_level() {
        assert!(!runtime_log_level_allows(
            log::Level::Error,
            log::LevelFilter::Off
        ));
        assert!(runtime_log_level_allows(
            log::Level::Error,
            log::LevelFilter::Info
        ));
        assert!(runtime_log_level_allows(
            log::Level::Info,
            log::LevelFilter::Info
        ));
        assert!(!runtime_log_level_allows(
            log::Level::Debug,
            log::LevelFilter::Info
        ));
    }

    #[test]
    fn the_saved_log_level_is_the_old_app_s_choice() {
        let db = Database::memory().expect("database");
        assert_eq!(
            saved_log_level(&db),
            Ok(log::LevelFilter::Info),
            "none saved"
        );
        for (saved, level) in [
            (
                r#"{"enabled":true,"level":"debug"}"#,
                log::LevelFilter::Debug,
            ),
            (r#"{"enabled":true,"level":"WARN"}"#, log::LevelFilter::Warn),
            (
                r#"{"enabled":false,"level":"debug"}"#,
                log::LevelFilter::Off,
            ),
            (r#"{"enabled":true,"level":"loud"}"#, log::LevelFilter::Info),
            (r#"{}"#, log::LevelFilter::Info),
        ] {
            db.set_setting("log_config", saved).unwrap();
            assert_eq!(saved_log_level(&db), Ok(level), "{saved}");
        }
        db.set_setting("log_config", "not json").unwrap();
        assert!(saved_log_level(&db).is_err());
    }

    #[test]
    fn a_moved_data_folder_is_read_from_the_old_store_file() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("app_paths.json");
        assert_eq!(read_moved_data_folder(&file), None, "no file");

        let moved = dir.path().join("moved");
        std::fs::create_dir(&moved).unwrap();
        let write = |value: serde_json::Value| {
            std::fs::write(
                &file,
                serde_json::json!({ "app_config_dir_override": value }).to_string(),
            )
            .unwrap()
        };
        write(format!("  {}  ", moved.display()).into());
        assert_eq!(read_moved_data_folder(&file), Some(moved.clone()));
        write(dir.path().join("gone").display().to_string().into());
        assert_eq!(
            read_moved_data_folder(&file),
            None,
            "a folder that is not there"
        );
        write("  ".into());
        assert_eq!(read_moved_data_folder(&file), None);
        write(7.into());
        assert_eq!(read_moved_data_folder(&file), None);
        std::fs::write(&file, "{").unwrap();
        assert_eq!(read_moved_data_folder(&file), None);
    }

    #[test]
    fn init_error_roundtrip() {
        let payload = InitErrorPayload {
            path: "/tmp/config.json".into(),
            error: "broken json".into(),
            kind: None,
            db_version: None,
            supported_version: None,
        };
        set_init_error(payload.clone());
        let got = get_init_error().expect("should get payload back");
        assert_eq!(got.path, payload.path);
        assert_eq!(got.error, payload.error);
        assert!(!from_a_newer_app());
    }
}
