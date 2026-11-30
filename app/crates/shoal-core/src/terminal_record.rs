//! Recordings of terminals, as asciicast v3 (https://docs.asciinema.org/manual/asciicast/v3/): a header line, then
//! one event a line, `[seconds since the event before, code, data]`. What the client prints is `"o"`, a new size
//! `"r"`, a marker (taking over, handing back) `"m"`, its end `"x"`. What the person types is never recorded: there
//! is no `"i"` event, and nothing here is given the input. A file stops growing at `LIMIT`.

use std::fs::File;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Instant;

use super::terminal::Launch;

/// A recording is cut at this size: a last marker says so.
pub const LIMIT: u64 = 50 << 20;

/// The marker a recording cut at `LIMIT` ends with.
pub const CUT: &str = "recording stopped: size limit";

/// Where a terminal's recording is, in the recordings folder.
pub fn path(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!("{id}.cast"))
}

/// The status an `"x"` event tells: the client's own code, or a shell's code for the signal that ended it.
pub fn exit_status(code: u32, signal: Option<&str>) -> u32 {
    // `strsignal`'s words, as `portable-pty` passes them on
    const SIGNALS: &[(&str, u32)] = &[
        ("Hangup", 1),
        ("Interrupt", 2),
        ("Killed", 9),
        ("Terminated", 15),
    ];
    match signal {
        Some(name) => SIGNALS
            .iter()
            .find(|(word, _)| name.starts_with(word))
            .map_or(code, |(_, number)| 128 + number),
        None => code,
    }
}

pub struct Recorder {
    /// `None` once the recording is cut or could not be written
    file: Option<File>,
    last: Instant,
    written: u64,
    limit: u64,
    /// The start of a character the last read cut in two
    cut: Vec<u8>,
}

impl Recorder {
    /// Starts terminal `id`'s recording in `dir`. One that resumes terminal `from` goes on in that terminal's
    /// recording, if there is one: the file takes this terminal's name, and a marker says where it resumed.
    pub fn start(
        dir: &Path,
        id: &str,
        from: Option<&str>,
        cols: u16,
        rows: u16,
        launch: &Launch,
    ) -> std::io::Result<Self> {
        std::fs::create_dir_all(dir)?;
        let file = path(dir, id);
        let resumed = from.is_some_and(|from| std::fs::rename(path(dir, from), &file).is_ok());
        let mut options = std::fs::OpenOptions::new();
        options.create(true).append(true);
        #[cfg(unix)]
        {
            // what a terminal showed may be private: the person's alone, like the data folder's other files
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
            options.mode(0o600);
        }
        let file = options.open(&file)?;
        let mut recorder = Self {
            written: file.metadata()?.len(),
            file: Some(file),
            last: Instant::now(),
            limit: LIMIT,
            cut: Vec::new(),
        };
        if resumed {
            recorder.marker("resumed");
            recorder.resize(cols, rows);
        } else {
            let header = serde_json::json!({
                "version": 3,
                "term": { "cols": cols, "rows": rows, "type": "xterm-256color" },
                "timestamp": chrono::Utc::now().timestamp(),
                // the client alone: its arguments may hold a prompt or a key
                "command": launch.app,
                "title": launch.title,
            });
            recorder.line(format!("{header}\n"));
        }
        Ok(recorder)
    }

    fn line(&mut self, line: String) {
        let Some(file) = &mut self.file else {
            return;
        };
        if file.write_all(line.as_bytes()).is_err() {
            self.file = None;
        }
        self.written += line.len() as u64;
    }

    fn event(&mut self, code: &str, data: &str) {
        if self.file.is_none() {
            return;
        }
        let now = Instant::now();
        // milliseconds, as asciinema's own recorder writes them
        let interval = (now.duration_since(self.last).as_secs_f64() * 1000.0).round() / 1000.0;
        self.last = now;
        let line = format!("{}\n", serde_json::json!([interval, code, data]));
        if self.written + line.len() as u64 > self.limit {
            self.line(format!("{}\n", serde_json::json!([interval, "m", CUT])));
            self.file = None;
        } else {
            self.line(line);
        }
    }

    /// What the client printed. Bytes are not always whole characters: the start of one waits for its rest.
    pub fn output(&mut self, bytes: &[u8]) {
        self.cut.extend_from_slice(bytes);
        let whole = match std::str::from_utf8(&self.cut) {
            Err(e) if e.error_len().is_none() => e.valid_up_to(),
            _ => self.cut.len(),
        };
        if whole == 0 {
            return;
        }
        let rest = self.cut.split_off(whole);
        let text = String::from_utf8_lossy(&self.cut).into_owned();
        self.cut = rest;
        self.event("o", &text);
    }

