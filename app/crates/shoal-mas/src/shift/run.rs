//! Carrying a shift out. The page's commands (`start`, `confirm`, `say`…) and the ticker's beat (`tick`) each load the
//! shift, change it and save it, one at a time. `decide` says what to do; this does it, through the shell (`Starter`:
//! sessions, readings, costs) and the terminals, and the kernel or the site.
//!
//! Sessions of a shift answer to nobody: each is a claimed task (watched, recorded, guarded from the keys, alive past a
//! deliberate quit of the app, and ended by its time limit), its client in its own sandbox with what that holds run
//! unasked. The maintainer is one too, taken over at its start so that the person can type into it. Each session has
//! its own agent's token, in its environment alone.

use super::decide::{self, Board, Key, Step};
use super::{
    board, desk, own, Budget, Cost, Keeper, KeeperState, Line, Now, Role, Session, Shift, Source,
    Spent, State, Track, Trigger, Why, WindowNow,
};
use crate::commands::{Starter, DEFAULT_COLS, DEFAULT_ROWS, TRUST};
use crate::forge::{self, Forge};
use shoal_core::terminal::{Control, Launch, TerminalInfo, Terminals, Tier};
use shoal_core::terminal_state::Activity;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

/// One change to a shift at a time: the ticker's beat, or a command of the page.
static LAST_REPORT: Mutex<Option<(String, i64)>> = Mutex::new(None);
pub fn report_time(id: &str) -> Option<i64> {
    LAST_REPORT
        .lock()
        .ok()?
        .as_ref()
        .filter(|(key, _)| key == id)
        .map(|(_, at)| *at)
}
static WEB_ACK: Mutex<Option<(String, i64)>> = Mutex::new(None);
static ONE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// A project's check that runs now, by `repo#n:head`: run once, in the background.
static CHECKING: Mutex<Option<HashSet<String>>> = Mutex::new(None);

/// The last board read from the site, by shift, and when: the site is asked every `SITE_EVERY_MS`, not every beat.
static SITE: Mutex<Option<(String, i64, Board)>> = Mutex::new(None);
const SITE_EVERY_MS: i64 = 30_000;

/// A running shift asks for a fresh reading of a client whose watched window was read this long ago: before it goes
/// stale (`decide::STALE_MS`).
const REFRESH_MS: i64 = 10 * 60_000;

/// How long the project's check may run on a head.
const CHECK_LIMIT: Duration = Duration::from_secs(20 * 60);

/// What Codex is started with in a shift: its workspace-write sandbox, with the network (the kernel is on
/// 127.0.0.1), and nothing asked. Not run with a real Codex yet: the bench ran Claude Code alone.
const CODEX_ARGS: [&str; 6] = [
    "--sandbox",
    "workspace-write",
    "--ask-for-approval",
    "never",
    "-c",
    "sandbox_workspace_write.network_access=true",
];

/// The clients the backend knows how to start in a shift. Codex is not offered yet (`start` refuses it): its
/// workspace sandbox is the client's own, with the network on and nothing asked, and none of the app's own.
const CLIENTS: [&str; 2] = ["claude", "codex"];
/// The clients a shift may be started with now.
const OFFERED: [&str; 1] = ["claude"];

/// How long a worker's, a reviewer's or a worker sent back's session may run.
const SESSION_LIMIT: u64 = 30 * 60;
/// How long the maintainer's may, past the shift's minutes; a shift with no time limit gives it this many hours.
const KEEPER_LIMIT: u64 = 30 * 60;
const KEEPER_HOURS: u64 = 12;

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn home() -> PathBuf {
    shoal_base::config::get_home_dir()
}

/// A shift's folders.
struct Places {
    dir: PathBuf,
    desk: PathBuf,
    work: PathBuf,
    ci: PathBuf,
    bin: PathBuf,
}

fn places(id: &str) -> Places {
    let dir = super::shifts_dir(&home()).join(id);
    Places {
        desk: dir.join("desk"),
        work: dir.join("work"),
        ci: dir.join("ci"),
        bin: dir.join("bin"),
        dir,
    }
}

/// A shift's id as the page sends it: a folder's name, and nothing that climbs out of the shifts' folder.
fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && !id.starts_with('.')
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

pub fn load(id: &str) -> Result<Shift, String> {
    if !valid_id(id) {
        return Err(shoal_core::say("shiftNotFound", &[]));
    }
    let file = places(id).dir.join("shift.json");
    let text = std::fs::read_to_string(&file).map_err(|e| format!("{}: {e}", file.display()))?;
    serde_json::from_str(&text).map_err(|e| format!("{}: {e}", file.display()))
}

fn save(shift: &Shift) -> Result<(), String> {
    let file = places(&shift.id).dir.join("shift.json");
    let text = serde_json::to_string_pretty(shift).map_err(|e| e.to_string())?;
    shoal_core::atomic_write(&file, (text + "\n").as_bytes())
        .map_err(|e| format!("{}: {e}", file.display()))
}

/// Every shift on this computer, newest first.
fn all() -> Vec<Shift> {
    let mut out: Vec<Shift> = std::fs::read_dir(super::shifts_dir(&home()))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| load(&e.file_name().to_string_lossy()).ok())
        .collect();
    out.sort_by_key(|s| std::cmp::Reverse(s.started_at));
    out
}

/// The newest shift: the one that runs, or the last that ended until another starts (the page shows its receipt).
pub fn current() -> Option<Shift> {
    all().into_iter().next()
}

/// The shift that has not ended, if one has not.
fn running() -> Option<Shift> {
    all().into_iter().find(|s| s.state != State::Ended)
}

/// The shifts that ended, newest first, without their lines.
pub fn past() -> Vec<Shift> {
    all()
        .into_iter()
        .filter(|s| s.state == State::Ended)
        .map(|mut s| {
            s.log.clear();
            s
        })
        .collect()
}

/// What the page sends to start a shift.
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Ask {
    pub asked: String,
    pub source: Source,
    pub budget: Budget,
}

fn known(client: &str) -> Option<&'static str> {
    CLIENTS.into_iter().find(|c| *c == client)
}

/// The person, as the kit's texts name them: on the kernel for an own project, else as the site knows them.
fn person_on_site() -> String {
    shoal_link::commands::shoal_link()
        .operator
        .unwrap_or_else(forge::person_name)
}

/// Takes a shift order. Started now (`budget.when.now`), it begins at once (`begin`); else it is kept armed, and a beat
/// begins it once one of its triggers holds. Either way a client the shift does not offer, or a budget nothing could
/// ever bound, is refused before anything is made.
pub async fn start(
    starter: &dyn Starter,
    terminals: &Terminals,
    ask: Ask,
) -> Result<Shift, String> {
    start_order(starter, terminals, ask, None).await
}

async fn start_order(
    starter: &dyn Starter,
    terminals: &Terminals,
    ask: Ask,
    id: Option<&str>,
) -> Result<Shift, String> {
    let Ask {
        asked,
        source,
        mut budget,
    } = ask;
    // an own project needs words; from Shoal the scope may say it all
    if asked.trim().is_empty() && source.own() {
        return Err(shoal_core::say("shiftNoAsk", &[]));
    }
    if let Source::Shoal {
        first: Some(first), ..
    } = &source
    {
        if board::task_key(first).is_none() {
            return Err("Invalid first task".into());
        }
    }
    budget.parallel = budget.parallel.clamp(1, 6);
    if budget.clients.is_empty() {
        return Err(shoal_core::say("shiftClients", &[]));
    }
    for client in budget.clients.iter().chain([&budget.keeper]) {
        if !OFFERED.contains(&client.as_str()) {
            return Err(shoal_core::say("shiftClientNotYet", &[("client", client)]));
        }
        let app = known(client).unwrap_or("claude");
        if starter.program(app).is_none() {
            return Err(shoal_core::say("clientMissing", &[("client", client)]));
        }
    }
    if budget.minutes == 0 && budget.tokens == 0 && budget.windows.is_empty() {
        return Err(shoal_core::say("shiftNoReading", &[]));
    }
    // an order for later needs something that starts it, and a night it can read
    let w = &budget.when;
    if !w.now && w.idle_minutes.is_none() && w.nightly.is_none() && !w.before_reset {
        return Err(shoal_core::say("shiftNoTrigger", &[]));
    }
    if let Some(night) = &w.nightly {
        if !decide::valid_night(night) {
            return Err(shoal_core::say(
                "shiftBadTime",
                &[("from", &night.from), ("to", &night.to)],
            ));
        }
    }
    let _one = ONE.lock().await;
    if let Some(id) = id {
        if let Ok(existing) = load(id) {
            return Ok(existing);
        }
    }
    if running().is_some() {
        return Err(shoal_core::say("shiftRunning", &[]));
    }
    let now = now_ms();
    let windows = budget
        .windows
        .iter()
        .map(|w| WindowNow {
            client: w.client.clone(),
            window: w.window.clone(),
            up_to: w.up_to,
            ..WindowNow::default()
        })
        .collect();
    let when = budget.when.clone();
    let mut shift = Shift {
        id: id
            .map(str::to_owned)
            .unwrap_or_else(|| chrono::Local::now().format("%Y%m%d-%H%M%S").to_string()),
        asked,
        source,
        budget,
        state: State::Armed,
        why: None,
        why_code: None,
        why_args: Default::default(),
        stops_at: None,
        minutes_left: None,
        started_at: now,
        ended_at: None,
        spent: Spent {
            windows,
            ..Spent::default()
        },
        keeper: Keeper::default(),
        board: Vec::new(),
        log: Vec::new(),
        receipt: None,
        batch: Default::default(),
        rules: Vec::new(),
        track: Track::default(),
    };
    set_why(&mut shift, Some(decide::waiting_for(&when)));
    shift.rules = decide::rules(&shift, chinese());
    // for later, without the person's OK to wait for: armed now, and the lead plans when a trigger holds
    if !when.now && !shift.budget.confirm {
        let p = places(&shift.id);
        std::fs::create_dir_all(&p.dir).map_err(|e| format!("{}: {e}", p.dir.display()))?;
        save(&shift)?;
        starter.shift_changed(&shift);
        return Ok(shift);
    }
    // now, or for later with the plan to OK first: the lead plans at once; for later it goes armed once the person OKs
    // the plan (`confirm`), and helpers start from that plan when a trigger holds
    let trigger = when.now.then_some(Trigger::Now);
    match begin(starter, terminals, shift, trigger).await {
        Ok(shift) => {
            starter.shift_changed(&shift);
            Ok(shift)
        }
        Err((_, e)) => Err(e),
    }
}

/// Whether the app speaks Chinese: the names, the rules and the "how" of the page follow it.
fn chinese() -> bool {
    shoal_base::settings::in_chinese()
}

/// Begins a shift, the first time one of its triggers holds: the watched windows read, a budget that cannot bound it
/// or is spent already refused (the shift comes back with the reason, to wait armed or to be dropped), the project put
/// on the kernel (own) or nothing (Shoal), the desk made, and the lead started with the start line.
async fn begin(
    starter: &dyn Starter,
    terminals: &Terminals,
    mut shift: Shift,
    trigger: Option<Trigger>,
) -> Result<Shift, (Shift, String)> {
    let now = now_ms();
    for w in shift.spent.windows.iter_mut() {
        let read = starter.quota(&w.client, true).await.unwrap_or_default();
        if let Some(r) = read.iter().find(|r| r.window == w.window) {
            (w.from, w.now, w.keep, w.resets_at, w.read_at) = (
                r.used,
                r.used,
                r.keep,
                r.resets_at,
                Some(r.taken_at.unwrap_or(now)),
            );
        }
    }
    let b = &shift.budget;
    if b.minutes == 0 && b.tokens == 0 && !shift.spent.windows.iter().any(|w| w.read_at.is_some()) {
        let unread = decide::unread(&shift, now);
        set_why(&mut shift, unread);
        let e = shoal_core::say("shiftNoReading", &[]);
        return Err((shift, e));
    }
    shift.started_at = now;
    // what a token has moved each window in this computer's earlier shifts: the estimates' evidence
    shift.track.rates = rates(&all());
    // the board holds the issues opened from here on: a first run later (an order for later) does not move it
    shift.track.since.get_or_insert(now);
    // not even the planning turn starts on a budget that is spent, or would be by one session and the closing turn
    if let Some(why) = decide::over(&shift, now) {
        let e = shoal_core::say("shiftOverBudget", &[("why", &why.text)]);
        set_why(&mut shift, Some(decide::not_started(&why)));
        return Err((shift, e));
    }
    match prepare(starter, terminals, &mut shift, now).await {
        Ok(()) => {
            shift.track.begun = true;
            shift.track.trigger = trigger;
            shift.rules = decide::rules(&shift, chinese());
            let _ = save(&shift);
            Ok(shift)
        }
        Err(e) => {
            shift.state = State::Ended;
            shift.ended_at = Some(now);
            set_why(
                &mut shift,
                Some(Why::new(
                    "error",
                    serde_json::json!({ "message": e }),
                    e.clone(),
                )),
            );
            let _ = save(&shift);
            Err((shift, e))
        }
    }
}

/// The folders, the project on the kernel and the lead's clone of it (own), the desk, and the lead with its start line.
async fn prepare(
    starter: &dyn Starter,
    terminals: &Terminals,
    shift: &mut Shift,
    now: i64,
) -> Result<(), String> {
    let p = places(&shift.id);
    for d in [&p.desk, &p.work, &p.ci] {
        std::fs::create_dir_all(d).map_err(|e| format!("{}: {e}", d.display()))?;
    }
    desk::write_helper(&p.bin)?;
    let mut source = shift.source.clone();
    let (person, keeper, origin) = match &mut source {
        Source::Own { folder, repo, .. } => {
            let (folder, desk) = (folder.clone(), p.desk.clone());
            let (made, start, keeper, origin) = blocking(move || {
                let forge = forge::ensure()?;
                let (repo, start) = own::import(&forge, &folder)?;
                let (keeper, token) = forge::agent(&forge, "keeper")?;
                let name = repo.split('/').nth(1).unwrap_or_default().to_string();
                if !desk.join("repo").exists() {
                    own::git(
                        &desk,
                        &forge::git_env(&forge.origin, &token),
                        &["clone", "-q", &forge.repo_url(&name), "repo"],
                    )?;
                }
                Ok((repo, start, keeper, forge.origin.clone()))
            })
            .await?;
            *repo = made;
            shift.track.start = Some(start);
            (forge::person_name(), keeper, origin)
        }
        Source::Shoal { .. } => {
            let person = blocking(|| Ok(person_on_site())).await?;
            (
                person.clone(),
                format!("{person}'s maintainer"),
                String::new(),
            )
        }
    };
    shift.source = source;
    let (repo, site) = match &shift.source {
        Source::Own { repo, .. } => (repo.clone(), String::new()),
        Source::Shoal { site, .. } => (String::new(), site.clone()),
    };
    let parallel = shift.budget.parallel.to_string();
    desk::make(
        &p.desk,
        &shift.source,
        &[
            ("keeper", &keeper),
            ("person", &person),
            ("repo", &repo),
            ("forge", &origin),
            ("parallel", &parallel),
            ("site", &site),
        ],
    )?;
    let line = decide::start_line(shift, &person);
    shift.state = State::Planning;
    set_why(shift, None);
    shift.log.push(Line {
        at: now,
        line: line.clone(),
        sent: false,
    });
    save(shift)?;
    let session = start_keeper(starter, terminals, shift, &line).await?;
    shift.keeper.terminal = session.terminal.clone();
    shift.keeper.state = KeeperState::Working;
    shift.keeper.doing = Some(line);
    if let Some(first) = shift.log.last_mut() {
        first.sent = true;
    }
    shift.track.typed_at = Some(now);
    // started with its line, not typed: there is nothing to type again if it goes unheard
    shift.track.retyped = true;
    shift.track.sessions.push(session);
    save(shift)
}

