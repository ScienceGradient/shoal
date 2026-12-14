use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::RwLock;

use crate::error::AppError;

/// The person's home folder, with the current folder as the last resort.
///
/// On Windows `dirs::home_dir()` asks the system for the profile folder (`C:\Users\Alice`). The `HOME` variable is
/// not read: Git, Cygwin or MSYS may set it to something else, and the database would seem to be lost.
///
/// Tests and debugging name another home in `SHOAL_WORKBENCH_TEST_HOME`.
pub fn get_home_dir() -> PathBuf {
    if let Some(home) = test_home_override() {
        return home;
    }

    dirs::home_dir().unwrap_or_else(|| {
        log::warn!("The home folder cannot be found; using the current folder");
        PathBuf::from(".")
    })
}

/// Whether the path is a WSL network path (`\\wsl$\Ubuntu\...` or `\\wsl.localhost\Ubuntu\...`). A drive letter
/// mapped to one cannot be told.
#[cfg(windows)]
pub fn is_wsl_path(path: &Path) -> bool {
    use std::path::Prefix;
    if let Some(Component::Prefix(prefix)) = path.components().next() {
        match prefix.kind() {
            Prefix::UNC(server, _) | Prefix::VerbatimUNC(server, _) => {
                let s = server.to_string_lossy();
                s.eq_ignore_ascii_case("wsl$") || s.eq_ignore_ascii_case("wsl.localhost")
            }
            _ => false,
        }
    } else {
        false
    }
}

#[cfg(not(windows))]
pub fn is_wsl_path(_path: &Path) -> bool {
    false
}

/// For tests: SQLite cannot lock a file when the temporary folder is on a WSL share (the nightly WSL2 run), so a
/// test that builds a SQLite fixture on disk skips itself there.
pub fn sqlite_unsupported_in_temp_dir() -> bool {
    let temp = std::env::temp_dir();
    let unsupported = is_wsl_path(&temp);
    if unsupported {
        eprintln!(
            "temp dir {} is a WSL share where SQLite cannot lock; skipping",
            temp.display()
        );
    }
    unsupported
}

/// The home of the app's own named in `SHOAL_WORKBENCH_TEST_HOME`, when one is set (the shell's `own_home`).
pub fn test_home() -> Option<PathBuf> {
    test_home_override()
}

/// The home named in `SHOAL_WORKBENCH_TEST_HOME`. When it is set, no fallback that looks for an existing database
/// may step in, or a test would be led to the person's real data.
///
/// Read with `var_os`: a value that is not Unicode makes the path lossy, but the override still counts.
fn test_home_override() -> Option<PathBuf> {
    let raw = std::env::var_os("SHOAL_WORKBENCH_TEST_HOME")?;
    let lossy = raw.to_string_lossy();
    let trimmed = lossy.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(PathBuf::from(trimmed))
    }
}

/// Claude Code's config folder.
pub fn get_claude_config_dir() -> PathBuf {
    if let Some(custom) = crate::settings::get_claude_override_dir() {
        return custom;
    }

    get_home_dir().join(".claude")
}

/// Where Claude Code keeps its MCP servers and trusted folders by default (`~/.claude.json`).
pub fn get_default_claude_mcp_path() -> PathBuf {
    get_home_dir().join(".claude.json")
}

fn normalize_path_lexically(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();

    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if !normalized.pop() {
                    normalized.push(component.as_os_str());
                }
            }
            Component::Normal(part) => normalized.push(part),
            Component::RootDir | Component::Prefix(_) => normalized.push(component.as_os_str()),
        }
    }

    normalized
}

fn comparable_path_key(path: &Path) -> String {
    #[allow(unused_mut)]
    let mut key = normalize_path_lexically(path).to_string_lossy().to_string();

    #[cfg(windows)]
    {
        key = key.replace('\\', "/");
    }

    while key.len() > 1 && key.ends_with('/') {
        key.pop();
    }

    #[cfg(windows)]
    {
        key.make_ascii_lowercase();
    }

    key
}

fn path_eq_lexical(left: &Path, right: &Path) -> bool {
    comparable_path_key(left) == comparable_path_key(right)
}

/// Returns true when `path` is lexically contained within `base`.
///
/// Both paths are normalized lexically (without hitting the filesystem), so
/// this works for non-existent paths. It is **not** a symlink defense: a
/// symlink inside `base` can still lead a resolved path outside it. Callers
/// that go on to open the file must canonicalize the existing path and
/// re-verify containment.
/// On Windows the comparison is case-insensitive.
pub fn path_is_within(base: &Path, path: &Path) -> bool {
    let base_key = comparable_path_key(base);
    let path_key = comparable_path_key(path);

    if path_key == base_key {
        return true;
    }

    let prefix = format!("{base_key}/");
    path_key.starts_with(&prefix)
}

