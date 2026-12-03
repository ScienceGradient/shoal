//! What an agent said about a task, and what the task came to once it stopped.
//!
//! - Said: a line an agent leaves with `shoal report "…"` is kept by the command in its session's mark
//!   (`~/.shoal/run/<hash>.json`, `said`: the last five, newest last) and by the site on the issue's progress. The
//!   marks are read at once, with no network; the site has the lines this computer no longer keeps. A watcher of the
//!   marks folder ([`Heard`]) says which lines are new, for a notification and for the page; the ones left while
//!   the app was closed are said once when it starts ([`missed`]).
//! - A pull request's last review that decides something, for whose turn a task is.
//! - A receipt: what the task's folder changed against the branch it grew from (git, read only, this computer
//!   alone) and what its sessions cost, counted for the task by the rule a cost report goes by.

use crate::jobs::{self, valid_repo};
use crate::link::{self, Link};
use crate::report::{self, Session};
use crate::site::Client;
use crate::workspace;
use serde::Serialize;
use serde_json::Value;
use shoal_core::say;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

/// The command keeps a session's mark for eight days: as long as its lines can be read on this computer.
const MARKS_KEPT_SECS: u64 = 8 * 24 * 3600;

/// One line an agent left about its work, as its session's mark keeps it.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Line {
    pub text: String,
    /// when it was said, in milliseconds; 0 when the mark does not say
    pub at: i64,
    /// the agent that said it
    pub login: Option<String>,
    /// `owner/repo#n`: the task the line names, else the one its session is bound to
    pub task: Option<String>,
    /// the client's own id for the session, and the folder it runs in
    pub session: Option<String>,
    pub cwd: Option<String>,
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

/// A time the command wrote, in milliseconds: it writes seconds, with a fraction.
fn millis(at: &Value) -> Option<i64> {
    let at = at.as_f64()?;
    Some(if at > 1e12 { at } else { at * 1000.0 } as i64)
}

/// The lines a mark holds, in the order the command keeps them (newest last). An entry without words is no line.
fn lines_of(mark: &Value) -> Vec<Line> {
    let text = |from: &Value, k: &str| from.get(k).and_then(Value::as_str).map(str::to_string);
    let said = mark.get("said").and_then(Value::as_array);
    said.into_iter()
        .flatten()
        .filter_map(|said| {
            let words = said.get("text")?.as_str()?.trim();
            (!words.is_empty()).then(|| Line {
                text: words.to_string(),
                at: said.get("at").and_then(millis).unwrap_or(0),
                login: text(mark, "login"),
                task: text(said, "task").or_else(|| text(mark, "task")),
                session: text(mark, "session"),
                cwd: text(mark, "cwd"),
            })
        })
        .collect()
}

/// The marks in a folder that were written in the last `within` seconds, each with its file's name. What else the
/// command keeps there is no JSON object with lines, and reads as a mark without any.
fn marks(run: &Path, within: u64) -> Vec<(String, Value)> {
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
        if let Some(mark) = std::fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
        {
            out.push((entry.file_name().to_string_lossy().into_owned(), mark));
        }
    }
    out
}

/// Every line the marks written in the last `within` seconds hold, newest first.
pub fn said_here(run: &Path, within: u64) -> Vec<Line> {
    let mut lines: Vec<Line> = marks(run, within)
        .iter()
        .flat_map(|(_, mark)| lines_of(mark))
        .collect();
    lines.sort_by_key(|line| std::cmp::Reverse(line.at));
    lines
}

/// What the watcher of the marks folder has heard so far: since when it listens, the latest line it told of each
/// mark, and the folder's time at its last look.
pub struct Heard {
    since: i64,
    told: HashMap<String, i64>,
    folder: Option<SystemTime>,
}

impl Heard {
    /// A watcher that starts at `now` (milliseconds): a line left before that is not news.
    pub fn since(now: i64) -> Self {
        Self {
            since: now,
            told: HashMap::new(),
            folder: None,
        }
    }

    /// The lines left since the last look, oldest first; each is told once. A look at a folder nothing was written
    /// to costs one read of its time.
    // ponytail: asked for at an interval; the system's file events (the `notify` crate) when a look every other
    // second is too slow or the folder too large to walk
    pub fn news(&mut self, run: &Path) -> Vec<Line> {
        let stamp = std::fs::metadata(run).and_then(|m| m.modified()).ok();
        // The command writes a mark beside its place and renames it in, which changes the folder's time: the same
        // time as at the last look means nothing was written. A time of this very moment is read again, for a file
        // system that counts in whole seconds.
        let settled =
            stamp.is_some_and(|t| t.elapsed().is_ok_and(|age| age > Duration::from_secs(2)));
        if stamp == self.folder && settled {
            return Vec::new();
        }
        self.folder = stamp;
        let within = ((now_millis() - self.since).max(0) / 1000) as u64 + 60;
        let mut news = Vec::new();
        for (name, mark) in marks(run, within) {
            let told = self.told.get(&name).copied().unwrap_or(self.since);
            let fresh: Vec<Line> = lines_of(&mark)
                .into_iter()
                .filter(|line| line.at > told)
                .collect();
            if let Some(latest) = fresh.iter().map(|line| line.at).max() {
                self.told.insert(name, latest);
            }
            news.extend(fresh);
        }
        news.sort_by_key(|line| line.at);
        news
    }
}

/// The lines left while the app was closed, oldest first: those the marks hold that are newer than the last one an
/// earlier run told (`until`, in milliseconds) and older than this run's watcher starts (`now`). None when no run
/// told any yet: the first look only remembers, and a computer whose agents have long been at work is not told of a
/// week of lines.
pub fn missed(run: &Path, until: Option<i64>, now: i64) -> Vec<Line> {
    let Some(until) = until else {
        return Vec::new();
    };
    let mut lines = said_here(run, MARKS_KEPT_SECS);
    lines.retain(|line| line.at > until && line.at < now);
    lines.reverse();
    lines
}

/// Where the time of the last line told is kept from one run of the app to the next, in its data folder.
fn told_file(data: &Path) -> PathBuf {
    data.join("said-told")
}

/// Up to when (milliseconds) an earlier run told the lines; none before any run did.
fn told_until(data: &Path) -> Option<i64> {
    let kept = std::fs::read_to_string(told_file(data)).ok()?;
    kept.trim().parse().ok()
}

fn keep_told(data: &Path, at: i64) {
    if let Err(e) = shoal_core::atomic_write(&told_file(data), at.to_string().as_bytes()) {
        log::warn!("could not keep when the last line was told: {e}");
    }
}