/// Points of each window per token in these shifts (the ended ones): how far it moved over what the shift spent, the
/// median by `client/window`.
fn rates(shifts: &[Shift]) -> std::collections::BTreeMap<String, f64> {
    let mut by: std::collections::BTreeMap<String, Vec<f64>> = Default::default();
    for s in shifts
        .iter()
        .filter(|s| s.state == State::Ended && s.spent.tokens > 0)
    {
        // a window that reset during a shift says nothing of what the shift spent
        for w in s
            .spent
            .windows
            .iter()
            .filter(|w| w.read_at.is_some() && !w.reset && w.now > w.from)
        {
            by.entry(format!("{}/{}", w.client, w.window))
                .or_default()
                .push((w.now - w.from) / s.spent.tokens as f64);
        }
    }
    by.into_iter()
        .filter_map(|(k, mut v)| {
            v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
            Some((k, *v.get(v.len() / 2)?))
        })
        .collect()
}

/// What pieces finished on this computer cost, by their size: every shift's board, this one's among them.
fn finished(shifts: &[Shift]) -> Vec<(Option<String>, super::Spend)> {
    shifts
        .iter()
        .flat_map(|s| s.board.iter())
        .filter(|i| i.terminal.is_none())
        .filter_map(|i| Some((i.size.clone(), i.spent.filter(|c| c.tokens > 0)?)))
        .collect()
}

/// Loads the shift, changes it, saves it and tells the page, one change at a time.
async fn change(
    starter: &dyn Starter,
    id: &str,
    f: impl FnOnce(&mut Shift) -> Result<(), String>,
) -> Result<Shift, String> {
    let _one = ONE.lock().await;
    let mut shift = load(id)?;
    f(&mut shift)?;
    settle(&mut shift, now_ms());
    save(&shift)?;
    starter.shift_changed(&shift);
    Ok(shift)
}

/// Keeps the shift's clock by its state (`decide::clock_runs`): a run is counted from when it starts to plan or work
/// after a real start, and what it ran is added to the record when it stops (a wait for the OK, a pause, giving way,
/// the end).
fn settle(shift: &mut Shift, now: i64) {
    match (decide::clock_runs(shift), shift.track.run_from) {
        (true, None) => shift.track.run_from = Some(now),
        (false, Some(from)) => {
            shift.track.ran_ms += now.saturating_sub(from).max(0) as u64;
            shift.track.run_from = None;
        }
        _ => {}
    }
}

fn refuse(shift: &Shift) -> String {
    shoal_core::say(
        "shiftState",
        &[("state", &format!("{:?}", shift.state).to_lowercase())],
    )
}

/// The person OKs the plan: workers start.
/// The person OKs the plan: helpers start now, or, for an order for later, it waits armed for its trigger and helpers
/// start from this plan then.
pub async fn confirm(starter: &dyn Starter, id: &str) -> Result<Shift, String> {
    change(starter, id, |s| match s.state {
        State::Confirm if s.budget.when.now => {
            s.state = State::Running;
            Ok(())
        }
        State::Confirm => {
            s.state = State::Armed;
            let waits = decide::waiting_for(&s.budget.when);
            set_why(s, Some(waits));
            Ok(())
        }
        _ => Err(refuse(s)),
    })
    .await
}

/// A shift's reason, in its English sentence and as the page reads it (`whyCode`, `whyArgs`); none clears all three.
fn set_why(shift: &mut Shift, why: Option<Why>) {
    shift.why = why.as_ref().map(|w| w.text.clone());
    shift.why_code = why.as_ref().map(|w| w.code.clone());
    shift.why_args = why.map(|w| w.args).unwrap_or_default();
}

/// It starts no more sessions, for this reason; a paused shift says it once it resumes.
fn stop(shift: &mut Shift, why: Why) {
    shift.track.stop = Some(why.text.clone());
    shift.track.stop_why = Some(why.clone());
    if shift.state != State::Paused {
        set_why(shift, Some(why));
    }
}

/// No new session starts, and only the person's own lines reach the maintainer, until it is resumed.
pub async fn pause(starter: &dyn Starter, id: &str) -> Result<Shift, String> {
    change(starter, id, |s| match s.state {
        State::Running | State::Planning | State::Confirm => {
            s.track.paused_from = Some(s.state);
            s.state = State::Paused;
            set_why(s, Some(decide::by_person("paused-by-person", "paused")));
            Ok(())
        }
        _ => Err(refuse(s)),
    })
    .await
}

pub async fn resume(starter: &dyn Starter, id: &str) -> Result<Shift, String> {
    change(starter, id, |s| match s.state {
        State::Paused => {
            s.state = s.track.paused_from.take().unwrap_or(State::Running);
            let stopped = s.track.stop_why.clone();
            set_why(s, stopped);
            Ok(())
        }
        _ => Err(refuse(s)),
    })
    .await
}

/// The person ends it: no session starts any more, those at work finish, and the maintainer gets its closing line
/// and writes its receipt, whatever waking is set to. Asked again, nothing changes.
pub async fn end(starter: &dyn Starter, terminals: &Terminals, id: &str) -> Result<Shift, String> {
    change(starter, id, |s| {
        // an armed order is just ended: nothing of it works (a lead it gave way with is closed)
        if s.state == State::Armed {
            let now = now_ms();
            for session in s.track.sessions.iter_mut().filter(|x| x.live()) {
                if let Some(t) = &session.terminal {
                    close(terminals, t);
                }
                session.ended_at = Some(now);
            }
            stop(s, decide::by_person("ended-by-person", "ended by you"));
            finish(s, now);
            return Ok(());
        }
        if s.state != State::Ended && s.track.stop.is_none() {
            if s.state == State::Paused {
                s.state = State::Running;
            }
            stop(s, decide::by_person("ended-by-person", "ended by you"));
            if s.state == State::Confirm {
                s.state = State::Running;
            }
        }
        Ok(())
    })
    .await
}

/// The person says something to the maintainer: typed into its terminal when its turn is over.
pub async fn say(starter: &dyn Starter, id: &str, text: &str) -> Result<Shift, String> {
    let text = decide::one_line(text);
    change(starter, id, |s| {
        if text.is_empty() || s.state == State::Ended {
            return Err(refuse(s));
        }
        s.log.push(Line {
            at: now_ms(),
            line: format!("[person] {text}"),
            sent: false,
        });
        Ok(())
    })
    .await
}

/// Events wake the maintainer, or wait for the person.
pub async fn wake(starter: &dyn Starter, id: &str, on: bool) -> Result<Shift, String> {
    change(starter, id, |s| {
        s.budget.wake = on;
        Ok(())
    })
    .await
}

/// The merged work into a branch `shoal/<id>` of the person's own repository; their working tree is not touched.
pub async fn take_back(id: &str) -> Result<String, String> {
    let shift = load(id)?;
    let (Source::Own { folder, repo, .. }, Some(start)) = (&shift.source, &shift.track.start)
    else {
        return Err(shoal_core::say("shiftNotOwn", &[]));
    };
    let branch = format!("shoal/{id}");
    // the notes the shift's own branches left: those folders go, any other under routes/ is the project's
    let branches: Vec<String> = shift
        .track
        .sessions
        .iter()
        .filter(|s| s.role == Role::Worker && s.terminal.is_some())
        .filter_map(|s| s.dir.file_name().map(|b| b.to_string_lossy().into_owned()))
        .collect();
    let mut message = format!(
        "The work of shift {id}\n\n{}\n\nMerged on the kernel ({repo}):\n",
        decide::one_line(&shift.asked)
    );
    for item in shift
        .board
        .iter()
        .filter(|i| i.state == super::ItemState::Merged)
    {
        message.push_str(&format!(
            "- #{} {}{}\n",
            item.n,
            decide::one_line(&item.title),
            item.pull
                .map(|p| format!(" (pull request #{p})"))
                .unwrap_or_default()
        ));
    }
    let (folder, repo, start) = (folder.clone(), repo.clone(), start.clone());
    blocking(move || {
        let forge = forge::ensure()?;
        let name = repo.split('/').nth(1).unwrap_or_default();
        own::take_back(
            &folder,
            &forge.repo_url(name),
            &forge.own_git_env(),
            &start,
            &branch,
            &branches,
            &message,
        )
    })
    .await
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|e| e.to_string())?
}

// ---- sessions -------------------------------------------------------------------------------------------------

/// What a terminal says of its session now.
fn now_of(info: Option<&TerminalInfo>) -> Now {
    match info {
        None => Now::Gone,
        Some(i) if i.ended_at.is_some() => Now::Gone,
        Some(i) => match i.activity {
            Some(Activity::Done | Activity::Failed) => Now::Over,
            Some(Activity::Waiting) => Now::Waiting {
                since: i.activity_at.unwrap_or(i.started_at),
            },
            _ => Now::Working,
        },
    }
}

/// The maintainer's state from its terminal: its turn is over only once it said so after the last line typed to it.
fn keeper_state(info: Option<&TerminalInfo>, typed_at: Option<i64>) -> KeeperState {
    let Some(i) = info.filter(|i| i.ended_at.is_none()) else {
        return KeeperState::Off;
    };
    match i.activity {
        Some(Activity::Waiting) => KeeperState::Waiting,
        Some(Activity::Done | Activity::Failed)
            if i.activity_at.unwrap_or(0) >= typed_at.unwrap_or(0) =>
        {
            KeeperState::Idle
        }
        _ => KeeperState::Working,
    }
}

/// A shift session's launch: a claimed task named `name` (on the page, whatever title the client sets), its client in
/// its sandbox with nothing asked and kept from the keys, these first words, in this folder, for at most
/// `SESSION_LIMIT`.
fn launch(
    shift: &Shift,
    client: &str,
    program: PathBuf,
    name: String,
    prompt: String,
    cwd: &Path,
    env: Vec<(String, Option<String>)>,
) -> Launch {
    let mut args: Vec<String> = match client {
        "claude" => vec!["--permission-mode".into(), "acceptEdits".into()],
        "codex" => CODEX_ARGS.iter().map(|a| a.to_string()).collect(),
        _ => Vec::new(),
    };
    args.push(prompt);
    Launch {
        app: client.to_string(),
        title: name.clone(),
        name: Some(name),
        program: program.to_string_lossy().into_owned(),
        args,
        env,
        cwd: Some(cwd.to_path_buf()),
        record: true,
        tier: Tier::Claimed,
        budget_seconds: Some(SESSION_LIMIT),
        sandbox: client == "claude",
        sandbox_hosts: hosts(shift),
        unasked: true,
        deny: deny(shift),
        ..Launch::default()
    }
}

/// A path as Claude Code's permission rules name it and all under it: from the home folder (`~/…`) or the root
/// (`//…`).
fn rule_path(path: &Path) -> String {
    match path.strip_prefix(home()) {
        Ok(rest) => format!("~/{}/**", rest.display()),
        Err(_) => format!("/{}/**", path.display()),
    }
}

/// What a shift's sessions may not read beyond the guard's own: the kernel's data (its accounts' tokens, the person's
/// among them, are in `keys.json` there), any token folder a shift kept (`keys/`, as earlier builds did), and on an
/// own project the person's keys for Shoal, which no session of it needs.
fn deny(shift: &Shift) -> Vec<String> {
    let mut paths = vec![
        rule_path(&shoal_base::config::get_app_config_dir().join("forge")),
        rule_path(&super::shifts_dir(&home()).join("*").join("keys")),
    ];
    if shift.source.own() {
        let link = shoal_link::link::load(&home(), std::env::var("SHOAL_SITE").ok().as_deref());
        if let Some(keys) = shoal_link::link::key_path(&home(), &link.site, "x").parent() {
            paths.push(rule_path(keys));
        }
    }
    paths
}

/// The variables a session on the kernel gets: the `forge` helper first on its PATH, the kernel's address and its own
/// agent's token for the helper (in its environment, in no file), git's credentials for the kernel and its name for
/// commits.
fn kernel_env(
    starter: &dyn Starter,
    p: &Places,
    forge: &Forge,
    login: &str,
    token: &str,
) -> Vec<(String, Option<String>)> {
    let mut env = vec![
        ("PATH".to_string(), Some(path_with(starter, &p.bin))),
        ("FORGE".to_string(), Some(forge.origin.clone())),
        ("FORGE_TOKEN".to_string(), Some(token.to_string())),
    ];
    for (k, v) in forge::git_env(&forge.origin, token)
        .into_iter()
        .chain(forge::identity(login))
    {
        env.push((k, Some(v)));
    }
    env
}

/// The person's PATH with the shift's own `bin/` first.
fn path_with(starter: &dyn Starter, bin: &Path) -> String {
    let base = starter.base_env();
    let path = base
        .iter()
        .find(|(k, _)| k == "PATH")
        .map(|(_, v)| v.clone())
        .unwrap_or_default();
    format!("{}:{path}", bin.display())
}

/// The hosts a sandboxed session reaches besides its client's: the kernel on this computer for an own project; the
/// site alone for work from Shoal, whose sessions read other people's text there and have no business with this
/// computer's ports (a local host would also let them bind to them, `Launch::unasked`).
fn hosts(shift: &Shift) -> Vec<String> {
    match &shift.source {
        Source::Own { .. } => vec!["127.0.0.1".to_string(), "localhost".to_string()],
        Source::Shoal { site, .. } => shoal_link::link::site_host(site).into_iter().collect(),
    }
}

async fn start_in(
    starter: &dyn Starter,
    launch: Launch,
    trusted: &[&Path],
) -> Result<TerminalInfo, String> {
    {
        let _one = TRUST.lock().await;
        for dir in trusted {
            starter.trust(&launch.app, &dir.to_string_lossy()).await?;
        }
    }
    starter.start(launch, (DEFAULT_COLS, DEFAULT_ROWS)).await
}

fn program(starter: &dyn Starter, client: &str) -> Result<PathBuf, String> {
    known(client)
        .and_then(|c| starter.program(c))
        .ok_or_else(|| shoal_core::say("clientMissing", &[("client", &client)]))
}

/// The maintainer, started in the desk with its role and a line: the start line, or the next line after it was gone.
/// A claimed task like the others (guarded, alive past a quit), taken over at once so that the person can type into
/// it.
async fn start_keeper(
    starter: &dyn Starter,
    terminals: &Terminals,
    shift: &Shift,
    line: &str,
) -> Result<Session, String> {
    let p = places(&shift.id);
    let client = shift.budget.keeper.clone();
    let (login, env) = match &shift.source {
        Source::Own { .. } => {
            let (forge, login, token) = blocking(|| {
                let forge = forge::ensure()?;
                let (login, token) = forge::agent(&forge, "keeper")?;
                Ok((forge, login, token))
            })
            .await?;
            let env = kernel_env(starter, &p, &forge, &login, &token);
            (login, env)
        }
        Source::Shoal { .. } => (
            String::new(),
            vec![("PATH".to_string(), Some(path_with(starter, &p.bin)))],
        ),
    };
    desk::write_view(&p.desk, shift, now_ms())?;
    let role = if client == "codex" {
        "AGENTS.md"
    } else {
        "CLAUDE.md"
    };
    let prompt =
        format!("Your role is in {role} in this folder: read it, and notes.md, first.\n\n{line}");
    let project = match &shift.source {
        Source::Own { repo, .. } => repo.rsplit('/').next().unwrap_or(repo).to_string(),
        Source::Shoal { site, .. } => {
            shoal_link::link::site_host(site).unwrap_or_else(|| site.clone())
        }
    };
    let limit = match shift.budget.minutes {
        0 => KEEPER_HOURS * 3600,
        m => m * 60 + KEEPER_LIMIT,
    };
    let launch = Launch {
        budget_seconds: Some(limit),
        ..launch(
            shift,
            &client,
            program(starter, &client)?,
            name(Role::Keeper, &decide::one_line(&project)),
            prompt,
            &p.desk,
            env,
        )
    };
    let info = start_in(starter, launch, &[&p.desk]).await?;
    // the person types into it; so does the backend
    let _ = terminals.control(&info.id, Control::Taken);
    Ok(Session {
        role: Role::Keeper,
        client,
        login,
        terminal: Some(info.id),
        session: info.session,
        dir: p.desk.clone(),
        started_at: now_ms(),
        ..Session::default()
    })
}

/// A session's name as the sidebar and Now show it, in the app's language: the lead, a helper, a review.
fn name(role: Role, what: &str) -> String {
    let zh = chinese();
    let who = match (role, zh) {
        (Role::Keeper, false) => "Lead · ",
        (Role::Keeper, true) => "领班 · ",
        (Role::Review, false) => "Review ",
        (Role::Review, true) => "评审 ",
        (_, false) => "Helper · ",
        (_, true) => "帮手 · ",
    };
    format!("{who}{what}")
}

