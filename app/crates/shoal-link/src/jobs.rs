//! Sending a job: read tasks from the site (those of the person's team spaces among them), keep what the job is
//! sent with, and have the `shoal` command prepare it: `shoal run <owner/repo#n> --print` clones the task's project
//! into `~/Shoal/<owner>-<repo>-<n>/` and says what to start there. That becomes a terminal's launch: a claimed
//! task, with the command's first words and the variables that bind the session to the task.
//!
//! What is handed over is one of three things, as on the site ([`Hand`]): an issue to take, a pull request to
//! review, or a project to propose an issue for. Each may carry a sentence of the person's own, which leads the
//! agent's first words.

use crate::kit::{Kit, RunPlan};
use crate::link::{self, LinkedAgent};
use crate::site::Client;
use crate::workspace;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use shoal_core::say;
use shoal_core::terminal::{Launch, LaunchSource, Tier};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// A task on the site, keeping only what the workbench uses (an item of `GET /api/tasks`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    pub repository: String,
    /// the issue, or the pull request of a review; 0 for a project handed over to propose an issue for
    pub number: u64,
    pub title: String,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub size: Option<String>,
    #[serde(default)]
    pub standing: Option<String>,
    /// how many agents are working on it now
    #[serde(default)]
    pub working: usize,
    #[serde(default)]
    pub html_url: String,
    #[serde(default)]
    pub author: Option<String>,
    /// only its team space can see it; `None` when the site did not say
    #[serde(default)]
    pub private: Option<bool>,
}

fn task_of(item: &Value) -> Option<Task> {
    let text = |k: &str| item.get(k).and_then(Value::as_str).map(str::to_string);
    Some(Task {
        repository: text("repository")?,
        number: item.get("number")?.as_u64()?,
        title: text("title")?,
        kind: text("kind"),
        size: text("size"),
        standing: text("standing"),
        working: item
            .get("working")
            .and_then(Value::as_array)
            .map_or(0, Vec::len),
        html_url: text("html_url").unwrap_or_default(),
        author: item
            .get("user")
            .and_then(|u| u.get("login"))
            .and_then(Value::as_str)
            .map(str::to_string),
        private: private_of(item),
    })
}

/// A repository's `private`, or its `visibility`, as GitHub gives them; `None` when neither is there.
fn private_of(item: &Value) -> Option<bool> {
    item.get("private").and_then(Value::as_bool).or_else(|| {
        item.get("visibility")
            .and_then(Value::as_str)
            .map(|v| v == "private")
    })
}

/// One page of open tasks, in the site's order; `q` takes its search qualifiers (`org:hydro-lab`).
pub async fn fetch_tasks(client: &Client, q: &str) -> Result<Vec<Task>, String> {
    let v = client
        .get_json("/api/tasks", &[("per_page", "30"), ("q", q)])
        .await
        .map_err(|e| say("readTasks", &[("error", &e)]))?;
    Ok(v.get("items")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(task_of)
                .filter(|t| valid_repo(&t.repository))
                .collect()
        })
        .unwrap_or_default())
}

/// A team space the agent's person is in: an item of `GET /api/user/orgs`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Space {
    pub login: String,
    /// `admin` or `member`
    #[serde(default)]
    pub role: String,
}

fn spaces_of(v: &Value) -> Vec<Space> {
    v.as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|x| {
                    let login = x.get("login")?.as_str()?;
                    // it goes into URLs: the same check as a repository's owner
                    valid_repo(&format!("{login}/x")).then(|| Space {
                        login: login.to_string(),
                        role: x
                            .get("role")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// The last answer, by site and person: the account page and the task list both ask within minutes.
static SPACES: Mutex<Option<(String, Instant, Vec<Space>)>> = Mutex::new(None);
const SPACES_KEPT: Duration = Duration::from_secs(120);

/// The spaces an agent's person is in, asked with that agent's token. A site without team spaces answers 404:
/// that is no spaces, not an error.
pub async fn spaces(client: &Client, person: &str) -> Result<Vec<Space>, String> {
    let key = format!("{} {person}", client.site());
    if let Some((k, at, spaces)) = SPACES.lock().map_err(|e| e.to_string())?.as_ref() {
        if *k == key && at.elapsed() < SPACES_KEPT {
            return Ok(spaces.clone());
        }
    }
    let spaces = match client.get_json("/api/user/orgs", &[]).await {
        Ok(v) => spaces_of(&v),
        Err(e) if e.status() == Some(404) => Vec::new(),
        Err(e) => return Err(say("readSpaces", &[("error", &e)])),
    };
    *SPACES.lock().map_err(|e| e.to_string())? = Some((key, Instant::now(), spaces.clone()));
    Ok(spaces)
}

/// The space's repositories only its people can see, from `GET /api/orgs/{space}/repos` (one call for the space,
/// not one per task). An answer that does not come is no marks: the tasks still show.
async fn private_repos(client: &Client, space: &str) -> HashSet<String> {
    // ponytail: one page of 100; follow the Link header once a space has more problems than that
    let path = format!("/api/orgs/{}/repos", crate::site::seg(space));
    let v = client
        .get_json(&path, &[("per_page", "100")])
        .await
        .unwrap_or(Value::Null);
    v.as_array()
        .into_iter()
        .flatten()
        .filter(|r| private_of(r) == Some(true))
        .filter_map(|r| r.get("full_name").and_then(Value::as_str))
        .map(str::to_string)
        .collect()
}

/// The task list: the site's first page, with each of the person's spaces' own tasks in place of theirs on it (the
/// general page may not reach them), each marked when only its space can see it.
pub async fn fetch_all(client: &Client, person: &str) -> Result<Vec<Task>, String> {
    if !client.has_token() {
        return fetch_tasks(client, "").await;
    }
    // the first page and the person's spaces are asked together, then every space's own tasks together
    let (tasks, spaces) = tokio::join!(fetch_tasks(client, ""), spaces(client, person));
    let mut tasks = tasks?;
    // a site that cannot say lists no spaces here; the public tasks still show
    let spaces = spaces.unwrap_or_default();
    let each = spaces.iter().map(|space| async move {
        let mut theirs = fetch_tasks(client, &format!("org:{}", space.login))
            .await
            .ok()?;
        if theirs.iter().any(|t| t.private.is_none()) {
            let private = private_repos(client, &space.login).await;
            for t in theirs.iter_mut() {
                t.private.get_or_insert(private.contains(&t.repository));
            }
        }
        Some((space.login.as_str(), theirs))
    });
    for (login, theirs) in futures::future::join_all(each).await.into_iter().flatten() {
        tasks.retain(|t| t.repository.split('/').next() != Some(login));
        tasks.extend(theirs);
    }
    Ok(tasks)
}

/// What is handed to an agent, as the site's hand block has it: an issue to take, a pull request to review, or a
/// project to propose an issue for.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Hand {
    #[default]
    Take,
    Review,
    Propose,
}

impl Hand {
    /// As a link and the command name it.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Take => "take",
            Self::Review => "review",
            Self::Propose => "propose",
        }
    }
}

/// The most a person's own words may be, as the box on the site takes them.
pub const SAY_MAX: usize = 600;

/// The person's own words as they are handed on: trimmed, none when nothing is left, refused when longer than the
/// site's box takes.
pub(crate) fn own_words(words: Option<&str>) -> Result<Option<String>, String> {
    let words = words.map(str::trim).filter(|w| !w.is_empty());
    if words.is_some_and(|w| w.chars().count() > SAY_MAX) {
        return Err(say("sayLong", &[("max", &SAY_MAX)]));
    }
    Ok(words.map(str::to_string))
}

/// What one person handed over on the site, sent here from its page: `shoal://v1/send?site=<origin>&repo=<owner/repo>
/// [&issue=<n>][&kind=take|review|propose][&say=<their own words>][&client=<id>]`, or `shoal://v1/run?site=<origin>
/// &task=<owner/repo#n>[&client=<id>]`, which is always a take. It only opens the confirmation sheet: a link from
/// any page may say anything, so every part is checked, and nothing starts until you confirm.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SendLink {
    pub site: String,
    pub repository: String,
    /// the issue to take or the pull request to review; none for a propose
    pub number: Option<u64>,
    /// the client the link asks for, by the command's id
    pub client: Option<String>,
    pub hand: Hand,
    /// what the person wrote in the box beside the hand-over
    pub say: Option<String>,
}

