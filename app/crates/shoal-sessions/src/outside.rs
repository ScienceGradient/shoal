//! Sessions of Claude Code and Codex at work outside the workbench: in their desktop apps, an editor's extension, a
//! terminal of the person's own. Read from the clients' own session files (`~/.claude/projects`, `~/.codex/sessions`,
//! through the session manager's scan, which reads only each file's start and end and keeps what it read), not from
//! the processes: one Codex process of an app or an extension serves many sessions.
//!
//! A session counts as here when it was written within `WINDOW_MS`: its own file, or its subagents' (Claude Code
//! writes them beside it, under `<session>/subagents/`; Codex as sessions of their own that name their parent), as a
//! session waiting on its subagents writes nothing itself. Whether it is still in a turn (a tool or a subagent not
//! back yet, or the model at work) is read from the end of its file; whether it waits for the person to approve
//! something the files do not say. The sessions of the app's own terminals are left out by [`outside_only`], as the
//! page does (`src/shoal/outside.ts`).

use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::Value;

use crate::providers::{claude, codex};
use crate::SessionMeta;

/// A session counts as running while it was written within this long
pub const WINDOW_MS: i64 = 30 * 60 * 1000;
/// A Claude Code session's subagents are looked at only while its own file was written within this long
const SIDECAR_MS: i64 = 24 * 60 * 60 * 1000;
/// At most this many, the latest first
const MOST: usize = 20;
/// How much of a file's start is read for where the session runs
const HEAD_BYTES: u64 = 256 * 1024;
/// How much of a file's end is read for whether a turn is under way
const TAIL_BYTES: u64 = 256 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutsideSession {
    /// `claude` or `codex`
    pub app: String,
    /// The client's own session id, to continue it by
    pub session_id: String,
    pub title: Option<String>,
    pub cwd: Option<String>,
    /// When it, or one of its subagents, was last written, ms since the epoch
    pub last_active_at: i64,
    pub started_at: Option<i64>,
    /// Where it runs, as the client writes it: Claude Code's `entrypoint` (`cli`, `claude-desktop`, `claude-vscode`,
    /// `sdk-cli`, …), Codex's `originator` (`codex_cli_rs`, `codex_vscode`, `codex_exec`, …)
    pub origin: Option<String>,
    /// Still in a turn: a tool or a subagent not back yet, or the model answering. `None` when the end of its file
    /// does not say
    pub in_turn: Option<bool>,
    /// Its session file, for the page to read the record from (read only)
    pub source_path: String,
}

/// The sessions written within `WINDOW_MS` before `now`, the latest first
pub fn outside_sessions(now: i64) -> Vec<OutsideSession> {
    let (claude, codex) = std::thread::scope(|s| {
        let claude = s.spawn(claude::scan_sessions);
        let codex = s.spawn(codex::scan_sessions);
        (
            claude.join().unwrap_or_default(),
            codex.join().unwrap_or_default(),
        )
    });
    let children = codex_children(&codex::session_roots(), now);
    let mut found: Vec<OutsideSession> = claude
        .into_iter()
        .filter_map(|meta| {
            let path = PathBuf::from(meta.source_path.as_deref()?);
            let own = written_at(&path)?;
            let subagents = if now - own < SIDECAR_MS {
                newest_in(&path.with_extension(""), 3)
            } else {
                None
            };
            recent("claude", meta, own.max(subagents.unwrap_or(0)), now)
        })
        .chain(codex.into_iter().filter_map(|meta| {
            let own = written_at(Path::new(meta.source_path.as_deref()?))?;
            let subagents = children.get(&meta.session_id).copied().unwrap_or(0);
            recent("codex", meta, own.max(subagents), now)
        }))
        .collect();
    found.sort_by_key(|s| std::cmp::Reverse(s.last_active_at));
    found.truncate(MOST);
    found
}

