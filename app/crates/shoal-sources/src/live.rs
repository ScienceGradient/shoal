//! Writing into a client's own files, the few times the app does: a folder's trust, and the one-time repair of a
//! file the old app's router left pointing at itself.
//!
//! One write: read the bytes, parse them (a file that cannot be parsed is never written over), change only what the
//! patch names, keep a copy of the file as it was before the app's first write to it, write a temporary file beside
//! it, read the file once more and rename only if it has not changed in between; if it has, start again from what it
//! now holds. The app's own writers of one client take turns ([`lock_app`]); the client itself does not, so a write
//! of its own landing between the last read and the rename can still be lost.

use std::collections::HashSet;
use std::fmt;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::{Condvar, Mutex, OnceLock};

use serde::Serialize;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use toml_edit::{DocumentMut, Item, Table, TableLike};

use shoal_base::config::{atomic_write_private, stage_write};
use shoal_base::error::AppError;

/// How often a write starts again because the file changed under it, before it gives up.
const MAX_REPLANS: usize = 3;

/// Where a key is in a document: the keys from the root down. A key may hold a dot (a folder's path), so this is
/// not a dotted string.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct KeyPath(pub Vec<String>);

impl KeyPath {
    pub fn new(segments: &[&str]) -> Self {
        Self(segments.iter().map(|s| (*s).to_string()).collect())
    }

    pub fn root() -> Self {
        Self(Vec::new())
    }

    fn split_last(&self) -> Option<(&[String], &String)> {
        self.0.split_last().map(|(last, parent)| (parent, last))
    }
}

impl fmt::Display for KeyPath {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.0.is_empty() {
            return f.write_str("<root>");
        }
        f.write_str(&self.0.join("."))
    }
}

/// A file's new content, worked out in memory from what it holds now (`None`: there is no file).
pub trait LivePatch {
    fn apply(&self, path: &Path, pre: Option<&[u8]>) -> Result<Vec<u8>, LiveWriteError>;
}

/// The whole file, whatever it holds now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WholeFile(pub Vec<u8>);

impl LivePatch for WholeFile {
    fn apply(&self, _path: &Path, _pre: Option<&[u8]>) -> Result<Vec<u8>, LiveWriteError> {
        Ok(self.0.clone())
    }
}

#[derive(Debug, thiserror::Error)]
pub enum LiveWriteError {
    /// The file cannot be parsed. Line and column count from 1.
    #[error("无法解析 {path}（第 {line} 行第 {column} 列）: {message}")]
    Parse {
        path: PathBuf,
        line: usize,
        column: usize,
        message: String,
    },
    /// It parses, but the place to change is not what it should be: `env` a string, say, not an object.
    #[error("{path} 里的 {key_path} 不是{expected}，为避免覆盖你的配置，没有写入")]
    Shape {
        path: PathBuf,
        key_path: KeyPath,
        expected: &'static str,
    },
    #[error("IO 错误: {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    /// The file kept changing over several reads.
    #[error("{path} 在写入过程中一直被其他程序修改，没有写入")]
    Conflict { path: PathBuf },
}

impl From<LiveWriteError> for AppError {
    fn from(err: LiveWriteError) -> Self {
        match err {
            LiveWriteError::Parse {
                path,
                line,
                column,
                message,
            } => AppError::localized(
                "live.parse_error",
                format!(
                    "无法解析 {}（第 {line} 行第 {column} 列）：{message}。为避免覆盖你的配置，本次没有写入任何文件",
                    path.display()
                ),
                format!(
                    "Cannot parse {} (line {line}, column {column}): {message}. Nothing was written, so your configuration is unchanged",
                    path.display()
                ),
            ),
            LiveWriteError::Shape {
                path,
                key_path,
                expected,
            } => AppError::localized(
                "live.shape_error",
                format!(
                    "{} 里的 {key_path} 不是{expected}。为避免覆盖你的配置，本次没有写入任何文件",
                    path.display()
                ),
                format!(
                    "{key_path} in {} is not {}. Nothing was written, so your configuration is unchanged",
                    path.display(),
                    expected_en(expected)
                ),
            ),
            LiveWriteError::Io { path, source } => AppError::io(&path, source),
            LiveWriteError::Conflict { path } => AppError::Conflict(format!(
                "{} 在写入过程中一直被其他程序修改",
                path.display()
            )),
        }
    }
}

