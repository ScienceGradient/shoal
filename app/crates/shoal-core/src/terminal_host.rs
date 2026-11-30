//! The app's side of the terminals (`Terminals`), and the session host that keeps them running without the app.
//!
//! On macOS and Linux the sessions (`terminal::Sessions`: pseudo-terminals, screens, flow control, recordings, the
//! hooks' server) live in a process of their own, the same executable started with `--session-host <data dir>`. The
//! app starts it detached when none answers and talks to it over a Unix socket in the data folder, so closing the
//! window, a crash, a restart or a rebuild of the app ends no client. The host exits by itself once nothing runs and
//! no app has been connected for `host::IDLE`. On Windows the sessions stay in the app, as before.
//!
//! The socket carries frames of JSON, each after its length (4 bytes, big-endian). The app calls
//! (`{"call": 1, "op": "list"}`) and the host replies (`{"kind": "reply", "call": 1, "ok": …}`); between replies the
//! host sends a terminal's events to the app that attached to it, and what changed to every app.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use super::say;
use super::terminal::{load, save, Control, Launch, OnChange, Sessions, Sink, TerminalInfo};
use super::terminal_record;

/// How many terminals are kept for the next run of the app.
const KEEP: usize = 30;

/// Where the terminals to resume are kept between runs of the app, in the workbench's data folder.
fn kept_file(dir: &Path) -> PathBuf {
    dir.join("terminals.json")
}

/// Where the recordings are, in the workbench's data folder.
pub fn recordings_dir(dir: &Path) -> PathBuf {
    dir.join("recordings")
}

enum Backend {
    /// In this process: Windows, and tests of the app's side alone
    Local(Arc<Sessions>),
    #[cfg(unix)]
    Host(Box<client::Host>),
}

/// The terminals as the app sees them: those the sessions hold (in the host, or here), and the records an earlier
/// run of the app kept.
pub struct Terminals {
    backend: Backend,
    on_change: OnChange,
    /// The workbench's data folder; `None`: nothing is recorded
    dir: Option<PathBuf>,
    /// Terminals of an earlier run of the app, kept to be resumed
    past: Mutex<Vec<TerminalInfo>>,
    quitting: AtomicBool,
    /// Ended terminals being resumed now, so that a second click does not start the session twice
    resuming: Mutex<HashSet<String>>,
    /// One snapshot written at a time (`keep`)
    keeping: Mutex<()>,
}

impl Default for Terminals {
    fn default() -> Self {
        Self::with(Backend::Local(Arc::default()), None, Arc::new(|_| {}))
    }
}

impl Terminals {
    fn with(backend: Backend, dir: Option<PathBuf>, on_change: OnChange) -> Self {
        Self {
            backend,
            on_change,
            dir,
            past: Mutex::default(),
            quitting: AtomicBool::default(),
            resuming: Mutex::default(),
            keeping: Mutex::default(),
        }
    }

    /// The app's terminals, with the workbench's data folder: in the session host on macOS and Linux, in the app on
    /// Windows; and those the last run kept there, to be resumed. `on_change` is told what changed, for the page
    /// and for the person.
    pub fn new(dir: PathBuf, on_change: OnChange) -> Self {
        let past = load(&kept_file(&dir));
        #[cfg(unix)]
        let backend = {
            let program = std::env::current_exe().unwrap_or_default();
            let data = dir.clone();
            Backend::Host(Box::new(client::Host::new(
                dir.clone(),
                on_change.clone(),
                Box::new(move || {
                    let mut host = std::process::Command::new(&program);
                    host.arg(host::FLAG).arg(&data);
                    host
                }),
            )))
        };
        #[cfg(not(unix))]
        let backend = Backend::Local(Arc::new(Sessions::new(Some(recordings_dir(&dir)))));
        let terminals = Self::with(backend, Some(dir), on_change);
        terminals.restore(past);
        terminals
    }

    /// The sessions, when they run in the app itself: the app then serves their hooks too.
    pub fn local(&self) -> Option<&Arc<Sessions>> {
        match &self.backend {
            Backend::Local(sessions) => Some(sessions),
            #[cfg(unix)]
            Backend::Host(_) => None,
        }
    }

    /// At start: joins a session host that already runs, to hear what its terminals do. None is started for it.
    pub fn connect(&self) {
        #[cfg(unix)]
        if let Backend::Host(host) = &self.backend {
            host.connect();
        }
    }

    /// Whether any client runs now (in a host of another version too), or may: a host that is there but does not
    /// say counts as running some. While one does, the temporary files of launches are not swept at start: its
    /// client may still read its own.
    pub fn runs_clients(&self) -> bool {
        let (list, known) = self.listed();
        !known || list.iter().any(|i| i.ended_at.is_none())
    }

    /// Marks an ended terminal as being resumed; `false` if it already is.
    pub fn begin_resume(&self, id: &str) -> bool {
        self.resuming
            .lock()
            .map(|mut r| r.insert(id.to_string()))
            .unwrap_or(false)
    }

    pub fn end_resume(&self, id: &str) {
        if let Ok(mut r) = self.resuming.lock() {
            r.remove(id);
        }
    }

    /// The terminals, with those to keep for the next run written down from the same reading, one snapshot at a
    /// time. While what the sessions hold is not known (a host that does not answer), what was written last stands.
    pub fn keep(&self) -> Vec<TerminalInfo> {
        let one = self.keeping.lock();
        let (list, known) = self.listed();
        if let (Ok(_), true, Some(file)) = (&one, known, self.dir.as_deref().map(kept_file)) {
            if let Err(e) = save(&file, &kept(&list)) {
                log::warn!("could not keep the terminals for the next run: {e}");
            }
        }
        list
    }

    /// Starts a launch in a new terminal of `cols` × `rows`. `base` is the person's environment (see
    /// `commands::misc::launch_base_env`), `inherited` the names of the variables the workbench itself was given.
    pub fn start(
        &self,
        launch: Launch,
        base: Vec<(String, String)>,
        inherited: &[String],
        size: (u16, u16),
    ) -> Result<TerminalInfo, String> {
        match &self.backend {
            Backend::Local(sessions) => {
                sessions.start(launch, base, inherited, size, self.on_change.clone())
            }
            #[cfg(unix)]
            Backend::Host(host) => {
                let cleanup = launch.cleanup.clone();
                host.start(launch, base, inherited, size).inspect_err(|_| {
                    // the host deletes them when it could not start the client; this is for a host that never got it
                    for file in &cleanup {
                        let _ = std::fs::remove_file(file);
                    }
                })
            }
        }
    }

    /// What the sessions hold, and whether that is known: a host that is there but does not answer gives what it
    /// held when it last did, and `false`. The terminals of a host that has gone ended with it: they become records
    /// like those of an earlier run (`past`), so that they are kept, and can be resumed.
    fn held(&self) -> (Vec<TerminalInfo>, bool) {
        match &self.backend {
            Backend::Local(sessions) => (sessions.list(), true),
            #[cfg(unix)]
            Backend::Host(host) => {
                let held = host.held();
                if let (false, Ok(mut past)) = (held.lost.is_empty(), self.past.lock()) {
                    let now = super::terminal::now_ms();
                    for info in held.lost {
                        past.retain(|p| p.id != info.id);
                        past.push(info.kept(now));
                    }
                }
                (held.list, held.known)
            }
        }
    }

    /// The sessions' terminals and those kept from an earlier run, oldest first. A kept record of a terminal the
    /// sessions still hold gives way to theirs: the host's live sessions are running, not restored.
    pub fn list(&self) -> Vec<TerminalInfo> {
        self.listed().0
    }

    /// `list`, and whether what the sessions hold is known (`held`).
    fn listed(&self) -> (Vec<TerminalInfo>, bool) {
        let (mut list, known) = self.held();
        let held: HashSet<String> = list.iter().map(|i| i.id.clone()).collect();
        let past = self.past.lock().map(|p| p.clone()).unwrap_or_default();
        list.extend(past.into_iter().filter(|i| !held.contains(&i.id)));
        list.sort_by_key(|i| i.started_at);
        (list, known)
    }

    /// One terminal's record, open or kept.
    pub fn info(&self, id: &str) -> Option<TerminalInfo> {
        self.list().into_iter().find(|i| i.id == id)
    }

    /// Takes in the terminals kept from an earlier run (see `terminal::load`).
    fn restore(&self, records: Vec<TerminalInfo>) {
        if let Ok(mut past) = self.past.lock() {
            past.extend(records);
        }
    }

    /// Sends what the terminal holds now (one snapshot), then its new output, to `sink`, in place of any earlier
    /// one; with `screen_only`, the screen without the lines above it (`Sessions::attach`). Returns the attach's
    /// number, for `ack` and `detach`.
    pub fn attach(&self, id: &str, sink: Sink, screen_only: bool) -> Result<u64, String> {
        match &self.backend {
            Backend::Local(sessions) => sessions.attach(id, sink, screen_only),
            #[cfg(unix)]
            Backend::Host(host) => host.attach(id, sink, screen_only),
        }
    }

    pub fn detach(&self, id: &str, number: u64) {
        match &self.backend {
            Backend::Local(sessions) => sessions.detach(id, number),
            #[cfg(unix)]
            Backend::Host(host) => host.detach(id, number),
        }
    }

    pub fn ack(&self, id: &str, number: u64, bytes: usize) {
        match &self.backend {
            Backend::Local(sessions) => sessions.ack(id, number, bytes),
            #[cfg(unix)]
            Backend::Host(host) => host.ack(id, number, bytes),
        }
    }

    pub fn write(&self, id: &str, data: &[u8]) -> Result<(), String> {
        match &self.backend {
            Backend::Local(sessions) => sessions.write(id, data),
            #[cfg(unix)]
            Backend::Host(host) => host.write(id, data),
        }
    }

    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<(), String> {
        match &self.backend {
            Backend::Local(sessions) => sessions.resize(id, cols, rows),
            #[cfg(unix)]
            Backend::Host(host) => host.resize(id, cols, rows),
        }
    }

