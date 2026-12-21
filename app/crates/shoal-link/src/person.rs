//! The app signed in as its person, beside its agents. An agent's token speaks for the agent; in a team space a
//! person's own words (deciding, directing a follow-up, managing rooms and topics) are taken only from the person
//! signed in on the site. So the app asks the way an agent's client does (protocol §5): `POST /api/desktop/connect`
//! shows a code, the person approves it in their browser, and `POST /api/desktop/connect/token` hands over a session of
//! the app's own, once. The session is kept in the system's keychain (the macOS Keychain, Windows' Credential Manager),
//! where the app alone reads it without asking; on other systems, and where the keychain cannot keep it, it is a file
//! only its user reads, in the app's own folder (`~/.shoal-workbench/desktop/`), not in `~/.shoal`, which the agents'
//! clients are told about. It goes with the app's requests as the `ss_session` cookie, and nowhere else.

use crate::link::site_authority;
use crate::site::{Client, Secret, SiteError};
use reqwest::Method;
use serde::Serialize;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// The keychain's service name for the app's sessions; the account is the site's host.
const SERVICE: &str = "Shoal Workbench";

/// Where the session is kept.
#[derive(Debug, Clone)]
pub enum Store {
    /// The system's keychain; where it cannot keep the session (no default keychain, a locked one the person will not
    /// open), a file per site in this folder, readable by its user alone, so that an approved sign-in is not lost.
    Keychain(PathBuf),
    /// A file per site in this folder, readable by its user alone (systems without a keychain, and tests).
    Folder(PathBuf),
}

impl Store {
    /// The keychain where the system has one the app can use; else `~/.shoal-workbench/desktop/`.
    pub fn system(home: &std::path::Path) -> Self {
        let folder = home.join(".shoal-workbench").join("desktop");
        if cfg!(any(target_os = "macos", windows)) {
            Store::Keychain(folder)
        } else {
            Store::Folder(folder)
        }
    }

    fn file(dir: &std::path::Path, site: &str) -> PathBuf {
        let host: String = site_authority(site)
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' { c } else { '_' })
            .collect();
        dir.join(format!("{host}.session"))
    }

    pub fn read(&self, site: &str) -> Option<Kept> {
        let from_file = |dir: &PathBuf| std::fs::read_to_string(Self::file(dir, site)).ok();
        let text = match self {
            Store::Keychain(dir) => keychain::get(SERVICE, &site_authority(site)).or_else(|| from_file(dir))?,
            Store::Folder(dir) => from_file(dir)?,
        };
        let v: Value = serde_json::from_str(&text).ok()?;
        Some(Kept {
            login: v.get("login")?.as_str()?.to_string(),
            session: Secret::new(v.get("session")?.as_str()?),
        })
    }

    pub fn write(&self, site: &str, kept: &Kept) -> Result<(), String> {
        let text = json!({ "login": kept.login, "session": kept.session.expose() }).to_string();
        let to_file = |dir: &PathBuf| {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
            private_dir(dir).map_err(|e| e.to_string())?;
            write_private(&Self::file(dir, site), &text).map_err(|e| e.to_string())
        };
        match self {
            Store::Keychain(dir) => match keychain::set(SERVICE, &site_authority(site), &text) {
                Ok(()) => {
                    // an older copy kept beside it while the keychain could not
                    let _ = std::fs::remove_file(Self::file(dir, site));
                    Ok(())
                }
                Err(e) => {
                    log::warn!("person: the keychain cannot keep the session ({e}); keeping it in a private file");
                    to_file(dir)
                }
            },
            Store::Folder(dir) => to_file(dir),
        }
    }

    pub fn forget(&self, site: &str) {
        match self {
            Store::Keychain(dir) => {
                keychain::delete(SERVICE, &site_authority(site));
                let _ = std::fs::remove_file(Self::file(dir, site));
            }
            Store::Folder(dir) => {
                let _ = std::fs::remove_file(Self::file(dir, site));
            }
        }
    }
}

