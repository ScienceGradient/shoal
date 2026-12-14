//! Trusting an agent's workspace for its client, so its first session there doesn't stop at a trust prompt (the kit's
//! hooks run only in a trusted folder). The workbench made the workspace and its hooks, with the person's consent at
//! pairing. Written through `live` (the app's write lock, a copy before the first write, a re-read before the
//! rename), and only what is missing:
//!
//! - Claude Code: `projects[<dir>].hasTrustDialogAccepted` in ~/.claude.json, unless that folder is trusted already
//!   (a trusted folder above does not cover a git clone below it). A new entry gets Claude Code's own project defaults.
//! - Codex: `[projects."<dir>"] trust_level = "trusted"` in config.toml, only where no level is set, so a "no" given in
//!   Codex stays a no. Its trust of a project's hooks Codex keeps elsewhere, with a fingerprint of them: that one its
//!   person gives once, and the confirmation sheet says so.
//! - Gemini CLI: `"<dir>": "TRUST_FOLDER"` in its trustedFolders.json, only where the folder has no entry, so a
//!   "don't trust" given in Gemini CLI stays. Gemini CLI sessions on a card read this same file
//!   (`GEMINI_CLI_TRUSTED_FOLDERS_PATH`).
//!
//! A task's clone is trusted by its own real path each time a session starts in it: [`session`] is what a start of
//! an agent's client calls first. The clone's files come from the task's project: [`brought_settings`] names the
//! Claude Code settings such a repository brings, and the app says so when it starts a session inside one.

use std::path::Path;

use serde_json::{json, Value};

use shoal_base::config::{get_claude_mcp_path, get_codex_config_path, get_gemini_dir};
use shoal_base::error::AppError;

use crate::live::{self, JsonPatch, KeyPath, LiveFile, TomlPatch};

/// Records that `dir` is trusted for `app`'s client, where it is not yet. Returns whether it wrote.
pub fn workspace(app: &str, dir: &str) -> Result<bool, AppError> {
    let dir = shoal_core::plain_path(Path::new(dir)).to_string_lossy();
    match app {
        "claude" => claude(&claude_key(&dir, cfg!(windows))),
        "codex" => codex(&dir),
        "gemini" => gemini(&dir),
        _ => Ok(false),
    }
}

/// The name Claude Code keeps a folder's trust under in `projects`: on Windows with `/` between the parts
/// (`C:/Users/Ada/Shoal`), as Claude Code writes it there itself (2.1.333, seen 2026-12-01). Codex and Gemini CLI
/// name a folder as Windows does, `C:\Users\Ada\Shoal`; all three as the folder the client starts in, without the
/// `\\?\` of a resolved path, which none of them takes for the same folder.
fn claude_key(dir: &str, windows: bool) -> String {
    if windows {
        dir.replace('\\', "/")
    } else {
        dir.to_string()
    }
}

/// Before an agent's client starts in `dir`, a folder of the tasks' own: the trust of the tasks' workspace
/// (`~/Shoal`, which the command made at sign-in, with the person's consent) and of the session's folder in it is
/// recorded where it is missing, so the client does not stop at its question before the agent has read a word.
/// Each folder goes by its real path: a client names the folder it runs in with links followed, and a home reached
/// through one (a temporary folder on a Mac, a home on another volume) is found trusted under that name only.
/// Claude Code's trust of the workspace covers every clone below; Codex and Gemini CLI keep theirs by folder, so
/// the session's own is recorded as well. A "no" given in a client stays a no ([`workspace`]), and what cannot be
/// recorded is logged and stops nothing: the client then asks.
pub fn session(app: &str, tasks: &Path, dir: &Path) {
    let (tasks, dir) = (shoal_core::real_path(tasks), shoal_core::real_path(dir));
    let own = (dir != tasks).then_some(&dir);
    for folder in std::iter::once(&tasks).chain(own) {
        if let Err(e) = workspace(app, &folder.to_string_lossy()) {
            log::warn!("could not mark {} trusted for {app}: {e}", folder.display());
        }
    }
}

fn claude(dir: &str) -> Result<bool, AppError> {
    let path = get_claude_mcp_path();
    let current = std::fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .unwrap_or_else(|| json!({}));
    if claude_trusts(&current, dir) {
        return Ok(false);
    }
    live::write("claude", &LiveFile::private(path), &claude_patch(dir))
}