    /// The person takes over a claimed task's terminal, or hands it back (`Sessions::control`).
    pub fn control(&self, id: &str, control: Control) -> Result<TerminalInfo, String> {
        match &self.backend {
            Backend::Local(sessions) => sessions.control(id, control),
            #[cfg(unix)]
            Backend::Host(host) => host.control(id, control),
        }
    }

    /// Sets a running terminal's time budget, in minutes from its start, or clears it (`Sessions::budget`).
    pub fn budget(&self, id: &str, minutes: Option<u64>) -> Result<TerminalInfo, String> {
        match &self.backend {
            Backend::Local(sessions) => sessions.budget(id, minutes),
            #[cfg(unix)]
            Backend::Host(host) => host.budget(id, minutes),
        }
    }

    /// Says whether this app answers the questions Claude Code sessions ask (`hold`), and which terminal the person
    /// looks at now (`Sessions::front`). A host from before questions were held takes no notice, and holds none.
    pub fn front(&self, hold: bool, id: Option<&str>) {
        match &self.backend {
            Backend::Local(sessions) => sessions.front(hold, id),
            #[cfg(unix)]
            Backend::Host(host) => host.front(hold, id),
        }
    }

    /// The person's answer to the question a terminal holds, for this one call (`Sessions::answer`).
    pub fn answer(&self, id: &str, question: &str, allow: bool) -> Result<(), String> {
        match &self.backend {
            Backend::Local(sessions) => sessions.answer(id, question, allow),
            #[cfg(unix)]
            Backend::Host(host) => host.answer(id, question, allow),
        }
    }

    /// Hangs up a running terminal, which stays listed as ended so that it can be resumed; forgets an ended one or
    /// one kept from an earlier run, and deletes its recording. A host that is there but does not answer may still
    /// run it: nothing is forgotten or deleted then, and the error is the host's.
    pub fn close(&self, id: &str) -> Result<(), String> {
        // `Err`: the sessions do not hold it, which is all they refuse (there are none, they say so, or a host of
        // another version does not run it). A host that may hold it and did not say has returned by here.
        let held = match &self.backend {
            Backend::Local(sessions) => sessions.close(id),
            #[cfg(unix)]
            Backend::Host(host) => host.close(id)?,
        };
        let mut past = self.past.lock().map_err(|_| say("noTerminal", &[]))?;
        let before = past.len();
        past.retain(|i| i.id != id);
        if past.len() == before {
            return held;
        }
        // the record is gone for good, unless the sessions just hung it up
        if let (Err(_), Some(file)) = (held, self.recording_file(id)) {
            let _ = std::fs::remove_file(file);
        }
        Ok(())
    }

    /// Deletes the recordings no terminal's record points to any more: of records that fell off the end of those
    /// kept for the next run, or that went with a host that exited. Nothing is deleted while what the host holds is
    /// not known, and a recording written in the last minute is left: its terminal may not be listed yet.
    pub fn sweep_recordings(&self) {
        let Some(dir) = self.dir.as_deref().map(recordings_dir) else {
            return;
        };
        let ((held, true), Ok(past)) = (self.held(), self.past.lock()) else {
            return;
        };
        let known: HashSet<&str> = held
            .iter()
            .chain(past.iter())
            .map(|i| i.id.as_str())
            .collect();
        let settled = |file: &Path| {
            std::fs::metadata(file)
                .and_then(|m| m.modified())
                .ok()
                .and_then(|at| at.elapsed().ok())
                .is_some_and(|age| age >= std::time::Duration::from_secs(60))
        };
        for file in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            let file = file.path();
            let orphan = file.extension().is_some_and(|e| e == "cast")
                && file
                    .file_stem()
                    .is_some_and(|id| !known.contains(&*id.to_string_lossy()));
            if orphan && settled(&file) {
                let _ = std::fs::remove_file(&file);
            }
        }
    }

    /// Where a terminal's recording is, or would be.
    fn recording_file(&self, id: &str) -> Option<PathBuf> {
        let dir = self.dir.as_deref()?;
        Some(terminal_record::path(&recordings_dir(dir), id))
    }

    /// A terminal's recording, if it has one (`terminal_record`).
    pub fn recording(&self, id: &str) -> Option<PathBuf> {
        self.recording_file(id).filter(|file| file.is_file())
    }

    /// Whether the app is quitting: the terminals kept for the next run are then those saved before.
    pub fn quitting(&self) -> bool {
        self.quitting.load(Ordering::SeqCst)
    }

    /// When the app quits on purpose: the person's own terminals are hung up and their temporary files deleted
    /// now; claimed tasks go on in the session host. (An app that dies, restarts or is rebuilt does not come here,
    /// and all its terminals go on.) Where the sessions are in the app itself, they all end with it.
    pub fn close_all(&self) {
        self.quitting.store(true, Ordering::SeqCst);
        match &self.backend {
            Backend::Local(sessions) => sessions.close_all(true),
            #[cfg(unix)]
            Backend::Host(host) => host.quit(),
        }
    }
}

/// Of these terminals, oldest first, those to keep for the next run: the ones that can be resumed, at most `KEEP`.
/// What does not fit is dropped from those that have ended, oldest first: a running session never loses its record,
/// or it could not be resumed once it ends.
fn kept(list: &[TerminalInfo]) -> Vec<TerminalInfo> {
    let mut list: Vec<TerminalInfo> = list.iter().filter(|i| i.resumable()).cloned().collect();
    let mut extra = list.len().saturating_sub(KEEP);
    list.retain(|i| {
        let dropped = extra > 0 && i.ended_at.is_some();
        extra -= usize::from(dropped);
        !dropped
    });
    list
}

/// What the app and the session host say to each other.
#[cfg(unix)]
mod wire {
    use std::io::{Read, Write};
    use std::path::{Path, PathBuf};

    use serde::{Deserialize, Serialize};

    use super::super::terminal::{Control, Launch, TerminalEvent, TerminalInfo};

    /// Changes with what is said here. An app and a host of different versions only say `Hello`, `Exit` and `Close`
    /// to each other, whose shapes therefore stay as they are. A field added with a default does not change it: a
    /// host that does not know the field goes on as if it were not set (`build` tells such a host apart). Nor does a
    /// call the app can do without (`Front`, `Answer`): a host that does not know it refuses it, and holds no
    /// question.
    pub const PROTOCOL: u32 = 2;

    /// This executable's build: its file's length and when it was written, as they were when this process first
    /// asked (the host asks as it starts). The app and a host started from the same file say the same; after an
    /// update or a rebuild they do not. Empty when the file cannot be read.
    pub fn build() -> &'static str {
        static BUILD: std::sync::OnceLock<String> = std::sync::OnceLock::new();
        BUILD.get_or_init(|| {
            let Ok(file) = std::env::current_exe().and_then(std::fs::metadata) else {
                return String::new();
            };
            let written = file
                .modified()
                .ok()
                .and_then(|at| at.duration_since(std::time::UNIX_EPOCH).ok())
                .map_or(0, |at| at.as_nanos());
            format!("{}-{written}", file.len())
        })
    }

    /// No frame is longer: a snapshot is a few hundred kB, a launch's environment less
    const MAX_FRAME: u32 = 64 << 20;

    pub fn socket_path(dir: &Path) -> PathBuf {
        dir.join("session-host.sock")
    }

    /// What the app asks; sent with the call's number (`call`) beside `op`.
    #[derive(Debug, Serialize, Deserialize)]
    #[serde(tag = "op", rename_all = "camelCase")]
    pub enum Request {
        /// The first call of a connection: the app's version, and its build. Answered with `Hello`.
        Hello {
            version: u32,
            #[serde(default)]
            build: String,
        },
        /// Asks a host with nothing running to exit (one of another version, to make way)
        Exit,
        Close {
            id: String,
        },
        Start {
            launch: Box<Launch>,
            base: Vec<(String, String)>,
            inherited: Vec<String>,
            cols: u16,
            rows: u16,
        },
        List,
        Attach {
            id: String,
            attach: u64,
            /// Only the screen, without the lines above it: for a page that only looks
            #[serde(default)]
            screen_only: bool,
        },
        Detach {
            id: String,
            attach: u64,
        },
        Ack {
            id: String,
            attach: u64,
            bytes: usize,
        },
        /// `data`: base64
        Write {
            id: String,
            data: String,
        },
        Resize {
            id: String,
            cols: u16,
            rows: u16,
        },
        Control {
            id: String,
            control: Control,
        },
        Budget {
            id: String,
            minutes: Option<u64>,
        },
        /// The app quits on purpose: hang up the person's own terminals; claimed tasks go on
        Quit,
        /// Whether this app answers questions, and the terminal the person looks at (`Sessions::front`). A host
        /// from before this call refuses it as it does any call it does not know, and holds no question
        Front {
            hold: bool,
            #[serde(default)]
            id: Option<String>,
        },
        /// The person's answer to the question a terminal holds (`Sessions::answer`)
        Answer {
            id: String,
            question: String,
            allow: bool,
        },
    }

    /// The host's answer to `Request::Hello`: its version, the terminals whose clients run, and its build (none
    /// from a host older than that field, which is then of another build).
    #[derive(Debug, Default, Serialize, Deserialize)]
    #[serde(default)]
    pub struct Hello {
        pub version: u32,
        pub pid: u32,
        pub running: Vec<TerminalInfo>,
        pub build: String,
    }

    /// What the host sends.
    #[derive(Debug, Clone, Serialize, Deserialize)]
    #[serde(tag = "kind", rename_all = "camelCase")]
    pub enum Frame {
        Reply {
            call: u64,
            #[serde(default)]
            ok: serde_json::Value,
            #[serde(default)]
            error: Option<String>,
        },
        /// A terminal's event, for the attach it was sent to
        Event {
            terminal: String,
            attach: u64,
            event: TerminalEvent,
        },
        /// See `terminal::Change`
        Listed,
        Waiting {
            info: Box<TerminalInfo>,
        },
    }

    pub fn write_frame(to: &mut impl Write, value: &impl Serialize) -> std::io::Result<()> {
        let body = serde_json::to_vec(value)?;
        let length = u32::try_from(body.len())
            .ok()
            .filter(|l| *l <= MAX_FRAME)
            .ok_or_else(|| std::io::Error::other("frame too long"))?;
        let mut frame = length.to_be_bytes().to_vec();
        frame.extend_from_slice(&body);
        to.write_all(&frame)?;
        to.flush()
    }

    pub fn read_frame(from: &mut impl Read) -> std::io::Result<Vec<u8>> {
        let mut length = [0u8; 4];
        from.read_exact(&mut length)?;
        let length = u32::from_be_bytes(length);
        if length > MAX_FRAME {
            return Err(std::io::Error::other("frame too long"));
        }
        let mut body = vec![0u8; length as usize];
        from.read_exact(&mut body)?;
        Ok(body)
    }

    /// A call as it is sent: the request with the call's number.
    pub fn call_frame(number: u64, request: &Request) -> serde_json::Value {
        let mut call = serde_json::to_value(request).unwrap_or_default();
        if let Some(call) = call.as_object_mut() {
            call.insert("call".to_string(), number.into());
        }
        call
    }
}

