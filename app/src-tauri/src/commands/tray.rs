//! The tray's commands. The main window has the tray worded again after a change of Settings, and takes the
//! navigation the tray left for it; the panel reads its state and where it shows, reports its layout, hides, and
//! acts on a row.

use shoal_quota::UsageCache;
use tauri::{AppHandle, Manager};

use crate::tray::{self, TrayNavigation};
use crate::tray_panel::{self, PanelLayout, PanelPlacement, TrayPanelState};

/// The page changed what the tray shows (Settings: the language, plans shown as left or used): the native menu is
/// worded again, and an open panel reads its state again. Whether the tray is there.
#[tauri::command]
pub async fn update_tray_menu(app: AppHandle) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || tray::refresh_tray_menu(&app))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn take_tray_navigation() -> Option<TrayNavigation> {
    tray::take_tray_navigation()
}

/// Off the main thread: the panel asks again at each reading of a plan as it shows.
#[tauri::command]
pub async fn tray_panel_state(app: AppHandle) -> TrayPanelState {
    tray_panel::state(app.try_state::<UsageCache>().as_deref())
}

#[tauri::command]
pub fn tray_panel_placement(app: AppHandle) -> Option<PanelPlacement> {
    tray_panel::placement(&app)
}

#[tauri::command]
pub fn tray_panel_layout(app: AppHandle, layout: PanelLayout) {
    tray_panel::layout(&app, layout);
}

#[tauri::command]
pub fn tray_panel_hide(app: AppHandle) {
    tray_panel::hide_panel(&app);
}

/// Asynchronous: a row may make a window (the panel, from the Linux menu), which a synchronous command must not do on
/// Windows.
#[tauri::command]
pub async fn tray_panel_action(app: AppHandle, id: String) {
    tray_panel::action(&app, &id);
}