fn expected_en(expected: &str) -> &'static str {
    match expected {
        "对象" => "an object",
        "表" => "a table",
        _ => "the expected type",
    }
}

/// A byte offset as (line, column), both from 1.
fn line_column(text: &str, offset: usize) -> (usize, usize) {
    let offset = offset.min(text.len());
    let before = &text[..offset];
    let line = before.matches('\n').count() + 1;
    let column = before.rfind('\n').map_or(before.chars().count(), |nl| {
        before[nl + 1..].chars().count()
    }) + 1;
    (line, column)
}

fn decode_utf8<'a>(path: &Path, bytes: &'a [u8]) -> Result<&'a str, LiveWriteError> {
    std::str::from_utf8(bytes).map_err(|err| {
        let (line, column) = line_column(
            std::str::from_utf8(&bytes[..err.valid_up_to()]).unwrap_or_default(),
            err.valid_up_to(),
        );
        LiveWriteError::Parse {
            path: path.to_path_buf(),
            line,
            column,
            message: "不是 UTF-8 文本".to_string(),
        }
    })
}

fn split(key_path: &KeyPath) -> (&[String], &String) {
    key_path
        .split_last()
        .expect("patch paths must name a key, not the document root")
}

/// A change to a JSON file (`~/.claude.json`, Gemini CLI's `trustedFolders.json`). `serde_json` keeps the keys in
/// the file's order (`preserve_order`); a value there is changed in place and a new key goes to the end of its
/// object. The indent, the line endings and the last newline stay as they were; escapes and the spelling of numbers
/// may be normalized by the first write, and later writes are byte-stable.
#[derive(Clone, Default)]
pub struct JsonPatch {
    /// Set whatever is there; missing parents are made.
    pub set: Vec<(KeyPath, Value)>,
    /// Written only where the key is missing.
    pub seed: Vec<(KeyPath, Value)>,
}

impl JsonPatch {
    pub fn apply_to(&self, path: &Path, doc: &mut Value) -> Result<(), LiveWriteError> {
        for (key_path, value) in &self.set {
            let (parent, key) = split(key_path);
            let map = ensure_object_mut(path, doc, parent)?;
            match map.get_mut(key) {
                Some(slot) => *slot = value.clone(),
                None => {
                    map.insert(key.clone(), value.clone());
                }
            }
        }
        for (key_path, value) in &self.seed {
            let (parent, key) = split(key_path);
            let map = ensure_object_mut(path, doc, parent)?;
            if !map.contains_key(key) {
                map.insert(key.clone(), value.clone());
            }
        }
        Ok(())
    }
}

impl LivePatch for JsonPatch {
    fn apply(&self, path: &Path, pre: Option<&[u8]>) -> Result<Vec<u8>, LiveWriteError> {
        let (mut doc, style) = parse_json(path, pre)?;
        self.apply_to(path, &mut doc)?;
        serialize_json(path, &doc, &style)
    }
}

/// How the file was laid out, kept when it is written again.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsonStyle {
    indent: Vec<u8>,
    trailing_newline: bool,
    crlf: bool,
    bom: bool,
}

impl Default for JsonStyle {
    fn default() -> Self {
        Self {
            indent: b"  ".to_vec(),
            trailing_newline: false,
            crlf: false,
            bom: false,
        }
    }
}

