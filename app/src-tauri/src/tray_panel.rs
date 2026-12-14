//! The tray panel: a click on the tray icon (on Windows a right click; a left click always opens the main window)
//! shows a glass panel next to it, with who waits for the person and who works, the spare time worth using, usage,
//! and the way to the window or out. The page (`tray-panel.html`) draws it; this places the window and its glass.
//!
//! - macOS: the window is transparent, and native glass is laid under the page where the page says its card is:
//!   `NSGlassEffectView` (Liquid Glass) on macOS 26, the Popover material of `NSVisualEffectView` before it.
//! - Windows: a fixed transparent canvas on which the page draws an opaque card; the native window region follows
//!   the card, and the rest of the canvas is clear and lets the pointer through.
//! - Linux: AppIndicator sends no clicks, so the icon opens the native menu, whose first row opens the panel; with no
//!   native blur the page draws a frosted look of its own.
//!
//! The panel's rows carry the native menu's ids: a click goes through `tray::handle_tray_menu_event` and does what the
//! menu's row does. The window is created the first time it is needed and is then only hidden, never destroyed; it
//! hides when it loses focus.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use shoal_quota::UsageCache;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

pub const PANEL_LABEL: &str = "tray-panel";
/// The id of "Open quick panel" in the native menu on Linux.
pub const OPEN_PANEL_ID: &str = "panel:open";

/// Whether a click on the tray icon opens the native menu rather than the panel. Linux has only the native menu;
/// elsewhere the panel, unless Settings turn the native menu on (`native_tray_menu`).
pub fn uses_native_menu() -> bool {
    cfg!(target_os = "linux") || shoal_base::settings::get_settings().native_tray_menu
}

/// Sent to the panel before it shows, with where it goes; the page lays itself out and reports its size back
/// (`tray_panel_layout`).
const SHOW_EVENT: &str = "tray-panel-show";
/// What the tray shows changed (a reading of a plan): an open panel reads its state again.
const CHANGED_EVENT: &str = "tray-panel-changed";

const MAIN_WIDTH: f64 = 320.0;
const SUB_WIDTH: f64 = 300.0;
/// How far the panel stays from the tray icon, and at least from the screen's edges (logical pixels).
const ICON_GAP: f64 = 6.0;
const SCREEN_MARGIN: f64 = 8.0;
/// When the page has not reported its size by then, the panel shows at the size it had last; on Windows the region
/// must be cut first.
const REVEAL_FALLBACK: Duration = Duration::from_millis(600);
/// A click on the tray icon that closes the panel comes after the panel has already hidden on losing focus: a click
/// this soon after is that close, not a new open.
const BLUR_CLICK_GRACE: Duration = Duration::from_millis(300);

#[cfg(target_os = "macos")]
mod style {
    pub const LAYOUT: &str = "floating";
    pub const GLASS: &str = "native";
    pub const CARD_GAP: f64 = 8.0;
    pub const RADIUS: f64 = 14.0;
}
#[cfg(target_os = "windows")]
mod style {
    pub const LAYOUT: &str = "joined";
    pub const GLASS: &str = "frosted";
    pub const CARD_GAP: f64 = 0.0;
    pub const RADIUS: f64 = 8.0;
}
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod style {
    pub const LAYOUT: &str = "joined";
    /// No native blur: the page draws a frosted look of its own
    pub const GLASS: &str = "frosted";
    pub const CARD_GAP: f64 = 0.0;
    pub const RADIUS: f64 = 12.0;
}

/// The panel's own words, in the tray's language; sent with its state, so the panel loads none of the page's.
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PanelTexts {
    pub open_main: &'static str,
    pub quit: &'static str,
    pub settings: &'static str,
    pub open_panel: &'static str,
    pub config_tab: &'static str,
    pub usage_tab: &'static str,
}

impl PanelTexts {
    pub fn from_language(language: &str) -> Self {
        match language {
            "en" => Self {
                open_main: "Open main window",
                quit: "Quit",
                settings: "Settings",
                open_panel: "Open quick panel",
                config_tab: "Configuration",
                usage_tab: "Usage",
            },
            _ => Self {
                open_main: "打开主窗口",
                quit: "退出",
                settings: "设置",
                open_panel: "打开快捷面板",
                config_tab: "配置",
                usage_tab: "用量",
            },
        }
    }

    pub fn current() -> Self {
        Self::from_language(crate::tray::tray_language())
    }
}

/// Where this showing goes, sent to the page to lay out by. In logical pixels.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PanelPlacement {
    /// One more each showing; the page sends it back with its size, and a report of an older showing is dropped.
    pub seq: u64,
    /// The window's platform; Windows uses a fixed canvas and the native window region, so the WebView is not
    /// resized as the card grows.
    pub platform: &'static str,
    /// The DPI scale of the screen the icon is on; the page tells the screen's logical pixels from its CSS pixels by
    /// it.
    pub scale_factor: f64,
    /// Which side of the main card a second card opens on: `left` / `right`
    pub side: &'static str,
    /// Which edge of the main card is at the icon: `top` (it opens downward) / `bottom` (upward)
    pub edge: &'static str,
    /// The work area's top and bottom, from the edge at the icon (upward is negative).
    pub bounds_top: f64,
    pub bounds_bottom: f64,
    pub main_width: f64,
    pub sub_width: f64,
    pub gap: f64,
    pub radius: f64,
    /// `floating`: cards apart; `joined`: in columns (platforms where the whole window has one background)
    pub layout: &'static str,
    /// `native`: system glass behind, the page lays only a light tint; `frosted`: no glass material to use, the page
    /// draws its own (a translucent ground and a highlight edge)
    pub glass: &'static str,
}