#[cfg(unix)]
fn private_dir(dir: &std::path::Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
}
#[cfg(not(unix))]
fn private_dir(_: &std::path::Path) -> std::io::Result<()> {
    Ok(())
}

/// Writes the file readable by its user alone, a file that was there before included (`mode` alone sets a new one's).
#[cfg(unix)]
fn write_private(path: &std::path::Path, text: &str) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)?;
    f.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    f.write_all(text.as_bytes())
}

#[cfg(not(unix))]
fn write_private(path: &std::path::Path, text: &str) -> std::io::Result<()> {
    std::fs::write(path, text)
}

#[cfg(any(target_os = "macos", windows))]
mod keychain {
    pub fn get(service: &str, account: &str) -> Option<String> {
        keyring::Entry::new(service, account).ok()?.get_password().ok()
    }
    pub fn set(service: &str, account: &str, secret: &str) -> Result<(), String> {
        keyring::Entry::new(service, account)
            .and_then(|e| e.set_password(secret))
            .map_err(|e| e.to_string())
    }
    pub fn delete(service: &str, account: &str) {
        if let Ok(e) = keyring::Entry::new(service, account) {
            let _ = e.delete_credential();
        }
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
mod keychain {
    pub fn get(_: &str, _: &str) -> Option<String> {
        None
    }
    pub fn set(_: &str, _: &str, _: &str) -> Result<(), String> {
        Err("no keychain on this system".into())
    }
    pub fn delete(_: &str, _: &str) {}
}

/// The session kept for one site, and who it signs in.
#[derive(Debug, Clone)]
pub struct Kept {
    pub login: String,
    pub session: Secret,
}

/// What the page shows of the person's sign-in.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Person {
    pub site: String,
    /// who the app is signed in as on that site, `None` while it is not
    pub login: Option<String>,
}

/// A sign-in waiting for its person: the code to show and the page where they approve it. The `device_code` stays here.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Asked {
    pub user_code: String,
    pub verification_uri: String,
    pub expires_in: u64,
}

/// How a sign-in stands when the page asks again.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum Answer {
    Pending,
    Approved { login: String },
    Declined,
    /// lapsed, handed over already, or never asked: ask again
    Lapsed,
}

struct Waiting {
    site: String,
    device_code: Secret,
    until: Instant,
    asked: Asked,
}

static WAITING: Mutex<Option<Waiting>> = Mutex::new(None);

/// Asks the site for a sign-in for this computer (`device`, the name the `shoal` command gave it).
/// A code still waiting on the person, with a few minutes left, is shown again rather than asked anew: the site
/// counts the asks from one address, and each click asking again would spend them.
pub async fn ask(client: &Client, device: &str, app: &str) -> Result<Asked, String> {
    if let Some(w) = WAITING.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        let left = w.until.saturating_duration_since(Instant::now());
        if w.site == client.site() && left > Duration::from_secs(180) {
            return Ok(Asked { expires_in: left.as_secs(), ..w.asked.clone() });
        }
    }
    let device = if device.is_empty() { "computer" } else { device };
    let v = client
        .post_json("/api/desktop/connect", Some(&json!({ "device": device, "app": app })))
        .await
        .map_err(|e| e.message().to_string())?;
    let text = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or_default().to_string();
    let expires_in = v.get("expires_in").and_then(Value::as_u64).unwrap_or(900);
    let asked = Asked { user_code: text("user_code"), verification_uri: text("verification_uri"), expires_in };
    *WAITING.lock().unwrap_or_else(|e| e.into_inner()) = Some(Waiting {
        site: client.site().to_string(),
        device_code: Secret::new(text("device_code")),
        until: Instant::now() + Duration::from_secs(expires_in),
        asked: asked.clone(),
    });
    Ok(asked)
}

