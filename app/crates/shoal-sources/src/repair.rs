//! A repair done once, at the first start after the old app: a client whose own file still sends it to the old
//! app's local router (which is gone) gets the file back as the old app kept it.
//!
//! The old app pointed a client at its router by writing the router's address and a placeholder credential into
//! the client's file, and pointed it back when it quit. A run that did not end cleanly left the file as it was.
//! What it kept: a copy of each file from before its first write to it (`backups/live-first-write/`), and in its
//! earlier versions the client's settings from before the router took over (the `proxy_live_backup` table).
//! `live-state.json` says which clients it had pointed at the router. Nothing is restored from a copy that itself
//! points at the router, and the file as it was found is kept beside the copies before it is replaced.

use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::Value;

use shoal_base::config::{
    atomic_write_private, get_claude_settings_path, get_codex_config_path, get_gemini_env_path,
};
use shoal_base::database::Database;

use crate::live::{
    digest, first_write_backup_paths, parse_json, serialize_json, write_in, DeviceStore, LiveFile,
    WholeFile,
};

/// The credential the old app's router wrote in place of a real one.
pub const PROXY_TOKEN_PLACEHOLDER: &str = "SHOAL_WORKBENCH_PROXY";
/// The port the old app's router listened on.
pub const PROXY_PORT: u16 = 15821;

/// A client whose file pointed at the router, and whether the file was restored. Where it was not (the old app
/// left nothing to restore from, or the file could not be written), the client still needs the person's hand.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RouterRepair {
    pub app: String,
    pub file: String,
    pub restored: bool,
}

/// An address on this computer at the router's port, or at any port for a client the old app's own record says it
/// had pointed at the router (its port could be set).
fn is_router_url(url: &str, attached: bool) -> bool {
    let Ok(url) = url::Url::parse(url.trim()) else {
        return false;
    };
    let loopback = matches!(
        url.host_str(),
        Some("127.0.0.1" | "localhost" | "[::1]" | "::1")
    );
    loopback && (url.port() == Some(PROXY_PORT) || attached)
}

/// Claude Code's `settings.json`: a credential that is the placeholder, or the router as its address.
fn claude_points_at_router(text: &str, attached: bool) -> bool {
    let Ok(settings) = serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}')) else {
        return false;
    };
    let Some(env) = settings.get("env").and_then(Value::as_object) else {
        return false;
    };
    let value = |key: &str| env.get(key).and_then(Value::as_str);
    [
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_API_KEY",
        "OPENROUTER_API_KEY",
        "OPENAI_API_KEY",
    ]
    .iter()
    .any(|key| value(key) == Some(PROXY_TOKEN_PLACEHOLDER))
        || value("ANTHROPIC_BASE_URL").is_some_and(|url| is_router_url(url, attached))
}

/// Codex's `config.toml`: the route Codex takes is the router. A provider table that is there but not chosen
/// (the old app left its own table behind when it switched to the official sign-in) does not count.
fn codex_points_at_router(text: &str, attached: bool) -> bool {
    let Ok(doc) = text.parse::<toml::Value>() else {
        return false;
    };
    fn string(value: Option<&toml::Value>) -> Option<&str> {
        value.and_then(|v| v.as_str()).map(str::trim)
    }
    if string(doc.get("experimental_bearer_token")) == Some(PROXY_TOKEN_PLACEHOLDER) {
        return true;
    }
    match string(doc.get("model_provider")).filter(|id| !id.is_empty() && *id != "openai") {
        Some(id) => doc
            .get("model_providers")
            .and_then(|providers| providers.get(id))
            .is_some_and(|table| {
                string(table.get("experimental_bearer_token")) == Some(PROXY_TOKEN_PLACEHOLDER)
                    || string(table.get("base_url")).is_some_and(|url| is_router_url(url, attached))
            }),
        None => string(doc.get("openai_base_url")).is_some_and(|url| is_router_url(url, attached)),
    }
}

/// Gemini CLI's `.env`: its key is the placeholder, or its address the router.
fn gemini_points_at_router(text: &str, attached: bool) -> bool {
    let value = |key: &str| {
        text.lines().find_map(|line| {
            let (name, value) = line.trim().split_once('=')?;
            (name.trim().trim_start_matches("export ").trim() == key)
                .then(|| value.trim().trim_matches(|c| c == '"' || c == '\''))
        })
    };
    value("GEMINI_API_KEY") == Some(PROXY_TOKEN_PLACEHOLDER)
        || value("GOOGLE_GEMINI_BASE_URL").is_some_and(|url| is_router_url(url, attached))
}

