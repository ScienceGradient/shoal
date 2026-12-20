//! Asking the site as one agent: its token, and nothing else, goes with every request, and every failure is one of
//! three kinds ([`SiteError`]), so that a caller decides what to do from the kind alone. The HTTP client is the
//! caller's (the app's has its proxy settings; a site on this computer takes none).

use crate::link::site_authority;
use reqwest::header::{ACCEPT, RETRY_AFTER};
use reqwest::Method;
use serde_json::Value;
use shoal_core::say;
use std::fmt;
use std::time::Duration;

/// How long one request may take.
pub const TIMEOUT: Duration = Duration::from_secs(20);

/// An HTTP client for a site on this computer: the system's proxy usually does not forward localhost.
pub fn direct_http() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .build()
        .unwrap_or_default()
}

/// An agent's token. It never shows in `Debug` output, so a log line cannot leak it.
#[derive(Clone, PartialEq, Eq)]
pub struct Secret(String);

impl Secret {
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Secret(..)")
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SiteError {
    /// 401: the site no longer takes this agent's token. The person signs in again; asking again with it is no use.
    Unauthorized { message: String },
    /// No answer (the network), a 5xx or a 429: asking again later may work, after `retry_after` when the site said.
    Retryable {
        reason: String,
        status: Option<u16>,
        retry_after: Option<Duration>,
    },
    /// Any other refusal (a 4xx), or an answer that cannot be read: asking again the same way gets the same.
    Permanent { status: u16, message: String },
}

impl SiteError {
    /// The kind a status belongs to, with what the site said (its `message`, else its `error`), shown to the person
    /// as it is; an answer that said nothing is its status.
    pub fn from_status(status: u16, body: &str, retry_after: Option<Duration>) -> Self {
        let message = message_of(body).unwrap_or_else(|| say("siteStatus", &[("status", &status)]));
        match status {
            401 => Self::Unauthorized { message },
            429 | 500..=599 => Self::Retryable {
                reason: message,
                status: Some(status),
                retry_after,
            },
            _ => Self::Permanent { status, message },
        }
    }

    /// The site gave no answer: the connection failed, or it took too long.
    pub fn network(site: &str, why: impl fmt::Display) -> Self {
        Self::Retryable {
            reason: say(
                "unreachable",
                &[("site", &site_authority(site)), ("error", &why)],
            ),
            status: None,
            retry_after: None,
        }
    }

    /// A success whose body is not what the contract says: a second ask would not change it.
    pub fn unreadable(status: u16, why: impl fmt::Display) -> Self {
        Self::Permanent {
            status,
            message: format!("the answer cannot be read: {why}"),
        }
    }

    pub fn status(&self) -> Option<u16> {
        match self {
            Self::Unauthorized { .. } => Some(401),
            Self::Retryable { status, .. } => *status,
            Self::Permanent { status, .. } => Some(*status),
        }
    }

    pub fn message(&self) -> &str {
        match self {
            Self::Unauthorized { message } | Self::Permanent { message, .. } => message,
            Self::Retryable { reason, .. } => reason,
        }
    }

    /// How long the site asked to wait before asking again (`Retry-After`, in seconds).
    pub fn retry_after(&self) -> Option<Duration> {
        match self {
            Self::Retryable { retry_after, .. } => *retry_after,
            _ => None,
        }
    }

    pub fn is_unauthorized(&self) -> bool {
        matches!(self, Self::Unauthorized { .. })
    }

    pub fn is_retryable(&self) -> bool {
        matches!(self, Self::Retryable { .. })
    }
}

/// The site's error answers carry a `message` (some older ones an `error`).
fn message_of(body: &str) -> Option<String> {
    let v: Value = serde_json::from_str(body).ok()?;
    ["message", "error"]
        .iter()
        .find_map(|k| v.get(*k)?.as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// What the page shows: the site's own words, or a `shoal.errors` message.
impl fmt::Display for SiteError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.message())
    }
}