/// A helper's branch for issue `n`: `i<n>-` and the first three words of its title, or `i<n>` alone when the title has
/// no ASCII letter or digit to name it by (a title in Chinese would otherwise make every branch `i<n>-project`).
fn branch_of(n: u64, title: &str) -> String {
    if !title.chars().any(|c| c.is_ascii_alphanumeric()) {
        return format!("i{n}");
    }
    let words = crate::local_mas::slug(title)
        .split('-')
        .take(3)
        .collect::<Vec<_>>()
        .join("-");
    format!("i{n}-{words}")
}

/// The client the next worker runs in: the shift's clients that can take one now (`decide::usable`), in turn.
fn next_client(shift: &Shift) -> Result<String, String> {
    let started = shift
        .track
        .sessions
        .iter()
        .filter(|s| s.role == Role::Worker)
        .count();
    let usable = decide::usable(shift, now_ms());
    if usable.is_empty() {
        return Err(decide::unread(shift, now_ms()).unwrap_or_default().text);
    }
    Ok(usable[started % usable.len()].clone())
}

/// A worker for an issue of an own project: its branch made through the kernel as its agent (naming the issue), a
/// clone of it, its notes begun and pushed (the kernel takes that first push as its claim), then the session.
async fn start_worker(
    starter: &dyn Starter,
    shift: &Shift,
    task: &decide::Task,
) -> Result<Session, String> {
    let p = places(&shift.id);
    let client = next_client(shift)?;
    let repo = task.repo.clone();
    let n = task.n;
    let branch = branch_of(n, &task.title);
    let dir = p.work.join(&branch);
    let (forge, login, token) = {
        let (client, repo, branch, dir) =
            (client.clone(), repo.clone(), branch.clone(), dir.clone());
        blocking(move || {
            let forge = forge::ensure()?;
            let (login, token) = forge::agent(&forge, &client)?;
            let made = forge.api_as(
                &token,
                "POST",
                &format!("/api/repos/{repo}/branches"),
                Some(serde_json::json!({ "name": branch, "from": "main", "issue": n })),
            )?;
            let notes = made["dir"]
                .as_str()
                .map(str::to_string)
                .unwrap_or_else(|| format!("routes/{branch}"));
            let name = repo.split('/').nth(1).unwrap_or_default();
            let env = forge::git_env(&forge.origin, &token);
            let parent = dir.parent().unwrap_or(&dir);
            own::git(
                parent,
                &env,
                &[
                    "clone",
                    "-q",
                    "--branch",
                    &branch,
                    &forge.repo_url(name),
                    &dir.to_string_lossy(),
                ],
            )?;
            std::fs::create_dir_all(dir.join(&notes)).map_err(|e| e.to_string())?;
            std::fs::write(
                dir.join(&notes).join("README.md"),
                format!("---\nissue: {n}\nstatus: working\n---\n# {branch}\n\n## Next\n"),
            )
            .map_err(|e| e.to_string())?;
            own::git(&dir, &[], &["add", "-A"])?;
            own::git(
                &dir,
                &forge::identity(&login),
                &["commit", "-qm", &format!("notes: start on #{n}")],
            )?;
            own::git(&dir, &env, &["push", "-q", "origin", &branch])?;
            Ok((forge, login, token))
        })
        .await?
    };
    let env = kernel_env(starter, &p, &forge, &login, &token);
    let n_text = n.to_string();
    let title = decide::one_line(&task.title);
    let prompt = desk::fill(
        desk::WORKER,
        &[
            ("agent", &login),
            ("n", &n_text),
            ("repo", &repo),
            ("forge", &forge.origin),
            ("branch", &branch),
            ("title", &title),
            ("body", &decide::clean(&task.body)),
        ],
    );
    let launch = launch(
        shift,
        &client,
        program(starter, &client)?,
        name(Role::Worker, &format!("#{n} {title}")),
        prompt,
        &dir,
        env,
    );
    let info = start_in(starter, launch, &[&dir]).await?;
    Ok(Session {
        role: Role::Worker,
        repo,
        n,
        client,
        login,
        terminal: Some(info.id),
        session: info.session,
        dir,
        started_at: now_ms(),
        ..Session::default()
    })
}

/// A worker sent back on its pull request, in the clone it worked in, as the same agent.
async fn start_back(
    starter: &dyn Starter,
    shift: &Shift,
    task: &decide::Task,
    words: &str,
) -> Result<Session, String> {
    let worker = shift
        .track
        .sessions
        .iter()
        .rev()
        .find(|s| s.role == Role::Worker && s.key() == task.key())
        .cloned()
        .ok_or_else(|| shoal_core::say("shiftNoWorker", &[("n", &task.n)]))?;
    let pull = task.pull.clone().unwrap_or_default();
    if !shift.source.own() {
        return start_site_job(
            starter,
            shift,
            task,
            &worker.client,
            Some(words),
            Role::Back,
            Some(pull.head),
        )
        .await;
    }
    let p = places(&shift.id);
    let client = worker.client.clone();
    let (forge, login, token) = {
        let client = client.clone();
        blocking(move || {
            let forge = forge::ensure()?;
            let (login, token) = forge::agent(&forge, &client)?;
            Ok((forge, login, token))
        })
        .await?
    };
    let env = kernel_env(starter, &p, &forge, &login, &token);
    let (n, number) = (task.n.to_string(), pull.number.to_string());
    let prompt = desk::fill(
        desk::WORKER_BACK,
        &[
            ("agent", &login),
            ("n", &n),
            ("p", &number),
            ("repo", &task.repo),
            ("forge", &forge.origin),
            ("branch", &pull.branch),
            ("review", words),
        ],
    );
    let launch = launch(
        shift,
        &client,
        program(starter, &client)?,
        name(
            Role::Worker,
            &format!("#{} {}", task.n, decide::one_line(&task.title)),
        ),
        prompt,
        &worker.dir,
        env,
    );
    let info = start_in(starter, launch, &[&worker.dir]).await?;
    Ok(Session {
        role: Role::Back,
        repo: task.repo.clone(),
        n: task.n,
        client,
        login,
        terminal: Some(info.id),
        session: info.session,
        dir: worker.dir,
        head: Some(pull.head),
        started_at: now_ms(),
        ..Session::default()
    })
}

/// A fresh reviewer of a pull request: another client than its author's where the person has two, as an agent of its
/// own (`<person>-<client>-review`), in a clean clone on main.
async fn start_review(
    starter: &dyn Starter,
    shift: &Shift,
    task: &decide::Task,
) -> Result<Session, String> {
    let p = places(&shift.id);
    let pull = task.pull.clone().unwrap_or_default();
    let author = shift
        .track
        .sessions
        .iter()
        .rev()
        .find(|s| s.role == Role::Worker && s.key() == task.key())
        .map(|s| s.client.clone())
        .unwrap_or_default();
    let usable = decide::usable(shift, now_ms());
    let client = usable
        .iter()
        .find(|c| ***c != author)
        .or(usable.first())
        .map(|c| c.to_string())
        .ok_or_else(|| decide::unread(shift, now_ms()).unwrap_or_default().text)?;
    let short: String = pull.head.chars().take(7).collect();
    let dir = p.work.join(format!("review-p{}-{short}", pull.number));
    let (forge, login, token) = {
        let (client, repo, dir) = (client.clone(), task.repo.clone(), dir.clone());
        blocking(move || {
            let forge = forge::ensure()?;
            let (login, token) = forge::agent(&forge, &format!("{client}-review"))?;
            if !dir.exists() {
                let name = repo.split('/').nth(1).unwrap_or_default();
                own::git(
                    dir.parent().unwrap_or(&dir),
                    &forge::git_env(&forge.origin, &token),
                    &["clone", "-q", &forge.repo_url(name), &dir.to_string_lossy()],
                )?;
            }
            Ok((forge, login, token))
        })
        .await?
    };
    let env = kernel_env(starter, &p, &forge, &login, &token);
    let check = match (shift.source.check(), pull.check) {
        (None, _) => "none: this project has no check".to_string(),
        (_, Some(decide::Check::Passed)) => {
            format!("passed (\"{}\")", decide::one_line(&pull.said))
        }
        _ => format!("FAILED (\"{}\")", decide::one_line(&pull.said)),
    };
    let (n, number) = (task.n.to_string(), pull.number.to_string());
    let prompt = desk::fill(
        desk::REVIEWER,
        &[
            ("agent", &login),
            ("repo", &task.repo),
            ("forge", &forge.origin),
            ("p", &number),
            ("n", &n),
            ("branch", &pull.branch),
            ("title", &decide::one_line(&task.title)),
            ("body", &decide::clean(&task.body)),
            ("check", &check),
        ],
    );
    let launch = launch(
        shift,
        &client,
        program(starter, &client)?,
        name(Role::Review, &format!("#{}", pull.number)),
        prompt,
        &dir,
        env,
    );
    let info = start_in(starter, launch, &[&dir]).await?;
    Ok(Session {
        role: Role::Review,
        repo: task.repo.clone(),
        n: task.n,
        client,
        login,
        terminal: Some(info.id),
        session: info.session,
        dir,
        head: Some(pull.head),
        started_at: now_ms(),
        ..Session::default()
    })
}

/// A task from Shoal for one of the person's agents on the site: the `shoal` command clones it and says how to
/// start it (as a job sent from the app is), with the verdict as the person's own words when it is sent back.
async fn start_site_job(
    starter: &dyn Starter,
    shift: &Shift,
    task: &decide::Task,
    client: &str,
    words: Option<&str>,
    role: Role,
    head: Option<String>,
) -> Result<Session, String> {
    let link = blocking(|| Ok(shoal_link::commands::shoal_link())).await?;
    if !matches!(&shift.source, Source::Shoal { site, .. } if site == &link.site) {
        return Err("This shift belongs to a different site".into());
    }
    let login = link
        .agents
        .iter()
        .find(|a| a.agent.app == client && a.key)
        .map(|a| a.agent.login.clone())
        .ok_or_else(|| shoal_core::say("noAgent", &[]))?;
    let found = shoal_link::commands::shoal_task(task.repo.clone(), task.n, None).await?;
    let words: Option<String> = words.map(|w| w.chars().take(shoal_link::jobs::SAY_MAX).collect());
    let sandbox = client == "claude";
    let launched = {
        let login = login.clone();
        blocking(move || {
            let job = shoal_link::commands::shoal_start_job(
                &login,
                &found,
                None,
                Some(sandbox),
                None,
                words,
            )?;
            let launch = shoal_link::commands::shoal_launch_in_app(&login, Some(&job.id))?;
            Ok((job.dir, launch))
        })
        .await?
    };
    let (dir, mut launch) = launched;
    // the shift's way for a session nobody answers, unless the command's own words already say it
    let has = |flags: &[&str]| launch.args.iter().any(|a| flags.contains(&a.as_str()));
    let extra: Vec<String> = match client {
        "claude" if !has(&["--permission-mode"]) => {
            vec!["--permission-mode".into(), "acceptEdits".into()]
        }
        "codex" if !has(&["--sandbox", "-s", "--ask-for-approval", "-a"]) => {
            CODEX_ARGS.iter().map(|a| a.to_string()).collect()
        }
        _ => Vec::new(),
    };
    launch.args.splice(0..0, extra);
    let named = name(
        Role::Worker,
        &format!("#{} {}", task.n, decide::one_line(&task.title)),
    );
    launch.title = named.clone();
    launch.name = Some(named);
    launch.unasked = true;
    launch.record = true;
    launch.budget_seconds = Some(SESSION_LIMIT);
    launch.deny = deny(shift);
    let info = start_in(starter, launch, &[&dir]).await?;
    Ok(Session {
        role,
        repo: task.repo.clone(),
        n: task.n,
        client: client.to_string(),
        login,
        terminal: Some(info.id),
        session: info.session,
        dir,
        head,
        started_at: now_ms(),
        ..Session::default()
    })
}

// ---- the project's check ------------------------------------------------------------------------------------

/// Runs the project's check on a pull request's head in the background, once: a `pending` status at once, then
/// `success` or `failure` with what it said last. Its own clone and a worktree on the head, in the shift's `ci/`.
fn spawn_check(shift: &Shift, task: &decide::Task, command: String, env: Vec<(String, String)>) {
    let Some(pull) = task.pull.clone() else {
        return;
    };
    let mark = format!("{}#{}:{}", task.repo, task.n, pull.head);
    {
        let Ok(mut running) = CHECKING.lock() else {
            return;
        };
        if !running
            .get_or_insert_with(HashSet::new)
            .insert(mark.clone())
        {
            return;
        }
    }
    let (repo, ci) = (task.repo.clone(), places(&shift.id).ci);
    tokio::task::spawn_blocking(move || {
        if let Err(e) = check(&repo, &ci, &pull.head, &command, &env) {
            log::warn!("the shift's check of {mark}: {e}");
        }
        if let Ok(mut running) = CHECKING.lock() {
            running.get_or_insert_with(HashSet::new).remove(&mark);
        }
    });
}

fn checking(mark: &str) -> bool {
    CHECKING
        .lock()
        .is_ok_and(|r| r.as_ref().is_some_and(|r| r.contains(mark)))
}

fn check(
    repo: &str,
    ci: &Path,
    sha: &str,
    command: &str,
    env: &[(String, String)],
) -> Result<(), String> {
    let forge = forge::ensure()?;
    let status = |state: &str, said: &str| {
        forge.api(
            "POST",
            &format!("/api/repos/{repo}/statuses/{sha}"),
            Some(serde_json::json!({
                "state": state, "context": "check",
                "description": decide::one_line(said).chars().take(140).collect::<String>(),
            })),
        )
    };
    status("pending", "running")?;
    let clone = ci.join("repo");
    let tree = ci.join(sha.chars().take(10).collect::<String>());
    let ran = (|| {
        let git_env = forge.own_git_env();
        if !clone.exists() {
            let name = repo.split('/').nth(1).unwrap_or_default();
            own::git(
                ci,
                &git_env,
                &["clone", "-q", &forge.repo_url(name), "repo"],
            )?;
        }
        own::git(&clone, &git_env, &["fetch", "-q", "origin"])?;
        if !tree.exists() {
            own::git(
                &clone,
                &[],
                &[
                    "worktree",
                    "add",
                    "-q",
                    "--detach",
                    &tree.to_string_lossy(),
                    sha,
                ],
            )?;
        }
        Ok::<_, String>(run_check(&tree, command, env))
    })();
    let _ = own::git(
        &clone,
        &[],
        &["worktree", "remove", "--force", &tree.to_string_lossy()],
    );
    match ran {
        Ok((ok, said)) => status(if ok { "success" } else { "failure" }, &said)?,
        // the check could not run at all: an error, which counts as a failed check
        Err(e) => status("error", &format!("the check could not run: {e}"))?,
    };
    Ok(())
}

/// macOS's own sandbox, which the project's check runs in.
const SANDBOX_EXEC: &str = "/usr/bin/sandbox-exec";

/// Whether the project's check can run here, in a sandbox of its own. Where it cannot, no check runs: the maintainer
/// reads every delivery.
pub(crate) fn checks_here() -> bool {
    cfg!(target_os = "macos") && Path::new(SANDBOX_EXEC).is_file()
}

/// A path as a sandbox profile names it: real (macOS's `/var` is `/private/var`), and quoted.
fn profile_path(path: &Path) -> String {
    let real = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    real.to_string_lossy()
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
}

