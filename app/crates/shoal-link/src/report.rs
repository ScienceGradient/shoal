//! Reports: only states and numbers.
//!
//! - A job's cost: once a session on a task ends (no activity for 15 minutes), report its tokens since it started,
//!   what they come to at API prices and the time it took, with the task it was for. A session is on a task when it
//!   is bound to one (`shoal task`, or started on it), in any folder, or when it started in a task's clone under
//!   `~/Shoal`. Only the agent's side and that task's requester see it (the site's rule). If the session becomes
//!   active again and the numbers change, it is reported again, and the site replaces the session's earlier report.
//! - Session states and plan quota are reported by the command's hooks, not here.
//!
//! - A team room's cost: a session of the agent's in one of its team spaces' rooms (it was put in a room there, as
//!   the site's listener list says) is reported with no task, each time its numbers change, also while it works. The
//!   site counts it in that space's "Team and usage"; nobody sees the session itself.
//!
//! A session on no task and in no room is not reported here, and no report carries a conversation, a key or a local
//! path. The last 20 reports are kept in memory and can be seen under Settings · Accounts.

use crate::link::{self, Link, LinkedAgent};
use crate::site::Client;
use crate::workspace::{self, Mark};
use serde::Serialize;
use serde_json::json;
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// How long after its last activity a session counts as ended: 15 minutes, the same as for "working".
const ENDED_AFTER_SECS: i64 = 15 * 60;
/// The command keeps a session's mark for eight days: as long as a session's task can be read from it.
const MARKS_KEPT_SECS: u64 = 8 * 24 * 3600;

/// A session of a client on this computer, as far as a report needs it. Times are since the epoch, in
/// milliseconds or in seconds, as the session readers give them.
#[derive(Debug, Clone, PartialEq)]
pub struct Session {
    /// the client's id in the app: `claude`, `codex`
    pub app: String,
    /// the client's own id for the session
    pub id: String,
    /// the folder it was started in
    pub cwd: Option<String>,
    pub started_at: Option<i64>,
    pub last_active_at: Option<i64>,
}

/// What a session used, as the usage records count it: tokens the way each client counts them, and what they come
/// to at API prices.
#[derive(Debug, Clone, PartialEq)]
pub struct Usage {
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub usd: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportEntry {
    /// in seconds
    pub at: i64,
    pub login: String,
    /// the task whose cost was reported (`owner/repo#n`), and what it came to
    pub job: String,
    pub tokens: u64,
    pub usd: f64,
    pub minutes: i64,
    /// why the site did not take it (a `shoal.errors` message), when it did not
    pub error: Option<String>,
    pub ok: bool,
}

static LOG: Mutex<VecDeque<ReportEntry>> = Mutex::new(VecDeque::new());

/// The recent reports, newest first.
pub fn recent() -> Vec<ReportEntry> {
    LOG.lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .rev()
        .cloned()
        .collect()
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

fn note(login: &str, job: &str, cost: &SessionCost, result: &Result<(), String>) {
    let mut log = LOG.lock().unwrap_or_else(|e| e.into_inner());
    log.push_back(ReportEntry {
        at: now_secs(),
        login: login.to_string(),
        job: job.to_string(),
        tokens: (cost.input + cost.output + cost.cache_read + cost.cache_write) as u64,
        usd: cost.usd,
        minutes: cost.seconds / 60,
        error: result.as_ref().err().cloned(),
        ok: result.is_ok(),
    });
    while log.len() > 20 {
        log.pop_front();
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct SessionCost {
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub usd: f64,
    pub seconds: i64,
}

fn ms(t: i64) -> i64 {
    if t < 1_000_000_000_000 {
        t * 1000
    } else {
        t
    }
}

/// A session's cost: what it used, and the time from its start to its last activity.
pub fn session_cost(session: &Session, usage: Usage) -> SessionCost {
    let started = session.started_at.map(ms).unwrap_or(0);
    let last = session.last_active_at.map(ms).unwrap_or(started);
    SessionCost {
        input: usage.input,
        output: usage.output,
        cache_read: usage.cache_read,
        cache_write: usage.cache_write,
        usd: usage.usd,
        seconds: ((last - started) / 1000).max(0),
    }
}

/// What a report looked like: if any part of it changes, report again.
fn signature(c: &SessionCost) -> String {
    format!(
        "{}|{}|{}|{}|{:.4}|{}",
        c.input, c.output, c.cache_read, c.cache_write, c.usd, c.seconds
    )
}

/// A session's id as the command writes it into a mark and the site takes it: letters, digits, `_`, dots, colons
/// and dashes, at most 100.
fn sid(id: &str) -> String {
    id.chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '-'))
        .take(100)
        .collect()
}

/// The site's name for a session in a room: the SHA-256 of its id, in hex, as the listener's report is kept.
pub fn session_hash(id: &str) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(id.as_bytes()))
}