#[cfg(windows)]
fn derive_wsl_default_mcp_path(dir: &Path) -> Option<PathBuf> {
    use std::path::Prefix;

    let normalized = normalize_path_lexically(dir);
    let mut components = normalized.components();
    let prefix = match components.next()? {
        Component::Prefix(prefix) => prefix,
        _ => return None,
    };

    let server = match prefix.kind() {
        Prefix::UNC(server, _) | Prefix::VerbatimUNC(server, _) => server.to_string_lossy(),
        _ => return None,
    };

    if !server.eq_ignore_ascii_case("wsl$") && !server.eq_ignore_ascii_case("wsl.localhost") {
        return None;
    }

    let mut parts = Vec::new();
    for component in components {
        match component {
            Component::RootDir | Component::CurDir => {}
            Component::Normal(part) => parts.push(part.to_string_lossy().to_string()),
            Component::ParentDir | Component::Prefix(_) => return None,
        }
    }

    let is_wsl_home_default =
        parts.len() == 3 && parts[0] == "home" && !parts[1].is_empty() && parts[2] == ".claude";
    let is_wsl_root_default = parts.len() == 2 && parts[0] == "root" && parts[1] == ".claude";

    if is_wsl_home_default || is_wsl_root_default {
        return normalized
            .parent()
            .map(|parent| parent.join(".claude.json"));
    }

    None
}

/// Derive the WSL-side home directory from a WSL UNC path inside a user's
/// home: `\\wsl$\<distro>\home\<user>\...` -> `\\wsl$\<distro>\home\<user>`,
/// and `\\wsl.localhost\<distro>\root\...` -> `\\wsl.localhost\<distro>\root`.
/// Returns None for non-WSL paths and for WSL paths outside a home directory
/// (e.g. `\\wsl$\<distro>\etc`), where no home can be derived safely.
#[cfg(windows)]
pub fn derive_wsl_home_dir(dir: &Path) -> Option<PathBuf> {
    use std::path::Prefix;

    let normalized = normalize_path_lexically(dir);
    let mut components = normalized.components();
    let prefix = match components.next()? {
        Component::Prefix(prefix) => prefix,
        _ => return None,
    };

    let server = match prefix.kind() {
        Prefix::UNC(server, _) | Prefix::VerbatimUNC(server, _) => server.to_string_lossy(),
        _ => return None,
    };

    if !server.eq_ignore_ascii_case("wsl$") && !server.eq_ignore_ascii_case("wsl.localhost") {
        return None;
    }

    let mut parts = Vec::new();
    for component in components {
        match component {
            Component::RootDir | Component::CurDir => {}
            Component::Normal(part) => parts.push(part.to_string_lossy().to_string()),
            Component::ParentDir | Component::Prefix(_) => return None,
        }
    }

    let home_len = match parts.as_slice() {
        [home, user, ..] if home == "home" && !user.is_empty() => 2,
        [root, ..] if root == "root" => 1,
        _ => return None,
    };

    // Rebuild prefix + root + the first `home_len` components.
    let mut home_dir = PathBuf::new();
    let mut normal_seen = 0usize;
    for component in normalized.components() {
        match component {
            Component::Prefix(_) | Component::RootDir => home_dir.push(component.as_os_str()),
            Component::Normal(_) if normal_seen < home_len => {
                home_dir.push(component.as_os_str());
                normal_seen += 1;
            }
            _ => break,
        }
    }
    Some(home_dir)
}

fn default_mcp_path_for_config_dir(dir: &Path) -> Option<PathBuf> {
    let default_config_dir = get_home_dir().join(".claude");
    if path_eq_lexical(dir, &default_config_dir) {
        return Some(get_default_claude_mcp_path());
    }

    #[cfg(windows)]
    {
        if let Some(path) = derive_wsl_default_mcp_path(dir) {
            return Some(path);
        }
    }

    None
}

fn derive_mcp_path_from_override(dir: &Path) -> PathBuf {
    dir.join(".claude.json")
}

/// Claude Code's `.claude.json`: beside the default config folder, inside one set elsewhere.
pub fn get_claude_mcp_path() -> PathBuf {
    if let Some(custom_dir) = crate::settings::get_claude_override_dir() {
        if let Some(path) = default_mcp_path_for_config_dir(&custom_dir) {
            return path;
        }
        return derive_mcp_path_from_override(&custom_dir);
    }
    get_default_claude_mcp_path()
}

/// Claude Code's main settings file.
pub fn get_claude_settings_path() -> PathBuf {
    let dir = get_claude_config_dir();
    let settings = dir.join("settings.json");
    if settings.exists() {
        return settings;
    }
    // The old name is still used where that file exists
    let legacy = dir.join("claude.json");
    if legacy.exists() {
        return legacy;
    }
    settings
}

/// Codex's config folder (`CODEX_HOME`).
pub fn get_codex_config_dir() -> PathBuf {
    if let Some(custom) = crate::settings::get_codex_override_dir() {
        return custom;
    }

    get_home_dir().join(".codex")
}

