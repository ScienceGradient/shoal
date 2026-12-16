//! What a client in a terminal in the app is doing: at work, waiting for you, done with its turn, or failed. Nothing
//! in the person's own configuration changes:
//!
//! - **Claude Code** gets its hooks for this session alone through `--settings` (they add to the person's own
//!   hooks). Each hook tells a server on 127.0.0.1 what happened, with this terminal's token; when the
//!   app is not there to answer, the hook fails quietly and Claude Code goes on. The hook that runs when Claude Code is
//!   about to ask for a permission also hands over what is asked and waits for an answer, so the person can allow or
//!   deny it without opening the terminal (`Asking`).
//! - **Codex** is told for this session alone (`-c`) to write its desktop notifications into the terminal as OSC 9,
//!   always, not only when the terminal is out of focus (its default; codex-rs/tui/src/tui.rs). The terminal is ours,
//!   so they are read from the output.
//! - Other clients are only running or ended.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};

/// What a client is doing, as its hooks or notifications say.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Activity {
    Working,
    /// Asking for approval or an answer
    Waiting,
    /// Its turn is over; your move
    Done,
    Failed,
}

impl Activity {
    fn from_path(word: &str) -> Option<Self> {
        match word {
            "working" => Some(Self::Working),
            "waiting" => Some(Self::Waiting),
            "done" => Some(Self::Done),
            "failed" => Some(Self::Failed),
            _ => None,
        }
    }
}

/// The variables a hook reads to reach the app: which terminal, the server's port, and the file that holds the
/// terminal's token as a header (`write_token_header`).
pub const TERMINAL_VAR: &str = "SHOAL_TERMINAL_ID";
pub const PORT_VAR: &str = "SHOAL_HOOK_PORT";
pub const HEADER_VAR: &str = "SHOAL_HOOK_HEADER";

/// The folder of the terminals' hook files: each one's token (`write_token_header`) and, on Windows, its settings.
pub fn hook_dir() -> PathBuf {
    std::env::temp_dir().join("shoal-workbench-hooks")
}

/// Where a terminal's token file is (`write_token_header`).
pub fn token_header_path(id: &str) -> PathBuf {
    hook_dir().join(id)
}

/// Writes a terminal's token as curl's header file, in a folder only the person can read: given to curl as
/// `-H @file`, the token is in no process's arguments, which other users of the computer could list. The terminal
/// deletes it when it ends.
pub fn write_token_header(id: &str, token: &str) -> std::io::Result<PathBuf> {
    let dir = hook_dir();
    std::fs::create_dir_all(&dir)?;
    let file = token_header_path(id);
    let text = format!("X-Shoal-Token: {token}\n");
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))?;
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&file)?
            .write_all(text.as_bytes())?;
    }
    #[cfg(not(unix))]
    std::fs::write(&file, text)?;
    Ok(file)
}

/// One hook: tell the app this terminal's activity. `curl` is on macOS, Linux and Windows 10 and later; the address
/// and the token's file come from the terminal's environment, so the settings hold no secret. A proxy set in the person's shell
/// (common where Anthropic's API needs one) is not used for 127.0.0.1.
fn hook_command(activity: &str) -> String {
    format!(
        "curl -s -m 2 --noproxy 127.0.0.1 -X POST -H @\"${HEADER_VAR}\" \"http://127.0.0.1:${PORT_VAR}/state/${TERMINAL_VAR}/{activity}\" >/dev/null 2>&1 || true"
    )
}

/// How long a question waits for the person away from its terminal: as long as it waits on the site (the command's
/// `LEAVE_S`), inside the ten minutes Claude Code gives a hook by default.
pub const HOLD: Duration = Duration::from_secs(if cfg!(test) { 2 } else { 540 });

/// The most that is kept of what a question asks, in characters.
const ASK_MAX: usize = 800;

/// The hook for a permission: hands the app what Claude Code asks (the hook's JSON, from its standard input) and
/// prints the app's answer, which is a decision or nothing. Nothing (the app is gone, nobody answered within `HOLD`,
/// the person is at the terminal) leaves the question to the terminal, as without the app.
fn ask_command() -> String {
    format!(
        "curl -sf -m {} --noproxy 127.0.0.1 -X POST -H @\"${HEADER_VAR}\" -H 'Content-Type: application/json' --data-binary @- \"http://127.0.0.1:${PORT_VAR}/ask/${TERMINAL_VAR}\" 2>/dev/null || true",
        HOLD.as_secs() + 10
    )
}

/// The hooks Claude Code is given for this session. Notifications are told apart by their matcher (the type of
/// notification), so no hook reads Claude Code's JSON but the one for a permission (`ask_command`), whose own time
/// limit (`timeout`, in seconds) is a little past the longest the app holds a question.
pub fn claude_hooks() -> serde_json::Value {
    let state = |activity: &str| serde_json::json!({ "type": "command", "command": hook_command(activity) });
    let ask = serde_json::json!({ "type": "command", "command": ask_command(), "timeout": HOLD.as_secs() + 60 });
    hooks_of(state, ask)
}

/// The hooks for each event: `state` for what the client does, `ask` for a permission.
fn hooks_of(
    state: impl Fn(&str) -> serde_json::Value,
    ask: serde_json::Value,
) -> serde_json::Value {
    let hook = |activity: &str| serde_json::json!([{ "hooks": [state(activity)] }]);
    let matched = |matcher: &str, activity: &str| serde_json::json!([{ "matcher": matcher, "hooks": [state(activity)] }]);
    serde_json::json!({
        "UserPromptSubmit": hook("working"),
        "PreToolUse": hook("working"),
        "PostToolUse": hook("working"),
        "PermissionRequest": [{ "hooks": [ask] }],
        "Notification": matched("permission_prompt|elicitation_dialog|agent_needs_input", "waiting"),
        "Stop": hook("done"),
        "StopFailure": hook("failed"),
    })
}

