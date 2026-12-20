//! A group (a room) of a team space, as its person reaches it from the app: which of the room's sessions are theirs, and
//! so may run on this computer; putting one of their sessions in the room or taking it out; reading one of its messages
//! (one they hand to an agent); and saying something there with a file (a session's record they share). All of it is
//! asked as the person signed in through the app (person.rs), never as one of their agents: mapping a session and
//! speaking as the person are the person's own to do, and the site takes them from the person alone.

use crate::person::{self, Store};
use crate::site::{seg, Client, FormFile, SiteError};
use reqwest::Method;
use serde::Serialize;
use serde_json::{json, Value};
use shoal_core::say;

/// The most a shared line may be: the site's composer takes 8000 characters, and the rest goes in the file.
pub const SHARE_MAX: usize = 8000;
/// The most a shared record may be: a few hundred turns of a session; the site takes files up to 25 MB.
pub const RECORD_MAX: usize = 2 * 1024 * 1024;

/// A message of a room, as the person reads it to hand it over.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: u64,
    pub by: String,
    pub text: String,
    /// the room's name
    pub group: String,
    /// the room's project, where it has one
    pub project: Option<String>,
}

/// A message handed to one of the person's agents from its room on the site: `shoal://v1/team?site=<origin>
/// &space=<space>&group=<id>&message=<id>[&say=<their own words>][&client=<id>]`. It only opens the confirmation
/// sheet: a link from any page may say anything, so every part is checked, and nothing starts until the person
/// confirms. The message itself is read from the site, never from the link.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamLink {
    pub site: String,
    pub space: String,
    pub group: u64,
    pub message: u64,
    pub client: Option<String>,
    pub say: Option<String>,
}

