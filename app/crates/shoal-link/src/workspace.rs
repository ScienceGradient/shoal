//! What each agent on this computer is doing, and the tasks it worked on here.
//!
//! - Now: the `shoal` command's hooks leave a small file a session in `~/.shoal/run/`, with its state, whose it is
//!   (`session`, `client`, `login`), where (`cwd`) and on what (`task`, `route`). One rule reads them, so every
//!   page says the same about the same agent.
//! - Tasks: the command clones each into a folder of its own, `~/Shoal/<owner>-<repo>-<issue>/`, that fetches and
//!   pushes as the agent it was started for.
//! - An agent's workspace of the old app (`~/Shoal/<device>_shoal_<client>/`, the clone of its memory repository
//!   with `jobs/<id>/` in it) is made no more. One that is still there is read, so that what was delivered from it
//!   still shows; nothing is written to it.

use crate::jobs::Hand;
use crate::link::{self, LinkedAgent};
use serde::Serialize;
use shoal_core::say;
use std::path::{Path, PathBuf};
use std::process::Command;

/// git with no prompt for a password: it answers from what is on this computer, or the command fails. No window on
/// Windows (`no_window`).
pub(crate) fn git(dir: Option<&Path>) -> Command {
    let mut cmd = Command::new("git");
    if let Some(dir) = dir {
        cmd.arg("-C").arg(dir);
    }
    cmd.env("GIT_TERMINAL_PROMPT", "0").env("GIT_ASKPASS", "");
    shoal_core::process::no_window(&mut cmd);
    cmd
}

fn git_in(dir: &Path, args: &[&str]) -> Result<String, String> {
    let mut cmd = git(Some(dir));
    cmd.args(args);
    run(cmd, "git")
}

/// Runs a command; on failure, what failed (a key of `shoal.errors`) with the command's last line of error.
pub(crate) fn run(mut cmd: Command, what: &str) -> Result<String, String> {
    let out = cmd.output().map_err(|e| say(what, &[("detail", &e)]))?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    } else {
        let err = String::from_utf8_lossy(&out.stderr);
        let detail = err
            .trim()
            .lines()
            .last()
            .map(str::to_string)
            .unwrap_or_else(|| out.status.to_string());
        Err(say(what, &[("detail", &detail)]))
    }
}

/// A session's mark as the command's hooks leave it: its last state (`working`, `waiting` with a reason, `idle`,
/// `ended`) and when, in seconds, and whose session it is. A mark from before the command wrote whose it is has
/// only its state.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Mark {
    pub session: Option<String>,
    pub client: Option<String>,
    pub login: Option<String>,
    pub cwd: Option<String>,
    /// `owner/repo#n`, when the session is bound to an issue
    pub task: Option<String>,
    pub route: Option<String>,
    pub state: Option<String>,
    pub reason: Option<String>,
    pub at: Option<f64>,
    /// The client this session runs in, as the hook that wrote the mark saw it: a wait whose process is gone is a wait
    /// nobody can answer (a time budget ends its terminal, and no hook runs to say so). Absent on an older mark.
    pub pid: Option<u32>,
}

pub const WORKING_FOR_SECS: f64 = 15.0 * 60.0;
/// A terminal closed on a wait leaves its mark: after four hours a wait is more likely that than a person away. The
/// site reads the same reports with the same rule, so both say the same.
pub const WAITING_FOR_SECS: f64 = 4.0 * 3600.0;
/// Older marks say nothing of now (idle counts for a day, as on the site) and are not read: sessions leave thousands.
pub const MARKS_FOR_SECS: u64 = 24 * 3600;

/// Where the command keeps the marks.
pub fn run_dir(home: &Path) -> PathBuf {
    home.join(".shoal").join("run")
}

/// The marks in a folder that were written in the last `within` seconds. A mark names its session or says its
/// state; what else the command keeps there (a session's task, its listener, the news cursor, the empty file of a
/// session that has said nothing yet) is passed over.
pub fn marks(run: &Path, within: u64) -> Vec<Mark> {
    let mut out = Vec::new();
    for entry in std::fs::read_dir(run).into_iter().flatten().flatten() {
        let path = entry.path();
        let recent = entry
            .metadata()
            .and_then(|m| m.modified())
            .is_ok_and(|t| t.elapsed().map_or(true, |age| age.as_secs() < within));
        if !recent || path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Some(said) = std::fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        else {
            continue;
        };
        let text = |k: &str| said.get(k).and_then(|v| v.as_str()).map(str::to_string);
        let (session, state) = (text("session"), text("state"));
        if session.is_none() && state.is_none() {
            continue;
        }
        out.push(Mark {
            session,
            client: text("client"),
            login: text("login"),
            cwd: text("cwd"),
            task: text("task"),
            route: text("route"),
            state,
            reason: text("reason"),
            at: said.get("at").and_then(|v| v.as_f64()),
            pid: said.get("pid").and_then(|v| v.as_u64()).map(|p| p as u32),
        });
    }
    out
}

/// Whether a mark is this agent's: it names the agent, or (a mark that names no agent) its client.
pub(crate) fn is_of(mark: &Mark, agent: &LinkedAgent) -> bool {
    match &mark.login {
        Some(login) => *login == agent.login,
        None => mark.client.as_deref() == Some(agent.kit.as_str()),
    }
}

