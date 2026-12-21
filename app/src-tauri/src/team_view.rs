//! The Team tab shows the site's own team space pages: a webview of the site, laid over the part of the main window
//! the tab gives it, signed in as the person the app signed in as (the session it keeps goes in as the site's own
//! cookie). What the pages do there is what they do in a browser; the app only keeps them on the site:
//! - links to anywhere else open in the system browser;
//! - a window the pages open (a file to preview, a page in a new tab) opens as an app window of the same site;
//! - downloads go to the Downloads folder, and the tab says where;
//! - a page that would sign in (the site's `/login`) means the session ended: the tab goes back to signing in.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::webview::{Cookie, DownloadEvent, NewWindowResponse, PageLoadEvent};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Rect, Url, WebviewBuilder, WebviewUrl};
use tauri_plugin_opener::OpenerExt;

/// The label of the webview laid over the Team tab
pub const LABEL: &str = "team-site";
const COOKIE: &str = "ss_session";

/// Where on the main window the tab shows the pages, in the window's logical pixels
#[derive(Debug, Clone, Copy, serde::Deserialize)]
pub struct Bounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Bounds {
    fn rect(self) -> Rect {
        Rect {
            position: LogicalPosition::new(self.x, self.y).into(),
            size: LogicalSize::new(self.width.max(1.0), self.height.max(1.0)).into(),
        }
    }
}

/// What the tab hears from the pages: where they are, and when they stop being signed in
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Heard {
    /// A page started or finished loading
    Page { url: String, loading: bool },
    /// The site asked the person to sign in: the session the app kept has ended
    SignedOut,
    /// A download started, or ended in the Downloads folder
    Download { name: String, path: String, done: bool, ok: bool },
    /// A team file was opened on this computer (`shoal://v1/team-file`), or could not be (`error`)
    File { name: String, error: Option<String> },
}

const EVENT: &str = "team-view";

fn tell(app: &AppHandle, heard: Heard) {
    let _ = app.emit_to("main", EVENT, heard);
}

/// Whether the pages go to an address themselves: the site's own, and what the pages make themselves (`about:`,
/// `blob:`, `data:`). Anything else is left to `leave`.
fn stays(url: &Url, site: &Url) -> bool {
    match url.scheme() {
        "http" | "https" => url.origin() == site.origin(),
        "about" | "blob" | "data" => true,
        _ => false,
    }
}

/// The page a site sends a person to sign in at, which in the app means the session it kept ended
fn signs_in(url: &Url, site: &Url) -> bool {
    url.origin() == site.origin() && (url.path() == "/login" || url.path() == "/desktop/login")
}

/// The site's address and the session the app is signed in with there
fn signed_in() -> Result<(Url, String), String> {
    let (site, session) = shoal_link::commands::shoal_person_session().ok_or("Sign in first.")?;
    Ok((Url::parse(&site).map_err(|e| e.to_string())?, session))
}

/// The page the tab opens at: a path on the site, as the pages link it
fn page(site: &Url, path: &str) -> Result<Url, String> {
    if !path.starts_with('/') || path.starts_with("//") {
        return Err("A page on the site starts with one /.".into());
    }
    site.join(path).map_err(|e| e.to_string())
}

/// The session as the site's own cookie: what its sign-in would have set in a browser
fn cookie(site: &Url, session: &str) -> Cookie<'static> {
    let mut c = Cookie::new(COOKIE, session.to_string());
    c.set_domain(site.host_str().unwrap_or_default().to_string());
    c.set_path("/");
    c.set_http_only(true);
    c.set_same_site(tauri::webview::cookie::SameSite::Lax);
    c.set_secure(site.scheme() == "https");
    c
}

/// How the app looks, for the pages to look the same: its language and theme (`light`, `dark` or `system`).
#[derive(Debug, Clone, Deserialize)]
pub struct Look {
    pub lang: String,
    pub theme: String,
}

