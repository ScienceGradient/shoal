//! Progress of an install, upgrade or uninstall, told to the page as it happens.
//!
//! Every write runs one at a time under a global lock (see `ToolLifecycleCoordinator`), so a slow upgrade keeps the
//! others waiting, and the install scripts run silently. Without these events the page only spins, and nobody can
//! tell "downloading a 100 MB package" from "waiting behind another one" from "stuck".

use once_cell::sync::Lazy;
use regex::Regex;
use serde::Serialize;
use std::io::Read;
use std::process::{Command, Output, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub(super) const TOOL_LIFECYCLE_PROGRESS_EVENT: &str = "tool-lifecycle-progress";

/// The most characters kept of one line of output: the page shows a single line.
const MAX_LINE_CHARS: usize = 200;
/// The shortest time between two lines sent: a progress bar drawn with `\r` prints dozens of lines a second.
const OUTPUT_THROTTLE: Duration = Duration::from_millis(150);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum ToolLifecycleStage {
    /// Another tool is being installed or upgraded first
    Queued,
    /// It is this one's turn: its command has started
    Running,
    /// The command's latest line of output
    Output,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ToolLifecycleProgressPayload {
    pub tools: Vec<String>,
    pub stage: ToolLifecycleStage,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<String>,
}

type Sink = Arc<dyn Fn(ToolLifecycleProgressPayload) + Send + Sync>;

/// Sends progress events for the tools of one operation. Cheap to clone: one copy goes to the queue notice, one to
/// the operation.
#[derive(Clone)]
pub(super) struct ToolLifecycleProgress {
    tools: Vec<String>,
    sink: Sink,
}

impl ToolLifecycleProgress {
    pub fn from_emit(emit: shoal_base::Emit, tools: &[&str]) -> Self {
        Self::with_sink(
            tools,
            Arc::new(move |payload| {
                match payload.stage {
                    ToolLifecycleStage::Queued => {
                        log::info!(
                            "[tool-lifecycle] {:?} queued behind another write",
                            payload.tools
                        )
                    }
                    ToolLifecycleStage::Running => {
                        log::info!("[tool-lifecycle] {:?} started", payload.tools)
                    }
                    ToolLifecycleStage::Output => {}
                }
                match serde_json::to_value(&payload) {
                    Ok(payload) => emit(TOOL_LIFECYCLE_PROGRESS_EVENT, payload),
                    Err(e) => log::debug!("could not send the tool's progress: {e}"),
                }
            }),
        )
    }

    pub fn with_sink(tools: &[&str], sink: Sink) -> Self {
        Self {
            tools: tools.iter().map(|tool| tool.to_string()).collect(),
            sink,
        }
    }

    /// For tests: reports nothing.
    #[cfg(all(test, target_os = "windows"))]
    pub fn noop() -> Self {
        Self::with_sink(&[], Arc::new(|_| {}))
    }

    fn send(&self, stage: ToolLifecycleStage, line: Option<String>) {
        (self.sink)(ToolLifecycleProgressPayload {
            tools: self.tools.clone(),
            stage,
            line,
        });
    }

    pub fn queued(&self) {
        self.send(ToolLifecycleStage::Queued, None);
    }

    pub fn running(&self) {
        self.send(ToolLifecycleStage::Running, None);
    }

    pub fn output(&self, line: String) {
        self.send(ToolLifecycleStage::Output, Some(line));
    }
}

/// Runs to the end and collects stdout and stderr as `Command::output()` does, while each cleaned line (ended by
/// `\n` or `\r`) goes to `progress`, throttled.
pub(super) fn run_with_progress(
    mut command: Command,
    progress: &ToolLifecycleProgress,
) -> std::io::Result<Output> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command.spawn()?;
    let throttle = Arc::new(LineThrottle::new(OUTPUT_THROTTLE));
    let readers = [
        child
            .stdout
            .take()
            .map(|pipe| Box::new(pipe) as Box<dyn Read + Send>),
        child
            .stderr
            .take()
            .map(|pipe| Box::new(pipe) as Box<dyn Read + Send>),
    ]
    .map(|pipe| {
        pipe.map(|pipe| {
            let progress = progress.clone();
            let throttle = throttle.clone();
            std::thread::spawn(move || read_lines(pipe, &progress, &throttle))
        })
    });
    let status = child.wait()?;
    let [stdout, stderr] = readers.map(|reader| {
        reader
            .and_then(|handle| handle.join().ok())
            .unwrap_or_default()
    });
    // The last line may still be held back by the throttle: send it before the command is done, so the page stops
    // on what was really said last.
    throttle.flush(progress);
    Ok(Output {
        status,
        stdout,
        stderr,
    })
}

/// Reads the pipe to its end and returns every byte (a failure's detail is made from them), reporting line by line.
fn read_lines(
    mut pipe: Box<dyn Read + Send>,
    progress: &ToolLifecycleProgress,
    throttle: &LineThrottle,
) -> Vec<u8> {
    let mut all = Vec::new();
    let mut pending = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        let read = match pipe.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(read) => read,
        };
        all.extend_from_slice(&chunk[..read]);
        for &byte in &chunk[..read] {
            if byte == b'\n' || byte == b'\r' {
                offer_line(&pending, progress, throttle);
                pending.clear();
            } else {
                pending.push(byte);
            }
        }
    }
    offer_line(&pending, progress, throttle);
    all
}