pub fn get_codex_auth_path() -> PathBuf {
    get_codex_config_dir().join("auth.json")
}

pub fn get_codex_config_path() -> PathBuf {
    get_codex_config_dir().join("config.toml")
}

/// Gemini CLI's config folder.
pub fn get_gemini_dir() -> PathBuf {
    if let Some(custom) = crate::settings::get_gemini_override_dir() {
        return custom;
    }

    get_home_dir().join(".gemini")
}

pub fn get_gemini_env_path() -> PathBuf {
    get_gemini_dir().join(".env")
}

pub fn get_gemini_settings_path() -> PathBuf {
    get_gemini_dir().join("settings.json")
}

/// Grok Build configuration directory (`~/.grok`).
pub fn get_grok_config_dir() -> PathBuf {
    crate::settings::get_grok_override_dir().unwrap_or_else(|| get_home_dir().join(".grok"))
}

/// Grok Build live configuration path (`~/.grok/config.toml`).
pub fn get_grok_config_path() -> PathBuf {
    get_grok_config_dir().join("config.toml")
}

/// OpenCode's config folder (`~/.config/opencode` on every platform).
pub fn get_opencode_dir() -> PathBuf {
    if let Some(override_dir) = crate::settings::get_opencode_override_dir() {
        return override_dir;
    }

    get_home_dir().join(".config").join("opencode")
}

/// OpenClaw's config folder.
pub fn get_openclaw_dir() -> PathBuf {
    if let Some(override_dir) = crate::settings::get_openclaw_override_dir() {
        return override_dir;
    }

    get_home_dir().join(".openclaw")
}

/// Hermes's config folder, found the way Hermes finds it: the folder set here, then `HERMES_HOME` (trimmed, as it
/// stands, `~` not expanded), then the platform's default (`%LOCALAPPDATA%\hermes` on Windows, `~/.hermes` elsewhere).
pub fn get_hermes_dir() -> PathBuf {
    if let Some(override_dir) = crate::settings::get_hermes_override_dir() {
        return override_dir;
    }

    if let Some(raw) = std::env::var_os("HERMES_HOME") {
        let value = raw.to_string_lossy();
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }

    default_hermes_dir()
}

#[cfg(target_os = "windows")]
fn default_hermes_dir() -> PathBuf {
    windows_local_hermes_dir(std::env::var_os("LOCALAPPDATA").as_deref(), &get_home_dir())
}

#[cfg(not(target_os = "windows"))]
fn default_hermes_dir() -> PathBuf {
    get_home_dir().join(".hermes")
}

/// `%LOCALAPPDATA%\hermes`; with the variable missing, empty or blank, `<home>\AppData\Local\hermes`.
#[cfg(target_os = "windows")]
fn windows_local_hermes_dir(localappdata: Option<&std::ffi::OsStr>, home: &Path) -> PathBuf {
    localappdata
        .map(|value| value.to_string_lossy().trim().to_string())
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join("AppData").join("Local"))
        .join("hermes")
}

static APP_CONFIG_DIR_OVERRIDE: RwLock<Option<PathBuf>> = RwLock::new(None);

/// The data folder a person chose in place of `~/.shoal-workbench`, as the shell read it at startup.
pub fn get_app_config_dir_override() -> Option<PathBuf> {
    APP_CONFIG_DIR_OVERRIDE.read().ok()?.clone()
}

pub fn set_app_config_dir_override(dir: Option<PathBuf>) {
    if let Ok(mut guard) = APP_CONFIG_DIR_OVERRIDE.write() {
        *guard = dir;
    }
}

/// The app's data folder (`~/.shoal-workbench`).
pub fn get_app_config_dir() -> PathBuf {
    if let Some(custom) = get_app_config_dir_override() {
        return custom;
    }

    let default_dir = get_home_dir().join(".shoal-workbench");

    // A test home has no database of its own, so the fallback below would lead the test to the database under the
    // runner's real HOME: it must not run at all.
    #[cfg(windows)]
    if test_home_override().is_some() {
        return default_dir;
    }

    // v3.10.3 may have made its database under `HOME/.shoal-workbench` where `HOME` was set to something other
    // than the profile folder. That place is used only while the default one has no database.
    #[cfg(windows)]
    {
        let default_db = default_dir.join("shoal-workbench.db");
        if !default_db.exists() {
            if let Ok(home_env) = std::env::var("HOME") {
                let trimmed = home_env.trim();
                if !trimmed.is_empty() {
                    let legacy_dir = PathBuf::from(trimmed).join(".shoal-workbench");
                    if legacy_dir.join("shoal-workbench.db").exists() {
                        log::info!(
                            "Detected v3.10.3 legacy database at {}, using it instead of {}",
                            legacy_dir.display(),
                            default_dir.display()
                        );
                        return legacy_dir;
                    }
                }
            }
        }
    }

    default_dir
}

