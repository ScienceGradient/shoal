//! The one HTTP client for everything the app asks of the network. It goes through the outbound proxy a person
//! set, and follows the system's proxy when none is set. Also here: whether a proxy carries requests, and which
//! local proxies run.

use once_cell::sync::OnceCell;
use reqwest::Client;
use serde::Serialize;
use std::env;
use std::net::{IpAddr, Ipv4Addr, SocketAddrV4, TcpStream};
use std::sync::RwLock;
use std::time::{Duration, Instant};

static GLOBAL_CLIENT: OnceCell<RwLock<Client>> = OnceCell::new();

/// A client that uses no proxy at all, for an address on this computer (Ollama, LM Studio and the like).
static DIRECT_CLIENT: OnceCell<Client> = OnceCell::new();

/// The proxy in use, for logs and for asking.
static CURRENT_PROXY_URL: OnceCell<RwLock<Option<String>>> = OnceCell::new();

/// The port the old app's local router listened on. A system proxy left pointing there leads nowhere now.
const OLD_ROUTER_PORT: u16 = 15821;

/// Builds the client, once at startup.
///
/// `proxy_url` is like `http://127.0.0.1:7890` or `socks5://127.0.0.1:1080`; `None` or an empty string means no
/// proxy of the app's own.
pub fn init(proxy_url: Option<&str>) -> Result<(), String> {
    let effective_url = proxy_url.filter(|s| !s.trim().is_empty());
    let client = build_client(effective_url)?;

    if GLOBAL_CLIENT.set(RwLock::new(client.clone())).is_err() {
        log::warn!(
            "[GlobalProxy] [GP-003] Already initialized, updating instead: {}",
            effective_url
                .map(mask_url)
                .unwrap_or_else(|| "direct connection".to_string())
        );
        return apply_proxy(proxy_url);
    }

    let _ = CURRENT_PROXY_URL.set(RwLock::new(effective_url.map(|s| s.to_string())));

    log::info!(
        "[GlobalProxy] Initialized: {}",
        effective_url
            .map(mask_url)
            .unwrap_or_else(|| "direct connection".to_string())
    );

    Ok(())
}

/// Builds the client from the proxy saved in the database. A saved proxy that cannot be used is cleared, and the
/// client is built without one.
pub fn init_from_database(db: &crate::database::Database) {
    let proxy_url = db.get_global_proxy_url().ok().flatten();

    if let Err(e) = init(proxy_url.as_deref()) {
        log::error!("[GlobalProxy] [GP-005] Failed to initialize with saved config: {e}");

        if proxy_url.is_some() {
            log::warn!("[GlobalProxy] [GP-006] Clearing invalid proxy config from database");
            if let Err(clear_err) = db.set_global_proxy_url(None) {
                log::error!("[GlobalProxy] [GP-007] Failed to clear invalid config: {clear_err}");
            }
        }

        if let Err(fallback_err) = init(None) {
            log::error!(
                "[GlobalProxy] [GP-008] Failed to initialize direct connection: {fallback_err}"
            );
        }
    }
}

/// Checks that a proxy URL can be used, without using it: for checking before it is saved.
pub fn validate_proxy(proxy_url: Option<&str>) -> Result<(), String> {
    let effective_url = proxy_url.filter(|s| !s.trim().is_empty());
    build_client(effective_url)?;
    Ok(())
}

/// Puts a proxy into use while the app runs; `None` or an empty string takes it out.
pub fn apply_proxy(proxy_url: Option<&str>) -> Result<(), String> {
    let effective_url = proxy_url.filter(|s| !s.trim().is_empty());
    let new_client = build_client(effective_url)?;

    if let Some(lock) = GLOBAL_CLIENT.get() {
        let mut client = lock.write().map_err(|e| {
            log::error!("[GlobalProxy] [GP-001] Failed to acquire write lock: {e}");
            "Failed to update proxy: lock poisoned".to_string()
        })?;
        *client = new_client;
    } else {
        return init(proxy_url);
    }

    if let Some(lock) = CURRENT_PROXY_URL.get() {
        let mut url = lock.write().map_err(|e| {
            log::error!("[GlobalProxy] [GP-002] Failed to acquire URL write lock: {e}");
            "Failed to update proxy URL record: lock poisoned".to_string()
        })?;
        *url = effective_url.map(|s| s.to_string());
    }

    log::info!(
        "[GlobalProxy] Applied: {}",
        effective_url
            .map(mask_url)
            .unwrap_or_else(|| "direct connection".to_string())
    );

    Ok(())
}