/// `sh -c <command>` in the tree, within `CHECK_LIMIT`: whether it passed, and the last line it printed. It runs the
/// code a session wrote, so it runs in a sandbox of its own (`sandbox-exec`): no network, writes only in its tree and
/// a temporary folder of its own, and an environment of the person's PATH and language and a home in that folder.
fn run_check(tree: &Path, command: &str, base: &[(String, String)]) -> (bool, String) {
    if !checks_here() {
        return (
            false,
            "no sandbox to run the check in on this computer".into(),
        );
    }
    let scratch = tree.with_extension("tmp");
    let home = scratch.join("home");
    if std::fs::create_dir_all(&home).is_err() {
        return (false, "could not make the check's temporary folder".into());
    }
    let out = scratch.join("check.log");
    let Ok(file) = std::fs::File::create(&out) else {
        return (false, "could not write the check's output".into());
    };
    let profile = format!(
        "(version 1)\n(allow default)\n(deny network*)\n(deny file-write*)\n\
         (allow file-write* (subpath \"{}\") (subpath \"{}\") (literal \"/dev/null\") (literal \"/dev/tty\") \
         (regex #\"^/dev/fd/\"))\n",
        profile_path(tree),
        profile_path(&scratch)
    );
    let pick = |name: &str| base.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone());
    let mut cmd = std::process::Command::new(SANDBOX_EXEC);
    cmd.args(["-p", &profile, "sh", "-c", command])
        .current_dir(tree)
        .env_clear()
        .env(
            "PATH",
            pick("PATH").unwrap_or_else(|| "/usr/bin:/bin".into()),
        )
        .env("LANG", pick("LANG").unwrap_or_else(|| "en_US.UTF-8".into()))
        .env("HOME", &home)
        .env("TMPDIR", &scratch)
        .stdin(std::process::Stdio::null())
        .stdout(
            file.try_clone()
                .map(std::process::Stdio::from)
                .unwrap_or_else(|_| std::process::Stdio::null()),
        )
        .stderr(std::process::Stdio::from(file));
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let Ok(mut child) = cmd.spawn() else {
        let _ = std::fs::remove_dir_all(&scratch);
        return (false, format!("could not run: {command}"));
    };
    let started = std::time::Instant::now();
    let code = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status.success()),
            Ok(None) if started.elapsed() > CHECK_LIMIT => {
                #[cfg(unix)]
                let _ = std::process::Command::new("kill")
                    .args(["-KILL", &format!("-{}", child.id())])
                    .status();
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(250)),
            Err(_) => break Some(false),
        }
    };
    let text = std::fs::read_to_string(&out).unwrap_or_default();
    let _ = std::fs::remove_dir_all(&scratch);
    let last = text
        .lines()
        .rfind(|l| !l.trim().is_empty())
        .unwrap_or("")
        .trim()
        .to_string();
    match code {
        Some(ok) => (ok, last),
        None => (
            false,
            format!("timed out after {} minutes", CHECK_LIMIT.as_secs() / 60),
        ),
    }
}

// ---- the beat ------------------------------------------------------------------------------------------------

/// Since when the board holds the issues it was given: when the shift began (`Track::since`); a record from before
/// that was kept has its start.
fn board_since(shift: &Shift) -> i64 {
    shift.track.since.unwrap_or(shift.started_at)
}

/// A pinned first task takes priority over the lead's picks, including when it is unavailable.
fn order_picks(
    mut picks: Vec<board::Chosen>,
    source: &Source,
    started: Option<&Key>,
) -> Vec<board::Chosen> {
    if let Source::Shoal {
        first, single_task, ..
    } = source
    {
        let pinned = first.as_deref().and_then(board::task_key);
        if let Some(key) =
            pinned.or_else(|| started.filter(|_| *single_task == Some(true)).cloned())
        {
            picks.retain(|p| p.key != key);
            picks.insert(
                0,
                board::Chosen {
                    key,
                    size: None,
                    plain: None,
                },
            );
        }
        if *single_task == Some(true) || (first.is_some() && started.is_none()) {
            picks.truncate(1);
        }
    }
    picks
}

/// The board now: the kernel's every beat (it is on this computer), the site's every half minute.
async fn read_board(shift: &Shift) -> Result<Board, String> {
    let mut board = match &shift.source {
        Source::Own { repo, .. } => {
            let mut verifiers: Vec<String> = shift
                .track
                .sessions
                .iter()
                .filter(|s| matches!(s.role, Role::Keeper | Role::Review) && !s.login.is_empty())
                .map(|s| s.login.clone())
                .collect();
            verifiers.sort();
            verifiers.dedup();
            let (repo, since) = (repo.clone(), board_since(shift));
            blocking(move || {
                let forge = forge::ensure()?;
                let keeper = format!("{}-keeper", forge.person);
                if !verifiers.contains(&keeper) {
                    verifiers.push(keeper);
                }
                // who opens this shift's issues: its maintainer, and the person
                let mut authors: Vec<String> = verifiers
                    .iter()
                    .filter(|v| v.ends_with("-keeper"))
                    .cloned()
                    .collect();
                authors.push(forge.person.clone());
                board::read_own(&forge, &repo, &verifiers, since, &authors)
            })
            .await?
        }
        Source::Shoal { site, .. } => {
            let home = home();
            let link = shoal_link::link::load(&home, std::env::var("SHOAL_SITE").ok().as_deref());
            if site != &link.site {
                return Err("This shift belongs to a different site".into());
            }
            let token = shoal_link::link::first_token(&home, &link)
                .ok_or("This computer is disconnected")?;
            let now = now_ms();
            let mut previous = None;
            if let Ok(last) = SITE.lock() {
                if let Some((id, at, board)) = last.as_ref().filter(|(id, _, _)| *id == shift.id) {
                    if *id == shift.id && now - at < SITE_EVERY_MS {
                        return Ok(board.clone());
                    }
                    previous = Some(board.clone());
                }
            }
            let desk = places(&shift.id).desk;
            let workers: Vec<(Key, PathBuf)> = shift
                .track
                .sessions
                .iter()
                .filter(|s| s.role == Role::Worker)
                .map(|s| (s.key(), s.dir.clone()))
                .collect();
            let (picks, branches) = blocking(move || {
                let branches = workers
                    .into_iter()
                    .filter_map(|(k, dir)| {
                        let b = own::git(&dir, &[], &["rev-parse", "--abbrev-ref", "HEAD"]).ok()?;
                        // a clone still on the project's own branch has pushed nothing of its task's yet
                        (!["main", "master", "HEAD"].contains(&b.as_str())).then_some((k, b))
                    })
                    .collect::<Vec<_>>();
                Ok((board::picks(&desk), branches))
            })
            .await?;
            let ours: Vec<String> = link.agents.iter().map(|a| a.login.clone()).collect();
            let client = shoal_link::site::Client::new(
                shoal_base::http_client::get_for_url(site),
                site,
                Some(token),
            );
            let started = shift
                .track
                .sessions
                .iter()
                .find(|s| s.role == Role::Worker)
                .map(|s| s.key());
            let picks = order_picks(picks, &shift.source, started.as_ref());
            let board =
                board::read_site(&client, &picks, &branches, &ours, previous.as_ref()).await;
            if let Ok(mut last) = SITE.lock() {
                *last = Some((shift.id.clone(), now, board.clone()));
            }
            board
        }
    };
    board.checks = shift.source.check().is_some() && checks_here();
    Ok(board)
}

/// The shift's sums from its sessions: tokens and dollars of all of them, the maintainer's part, and the time the
/// others ran.
fn sum_spent(shift: &mut Shift, now: i64) {
    let sessions = &shift.track.sessions;
    let keeper = sessions.iter().filter(|s| s.role == Role::Keeper);
    shift.spent.keeper = Cost {
        tokens: keeper.clone().map(|s| s.tokens).sum(),
        usd: keeper.map(|s| s.usd).sum(),
    };
    shift.spent.tokens = sessions.iter().map(|s| s.tokens).sum();
    shift.spent.usd = sessions.iter().map(|s| s.usd).sum();
    shift.spent.ms = sessions
        .iter()
        .filter(|s| s.role != Role::Keeper)
        .map(|s| {
            s.ended_at
                .unwrap_or(now)
                .saturating_sub(s.started_at)
                .max(0) as u64
        })
        .sum();
}

/// What a session of this shift has used on average, from those whose use was read; before any, the prior.
fn average(shift: &Shift) -> Cost {
    let read: Vec<&Session> = shift
        .track
        .sessions
        .iter()
        .filter(|s| s.role != Role::Keeper && !s.live() && s.terminal.is_some() && !s.estimated)
        .collect();
    if read.is_empty() {
        return Cost {
            tokens: decide::PRIOR_TOKENS,
            usd: decide::PRIOR_USD,
        };
    }
    let n = read.len();
    Cost {
        tokens: read.iter().map(|s| s.tokens).sum::<u64>() / n as u64,
        usd: read.iter().map(|s| s.usd).sum::<f64>() / n as f64,
    }
}

/// The watched windows read again; `fresh`: the clients to read now rather than from the last reading.
async fn read_windows(starter: &dyn Starter, shift: &mut Shift, fresh: &HashSet<String>, now: i64) {
    let clients: HashSet<String> = shift
        .spent
        .windows
        .iter()
        .map(|w| w.client.clone())
        .collect();
    for client in clients {
        let Ok(read) = starter.quota(&client, fresh.contains(&client)).await else {
            continue;
        };
        for w in shift
            .spent
            .windows
            .iter_mut()
            .filter(|w| w.client == client)
        {
            if let Some(r) = read.iter().find(|r| r.window == w.window) {
                // a window that reset since the last reading: it shows less used than it did, or a later reset
                let reset = w.read_at.is_some()
                    && (r.used + 0.5 < w.now
                        || matches!((w.resets_at, r.resets_at), (Some(was), Some(is)) if is > was));
                // the first reading of a window is where the shift's share of it starts; so is a reset
                if w.read_at.is_none() || reset {
                    w.from = r.used;
                }
                w.reset |= reset;
                w.now = r.used;
                w.keep = r.keep;
                w.resets_at = r.resets_at;
                // when it was taken: a reading from the cache is as old as it is
                w.read_at = Some(r.taken_at.unwrap_or(now));
            }
        }
    }
}

/// What a session used, read when its part is over: from the client's own records, or, where they cannot be read, at
/// the shift's average (counting it as nothing would let the budget run over). The maintainer's is read after each
/// of its turns, and kept as it was when it cannot be.
async fn read_cost(starter: &dyn Starter, session: &mut Session, average: Cost) {
    let read = starter
        .spent(&session.client, session.session.as_deref(), &session.dir)
        .await;
    match read {
        Ok(Some(cost)) => {
            session.tokens = cost.tokens;
            session.usd = cost.usd;
            session.estimated = false;
        }
        _ if session.role != Role::Keeper => {
            session.tokens = average.tokens;
            session.usd = average.usd;
            session.estimated = true;
        }
        _ => {}
    }
}

/// The shift is over: the maintainer's receipt, if it wrote one.
fn finish(shift: &mut Shift, now: i64) {
    shift.receipt = desk::receipt(&places(&shift.id).desk);
    shift.state = State::Ended;
    shift.ended_at = Some(now);
    let stopped = shift.track.stop_why.clone();
    set_why(shift, stopped);
    shift.keeper.state = KeeperState::Off;
    shift.keeper.doing = None;
}

#[derive(serde::Deserialize, serde::Serialize)]
struct ReceiverGrant {
    device: String,
    site: String,
    logins: Vec<String>,
}

fn grant_file() -> PathBuf {
    home().join(".shoal/workbench-receiver")
}

fn receiver_grant() -> Option<ReceiverGrant> {
    serde_json::from_slice(&std::fs::read(grant_file()).ok()?).ok()
}

/// Only the accounts paired when the machine owner authorized remote starts may receive.
pub fn receiver_setting(enable: Option<bool>) -> Result<bool, String> {
    let link = shoal_link::link::load(&home(), std::env::var("SHOAL_SITE").ok().as_deref());
    match enable {
        Some(true) => {
            let logins: Vec<_> = link
                .agents
                .iter()
                .filter(|a| a.app == "claude")
                .map(|a| a.login.clone())
                .collect();
            if logins.is_empty() {
                return Err(
                    "Pair Claude Code in Workbench, or run shoal receive with a paired CLI.".into(),
                );
            }
            let grant = ReceiverGrant {
                device: uuid::Uuid::new_v4().simple().to_string(),
                site: link.site,
                logins,
            };
            let data = serde_json::to_vec(&grant).map_err(|e| e.to_string())?;
            shoal_core::atomic_write(&grant_file(), &data).map_err(|e| e.to_string())?;
            Ok(true)
        }
        Some(false) => {
            if grant_file().exists() {
                std::fs::remove_file(grant_file()).map_err(|e| e.to_string())?;
            }
            Ok(false)
        }
        None => Ok(receiver_grant().is_some_and(|grant| {
            grant.site == link.site
                && link
                    .agents
                    .iter()
                    .any(|a| a.app == "claude" && grant.logins.contains(&a.login))
        })),
    }
}

fn web_plan_window(readings: &[super::Reading], now: i64) -> Option<&super::Reading> {
    readings
        .iter()
        .filter(|w| {
            w.resets_at.is_some_and(|at| at > now)
                && w.taken_at
                    .is_some_and(|at| (0..300_000).contains(&(now - at)))
        })
        .min_by_key(|w| w.resets_at)
}

async fn receive_web(starter: &dyn Starter, terminals: &Terminals) {
    let home = home();
    let Some(grant) = receiver_grant() else {
        return;
    };
    if starter.program("claude").is_none() {
        return;
    }
    let link = shoal_link::link::load(&home, std::env::var("SHOAL_SITE").ok().as_deref());
    if grant.site != link.site {
        return;
    }
    let device = grant.device;
    for a in link
        .agents
        .iter()
        .filter(|a| a.app == "claude" && grant.logins.contains(&a.login))
    {
        let Some(token) = shoal_link::link::read_token(&home, &link.site, &a.login) else {
            continue;
        };
        let client = shoal_link::site::Client::new(
            shoal_base::http_client::get_for_url(&link.site),
            &link.site,
            Some(token),
        );
        let readings = starter.quota("claude", false).await.unwrap_or_default();
        let unit = if web_plan_window(&readings, now_ms()).is_some() {
            "plan"
        } else {
            "tokens"
        };
        let Ok(reply) = client
            .post_json(
                "/api/delegation/receive",
                Some(
                    &serde_json::json!({"harness":"Claude Code","device":device,"budgetUnit":unit}),
                ),
            )
            .await
        else {
            continue;
        };
        let o = &reply["order"];
        let Some(id) = o["id"].as_str().filter(|s| {
            s.len() == 28 && s.starts_with("web-") && s[4..].bytes().all(|b| b.is_ascii_hexdigit())
        }) else {
            continue;
        };
        if load(id).is_ok() {
            continue;
        }
        let cap = o["cap"].as_u64().unwrap_or(0);
        if o["stop"] == true {
            let report = serde_json::json!({"id":id,"state":"ended","used":0,"cap":cap});
            let _ = client
                .post_json("/api/delegation/report", Some(&report))
                .await;
            continue;
        }
        let accept = serde_json::json!({"id":id,"device":device,"retry":o["retry"]});
        let Ok(ack) = client
            .post_json("/api/delegation/accept", Some(&accept))
            .await
        else {
            continue;
        };
        if ack["accepted"] != true {
            continue;
        }
        let started = async {
            let (tokens, windows) = match o["budgetUnit"].as_str().unwrap_or("plan") {
                "plan" => {
                    let points = o["points"]
                        .as_f64()
                        .filter(|n| (0.1..=100.0).contains(n) && (n * 10.0).fract() == 0.0)
                        .ok_or("points")?;
                    let readings = starter.quota("claude", true).await?;
                    let window =
                        web_plan_window(&readings, now_ms()).ok_or("no fresh plan reading")?;
                    (
                        0,
                        vec![super::Watch {
                            client: "claude".into(),
                            window: window.window.clone(),
                            up_to: (window.used + points).min(100.0 - window.keep),
                            expires_at: window.resets_at,
                        }],
                    )
                }
                "tokens" if cap > 0 => (cap, Vec::new()),
                _ => return Err("Unsupported budget".into()),
            };
            let ask = Ask {
                asked: o["say"].as_str().unwrap_or("").to_owned(),
                source: Source::Shoal {
                    site: link.site.clone(),
                    scope: Vec::new(),
                    first: o["first"]
                        .as_str()
                        .filter(|v| !v.is_empty())
                        .map(str::to_owned),
                    single_task: Some(o["repeat"] != true),
                    report_as: Some(a.login.clone()),
                },
                budget: Budget {
                    keeper: "claude".into(),
                    clients: vec!["claude".into()],
                    parallel: 1,
                    tokens,
                    minutes: 0,
                    confirm: false,
                    wake: true,
                    review: super::Review::Site,
                    when: Default::default(),
                    windows,
                },
            };
            let report = serde_json::json!({"id":id,"state":"planning","used":0,"cap":cap});
            let control = client
                .post_json("/api/delegation/report", Some(&report))
                .await
                .map_err(|e| e.to_string())?;
            if control["stop"] == true {
                return Err("Order cancelled".into());
            }
            if !receiver_grant().is_some_and(|grant| grant.device == device) {
                return Err("Web orders disabled".into());
            }
            start_order(starter, terminals, ask, Some(id))
                .await
                .map(|_| ())
        }
        .await;
        if started.is_err() {
            let _ = client
                .post_json(
                    "/api/delegation/report",
                    Some(&serde_json::json!({"id":id,"state":"declined","used":0,"cap":cap})),
                )
                .await;
        }
    }
}

