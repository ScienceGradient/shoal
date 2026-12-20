//! A team file opened on this computer: the file of a space's team files, read from the site as the person, written
//! to a folder of the app's own and opened in this computer's program for it; when the person changed it there, the
//! app offers to save it back, on the version it was read at, so a file someone changed since is not overwritten.
//!
//! The link from the pages (`shoal://v1/team-file?site=&space=&name=`) only says which file: its bytes come from the
//! site. Only documents open in their program: anything else is shown in Finder, for a file of the team is not a
//! program to run.

use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::site::{seg, Client};
use shoal_core::say;

/// The types opened in their program; any other is shown in Finder
const DOCUMENTS: &[&str] = &[
    "md", "markdown", "txt", "csv", "tsv", "json", "yaml", "yml", "toml", "xml", "html", "htm", "css", "svg", "pdf",
    "png", "jpg", "jpeg", "gif", "webp", "heic", "mp3", "m4a", "wav", "mp4", "mov", "webm", "doc", "docx", "xls",
    "xlsx", "ppt", "pptx", "odt", "ods", "odp", "rtf", "pages", "numbers", "key", "tex", "bib", "ipynb", "py", "r",
    "ts", "js", "rs", "go", "java", "c", "h", "cpp", "sql", "sh", "log",
];

/// A file the link names, checked: a space's name and a path in its team files.
#[derive(Debug, Clone, PartialEq)]
pub struct FileLink {
    pub site: String,
    pub space: String,
    pub name: String,
}

/// `None` for a link of another kind, else the file it names or what is wrong with it.
pub fn file_link(url: &str) -> Option<Result<FileLink, String>> {
    let url = url::Url::parse(url).ok()?;
    if url.scheme() != "shoal" || url.host_str() != Some("v1") || url.path() != "/team-file" {
        return None;
    }
    let param = |k: &str| url.query_pairs().find(|(key, _)| key == k).map(|(_, v)| v.into_owned());
    let space = param("space").filter(|s| crate::room::valid_space(s));
    let name = param("name").filter(|n| relative(n).is_some());
    Some(match (param("site"), space, name) {
        (None, _, _) => Err(say("linkNoSite", &[])),
        (Some(site), Some(space), Some(name)) => crate::link::normalize_site(&site).map(|site| FileLink { site, space, name }),
        _ => Err(say("teamFileLink", &[])),
    })
}

/// A path within the team files, as a relative path here: no root, no `..`, nothing empty.
fn relative(name: &str) -> Option<PathBuf> {
    if name.is_empty() || name.len() > 2048 || name.starts_with('/') || name.contains('\\') || name.contains('\0') {
        return None;
    }
    let path = PathBuf::from(name);
    path.components().all(|c| matches!(c, Component::Normal(_))).then_some(path)
}

/// Whether a file opens in its program, by its type
pub fn is_document(name: &str) -> bool {
    Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| DOCUMENTS.contains(&e.to_ascii_lowercase().as_str()))
}

/// A file opened here, as the app keeps it
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    pub site: String,
    pub space: String,
    pub name: String,
    /// The version of the team files it was read at (or last saved at)
    pub base: String,
    /// The copy here
    pub path: PathBuf,
    /// Its bytes' hash then: a copy with another hash was changed here
    pub hash: String,
}

/// What the page is told of one: changed here or not
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Shown {
    pub id: String,
    pub space: String,
    pub name: String,
    pub path: PathBuf,
    pub changed: bool,
}

/// Where the copies and the list of them are: `<data>/team-files/`
pub struct Files {
    root: PathBuf,
}

fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn id_of(o: &Opened) -> String {
    hash(format!("{}\n{}\n{}", o.site, o.space, o.name).as_bytes())[..16].to_string()
}

impl Files {
    pub fn new(data: &Path) -> Self {
        Self { root: data.join("team-files") }
    }

    fn list_path(&self) -> PathBuf {
        self.root.join("opened.json")
    }

    fn read(&self) -> BTreeMap<String, Opened> {
        std::fs::read(self.list_path())
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    }

    fn write(&self, list: &BTreeMap<String, Opened>) -> Result<(), String> {
        let bytes = serde_json::to_vec_pretty(list).map_err(|e| e.to_string())?;
        shoal_core::atomic_write(&self.list_path(), &bytes).map_err(|e| e.to_string())
    }

    /// The copy's place: by site, space and the file's own path, so two files never share one
    fn place(&self, site: &str, space: &str, name: &str) -> Result<PathBuf, String> {
        let host = url::Url::parse(site).ok().and_then(|u| u.host_str().map(str::to_string)).ok_or("No site.")?;
        Ok(self.root.join(host).join(space).join(relative(name).ok_or("Not a file of the team.")?))
    }

    /// Keeps a file read from the site: written here, remembered with the version it was read at.
    pub fn keep(&self, site: &str, space: &str, name: &str, base: &str, bytes: &[u8]) -> Result<Opened, String> {
        let path = self.place(site, space, name)?;
        let opened = Opened { site: site.into(), space: space.into(), name: name.into(), base: base.into(), path, hash: hash(bytes) };
        let mut list = self.read();
        let id = id_of(&opened);
        // a copy changed here and not saved is not written over: the person decides what becomes of it first
        if let Some(was) = list.get(&id) {
            if changed(was) {
                return Err(say("teamFileChangedHere", &[("name", &name)]));
            }
        }
        if let Some(dir) = opened.path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        std::fs::write(&opened.path, bytes).map_err(|e| e.to_string())?;
        list.insert(id, opened.clone());
        self.write(&list)?;
        Ok(opened)
    }