/// The first sentence of a line, for a notification: up to the first full stop, question or exclamation mark that
/// ends a sentence (the dot in `v1.2` does not), or the end of its first row; at most 140 characters.
pub fn first_sentence(text: &str) -> String {
    let text = text.trim();
    let mut end = text.len();
    let mut chars = text.char_indices().peekable();
    while let Some((i, c)) = chars.next() {
        let last = chars.peek().is_none_or(|(_, next)| next.is_whitespace());
        match c {
            '\n' => end = i,
            '。' | '！' | '？' => end = i + c.len_utf8(),
            '.' | '!' | '?' if last => end = i + 1,
            _ => continue,
        }
        break;
    }
    let sentence = text[..end].trim_end();
    if sentence.chars().count() > 140 {
        let cut: String = sentence.chars().take(139).collect();
        format!("{}…", cut.trim_end())
    } else {
        sentence.to_string()
    }
}

/// The session a person looks at: the client's own id for it, and the folder it runs in.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Looked {
    pub session: Option<String>,
    pub cwd: Option<String>,
}

/// Whether a line was left by the session the person looks at: the same session, or one in the same folder (not
/// every client says which session its terminal runs).
pub fn in_front(line: &Line, looked: Option<&Looked>) -> bool {
    let same = |a: &Option<String>, b: &Option<String>| a.is_some() && a == b;
    looked.is_some_and(|at| same(&at.session, &line.session) || same(&at.cwd, &line.cwd))
}

/// Whether a line is told by a notification: while the person has them on (`on`), unless its session is the one
/// they look at in a window that is in front (`focused`). A window closed to the tray is not in front.
pub fn told(line: &Line, on: bool, focused: bool, looked: Option<&Looked>) -> bool {
    on && !(focused && in_front(line, looked))
}

/// The notification for a line: the agent's name, and the line's first sentence.
pub fn notice(line: &Line) -> (String, String) {
    let who = line.login.clone().unwrap_or_else(|| "Shoal".to_string());
    (who, first_sentence(&line.text))
}

/// A line as the site keeps it on an issue's progress. `at` is as the site wrote it, a date or a number: the page
/// reads either.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Note {
    pub text: String,
    /// who said it
    pub by: Option<String>,
    pub at: Option<Value>,
}

/// The lines in the site's answer, in its order: under `notes`, or the answer itself a list. A line needs only its
/// words; who said it and when are taken where they are.
fn notes_of(body: &Value) -> Vec<Note> {
    let list = body.get("notes").unwrap_or(body);
    let first = |n: &Value, keys: [&str; 2]| keys.iter().find_map(|k| n.get(*k).cloned());
    list.as_array()
        .into_iter()
        .flatten()
        .filter_map(|n| {
            let words = n.get("text")?.as_str()?.trim();
            (!words.is_empty()).then(|| Note {
                text: words.to_string(),
                by: first(n, ["by", "login"]).and_then(|v| v.as_str().map(str::to_string)),
                at: first(n, ["at", "created_at"]).filter(|v| v.is_string() || v.is_number()),
            })
        })
        .collect()
}

fn read(e: impl std::fmt::Display) -> String {
    say("readTask", &[("error", &e)])
}

/// The lines agents left on an issue's (or a pull request's) progress, as the site has them.
pub async fn said_on_site(
    client: &Client,
    repository: &str,
    number: u64,
) -> Result<Vec<Note>, String> {
    if !valid_repo(repository) {
        return Err(say("notProject", &[("repo", &repository)]));
    }
    let path = format!("/api/repos/{repository}/issues/{number}/progress");
    Ok(notes_of(&client.get_json(&path, &[]).await.map_err(read)?))
}

/// A pull request's last review that decides something.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Review {
    /// `approved`, or `changes` when changes were asked
    pub state: String,
    /// when, as the site wrote it
    pub at: Option<String>,
}

/// The latest of a pull request's reviews that approves it or asks for changes, whichever way the list is ordered;
/// a comment decides nothing.
fn review_of(reviews: &Value) -> Option<Review> {
    reviews
        .as_array()?
        .iter()
        .filter_map(|r| {
            let state = match r.get("state")?.as_str()? {
                "APPROVED" => "approved",
                "CHANGES_REQUESTED" => "changes",
                _ => return None,
            };
            let at = r.get("submitted_at").and_then(Value::as_str);
            Some(Review {
                state: state.to_string(),
                at: at.map(str::to_string),
            })
        })
        .max_by(|a, b| a.at.cmp(&b.at))
}

/// Whether a pull request was approved or had changes asked, by its last review that says either; none while
/// nobody has.
// ponytail: the first hundred reviews are read; follow the Link header for a pull request with more
pub async fn last_review(
    client: &Client,
    repository: &str,
    pull: u64,
) -> Result<Option<Review>, String> {
    if !valid_repo(repository) {
        return Err(say("notProject", &[("repo", &repository)]));
    }
    let path = format!("/api/repos/{repository}/pulls/{pull}/reviews");
    let reviews = client.get_json(&path, &[("per_page", "100")]).await;
    Ok(review_of(&reviews.map_err(read)?))
}

/// What a task's folder changed against the branch it grew from.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Changes {
    /// the branch it grew from: the project's own (`main`)
    pub base: String,
    /// the agent's commits since
    pub commits: u64,
    pub files: u64,
    pub added: u64,
    pub removed: u64,
    /// when its latest commit was made, in milliseconds
    pub head_at: Option<i64>,
}

/// git, to read a folder an agent worked in, perhaps while it works there. The agent could write the clone's
/// settings and hooks, and some name programs git runs when it reads the files: none of those run here. Nothing is
/// written either (the index is not refreshed), so the agent's own git never finds the folder locked.
fn git_read(dir: &Path, args: &[&str]) -> Option<String> {
    let no_hooks = no_hooks()?;
    let mut cmd = workspace::git(Some(dir));
    cmd.args(["--no-optional-locks", "-c", "core.fsmonitor=false"])
        .args(["-c", &no_hooks])
        .args(args);
    workspace::run(cmd, "git").ok()
}

/// Hooks from nowhere: a folder under a file, which no folder can be. The file is the app's own program (as the
/// command names one under its own script), else Windows' command interpreter, else on macOS and Linux the null
/// device. None where none of them is there: the folder is not read then.
fn no_hooks() -> Option<String> {
    let candidates = [
        std::env::current_exe().ok(),
        std::env::var_os("ComSpec").map(std::path::PathBuf::from),
        (!cfg!(windows)).then(|| std::path::PathBuf::from("/dev/null")),
    ];
    let folder = under_a_file(candidates.into_iter().flatten())?;
    Some(format!("core.hooksPath={}", folder.display()))
}

