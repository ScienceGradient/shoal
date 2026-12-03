//! Node.js for the `shoal` command on a computer that has none: the official build for this machine from
//! nodejs.org, fetched into a folder the caller names once its person agreed. What comes down is checked against the
//! sha256 nodejs.org lists for it before anything of it is unpacked, and it goes nowhere else: nothing on the PATH,
//! no administrator's password.

use serde::Serialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use shoal_base::Emit;
use shoal_core::say;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;

/// Where nodejs.org keeps its builds.
pub const DIST: &str = "https://nodejs.org/dist";
/// The line of Node.js fetched: the newest 22.
const LINE: &str = "22";
/// Sent while a build comes down: `{"received": <bytes>, "total": <bytes or null>}`.
pub const PROGRESS: &str = "shoal-node-progress";
/// How often the page is told how far the download is.
const TELL: Duration = Duration::from_millis(200);
/// How long a list or a size may take, and the build itself (50 MB on a slow line).
const SHORT: Duration = Duration::from_secs(30);
const LONG: Duration = Duration::from_secs(30 * 60);
/// The most a list of checksums may be (nodejs.org's is 4 KB), and a build nodejs.org gave no size for.
const SUMS_MAX: usize = 64 * 1024;
const BUILD_MAX: u64 = 300 * 1024 * 1024;
/// Rung when the person stops the fetch that is coming down.
static STOP: tokio::sync::Notify = tokio::sync::Notify::const_new();

/// Stops the fetch that runs now, wherever it is (a slow line may take half an hour): it ends at once as stopped
/// and leaves nothing behind. With no fetch running, nothing is stopped, and the next one runs.
pub fn cancel() {
    STOP.notify_waiters();
}

/// One build of Node.js on nodejs.org: what the person is asked about before it is fetched.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeBuild {
    /// `22.23.5`
    pub version: String,
    /// `node-v22.23.5-darwin-arm64.tar.gz`
    pub file: String,
    /// where it comes from
    pub url: String,
    /// as nodejs.org's `SHASUMS256.txt` lists it
    pub sha256: String,
    /// its size in bytes, when nodejs.org says
    pub size: Option<u64>,
}

/// How the file of nodejs.org's build for a machine ends (`std::env::consts::OS` and `ARCH`); none for a machine
/// with no build here.
fn build_for(os: &str, arch: &str) -> Option<&'static str> {
    // ponytail: a Linux on musl (Alpine) is offered the glibc build, which does not start there; nodejs.org lists
    // `linux-x64-musl` for it, to pick once such a desktop asks
    Some(match (os, arch) {
        ("macos", "aarch64") => "darwin-arm64.tar.gz",
        ("macos", "x86_64") => "darwin-x64.tar.gz",
        ("linux", "x86_64") => "linux-x64.tar.gz",
        ("linux", "aarch64") => "linux-arm64.tar.gz",
        ("windows", "x86_64") => "win-x64.zip",
        ("windows", "aarch64") => "win-arm64.zip",
        _ => return None,
    })
}

/// The version and the sha256 of the build whose file ends in `suffix`, among the lines of nodejs.org's
/// `SHASUMS256.txt` (`<sha256>  node-v<version>-<suffix>`). The version becomes a folder's name and part of an
/// address, so only digits and dots pass.
fn listed(sums: &str, suffix: &str) -> Option<(String, String)> {
    sums.lines().find_map(|line| {
        let (sum, file) = line.split_once("  ")?;
        let version = file
            .strip_prefix("node-v")?
            .strip_suffix(suffix)?
            .strip_suffix('-')?;
        let numbers: Vec<&str> = version.split('.').collect();
        let ok = sum.len() == 64
            && sum.bytes().all(|b| b.is_ascii_hexdigit())
            && numbers.len() == 3
            && numbers[0] == LINE
            && numbers.iter().all(|n| n.parse::<u32>().is_ok());
        ok.then(|| (version.to_string(), sum.to_ascii_lowercase()))
    })
}

