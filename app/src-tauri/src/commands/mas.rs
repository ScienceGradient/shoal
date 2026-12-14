//! Local projects as the page reaches them, and the scheduler's clock. The work is `shoal_mas`'; the app gives it
//! what only the app has: the person's environment, where each client is, whether Settings let it trust a project's
//! folders, the terminals, and the tokens a session has used.

use std::path::PathBuf;
use std::sync::Arc;

use shoal_base::database::Database;
use shoal_core::terminal::{Launch, TerminalInfo, Terminals};
use shoal_mas::local_mas::{Draft, Project, RouteNow};
use shoal_mas::schedule::Plan;
use shoal_mas::shift::{Cost, Reading, Shift};
use shoal_mas::{Doing, Starter, Usage};
use shoal_usage::usage_stats::UsageStats;
use tauri::{AppHandle, Manager};

/// The app, as a project's routes and a shift need it: it starts their sessions and keeps the terminals they run in.
pub(super) struct Shell(pub(super) AppHandle);

impl Starter for Shell {
    fn base_env(&self) -> Vec<(String, String)> {
        shoal_base::env::launch_base_env()
    }

    fn program(&self, app: &'static str) -> Option<PathBuf> {
        shoal_base::env::default_tool_program(app)
    }

    fn trust<'a>(&'a self, app: &'a str, dir: &'a str) -> Doing<'a, ()> {
        Box::pin(trust(app, dir))
    }

    fn start<'a>(&'a self, launch: Launch, size: (u16, u16)) -> Doing<'a, TerminalInfo> {
        Box::pin(super::terminals::start_in_app(&self.0, launch, size))
    }

    fn quota<'a>(&'a self, client: &'a str, fresh: bool) -> Doing<'a, Vec<Reading>> {
        Box::pin(super::shift::quota(&self.0, client, fresh))
    }

    fn spent<'a>(
        &'a self,
        app: &'a str,
        session: Option<&'a str>,
        dir: &'a std::path::Path,
    ) -> Doing<'a, Option<Cost>> {
        Box::pin(super::shift::spent(&self.0, app, session, dir))
    }

    fn typed_at(&self, terminal: &str) -> Option<i64> {
        super::shift::typed_at(terminal)
    }

    fn away_ms(&self) -> Option<u64> {
        shoal_mas::shift::run::away_ms()
    }

    fn shift_changed(&self, shift: &Shift) {
        super::shift::changed(&self.0, shift);
    }
}

impl AsRef<Terminals> for Shell {
    fn as_ref(&self) -> &Terminals {
        self.0.state::<Terminals>().inner()
    }
}

/// A route's folder is marked trusted in its client, unless Settings say the person wants to be asked.
async fn trust(app: &str, dir: &str) -> Result<(), String> {
    if !shoal_base::settings::trust_local_projects() {
        return Ok(());
    }
    super::sources::trust_workspace(app.to_string(), dir.to_string()).await
}

/// At start: where the app carries the kernel (`forge/` among its resources), and the scheduler's clock, which carries
/// out the plans the projects' people wrote whichever page is open. A session's tokens are counted from the usage the
/// app reads off the clients' own logs.
pub fn setup(app: &AppHandle) {
    if let Ok(resources) = app.path().resource_dir() {
        shoal_mas::forge::set_bundled(resources.join("forge"));
    }
    let Some(db) = app
        .try_state::<Arc<Database>>()
        .map(|db| db.inner().clone())
    else {
        log::warn!("local-mas: the scheduler has no database to count tokens in");
        return;
    };
    if app.try_state::<Terminals>().is_none() {
        log::warn!("local-mas: the scheduler has no terminals to watch");
        return;
    }
    let usage: Usage = Arc::new(move |app, session| {
        let used = db.get_session_usage_summary(app, session).ok()?;
        Some(used.total_input_tokens + used.total_output_tokens)
    });
    tauri::async_runtime::spawn(shoal_mas::start_ticker(
        Arc::new(Shell(app.clone())),
        Shell(app.clone()),
        usage,
    ));
}