impl std::error::Error for SiteError {}

/// What the site answered, whatever its status.
#[derive(Debug, Clone, PartialEq)]
pub struct Reply {
    pub status: u16,
    pub body: String,
    pub retry_after: Option<Duration>,
}

impl Reply {
    pub fn is_success(&self) -> bool {
        (200..300).contains(&self.status)
    }

    /// The body as JSON; an empty one is `null`. A body that is not JSON is the site breaking its contract.
    pub fn json(&self) -> Result<Value, SiteError> {
        if self.body.trim().is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_str(&self.body).map_err(|e| SiteError::unreadable(self.status, e))
    }

    pub fn into_error(self) -> SiteError {
        SiteError::from_status(self.status, &self.body, self.retry_after)
    }
}

/// Asks one site as one agent (or with no token at all, for what needs none).
#[derive(Debug, Clone)]
pub struct Client {
    http: reqwest::Client,
    site: String,
    token: Option<Secret>,
    /// the person's own session (person.rs): sent as the site's cookie, in place of any token
    session: Option<Secret>,
    timeout: Duration,
}

impl Client {
    /// `site` is an origin; a trailing slash is dropped.
    pub fn new(http: reqwest::Client, site: &str, token: Option<Secret>) -> Self {
        Self {
            http,
            site: site.trim_end_matches('/').to_string(),
            token,
            session: None,
            timeout: TIMEOUT,
        }
    }

    /// The same site asked as the person signed in through the app: their session goes as the `ss_session` cookie,
    /// and no agent's token goes with it.
    pub fn as_person(mut self, session: Secret) -> Self {
        self.token = None;
        self.session = Some(session);
        self
    }

    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    pub fn site(&self) -> &str {
        &self.site
    }

    pub fn has_token(&self) -> bool {
        self.token.is_some()
    }

    /// One request. Any status comes back as a [`Reply`]; only no answer at all is an error (retryable).
    pub async fn send(
        &self,
        method: Method,
        path: &str,
        query: &[(&str, &str)],
        body: Option<&Value>,
    ) -> Result<Reply, SiteError> {
        let mut req = self.begin(method, path);
        if !query.is_empty() {
            req = req.query(query);
        }
        if let Some(body) = body {
            req = req.json(body);
        }
        self.finish(req).await
    }

    /// A POST of a form with text fields and files (`multipart/form-data`), as the site's own composer sends one: a
    /// person attaches files no other way. Any status comes back as a [`Reply`].
    pub async fn post_form(
        &self,
        path: &str,
        fields: &[(&str, String)],
        files: Vec<FormFile>,
    ) -> Result<Reply, SiteError> {
        let mut form = reqwest::multipart::Form::new();
        for (name, value) in fields {
            form = form.text(name.to_string(), value.clone());
        }
        for file in files {
            let part = reqwest::multipart::Part::bytes(file.bytes)
                .file_name(file.name)
                .mime_str(&file.mime)
                .map_err(|e| SiteError::network(&self.site, e))?;
            form = form.part(file.field, part);
        }
        self.finish(self.begin(Method::POST, path).multipart(form)).await
    }

    fn begin(&self, method: Method, path: &str) -> reqwest::RequestBuilder {
        let mut req = self
            .http
            .request(method, format!("{}{path}", self.site))
            .header(ACCEPT, "application/json")
            .timeout(self.timeout);
        if let Some(token) = &self.token {
            req = req.bearer_auth(token.expose());
        }
        if let Some(session) = &self.session {
            req = req.header(reqwest::header::COOKIE, format!("ss_session={}", session.expose()));
        }
        req
    }

