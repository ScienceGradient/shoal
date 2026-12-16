//! Terminals in the app. A client (Claude Code, Codex…) runs in a pseudo-terminal the workbench owns, so starting
//! it needs no other app and works the same on every platform. Its variables go straight into its environment and
//! its arguments straight into its argv: no shell line to quote, no temporary script.
//!
//! The page draws a terminal with xterm.js. Every byte of output also goes into a screen kept here (`vt100`), so a
//! page that comes back is sent what the screen holds now, not the bytes that led to it. The page acknowledges what it
//! has drawn, and the client is read no faster than that. Closing a terminal hangs it up (SIGHUP on macOS and Linux),
//! as closing a terminal window does.

use std::collections::HashMap;
use std::ffi::OsStr;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use base64::Engine;
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};

use super::say;
pub use super::terminal_host::Terminals;
use super::terminal_record::{self, Recorder};
use super::terminal_state::{self, Activity, Asked, Asking, OscScanner};

/// What to start: a program by name (found on the person's PATH, never a shell function or alias), its arguments,
/// the variables to set (`Some`) or clear (`None`) for it alone, its folder, and the files to delete once it ends
/// (a provider's temporary settings).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Launch {
    /// The client, as the app ids name it: `claude`, `codex`, `agy`…
    pub app: String,
    /// The terminal's name in the app: the provider or the agent
    pub title: String,
    pub program: String,
    pub args: Vec<String>,
    pub env: Vec<(String, Option<String>)>,
    pub cwd: Option<PathBuf>,
    pub cleanup: Vec<PathBuf>,
    /// A one-off command (signing in): no hooks, no session to resume
    pub plain: bool,
    /// What the launch came from, to start it again with the client's session (`resume`)
    pub source: Option<LaunchSource>,
    /// The client's session when the launch resumes one it found (Codex's, from its session files); Claude Code's
    /// comes from its own arguments
    pub session: Option<String>,
    /// Record its output (`terminal_record`)
    pub record: bool,
    /// The terminal this one resumes: its recording goes on in this one's
    pub record_from: Option<String>,
    /// `Claimed` for an agent's job: watched, recorded, and left running when the app quits
    pub tier: Tier,
    /// How long it may run, in seconds from its start
    pub budget_seconds: Option<u64>,
    /// Start the client with its own sandbox on, or not at all
    pub sandbox: bool,
    /// Hosts a sandboxed client may reach besides its own: the paired site, to push the job
    pub sandbox_hosts: Vec<String>,
    /// With the sandbox on, the commands it holds run without asking: for a session nobody is there to answer (a
    /// shift's), whose sandbox is what keeps it in bounds. Off, they are asked about as without the sandbox.
    pub unasked: bool,
    /// The terminal's name, kept whatever title the client sets (a shift's sessions are named by what they do)
    pub name: Option<String>,
    /// Paths a guarded session may not read, beyond the guard's own (`terminal_state::claude_guard`), in Claude
    /// Code's permission syntax for a path (`~/…` or `//…`)
    pub deny: Vec<String>,
}

/// Whose a terminal is: the person's own session, or a task an agent claimed, which the person watches.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Tier {
    #[default]
    Own,
    Claimed,
}

/// Who types in a claimed task's terminal: nobody but the client (the person watches), or the person, who took over.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Control {
    Watching,
    Taken,
}

/// What a terminal was started from: a provider's card or a paired agent.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum LaunchSource {
    Provider {
        provider_id: String,
        skip_permissions: bool,
        extra_args: Option<String>,
    },
    Agent {
        login: String,
        /// The job it was started for: a terminal resumed from it stays a claimed task
        #[serde(default)]
        job: Option<String>,
    },
}

/// Why a terminal ended.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum EndedBy {
    /// The person ended it, or the app as it quit
    Person,
    /// A signal from outside (a hang-up, an interrupt…)
    Signal,
    /// Its time budget ran out
    Budget,
    /// The client exited on its own
    Exit,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalInfo {
    pub id: String,
    pub app: String,
    pub title: String,
    pub cwd: Option<String>,
    /// Milliseconds since the epoch
    pub started_at: i64,
    /// `None` while it runs
    pub ended_at: Option<i64>,
    /// The code a client exited with on its own; `None` while it runs, and when it was ended (see `ending`)
    pub exit_code: Option<u32>,
    #[serde(default)]
    pub ended_by: Option<EndedBy>,
    /// The client's own title (OSC 0 or 2), when it says more than its program or its folder (`client_name`)
    #[serde(default)]
    pub name: Option<String>,
    /// What the client is doing, as its hooks or notifications say; `None` until it says (and for other clients)
    pub activity: Option<Activity>,
    /// When `activity` last changed, ms since the epoch: how long a session has waited, worked or sat idle. `None`
    /// until it first changes, and from a host older than this field.
    #[serde(default)]
    pub activity_at: Option<i64>,
    /// What it asks leave for, while the question is held for the person to answer away from its terminal
    /// (`Sessions::ask`); `None` once it is answered or let go, and from a host older than this field
    #[serde(default)]
    pub asking: Option<Asking>,
    /// The client's own session, to resume: Claude Code's is chosen at launch (`--session-id`), Codex's is found in
    /// its session files when resumed
    #[serde(default)]
    pub session: Option<String>,
    #[serde(default)]
    pub source: Option<LaunchSource>,
    /// Its output is gone, it can only be resumed or forgotten: kept from an earlier run of the app, ended with a
    /// host that is gone, or ended long enough ago that the sessions let its screen go (`Sessions::let_go`)
    #[serde(default)]
    pub restored: bool,
    /// Its output is recorded (`terminal_record`), or was
    #[serde(default)]
    pub recording: bool,
    #[serde(default)]
    pub tier: Tier,
    /// For a claimed task: whether the person only watches or has taken over
    #[serde(default)]
    pub control: Option<Control>,
    /// The client was started with its own sandbox on
    #[serde(default)]
    pub sandbox: bool,
    /// When its time budget runs out, in milliseconds since the epoch: `started_at` plus the budget
    #[serde(default)]
    pub deadline: Option<i64>,
    #[serde(default)]
    pub budget_seconds: Option<u64>,
}

impl TerminalInfo {
    /// Whether its client can be started again with its session (`commands::shoal::resume_terminal`): it came from
    /// a card or an agent, and its session is known, or Codex's can be found in its files.
    pub fn resumable(&self) -> bool {
        self.source.is_some() && (self.session.is_some() || self.app == "codex")
    }

    /// As a record of a terminal whose output is gone: ended (at `at`, unless it says when), and to be resumed.
    pub(crate) fn kept(mut self, at: i64) -> Self {
        self.ended_at = self.ended_at.or(Some(at));
        self.activity = None;
        self.asking = None;
        self.restored = true;
        self
    }
}

/// Claude Code's arguments with a session id of ours (`--session-id`), unless they already pick one, continue the
/// last one or print and exit; returns the session to resume it by, when known.
pub fn claude_session(mut args: Vec<String>) -> (Vec<String>, Option<String>) {
    // a copy of a session (`--fork-session`) is a new one: the id given for it, if any, not the one it copies
    if args.iter().any(|a| a == "--fork-session") {
        let id = args
            .iter()
            .position(|a| a == "--session-id")
            .and_then(|at| args.get(at + 1))
            .cloned();
        return (args, id);
    }
    if let Some(at) = args.iter().position(|a| a == "--resume" || a == "-r") {
        let id = args.get(at + 1).filter(|v| !v.starts_with('-')).cloned();
        return (args, id);
    }
    if let Some(at) = args.iter().position(|a| a == "--session-id") {
        let id = args.get(at + 1).cloned();
        return (args, id);
    }
    const OWN: &[&str] = &["--continue", "-c", "--print", "-p", "--fork-session"];
    if args.iter().any(|a| OWN.contains(&a.as_str())) {
        return (args, None);
    }
    let id = uuid::Uuid::new_v4().to_string();
    args.splice(0..0, ["--session-id".to_string(), id.clone()]);
    (args, Some(id))
}

/// What the page's channel receives for a terminal.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum TerminalEvent {
    /// The first event of an attach: escape codes (base64) that draw what the terminal holds now, on a terminal of
    /// this size that was reset
    Snapshot {
        data: String,
        cols: u16,
        rows: u16,
    },
    /// Output bytes, base64 (the terminal's bytes are not always whole UTF-8 characters)
    Output {
        data: String,
    },
    Exit {
        code: Option<u32>,
    },
    /// The page did not acknowledge its output in time and gets no more: it attaches again when it can draw
    Detached,
}

/// Where a terminal's events go, the page's channel; it answers `false` once that is gone.
pub type Sink = Box<dyn Fn(TerminalEvent) -> bool + Send>;

/// What changed, for the app to tell the page (and the person, when a client waits for them).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Change {
    /// A terminal started, ended, was closed, or its activity changed
    Listed,
    /// This client now waits for an approval or an answer
    Waiting(Box<TerminalInfo>),
}

pub type OnChange = Arc<dyn Fn(Change) + Send + Sync>;

/// How many lines above its screen a terminal remembers for a page that comes back.
const SCROLLBACK_LINES: usize = 2000;

/// Flow control, as the xterm.js guide has it: past the high mark of bytes the page has not acknowledged the client
/// is not read (it then waits on its own writes), until the page is below the low mark again.
const HIGH_WATER: usize = 100_000;
const LOW_WATER: usize = 10_000;

/// A page that acknowledges nothing for this long while the client waits on it is detached (a hidden web view,
/// throttled timers): the client goes on, and the page attaches again for what the screen holds then.
const ACK_TIMEOUT: Duration = Duration::from_millis(if cfg!(test) { 400 } else { 5000 });

/// Writes the terminals to keep (`Terminals::keep` takes the snapshot and the lock), whole or not at all.
pub(super) fn save(path: &Path, records: &[TerminalInfo]) -> std::io::Result<()> {
    let text = serde_json::to_vec(records).map_err(std::io::Error::other)?;
    crate::atomic_write(path, &text)
}

/// The terminals kept by the last run, none with its output any more. Those that ran when it was written count as
/// ended then, unless the session host still runs them (`Terminals::list` leaves those to the host).
pub(super) fn load(path: &Path) -> Vec<TerminalInfo> {
    let records: Vec<TerminalInfo> = std::fs::read_to_string(path)
        .ok()
        .and_then(|text| {
            serde_json::from_str(&text)
                .inspect_err(|e| {
                    log::warn!(
                        "the kept terminals in {} are unreadable: {e}",
                        path.display()
                    )
                })
                .ok()
        })
        .unwrap_or_default();
    let modified = std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or_else(now_ms);
    records
        .into_iter()
        .map(|info| info.kept(modified))
        .collect()
}

/// Variables a Claude Code or Codex session gives what it starts. A client started from such a session (the
/// workbench run from one, say) would count itself its child and keep no transcript of its own: in the first real
/// run (11-04) the job's session's cost was never read. Those starting with `CLAUDE_CODE_` are cleared only when the workbench
/// itself was given them, so the person's own settings from their shell stay.
const SESSION_VARS: &[&str] = &[
    "CLAUDECODE",
    "CLAUDE_PID",
    "CLAUDE_EFFORT",
    "CODEX_THREAD_ID",
];

/// Variables that say which terminal, multiplexer or shell this is: inherited from the terminal the workbench was
/// started from or from the shell its environment was read in, they would be wrong here.
const TERMINAL_VARS: &[&str] = &[
    "TERM_PROGRAM",
    "TERM_PROGRAM_VERSION",
    "TERM_SESSION_ID",
    "ITERM_SESSION_ID",
    "ITERM_PROFILE",
    "LC_TERMINAL",
    "LC_TERMINAL_VERSION",
    "TERMINAL_EMULATOR",
    "TMUX",
    "TMUX_PANE",
    "STY",
    "WT_SESSION",
    "WT_PROFILE_ID",
    "ALACRITTY_WINDOW_ID",
    "COLUMNS",
    "LINES",
    "PWD",
    "OLDPWD",
    "SHLVL",
    "_",
];
const TERMINAL_VAR_PREFIXES: &[&str] = &["VSCODE_", "KITTY_", "WEZTERM_", "GHOSTTY_"];

/// On Windows variable names are case-insensitive (`Path` is `PATH`).
pub fn same_name(a: &str, b: &str) -> bool {
    if cfg!(windows) {
        a.eq_ignore_ascii_case(b)
    } else {
        a == b
    }
}

/// The environment a client gets: the person's own (`base`, as their login shell has it), without what belongs to
/// another session or terminal, with this terminal's type, and with the launch's own variables last, so a provider's
/// address and key win over the shell's.
pub fn child_env(
    base: Vec<(String, String)>,
    inherited: &[String],
    launch: &[(String, Option<String>)],
) -> Vec<(String, String)> {
    let cleared = |name: &str| {
        SESSION_VARS.iter().any(|v| same_name(v, name))
            || TERMINAL_VARS.iter().any(|v| same_name(v, name))
            || TERMINAL_VAR_PREFIXES.iter().any(|p| name.starts_with(p))
            || (name.starts_with("CLAUDE_CODE_") && inherited.iter().any(|v| same_name(v, name)))
    };
    let mut env: Vec<(String, String)> = Vec::new();
    let set = |env: &mut Vec<(String, String)>, name: &str, value: Option<String>| {
        env.retain(|(k, _)| !same_name(k, name));
        if let Some(value) = value {
            env.push((name.to_string(), value));
        }
    };
    for (name, value) in base {
        if !cleared(&name) {
            set(&mut env, &name, Some(value));
        }
    }
    set(&mut env, "TERM", Some("xterm-256color".to_string()));
    set(&mut env, "COLORTERM", Some("truecolor".to_string()));
    // An app opened from the Dock has no locale; the clients then print UTF-8 as question marks
    let has_locale = env
        .iter()
        .any(|(k, v)| matches!(k.as_str(), "LANG" | "LC_ALL" | "LC_CTYPE") && !v.is_empty());
    if !cfg!(windows) && !has_locale {
        set(&mut env, "LANG", Some("en_US.UTF-8".to_string()));
    }
    for (name, value) in launch {
        set(&mut env, name, value.clone());
    }
    env
}

/// Whether a file on PATH is a stand-in, named after a client it is not: VS Code puts a `copilot` in a `copilot-shim`
/// folder that fetches and installs Copilot CLI when it finds none. Looking for a client, the app passes over it, as
/// the `shoal` command does, so nothing the app runs on its own sets off an install.
pub fn stand_in(file: &Path) -> bool {
    file.components()
        .any(|part| part.as_os_str().eq_ignore_ascii_case("copilot-shim"))
}

/// The program's file on `path`: an executable file, as a shell would find it (on Windows also with the PATHEXT
/// extensions, `.exe` first), and no stand-in (`stand_in`). A name with a folder in it is taken as it is.
pub fn find_program(program: &str, path: Option<&OsStr>) -> Option<PathBuf> {
    let given = Path::new(program);
    if given.components().count() > 1 {
        return is_runnable(given).then(|| given.to_path_buf());
    }
    let path = path?;
    let extensions: Vec<String> = if cfg!(windows) && given.extension().is_none() {
        std::env::var("PATHEXT")
            .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_string())
            .split(';')
            .filter(|e| !e.is_empty())
            .map(str::to_string)
            .collect()
    } else {
        vec![String::new()]
    };
    std::env::split_paths(path)
        .filter(|dir| dir.is_absolute())
        .flat_map(|dir| {
            extensions
                .iter()
                .map(move |ext| dir.join(format!("{program}{ext}")))
        })
        .find(|candidate| !stand_in(candidate) && is_runnable(candidate))
}

fn is_runnable(file: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(file) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.is_file() && meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        meta.is_file()
    }
}

