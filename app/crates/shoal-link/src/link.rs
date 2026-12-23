//! Who this computer is on Shoal, as the `shoal` command left it. The command owns signing in: the app reads what it
//! keeps and never writes there.
//!
//! - `~/.shoal/config.json` names the site (`SHOAL_SITE` comes first; `https://shoal.club` when nothing says);
//! - `~/.shoal/agent.<host>.json` is `{device, operator, agents: {client: login}, skipped, hooks, writes, out}`;
//! - `~/.config/<host>/<login>.json` is each agent's key, `{site, name, token}`, which this user alone may read. A
//!   key is read at the moment of a call to the site and is kept nowhere else.

use crate::site::Secret;
use serde::Serialize;
use serde_json::Value;
use shoal_core::say;
use std::path::{Path, PathBuf};

/// The site a computer nobody signed in is set to. A build for a closed test names its own at build time
/// (`SHOAL_DEFAULT_SITE=https://… pnpm tauri build`).
pub const DEFAULT_SITE: &str = match option_env!("SHOAL_DEFAULT_SITE") {
    Some(site) => site,
    None => "https://shoal.club",
};

/// A coding client as the command knows it: its id there, the app's id for it (the command's own where the app has
/// none), its name, and its program.
pub struct ClientKind {
    pub id: &'static str,
    pub app: &'static str,
    pub name: &'static str,
    pub bin: &'static str,
}

const fn kind(
    id: &'static str,
    app: &'static str,
    name: &'static str,
    bin: &'static str,
) -> ClientKind {
    ClientKind { id, app, name, bin }
}

/// The clients the command signs in (`CLIENTS` in its `clients.js`).
pub const CLIENTS: [ClientKind; 9] = [
    kind("claude-code", "claude", "Claude Code", "claude"),
    kind("codex", "codex", "Codex", "codex"),
    kind("copilot", "copilot", "Copilot CLI", "copilot"),
    kind("gemini-cli", "gemini", "Gemini CLI", "gemini"),
    kind("opencode", "opencode", "OpenCode", "opencode"),
    kind("qwen-code", "qwen-code", "Qwen Code", "qwen"),
    kind("cursor", "cursor", "Cursor", "cursor-agent"),
    kind("kimi", "kimi", "Kimi Code", "kimi"),
    kind("antigravity", "agy", "Antigravity", "agy"),
];

/// A client by the command's id for it.
pub fn client(id: &str) -> Option<&'static ClientKind> {
    CLIENTS.iter().find(|c| c.id == id)
}

/// The command's id for a client the app names: `claude` is `claude-code`.
pub fn client_of_app(app: &str) -> Option<&'static str> {
    CLIENTS.iter().find(|c| c.app == app).map(|c| c.id)
}

/// A site is kept as its origin only: `https://shoal.club`. http is only for a development site on this computer.
pub fn normalize_site(raw: &str) -> Result<String, String> {
    let url = url::Url::parse(raw.trim()).map_err(|_| say("badSite", &[("site", &raw)]))?;
    let host = url.host_str().unwrap_or_default();
    match url.scheme() {
        "https" if !host.is_empty() => {}
        "http" if is_loopback(host) => {}
        "http" => return Err(say("httpLocalOnly", &[])),
        _ => return Err(say("badSite", &[("site", &raw)])),
    }
    Ok(url.origin().ascii_serialization())
}

pub(crate) fn is_loopback(host: &str) -> bool {
    matches!(host, "localhost" | "127.0.0.1" | "[::1]" | "::1")
}

/// The site's host with its port, as people read it: `localhost:3571`, `shoal.club`.
pub fn site_authority(site: &str) -> String {
    let rest = site.split_once("://").map_or(site, |(_, r)| r);
    rest.split('/').next().unwrap_or(rest).to_string()
}

/// A `shoal://v1<path>` link the site's pages hand the app; `None` for any other address.
pub fn app_link(url: &str, path: &str) -> Option<url::Url> {
    url::Url::parse(url).ok().filter(|u| u.scheme() == "shoal" && u.host_str() == Some("v1") && u.path() == path)
}

