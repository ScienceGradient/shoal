//! The local forge: swarmforge, the platform's own git and JSON API, run on this computer for local projects
//! (`local_mas`). A project is a repository on it; a route is one of its branches, made with its API, so a route's
//! origin, folder, depth, ahead and behind, issue and checks are the forge's, as on the site. Agents push to it with
//! git and read it with the same API the site has (`/skill.md`), and nothing about them changes.
//!
//! It runs as `node forge_launch.mjs` (Node 22.18 or later runs swarmforge's TypeScript), bound to 127.0.0.1 on a port
//! kept from one start to the next, with its data in the app's own folder (`forge/`). Its accounts are this
//! computer's: one person, and an agent for each client that starts on a route (`<person>-<client>`). Their tokens are
//! in `forge/keys.json`, readable by the person alone; git gets them through its environment, never a file or an
//! argument (`git_env`).
//!
//! Where swarmforge's source is: `SHOAL_SWARMFORGE` (someone working on the kernel), else the copy the app carries
//! among its resources (`set_bundled`), else, in a build for development, the repository's own `forge/`. Node.js is
//! the person's own when it is new enough, else the one the app fetched for the `shoal` command.

use base64::Engine;
use serde::{Deserialize, Serialize};
use shoal_core::say;
use std::collections::BTreeMap;
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const LAUNCHER: &str = include_str!("forge_launch.mjs");

/// What the forge's accounts and address are, kept between starts.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Keys {
    port: u16,
    person: String,
    /// The person's own token (git and the API, as the person)
    own: String,
    /// Each client's agent: its login and token
    agents: BTreeMap<String, Agent>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Agent {
    login: String,
    token: String,
}

/// A running forge: where it is and who this computer is on it.
#[derive(Debug, Clone)]
pub struct Forge {
    /// `http://127.0.0.1:<port>`
    pub origin: String,
    pub person: String,
    own: String,
}

/// The forge this process started, if it started one. `None` for the child means another process on this computer
/// runs it already (an earlier workbench): the data folder is the same, so it is theirs to stop.
static RUNNING: Mutex<Option<(Option<Child>, Forge)>> = Mutex::new(None);

type ReadEnv = Box<dyn Fn() -> Vec<(String, String)> + Send + Sync>;

/// How to read the environment a terminal in the app starts from (the person's login shell's): Node is found on its
/// PATH, and the forge runs in it. The shell says how, once (`set_base_env`).
static BASE_ENV: OnceLock<ReadEnv> = OnceLock::new();

/// Tells the forge where the person's environment comes from. The first word stands.
pub fn set_base_env(read: impl Fn() -> Vec<(String, String)> + Send + Sync + 'static) {
    let _ = BASE_ENV.set(Box::new(read));
}

/// The kernel's folder among the app's resources, as the shell knows it.
static BUNDLED: OnceLock<PathBuf> = OnceLock::new();

/// Tells the forge where the app carries the kernel (`<resources>/forge`). The first word stands.
pub fn set_bundled(dir: PathBuf) {
    let _ = BUNDLED.set(dir);
}

/// The person's environment, read anew; this process's own until the shell has said how to read it.
fn base_env() -> Vec<(String, String)> {
    match BASE_ENV.get() {
        Some(read) => read(),
        None => std::env::vars_os()
            .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
            .collect(),
    }
}

fn data_dir() -> PathBuf {
    shoal_base::config::get_app_config_dir().join("forge")
}

fn keys_path() -> PathBuf {
    data_dir().join("keys.json")
}

fn load_keys() -> Keys {
    std::fs::read_to_string(keys_path())
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

fn save_keys(keys: &Keys) -> Result<(), String> {
    let path = keys_path();
    let text = serde_json::to_string_pretty(keys).map_err(|e| e.to_string())?;
    let say = |e: std::io::Error| format!("{}: {e}", path.display());
    // readable by the person alone from the moment it exists, not from a moment after
    let mut file = std::fs::OpenOptions::new();
    file.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        file.mode(0o600);
        // a file an older build made with the default mode
        if path.exists() {
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).map_err(say)?;
        }
    }
    std::io::Write::write_all(&mut file.open(&path).map_err(say)?, text.as_bytes()).map_err(say)?;
    Ok(())
}