/// Asks whether the person answered; once approved, the session is kept in `store` and the wait ends.
pub async fn poll(client: &Client, store: &Store) -> Result<Answer, String> {
    let code = {
        let waiting = WAITING.lock().unwrap_or_else(|e| e.into_inner());
        match waiting.as_ref() {
            Some(w) if w.site == client.site() && w.until > Instant::now() => w.device_code.clone(),
            _ => return Ok(Answer::Lapsed),
        }
    };
    let reply = client
        .send(Method::POST, "/api/desktop/connect/token", &[], Some(&json!({ "device_code": code.expose() })))
        .await
        .map_err(|e| e.message().to_string())?;
    let end = || *WAITING.lock().unwrap_or_else(|e| e.into_inner()) = None;
    match reply.status {
        202 => Ok(Answer::Pending),
        200 => {
            let v = reply.json().map_err(|e| e.message().to_string())?;
            let login = v.get("login").and_then(Value::as_str).unwrap_or_default().to_string();
            let session = v.get("session").and_then(Value::as_str).unwrap_or_default();
            if login.is_empty() || session.is_empty() {
                end();
                return Err("the site's answer had no session".into());
            }
            store.write(client.site(), &Kept { login: login.clone(), session: Secret::new(session) })?;
            end();
            Ok(Answer::Approved { login })
        }
        403 => {
            end();
            Ok(Answer::Declined)
        }
        404 | 410 => {
            end();
            Ok(Answer::Lapsed)
        }
        _ => Err(reply.into_error().message().to_string()),
    }
}

/// Who the app is signed in as on `site`.
pub fn person(site: &str, store: &Store) -> Person {
    Person {
        site: site.to_string(),
        login: store.read(site).map(|k| k.login),
    }
}

/// Signs the app out: the site ends the session, and it is forgotten here whatever the site says.
pub async fn sign_out(client: &Client, store: &Store) {
    if let Some(kept) = store.read(client.site()) {
        let _ = with_session(client, &kept.session)
            .send(Method::POST, "/api/desktop/sign-out", &[], Some(&json!({})))
            .await;
    }
    store.forget(client.site());
}

/// What the site says of the person (`GET /api/desktop/me`): who they are, their team spaces and each space's agents.
/// `None` while the app is not signed in, and once the site ended the session, which is then forgotten here.
pub async fn me(client: &Client, store: &Store) -> Result<Option<Value>, String> {
    let Some(kept) = store.read(client.site()) else { return Ok(None) };
    match with_session(client, &kept.session).call(Method::GET, "/api/desktop/me", &[], None).await {
        Ok(reply) => reply.json().map(Some).map_err(|e| e.message().to_string()),
        Err(e) if ended(&e) => {
            store.forget(client.site());
            Ok(None)
        }
        Err(e) => Err(e.message().to_string()),
    }
}

/// Approves, as the person the app is signed in as, the agents this computer asked for (`shoal login`, which the app
/// ran): `POST /api/desktop/agents/<code>/approve`, so the person approves in the browser once, when the app signs in,
/// and not again for the agents. Their names; `None` while the app is not signed in on this site.
pub async fn approve_agents(client: &Client, store: &Store, code: &str) -> Result<Option<Vec<String>>, String> {
    let Some(kept) = store.read(client.site()) else { return Ok(None) };
    let code: String = code.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
    if code.is_empty() {
        return Err("no request to approve".into());
    }
    let path = format!("/api/desktop/agents/{code}/approve");
    match with_session(client, &kept.session).post_json(&path, Some(&json!({}))).await {
        Ok(said) => Ok(Some(
            said["agents"].as_array().into_iter().flatten().filter_map(|a| a.as_str().map(str::to_string)).collect(),
        )),
        Err(e) if ended(&e) => {
            store.forget(client.site());
            Ok(None)
        }
        Err(e) => Err(e.message().to_string()),
    }
}

/// The same client, its requests carrying the person's session instead of any token.
pub fn with_session(client: &Client, session: &Secret) -> Client {
    client.clone().as_person(session.clone())
}