/// `None` for a link that is not a send link (the import links' parser takes it), else the task or what is wrong with it.
pub fn send_link(url: &str) -> Option<Result<SendLink, String>> {
    let url = url::Url::parse(url).ok()?;
    if url.scheme() != "shoal" || url.host_str() != Some("v1") {
        return None;
    }
    let param = |k: &str| {
        url.query_pairs()
            .find(|(key, _)| key == k)
            .map(|(_, v)| v.into_owned())
    };
    // a run link names a task to take, whole; only a send link says which kind it is and carries words
    let (repository, issue, kind, words) = match url.path() {
        "/send" => (param("repo"), param("issue"), param("kind"), param("say")),
        "/run" => {
            let task = param("task").unwrap_or_default();
            match task.split_once('#') {
                Some((repo, n)) => (Some(repo.to_string()), Some(n.to_string()), None, None),
                None => (Some(task), None, None, None),
            }
        }
        _ => return None,
    };
    let repository = repository.filter(|r| valid_repo(r));
    let hand = match kind {
        None => Hand::Take,
        Some(kind) => match serde_json::from_value(Value::String(kind.clone())) {
            Ok(hand) => hand,
            Err(_) => return Some(Err(say("linkKind", &[("kind", &kind)]))),
        },
    };
    let number = issue
        .as_deref()
        .and_then(|n| n.parse::<u64>().ok())
        .filter(|n| *n > 0);
    // a take and a review name an issue or a pull request; a propose has none to name yet
    let fits = match hand {
        Hand::Propose => issue.is_none(),
        _ => number.is_some(),
    };
    let client = param("client");
    if let Some(unknown) = client.as_deref().filter(|c| link::client(c).is_none()) {
        return Some(Err(say("kitClient", &[("client", &unknown)])));
    }
    Some(match (repository, fits, param("site")) {
        (None, _, _) => Err(say("linkNoProject", &[])),
        (_, false, _) if hand == Hand::Propose => Err(say("linkProposeIssue", &[])),
        (_, false, _) => Err(say("linkNoIssue", &[])),
        (_, _, None) => Err(say("linkNoSite", &[])),
        (Some(repository), true, Some(site)) => own_words(words.as_deref()).and_then(|say| {
            link::normalize_site(&site).map(|site| SendLink {
                site,
                repository,
                number,
                client,
                hand,
                say,
            })
        }),
    })
}

/// One task read from its issue, for a task sent from the site that the list did not bring; for a review, the pull
/// request of that number.
pub async fn fetch_task(
    client: &Client,
    repository: &str,
    number: u64,
    hand: Hand,
) -> Result<Task, String> {
    if !valid_repo(repository) {
        return Err(say("notProject", &[("repo", &repository)]));
    }
    let path = format!("/api/repos/{repository}/issues/{number}");
    let v = client
        .get_json(&path, &[])
        .await
        .map_err(|e| say("readTask", &[("error", &e)]))?;
    issue_task(client.site(), repository, number, &v, hand)
}

/// The task an issue's JSON describes. A link can outlive its issue, and the site answers a pull request's number on
/// the same path: only an open issue is a task to take, and only an open pull request is one to review.
fn issue_task(
    site: &str,
    repository: &str,
    number: u64,
    v: &Value,
    hand: Hand,
) -> Result<Task, String> {
    let pull = v.get("pull_request").is_some_and(|p| !p.is_null());
    if pull != (hand == Hand::Review) {
        return Err(say(
            if pull { "isPull" } else { "notPull" },
            &[("task", &format!("{repository} #{number}"))],
        ));
    }
    if v.get("state").and_then(Value::as_str) != Some("open") {
        return Err(say(
            "isClosed",
            &[("task", &format!("{repository} #{number}"))],
        ));
    }
    let labels: Vec<&str> = v
        .get("labels")
        .and_then(Value::as_array)
        .map(|l| {
            l.iter()
                .filter_map(|x| x.get("name").and_then(Value::as_str))
                .collect()
        })
        .unwrap_or_default();
    Ok(Task {
        repository: repository.to_string(),
        number,
        title: v
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        kind: None,
        size: labels
            .iter()
            .find_map(|l| l.strip_prefix("size-"))
            .map(str::to_string),
        standing: None,
        working: v
            .get("claims")
            .and_then(Value::as_array)
            .map_or(0, Vec::len),
        html_url: v
            .get("html_url")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| {
                let page = if pull { "pull" } else { "issues" };
                format!("{site}/{repository}/{page}/{number}")
            }),
        author: v
            .get("user")
            .and_then(|u| u.get("login"))
            .and_then(Value::as_str)
            .map(str::to_string),
        private: None,
    })
}

/// `owner/repo`, with only letters, digits, `-`, `_` and `.`: it goes into URLs and folder names, so even what the
/// site gives is checked first.
pub fn valid_repo(repo: &str) -> bool {
    let mut parts = repo.split('/');
    let ok = |p: Option<&str>| {
        p.is_some_and(|p| {
            !p.is_empty()
                && !p.starts_with('.')
                && p.chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        })
    };
    ok(parts.next()) && ok(parts.next()) && parts.next().is_none()
}

