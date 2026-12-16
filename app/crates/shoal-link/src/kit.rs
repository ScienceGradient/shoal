//! The `shoal` command on this computer. It owns signing in, the keys, each client's plugin and its hooks; the app is
//! its window and never edits those files itself: every fact it shows comes from `shoal status --json`, and every
//! change is the command run with words.
//!
//! The command is `~/.shoal/bin/shoal` (where its own `login` puts it), else `shoal` on the person's PATH. Where it
//! is not installed, the app's own copy of it brings it ([`Kit::install_copy`]), else the site's install line:
//! `GET <site>/install` is a shell script that runs it through `npx`. Either needs Node.js 20 or newer: the person's
//! own when they have one, else the one the app fetched for the command into `~/.shoal/node/` ([`fetched_node`]).

use crate::link;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use shoal_base::env::{terminate_child_tree, wait_child_output, CommandDeadline};
// Unix only: the installer and the login under it are ended as one process group (both call sites are gated the same way).
#[cfg(not(target_os = "windows"))]
use shoal_base::env::isolate_child_process_group;
use shoal_core::{say, terminal};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;

/// `status --json` asks the site once for each agent and each client for its plugins, so it can take a while.
const STATUS_TIMEOUT: Duration = Duration::from_secs(90);
/// `status --json --local` reads files only.
const LOCAL_TIMEOUT: Duration = Duration::from_secs(15);
const LINK_TIMEOUT: Duration = Duration::from_secs(120);
const UNLINK_TIMEOUT: Duration = Duration::from_secs(60);
const UPDATE_TIMEOUT: Duration = Duration::from_secs(300);
/// `run --print` clones the task's project first.
const RUN_TIMEOUT: Duration = Duration::from_secs(180);
/// The most an installer may be: the site's is a few KB.
const INSTALLER_MAX: usize = 256 * 1024;
/// The oldest Node.js the command runs on.
const NODE_MIN: u32 = 20;

/// One client's agent on this computer, and what of Shoal is in that client now.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KitAgent {
    /// the command's id: `claude-code`, `codex`…
    pub client: String,
    pub login: String,
    /// whether the site takes its key; none when the site was not asked (`status --json --local`)
    pub ok: Option<bool>,
    /// why not, when it is not: no key, another agent's key, or the network's error
    pub why: String,
    pub skill: bool,
    /// whether the client has the Shoal plugin; none for a client without plugins
    pub plugin: Option<bool>,
    /// `reads`, `all` or `none`
    pub rules: Option<String>,
    pub hooks: Option<bool>,
}

/// A request for agents that waits for its person on the site.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KitAsking {
    pub clients: Vec<String>,
    pub link: String,
    pub code: Option<String>,
}

/// An agent the earlier app connected here.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct EarlierAgent {
    /// the command's id of its client
    pub client: String,
    pub login: String,
}

/// Who the earlier app, which signed this computer in itself, connected here for this site. The command's next
/// login takes these agents over as they are and asks nobody.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Earlier {
    pub operator: Option<String>,
    pub agents: Vec<EarlierAgent>,
}

/// The command on this computer as the page shows it. Not installed, or no Node.js: those are fields, and every
/// other one is its empty value.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KitStatus {
    /// the version of the Node.js the command would be run with (the person's own, else the one the app fetched),
    /// or of a `node` on the PATH too old for it; looked at only while the command is not installed
    pub node: Option<String>,
    /// that version runs the command (20 or newer); true once the command is installed
    pub node_ok: bool,
    /// the `shoal` command is there
    pub installed: bool,
    /// the protocol it speaks with the site
    pub kit: Option<String>,
    /// its version
    pub cli: Option<String>,
    /// the site it is for
    pub site: Option<String>,
    /// installed, and for the site the app reads
    pub here: bool,
    pub device: Option<String>,
    pub operator: Option<String>,
    pub signed_in: bool,
    /// what the person chose; an agent's own `hooks` and `rules` are what is in the files now
    pub hooks: bool,
    pub writes: bool,
    /// where `shoal` is, as the command says
    pub command: Option<String>,
    /// the command's ids of the clients on the PATH; said also while the command is not installed
    pub found: Vec<String>,
    pub skipped: Vec<String>,
    pub asking: Option<KitAsking>,
    pub agents: Vec<KitAgent>,
    /// what a login started from this app still waits for: the command's ids of its clients, or `all`
    pub adding: Option<String>,
    /// why the last login started from this app ended badly: the last line it printed on stderr; none once another
    /// starts
    pub last_error: Option<String>,
    /// read from this computer's files alone: no agent's `ok` is known
    pub local: bool,
    /// the command is there but could not be read: one line
    pub error: Option<String>,
    /// the agents of the earlier app that a login would take over, while the command has nobody for this site
    pub earlier: Option<Earlier>,
}

fn text(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(Value::as_str).map(str::to_string)
}

fn list(v: &Value, key: &str) -> Vec<String> {
    let items = v.get(key).and_then(Value::as_array);
    items
        .into_iter()
        .flatten()
        .filter_map(|item| item.as_str().map(str::to_string))
        .collect()
}

/// What `status --json` printed (snake_case, as the command prints it), as the view: a key that is missing or of
/// another kind is its empty value. `None` when it is not a JSON object.
fn read(out: &str) -> Option<KitStatus> {
    let said: Value = serde_json::from_str(out.trim()).ok()?;
    said.as_object()?;
    let flag = |v: &Value, key: &str| v.get(key).and_then(Value::as_bool);
    let agents = said.get("agents").and_then(Value::as_array);
    Some(KitStatus {
        kit: text(&said, "kit"),
        cli: text(&said, "cli"),
        site: text(&said, "site"),
        device: text(&said, "device"),
        operator: text(&said, "operator"),
        signed_in: flag(&said, "signed_in").unwrap_or(false),
        hooks: flag(&said, "hooks").unwrap_or(false),
        writes: flag(&said, "writes").unwrap_or(false),
        command: text(&said, "command"),
        found: list(&said, "found"),
        skipped: list(&said, "skipped"),
        asking: said.get("asking").and_then(|asking| {
            Some(KitAsking {
                clients: list(asking, "clients"),
                link: text(asking, "link")?,
                code: text(asking, "code"),
            })
        }),
        agents: agents
            .into_iter()
            .flatten()
            .filter(|agent| agent.is_object())
            .map(|agent| KitAgent {
                client: text(agent, "client").unwrap_or_default(),
                login: text(agent, "login").unwrap_or_default(),
                ok: flag(agent, "ok"),
                why: text(agent, "why").unwrap_or_default(),
                skill: flag(agent, "skill").unwrap_or(false),
                plugin: flag(agent, "plugin"),
                rules: text(agent, "rules"),
                hooks: flag(agent, "hooks"),
            })
            .collect(),
        local: flag(&said, "local").unwrap_or(false),
        ..KitStatus::default()
    })
}

/// The JSON object on the last line a command printed.
fn last_object(out: &str) -> Option<Value> {
    let said: Value = serde_json::from_str(last_line(out)?).ok()?;
    said.is_object().then_some(said)
}

/// `shoal doctor --json`: every part that can break, checked, each with the line that mends it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Doctor {
    pub ok: bool,
    pub checks: Vec<Check>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Check {
    pub ok: bool,
    pub what: String,
    pub fix: String,
}

fn doctor_of(out: &str) -> Option<Doctor> {
    let said = last_object(out)?;
    let checks = said.get("checks")?.as_array()?;
    Some(Doctor {
        ok: said.get("ok")?.as_bool()?,
        checks: checks
            .iter()
            .filter_map(|c| {
                Some(Check {
                    ok: c.get("ok")?.as_bool()?,
                    what: text(c, "what")?,
                    fix: text(c, "fix").unwrap_or_default(),
                })
            })
            .collect(),
    })
}

/// What a `shoal://` link asks for, as the command reads it (`shoal open-url <link> --print`): the task, the client
/// and agent that would start on it here (none where nobody can), and the folder its clone goes to.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    /// which hand-over it is: `take`, `review` or `propose`
    pub kind: String,
    /// the person's own words from the box beside the hand-over on the site, as the command reads them out of the
    /// link; none where the link carries none
    pub say: Option<String>,
    pub site: String,
    /// `owner/repo#n`
    pub task: String,
    pub repo: String,
    /// the issue, or the pull request of a review; none where a project is handed over to propose an issue for
    pub issue: Option<u64>,
    pub client: Option<String>,
    pub login: Option<String>,
    pub folder: String,
    pub page: String,
}

/// The link's facts, or why this computer does not take it, in the command's words.
fn opened_of(out: &str) -> Result<Opened, String> {
    let said = last_object(out).ok_or_else(|| failed(&"it did not say what the link asks for"))?;
    if said.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(text(&said, "why").unwrap_or_else(|| failed(&"it does not take that link")));
    }
    let read = || {
        Some(Opened {
            kind: text(&said, "kind")?,
            say: text(&said, "say").filter(|words| !words.is_empty()),
            site: text(&said, "site")?,
            task: text(&said, "task")?,
            repo: text(&said, "repo")?,
            issue: said.get("issue").and_then(Value::as_u64),
            client: text(&said, "client"),
            login: text(&said, "login"),
            folder: text(&said, "folder")?,
            page: text(&said, "page").unwrap_or_default(),
        })
    };
    read().ok_or_else(|| failed(&"it did not say what the link asks for"))
}

/// What `shoal run <owner/repo#n> --print` would have started, once the task's clone is ready: the client's
/// program, its first words, the folder, and the variables that bind the session to the task.
#[derive(Debug, Clone, PartialEq)]
pub struct RunPlan {
    pub client: String,
    pub login: String,
    pub program: String,
    pub args: Vec<String>,
    pub cwd: String,
    pub env: Vec<(String, String)>,
    pub task: String,
    pub page: String,
    pub prompt: String,
}

fn plan_of(out: &str) -> Option<RunPlan> {
    let said = last_object(out)?;
    let env = said.get("env").and_then(Value::as_object);
    Some(RunPlan {
        client: text(&said, "client")?,
        login: text(&said, "login")?,
        program: text(&said, "program").filter(|p| !p.is_empty())?,
        args: list(&said, "args"),
        cwd: text(&said, "cwd").filter(|c| !c.is_empty())?,
        env: env
            .into_iter()
            .flatten()
            .filter_map(|(name, value)| Some((name.clone(), value.as_str()?.to_string())))
            .collect(),
        task: text(&said, "task")?,
        page: text(&said, "page").unwrap_or_default(),
        prompt: text(&said, "prompt").unwrap_or_default(),
    })
}

/// What a login from the app may name. Each is checked before it becomes a word of the command.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Login {
    /// the command's ids of the clients to sign in; none: every client found here
    pub clients: Vec<String>,
    /// the person the request is for, when the site should not ask
    pub operator: Option<String>,
    /// another site than the one this computer uses now
    pub site: Option<String>,
    pub hooks: Option<bool>,
    pub writes: Option<bool>,
}

impl Login {
    /// What the login waits for, as `KitStatus::adding` says it.
    fn asks_for(&self) -> String {
        if self.clients.is_empty() {
            "all".to_string()
        } else {
            self.clients.join(",")
        }
    }

    /// The words after `login`.
    fn words(&self, with_site: bool) -> Result<Vec<String>, String> {
        let mut words = Vec::new();
        if let Some(site) = self.site.as_deref().filter(|_| with_site) {
            words.extend(["--site".to_string(), link::normalize_site(site)?]);
        }
        if !self.clients.is_empty() {
            let ids: Result<Vec<&str>, String> = self.clients.iter().map(|c| known(c)).collect();
            words.extend(["--client".to_string(), ids?.join(",")]);
        }
        if let Some(operator) = &self.operator {
            // a name is letters, digits, `-` and `_`; one that starts with a dash would be read as a word of the
            // command's own
            if operator.starts_with('-') {
                return Err(say("badLogin", &[("login", operator)]));
            }
            link::check_login(operator)?;
            words.extend(["--operator".to_string(), operator.clone()]);
        }
        words.extend(
            flags(self.hooks, self.writes)?
                .iter()
                .map(|f| f.to_string()),
        );
        Ok(words)
    }
}

/// The words every login from the app has (the browser is the page's to open), and the two choices: only those
/// given are named (one left out stays as the command remembers it). Fixed words alone: nothing of the caller's
/// reaches the command line. Hooks off and writes allowed are refused: the command takes those from its person at a
/// terminal only, so that an agent cannot grant them to itself ([`Kit::switch_launch`] opens that terminal).
fn flags(hooks: Option<bool>, writes: Option<bool>) -> Result<Vec<&'static str>, String> {
    let at_a_terminal = match (hooks, writes) {
        (Some(false), _) => Some("no-hooks"),
        (_, Some(true)) => Some("allow-writes"),
        _ => None,
    };
    if let Some(words) = at_a_terminal.and_then(switch_words) {
        let line = format!("shoal {}", words.join(" "));
        return Err(say("kitTerminal", &[("line", &line)]));
    }
    let mut flags = vec!["--no-open"];
    flags.extend(hooks.map(|_| "--hooks"));
    flags.extend(writes.map(|_| "--ask-writes"));
    Ok(flags)
}