/// Parses what the file holds. No file, or only blanks, is an empty object (the one "empty start" allowed); a top
/// level that is not an object is refused, never written over.
pub fn parse_json(path: &Path, pre: Option<&[u8]>) -> Result<(Value, JsonStyle), LiveWriteError> {
    let Some(bytes) = pre else {
        return Ok((Value::Object(Map::new()), JsonStyle::default()));
    };
    let text = decode_utf8(path, bytes)?;
    let (bom, text) = match text.strip_prefix('\u{feff}') {
        Some(rest) => (true, rest),
        None => (false, text),
    };
    if text.trim().is_empty() {
        return Ok((
            Value::Object(Map::new()),
            JsonStyle {
                bom,
                ..JsonStyle::default()
            },
        ));
    }

    let doc: Value = serde_json::from_str(text).map_err(|err| LiveWriteError::Parse {
        path: path.to_path_buf(),
        line: err.line(),
        column: err.column(),
        message: err.to_string(),
    })?;
    if !doc.is_object() {
        return Err(LiveWriteError::Shape {
            path: path.to_path_buf(),
            key_path: KeyPath::root(),
            expected: "对象",
        });
    }

    let style = JsonStyle {
        indent: detect_indent(text).unwrap_or_else(|| b"  ".to_vec()),
        trailing_newline: text.ends_with('\n'),
        crlf: text.contains("\r\n"),
        bom,
    };
    Ok((doc, style))
}

pub fn serialize_json(
    path: &Path,
    doc: &Value,
    style: &JsonStyle,
) -> Result<Vec<u8>, LiveWriteError> {
    let mut out = Vec::new();
    let formatter = serde_json::ser::PrettyFormatter::with_indent(&style.indent);
    let mut serializer = serde_json::Serializer::with_formatter(&mut out, formatter);
    doc.serialize(&mut serializer)
        .map_err(|err| LiveWriteError::Io {
            path: path.to_path_buf(),
            source: std::io::Error::other(err),
        })?;
    if style.trailing_newline {
        out.push(b'\n');
    }
    if style.crlf {
        let mut converted = Vec::with_capacity(out.len() + out.len() / 16);
        for byte in out {
            if byte == b'\n' {
                converted.push(b'\r');
            }
            converted.push(byte);
        }
        out = converted;
    }
    if style.bom {
        let mut with_bom = "\u{feff}".as_bytes().to_vec();
        with_bom.extend_from_slice(&out);
        out = with_bom;
    }
    Ok(out)
}

/// The first indented line's leading blanks are one level of indent. Spaces mixed with tabs are not taken: two
/// spaces instead.
fn detect_indent(text: &str) -> Option<Vec<u8>> {
    text.lines().skip(1).find_map(|line| {
        let content = line.trim_start();
        if content.is_empty() {
            return None;
        }
        let leading = &line[..line.len() - content.len()];
        let uniform = leading.bytes().all(|b| b == b' ') || leading.bytes().all(|b| b == b'\t');
        (!leading.is_empty() && uniform).then(|| leading.as_bytes().to_vec())
    })
}

fn json_shape_error(path: &Path, segments: &[String]) -> LiveWriteError {
    LiveWriteError::Shape {
        path: path.to_path_buf(),
        key_path: KeyPath(segments.to_vec()),
        expected: "对象",
    }
}

/// The object at the path; levels that are missing are added at the end of the object they belong in.
fn ensure_object_mut<'a>(
    path: &Path,
    doc: &'a mut Value,
    segments: &[String],
) -> Result<&'a mut Map<String, Value>, LiveWriteError> {
    let mut current = doc;
    for (depth, segment) in segments.iter().enumerate() {
        let map = current
            .as_object_mut()
            .ok_or_else(|| json_shape_error(path, &segments[..depth]))?;
        current = map
            .entry(segment.clone())
            .or_insert_with(|| Value::Object(Map::new()));
    }
    current
        .as_object_mut()
        .ok_or_else(|| json_shape_error(path, segments))
}

