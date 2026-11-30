//! Awake while a task from the site is at work. While the client of any claimed task in the app's terminals works,
//! the computer is kept from idle sleep, and not a moment longer. On macOS the system's own `caffeinate -i` holds
//! it: a child of the app that also watches the app (`-w`), so it ends with the last such task, with the switch in
//! Settings › General, and with the app however the app ends. The display still sleeps, and so does a laptop whose
//! lid is closed. On Linux and Windows nothing is held.

use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{channel, RecvTimeoutError};
use std::sync::Mutex;
use std::time::Duration;

use shoal_core::terminal::{TerminalInfo, Terminals, Tier};
use shoal_core::terminal_state::Activity;
use tauri::{AppHandle, Listener, Manager};

/// What `commands::terminals` sends when a terminal starts, ends, or its client's activity changes.
const TERMINALS_CHANGED: &str = "shoal-terminals-changed";

/// How soon the switch in Settings is followed when no terminal changes meanwhile.
const LOOK_AGAIN: Duration = Duration::from_secs(5);

/// The program that holds the computer awake, while it is held.
static HELD: Mutex<Option<Child>> = Mutex::new(None);

/// Whether the computer is to be held awake now: the person lets it (`on`), and the client of a claimed task runs
/// and is at work. A client that has not said what it does (one that never does, or one just started) is at work
/// until it says otherwise or ends; one that waits for its person, or is done, is not.
fn wanted(on: bool, terminals: &[TerminalInfo]) -> bool {
    let at_work = |t: &TerminalInfo| {
        t.tier == Tier::Claimed
            && t.ended_at.is_none()
            && matches!(t.activity, None | Some(Activity::Working))
    };
    on && terminals.iter().any(at_work)
}

/// What holds a system awake, as a program and its words: on macOS `caffeinate`, which keeps the computer from idle
/// sleep for as long as it runs and ends when the app (`pid`) does. None where nothing does (Linux, Windows).
fn holder(os: &str, pid: u32) -> Option<(&'static str, Vec<String>)> {
    let words = vec!["-i".to_string(), "-w".to_string(), pid.to_string()];
    (os == "macos").then_some(("/usr/bin/caffeinate", words))
}

/// Holds the computer awake, or lets it go: told the same twice, it does nothing the second time. A holder that
/// ended by itself is started again when it is still wanted.
fn hold(want: bool) {
    let mut held = HELD.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(child) = held.as_mut() {
        if !matches!(child.try_wait(), Ok(None)) {
            *held = None;
        }
    }
    match (want, held.as_mut()) {
        (true, None) => {
            let Some((program, words)) = holder(std::env::consts::OS, std::process::id()) else {
                return;
            };
            let started = Command::new(program)
                .args(words)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn();
            match started {
                Ok(child) => *held = Some(child),
                Err(e) => log::warn!("could not keep the computer awake: {e}"),
            }
        }
        (false, Some(child)) => {
            let _ = child.kill();
            let _ = child.wait();
            *held = None;
        }
        _ => {}
    }
}

/// At start, after the terminals: from now on the computer is held awake while a claimed task works. Each change in
/// the terminals is followed at once, the switch in Settings within a few seconds.
pub fn setup(app: &AppHandle) {
    if holder(std::env::consts::OS, 0).is_none() {
        return;
    }
    let (tell, told) = channel::<()>();
    app.listen(TERMINALS_CHANGED, move |_| {
        let _ = tell.send(());
    });
    let app = app.clone();
    std::thread::spawn(move || loop {
        if told.recv_timeout(LOOK_AGAIN) == Err(RecvTimeoutError::Disconnected) {
            break;
        }
        let terminals = app.try_state::<Terminals>().map(|t| t.list());
        hold(wanted(
            shoal_base::settings::keep_awake(),
            &terminals.unwrap_or_default(),
        ));
    });
}