/// Whether Windows starts this program through cmd: a `.cmd` or `.bat`.
pub fn is_batch(program: &Path) -> bool {
    program
        .extension()
        .and_then(OsStr::to_str)
        .is_some_and(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat"))
}

/// Windows starts a `.cmd` or `.bat` through cmd, which reads these characters in its arguments as its own; such a
/// launch is refused rather than quoted. npm's launchers never get here: they are started without cmd
/// (`npm_launcher`).
fn batch_safe(program: &Path, args: &[String]) -> bool {
    !is_batch(program)
        || !args
            .iter()
            .any(|a| a.contains(['"', '%', '^', '&', '|', '<', '>', '!', '\r', '\n']))
}

/// What one of npm's launchers runs (`claude.cmd`, `codex.cmd`: the batch file npm writes on Windows for a package's
/// program), as the program and the words that come before the person's: Node.js and the package's script, or the
/// package's own `.exe`. Started that way the client gets its words as they are, through no cmd: a hand-over over
/// several lines, quotes, `%` and `!`, and `--settings` with its JSON. Ctrl+C then asks no "Terminate batch job", and
/// the client is the terminal's own process, so ending the terminal ends it. None for a batch file that is not one of
/// npm's launchers, or one whose files are not there; that one is started as it is (`batch_safe`).
///
/// npm writes three kinds (cmd-shim): `"%_prog%"  "%dp0%\node_modules\…\cli.js" %*`, where `%_prog%` is the
/// `node.exe` beside the launcher when there is one and else `node` on the PATH; Node.js's own, as
/// `"%~dp0\node.exe"  "%~dp0\node_modules\…\x.js" %*` with `node  "…" %*` after it; and `"%dp0%\…\x.exe"   %*`
/// for a package whose program is not a script.
pub fn npm_launcher(launcher: &Path, path: Option<&OsStr>) -> Option<(PathBuf, Vec<String>)> {
    let dir = launcher.parent()?.to_string_lossy().into_owned();
    let meta = std::fs::metadata(launcher).ok()?;
    if !is_batch(launcher) || meta.len() > 16 * 1024 {
        return None;
    }
    let text = std::fs::read_to_string(launcher).ok()?;
    // a launcher that sets anything else for its program (pnpm's sets NODE_PATH) would run without it: not npm's
    let sets_more = text.lines().any(|line| {
        let line = line.trim().trim_start_matches('@').to_ascii_lowercase();
        line.starts_with("set ")
            && !["set dp0=", "set \"_prog=", "set pathext=%pathext:;.js;=;%"]
                .iter()
                .any(|known| line.starts_with(known))
    });
    if sets_more {
        return None;
    }
    // `%dp0%` and `%~dp0` are the launcher's folder (cmd gives it with a `\` at the end, and npm writes one after it)
    let local = |word: &str| -> Option<PathBuf> {
        let named = word.replace("%dp0%", &dir).replace("%~dp0", &dir);
        // any other variable is not one of npm's
        (!named.contains('%')).then(|| PathBuf::from(named))
    };
    let node = || {
        let beside = Path::new(&dir).join("node.exe");
        if beside.is_file() {
            Some(beside)
        } else {
            find_program("node", path).filter(|n| !is_batch(n))
        }
    };
    for line in text.lines().map(str::trim) {
        let Some(before) = line.strip_suffix("%*") else {
            continue;
        };
        // the quoted words before the person's: the program or `%_prog%`, then the script
        let quoted: Vec<&str> = before.split('"').skip(1).step_by(2).collect();
        let bare = before.split('"').next().unwrap_or("").trim();
        let (program, rest): (Option<PathBuf>, Vec<&str>) = match quoted.as_slice() {
            ["%_prog%", script, rest @ ..] => (node(), [&[*script][..], rest].concat()),
            [program, script, rest @ ..]
                if program.to_ascii_lowercase().ends_with("\\node.exe") =>
            {
                (
                    local(program).filter(|p| p.is_file()),
                    [&[*script][..], rest].concat(),
                )
            }
            [script, rest @ ..] if bare.eq_ignore_ascii_case("node") => {
                (node(), [&[*script][..], rest].concat())
            }
            [program] if program.to_ascii_lowercase().ends_with(".exe") => {
                (local(program).filter(|p| p.is_file()), Vec::new())
            }
            _ => continue,
        };
        let Some(program) = program else {
            continue;
        };
        let words: Option<Vec<PathBuf>> = rest.iter().map(|w| local(w)).collect();
        let Some(words) = words else {
            continue;
        };
        // the script must be there: a launcher whose package is gone is not started through Node.js
        if words.first().is_some_and(|script| !script.is_file()) {
            continue;
        }
        let words = words
            .into_iter()
            .map(|w| w.to_string_lossy().into_owned())
            .collect();
        return Some((program, words));
    }
    None
}

fn encode(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

pub(super) fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// When a budget of `seconds` from `started_at` runs out, in milliseconds since the epoch.
fn deadline(started_at: i64, seconds: u64) -> i64 {
    started_at.saturating_add(i64::try_from(seconds.saturating_mul(1000)).unwrap_or(i64::MAX))
}

/// What `vt100` leaves to its caller: the client's title, and what the client set that the screen does not model.
#[derive(Default)]
struct Extras {
    title: String,
    /// Private modes (`ESC [ ? n h` and `… l`) other than the screen's own, as the client last set them: focus
    /// reports, wrapping…
    modes: std::collections::BTreeMap<u16, bool>,
    /// The cursor's shape (`ESC [ n SP q`)
    cursor: Option<u16>,
}

/// Private modes that are not kept in `Extras`: the screen models these itself, and the rest is no state to set
/// again (the other alternate screens, the saved cursor, a synchronized update, which ends with its frame).
const NOT_KEPT_MODES: &[u16] = &[
    1, 6, 9, 25, 47, 1000, 1002, 1003, 1005, 1006, 1047, 1048, 1049, 2004, 2026,
];

impl vt100::Callbacks for Extras {
    fn set_window_title(&mut self, _: &mut vt100::Screen, title: &[u8]) {
        self.title = String::from_utf8_lossy(title).into_owned();
    }

    fn unhandled_csi(
        &mut self,
        _: &mut vt100::Screen,
        i1: Option<u8>,
        _i2: Option<u8>,
        params: &[&[u16]],
        c: char,
    ) {
        match (i1, c) {
            (Some(b'?'), 'h' | 'l') => {
                for mode in params.iter().filter_map(|p| p.first()) {
                    if !NOT_KEPT_MODES.contains(mode) {
                        self.modes.insert(*mode, c == 'h');
                    }
                }
            }
            (Some(b' '), 'q') => self.cursor = params.first().and_then(|p| p.first()).copied(),
            _ => {}
        }
    }
}

struct Output {
    /// The terminal as a page would show it now: every byte of output goes in
    screen: vt100::Parser<Extras>,
    /// The page's channel and which attach it came from
    sink: Option<(u64, Sink)>,
    /// Bytes sent to that page which it has not acknowledged
    pending: usize,
    ended: bool,
    code: Option<u32>,
    recorder: Option<Recorder>,
}

impl Output {
    fn new(cols: u16, rows: u16) -> Self {
        Self {
            screen: vt100::Parser::new_with_callbacks(
                rows,
                cols,
                SCROLLBACK_LINES,
                Extras::default(),
            ),
            sink: None,
            pending: 0,
            ended: false,
            code: None,
            recorder: None,
        }
    }

    fn send(&mut self, event: TerminalEvent) {
        if let Some((_, sink)) = &self.sink {
            if !sink(event) {
                self.sink = None;
                self.pending = 0;
            }
        }
    }

    fn push(&mut self, bytes: &[u8]) {
        self.screen.process(bytes);
        if let Some(recorder) = &mut self.recorder {
            recorder.output(bytes);
        }
        if self.sink.is_some() {
            self.pending += bytes.len();
            self.send(TerminalEvent::Output {
                data: encode(bytes),
            });
        }
    }

    /// What a page is sent first: the lines above the screen (with `above`; a page that only looks keeps none, and
    /// is not sent them), the screen, and the modes the client set, as escape codes that draw them on a terminal
    /// that was reset. It asks that terminal nothing: the client's own questions (device attributes, colours, the
    /// cursor's position) were answered when they came and are not in it.
    fn snapshot(&mut self, above: bool) -> Vec<u8> {
        let mut out = Vec::new();
        let screen = self.screen.screen_mut();
        let (rows, cols) = screen.size();
        // A client on the alternate screen is drawn there, so the page is back on an empty main screen when it leaves
        if screen.alternate_screen() {
            out.extend_from_slice(b"\x1b[?1049h");
        }
        screen.set_scrollback(if above { usize::MAX } else { 0 });
        let mut above = screen.scrollback();
        let mut first = true;
        while above > 0 {
            screen.set_scrollback(above);
            let page = above.min(usize::from(rows));
            let lines: Vec<Vec<u8>> = screen.rows_formatted(0, cols).take(page).collect();
            for (i, line) in lines.iter().enumerate() {
                // a line that wrapped into this one runs on; any other starts a new line
                let runs_on = u16::try_from(i)
                    .ok()
                    .and_then(|i| i.checked_sub(1))
                    .is_some_and(|before| screen.row_wrapped(before));
                if !first && !runs_on {
                    out.extend_from_slice(b"\r\n");
                }
                first = false;
                out.extend_from_slice(line);
                out.extend_from_slice(b"\x1b[m");
            }
            above -= page;
        }
        screen.set_scrollback(0);
        if !first {
            // push those lines off the screen, into the page's own scrollback
            out.extend_from_slice(b"\r\n");
            out.extend(std::iter::repeat_n(
                b'\n',
                usize::from(rows).saturating_sub(1),
            ));
        }
        out.extend_from_slice(&screen.state_formatted());
        let extras = self.screen.callbacks();
        for (mode, on) in &extras.modes {
            out.extend_from_slice(
                format!("\x1b[?{mode}{}", if *on { 'h' } else { 'l' }).as_bytes(),
            );
        }
        if let Some(shape) = extras.cursor {
            out.extend_from_slice(format!("\x1b[{shape} q").as_bytes());
        }
        let title: String = extras.title.chars().filter(|c| !c.is_control()).collect();
        if !title.is_empty() {
            out.extend_from_slice(format!("\x1b]2;{title}\x07").as_bytes());
        }
        out
    }
}

/// The client's own title as a name for its terminal: without the spinner or symbol and the spaces it starts with;
/// `None` when nothing is left, or when it only repeats the program (`programs`) or the folder.
fn client_name(title: &str, programs: &[String], cwd: Option<&str>) -> Option<String> {
    let name = title
        .trim_start_matches(|c: char| !c.is_alphanumeric())
        .trim_end();
    if name.is_empty() || programs.iter().any(|p| p.eq_ignore_ascii_case(name)) {
        return None;
    }
    if let Some(cwd) = cwd {
        let folder = Path::new(cwd).file_name().map(|f| f.to_string_lossy());
        let home = dirs::home_dir().map(|h| h.to_string_lossy().into_owned());
        let short = home
            .as_deref()
            .and_then(|h| cwd.strip_prefix(h))
            .map(|rest| format!("~{rest}"));
        let whole = title.trim();
        if folder.as_deref() == Some(name) || whole == cwd || short.as_deref() == Some(whole) {
            return None;
        }
    }
    Some(name.to_string())
}

/// How a client's end is told: the code it exited with on its own, and why it ended. One that was ended (`asked`: by
/// the person, the app or its budget), or that a hang-up, an interrupt or a request to terminate ended (the signal
/// itself, or a shell's code for it: 129, 130, 143), has no code: that is no failure.
fn ending(code: u32, signal: Option<&str>, asked: Option<EndedBy>) -> (Option<u32>, EndedBy) {
    if let Some(asked) = asked {
        return (None, asked);
    }
    match signal {
        // `strsignal`'s words, with the number after them on macOS
        Some(name) => {
            let polite = ["Hangup", "Interrupt", "Terminated"]
                .iter()
                .any(|s| name.starts_with(s));
            ((!polite).then_some(code), EndedBy::Signal)
        }
        None if matches!(code, 129 | 130 | 143) => (None, EndedBy::Signal),
        None => (Some(code), EndedBy::Exit),
    }
}

/// Whether input came from the person, not from the terminal answering the client (focus and mouse reports,
/// cursor positions) or a cursor key: those all start with an escape.
fn from_the_person(data: &[u8]) -> bool {
    data.first().is_some_and(|b| *b != 0x1b)
}

/// Whether input is only the terminal answering the client, told by its shape: reports of focus, of the cursor's
/// position, of device attributes, of modes, of the window's size, of colours (OSC 4, 10 to 19), and the answers that
/// come as a device control string (the terminal's version, its settings). A watched terminal takes these from the
/// page and nothing else: keys, text and pastes are the person's. (`ESC [ 1 ; 5 R` is also Ctrl+F3 on some terminals;
/// by its shape it passes as a cursor report.)
fn terminal_reply(data: &[u8]) -> bool {
    let mut rest = data;
    while let Some(length) = reply_length(rest) {
        rest = &rest[length..];
        if rest.is_empty() {
            return true;
        }
    }
    false
}

/// The length of the reply `data` starts with, if it starts with one.
fn reply_length(data: &[u8]) -> Option<usize> {
    let body = data.strip_prefix(b"\x1b")?;
    match *body.first()? {
        b'[' => {
            let params = body[1..]
                .iter()
                .take_while(|b| matches!(b, b'0'..=b'9' | b';' | b'?' | b'>' | b'=' | b'$'))
                .count();
            let (params, last) = (&body[1..1 + params], *body.get(1 + params)?);
            let numbered = params.iter().any(u8::is_ascii_digit);
            let reply = match last {
                b'I' | b'O' => params.is_empty(),
                b'R' | b'n' | b't' => numbered && !params.contains(&b'$'),
                b'c' => matches!(params.first(), Some(b'?' | b'>' | b'=')),
                b'y' => params.ends_with(b"$"),
                b'u' => params.first() == Some(&b'?'),
                _ => false,
            };
            reply.then_some(params.len() + 3)
        }
        kind @ (b']' | b'P') => {
            let text = &body[1..];
            let end = text.iter().position(|b| matches!(b, 0x07 | 0x1b))?;
            let ended = match text[end] {
                0x07 => end + 1,
                _ => (text.get(end + 1) == Some(&b'\\')).then_some(end + 2)?,
            };
            let reply = if kind == b']' {
                let code = text[..end].split(|b| *b == b';').next()?;
                matches!(
                    std::str::from_utf8(code).ok()?.parse::<u16>().ok()?,
                    4 | 10..=19
                )
            } else {
                [&b">|"[..], b"0$r", b"1$r", b"0+r", b"1+r"]
                    .iter()
                    .any(|answer| text.starts_with(answer))
            };
            reply.then_some(ended + 2)
        }
        _ => None,
    }
}

/// A launch's own files (a provider's temporary settings, the hooks' token), deleted if starting it fails, at
/// whichever step. A terminal that starts takes them over, and deletes them when its client ends.
/// What the pseudo console asks as it starts on Windows: where the cursor is (a device status report, `ESC[6n`). It
/// starts the client only once that is answered. A page answers what a client asks; this one the terminal answers
/// itself, and the page never sees it: a terminal no page has opened yet, such as a claimed task's, starts at once,
/// and the question is not answered twice.
#[cfg(windows)]
const CONSOLE_QUESTION: &[u8] = b"\x1b[6n";

/// How far into a terminal's output the pseudo console's question is looked for: it comes before anything the client
/// prints.
#[cfg(windows)]
const CONSOLE_OPENING: usize = 256;

/// Where the pseudo console's opening question is in this chunk of a terminal's output, `seen` bytes into it.
#[cfg(windows)]
fn console_question(chunk: &[u8], seen: usize) -> Option<usize> {
    chunk
        .windows(CONSOLE_QUESTION.len())
        .position(|w| w == CONSOLE_QUESTION)
        .filter(|at| seen + at < CONSOLE_OPENING)
}

struct Cleanup(Vec<PathBuf>);

impl Drop for Cleanup {
    fn drop(&mut self) {
        for file in &self.0 {
            let _ = std::fs::remove_file(file);
        }
    }
}

/// How many ended terminals keep their screen, for a page that still shows one that has just ended. The older
/// ones give it up when a terminal starts (`Sessions::let_go`).
const ENDED_SCREENS: usize = 8;

/// How long a hung-up client has to exit before it and what it started are killed (macOS and Linux: Windows
/// terminates the process at once).
#[cfg(unix)]
const HANG_UP_GRACE: Duration = Duration::from_secs(3);

struct Terminal {
    info: Mutex<TerminalInfo>,
    /// What the person types goes to a writer thread of its own, in order; `None` once the client ended
    input: Mutex<Option<mpsc::Sender<Vec<u8>>>>,
    /// The pty, to resize it. `None` once the client has ended (macOS and Linux): the reader and the writer have
    /// descriptors of their own, and an ended terminal would otherwise hold a pty for as long as the host lives
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    /// The client's pid, which leads its own process group (portable-pty starts it in a session of its own); only
    /// macOS and Linux signal the group
    #[cfg(unix)]
    pid: Option<u32>,
    /// Windows: the job the client and what it starts are in (`process::Job`); none where the system refused one
    #[cfg(windows)]
    job: Option<crate::process::Job>,
    /// The client has exited (its pid may be reused from then on)
    exited: std::sync::atomic::AtomicBool,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    output: Mutex<Output>,
    /// Wakes the reader when the page acknowledges output, attaches or detaches (with `output`)
    flow: Condvar,
    cleanup: Mutex<Vec<PathBuf>>,
    /// What a hook must show to report this terminal's activity
    token: String,
    /// Where the person's answer to the question in `info.asking` goes: its hook waits at the other end
    held: Mutex<Option<tokio::sync::oneshot::Sender<bool>>>,
    on_change: OnChange,
    /// Who asked it to end (the person or the app quitting), so that its end is no failure (see `ending`)
    asked: Mutex<Option<EndedBy>>,
    /// The names its program goes by, which a title only repeats (`client_name`)
    programs: Vec<String>,
    /// Its name was given at its start (`Launch::name`): the client's title does not replace it
    named: bool,
}

impl Terminal {
    /// Records what the client is doing, and says so if that changed.
    fn set_activity(&self, activity: Activity) {
        let info = match self.info.lock() {
            Ok(mut info) if info.ended_at.is_none() && info.activity != Some(activity) => {
                info.activity = Some(activity);
                info.activity_at = Some(now_ms());
                // a question goes with the wait it came in: the client went on, so it was answered in the terminal
                info.asking = None;
                self.unhold();
                info.clone()
            }
            _ => return,
        };
        (self.on_change)(Change::Listed);
        if activity == Activity::Waiting {
            (self.on_change)(Change::Waiting(Box::new(info)));
        }
    }

    /// Answers the hook that waits nothing: Claude Code asks in the terminal, as it does without the app. Called
    /// with `info` locked, as the question in it goes at the same moment.
    fn unhold(&self) {
        if let Ok(mut held) = self.held.lock() {
            *held = None;
        }
    }

    /// Lets go of the question held for this terminal (`question`: only if it is still that one), and says so.
    fn let_go(&self, question: Option<&str>) {
        let had = self.info.lock().is_ok_and(|mut info| {
            let had = info
                .asking
                .take_if(|asking| question.is_none_or(|id| asking.id == id))
                .is_some();
            if had {
                self.unhold();
            }
            had
        });
        if had {
            (self.on_change)(Change::Listed);
        }
    }

    fn activity(&self) -> Option<Activity> {
        self.info.lock().ok().and_then(|i| i.activity)
    }

    fn running(&self) -> bool {
        self.info
            .lock()
            .map(|i| i.ended_at.is_none())
            .unwrap_or(false)
    }

    /// Takes the client's title as the terminal's name, and says so if that changed.
    fn set_title(&self, title: &str) {
        if self.named {
            return;
        }
        let changed = match self.info.lock() {
            Ok(mut info) => {
                let name = client_name(title, &self.programs, info.cwd.as_deref());
                let changed = info.name != name;
                info.name = name;
                changed
            }
            Err(_) => false,
        };
        if changed {
            (self.on_change)(Change::Listed);
        }
    }

    /// Before more of the client's output is read: while the page has too much it has not acknowledged, wait for
    /// it. A page that acknowledges nothing for `ACK_TIMEOUT` is told and detached; with no page, nothing waits.
    fn wait_for_page(&self) {
        let Ok(mut output) = self.output.lock() else {
            return;
        };
        if output.sink.is_none() || output.pending <= HIGH_WATER {
            return;
        }
        let deadline = Instant::now() + ACK_TIMEOUT;
        while output.sink.is_some() && output.pending >= LOW_WATER {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                output.send(TerminalEvent::Detached);
                output.sink = None;
                output.pending = 0;
                break;
            }
            output = match self.flow.wait_timeout(output, left) {
                Ok((output, _)) => output,
                Err(_) => return,
            };
        }
    }

    /// Writes a marker into the recording, if there is one.
    fn mark(&self, label: &str) {
        if let Ok(mut output) = self.output.lock() {
            if let Some(recorder) = &mut output.recorder {
                recorder.marker(label);
            }
        }
    }

    /// Ends the client when its time budget runs out, as "End" would. The deadline may be moved or cleared while
    /// the client runs, so it is read again each time.
    // ponytail: a thread a terminal that looks at its deadline four times a second; one shared timer if terminals
    // are ever counted in hundreds
    fn watch_budget(self: &Arc<Self>) {
        let me = self.clone();
        std::thread::spawn(move || {
            while !me.exited.load(Ordering::SeqCst) {
                let spent = me
                    .info
                    .lock()
                    .is_ok_and(|info| info.deadline.is_some_and(|at| now_ms() >= at));
                if spent {
                    me.mark("budget spent");
                    me.hang_up(EndedBy::Budget);
                    return;
                }
                std::thread::sleep(Duration::from_millis(250));
            }
        });
    }

    fn remove_files(&self) {
        let files = self
            .cleanup
            .lock()
            .map(|mut f| std::mem::take(&mut *f))
            .unwrap_or_default();
        for file in files {
            let _ = std::fs::remove_file(file);
        }
    }

    /// Hangs the client up, as closing a terminal window does: SIGHUP to its process group, and what is still there
    /// after `HANG_UP_GRACE` is killed (a client that ignores SIGHUP, or something it started that holds the
    /// terminal open). On Windows the client's job is ended: the client and everything it started.
    fn hang_up(self: &Arc<Self>, by: EndedBy) {
        // A client that has exited is reaped, and its pid may be another process's by now: nothing is signalled.
        // (Its end is told moments later, once its last output is read; until then it still counts as running.)
        if self.exited.load(Ordering::SeqCst) {
            return;
        }
        if let Ok(mut asked) = self.asked.lock() {
            asked.get_or_insert(by);
        }
        #[cfg(unix)]
        if let Some(pid) = self.pid.and_then(|p| i32::try_from(p).ok()) {
            // SAFETY: the pid is our child's and leads its own group; it is not reaped while `exited` is false
            if unsafe { libc::killpg(pid, libc::SIGHUP) } == 0 {
                let me = self.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(HANG_UP_GRACE);
                    me.kill_group();
                });
                return;
            }
        }
        #[cfg(windows)]
        if self.job.as_ref().is_some_and(|job| job.terminate(1)) {
            return;
        }
        if let Ok(mut killer) = self.killer.lock() {
            let _ = killer.kill();
        }
    }

    /// Reads what the client prints until its terminal closes: into the screen (and from there the page and the
    /// recording), with the title it sets and, for Codex, what its notifications say it is doing.
    /// Windows: answers the pseudo console's opening question (`CONSOLE_QUESTION`) through the terminal's input, as a
    /// page would: the cursor is where the client begins, the top left of its fresh screen.
    #[cfg(windows)]
    fn answer_console(&self) {
        if let Some(input) = self.input.lock().ok().and_then(|input| input.clone()) {
            let _ = input.send(b"\x1b[1;1R".to_vec());
        }
    }

    fn read_loop(&self, mut reader: Box<dyn Read + Send>, codex: bool) {
        let mut buf = [0u8; 16 * 1024];
        let mut osc = OscScanner::default();
        let mut title = String::new();
        // Windows: the pseudo console asks where the cursor is as it starts (portable-pty has it take the cursor
        // over) and starts the client only once that is answered (`console_question`)
        #[cfg(windows)]
        let mut opening = Some(0usize);
        loop {
            self.wait_for_page();
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    #[cfg(windows)]
                    let n = match opening {
                        Some(seen) => match console_question(&buf[..n], seen) {
                            Some(at) => {
                                opening = None;
                                self.answer_console();
                                buf.copy_within(at + CONSOLE_QUESTION.len()..n, at);
                                n - CONSOLE_QUESTION.len()
                            }
                            None => {
                                opening = (seen + n < CONSOLE_OPENING).then_some(seen + n);
                                n
                            }
                        },
                        None => n,
                    };
                    let mut retitled = false;
                    if let Ok(mut output) = self.output.lock() {
                        output.push(&buf[..n]);
                        let now = &output.screen.callbacks().title;
                        if *now != title {
                            title.clone_from(now);
                            retitled = true;
                        }
                    }
                    if retitled {
                        self.set_title(&title);
                    }
                    if codex {
                        for (code, body) in osc.feed(&buf[..n]) {
                            if let Some(activity) = (code == "9")
                                .then(|| terminal_state::codex_activity(&body))
                                .flatten()
                            {
                                self.set_activity(activity);
                            }
                        }
                    }
                }
            }
        }
    }

    /// Waits for the client to end, then says how: after its last output (`last_output`, from `read_loop`), to the
    /// page, the recording and whoever listens for changes; its launch's files are deleted.
    fn watch_end(
        &self,
        mut child: Box<dyn portable_pty::Child + Send + Sync>,
        last_output: &mpsc::Receiver<()>,
    ) {
        let status = child.wait().ok();
        self.exited.store(true, Ordering::SeqCst);
        let asked = self.asked.lock().ok().and_then(|a| *a);
        let (code, by) = match &status {
            Some(status) => ending(status.exit_code(), status.signal(), asked),
            // its end could not be read: no code to call a failure
            None => (None, asked.unwrap_or(EndedBy::Exit)),
        };
        let status = status.map(|s| terminal_record::exit_status(s.exit_code(), s.signal()));
        if let Ok(mut input) = self.input.lock() {
            *input = None;
        }
        // The last output first; something the client left running may hold the terminal open, so not forever
        let _ = last_output.recv_timeout(Duration::from_secs(2));
        // The pty goes with the client; what is still to read comes through the reader's own descriptor. On
        // Windows closing the console would end what the client left running, so there it stays.
        #[cfg(unix)]
        if let Ok(mut master) = self.master.lock() {
            *master = None;
        }
        if let Ok(mut info) = self.info.lock() {
            info.ended_at = Some(now_ms());
            info.exit_code = code;
            info.ended_by = Some(by);
            info.asking = None;
            self.unhold();
        }
        if let Ok(mut output) = self.output.lock() {
            output.ended = true;
            output.code = code;
            output.send(TerminalEvent::Exit { code });
            if let Some(mut recorder) = output.recorder.take() {
                recorder.exit(status);
            }
        }
        self.flow.notify_all();
        self.remove_files();
        (self.on_change)(Change::Listed);
    }

    /// Gives up an ended terminal's screen and the lines above it: its record stays, to be resumed.
    fn release(&self) {
        match self.info.lock() {
            Ok(mut info) if !info.restored => info.restored = true,
            _ => return,
        }
        if let Ok(mut output) = self.output.lock() {
            output.screen = vt100::Parser::new_with_callbacks(1, 1, 0, Extras::default());
            output.sink = None;
            output.pending = 0;
        }
    }

    /// Kills what is left of the client's process group, if it has not exited.
    fn kill_group(&self) {
        #[cfg(unix)]
        if let Some(pid) = self.pid.and_then(|p| i32::try_from(p).ok()) {
            if !self.exited.load(Ordering::SeqCst) {
                // SAFETY: as in `hang_up`; checked just above that the child is not reaped
                unsafe { libc::killpg(pid, libc::SIGKILL) };
            }
        }
    }
}