/// The session, when it was written within the window: when, where it runs, and whether it is in a turn
fn recent(app: &str, meta: SessionMeta, written: i64, now: i64) -> Option<OutsideSession> {
    if now - written > WINDOW_MS {
        return None;
    }
    let path = PathBuf::from(meta.source_path.as_deref()?);
    Some(OutsideSession {
        app: app.to_string(),
        session_id: meta.session_id,
        title: meta.title.or(meta.summary),
        cwd: meta.project_dir,
        last_active_at: written,
        started_at: meta.created_at,
        origin: read_head(&path).and_then(|head| origin_in(app, &head)),
        in_turn: read_tail(&path).and_then(|tail| in_turn(app, &tail)),
        source_path: path.to_string_lossy().into_owned(),
    })
}

/// A terminal of the app, as far as telling its session from an outside one takes
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnTerminal {
    /// `claude` or `codex`
    pub app: String,
    /// The client's session id the terminal keeps: Claude Code's, chosen at launch, or the copy a continue made.
    /// Codex's is found later
    pub session: Option<String>,
    pub cwd: Option<String>,
    /// ms since the epoch
    pub started_at: i64,
}

/// A Codex session and a terminal of ours started this close, in one folder, are one
const SAME_START_MS: i64 = 2 * 60_000;

/// The sessions not of the app's own terminals: those whose id a terminal of ours keeps, and a Codex one started
/// with a terminal of ours in its folder
pub fn outside_only(found: Vec<OutsideSession>, terminals: &[OwnTerminal]) -> Vec<OutsideSession> {
    let known = |t: &&OwnTerminal| t.session.as_deref().is_some_and(|id| !id.is_empty());
    found
        .into_iter()
        .filter(|s| {
            let kept = terminals
                .iter()
                .filter(known)
                .any(|t| t.session.as_deref() == Some(s.session_id.as_str()));
            let started_with_ours = s.app == "codex"
                && s.started_at.is_some_and(|started| {
                    terminals.iter().any(|t| {
                        t.app == "codex"
                            && !known(&t)
                            && t.cwd.as_deref().is_some_and(|cwd| !cwd.is_empty())
                            && same_folder(t.cwd.as_deref(), s.cwd.as_deref(), cfg!(windows))
                            && (started - t.started_at).abs() < SAME_START_MS
                    })
                });
            !kept && !started_with_ours
        })
        .collect()
}

/// Whether two names are one folder. On Windows a folder is named with `\` or `/`, with or without the `\\?\` of a
/// resolved path, and in any case (Codex writes the folder it runs in as it was given, the app as it started it).
fn same_folder(a: Option<&str>, b: Option<&str>, windows: bool) -> bool {
    match (a, b) {
        (Some(a), Some(b)) if windows => {
            let plain = |p: &str| {
                p.strip_prefix(r"\\?\")
                    .unwrap_or(p)
                    .replace('/', "\\")
                    .trim_end_matches('\\')
                    .to_lowercase()
            };
            plain(a) == plain(b)
        }
        (a, b) => a == b,
    }
}

fn millis(time: SystemTime) -> Option<i64> {
    Some(time.duration_since(UNIX_EPOCH).ok()?.as_millis() as i64)
}

fn written_at(path: &Path) -> Option<i64> {
    millis(std::fs::metadata(path).ok()?.modified().ok()?)
}

/// The latest a file under `dir` was written, `depth` folders down at most: a Claude Code session's subagents and
/// the tool results it set aside
fn newest_in(dir: &Path, depth: u8) -> Option<i64> {
    let mut newest = None;
    for entry in std::fs::read_dir(dir).ok()?.flatten() {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let at = if kind.is_dir() {
            if depth == 0 {
                continue;
            }
            newest_in(&entry.path(), depth - 1)
        } else {
            entry
                .metadata()
                .ok()
                .and_then(|m| millis(m.modified().ok()?))
        };
        newest = newest.max(at);
    }
    newest
}

/// Codex subagents written within the window, as the latest one of each parent was written: a subagent is a session
/// file of its own whose first record names its parent (`source.subagent.thread_spawn.parent_thread_id`)
fn codex_children(roots: &[PathBuf], now: i64) -> HashMap<String, i64> {
    let mut latest: HashMap<String, i64> = HashMap::new();
    let mut files = Vec::new();
    for root in roots {
        collect_rollouts(root, &mut files, 4);
    }
    for path in files {
        let Some(at) = written_at(&path).filter(|at| now - at <= WINDOW_MS) else {
            continue;
        };
        let Some(parent) = first_line(&path).and_then(|line| codex_parent(&line)) else {
            continue;
        };
        let slot = latest.entry(parent).or_insert(at);
        *slot = (*slot).max(at);
    }
    latest
}

fn collect_rollouts(dir: &Path, files: &mut Vec<PathBuf>, depth: u8) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if depth > 0 {
                collect_rollouts(&path, files, depth - 1);
            }
        } else if path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.starts_with("rollout-") && n.ends_with(".jsonl"))
        {
            files.push(path);
        }
    }
}