/// A space's name as the site makes them: letters, digits and `-`.
pub fn valid_space(space: &str) -> bool {
    !space.is_empty() && space.len() <= 100 && space.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// `None` for a link that is not a team link, else the message handed over or what is wrong with the link.
pub fn team_link(url: &str) -> Option<Result<TeamLink, String>> {
    let url = url::Url::parse(url).ok()?;
    if url.scheme() != "shoal" || url.host_str() != Some("v1") || url.path() != "/team" {
        return None;
    }
    let param = |k: &str| url.query_pairs().find(|(key, _)| key == k).map(|(_, v)| v.into_owned());
    let id = |k: &str| param(k).and_then(|n| n.parse::<u64>().ok()).filter(|n| *n > 0);
    let client = param("client");
    if let Some(unknown) = client.as_deref().filter(|c| crate::link::client(c).is_none()) {
        return Some(Err(say("kitClient", &[("client", &unknown)])));
    }
    let space = param("space").filter(|s| valid_space(s));
    Some(match (space, id("group"), id("message"), param("site")) {
        (_, _, _, None) => Err(say("linkNoSite", &[])),
        (Some(space), Some(group), Some(message), Some(site)) => crate::jobs::own_words(param("say").as_deref()).and_then(|words| {
            crate::link::normalize_site(&site).map(|site| TeamLink { site, space, group, message, client, say: words })
        }),
        _ => Err(say("teamLinkNoMessage", &[])),
    })
}

fn said(e: SiteError) -> String {
    e.message().to_string()
}

/// The person's own client, or why there is none: nobody signed in here, or the site ended the session (which is then
/// forgotten, as `person::me` does).
pub(crate) fn as_person(client: &Client, store: &Store) -> Result<Client, String> {
    let kept = store.read(client.site()).ok_or_else(|| say("teamSignedOut", &[]))?;
    Ok(person::with_session(client, &kept.session))
}

pub(crate) fn ended(client: &Client, store: &Store, e: SiteError) -> String {
    if person::ended(&e) {
        store.forget(client.site());
        return say("teamSignedOut", &[]);
    }
    said(e)
}

fn room(space: &str, group: u64) -> String {
    format!("/api/spaces/{}/groups/{group}", seg(space))
}

/// The room's sessions (`sessions`, each with the hash of its own id where it is the person's) and the person's own not
/// yet in any room (`available`), as the site lists them.
pub async fn sessions(client: &Client, store: &Store, space: &str, group: u64) -> Result<Value, String> {
    let me = as_person(client, store)?;
    me.get_json(&format!("{}/sessions", room(space, group)), &[])
        .await
        .map_err(|e| ended(client, store, e))
}

/// What in the person's team spaces is for them since message `after` (`GET /api/desktop/attention`): messages that
/// mention them, a person's to everyone, answers to theirs, in rooms they read. With no `after`, only where to start
/// from (`latest`). None while the app is not signed in as the person.
pub async fn attention(client: &Client, store: &Store, after: Option<u64>) -> Result<Option<Value>, String> {
    if store.read(client.site()).is_none() {
        return Ok(None);
    }
    let me = as_person(client, store)?;
    let after = after.map(|n| n.to_string());
    let query: Vec<(&str, &str)> = after.as_deref().map(|a| vec![("after", a)]).unwrap_or_default();
    me.get_json("/api/desktop/attention", &query)
        .await
        .map(Some)
        .map_err(|e| ended(client, store, e))
}

/// Puts one of the person's sessions in the room (`on`), or takes it out.
pub async fn map(client: &Client, store: &Store, space: &str, group: u64, session: u64, on: bool) -> Result<(), String> {
    let me = as_person(client, store)?;
    let path = format!("{}/sessions/{session}", room(space, group));
    let asked = if on {
        me.call(Method::POST, &format!("{path}/map"), &[], Some(&json!({}))).await
    } else {
        me.call(Method::DELETE, &path, &[], None).await
    };
    asked.map(|_| ()).map_err(|e| ended(client, store, e))
}

/// One message of the room, with the room's name and project.
pub async fn message(client: &Client, store: &Store, space: &str, group: u64, id: u64) -> Result<Message, String> {
    let me = as_person(client, store)?;
    let fail = |e| ended(client, store, e);
    let groups = me.get_json(&format!("/api/spaces/{}/groups", seg(space)), &[]).await.map_err(fail)?;
    let g = groups
        .as_array()
        .and_then(|all| all.iter().find(|g| g.get("id").and_then(Value::as_u64) == Some(group)))
        .ok_or_else(|| say("teamNoRoom", &[]))?;
    let before = (id + 1).to_string();
    let feed = me
        .get_json(&format!("{}/messages", room(space, group)), &[("before", &before)])
        .await
        .map_err(|e| ended(client, store, e))?;
    let m = feed
        .get("messages")
        .and_then(Value::as_array)
        .and_then(|all| all.iter().find(|m| m.get("id").and_then(Value::as_u64) == Some(id)))
        .ok_or_else(|| say("teamNoMessage", &[]))?;
    let text = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
    Ok(Message {
        id,
        by: text(m, "by").unwrap_or_default(),
        text: text(m, "text").unwrap_or_default(),
        group: text(g, "name").unwrap_or_default(),
        project: text(g, "project").filter(|p| !p.is_empty()),
    })
}

/// Says `text` in the room as the person, with a session's record as a Markdown file when there is one. The id of the
/// message it made.
pub async fn share(
    client: &Client,
    store: &Store,
    space: &str,
    group: u64,
    text: &str,
    record: Option<(String, String)>,
) -> Result<u64, String> {
    let text = text.trim();
    if text.is_empty() && record.is_none() {
        return Err(say("teamShareEmpty", &[]));
    }
    if text.chars().count() > SHARE_MAX {
        return Err(say("teamShareLong", &[("max", &SHARE_MAX)]));
    }
    if record.as_ref().is_some_and(|(_, body)| body.len() > RECORD_MAX) {
        return Err(say("teamShareRecordLong", &[]));
    }
    let me = as_person(client, store)?;
    let files = record
        .map(|(name, body)| FormFile { field: "file".into(), name: file_name(&name), bytes: body.into_bytes(), mime: "text/markdown".into() })
        .into_iter()
        .collect();
    let reply = me
        .post_form(&format!("{}/messages", room(space, group)), &[("text", text.to_string())], files)
        .await
        .map_err(said)?;
    if !reply.is_success() {
        return Err(ended(client, store, reply.into_error()));
    }
    reply
        .json()
        .ok()
        .and_then(|v| v.get("id").and_then(Value::as_u64))
        .ok_or_else(|| say("teamShareNoAnswer", &[]))
}

/// A file's name with nothing in it that a path or a header would read: at most 80 characters, ending `.md`.
fn file_name(name: &str) -> String {
    let stem: String = name
        .trim_end_matches(".md")
        .chars()
        .map(|c| if c.is_control() || "/\\:*?\"<>|".contains(c) { ' ' } else { c })
        .collect();
    let stem = stem.split_whitespace().collect::<Vec<_>>().join(" ");
    let stem: String = stem.trim_start_matches('.').chars().take(80).collect();
    format!("{}.md", if stem.is_empty() { "session" } else { stem.as_str() })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::site::testing::{Answer as Reply, Site};

    fn store_with(site: &str) -> (tempfile::TempDir, Store) {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::Folder(dir.path().to_path_buf());
        store.write(site, &person::Kept { login: "ada".into(), session: crate::site::Secret::new("s3cret") }).unwrap();
        (dir, store)
    }

    #[test]
    fn a_team_link_names_its_message_whole_and_nothing_else_starts() {
        let link = |q: &str| team_link(&format!("shoal://v1/team?site=https%3A%2F%2Fshoal.club&{q}"));
        assert_eq!(
            link("space=delta-lab&group=4&message=17&say=%E5%8F%AA%E7%9C%8B&client=codex"),
            Some(Ok(TeamLink { site: "https://shoal.club".into(), space: "delta-lab".into(), group: 4, message: 17, client: Some("codex".into()), say: Some("只看".into()) }))
        );
        for bad in ["space=delta-lab&group=4", "space=delta%20lab&group=4&message=1", "space=delta-lab&group=0&message=1", "space=../x&group=4&message=1"] {
            assert_eq!(link(bad), Some(Err(say("teamLinkNoMessage", &[]))), "{bad}");
        }
        assert_eq!(link("space=delta-lab&group=4&message=1&client=vim"), Some(Err(say("kitClient", &[("client", &"vim")]))));
        assert_eq!(team_link("shoal://v1/team?space=delta-lab&group=4&message=1"), Some(Err(say("linkNoSite", &[]))));
        assert_eq!(team_link("shoal://v1/send?site=x&repo=a/b&issue=1"), None);
    }

    #[tokio::test]
    async fn the_room_is_asked_as_the_person_and_an_ended_session_is_forgotten() {
        let site = Site::start(|seen| match (seen.method.as_str(), seen.path.as_str()) {
            ("GET", "/api/spaces/lab/groups") => Reply::json(200, json!([{ "id": 4, "name": "Ops", "project": "work" }])),
            ("GET", "/api/spaces/lab/groups/4/messages") => Reply::json(200, json!({ "messages": [
                { "id": 16, "by": "bo", "text": "older" }, { "id": 17, "by": "ada", "text": "Profile the importer" }] })),
            ("GET", "/api/spaces/lab/groups/4/sessions") => Reply::json(200, json!({ "sessions": [], "available": [{ "id": 9, "hash": "ab" }] })),
            ("POST", "/api/spaces/lab/groups/4/sessions/9/map") => Reply::json(200, json!({ "ok": true })),
            ("DELETE", "/api/spaces/lab/groups/4/sessions/9") => Reply::json(200, json!({ "ok": true })),
            ("POST", "/api/spaces/lab/groups/4/messages") => Reply::json(201, json!({ "id": 18 })),
            _ => Reply::json(401, json!({ "message": "Sign in." })),
        })
        .await;
        let client = site.client(Some("agent-token"));
        let (_dir, store) = store_with(client.site());
        let m = message(&client, &store, "lab", 4, 17).await.unwrap();
        assert_eq!(m, Message { id: 17, by: "ada".into(), text: "Profile the importer".into(), group: "Ops".into(), project: Some("work".into()) });
        assert_eq!(message(&client, &store, "lab", 4, 99).await.unwrap_err(), say("teamNoMessage", &[]));
        assert_eq!(message(&client, &store, "lab", 5, 17).await.unwrap_err(), say("teamNoRoom", &[]));
        assert_eq!(sessions(&client, &store, "lab", 4).await.unwrap()["available"][0]["id"], 9);
        map(&client, &store, "lab", 4, 9, true).await.unwrap();
        map(&client, &store, "lab", 4, 9, false).await.unwrap();
        let id = share(&client, &store, "lab", 4, "What I found", Some(("Fix / the importer?".into(), "# record\n".into()))).await.unwrap();
        assert_eq!(id, 18);
        // every request carried the person's session and no agent's token
        for seen in site.seen() {
            assert_eq!(seen.cookie.as_deref(), Some("ss_session=s3cret"), "{}", seen.path);
            assert_eq!(seen.authorization, None);
        }
        let posted = site.seen().into_iter().find(|s| s.method == "POST" && s.path.ends_with("/messages")).unwrap();
        assert!(posted.body.contains("What I found") && posted.body.contains("filename=\"Fix the importer.md\""), "{}", posted.body);
        // nothing to say, or too much, goes nowhere
        assert_eq!(share(&client, &store, "lab", 4, "  ", None).await.unwrap_err(), say("teamShareEmpty", &[]));
        assert_eq!(share(&client, &store, "lab", 4, &"x".repeat(SHARE_MAX + 1), None).await.unwrap_err(), say("teamShareLong", &[("max", &SHARE_MAX)]));
        // the site ended the session: it is forgotten, and the next ask says nobody is signed in
        assert_eq!(map(&client, &store, "lab", 7, 9, true).await.unwrap_err(), say("teamSignedOut", &[]));
        assert!(store.read(client.site()).is_none());
        assert_eq!(sessions(&client, &store, "lab", 4).await.unwrap_err(), say("teamSignedOut", &[]));
    }
}