fn offer_line(bytes: &[u8], progress: &ToolLifecycleProgress, throttle: &LineThrottle) {
    if bytes.is_empty() {
        return;
    }
    if let Some(line) = clean_progress_line(&super::decode_command_output(bytes)) {
        throttle.offer(line, progress);
    }
}

/// Without terminal control sequences and invisible characters, cut when too long; `None` for a line with no letter
/// or digit (an empty line, a line of box drawing).
///
/// A spinner is not always drawn with `\r`: some installers (OpenCode's) redraw in place with "cursor to column 1"
/// or "erase line" sequences, so every frame lands in one "line". What follows the last such sequence is what the
/// screen ends up showing, so the last segment with something in it is taken.
pub(super) fn clean_progress_line(raw: &str) -> Option<String> {
    static REDRAW: Lazy<Regex> = Lazy::new(|| {
        // Cursor up / back / next line / to a position, and erase display / erase line
        Regex::new(r"\x1b\[[0-?]*[ -/]*[ADEFGHJKf]").expect("valid regex")
    });
    REDRAW
        .split(raw)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .find_map(clean_segment)
}

fn clean_segment(raw: &str) -> Option<String> {
    static ESCAPES: Lazy<Regex> = Lazy::new(|| {
        // CSI (colours, cursor moves) and OSC (window title, hyperlinks) sequences
        Regex::new(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]")
            .expect("valid regex")
    });
    let stripped = ESCAPES.replace_all(raw, "");
    let visible: String = stripped
        .chars()
        .map(|c| if c == '\t' { ' ' } else { c })
        .filter(|c| !c.is_control())
        .collect();
    let line = visible.trim();
    if !line.chars().any(char::is_alphanumeric) {
        return None;
    }
    if line.chars().count() <= MAX_LINE_CHARS {
        return Some(line.to_string());
    }
    let mut truncated: String = line.chars().take(MAX_LINE_CHARS).collect();
    truncated.push('…');
    Some(truncated)
}

/// A line that comes within the interval is kept as the latest one, and sent with the next line let through or
/// when the command ends.
struct LineThrottle {
    interval: Duration,
    state: Mutex<ThrottleState>,
}

struct ThrottleState {
    last_sent: Option<Instant>,
    held: Option<String>,
}

impl LineThrottle {
    fn new(interval: Duration) -> Self {
        Self {
            interval,
            state: Mutex::new(ThrottleState {
                last_sent: None,
                held: None,
            }),
        }
    }