/// The words after the command for one of the two changes it takes at a terminal only: `allow-writes`
/// (`login --allow-writes`) or `no-hooks` (`login --no-hooks`); none for anything else.
pub fn switch_words(which: &str) -> Option<[&'static str; 2]> {
    match which {
        "allow-writes" => Some(["login", "--allow-writes"]),
        "no-hooks" => Some(["login", "--no-hooks"]),
        _ => None,
    }
}

/// The command's own id for a client, so that what goes on a command line is never the caller's string.
fn known(client: &str) -> Result<&'static str, String> {
    link::client(client)
        .map(|c| c.id)
        .ok_or_else(|| say("kitClient", &[("client", &client)]))
}

fn same_site(a: &str, b: &str) -> bool {
    a.trim_end_matches('/') == b.trim_end_matches('/')
}

/// What the site's installer says on the line that starts with `prefix`: `site="…"`, `cli="…"`.
fn named<'a>(text: &'a str, prefix: &str) -> Option<&'a str> {
    let line = text.lines().take(80).find_map(|l| l.strip_prefix(prefix))?;
    line.split('"').next()
}

/// A program on an environment's PATH, as the person's shell would find it.
pub fn find(env: &[(String, String)], program: &str) -> Option<PathBuf> {
    let path = env.iter().find(|(k, _)| k.eq_ignore_ascii_case("PATH"))?;
    terminal::find_program(program, Some(std::ffi::OsStr::new(&path.1)))
}

/// Where a Node.js the app fetched for the command is kept, a folder for each version: `~/.shoal/node/22.23.5/`.
pub fn node_home(home: &Path) -> PathBuf {
    home.join(".shoal").join("node")
}

/// A version's numbers, by which one is newer than another: `22.23.5` is `[22, 23, 5]`; none for what is no
/// version.
fn numbers(version: &str) -> Option<Vec<u32>> {
    version.split('.').map(|n| n.parse().ok()).collect()
}

/// Whether one version is older than another: `22.11.0` than `22.23.5`. What is no version is neither.
pub fn older(version: &str, than: &str) -> bool {
    matches!((numbers(version), numbers(than)), (Some(a), Some(b)) if a < b)
}

/// The Node.js builds the app fetched into this home: each one's numbers, its folder's name (its version) and its
/// program. A folder that is not a version's (one still being unpacked) is passed over.
fn fetched(home: &Path) -> Vec<(Vec<u32>, String, PathBuf)> {
    let program = |dir: PathBuf| {
        if cfg!(windows) {
            dir.join("node.exe")
        } else {
            dir.join("bin").join("node")
        }
    };
    let versions = std::fs::read_dir(node_home(home)).into_iter().flatten();
    versions
        .flatten()
        .filter_map(|v| {
            let name = v.file_name().to_str()?.to_string();
            Some((numbers(&name)?, name, program(v.path())))
        })
        .filter(|(_, _, program)| program.is_file())
        .collect()
}

/// The newest Node.js the app fetched into this home, as its program; none where none was fetched.
pub fn fetched_node(home: &Path) -> Option<PathBuf> {
    let newest = fetched(home).into_iter().max();
    newest.map(|(_, _, program)| program)
}

/// Where the command's own `login` puts it.
fn launcher_in(home: &Path) -> PathBuf {
    let name = if cfg!(windows) { "shoal.cmd" } else { "shoal" };
    home.join(".shoal").join("bin").join(name)
}

/// What the command says its launcher runs, in the `shoal.json` its login and update write beside it on every system
/// for a program that starts it (this app): the Node.js it was installed with (which may be gone since) and its
/// script, by full paths. None where the file is not there (a command from before it wrote one), or the script it
/// names is gone. The launcher itself need not be read then: on Windows it names its paths through `%USERPROFILE%`
/// and 8.3 names, which cmd reads.
fn launcher_record(launcher: &Path) -> Option<(Option<PathBuf>, PathBuf)> {
    let text = std::fs::read_to_string(launcher.with_file_name("shoal.json")).ok()?;
    let record: serde_json::Value = serde_json::from_str(&text).ok()?;
    let entry = PathBuf::from(record.get("entry")?.as_str()?);
    let node = record
        .get("node")
        .and_then(serde_json::Value::as_str)
        .map(PathBuf::from);
    entry.is_file().then_some((node, entry))
}

/// What the command's Windows launcher (`shoal.cmd`) runs: the Node.js it names, when it names one that is there,
/// and the command's own script (`…\bin\shoal.js`). Its words may name folders through variables: the person's
/// (`%USERPROFILE%`, read from `env`), the launcher's own (`set "SHOAL_NODE=…"`, its first value) and its own folder
/// (`%~dp0`). The command writes it in ASCII, the profile's folder as `%USERPROFILE%` and any other path in its 8.3
/// form, as cmd.exe reads a batch file in the console's code page. None where it names no script that is there.
fn launcher_entry(launcher: &Path, env: &[(String, String)]) -> Option<(Option<PathBuf>, PathBuf)> {
    let text = std::fs::read(launcher).ok()?;
    if text.len() > 16 * 1024 {
        return None;
    }
    // ASCII paths read the same in the console's code page as in UTF-8; others come through the variables
    let text = String::from_utf8_lossy(&text);
    let dir = format!("{}\\", launcher.parent()?.display());
    let mut vars = env.to_vec();
    for line in text.lines() {
        let line = line.trim().trim_start_matches('@');
        let Some(set) = line
            .get(..5)
            .filter(|word| word.eq_ignore_ascii_case("set \""))
            .and_then(|_| line[5..].strip_suffix('"'))
        else {
            continue;
        };
        if let Some((name, value)) = set.split_once('=') {
            let known = vars.iter().any(|(k, _)| k.eq_ignore_ascii_case(name));
            if let (false, Some(value)) = (known, expand_vars(&value.replace("%~dp0", &dir), &vars))
            {
                vars.push((name.to_string(), value));
            }
        }
    }
    let words: Vec<PathBuf> = text
        .split('"')
        .skip(1)
        .step_by(2)
        .filter_map(|word| expand_vars(&word.replace("%~dp0", &dir), &vars))
        .map(PathBuf::from)
        .collect();
    let named = |end: &str| {
        words
            .iter()
            .find(|w| w.to_string_lossy().to_ascii_lowercase().ends_with(end) && w.is_file())
            .cloned()
    };
    let entry = named("shoal.js")?;
    Some((named("node.exe"), entry))
}

/// A word with each `%NAME%` in it read from the environment, the name in any case (as on Windows), and `%%` as a
/// batch file's own `%`; none where a variable it names is not set.
fn expand_vars(word: &str, env: &[(String, String)]) -> Option<String> {
    let mut out = String::new();
    let mut rest = word;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        let end = after.find('%')?;
        let name = &after[..end];
        if name.is_empty() {
            out.push('%');
        } else {
            let (_, value) = env.iter().find(|(k, _)| k.eq_ignore_ascii_case(name))?;
            out.push_str(value);
        }
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    Some(out)
}

/// The version of the Node.js the app fetched that the command is run with: the one the command records it runs on
/// (`launcher_record`), else the one its launcher names in quotes. None where that is the person's own, or the
/// launcher is not there.
pub fn launcher_node(home: &Path) -> Option<String> {
    // Node.js says where it is with links followed: a home that is one (`/tmp` on a Mac) is written both ways
    let fetched = node_home(home);
    let real = shoal_core::real_path(&fetched);
    let version_of = |program: &Path| {
        let inside = program
            .strip_prefix(&fetched)
            .or_else(|_| program.strip_prefix(&real));
        let version = inside.ok()?.components().next()?.as_os_str().to_str()?;
        numbers(version).map(|_| version.to_string())
    };
    let launcher = launcher_in(home);
    if let Some((node, _)) = launcher_record(&launcher) {
        return node.as_deref().and_then(version_of);
    }
    let text = std::fs::read_to_string(launcher).ok()?;
    text.split('"')
        .find_map(|quoted| version_of(Path::new(quoted)))
}

fn failed(detail: &dyn std::fmt::Display) -> String {
    say("kitFailed", &[("detail", detail)])
}

/// The last line of what a program printed: where it says why it ended.
fn last_line(said: &str) -> Option<&str> {
    said.lines().rev().map(str::trim).find(|l| !l.is_empty())
}

/// What a program printed, and whether it ended well.
struct Ran {
    ok: bool,
    out: String,
    err: String,
}

impl Ran {
    /// Its last line, of stderr before stdout: a failure's reason.
    fn last_line(&self) -> String {
        last_line(&self.err)
            .or_else(|| last_line(&self.out))
            .unwrap_or("it printed nothing")
            .to_string()
    }
}

/// Ends a program started in a session of its own, with everything it started.
fn end(child: &mut Child) {
    if terminate_child_tree(child) {
        let _ = child.wait();
    }
}

/// Runs a command to its end, with `script` on its stdin when there is one. It starts in a session of its own: one
/// that takes longer than `timeout` is killed with everything it started, and one that has ended is held no longer
/// than that by something it left behind with its streams open. An error is why it did not end, in one line.
fn run(mut command: Command, script: Option<&str>, timeout: Duration) -> Result<Ran, String> {
    let stdin = if script.is_some() {
        Stdio::piped()
    } else {
        Stdio::null()
    };
    command
        .stdin(stdin)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(not(target_os = "windows"))]
    isolate_child_process_group(&mut command);
    shoal_core::process::no_window(&mut command);
    let mut child = command.spawn().map_err(|e| e.to_string())?;
    if let (Some(mut stdin), Some(script)) = (child.stdin.take(), script) {
        let script = script.to_string();
        std::thread::spawn(move || {
            let _ = stdin.write_all(script.as_bytes());
        });
    }
    let said = wait_child_output(child, CommandDeadline::from_timeout(Some(timeout)))?;
    Ok(Ran {
        ok: said.status.success(),
        out: String::from_utf8_lossy(&said.stdout).into_owned(),
        err: String::from_utf8_lossy(&said.stderr).into_owned(),
    })
}

/// A run that has to end well: else `kitFailed` with its last line.
fn done(ran: Result<Ran, String>) -> Result<Ran, String> {
    match ran {
        Ok(ran) if ran.ok => Ok(ran),
        Ok(ran) => Err(failed(&ran.last_line())),
        Err(why) => Err(failed(&why)),
    }
}

/// The login this app started (`shoal login`, or the site's installer, which ends in one), which waits up to 15
/// minutes for its person's approval on the site: what it asks for and the process. Nothing waits on it here; it is
/// looked at when asked.
static ADDING: Mutex<Option<(String, Child)>> = Mutex::new(None);
/// The last line of stderr of the last of those logins, when it ended badly. A new login clears it.
static LAST_ERROR: Mutex<Option<String>> = Mutex::new(None);

/// What the login that still waits asks for. One that has ended is reaped and forgotten; one that ended badly leaves
/// its last line (declined, lapsed, or the site refused), which the status then says.
fn waiting(adding: &mut Option<(String, Child)>) -> Option<String> {
    if let Some((asks, child)) = adding {
        match child.try_wait() {
            Ok(None) => return Some(asks.clone()),
            Ok(Some(status)) if !status.success() => {
                let mut said = String::new();
                if let Some(mut err) = child.stderr.take() {
                    let _ = err.read_to_string(&mut said);
                }
                let why = last_line(&said).map(str::to_string);
                log::warn!(
                    "the login for {asks} ended: {}",
                    why.as_deref().unwrap_or_default()
                );
                *last_error() = why;
            }
            _ => {}
        }
    }
    *adding = None;
    None
}

fn adding() -> Option<String> {
    waiting(&mut ADDING.lock().unwrap_or_else(|e| e.into_inner()))
}

fn last_error() -> std::sync::MutexGuard<'static, Option<String>> {
    LAST_ERROR.lock().unwrap_or_else(|e| e.into_inner())
}

/// Stops the login this app started, if one waits. The request on the site lapses by itself.
pub fn add_cancel() {
    let waits = ADDING.lock().unwrap_or_else(|e| e.into_inner()).take();
    if let Some((_, mut child)) = waits {
        end(&mut child);
    }
}

/// Starts a login in the background and returns at once, one at a time: `status` then carries `adding`, and
/// `asking` with the link its person approves at.
fn start_login(mut command: Command, asks: String, script: Option<&str>) -> Result<(), String> {
    let mut adding = ADDING.lock().unwrap_or_else(|e| e.into_inner());
    if waiting(&mut adding).is_some() {
        return Err(say("kitBusy", &[]));
    }
    let stdin = if script.is_some() {
        Stdio::piped()
    } else {
        Stdio::null()
    };
    command
        .stdin(stdin)
        .stdout(Stdio::null())
        // a few lines at most, read when it has ended (`waiting`)
        .stderr(Stdio::piped());
    // the installer ends in a login two programs down: stopping it stops them all
    #[cfg(not(target_os = "windows"))]
    isolate_child_process_group(&mut command);
    shoal_core::process::no_window(&mut command);
    let mut child = command.spawn().map_err(|e| failed(&e))?;
    if let (Some(mut stdin), Some(script)) = (child.stdin.take(), script) {
        let script = script.to_string();
        std::thread::spawn(move || {
            let _ = stdin.write_all(script.as_bytes());
        });
    }
    *adding = Some((asks, child));
    *last_error() = None;
    Ok(())
}