/// The parent a Codex subagent's first record names
fn codex_parent(first: &str) -> Option<String> {
    let value: Value = serde_json::from_str(first).ok()?;
    let payload = value.get("payload")?;
    payload
        .pointer("/source/subagent/thread_spawn/parent_thread_id")
        .or_else(|| payload.get("parent_thread_id"))
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
}

fn first_line(path: &Path) -> Option<String> {
    let head = read_head(path)?;
    head.lines().next().map(str::to_string)
}

fn read_head(path: &Path) -> Option<String> {
    let mut head = Vec::new();
    File::open(path)
        .ok()?
        .take(HEAD_BYTES)
        .read_to_end(&mut head)
        .ok()?;
    Some(String::from_utf8_lossy(&head).into_owned())
}

/// The end of a file, from the first whole line in its last `TAIL_BYTES`
fn read_tail(path: &Path) -> Option<String> {
    let mut file = File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    let start = len.saturating_sub(TAIL_BYTES);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut buf = Vec::new();
    file.read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf).into_owned();
    Some(if start > 0 {
        text.split_once('\n')
            .map(|(_, rest)| rest.to_string())
            .unwrap_or_default()
    } else {
        text
    })
}

/// Whether the end of a session's file is in a turn. Claude Code: its last message is the model's with a tool call not
/// answered yet (a subagent is one), or the person's (a prompt, or a tool's result, the model at work on it); a
/// model's message without a tool call, or an interrupted request, ends the turn. Codex: a turn started
/// (`task_started`) and not yet complete (`task_complete`, `turn_aborted`).
fn in_turn(app: &str, tail: &str) -> Option<bool> {
    for line in tail.lines().rev() {
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if app == "claude" {
            let kind = value.get("type").and_then(Value::as_str);
            let content = value.pointer("/message/content");
            match kind {
                Some("assistant") => {
                    let calls_tool = content.and_then(Value::as_array).is_some_and(|blocks| {
                        blocks
                            .iter()
                            .any(|b| b.get("type").and_then(Value::as_str) == Some("tool_use"))
                    });
                    return Some(calls_tool);
                }
                Some("user") => {
                    let interrupted = match content {
                        Some(Value::String(text)) => text.starts_with("[Request interrupted"),
                        Some(Value::Array(blocks)) => blocks.iter().any(|b| {
                            b.get("text")
                                .and_then(Value::as_str)
                                .is_some_and(|t| t.starts_with("[Request interrupted"))
                        }),
                        _ => false,
                    };
                    return Some(!interrupted);
                }
                _ => continue,
            }
        }
        if value.get("type").and_then(Value::as_str) != Some("event_msg") {
            continue;
        }
        match value.pointer("/payload/type").and_then(Value::as_str) {
            Some("task_complete" | "turn_aborted") => return Some(false),
            Some("task_started") => return Some(true),
            _ => continue,
        }
    }
    None
}

/// Claude Code writes `entrypoint` on most lines; Codex writes `originator` in its first, `session_meta`
fn origin_in(app: &str, head: &str) -> Option<String> {
    head.lines()
        .filter(|line| match app {
            "claude" => line.contains("\"entrypoint\""),
            _ => line.contains("\"session_meta\""),
        })
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .find_map(|value| {
            let origin = match app {
                "claude" => value.get("entrypoint"),
                _ => value.pointer("/payload/originator"),
            };
            origin
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        })
}

