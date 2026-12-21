//! The team's prompts for sessions that run in the app's own terminals.
//!
//! `shoal standby` delivers a room's mentions into the session mapped to the room, one at a time. A session that runs
//! in one of the app's terminals cannot be pasted into through tmux or resumed beside itself, so the app says which
//! sessions its terminals run (`~/.shoal/run/app/terminals.json`, again every few seconds) and takes the prompts the
//! listener leaves for them (`run/app/prompts/<id>.json`): it types each into its terminal and answers beside it
//! (`<id>.ack.json`). The listener takes a prompt back when no answer comes. Only while the person lets the app take
//! them: off by default, as nothing is started from the app on its own.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// Whether the person lets the app type the team's prompts into its terminals, kept in the app's data folder
pub fn is_on(data: &Path) -> bool {
    fs::read_to_string(data.join(SWITCH))
        .ok()
        .and_then(|s| serde_json::from_str::<Switch>(&s).ok())
        .is_some_and(|s| s.on)
}

pub fn set_on(data: &Path, on: bool) -> Result<(), String> {
    fs::create_dir_all(data).map_err(|e| e.to_string())?;
    let text = serde_json::to_string(&Switch { on }).map_err(|e| e.to_string())?;
    write_atomic(&data.join(SWITCH), &text)
}

const SWITCH: &str = "team-delivery.json";

#[derive(Serialize, Deserialize)]
struct Switch {
    on: bool,
}

/// One session in one of the app's terminals: the client's own session id, the terminal and the client
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Running {
    pub session: String,
    pub terminal: String,
    pub app: String,
}

/// A prompt the listener left for the app
#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct Prompt {
    pub id: String,
    pub session: String,
    pub text: String,
    #[serde(default)]
    pub at: i64,
}

/// The folder the app and the listener meet in: `$SHOAL_HOME/run/app`, or `~/.shoal/run/app`
pub struct Handoff {
    dir: PathBuf,
}

impl Handoff {
    pub fn under(home: &Path) -> Self {
        let shoal = std::env::var_os("SHOAL_HOME").map(PathBuf::from).unwrap_or_else(|| home.join(".shoal"));
        Self::at(shoal.join("run").join("app"))
    }

    pub fn at(dir: PathBuf) -> Self {
        Self { dir }
    }

    fn prompts(&self) -> PathBuf {
        self.dir.join("prompts")
    }

    /// Says which sessions run in the app's terminals now, as this process
    pub fn publish(&self, running: &[Running]) -> Result<(), String> {
        fs::create_dir_all(self.prompts()).map_err(|e| e.to_string())?;
        let said = serde_json::json!({ "pid": std::process::id(), "updated_at": now_ms(), "sessions": running });
        write_atomic(&self.dir.join("terminals.json"), &said.to_string())
    }

    /// Says nothing any more: the listener goes back to tmux and resuming
    pub fn withdraw(&self) {
        let _ = fs::remove_file(self.dir.join("terminals.json"));
    }

    /// The prompts left for the app and not answered yet, oldest first
    pub fn pending(&self) -> Vec<Prompt> {
        let Ok(entries) = fs::read_dir(self.prompts()) else { return vec![] };
        let mut out: Vec<Prompt> = entries
            .flatten()
            .filter_map(|e| {
                let name = e.file_name().to_string_lossy().to_string();
                let id = name.strip_suffix(".json")?;
                if id.ends_with(".ack") || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
                    return None;
                }
                if self.prompts().join(format!("{id}.ack.json")).exists() {
                    return None;
                }
                let p: Prompt = serde_json::from_str(&fs::read_to_string(e.path()).ok()?).ok()?;
                (p.id == id).then_some(p)
            })
            .collect();
        out.sort_by_key(|p| p.at);
        out
    }

    /// Answers a prompt: typed into its terminal, or not (and why)
    pub fn answer(&self, id: &str, typed: bool, error: Option<&str>) -> Result<(), String> {
        let said = serde_json::json!({ "state": if typed { "typed" } else { "error" }, "error": error });
        write_atomic(&self.prompts().join(format!("{id}.ack.json")), &said.to_string())
    }
}

/// What is typed into a client's terminal for one prompt: pasted whole (bracketed, so that its lines do not each
/// send), then Enter, as a separate write. Its text keeps its line breaks and tabs and loses every other control
/// character, so nothing in it is taken as a key: not the end of the paste, not a change of mode.
pub fn keystrokes(text: &str) -> (Vec<u8>, Vec<u8>) {
    let clean: String = text.replace("\r\n", "\n").chars().filter(|c| !c.is_control() || *c == '\n' || *c == '\t').collect();
    let mut paste = b"\x1b[200~".to_vec();
    paste.extend_from_slice(clean.as_bytes());
    paste.extend_from_slice(b"\x1b[201~");
    (paste, b"\r".to_vec())
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn write_atomic(path: &Path, text: &str) -> Result<(), String> {
    let tmp = path.with_extension(format!("{}.tmp", std::process::id()));
    fs::write(&tmp, text).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, path).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_switch_is_off_until_the_person_turns_it_on() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!is_on(dir.path()));
        set_on(dir.path(), true).unwrap();
        assert!(is_on(dir.path()));
        set_on(dir.path(), false).unwrap();
        assert!(!is_on(dir.path()));
    }

    #[test]
    fn the_app_says_its_sessions_and_answers_the_prompts_left_for_them() {
        let dir = tempfile::tempdir().unwrap();
        let h = Handoff::at(dir.path().join("app"));
        let running = vec![Running { session: "s-1".into(), terminal: "t-1".into(), app: "claude".into() }];
        h.publish(&running).unwrap();
        let said: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(dir.path().join("app/terminals.json")).unwrap()).unwrap();
        assert_eq!(said["pid"], std::process::id());
        assert_eq!(said["sessions"][0]["session"], "s-1");

        let prompts = dir.path().join("app/prompts");
        fs::write(prompts.join("b-2.json"), r#"{"id":"b-2","session":"s-1","text":"second","at":2}"#).unwrap();
        fs::write(prompts.join("a-1.json"), r#"{"id":"a-1","session":"s-1","text":"first","at":1}"#).unwrap();
        // one that names another id than its file, and a stray file, are passed over
        fs::write(prompts.join("c-3.json"), r#"{"id":"zzz","session":"s-1","text":"x"}"#).unwrap();
        fs::write(prompts.join("notes.txt"), "x").unwrap();
        let pending = h.pending();
        assert_eq!(pending.iter().map(|p| p.text.as_str()).collect::<Vec<_>>(), ["first", "second"]);

        h.answer("a-1", true, None).unwrap();
        assert_eq!(h.pending().len(), 1);
        let ack: serde_json::Value = serde_json::from_str(&fs::read_to_string(prompts.join("a-1.ack.json")).unwrap()).unwrap();
        assert_eq!(ack["state"], "typed");

        h.withdraw();
        assert!(!dir.path().join("app/terminals.json").exists());
    }

    #[test]
    fn a_prompt_is_pasted_whole_and_then_sent() {
        let (paste, enter) = keystrokes("one\r\ntwo\x1b[201~three\tfour");
        assert_eq!(paste, b"\x1b[200~one\ntwo[201~three\tfour\x1b[201~");
        // an end of the paste hidden inside another is no end either
        let (paste, _) = keystrokes("a\x1b[20\x1b[201~1~b\x1b[Zc");
        assert_eq!(paste, b"\x1b[200~a[20[201~1~b[Zc\x1b[201~");
        assert_eq!(enter, b"\r");
    }
}