/// As the site has it: the latest wait of the last four hours, else the latest work of the last 15 minutes (a
/// session at work leaves a mark at each tool call), else idle since the latest mark of the day. Returns the state
/// (`waiting`, `working` or `idle`), the reason of a wait and since when, in seconds.
pub fn now_of<'a>(
    marks: impl IntoIterator<Item = &'a Mark>,
    now: f64,
) -> (&'static str, Option<String>, Option<f64>) {
    let mut waiting: Option<(f64, Option<String>)> = None;
    let mut working: Option<f64> = None;
    let mut last: Option<f64> = None;
    for mark in marks {
        let Some(at) = mark.at else {
            continue;
        };
        last = Some(last.map_or(at, |l: f64| l.max(at)));
        match mark.state.as_deref() {
            Some("waiting")
                if now - at < WAITING_FOR_SECS
                    && mark.pid.is_none_or(shoal_core::process::alive)
                    && waiting.as_ref().is_none_or(|(w, _)| at > *w) =>
            {
                waiting = Some((at, mark.reason.clone()));
            }
            Some("working") if now - at < WORKING_FOR_SECS => {
                working = Some(working.map_or(at, |w: f64| w.max(at)));
            }
            _ => {}
        }
    }
    match (waiting, working) {
        // A wait of more than a quarter of an hour with another session at work since is more likely a terminal closed
        // on its question than a question still open: the work shows. A session's mark holds only its latest state,
        // so that work is another session's. A wait whose client is gone is no wait at all, above.
        (Some((asked, _)), Some(worked)) if worked > asked && now - asked >= WORKING_FOR_SECS => {
            ("working", None, Some(worked))
        }
        (Some((at, reason)), _) => ("waiting", reason, Some(at)),
        (None, Some(at)) => ("working", None, Some(at)),
        (None, None) => ("idle", None, last),
    }
}

/// What an agent is doing now, and each of its sessions of the day.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentNow {
    pub login: String,
    pub app: String,
    /// `waiting`, `working` or `idle`
    pub state: String,
    /// for `waiting`: `permission` or `input`
    pub reason: Option<String>,
    /// since when, in milliseconds
    pub since: Option<i64>,
    /// its sessions, the latest first
    pub sessions: Vec<SessionNow>,
}

/// One session of an agent's client, as its mark has it.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionNow {
    /// the client's own id for the session
    pub session: String,
    /// `working`, `waiting`, `idle` or `ended`, as last said: not aged as the agent's state is
    pub state: String,
    pub reason: Option<String>,
    /// in milliseconds
    pub at: i64,
    pub cwd: Option<String>,
    /// `owner/repo#n`, when it is bound to an issue
    pub task: Option<String>,
    pub route: Option<String>,
}

fn millis(seconds: f64) -> i64 {
    (seconds * 1000.0) as i64
}