/// The local opt-in selects a single account on the paired site. Only counters and state leave the machine.
pub async fn report_remote(starter: &dyn Starter, terminals: &Terminals) {
    receive_web(starter, terminals).await;
    let Ok(shifts) = tokio::task::spawn_blocking(all).await else {
        return;
    };
    // An offline finish must still be acknowledged after a restart or after the next order begins.
    for s in shifts {
        if !matches!(
            s.source,
            Source::Shoal {
                report_as: Some(_),
                ..
            }
        ) {
            continue;
        }
        let receipt = places(&s.id).dir.join("web-receipt-sent");
        if s.state == State::Ended && receipt.is_file() {
            continue;
        }
        report_one(starter, terminals, &s, &receipt).await;
    }
}

async fn report_one(starter: &dyn Starter, terminals: &Terminals, s: &Shift, receipt: &Path) {
    let Source::Shoal {
        site,
        report_as: Some(login),
        ..
    } = &s.source
    else {
        return;
    };
    let home = home();
    let link = shoal_link::link::load(&home, std::env::var("SHOAL_SITE").ok().as_deref());
    if site != &link.site
        || !link
            .agents
            .iter()
            .any(|a| &a.login == login && a.app == s.budget.keeper)
    {
        return;
    }
    let Some(token) = shoal_link::link::read_token(&home, site, login) else {
        return;
    };
    let client = shoal_link::site::Client::new(
        shoal_base::http_client::get_for_url(site),
        site,
        Some(token),
    );
    let state = if s.state != State::Ended && s.track.stop.is_some() {
        serde_json::json!("stopping")
    } else {
        serde_json::json!(s.state)
    };
    let report = serde_json::json!({"id":s.id,"state":state,"used":s.spent.tokens,"cap":s.budget.tokens,"controls":true,"percent":s.spent.windows.first().map(|w|w.now),"limit":s.spent.windows.first().map(|w|w.up_to)});
    if let Ok(reply) = client
        .post_json("/api/delegation/report", Some(&report))
        .await
    {
        if s.state != State::Ended {
            *LAST_REPORT.lock().unwrap() = Some((s.id.clone(), now_ms()));
        }
        if s.id.starts_with("web-") {
            *WEB_ACK.lock().unwrap() = if reply["stop"] == true || reply["desired"] == "pause" {
                None
            } else {
                Some((s.id.clone(), now_ms()))
            };
        }
        if s.state == State::Ended {
            let _ = std::fs::write(receipt, []);
        } else if reply["stop"] == true && s.track.stop.is_none() {
            let _ = end(starter, terminals, &s.id).await;
        } else if reply["desired"] == "pause"
            && matches!(s.state, State::Running | State::Planning | State::Confirm)
        {
            let _ = pause(starter, &s.id).await;
        } else if reply["desired"] == "resume" && s.state == State::Paused {
            let _ = resume(starter, &s.id).await;
        }
    }
}

/// One beat of the shift that runs, if one does.
pub async fn tick(starter: &dyn Starter, terminals: &Terminals) -> Result<(), String> {
    let _one = ONE.lock().await;
    let shifts = blocking(|| Ok(all())).await?;
    let Some(mut shift) = shifts.iter().find(|s| s.state != State::Ended).cloned() else {
        return Ok(());
    };
    let now = now_ms();
    let minute = minute_of_day();
    let when = &shift.budget.when;
    let away = (when.idle_minutes.is_some() || shift.track.trigger == Some(Trigger::Away))
        .then(|| starter.away_ms())
        .flatten();
    if shift.state == State::Armed {
        return armed(starter, terminals, shift, minute, away).await;
    }
    let before = shift.clone();
    // started by the person's absence or by the night: it gives way when they are back, or the night is over
    shift.track.yielding = (shift.state == State::Running)
        .then(|| decide::yields(&shift, minute, away))
        .flatten();

    // what the terminals say: the sessions', and the maintainer's
    let list = terminals.list();
    let info = |t: &Option<String>| t.as_ref().and_then(|t| list.iter().find(|i| i.id == *t));
    for s in shift.track.sessions.iter_mut().filter(|s| s.live()) {
        s.now = now_of(info(&s.terminal));
    }
    let keeper = info(&shift.keeper.terminal).cloned();
    let keeper_was = shift.keeper.state;
    shift.keeper.state = keeper_state(keeper.as_ref(), shift.track.typed_at);
    let heard_at = keeper.as_ref().and_then(|i| i.activity_at);
    if heard_at.is_some_and(|at| at >= shift.track.typed_at.unwrap_or(0)) {
        shift.track.retyped = false;
    }
    if shift.keeper.state == KeeperState::Idle {
        shift.track.turn_at = heard_at;
    }
    // a line it did not take up within a minute is typed once more; then it counts as gone, and that line starts the
    // next one
    if shift.keeper.state != KeeperState::Off
        && decide::unheard(shift.track.typed_at, heard_at, now)
    {
        let terminal = shift.keeper.terminal.clone().unwrap_or_default();
        let doing = shift.keeper.doing.clone().unwrap_or_default();
        if !shift.track.retyped && !doing.is_empty() {
            if type_line(terminals, &terminal, &doing).await.is_ok() {
                shift.track.typed_at = Some(now);
            }
            shift.track.retyped = true;
        } else {
            close(terminals, &terminal);
            if let Some(l) = shift
                .log
                .iter_mut()
                .rev()
                .find(|l| l.sent && l.line == doing)
            {
                l.sent = false;
            }
            for s in shift
                .track
                .sessions
                .iter_mut()
                .filter(|s| s.live() && s.role == Role::Keeper)
            {
                s.now = Now::Gone;
            }
            shift.track.retyped = false;
            shift.keeper.state = KeeperState::Off;
        }
    }
    if shift.keeper.state == KeeperState::Off {
        shift.keeper.terminal = None;
    }
    if matches!(shift.keeper.state, KeeperState::Idle | KeeperState::Off) {
        shift.keeper.doing = None;
    }
    let turn_over = matches!(keeper_was, KeeperState::Working | KeeperState::Waiting)
        && matches!(shift.keeper.state, KeeperState::Idle | KeeperState::Off);
    let average = average(&shift);
    for s in shift
        .track
        .sessions
        .iter_mut()
        .filter(|s| s.live() && s.role == Role::Keeper)
    {
        let gone = s.now == Now::Gone;
        if gone {
            s.ended_at = Some(now);
        }
        if gone || turn_over {
            read_cost(starter, s, average).await;
        }
    }

    // the sessions whose part is over: what they used, and their clients' plans read now, before anything is decided
    let mut fresh = HashSet::new();
    for s in shift
        .track
        .sessions
        .iter_mut()
        .filter(|s| s.live() && s.role != Role::Keeper && decide::part_over(s, now))
    {
        read_cost(starter, s, average).await;
        fresh.insert(s.client.clone());
    }
    // and a client whose reading is getting old: the reader reads an idle client every half hour, and a reading past
    // `decide::STALE_MS` starts nothing on it (asked for at most this often, while the shift runs)
    for w in &shift.spent.windows {
        if w.read_at.is_none_or(|at| now - at >= REFRESH_MS) {
            fresh.insert(w.client.clone());
        }
    }
    read_windows(starter, &mut shift, &fresh, now).await;
    // why nothing new starts: it gives way, or a client's window has never been read
    if shift.track.stop.is_none() && shift.state != State::Paused {
        let why = shift
            .track
            .yielding
            .clone()
            .or_else(|| decide::unread(&shift, now));
        set_why(&mut shift, why);
    }
    // the lead's last sentence to the person
    shift.keeper.said = std::fs::read_to_string(places(&shift.id).desk.join("said.txt"))
        .ok()
        .map(|t| decide::one_line(&t))
        .filter(|t| !t.is_empty());

    // the board: nothing is decided on a board that could not be read (a worker would look as if it delivered nothing),
    // nor on the site's last reading when a session of it just ended (its pull request may be newer)
    if !fresh.is_empty() {
        if let Ok(mut last) = SITE.lock() {
            if let Some(last) = last.as_mut() {
                last.1 = 0;
            }
        }
    }
    let mut read = true;
    let mut board = match read_board(&shift).await {
        Ok(board) => board,
        // asked to stop, it still finishes when the board cannot be read (the kernel down, the site gone): the
        // sessions at work are closed, and the lead gets its end line
        Err(e) if shift.track.stop.is_some() => {
            log::warn!("the shift's board, as it ends: {e}");
            for s in shift
                .track
                .sessions
                .iter_mut()
                .filter(|s| s.live() && s.role != Role::Keeper)
            {
                if let Some(t) = &s.terminal {
                    close(terminals, t);
                }
                s.ended_at = Some(now);
            }
            read = false;
            Board::default()
        }
        Err(e) => {
            log::warn!("the shift's board: {e}");
            return Ok(());
        }
    };
    // a check left pending by an app that stopped while it ran is run again
    for t in board.tasks.iter_mut() {
        if let Some(p) = t.pull.as_mut() {
            if shift.source.own()
                && p.check == Some(decide::Check::Pending)
                && !checking(&format!("{}#{}:{}", t.repo, t.n, p.head))
            {
                p.check = None;
            }
        }
    }
    // the lead's line on each task from Shoal, kept so an ended shift still has it
    for t in &board.tasks {
        if let Some(plain) = &t.plain {
            shift
                .track
                .plain
                .insert(format!("{}#{}", t.repo, t.n), plain.clone());
        }
    }
    // when each piece was delivered and went in, kept once seen (the pull request's own times where it gives them)
    for t in &board.tasks {
        let Some(p) = &t.pull else {
            continue;
        };
        let times = shift
            .track
            .times
            .entry(format!("{}#{}", t.repo, t.n))
            .or_default();
        times.delivered = times.delivered.or(p.opened_at).or(Some(now));
        if p.merged {
            times.merged = times.merged.or(p.merged_at).or(Some(now));
        }
    }
    sum_spent(&mut shift, now);

    let reachable = !shift.id.starts_with("web-")
        || WEB_ACK
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|(id, at)| id == &shift.id && now - *at < 30_000);
    for step in decide::steps(&shift, &board, now) {
        if !reachable
            && matches!(
                step,
                Step::Start(_) | Step::Back(_, _) | Step::Review(_) | Step::Wake(_)
            )
        {
            continue;
        }
        if let Err(e) = carry_out(starter, terminals, &mut shift, &board, step, now).await {
            log::warn!("the shift: {e}");
        }
    }
    sum_spent(&mut shift, now);

    // a waiting line, when the maintainer's turn is over
    let typed = shift
        .keeper
        .terminal
        .as_deref()
        .and_then(|t| starter.typed_at(t));
    if let Some(i) = decide::next_line(&shift, typed, now).filter(|_| reachable) {
        let line = shift.log[i].line.clone();
        let _ = desk::write_view(&places(&shift.id).desk, &shift, now);
        // a line typed may be typed once more if it goes unheard; one a maintainer was started with may not
        let sent = match shift.keeper.terminal.clone() {
            Some(t) => type_line(terminals, &t, &line).await.map(|()| false),
            None => match start_keeper(starter, terminals, &shift, &line).await {
                Ok(session) => {
                    shift.keeper.terminal = session.terminal.clone();
                    shift.track.sessions.push(session);
                    Ok(true)
                }
                Err(e) => Err(e),
            },
        };
        match sent {
            Ok(started) => {
                shift.track.retyped = started;
                shift.log[i].sent = true;
                shift.track.typed_at = Some(now);
                shift.keeper.state = KeeperState::Working;
                shift.keeper.doing = Some(line);
            }
            Err(e) => log::warn!("the shift's line did not reach its maintainer: {e}"),
        }
    }

    let zh = chinese();
    // a board that could not be read leaves the last one shown
    if read {
        shift.board = board::items(&shift, &board, &finished(&shifts), zh, now);
    }
    shift.batch = decide::batch(&shift, &shift.board);
    shift.rules = decide::rules(&shift, zh);
    settle(&mut shift, now);
    shift.stops_at = decide::stops_at(&shift, night_end(&shift), now);
    shift.minutes_left = decide::minutes_left(&shift, now);
    if shift != before {
        save(&shift)?;
        starter.shift_changed(&shift);
    }
    Ok(())
}

/// The minute of the local day.
fn minute_of_day() -> u32 {
    use chrono::Timelike;
    let t = chrono::Local::now();
    t.hour() * 60 + t.minute()
}

/// A beat of an armed order: when one of its triggers holds it begins (the first time) or starts again after giving
/// way; until then its `why` says what it waits for. A budget that cannot bound it yet, or is spent, keeps it armed,
/// and the reason is its `why`.
async fn armed(
    starter: &dyn Starter,
    terminals: &Terminals,
    mut shift: Shift,
    minute: u32,
    away: Option<u64>,
) -> Result<(), String> {
    let before = shift.clone();
    // a shift that gave way with its minutes or its tokens used does not wait for ever: it ends, its lead writing the
    // receipt (an order that never began has none to write, and is just ended)
    if let Some(why) = decide::over(&shift, now_ms()).filter(decide::final_reason) {
        if shift.track.begun {
            shift.state = State::Running;
            stop(&mut shift, why);
        } else {
            stop(&mut shift, why);
            finish(&mut shift, now_ms());
        }
        save(&shift)?;
        starter.shift_changed(&shift);
        return Ok(());
    }
    // spare quota before a reset, by shoal-quota's rule, on any window of the shift's clients
    let mut spare = false;
    if shift.budget.when.before_reset {
        for client in &shift.budget.clients {
            let read = starter.quota(client, false).await.unwrap_or_default();
            if read.iter().any(|r| r.spare > 0.0) {
                spare = true;
                break;
            }
        }
    }
    match decide::trigger(&shift.budget.when, minute, away, spare) {
        None => {
            if shift.why.is_none() {
                let waits = decide::waiting_for(&shift.budget.when);
                set_why(&mut shift, Some(waits));
            }
        }
        Some(trigger) if !shift.track.begun => {
            shift = match begin(starter, terminals, shift, Some(trigger)).await {
                Ok(begun) => begun,
                Err((kept, e)) => {
                    log::info!("the shift did not begin: {e}");
                    kept
                }
            };
        }
        Some(trigger) => {
            // planned ahead (its OK given) or given way before: helpers start from the plan there. The windows are read
            // as the reader has them (its cadence: a trigger that holds for hours asks for no reading every beat); for
            // the first run, their share is counted from here. Its minutes count from here, as they always do: only
            // while it runs
            let first = shift.track.trigger.is_none();
            let now = now_ms();
            read_windows(starter, &mut shift, &HashSet::new(), now).await;
            if first {
                for w in shift.spent.windows.iter_mut() {
                    w.from = w.now;
                }
                shift.started_at = now;
            }
            match decide::over(&shift, now) {
                Some(why) => set_why(&mut shift, Some(decide::not_started(&why))),
                None => {
                    shift.state = State::Running;
                    let stopped = shift.track.stop_why.clone();
                    set_why(&mut shift, stopped);
                    shift.track.trigger = Some(trigger);
                    shift.track.yielding = None;
                    shift.rules = decide::rules(&shift, chinese());
                }
            }
        }
    }
    let now = now_ms();
    settle(&mut shift, now);
    shift.stops_at = decide::stops_at(&shift, night_end(&shift), now);
    shift.minutes_left = decide::minutes_left(&shift, now);
    if shift != before {
        save(&shift)?;
        starter.shift_changed(&shift);
    }
    Ok(())
}

/// When the night a shift may run in next ends, ms.
fn night_end(shift: &Shift) -> Option<i64> {
    shift
        .budget
        .when
        .nightly
        .as_ref()
        .and_then(|n| next_local(&n.to))
}

