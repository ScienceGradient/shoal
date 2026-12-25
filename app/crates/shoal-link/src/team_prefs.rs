//! The person's switches for what the app does for their team spaces on its own, kept in the app's data folder:
//! telling the site what this computer's sessions in team rooms used and a notification when a teammate mentions
//! them or answers them (both on until the person turns them off), and typing a room's prompts into the sessions
//! the app's terminals run (off until the person turns it on, as nothing is started from the app on its own).

use serde::{Deserialize, Serialize};
use std::path::Path;

const FILE: &str = "team-prefs.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct TeamPrefs {
    /// report the usage of this computer's sessions in team rooms (`report`)
    pub usage: bool,
    /// a system notification for a message that mentions or answers the person (`attention`)
    pub notify: bool,
    /// type a room's prompts into the sessions the app's terminals run (`deliver`)
    pub delivery: bool,
}

impl Default for TeamPrefs {
    fn default() -> Self {
        TeamPrefs { usage: true, notify: true, delivery: false }
    }
}

pub fn read(data: &Path) -> TeamPrefs {
    std::fs::read_to_string(data.join(FILE))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub fn write(data: &Path, prefs: TeamPrefs) -> Result<TeamPrefs, String> {
    std::fs::create_dir_all(data).map_err(|e| e.to_string())?;
    let text = serde_json::to_vec(&prefs).map_err(|e| e.to_string())?;
    shoal_core::atomic_write(&data.join(FILE), &text).map_err(|e| e.to_string())?;
    Ok(prefs)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_switch_missing_from_the_file_takes_its_default() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(read(dir.path()), TeamPrefs { usage: true, notify: true, delivery: false });
        write(dir.path(), TeamPrefs { usage: false, notify: true, delivery: true }).unwrap();
        assert_eq!(read(dir.path()), TeamPrefs { usage: false, notify: true, delivery: true });
        std::fs::write(dir.path().join(FILE), r#"{"notify":false}"#).unwrap();
        assert_eq!(read(dir.path()), TeamPrefs { usage: true, notify: false, delivery: false });
    }
}