#[derive(Debug, Clone)]
struct Anchor {
    /// The screen point of the main card's left edge, on the edge at the icon (logical pixels).
    x: f64,
    y: f64,
    /// The scale of that screen (for physical pixels on Windows and Linux).
    scale: f64,
    placement: PanelPlacement,
}

#[derive(Debug, Clone, Copy)]
struct Area {
    left: f64,
    top: f64,
    right: f64,
    bottom: f64,
}

static ANCHOR: Mutex<Option<Anchor>> = Mutex::new(None);
static SEQ: AtomicU64 = AtomicU64::new(0);
/// The panel is about to show and waits for the page to report its size.
static PENDING_REVEAL: AtomicBool = AtomicBool::new(false);
static LAST_BLUR_HIDE: Mutex<Option<Instant>> = Mutex::new(None);
/// The light or dark appearance last set on the window (inner `None` = the system's), set again only when it
/// changes.
static APPLIED_DARK: Mutex<Option<Option<bool>>> = Mutex::new(None);
/// Where the window was put and how big, in this showing; unchanged, the window stays and only the glass moves.
static APPLIED_FRAME: Mutex<Option<Frame>> = Mutex::new(None);

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// The main card goes next to the icon: centred on it and inside the work area; when the icon is in the screen's lower
/// half (a Windows taskbar) it opens upward. A second card opens to the right, or to the left when the right has no
/// room. `icon` and `work` are logical coordinates on the same screen.
fn place(
    icon: (f64, f64, f64, f64),
    work: Area,
    seq: u64,
    scale_factor: f64,
) -> (f64, f64, PanelPlacement) {
    let (ix, iy, iw, ih) = icon;
    let gap = style::CARD_GAP;
    let available_width = (work.right - work.left - SCREEN_MARGIN * 2.0 - gap).max(1.0);
    let width_scale = (available_width / (MAIN_WIDTH + SUB_WIDTH)).min(1.0);
    let main_width = MAIN_WIDTH * width_scale;
    let sub_width = SUB_WIDTH * width_scale;
    let min_x = work.left + SCREEN_MARGIN;
    let max_x = (work.right - SCREEN_MARGIN - main_width).max(min_x);
    let mut x = (ix + iw / 2.0 - main_width / 2.0).clamp(min_x, max_x);

    let upward = iy + ih / 2.0 > (work.top + work.bottom) / 2.0;
    let (edge, y) = if upward {
        ("bottom", (iy - ICON_GAP).min(work.bottom))
    } else {
        ("top", (iy + ih + ICON_GAP).max(work.top))
    };

    let room_right = work.right - SCREEN_MARGIN - (x + main_width + gap);
    let room_left = x - gap - (work.left + SCREEN_MARGIN);
    let side = if room_right >= sub_width || room_right >= room_left {
        "right"
    } else {
        "left"
    };

    // Both columns stay on this screen; a small screen at a high scale narrows them to the width there is.
    x = if side == "left" {
        x.max(min_x + sub_width + gap)
    } else {
        x.min(work.right - SCREEN_MARGIN - main_width - gap - sub_width)
    };

    let placement = PanelPlacement {
        seq,
        platform: std::env::consts::OS,
        scale_factor,
        side,
        edge,
        bounds_top: work.top + SCREEN_MARGIN - y,
        bounds_bottom: work.bottom - SCREEN_MARGIN - y,
        main_width,
        sub_width,
        gap,
        radius: style::RADIUS,
        layout: style::LAYOUT,
        glass: platform::glass(),
    };
    (x, y, placement)
}

/// The screen a point (physical pixels) is on: its work area (logical pixels) and its scale.
fn monitor_at(app: &AppHandle, px: f64, py: f64) -> Option<(Area, f64)> {
    let monitors = app.available_monitors().ok()?;
    let to_area = |m: &tauri::Monitor| {
        let scale = m.scale_factor();
        let work = m.work_area();
        let area = Area {
            left: work.position.x as f64 / scale,
            top: work.position.y as f64 / scale,
            right: (work.position.x as f64 + work.size.width as f64) / scale,
            bottom: (work.position.y as f64 + work.size.height as f64) / scale,
        };
        (area, scale)
    };
    monitors
        .iter()
        .find(|m| {
            let (pos, size) = (m.position(), m.size());
            px >= pos.x as f64
                && px < pos.x as f64 + size.width as f64
                && py >= pos.y as f64
                && py < pos.y as f64 + size.height as f64
        })
        .or_else(|| monitors.first())
        .map(to_area)
        .or_else(|| app.primary_monitor().ok().flatten().as_ref().map(to_area))
}

fn panel_window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window(PANEL_LABEL)
}

fn ensure_window(app: &AppHandle) -> Option<WebviewWindow> {
    if let Some(window) = panel_window(app) {
        return Some(window);
    }
    match create_window(app) {
        Ok(window) => Some(window),
        Err(e) => {
            log::error!("[TrayPanel] could not create the panel's window: {e}");
            None
        }
    }
}