    /// The files opened here, changed or not, of one site
    pub fn shown(&self, site: &str) -> Vec<Shown> {
        self.read()
            .into_iter()
            .filter(|(_, o)| o.site == site && o.path.exists())
            .map(|(id, o)| Shown { changed: changed(&o), id, space: o.space, name: o.name, path: o.path })
            .collect()
    }

    pub fn get(&self, id: &str) -> Option<Opened> {
        self.read().remove(id)
    }

    /// Saved back: the copy's bytes are the team's at `base` now
    pub fn saved(&self, id: &str, base: &str, bytes: &[u8]) -> Result<(), String> {
        let mut list = self.read();
        if let Some(o) = list.get_mut(id) {
            o.base = base.into();
            o.hash = hash(bytes);
        }
        self.write(&list)
    }

    /// Not to be saved: the copy goes, and the file is the team's alone again
    pub fn forget(&self, id: &str) -> Result<(), String> {
        let mut list = self.read();
        if let Some(o) = list.remove(id) {
            let _ = std::fs::remove_file(&o.path);
        }
        self.write(&list)
    }
}

/// Whether the copy here is not what was read or last saved
fn changed(o: &Opened) -> bool {
    std::fs::read(&o.path).map(|b| hash(&b) != o.hash).unwrap_or(false)
}

fn team_files(space: &str) -> String {
    format!("/api/spaces/{}/team-files", seg(space))
}

/// Reads a file of the team as the person: its bytes and the version of the team files they are at.
pub async fn fetch(me: &Client, space: &str, name: &str) -> Result<(Vec<u8>, String), crate::site::SiteError> {
    let file = me.get_json(&team_files(space), &[("name", name)]).await?;
    let unreadable = |why: &str| crate::site::SiteError::unreadable(200, why);
    let sha = file.get("sha").and_then(|v| v.as_str()).ok_or_else(|| unreadable("no version"))?.to_string();
    let content = file.get("content").and_then(|v| v.as_str()).unwrap_or_default();
    let bytes = base64::engine::general_purpose::STANDARD.decode(content).map_err(|e| unreadable(&e.to_string()))?;
    Ok((bytes, sha))
}

/// Saves the copy back as the person, on the version it was read at: the version after, or the site's refusal
/// (409 when the file changed in the team since).
pub async fn save(me: &Client, o: &Opened, bytes: &[u8]) -> Result<String, crate::site::SiteError> {
    let body = json!({
        "name": o.name,
        "base": o.base,
        "edit": true,
        "encoding": "base64",
        "content": base64::engine::general_purpose::STANDARD.encode(bytes),
    });
    let answer = me.post_json(&team_files(&o.space), Some(&body)).await?;
    Ok(answer.get("sha").and_then(|v| v.as_str()).unwrap_or_default().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_link_names_a_space_and_a_path_in_its_files_and_nothing_else() {
        let link = |q: &str| file_link(&format!("shoal://v1/team-file?site=https%3A%2F%2Fshoal.club&{q}"));
        assert_eq!(
            link("space=lab&name=plans%2Fweek.md"),
            Some(Ok(FileLink { site: "https://shoal.club".into(), space: "lab".into(), name: "plans/week.md".into() }))
        );
        for bad in ["space=lab&name=..%2Fx", "space=lab&name=%2Fetc%2Fpasswd", "space=lab&name=a%5Cb", "space=..&name=a", "space=lab"] {
            assert!(matches!(link(bad), Some(Err(_))), "{bad}");
        }
        assert_eq!(file_link("shoal://v1/team?site=x"), None);
    }

    #[test]
    fn documents_open_and_programs_do_not() {
        assert!(is_document("plans/week.MD"));
        assert!(is_document("deck.pptx"));
        assert!(!is_document("tool.app"));
        assert!(!is_document("run.command"));
        assert!(!is_document("noext"));
    }

    #[test]
    fn a_copy_is_kept_known_when_changed_saved_and_forgotten() {
        let dir = tempfile::tempdir().unwrap();
        let files = Files::new(dir.path());
        let o = files.keep("https://shoal.club", "lab", "plans/week.md", "v1", b"# Week").unwrap();
        assert_eq!(o.path, dir.path().join("team-files/shoal.club/lab/plans/week.md"));
        let id = id_of(&o);
        assert!(!files.shown("https://shoal.club")[0].changed);
        std::fs::write(&o.path, b"# Week\nmore").unwrap();
        assert!(files.shown("https://shoal.club")[0].changed);
        // read again while changed here: not written over
        assert!(files.keep("https://shoal.club", "lab", "plans/week.md", "v2", b"# Theirs").is_err());
        assert_eq!(std::fs::read(&o.path).unwrap(), b"# Week\nmore");
        files.saved(&id, "v2", b"# Week\nmore").unwrap();
        assert!(!files.shown("https://shoal.club")[0].changed);
        assert_eq!(files.get(&id).unwrap().base, "v2");
        files.forget(&id).unwrap();
        assert!(files.shown("https://shoal.club").is_empty());
        assert!(!o.path.exists());
        assert!(files.shown("https://other.example").is_empty());
    }
}