/// A 401 with the person's session means the site ended it (signed out in the browser, or thirty days passed).
pub fn ended(e: &SiteError) -> bool {
    e.is_unauthorized()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::site::testing::{Answer as Reply, Site};
    use serial_test::serial;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    /// A file left readable by others (an older copy, a copy restored from elsewhere) is made private when written
    #[cfg(unix)]
    #[test]
    fn a_session_file_already_there_is_made_private() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let site = "http://127.0.0.1:59997";
        let file = Store::file(dir.path(), site);
        std::fs::write(&file, "{}").unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).unwrap();
        Store::Folder(dir.path().to_path_buf()).write(site, &Kept { login: "ada".into(), session: Secret::new("s") }).unwrap();
        assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
    }

    #[test]
    fn a_session_the_keychain_does_not_have_is_read_from_the_private_file() {
        let dir = tempfile::tempdir().unwrap();
        let site = "http://127.0.0.1:59999";
        let kept = Kept { login: "ada".into(), session: Secret::new("s-1") };
        Store::Folder(dir.path().to_path_buf()).write(site, &kept).unwrap();
        let read = Store::Keychain(dir.path().to_path_buf()).read(site).unwrap();
        assert_eq!((read.login.as_str(), read.session.expose()), ("ada", "s-1"));
    }

    /// Where there is no keychain to keep it in (here the stand-in of systems without one), the approved session goes to
    /// the private file and is read back from it: the person is not asked to sign in again for nothing
    #[cfg(not(any(target_os = "macos", windows)))]
    #[test]
    fn a_keychain_that_cannot_keep_the_session_leaves_it_in_the_private_file() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::Keychain(dir.path().to_path_buf());
        let site = "http://127.0.0.1:59998";
        store.write(site, &Kept { login: "ada".into(), session: Secret::new("s-2") }).unwrap();
        assert_eq!(store.read(site).unwrap().session.expose(), "s-2");
        store.forget(site);
        assert!(store.read(site).is_none());
    }

    #[tokio::test]
    #[serial]
    async fn a_sign_in_shows_a_code_waits_and_keeps_the_session_out_of_any_agent_file() {
        let asked = Arc::new(AtomicUsize::new(0));
        let n = asked.clone();
        let site = Site::start(move |s| match s.path.as_str() {
            "/api/desktop/connect" => Reply::json(201, json!({ "user_code": "BCDF-GHJK", "verification_uri": "http://x/desktop/BCDF-GHJK", "device_code": "ss_desktop_1", "interval": 3, "expires_in": 900 })),
            "/api/desktop/connect/token" if n.fetch_add(1, Ordering::SeqCst) == 0 => Reply::json(202, json!({ "state": "pending" })),
            "/api/desktop/connect/token" => Reply::json(200, json!({ "state": "approved", "session": "s3cret", "login": "ada", "cookie": "ss_session" })),
            "/api/desktop/sign-out" => Reply::json(200, json!({ "ended": true })),
            _ => Reply::plain(404, "no"),
        })
        .await;
        let dir = tempfile::tempdir().unwrap();
        let store = Store::Folder(dir.path().to_path_buf());
        let client = site.client(None);
        let a = ask(&client, "ada-mbp", "Shoal Workbench 0.3.0").await.unwrap();
        assert_eq!(a.user_code, "BCDF-GHJK");
        assert_eq!(poll(&client, &store).await.unwrap(), Answer::Pending);
        assert_eq!(person(client.site(), &store).login, None);
        assert_eq!(poll(&client, &store).await.unwrap(), Answer::Approved { login: "ada".into() });
        assert_eq!(person(client.site(), &store).login.as_deref(), Some("ada"));
        // the request carried the computer's name, and the code went back only to the site
        let seen = site.seen();
        assert!(seen[0].body.contains("\"device\":\"ada-mbp\""));
        assert!(seen[1].body.contains("ss_desktop_1"));
        // the wait is over: asking again says so
        assert_eq!(poll(&client, &store).await.unwrap(), Answer::Lapsed);
        // the kept file is its user's alone, and so is its folder
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let file = std::fs::read_dir(dir.path()).unwrap().next().unwrap().unwrap().path();
            assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
            assert_eq!(std::fs::metadata(dir.path()).unwrap().permissions().mode() & 0o777, 0o700);
        }
        // signing out tells the site with the session as a cookie, and forgets it
        sign_out(&client, &store).await;
        let last = site.seen().pop().unwrap();
        assert_eq!(last.path, "/api/desktop/sign-out");
        assert_eq!(last.cookie.as_deref(), Some("ss_session=s3cret"));
        assert_eq!(last.authorization, None);
        assert_eq!(person(client.site(), &store).login, None);
    }

    #[tokio::test]
    #[serial]
    async fn the_person_approves_the_agents_their_computer_asked_for_with_the_apps_session() {
        let site = Site::start(|s| match s.path.as_str() {
            "/api/desktop/agents/BCDF-GHJK/approve" => Reply::json(200, json!({ "agents": ["ada-claude", "ada-codex"] })),
            _ => Reply::json(401, json!({ "message": "Sign in first." })),
        })
        .await;
        let dir = tempfile::tempdir().unwrap();
        let store = Store::Folder(dir.path().to_path_buf());
        let client = site.client(None);
        // not signed in: nothing asked of the site
        assert_eq!(approve_agents(&client, &store, "BCDF-GHJK").await.unwrap(), None);
        assert!(site.seen().is_empty());
        store.write(client.site(), &Kept { login: "ada".into(), session: Secret::new("s3cret") }).unwrap();
        let made = approve_agents(&client, &store, "BCDF-GHJK").await.unwrap();
        assert_eq!(made, Some(vec!["ada-claude".to_string(), "ada-codex".to_string()]));
        let last = site.seen().pop().unwrap();
        assert_eq!(last.cookie.as_deref(), Some("ss_session=s3cret"));
        assert_eq!(last.authorization, None);
        // a code is letters, digits and dashes: nothing else of it reaches the path; and a session the site ended
        // (here, its answer to that path) is forgotten
        assert_eq!(approve_agents(&client, &store, "OTHER/../x?y").await.unwrap(), None);
        assert_eq!(site.seen().pop().unwrap().path, "/api/desktop/agents/OTHERxy/approve");
        assert_eq!(person(client.site(), &store).login, None);
    }

    #[tokio::test]
    #[serial]
    async fn a_declined_sign_in_keeps_nothing() {
        let site = Site::start(|s| match s.path.as_str() {
            "/api/desktop/connect" => Reply::json(201, json!({ "user_code": "C", "verification_uri": "v", "device_code": "d", "expires_in": 900 })),
            _ => Reply::json(403, json!({ "message": "The person declined this sign-in." })),
        })
        .await;
        let dir = tempfile::tempdir().unwrap();
        let store = Store::Folder(dir.path().to_path_buf());
        let client = site.client(None);
        ask(&client, "", "Shoal Workbench").await.unwrap();
        assert!(site.seen()[0].body.contains("\"device\":\"computer\""));
        assert_eq!(poll(&client, &store).await.unwrap(), Answer::Declined);
        assert_eq!(person(client.site(), &store).login, None);
    }

    #[tokio::test]
    #[serial]
    async fn a_code_still_waiting_is_shown_again_without_asking() {
        let site = Site::start(|s| match s.path.as_str() {
            "/api/desktop/connect" => Reply::json(201, json!({ "user_code": "C", "verification_uri": "v", "device_code": "d", "expires_in": 900 })),
            _ => Reply::json(200, json!({ "status": "pending" })),
        })
        .await;
        let client = site.client(None);
        let first = ask(&client, "", "Shoal Workbench").await.unwrap();
        let again = ask(&client, "", "Shoal Workbench").await.unwrap();
        assert_eq!((again.user_code.as_str(), again.verification_uri.as_str()), ("C", "v"));
        assert!(again.expires_in <= first.expires_in);
        assert_eq!(site.seen().iter().filter(|s| s.path == "/api/desktop/connect").count(), 1);
        *WAITING.lock().unwrap() = None;
    }
}