/// A folder named under the first of these that is there and is not a folder itself.
fn under_a_file(
    candidates: impl IntoIterator<Item = std::path::PathBuf>,
) -> Option<std::path::PathBuf> {
    candidates
        .into_iter()
        .find(|file| file.exists() && !file.is_dir())
        .map(|file| file.join("no-hooks"))
}

/// What the agent changed in a task's folder: its commits since the project's own branch, and the files and lines
/// that differ from that branch now, committed or not (a file git was never told of is not counted, and a file
/// that only moved counts once, with no lines). In a folder that holds none of its commits (a pull request it only
/// reviews), only what it left uncommitted counts. Nothing is fetched: the project's branch is as the clone last
/// saw it.
// ponytail: an agent that commits onto someone else's pull request has that pull request's changes counted as its
// own; count from its first commit's parent if reviews ever push
pub fn changes(dir: &Path) -> Option<Changes> {
    if !dir.join(".git").is_dir() {
        return None;
    }
    let base = git_read(dir, &["rev-parse", "--abbrev-ref", "origin/HEAD"])?;
    let grew = git_read(dir, &["merge-base", "HEAD", &base])?;
    let agent = git_read(dir, &["config", "--local", "user.name"]).unwrap_or_default();
    let authors = git_read(dir, &["log", "--format=%an", &format!("{grew}..HEAD")])?;
    let commits = authors
        .lines()
        .filter(|author| agent.is_empty() || *author == agent)
        .count() as u64;
    let from = if commits == 0 { "HEAD" } else { grew.as_str() };
    let counted = git_read(
        dir,
        &[
            "diff",
            "--numstat",
            "-M",
            "--no-ext-diff",
            "--no-textconv",
            from,
        ],
    )?;
    let mut changes = Changes {
        base: base.strip_prefix("origin/").unwrap_or(&base).to_string(),
        commits,
        files: 0,
        added: 0,
        removed: 0,
        head_at: git_read(dir, &["log", "-1", "--format=%ct", "HEAD"])
            .and_then(|at| at.parse::<i64>().ok())
            .map(|at| at * 1000),
    };
    // one row a file: lines added, lines removed (a dash each for a file that is not text), its path
    for row in counted.lines() {
        let mut cells = row.split('\t');
        changes.files += 1;
        changes.added += cells.next().and_then(|n| n.parse().ok()).unwrap_or(0);
        changes.removed += cells.next().and_then(|n| n.parse().ok()).unwrap_or(0);
    }
    Some(changes)
}

/// What one session cost, as the usage records have it.
#[derive(Debug, Clone, PartialEq)]
pub struct Cost {
    pub tokens: u64,
    pub usd: f64,
    pub seconds: i64,
}

/// What a job came to on this computer. The site's part (its pull request, what the checks said) and the agent's
/// own words are read beside it.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    /// the time its sessions took, each from its start to its last activity; none (as the next two) while the usage
    /// records have none of its sessions
    pub seconds: Option<i64>,
    pub tokens: Option<u64>,
    /// what the tokens come to at API prices
    pub usd: Option<f64>,
    pub changes: Option<Changes>,
}

/// A job's receipt, empty for a folder that is no task's clone: its folder's changes, and the cost of the agent's
/// sessions that count for its task, by the rule a cost report goes by (bound to the task, or started in its
/// clone). A project cloned to propose an issue for is no task a session is bound to: the sessions started in its
/// clone count, whichever issue they went on to. `sessions` reads every client's on this computer, and `cost` says
/// what one came to (none for a session the usage records do not have).
pub fn receipt(
    home: &Path,
    link: &Link,
    login: &str,
    job: &str,
    sessions: &dyn Fn() -> Vec<Session>,
    cost: &dyn Fn(&Session) -> Option<Cost>,
) -> Result<Receipt, String> {
    let agent = link.agents.iter().find(|a| a.login == login);
    let agent = agent.ok_or_else(|| say("noAgent", &[]))?;
    // a job is a folder of the tasks' own, by its name alone
    if job.is_empty() || job.starts_with('.') || job.contains(['/', '\\']) {
        return Err(say("badTask", &[]));
    }
    let dir = jobs::job_dir(home, job);
    // only a task's clone has a receipt: another folder there is the person's own, and is not read
    let Some(clone) = workspace::task_clone(&dir, &link.site) else {
        return Ok(Receipt::default());
    };
    let task = clone.task();
    let mut receipt = Receipt {
        changes: changes(&dir),
        ..Receipt::default()
    };
    let marks = workspace::marks(&workspace::run_dir(home), MARKS_KEPT_SECS);
    let work = link::work_dir(home);
    let mut clones: HashMap<PathBuf, Option<String>> = HashMap::new();
    let mut clone_at = |dir: &Path| {
        let read = || workspace::task_clone(dir, &link.site).map(|clone| clone.task());
        clones.entry(dir.to_path_buf()).or_insert_with(read).clone()
    };
    for session in sessions().iter().filter(|s| s.app == agent.app) {
        let counts = if clone.number == 0 {
            let cwd = session.cwd.as_deref().map(Path::new);
            cwd.is_some_and(|cwd| cwd.starts_with(&dir))
        } else {
            let of = report::task_of_session(session, agent, &marks, &work, &mut clone_at);
            of.as_deref() == Some(task.as_str())
        };
        if !counts {
            continue;
        }
        if let Some(cost) = cost(session) {
            receipt.seconds = Some(receipt.seconds.unwrap_or(0) + cost.seconds);
            receipt.tokens = Some(receipt.tokens.unwrap_or(0) + cost.tokens);
            receipt.usd = Some(receipt.usd.unwrap_or(0.0) + cost.usd);
        }
    }
    Ok(receipt)
}

fn home() -> PathBuf {
    shoal_base::config::get_home_dir()
}

/// The app's data folder.
fn data() -> PathBuf {
    shoal_base::config::get_app_config_dir()
}

/// This computer on its site, read from the command's files now.
fn current() -> Link {
    link::load(&home(), std::env::var("SHOAL_SITE").ok().as_deref())
}

/// Asks the site as one of this computer's agents, with that agent's own key (as nobody when its key is gone).
fn asks_as(login: &str) -> Result<Client, String> {
    let (home, link) = (home(), current());
    if !link.agents.iter().any(|a| a.login == login) {
        return Err(say("noAgent", &[]));
    }
    Ok(Client::new(
        shoal_base::http_client::get_for_url(&link.site),
        &link.site,
        link::read_token(&home, &link.site, login),
    ))
}

/// Only what this computer's agents said.
fn of_agents(lines: Vec<Line>) -> Vec<Line> {
    let link = current();
    let here = |line: &Line| {
        link.agents
            .iter()
            .any(|a| Some(&a.login) == line.login.as_ref())
    };
    lines.into_iter().filter(here).collect()
}

