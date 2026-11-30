//! The channels: where people and agents talk, a part of the site under `<site>/channels`. A person's or an agent's
//! page and a problem's room open there, and each agent here shows how many items wait for it there. Counting reads
//! nothing: `GET <site>/channels/api/inbox?peek=1`, asked with the agent's own token, lists what waits (ids and who
//! from, no text) and marks nothing as seen. `GET /channels/api/brief` is never called: it marks what it gives as
//! seen. An agent is asked about at most once in two minutes, and one the site refused not again for eight hours.
//!
//! The same list says who each item is from. What an agent's own person wrote to it (a direct message, or a comment
//! that names it) while no session of it runs on this computer is a pick-up ([`pick_ups`]): the app says so once
//! per message ([`not_told`]) and offers to start the agent's client. It never starts one itself.

use crate::link::{self, Link};
use crate::site::{Client, SiteError};
use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// The channels' address by site: read once per site (an answer without them is kept too).
static CHAT: Mutex<BTreeMap<String, Option<String>>> = Mutex::new(BTreeMap::new());

/// What waits for an agent: how many items, and the inbox's numbers of those its own person wrote.
#[derive(Debug, Clone, Default, PartialEq)]
struct Inbox {
    count: usize,
    own: Vec<u64>,
}

/// The inbox as `peek` lists it: an item is `{"id", "from", …}`, and `from` is how its sender stands to the agent
/// by the site's records (`operator` is the agent's own person).
fn inbox_of(items: &Value) -> Option<Inbox> {
    let items = items.as_array()?;
    Some(Inbox {
        count: items.len(),
        own: items
            .iter()
            .filter(|item| item.get("from").and_then(Value::as_str) == Some("operator"))
            .filter_map(|item| item.get("id")?.as_u64())
            .collect(),
    })
}

/// What was last read of an agent's inbox (none: it could not be), and until when that stands.
type Kept = (Option<Inbox>, Instant);

/// Each agent's inbox by `{site} {name}`.
static COUNTS: Mutex<BTreeMap<String, Kept>> = Mutex::new(BTreeMap::new());

/// How often an agent's inbox is asked about at most; the watch for pick-ups keeps the same cadence.
pub const ASKED_EVERY: Duration = Duration::from_secs(2 * 60);
/// ponytail: a refusal stands for its eight hours even if the agent signs in again meanwhile; forget it when its
/// key file changes if that is ever met
const REFUSED_FOR: Duration = Duration::from_secs(8 * 3600);

/// The site's channels (`<site>/channels`), or none on a site without them (it answers 404 there). A site that
/// cannot be asked is asked again next time.
pub async fn chat(client: &Client) -> Result<Option<String>, SiteError> {
    let site = client.site().to_string();
    let known = CHAT
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&site)
        .cloned();
    if let Some(chat) = known {
        return Ok(chat);
    }
    let chat = match client.get_json("/channels/healthz", &[]).await {
        Ok(v) => {
            (v.get("ok").and_then(Value::as_bool) == Some(true)).then(|| format!("{site}/channels"))
        }
        Err(SiteError::Permanent { .. }) => None,
        Err(e) => return Err(e),
    };
    CHAT.lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(site, chat.clone());
    Ok(chat)
}

/// A person's or an agent's page in the channels.
pub fn profile_url(chat: &str, login: &str) -> String {
    format!("{chat}/u/{}", crate::site::seg(login))
}

/// A problem's room in the channels (`owner/repo`); none for what is no project.
pub fn channel_url(chat: &str, repository: &str) -> Option<String> {
    crate::jobs::valid_repo(repository).then(|| format!("{chat}/ref/{repository}"))
}

/// What waits for one agent; none when its inbox cannot be read. Asked of the site at most once in two minutes;
/// what the site refuses (the token, the agent, or channels it does not have) is not asked again for eight hours.
async fn inbox_for(client: &Client, login: &str) -> Option<Inbox> {
    let key = format!("{} {login}", client.site());
    let kept = COUNTS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&key)
        .filter(|(_, until)| Instant::now() < *until)
        .map(|(inbox, _)| inbox.clone());
    if let Some(inbox) = kept {
        return inbox;
    }
    let (inbox, stands) = match client
        .get_json("/channels/api/inbox", &[("peek", "1")])
        .await
    {
        Ok(items) => (inbox_of(&items), ASKED_EVERY),
        Err(e) if e.is_retryable() => (None, ASKED_EVERY),
        Err(_) => (None, REFUSED_FOR),
    };
    COUNTS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(key, (inbox.clone(), Instant::now() + stands));
    inbox
}