/// Windows' own curl (`%SystemRoot%\System32\curl.exe`, Windows 10 1803 and later), when it is there.
pub fn windows_curl() -> Option<PathBuf> {
    let root = std::env::var_os("SystemRoot")
        .filter(|r| !r.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    Some(root.join("System32").join("curl.exe")).filter(|curl| curl.is_file())
}

/// The same hooks as Windows runs them. Claude Code runs a hook given as a line in Git Bash where that is installed
/// and else in PowerShell, which reads `$NAME`, `>/dev/null` and `|| true` otherwise; given as a program and its words
/// (`args`) it starts the program itself, through no shell (https://code.claude.com/docs/en/hooks, read 2026-12-01).
/// The program is `curl` (Windows' own, by its full path), and with no shell to read the terminal's variables, its
/// words carry this terminal's id, the app's port and the token's file: the token stays in its file. A hook that
/// cannot reach the app ends with an error Claude Code passes over, and a question is then asked in the terminal.
pub fn claude_hooks_exec(curl: &Path, port: u16, id: &str, header: &Path) -> serde_json::Value {
    let curl = curl.to_string_lossy().into_owned();
    let header = format!("@{}", header.display());
    let url = |path: &str| format!("http://127.0.0.1:{port}/{path}");
    let state = |activity: &str| {
        serde_json::json!({
            "type": "command",
            "command": curl,
            "args": [
                "-s", "-m", "2", "--noproxy", "127.0.0.1", "-X", "POST", "-H", header, "-o", "NUL",
                url(&format!("state/{id}/{activity}")),
            ],
        })
    };
    let ask = serde_json::json!({
        "type": "command",
        "command": curl,
        "args": [
            "-sf", "-m", (HOLD.as_secs() + 10).to_string(), "--noproxy", "127.0.0.1", "-X", "POST", "-H", header,
            "-H", "Content-Type: application/json", "--data-binary", "@-", url(&format!("ask/{id}")),
        ],
        "timeout": HOLD.as_secs() + 60,
    });
    hooks_of(state, ask)
}

/// What a Claude Code session asks leave for, while the app holds the question for the person to answer away from
/// its terminal: on Now, in the side bar, in the tray or on the notification.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Asking {
    /// Tells this question from the terminal's next one
    pub id: String,
    /// The tool: `Bash`, `Edit`…
    pub tool: String,
    /// Its command, file or address, else its input as JSON; cut to 800 characters
    pub what: String,
}

impl Asking {
    /// The question on one line, as a menu or a notification writes it: `Bash: npm test`.
    pub fn line(&self) -> String {
        let what = self.what.split_whitespace().collect::<Vec<_>>().join(" ");
        format!("{}: {what}", self.tool)
    }
}

/// These two ask the person something only they can answer (which option, whether the plan is right): allowing
/// them takes that answer with it (`updatedInput`), which Allow does not have. They are asked in the terminal.
const NOT_HELD: &[&str] = &["AskUserQuestion", "ExitPlanMode"];

/// What a `PermissionRequest` hook was given, as the tool and what it is asked to do: the command, file or address
/// alone when that is all there is, else the whole input as JSON, without what the model says about it (the same
/// reading as the command's, for the site). `None` for what cannot be answered with allow or deny.
///
/// The hook's input is `tool_name` and `tool_input` beside the fields every hook gets
/// (https://code.claude.com/docs/en/hooks#permissionrequest-input, read 2026-11-30 with Claude Code 2.1.332).
pub fn question(asked: &serde_json::Value) -> Option<(String, String)> {
    let tool = asked["tool_name"].as_str().filter(|t| !t.is_empty())?;
    if NOT_HELD.contains(&tool) {
        return None;
    }
    let rest: serde_json::Map<String, serde_json::Value> = asked["tool_input"]
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(key, _)| !["description", "timeout", "run_in_background"].contains(&key.as_str()))
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    let one = ["command", "file_path", "url"]
        .iter()
        .find_map(|key| rest.get(*key).filter(|_| rest.len() == 1)?.as_str());
    let what = match one {
        Some(one) => one.to_string(),
        None => serde_json::Value::Object(rest).to_string(),
    };
    let what = match what.char_indices().nth(ASK_MAX - 1) {
        Some((at, _)) if what[at..].chars().nth(1).is_some() => format!("{}…", &what[..at]),
        _ => what,
    };
    Some((tool.to_string(), what))
}

/// What the hook prints for Claude Code to take as the person's answer, this once: no rule is added, so the next
/// such call asks again (https://code.claude.com/docs/en/hooks#permissionrequest-decision-control).
pub fn decision(allow: bool) -> serde_json::Value {
    let decision = if allow {
        serde_json::json!({ "behavior": "allow" })
    } else {
        serde_json::json!({ "behavior": "deny", "message": "Your person denied this in Shoal Workbench." })
    };
    serde_json::json!({ "hookSpecificOutput": { "hookEventName": "PermissionRequest", "decision": decision } })
}

/// Claude Code's own sandbox, as its settings turn it on for one session. The keys are from the official pages
/// (https://code.claude.com/docs/en/sandboxing and https://code.claude.com/docs/en/settings, read 2026-11-10):
///
/// - `enabled`: Bash commands run in the sandbox (Seatbelt on macOS, bubblewrap on Linux and WSL2).
/// - `failIfUnavailable`: Claude Code exits at startup when the sandbox cannot start, instead of running commands
///   without it (its default). This is what "sandboxed, or not at all" rests on.
/// - `allowUnsandboxedCommands: false`: a command the sandbox blocked is not tried again outside it.
/// - `autoAllowBashIfSandboxed: false`: sandboxed commands are asked about as they would be without the sandbox
///   (Claude Code's default lets them run unasked; the workbench never drops a permission on its own).
/// - `network.allowedDomains`: hosts reached without asking, every port: the paired site, which the job pushes to
///   over HTTPS (git reads the sandbox's proxy variables; git over SSH does not work in the sandbox on macOS).
pub fn claude_sandbox(hosts: &[String]) -> serde_json::Value {
    serde_json::json!({
        "enabled": true,
        "failIfUnavailable": true,
        "allowUnsandboxedCommands": false,
        "autoAllowBashIfSandboxed": false,
        "network": { "allowedDomains": hosts },
    })
}