fn host(address: &str) -> String {
    url::Url::parse(address)
        .ok()
        .and_then(|at| {
            let host = at.host_str()?.to_string();
            Some(at.port().map_or(host.clone(), |p| format!("{host}:{p}")))
        })
        .unwrap_or_else(|| address.to_string())
}

fn unreachable(address: &str, error: &dyn std::fmt::Display) -> String {
    say("unreachable", &[("site", &host(address)), ("error", error)])
}

fn unpack_failed(detail: &dyn std::fmt::Display) -> String {
    say("nodeUnpack", &[("detail", detail)])
}

/// Asks for `address` and answers only with what came from where it was asked: a redirect to another host is not
/// nodejs.org's word.
async fn ask(
    request: reqwest::RequestBuilder,
    address: &str,
    timeout: Duration,
) -> Result<reqwest::Response, String> {
    let res = request
        .timeout(timeout)
        .send()
        .await
        .map_err(|e| unreachable(address, &e))?;
    if url::Url::parse(address).ok().map(|at| at.origin()) != Some(res.url().origin()) {
        return Err(unreachable(address, &"it answered from another address"));
    }
    if !res.status().is_success() {
        return Err(say("siteStatus", &[("status", &res.status())]));
    }
    Ok(res)
}

/// The newest Node.js 22 nodejs.org has for this machine: read from its list of checksums (`dist` is [`DIST`]), and
/// its size asked for. Nothing is fetched.
pub async fn latest(http: &reqwest::Client, dist: &str) -> Result<NodeBuild, String> {
    let suffix = build_for(std::env::consts::OS, std::env::consts::ARCH)
        .ok_or_else(|| say("nodeNoBuild", &[]))?;
    let list = format!("{dist}/latest-v{LINE}.x/SHASUMS256.txt");
    let mut res = ask(http.get(&list), &list, SHORT).await?;
    let mut sums = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|e| unreachable(&list, &e))? {
        sums.extend_from_slice(&chunk);
        if sums.len() > SUMS_MAX {
            return Err(say("nodeNoBuild", &[]));
        }
    }
    let (version, sha256) =
        listed(&String::from_utf8_lossy(&sums), suffix).ok_or_else(|| say("nodeNoBuild", &[]))?;
    let file = format!("node-v{version}-{suffix}");
    let url = format!("{dist}/v{version}/{file}");
    let head = ask(http.head(&url), &url, SHORT).await?;
    // read from the header: a HEAD's answer has no body to measure
    let size = head
        .headers()
        .get(reqwest::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok()?.parse::<u64>().ok())
        .filter(|size| *size > 0);
    Ok(NodeBuild {
        version,
        file,
        url,
        sha256,
        size,
    })
}

/// Fetches a build into `into/<version>/` and answers with that folder: the file comes down beside it, its sha256
/// is checked against the build's, and only then is it unpacked (with the system's `tar`), in a folder of its own
/// that takes its place whole. `emit` hears [`PROGRESS`] as it comes down. One at a time: a second call waits for
/// the first and finds its folder. A build that is there already is not fetched again. Whatever fails, and a
/// fetch the person stopped ([`cancel`]), leaves nothing behind, and what an app that died mid-way left is cleared
/// at the next fetch.
pub async fn fetch(
    http: &reqwest::Client,
    build: &NodeBuild,
    into: &Path,
    emit: &Emit,
) -> Result<PathBuf, String> {
    static ONE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _one = ONE.lock().await;
    let home = into.join(&build.version);
    if home.is_dir() {
        return Ok(home);
    }
    std::fs::create_dir_all(into).map_err(|e| unpack_failed(&e))?;
    // what a fetch that was cut short left here: one runs at a time, so none of it is in use
    for left in std::fs::read_dir(into).into_iter().flatten().flatten() {
        if left.file_name().to_string_lossy().starts_with('.') {
            let path = left.path();
            let _ = std::fs::remove_dir_all(&path).or_else(|_| std::fs::remove_file(&path));
        }
    }
    let part = into.join(format!(".{}.part", build.file));
    let fresh = into.join(format!(".{}.{}.new", build.version, std::process::id()));
    let work = async {
        download(http, build, &part, emit).await?;
        unpack(&part, &fresh).await?;
        std::fs::rename(&fresh, &home).map_err(|e| unpack_failed(&e))
    };
    let done = tokio::select! {
        done = work => done,
        () = STOP.notified() => Err(say("nodeStopped", &[])),
    };
    let _ = std::fs::remove_file(&part);
    if done.is_err() {
        let _ = std::fs::remove_dir_all(&fresh);
    }
    done.map(|()| home)
}

