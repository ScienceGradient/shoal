//! Settings, and the shell's small services the page asks for: the settings file, launch at login, why the app could
//! not start, a client's config folder, links and folders opened the system's way, a folder picked, the clipboard,
//! the window's theme, and the outbound proxy.

use std::str::FromStr;
use std::sync::Arc;

use shoal_base::app_config::AppType;
use shoal_base::config;
use shoal_base::database::Database;
use shoal_base::http_client::{self, DetectedProxy, ProxyTestResult};
use shoal_base::settings::{self, AppSettings};
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

use crate::startup::InitErrorPayload;

/// The settings, without the old app's passwords and secret keys. On Windows launch at login is as Windows has it:
/// Task Manager's Startup apps, the Settings app or an uninstall can turn it off without the app, and the switch says
/// what will happen at the next login.
#[tauri::command]
pub async fn get_settings() -> Result<AppSettings, String> {
    let settings = settings::get_settings_for_frontend();
    #[cfg(target_os = "windows")]
    let settings = AppSettings {
        launch_on_startup: crate::auto_launch::enabled().unwrap_or(settings.launch_on_startup),
        ..settings
    };
    Ok(settings)
}

/// Saves the settings the page sends. What it was not given (the old app's secrets and keys this app does not
/// use) stays as the file has it.
#[tauri::command]
pub async fn save_settings(app: AppHandle, settings: AppSettings) -> Result<bool, String> {
    let tray_style_changed = settings.native_tray_menu != settings::get_settings().native_tray_menu;
    settings::update_settings(settings).map_err(|e| e.to_string())?;
    // the tray's click opens the native menu or the panel from now on, without a restart
    if tray_style_changed {
        crate::tray::apply_tray_style(&app);
    }
    Ok(true)
}

#[tauri::command]
pub async fn set_auto_launch(enabled: bool) -> Result<bool, String> {
    if enabled {
        crate::auto_launch::enable_auto_launch()?;
    } else {
        crate::auto_launch::disable_auto_launch()?;
    }
    Ok(true)
}

/// Why the app could not start as usual, if it could not. The page asks as it starts: an event sent before it
/// listened would be lost.
#[tauri::command]
pub async fn get_init_error() -> Result<Option<InitErrorPayload>, String> {
    Ok(crate::startup::get_init_error())
}

/// A client's config folder, as it is set in Settings or found where the client keeps it.
#[tauri::command]
pub async fn get_config_dir(app: String) -> Result<String, String> {
    let dir = match AppType::from_str(&app).map_err(|e| e.to_string())? {
        AppType::Claude => config::get_claude_config_dir(),
        AppType::Codex => config::get_codex_config_dir(),
        AppType::Gemini => config::get_gemini_dir(),
        AppType::GrokBuild => config::get_grok_config_dir(),
        AppType::OpenCode => config::get_opencode_dir(),
        AppType::OpenClaw => config::get_openclaw_dir(),
        AppType::Hermes => config::get_hermes_dir(),
        AppType::Pi => shoal_sessions::pi_config::get_pi_agent_dir().map_err(|e| e.to_string())?,
        AppType::Omp => {
            shoal_sessions::omp_config::get_omp_agent_dir().map_err(|e| e.to_string())?
        }
        AppType::Dsh => shoal_sessions::dsh_config::data_dir(),
        AppType::Kimi => shoal_sessions::kimi_config::data_dir(),
        AppType::Mcode => shoal_sessions::mcode_config::data_dir(),
        AppType::Agy => shoal_sessions::agy_config::agy_dir(),
        other @ (AppType::Copilot | AppType::QwenCode | AppType::Cursor) => {
            return Err(format!(
                "{} has no config folder here",
                other.display_name()
            ))
        }
    };
    Ok(dir.to_string_lossy().to_string())
}

/// Opens the app's data folder (`~/.shoal-workbench`, or where it was moved), made first if it is not there.
#[tauri::command]
pub async fn open_app_config_folder(handle: AppHandle) -> Result<bool, String> {
    let config_dir = config::get_app_config_dir();
    if !config_dir.exists() {
        std::fs::create_dir_all(&config_dir)
            .map_err(|e| format!("could not make the folder: {e}"))?;
    }
    handle
        .opener()
        .open_path(config_dir.to_string_lossy().to_string(), None::<String>)
        .map_err(|e| format!("could not open the folder: {e}"))?;
    Ok(true)
}

/// The links the system may open for the page: `http:`, `https:` and `mailto:` only. A bare domain
/// (`example.com/docs`) gets `https://`; `javascript:`, `file:`, `data:` and every other scheme are refused (the
/// page refuses them too: this is the second check).
fn validate_external_url(raw: &str) -> Result<String, String> {
    let raw = raw.trim();
    let parsed = match url::Url::parse(raw) {
        Ok(parsed) => parsed,
        Err(url::ParseError::RelativeUrlWithoutBase) => {
            url::Url::parse(&format!("https://{raw}")).map_err(|_| "not a link".to_string())?
        }
        Err(_) => return Err("not a link".to_string()),
    };
    match parsed.scheme() {
        "http" | "https" if parsed.host_str().is_some_and(|h| !h.is_empty()) => Ok(parsed.into()),
        "mailto" => Ok(parsed.into()),
        "http" | "https" => Err("not a link".to_string()),
        _ => Err("only http, https and mailto links can be opened".to_string()),
    }
}