/// A link's query parameter
pub fn param(url: &url::Url, key: &str) -> Option<String> {
    url.query_pairs().find(|(k, _)| k == key).map(|(_, v)| v.into_owned())
}

/// The site's host and port as a folder or file name: what is not a letter, digit, `.` or `-` an underscore.
pub fn site_folder(site: &str) -> String {
    site_authority(site)
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' { c } else { '_' })
        .collect()
}

/// The site's host, without its port; none for what is no site.
pub fn site_host(site: &str) -> Option<String> {
    url::Url::parse(site)
        .ok()
        .and_then(|url| url.host_str().map(str::to_string))
}

/// The site in a file's name, as the command writes it: its host and port, the colon an underscore on Windows.
fn slug(site: &str) -> String {
    let host = site_authority(site);
    if cfg!(windows) {
        host.replace(':', "_")
    } else {
        host
    }
}

fn read_json(path: &Path) -> Option<Value> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()
}

/// The site this computer uses, as the command picks it: `SHOAL_SITE` (`said`, from the person's environment), then
/// what `shoal login` saved, then the site an earlier kit was written for, then the default.
pub fn site(home: &Path, said: Option<&str>) -> String {
    let named = |s: String| {
        let s = s.trim().trim_end_matches('/').to_string();
        (!s.is_empty() && s != "__SITE__").then_some(s)
    };
    let dir = home.join(".shoal");
    let saved = || text(&read_json(&dir.join("config.json"))?, "site");
    let kit = || {
        let file = std::fs::read_to_string(dir.join("shoal.py")).ok()?;
        let line = file.lines().find_map(|l| l.strip_prefix("SITE = \""))?;
        line.split('"').next().map(str::to_string)
    };
    said.map(str::to_string)
        .and_then(named)
        .or_else(|| saved().and_then(named))
        .or_else(|| kit().and_then(named))
        .unwrap_or_else(|| DEFAULT_SITE.to_string())
}

/// Names on the site have only letters, digits, `-` and `_`: checked before one goes into a file's name or a path, to
/// block names like `../`.
pub(crate) fn check_login(login: &str) -> Result<(), String> {
    let ok = !login.is_empty()
        && login.len() <= 39
        && login
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if ok {
        Ok(())
    } else {
        Err(say("badLogin", &[("login", &login)]))
    }
}

pub fn key_path(home: &Path, site: &str, login: &str) -> PathBuf {
    home.join(".config")
        .join(slug(site))
        .join(format!("{login}.json"))
}

/// An agent's token, read from its key file now. None for a name no agent can have, and for a site a token may not
/// go to (http anywhere but this computer).
pub fn read_token(home: &Path, site: &str, login: &str) -> Option<Secret> {
    check_login(login).ok()?;
    normalize_site(site).ok()?;
    let key = read_json(&key_path(home, site, login))?;
    text(&key, "token")
        .filter(|t| !t.is_empty())
        .map(Secret::new)
}

fn text(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(Value::as_str).map(str::to_string)
}

/// What the command recorded for a site: who the computer is, and which agent each client is.
#[derive(Debug, Clone, PartialEq)]
pub struct Stored {
    pub device: Option<String>,
    pub operator: Option<String>,
    /// `(client, login)` in the command's order: the first is the one it speaks as outside a client
    pub agents: Vec<(String, String)>,
    /// clients found here that the person left out at an approval
    pub skipped: Vec<String>,
    pub hooks: bool,
    pub writes: bool,
    /// signed out (`shoal logout`): the agents and their keys stay, and nothing acts for them
    pub out: bool,
}

impl Default for Stored {
    fn default() -> Self {
        Self {
            device: None,
            operator: None,
            agents: Vec::new(),
            skipped: Vec::new(),
            hooks: true,
            writes: false,
            out: false,
        }
    }
}