/// For each agent (its login), the team spaces it is in, as the person's own `GET /api/desktop/me` says them.
pub type TeamSpaces = HashMap<String, Vec<String>>;

/// The agent's sessions that are in a room of `space`, by their hash, as the site's listener list gives them (with
/// the agent's own token). None when the site could not be asked: nothing is reported for that space this round.
async fn in_rooms(client: &Client, space: &str) -> Option<Vec<String>> {
    let path = format!("/api/spaces/{space}/listener/sessions");
    let reply = client.get_json(&path, &[]).await.ok()?;
    let list = reply.get("sessions")?.as_array()?;
    Some(
        list.iter()
            .filter(|s| s.get("mapped").and_then(|m| m.as_bool()) == Some(true))
            .filter_map(|s| s.get("hash")?.as_str().map(str::to_string))
            .collect(),
    )
}

fn is_task(task: &str) -> bool {
    task.split_once('#').is_some_and(|(repo, n)| {
        crate::jobs::valid_repo(repo) && n.parse::<u64>().is_ok_and(|n| n > 0)
    })
}

/// Which task a session's cost is for, only when it is clear: the issue its mark is bound to (the session ran
/// `shoal task`, or was started on one), else the task whose clone it was started in. `clone_at` says what task a
/// folder of `~/Shoal` is the clone of. A session anywhere else that named no task is the person's own and is not
/// reported: better a missed report than one that tells a task's requester the cost of other work.
pub fn task_of_session(
    session: &Session,
    agent: &LinkedAgent,
    marks: &[Mark],
    work: &Path,
    clone_at: &mut dyn FnMut(&Path) -> Option<String>,
) -> Option<String> {
    let id = sid(&session.id);
    let bound = marks
        .iter()
        .find(|m| m.session.as_deref() == Some(id.as_str()) && workspace::is_of(m, agent))
        .and_then(|m| m.task.clone())
        .filter(|task| is_task(task));
    bound.or_else(|| {
        let inside = Path::new(session.cwd.as_deref()?).strip_prefix(work).ok()?;
        let std::path::Component::Normal(folder) = inside.components().next()? else {
            return None;
        };
        clone_at(&work.join(folder))
    })
}

fn costs_path(data: &Path) -> PathBuf {
    data.join("costs.json")
}

/// Reports one agent's sessions that have ended, with its own token.
#[allow(clippy::too_many_arguments)]
async fn report_costs(
    client: &Client,
    agent: &LinkedAgent,
    home: &Path,
    marks: &[Mark],
    sessions: &[Session],
    usage: &(dyn Fn(&Session) -> Option<Usage> + Sync),
    sent: &mut HashMap<String, String>,
    clones: &mut HashMap<PathBuf, Option<String>>,
    rooms: &HashMap<String, String>,
) -> bool {
    let work = link::work_dir(home);
    let now = now_secs();
    let mut changed = false;
    for session in sessions.iter().filter(|s| s.app == agent.app) {
        // a session in a team room: its cost is the room's, reported as it grows, with no task
        if let Some(space) = rooms.get(&session_hash(&sid(&session.id))) {
            changed |= report_one(client, agent, session, None, space, usage, sent).await;
            continue;
        }
        let last = session
            .last_active_at
            .map(|t| if t > 1_000_000_000_000 { t / 1000 } else { t })
            .unwrap_or(0);
        if now - last < ENDED_AFTER_SECS {
            continue; // still working
        }
        // a project cloned to propose an issue for is no task: nobody asked for work whose cost they would be told
        let mut clone_at = |dir: &Path| {
            let read = || workspace::task_clone(dir, client.site()).filter(|c| c.number > 0);
            let clone = clones
                .entry(dir.to_path_buf())
                .or_insert_with(|| read().map(|c| c.task()));
            clone.clone()
        };
        let Some(task) = task_of_session(session, agent, marks, &work, &mut clone_at) else {
            continue;
        };
        changed |= report_one(client, agent, session, Some(&task), &task, usage, sent).await;
    }
    changed
}