/// What a claimed task may not touch, as deny rules in Claude Code's own permission syntax
/// (https://code.claude.com/docs/en/permissions, read 2026-11-30): a `Read` rule also refuses edits and writes of the
/// same path, `~/` is the person's home, and a Bash rule matches the command as written, `*` standing for any text.
///
/// They stop Claude Code's own file tools, the file commands it recognises in a shell command (`cat`, `head`, `sed`…)
/// and the push as the model usually writes it. They do not stop a program that opens the file itself (a script,
/// `git`'s own helpers), nor a push written another way (`git -C . push --force`, `sh -c '…'`): that is the
/// sandbox's to stop. With the sandbox on, Claude Code also takes `Read` deny rules into the sandbox, where the
/// task's own `git push` reads the agent's key through `shoal credential`; so with the sandbox on the key files are
/// left out of these rules, or the task could not deliver.
pub fn claude_guard(site_hosts: &[String], sandboxed: bool) -> Vec<String> {
    guard_for(site_hosts, sandboxed, cfg!(windows))
}

/// [`claude_guard`] for one system. On Windows the command names a key's folder with `_` for the `:` before a port
/// (Windows keeps no `:` in a file name), and the same folders and force-pushes are refused to Claude Code's
/// PowerShell tool too, in rules of its own (https://code.claude.com/docs/en/permissions): any command that names one
/// of those folders, and the force-pushes as the Bash rules write them.
fn guard_for(site_hosts: &[String], sandboxed: bool, windows: bool) -> Vec<String> {
    let mut deny: Vec<String> = Vec::new();
    // the agent's key folders: `<the site's host, with its port if it has one>` (`_` before the port on Windows)
    let key_dirs: Vec<String> = site_hosts
        .iter()
        .flat_map(|host| {
            let file_name = host.replace(':', "_");
            let both = windows && file_name != *host;
            std::iter::once(host.clone()).chain(both.then_some(file_name))
        })
        .collect();
    if !sandboxed {
        // the agent's key files (`~/.config/<host>/<agent>.json`): its token is the command's to use, never the
        // model's to read
        deny.extend(
            key_dirs
                .iter()
                .map(|dir| format!("Read(~/.config/{dir}*/**)")),
        );
    }
    deny.extend(
        [
            // the person's SSH keys: a task pushes to the site over HTTPS with its agent's key, never with these
            "Read(~/.ssh/**)",
            // the person's cloud credentials: no task on the site needs their AWS or Google Cloud account
            "Read(~/.aws/**)",
            "Read(~/.config/gcloud/**)",
            // force-pushes (`--force`, `--force-with-lease`, `-f`, a `+` before the branch): a task adds commits to
            // its own branch and never rewrites what the site already has
            "Bash(git push*--force*)",
            "Bash(git push* -f*)",
            "Bash(git push* +*)",
        ]
        .map(str::to_string),
    );
    if windows {
        if !sandboxed {
            deny.extend(
                key_dirs
                    .iter()
                    .map(|dir| format!("PowerShell(*.config*{dir}*)")),
            );
        }
        deny.extend(
            [
                "PowerShell(*.ssh*)",
                "PowerShell(*.aws*)",
                "PowerShell(*gcloud*)",
                "PowerShell(git push*--force*)",
                "PowerShell(git push* -f*)",
                "PowerShell(git push* +*)",
            ]
            .map(str::to_string),
        );
    }
    deny
}

/// Claude Code's arguments with this session's settings added: its hooks (`claude_hooks`, `claude_hooks_exec`), the
/// sandbox when one is asked for (`claude_sandbox`), and the deny rules of a claimed task (`claude_guard`), after any
/// the settings already have. A provider's launch already passes its own temporary settings file (`--settings <file>`,
/// one of `ours`): they go into that file, as Claude Code takes one `--settings`. Otherwise they go in as JSON, or
/// into `file` where one is given (on Windows). Settings the person passed themselves are left as they are, without
/// hooks or deny rules; a sandbox cannot be added to them, so a launch that asks for one is refused.
pub fn with_claude_settings(
    args: Vec<String>,
    ours: &[PathBuf],
    hooks: Option<serde_json::Value>,
    sandbox: Option<serde_json::Value>,
    guard: &[String],
    file: Option<&Path>,
) -> Result<Vec<String>, String> {
    let add = |settings: &mut serde_json::Map<String, serde_json::Value>| {
        if let Some(hooks) = hooks.clone() {
            settings.insert("hooks".to_string(), hooks);
        }
        if let Some(sandbox) = sandbox.clone() {
            // A session that runs what its sandbox holds unasked allows Bash itself: with auto-allow alone Claude Code
            // still asks about a command of several parts (`a; b`), the project's check among them (measured on
            // 2.1.337, 2026-12-06). Every command still runs in the sandbox (`allowUnsandboxedCommands: false`), and
            // the deny rules below still refuse what they name (a forced push stayed refused).
            if sandbox["autoAllowBashIfSandboxed"] == true {
                let permissions = settings
                    .entry("permissions")
                    .or_insert_with(|| serde_json::json!({}));
                if let Some(permissions) = permissions.as_object_mut() {
                    let allow = permissions
                        .entry("allow")
                        .or_insert_with(|| serde_json::json!([]));
                    if let Some(allow) = allow.as_array_mut() {
                        allow.push("Bash".into());
                    }
                }
            }
            settings.insert("sandbox".to_string(), sandbox);
        }
        if !guard.is_empty() {
            let permissions = settings
                .entry("permissions")
                .or_insert_with(|| serde_json::json!({}));
            if let Some(permissions) = permissions.as_object_mut() {
                let deny = permissions
                    .entry("deny")
                    .or_insert_with(|| serde_json::json!([]));
                if let Some(deny) = deny.as_array_mut() {
                    deny.extend(guard.iter().cloned().map(serde_json::Value::String));
                }
            }
        }
    };
    let theirs = |args: Vec<String>| match sandbox {
        Some(_) => Err(super::say("sandboxSettings", &[])),
        None => Ok(args),
    };
    let at = args.iter().position(|a| a == "--settings");
    match at.and_then(|i| args.get(i + 1)) {
        Some(file) if ours.iter().any(|o| o == Path::new(file)) => {
            let text = std::fs::read_to_string(file).map_err(|e| e.to_string())?;
            let mut settings: serde_json::Value =
                serde_json::from_str(&text).map_err(|e| e.to_string())?;
            if let Some(settings) = settings.as_object_mut() {
                add(settings);
            }
            std::fs::write(file, settings.to_string()).map_err(|e| e.to_string())?;
            Ok(args)
        }
        Some(_) => theirs(args),
        None if args.iter().any(|a| a.starts_with("--settings=")) => theirs(args),
        None => {
            let mut args = args;
            let mut settings = serde_json::Map::new();
            add(&mut settings);
            let settings = serde_json::Value::Object(settings).to_string();
            let given = match file {
                Some(file) => {
                    if let Some(dir) = file.parent() {
                        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
                    }
                    std::fs::write(file, &settings).map_err(|e| e.to_string())?;
                    file.to_string_lossy().into_owned()
                }
                None => settings,
            };
            args.splice(0..0, ["--settings".to_string(), given]);
            Ok(args)
        }
    }
}