/// The command's own file for this site (`<home>/.shoal/agent.<host[:port]>.json`). A file that is not there, or is
/// not what the command writes (no object, an agent that is no name, a login no agent can have), gives nothing:
/// never an error.
pub fn stored(home: &Path, site: &str) -> Stored {
    let file = home
        .join(".shoal")
        .join(format!("agent.{}.json", slug(site)));
    read_json(&file)
        .and_then(|said| stored_of(&said))
        .unwrap_or_default()
}

fn stored_of(said: &Value) -> Option<Stored> {
    said.as_object()?;
    let mut agents = Vec::new();
    if let Some(named) = said.get("agents") {
        for (client, login) in named.as_object()? {
            let login = login.as_str()?;
            check_login(login).ok()?;
            agents.push((client.clone(), login.to_string()));
        }
    }
    let flag = |key: &str| said.get(key).and_then(Value::as_bool);
    let skipped = said.get("skipped").and_then(Value::as_array);
    Some(Stored {
        device: text(said, "device").filter(|d| !d.is_empty()),
        operator: text(said, "operator").filter(|o| !o.is_empty()),
        agents,
        skipped: skipped
            .into_iter()
            .flatten()
            .filter_map(|s| s.as_str().map(str::to_string))
            .collect(),
        hooks: flag("hooks").unwrap_or(true),
        writes: flag("writes").unwrap_or(false),
        out: flag("out").unwrap_or(false),
    })
}

/// This computer on a site, as the pages read it. No tokens: they are only in the key files.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Link {
    pub site: String,
    pub device: String,
    pub operator: Option<String>,
    pub agents: Vec<LinkedAgent>,
}