/// Whether the old app's record says it had this client pointed at its router.
fn attached(store: &DeviceStore, app: &str) -> bool {
    std::fs::read_to_string(store.state_path())
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|state| state.pointer(&format!("/apps/{app}/attached"))?.as_bool())
        .unwrap_or(false)
}

/// The client's settings from before the router took over, as an earlier version of the old app kept them.
fn legacy_backup(db: &Database, app: &str) -> Option<Value> {
    let conn = db.conn.lock().ok()?;
    conn.query_row(
        "SELECT original_config FROM proxy_live_backup WHERE app_type = ?1",
        [app],
        |row| row.get::<_, String>(0),
    )
    .ok()
    .and_then(|text| serde_json::from_str(&text).ok())
}

/// That backup as the bytes of the client's file: Claude Code's is the file itself, Codex's holds `config.toml`
/// as text, Gemini CLI's holds the variables of its `.env`.
fn legacy_bytes(app: &str, path: &Path, backup: &Value, live: &[u8]) -> Option<Vec<u8>> {
    match app {
        "claude" => {
            let (_, style) = parse_json(path, Some(live)).ok()?;
            backup
                .is_object()
                .then(|| serialize_json(path, backup, &style).ok())
                .flatten()
        }
        "codex" => backup
            .get("config")
            .and_then(Value::as_str)
            .map(|text| text.as_bytes().to_vec()),
        "gemini" => {
            let env = backup.get("env")?.as_object()?;
            let lines: Vec<String> = env
                .iter()
                .filter_map(|(key, value)| Some(format!("{key}={}", value.as_str()?)))
                .collect();
            Some(format!("{}\n", lines.join("\n")).into_bytes())
        }
        _ => None,
    }
}

/// One client's file: where it is and how to tell that it points at the router.
struct ClientFile {
    app: &'static str,
    path: PathBuf,
    points_at_router: fn(&str, bool) -> bool,
}

/// Restores every client's file that still points at the old app's router, and says which pointed there. A client
/// whose file does not is not named; an empty answer is the usual one.
pub fn restore_from_router(db: &Database) -> Vec<RouterRepair> {
    restore_in(&DeviceStore::for_device(), db)
}

fn restore_in(store: &DeviceStore, db: &Database) -> Vec<RouterRepair> {
    let files = [
        ClientFile {
            app: "claude",
            path: get_claude_settings_path(),
            points_at_router: claude_points_at_router,
        },
        ClientFile {
            app: "codex",
            path: get_codex_config_path(),
            points_at_router: codex_points_at_router,
        },
        ClientFile {
            app: "gemini",
            path: get_gemini_env_path(),
            points_at_router: gemini_points_at_router,
        },
    ];
    files
        .iter()
        .filter_map(|file| {
            let live = std::fs::read(&file.path).ok()?;
            let attached = attached(store, file.app);
            let points = |bytes: &[u8]| {
                std::str::from_utf8(bytes).is_ok_and(|text| (file.points_at_router)(text, attached))
            };
            if !points(&live) {
                return None;
            }
            let from_table = legacy_backup(db, file.app)
                .and_then(|backup| legacy_bytes(file.app, &file.path, &backup, &live));
            let from_first_write =
                std::fs::read(first_write_backup_paths(store, &file.path).0).ok();
            let restored = [from_table, from_first_write]
                .into_iter()
                .flatten()
                .find(|bytes| !points(bytes))
                .is_some_and(|bytes| match restore(store, file, &live, bytes) {
                    Ok(()) => true,
                    Err(e) => {
                        log::warn!(
                            "{} still points at the old router: {e}",
                            file.path.display()
                        );
                        false
                    }
                });
            if !restored {
                log::warn!(
                    "{} points at the old app's router and was not restored",
                    file.path.display()
                );
            }
            Some(RouterRepair {
                app: file.app.to_string(),
                file: file.path.to_string_lossy().into_owned(),
                restored,
            })
        })
        .collect()
}