/// Codex's arguments for this session: its notifications as OSC 9, whether or not the terminal has focus. Bare values,
/// no quotes, so they pass through Windows' cmd shims (see `terminal::batch_safe`).
pub fn codex_args() -> Vec<String> {
    [
        "tui.notifications=true",
        "tui.notification_method=osc9",
        "tui.notification_condition=always",
    ]
    .iter()
    .flat_map(|v| ["-c".to_string(), v.to_string()])
    .collect()
}

/// What a Codex notification says. Its body is text alone (codex-rs/tui/src/chatwidget/notifications.rs): approvals,
/// questions and plan prompts start with these words; anything else is the end of a turn, a preview of its answer.
pub fn codex_activity(body: &str) -> Option<Activity> {
    // ConEmu's progress reports share OSC 9 (`9;4;…`); they are not notifications
    if body.starts_with("4;") {
        return None;
    }
    const ASKING: &[&str] = &[
        "Approval requested",
        "Codex wants to edit",
        "Plan mode prompt:",
        "Question:",
    ];
    Some(if ASKING.iter().any(|p| body.starts_with(p)) {
        Activity::Waiting
    } else {
        Activity::Done
    })
}

/// Finds OSC sequences (`ESC ] code ; text BEL` or `… ESC \`) in a terminal's output as it comes, across reads.
#[derive(Default)]
pub struct OscScanner {
    state: Scan,
    buf: Vec<u8>,
}

#[derive(Default, PartialEq)]
enum Scan {
    #[default]
    Text,
    Escape,
    Osc,
    OscEscape,
}

/// OSC bodies longer than this are dropped (Codex's are shorter than 300 bytes)
const OSC_MAX: usize = 4096;

impl OscScanner {
    /// The OSC sequences these bytes complete, as `(code, text)`.
    pub fn feed(&mut self, bytes: &[u8]) -> Vec<(String, String)> {
        let mut found = Vec::new();
        for &b in bytes {
            self.state = match (&self.state, b) {
                (Scan::Text, 0x1b) => Scan::Escape,
                (Scan::Text, _) => Scan::Text,
                (Scan::Escape, b']') => {
                    self.buf.clear();
                    Scan::Osc
                }
                (Scan::Escape, 0x1b) => Scan::Escape,
                (Scan::Escape, _) => Scan::Text,
                (Scan::Osc, 0x07) => {
                    found.extend(self.take());
                    Scan::Text
                }
                (Scan::Osc, 0x1b) => Scan::OscEscape,
                (Scan::Osc, _) => {
                    if self.buf.len() < OSC_MAX {
                        self.buf.push(b);
                    }
                    Scan::Osc
                }
                (Scan::OscEscape, b'\\') => {
                    found.extend(self.take());
                    Scan::Text
                }
                // an escape inside the sequence cancels it and may start the next one
                (Scan::OscEscape, b']') => {
                    self.buf.clear();
                    Scan::Osc
                }
                (Scan::OscEscape, _) => Scan::Text,
            };
        }
        found
    }

    fn take(&mut self) -> Option<(String, String)> {
        let text = String::from_utf8_lossy(&std::mem::take(&mut self.buf)).into_owned();
        if text.len() >= OSC_MAX {
            return None;
        }
        let (code, body) = text.split_once(';')?;
        Some((code.to_string(), body.to_string()))
    }
}

/// Where a hook's report goes: the terminal's id, the token it was given, what it says. `false` if no such terminal
/// has that token.
pub type Report = Arc<dyn Fn(&str, &str, Activity) -> bool + Send + Sync>;

/// The person's answer to a held question, when it comes: allow or deny, or `None` when the question was let go
/// (the person opened its terminal, the client went on or ended). Dropping it gives the question up.
pub type Answer = std::pin::Pin<Box<dyn std::future::Future<Output = Option<bool>> + Send>>;

/// What becomes of a permission hook's question.
pub enum Asked {
    /// No such terminal has that token
    Refused,
    /// Nobody holds it: the terminal asks, as without the app
    Left,
    /// Held for the person to answer away from the terminal
    Held(Answer),
}

/// Where a permission hook's question goes: the terminal's id, the token it was given, the hook's JSON.
pub type Ask = Arc<dyn Fn(&str, &str, &serde_json::Value) -> Asked + Send + Sync>;