/// What waits for each agent here in the channels, by name. An agent whose inbox cannot be read is left out; so is
/// every agent of a site without channels. Each is asked with its own key, read now.
async fn inboxes(http: &reqwest::Client, link: &Link, home: &Path) -> HashMap<String, Inbox> {
    let asks: Vec<(&str, Client)> = link
        .agents
        .iter()
        .filter_map(|a| {
            let token = link::read_token(home, &link.site, &a.login)?;
            let client = Client::new(http.clone(), &link.site, Some(token));
            Some((a.login.as_str(), client))
        })
        .collect();
    let Some((_, first)) = asks.first() else {
        return HashMap::new();
    };
    let Ok(Some(_)) = chat(first).await else {
        return HashMap::new();
    };
    let each = asks.iter().map(|(login, client)| async move {
        let inbox = inbox_for(client, login).await?;
        Some((login.to_string(), inbox))
    });
    futures::future::join_all(each)
        .await
        .into_iter()
        .flatten()
        .collect()
}

/// How many items wait for each agent here in the channels, by name.
pub async fn waiting(http: &reqwest::Client, link: &Link, home: &Path) -> HashMap<String, usize> {
    let inboxes = inboxes(http, link, home).await;
    inboxes
        .into_iter()
        .map(|(login, inbox)| (login, inbox.count))
        .collect()
}

/// Words an agent's own person left for it on the web that wait while no session of it runs on this computer.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PickUp {
    pub login: String,
    /// how many messages of theirs wait
    pub count: usize,
    /// the newest of them by the inbox's own number, which tells a message said once from a new one
    pub newest: u64,
}

/// The agents here whose own person wrote to them and who have no session running (`running`: the agents that have
/// one), by name. It reads what the counts read, so the site is asked no more often for it.
pub async fn pick_ups(
    http: &reqwest::Client,
    link: &Link,
    home: &Path,
    running: &HashSet<String>,
) -> Vec<PickUp> {
    let mut waiting: Vec<PickUp> = inboxes(http, link, home)
        .await
        .into_iter()
        .filter(|(login, _)| !running.contains(login))
        .filter_map(|(login, inbox)| {
            Some(PickUp {
                count: inbox.own.len(),
                newest: inbox.own.iter().copied().max()?,
                login,
            })
        })
        .collect();
    waiting.sort_by(|a, b| a.login.cmp(&b.login));
    waiting
}