/// The arguments that continue an outside session in a terminal of the workbench, as a copy of it (`fork`): the
/// original may still be open where it runs, and two clients writing one session would tangle it. Claude Code's copy
/// gets the id given, so the workbench can resume it later; Codex chooses its copy's id itself.
pub fn continue_words(app: &str, session: &str, copy: &str) -> Option<String> {
    let id_ok = !session.is_empty()
        && session
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if !id_ok {
        return None;
    }
    match app {
        "claude" => Some(format!(
            "--resume {session} --fork-session --session-id {copy}"
        )),
        "codex" => Some(format!("fork {session}")),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_windows_folder_is_the_same_however_it_is_written() {
        let same = |a: &str, b: &str| same_folder(Some(a), Some(b), true);
        assert!(same(
            r"C:\Users\Ada\Shoal\ada-tsp-41",
            "c:/users/ada/shoal/ada-tsp-41/"
        ));
        assert!(same(r"\\?\C:\Users\Ada\Shoal", r"C:\Users\Ada\Shoal"));
        assert!(!same(r"C:\Users\Ada\Shoal", r"C:\Users\Ada\Shoal2"));
        // elsewhere a folder's name is its own, case and all
        assert!(!same_folder(Some("/w/A"), Some("/w/a"), false));
        assert!(same_folder(Some("/w"), Some("/w"), false));
        assert!(!same_folder(None, Some("/w"), true));
    }

    #[test]
    fn where_a_session_runs_is_read_from_its_file() {
        let claude = concat!(
            r#"{"type":"queue-operation","sessionId":"a"}"#,
            "\n",
            r#"{"type":"attachment","entrypoint":"claude-desktop","cwd":"/w"}"#,
            "\n"
        );
        assert_eq!(
            origin_in("claude", claude).as_deref(),
            Some("claude-desktop")
        );
        let codex = concat!(
            r#"{"type":"session_meta","payload":{"id":"x","cwd":"/w","originator":"codex_vscode"}}"#,
            "\n",
            r#"{"type":"event_msg","payload":{}}"#
        );
        assert_eq!(origin_in("codex", codex).as_deref(), Some("codex_vscode"));
        assert_eq!(origin_in("claude", "not json\n"), None);
    }

    #[test]
    fn an_outside_session_is_continued_as_a_copy() {
        assert_eq!(
            continue_words("claude", "abc-1", "new-2").as_deref(),
            Some("--resume abc-1 --fork-session --session-id new-2")
        );
        assert_eq!(
            continue_words("codex", "019a-x", "").as_deref(),
            Some("fork 019a-x")
        );
        // nothing but an id goes on the command line
        assert_eq!(continue_words("claude", "a b; rm -rf ~", "n"), None);
        assert_eq!(continue_words("gemini", "abc", "n"), None);
    }

    #[test]
    fn leaves_out_those_of_the_app_s_own_terminals() {
        let outside = |app: &str, id: &str, cwd: &str, started: i64| OutsideSession {
            app: app.into(),
            session_id: id.into(),
            title: None,
            cwd: Some(cwd.into()),
            last_active_at: 1_000_000,
            started_at: Some(started),
            origin: None,
            in_turn: None,
            source_path: String::new(),
        };
        let terminal = |app: &str, session: Option<&str>| OwnTerminal {
            app: app.into(),
            session: session.map(str::to_string),
            cwd: Some("/w".into()),
            started_at: 900_000,
        };
        let found = vec![
            outside("claude", "ours", "/w", 900_000),
            outside("claude", "theirs", "/w", 900_000),
            // a Codex session started with a terminal of ours in its folder: Codex's id is not known yet, it is ours
            outside("codex", "codex-ours", "/w", 905_000),
            // in another folder, or long after: not ours
            outside("codex", "codex-there", "/elsewhere", 905_000),
            outside("codex", "codex-later", "/w", 900_000 + 10 * 60_000),
        ];
        let terminals = [terminal("claude", Some("ours")), terminal("codex", None)];
        let left: Vec<String> = outside_only(found, &terminals)
            .into_iter()
            .map(|s| s.session_id)
            .collect();
        assert_eq!(left, ["theirs", "codex-there", "codex-later"]);
    }

    #[test]
    fn only_sessions_written_lately_count() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s.jsonl");
        std::fs::write(&path, concat!(r#"{"entrypoint":"cli"}"#, "\n")).unwrap();
        let meta = SessionMeta {
            provider_id: "claude".into(),
            session_id: "s".into(),
            title: Some("Fix the build".into()),
            summary: None,
            project_dir: Some("/w".into()),
            created_at: Some(1),
            last_active_at: None,
            source_path: Some(path.to_string_lossy().into_owned()),
            resume_command: None,
        };
        let found = recent("claude", meta.clone(), 1_000, 1_000 + 60_000).unwrap();
        assert_eq!(found.title.as_deref(), Some("Fix the build"));
        assert_eq!(found.origin.as_deref(), Some("cli"));
        assert_eq!(found.last_active_at, 1_000);
        assert_eq!(found.source_path, path.to_string_lossy());
        assert!(recent("claude", meta, 1_000, 1_000 + WINDOW_MS + 1).is_none());
    }

    #[test]
    fn a_session_waiting_on_its_subagents_is_still_in_a_turn() {
        let line = |v: serde_json::Value| format!("{v}\n");
        // the model called a tool (a subagent is one) and nothing came back yet; metadata after it does not count
        let waiting = [
            line(serde_json::json!({"type":"user","message":{"content":"look into it"}})),
            line(serde_json::json!({"type":"assistant","message":{"content":[{"type":"tool_use","name":"Agent"}]}})),
            line(serde_json::json!({"type":"agent-name","agentName":"x"})),
        ]
        .concat();
        assert_eq!(in_turn("claude", &waiting), Some(true));
        // a tool's result is back: the model is at work on it
        let answered = format!(
            "{waiting}{}",
            line(serde_json::json!({"type":"user","message":{"content":[{"type":"tool_result"}]}}))
        );
        assert_eq!(in_turn("claude", &answered), Some(true));
        // the model answered without a tool: the turn is over, and so after an interrupted request
        let done = format!(
            "{answered}{}",
            line(
                serde_json::json!({"type":"assistant","message":{"content":[{"type":"text","text":"done"}]}})
            )
        );
        assert_eq!(in_turn("claude", &done), Some(false));
        let stopped = line(
            serde_json::json!({"type":"user","message":{"content":[{"type":"text","text":"[Request interrupted by user]"}]}}),
        );
        assert_eq!(in_turn("claude", &stopped), Some(false));
        assert_eq!(in_turn("claude", "not json\n"), None);
        // Codex: started and not complete
        let started =
            line(serde_json::json!({"type":"event_msg","payload":{"type":"task_started"}}));
        assert_eq!(in_turn("codex", &started), Some(true));
        let complete = format!(
            "{started}{}",
            line(serde_json::json!({"type":"event_msg","payload":{"type":"task_complete"}}))
        );
        assert_eq!(in_turn("codex", &complete), Some(false));
    }

    #[test]
    fn subagents_count_as_their_session_s_work() {
        let dir = tempfile::tempdir().unwrap();
        // Claude Code: written beside the session, under <session>/subagents/
        let sidecar = dir.path().join("abc");
        std::fs::create_dir_all(sidecar.join("subagents")).unwrap();
        std::fs::write(sidecar.join("subagents/agent-1.jsonl"), "{}").unwrap();
        assert!(newest_in(&sidecar, 3).is_some());
        assert_eq!(newest_in(&dir.path().join("none"), 3), None);
        // Codex: a session of its own that names its parent
        let child = r#"{"type":"session_meta","payload":{"id":"c","source":{"subagent":{"thread_spawn":{"parent_thread_id":"p-1"}}},"thread_source":"subagent"}}"#;
        assert_eq!(codex_parent(child).as_deref(), Some("p-1"));
        assert_eq!(
            codex_parent(r#"{"type":"session_meta","payload":{"id":"p-1","source":"vscode"}}"#),
            None
        );
        let day = dir.path().join("2026/11/14");
        std::fs::create_dir_all(&day).unwrap();
        std::fs::write(day.join("rollout-x-c.jsonl"), format!("{child}\n")).unwrap();
        let now = written_at(&day.join("rollout-x-c.jsonl")).unwrap();
        let children = codex_children(&[dir.path().to_path_buf()], now + 1_000);
        assert_eq!(children.get("p-1"), Some(&now));
        assert!(codex_children(&[dir.path().to_path_buf()], now + WINDOW_MS + 1).is_empty());
    }
}
