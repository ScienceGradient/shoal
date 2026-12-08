//! A shift: part of the person's spare quota handed to a maintainer and the sessions it plans for. The person says
//! what they want done and where the work comes from (a project of their own, or what Shoal needs), and a budget; a
//! maintainer session plans the work as a board of issues, the backend starts one worker session an issue, has each
//! delivery verified, wakes the maintainer with one line an event, and stops starting sessions when the budget is
//! spent. One shift runs at a time.
//!
//! What the page gets is `Shift` (camelCase JSON). It is also what is stored, in `~/Shoal/shifts/<id>/shift.json`,
//! with the maintainer's folder (`desk/`) and the workers' clones (`work/`) beside it; `track` is what the backend
//! keeps for itself there. `decide` says what to do next from it and the board, with no I/O.

pub mod board;
pub mod decide;
pub mod desk;
pub mod own;
pub mod reviews;
pub mod run;

use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Shift {
    /// Its folder's name under `~/Shoal/shifts`
    pub id: String,
    /// The person's words
    pub asked: String,
    pub source: Source,
    pub budget: Budget,
    pub state: State,
    /// Why it paused or ended; while it still runs, why it stopped starting sessions (or what it waits for), in English
    pub why: Option<String>,
    /// The same as a fixed code and what the code needs, for the page to say in the person's language
    #[serde(default)]
    pub why_code: Option<String>,
    #[serde(default)]
    pub why_args: serde_json::Map<String, serde_json::Value>,
    /// When it stops by the clock, ms: while it runs, now plus the minutes it has left (or the night's end, for a shift
    /// the night started, if sooner); none while it does not run
    #[serde(default)]
    pub stops_at: Option<i64>,
    /// The minutes it has left, whether or not it runs now; none without a time limit
    #[serde(default)]
    pub minutes_left: Option<u64>,
    pub started_at: i64,
    pub ended_at: Option<i64>,
    pub spent: Spent,
    pub keeper: Keeper,
    pub board: Vec<Item>,
    /// The lines for the maintainer, newest last
    pub log: Vec<Line>,
    /// The maintainer's receipt (markdown), once it ended
    pub receipt: Option<String>,
    /// The plan in hand: how many pieces, what they come to, and whether another batch follows
    #[serde(default)]
    pub batch: Batch,
    /// The stop rules in force, a short phrase each, in the app's language
    #[serde(default)]
    pub rules: Vec<String>,
    /// What the backend keeps for itself; the page has no use for it
    #[serde(default)]
    pub track: Track,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ManagedTask {
    pub operator: String,
    pub login: String,
    pub repeat: bool,
}

/// Where the work comes from.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Source {
    /// A folder of the person's (a git repository), worked on as `repo` on the local kernel; `check` is the command
    /// run on a delivery's head (exit 0 is a pass)
    Own {
        folder: PathBuf,
        #[serde(default)]
        repo: String,
        #[serde(default)]
        check: Option<String>,
        /// What counts as done, in the person's words
        #[serde(default, rename = "doneWhen")]
        done_when: Option<String>,
    },
    /// Tasks of the site the maintainer picks; `scope` narrows them (none: what the site needs most)
    Shoal {
        site: String,
        #[serde(default)]
        scope: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        managed: Option<ManagedTask>,
    },
}

impl Source {
    pub fn own(&self) -> bool {
        matches!(self, Source::Own { .. })
    }