#[tauri::command]
pub async fn open_external(app: AppHandle, url: String) -> Result<bool, String> {
    let url = validate_external_url(&url)?;
    app.opener()
        .open_url(&url, None::<String>)
        .map_err(|e| format!("could not open the link: {e}"))?;
    Ok(true)
}

/// A folder the person picks, starting at `defaultPath` when the page gives one; `None` when they cancel.
#[tauri::command]
pub async fn pick_directory(
    app: AppHandle,
    default_path: Option<String>,
) -> Result<Option<String>, String> {
    let initial = default_path
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty());
    let picked = tauri::async_runtime::spawn_blocking(move || {
        let mut dialog = app.dialog().file();
        if let Some(path) = initial {
            dialog = dialog.set_directory(path);
        }
        dialog.blocking_pick_folder()
    })
    .await
    .map_err(|e| format!("could not show the folder picker: {e}"))?;
    match picked {
        Some(path) => {
            let path = path
                .simplified()
                .into_path()
                .map_err(|e| format!("could not read the folder picked: {e}"))?;
            Ok(Some(path.to_string_lossy().to_string()))
        }
        None => Ok(None),
    }
}

#[tauri::command]
pub async fn copy_text_to_clipboard(text: String) -> Result<bool, String> {
    // off the async runtime: the clipboard can block, and some systems want it on a thread of its own
    tokio::task::spawn_blocking(move || {
        arboard::Clipboard::new()
            .map_err(|e| format!("could not reach the clipboard: {e}"))?
            .set_text(text)
            .map_err(|e| format!("could not write to the clipboard: {e}"))?;
        Ok(true)
    })
    .await
    .map_err(|e| format!("the clipboard task failed: {e}"))?
}

/// The window's own theme (its title bar on macOS and Windows): `dark`, `light`, or anything else for the system's.
#[tauri::command]
pub async fn set_window_theme(window: tauri::Window, theme: String) -> Result<(), String> {
    let theme = match theme.as_str() {
        "dark" => Some(tauri::Theme::Dark),
        "light" => Some(tauri::Theme::Light),
        _ => None,
    };
    window.set_theme(theme).map_err(|e| e.to_string())
}

/// The outbound proxy the person set, `None` for none (the system's own is followed then).
#[tauri::command]
pub fn get_global_proxy_url(db: State<'_, Arc<Database>>) -> Result<Option<String>, String> {
    let url = db.get_global_proxy_url().map_err(|e| e.to_string())?;
    log::debug!(
        "[GlobalProxy] [GP-010] Read from database: {}",
        url.as_deref()
            .map(http_client::mask_url)
            .unwrap_or_else(|| "None".to_string())
    );
    Ok(url)
}

/// Sets the outbound proxy; an empty `url` clears it. It is checked first, then saved, then put into use: a save that
/// fails leaves the running app as it was.
#[tauri::command]
pub fn set_global_proxy_url(db: State<'_, Arc<Database>>, url: String) -> Result<(), String> {
    let url = Some(url.as_str()).filter(|u| !u.trim().is_empty());
    http_client::validate_proxy(url)?;
    db.set_global_proxy_url(url).map_err(|e| e.to_string())?;
    http_client::apply_proxy(url)?;
    log::info!(
        "[GlobalProxy] [GP-009] Configuration updated: {}",
        url.map(http_client::mask_url)
            .unwrap_or_else(|| "direct connection".to_string())
    );
    Ok(())
}

/// Whether a proxy carries requests (`http_client::test_proxy_url`).
#[tauri::command]
pub async fn test_proxy_url(url: String) -> Result<ProxyTestResult, String> {
    http_client::test_proxy_url(&url).await
}

/// The local proxies that run (`http_client::scan_local_proxies`), looked for off the main thread.
#[tauri::command]
pub async fn scan_local_proxies() -> Vec<DetectedProxy> {
    tokio::task::spawn_blocking(http_client::scan_local_proxies)
        .await
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn external_url_whitelist() {
        assert_eq!(
            validate_external_url("https://example.com/a").unwrap(),
            "https://example.com/a"
        );
        assert!(validate_external_url("http://localhost:3000").is_ok());
        assert!(validate_external_url("mailto:a@example.com").is_ok());
        assert_eq!(
            validate_external_url("example.com/docs").unwrap(),
            "https://example.com/docs"
        );
        for bad in [
            "javascript:alert(1)",
            "JavaScript:alert(1)",
            " javascript:alert(1)",
            "file:///etc/passwd",
            "data:text/html,<script>alert(1)</script>",
            "vscode://open",
            "https://",
            "",
        ] {
            assert!(validate_external_url(bad).is_err(), "{bad}");
        }
    }
}