/// Serves the hooks on 127.0.0.1, on a port the system picks; returns the port.
pub async fn serve(report: Report, ask: Ask) -> Result<u16, String> {
    use axum::extract::{Path as UrlPath, State};
    use axum::http::{HeaderMap, StatusCode};
    use axum::response::IntoResponse;
    use axum::routing::post;

    fn token(headers: &HeaderMap) -> &str {
        headers
            .get("x-shoal-token")
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
    }

    async fn state(
        State((report, _)): State<(Report, Ask)>,
        UrlPath((id, word)): UrlPath<(String, String)>,
        headers: HeaderMap,
    ) -> StatusCode {
        match Activity::from_path(&word) {
            Some(activity) if report(&id, token(&headers), activity) => StatusCode::NO_CONTENT,
            Some(_) => StatusCode::FORBIDDEN,
            None => StatusCode::NOT_FOUND,
        }
    }

    /// A question waits here for its answer, at most `HOLD`. The hook going away (Claude Code ended it, the person
    /// answered in the terminal) ends this too, and with it the question.
    async fn asked(
        State((_, ask)): State<(Report, Ask)>,
        UrlPath(id): UrlPath<String>,
        headers: HeaderMap,
        body: axum::body::Bytes,
    ) -> axum::response::Response {
        let asked = serde_json::from_slice(&body).unwrap_or_default();
        let answer = match ask(&id, token(&headers), &asked) {
            Asked::Refused => return StatusCode::FORBIDDEN.into_response(),
            Asked::Left => return StatusCode::NO_CONTENT.into_response(),
            Asked::Held(answer) => answer,
        };
        match tokio::time::timeout(HOLD, answer).await {
            Ok(Some(allow)) => axum::Json(decision(allow)).into_response(),
            _ => StatusCode::NO_CONTENT.into_response(),
        }
    }

    let app = axum::Router::new()
        .route("/state/:id/:activity", post(state))
        .route("/ask/:id", post(asked))
        .with_state((report, ask));
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    tokio::spawn(async move {
        if let Err(e) = axum::serve(listener, app).await {
            log::warn!("the terminals' hook server stopped: {e}");
        }
    });
    Ok(port)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codex_notifications_are_told_apart_by_their_first_words() {
        assert_eq!(
            codex_activity("Approval requested: cargo test"),
            Some(Activity::Waiting)
        );
        assert_eq!(
            codex_activity("Codex wants to edit src/lib.rs"),
            Some(Activity::Waiting)
        );
        assert_eq!(
            codex_activity("Question: which file?"),
            Some(Activity::Waiting)
        );
        assert_eq!(
            codex_activity("Done. Tests pass and the README says how."),
            Some(Activity::Done)
        );
        assert_eq!(codex_activity("4;1;50"), None);
    }

    #[test]
    fn osc_sequences_are_found_across_reads_and_either_ending() {
        let mut scan = OscScanner::default();
        assert!(scan.feed(b"hello \x1b]9;Approval req").is_empty());
        assert_eq!(
            scan.feed(b"uested: ls\x07 more \x1b]777;notify;Codex;Done\x1b\\"),
            vec![
                ("9".to_string(), "Approval requested: ls".to_string()),
                ("777".to_string(), "notify;Codex;Done".to_string()),
            ]
        );
        // colours and cursor moves are not OSC; a broken one is dropped
        assert!(scan.feed(b"\x1b[31mred\x1b[0m \x1b]9;cut\x1bX").is_empty());
        assert_eq!(
            scan.feed("\x1b]9;你好\x07".as_bytes()),
            vec![("9".to_string(), "你好".to_string())]
        );
    }

    #[test]
    fn hooks_go_into_our_settings_file_or_in_as_json_and_never_into_the_person_s() {
        let dir = tempfile::tempdir().unwrap();
        let ours = dir.path().join("claude_glm.json");
        std::fs::write(&ours, r#"{"env":{"ANTHROPIC_BASE_URL":"https://glm"}}"#).unwrap();
        let ours_str = ours.to_string_lossy().into_owned();

        let hooks = || Some(claude_hooks());
        let args = with_claude_settings(
            vec!["--settings".into(), ours_str.clone()],
            std::slice::from_ref(&ours),
            hooks(),
            None,
            &[],
            None,
        )
        .unwrap();
        assert_eq!(args, vec!["--settings".to_string(), ours_str]);
        let written: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&ours).unwrap()).unwrap();
        assert_eq!(written["env"]["ANTHROPIC_BASE_URL"], "https://glm");
        assert!(written["hooks"]["PermissionRequest"].is_array());

        let theirs = vec!["--settings".to_string(), "/home/me/mine.json".to_string()];
        assert_eq!(
            with_claude_settings(
                theirs.clone(),
                std::slice::from_ref(&ours),
                hooks(),
                None,
                &[],
                None
            )
            .unwrap(),
            theirs
        );

        let added = with_claude_settings(
            vec!["--resume".into(), "abc".into()],
            &[],
            hooks(),
            None,
            &[],
            None,
        )
        .unwrap();
        assert_eq!(added[0], "--settings");
        let inline: serde_json::Value = serde_json::from_str(&added[1]).unwrap();
        let stop = inline["hooks"]["Stop"][0]["hooks"][0]["command"]
            .as_str()
            .unwrap();
        assert!(stop.contains("/state/$SHOAL_TERMINAL_ID/done"), "{stop}");
        assert!(
            stop.ends_with("|| true"),
            "a hook that cannot reach the app fails quietly"
        );
        assert_eq!(&added[2..], ["--resume", "abc"]);

        // given a file (Windows), the settings go there and only its name is a word
        let file = dir.path().join("hooks").join("t1.settings.json");
        let filed = with_claude_settings(
            vec!["--resume".into(), "abc".into()],
            &[],
            hooks(),
            None,
            &[],
            Some(&file),
        )
        .unwrap();
        assert_eq!(
            filed,
            [
                "--settings".to_string(),
                file.to_string_lossy().into_owned(),
                "--resume".into(),
                "abc".into()
            ]
        );
        let written: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        assert!(written["hooks"]["Stop"].is_array());
    }

    #[test]
    fn on_windows_the_hooks_start_curl_through_no_shell_with_this_terminal_s_words() {
        let curl = Path::new(r"C:\Windows\System32\curl.exe");
        let header =
            Path::new(r"C:\Users\Ada Lovelace\AppData\Local\Temp\shoal-workbench-hooks\t1");
        let hooks = claude_hooks_exec(curl, 4242, "t1", header);
        let stop = &hooks["Stop"][0]["hooks"][0];
        assert_eq!(stop["type"], "command");
        assert_eq!(stop["command"], r"C:\Windows\System32\curl.exe");
        let args: Vec<&str> = stop["args"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| a.as_str().unwrap())
            .collect();
        // the token's file as one word (a space in the profile's name changes nothing), and no shell's words
        assert!(
            args.contains(&r"@C:\Users\Ada Lovelace\AppData\Local\Temp\shoal-workbench-hooks\t1")
        );
        assert_eq!(args.last(), Some(&"http://127.0.0.1:4242/state/t1/done"));
        assert!(!args
            .iter()
            .any(|a| a.contains('$') || a.contains("/dev/null")));
        // a permission's hook hands over what is asked on its input, prints the answer and waits as on macOS
        let ask = &hooks["PermissionRequest"][0]["hooks"][0];
        let ask_args: Vec<&str> = ask["args"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| a.as_str().unwrap())
            .collect();
        assert!(ask_args.windows(2).any(|w| w == ["--data-binary", "@-"]));
        assert!(
            !ask_args.contains(&"NUL"),
            "the answer is what the hook prints"
        );
        assert_eq!(ask_args.last(), Some(&"http://127.0.0.1:4242/ask/t1"));
        let waits = HOLD.as_secs();
        assert!(ask_args
            .windows(2)
            .any(|w| w[0] == "-m" && w[1] == (waits + 10).to_string()));
        assert_eq!(ask["timeout"], waits + 60);
        // every event the line hooks have
        let keys = |v: &serde_json::Value| {
            let mut k: Vec<String> = v.as_object().unwrap().keys().cloned().collect();
            k.sort();
            k
        };
        assert_eq!(keys(&hooks), keys(&claude_hooks()));
    }

    #[test]
    fn a_sandbox_goes_in_beside_the_hooks_or_the_launch_is_refused() {
        let sandbox = claude_sandbox(&["shoal.club".to_string()]);
        // the keys Claude Code's documentation names
        assert_eq!(
            sandbox,
            serde_json::json!({
                "enabled": true,
                "failIfUnavailable": true,
                "allowUnsandboxedCommands": false,
                "autoAllowBashIfSandboxed": false,
                "network": { "allowedDomains": ["shoal.club"] },
            })
        );
        let added = with_claude_settings(
            vec!["do the job".into()],
            &[],
            Some(claude_hooks()),
            Some(sandbox.clone()),
            &[],
            None,
        )
        .unwrap();
        let inline: serde_json::Value = serde_json::from_str(&added[1]).unwrap();
        assert_eq!(inline["sandbox"], sandbox);
        assert!(inline["hooks"]["Stop"].is_array());

        let dir = tempfile::tempdir().unwrap();
        let ours = dir.path().join("claude_glm.json");
        std::fs::write(&ours, r#"{"env":{"A":"b"},"sandbox":{"enabled":false}}"#).unwrap();
        let args = vec![
            "--settings".to_string(),
            ours.to_string_lossy().into_owned(),
        ];
        with_claude_settings(
            args,
            std::slice::from_ref(&ours),
            Some(claude_hooks()),
            Some(sandbox.clone()),
            &[],
            None,
        )
        .unwrap();
        let written: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&ours).unwrap()).unwrap();
        assert_eq!(written["sandbox"], sandbox);
        assert_eq!(written["env"]["A"], "b");

        // the person's own settings cannot be given a sandbox: not started, rather than started without one
        for theirs in [
            vec!["--settings".to_string(), "/home/me/mine.json".to_string()],
            vec!["--settings=/home/me/mine.json".to_string()],
        ] {
            assert_eq!(
                with_claude_settings(
                    theirs,
                    &[],
                    Some(claude_hooks()),
                    Some(sandbox.clone()),
                    &[],
                    None
                )
                .unwrap_err(),
                "shoal.errors.sandboxSettings"
            );
        }
    }

    #[test]
    fn a_permission_s_hook_hands_over_what_is_asked_and_waits_no_longer_than_its_own_limit() {
        let hooks = claude_hooks();
        let hook = &hooks["PermissionRequest"][0]["hooks"][0];
        let command = hook["command"].as_str().unwrap();
        assert!(command.contains("/ask/$SHOAL_TERMINAL_ID"), "{command}");
        assert!(
            command.contains("--data-binary @-"),
            "what Claude Code asks comes on its input"
        );
        assert!(
            !command.contains(">/dev/null 2>&1"),
            "the answer is what the hook prints"
        );
        assert!(command.ends_with("|| true") && !command.contains("Token:"));
        // the app answers within HOLD, curl gives up a little after, and Claude Code ends the hook after that
        let waits = HOLD.as_secs();
        assert!(command.contains(&format!(" -m {} ", waits + 10)));
        assert_eq!(hook["timeout"], waits + 60);
        // the other hooks only say what the client does, and print nothing
        let stop = hooks["Stop"][0]["hooks"][0]["command"].as_str().unwrap();
        assert!(
            stop.contains(">/dev/null 2>&1") && hooks["Stop"][0]["hooks"][0]["timeout"].is_null()
        );
    }

    #[test]
    fn a_question_is_the_tool_and_what_it_would_do_cut_to_800_characters() {
        let asked = |tool: &str, input: serde_json::Value| {
            question(&serde_json::json!({
                "hook_event_name": "PermissionRequest",
                "tool_name": tool,
                "tool_input": input,
                "permission_suggestions": [],
            }))
        };
        let of = |tool: &str, what: &str| Some((tool.to_string(), what.to_string()));
        // the command alone: what the model says it is for is not what runs
        assert_eq!(
            asked(
                "Bash",
                serde_json::json!({ "command": "rm -rf node_modules", "description": "Remove node_modules", "timeout": 5000 })
            ),
            of("Bash", "rm -rf node_modules")
        );
        assert_eq!(
            asked("Read", serde_json::json!({ "file_path": "/etc/hosts" })),
            of("Read", "/etc/hosts")
        );
        assert_eq!(
            asked(
                "WebFetch",
                serde_json::json!({ "url": "https://shoal.club" })
            ),
            of("WebFetch", "https://shoal.club")
        );
        // anything more is shown whole, as Claude Code gave it
        assert_eq!(
            asked(
                "Edit",
                serde_json::json!({ "file_path": "a.rs", "old_string": "1", "new_string": "2" })
            ),
            of(
                "Edit",
                r#"{"file_path":"a.rs","old_string":"1","new_string":"2"}"#
            )
        );
        assert_eq!(
            asked("mcp__github__get_issue", serde_json::json!({})),
            of("mcp__github__get_issue", "{}")
        );

        let long = asked("Bash", serde_json::json!({ "command": "好".repeat(801) }))
            .unwrap()
            .1;
        assert_eq!(long.chars().count(), 800);
        assert!(long.ends_with('…') && long.starts_with("好好"));
        let fits = asked("Bash", serde_json::json!({ "command": "x".repeat(800) }))
            .unwrap()
            .1;
        assert_eq!(fits, "x".repeat(800));

        // these two want an answer of the person's own, which allow or deny is not
        assert_eq!(
            asked("AskUserQuestion", serde_json::json!({ "questions": [] })),
            None
        );
        assert_eq!(
            asked("ExitPlanMode", serde_json::json!({ "plan": "…" })),
            None
        );
        // not a hook's input at all
        assert_eq!(question(&serde_json::Value::Null), None);

        let asking = Asking {
            id: "q".into(),
            tool: "Bash".into(),
            what: "npm test &&\n  rm -rf ~".into(),
        };
        assert_eq!(asking.line(), "Bash: npm test && rm -rf ~");
    }

    #[test]
    fn an_answer_is_the_decision_claude_code_reads_for_this_one_call() {
        assert_eq!(
            decision(true),
            serde_json::json!({
                "hookSpecificOutput": {
                    "hookEventName": "PermissionRequest",
                    "decision": { "behavior": "allow" },
                },
            })
        );
        let no = decision(false);
        assert_eq!(no["hookSpecificOutput"]["decision"]["behavior"], "deny");
        assert!(no["hookSpecificOutput"]["decision"]["message"].is_string());
        // never a rule that would answer the next one too, never a changed input
        for answer in [decision(true), no] {
            let decision = answer["hookSpecificOutput"]["decision"]
                .as_object()
                .unwrap();
            assert!(
                !decision.contains_key("updatedPermissions")
                    && !decision.contains_key("updatedInput")
            );
        }
    }

    #[test]
    fn a_claimed_task_s_deny_rules_keep_it_from_the_keys_and_from_force_pushes() {
        let hosts = ["shoal.club".to_string()];
        let rules = guard_for(&hosts, false, false);
        assert_eq!(
            rules,
            [
                "Read(~/.config/shoal.club*/**)",
                "Read(~/.ssh/**)",
                "Read(~/.aws/**)",
                "Read(~/.config/gcloud/**)",
                "Bash(git push*--force*)",
                "Bash(git push* -f*)",
                "Bash(git push* +*)",
            ]
        );
        assert_eq!(
            claude_guard(&hosts, false),
            guard_for(&hosts, false, cfg!(windows))
        );
        // in the sandbox the task's own push reads the agent's key: those files are left out, the rest stays
        let sandboxed = guard_for(&hosts, true, false);
        assert_eq!(sandboxed, rules[1..]);

        // as JSON beside the hooks
        let added = with_claude_settings(
            vec!["do the job".into()],
            &[],
            Some(claude_hooks()),
            None,
            &rules,
            None,
        )
        .unwrap();
        let inline: serde_json::Value = serde_json::from_str(&added[1]).unwrap();
        assert_eq!(inline["permissions"], serde_json::json!({ "deny": rules }));
        assert!(inline["hooks"]["Stop"].is_array());

        // in a provider's own settings file, after the rules it already has; what it allows stays
        let dir = tempfile::tempdir().unwrap();
        let ours = dir.path().join("claude_glm.json");
        std::fs::write(
            &ours,
            r#"{"permissions":{"allow":["Bash(npm test)"],"deny":["Read(./.env)"]}}"#,
        )
        .unwrap();
        let args = vec![
            "--settings".to_string(),
            ours.to_string_lossy().into_owned(),
        ];
        with_claude_settings(
            args,
            std::slice::from_ref(&ours),
            Some(claude_hooks()),
            None,
            &rules,
            None,
        )
        .unwrap();
        let written: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&ours).unwrap()).unwrap();
        let deny = written["permissions"]["deny"].as_array().unwrap();
        assert_eq!(deny[0], "Read(./.env)");
        assert_eq!(
            deny[1..],
            rules
                .iter()
                .map(|r| serde_json::json!(r))
                .collect::<Vec<_>>()
        );
        assert_eq!(
            written["permissions"]["allow"],
            serde_json::json!(["Bash(npm test)"])
        );

        // a session of the person's own gets no rule
        let own = with_claude_settings(vec![], &[], Some(claude_hooks()), None, &[], None).unwrap();
        let inline: serde_json::Value = serde_json::from_str(&own[1]).unwrap();
        assert!(inline.get("permissions").is_none());
    }

    #[test]
    fn on_windows_the_same_keys_and_pushes_are_kept_from_the_powershell_tool() {
        let hosts = ["shoal.club".to_string(), "127.0.0.1:3000".to_string()];
        let rules = guard_for(&hosts, false, true);
        // a key's folder as the command names it there, with `_` for the port's `:`, and as the host
        for rule in [
            "Read(~/.config/127.0.0.1:3000*/**)",
            "Read(~/.config/127.0.0.1_3000*/**)",
            "PowerShell(*.config*127.0.0.1_3000*)",
            "PowerShell(*.config*shoal.club*)",
            "PowerShell(*.ssh*)",
            "PowerShell(*.aws*)",
            "PowerShell(*gcloud*)",
            "PowerShell(git push*--force*)",
            "PowerShell(git push* -f*)",
            "PowerShell(git push* +*)",
        ] {
            assert!(rules.iter().any(|r| r == rule), "{rule} in {rules:?}");
        }
        // the rules macOS has stay as they are
        for rule in guard_for(&hosts, false, false) {
            assert!(rules.contains(&rule), "{rule}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn the_token_s_header_file_is_the_person_s_alone() {
        use std::os::unix::fs::PermissionsExt;
        let id = format!("test-{}", uuid::Uuid::new_v4());
        let file = write_token_header(&id, "secret").unwrap();
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            "X-Shoal-Token: secret\n"
        );
        let mode = std::fs::metadata(&file).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
        let dir_mode = std::fs::metadata(file.parent().unwrap())
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(dir_mode & 0o777, 0o700);
        std::fs::remove_file(file).unwrap();
        assert!(
            !hook_command("done").contains("Token:"),
            "the token is not in the command"
        );
    }

    #[test]
    fn codex_is_told_to_notify_always_with_bare_values() {
        let args = codex_args();
        assert!(args.contains(&"tui.notification_condition=always".to_string()));
        assert!(!args.iter().any(|a| a.contains('"')));
    }

    #[tokio::test]
    async fn the_server_takes_a_report_only_with_the_terminal_s_token() {
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let into = seen.clone();
        let port = serve(
            Arc::new(move |id, token, activity| {
                let ok = id == "t1" && token == "secret";
                if ok {
                    into.lock().unwrap().push(activity);
                }
                ok
            }),
            Arc::new(|_, _, _| Asked::Left),
        )
        .await
        .unwrap();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let post = |path: &str, token: &str| {
            client
                .post(format!("http://127.0.0.1:{port}{path}"))
                .header("X-Shoal-Token", token.to_string())
                .send()
        };
        assert_eq!(
            post("/state/t1/waiting", "secret").await.unwrap().status(),
            204
        );
        assert_eq!(post("/state/t1/done", "guess").await.unwrap().status(), 403);
        assert_eq!(
            post("/state/t1/dancing", "secret").await.unwrap().status(),
            404
        );
        assert_eq!(*seen.lock().unwrap(), vec![Activity::Waiting]);
    }

    #[tokio::test]
    async fn the_server_hands_a_question_s_answer_back_as_the_decision_or_nothing() {
        // a stand-in for the sessions: `allow` and `deny` are answered so, `nobody` is never answered, `mine` is
        // not held at all
        let port = serve(
            Arc::new(|_, _, _| false),
            Arc::new(|id, token, asked| {
                if token != "secret" {
                    return Asked::Refused;
                }
                assert_eq!(asked["tool_name"], "Bash");
                Asked::Held(match id {
                    "allow" => Box::pin(async { Some(true) }),
                    "deny" => Box::pin(async { Some(false) }),
                    "gone" => Box::pin(async { None }),
                    "nobody" => Box::pin(std::future::pending()),
                    _ => return Asked::Left,
                })
            }),
        )
        .await
        .unwrap();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let ask = |id: &str, token: &str| {
            client
                .post(format!("http://127.0.0.1:{port}/ask/{id}"))
                .header("X-Shoal-Token", token.to_string())
                .body(r#"{"tool_name":"Bash","tool_input":{"command":"ls"}}"#)
                .send()
        };
        let said = |text: String| serde_json::from_str::<serde_json::Value>(&text).unwrap();
        let allowed = ask("allow", "secret").await.unwrap();
        assert_eq!(allowed.status(), 200);
        assert_eq!(said(allowed.text().await.unwrap()), decision(true));
        let denied = ask("deny", "secret").await.unwrap();
        assert_eq!(said(denied.text().await.unwrap()), decision(false));
        // nothing: not held, let go, or nobody came within HOLD (two seconds in the tests)
        for id in ["mine", "gone", "nobody"] {
            let nothing = ask(id, "secret").await.unwrap();
            assert_eq!(nothing.status(), 204, "{id}");
            assert!(nothing.text().await.unwrap().is_empty());
        }
        assert_eq!(ask("allow", "guess").await.unwrap().status(), 403);
    }

    #[tokio::test]
    async fn a_hook_that_goes_away_gives_its_question_up() {
        // set when the server lets go of the answer it was waiting for
        struct Gone(Arc<std::sync::atomic::AtomicBool>);
        impl Drop for Gone {
            fn drop(&mut self) {
                self.0.store(true, std::sync::atomic::Ordering::SeqCst);
            }
        }
        let gone = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = gone.clone();
        let port = serve(
            Arc::new(|_, _, _| false),
            Arc::new(move |_, _, _| {
                let held = Gone(flag.clone());
                Asked::Held(Box::pin(async move {
                    let _held = held;
                    std::future::pending().await
                }))
            }),
        )
        .await
        .unwrap();
        // Claude Code ends the hook (the person answered in the terminal): its request ends with it
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let asked = client
            .post(format!("http://127.0.0.1:{port}/ask/t1"))
            .timeout(Duration::from_millis(200))
            .body("{}")
            .send()
            .await;
        assert!(asked.is_err(), "the hook stopped waiting");
        for _ in 0..40 {
            if gone.load(std::sync::atomic::Ordering::SeqCst) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(
            gone.load(std::sync::atomic::Ordering::SeqCst),
            "long before HOLD is over"
        );
    }
}