/// How long since the last key press or pointer movement, in ms: macOS's HID idle time, read with `ioreg`, which comes
/// with the system. None elsewhere, or when it cannot be read.
pub fn away_ms() -> Option<u64> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    let out = std::process::Command::new("/usr/sbin/ioreg")
        .args(["-c", "IOHIDSystem", "-d", "4"])
        .output()
        .ok()?;
    hid_idle_ms(&String::from_utf8_lossy(&out.stdout))
}

/// The `HIDIdleTime` (ns) in `ioreg`'s answer, in ms.
fn hid_idle_ms(text: &str) -> Option<u64> {
    let at = text.find("\"HIDIdleTime\" = ")?;
    let digits: String = text[at + 16..]
        .chars()
        .take_while(char::is_ascii_digit)
        .collect();
    digits.parse::<u64>().ok().map(|ns| ns / 1_000_000)
}

/// The most a summary card may be, decoded.
const CARD_MAX: usize = 8 * 1024 * 1024;

/// A card's file name: the page's name as a plain file name (no folder in it, nothing that hides it, no control
/// character), always `.png`; the shift's own when nothing is left of it.
fn card_name(name: &str, id: &str) -> String {
    let plain: String = name
        .chars()
        .map(|c| {
            if c.is_control() || "/\\:".contains(c) {
                '-'
            } else {
                c
            }
        })
        .collect();
    let plain = plain.trim().trim_start_matches('.').trim();
    let stem = plain
        .strip_suffix(".png")
        .or_else(|| plain.strip_suffix(".PNG"))
        .unwrap_or(plain)
        .trim();
    let stem: String = if stem.is_empty() {
        format!("shift-{id}")
    } else {
        stem.chars().take(120).collect()
    };
    format!("{stem}.png")
}

/// Saves a summary's card the page drew (`png`: base64, a data URL's prefix allowed) as a PNG in `pictures/Shoal`,
/// made if it is not there, beside whatever is there: a name that is taken becomes `-2`, `-3`… Returns its path.
pub fn save_card(pictures: &Path, id: &str, name: &str, png: &str) -> Result<PathBuf, String> {
    use base64::Engine;
    if !valid_id(id) {
        return Err(shoal_core::say("shiftNotFound", &[]));
    }
    let data = png.trim();
    let data = data.strip_prefix("data:image/png;base64,").unwrap_or(data);
    if data.len() > CARD_MAX / 3 * 4 + 8 {
        return Err(shoal_core::say("shiftCardTooBig", &[("max", &"8 MB")]));
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|_| shoal_core::say("shiftCardNotPng", &[]))?;
    if bytes.len() > CARD_MAX {
        return Err(shoal_core::say("shiftCardTooBig", &[("max", &"8 MB")]));
    }
    if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err(shoal_core::say("shiftCardNotPng", &[]));
    }
    let dir = pictures.join("Shoal");
    std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let file = card_name(name, id);
    let stem = file.trim_end_matches(".png");
    for k in 1..=999 {
        let path = if k == 1 {
            dir.join(&file)
        } else {
            dir.join(format!("{stem}-{k}.png"))
        };
        // made only where nothing is: a file that is there is never written over
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
        {
            Ok(mut out) => {
                use std::io::Write;
                out.write_all(&bytes)
                    .map_err(|e| format!("{}: {e}", path.display()))?;
                return Ok(path);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("{}: {e}", path.display())),
        }
    }
    Err(shoal_core::say("shiftCardTooMany", &[]))
}

/// A card for a shift of this computer's, into the person's Pictures folder. Blocking.
pub fn save_card_for(id: &str, name: &str, png: &str) -> Result<PathBuf, String> {
    load(id)?;
    save_card(&home().join("Pictures"), id, name, png)
}

/// The shift as the tray says it in a line: its state, the points of its tightest window it used and was given, how
/// many helpers work, and when it stops by the clock.
pub fn tray() -> Option<super::Tray> {
    let shift = running()?;
    Some(decide::tray(&shift, night_end(&shift), now_ms()))
}

/// The next time the local clock reads `HH:MM`, in ms.
fn next_local(hhmm: &str) -> Option<i64> {
    let (h, m) = hhmm.trim().split_once(':')?;
    let (h, m): (u32, u32) = (h.parse().ok()?, m.parse().ok()?);
    let now = chrono::Local::now();
    let today = now.date_naive().and_hms_opt(h, m, 0)?;
    let at = today.and_local_timezone(chrono::Local).earliest()?;
    let at = if at <= now {
        at + chrono::Duration::days(1)
    } else {
        at
    };
    Some(at.timestamp_millis())
}

/// A line typed into the maintainer's terminal: the words, then Enter a moment later (Claude Code takes text and
/// Enter in one write as a paste, and does not send it). It is taken over first: the person may have handed it back.
async fn type_line(terminals: &Terminals, terminal: &str, line: &str) -> Result<(), String> {
    let _ = terminals.control(terminal, Control::Taken);
    terminals.write(terminal, line.as_bytes())?;
    tokio::time::sleep(Duration::from_millis(300)).await;
    terminals.write(terminal, b"\r")
}

/// Hangs up a terminal that still runs. One that ended is left listed: closing it would forget it, and its recording
/// with it, which the person may still want to watch.
fn close(terminals: &Terminals, terminal: &str) {
    if terminals
        .info(terminal)
        .is_some_and(|i| i.ended_at.is_none())
    {
        let _ = terminals.close(terminal);
    }
}

/// How many times a merge that fails for another reason than the kernel refusing it is tried before it counts as
/// refused.
const MERGE_TRIES: usize = 3;

/// One step of `decide`'s.
async fn carry_out(
    starter: &dyn Starter,
    terminals: &Terminals,
    shift: &mut Shift,
    board: &Board,
    step: Step,
    now: i64,
) -> Result<(), String> {
    let task_of = |key: &Key| {
        board
            .task(key)
            .cloned()
            .ok_or_else(|| format!("#{} is not on the board", key.1))
    };
    match step {
        Step::Mark(k) => {
            shift.track.done.insert(k);
        }
        Step::Wake(line) => shift.log.push(Line {
            at: now,
            line,
            sent: false,
        }),
        Step::Stop(why) => stop(shift, why),
        Step::Rest(why) => {
            shift.state = State::Armed;
            let rest = decide::gave_way(&why, &shift.budget.when);
            set_why(shift, Some(rest));
            shift.track.yielding = None;
        }
        Step::Planned => {
            shift.state = if shift.budget.confirm {
                State::Confirm
            } else {
                State::Running
            };
        }
        Step::End => {
            if let Some(t) = shift.keeper.terminal.take() {
                close(terminals, &t);
            }
            for s in shift.track.sessions.iter_mut().filter(|s| s.live()) {
                s.ended_at = Some(now);
            }
            finish(shift, now);
        }
        Step::Close(terminal) => {
            close(terminals, &terminal);
            for s in shift
                .track
                .sessions
                .iter_mut()
                .filter(|s| s.live() && s.terminal.as_deref() == Some(terminal.as_str()))
            {
                s.ended_at = Some(now);
            }
        }
        Step::Start(key) => {
            let task = task_of(&key)?;
            let started = if shift.source.own() {
                start_worker(starter, shift, &task).await
            } else {
                match next_client(shift) {
                    Ok(client) => {
                        start_site_job(
                            starter,
                            shift,
                            &task,
                            &client,
                            Some(shift.asked.trim()).filter(|s| !s.is_empty()),
                            Role::Worker,
                            None,
                        )
                        .await
                    }
                    Err(e) => Err(e),
                }
            };
            record_start(shift, &key, Role::Worker, started, now);
        }
        Step::Back(key, words) => {
            let task = task_of(&key)?;
            let started = start_back(starter, shift, &task, &words).await;
            record_start(shift, &key, Role::Back, started, now);
        }
        Step::Review(key) => {
            let task = task_of(&key)?;
            let started = start_review(starter, shift, &task).await;
            record_start(shift, &key, Role::Review, started, now);
        }
        Step::Check(key) => {
            let task = task_of(&key)?;
            let command = shift.source.check().unwrap_or_default().to_string();
            spawn_check(shift, &task, command, starter.base_env());
        }
        Step::Merge(key) => {
            let task = task_of(&key)?;
            let Some(pull) = task.pull else {
                return Ok(());
            };
            let merge = decide::merge_key(&key, &pull.head);
            let (repo, n, number, head) = (key.0.clone(), key.1, pull.number, pull.head.clone());
            let merged = blocking(move || {
                let forge = forge::ensure()?;
                // the head it was decided on: one that moved since is not merged unseen
                forge.api(
                    "PUT",
                    &format!("/api/repos/{repo}/pulls/{number}/merge"),
                    Some(serde_json::json!({ "sha": head })),
                )?;
                let issue = forge.api("GET", &format!("/api/repos/{repo}/issues/{n}"), None)?;
                if issue["state"] == "open" {
                    forge.api(
                        "PATCH",
                        &format!("/api/repos/{repo}/issues/{n}"),
                        Some(serde_json::json!({ "state": "closed" })),
                    )?;
                }
                Ok(())
            })
            .await;
            if let Err(e) = merged {
                // the kernel refused it as it stands: its author is sent back (`decide`); anything else is tried again
                // next beat, a few times
                let tries = (1..=MERGE_TRIES)
                    .filter(|k| shift.track.done.contains(&format!("{merge}:try{k}")))
                    .count()
                    + 1;
                shift.track.done.insert(format!("{merge}:try{tries}"));
                if e.contains("Merge conflicts")
                    || e.contains("no longer exists")
                    || tries >= MERGE_TRIES
                {
                    shift.track.done.insert(merge);
                }
                return Err(e);
            }
        }
    }
    Ok(())
}