/// The client: through the proxy that was set, else following the system's proxy.
pub fn get() -> Client {
    GLOBAL_CLIENT
        .get()
        .and_then(|lock| lock.read().ok())
        .map(|c| c.clone())
        .unwrap_or_else(|| {
            log::warn!("[GlobalProxy] [GP-004] Client not initialized, using fallback");
            build_client(None).unwrap_or_default()
        })
}

/// The client for an address: straight to this computer's own addresses, [`get`] for the rest.
///
/// reqwest does not leave this computer's addresses out by itself: a proxy that was set applies to every target,
/// and the system's proxy is left only for what `NO_PROXY` names (macOS's own list of hosts is not read). A model
/// server on this computer would be sent to the proxy, which cannot reach it.
pub fn get_for_url(url: &str) -> Client {
    if is_loopback_url(url) {
        direct_client()
    } else {
        get()
    }
}

/// The proxy a request to `url` goes through: none for this computer's own addresses, the one in use for the rest.
pub fn proxy_url_for(url: &str) -> Option<String> {
    upstream_proxy_for(url, get_current_proxy_url())
}

fn upstream_proxy_for(url: &str, current: Option<String>) -> Option<String> {
    if is_loopback_url(url) {
        None
    } else {
        current
    }
}

fn direct_client() -> Client {
    DIRECT_CLIENT
        .get_or_init(|| {
            base_builder().no_proxy().build().unwrap_or_else(|e| {
                log::warn!("[GlobalProxy] Failed to build direct client: {e}");
                Client::new()
            })
        })
        .clone()
}

/// Whether the address is this computer's own: `localhost`, `*.localhost`, `127.0.0.0/8`, `::1`.
pub fn is_loopback_url(url: &str) -> bool {
    let Ok(parsed) = url::Url::parse(url.trim()) else {
        return false;
    };
    match parsed.host() {
        Some(url::Host::Domain(domain)) => host_is_loopback(domain),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => {
            ip.is_loopback() || ip.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback())
        }
        None => false,
    }
}

fn host_is_loopback(host: &str) -> bool {
    let host = host.trim_end_matches('.');
    if host.eq_ignore_ascii_case("localhost") || host.to_ascii_lowercase().ends_with(".localhost") {
        return true;
    }
    host.trim_start_matches('[')
        .trim_end_matches(']')
        .parse::<IpAddr>()
        .map(|ip| ip.is_loopback())
        .unwrap_or(false)
}

/// The proxy in use, or `None` for none.
pub fn get_current_proxy_url() -> Option<String> {
    CURRENT_PROXY_URL
        .get()
        .and_then(|lock| lock.read().ok())
        .and_then(|url| url.clone())
}

fn base_builder() -> reqwest::ClientBuilder {
    Client::builder()
        .timeout(Duration::from_secs(600))
        .connect_timeout(Duration::from_secs(30))
        .pool_max_idle_per_host(10)
        .tcp_keepalive(Duration::from_secs(60))
        // A caller's own accept-encoding header is sent as it is, and a body comes back as the server sent it
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .no_zstd()
}