/// Whether Claude Code trusts `dir` already: the folder itself has accepted the trust dialog. A trusted folder above
/// is not enough: Claude Code asks again in a git clone below one (measured on 2.1.332, 2026-11-30: with only
/// `~/Shoal` trusted it asked in `~/Shoal/<clone>`; with the clone's own real path trusted it did not), and a task's
/// folder is such a clone.
fn claude_trusts(root: &Value, dir: &str) -> bool {
    root.get("projects")
        .and_then(|projects| projects.get(dir)?.get("hasTrustDialogAccepted")?.as_bool())
        == Some(true)
}

/// The trust, and Claude Code's defaults for a project it has not seen (its project config defaults, 2.1.318) where
/// they are missing; an entry Claude Code made keeps its fields.
fn claude_patch(dir: &str) -> JsonPatch {
    let at = |key: &str| KeyPath::new(&["projects", dir, key]);
    let defaults = [
        ("allowedTools", json!([])),
        ("mcpContextUris", json!([])),
        ("mcpServers", json!({})),
        ("enabledMcpjsonServers", json!([])),
        ("disabledMcpjsonServers", json!([])),
        ("hasClaudeMdExternalIncludesApproved", json!(false)),
        ("hasClaudeMdExternalIncludesWarningShown", json!(false)),
    ];
    JsonPatch {
        set: vec![(at("hasTrustDialogAccepted"), Value::Bool(true))],
        seed: defaults.into_iter().map(|(k, v)| (at(k), v)).collect(),
    }
}

fn codex(dir: &str) -> Result<bool, AppError> {
    let path = get_codex_config_path();
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(AppError::io(&path, e)),
    };
    if codex_has_level(&text, dir) {
        return Ok(false);
    }
    live::write("codex", &LiveFile::private(path), &codex_patch(dir))
}

/// Gemini CLI's trusted folders: the file its own sessions and the workbench's card sessions read.
pub fn gemini_trusted_folders_path() -> std::path::PathBuf {
    get_gemini_dir().join("trustedFolders.json")
}

fn gemini(dir: &str) -> Result<bool, AppError> {
    let path = gemini_trusted_folders_path();
    let has_entry = std::fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .is_some_and(|v| v.get(dir).is_some());
    if has_entry {
        return Ok(false);
    }
    live::write("gemini", &LiveFile::private(path), &gemini_patch(dir))
}

/// Seeded: a folder given "don't trust" in Gemini CLI keeps it, also when the file is read again under the lock.
fn gemini_patch(dir: &str) -> JsonPatch {
    JsonPatch {
        seed: vec![(KeyPath::new(&[dir]), json!("TRUST_FOLDER"))],
        ..JsonPatch::default()
    }
}

/// Whether config.toml gives `dir` a trust level at all, trusted or not.
fn codex_has_level(text: &str, dir: &str) -> bool {
    text.parse::<toml_edit::DocumentMut>()
        .ok()
        .is_some_and(|doc| {
            doc.get("projects")
                .and_then(|p| p.get(dir))
                .and_then(|p| p.get("trust_level"))
                .is_some()
        })
}

/// Seeded: written only where the key is missing, also when the file is read again under the lock.
fn codex_patch(dir: &str) -> TomlPatch {
    TomlPatch {
        seed: vec![(
            KeyPath::new(&["projects", dir, "trust_level"]),
            toml_edit::value("trusted"),
        )],
    }
}