fn create_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    // a new window has no appearance set on it yet
    *lock(&APPLIED_DARK) = None;
    let window =
        WebviewWindowBuilder::new(app, PANEL_LABEL, WebviewUrl::App("tray-panel.html".into()))
            .title("Shoal Workbench")
            .inner_size(MAIN_WIDTH, 420.0)
            .resizable(false)
            .maximizable(false)
            .minimizable(false)
            .decorations(false)
            .transparent(true)
            // Windows uses a fixed transparent canvas, whose outline a system shadow would show
            .shadow(!cfg!(target_os = "windows"))
            .always_on_top(true)
            .skip_taskbar(true)
            .visible_on_all_workspaces(true)
            .visible(false)
            .focused(false)
            .build()?;
    platform::init(&window);

    let handle = window.clone();
    window.on_window_event(move |event| match event {
        tauri::WindowEvent::Focused(false) if handle.is_visible().unwrap_or(false) => {
            *lock(&LAST_BLUR_HIDE) = Some(Instant::now());
            hide_window(&handle);
        }
        tauri::WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            hide_window(&handle);
        }
        _ => {}
    });
    Ok(window)
}

fn hide_window(window: &WebviewWindow) {
    PENDING_REVEAL.store(false, Ordering::Release);
    let _ = window.hide();
}

pub fn hide_panel(app: &AppHandle) {
    if let Some(window) = panel_window(app) {
        hide_window(&window);
    }
}

fn reveal(window: &WebviewWindow) {
    if !PENDING_REVEAL.swap(false, Ordering::AcqRel) {
        return;
    }
    let _ = window.show();
    let _ = window.set_focus();
}

/// Shows the panel next to `icon` (the icon's rectangle in physical pixels).
fn show_at(app: &AppHandle, window: &WebviewWindow, icon: (f64, f64, f64, f64)) {
    let (px, py, pw, ph) = icon;
    let Some((work, scale)) = monitor_at(app, px + pw / 2.0, py + ph / 2.0) else {
        log::warn!("[TrayPanel] no screen found under the tray icon");
        return;
    };
    let seq = SEQ.fetch_add(1, Ordering::AcqRel) + 1;
    let (x, y, placement) = place(
        (px / scale, py / scale, pw / scale, ph / scale),
        work,
        seq,
        scale,
    );
    *lock(&ANCHOR) = Some(Anchor {
        x,
        y,
        scale,
        placement: placement.clone(),
    });
    PENDING_REVEAL.store(true, Ordering::Release);
    *lock(&APPLIED_FRAME) = None;
    let _ = window.emit_to(PANEL_LABEL, SHOW_EVENT, placement);

    let fallback = window.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(REVEAL_FALLBACK).await;
        if SEQ.load(Ordering::Acquire) == seq && PENDING_REVEAL.load(Ordering::Acquire) {
            if cfg!(target_os = "windows") {
                // a fixed canvas not yet laid out and cut must not show
                log::debug!("[TrayPanel] waiting for the Windows panel's region");
                return;
            }
            log::debug!("[TrayPanel] the page did not report its size: showing it as it is");
            reveal(&fallback);
        }
    });

    // Each showing reads the plans again (at most every 10 seconds); each new reading updates the panel through
    // `notify_changed`
    crate::tray::refresh_all_usage_in_tray(app);
}

/// A click on the tray icon: an open panel closes, a closed one shows next to the icon. `rect` is the icon's
/// rectangle the click came with.
pub fn toggle(app: &AppHandle, rect: &tauri::Rect) {
    if let Some(window) = panel_window(app) {
        if window.is_visible().unwrap_or(false) {
            hide_window(&window);
            return;
        }
    }
    let just_blurred = lock(&LAST_BLUR_HIDE)
        .take()
        .is_some_and(|at| at.elapsed() < BLUR_CLICK_GRACE);
    if just_blurred {
        return;
    }
    let Some(window) = ensure_window(app) else {
        return;
    };
    // the tray's rectangle is in physical pixels already; were it logical, taken at a scale of 1 it is only a
    // little off
    let pos = rect.position.to_physical::<f64>(1.0);
    let size = rect.size.to_physical::<f64>(1.0);
    show_at(app, &window, (pos.x, pos.y, size.width, size.height));
}

/// "Open quick panel" in the native menu on Linux: with no icon to go by, the panel shows by the pointer (under
/// Wayland the compositor places windows).
pub fn show_at_cursor(app: &AppHandle) {
    let Some(window) = ensure_window(app) else {
        return;
    };
    let (x, y) = app
        .cursor_position()
        .map(|p| (p.x, p.y))
        .unwrap_or((0.0, 0.0));
    show_at(app, &window, (x, y, 1.0, 1.0));
}

/// At least this long between two "changed" notices: as the panel shows, each plan's reading comes in on its own.
const CHANGED_THROTTLE: Duration = Duration::from_millis(250);

/// When the last notice went out, and whether one more is already due.
static CHANGED_STATE: Mutex<(Option<Instant>, bool)> = Mutex::new((None, false));