    fn offer(&self, line: String, progress: &ToolLifecycleProgress) {
        let send_now = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let due = state
                .last_sent
                .is_none_or(|sent| sent.elapsed() >= self.interval);
            if due {
                state.last_sent = Some(Instant::now());
                state.held = None;
            } else {
                state.held = Some(line.clone());
            }
            due
        };
        if send_now {
            progress.output(line);
        }
    }

    fn flush(&self, progress: &ToolLifecycleProgress) {
        let held = self
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .held
            .take();
        if let Some(line) = held {
            progress.output(line);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn recording(
        tools: &[&str],
    ) -> (
        ToolLifecycleProgress,
        Arc<Mutex<Vec<ToolLifecycleProgressPayload>>>,
    ) {
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink_events = events.clone();
        let progress = ToolLifecycleProgress::with_sink(
            tools,
            Arc::new(move |payload| sink_events.lock().unwrap().push(payload)),
        );
        (progress, events)
    }

    #[test]
    fn from_app_emits_events_listeners_receive() {
        let received = Arc::new(Mutex::new(Vec::new()));
        let sink = received.clone();
        let emit: shoal_base::Emit = Arc::new(move |event, payload| {
            assert_eq!(event, TOOL_LIFECYCLE_PROGRESS_EVENT);
            sink.lock().unwrap().push(payload.to_string());
        });
        let progress = ToolLifecycleProgress::from_emit(emit, &["gemini"]);
        progress.queued();
        progress.running();
        progress.output("added 1 package".into());
        let received = received.lock().unwrap();
        assert_eq!(
            *received,
            [
                r#"{"tools":["gemini"],"stage":"queued"}"#,
                r#"{"tools":["gemini"],"stage":"running"}"#,
                r#"{"tools":["gemini"],"stage":"output","line":"added 1 package"}"#,
            ]
        );
    }

    #[test]
    fn clean_progress_line_strips_escapes_and_truncates() {
        assert_eq!(
            clean_progress_line("\x1b[1;32m==>\x1b[0m [4/5] Installing\t pkg  "),
            Some("==> [4/5] Installing  pkg".to_string())
        );
        assert_eq!(
            clean_progress_line("\x1b]0;title\x07\x1b[2K   "),
            None,
            "a line of control sequences alone is not output"
        );
        // A spinner redrawn in place with cursor sequences leaves its last frame; a trailing erase-line does not
        // swallow what came before it
        assert_eq!(
            clean_progress_line(
                "\x1b[?25l◒  Upgrading\x1b[999D\x1b[J◐  Upgrading\x1b[1G\x1b[2K◓  Upgrading\x1b[2K"
            ),
            Some("◓  Upgrading".to_string())
        );
        assert_eq!(
            clean_progress_line("│"),
            None,
            "box drawing alone is not output"
        );
        assert_eq!(clean_progress_line("└  Done"), Some("└  Done".to_string()));
        let long = "下".repeat(MAX_LINE_CHARS + 10);
        let cleaned = clean_progress_line(&long).unwrap();
        assert_eq!(cleaned.chars().count(), MAX_LINE_CHARS + 1);
        assert!(cleaned.ends_with('…'));
    }

    #[test]
    fn progress_payload_serializes_for_frontend() {
        let payload = ToolLifecycleProgressPayload {
            tools: vec!["mcode".into()],
            stage: ToolLifecycleStage::Queued,
            line: None,
        };
        assert_eq!(
            serde_json::to_value(payload).unwrap(),
            serde_json::json!({ "tools": ["mcode"], "stage": "queued" })
        );
    }

    #[test]
    fn throttle_holds_fast_lines_and_flushes_the_last_one() {
        let (progress, events) = recording(&["codex"]);
        let throttle = LineThrottle::new(Duration::from_secs(60));
        throttle.offer("first".into(), &progress);
        throttle.offer("second".into(), &progress);
        throttle.offer("third".into(), &progress);
        throttle.flush(&progress);
        throttle.flush(&progress);
        let lines: Vec<_> = events
            .lock()
            .unwrap()
            .iter()
            .map(|event| event.line.clone().unwrap())
            .collect();
        assert_eq!(lines, ["first", "third"]);
    }

    #[cfg(unix)]
    #[test]
    fn run_with_progress_collects_output_and_reports_lines() {
        let (progress, events) = recording(&["claude"]);
        let mut command = Command::new("sh");
        command
            .arg("-c")
            .arg("printf 'downloading 10%%\\rdownloading 90%%\\n'; printf 'oops\\n' >&2; exit 3");
        let output = run_with_progress(command, &progress).unwrap();
        assert_eq!(output.status.code(), Some(3));
        assert_eq!(output.stdout, b"downloading 10%\rdownloading 90%\n");
        assert_eq!(output.stderr, b"oops\n");
        let events = events.lock().unwrap();
        assert!(events
            .iter()
            .all(|event| event.stage == ToolLifecycleStage::Output && event.tools == ["claude"]));
        // Under the throttle a line in between may be skipped, but the first and the last always arrive
        assert!(!events.is_empty());
        let last = events.last().unwrap().line.as_deref().unwrap();
        assert!(last == "oops" || last == "downloading 90%", "{last}");
    }
}
