//! A home of the app's own: `SHOAL_WORKBENCH_TEST_HOME`, for acceptance runs and for trying a build beside the
//! person's own app, leaving their profile as it was. The app's data goes there (`shoal_base::config`), and so does
//! what it starts: the `shoal` command, the clients, the kernel.
//!
//! On Windows a home is not one variable: Node.js (the command, Claude Code) finds it in `USERPROFILE`, and programs
//! keep their files in `APPDATA` and `LOCALAPPDATA`; Codex reads the profile from the system unless `CODEX_HOME` names
//! its folder; the web view keeps its data in `%LOCALAPPDATA%`. So at the very start, before anything reads them,
//! these are set to the home for this process and everything it starts (`apply`). What is kept by the system rather
//! than in a variable is left alone in this mode: the window's place and size are not saved, the data folder the
//! person moved is not looked up, and a development build does not register `shoal://`.
//!
//! What stays shared: the registry (launch at login, which only the person turns on), and the one copy of the app a
//! Windows session runs: quit the person's own app first.

use std::path::PathBuf;

/// The home of the app's own, when one is set.
pub fn home() -> Option<PathBuf> {
    shoal_base::config::test_home()
}

/// Whether the app runs in a home of its own.
pub fn active() -> bool {
    home().is_some()
}

/// Points this process's home variables at the home of its own, where one is set. First thing in `run`, while the
/// process has one thread: nothing has read them yet, and what the app starts inherits them.
pub fn apply() {
    let Some(home) = home() else {
        return;
    };
    for (name, value) in variables(&home, |name| std::env::var_os(name).is_some()) {
        // the folders programs expect to find there (the web view makes its own)
        if matches!(name, "APPDATA" | "LOCALAPPDATA") {
            let _ = std::fs::create_dir_all(&value);
        }
        // the process has one thread here: nothing reads the environment while it changes
        std::env::set_var(name, value);
    }
}

/// The variables a home of its own sets on this system, each with its value; `kept` says which the person set
/// themselves, where theirs stays (`CODEX_HOME`). On macOS and Linux the home is `HOME`, which the person sets for
/// the run with the rest (app/README.md).
fn variables(home: &std::path::Path, kept: impl Fn(&str) -> bool) -> Vec<(&'static str, PathBuf)> {
    if !cfg!(windows) {
        return Vec::new();
    }
    let roaming = home.join("AppData").join("Roaming");
    let local = home.join("AppData").join("Local");
    let mut set = vec![
        ("HOME", home.to_path_buf()),
        ("USERPROFILE", home.to_path_buf()),
        ("APPDATA", roaming),
        (
            "WEBVIEW2_USER_DATA_FOLDER",
            local.join("club.shoal.workbench").join("EBWebView"),
        ),
        ("LOCALAPPDATA", local),
    ];
    if !kept("CODEX_HOME") {
        set.push(("CODEX_HOME", home.join(".codex")));
    }
    set
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_home_of_its_own_moves_every_variable_windows_programs_find_a_home_in() {
        let home = std::path::Path::new(r"C:\Users\Ada\shoal-test-home");
        let set = variables(home, |_| false);
        let value = |name: &str| {
            set.iter()
                .find(|(n, _)| *n == name)
                .map(|(_, v)| v.to_string_lossy().into_owned())
        };
        if cfg!(windows) {
            assert_eq!(
                value("USERPROFILE").as_deref(),
                Some(r"C:\Users\Ada\shoal-test-home")
            );
            assert_eq!(
                value("LOCALAPPDATA").as_deref(),
                Some(r"C:\Users\Ada\shoal-test-home\AppData\Local")
            );
            assert_eq!(
                value("APPDATA").as_deref(),
                Some(r"C:\Users\Ada\shoal-test-home\AppData\Roaming")
            );
            assert!(value("WEBVIEW2_USER_DATA_FOLDER")
                .unwrap()
                .starts_with(r"C:\Users\Ada\shoal-test-home\AppData\Local\"));
            assert_eq!(
                value("CODEX_HOME").as_deref(),
                Some(r"C:\Users\Ada\shoal-test-home\.codex")
            );
            // a CODEX_HOME the person set for the run stays theirs
            assert!(variables(home, |name| name == "CODEX_HOME")
                .iter()
                .all(|(n, _)| *n != "CODEX_HOME"));
        } else {
            assert!(set.is_empty());
        }
    }
}