    /// The project's check command, when it has one
    pub fn check(&self) -> Option<&str> {
        match self {
            Source::Own { check, .. } => check.as_deref().filter(|c| !c.trim().is_empty()),
            Source::Shoal { .. } => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Budget {
    /// A used-share ceiling per quota window, 0–100
    #[serde(default)]
    pub windows: Vec<Watch>,
    /// 0: no time limit
    #[serde(default)]
    pub minutes: u64,
    /// 0: no token limit
    #[serde(default)]
    pub tokens: u64,
    pub parallel: usize,
    /// The clients that may work
    pub clients: Vec<String>,
    /// The client the maintainer runs in
    pub keeper: String,
    /// The person OKs the plan before workers start
    #[serde(default)]
    pub confirm: bool,
    /// Events wake the maintainer
    #[serde(default = "yes")]
    pub wake: bool,
    #[serde(default)]
    pub review: Review,
    /// When it starts: now, or once the person is away, in the night, or while a window has spare before its reset
    #[serde(default)]
    pub when: When,
}

fn yes() -> bool {
    true
}

/// When a shift starts: any one of these that holds.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct When {
    #[serde(default = "yes")]
    pub now: bool,
    /// The person away from the computer this long
    #[serde(default)]
    pub idle_minutes: Option<u64>,
    /// Local times `HH:MM`; `to` is also when a shift the night started gives way
    #[serde(default)]
    pub nightly: Option<Nightly>,
    /// A watched client's window has spare quota before it resets (shoal-quota's own rule)
    #[serde(default)]
    pub before_reset: bool,
}

impl Default for When {
    fn default() -> Self {
        Self {
            now: true,
            idle_minutes: None,
            nightly: None,
            before_reset: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Nightly {
    pub from: String,
    pub to: String,
}

/// What started a shift (the last time it started).
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Trigger {
    Now,
    Away,
    Night,
    BeforeReset,
}

/// Why a shift does what it does: a fixed code with what it needs (`args`), and the same in an English sentence.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Why {
    pub code: String,
    #[serde(default)]
    pub args: serde_json::Map<String, serde_json::Value>,
    pub text: String,
}

impl Why {
    pub fn new(code: &str, args: serde_json::Value, text: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            args: args.as_object().cloned().unwrap_or_default(),
            text: text.into(),
        }
    }
}

/// The shift in the tray's one line.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Tray {
    /// The shift's id, for the tray's Stop
    pub id: String,
    pub state: State,
    /// Points of its tightest watched window it has used, and was given (from where it stood to where it stops)
    pub used_share: Option<f64>,
    pub given_share: Option<f64>,
    /// Helpers at work now
    pub helpers: usize,
    /// When it stops by the clock (its minutes, or the night's end), ms
    pub stops_at: Option<i64>,
}

/// The plan in hand.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Batch {
    /// Pieces neither merged nor dropped
    pub pieces: usize,
    /// What they come to, in points of the watched window; none while that is not known
    pub share: Option<f64>,
    /// The lead plans another batch when this one is done
    pub more: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Watch {
    pub client: String,
    pub window: String,
    pub up_to: f64,
}

/// Who verifies a delivery: the maintainer reads it; the project's check alone lets it in; a fresh session of another
/// client reads it. A task from Shoal is verified by its project's own maintainers on the site (`Site`).
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum Review {
    #[default]
    Keeper,
    Check,
    Fresh,
    Site,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum State {
    /// The order is in; nothing has started, or it gave way and waits to start again (`why` says for what)
    Armed,
    Planning,
    Confirm,
    Running,
    Paused,
    Ended,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Spent {
    pub tokens: u64,
    pub usd: f64,
    pub ms: u64,
    pub keeper: Cost,
    pub windows: Vec<WindowNow>,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Cost {
    pub tokens: u64,
    pub usd: f64,
}

/// A watched window: its used share when the shift started (`from`) and now, the ceiling, the share the person keeps.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WindowNow {
    pub client: String,
    pub window: String,
    pub from: f64,
    pub now: f64,
    pub up_to: f64,
    pub keep: f64,
    pub resets_at: Option<i64>,
    /// When the reading in hand was taken, ms; never read, or read too long ago: no session starts on its client
    #[serde(default)]
    pub read_at: Option<i64>,
    /// It reset during the shift: how far it moved no longer measures what the shift spent
    #[serde(default)]
    pub reset: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Keeper {
    pub terminal: Option<String>,
    pub state: KeeperState,
    /// The line it is working on
    pub doing: Option<String>,
    /// Its last sentence to the person (`said.txt` on its desk), one line
    #[serde(default)]
    pub said: Option<String>,
}

impl Default for Keeper {
    fn default() -> Self {
        Self {
            terminal: None,
            state: KeeperState::Off,
            doing: None,
            said: None,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum KeeperState {
    Working,
    Waiting,
    Idle,
    Off,
}

/// A row of the board: an issue of the project (own), or a task of the site the maintainer picked.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub n: u64,
    pub repo: String,
    pub title: String,
    pub size: Option<String>,
    pub after: Vec<u64>,
    pub state: ItemState,
    pub branch: Option<String>,
    pub pull: Option<u64>,
    pub check: Option<String>,
    pub review: Review,
    /// The last word on it, one line
    pub verdict: Option<String>,
    /// Its worker's terminal while one runs
    pub terminal: Option<String>,
    pub tries: u32,
    pub spent: Option<Spend>,
    pub url: Option<String>,
    /// The login of the helper on it, or the last one that was
    #[serde(default)]
    pub by: Option<String>,
    /// For a task from Shoal, the lead's one line on it for the person (the `why` of its pick); none for an own
    /// project, whose title is that line. Display text only: it reaches no session
    #[serde(default)]
    pub plain: Option<String>,
    /// When its pull request was opened, and when it went in, ms
    #[serde(default)]
    pub delivered_at: Option<i64>,
    #[serde(default)]
    pub merged_at: Option<i64>,
    /// What it is expected to cost
    #[serde(default)]
    pub estimate: Option<Estimate>,
    /// How it is verified, in a few words in the app's language
    #[serde(default)]
    pub how: Option<String>,
}

/// What a piece is expected to cost: tokens and minutes from what pieces of its size cost on this computer (the
/// median; the priors before any), and points of the watched window only from this computer's own evidence.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Estimate {
    pub tokens: Option<u64>,
    pub minutes: Option<u64>,
    pub share: Option<f64>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ItemState {
    Ready,
    Blocked,
    Running,
    Delivered,
    Changes,
    Merged,
    Dropped,
    /// Its session ended without delivering, or its pull request cannot get in; the maintainer has been told
    Stuck,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Spend {
    pub tokens: u64,
    pub usd: f64,
    pub ms: u64,
    /// Points of the watched window these tokens come to at this computer's rate; none without evidence
    #[serde(default)]
    pub share: Option<f64>,
}

/// A line for the maintainer. `sent`: typed into its terminal (false while it works, or with waking off).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Line {
    pub at: i64,
    pub line: String,
    pub sent: bool,
}

/// What the backend keeps of a shift for itself.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Track {
    #[serde(default)]
    pub reviews: reviews::Reviews,
    /// Every session the shift started, the maintainer's included, live or ended
    #[serde(default)]
    pub sessions: Vec<Session>,
    /// What was done once and is not to be done again: a head handed on, a verdict acted on, the end line…
    /// (`decide` names them)
    #[serde(default)]
    pub done: BTreeSet<String>,
    /// When the backend last typed a line into the maintainer's terminal, ms
    #[serde(default)]
    pub typed_at: Option<i64>,
    /// Own project: the folder's commit the shift started from
    #[serde(default)]
    pub start: Option<String>,
    /// Why it stopped starting sessions, once it did (a pause does not change it)
    #[serde(default)]
    pub stop: Option<String>,
    /// The same, as the page reads it
    #[serde(default)]
    pub stop_why: Option<Why>,
    /// When the maintainer's last turn ended, ms: what the person typed into its terminal after that waits to be sent
    #[serde(default)]
    pub turn_at: Option<i64>,
    /// The last line typed to the maintainer went unheard and was typed once more
    #[serde(default)]
    pub retyped: bool,
    /// It has started once (an armed order starts its project, desk and lead the first time a trigger holds)
    #[serde(default)]
    pub begun: bool,
    /// What started it the last time
    #[serde(default)]
    pub trigger: Option<Trigger>,
    /// Why it gives way now (the person is back, the night is over): nothing new starts, and once its sessions are
    /// done it waits again
    #[serde(default)]
    pub yielding: Option<Why>,
    /// Points of a window per token, from this computer's earlier shifts, by `client/window`
    #[serde(default)]
    pub rates: std::collections::BTreeMap<String, f64>,
    /// When each piece was delivered and went in, by `repo#n`: kept, so an ended shift still has them
    #[serde(default)]
    pub times: std::collections::BTreeMap<String, Times>,
    /// The lead's line on each task from Shoal, by `repo#n`: kept for the same reason
    #[serde(default)]
    pub plain: std::collections::BTreeMap<String, String>,
    /// When the shift began: the board holds the issues opened since then. Set once; the start of its first run (which
    /// may come hours after the plan, for an order for later) does not move it
    #[serde(default)]
    pub since: Option<i64>,
    /// The ms it has run (planned or worked after a real start), not counting a wait for the OK, a pause or a wait to
    /// start again; and since when it runs now
    #[serde(default)]
    pub ran_ms: u64,
    #[serde(default)]
    pub run_from: Option<i64>,
}

/// When a piece was delivered (its pull request opened) and when it went in, ms.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Times {
    pub delivered: Option<i64>,
    pub merged: Option<i64>,
}

/// One window of a client's plan as read now: its name, the share used (0–100), when it resets (ms), and the share
/// the person keeps for themselves.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Reading {
    pub window: String,
    pub used: f64,
    pub resets_at: Option<i64>,
    pub keep: f64,
    /// Points of it Shoal may use before it resets, by shoal-quota's own rule (the Spare notice's); none is 0
    #[serde(default)]
    pub spare: f64,
    /// When this reading was taken, ms (a cached one is older than the moment it is asked for)
    #[serde(default)]
    pub taken_at: Option<i64>,
}

/// One session the shift started: whose, for what, in which terminal, and what it used.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub role: Role,
    /// The item it is for (none for the maintainer)
    #[serde(default)]
    pub repo: String,
    #[serde(default)]
    pub n: u64,
    pub client: String,
    /// Who it acts as: its agent's login
    #[serde(default)]
    pub login: String,
    pub terminal: Option<String>,
    /// The client's own session, to read what it used
    #[serde(default)]
    pub session: Option<String>,
    #[serde(default)]
    pub dir: PathBuf,
    /// The pull request's head when it started (a review, or a worker sent back)
    #[serde(default)]
    pub head: Option<String>,
    pub started_at: i64,
    pub ended_at: Option<i64>,
    #[serde(default)]
    pub tokens: u64,
    #[serde(default)]
    pub usd: f64,
    /// Its use could not be read from the client's records: it is counted at the shift's average
    #[serde(default)]
    pub estimated: bool,
    /// What its terminal says now; filled in before each decision, never stored
    #[serde(skip)]
    pub now: Now,
}

impl Session {
    pub fn key(&self) -> (String, u64) {
        (self.repo.clone(), self.n)
    }

    pub fn live(&self) -> bool {
        self.ended_at.is_none()
    }
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Role {
    Keeper,
    #[default]
    Worker,
    /// Its worker sent back to answer a verdict
    Back,
    Review,
}

/// A live session as its terminal says now.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Now {
    #[default]
    Working,
    /// Waits for the person (an approval, a question) since then, ms
    Waiting { since: i64 },
    /// Its turn is over
    Over,
    /// Its terminal ended or is gone
    Gone,
}

/// The shifts are in `<home>/Shoal/shifts`, beside the projects and the agents' work.
pub fn shifts_dir(home: &Path) -> PathBuf {
    home.join("Shoal").join("shifts")
}