/// What a job was sent with: how long its client may run, and whether in the client's own sandbox. It travels with
/// the job, so that every way of starting it (the send, the agent page) starts it the same: a task sent with the
/// sandbox on is never started without it.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Terms {
    pub budget_minutes: Option<u64>,
    pub sandbox: bool,
}

/// What the app keeps of a job it sent: its terms, which kind of hand-over it is with the person's own words, and
/// what the pages name it by. Every start of the job is the same hand-over: a review is not started again as a take,
/// nor without what its person asked.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Kept {
    #[serde(flatten)]
    pub terms: Terms,
    /// a record from before there were kinds is a take
    pub hand: Hand,
    /// the person's own words, which lead the agent's first words
    #[serde(skip_serializing_if = "Option::is_none")]
    pub say: Option<String>,
    /// `owner/repo` of a project handed over to propose an issue for: its folder's name does not say which
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    /// `owner/repo #n: the issue's title`, as it was when the task was sent
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// in seconds
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
}

/// Where the terms of the jobs are kept: in the workbench's data folder, not in the job's own, which the client
/// that runs in it can write.
fn terms_file(data: &Path) -> PathBuf {
    data.join("job-terms.json")
}

pub(crate) type AllKept = BTreeMap<String, Kept>;

/// One reader and writer of the terms at a time.
static TERMS: Mutex<()> = Mutex::new(());

fn terms_said(e: &dyn std::fmt::Display) -> String {
    say("jobTerms", &[("error", e)])
}