pub fn read_json_file<T: for<'a> Deserialize<'a>>(path: &Path) -> Result<T, AppError> {
    if !path.exists() {
        return Err(AppError::Config(format!("文件不存在: {}", path.display())));
    }

    let content = fs::read_to_string(path).map_err(|e| AppError::io(path, e))?;

    serde_json::from_str(&content).map_err(|e| AppError::json(path, e))
}

/// Sorts the keys of every object, so that the same value is always written as the same bytes.
fn sort_json_keys(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut sorted_map = Map::new();
            let mut keys: Vec<_> = map.keys().collect();
            keys.sort();
            for key in keys {
                sorted_map.insert(key.clone(), sort_json_keys(&map[key]));
            }
            Value::Object(sorted_map)
        }
        Value::Array(arr) => Value::Array(arr.iter().map(sort_json_keys).collect()),
        other => other.clone(),
    }
}

/// Writes a JSON file and returns the bytes written.
pub fn write_json_file_with_contents<T: Serialize>(
    path: &Path,
    data: &T,
) -> Result<Vec<u8>, AppError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| AppError::io(parent, e))?;
    }

    let contents = sorted_json_bytes(data)?;
    atomic_write(path, &contents)?;
    Ok(contents)
}

pub fn sorted_json_bytes<T: Serialize>(data: &T) -> Result<Vec<u8>, AppError> {
    let value = serde_json::to_value(data).map_err(|e| AppError::JsonSerialize { source: e })?;
    let sorted_value = sort_json_keys(&value);
    let json = serde_json::to_string_pretty(&sorted_value)
        .map_err(|e| AppError::JsonSerialize { source: e })?;
    Ok(json.into_bytes())
}

/// Writes a JSON file, its keys sorted.
pub fn write_json_file<T: Serialize>(path: &Path, data: &T) -> Result<(), AppError> {
    write_json_file_with_contents(path, data).map(|_| ())
}

/// As [`write_json_file`], for a file that holds a key (Codex's `auth.json`, Claude Code's `settings.json`): mode
/// 600 on Unix whether the file is new or replaced. A plain write makes a new file 644, readable by others on the
/// computer.
pub fn write_json_file_private<T: Serialize>(path: &Path, data: &T) -> Result<(), AppError> {
    atomic_write_private(path, &sorted_json_bytes(data)?)
}

/// Writes a text file (TOML, plain text) whole or not at all.
pub fn write_text_file(path: &Path, data: &str) -> Result<(), AppError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| AppError::io(parent, e))?;
    }
    atomic_write(path, data.as_bytes())
}

/// As [`write_text_file`], for a file that holds a key (a client's `config.toml` with a third party's key in it):
/// mode 600 on Unix.
pub fn write_text_file_private(path: &Path, data: &str) -> Result<(), AppError> {
    atomic_write_private(path, data.as_bytes())
}

/// Writes to a temporary file and renames it over the target, so the target is never half written.
pub fn atomic_write(path: &Path, data: &[u8]) -> Result<(), AppError> {
    atomic_write_with_unix_mode(path, data, None)
}

/// As [`atomic_write`], for a file that holds a key: mode 600 on Unix whether the file is new or replaced.
pub fn atomic_write_private(path: &Path, data: &[u8]) -> Result<(), AppError> {
    atomic_write_with_unix_mode(path, data, Some(0o600))
}

/// Makes the folder and, on Unix, sets it to mode 700: only its owner reads what is kept in it.
pub fn create_dir_private(dir: &Path) -> Result<(), AppError> {
    fs::create_dir_all(dir).map_err(|e| AppError::io(dir, e))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
            .map_err(|e| AppError::io(dir, e))?;
    }
    Ok(())
}

fn atomic_write_with_unix_mode(
    path: &Path,
    data: &[u8],
    unix_mode: Option<u32>,
) -> Result<(), AppError> {
    stage_write(path, data, unix_mode, false)?.commit()
}

/// A temporary file that is written and has not yet replaced its target: the first half of an atomic write. An
/// operation over several files stages them all, records what it means to do, then commits each.
#[derive(Debug)]
pub struct StagedWrite {
    tmp: PathBuf,
    path: PathBuf,
}

impl StagedWrite {
    pub fn tmp_path(&self) -> &Path {
        &self.tmp
    }

    /// Replaces the target with the temporary file, and removes the temporary file when that fails.
    pub fn commit(self) -> Result<(), AppError> {
        commit_staged(&self.tmp, &self.path).inspect_err(|_| {
            let _ = fs::remove_file(&self.tmp);
        })
    }
}

