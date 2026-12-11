//! The clients on this computer: their versions and where they are installed, installing, upgrading and removing
//! them, and how Claude Code and Codex are signed in.

use shoal_clients::harness::ClientStatus;
use shoal_clients::tools::{
    ToolInstallationReport, ToolUninstallCandidate, ToolUninstallPlan, ToolVersion,
    WslShellPreferenceInput,
};
use std::collections::HashMap;
use std::sync::Arc;
use tauri::Emitter;

/// What a library calls to tell the page something happened.
pub(crate) fn emitter<R: tauri::Runtime>(app: tauri::AppHandle<R>) -> shoal_base::Emit {
    Arc::new(move |name, payload| {
        if let Err(e) = app.emit(name, payload) {
            log::debug!("could not send {name}: {e}");
        }
    })
}

#[tauri::command]
pub async fn get_tool_versions(
    tools: Option<Vec<String>>,
    wsl_shell_by_tool: Option<HashMap<String, WslShellPreferenceInput>>,
    local_only: Option<bool>,
) -> Result<Vec<ToolVersion>, String> {
    shoal_clients::tools::get_tool_versions(tools, wsl_shell_by_tool, local_only.unwrap_or(false))
        .await
}

#[tauri::command]
pub async fn probe_tool_installations(
    tools: Vec<String>,
) -> Result<Vec<ToolInstallationReport>, String> {
    shoal_clients::tools::probe_tool_installations(tools).await
}

#[tauri::command]
pub async fn list_tool_installations(
    tools: Vec<String>,
) -> Result<Vec<ToolInstallationReport>, String> {
    shoal_clients::tools::list_tool_installations(tools).await
}

#[tauri::command]
pub async fn prepare_tool_uninstall(
    tool: String,
    wsl_shell_by_tool: Option<HashMap<String, WslShellPreferenceInput>>,
) -> Result<Vec<ToolUninstallCandidate>, String> {
    shoal_clients::tools::prepare_tool_uninstall(tool, wsl_shell_by_tool).await
}

/// Installs, upgrades or removes clients; the page hears how it goes as `tool-lifecycle-progress` events.
#[tauri::command]
pub async fn run_tool_lifecycle_action(
    app: tauri::AppHandle,
    tools: Vec<String>,
    action: String,
    wsl_shell_by_tool: Option<HashMap<String, WslShellPreferenceInput>>,
    uninstall_plan: Option<ToolUninstallPlan>,
) -> Result<(), String> {
    shoal_clients::tools::run_tool_lifecycle_action(
        emitter(app),
        tools,
        action,
        wsl_shell_by_tool,
        uninstall_plan,
    )
    .await
}

#[tauri::command]
pub async fn shoal_client_status() -> Result<Vec<ClientStatus>, String> {
    shoal_clients::harness::shoal_client_status().await
}

#[tauri::command]
pub async fn shoal_env_keys() -> Result<Vec<String>, String> {
    shoal_clients::harness::shoal_env_keys().await
}