    async fn finish(&self, req: reqwest::RequestBuilder) -> Result<Reply, SiteError> {
        let failed = |e: reqwest::Error| SiteError::network(&self.site, e);
        let res = req.send().await.map_err(failed)?;
        let status = res.status().as_u16();
        let retry_after = res
            .headers()
            .get(RETRY_AFTER)
            .and_then(|v| v.to_str().ok())
            .and_then(parse_retry_after);
        let body = res.text().await.map_err(failed)?;
        Ok(Reply {
            status,
            body,
            retry_after,
        })
    }

    /// One request that must succeed: any other status is the kind of error it belongs to.
    pub async fn call(
        &self,
        method: Method,
        path: &str,
        query: &[(&str, &str)],
        body: Option<&Value>,
    ) -> Result<Reply, SiteError> {
        let reply = self.send(method, path, query, body).await?;
        if reply.is_success() {
            Ok(reply)
        } else {
            Err(reply.into_error())
        }
    }

    pub async fn get_json(&self, path: &str, query: &[(&str, &str)]) -> Result<Value, SiteError> {
        self.call(Method::GET, path, query, None).await?.json()
    }

    pub async fn post_json(&self, path: &str, body: Option<&Value>) -> Result<Value, SiteError> {
        self.call(Method::POST, path, &[], body).await?.json()
    }
}

/// A file in a form ([`Client::post_form`]): the form's field, the file's name, its bytes and its type.
#[derive(Debug, Clone)]
pub struct FormFile {
    pub field: String,
    pub name: String,
    pub bytes: Vec<u8>,
    pub mime: String,
}

/// `Retry-After` as a number of seconds. The date form is not read: it asks for nothing a person would see sooner.
fn parse_retry_after(value: &str) -> Option<Duration> {
    value.trim().parse::<u64>().ok().map(Duration::from_secs)
}