/// A change to a TOML file (Codex's `config.toml`), through `toml_edit`: comments, blank lines, the way keys are
/// written and where tables stand all stay; only what the patch names is added.
#[derive(Clone, Default)]
pub struct TomlPatch {
    /// Written only where the key is missing.
    pub seed: Vec<(KeyPath, Item)>,
}

impl TomlPatch {
    pub fn apply_to(&self, path: &Path, doc: &mut DocumentMut) -> Result<(), LiveWriteError> {
        let root = doc.as_table_mut();
        for (key_path, item) in &self.seed {
            let (parent, key) = split(key_path);
            let table = ensure_table_mut(path, root, parent)?;
            if !table.contains_key(key) {
                table.insert(key, item.clone());
            }
        }
        Ok(())
    }
}

impl LivePatch for TomlPatch {
    fn apply(&self, path: &Path, pre: Option<&[u8]>) -> Result<Vec<u8>, LiveWriteError> {
        let mut doc = parse_toml(path, pre)?;
        self.apply_to(path, &mut doc)?;
        Ok(doc.to_string().into_bytes())
    }
}

/// Parses what the file holds; no file is an empty document.
pub fn parse_toml(path: &Path, pre: Option<&[u8]>) -> Result<DocumentMut, LiveWriteError> {
    let Some(bytes) = pre else {
        return Ok(DocumentMut::new());
    };
    let text = decode_utf8(path, bytes)?;
    text.parse::<DocumentMut>().map_err(|err| {
        let (line, column) = line_column(text, err.span().map_or(0, |span| span.start));
        LiveWriteError::Parse {
            path: path.to_path_buf(),
            line,
            column,
            message: err.message().to_string(),
        }
    })
}

/// The table at the path; levels that are missing become implicit tables (no `[a]` header of their own).
fn ensure_table_mut<'a>(
    path: &Path,
    root: &'a mut Table,
    segments: &[String],
) -> Result<&'a mut dyn TableLike, LiveWriteError> {
    let mut current: &mut dyn TableLike = root;
    for (depth, segment) in segments.iter().enumerate() {
        if !current.contains_key(segment) {
            let mut table = Table::new();
            table.set_implicit(true);
            current.insert(segment, Item::Table(table));
        }
        current = current
            .get_mut(segment)
            .and_then(Item::as_table_like_mut)
            .ok_or_else(|| LiveWriteError::Shape {
                path: path.to_path_buf(),
                key_path: KeyPath(segments[..=depth].to_vec()),
                expected: "表",
            })?;
    }
    Ok(current)
}

/// This computer's own state folder, where the copies made before a first write are kept. Always
/// `<home>/.shoal-workbench`, as `settings.json` is: a data folder set elsewhere may be a synced one, and these
/// copies are facts of this computer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceStore {
    root: PathBuf,
}

impl DeviceStore {
    pub fn for_device() -> Self {
        Self::at(shoal_base::config::get_home_dir().join(".shoal-workbench"))
    }

    pub fn at(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    /// The old app's record of what it had written into each client's files.
    pub fn state_path(&self) -> PathBuf {
        self.root.join("live-state.json")
    }

    pub fn first_write_backup_dir(&self) -> PathBuf {
        self.root.join("backups").join("live-first-write")
    }
}

/// A client's file the app writes. `private`: written mode 600 (it holds a key or names the person's folders).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveFile {
    pub path: PathBuf,
    pub private: bool,
}

impl LiveFile {
    pub fn private(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            private: true,
        }
    }

    pub fn shared(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            private: false,
        }
    }
}

/// A content's hash; `None` for no file.
pub fn digest(bytes: Option<&[u8]>) -> Option<String> {
    bytes.map(|bytes| {
        Sha256::digest(bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    })
}

/// The file's bytes now; `None` when there is no file, any other failure as it is.
pub fn read_current(path: &Path) -> Result<Option<Vec<u8>>, LiveWriteError> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
        Err(source) => Err(LiveWriteError::Io {
            path: path.to_path_buf(),
            source,
        }),
    }
}

