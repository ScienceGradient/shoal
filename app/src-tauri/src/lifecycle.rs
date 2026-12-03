//! How the app ends, and how its window goes away and comes back: the window's close (to the tray, or out), a quit
//! of the app's own, a restart, the system's quit (⌘Q, the Dock's Quit, logging out), and the Dock icon.
//!
//! Every way out runs `crate::before_exit`, where each area stops what it started.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use tauri::{AppHandle, Manager, RunEvent, Window, WindowEvent};
use tauri_plugin_window_state::{AppHandleExt, StateFlags};

use crate::window_fit;

/// The three kinds of `RunEvent::ExitRequested`, which must be handled apart.
///
/// On a restart request (`code == RESTART_EXIT_CODE`) Tauri ignores `prevent_exit()`: the event loop goes on to end
/// and runs every plugin's `RunEvent::Exit` hook, and a clean-up of our own running beside them can deadlock with
/// one of them over the same state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ExitRequestAction {
    /// `code` is `None`: the runtime asks by itself (no window is left, as when the web view of a hidden window is
    /// reclaimed). The app stays, in the tray.
    StayInTray,
    /// `code` is `RESTART_EXIT_CODE`: `app.restart()`. Nothing is held up and nothing of ours is cleaned up: Tauri's
    /// own restart goes on.
    DeferToTauriRestart,
    /// Any other `Some(_)`: the app quits on purpose (`app.exit`, the tray's Quit). Everything is cleaned up, then
    /// the process ends.
    CleanupAndExit,
}

/// A restart was asked for. Tauri sends `RunEvent::Exit` on a restart too, and this keeps the system-quit clean-up
/// out of it.
static RESTART_REQUESTED: AtomicBool = AtomicBool::new(false);

fn classify_exit_request(code: Option<i32>) -> ExitRequestAction {
    match code {
        None => ExitRequestAction::StayInTray,
        Some(tauri::RESTART_EXIT_CODE) => ExitRequestAction::DeferToTauriRestart,
        Some(_) => ExitRequestAction::CleanupAndExit,
    }
}

/// What the window-state plugin keeps of the main window.
pub fn window_state_flags() -> StateFlags {
    StateFlags::POSITION | StateFlags::SIZE | StateFlags::MAXIMIZED
}

/// The app's own quit ends the process with `std::process::exit`, which the window-state plugin's exit hook never
/// sees: the window's place and size are written down here first. Not in full screen (see `window_fit`).
pub fn save_window_state_before_exit(app: &AppHandle) {
    // a home of the app's own keeps no window state (`own_home`)
    if crate::own_home::active() {
        return;
    }
    if let Some(window) = app.get_webview_window("main") {
        if !window_fit::may_save(&window) {
            log::info!("the main window is in full screen: its size is not saved");
            return;
        }
    }
    match app.save_window_state(window_state_flags()) {
        Ok(()) => log::info!("saved the window's place and size before quitting"),
        Err(e) => log::error!("could not save the window's place and size before quitting: {e}"),
    }
}

/// How long the system's quit waits for the clean-up.
const SYSTEM_EXIT_CLEANUP_TIMEOUT: Duration = Duration::from_secs(8);

/// The clean-up when the system ends the app (macOS ⌘Q, the Dock's Quit, logging out, shutting down). There is no
/// `ExitRequested` to hold the exit up: the process ends when this returns, so it waits here, on the main thread. The
/// clean-up runs on a thread of its own and is waited for at most `SYSTEM_EXIT_CLEANUP_TIMEOUT`: should a step wait
/// for the main thread, the app still quits.
fn cleanup_before_system_exit(app: &AppHandle) {
    log::info!("the system ends the app: cleaning up");
    let (done, finished) = std::sync::mpsc::channel();
    let handle = app.clone();
    std::thread::spawn(move || {
        crate::before_exit(&handle);
        let _ = done.send(());
    });
    if finished.recv_timeout(SYSTEM_EXIT_CLEANUP_TIMEOUT).is_err() {
        log::warn!(
            "the clean-up did not finish in {} s; quitting without it",
            SYSTEM_EXIT_CLEANUP_TIMEOUT.as_secs()
        );
    }
}