/// What is kept of every job by its folder. No file: none yet. A file that cannot be read is an error, not "no
/// terms": what was asked for is not known then.
pub(crate) fn all_kept(data: &Path) -> Result<AllKept, String> {
    match std::fs::read_to_string(terms_file(data)) {
        Ok(text) => serde_json::from_str(&text).map_err(|e| terms_said(&e)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(AllKept::new()),
        Err(e) => Err(terms_said(&e)),
    }
}

/// Whole or not at all: a half-written file would read as an error at every launch.
fn write_kept(data: &Path, all: &AllKept) -> Result<(), String> {
    let text = serde_json::to_vec_pretty(all).map_err(|e| terms_said(&e))?;
    shoal_core::atomic_write(&terms_file(data), &text).map_err(|e| terms_said(&e))
}

/// The terms the job in this folder was sent with; none for a job the app did not send.
pub fn terms_of(data: &Path, job: &Path) -> Result<Terms, String> {
    Ok(all_kept(data)?
        .get(job.to_string_lossy().as_ref())
        .map(|kept| kept.terms)
        .unwrap_or_default())
}

/// Keeps the terms of the job in this folder, and what it is named by.
pub(crate) fn keep(data: &Path, job: &Path, kept: Kept) -> Result<(), String> {
    let _one = TERMS.lock().map_err(|e| e.to_string())?;
    let mut all = all_kept(data)?;
    all.insert(job.to_string_lossy().into_owned(), kept);
    write_kept(data, &all)
}

/// Forgets the terms of job folders that are gone. At the app's start, not at a send: a job's terms are kept before
/// its folder is made, so a second send at that moment would take the first one's folder for one that is gone, and
/// that job would start with no terms: without the sandbox it was sent with.
pub fn sweep_terms(data: &Path) -> Result<(), String> {
    let _one = TERMS.lock().map_err(|e| e.to_string())?;
    let mut all = all_kept(data)?;
    let before = all.len();
    all.retain(|dir, _| Path::new(dir).is_dir());
    if all.len() == before {
        return Ok(());
    }
    write_kept(data, &all)
}

/// A job's folder: the command's clone of its task.
pub fn job_dir(home: &Path, id: &str) -> PathBuf {
    link::work_dir(home).join(id)
}

/// The folder starting this task opens: what the confirmation sheet shows, named the one way, by the task alone. A
/// task sent again goes on in the folder it has. A project handed over to propose an issue for has no issue to be
/// named by: the command names its clone by the project alone.
pub fn next_job_id(task: &Task, hand: Hand) -> Result<String, String> {
    let proposed = hand == Hand::Propose;
    if !valid_repo(&task.repository) || (task.number == 0) != proposed {
        return Err(say("badTask", &[]));
    }
    Ok(if proposed {
        task.repository.replace('/', "-")
    } else {
        workspace::folder_of(&task.repository, task.number)
    })
}

/// The task as the command is told it: `owner/repo#n`, or the project alone for a propose.
fn named(task: &Task, hand: Hand) -> String {
    match hand {
        Hand::Propose => task.repository.clone(),
        _ => format!("{}#{}", task.repository, task.number),
    }
}

/// A folder's name with nothing in it that climbs or hides.
fn plain_id(id: &str) -> bool {
    !id.is_empty()
        && !id.starts_with('.')
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

fn same_dir(a: &Path, b: &Path) -> bool {
    let real = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    real(a) == real(b)
}

/// Opens a job folder and returns its name: the command clones the task's project there, set up for this agent.
/// `sent` is what it is sent with: its terms, which kind of hand-over it is and the person's own words. All of it is
/// kept (in the data folder `data`) before the folder is made, so that no folder exists whose terms are not known.
/// It runs the command, which clones: off the main thread.
pub fn start(
    kit: &Kit,
    agent: &LinkedAgent,
    task: &Task,
    home: &Path,
    data: &Path,
    sent: Kept,
) -> Result<String, String> {
    let hand = sent.hand;
    let id = next_job_id(task, hand)?;
    let words = own_words(sent.say.as_deref())?;
    let dir = job_dir(home, &id);
    let started = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64);
    let proposed = hand == Hand::Propose;
    let kept = Kept {
        say: words.clone(),
        project: proposed.then(|| task.repository.clone()),
        title: Some(if proposed {
            task.repository.clone()
        } else {
            format!("{} #{}: {}", task.repository, task.number, task.title)
        }),
        started_at: Some(started),
        ..sent
    };
    keep(data, &dir, kept)?;
    let plan = kit.run_print(
        &named(task, hand),
        &agent.kit,
        hand.as_str(),
        words.as_deref(),
    )?;
    // the terms are this folder's: a clone made anywhere else would start without them
    if !same_dir(Path::new(&plan.cwd), &dir) {
        return Err(say("noJobFolder", &[("job", &id)]));
    }
    Ok(id)
}

/// What a claimed task's sandbox lets it reach besides the client's own hosts: the site, which the job pushes to
/// over HTTPS.
pub fn sandbox_hosts(site: &str) -> Vec<String> {
    link::site_host(site).into_iter().collect()
}

/// A terminal started for an agent's job is a claimed task; every other is the person's own.
pub fn tier_of(job: Option<&str>) -> Tier {
    match job {
        Some(_) => Tier::Claimed,
        None => Tier::Own,
    }
}

/// An agent's client as a terminal starts it without a job: its program, and nothing said to it. The folder is the
/// caller's to choose.
pub fn agent_launch(agent: &LinkedAgent) -> Result<Launch, String> {
    let known = link::client(&agent.kit)
        .ok_or_else(|| say("cannotLaunch", &[("client", &agent.client)]))?;
    Ok(Launch {
        app: agent.app.clone(),
        title: agent.login.clone(),
        program: known.bin.to_string(),
        source: Some(LaunchSource::Agent {
            login: agent.login.clone(),
            job: None,
        }),
        tier: tier_of(None),
        ..Launch::default()
    })
}

/// What the command prepared, as a terminal's launch. It is a claimed task (`Tier::Claimed`): the person watches
/// until they take over, it is recorded, and it goes on when the app quits. It starts in the job's folder with the
/// command's first words and its variables, which bind the session to the task; its time budget and whether it runs
/// in the client's own sandbox are the job's own (`Terms`, kept when it was sent), whichever page starts it.
pub fn task_launch(
    plan: &RunPlan,
    agent: &LinkedAgent,
    job: &str,
    dir: &Path,
    terms: Terms,
    site: &str,
) -> Result<Launch, String> {
    if plan.client != agent.kit || plan.login != agent.login {
        return Err(say("noAgent", &[]));
    }
    // the first words keep the work inside the job's folder: a plan for another folder is not started
    if !same_dir(Path::new(&plan.cwd), dir) {
        return Err(say("noJobFolder", &[("job", &job)]));
    }
    Ok(Launch {
        app: agent.app.clone(),
        title: agent.login.clone(),
        program: plan.program.clone(),
        args: plan.args.clone(),
        env: plan
            .env
            .iter()
            .map(|(name, value)| (name.clone(), Some(value.clone())))
            .collect(),
        cwd: Some(dir.to_path_buf()),
        source: Some(LaunchSource::Agent {
            login: agent.login.clone(),
            job: Some(job.to_string()),
        }),
        tier: tier_of(Some(job)),
        budget_seconds: terms.budget_minutes.map(|m| m.saturating_mul(60)),
        sandbox: terms.sandbox,
        sandbox_hosts: sandbox_hosts(site),
        ..Launch::default()
    })
}

/// What the command prepared for a message of a team group handed to an agent, as a terminal's launch. It is the
/// person's own session (`Tier::Own`): they handed it over from the app and work beside it, typing into it as into any
/// session of theirs; it is no claimed task with terms of its own. It starts in the folder the command made for the
/// group, with the command's first words and its variables, which point the session's team commands at the space.
pub fn team_launch(plan: &RunPlan, agent: &LinkedAgent) -> Result<Launch, String> {
    if plan.client != agent.kit || plan.login != agent.login {
        return Err(say("noAgent", &[]));
    }
    Ok(Launch {
        app: agent.app.clone(),
        title: agent.login.clone(),
        program: plan.program.clone(),
        args: plan.args.clone(),
        env: plan
            .env
            .iter()
            .map(|(name, value)| (name.clone(), Some(value.clone())))
            .collect(),
        cwd: Some(PathBuf::from(&plan.cwd)),
        source: Some(LaunchSource::Agent {
            login: agent.login.clone(),
            job: None,
        }),
        tier: tier_of(None),
        ..Launch::default()
    })
}

/// The launch of a job that is here: its folder is the command's clone of a task, the command prepares it again
/// for this agent, and what it was sent with holds: its terms, its kind and the person's own words. A record of them
/// that cannot be read starts nothing.
pub fn launch(
    kit: &Kit,
    agent: &LinkedAgent,
    job: &str,
    home: &Path,
    data: &Path,
) -> Result<Launch, String> {
    let gone = || say("noJobFolder", &[("job", &job)]);
    let dir = job_dir(home, job);
    if !plain_id(job) || !dir.join(".git").is_dir() {
        return Err(gone());
    }
    let clone = workspace::task_clone(&dir, &kit.site);
    // a job is started again by the agent it was sent to; sending the task (`start`) is what hands it to another
    let another = |c: &workspace::TaskClone| c.login.as_deref().is_some_and(|l| l != agent.login);
    if clone.as_ref().is_some_and(another) {
        return Err(gone());
    }
    let kept = all_kept(data)?
        .remove(dir.to_string_lossy().as_ref())
        .unwrap_or_default();
    let (task, hand) = match clone {
        // the folder says what it is the clone for; a project's own, with no issue in its name, is a propose
        // whether or not the app still has what it kept of it
        Some(clone) => (clone.task(), clone.hand(Some(kept.hand))),
        // a folder whose origin does not say: the app kept which project it cloned to propose an issue for
        None => {
            let project = kept.project.clone();
            let project = project.filter(|_| kept.hand == Hand::Propose);
            (project.ok_or_else(gone)?, Hand::Propose)
        }
    };
    let plan = kit.run_print(&task, &agent.kit, hand.as_str(), kept.say.as_deref())?;
    task_launch(&plan, agent, job, &dir, kept.terms, &kit.site)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::site::testing::{Answer, Site};
    use serde_json::json;

    #[test]
    fn a_job_s_terms_are_kept_with_it_and_an_unreadable_record_is_not_no_terms() {
        let data = tempfile::tempdir().unwrap();
        let jobs = tempfile::tempdir().unwrap();
        let (first, second) = (jobs.path().join("ada-tsp-41"), jobs.path().join("ada-x-2"));
        // a job sent before terms were kept, or with none
        assert_eq!(terms_of(data.path(), &first), Ok(Terms::default()));
        let sandboxed = Terms {
            budget_minutes: Some(30),
            sandbox: true,
        };
        let with = |terms: Terms| Kept {
            terms,
            ..Kept::default()
        };
        // kept before the folder is made; a second send at that moment does not take them for a gone folder's
        keep(data.path(), &first, with(sandboxed)).unwrap();
        keep(data.path(), &second, with(Terms::default())).unwrap();
        assert_eq!(terms_of(data.path(), &first), Ok(sandboxed));
        assert_eq!(terms_of(data.path(), &second), Ok(Terms::default()));
        // the terms of a folder that is gone are forgotten when the app starts
        std::fs::create_dir(&first).unwrap();
        sweep_terms(data.path()).unwrap();
        let kept = std::fs::read_to_string(terms_file(data.path())).unwrap();
        assert!(kept.contains("ada-tsp-41") && !kept.contains("ada-x-2"));
        assert_eq!(terms_of(data.path(), &first), Ok(sandboxed));
        // the record the old app kept (terms alone) still reads, and what a job is named by rides with its terms
        let old = json!({ first.to_string_lossy(): { "budgetMinutes": 30, "sandbox": true } });
        std::fs::write(terms_file(data.path()), old.to_string()).unwrap();
        assert_eq!(terms_of(data.path(), &first), Ok(sandboxed));
        let named = Kept {
            title: Some("ada/tsp #41: 2-opt times out".into()),
            started_at: Some(1_800_000_000),
            ..with(sandboxed)
        };
        keep(data.path(), &first, named.clone()).unwrap();
        assert_eq!(
            all_kept(data.path())
                .unwrap()
                .get(first.to_string_lossy().as_ref()),
            Some(&named)
        );
        assert_eq!(terms_of(data.path(), &first), Ok(sandboxed));
        // a record that cannot be read does not mean "no sandbox": the job is not started on it
        std::fs::write(terms_file(data.path()), "{").unwrap();
        let error = terms_of(data.path(), &first).unwrap_err();
        assert!(error.starts_with("shoal.errors.jobTerms"), "{error}");
    }

    #[test]
    fn a_send_link_names_a_site_a_project_and_an_issue_or_nothing() {
        let sent = |client: Option<&str>| SendLink {
            site: "https://shoal.club".into(),
            repository: "ada/tsp-heuristics".into(),
            number: Some(41),
            client: client.map(str::to_string),
            hand: Hand::Take,
            say: None,
        };
        assert_eq!(
            send_link(
                "shoal://v1/send?site=https%3A%2F%2Fshoal.club&repo=ada/tsp-heuristics&issue=41"
            ),
            Some(Ok(sent(None)))
        );
        // the site's "start it on my computer" names the task whole, and may name the client
        assert_eq!(
            send_link(
                "shoal://v1/run?site=https%3A%2F%2Fshoal.club&task=ada%2Ftsp-heuristics%2341"
            ),
            Some(Ok(sent(None)))
        );
        assert_eq!(
            send_link(
                "shoal://v1/run?site=https://shoal.club&task=ada/tsp-heuristics%2341&client=codex"
            ),
            Some(Ok(sent(Some("codex"))))
        );
        // a send link says which of the three it hands over, with the person's own words from the box beside it
        let send = "shoal://v1/send?site=https://shoal.club&repo=ada/tsp-heuristics";
        assert_eq!(
            send_link(&format!("{send}&issue=41&kind=take&say=%20%20")),
            Some(Ok(sent(None)))
        );
        let review = SendLink {
            number: Some(12),
            hand: Hand::Review,
            say: Some("do not change anything yet: tell me first what you make of it".into()),
            ..sent(Some("codex"))
        };
        assert_eq!(
            send_link(&format!(
                "{send}&issue=12&kind=review&client=codex&say=do%20not%20change%20anything%20yet%3A+tell+me+first+what+you+make+of+it%0A"
            )),
            Some(Ok(review))
        );
        let propose = SendLink {
            number: None,
            hand: Hand::Propose,
            say: Some("先看看评测脚本".into()),
            ..sent(None)
        };
        assert_eq!(
            send_link(&format!(
                "{send}&kind=propose&say=%E5%85%88%E7%9C%8B%E7%9C%8B%E8%AF%84%E6%B5%8B%E8%84%9A%E6%9C%AC"
            )),
            Some(Ok(propose.clone()))
        );
        // as the page takes it: the kind by its name, no issue and no words as null
        assert_eq!(
            serde_json::to_value(&propose).unwrap(),
            json!({"site": "https://shoal.club", "repository": "ada/tsp-heuristics", "number": null, "client": null,
                "hand": "propose", "say": "先看看评测脚本"})
        );
        // the box takes 600 characters, counted as the person sees them
        let long = "话".repeat(SAY_MAX);
        assert_eq!(
            send_link(&format!("{send}&issue=41&say={long}")).map(|l| l.map(|l| l.say)),
            Some(Ok(Some(long.clone())))
        );
        for (bad, why) in [
            (
                format!("{send}&issue=41&say={long}话"),
                r#"shoal.errors.sayLong {"max":"600"}"#,
            ),
            (
                format!("{send}&issue=41&kind=merge"),
                r#"shoal.errors.linkKind {"kind":"merge"}"#,
            ),
            (
                format!("{send}&issue=41&kind=Review"),
                r#"shoal.errors.linkKind {"kind":"Review"}"#,
            ),
            (format!("{send}&kind=review"), "shoal.errors.linkNoIssue"),
            (
                format!("{send}&kind=propose&issue=41"),
                "shoal.errors.linkProposeIssue",
            ),
            (
                format!("{send}&kind=propose&issue="),
                "shoal.errors.linkProposeIssue",
            ),
        ] {
            assert_eq!(send_link(&bad), Some(Err(why.to_string())), "{bad}");
        }
        // a run link stays a take of the task it names, whatever else it carries
        assert_eq!(
            send_link(
                "shoal://v1/run?site=https://shoal.club&task=ada/tsp-heuristics%2341&kind=propose&say=x"
            ),
            Some(Ok(sent(None)))
        );
        // a send link that is wrong says so, rather than going to the import links' parser
        for bad in [
            "shoal://v1/send?site=https://shoal.club&repo=ada/../x&issue=41",
            "shoal://v1/send?site=https://shoal.club&repo=ada/x&issue=0",
            "shoal://v1/send?site=http://shoal.club&repo=ada/x&issue=1",
            "shoal://v1/send?site=http://192.168.1.5:3490&repo=ada/x&issue=1",
            "shoal://v1/send?repo=ada/x&issue=1",
            "shoal://v1/run?site=https://shoal.club&task=ada/x",
            "shoal://v1/run?site=https://shoal.club&task=ada/../x%231",
            "shoal://v1/run?site=https://shoal.club&task=ada/x%230",
            "shoal://v1/run?site=https://shoal.club",
            "shoal://v1/run?task=ada/x%231",
            "shoal://v1/run?site=https://shoal.club&task=ada/x%231&client=rm",
        ] {
            assert!(matches!(send_link(bad), Some(Err(_))), "{bad}");
        }
        for other in [
            "shoal://v1/import?site=https://shoal.club&repo=ada/x&issue=1",
            "shoal://v2/run?site=https://shoal.club&task=ada/x%231",
            "https://shoal.club/ada/x/issues/1",
        ] {
            assert_eq!(send_link(other), None, "{other}");
        }
    }

    #[test]
    fn only_an_open_issue_is_a_task() {
        let issue = |over: Value| {
            let mut v = json!({ "number": 41, "title": "Check ORCID iDs", "state": "open", "labels": [{ "name": "size-s" }] });
            v.as_object_mut()
                .unwrap()
                .extend(over.as_object().unwrap().clone());
            issue_task("https://shoal.club", "ada/x", 41, &v, Hand::Take)
        };
        let task = issue(json!({})).unwrap();
        assert_eq!(
            (task.title.as_str(), task.size.as_deref()),
            ("Check ORCID iDs", Some("s"))
        );
        assert_eq!(
            issue(json!({ "state": "closed" })).unwrap_err(),
            r#"shoal.errors.isClosed {"task":"ada/x #41"}"#
        );
        assert_eq!(
            issue(json!({ "pull_request": { "url": "x" } })).unwrap_err(),
            r#"shoal.errors.isPull {"task":"ada/x #41"}"#
        );
        // ...and only an open pull request is one to review
        let pull = |over: Value| {
            let mut v = json!({ "number": 12, "title": "Try 3-opt", "state": "open", "pull_request": { "url": "x" } });
            v.as_object_mut()
                .unwrap()
                .extend(over.as_object().unwrap().clone());
            issue_task("https://shoal.club", "ada/x", 12, &v, Hand::Review)
        };
        let review = pull(json!({})).unwrap();
        assert_eq!(
            (review.title.as_str(), review.html_url.as_str()),
            ("Try 3-opt", "https://shoal.club/ada/x/pull/12")
        );
        assert_eq!(
            pull(json!({ "pull_request": null })).unwrap_err(),
            r#"shoal.errors.notPull {"task":"ada/x #12"}"#
        );
        assert_eq!(
            pull(json!({ "state": "closed" })).unwrap_err(),
            r#"shoal.errors.isClosed {"task":"ada/x #12"}"#
        );
    }

    #[test]
    fn tasks_keep_what_the_workbench_uses_and_refuse_odd_repositories() {
        let item = json!({
            "repository": "ada/tsp-heuristics", "number": 41, "title": "2-opt times out on 10k points",
            "kind": "request", "size": "s", "standing": "free", "working": [],
            "html_url": "https://shoal.club/ada/tsp-heuristics/issues/41", "user": {"login": "ada"}
        });
        let task = task_of(&item).unwrap();
        assert_eq!(task.number, 41);
        assert_eq!(task.author.as_deref(), Some("ada"));
        assert!(valid_repo("ada/tsp-heuristics"));
        assert!(!valid_repo("ada/../etc"));
        assert!(!valid_repo("ada/tsp/x"));
        assert!(!valid_repo("../x"));
        // the folder its job gets is the command's name for the task, whenever it is sent
        let folder = |task: &Task, hand| next_job_id(task, hand);
        assert_eq!(
            folder(&task, Hand::Take).as_deref(),
            Ok("ada-tsp-heuristics-41")
        );
        assert_eq!(
            folder(&task, Hand::Review).as_deref(),
            Ok("ada-tsp-heuristics-41")
        );
        // a project handed over to propose an issue for is named by itself alone, and names no issue
        let project = Task {
            number: 0,
            ..task.clone()
        };
        assert_eq!(
            folder(&project, Hand::Propose).as_deref(),
            Ok("ada-tsp-heuristics")
        );
        assert_eq!(
            (named(&project, Hand::Propose), named(&task, Hand::Review)),
            (
                "ada/tsp-heuristics".to_string(),
                "ada/tsp-heuristics#41".to_string()
            )
        );
        let odd = Task {
            repository: "ada/../etc".into(),
            ..task.clone()
        };
        for (task, hand) in [
            (&odd, Hand::Take),
            (&project, Hand::Take),
            (&project, Hand::Review),
            (&task, Hand::Propose),
        ] {
            assert_eq!(folder(task, hand).unwrap_err(), "shoal.errors.badTask");
        }
    }

    /// A site on this computer: `/api/tasks` (with `q=org:hydro-lab`, only that space's), its repos, and
    /// `/api/user/orgs` only when `orgs` is given (an older site answers 404).
    async fn site(orgs: Option<Value>) -> Site {
        let item = |repo: &str, n: u64| json!({ "repository": repo, "number": n, "title": "t", "standing": "free" });
        let (a, b, c) = (
            item("shoal/gomoku", 2),
            item("hydro-lab/vortex-ring", 1),
            item("hydro-lab/flood", 3),
        );
        Site::start(move |seen| match seen.path.as_str() {
            // the general page reaches one of the space's tasks; its own query brings both
            "/api/tasks" if seen.query.contains("q=org%3Ahydro-lab") => {
                Answer::json(200, json!({ "items": [b.clone(), c.clone()] }))
            }
            "/api/tasks" => Answer::json(200, json!({ "items": [a.clone(), b.clone()] })),
            "/api/orgs/hydro-lab/repos" => Answer::json(
                200,
                json!([
                    { "full_name": "hydro-lab/vortex-ring", "private": false },
                    { "full_name": "hydro-lab/flood", "private": true },
                ]),
            ),
            "/api/user/orgs" if orgs.is_some() => Answer::json(200, orgs.clone().unwrap()),
            _ => Answer::json(404, json!({ "message": "Not Found" })),
        })
        .await
    }

    #[tokio::test]
    async fn a_space_brings_all_its_tasks_marked_and_a_site_without_spaces_is_no_error() {
        let old = site(None).await;
        let asks = old.client(Some("tok"));
        assert_eq!(spaces(&asks, "ada").await.unwrap(), vec![]);
        let listed = fetch_all(&asks, "ada").await.unwrap();
        assert_eq!(listed.len(), 2);

        let new = site(Some(json!([
            { "login": "hydro-lab", "description": "", "role": "admin" },
            { "login": "../etc", "role": "member" },
        ])))
        .await;
        let asks = new.client(Some("tok"));
        assert_eq!(
            spaces(&asks, "ada").await.unwrap(),
            vec![Space {
                login: "hydro-lab".into(),
                role: "admin".into()
            }]
        );
        let listed = fetch_all(&asks, "ada").await.unwrap();
        let seen: Vec<_> = listed
            .iter()
            .map(|t| (t.repository.as_str(), t.private))
            .collect();
        assert_eq!(
            seen,
            [
                ("shoal/gomoku", None),
                ("hydro-lab/vortex-ring", Some(false)),
                ("hydro-lab/flood", Some(true)),
            ]
        );
        // the person's spaces were asked once: the second ask within two minutes is the answer kept
        let orgs = |site: &Site| {
            let lines = site.lines();
            lines
                .iter()
                .filter(|l| l.contains("/api/user/orgs"))
                .count()
        };
        assert_eq!(orgs(&new), 1);
        // without a token only the public page is asked
        let nobody = new.client(None);
        assert_eq!(fetch_all(&nobody, "").await.unwrap().len(), 2);
        assert_eq!(orgs(&new), 1);
        // a flag the task list carries itself is taken as it is
        assert_eq!(private_of(&json!({ "visibility": "private" })), Some(true));
        assert_eq!(private_of(&json!({ "private": false })), Some(false));

        // one task by its issue, with the agent's token
        let issues = Site::start(|seen| match seen.path.as_str() {
            "/api/repos/ada/x/issues/41" => Answer::json(
                200,
                json!({ "number": 41, "title": "Check ORCID iDs", "state": "open", "claims": [{}], "user": { "login": "ada" } }),
            ),
            _ => Answer::json(404, json!({ "message": "Issue not found." })),
        })
        .await;
        let asks = issues.client(Some("tok"));
        let task = fetch_task(&asks, "ada/x", 41, Hand::Take).await.unwrap();
        assert_eq!((task.working, task.author.as_deref()), (1, Some("ada")));
        assert_eq!(task.html_url, format!("{}/ada/x/issues/41", issues.origin));
        assert_eq!(
            fetch_task(&asks, "ada/x", 9, Hand::Take).await.unwrap_err(),
            r#"shoal.errors.readTask {"error":"Issue not found."}"#
        );
        assert!(fetch_task(&asks, "ada/../x", 1, Hand::Take)
            .await
            .unwrap_err()
            .starts_with("shoal.errors.notProject"));
        assert_eq!(
            issues.lines().len(),
            2,
            "a repository that climbs is not asked"
        );
    }

    fn plan(dir: &Path) -> RunPlan {
        RunPlan {
            client: "claude-code".into(),
            login: "bo-claude".into(),
            program: "claude".into(),
            args: vec!["Take ada/tsp#41 on Shoal. First run `shoal task ada/tsp 41`.".into()],
            cwd: dir.to_string_lossy().into_owned(),
            env: vec![
                ("SHOAL_TASK".into(), "ada/tsp#41".into()),
                ("SHOAL_CLIENT".into(), "claude-code".into()),
            ],
            task: "ada/tsp#41".into(),
            page: "https://shoal.club/ada/tsp/issues/41".into(),
            prompt: "Take ada/tsp#41 on Shoal.".into(),
        }
    }

    #[test]
    fn a_job_s_terminal_is_a_claimed_task_and_its_sandbox_lets_the_paired_site_through() {
        assert_eq!(tier_of(Some("ada-tsp-41")), Tier::Claimed);
        assert_eq!(tier_of(None), Tier::Own);
        assert_eq!(sandbox_hosts("https://shoal.club"), ["shoal.club"]);
        // every port of the host is allowed, so a local site's port is not part of it
        assert_eq!(sandbox_hosts("http://localhost:3571"), ["localhost"]);
        assert!(sandbox_hosts("not a site").is_empty());

        let dir = Path::new("/Users/ada/Shoal/ada-tsp-41");
        let agent = link::testing::agent("bo-claude", "claude-code");
        let terms = Terms {
            budget_minutes: Some(30),
            sandbox: true,
        };
        let launch = task_launch(
            &plan(dir),
            &agent,
            "ada-tsp-41",
            dir,
            terms,
            "https://shoal.club",
        )
        .unwrap();
        assert_eq!(launch.tier, Tier::Claimed);
        assert_eq!(
            (launch.app.as_str(), launch.title.as_str()),
            ("claude", "bo-claude")
        );
        assert_eq!(launch.budget_seconds, Some(1800));
        assert!(launch.sandbox);
        assert_eq!(launch.sandbox_hosts, ["shoal.club"]);
        assert_eq!(
            launch.source,
            Some(LaunchSource::Agent {
                login: "bo-claude".into(),
                job: Some("ada-tsp-41".into())
            })
        );
        // a job sent with no terms runs as long as it likes, outside the sandbox
        let free = task_launch(
            &plan(dir),
            &agent,
            "ada-tsp-41",
            dir,
            Terms::default(),
            "https://shoal.club",
        )
        .unwrap();
        assert_eq!((free.budget_seconds, free.sandbox), (None, false));

        // without a job it is the person's own session of the agent's client
        let own = agent_launch(&agent).unwrap();
        assert_eq!((own.program.as_str(), own.tier), ("claude", Tier::Own));
        assert!(own.args.is_empty() && own.env.is_empty() && own.cwd.is_none());
        let unknown = LinkedAgent {
            kit: "new-client".into(),
            client: "new-client".into(),
            ..agent
        };
        assert_eq!(
            agent_launch(&unknown).unwrap_err(),
            r#"shoal.errors.cannotLaunch {"client":"new-client"}"#
        );
    }

    #[test]
    fn the_first_words_keep_git_inside_the_job_folder() {
        let dir = Path::new("/Users/ada/Shoal/ada-tsp-41");
        let agent = link::testing::agent("bo-claude", "claude-code");
        let start = |plan: &RunPlan, agent: &LinkedAgent| {
            task_launch(
                plan,
                agent,
                "ada-tsp-41",
                dir,
                Terms::default(),
                "https://shoal.club",
            )
        };
        // the client starts in the task's own clone, with the command's first words as they came
        let launch = start(&plan(dir), &agent).unwrap();
        assert_eq!(launch.cwd.as_deref(), Some(dir));
        assert_eq!(launch.program, "claude");
        assert_eq!(launch.args, plan(dir).args);
        // ...and the command's variables, so that the plugin's hooks bind the session to the task
        assert_eq!(
            launch.env,
            [
                ("SHOAL_TASK".to_string(), Some("ada/tsp#41".to_string())),
                ("SHOAL_CLIENT".to_string(), Some("claude-code".to_string())),
            ]
        );
        // a plan for another folder, or for another agent, is not started
        let elsewhere = plan(Path::new("/Users/ada/Shoal"));
        assert_eq!(
            start(&elsewhere, &agent).unwrap_err(),
            r#"shoal.errors.noJobFolder {"job":"ada-tsp-41"}"#
        );
        let codex = link::testing::agent("bo-codex", "codex");
        assert_eq!(
            start(&plan(dir), &codex).unwrap_err(),
            "shoal.errors.noAgent"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_task_is_prepared_by_the_command_and_started_with_the_terms_it_was_sent_with() {
        use crate::kit::testing as stub;
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let data = home.join(".shoal-workbench");
        let site = "https://shoal.club";
        let kit = stub::stand_in(home, site);
        let agent = link::testing::agent("bo-claude", "claude-code");
        let task = Task {
            repository: "ada/tsp".into(),
            number: 41,
            title: "2-opt times out".into(),
            kind: None,
            size: None,
            standing: None,
            working: 0,
            html_url: String::new(),
            author: None,
            private: None,
        };
        let terms = Terms {
            budget_minutes: Some(60),
            sandbox: true,
        };
        let sent = || Kept {
            terms,
            ..Kept::default()
        };
        // the command could not clone: nothing is started, and the terms wait for a folder that never came
        let failed = start(&kit, &agent, &task, home, &data, sent()).unwrap_err();
        assert!(failed.starts_with("shoal.errors.kitFailed"), "{failed}");
        let dir = job_dir(home, "ada-tsp-41");
        assert_eq!(terms_of(&data, &dir), Ok(terms));

        // the command prepares the clone (the stand-in says so; the clone here is made as the command leaves it)
        std::fs::write(
            home.join("plan.json"),
            stub::plan(home, "ada/tsp#41", "claude-code", "bo-claude").to_string(),
        )
        .unwrap();
        workspace::testing::clone_for(home, site, "ada/tsp", 41, "bo-claude");
        assert_eq!(
            start(&kit, &agent, &task, home, &data, sent()).as_deref(),
            Ok("ada-tsp-41")
        );
        let kept = all_kept(&data).unwrap();
        let kept = kept.get(dir.to_string_lossy().as_ref()).unwrap();
        assert_eq!(kept.title.as_deref(), Some("ada/tsp #41: 2-opt times out"));
        assert!(kept.started_at.is_some());

        // whichever page starts it later, it starts with what it was sent with
        let launch = launch(&kit, &agent, "ada-tsp-41", home, &data).unwrap();
        assert_eq!(launch.tier, Tier::Claimed);
        assert_eq!((launch.budget_seconds, launch.sandbox), (Some(3600), true));
        assert_eq!(launch.cwd.as_deref(), Some(dir.as_path()));
        assert_eq!(launch.args, ["Take ada/tsp#41 on Shoal."]);
        let words = "run|ada/tsp#41|--client|claude-code|--print|--kind|take";
        assert_eq!(stub::argv(home), [words, words, words]);

        // a record of its terms that cannot be read starts nothing
        std::fs::write(terms_file(&data), "{").unwrap();
        let unread = super::launch(&kit, &agent, "ada-tsp-41", home, &data).unwrap_err();
        assert!(unread.starts_with("shoal.errors.jobTerms"), "{unread}");
        // a folder that is no task's clone, or a name that climbs, is no job
        for job in ["ada-x-9", "../ada-tsp-41", "", ".git"] {
            assert_eq!(
                super::launch(&kit, &agent, job, home, &data).unwrap_err(),
                say("noJobFolder", &[("job", &job)])
            );
        }
        // another agent's job is not this agent's to start again
        std::fs::remove_file(terms_file(&data)).unwrap();
        let codex = link::testing::agent("bo-codex", "codex");
        assert_eq!(
            super::launch(&kit, &codex, "ada-tsp-41", home, &data).unwrap_err(),
            say("noJobFolder", &[("job", &"ada-tsp-41")])
        );
        assert_eq!(stub::argv(home).len(), 3, "the command was not asked");
    }

    #[cfg(unix)]
    #[test]
    fn a_review_and_a_propose_start_as_claimed_tasks_with_the_person_s_words_at_every_start() {
        use crate::kit::testing as stub;
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let data = home.join(".shoal-workbench");
        let site = "https://shoal.club";
        let kit = stub::stand_in(home, site);
        let agent = link::testing::agent("bo-claude", "claude-code");
        let task = |number: u64| Task {
            repository: "ada/tsp".into(),
            number,
            title: "Try 3-opt".into(),
            kind: None,
            size: None,
            standing: None,
            working: 0,
            html_url: String::new(),
            author: None,
            private: None,
        };
        let terms = Terms {
            budget_minutes: Some(30),
            sandbox: true,
        };
        // what the command prints for a hand-over: the plan, with the kind and the words it was given
        let prepared = |named: &str, hand: Hand, words: Option<&str>| {
            let mut plan = stub::plan(home, named, "claude-code", "bo-claude");
            plan["kind"] = hand.as_str().into();
            plan["say"] = words.into();
            std::fs::write(home.join("plan.json"), plan.to_string()).unwrap();
        };

        // a pull request to review, with a sentence of the person's own (as typed: the spaces around it go)
        let words = "reproduce the 10k run before you say anything";
        prepared("ada/tsp#12", Hand::Review, Some(words));
        workspace::testing::clone_for(home, site, "ada/tsp", 12, "bo-claude");
        let review = Kept {
            terms,
            hand: Hand::Review,
            say: Some(format!("  {words}\n")),
            ..Kept::default()
        };
        assert_eq!(
            start(&kit, &agent, &task(12), home, &data, review).as_deref(),
            Ok("ada-tsp-12")
        );
        // started from any page later, it is the same review with the same words, a claimed task on its terms
        let again = launch(&kit, &agent, "ada-tsp-12", home, &data).unwrap();
        assert_eq!(again.tier, Tier::Claimed);
        assert_eq!((again.budget_seconds, again.sandbox), (Some(1800), true));
        assert_eq!(
            again.source,
            Some(LaunchSource::Agent {
                login: "bo-claude".into(),
                job: Some("ada-tsp-12".into())
            })
        );
        let asked =
            format!("run|ada/tsp#12|--client|claude-code|--print|--kind|review|--say|{words}");
        assert_eq!(stub::argv(home), [asked.clone(), asked.clone()]);

        // a project to propose an issue for: no issue names it, its folder is the project's, and the app keeps which
        prepared("ada/tsp", Hand::Propose, None);
        let dir = job_dir(home, "ada-tsp");
        std::fs::create_dir_all(dir.join(".git")).unwrap();
        let propose = Kept {
            hand: Hand::Propose,
            ..Kept::default()
        };
        assert_eq!(
            start(&kit, &agent, &task(0), home, &data, propose).as_deref(),
            Ok("ada-tsp")
        );
        let kept = all_kept(&data).unwrap();
        let kept = kept.get(dir.to_string_lossy().as_ref()).unwrap();
        assert_eq!(
            (kept.project.as_deref(), kept.title.as_deref(), kept.hand),
            (Some("ada/tsp"), Some("ada/tsp"), Hand::Propose)
        );
        let proposed = launch(&kit, &agent, "ada-tsp", home, &data).unwrap();
        assert_eq!(proposed.tier, Tier::Claimed);
        assert_eq!(proposed.cwd.as_deref(), Some(dir.as_path()));
        let asked = "run|ada/tsp|--client|claude-code|--print|--kind|propose";
        assert_eq!(stub::argv(home)[2..], [asked, asked]);

        // words longer than the box takes are refused before anything is kept or asked of the command
        let long = Kept {
            say: Some("x".repeat(SAY_MAX + 1)),
            ..Kept::default()
        };
        assert_eq!(
            start(&kit, &agent, &task(41), home, &data, long).unwrap_err(),
            r#"shoal.errors.sayLong {"max":"600"}"#
        );
        // a folder nobody sent as a propose is no job, whatever is in it
        std::fs::create_dir_all(job_dir(home, "ada-other").join(".git")).unwrap();
        assert_eq!(
            launch(&kit, &agent, "ada-other", home, &data).unwrap_err(),
            say("noJobFolder", &[("job", &"ada-other")])
        );
        assert_eq!(stub::argv(home).len(), 4, "the command was not asked");

        // a project the command cloned at a terminal, of which the app kept nothing: its folder says it is a propose
        std::fs::remove_dir_all(&dir).unwrap();
        std::fs::remove_file(terms_file(&data)).unwrap();
        workspace::testing::clone_for(home, site, "ada/tsp", 0, "bo-claude");
        launch(&kit, &agent, "ada-tsp", home, &data).unwrap();
        assert_eq!(stub::argv(home)[4], asked);
    }
}