/// What the tray shows changed: an open panel reads its state again. Long enough after the last notice it goes out
/// at once; else one more goes out at the end of the interval, so a run of readings has the panel read only once or
/// twice.
pub fn notify_changed(app: &AppHandle) {
    if panel_window(app).is_none() {
        return;
    }
    let wait = {
        let mut state = lock(&CHANGED_STATE);
        if state.1 {
            return;
        }
        let now = Instant::now();
        match state.0.map(|last| now.duration_since(last)) {
            Some(elapsed) if elapsed < CHANGED_THROTTLE => {
                state.1 = true;
                CHANGED_THROTTLE - elapsed
            }
            _ => {
                state.0 = Some(now);
                Duration::ZERO
            }
        }
    };
    if wait.is_zero() {
        let _ = app.emit_to(PANEL_LABEL, CHANGED_EVENT, ());
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(wait).await;
        *lock(&CHANGED_STATE) = (Some(Instant::now()), false);
        let _ = app.emit_to(PANEL_LABEL, CHANGED_EVENT, ());
    });
}

/// Where a card is in the window (logical pixels, from its top left corner).
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
// macOS lays the glass by the cards; Windows cuts the window's region to them.
#[cfg_attr(not(any(target_os = "macos", target_os = "windows")), allow(dead_code))]
pub struct CardRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// Where the window is on the screen and how big (logical pixels).
#[derive(Debug, Clone, Copy, PartialEq)]
struct Frame {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[cfg(target_os = "macos")]
mod platform {
    use std::cell::RefCell;

    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject, NSObjectProtocol};
    use objc2::{msg_send, sel, MainThreadMarker};
    use objc2_app_kit::{
        NSAppearance, NSAppearanceCustomization, NSAppearanceNameAqua, NSAppearanceNameDarkAqua,
        NSGlassEffectView, NSGlassEffectViewStyle, NSScreen, NSView, NSVisualEffectBlendingMode,
        NSVisualEffectMaterial, NSVisualEffectState, NSVisualEffectView, NSWindow,
        NSWindowOrderingMode,
    };
    use objc2_foundation::{NSPoint, NSRect, NSSize};
    use tauri::WebviewWindow;

    use super::{style, CardRect, Frame};