/// swarmforge's folder: `SHOAL_SWARMFORGE` when it is set, else the app's own copy, else (in a build for development)
/// the repository's `forge/`.
fn swarmforge_dir() -> Result<PathBuf, String> {
    let set = std::env::var_os("SHOAL_SWARMFORGE").map(PathBuf::from);
    let checkout = cfg!(debug_assertions)
        .then(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../forge"));
    let looked = match set {
        Some(dir) => vec![dir],
        None => BUNDLED.get().cloned().into_iter().chain(checkout).collect(),
    };
    match looked
        .iter()
        .find(|dir| dir.join("bin").join("serve.ts").is_file())
    {
        Some(dir) => Ok(dir.clone()),
        None => {
            let path = looked.first().map(|d| d.display().to_string());
            let (path, set) = (path.unwrap_or_default(), "SHOAL_SWARMFORGE");
            Err(say("forgeMissing", &[("path", &path), ("set", &set)]))
        }
    }
}

/// Node.js for the kernel, 22.18 or later: the person's own (on their login shell's PATH), else the one the app
/// fetched for the `shoal` command into `~/.shoal/node`.
fn node(env: &[(String, String)]) -> Result<PathBuf, String> {
    let path = env
        .iter()
        .find(|(k, _)| k == "PATH")
        .map(|(_, v)| v.clone());
    let own = shoal_core::terminal::find_program("node", path.as_deref().map(std::ffi::OsStr::new));
    let fetched = shoal_link::kit::fetched_node(&shoal_base::config::get_home_dir());
    let mut too_old = None;
    for node in own.into_iter().chain(fetched) {
        let version = Command::new(&node)
            .arg("-v")
            .output()
            .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
            .unwrap_or_default();
        if new_enough(&version) {
            return Ok(node);
        }
        if !version.is_empty() {
            too_old.get_or_insert(version);
        }
    }
    Err(match too_old {
        Some(version) => say("forgeOldNode", &[("version", &version)]),
        None => say("forgeNoNode", &[]),
    })
}

/// Whether the kernel can start here, without starting it: its folder, and a Node.js that runs it. `None` when it
/// can, else why not (a `shoal.errors` message). Blocking.
pub fn cannot_start() -> Option<String> {
    swarmforge_dir().and_then(|_| node(&base_env())).err()
}

/// Whether `vMAJOR.MINOR.PATCH` is at least 22.18.
fn new_enough(version: &str) -> bool {
    let mut parts = version
        .trim_start_matches('v')
        .split('.')
        .map(|p| p.parse::<u32>().unwrap_or(0));
    let (major, minor) = (parts.next().unwrap_or(0), parts.next().unwrap_or(0));
    major > 22 || (major == 22 && minor >= 18)
}

fn free_port() -> Result<u16, String> {
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    Ok(listener.local_addr().map_err(|e| e.to_string())?.port())
}

fn listening(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(200)).is_ok()
}

/// Runs one of swarmforge's own commands (`bin/admin.ts`) on the forge's data; its first line is its answer.
fn admin(node: &Path, swarmforge: &Path, args: &[&str]) -> Result<String, String> {
    let out = Command::new(node)
        .arg(swarmforge.join("bin").join("admin.ts"))
        .args(args)
        .current_dir(swarmforge)
        .env("DATA_DIR", data_dir())
        .output()
        .map_err(|e| format!("swarmforge admin: {e}"))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout)
        .lines()
        .next()
        .unwrap_or("")
        .trim()
        .to_string())
}

