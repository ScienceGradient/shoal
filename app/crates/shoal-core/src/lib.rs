//! The local core of the Shoal workbench: what runs on this computer without a window.
//!
//! Terminals (a pseudo-terminal for each client, and the session host that keeps them running when the app is
//! gone) and the few helpers they share. Nothing here knows Tauri, so a plain binary can use it the way the app does.

pub mod process;
pub mod terminal;
pub mod terminal_host;
pub mod terminal_record;
pub mod terminal_state;

use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

/// A path's real form, links followed, as other programs name it. `std::fs::canonicalize` puts `\\?\` before a
/// Windows path (`\\?\C:\Users\…`), and Node.js, git and the clients take that for another folder than `C:\Users\…`:
/// this leaves it out wherever the path names the same file without it. A path that cannot be resolved is as given.
pub fn real_path(path: &Path) -> PathBuf {
    dunce::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

/// A path as written without Windows' `\\?\` where it names the same file without it; nothing is looked up.
pub fn plain_path(path: &Path) -> &Path {
    dunce::simplified(path)
}

/// What a command tells the person, in their language: the app shows `shoal.errors.<key>` with these values
/// (src/shoal/errors.ts, `errorText`). One string, as commands answer `Result<_, String>`.
pub fn say(key: &str, values: &[(&str, &dyn std::fmt::Display)]) -> String {
    // e.g. `shoal.errors.noKey {"agent":"bo-claude"}`; a key alone has no values
    let values: serde_json::Map<String, serde_json::Value> = values
        .iter()
        .map(|(k, v)| (k.to_string(), serde_json::Value::String(v.to_string())))
        .collect();
    if values.is_empty() {
        format!("shoal.errors.{key}")
    } else {
        format!("shoal.errors.{key} {}", serde_json::Value::Object(values))
    }
}

/// Writes `data` to `path` whole or not at all: a temporary file beside it, then a rename over it. A file that is
/// already there keeps its permissions (the Unix bits), so a key file made private stays private.
pub fn atomic_write(path: &Path, data: &[u8]) -> io::Result<()> {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let parent = match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => Path::new("."),
    };
    fs::create_dir_all(parent)?;
    let name = path
        .file_name()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "the path has no file name"))?;
    let tmp = parent.join(format!(
        "{}.tmp.{}.{}",
        name.to_string_lossy(),
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    let written = (|| -> io::Result<()> {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)?;
        file.write_all(data)?;
        file.flush()?;
        drop(file);
        #[cfg(unix)]
        if let Ok(meta) = fs::metadata(path) {
            let _ = fs::set_permissions(&tmp, meta.permissions());
        }
        fs::rename(&tmp, path)
    })();
    if written.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    written
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_message_is_its_key_and_its_values_as_json() {
        assert_eq!(say("noAgent", &[]), "shoal.errors.noAgent");
        assert_eq!(
            say("noKey", &[("agent", &"bo")]),
            r#"shoal.errors.noKey {"agent":"bo"}"#
        );
    }

    #[test]
    fn a_write_replaces_the_file_whole_and_leaves_nothing_beside_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sub").join("kept.json");
        atomic_write(&path, b"one").unwrap();
        atomic_write(&path, b"two").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "two");
        assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn a_file_that_was_private_stays_private() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("key.json");
        fs::write(&path, "old").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        atomic_write(&path, b"new").unwrap();
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
}