    pub fn glass() -> &'static str {
        style::GLASS
    }

    thread_local! {
        /// The glass laid under the page, one piece per card (touched on the main thread only).
        static GLASS: RefCell<Vec<Retained<NSView>>> = const { RefCell::new(Vec::new()) };
    }

    /// No system window shadow: a transparent window's shadow follows both cards' shapes, offset down and joined,
    /// and on macOS 26 adds a dark outline. The page draws each card's shadow (the window keeps a margin round them).
    pub fn init(window: &WebviewWindow) {
        let _ = window.set_shadow(false);
        // glass laid in a window that is gone hangs on views that are gone: start afresh in this one
        let _ = window.run_on_main_thread(|| GLASS.with(|glass| glass.borrow_mut().clear()));
    }

    fn ns_window(window: &WebviewWindow) -> Option<&NSWindow> {
        let ptr = window.ns_window().ok()?;
        // SAFETY: the pointer comes from tao and stays valid while the window lives; it is borrowed on the main
        // thread only and not kept.
        Some(unsafe { &*ptr.cast::<NSWindow>() })
    }

    /// The page is transparent and the glass lies under it: `NSGlassEffectView` where the system has it (macOS 26
    /// on), else frosted glass of the Popover material.
    fn make_glass(mtm: MainThreadMarker) -> Retained<NSView> {
        if AnyClass::get(c"NSGlassEffectView").is_some() {
            let glass = NSGlassEffectView::initWithFrame(mtm.alloc(), NSRect::ZERO);
            glass.setStyle(NSGlassEffectViewStyle::Regular);
            glass.setCornerRadius(style::RADIUS);
            return Retained::into_super(glass);
        }
        let effect = NSVisualEffectView::initWithFrame(mtm.alloc(), NSRect::ZERO);
        effect.setMaterial(NSVisualEffectMaterial::Popover);
        effect.setBlendingMode(NSVisualEffectBlendingMode::BehindWindow);
        // frosted even without focus (it hides on losing focus, but it must not flash grey as it shows)
        effect.setState(NSVisualEffectState::Active);
        // `setCornerRadius:` as window-vibrancy does; without that method, the layer's corner radius
        if effect.respondsToSelector(sel!(setCornerRadius:)) {
            // SAFETY: it answers to the selector, checked above; the argument is a CGFloat.
            unsafe {
                let _: () = msg_send![&*effect, setCornerRadius: style::RADIUS];
            }
        } else {
            effect.setWantsLayer(true);
            // SAFETY: after setWantsLayer the layer is a CALayer; only its corner radius and clipping are set.
            unsafe {
                let layer: *mut AnyObject = msg_send![&*effect, layer];
                if !layer.is_null() {
                    let _: () = msg_send![layer, setCornerRadius: style::RADIUS];
                    let _: () = msg_send![layer, setMasksToBounds: true];
                }
            }
        }
        Retained::into_super(effect)
    }

    /// Places the window (`frame` none = it stays) and each piece of glass, in one turn of the main thread.
    pub fn apply(window: &WebviewWindow, frame: Option<Frame>, _scale: f64, cards: Vec<CardRect>) {
        let target = window.clone();
        let _ = window.run_on_main_thread(move || {
            let Some(mtm) = MainThreadMarker::new() else {
                return;
            };
            let Some(ns_window) = ns_window(&target) else {
                return;
            };
            if let Some(frame) = frame {
                // AppKit's screen coordinates start at the main screen's bottom left corner
                let primary_height = NSScreen::screens(mtm)
                    .firstObject()
                    .map_or(0.0, |screen| screen.frame().size.height);
                ns_window.setFrame_display(
                    NSRect::new(
                        NSPoint::new(frame.x, primary_height - frame.y - frame.height),
                        NSSize::new(frame.width, frame.height),
                    ),
                    true,
                );
            }
            let Some(content) = ns_window.contentView() else {
                return;
            };
            let height = content.bounds().size.height;
            let flipped = content.isFlipped();
            GLASS.with(|glass| {
                let mut glass = glass.borrow_mut();
                while glass.len() < cards.len() {
                    let view = make_glass(mtm);
                    // under every other view (the WKWebView)
                    content.addSubview_positioned_relativeTo(
                        &view,
                        NSWindowOrderingMode::Below,
                        None,
                    );
                    glass.push(view);
                }
                for (index, view) in glass.iter().enumerate() {
                    match cards.get(index) {
                        Some(card) => {
                            let y = if flipped {
                                card.y
                            } else {
                                height - card.y - card.height
                            };
                            view.setFrame(NSRect::new(
                                NSPoint::new(card.x, y),
                                NSSize::new(card.width, card.height),
                            ));
                            if view.isHidden() {
                                // glass that just appears fades in with the page
                                view.setAlphaValue(0.0);
                                view.setHidden(false);
                                // SAFETY: animator is NSView's animation proxy; setAlphaValue: takes a CGFloat.
                                unsafe {
                                    let animator: *mut AnyObject = msg_send![&**view, animator];
                                    if !animator.is_null() {
                                        let _: () = msg_send![animator, setAlphaValue: 1.0_f64];
                                    }
                                }
                            }
                        }
                        None => view.setHidden(true),
                    }
                }
            });
        });
    }

    /// Sets only the panel window's appearance (`set_theme` on macOS sets the whole app's); `None` follows the
    /// system.
    pub fn set_dark(window: &WebviewWindow, dark: Option<bool>) {
        let target = window.clone();
        let _ = window.run_on_main_thread(move || {
            let Some(ns_window) = ns_window(&target) else {
                return;
            };
            let appearance = dark.and_then(|dark| {
                // SAFETY: system constants, valid for the life of the process.
                let name = unsafe {
                    if dark {
                        NSAppearanceNameDarkAqua
                    } else {
                        NSAppearanceNameAqua
                    }
                };
                NSAppearance::appearanceNamed(name)
            });
            ns_window.setAppearance(appearance.as_deref());
        });
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use tauri::WebviewWindow;
    use windows_sys::Win32::Foundation::{HWND, POINT, RECT};
    use windows_sys::Win32::Graphics::Gdi::{
        ClientToScreen, CreateRoundRectRgn, DeleteObject, SetWindowRgn,
    };
    use windows_sys::Win32::UI::HiDpi::GetDpiForWindow;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetClientRect, GetWindowRect, SetWindowPos, SWP_NOACTIVATE, SWP_NOZORDER,
    };

    use super::{style, CardRect, Frame};

    /// Whole-window Acrylic composes a ground that ignores SetWindowRgn and paints the reserved canvas grey; on
    /// Windows the page paints the card's ground and the canvas stays clear.
    pub fn glass() -> &'static str {
        style::GLASS
    }

    pub fn init(_window: &WebviewWindow) {}

    /// The page reports the client area's size; a borderless window with a shadow still has a non-client area, which
    /// is added back on all four sides, or the WebView's right and bottom are cut off. The position is taken from
    /// the client area's origin too, so the card stays at the icon.
    fn outer_rect(frame: Frame, scale: f64, outer: RECT, client: RECT, origin: POINT) -> RECT {
        let left = origin.x - outer.left;
        let top = origin.y - outer.top;
        let right = outer.right - origin.x - (client.right - client.left);
        let bottom = outer.bottom - origin.y - (client.bottom - client.top);
        let x = (frame.x * scale).round() as i32;
        let y = (frame.y * scale).round() as i32;
        RECT {
            left: x - left,
            top: y - top,
            right: x + (frame.width * scale).round() as i32 + right,
            bottom: y + (frame.height * scale).round() as i32 + bottom,
        }
    }

    fn set_client_frame(hwnd: HWND, frame: Frame, scale: f64) {
        let mut outer = RECT::default();
        let mut client = RECT::default();
        let mut origin = POINT::default();
        // SAFETY: called on the main thread while the window lives; the rectangle and point pointers are valid.
        unsafe {
            if GetWindowRect(hwnd, &mut outer) == 0
                || GetClientRect(hwnd, &mut client) == 0
                || ClientToScreen(hwnd, &mut origin) == 0
            {
                log::warn!("[TrayPanel] could not read the Windows window's borders");
                return;
            }
            let rect = outer_rect(frame, scale, outer, client, origin);
            SetWindowPos(
                hwnd,
                std::ptr::null_mut(),
                rect.left,
                rect.top,
                rect.right - rect.left,
                rect.bottom - rect.top,
                SWP_NOZORDER | SWP_NOACTIVATE,
            );
        }
    }

    fn card_bounds(cards: &[CardRect]) -> Option<Frame> {
        let first = cards.first()?;
        let mut left = first.x;
        let mut top = first.y;
        let mut right = first.x + first.width;
        let mut bottom = first.y + first.height;
        for card in &cards[1..] {
            left = left.min(card.x);
            top = top.min(card.y);
            right = right.max(card.x + card.width);
            bottom = bottom.max(card.y + card.height);
        }
        Some(Frame {
            x: left,
            y: top,
            width: right - left,
            height: bottom - top,
        })
    }

    /// Cuts the part of the fixed canvas with no card away, so the clear part does not take the pointer. A growing
    /// card changes only the region, not the HWND's or the WebView's size, so DWM does not reuse a frame of the old
    /// size and flicker.
    fn set_card_region(hwnd: HWND, scale: f64, cards: &[CardRect]) -> bool {
        let Some(bounds) = card_bounds(cards) else {
            return false;
        };
        let mut outer = RECT::default();
        let mut origin = POINT::default();
        // SAFETY: a live window, on the main thread; a region handed to the system is the system's, one that is not
        // is deleted here.
        unsafe {
            if GetWindowRect(hwnd, &mut outer) == 0 || ClientToScreen(hwnd, &mut origin) == 0 {
                return false;
            }
            let x = origin.x - outer.left;
            let y = origin.y - outer.top;
            let diameter = (style::RADIUS * 2.0 * scale).round() as i32;
            let region = CreateRoundRectRgn(
                x + (bounds.x * scale).round() as i32,
                y + (bounds.y * scale).round() as i32,
                x + ((bounds.x + bounds.width) * scale).round() as i32 + 1,
                y + ((bounds.y + bounds.height) * scale).round() as i32 + 1,
                diameter,
                diameter,
            );
            if region.is_null() {
                log::warn!("[TrayPanel] could not create the Windows panel's region");
                false
            } else if SetWindowRgn(hwnd, region, 1) == 0 {
                DeleteObject(region);
                log::warn!("[TrayPanel] could not set the Windows panel's region");
                false
            } else {
                true
            }
        }
    }

    /// The first showing sets the place and the client size at once; after that only the cards' native region
    /// changes.
    pub fn apply(window: &WebviewWindow, frame: Option<Frame>, scale: f64, cards: Vec<CardRect>) {
        let target = window.clone();
        let _ = window.run_on_main_thread(move || {
            let Ok(hwnd) = target.hwnd() else {
                return;
            };
            if let Some(frame) = frame {
                // SAFETY: the hwnd comes from tao and the window lives.
                unsafe {
                    let dpi = GetDpiForWindow(hwnd.0 as _);
                    set_client_frame(hwnd.0 as _, frame, scale);
                    // moved to a screen of another scale, WM_DPICHANGED changes the non-client area: once more with
                    // the new borders
                    if GetDpiForWindow(hwnd.0 as _) != dpi {
                        set_client_frame(hwnd.0 as _, frame, scale);
                    }
                }
            }
            if set_card_region(hwnd.0 as _, scale, &cards) {
                // cut first, then show: the whole reserved canvas must never show before the queued task runs
                super::reveal(&target);
            }
        });
    }

    pub fn set_dark(window: &WebviewWindow, dark: Option<bool>) {
        let _ = window.set_theme(dark.map(|dark| {
            if dark {
                tauri::Theme::Dark
            } else {
                tauri::Theme::Light
            }
        }));
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn only_the_visible_cards_belong_to_the_window_region() {
            let main = CardRect {
                x: 300.0,
                y: 433.0,
                width: 320.0,
                height: 327.0,
            };
            let sub = CardRect {
                x: 0.0,
                width: 300.0,
                ..main
            };
            assert_eq!(card_bounds(&[]), None);
            assert_eq!(
                card_bounds(&[main]),
                Some(Frame {
                    x: 300.0,
                    y: 433.0,
                    width: 320.0,
                    height: 327.0,
                })
            );
            assert_eq!(
                card_bounds(&[main, sub]),
                Some(Frame {
                    x: 0.0,
                    y: 433.0,
                    width: 620.0,
                    height: 327.0,
                })
            );
        }

        #[test]
        fn shadow_borders_do_not_clip_the_webview() {
            // a Windows window as seen: 620×327 outside, a client area of only 604×318
            let rect = outer_rect(
                Frame {
                    x: 1755.0,
                    y: 1002.0,
                    width: 620.0,
                    height: 327.0,
                },
                1.0,
                RECT {
                    left: 1755,
                    top: 1002,
                    right: 2375,
                    bottom: 1329,
                },
                RECT {
                    left: 0,
                    top: 0,
                    right: 604,
                    bottom: 318,
                },
                POINT { x: 1763, y: 1003 },
            );
            assert_eq!((rect.left, rect.top), (1747, 1001));
            assert_eq!((rect.right, rect.bottom), (2383, 1337));
            assert_eq!(rect.right - rect.left - 16, 620);
            assert_eq!(rect.bottom - rect.top - 9, 327);
        }

        #[test]
        fn scaled_submenu_expansion_keeps_the_client_right_and_bottom_fixed() {
            // a second screen on the left can have negative coordinates; at 125% and 150% the client area is still
            // the anchor, and the borders are not scaled twice
            for (scale, border) in [(1.25, 10), (1.5, 12)] {
                let outer = RECT {
                    left: -1000,
                    top: 100,
                    right: 0,
                    bottom: 800,
                };
                let client = RECT {
                    left: 0,
                    top: 0,
                    right: 1000 - border * 2,
                    bottom: 699 - border,
                };
                let origin = POINT {
                    x: -1000 + border,
                    y: 101,
                };
                let collapsed = outer_rect(
                    Frame {
                        x: -500.0,
                        y: 373.0,
                        width: 320.0,
                        height: 327.0,
                    },
                    scale,
                    outer,
                    client,
                    origin,
                );
                let expanded = outer_rect(
                    Frame {
                        x: -800.0,
                        y: 300.0,
                        width: 620.0,
                        height: 400.0,
                    },
                    scale,
                    outer,
                    client,
                    origin,
                );
                assert_eq!(collapsed.right, expanded.right);
                // each height is rounded on its own: they may differ by one physical pixel
                assert!((collapsed.bottom - expanded.bottom).abs() <= 1);
                assert_eq!(
                    expanded.right - expanded.left - border * 2,
                    (620.0 * scale) as i32
                );
                assert_eq!(
                    expanded.bottom - expanded.top - border - 1,
                    (400.0 * scale) as i32
                );
            }
        }
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod platform {
    use tauri::{PhysicalPosition, PhysicalSize, WebviewWindow};

    use super::{style, CardRect, Frame};

    pub fn glass() -> &'static str {
        style::GLASS
    }

    pub fn init(_window: &WebviewWindow) {}

    pub fn apply(window: &WebviewWindow, frame: Option<Frame>, scale: f64, _cards: Vec<CardRect>) {
        let Some(frame) = frame else {
            return;
        };
        let _ = window.set_size(PhysicalSize::new(
            (frame.width * scale).round() as u32,
            (frame.height * scale).round() as u32,
        ));
        let _ = window.set_position(PhysicalPosition::new(
            (frame.x * scale).round() as i32,
            (frame.y * scale).round() as i32,
        ));
    }

    /// GTK's theme is the whole app's: the panel follows only the page's own colours.
    pub fn set_dark(_window: &WebviewWindow, _dark: Option<bool>) {}
}