#[tauri::command]
pub async fn local_mas_projects() -> Result<Vec<Project>, String> {
    shoal_mas::local_mas_projects().await
}

#[tauri::command]
pub async fn local_mas_create(draft: Draft) -> Result<Project, String> {
    shoal_mas::local_mas_create(draft).await
}

/// Why the local forge cannot start here, or nothing when it can; nothing is started.
#[tauri::command]
pub async fn local_mas_forge() -> Option<String> {
    shoal_mas::local_mas_forge().await
}

#[tauri::command]
pub async fn local_mas_add_route(
    id: String,
    name: String,
    role: String,
    from: Option<String>,
) -> Result<Project, String> {
    shoal_mas::local_mas_add_route(id, name, role, from).await
}

#[tauri::command]
pub async fn local_mas_judge(id: String, name: String) -> Result<Project, String> {
    shoal_mas::local_mas_judge(id, name).await
}

#[tauri::command]
pub async fn local_mas_confirm_check(
    id: String,
    name: String,
    sha256: String,
) -> Result<Project, String> {
    shoal_mas::local_mas_confirm_check(id, name, sha256).await
}

#[tauri::command]
pub async fn local_mas_routes(id: String) -> Result<Vec<RouteNow>, String> {
    shoal_mas::local_mas_routes(id).await
}

#[tauri::command]
pub async fn local_mas_plan(id: String, plan: Option<Plan>) -> Result<Project, String> {
    shoal_mas::local_mas_plan(id, plan).await
}

#[tauri::command]
pub async fn local_mas_switch(id: String, plan: Plan) -> Result<Project, String> {
    shoal_mas::local_mas_switch(id, plan).await
}

#[tauri::command]
pub async fn local_mas_run(id: String) -> Result<Project, String> {
    shoal_mas::local_mas_run(id).await
}

/// Starts a client in a route's worktree; given the session there (`resume`), goes on with it.
#[tauri::command]
pub async fn local_mas_start(
    handle: AppHandle,
    id: String,
    name: String,
    app: String,
    resume: Option<String>,
    cols: u16,
    rows: u16,
) -> Result<TerminalInfo, String> {
    let shell = Shell(handle);
    shoal_mas::local_mas_start(&shell, id, name, app, resume, cols, rows).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use shoal_base::settings::{get_settings, reload_settings, update_settings};

    #[test]
    #[serial_test::serial]
    fn a_route_s_folder_is_trusted_only_while_settings_say_so() {
        let home = tempfile::tempdir().unwrap();
        let saved = std::env::var_os("SHOAL_WORKBENCH_TEST_HOME");
        std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", home.path());
        reload_settings().unwrap();
        let set = |on: bool| {
            let mut settings = get_settings();
            settings.trust_local_projects = on;
            update_settings(settings).unwrap();
        };
        let route = home
            .path()
            .join("Shoal/projects/p/.worktrees/r1")
            .to_string_lossy()
            .into_owned();
        let claude = home.path().join(".claude.json");

        // the person wants to be asked: nothing is written, and the session still starts
        set(false);
        tauri::async_runtime::block_on(trust("claude", &route)).unwrap();
        assert!(!claude.exists());

        set(true);
        tauri::async_runtime::block_on(trust("claude", &route)).unwrap();
        let written: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&claude).unwrap()).unwrap();
        // under the name Claude Code gives the folder: on Windows with `/` between its parts
        let key = if cfg!(windows) {
            route.replace('\\', "/")
        } else {
            route.clone()
        };
        assert_eq!(written["projects"][&key]["hasTrustDialogAccepted"], true);

        match saved {
            Some(value) => std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", value),
            None => std::env::remove_var("SHOAL_WORKBENCH_TEST_HOME"),
        }
    }
}