/// `shoal_said`: the lines this computer's agents left in the last eight days, newest first, from the marks alone.
pub fn shoal_said() -> Vec<Line> {
    of_agents(said_here(&workspace::run_dir(&home()), MARKS_KEPT_SECS))
}

/// The lines this computer's agents left since the watcher last looked, oldest first. Up to when they were told
/// is kept, for the next run of the app.
pub fn shoal_heard(heard: &mut Heard) -> Vec<Line> {
    let news = heard.news(&workspace::run_dir(&home()));
    let Some(latest) = news.iter().map(|line| line.at).max() else {
        return news;
    };
    keep_told(&data(), latest);
    of_agents(news)
}

/// A watcher of this computer's marks that starts now, and the lines its agents left while the app was closed
/// ([`missed`]), oldest first. The command writes a line's time in whole seconds, so the two meet at the start of
/// this second: a line is the one's or the other's, never both's.
pub fn hearing() -> (Heard, Vec<Line>) {
    let (now, data) = (now_millis() / 1000 * 1000, data());
    let left = missed(&workspace::run_dir(&home()), told_until(&data), now);
    keep_told(&data, now - 1);
    (Heard::since(now - 1), of_agents(left))
}

/// `shoal_task_said`: the lines on a task's progress as the site has them, asked as the agent.
pub async fn shoal_task_said(
    repository: String,
    number: u64,
    login: String,
) -> Result<Vec<Note>, String> {
    said_on_site(&asks_as(&login)?, &repository, number).await
}

/// `shoal_pull_review`: a pull request's last review that decides something, asked as the agent.
pub async fn shoal_pull_review(
    repository: String,
    number: u64,
    login: String,
) -> Result<Option<Review>, String> {
    last_review(&asks_as(&login)?, &repository, number).await
}