/// The terminals that run here, each with its pseudo-terminal, screen and recording: in the session host on macOS
/// and Linux (`terminal_host`), in the app itself on Windows. The app reaches them through `Terminals`.
#[derive(Default)]
pub struct Sessions {
    open: Mutex<HashMap<String, Arc<Terminal>>>,
    attaches: AtomicU64,
    /// The port of the server the hooks report to (`terminal_state::serve`), once it runs
    hook_port: Mutex<Option<u16>>,
    /// Where recordings go (`<data dir>/recordings`); `None`: nothing is recorded
    recordings: Option<PathBuf>,
    /// Whether an app is there to answer questions (`Sessions::front`), and the terminal the person looks at
    front: Mutex<(bool, Option<String>)>,
}

/// A held question's place in its terminal, given up when its hook stops waiting (answered, timed out, gone).
struct Question(Arc<Terminal>, String);

impl Drop for Question {
    fn drop(&mut self) {
        self.0.let_go(Some(&self.1));
    }
}

impl Sessions {
    pub fn new(recordings: Option<PathBuf>) -> Self {
        Self {
            recordings,
            ..Self::default()
        }
    }

    pub fn set_hook_port(&self, port: u16) {
        if let Ok(mut p) = self.hook_port.lock() {
            *p = Some(port);
        }
    }

    pub fn hook_port(&self) -> Option<u16> {
        self.hook_port.lock().ok().and_then(|p| *p)
    }

    /// The hooks a Claude Code session started here is given (`terminal_state`), and the file its settings go into
    /// where they do not go in as JSON. On macOS and Linux the hooks are lines that read the terminal's variables in
    /// the shell Claude Code runs them in. On Windows they name curl and this terminal's id, port and token file
    /// themselves (`claude_hooks_exec`): there are none before the hook server runs or without Windows' curl, and the
    /// session then only shows that it runs. The settings go into a file there, deleted with the terminal: a client
    /// that only cmd starts (`batch_safe`) could not be given their quotes.
    fn claude_hooks(&self, id: &str) -> (Option<serde_json::Value>, Option<PathBuf>) {
        if !cfg!(windows) {
            return (Some(terminal_state::claude_hooks()), None);
        }
        let header = terminal_state::token_header_path(id);
        let hooks = match (self.hook_port(), terminal_state::windows_curl()) {
            (Some(port), Some(curl)) => {
                Some(terminal_state::claude_hooks_exec(&curl, port, id, &header))
            }
            (port, curl) => {
                log::warn!("terminal {id}: Claude Code gets no hooks (hook server port {port:?}, curl {curl:?})");
                None
            }
        };
        let file = terminal_state::hook_dir().join(format!("{id}.settings.json"));
        (hooks, Some(file))
    }

    /// How many clients run.
    pub fn running(&self) -> usize {
        self.open
            .lock()
            .map(|open| open.values().filter(|t| t.running()).count())
            .unwrap_or(0)
    }

    /// A hook's report: taken only from the terminal's own token, while it runs.
    pub fn report(&self, id: &str, token: &str, activity: Activity) -> bool {
        use subtle::ConstantTimeEq;
        let Ok(terminal) = self.get(id) else {
            return false;
        };
        if !bool::from(terminal.token.as_bytes().ct_eq(token.as_bytes())) {
            return false;
        }
        terminal.set_activity(activity);
        true
    }

    /// The app says whether it answers questions (`hold`: it is there, and Settings leave the switch on) and which
    /// terminal the person looks at now (its session page open in a focused window). A question is held only while
    /// the person is not at its terminal: the one held for the terminal now in front is let go, and all of them
    /// when nobody answers any more.
    pub fn front(&self, hold: bool, id: Option<&str>) {
        if let Ok(mut front) = self.front.lock() {
            *front = (hold, id.map(str::to_string));
        }
        let open: Vec<(String, Arc<Terminal>)> = self
            .open
            .lock()
            .map(|open| open.iter().map(|(k, t)| (k.clone(), t.clone())).collect())
            .unwrap_or_default();
        for (key, terminal) in open {
            if !hold || id == Some(key.as_str()) {
                terminal.let_go(None);
            }
        }
    }

    /// A permission hook's question (`terminal_state::serve`), taken only from the terminal's own token. The client
    /// waits for the person either way. The question is held, and the answer awaited, when an app answers
    /// questions, the person is not at this terminal, and allow or deny can answer it; else it is left, and the
    /// hook returns at once for Claude Code to ask in the terminal.
    // ponytail: one question a terminal. A second that comes while one is held (tool calls side by side) is asked
    // in the terminal alone; a queue per terminal if that turns out common
    pub fn ask(&self, id: &str, token: &str, asked: &serde_json::Value) -> Asked {
        use subtle::ConstantTimeEq;
        let Ok(terminal) = self.get(id) else {
            return Asked::Refused;
        };
        if !bool::from(terminal.token.as_bytes().ct_eq(token.as_bytes())) {
            return Asked::Refused;
        }
        let held = self
            .front
            .lock()
            .is_ok_and(|front| front.0 && front.1.as_deref() != Some(id));
        let question = terminal_state::question(asked).filter(|_| held);
        let (answer, answered) = tokio::sync::oneshot::channel();
        let asking = terminal.info.lock().ok().and_then(|mut info| {
            let (tool, what) =
                question.filter(|_| info.ended_at.is_none() && info.asking.is_none())?;
            *terminal.held.lock().ok()? = Some(answer);
            if info.activity != Some(Activity::Waiting) {
                info.activity = Some(Activity::Waiting);
                info.activity_at = Some(now_ms());
            }
            let id = uuid::Uuid::new_v4().simple().to_string();
            info.asking = Some(Asking {
                id: id.clone(),
                tool,
                what,
            });
            Some((id, info.clone()))
        });
        let Some((id, info)) = asking else {
            terminal.set_activity(Activity::Waiting);
            return Asked::Left;
        };
        let question = Question(terminal.clone(), id);
        (terminal.on_change)(Change::Listed);
        (terminal.on_change)(Change::Waiting(Box::new(info)));
        Asked::Held(Box::pin(async move {
            let _question = question;
            answered.await.ok()
        }))
    }

    /// The person's answer to the question a terminal holds: its hook hands it to Claude Code, for this one call.
    /// The client is back at work either way (told no, it goes on with its turn), and a recording is marked.
    /// Refused when that question is no longer held: answered already, let go, or timed out.
    pub fn answer(&self, id: &str, question: &str, allow: bool) -> Result<(), String> {
        let terminal = self.get(id)?;
        let (asking, held) = {
            let mut info = terminal.info.lock().map_err(|_| say("noTerminal", &[]))?;
            let asking = info.asking.take_if(|asking| asking.id == question);
            let held = asking
                .as_ref()
                .and_then(|_| terminal.held.lock().ok()?.take());
            let (Some(asking), Some(held)) = (asking, held) else {
                return Err(say("noQuestion", &[]));
            };
            info.activity = Some(Activity::Working);
            info.activity_at = Some(now_ms());
            (asking, held)
        };
        let sent = held.send(allow).is_ok();
        if sent {
            let word = if allow { "allowed" } else { "denied" };
            terminal.mark(&format!("{word} {}", asking.tool));
        }
        (terminal.on_change)(Change::Listed);
        sent.then_some(()).ok_or_else(|| say("noQuestion", &[]))
    }