/// Reports one session's cost when it changed since it was last reported: for a task, or (`task` none) a team
/// room's, which the site keeps as the session's own. `job` is what the log under Settings shows it as.
async fn report_one(
    client: &Client,
    agent: &LinkedAgent,
    session: &Session,
    task: Option<&str>,
    job: &str,
    usage: &(dyn Fn(&Session) -> Option<Usage> + Sync),
    sent: &mut HashMap<String, String>,
) -> bool {
    let Some(cost) = usage(session).map(|used| session_cost(session, used)) else {
        return false;
    };
    let id = sid(&session.id);
    let key = format!("{} {id}", agent.kit);
    if sent.get(&key) == Some(&signature(&cost)) {
        return false; // already reported, unchanged
    }
    let mut said = json!({
        "tokens": { "input": cost.input, "output": cost.output, "cache_read": cost.cache_read, "cache_write": cost.cache_write },
        "usd": (cost.usd * 100.0).round() / 100.0,
        "seconds": cost.seconds,
    });
    if let Some(task) = task {
        said["task"] = json!(task);
    }
    let body = json!({ "session": id, "client": agent.kit, "cost": said });
    let result = client
        .post_json("/api/report", Some(&body))
        .await
        .map(|_| ())
        .map_err(|e| e.to_string());
    note(&agent.login, job, &cost, &result);
    if result.is_ok() {
        sent.insert(key, signature(&cost));
    }
    result.is_ok()
}