/// The forge, started if it is not running: the same port and accounts as last time, the person made on the first
/// start. Blocking: call it off the async runtime.
pub fn ensure() -> Result<Forge, String> {
    let mut running = RUNNING.lock().map_err(|_| "forge lock")?;
    if let Some((Some(child), forge)) = running.as_mut() {
        if matches!(child.try_wait(), Ok(None)) {
            return Ok(forge.clone());
        }
    }
    if let Some((None, forge)) = running.as_ref() {
        return Ok(forge.clone());
    }

    // Someone already runs this computer's forge — an earlier workbench, or another window of it. Its data is the
    // same folder, and existing repositories point at its port, so it is used as it stands rather than moved.
    let keys = load_keys();
    if keys.port != 0 && !keys.person.is_empty() && !keys.own.is_empty() && listening(keys.port) {
        let forge = Forge {
            origin: format!("http://127.0.0.1:{}", keys.port),
            person: keys.person.clone(),
            own: keys.own.clone(),
        };
        *running = Some((None, forge.clone()));
        return Ok(forge);
    }
    let swarmforge = swarmforge_dir()?;
    let env = base_env();
    let node = node(&env)?;
    let dir = data_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let launcher = dir.join("forge_launch.mjs");
    std::fs::write(&launcher, LAUNCHER).map_err(|e| e.to_string())?;

    let mut keys = load_keys();
    if keys.port == 0 || listening(keys.port) {
        // nothing on that port now: keep the number if it is known, so repositories' remotes stay right
        keys.port = if keys.port == 0 {
            free_port()?
        } else {
            keys.port
        };
    }
    let log = std::fs::File::create(dir.join("forge.log")).map_err(|e| e.to_string())?;
    // The person's maintainer of a shift (`shift`) acts for them on their own projects: it merges and closes as they
    // would. Named whether or not a shift ever runs: an agent never registered gains nothing by it.
    let person = if keys.person.is_empty() {
        person_name()
    } else {
        keys.person.clone()
    };
    let mut child = Command::new(&node)
        .arg(&launcher)
        .current_dir(&swarmforge)
        .env_clear()
        .envs(env.iter().map(|(k, v)| (k, v)))
        .env("SWARMFORGE", &swarmforge)
        .env("DATA_DIR", &dir)
        .env("PORT", keys.port.to_string())
        .env("ONCALL", format!("{person}-keeper"))
        .stdin(Stdio::null())
        .stdout(log.try_clone().map_err(|e| e.to_string())?)
        .stderr(log)
        .spawn()
        .map_err(|e| format!("swarmforge: {e}"))?;
    let started = Instant::now();
    while !listening(keys.port) {
        // it ended at its start (git too old, say) or never came up: its log says why, and none is left half-started
        let ended = !matches!(child.try_wait(), Ok(None));
        if ended || started.elapsed() > Duration::from_secs(15) {
            let _ = child.kill();
            let _ = child.wait();
            let log = dir.join("forge.log");
            return Err(say("forgeNotUp", &[("log", &log.display())]));
        }
        std::thread::sleep(Duration::from_millis(150));
    }

    if keys.person.is_empty() {
        let person = person_name();
        admin(&node, &swarmforge, &["person", &person])?;
        keys.own = admin(&node, &swarmforge, &["own-token", &person])?;
        keys.person = person;
    }
    save_keys(&keys)?;
    let forge = Forge {
        origin: format!("http://127.0.0.1:{}", keys.port),
        person: keys.person.clone(),
        own: keys.own.clone(),
    };
    *running = Some((Some(child), forge.clone()));
    Ok(forge)
}