/// The client for a request that carries a key in a header of its own (`x-api-key`, `x-goog-api-key`, a source's
/// own headers), chosen for `url` as [`get_for_url`] chooses. Across hosts reqwest takes off only the standard
/// auth headers, so a redirect is followed only within the site the request was made to (see [`same_site`]); a
/// redirect to another site comes back as it is, and [`redirected_off_site`] says where it pointed.
pub fn same_site_for_url(url: &str) -> Result<Client, String> {
    let builder = base_builder().redirect(reqwest::redirect::Policy::custom(|attempt| {
        let on_site = attempt
            .previous()
            .first()
            .is_some_and(|first| same_site(first, attempt.url()));
        if on_site {
            reqwest::redirect::Policy::default().redirect(attempt)
        } else {
            attempt.stop()
        }
    }));
    if is_loopback_url(url) {
        builder
            .no_proxy()
            .build()
            .map_err(|e| format!("Failed to build HTTP client: {e}"))
    } else {
        build_client_from(builder, get_current_proxy_url().as_deref())
    }
}

/// Where a response from a [`same_site_for_url`] client asked to go, when that is another site: the redirect it
/// did not follow.
pub fn redirected_off_site(response: &reqwest::Response) -> Option<url::Url> {
    if !response.status().is_redirection() {
        return None;
    }
    let location = response
        .headers()
        .get(reqwest::header::LOCATION)?
        .to_str()
        .ok()?;
    let target = response.url().join(location).ok()?;
    (!same_site(response.url(), &target)).then_some(target)
}

/// Whether two addresses are one site: the same host whatever the scheme, port or path, or two hosts under one
/// registered domain (`api.example.com` and `www.example.com`). An IP address is a site of its own.
fn same_site(a: &url::Url, b: &url::Url) -> bool {
    match (a.host(), b.host()) {
        (Some(url::Host::Domain(a)), Some(url::Host::Domain(b))) => {
            registered_domain(a).eq_ignore_ascii_case(registered_domain(b))
        }
        (Some(a), Some(b)) => a == b,
        _ => false,
    }
}

/// The second-level labels under which a country registers domains for others (`com.cn`, `net.cn`, `co.uk`).
const COUNTRY_SECOND_LEVELS: &[&str] = &[
    "ac", "co", "com", "edu", "go", "gov", "ne", "net", "or", "org",
];

/// The domain a host is registered under: its last two labels (`example.com`), or its last three below a
/// two-letter country code's own second level (`example.com.cn`, `example.co.uk`).
fn registered_domain(host: &str) -> &str {
    let host = host.trim_end_matches('.');
    let dots: Vec<usize> = host.rmatch_indices('.').map(|(at, _)| at).collect();
    let under_country_level = dots.len() >= 2
        && host.len() - dots[0] - 1 == 2
        && COUNTRY_SECOND_LEVELS.contains(&&host[dots[1] + 1..dots[0]]);
    let labels = if under_country_level { 3 } else { 2 };
    match dots.get(labels - 1) {
        Some(&dot) => &host[dot + 1..],
        None => host,
    }
}

fn build_client(proxy_url: Option<&str>) -> Result<Client, String> {
    build_client_from(base_builder(), proxy_url)
}

fn build_client_from(
    mut builder: reqwest::ClientBuilder,
    proxy_url: Option<&str>,
) -> Result<Client, String> {
    if let Some(url) = proxy_url {
        let parsed = url::Url::parse(url)
            .map_err(|e| format!("Invalid proxy URL '{}': {}", mask_url(url), e))?;

        let scheme = parsed.scheme();
        if !["http", "https", "socks5", "socks5h"].contains(&scheme) {
            return Err(format!(
                "Invalid proxy scheme '{}' in URL '{}'. Supported: http, https, socks5, socks5h",
                scheme,
                mask_url(url)
            ));
        }

        let proxy = reqwest::Proxy::all(url)
            .map_err(|e| format!("Invalid proxy URL '{}': {}", mask_url(url), e))?;
        builder = builder.proxy(proxy);
        log::debug!("[GlobalProxy] Proxy configured: {}", mask_url(url));
    } else if system_proxy_points_to_loopback() {
        // With no proxy set, reqwest finds the system's by itself; one that points at the old local router is
        // left out
        builder = builder.no_proxy();
        log::warn!("[GlobalProxy] System proxy points to localhost, bypassing to avoid recursion");
    } else {
        log::debug!("[GlobalProxy] Following system proxy (no explicit proxy configured)");
    }

    builder
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {e}"))
}