/// One write worked out in memory.
#[derive(Debug, Clone)]
pub struct Planned {
    pub file: LiveFile,
    /// The hash of what was there; `None` for no file.
    pub pre: Option<String>,
    /// The hash of what will be there.
    pub planned: Option<String>,
    bytes: Vec<u8>,
}

impl Planned {
    pub fn is_noop(&self) -> bool {
        self.pre == self.planned
    }
}

/// Reads the file and works out its new content; writes nothing.
pub fn plan(file: &LiveFile, patch: &dyn LivePatch) -> Result<Planned, LiveWriteError> {
    plan_from(file, patch, read_current(&file.path)?)
}

fn plan_from(
    file: &LiveFile,
    patch: &dyn LivePatch,
    pre_bytes: Option<Vec<u8>>,
) -> Result<Planned, LiveWriteError> {
    let bytes = patch.apply(&file.path, pre_bytes.as_deref())?;
    Ok(Planned {
        file: file.clone(),
        pre: digest(pre_bytes.as_deref()),
        planned: digest(Some(&bytes)),
        bytes,
    })
}

/// Writes the new content to a temporary file beside the target, synced to disk.
pub fn stage(planned: &Planned) -> Result<shoal_base::config::StagedWrite, AppError> {
    let mode = planned.file.private.then_some(0o600);
    stage_write(&planned.file.path, &planned.bytes, mode, true)
}

/// Before the app's first write to a file: a copy of it, byte for byte, in `<device>/backups/live-first-write/`,
/// with a `.source` beside it naming where it came from. Once per file, by its full path. A file that was not there
/// gets the `.source` alone, and is never copied later (what it then holds the app wrote itself).
pub fn ensure_first_write_backup(
    store: &DeviceStore,
    path: &Path,
    current: Option<&[u8]>,
) -> Result<(), AppError> {
    let (backup, marker) = first_write_backup_paths(store, path);
    if marker.exists() {
        return Ok(());
    }
    if let Some(bytes) = current {
        atomic_write_private(&backup, bytes)?;
    }
    atomic_write_private(&marker, path.to_string_lossy().as_bytes())
}

/// Where a file's copy from before its first write is, and the marker that says it was made.
pub fn first_write_backup_paths(store: &DeviceStore, path: &Path) -> (PathBuf, PathBuf) {
    let dir = store.first_write_backup_dir();
    let key = digest(Some(path.to_string_lossy().as_bytes())).expect("digest");
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".to_string());
    (
        dir.join(format!("{}-{name}", &key[..12])),
        dir.join(format!("{}-{name}.source", &key[..12])),
    )
}

/// One client's write lock: every writer of that client's files in the app holds it. Not re-entrant.
#[derive(Debug)]
pub struct AppWriteGuard {
    app: String,
}

fn lock_table() -> &'static (Mutex<HashSet<String>>, Condvar) {
    static LOCKS: OnceLock<(Mutex<HashSet<String>>, Condvar)> = OnceLock::new();
    LOCKS.get_or_init(|| (Mutex::new(HashSet::new()), Condvar::new()))
}

pub fn lock_app(app: &str) -> AppWriteGuard {
    let (held, released) = lock_table();
    let mut held = held.lock().unwrap_or_else(|e| e.into_inner());
    while held.contains(app) {
        held = released.wait(held).unwrap_or_else(|e| e.into_inner());
    }
    held.insert(app.to_string());
    AppWriteGuard {
        app: app.to_string(),
    }
}

impl Drop for AppWriteGuard {
    fn drop(&mut self) {
        let (held, released) = lock_table();
        held.lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.app);
        released.notify_all();
    }
}

/// Applies `patch` to one of `app`'s files. Returns whether the file changed.
pub fn write(app: &str, file: &LiveFile, patch: &dyn LivePatch) -> Result<bool, AppError> {
    write_in(&DeviceStore::for_device(), app, file, patch)
}