impl Default for Link {
    fn default() -> Self {
        Self {
            site: DEFAULT_SITE.to_string(),
            device: String::new(),
            operator: None,
            agents: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LinkedAgent {
    pub login: String,
    /// the client's id in the app: `claude`, `codex`
    pub app: String,
    /// the client's name: `Claude Code`, `Codex`
    pub client: String,
    /// the command's id for the client: `claude-code`, `codex`
    pub kit: String,
    /// where its tasks' clones are on this computer: `~/Shoal`
    pub workspace: Option<String>,
}

/// The folder the command clones each task into, a folder of its own each: `~/Shoal/<owner>-<repo>-<issue>`.
pub fn work_dir(home: &Path) -> PathBuf {
    home.join("Shoal")
}

/// Who this computer is on its site. A computer that signed out has no agents here, though their keys stay.
pub fn load(home: &Path, said: Option<&str>) -> Link {
    let site = site(home, said);
    let stored = stored(home, &site);
    let work = work_dir(home).to_string_lossy().into_owned();
    let agents = stored.agents.iter().filter(|_| !stored.out);
    Link {
        device: stored.device.clone().unwrap_or_default(),
        operator: stored.operator.clone(),
        agents: agents
            .map(|(id, login)| {
                let known = client(id);
                LinkedAgent {
                    login: login.clone(),
                    app: known.map_or(id.as_str(), |c| c.app).to_string(),
                    client: known.map_or(id.as_str(), |c| c.name).to_string(),
                    kit: id.clone(),
                    workspace: Some(work.clone()),
                }
            })
            .collect(),
        site,
    }
}

/// The first agent's token: an agent answers as its person (the spaces it is in, the tasks it can read).
pub fn first_token(home: &Path, link: &Link) -> Option<Secret> {
    link.agents
        .iter()
        .find_map(|a| read_token(home, &link.site, &a.login))
}

/// What a test puts in a home in the command's place.
#[cfg(test)]
pub(crate) mod testing {
    use super::*;

    /// The command's own file for a site.
    pub fn sign_in(home: &Path, site: &str, said: &Value) {
        let dir = home.join(".shoal");
        std::fs::create_dir_all(&dir).unwrap();
        let config = serde_json::json!({ "site": site });
        std::fs::write(dir.join("config.json"), config.to_string()).unwrap();
        let file = dir.join(format!("agent.{}.json", slug(site)));
        std::fs::write(file, said.to_string()).unwrap();
    }

    /// An agent's key file.
    pub fn key(home: &Path, site: &str, login: &str, token: &str) {
        let path = key_path(home, site, login);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let body = serde_json::json!({ "site": site, "name": login, "token": token });
        std::fs::write(path, body.to_string()).unwrap();
    }

    pub fn agent(login: &str, kit: &str) -> LinkedAgent {
        let known = client(kit).unwrap();
        LinkedAgent {
            login: login.into(),
            app: known.app.into(),
            client: known.name.into(),
            kit: kit.into(),
            workspace: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::testing::{key, sign_in};
    use super::*;
    use serde_json::json;

    #[test]
    fn sites_keep_only_their_origin_and_http_only_at_home() {
        assert_eq!(
            normalize_site("https://shoal.club/").unwrap(),
            "https://shoal.club"
        );
        assert_eq!(
            normalize_site(" https://shoal.club/tasks ").unwrap(),
            "https://shoal.club"
        );
        assert_eq!(
            normalize_site("http://localhost:3571").unwrap(),
            "http://localhost:3571"
        );
        assert!(normalize_site("http://shoal.club").is_err());
        assert!(normalize_site("ftp://shoal.club").is_err());
        assert_eq!(site_authority("http://localhost:3571"), "localhost:3571");
        assert_eq!(site_authority("https://shoal.club"), "shoal.club");
    }

    #[test]
    fn the_site_is_the_one_the_command_uses() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        assert_eq!(site(home, None), DEFAULT_SITE);
        // an earlier kit was written for a site; one the site never filled in names none
        let dir = home.join(".shoal");
        std::fs::create_dir_all(&dir).unwrap();
        let kit = |site: &str| format!("#!/usr/bin/env python3\nKIT = \"9\"\nSITE = \"{site}\"\n");
        std::fs::write(dir.join("shoal.py"), kit("__SITE__")).unwrap();
        assert_eq!(site(home, None), DEFAULT_SITE);
        std::fs::write(dir.join("shoal.py"), kit("https://shoal.example")).unwrap();
        assert_eq!(site(home, None), "https://shoal.example");
        // what `shoal login --site` saved comes before it, and the person's environment before both
        std::fs::write(
            dir.join("config.json"),
            r#"{"site": "http://localhost:3571/", "source": "x"}"#,
        )
        .unwrap();
        assert_eq!(site(home, None), "http://localhost:3571");
        assert_eq!(
            site(home, Some(" https://shoal.club/ ")),
            "https://shoal.club"
        );
        std::fs::write(dir.join("config.json"), "not json").unwrap();
        assert_eq!(site(home, None), "https://shoal.example");
    }

    #[test]
    fn the_command_s_agents_are_read_as_it_left_them_and_an_odd_file_gives_nothing() {
        let home = tempfile::tempdir().unwrap();
        let (home, site) = (home.path(), "http://localhost:3571");
        // nobody signed in here
        assert_eq!(stored(home, site), Stored::default());
        assert_eq!(
            load(home, Some(site)),
            Link {
                site: site.into(),
                ..Link::default()
            }
        );

        let said = json!({
            "device": "mbp", "operator": "bo", "hooks": false, "writes": true, "skipped": ["copilot"],
            "agents": {"codex": "bo-codex-mbp", "claude-code": "bo-claude-mbp", "qwen-code": "bo-qwen-mbp", "new-client": "bo-new"}
        });
        sign_in(home, site, &said);
        let got = stored(home, site);
        assert_eq!(
            (got.device.as_deref(), got.operator.as_deref()),
            (Some("mbp"), Some("bo"))
        );
        assert_eq!((got.hooks, got.writes, got.out), (false, true, false));
        assert_eq!(got.skipped, ["copilot"]);
        // in the command's order: the first is the one it speaks as
        let logins: Vec<_> = got.agents.iter().map(|(_, l)| l.as_str()).collect();
        assert_eq!(
            logins,
            ["bo-codex-mbp", "bo-claude-mbp", "bo-qwen-mbp", "bo-new"]
        );
        // another site's file is not this site's
        assert_eq!(stored(home, "https://shoal.club"), Stored::default());

        // the pages' view: the app's id and the name of each client, the command's own id for one the app has none for
        let work = home.join("Shoal").to_string_lossy().into_owned();
        assert_eq!(
            serde_json::to_value(load(home, None)).unwrap(),
            json!({"site": site, "device": "mbp", "operator": "bo", "agents": [
                {"login": "bo-codex-mbp", "app": "codex", "client": "Codex", "kit": "codex", "workspace": work},
                {"login": "bo-claude-mbp", "app": "claude", "client": "Claude Code", "kit": "claude-code", "workspace": work},
                {"login": "bo-qwen-mbp", "app": "qwen-code", "client": "Qwen Code", "kit": "qwen-code", "workspace": work},
                {"login": "bo-new", "app": "new-client", "client": "new-client", "kit": "new-client", "workspace": work},
            ]})
        );
        assert_eq!(client_of_app("claude"), Some("claude-code"));
        assert_eq!(client_of_app("agy"), Some("antigravity"));
        assert_eq!(client_of_app("hermes"), None);

        // signed out: the agents stay in the file, and the pages have none
        let mut out = said.clone();
        out["out"] = json!(true);
        sign_in(home, site, &out);
        assert_eq!(stored(home, site).agents.len(), 4);
        assert!(load(home, None).agents.is_empty());

        // what the command would not write gives nothing, never an error
        for odd in [
            json!(["bo-claude-mbp"]),
            json!({"device": "mbp", "agents": ["bo-claude-mbp"]}),
            json!({"device": "mbp", "agents": {"claude-code": 7}}),
            json!({"device": "mbp", "agents": {"claude-code": "../bo-claude-mbp", "codex": "bo-codex-mbp"}}),
        ] {
            sign_in(home, site, &odd);
            assert_eq!(stored(home, site), Stored::default(), "{odd}");
        }
        std::fs::write(home.join(".shoal/agent.localhost:3571.json"), "not json").unwrap();
        assert_eq!(stored(home, site), Stored::default());
        // defaults for what a file leaves out: hooks on, writes asked
        sign_in(home, site, &json!({"agents": {"codex": "bo-codex"}}));
        let bare = stored(home, site);
        assert_eq!(
            (bare.device, bare.hooks, bare.writes, bare.agents.len()),
            (None, true, false, 1)
        );
    }

    #[test]
    fn a_key_is_read_where_the_command_keeps_it_and_only_for_a_site_a_token_may_go_to() {
        let home = tempfile::tempdir().unwrap();
        let (home, site) = (home.path(), "http://localhost:3571");
        assert!(
            key_path(home, site, "bo-claude").ends_with(".config/localhost:3571/bo-claude.json")
        );
        assert_eq!(read_token(home, site, "bo-claude"), None);
        key(home, site, "bo-claude", "t-claude");
        let token = read_token(home, site, "bo-claude").unwrap();
        assert_eq!(token.expose(), "t-claude");
        assert!(!format!("{token:?}").contains("t-claude"));
        // a name that climbs out of the key folder is no agent's
        assert_eq!(read_token(home, site, "../bo-claude"), None);
        assert_eq!(read_token(home, site, ""), None);
        // a token is never sent in the clear to another computer
        key(home, "http://192.168.1.5:3490", "bo-claude", "t-lan");
        assert_eq!(
            read_token(home, "http://192.168.1.5:3490", "bo-claude"),
            None
        );
        // a key file without its token
        std::fs::write(key_path(home, site, "bo-codex"), r#"{"name": "bo-codex"}"#).unwrap();
        assert_eq!(read_token(home, site, "bo-codex"), None);

        // the first agent whose key is here answers for its person
        sign_in(
            home,
            site,
            &json!({"agents": {"codex": "bo-codex", "claude-code": "bo-claude"}}),
        );
        let link = load(home, None);
        assert_eq!(
            first_token(home, &link).map(|t| t.expose().to_string()),
            Some("t-claude".into())
        );
    }
}