fn system_proxy_points_to_loopback() -> bool {
    const KEYS: [&str; 6] = [
        "HTTP_PROXY",
        "http_proxy",
        "HTTPS_PROXY",
        "https_proxy",
        "ALL_PROXY",
        "all_proxy",
    ];

    KEYS.iter()
        .filter_map(|key| env::var(key).ok())
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .any(|value| proxy_points_to_loopback(&value))
}

/// Only the old router's own port on this computer counts: another local proxy tool is used as it is.
fn proxy_points_to_loopback(value: &str) -> bool {
    if let Ok(parsed) = url::Url::parse(value) {
        if let Some(host) = parsed.host_str() {
            return host_is_loopback(host) && parsed.port() == Some(OLD_ROUTER_PORT);
        }
        return false;
    }

    let with_scheme = format!("http://{value}");
    if let Ok(parsed) = url::Url::parse(&with_scheme) {
        if let Some(host) = parsed.host_str() {
            return host_is_loopback(host) && parsed.port() == Some(OLD_ROUTER_PORT);
        }
    }

    false
}

/// A URL for the log: scheme, host and port, without the user name and password.
pub fn mask_url(url: &str) -> String {
    if let Ok(parsed) = url::Url::parse(url) {
        let host = parsed.host_str().unwrap_or("?");
        match parsed.port() {
            Some(port) => format!("{}://{}:{}", parsed.scheme(), host, port),
            None => format!("{}://{}", parsed.scheme(), host),
        }
    } else {
        // Not a URL: its first part, cut at a character boundary so a multi-byte character is never split
        if url.len() > 20 {
            let cut = (0..=20)
                .rev()
                .find(|&i| url.is_char_boundary(i))
                .unwrap_or(0);
            format!("{}...", &url[..cut])
        } else {
            url.to_string()
        }
    }
}

/// What testing a proxy found: whether a request went through it, and how long until the first answer.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyTestResult {
    pub success: bool,
    pub latency_ms: u64,
    pub error: Option<String>,
}

/// Whether a proxy carries requests: a few public addresses are asked through it, and the first that answers is
/// enough. The time is until that answer.
pub async fn test_proxy_url(url: &str) -> Result<ProxyTestResult, String> {
    if url.trim().is_empty() {
        return Err("Proxy URL is empty".to_string());
    }
    let start = Instant::now();
    let proxy = reqwest::Proxy::all(url).map_err(|e| format!("Invalid proxy URL: {e}"))?;
    let client = Client::builder()
        .proxy(proxy)
        .timeout(Duration::from_secs(10))
        .connect_timeout(Duration::from_secs(10))
        .build()
        .map_err(|e| format!("Failed to build client: {e}"))?;

    let mut last_error = None;
    for target in [
        "https://httpbin.org/get",
        "https://www.google.com",
        "https://api.anthropic.com",
    ] {
        match client.head(target).send().await {
            Ok(response) => {
                let latency = start.elapsed().as_millis() as u64;
                log::debug!(
                    "[GlobalProxy] Test successful: {} -> {target} via {} ({latency}ms)",
                    mask_url(url),
                    response.status()
                );
                return Ok(ProxyTestResult {
                    success: true,
                    latency_ms: latency,
                    error: None,
                });
            }
            Err(e) => {
                log::debug!("[GlobalProxy] Test to {target} failed: {e}");
                last_error = Some(e);
            }
        }
    }
    let latency = start.elapsed().as_millis() as u64;
    let error = last_error
        .map(|e| e.to_string())
        .unwrap_or_else(|| "All test targets failed".to_string());
    log::debug!(
        "[GlobalProxy] Test failed: {} -> {error} ({latency}ms)",
        mask_url(url)
    );
    Ok(ProxyTestResult {
        success: false,
        latency_ms: latency,
        error: Some(error),
    })
}