    /// Starts a launch in a new terminal of `cols` × `rows`. `base` is the person's environment (see
    /// `commands::misc::launch_base_env`), `inherited` the names of the variables the workbench itself was given.
    pub fn start(
        &self,
        launch: Launch,
        base: Vec<(String, String)>,
        inherited: &[String],
        (cols, rows): (u16, u16),
        on_change: OnChange,
    ) -> Result<TerminalInfo, String> {
        // deleted on every way out of here but the last
        let mut cleanup = Cleanup(launch.cleanup.clone());
        let id = uuid::Uuid::new_v4().to_string();
        let token = uuid::Uuid::new_v4().simple().to_string();
        // Hooks and notifications for this session alone (terminal_state), and Claude Code's session id
        let mut session = launch.session.clone();
        // A sandbox that was asked for is on, or the client is not started. Only Claude Code's is known well enough
        // to turn on and to trust that it refuses to run without it (`terminal_state::claude_sandbox`)
        if launch.sandbox && (launch.plain || launch.app != "claude") {
            return Err(say("sandboxUnsupported", &[("client", &launch.app)]));
        }
        // Claude Code's sandbox does not run on Windows (WSL2 only), and with `failIfUnavailable` Claude Code would
        // end at its start: the task is refused before anything starts, with the reason
        if launch.sandbox && cfg!(windows) {
            return Err(say("sandboxWindows", &[]));
        }
        let sandbox = launch.sandbox.then(|| {
            let mut sandbox = terminal_state::claude_sandbox(&launch.sandbox_hosts);
            if launch.unasked {
                sandbox["autoAllowBashIfSandboxed"] = true.into();
                // A kernel on this computer is reached directly: inside the sandbox NO_PROXY names 127.0.0.1, so git
                // and Python skip the sandbox's proxy for it, and a direct connection to this computer is refused
                // unless local binding is allowed (measured on Claude Code 2.1.337, 2026-12-06: curl to the kernel
                // gave 000 without it and 404 with it)
                if launch
                    .sandbox_hosts
                    .iter()
                    .any(|h| h == "127.0.0.1" || h == "localhost")
                {
                    sandbox["network"]["allowLocalBinding"] = true.into();
                }
            }
            sandbox
        });
        let args = match launch.app.as_str() {
            _ if launch.plain => launch.args.clone(),
            "claude" => {
                let (args, claude_id) = claude_session(launch.args.clone());
                session = claude_id;
                // a claimed task, and any session that runs unasked, is kept from the keys and from rewriting what it
                // pushed
                let guard = if launch.tier == Tier::Claimed || launch.unasked {
                    let mut guard =
                        terminal_state::claude_guard(&launch.sandbox_hosts, launch.sandbox);
                    guard.extend(launch.deny.iter().map(|path| format!("Read({path})")));
                    guard
                } else {
                    Vec::new()
                };
                let (hooks, file) = self.claude_hooks(&id);
                if let Some(file) = &file {
                    cleanup.0.push(file.clone());
                }
                terminal_state::with_claude_settings(
                    args,
                    &launch.cleanup,
                    hooks,
                    sandbox,
                    &guard,
                    file.as_deref(),
                )
                .map_err(|e| say("terminalStart", &[("error", &e)]))?
            }
            "codex" => [terminal_state::codex_args(), launch.args.clone()].concat(),
            _ => launch.args.clone(),
        };
        let mut own_env = launch.env.clone();
        own_env.push((terminal_state::TERMINAL_VAR.into(), Some(id.clone())));
        if let Some(port) = self.hook_port() {
            own_env.push((terminal_state::PORT_VAR.into(), Some(port.to_string())));
        }
        // The token reaches the hooks' curl through a file only the person can read, not through its arguments
        if launch.app == "claude" && !launch.plain {
            let header = terminal_state::write_token_header(&id, &token)
                .map_err(|e| say("terminalStart", &[("error", &e)]))?;
            own_env.push((
                terminal_state::HEADER_VAR.into(),
                Some(header.to_string_lossy().into_owned()),
            ));
            cleanup.0.push(header);
        }
        let env = child_env(base, inherited, &own_env);
        let path = env
            .iter()
            .find(|(k, _)| same_name(k, "PATH"))
            .map(|(_, v)| v.clone());
        let found = find_program(&launch.program, path.as_deref().map(OsStr::new))
            .ok_or_else(|| say("cliNotFound", &[("program", &launch.program)]))?;
        // one of npm's launchers starts its client through no cmd (`npm_launcher`)
        let launched = cfg!(windows)
            .then(|| npm_launcher(&found, path.as_deref().map(OsStr::new)))
            .flatten();
        let (program, args) = match launched {
            Some((program, before)) => (program, [before, args].concat()),
            None => (found.clone(), args),
        };
        if !batch_safe(&program, &args) {
            return Err(say("batchArgs", &[("program", &program.display())]));
        }
        // the home as the clients find it: on Windows `USERPROFILE`, which a home of the app's own moves
        let cwd = launch
            .cwd
            .clone()
            .or_else(std::env::home_dir)
            .ok_or_else(|| say("noHome", &[]))?;

        let pair = native_pty_system()
            .openpty(PtySize {
                rows: rows.max(2),
                cols: cols.max(10),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| say("terminalStart", &[("error", &e)]))?;
        let mut cmd = CommandBuilder::new(&program);
        cmd.args(&args);
        cmd.env_clear();
        for (name, value) in &env {
            cmd.env(name, value);
        }
        cmd.cwd(&cwd);
        let mut child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| say("terminalStart", &[("error", &e)]))?;
        // On Windows the client goes into a job of its own, right after its start: what it starts goes there too, and
        // ending the terminal ends them all, as does the app ending in any way (`process::Job`)
        #[cfg(windows)]
        let job = child.as_raw_handle().and_then(|handle| {
            let job = crate::process::Job::new().and_then(|job| job.assign(handle).map(|()| job));
            job.inspect_err(|e| log::warn!("terminal {id}: the client is not in a job: {e}"))
                .ok()
        });
        // The client holds the terminal's other end now; with ours dropped, reading ends when it exits
        drop(pair.slave);
        let reader = pair.master.try_clone_reader();
        let writer = pair.master.take_writer();
        let (reader, mut writer) = match (reader, writer) {
            (Ok(reader), Ok(writer)) => (reader, writer),
            (Err(e), _) | (_, Err(e)) => {
                let _ = child.kill();
                return Err(say("terminalStart", &[("error", &e)]));
            }
        };
        // Typing never waits on a client that is not reading: a thread of its own writes it, in order
        let (input, typed) = mpsc::channel::<Vec<u8>>();
        std::thread::spawn(move || {
            while let Ok(data) = typed.recv() {
                if writer
                    .write_all(&data)
                    .and_then(|_| writer.flush())
                    .is_err()
                {
                    break;
                }
            }
        });

        let (cols, rows) = (cols.max(10), rows.max(2));
        let mut output = Output::new(cols, rows);
        let claimed = launch.tier == Tier::Claimed;
        // a claimed task is always recorded
        if launch.record || claimed {
            output.recorder = self.recordings.as_deref().and_then(|dir| {
                Recorder::start(dir, &id, launch.record_from.as_deref(), cols, rows, &launch)
                    .inspect_err(|e| log::warn!("terminal {id} is not recorded: {e}"))
                    .ok()
            });
        }
        let started_at = now_ms();
        let info = TerminalInfo {
            id,
            app: launch.app.clone(),
            title: launch.title.clone(),
            cwd: Some(cwd.to_string_lossy().into_owned()),
            started_at,
            session,
            source: launch.source.clone(),
            recording: output.recorder.is_some(),
            tier: launch.tier,
            control: claimed.then_some(Control::Watching),
            sandbox: launch.sandbox,
            deadline: launch.budget_seconds.map(|s| deadline(started_at, s)),
            budget_seconds: launch.budget_seconds,
            name: launch.name.clone(),
            ..TerminalInfo::default()
        };
        let mut programs = vec![launch.app.clone()];
        programs.extend(
            found
                .file_stem()
                .map(|name| name.to_string_lossy().into_owned()),
        );
        if launch.app == "claude" {
            programs.push("Claude Code".to_string());
        }
        let terminal = Arc::new(Terminal {
            info: Mutex::new(info.clone()),
            input: Mutex::new(Some(input)),
            master: Mutex::new(Some(pair.master)),
            #[cfg(unix)]
            pid: child.process_id(),
            #[cfg(windows)]
            job,
            exited: Default::default(),
            killer: Mutex::new(child.clone_killer()),
            output: Mutex::new(output),
            flow: Condvar::new(),
            cleanup: Mutex::new(std::mem::take(&mut cleanup.0)),
            token,
            held: Mutex::new(None),
            on_change,
            asked: Mutex::new(None),
            programs,
            named: launch.name.is_some(),
        });
        self.open
            .lock()
            .map_err(|_| say("terminalStart", &[("error", &"lock")]))?
            .insert(info.id.clone(), terminal.clone());
        self.let_go();
        terminal.watch_budget();

        let (read_done, last_output) = mpsc::channel::<()>();
        let (reading, codex) = (terminal.clone(), launch.app == "codex");
        std::thread::spawn(move || {
            reading.read_loop(reader, codex);
            let _ = read_done.send(());
        });
        std::thread::spawn(move || terminal.watch_end(child, &last_output));
        Ok(info)
    }

    /// Lets go of what ended terminals hold, beyond the last `ENDED_SCREENS` to end: no page lists them to be
    /// closed, and these sessions live for as long as an app is connected. One that can be resumed keeps its record
    /// and its recording without its screen (`restored`); one that cannot is forgotten, its recording with it.
    // ponytail: the records of resumable ones stay for this process's life, a few hundred bytes each; drop the
    // oldest once the app keeps its own (`Terminals::past`) if a host ever lists thousands
    fn let_go(&self) {
        let Ok(mut open) = self.open.lock() else {
            return;
        };
        let mut ended: Vec<(i64, String, bool)> = open
            .iter()
            .filter_map(|(id, terminal)| {
                let info = terminal.info.lock().ok()?;
                Some((info.ended_at?, id.clone(), info.resumable()))
            })
            .collect();
        ended.sort();
        let extra = ended.len().saturating_sub(ENDED_SCREENS);
        for (_, id, resumable) in ended.into_iter().take(extra) {
            if resumable {
                if let Some(terminal) = open.get(&id) {
                    terminal.release();
                }
            } else {
                self.forget(&mut open, &id);
            }
        }
    }

    /// Forgets a terminal, and deletes its recording.
    fn forget(&self, open: &mut HashMap<String, Arc<Terminal>>, id: &str) {
        open.remove(id);
        if let Some(dir) = &self.recordings {
            let _ = std::fs::remove_file(terminal_record::path(dir, id));
        }
    }

    fn get(&self, id: &str) -> Result<Arc<Terminal>, String> {
        self.open
            .lock()
            .ok()
            .and_then(|open| open.get(id).cloned())
            .ok_or_else(|| say("noTerminal", &[]))
    }

    /// The terminals here, running and ended, oldest first.
    pub fn list(&self) -> Vec<TerminalInfo> {
        let mut list: Vec<TerminalInfo> = self
            .open
            .lock()
            .map(|open| {
                open.values()
                    .filter_map(|t| t.info.lock().ok().map(|i| i.clone()))
                    .collect()
            })
            .unwrap_or_default();
        list.sort_by_key(|i| i.started_at);
        list
    }

    /// Sends what the terminal holds now (one snapshot), then its new output, to `sink`, in place of any earlier
    /// one. With `screen_only` the snapshot is the screen without the lines above it: for a page that only looks
    /// and keeps none. Returns the attach's number, for `ack` and `detach`.
    pub fn attach(&self, id: &str, sink: Sink, screen_only: bool) -> Result<u64, String> {
        let number = self.attaches.fetch_add(1, Ordering::Relaxed) + 1;
        self.attach_as(id, number, sink, screen_only)
            .map(|()| number)
    }

    /// `attach` under a number the caller chose (the app's, when the terminals are in the session host).
    pub fn attach_as(
        &self,
        id: &str,
        number: u64,
        sink: Sink,
        screen_only: bool,
    ) -> Result<(), String> {
        let terminal = self.get(id)?;
        let mut output = terminal.output.lock().map_err(|_| say("noTerminal", &[]))?;
        output.sink = None;
        output.pending = 0;
        terminal.flow.notify_all();
        let snapshot = output.snapshot(!screen_only);
        let (rows, cols) = output.screen.screen().size();
        let sent = sink(TerminalEvent::Snapshot {
            data: encode(&snapshot),
            cols,
            rows,
        });
        if !sent || (output.ended && !sink(TerminalEvent::Exit { code: output.code })) {
            return Ok(());
        }
        output.pending = snapshot.len();
        output.sink = Some((number, sink));
        Ok(())
    }

    /// Stops sending to the page of attach `number`, if a later one has not taken its place.
    pub fn detach(&self, id: &str, number: u64) {
        if let Ok(terminal) = self.get(id) {
            if let Ok(mut output) = terminal.output.lock() {
                if output.sink.as_ref().is_some_and(|(n, _)| *n == number) {
                    output.sink = None;
                    output.pending = 0;
                    terminal.flow.notify_all();
                }
            }
        }
    }

    /// The page of attach `number` has drawn `bytes` more of what it was sent (flow control, see `HIGH_WATER`).
    pub fn ack(&self, id: &str, number: u64, bytes: usize) {
        if let Ok(terminal) = self.get(id) {
            if let Ok(mut output) = terminal.output.lock() {
                if output.sink.as_ref().is_some_and(|(n, _)| *n == number) {
                    output.pending = output.pending.saturating_sub(bytes);
                    terminal.flow.notify_all();
                }
            }
        }
    }

