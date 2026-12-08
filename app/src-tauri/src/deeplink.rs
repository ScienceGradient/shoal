//! Links from outside: the `shoal://` links the site's pages make. A link can come before the page is there to take
//! it (a cold start), so the newest one is kept here and the page is told with `deeplink-pending`. The page reads it
//! when it mounts and on every notice (`peek_pending_deeplink`), and clears it by its number once it has shown it
//! (`ack_pending_deeplink`). A read does not clear it: a page torn down between reading and showing reads it again.
//!
//! Which task links are good is the Shoal link's to say (`set_validator`). Until it is set, a task link
//! (`shoal://v1/send?…`, `shoal://v1/run?…`) is held as it came. Every other link is refused with the reason the old
//! app gave for it.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, OnceLock};

use serde::Serialize;
use serde_json::{json, Value};
use shoal_base::error::AppError;
use tauri::{AppHandle, Emitter};
use tauri_plugin_deep_link::DeepLinkExt;

use crate::startup::url_for_log;

/// What a task link asks for, as the page takes it (an object with its own `kind`: `{"kind": "send", "site",
/// "repository", "number", "client", "url", "hand", "say"}`, where `hand` is which of the site's three hand-overs
/// it is and `say` the person's own words), or what is wrong with it, in words the page shows. It is called on the
/// thread the link came on, which may be the main one: it must answer at once (read the link; never run a program
/// or go out to the network).
pub type Validator = fn(&str) -> Result<Value, String>;

/// The event that tells the page a link waits for it.
const DEEPLINK_PENDING: &str = "deeplink-pending";

/// A link for the page, with the number that acknowledges it and tells a repeat from a new one.
#[derive(Debug, Clone, Serialize)]
pub struct PendingDeepLinkEntry {
    pub id: u64,
    /// What the validator made of a task link, or `{"kind": "error", "url", "error"}`
    pub link: Value,
}

/// The newest link. A newer one replaces a link the page has not taken yet.
enum Newest {
    /// A task link that came before the validator was set
    Held(String),
    Pending(PendingDeepLinkEntry),
}

struct Store {
    validator: Option<Validator>,
    newest: Option<Newest>,
}

static STORE: Mutex<Store> = Mutex::new(Store {
    validator: None,
    newest: None,
});
static NEXT_PENDING_ID: AtomicU64 = AtomicU64::new(1);
/// The app, to tell the page of a held link once the validator is set
static APP: OnceLock<AppHandle> = OnceLock::new();
/// A link came with the app's start: the window starts in sight then, silent start or not
static STARTED_BY_LINK: AtomicBool = AtomicBool::new(false);

fn store() -> MutexGuard<'static, Store> {
    STORE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Sets the rule for task links. A task link held until now is answered by it, and the page is told.
pub fn set_validator(validator: Validator) {
    let answered = {
        let mut store = store();
        store.validator = Some(validator);
        match &store.newest {
            Some(Newest::Held(url)) => {
                let link = answer(url, validator(url));
                store.newest = Some(pending(link));
                true
            }
            _ => false,
        }
    };
    if answered {
        if let Some(app) = APP.get() {
            tell_the_page(app);
        }
    }
}

/// Whether a link came with the app's start (see `setup`).
pub fn started_by_link() -> bool {
    STARTED_BY_LINK.load(Ordering::Relaxed)
}

fn pending(link: Value) -> Newest {
    let id = NEXT_PENDING_ID.fetch_add(1, Ordering::Relaxed);
    Newest::Pending(PendingDeepLinkEntry { id, link })
}

fn answer(url: &str, said: Result<Value, String>) -> Value {
    said.unwrap_or_else(|error| {
        log::warn!("the link was refused: {error}");
        json!({ "kind": "error", "url": url, "error": error })
    })
}

/// The links the validator says yes or no to: `shoal://v1/send` and `shoal://v1/run`, with whatever they carry.
fn is_task_link(url: &str) -> bool {
    url::Url::parse(url).is_ok_and(|url| {
        url.scheme() == "shoal"
            && url.host_str() == Some("v1")
            && matches!(url.path(), "/send" | "/run")
    })
}

/// Why a link that is no task link is refused: what the old app's link parser said of it. The import links it went on
/// to read are gone, so no link gets further than these checks now.
fn refusal(url: &str) -> String {
    let why = match url::Url::parse(url) {
        Err(e) => format!("Invalid deep link URL: {e}"),
        Ok(url) => match (url.host_str(), url.path()) {
            (None, _) => "Missing version in URL host".to_string(),
            (Some(version), _) if version != "v1" => {
                format!("Unsupported protocol version: {version}")
            }
            (_, path) if path != "/import" => {
                format!("Invalid path: expected '/import', got '{path}'")
            }
            _ => match url.query_pairs().find(|(key, _)| key == "resource") {
                None => "Missing 'resource' parameter".to_string(),
                Some((_, resource)) => format!("Unsupported resource type: {resource}"),
            },
        },
    };
    AppError::InvalidInput(why).to_string()
}