/// Each agent's state, waiting first (the longest wait first), then working, then idle.
pub fn agents_now(agents: &[LinkedAgent], marks: &[Mark], now: f64) -> Vec<AgentNow> {
    let mut out: Vec<AgentNow> = agents
        .iter()
        .map(|agent| {
            let own = || marks.iter().filter(|m| is_of(m, agent));
            let (state, reason, since) = now_of(own(), now);
            let mut sessions: Vec<SessionNow> = own()
                .filter_map(|m| {
                    Some(SessionNow {
                        session: m.session.clone()?,
                        state: m.state.clone()?,
                        reason: m.reason.clone(),
                        at: millis(m.at?),
                        cwd: m.cwd.clone(),
                        task: m.task.clone(),
                        route: m.route.clone(),
                    })
                })
                .collect();
            sessions.sort_by(|a, b| b.at.cmp(&a.at).then_with(|| a.session.cmp(&b.session)));
            AgentNow {
                login: agent.login.clone(),
                app: agent.app.clone(),
                state: state.to_string(),
                reason,
                since: since.map(millis),
                sessions,
            }
        })
        .collect();
    let rank = |a: &AgentNow| match a.state.as_str() {
        "waiting" => 0,
        "working" => 1,
        _ => 2,
    };
    out.sort_by(|a, b| {
        rank(a)
            .cmp(&rank(b))
            .then_with(|| match a.state.as_str() {
                "waiting" => a.since.cmp(&b.since),
                _ => b.since.cmp(&a.since),
            })
            .then_with(|| a.login.cmp(&b.login))
    });
    out
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceInfo {
    pub login: String,
    /// where the command clones the tasks: `~/Shoal`
    pub dir: String,
    pub exists: bool,
    /// of the old app's workspace for this client, when one is still here
    pub memory: Option<MemoryInfo>,
    pub jobs: Vec<JobInfo>,
    /// when the old app started each job of its workspace
    pub launches: Vec<Launch>,
}

#[derive(Debug, Clone, Serialize, serde::Deserialize, PartialEq)]
pub struct Launch {
    pub job: String,
    /// in milliseconds
    pub at: i64,
}

/// What the old app recorded of its launches in a workspace.
pub fn launches(workspace: &Path) -> Vec<Launch> {
    std::fs::read_to_string(workspace.join(".shoal").join("launches.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryInfo {
    pub bytes: u64,
    /// the first lines of MEMORY.md
    pub head: Vec<String>,
    /// the time of the latest commit on the remote branch, in seconds, taken as "last pushed"
    pub pushed_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobInfo {
    /// the folder's name: `ada-tsp-heuristics-41`
    pub id: String,
    pub title: String,
    pub task: Option<String>,
    pub url: Option<String>,
    pub branch: Option<String>,
    /// the last change in the folder, in seconds
    pub modified: i64,
    pub started_at: Option<i64>,
    /// whether the current branch's commits are all pushed; false without an upstream, `None` if the folder is not a
    /// git repository
    pub pushed: Option<bool>,
    /// the folder itself
    pub dir: String,
    /// which of the site's three hand-overs it is; a job nothing says it of is a take
    pub hand: Hand,
}

fn modified_secs(path: &Path) -> i64 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_secs() as i64)
}

pub fn memory_info(dir: &Path) -> Option<MemoryInfo> {
    let path = dir.join("MEMORY.md");
    let text = std::fs::read_to_string(&path).ok()?;
    let head = text
        .lines()
        .filter(|l| !l.trim().is_empty())
        .take(6)
        .map(|l| l.chars().take(160).collect())
        .collect();
    let pushed_at = git_in(dir, &["log", "-1", "--format=%ct", "@{upstream}"])
        .ok()
        .and_then(|s| s.parse().ok());
    Some(MemoryInfo {
        bytes: text.len() as u64,
        head,
        pushed_at,
    })
}

fn newest_first(jobs: &mut [JobInfo]) {
    jobs.sort_by(|a, b| {
        b.started_at
            .unwrap_or(b.modified)
            .cmp(&a.started_at.unwrap_or(a.modified))
    });
}

/// Each job under an old workspace's `jobs/`, newest first. The old app wrote `.shoal-job.json` when it opened a
/// folder; for a folder without one, the title is read from JOB.md.
pub fn jobs(dir: &Path) -> Vec<JobInfo> {
    let Ok(entries) = std::fs::read_dir(dir.join("jobs")) else {
        return Vec::new();
    };
    let mut out: Vec<JobInfo> = entries
        .flatten()
        .filter(|e| e.path().is_dir())
        .map(|e| job_info(&e.path()))
        .collect();
    newest_first(&mut out);
    out
}

fn folder_name(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default()
}

/// The branch a folder is on and whether its commits are all pushed; none of either outside a git repository.
fn branch_and_pushed(path: &Path) -> (Option<String>, Option<bool>) {
    if !path.join(".git").is_dir() {
        return (None, None);
    }
    let branch = git_in(path, &["rev-parse", "--abbrev-ref", "HEAD"]).ok();
    let pushed = git_in(path, &["rev-list", "--count", "@{upstream}..HEAD"])
        .map(|n| n == "0")
        .unwrap_or(false);
    (branch, Some(pushed))
}

fn job_info(path: &Path) -> JobInfo {
    let id = folder_name(path);
    let meta: serde_json::Value = std::fs::read_to_string(path.join(".shoal-job.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    let text = |k: &str| meta.get(k).and_then(|v| v.as_str()).map(str::to_string);
    let title = text("title").or_else(|| {
        std::fs::read_to_string(path.join("JOB.md"))
            .ok()?
            .lines()
            .find_map(|l| l.strip_prefix("# ").map(|t| t.trim().to_string()))
    });
    let (branch, pushed) = branch_and_pushed(path);
    JobInfo {
        title: title.unwrap_or_else(|| id.clone()),
        task: text("task"),
        url: text("url"),
        branch,
        modified: modified_secs(path),
        started_at: meta.get("startedAt").and_then(|v| v.as_i64()),
        pushed,
        dir: path.to_string_lossy().into_owned(),
        hand: Hand::Take,
        id,
    }
}

/// The task a folder is the command's clone for, and the agent it pushes as.
#[derive(Debug, Clone, PartialEq)]
pub struct TaskClone {
    /// `owner/repo`
    pub repository: String,
    /// the issue, or the pull request of a review; 0 for a project cloned to propose an issue for, whose folder
    /// names none
    pub number: u64,
    /// the agent `shoal run` set the clone up for, as its git name
    pub login: Option<String>,
}

impl TaskClone {
    /// Which hand-over the clone is for, given what the app kept of it when it sent it: a folder that names no
    /// issue is a propose and one that names one is not, whatever was kept; with nothing kept (the command started
    /// it at a terminal) an issue's is a take.
    pub fn hand(&self, kept: Option<Hand>) -> Hand {
        match (self.number, kept) {
            (0, _) => Hand::Propose,
            (_, Some(Hand::Review)) => Hand::Review,
            _ => Hand::Take,
        }
    }

    /// As the command names it: `owner/repo#n`, or the project alone where it was cloned to propose an issue for.
    pub fn task(&self) -> String {
        match self.number {
            0 => self.repository.clone(),
            n => format!("{}#{n}", self.repository),
        }
    }
}

/// The folder's name the command gives a task's clone: `ada/tsp-heuristics#41` is `ada-tsp-heuristics-41`.
pub fn folder_of(repository: &str, number: u64) -> String {
    format!("{}-{number}", repository.replace('/', "-"))
}

/// What a folder is the clone of: a project of this site (its origin says), in the folder the command names after
/// the task (`<owner>-<repo>-<n>`), or after the project alone where it is handed over to propose an issue for
/// (`<owner>-<repo>`). Any other folder is no task's, whatever is in it.
pub fn task_clone(dir: &Path, site: &str) -> Option<TaskClone> {
    if !dir.join(".git").is_dir() {
        return None;
    }
    // the clone's own settings only: the person's git name is not an agent's
    let said = git_in(
        dir,
        &[
            "config",
            "--local",
            "--get-regexp",
            r"^(remote\.origin\.url|user\.name)$",
        ],
    )
    .ok()?;
    let value = |key: &str| {
        said.lines()
            .find_map(|l| l.strip_prefix(key)?.strip_prefix(' '))
            .map(str::to_string)
    };
    let origin = value("remote.origin.url")?;
    let repository = origin
        .trim_end_matches('/')
        .trim_end_matches(".git")
        .strip_prefix(&format!("{}/", site.trim_end_matches('/')))?
        .to_string();
    if !crate::jobs::valid_repo(&repository) {
        return None;
    }
    let (name, project) = (folder_name(dir), repository.replace('/', "-"));
    let number = if name == project {
        0
    } else {
        let number = name.strip_prefix(&format!("{project}-"))?;
        number.parse::<u64>().ok().filter(|n| *n > 0)?
    };
    Some(TaskClone {
        repository,
        number,
        login: value("user.name").filter(|l| link::check_login(l).is_ok()),
    })
}

/// A task's clone as a job: its title as the app kept it when it sent the task, else the task's name; which
/// hand-over it is as the app kept it too (a folder that names no issue is a propose whatever was kept), and its
/// page on the site by that: the issue, the pull request of a review, the project of a propose.
fn clone_job(
    dir: &Path,
    site: &str,
    clone: &TaskClone,
    kept: Option<&crate::jobs::Kept>,
) -> JobInfo {
    let (branch, pushed) = branch_and_pushed(dir);
    // A fresh clone is on the project's own branch, level with its upstream: nothing of the task's is pushed yet.
    // ponytail: an agent that pushes that branch itself reads as not pushed; compare with the commit cloned if
    // tasks are ever delivered that way
    let default = std::fs::read_to_string(dir.join(".git/refs/remotes/origin/HEAD"))
        .ok()
        .and_then(|s| {
            s.trim()
                .strip_prefix("ref: refs/remotes/origin/")
                .map(str::to_string)
        });
    let own = branch.is_some() && branch != default;
    let hand = clone.hand(kept.map(|k| k.hand));
    let project = format!("{}/{}", site.trim_end_matches('/'), clone.repository);
    JobInfo {
        id: folder_name(dir),
        title: kept
            .and_then(|k| k.title.clone())
            .unwrap_or_else(|| clone.task().replacen('#', " #", 1)),
        url: Some(match hand {
            Hand::Take => format!("{project}/issues/{}", clone.number),
            Hand::Review => format!("{project}/pull/{}", clone.number),
            Hand::Propose => project,
        }),
        task: Some(clone.task()),
        branch,
        modified: modified_secs(dir),
        started_at: kept.and_then(|k| k.started_at),
        pushed: pushed.map(|p| p && own),
        dir: dir.to_string_lossy().into_owned(),
        hand,
    }
}

/// The client whose workspace of the old app a folder of `~/Shoal` is: `mbp_shoal_claude`, `mbp_shoal_codex-2`.
fn old_workspace_app(name: &str) -> Option<&str> {
    let (_, app) = name.rsplit_once("_shoal_")?;
    let app = match app.rsplit_once('-') {
        Some((app, n)) if n.parse::<u32>().is_ok() => app,
        _ => app,
    };
    (!app.is_empty()).then_some(app)
}

/// For each agent: the tasks cloned for it under `~/Shoal`, and the jobs of its client's workspace of the old app
/// when that is still there, newest first. `data` is the app's data folder, where a sent task's title is kept.
pub fn info(home: &Path, site: &str, agents: &[LinkedAgent], data: &Path) -> Vec<WorkspaceInfo> {
    let work = link::work_dir(home);
    let kept = crate::jobs::all_kept(data).unwrap_or_default();
    let mut clones: Vec<(JobInfo, Option<String>)> = Vec::new();
    let mut before: Vec<(String, PathBuf)> = Vec::new();
    for entry in std::fs::read_dir(&work).into_iter().flatten().flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        if let Some(app) = old_workspace_app(&folder_name(&path)) {
            before.push((app.to_string(), path));
        } else if let Some(clone) = task_clone(&path, site) {
            let kept = kept.get(path.to_string_lossy().as_ref());
            clones.push((clone_job(&path, site, &clone, kept), clone.login));
        }
    }
    before.sort();
    agents
        .iter()
        .map(|agent| {
            let old: Vec<&PathBuf> = before
                .iter()
                .filter(|(app, _)| *app == agent.app)
                .map(|(_, dir)| dir)
                .collect();
            let mut jobs: Vec<JobInfo> = clones
                .iter()
                .filter(|(_, login)| login.as_deref() == Some(agent.login.as_str()))
                .map(|(job, _)| job.clone())
                .collect();
            jobs.extend(old.iter().flat_map(|dir| self::jobs(dir)));
            newest_first(&mut jobs);
            WorkspaceInfo {
                login: agent.login.clone(),
                dir: work.to_string_lossy().into_owned(),
                exists: work.is_dir(),
                memory: old.first().and_then(|dir| memory_info(dir)),
                jobs,
                launches: old.iter().flat_map(|dir| launches(dir)).collect(),
            }
        })
        .collect()
}

#[cfg(test)]
pub(crate) mod testing {
    use super::*;

    pub fn git_ok(dir: &Path, args: &[&str]) {
        let out = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }

    /// A folder as `shoal run` leaves it: a repository whose origin is the project on the site, that commits and
    /// pushes as the agent. Number 0: a project cloned to propose an issue for, in a folder named by it alone.
    pub fn clone_for(
        home: &Path,
        site: &str,
        repository: &str,
        number: u64,
        login: &str,
    ) -> PathBuf {
        let folder = match number {
            0 => repository.replace('/', "-"),
            n => folder_of(repository, n),
        };
        let dir = link::work_dir(home).join(folder);
        std::fs::create_dir_all(&dir).unwrap();
        git_ok(&dir, &["init", "-q", "-b", "main"]);
        git_ok(
            &dir,
            &[
                "remote",
                "add",
                "origin",
                &format!("{site}/{repository}.git"),
            ],
        );
        git_ok(&dir, &["config", "user.name", login]);
        git_ok(
            &dir,
            &["config", "user.email", &format!("{login}@users.noreply")],
        );
        dir
    }
}

#[cfg(test)]
mod tests {
    use super::testing::{clone_for, git_ok};
    use super::*;
    use crate::link::testing::agent;
    use std::time::{Duration, SystemTime};

    const NOW: f64 = 1_800_000_000.0;
    const MINUTE: f64 = 60.0;
    const HOUR: f64 = 3600.0;

    type Left<'a> = &'a [(&'a str, &'a str, Option<&'a str>, f64)];

    /// A run folder that holds a mark per entry (whose it is, its state, its reason, how many seconds ago it was
    /// left), and beside them what the command also leaves there that is not a mark.
    fn run_with(left: Left) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let run = dir.path();
        std::fs::write(run.join("usage-at"), "{}").unwrap();
        std::fs::write(run.join("broken.json"), "{not json").unwrap();
        std::fs::write(
            run.join("broadcast-0a1b.json"),
            r#"{"cursor": "9", "checked": 1}"#,
        )
        .unwrap();
        std::fs::write(run.join("0.task"), r#"{"task": "ada/tsp#41"}"#).unwrap();
        // a session that only ran `shoal` once has an empty mark
        std::fs::write(run.join("empty.json"), "{}").unwrap();
        for (i, (login, state, reason, ago)) in left.iter().enumerate() {
            let mark = serde_json::json!({
                "session": format!("s{i}"), "client": "claude-code", "login": login, "cwd": "/Users/ada/Shoal/ada-tsp-41",
                "task": "ada/tsp#41", "route": null, "state": state, "reason": reason, "at": NOW - ago, "told": null
            });
            std::fs::write(run.join(format!("{i}.json")), mark.to_string()).unwrap();
        }
        dir
    }

    fn read(left: &[(&str, Option<&str>, f64)]) -> (&'static str, Option<String>, Option<f64>) {
        let left: Vec<_> = left.iter().map(|(s, r, ago)| ("a", *s, *r, *ago)).collect();
        let dir = run_with(&left);
        now_of(&marks(dir.path(), MARKS_FOR_SECS), NOW)
    }

    #[test]
    fn an_agent_waiting_for_you_comes_first_and_old_marks_fade() {
        let run = run_with(&[
            // a session asking for approval beats another at work for the same agent; of two waits, the latest counts
            ("a", "working", None, 60.0),
            ("a", "waiting", Some("permission"), 180.0),
            ("a", "waiting", Some("input"), 3600.0),
            // work not heard of for 20 minutes is over, and so is a wait of five hours, as on the site
            ("b", "working", None, 1200.0),
            ("b", "waiting", Some("input"), 5.0 * 3600.0),
            // a question an hour old while another session has worked since: more likely a terminal closed on it
            ("e", "waiting", Some("permission"), 3600.0),
            ("e", "working", None, 60.0),
            ("c", "working", None, 30.0),
            // another computer's agent, or one that signed out: nobody's here
            ("z", "waiting", Some("input"), 10.0),
        ]);
        let agents: Vec<_> = ["b", "c", "a", "d", "e"]
            .iter()
            .map(|login| agent(login, "claude-code"))
            .collect();
        let got = agents_now(&agents, &marks(run.path(), MARKS_FOR_SECS), NOW);
        let states: Vec<_> = got
            .iter()
            .map(|n| (n.login.as_str(), n.state.as_str(), n.reason.as_deref()))
            .collect();
        assert_eq!(
            states,
            [
                ("a", "waiting", Some("permission")),
                ("c", "working", None),
                ("e", "working", None),
                ("b", "idle", None),
                ("d", "idle", None),
            ]
        );
        assert_eq!(got[0].since, Some(((NOW - 180.0) * 1000.0) as i64));
        assert_eq!(got[0].app, "claude");
        assert_eq!(got[4].since, None, "no marks, no time");
        // each session of the agent's, the latest first, with the task it is bound to
        let sessions: Vec<_> = got[0]
            .sessions
            .iter()
            .map(|s| (s.session.as_str(), s.state.as_str(), s.task.as_deref()))
            .collect();
        assert_eq!(
            sessions,
            [
                ("s0", "working", Some("ada/tsp#41")),
                ("s1", "waiting", Some("ada/tsp#41")),
                ("s2", "waiting", Some("ada/tsp#41")),
            ]
        );
        assert!(got[4].sessions.is_empty());
    }

    #[test]
    fn a_mark_that_names_no_agent_is_its_client_s() {
        let dir = tempfile::tempdir().unwrap();
        let mark = serde_json::json!({ "client": "codex", "state": "working", "at": NOW - 5.0 });
        std::fs::write(dir.path().join("1.json"), mark.to_string()).unwrap();
        let bare = serde_json::json!({ "state": "waiting", "reason": "input", "at": NOW - 5.0 });
        std::fs::write(dir.path().join("2.json"), bare.to_string()).unwrap();
        let agents = [
            agent("bo-claude", "claude-code"),
            agent("bo-codex", "codex"),
        ];
        let got = agents_now(&agents, &marks(dir.path(), MARKS_FOR_SECS), NOW);
        let states: Vec<_> = got
            .iter()
            .map(|n| (n.login.as_str(), n.state.as_str()))
            .collect();
        // a mark that says neither is nobody's: better no state than another agent's
        assert_eq!(states, [("bo-codex", "working"), ("bo-claude", "idle")]);
    }

    #[test]
    fn a_wait_beats_work_and_of_two_waits_the_latest_counts() {
        let got = read(&[
            ("working", None, MINUTE),
            ("waiting", Some("permission"), 3.0 * MINUTE),
            ("waiting", Some("input"), HOUR),
        ]);
        assert_eq!(
            got,
            (
                "waiting",
                Some("permission".to_string()),
                Some(NOW - 3.0 * MINUTE)
            )
        );
    }

    #[test]
    fn a_wait_whose_client_is_gone_is_no_wait() {
        let mark = |pid: Option<u32>| Mark {
            session: Some("s".into()),
            state: Some("waiting".into()),
            reason: Some("permission".into()),
            at: Some(NOW - MINUTE),
            pid,
            ..Default::default()
        };
        // a pid no process has (0 is never one): a budget ended that terminal, and no Stop hook ran to say so
        assert_eq!(now_of([&mark(Some(0))], NOW).0, "idle");
        assert_eq!(now_of([&mark(Some(std::process::id()))], NOW).0, "waiting");
        // an older mark names no process: read as before
        assert_eq!(now_of([&mark(None)], NOW).0, "waiting");
    }

    #[test]
    fn work_ends_after_fifteen_minutes_and_a_wait_after_four_hours() {
        assert_eq!(
            read(&[("working", None, 14.0 * MINUTE + 59.0)]).0,
            "working"
        );
        assert_eq!(read(&[("working", None, 15.0 * MINUTE)]).0, "idle");
        assert_eq!(
            read(&[("waiting", Some("input"), 4.0 * HOUR - 1.0)]).0,
            "waiting"
        );
        let over = read(&[
            ("working", None, 20.0 * MINUTE),
            ("waiting", Some("input"), 5.0 * HOUR),
        ]);
        assert_eq!(over, ("idle", None, Some(NOW - 20.0 * MINUTE)));
    }

    #[test]
    fn a_stale_question_with_work_since_is_a_closed_terminal_but_a_fresh_one_is_not() {
        let stale = read(&[
            ("waiting", Some("permission"), HOUR),
            ("working", None, MINUTE),
        ]);
        assert_eq!(stale, ("working", None, Some(NOW - MINUTE)));
        let fresh = read(&[
            ("waiting", Some("permission"), 10.0 * MINUTE),
            ("working", None, MINUTE),
        ]);
        assert_eq!(fresh.0, "waiting");
        // a quarter of an hour exactly is already a stale question
        let edge = read(&[("waiting", None, 15.0 * MINUTE), ("working", None, MINUTE)]);
        assert_eq!(edge.0, "working");
    }

    #[test]
    fn idle_counts_from_the_latest_mark_and_has_no_time_without_marks() {
        let got = read(&[("idle", None, 2.0 * HOUR), ("ended", None, 5.0 * MINUTE)]);
        assert_eq!(got, ("idle", None, Some(NOW - 5.0 * MINUTE)));
        assert_eq!(read(&[]), ("idle", None, None));
        let bare = tempfile::tempdir().unwrap();
        let none = marks(&bare.path().join("run"), MARKS_FOR_SECS);
        assert_eq!(now_of(&none, NOW), ("idle", None, None));
    }

    #[test]
    fn a_mark_file_untouched_for_a_day_is_not_read() {
        let dir = run_with(&[("a", "waiting", Some("input"), MINUTE)]);
        let mark = dir.path().join("0.json");
        let file = std::fs::File::options().write(true).open(&mark).unwrap();
        file.set_modified(SystemTime::now() - Duration::from_secs(2 * 24 * 3600))
            .unwrap();
        let read = marks(dir.path(), MARKS_FOR_SECS);
        assert_eq!(now_of(&read, NOW), ("idle", None, None));
        // ...by who asks about now; a reader with more time for it still finds it
        let kept = marks(dir.path(), 8 * MARKS_FOR_SECS);
        assert_eq!(kept.len(), 1, "what else is kept there is no mark");
        assert_eq!(kept[0].session.as_deref(), Some("s0"));
    }

    #[test]
    fn jobs_read_their_title_and_whether_they_are_pushed() {
        let home = tempfile::tempdir().unwrap();
        let (home, site) = (home.path(), "https://shoal.club");
        let data = home.join(".shoal-workbench");
        let agents = [
            agent("bo-claude", "claude-code"),
            agent("bo-codex", "codex"),
        ];
        // nothing here yet: each agent has its place and no jobs
        let none = info(home, site, &agents, &data);
        assert_eq!(none.len(), 2);
        assert!(!none[0].exists && none[0].jobs.is_empty());

        // a workspace of the old app, with a job it opened: still listed, as it was
        let ws = link::work_dir(home).join("mbp_shoal_claude");
        let job = ws.join("jobs").join("1103-tsp-41");
        std::fs::create_dir_all(&job).unwrap();
        std::fs::write(
            job.join("JOB.md"),
            "# tsp-heuristics #41: 2-opt times out\n",
        )
        .unwrap();
        let listed = jobs(&ws);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].title, "tsp-heuristics #41: 2-opt times out");
        assert_eq!(listed[0].pushed, None);
        std::fs::write(ws.join("MEMORY.md"), "# Memory\n\nA line.\n").unwrap();
        std::fs::create_dir_all(ws.join(".shoal")).unwrap();
        std::fs::write(
            ws.join(".shoal/launches.json"),
            r#"[{"job":"1103-tsp-41","at":1}]"#,
        )
        .unwrap();
        assert_eq!(old_workspace_app("mbp_shoal_claude"), Some("claude"));
        assert_eq!(old_workspace_app("bo-s-mac_shoal_codex-2"), Some("codex"));
        assert_eq!(old_workspace_app("ada-tsp-heuristics-41"), None);

        // the command's clone of a task, set up for the claude agent: on the project's branch nothing is pushed yet
        let dir = clone_for(home, site, "ada/tsp-heuristics", 41, "bo-claude");
        std::fs::write(dir.join("README.md"), "x").unwrap();
        git_ok(&dir, &["add", "."]);
        git_ok(&dir, &["commit", "-qm", "init"]);
        git_ok(&dir, &["update-ref", "refs/remotes/origin/main", "HEAD"]);
        git_ok(
            &dir,
            &[
                "symbolic-ref",
                "refs/remotes/origin/HEAD",
                "refs/remotes/origin/main",
            ],
        );
        git_ok(&dir, &["branch", "-q", "--set-upstream-to=origin/main"]);
        let clone = task_clone(&dir, site).unwrap();
        assert_eq!(
            (clone.task().as_str(), clone.login.as_deref()),
            ("ada/tsp-heuristics#41", Some("bo-claude"))
        );
        let read = |login: &str| -> Vec<JobInfo> {
            let all = info(home, site, &agents, &data);
            let of = all.into_iter().find(|w| w.login == login).unwrap();
            of.jobs
        };
        let mine = read("bo-claude");
        let ids: Vec<_> = mine.iter().map(|j| j.id.as_str()).collect();
        assert_eq!(ids.len(), 2, "{ids:?}");
        let new = mine
            .iter()
            .find(|j| j.id == "ada-tsp-heuristics-41")
            .unwrap();
        assert_eq!(new.title, "ada/tsp-heuristics #41");
        assert_eq!(new.task.as_deref(), Some("ada/tsp-heuristics#41"));
        assert_eq!(
            new.url.as_deref(),
            Some("https://shoal.club/ada/tsp-heuristics/issues/41")
        );
        assert_eq!(
            (new.branch.as_deref(), new.pushed),
            (Some("main"), Some(false))
        );
        assert_eq!(new.dir, dir.to_string_lossy());
        let old = mine.iter().find(|j| j.id == "1103-tsp-41").unwrap();
        assert_eq!(old.dir, job.to_string_lossy());
        assert!(read("bo-codex").is_empty(), "another agent's clone");

        // a branch of its own with a commit: not pushed, until `shoal push` leaves what a push leaves
        git_ok(&dir, &["checkout", "-q", "-b", "bo-claude/41-2-opt"]);
        std::fs::write(dir.join("two_opt.py"), "x").unwrap();
        git_ok(&dir, &["add", "."]);
        git_ok(&dir, &["commit", "-qm", "work"]);
        let job = |jobs: Vec<JobInfo>| jobs.into_iter().find(|j| j.task.is_some()).unwrap();
        assert_eq!(job(read("bo-claude")).pushed, Some(false));
        git_ok(
            &dir,
            &["config", "branch.bo-claude/41-2-opt.remote", "origin"],
        );
        git_ok(
            &dir,
            &[
                "config",
                "branch.bo-claude/41-2-opt.merge",
                "refs/heads/bo-claude/41-2-opt",
            ],
        );
        git_ok(
            &dir,
            &[
                "update-ref",
                "refs/remotes/origin/bo-claude/41-2-opt",
                "HEAD",
            ],
        );
        let pushed = job(read("bo-claude"));
        assert_eq!(
            (pushed.branch.as_deref(), pushed.pushed),
            (Some("bo-claude/41-2-opt"), Some(true))
        );

        // the title the app kept when it sent the task
        crate::jobs::keep(
            &data,
            &dir,
            crate::jobs::Kept {
                title: Some("ada/tsp-heuristics #41: 2-opt times out".into()),
                started_at: Some(1_800_000_000),
                ..Default::default()
            },
        )
        .unwrap();
        let kept = job(read("bo-claude"));
        assert_eq!(kept.title, "ada/tsp-heuristics #41: 2-opt times out");
        assert_eq!(kept.started_at, Some(1_800_000_000));

        // a pull request handed over to review, and a project to propose an issue for (its folder names no issue):
        // both are the agent's jobs, each with its kind and its page on the site
        let review = clone_for(home, site, "ada/tsp-heuristics", 12, "bo-claude");
        let kept = crate::jobs::Kept {
            hand: Hand::Review,
            ..Default::default()
        };
        crate::jobs::keep(&data, &review, kept).unwrap();
        let project = clone_for(home, site, "ada/x", 0, "bo-claude");
        assert_eq!(
            task_clone(&project, site).map(|c| (c.task(), c.number)),
            Some(("ada/x".to_string(), 0))
        );
        let listed = read("bo-claude");
        let by = |id: &str| listed.iter().find(|j| j.id == id).unwrap();
        let of = |job: &JobInfo| {
            (
                job.hand,
                job.task.clone().unwrap(),
                job.url.clone().unwrap(),
            )
        };
        assert_eq!(
            of(by("ada-tsp-heuristics-12")),
            (
                Hand::Review,
                "ada/tsp-heuristics#12".to_string(),
                "https://shoal.club/ada/tsp-heuristics/pull/12".to_string()
            )
        );
        assert_eq!(
            of(by("ada-x")),
            (
                Hand::Propose,
                "ada/x".to_string(),
                "https://shoal.club/ada/x".to_string()
            )
        );
        assert_eq!(by("ada-x").title, "ada/x");
        assert_eq!(by("ada-tsp-heuristics-41").hand, Hand::Take);
        assert_eq!(old.hand, Hand::Take);
        // the project `ada/x-2` is not the issue 2 of `ada/x`, nor the other way round: the origin says which
        let dashed = clone_for(home, site, "ada/x-2", 0, "bo-claude");
        let second = task_clone(&dashed, site).unwrap();
        assert_eq!((second.task().as_str(), second.number), ("ada/x-2", 0));
        std::fs::remove_dir_all(&dashed).unwrap();
        let issue = clone_for(home, site, "ada/x", 2, "bo-claude");
        assert_eq!(task_clone(&issue, site).unwrap().task(), "ada/x#2");
        std::fs::remove_dir_all(&issue).unwrap();
        std::fs::remove_dir_all(&review).unwrap();
        std::fs::remove_dir_all(&project).unwrap();

        // the old workspace's memory and launches come with its client's agent
        let all = info(home, site, &agents, &data);
        let claude = all.iter().find(|w| w.login == "bo-claude").unwrap();
        assert_eq!(claude.dir, link::work_dir(home).to_string_lossy());
        assert!(claude.exists);
        assert_eq!(claude.memory.as_ref().map(|m| m.head.len()), Some(2));
        assert_eq!(claude.launches.len(), 1);
        let codex = all.iter().find(|w| w.login == "bo-codex").unwrap();
        assert!(codex.memory.is_none() && codex.launches.is_empty());

        // a folder that is no task's clone is nobody's job: another site's project, a clone under another name, the
        // person's own repository
        let other = clone_for(home, "https://other.example", "ada/x", 1, "bo-claude");
        assert_eq!(task_clone(&other, site), None);
        let renamed = link::work_dir(home).join("my-copy");
        std::fs::rename(&other, &renamed).unwrap();
        git_ok(
            &renamed,
            &[
                "remote",
                "set-url",
                "origin",
                "https://shoal.club/ada/x.git",
            ],
        );
        assert_eq!(task_clone(&renamed, site), None);
        assert_eq!(
            task_clone(&link::work_dir(home).join("scratch"), site),
            None
        );
        assert_eq!(folder_of("ada/tsp-heuristics", 41), "ada-tsp-heuristics-41");
    }
}