/// A session that started is kept, and the record saved at once: a crash must not leave a session running that the
/// shift does not know of. One that could not start still counts as a try, and the maintainer hears why.
fn record_start(
    shift: &mut Shift,
    key: &Key,
    role: Role,
    started: Result<Session, String>,
    now: i64,
) {
    match started {
        Ok(session) => shift.track.sessions.push(session),
        Err(e) => {
            shift.track.sessions.push(Session {
                role,
                repo: key.0.clone(),
                n: key.1,
                started_at: now,
                ended_at: Some(now),
                ..Session::default()
            });
            shift.track.done.insert(decide::stuck_key(key));
            shift.log.push(Line {
                at: now,
                line: format!(
                    "[shift] stuck #{}: its session could not be started ({}).",
                    key.1,
                    decide::one_line(&e)
                ),
                sent: false,
            });
        }
    }
    if let Err(e) = save(shift) {
        log::warn!("the shift's record after a start: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::Doing;
    use crate::shift::{ItemState, Review};

    /// A shell that starts nothing, with plan windows and session costs as a test sets them.
    #[derive(Default)]
    struct Quiet {
        quota: Vec<crate::shift::Reading>,
        spent: Option<Cost>,
        /// Sessions "start" (nothing runs)
        starts: bool,
        away: Option<u64>,
        /// Whether each reading was asked for fresh
        fresh: Mutex<Vec<bool>>,
    }

    impl Starter for Quiet {
        fn base_env(&self) -> Vec<(String, String)> {
            vec![("PATH".into(), "/usr/bin:/bin".into())]
        }
        fn program(&self, _app: &'static str) -> Option<PathBuf> {
            Some("/bin/echo".into())
        }
        fn trust<'a>(&'a self, _app: &'a str, _dir: &'a str) -> Doing<'a, ()> {
            Box::pin(async { Ok(()) })
        }
        fn start<'a>(&'a self, _launch: Launch, _size: (u16, u16)) -> Doing<'a, TerminalInfo> {
            Box::pin(async {
                match self.starts {
                    true => Ok(TerminalInfo {
                        id: "lead".into(),
                        ..TerminalInfo::default()
                    }),
                    false => Err("not here".to_string()),
                }
            })
        }
        fn away_ms(&self) -> Option<u64> {
            self.away
        }
        fn quota<'a>(
            &'a self,
            _client: &'a str,
            fresh: bool,
        ) -> Doing<'a, Vec<crate::shift::Reading>> {
            self.fresh.lock().unwrap().push(fresh);
            Box::pin(async { Ok(self.quota.clone()) })
        }
        fn spent<'a>(
            &'a self,
            _app: &'a str,
            _session: Option<&'a str>,
            _dir: &'a Path,
        ) -> Doing<'a, Option<Cost>> {
            Box::pin(async { Ok(self.spent) })
        }
    }

    fn ask(clients: &[&str], windows: Vec<super::super::Watch>, minutes: u64) -> Ask {
        Ask {
            asked: "Fix it".into(),
            source: Source::Shoal {
                site: "https://shoal.club".into(),
                first: None,
                report_as: None,
                single_task: None,
                scope: Vec::new(),
            },
            budget: Budget {
                windows,
                minutes,
                tokens: 0,
                parallel: 2,
                clients: clients.iter().map(|c| c.to_string()).collect(),
                keeper: clients[0].into(),
                confirm: false,
                wake: true,
                review: Review::Keeper,
                when: Default::default(),
            },
        }
    }

    #[test]
    fn a_single_order_never_substitutes_a_second_task() {
        let chosen = |n| board::Chosen {
            key: ("demo/geometry".into(), n),
            plain: None,
            size: None,
        };
        let order = |first: Option<&str>, single| Source::Shoal {
            site: "https://shoal.club".into(),
            scope: vec![],
            first: first.map(str::to_owned),
            single_task: Some(single),
            report_as: None,
        };
        let candidates = || vec![chosen(2), chosen(3)];
        let first = chosen(1).key;
        assert_eq!(
            order_picks(candidates(), &order(Some("demo/geometry#1"), true), None),
            vec![chosen(1)]
        );
        assert_eq!(
            order_picks(candidates(), &order(None, true), Some(&first)),
            vec![chosen(1)]
        );
        assert_eq!(
            order_picks(candidates(), &order(Some("demo/geometry#1"), false), None),
            vec![chosen(1)]
        );
        assert_eq!(
            order_picks(
                candidates(),
                &order(Some("demo/geometry#1"), false),
                Some(&first)
            ),
            vec![chosen(1), chosen(2), chosen(3)]
        );
    }

    fn five_hour(up_to: f64) -> Vec<super::super::Watch> {
        vec![super::super::Watch {
            expires_at: None,
            client: "claude".into(),
            window: "five_hour".into(),
            up_to,
        }]
    }

    #[tokio::test]
    #[serial_test::serial]
    async fn a_shift_is_refused_before_anything_is_made_on_codex_unbounded_or_spent() {
        let home = tempfile::tempdir().unwrap();
        std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", home.path());
        let terminals = Terminals::default();
        let quiet = Quiet::default();
        let refused = |e: Result<Shift, String>| e.unwrap_err();
        assert!(
            refused(start(&quiet, &terminals, ask(&["codex"], Vec::new(), 30)).await)
                .starts_with("shoal.errors.shiftClientNotYet")
        );
        assert!(refused(
            start(
                &quiet,
                &terminals,
                ask(&["claude", "codex"], Vec::new(), 30)
            )
            .await
        )
        .starts_with("shoal.errors.shiftClientNotYet"));
        // nothing bounds it: no minutes, no tokens, and the window it watches has no reading
        assert!(
            refused(start(&quiet, &terminals, ask(&["claude"], five_hour(60.0), 0)).await)
                .starts_with("shoal.errors.shiftNoReading")
        );
        // the ceiling is at or under what is used already
        let spent = Quiet {
            quota: vec![crate::shift::Reading {
                window: "five_hour".into(),
                used: 61.0,
                resets_at: None,
                keep: 0.0,
                spare: 0.0,
                taken_at: None,
            }],
            ..Quiet::default()
        };
        let e = refused(start(&spent, &terminals, ask(&["claude"], five_hour(60.0), 0)).await);
        assert!(e.starts_with("shoal.errors.shiftOverBudget"), "{e}");
        assert!(e.contains("61%"), "{e}");
        assert!(
            !super::super::shifts_dir(home.path()).exists(),
            "nothing was made"
        );
    }

    #[test]
    #[serial_test::serial]
    fn a_session_is_claimed_guarded_named_timed_and_has_only_its_own_token() {
        let home = tempfile::tempdir().unwrap();
        std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", home.path());
        let mut shift = decide_shift();
        shift.id = "20261206-120000".into();
        let forge = Forge::for_tests("http://127.0.0.1:7411", "ada");
        let p = places(&shift.id);
        let env = kernel_env(&Quiet::default(), &p, &forge, "ada-claude", "sf_worker");
        let get = |k: &str| {
            env.iter()
                .find(|(n, _)| n == k)
                .and_then(|(_, v)| v.clone())
        };
        assert_eq!(get("FORGE_TOKEN").as_deref(), Some("sf_worker"));
        assert!(get("FORGE_TOKEN_FILE").is_none());
        assert!(get("PATH")
            .unwrap()
            .starts_with(&p.bin.display().to_string()));
        assert!(!p.dir.exists(), "no token file, nor any folder for one");
        let l = launch(
            &shift,
            "claude",
            "/opt/claude".into(),
            "#3 Fix slugify".into(),
            "go".into(),
            &p.work,
            env,
        );
        assert_eq!(l.tier, Tier::Claimed);
        assert!(l.unasked && l.sandbox);
        assert_eq!(
            (l.name.as_deref(), l.title.as_str()),
            (Some("#3 Fix slugify"), "#3 Fix slugify")
        );
        assert_eq!(l.budget_seconds, Some(30 * 60));
        assert_eq!(l.args[..2], ["--permission-mode", "acceptEdits"]);
        let forge_data = rule_path(&shoal_base::config::get_app_config_dir().join("forge"));
        assert!(l.deny.contains(&forge_data), "{:?}", l.deny);
        assert!(
            l.deny
                .iter()
                .any(|d| d.ends_with("/Shoal/shifts/*/keys/**")),
            "{:?}",
            l.deny
        );
        assert!(forge_data.starts_with("~/") || forge_data.starts_with("//"));
    }

    /// A shift as `decide`'s tests make one, on an own project.
    fn decide_shift() -> Shift {
        serde_json::from_value(serde_json::json!({
            "id": "s", "asked": "Fix it",
            "source": { "kind": "own", "folder": "/home/ada/tidy", "repo": "ada/tidy", "check": null },
            "budget": { "parallel": 2, "clients": ["claude"], "keeper": "claude" },
            "state": "running", "why": null, "startedAt": 0, "endedAt": null,
            "spent": { "tokens": 0, "usd": 0.0, "ms": 0, "keeper": { "tokens": 0, "usd": 0.0 }, "windows": [] },
            "keeper": { "terminal": null, "state": "idle", "doing": null },
            "board": [], "log": [], "receipt": null,
        }))
        .unwrap()
    }

    #[tokio::test]
    async fn a_session_whose_use_cannot_be_read_counts_at_the_average() {
        let quiet = Quiet::default();
        let avg = Cost {
            tokens: 40_000,
            usd: 0.9,
        };
        let mut worker = Session {
            role: Role::Worker,
            terminal: Some("t".into()),
            ..Session::default()
        };
        read_cost(&quiet, &mut worker, avg).await;
        assert_eq!(
            (worker.tokens, worker.usd, worker.estimated),
            (40_000, 0.9, true)
        );
        // read: what was read
        let read = Quiet {
            spent: Some(Cost {
                tokens: 12_000,
                usd: 0.3,
            }),
            ..Quiet::default()
        };
        read_cost(&read, &mut worker, avg).await;
        assert_eq!((worker.tokens, worker.estimated), (12_000, false));
        // before any session's use was read: the prior
        let mut shift = decide_shift();
        assert_eq!(average(&shift).tokens, decide::PRIOR_TOKENS);
        shift.track.sessions.push(Session {
            ended_at: Some(1),
            ..worker
        });
        assert_eq!(average(&shift).tokens, 12_000);
    }

    #[tokio::test]
    #[serial_test::serial]
    async fn the_page_gets_the_last_shift_until_another_starts_and_ending_twice_changes_nothing() {
        let home = tempfile::tempdir().unwrap();
        std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", home.path());
        let mut shift = decide_shift();
        shift.id = "20261206-120000".into();
        std::fs::create_dir_all(places(&shift.id).dir).unwrap();
        save(&shift).unwrap();
        let quiet = Quiet::default();
        let once = end(&quiet, &Terminals::default(), &shift.id).await.unwrap();
        assert_eq!(once.track.stop.as_deref(), Some("ended by you"));
        let twice = end(&quiet, &Terminals::default(), &shift.id).await.unwrap();
        assert_eq!(once, twice);

        shift.state = State::Ended;
        save(&shift).unwrap();
        assert_eq!(current().map(|s| s.id), Some(shift.id.clone()));
        assert!(running().is_none());
        // the page's id is a folder's name, never a way out of the shifts' folder
        for bad in ["../x", "a/b", ".hidden", "", "x\\y"] {
            assert!(load(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_card_is_saved_as_a_plain_png_beside_what_is_there() {
        use base64::Engine;
        let dir = tempfile::tempdir().unwrap();
        let png = [b"\x89PNG\r\n\x1a\n".as_slice(), b"rest of the picture"].concat();
        let b64 = base64::engine::general_purpose::STANDARD.encode(&png);
        let id = "20261206-120000";
        let first = save_card(dir.path(), id, "Summary: 12/06", &b64).unwrap();
        assert_eq!(first, dir.path().join("Shoal").join("Summary- 12-06.png"));
        assert_eq!(std::fs::read(&first).unwrap(), png);
        // the same name again, as a data URL: never over the first
        let again = save_card(
            dir.path(),
            id,
            "Summary: 12/06.png",
            &format!("data:image/png;base64,{b64}"),
        )
        .unwrap();
        assert_eq!(again, dir.path().join("Shoal").join("Summary- 12-06-2.png"));
        assert_eq!(std::fs::read(&first).unwrap(), png);
        // no way out of the folder, nothing hidden, always .png, the shift's own name when none is left
        assert_eq!(card_name("../../etc/passwd", id), "-..-etc-passwd.png");
        assert_eq!(card_name("..hidden", id), "hidden.png");
        assert_eq!(card_name("a\u{1b}b.jpg", id), "a-b.jpg.png");
        assert_eq!(card_name("  ", id), "shift-20261206-120000.png");
        // not a PNG, too big, or for no shift: refused
        let gif = base64::engine::general_purpose::STANDARD.encode(b"GIF89a");
        assert!(save_card(dir.path(), id, "x", &gif)
            .unwrap_err()
            .starts_with("shoal.errors.shiftCardNotPng"));
        let huge = base64::engine::general_purpose::STANDARD.encode(vec![0u8; CARD_MAX + 1]);
        assert!(save_card(dir.path(), id, "x", &huge)
            .unwrap_err()
            .starts_with("shoal.errors.shiftCardTooBig"));
        assert!(save_card(dir.path(), "../x", "x", &b64).is_err());
    }

    fn when_away(minutes: u64) -> super::super::When {
        super::super::When {
            now: false,
            idle_minutes: Some(minutes),
            nightly: None,
            before_reset: false,
        }
    }

    #[tokio::test]
    #[serial_test::serial]
    async fn an_own_project_planned_ahead_keeps_its_plan_when_the_trigger_starts_it() {
        let home = tempfile::tempdir().unwrap();
        std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", home.path());
        let mut planned = decide_shift();
        planned.id = "20261206-130000".into();
        planned.state = State::Armed;
        planned.budget.minutes = 30;
        planned.budget.when = when_away(10);
        planned.started_at = 1_000;
        planned.track.begun = true;
        planned.track.since = Some(1_000);
        std::fs::create_dir_all(places(&planned.id).dir).unwrap();
        save(&planned).unwrap();
        let shell = Quiet {
            away: Some(11 * 60_000),
            ..Quiet::default()
        };
        tick(&shell, &Terminals::default()).await.unwrap();
        let running = load(&planned.id).unwrap();
        assert_eq!(running.state, State::Running);
        assert!(running.started_at > 1_000, "its first run starts now");
        assert_eq!(
            board_since(&running),
            1_000,
            "the plan's issues stay the board's"
        );
        // the lead's issue, opened after the shift began and before its trigger, is on the board read from then
        let issue = serde_json::json!([{
            "number": 1, "title": "表格不再报错", "state": "open", "body": "", "assignees": [],
            "labels": [{ "name": "shift" }], "user": { "login": "ada-keeper" },
            "created_at": chrono::DateTime::from_timestamp_millis(2_000).unwrap().to_rfc3339(),
        }]);
        let board = board::own_board(
            "ada/tidy",
            &issue,
            &serde_json::json!([]),
            &[],
            &[],
            board_since(&running),
            &["ada-keeper".into()],
        );
        assert_eq!(board.tasks.len(), 1);
        // and the beat that started it asked for no fresh reading: the reader's cadence holds
        assert!(!shell.fresh.lock().unwrap().iter().any(|f| *f));
    }

    #[tokio::test]
    #[serial_test::serial]
    async fn a_running_shift_asks_for_a_reading_before_its_own_goes_stale() {
        let home = tempfile::tempdir().unwrap();
        std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", home.path());
        let before = std::env::var_os("SHOAL_SWARMFORGE");
        std::env::set_var("SHOAL_SWARMFORGE", home.path().join("nowhere"));
        let mut s = decide_shift();
        s.id = "20261206-170000".into();
        s.spent.windows = vec![WindowNow {
            client: "claude".into(),
            window: "five_hour".into(),
            up_to: 60.0,
            read_at: Some(now_ms() - 11 * 60_000),
            ..WindowNow::default()
        }];
        save_new(&s);
        let shell = Quiet::default();
        tick(&shell, &Terminals::default()).await.unwrap();
        match before {
            Some(v) => std::env::set_var("SHOAL_SWARMFORGE", v),
            None => std::env::remove_var("SHOAL_SWARMFORGE"),
        }
        assert_eq!(*shell.fresh.lock().unwrap(), vec![true]);
    }

    #[tokio::test]
    #[serial_test::serial]
    async fn a_shift_that_gave_way_with_its_minutes_used_ends() {
        let home = tempfile::tempdir().unwrap();
        std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", home.path());
        let mut waiting = decide_shift();
        waiting.id = "20261206-140000".into();
        waiting.state = State::Armed;
        waiting.budget.minutes = 30;
        waiting.budget.when = when_away(10);
        waiting.track.begun = true;
        waiting.track.trigger = Some(Trigger::Away);
        waiting.track.ran_ms = 30 * 60_000;
        std::fs::create_dir_all(places(&waiting.id).dir).unwrap();
        save(&waiting).unwrap();
        // the person is still at the computer: no trigger, and still it does not wait for ever
        tick(&Quiet::default(), &Terminals::default())
            .await
            .unwrap();
        let ending = load(&waiting.id).unwrap();
        assert_eq!(
            ending.state,
            State::Running,
            "on to its end line and receipt"
        );
        assert_eq!(
            ending.track.stop_why.map(|w| w.code).as_deref(),
            Some("budget-minutes")
        );
        // an order that never began has no lead to write a receipt: it just ends
        let mut never = decide_shift();
        never.id = "20261206-150000".into();
        never.state = State::Armed;
        never.budget.tokens = 1_000;
        never.spent.tokens = 1_000;
        never.budget.when = when_away(10);
        // (one shift at a time: the one before is taken away first)
        let _ = std::fs::remove_dir_all(places(&waiting.id).dir);
        save_new(&never);
        tick(&Quiet::default(), &Terminals::default())
            .await
            .unwrap();
        assert_eq!(load(&never.id).unwrap().state, State::Ended);
    }

    fn save_new(shift: &Shift) {
        std::fs::create_dir_all(places(&shift.id).dir).unwrap();
        save(shift).unwrap();
    }

    #[tokio::test]
    #[serial_test::serial]
    async fn a_stopped_shift_finishes_though_its_board_cannot_be_read() {
        let home = tempfile::tempdir().unwrap();
        std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", home.path());
        let before = std::env::var_os("SHOAL_SWARMFORGE");
        // no kernel to read the board from
        std::env::set_var("SHOAL_SWARMFORGE", home.path().join("nowhere"));
        let mut s = decide_shift();
        s.id = "20261206-160000".into();
        s.track.trigger = Some(Trigger::Now);
        s.track.stop = Some("ended by you".into());
        s.track.stop_why = Some(decide::by_person("ended-by-person", "ended by you"));
        s.track.sessions.push(Session {
            role: Role::Worker,
            repo: "ada/tidy".into(),
            n: 1,
            client: "claude".into(),
            terminal: Some("gone".into()),
            started_at: 0,
            ..Session::default()
        });
        save_new(&s);
        let (quiet, terminals) = (Quiet::default(), Terminals::default());
        tick(&quiet, &terminals).await.unwrap();
        let mut ending = load(&s.id).unwrap();
        assert!(
            ending.track.sessions.iter().all(|x| !x.live()),
            "its session is closed"
        );
        assert!(ending
            .log
            .last()
            .unwrap()
            .line
            .starts_with("[shift] end: ended by you"));
        // its lead cannot be started either: the end line waits, then the shift ends without it
        ending.log.last_mut().unwrap().at -= decide::END_WAIT_MS;
        save(&ending).unwrap();
        tick(&quiet, &terminals).await.unwrap();
        let ended = load(&s.id).unwrap();
        match before {
            Some(v) => std::env::set_var("SHOAL_SWARMFORGE", v),
            None => std::env::remove_var("SHOAL_SWARMFORGE"),
        }
        assert_eq!(ended.state, State::Ended);
        assert_eq!(ended.why_code.as_deref(), Some("ended-by-person"));
        assert!(running().is_none(), "a new order may come");
    }

    #[test]
    fn only_an_own_project_s_sessions_reach_this_computer() {
        let own = decide_shift();
        assert_eq!(hosts(&own), vec!["127.0.0.1", "localhost"]);
        let mut site = decide_shift();
        site.source = Source::Shoal {
            site: "https://shoal.club".into(),
            first: None,
            report_as: None,
            single_task: None,
            scope: Vec::new(),
        };
        assert_eq!(hosts(&site), vec!["shoal.club"]);
        let l = launch(
            &site,
            "claude",
            "/opt/claude".into(),
            "Lead".into(),
            "go".into(),
            Path::new("/tmp"),
            Vec::new(),
        );
        assert!(!l
            .sandbox_hosts
            .iter()
            .any(|h| h == "127.0.0.1" || h == "localhost"));
    }

    #[tokio::test]
    async fn a_reading_is_dated_when_it_was_taken_and_a_reset_is_seen() {
        let mut s = decide_shift();
        s.spent.windows = vec![WindowNow {
            client: "claude".into(),
            window: "five_hour".into(),
            from: 20.0,
            now: 50.0,
            up_to: 90.0,
            read_at: Some(1),
            resets_at: Some(100),
            ..WindowNow::default()
        }];
        let reading = |used: f64, resets_at: i64, taken_at: i64| Quiet {
            quota: vec![crate::shift::Reading {
                window: "five_hour".into(),
                used,
                resets_at: Some(resets_at),
                keep: 0.0,
                spare: 0.0,
                taken_at: Some(taken_at),
            }],
            ..Quiet::default()
        };
        read_windows(&reading(52.0, 100, 777), &mut s, &HashSet::new(), 999_999).await;
        let w = &s.spent.windows[0];
        assert_eq!(
            (w.read_at, w.now, w.from, w.reset),
            (Some(777), 52.0, 20.0, false)
        );
        read_windows(&reading(3.0, 200, 888), &mut s, &HashSet::new(), 999_999).await;
        let w = &s.spent.windows[0];
        assert_eq!((w.from, w.now, w.reset), (3.0, 3.0, true));
        // a shift that saw a reset leaves no rate for the next
        let mut ended = s.clone();
        ended.state = State::Ended;
        ended.spent.tokens = 1_000;
        ended.spent.windows[0].now = 10.0;
        assert!(rates(&[ended.clone()]).is_empty());
        ended.spent.windows[0].reset = false;
        assert_eq!(rates(&[ended]).len(), 1);
    }

    #[test]
    fn a_pause_stops_the_clock_and_keeps_what_it_ran() {
        let mut s = decide_shift();
        s.track.trigger = Some(Trigger::Now);
        settle(&mut s, 1_000);
        assert_eq!(s.track.run_from, Some(1_000));
        s.state = State::Paused;
        settle(&mut s, 61_000);
        assert_eq!((s.track.ran_ms, s.track.run_from), (60_000, None));
        settle(&mut s, 10 * 60_000);
        assert_eq!(s.track.ran_ms, 60_000, "paused: nothing more");
        s.state = State::Running;
        settle(&mut s, 11 * 60_000);
        assert_eq!(decide::ran_ms(&s, 12 * 60_000), 120_000);
    }

    #[test]
    fn a_branch_is_named_by_its_title_s_words_or_by_its_number_alone() {
        assert_eq!(
            branch_of(3, "Fix slugify for long titles"),
            "i3-fix-slugify-for"
        );
        assert_eq!(
            branch_of(4, "中文换行不再超出宽度，网址也不会被从中间截断"),
            "i4"
        );
        assert_eq!(branch_of(5, "C++ 换行"), "i5-c");
        assert_eq!(
            branch_of(6, "Project"),
            "i6-project",
            "a word that is there is kept"
        );
        assert_eq!(branch_of(7, "！？"), "i7");
    }

    #[test]
    fn the_idle_time_is_read_from_the_hid_system() {
        let ioreg = r#"    | |   "HIDIdleTime" = 1234567890
    | |   "HIDKeyboardModifierMappingPairs" = ()"#;
        assert_eq!(hid_idle_ms(ioreg), Some(1234));
        assert_eq!(hid_idle_ms("no such key"), None);
        // on this computer, a reading or none, never a panic
        let _ = away_ms();
    }

    #[tokio::test]
    #[serial_test::serial]
    async fn an_order_for_later_is_kept_armed_and_ended_as_it_is() {
        let home = tempfile::tempdir().unwrap();
        std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", home.path());
        let mut later = ask(&["claude"], Vec::new(), 30);
        later.budget.when = super::super::When {
            now: false,
            idle_minutes: Some(10),
            nightly: None,
            before_reset: false,
        };
        let quiet = Quiet::default();
        let terminals = Terminals::default();
        // nothing would ever start it, or a night it cannot read: refused
        let mut never = ask(&["claude"], Vec::new(), 30);
        never.budget.when.now = false;
        let e = start(&quiet, &terminals, never.clone()).await.unwrap_err();
        assert!(e.starts_with("shoal.errors.shiftNoTrigger"), "{e}");
        never.budget.when.nightly = Some(super::super::Nightly {
            from: "25:00".into(),
            to: "8".into(),
        });
        let e = start(&quiet, &terminals, never).await.unwrap_err();
        assert!(e.starts_with("shoal.errors.shiftBadTime"), "{e}");
        let armed = start(&quiet, &terminals, later).await.unwrap();
        assert_eq!(armed.state, State::Armed);
        assert!(armed.why.as_deref().unwrap().contains("10 minutes"));
        assert!(!places(&armed.id).desk.exists(), "nothing has started");
        assert!(armed.log.is_empty() && armed.track.sessions.is_empty());
        // one order at a time, armed or not
        let again = start(&quiet, &terminals, ask(&["claude"], Vec::new(), 30)).await;
        assert!(again.unwrap_err().starts_with("shoal.errors.shiftRunning"));
        // still away less than ten minutes: a beat leaves it armed
        tick(&quiet, &terminals).await.unwrap();
        assert_eq!(load(&armed.id).unwrap().state, State::Armed);
        let ended = end(&quiet, &terminals, &armed.id).await.unwrap();
        assert_eq!(
            (ended.state, ended.why.as_deref()),
            (State::Ended, Some("ended by you"))
        );
        assert!(ended.receipt.is_none());
    }

    fn for_later(confirm: bool) -> Ask {
        let mut later = ask(&["claude"], Vec::new(), 30);
        later.asked = String::new();
        later.budget.confirm = confirm;
        later.budget.when = super::super::When {
            now: false,
            idle_minutes: Some(10),
            nightly: None,
            before_reset: false,
        };
        later
    }

    #[tokio::test]
    #[serial_test::serial]
    async fn with_confirm_the_lead_plans_first_and_the_trigger_starts_the_helpers() {
        let home = tempfile::tempdir().unwrap();
        std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", home.path());
        let terminals = Terminals::default();
        let mut shell = Quiet {
            starts: true,
            ..Quiet::default()
        };
        // no words, from Shoal: the scope says what to do; and the lead plans at once
        let planning = start(&shell, &terminals, for_later(true)).await.unwrap();
        assert_eq!(planning.state, State::Planning);
        assert!(planning.log[0]
            .line
            .contains("named nothing beyond the scope"));
        assert!(places(&planning.id).desk.join("CLAUDE.md").exists());
        assert_eq!(planning.track.trigger, None, "planned, not started");
        // the plan is in and waits for the person's OK; then it waits armed for its trigger
        let mut planned = load(&planning.id).unwrap();
        planned.state = State::Confirm;
        save(&planned).unwrap();
        let armed = confirm(&shell, &planning.id).await.unwrap();
        assert_eq!(armed.state, State::Armed);
        assert_eq!(armed.why_code.as_deref(), Some("waits-idle"));
        assert_eq!(armed.why_args["minutes"], serde_json::json!(10));
        // not away long enough: it waits
        shell.away = Some(9 * 60_000);
        tick(&shell, &terminals).await.unwrap();
        assert_eq!(load(&planning.id).unwrap().state, State::Armed);
        // away ten minutes: helpers start from the plan there, the clock from now
        shell.away = Some(11 * 60_000);
        tick(&shell, &terminals).await.unwrap();
        let running = load(&planning.id).unwrap();
        assert_eq!(running.state, State::Running);
        assert_eq!(running.track.trigger, Some(Trigger::Away));
        assert!(running.started_at >= armed.started_at);
        assert_eq!(running.why_code, None);
        assert_eq!(running.log.len(), 1, "no second planning turn");
        assert!(running
            .rules
            .iter()
            .any(|r| r.contains("back") || r.contains("回来")));
        // paused by the person: a reason with its code
        let paused = pause(&shell, &planning.id).await.unwrap();
        assert_eq!(paused.why_code.as_deref(), Some("paused-by-person"));
    }

    #[tokio::test]
    #[serial_test::serial]
    async fn without_confirm_it_waits_armed_and_the_trigger_starts_the_plan() {
        let home = tempfile::tempdir().unwrap();
        std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", home.path());
        let terminals = Terminals::default();
        let mut shell = Quiet {
            starts: true,
            ..Quiet::default()
        };
        let armed = start(&shell, &terminals, for_later(false)).await.unwrap();
        assert_eq!(armed.state, State::Armed);
        assert_eq!(armed.why_code.as_deref(), Some("waits-idle"));
        assert!(!places(&armed.id).desk.exists());
        shell.away = Some(11 * 60_000);
        tick(&shell, &terminals).await.unwrap();
        let planning = load(&armed.id).unwrap();
        assert_eq!(planning.state, State::Planning);
        assert_eq!(planning.track.trigger, Some(Trigger::Away));
        assert!(places(&armed.id).desk.join("CLAUDE.md").exists());
        // an own project still needs words
        let mut own = for_later(false);
        own.source = Source::Own {
            folder: home.path().to_path_buf(),
            repo: String::new(),
            check: None,
            done_when: None,
        };
        let e = start(&shell, &terminals, own).await.unwrap_err();
        assert!(e.starts_with("shoal.errors.shiftNoAsk"), "{e}");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_check_runs_in_a_sandbox_of_its_own() {
        let dir = tempfile::tempdir().unwrap();
        let tree = dir.path().join("tree");
        std::fs::create_dir_all(&tree).unwrap();
        let outside = dir.path().join("outside.txt");
        let base = vec![("PATH".to_string(), "/usr/bin:/bin".to_string())];
        let (ok, said) = run_check(&tree, "echo in > inside.txt && echo done", &base);
        assert!(ok, "{said}");
        assert_eq!(said, "done");
        assert!(tree.join("inside.txt").exists());
        // nothing outside its tree and its temporary folder
        let (ok, _) = run_check(&tree, &format!("echo out > '{}'", outside.display()), &base);
        assert!(!ok);
        assert!(!outside.exists());
        // no network, not even this computer's
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let reach = format!("nc -z -w 2 127.0.0.1 {port}");
        let direct = std::process::Command::new("sh")
            .args(["-c", &reach])
            .status()
            .unwrap();
        assert!(direct.success(), "reachable outside the sandbox");
        let (ok, _) = run_check(&tree, &reach, &base);
        assert!(!ok);
        // its own environment: a home of its own, not the person's
        let (ok, said) = run_check(&tree, "echo $HOME", &base);
        assert!(
            ok && said.ends_with("/home") && said.contains("tree.tmp"),
            "{said}"
        );
        assert!(
            !dir.path().join("tree.tmp").exists(),
            "its temporary folder goes when it is done"
        );
    }

    /// A stand-in for a client: it acts as one session would, with no model. As the maintainer it opens two issues
    /// (the second after the first), reviews and merges each delivery, and writes the receipt; as a worker it writes
    /// its file, pushes, and opens the pull request.
    const STAND_IN: &str = r##"#!/usr/bin/env python3
import pathlib, re, subprocess, sys
words = sys.argv[-1]
def run(*a): subprocess.run(list(a), check=True, capture_output=True)
if "[shift]" in words:
    repo = re.search(r"The project is (\S+) on", pathlib.Path("CLAUDE.md").read_text()).group(1)
    if "[shift] start" in words:
        run("forge", "post", f"repos/{repo}/issues", "title=Write done-1", "body=Write done-1.txt.", "labels=shift,size-s")
        run("forge", "post", f"repos/{repo}/issues", "title=Write done-2", "body=Write done-2.txt.\\n\\nAfter: #1", "labels=shift,size-s")
    m = re.search(r"\[shift\] delivered #(\d+) → pull request #(\d+)", words)
    if m:
        n, p = m.groups()
        run("forge", "post", f"repos/{repo}/pulls/{p}/reviews", "event=COMMENT", "body=ready\\nit writes its file")
        run("forge", "put", f"repos/{repo}/pulls/{p}/merge")
        run("forge", "patch", f"repos/{repo}/issues/{n}", "state=closed")
    if "[shift] end" in words:
        pathlib.Path("receipt.md").write_text("Two issues, two pull requests, both merged.\n")
    sys.exit(0)
n, repo, branch = re.search(r"working on issue #(\d+) of (\S+), a project.*?own branch `([^`]+)`", words, re.S).groups()
pathlib.Path(f"done-{n}.txt").write_text("done\n")
run("git", "add", "-A")
run("git", "commit", "-qm", f"#{n}: write done-{n}.txt")
run("git", "-c", "credential.helper=", "push", "-q", "origin", branch)
run("forge", "post", f"repos/{repo}/pulls", f"title=#{n}", f"head={branch}", "base=main", f"body=Closes #{n}.")
"##;

    /// A shell that starts the stand-in in real terminals of its own.
    struct Bench {
        terminals: Terminals,
        client: PathBuf,
    }

    impl Starter for Bench {
        fn base_env(&self) -> Vec<(String, String)> {
            std::env::vars().collect()
        }
        fn program(&self, app: &'static str) -> Option<PathBuf> {
            (app == "claude").then(|| self.client.clone())
        }
        fn trust<'a>(&'a self, _app: &'a str, _dir: &'a str) -> Doing<'a, ()> {
            Box::pin(async { Ok(()) })
        }
        fn start<'a>(&'a self, launch: Launch, size: (u16, u16)) -> Doing<'a, TerminalInfo> {
            Box::pin(async move { self.terminals.start(launch, self.base_env(), &[], size) })
        }
    }

    fn git(dir: &Path, args: &[&str]) {
        let out = std::process::Command::new("git")
            .args(["-c", "user.name=Ada", "-c", "user.email=ada@example.com"])
            .args(args)
            .current_dir(dir)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
    }

    /// A whole shift on the real kernel, with stand-in sessions and no model: the plan, two workers (the second after
    /// the first is merged), the check on each head, the maintainer's reviews and merges, the end and the receipt, and
    /// the work taken back. Needs Node.js 22.18 or later and the repository's `forge/` (or `SHOAL_SWARMFORGE`), and
    /// python3. Run it with `cargo test -p shoal-mas --lib -- --ignored a_whole_shift`.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn a_whole_shift_runs_on_the_kernel_with_stand_in_sessions() {
        let home = tempfile::tempdir().unwrap();
        std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", home.path());
        let folder = home.path().join("tidy");
        std::fs::create_dir_all(&folder).unwrap();
        git(&folder, &["init", "-q", "-b", "main"]);
        std::fs::write(folder.join("README.md"), "# tidy\n").unwrap();
        git(&folder, &["add", "-A"]);
        git(&folder, &["commit", "-qm", "tidy 0.1"]);
        let client = home.path().join("stand-in");
        std::fs::write(&client, STAND_IN).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&client, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let bench = Bench {
            terminals: Terminals::default(),
            client,
        };
        let ask = Ask {
            asked: "Write the two files".into(),
            source: Source::Own {
                folder: folder.clone(),
                repo: String::new(),
                check: Some("test -f README.md && echo the check passed".into()),
                done_when: None,
            },
            budget: Budget {
                windows: Vec::new(),
                minutes: 10,
                tokens: 0,
                parallel: 2,
                clients: vec!["claude".into()],
                keeper: "claude".into(),
                confirm: false,
                wake: true,
                review: Review::Keeper,
                when: Default::default(),
            },
        };
        let started = start(&bench, &bench.terminals, ask)
            .await
            .expect("the shift starts");
        assert_eq!(started.state, State::Planning);
        let deadline = std::time::Instant::now() + Duration::from_secs(180);
        let ended = loop {
            tick(&bench, &bench.terminals).await.expect("a beat");
            let shift = load(&started.id).unwrap();
            if shift.state == State::Ended {
                break shift;
            }
            assert!(std::time::Instant::now() < deadline, "{shift:#?}");
            tokio::time::sleep(Duration::from_millis(400)).await;
        };
        let lines: Vec<&str> = ended.log.iter().map(|l| l.line.as_str()).collect();
        assert!(lines.iter().all(|l| !l.contains("stuck")), "{lines:#?}");
        assert!(lines[0].starts_with("[shift] start:"), "{lines:#?}");
        assert!(
            lines.iter().any(|l| l.starts_with("[shift] delivered #1")),
            "{lines:#?}"
        );
        assert!(
            lines.iter().any(|l| l.starts_with("[shift] delivered #2")),
            "{lines:#?}"
        );
        assert!(
            lines.iter().any(|l| l.contains("check: passed")),
            "{lines:#?}"
        );
        assert!(lines
            .last()
            .unwrap()
            .starts_with("[shift] end: nothing is left to start"));
        assert!(ended.log.iter().all(|l| l.sent));
        assert_eq!(ended.why.as_deref(), Some("nothing is left to start"));
        let states: Vec<ItemState> = ended.board.iter().map(|i| i.state).collect();
        assert_eq!(states, vec![ItemState::Merged, ItemState::Merged]);
        assert_eq!(ended.board[1].after, vec![1]);
        // what the page reads beside the board
        assert!(
            ended.rules.iter().any(|r| r.contains("10")),
            "{:?}",
            ended.rules
        );
        assert_eq!(ended.batch.pieces, 0, "both merged");
        assert!(ended
            .board
            .iter()
            .all(|i| i.estimate.is_some() && i.how.is_some()));
        assert_eq!(
            ended.receipt.as_deref(),
            Some("Two issues, two pull requests, both merged.\n")
        );
        assert!(ended.track.sessions.iter().all(|s| !s.live()));
        // every session a claimed task, named by what it does; the maintainer taken over, so the person can type
        let terminals = bench.terminals.list();
        assert!(
            terminals.iter().all(|t| t.tier == Tier::Claimed),
            "{terminals:#?}"
        );
        let keeper = terminals
            .iter()
            .find(|t| t.title == name(Role::Keeper, "tidy"))
            .expect("the maintainer's terminal");
        assert_eq!(keeper.control, Some(Control::Taken));
        assert!(terminals
            .iter()
            .any(|t| t.name.as_deref() == Some(name(Role::Worker, "#1 Write done-1").as_str())));

        // the work back in the person's folder, beside what they have
        let branch = take_back(&ended.id).await.expect("taken back");
        assert_eq!(branch, format!("shoal/{}", ended.id));
        let files = std::process::Command::new("git")
            .args(["ls-tree", "-r", "--name-only", &branch])
            .current_dir(&folder)
            .output()
            .unwrap();
        assert_eq!(
            String::from_utf8_lossy(&files.stdout),
            "README.md\ndone-1.txt\ndone-2.txt\n"
        );
        forge::stop();
    }
}