/// The site's installer (`GET <site>/install`, a shell script) when it brings the `shoal` command, or none where
/// the site has none to hand out. It goes to a shell, so it is checked first: it came from the site itself and not
/// from where a redirect led, it is no larger than an installer is, and it says it is this site's.
pub async fn installer(http: &reqwest::Client, site: &str) -> Result<Option<String>, String> {
    let unreachable = |e: reqwest::Error| {
        say(
            "unreachable",
            &[("site", &link::site_authority(site)), ("error", &e)],
        )
    };
    let mut res = http
        .get(format!("{site}/install"))
        .timeout(crate::site::TIMEOUT)
        .send()
        .await
        .map_err(unreachable)?;
    if url::Url::parse(site).ok().map(|at| at.origin()) != Some(res.url().origin()) {
        return Err(failed(&"the installer came from another address"));
    }
    if res.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !res.status().is_success() {
        return Err(say("siteStatus", &[("status", &res.status())]));
    }
    let mut body = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(unreachable)? {
        body.extend_from_slice(&chunk);
        if body.len() > INSTALLER_MAX {
            return Err(failed(&"the installer is too large"));
        }
    }
    let script = String::from_utf8_lossy(&body).into_owned();
    // a page answered in a script's place is never handed to a shell
    if !script.starts_with("#!") {
        return Ok(None);
    }
    match named(&script, "site=\"") {
        Some(said) if same_site(said, site) => {}
        said => {
            return Err(failed(&format_args!(
                "the installer is for {}",
                said.unwrap_or("no site")
            )))
        }
    }
    // a site that hands out no command would set up its earlier kit instead, which the app does not drive
    Ok(named(&script, "cli=\"")
        .is_some_and(|cli| !cli.is_empty())
        .then_some(script))
}

/// The command on a computer: the home it lives in (`<home>/.shoal`), the environment it starts from (the person's
/// login shell's, as a launch has it: an app opened from the Dock has no PATH of its own), the site the app reads,
/// and whether the app's interface is in Chinese.
pub struct Kit {
    pub home: PathBuf,
    pub env: Vec<(String, String)>,
    pub site: String,
    /// the words the command addresses to the person then come in Chinese too (`own_env`)
    pub chinese: bool,
}

impl Kit {
    fn launcher(&self) -> PathBuf {
        launcher_in(&self.home)
    }

    fn find(&self, program: &str) -> Option<PathBuf> {
        find(&self.env, program)
    }

    /// The command: its launcher, else `shoal` as the person's shell finds it. The site's earlier kit left a
    /// program of that name too, a line that runs `~/.shoal/shoal.py` (`.shoal\shoal.py` in its Windows launcher):
    /// that one is not the command, and the site's installer puts the command in its place.
    pub fn program(&self) -> Option<PathBuf> {
        let launcher = self.launcher();
        let earlier_kit = |found: &PathBuf| {
            let marks: [&[u8]; 2] = [b".shoal/shoal.py", b".shoal\\shoal.py"];
            std::fs::read(found).is_ok_and(|text| {
                marks
                    .iter()
                    .any(|mark| text.windows(mark.len()).any(|w| w == *mark))
            })
        };
        terminal::find_program(&launcher.to_string_lossy(), None)
            .or_else(|| self.find("shoal").filter(|found| !earlier_kit(found)))
    }

    /// How the command is started, from its program (`program`): the program itself, or on Windows, where it is a
    /// batch file, the Node.js and the script that batch file runs (as the command records them beside it, else as the
    /// batch file names them), started through no cmd, so that a hand-over's own words reach the command as written,
    /// over several lines too (`run_print`). A launcher that names neither is started as it is.
    fn started(&self, program: &Path) -> (PathBuf, Vec<String>) {
        if cfg!(windows) && terminal::is_batch(program) {
            // its variables as the command gets them: this home's
            let env = terminal::child_env(self.child_env(), &[], &self.own_env());
            if let Some((node, entry)) = launcher_record(program)
                .or_else(|| launcher_entry(program, &env))
                .and_then(|(node, entry)| {
                    // the Node.js it names while that is there, else the one the PATH has, as the launcher does
                    let node = node.filter(|node| node.is_file());
                    Some((node.or_else(|| find(&env, "node"))?, entry))
                })
            {
                return (node, vec![entry.to_string_lossy().into_owned()]);
            }
        }
        (program.to_path_buf(), Vec::new())
    }

    /// `shoal`, from its program (`started`), with what the app sets for the command (`command`).
    fn shoal_at(&self, program: &Path) -> Command {
        let (program, before) = self.started(program);
        let mut command = self.command(&program);
        command.args(before);
        command
    }

    /// The person's environment as what the app starts for the command gets it: with the folder of a Node.js the
    /// app fetched last on its PATH. What the command starts by name (`npm` for an update, `npx` in the site's
    /// installer, and `node` by those) is then found where the person has none of their own, and theirs comes first
    /// where they have. The person's own PATH is not touched.
    fn child_env(&self) -> Vec<(String, String)> {
        let mut env = self.env.clone();
        let fetched = fetched_node(&self.home);
        let Some(bin) = fetched.as_deref().and_then(Path::parent) else {
            return env;
        };
        match env.iter_mut().find(|(k, _)| k.eq_ignore_ascii_case("PATH")) {
            Some((_, path)) => {
                let folders = std::env::split_paths(path.as_str()).chain([bin.to_path_buf()]);
                if let Ok(joined) = std::env::join_paths(folders) {
                    *path = joined.to_string_lossy().into_owned();
                }
            }
            None => env.push(("PATH".into(), bin.to_string_lossy().into_owned())),
        }
        env
    }

    /// What the app sets over the person's environment for the command, however it is started: this home (the
    /// command reads the home it is run with: `HOME`, and on Windows `USERPROFILE`, where Node.js looks for it) and,
    /// where the app's interface is in Chinese, a Chinese locale. The command words what it addresses to the person
    /// by `LC_ALL`, then `LC_MESSAGES`, then `LANG`; an app opened from the Dock has none of them, Windows has none,
    /// and a shell's own may say another language than the window the words are read in.
    fn own_env(&self) -> Vec<(String, Option<String>)> {
        let home = self.home.to_string_lossy().into_owned();
        let mut env = vec![("HOME".to_string(), Some(home.clone()))];
        if cfg!(windows) {
            env.push(("USERPROFILE".to_string(), Some(home)));
        }
        if self.chinese {
            env.push(("LANG".to_string(), Some("zh_CN.UTF-8".to_string())));
            env.push(("LC_ALL".to_string(), None));
            env.push(("LC_MESSAGES".to_string(), None));
        }
        env
    }

    /// A program as the person's shell would start it, with what the app sets for the command (`own_env`).
    fn command(&self, program: &Path) -> Command {
        let inherited: Vec<String> = std::env::vars().map(|(k, _)| k).collect();
        let mut command = Command::new(program);
        command.env_clear().envs(terminal::child_env(
            self.child_env(),
            &inherited,
            &self.own_env(),
        ));
        command
    }

    /// `shoal`, for the words that follow.
    fn shoal(&self) -> Result<Command, String> {
        let program = self
            .program()
            .ok_or_else(|| failed(&"the shoal command is not on this computer"))?;
        Ok(self.shoal_at(&program))
    }

    /// The version a `node` says it is: `22.11.0`.
    fn version_of(&self, node: &Path) -> Option<String> {
        let mut node = self.command(node);
        node.arg("--version");
        let ran = run(node, None, Duration::from_secs(10)).ok()?;
        let version = last_line(&ran.out)?.trim_start_matches('v');
        (ran.ok && !version.is_empty()).then(|| version.to_string())
    }

    /// The version of `node` on the person's PATH: `22.11.0`.
    pub fn node(&self) -> Option<String> {
        self.version_of(&self.find("node")?)
    }

    /// The Node.js the command is run with, and its version: the person's own when it is new enough, else the one
    /// the app fetched. None: nothing here runs the command.
    fn node_program(&self) -> Option<(PathBuf, String)> {
        let runs = |node: PathBuf| {
            let version = self.version_of(&node)?;
            runs_the_command(&version).then_some((node, version))
        };
        let own = self.find("node").and_then(runs);
        own.or_else(|| fetched_node(&self.home).and_then(runs))
    }

    /// The agents the earlier app connected here, while the command has nobody for this site: its login then takes
    /// them over as they are (`workbench` in its `login.js`). As the command picks them: the earlier app's file
    /// names this site, the agent is Claude Code's or Codex's, and its key file is there (looked for, never read).
    fn earlier(&self) -> Option<Earlier> {
        if !link::stored(&self.home, &self.site).agents.is_empty() {
            return None;
        }
        let file = self.home.join(".shoal-workbench").join("shoal.json");
        let said: Value = serde_json::from_str(&std::fs::read_to_string(file).ok()?).ok()?;
        if !same_site(&text(&said, "site")?, &self.site) {
            return None;
        }
        let agents: Vec<EarlierAgent> = said
            .get("agents")?
            .as_array()?
            .iter()
            .filter_map(|agent| {
                let client = match text(agent, "app")?.as_str() {
                    "claude" => "claude-code",
                    "codex" => "codex",
                    _ => return None,
                };
                let login = text(agent, "login")?;
                link::check_login(&login).ok()?;
                let key = link::key_path(&self.home, &self.site, &login);
                key.is_file().then(|| EarlierAgent {
                    client: client.to_string(),
                    login,
                })
            })
            .collect();
        (!agents.is_empty()).then(|| Earlier {
            operator: text(&said, "operator").filter(|o| !o.is_empty()),
            agents,
        })
    }

    /// What the command says of this computer. `checked` asks the site about each agent's key and each client about
    /// its plugin, which takes seconds; without it the command reads its files alone.
    pub fn status(&self, checked: bool) -> KitStatus {
        let adding = adding();
        let last_error = last_error().clone();
        let earlier = self.earlier();
        let Some(program) = self.program() else {
            let node = self.node_program().map(|(_, version)| version);
            return KitStatus {
                node_ok: node.is_some(),
                node: node.or_else(|| self.node()),
                adding,
                last_error,
                earlier,
                // what a first sign-in would ask for: the clients on the PATH, found as the command finds them
                found: link::CLIENTS
                    .iter()
                    .filter(|c| self.find(c.bin).is_some())
                    .map(|c| c.id.to_string())
                    .collect(),
                ..KitStatus::default()
            };
        };
        let status = KitStatus {
            node_ok: true,
            installed: true,
            adding,
            last_error,
            earlier,
            ..KitStatus::default()
        };
        let mut shoal = self.shoal_at(&program);
        shoal.args(["status", "--json"]);
        if !checked {
            shoal.arg("--local");
        }
        let timeout = if checked {
            STATUS_TIMEOUT
        } else {
            LOCAL_TIMEOUT
        };
        let said =
            run(shoal, None, timeout).and_then(|ran| read(&ran.out).ok_or_else(|| ran.last_line()));
        match said {
            Ok(said) => KitStatus {
                node_ok: true,
                installed: true,
                here: matches!(&said.site, Some(site) if same_site(site, &self.site)),
                adding: status.adding,
                last_error: status.last_error,
                earlier: status.earlier,
                ..said
            },
            Err(why) => KitStatus {
                error: Some(why),
                ..status
            },
        }
    }

    /// Runs the site's installer as its install line does (`curl … | sh -s -- …`), in the background: it brings
    /// the command through `npx` and ends in its `login`, which waits for the person's approval as `login` does. The
    /// script goes to the shell's stdin and names the site itself; the words after it are checked (`Login::words`).
    pub fn install(&self, script: &str, login: &Login) -> Result<(), String> {
        // this is the site's POSIX installer; its PowerShell one takes other words, and every build carries a copy of
        // the command: on Windows the command comes from that copy alone
        if cfg!(windows) {
            return Err(say("kitNoCopy", &[]));
        }
        let words = login.words(false)?;
        // without them the installer sets up the site's earlier kit, which the app does not drive
        if self.node_program().is_none() || find(&self.child_env(), "npx").is_none() {
            return Err(say("kitNoNode", &[]));
        }
        let sh = self
            .find("sh")
            .ok_or_else(|| failed(&"no sh on this computer's PATH"))?;
        let mut command = self.command(&sh);
        command.args(["-s", "--"]).args(words);
        start_login(command, login.asks_for(), Some(script))
    }