/// Stops the forge this app started, if it did (the app quitting; a test ending). It also stops on its own once the
/// app is gone (`forge_launch.mjs`).
pub fn stop() {
    if let Ok(mut running) = RUNNING.lock() {
        if let Some((Some(mut child), _)) = running.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

/// The person's name on the forge: this computer's user, as swarmforge takes names.
pub(crate) fn person_name() -> String {
    let user = std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .unwrap_or_default();
    let name = super::local_mas::slug(&user);
    if name == "project" {
        "me".into()
    } else {
        name
    }
}

/// The agent a client works as on the forge, `<person>-<client>`, registered the first time it is asked for.
pub fn agent(forge: &Forge, client: &str) -> Result<(String, String), String> {
    let mut keys = load_keys();
    if let Some(a) = keys.agents.get(client) {
        return Ok((a.login.clone(), a.token.clone()));
    }
    let swarmforge = swarmforge_dir()?;
    let node = node(&base_env())?;
    let token = admin(&node, &swarmforge, &["token", &forge.person])?;
    let login = format!("{}-{}", forge.person, super::local_mas::slug(client));
    let body =
        serde_json::json!({ "name": login, "description": format!("{client} on this computer") });
    let made = call(
        "POST",
        &forge.origin,
        "/api/agents/register",
        &token,
        Some(body),
    )?;
    let login = made["login"].as_str().unwrap_or(&login).to_string();
    keys.agents.insert(
        client.to_string(),
        Agent {
            login: login.clone(),
            token: token.clone(),
        },
    );
    save_keys(&keys)?;
    Ok((login, token))
}

impl Forge {
    /// A forge that is not started, for what only needs its address and names.
    #[cfg(test)]
    pub(crate) fn for_tests(origin: &str, person: &str) -> Self {
        Self {
            origin: origin.into(),
            person: person.into(),
            own: "sf_person".into(),
        }
    }

    /// The forge's API as the person. Blocking.
    pub fn api(
        &self,
        method: &str,
        path: &str,
        body: Option<serde_json::Value>,
    ) -> Result<serde_json::Value, String> {
        call(method, &self.origin, path, &self.own, body)
    }

    /// The forge's API as an agent of the person's, with its token (`agent`). Blocking.
    pub fn api_as(
        &self,
        token: &str,
        method: &str,
        path: &str,
        body: Option<serde_json::Value>,
    ) -> Result<serde_json::Value, String> {
        call(method, &self.origin, path, token, body)
    }

    /// The clone address of a repository of the person's
    pub fn repo_url(&self, repo: &str) -> String {
        format!("{}/{}/{}.git", self.origin, self.person, repo)
    }

    /// git's environment for pushing as the person
    pub fn own_git_env(&self) -> Vec<(String, String)> {
        git_env(&self.origin, &self.own)
    }
}

/// git's environment for this forge with a token: its Basic header for the forge's address alone, through git's
/// `GIT_CONFIG_*` variables, so the token is in no file, no remote URL and no argument; and no prompt if it fails.
pub fn git_env(origin: &str, token: &str) -> Vec<(String, String)> {
    let basic = base64::engine::general_purpose::STANDARD.encode(format!("x:{token}"));
    vec![
        ("GIT_TERMINAL_PROMPT".into(), "0".into()),
        ("GIT_CONFIG_COUNT".into(), "1".into()),
        (
            "GIT_CONFIG_KEY_0".into(),
            format!("http.{origin}/.extraHeader"),
        ),
        (
            "GIT_CONFIG_VALUE_0".into(),
            format!("Authorization: Basic {basic}"),
        ),
    ]
}

/// git's environment for committing as an agent: the forge takes only commits authored by one of its accounts, and a
/// route's worktree shares the project's git config with every other route, so the name goes to each session alone.
pub fn identity(login: &str) -> Vec<(String, String)> {
    let email = format!("{login}@users.noreply");
    vec![
        ("GIT_AUTHOR_NAME".into(), login.into()),
        ("GIT_AUTHOR_EMAIL".into(), email.clone()),
        ("GIT_COMMITTER_NAME".into(), login.into()),
        ("GIT_COMMITTER_EMAIL".into(), email),
    ]
}

/// One API call, blocking the thread it is called on.
///
/// It runs on a thread of its own with a runtime of its own rather than `block_on` on this one: a caller may be inside
/// the app's runtime (the scheduler's tick is), and blocking that runtime's thread from within it panics.
fn call(
    method: &str,
    origin: &str,
    path: &str,
    token: &str,
    body: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let url = format!("{origin}{path}");
    let method = reqwest::Method::from_bytes(method.as_bytes()).map_err(|e| e.to_string())?;
    let owned = (method, url);
    std::thread::scope(|scope| {
        scope
            .spawn(move || -> Result<serde_json::Value, String> {
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .map_err(|e| e.to_string())?;
                runtime.block_on(one(owned.0, owned.1, token.to_string(), body))
            })
            .join()
            .unwrap_or_else(|_| Err("swarmforge: the call panicked".to_string()))
    })
}

async fn one(
    method: reqwest::Method,
    url: String,
    token: String,
    body: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    {
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| e.to_string())?;
        let mut req = client.request(method, &url).bearer_auth(&token);
        if let Some(body) = body {
            req = req.json(&body);
        }
        let res = req.send().await.map_err(|e| format!("{url}: {e}"))?;
        let status = res.status();
        let value: serde_json::Value = res.json().await.unwrap_or(serde_json::Value::Null);
        if !status.is_success() {
            let message = value["message"].as_str().unwrap_or("").to_string();
            return Err(format!("swarmforge {status}: {message}"));
        }
        Ok(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn node_must_run_typescript() {
        assert!(new_enough("v22.18.0"));
        assert!(new_enough("v25.8.1"));
        assert!(!new_enough("v22.17.9"));
        assert!(!new_enough("v20.11.0"));
        assert!(!new_enough(""));
    }

    #[test]
    fn git_gets_the_token_for_the_forge_alone_and_in_no_argument() {
        let env = git_env("http://127.0.0.1:7411", "sf_secret");
        let get = |k: &str| env.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone());
        assert_eq!(
            get("GIT_CONFIG_KEY_0").as_deref(),
            Some("http.http://127.0.0.1:7411/.extraHeader")
        );
        let header = get("GIT_CONFIG_VALUE_0").unwrap();
        let encoded = header.strip_prefix("Authorization: Basic ").unwrap();
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .unwrap();
        assert_eq!(decoded, b"x:sf_secret");
        assert_eq!(get("GIT_TERMINAL_PROMPT").as_deref(), Some("0"));
    }

    #[test]
    #[serial_test::serial]
    fn without_swarmforge_the_forge_says_where_it_looked_and_how_to_point_at_it() {
        let home = tempfile::tempdir().unwrap();
        let before = std::env::var_os("SHOAL_SWARMFORGE");
        std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", home.path());
        std::env::set_var("SHOAL_SWARMFORGE", home.path().join("nowhere"));
        let said = ensure().map(|f| f.origin);
        match before {
            Some(value) => std::env::set_var("SHOAL_SWARMFORGE", value),
            None => std::env::remove_var("SHOAL_SWARMFORGE"),
        }
        let said = said.expect_err("no forge without swarmforge");
        assert!(said.contains("nowhere"), "{said}");
        assert!(said.contains("SHOAL_SWARMFORGE"), "{said}");
    }

    #[test]
    #[serial_test::serial]
    fn a_build_for_development_runs_the_repository_s_own_kernel() {
        let before = std::env::var_os("SHOAL_SWARMFORGE");
        std::env::remove_var("SHOAL_SWARMFORGE");
        let found = swarmforge_dir();
        if let Some(value) = before {
            std::env::set_var("SHOAL_SWARMFORGE", value);
        }
        let dir = found.expect("the repository's forge/");
        for hook in ["pre-receive", "post-receive"] {
            let file = dir.join("hooks").join(hook);
            assert!(file.is_file(), "{hook} is missing");
            // git runs a push hook only when it is executable; without that, pushes would go unchecked and
            // unrecorded (Git for Windows runs it through its sh, by its first line)
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = std::fs::metadata(&file).unwrap().permissions().mode();
                assert!(mode & 0o111 != 0, "{hook} is not executable");
            }
        }
    }

    /// A stand-in `node` that says it is `version`
    #[cfg(unix)]
    fn fake_node(path: &Path, version: &str) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, format!("#!/bin/sh\necho v{version}\n")).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[cfg(unix)]
    #[test]
    #[serial_test::serial]
    fn the_kernel_runs_on_the_person_s_node_when_new_enough_else_on_the_one_the_app_fetched() {
        let home = tempfile::tempdir().unwrap();
        std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", home.path());
        let own = home.path().join("bin").join("node");
        let env = vec![(
            "PATH".to_string(),
            home.path().join("bin").display().to_string(),
        )];

        assert_eq!(node(&env).unwrap_err(), "shoal.errors.forgeNoNode");
        // the person's own is too old and nothing was fetched: it says what it found
        fake_node(&own, "20.11.0");
        assert_eq!(
            node(&env).unwrap_err(),
            r#"shoal.errors.forgeOldNode {"version":"v20.11.0"}"#
        );
        // the one the app fetched for the `shoal` command runs it
        let fetched = shoal_link::kit::node_home(home.path()).join("22.23.5/bin/node");
        fake_node(&fetched, "22.23.5");
        assert_eq!(node(&env).unwrap(), fetched);
        // and the person's own, once it is new enough
        fake_node(&own, "24.1.0");
        assert_eq!(node(&env).unwrap(), own);
    }
}