    /// What the person typed or pasted. A key the person presses while the client waits for them (an approval takes
    /// one key), or a prompt sent to Codex after its turn, puts the client back to work: Codex says nothing then,
    /// and Claude Code says nothing until the approved tool is done. What the terminal answers on its own (focus and
    /// mouse reports) and cursor keys do not count.
    ///
    /// A claimed task's terminal is only watched until the person takes over: it takes the terminal's own replies to
    /// the client (`terminal_reply`) and refuses the rest.
    pub fn write(&self, id: &str, data: &[u8]) -> Result<(), String> {
        let terminal = self.get(id)?;
        let (app, watching) = terminal
            .info
            .lock()
            .map(|i| (i.app.clone(), i.control == Some(Control::Watching)))
            .unwrap_or_default();
        if watching && !terminal_reply(data) {
            return Err(say("watchOnly", &[]));
        }
        let back_to_work = from_the_person(data)
            && match terminal.activity() {
                Some(Activity::Waiting) => matches!(app.as_str(), "claude" | "codex"),
                Some(Activity::Done) => app == "codex" && data.contains(&b'\r'),
                _ => false,
            };
        if back_to_work {
            terminal.set_activity(Activity::Working);
        }
        // A lone ESC stops the client's turn. Claude Code reports nothing for an interrupt (its hooks have no event
        // for one: `Stop` is the turn ending on its own), so a session stopped by hand would show as at work until
        // it spoke again. Take it as the turn over, and let the next prompt or tool call say otherwise.
        if data == b"\x1b" && matches!(app.as_str(), "claude" | "codex") && terminal.running() {
            terminal.set_activity(Activity::Done);
        }
        let input = terminal.input.lock().map_err(|_| say("noTerminal", &[]))?;
        input
            .as_ref()
            .and_then(|sender| sender.send(data.to_vec()).ok())
            .ok_or_else(|| say("terminalWrite", &[("error", &"ended")]))
    }

    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<(), String> {
        let terminal = self.get(id)?;
        let (cols, rows) = (cols.max(10), rows.max(2));
        // the screen first: the client draws again at the new size as soon as its terminal has it
        if let Ok(mut output) = terminal.output.lock() {
            output.screen.screen_mut().set_size(rows, cols);
            if let Some(recorder) = &mut output.recorder {
                recorder.resize(cols, rows);
            }
        }
        // an ended client's pty is gone: there is only the screen to resize
        let master = terminal.master.lock().map_err(|_| say("noTerminal", &[]))?;
        let Some(master) = master.as_ref() else {
            return Ok(());
        };
        master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| say("terminalWrite", &[("error", &e)]))
    }

    /// A running claimed task's terminal, to change who types in it or its budget.
    fn claimed(&self, id: &str) -> Result<Arc<Terminal>, String> {
        let terminal = self.get(id)?;
        let claimed = terminal
            .info
            .lock()
            .is_ok_and(|i| i.ended_at.is_none() && i.tier == Tier::Claimed);
        claimed
            .then_some(terminal)
            .ok_or_else(|| say("notClaimed", &[]))
    }

    /// The person takes over a claimed task's terminal (`Taken`: what they type reaches the client) or hands it
    /// back (`Watching`). Each is marked in the recording.
    pub fn control(&self, id: &str, control: Control) -> Result<TerminalInfo, String> {
        let terminal = self.claimed(id)?;
        let info = {
            let mut info = terminal.info.lock().map_err(|_| say("noTerminal", &[]))?;
            info.control = Some(control);
            info.clone()
        };
        terminal.mark(match control {
            Control::Taken => "taken over",
            Control::Watching => "handed back",
        });
        (terminal.on_change)(Change::Listed);
        Ok(info)
    }

    /// Sets a running terminal's time budget, in minutes from its start, or clears it. One that is already spent
    /// is refused, so that a slip does not end the client at once.
    pub fn budget(&self, id: &str, minutes: Option<u64>) -> Result<TerminalInfo, String> {
        let terminal = self.get(id)?;
        let info = {
            let mut info = terminal.info.lock().map_err(|_| say("noTerminal", &[]))?;
            if info.ended_at.is_some() {
                return Err(say("noTerminal", &[]));
            }
            let seconds = minutes.map(|m| m.saturating_mul(60));
            let ends = seconds.map(|s| deadline(info.started_at, s));
            if ends.is_some_and(|at| at <= now_ms()) {
                let spent = (now_ms() - info.started_at) / 60_000;
                return Err(say("budgetSpent", &[("minutes", &spent)]));
            }
            info.budget_seconds = seconds;
            info.deadline = ends;
            info.clone()
        };
        (terminal.on_change)(Change::Listed);
        Ok(info)
    }

    /// Hangs up a running terminal, which stays listed as ended so that it can be resumed; forgets an ended one, and
    /// deletes its recording.
    pub fn close(&self, id: &str) -> Result<(), String> {
        let mut open = self.open.lock().map_err(|_| say("noTerminal", &[]))?;
        let terminal = open
            .get(id)
            .cloned()
            .ok_or_else(|| say("noTerminal", &[]))?;
        if terminal.running() {
            terminal.hang_up(EndedBy::Person);
        } else {
            self.forget(&mut open, id);
        }
        Ok(())
    }

    /// When the app quits: hang up the person's own terminals (and with `claimed`, the claimed tasks too: where the
    /// sessions die with the app) and delete their files now, without waiting for the grace threads. They stay
    /// listed as ended while this process lives (the session host may outlive the app).
    pub fn close_all(&self, claimed: bool) {
        let all: Vec<Arc<Terminal>> = self
            .open
            .lock()
            .map(|open| {
                open.values()
                    .filter(|t| {
                        t.info
                            .lock()
                            .is_ok_and(|i| i.ended_at.is_none() && (claimed || i.tier == Tier::Own))
                    })
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        for terminal in &all {
            terminal.hang_up(EndedBy::Person);
            terminal.remove_files();
        }
        // give the clients a moment, then kill what is left
        let deadline = Instant::now() + Duration::from_millis(1500);
        while Instant::now() < deadline && all.iter().any(|t| !t.exited.load(Ordering::SeqCst)) {
            std::thread::sleep(Duration::from_millis(50));
        }
        for terminal in &all {
            terminal.kill_group();
        }
    }
}

/// What the tests of the terminals share: here, in `terminal_host` and, through the `testing` feature, in the app's
/// `commands::shoal_harness`.
#[cfg(any(test, feature = "testing"))]
pub mod testing {
    use super::*;

    pub type Events = Arc<Mutex<Vec<TerminalEvent>>>;

    /// Collects a terminal's events, as the page's channel would.
    pub fn collector() -> (Sink, Events) {
        let events = Events::default();
        let into = events.clone();
        (
            Box::new(move |e| {
                into.lock().unwrap().push(e);
                true
            }),
            events,
        )
    }

    pub fn decode(data: &str) -> Vec<u8> {
        base64::engine::general_purpose::STANDARD
            .decode(data)
            .unwrap()
    }

    /// The page's own terminal after these events: reset to the snapshot's size and drawn from it, then from the
    /// output.
    fn page(events: &[TerminalEvent]) -> vt100::Parser {
        let mut page = vt100::Parser::new(24, 80, 5000);
        for event in events {
            match event {
                TerminalEvent::Snapshot { data, cols, rows } => {
                    page = vt100::Parser::new(*rows, *cols, 5000);
                    page.process(&decode(data));
                }
                TerminalEvent::Output { data } => page.process(&decode(data)),
                TerminalEvent::Exit { .. } | TerminalEvent::Detached => {}
            }
        }
        page
    }

    /// What that terminal shows.
    pub fn text(events: &[TerminalEvent]) -> String {
        page(events).screen().contents()
    }

    pub fn wait_for(mut done: impl FnMut() -> bool) {
        for _ in 0..400 {
            if done() {
                return;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        panic!("timed out");
    }

    pub fn base() -> Vec<(String, String)> {
        [("PATH", "/usr/bin:/bin"), ("HOME", "/tmp")]
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    /// A shell script at `file`, to stand in for a client.
    #[cfg(unix)]
    pub fn executable(file: &Path, body: &str) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::write(file, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    /// That script as `client` in `dir`: its path, to start it.
    #[cfg(unix)]
    pub fn script(dir: &Path, body: &str) -> String {
        let file = dir.join("client");
        executable(&file, body);
        file.to_string_lossy().into_owned()
    }

    /// A stand-in for Claude Code about to ask for a permission, in `dir`: once the file `go` (the second value) is
    /// there it runs the hook its session was given, with `asked` on its input as Claude Code gives it, writes what
    /// the hook printed to `out` (the third), and stays. Launched as a claimed task: recorded, and typed in by nobody.
    #[cfg(unix)]
    pub fn asker(dir: &Path, asked: &str) -> (Launch, PathBuf, PathBuf) {
        let hooks = terminal_state::claude_hooks();
        let hook = hooks["PermissionRequest"][0]["hooks"][0]["command"]
            .as_str()
            .unwrap()
            .to_string();
        let (go, out) = (dir.join("go"), dir.join("answer"));
        let client = script(
            dir,
            r#"while [ ! -e "$SHOAL_GO" ]; do sleep 0.05; done
printf '%s' "$SHOAL_ASKED" | sh -c "$SHOAL_HOOK" > "$SHOAL_OUT.part"; mv "$SHOAL_OUT.part" "$SHOAL_OUT"; cat"#,
        );
        let var = |name: &str, value: &str| (name.to_string(), Some(value.to_string()));
        let launch = Launch {
            app: "claude".into(),
            program: client,
            env: vec![
                var("SHOAL_GO", &go.to_string_lossy()),
                var("SHOAL_OUT", &out.to_string_lossy()),
                var("SHOAL_ASKED", asked),
                var("SHOAL_HOOK", &hook),
            ],
            cwd: Some(dir.to_path_buf()),
            tier: Tier::Claimed,
            ..Launch::default()
        };
        (launch, go, out)
    }

    /// What Claude Code hands a permission hook when it is about to ask whether it may run `npm test`.
    pub const NPM_TEST: &str = r#"{"hook_event_name":"PermissionRequest","tool_name":"Bash","tool_input":{"command":"npm test","description":"Run the tests"}}"#;
}

#[cfg(test)]
mod tests {
    use super::testing::*;
    use super::*;

    fn vars(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    fn value<'a>(env: &'a [(String, String)], name: &str) -> Option<&'a str> {
        env.iter()
            .find(|(k, _)| same_name(k, name))
            .map(|(_, v)| v.as_str())
    }

    #[test]
    fn a_launch_keeps_the_shell_s_variables_and_its_own_win() {
        let env = child_env(
            vars(&[
                ("PATH", "/usr/bin"),
                ("HTTPS_PROXY", "http://127.0.0.1:7890"),
                ("ANTHROPIC_BASE_URL", "https://from-rc.example"),
                ("ANTHROPIC_API_KEY", "from-rc"),
            ]),
            &[],
            &[
                (
                    "ANTHROPIC_BASE_URL".to_string(),
                    Some("https://open.bigmodel.cn/api/anthropic".to_string()),
                ),
                ("ANTHROPIC_API_KEY".to_string(), None),
            ],
        );
        assert_eq!(value(&env, "PATH"), Some("/usr/bin"));
        assert_eq!(value(&env, "HTTPS_PROXY"), Some("http://127.0.0.1:7890"));
        assert_eq!(
            value(&env, "ANTHROPIC_BASE_URL"),
            Some("https://open.bigmodel.cn/api/anthropic")
        );
        assert_eq!(value(&env, "ANTHROPIC_API_KEY"), None);
        assert_eq!(value(&env, "TERM"), Some("xterm-256color"));
    }

    #[test]
    fn another_session_s_and_terminal_s_variables_are_cleared() {
        let env = child_env(
            vars(&[
                ("CLAUDECODE", "1"),
                ("CLAUDE_CODE_ENTRYPOINT", "cli"),
                ("CLAUDE_CODE_USE_BEDROCK", "1"),
                ("CODEX_THREAD_ID", "t"),
                ("TERM_PROGRAM", "iTerm.app"),
                ("VSCODE_GIT_IPC_HANDLE", "/tmp/x"),
                ("PWD", "/somewhere/else"),
                ("TERM", "dumb"),
                ("HOME", "/Users/x"),
            ]),
            // the workbench was started from a session that gave it CLAUDE_CODE_ENTRYPOINT, not the Bedrock switch
            &["CLAUDE_CODE_ENTRYPOINT".to_string()],
            &[],
        );
        for gone in [
            "CLAUDECODE",
            "CLAUDE_CODE_ENTRYPOINT",
            "CODEX_THREAD_ID",
            "TERM_PROGRAM",
            "VSCODE_GIT_IPC_HANDLE",
            "PWD",
        ] {
            assert_eq!(value(&env, gone), None, "{gone}");
        }
        assert_eq!(value(&env, "CLAUDE_CODE_USE_BEDROCK"), Some("1"));
        assert_eq!(value(&env, "TERM"), Some("xterm-256color"));
        assert_eq!(value(&env, "HOME"), Some("/Users/x"));
    }

    #[cfg(unix)]
    #[test]
    fn a_locale_is_given_only_when_there_is_none() {
        let env = child_env(vars(&[("PATH", "/usr/bin")]), &[], &[]);
        assert_eq!(value(&env, "LANG"), Some("en_US.UTF-8"));
        let env = child_env(vars(&[("LC_ALL", "zh_CN.UTF-8")]), &[], &[]);
        assert_eq!(value(&env, "LANG"), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_program_is_found_on_path_and_must_be_executable() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let not_exec = dir.path().join("a");
        std::fs::create_dir(&not_exec).unwrap();
        std::fs::write(not_exec.join("claude"), "#!/bin/sh\n").unwrap();
        let exec = dir.path().join("b");
        std::fs::create_dir(&exec).unwrap();
        let file = exec.join("claude");
        std::fs::write(&file, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
        let path = std::env::join_paths([not_exec.as_path(), exec.as_path()]).unwrap();

        assert_eq!(find_program("claude", Some(&path)), Some(file.clone()));
        assert_eq!(find_program("codex", Some(&path)), None);
        assert_eq!(find_program("claude", None), None);
        assert_eq!(
            find_program(&file.to_string_lossy(), None),
            Some(file.clone())
        );
        // relative entries on PATH are skipped, as they would depend on the folder the app was started in
        assert_eq!(find_program("claude", Some(OsStr::new("b"))), None);
    }

    #[test]
    fn a_stand_in_on_path_is_passed_over_for_the_client_after_it() {
        let dir = tempfile::tempdir().unwrap();
        let shim = dir
            .path()
            .join("Microsoft VS Code")
            .join("bin")
            .join("Copilot-Shim");
        let npm = dir.path().join("npm");
        let name = if cfg!(windows) {
            "copilot.exe"
        } else {
            "copilot"
        };
        let mut found = Vec::new();
        for folder in [&shim, &npm] {
            std::fs::create_dir_all(folder).unwrap();
            let file = folder.join(name);
            std::fs::write(&file, "#!/bin/sh\n").unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
            }
            found.push(file);
        }
        assert!(stand_in(&found[0]) && !stand_in(&found[1]));

        // compared without case: on Windows the extension is spelled as PATHEXT has it (`.EXE`)
        let lower = |file: Option<PathBuf>| file.map(|f| f.to_string_lossy().to_lowercase());
        let both = std::env::join_paths([shim.as_path(), npm.as_path()]).unwrap();
        assert_eq!(
            lower(find_program("copilot", Some(&both))),
            lower(Some(found[1].clone()))
        );
        // only the stand-in: the client is not there
        assert_eq!(find_program("copilot", Some(shim.as_os_str())), None);
        // named by its full path, a file is taken as it is
        assert_eq!(
            find_program(&found[0].to_string_lossy(), None),
            Some(found[0].clone())
        );
    }

    #[test]
    fn cmd_shims_refuse_arguments_cmd_would_read() {
        let shim = Path::new("C:/npm/codex.CMD");
        assert!(batch_safe(shim, &["-c".into(), "model=gpt-5".into()]));
        assert!(!batch_safe(shim, &["say \"hi\" & del".into()]));
        assert!(!batch_safe(shim, &["two\nlines".into()]));
        assert!(batch_safe(Path::new("/usr/bin/codex"), &["a & b".into()]));
    }

    /// On Windows, ending a terminal ends what its client started too (its job): here cmd and the `ping` it starts,
    /// which writes a line a second into a file until it is ended. Without the job, ping outlives cmd.
    #[cfg(windows)]
    #[test]
    fn on_windows_ending_a_terminal_ends_what_its_client_started() {
        let terminals = Sessions::default();
        let dir = tempfile::tempdir().unwrap();
        let cmd =
            std::env::var("ComSpec").unwrap_or_else(|_| r"C:\Windows\System32\cmd.exe".into());
        let env: Vec<(String, String)> = ["PATH", "SystemRoot", "ComSpec", "PATHEXT"]
            .iter()
            .filter_map(|k| Some((k.to_string(), std::env::var(k).ok()?)))
            .collect();
        let info = terminals
            .start(
                Launch {
                    app: "shell".into(),
                    title: "ping".into(),
                    program: cmd,
                    args: vec![
                        "/d".into(),
                        "/c".into(),
                        "ping -n 60 127.0.0.1 > ping.txt".into(),
                    ],
                    cwd: Some(dir.path().to_path_buf()),
                    plain: true,
                    ..Launch::default()
                },
                env,
                &[],
                (80, 24),
                Arc::new(|_| {}),
            )
            .unwrap();
        // what the terminal shows, for a failure to say
        let (sink, events) = testing::collector();
        terminals.attach(&info.id, sink, false).unwrap();
        let out = dir.path().join("ping.txt");
        let size = || std::fs::metadata(&out).map(|m| m.len()).unwrap_or(0);
        // ping says what it pings at once, then answers about once a second; a busy machine takes its time to start
        // cmd and ping in a pseudo console, so the waits here are long
        let waited = |what: &str, done: &dyn Fn() -> bool| {
            let deadline = std::time::Instant::now() + Duration::from_secs(120);
            while !done() {
                assert!(
                    std::time::Instant::now() < deadline,
                    "{what}: {:?}\n{}",
                    terminals.list(),
                    testing::text(&events.lock().unwrap())
                );
                std::thread::sleep(Duration::from_millis(100));
            }
        };
        waited("ping never started", &|| size() > 0);
        terminals.close(&info.id).unwrap();
        waited("the terminal never ended", &|| {
            terminals.list()[0].ended_at.is_some()
        });
        std::thread::sleep(Duration::from_secs(2));
        let after = size();
        std::thread::sleep(Duration::from_secs(3));
        assert_eq!(size(), after, "ping outlived its terminal");
        assert_eq!(terminals.list()[0].ended_by, Some(EndedBy::Person));
    }

    /// npm's launcher as `npm i -g @openai/codex` wrote it on Windows 11 (2026-12-01, npm 11, cmd-shim).
    #[cfg(windows)]
    const CMD_SHIM: &str = "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST \"%dp0%\\node.exe\" (\r\n  SET \"_prog=%dp0%\\node.exe\"\r\n) ELSE (\r\n  SET \"_prog=node\"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js\" %*\r\n";

    /// The pseudo console's opening question is found where it is asked, at the start of the output, and only there.
    #[cfg(windows)]
    #[test]
    fn the_pseudo_console_s_opening_question_is_found_in_the_opening_only() {
        assert_eq!(console_question(b"\x1b[?9001h\x1b[6n", 0), Some(8));
        assert_eq!(console_question(b"\x1b[6n", 200), Some(0));
        assert_eq!(console_question(b"\x1b[6n", CONSOLE_OPENING), None);
        assert_eq!(console_question(b"no question here", 0), None);
    }

    /// A launch as a Windows path names it, whose case Windows does not read: `find_program` gives a program the
    /// extension as PATHEXT writes it (`node.EXE`).
    #[cfg(windows)]
    fn lowered(launch: Option<(PathBuf, Vec<String>)>) -> Option<(String, Vec<String>)> {
        launch.map(|(program, words)| (program.to_string_lossy().to_lowercase(), words))
    }

    /// An empty file at `path`, with its folders.
    #[cfg(windows)]
    fn touch(path: &Path) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "").unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn npm_s_launchers_start_their_client_through_no_cmd() {
        let bin = tempfile::tempdir().unwrap();
        let script = bin.path().join(r"node_modules\@openai\codex\bin\codex.js");
        touch(&script);
        let shim = bin.path().join("codex.cmd");
        std::fs::write(&shim, CMD_SHIM).unwrap();
        // no node.exe beside the launcher: the one on the PATH, as cmd would find it
        let elsewhere = tempfile::tempdir().unwrap();
        let node = elsewhere.path().join("node.exe");
        touch(&node);
        let path = elsewhere.path().as_os_str().to_owned();
        let words = vec![script.to_string_lossy().into_owned()];
        assert_eq!(
            lowered(npm_launcher(&shim, Some(&path))),
            lowered(Some((node.clone(), words.clone())))
        );
        // the node.exe beside it when there is one (Node.js's own folder, where npm puts global launchers)
        let beside = bin.path().join("node.exe");
        touch(&beside);
        assert_eq!(npm_launcher(&shim, Some(&path)), Some((beside, words)));
        // a package that is gone is not started through Node.js
        std::fs::remove_file(&script).unwrap();
        assert_eq!(npm_launcher(&shim, Some(&path)), None);
    }

    #[cfg(windows)]
    #[test]
    fn node_s_own_launchers_and_native_programs_are_read_too() {
        let bin = tempfile::tempdir().unwrap();
        // Node.js's own (corepack.cmd), with Node.js beside it, then without
        let script = bin.path().join(r"node_modules\corepack\dist\corepack.js");
        touch(&script);
        let corepack = bin.path().join("corepack.cmd");
        std::fs::write(&corepack, "@SETLOCAL\r\n@IF EXIST \"%~dp0\\node.exe\" (\r\n  \"%~dp0\\node.exe\"  \"%~dp0\\node_modules\\corepack\\dist\\corepack.js\" %*\r\n) ELSE (\r\n  @SET PATHEXT=%PATHEXT:;.JS;=;%\r\n  node  \"%~dp0\\node_modules\\corepack\\dist\\corepack.js\" %*\r\n)\r\n").unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let node = elsewhere.path().join("node.exe");
        touch(&node);
        let path = elsewhere.path().as_os_str().to_owned();
        let words = vec![script.to_string_lossy().into_owned()];
        assert_eq!(
            lowered(npm_launcher(&corepack, Some(&path))),
            lowered(Some((node, words.clone())))
        );
        let beside = bin.path().join("node.exe");
        touch(&beside);
        assert_eq!(npm_launcher(&corepack, Some(&path)), Some((beside, words)));
        // a package whose program is not a script: its own .exe
        let exe = bin.path().join(r"node_modules\@acme\tool\bin\tool.exe");
        touch(&exe);
        let native = bin.path().join("tool.cmd");
        std::fs::write(&native, "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\"%dp0%\\node_modules\\@acme\\tool\\bin\\tool.exe\"   %*\r\n").unwrap();
        assert_eq!(npm_launcher(&native, Some(&path)), Some((exe, Vec::new())));
        // a batch file that sets more for its program than npm's do (pnpm's NODE_PATH), or names other variables,
        // is started as it is
        let pnpm = bin.path().join("pnpmed.cmd");
        std::fs::write(&pnpm, "@SETLOCAL\r\n@SET \"NODE_PATH=%~dp0\\x\"\r\n@IF EXIST \"%~dp0\\node.exe\" (\r\n  \"%~dp0\\node.exe\"  \"%~dp0\\node_modules\\corepack\\dist\\corepack.js\" %*\r\n)\r\n").unwrap();
        assert_eq!(npm_launcher(&pnpm, Some(&path)), None);
        let other = bin.path().join("other.cmd");
        std::fs::write(&other, "@\"%TOOLS%\\tool.exe\" %*\r\n").unwrap();
        assert_eq!(npm_launcher(&other, Some(&path)), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_terminal_runs_a_program_with_its_variables_and_ends() {
        let terminals = Sessions::default();
        let changed = Arc::new(AtomicU64::new(0));
        let count = changed.clone();
        let dir = tempfile::tempdir().unwrap();
        let settings = dir.path().join("settings.json");
        std::fs::write(&settings, "{}").unwrap();
        let info = terminals
            .start(
                Launch {
                    app: "shell".into(),
                    title: "GLM".into(),
                    program: "sh".into(),
                    args: vec!["-c".into(), "printf '%s|%s' \"$SHOAL_X\" \"$TERM\"".into()],
                    env: vec![("SHOAL_X".into(), Some("from the launch".into()))],
                    cwd: Some(dir.path().to_path_buf()),
                    cleanup: vec![settings.clone()],
                    ..Launch::default()
                },
                base(),
                &[],
                (80, 24),
                Arc::new(move |_| {
                    count.fetch_add(1, Ordering::SeqCst);
                }),
            )
            .unwrap();
        assert_eq!(info.app, "shell");
        wait_for(|| changed.load(Ordering::SeqCst) == 1);

        // attached after it ended: what it printed, then that it ended
        let (sink, events) = collector();
        terminals.attach(&info.id, sink, false).unwrap();
        let events = events.lock().unwrap().clone();
        assert!(matches!(events[0], TerminalEvent::Snapshot { .. }));
        assert_eq!(text(&events), "from the launch|xterm-256color");
        assert_eq!(events.last(), Some(&TerminalEvent::Exit { code: Some(0) }));
        assert!(
            !settings.exists(),
            "the launch's file is deleted at the end"
        );
        let listed = terminals.list();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].exit_code, Some(0));
        assert_eq!(listed[0].ended_by, Some(EndedBy::Exit));
        assert!(listed[0].ended_at.is_some());
        // its pty went with the client, so an ended terminal holds none; its screen can still be resized
        let ended = terminals.get(&info.id).unwrap();
        assert!(ended.master.lock().unwrap().is_none());
        terminals.resize(&info.id, 100, 30).unwrap();

        terminals.close(&info.id).unwrap();
        assert!(terminals.list().is_empty());
        assert!(terminals.close(&info.id).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn what_is_typed_reaches_the_program_and_closing_hangs_it_up() {
        let terminals = Sessions::default();
        let info = terminals
            .start(
                Launch {
                    app: "shell".into(),
                    title: "Codex".into(),
                    program: "cat".into(),
                    ..Launch::default()
                },
                base(),
                &[],
                (80, 24),
                Arc::new(|_| {}),
            )
            .unwrap();
        let (sink, events) = collector();
        let first = terminals.attach(&info.id, sink, false).unwrap();
        terminals.write(&info.id, b"hello\r").unwrap();
        wait_for(|| text(&events.lock().unwrap()).contains("hello"));
        terminals.resize(&info.id, 120, 40).unwrap();

        // a later page takes over; the first one's detach then changes nothing
        let (later, later_events) = collector();
        terminals.attach(&info.id, later, false).unwrap();
        terminals.detach(&info.id, first);
        terminals.write(&info.id, b"again\r").unwrap();
        wait_for(|| text(&later_events.lock().unwrap()).contains("again"));

        // hung up, it stays listed as ended, with no exit code to call a failure; closing it then forgets it
        terminals.close(&info.id).unwrap();
        wait_for(|| terminals.list()[0].ended_at.is_some());
        assert_eq!(terminals.list()[0].exit_code, None);
        assert_eq!(terminals.list()[0].ended_by, Some(EndedBy::Person));
        assert!(terminals.write(&info.id, b"x").is_err());
        terminals.close(&info.id).unwrap();
        assert!(terminals.list().is_empty());
    }

    /// The hooks' server for these sessions, as the session host starts it; returns its port.
    #[cfg(unix)]
    async fn serve_hooks(sessions: &Arc<Sessions>) -> u16 {
        let (reports, asks) = (sessions.clone(), sessions.clone());
        let port = terminal_state::serve(
            Arc::new(move |id, token, activity| reports.report(id, token, activity)),
            Arc::new(move |id, token, asked| asks.ask(id, token, asked)),
        )
        .await
        .unwrap();
        sessions.set_hook_port(port);
        port
    }

    /// Collects what a terminal says changed.
    #[cfg(unix)]
    fn changes() -> (OnChange, Arc<Mutex<Vec<Change>>>) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let into = seen.clone();
        (Arc::new(move |c| into.lock().unwrap().push(c)), seen)
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_hook_reports_through_the_server_with_its_terminal_s_token() {
        let terminals = Arc::new(Sessions::default());
        serve_hooks(&terminals).await;
        let dir = tempfile::tempdir().unwrap();
        // what a Claude Code hook does, from the variables the terminal gave it
        let client = script(
            dir.path(),
            r#"curl -s --noproxy 127.0.0.1 -X POST -H @"$SHOAL_HOOK_HEADER" "http://127.0.0.1:$SHOAL_HOOK_PORT/state/$SHOAL_TERMINAL_ID/waiting"; sleep 5"#,
        );
        let (on_change, seen) = changes();
        let info = terminals
            .start(
                Launch {
                    app: "claude".into(),
                    title: "GLM".into(),
                    program: client,
                    ..Launch::default()
                },
                base(),
                &[],
                (80, 24),
                on_change,
            )
            .unwrap();
        wait_for(|| terminals.list()[0].activity == Some(Activity::Waiting));
        let waited = seen
            .lock()
            .unwrap()
            .iter()
            .any(|c| matches!(c, Change::Waiting(i) if i.id == info.id));
        assert!(waited, "the app is told a client waits, to tell the person");
        // and since when: how long it has waited shows on the panel
        let since = terminals.list()[0]
            .activity_at
            .expect("when it began to wait");
        assert!(since >= info.started_at && since <= now_ms());
        // another terminal's token does not move this one
        assert!(!terminals.report(&info.id, "guess", Activity::Done));
        assert_eq!(terminals.list()[0].activity, Some(Activity::Waiting));
        assert_eq!(terminals.list()[0].activity_at, Some(since));
        terminals.close(&info.id).unwrap();
    }

    /// `testing::asker` started in these sessions, with what they said of it.
    #[cfg(unix)]
    struct Asker {
        info: TerminalInfo,
        go: PathBuf,
        out: PathBuf,
        seen: Arc<Mutex<Vec<Change>>>,
        _dir: tempfile::TempDir,
    }

    #[cfg(unix)]
    impl Asker {
        fn start(sessions: &Sessions, asked: &str) -> Self {
            let dir = tempfile::tempdir().unwrap();
            let (launch, go, out) = asker(dir.path(), asked);
            let (on_change, seen) = changes();
            let info = sessions
                .start(launch, base(), &[], (80, 24), on_change)
                .unwrap();
            Self {
                info,
                go,
                out,
                seen,
                _dir: dir,
            }
        }

        /// Claude Code is about to ask.
        fn ask(&self) {
            std::fs::write(&self.go, "").unwrap();
        }

        /// What the hook printed, once it has returned.
        fn printed(&self) -> String {
            wait_for(|| self.out.exists());
            std::fs::read_to_string(&self.out).unwrap()
        }

        /// Whether the app was ever told of a question to answer.
        fn was_held(&self) -> bool {
            self.seen
                .lock()
                .unwrap()
                .iter()
                .any(|c| matches!(c, Change::Waiting(i) if i.asking.is_some()))
        }
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_question_is_held_away_from_its_terminal_and_the_person_s_answer_reaches_the_hook() {
        let dir = tempfile::tempdir().unwrap();
        let recordings = dir.path().join("recordings");
        let sessions = Arc::new(Sessions::new(Some(recordings.clone())));
        serve_hooks(&sessions).await;
        // an app is there to answer, and the person looks at no terminal
        sessions.front(true, None);
        let of = |id: &str| sessions.list().into_iter().find(|i| i.id == id).unwrap();
        let said = |text: String| serde_json::from_str::<serde_json::Value>(&text).unwrap();

        let allowed = Asker::start(&sessions, NPM_TEST);
        let id = allowed.info.id.clone();
        allowed.ask();
        wait_for(|| of(&id).asking.is_some());
        let held = of(&id);
        let asking = held.asking.clone().unwrap();
        assert_eq!(
            (asking.tool.as_str(), asking.what.as_str()),
            ("Bash", "npm test")
        );
        assert_eq!(held.activity, Some(Activity::Waiting));
        assert!(allowed.was_held(), "the app is told what is asked");
        assert!(!allowed.out.exists(), "the hook waits for the answer");
        // a click on a question that is gone answers nothing, and leaves the one that is there
        assert_eq!(
            sessions.answer(&id, "another", true).unwrap_err(),
            "shoal.errors.noQuestion"
        );
        // a claimed task takes no typing, and its question is answered all the same
        assert_eq!(held.control, Some(Control::Watching));
        sessions.answer(&id, &asking.id, true).unwrap();
        let after = of(&id);
        assert_eq!(
            (after.asking, after.activity),
            (None, Some(Activity::Working))
        );
        assert_eq!(said(allowed.printed()), terminal_state::decision(true));
        assert_eq!(
            sessions.answer(&id, &asking.id, true).unwrap_err(),
            "shoal.errors.noQuestion",
            "answered once"
        );

        let denied = Asker::start(&sessions, NPM_TEST);
        denied.ask();
        wait_for(|| of(&denied.info.id).asking.is_some());
        let asking = of(&denied.info.id).asking.unwrap();
        sessions.answer(&denied.info.id, &asking.id, false).unwrap();
        assert_eq!(said(denied.printed()), terminal_state::decision(false));

        // each answer is in its task's recording
        for (id, mark) in [(&id, "allowed Bash"), (&denied.info.id, "denied Bash")] {
            sessions.close(id).unwrap();
            wait_for(|| of(id).ended_at.is_some());
            let cast = std::fs::read_to_string(terminal_record::path(&recordings, id)).unwrap();
            assert!(cast.contains(&format!(r#""m","{mark}""#)), "{cast}");
        }
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_held_question_is_let_go_when_its_terminal_comes_in_front_or_its_time_runs_out() {
        let sessions = Arc::new(Sessions::default());
        serve_hooks(&sessions).await;
        sessions.front(true, None);
        let of = |id: &str| sessions.list().into_iter().find(|i| i.id == id).unwrap();
        // held now; the hook then returns with nothing, and the client still waits: asked in the terminal
        let held = |asker: &Asker| {
            asker.ask();
            wait_for(|| of(&asker.info.id).asking.is_some());
        };
        let let_go = |asker: &Asker| {
            assert_eq!(of(&asker.info.id).asking, None);
            assert_eq!(asker.printed(), "");
            assert!(sessions.answer(&asker.info.id, "late", true).is_err());
        };

        // the person opens its session
        let opened = Asker::start(&sessions, NPM_TEST);
        held(&opened);
        sessions.front(true, Some(&opened.info.id));
        let_go(&opened);
        assert_eq!(of(&opened.info.id).activity, Some(Activity::Waiting));

        // nobody answers: after HOLD it is the terminal's too
        sessions.front(true, None);
        let unanswered = Asker::start(&sessions, NPM_TEST);
        held(&unanswered);
        let asked = Instant::now();
        assert_eq!(unanswered.printed(), "");
        assert!(asked.elapsed() >= terminal_state::HOLD - Duration::from_millis(200));
        wait_for(|| of(&unanswered.info.id).asking.is_none());
        let_go(&unanswered);
        assert_eq!(of(&unanswered.info.id).activity, Some(Activity::Waiting));

        // the client goes on (the person answered in the terminal, or on the site): the question goes with the wait
        let went_on = Asker::start(&sessions, NPM_TEST);
        held(&went_on);
        let token = sessions.get(&went_on.info.id).unwrap().token.clone();
        assert!(sessions.report(&went_on.info.id, &token, Activity::Working));
        let_go(&went_on);

        // the app says it answers no more (it quit, or the switch is off): every held question goes
        let left = Asker::start(&sessions, NPM_TEST);
        held(&left);
        sessions.front(false, None);
        let_go(&left);

        // the client ends
        sessions.front(true, None);
        let ended = Asker::start(&sessions, NPM_TEST);
        held(&ended);
        sessions.close(&ended.info.id).unwrap();
        wait_for(|| of(&ended.info.id).ended_at.is_some());
        assert_eq!(of(&ended.info.id).asking, None);
        for asker in [&opened, &unanswered, &went_on, &left] {
            sessions.close(&asker.info.id).unwrap();
        }
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn the_terminal_in_front_and_what_only_the_person_can_answer_are_never_held() {
        let sessions = Arc::new(Sessions::default());
        serve_hooks(&sessions).await;
        let of = |id: &str| sessions.list().into_iter().find(|i| i.id == id).unwrap();
        // the hook returns with nothing and the client waits: asked in the terminal, as without the app
        let not_held = |asker: &Asker| {
            asker.ask();
            assert_eq!(asker.printed(), "");
            wait_for(|| of(&asker.info.id).activity == Some(Activity::Waiting));
            assert!(!asker.was_held());
            sessions.close(&asker.info.id).unwrap();
        };

        // no app has said it answers (one from before questions were held, or none at all)
        not_held(&Asker::start(&sessions, NPM_TEST));

        // the person is at this terminal
        let in_front = Asker::start(&sessions, NPM_TEST);
        sessions.front(true, Some(&in_front.info.id));
        not_held(&in_front);

        // a question with options of its own
        sessions.front(true, None);
        not_held(&Asker::start(
            &sessions,
            r#"{"tool_name":"AskUserQuestion","tool_input":{"questions":[{"question":"Which one?"}]}}"#,
        ));

        // while one question is held, the next from the same terminal is the terminal's
        let twice = Asker::start(&sessions, NPM_TEST);
        twice.ask();
        wait_for(|| of(&twice.info.id).asking.is_some());
        let first = of(&twice.info.id).asking;
        let token = sessions.get(&twice.info.id).unwrap().token.clone();
        let asked: serde_json::Value = serde_json::from_str(NPM_TEST).unwrap();
        assert!(matches!(
            sessions.ask(&twice.info.id, &token, &asked),
            Asked::Left
        ));
        assert_eq!(of(&twice.info.id).asking, first);

        // and never from another terminal's token
        let guessed = Asker::start(&sessions, NPM_TEST);
        assert!(matches!(
            sessions.ask(&guessed.info.id, "guess", &asked),
            Asked::Refused
        ));
        assert_eq!(of(&guessed.info.id).activity, None);
        sessions.close(&twice.info.id).unwrap();
        sessions.close(&guessed.info.id).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_claimed_claude_task_is_started_with_its_deny_rules_and_the_person_s_own_session_without() {
        let dir = tempfile::tempdir().unwrap();
        let sessions = Sessions::default();
        let client = script(
            dir.path(),
            r#"printf '%s\n' "$@" > "$SHOAL_ARGS.part"; mv "$SHOAL_ARGS.part" "$SHOAL_ARGS""#,
        );
        let settings = |name: &str, tier: Tier, sandbox: bool| -> serde_json::Value {
            let out = dir.path().join(name);
            sessions
                .start(
                    Launch {
                        app: "claude".into(),
                        program: client.clone(),
                        env: vec![(
                            "SHOAL_ARGS".into(),
                            Some(out.to_string_lossy().into_owned()),
                        )],
                        tier,
                        sandbox,
                        sandbox_hosts: vec!["shoal.club".into()],
                        ..Launch::default()
                    },
                    base(),
                    &[],
                    (80, 24),
                    Arc::new(|_| {}),
                )
                .unwrap();
            wait_for(|| out.exists());
            let args = std::fs::read_to_string(&out).unwrap();
            let mut args = args.lines().skip_while(|a| *a != "--settings");
            serde_json::from_str(args.nth(1).unwrap()).unwrap()
        };
        let hosts = ["shoal.club".to_string()];
        assert_eq!(
            settings("claimed", Tier::Claimed, false)["permissions"]["deny"],
            serde_json::json!(terminal_state::claude_guard(&hosts, false))
        );
        let sandboxed = settings("sandboxed", Tier::Claimed, true);
        assert_eq!(
            sandboxed["permissions"]["deny"],
            serde_json::json!(terminal_state::claude_guard(&hosts, true))
        );
        assert!(sandboxed["sandbox"]["enabled"] == true);
        assert!(settings("own", Tier::Own, false)
            .get("permissions")
            .is_none());
    }

    #[cfg(unix)]
    #[test]
    fn codex_s_notification_in_its_output_says_it_waits_and_a_key_puts_it_back_to_work() {
        let terminals = Sessions::default();
        let dir = tempfile::tempdir().unwrap();
        let client = script(
            dir.path(),
            r#"printf 'working\033]9;Approval requested: cargo test\007'; cat"#,
        );
        let (on_change, _) = changes();
        let info = terminals
            .start(
                Launch {
                    app: "codex".into(),
                    title: "Codex".into(),
                    program: client,
                    ..Launch::default()
                },
                base(),
                &[],
                (80, 24),
                on_change,
            )
            .unwrap();
        wait_for(|| terminals.list()[0].activity == Some(Activity::Waiting));
        // the terminal reporting focus, or a cursor key, is not the person answering
        terminals.write(&info.id, b"\x1b[I").unwrap();
        terminals.write(&info.id, b"\x1b[B").unwrap();
        assert_eq!(terminals.list()[0].activity, Some(Activity::Waiting));
        terminals.write(&info.id, b"y").unwrap();
        assert_eq!(terminals.list()[0].activity, Some(Activity::Working));
        terminals.close(&info.id).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_client_that_ignores_the_hang_up_is_ended_after_the_grace() {
        let terminals = Sessions::default();
        let dir = tempfile::tempdir().unwrap();
        let client = script(dir.path(), "trap '' HUP; echo ready; sleep 60");
        let (on_change, _) = changes();
        let info = terminals
            .start(
                Launch {
                    app: "shell".into(),
                    program: client,
                    ..Launch::default()
                },
                base(),
                &[],
                (80, 24),
                on_change,
            )
            .unwrap();
        let (sink, events) = collector();
        terminals.attach(&info.id, sink, false).unwrap();
        wait_for(|| text(&events.lock().unwrap()).contains("ready"));
        let asked = std::time::Instant::now();
        terminals.close(&info.id).unwrap();
        wait_for(|| terminals.list()[0].ended_at.is_some());
        assert!(asked.elapsed() >= HANG_UP_GRACE - Duration::from_millis(500));
        assert_eq!(terminals.list()[0].exit_code, None, "ended by the person");
    }

    #[test]
    fn a_page_that_comes_back_is_sent_the_screen_and_none_of_the_client_s_old_questions() {
        let mut out = Output::new(40, 6);
        // what a client asks its terminal at start: device attributes, the background colour, the cursor's position
        out.push(b"\x1b[c\x1b]11;?\x07\x1b[6n\x1b[?u");
        // what it sets: focus reports and bracketed paste (split across reads), a bar cursor, a title
        out.push(b"\x1b[?1004;2004h\x1b[5 q\x1b]0;\xe2\x9c\xb3 Fix the tests\x07\x1b[?10");
        out.push(b"07h\x1b[?1007l");
        for line in 0..30 {
            out.push(format!("line {line}\r\n").as_bytes());
        }
        // a line longer than the screen is wide, in colour, then where the person types
        out.push(b"\x1b[31mred ");
        out.push("长".repeat(30).as_bytes());
        out.push(b"\x1b[m\r\n> ");

        let snapshot = out.snapshot(true);
        let said = String::from_utf8_lossy(&snapshot).into_owned();
        for question in ["\x1b[c", "\x1b]11;?", "\x1b[6n", "\x1b[?u"] {
            assert!(!said.contains(question), "{question:?} is asked again");
        }
        for set in ["\x1b[?1004h", "\x1b[?2004h", "\x1b[?1007l", "\x1b[5 q"] {
            assert!(said.contains(set), "{set:?} is not set again");
        }
        assert!(said.contains("\x1b]2;\u{2733} Fix the tests\x07"));

        // drawn on a terminal of its own, it shows the same screen, cursor and lines above
        let mut page = vt100::Parser::new(6, 40, 5000);
        page.process(&snapshot);
        let theirs = out.screen.screen_mut();
        assert_eq!(
            page.screen().contents_formatted(),
            theirs.contents_formatted()
        );
        assert_eq!(page.screen().cursor_position(), theirs.cursor_position());
        for above in [3, 12, 27] {
            page.screen_mut().set_scrollback(above);
            theirs.set_scrollback(above);
            assert_eq!(page.screen().contents(), theirs.contents(), "{above} up");
        }
        page.screen_mut().set_scrollback(usize::MAX);
        theirs.set_scrollback(usize::MAX);
        assert_eq!(page.screen().scrollback(), theirs.scrollback());
        assert!(page.screen().contents().starts_with("line 0\n"));
    }

    #[test]
    fn a_client_on_the_alternate_screen_is_drawn_there() {
        let mut out = Output::new(40, 6);
        out.push(b"before\r\n\x1b[?1049h\x1b[2;3Hfull screen");
        let snapshot = out.snapshot(true);
        assert!(snapshot.starts_with(b"\x1b[?1049h"));
        let mut page = vt100::Parser::new(6, 40, 0);
        page.process(&snapshot);
        assert!(page.screen().alternate_screen());
        assert_eq!(page.screen().contents(), out.screen.screen().contents());
        // the client leaves it: the page is back on its main screen
        page.process(b"\x1b[?1049l");
        assert!(!page.screen().contents().contains("full screen"));
    }

    #[test]
    fn a_title_names_a_terminal_only_when_it_says_more_than_the_program_or_the_folder() {
        let programs = ["claude".to_string(), "Claude Code".to_string()];
        let name = |title: &str| client_name(title, &programs, Some("/Users/me/work/paper"));
        assert_eq!(
            name("\u{2733} Fix the tests").as_deref(),
            Some("Fix the tests")
        );
        assert_eq!(name("\u{2802}  整理数据 ").as_deref(), Some("整理数据"));
        assert_eq!(name("\u{2733} Claude Code"), None);
        assert_eq!(name("claude"), None);
        assert_eq!(name("paper"), None);
        assert_eq!(name("/Users/me/work/paper"), None);
        assert_eq!(name(" \u{2733} "), None);
        assert_eq!(name(""), None);
    }

    #[test]
    fn a_client_that_was_ended_or_hung_up_did_not_fail() {
        assert_eq!(ending(0, None, None), (Some(0), EndedBy::Exit));
        assert_eq!(ending(1, None, None), (Some(1), EndedBy::Exit));
        // a signal from outside, or a shell's code for one
        assert_eq!(ending(1, Some("Hangup: 1"), None), (None, EndedBy::Signal));
        assert_eq!(ending(1, Some("Terminated"), None), (None, EndedBy::Signal));
        for code in [129, 130, 143] {
            assert_eq!(ending(code, None, None), (None, EndedBy::Signal));
        }
        // a crash is still one
        assert_eq!(
            ending(1, Some("Segmentation fault: 11"), None),
            (Some(1), EndedBy::Signal)
        );
        // ended by the person, whatever the client then exits with
        assert_eq!(
            ending(1, Some("Killed: 9"), Some(EndedBy::Person)),
            (None, EndedBy::Person)
        );
        assert_eq!(
            ending(129, None, Some(EndedBy::Budget)),
            (None, EndedBy::Budget)
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_client_hung_up_from_outside_is_ended_and_its_title_names_it() {
        let terminals = Sessions::default();
        let dir = tempfile::tempdir().unwrap();
        let client = script(
            dir.path(),
            r#"printf '\033]0;\342\234\263 Fix the tests\007'; read line; kill -HUP $$"#,
        );
        let (on_change, _) = changes();
        let info = terminals
            .start(
                Launch {
                    app: "claude".into(),
                    program: client,
                    plain: true,
                    ..Launch::default()
                },
                base(),
                &[],
                (80, 24),
                on_change,
            )
            .unwrap();
        wait_for(|| terminals.list()[0].name.is_some());
        assert_eq!(terminals.list()[0].name.as_deref(), Some("Fix the tests"));
        terminals.write(&info.id, b"go\r").unwrap();
        wait_for(|| terminals.list()[0].ended_at.is_some());
        let ended = &terminals.list()[0];
        assert_eq!(
            (ended.exit_code, ended.ended_by),
            (None, Some(EndedBy::Signal))
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_name_given_at_the_start_stays_whatever_title_the_client_sets() {
        let terminals = Sessions::default();
        let dir = tempfile::tempdir().unwrap();
        let client = script(
            dir.path(),
            r#"printf '\033]0;\342\234\263 Fix the tests\007'; printf 'set\n'; read line"#,
        );
        let (on_change, _) = changes();
        terminals
            .start(
                Launch {
                    app: "claude".into(),
                    program: client,
                    plain: true,
                    name: Some("#3 Fix slugify".into()),
                    ..Launch::default()
                },
                base(),
                &[],
                (80, 24),
                on_change,
            )
            .unwrap();
        assert_eq!(terminals.list()[0].name.as_deref(), Some("#3 Fix slugify"));
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(terminals.list()[0].name.as_deref(), Some("#3 Fix slugify"));
    }

    /// Starts a client that waits for a line, prints 20 000 lines of 40 characters (some 840 kB, far past the high
    /// mark), then `END`, and exits.
    #[cfg(unix)]
    fn talker(terminals: &Sessions, dir: &Path) -> TerminalInfo {
        let client = script(
            dir,
            "read line; i=0; while [ $i -lt 20000 ]; do echo 0123456789012345678901234567890123456789; i=$((i+1)); done; echo END",
        );
        terminals
            .start(
                Launch {
                    app: "shell".into(),
                    program: client,
                    ..Launch::default()
                },
                base(),
                &[],
                (80, 24),
                Arc::new(|_| {}),
            )
            .unwrap()
    }

    /// How many bytes a page was sent to draw: the snapshot's and the output's.
    #[cfg(unix)]
    fn sent_bytes(events: &[TerminalEvent]) -> usize {
        events
            .iter()
            .map(|e| match e {
                TerminalEvent::Snapshot { data, .. } | TerminalEvent::Output { data } => {
                    decode(data).len()
                }
                _ => 0,
            })
            .sum()
    }

    #[cfg(unix)]
    #[test]
    fn a_page_that_acknowledges_nothing_is_sent_no_more_than_the_high_mark_then_detached() {
        let terminals = Sessions::default();
        let dir = tempfile::tempdir().unwrap();
        let info = talker(&terminals, dir.path());
        let (sink, events) = collector();
        let attach = terminals.attach(&info.id, sink, false).unwrap();
        // another attach's acknowledgement does not count for this one
        terminals.ack(&info.id, attach + 1, usize::MAX);
        terminals.write(&info.id, b"\r").unwrap();
        wait_for(|| events.lock().unwrap().last() == Some(&TerminalEvent::Detached));
        let sent = sent_bytes(&events.lock().unwrap());
        assert!(sent > HIGH_WATER, "{sent}");
        assert!(sent <= HIGH_WATER + 2 * 16 * 1024, "{sent}");
        // detached, the client is read to its end all the same; a page that comes back sees where it got to
        wait_for(|| terminals.list()[0].ended_at.is_some());
        assert_eq!(terminals.list()[0].exit_code, Some(0));
        let (sink, events) = collector();
        terminals.attach(&info.id, sink, false).unwrap();
        assert!(text(&events.lock().unwrap()).trim_end().ends_with("END"));
    }

    #[cfg(unix)]
    #[test]
    fn a_page_that_acknowledges_what_it_drew_gets_all_of_the_output() {
        let terminals = Arc::new(Sessions::default());
        let dir = tempfile::tempdir().unwrap();
        let info = talker(&terminals, dir.path());
        // the page: draws each event on a thread of its own, then acknowledges its bytes
        let (sink, events) = collector();
        let (drawn, to_draw) = mpsc::channel::<usize>();
        let attach = Arc::new(AtomicU64::new(0));
        let (acks, id, number) = (terminals.clone(), info.id.clone(), attach.clone());
        std::thread::spawn(move || {
            while let Ok(bytes) = to_draw.recv() {
                acks.ack(&id, number.load(Ordering::SeqCst), bytes);
            }
        });
        let number = terminals
            .attach(
                &info.id,
                Box::new(move |event| {
                    let bytes = match &event {
                        TerminalEvent::Snapshot { data, .. } | TerminalEvent::Output { data } => {
                            decode(data).len()
                        }
                        _ => 0,
                    };
                    sink(event) && drawn.send(bytes).is_ok()
                }),
                false,
            )
            .unwrap();
        attach.store(number, Ordering::SeqCst);
        terminals.write(&info.id, b"\r").unwrap();
        wait_for(|| terminals.list()[0].ended_at.is_some());
        let events = events.lock().unwrap();
        assert!(!events.contains(&TerminalEvent::Detached));
        assert!(sent_bytes(&events) >= 20_000 * 42);
        assert!(text(&events).trim_end().ends_with("END"));
    }

    #[cfg(unix)]
    #[test]
    fn a_recorded_terminal_keeps_what_was_printed_never_what_was_typed() {
        let dir = tempfile::tempdir().unwrap();
        let recordings = dir.path().join("recordings");
        let sessions = Sessions::new(Some(recordings.clone()));
        // asks without echo, as for a password
        let client = script(
            dir.path(),
            "stty -echo; printf 'password: '; read secret; echo thanks; exit 3",
        );
        let launch = |record: bool| Launch {
            app: "shell".into(),
            program: client.clone(),
            record,
            ..Launch::default()
        };
        let start =
            |record: bool| sessions.start(launch(record), base(), &[], (80, 24), Arc::new(|_| {}));
        let info = start(true).unwrap();
        assert!(info.recording);
        let (sink, events) = collector();
        sessions.attach(&info.id, sink, false).unwrap();
        wait_for(|| text(&events.lock().unwrap()).contains("password:"));
        sessions.write(&info.id, b"hunter2\r").unwrap();
        wait_for(|| sessions.list()[0].ended_at.is_some());
        let file = terminal_record::path(&recordings, &info.id);
        let cast = std::fs::read_to_string(&file).unwrap();
        assert!(cast.contains("password: ") && cast.contains("thanks"));
        assert!(!cast.contains("hunter2"), "what was typed is in no event");
        assert!(cast.trim_end().ends_with(r#""x","3"]"#), "{cast}");

        // not recorded unless the launch says so
        let plain = start(false).unwrap();
        assert!(!plain.recording);
        assert!(!terminal_record::path(&recordings, &plain.id).exists());
        sessions.close(&plain.id).unwrap();

        // forgetting the terminal deletes its recording
        sessions.close(&info.id).unwrap();
        assert!(!file.exists());
    }

    #[test]
    fn a_watched_terminal_tells_its_own_replies_from_what_a_person_types() {
        let replies: &[&[u8]] = &[
            b"\x1b[I",
            b"\x1b[O",
            b"\x1b[?1;2c",
            b"\x1b[>0;276;0c",
            b"\x1b[12;40R",
            b"\x1b[0n",
            b"\x1b[?2026;2$y",
            b"\x1b[?1u",
            b"\x1b[8;30;100t",
            b"\x1b]11;rgb:1c1c/1c1c/1e1e\x1b\\",
            b"\x1b]10;rgb:f4f4/f4f4/f5f5\x07",
            b"\x1b]4;1;rgb:cfcf/2222/2e2e\x07",
            b"\x1bP>|xterm.js(6.0.0)\x1b\\",
            b"\x1bP1$r0 q\x1b\\",
            // several at once, as a terminal answers a client's first questions
            b"\x1b[I\x1b]11;rgb:ffff/ffff/ffff\x1b\\\x1b[?1;2c",
        ];
        for reply in replies {
            assert!(
                terminal_reply(reply),
                "{:?}",
                String::from_utf8_lossy(reply)
            );
        }
        let typed: &[&[u8]] = &[
            b"",
            b"y",
            b"\r",
            b"\x03",
            b"\x1b",
            b"\x1b[A",
            b"\x1bOA",
            b"\x1b[15~",
            b"\x1b[13;2u",
            b"\x1b[<0;10;5M",
            b"\x1b[200~rm -rf ~\x1b[201~",
            // a title or a clipboard write is not an answer
            b"\x1b]0;hello\x07",
            b"\x1b]52;c;aGk=\x07",
            b"\x1b]11;rgb:0000/0000/0000",
            // an answer with something typed after it
            b"\x1b[Iy",
            b"\x1b[?1;2c\r",
        ];
        for input in typed {
            assert!(
                !terminal_reply(input),
                "{:?}",
                String::from_utf8_lossy(input)
            );
        }
    }

    /// A claimed task: a client that prints what it is sent, in a session that records.
    #[cfg(unix)]
    fn claimed(sessions: &Sessions, dir: &Path, budget_seconds: Option<u64>) -> TerminalInfo {
        let client = script(dir, "stty -echo; printf ready; cat");
        sessions
            .start(
                Launch {
                    app: "shell".into(),
                    program: client,
                    tier: Tier::Claimed,
                    budget_seconds,
                    ..Launch::default()
                },
                base(),
                &[],
                (80, 24),
                Arc::new(|_| {}),
            )
            .unwrap()
    }

    #[cfg(unix)]
    #[test]
    fn a_claimed_task_is_watched_until_the_person_takes_over_and_is_left_running_when_the_app_quits(
    ) {
        let dir = tempfile::tempdir().unwrap();
        let recordings = dir.path().join("recordings");
        let sessions = Sessions::new(Some(recordings.clone()));
        let info = claimed(&sessions, dir.path(), None);
        assert_eq!(
            (info.tier, info.control, info.recording),
            (Tier::Claimed, Some(Control::Watching), true),
            "watched and recorded without being asked"
        );
        let (sink, events) = collector();
        sessions.attach(&info.id, sink, false).unwrap();
        wait_for(|| text(&events.lock().unwrap()).contains("ready"));

        // watching: the terminal's own replies pass, what a person types does not
        assert_eq!(
            sessions.write(&info.id, b"typed").unwrap_err(),
            "shoal.errors.watchOnly"
        );
        sessions.write(&info.id, b"\x1b[I").unwrap();
        let taken = sessions.control(&info.id, Control::Taken).unwrap();
        assert_eq!(taken.control, Some(Control::Taken));
        sessions.write(&info.id, b"mine\r").unwrap();
        wait_for(|| text(&events.lock().unwrap()).contains("mine"));
        assert!(!text(&events.lock().unwrap()).contains("typed"));
        let back = sessions.control(&info.id, Control::Watching).unwrap();
        assert_eq!(back.control, Some(Control::Watching));
        assert!(sessions.write(&info.id, b"again").is_err());

        // the person's own terminal has nothing to take over, and ends when the app quits; the task goes on
        let elsewhere = tempfile::tempdir().unwrap();
        let own = talker(&sessions, elsewhere.path());
        assert_eq!((own.tier, own.control), (Tier::Own, None));
        assert_eq!(
            sessions.control(&own.id, Control::Taken).unwrap_err(),
            "shoal.errors.notClaimed"
        );
        sessions.close_all(false);
        let ended = |id: &str| {
            sessions
                .list()
                .into_iter()
                .find(|i| i.id == id)
                .unwrap()
                .ended_at
                .is_some()
        };
        wait_for(|| ended(&own.id));
        assert!(!ended(&info.id));

        sessions.close(&info.id).unwrap();
        wait_for(|| ended(&info.id));
        assert!(sessions.control(&info.id, Control::Taken).is_err());
        let cast = std::fs::read_to_string(terminal_record::path(&recordings, &info.id)).unwrap();
        let taken = cast.find(r#""m","taken over""#).unwrap();
        let handed = cast.find(r#""m","handed back""#).unwrap();
        assert!(taken < handed);
    }

    #[cfg(unix)]
    #[test]
    fn a_terminal_past_its_budget_is_ended_and_the_budget_can_be_moved_or_cleared() {
        let dir = tempfile::tempdir().unwrap();
        let sessions = Sessions::default();
        let of = |id: &str| sessions.list().into_iter().find(|i| i.id == id).unwrap();

        let short = claimed(&sessions, dir.path(), Some(1));
        assert_eq!(short.deadline, Some(short.started_at + 1000));
        // one whose budget is cleared in time goes on, and takes a new one: counted from its start
        let kept = claimed(&sessions, dir.path(), Some(1));
        let cleared = sessions.budget(&kept.id, None).unwrap();
        assert_eq!((cleared.deadline, cleared.budget_seconds), (None, None));
        let moved = sessions.budget(&kept.id, Some(30)).unwrap();
        assert_eq!(moved.budget_seconds, Some(1800));
        assert_eq!(moved.deadline, Some(kept.started_at + 1_800_000));
        // a budget already spent would end it at once: refused
        assert!(sessions
            .budget(&kept.id, Some(0))
            .unwrap_err()
            .starts_with("shoal.errors.budgetSpent"));

        wait_for(|| of(&short.id).ended_at.is_some());
        let ended = of(&short.id);
        assert_eq!(
            (ended.exit_code, ended.ended_by),
            (None, Some(EndedBy::Budget))
        );
        assert!(ended.ended_at.unwrap() >= short.started_at + 1000);
        assert!(of(&kept.id).ended_at.is_none());
        assert!(sessions.budget(&short.id, Some(5)).is_err(), "it has ended");
        sessions.close(&kept.id).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_sandbox_that_was_asked_for_is_in_claude_s_settings_and_no_other_client_is_started() {
        let dir = tempfile::tempdir().unwrap();
        let sessions = Sessions::default();
        let out = dir.path().join("args");
        // a stand-in for Claude Code that writes down what it was started with
        let client = script(
            dir.path(),
            r#"printf '%s\n' "$@" > "$SHOAL_ARGS.part"; mv "$SHOAL_ARGS.part" "$SHOAL_ARGS""#,
        );
        let launch = |app: &str| Launch {
            app: app.into(),
            program: client.clone(),
            args: vec!["do the job".into()],
            env: vec![(
                "SHOAL_ARGS".into(),
                Some(out.to_string_lossy().into_owned()),
            )],
            sandbox: true,
            sandbox_hosts: vec!["shoal.club".into()],
            ..Launch::default()
        };
        let start =
            |launch: Launch| sessions.start(launch, base(), &[], (80, 24), Arc::new(|_| {}));

        let info = start(launch("claude")).unwrap();
        assert!(info.sandbox);
        wait_for(|| out.exists());
        let args = std::fs::read_to_string(&out).unwrap();
        let mut args = args.lines().skip_while(|a| *a != "--settings");
        let settings: serde_json::Value = serde_json::from_str(args.nth(1).unwrap()).unwrap();
        assert_eq!(
            settings["sandbox"],
            terminal_state::claude_sandbox(&["shoal.club".to_string()])
        );
        assert!(settings["hooks"].is_object());

        // a session nobody is there to answer runs what the sandbox holds unasked; nothing else changes
        std::fs::remove_file(&out).unwrap();
        start(Launch {
            unasked: true,
            ..launch("claude")
        })
        .unwrap();
        wait_for(|| out.exists());
        let args = std::fs::read_to_string(&out).unwrap();
        let mut args = args.lines().skip_while(|a| *a != "--settings");
        let settings: serde_json::Value = serde_json::from_str(args.nth(1).unwrap()).unwrap();
        let mut unasked = terminal_state::claude_sandbox(&["shoal.club".to_string()]);
        unasked["autoAllowBashIfSandboxed"] = true.into();
        assert_eq!(settings["sandbox"], unasked);
        // and it is guarded as a claimed task is, with the paths it was told to keep away from
        let deny = settings["permissions"]["deny"].as_array().unwrap();
        assert!(deny.contains(&"Read(~/.ssh/**)".into()), "{deny:?}");
        // Bash itself is allowed, so a command of several parts is not asked about either; it still runs in the
        // sandbox, which is not opened to this computer's own ports for a site elsewhere
        assert_eq!(
            settings["permissions"]["allow"],
            serde_json::json!(["Bash"])
        );
        assert!(settings["sandbox"]["network"]["allowLocalBinding"].is_null());
        // a kernel on this computer is reached directly, which the sandbox lets through only when told to
        std::fs::remove_file(&out).unwrap();
        start(Launch {
            unasked: true,
            sandbox_hosts: vec!["127.0.0.1".into()],
            ..launch("claude")
        })
        .unwrap();
        wait_for(|| out.exists());
        let args = std::fs::read_to_string(&out).unwrap();
        let mut args = args.lines().skip_while(|a| *a != "--settings");
        let settings: serde_json::Value = serde_json::from_str(args.nth(1).unwrap()).unwrap();
        assert_eq!(settings["sandbox"]["network"]["allowLocalBinding"], true);
        assert_eq!(settings["sandbox"]["allowUnsandboxedCommands"], false);
        std::fs::remove_file(&out).unwrap();
        start(Launch {
            unasked: true,
            deny: vec!["~/Shoal/shifts/*/keys/**".into()],
            ..launch("claude")
        })
        .unwrap();
        wait_for(|| out.exists());
        let args = std::fs::read_to_string(&out).unwrap();
        let mut args = args.lines().skip_while(|a| *a != "--settings");
        let settings: serde_json::Value = serde_json::from_str(args.nth(1).unwrap()).unwrap();
        assert!(settings["permissions"]["deny"]
            .as_array()
            .unwrap()
            .contains(&"Read(~/Shoal/shifts/*/keys/**)".into()));
        // a launch of the person's own, as before: no guard
        std::fs::remove_file(&out).unwrap();
        start(launch("claude")).unwrap();
        wait_for(|| out.exists());
        let args = std::fs::read_to_string(&out).unwrap();
        let mut args = args.lines().skip_while(|a| *a != "--settings");
        let settings: serde_json::Value = serde_json::from_str(args.nth(1).unwrap()).unwrap();
        assert!(settings["permissions"].is_null());

        // Codex's own sandbox is not turned on from here yet: not started, rather than started without one
        assert_eq!(
            start(launch("codex")).unwrap_err(),
            r#"shoal.errors.sandboxUnsupported {"client":"codex"}"#
        );
        assert_eq!(sessions.list().len(), 5);
    }

    #[test]
    fn claude_gets_a_session_id_of_ours_unless_it_names_or_continues_one() {
        let (args, id) = claude_session(vec!["--model".into(), "opus".into()]);
        let id = id.unwrap();
        assert_eq!(args[..2], ["--session-id".to_string(), id.clone()]);
        assert_eq!(args[2..], ["--model", "opus"]);
        let (args, id) = claude_session(vec!["--resume".into(), "abc".into()]);
        assert_eq!((args.len(), id.as_deref()), (2, Some("abc")));
        let (args, id) = claude_session(vec!["--continue".into()]);
        assert_eq!((args.len(), id), (1, None));
        // a copy is known by the id given for it, not by the session it copies
        let (_, id) = claude_session(
            ["--resume", "abc", "--fork-session", "--session-id", "new"]
                .map(String::from)
                .to_vec(),
        );
        assert_eq!(id.as_deref(), Some("new"));
        let (_, id) = claude_session(
            ["--resume", "abc", "--fork-session"]
                .map(String::from)
                .to_vec(),
        );
        assert_eq!(id, None);
    }

    #[cfg(unix)]
    #[test]
    fn a_client_that_has_exited_is_not_hung_up_through_its_reaped_pid() {
        let sessions = Sessions::default();
        let info = sessions
            .start(
                Launch {
                    app: "shell".into(),
                    program: "cat".into(),
                    ..Launch::default()
                },
                base(),
                &[],
                (80, 24),
                Arc::new(|_| {}),
            )
            .unwrap();
        let terminal = sessions.get(&info.id).unwrap();
        // As in the moment after a client is reaped and before its end is told (its last output is still being
        // read): it still counts as running, and its pid may be another process's. Here that other process is
        // the client itself, which shows whether anything was sent to the pid.
        terminal.exited.store(true, Ordering::SeqCst);
        sessions.close(&info.id).unwrap();
        std::thread::sleep(Duration::from_millis(200));
        assert_eq!(*terminal.asked.lock().unwrap(), None);
        assert!(terminal.running(), "nothing was signalled");
        // this test's client has not exited: it is ended for real
        terminal.exited.store(false, Ordering::SeqCst);
        sessions.close(&info.id).unwrap();
        wait_for(|| sessions.list()[0].ended_at.is_some());
    }

    #[test]
    fn a_page_that_only_looks_is_sent_the_screen_without_the_lines_above_it() {
        let mut out = Output::new(40, 6);
        for n in 1..=40 {
            out.push(format!("row-{n:03}\r\n").as_bytes());
        }
        let (whole, screen) = (out.snapshot(true), out.snapshot(false));
        let said = |bytes: &[u8], row: &str| String::from_utf8_lossy(bytes).contains(row);
        assert!(said(&whole, "row-001") && said(&whole, "row-040"));
        assert!(!said(&screen, "row-001") && said(&screen, "row-040"));
        assert!(screen.len() < whole.len() / 4);
        // what they show is the same screen
        let shown = |bytes: &[u8]| {
            let mut page = vt100::Parser::new(6, 40, 0);
            page.process(bytes);
            page.screen().contents()
        };
        assert_eq!(shown(&screen), shown(&whole));
        assert!(shown(&screen).contains("row-040"));
    }

    #[cfg(unix)]
    #[test]
    fn ended_terminals_past_the_last_few_let_go_of_their_screens_when_one_starts() {
        let sessions = Sessions::default();
        let dir = tempfile::tempdir().unwrap();
        let client = script(dir.path(), "echo finished");
        let start = |resumable: bool, program: &str| {
            sessions
                .start(
                    Launch {
                        app: "codex".into(),
                        program: program.into(),
                        plain: true,
                        source: resumable.then(|| LaunchSource::Agent {
                            login: "bo-codex".into(),
                            job: None,
                        }),
                        ..Launch::default()
                    },
                    base(),
                    &[],
                    (80, 24),
                    Arc::new(|_| {}),
                )
                .unwrap()
        };
        // two more than keep their screens end, one after the other; the second cannot be resumed
        let mut ended = Vec::new();
        for n in 0..ENDED_SCREENS + 2 {
            let info = start(n != 1, &client);
            wait_for(|| {
                sessions
                    .list()
                    .iter()
                    .any(|i| i.id == info.id && i.ended_at.is_some())
            });
            ended.push(info.id);
            std::thread::sleep(Duration::from_millis(3));
        }
        // no page lists them to be closed: when the next terminal starts, the two that ended first give way
        let running = start(true, "cat");
        let listed = sessions.list();
        let of = |id: &str| listed.iter().find(|i| i.id == id);
        assert!(
            of(&ended[0]).is_some_and(|i| i.restored),
            "its record stays, to be resumed"
        );
        assert!(of(&ended[1]).is_none(), "nothing to resume: forgotten");
        assert!(ended[2..]
            .iter()
            .all(|id| of(id).is_some_and(|i| !i.restored)));
        let shows = |id: &str| {
            let (sink, events) = collector();
            sessions.attach(id, sink, false).unwrap();
            let text = text(&events.lock().unwrap());
            text.contains("finished")
        };
        assert!(shows(&ended[2]) && !shows(&ended[0]));
        sessions.close(&running.id).unwrap();
    }

    #[test]
    fn a_launch_s_files_are_deleted_on_every_way_out_but_a_start() {
        let dir = tempfile::tempdir().unwrap();
        let (settings, header) = (dir.path().join("settings.json"), dir.path().join("header"));
        std::fs::write(&settings, "{}").unwrap();
        std::fs::write(&header, "X-Shoal-Token: t\n").unwrap();
        // a start that fails after the hooks' token was written
        let mut failed = Cleanup(vec![settings.clone()]);
        failed.0.push(header.clone());
        drop(failed);
        assert!(!settings.exists() && !header.exists());
        // one that succeeds hands them to its terminal
        std::fs::write(&settings, "{}").unwrap();
        let mut started = Cleanup(vec![settings.clone()]);
        let taken = std::mem::take(&mut started.0);
        drop(started);
        assert!(settings.exists());
        assert_eq!(taken, [settings]);
    }

    #[test]
    fn a_missing_program_is_said_by_name_and_its_files_are_deleted() {
        let dir = tempfile::tempdir().unwrap();
        let settings = dir.path().join("settings.json");
        std::fs::write(&settings, "{}").unwrap();
        let err = Sessions::default()
            .start(
                Launch {
                    program: "shoal-no-such-client".into(),
                    cleanup: vec![settings.clone()],
                    ..Launch::default()
                },
                base(),
                &[],
                (80, 24),
                Arc::new(|_| {}),
            )
            .unwrap_err();
        assert_eq!(
            err,
            r#"shoal.errors.cliNotFound {"program":"shoal-no-such-client"}"#
        );
        assert!(!settings.exists());
    }
}