/// When the app quits: the computer is let go. (An app that dies lets it go too: the holder watches it.)
pub fn before_exit() {
    hold(false);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn terminal(tier: Tier, activity: Option<Activity>, ended: bool) -> TerminalInfo {
        TerminalInfo {
            tier,
            activity,
            ended_at: ended.then_some(1),
            ..TerminalInfo::default()
        }
    }

    #[test]
    fn the_computer_is_held_awake_only_while_a_claimed_task_s_client_is_at_work() {
        use Activity::{Done, Failed, Waiting, Working};
        let claimed = |activity| terminal(Tier::Claimed, activity, false);
        let own = |activity| terminal(Tier::Own, activity, false);

        assert!(!wanted(true, &[]));
        // a claimed task at work, among whatever else runs
        assert!(wanted(true, &[claimed(Some(Working))]));
        assert!(wanted(
            true,
            &[
                own(Some(Done)),
                claimed(Some(Waiting)),
                claimed(Some(Working))
            ]
        ));
        // a client that has not said what it does is at work until it says otherwise
        assert!(wanted(true, &[claimed(None)]));
        // one that waits for its person, is done or failed, lets the computer sleep
        for idle in [Waiting, Done, Failed] {
            assert!(!wanted(true, &[claimed(Some(idle))]), "{idle:?}");
        }
        // the person's own sessions never hold it, whatever they do
        assert!(!wanted(true, &[own(Some(Working)), own(None)]));
        // a task that ended does not, even one that ended mid-work
        assert!(!wanted(
            true,
            &[
                terminal(Tier::Claimed, Some(Working), true),
                terminal(Tier::Claimed, None, true)
            ]
        ));
        // the switch off: never
        assert!(!wanted(false, &[claimed(Some(Working)), claimed(None)]));
    }

    #[test]
    fn macos_is_held_by_caffeinate_watching_the_app_and_other_systems_by_nothing() {
        assert_eq!(
            holder("macos", 4242),
            Some((
                "/usr/bin/caffeinate",
                vec!["-i".to_string(), "-w".to_string(), "4242".to_string()]
            ))
        );
        assert_eq!(holder("linux", 4242), None);
        assert_eq!(holder("windows", 4242), None);
    }

    /// The real holder, started and ended: this test's own child, and the only test that holds.
    #[cfg(target_os = "macos")]
    #[test]
    fn the_holder_is_one_child_started_once_and_ended_when_let_go() {
        let pid = || {
            let held = HELD.lock().unwrap();
            held.as_ref().map(|child| child.id() as libc::pid_t)
        };
        // SAFETY: signal 0 sends nothing; it asks whether the process is there
        let runs = |pid: libc::pid_t| unsafe { libc::kill(pid, 0) } == 0;
        let name = |pid: libc::pid_t| {
            let ps = Command::new("/bin/ps")
                .args(["-o", "command=", "-p", &pid.to_string()])
                .output()
                .unwrap();
            String::from_utf8_lossy(&ps.stdout).trim().to_string()
        };

        hold(false);
        assert_eq!(pid(), None);
        hold(true);
        let first = pid().expect("held");
        assert!(runs(first));
        assert_eq!(
            name(first),
            format!("/usr/bin/caffeinate -i -w {}", std::process::id())
        );
        // told again, the same one holds
        hold(true);
        assert_eq!(pid(), Some(first));
        // one that was ended from outside is replaced while it is still wanted
        // SAFETY: the process is this test's own child, started above
        unsafe { libc::kill(first, libc::SIGTERM) };
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while HELD
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .try_wait()
            .unwrap()
            .is_none()
            && std::time::Instant::now() < deadline
        {
            std::thread::sleep(Duration::from_millis(20));
        }
        hold(true);
        let second = pid().expect("held again");
        assert_ne!(second, first);
        assert!(runs(second));
        // let go: the child is ended and reaped
        hold(false);
        assert_eq!(pid(), None);
        assert!(!runs(second));
    }
}