pub fn write_in(
    store: &DeviceStore,
    app: &str,
    file: &LiveFile,
    patch: &dyn LivePatch,
) -> Result<bool, AppError> {
    let _guard = lock_app(app);
    let mut planned = plan(file, patch)?;
    for _ in 0..=MAX_REPLANS {
        if planned.is_noop() {
            return Ok(false);
        }
        let staged = stage(&planned)?;
        let discard = |staged: shoal_base::config::StagedWrite| {
            let _ = fs::remove_file(staged.tmp_path());
        };
        let current = match read_current(&file.path) {
            Ok(current) => current,
            Err(err) => {
                discard(staged);
                return Err(err.into());
            }
        };
        if digest(current.as_deref()) == planned.pre {
            if let Err(err) = ensure_first_write_backup(store, &file.path, current.as_deref()) {
                discard(staged);
                return Err(err);
            }
            staged.commit()?;
            return Ok(true);
        }
        // changed since it was read: start again from what it holds now
        discard(staged);
        planned = plan_from(file, patch, current)?;
    }
    Err(LiveWriteError::Conflict {
        path: file.path.clone(),
    }
    .into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    fn set_patch(key: &str, value: &str) -> JsonPatch {
        JsonPatch {
            set: vec![(KeyPath::new(&[key]), json!(value))],
            ..JsonPatch::default()
        }
    }

    fn apply_json(patch: &JsonPatch, pre: &str) -> String {
        let out = patch
            .apply(Path::new("settings.json"), Some(pre.as_bytes()))
            .expect("apply");
        String::from_utf8(out).expect("utf8")
    }

    fn apply_toml(patch: &TomlPatch, pre: &str) -> String {
        let out = patch
            .apply(Path::new("config.toml"), Some(pre.as_bytes()))
            .expect("apply");
        String::from_utf8(out).expect("utf8")
    }

    #[test]
    fn line_column_counts_from_one() {
        let text = "ab\ncde\nf";
        assert_eq!(line_column(text, 0), (1, 1));
        assert_eq!(line_column(text, 4), (2, 2));
        assert_eq!(line_column(text, text.len()), (3, 2));
    }

    #[test]
    fn plan_writes_nothing_and_refuses_broken_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        fs::write(&path, "{ broken").unwrap();
        let before = fs::metadata(&path).unwrap().modified().unwrap();

        let err = plan(&LiveFile::shared(&path), &set_patch("a", "b")).expect_err("refused");
        assert!(matches!(err, LiveWriteError::Parse { .. }));
        assert_eq!(fs::read_to_string(&path).unwrap(), "{ broken");
        assert_eq!(fs::metadata(&path).unwrap().modified().unwrap(), before);
        assert_eq!(
            fs::read_dir(dir.path()).unwrap().count(),
            1,
            "no temp files"
        );
    }

    #[test]
    fn plan_reports_noops() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        fs::write(&path, "{\n  \"a\": \"b\"\n}").unwrap();
        let planned = plan(&LiveFile::shared(&path), &set_patch("a", "b")).unwrap();
        assert!(planned.is_noop());
        let planned = plan(&LiveFile::shared(&path), &set_patch("a", "c")).unwrap();
        assert!(!planned.is_noop());
    }

    #[cfg(unix)]
    #[test]
    fn private_files_are_staged_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let planned = plan(&LiveFile::private(&path), &set_patch("a", "b")).unwrap();
        stage(&planned).unwrap().commit().unwrap();
        let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    #[test]
    fn first_write_backup_keeps_the_original_once() {
        let dir = tempfile::tempdir().unwrap();
        let store = DeviceStore::at(dir.path().join("device"));
        let path = dir.path().join("settings.json");

        ensure_first_write_backup(&store, &path, Some(b"original")).unwrap();
        ensure_first_write_backup(&store, &path, Some(b"later")).unwrap();

        let backups: Vec<_> = fs::read_dir(store.first_write_backup_dir())
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect();
        assert_eq!(backups.len(), 2, "{backups:?}");
        let backup = backups
            .iter()
            .find(|p| !p.to_string_lossy().ends_with(".source"))
            .unwrap();
        assert_eq!(fs::read(backup).unwrap(), b"original");
    }

    #[test]
    fn app_lock_serializes_writers_of_the_same_app() {
        let guard = lock_app("lock-test-app");
        let entered = Arc::new(AtomicBool::new(false));
        let flag = entered.clone();
        let waiter = std::thread::spawn(move || {
            let _other = lock_app("lock-test-app");
            flag.store(true, Ordering::SeqCst);
        });
        let _unrelated = lock_app("lock-test-other-app");
        std::thread::sleep(Duration::from_millis(50));
        assert!(!entered.load(Ordering::SeqCst), "second writer must wait");
        drop(guard);
        waiter.join().unwrap();
        assert!(entered.load(Ordering::SeqCst));
    }

    #[test]
    fn a_write_changes_the_file_once_and_keeps_what_it_was_before_the_first() {
        let dir = tempfile::tempdir().unwrap();
        let store = DeviceStore::at(dir.path().join("device"));
        let path = dir.path().join("home").join("settings.json");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "{\n  \"keep\": 1\n}\n").unwrap();
        let file = LiveFile::private(&path);

        assert!(write_in(&store, "live-write-test", &file, &set_patch("a", "b")).unwrap());
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            "{\n  \"keep\": 1,\n  \"a\": \"b\"\n}\n"
        );
        // the same again changes nothing, and leaves no temporary file
        assert!(!write_in(&store, "live-write-test", &file, &set_patch("a", "b")).unwrap());
        assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
        let (backup, marker) = first_write_backup_paths(&store, &path);
        assert_eq!(fs::read_to_string(backup).unwrap(), "{\n  \"keep\": 1\n}\n");
        assert_eq!(
            fs::read_to_string(marker).unwrap(),
            path.to_string_lossy().as_ref()
        );
        // a file that cannot be parsed is left as it is
        fs::write(&path, "{ broken").unwrap();
        assert!(write_in(&store, "live-write-test", &file, &set_patch("a", "c")).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "{ broken");
    }

    #[test]
    fn new_keys_go_to_the_end_of_their_parent_and_missing_parents_are_created() {
        let patch = JsonPatch {
            set: vec![(
                KeyPath::new(&["env", "ANTHROPIC_BASE_URL"]),
                json!("https://b.example"),
            )],
            ..JsonPatch::default()
        };
        assert_eq!(
            apply_json(&patch, "{\n  \"hooks\": {}\n}"),
            "{\n  \"hooks\": {},\n  \"env\": {\n    \"ANTHROPIC_BASE_URL\": \"https://b.example\"\n  }\n}"
        );
    }

    #[test]
    fn seed_writes_only_when_missing() {
        let patch = JsonPatch {
            seed: vec![
                (KeyPath::new(&["allowed"]), json!(["*"])),
                (KeyPath::new(&["chooser"]), json!(true)),
            ],
            ..JsonPatch::default()
        };
        let out = apply_json(&patch, r#"{"allowed": ["corp.example"]}"#);
        let value: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(value, json!({"allowed": ["corp.example"], "chooser": true}));
    }

    #[test]
    fn second_write_is_byte_stable() {
        let live = "{\n  \"env\": {\n    \"A\": \"1\"\n  },\n  \"model\": \"m\"\n}";
        let patch = set_patch("model", "n");
        let once = apply_json(&patch, live);
        assert_eq!(apply_json(&patch, &once), once);
    }

    #[test]
    fn keeps_indent_trailing_newline_and_line_endings() {
        let pre = "{\r\n    \"a\": {\r\n        \"model\": 1\r\n    }\r\n}\r\n";
        assert_eq!(apply_json(&JsonPatch::default(), pre), pre);

        let tabbed = "{\n\t\"a\": 1\n}\n";
        assert_eq!(apply_json(&JsonPatch::default(), tabbed), tabbed);
    }

    #[test]
    fn absent_or_blank_files_start_from_an_empty_object() {
        let patch = JsonPatch {
            set: vec![(KeyPath::new(&["env", "ANTHROPIC_BASE_URL"]), json!("u"))],
            ..JsonPatch::default()
        };
        for pre in [None, Some(&b"  \n"[..])] {
            let out = patch.apply(Path::new("s.json"), pre).expect("apply");
            let value: Value = serde_json::from_slice(&out).unwrap();
            assert_eq!(value, json!({"env": {"ANTHROPIC_BASE_URL": "u"}}));
        }
    }

    #[test]
    fn broken_files_are_refused_with_a_location() {
        let err = JsonPatch::default()
            .apply(Path::new("s.json"), Some(b"{\n  \"a\": 1,\n  oops\n}"))
            .expect_err("must refuse");
        match err {
            LiveWriteError::Parse { line, .. } => assert_eq!(line, 3),
            other => panic!("unexpected error: {other:?}"),
        }

        let err = JsonPatch::default()
            .apply(Path::new("s.json"), Some(b"[]"))
            .expect_err("must refuse");
        assert!(matches!(err, LiveWriteError::Shape { .. }), "{err:?}");
    }

    #[test]
    fn a_non_object_parent_is_refused_instead_of_overwritten() {
        let patch = JsonPatch {
            set: vec![(KeyPath::new(&["env", "ANTHROPIC_BASE_URL"]), json!("u"))],
            ..JsonPatch::default()
        };
        let err = patch
            .apply(Path::new("s.json"), Some(br#"{"env": "oops"}"#))
            .expect_err("must refuse");
        match err {
            LiveWriteError::Shape { key_path, .. } => assert_eq!(key_path, KeyPath::new(&["env"])),
            other => panic!("unexpected error: {other:?}"),
        }
    }

    #[test]
    fn a_new_table_goes_to_the_end() {
        let patch = TomlPatch {
            seed: vec![(
                KeyPath::new(&["model", "grok-x", "base_url"]),
                toml_edit::value("https://x.example"),
            )],
        };
        assert_eq!(
            apply_toml(
                &patch,
                "[models]\ndefault = \"grok-x\"\n\n[ui]\ntheme = \"dark\"\n"
            ),
            "[models]\ndefault = \"grok-x\"\n\n[ui]\ntheme = \"dark\"\n\n[model.grok-x]\nbase_url = \"https://x.example\"\n"
        );
    }

    #[test]
    fn inline_tables_are_navigated_too() {
        let patch = TomlPatch {
            seed: vec![(
                KeyPath::new(&["projects", "/w", "trust_level"]),
                toml_edit::value("trusted"),
            )],
        };
        // the key is found inside an inline table, and what the person wrote there stays
        let inline = "projects = { \"/w\" = { trust_level = \"untrusted\" } }\n";
        assert_eq!(apply_toml(&patch, inline), inline);
    }

    #[test]
    fn broken_files_and_wrong_shapes_are_refused() {
        let err = TomlPatch::default()
            .apply(Path::new("c.toml"), Some(b"a = 1\nb = \n"))
            .expect_err("must refuse");
        match err {
            LiveWriteError::Parse { line, .. } => assert_eq!(line, 2),
            other => panic!("unexpected error: {other:?}"),
        }

        let patch = TomlPatch {
            seed: vec![(KeyPath::new(&["agents", "x"]), toml_edit::value(1))],
        };
        let err = patch
            .apply(Path::new("c.toml"), Some(b"agents = \"oops\"\n"))
            .expect_err("must refuse");
        assert!(matches!(err, LiveWriteError::Shape { .. }), "{err:?}");
    }
}