/// The app's own quit: the tray's Quit, and the window's close where it does not go to the tray. On macOS and Linux
/// the terminals live in the session host and go on without the app. Windows has no session host: the terminals live
/// in the app, so a claimed task whose client still runs ends with it (and with an app that ends any other way). The
/// person is told so first, and the app quits only on their yes.
pub fn quit(app: &AppHandle) {
    let running = if cfg!(windows) {
        claimed_running(app)
    } else {
        0
    };
    if running == 0 {
        app.exit(0);
        return;
    }
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    let (title, text, quit, stay) = quit_words(shoal_base::settings::in_chinese(), running);
    let handle = app.clone();
    app.dialog()
        .message(text)
        .title(title)
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            quit.to_string(),
            stay.to_string(),
        ))
        .show(move |yes| {
            if yes {
                handle.exit(0);
            }
        });
}

/// How many claimed tasks' clients run in the app's terminals now.
fn claimed_running(app: &AppHandle) -> usize {
    use shoal_core::terminal::{Terminals, Tier};
    app.try_state::<Terminals>()
        .map(|terminals| {
            terminals
                .list()
                .iter()
                .filter(|t| t.tier == Tier::Claimed && t.ended_at.is_none())
                .count()
        })
        .unwrap_or(0)
}

/// What is asked before a quit would end claimed tasks: the title, the text, and the two buttons (quit, stay).
fn quit_words(chinese: bool, running: usize) -> (&'static str, String, &'static str, &'static str) {
    if chinese {
        (
            "退出 Shoal 工作台？",
            format!("还有 {running} 个领取的任务在运行。在 Windows 上，任务会随工作台一起结束，工作台意外退出时也一样。"),
            "退出，结束任务",
            "不退出",
        )
    } else {
        let (tasks, they) = if running == 1 {
            ("claimed task is", "it ends")
        } else {
            ("claimed tasks are", "they end")
        };
        (
            "Quit Shoal Workbench?",
            format!("{running} {tasks} still running. On Windows {they} with Shoal Workbench, also when it ends unexpectedly."),
            "Quit and end them",
            "Don't quit",
        )
    }
}

/// Brings the main window forward: shown, not minimized, focused, and on macOS the app back in the Dock.
pub fn show_main_window(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    // a window sent to the tray left the taskbar, and showing it does not bring it back there
    #[cfg(target_os = "windows")]
    let _ = window.set_skip_taskbar(false);
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
    #[cfg(target_os = "macos")]
    apply_tray_policy(app, true);
}

/// On macOS: whether the app is in the Dock and the app switcher. Out of them while its window is away in the tray.
#[cfg(target_os = "macos")]
pub fn apply_tray_policy(app: &AppHandle, dock_visible: bool) {
    use tauri::ActivationPolicy;
    let policy = if dock_visible {
        ActivationPolicy::Regular
    } else {
        ActivationPolicy::Accessory
    };
    if let Err(e) = app.set_dock_visibility(dock_visible) {
        log::warn!("could not set whether the app is in the Dock: {e}");
    }
    if let Err(e) = app.set_activation_policy(policy) {
        log::warn!("could not set the app's activation policy: {e}");
    }
}

/// The main window asked to close: it goes away to the tray when Settings say so (`minimize_to_tray_on_close`), else
/// the app quits. Over a database from a newer app there is no tray to come back from: it quits.
pub fn on_window_event(window: &Window, event: &WindowEvent) {
    if window.label() != "main" {
        return;
    }
    let WindowEvent::CloseRequested { api, .. } = event else {
        return;
    };
    api.prevent_close();
    if !crate::startup::from_a_newer_app()
        && shoal_base::settings::get_settings().minimize_to_tray_on_close
    {
        let _ = window.hide();
        #[cfg(target_os = "windows")]
        let _ = window.set_skip_taskbar(true);
        #[cfg(target_os = "macos")]
        apply_tray_policy(window.app_handle(), false);
        log::info!("the main window went to the tray");
    } else {
        log::info!("the main window closed: the app quits");
        quit(window.app_handle());
    }
}