/// The build's file, written to `part` as it comes, and refused unless its sha256 is the one listed.
async fn download(
    http: &reqwest::Client,
    build: &NodeBuild,
    part: &Path,
    emit: &Emit,
) -> Result<(), String> {
    let mut res = ask(http.get(&build.url), &build.url, LONG).await?;
    let mut file = tokio::fs::File::create(part)
        .await
        .map_err(|e| unpack_failed(&e))?;
    let tell = |received: u64| emit(PROGRESS, json!({"received": received, "total": build.size}));
    let mut sum = Sha256::new();
    let mut received = 0u64;
    let mut told = Instant::now();
    tell(0);
    while let Some(chunk) = res.chunk().await.map_err(|e| unreachable(&build.url, &e))? {
        received += chunk.len() as u64;
        // more than nodejs.org said it is: not the file that was listed
        if received > build.size.unwrap_or(BUILD_MAX) {
            return Err(say("nodeSum", &[]));
        }
        sum.update(&chunk);
        file.write_all(&chunk)
            .await
            .map_err(|e| unpack_failed(&e))?;
        if told.elapsed() >= TELL {
            told = Instant::now();
            tell(received);
        }
    }
    file.flush().await.map_err(|e| unpack_failed(&e))?;
    tell(received);
    let sum: String = sum.finalize().iter().map(|b| format!("{b:02x}")).collect();
    if sum != build.sha256 {
        return Err(say("nodeSum", &[]));
    }
    Ok(())
}

