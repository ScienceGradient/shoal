//! Acceptance runs drive the page from outside and read it back. A WKWebView takes no WebDriver, so the shell itself
//! offers a loopback door: when `SHOAL_PROBE=<port>` is set, `POST /eval` runs a piece of script in the main window and
//! answers with what it returned. The door exists only in builds with the `probe` feature, never in a release.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::routing::{get, post};
use axum::Router;
use tauri::{AppHandle, Manager};
use tokio::sync::oneshot;

type Waiting = Mutex<HashMap<u64, oneshot::Sender<Result<String, String>>>>;

static WAITING: OnceLock<Waiting> = OnceLock::new();
static MARKS: OnceLock<Mutex<Vec<(String, f64)>>> = OnceLock::new();
static BORN: OnceLock<Instant> = OnceLock::new();
static NEXT: AtomicU64 = AtomicU64::new(1);

/// Call first thing in `run`, so marks count from the start of the process.
pub fn born() {
    BORN.get_or_init(Instant::now);
    // A build made for measuring never opens a person's real data: it runs only in a throwaway home
    if cfg!(feature = "probe") && std::env::var_os("SHOAL_WORKBENCH_TEST_HOME").is_none() {
        eprintln!(
            "this build is for acceptance runs: it starts only with SHOAL_WORKBENCH_TEST_HOME set"
        );
        std::process::exit(2);
    }
}

/// A moment worth timing (`first-paint`, `ready`), in milliseconds since the process started.
pub fn mark(name: &str) {
    let ms = BORN.get_or_init(Instant::now).elapsed().as_secs_f64() * 1000.0;
    log::info!("perf:{name} {ms:.1}ms");
    MARKS
        .get_or_init(Default::default)
        .lock()
        .unwrap()
        .push((name.to_string(), ms));
}

/// The page tells the shell a moment has come.
#[tauri::command]
pub fn perf_mark(name: String) {
    mark(&name);
}

/// The page answers a script the door ran.
#[tauri::command]
pub fn probe_reply(id: u64, ok: bool, value: String) {
    if let Some(tx) = WAITING
        .get_or_init(Default::default)
        .lock()
        .unwrap()
        .remove(&id)
    {
        let _ = tx.send(if ok { Ok(value) } else { Err(value) });
    }
}

async fn eval(app: AppHandle, script: String) -> Result<String, String> {
    let window = app.get_webview_window("main").ok_or("no main window")?;
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = oneshot::channel();
    WAITING
        .get_or_init(Default::default)
        .lock()
        .unwrap()
        .insert(id, tx);
    // The script is the body of an async function; what it returns goes back as JSON
    let wrapped = format!(
        "(async()=>{{const say=(ok,value)=>window.__TAURI_INTERNALS__.invoke('probe_reply',{{id:{id},ok,value}});\
         try{{const v=await (async()=>{{{script}\n}})();say(true,JSON.stringify(v===undefined?null:v))}}\
         catch(e){{say(false,String(e&&e.stack||e))}}}})()"
    );
    window.eval(&wrapped).map_err(|e| e.to_string())?;
    match tokio::time::timeout(Duration::from_secs(30), rx).await {
        Ok(Ok(answer)) => answer,
        Ok(Err(_)) => Err("the page went away".into()),
        Err(_) => {
            WAITING
                .get_or_init(Default::default)
                .lock()
                .unwrap()
                .remove(&id);
            Err("the page did not answer in 30 s".into())
        }
    }
}

/// Open the door if this run asked for one.
pub fn serve(app: &AppHandle) {
    let Some(port) = std::env::var("SHOAL_PROBE")
        .ok()
        .and_then(|p| p.parse::<u16>().ok())
    else {
        return;
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let for_eval = app.clone();
        let router = Router::new()
            .route(
                "/eval",
                post(move |script: String| {
                    let app = for_eval.clone();
                    async move {
                        match eval(app, script).await {
                            Ok(v) => (axum::http::StatusCode::OK, v),
                            Err(e) => (axum::http::StatusCode::INTERNAL_SERVER_ERROR, e),
                        }
                    }
                }),
            )
            .route(
                "/marks",
                get(|| async {
                    let marks = MARKS.get_or_init(Default::default).lock().unwrap().clone();
                    serde_json::to_string(&marks.into_iter().collect::<HashMap<_, _>>())
                        .unwrap_or_default()
                }),
            )
            .route("/pid", get(|| async { std::process::id().to_string() }));
        match tokio::net::TcpListener::bind(("127.0.0.1", port)).await {
            Ok(listener) => {
                log::info!("probe: listening on 127.0.0.1:{port}");
                let _ = axum::serve(listener, router).await;
            }
            Err(e) => log::error!("probe: could not listen on {port}: {e}"),
        }
    });
}