/// The session host: the sessions, behind a socket.
#[cfg(unix)]
pub mod host {
    use std::collections::HashMap;
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::io::AsRawFd;
    use std::os::unix::net::{UnixListener, UnixStream};
    use std::path::Path;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::{mpsc, Arc, Mutex};
    use std::time::{Duration, Instant};

    use base64::Engine;
    use serde_json::Value;

    use super::super::terminal::{Change, OnChange, Sessions};
    use super::super::{say, terminal_state};
    use super::wire::{
        build, read_frame, socket_path, write_frame, Frame, Hello, Request, PROTOCOL,
    };

    /// The executable's argument that makes it the host, followed by the data folder.
    pub const FLAG: &str = "--session-host";

    /// How long the host stays once no client runs and no app is connected.
    pub const IDLE: Duration = Duration::from_secs(30);

    /// Whether the executable's arguments ask it to be the host: `FLAG` first, then the data folder
    /// (`Some(None)`: the flag without its folder). Anything else is the app's own (a deep link, a file).
    pub fn asked_for(
        mut args: impl Iterator<Item = std::ffi::OsString>,
    ) -> Option<Option<std::path::PathBuf>> {
        (args.next()? == FLAG).then(|| args.next().map(Into::into))
    }

    /// The apps connected now, to tell what changed.
    #[derive(Default)]
    struct Hub {
        apps: Mutex<HashMap<u64, mpsc::Sender<Frame>>>,
        next: AtomicU64,
        /// An app asked the host to exit
        exit: AtomicBool,
    }

    impl Hub {
        fn join(&self, app: mpsc::Sender<Frame>) -> u64 {
            let place = self.next.fetch_add(1, Ordering::Relaxed);
            if let Ok(mut apps) = self.apps.lock() {
                apps.insert(place, app);
            }
            place
        }

        fn leave(&self, place: u64) {
            if let Ok(mut apps) = self.apps.lock() {
                apps.remove(&place);
            }
        }

        fn connected(&self) -> usize {
            self.apps.lock().map(|apps| apps.len()).unwrap_or(0)
        }

        fn tell(&self, frame: &Frame) {
            if let Ok(mut apps) = self.apps.lock() {
                apps.retain(|_, app| app.send(frame.clone()).is_ok());
            }
        }
    }

    /// Runs the host for the data folder `dir` until nothing has run and no app has been connected for `idle`, or
    /// an app asks it to exit. Returns at once if another host already serves that folder.
    pub fn run(dir: &Path, idle: Duration) -> Result<(), String> {
        // which build this is, read before an update or a rebuild writes the file anew
        build();
        let failed = |e: std::io::Error| e.to_string();
        std::fs::create_dir_all(dir).map_err(failed)?;
        // One host a folder: the lock is held until this process ends, however it ends
        let lock = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(dir.join("session-host.lock"))
            .map_err(failed)?;
        // SAFETY: the descriptor is this open file's
        if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            return Ok(());
        }
        let socket = socket_path(dir);
        // left by a host that was killed: nothing listens on it
        let _ = std::fs::remove_file(&socket);
        // The socket is this person's alone from the moment it exists: the data folder may be readable by others, and
        // whoever can connect can type into the terminals. The mask is the process's, and nothing else runs yet.
        // SAFETY: umask only swaps the process's file mode mask
        let mask = unsafe { libc::umask(0o177) };
        let bound = UnixListener::bind(&socket);
        // SAFETY: as above
        unsafe { libc::umask(mask) };
        let listener = bound.map_err(failed)?;
        std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600))
            .map_err(failed)?;

        let sessions = Arc::new(Sessions::new(Some(super::recordings_dir(dir))));
        let hub = Arc::new(Hub::default());
        // The hooks report here, so a client's state is known while the app is closed
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .map_err(failed)?;
        let (reports, asks) = (sessions.clone(), sessions.clone());
        match runtime.block_on(terminal_state::serve(
            Arc::new(move |id, token, activity| reports.report(id, token, activity)),
            Arc::new(move |id, token, asked| asks.ask(id, token, asked)),
        )) {
            Ok(port) => sessions.set_hook_port(port),
            // the terminals still run; their clients' activity is then unknown
            Err(e) => log::warn!("could not start the terminals' hook server: {e}"),
        }

        let (for_apps, apps_hub) = (sessions.clone(), hub.clone());
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                match stream {
                    Ok(stream) => {
                        let (sessions, hub) = (for_apps.clone(), apps_hub.clone());
                        std::thread::spawn(move || serve(stream, &sessions, &hub));
                    }
                    // out of descriptors, say: tried again shortly, not in a tight loop
                    Err(_) => std::thread::sleep(Duration::from_millis(100)),
                }
            }
        });

        let mut busy = Instant::now();
        while !hub.exit.load(Ordering::SeqCst) {
            if sessions.running() > 0 || hub.connected() > 0 {
                busy = Instant::now();
            } else if busy.elapsed() >= idle {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        let _ = std::fs::remove_file(&socket);
        drop(lock);
        Ok(())
    }

    fn json(value: impl serde::Serialize) -> Result<Value, String> {
        serde_json::to_value(value).map_err(|e| e.to_string())
    }

    /// One app's connection: its calls are answered in order; when it goes, so do its attaches, and nothing else.
    fn serve(stream: UnixStream, sessions: &Arc<Sessions>, hub: &Arc<Hub>) {
        let Ok(mut out) = stream.try_clone() else {
            return;
        };
        // Replies, events and changes leave through one thread, so no session ever waits on an app that reads slowly
        let (send, frames) = mpsc::channel::<Frame>();
        std::thread::spawn(move || {
            for frame in frames {
                if write_frame(&mut out, &frame).is_err() {
                    break;
                }
            }
            let _ = out.shutdown(std::net::Shutdown::Both);
        });
        let mut input = stream;
        // its place among the apps, once it said hello in this version
        let mut place: Option<u64> = None;
        let mut attached: Vec<(String, u64)> = Vec::new();
        while let Ok(body) = read_frame(&mut input) {
            let Ok(call) = serde_json::from_slice::<Value>(&body) else {
                break;
            };
            let number = call["call"].as_u64().unwrap_or(0);
            let result = match serde_json::from_value::<Request>(call) {
                Ok(Request::Hello { version, .. }) => {
                    if version == PROTOCOL && place.is_none() {
                        place = Some(hub.join(send.clone()));
                    }
                    json(Hello {
                        version: PROTOCOL,
                        build: build().to_string(),
                        pid: std::process::id(),
                        running: sessions
                            .list()
                            .into_iter()
                            .filter(|i| i.ended_at.is_none())
                            .collect(),
                    })
                }
                Ok(Request::Exit) if sessions.running() == 0 => {
                    hub.exit.store(true, Ordering::SeqCst);
                    Ok(Value::Null)
                }
                Ok(Request::Exit) => Err(say("stillRunning", &[])),
                Ok(Request::Close { id }) => sessions.close(&id).map(|()| Value::Null),
                // an app of another version, or a call this version does not know
                Ok(_) if place.is_none() => Err(say("hostVersion", &[])),
                Err(_) => Err(say("hostVersion", &[])),
                Ok(request) => answer(request, sessions, hub, &send, &mut attached),
            };
            let (ok, error) = match result {
                Ok(ok) => (ok, None),
                Err(error) => (Value::Null, Some(error)),
            };
            let reply = Frame::Reply {
                call: number,
                ok,
                error,
            };
            if send.send(reply).is_err() {
                break;
            }
        }
        for (id, attach) in attached {
            sessions.detach(&id, attach);
        }
        if let Some(place) = place {
            hub.leave(place);
            // with no app there is nobody to answer a question: those held are asked in their terminals
            // ponytail: with two apps on one host the last to speak decides what is held; per-app once that is real
            if hub.connected() == 0 {
                sessions.front(false, None);
            }
        }
    }

    fn answer(
        request: Request,
        sessions: &Arc<Sessions>,
        hub: &Arc<Hub>,
        send: &mpsc::Sender<Frame>,
        attached: &mut Vec<(String, u64)>,
    ) -> Result<Value, String> {
        match request {
            Request::Start {
                launch,
                base,
                inherited,
                cols,
                rows,
            } => {
                let hub = hub.clone();
                let on_change: OnChange = Arc::new(move |change| {
                    hub.tell(&match change {
                        Change::Listed => Frame::Listed,
                        Change::Waiting(info) => Frame::Waiting { info },
                    })
                });
                json(sessions.start(*launch, base, &inherited, (cols, rows), on_change)?)
            }
            Request::List => json(sessions.list()),
            Request::Attach {
                id,
                attach,
                screen_only,
            } => {
                let (to, terminal) = (send.clone(), id.clone());
                sessions.attach_as(
                    &id,
                    attach,
                    Box::new(move |event| {
                        to.send(Frame::Event {
                            terminal: terminal.clone(),
                            attach,
                            event,
                        })
                        .is_ok()
                    }),
                    screen_only,
                )?;
                attached.push((id, attach));
                Ok(Value::Null)
            }
            Request::Detach { id, attach } => {
                sessions.detach(&id, attach);
                attached.retain(|(i, a)| (i.as_str(), *a) != (id.as_str(), attach));
                Ok(Value::Null)
            }
            Request::Ack { id, attach, bytes } => {
                sessions.ack(&id, attach, bytes);
                Ok(Value::Null)
            }
            Request::Write { id, data } => {
                let data = base64::engine::general_purpose::STANDARD
                    .decode(data)
                    .map_err(|e| say("terminalWrite", &[("error", &e)]))?;
                sessions.write(&id, &data).map(|()| Value::Null)
            }
            Request::Resize { id, cols, rows } => {
                sessions.resize(&id, cols, rows).map(|()| Value::Null)
            }
            Request::Control { id, control } => json(sessions.control(&id, control)?),
            Request::Budget { id, minutes } => json(sessions.budget(&id, minutes)?),
            Request::Quit => {
                sessions.close_all(false);
                Ok(Value::Null)
            }
            Request::Front { hold, id } => {
                sessions.front(hold, id.as_deref());
                Ok(Value::Null)
            }
            Request::Answer {
                id,
                question,
                allow,
            } => sessions.answer(&id, &question, allow).map(|()| Value::Null),
            // answered by `serve`
            Request::Hello { .. } | Request::Exit | Request::Close { .. } => {
                Err(say("hostVersion", &[]))
            }
        }
    }
}