/// What `tray_panel_state` answers: the panel's words, and the tray's state.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayPanelState {
    pub texts: PanelTexts,
    #[serde(flatten)]
    pub model: crate::tray::PanelModel,
}

/// The panel's state, from the quota cache only: nothing is asked of anyone while the panel reads it.
pub fn state(cache: Option<&UsageCache>) -> TrayPanelState {
    TrayPanelState {
        texts: PanelTexts::current(),
        model: crate::tray::collect_panel_model(cache),
    }
}

/// Where this showing goes. Asked once as the page mounts: the first time, the window is new and the show event may
/// have come before the page listened. A page slower than `REVEAL_FALLBACK` finds the window already shown (and no
/// reveal pending); it gets this showing's placement too, or the panel stays empty.
pub fn placement(app: &AppHandle) -> Option<PanelPlacement> {
    let visible = panel_window(app).is_some_and(|window| window.is_visible().unwrap_or(false));
    if !PENDING_REVEAL.load(Ordering::Acquire) && !visible {
        return None;
    }
    lock(&ANCHOR)
        .as_ref()
        .map(|anchor| anchor.placement.clone())
}

/// What the page reports once it has laid itself out.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PanelLayout {
    pub seq: u64,
    pub width: f64,
    pub height: f64,
    /// The main card's left edge in the window.
    pub offset_x: f64,
    /// The window's top edge, from the edge at the icon.
    pub offset_y: f64,
    pub cards: Vec<CardRect>,
    /// The page's theme, dark or light; none when it follows the system.
    pub dark: Option<bool>,
}