/// Writes the temporary file. On Unix, with `unix_mode` `None` it takes the target's present permissions. With
/// `durable` it is synced to disk before returning, for a caller that recovers from it after a crash.
pub fn stage_write(
    path: &Path,
    data: &[u8],
    unix_mode: Option<u32>,
    durable: bool,
) -> Result<StagedWrite, AppError> {
    #[cfg(not(unix))]
    let _ = unix_mode;

    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| AppError::io(parent, e))?;
    }

    let parent = path
        .parent()
        .ok_or_else(|| AppError::Config("无效的路径".to_string()))?;
    let file_name = path
        .file_name()
        .ok_or_else(|| AppError::Config("无效的文件名".to_string()))?
        .to_string_lossy()
        .to_string();
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    static TEMP_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let (tmp, mut file) = (|| -> Result<(PathBuf, fs::File), AppError> {
        let mut last_collision = None;
        for _ in 0..16 {
            let counter = TEMP_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let candidate = parent.join(format!(
                "{file_name}.tmp.{}.{ts}.{counter}",
                std::process::id()
            ));
            let mut options = fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            if let Some(mode) = unix_mode {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(mode);
            }
            match options.open(&candidate) {
                Ok(file) => return Ok((candidate, file)),
                Err(source) if source.kind() == std::io::ErrorKind::AlreadyExists => {
                    last_collision = Some((candidate, source));
                }
                Err(source) => return Err(AppError::io(&candidate, source)),
            }
        }

        let (candidate, source) = last_collision.expect("temporary filename loop must run");
        Err(AppError::io(&candidate, source))
    })()?;

    let written = file
        .write_all(data)
        .and_then(|_| file.flush())
        .and_then(|_| if durable { file.sync_all() } else { Ok(()) });
    if let Err(source) = written {
        drop(file);
        let _ = fs::remove_file(&tmp);
        return Err(AppError::io(&tmp, source));
    }
    drop(file);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Some(mode) = unix_mode {
            if let Err(source) = fs::set_permissions(&tmp, fs::Permissions::from_mode(mode)) {
                let _ = fs::remove_file(&tmp);
                return Err(AppError::io(&tmp, source));
            }
        } else if let Ok(meta) = fs::metadata(path) {
            let perm = meta.permissions().mode();
            let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(perm));
        }
    }

    Ok(StagedWrite {
        tmp,
        path: path.to_path_buf(),
    })
}

/// The second half of an atomic write: `tmp` replaces `path`. Recovery after a crash commits a temporary file left
/// behind with it too.
///
/// When it fails the temporary file stays: a caller that recorded it rolls forward from it later (a target that
/// was busy or read-only is mostly writable afterwards). A caller doing a single atomic write removes it itself.
pub fn commit_staged(tmp: &Path, path: &Path) -> Result<(), AppError> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::{
            Foundation::ERROR_NOT_SUPPORTED, Storage::FileSystem::ReplaceFileW,
        };

        // WSL UNC paths reject ReplaceFileW with ERROR_NOT_SUPPORTED (50) on
        // every attempt; treat it as failed up front and let the rename
        // fallback below do the work, instead of burning the syscall (and the
        // retry loop) on each write.
        let skip_replace = is_wsl_path(path);

        let replaced: Vec<u16> = path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let replacement: Vec<u16> = tmp
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let mut completed = false;
        let mut last_error = None;

        for _ in 0..3 {
            // SAFETY: both path buffers are NUL-terminated UTF-16 and remain alive for the
            // duration of the call. Backup, exclusion, and reserved pointers are intentionally null.
            let replaced_ok = if skip_replace {
                0
            } else {
                unsafe {
                    ReplaceFileW(
                        replaced.as_ptr(),
                        replacement.as_ptr(),
                        std::ptr::null(),
                        0,
                        std::ptr::null(),
                        std::ptr::null(),
                    )
                }
            };
            if replaced_ok != 0 {
                completed = true;
                break;
            }

            let replace_error = std::io::Error::last_os_error();
            // WSL UNC paths reject ReplaceFileW with ERROR_NOT_SUPPORTED (50).
            // std::fs::rename uses a different replace-existing API on Windows.
            let replace_not_supported =
                skip_replace || replace_error.raw_os_error() == Some(ERROR_NOT_SUPPORTED as i32);
            if replace_error.kind() != std::io::ErrorKind::NotFound && !replace_not_supported {
                last_error = Some(replace_error);
                break;
            }

            match fs::rename(tmp, path) {
                Ok(()) => {
                    completed = true;
                    break;
                }
                Err(source)
                    if matches!(
                        source.kind(),
                        std::io::ErrorKind::AlreadyExists | std::io::ErrorKind::PermissionDenied
                    ) =>
                {
                    last_error = Some(source);
                }
                Err(source) => {
                    last_error = Some(source);
                    break;
                }
            }
        }

        if !completed {
            let source = last_error.unwrap_or_else(std::io::Error::last_os_error);
            return Err(AppError::IoContext {
                context: format!("原子替换失败: {} -> {}", tmp.display(), path.display()),
                source,
            });
        }
    }

    #[cfg(not(windows))]
    {
        if let Err(source) = fs::rename(tmp, path) {
            return Err(AppError::IoContext {
                context: format!("原子替换失败: {} -> {}", tmp.display(), path.display()),
                source,
            });
        }
    }
    Ok(())
}