/// The app's connection to the session host.
#[cfg(unix)]
mod client {
    use std::collections::HashMap;
    use std::os::unix::net::UnixStream;
    use std::os::unix::process::CommandExt;
    use std::path::PathBuf;
    use std::process::{Command, Stdio};
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::{mpsc, Arc, Mutex};
    use std::time::{Duration, Instant};

    use base64::Engine;
    use serde_json::Value;

    use super::super::say;
    use super::super::terminal::{
        Change, Control, Launch, OnChange, Sink, TerminalEvent, TerminalInfo,
    };
    use super::wire::{
        build, call_frame, read_frame, socket_path, write_frame, Frame, Hello, Request, PROTOCOL,
    };

    /// How long a call waits for its answer.
    const CALL_TIMEOUT: Duration = Duration::from_secs(10);

    /// How long a host that was just started has to answer.
    const START_TIMEOUT: Duration = Duration::from_secs(5);

    fn gone(error: impl std::fmt::Display) -> String {
        say("terminalHost", &[("error", &error)])
    }

    /// Why there is no connection to a host of this app's version. Told apart here, not by what the page is told:
    /// a host that says nothing must never read as one that holds nothing.
    #[derive(Debug)]
    pub(super) enum Unreached {
        /// No host runs
        NoHost,
        /// A host of another version runs clients: this app says `Hello`, `Exit` and `Close` to it, no more
        OtherVersion,
        /// A host is there and did not answer, or could not be talked to: what it holds is not known
        Silent(String),
    }

    /// As the page is told.
    impl From<Unreached> for String {
        fn from(why: Unreached) -> Self {
            match why {
                Unreached::NoHost => say("noTerminal", &[]),
                Unreached::OtherVersion => say("hostVersion", &[]),
                Unreached::Silent(error) => error,
            }
        }
    }

    fn silent(error: impl std::fmt::Display) -> Unreached {
        Unreached::Silent(gone(error))
    }