/// The page has laid itself out: the window and its glass are placed, and a showing not yet shown shows.
pub fn layout(app: &AppHandle, layout: PanelLayout) {
    let Some(anchor) = lock(&ANCHOR).clone() else {
        return;
    };
    if layout.seq != anchor.placement.seq || layout.width <= 0.0 || layout.height <= 0.0 {
        return;
    }
    let Some(window) = panel_window(app) else {
        return;
    };
    {
        let mut applied = lock(&APPLIED_DARK);
        if *applied != Some(layout.dark) {
            *applied = Some(layout.dark);
            platform::set_dark(&window, layout.dark);
        }
    }
    let frame = Frame {
        x: anchor.x - layout.offset_x,
        y: anchor.y + layout.offset_y,
        width: layout.width,
        height: layout.height,
    };
    let move_window = {
        let mut applied = lock(&APPLIED_FRAME);
        let changed = *applied != Some(frame);
        *applied = Some(frame);
        changed
    };
    platform::apply(
        &window,
        move_window.then_some(frame),
        anchor.scale,
        layout.cards,
    );
    #[cfg(not(target_os = "windows"))]
    reveal(&window);
}

/// A row of the panel was clicked: the panel hides, and the row does what the native menu's row with its id does.
pub fn action(app: &AppHandle, id: &str) {
    hide_panel(app);
    crate::tray::handle_tray_menu_event(app, id);
}

#[cfg(test)]
mod tests {
    use super::*;

    const WORK: Area = Area {
        left: 0.0,
        top: 25.0,
        right: 1440.0,
        bottom: 900.0,
    };