pub fn copy_file(from: &Path, to: &Path) -> Result<(), AppError> {
    fs::copy(from, to).map_err(|e| AppError::IoContext {
        context: format!("复制文件失败 ({} -> {})", from.display(), to.display()),
        source: e,
    })?;
    Ok(())
}

pub fn delete_file(path: &Path) -> Result<(), AppError> {
    if path.exists() {
        fs::remove_file(path).map_err(|e| AppError::io(path, e))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One lock for every test that changes `HOME` or `SHOAL_WORKBENCH_TEST_HOME`. Only the Windows test below
    /// uses it so far.
    #[cfg(windows)]
    fn env_lock() -> &'static std::sync::Mutex<()> {
        use std::sync::OnceLock;
        static LOCK: OnceLock<std::sync::Mutex<()>> = OnceLock::new();
        LOCK.get_or_init(|| std::sync::Mutex::new(()))
    }

    fn assert_atomic_write_replaces_existing_file(dir: &Path) {
        let path = dir.join("atomic-write-contract.json");
        std::fs::write(&path, b"old contents").unwrap();

        atomic_write(&path, b"new contents").unwrap();

        assert_eq!(std::fs::read(&path).unwrap(), b"new contents");
        let tmp_prefix = "atomic-write-contract.json.tmp.";
        let leftovers: Vec<_> = std::fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap())
            .filter(|entry| entry.file_name().to_string_lossy().starts_with(tmp_prefix))
            .map(|entry| entry.path())
            .collect();
        assert!(
            leftovers.is_empty(),
            "temporary files remain: {leftovers:?}"
        );
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn atomic_write_replaces_existing_file() {
        let dir = tempfile::tempdir().unwrap();
        assert_atomic_write_replaces_existing_file(dir.path());
    }

    #[test]
    fn a_failed_replace_keeps_the_staged_file_for_recovery() {
        let dir = tempfile::tempdir().unwrap();
        // The target is a folder that is not empty: replacing it must fail.
        let path = dir.path().join("target");
        std::fs::create_dir(&path).unwrap();
        std::fs::write(path.join("occupied"), b"x").unwrap();
        let staged = stage_write(&path, b"new contents", Some(0o600), false).unwrap();
        let tmp = staged.tmp_path().to_path_buf();

        assert!(commit_staged(&tmp, &path).is_err());
        assert_eq!(std::fs::read(&tmp).unwrap(), b"new contents");

        // A single atomic write leaves no temporary file.
        assert!(staged.commit().is_err());
        assert!(!tmp.exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_private_write_is_mode_600_whether_the_file_is_new_or_replaced() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;

        let fresh = dir.path().join("fresh.json");
        atomic_write_private(&fresh, b"{}").unwrap();
        assert_eq!(mode(&fresh), 0o600);

        let loose = dir.path().join("loose.toml");
        fs::write(&loose, "a = 1").unwrap();
        fs::set_permissions(&loose, fs::Permissions::from_mode(0o644)).unwrap();
        write_text_file_private(&loose, "a = 2").unwrap();
        assert_eq!(mode(&loose), 0o600);

        let folder = dir.path().join("kept");
        create_dir_private(&folder).unwrap();
        assert_eq!(mode(&folder), 0o700);
    }

    #[cfg(windows)]
    #[test]
    fn atomic_write_preserves_destination_when_windows_replace_fails() {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        std::fs::write(&path, b"old contents").unwrap();
        let held_file = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .open(&path)
            .unwrap();

        let result = atomic_write(&path, b"new contents");

        assert!(result.is_err());
        drop(held_file);
        assert_eq!(std::fs::read(&path).unwrap(), b"old contents");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "requires SHOAL_WORKBENCH_WSL_TEST_DIR to point to a WSL2 UNC directory"]
    fn atomic_write_replaces_existing_wsl_unc_file() {
        let root = PathBuf::from(
            std::env::var_os("SHOAL_WORKBENCH_WSL_TEST_DIR")
                .expect("SHOAL_WORKBENCH_WSL_TEST_DIR must be set"),
        );
        let home = get_home_dir();
        let temp = std::env::temp_dir();
        for (name, path) in [
            ("test root", root.as_path()),
            ("test home", home.as_path()),
            ("temporary directory", temp.as_path()),
        ] {
            let unc = path.to_string_lossy();
            assert!(
                unc.starts_with(r"\\wsl.localhost\") || unc.starts_with(r"\\wsl$\"),
                "expected {name} to be a WSL UNC path, got {unc}"
            );
            assert!(
                path.starts_with(&root),
                "expected {name} to be under {}, got {unc}",
                root.display()
            );
        }

        let dir = tempfile::Builder::new()
            .prefix("atomic-write-contract-")
            .tempdir_in(&root)
            .unwrap();
        assert_atomic_write_replaces_existing_file(dir.path());
    }

    #[test]
    fn derive_mcp_path_from_override_uses_config_dir_for_custom_path() {
        let override_dir = PathBuf::from("/tmp/profile/.claude");
        let derived = derive_mcp_path_from_override(&override_dir);
        assert_eq!(derived, PathBuf::from("/tmp/profile/.claude/.claude.json"));
    }

    #[test]
    fn derive_mcp_path_from_override_uses_config_dir_for_non_hidden_folder() {
        let override_dir = PathBuf::from("/data/claude-config");
        let derived = derive_mcp_path_from_override(&override_dir);
        assert_eq!(derived, PathBuf::from("/data/claude-config/.claude.json"));
    }

    #[test]
    fn derive_mcp_path_from_override_supports_relative_rootless_dir() {
        let override_dir = PathBuf::from("claude");
        let derived = derive_mcp_path_from_override(&override_dir);
        assert_eq!(derived, PathBuf::from("claude/.claude.json"));
    }

    #[test]
    fn derive_mcp_path_from_root_like_dir_uses_root_file() {
        let override_dir = PathBuf::from("/");
        let derived = derive_mcp_path_from_override(&override_dir);
        assert_eq!(derived, PathBuf::from("/.claude.json"));
    }

    #[test]
    fn derive_mcp_path_from_override_preserves_leading_parent_dirs() {
        let override_dir = PathBuf::from("../../profiles/work/.claude");
        let derived = derive_mcp_path_from_override(&override_dir);
        assert_eq!(derived, override_dir.join(".claude.json"));
    }

    #[cfg(windows)]
    #[test]
    fn wsl_unc_home_default_uses_split_mcp_path() {
        let override_dir = PathBuf::from(r"\\wsl$\Ubuntu\home\travis\.claude");
        let derived = default_mcp_path_for_config_dir(&override_dir)
            .expect("WSL home default should use split MCP path");
        assert_eq!(
            derived,
            PathBuf::from(r"\\wsl$\Ubuntu\home\travis\.claude.json")
        );
    }

    #[cfg(windows)]
    #[test]
    fn wsl_unc_root_default_uses_split_mcp_path() {
        let override_dir = PathBuf::from(r"\\wsl.localhost\Ubuntu\root\.claude");
        let derived = default_mcp_path_for_config_dir(&override_dir)
            .expect("WSL root default should use split MCP path");
        assert_eq!(
            derived,
            PathBuf::from(r"\\wsl.localhost\Ubuntu\root\.claude.json")
        );
    }

    #[cfg(windows)]
    #[test]
    fn derive_wsl_home_dir_from_opencode_config_dir() {
        let dir = PathBuf::from(r"\\wsl.localhost\Ubuntu-26.04\home\travis\.config\opencode");
        let home = derive_wsl_home_dir(&dir).expect("WSL home should be derived");
        assert_eq!(
            home,
            PathBuf::from(r"\\wsl.localhost\Ubuntu-26.04\home\travis")
        );
    }

    #[cfg(windows)]
    #[test]
    fn derive_wsl_home_dir_supports_wsl_dollar_and_root() {
        let dir = PathBuf::from(r"\\wsl$\Ubuntu\root\.config\opencode");
        let home = derive_wsl_home_dir(&dir).expect("WSL root home should be derived");
        assert_eq!(home, PathBuf::from(r"\\wsl$\Ubuntu\root"));
    }

    #[cfg(windows)]
    #[test]
    fn derive_wsl_home_dir_rejects_non_home_and_non_wsl_paths() {
        assert_eq!(
            derive_wsl_home_dir(&PathBuf::from(r"\\wsl$\Ubuntu\etc\opencode")),
            None
        );
        assert_eq!(
            derive_wsl_home_dir(&PathBuf::from(r"C:\Users\travis\.config\opencode")),
            None
        );
    }

    #[cfg(windows)]
    #[test]
    fn wsl_unc_custom_dir_uses_nested_mcp_path() {
        let override_dir = PathBuf::from(r"\\wsl$\Ubuntu\opt\claude\.claude");
        assert!(default_mcp_path_for_config_dir(&override_dir).is_none());
        assert_eq!(
            derive_mcp_path_from_override(&override_dir),
            PathBuf::from(r"\\wsl$\Ubuntu\opt\claude\.claude\.claude.json")
        );
    }

    #[test]
    fn sort_json_keys_sorts_top_level_object() {
        let input = serde_json::json!({
            "z": 1,
            "a": 2,
            "m": 3,
        });
        let sorted = sort_json_keys(&input);
        let serialized = serde_json::to_string(&sorted).unwrap();
        assert_eq!(serialized, r#"{"a":2,"m":3,"z":1}"#);
    }

    #[test]
    fn sort_json_keys_recurses_into_nested_objects() {
        let input = serde_json::json!({
            "outer_b": {"z": 1, "a": 2},
            "outer_a": {"y": 3, "b": 4},
        });
        let sorted = sort_json_keys(&input);
        let serialized = serde_json::to_string(&sorted).unwrap();
        assert_eq!(
            serialized,
            r#"{"outer_a":{"b":4,"y":3},"outer_b":{"a":2,"z":1}}"#
        );
    }

    #[test]
    fn sort_json_keys_preserves_array_order() {
        let input = serde_json::json!([3, 1, 2]);
        let sorted = sort_json_keys(&input);
        let serialized = serde_json::to_string(&sorted).unwrap();
        assert_eq!(serialized, "[3,1,2]");
    }

    #[test]
    fn sort_json_keys_sorts_objects_inside_arrays_but_keeps_array_order() {
        let input = serde_json::json!([
            {"z": 1, "a": 2},
            {"y": 3, "b": 4},
        ]);
        let sorted = sort_json_keys(&input);
        let serialized = serde_json::to_string(&sorted).unwrap();
        assert_eq!(serialized, r#"[{"a":2,"z":1},{"b":4,"y":3}]"#);
    }

    #[test]
    fn sort_json_keys_passes_through_primitives() {
        let cases = vec![
            serde_json::json!("hello"),
            serde_json::json!(42),
            serde_json::json!(3.5),
            serde_json::json!(true),
            serde_json::json!(null),
        ];
        for value in cases {
            let sorted = sort_json_keys(&value);
            assert_eq!(sorted, value);
        }
    }

    #[test]
    fn sort_json_keys_handles_empty_collections() {
        let empty_obj = serde_json::json!({});
        assert_eq!(
            serde_json::to_string(&sort_json_keys(&empty_obj)).unwrap(),
            "{}"
        );

        let empty_arr = serde_json::json!([]);
        assert_eq!(
            serde_json::to_string(&sort_json_keys(&empty_arr)).unwrap(),
            "[]"
        );
    }

    #[test]
    fn sort_json_keys_produces_identical_output_for_different_insertion_orders() {
        // The same value is written as the same bytes whatever order its keys were put in.
        let mut a = Map::new();
        a.insert("env".to_string(), serde_json::json!({"PATH": "/usr/bin"}));
        a.insert("model".to_string(), serde_json::json!("claude-sonnet-4-5"));
        a.insert("permissions".to_string(), serde_json::json!({"allow": []}));

        let mut b = Map::new();
        b.insert("permissions".to_string(), serde_json::json!({"allow": []}));
        b.insert("model".to_string(), serde_json::json!("claude-sonnet-4-5"));
        b.insert("env".to_string(), serde_json::json!({"PATH": "/usr/bin"}));

        let sorted_a = sort_json_keys(&Value::Object(a));
        let sorted_b = sort_json_keys(&Value::Object(b));

        assert_eq!(
            serde_json::to_string(&sorted_a).unwrap(),
            serde_json::to_string(&sorted_b).unwrap(),
        );
    }

    /// `SHOAL_WORKBENCH_TEST_HOME` wins over the v3.10.3 `HOME` fallback. That fallback looks only for a database
    /// in the default place, a test's temporary home has none, and the runner's HOME often does: the test would
    /// read and write a real person's data.
    #[cfg(windows)]
    #[test]
    #[serial_test::serial]
    fn test_home_short_circuits_the_home_legacy_fallback() {
        let _guard = env_lock().lock().unwrap_or_else(|e| e.into_inner());

        // HOME points elsewhere and a database is there: the shape that sets off the fallback
        let legacy_home = tempfile::tempdir().expect("tempdir");
        let legacy_dir = legacy_home.path().join(".shoal-workbench");
        std::fs::create_dir_all(&legacy_dir).expect("create legacy dir");
        std::fs::write(legacy_dir.join("shoal-workbench.db"), b"legacy").expect("seed legacy db");

        let test_home = tempfile::tempdir().expect("tempdir");
        let saved_home = std::env::var_os("HOME");
        let saved_test_home = std::env::var_os("SHOAL_WORKBENCH_TEST_HOME");

        std::env::set_var("HOME", legacy_home.path());
        std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", test_home.path());

        let dir = get_app_config_dir();

        match saved_test_home {
            Some(value) => std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", value),
            None => std::env::remove_var("SHOAL_WORKBENCH_TEST_HOME"),
        }
        match saved_home {
            Some(value) => std::env::set_var("HOME", value),
            None => std::env::remove_var("HOME"),
        }

        let expected = test_home.path().join(".shoal-workbench");
        assert_eq!(
            dir, expected,
            "the test home comes first: no fallback to the old database under HOME"
        );
    }
}