    /// Starts a program detached from this one: in a session of its own, so it is not hung up or interrupted with
    /// the app, and without the app's open files (its sockets and listening ports would otherwise stay held by it).
    pub(super) fn spawn_detached(mut program: Command) -> std::io::Result<u32> {
        program
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        // SAFETY: only async-signal-safe calls between fork and exec
        unsafe {
            program.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                // closed at exec, not here: the pipe that tells the parent whether exec worked is among them
                for fd in 3..libc::getdtablesize().min(65_536) {
                    libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC);
                }
                Ok(())
            });
        }
        let mut child = program.spawn()?;
        let pid = child.id();
        // reaped when it exits, so it leaves no zombie behind
        std::thread::spawn(move || {
            let _ = child.wait();
        });
        Ok(pid)
    }

    /// The host's answer to a call (`Err`: it refused, in its own words), or in the outer `Err` why none came.
    type Answer = Result<Result<Value, String>, String>;

    /// One call on a connection nothing else reads: sent, then frames are read until its answer.
    fn call_once(stream: &mut UnixStream, id: u64, request: &Request) -> Answer {
        write_frame(stream, &call_frame(id, request)).map_err(gone)?;
        loop {
            let body = read_frame(stream).map_err(gone)?;
            if let Ok(Frame::Reply {
                call: answered,
                ok,
                error,
            }) = serde_json::from_slice(&body)
            {
                if answered == id {
                    return Ok(error.map_or(Ok(ok), Err));
                }
            }
        }
    }

    fn hello(stream: &mut UnixStream) -> Result<Hello, String> {
        let hello = Request::Hello {
            version: PROTOCOL,
            build: build().to_string(),
        };
        serde_json::from_value(call_once(stream, 0, &hello)??).map_err(gone)
    }

    /// A connection in this app's version: calls wait for their answers, which a thread reads along with the
    /// terminals' events and what changed.
    struct Conn {
        out: Mutex<UnixStream>,
        calls: Mutex<HashMap<u64, mpsc::Sender<Result<Value, String>>>>,
        sinks: Mutex<HashMap<(String, u64), Sink>>,
        next: AtomicU64,
        closed: AtomicBool,
    }

    impl Conn {
        fn open(stream: UnixStream, on_change: OnChange) -> std::io::Result<Arc<Self>> {
            let conn = Arc::new(Self {
                out: Mutex::new(stream.try_clone()?),
                calls: Mutex::default(),
                sinks: Mutex::default(),
                next: AtomicU64::new(1),
                closed: AtomicBool::default(),
            });
            // What changed is told on a thread of its own: the app answers it by asking for the list, and the
            // thread below must be free to read that answer
            let (changed, changes) = mpsc::channel::<Change>();
            std::thread::spawn(move || {
                for change in changes {
                    on_change(change);
                }
            });
            let reading = conn.clone();
            std::thread::spawn(move || {
                let mut stream = stream;
                while let Ok(body) = read_frame(&mut stream) {
                    // a frame this version does not know is not for it
                    match serde_json::from_slice::<Frame>(&body) {
                        Ok(Frame::Reply {
                            call: id,
                            ok,
                            error,
                        }) => {
                            let call = reading.calls.lock().ok().and_then(|mut c| c.remove(&id));
                            if let Some(call) = call {
                                let _ = call.send(error.map_or(Ok(ok), Err));
                            }
                        }
                        Ok(Frame::Event {
                            terminal,
                            attach,
                            event,
                        }) => {
                            if let Ok(mut sinks) = reading.sinks.lock() {
                                let key = (terminal, attach);
                                if sinks.get(&key).is_some_and(|sink| !sink(event)) {
                                    sinks.remove(&key);
                                }
                            }
                        }
                        Ok(Frame::Listed) => {
                            let _ = changed.send(Change::Listed);
                        }
                        Ok(Frame::Waiting { info }) => {
                            let _ = changed.send(Change::Waiting(info));
                        }
                        Err(_) => {}
                    }
                }
                // The host is gone, and its terminals with it: calls fail, pages are told, the list is read again
                reading.closed.store(true, Ordering::SeqCst);
                if let Ok(mut calls) = reading.calls.lock() {
                    calls.clear();
                }
                if let Ok(mut sinks) = reading.sinks.lock() {
                    for (_, sink) in sinks.drain() {
                        sink(TerminalEvent::Detached);
                    }
                }
                let _ = changed.send(Change::Listed);
            });
            Ok(conn)
        }

        fn ask(&self, request: &Request) -> Answer {
            if self.closed.load(Ordering::SeqCst) {
                return Err(gone("closed"));
            }
            let id = self.next.fetch_add(1, Ordering::Relaxed);
            let (answer, answered) = mpsc::channel();
            self.calls.lock().map_err(gone)?.insert(id, answer);
            let sent =
                self.out.lock().map_err(gone).and_then(|mut out| {
                    write_frame(&mut *out, &call_frame(id, request)).map_err(gone)
                });
            let result = sent.and_then(|()| {
                answered
                    .recv_timeout(CALL_TIMEOUT)
                    .map_err(|_| gone("no answer"))
            });
            if let Ok(mut calls) = self.calls.lock() {
                calls.remove(&id);
            }
            result
        }

        /// `ask`, where a refusal and no answer are one failure.
        fn call(&self, request: &Request) -> Result<Value, String> {
            self.ask(request)?
        }

        /// Sends a call whose answer nobody reads (an acknowledgement, a detach), so that nothing waits on the
        /// host for it. The host answers as ever; the answer finds no caller and is dropped.
        fn tell(&self, request: &Request) {
            if self.closed.load(Ordering::SeqCst) {
                return;
            }
            let id = self.next.fetch_add(1, Ordering::Relaxed);
            if let Ok(mut out) = self.out.lock() {
                let _ = write_frame(&mut *out, &call_frame(id, request));
            }
        }
    }

    impl Drop for Host {
        fn drop(&mut self) {
            // the thread that reads the connection holds it too; this ends it
            if let Some(conn) = self.conn.lock().ok().and_then(|mut conn| conn.take()) {
                if let Ok(out) = conn.out.lock() {
                    let _ = out.shutdown(std::net::Shutdown::Both);
                }
            }
        }
    }

    pub(super) struct Host {
        /// The workbench's data folder, where the socket is
        dir: PathBuf,
        on_change: OnChange,
        /// The command that starts the host when none answers
        command: Box<dyn Fn() -> Command + Send + Sync>,
        conn: Mutex<Option<Arc<Conn>>>,
        /// What a host of another version still runs: listed as running, but this app cannot attach to it
        stale: Mutex<Vec<TerminalInfo>>,
        /// What the host held when it last said
        seen: Mutex<Vec<TerminalInfo>>,
        /// What hosts that have gone held when they last said, until `held` hands them over
        lost: Mutex<Vec<TerminalInfo>>,
        /// The host is of another build of this version (the app was updated or rebuilt since the host started)
        /// and still runs clients: it serves them until nothing runs in it, then makes way (`conn`)
        outdated: AtomicBool,
        attaches: AtomicU64,
        /// What the app last said of answering questions (`front`), said again to each host it connects to
        front: Mutex<Option<(bool, Option<String>)>>,
    }

    /// What the host holds, as far as the app can tell.
    pub(super) struct Held {
        /// The host's terminals (those of a host of another version when that is what runs; none without a
        /// host); when a host is there but did not say, those it held when it last did
        pub list: Vec<TerminalInfo>,
        /// Whether `list` is what the host holds now
        pub known: bool,
        /// The terminals of hosts that have gone since they last said: they ended with them
        pub lost: Vec<TerminalInfo>,
    }

    impl Host {
        pub(super) fn new(
            dir: PathBuf,
            on_change: OnChange,
            command: Box<dyn Fn() -> Command + Send + Sync>,
        ) -> Self {
            // which build the app is, read before an update or a rebuild writes its file anew
            build();
            Self {
                dir,
                on_change,
                command,
                conn: Mutex::default(),
                stale: Mutex::default(),
                seen: Mutex::default(),
                lost: Mutex::default(),
                outdated: AtomicBool::default(),
                attaches: AtomicU64::default(),
                front: Mutex::default(),
            }
        }

        fn set_stale(&self, running: Vec<TerminalInfo>) {
            if let Ok(mut stale) = self.stale.lock() {
                *stale = running;
            }
        }

        /// The connection, if there is one now.
        fn live(&self) -> Result<Arc<Conn>, String> {
            self.conn
                .lock()
                .ok()
                .and_then(|conn| conn.clone())
                .filter(|conn| !conn.closed.load(Ordering::SeqCst))
                .ok_or_else(|| say("noTerminal", &[]))
        }

        /// The connection to the host, made if there is none. With `start`, a host is started when none answers.
        /// A host of another version makes way if it runs nothing; if it does, its sessions are kept as `stale`
        /// and the answer is `hostVersion`. A host of this version but another build (the app was updated or
        /// rebuilt since it started) makes way too once it runs nothing, so that what this build fixed is what
        /// runs; while it runs clients it goes on serving them (`outdated`).
        fn conn(&self, start: bool) -> Result<Arc<Conn>, Unreached> {
            let mut slot = self.conn.lock().map_err(silent)?;
            if let Some(conn) = slot
                .as_ref()
                .filter(|conn| !conn.closed.load(Ordering::SeqCst))
            {
                // before a terminal is started in an earlier build's host, it is asked to leave: it refuses
                // while a client runs in it
                let leaves = start
                    && self.outdated.load(Ordering::SeqCst)
                    && conn.call(&Request::Exit).is_ok();
                if !leaves {
                    return Ok(conn.clone());
                }
            }
            // a host that is gone, or leaving: what it held ended with it
            if slot.take().is_some() {
                if let (Ok(mut seen), Ok(mut lost)) = (self.seen.lock(), self.lost.lock()) {
                    lost.append(&mut seen);
                }
            }
            self.outdated.store(false, Ordering::SeqCst);
            let socket = socket_path(&self.dir);
            // a socket's path has a short limit (104 bytes on macOS, 108 on Linux): said here, as the host could
            // only fail without a word
            if socket.as_os_str().len() >= 104 {
                return Err(silent("the data folder's path is too long for a socket"));
            }
            let deadline = Instant::now() + START_TIMEOUT;
            let mut started = false;
            let mut failed = None;
            loop {
                match UnixStream::connect(&socket) {
                    Ok(mut stream) => {
                        stream
                            .set_read_timeout(Some(CALL_TIMEOUT))
                            .map_err(silent)?;
                        match hello(&mut stream) {
                            Ok(host) if host.version == PROTOCOL => {
                                // another build, unless it was started just now from this executable's own file
                                let other =
                                    !started && !build().is_empty() && host.build != build();
                                if !other || !host.running.is_empty() {
                                    stream.set_read_timeout(None).map_err(silent)?;
                                    self.set_stale(Vec::new());
                                    self.outdated.store(other, Ordering::SeqCst);
                                    let conn = Conn::open(stream, self.on_change.clone())
                                        .map_err(silent)?;
                                    if let Some((hold, id)) =
                                        self.front.lock().ok().and_then(|front| front.clone())
                                    {
                                        conn.tell(&Request::Front { hold, id });
                                    }
                                    *slot = Some(conn.clone());
                                    return Ok(conn);
                                }
                                // it runs nothing: it exits, and this build's is started in its place
                                let _ = call_once(&mut stream, 1, &Request::Exit);
                            }
                            Ok(host) if !host.running.is_empty() => {
                                self.set_stale(host.running);
                                return Err(Unreached::OtherVersion);
                            }
                            Ok(_) => {
                                // it runs nothing: it exits, and ours is started in its place
                                self.set_stale(Vec::new());
                                let _ = call_once(&mut stream, 1, &Request::Exit);
                            }
                            // nothing is waited for: a host is there, and what it holds is not known
                            Err(e) if !start => return Err(Unreached::Silent(e)),
                            // a host that was just asked to exit may go before it answers: looked for again
                            Err(e) => failed = Some(e),
                        }
                    }
                    Err(_) if !start => return Err(Unreached::NoHost),
                    Err(_) if !started => {
                        spawn_detached((self.command)()).map_err(silent)?;
                        started = true;
                    }
                    Err(_) => {}
                }
                if Instant::now() >= deadline {
                    return Err(Unreached::Silent(
                        failed.unwrap_or_else(|| gone("no answer")),
                    ));
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        }

        pub(super) fn connect(&self) {
            let _ = self.conn(false);
        }

        pub(super) fn start(
            &self,
            launch: Launch,
            base: Vec<(String, String)>,
            inherited: &[String],
            (cols, rows): (u16, u16),
        ) -> Result<TerminalInfo, String> {
            let answer = self.conn(true)?.call(&Request::Start {
                launch: Box::new(launch),
                base,
                inherited: inherited.to_vec(),
                cols,
                rows,
            })?;
            serde_json::from_value(answer).map_err(gone)
        }

        /// What the host holds (`Held`). A host that is gone holds nothing, and that is known; one that is there
        /// but does not answer (or answers something else) is not taken to hold nothing.
        pub(super) fn held(&self) -> Held {
            let seen = || {
                self.seen
                    .lock()
                    .map(|seen| seen.clone())
                    .unwrap_or_default()
            };
            let (list, known) = match self.conn(false) {
                Ok(conn) => {
                    let said = conn
                        .call(&Request::List)
                        .ok()
                        .and_then(|list| serde_json::from_value::<Vec<TerminalInfo>>(list).ok());
                    match said {
                        Some(list) => {
                            if let Ok(mut seen) = self.seen.lock() {
                                seen.clone_from(&list);
                            }
                            (list, true)
                        }
                        None => (seen(), false),
                    }
                }
                Err(Unreached::NoHost) => (Vec::new(), true),
                Err(Unreached::OtherVersion) => match self.stale.lock() {
                    Ok(stale) => (stale.clone(), true),
                    Err(_) => (Vec::new(), false),
                },
                Err(Unreached::Silent(_)) => (seen(), false),
            };
            let lost = self
                .lost
                .lock()
                .map(|mut lost| std::mem::take(&mut *lost))
                .unwrap_or_default();
            Held { list, known, lost }
        }

        pub(super) fn attach(
            &self,
            id: &str,
            sink: Sink,
            screen_only: bool,
        ) -> Result<u64, String> {
            let conn = self.conn(false)?;
            // told apart from another app's on the same host (one that has not gone yet) by this process's id;
            // small enough for the page to hold as a number
            let number = (u64::from(std::process::id()) << 20)
                | (self.attaches.fetch_add(1, Ordering::Relaxed) & 0xF_FFFF);
            let key = (id.to_string(), number);
            conn.sinks.lock().map_err(gone)?.insert(key.clone(), sink);
            conn.call(&Request::Attach {
                id: key.0.clone(),
                attach: number,
                screen_only,
            })
            .map(|_| number)
            .inspect_err(|_| {
                if let Ok(mut sinks) = conn.sinks.lock() {
                    sinks.remove(&key);
                }
            })
        }

        pub(super) fn detach(&self, id: &str, attach: u64) {
            if let Ok(conn) = self.live() {
                if let Ok(mut sinks) = conn.sinks.lock() {
                    sinks.remove(&(id.to_string(), attach));
                }
                conn.tell(&Request::Detach {
                    id: id.to_string(),
                    attach,
                });
            }
        }

        pub(super) fn ack(&self, id: &str, attach: u64, bytes: usize) {
            if let Ok(conn) = self.live() {
                conn.tell(&Request::Ack {
                    id: id.to_string(),
                    attach,
                    bytes,
                });
            }
        }

        pub(super) fn write(&self, id: &str, data: &[u8]) -> Result<(), String> {
            self.live()?
                .call(&Request::Write {
                    id: id.to_string(),
                    data: base64::engine::general_purpose::STANDARD.encode(data),
                })
                .map(drop)
        }

        pub(super) fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<(), String> {
            self.live()?
                .call(&Request::Resize {
                    id: id.to_string(),
                    cols,
                    rows,
                })
                .map(drop)
        }

        pub(super) fn control(&self, id: &str, control: Control) -> Result<TerminalInfo, String> {
            let answer = self.conn(false)?.call(&Request::Control {
                id: id.to_string(),
                control,
            })?;
            serde_json::from_value(answer).map_err(gone)
        }

        pub(super) fn budget(
            &self,
            id: &str,
            minutes: Option<u64>,
        ) -> Result<TerminalInfo, String> {
            let answer = self.conn(false)?.call(&Request::Budget {
                id: id.to_string(),
                minutes,
            })?;
            serde_json::from_value(answer).map_err(gone)
        }

        /// Hangs up or forgets a terminal. `Ok(Err(_))`: the host does not hold it (none runs, it says so, or one
        /// of another version does not run it), in the words to give if nothing else holds it either; the outer
        /// `Err`: a host is there, and whether it holds the terminal is not known. One of a host of another version
        /// can be ended too, so that the person is never left with sessions they cannot stop.
        pub(super) fn close(&self, id: &str) -> Result<Result<(), String>, String> {
            let request = Request::Close { id: id.to_string() };
            let unreached = match self.conn(false) {
                // the host refuses only what it does not hold
                Ok(conn) => return conn.ask(&request).map(|said| said.map(drop)),
                Err(unreached) => unreached,
            };
            let stale = self
                .stale
                .lock()
                .is_ok_and(|stale| stale.iter().any(|i| i.id == id));
            if stale {
                let mut stream = UnixStream::connect(socket_path(&self.dir)).map_err(gone)?;
                stream.set_read_timeout(Some(CALL_TIMEOUT)).map_err(gone)?;
                return call_once(&mut stream, 1, &request).map(|said| said.map(drop));
            }
            match unreached {
                Unreached::Silent(error) => Err(error),
                absent => Ok(Err(absent.into())),
            }
        }

        /// Kept for the hosts to come, and said to the one that is there. Nothing waits for its answer.
        pub(super) fn front(&self, hold: bool, id: Option<&str>) {
            let id = id.map(str::to_string);
            if let Ok(mut front) = self.front.lock() {
                *front = Some((hold, id.clone()));
            }
            if let Ok(conn) = self.live() {
                conn.tell(&Request::Front { hold, id });
            }
        }

        pub(super) fn answer(&self, id: &str, question: &str, allow: bool) -> Result<(), String> {
            self.live()?
                .call(&Request::Answer {
                    id: id.to_string(),
                    question: question.to_string(),
                    allow,
                })
                .map(drop)
        }

        /// The app quits on purpose.
        pub(super) fn quit(&self) {
            if let Ok(conn) = self.conn(false) {
                let _ = conn.call(&Request::Quit);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::terminal::LaunchSource;
    use super::super::terminal_state::Activity;
    use super::*;

    #[test]
    fn a_terminal_is_resumed_once_at_a_time() {
        let terminals = Terminals::default();
        assert!(terminals.begin_resume("t"));
        assert!(!terminals.begin_resume("t"));
        terminals.end_resume("t");
        assert!(terminals.begin_resume("t"));
    }

    fn record(id: &str, app: &str, started: i64, resumable: bool) -> TerminalInfo {
        TerminalInfo {
            id: id.into(),
            app: app.into(),
            title: "GLM".into(),
            cwd: Some("/work".into()),
            started_at: started,
            activity: Some(Activity::Working),
            session: (app == "claude").then(|| format!("s-{id}")),
            source: resumable.then(|| LaunchSource::Provider {
                provider_id: "glm".into(),
                skip_permissions: false,
                extra_args: None,
            }),
            ..TerminalInfo::default()
        }
    }

    #[test]
    fn resumable_terminals_are_kept_for_the_next_run_and_come_back_ended() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("shoal").join("terminals.json");
        let terminals = Terminals::default();
        terminals.restore(vec![
            record("a", "claude", 1, true),
            record("b", "codex", 2, true),
            // a sign-in or a plain shell: nothing to resume
            record("c", "claude", 3, false),
        ]);
        let kept = kept(&terminals.list());
        assert_eq!(
            kept.iter().map(|i| i.id.as_str()).collect::<Vec<_>>(),
            ["a", "b"]
        );
        save(&path, &kept).unwrap();

        let back = load(&path);
        assert_eq!(back.len(), 2);
        assert!(back
            .iter()
            .all(|i| i.restored && i.ended_at.is_some() && i.activity.is_none()));
        assert_eq!(back[0].session.as_deref(), Some("s-a"));
        let again = Terminals::default();
        again.restore(back);
        again.close("a").unwrap();
        assert_eq!(again.list().len(), 1);
        assert!(!again.runs_clients(), "kept records are of ended terminals");
        assert!(again.close("a").is_err());
        assert!(load(&dir.path().join("missing.json")).is_empty());
    }

    #[test]
    fn a_running_terminal_keeps_its_record_when_more_can_be_resumed_than_are_kept() {
        // the session that has run longest is the oldest of the list
        let running = record("running", "claude", 0, true);
        let ended = (1..=KEEP as i64 + 1).map(|n| TerminalInfo {
            ended_at: Some(n + 1),
            ..record(&format!("ended-{n}"), "claude", n, true)
        });
        let all: Vec<TerminalInfo> = std::iter::once(running).chain(ended).collect();
        let kept = kept(&all);
        assert_eq!(kept.len(), KEEP);
        // what does not fit goes from the ended ones, oldest first
        assert_eq!(kept[0].id, "running");
        assert_eq!(kept[1].id, "ended-3");
        // and were more running than are kept, none of them would go
        let all: Vec<TerminalInfo> = (0..KEEP as i64 + 5)
            .map(|n| record(&format!("r{n}"), "codex", n, true))
            .collect();
        assert_eq!(super::kept(&all).len(), KEEP + 5);
    }

    #[test]
    fn forgetting_a_kept_terminal_deletes_its_recording() {
        let dir = tempfile::tempdir().unwrap();
        let terminals = Terminals::with(
            Backend::Local(Arc::default()),
            Some(dir.path().to_path_buf()),
            Arc::new(|_| {}),
        );
        let file = terminal_record::path(&recordings_dir(dir.path()), "a");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "{}\n").unwrap();
        terminals.restore(vec![record("a", "claude", 1, true)]);
        assert_eq!(terminals.recording("a"), Some(file.clone()));
        assert_eq!(terminals.recording("b"), None);
        terminals.close("a").unwrap();
        assert!(!file.exists());
        assert_eq!(terminals.recording("a"), None);
    }

    /// Makes a file last written `age` seconds ago.
    pub(super) fn aged(file: &Path, age: u64) {
        let at = std::time::SystemTime::now() - std::time::Duration::from_secs(age);
        std::fs::File::options()
            .write(true)
            .open(file)
            .unwrap()
            .set_modified(at)
            .unwrap();
    }

    #[test]
    fn recordings_no_record_points_to_are_deleted_once_they_have_settled() {
        let dir = tempfile::tempdir().unwrap();
        let terminals = Terminals::with(
            Backend::Local(Arc::default()),
            Some(dir.path().to_path_buf()),
            Arc::new(|_| {}),
        );
        let folder = recordings_dir(dir.path());
        std::fs::create_dir_all(&folder).unwrap();
        let cast = |id: &str, age: u64| {
            let file = terminal_record::path(&folder, id);
            std::fs::write(&file, "{}\n").unwrap();
            aged(&file, age);
            file
        };
        let (kept, orphan, fresh) = (cast("a", 3600), cast("b", 3600), cast("c", 5));
        let other = folder.join("notes.txt");
        std::fs::write(&other, "not a recording").unwrap();
        terminals.restore(vec![record("a", "claude", 1, true)]);
        terminals.sweep_recordings();
        assert!(kept.exists(), "its terminal is still listed");
        assert!(!orphan.exists());
        assert!(fresh.exists(), "its terminal may be starting");
        assert!(other.exists());
    }
}

/// The app and a real host process: the test executable itself, started again as the host (`a_host_for_the_tests`).
#[cfg(all(test, unix))]
mod host_tests {
    use std::os::unix::net::{UnixListener, UnixStream};
    use std::path::Path;
    use std::process::Command;
    use std::sync::Mutex;
    use std::time::Duration;

    use super::super::terminal::testing::{
        asker, base, collector, script, text, wait_for, NPM_TEST,
    };
    use super::super::terminal::{load, Change, EndedBy, Launch, LaunchSource, Tier};
    use super::super::terminal_state::{decision, Activity};
    use super::tests::aged;
    use super::wire::{
        build, call_frame, read_frame, socket_path, write_frame, Frame, Hello, Request, PROTOCOL,
    };
    use super::*;

    const HOST_DIR: &str = "SHOAL_TEST_SESSION_HOST_DIR";

    /// Not a test: the host process the tests below start, which leaves 600 ms after it has nothing to do.
    #[test]
    #[ignore = "the session host of the tests below, started by them"]
    fn a_host_for_the_tests() {
        if let Some(dir) = std::env::var_os(HOST_DIR) {
            host::run(Path::new(&dir), Duration::from_millis(600)).unwrap();
        }
    }

    /// The app's terminals for the data folder `dir`, with the test executable as the host.
    fn app(dir: &Path, on_change: OnChange) -> Terminals {
        let (program, data) = (std::env::current_exe().unwrap(), dir.to_path_buf());
        let command = Box::new(move || {
            let mut host = Command::new(&program);
            host.args([
                "--exact",
                "terminal_host::host_tests::a_host_for_the_tests",
                "--ignored",
            ])
            .env(HOST_DIR, &data);
            host
        });
        Terminals::with(
            Backend::Host(Box::new(client::Host::new(
                dir.to_path_buf(),
                on_change.clone(),
                command,
            ))),
            Some(dir.to_path_buf()),
            on_change,
        )
    }

    /// Whatever the test does, the host it started is gone at its end.
    struct StopHost<'a>(&'a Path);

    impl Drop for StopHost<'_> {
        fn drop(&mut self) {
            kill_host(self.0);
        }
    }

    /// Kills the host on this data folder's socket, as a crash or the person would: it cleans up nothing.
    fn kill_host(dir: &Path) {
        let Ok(mut stream) = UnixStream::connect(socket_path(dir)) else {
            return;
        };
        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
        let _ = write_frame(
            &mut stream,
            &call_frame(
                0,
                &Request::Hello {
                    version: PROTOCOL,
                    build: String::new(),
                },
            ),
        );
        let host = read_frame(&mut stream)
            .ok()
            .and_then(|body| serde_json::from_slice::<Frame>(&body).ok());
        if let Some(Frame::Reply { ok, .. }) = host {
            let pid = serde_json::from_value::<Hello>(ok).map_or(0, |h| h.pid);
            if let Some(pid) = i32::try_from(pid).ok().filter(|p| *p > 1) {
                // SAFETY: the pid the host on this test's own socket gave for itself
                unsafe { libc::kill(pid, libc::SIGKILL) };
            }
        }
    }

    #[test]
    fn a_session_outlives_the_app_that_started_it_and_the_next_app_finds_it_running() {
        let dir = tempfile::tempdir().unwrap();
        let _stop = StopHost(dir.path());
        // a Codex that asks for approval once it is told to go on
        let client = script(
            dir.path(),
            r#"stty -echo; printf 'ready'; read line; printf ' got:%s\033]9;Approval requested: ls\007' "$line"; cat"#,
        );
        let first = app(dir.path(), Arc::new(|_| {}));
        assert!(first.list().is_empty(), "no host is started to list");
        assert!(!socket_path(dir.path()).exists());
        let info = first
            .start(
                Launch {
                    app: "codex".into(),
                    title: "Codex".into(),
                    program: client,
                    plain: true,
                    tier: Tier::Claimed,
                    source: Some(LaunchSource::Agent {
                        login: "bo-codex".into(),
                        job: Some("1103-tsp-41".into()),
                    }),
                    ..Launch::default()
                },
                base(),
                &[],
                (80, 24),
            )
            .unwrap();
        assert!(info.recording);
        // whoever can connect can type into the terminals: the socket is this person's alone
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(socket_path(dir.path()))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        let (sink, events) = collector();
        first.attach(&info.id, sink, false).unwrap();
        wait_for(|| text(&events.lock().unwrap()).contains("ready"));
        // the app dies: nothing is hung up
        drop(first);

        let seen = Arc::new(Mutex::new(Vec::new()));
        let into = seen.clone();
        let second = app(
            dir.path(),
            Arc::new(move |change| into.lock().unwrap().push(change)),
        );
        // what the app kept of it in its file comes back as ended, but the host still runs it
        second.restore(vec![TerminalInfo {
            ended_at: Some(1),
            restored: true,
            ..info.clone()
        }]);
        let listed = second.list();
        assert_eq!(listed.len(), 1);
        assert!(listed[0].ended_at.is_none() && !listed[0].restored);
        assert!(second.runs_clients());
        let (sink, events) = collector();
        let attach = second.attach(&info.id, sink, false).unwrap();
        assert!(
            text(&events.lock().unwrap()).contains("ready"),
            "the host kept the screen"
        );
        // a claimed task: watched until the person takes over
        assert_eq!(
            second.write(&info.id, b"on\r").unwrap_err(),
            "shoal.errors.watchOnly"
        );
        let taken = second.control(&info.id, Control::Taken).unwrap();
        assert_eq!(taken.control, Some(Control::Taken));
        second.write(&info.id, b"on\r").unwrap();
        wait_for(|| text(&events.lock().unwrap()).contains("got:on"));
        second.ack(&info.id, attach, 10);
        second.resize(&info.id, 100, 30).unwrap();
        let budgeted = second.budget(&info.id, Some(30)).unwrap();
        assert_eq!(budgeted.deadline, Some(info.started_at + 1_800_000));
        // what the client does reaches the app that is there now
        wait_for(|| {
            seen.lock()
                .unwrap()
                .iter()
                .any(|c| matches!(c, Change::Waiting(i) if i.id == info.id))
        });
        assert_eq!(second.list()[0].activity, Some(Activity::Waiting));

        // the recording is the host's: what was printed, never what was typed
        let cast = std::fs::read_to_string(second.recording(&info.id).unwrap()).unwrap();
        assert!(cast.contains("ready") && cast.contains(r#""r","100x30""#));
        assert!(cast.contains(r#""m","taken over""#) && !cast.contains(r#""i""#));

        // the app quits on purpose: a claimed task goes on; ended by the person, the host leaves once nothing is
        // left to do
        second.close_all();
        std::thread::sleep(Duration::from_millis(300));
        assert!(second.list()[0].ended_at.is_none());
        second.close(&info.id).unwrap();
        wait_for(|| second.list()[0].ended_at.is_some());
        assert_eq!(second.list()[0].ended_by, Some(EndedBy::Person));
        second.close(&info.id).unwrap();
        assert!(second.list().is_empty());
        assert_eq!(second.recording(&info.id), None);
        drop(second);
        wait_for(|| UnixStream::connect(socket_path(dir.path())).is_err());
        assert!(!socket_path(dir.path()).exists());
    }

    #[test]
    fn a_question_is_answered_through_the_host_and_is_the_terminal_s_once_no_app_is_left() {
        let dir = tempfile::tempdir().unwrap();
        let _stop = StopHost(dir.path());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let into = seen.clone();
        let first = app(
            dir.path(),
            Arc::new(move |change| into.lock().unwrap().push(change)),
        );
        // said before there is a host: kept, and said to the one a launch starts
        first.front(true, None);
        let of = |app: &Terminals, id: &str| app.list().into_iter().find(|i| i.id == id).unwrap();
        let start = |name: &str| {
            let folder = dir.path().join(name);
            std::fs::create_dir(&folder).unwrap();
            let (launch, go, out) = asker(&folder, NPM_TEST);
            let info = first.start(launch, base(), &[], (80, 24)).unwrap();
            std::fs::write(go, "").unwrap();
            wait_for(|| of(&first, &info.id).asking.is_some());
            (info, out)
        };

        let (info, out) = start("a");
        let asking = of(&first, &info.id).asking.unwrap();
        assert_eq!(
            (asking.tool.as_str(), asking.what.as_str()),
            ("Bash", "npm test")
        );
        // the app is told what is asked along with the wait, to put it on the notification
        wait_for(|| {
            seen.lock().unwrap().iter().any(
                |c| matches!(c, Change::Waiting(i) if i.id == info.id && i.asking.as_ref() == Some(&asking)),
            )
        });
        first.answer(&info.id, &asking.id, true).unwrap();
        wait_for(|| out.exists());
        let printed: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&out).unwrap()).unwrap();
        assert_eq!(printed, decision(true));
        assert_eq!(of(&first, &info.id).asking, None);
        assert_eq!(
            first.answer(&info.id, &asking.id, true).unwrap_err(),
            "shoal.errors.noQuestion"
        );

        // the person opens another one's session: the app says so, and the host lets its question go
        let (opened, out) = start("b");
        first.front(true, Some(&opened.id));
        wait_for(|| out.exists());
        assert_eq!(std::fs::read_to_string(&out).unwrap(), "");
        assert_eq!(of(&first, &opened.id).asking, None);

        // the app dies while a question is held: with nobody left to answer, it is asked in the terminal
        first.front(true, None);
        let (left, out) = start("c");
        drop(first);
        wait_for(|| out.exists());
        assert_eq!(std::fs::read_to_string(&out).unwrap(), "");
        let second = app(dir.path(), Arc::new(|_| {}));
        let after = of(&second, &left.id);
        assert_eq!(
            (after.asking, after.activity),
            (None, Some(Activity::Waiting))
        );
        for id in [&info.id, &opened.id, &left.id] {
            second.close(id).unwrap();
        }
    }

    #[test]
    fn a_host_from_before_questions_were_held_refuses_the_new_calls_and_serves_on() {
        let dir = tempfile::tempdir().unwrap();
        let _stop = StopHost(dir.path());
        let old = TerminalInfo {
            id: "old".into(),
            app: "claude".into(),
            started_at: 1,
            activity: Some(Activity::Waiting),
            ..TerminalInfo::default()
        };
        // this version of the exchange, from a build that knows neither `front` nor `answer`
        let asked = other_host(dir.path(), PROTOCOL, vec![old.clone()]);
        let terminals = app(dir.path(), Arc::new(|_| {}));
        terminals.front(true, Some("old"));
        // it was told, refused what it does not know, and still lists, holds no question, and ends its session
        assert_eq!(terminals.list(), vec![old]);
        terminals.front(true, None);
        wait_for(|| {
            asked
                .lock()
                .unwrap()
                .iter()
                .filter(|op| *op == "front")
                .count()
                == 2
        });
        assert_eq!(
            terminals.answer("old", "any", true).unwrap_err(),
            "shoal.errors.hostVersion"
        );
        assert_eq!(terminals.list()[0].asking, None);
        terminals.close("old").unwrap();
        assert!(terminals.list().is_empty());
    }

    /// A host that is not this build's, of the version it says: it says hello (and no build, as one from before
    /// builds were told), lists what runs, ends a session when asked, and exits when asked while nothing runs.
    /// It starts nothing. Returns what it was asked.
    fn other_host(dir: &Path, version: u32, running: Vec<TerminalInfo>) -> Arc<Mutex<Vec<String>>> {
        std::fs::create_dir_all(dir).unwrap();
        let socket = socket_path(dir);
        let listener = UnixListener::bind(&socket).unwrap();
        let asked = Arc::new(Mutex::new(Vec::new()));
        let (log, running) = (asked.clone(), Mutex::new(running));
        std::thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                while let Ok(body) = read_frame(&mut stream) {
                    let call: serde_json::Value = serde_json::from_slice(&body).unwrap();
                    let op = call["op"].as_str().unwrap_or_default().to_string();
                    log.lock().unwrap().push(op.clone());
                    let (ok, error) = match op.as_str() {
                        "hello" => (
                            serde_json::json!({ "version": version, "running": *running.lock().unwrap() }),
                            None,
                        ),
                        "list" => (serde_json::json!(*running.lock().unwrap()), None),
                        "exit" if !running.lock().unwrap().is_empty() => (
                            serde_json::Value::Null,
                            Some("shoal.errors.stillRunning".to_string()),
                        ),
                        "close" => {
                            running
                                .lock()
                                .unwrap()
                                .retain(|i| i.id != call["id"].as_str().unwrap_or_default());
                            (serde_json::Value::Null, None)
                        }
                        "exit" => (serde_json::Value::Null, None),
                        _ => (
                            serde_json::Value::Null,
                            Some("shoal.errors.hostVersion".to_string()),
                        ),
                    };
                    let call = call["call"].as_u64().unwrap();
                    let exits = op == "exit" && error.is_none();
                    write_frame(&mut stream, &Frame::Reply { call, ok, error }).unwrap();
                    if exits {
                        std::fs::remove_file(&socket).unwrap();
                        return;
                    }
                }
            }
        });
        asked
    }

    #[test]
    fn a_host_of_another_version_keeps_its_sessions_listed_until_they_end_then_makes_way() {
        let dir = tempfile::tempdir().unwrap();
        let _stop = StopHost(dir.path());
        let old = TerminalInfo {
            id: "old".into(),
            app: "claude".into(),
            started_at: 1,
            ..TerminalInfo::default()
        };
        let asked = other_host(dir.path(), 0, vec![old.clone()]);
        let terminals = app(dir.path(), Arc::new(|_| {}));
        let launch = || Launch {
            app: "shell".into(),
            program: "cat".into(),
            ..Launch::default()
        };

        // listed as running, but not this app's to attach to or to add to
        assert_eq!(terminals.list(), vec![old]);
        let (sink, _) = collector();
        assert_eq!(
            terminals.attach("old", sink, false).unwrap_err(),
            "shoal.errors.hostVersion"
        );
        assert_eq!(
            terminals
                .start(launch(), base(), &[], (80, 24))
                .unwrap_err(),
            "shoal.errors.hostVersion"
        );
        assert!(!asked.lock().unwrap().contains(&"exit".to_string()));
        // it can be ended; with nothing left running the old host is asked to exit, and a new one starts
        terminals.close("old").unwrap();
        assert!(asked.lock().unwrap().contains(&"close".to_string()));
        let info = terminals.start(launch(), base(), &[], (80, 24)).unwrap();
        assert!(asked.lock().unwrap().contains(&"exit".to_string()));
        assert_eq!(terminals.list().len(), 1);
        terminals.close(&info.id).unwrap();
        wait_for(|| terminals.list()[0].ended_at.is_some());
    }

    #[test]
    fn a_host_of_another_build_serves_its_sessions_then_makes_way_for_this_build_s() {
        let dir = tempfile::tempdir().unwrap();
        let _stop = StopHost(dir.path());
        let old = TerminalInfo {
            id: "old".into(),
            app: "claude".into(),
            started_at: 1,
            ..TerminalInfo::default()
        };
        // this version, started before the app was updated: it says no build
        let asked = other_host(dir.path(), PROTOCOL, vec![old.clone()]);
        let terminals = app(dir.path(), Arc::new(|_| {}));
        let launch = || Launch {
            app: "shell".into(),
            program: "cat".into(),
            ..Launch::default()
        };
        // its session is not stranded: it is this app's to list and to end
        assert_eq!(terminals.list(), vec![old]);
        assert!(terminals.runs_clients());
        // before a terminal is started in it, it is asked to leave; it refuses while its client runs, and goes
        // on serving (this stand-in starts nothing)
        assert!(terminals.start(launch(), base(), &[], (80, 24)).is_err());
        assert_eq!(
            *asked.lock().unwrap(),
            ["hello", "list", "list", "exit", "start"]
        );
        // once nothing runs in it, it leaves, and the next terminal runs in this build's host
        terminals.close("old").unwrap();
        let info = terminals.start(launch(), base(), &[], (80, 24)).unwrap();
        assert_eq!(asked.lock().unwrap().last().unwrap(), "exit");
        let listed = terminals.list();
        // what the old host held ended with it, and is kept to be resumed
        assert!(listed
            .iter()
            .any(|i| i.id == "old" && i.restored && i.ended_at.is_some()));
        assert!(listed
            .iter()
            .any(|i| i.id == info.id && i.ended_at.is_none()));
        terminals.close(&info.id).unwrap();

        // an app that starts while such a host runs nothing: it is asked to exit at once, for no terminal
        let other = tempfile::tempdir().unwrap();
        let asked = other_host(other.path(), PROTOCOL, Vec::new());
        assert!(app(other.path(), Arc::new(|_| {})).list().is_empty());
        assert_eq!(*asked.lock().unwrap(), ["hello", "exit"]);
        assert!(!socket_path(other.path()).exists());
    }

    #[test]
    fn the_terminals_of_a_host_that_is_gone_are_kept_as_ended_to_be_resumed() {
        let dir = tempfile::tempdir().unwrap();
        let _stop = StopHost(dir.path());
        let file = dir.path().join("terminals.json");
        let terminals = app(dir.path(), Arc::new(|_| {}));
        let info = terminals
            .start(
                Launch {
                    app: "codex".into(),
                    title: "Codex".into(),
                    program: "cat".into(),
                    plain: true,
                    tier: Tier::Claimed,
                    source: Some(LaunchSource::Agent {
                        login: "bo-codex".into(),
                        job: Some("1103-tsp-41".into()),
                    }),
                    ..Launch::default()
                },
                base(),
                &[],
                (80, 24),
            )
            .unwrap();
        assert!(terminals.runs_clients());
        terminals.keep();
        let cast = terminals.recording(&info.id).unwrap();

        // the host is killed, and its clients with it
        kill_host(dir.path());
        wait_for(|| {
            terminals
                .list()
                .first()
                .is_some_and(|i| i.ended_at.is_some())
        });
        let listed = terminals.list();
        assert_eq!(listed.len(), 1);
        assert!(listed[0].id == info.id && listed[0].restored);
        assert!(!terminals.runs_clients());
        // it is still what is kept for the next run, so it can be resumed; and its recording is no orphan
        terminals.keep();
        let kept = load(&file);
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].id, info.id);
        aged(&cast, 3600);
        terminals.sweep_recordings();
        assert!(cast.exists());
    }

    #[test]
    fn a_host_that_is_there_but_does_not_answer_is_not_taken_to_hold_nothing() {
        let dir = tempfile::tempdir().unwrap();
        // this build's host, as far as hello goes; any call after it is dropped without an answer
        let listener = UnixListener::bind(socket_path(dir.path())).unwrap();
        std::thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                let Ok(body) = read_frame(&mut stream) else {
                    continue;
                };
                let call: serde_json::Value = serde_json::from_slice(&body).unwrap();
                let hello = Frame::Reply {
                    call: call["call"].as_u64().unwrap(),
                    ok: serde_json::json!({ "version": PROTOCOL, "build": build() }),
                    error: None,
                };
                write_frame(&mut stream, &hello).unwrap();
                let _ = read_frame(&mut stream);
            }
        });
        let terminals = app(dir.path(), Arc::new(|_| {}));
        // a record of an earlier run, which that host may still be running, and its recording
        terminals.restore(vec![TerminalInfo {
            id: "a".into(),
            app: "codex".into(),
            started_at: 1,
            ended_at: Some(2),
            restored: true,
            source: Some(LaunchSource::Agent {
                login: "bo-codex".into(),
                job: None,
            }),
            ..TerminalInfo::default()
        }]);
        let folder = recordings_dir(dir.path());
        std::fs::create_dir_all(&folder).unwrap();
        let cast = |id: &str| {
            let file = terminal_record::path(&folder, id);
            std::fs::write(&file, "{}\n").unwrap();
            aged(&file, 3600);
            file
        };
        let (kept, unlisted) = (cast("a"), cast("b"));
        let file = dir.path().join("terminals.json");

        // clients may be running; what was kept before is not written over; no recording is an orphan yet
        assert!(terminals.runs_clients());
        terminals.keep();
        assert!(!file.exists());
        terminals.sweep_recordings();
        assert!(kept.exists() && unlisted.exists());
        // and the record is not forgotten, nor its recording deleted, on the word of a host that said nothing
        let error = terminals.close("a").unwrap_err();
        assert!(error.starts_with("shoal.errors.terminalHost"), "{error}");
        assert_eq!(terminals.list().len(), 1);
        assert!(kept.exists());
    }

    #[test]
    fn the_executable_is_the_host_only_when_its_first_argument_says_so() {
        let asked = |args: &[&str]| host::asked_for(args.iter().map(Into::into));
        assert_eq!(
            asked(&[host::FLAG, "/Users/me/.shoal-workbench"]),
            Some(Some("/Users/me/.shoal-workbench".into()))
        );
        assert_eq!(asked(&[host::FLAG]), Some(None));
        assert_eq!(asked(&[]), None);
        assert_eq!(asked(&["shoal://v1/send?site=x", host::FLAG]), None);
    }

    #[test]
    fn frames_carry_their_length_and_a_call_its_id() {
        let mut sent = Vec::new();
        write_frame(&mut sent, &call_frame(7, &Request::List)).unwrap();
        assert_eq!(sent[..4], [0, 0, 0, sent.len() as u8 - 4]);
        let body = read_frame(&mut sent.as_slice()).unwrap();
        let call: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(call, serde_json::json!({ "op": "list", "call": 7 }));
        // a request's own id is the terminal's, beside the call's number
        let close = call_frame(8, &Request::Close { id: "t1".into() });
        assert_eq!(
            close,
            serde_json::json!({ "op": "close", "id": "t1", "call": 8 })
        );
        assert!(matches!(serde_json::from_value(call), Ok(Request::List)));
        // a length no frame has is refused before anything is read for it
        assert!(read_frame(&mut [0xff, 0xff, 0xff, 0xff, 1].as_slice()).is_err());
    }

    #[test]
    fn the_host_is_started_in_a_session_of_its_own_without_the_app_s_open_files() {
        let dir = tempfile::tempdir().unwrap();
        // an open file of the app's that would be passed on: not marked to close when a program is started. Its
        // number is above those a shell saves its own descriptors at (10 and up): one of those read as passed on
        // SAFETY: duplicates this process's standard input, and the copy is closed below
        let open = unsafe { libc::fcntl(0, libc::F_DUPFD, 100) };
        assert!(open >= 100);
        let out = dir.path().join("out");
        let mut program = Command::new("/bin/sh");
        program.arg("-c").arg(format!(
            "if (: >&{open}) 2>/dev/null; then echo passed-on; else echo closed; fi > {0}.part; mv {0}.part {0}; sleep 30",
            out.display()
        ));
        let pid = client::spawn_detached(program).unwrap() as i32;
        wait_for(|| out.exists());
        // SAFETY: the pid of the process started just above, which sleeps; it is killed here
        let (session, ours) = unsafe { (libc::getsid(pid), libc::getsid(0)) };
        unsafe {
            libc::kill(pid, libc::SIGKILL);
            libc::close(open);
        }
        assert_eq!(std::fs::read_to_string(&out).unwrap().trim(), "closed");
        assert_eq!(session, pid, "it leads a session of its own");
        assert_ne!(session, ours);
    }
}