/// A proxy that runs on this computer.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedProxy {
    pub url: String,
    pub proxy_type: String,
    pub port: u16,
}

/// The ports local proxies listen on: (port, its kind, whether it takes both http and socks5). A mixed port is
/// offered both ways, for the person to choose.
const PROXY_PORTS: &[(u16, &str, bool)] = &[
    (7890, "http", true),     // Clash (mixed)
    (7891, "socks5", false),  // Clash, SOCKS only
    (1080, "socks5", false),  // SOCKS5
    (8080, "http", false),    // HTTP
    (8888, "http", false),    // Charles, Fiddler
    (3128, "http", false),    // Squid
    (10808, "socks5", false), // V2Ray SOCKS
    (10809, "http", false),   // V2Ray HTTP
];

/// The local proxies that run: each common port that takes a connection. It waits up to 100 ms a port, so the
/// caller runs it off the main thread.
pub fn scan_local_proxies() -> Vec<DetectedProxy> {
    proxies_on(PROXY_PORTS)
}

fn proxies_on(ports: &[(u16, &str, bool)]) -> Vec<DetectedProxy> {
    let mut found = Vec::new();
    for &(port, primary_type, is_mixed) in ports {
        let addr = SocketAddrV4::new(Ipv4Addr::LOCALHOST, port);
        if TcpStream::connect_timeout(&addr.into(), Duration::from_millis(100)).is_ok() {
            found.push(DetectedProxy {
                url: format!("{primary_type}://127.0.0.1:{port}"),
                proxy_type: primary_type.to_string(),
                port,
            });
            if is_mixed {
                let alt_type = if primary_type == "http" {
                    "socks5"
                } else {
                    "http"
                };
                found.push(DetectedProxy {
                    url: format!("{alt_type}://127.0.0.1:{port}"),
                    proxy_type: alt_type.to_string(),
                    port,
                });
            }
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Mutex, OnceLock};

    fn env_lock() -> &'static Mutex<()> {
        static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
        LOCK.get_or_init(|| Mutex::new(()))
    }

    #[test]
    fn test_mask_url() {
        assert_eq!(mask_url("http://127.0.0.1:7890"), "http://127.0.0.1:7890");
        assert_eq!(
            mask_url("http://user:pass@127.0.0.1:7890"),
            "http://127.0.0.1:7890"
        );
        assert_eq!(
            mask_url("socks5://admin:secret@proxy.example.com:1080"),
            "socks5://proxy.example.com:1080"
        );
        // A URL without a port shows no ":?"
        assert_eq!(
            mask_url("http://proxy.example.com"),
            "http://proxy.example.com"
        );
        assert_eq!(
            mask_url("https://user:pass@proxy.example.com"),
            "https://proxy.example.com"
        );
    }

    #[test]
    fn test_mask_url_does_not_panic_on_multibyte_boundary() {
        // A string that is not a URL and whose byte 20 falls inside a multi-byte character
        let bad = "这是一个无效的代理地址不能解析";
        assert!(bad.len() > 20 && !bad.is_char_boundary(20));
        let masked = mask_url(bad);
        assert!(masked.ends_with("..."));
    }

    #[test]
    fn test_is_loopback_url() {
        for url in [
            "http://localhost:11434",
            "http://LOCALHOST",
            "http://localhost./v1",
            "http://127.0.0.1:1234/v1",
            "http://127.1.2.3",
            "http://[::1]:8000",
            "http://[::ffff:127.0.0.1]:8000",
            "http://foo.localhost",
            "https://Api.LocalHost:8443/v1",
        ] {
            assert!(is_loopback_url(url), "{url} should be loopback");
        }
        for url in [
            "http://192.168.1.10:11434",
            "http://10.0.0.2",
            "https://example.com",
            "https://localhost.evil.com",
            "https://evillocalhost",
            "http://[::2]",
            "localhost:11434",
            "",
        ] {
            assert!(!is_loopback_url(url), "{url} should not be loopback");
        }
    }

    #[test]
    fn test_upstream_proxy_for_skips_loopback() {
        let current = Some("http://127.0.0.1:7890".to_string());
        assert_eq!(
            upstream_proxy_for("http://localhost:11434/v1/messages", current.clone()),
            None
        );
        assert_eq!(
            upstream_proxy_for("http://127.0.0.1:1234/v1/chat/completions", current.clone()),
            None
        );
        assert_eq!(
            upstream_proxy_for("https://api.example.com/v1/messages", current.clone()),
            current
        );
        assert_eq!(
            upstream_proxy_for("https://api.example.com/v1/messages", None),
            None
        );
    }

    /// A local HTTP server that answers 200 a few times; returns an address on it.
    fn spawn_ok_server() -> String {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for stream in listener.incoming().take(4) {
                let Ok(mut stream) = stream else { continue };
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                );
            }
        });
        format!("http://{addr}/v1/models")
    }

    #[tokio::test]
    async fn test_loopback_target_bypasses_unreachable_proxy() {
        let url = spawn_ok_server();
        // The proxy is a port nothing listens on: through it, even the local server cannot be reached
        let proxied = build_client(Some("http://127.0.0.1:1")).unwrap();
        assert!(proxied
            .get(&url)
            .timeout(Duration::from_secs(5))
            .send()
            .await
            .is_err());
        // The client chosen for a local address does not go through the proxy
        assert!(is_loopback_url(&url));
        let resp = direct_client()
            .get(&url)
            .timeout(Duration::from_secs(5))
            .send()
            .await
            .expect("direct client should reach the local server");
        assert_eq!(resp.status().as_u16(), 200);
    }

    #[tokio::test]
    async fn test_proxy_url_needs_a_url_and_says_a_proxy_that_carries_nothing_failed() {
        assert_eq!(
            test_proxy_url("  ").await.unwrap_err(),
            "Proxy URL is empty"
        );
        // nothing listens there: every address asked through it fails, and the last failure is said
        let tested = test_proxy_url("http://127.0.0.1:1").await.unwrap();
        assert!(!tested.success && tested.error.is_some(), "{tested:?}");
    }

    #[test]
    fn test_scan_offers_a_mixed_port_both_ways_and_skips_one_nobody_listens_on() {
        let open = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = open.local_addr().unwrap().port();
        let closed = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let found = proxies_on(&[(closed, "socks5", false), (port, "http", true)]);
        let said: Vec<_> = found
            .iter()
            .map(|p| (p.url.clone(), p.proxy_type.as_str(), p.port))
            .collect();
        assert_eq!(
            said,
            [
                (format!("http://127.0.0.1:{port}"), "http", port),
                (format!("socks5://127.0.0.1:{port}"), "socks5", port),
            ]
        );
    }

    #[test]
    fn a_redirect_stays_on_site_on_the_same_host_or_under_one_registered_domain() {
        let on_site = |from: &str, to: &str| {
            same_site(
                &url::Url::parse(from).unwrap(),
                &url::Url::parse(to).unwrap(),
            )
        };
        for (from, to) in [
            // the same host, whatever the scheme, port or path
            (
                "http://api.example.com/v1/models",
                "https://api.example.com/v1/models",
            ),
            (
                "https://api.example.com/v1/models",
                "https://api.example.com/v1/models/",
            ),
            (
                "https://api.example.com/v1/models",
                "https://api.example.com:8443/api/v1/models",
            ),
            (
                "https://API.Example.com./v1/models",
                "https://api.example.com/models",
            ),
            (
                "http://127.0.0.1:8080/v1/models",
                "http://127.0.0.1:9090/models",
            ),
            ("http://[::1]:8080/v1/models", "http://[::1]/models"),
            // hosts under one registered domain, a country's own second level included
            (
                "https://api.example.com/v1/models",
                "https://www.example.com/v1/models",
            ),
            (
                "https://example.com/v1/models",
                "https://www.example.com/v1/models",
            ),
            (
                "https://api.example.com.cn/v1/models",
                "https://example.com.cn/v1/models",
            ),
            (
                "https://a.example.net.cn/v1/models",
                "https://b.example.net.cn/v1/models",
            ),
            (
                "https://api.example.co.uk/v1/models",
                "https://www.example.co.uk/v1/models",
            ),
        ] {
            assert!(on_site(from, to), "{from} -> {to} should stay on site");
        }
        for (from, to) in [
            (
                "https://api.example.com/v1/models",
                "https://api.example.org/v1/models",
            ),
            (
                "https://api.example.com/v1/models",
                "https://api.example.com.evil.net/v1/models",
            ),
            (
                "https://api.example.com/v1/models",
                "https://example-com.net/v1/models",
            ),
            (
                "https://example.com.cn/v1/models",
                "https://other.com.cn/v1/models",
            ),
            (
                "https://example.net.cn/v1/models",
                "https://other.net.cn/v1/models",
            ),
            (
                "https://example.co.uk/v1/models",
                "https://other.co.uk/v1/models",
            ),
            (
                "http://127.0.0.1:8080/v1/models",
                "http://localhost:8080/v1/models",
            ),
            ("http://10.0.0.1/v1/models", "http://10.0.0.2/v1/models"),
        ] {
            assert!(!on_site(from, to), "{from} -> {to} should be another site");
        }
    }

    #[test]
    fn test_build_client_direct() {
        let result = build_client(None);
        assert!(result.is_ok());
    }

    #[test]
    fn test_build_client_with_http_proxy() {
        let result = build_client(Some("http://127.0.0.1:7890"));
        assert!(result.is_ok());
    }

    #[test]
    fn test_build_client_with_socks5_proxy() {
        let result = build_client(Some("socks5://127.0.0.1:1080"));
        assert!(result.is_ok());
    }

    #[test]
    fn test_build_client_invalid_url() {
        // reqwest::Proxy::all takes some invalid URLs without an error; a scheme that is plainly wrong must fail
        let result = build_client(Some("invalid-scheme://127.0.0.1:7890"));
        assert!(result.is_err(), "Should reject invalid proxy scheme");
    }

    #[test]
    #[serial_test::serial]
    fn test_proxy_points_to_loopback() {
        // Only this computer's address with the old router's port counts
        assert!(proxy_points_to_loopback("http://127.0.0.1:15821"));
        assert!(proxy_points_to_loopback("socks5://localhost:15821"));
        assert!(proxy_points_to_loopback("127.0.0.1:15821"));

        // Another local port is another proxy tool, and is used
        assert!(!proxy_points_to_loopback("http://127.0.0.1:7890"));
        assert!(!proxy_points_to_loopback("socks5://localhost:1080"));

        // An address that is not this computer's is used
        assert!(!proxy_points_to_loopback("http://192.168.1.10:7890"));
        assert!(!proxy_points_to_loopback("http://192.168.1.10:15821"));
    }

    #[test]
    #[serial_test::serial]
    fn test_system_proxy_points_to_loopback() {
        let _guard = env_lock().lock().unwrap();

        let keys = [
            "HTTP_PROXY",
            "http_proxy",
            "HTTPS_PROXY",
            "https_proxy",
            "ALL_PROXY",
            "all_proxy",
        ];
        let saved: Vec<_> = keys.iter().map(|key| std::env::var_os(key)).collect();

        for key in &keys {
            std::env::remove_var(key);
        }

        std::env::set_var("HTTP_PROXY", "http://127.0.0.1:15821");
        assert!(system_proxy_points_to_loopback());

        std::env::set_var("HTTP_PROXY", "http://127.0.0.1:7890");
        assert!(!system_proxy_points_to_loopback());

        std::env::set_var("HTTP_PROXY", "http://10.0.0.2:7890");
        assert!(!system_proxy_points_to_loopback());

        for (key, value) in keys.iter().zip(saved) {
            match value {
                Some(value) => std::env::set_var(key, value),
                None => std::env::remove_var(key),
            }
        }
    }
}