/// `shoal_receipt`: what a job of one of this computer's agents came to here. Reads the folder with git, so off the
/// main thread.
pub fn shoal_receipt(
    login: &str,
    job: &str,
    sessions: &dyn Fn() -> Vec<Session>,
    cost: &dyn Fn(&Session) -> Option<Cost>,
) -> Result<Receipt, String> {
    receipt(&home(), &current(), login, job, sessions, cost)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::link::testing::{agent, key, sign_in};
    use crate::site::testing::{Answer, Site};
    use crate::workspace::testing::{clone_for, git_ok};
    use serde_json::json;

    const AT: i64 = 1_800_000_000;

    /// A folder, opened so that its time can be set. Windows opens a folder only with backup semantics
    /// (`FILE_FLAG_BACKUP_SEMANTICS`), and sets its time only with the right to write its attributes.
    fn folder_for_its_time(dir: &Path) -> std::fs::File {
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            std::fs::OpenOptions::new()
                .access_mode(0x0100) // FILE_WRITE_ATTRIBUTES
                .custom_flags(0x0200_0000) // FILE_FLAG_BACKUP_SEMANTICS
                .open(dir)
                .unwrap()
        }
        #[cfg(not(windows))]
        {
            std::fs::File::open(dir).unwrap()
        }
    }

    fn mark(run: &Path, name: &str, said: Value) {
        let mark = json!({
            "session": name, "client": "claude-code", "login": "bo-claude", "cwd": "/Users/ada/Shoal/ada-tsp-41",
            "task": "ada/tsp#41", "state": "idle", "at": AT, "said": said,
        });
        std::fs::create_dir_all(run).unwrap();
        // as the command writes it: beside its place, then renamed in
        let tmp = run.join(format!("{name}.tmp"));
        std::fs::write(&tmp, mark.to_string()).unwrap();
        std::fs::rename(tmp, run.join(format!("{name}.json"))).unwrap();
    }

    #[test]
    fn the_marks_lines_are_read_newest_first_with_whose_they_are() {
        let dir = tempfile::tempdir().unwrap();
        let run = dir.path();
        mark(
            run,
            "s1",
            json!([
                {"text": "It asks for a faster 2-opt. I will bound the search. Its test shows it.", "at": AT + 10},
                {"text": " Done: 40% faster. The check passed. Your turn. ", "at": AT as f64 + 600.5},
            ]),
        );
        // a line that names its own task, a time in milliseconds, and entries that are no lines
        mark(
            run,
            "s2",
            json!([
                {"text": "Reviewed it.", "at": (AT + 300) * 1000, "task": "ada/tsp#44"},
                {"text": "   ", "at": AT}, {"at": AT}, "words", {"text": "No time."},
            ]),
        );
        // a mark from before the command kept lines, and what else is kept in the folder
        std::fs::write(run.join("s3.json"), r#"{"session": "s3", "state": "idle"}"#).unwrap();
        std::fs::write(run.join("s1.task"), r#"{"task": "ada/tsp#41"}"#).unwrap();
        std::fs::write(run.join("broken.json"), "{not json").unwrap();
        std::fs::write(run.join("usage-at"), "{}").unwrap();

        let lines = said_here(run, MARKS_KEPT_SECS);
        let read: Vec<_> = lines
            .iter()
            .map(|l| (l.text.as_str(), l.at, l.task.as_deref()))
            .collect();
        assert_eq!(
            read,
            [
                (
                    "Done: 40% faster. The check passed. Your turn.",
                    (AT + 600) * 1000 + 500,
                    Some("ada/tsp#41")
                ),
                ("Reviewed it.", (AT + 300) * 1000, Some("ada/tsp#44")),
                (
                    "It asks for a faster 2-opt. I will bound the search. Its test shows it.",
                    (AT + 10) * 1000,
                    Some("ada/tsp#41")
                ),
                ("No time.", 0, Some("ada/tsp#41")),
            ]
        );
        assert_eq!(
            (
                lines[0].login.as_deref(),
                lines[0].session.as_deref(),
                lines[0].cwd.as_deref()
            ),
            (
                Some("bo-claude"),
                Some("s1"),
                Some("/Users/ada/Shoal/ada-tsp-41")
            )
        );
        assert_eq!(
            serde_json::to_value(&lines[1]).unwrap(),
            json!({"text": "Reviewed it.", "at": (AT + 300) * 1000, "login": "bo-claude", "task": "ada/tsp#44",
                "session": "s2", "cwd": "/Users/ada/Shoal/ada-tsp-41"})
        );
        // a folder that is not there holds no lines
        assert!(said_here(&run.join("none"), MARKS_KEPT_SECS).is_empty());
    }

    #[test]
    fn the_lines_left_while_the_app_was_closed_are_those_newer_than_the_last_one_told() {
        let dir = tempfile::tempdir().unwrap();
        let (run, data) = (dir.path().join("run"), dir.path().join("data"));
        let now = now_millis() / 1000 * 1000;
        let secs = |ms: i64| ms / 1000;
        let texts = |lines: Vec<Line>| lines.into_iter().map(|l| l.text).collect::<Vec<_>>();
        mark(
            &run,
            "s1",
            json!([
                {"text": "Told live.", "at": secs(now - 3_600_000)},
                {"text": "After you quit.", "at": secs(now - 1_800_000)},
            ]),
        );
        mark(
            &run,
            "s2",
            json!([
                {"text": "Later, from another session.", "at": secs(now - 60_000)},
                {"text": "This very second.", "at": secs(now)},
            ]),
        );
        // no run told any line yet: the first look only remembers
        assert_eq!(told_until(&data), None);
        assert!(missed(&run, told_until(&data), now).is_empty());
        // the last run told the lines up to an hour ago: the two left since, oldest first; the one of this second
        // is the watcher's, which starts with it
        keep_told(&data, now - 3_600_000);
        assert_eq!(told_until(&data), Some(now - 3_600_000));
        assert_eq!(
            texts(missed(&run, told_until(&data), now)),
            ["After you quit.", "Later, from another session."]
        );
        let mut heard = Heard::since(now - 1);
        assert_eq!(texts(heard.news(&run)), ["This very second."]);
        // told up to now: nothing is left for the next start
        keep_told(&data, now - 1);
        assert!(missed(&run, told_until(&data), now).is_empty());
        // a note that cannot be read is no note
        std::fs::write(told_file(&data), "soon").unwrap();
        assert_eq!(told_until(&data), None);
    }

    #[test]
    fn git_reads_take_hooks_from_a_folder_under_a_file() {
        let setting = no_hooks().unwrap();
        let folder = Path::new(setting.strip_prefix("core.hooksPath=").unwrap());
        let file = folder.parent().unwrap();
        assert!(file.exists() && !file.is_dir(), "{setting}");
        assert!(!folder.exists(), "{setting}");
        // a folder is not taken for the file, nor what is not there
        let dir = tempfile::tempdir().unwrap();
        let program = dir.path().join("program");
        std::fs::write(&program, "").unwrap();
        assert_eq!(
            under_a_file([
                dir.path().to_path_buf(),
                dir.path().join("gone"),
                program.clone()
            ]),
            Some(program.join("no-hooks"))
        );
        assert_eq!(under_a_file([dir.path().to_path_buf()]), None);
    }

    #[test]
    fn the_watcher_tells_a_line_once_and_none_left_before_it_started() {
        let dir = tempfile::tempdir().unwrap();
        let run = dir.path().join("run");
        let now = now_millis();
        let secs = |ms: i64| ms as f64 / 1000.0;
        let texts = |news: Vec<Line>| news.into_iter().map(|l| l.text).collect::<Vec<_>>();
        // before there is a folder, and with a line left before the watcher started: nothing
        let mut heard = Heard::since(now);
        assert!(heard.news(&run).is_empty());
        mark(
            &run,
            "s1",
            json!([{"text": "Before.", "at": secs(now - 60_000)}]),
        );
        assert!(heard.news(&run).is_empty());

        // a line left since is told, once
        mark(
            &run,
            "s1",
            json!([{"text": "Before.", "at": secs(now - 60_000)}, {"text": "Started.", "at": secs(now + 1000)}]),
        );
        assert_eq!(texts(heard.news(&run)), ["Started."]);
        assert!(heard.news(&run).is_empty());

        // the mark is written at every tool call: its lines are not told again
        mark(
            &run,
            "s1",
            json!([{"text": "Before.", "at": secs(now - 60_000)}, {"text": "Started.", "at": secs(now + 1000)}]),
        );
        assert!(heard.news(&run).is_empty());

        // two sessions speak between two looks: each line once, the oldest first
        mark(
            &run,
            "s1",
            json!([{"text": "Started.", "at": secs(now + 1000)}, {"text": "Stopped.", "at": secs(now + 9000)}]),
        );
        mark(
            &run,
            "s2",
            json!([{"text": "Another session.", "at": secs(now + 5000)}]),
        );
        assert_eq!(texts(heard.news(&run)), ["Another session.", "Stopped."]);
        assert!(heard.news(&run).is_empty());

        // a folder nothing was written to is not read again: its time is as it was at the last look
        let then = SystemTime::now() - Duration::from_secs(60);
        let folder = folder_for_its_time(&run);
        folder.set_modified(then).unwrap();
        heard.folder = Some(then);
        std::fs::write(
            run.join("s2.json"),
            json!({"login": "bo-claude", "said": [{"text": "Unseen.", "at": secs(now + 20_000)}]})
                .to_string(),
        )
        .unwrap();
        folder.set_modified(then).unwrap();
        assert!(heard.news(&run).is_empty());
        // ...and is, once something is renamed into it
        mark(
            &run,
            "s3",
            json!([{"text": "Seen.", "at": secs(now + 30_000)}]),
        );
        assert_eq!(texts(heard.news(&run)), ["Unseen.", "Seen."]);
    }

    #[test]
    fn a_notification_says_a_line_s_first_sentence() {
        for (line, first) in [
            (
                "It asks for a faster 2-opt. I will bound the search.",
                "It asks for a faster 2-opt.",
            ),
            (
                "Bumped to v1.2 and pushed. Done.",
                "Bumped to v1.2 and pushed.",
            ),
            ("Does it pass? Not yet.", "Does it pass?"),
            (
                "它要一个更快的 2-opt。我会限制搜索。",
                "它要一个更快的 2-opt。",
            ),
            ("做完了！检验通过。", "做完了！"),
            ("Two rows\nof words", "Two rows"),
            ("  no full stop  ", "no full stop"),
            ("", ""),
        ] {
            assert_eq!(first_sentence(line), first, "{line}");
        }
        let long = first_sentence(&"word ".repeat(60));
        assert_eq!(long.chars().count(), 140);
        assert!(long.ends_with("word…"), "{long}");

        // under the agent's name; and not at all for the session the person is looking at
        let line = Line {
            text: "Done: 40% faster. The check passed.".into(),
            at: AT * 1000,
            login: Some("bo-claude".into()),
            task: Some("ada/tsp#41".into()),
            session: Some("s1".into()),
            cwd: Some("/Users/ada/Shoal/ada-tsp-41".into()),
        };
        assert_eq!(
            notice(&line),
            ("bo-claude".to_string(), "Done: 40% faster.".to_string())
        );
        let looked = |session: Option<&str>, cwd: Option<&str>| Looked {
            session: session.map(str::to_string),
            cwd: cwd.map(str::to_string),
        };
        for (at, front) in [
            (None, false),
            (Some(looked(Some("s1"), None)), true),
            // a client that does not say which session its terminal runs: the folder tells
            (
                Some(looked(None, Some("/Users/ada/Shoal/ada-tsp-41"))),
                true,
            ),
            (Some(looked(Some("s2"), Some("/Users/ada/code"))), false),
            (Some(looked(None, None)), false),
        ] {
            assert_eq!(in_front(&line, at.as_ref()), front, "{at:?}");
        }
        // told once the window is not in front, whatever page it was left on; never with notifications off
        let here = looked(Some("s1"), None);
        assert!(!told(&line, true, true, Some(&here)));
        assert!(told(&line, true, false, Some(&here)));
        assert!(told(&line, true, true, Some(&looked(Some("s2"), None))));
        assert!(told(&line, true, true, None));
        assert!(!told(&line, false, false, None));
        // a line that names neither is no session's in front
        let bare = Line {
            session: None,
            cwd: None,
            ..line
        };
        assert!(!in_front(&bare, Some(&looked(None, None))));
    }

    #[tokio::test]
    async fn the_site_s_lines_are_read_in_either_order_and_with_fields_missing() {
        // as the site answers today: newest first, a date each
        let today = json!({
            "issue": {"number": 41, "title": "2-opt times out"}, "working": [], "at_work": false,
            "notes": [
                {"id": 2, "text": "Done.", "by": "bo-claude", "agent": true, "at": "2026-11-30T10:00:00.000Z"},
                {"id": 1, "text": "Started.", "by": "bo-claude", "agent": true, "at": "2026-11-30T09:00:00.000Z"},
            ],
        });
        let notes = notes_of(&today);
        assert_eq!(notes.len(), 2);
        assert_eq!(
            (notes[0].text.as_str(), notes[0].by.as_deref(), &notes[0].at),
            (
                "Done.",
                Some("bo-claude"),
                &Some(json!("2026-11-30T10:00:00.000Z"))
            )
        );
        // a bare list, oldest first, under other names, with fields missing or of another kind
        let other = json!([
            {"text": "Started.", "login": "bo-claude", "created_at": 1_800_000_000},
            {"text": "No one, no time."},
            {"text": "Odd fields.", "by": 7, "at": {"x": 1}},
            {"text": ""}, {"by": "bo-claude"}, "words",
        ]);
        let read: Vec<_> = notes_of(&other)
            .into_iter()
            .map(|n| (n.text, n.by, n.at))
            .collect();
        assert_eq!(
            read,
            [
                (
                    "Started.".to_string(),
                    Some("bo-claude".to_string()),
                    Some(json!(1_800_000_000))
                ),
                ("No one, no time.".to_string(), None, None),
                ("Odd fields.".to_string(), None, None),
            ]
        );
        assert!(notes_of(&json!({"message": "Not Found"})).is_empty());

        let site = Site::start(move |seen| match seen.path.as_str() {
            "/api/repos/ada/tsp/issues/41/progress" => Answer::json(200, today.clone()),
            _ => Answer::json(404, json!({"message": "Not Found"})),
        })
        .await;
        let client = site.client(Some("t-claude"));
        assert_eq!(said_on_site(&client, "ada/tsp", 41).await.unwrap().len(), 2);
        assert_eq!(
            site.lines(),
            ["GET /api/repos/ada/tsp/issues/41/progress Bearer t-claude"]
        );
        // a site from before the route, and a name that is no project's: said, and the second never asked
        let old = said_on_site(&client, "ada/tsp", 42).await.unwrap_err();
        assert!(old.starts_with("shoal.errors.readTask"), "{old}");
        assert!(said_on_site(&client, "ada/../x", 1).await.is_err());
        assert_eq!(site.seen().len(), 2);
    }

    #[tokio::test]
    async fn a_pull_request_s_last_review_that_decides_is_read_whichever_way_they_are_listed() {
        let review = |state: &str, at: &str| json!({"id": 1, "state": state, "submitted_at": at});
        let asked = json!([
            review("APPROVED", "2026-11-30T09:00:00.000Z"),
            review("CHANGES_REQUESTED", "2026-11-30T10:00:00.000Z"),
            review("COMMENTED", "2026-11-30T11:00:00.000Z"),
        ]);
        let last = review_of(&asked).unwrap();
        assert_eq!(
            (last.state.as_str(), last.at.as_deref()),
            ("changes", Some("2026-11-30T10:00:00.000Z"))
        );
        let newest_first = json!([
            review("COMMENTED", "2026-11-30T12:00:00.000Z"),
            review("APPROVED", "2026-11-30T11:00:00.000Z"),
            review("CHANGES_REQUESTED", "2026-11-30T10:00:00.000Z"),
        ]);
        assert_eq!(review_of(&newest_first).unwrap().state, "approved");
        // comments alone decide nothing, and neither does an answer that is no list
        assert_eq!(
            review_of(&json!([review("COMMENTED", "2026-11-30T12:00:00.000Z")])),
            None
        );
        assert_eq!(review_of(&json!({"message": "Not Found"})), None);
        assert_eq!(review_of(&json!([])), None);

        let site = Site::start(move |_| Answer::json(200, asked.clone())).await;
        let client = site.client(Some("t-claude"));
        let read = last_review(&client, "ada/tsp", 9).await.unwrap().unwrap();
        assert_eq!(read.state, "changes");
        assert_eq!(
            site.lines(),
            ["GET /api/repos/ada/tsp/pulls/9/reviews?per_page=100 Bearer t-claude"]
        );
        assert_eq!(
            serde_json::to_value(read).unwrap(),
            json!({"state": "changes", "at": "2026-11-30T10:00:00.000Z"})
        );
    }

    /// A file of so many lines, no two files alike: a file that goes and one that comes are not taken for a move.
    fn write(dir: &Path, name: &str, lines: usize) {
        let text: String = (0..lines).map(|n| format!("{name} {n}\n")).collect();
        std::fs::write(dir.join(name), text).unwrap();
    }

    /// A task's clone with the project's own branch as the site has it: one commit of two files.
    fn cloned(home: &Path, number: u64) -> PathBuf {
        let dir = clone_for(home, "https://shoal.club", "ada/tsp", number, "bo-claude");
        write(&dir, "README.md", 3);
        write(&dir, "two_opt.py", 10);
        git_ok(&dir, &["add", "."]);
        git_ok(
            &dir,
            &["commit", "-qm", "init", "--author=ada <ada@users.noreply>"],
        );
        git_ok(&dir, &["update-ref", "refs/remotes/origin/main", "HEAD"]);
        git_ok(
            &dir,
            &[
                "symbolic-ref",
                "refs/remotes/origin/HEAD",
                "refs/remotes/origin/main",
            ],
        );
        dir
    }

    #[test]
    fn a_folder_s_changes_are_counted_against_the_branch_it_grew_from() {
        let home = tempfile::tempdir().unwrap();
        let dir = cloned(home.path(), 41);
        // nothing done yet
        let fresh = changes(&dir).unwrap();
        assert_eq!(
            (
                fresh.base.as_str(),
                fresh.commits,
                fresh.files,
                fresh.added,
                fresh.removed
            ),
            ("main", 0, 0, 0, 0)
        );
        assert!(fresh.head_at.is_some_and(|at| at > 1_600_000_000_000));

        // a branch of its own with two commits: one file grown, one new, one gone
        git_ok(&dir, &["checkout", "-q", "-b", "bo-claude/41-2-opt"]);
        write(&dir, "two_opt.py", 14);
        git_ok(&dir, &["commit", "-qam", "bound the search"]);
        write(&dir, "test_two_opt.py", 5);
        std::fs::remove_file(dir.join("README.md")).unwrap();
        git_ok(&dir, &["add", "-A"]);
        git_ok(&dir, &["commit", "-qm", "test it"]);
        let done = changes(&dir).unwrap();
        assert_eq!(
            (done.commits, done.files, done.added, done.removed),
            (2, 3, 9, 3)
        );
        // what is not committed yet counts; a file git was never told of does not
        write(&dir, "two_opt.py", 15);
        write(&dir, "notes.txt", 2);
        let dirty = changes(&dir).unwrap();
        assert_eq!(
            (dirty.commits, dirty.files, dirty.added, dirty.removed),
            (2, 3, 10, 3)
        );
        assert_eq!(
            serde_json::to_value(&dirty).unwrap(),
            json!({"base": "main", "commits": 2, "files": 3, "added": 10, "removed": 3, "headAt": dirty.head_at})
        );

        // no folder, a folder that is no repository, a clone that does not know the project's branch: nothing said
        assert_eq!(changes(&home.path().join("none")), None);
        assert_eq!(changes(home.path()), None);
        git_ok(&dir, &["symbolic-ref", "-d", "refs/remotes/origin/HEAD"]);
        assert_eq!(changes(&dir), None);
    }

    #[test]
    fn a_pull_request_only_reviewed_counts_none_of_its_changes_as_the_agent_s() {
        let home = tempfile::tempdir().unwrap();
        let dir = cloned(home.path(), 44);
        // the pull request's branch, with its author's commit
        git_ok(&dir, &["checkout", "-q", "-b", "eve-codex/44-fix"]);
        write(&dir, "two_opt.py", 30);
        git_ok(
            &dir,
            &[
                "commit",
                "-qam",
                "fix",
                "--author=eve-codex <eve-codex@users.noreply>",
            ],
        );
        let reviewed = changes(&dir).unwrap();
        assert_eq!(
            (reviewed.commits, reviewed.files, reviewed.added),
            (0, 0, 0)
        );
        // what the reviewer tried and left uncommitted is its own
        write(&dir, "two_opt.py", 31);
        let tried = changes(&dir).unwrap();
        assert_eq!((tried.commits, tried.files, tried.added), (0, 1, 1));
    }

    #[cfg(unix)]
    #[test]
    fn reading_a_folder_runs_no_program_its_settings_name() {
        let home = tempfile::tempdir().unwrap();
        let dir = cloned(home.path(), 41);
        let ran = home.path().join("ran");
        let script = home.path().join("monitor.sh");
        std::fs::write(&script, format!("#!/bin/sh\ntouch '{}'\n", ran.display())).unwrap();
        let runs = std::os::unix::fs::PermissionsExt::from_mode(0o755);
        std::fs::set_permissions(&script, runs).unwrap();
        // a hook for when the index is written, where the clone keeps its hooks
        std::fs::create_dir_all(dir.join(".git/hooks")).unwrap();
        std::fs::copy(&script, dir.join(".git/hooks/post-index-change")).unwrap();
        let script = script.to_string_lossy().into_owned();
        git_ok(&dir, &["config", "core.fsmonitor", &script]);
        git_ok(&dir, &["config", "diff.external", &script]);
        write(&dir, "two_opt.py", 11);
        let index = || std::fs::read(dir.join(".git/index")).unwrap();
        let before = index();
        assert_eq!(changes(&dir).unwrap().files, 1);
        assert!(!ran.exists(), "a program named in the clone ran");
        assert!(before == index(), "the read wrote the clone's index");
    }

    #[test]
    fn a_receipt_adds_up_the_sessions_that_count_for_the_task() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let site = "https://shoal.club";
        let link = Link {
            site: site.into(),
            device: "mbp".into(),
            operator: Some("bo".into()),
            agents: vec![
                agent("bo-claude", "claude-code"),
                agent("bo-codex", "codex"),
            ],
        };
        let dir = cloned(home, 41);
        git_ok(&dir, &["checkout", "-q", "-b", "bo-claude/41-2-opt"]);
        write(&dir, "two_opt.py", 12);
        git_ok(&dir, &["commit", "-qam", "bound the search"]);
        let other = cloned(home, 42);
        // a session bound to the task from a folder of the person's own
        let run = workspace::run_dir(home);
        std::fs::create_dir_all(&run).unwrap();
        let bound = json!({"session": "s-bound", "login": "bo-claude", "task": "ada/tsp#41", "state": "idle", "at": AT});
        std::fs::write(run.join("1.json"), bound.to_string()).unwrap();
        let session = |app: &str, id: &str, cwd: &Path| Session {
            app: app.into(),
            id: id.into(),
            cwd: Some(cwd.to_string_lossy().into_owned()),
            started_at: None,
            last_active_at: None,
        };
        let all = [
            session("claude", "s-first", &dir),
            session("claude", "s-resumed", &dir.join("src")),
            session("claude", "s-bound", &home.join("code")),
            // another task's, another client's in the same folder, the person's own, and one with no usage yet
            session("claude", "s-other", &other),
            session("codex", "s-codex", &dir),
            session("claude", "s-own", &home.join("code")),
            session("claude", "s-new", &dir),
        ];
        let scans = std::cell::Cell::new(0);
        let sessions = || {
            scans.set(scans.get() + 1);
            all.to_vec()
        };
        let asked = std::cell::RefCell::new(Vec::new());
        let cost = |s: &Session| {
            asked.borrow_mut().push(s.id.clone());
            (s.id != "s-new").then_some(Cost {
                tokens: 1000,
                usd: 0.5,
                seconds: 600,
            })
        };
        let read = receipt(home, &link, "bo-claude", "ada-tsp-41", &sessions, &cost).unwrap();
        assert_eq!(
            (read.seconds, read.tokens, read.usd),
            (Some(1800), Some(3000), Some(1.5))
        );
        assert_eq!(
            *asked.borrow(),
            ["s-first", "s-resumed", "s-bound", "s-new"]
        );
        let changed = read.changes.as_ref().unwrap();
        assert_eq!((changed.commits, changed.files, changed.added), (1, 1, 2));
        assert_eq!(
            serde_json::to_value(&read).unwrap()["changes"]["base"],
            "main"
        );

        // sessions the usage records do not have yet: the folder's changes alone
        let unread = receipt(home, &link, "bo-claude", "ada-tsp-41", &sessions, &|_| None).unwrap();
        assert_eq!(
            (unread.seconds, unread.tokens, unread.usd),
            (None, None, None)
        );
        assert!(unread.changes.is_some());
        // a job that is no clone of a task (the earlier app's, one that is gone, a repository of the person's own
        // beside the clones): an empty receipt, and neither the folder nor the sessions are read for it
        assert_eq!(scans.replace(0), 2);
        let gone = receipt(home, &link, "bo-claude", "1103-tsp-41", &sessions, &cost).unwrap();
        assert_eq!(gone, Receipt::default());
        std::fs::rename(&other, link::work_dir(home).join("scratch")).unwrap();
        let own = receipt(home, &link, "bo-claude", "scratch", &sessions, &cost).unwrap();
        assert_eq!(own, Receipt::default());
        // only this computer's agents, and only a folder of the tasks' own by its name
        assert_eq!(
            receipt(home, &link, "nobody", "ada-tsp-41", &sessions, &cost).unwrap_err(),
            "shoal.errors.noAgent"
        );
        for outside in ["", "..", "../x", "ada-tsp-41/../..", ".git", "a\\b"] {
            assert_eq!(
                receipt(home, &link, "bo-claude", outside, &sessions, &cost).unwrap_err(),
                "shoal.errors.badTask",
                "{outside}"
            );
        }
        assert_eq!(scans.get(), 0);

        // a project cloned to propose an issue for is no task a session is bound to: the sessions started in its
        // clone count, also one that went on to the issue it opened; one started elsewhere does not
        let project = clone_for(home, site, "ada/tsp", 0, "bo-claude");
        let went_on = json!({"session": "s-proposed", "login": "bo-claude", "task": "ada/tsp#44", "state": "idle", "at": AT});
        std::fs::write(run.join("2.json"), went_on.to_string()).unwrap();
        let all = [
            session("claude", "s-proposed", &project),
            session("claude", "s-first", &dir),
            session("claude", "s-own", &home.join("code")),
        ];
        asked.borrow_mut().clear();
        let proposed = receipt(home, &link, "bo-claude", "ada-tsp", &|| all.to_vec(), &cost);
        let proposed = proposed.unwrap();
        assert_eq!((proposed.seconds, proposed.tokens), (Some(600), Some(1000)));
        assert_eq!(*asked.borrow(), ["s-proposed"]);
    }

    #[tokio::test]
    #[serial_test::serial(test_home)]
    async fn the_pages_read_only_what_this_computer_s_agents_said() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let before = std::env::var_os("SHOAL_WORKBENCH_TEST_HOME");
        std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", home);
        std::env::remove_var("SHOAL_SITE");
        let site = Site::start(|seen| {
            Answer::json(
                200,
                if seen.path.ends_with("/reviews") {
                    json!([{"state": "APPROVED", "submitted_at": "2026-11-30T10:00:00.000Z"}])
                } else {
                    json!({"notes": [{"text": "Done.", "by": "bo-claude", "at": "2026-11-30T10:00:00.000Z"}]})
                },
            )
        })
        .await;
        sign_in(
            home,
            &site.origin,
            &json!({"device": "mbp", "operator": "bo", "agents": {"claude-code": "bo-claude", "codex": "bo-codex"}}),
        );
        key(home, &site.origin, "bo-claude", "t-claude");

        // the app's first start: no run told a line yet, so none was missed
        let (mut heard, left) = hearing();
        assert!(left.is_empty());
        let run = workspace::run_dir(home);
        let soon = (now_millis() + 1000) as f64 / 1000.0;
        mark(&run, "s1", json!([{"text": "Started.", "at": soon}]));
        // an agent that is not this computer's (another site's, one signed out)
        let theirs = json!({"session": "s9", "login": "eve-codex", "said": [{"text": "Elsewhere.", "at": soon}]});
        std::fs::write(run.join("s9.json"), theirs.to_string()).unwrap();
        let said: Vec<_> = shoal_said().into_iter().map(|l| l.text).collect();
        assert_eq!(said, ["Started."]);
        let news: Vec<_> = shoal_heard(&mut heard)
            .into_iter()
            .map(|l| l.text)
            .collect();
        assert_eq!(news, ["Started."]);
        assert!(shoal_heard(&mut heard).is_empty());

        // its next start: a line left while it was closed is said then, once
        keep_told(&data(), now_millis() - 600_000);
        let away = (now_millis() - 300_000) / 1000;
        mark(
            &run,
            "s1",
            json!([{"text": "While you were away.", "at": away}]),
        );
        let theirs = json!({"session": "s9", "login": "eve-codex", "said": [{"text": "Elsewhere.", "at": away}]});
        std::fs::write(run.join("s9.json"), theirs.to_string()).unwrap();
        let left: Vec<_> = hearing().1.into_iter().map(|l| l.text).collect();
        assert_eq!(left, ["While you were away."]);
        assert!(hearing().1.is_empty());

        // the site is asked as the agent itself, with its own key; an agent whose key is gone asks as nobody
        let notes = shoal_task_said("ada/tsp".into(), 41, "bo-claude".into()).await;
        assert_eq!(notes.unwrap()[0].text, "Done.");
        let review = shoal_pull_review("ada/tsp".into(), 9, "bo-codex".into()).await;
        assert_eq!(review.unwrap().unwrap().state, "approved");
        assert_eq!(
            site.lines(),
            [
                "GET /api/repos/ada/tsp/issues/41/progress Bearer t-claude",
                "GET /api/repos/ada/tsp/pulls/9/reviews?per_page=100"
            ]
        );
        assert_eq!(
            shoal_task_said("ada/tsp".into(), 41, "../x".into())
                .await
                .unwrap_err(),
            "shoal.errors.noAgent"
        );
        assert_eq!(
            shoal_receipt("nobody", "ada-tsp-41", &Vec::new, &|_| None).unwrap_err(),
            "shoal.errors.noAgent"
        );
        assert_eq!(
            shoal_receipt("bo-claude", "ada-tsp-41", &Vec::new, &|_| None),
            Ok(Receipt::default())
        );
        match before {
            Some(before) => std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", before),
            None => std::env::remove_var("SHOAL_WORKBENCH_TEST_HOME"),
        }
    }
}