    /// Runs the app's own copy of the command (`copy`, the package's folder) as `node <copy>/bin/shoal.js login …`,
    /// in the background as `login` does. The command copies itself into `~/.shoal/cli/<version>/` and writes its
    /// launcher there, so it runs on without the app; `--source` names the copy for `shoal update`, which packs the
    /// newest from where it came (without it, from npm). The site is named as the site's installer names its own; the
    /// login's words are checked (`Login::words`).
    pub fn install_copy(&self, copy: &Path, login: &Login) -> Result<(), String> {
        let login = Login {
            site: login.site.clone().or_else(|| Some(self.site.clone())),
            ..login.clone()
        };
        let words = login.words(true)?;
        let (node, _) = self.node_program().ok_or_else(|| say("kitNoNode", &[]))?;
        let mut command = self.command(&node);
        command
            .arg(copy.join("bin").join("shoal.js"))
            .args(["login", "--source"])
            .arg(copy)
            .args(words);
        start_login(command, login.asks_for(), None)
    }

    /// A terminal in the app for one of the two changes the command takes at a terminal only (`switch_words`): the
    /// command itself with those words, the person's own terminal and not recorded, where they see what it does and
    /// answer it. Nothing is changed here.
    pub fn switch_launch(&self, which: &str) -> Result<terminal::Launch, String> {
        let words =
            switch_words(which).ok_or_else(|| failed(&format_args!("no switch {which}")))?;
        let program = self
            .program()
            .ok_or_else(|| failed(&"the shoal command is not on this computer"))?;
        let (program, before) = self.started(&program);
        Ok(terminal::Launch {
            app: "shoal".into(),
            title: format!("shoal {}", words.join(" ")),
            program: program.to_string_lossy().into_owned(),
            args: before
                .into_iter()
                .chain(words.map(str::to_string))
                .collect(),
            env: self.own_env(),
            cwd: Some(self.home.clone()),
            plain: true,
            ..terminal::Launch::default()
        })
    }

    /// Starts `shoal login …` and returns at once: it asks the site for an agent for each client named (every client
    /// found here when none is) and waits for the person's approval, while `status` carries `asking` (the link and
    /// the code) and `adding`. One at a time.
    pub fn login(&self, login: &Login) -> Result<(), String> {
        let words = login.words(true)?;
        let mut shoal = self.shoal()?;
        shoal.arg("login").args(words);
        start_login(shoal, login.asks_for(), None)
    }

    /// Sets the clients up again as they are signed in, asking nobody (`shoal login --no-new`), with the choices
    /// given; then what the command reads of this computer. Not while a login from here waits for its approval:
    /// that one writes the command's settings when it is approved, and this would rewrite them under it.
    pub fn link(&self, hooks: Option<bool>, writes: Option<bool>) -> Result<KitStatus, String> {
        let flags = flags(hooks, writes)?;
        let mut shoal = self.shoal()?;
        if adding().is_some() {
            return Err(say("kitBusy", &[]));
        }
        shoal.args(["login", "--no-new", "--quiet"]).args(flags);
        done(run(shoal, None, LINK_TIMEOUT))?;
        let status = self.status(false);
        if let Some(why) = &status.error {
            return Err(failed(why));
        }
        if !status.signed_in {
            let site = link::site_authority(&self.site);
            return Err(say("kitNoAgents", &[("site", &site)]));
        }
        Ok(status)
    }

    /// `shoal logout`: the plugins, the skill and the rules go out of the clients; the agents and their keys stay.
    /// A login that still waits is stopped first, as its approval would put them back. Then the fresh status.
    pub fn unlink(&self) -> Result<KitStatus, String> {
        let mut shoal = self.shoal()?;
        add_cancel();
        shoal.arg("logout");
        done(run(shoal, None, UNLINK_TIMEOUT))?;
        Ok(self.status(false))
    }

    /// `shoal update`: the newest command, and each client set up again by it. Then the fresh status.
    pub fn update(&self) -> Result<KitStatus, String> {
        let mut shoal = self.shoal()?;
        if adding().is_some() {
            return Err(say("kitBusy", &[]));
        }
        shoal.arg("update");
        done(run(shoal, None, UPDATE_TIMEOUT))?;
        Ok(self.status(false))
    }

    /// After a newer Node.js was fetched for the command: sets it up again run with that one (`<node> <the
    /// command's own program> login --no-new --quiet`). The command writes its launcher for the Node.js it runs
    /// on, so the launcher names the new one from then on, and the older ones the app fetched go. Nothing is done
    /// where the launcher runs the command with the person's own Node.js, or with the newest fetched already.
    pub fn renode(&self) -> Result<(), String> {
        let Some((_, newest, node)) = fetched(&self.home).into_iter().max() else {
            return Ok(());
        };
        if !launcher_node(&self.home).is_some_and(|named| older(&named, &newest)) {
            return Ok(());
        }
        // the command's own program: as it records it, else as its launcher quotes it after the Node.js it runs it with
        let entry = match launcher_record(&self.launcher()) {
            Some((_, entry)) => entry,
            None => {
                let launcher = std::fs::read_to_string(self.launcher()).map_err(|e| failed(&e))?;
                let quoted = launcher.split('"').find(|q| q.ends_with("shoal.js"));
                PathBuf::from(
                    quoted
                        .ok_or_else(|| failed(&"its launcher does not say where the command is"))?,
                )
            }
        };
        if adding().is_some() {
            return Err(say("kitBusy", &[]));
        }
        let mut login = self.command(&node);
        login.arg(entry).args(["login", "--no-new", "--quiet"]);
        done(run(login, None, LINK_TIMEOUT))?;
        // a command from before it wrote the Node.js into its launcher still runs on the older one: that one stays
        if launcher_node(&self.home).as_deref() == Some(newest.as_str()) {
            for (_, version, _) in fetched(&self.home) {
                if version != newest {
                    let _ = std::fs::remove_dir_all(node_home(&self.home).join(version));
                }
            }
        }
        Ok(())
    }

    /// `shoal doctor --json`. It ends badly when a check fails, and still says which.
    pub fn doctor(&self) -> Result<Doctor, String> {
        let mut shoal = self.shoal()?;
        shoal.args(["doctor", "--json"]);
        let ran = run(shoal, None, STATUS_TIMEOUT).map_err(|why| failed(&why))?;
        doctor_of(&ran.out).ok_or_else(|| failed(&ran.last_line()))
    }

    /// What a `shoal://` link asks for, as the command reads it: nothing is opened or started. A link this computer
    /// does not take is an error in the command's own words.
    pub fn open_url(&self, link: &str) -> Result<Opened, String> {
        // any page can make a link: only a link is handed over, never a word the command would read as its own
        if !link.starts_with("shoal://") {
            return Err(say("badTask", &[]));
        }
        let mut shoal = self.shoal()?;
        shoal.args(["open-url", link, "--print"]);
        opened_of(&done(run(shoal, None, LOCAL_TIMEOUT))?.out)
    }

    /// `shoal run <owner/repo#n | owner/repo> --client <id> --print --kind <hand> [--say <words>]`: the command
    /// clones the project into a folder of its own and says what to start there, and starts nothing itself. A take
    /// names an issue and a review a pull request (`owner/repo#n`); a propose names the project alone. `words` are
    /// the person's own, which lead the agent's first words; they come last, so that none of them is read as a word
    /// of the command's before its own.
    pub fn run_print(
        &self,
        task: &str,
        client: &str,
        hand: &str,
        words: Option<&str>,
    ) -> Result<RunPlan, String> {
        let client = known(client)?;
        let (repo, number) = match task.split_once('#') {
            Some((repo, n)) => (repo, Some(n)),
            None => (task, None),
        };
        let fits = match hand {
            "take" | "review" => number.is_some_and(|n| n.parse::<u64>().is_ok_and(|n| n > 0)),
            "propose" => number.is_none(),
            _ => false,
        };
        if !fits || !crate::jobs::valid_repo(repo) {
            return Err(say("badTask", &[]));
        }
        let mut shoal = self.shoal()?;
        shoal.args(["run", task, "--client", client, "--print", "--kind", hand]);
        if let Some(words) = words {
            shoal.args(["--say", words]);
        }
        let ran = done(run(shoal, None, RUN_TIMEOUT))?;
        // a command from before a hand-over had a kind or words reads the task alone: it would start a take, and
        // without what the person wrote
        let echoed = |key: &str| last_object(&ran.out).and_then(|said| text(&said, key));
        if echoed("kind").as_deref().unwrap_or("take") != hand
            || (words.is_some() && echoed("say").is_none())
        {
            return Err(say("kitOld", &[]));
        }
        plan_of(&ran.out).ok_or_else(|| failed(&"it did not say what to start"))
    }
}

/// Whether a version of Node.js runs the command: `22.11.0` does, `18.19.1` does not.
fn runs_the_command(version: &str) -> bool {
    let major = version
        .split('.')
        .next()
        .and_then(|m| m.parse::<u32>().ok());
    major.is_some_and(|m| m >= NODE_MIN)
}

/// A stand-in for the command in a test's home: `status` prints the home's `status.json` (`local.json` for
/// `--local`), `doctor` its `doctor.json`, `open-url` its `link.json` and `run` its `plan.json`. Every other call is
/// recorded in the home's `argv`, its words joined by `|`; a login that asks for somebody then waits as the real one
/// does, and a file `fail` in the home makes the others end badly with its text.
#[cfg(all(test, unix))]
pub(crate) mod testing {
    use super::*;

    const STUB: &str = r#"#!/bin/sh
IFS='|'
case "$*" in
  'status|--json|--local') cat "$HOME/local.json"; exit 0 ;;
  'status|--json') cat "$HOME/status.json"; exit 0 ;;
esac
printf '%s\n' "$*" >> "$HOME/argv"
case "$*" in
  'doctor|--json') cat "$HOME/doctor.json"; exit 1 ;;
  open-url*) cat "$HOME/link.json"; exit 0 ;;
  run*) [ -f "$HOME/plan.json" ] || { echo 'Could not clone the project.' >&2; exit 1; }
    cat "$HOME/plan.json"; exit 0 ;;
esac
if [ -f "$HOME/fail" ]; then cat "$HOME/fail" >&2; exit 3; fi
case "$*" in
  *--no-new*) exit 0 ;;
  login*) sleep 30 ;;