/// Keeps a link as the newest: held, answered by the validator, or refused. True when the page has something new
/// to read.
fn receive(url: &str) -> bool {
    let mut store = store();
    if let Ok(link) = url::Url::parse(url) {
        if link.scheme() == "shoal"
            && link.host_str() == Some("v1")
            && link.path() == "/managed-task"
            && url.len() <= 262144
        {
            if let Some((_, draft)) = link.query_pairs().find(|(k, _)| k == "draft") {
                store.newest = Some(pending(json!({"kind":"order", "draft": draft})));
                return true;
            }
        }
    }
    if !is_task_link(url) {
        let link = answer(url, Err(refusal(url)));
        store.newest = Some(pending(link));
        return true;
    }
    match store.validator {
        Some(validator) => {
            let link = answer(url, validator(url));
            store.newest = Some(pending(link));
            true
        }
        None => {
            log::info!("a task link came before its rule was set: held until then");
            store.newest = Some(Newest::Held(url.to_string()));
            false
        }
    }
}

fn tell_the_page(app: &AppHandle) {
    if let Err(e) = app.emit(DEEPLINK_PENDING, ()) {
        log::error!("could not tell the page of a link: {e}");
    }
}

/// Takes a link that came from outside, and brings the window forward when asked. False when it is not a
/// `shoal://` link.
pub fn handle_url(app: &AppHandle, url: &str, bring_forward: bool, source: &str) -> bool {
    if !url.starts_with("shoal://") {
        return false;
    }
    log::info!("a link came from {source}: {}", url_for_log(url));
    if receive(url) {
        tell_the_page(app);
    }
    if bring_forward {
        crate::lifecycle::show_main_window(app);
    }
    true
}

/// The app was started again while it runs (or a link was opened from the command line on Windows and Linux): the
/// first link among the arguments is taken, and the window comes forward either way.
pub fn second_instance(app: &AppHandle, args: Vec<String>) {
    log::info!("the app was started again, with {} argument(s)", args.len());
    for (i, arg) in args.iter().enumerate() {
        log::debug!("  arg[{i}]: {}", url_for_log(arg));
    }
    if !args
        .iter()
        .any(|arg| handle_url(app, arg, false, "a second start"))
    {
        log::info!("no link among the arguments (on macOS links come through the system instead)");
    }
    crate::lifecycle::show_main_window(app);
}

/// At start: links that come while the app runs are taken from now on, and one the app was started with is taken
/// now. Each brings the window forward.
pub fn setup(app: &tauri::App) {
    let _ = APP.set(app.handle().clone());

    // Linux, and Windows in development, register the scheme themselves; elsewhere the installed app declares it
    #[cfg(target_os = "linux")]
    {
        use tauri::Manager;
        // the plugin writes its handler where an earlier start may have left one the person changed
        let registered = app.path().data_dir().is_ok_and(|d| {
            d.join("applications/shoal-workbench-handler.desktop")
                .exists()
        });
        if !registered {
            if let Err(e) = app.deep_link().register_all() {
                log::error!("could not register the shoal:// links: {e}");
            }
        }
    }
    #[cfg(all(debug_assertions, windows))]
    if let Err(e) = app.deep_link().register_all() {
        log::error!("could not register the shoal:// links: {e}");
    }

    let handle = app.handle().clone();
    app.deep_link().on_open_url(move |event| {
        let _ = event
            .urls()
            .iter()
            .any(|url| handle_url(&handle, url.as_str(), true, "the system"));
    });

    // A link a cold start came with may have arrived before the handler above: the plugin keeps it. Taken twice is
    // no harm, the store keeps the newest only.
    match app.deep_link().get_current() {
        Ok(Some(urls)) => {
            if urls
                .iter()
                .any(|url| handle_url(app.handle(), url.as_str(), true, "the start"))
            {
                STARTED_BY_LINK.store(true, Ordering::Relaxed);
            }
        }
        Ok(None) => {}
        Err(e) => log::warn!("could not read the link the app was started with: {e}"),
    }
}

/// The link waiting for the page; it stays until acknowledged.
#[tauri::command]
pub fn peek_pending_deeplink() -> Option<PendingDeepLinkEntry> {
    match &store().newest {
        Some(Newest::Pending(entry)) => Some(entry.clone()),
        _ => None,
    }
}