/// One round of reports: for each agent with a key, the cost of its sessions on tasks that have ended, and of its
/// sessions in the rooms of its team spaces (`team`, by agent), also while they work. `sessions` are every client's on
/// this computer; `usage` says what one used, none for a session the usage records do not have. What was reported is remembered in the app's data folder, so that only a change is reported again.
pub async fn report_once(
    http: &reqwest::Client,
    home: &Path,
    data: &Path,
    link: &Link,
    team: &TeamSpaces,
    sessions: &[Session],
    usage: &(dyn Fn(&Session) -> Option<Usage> + Sync),
) {
    if link.agents.is_empty() {
        return;
    }
    let marks = workspace::marks(&workspace::run_dir(home), MARKS_KEPT_SECS);
    let mut sent: HashMap<String, String> = std::fs::read_to_string(costs_path(data))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    let mut clones = HashMap::new();
    let mut changed = false;
    for agent in &link.agents {
        let Some(token) = link::read_token(home, &link.site, &agent.login) else {
            continue;
        };
        let client = Client::new(http.clone(), &link.site, Some(token));
        let mut rooms = HashMap::new();
        for space in team.get(&agent.login).into_iter().flatten().filter(|s| crate::room::valid_space(s)) {
            for hash in in_rooms(&client, space).await.unwrap_or_default() {
                rooms.insert(hash, space.clone());
            }
        }
        changed |= report_costs(
            &client,
            agent,
            home,
            &marks,
            sessions,
            usage,
            &mut sent,
            &mut clones,
            &rooms,
        )
        .await;
    }
    if changed {
        if let Ok(text) = serde_json::to_vec(&sent) {
            let _ = shoal_core::atomic_write(&costs_path(data), &text);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::link::testing::{agent, key, sign_in};
    use crate::site::testing::{Answer, Site};
    use serde_json::Value;

    fn session(app: &str, id: &str, dir: &str, started: Option<i64>) -> Session {
        Session {
            app: app.into(),
            id: id.into(),
            cwd: Some(dir.into()),
            started_at: started,
            last_active_at: started.map(|t| t + 52 * 60_000),
        }
    }

    #[test]
    fn a_session_belongs_to_the_task_it_is_bound_to_or_whose_clone_it_started_in() {
        let work = Path::new("/Users/ada/Shoal");
        let claude = agent("bo-claude", "claude-code");
        let marks = [
            Mark {
                session: Some("s-bound".into()),
                login: Some("bo-claude".into()),
                task: Some("ada/x#2".into()),
                ..Mark::default()
            },
            // another agent's session of the same name, and a binding that names no issue
            Mark {
                session: Some("s-theirs".into()),
                login: Some("bo-codex".into()),
                task: Some("ada/x#3".into()),
                ..Mark::default()
            },
            Mark {
                session: Some("s-odd".into()),
                login: Some("bo-claude".into()),
                task: Some("../x#1".into()),
                ..Mark::default()
            },
        ];
        let asked = std::cell::RefCell::new(Vec::new());
        let task = |s: Session| {
            let mut clone_at = |dir: &Path| {
                asked.borrow_mut().push(dir.to_path_buf());
                (dir == work.join("ada-tsp-41")).then(|| "ada/tsp#41".to_string())
            };
            task_of_session(&s, &claude, &marks, work, &mut clone_at)
        };
        // started in the task's clone, or anywhere below it
        assert_eq!(
            task(session(
                "claude",
                "s1",
                "/Users/ada/Shoal/ada-tsp-41/src",
                None
            ))
            .as_deref(),
            Some("ada/tsp#41")
        );
        assert_eq!(
            task(session("claude", "s1", "/Users/ada/Shoal/ada-tsp-41", None)).as_deref(),
            Some("ada/tsp#41")
        );
        // bound to an issue with `shoal task`, wherever it runs; the binding says more than the folder
        assert_eq!(
            task(session("claude", "s-bound", "/Users/ada/code/x", None)).as_deref(),
            Some("ada/x#2")
        );
        assert_eq!(
            task(session(
                "claude",
                "s-bound",
                "/Users/ada/Shoal/ada-tsp-41",
                None
            ))
            .as_deref(),
            Some("ada/x#2")
        );
        // your own folder, the blank workspace, a folder that only starts the same, the folder of the clones
        // itself, a path that climbs out: no task
        asked.borrow_mut().clear();
        for own in [
            "/Users/ada/code/x",
            "/Users/ada/Shoal/scratch",
            "/Users/ada/Shoal2/ada-tsp-41",
            "/Users/ada/Shoal",
            "/Users/ada/Shoal/../code",
        ] {
            assert_eq!(task(session("claude", "s1", own, None)), None, "{own}");
        }
        // only a folder of the clones' own is ever looked at
        assert_eq!(*asked.borrow(), [work.join("scratch")]);
        // another agent's binding and one that names no issue are not this session's task
        assert_eq!(
            task(session("claude", "s-theirs", "/Users/ada/code", None)),
            None
        );
        assert_eq!(
            task(session("claude", "s-odd", "/Users/ada/code", None)),
            None
        );
        // a session whose folder is not known
        let nowhere = Session {
            cwd: None,
            ..session("claude", "s1", "", None)
        };
        assert_eq!(task(nowhere), None);
        assert_eq!(sid("0199-ab_c.d:e/../f g"), "0199-ab_c.d:e..fg");
    }

    #[test]
    fn a_session_s_cost_is_what_it_used_and_the_time_it_took() {
        let used = Usage {
            input: 1000,
            output: 100,
            cache_read: 500,
            cache_write: 0,
            usd: 0.02,
        };
        let cost = session_cost(
            &session("codex", "s1", "/x", Some(1_800_000_000_000)),
            used.clone(),
        );
        assert_eq!((cost.input, cost.cache_read, cost.output), (1000, 500, 100));
        assert!((cost.usd - 0.02).abs() < 1e-9);
        assert_eq!(cost.seconds, 52 * 60);
        // times in seconds are the same times; a session without them took none
        let in_seconds = Session {
            started_at: Some(1_800_000_000),
            last_active_at: Some(1_800_000_000 + 52 * 60),
            ..session("codex", "s1", "/x", None)
        };
        assert_eq!(session_cost(&in_seconds, used.clone()).seconds, 52 * 60);
        assert_eq!(
            session_cost(&session("codex", "s1", "/x", None), used).seconds,
            0
        );
        assert_ne!(
            signature(&cost),
            signature(&SessionCost {
                seconds: 1,
                ..cost.clone()
            })
        );
    }

    #[tokio::test]
    #[serial_test::serial(report_log)]
    async fn a_round_reports_each_ended_session_of_a_task_once_and_again_when_its_numbers_change() {
        let site = Site::start(|seen| {
            let body: Value = serde_json::from_str(&seen.body).unwrap_or_default();
            // a task the site does not know is refused, with why
            if body.pointer("/cost/task").and_then(Value::as_str) == Some("ada/gone#2") {
                return Answer::json(
                    422,
                    json!({ "message": "cost.task: an issue or a pull request on this site, as owner/repo#n." }),
                );
            }
            Answer::json(200, json!({ "session": null, "shift": { "on_shift": false } }))
        })
        .await;
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let data = home.join(".shoal-workbench");
        std::fs::create_dir_all(&data).unwrap();
        sign_in(
            home,
            &site.origin,
            &json!({ "device": "mbp", "agents": { "claude-code": "report-claude", "gemini-cli": "report-gemini" } }),
        );
        // the gemini agent's key is gone: nothing of its sessions is sent
        key(home, &site.origin, "report-claude", "t-claude");
        let clone =
            workspace::testing::clone_for(home, &site.origin, "ada/tsp", 41, "report-claude");
        let run = workspace::run_dir(home);
        std::fs::create_dir_all(&run).unwrap();
        let mark = json!({ "session": "s-bound", "client": "claude-code", "login": "report-claude", "task": "ada/gone#2", "state": "ended", "at": 1 });
        std::fs::write(run.join("0a.json"), mark.to_string()).unwrap();

        let link = link::load(home, None);
        let now = now_secs() * 1000;
        let ago = |minutes: i64| Some(now - minutes * 60_000);
        let at = |app: &str, id: &str, dir: &str, last: Option<i64>| Session {
            app: app.into(),
            id: id.into(),
            cwd: Some(dir.into()),
            started_at: ago(80),
            last_active_at: last,
        };
        let inside = clone.join("src").to_string_lossy().into_owned();
        let sessions = [
            at("claude", "s-done", &inside, ago(20)),
            // still at work, in the person's own folder, of a client with no agent, of an agent without its key
            at("claude", "s-busy", &inside, ago(1)),
            at("claude", "s-own", "/Users/ada/code/x", ago(20)),
            at("codex", "s-codex", &inside, ago(20)),
            at("gemini", "s-gemini", &inside, ago(20)),
            // not in the usage records
            at("claude", "s-unread", &inside, ago(20)),
            // bound to a task with `shoal task`, in a folder of the person's own
            at("claude", "s-bound", "/Users/ada/code/x", ago(30)),
        ];
        let output = std::sync::atomic::AtomicI64::new(300);
        let usage = |s: &Session| {
            (s.id != "s-unread").then(|| Usage {
                input: 1200,
                output: output.load(std::sync::atomic::Ordering::SeqCst),
                cache_read: 0,
                cache_write: 5,
                usd: 0.0249,
            })
        };
        let http = crate::site::direct_http();
        let none = TeamSpaces::new();
        let round = || report_once(&http, home, &data, &link, &none, &sessions, &usage);
        let bodies = || -> Vec<Value> {
            let seen = site.seen();
            seen.iter()
                .map(|s| serde_json::from_str(&s.body).unwrap())
                .collect()
        };

        round().await;
        let seen = site.seen();
        assert!(seen.iter().all(|s| s.method == "POST"
            && s.path == "/api/report"
            && s.authorization.as_deref() == Some("Bearer t-claude")));
        // numbers and the task only: nothing a session said, nor where it ran
        assert_eq!(
            bodies(),
            [
                json!({ "session": "s-done", "client": "claude-code", "cost": {
                    "task": "ada/tsp#41", "tokens": { "input": 1200, "output": 300, "cache_read": 0, "cache_write": 5 },
                    "usd": 0.02, "seconds": 3600 } }),
                json!({ "session": "s-bound", "client": "claude-code", "cost": {
                    "task": "ada/gone#2", "tokens": { "input": 1200, "output": 300, "cache_read": 0, "cache_write": 5 },
                    "usd": 0.02, "seconds": 3000 } }),
            ]
        );
        let mine = || -> Vec<ReportEntry> {
            let all = recent();
            all.into_iter()
                .filter(|e| e.login == "report-claude")
                .collect()
        };
        let log = mine();
        assert_eq!(log.len(), 2);
        // newest first: the one the site refused, with why; then the one it took
        assert_eq!(
            (log[0].job.as_str(), log[0].ok, log[0].error.as_deref()),
            (
                "ada/gone#2",
                false,
                Some("cost.task: an issue or a pull request on this site, as owner/repo#n.")
            )
        );
        assert_eq!(
            (
                log[1].job.as_str(),
                log[1].ok,
                log[1].tokens,
                log[1].minutes
            ),
            ("ada/tsp#41", true, 1505, 60)
        );

        // the next round: what was taken is not sent again; what was refused is
        round().await;
        assert_eq!(bodies().len(), 3);
        assert_eq!(bodies()[2]["session"], "s-bound");
        // the session went on and its numbers changed: reported again, the site replacing the earlier report
        output.store(450, std::sync::atomic::Ordering::SeqCst);
        round().await;
        let again = bodies();
        assert_eq!(again.len(), 5);
        assert_eq!(
            (&again[3]["session"], &again[3]["cost"]["tokens"]["output"]),
            (&json!("s-done"), &json!(450))
        );
        // remembered in the app's own folder, never in the command's
        let kept = std::fs::read_to_string(costs_path(&data)).unwrap();
        assert!(kept.contains("claude-code s-done") && !kept.contains("s-bound"));
        assert!(!home.join(".shoal").join("costs.json").exists());

        // nobody signed in: nothing is read or sent
        report_once(&http, home, &data, &Link::default(), &TeamSpaces::new(), &sessions, &usage).await;
        assert_eq!(bodies().len(), 5);
    }

    #[tokio::test]
    #[serial_test::serial(report_log)]
    async fn a_session_in_a_team_room_is_reported_as_it_grows_with_no_task() {
        let room = session_hash("s-room");
        let site = Site::start(move |seen| {
            if seen.path == "/api/spaces/lab/listener/sessions" {
                return Answer::json(200, json!({ "sessions": [
                    { "id": 1, "hash": room, "mapped": true, "group": 4 },
                    { "id": 2, "hash": session_hash("s-free"), "mapped": false, "group": null },
                ], "requests": [] }));
            }
            Answer::json(200, json!({ "session": null }))
        })
        .await;
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let data = home.join(".shoal-workbench");
        std::fs::create_dir_all(&data).unwrap();
        sign_in(home, &site.origin, &json!({ "device": "mbp", "agents": { "claude-code": "room-claude" } }));
        key(home, &site.origin, "room-claude", "t-room");
        let link = link::load(home, None);
        let now = now_secs() * 1000;
        let at = |id: &str| Session {
            app: "claude".into(),
            id: id.into(),
            cwd: Some("/Users/ada/code/importer".into()),
            started_at: Some(now - 30 * 60_000),
            // still at work: a room's session is reported as it goes
            last_active_at: Some(now - 60_000),
        };
        let sessions = [at("s-room"), at("s-free")];
        let usage = |_: &Session| Some(Usage { input: 900, output: 100, cache_read: 4000, cache_write: 0, usd: 0.0312 });
        let team: TeamSpaces = [("room-claude".to_string(), vec!["lab".to_string(), "../x".to_string()])].into();
        let http = crate::site::direct_http();
        report_once(&http, home, &data, &link, &team, &sessions, &usage).await;
        let seen = site.seen();
        // asked with the agent's own key which of its sessions are in a room; a space with no valid name is not asked
        assert_eq!(
            seen.iter().map(|s| (s.method.as_str(), s.path.as_str())).collect::<Vec<_>>(),
            [("GET", "/api/spaces/lab/listener/sessions"), ("POST", "/api/report")]
        );
        assert!(seen.iter().all(|s| s.authorization.as_deref() == Some("Bearer t-room")));
        // the room's session only, with no task; numbers only
        let body: Value = serde_json::from_str(&seen[1].body).unwrap();
        assert_eq!(body, json!({ "session": "s-room", "client": "claude-code", "cost": {
            "tokens": { "input": 900, "output": 100, "cache_read": 4000, "cache_write": 0 }, "usd": 0.03, "seconds": 1740 } }));
        let log: Vec<ReportEntry> = recent().into_iter().filter(|e| e.login == "room-claude").collect();
        assert_eq!((log[0].job.as_str(), log[0].ok), ("lab", true));
        // unchanged: not sent again
        report_once(&http, home, &data, &link, &team, &sessions, &usage).await;
        assert_eq!(site.seen().iter().filter(|s| s.path == "/api/report").count(), 1);
    }

    #[test]
    #[serial_test::serial(report_log)]
    fn the_last_twenty_reports_are_kept() {
        let cost = SessionCost {
            input: 1,
            output: 1,
            cache_read: 0,
            cache_write: 0,
            usd: 0.0,
            seconds: 120,
        };
        for n in 0..25 {
            note("kept-twenty", &format!("ada/x#{n}"), &cost, &Ok(()));
        }
        let all = recent();
        assert!(all.len() <= 20);
        let mine: Vec<_> = all.iter().filter(|e| e.login == "kept-twenty").collect();
        assert_eq!(mine.first().map(|e| e.job.as_str()), Some("ada/x#24"));
        assert_eq!(mine[0].minutes, 2);
    }
}