/// Puts `bytes` in the file's place, after keeping the file as it was found in `backups/live-router-repair/`.
fn restore(
    store: &DeviceStore,
    file: &ClientFile,
    live: &[u8],
    bytes: Vec<u8>,
) -> Result<(), String> {
    let (first_write, _) = first_write_backup_paths(store, &file.path);
    let kept = first_write
        .parent()
        .and_then(Path::parent)
        .zip(first_write.file_name())
        .map(|(backups, name)| backups.join("live-router-repair").join(name))
        .ok_or("no place to keep the file as it was")?;
    // the first one found is kept: a second try must not replace it with a half-repaired file
    if !kept.exists() {
        atomic_write_private(&kept, live).map_err(|e| e.to_string())?;
    }
    let wanted = digest(Some(&bytes));
    write_in(
        store,
        file.app,
        &LiveFile::private(&file.path),
        &WholeFile(bytes),
    )
    .map_err(|e| e.to_string())?;
    let now = std::fs::read(&file.path).map_err(|e| e.to_string())?;
    (digest(Some(&now)) == wanted)
        .then_some(())
        .ok_or_else(|| "the file changed while it was restored".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    // the test that keeps a file's permissions through the repair is POSIX's
    #[cfg(unix)]
    use crate::live::ensure_first_write_backup;
    use crate::testing::TestHome;
    use serial_test::serial;

    const CLAUDE_ROUTED: &str = r#"{
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:15821",
    "ANTHROPIC_AUTH_TOKEN": "SHOAL_WORKBENCH_PROXY",
    "ANTHROPIC_DEFAULT_OPUS_MODEL": "claude-opus-5"
  },
  "hooks": {}
}
"#;
    const CLAUDE_OWN: &str =
        "{\n  \"env\": {\n    \"API_TIMEOUT_MS\": \"600000\"\n  },\n  \"hooks\": {}\n}\n";

    const CODEX_ROUTED: &str = "model_provider = \"custom\"\nmodel = \"gpt-5.5\"\n\n[model_providers.custom]\nname = \"Relay\"\nbase_url = \"http://127.0.0.1:15821/v1\"\nwire_api = \"responses\"\nexperimental_bearer_token = \"SHOAL_WORKBENCH_PROXY\"\n";
    const CODEX_OWN: &str = "model = \"gpt-5.5\"\napproval_policy = \"on-request\"\n";

    /// The files the old app had written after a switch to a third-party card, each with its permissions.
    #[cfg(unix)]
    const OLD_FILE_MODES: &str = include_str!("resources/modes/fresh-after-third-party.txt");

    fn write(path: &Path, text: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    #[cfg(unix)]
    fn mode(file: &Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(file).unwrap().permissions().mode() & 0o777
    }

    #[test]
    fn a_file_points_at_the_router_by_its_placeholder_or_its_address() {
        assert!(claude_points_at_router(CLAUDE_ROUTED, false));
        assert!(!claude_points_at_router(CLAUDE_OWN, true));
        // the person's own local gateway is not the router, unless the old app says it had the client there
        let local =
            r#"{"env":{"ANTHROPIC_BASE_URL":"http://127.0.0.1:8080","ANTHROPIC_AUTH_TOKEN":"sk"}}"#;
        assert!(!claude_points_at_router(local, false));
        assert!(claude_points_at_router(local, true));
        assert!(!claude_points_at_router("{ broken", true));

        assert!(codex_points_at_router(CODEX_ROUTED, false));
        assert!(!codex_points_at_router(CODEX_OWN, true));
        // the official route through the router carries no placeholder
        assert!(codex_points_at_router(
            "openai_base_url = \"http://127.0.0.1:15821/v1\"\n",
            false
        ));
        // the table the old app left behind when it switched to the official sign-in is not the route taken
        let dormant = "model = \"gpt-5.5\"\n\n[model_providers.custom]\nname = \"custom\"\nbase_url = \"http://127.0.0.1:15821/v1\"\nexperimental_bearer_token = \"SHOAL_WORKBENCH_PROXY\"\n";
        assert!(!codex_points_at_router(dormant, true));

        assert!(gemini_points_at_router(
            "GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:15821\nGEMINI_API_KEY=SHOAL_WORKBENCH_PROXY\n",
            false
        ));
        assert!(!gemini_points_at_router(
            "GEMINI_API_KEY=g-own\nGEMINI_MODEL=gemini-2.5-pro\n",
            true
        ));
    }

    #[cfg(unix)]
    #[test]
    #[serial]
    fn a_file_left_at_the_router_gets_back_what_the_old_app_kept_of_it() {
        let home = TestHome::new();
        let store = DeviceStore::for_device();
        let db = Database::memory().unwrap();
        let claude = home.dir.path().join(".claude/settings.json");
        let codex = home.dir.path().join(".codex/config.toml");
        let gemini = home.dir.path().join(".gemini/.env");
        // each file as it was before the old app first wrote it, kept by the old app; then as a run that did not
        // end cleanly left it
        ensure_first_write_backup(&store, &claude, Some(CLAUDE_OWN.as_bytes())).unwrap();
        ensure_first_write_backup(&store, &codex, Some(CODEX_OWN.as_bytes())).unwrap();
        write(&claude, CLAUDE_ROUTED);
        write(&codex, CODEX_ROUTED);
        write(
            &gemini,
            "GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:15821\nGEMINI_API_KEY=SHOAL_WORKBENCH_PROXY\n",
        );
        write(
            &store.state_path(),
            r#"{"version":1,"apps":{"claude":{"mode":"proxy","attached":true,"proxy_route":"relay"}}}"#,
        );

        let repairs = restore_from_router(&db);
        let told: Vec<(&str, bool)> = repairs
            .iter()
            .map(|r| (r.app.as_str(), r.restored))
            .collect();
        // Gemini CLI's file was never kept: it is named, and left for the person
        assert_eq!(told, [("claude", true), ("codex", true), ("gemini", false)]);
        assert_eq!(std::fs::read_to_string(&claude).unwrap(), CLAUDE_OWN);
        assert_eq!(std::fs::read_to_string(&codex).unwrap(), CODEX_OWN);
        assert!(std::fs::read_to_string(&gemini)
            .unwrap()
            .contains(PROXY_TOKEN_PLACEHOLDER));
        // with the permissions the old app gave each of these files
        for (file, name) in [
            (&claude, ".claude/settings.json"),
            (&codex, ".codex/config.toml"),
        ] {
            let listed = OLD_FILE_MODES
                .lines()
                .find_map(|line| line.strip_prefix(name)?.trim().parse::<u32>().ok())
                .unwrap_or_else(|| panic!("{name} is among the files the old app wrote"));
            assert_eq!(format!("{:o}", mode(file)), listed.to_string(), "{name}");
        }
        // what was found is kept
        let kept = store
            .first_write_backup_dir()
            .parent()
            .unwrap()
            .join("live-router-repair");
        let kept: Vec<String> = std::fs::read_dir(kept)
            .unwrap()
            .map(|e| std::fs::read_to_string(e.unwrap().path()).unwrap())
            .collect();
        assert_eq!(kept.len(), 2);
        assert!(kept.contains(&CLAUDE_ROUTED.to_string()));

        // a second run finds only what it could not restore
        let again = restore_from_router(&db);
        assert_eq!(again.len(), 1);
        assert_eq!(again[0].app, "gemini");
    }

    #[test]
    #[serial]
    fn an_earlier_version_s_backup_is_used_and_one_that_points_at_the_router_is_not() {
        let home = TestHome::new();
        let db = Database::memory().unwrap();
        let claude = home.dir.path().join(".claude/settings.json");
        let codex = home.dir.path().join(".codex/config.toml");
        write(&claude, CLAUDE_ROUTED);
        write(&codex, CODEX_ROUTED);
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO proxy_live_backup (app_type, original_config, backed_up_at)
                 VALUES ('claude', ?1, '2026-10-01T00:00:00Z'), ('codex', ?2, '2026-10-01T00:00:00Z')",
                rusqlite::params![
                    r#"{"env":{"ANTHROPIC_BASE_URL":"https://relay.example","ANTHROPIC_AUTH_TOKEN":"sk-own"},"hooks":{}}"#,
                    // taken while the router already had the file
                    serde_json::json!({ "auth": {}, "config": CODEX_ROUTED }).to_string(),
                ],
            )
            .unwrap();
        }
        let repairs = restore_from_router(&db);
        let told: Vec<(&str, bool)> = repairs
            .iter()
            .map(|r| (r.app.as_str(), r.restored))
            .collect();
        assert_eq!(told, [("claude", true), ("codex", false)]);
        // in the file's own layout, the keys in the backup's order
        assert_eq!(
            std::fs::read_to_string(&claude).unwrap(),
            "{\n  \"env\": {\n    \"ANTHROPIC_BASE_URL\": \"https://relay.example\",\n    \"ANTHROPIC_AUTH_TOKEN\": \"sk-own\"\n  },\n  \"hooks\": {}\n}\n"
        );
        assert_eq!(std::fs::read_to_string(&codex).unwrap(), CODEX_ROUTED);
    }

    #[test]
    #[serial]
    fn files_that_do_not_point_at_the_router_are_left_alone() {
        let home = TestHome::new();
        let db = Database::memory().unwrap();
        let claude = home.dir.path().join(".claude/settings.json");
        write(&claude, CLAUDE_OWN);
        let before = std::fs::metadata(&claude).unwrap().modified().unwrap();
        assert!(restore_from_router(&db).is_empty());
        assert_eq!(
            std::fs::metadata(&claude).unwrap().modified().unwrap(),
            before
        );
        assert!(!home.dir.path().join(".shoal-workbench").exists());
    }
}