/// The site's own `lang` and `theme` cookies for the app's look, as the switches on its pages write them: the site
/// speaks Chinese or English, and a theme that follows the system is no `theme` cookie (the second is then to go).
fn look_cookies(site: &Url, look: &Look) -> (Cookie<'static>, Cookie<'static>, bool) {
    let make = |name: &'static str, value: &str| {
        let mut c = Cookie::new(name, value.to_string());
        c.set_domain(site.host_str().unwrap_or_default().to_string());
        c.set_path("/");
        c.set_same_site(tauri::webview::cookie::SameSite::Lax);
        c.set_max_age(tauri::webview::cookie::time::Duration::days(365));
        c
    };
    let lang = if look.lang.to_ascii_lowercase().starts_with("zh") { "zh" } else { "en" };
    let theme = matches!(look.theme.as_str(), "light" | "dark");
    (make("lang", lang), make("theme", if theme { &look.theme } else { "" }), theme)
}

/// The cookie that tells the site its pages are in the app's own view (`workbench=1`): they then offer what only the
/// app does, such as handing a message to one of the person's agents here. It says where the page is shown, nothing
/// more, and goes with the site's own cookies alone.
fn workbench_cookie(site: &Url) -> Cookie<'static> {
    let mut c = Cookie::new("workbench", "1");
    c.set_domain(site.host_str().unwrap_or_default().to_string());
    c.set_path("/");
    c.set_same_site(tauri::webview::cookie::SameSite::Lax);
    c
}

fn set_look(view: &tauri::Webview, site: &Url, look: &Look) -> Result<(), String> {
    let (lang, theme, keep) = look_cookies(site, look);
    view.set_cookie(workbench_cookie(site)).map_err(|e| e.to_string())?;
    view.set_cookie(lang).map_err(|e| e.to_string())?;
    if keep {
        view.set_cookie(theme).map_err(|e| e.to_string())
    } else {
        view.delete_cookie(theme).map_err(|e| e.to_string())
    }
}

/// A name in the Downloads folder no file has yet: `notes.md`, then `notes (1).md`, ...
fn free(dir: &std::path::Path, name: &str) -> PathBuf {
    let first = dir.join(name);
    if !first.exists() {
        return first;
    }
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => (&name[..i], &name[i..]),
        _ => (name, ""),
    };
    (1..)
        .map(|n| dir.join(format!("{stem} ({n}){ext}")))
        .find(|p| !p.exists())
        .unwrap()
}

/// The file name a download goes by: the last part of its address, or `download`
fn named(url: &Url) -> String {
    let last = url.path_segments().and_then(|mut s| s.next_back()).unwrap_or_default();
    let name = decoded(last);
    let name = name.replace(['/', '\\'], "_");
    if name.trim().is_empty() || name == "." || name == ".." { "download".into() } else { name }
}