/// What the app does as it runs: the ways it ends, and on macOS the Dock icon that brings the window back.
pub fn on_run_event(app: &AppHandle, event: RunEvent) {
    match event {
        RunEvent::ExitRequested { code, api, .. } => match classify_exit_request(code) {
            ExitRequestAction::StayInTray => {
                log::info!(
                    "the runtime asked to exit (no window is left): the app stays in the tray"
                );
                api.prevent_exit();
            }
            // Our own clean-up must not run here: it would save the window's state on another thread, holding the
            // window-state plugin's lock while asking the main thread for the window's geometry, as the main thread
            // leaves the event loop and waits for that lock in the plugin's exit hook. Tauri's restart saves the
            // window's state itself, on the main thread.
            ExitRequestAction::DeferToTauriRestart => {
                log::info!("a restart was asked for (code {code:?}): Tauri restarts the app");
                RESTART_REQUESTED.store(true, Ordering::SeqCst);
            }
            ExitRequestAction::CleanupAndExit => {
                log::info!("the app quits (code {code:?}): cleaning up");
                api.prevent_exit();
                let app = app.clone();
                std::thread::spawn(move || {
                    save_window_state_before_exit(&app);
                    crate::before_exit(&app);
                    log::info!("cleaned up; the app quits");
                    // a moment for what was just written (the database among it) to reach the disk
                    std::thread::sleep(Duration::from_millis(100));
                    // not `app.exit`, which would ask to exit again
                    std::process::exit(0);
                });
            }
        },
        // ⌘Q, the Dock's Quit, logging out: the system ends the app without an `ExitRequested`, and the process ends
        // when this returns. A restart comes here too, and is left to Tauri (see above).
        RunEvent::Exit if !RESTART_REQUESTED.load(Ordering::SeqCst) => {
            cleanup_before_system_exit(app);
        }
        // The Dock icon was clicked, or the app opened again while it runs. (A `shoal://` link that opens the app
        // comes as `RunEvent::Opened`, which the deep-link plugin turns into its `on_open_url`.)
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => show_main_window(app),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::{classify_exit_request, ExitRequestAction};

    #[test]
    fn no_code_keeps_app_alive_in_tray() {
        assert_eq!(classify_exit_request(None), ExitRequestAction::StayInTray);
    }

    #[test]
    fn restart_exit_code_defers_to_tauri_default_restart() {
        assert_eq!(
            classify_exit_request(Some(tauri::RESTART_EXIT_CODE)),
            ExitRequestAction::DeferToTauriRestart
        );
    }

    #[test]
    fn a_quit_that_ends_claimed_tasks_says_how_many_in_both_languages() {
        let (_, one, quit, stay) = super::quit_words(false, 1);
        assert_eq!(
            one,
            "1 claimed task is still running. On Windows it ends with Shoal Workbench, also when it ends unexpectedly."
        );
        assert_eq!((quit, stay), ("Quit and end them", "Don't quit"));
        assert!(super::quit_words(false, 3)
            .1
            .starts_with("3 claimed tasks are"));
        assert!(super::quit_words(true, 2).1.contains("2 个领取的任务"));
    }

    #[test]
    fn user_exit_codes_run_cleanup_then_exit() {
        assert_eq!(
            classify_exit_request(Some(0)),
            ExitRequestAction::CleanupAndExit
        );
        assert_eq!(
            classify_exit_request(Some(1)),
            ExitRequestAction::CleanupAndExit
        );
    }
}
