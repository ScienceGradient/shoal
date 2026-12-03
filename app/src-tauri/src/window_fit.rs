//! The main window's saved size.
//!
//! The window-state plugin records a window's size on every resize unless it is maximized or minimized, so it
//! records the size of a full screen window too; and the flags this app saves (position, size, maximized) do not
//! say that it was full screen. A workbench quit in full screen therefore came back as an ordinary window as
//! large as the screen, and leaving full screen returned to that size instead of the one before. Two guards: the
//! size is not written down while the window is full screen, and a saved size that covers the screen opens at
//! the configured size.

use tauri::{LogicalSize, Manager, PhysicalPosition, PhysicalSize, WebviewWindow};

/// Whether a window this size covers a screen that size: as wide, and at least nine tenths as tall (full screen
/// under a notch or a menu bar is a little shorter than the display).
pub fn covers_screen(window: PhysicalSize<u32>, screen: PhysicalSize<u32>) -> bool {
    window.width >= screen.width && u64::from(window.height) * 10 >= u64::from(screen.height) * 9
}

/// Whether the window's geometry may be written down now: not while it is full screen.
pub fn may_save(window: &WebviewWindow) -> bool {
    !window.is_fullscreen().unwrap_or(false)
}

/// What the plugin's file holds for the window: the size it will restore and whether that was maximized on
/// purpose. `None` when there is no file yet or it cannot be read (then there is nothing to heal).
fn saved_geometry(window: &WebviewWindow) -> Option<(PhysicalSize<u32>, bool)> {
    // a home of the app's own keeps no window state (`own_home`)
    if crate::own_home::active() {
        return None;
    }
    let file = window
        .app_handle()
        .path()
        .app_config_dir()
        .ok()?
        .join(tauri_plugin_window_state::DEFAULT_FILENAME);
    let saved: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(file).ok()?).ok()?;
    let state = saved.get(window.label())?;
    let side = |key: &str| u32::try_from(state.get(key)?.as_u64()?).ok();
    Some((
        PhysicalSize::new(side("width")?, side("height")?),
        state.get("maximized")?.as_bool()?,
    ))
}

/// Called before the window shows. A saved size that covers the screen, on a window not saved as maximized, is
/// what full screen left behind: open at the configured size, centred.
///
/// It reads the saved state, not the window: on macOS the plugin's restore is queued and has not resized the
/// window yet when setup runs. The size set here is queued after it, so this one is the one that holds.
pub fn heal_restored_size(window: &WebviewWindow) {
    let Some((size, maximized)) = saved_geometry(window) else {
        return;
    };
    if maximized {
        return;
    }
    // a window not shown yet may not know its screen: the one it would open on is the primary one
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else {
        log::warn!("could not find the main window's screen: restored size left as it is");
        return;
    };
    if !covers_screen(size, *monitor.size()) {
        return;
    }
    let config = window.app_handle().config();
    let Some(default) = config
        .app
        .windows
        .iter()
        .find(|w| w.label == window.label())
    else {
        return;
    };
    let _ = window.set_size(LogicalSize::new(default.width, default.height));
    // centred by hand and queued like the size: `center()` would be undone by the plugin's queued position
    let scale = monitor.scale_factor();
    let (screen, origin) = (monitor.size(), monitor.position());
    let _ = window.set_position(PhysicalPosition::new(
        origin.x + ((f64::from(screen.width) - default.width * scale) / 2.0).max(0.0) as i32,
        origin.y + ((f64::from(screen.height) - default.height * scale) / 2.0).max(0.0) as i32,
    ));
    log::info!(
        "saved window size {}x{} covers the screen (left by full screen): opened at {}x{} instead",
        size.width,
        size.height,
        default.width,
        default.height
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn size(width: u32, height: u32) -> PhysicalSize<u32> {
        PhysicalSize::new(width, height)
    }

    #[test]
    fn a_full_screen_size_under_a_notch_covers_the_screen() {
        // what the plugin had saved on a 3456x2234 display: the full screen window, 74 px short of the display
        assert!(covers_screen(size(3456, 2160), size(3456, 2234)));
        assert!(covers_screen(size(1920, 1080), size(1920, 1080)));
    }

    #[test]
    fn a_window_someone_sized_does_not() {
        assert!(!covers_screen(size(2000, 1300), size(3456, 2234)));
        // as tall as the screen but narrower, or as wide but clearly shorter
        assert!(!covers_screen(size(3400, 2160), size(3456, 2234)));
        assert!(!covers_screen(size(3456, 1900), size(3456, 2234)));
    }
}