    pub fn resize(&mut self, cols: u16, rows: u16) {
        self.event("r", &format!("{cols}x{rows}"));
    }

    pub fn marker(&mut self, label: &str) {
        self.event("m", label);
    }

    /// The client's end, with its status when that is known; the recording is closed.
    pub fn exit(&mut self, status: Option<u32>) {
        if let Some(status) = status {
            self.event("x", &status.to_string());
        }
        self.file = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn events(file: &Path) -> Vec<serde_json::Value> {
        std::fs::read_to_string(file)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }

    fn launch() -> Launch {
        Launch {
            app: "claude".into(),
            title: "GLM".into(),
            args: vec!["a secret prompt".into()],
            ..Launch::default()
        }
    }

    #[test]
    fn a_recording_is_an_asciicast_of_what_was_printed_resized_marked_and_how_it_ended() {
        let dir = tempfile::tempdir().unwrap();
        let mut recorder = Recorder::start(dir.path(), "t1", None, 80, 24, &launch()).unwrap();
        // "你" (e4 bd a0) cut by a read: one character in the recording, not two broken ones
        recorder.output(b"hello \xe4\xbd");
        recorder.output(b"\xa0\x1b[31m!");
        recorder.resize(100, 30);
        recorder.marker("taken over");
        recorder.exit(Some(exit_status(1, Some("Hangup: 1"))));
        recorder.output(b"after the end");

        let lines = events(&path(dir.path(), "t1"));
        assert_eq!(lines[0]["version"], 3);
        assert_eq!(
            lines[0]["term"],
            serde_json::json!({ "cols": 80, "rows": 24, "type": "xterm-256color" })
        );
        assert_eq!(lines[0]["command"], "claude");
        assert!(!lines[0].to_string().contains("secret"));
        let told: Vec<(&str, &str)> = lines[1..]
            .iter()
            .map(|e| (e[1].as_str().unwrap(), e[2].as_str().unwrap()))
            .collect();
        assert_eq!(
            told,
            [
                ("o", "hello "),
                ("o", "你\x1b[31m!"),
                ("r", "100x30"),
                ("m", "taken over"),
                ("x", "129"),
            ]
        );
        assert!(lines[1..].iter().all(|e| e[0].as_f64().unwrap() >= 0.0));
        assert_eq!(exit_status(3, None), 3);
    }

    #[cfg(unix)]
    #[test]
    fn a_recording_is_the_person_s_alone() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("recordings");
        Recorder::start(&folder, "t1", None, 80, 24, &launch()).unwrap();
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&folder), 0o700);
        assert_eq!(mode(&path(&folder, "t1")), 0o600);
    }

    #[test]
    fn a_recording_stops_at_its_limit_with_a_marker() {
        let dir = tempfile::tempdir().unwrap();
        let mut recorder = Recorder::start(dir.path(), "t1", None, 80, 24, &launch()).unwrap();
        recorder.limit = recorder.written + 60;
        recorder.output(b"fits");
        recorder.output(&[b'x'; 100]);
        recorder.output(b"never written");
        recorder.exit(Some(0));
        let lines = events(&path(dir.path(), "t1"));
        assert_eq!(lines.len(), 3);
        assert_eq!(lines[1][2], "fits");
        assert_eq!(
            (lines[2][1].as_str(), lines[2][2].as_str()),
            (Some("m"), Some(CUT))
        );
    }

    #[test]
    fn a_resumed_terminal_goes_on_in_the_recording_of_the_one_it_resumes() {
        let dir = tempfile::tempdir().unwrap();
        let mut first = Recorder::start(dir.path(), "old", None, 80, 24, &launch()).unwrap();
        first.output(b"before");
        first.exit(None);
        let mut second =
            Recorder::start(dir.path(), "new", Some("old"), 120, 40, &launch()).unwrap();
        second.output(b"after");
        assert!(!path(dir.path(), "old").exists());
        let lines = events(&path(dir.path(), "new"));
        assert_eq!(lines[0]["version"], 3, "one header, the first terminal's");
        let told: Vec<(&str, &str)> = lines[1..]
            .iter()
            .map(|e| (e[1].as_str().unwrap(), e[2].as_str().unwrap()))
            .collect();
        assert_eq!(
            told,
            [
                ("o", "before"),
                ("m", "resumed"),
                ("r", "120x40"),
                ("o", "after")
            ]
        );
    }
}