    #[test]
    fn menu_bar_icon_opens_downward_and_flips_submenu_left_near_the_right_edge() {
        let (x, y, placement) = place((1300.0, 0.0, 22.0, 24.0), WORK, 1, 1.0);
        assert_eq!(placement.edge, "top");
        assert_eq!(y, 24.0 + ICON_GAP);
        assert_eq!(x, WORK.right - SCREEN_MARGIN - MAIN_WIDTH);
        assert_eq!(placement.side, "left");
    }

    #[test]
    fn icon_on_the_left_expands_submenu_to_the_right() {
        let (x, _, placement) = place((200.0, 0.0, 22.0, 24.0), WORK, 1, 1.0);
        assert_eq!(x, 200.0 + 11.0 - MAIN_WIDTH / 2.0);
        assert_eq!(placement.side, "right");
    }

    #[test]
    fn bottom_taskbar_icon_opens_upward() {
        let work = Area {
            left: 0.0,
            top: 0.0,
            right: 1920.0,
            bottom: 1032.0,
        };
        let (_, y, placement) = place((1700.0, 1040.0, 24.0, 40.0), work, 1, 1.0);
        assert_eq!(placement.edge, "bottom");
        assert_eq!(y, work.bottom);
        assert_eq!(placement.bounds_top, SCREEN_MARGIN - y);
    }

    /// A Windows taskbar on any edge (Windows 10 lets it be put on each; the work area is the screen without it): the
    /// panel opens beside the icon, inside the work area, at any scale.
    #[test]
    fn a_taskbar_on_any_edge_has_the_panel_beside_its_icon() {
        for scale in [1.0, 1.25, 1.5, 2.0] {
            let (w, h, bar) = (1920.0 / scale, 1080.0 / scale, 62.0 / scale);
            let icon = 32.0 / scale;
            let inside = |x: f64, y: f64, p: &PanelPlacement, work: Area| {
                let (left, right) = if p.side == "left" {
                    (x - p.gap - p.sub_width, x + p.main_width)
                } else {
                    (x, x + p.main_width + p.gap + p.sub_width)
                };
                assert!(left >= work.left + SCREEN_MARGIN - 0.001, "{scale}: {left}");
                assert!(
                    right <= work.right - SCREEN_MARGIN + 0.001,
                    "{scale}: {right}"
                );
                assert!(
                    y >= work.top - 0.001 && y <= work.bottom + 0.001,
                    "{scale}: {y}"
                );
            };
            // on the left, its icons near the bottom: beside the bar, opening upward from the icon
            let work = Area {
                left: bar,
                top: 0.0,
                right: w,
                bottom: h,
            };
            let (x, y, p) = place((bar / 4.0, h - 3.0 * icon, icon, icon), work, 1, scale);
            assert_eq!(
                (p.edge, x),
                ("bottom", work.left + SCREEN_MARGIN),
                "{scale}"
            );
            assert!(y <= h - 3.0 * icon);
            inside(x, y, &p, work);
            // on the right: beside the bar, the second card to the left
            let work = Area {
                left: 0.0,
                top: 0.0,
                right: w - bar,
                bottom: h,
            };
            let (x, y, p) = place(
                (w - bar + bar / 4.0, h - 3.0 * icon, icon, icon),
                work,
                1,
                scale,
            );
            assert_eq!((p.edge, p.side), ("bottom", "left"), "{scale}");
            assert_eq!(x, work.right - SCREEN_MARGIN - p.main_width);
            inside(x, y, &p, work);
            // on the top: below the bar, opening downward
            let work = Area {
                left: 0.0,
                top: bar,
                right: w,
                bottom: h,
            };
            let (x, y, p) = place((w - 6.0 * icon, bar / 4.0, icon, icon), work, 1, scale);
            assert_eq!(p.edge, "top", "{scale}");
            assert!(y >= work.top);
            inside(x, y, &p, work);
        }
    }

    #[test]
    fn both_columns_fit_scaled_work_areas_including_negative_monitor_coordinates() {
        for (width, height) in [(1280.0, 720.0), (1366.0, 768.0), (2560.0, 1440.0)] {
            for scale in [1.0, 1.25, 1.5, 2.0, 2.5, 3.0] {
                for physical_left in [0.0, -width] {
                    let work = Area {
                        left: physical_left / scale,
                        top: 0.0,
                        right: (physical_left + width) / scale,
                        bottom: (height - 48.0) / scale,
                    };
                    // icons on the left, in the middle and on the right all leave room for both columns
                    for fraction in [0.1, 0.5, 0.95] {
                        let (x, y, p) = place(
                            (
                                work.left + (work.right - work.left) * fraction,
                                height / scale - 40.0 / scale,
                                24.0 / scale,
                                40.0 / scale,
                            ),
                            work,
                            1,
                            scale,
                        );
                        let (left, right) = if p.side == "left" {
                            (x - p.gap - p.sub_width, x + p.main_width)
                        } else {
                            (x, x + p.main_width + p.gap + p.sub_width)
                        };
                        assert!(left >= work.left + SCREEN_MARGIN - 0.001);
                        assert!(right <= work.right - SCREEN_MARGIN + 0.001);
                        assert!(y <= work.bottom);
                        assert_eq!(p.scale_factor, scale);
                    }
                }
            }
        }
    }
}
