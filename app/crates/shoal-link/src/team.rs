//! A team space as the person reaches it from the app: their requests go to their site with the session the app holds
//! for them (person.rs), and to nowhere else. The page builds the request; here it is checked against the paths a
//! team space has (its JSON API, the channels', the app's own sign-in, and the space's forms) before it goes, so a
//! page cannot use the session for anything else on the site. What comes back is the status and the JSON (or text);
//! a file or a picture comes back as a `data:` URL the page shows as it is.

use crate::site::{Client, SiteError};
use base64::Engine;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::PathBuf;

/// What a team space's pages ask the site for. A path is the site's own (it starts with `/`), and one of these.
const ALLOWED: &[&str] = &[
    "/api/spaces/",
    "/api/team-inbox/",
    "/api/desktop/",
    "/channels/api/",
    "/spaces/",
];
/// The largest file shown inline as a `data:` URL; a larger one opens in the browser.
pub const BLOB_LIMIT: usize = 20 * 1024 * 1024;
/// The site's own limit for one attachment (team chat: 25 MB).
pub const UPLOAD_LIMIT: u64 = 25 * 1024 * 1024;

/// Checked before any request goes: a site path of a team space, with nothing that could step out of it.
pub fn checked(path: &str) -> Result<&str, String> {
    let bare = path.split(['?', '#']).next().unwrap_or_default();
    let ok = path.starts_with('/')
        && !path.starts_with("//")
        && !bare.contains("..")
        && !bare.contains('\\')
        && !path.contains(char::is_whitespace)
        && ALLOWED.iter().any(|p| bare.starts_with(p));
    if ok {
        Ok(path)
    } else {
        Err(format!("not a team space path: {path}"))
    }
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Ask {
    pub method: String,
    pub path: String,
    /// a JSON body
    #[serde(default)]
    pub json: Option<Value>,
    /// a form's fields, sent as `application/x-www-form-urlencoded` (the space's own forms)
    #[serde(default)]
    pub form: Option<Vec<(String, String)>>,
}

/// One answer: its status, and its body as JSON when it is JSON, else as text. A form that worked is sent on to the
/// page the site names (a redirect within the site is followed); `location` is that page's path.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Answer {
    pub status: u16,
    pub json: Option<Value>,
    pub text: Option<String>,
    pub location: Option<String>,
}

fn method(m: &str) -> Result<Method, String> {
    match m.to_ascii_uppercase().as_str() {
        "GET" => Ok(Method::GET),
        "POST" => Ok(Method::POST),
        "PUT" => Ok(Method::PUT),
        "PATCH" => Ok(Method::PATCH),
        "DELETE" => Ok(Method::DELETE),
        other => Err(format!("method not used here: {other}")),
    }
}

fn answer(status: u16, body: String, location: Option<String>) -> Answer {
    match serde_json::from_str::<Value>(&body) {
        Ok(json) => Answer { status, json: Some(json), text: None, location },
        Err(_) => Answer { status, json: None, text: (!body.is_empty()).then_some(body), location },
    }
}

/// Sends what the page asked, as the person.
pub async fn request(client: &Client, ask: &Ask) -> Result<Answer, SiteError> {
    let path = checked(&ask.path).map_err(|m| SiteError::Permanent { status: 400, message: m })?;
    let mut req = client.request(method(&ask.method).map_err(|m| SiteError::Permanent { status: 400, message: m })?, path);
    if let Some(form) = &ask.form {
        req = req.form(form);
    } else if let Some(json) = &ask.json {
        req = req.json(json);
    }
    send(client, req, path).await
}

async fn send(client: &Client, req: reqwest::RequestBuilder, asked: &str) -> Result<Answer, SiteError> {
    let failed = |e: reqwest::Error| SiteError::network(client.site(), e);
    let res = req.send().await.map_err(failed)?;
    let status = res.status().as_u16();
    let asked = asked.split('?').next().unwrap_or_default();
    let landed = res.url();
    let location = res
        .headers()
        .get(reqwest::header::LOCATION)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
        .or_else(|| {
            (landed.path() != asked).then(|| match landed.query() {
                Some(q) => format!("{}?{q}", landed.path()),
                None => landed.path().to_string(),
            })
        });
    let body = res.text().await.map_err(failed)?;
    if status == 401 {
        return Err(SiteError::from_status(status, &body, None));
    }
    Ok(answer(status, body, location))
}

/// A file from this computer that goes with a message: the form field it goes in and where it is.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Attached {
    pub field: String,
    pub path: PathBuf,
}

/// Sends a form with files (a message with attachments, a file for the team's drive) as `multipart/form-data`.
pub async fn upload(
    client: &Client,
    path: &str,
    fields: &[(String, String)],
    files: &[Attached],
) -> Result<Answer, SiteError> {
    let path = checked(path).map_err(|m| SiteError::Permanent { status: 400, message: m })?;
    let refuse = |m: String| SiteError::Permanent { status: 422, message: m };
    let mut form = reqwest::multipart::Form::new();
    for (k, v) in fields {
        form = form.text(k.clone(), v.clone());
    }
    for f in files {
        let meta = std::fs::metadata(&f.path).map_err(|e| refuse(format!("{}: {e}", f.path.display())))?;
        if !meta.is_file() {
            return Err(refuse(format!("{} is not a file", f.path.display())));
        }
        if meta.len() > UPLOAD_LIMIT {
            return Err(refuse(format!("{} is larger than 25 MB", f.path.display())));
        }
        let bytes = std::fs::read(&f.path).map_err(|e| refuse(e.to_string()))?;
        let name = f.path.file_name().and_then(|n| n.to_str()).unwrap_or("file").to_string();
        let part = reqwest::multipart::Part::bytes(bytes)
            .file_name(name.clone())
            .mime_str(mime_of(&name))
            .map_err(|e| refuse(e.to_string()))?;
        form = form.part(f.field.clone(), part);
    }
    send(client, client.request(Method::POST, path).multipart(form), path).await
}