/// `%E6%B8%85` as the bytes it stands for; what is not valid UTF-8 after it is replaced
fn decoded(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let hex = |c: u8| (c as char).to_digit(16);
        match (b[i], b.get(i + 1).copied().and_then(hex), b.get(i + 2).copied().and_then(hex)) {
            (b'%', Some(h), Some(l)) => {
                out.push((h * 16 + l) as u8);
                i += 3;
            }
            (c, _, _) => {
                out.push(c);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Downloads under way, where each one's address is going, and the file the last one left
#[derive(Default)]
pub struct Downloads {
    going: Mutex<HashMap<String, PathBuf>>,
    last: Mutex<Option<PathBuf>>,
}

static OPENED: AtomicU32 = AtomicU32::new(0);

/// The session the pages were last given: a new one (the person signed in again) reaches pages already open
static GIVEN: Mutex<Option<String>> = Mutex::new(None);

/// Whether the pages have shown their first page yet, and whether the tab wants them showing. Until the first page has
/// loaded they stay hidden, and the tab's shore shows where a white page would; then they show, if still wanted.
static READY: AtomicBool = AtomicBool::new(false);
static WANTED: AtomicBool = AtomicBool::new(false);
/** Which making of the pages a wait below belongs to: one from before a sign-out leaves the next ones alone */
static MADE: AtomicU32 = AtomicU32::new(0);
/// How long the pages may take with their first page before they show anyway: a page that never finishes (the site
/// down, the network gone) is better seen, with the header's reload, than an endless wait.
const FIRST_PAGE: std::time::Duration = std::time::Duration::from_secs(20);

/// The first page has loaded, or the wait for it is over: the pages show if the tab still wants them, and the tab
/// hears so (its shore stops saying it is opening).
fn first_page_done(app: &AppHandle) {
    if READY.swap(true, Ordering::SeqCst) {
        return;
    }
    let Some(view) = app.get_webview(LABEL) else { return };
    if WANTED.load(Ordering::SeqCst) {
        let _ = view.show();
    }
    if let Ok(url) = view.url() {
        tell(app, Heard::Page { url: url.to_string(), loading: false });
    }
}

/// A team file the pages link to open here: read from the site, written to the app's folder, and opened in its
/// program (a document) or shown in Finder (anything else). The tab is told either way.
fn open_here(app: &AppHandle, url: &Url) {
    let (app, url) = (app.clone(), url.to_string());
    tauri::async_runtime::spawn(async move {
        let Some(opened) = shoal_link::commands::shoal_team_file_open(&url).await else {
            return;
        };
        let name = url::Url::parse(&url)
            .ok()
            .and_then(|u| u.query_pairs().find(|(k, _)| k == "name").map(|(_, v)| v.into_owned()))
            .unwrap_or_default();
        let shown = opened.and_then(|o| {
            if o.document {
                app.opener().open_path(o.path.to_string_lossy(), None::<&str>).map_err(|e| e.to_string())
            } else {
                tauri_plugin_opener::reveal_item_in_dir(&o.path).map_err(|e| e.to_string())
            }
        });
        tell(&app, Heard::File { name, error: shown.err() });
    });
}

/// An address the pages leave for. A `shoal://` link is the app's own (a team file, a message handed to an agent, a
/// task sent), taken here as one from outside is, which only opens its confirmation; a web page, a mail or a call opens
/// in the system's program for it; anything else (`file:`, another program's scheme) goes nowhere.
fn leave(app: &AppHandle, url: &Url) {
    match url.scheme() {
        "shoal" if url.host_str() == Some("v1") && url.path() == "/team-file" => open_here(app, url),
        "shoal" => {
            crate::deeplink::handle_url(app, url.as_str(), false, "the team pages");
        }
        "http" | "https" | "mailto" | "tel" => {
            let _ = app.opener().open_url(url.as_str(), None::<&str>);
        }
        other => log::info!("team view: a link to a {other}: address is not followed"),
    }
}

fn build(app: &AppHandle, site: Url, session: String, at: Url, bounds: Bounds, look: &Look) -> Result<(), String> {
    let window = app.get_window("main").ok_or("The app's window is not open.")?;
    let (nav_app, nav_site) = (app.clone(), site.clone());
    let (load_app, load_site) = (app.clone(), site.clone());
    let (win_app, win_site) = (app.clone(), site.clone());
    let dl_app = app.clone();
    // files dragged from Finder go to the pages, which take them as a browser's would (the composer, team files)
    let builder = WebviewBuilder::new(LABEL, WebviewUrl::External("about:blank".parse().unwrap()))
        .disable_drag_drop_handler()
        .on_navigation(move |url| {
            if signs_in(url, &nav_site) {
                tell(&nav_app, Heard::SignedOut);
                return false;
            }
            if stays(url, &nav_site) {
                return true;
            }
            leave(&nav_app, url);
            false
        })
        .on_page_load(move |_, load| {
            let url = load.url();
            if url.scheme() == "about" {
                return;
            }
            let loading = matches!(load.event(), PageLoadEvent::Started);
            if !loading && !READY.load(Ordering::SeqCst) {
                // shown before this page's own word goes out, so the tab hears of a page that is there
                READY.store(true, Ordering::SeqCst);
                if WANTED.load(Ordering::SeqCst) {
                    if let Some(view) = load_app.get_webview(LABEL) {
                        let _ = view.show();
                    }
                }
            }
            if !loading && signs_in(url, &load_site) {
                tell(&load_app, Heard::SignedOut);
            }
            tell(&load_app, Heard::Page { url: url.to_string(), loading });
        })
        .on_new_window(move |url, features| {
            if !stays(&url, &win_site) {
                leave(&win_app, &url);
                return NewWindowResponse::Deny;
            }
            let label = format!("team-site-{}", OPENED.fetch_add(1, Ordering::Relaxed));
            let link_app = win_app.clone();
            let link_site = win_site.clone();
            match tauri::WebviewWindowBuilder::new(&win_app, label, WebviewUrl::External("about:blank".parse().unwrap()))
                .window_features(features)
                .title(url.as_str())
                .on_document_title_changed(|w, title| {
                    let _ = w.set_title(&title);
                })
                .on_navigation(move |u| {
                    if stays(u, &link_site) {
                        return true;
                    }
                    leave(&link_app, u);
                    false
                })
                .build()
            {
                Ok(window) => NewWindowResponse::Create { window },
                Err(e) => {
                    log::warn!("team view: could not open a window for {url}: {e}");
                    NewWindowResponse::Deny
                }
            }
        })
        .on_download(move |_, event| {
            let downloads = dl_app.state::<Downloads>();
            match event {
                DownloadEvent::Requested { url, destination } => {
                    let Some(dir) = dl_app.path().download_dir().ok() else { return false };
                    // a home without one (a new account, a test's) gets it, as a browser would
                    if std::fs::create_dir_all(&dir).is_err() {
                        return false;
                    }
                    // the name WebKit suggests, when it has one, else the address's
                    let name = destination
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .filter(|n| !n.is_empty())
                        .unwrap_or_else(|| named(&url));
                    let to = free(&dir, &name);
                    *destination = to.clone();
                    downloads.going.lock().unwrap().insert(url.to_string(), to.clone());
                    tell(&dl_app, Heard::Download { name, path: to.to_string_lossy().into_owned(), done: false, ok: true });
                    true
                }
                DownloadEvent::Finished { url, path, success } => {
                    let to = downloads.going.lock().unwrap().remove(url.as_str()).or(path).unwrap_or_default();
                    if success {
                        *downloads.last.lock().unwrap() = Some(to.clone());
                    }
                    if success {
                        shoal_link::team_files::quarantine(&to);
                    }
                    let name = to.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                    tell(&dl_app, Heard::Download { name, path: to.to_string_lossy().into_owned(), done: true, ok: success });
                    true
                }
                _ => true,
            }
        });
    let rect = bounds.rect();
    let view = window.add_child(builder, rect.position, rect.size).map_err(|e| e.to_string())?;
    READY.store(false, Ordering::SeqCst);
    WANTED.store(true, Ordering::SeqCst);
    view.hide().map_err(|e| e.to_string())?;
    let made = MADE.fetch_add(1, Ordering::SeqCst) + 1;
    let wait_app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(FIRST_PAGE).await;
        if MADE.load(Ordering::SeqCst) == made {
            first_page_done(&wait_app);
        }
    });
    view.set_cookie(cookie(&site, &session)).map_err(|e| e.to_string())?;
    *GIVEN.lock().unwrap() = Some(session);
    set_look(&view, &site, look)?;
    view.navigate(at).map_err(|e| e.to_string())
}

/// `team_view_show`: the pages over the tab's part of the window, made the first time; at `path` when one is given.
/// Answers whether they have shown their first page, which the tab may not have heard if it was not yet listening.
#[tauri::command]
pub async fn team_view_show(app: AppHandle, bounds: Bounds, path: Option<String>, look: Look) -> Result<bool, String> {
    let (site, session) = signed_in()?;
    if let Some(view) = app.get_webview(LABEL) {
        let fresh = GIVEN.lock().unwrap().as_deref() != Some(session.as_str());
        if fresh {
            view.set_cookie(cookie(&site, &session)).map_err(|e| e.to_string())?;
            *GIVEN.lock().unwrap() = Some(session);
        }
        view.set_bounds(bounds.rect()).map_err(|e| e.to_string())?;
        WANTED.store(true, Ordering::SeqCst);
        if READY.load(Ordering::SeqCst) {
            view.show().map_err(|e| e.to_string())?;
        }
        match path {
            Some(path) => view.navigate(page(&site, &path)?).map_err(|e| e.to_string())?,
            None if fresh => view.reload().map_err(|e| e.to_string())?,
            None => {}
        }
        return Ok(READY.load(Ordering::SeqCst));
    }
    let at = page(&site, path.as_deref().unwrap_or("/spaces"))?;
    build(&app, site, session, at, bounds, &look).map(|()| false)
}

/// `team_view_look`: the app's language or theme changed; the pages take it and show again.
#[tauri::command]
pub fn team_view_look(app: AppHandle, look: Look) -> Result<(), String> {
    let Some(view) = app.get_webview(LABEL) else { return Ok(()) };
    let (site, _) = signed_in()?;
    set_look(&view, &site, &look)?;
    view.reload().map_err(|e| e.to_string())
}

/// `team_view_bounds`: the tab's part of the window moved or changed size.
#[tauri::command]
pub fn team_view_bounds(app: AppHandle, bounds: Bounds) -> Result<(), String> {
    match app.get_webview(LABEL) {
        Some(view) => view.set_bounds(bounds.rect()).map_err(|e| e.to_string()),
        None => Ok(()),
    }
}

/// `team_view_hide`: the tab is not showing, or something of the app's is over it.
#[tauri::command]
pub fn team_view_hide(app: AppHandle) -> Result<(), String> {
    WANTED.store(false, Ordering::SeqCst);
    let Some(view) = app.get_webview(LABEL) else {
        return Ok(());
    };
    view.hide().map_err(|e| e.to_string())
}

/// `team_view_go`: a page of the site, or `back` / `forward` / `reload`.
#[tauri::command]
pub fn team_view_go(app: AppHandle, to: String) -> Result<(), String> {
    let view = app.get_webview(LABEL).ok_or("The team pages are not open.")?;
    match to.as_str() {
        "reload" => view.reload().map_err(|e| e.to_string()),
        "back" => view.eval("history.back()").map_err(|e| e.to_string()),
        "forward" => view.eval("history.forward()").map_err(|e| e.to_string()),
        path => {
            let (site, _) = signed_in()?;
            view.navigate(page(&site, path)?).map_err(|e| e.to_string())
        }
    }
}

/// `team_view_url`: the page the tab shows, for opening it in the browser.
#[tauri::command]
pub fn team_view_url(app: AppHandle) -> Option<String> {
    app.get_webview(LABEL).and_then(|v| v.url().ok()).map(|u| u.to_string())
}

/// `team_view_reveal`: the file the last download left, shown in Finder (only that file: the page names no path).
#[tauri::command]
pub fn team_view_reveal(downloads: tauri::State<'_, Downloads>) -> Result<(), String> {
    let last = downloads.last.lock().unwrap().clone().ok_or("Nothing was downloaded yet.")?;
    tauri_plugin_opener::reveal_item_in_dir(&last).map_err(|e| e.to_string())
}

/// `team_view_close`: the person signed out: the pages and their cookie go, and the windows they opened.
#[tauri::command]
pub fn team_view_close(app: AppHandle) -> Result<(), String> {
    MADE.fetch_add(1, Ordering::SeqCst);
    READY.store(false, Ordering::SeqCst);
    WANTED.store(false, Ordering::SeqCst);
    if let Some(view) = app.get_webview(LABEL) {
        if let Ok(cookies) = view.cookies() {
            for c in cookies.into_iter().filter(|c| c.name() == COOKIE) {
                let _ = view.delete_cookie(c);
            }
        }
        view.close().map_err(|e| e.to_string())?;
    }
    *GIVEN.lock().unwrap() = None;
    for (label, w) in app.webview_windows() {
        if label.starts_with("team-site-") {
            let _ = w.close();
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(s: &str) -> Url {
        Url::parse(s).unwrap()
    }

    #[test]
    fn the_pages_stay_on_the_site_and_what_they_make_themselves() {
        let site = url("https://shoal.club");
        assert!(stays(&url("https://shoal.club/spaces/lab/chat"), &site));
        assert!(stays(&url("about:blank"), &site));
        assert!(stays(&url("blob:https://shoal.club/1f"), &site));
        assert!(!stays(&url("mailto:ada@example.com"), &site), "a mail goes to the mail program");
        assert!(!stays(&url("file:///etc/hosts"), &site));
        assert!(!stays(&url("https://github.com/ada/tsp"), &site));
        assert!(!stays(&url("http://shoal.club/spaces"), &site), "another scheme is another origin");
        assert!(!stays(&url("https://shoal.club.evil.example/"), &site));
        assert!(!stays(&url("shoal://v1/team?site=https%3A%2F%2Fshoal.club&space=lab&group=4&message=17"), &site), "the app takes its own links");
    }

    #[test]
    fn the_sites_sign_in_page_means_the_session_ended() {
        let site = url("http://127.0.0.1:3111");
        assert!(signs_in(&url("http://127.0.0.1:3111/login?next=/spaces"), &site));
        assert!(!signs_in(&url("http://127.0.0.1:3111/spaces/lab/chat"), &site));
        assert!(!signs_in(&url("https://example.com/login"), &site));
    }

    #[test]
    fn a_page_is_a_path_on_the_site() {
        let site = url("https://shoal.club");
        assert_eq!(page(&site, "/spaces/lab/chat?x=1#m").unwrap().as_str(), "https://shoal.club/spaces/lab/chat?x=1#m");
        assert!(page(&site, "//evil.example/x").is_err());
        assert!(page(&site, "https://evil.example/").is_err());
    }

    #[test]
    fn the_session_goes_in_as_the_sites_own_cookie() {
        let c = cookie(&url("https://shoal.club"), "s3cr3t");
        assert_eq!((c.name(), c.value(), c.path(), c.domain()), ("ss_session", "s3cr3t", Some("/"), Some("shoal.club")));
        assert_eq!((c.http_only(), c.secure()), (Some(true), Some(true)));
        assert_eq!(cookie(&url("http://127.0.0.1:3111"), "s").secure(), Some(false));
    }

    #[test]
    fn the_pages_take_the_apps_language_and_theme_as_the_sites_own_cookies() {
        let site = url("http://127.0.0.1:3111");
        let (lang, theme, keep) = look_cookies(&site, &Look { lang: "zh-CN".into(), theme: "dark".into() });
        assert_eq!((lang.name(), lang.value(), lang.path(), lang.domain()), ("lang", "zh", Some("/"), Some("127.0.0.1")));
        assert_eq!((theme.name(), theme.value(), keep), ("theme", "dark", true));
        assert_eq!(lang.http_only(), None, "the site's own switches read and write them");
        let (lang, _, keep) = look_cookies(&site, &Look { lang: "ja".into(), theme: "system".into() });
        assert_eq!((lang.value(), keep), ("en", false), "the site has English and Chinese; a theme that follows the system is no cookie");
    }

    #[test]
    fn a_download_takes_a_name_no_file_has() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(free(dir.path(), "notes.md"), dir.path().join("notes.md"));
        std::fs::write(dir.path().join("notes.md"), "").unwrap();
        std::fs::write(dir.path().join("notes (1).md"), "").unwrap();
        assert_eq!(free(dir.path(), "notes.md"), dir.path().join("notes (2).md"));
        assert_eq!(named(&url("https://s/api/spaces/lab/team-files/%E6%B8%85%E5%8D%95.md")), "清单.md");
        assert_eq!(named(&url("https://s/")), "download");
    }
}