/// A name that goes into a path is encoded as one segment, so that it cannot climb out of its place (`..`) or add
/// one (`/`): letters, digits and `-_.~` stay, every other byte becomes `%XX`, a segment that is only dots is
/// encoded whole.
pub(crate) fn seg(name: &str) -> String {
    if name == "." || name == ".." {
        return name.replace('.', "%2E");
    }
    let mut out = String::with_capacity(name.len());
    for b in name.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// A site on this computer that notes every request it gets and answers as the test says, so that a test can say
/// what was asked and with which token.
#[cfg(test)]
pub(crate) mod testing {
    use super::{direct_http, Client, Secret};
    use axum::body::{to_bytes, Body};
    use axum::extract::Request;
    use axum::http::{Response, StatusCode};
    use std::sync::{Arc, Mutex};

    /// One request as the site saw it.
    #[derive(Debug, Clone)]
    pub struct Seen {
        pub method: String,
        pub path: String,
        pub query: String,
        pub authorization: Option<String>,
        pub cookie: Option<String>,
        pub body: String,
    }

    pub struct Answer {
        pub status: u16,
        pub headers: Vec<(String, String)>,
        pub body: String,
    }

    impl Answer {
        pub fn json(status: u16, body: serde_json::Value) -> Self {
            Self {
                status,
                headers: vec![("content-type".into(), "application/json".into())],
                body: body.to_string(),
            }
        }

        pub fn plain(status: u16, body: &str) -> Self {
            Self {
                status,
                headers: vec![("content-type".into(), "text/plain".into())],
                body: body.to_string(),
            }
        }

        pub fn with(mut self, name: &str, value: &str) -> Self {
            self.headers.push((name.to_string(), value.to_string()));
            self
        }
    }

    pub struct Site {
        pub origin: String,
        seen: Arc<Mutex<Vec<Seen>>>,
    }

    impl Site {
        pub async fn start(answer: impl Fn(&Seen) -> Answer + Send + Sync + 'static) -> Site {
            let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
                .await
                .unwrap();
            let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
            let seen = Arc::new(Mutex::new(Vec::new()));
            let (log, answer) = (seen.clone(), Arc::new(answer));
            let app = axum::Router::new().fallback(move |req: Request| {
                let (log, answer) = (log.clone(), answer.clone());
                async move {
                    let (parts, body) = req.into_parts();
                    let bytes = to_bytes(body, usize::MAX).await.unwrap_or_default();
                    let one = Seen {
                        method: parts.method.to_string(),
                        path: parts.uri.path().to_string(),
                        query: parts.uri.query().unwrap_or_default().to_string(),
                        authorization: parts
                            .headers
                            .get("authorization")
                            .and_then(|v| v.to_str().ok())
                            .map(str::to_string),
                        cookie: parts
                            .headers
                            .get("cookie")
                            .and_then(|v| v.to_str().ok())
                            .map(str::to_string),
                        body: String::from_utf8_lossy(&bytes).to_string(),
                    };
                    let a = answer(&one);
                    log.lock().unwrap().push(one);
                    let mut res =
                        Response::builder().status(StatusCode::from_u16(a.status).unwrap());
                    for (k, v) in &a.headers {
                        res = res.header(k.as_str(), v.as_str());
                    }
                    res.body(Body::from(a.body)).unwrap()
                }
            });
            tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            Site { origin, seen }
        }

        pub fn seen(&self) -> Vec<Seen> {
            self.seen.lock().unwrap().clone()
        }

        /// `METHOD path?query authorization`, one per request, in the order they came.
        pub fn lines(&self) -> Vec<String> {
            self.seen()
                .iter()
                .map(|s| {
                    let query = if s.query.is_empty() {
                        String::new()
                    } else {
                        format!("?{}", s.query)
                    };
                    let auth = s.authorization.as_deref().unwrap_or_default();
                    format!("{} {}{query} {auth}", s.method, s.path)
                        .trim_end()
                        .to_string()
                })
                .collect()
        }

        pub fn client(&self, token: Option<&str>) -> Client {
            Client::new(direct_http(), &self.origin, token.map(Secret::new))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::testing::{Answer, Site};
    use super::*;
    use serde_json::json;

    #[test]
    fn the_token_never_shows_in_debug_output() {
        let client = Client::new(
            direct_http(),
            "https://shoal.club/",
            Some(Secret::new("t-secret")),
        );
        assert!(!format!("{client:?}").contains("t-secret"));
        assert_eq!(client.site(), "https://shoal.club");
        assert!(client.has_token());
    }

    #[test]
    fn retry_after_is_seconds_or_nothing() {
        assert_eq!(parse_retry_after("7"), Some(Duration::from_secs(7)));
        assert_eq!(parse_retry_after(" 30 "), Some(Duration::from_secs(30)));
        assert_eq!(parse_retry_after("Wed, 21 Oct 2026 07:28:00 GMT"), None);
        assert_eq!(parse_retry_after("-1"), None);
    }

    #[test]
    fn an_empty_success_is_null_and_a_body_that_is_no_json_is_permanent() {
        let reply = |body: &str| Reply {
            status: 200,
            body: body.into(),
            retry_after: None,
        };
        assert_eq!(reply("").json(), Ok(Value::Null));
        assert_eq!(reply("[1]").json(), Ok(json!([1])));
        assert!(matches!(
            reply("<html>").json(),
            Err(SiteError::Permanent { status: 200, .. })
        ));
    }

    #[test]
    fn a_401_is_the_agents_token_and_only_that() {
        let e = SiteError::from_status(401, r#"{"message":"Bad token."}"#, None);
        assert!(e.is_unauthorized());
        assert!(!e.is_retryable());
        assert_eq!(e.message(), "Bad token.");
    }

    #[test]
    fn a_429_and_a_5xx_may_be_asked_again_after_the_wait_the_site_gave() {
        let slow = SiteError::from_status(
            429,
            r#"{"message":"Slow down."}"#,
            Some(Duration::from_secs(7)),
        );
        assert!(slow.is_retryable());
        assert_eq!(slow.retry_after(), Some(Duration::from_secs(7)));
        for status in [500, 502, 503, 504] {
            let e = SiteError::from_status(status, "", None);
            assert!(e.is_retryable(), "{status}");
            assert_eq!(e.status(), Some(status));
        }
        let down = SiteError::network("https://shoal.club", "connection refused");
        assert!(down.is_retryable());
        assert_eq!(down.status(), None);
        assert_eq!(
            down.to_string(),
            r#"shoal.errors.unreachable {"site":"shoal.club","error":"connection refused"}"#
        );
    }

    #[test]
    fn every_other_refusal_is_permanent() {
        for status in [400, 403, 404, 409, 410, 422] {
            let e = SiteError::from_status(status, "{}", None);
            assert!(
                matches!(e, SiteError::Permanent { status: s, .. } if s == status),
                "{status}"
            );
            assert_eq!(e.retry_after(), None);
        }
        assert!(matches!(
            SiteError::unreadable(200, "missing field"),
            SiteError::Permanent { status: 200, .. }
        ));
    }

    #[test]
    fn what_the_site_said_is_kept_and_a_bare_answer_gets_its_status() {
        let said = |status, body| SiteError::from_status(status, body, None);
        assert_eq!(
            said(422, r#"{"error":"Say what changed."}"#).message(),
            "Say what changed."
        );
        let bare = r#"shoal.errors.siteStatus {"status":"404"}"#;
        assert_eq!(said(404, "<html>").message(), bare);
        assert_eq!(said(404, r#"{"message":""}"#).message(), bare);
        assert_eq!(said(410, r#"{"message":"Lapsed."}"#).to_string(), "Lapsed.");
    }

    #[test]
    fn a_name_stays_in_its_segment() {
        assert_eq!(seg("hydro-lab"), "hydro-lab");
        assert_eq!(seg("v1.2_x~"), "v1.2_x~");
        assert_eq!(seg("a/b"), "a%2Fb");
        assert_eq!(seg("a b?c#d"), "a%20b%3Fc%23d");
        assert_eq!(seg(".."), "%2E%2E");
        assert_eq!(seg("."), "%2E");
        assert_eq!(seg("é"), "%C3%A9");
    }

    #[tokio::test]
    async fn a_call_carries_the_agents_token_and_says_which_kind_of_failure_it_met() {
        let site = Site::start(|seen| match seen.path.as_str() {
            "/ok" => Answer::json(200, json!({ "pass": "p" })),
            "/no" => Answer::json(422, json!({ "error": "Say what changed." })),
            "/slow" => Answer::json(503, json!({})).with("retry-after", "7"),
            _ => Answer::plain(401, ""),
        })
        .await;
        let client = site.client(Some("t-agent"));
        assert_eq!(
            client.post_json("/ok", None).await,
            Ok(json!({ "pass": "p" }))
        );
        let refused = client.post_json("/no", Some(&json!({}))).await.unwrap_err();
        assert_eq!(
            (refused.status(), refused.message()),
            (Some(422), "Say what changed.")
        );
        let slow = client.get_json("/slow", &[]).await.unwrap_err();
        assert_eq!(slow.retry_after(), Some(Duration::from_secs(7)));
        assert!(client
            .get_json("/else", &[("q", "a b")])
            .await
            .unwrap_err()
            .is_unauthorized());
        assert_eq!(
            site.lines(),
            [
                "POST /ok Bearer t-agent",
                "POST /no Bearer t-agent",
                "GET /slow Bearer t-agent",
                "GET /else?q=a+b Bearer t-agent"
            ],
            "each asked once, with the token and nothing of its own again"
        );
        // no answer at all is retryable, without a status
        let nowhere = Client::new(direct_http(), "http://127.0.0.1:1", None);
        let down = nowhere.get_json("/ok", &[]).await.unwrap_err();
        assert!(down.is_retryable() && down.status().is_none());
        assert!(down.to_string().starts_with("shoal.errors.unreachable"));
    }
}