/// A file or picture the space holds, as a `data:` URL, up to [`BLOB_LIMIT`].
pub async fn blob(client: &Client, path: &str) -> Result<String, SiteError> {
    let path = checked(path).map_err(|m| SiteError::Permanent { status: 400, message: m })?;
    let failed = |e: reqwest::Error| SiteError::network(client.site(), e);
    let res = client.request(Method::GET, path).send().await.map_err(failed)?;
    let status = res.status().as_u16();
    if !(200..300).contains(&status) {
        let body = res.text().await.unwrap_or_default();
        return Err(SiteError::from_status(status, &body, None));
    }
    if res.content_length().is_some_and(|n| n as usize > BLOB_LIMIT) {
        return Err(SiteError::Permanent { status: 413, message: "too large to show here".into() });
    }
    let mime = res
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_string();
    let bytes = res.bytes().await.map_err(failed)?;
    if bytes.len() > BLOB_LIMIT {
        return Err(SiteError::Permanent { status: 413, message: "too large to show here".into() });
    }
    Ok(format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(&bytes)))
}

fn mime_of(name: &str) -> &'static str {
    let ext = name.rsplit('.').next().unwrap_or_default().to_ascii_lowercase();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        "md" => "text/markdown",
        "txt" | "log" => "text/plain",
        "csv" => "text/csv",
        "json" => "application/json",
        "zip" => "application/zip",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::site::testing::{Answer as Reply, Site};
    use crate::site::Secret;
    use serde_json::json;

    #[test]
    fn only_a_team_space_path_goes() {
        for ok in ["/api/spaces/lab/desk?v=1", "/channels/api/channels/@ada/messages", "/spaces/lab/people", "/api/desktop/me"] {
            assert!(checked(ok).is_ok(), "{ok}");
        }
        for bad in ["/api/user", "//evil.example/api/spaces/x", "https://x/api/spaces/x", "/api/spaces/../../settings", "/settings/account", "/api/spaces/x y", "api/spaces/x", "/api/spaces\\x"] {
            assert!(checked(bad).is_err(), "{bad}");
        }
    }

    #[tokio::test]
    async fn the_person_asks_with_their_session_and_no_token() {
        let site = Site::start(|s| match (s.method.as_str(), s.path.as_str()) {
            ("GET", "/api/spaces/lab/desk") => Reply::json(200, json!({ "version": "v1" })),
            ("POST", "/spaces/lab/people") => Reply::plain(303, "").with("location", "/spaces/lab?tab=people"),
            ("GET", "/spaces/lab") => Reply::plain(200, "<html>people</html>").with("content-type", "text/html"),
            ("POST", "/api/spaces/lab/groups/1/messages") => Reply::json(201, json!({ "id": 7 })),
            ("GET", "/api/spaces/lab/chat-images/3") => Reply { status: 200, headers: vec![("content-type".into(), "image/png".into())], body: "PNG".into() },
            _ => Reply::json(401, json!({ "message": "Sign in first." })),
        })
        .await;
        let client = site.client(Some("agent-token")).as_person(Secret::new("sess"));
        let read = request(&client, &Ask { method: "GET".into(), path: "/api/spaces/lab/desk".into(), ..Default::default() }).await.unwrap();
        assert_eq!(read.json, Some(json!({ "version": "v1" })));
        let form = request(&client, &Ask { method: "POST".into(), path: "/spaces/lab/people".into(), form: Some(vec![("login".into(), "bo".into())]), ..Default::default() }).await.unwrap();
        assert_eq!((form.status, form.location.as_deref()), (200, Some("/spaces/lab?tab=people")));
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("notes.md");
        std::fs::write(&file, "# hi").unwrap();
        let sent = upload(&client, "/api/spaces/lab/groups/1/messages", &[("text".into(), "see this".into())], &[Attached { field: "file".into(), path: file }]).await.unwrap();
        assert_eq!(sent.status, 201);
        assert_eq!(blob(&client, "/api/spaces/lab/chat-images/3").await.unwrap(), "data:image/png;base64,UE5H");
        let seen = site.seen();
        assert!(seen.iter().all(|s| s.cookie.as_deref() == Some("ss_session=sess") && s.authorization.is_none()));
        assert_eq!(seen[1].content_type.as_deref(), Some("application/x-www-form-urlencoded"));
        assert!(seen[3].content_type.as_deref().unwrap().starts_with("multipart/form-data"));
        assert!(seen[3].body.contains("filename=\"notes.md\"") && seen[3].body.contains("# hi"));
        // the session ended on the site: a 401 is an error of its own kind
        let gone = request(&client, &Ask { method: "GET".into(), path: "/api/spaces/lab/other".into(), ..Default::default() }).await.unwrap_err();
        assert!(gone.is_unauthorized());
        // and nothing else on the site is asked
        assert!(request(&client, &Ask { method: "GET".into(), path: "/api/user".into(), ..Default::default() }).await.is_err());
        assert_eq!(site.seen().len(), 6);
    }
}
