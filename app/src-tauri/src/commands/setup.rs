//! Nothing to install first: on a computer with no Node.js for the `shoal` command, the Connect dialog offers to
//! fetch the official one, which the person can stop while it comes down; Settings offers a newer one once
//! nodejs.org has it. Fetching is `shoal_sources::node`'s; where it goes is `shoal_link::kit`'s to say, which runs
//! the command with it from then on.

use shoal_core::say;
use shoal_link::kit;
use shoal_sources::node::{self, NodeBuild};
use tauri::AppHandle;

/// What would be fetched: the newest Node.js 22 nodejs.org has for this machine, its address, its size. Nothing
/// comes down.
#[tauri::command]
pub async fn shoal_node_offer() -> Result<NodeBuild, String> {
    node::latest(&shoal_base::http_client::get(), node::DIST).await
}

/// The newest Node.js 22 on nodejs.org, where the command here runs on an older one the app fetched: what Settings
/// offers to update to. None where it runs on the person's own Node.js or on the newest already; nodejs.org is
/// asked only where a fetched one is in use.
#[tauri::command]
pub async fn shoal_node_newer() -> Result<Option<NodeBuild>, String> {
    let home = shoal_base::config::get_home_dir();
    let Some(have) = kit::launcher_node(&home) else {
        return Ok(None);
    };
    let build = node::latest(&shoal_base::http_client::get(), node::DIST).await?;
    Ok(kit::older(&have, &build.version).then_some(build))
}

/// Fetches that build into `~/.shoal/node/<version>/` once the person agreed, checked against the sha256 nodejs.org
/// lists for it; the page hears `shoal-node-progress` as it comes down. What is fetched is asked of nodejs.org
/// again here: the page names none of it. Where the command already runs on an older one the app fetched, it is
/// set up again on this one, so that its launcher names it. Answers with the version, once the command can be run
/// with it.
#[tauri::command]
pub async fn shoal_node_fetch(app: AppHandle) -> Result<String, String> {
    let http = shoal_base::http_client::get();
    let build = node::latest(&http, node::DIST).await?;
    let home = shoal_base::config::get_home_dir();
    let emit = super::clients::emitter(app);
    node::fetch(&http, &build, &kit::node_home(&home), &emit).await?;
    if kit::fetched_node(&home).is_none() {
        return Err(say("nodeUnpack", &[("detail", &"there is no node in it")]));
    }
    tauri::async_runtime::spawn_blocking(shoal_link::commands::shoal_kit_renode)
        .await
        .map_err(|e| e.to_string())??;
    Ok(build.version)
}

/// Stops the fetch that is coming down, if one is: it ends as stopped (`nodeStopped`) and leaves nothing behind.
#[tauri::command]
pub fn shoal_node_fetch_stop() {
    node::cancel();
}