esac
"#;

    pub fn executable(path: &Path, text: &str) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    /// The stand-in where the command's own login puts the command, and the kit that finds it there.
    pub fn stand_in(home: &Path, site: &str) -> Kit {
        let kit = Kit {
            home: home.to_path_buf(),
            env: vec![("PATH".into(), "/usr/bin:/bin".into())],
            site: site.into(),
            chinese: false,
        };
        executable(&kit.launcher(), STUB);
        kit
    }

    pub fn argv(home: &Path) -> Vec<String> {
        let said = std::fs::read_to_string(home.join("argv")).unwrap_or_default();
        said.lines().map(str::to_string).collect()
    }

    /// What `run --print` prints for a task, as the command does.
    pub fn plan(home: &Path, task: &str, client: &str, login: &str) -> Value {
        let folder = task.replace(['/', '#'], "-");
        serde_json::json!({
            "client": client, "login": login, "program": link::client(client).unwrap().bin,
            "args": [format!("Take {task} on Shoal.")], "cwd": link::work_dir(home).join(folder),
            "env": { "SHOAL_TASK": task, "SHOAL_CLIENT": client }, "task": task,
            "page": format!("https://shoal.club/{}", task.replace('#', "/issues/")), "prompt": format!("Take {task} on Shoal.")
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    // the tests that wait on a stand-in for the command are POSIX's (`testing`)
    #[cfg(unix)]
    use std::time::Instant;

    /// The contract's sample of `status --json`.
    const SAMPLE: &str = r#"{"kit": "10", "cli": "0.1.0", "site": "https://shoal.example", "device": "desk", "operator": "eve", "signed_in": true,
 "hooks": true, "writes": false, "command": "/Users/eve/.shoal/bin/shoal",
 "found": ["claude-code", "codex", "gemini-cli"], "skipped": [],
 "asking": null,
 "agents": [
   {"client": "claude-code", "login": "eve-claude", "ok": true, "why": "", "skill": true, "plugin": true, "rules": "reads", "hooks": true},
   {"client": "codex", "login": "eve-codex", "ok": true, "why": "", "skill": true, "plugin": false, "rules": "reads", "hooks": true},
   {"client": "gemini-cli", "login": "eve-gemini", "ok": false, "why": "no key here: run `shoal login`", "skill": true, "plugin": null, "rules": "none", "hooks": false}
 ]}"#;

    /// ...and of `status --json --local`: the same from files alone, so whether a key still works is not said.
    const LOCAL: &str = r#"{"kit": "10", "cli": "0.1.0", "site": "https://shoal.example", "device": "desk", "operator": "eve", "signed_in": true,
 "hooks": true, "writes": false, "command": "/Users/eve/.shoal/bin/shoal", "found": ["codex"], "skipped": [],
 "asking": {"clients": ["codex"], "link": "https://shoal.example/connect/G8NM-VPD5", "code": "G8NM-VPD5"},
 "agents": [{"client": "claude-code", "login": "eve-claude", "ok": null, "why": null, "skill": true, "plugin": true, "rules": "reads", "hooks": true}],
 "local": true}"#;

    #[test]
    fn the_kit_s_status_becomes_the_view_and_what_is_no_status_is_none() {
        let status = read(SAMPLE).unwrap();
        assert_eq!(
            serde_json::to_value(&status).unwrap(),
            json!({
                "node": null, "nodeOk": false, "installed": false, "here": false, "adding": null, "lastError": null,
                "error": null, "local": false, "earlier": null,
                "kit": "10", "cli": "0.1.0", "site": "https://shoal.example", "device": "desk", "operator": "eve",
                "signedIn": true, "hooks": true, "writes": false, "command": "/Users/eve/.shoal/bin/shoal",
                "found": ["claude-code", "codex", "gemini-cli"], "skipped": [], "asking": null,
                "agents": [
                    {"client": "claude-code", "login": "eve-claude", "ok": true, "why": "", "skill": true, "plugin": true, "rules": "reads", "hooks": true},
                    {"client": "codex", "login": "eve-codex", "ok": true, "why": "", "skill": true, "plugin": false, "rules": "reads", "hooks": true},
                    {"client": "gemini-cli", "login": "eve-gemini", "ok": false, "why": "no key here: run `shoal login`", "skill": true, "plugin": null, "rules": "none", "hooks": false}
                ]
            })
        );

        // from files alone: no agent's key was asked about, and a request waits for its person
        let local = read(LOCAL).unwrap();
        assert!(local.local);
        assert_eq!(
            (local.agents[0].ok, local.agents[0].why.as_str()),
            (None, "")
        );
        assert_eq!(
            serde_json::to_value(local.asking).unwrap(),
            json!({"clients": ["codex"], "link": "https://shoal.example/connect/G8NM-VPD5", "code": "G8NM-VPD5"})
        );

        // never signed in
        let never = read(
            r#"{"kit": "10", "site": "https://shoal.club", "device": null, "operator": null, "signed_in": false,
                "hooks": true, "writes": false, "command": null, "found": ["codex"], "skipped": [], "asking": null, "agents": []}"#,
        )
        .unwrap();
        assert_eq!(
            never,
            KitStatus {
                kit: Some("10".into()),
                site: Some("https://shoal.club".into()),
                hooks: true,
                found: vec!["codex".into()],
                ..KitStatus::default()
            }
        );

        // a request kept without its clients or its code still has its link
        let bare = read(r#"{"asking": {"clients": null, "link": "https://l", "code": null}}"#);
        assert_eq!(
            bare.unwrap().asking,
            Some(KitAsking {
                link: "https://l".into(),
                ..KitAsking::default()
            })
        );

        // keys that are missing or of another kind are empty values, never a panic
        assert_eq!(read("{}"), Some(KitStatus::default()));
        let odd = read(
            r#"{"kit": 7, "signed_in": "yes", "found": "codex", "skipped": [1, "codex"], "asking": {"code": "X"},
                "agents": ["codex", {"client": "codex", "ok": 1, "rules": false, "hooks": "on"}]}"#,
        )
        .unwrap();
        assert_eq!(
            odd,
            KitStatus {
                skipped: vec!["codex".into()],
                agents: vec![KitAgent {
                    client: "codex".into(),
                    ..KitAgent::default()
                }],
                ..KitStatus::default()
            }
        );

        // lines for a person, an error of the program's, a JSON that is no object, nothing
        for garbage in [
            "desk on https://shoal.club\n  ok  codex  eve-codex",
            "node:internal/modules/cjs/loader:1228\n  throw err;",
            "[1, 2]",
            "null",
            "",
        ] {
            assert_eq!(read(garbage), None, "{garbage}");
        }
    }

    #[test]
    fn the_installer_is_told_only_the_choices_given() {
        let base = ["--no-open"];
        let with = |more: &[&'static str]| Ok([&base[..], more].concat());
        assert_eq!(flags(None, None), with(&[]));
        assert_eq!(
            flags(Some(true), Some(false)),
            with(&["--hooks", "--ask-writes"])
        );
        // one alone leaves the other as the command remembers it
        assert_eq!(flags(Some(true), None), with(&["--hooks"]));
        assert_eq!(flags(None, Some(false)), with(&["--ask-writes"]));
        // hooks off and writes allowed are its person's to say, at a terminal: never words of a login from here
        let at_a_terminal = |line: &str| Err(say("kitTerminal", &[("line", &line)]));
        assert_eq!(
            flags(Some(false), None),
            at_a_terminal("shoal login --no-hooks")
        );
        assert_eq!(
            flags(Some(false), Some(false)),
            at_a_terminal("shoal login --no-hooks")
        );
        assert_eq!(
            flags(None, Some(true)),
            at_a_terminal("shoal login --allow-writes")
        );
        assert_eq!(
            flags(Some(true), Some(true)),
            at_a_terminal("shoal login --allow-writes")
        );
        assert!(flags(Some(false), Some(true)).is_err());
        assert_eq!(
            switch_words("allow-writes"),
            Some(["login", "--allow-writes"])
        );
        assert_eq!(switch_words("no-hooks"), Some(["login", "--no-hooks"]));
        for other in ["writes", "hooks", "--allow-writes", "no-hooks ", ""] {
            assert_eq!(switch_words(other), None, "{other}");
        }

        // a login's own words: each checked, and the site only where the command is told it (the installer names its own)
        let login = Login {
            clients: vec!["codex".into(), "claude-code".into()],
            operator: Some("eve".into()),
            site: Some("https://shoal.club/x".into()),
            hooks: Some(true),
            writes: None,
        };
        assert_eq!(
            login.words(true).unwrap(),
            [
                "--site",
                "https://shoal.club",
                "--client",
                "codex,claude-code",
                "--operator",
                "eve",
                "--no-open",
                "--hooks"
            ]
        );
        assert_eq!(
            login.words(false).unwrap()[..2],
            ["--client", "codex,claude-code"]
        );
        assert_eq!(login.asks_for(), "codex,claude-code");
        assert_eq!(Login::default().words(true).unwrap(), ["--no-open"]);
        assert_eq!(Login::default().asks_for(), "all");
        let bad = |login: Login| login.words(true).unwrap_err();
        let site = |site: &str| Login {
            site: Some(site.into()),
            ..Login::default()
        };
        assert_eq!(bad(site("http://shoal.club")), "shoal.errors.httpLocalOnly");
        assert!(bad(site("--client")).starts_with("shoal.errors.badSite"));
        let operator = Login {
            operator: Some("--allow-writes".into()),
            ..Login::default()
        };
        assert!(bad(operator).starts_with("shoal.errors.badLogin"));
        let wide = Login {
            writes: Some(true),
            ..Login::default()
        };
        assert_eq!(
            bad(wide),
            r#"shoal.errors.kitTerminal {"line":"shoal login --allow-writes"}"#
        );
        // what the page sends
        let sent: Login =
            serde_json::from_value(json!({"clients": ["codex"], "writes": false})).unwrap();
        assert_eq!(
            sent.words(true).unwrap(),
            ["--client", "codex", "--no-open", "--ask-writes"]
        );
    }

    #[test]
    fn only_the_kit_s_eight_clients_are_asked_for() {
        for kind in &link::CLIENTS {
            assert_eq!(known(kind.id), Ok(kind.id));
        }
        assert_eq!(link::CLIENTS.len(), 8);
        for other in ["x; rm -rf ~", "--client", "", "Codex", "claude", "codex "] {
            assert_eq!(
                known(other).unwrap_err(),
                say("kitClient", &[("client", &other)])
            );
        }
        // refused before anything is looked up or started
        let nowhere = Kit {
            home: PathBuf::from("/nonexistent"),
            env: Vec::new(),
            site: String::new(),
            chinese: false,
        };
        let login = Login {
            clients: vec!["x; rm -rf ~".into()],
            ..Login::default()
        };
        assert_eq!(
            nowhere.login(&login).unwrap_err(),
            r#"shoal.errors.kitClient {"client":"x; rm -rf ~"}"#
        );
        assert_eq!(
            nowhere
                .run_print("ada/x#1", "claude", "take", None)
                .unwrap_err(),
            r#"shoal.errors.kitClient {"client":"claude"}"#
        );
        for task in [
            "ada/x",
            "ada/x#0",
            "ada/../x#1",
            "--print",
            "ada/x#1 --confirm",
        ] {
            assert_eq!(
                nowhere.run_print(task, "codex", "take", None).unwrap_err(),
                "shoal.errors.badTask",
                "{task}"
            );
        }
        // a review names a pull request and a propose a project alone; no other kind is known
        for (task, hand) in [
            ("ada/x", "review"),
            ("ada/x#1", "propose"),
            ("ada/../x", "propose"),
            ("ada/x#1", "merge"),
            ("ada/x#1", "--confirm"),
        ] {
            assert_eq!(
                nowhere.run_print(task, "codex", hand, None).unwrap_err(),
                "shoal.errors.badTask",
                "{task} {hand}"
            );
        }
    }

    #[test]
    fn a_plan_a_link_and_a_check_up_are_read_from_what_the_command_prints() {
        let plan = plan_of(
            r#"{"client":"codex","login":"eve-codex","program":"codex","args":["Take ada/x#1 on Shoal."],"cwd":"/Users/eve/Shoal/ada-x-1",
                "env":{"SHOAL_TASK":"ada/x#1","SHOAL_CLIENT":"codex","ODD":7},"task":"ada/x#1","page":"https://shoal.club/ada/x/issues/1","prompt":"Take ada/x#1 on Shoal."}"#
                .replace('\n', " ")
                .as_str(),
        )
        .unwrap();
        assert_eq!(
            (plan.program.as_str(), plan.cwd.as_str()),
            ("codex", "/Users/eve/Shoal/ada-x-1")
        );
        assert_eq!(
            plan.env,
            [
                ("SHOAL_TASK".to_string(), "ada/x#1".to_string()),
                ("SHOAL_CLIENT".to_string(), "codex".to_string())
            ]
        );
        // lines before it are passed over; what names no program or folder is no plan
        assert!(plan_of("cloning…\n{\"client\":\"codex\",\"login\":\"l\",\"program\":\"codex\",\"cwd\":\"/x\",\"task\":\"a/b#1\"}\n").is_some());
        for odd in [
            "",
            "› Codex on ada/x#1",
            r#"{"client":"codex","login":"l","task":"a/b#1","cwd":"/x"}"#,
            r#"{"client":"codex","login":"l","task":"a/b#1","program":"codex","cwd":""}"#,
        ] {
            assert_eq!(plan_of(odd), None, "{odd}");
        }

        let link = r#"{"ok":true,"kind":"take","site":"https://shoal.club","task":"ada/x#1","repo":"ada/x","issue":1,"client":null,"login":null,"folder":"/Users/eve/Shoal/ada-x-1","page":"https://shoal.club/ada/x/issues/1"}"#;
        let opened = opened_of(link).unwrap();
        assert_eq!(
            serde_json::to_value(&opened).unwrap(),
            json!({"kind": "take", "say": null, "site": "https://shoal.club", "task": "ada/x#1", "repo": "ada/x", "issue": 1,
                "client": null, "login": null, "folder": "/Users/eve/Shoal/ada-x-1", "page": "https://shoal.club/ada/x/issues/1"})
        );
        // the person's own words come with what the link asks for
        let worded = link.replace(
            r#""kind":"take""#,
            r#""kind":"review","say":"tell me first""#,
        );
        assert_eq!(
            opened_of(&worded).map(|o| (o.kind, o.say)),
            Ok(("review".to_string(), Some("tell me first".to_string())))
        );
        // refused in the command's own words
        assert_eq!(
            opened_of(r#"{"ok":false,"why":"That link is from https://other.example; this computer is signed in to https://shoal.club."}"#),
            Err("That link is from https://other.example; this computer is signed in to https://shoal.club.".to_string())
        );
        assert!(opened_of("")
            .unwrap_err()
            .starts_with("shoal.errors.kitFailed"));
        assert!(opened_of(r#"{"ok":true}"#).is_err());
        // a project handed over to propose an issue for names no issue
        let propose = r#"{"ok":true,"kind":"propose","say":null,"site":"https://shoal.club","task":"ada/x","repo":"ada/x","issue":null,"client":"codex","login":"eve-codex","folder":"/Users/eve/Shoal/ada-x","page":"https://shoal.club/ada/x"}"#;
        assert_eq!(
            opened_of(propose).map(|o| (o.task, o.issue)),
            Ok(("ada/x".to_string(), None))
        );

        let doctor = doctor_of(
            r#"{"ok":false,"checks":[{"ok":true,"what":"Node.js 22.11.0","fix":"Install Node.js 20 or newer."},{"ok":false,"what":"Signed in","fix":"Run `shoal login`."}]}"#,
        )
        .unwrap();
        assert!(!doctor.ok);
        assert_eq!(doctor.checks.len(), 2);
        assert_eq!(doctor.checks[1].fix, "Run `shoal login`.");
        assert_eq!(doctor_of("All 9 checks pass."), None);

        assert!(runs_the_command("20.0.0") && runs_the_command("22.11.0"));
        assert!(!runs_the_command("18.19.1") && !runs_the_command("") && !runs_the_command("x"));
    }

    #[cfg(unix)]
    #[test]
    fn the_command_is_run_in_chinese_where_the_app_is_whatever_the_shell_says() {
        let home = tempfile::tempdir().unwrap();
        let kit = |chinese: bool, shell: &[(&str, &str)]| Kit {
            env: shell
                .iter()
                .map(|(name, value)| (name.to_string(), value.to_string()))
                .chain([("PATH".to_string(), "/usr/bin:/bin".to_string())])
                .collect(),
            chinese,
            ..testing::stand_in(home.path(), "https://shoal.club")
        };
        // what a program started for the command is given, by name
        let given = |kit: &Kit| -> std::collections::HashMap<String, String> {
            let command = kit.command(Path::new("/bin/sh"));
            let set = command.get_envs().filter_map(|(name, value)| {
                Some((name.to_str()?.to_string(), value?.to_str()?.to_string()))
            });
            set.collect()
        };
        let english = [("LANG", "en_US.UTF-8"), ("LC_ALL", "en_US.UTF-8")];
        // an app in Chinese: the command reads a Chinese locale, over a shell that says another or none (the Dock)
        for shell in [&english[..], &[("LC_MESSAGES", "C")], &[]] {
            let env = given(&kit(true, shell));
            assert_eq!(env.get("LANG").map(String::as_str), Some("zh_CN.UTF-8"));
            assert!(!env.contains_key("LC_ALL") && !env.contains_key("LC_MESSAGES"));
            assert_eq!(
                env.get("HOME"),
                Some(&home.path().to_string_lossy().into_owned())
            );
        }
        // an app in English leaves the person's own as it is
        let env = given(&kit(false, &english));
        assert_eq!(env.get("LANG").map(String::as_str), Some("en_US.UTF-8"));
        assert_eq!(env.get("LC_ALL").map(String::as_str), Some("en_US.UTF-8"));
        // the terminal the command is given for a switch reads the same
        let switch = kit(true, &[]).switch_launch("no-hooks").unwrap();
        let lang = ("LANG".to_string(), Some("zh_CN.UTF-8".to_string()));
        assert!(switch.env.contains(&lang), "{:?}", switch.env);
    }

    #[cfg(unix)]
    #[test]
    fn no_node_and_no_command_are_fields_not_errors() {
        let home = tempfile::tempdir().unwrap();
        let bin = home.path().join("bin");
        let kit = Kit {
            home: home.path().to_path_buf(),
            // a PATH with nothing of the person's on it
            env: vec![("PATH".into(), format!("{}:/usr/bin:/bin", bin.display()))],
            site: "https://shoal.club".into(),
            chinese: false,
        };
        // `adding` and `last_error` are the app's one login's, which the tests beside this one start: not this test's
        // to read
        let status = |checked: bool| KitStatus {
            adding: None,
            last_error: None,
            ..kit.status(checked)
        };
        std::fs::create_dir_all(&bin).unwrap();
        if kit.find("node").is_none() {
            assert_eq!(status(true), KitStatus::default());
        }
        // a Node.js too old for the command, then one that runs it
        let node = |version: &str| {
            testing::executable(&bin.join("node"), &format!("#!/bin/sh\necho {version}\n"))
        };
        node("v18.19.1");
        let old = KitStatus {
            node: Some("18.19.1".into()),
            ..KitStatus::default()
        };
        assert_eq!(status(false), old);
        // ...on which the site's installer would set up its earlier kit: it is not run, and neither is the app's copy
        assert_eq!(
            kit.install("#!/bin/sh\n", &Login::default()).unwrap_err(),
            "shoal.errors.kitNoNode"
        );
        assert_eq!(
            kit.install_copy(Path::new("/nonexistent/cli"), &Login::default())
                .unwrap_err(),
            "shoal.errors.kitNoNode"
        );
        node("v22.11.0");
        let ready = KitStatus {
            node: Some("22.11.0".into()),
            node_ok: true,
            ..KitStatus::default()
        };
        assert_eq!(status(false), ready);
        // what a first sign-in would ask for is said before the command is here, as the command finds it
        testing::executable(&bin.join("codex"), "#!/bin/sh\n");
        assert_eq!(status(false).found, ["codex"]);
        std::fs::remove_file(bin.join("codex")).unwrap();
        // nothing of the command's can be asked for before it is here
        let gone =
            r#"shoal.errors.kitFailed {"detail":"the shoal command is not on this computer"}"#;
        assert_eq!(kit.unlink().unwrap_err(), gone);
        assert_eq!(kit.login(&Login::default()).unwrap_err(), gone);
        assert_eq!(
            kit.run_print("ada/x#1", "codex", "take", None).unwrap_err(),
            gone
        );
        assert_eq!(kit.doctor().unwrap_err(), gone);
        assert_eq!(kit.switch_launch("no-hooks").unwrap_err(), gone);
        // the earlier kit's launcher has the command's name and is not the command
        testing::executable(
            &bin.join("shoal"),
            "#!/bin/sh\nexec python3 \"$HOME/.shoal/shoal.py\" \"$@\"\n",
        );
        assert_eq!(status(false), ready);
        assert_eq!(kit.unlink().unwrap_err(), gone);
        // `shoal` on the person's PATH is the command too, where its own launcher is not
        testing::executable(
            &bin.join("shoal"),
            "#!/bin/sh\necho '{\"cli\": \"0.1.0\", \"site\": \"https://shoal.club\"}'\n",
        );
        let found = status(false);
        assert!(found.installed && found.here && found.node_ok);
        assert_eq!((found.cli.as_deref(), found.node), (Some("0.1.0"), None));
    }

    /// A computer with no Node.js, then with the one the app fetched, then with one of the person's own that is too
    /// old, then with one that runs the command: the app's copy is started with the fetched one until the person's
    /// own does.
    #[cfg(unix)]
    #[test]
    #[serial_test::serial(adding)]
    fn a_node_the_app_fetched_runs_the_command_until_the_person_s_own_does() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let bin = home.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let kit = Kit {
            home: home.to_path_buf(),
            // nothing of the system's: its `node`, if it has one, is not this test's
            env: vec![("PATH".into(), bin.to_string_lossy().into_owned())],
            site: "https://shoal.club".into(),
            chinese: false,
        };
        // a Node.js that says its version, and writes down how it was started with anything else
        let node = |at: &Path, version: &str| {
            let body = format!(
                "#!/bin/sh\n[ \"$1\" = --version ] && {{ echo v{version}; exit 0; }}\n\
                 printf '%s\\n' \"$0\" \"$PATH\" \"$*\" > \"$HOME/ran\"\nexec /bin/sleep 30\n"
            );
            testing::executable(at, &body);
        };
        let copy = home.join("cli");
        let started = || -> Result<Vec<String>, String> {
            let ran = home.join("ran");
            let _ = std::fs::remove_file(&ran);
            kit.install_copy(&copy, &Login::default())?;
            let deadline = Instant::now() + Duration::from_secs(20);
            while !ran.is_file() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(20));
            }
            add_cancel();
            let said = std::fs::read_to_string(&ran).map_err(|e| e.to_string())?;
            Ok(said.lines().map(str::to_string).collect())
        };
        let status = || {
            let status = kit.status(false);
            (status.node, status.node_ok)
        };
        let words = format!(
            "{} login --source {} --site https://shoal.club --no-open",
            copy.join("bin/shoal.js").display(),
            copy.display()
        );

        assert_eq!(fetched_node(home), None);
        assert_eq!(status(), (None, false));
        assert_eq!(started().unwrap_err(), "shoal.errors.kitNoNode");

        // fetched: the newest version by its numbers, not a folder still being unpacked or one with no program
        let fetched = node_home(home);
        node(&fetched.join("22.9.0/bin/node"), "22.9.0");
        node(&fetched.join("22.23.5/bin/node"), "22.23.5");
        node(&fetched.join(".22.99.0.77.new/bin/node"), "22.99.0");
        std::fs::create_dir_all(fetched.join("23.0.0")).unwrap();
        let newest = fetched.join("22.23.5/bin/node");
        assert_eq!(fetched_node(home), Some(newest.clone()));
        assert_eq!(status(), (Some("22.23.5".into()), true));
        // the copy is started with it, and what the copy starts by name finds it last on the PATH
        let path = format!(
            "{}:{}",
            bin.display(),
            fetched.join("22.23.5/bin").display()
        );
        let with_fetched = vec![
            newest.to_string_lossy().into_owned(),
            path.clone(),
            words.clone(),
        ];
        assert_eq!(started(), Ok(with_fetched.clone()));

        // the person's own is too old for the command: still the fetched one
        node(&bin.join("node"), "18.19.1");
        assert_eq!(status(), (Some("22.23.5".into()), true));
        assert_eq!(started(), Ok(with_fetched));

        // the person's own runs the command: theirs, always
        node(&bin.join("node"), "20.1.0");
        assert_eq!(status(), (Some("20.1.0".into()), true));
        let own = bin.join("node").to_string_lossy().into_owned();
        assert_eq!(started(), Ok(vec![own, path, words]));
    }

    /// A computer whose command runs on a Node.js the app fetched, and then a newer one is fetched beside it.
    #[cfg(unix)]
    #[test]
    #[serial_test::serial(adding)]
    fn a_newer_fetched_node_takes_the_command_over_and_the_older_one_goes() {
        assert!(older("22.11.0", "22.23.5") && older("22.9.0", "22.11.0"));
        for (version, than) in [
            ("22.23.5", "22.23.5"),
            ("22.23.5", "22.11.0"),
            ("", "22.0.0"),
            ("22.0.0", "latest"),
        ] {
            assert!(!older(version, than), "{version} {than}");
        }

        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let kit = Kit {
            home: home.to_path_buf(),
            env: vec![("PATH".into(), "/usr/bin:/bin".into())],
            site: "https://shoal.club".into(),
            chinese: false,
        };
        // a fetched Node.js that, given the command's program, writes down its words and then the launcher, as the
        // command's own login does: for the Node.js it runs on
        let node = |version: &str| {
            let at = node_home(home).join(version).join("bin/node");
            let body = r#"#!/bin/sh
printf '%s\n' "$*" >> "$HOME/ran"
printf '#!/bin/sh\nn="%s"\nexec "$n" "%s" "$@"\n' "$0" "$1" > "$HOME/.shoal/bin/shoal"
"#;
            testing::executable(&at, body);
            at
        };
        let entry = home.join(".shoal/cli/0.1.0/bin/shoal.js");
        // the launcher as the command writes it
        let launcher = |node: &Path| {
            let text = format!(
                "#!/bin/sh\nn=\"{}\"\n[ -x \"$n\" ] || n=node\nexec \"$n\" \"{}\" \"$@\"\n",
                node.display(),
                entry.display()
            );
            testing::executable(&kit.launcher(), &text);
        };
        let ran = || std::fs::read_to_string(home.join("ran")).unwrap_or_default();

        // no launcher, then one that names the person's own Node.js: no fetched one runs the command, and a newer
        // fetched one changes nothing
        assert_eq!(launcher_node(home), None);
        let old = node("22.11.0");
        launcher(Path::new("/usr/local/bin/node"));
        assert_eq!(launcher_node(home), None);
        kit.renode().unwrap();
        // the launcher names the one the app fetched, the only one: nothing newer to move to
        launcher(&old);
        assert_eq!(launcher_node(home).as_deref(), Some("22.11.0"));
        kit.renode().unwrap();
        assert_eq!(ran(), "");

        // a newer one is fetched: it is given the command's own program and the words that set it up again; the
        // launcher then names it, and the older one is gone
        let new = node("22.23.5");
        kit.renode().unwrap();
        assert_eq!(
            ran(),
            format!("{} login --no-new --quiet\n", entry.display())
        );
        assert_eq!(launcher_node(home).as_deref(), Some("22.23.5"));
        assert!(new.is_file() && !old.exists());
        // once more changes nothing
        kit.renode().unwrap();
        assert_eq!(ran().lines().count(), 1);

        // a command that does not write its launcher again keeps running on the older one, which then stays
        launcher(&new);
        let newer = node_home(home).join("22.99.0/bin/node");
        testing::executable(&newer, "#!/bin/sh\n");
        kit.renode().unwrap();
        assert_eq!(launcher_node(home).as_deref(), Some("22.23.5"));
        assert!(new.is_file() && newer.is_file());
    }

    /// What the earlier app wrote down of a computer it connected (`~/.shoal-workbench/shoal.json`), as it wrote it.
    const EARLIER: &str = r#"{
  "site": "https://shoal.club",
  "device": "mbp",
  "operator": "bo",
  "agents": [
    {
      "login": "bo-claude",
      "app": "claude",
      "client": "Claude Code",
      "workspace": "/Users/ada/Shoal/bo-claude"
    },
    {
      "login": "bo-codex",
      "app": "codex",
      "client": "Codex",
      "workspace": null
    }
  ]
}"#;

    #[test]
    fn the_earlier_app_s_agents_are_said_while_the_command_has_nobody() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let site = "https://shoal.club";
        let at = |site: &str| Kit {
            home: home.to_path_buf(),
            env: vec![(
                "PATH".into(),
                home.join("bin").to_string_lossy().into_owned(),
            )],
            site: site.into(),
            chinese: false,
        };
        let kit = at(site);
        let wrote = |text: &str| {
            let dir = home.join(".shoal-workbench");
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("shoal.json"), text).unwrap();
        };
        // a key file with nothing in it: it is looked for, never read
        let key = |login: &str| {
            let path = link::key_path(home, site, login);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, "").unwrap();
            link::key_path(home, site, login)
        };
        let agent = |client: &str, login: &str| EarlierAgent {
            client: client.into(),
            login: login.into(),
        };
        let both = Earlier {
            operator: Some("bo".into()),
            agents: vec![
                agent("claude-code", "bo-claude"),
                agent("codex", "bo-codex"),
            ],
        };

        // a computer the earlier app never connected
        assert_eq!(kit.earlier(), None);
        // connected by it, the keys still here: both agents carry over, and the status says so
        wrote(EARLIER);
        key("bo-claude");
        let codex = key("bo-codex");
        assert_eq!(kit.earlier(), Some(both.clone()));
        assert_eq!(at("https://shoal.club/").earlier(), Some(both));
        let status = kit.status(false);
        assert!(!status.installed && !status.signed_in);
        assert_eq!(
            serde_json::to_value(&status).unwrap()["earlier"],
            json!({"operator": "bo", "agents": [
                {"client": "claude-code", "login": "bo-claude"}, {"client": "codex", "login": "bo-codex"}
            ]})
        );
        // an agent whose key is gone would be asked for anew
        std::fs::remove_file(codex).unwrap();
        assert_eq!(
            kit.earlier().map(|e| e.agents),
            Some(vec![agent("claude-code", "bo-claude")])
        );
        // another site's agents are not this site's
        assert_eq!(at("https://shoal.example").earlier(), None);
        // a client the command does not take over, a name no agent has, a file that is something else
        key("bo-gemini");
        wrote(
            r#"{"site": "https://shoal.club", "agents": [{"login": "bo-gemini", "app": "gemini"}, {"login": "../bo", "app": "codex"}, "codex"]}"#,
        );
        assert_eq!(kit.earlier(), None);
        for other in [
            "[]",
            "",
            r#"{"site": "https://shoal.club"}"#,
            r#"{"agents": []}"#,
        ] {
            wrote(other);
            assert_eq!(kit.earlier(), None, "{other}");
        }
        // once the command has somebody for the site, nothing is left to carry over
        wrote(EARLIER);
        assert!(kit.earlier().is_some());
        link::testing::sign_in(home, site, &json!({"agents": {"claude-code": "bo-claude"}}));
        assert_eq!(kit.earlier(), None);
    }

    #[tokio::test]
    async fn a_site_offers_its_installer_or_answers_404() {
        use crate::site::testing::{Answer, Site};
        let http = crate::site::direct_http();
        /// A site whose `/install` is what `body` makes for the address it is then at.
        async fn serve(body: impl Fn(&str) -> Answer + Send + Sync + 'static) -> Site {
            let at = std::sync::Arc::new(std::sync::OnceLock::<String>::new());
            let its = at.clone();
            let site = Site::start(move |seen| match seen.path.as_str() {
                "/install" => body(its.get().map(String::as_str).unwrap_or_default()),
                _ => Answer::plain(404, "Not found."),
            })
            .await;
            at.set(site.origin.clone()).unwrap();
            site
        }
        let script = |site: &str, cli: &str| {
            format!("#!/bin/sh\nset -eu\nsite=\"{site}\"\ninvite=\"\"\ncli=\"{cli}\"\necho hi\n")
        };
        let detail = |why: &str| Err(failed(&why));

        let site = serve(move |at| Answer::plain(200, &script(at, "@shoalclub/cli@latest"))).await;
        assert_eq!(
            installer(&http, &site.origin).await,
            Ok(Some(script(&site.origin, "@shoalclub/cli@latest")))
        );
        // a site that hands out no command: its installer would set up the earlier kit
        let kit_only = serve(move |at| Answer::plain(200, &script(at, ""))).await;
        assert_eq!(installer(&http, &kit_only.origin).await, Ok(None));
        // a site that has no installer
        let old = Site::start(|_| Answer::plain(404, "Not found.")).await;
        assert_eq!(installer(&http, &old.origin).await, Ok(None));
        // a page in the script's place is not run
        let page = serve(|_| Answer::plain(200, "<!doctype html><title>Shoal</title>")).await;
        assert_eq!(installer(&http, &page.origin).await, Ok(None));
        // a site in trouble, and one that is not there, are errors
        let broken = serve(|_| Answer::plain(502, "")).await;
        let why = installer(&http, &broken.origin).await.unwrap_err();
        assert!(why.starts_with("shoal.errors.siteStatus"), "{why}");
        let why = installer(&http, "http://127.0.0.1:1").await.unwrap_err();
        assert!(why.starts_with("shoal.errors.unreachable"), "{why}");

        // what a redirect to another address answers is not this site's, whatever it says of itself
        let to = format!("{}/install", site.origin);
        let moved = serve(move |_| Answer::plain(307, "").with("location", &to)).await;
        assert_eq!(
            installer(&http, &moved.origin).await,
            detail("the installer came from another address")
        );
        // more than an installer is
        let large =
            serve(move |at| Answer::plain(200, &(script(at, "x") + &"#".repeat(INSTALLER_MAX))))
                .await;
        assert_eq!(
            installer(&http, &large.origin).await,
            detail("the installer is too large")
        );
        // one that says it is another site's, or says no site
        let other = serve(move |_| Answer::plain(200, &script("https://shoal.club", "x"))).await;
        assert_eq!(
            installer(&http, &other.origin).await,
            detail("the installer is for https://shoal.club")
        );
        let nobody = serve(|_| Answer::plain(200, "#!/bin/sh\necho hi\n")).await;
        assert_eq!(
            installer(&http, &nobody.origin).await,
            detail("the installer is for no site")
        );
        // the site's own, named with or without the last slash
        let slash = serve(move |at| Answer::plain(200, &script(&format!("{at}/"), "x"))).await;
        assert!(installer(&http, &slash.origin).await.unwrap().is_some());
    }

    /// Through the real code path, in a home of its own: nothing of this computer's command or clients is run or
    /// read (the stand-in finds its files through the HOME it is given).
    #[cfg(unix)]
    #[test]
    #[serial_test::serial(adding)]
    fn a_stand_in_kit_is_read_installed_added_to_and_unlinked() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let bin = home.join("bin");
        let at = |site: &str| Kit {
            home: home.to_path_buf(),
            env: vec![("PATH".into(), format!("{}:/usr/bin:/bin", bin.display()))],
            site: site.into(),
            chinese: false,
        };
        let kit = at("https://shoal.example/");
        let wait_for = |what: &dyn Fn() -> bool| {
            let deadline = Instant::now() + Duration::from_secs(20);
            while !what() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(20));
            }
            assert!(what());
        };
        let argv = || testing::argv(home);
        let said = |file: &str, text: &str| std::fs::write(home.join(file), text).unwrap();

        // one that does not end is killed, with what it started
        let sh = |script: &str| {
            let mut sh = kit.command(&kit.find("sh").unwrap());
            sh.args(["-c", script]);
            sh
        };
        let begun = Instant::now();
        let slow = sh("sleep 20 & echo $! > \"$HOME/started\"; wait");
        assert!(run(slow, None, Duration::from_millis(500)).is_err());
        let started = std::fs::read_to_string(home.join("started")).unwrap();
        let started: libc::pid_t = started.trim().parse().unwrap();
        // SAFETY: signal 0 sends nothing; it asks whether the process is there
        wait_for(&|| unsafe { libc::kill(started, 0) } == -1);
        // ...and one that ended is not waited for past its time because something it left holds its streams
        assert!(run(sh("sleep 20 &"), None, Duration::from_millis(500)).is_err());
        assert!(begun.elapsed() < Duration::from_secs(10));
        // a script on its stdin, its last line of error when it ends badly
        let ran = run(sh("cat"), Some("hello\n"), Duration::from_secs(5)).unwrap();
        assert_eq!((ran.ok, ran.out.as_str()), (true, "hello\n"));
        assert_eq!(
            done(run(
                sh("echo no >&2; echo boom >&2; exit 3"),
                None,
                Duration::from_secs(5)
            ))
            .err(),
            Some(r#"shoal.errors.kitFailed {"detail":"boom"}"#.to_string())
        );

        // the installer: the script on the shell's stdin, the login's words as its words, in this home, in the
        // background as the login it ends in
        testing::executable(&bin.join("node"), "#!/bin/sh\necho v22.11.0\n");
        testing::executable(&bin.join("npx"), "#!/bin/sh\n");
        let script = "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$HOME/flags\"\nsleep 30\n";
        let choices = Login {
            clients: vec!["codex".into()],
            site: Some("https://shoal.example".into()),
            hooks: Some(true),
            ..Login::default()
        };
        // hooks off is its person's to say at a terminal: refused before anything starts
        let off = Login {
            hooks: Some(false),
            ..choices.clone()
        };
        let refused = kit.install(script, &off).unwrap_err();
        assert!(refused.starts_with("shoal.errors.kitTerminal"), "{refused}");
        kit.install(script, &choices).unwrap();
        let flags = || std::fs::read_to_string(home.join("flags")).unwrap_or_default();
        wait_for(&|| !flags().is_empty());
        assert_eq!(flags(), "--client\ncodex\n--no-open\n--hooks\n");
        assert_eq!(kit.status(false).adding.as_deref(), Some("codex"));
        assert_eq!(
            kit.install(script, &choices).unwrap_err(),
            "shoal.errors.kitBusy"
        );
        add_cancel();
        assert_eq!(kit.status(false).adding, None);

        // the command: read from its files alone, or checked; here when its site is the app's
        let kit = Kit {
            env: kit.env.clone(),
            ..testing::stand_in(home, "https://shoal.example/")
        };
        said("status.json", SAMPLE);
        said("local.json", LOCAL);
        let checked = kit.status(true);
        assert!(checked.installed && checked.here && checked.signed_in && checked.node_ok);
        assert_eq!(
            (checked.error, checked.adding, checked.local),
            (None, None, false)
        );
        assert_eq!(checked.cli.as_deref(), Some("0.1.0"));
        assert_eq!(checked.agents.len(), 3);
        assert_eq!(checked.agents[2].plugin, None);
        let local = kit.status(false);
        assert!(local.local && local.here && local.agents[0].ok.is_none());
        assert_eq!(local.asking.map(|a| a.code), Some(Some("G8NM-VPD5".into())));
        let elsewhere = at("https://shoal.club").status(true);
        assert!(elsewhere.installed && !elsewhere.here);
        assert_eq!(elsewhere.site.as_deref(), Some("https://shoal.example"));
        // the two changes its person makes at a terminal: a terminal of their own running the command with just
        // those words, made and not started
        let switch = kit.switch_launch("allow-writes").unwrap();
        assert_eq!(switch.program, kit.launcher().to_string_lossy());
        assert_eq!(switch.args, ["login", "--allow-writes"]);
        assert_eq!(switch.title, "shoal login --allow-writes");
        assert!(switch.plain && !switch.record && switch.source.is_none());
        assert_eq!(switch.tier, terminal::Tier::Own);
        let home_var = (
            "HOME".to_string(),
            Some(home.to_string_lossy().into_owned()),
        );
        assert_eq!(
            (switch.env, switch.cwd),
            (vec![home_var], Some(home.to_path_buf()))
        );
        assert_eq!(
            kit.switch_launch("no-hooks").unwrap().args,
            ["login", "--no-hooks"]
        );
        for other in ["writes", "--allow-writes", "allow-writes --site x", ""] {
            assert!(kit.switch_launch(other).is_err(), "{other}");
        }
        assert!(argv().is_empty(), "reading it changes nothing");

        // setting the clients up again asks nobody, and answers with what the command then reads
        assert_eq!(kit.link(None, Some(false)), Ok(kit.status(false)));
        assert_eq!(argv(), ["login|--no-new|--quiet|--no-open|--ask-writes"]);
        // ...but never turns writes on or hooks off: the command is not run for those
        for (hooks, writes) in [(None, Some(true)), (Some(false), None)] {
            let refused = kit.link(hooks, writes).unwrap_err();
            assert!(refused.starts_with("shoal.errors.kitTerminal"), "{refused}");
        }
        assert_eq!(argv().len(), 1);
        // what the command refuses is said in its own last line
        said("fail", "Only your person changes that.\n");
        assert_eq!(
            kit.link(Some(true), None),
            Err(
                r#"shoal.errors.kitFailed {"detail":"Only your person changes that."}"#.to_string()
            )
        );
        std::fs::remove_file(home.join("fail")).unwrap();
        // signed in is said only of a computer whose command says so
        said(
            "local.json",
            &LOCAL.replace(r#""signed_in": true"#, r#""signed_in": false"#),
        );
        assert_eq!(
            kit.link(None, None),
            Err(r#"shoal.errors.kitNoAgents {"site":"shoal.example"}"#.to_string())
        );
        said("local.json", LOCAL);

        // one more client: its login waits in the background, one at a time, until it is cancelled
        let one = |client: &str| Login {
            clients: vec![client.into()],
            ..Login::default()
        };
        kit.login(&one("gemini-cli")).unwrap();
        wait_for(&|| argv().len() == 4);
        assert_eq!(argv()[3], "login|--client|gemini-cli|--no-open");
        assert_eq!(kit.status(false).adding.as_deref(), Some("gemini-cli"));
        assert_eq!(
            kit.login(&one("codex")).unwrap_err(),
            "shoal.errors.kitBusy"
        );
        // ...and nothing rewrites the command's settings under it
        assert_eq!(
            kit.link(Some(true), None).unwrap_err(),
            "shoal.errors.kitBusy"
        );
        assert_eq!(kit.update().unwrap_err(), "shoal.errors.kitBusy");
        assert_eq!(argv().len(), 4);
        add_cancel();
        assert_eq!(kit.status(false).adding, None);

        // the first sign-in names nobody: every client found here is asked for
        kit.login(&Login::default()).unwrap();
        assert_eq!(kit.status(false).adding.as_deref(), Some("all"));
        wait_for(&|| argv().len() == 5);
        // signing out runs `logout` and stops a login that waits
        assert!(kit.unlink().unwrap().here);
        assert_eq!(adding(), None);
        assert!(kit.update().unwrap().installed);
        assert_eq!(argv()[4..], ["login|--no-open", "logout", "update"]);

        // a check-up that found something still says what
        said(
            "doctor.json",
            r#"{"ok":false,"checks":[{"ok":false,"what":"Signed in","fix":"Run `shoal login`."}]}"#,
        );
        assert_eq!(kit.doctor().map(|d| (d.ok, d.checks.len())), Ok((false, 1)));

        // a link is asked about and a task is prepared with the command's own words, and nothing else of the caller's
        said(
            "link.json",
            r#"{"ok":true,"kind":"take","site":"https://shoal.example","task":"ada/x#1","repo":"ada/x","issue":1,"client":"codex","login":"eve-codex","folder":"/x/Shoal/ada-x-1","page":"p"}"#,
        );
        let link = "shoal://v1/send?site=https%3A%2F%2Fshoal.example&repo=ada/x&issue=1";
        assert_eq!(kit.open_url(link).map(|o| o.task), Ok("ada/x#1".into()));
        assert!(kit.open_url("--print").is_err());
        assert_eq!(
            kit.run_print("ada/x#1", "codex", "take", None),
            Err(r#"shoal.errors.kitFailed {"detail":"Could not clone the project."}"#.to_string())
        );
        let mut prepared = testing::plan(home, "ada/x#1", "codex", "eve-codex");
        said("plan.json", &prepared.to_string());
        let plan = kit.run_print("ada/x#1", "codex", "take", None).unwrap();
        assert_eq!(plan.cwd, home.join("Shoal/ada-x-1").to_string_lossy());
        // a review with the person's own words: a command that says neither back is from before it knew them, and
        // what it prepared (a take, without the words) is not started
        let words = "--print nothing yet; tell me first";
        assert_eq!(
            kit.run_print("ada/x#1", "codex", "review", Some(words)),
            Err("shoal.errors.kitOld".to_string())
        );
        prepared["kind"] = "review".into();
        said("plan.json", &prepared.to_string());
        assert_eq!(
            kit.run_print("ada/x#1", "codex", "review", Some(words)),
            Err("shoal.errors.kitOld".to_string())
        );
        prepared["say"] = words.into();
        said("plan.json", &prepared.to_string());
        assert!(kit
            .run_print("ada/x#1", "codex", "review", Some(words))
            .is_ok());
        assert_eq!(
            argv()[8..],
            [
                format!("open-url|{link}|--print"),
                "run|ada/x#1|--client|codex|--print|--kind|take".to_string(),
                "run|ada/x#1|--client|codex|--print|--kind|take".to_string(),
                format!("run|ada/x#1|--client|codex|--print|--kind|review|--say|{words}"),
                format!("run|ada/x#1|--client|codex|--print|--kind|review|--say|{words}"),
                format!("run|ada/x#1|--client|codex|--print|--kind|review|--say|{words}"),
            ]
        );

        // lines for a person where the status should be, then a command that cannot run: one line of why
        said("local.json", "desk on shoal.club\n  ok  codex  eve-codex");
        let unread = KitStatus {
            node_ok: true,
            installed: true,
            ..KitStatus::default()
        };
        assert_eq!(
            kit.status(false),
            KitStatus {
                error: Some("ok  codex  eve-codex".into()),
                ..unread.clone()
            }
        );
        assert_eq!(
            kit.link(None, None),
            Err(r#"shoal.errors.kitFailed {"detail":"ok  codex  eve-codex"}"#.to_string())
        );
        testing::executable(
            &kit.launcher(),
            "#!/bin/sh\necho 'too old for this' >&2\nexit 1\n",
        );
        assert_eq!(
            kit.status(true),
            KitStatus {
                error: Some("too old for this".into()),
                ..unread
            }
        );
        assert_eq!(
            kit.unlink(),
            Err(r#"shoal.errors.kitFailed {"detail":"too old for this"}"#.to_string())
        );
    }

    /// A login the command ends badly says why in the status, in the last line it printed on stderr, while the page
    /// reads it after the login and until another starts; one that was cancelled says nothing.
    #[cfg(unix)]
    #[test]
    #[serial_test::serial(adding)]
    fn a_login_that_fails_says_the_command_s_last_line_until_another_starts() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let kit = testing::stand_in(home, "https://shoal.example/");
        std::fs::write(home.join("local.json"), LOCAL).unwrap();
        std::fs::write(
            home.join("fail"),
            "Asking shoal.example for 1 agent\nThe request was declined on the site.\n",
        )
        .unwrap();

        kit.login(&Login::default()).unwrap();
        let deadline = Instant::now() + Duration::from_secs(20);
        let mut ended = kit.status(false);
        while ended.adding.is_some() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
            ended = kit.status(false);
        }
        let why = Some("The request was declined on the site.".to_string());
        assert_eq!((ended.adding, &ended.last_error), (None, &why));
        // read again, it still says so
        assert_eq!(kit.status(false).last_error, why);

        // a new login clears it, and a cancelled one is no failure
        std::fs::remove_file(home.join("fail")).unwrap();
        kit.login(&Login::default()).unwrap();
        let waits = kit.status(false);
        assert_eq!(
            (waits.adding.as_deref(), waits.last_error),
            (Some("all"), None)
        );
        add_cancel();
        assert_eq!(kit.status(false).last_error, None);
    }

    /// A stand-in for the command's script on Windows: it keeps its words in the home it is run with
    /// (`USERPROFILE`) and answers `run … --print` as the command does, echoing the hand-over's kind and words.
    #[cfg(windows)]
    const STUB_JS: &str = r#"const fs = require('fs'), path = require('path');
const args = process.argv.slice(2);
fs.writeFileSync(path.join(process.env.USERPROFILE, 'argv.json'), JSON.stringify(args));
if (args[0] === 'run') {
  const say = args.includes('--say') ? args[args.indexOf('--say') + 1] : undefined;
  console.log(JSON.stringify({ client: 'claude-code', login: 'ada-claude', program: 'claude', args: [],
    cwd: process.env.USERPROFILE, env: {}, task: args[1], page: '', prompt: 'p', kind: 'take', say }));
}
"#;

    /// On Windows the command's launcher is a batch file: the app runs the Node.js and the script it names, so the
    /// words of a hand-over over several lines, with quotes, `%`, `&`, `!` and Chinese, reach the command as written.
    #[cfg(windows)]
    #[test]
    fn on_windows_a_hand_over_s_own_words_reach_the_command_as_written() {
        let path = std::env::var("PATH").unwrap_or_default();
        let Some(node) = terminal::find_program("node", Some(std::ffi::OsStr::new(&path))) else {
            eprintln!("skipped: no Node.js on the PATH to run the stand-in");
            return;
        };
        let home = tempfile::tempdir().unwrap();
        let entry = home.path().join(r".shoal\cli\0.9.0\bin\shoal.js");
        std::fs::create_dir_all(entry.parent().unwrap()).unwrap();
        std::fs::write(&entry, STUB_JS).unwrap();
        // as the command's own login writes it (cli/src/install.js): its Node.js in a variable of its own, with the
        // one on the PATH once that is gone, and the script under %USERPROFILE%
        let launcher = launcher_in(home.path());
        std::fs::create_dir_all(launcher.parent().unwrap()).unwrap();
        std::fs::write(
            &launcher,
            format!(
                "@echo off\r\nrem Shoal's command\r\nsetlocal\r\nset \"SHOAL_NODE={}\"\r\nif not exist \"%SHOAL_NODE%\" set \"SHOAL_NODE=node\"\r\n\"%SHOAL_NODE%\" \"%USERPROFILE%\\.shoal\\cli\\0.9.0\\bin\\shoal.js\" %*\r\n",
                node.display(),
            ),
        )
        .unwrap();
        assert_eq!(
            launcher_entry(
                &launcher,
                &[("USERPROFILE".into(), home.path().display().to_string())]
            ),
            Some((Some(node.clone()), entry.clone()))
        );
        let kept = |name: &str| std::env::var(name).ok().map(|v| (name.to_string(), v));
        let kit = Kit {
            home: home.path().to_path_buf(),
            env: ["PATH", "SystemRoot", "ComSpec", "PATHEXT"]
                .into_iter()
                .filter_map(kept)
                .collect(),
            site: "https://shoal.example".into(),
            chinese: false,
        };
        let words = "First, \"quoted\" & 100% sure!\r\nSecond line ^ | < > 中文 ✓";
        let plan = kit
            .run_print("ada/tsp#41", "claude-code", "take", Some(words))
            .unwrap();
        assert_eq!(plan.task, "ada/tsp#41");
        let said: Vec<String> =
            serde_json::from_str(&std::fs::read_to_string(home.path().join("argv.json")).unwrap())
                .unwrap();
        assert_eq!(said.last().map(String::as_str), Some(words));
        assert_eq!(&said[..4], ["run", "ada/tsp#41", "--client", "claude-code"]);

        // where the command records what its launcher runs (`shoal.json`, since its Windows launchers), that runs,
        // whatever the batch file says
        std::fs::write(
            &launcher,
            "@echo off\r\nrem a launcher the app cannot read\r\n",
        )
        .unwrap();
        std::fs::write(
            launcher.with_file_name("shoal.json"),
            serde_json::json!({"node": node, "entry": entry, "version": "0.9.0"}).to_string(),
        )
        .unwrap();
        assert_eq!(
            kit.started(&launcher),
            (node.clone(), vec![entry.to_string_lossy().into_owned()])
        );
    }

    #[test]
    fn a_launcher_s_variables_are_read_from_the_environment() {
        let env = vec![
            ("UserProfile".to_string(), r"C:\Users\张三".to_string()),
            (
                "LOCALAPPDATA".to_string(),
                r"C:\Users\张三\AppData\Local".to_string(),
            ),
        ];
        assert_eq!(
            expand_vars(r"%USERPROFILE%\.shoal\bin\shoal.js", &env).as_deref(),
            Some(r"C:\Users\张三\.shoal\bin\shoal.js")
        );
        assert_eq!(
            expand_vars("no variables", &env).as_deref(),
            Some("no variables")
        );
        // a batch file's own `%`
        assert_eq!(
            expand_vars(r"C:\100%%\x", &env).as_deref(),
            Some(r"C:\100%\x")
        );
        // one that is not set: no path
        assert_eq!(expand_vars(r"%NOT_SET%\x", &env), None);
    }

    /// The command records what its launcher runs (`shoal.json`): the Node.js the app fetched that it runs on is read
    /// from there, whatever form the launcher names it in.
    #[test]
    fn the_node_the_command_runs_on_is_read_from_its_record_first() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let entry = home.join(".shoal/cli/0.4.0/bin/shoal.js");
        std::fs::create_dir_all(entry.parent().unwrap()).unwrap();
        std::fs::write(&entry, "").unwrap();
        let launcher = launcher_in(home);
        std::fs::create_dir_all(launcher.parent().unwrap()).unwrap();
        // as the Windows launcher names it, which only cmd reads
        std::fs::write(
            &launcher,
            "@echo off\r\nset \"SHOAL_NODE=%USERPROFILE%\\.shoal\\node\\22.11.0\\node.exe\"\r\n",
        )
        .unwrap();
        assert_eq!(launcher_node(home), None);
        let node = node_home(home).join("22.11.0").join("node.exe");
        let record = serde_json::json!({"node": node, "entry": entry, "version": "0.4.0"});
        std::fs::write(launcher.with_file_name("shoal.json"), record.to_string()).unwrap();
        assert_eq!(launcher_node(home).as_deref(), Some("22.11.0"));
        assert_eq!(
            launcher_record(&launcher),
            Some((Some(node), entry.clone()))
        );
        // a record whose script is gone says nothing
        std::fs::remove_file(&entry).unwrap();
        assert_eq!(launcher_record(&launcher), None);
    }
}