/// The Claude Code settings a task's repository brings (hooks, permissions, MCP servers): a session started inside its
/// job folder would take them with the workspace's trust, without asking.
pub fn brought_settings(job_dir: &Path) -> Vec<String> {
    [
        ".claude/settings.json",
        ".claude/settings.local.json",
        ".mcp.json",
    ]
    .into_iter()
    .filter(|f| job_dir.join(f).is_file())
    .map(str::to_string)
    .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_trust_is_written_once_and_for_the_folder_itself() {
        let ws = "/Users/ada/Shoal/mbp_shoal_claude";
        let path = Path::new("/tmp/.claude.json");
        let mut root = json!({ "numStartups": 3, "projects": { "/Users/ada/other": { "hasTrustDialogAccepted": false } } });
        assert!(!claude_trusts(&root, ws));
        claude_patch(ws).apply_to(path, &mut root).unwrap();
        assert_eq!(root["projects"][ws]["hasTrustDialogAccepted"], json!(true));
        assert_eq!(
            root["projects"][ws]["allowedTools"],
            json!([]),
            "Claude Code's defaults"
        );
        assert_eq!(root["numStartups"], json!(3), "nothing else changes");
        assert!(claude_trusts(&root, ws));
        // a trusted folder above does not cover a clone below it: Claude Code asks there again
        let above =
            json!({ "projects": { "/Users/ada/Shoal": { "hasTrustDialogAccepted": true } } });
        assert!(claude_trusts(&above, "/Users/ada/Shoal"));
        assert!(!claude_trusts(&above, "/Users/ada/Shoal/ada-probe-1"));
        // an entry Claude Code made keeps its fields
        let mut seen = json!({ "projects": { "/w": { "hasTrustDialogAccepted": false, "lastCost": 1.5, "allowedTools": ["Bash(ls)"] } } });
        claude_patch("/w").apply_to(path, &mut seen).unwrap();
        assert_eq!(seen["projects"]["/w"]["lastCost"], json!(1.5));
        assert_eq!(seen["projects"]["/w"]["allowedTools"], json!(["Bash(ls)"]));
        assert_eq!(
            seen["projects"]["/w"]["hasTrustDialogAccepted"],
            json!(true)
        );
    }

    #[test]
    fn codex_trust_fills_in_only_a_missing_level_and_keeps_a_no() {
        let path = Path::new("/tmp/config.toml");
        let text =
            "model = \"gpt-6-astra\"\n\n[projects.\"/Users/ada\"]\ntrust_level = \"trusted\"\n";
        let mut doc = text.parse::<toml_edit::DocumentMut>().unwrap();
        assert!(!codex_has_level(text, "/w"));
        codex_patch("/w").apply_to(path, &mut doc).unwrap();
        assert_eq!(
            doc.to_string(),
            format!("{text}\n[projects.\"/w\"]\ntrust_level = \"trusted\"\n")
        );
        // a "no" given in Codex stays: the level is there, so nothing is written, and the seed would not change it
        let no = "[projects.\"/w\"]\ntrust_level = \"untrusted\"\n";
        assert!(codex_has_level(no, "/w"));
        let mut doc = no.parse::<toml_edit::DocumentMut>().unwrap();
        codex_patch("/w").apply_to(path, &mut doc).unwrap();
        assert_eq!(doc.to_string(), no);
        // an empty config gets the project's table alone
        let mut empty = "".parse::<toml_edit::DocumentMut>().unwrap();
        codex_patch("/w").apply_to(path, &mut empty).unwrap();
        assert_eq!(
            empty.to_string(),
            "[projects.\"/w\"]\ntrust_level = \"trusted\"\n"
        );
    }

    #[test]
    fn gemini_trust_fills_in_only_a_missing_folder_and_keeps_a_no() {
        let path = Path::new("/tmp/trustedFolders.json");
        let ws = "/Users/ada/Shoal/scratch";
        let mut root = json!({ "/Users/ada/code": "TRUST_PARENT" });
        gemini_patch(ws).apply_to(path, &mut root).unwrap();
        assert_eq!(root[ws], json!("TRUST_FOLDER"));
        assert_eq!(root["/Users/ada/code"], json!("TRUST_PARENT"));
        let mut no = json!({ ws: "DO_NOT_TRUST" });
        gemini_patch(ws).apply_to(path, &mut no).unwrap();
        assert_eq!(no[ws], json!("DO_NOT_TRUST"));
    }

    /// The start of an agent's client, in a home reached through a link, for each client the app can trust a
    /// folder for.
    #[cfg(unix)]
    #[test]
    #[serial_test::serial]
    fn a_session_s_start_trusts_the_tasks_folder_and_its_own_by_their_real_paths_and_keeps_a_no() {
        let home = crate::testing::TestHome::new();
        let real = home.path();
        let linked = real.join("linked");
        std::os::unix::fs::symlink(&real, &linked).unwrap();
        let tasks = real.join("Shoal");
        let (job, refused) = (tasks.join("ada-tsp-41"), tasks.join("ada-tsp-42"));
        std::fs::create_dir_all(&job).unwrap();
        std::fs::create_dir_all(&refused).unwrap();
        let name = |path: &Path| path.to_string_lossy().into_owned();
        // a "no" the person gave in Codex and in Gemini CLI for one task's folder
        std::fs::create_dir_all(get_codex_config_path().parent().unwrap()).unwrap();
        let no = format!(
            "[projects.\"{}\"]\ntrust_level = \"untrusted\"\n",
            name(&refused)
        );
        std::fs::write(get_codex_config_path(), &no).unwrap();
        std::fs::create_dir_all(get_gemini_dir()).unwrap();
        let no = json!({ name(&refused): "DO_NOT_TRUST" });
        std::fs::write(gemini_trusted_folders_path(), no.to_string()).unwrap();

        // every start names its folders through the link, as an app whose home is one does
        for app in ["claude", "codex", "gemini", "opencode"] {
            for dir in ["ada-tsp-41", "ada-tsp-42"] {
                session(app, &linked.join("Shoal"), &linked.join("Shoal").join(dir));
            }
            // an agent's own session starts in the tasks' folder itself
            session(app, &linked.join("Shoal"), &linked.join("Shoal"));
        }

        // Claude Code: the tasks' folder and each clone, by their real paths (it asks again in a clone below a
        // trusted folder, and keeps no "no" of its own)
        let claude: Value =
            serde_json::from_str(&std::fs::read_to_string(get_claude_mcp_path()).unwrap()).unwrap();
        let projects = claude["projects"].as_object().unwrap();
        let mut named = projects.keys().cloned().collect::<Vec<_>>();
        named.sort();
        let mut wanted = vec![name(&tasks), name(&job), name(&refused)];
        wanted.sort();
        assert_eq!(named, wanted);
        for folder in [&tasks, &job, &refused] {
            assert!(claude_trusts(&claude, &name(folder)));
        }
        // Codex: the tasks' folder and the session's own; the folder it was told no for stays a no
        let codex = std::fs::read_to_string(get_codex_config_path()).unwrap();
        let codex = codex.parse::<toml_edit::DocumentMut>().unwrap();
        let level = |dir: &Path| codex["projects"][name(dir).as_str()]["trust_level"].as_str();
        assert_eq!(
            (level(&tasks), level(&job), level(&refused)),
            (Some("trusted"), Some("trusted"), Some("untrusted"))
        );
        // Gemini CLI: the same
        let gemini: Value =
            serde_json::from_str(&std::fs::read_to_string(gemini_trusted_folders_path()).unwrap())
                .unwrap();
        assert_eq!(
            gemini,
            json!({
                name(&refused): "DO_NOT_TRUST", name(&tasks): "TRUST_FOLDER", name(&job): "TRUST_FOLDER",
            })
        );
    }

    #[test]
    fn claude_code_names_a_windows_folder_with_slashes_and_the_others_as_windows_does() {
        assert_eq!(
            claude_key(r"C:\Users\Ada\Shoal\ada-tsp-41", true),
            "C:/Users/Ada/Shoal/ada-tsp-41"
        );
        assert_eq!(claude_key("/Users/ada/Shoal", false), "/Users/ada/Shoal");
    }

    /// A session's start on Windows: each client finds its folder trusted under the name it looks it up by, and
    /// none under a `\\?\` name.
    #[cfg(windows)]
    #[test]
    #[serial_test::serial]
    fn on_windows_each_client_finds_its_folder_trusted_under_the_name_it_looks_for() {
        let home = crate::testing::TestHome::new();
        let tasks = home.path().join("Shoal");
        let job = tasks.join("ada-tsp-41");
        std::fs::create_dir_all(&job).unwrap();
        for app in ["claude", "codex", "gemini"] {
            session(app, &tasks, &job);
        }
        let real = shoal_core::real_path(&job).to_string_lossy().into_owned();
        assert!(!real.starts_with(r"\\?\"), "{real}");
        let claude: Value =
            serde_json::from_str(&std::fs::read_to_string(get_claude_mcp_path()).unwrap()).unwrap();
        assert!(claude_trusts(&claude, &real.replace('\\', "/")), "{claude}");
        let codex = std::fs::read_to_string(get_codex_config_path()).unwrap();
        assert!(codex_has_level(&codex, &real), "{codex}");
        let gemini: Value =
            serde_json::from_str(&std::fs::read_to_string(gemini_trusted_folders_path()).unwrap())
                .unwrap();
        assert_eq!(gemini[real.as_str()], "TRUST_FOLDER");
        // a name given with `\\?\` is written without it
        workspace("codex", &format!(r"\\?\{real}\sub")).unwrap();
        let codex = std::fs::read_to_string(get_codex_config_path()).unwrap();
        assert!(codex_has_level(&codex, &format!(r"{real}\sub")), "{codex}");
        assert!(!codex.contains('?'), "{codex}");
    }

    #[test]
    fn a_task_repository_bringing_claude_code_settings_is_named() {
        let dir = tempfile::tempdir().unwrap();
        assert!(brought_settings(dir.path()).is_empty());
        std::fs::create_dir_all(dir.path().join(".claude")).unwrap();
        std::fs::write(dir.path().join(".claude/settings.json"), "{}").unwrap();
        std::fs::write(dir.path().join(".mcp.json"), "{}").unwrap();
        assert_eq!(
            brought_settings(dir.path()),
            [".claude/settings.json", ".mcp.json"]
        );
    }
}