/// The page has shown the link with this number: it is cleared, unless a newer one came meanwhile.
#[tauri::command]
pub fn ack_pending_deeplink(id: u64) {
    let mut store = store();
    if matches!(&store.newest, Some(Newest::Pending(entry)) if entry.id == id) {
        store.newest = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reset() {
        let mut store = store();
        store.validator = None;
        store.newest = None;
    }

    fn send(url: &str) -> Result<Value, String> {
        if url.contains("issue=") {
            Ok(
                json!({ "kind": "send", "site": "https://shoal.club", "repository": "a/b", "number": 7 }),
            )
        } else {
            Err("The link names no issue".to_string())
        }
    }

    #[test]
    #[serial_test::serial]
    fn managed_link_opens_a_draft_only_on_the_supported_route() {
        reset();
        let url = "shoal://v1/managed-task?draft=%7B%22repeat%22%3Atrue%7D";
        assert!(receive(url));
        let entry = peek_pending_deeplink().unwrap();
        assert_eq!(
            serde_json::to_value(entry).unwrap()["link"],
            json!({"kind":"order","draft":"{\"repeat\":true}"})
        );
        for invalid in [url.replace("v1", "v2"), url.replace("draft=", "missing=")] {
            assert!(receive(&invalid));
            assert_eq!(
                serde_json::to_value(peek_pending_deeplink().unwrap()).unwrap()["link"]["kind"],
                "error"
            );
        }
    }

    /// Read without clearing, cleared only by the matching number: a page interrupted between reading and showing
    /// reads it again, and a late acknowledgement of an older link does not clear a newer one.
    #[test]
    #[serial_test::serial]
    fn test_pending_deeplink_survives_peek_and_clears_only_on_matching_ack() {
        reset();
        assert!(receive(
            "shoal://v1/import?resource=provider&app=claude&name=A"
        ));
        let first = peek_pending_deeplink().expect("pending link");
        let json = serde_json::to_value(&first).unwrap();
        assert_eq!(json["link"]["kind"], "error");
        assert!(json["link"]["url"].as_str().unwrap().contains("name=A"));
        assert_eq!(
            peek_pending_deeplink().map(|entry| entry.id),
            Some(first.id),
            "peek must not clear the link"
        );

        assert!(receive(
            "shoal://v1/import?resource=provider&app=claude&name=B"
        ));
        ack_pending_deeplink(first.id);
        let second = peek_pending_deeplink().expect("a stale ack must not clear the newer link");
        assert_ne!(second.id, first.id);

        ack_pending_deeplink(second.id);
        assert!(peek_pending_deeplink().is_none());
    }

    #[test]
    #[serial_test::serial]
    fn a_task_link_waits_for_its_rule_and_is_then_answered_by_it() {
        reset();
        assert!(!receive(
            "shoal://v1/send?site=https%3A%2F%2Fshoal.club&repo=a%2Fb&issue=7"
        ));
        assert!(peek_pending_deeplink().is_none(), "held, not shown");

        set_validator(send);
        let entry = peek_pending_deeplink().expect("answered once the rule is set");
        assert_eq!(entry.link["kind"], "send");
        assert_eq!(entry.link["number"], 7);

        // from now on at once, and what is wrong with a link is said in the rule's words
        assert!(receive(
            "shoal://v1/run?site=https%3A%2F%2Fshoal.club&task=a%2Fb"
        ));
        let refused = peek_pending_deeplink().unwrap();
        assert_eq!(refused.link["kind"], "error");
        assert_eq!(refused.link["error"], "The link names no issue");
        reset();
    }

    #[test]
    #[serial_test::serial]
    fn a_newer_link_replaces_one_still_held() {
        reset();
        receive("shoal://v1/send?repo=a%2Fb&issue=7");
        receive("shoal://v2/send?repo=a%2Fb&issue=7");
        set_validator(send);
        let entry = peek_pending_deeplink().unwrap();
        assert_eq!(entry.link["kind"], "error", "the held link was replaced");
        reset();
    }

    #[test]
    fn only_send_and_run_links_are_task_links() {
        assert!(is_task_link("shoal://v1/send?repo=a%2Fb&issue=1"));
        assert!(is_task_link("shoal://v1/run?task=a%2Fb%231"));
        assert!(is_task_link("shoal://v1/send"));
        for other in [
            "shoal://v2/send?repo=a%2Fb&issue=1",
            "shoal://v1/import?resource=provider",
            "shoal://v1/sendx",
            "shoal://v1",
            "https://v1/send",
        ] {
            assert!(!is_task_link(other), "{other}");
        }
    }

    #[test]
    fn test_parse_unsupported_version() {
        assert!(
            refusal("shoal://v2/import?resource=provider&app=claude&name=Test")
                .contains("Unsupported protocol version")
        );
    }

    #[test]
    fn every_other_link_is_refused_in_the_old_parser_s_words() {
        assert_eq!(
            refusal("shoal://v1/open?x=1"),
            AppError::InvalidInput("Invalid path: expected '/import', got '/open'".into())
                .to_string()
        );
        assert!(refusal("shoal://v1/import").contains("Missing 'resource' parameter"));
        assert!(
            refusal("shoal://v1/import?resource=provider&app=claude&name=Test")
                .contains("Unsupported resource type: provider")
        );
        assert!(refusal("shoal://v1/import?resource=skill")
            .contains("Unsupported resource type: skill"));
    }
}