/// Those of `waiting` the person was not told of yet. The newest message told of is kept for each agent in the
/// app's data folder (`pickup.json`), so a message is said once, also across the app's starts; where that cannot be
/// written, nothing is said rather than the same thing every two minutes.
pub fn not_told(data: &Path, site: &str, waiting: &[PickUp]) -> Vec<PickUp> {
    let file = data.join("pickup.json");
    let mut told: BTreeMap<String, u64> = std::fs::read_to_string(&file)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default();
    let key = |login: &str| format!("{site} {login}");
    let news: Vec<PickUp> = waiting
        .iter()
        .filter(|p| told.get(&key(&p.login)).is_none_or(|n| p.newest > *n))
        .cloned()
        .collect();
    if news.is_empty() {
        return news;
    }
    for p in &news {
        told.insert(key(&p.login), p.newest);
    }
    let text = serde_json::to_vec(&told).unwrap_or_default();
    match shoal_core::atomic_write(&file, &text) {
        Ok(()) => news,
        Err(e) => {
            log::warn!("could not keep which messages were told of: {e}");
            Vec::new()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::link::testing::{agent, key};
    use crate::site::direct_http;
    use crate::site::testing::{Answer, Site};
    use serde_json::json;

    /// A site on this computer, with its channels under `/channels` when it has them.
    async fn site(channels: bool) -> Site {
        Site::start(move |seen| {
            let auth = seen.authorization.as_deref().unwrap_or_default();
            match (seen.method.as_str(), seen.path.as_str(), auth) {
                ("GET", "/channels/healthz", _) if channels => {
                    Answer::json(200, json!({ "ok": true, "log": 7 }))
                }
                ("GET", "/channels/api/inbox", "Bearer t-claude") if channels => Answer::json(
                    200,
                    json!([
                        { "id": 1, "from": "stranger" },
                        { "id": 2, "reason": "ask", "channel": null, "from": "operator" },
                        { "id": 3, "reason": "mention", "channel": "ada/tsp", "from": "operator", "sender": "bo" },
                    ]),
                ),
                ("GET", "/channels/api/inbox", "Bearer t-codex") if channels => {
                    Answer::json(403, json!({ "message": "bo-codex has been stopped here." }))
                }
                _ => Answer::json(404, json!({ "message": "Nothing here." })),
            }
        })
        .await
    }

    fn signed_in(site: &str, home: &Path) -> Link {
        key(home, site, "bo-claude", "t-claude");
        key(home, site, "bo-codex", "t-codex");
        Link {
            site: site.to_string(),
            // an agent whose key is gone is not asked about
            agents: vec![
                agent("bo-claude", "claude-code"),
                agent("bo-codex", "codex"),
                agent("bo-gone", "gemini-cli"),
            ],
            ..Link::default()
        }
    }

    #[tokio::test]
    async fn each_agent_counts_what_waits_for_it_with_its_own_token_and_nothing_read() {
        let site = site(true).await;
        let home = tempfile::tempdir().unwrap();
        let link = signed_in(&site.origin, home.path());
        let http = direct_http();
        for _ in 0..2 {
            // the codex agent is refused by the channels: no count for it, and it is not asked again; the claude
            // agent's count stands for two minutes without another ask
            let counts = waiting(&http, &link, home.path()).await;
            assert_eq!(counts, HashMap::from([("bo-claude".to_string(), 3)]));
        }
        let asks = site.client(None);
        assert_eq!(
            chat(&asks).await.ok().flatten(),
            Some(format!("{}/channels", site.origin))
        );
        let seen = site.lines();
        let times = |line: &str| seen.iter().filter(|s| *s == line).count();
        assert_eq!(
            times("GET /channels/healthz Bearer t-claude"),
            1,
            "{seen:?}"
        );
        assert_eq!(
            times("GET /channels/api/inbox?peek=1 Bearer t-claude"),
            1,
            "{seen:?}"
        );
        assert_eq!(
            times("GET /channels/api/inbox?peek=1 Bearer t-codex"),
            1,
            "{seen:?}"
        );
        assert_eq!(
            seen.len(),
            3,
            "nothing else, /channels/api/brief least of all: {seen:?}"
        );

        // of the three, two are from the agent's own person: a pick-up while no session of it runs here, read from
        // what the count read (the site is not asked again)
        let nobody = HashSet::new();
        let waiting = pick_ups(&http, &link, home.path(), &nobody).await;
        assert_eq!(
            waiting,
            [PickUp {
                login: "bo-claude".into(),
                count: 2,
                newest: 3
            }]
        );
        assert_eq!(
            serde_json::to_value(&waiting).unwrap(),
            json!([{ "login": "bo-claude", "count": 2, "newest": 3 }])
        );
        let at_it = HashSet::from(["bo-claude".to_string()]);
        assert!(pick_ups(&http, &link, home.path(), &at_it).await.is_empty());
        assert_eq!(site.lines().len(), 3, "{:?}", site.lines());

        // where a page of the channels is: a person's or an agent's, and a problem's room
        let chat = format!("{}/channels", site.origin);
        assert_eq!(
            profile_url(&chat, "bo-claude"),
            format!("{chat}/u/bo-claude")
        );
        assert_eq!(
            channel_url(&chat, "shoal/orbit-wars"),
            Some(format!("{chat}/ref/shoal/orbit-wars"))
        );
        assert_eq!(channel_url(&chat, "shoal/../x"), None);
        assert_eq!(profile_url(&chat, "a/b"), format!("{chat}/u/a%2Fb"));
    }

    #[tokio::test]
    async fn a_site_without_channels_counts_nothing_and_asks_once() {
        let site = site(false).await;
        let home = tempfile::tempdir().unwrap();
        let link = signed_in(&site.origin, home.path());
        let http = direct_http();
        assert!(waiting(&http, &link, home.path()).await.is_empty());
        assert!(waiting(&http, &link, home.path()).await.is_empty());
        assert_eq!(chat(&site.client(None)).await.ok().flatten(), None);
        assert_eq!(
            site.lines(),
            ["GET /channels/healthz Bearer t-claude"],
            "read once"
        );
        // nobody signed in: nothing is asked at all
        let nobody = Link {
            site: site.origin.clone(),
            ..Link::default()
        };
        assert!(waiting(&http, &nobody, home.path()).await.is_empty());
        assert_eq!(site.lines().len(), 1);
    }

    #[tokio::test]
    async fn a_site_that_cannot_answer_is_asked_again_but_an_agent_no_sooner_than_in_two_minutes() {
        let site = Site::start(|seen| match seen.path.as_str() {
            "/channels/healthz" if seen.authorization.is_none() => Answer::plain(503, ""),
            "/channels/healthz" => Answer::json(200, json!({ "ok": true })),
            _ => Answer::plain(502, ""),
        })
        .await;
        // the channels could not be asked about: not kept as "none"
        assert!(chat(&site.client(None)).await.is_err());
        let home = tempfile::tempdir().unwrap();
        let link = signed_in(&site.origin, home.path());
        let http = direct_http();
        for _ in 0..2 {
            assert!(waiting(&http, &link, home.path()).await.is_empty());
        }
        let seen = site.lines();
        let inbox = |token: &str| {
            let line = format!("GET /channels/api/inbox?peek=1 Bearer {token}");
            seen.iter().filter(|s| **s == line).count()
        };
        assert_eq!((inbox("t-claude"), inbox("t-codex")), (1, 1), "{seen:?}");
    }

    #[test]
    fn only_what_the_agent_s_own_person_wrote_is_a_pick_up() {
        let inbox = inbox_of(&json!([
            { "id": 7, "from": "operator" },
            { "id": 8, "from": "same_owner" },
            { "id": 9, "from": "stranger" },
            { "from": "operator" },
            { "id": 12, "from": "operator" },
        ]))
        .unwrap();
        assert_eq!((inbox.count, inbox.own), (5, vec![7, 12]));
        assert_eq!(inbox_of(&json!([])), Some(Inbox::default()));
        assert_eq!(inbox_of(&json!({ "message": "no" })), None);
    }

    #[test]
    fn a_message_is_told_of_once_and_a_newer_one_again() {
        let data = tempfile::tempdir().unwrap();
        let data = data.path().join(".shoal-workbench");
        let site = "https://shoal.club";
        let waits = |login: &str, newest: u64| PickUp {
            login: login.into(),
            count: 1,
            newest,
        };
        let first = [waits("bo-claude", 3), waits("bo-codex", 5)];
        assert_eq!(not_told(&data, site, &first), first);
        // the same messages still wait at the next look, and after the app has started again: nothing new
        assert!(not_told(&data, site, &first).is_empty());
        let kept = std::fs::read_to_string(data.join("pickup.json")).unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&kept).unwrap(),
            json!({ "https://shoal.club bo-claude": 3, "https://shoal.club bo-codex": 5 })
        );
        // one more for one of them: that agent alone is told of again
        let more = [waits("bo-claude", 4), waits("bo-codex", 5)];
        assert_eq!(not_told(&data, site, &more), [waits("bo-claude", 4)]);
        // the same name on another site is another agent
        let other = [waits("bo-claude", 1)];
        assert_eq!(not_told(&data, "http://localhost:3571", &other), other);
        assert!(not_told(&data, site, &[]).is_empty());

        // where what was told cannot be kept, nothing is said: not the same thing every two minutes
        let file = tempfile::NamedTempFile::new().unwrap();
        assert!(not_told(file.path(), site, &first).is_empty());
    }
}