/// Unpacks a build into `fresh` without the one folder everything in it is under, so that `fresh/bin/node` is the
/// program (`fresh/node.exe` on Windows).
async fn unpack(archive: &Path, fresh: &Path) -> Result<(), String> {
    let _ = std::fs::remove_dir_all(fresh);
    std::fs::create_dir_all(fresh).map_err(|e| unpack_failed(&e))?;
    // the system's own: bsdtar on macOS and Windows, which also reads a zip, GNU tar on Linux
    let mut tar = Command::new("tar");
    tar.arg("-xf")
        .arg(archive)
        .arg("-C")
        .arg(fresh)
        .args(["--strip-components", "1"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // no console window flashes up
        tar.creation_flags(0x0800_0000);
    }
    let ran = tokio::task::spawn_blocking(move || tar.output())
        .await
        .map_err(|e| unpack_failed(&e))?
        .map_err(|e| unpack_failed(&format_args!("tar: {e}")))?;
    if !ran.status.success() {
        let said = String::from_utf8_lossy(&ran.stderr);
        let last = said.lines().rev().map(str::trim).find(|l| !l.is_empty());
        return Err(unpack_failed(&last.unwrap_or("tar failed")));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    // the fetch tests serve nodejs.org's files on this computer and unpack them as macOS and Linux do
    #[cfg(unix)]
    use std::sync::atomic::{AtomicUsize, Ordering};
    #[cfg(unix)]
    use std::sync::{Arc, Mutex};

    /// Lines of nodejs.org's own list for 22.23.5, as it answered on 2026-11-30.
    const SUMS: &str = "\
e01778455a929fa3b88ba102cca9527a9b39ca1c9fad1426c216e5e6d81b1a5a  node-v22.23.5-arm64.msi
e7131995759b61a0170b646010d2ad35a5d37b4cb0d471f3e8317eac6f742f3d  node-v22.23.5-darwin-arm64.tar.gz
d0c68c321161bb2c6483efea9a343010dea8e5e7f60d73c6a7eba140016d662f  node-v22.23.5-darwin-arm64.tar.xz
c53383238206b9ae4db23c5d8a63645e2e753bec8ab51a49cc81939aa64e9422  node-v22.23.5-darwin-x64.tar.gz
8bd3dc69eee8f3f226315a80d7d1d4faccf217a4c8fae500168ac2e38f3bdba3  node-v22.23.5-linux-arm64.tar.gz
83b8ba916eb22e89ba8274426a40f7aa0011c6e4c5ff77a5b03793f781a90786  node-v22.23.5-linux-x64-musl.tar.gz
c54118104acc524633b5abe106bbf44a53126ec8b4e5fa105cb92b5d7de8a1a1  node-v22.23.5-linux-x64.tar.gz
5ae198a2ec0513ea8b7ef28f71094c9a7931a44e4db17b1734d76fe958e0ff36  node-v22.23.5.tar.gz
c1856817f611738c77534efbff8a5a17990593eab24046bc8d2c23a77a160d13  node-v22.23.5-win-arm64.zip
4a191082e9706866830379d577d2cc8a50c776fcd9436a8d061b063ed0d9a0e3  node-v22.23.5-win-x64.zip
247e9693d316da9857e44990e5e11709f596f18112251b8026ec6eed80bdf38a  win-x64/node.exe
";

    #[test]
    fn the_build_for_a_machine_is_picked_from_nodejs_org_s_list() {
        let pick = |os, arch| listed(SUMS, build_for(os, arch)?);
        let build = |sum: &str| Some(("22.23.5".to_string(), sum.to_string()));
        assert_eq!(
            pick("macos", "aarch64"),
            build("e7131995759b61a0170b646010d2ad35a5d37b4cb0d471f3e8317eac6f742f3d")
        );
        assert_eq!(
            pick("macos", "x86_64"),
            build("c53383238206b9ae4db23c5d8a63645e2e753bec8ab51a49cc81939aa64e9422")
        );
        // the glibc build, not the musl one beside it
        assert_eq!(
            pick("linux", "x86_64"),
            build("c54118104acc524633b5abe106bbf44a53126ec8b4e5fa105cb92b5d7de8a1a1")
        );
        assert_eq!(
            pick("linux", "aarch64"),
            build("8bd3dc69eee8f3f226315a80d7d1d4faccf217a4c8fae500168ac2e38f3bdba3")
        );
        assert_eq!(
            pick("windows", "x86_64"),
            build("4a191082e9706866830379d577d2cc8a50c776fcd9436a8d061b063ed0d9a0e3")
        );
        assert_eq!(
            pick("windows", "aarch64"),
            build("c1856817f611738c77534efbff8a5a17990593eab24046bc8d2c23a77a160d13")
        );
        for (os, arch) in [("freebsd", "x86_64"), ("linux", "riscv64"), ("macos", "")] {
            assert_eq!(pick(os, arch), None, "{os} {arch}");
        }

        // a version is digits and dots of the 22 line, a checksum 64 hex digits: nothing else names a folder
        let sum = "a".repeat(64);
        for line in [
            format!("{sum}  node-v22.1.0/../../x-darwin-arm64.tar.gz"),
            format!("{sum}  node-v24.0.0-darwin-arm64.tar.gz"),
            format!("{sum}  node-v22.1-darwin-arm64.tar.gz"),
            format!("{sum}  node-v22.1.0-rc.1-darwin-arm64.tar.gz"),
            format!("{}  node-v22.1.0-darwin-arm64.tar.gz", &sum[1..]),
            format!(
                "{}  node-v22.1.0-darwin-arm64.tar.gz",
                sum.replace('a', "z")
            ),
            format!("{sum} node-v22.1.0-darwin-arm64.tar.gz"),
            "<!doctype html><title>nodejs.org</title>".to_string(),
        ] {
            assert_eq!(listed(&line, "darwin-arm64.tar.gz"), None, "{line}");
        }
        let upper = format!("{}  node-v22.1.0-darwin-arm64.tar.gz", "AB".repeat(32));
        assert_eq!(
            listed(&upper, "darwin-arm64.tar.gz"),
            Some(("22.1.0".into(), "ab".repeat(32)))
        );
    }

    /// A stand-in for nodejs.org on this computer: `sums` is its list, `build` the file every build's address
    /// answers with; `asked` counts the builds that were sent.
    #[cfg(unix)]
    struct Dist {
        at: String,
        sums: Arc<Mutex<String>>,
        asked: Arc<AtomicUsize>,
    }

    #[cfg(unix)]
    impl Dist {
        async fn start(build: Vec<u8>) -> Self {
            use axum::extract::{Path as Named, State};
            use axum::http::{Method, StatusCode};
            use axum::routing::get;
            type Shared = (Arc<Mutex<String>>, Arc<AtomicUsize>, Arc<Vec<u8>>);
            let sums = Arc::new(Mutex::new(String::new()));
            let asked = Arc::new(AtomicUsize::new(0));
            let state: Shared = (sums.clone(), asked.clone(), Arc::new(build));
            let app = axum::Router::new()
                .route(
                    "/dist/latest-v22.x/SHASUMS256.txt",
                    get(|State(state): State<Shared>| async move { state.0.lock().unwrap().clone() }),
                )
                .route(
                    "/dist/:version/:file",
                    get(
                        |State(state): State<Shared>,
                         method: Method,
                         Named((version, _file)): Named<(String, String)>| async move {
                            if version == "v22.0.404" {
                                return Err(StatusCode::NOT_FOUND);
                            }
                            if method == Method::GET {
                                state.1.fetch_add(1, Ordering::SeqCst);
                            }
                            Ok(state.2.to_vec())
                        },
                    ),
                )
                .with_state(state);
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let at = format!("http://{}/dist", listener.local_addr().unwrap());
            tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            Self { at, sums, asked }
        }

        fn lists(&self, version: &str, sha256: &str) {
            let suffix = build_for(std::env::consts::OS, std::env::consts::ARCH).unwrap();
            *self.sums.lock().unwrap() = format!(
                "{}  node-v{version}-headers.tar.gz\n{sha256}  node-v{version}-{suffix}\n",
                "0".repeat(64)
            );
        }
    }

    /// A build as nodejs.org packs one: everything under one folder, the program in its `bin`.
    #[cfg(unix)]
    fn packed(dir: &Path, version: &str) -> (Vec<u8>, String) {
        use std::os::unix::fs::PermissionsExt;
        let top = format!("node-v{version}-test");
        let bin = dir.join(&top).join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join("node"), format!("#!/bin/sh\necho v{version}\n")).unwrap();
        std::fs::set_permissions(bin.join("node"), std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(dir.join(&top).join("LICENSE"), "MIT\n").unwrap();
        let archive = dir.join("build.tar.gz");
        let made = Command::new("tar")
            .arg("-czf")
            .arg(&archive)
            .arg("-C")
            .arg(dir)
            .arg(&top)
            .status()
            .unwrap();
        assert!(made.success());
        let bytes = std::fs::read(archive).unwrap();
        let sum = Sha256::digest(&bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        (bytes, sum)
    }

    #[cfg(unix)]
    fn http() -> reqwest::Client {
        reqwest::Client::builder().no_proxy().build().unwrap()
    }

    #[cfg(unix)]
    #[tokio::test]
    #[serial_test::serial(node_fetch)]
    async fn a_fetch_the_person_stops_ends_at_once_and_leaves_nothing() {
        let dir = tempfile::tempdir().unwrap();
        // a nodejs.org that does not get round to sending the build
        let slow = axum::Router::new().fallback(axum::routing::get(|| async {
            tokio::time::sleep(Duration::from_secs(60)).await;
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let at = format!("http://{}/dist", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, slow).await.unwrap() });
        let build = NodeBuild {
            version: "22.99.0".into(),
            file: "node-v22.99.0-test.tar.gz".into(),
            url: format!("{at}/v22.99.0/node-v22.99.0-test.tar.gz"),
            sha256: "0".repeat(64),
            size: None,
        };
        let into = dir.path().join("node");
        let fetching = || {
            let (http, build, into) = (http(), build.clone(), into.clone());
            let emit: Emit = Arc::new(|_, _| {});
            tokio::spawn(async move { fetch(&http, &build, &into, &emit).await })
        };
        // stopping with nothing coming down stops nothing: the fetch started after it runs
        cancel();
        let waits = fetching();
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(!waits.is_finished());
        let began = Instant::now();
        cancel();
        assert_eq!(
            waits.await.unwrap(),
            Err("shoal.errors.nodeStopped".to_string())
        );
        assert!(began.elapsed() < Duration::from_secs(5));
        assert_eq!(std::fs::read_dir(&into).unwrap().count(), 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    #[serial_test::serial(node_fetch)]
    async fn a_build_is_offered_fetched_checked_and_unpacked_and_a_wrong_one_leaves_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let (bytes, sum) = packed(dir.path(), "22.99.0");
        let size = bytes.len() as u64;
        let dist = Dist::start(bytes).await;
        let http = http();
        let heard = Arc::new(Mutex::new(Vec::<serde_json::Value>::new()));
        let hears = heard.clone();
        let emit: Emit = Arc::new(move |name, payload| {
            assert_eq!(name, PROGRESS);
            hears.lock().unwrap().push(payload);
        });
        let into = dir.path().join("home/.shoal/node");
        let left = || -> Vec<String> {
            let found = std::fs::read_dir(&into).into_iter().flatten().flatten();
            found
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .collect()
        };

        // what the person is asked about: the version, where from and how big, and nothing has come down
        dist.lists("22.99.0", &sum);
        let build = latest(&http, &dist.at).await.unwrap();
        assert_eq!(build.version, "22.99.0");
        assert_eq!(build.url, format!("{}/v22.99.0/{}", dist.at, build.file));
        assert_eq!(
            (build.sha256.as_str(), build.size),
            (sum.as_str(), Some(size))
        );
        assert!(build.file.starts_with("node-v22.99.0-"));
        assert_eq!(dist.asked.load(Ordering::SeqCst), 0);
        assert!(!into.exists());

        // a file that is not the one listed is refused before anything of it is unpacked, and nothing stays
        let wrong = NodeBuild {
            sha256: "0".repeat(64),
            ..build.clone()
        };
        assert_eq!(
            fetch(&http, &wrong, &into, &emit).await,
            Err("shoal.errors.nodeSum".to_string())
        );
        assert_eq!(left(), Vec::<String>::new());
        let short = NodeBuild {
            size: Some(size - 1),
            ..build.clone()
        };
        assert_eq!(
            fetch(&http, &short, &into, &emit).await,
            Err("shoal.errors.nodeSum".to_string())
        );
        assert_eq!(left(), Vec::<String>::new());

        // the listed one comes down once, is unpacked without its top folder, and the page heard it to the end;
        // what an earlier fetch that was cut short left beside it goes
        std::fs::create_dir_all(into.join(".22.98.0.1.new/bin")).unwrap();
        std::fs::write(into.join(".node-v22.98.0.tar.gz.part"), "half").unwrap();
        heard.lock().unwrap().clear();
        let home = fetch(&http, &build, &into, &emit).await.unwrap();
        assert_eq!(home, into.join("22.99.0"));
        let ran = Command::new(home.join("bin/node")).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&ran.stdout), "v22.99.0\n");
        assert!(home.join("LICENSE").is_file());
        assert_eq!(left(), ["22.99.0"]);
        let heard = heard.lock().unwrap().clone();
        assert_eq!(heard.first(), Some(&json!({"received": 0, "total": size})));
        assert_eq!(
            heard.last(),
            Some(&json!({"received": size, "total": size}))
        );
        // ...and is not fetched again
        let asked = dist.asked.load(Ordering::SeqCst);
        assert_eq!(fetch(&http, &build, &into, &emit).await, Ok(home));
        assert_eq!(dist.asked.load(Ordering::SeqCst), asked);

        // what is no archive says so in tar's own last line
        let junk = Dist::start(b"not an archive".to_vec()).await;
        let junk_sum: String = Sha256::digest(b"not an archive")
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        junk.lists("22.98.0", &junk_sum);
        let build = latest(&http, &junk.at).await.unwrap();
        let why = fetch(&http, &build, &into, &emit).await.unwrap_err();
        assert!(why.starts_with("shoal.errors.nodeUnpack"), "{why}");
        assert_eq!(left(), ["22.99.0"]);
    }

    /// The real thing, once: nodejs.org's build for this machine comes down (about 50 MB) into a home of the test's
    /// own, and the `shoal` command of this checkout runs on it there with no other Node.js on its PATH. Run with
    /// `cargo test -p shoal-sources -- --ignored the_real_build`.
    #[cfg(unix)]
    #[tokio::test]
    #[ignore = "downloads Node.js from nodejs.org"]
    async fn the_real_build_from_nodejs_org_runs_the_command() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let http = reqwest::Client::new();
        let build = latest(&http, DIST).await.unwrap();
        println!(
            "{} from {} ({} bytes, sha256 {})",
            build.file,
            build.url,
            build.size.unwrap_or_default(),
            build.sha256
        );
        assert!(build.url.starts_with("https://nodejs.org/dist/v22."));
        let last = Arc::new(Mutex::new(json!(null)));
        let hears = last.clone();
        let emit: Emit = Arc::new(move |_, payload| *hears.lock().unwrap() = payload);
        let began = Instant::now();
        let node = fetch(&http, &build, &home.join(".shoal/node"), &emit)
            .await
            .unwrap()
            .join("bin/node");
        println!(
            "fetched and unpacked in {:?}; last heard {}",
            began.elapsed(),
            last.lock().unwrap()
        );
        assert_eq!(last.lock().unwrap()["received"], json!(build.size.unwrap()));

        let run = |words: &[&str]| {
            let ran = Command::new(&node)
                .args(words)
                .env_clear()
                .env("HOME", home)
                .env("PATH", "/usr/bin:/bin")
                .output()
                .unwrap();
            assert!(
                ran.status.success(),
                "{}",
                String::from_utf8_lossy(&ran.stderr)
            );
            String::from_utf8_lossy(&ran.stdout).trim().to_string()
        };
        assert_eq!(run(&["--version"]), format!("v{}", build.version));
        let cli = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../cli/bin/shoal.js");
        let status = run(&[&cli.to_string_lossy(), "status", "--json", "--local"]);
        println!("shoal status --json --local on it: {status}");
        let status: serde_json::Value = serde_json::from_str(&status).unwrap();
        assert_eq!(status["signed_in"], false);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn what_nodejs_org_does_not_have_or_does_not_answer_is_said() {
        let dist = Dist::start(Vec::new()).await;
        let http = http();
        // no build for this machine in the list, or no list
        *dist.sums.lock().unwrap() = format!("{}  node-v22.1.0-aix-ppc64.tar.gz\n", "0".repeat(64));
        assert_eq!(
            latest(&http, &dist.at).await,
            Err("shoal.errors.nodeNoBuild".to_string())
        );
        // a build that is listed and not there
        dist.lists("22.0.404", &"0".repeat(64));
        assert_eq!(
            latest(&http, &dist.at).await,
            Err(r#"shoal.errors.siteStatus {"status":"404 Not Found"}"#.to_string())
        );
        // nobody answers
        let why = latest(&http, "http://127.0.0.1:1/dist").await.unwrap_err();
        assert!(
            why.starts_with(r#"shoal.errors.unreachable {"site":"127.0.0.1:1""#),
            "{why}"
        );
        // an answer from another address is not nodejs.org's
        let other = axum::Router::new().fallback(axum::routing::get({
            let to = format!("{}/latest-v22.x/SHASUMS256.txt", dist.at);
            move || async move { axum::response::Redirect::temporary(&to) }
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let moved = format!("http://{}/dist", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, other).await.unwrap() });
        let why = latest(&http, &moved).await.unwrap_err();
        assert!(why.contains("it answered from another address"), "{why}");
    }
}
