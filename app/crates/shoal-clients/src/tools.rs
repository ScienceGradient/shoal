//! The coding tools on this computer: which are installed, where and in what version, what their latest version
//! is, and installing, upgrading and removing them.

use once_cell::sync::Lazy;
use regex::Regex;
use shoal_base::app_config::{tool_display_name, VALID_TOOLS};
use shoal_base::env::{
    build_tool_search_paths, decode_command_output, default_flag_for_shell, is_valid_shell,
    locate_default_tool, resolve_path_default, tool_executable_candidates, wait_child_output,
    CommandDeadline, INSTALL_PROBE_TIMEOUT,
};
#[cfg(not(target_os = "windows"))]
use shoal_base::env::{effective_path_os, isolate_child_process_group, login_shell_path};
#[cfg(target_os = "windows")]
use shoal_base::env::{effective_path_string, wsl_distro_for_tool};
use shoal_base::Emit;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::Arc;
use tool_lifecycle_progress::ToolLifecycleProgress;

#[cfg(windows)]
mod claude_desktop;
#[cfg(windows)]
mod google_desktop;
mod tool_lifecycle_progress;
mod tool_node_requirement;
mod tool_uninstall;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[derive(serde::Serialize)]
pub struct ToolVersion {
    name: String,
    version: Option<String>,
    latest_version: Option<String>, // Latest version available.
    /// The owner of a bundled install, when Workbench cannot maintain it independently.
    #[serde(skip_serializing_if = "Option::is_none")]
    managed_by: Option<&'static str>,
    desktop_app_detected: bool,
    error: Option<String>,
    /// True when the executable was located but `--version` exited with an error: the tool is installed but
    /// cannot run, for example because the Node version is too old. It lets the front end tell "not
    /// installed" from "installed, cannot run" without inferring the meaning from the error text.
    installed_but_broken: bool,
    /// The environment the tool runs in: "windows", "wsl", "macos", "linux", "unknown".
    env_type: String,
    /// The WSL distro the tool is bound to, returned when env_type is "wsl"; used to probe shells per distro.
    wsl_distro: Option<String>,
    /// Set when a newer version exists but requires a newer Node than this installation uses: the front end
    /// then offers no upgrade button and asks the user to upgrade Node first.
    update_blocked_by_node: Option<tool_node_requirement::NodeRequirementGap>,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WslShellPreferenceInput {
    #[serde(default)]
    pub wsl_shell: Option<String>,
    #[serde(default)]
    pub wsl_shell_flag: Option<String>,
}

// Keep platform-specific env detection in one place to avoid repeating cfg blocks.
#[cfg(target_os = "windows")]
fn tool_env_type_and_wsl_distro(tool: &str) -> (String, Option<String>) {
    if let Some(distro) = wsl_distro_for_tool(tool) {
        ("wsl".to_string(), Some(distro))
    } else {
        ("windows".to_string(), None)
    }
}

#[cfg(target_os = "macos")]
fn tool_env_type_and_wsl_distro(_tool: &str) -> (String, Option<String>) {
    ("macos".to_string(), None)
}

#[cfg(target_os = "linux")]
fn tool_env_type_and_wsl_distro(_tool: &str) -> (String, Option<String>) {
    ("linux".to_string(), None)
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
fn tool_env_type_and_wsl_distro(_tool: &str) -> (String, Option<String>) {
    ("unknown".to_string(), None)
}

pub async fn get_tool_versions(
    tools: Option<Vec<String>>,
    wsl_shell_by_tool: Option<HashMap<String, WslShellPreferenceInput>>,
    local_only: bool,
) -> Result<Vec<ToolVersion>, String> {
    let requested: Vec<&str> = if let Some(tools) = tools.as_ref() {
        let set: std::collections::HashSet<&str> = tools.iter().map(|s| s.as_str()).collect();
        VALID_TOOLS
            .iter()
            .copied()
            .filter(|t| set.contains(t))
            .collect()
    } else {
        VALID_TOOLS.to_vec()
    };
    let mut results = Vec::new();

    for tool in requested {
        let pref = wsl_shell_by_tool.as_ref().and_then(|m| m.get(tool));
        let tool_wsl_shell = pref.and_then(|p| p.wsl_shell.as_deref());
        let tool_wsl_shell_flag = pref.and_then(|p| p.wsl_shell_flag.as_deref());

        results.push(
            get_single_tool_version_impl(tool, tool_wsl_shell, tool_wsl_shell_flag, local_only)
                .await,
        );
    }

    Ok(results)
}

// Different tools may still share the global directory of pnpm/npm. For now, conservatively serialize all
// install writes, and lock each tool before it queues, so that a page remount or another IPC call cannot
// submit the same tool twice.
struct ToolLifecycleCoordinator {
    tools: HashMap<&'static str, Arc<tokio::sync::Mutex<()>>>,
    execution: Arc<tokio::sync::Mutex<()>>,
}

impl Default for ToolLifecycleCoordinator {
    fn default() -> Self {
        Self {
            tools: VALID_TOOLS
                .iter()
                .map(|&tool| (tool, Arc::new(tokio::sync::Mutex::new(()))))
                .collect(),
            execution: Arc::new(tokio::sync::Mutex::new(())),
        }
    }
}

impl ToolLifecycleCoordinator {
    #[cfg(test)]
    async fn run<F>(&self, tools: Vec<&'static str>, operation: F) -> Result<(), String>
    where
        F: FnOnce(&[&str]) -> Result<(), String> + Send + 'static,
    {
        self.run_with_queue_notice(tools, || {}, operation).await
    }

    /// Runs `operation` under the tools' locks, one operation at a time; when it has to wait for another tool's
    /// write to end, `on_queued` is called first, so the page says "queued" instead of only spinning.
    async fn run_with_queue_notice<Q, F>(
        &self,
        tools: Vec<&'static str>,
        on_queued: Q,
        operation: F,
    ) -> Result<(), String>
    where
        Q: FnOnce(),
        F: FnOnce(&[&str]) -> Result<(), String> + Send + 'static,
    {
        let tool_guards = tools
            .iter()
            .map(|tool| {
                self.tools
                    .get(tool)
                    .ok_or_else(|| format!("Unsupported tool action target: {tool}"))?
                    .clone()
                    .try_lock_owned()
                    // A stable error code, so the front end can tell a background task that is still running
                    // from a real execution failure.
                    .map_err(|_| "TOOL_ACTION_IN_PROGRESS".to_string())
            })
            .collect::<Result<Vec<_>, _>>()?;
        let execution_guard = match self.execution.clone().try_lock_owned() {
            Ok(guard) => guard,
            Err(_) => {
                on_queued();
                self.execution.clone().lock_owned().await
            }
        };

        // The locks must move into the blocking task: even if the IPC future that awaits it is cancelled, the
        // child process keeps running, and no further write may be allowed until it has really exited.
        tokio::task::spawn_blocking(move || {
            let _tool_guards = tool_guards;
            let _execution_guard = execution_guard;
            operation(&tools)
        })
        .await
        .map_err(|e| format!("tool lifecycle task join error: {e}"))?
    }
}

static TOOL_LIFECYCLE: Lazy<ToolLifecycleCoordinator> =
    Lazy::new(ToolLifecycleCoordinator::default);

/// Display-only plan. Execution regenerates it under the lifecycle lock and rejects changes.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct ToolUninstallPlan {
    tool: String,
    path: String,
    real_path: String,
    command: String,
    native: bool,
    wsl_distro: Option<String>,
}

/// One installation offered in the uninstall dialog: a plan, or why it must be removed manually.
#[derive(Debug, serde::Serialize)]
pub struct ToolUninstallCandidate {
    #[serde(flatten)]
    install: ToolInstallation,
    plan: Option<ToolUninstallPlan>,
    unavailable_reason: Option<String>,
    /// A copy the tool's own updater recreates (Grok in npm mode), so removing it alone is temporary.
    reinstalled_by_updater: bool,
}

pub async fn prepare_tool_uninstall(
    tool: String,
    wsl_shell_by_tool: Option<HashMap<String, WslShellPreferenceInput>>,
) -> Result<Vec<ToolUninstallCandidate>, String> {
    if !VALID_TOOLS.contains(&tool.as_str()) {
        return Err(format!("Unsupported tool action target: {tool}"));
    }
    tokio::task::spawn_blocking(move || {
        let pref = wsl_shell_by_tool
            .as_ref()
            .and_then(|prefs| prefs.get(&tool));
        tool_uninstall::candidates(&tool, pref)
    })
    .await
    .map_err(|e| format!("uninstall plan task join error: {e}"))?
}

pub async fn run_tool_lifecycle_action(
    emit: Emit,
    tools: Vec<String>,
    action: String,
    wsl_shell_by_tool: Option<HashMap<String, WslShellPreferenceInput>>,
    uninstall_plan: Option<ToolUninstallPlan>,
) -> Result<(), String> {
    let requested = normalize_requested_tools(&tools);
    if requested.is_empty() {
        return Err("No supported tools selected".to_string());
    }

    if action == "uninstall" {
        let plan = uninstall_plan.ok_or("Preview the uninstall plan before confirming.")?;
        if requested.len() != 1 || requested[0] != plan.tool {
            return Err("The uninstall plan does not match the selected tool.".into());
        }
        let progress = ToolLifecycleProgress::from_emit(emit, &requested);
        let queued = progress.clone();
        return TOOL_LIFECYCLE
            .run_with_queue_notice(
                requested,
                move || queued.queued(),
                move |tools| {
                    progress.running();
                    for tool in tools {
                        let pref = wsl_shell_by_tool
                            .as_ref()
                            .and_then(|prefs| prefs.get(*tool));
                        tool_uninstall::uninstall(tool, pref, &plan, &progress)?;
                    }
                    Ok(())
                },
            )
            .await;
    }
    let action = ToolLifecycleAction::from_str(&action)?;
    if matches!(action, ToolLifecycleAction::Update) {
        for tool in &requested {
            tool_node_requirement::ensure_update_node(tool).await?;
        }
    }

    let label = match action {
        ToolLifecycleAction::Install => "tool_install",
        ToolLifecycleAction::Update => "tool_update",
    };

    // Probe the install target only after the queue wait is over, under the same lock as the execution, so it
    // cannot read the intermediate state of another upgrade.
    let progress = ToolLifecycleProgress::from_emit(emit, &requested);
    let queued = progress.clone();
    TOOL_LIFECYCLE
        .run_with_queue_notice(
            requested,
            move || queued.queued(),
            move |tools| {
                progress.running();
                let command_line =
                    build_tool_lifecycle_command(tools, action, wsl_shell_by_tool.as_ref())?;
                run_tool_lifecycle_silently(&command_line, label, &progress)
            },
        )
        .await
}

/// Runs a tool install/update script silently: it captures the child process's output directly and blocks
/// until the command has really finished, without opening a visible terminal window. On failure it returns the
/// last few lines of stderr/stdout for the front end's toast. Although no terminal window opens, every output
/// line is pushed to the UI through `progress`.
#[cfg(not(target_os = "windows"))]
fn run_tool_lifecycle_silently(
    command_line: &str,
    _label: &str,
    progress: &ToolLifecycleProgress,
) -> Result<(), String> {
    use std::process::Command;
    // command_line is a bash-style script (it has `set -e` and several lines of commands). Always run it with
    // bash, so that `set -e` and the like do not behave differently when the user's default shell is
    // fish/zsh.
    let mut cmd = Command::new("bash");
    cmd.arg("-c").arg(command_line);
    // A GUI app inherits launchd's narrow PATH, while the anchoring probe uses the login shell; see the doc
    // comment on `login_shell_path`. The command itself uses absolute paths and is not affected, but the
    // child processes a tool spawns internally (npm, node and so on) and the bare npm fallback in the install
    // chain both need the real PATH.
    if let Some(login_path) = login_shell_path(None) {
        let inherited = std::env::var("PATH").unwrap_or_default();
        cmd.env("PATH", merge_path_segments(&login_path, &inherited));
    }
    let output = tool_lifecycle_progress::run_with_progress(cmd, progress)
        .map_err(|e| format!("Failed to start install process: {e}"))?;
    finish_lifecycle_output(&output)
}

/// Runs a tool install/update script silently on Windows. command_line is the content of a .bat file
/// (chcp 65001 + @echo off + call/wsl lines, separated by CRLF); it is written to a temporary .bat and run
/// with `cmd /C`, and `CREATE_NO_WINDOW` suppresses the console window.
#[cfg(target_os = "windows")]
fn run_tool_lifecycle_silently(
    command_line: &str,
    label: &str,
    progress: &ToolLifecycleProgress,
) -> Result<(), String> {
    // Each call uses its own directory, so that concurrent upgrades in the same process cannot overwrite or
    // delete another tool's script.
    let script_dir = tempfile::Builder::new()
        .prefix("shoal_workbench_lifecycle_")
        .tempdir()
        .map_err(|e| format!("Failed to create batch script directory: {e}"))?;
    let bat_file = script_dir.path().join(format!("{label}.bat"));
    std::fs::write(&bat_file, command_line)
        .map_err(|e| format!("Failed to write .bat file: {e}"))?;

    let output = tool_lifecycle_progress::run_with_progress(
        windows_lifecycle_command(&bat_file, &effective_path_string()),
        progress,
    );

    finish_lifecycle_output(&output.map_err(|e| format!("Failed to start install process: {e}"))?)
}

#[cfg(target_os = "windows")]
fn windows_lifecycle_command(bat_file: &Path, effective_path: &str) -> std::process::Command {
    let mut command = std::process::Command::new("cmd");
    command
        .arg("/C")
        .arg(bat_file)
        // An automatic restart by the MSI can lose the user's PATH (#8171). Execution and probing share the
        // same completed PATH, so that the bare npm fallback and the node/npm a tool starts internally can
        // both be found. Only the child process's environment is set.
        .env("PATH", effective_path)
        .creation_flags(CREATE_NO_WINDOW);
    command
}

/// Turns a child process's exit result into a `Result`: `Ok` on success; on failure, the last few lines of
/// stderr (of stdout when stderr is empty) become the error detail, so that the whole install log is not
/// stuffed into the toast.
fn finish_lifecycle_output(output: &std::process::Output) -> Result<(), String> {
    if output.status.success() {
        return Ok(());
    }
    let stderr = decode_command_output(&output.stderr);
    let stdout = decode_command_output(&output.stdout);
    let raw = if stderr.trim().is_empty() {
        stdout.trim()
    } else {
        stderr.trim()
    };
    let detail = last_lines(raw, 8);
    Err(if detail.is_empty() {
        format!("Command failed (exit code: {:?})", output.status.code())
    } else {
        detail
    })
}

/// Returns at most the last `n` lines of the text (the key error of npm / pip usually appears at the end of
/// the output).
fn last_lines(text: &str, n: usize) -> String {
    let lines: Vec<&str> = text.lines().collect();
    let start = lines.len().saturating_sub(n);
    lines[start..].join("\n")
}

fn normalize_requested_tools(tools: &[String]) -> Vec<&'static str> {
    let set: std::collections::HashSet<&str> = tools.iter().map(|s| s.as_str()).collect();
    VALID_TOOLS
        .iter()
        .copied()
        .filter(|tool| set.contains(tool))
        .collect()
}

#[derive(Debug, Clone, Copy)]
enum ToolLifecycleAction {
    Install,
    Update,
}

impl FromStr for ToolLifecycleAction {
    type Err = String;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "install" => Ok(Self::Install),
            "update" => Ok(Self::Update),
            _ => Err(format!("Unsupported tool action: {value}")),
        }
    }
}

fn build_tool_lifecycle_command(
    tools: &[&str],
    action: ToolLifecycleAction,
    wsl_shell_by_tool: Option<&HashMap<String, WslShellPreferenceInput>>,
) -> Result<String, String> {
    let mut lines = Vec::new();

    #[cfg(not(target_os = "windows"))]
    {
        // set -e aborts as soon as any step fails; set -o pipefail is kept as a backstop for piped commands.
        // The official installer paths currently avoid `curl | bash`, but if a piped command is added later,
        // a failure in the earlier stage of the pipe should still count in the result of the whole script.
        lines.push("set -e".to_string());
        lines.push("set -o pipefail".to_string());
    }

    // The .bat is written as UTF-8, but cmd parses it in the console code page (936 on Chinese systems,
    // 437/850 on Western ones), so the anchored npm.cmd path is garbled when the user name contains non-ASCII
    // characters (#8034). The first line is pure ASCII and parses correctly in any code page; the lines after
    // chcp are read as UTF-8. Under CREATE_NO_WINDOW this is a separate hidden console, so the user's
    // terminal is not affected.
    #[cfg(target_os = "windows")]
    {
        lines.push("@chcp 65001>nul".to_string());
        lines.push("@echo off".to_string());
    }

    for tool in tools {
        let label = tool_display_name(tool);
        lines.push(format!("echo ========== {label} =========="));

        let pref = wsl_shell_by_tool.and_then(|m| m.get(*tool));
        let line = build_tool_action_line(
            tool,
            action,
            pref.and_then(|p| p.wsl_shell.as_deref()),
            pref.and_then(|p| p.wsl_shell_flag.as_deref()),
        )?;
        lines.push(line);

        #[cfg(target_os = "windows")]
        lines.push("if errorlevel 1 exit /b %errorlevel%".to_string());

        #[cfg(not(target_os = "windows"))]
        lines.push(String::new());
    }

    Ok(lines.join(if cfg!(target_os = "windows") {
        "\r\n"
    } else {
        "\n"
    }))
}

/// The command that runs Claude Code's official installer. None of the official shell installers here uses
/// the piped form `curl | bash`: curl still downloads the script, but into a temporary file that bash then
/// runs. The WSL branch runs the command in a `wsl.exe ... -- sh -c "<cmd>"` subshell, which does not inherit
/// the outer script's `set -o pipefail`, and the default shell in WSL may be dash/ash, so support for
/// `set -o pipefail` cannot be assumed either. Downloading to an mktemp file first and then handing it to
/// bash makes a curl failure reliably fail the whole command.
const CLAUDE_INSTALL_UNIX: &str =
    "bash -c 'tmp=$(mktemp) && curl -fsSL https://claude.ai/install.sh -o $tmp && bash $tmp; status=$?; rm -f $tmp; exit $status'";
const OPENCODE_INSTALL_UNIX: &str =
    "bash -c 'tmp=$(mktemp) && curl -fsSL https://opencode.ai/install -o $tmp && bash $tmp; status=$?; rm -f $tmp; exit $status'";
const GROK_INSTALL_UNIX: &str =
    "bash -c 'tmp=$(mktemp) && curl -fsSL https://x.ai/cli/install.sh -o $tmp && bash $tmp; status=$?; rm -f $tmp; exit $status'";
/// The command that runs MiniMax Code's official installer. The installer uses npm `--prefix` to install into
/// `~/.minimax-code` (`MCODE_INSTALL_DIR` changes the directory) and brings its own isolated Node when the
/// system Node is too old. Running it again upgrades (it skips when already up to date), and it never
/// prompts.
const MCODE_INSTALL_UNIX: &str =
    "bash -c 'tmp=$(mktemp) && curl -fsSL https://filecdn.minimax.chat/public/install.sh -o $tmp && bash $tmp; status=$?; rm -f $tmp; exit $status'";
/// The command that runs Codex's official standalone installer (a POSIX sh script). In a standalone
/// installation, `codex update` internally runs exactly `curl ... | sh`, without pipefail. Measured with the
/// network down: curl fails, sh reads an empty script and exits 0, and `codex update` still prints
/// "Update ran successfully" and exits 0. So `codex update` is not used; this command downloads to a
/// temporary file and then runs it, so a curl failure does become a failure of the whole command. It installs
/// Codex wherever the POSIX commands run, WSL on a Windows host included, so it is built on every platform;
/// anchored upgrades use it off Windows only (Windows has `CODEX_INSTALL_WINDOWS_SCRIPT`; WSL is not anchored).
const CODEX_INSTALL_UNIX: &str =
    "bash -c 'tmp=$(mktemp) && curl -fsSL https://chatgpt.com/codex/install.sh -o $tmp && sh $tmp; status=$?; rm -f $tmp; exit $status'";

/// The command that runs Hermes's official installer, which brings or picks a suitable Python runtime itself.
/// Do not go back to `python3 -m pip ... || python -m pip ...`: the Hermes PyPI package requires
/// Python >=3.11, but the macOS system `python3` is often 3.9, and under pyenv the `python` shim may not
/// even exist, which hides the real Python version problem behind
/// "python command exists in these Python versions".
const HERMES_INSTALL_UNIX: &str =
    "bash -c 'tmp=$(mktemp) && curl -fsSL https://raw.githubusercontent.com/NousResearch/hermes-agent/main/scripts/install.sh -o $tmp && bash $tmp; status=$?; rm -f $tmp; exit $status'";
const HERMES_UPDATE_UNIX: &str =
    "hermes update || bash -c 'tmp=$(mktemp) && curl -fsSL https://raw.githubusercontent.com/NousResearch/hermes-agent/main/scripts/install.sh -o $tmp && bash $tmp; status=$?; rm -f $tmp; exit $status'";

// The npm distribution needs Node >=22.19. The native installer bundles its runtime.
const KIMI_INSTALL_UNIX: &str =
    "bash -c 'tmp=$(mktemp) && curl -fsSL https://code.kimi.com/kimi-code/install.sh -o $tmp && bash $tmp; status=$?; rm -f $tmp; exit $status'";
#[cfg(target_os = "windows")]
const KIMI_INSTALL_WINDOWS_SCRIPT: &str = "irm https://code.kimi.com/kimi-code/install.ps1 | iex";

// Oh My Pi's npm package can only be run by bun (its entry is TypeScript with `#!/usr/bin/env bun`). The
// official installer uses bun when a bun of the matching architecture is present; otherwise it downloads a
// prebuilt binary into `~/.local/bin` and verifies it. So a fresh install does not require bun on the machine
// first.
const OMP_INSTALL_UNIX: &str =
    "bash -c 'tmp=$(mktemp) && curl -fsSL https://omp.sh/install -o $tmp && sh $tmp; status=$?; rm -f $tmp; exit $status'";
#[cfg(target_os = "windows")]
const OMP_INSTALL_WINDOWS_SCRIPT: &str = "irm https://omp.sh/install.ps1 | iex";

/// The command that runs Antigravity CLI's official installer. The installer puts the native binary into
/// `~/.local/bin`, then runs `agy install` to add that directory to the shell configuration. When `agy`
/// already exists at the target it only reports that it is installed and exits 0, so it is used for fresh
/// installs only. Upgrades always go through `agy update` (measured: without a TTY it still checks and
/// installs).
const AGY_INSTALL_UNIX: &str =
    "bash -c 'tmp=$(mktemp) && curl -fsSL https://antigravity.google/cli/install.sh -o $tmp && bash $tmp; status=$?; rm -f $tmp; exit $status'";

/// Cursor's installer for its CLI: it unpacks the version it names into `~/.local/share/cursor-agent/versions` and
/// links `agent` and `cursor-agent` in `~/.local/bin` to it, without a prompt. Run again it replaces the links
/// (read in the script, 2026-11), so it is the upgrade too; the CLI has no npm package.
const CURSOR_INSTALL_UNIX: &str =
    "bash -c 'tmp=$(mktemp) && curl -fsSL https://cursor.com/install -o $tmp && bash $tmp; status=$?; rm -f $tmp; exit $status'";
#[cfg(target_os = "windows")]
const CURSOR_INSTALL_WINDOWS_SCRIPT: &str = "irm 'https://cursor.com/install?win32=true' | iex";

#[cfg(target_os = "windows")]
const HERMES_INSTALL_WINDOWS_SCRIPT: &str =
    "irm https://raw.githubusercontent.com/NousResearch/hermes-agent/main/scripts/install.ps1 | iex";
#[cfg(target_os = "windows")]
const GROK_INSTALL_WINDOWS_SCRIPT: &str = "irm https://x.ai/cli/install.ps1 | iex";
#[cfg(target_os = "windows")]
const MCODE_INSTALL_WINDOWS_SCRIPT: &str =
    "irm https://filecdn.minimax.chat/public/install.ps1 | iex";
#[cfg(target_os = "windows")]
const AGY_INSTALL_WINDOWS_SCRIPT: &str = "irm https://antigravity.google/cli/install.ps1 | iex";
#[cfg(target_os = "windows")]
const CODEX_INSTALL_WINDOWS_SCRIPT: &str = "irm https://chatgpt.com/codex/install.ps1 | iex";

#[cfg(target_os = "windows")]
fn powershell_encoded_command(script: &str) -> String {
    use base64::{engine::general_purpose::STANDARD, Engine as _};

    let mut bytes = Vec::with_capacity(script.len() * 2);
    for unit in script.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    STANDARD.encode(bytes)
}

#[cfg(target_os = "windows")]
fn hermes_install_windows_command() -> String {
    format!(
        "powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand {}",
        powershell_encoded_command(HERMES_INSTALL_WINDOWS_SCRIPT)
    )
}

#[cfg(target_os = "windows")]
fn grok_install_windows_command() -> String {
    format!(
        "powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand {}",
        powershell_encoded_command(GROK_INSTALL_WINDOWS_SCRIPT)
    )
}

#[cfg(target_os = "windows")]
fn agy_install_windows_command() -> String {
    format!(
        "powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand {}",
        powershell_encoded_command(AGY_INSTALL_WINDOWS_SCRIPT)
    )
}

#[cfg(target_os = "windows")]
fn cursor_install_windows_command() -> String {
    format!(
        "powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand {}",
        powershell_encoded_command(CURSOR_INSTALL_WINDOWS_SCRIPT)
    )
}

#[cfg(target_os = "windows")]
fn mcode_install_windows_command() -> String {
    format!(
        "powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand {}",
        powershell_encoded_command(MCODE_INSTALL_WINDOWS_SCRIPT)
    )
}

#[cfg(target_os = "windows")]
fn kimi_install_windows_command() -> String {
    format!(
        "powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand {}",
        powershell_encoded_command(KIMI_INSTALL_WINDOWS_SCRIPT)
    )
}

#[cfg(target_os = "windows")]
fn omp_install_windows_command() -> String {
    format!(
        "powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand {}",
        powershell_encoded_command(OMP_INSTALL_WINDOWS_SCRIPT)
    )
}

/// Reruns the official installer to upgrade the script-installed copy. `MCODE_INSTALL_DIR` is passed
/// explicitly, so that it writes back to the directory that was detected, not to the installer's default
/// directory.
#[cfg(not(target_os = "windows"))]
fn mcode_installer_update_command(install_root: &str) -> String {
    format!(
        "MCODE_INSTALL_DIR={} {MCODE_INSTALL_UNIX}",
        shell_single_quote(install_root)
    )
}

#[cfg(target_os = "windows")]
fn mcode_installer_update_command(install_root: &str) -> String {
    // In a PowerShell single-quoted literal, `'` is written `''`. The whole script is passed through
    // EncodedCommand, so cmd does not parse it.
    let script = format!(
        "$env:MCODE_INSTALL_DIR = '{}'; {MCODE_INSTALL_WINDOWS_SCRIPT}",
        install_root.replace('\'', "''")
    );
    format!(
        "powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand {}",
        powershell_encoded_command(&script)
    )
}

/// Reruns Kimi Code's official installer to upgrade the native installation. `KIMI_INSTALL_DIR` is passed
/// explicitly, so that it writes back to the detected directory (the installer overwrites `<dir>/bin/kimi`),
/// not to the default `~/.kimi-code`.
#[cfg(not(target_os = "windows"))]
fn kimi_installer_update_command(install_root: &str) -> String {
    format!(
        "KIMI_INSTALL_DIR={} {KIMI_INSTALL_UNIX}",
        shell_single_quote(install_root)
    )
}

#[cfg(target_os = "windows")]
fn kimi_installer_update_command(install_root: &str) -> String {
    // In a PowerShell single-quoted literal, `'` is written `''`. The whole script is passed through
    // EncodedCommand, so cmd does not parse it.
    let script = format!(
        "$env:KIMI_INSTALL_DIR = '{}'; {KIMI_INSTALL_WINDOWS_SCRIPT}",
        install_root.replace('\'', "''")
    );
    format!(
        "powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand {}",
        powershell_encoded_command(&script)
    )
}

/// An installation made by Codex's official standalone installer (`install.sh` / `install.ps1`).
///
/// Layout (2026-09: measured for install.sh, read from install.ps1): the release packages are in
/// `<CODEX_HOME>/packages/standalone/releases/<ver>-<target>/`, and `current` points to the current version.
/// The entry on PATH is placed in `CODEX_INSTALL_DIR` (on POSIX, by default a symlink under `~/.local/bin`;
/// on Windows, by default the junction `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin`), and in both cases the
/// real file resolves into the release package. npm does not manage it, and it is not in
/// `prefers_official_update` either, so anchoring used to find nothing and fall back to a bare `npm i -g`,
/// which installed a separate npm copy (#7650).
#[derive(Debug, PartialEq, Eq)]
struct CodexStandaloneInstall {
    /// The directory that holds the entry; when the installer is rerun it is passed as `CODEX_INSTALL_DIR`,
    /// so the installer writes back to the same place.
    install_dir: String,
    /// The `CODEX_HOME` cut out of the real file's path. A GUI process cannot see a `CODEX_HOME` set in the
    /// user's shell; if it is not passed explicitly, the installer installs into the default `~/.codex` and
    /// leaves the copy the entry points to untouched.
    codex_home: Option<String>,
}

/// Recognizes a Codex standalone installation from the entry path and the path it resolves to. It works on
/// strings only and never touches the fs, so both POSIX and Windows paths can be unit-tested on any platform.
fn codex_standalone_install(bin_path: &str, real_target: &str) -> Option<CodexStandaloneInstall> {
    let install_dir = parent_dir(bin_path);
    if install_dir.is_empty() {
        return None;
    }
    let normalized_real = real_target.replace('\\', "/").to_ascii_lowercase();
    if let Some(idx) = normalized_real.find("/packages/standalone/") {
        // Neither `replace` nor `to_ascii_lowercase` changes the byte length, so the index can be used
        // directly on the original string. On Windows the real path is the `\\?\` verbatim path that
        // canonicalize produces; it is restored to the plain form before it is handed to the installer.
        let home = &real_target[..idx];
        let home = match home.strip_prefix(r"\\?\UNC\") {
            Some(unc) => format!(r"\\{unc}"),
            None => home.strip_prefix(r"\\?\").unwrap_or(home).to_string(),
        };
        if !home.is_empty() {
            return Some(CodexStandaloneInstall {
                install_dir,
                codex_home: Some(home),
            });
        }
    }
    // When canonicalize fails, the real path is the entry itself. The default Windows entry directory is
    // still recognized, only CODEX_HOME cannot be obtained, so the installer is left to use its default.
    let normalized_bin = bin_path.replace('\\', "/").to_ascii_lowercase();
    normalized_bin
        .contains("/programs/openai/codex/bin/")
        .then_some(CodexStandaloneInstall {
            install_dir,
            codex_home: None,
        })
}

/// Reruns the official installer to upgrade the standalone installation. `CODEX_INSTALL_DIR` / `CODEX_HOME`
/// are passed explicitly, so that it writes back to the detected location (measured: with a custom directory
/// it upgrades in place and does not install another copy in the default directory).
/// `CODEX_NON_INTERACTIVE=1` matches what `codex update` itself does when it reruns the installer.
#[cfg(not(target_os = "windows"))]
fn codex_installer_update_command(install: &CodexStandaloneInstall) -> String {
    let mut env = format!(
        "CODEX_NON_INTERACTIVE=1 CODEX_INSTALL_DIR={}",
        shell_single_quote(&install.install_dir)
    );
    if let Some(home) = &install.codex_home {
        env.push_str(&format!(" CODEX_HOME={}", shell_single_quote(home)));
    }
    format!("{env} {CODEX_INSTALL_UNIX}")
}

#[cfg(target_os = "windows")]
fn codex_installer_update_command(install: &CodexStandaloneInstall) -> String {
    // In a PowerShell single-quoted literal, `'` is written `''`. The whole script is passed through
    // EncodedCommand, so cmd does not parse it.
    let quote = |value: &str| value.replace('\'', "''");
    let mut script = format!(
        "$env:CODEX_NON_INTERACTIVE = '1'; $env:CODEX_INSTALL_DIR = '{}'; ",
        quote(&install.install_dir)
    );
    if let Some(home) = &install.codex_home {
        script.push_str(&format!("$env:CODEX_HOME = '{}'; ", quote(home)));
    }
    script.push_str(CODEX_INSTALL_WINDOWS_SCRIPT);
    format!(
        "powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand {}",
        powershell_encoded_command(&script)
    )
}

#[cfg(target_os = "windows")]
fn hermes_update_windows_command() -> String {
    // The fallback is powershell.exe, not a .cmd/.bat, so no `call` is needed here. PowerShell's `irm | iex`
    // is already folded into a single argument by EncodedCommand, which keeps `cmd.exe` from parsing the pipe
    // character.
    format!("hermes update || {}", hermes_install_windows_command())
}

#[cfg_attr(windows, allow(dead_code))]
fn shell_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

#[derive(Debug, Clone, Copy)]
enum LifecycleCommandShell {
    Posix,
    #[cfg_attr(not(target_os = "windows"), allow(dead_code))]
    WindowsBatch,
}

fn npm_install_command_for(tool: &str) -> Option<&'static str> {
    match tool {
        "claude" => Some(
            "npm i -g @anthropic-ai/claude-code@latest --ignore-scripts=false --include=optional --allow-scripts=@anthropic-ai/claude-code",
        ),
        "codex" => Some("npm i -g @openai/codex@latest"),
        "gemini" => Some("npm i -g @google/gemini-cli@latest"),
        "grok" => Some(
            "npm i -g @xai-official/grok@latest --ignore-scripts=false --include=optional --allow-scripts=@xai-official/grok",
        ),
        "opencode" => Some(
            "npm i -g opencode-ai@latest --ignore-scripts=false --include=optional --allow-scripts=opencode-ai",
        ),
        "openclaw" => Some("npm i -g openclaw@latest"),
        "pi" => Some("npm i -g @earendil-works/pi-coding-agent@latest"),
        "kimi" => Some("npm i -g @moonshot-ai/kimi-code@latest"),
        "dsh" => Some("npm i -g @deepseek-ai/dsh@latest --engine-strict"),
        "copilot" => Some("npm i -g @github/copilot@latest"),
        "qwen" => Some("npm i -g @qwen-code/qwen-code@latest"),
        "mcode" => Some(
            "npm i -g @minimax-ai/code@latest --ignore-scripts=false --include=optional \"--allow-scripts=@minimax-ai/code,better-sqlite3\"",
        ),
        _ => None,
    }
}

/// Returns the arguments that must be appended to `npm i -g` for the tool (the leading space is included).
/// They are kept the same as the static commands in `npm_install_command_for`, and the upgrade commands
/// anchored to a particular npm reuse them.
///
/// The postinstall of Claude Code / OpenCode puts the native program from the platform's optional dependency
/// at bin/claude.exe / bin/opencode.exe. When npm 12 blocks that script, a text placeholder file is left
/// there, and when Windows runs it, it reports that the file is not compatible with this version of Windows.
///
/// Grok Build's bin/grok is a node launcher; only the postinstall unpacks the platform binary from the
/// optional dependency to `~/.grok/bin/grok-<version>` and relinks `grok`. When the postinstall is blocked,
/// the launcher runs `~/.grok/bin/grok` as soon as it sees it, without comparing versions, so the npm upgrade
/// exits 0 and the old version still runs.
///
/// MiniMax Code depends on the install script of better-sqlite3: npm 12 blocks the install scripts of
/// dependencies by default and lets through only the packages listed in `--allow-scripts` (matched by
/// registry package name); when the script is blocked, SQLite is unavailable. `--ignore-scripts=false` /
/// `--include=optional` cancel the opposite settings in the user's npmrc.
///
/// On npm 10/11 these arguments have no side effect (measured: exit 0, scripts run as usual). The whole
/// `--allow-scripts=...` argument is double-quoted: PowerShell would take the comma as an array separator,
/// and bash/cmd both strip this layer of quotes.
fn npm_install_extra_args(tool: &str) -> &'static str {
    match tool {
        "dsh" => " --engine-strict",
        "claude" => {
            " --ignore-scripts=false --include=optional --allow-scripts=@anthropic-ai/claude-code"
        }
        "grok" => " --ignore-scripts=false --include=optional --allow-scripts=@xai-official/grok",
        "opencode" => " --ignore-scripts=false --include=optional --allow-scripts=opencode-ai",
        "mcode" => {
            " --ignore-scripts=false --include=optional \"--allow-scripts=@minimax-ai/code,better-sqlite3\""
        }
        _ => "",
    }
}

// `omp update` itself detects brew / mise / nix / bun / npm / prebuilt binary and upgrades through the
// original channel; without a TTY it does not prompt, and a failure exits non-zero. For a Nix installation it
// only prints a hint and exits 0; see the Nix gate in `anchored_command_from_paths`.
// MiniMax Code does have `mcode update`, but it is deliberately not listed here: when stdin/stdout is not a
// TTY it only prints "No interactive confirmation is available" and exits 0, without installing. The
// `cmd.output()` of the silent lifecycle is exactly that non-TTY case, so listing it would mean the fallback
// in `mcode update || <fallback>` never runs.
fn official_update_args(tool: &str) -> Option<&'static str> {
    match tool {
        "claude" | "codex" | "grok" | "hermes" | "agy" | "omp" => Some("update"),
        "openclaw" => Some("update --yes"),
        "opencode" => Some("upgrade"),
        "kimi" => Some("upgrade --yes"),
        _ => None,
    }
}

fn bare_official_update_command(tool: &str) -> Option<String> {
    official_update_args(tool).map(|args| format!("{tool} {args}"))
}

fn chain_update_commands(
    primary: String,
    fallback: String,
    shell: LifecycleCommandShell,
) -> String {
    if fallback.trim().is_empty() {
        return primary;
    }
    match shell {
        LifecycleCommandShell::Posix => format!("{primary} || {fallback}"),
        // The caller later wraps this whole string as `call <command>`. If the fallback is npm.cmd/pnpm.cmd,
        // the right side of `||` must also use an explicit `call`; otherwise the batch file transfers control
        // and skips the tools that follow.
        LifecycleCommandShell::WindowsBatch => format!("{primary} || call {fallback}"),
    }
}

fn tool_action_shell_command_for_shell(
    tool: &str,
    action: ToolLifecycleAction,
    shell: LifecycleCommandShell,
) -> Option<String> {
    if matches!(tool, "kimi" | "omp") {
        let install = match shell {
            LifecycleCommandShell::Posix if tool == "kimi" => KIMI_INSTALL_UNIX.to_string(),
            LifecycleCommandShell::Posix => OMP_INSTALL_UNIX.to_string(),
            #[cfg(target_os = "windows")]
            LifecycleCommandShell::WindowsBatch if tool == "kimi" => kimi_install_windows_command(),
            #[cfg(target_os = "windows")]
            LifecycleCommandShell::WindowsBatch => omp_install_windows_command(),
            #[cfg(not(target_os = "windows"))]
            LifecycleCommandShell::WindowsBatch => return None,
        };
        return Some(match action {
            ToolLifecycleAction::Install => install,
            ToolLifecycleAction::Update => {
                chain_update_commands(bare_official_update_command(tool)?, install, shell)
            }
        });
    }
    // xAI's and MiniMax's primary Windows distribution is the official PowerShell
    // installer. Keep npm as the network/policy fallback, matching the POSIX installer chain.
    #[cfg(target_os = "windows")]
    if matches!(action, ToolLifecycleAction::Install)
        && matches!(shell, LifecycleCommandShell::WindowsBatch)
    {
        let installer = match tool {
            "grok" => Some(grok_install_windows_command()),
            "mcode" => Some(mcode_install_windows_command()),
            _ => None,
        };
        if let Some(installer) = installer {
            return Some(chain_update_commands(
                installer,
                npm_install_command_for(tool)?.to_string(),
                shell,
            ));
        }
    }

    // There is no npm package. Rerunning the installer does not upgrade (it exits at once when already
    // installed), so it is not used as the fallback for a failed upgrade either.
    if tool == "agy" {
        return Some(match (action, shell) {
            (ToolLifecycleAction::Install, LifecycleCommandShell::Posix) => {
                AGY_INSTALL_UNIX.to_string()
            }
            #[cfg(target_os = "windows")]
            (ToolLifecycleAction::Install, LifecycleCommandShell::WindowsBatch) => {
                agy_install_windows_command()
            }
            #[cfg(not(target_os = "windows"))]
            (ToolLifecycleAction::Install, LifecycleCommandShell::WindowsBatch) => return None,
            (ToolLifecycleAction::Update, _) => "agy update".to_string(),
        });
    }

    if tool == "cursor-agent" {
        return match (action, shell) {
            (_, LifecycleCommandShell::Posix) => Some(CURSOR_INSTALL_UNIX.to_string()),
            // What the Windows installer does to a version already there is not known: it installs only.
            #[cfg(target_os = "windows")]
            (ToolLifecycleAction::Install, LifecycleCommandShell::WindowsBatch) => {
                Some(cursor_install_windows_command())
            }
            (_, LifecycleCommandShell::WindowsBatch) => None,
        };
    }

    if tool == "hermes" {
        return Some(
            match (action, shell) {
                (ToolLifecycleAction::Install, LifecycleCommandShell::Posix) => HERMES_INSTALL_UNIX,
                (ToolLifecycleAction::Update, LifecycleCommandShell::Posix) => HERMES_UPDATE_UNIX,
                #[cfg(target_os = "windows")]
                (ToolLifecycleAction::Install, LifecycleCommandShell::WindowsBatch) => {
                    return Some(hermes_install_windows_command());
                }
                #[cfg(target_os = "windows")]
                (ToolLifecycleAction::Update, LifecycleCommandShell::WindowsBatch) => {
                    return Some(hermes_update_windows_command());
                }
                #[cfg(not(target_os = "windows"))]
                (_, LifecycleCommandShell::WindowsBatch) => return None,
            }
            .to_string(),
        );
    }

    let install = npm_install_command_for(tool)?;
    match action {
        ToolLifecycleAction::Install => Some(install.to_string()),
        ToolLifecycleAction::Update => match prefers_official_update(tool, shell)
            .then(|| bare_official_update_command(tool))
            .flatten()
        {
            Some(update) => Some(chain_update_commands(update, install.to_string(), shell)),
            None => Some(install.to_string()),
        },
    }
}

fn tool_action_shell_command(tool: &str, action: ToolLifecycleAction) -> Option<String> {
    #[cfg(target_os = "windows")]
    let shell = LifecycleCommandShell::WindowsBatch;
    #[cfg(not(target_os = "windows"))]
    let shell = LifecycleCommandShell::Posix;

    tool_action_shell_command_for_shell(tool, action, shell)
}

/// Builds the POSIX install/update command of a tool, for the WSL branch on a Windows host only. The
/// `tool_action_shell_command` compiled for a Windows target carries Windows batch semantics (for example
/// `|| call npm ...`) and returns the Windows PowerShell installer for hermes, but what runs across the
/// `wsl.exe` boundary is Linux. This wrapper forces the POSIX commands.
#[cfg(target_os = "windows")]
fn wsl_tool_action_shell_command(tool: &str, action: ToolLifecycleAction) -> Option<String> {
    match action {
        ToolLifecycleAction::Install => {
            let command = posix_install_command_for(tool);
            if command.is_empty() {
                None
            } else {
                Some(command)
            }
        }
        ToolLifecycleAction::Update => {
            tool_action_shell_command_for_shell(tool, action, LifecycleCommandShell::Posix)
        }
    }
}

fn build_tool_action_line(
    tool: &str,
    action: ToolLifecycleAction,
    wsl_shell: Option<&str>,
    wsl_shell_flag: Option<&str>,
) -> Result<String, String> {
    #[cfg(target_os = "windows")]
    {
        // 1. A WSL tool (its override is the UNC path `\\wsl$\<distro>\...`): an anchored absolute path is a
        //    Windows host path, which is invalid once it crosses wsl.exe into the distro's file system, and
        //    the installation enumeration does not cover WSL. Install follows the POSIX install priority,
        //    update uses the POSIX static/official update command, and the result is then wrapped in
        //    wsl.exe -d distro -- sh. This must use wsl_tool_action_shell_command, not
        //    tool_action_shell_command: on a Windows target the latter returns the PowerShell installer for
        //    hermes, and Windows batch semantics do not suit crossing wsl.exe either, so here everything is
        //    replaced with the POSIX install/update commands.
        if let Some(distro) = wsl_distro_for_tool(tool) {
            let command = wsl_tool_action_shell_command(tool, action)
                .ok_or_else(|| format!("Unsupported tool action target: {tool}"))?;
            return build_wsl_tool_action_line(&distro, &command, wsl_shell, wsl_shell_flag);
        }
        // 2. Native Windows: update is anchored; install uses the static command (install.sh is a bash script
        //    and means nothing on Windows). `enumerate_tool_installations` is redone here per tool and, by
        //    design, does not share the result the front end computed in its probe stage:
        //    run_tool_lifecycle_action is an independent IPC call and does not trust a command string sent
        //    back by the front end (that would widen the command injection surface), and the front end
        //    triggers the lifecycle tool by tool, so batching would break the UX in which each tool succeeds
        //    or fails on its own.
        let command = match action {
            ToolLifecycleAction::Update => {
                let installs = enumerate_tool_installations(tool);
                match resolve_update_command(tool, &installs) {
                    UpdateCommand::Anchored(command) | UpdateCommand::Static(command) => command,
                    UpdateCommand::Unmanaged => {
                        return Err(unmanaged_update_error(tool, &installs));
                    }
                }
            }
            ToolLifecycleAction::Install => {
                static_fallback_command_for(tool, ToolLifecycleAction::Install)
            }
        };
        if command.is_empty() {
            return Err(format!("Unsupported tool action target: {tool}"));
        }
        // A .bat must use `call` to invoke a .cmd/.bat; otherwise the current script is replaced and the
        // following `if errorlevel` line is skipped. Adding call to an .exe is harmless (the same as invoking
        // it directly). The head of an anchored command may be a .cmd (npm/pnpm) or an .exe (volta), and the
        // head of a static command is `npm` (also a .cmd), `py` and so on, so every command gets the `call `
        // prefix: one style, and correct in every case. A head that contains spaces has already been
        // double-quoted by `win_quote_path_for_batch`, and call parses quoted paths correctly.
        Ok(format!("call {command}"))
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = (wsl_shell, wsl_shell_flag);
        // Update is anchored to the installation the command line actually resolves to (it writes back
        // through the same node / brew / native installer), instead of a bare `npm` that lands on the first
        // npm on PATH. Install uses the short-circuit chain "upstream's recommended installer || npm
        // fallback" for tools that have a native installer, such as claude/opencode/hermes; the rest still
        // use bare npm.
        let command = match action {
            ToolLifecycleAction::Update => {
                let installs = enumerate_tool_installations(tool);
                match resolve_update_command(tool, &installs) {
                    UpdateCommand::Anchored(command) | UpdateCommand::Static(command) => command,
                    UpdateCommand::Unmanaged => {
                        return Err(unmanaged_update_error(tool, &installs));
                    }
                }
            }
            ToolLifecycleAction::Install => install_command_for(tool),
        };
        if command.is_empty() {
            return Err(format!("Unsupported tool action target: {tool}"));
        }
        Ok(command)
    }
}

#[cfg(target_os = "windows")]
fn build_wsl_tool_action_line(
    distro: &str,
    command: &str,
    force_shell: Option<&str>,
    force_shell_flag: Option<&str>,
) -> Result<String, String> {
    if !is_valid_wsl_distro_name(distro) {
        return Err(format!("Invalid WSL distro name: {distro}"));
    }

    let shell = force_shell
        .map(|s| s.rsplit('/').next().unwrap_or(s))
        .unwrap_or("sh");
    if !is_valid_shell(shell) {
        return Err(format!("Invalid WSL shell: {shell}"));
    }

    let flag = if let Some(flag) = force_shell_flag {
        if !is_valid_shell_flag(flag) {
            return Err(format!("Invalid WSL shell flag: {flag}"));
        }
        flag
    } else {
        default_flag_for_shell(shell)
    };

    Ok(format!(
        "wsl.exe -d {distro} -- {shell} {flag} {}",
        windows_cmd_double_quote_arg(command)
    ))
}

/// The base primitive for Windows double quoting: it always adds quotes and escapes an inner `"` as `\"`.
/// `windows_cmd_double_quote_arg` (for passing a bash command string to wsl.exe) and
/// `win_quote_path_for_batch` (for anchored paths) are both built on it, so that two quoters cannot evolve
/// separately and later quote the same path in inconsistent forms. It mirrors the two-layer structure of
/// `shell_single_quote` and `quote_path_if_spaced` on the POSIX side: a heavy base plus a light conditional
/// wrapper.
#[cfg(target_os = "windows")]
fn win_double_quote(value: &str) -> String {
    format!("\"{}\"", value.replace('"', "\\\""))
}

#[cfg(target_os = "windows")]
fn windows_cmd_double_quote_arg(value: &str) -> String {
    win_double_quote(value)
}

/// Probes the version of one tool on this machine (internal implementation). It probes locally only and does
/// not go online.
fn probe_local_version(
    tool: &str,
    wsl_distro: Option<&str>,
    wsl_shell: Option<&str>,
    wsl_shell_flag: Option<&str>,
) -> ShellProbe {
    if let Some(distro) = wsl_distro {
        try_get_version_wsl(tool, distro, wsl_shell, wsl_shell_flag)
    } else {
        #[cfg(target_os = "windows")]
        {
            // Probe the PATH-default entry (what `tool` resolves to in a
            // terminal) first, and only fall back to the directory scan when it
            // is genuinely absent (NotFound). Two goals:
            // 1. Keep the displayed "current version" aligned with the version
            //    the user actually runs — a stale shim in a hardcoded fallback
            //    dir (e.g. an old `%APPDATA%\npm`) must not override a newer
            //    PATH install (#4701: "updated but still shows the old version").
            // 2. Mirror the non-Windows structure (`try_get_version` →
            //    `scan_cli_version`).
            // `probe_path_default_version` executes only the real executable
            //    resolved by `where` (App Execution Aliases filtered out), so
            //    it never `cmd /C tool` into a protocol handler.
            match probe_path_default_version(tool) {
                ShellProbe::NotFound(_) => scan_cli_version(tool),
                found => found,
            }
        }

        #[cfg(not(target_os = "windows"))]
        {
            // The first command on PATH takes priority; only when it is really not installed (NotFound) are
            // the common directories scanned as a fallback.
            match try_get_version(tool) {
                ShellProbe::NotFound(_) => scan_cli_version(tool),
                found => found,
            }
        }
    }
}

/// Returns the version of the tool actually installed on this machine (the same one the About page probes),
/// or `None` when it cannot be obtained.
pub fn local_tool_version(tool: &str) -> Option<String> {
    let (_, wsl_distro) = tool_env_type_and_wsl_distro(tool);
    match probe_local_version(tool, wsl_distro.as_deref(), None, None) {
        ShellProbe::Found(version) => Some(version),
        _ => None,
    }
}

async fn get_single_tool_version_impl(
    tool: &str,
    wsl_shell: Option<&str>,
    wsl_shell_flag: Option<&str>,
    local_only: bool,
) -> ToolVersion {
    debug_assert!(
        VALID_TOOLS.contains(&tool),
        "unexpected tool name in get_single_tool_version_impl: {tool}"
    );

    // Determine the tool's runtime environment and its WSL distro, if any.
    let (env_type, wsl_distro) = tool_env_type_and_wsl_distro(tool);

    // 1. Get the local version.
    let probe = probe_local_version(tool, wsl_distro.as_deref(), wsl_shell, wsl_shell_flag);
    #[cfg(windows)]
    if tool == "claude" && wsl_distro.is_none() && matches!(&probe, ShellProbe::NotFound(_)) {
        if let Some(version) = claude_desktop::current_version() {
            return ToolVersion {
                name: tool.to_string(),
                version: Some(version),
                latest_version: None,
                managed_by: Some(claude_desktop::MANAGER),
                desktop_app_detected: true,
                error: None,
                installed_but_broken: false,
                env_type,
                wsl_distro,
                update_blocked_by_node: None,
            };
        }
    }
    let (local_version, local_error, installed_but_broken) = match probe {
        ShellProbe::Found(v) => (Some(v), None, false),
        ShellProbe::FoundButFailed(e) => (None, Some(e), true),
        // A tool that is simply not installed carries no error: the version column already shows "not
        // installed", and one more line with the reason in English would repeat it. Other causes, such as an
        // invalid WSL shell argument or a failed execution, are still reported as usual.
        ShellProbe::NotFound(e) if e.ends_with(NOT_INSTALLED) => (None, None, false),
        ShellProbe::NotFound(e) => (None, Some(e), false),
    };

    #[cfg(windows)]
    let desktop_app_detected = local_version.is_none()
        && !installed_but_broken
        && match tool {
            "claude" => claude_desktop::desktop_is_registered(),
            "gemini" | "agy" => google_desktop::is_installed(tool),
            _ => false,
        };
    #[cfg(not(windows))]
    let desktop_app_detected = false;

    if local_only {
        return ToolVersion {
            name: tool.to_string(),
            version: local_version,
            latest_version: None,
            managed_by: None,
            desktop_app_detected,
            error: local_error,
            installed_but_broken,
            env_type,
            wsl_distro,
            update_blocked_by_node: None,
        };
    }

    let client = shoal_base::http_client::get();
    // 2. Get the latest remote version. For an npm tool whose local version is ahead of latest, the
    //    prerelease channels are checked as well; see fetch_npm_latest_for_tool / npm_prerelease_tags.
    let local = local_version.as_deref();
    let latest_version = match tool {
        "claude" => {
            fetch_npm_latest_for_tool(&client, "@anthropic-ai/claude-code", tool, local).await
        }
        "codex" => fetch_npm_latest_for_tool(&client, "@openai/codex", tool, local).await,
        "gemini" => fetch_npm_latest_for_tool(&client, "@google/gemini-cli", tool, local).await,
        "grok" => fetch_npm_latest_for_tool(&client, "@xai-official/grok", tool, local).await,
        "opencode" => {
            if let Some(version) =
                fetch_npm_latest_for_tool(&client, "opencode-ai", tool, local).await
            {
                Some(version)
            } else {
                fetch_github_latest_version(&client, "anomalyco/opencode").await
            }
        }
        "openclaw" => fetch_npm_latest_for_tool(&client, "openclaw", tool, local).await,
        "hermes" => fetch_hermes_latest_version(&client, local).await,
        "pi" => {
            fetch_npm_latest_for_tool(&client, "@earendil-works/pi-coding-agent", tool, local).await
        }
        "mcode" => fetch_npm_latest_for_tool(&client, "@minimax-ai/code", tool, local).await,
        "kimi" => fetch_npm_latest_for_tool(&client, "@moonshot-ai/kimi-code", tool, local).await,
        "dsh" => fetch_npm_latest_for_tool(&client, "@deepseek-ai/dsh", tool, local).await,
        "agy" => fetch_agy_latest_version(&client).await,
        "omp" => fetch_npm_latest_for_tool(&client, "@oh-my-pi/pi-coding-agent", tool, local).await,
        "copilot" => fetch_npm_latest_for_tool(&client, "@github/copilot", tool, local).await,
        "qwen" => fetch_npm_latest_for_tool(&client, "@qwen-code/qwen-code", tool, local).await,
        // Cursor publishes no list of its CLI's versions, so none is known to be newer than the one installed.
        _ => None,
    };

    // 3. When there is a newer version, check whether the Node it requires matches the Node this installation
    //    uses.
    let update_blocked_by_node = match (local, latest_version.as_deref()) {
        (Some(local), Some(latest))
            if compare_semver(local, latest) == Some(std::cmp::Ordering::Less) =>
        {
            tool_node_requirement::update_node_gap(&client, tool, latest).await
        }
        _ => None,
    };

    ToolVersion {
        name: tool.to_string(),
        version: local_version,
        latest_version,
        managed_by: None,
        desktop_app_detected,
        error: local_error,
        installed_but_broken,
        env_type,
        wsl_distro,
        update_blocked_by_node,
    }
}

/// Returns the tool's prerelease channel tags on npm (earlier ones take priority). They are checked only when
/// the local version is already strictly ahead of `latest`, so that a user who chose an early channel (for
/// example Claude Code's `next`) sees a "latest version" aligned with that channel, while a user on the
/// stable channel is never exposed to a prerelease. An empty slice means the tool looks at `latest` only,
/// with no extra check.
///
/// Why this does not cover all tools generically: the prerelease tag names differ from vendor to vendor
/// (codex=alpha/beta/native, gemini=nightly/preview, openclaw=alpha/beta), codex's beta/native are
/// timestamp-style `0.1.x` versions, and gemini has a `false` tag published by mistake. The version
/// comparison in `pick_latest_version` would block these dirty values, but the maintenance cost and the risk
/// of false reports are not worth it, so for now it is enabled for Claude Code only.
fn npm_prerelease_tags(tool: &str) -> &'static [&'static str] {
    match tool {
        "claude" => &["next"],
        _ => &[],
    }
}

/// Parses "2.1.156" / "2.1.156-beta.1" into (the three core numbers, the prerelease segments). Returns None
/// when it cannot be parsed. Its semantics mirror parseVersion in the front end's `src/lib/version.ts` (one
/// implementation in each language). patch is a u64 so that codex's timestamp-style version `0.1.2505172116`
/// fits without overflow.
fn parse_semver(v: &str) -> Option<([u64; 3], Vec<String>)> {
    let v = v.trim();
    // When the `+local` segment has the shape of a development build (git describe `238.g<sha>`, or a
    // development channel marker such as canary / nightly / dev; for example the `0.22.1+238.g<sha>` that
    // Hermes main/canary reports about itself), the version number may be lower than the latest release while
    // the content is newer, so it cannot be compared with a release. Return None, and the caller handles that
    // conservatively. Ordinary semver build metadata (such as `1.0.0+linux.1`) is ignored as the semver spec
    // says, and the comparison goes on as usual.
    if let Some((_, local)) = v.split_once('+') {
        if is_dev_local(local) {
            return None;
        }
    }
    let core_and_pre = v.split('+').next().unwrap_or("");
    let (core, pre) = match core_and_pre.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (core_and_pre, None),
    };
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None; // More than three parts: invalid.
    }
    let pre_segments = pre
        .map(|p| p.split('.').map(|s| s.to_string()).collect())
        .unwrap_or_default();
    Some(([major, minor, patch], pre_segments))
}

/// Matches the development-build shapes of a local version segment: git describe (`238.g<sha>`) or a common
/// development channel marker (canary / nightly / dev / dirty / snapshot). Ordinary semver build metadata
/// (such as `linux.1`) does not match. Its semantics mirror DEV_LOCAL_RE in the front end's
/// `src/lib/version.ts`.
static DEV_LOCAL_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)^\d+\.g[0-9a-f]{4,}|(^|\.)(canary|nightly|dev|dirty|snapshot)(\.|$)")
        .expect("Invalid dev-local regex")
});

fn is_dev_local(local: &str) -> bool {
    DEV_LOCAL_RE.is_match(local)
}

/// Compares two version numbers by the semver rules: the three core numbers come first; when the cores are
/// equal, a version with a prerelease is lower than one without; the prerelease segments are compared one by
/// one, numeric segments by value, a numeric segment lower than a non-numeric one, non-numeric segments by
/// ASCII order, and with a common prefix the one with more segments is higher. Returns None when either
/// cannot be parsed, and the caller handles that conservatively.
fn compare_semver(a: &str, b: &str) -> Option<std::cmp::Ordering> {
    use std::cmp::Ordering;
    let (ac, ap) = parse_semver(a)?;
    let (bc, bp) = parse_semver(b)?;
    for i in 0..3 {
        match ac[i].cmp(&bc[i]) {
            Ordering::Equal => continue,
            other => return Some(other),
        }
    }
    match (ap.is_empty(), bp.is_empty()) {
        (true, true) => return Some(Ordering::Equal),
        (true, false) => return Some(Ordering::Greater),
        (false, true) => return Some(Ordering::Less),
        (false, false) => {}
    }
    for (x, y) in ap.iter().zip(bp.iter()) {
        let ord = match (x.parse::<u64>(), y.parse::<u64>()) {
            (Ok(xv), Ok(yv)) => xv.cmp(&yv),
            (Ok(_), Err(_)) => Ordering::Less, // numeric segment < non-numeric segment
            (Err(_), Ok(_)) => Ordering::Greater,
            (Err(_), Err(_)) => x.as_str().cmp(y.as_str()),
        };
        if ord != Ordering::Equal {
            return Some(ord);
        }
    }
    Some(ap.len().cmp(&bp.len()))
}

/// Picks the "latest version" to display from the full dist-tags obtained in a single registry request.
///
/// Rule: the default is simply `latest`. Only when the local version is already strictly ahead of `latest`
/// (the user chose an early channel) are the versions that `prerelease_tags` point to brought into the
/// comparison, and the highest one that can be parsed and is above `latest` is taken. A dirty tag that cannot
/// be parsed or is not above latest is never picked.
fn pick_latest_version(
    dist_tags: &serde_json::Map<String, serde_json::Value>,
    prerelease_tags: &[&str],
    local_version: Option<&str>,
) -> Option<String> {
    use std::cmp::Ordering;
    let latest = dist_tags.get("latest").and_then(|v| v.as_str())?;

    // Whether the local version is strictly ahead of latest. If either cannot be parsed, treat it
    // conservatively as not ahead (look at latest only).
    let local_ahead = local_version
        .and_then(|local| compare_semver(local, latest))
        .map(|ord| ord == Ordering::Greater)
        .unwrap_or(false);
    if prerelease_tags.is_empty() || !local_ahead {
        return Some(latest.to_string());
    }

    let mut best = latest.to_string();
    for tag in prerelease_tags {
        if let Some(candidate) = dist_tags.get(*tag).and_then(|v| v.as_str()) {
            if compare_semver(candidate, &best) == Some(Ordering::Greater) {
                best = candidate.to_string();
            }
        }
    }
    Some(best)
}

/// Returns the URL of the dedicated dist-tags endpoint of an npm package.
///
/// The response body of this endpoint is the dist-tags object itself (tens to a few thousand bytes), whereas
/// `/{package}` returns the full packument with the metadata of every past version. For packages that release
/// often, such as codex / opencode / openclaw, the packument is already over 10 MB, for some over 20 MB, so
/// one refresh downloaded tens of MB (#7339). The `/` of a scoped package name is escaped as `%2f`, following
/// the registry's convention.
fn npm_dist_tags_url(package: &str) -> String {
    format!(
        "https://registry.npmjs.org/-/package/{}/dist-tags",
        package.replace('/', "%2f")
    )
}

/// Fetches the full dist-tags of an npm package (a single request contains latest/next/beta/...).
///
/// Like the GitHub and PyPI sources, the request is given `LATEST_PROBE_TIMEOUT`: when nothing can be fetched
/// it returns None and the caller shows "unknown", instead of inheriting the global client's 600s total
/// timeout and leaving the card "loading" all that time. When the package does not exist, the endpoint
/// returns 404 with a JSON string body, which fails to parse as a Map and likewise ends in None.
async fn fetch_npm_dist_tags(
    client: &reqwest::Client,
    package: &str,
) -> Option<serde_json::Map<String, serde_json::Value>> {
    let resp = client
        .get(npm_dist_tags_url(package))
        .timeout(LATEST_PROBE_TIMEOUT)
        .send()
        .await
        .ok()?;
    resp.json::<serde_json::Map<String, serde_json::Value>>()
        .await
        .ok()
}

/// Looks up the "latest version" to display for an npm tool: it takes `latest` and, when the local version is
/// ahead, also checks the tool's prerelease channels (see `npm_prerelease_tags`). It reuses the same registry
/// response and makes no extra request.
async fn fetch_npm_latest_for_tool(
    client: &reqwest::Client,
    package: &str,
    tool: &str,
    local_version: Option<&str>,
) -> Option<String> {
    let dist_tags = fetch_npm_dist_tags(client, package).await?;
    pick_latest_version(&dist_tags, npm_prerelease_tags(tool), local_version)
}

/// The per-request timeout of version probe requests. The global client is meant for proxy forwarding (600s
/// total timeout / 30s connect). If the latest probe inherited that, the Hermes card and the "Refresh /
/// Upgrade all" buttons would keep waiting whenever api.github.com / pypi.org is blocked or hangs after the
/// handshake. A probe that gets nothing only has to fall back to the next source or show unknown.
const LATEST_PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

/// Fetches the latest Antigravity CLI version from the release manifest that its installer and its
/// self-update share: the `version` of `manifests/<platform>.json`.
async fn fetch_agy_latest_version(client: &reqwest::Client) -> Option<String> {
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        "linux" => "linux",
        "windows" => "windows",
        _ => return None,
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "amd64",
        "aarch64" => "arm64",
        _ => return None,
    };
    let url = format!(
        "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/{os}_{arch}.json"
    );
    let resp = client
        .get(&url)
        .timeout(LATEST_PROBE_TIMEOUT)
        .send()
        .await
        .ok()?
        .error_for_status()
        .ok()?;
    let json = resp.json::<serde_json::Value>().await.ok()?;
    json.get("version")
        .and_then(|v| v.as_str())
        .and_then(release_display_version)
}

async fn fetch_github_latest_version(client: &reqwest::Client, repo: &str) -> Option<String> {
    let url = format!("https://api.github.com/repos/{repo}/releases/latest");
    let resp = client
        .get(&url)
        .header("User-Agent", "shoal-workbench")
        .header("Accept", "application/vnd.github+json")
        .timeout(LATEST_PROBE_TIMEOUT)
        .send()
        .await
        .ok()?;
    let json = resp.json::<serde_json::Value>().await.ok()?;
    github_release_version_from_json(&json)
}

/// Extracts the version number to display from the JSON of a GitHub latest release.
///
/// It prefers the number in the release `name` that parses as a semantic version, and only then takes
/// `tag_name` (with the `v` prefix removed): Hermes tags are calendar-style (`v2026.8.31`), and the semantic
/// version the CLI reports about itself, `0.21.0`, appears only in the name
/// ("Hermes Agent v0.21.0 (v2026.8.31)"). Both paths are filtered by `release_display_version`. If a
/// calendar-style number were taken as the version number, the front end's three-part parse would succeed
/// (2026 > 0) and report "update available" forever, and pressing upgrade would leave the version unchanged
/// and raise a false "version unchanged" report on top. When no semantic version can be found, it is better
/// to return None and let the caller fall back to another source. A rate-limited response (a 403 whose JSON
/// has only message) likewise ends in None.
fn github_release_version_from_json(json: &serde_json::Value) -> Option<String> {
    let from_name = json
        .get("name")
        .and_then(|v| v.as_str())
        .and_then(|name| release_display_version(&extract_version(name)));
    from_name.or_else(|| {
        json.get("tag_name")
            .and_then(|v| v.as_str())
            .and_then(|tag| release_display_version(tag.strip_prefix('v').unwrap_or(tag)))
    })
}

/// Accepts as a display version only a string that parses as a semantic version and whose first number does
/// not look like a year (< 1000).
fn release_display_version(candidate: &str) -> Option<String> {
    match parse_semver(candidate) {
        Some(([major, ..], _)) if major < 1000 => Some(candidate.to_string()),
        _ => None,
    }
}

/// Drops the latest version given by a fallback source (returns None) when the local version is already
/// strictly ahead of it: showing a "latest version" older than the current one would only reproduce the
/// "latest < current" contradiction that users reported. When either side cannot be parsed, it is treated
/// conservatively as not ahead and shown as usual.
fn drop_latest_behind_local(latest: Option<String>, local_version: Option<&str>) -> Option<String> {
    let latest = latest?;
    let local_leads = local_version
        .and_then(|local| compare_semver(local, &latest))
        .is_some_and(|ord| ord == std::cmp::Ordering::Greater);
    (!local_leads).then_some(latest)
}

/// Fetches the "latest version" of Hermes: GitHub Releases first, PyPI as the fallback.
///
/// Shoal Workbench installs/upgrades Hermes through the official install.sh (`git clone` of the main branch)
/// and `hermes update` (`git pull`), and nothing in that chain involves PyPI. Meanwhile `hermes-agent` on
/// PyPI has not been updated since 0.19.0 (2026-07-20), and upstream publishes only on GitHub Releases
/// (#6475 / #6618 / #7033: the "latest version" stayed at 0.19.0 for a long time, older than the current
/// one, and the upgrade button did not appear). It falls back to PyPI only when GitHub is unreachable or
/// rate-limited, and that value is not shown when the local version is already ahead of it; showing unknown
/// is better.
async fn fetch_hermes_latest_version(
    client: &reqwest::Client,
    local_version: Option<&str>,
) -> Option<String> {
    if let Some(version) = fetch_github_latest_version(client, "NousResearch/hermes-agent").await {
        return Some(version);
    }
    let pypi = fetch_pypi_latest_version(client, "hermes-agent").await;
    drop_latest_behind_local(pypi, local_version)
}

/// Helper function to fetch latest version from PyPI
async fn fetch_pypi_latest_version(client: &reqwest::Client, package: &str) -> Option<String> {
    let url = format!("https://pypi.org/pypi/{package}/json");
    match client.get(&url).timeout(LATEST_PROBE_TIMEOUT).send().await {
        Ok(resp) => {
            if let Ok(json) = resp.json::<serde_json::Value>().await {
                json.get("info")
                    .and_then(|info| info.get("version"))
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            } else {
                None
            }
        }
        Err(_) => None,
    }
}

/// The precompiled regular expression for version numbers. The trailing `(\+[\w.-]+)?` keeps the PEP 440
/// local version segment (git describe style, such as the Hermes main/canary development build
/// `0.22.1+238.g<sha>`), so that the front end can recognize a development build from it and does not
/// misreport "a lower version number but newer content" as "a new version is available".
static VERSION_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"\d+\.\d+\.\d+(-[\w.]+)?(\+[\w.-]+)?").expect("Invalid version regex")
});

/// The sentinel that the WSL version probe payload prints first. Everything the startup files of the user's
/// shell print (Ubuntu's update-motd, the sudo hint of `/etc/bash.bashrc`, nvm's `Using Node vX.Y.Z` and so
/// on) comes before it, and parsing looks only at what follows it (#7347).
#[cfg_attr(not(windows), allow(dead_code))]
const VERSION_PROBE_SENTINEL: &str = "__SHOAL_WORKBENCH_VERSION__";

/// Builds the command that the version probe hands to the user's shell: print the sentinel first, then run
/// `--version`. It contains no single quote, so it can be embedded directly in an outer `'...'`.
#[cfg_attr(not(windows), allow(dead_code))]
fn version_probe_payload(tool: &str) -> String {
    format!("echo {VERSION_PROBE_SENTINEL}; {tool} --version")
}

/// The flags tried in order when no shell is specified for WSL: interactive initialization first (nvm and the
/// like are set up in rc files). The uninstall probe (`tool_uninstall`) picks the flag in the same order;
/// otherwise the two sides could resolve to different installations.
#[cfg(any(target_os = "windows", test))]
const WSL_AUTO_SHELL_FLAGS: [&str; 3] = ["-lic", "-lc", "-c"];

/// Builds the version check command used when no shell is specified for WSL (an outer `sh -c` runs it): it
/// retries in `$SHELL` with each of `WSL_AUTO_SHELL_FLAGS` in turn, or uses only the `flag` that the caller
/// has already validated.
#[cfg(any(target_os = "windows", test))]
fn wsl_auto_shell_command(payload: &str, flag: Option<&str>) -> String {
    let flags = flag.map_or(WSL_AUTO_SHELL_FLAGS.to_vec(), |flag| vec![flag]);
    let last = flags.len() - 1;
    flags
        .iter()
        .enumerate()
        .map(|(i, flag)| {
            // Only the last attempt keeps stderr, for the error that is shown.
            let quiet = if i < last { " 2>/dev/null" } else { "" };
            format!("\"${{SHELL:-sh}}\" {flag} '{payload}'{quiet}")
        })
        .collect::<Vec<_>>()
        .join(" || ")
}

/// Returns the output after the last occurrence of the sentinel.
///
/// The last occurrence is taken because the fallback chain `-lic || -lc || -c` prints the sentinel several
/// times when it retries after a failure. It searches for a substring, not for a whole line, because an OSC
/// sequence may have no newline and stick directly in front of the sentinel. When the sentinel is not found
/// (the shell failed before it ran the payload), the output is returned as it is, which keeps the earlier
/// behavior.
#[cfg_attr(not(windows), allow(dead_code))]
fn after_version_sentinel(output: &str) -> &str {
    match output.rfind(VERSION_PROBE_SENTINEL) {
        Some(i) => output[i + VERSION_PROBE_SENTINEL.len()..].trim(),
        None => output,
    }
}

/// Tells whether the shell output means that the command was not found. Only the fixed formats of the shells
/// are accepted, so that an error of the tool itself such as `module not found` is not taken for "not
/// installed": bash/zsh `command not found`, dash/sh `<tool>: not found`, fish `Unknown command`.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn is_shell_command_missing(err: &str, tool: &str) -> bool {
    err.contains("command not found")
        || err.contains(&format!("{tool}: not found"))
        || err.contains("Unknown command")
}

/// Extracts the bare version number from version output.
fn extract_version(raw: &str) -> String {
    VERSION_RE
        .find(raw)
        .map(|m| m.as_str().to_string())
        .unwrap_or_else(|| raw.to_string())
}

/// The one error text used when a tool is not installed; the WSL code path also puts the
/// `[WSL:{distro}] ` prefix in front of it.
const NOT_INSTALLED: &str = "not installed or not executable";

/// Returns the diagnostic for a located executable whose `--version` printed nothing at all. The file is
/// there and no version can be read, which is "installed but cannot run": the list of installation locations
/// still lists it, so if this reported "not installed", the same row would be in the "installed" group and
/// also show "not installed" and an install button.
fn silent_version_probe_detail(status: std::process::ExitStatus) -> String {
    match status.code() {
        Some(0) => "`--version` printed nothing".to_string(),
        Some(code) => format!("`--version` exited with code {code} and printed nothing"),
        None => "`--version` was terminated and printed nothing".to_string(),
    }
}

/// Returns the diagnostic for a located executable that failed to launch (the file is corrupt, security
/// software blocked it, it is not a valid program, and so on).
fn launch_failure_detail(tool_path: &Path, err: &std::io::Error) -> String {
    format!("failed to launch {}: {err}", tool_path.display())
}

/// The three-state result of a CLI version probe. It unifies what the probes return across platforms
/// (`try_get_version` / `try_get_version_wsl` / `scan_cli_version`) and so gives `ToolVersion` a structured
/// `installed_but_broken` signal, so that the front end does not have to infer the meaning by matching error
/// text.
///
/// The key distinction is between "not installed" and "installed, but `--version` itself exited with an
/// error" (for example the tool requires a newer Node version). The latter must be reported as it is,
/// without fetching an older copy from elsewhere to cover it; otherwise "upgraded to a new version that
/// cannot run" is hidden by the old copy and shows up as "the upgrade succeeded but the version number did
/// not change".
enum ShellProbe {
    /// The version number was obtained.
    Found(String),
    /// The executable exists, but `--version` exited non-zero (carries a diagnostic, such as the last few
    /// lines of stderr).
    FoundButFailed(String),
    /// The command was not found (carries a descriptive message for the UI to show).
    NotFound(String),
}

/// Probes the version on non-Windows platforms by running `{tool} --version` in the user's shell.
///
/// Windows does not take this path: `cmd /C {tool}` can trigger an App Execution Alias / a protocol handler
/// by mistake (this once got the whole Windows version disabled). There, `scan_cli_version` runs only real
/// executables that have already been located.
#[cfg(not(target_os = "windows"))]
fn try_get_version(tool: &str) -> ShellProbe {
    use std::process::{Command, Stdio};

    let output = {
        let shell = std::env::var("SHELL")
            .ok()
            .filter(|s| is_valid_shell(s))
            .unwrap_or_else(|| "sh".to_string());
        let flag = default_flag_for_shell(&shell);
        let mut cmd = Command::new(shell);
        cmd.arg(flag)
            .arg(format!("{tool} --version"))
            // Same as `resolve_path_default`: an interactive shell (-lic) must not read the inherited stdin,
            // and must not be stopped by SIGTTIN for holding the controlling terminal (when started from a
            // terminal, that freezes the whole app).
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        isolate_child_process_group(&mut cmd);
        cmd.spawn().map_err(|e| e.to_string()).and_then(|child| {
            wait_child_output(
                child,
                CommandDeadline::from_timeout(Some(INSTALL_PROBE_TIMEOUT)),
            )
        })
    };

    match output {
        Ok(out) => {
            let stdout = decode_command_output(&out.stdout).trim().to_string();
            let stderr = decode_command_output(&out.stderr).trim().to_string();
            if out.status.success() {
                let raw = if stdout.is_empty() { &stderr } else { &stdout };
                if raw.is_empty() {
                    ShellProbe::NotFound(NOT_INSTALLED.to_string())
                } else {
                    ShellProbe::Found(extract_version(raw))
                }
            } else {
                // exit 127 = the shell cannot find the command (falling back to the search paths is safe).
                // Any other non-zero code = the command exists but --version itself exited with an error;
                // that must be reported as it is and not hidden by a fallback.
                let err = if stderr.is_empty() { stdout } else { stderr };
                if out.status.code() == Some(127) || err.is_empty() {
                    ShellProbe::NotFound(NOT_INSTALLED.to_string())
                } else {
                    ShellProbe::FoundButFailed(last_lines(err.trim(), 4))
                }
            }
        }
        Err(_) => ShellProbe::NotFound(NOT_INSTALLED.to_string()),
    }
}

/// Checks whether a WSL distro name is valid. A WSL distro name may contain only letters, digits, hyphens,
/// underscores and dots (for example `Ubuntu-22.04`).
#[cfg(target_os = "windows")]
fn is_valid_wsl_distro_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
}

/// Validate that the given shell flag is one of the allowed flags.
#[cfg(target_os = "windows")]
fn is_valid_shell_flag(flag: &str) -> bool {
    matches!(flag, "-c" | "-lc" | "-lic")
}

#[cfg(target_os = "windows")]
fn try_get_version_wsl(
    tool: &str,
    distro: &str,
    force_shell: Option<&str>,
    force_shell_flag: Option<&str>,
) -> ShellProbe {
    use std::process::Command;

    // Defensive assertion: tool can only be one of the predefined values.
    debug_assert!(VALID_TOOLS.contains(&tool), "unexpected tool name: {tool}");

    // Validate the distro name to prevent command injection.
    if !is_valid_wsl_distro_name(distro) {
        return ShellProbe::NotFound(format!("[WSL:{distro}] invalid distro name"));
    }

    // Build the shell script that does the check.
    let (shell, flag, cmd) = if let Some(shell) = force_shell {
        // Defensive validation: never allow an arbitrary executable name here.
        if !is_valid_shell(shell) {
            return ShellProbe::NotFound(format!("[WSL:{distro}] invalid shell: {shell}"));
        }
        let shell = shell.rsplit('/').next().unwrap_or(shell);
        let flag = if let Some(flag) = force_shell_flag {
            if !is_valid_shell_flag(flag) {
                return ShellProbe::NotFound(format!("[WSL:{distro}] invalid shell flag: {flag}"));
            }
            flag
        } else {
            default_flag_for_shell(shell)
        };

        (shell.to_string(), flag, version_probe_payload(tool))
    } else {
        if let Some(flag) = force_shell_flag {
            if !is_valid_shell_flag(flag) {
                return ShellProbe::NotFound(format!("[WSL:{distro}] invalid shell flag: {flag}"));
            }
        }
        let cmd = wsl_auto_shell_command(&version_probe_payload(tool), force_shell_flag);

        ("sh".to_string(), "-c", cmd)
    };

    let output = Command::new("wsl.exe")
        .args(["-d", distro, "--", &shell, flag, &cmd])
        .creation_flags(CREATE_NO_WINDOW)
        .output();

    match output {
        Ok(out) => {
            let stdout = decode_command_output(&out.stdout).trim().to_string();
            let stderr = decode_command_output(&out.stderr).trim().to_string();
            // The output of the startup files all comes before the sentinel; look only at what follows it
            // (#7347).
            let payload_out = after_version_sentinel(&stdout).to_string();
            if out.status.success() {
                let raw = if payload_out.is_empty() {
                    &stderr
                } else {
                    &payload_out
                };
                if raw.is_empty() {
                    ShellProbe::NotFound(format!("[WSL:{distro}] {NOT_INSTALLED}"))
                } else {
                    ShellProbe::Found(extract_version(raw))
                }
            } else {
                let err = if stderr.is_empty() {
                    payload_out
                } else {
                    stderr
                };
                // The exit code that wsl.exe passes through is not always reliable, so "not installed" is
                // recognized by exit 127 and also, as a backstop, by the shell's "command not found" text.
                // Every other non-zero exit is treated as "installed, but --version failed".
                let not_found = err.is_empty()
                    || out.status.code() == Some(127)
                    || is_shell_command_missing(&err, tool);
                if not_found {
                    ShellProbe::NotFound(format!("[WSL:{distro}] {NOT_INSTALLED}"))
                } else {
                    ShellProbe::FoundButFailed(format!(
                        "[WSL:{distro}] {}",
                        last_lines(err.trim(), 4)
                    ))
                }
            }
        }
        Err(e) => ShellProbe::NotFound(format!("[WSL:{distro}] exec failed: {e}")),
    }
}

/// The WSL version check stub for non-Windows platforms. Note: this function is never actually called,
/// because `wsl_distro_from_path` always returns None on non-Windows platforms. It is kept so that the API
/// stays consistent and a future refactor does not miss it.
#[cfg(not(target_os = "windows"))]
fn try_get_version_wsl(
    _tool: &str,
    _distro: &str,
    _force_shell: Option<&str>,
    _force_shell_flag: Option<&str>,
) -> ShellProbe {
    ShellProbe::NotFound("WSL check not supported on this platform".to_string())
}

/// Tells whether `.CMD` comes before `.EXE` in PATHEXT. When PATHEXT is not set or contains neither, the
/// Windows default applies (`.EXE` first).
#[cfg(any(target_os = "windows", test))]
fn pathext_prefers_cmd_over_exe(pathext: Option<&str>) -> bool {
    let Some(pathext) = pathext else {
        return false;
    };
    let position = |ext: &str| {
        pathext
            .split(';')
            .map(str::trim)
            .position(|entry| entry.eq_ignore_ascii_case(ext))
    };
    match (position(".cmd"), position(".exe")) {
        (Some(cmd), Some(exe)) => cmd < exe,
        (Some(_), None) => true,
        _ => false,
    }
}

/// Tells whether a sibling with the other extension shadows `path`. When `<tool>.cmd` and `<tool>.exe` both
/// exist in the same directory, typing `<tool>` on the command line resolves to only one of them, by PATHEXT
/// order, and the other is shadowed. Callers use this only for an entry known to be a leftover of the same
/// installation (the old `hermes.cmd` left behind after Hermes switched to an `.exe` launcher, #8839).
#[cfg(any(target_os = "windows", test))]
fn shadowed_by_pathext_sibling(path: &Path, pathext: Option<&str>) -> bool {
    let Some(ext) = path.extension().and_then(|ext| ext.to_str()) else {
        return false;
    };
    let cmd_first = pathext_prefers_cmd_over_exe(pathext);
    let shadowing_ext = if ext.eq_ignore_ascii_case("cmd") && !cmd_first {
        "exe"
    } else if ext.eq_ignore_ascii_case("exe") && cmd_first {
        "cmd"
    } else {
        return false;
    };
    path.with_extension(shadowing_ext).is_file()
}

/// Prepend a candidate directory without converting the existing PATH to
/// UTF-8. Unix permits arbitrary non-NUL bytes in environment values; keeping
/// this as an `OsString` ensures one non-Unicode segment cannot discard or
/// corrupt every other interpreter directory needed by an npm/python shim.
#[cfg(not(target_os = "windows"))]
fn prepend_search_dir_to_path(dir: &Path, current_path: &std::ffi::OsStr) -> std::ffi::OsString {
    let mut path = dir.as_os_str().to_os_string();
    if !current_path.is_empty() {
        path.push(":");
        path.push(current_path);
    }
    path
}

#[cfg(target_os = "windows")]
fn is_windows_command_script(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"))
        .unwrap_or(false)
}

/// Convert a canonicalized Windows path back to the form accepted by shell
/// commands. `std::fs::canonicalize` prefixes local paths with `\\?\` (and UNC
/// paths with `\\?\UNC\`), but `cmd.exe` cannot `call` a batch file through
/// those verbatim paths and reports "The system cannot find the path
/// specified." Direct Win32 executable launches accept the prefix; batch
/// scripts do not.
#[cfg(target_os = "windows")]
fn windows_shell_compatible_path(path: &Path) -> std::path::PathBuf {
    let raw = path.to_string_lossy();
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        std::path::PathBuf::from(format!(r"\\{unc}"))
    } else if let Some(local) = raw.strip_prefix(r"\\?\") {
        std::path::PathBuf::from(local)
    } else {
        path.to_path_buf()
    }
}

#[cfg(target_os = "windows")]
fn build_windows_tool_command(
    tool_path: &Path,
    args: &[&str],
    new_path: &str,
) -> std::process::Command {
    use std::process::Command;

    if is_windows_command_script(tool_path) {
        // `resolve_path_default` returns a canonical path so callers can
        // compare installation identities. Canonical Windows paths carry a
        // `\\?\` prefix, which `cmd /C call` rejects for batch files. Normalize
        // only at this shell boundary and keep the canonical identity intact
        // everywhere else.
        let shell_path = windows_shell_compatible_path(tool_path);
        let path = shell_path.to_string_lossy();
        let args = args
            .iter()
            .map(|arg| windows_cmd_double_quote_arg(arg))
            .collect::<Vec<_>>()
            .join(" ");
        let command = format!(
            "call {}{}",
            win_quote_path_for_batch(&path),
            if args.is_empty() {
                String::new()
            } else {
                format!(" {args}")
            }
        );
        let mut cmd = Command::new("cmd");
        cmd.args(["/D", "/S", "/C"])
            .raw_arg(&command)
            .env("PATH", new_path)
            .creation_flags(CREATE_NO_WINDOW);
        return cmd;
    }

    let mut cmd = Command::new(tool_path);
    cmd.args(args)
        .env("PATH", new_path)
        .creation_flags(CREATE_NO_WINDOW);
    cmd
}

#[cfg(target_os = "windows")]
fn run_windows_tool_command(
    tool_path: &Path,
    args: &[&str],
    new_path: &str,
) -> std::io::Result<std::process::Output> {
    build_windows_tool_command(tool_path, args, new_path).output()
}

#[cfg(target_os = "windows")]
fn run_windows_tool_version_command(
    tool_path: &Path,
    new_path: &str,
) -> std::io::Result<std::process::Output> {
    run_windows_tool_command(tool_path, &["--version"], new_path)
}

/// Probe the version of the PATH-default entry on Windows. Uses
/// `resolve_path_default` (which merges the registry PATH and filters out
/// App Execution Aliases) to get the executable the user actually runs, then
/// runs `--version` on it. Consumed by `get_single_tool_version_impl` before
/// the directory scan, so the displayed version matches what `tool` resolves
/// to in a terminal (#4701).
///
/// Returns `NotFound` when no entry is resolved on PATH, or the resolved entry
/// fails to launch (the caller falls back to `scan_cli_version` over the
/// hardcoded/registry dirs, which still reports it as broken when nothing else
/// runs); `FoundButFailed` when an entry ran but no version came out of it —
/// it exited non-zero or printed nothing (installed but not runnable).
/// That is reported as-is without falling back, so an old
/// install elsewhere cannot mask a broken default.
#[cfg(target_os = "windows")]
fn probe_path_default_version(tool: &str) -> ShellProbe {
    let path_default = match resolve_path_default(tool, None) {
        Ok(Some(p)) => p,
        _ => return ShellProbe::NotFound(NOT_INSTALLED.to_string()),
    };
    let current_path = effective_path_string();
    match run_windows_tool_version_command(&path_default, &current_path) {
        Ok(out) => {
            let stdout = decode_command_output(&out.stdout).trim().to_string();
            let stderr = decode_command_output(&out.stderr).trim().to_string();
            if out.status.success() {
                let raw = if stdout.is_empty() { &stderr } else { &stdout };
                if raw.is_empty() {
                    ShellProbe::FoundButFailed(silent_version_probe_detail(out.status))
                } else {
                    ShellProbe::Found(extract_version(raw))
                }
            } else {
                let err = if stderr.is_empty() { stdout } else { stderr };
                if err.is_empty() {
                    ShellProbe::FoundButFailed(silent_version_probe_detail(out.status))
                } else {
                    ShellProbe::FoundButFailed(last_lines(err.trim(), 4))
                }
            }
        }
        // A launch failure does not prove a broken install: `where` also lists the extensionless sh shim
        // that npm leaves behind, and with no .cmd in the same directory that shim can come first, while
        // a terminal skips it and runs the next match. Leave the verdict to the directory scan: if
        // another location runs, that one wins, and if none runs the scan still reports "installed but
        // cannot run".
        Err(_) => ShellProbe::NotFound(NOT_INSTALLED.to_string()),
    }
}

/// Scans the common install locations for a CLI. This is the single-probe fallback used when the command
/// is not found on PATH.
fn scan_cli_version(tool: &str) -> ShellProbe {
    scan_cli_version_in(tool, &build_tool_search_paths(tool))
}

fn scan_cli_version_in(tool: &str, search_paths: &[std::path::PathBuf]) -> ShellProbe {
    #[cfg(not(target_os = "windows"))]
    use std::process::Command;

    #[cfg(target_os = "windows")]
    let current_path = effective_path_string();
    #[cfg(not(target_os = "windows"))]
    let current_path = effective_path_os().unwrap_or_default();

    // First diagnostic from an executable that exists but whose `--version` exits non-zero. The typical
    // case is a tool that is installed but cannot run in the current environment (openclaw requires
    // Node v22.19+, for example). This is far more useful than a generic "not installed", so it is
    // returned when the loop ends without a version.
    let mut exec_diagnostic: Option<String> = None;
    // First diagnostic from a file that exists but fails to launch or prints nothing. It is used only
    // when there is no more specific error: a file that exists does not count as not installed (the
    // list of install locations shows it too).
    let mut silent_diagnostic: Option<String> = None;

    for path in search_paths {
        #[cfg(target_os = "windows")]
        let new_path = format!("{};{}", path.display(), current_path);

        #[cfg(not(target_os = "windows"))]
        let new_path = prepend_search_dir_to_path(path, &current_path);

        for tool_path in tool_executable_candidates(tool, path) {
            // Files only: a directory named like the tool is not an install, and its launch failure
            // would otherwise be reported as "installed but cannot run".
            if !tool_path.is_file() {
                continue;
            }

            #[cfg(target_os = "windows")]
            let output = run_windows_tool_version_command(&tool_path, &new_path);

            #[cfg(not(target_os = "windows"))]
            let output = {
                Command::new(&tool_path)
                    .arg("--version")
                    .env("PATH", &new_path)
                    .output()
            };

            let out = match output {
                Ok(out) => out,
                Err(e) => {
                    silent_diagnostic.get_or_insert_with(|| launch_failure_detail(&tool_path, &e));
                    continue;
                }
            };
            let stdout = decode_command_output(&out.stdout).trim().to_string();
            let stderr = decode_command_output(&out.stderr).trim().to_string();
            if out.status.success() {
                let raw = if stdout.is_empty() { &stderr } else { &stdout };
                if !raw.is_empty() {
                    return ShellProbe::Found(extract_version(raw));
                }
                silent_diagnostic.get_or_insert_with(|| silent_version_probe_detail(out.status));
            } else {
                let detail = if stderr.is_empty() { stdout } else { stderr };
                let detail = detail.trim();
                if detail.is_empty() {
                    silent_diagnostic
                        .get_or_insert_with(|| silent_version_probe_detail(out.status));
                } else if exec_diagnostic.is_none() {
                    exec_diagnostic = Some(last_lines(detail, 4));
                }
            }
        }
    }

    // A diagnostic means an executable was found but gave no version (installed but cannot run); the
    // specific error takes priority. With no diagnostic, treat the tool as not installed.
    match exec_diagnostic.or(silent_diagnostic) {
        Some(detail) => ShellProbe::FoundButFailed(detail),
        None => ShellProbe::NotFound(NOT_INSTALLED.to_string()),
    }
}

/// One installation of a tool on this system, used to diagnose conflicts between multiple installations.
/// Fields stay snake_case (like `ToolVersion`); the frontend reads them by the same names.
#[derive(Debug, serde::Serialize)]
pub struct ToolInstallation {
    /// Candidate entry path: the one the user sees on PATH and types, with symlinks unresolved.
    path: String,
    /// Version parsed from `--version` when it succeeds.
    version: Option<String>,
    /// Whether `--version` exited 0 (installed and able to run in the current environment).
    runnable: bool,
    /// Last few lines of the diagnostic output when it cannot run.
    error: Option<String>,
    /// `--version` ran to completion and exited non-zero (the command itself reported an error). A probe
    /// killed on timeout or a launch failure does not count: those only show that this probe got
    /// nothing, not that the install is broken. The Codex uninstall-and-reinstall repair trusts only
    /// this signal: if a healthy install is misjudged as broken and the reinstall then fails, the old
    /// version is already uninstalled and the user sees "not installed".
    #[serde(skip)]
    exited_with_error: bool,
    /// Install source inferred from the path prefix (nvm/homebrew/...); drives the UI badge.
    source: String,
    /// Whether this is the installation PATH resolves to: the command-line default, and the one an
    /// upgrade acts on.
    is_path_default: bool,
    /// Real path after canonicalize (for brew, `Cellar/<formula>/...`; for native claude,
    /// `~/.local/share/claude/versions/...`), which `anchored_command_from_paths` uses to decide what
    /// the install really is. `enumerate_tool_installations` already computes it once for
    /// deduplication; storing it here saves `installs_anchored_command` from canonicalizing again. That
    /// removes a redundant syscall and guarantees that enumeration and anchoring see the same real path
    /// (otherwise a symlink swapped between two canonicalize calls would anchor to a different target).
    /// `#[serde(skip)]` keeps it out of what the frontend receives.
    #[serde(skip)]
    real: std::path::PathBuf,
}

/// Infers the install source from the executable's path prefix. Pure string matching, no side effects.
/// Order matters: Homebrew's Cellar / Caskroom real paths must match before the generic rules.
fn infer_install_source(path: &Path) -> &'static str {
    let s = path
        .to_string_lossy()
        .replace('\\', "/")
        .to_ascii_lowercase();
    if s.contains("/.nvm/") {
        "nvm"
    } else if s.contains("/homebrew/") || s.contains("/cellar/") || s.contains("/caskroom/") {
        "homebrew"
    // `.volta` is the default install on macOS/Linux (`~/.volta/bin`); the `/volta/` fallback covers
    // Windows `%LOCALAPPDATA%\Volta\bin` / `%VOLTA_HOME%\bin`, which have no leading dot.
    } else if s.contains("/.volta/") || s.contains("/volta/") {
        "volta"
    } else if s.contains("fnm_multishells") {
        "fnm"
    } else if s.contains("/mise/") {
        "mise"
    } else if s.contains("/.bun/") {
        "bun"
    // pnpm global package directory: macOS usually has `~/.local/share/pnpm` (already normalized to
    // `/pnpm/`), and Windows `%LOCALAPPDATA%\pnpm` / `%PNPM_HOME%` also match `/pnpm/`.
    } else if s.contains("/pnpm/") {
        "pnpm"
    } else if s.contains("/scoop/") {
        "scoop"
    } else if s.contains("/library/python")
        || s.contains("/scripts/")
        || s.contains("/site-packages/")
    {
        "pip"
    } else {
        "system"
    }
}

/// Infers the install source of one installation: Homebrew is recognized from the canonicalized real
/// path, node managers still from the launcher.
///
/// An Intel cask's entry is `/usr/local/bin/codex`, which contains neither `/homebrew/` nor
/// `/caskroom/`; only the real path is under `/usr/local/Caskroom/...`. Looking at the launcher alone
/// would badge it as `system`. nvm/volta/fnm are classified by their shim path, so they must keep using
/// the unresolved entry.
fn infer_install_source_for_install(launcher: &Path, real: &Path) -> &'static str {
    let real_s = real
        .to_string_lossy()
        .replace('\\', "/")
        .to_ascii_lowercase();
    if real_s.contains("/cellar/") || real_s.contains("/caskroom/") {
        "homebrew"
    } else {
        infer_install_source(launcher)
    }
}

/// Merges two PATH strings: all of `primary` comes first, then the segments of `extra` not seen yet, in
/// order. Empty segments are dropped (the empty segment in `a::b` means "current directory" on POSIX
/// and must not be injected).
#[cfg(not(target_os = "windows"))]
fn merge_path_segments(primary: &str, extra: &str) -> String {
    let mut seen = std::collections::HashSet::new();
    let mut merged: Vec<&str> = Vec::new();
    for segment in primary.split(':').chain(extra.split(':')) {
        if segment.is_empty() || !seen.insert(segment) {
            continue;
        }
        merged.push(segment);
    }
    merged.join(":")
}

/// Runs a `--version` probe with a timeout (non-Windows). Unlike the bare `output()` in
/// `scan_cli_version`, stdin is explicitly null and the child goes into its own session through
/// `isolate_child_process_group`, so the whole group can be killed on timeout. `new_path` is `&OsStr`
/// and not `&str`, following the same convention as `prepend_search_dir_to_path`: non-UTF-8 PATH
/// segments must not be dropped by a lossy conversion on the way.
#[cfg(not(target_os = "windows"))]
fn run_probe_version_command(
    tool_path: &Path,
    new_path: &std::ffi::OsStr,
) -> Result<std::process::Output, String> {
    use std::process::{Command, Stdio};

    let mut cmd = Command::new(tool_path);
    cmd.arg("--version")
        .env("PATH", new_path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    isolate_child_process_group(&mut cmd);
    let child = cmd.spawn().map_err(|e| e.to_string())?;
    wait_child_output(
        child,
        CommandDeadline::from_timeout(Some(INSTALL_PROBE_TIMEOUT)),
    )
}

/// Runs a `--version` probe with a timeout (Windows). The command is built exactly as in
/// `run_windows_tool_version_command` (.cmd/.bat through `cmd /C call`, everything else directly), but
/// with spawn + `wait_child_output`: a hung .cmd shim or CLI gets its whole tree killed by
/// `terminate_child_tree` (taskkill /T /F) when time runs out, so a single candidate can no longer
/// stall the pre-check. The scan path keeps the original helper and is unaffected.
#[cfg(target_os = "windows")]
fn run_probe_version_command(
    tool_path: &Path,
    new_path: &str,
) -> Result<std::process::Output, String> {
    use std::process::Stdio;

    let mut cmd = build_windows_tool_command(tool_path, &["--version"], new_path);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let child = cmd.spawn().map_err(|e| e.to_string())?;
    wait_child_output(
        child,
        CommandDeadline::from_timeout(Some(INSTALL_PROBE_TIMEOUT)),
    )
}

/// Enumerates every installation of a tool on this system, without short-circuiting. It shares
/// `build_tool_search_paths` with `scan_cli_version` but does not stop at the first hit: it runs
/// `--version` on every deduplicated real executable, which reveals the case where an upgrade writes to
/// location A while PATH actually uses location B.
fn enumerate_tool_installations(tool: &str) -> Vec<ToolInstallation> {
    let search_paths = build_tool_search_paths(tool);
    #[cfg(target_os = "windows")]
    let current_path = effective_path_string();
    #[cfg(not(target_os = "windows"))]
    let current_path = effective_path_os().unwrap_or_default();
    // A timeout is required: with a None deadline wait_child_output waits forever, so a hung login shell
    // would stall the whole pre-check permanently (and the frontend shows no feedback at this stage). A
    // failed lookup only loses the is_path_default mark, which is not fatal.
    let path_default = resolve_path_default(
        tool,
        CommandDeadline::from_timeout(Some(INSTALL_PROBE_TIMEOUT)),
    )
    .ok()
    .flatten();

    let mut seen: std::collections::HashSet<std::path::PathBuf> = std::collections::HashSet::new();
    let mut installs: Vec<ToolInstallation> = Vec::new();
    #[cfg(target_os = "windows")]
    let pathext = std::env::var("PATHEXT").ok();

    for dir in &search_paths {
        #[cfg(target_os = "windows")]
        let new_path = format!("{};{}", dir.display(), current_path);
        #[cfg(not(target_os = "windows"))]
        let new_path = prepend_search_dir_to_path(dir, &current_path);

        for tool_path in tool_executable_candidates(tool, dir) {
            // Same as scan_cli_version: files only; a directory with the tool's name is not an install.
            if !tool_path.is_file() {
                continue;
            }
            // When a Hermes release switched its launcher to .exe, it did not delete the old .cmd; both
            // sit in Hermes's own bin directory, so count only the one the command line actually runs
            // (#8839). For other tools, two entries in one directory may be two real installations (an
            // npm prefix and a native install sharing a directory, for example), so they stay listed
            // separately.
            #[cfg(target_os = "windows")]
            if tool == "hermes" && shadowed_by_pathext_sibling(&tool_path, pathext.as_deref()) {
                continue;
            }
            // Deduplicate after canonicalize resolves symlinks: several entries (/opt/homebrew/bin/x ->
            // Cellar/..., nvm shims, and so on) can point to the same real file, which counts as one
            // installation.
            let real = std::fs::canonicalize(&tool_path).unwrap_or_else(|_| tool_path.clone());
            if !seen.insert(real.clone()) {
                continue;
            }

            let output = run_probe_version_command(&tool_path, &new_path);

            let (version, runnable, error, exited_with_error) = match output {
                Ok(out) if out.status.success() => {
                    let stdout = decode_command_output(&out.stdout).trim().to_string();
                    let stderr = decode_command_output(&out.stderr).trim().to_string();
                    let raw = if stdout.is_empty() { stderr } else { stdout };
                    (Some(extract_version(&raw)), true, None, false)
                }
                Ok(out) => {
                    let stderr = decode_command_output(&out.stderr).trim().to_string();
                    let stdout = decode_command_output(&out.stdout).trim().to_string();
                    let detail = if stderr.is_empty() { stdout } else { stderr };
                    let detail = detail.trim();
                    let error = if detail.is_empty() {
                        None
                    } else {
                        Some(last_lines(detail, 4))
                    };
                    (None, false, error, true)
                }
                Err(e) => (None, false, Some(e), false),
            };

            let is_path_default = path_default.as_ref() == Some(&real);
            let path_str = tool_path.display().to_string();
            let source = infer_install_source_for_install(&tool_path, &real);
            #[cfg(windows)]
            let source = if tool == "claude" && claude_desktop::owns(&real) {
                claude_desktop::MANAGER
            } else {
                source
            };

            installs.push(ToolInstallation {
                path: path_str,
                version,
                runnable,
                error,
                exited_with_error,
                source: source.to_string(),
                is_path_default,
                // Reuse the real path canonicalized above for deduplication, so that
                // installs_anchored_command downstream does not canonicalize the same file again.
                real: real.clone(),
            });
        }
    }

    // Sort the PATH default first so the UI shows at a glance which installation the command line uses.
    installs.sort_by_key(|i| std::cmp::Reverse(i.is_path_default));
    installs
}

/// Returns the npm package name for a tool (hermes uses its own CLI/installer and is not in this table).
/// Anchored upgrades build `npm i -g` from it. One table serves every platform: the Windows anchoring
/// layer (the Windows version of `anchored_command_from_paths`) reads it too.
fn npm_package_for(tool: &str) -> Option<&'static str> {
    match tool {
        "claude" => Some("@anthropic-ai/claude-code"),
        "codex" => Some("@openai/codex"),
        "gemini" => Some("@google/gemini-cli"),
        "grok" => Some("@xai-official/grok"),
        "opencode" => Some("opencode-ai"),
        "openclaw" => Some("openclaw"),
        "pi" => Some("@earendil-works/pi-coding-agent"),
        "mcode" => Some("@minimax-ai/code"),
        "kimi" => Some("@moonshot-ai/kimi-code"),
        "omp" => Some("@oh-my-pi/pi-coding-agent"),
        "dsh" => Some("@deepseek-ai/dsh"),
        "copilot" => Some("@github/copilot"),
        "qwen" => Some("@qwen-code/qwen-code"),
        _ => None,
    }
}

/// Returns the parent directory of a path by pure string truncation, without touching the filesystem:
/// `/a/b/npm` -> `/a/b`, `C:\a\b\npm.cmd` -> `C:\a\b`, and with mixed separators `C:\a/b\npm` ->
/// `C:\a/b`. Returns an empty string when there is no parent directory.
///
/// Platform-independent: both `\` and `/` are recognized and the rightmost occurrence of either wins.
/// `Option<usize>` orders `None < Some(_)`, so `rfind('\\').max(rfind('/'))` picks whichever exists,
/// and the one further right when both exist. That is more correct than `or_else`, which prefers one
/// kind (with mixed separators it would return the wrong parent). Accepting both separators on every
/// platform also lets cargo test on macOS/Linux run the Windows path cases
/// (`parent_dir_cases::mixed_separators_takes_rightmost`). The `is_empty()` check in the caller
/// `sibling_bin` turns the empty string into None, and anchoring as a whole then falls back to the
/// static command.
fn parent_dir(p: &str) -> String {
    match p.rfind('\\').max(p.rfind('/')) {
        Some(i) if i > 0 => p[..i].to_string(),
        _ => String::new(),
    }
}

/// Extracts the Homebrew formula name from a canonicalized real path:
/// `/opt/homebrew/Cellar/gemini-cli/0.13.0/...` -> `Some("gemini-cli")`.
/// Returns None for a non-Cellar path (not a formula; possibly an npm global package installed by
/// Homebrew's node). The key distinction: a formula's real path is under `Cellar/<formula>/` even when
/// it uses node internally, while a Homebrew npm global package lands in
/// `/opt/homebrew/lib/node_modules` (no Cellar). The two need different upgrade commands.
#[cfg(not(target_os = "windows"))]
fn brew_formula_from_path(real: &str) -> Option<String> {
    brew_token_from_path(real, "Cellar")
}

/// Extracts the Homebrew cask token from a canonicalized real path:
/// `/opt/homebrew/Caskroom/codex/0.146.0/bin/codex` -> `Some("codex")`.
/// Returns None for a non-Caskroom path. A cask is a prebuilt binary and does not go through node; if it
/// were mistaken for a Homebrew npm global package, the sibling `npm i -g` would be used to overwrite
/// `/opt/homebrew/bin/<tool>` and would trigger EEXIST.
#[cfg(not(target_os = "windows"))]
fn brew_cask_from_path(real: &str) -> Option<String> {
    brew_token_from_path(real, "Caskroom")
}

/// Returns the first path segment after `marker` as the formula name or cask token. Homebrew install
/// directories look like `<prefix>/{Cellar,Caskroom}/<token>/<version>/...`. The match is
/// case-insensitive and works for both `/usr/local/Caskroom` (Intel) and `/opt/homebrew/Caskroom`
/// (Apple Silicon).
#[cfg(not(target_os = "windows"))]
fn brew_token_from_path(real: &str, marker: &str) -> Option<String> {
    let mut segs = real.split('/');
    while let Some(seg) = segs.next() {
        if seg.eq_ignore_ascii_case(marker) {
            return segs.next().filter(|s| !s.is_empty()).map(|s| s.to_string());
        }
    }
    None
}

/// Reports whether the real path belongs to Homebrew. A Cellar formula and a Caskroom cask are both
/// owned by Homebrew: they must be upgraded through brew and never fall through to the sibling npm.
/// Either match counts as brew-managed.
#[cfg(not(target_os = "windows"))]
fn is_brew_managed_path(real: &str) -> bool {
    brew_formula_from_path(real).is_some() || brew_cask_from_path(real).is_some()
}

/// xAI's native installer uses `~/.grok/bin` for its launchers and
/// `~/.grok/downloads/grok-<platform>` for the downloaded binary. The launcher
/// directory also covers the default Windows layout, where the executable is
/// copied instead of symlinked. Checking the real target additionally supports
/// a custom `$GROK_BIN_DIR` on POSIX, whose launcher still points into the
/// standard downloads directory.
fn is_grok_native_install(bin_path: &str, real_target: &str) -> bool {
    [bin_path, real_target].iter().any(|path| {
        let normalized = path.replace('\\', "/").to_ascii_lowercase();
        normalized.contains("/.grok/bin/") || normalized.contains("/.grok/downloads/grok-")
    })
}

fn last_path_segment_lower(path: &str) -> String {
    path.rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase()
}

/// Entry layout of the official MiniMax Code installer (see `mcode_extra_search_paths`). On POSIX the
/// entry is `<root>/bin/mcode` (an sh launcher that reads `<root>/current` and forwards, not a symlink);
/// on Windows `mcode.cmd` sits directly under `<root>`. It is passed as an explicit argument instead of
/// using `cfg` inside the functions, so both layouts can be unit-tested on either platform.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum McodeLayout {
    Posix,
    Windows,
}

impl McodeLayout {
    const NATIVE: Self = if cfg!(target_os = "windows") {
        Self::Windows
    } else {
        Self::Posix
    };
}

/// Derives a candidate install root (the installer's `MCODE_INSTALL_DIR`) from the entry path. It is
/// only a candidate; the caller decides whether it really belongs to the installer. Only the POSIX
/// layout strips the `bin` level that holds the entry: on Windows the root itself may be named `bin`
/// (for example `MCODE_INSTALL_DIR=C:\Users\me\bin`), so it must not go up another level.
fn mcode_install_root_candidate(path: &str, layout: McodeLayout) -> String {
    let dir = parent_dir(path);
    if layout == McodeLayout::Posix && last_path_segment_lower(&dir) == "bin" {
        parent_dir(&dir)
    } else {
        dir
    }
}

/// Returns the default install directory `.minimax-code` when the entry is inside it. Pure string work,
/// no filesystem access (consistent with the pure-function convention of POSIX anchoring). A custom
/// `MCODE_INSTALL_DIR` is claimed from the receipt by `mcode_receipt_install_root` in
/// `installs_anchored_command`; this function only covers a missing receipt. `bin_path` is checked
/// first: on Windows `real` is a canonicalized `\\?\` verbatim path, which should not be handed to the
/// installer as is. `real_target` covers a symlink the user made that points at the launcher.
fn mcode_script_install_root(
    bin_path: &str,
    real_target: &str,
    layout: McodeLayout,
) -> Option<String> {
    [bin_path, real_target].iter().find_map(|path| {
        let root = mcode_install_root_candidate(path, layout);
        (last_path_segment_lower(&root) == ".minimax-code").then_some(root)
    })
}

/// First Kimi Code version whose `upgrade` subcommand has `-y, --yes` (0.43.0). Earlier versions
/// swallow `--yes` as a global option of the main command and, without a TTY (exactly the silent
/// lifecycle case), only print a manual upgrade hint and exit 0. The fallback in
/// `kimi upgrade --yes || <fallback>` then never runs and the user sees "version unchanged" (#9032).
const KIMI_UPGRADE_YES_MIN_VERSION: &str = "0.43.0";

fn kimi_upgrade_ignores_yes(version: Option<&str>) -> bool {
    version.and_then(|v| compare_semver(v, KIMI_UPGRADE_YES_MIN_VERSION))
        == Some(std::cmp::Ordering::Less)
}

/// Returns the install root of a Kimi Code install made by the official installer. Its layout on both
/// platforms is a native binary at `<KIMI_INSTALL_DIR>/bin/kimi[.exe]`. The npm version, whose real
/// path is under `node_modules` (its Windows entry is `kimi.cmd`), does not count. The real path is
/// checked first: when a symlink a POSIX user made (such as `~/.local/bin/kimi`) points back into the
/// install directory, the installer must write to where the real file lives. On Windows the real path
/// is a canonicalized `\\?\` verbatim path, which is restored before it goes to the installer. Pure
/// string work, no filesystem access.
fn kimi_native_install_root(bin_path: &str, real_target: &str) -> Option<String> {
    let normalized_real = real_target.replace('\\', "/").to_ascii_lowercase();
    if normalized_real.contains("/node_modules/") {
        return None;
    }
    #[cfg(not(target_os = "windows"))]
    if is_brew_managed_path(real_target) {
        return None;
    }
    let real = match real_target.strip_prefix(r"\\?\UNC\") {
        Some(unc) => format!(r"\\{unc}"),
        None => real_target
            .strip_prefix(r"\\?\")
            .unwrap_or(real_target)
            .to_string(),
    };
    let root = [real.as_str(), bin_path].into_iter().find_map(|path| {
        if !matches!(last_path_segment_lower(path).as_str(), "kimi" | "kimi.exe") {
            return None;
        }
        let bin_dir = parent_dir(path);
        if last_path_segment_lower(&bin_dir) != "bin" {
            return None;
        }
        let root = parent_dir(&bin_dir);
        (!root.is_empty()).then_some(root)
    });
    root
}

/// Builds the upgrade command for old Kimi Code versions (see `KIMI_UPGRADE_YES_MIN_VERSION`), skipping
/// `kimi upgrade --yes`, which would report a false success. Installs a package manager recognizes
/// (npm / Volta / bun / Homebrew) use the anchored package manager. That is checked first because
/// Volta's `bin/kimi[.exe]` shim does not resolve into `node_modules`: it would be mistaken for the
/// native layout and the installer would overwrite the shim. The remaining native installs rerun the
/// official installer. Returns None when neither is recognized, handing back to normal anchoring.
fn kimi_legacy_update_command(bin_path: &str, real_target: &str) -> Option<String> {
    #[cfg(not(target_os = "windows"))]
    let package_command =
        package_manager_anchored_command_from_paths("kimi", bin_path, real_target);
    #[cfg(target_os = "windows")]
    let package_command = package_manager_anchored_command_from_paths("kimi", bin_path);
    package_command.or_else(|| {
        kimi_native_install_root(bin_path, real_target)
            .map(|root| kimi_installer_update_command(&root))
    })
}

/// Claims an install directory from the receipt the installer writes at `<root>/install.json`. A custom
/// `MCODE_INSTALL_DIR` has no fixed directory name, so the receipt is the only way to identify it
/// (schemas 1 and 2 both have `product` / `updateOwner` / `prefix`). Returns the receipt's `prefix`
/// value unchanged: the installer decides ownership with
/// `path.resolve(prefix) === path.resolve(MCODE_INSTALL_DIR)`, and only the original value makes it
/// upgrade in place instead of taking the repair migration. `prefix` must be the same directory as the
/// one holding the receipt, which rejects a copied receipt.
fn mcode_receipt_install_root(entry: &str, layout: McodeLayout) -> Option<String> {
    let root = std::path::PathBuf::from(mcode_install_root_candidate(entry, layout));
    let text = std::fs::read_to_string(root.join("install.json")).ok()?;
    // install.ps1 writes the receipt with `Set-Content -Encoding UTF8`, which adds a UTF-8 BOM on
    // Windows PowerShell 5.1. serde_json does not skip a BOM; unless it is stripped, parsing fails at
    // column 1 and the upgrade falls back to global npm.
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    let receipt: serde_json::Value = serde_json::from_str(text).ok()?;
    let field = |key: &str| receipt.get(key).and_then(serde_json::Value::as_str);
    if field("product")? != "minimax-code" || field("updateOwner")? != "npm-prefix" {
        return None;
    }
    let prefix = field("prefix")?;
    let same_dir = std::fs::canonicalize(prefix).ok()? == std::fs::canonicalize(&root).ok()?;
    same_dir.then(|| prefix.to_string())
}

/// Wraps a path in POSIX single quotes only when it contains a space; otherwise the path stays bare,
/// which keeps the displayed command cleaner. The five anchoring branches (claude / brew / volta / bun /
/// npm) share it so their "contains a space" check cannot drift apart.
///
/// It checks for spaces only and does not guard against other shell metacharacters
/// (`$` / `` ` `` / `'` / `"` / `;` and so on). Callers pass executable paths found by probing (they come
/// from `Path::display()` in `enumerate_tool_installations`). In practice home directory names on
/// macOS/Linux almost never allow such characters, and npm/brew/volta/bun do not install into paths
/// containing them, so this is equivalent to the `if npm.contains(' ')` that was previously inlined in
/// the npm branch. To widen it later, wrap unconditionally with `shell_single_quote`, at the cost of the
/// clean display for paths without spaces.
#[cfg(not(target_os = "windows"))]
fn quote_path_if_spaced(p: &str) -> String {
    if p.contains(' ') {
        shell_single_quote(p)
    } else {
        p.to_string()
    }
}

/// Quotes a path for a batch file. Anchored commands run from a `.bat` file and are invoked through
/// `call`, so batch special characters need two layers of defense.
///
/// 1. `%` goes through two rounds of percent expansion, so it is escaped with four `%`. The standard
///    escape for a literal `%` in a .bat file is `%%`, but the `call` command (Microsoft `call /?`:
///    "percent (%) expansion is performed on each parameter") runs another round of its own after the
///    batch parser has turned `%%` into `%`. So `%%FOO%%` in the source .bat becomes `%FOO%` after the
///    batch round, and the call round treats it as a variable reference and expands it again. For call
///    to end up with a literal `%FOO%`, the source must say `%%%%FOO%%%%` (first round -> `%%FOO%%`,
///    second round -> literal `%FOO%`). This is the only character in cmd that quotes cannot protect:
///    a `%` inside quotes still goes through both rounds of expansion.
///
/// 2. Token boundary and escape characters trigger outer double quotes: any of `' '` `'&'` `'('` `')'`
///    `'^'` `';'` `'<'` `'>'` `'|'` `','` causes the path to be quoted. NTFS allows these characters in
///    paths; unquoted, cmd would split the path into several tokens, and `^` would trigger an escape.
///    Inside quotes they are literal, and the second parse by call does not treat them specially there
///    either (`^` loses its escape role inside quotes, and token boundary characters are literal).
///
/// `!` (delayed expansion) only takes effect under `setlocal enabledelayedexpansion`. Our .bat header
/// has only `chcp 65001` and `@echo off` and does not enable it, so it needs no handling. `'` has no
/// special meaning in cmd.
///
/// This mirrors the lightweight conditional wrapping of POSIX `quote_path_if_spaced`: a path with no
/// special characters stays bare (the displayed command is cleaner); otherwise it is wrapped with
/// `win_double_quote` and escaped as needed.
#[cfg(target_os = "windows")]
fn win_quote_path_for_batch(p: &str) -> String {
    // `%` goes through two rounds of expansion: one by the .bat parser and one by `call` (Microsoft
    // `call /?`: "percent (%) expansion is performed on each parameter"). For call to end up with a
    // literal `%`, four are needed: `%%%%` (batch round -> `%%`, call round -> literal `%`). A `%`
    // inside quotes still goes through both rounds, so this step is independent of the outer quotes and
    // must be done unconditionally.
    let escaped = if p.contains('%') {
        p.replace('%', "%%%%")
    } else {
        p.to_string()
    };
    // `needs_quote` is decided from the original path `p`, not from `escaped`: the `%` characters that
    // `escaped` introduces are not quote-triggering characters, and a path containing `%` would
    // otherwise be wrongly given extra quotes.
    let needs_quote = p
        .chars()
        .any(|c| matches!(c, ' ' | '&' | '(' | ')' | '^' | ';' | '<' | '>' | '|' | ','));
    if needs_quote {
        win_double_quote(&escaped)
    } else {
        escaped
    }
}

/// Finds a sibling executable on Windows: under the parent directory of `bin_path`, returns the absolute
/// path of the first existing `<exe_basename>.<ext>` file, trying `ext_candidates` in order.
///
/// The key difference from POSIX `sibling_bin` is that this touches the filesystem. On Windows the
/// entry of npm/pnpm may really end in `.cmd` or in `.exe` (the Node.js installer installs `npm.cmd`,
/// some pnpm installs are `pnpm.exe`). Pure string concatenation cannot know which one exists, and a
/// wrong guess builds a command that fails with "file not found" when the GUI runs it. Keeping the
/// filesystem check in this helper, covered by unit tests with a tempdir, lets the caller
/// `anchored_command_from_paths` keep its interface of receiving already anchored paths.
///
/// The TOCTOU window is by design: the `is_file` pre-check exists so the confirmation dialog shows the
/// real command string. If an outside process (an uninstaller, nvm switch, antivirus quarantine) moves
/// the file between the check and the execution, cmd /C reports ENOENT and the toast shows the error.
/// Do not add a second pre-check before execution: doubling the syscall does not solve the race either.
///
/// The order of candidate extensions follows each tool's idiom: npm/pnpm prefer `.cmd` (installed by
/// node), volta prefers `.exe` (Volta is a native binary written in Rust).
///
/// Why not `which::which_in`: the per-tool extension priority (volta favors `.exe`, npm/pnpm favor
/// `.cmd`) differs from the fixed order of PATHEXT, and adding the `which` dependency for this one
/// place is not worth the extra audit surface. `PathBuf::join` leaves the choice of separator to std,
/// so a hardcoded `\\` in `format!("{dir}\\...")` cannot produce an ugly path when `bin_path` has mixed
/// separators.
///
/// An empty dir, or no existing candidate, gives None; the caller then falls back to the static
/// command, the same semantics as the POSIX path.
#[cfg(target_os = "windows")]
fn sibling_bin_with_ext(
    bin_path: &str,
    exe_basename: &str,
    ext_candidates: &[&str],
) -> Option<String> {
    let dir = parent_dir(bin_path);
    if dir.is_empty() {
        return None;
    }
    let dir = std::path::PathBuf::from(dir);
    for ext in ext_candidates {
        let candidate = dir.join(format!("{exe_basename}.{ext}"));
        if candidate.is_file() {
            return Some(candidate.to_string_lossy().into_owned());
        }
    }
    None
}

/// Returns the absolute path of `<exe>` in the same directory as `bin_path`. `bin_path` is the entry
/// the command line resolves to (such as `/opt/homebrew/bin/gemini` or `~/.volta/bin/codex`), and `exe`
/// is another executable in the same bin directory (`brew` / `volta` / `bun` / `npm`). These package
/// managers all put their own CLI next to the commands they install, in one bin directory, so deriving
/// from the same directory is a reliable source of an absolute path.
///
/// Returns None when the directory is empty (`bin_path` contains no `/`): no absolute path can be
/// derived, so `anchored_command_from_paths` as a whole becomes None and the caller falls back to the
/// static command. The alternative would be to silently build a PATH-dependent command such as
/// `npm i -g <pkg>`, which breaks the invariant that anchored commands must use absolute paths. In
/// practice every `bin_path` coming from `enumerate_tool_installations` is an absolute path from
/// `Path::display()`, so this guard is not expected to trigger, but it keeps the helper consistent with
/// the documented semantics of that function.
#[cfg(not(target_os = "windows"))]
fn sibling_bin(bin_path: &str, exe: &str) -> Option<String> {
    let dir = parent_dir(bin_path);
    if dir.is_empty() {
        None
    } else {
        Some(format!("{dir}/{exe}"))
    }
}

/// Build an npm command anchored to the same Node installation as `bin_path`.
///
/// npm's POSIX launcher is normally a JavaScript file with an
/// `#!/usr/bin/env node` shebang. Calling npm by absolute path therefore does
/// not make it independent of PATH: `env` still needs to find `node`. GUI apps
/// commonly inherit only the system PATH, while nvm/fnm/mise keep Node in a
/// user directory. Prefixing npm's sibling directory makes both npm and its
/// transitive Node interpreter resolve to the installation we selected.
#[cfg(not(target_os = "windows"))]
fn anchored_npm_command(bin_path: &str, args: &str) -> Option<String> {
    let dir = parent_dir(bin_path);
    if dir.is_empty() {
        return None;
    }
    let npm = sibling_bin(bin_path, "npm")?;
    Some(format!(
        "PATH={}:\"$PATH\" {} {args}",
        shell_single_quote(&dir),
        quote_path_if_spaced(&npm)
    ))
}

/// Builds the environment-variable prefix that allows a package's postinstall script and optional
/// dependencies (same meaning as `npm_install_extra_args`), for a POSIX official self-update that calls
/// npm internally. It applies only to the single command that immediately follows.
#[cfg(not(target_os = "windows"))]
fn npm_scripts_env_prefix(pkg: &str) -> String {
    format!("npm_config_allow_scripts={pkg} npm_config_ignore_scripts=false npm_config_include=optional ")
}

#[cfg(not(target_os = "windows"))]
fn anchored_official_update_command(tool: &str, bin_path: &str) -> Option<String> {
    official_update_args(tool).map(|args| format!("{} {args}", quote_path_if_spaced(bin_path)))
}

#[cfg(target_os = "windows")]
fn anchored_official_update_command(tool: &str, bin_path: &str) -> Option<String> {
    official_update_args(tool).map(|args| format!("{} {args}", win_quote_path_for_batch(bin_path)))
}

/// Builds the upgrade command for a native Grok Build install:
/// `<absolute bin> update || <official installer>`.
///
/// Why only native Grok's self-update needs a fallback (native claude and hermes have none):
/// `grok update` is a subcommand of a self-contained Rust binary, yet it uses npm as its distribution
/// channel. It first spawns `npm view @xai-official/grok version --json` to look up the latest version,
/// then spawns `npm i -g @xai-official/grok@<version>` to install it; the package's `postinstall.js`
/// extracts the binary from the platform optional dependency, places it at `~/.grok/bin/grok-<version>`
/// and relinks `grok`. And `npm` itself is a `#!/usr/bin/env node` script, so a native install also has
/// an implicit hard dependency on both `npm` and `node` being on PATH. The GUI process gets its PATH
/// from launchd and `run_tool_lifecycle_silently` is a non-login `bash -c`, so node and npm under
/// nvm/homebrew are both invisible. Grok's internal spawn then gets ENOENT and shows the user only the
/// baffling `Error: No such file or directory (os error 2)` (reproduced in testing).
///
/// Upstream changed the mechanism here: in 0.2.111 and earlier, self-update downloaded the binary
/// straight into `~/.grok/downloads/` (the assumption in `is_grok_native_install` that native means
/// "does not touch npm" held then). From 0.2.112 it uses the npm channel described above (and the
/// landing place moved from `downloads/` to `bin/`). A side effect: the npm global package install is
/// created by `grok update` itself, not by the user, so enumeration finds two installations for native
/// users too. Both are kept in sync by the same postinstall run, so their versions are always equal.
///
/// This is the third case, not covered by the `anchored_command_from_paths` invariant of "absolute
/// path, plus the interpreter directory first on PATH when needed": the executable itself needs no
/// interpreter and is already called by absolute path, yet it spawns a third-party CLI internally. The
/// PATH injection from `login_shell_path` already makes the primary command succeed on the vast
/// majority of machines; this fallback covers a machine with no node installed at all, which is
/// entirely possible for a user who installed with the official installer.
///
/// The fallback must be the official installer, not `npm i -g`. The latter shares its source with the
/// primary: the two realistic reasons for the primary to fail (no node on this machine; an npm registry
/// pointing at a mirror that has not synced the tarball, see the npmmirror dist-tag incident) would
/// make an npm fallback fail as well, leaving the `||` useless. The official installer is the only
/// independent, node-free path (it needs only `curl`, which is in `/usr/bin` and available under the
/// narrow PATH), and it lands in the same `~/.grok/bin`, so the anchoring semantics do not change at
/// all. Real fallback redundancy requires the fallback and the primary to have unrelated failure modes.
///
/// This fallback also has a third role, repairing the upstream anchor (do not lose it in a refactor).
/// Grok's update path is decided by `[cli] installer` in `~/.grok/config.toml` (`npm` / `internal` /
/// `gh-release`), and the official install.sh unconditionally overwrites that field with `internal`
/// (its awk section first inserts `installer = "internal"`, then skips the existing
/// `installer`/`channel` lines in the `[cli]` section). So once the npm fallback on the install side
/// has switched a user into npm mode (postinstall.js writes `installer = "npm"` and rewrites it on
/// every npm update, reinforcing itself), any problem on the npm path makes the `||` here pull them
/// back into the node-free internal mode, and also repairs the `~/.grok/bin/agent` launcher that npm
/// mode fails to update.
///
/// Verified by measurement (2026-07-30, narrow PATH + `installer = "npm"`): the primary raised
/// `os error 2`, the fallback took over, the latest version was installed, the config was written back
/// to `internal`, agent was brought in line, and the idempotent `.zshrc` update did not duplicate
/// anything. So keeping the npm fallback on the install side is safe (it is the only way out when x.ai
/// is unreachable, which firewalled setups need) and its side effect is healed by this chain. Replacing
/// the fallback here with npm would destroy both the fallback redundancy and this self-healing path.
#[cfg(not(target_os = "windows"))]
fn grok_native_update_command(update: String) -> String {
    chain_update_commands(
        update,
        GROK_INSTALL_UNIX.to_string(),
        LifecycleCommandShell::Posix,
    )
}

/// Builds the same command on Windows, with the official PowerShell installer as the fallback. It does
/// not go through `chain_update_commands`, which adds `call` to the right side of `||`: the fallback
/// here is `powershell.exe` (not a `.cmd`/`.bat`) and needs no `call`, the same reason as in
/// `hermes_update_windows_command`.
#[cfg(target_os = "windows")]
fn grok_native_update_command(update: String) -> String {
    format!("{update} || {}", grok_install_windows_command())
}

/// Reports which tools prefer their official self-update over a package manager upgrade (producing
/// `<tool> update || <pkg-mgr>`).
///
/// codex is deliberately not in this list. On an npm install, `codex update` is just a bare
/// `npm install -g @openai/codex` (no `@latest`, no `--include=optional`, no uninstall first), yet it
/// checks only the exit code and unconditionally prints "Update ran successfully". When npm fails to
/// install the platform binary optional dependency `@openai/codex-<triple>`, it still exits 0 with a
/// false success, which short-circuits the outer `||` fallback and hides the damage behind a success
/// toast (this is the origin of the "Missing optional dependency" users reported). So codex always uses
/// the anchored npm upgrade; when it is really broken (`runnable=false`), the gate in
/// `installs_anchored_command` switches to the uninstall+install repair of `codex_repair_command`
/// instead of handing over to codex's own self-update.
fn prefers_official_update(tool: &str, shell: LifecycleCommandShell) -> bool {
    match shell {
        LifecycleCommandShell::Posix => {
            matches!(tool, "claude" | "opencode" | "openclaw" | "kimi" | "omp")
        }
        LifecycleCommandShell::WindowsBatch => {
            matches!(
                tool,
                // Until anomalyco/opencode#17295 is fixed, OpenCode's `upgrade` on Windows can show an
                // interactive prompt when its install-method detection fails (it spawns npm.cmd without
                // shell:true). The silent lifecycle has no stdin and would hang, so on Windows opencode
                // is anchored to the package manager path for now; add it back here once upstream has
                // the fix.
                "claude" | "openclaw" | "kimi" | "omp"
            )
        }
    }
}

/// Builds the repair command for a Codex install whose platform package is broken. Codex's npm package
/// is distributed as a main package `@openai/codex` (a pure JS launcher) plus a platform binary
/// optional dependency `@openai/codex-<triple>` (the same model as esbuild/swc). When the platform
/// binary is missing codex cannot run: `--version` run by `enumerate_tool_installations` exits non-zero
/// with "Missing optional dependency" and the install is marked `runnable=false`. In this state a plain
/// `npm i -g @pkg@latest` is a no-op: npm treats a missing optional dependency as non-fatal, and reify
/// considers the main package already up to date (the empty nested `node_modules` left by the
/// half-broken install reinforces the "tree already satisfied" verdict), so the platform binary is not
/// restored. The only repair measured to be reliable is to `uninstall` first to clear the leftovers,
/// then `install` the complete main package plus platform binary again (measured output:
/// `added 2 packages`).
///
/// The command is anchored to the npm in the same directory as the codex entry, and that directory is
/// put first on PATH for each npm command, so npm's `#!/usr/bin/env node` finds the node of the same
/// installation without depending on the PATH of the non-login GUI process. `|| true` keeps a failed
/// uninstall (nvm, for example, silently returns non-zero for a half-broken package) from triggering
/// the outer `set -e` abort, while a failure of the install that follows is still caught by `set -e`
/// and reported to the frontend toast.
///
/// It applies only to node manager sources that anchor to a sibling npm (nvm/fnm/mise/homebrew npm).
/// `runnable=false` is a broad signal (permissions, node version, or any `--version` failure can
/// trigger it), and installs that are not npm global installs each have their own binary distribution
/// and repair method, so blindly applying npm uninstall+install goes wrong. A Homebrew formula or cask
/// (real path in `Cellar/` or `Caskroom/`) should use `brew upgrade`; npm cannot reach it and would
/// instead install a second, npm global codex alongside it. Volta/Bun should use
/// `volta install`/`bun add`, and `~/.bun/bin` has no npm, so `sibling_bin` would build a path that
/// does not exist. system/unknown sources have no reliable sibling npm. All these sources return None
/// so the caller continues with the source-specific `anchored_command_from_paths`. The allowlist
/// matches the sibling-npm branch of `package_manager_anchored_command_from_paths`.
/// The text of `inst.error` is deliberately not used to confirm that a binary is really missing:
/// enumeration keeps only the last 4 lines of stderr, and the "Missing optional dependency" line thrown
/// by codex.js is pushed out of that window by the trailing node stack `at ...` lines (the user's
/// original error was measured to be exactly like this). Requiring that condition would miss real
/// missing-package cases, and for an npm global install uninstall+install is a reasonable repair for
/// any kind of damage and never makes things worse.
#[cfg(not(target_os = "windows"))]
fn codex_repair_command(bin_path: &str, real: &str) -> Option<String> {
    // A brew formula or cask (real path in Cellar or Caskroom) is not managed by npm; hand it back to
    // the anchored path, which runs brew upgrade. The official standalone install is the same:
    // `CODEX_INSTALL_DIR` may point into a Homebrew / nvm bin directory, so the entry's source is judged
    // as homebrew / nvm, but the real file is in the standalone release package; hand it back to the
    // anchored path, which reruns the installer.
    if is_brew_managed_path(real) || codex_standalone_install(bin_path, real).is_some() {
        return None;
    }
    // Accept only node manager sources that end up on a sibling npm; volta/bun/system/unknown go back to
    // the anchored path.
    if !matches!(
        infer_install_source(Path::new(bin_path)),
        "nvm" | "fnm" | "mise" | "homebrew"
    ) {
        return None;
    }
    let pkg = "@openai/codex";
    let uninstall = anchored_npm_command(bin_path, &format!("uninstall -g {pkg}"))?;
    let install = anchored_npm_command(bin_path, &format!("i -g {pkg}@latest"))?;
    Some(format!("{uninstall} || true; {install}"))
}

/// Returns None on Windows, which has no platform-package repair yet, so the caller uses the normal
/// anchored command. Codex breaks in different ways on Windows (EPERM file locks, leftovers from version
/// bumps; see openai/codex#21872 and #19824), and error handling in a `.bat` chain differs from POSIX
/// `set -e` semantics, so it needs its own design. The repair ships first on POSIX, where the problem
/// actually occurs.
#[cfg(target_os = "windows")]
fn codex_repair_command(_bin_path: &str, _real: &str) -> Option<String> {
    None
}

#[cfg(not(target_os = "windows"))]
fn package_manager_anchored_command_from_paths(
    tool: &str,
    bin_path: &str,
    real_target: &str,
) -> Option<String> {
    // Cask must be checked before formula. The two are mutually exclusive (a real path is never in both
    // Caskroom and Cellar), but catching the cask first avoids wrongly taking the formula branch if a
    // future path ever contains both segments.
    if let Some(cask) = brew_cask_from_path(real_target) {
        let brew = sibling_bin(bin_path, "brew")?;
        return Some(format!(
            "{} upgrade --cask {cask}",
            quote_path_if_spaced(&brew)
        ));
    }
    if let Some(formula) = brew_formula_from_path(real_target) {
        let brew = sibling_bin(bin_path, "brew")?;
        return Some(format!("{} upgrade {formula}", quote_path_if_spaced(&brew)));
    }
    let pkg = npm_package_for(tool)?;
    let source = infer_install_source(Path::new(bin_path));
    // omp's npm package can only run under bun: no node manager other than bun installs an omp that runs.
    if tool == "omp" && source != "bun" {
        return None;
    }
    match source {
        "volta" => {
            let volta = sibling_bin(bin_path, "volta")?;
            return Some(format!("{} install {pkg}", quote_path_if_spaced(&volta)));
        }
        "bun" => {
            let bun = sibling_bin(bin_path, "bun")?;
            return Some(format!(
                "{} add -g {pkg}@latest",
                quote_path_if_spaced(&bun)
            ));
        }
        // Node managers that ship a sibling npm: fall through to anchor to that npm below.
        "nvm" | "fnm" | "mise" | "homebrew" => {}
        // system / unknown sources usually have no sibling npm, so `<dir>/npm` must not be built. If the
        // tool has an official self-update, the caller anchors to the CLI itself; otherwise this returns
        // None and the static fallback is used.
        _ => return None,
    }
    anchored_npm_command(
        bin_path,
        &format!("i -g {pkg}@latest{}", npm_install_extra_args(tool)),
    )
}

/// Infers the anchored upgrade command that writes back to the same installation, given the tool, the
/// original bin path (the entry the command line resolves to) and the canonicalized real path. The
/// POSIX version is a pure function (no filesystem access): the caller does the real canonicalize
/// (`installs_anchored_command` reuses the `inst.real` computed during enumeration), which lets unit
/// tests cover each package manager branch. The Windows function of the same name must read the
/// filesystem because the sibling's extension is ambiguous; that platform difference is deliberate (see
/// the doc of the Windows version).
///
/// Key invariant: the returned command must call its executable by absolute path, and if the executable
/// finds its interpreter through `#!/usr/bin/env`, the sibling bin directory must also be put
/// explicitly first on PATH. The command ends up running in the non-login `bash -c` of
/// `run_tool_lifecycle_silently`. A process started by a GUI app gets its PATH from launchd / Windows
/// Service / systemd, which usually does not include user-level bin directories such as `~/.local/bin`
/// / `/opt/homebrew/bin` / `~/.volta/bin`, while `try_get_version` in the probing stage uses
/// `$SHELL -lic` (login + interactive, reads .zshrc/.zprofile), so the two PATHs are asymmetric. A bare
/// `claude update` / `brew upgrade ...` in the GUI process most likely gives `command not found`
/// (exit 127), then `set -e` aborts and the user sees a failure toast, although the anchoring decision
/// already told the user it "will write back to the native install": a deceptive failure.
///
/// Decision order (the first match returns):
/// 1. Hermes -> `<absolute bin_path> update`. The Hermes CLI knows its own install environment, which
///    avoids the Python version or pyenv shim problems the Shoal workbench would hit by guessing the
///    system `python3`/`python`.
/// 2. Claude / Grok native installer -> `<absolute bin_path> update`. bin_path points at the launcher,
///    which dispatches the update subcommand internally. Such an install is not managed by npm and
///    comes earlier on PATH than nvm/homebrew, so an npm upgrade would install elsewhere and be
///    shadowed by the native copy.
///    A MiniMax Code script install is likewise not managed by global npm, but `mcode update` does not
///    install without a TTY (see the comment above `official_update_args`), so the official installer
///    is rerun with `MCODE_INSTALL_DIR` instead.
///    The Codex standalone installer is the same: `codex update` reports a false success when offline
///    (see `CODEX_INSTALL_UNIX`), so the official installer is rerun with `CODEX_INSTALL_DIR` /
///    `CODEX_HOME` instead.
/// 3. Homebrew formula / cask (real path in `Cellar/<formula>/` or `Caskroom/<token>/`) ->
///    `<directory of bin_path>/brew upgrade [--cask] <name>`. Homebrew owns it, so this avoids a
///    self-update or a sibling npm modifying an installation the package manager manages.
/// 4. Other tools that support official self-update ->
///    `<absolute bin_path> update/upgrade || <original anchored package manager command>`. Codex's
///    self-update is only available in some releases, so the npm/brew/bun/volta fallback is kept.
/// 5. npm global packages without official self-update (Gemini CLI, for example, and a non-native Grok
///    Build) -> anchored to the npm of that bin directory.
#[cfg(not(target_os = "windows"))]
fn anchored_command_from_paths(tool: &str, bin_path: &str, real_target: &str) -> Option<String> {
    let real_lower = real_target.to_ascii_lowercase();

    // Antigravity's native binary updates itself (the Homebrew cask is also marked auto_updates, so
    // `brew upgrade` skips it by default).
    if tool == "hermes" || tool == "agy" {
        return anchored_official_update_command(tool, bin_path);
    }
    if tool == "claude"
        && (real_lower.contains("/.local/share/claude/")
            || real_lower.contains("/claude/versions/"))
    {
        return anchored_official_update_command(tool, bin_path);
    }
    if tool == "grok" && is_grok_native_install(bin_path, real_target) {
        // Under `[cli] installer = "npm"` (written by the npm package's postinstall), `grok update`
        // spawns `npm i -g @xai-official/grok@<version>` and relies on postinstall to relink
        // `~/.grok/bin/grok`. npm 12 blocks that and still exits 0, so the official installer after `||`
        // never takes over and the user keeps running the old version. The environment variables apply
        // only to the command on the left of `||`; internal / gh-release modes do not go through npm and
        // are unaffected.
        return Some(grok_native_update_command(format!(
            "{}{}",
            npm_scripts_env_prefix("@xai-official/grok"),
            anchored_official_update_command(tool, bin_path)?
        )));
    }
    if tool == "mcode" {
        if let Some(root) = mcode_script_install_root(bin_path, real_target, McodeLayout::Posix) {
            return Some(mcode_installer_update_command(&root));
        }
    }
    if tool == "codex" {
        if let Some(install) = codex_standalone_install(bin_path, real_target) {
            return Some(codex_installer_update_command(&install));
        }
    }
    // Where Cursor's installer puts its versions: running it again writes back to the same place.
    if tool == "cursor-agent" && real_lower.contains("/.local/share/cursor-agent/versions/") {
        return Some(CURSOR_INSTALL_UNIX.to_string());
    }
    // On a Nix install, `omp update` only tells the user to edit the flake and exits 0; running it would
    // report a false success.
    if tool == "omp" && real_lower.starts_with("/nix/store/") {
        return None;
    }
    let package_command = package_manager_anchored_command_from_paths(tool, bin_path, real_target);
    if is_brew_managed_path(real_target) {
        return package_command;
    }
    if prefers_official_update(tool, LifecycleCommandShell::Posix) {
        let mut update = anchored_official_update_command(tool, bin_path)?;
        // npm-installed Claude / OpenCode delegate updates to npm. Keep the npm 12
        // postinstall and optional dependency settings scoped to this process
        // tree; other installation sources retain their own update policy.
        // Gate on the real target rather than the launcher's source so npm
        // prefixes classified as `system` (Intel Homebrew node, nodejs.org pkg,
        // ~/.npm-global, distro node) are covered too: they have no sibling-npm
        // fallback, so a false-success update there could never self-heal.
        // Bun-installed OpenCode upgrades through bun, not npm.
        let npm_scripts_package = match tool {
            "claude" => Some("@anthropic-ai/claude-code"),
            "opencode" if !real_lower.contains("/.bun/") => Some("opencode-ai"),
            _ => None,
        };
        if let Some(pkg) = npm_scripts_package {
            if real_lower.contains(&format!("/node_modules/{pkg}/")) {
                update = format!("{}{update}", npm_scripts_env_prefix(pkg));
            }
        }
        return Some(match package_command {
            Some(fallback) => chain_update_commands(update, fallback, LifecycleCommandShell::Posix),
            None => update,
        });
    }
    package_command
}

#[cfg(target_os = "windows")]
fn package_manager_anchored_command_from_paths(tool: &str, bin_path: &str) -> Option<String> {
    // omp's npm package can only run under bun; none of npm / Volta / pnpm here installs an omp that
    // runs.
    if tool == "omp" {
        return None;
    }
    let pkg = npm_package_for(tool)?;

    match infer_install_source(Path::new(bin_path)) {
        "volta" => {
            let volta = sibling_bin_with_ext(bin_path, "volta", &["exe", "cmd"])?;
            Some(format!(
                "{} install {pkg}",
                win_quote_path_for_batch(&volta)
            ))
        }
        "pnpm" => {
            let pnpm = sibling_bin_with_ext(bin_path, "pnpm", &["cmd", "exe"])?;
            Some(format!(
                "{} add -g {pkg}@latest",
                win_quote_path_for_batch(&pnpm)
            ))
        }
        // Fallback is the npm family: Scoop / Chocolatey / winget / nvm-windows / MS Store nodejs /
        // system / anything without a recognized dedicated source uses the sibling npm.cmd.
        _ => {
            let npm = sibling_bin_with_ext(bin_path, "npm", &["cmd", "exe"])?;
            Some(format!(
                "{} i -g {pkg}@latest{}",
                win_quote_path_for_batch(&npm),
                npm_install_extra_args(tool)
            ))
        }
    }
}

/// Builds the anchored upgrade command on Windows. Tools confirmed to run silently on this platform use
/// the official CLI self-update first; installs whose write-back location can be confirmed
/// (npm/Volta/pnpm) get a package manager fallback after it. There is no brew/bun/claude-native branch
/// (Windows has no Homebrew, Bun for Windows is still in preview; native Grok uses a PowerShell
/// installer). Scoop/Chocolatey/winget/nvm-windows/MS Store node all count as the npm family: they are
/// only different ways of installing node, and the real idiom for global packages is still the sibling
/// `npm.cmd`.
///
/// Semantic difference from the POSIX version: the POSIX version is a pure function (no filesystem
/// access), while the Windows version reads the filesystem through `sibling_bin_with_ext` to find the
/// extension (`.cmd` vs `.exe`). The Node installer installs `.cmd` and Volta installs `.exe`, which
/// pure string concatenation cannot tell apart. This platform difference is deliberate: tests isolate
/// the filesystem with a tempdir, and the TOCTOU window in production is by design (see the doc of
/// `sibling_bin_with_ext`).
///
/// `real_target` keeps the signature symmetric with the POSIX version and helps recognize native Grok.
/// If Scoop persist anchoring is added later (the real file of a scoop-installed tool is under
/// `<scoop_root>/persist/<app>/...`), the real path should come from here too.
///
/// The key invariant is the same as in the POSIX version: the returned command must use absolute paths
/// and not depend on PATH. A Windows GUI process gets its PATH from the Service Control Manager /
/// explorer.exe, which usually lacks the Volta/pnpm paths under the user's `%LOCALAPPDATA%`; the PATH
/// seen when probing with `$SHELL -lic` and the PATH at execution are asymmetric.
///
/// Decision order (the first match returns):
/// 1. hermes / native Grok -> `<bin_path> update`; the CLI handles its own install environment.
///    MiniMax Code script install -> rerun the official PowerShell installer with `MCODE_INSTALL_DIR`.
///    Codex standalone install -> rerun the official PowerShell installer with `CODEX_INSTALL_DIR` /
///    `CODEX_HOME`.
/// 2. Tools that support official self-update and can run it silently and safely on Windows ->
///    `<bin_path> update/upgrade || call <package manager fallback>`.
/// 3. Other npm tools -> sibling `npm.cmd`/`.exe` with `i -g <pkg>@latest`.
///
/// Sibling detection for the package manager fallback always goes through `sibling_bin_with_ext`
/// (touches the filesystem). When no candidate extension exists there, a tool that supports official
/// self-update still returns `<bin_path> update/upgrade`; only the other tools return None, so the
/// caller falls back to the static command with `anchored=false`.
#[cfg(target_os = "windows")]
fn anchored_command_from_paths(tool: &str, bin_path: &str, real_target: &str) -> Option<String> {
    // Antigravity's native binary updates itself (the Homebrew cask is also marked auto_updates, so
    // `brew upgrade` skips it by default).
    if tool == "hermes" || tool == "agy" {
        return anchored_official_update_command(tool, bin_path);
    }
    if tool == "grok" && is_grok_native_install(bin_path, real_target) {
        return Some(grok_native_update_command(
            anchored_official_update_command(tool, bin_path)?,
        ));
    }
    if tool == "mcode" {
        if let Some(root) = mcode_script_install_root(bin_path, real_target, McodeLayout::Windows) {
            return Some(mcode_installer_update_command(&root));
        }
    }
    if tool == "codex" {
        if let Some(install) = codex_standalone_install(bin_path, real_target) {
            return Some(codex_installer_update_command(&install));
        }
    }
    let package_command = package_manager_anchored_command_from_paths(tool, bin_path);
    if prefers_official_update(tool, LifecycleCommandShell::WindowsBatch) {
        let update = anchored_official_update_command(tool, bin_path)?;
        return Some(match package_command {
            Some(fallback) => {
                chain_update_commands(update, fallback, LifecycleCommandShell::WindowsBatch)
            }
            None => update,
        });
    }
    package_command
}

/// Picks from the enumeration result the installation the command line actually resolves to. It prefers
/// `is_path_default`; otherwise (the PATH default could not be resolved but there is only one
/// installation) it takes that one. Several installations with no default mark give None (nothing to
/// anchor to).
///
/// Shared by all platforms: both the POSIX and the Windows version of `anchored_command_from_paths` are
/// reached through `installs_anchored_command`, which calls this to get the default installation and
/// then its canonicalized real path.
fn default_install(installs: &[ToolInstallation]) -> Option<&ToolInstallation> {
    installs.iter().find(|i| i.is_path_default).or_else(|| {
        if installs.len() == 1 {
            installs.first()
        } else {
            None
        }
    })
}

fn apply_extra_env(cmd: &mut std::process::Command, extra_env: &[(&str, String)]) {
    for (key, value) in extra_env {
        cmd.env(key, value);
    }
}

pub fn run_detected_tool_command_with_timeout(
    tool: &str,
    args: &[&str],
    timeout: Option<std::time::Duration>,
    extra_env: &[(&str, String)],
    working_dir: &Path,
) -> Result<std::process::Output, String> {
    if !VALID_TOOLS.contains(&tool) {
        return Err(format!("Unsupported tool: {tool}"));
    }
    if args.iter().any(|arg| {
        arg.is_empty()
            || !arg
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    }) {
        return Err("Invalid tool command arguments".to_string());
    }

    let deadline = CommandDeadline::from_timeout(timeout);

    #[cfg(target_os = "windows")]
    if let Some(distro) = wsl_distro_for_tool(tool) {
        return run_wsl_tool_command(tool, args, &distro, deadline, extra_env, working_dir);
    }

    // Runtime execution only needs the default entry point. Full installation
    // enumeration runs `--version` for every candidate and belongs to diagnostics.
    let tool_path = locate_default_tool(tool, deadline)?;
    let dir = tool_path
        .parent()
        .ok_or_else(|| format!("Invalid {tool} executable path"))?;
    #[cfg(target_os = "windows")]
    let current_path = effective_path_string();
    // A GUI launch inherits launchd's narrow PATH (/usr/bin:/bin:/usr/sbin:/sbin). A CLI installed by npm
    // is a `#!/usr/bin/env node` script, and node is often not in the tool's own directory (codex in
    // /opt/homebrew/bin and node in /usr/local/bin, for example), so adding only the tool's directory
    // exits 127 (#8653). Add the login shell's PATH as well, as install/upgrade does.
    #[cfg(not(target_os = "windows"))]
    let current_path = {
        let inherited = std::env::var_os("PATH")
            .map(|value| value.to_string_lossy().into_owned())
            .unwrap_or_default();
        match login_shell_path(deadline) {
            Some(login_path) => merge_path_segments(&login_path, &inherited),
            None => inherited,
        }
    };

    #[cfg(target_os = "windows")]
    {
        run_windows_tool_command_capture(
            &tool_path,
            args,
            &format!("{};{current_path}", dir.display()),
            deadline,
            extra_env,
            working_dir,
        )
    }

    #[cfg(not(target_os = "windows"))]
    {
        use std::process::{Command, Stdio};

        let mut cmd = Command::new(&tool_path);
        cmd.args(args)
            .env("PATH", format!("{}:{current_path}", dir.display()))
            .current_dir(working_dir)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        apply_extra_env(&mut cmd, extra_env);
        isolate_child_process_group(&mut cmd);
        let child = cmd
            .spawn()
            .map_err(|e| format!("Failed to run {tool}: {e}"))?;
        wait_child_output(child, deadline)
    }
}

/// Builds the command that runs a local tool's default entry (same lookup rules and PATH completion as
/// [`run_detected_tool_command_with_timeout`]) without setting stdio and without waiting. It is for
/// callers that manage the child process themselves, such as a long-running login that writes to stdin.
/// `timeout` limits only the step that locates the tool. Returns an error when the tool is configured
/// in WSL.
pub fn detected_tool_command(
    tool: &str,
    args: &[&str],
    timeout: std::time::Duration,
) -> Result<std::process::Command, String> {
    if !VALID_TOOLS.contains(&tool) {
        return Err(format!("Unsupported tool: {tool}"));
    }
    let deadline = CommandDeadline::from_timeout(Some(timeout));

    #[cfg(target_os = "windows")]
    if wsl_distro_for_tool(tool).is_some() {
        return Err(format!(
            "{tool} runs in WSL; this action needs it on Windows"
        ));
    }

    let tool_path = locate_default_tool(tool, deadline)?;
    let dir = tool_path
        .parent()
        .ok_or_else(|| format!("Invalid {tool} executable path"))?;

    #[cfg(target_os = "windows")]
    {
        let new_path = format!("{};{}", dir.display(), effective_path_string());
        Ok(build_windows_tool_command(&tool_path, args, &new_path))
    }

    #[cfg(not(target_os = "windows"))]
    {
        let inherited = std::env::var_os("PATH")
            .map(|value| value.to_string_lossy().into_owned())
            .unwrap_or_default();
        let current_path = match login_shell_path(deadline) {
            Some(login_path) => merge_path_segments(&login_path, &inherited),
            None => inherited,
        };
        let mut cmd = std::process::Command::new(&tool_path);
        cmd.args(args)
            .env("PATH", format!("{}:{current_path}", dir.display()));
        isolate_child_process_group(&mut cmd);
        Ok(cmd)
    }
}

#[cfg(target_os = "windows")]
fn run_windows_tool_command_capture(
    tool_path: &Path,
    args: &[&str],
    new_path: &str,
    deadline: Option<CommandDeadline>,
    extra_env: &[(&str, String)],
    working_dir: &Path,
) -> Result<std::process::Output, String> {
    use std::process::Stdio;

    let mut cmd = build_windows_tool_command(tool_path, args, new_path);
    apply_extra_env(&mut cmd, extra_env);
    cmd.current_dir(working_dir)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let child = cmd
        .spawn()
        .map_err(|e| format!("Failed to run tool: {e}"))?;
    wait_child_output(child, deadline)
}

/// Convert `\\wsl$\Distro\home\user\...` / `\\wsl.localhost\...` to a Linux path.
#[cfg(target_os = "windows")]
fn wsl_unc_path_to_linux(path: &Path) -> Option<String> {
    use std::path::{Component, Prefix};

    let mut components = path.components();
    let Component::Prefix(prefix) = components.next()? else {
        return None;
    };
    match prefix.kind() {
        Prefix::UNC(server, _share) | Prefix::VerbatimUNC(server, _share) => {
            let server_name = server.to_string_lossy();
            if !(server_name.eq_ignore_ascii_case("wsl$")
                || server_name.eq_ignore_ascii_case("wsl.localhost"))
            {
                return None;
            }
        }
        _ => return None,
    }

    let mut linux = String::new();
    for component in components {
        match component {
            Component::RootDir => {}
            Component::Normal(part) => {
                linux.push('/');
                linux.push_str(&part.to_string_lossy());
            }
            Component::CurDir | Component::ParentDir | Component::Prefix(_) => return None,
        }
    }
    if linux.is_empty() {
        None
    } else {
        Some(linux)
    }
}

#[cfg(target_os = "windows")]
fn build_wsl_env_argv(extra_env: &[(&str, String)]) -> Result<Vec<String>, String> {
    let mut env_argv = Vec::new();
    for (key, value) in extra_env {
        if key.is_empty()
            || key.contains('=')
            || key.chars().any(|c| c.is_whitespace() || c.is_control())
        {
            return Err(format!("invalid env for {key}"));
        }

        let linux_value = if *key == "OPENCODE_CONFIG_DIR" {
            let Some(value) = wsl_unc_path_to_linux(Path::new(value)) else {
                continue;
            };
            value
        } else {
            value.clone()
        };
        if linux_value.chars().any(char::is_control) {
            return Err(format!("invalid env for {key}"));
        }
        env_argv.push(format!("{key}={linux_value}"));
    }
    Ok(env_argv)
}

#[cfg(target_os = "windows")]
fn build_wsl_tool_command(
    tool: &str,
    args: &[&str],
    deadline: Option<CommandDeadline>,
) -> Result<String, String> {
    let invocation = std::iter::once(tool)
        .chain(args.iter().copied())
        .collect::<Vec<_>>()
        .join(" ");
    let command = format!(
        "for flag in -lic -lc -c; do if \"${{SHELL:-sh}}\" \"$flag\" 'command -v {tool}' >/dev/null 2>&1; then exec \"${{SHELL:-sh}}\" \"$flag\" '{invocation}'; fi; done; exit 127"
    );

    let Some(deadline) = deadline else {
        return Ok(command);
    };
    let remaining = deadline.remaining()?;
    let timeout_arg = format!("{:.3}s", remaining.as_secs_f64());
    Ok(format!(
        "command -v timeout >/dev/null 2>&1 || {{ echo 'timeout is required for bounded CLI execution' >&2; exit 127; }}; exec timeout --signal=TERM --kill-after=1s {timeout_arg} sh -c {}",
        shell_single_quote(&command)
    ))
}

#[cfg(target_os = "windows")]
fn run_wsl_tool_command(
    tool: &str,
    args: &[&str],
    distro: &str,
    deadline: Option<CommandDeadline>,
    extra_env: &[(&str, String)],
    working_dir: &Path,
) -> Result<std::process::Output, String> {
    use std::process::{Command, Stdio};

    if !is_valid_wsl_distro_name(distro) {
        return Err(format!("[WSL:{distro}] invalid distro name"));
    }

    let command = build_wsl_tool_command(tool, args, deadline)?;
    let linux_working_dir = wsl_unc_path_to_linux(working_dir)
        .ok_or_else(|| format!("[WSL:{distro}] invalid working directory"))?;
    let env_argv = build_wsl_env_argv(extra_env).map_err(|e| format!("[WSL:{distro}] {e}"))?;

    let mut cmd = Command::new("wsl.exe");
    cmd.arg("-d")
        .arg(distro)
        .arg("--cd")
        .arg(linux_working_dir)
        .arg("--");
    if !env_argv.is_empty() {
        cmd.arg("env");
        for item in &env_argv {
            cmd.arg(item);
        }
    }
    cmd.args(["sh", "-c", &command])
        .creation_flags(CREATE_NO_WINDOW)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let child = cmd
        .spawn()
        .map_err(|e| format!("[WSL:{distro}] failed to run {tool}: {e}"))?;
    let output = wait_child_output(child, deadline).map_err(|e| {
        if e.starts_with("Command timed out") {
            format!("[WSL:{distro}] {e}")
        } else {
            e
        }
    })?;
    if output.status.code() == Some(124) {
        return Err(format!(
            "[WSL:{distro}] {}",
            deadline
                .map(CommandDeadline::timeout_error)
                .unwrap_or_else(|| "Command timed out".to_string())
        ));
    }
    Ok(output)
}

/// Builds the anchored upgrade command from an already enumerated list of installations, reusing the
/// enumeration result to avoid probing twice. It reads the `inst.real` that enumeration canonicalized
/// and stored, and does not canonicalize again. That removes a redundant syscall and guarantees that
/// enumeration and anchoring see the same real path (a symlink swapped between two canonicalize calls
/// would anchor to a different target).
///
/// Shared by all platforms: `anchored_command_from_paths` itself is one of two cfg variants (five
/// branches on POSIX, three on Windows); this function only picks the default installation and
/// forwards.
fn installs_anchored_command(tool: &str, installs: &[ToolInstallation]) -> Option<String> {
    let inst = default_install(installs)?;
    let real = inst.real.to_string_lossy();
    // Repair for a broken Codex platform package: with the main package present but the platform binary
    // missing, codex cannot run (runnable=false), and the normally anchored `npm i -g @latest` is a no-op
    // that fixes nothing, so reinstall with uninstall+install to restore the platform binary. This
    // applies only to node manager sources that anchor to a sibling npm (codex_repair_command narrows by
    // source/real; brew/volta/bun/system go back to the source-specific anchoring below, so npm is not
    // wrongly used to reinstall them). A normal upgrade with runnable=true also takes the ordinary
    // anchoring path below (and since codex is not in prefers_official_update, it never runs the
    // `codex update` whose false success would hide the damage).
    // Only a `--version` that really exited with an error counts: an install whose probe timed out or
    // failed to launch may be healthy, and uninstalling first loses the old version if the install then
    // fails, whereas a failed plain `npm i -g` is rolled back by npm and the old version remains.
    if tool == "codex" && !inst.runnable && inst.exited_with_error {
        if let Some(cmd) = codex_repair_command(&inst.path, &real) {
            return Some(cmd);
        }
    }
    // A MiniMax Code script install is claimed by its receipt (this reads the filesystem, so it is not in
    // the pure function `anchored_command_from_paths`). Otherwise a custom `MCODE_INSTALL_DIR` would
    // fall back to global `npm i -g`: a single installation shows no confirmation, so it would silently
    // upgrade some other location while the version the command line actually uses stays the same.
    if tool == "mcode" {
        if let Some(root) = [inst.path.as_str(), real.as_ref()]
            .into_iter()
            .find_map(|entry| mcode_receipt_install_root(entry, McodeLayout::NATIVE))
        {
            return Some(mcode_installer_update_command(&root));
        }
    }
    // The version comes from the `--version` probe, so this check lives here and not in the path-only
    // `anchored_command_from_paths`.
    if tool == "kimi" && kimi_upgrade_ignores_yes(inst.version.as_deref()) {
        if let Some(cmd) = kimi_legacy_update_command(&inst.path, &real) {
            return Some(cmd);
        }
    }
    anchored_command_from_paths(tool, &inst.path, &real)
}

/// Returns the static command: the official CLI self-update where the platform can run it silently and
/// safely, then `||`, then `npm i -g <pkg>@latest` or the official installer. Anchoring falls back to it
/// when no default installation can be found; the npm fallback is still the old behavior of installing
/// with the first npm on PATH.
fn static_fallback_command_for(tool: &str, action: ToolLifecycleAction) -> String {
    tool_action_shell_command(tool, action).unwrap_or_default()
}

fn static_fallback_command(tool: &str) -> String {
    static_fallback_command_for(tool, ToolLifecycleAction::Update)
}

/// The resolved upgrade command. Plan (frontend confirmation and display) and execute (the real run)
/// both use `resolve_update_command`, so the two always decide the same way.
#[derive(Debug, PartialEq, Eq)]
enum UpdateCommand {
    /// Anchored to the installation the command line actually resolves to.
    Anchored(String),
    /// The default installation cannot be located, or its channel is not recognized but it may be
    /// managed by npm (scripts such as asdf/nodenv shims): use the static command, keeping the old
    /// behavior.
    Static(String),
    /// The default installation is a native executable outside `node_modules`: npm does not manage it,
    /// and which installer put it there is unknown (winget, Scoop, Nix, a manually downloaded binary,
    /// and so on). Falling back to a bare `npm i -g` would only install a second, npm copy, which is
    /// either shadowed by the native one (the version number does not move) or replaces it (#7650). So
    /// nothing is run, and the frontend tells the user to upgrade the way the tool was installed.
    Unmanaged,
}

fn resolve_update_command(tool: &str, installs: &[ToolInstallation]) -> UpdateCommand {
    #[cfg(windows)]
    if is_claude_desktop_update(tool, installs) {
        return UpdateCommand::Unmanaged;
    }
    if let Some(command) = installs_anchored_command(tool, installs) {
        return UpdateCommand::Anchored(command);
    }
    if default_install(installs).is_some_and(is_unmanaged_native_install) {
        return UpdateCommand::Unmanaged;
    }
    UpdateCommand::Static(static_fallback_command(tool))
}

#[cfg(windows)]
fn is_claude_desktop_update(tool: &str, installs: &[ToolInstallation]) -> bool {
    if tool != "claude" {
        return false;
    }
    if installs.is_empty() {
        return claude_desktop::current_version().is_some();
    }
    default_install(installs).is_some_and(|install| install.source == claude_desktop::MANAGER)
}

/// Reports whether an installation is a native executable whose real path is outside `node_modules`;
/// nothing else counts. The real path of an npm global package is always under `node_modules/<pkg>/`
/// (mostly a JS entry; a few packages keep a native binary inside the package). asdf / nodenv shims and
/// the `.cmd` of npm on Windows are text scripts and do not count either: an npm global package may
/// well be behind them, refusing them would hurt valid installs, and they keep the old static command.
fn is_unmanaged_native_install(inst: &ToolInstallation) -> bool {
    let real = inst
        .real
        .to_string_lossy()
        .replace('\\', "/")
        .to_ascii_lowercase();
    !real.contains("/node_modules/") && is_native_executable(&inst.real)
}

/// Recognizes a native executable by its file header: ELF, Mach-O (single-architecture / universal),
/// Windows PE.
fn is_native_executable(path: &Path) -> bool {
    use std::io::Read;

    let mut magic = [0u8; 4];
    let read = std::fs::File::open(path).and_then(|mut file| file.read_exact(&mut magic));
    if read.is_err() {
        return false;
    }
    matches!(
        magic,
        [0x7f, b'E', b'L', b'F']
            | [0xcf, 0xfa, 0xed, 0xfe]
            | [0xce, 0xfa, 0xed, 0xfe]
            | [0xfe, 0xed, 0xfa, 0xcf]
            | [0xfe, 0xed, 0xfa, 0xce]
            | [0xca, 0xfe, 0xba, 0xbe]
    ) || magic.starts_with(b"MZ")
}

/// Builds the last-resort error for the execute path. In the normal flow the frontend has already
/// skipped the tool based on the probe's `unmanaged` and shown a localized hint; this is reached only
/// when the probe failed and the frontend executed directly.
fn unmanaged_update_error(tool: &str, installs: &[ToolInstallation]) -> String {
    #[cfg(windows)]
    if is_claude_desktop_update(tool, installs) {
        return claude_desktop::MANAGED_NOTICE.into();
    }
    let path = default_install(installs)
        .map(|inst| inst.path.as_str())
        .unwrap_or_default();
    format!(
        "{} at {path} was not installed by npm or a recognized installer; update it the way it was installed",
        tool_display_name(tool)
    )
}

/// Builds the command for a fresh install: tools with an official installer use the short-circuit chain
/// "upstream recommended || npm fallback", and other tools pass through to the static install command.
/// The update fallback runs the official CLI self-update first where the platform can run it silently
/// and safely, but the install side must not run `tool update` first, or the "install when not
/// installed" path would go through one extra pointless failure.
///
/// Design rationale:
/// - An install has no anchor (it starts from nothing), but the upstream recommended method is a fact:
///   Anthropic, xAI and SST (OpenCode) all list their own native installer as the first choice and npm
///   as the alternative. Recording that here lets the install table and the anchoring decision tree on
///   the update side share the same upstream facts.
/// - Hermes uses the official installer, which avoids the Python >=3.11 and pyenv `python` shim
///   problems of installing with the system Python/pip. Its update path uses `<hermes> update` when an
///   installed CLI can be anchored. Hermes has no npm package, so its install side gets no `||`
///   fallback: when the upstream installer is unreachable, the only option is to wait.
/// - For tools that have an npm package (claude/grok/opencode/mcode), the short-circuit chain (POSIX
///   `||`) makes sure the install still succeeds when the official script is unreachable or blocked by
///   a firewall, by falling back to a bare `npm i -g`. The official scripts themselves use no pipe, so
///   this path does not depend on an outer `pipefail` in the `sh -c` subshell of WSL either.
/// - On Windows the native Claude/OpenCode installers are not enabled (both are bash scripts). Grok and
///   MiniMax Code use their official PowerShell installers and keep the npm fallback as well. WSL,
///   being a Linux environment, reuses this POSIX install priority.
fn installer_with_npm_fallback(installer: &str, tool: &str) -> String {
    match npm_install_command_for(tool) {
        Some(npm) => chain_update_commands(
            installer.to_string(),
            npm.to_string(),
            LifecycleCommandShell::Posix,
        ),
        None => installer.to_string(),
    }
}

fn posix_install_command_for(tool: &str) -> String {
    match tool {
        "claude" => installer_with_npm_fallback(CLAUDE_INSTALL_UNIX, tool),
        // OpenAI's installer puts `codex` in ~/.local/bin and adds that to PATH when it is missing; npm alone installs
        // into the global prefix of whichever Node it finds, which is often not on PATH (a Node from a version manager
        // or a tarball), so the install "succeeds" and Codex still cannot be found. npm stays the fallback. No prompts:
        // it runs without a terminal.
        "codex" => installer_with_npm_fallback(
            &format!("CODEX_NON_INTERACTIVE=1 {CODEX_INSTALL_UNIX}"),
            tool,
        ),
        // Grok's npm fallback switches the user's distribution mode (the package's postinstall sets
        // `[cli] installer` in `~/.grok/config.toml` to `npm`, after which `grok update` always goes
        // through npm and implicitly depends on node). It is kept anyway: when the official installer is
        // unreachable (a firewall, or x.ai blocked) it is the only way out, and the side effect heals
        // itself: the official installer after `||` in `grok_native_update_command` overwrites
        // `installer` back to `internal` when the npm path has a problem (see the measurements recorded
        // in that function's doc).
        "grok" => installer_with_npm_fallback(GROK_INSTALL_UNIX, tool),
        "opencode" => installer_with_npm_fallback(OPENCODE_INSTALL_UNIX, tool),
        "mcode" => installer_with_npm_fallback(MCODE_INSTALL_UNIX, tool),
        "hermes" => HERMES_INSTALL_UNIX.to_string(),
        "kimi" => KIMI_INSTALL_UNIX.to_string(),
        "omp" => OMP_INSTALL_UNIX.to_string(),
        "agy" => AGY_INSTALL_UNIX.to_string(),
        "cursor-agent" => CURSOR_INSTALL_UNIX.to_string(),
        _ => static_fallback_command_for(tool, ToolLifecycleAction::Install),
    }
}

#[cfg(not(target_os = "windows"))]
fn install_command_for(tool: &str) -> String {
    posix_install_command_for(tool)
}

/// Computes a tool's upgrade command and whether it needs confirmation. One implementation serves all
/// platforms:
/// - A tool on Windows that lives in WSL (its override is a `\\wsl$\<distro>\...` UNC path) always
///   plans its upgrade with the POSIX static command and no anchoring. An anchored command is an
///   absolute path on the Windows host, which is completely invalid once it crosses the `wsl.exe`
///   boundary into the distro's filesystem, and `enumerate_tool_installations` does not look into the
///   WSL filesystem, so there is nothing to anchor to. This case short-circuits explicitly to
///   `(unix_static, false, false)`, and the frontend shows no confirmation.
///   It must use `wsl_tool_action_shell_command` (the unix version) and not `static_fallback_command`:
///   the latter reads `tool_action_shell_command`, which on a Windows target returns the PowerShell
///   installer for hermes, and that does not apply across wsl.exe. The WSL branch of
///   `build_tool_action_line` uses the same wrapper, so the command the plan shows the frontend matches
///   the command actually written to the .bat for execution.
/// - Other platforms and native Windows tools go through `resolve_update_command`: a match is anchored;
///   None (no default, missing sibling, and so on) gives the static fallback with `anchored=false`,
///   from which the frontend shows the honest "default entry cannot be determined" message; a default
///   installation that is a native executable of unrecognized channel gives `Unmanaged`, and the
///   frontend skips it and tells the user to upgrade the way it was installed.
fn plan_command_for(tool: &str, installs: &[ToolInstallation]) -> (UpdateCommand, bool) {
    #[cfg(target_os = "windows")]
    {
        if wsl_distro_for_tool(tool).is_some() {
            let cmd = wsl_tool_action_shell_command(tool, ToolLifecycleAction::Update)
                .unwrap_or_default();
            return (UpdateCommand::Static(cmd), false);
        }
    }
    (resolve_update_command(tool, installs), installs.len() >= 2)
}

/// Reports whether multiple installations are a real conflict: two or more installations, and either
/// their versions differ or some can run while others cannot. Two copies of the same version that both
/// run are not a conflict (the user is not bothered). The diagnosis display is decided by this.
fn is_conflicting(installs: &[ToolInstallation]) -> bool {
    if installs.len() < 2 {
        return false;
    }
    let distinct_versions: std::collections::HashSet<&Option<String>> =
        installs.iter().map(|i| &i.version).collect();
    let runnable_mixed =
        installs.iter().any(|i| i.runnable) && installs.iter().any(|i| !i.runnable);
    distinct_versions.len() > 1 || runnable_mixed
}

/// Result of one probe of where a tool is installed: every installation found plus the verdicts derived
/// from them. It serves two paths: the diagnosis display (`is_conflict`) and the upgrade confirmation
/// (`needs_confirmation`/`command`/`anchored`). Fields stay snake_case (like `ToolInstallation`); the
/// frontend reads them by the same names.
#[derive(Debug, serde::Serialize)]
pub struct ToolInstallationReport {
    tool: String,
    /// Every installation of the tool found by enumeration.
    installs: Vec<ToolInstallation>,
    /// Strict threshold: two or more installations, and versions differ or runnable states are mixed.
    /// The diagnosis button and the automatic follow-up diagnosis show a conflict based on it.
    is_conflict: bool,
    /// Loose threshold: two or more installations. The upgrade confirmation dialog is shown based on it
    /// (an upgrade changes only one installation, so the user should know whenever there are several).
    needs_confirmation: bool,
    /// The upgrade command that will run after anchoring (display only: on execution the backend
    /// generates it again and does not trust what the frontend sends back).
    command: String,
    /// Whether the command was anchored to one specific installation. false means it fell back to the
    /// bare fallback command (the installation the command line resolves to could not be determined, or
    /// it has no sibling npm); the frontend then shows the honest "default entry cannot be determined"
    /// message.
    anchored: bool,
    /// The default installation is a native executable whose install channel is not recognized (see
    /// `UpdateCommand::Unmanaged`). No upgrade is run and `command` is empty; the frontend skips the
    /// tool and tells the user to upgrade the way it was installed.
    unmanaged: bool,
}

/// Probes where each tool is installed: enumerates all installations, marks conflicts and builds the
/// anchored upgrade command. Read-only, no side effects. The diagnosis button, the confirmation before
/// an upgrade and the follow-up diagnosis after an upgrade all share this command and each take the
/// fields they need, so the same enumeration result does not get several scattered sets of downstream
/// verdicts.
pub async fn probe_tool_installations(
    tools: Vec<String>,
) -> Result<Vec<ToolInstallationReport>, String> {
    let requested = normalize_requested_tools(&tools);
    if requested.is_empty() {
        return Err("No supported tools selected".to_string());
    }
    tokio::task::spawn_blocking(move || {
        requested
            .into_iter()
            .map(|tool| {
                let installs = enumerate_tool_installations(tool);
                let (update, needs_confirmation) = plan_command_for(tool, &installs);
                let (command, anchored, unmanaged) = match update {
                    UpdateCommand::Anchored(command) => (command, true, false),
                    UpdateCommand::Static(command) => (command, false, false),
                    UpdateCommand::Unmanaged => (String::new(), false, true),
                };
                let is_conflict = is_conflicting(&installs);
                ToolInstallationReport {
                    tool: tool.to_string(),
                    installs,
                    is_conflict,
                    needs_confirmation,
                    command,
                    anchored,
                    unmanaged,
                }
            })
            .collect()
    })
    .await
    .map_err(|e| format!("probe task join error: {e}"))
}

/// Lists each tool's path, install source and multiple installations for the "Apps" page. It is the
/// same enumeration as the pre-check before an upgrade; it is a separate command only so that the
/// display when the page opens and the pre-check when upgrade is clicked are invoked separately.
pub async fn list_tool_installations(
    tools: Vec<String>,
) -> Result<Vec<ToolInstallationReport>, String> {
    probe_tool_installations(tools).await
}

/// Reports whether this tool's config directory points into WSL (possible only on Windows).
pub fn tool_runs_in_wsl(tool: &str) -> bool {
    #[cfg(target_os = "windows")]
    {
        wsl_distro_for_tool(tool).is_some()
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = tool;
        false
    }
}

#[cfg(test)]
mod tests {

    #[test]
    fn shell_command_missing_matches_shell_formats_only() {
        assert!(is_shell_command_missing(
            "bash: line 1: claude: command not found",
            "claude"
        ));
        assert!(is_shell_command_missing(
            "zsh:1: command not found: claude",
            "claude"
        ));
        assert!(is_shell_command_missing(
            "sh: 1: claude: not found",
            "claude"
        ));
        assert!(is_shell_command_missing(
            "fish: Unknown command: claude",
            "claude"
        ));
        assert!(!is_shell_command_missing(
            "Error: Cannot find module 'x'\nmodule not found",
            "claude"
        ));
        assert!(!is_shell_command_missing("config file not found", "claude"));
    }
    use super::*;
    use indexmap::IndexSet;
    #[cfg(target_os = "windows")]
    use shoal_base::env::merge_path_segments_win;
    use shoal_base::env::{extend_existing_child_search_paths, push_unique_path};

    #[tokio::test]
    async fn lifecycle_coordinator_serializes_writes_and_rejects_duplicate_tools() {
        let coordinator = Arc::new(ToolLifecycleCoordinator::default());
        let output_dir = tempfile::tempdir().unwrap();
        let output = output_dir.path().join("installed.txt");
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (finish_tx, finish_rx) = std::sync::mpsc::channel();
        let first = {
            let coordinator = coordinator.clone();
            let output = output.clone();
            tokio::spawn(async move {
                coordinator
                    .run(vec!["codex"], move |_| {
                        started_tx.send(()).unwrap();
                        finish_rx.recv().unwrap();
                        std::fs::write(output, "codex").unwrap();
                        Ok(())
                    })
                    .await
            })
        };
        started_rx.await.unwrap();

        // An independent caller (for example a page that was remounted) must not start again a tool that is
        // already running.
        assert_eq!(
            coordinator
                .run(vec!["codex"], |_| panic!("duplicate must not execute"))
                .await
                .unwrap_err(),
            "TOOL_ACTION_IN_PROGRESS"
        );
        // When a batch fails to take some of its locks, the tool locks it already took must be released as
        // well.
        assert!(coordinator
            .run(vec!["claude", "codex"], |_| panic!(
                "batch must not execute"
            ))
            .await
            .is_err());

        let second_output = output.clone();
        let second = coordinator.run(vec!["claude"], move |_| {
            assert_eq!(std::fs::read_to_string(&second_output).unwrap(), "codex");
            std::fs::write(second_output, "codex,claude").unwrap();
            Ok(())
        });
        tokio::pin!(second);
        assert!(futures::poll!(second.as_mut()).is_pending());
        assert!(!output.exists(), "first write has not finished yet");
        assert_eq!(
            coordinator
                .run(vec!["claude"], |_| panic!(
                    "queued duplicate must not execute"
                ))
                .await
                .unwrap_err(),
            "TOOL_ACTION_IN_PROGRESS"
        );

        finish_tx.send(()).unwrap();
        first.await.unwrap().unwrap();
        second.await.unwrap();
        assert_eq!(std::fs::read_to_string(output).unwrap(), "codex,claude");
    }

    #[tokio::test]
    async fn lifecycle_coordinator_reports_queue_only_while_waiting() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let coordinator = Arc::new(ToolLifecycleCoordinator::default());
        let queued = Arc::new(AtomicUsize::new(0));
        let notice = |count: &Arc<AtomicUsize>| {
            let count = count.clone();
            move || {
                count.fetch_add(1, Ordering::SeqCst);
            }
        };

        // Nothing else is being written: it runs at once and is never said to be queued
        coordinator
            .run_with_queue_notice(vec!["codex"], notice(&queued), |_| Ok(()))
            .await
            .unwrap();
        assert_eq!(queued.load(Ordering::SeqCst), 0);

        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (finish_tx, finish_rx) = std::sync::mpsc::channel::<()>();
        let first = {
            let coordinator = coordinator.clone();
            tokio::spawn(async move {
                coordinator
                    .run(vec!["codex"], move |_| {
                        started_tx.send(()).unwrap();
                        finish_rx.recv().unwrap();
                        Ok(())
                    })
                    .await
            })
        };
        started_rx.await.unwrap();
        let second = coordinator.run_with_queue_notice(vec!["claude"], notice(&queued), |_| Ok(()));
        tokio::pin!(second);
        assert!(futures::poll!(second.as_mut()).is_pending());
        assert_eq!(queued.load(Ordering::SeqCst), 1);

        finish_tx.send(()).unwrap();
        first.await.unwrap().unwrap();
        second.await.unwrap();
        assert_eq!(queued.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn lifecycle_coordinator_keeps_running_locks_when_caller_is_cancelled() {
        let coordinator = Arc::new(ToolLifecycleCoordinator::default());
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (finish_tx, finish_rx) = std::sync::mpsc::channel();
        let first = {
            let coordinator = coordinator.clone();
            tokio::spawn(async move {
                coordinator
                    .run(vec!["codex"], move |_| {
                        started_tx.send(()).unwrap();
                        finish_rx.recv().unwrap();
                        Ok(())
                    })
                    .await
            })
        };
        started_rx.await.unwrap();
        first.abort();
        assert!(first.await.unwrap_err().is_cancelled());
        assert!(coordinator
            .run(vec!["codex"], |_| panic!(
                "running duplicate must not execute"
            ))
            .await
            .is_err());

        {
            let cancelled = coordinator.run(vec!["claude"], |_| {
                panic!("cancelled queued operation must not execute")
            });
            tokio::pin!(cancelled);
            assert!(futures::poll!(cancelled.as_mut()).is_pending());
        }
        // A queued request that has not started can be retried after it is cancelled, but the retry still has
        // to wait for the running child task to exit.
        let retry = coordinator.run(vec!["claude"], |_| Ok(()));
        tokio::pin!(retry);
        assert!(futures::poll!(retry.as_mut()).is_pending());
        finish_tx.send(()).unwrap();
        retry.await.unwrap();
        coordinator.run(vec!["codex"], |_| Ok(())).await.unwrap();
    }

    #[tokio::test]
    async fn lifecycle_coordinator_releases_locks_after_error_or_panic() {
        let coordinator = ToolLifecycleCoordinator::default();
        assert_eq!(
            coordinator
                .run(vec!["claude"], |_| Err("installer failed".to_string()))
                .await,
            Err("installer failed".to_string())
        );
        coordinator.run(vec!["claude"], |_| Ok(())).await.unwrap();
        assert!(coordinator
            .run(vec!["claude"], |_| panic!("installer panicked"))
            .await
            .unwrap_err()
            .contains("tool lifecycle task join error"));
        coordinator.run(vec!["claude"], |_| Ok(())).await.unwrap();
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn concurrent_lifecycle_runs_use_independent_scripts() {
        let output_dir = tempfile::tempdir().unwrap();
        let outputs = [
            output_dir.path().join("first.txt"),
            output_dir.path().join("second.txt"),
        ];
        let barrier = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            for output in &outputs {
                let barrier = &barrier;
                scope.spawn(move || {
                    let command = format!("@echo off\r\n>\"{}\" echo %~f0\r\n", output.display());
                    barrier.wait();
                    let progress = ToolLifecycleProgress::noop();
                    run_tool_lifecycle_silently(&command, "tool_update", &progress).unwrap();
                });
            }
        });
        let script_paths =
            outputs.map(|output| PathBuf::from(std::fs::read_to_string(output).unwrap().trim()));
        assert_ne!(script_paths[0], script_paths[1]);
        for script_path in script_paths {
            assert!(!script_path.exists(), "temporary script must be cleaned up");
            assert!(
                !script_path.parent().unwrap().exists(),
                "temporary directory must be cleaned up"
            );
        }
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_lifecycle_restores_user_path_for_npm_and_its_child() {
        let root = tempfile::tempdir().unwrap();
        let npm_dir = root.path().join("npm 用户 & tools");
        let node_dir = root.path().join("node 用户 tools");
        std::fs::create_dir_all(&npm_dir).unwrap();
        std::fs::create_dir_all(&node_dir).unwrap();
        std::fs::write(
            npm_dir.join("npm.cmd"),
            "@echo off\r\ncmd /D /C shoal_workbench_lifecycle_test_node.cmd\r\nexit /b %errorlevel%\r\n",
        )
        .unwrap();
        std::fs::write(
            node_dir.join("shoal_workbench_lifecycle_test_node.cmd"),
            "@echo restored-user-path\r\n@exit /b 0\r\n",
        )
        .unwrap();
        let script = root.path().join("update.bat");
        std::fs::write(&script, "@echo off\r\ncall npm --version\r\n").unwrap();

        // Model an MSI-launched process with only the system directory on PATH.
        // Inject the registry contribution without modifying the real registry
        // or the test runner's process environment.
        let system_path = PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32");
        let inherited = system_path.to_str().unwrap();
        let user_path = format!("{};{}", npm_dir.display(), node_dir.display());
        let effective = merge_path_segments_win(&[inherited, &user_path]);
        let parent_path = std::env::var_os("PATH");

        let missing = windows_lifecycle_command(&script, inherited)
            .current_dir(root.path())
            .output()
            .unwrap();
        assert!(
            !missing.status.success(),
            "npm must be absent on the narrow PATH"
        );

        let restored = windows_lifecycle_command(&script, &effective)
            .current_dir(root.path())
            .output()
            .unwrap();
        assert!(restored.status.success(), "{restored:?}");
        assert_eq!(
            decode_command_output(&restored.stdout).trim(),
            "restored-user-path"
        );
        assert_eq!(std::env::var_os("PATH"), parent_path);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_lifecycle_preserves_process_path_priority_and_failure() {
        let root = tempfile::tempdir().unwrap();
        let preferred = root.path().join("process tools");
        let fallback = root.path().join("registry tools");
        std::fs::create_dir_all(&preferred).unwrap();
        std::fs::create_dir_all(&fallback).unwrap();
        std::fs::write(
            preferred.join("npm.cmd"),
            "@echo process-npm-failed 1>&2\r\n@exit /b 23\r\n",
        )
        .unwrap();
        std::fs::write(
            fallback.join("npm.cmd"),
            "@echo registry-npm\r\n@exit /b 0\r\n",
        )
        .unwrap();
        let script = root.path().join("update.bat");
        std::fs::write(&script, "@echo off\r\ncall npm --version\r\n").unwrap();
        let effective =
            merge_path_segments_win(&[preferred.to_str().unwrap(), fallback.to_str().unwrap()]);

        // Assert on the whole stderr. When the temp directory is under \\wsl.localhost (WSL2 nightly) and is
        // the working directory, cmd first prints "UNC paths are not supported" to stderr, so the system
        // directory is used as the working directory instead.
        let output = windows_lifecycle_command(&script, &effective)
            .current_dir(std::env::var_os("SystemRoot").unwrap())
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(23));
        assert_eq!(
            finish_lifecycle_output(&output).unwrap_err(),
            "process-npm-failed"
        );
    }

    /// Normal path of the probe helper: spawn (including the pre_exec setsid) starts the child and its output
    /// is captured. `/bin/echo --version` exits successfully at once on both macOS and Linux.
    #[cfg(not(target_os = "windows"))]
    #[test]
    fn probe_version_command_captures_healthy_tool_output() {
        let out = run_probe_version_command(Path::new("/bin/echo"), std::ffi::OsStr::new(""))
            .expect("probe of /bin/echo should succeed");
        assert!(out.status.success());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn wsl_env_allows_spaces_in_unc_config_path() {
        let extra_env = [
            (
                "OPENCODE_CONFIG_DIR",
                r"\\wsl$\Ubuntu\home\Jane Doe\.config\opencode".to_string(),
            ),
            ("OPENCODE_DISABLE_PROJECT_CONFIG", "true".to_string()),
        ];

        assert_eq!(
            build_wsl_env_argv(&extra_env).unwrap(),
            vec![
                "OPENCODE_CONFIG_DIR=/home/Jane Doe/.config/opencode".to_string(),
                "OPENCODE_DISABLE_PROJECT_CONFIG=true".to_string(),
            ]
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn wsl_env_skips_host_config_path() {
        let extra_env = [
            (
                "OPENCODE_CONFIG_DIR",
                r"C:\Users\Jane Doe\.config\opencode".to_string(),
            ),
            ("OPENCODE_DISABLE_PROJECT_CONFIG", "true".to_string()),
        ];

        assert_eq!(
            build_wsl_env_argv(&extra_env).unwrap(),
            vec!["OPENCODE_DISABLE_PROJECT_CONFIG=true".to_string()]
        );
    }

    #[test]
    fn version_probe_sentinel_drops_shell_startup_output() {
        assert_eq!(
            version_probe_payload("claude"),
            "echo __SHOAL_WORKBENCH_VERSION__; claude --version"
        );

        // Ubuntu's update-motd prints the MOTD in the first interactive login shell of the day, and taking
        // the first version number in the whole output would give 24.04.4 (#7347).
        let motd = "Welcome to Ubuntu 24.04.4 LTS (GNU/Linux 6.6.87.2-microsoft-standard-WSL2 x86_64)\n\n * Documentation:  https://help.ubuntu.com\n__SHOAL_WORKBENCH_VERSION__\n2.1.270 (Claude Code)";
        assert_eq!(after_version_sentinel(motd), "2.1.270 (Claude Code)");

        // The fallback chain `-lic || -lc || -c` prints the sentinel several times: take what follows the
        // last one.
        let chained =
            "__SHOAL_WORKBENCH_VERSION__\nbash: warning\n__SHOAL_WORKBENCH_VERSION__\n1.2.3";
        assert_eq!(after_version_sentinel(chained), "1.2.3");

        // An OSC sequence has no newline and is glued right in front of the sentinel (the address is from the
        // RFC 5737 documentation range).
        let glued =
            "\x1b]1337;RemoteHost=user@198.51.100.23\x07__SHOAL_WORKBENCH_VERSION__\n0.154.0";
        assert_eq!(after_version_sentinel(glued), "0.154.0");

        // A tool that prints its version to stderr: nothing follows the sentinel, and the caller falls back
        // to stderr.
        assert_eq!(after_version_sentinel("__SHOAL_WORKBENCH_VERSION__\n"), "");

        // No sentinel (the shell failed before it ran the payload): the input is returned as is, behavior
        // unchanged.
        assert_eq!(
            after_version_sentinel("sh: 1: bad: not found"),
            "sh: 1: bad: not found"
        );
    }

    #[test]
    fn test_extract_version() {
        assert_eq!(extract_version("claude 1.0.20"), "1.0.20");
        assert_eq!(extract_version("v2.3.4-beta.1"), "2.3.4-beta.1");
        // Hermes main/canary development builds: keep the local version segment, so the front end can
        // recognize them and not report a false upgrade.
        assert_eq!(
            extract_version("Hermes Agent v0.22.1+238.g8211bb9 (2026.9.24) · upstream 8211bb96"),
            "0.22.1+238.g8211bb9"
        );
        assert_eq!(extract_version("no version here"), "no version here");
    }

    #[test]
    fn local_versions_are_dev_builds_and_incomparable() {
        // A development build (git describe output or a development channel marker) cannot be compared with
        // any version.
        assert!(parse_semver("0.22.1+238.g8211bb9").is_none());
        assert!(parse_semver("0.22.1+canary.20261015T070051Z").is_none());
        assert!(compare_semver("0.22.2", "0.22.1+238.g8211bb9").is_none());
        assert!(compare_semver("0.22.1+238.g8211bb9", "0.22.1").is_none());
        // Ordinary semver build metadata is ignored, as the spec says, and the comparison goes on as usual.
        assert_eq!(parse_semver("1.0.0+linux.1"), Some(([1, 0, 0], vec![])));
        assert_eq!(
            compare_semver("1.0.1", "1.0.0+linux.1"),
            Some(std::cmp::Ordering::Greater)
        );
        // Releases and prereleases are not affected.
        assert_eq!(
            compare_semver("0.22.2", "0.22.1"),
            Some(std::cmp::Ordering::Greater)
        );
        assert_eq!(
            compare_semver("2.1.156-beta.1", "2.1.156"),
            Some(std::cmp::Ordering::Less)
        );
    }

    #[test]
    fn github_release_version_prefers_semver_in_name_over_calendar_tag() {
        // Official Hermes releases: the tag is calendar style and the semantic version is only in the name;
        // since 2026-08-19 there is also an extra v inside the parentheses.
        for (name, tag, want) in [
            ("Hermes Agent v0.20.4 (2026.8.18)", "v2026.8.18", "0.20.4"),
            ("Hermes Agent v0.21.0 (v2026.8.31)", "v2026.8.31", "0.21.0"),
            (
                "Hermes Agent v0.20.3 (2026.8.16.2)",
                "v2026.8.16.2",
                "0.20.3",
            ),
        ] {
            let json = serde_json::json!({ "name": name, "tag_name": tag });
            assert_eq!(
                github_release_version_from_json(&json).as_deref(),
                Some(want),
                "{name}"
            );
        }
    }

    #[test]
    fn github_release_version_falls_back_to_semver_tag() {
        // opencode: name == tag, so going by the name or by the tag gives the same result.
        let named = serde_json::json!({ "name": "v1.18.18", "tag_name": "v1.18.18" });
        assert_eq!(
            github_release_version_from_json(&named).as_deref(),
            Some("1.18.18")
        );
        let prose = serde_json::json!({ "name": "August refresh", "tag_name": "v1.18.18" });
        assert_eq!(
            github_release_version_from_json(&prose).as_deref(),
            Some("1.18.18")
        );
        let unnamed = serde_json::json!({ "tag_name": "v1.2.3" });
        assert_eq!(
            github_release_version_from_json(&unnamed).as_deref(),
            Some("1.2.3")
        );
    }

    #[test]
    fn github_release_version_rejects_calendar_versions_and_rate_limit_body() {
        // Both name and tag hold only calendar-style numbers: 2026.8.31 must not be taken as a version number
        // (the front end would report "update available" forever).
        let calendar = serde_json::json!({
            "name": "Hermes Agent (2026.8.31)",
            "tag_name": "v2026.8.31"
        });
        assert_eq!(github_release_version_from_json(&calendar), None);
        let four_seg = serde_json::json!({ "tag_name": "v2026.8.16.2" });
        assert_eq!(github_release_version_from_json(&four_seg), None);
        // GitHub's unauthenticated rate-limit response has only message / documentation_url.
        let limited = serde_json::json!({
            "message": "API rate limit exceeded for 1.2.3.4.",
            "documentation_url": "https://docs.github.com/rest"
        });
        assert_eq!(github_release_version_from_json(&limited), None);
        assert_eq!(
            github_release_version_from_json(&serde_json::json!({})),
            None
        );
    }

    #[test]
    fn hermes_pypi_fallback_is_hidden_when_local_leads() {
        let pypi = || Some("0.19.0".to_string());
        // GitHub is unreachable and PyPI is still at 0.19.0: with 0.21.0 installed locally, the stale value
        // is not shown (otherwise "latest < current").
        assert_eq!(drop_latest_behind_local(pypi(), Some("0.21.0")), None);
        // Local equal to or behind PyPI, or local unknown: shown as usual.
        assert_eq!(
            drop_latest_behind_local(pypi(), Some("0.19.0")).as_deref(),
            Some("0.19.0")
        );
        assert_eq!(
            drop_latest_behind_local(pypi(), Some("0.18.2")).as_deref(),
            Some("0.19.0")
        );
        assert_eq!(
            drop_latest_behind_local(pypi(), None).as_deref(),
            Some("0.19.0")
        );
        // When the local version cannot be parsed, conservatively treat it as not ahead.
        assert_eq!(
            drop_latest_behind_local(pypi(), Some("unknown")).as_deref(),
            Some("0.19.0")
        );
        assert_eq!(drop_latest_behind_local(None, Some("0.21.0")), None);
    }

    #[test]
    fn grok_lifecycle_metadata_is_consistent() {
        let requested = vec!["unsupported".to_string(), "grok".to_string()];
        assert_eq!(normalize_requested_tools(&requested), vec!["grok"]);
        assert_eq!(tool_display_name("grok"), "Grok Build");
        assert_eq!(npm_package_for("grok"), Some("@xai-official/grok"));
        assert_eq!(
            npm_install_command_for("grok"),
            Some(
                "npm i -g @xai-official/grok@latest --ignore-scripts=false --include=optional --allow-scripts=@xai-official/grok"
            )
        );
        assert_eq!(official_update_args("grok"), Some("update"));

        for action in [ToolLifecycleAction::Install, ToolLifecycleAction::Update] {
            assert_eq!(
                tool_action_shell_command_for_shell("grok", action, LifecycleCommandShell::Posix)
                    .as_deref(),
                npm_install_command_for("grok")
            );
        }

        // Static update remains package-manager based. Only a path positively
        // identified as xAI's native install may run `grok update`.
        assert_eq!(
            tool_action_shell_command_for_shell(
                "grok",
                ToolLifecycleAction::Update,
                LifecycleCommandShell::WindowsBatch,
            )
            .as_deref(),
            npm_install_command_for("grok")
        );
    }

    #[test]
    fn dsh_lifecycle_uses_npm_and_keeps_engine_checks_for_anchored_updates() {
        let expected = "npm i -g @deepseek-ai/dsh@latest --engine-strict";
        assert_eq!(posix_install_command_for("dsh"), expected);
        assert_eq!(npm_package_for("dsh"), Some("@deepseek-ai/dsh"));
        for action in [ToolLifecycleAction::Install, ToolLifecycleAction::Update] {
            assert_eq!(
                tool_action_shell_command_for_shell("dsh", action, LifecycleCommandShell::Posix)
                    .as_deref(),
                Some(expected)
            );
            assert_eq!(
                tool_action_shell_command_for_shell(
                    "dsh",
                    action,
                    LifecycleCommandShell::WindowsBatch
                )
                .as_deref(),
                Some(expected)
            );
        }
        assert_eq!(official_update_args("dsh"), None);
        assert_eq!(npm_install_extra_args("dsh"), " --engine-strict");
    }

    #[test]
    fn kimi_install_uses_bundled_runtime_instead_of_system_node() {
        let posix = tool_action_shell_command_for_shell(
            "kimi",
            ToolLifecycleAction::Install,
            LifecycleCommandShell::Posix,
        )
        .unwrap();
        assert_eq!(posix, KIMI_INSTALL_UNIX);
        assert_eq!(posix_install_command_for("kimi"), posix);
        assert!(!posix.contains("npm"));
        let update = tool_action_shell_command_for_shell(
            "kimi",
            ToolLifecycleAction::Update,
            LifecycleCommandShell::Posix,
        )
        .unwrap();
        assert_eq!(update, format!("kimi upgrade --yes || {posix}"));
        assert!(!update.contains("npm"));
    }

    #[test]
    fn kimi_native_install_root_follows_the_installer_layout() {
        assert_eq!(
            kimi_native_install_root(
                "/home/me/.kimi-code/bin/kimi",
                "/home/me/.kimi-code/bin/kimi"
            )
            .as_deref(),
            Some("/home/me/.kimi-code")
        );
        // When a symlink points back into an install directory, the installer writes back to where the real
        // file lives.
        assert_eq!(
            kimi_native_install_root("/home/me/.local/bin/kimi", "/opt/kimi/bin/kimi").as_deref(),
            Some("/opt/kimi")
        );
        assert_eq!(
            kimi_native_install_root(
                r"C:\Users\sc\.kimi-code\bin\kimi.exe",
                r"\\?\C:\Users\sc\.kimi-code\bin\kimi.exe"
            )
            .as_deref(),
            Some(r"C:\Users\sc\.kimi-code")
        );
        // The npm version is not managed by the installer.
        assert_eq!(
            kimi_native_install_root(
                "/home/me/.nvm/versions/node/v22.19.0/bin/kimi",
                "/home/me/.nvm/versions/node/v22.19.0/lib/node_modules/@moonshot-ai/kimi-code/dist/main.mjs"
            ),
            None
        );
        assert_eq!(
            kimi_native_install_root(
                r"C:\Users\sc\AppData\Roaming\npm\kimi.cmd",
                r"\\?\C:\Users\sc\AppData\Roaming\npm\kimi.cmd"
            ),
            None
        );
    }

    #[test]
    fn legacy_kimi_native_update_reruns_the_installer() {
        let install = |path: &str, version: &str| ToolInstallation {
            path: path.to_string(),
            version: Some(version.to_string()),
            runnable: true,
            error: None,
            exited_with_error: false,
            source: infer_install_source(Path::new(path)).to_string(),
            is_path_default: true,
            real: PathBuf::from(path),
        };
        let (path, root) = if cfg!(target_os = "windows") {
            (
                r"C:\Users\sc\.kimi-code\bin\kimi.exe",
                r"C:\Users\sc\.kimi-code",
            )
        } else {
            ("/home/me/.kimi-code/bin/kimi", "/home/me/.kimi-code")
        };

        // Before 0.43.0, `upgrade --yes` without a TTY only printed a hint and exited 0 (#9032).
        assert_eq!(
            installs_anchored_command("kimi", &[install(path, "0.23.1")]),
            Some(kimi_installer_update_command(root))
        );
        // Newer versions still use the CLI's self-upgrade.
        let current = installs_anchored_command("kimi", &[install(path, "2.4.0")]).unwrap();
        assert!(current.contains("upgrade --yes"), "{current}");
        assert_eq!(
            installs_anchored_command("kimi", &[install(path, "0.43.0")]),
            Some(current)
        );
        // Volta's shim is also `bin/kimi`; it must be handed to Volta, and the installer must not overwrite
        // it.
        #[cfg(not(target_os = "windows"))]
        {
            let volta =
                installs_anchored_command("kimi", &[install("/home/me/.volta/bin/kimi", "0.23.1")])
                    .unwrap();
            assert!(
                volta.ends_with("volta install @moonshot-ai/kimi-code"),
                "{volta}"
            );
        }
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn kimi_installer_update_command_targets_the_detected_dir() {
        assert_eq!(
            kimi_installer_update_command("/home/me/my kimi"),
            format!("KIMI_INSTALL_DIR='/home/me/my kimi' {KIMI_INSTALL_UNIX}")
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn kimi_windows_install_is_noninteractive_and_has_no_npm_fallback() {
        use base64::Engine as _;
        let command = tool_action_shell_command_for_shell(
            "kimi",
            ToolLifecycleAction::Install,
            LifecycleCommandShell::WindowsBatch,
        )
        .unwrap();
        assert!(command.starts_with("powershell -NoProfile -NonInteractive "));
        let encoded = command.split("-EncodedCommand ").nth(1).unwrap();
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .unwrap();
        let script = String::from_utf16(
            &bytes
                .chunks_exact(2)
                .map(|unit| u16::from_le_bytes([unit[0], unit[1]]))
                .collect::<Vec<_>>(),
        )
        .unwrap();
        assert_eq!(script, KIMI_INSTALL_WINDOWS_SCRIPT);
        assert!(!command.contains("npm"));
        assert_eq!(
            wsl_tool_action_shell_command("kimi", ToolLifecycleAction::Install).as_deref(),
            Some(KIMI_INSTALL_UNIX)
        );
    }

    #[test]
    fn pi_lifecycle_metadata_matches_pinned_distribution() {
        let requested = vec!["unsupported".to_string(), "pi".to_string()];
        assert_eq!(normalize_requested_tools(&requested), vec!["pi"]);
        assert_eq!(tool_display_name("pi"), "Pi");
        assert_eq!(
            npm_package_for("pi"),
            Some("@earendil-works/pi-coding-agent")
        );
        assert_eq!(
            npm_install_command_for("pi"),
            Some("npm i -g @earendil-works/pi-coding-agent@latest")
        );
        // The verified distribution exposes `pi --version`, but no updater
        // contract is assumed; upgrades stay on the package-manager path.
        assert_eq!(official_update_args("pi"), None);
    }

    #[test]
    fn omp_lifecycle_metadata_names_the_tool_and_keeps_one_package() {
        let requested = vec!["unsupported".to_string(), "omp".to_string()];
        assert_eq!(normalize_requested_tools(&requested), vec!["omp"]);
        // Without this arm the user-facing strings read "Unknown at
        // <path> was not installed by npm..." and the batch header prints
        // `========== Unknown ==========`.
        assert_eq!(tool_display_name("omp"), "Oh My Pi");
        // The version check reads this package; npm cannot run it (the entry is
        // a bun script), so there is no npm install command at all.
        assert_eq!(npm_package_for("omp"), Some("@oh-my-pi/pi-coding-agent"));
        assert_eq!(npm_install_command_for("omp"), None);
        // `omp update` routes every install source itself and never prompts.
        assert_eq!(official_update_args("omp"), Some("update"));
        #[cfg(not(target_os = "windows"))]
        {
            assert_eq!(install_command_for("omp"), OMP_INSTALL_UNIX);
            assert_eq!(
                tool_action_shell_command_for_shell(
                    "omp",
                    ToolLifecycleAction::Update,
                    LifecycleCommandShell::Posix
                )
                .as_deref(),
                Some(format!("omp update || {OMP_INSTALL_UNIX}").as_str())
            );
        }
    }

    #[test]
    fn mcode_lifecycle_metadata_skips_non_tty_self_update() {
        let requested = vec!["unsupported".to_string(), "mcode".to_string()];
        assert_eq!(normalize_requested_tools(&requested), vec!["mcode"]);
        assert_eq!(tool_display_name("mcode"), "MiniMax Code");
        // The `mcode` package of the same name on npm is an unrelated project; the official package is the
        // scoped @minimax-ai/code.
        assert_eq!(npm_package_for("mcode"), Some("@minimax-ai/code"));
        let npm = npm_install_command_for("mcode").unwrap();
        assert_eq!(
            npm,
            format!(
                "npm i -g @minimax-ai/code@latest{}",
                npm_install_extra_args("mcode")
            )
        );
        assert!(
            npm.contains("\"--allow-scripts=@minimax-ai/code,better-sqlite3\""),
            "npm 12 blocks better-sqlite3's install script without it: {npm}"
        );
        assert_eq!(npm_install_extra_args("codex"), "");

        // `mcode update` exits 0 without installing when stdin/stdout are not a
        // TTY, which is exactly how silent lifecycle actions run it.
        assert_eq!(official_update_args("mcode"), None);
        for shell in [
            LifecycleCommandShell::Posix,
            LifecycleCommandShell::WindowsBatch,
        ] {
            assert_eq!(
                tool_action_shell_command_for_shell("mcode", ToolLifecycleAction::Update, shell)
                    .as_deref(),
                Some(npm)
            );
        }
    }

    #[test]
    fn mcode_install_root_candidate_follows_platform_layout() {
        assert_eq!(
            mcode_install_root_candidate("/opt/mcode/bin/mcode", McodeLayout::Posix),
            "/opt/mcode"
        );
        // The root directory itself is named bin: POSIX strips only the one bin level that holds the entry.
        assert_eq!(
            mcode_install_root_candidate("/opt/bin/bin/mcode", McodeLayout::Posix),
            "/opt/bin"
        );
        // On Windows the entry sits directly in the root, so a root named bin must not go up one more level
        // either.
        assert_eq!(
            mcode_install_root_candidate("C:\\Users\\me\\bin\\mcode.cmd", McodeLayout::Windows),
            "C:\\Users\\me\\bin"
        );
    }

    #[test]
    fn mcode_script_install_root_matches_only_installer_layout() {
        assert_eq!(
            mcode_script_install_root(
                "/Users/me/.minimax-code/bin/mcode",
                "/Users/me/.minimax-code/bin/mcode",
                McodeLayout::Posix,
            )
            .as_deref(),
            Some("/Users/me/.minimax-code")
        );
        assert_eq!(
            mcode_script_install_root(
                "C:\\Users\\me\\.minimax-code\\mcode.cmd",
                "C:\\Users\\me\\.minimax-code\\mcode.cmd",
                McodeLayout::Windows,
            )
            .as_deref(),
            Some("C:\\Users\\me\\.minimax-code")
        );
        // A symlink the user made: the entry is outside the install directory, but the real file is the
        // launcher.
        assert_eq!(
            mcode_script_install_root(
                "/Users/me/.local/bin/mcode",
                "/Users/me/.minimax-code/bin/mcode",
                McodeLayout::Posix,
            )
            .as_deref(),
            Some("/Users/me/.minimax-code")
        );
        // Neither a global npm install nor the similarly named data directory `~/.minimax` is an installer
        // layout.
        assert_eq!(
            mcode_script_install_root(
                "/opt/homebrew/bin/mcode",
                "/opt/homebrew/lib/node_modules/@minimax-ai/code/cli.js",
                McodeLayout::Posix,
            ),
            None
        );
        assert_eq!(
            mcode_script_install_root(
                "/Users/me/.minimax/bin/mcode",
                "/Users/me/.minimax/bin/mcode",
                McodeLayout::Posix,
            ),
            None
        );
    }

    /// Builds an installer layout under a tempdir, following `layout`, for a custom `MCODE_INSTALL_DIR`
    /// (`<tmp>/apps/<root_name>`, a directory not named `.minimax-code`), and returns
    /// `(TempDir, root, entry path)`.
    fn mcode_custom_install(
        root_name: &str,
        layout: McodeLayout,
    ) -> (tempfile::TempDir, String, String) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("apps").join(root_name);
        let entry = match layout {
            McodeLayout::Posix => root.join("bin").join("mcode"),
            McodeLayout::Windows => root.join("mcode.cmd"),
        };
        std::fs::create_dir_all(entry.parent().unwrap()).unwrap();
        std::fs::write(&entry, "").unwrap();
        (
            dir,
            root.to_string_lossy().to_string(),
            entry.to_string_lossy().to_string(),
        )
    }

    fn write_mcode_receipt(root: &str, product: &str, owner: &str, prefix: &str, bom: bool) {
        let json = serde_json::json!({
            "schemaVersion": 2,
            "product": product,
            "updateOwner": owner,
            "prefix": prefix,
        })
        .to_string();
        let text = if bom { format!("\u{feff}{json}") } else { json };
        std::fs::write(Path::new(root).join("install.json"), text).unwrap();
    }

    #[test]
    fn mcode_receipt_claims_custom_install_dir() {
        for (root_name, layout) in [
            ("mcode", McodeLayout::Posix),
            ("bin", McodeLayout::Posix),
            ("mcode", McodeLayout::Windows),
            // MCODE_INSTALL_DIR=C:\Users\me\bin: the parent directory of the entry `<root>\mcode.cmd` is
            // itself named bin.
            ("bin", McodeLayout::Windows),
        ] {
            let (_dir, root, entry) = mcode_custom_install(root_name, layout);
            write_mcode_receipt(&root, "minimax-code", "npm-prefix", &root, false);
            assert_eq!(
                mcode_receipt_install_root(&entry, layout).as_deref(),
                Some(root.as_str()),
                "{root_name} / {layout:?}"
            );
        }

        // End to end: a single install must also re-run the installer in place, not fall back to a global
        // `npm i -g`.
        let (_dir, root, entry) = mcode_custom_install("mcode", McodeLayout::NATIVE);
        write_mcode_receipt(&root, "minimax-code", "npm-prefix", &root, false);
        let installs = vec![ToolInstallation {
            path: entry.clone(),
            version: Some("0.5.3".to_string()),
            runnable: true,
            error: None,
            exited_with_error: false,
            source: infer_install_source(Path::new(&entry)).to_string(),
            is_path_default: false,
            real: PathBuf::from(&entry),
        }];
        assert_eq!(
            installs_anchored_command("mcode", &installs),
            Some(mcode_installer_update_command(&root))
        );
    }

    #[test]
    fn mcode_receipt_tolerates_utf8_bom() {
        // Under Windows PowerShell 5.1, install.ps1 writes the receipt with `Set-Content -Encoding UTF8`,
        // which adds a BOM.
        let (_dir, root, entry) = mcode_custom_install("mcode", McodeLayout::Windows);
        write_mcode_receipt(&root, "minimax-code", "npm-prefix", &root, true);
        assert_eq!(
            mcode_receipt_install_root(&entry, McodeLayout::Windows).as_deref(),
            Some(root.as_str())
        );
    }

    #[test]
    fn mcode_receipt_rejects_foreign_or_mismatched_receipts() {
        let layout = McodeLayout::NATIVE;
        // No receipt: not claimed.
        let (_dir, _root, entry) = mcode_custom_install("mcode", layout);
        assert_eq!(mcode_receipt_install_root(&entry, layout), None);

        // A receipt that is not MiniMax Code's, or one not owned by npm-prefix: not claimed.
        for (product, owner) in [
            ("other", "npm-prefix"),
            ("minimax-code", "managed-installer"),
        ] {
            let (_dir, root, entry) = mcode_custom_install("mcode", layout);
            write_mcode_receipt(&root, product, owner, &root, false);
            assert_eq!(
                mcode_receipt_install_root(&entry, layout),
                None,
                "{product}/{owner}"
            );
        }

        // The prefix points to another directory (a copied receipt): not claimed.
        let elsewhere = tempfile::tempdir().unwrap();
        let (_dir, root, entry) = mcode_custom_install("mcode", layout);
        write_mcode_receipt(
            &root,
            "minimax-code",
            "npm-prefix",
            &elsewhere.path().to_string_lossy(),
            false,
        );
        assert_eq!(mcode_receipt_install_root(&entry, layout), None);
    }

    #[test]
    fn test_compare_semver() {
        use std::cmp::Ordering;
        assert_eq!(
            compare_semver("2.1.156", "2.1.154"),
            Some(Ordering::Greater)
        );
        assert_eq!(compare_semver("2.1.154", "2.1.156"), Some(Ordering::Less));
        assert_eq!(compare_semver("2.1.156", "2.1.156"), Some(Ordering::Equal));
        // A prerelease is lower than the release with the same core.
        assert_eq!(
            compare_semver("2.1.156-beta.1", "2.1.156"),
            Some(Ordering::Less)
        );
        // A prerelease with a higher core is still above a lower release (the gemini nightly case).
        assert_eq!(
            compare_semver("0.45.0-nightly.1", "0.44.1"),
            Some(Ordering::Greater)
        );
        // A large patch number (codex's timestamp style) does not overflow.
        assert_eq!(
            compare_semver("0.1.2505172116", "0.135.0"),
            Some(Ordering::Less)
        );
        // Unparseable input returns None (gemini's dirty `false` tag).
        assert_eq!(compare_semver("false", "1.0.0"), None);
    }

    #[test]
    fn test_pick_latest_version() {
        use serde_json::json;
        let tags = json!({
            "latest": "2.1.154",
            "next": "2.1.156",
            "stable": "2.1.145"
        });
        let map = tags.as_object().unwrap();

        // Local is ahead of latest (on the next channel): next is looked up as well, so the numbers line up.
        assert_eq!(
            pick_latest_version(map, &["next"], Some("2.1.156")),
            Some("2.1.156".to_string())
        );
        // Local equals latest: no extra lookup, latest is still shown.
        assert_eq!(
            pick_latest_version(map, &["next"], Some("2.1.154")),
            Some("2.1.154".to_string())
        );
        // Local is behind latest (a stable-channel user): no extra lookup, and the user is not pushed to a
        // prerelease.
        assert_eq!(
            pick_latest_version(map, &["next"], Some("2.1.145")),
            Some("2.1.154".to_string())
        );
        // No prerelease allowlist: only latest is ever considered (local is not parsed, so a dirty local
        // value cannot trigger anything).
        assert_eq!(
            pick_latest_version(map, &[], Some("2.1.156")),
            Some("2.1.154".to_string())
        );
        // Local version unknown: conservatively only latest.
        assert_eq!(
            pick_latest_version(map, &["next"], None),
            Some("2.1.154".to_string())
        );
    }

    #[test]
    fn test_pick_latest_version_filters_dirty_prerelease() {
        use serde_json::json;
        // Simulates codex: beta is a dirty timestamp-style version lower than latest.
        let tags = json!({
            "latest": "0.135.0",
            "beta": "0.1.2505172116"
        });
        let map = tags.as_object().unwrap();
        // Even when local is ahead of latest, a dirty beta lower than latest is not picked.
        assert_eq!(
            pick_latest_version(map, &["beta"], Some("0.200.0")),
            Some("0.135.0".to_string())
        );
    }

    #[test]
    fn test_npm_dist_tags_url() {
        // A plain package name goes into the path as is.
        assert_eq!(
            npm_dist_tags_url("openclaw"),
            "https://registry.npmjs.org/-/package/openclaw/dist-tags"
        );
        // The `/` of a scoped package name is escaped as %2f, following the registry convention.
        assert_eq!(
            npm_dist_tags_url("@openai/codex"),
            "https://registry.npmjs.org/-/package/@openai%2fcodex/dist-tags"
        );
    }

    /// Cases for `parent_dir`, the base on which the anchoring layer derives an absolute path in the same
    /// directory from a bin path, shared across platforms. They pin four situations, `\`, `/`, mixed
    /// separators and the root boundary, so that a future refactor cannot silently change its semantics.
    mod parent_dir_cases {
        use super::super::*;

        #[test]
        fn unix_path() {
            assert_eq!(
                parent_dir("/Users/me/.volta/bin/codex"),
                "/Users/me/.volta/bin"
            );
        }

        #[test]
        fn windows_backslash() {
            assert_eq!(
                parent_dir("C:\\Users\\me\\AppData\\Local\\Volta\\bin\\codex.exe"),
                "C:\\Users\\me\\AppData\\Local\\Volta\\bin"
            );
        }

        #[test]
        fn mixed_separators_takes_rightmost() {
            // On Windows, `Path::join` combined with string concatenation can produce mixed separators. Take
            // the rightmost occurrence of either separator, not "prefer `\`": the latter picks the wrong
            // parent directory when separators are mixed.
            assert_eq!(
                parent_dir("C:\\Users\\me/Code/openclaw\\codex.cmd"),
                "C:\\Users\\me/Code/openclaw"
            );
        }

        #[test]
        fn no_separator_returns_empty() {
            // No parent directory gives an empty string; the anchoring layer then returns None and falls back
            // to the static command.
            assert_eq!(parent_dir("codex"), "");
        }

        #[test]
        fn separator_at_root_returns_empty() {
            // `/codex`: the root separator is at index 0, so `i > 0` does not hold and the result is an empty
            // string. The same goes for `\codex` on Windows (it does not occur in practice, but the semantics
            // match).
            assert_eq!(parent_dir("/codex"), "");
            assert_eq!(parent_dir("\\codex"), "");
        }
    }

    /// Detection of the official Codex standalone installer is a pure string check; both the POSIX and the
    /// Windows layouts are pinned here.
    mod codex_standalone_detection {
        use super::super::*;

        #[test]
        fn posix_default_layout() {
            assert_eq!(
                codex_standalone_install(
                    "/Users/me/.local/bin/codex",
                    "/Users/me/.codex/packages/standalone/releases/0.157.0-aarch64-apple-darwin/bin/codex",
                ),
                Some(CodexStandaloneInstall {
                    install_dir: "/Users/me/.local/bin".to_string(),
                    codex_home: Some("/Users/me/.codex".to_string()),
                })
            );
        }

        #[test]
        fn windows_verbatim_real_is_restored() {
            // The `\\?\` prefix that canonicalize produces must be stripped before the path goes to the
            // installer; case is kept as is.
            assert_eq!(
                codex_standalone_install(
                    r"C:\Users\Me\AppData\Local\Programs\OpenAI\Codex\bin\codex.exe",
                    r"\\?\C:\Users\Me\.Codex\Packages\Standalone\releases\0.157.0-x86_64-pc-windows-msvc\bin\codex.exe",
                ),
                Some(CodexStandaloneInstall {
                    install_dir: r"C:\Users\Me\AppData\Local\Programs\OpenAI\Codex\bin".to_string(),
                    codex_home: Some(r"C:\Users\Me\.Codex".to_string()),
                })
            );
            assert_eq!(
                codex_standalone_install(
                    r"\\server\share\bin\codex.exe",
                    r"\\?\UNC\server\share\cx\packages\standalone\current\bin\codex.exe",
                )
                .and_then(|install| install.codex_home),
                Some(r"\\server\share\cx".to_string())
            );
        }

        #[test]
        fn windows_default_entry_without_resolved_real() {
            // When canonicalize fails, real is the entry itself: it is still recognized by the default entry
            // directory, only CODEX_HOME is not passed.
            let bin = r"C:\Users\me\AppData\Local\Programs\OpenAI\Codex\bin\codex.exe";
            assert_eq!(
                codex_standalone_install(bin, bin),
                Some(CodexStandaloneInstall {
                    install_dir: r"C:\Users\me\AppData\Local\Programs\OpenAI\Codex\bin".to_string(),
                    codex_home: None,
                })
            );
        }

        #[test]
        fn other_install_channels_are_not_standalone() {
            for (bin, real) in [
                (
                    "/Users/me/.nvm/versions/node/v22.19.0/bin/codex",
                    "/Users/me/.nvm/versions/node/v22.19.0/lib/node_modules/@openai/codex/bin/codex.js",
                ),
                (
                    "/opt/homebrew/bin/codex",
                    "/opt/homebrew/Caskroom/codex/0.157.0/bin/codex",
                ),
                // The release package of the app-server daemon is not the CLI on PATH.
                (
                    "/Users/me/.local/bin/codex",
                    "/Users/me/.codex/packages/app-server-daemon/current/bin/codex",
                ),
                (r"C:\Users\me\AppData\Roaming\npm\codex.cmd", r"C:\Users\me\AppData\Roaming\npm\codex.cmd"),
            ] {
                assert_eq!(codex_standalone_install(bin, real), None, "{bin}");
            }
        }
    }

    /// Fallback when anchoring finds nothing: a native executable whose channel cannot be recognized no
    /// longer falls back to a bare `npm i -g` (#7650). A script shim, an entry inside node_modules, and a
    /// default install that cannot be located still keep the old static command.
    mod unmanaged_native_update {
        use super::super::*;

        const MACH_O_64: [u8; 4] = [0xcf, 0xfa, 0xed, 0xfe];

        /// Writes `bytes` at `rel` under the tempdir and returns an install record that points to it. The
        /// TempDir must be kept alive.
        fn installed(
            dir: &tempfile::TempDir,
            rel: &str,
            bytes: &[u8],
            is_default: bool,
        ) -> ToolInstallation {
            let path = dir.path().join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, bytes).unwrap();
            ToolInstallation {
                path: path.to_string_lossy().to_string(),
                version: Some("1.0.0".to_string()),
                runnable: true,
                error: None,
                exited_with_error: false,
                source: infer_install_source(&path).to_string(),
                is_path_default: is_default,
                real: path,
            }
        }

        #[test]
        fn native_binary_outside_node_modules_is_unmanaged() {
            let dir = tempfile::tempdir().unwrap();
            let gemini = installed(&dir, "nix-profile/bin/gemini", &MACH_O_64, true);
            assert_eq!(
                resolve_update_command("gemini", &[gemini]),
                UpdateCommand::Unmanaged
            );
            let pi = installed(&dir, "bin/pi", b"\x7fELF\x02\x01\x01", true);
            assert_eq!(
                resolve_update_command("pi", &[pi]),
                UpdateCommand::Unmanaged
            );
        }

        #[test]
        fn script_shim_keeps_static_npm_command() {
            // An asdf / nodenv shim is a script, and what stands behind it may well be an npm global package,
            // so it must not be refused.
            let dir = tempfile::tempdir().unwrap();
            let shim = installed(
                &dir,
                ".asdf/shims/gemini",
                b"#!/usr/bin/env bash\nexec asdf exec gemini \"$@\"\n",
                true,
            );
            assert_eq!(
                resolve_update_command("gemini", &[shim]),
                UpdateCommand::Static(static_fallback_command("gemini"))
            );
        }

        #[test]
        fn native_binary_inside_node_modules_keeps_static_npm_command() {
            // Some npm packages ship a native binary inside the package: the real file is still under
            // node_modules and is managed by npm.
            let dir = tempfile::tempdir().unwrap();
            let bundled = installed(
                &dir,
                "prefix/lib/node_modules/@google/gemini-cli/bin/gemini",
                &MACH_O_64,
                true,
            );
            assert_eq!(
                resolve_update_command("gemini", &[bundled]),
                UpdateCommand::Static(static_fallback_command("gemini"))
            );
        }

        #[test]
        fn unknown_default_keeps_static_command() {
            // Several installs and the default one cannot be located: there is no telling which copy the
            // command line uses, so the old behavior stays (the front end asks for confirmation).
            let dir = tempfile::tempdir().unwrap();
            let a = installed(&dir, "a/bin/gemini", &MACH_O_64, false);
            let b = installed(&dir, "b/bin/gemini", &MACH_O_64, false);
            assert_eq!(
                resolve_update_command("gemini", &[a, b]),
                UpdateCommand::Static(static_fallback_command("gemini"))
            );
        }

        #[test]
        fn native_executable_magic() {
            let dir = tempfile::tempdir().unwrap();
            let cases: [(&str, &[u8], bool); 7] = [
                ("elf", b"\x7fELF\x02", true),
                ("macho", &MACH_O_64, true),
                ("fat", &[0xca, 0xfe, 0xba, 0xbe], true),
                ("pe.exe", b"MZ\x90\x00", true),
                ("script", b"#!/bin/sh\n", false),
                ("cmd-shim.cmd", b"@ECHO off\r\n", false),
                ("short", b"MZ", false),
            ];
            for (name, bytes, expected) in cases {
                let path = dir.path().join(name);
                std::fs::write(&path, bytes).unwrap();
                assert_eq!(is_native_executable(&path), expected, "{name}");
            }
            assert!(!is_native_executable(&dir.path().join("missing")));
        }
    }

    /// Windows-only regression tests for the anchored upgrade (the equivalence classes are reduced to 3
    /// idioms: volta/pnpm/npm). The whole block is behind a `cfg(target_os = "windows")` gate, so it takes no
    /// part in cargo test on macOS/Linux; Windows CI runs the full set. A tempdir simulates a sibling entry
    /// that exists or does not, and pins three things: the priority given by the extension order, automatic
    /// double quotes for a path with a space, and "no sibling found -> None -> static fallback".
    #[cfg(target_os = "windows")]
    mod anchored_upgrade_windows {
        use super::super::*;

        /// Creates the subdirectory `subdir` under a tempdir (the tempdir root when the string is empty) and
        /// puts `entry` and several fake `siblings` files in it. Returns
        /// `(TempDir, subdirectory, absolute entry path)`. The TempDir must be kept alive: once it is dropped
        /// the files are gone, `is_file()` fails, and the test goes green for the wrong reason.
        fn setup_sibling(
            subdir: &str,
            entry: &str,
            siblings: &[&str],
        ) -> (tempfile::TempDir, std::path::PathBuf, String) {
            let dir = tempfile::tempdir().unwrap();
            let sub = if subdir.is_empty() {
                dir.path().to_path_buf()
            } else {
                dir.path().join(subdir)
            };
            std::fs::create_dir_all(&sub).unwrap();
            std::fs::write(sub.join(entry), "").unwrap();
            for s in siblings {
                std::fs::write(sub.join(s), "").unwrap();
            }
            let bin_path = sub.join(entry).to_string_lossy().to_string();
            (dir, sub, bin_path)
        }

        /// Computes the expected quoting of `p`. It must mirror the body of `win_quote_path_for_batch`. The
        /// anchored tests use it to compute their expected value dynamically, so that the cases also pass on
        /// a developer machine whose temp root contains a space, `&`, `(`, `%` or another special character.
        /// (The default Windows `%TEMP%` is `C:\Users\<user>\AppData\Local\Temp`; on a machine whose user
        /// name has a space, the whole path has a space, production code quotes it correctly, and a test with
        /// a hard-coded unquoted expected value fails falsely.)
        ///
        /// The mirror brings a hidden dependency: the two sides must stay in sync. The regression guard is
        /// the 7 standalone `win_quote_*` unit tests. They pin the quoting rules themselves with hard-coded
        /// literals, so if this mirror drifts that group of tests catches it, and the other way round.
        fn expect_quoted_path(p: &str) -> String {
            let escaped = p.replace('%', "%%%%");
            let needs_quote = p
                .chars()
                .any(|c| matches!(c, ' ' | '&' | '(' | ')' | '^' | ';' | '<' | '>' | '|' | ','));
            if needs_quote {
                format!("\"{escaped}\"")
            } else {
                escaped
            }
        }

        #[test]
        fn volta_windows_uses_volta_install() {
            // The tempdir path does not contain the substring "volta", so a `Volta` subdirectory is created
            // by hand under the tempdir; only then does `infer_install_source` hit the `/volta/` branch after
            // it normalizes the path. The sibling candidate order is `[exe, cmd]`: Volta is a native binary
            // written in Rust, so .exe comes first. The expected value comes from `expect_quoted_path`, so it
            // also holds when the temp root contains special characters.
            let (_dir, sub, bin_path) = setup_sibling("Volta", "codex.cmd", &["volta.exe"]);
            let cmd = anchored_command_from_paths("codex", &bin_path, &bin_path);
            let volta_full = format!("{}\\volta.exe", sub.to_string_lossy());
            // Since 5092fe51 codex is not in prefers_official_update: it anchors straight to the package
            // manager, with no `codex update ||` prefix.
            let expected = format!("{} install @openai/codex", expect_quoted_path(&volta_full));
            assert_eq!(cmd.as_deref(), Some(expected.as_str()));
        }

        #[test]
        fn pnpm_windows_uses_pnpm_add() {
            // bin_path is at `%LOCALAPPDATA%\pnpm\codex.cmd` and `pnpm.cmd` is a sibling, so the command
            // anchors to `<dir>\pnpm.cmd add -g @openai/codex@latest`. It uses add with @latest rather than
            // update, which stays idempotent when the tool was never installed through pnpm before.
            let (_dir, sub, bin_path) = setup_sibling("pnpm", "codex.cmd", &["pnpm.cmd"]);
            let cmd = anchored_command_from_paths("codex", &bin_path, &bin_path);
            let pnpm_full = format!("{}\\pnpm.cmd", sub.to_string_lossy());
            // Since 5092fe51 codex is not in prefers_official_update: it anchors straight to the package
            // manager, with no `codex update ||` prefix.
            let expected = format!(
                "{} add -g @openai/codex@latest",
                expect_quoted_path(&pnpm_full)
            );
            assert_eq!(cmd.as_deref(), Some(expected.as_str()));
        }

        #[test]
        fn opencode_windows_uses_package_fallback_without_official_upgrade() {
            let (_dir, sub, bin_path) = setup_sibling("pnpm", "opencode.cmd", &["pnpm.cmd"]);
            let cmd = anchored_command_from_paths("opencode", &bin_path, &bin_path);
            let pnpm_full = format!("{}\\pnpm.cmd", sub.to_string_lossy());
            let expected = format!(
                "{} add -g opencode-ai@latest",
                expect_quoted_path(&pnpm_full)
            );
            assert_eq!(cmd.as_deref(), Some(expected.as_str()));
        }

        #[test]
        fn opencode_windows_static_fallback_skips_official_upgrade() {
            let cmd = static_fallback_command("opencode");
            assert_eq!(cmd, npm_install_command_for("opencode").unwrap());
            assert!(!cmd.contains("opencode upgrade"));
        }

        #[test]
        fn npm_windows_default_branch() {
            // Any system-class path (one that matches neither volta nor pnpm) falls back to anchoring on the
            // sibling npm.cmd. This simulates the real shape of nvm-windows: `<NVM_HOME>\v22.0.0\codex.cmd`.
            let (_dir, sub, bin_path) = setup_sibling("v22.0.0", "codex.cmd", &["npm.cmd"]);
            let cmd = anchored_command_from_paths("codex", &bin_path, &bin_path);
            let npm_full = format!("{}\\npm.cmd", sub.to_string_lossy());
            // Since 5092fe51 codex is not in prefers_official_update: it anchors straight to the package
            // manager, with no `codex update ||` prefix.
            let expected = format!(
                "{} i -g @openai/codex@latest",
                expect_quoted_path(&npm_full)
            );
            assert_eq!(cmd.as_deref(), Some(expected.as_str()));
        }

        #[test]
        fn grok_windows_anchors_to_sibling_npm() {
            let (_dir, sub, bin_path) = setup_sibling("v22.0.0", "grok.cmd", &["npm.cmd"]);
            let cmd = anchored_command_from_paths("grok", &bin_path, &bin_path);
            let npm_full = format!("{}\\npm.cmd", sub.to_string_lossy());
            let expected = format!(
                "{} i -g @xai-official/grok@latest{}",
                expect_quoted_path(&npm_full),
                npm_install_extra_args("grok")
            );
            assert_eq!(cmd.as_deref(), Some(expected.as_str()));
        }

        #[test]
        fn grok_native_windows_uses_self_update_with_installer_fallback() {
            // Even with a sibling npm.cmd, npm must not be the fallback: `grok update` itself is distributed
            // through npm (see the doc of grok_native_update_command), so an npm fallback has the same source
            // as the primary and fails together with it. The fallback must be the official PowerShell
            // installer, the only path that does not go through npm.
            let (_dir, _sub, bin_path) = setup_sibling(".grok/bin", "grok.exe", &["npm.cmd"]);
            let cmd = anchored_command_from_paths("grok", &bin_path, &bin_path).unwrap();
            let expected = format!(
                "{} update || {}",
                expect_quoted_path(&bin_path),
                grok_install_windows_command()
            );
            assert_eq!(cmd, expected);
            // The fallback is powershell.exe, not a .cmd/.bat, so the right side of `||` should have no
            // `call`.
            assert!(
                !cmd.contains("|| call"),
                "powershell needs no `call`: {cmd}"
            );
            assert!(!cmd.contains("npm"), "npm must not be the fallback: {cmd}");
        }

        #[test]
        fn mcode_script_install_windows_reruns_installer_in_place() {
            // Even with a sibling npm.cmd, npm must not be used: a script install is not managed by the
            // global npm, and npm would install to another place.
            let (_dir, sub, bin_path) =
                setup_sibling(".minimax-code", "mcode.cmd", &["mcode.ps1", "npm.cmd"]);
            let cmd = anchored_command_from_paths("mcode", &bin_path, &bin_path).unwrap();
            assert_eq!(cmd, mcode_installer_update_command(&sub.to_string_lossy()));
            assert!(!cmd.contains("npm"), "npm must not be used: {cmd}");
        }

        #[test]
        fn mcode_windows_installer_update_pins_install_root() {
            let cmd = mcode_installer_update_command("C:\\Users\\o'brien\\.minimax-code");
            let expected = powershell_encoded_command(
                "$env:MCODE_INSTALL_DIR = 'C:\\Users\\o''brien\\.minimax-code'; irm https://filecdn.minimax.chat/public/install.ps1 | iex",
            );
            assert_eq!(
                cmd.split_once("-EncodedCommand ")
                    .map(|(_, encoded)| encoded),
                Some(expected.as_str())
            );
        }

        #[test]
        fn codex_standalone_windows_reruns_installer_in_place() {
            // #7650: a standalone codex.exe has no npm.cmd next to it, and this used to fall back to
            // `call npm i -g`, which installed a second, npm copy.
            let bin = r"C:\Users\o'brien\AppData\Local\Programs\OpenAI\Codex\bin\codex.exe";
            let real = r"\\?\C:\Users\o'brien\.codex\packages\standalone\releases\0.157.0-x86_64-pc-windows-msvc\bin\codex.exe";
            let cmd = anchored_command_from_paths("codex", bin, real).unwrap();
            let expected = powershell_encoded_command(
                "$env:CODEX_NON_INTERACTIVE = '1'; $env:CODEX_INSTALL_DIR = 'C:\\Users\\o''brien\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin'; $env:CODEX_HOME = 'C:\\Users\\o''brien\\.codex'; irm https://chatgpt.com/codex/install.ps1 | iex",
            );
            assert_eq!(
                cmd.split_once("-EncodedCommand ")
                    .map(|(_, encoded)| encoded),
                Some(expected.as_str())
            );
            assert!(!cmd.contains("npm"), "npm must not be used: {cmd}");
        }

        #[test]
        fn mcode_windows_npm_install_keeps_allow_scripts() {
            let (_dir, sub, bin_path) = setup_sibling("v22.19.0", "mcode.cmd", &["npm.cmd"]);
            let cmd = anchored_command_from_paths("mcode", &bin_path, &bin_path);
            let npm_full = format!("{}\\npm.cmd", sub.to_string_lossy());
            let expected = format!(
                "{} i -g @minimax-ai/code@latest{}",
                expect_quoted_path(&npm_full),
                npm_install_extra_args("mcode")
            );
            assert_eq!(cmd.as_deref(), Some(expected.as_str()));
        }

        #[test]
        fn mcode_windows_install_prefers_powershell_with_npm_fallback() {
            let install = static_fallback_command_for("mcode", ToolLifecycleAction::Install);
            let native = mcode_install_windows_command();
            assert_eq!(
                install,
                format!(
                    "{native} || call {}",
                    npm_install_command_for("mcode").unwrap()
                )
            );
            let expected_encoded = powershell_encoded_command(MCODE_INSTALL_WINDOWS_SCRIPT);
            assert_eq!(
                native
                    .split_once("-EncodedCommand ")
                    .map(|(_, encoded)| encoded),
                Some(expected_encoded.as_str())
            );
        }

        #[test]
        fn grok_windows_install_prefers_powershell_with_npm_fallback() {
            let install = static_fallback_command_for("grok", ToolLifecycleAction::Install);
            let native = grok_install_windows_command();
            assert!(
                install.starts_with(&native),
                "native installer first: {install}"
            );
            assert!(
                install.ends_with(&format!(
                    "|| call {}",
                    npm_install_command_for("grok").unwrap()
                )),
                "npm fallback should remain available: {install}"
            );
            let expected_encoded = powershell_encoded_command(GROK_INSTALL_WINDOWS_SCRIPT);
            assert_eq!(
                native
                    .split_once("-EncodedCommand ")
                    .map(|(_, encoded)| encoded),
                Some(expected_encoded.as_str())
            );
        }

        #[test]
        fn windows_no_sibling_uses_cli_update_without_package_fallback() {
            // When there is no sibling package manager (a pure standalone binary), the command can still
            // anchor to the CLI itself and run the official update; there is just no package manager
            // fallback. This uses claude: since 5092fe51 codex always anchors to npm and has no official
            // self-update branch any more, so claude, which is still in prefers_official_update, covers this
            // path.
            let (_dir, _sub, bin_path) = setup_sibling("", "claude.cmd", &[]);
            let cmd = anchored_command_from_paths("claude", &bin_path, &bin_path);
            let expected = format!("{} update", expect_quoted_path(&bin_path));
            assert_eq!(cmd.as_deref(), Some(expected.as_str()));
        }

        #[test]
        fn hermes_windows_uses_cli_update() {
            // Hermes has its own `hermes update`; do not fall back to py/python/pip any more. Even with
            // npm.cmd in the same directory, it should not take the npm branch.
            let (_dir, _sub, bin_path) = setup_sibling("", "hermes.exe", &["npm.cmd"]);
            let cmd = anchored_command_from_paths("hermes", &bin_path, &bin_path);
            let expected = format!("{} update", expect_quoted_path(&bin_path));
            assert_eq!(cmd.as_deref(), Some(expected.as_str()));
        }

        #[test]
        fn hermes_windows_static_fallback_uses_powershell_installer_without_pip() {
            let install = static_fallback_command_for("hermes", ToolLifecycleAction::Install);
            assert!(
                install
                    .starts_with("powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand "),
                "should use PowerShell EncodedCommand installer: {install}"
            );
            let encoded = install
                .split_once("-EncodedCommand ")
                .map(|(_, encoded)| encoded)
                .expect("installer should include encoded command");
            assert_eq!(
                encoded,
                powershell_encoded_command(HERMES_INSTALL_WINDOWS_SCRIPT)
            );
            let install_prefix = install
                .split_once("-EncodedCommand ")
                .map(|(prefix, _)| prefix)
                .expect("installer should include encoded command");
            assert!(
                !install_prefix.contains("|")
                    && !install_prefix.contains("-Command")
                    && !install_prefix.contains("python")
                    && !install_prefix.contains("pip"),
                "should hide PowerShell pipe from cmd.exe and avoid system Python/pip: {install}"
            );

            let update = static_fallback_command("hermes");
            assert!(
                update.starts_with(
                    "hermes update || powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand "
                ),
                "should try CLI update before PowerShell installer: {update}"
            );
            let fallback = update
                .split_once("||")
                .map(|(_, fallback)| fallback)
                .expect("update should include a fallback command");
            let fallback_prefix = fallback
                .split_once("-EncodedCommand ")
                .map(|(prefix, _)| prefix)
                .expect("fallback should include encoded command");
            assert!(
                !fallback_prefix.contains('|')
                    && !fallback_prefix.contains("-Command")
                    && !update.contains("call powershell")
                    && !fallback_prefix.contains("python")
                    && !fallback_prefix.contains("pip"),
                "PowerShell fallback should be encoded, not called like a batch file or use pip: {update}"
            );
        }

        #[test]
        fn windows_path_with_space_is_double_quoted() {
            // A path with a space (`C:\Program Files\...`) must be wrapped in double quotes in the generated
            // command; otherwise bat / cmd /C parsing takes the first space as a token separator and the
            // arguments after it go wrong. The assertion is an exact equality to pin where the quotes are
            // (starts_with + contains would let through a regression where the double quotes are in the wrong
            // place but the match still succeeds).
            let (_dir, sub, bin_path) = setup_sibling("Program Files", "codex.cmd", &["npm.cmd"]);
            let cmd = anchored_command_from_paths("codex", &bin_path, &bin_path);
            let npm_full = format!("{}\\npm.cmd", sub.to_string_lossy());
            // codex anchors to npm (5092fe51); the full npm path with a space must still be wrapped in double
            // quotes.
            let expected = format!(
                "{} i -g @openai/codex@latest",
                expect_quoted_path(&npm_full)
            );
            assert_eq!(cmd.as_deref(), Some(expected.as_str()));
        }

        #[test]
        fn windows_full_batch_line_for_percent_path_uses_quadruple_escape() {
            // The fully generated batch line (`call ` + the anchored command) must quadruple-escape a path
            // with a literal `%`: `%foo%` -> `%%%%foo%%%%`. The first pass, by the .bat parser, turns it back
            // into `%%foo%%`, and the second pass, by call, into the literal `%foo%`. The helper unit tests
            // check the escaping inside `win_quote_path_for_batch`; this integration test checks that the
            // output of anchored_command_from_paths, once wrapped in call, that is the string that finally
            // lands in the .bat, still closes both rounds of expansion.
            let (_dir, sub, bin_path) = setup_sibling("path%foo%", "codex.cmd", &["npm.cmd"]);
            let anchored = anchored_command_from_paths("codex", &bin_path, &bin_path).unwrap();
            // The Windows branch of build_tool_action_line ends up building exactly `call <anchored>` (with
            // no other transformation in between), so format! reproduces that step here and no internal API
            // has to be exposed.
            let batch_line = format!("call {anchored}");
            // Compute the expected quoting of the full npm path with `expect_quoted_path`, which also covers
            // a temp root that contains a space (otherwise, with a space in sub itself and the subdirectory
            // `path%foo%` triggering the quadruple `%` escape, the expected value would lack its quotes and
            // the test would fail falsely).
            let npm_full = format!("{}\\npm.cmd", sub.to_string_lossy());
            // codex anchors to npm (5092fe51): the batch line is `call <full npm path> i -g ...`, and an npm
            // path with a literal `%` must still be quadruple-escaped.
            let expected = format!(
                "call {} i -g @openai/codex@latest",
                expect_quoted_path(&npm_full)
            );
            assert_eq!(batch_line, expected);
            // Pin it from both sides: the quadruple-escaped substring is present, and neither a leftover
            // double escape nor a literal `%foo%` appears.
            assert!(
                batch_line.contains("%%%%foo%%%%"),
                "batch line should contain the quadruple escape `%%%%foo%%%%`: {batch_line}"
            );
            assert!(
                !batch_line.contains("path%foo%"),
                "batch line should not contain an unescaped literal `%foo%` (call's second parse would expand it): {batch_line}"
            );
        }
    }

    /// Unit tests for the Windows-only helpers. On macOS/Linux the whole block is excluded by cfg and takes
    /// no part in `cargo test`; Windows CI (or cargo test on a local Windows machine) runs these cases. They
    /// cover: 1. double-quote quoting that mirrors the POSIX version; 2. sibling_bin_with_ext probing the
    /// filesystem in extension order and finding the first one that exists, and returning None when none
    /// exist or the directory is empty. A tempdir gives a clean filesystem sandbox.
    #[cfg(target_os = "windows")]
    mod windows_helpers {
        use super::super::*;

        #[test]
        fn win_quote_clean_path_stays_bare() {
            // A plain path has no special characters and gets no quotes, so the command shown stays clean.
            assert_eq!(
                win_quote_path_for_batch("C:\\Users\\me\\npm.cmd"),
                "C:\\Users\\me\\npm.cmd"
            );
        }

        #[test]
        fn win_quote_spaced_path_gets_quoted() {
            assert_eq!(
                win_quote_path_for_batch("C:\\Program Files\\nodejs\\npm.cmd"),
                "\"C:\\Program Files\\nodejs\\npm.cmd\""
            );
        }

        #[test]
        fn win_quote_ampersand_path_gets_quoted() {
            // `&` is the command separator of cmd, and NTFS allows it in a path. Without quotes,
            // `call C:\A&B\npm.cmd` is parsed as two commands, `call C:\A` and `B\npm.cmd`, and execution
            // goes wrong.
            assert_eq!(
                win_quote_path_for_batch("C:\\Tools&Dev\\npm.cmd"),
                "\"C:\\Tools&Dev\\npm.cmd\""
            );
        }

        #[test]
        fn win_quote_parens_path_gets_quoted() {
            // `(` / `)` delimit a code block in a .bat; they are literal only inside quotes.
            assert_eq!(
                win_quote_path_for_batch("C:\\Foo(x86)\\npm.cmd"),
                "\"C:\\Foo(x86)\\npm.cmd\""
            );
        }

        #[test]
        fn win_quote_caret_path_gets_quoted() {
            // `^` is the escape character of cmd; inside quotes it is literal.
            assert_eq!(
                win_quote_path_for_batch("C:\\foo^bar\\npm.cmd"),
                "\"C:\\foo^bar\\npm.cmd\""
            );
        }

        #[test]
        fn win_quote_percent_is_escaped_to_quadruple_percent() {
            // `%` goes through two rounds of expansion, one by the .bat and one by call. For call to see the
            // literal `%FOO%` in the end, the source .bat has to say `%%%%FOO%%%%` (first round -> `%%FOO%%`,
            // second round -> the literal `%FOO%`). The double escape `%%` is only right for echo or direct
            // execution; under call it is turned back into a variable reference and then substituted. This
            // case pins that the second parse by call must be closed by the quadruple escape.
            assert_eq!(
                win_quote_path_for_batch("C:\\path%foo%\\npm.cmd"),
                "C:\\path%%%%foo%%%%\\npm.cmd"
            );
        }

        #[test]
        fn win_quote_percent_with_space_gets_both() {
            // The quadruple `%` escape and the outer quotes are independent: a space triggers the quotes, a
            // `%` triggers the `%%%%` escape, and the two add up.
            assert_eq!(
                win_quote_path_for_batch("C:\\my %dir%\\npm.cmd"),
                "\"C:\\my %%%%dir%%%%\\npm.cmd\""
            );
        }

        #[test]
        fn win_quote_needs_quote_uses_original_path() {
            // Regression guard: `needs_quote` is decided on the original path, never on the escaped string.
            // Otherwise a path with no token-boundary character (such as `C:\path%foo%\npm.cmd`) would be
            // wrongly taken to need quotes once escaping has added more `%`. That is a hidden way in for an
            // implementation bug. The input has no token-boundary character, so it should get no outer
            // quotes, only the quadruple `%` escape.
            let out = win_quote_path_for_batch("C:\\foo%bar%\\npm.cmd");
            assert!(
                !out.starts_with('"'),
                "a path with only `%` should get no outer quotes: {out}"
            );
        }

        #[test]
        fn sibling_bin_picks_first_existing_extension() {
            // When `npm.cmd` and `npm.exe` both exist in the same directory, the candidate order `[cmd, exe]`
            // should pick .cmd. This is the idiom the official Node.js installer produces (.cmd is the entry,
            // .exe is the wrapper).
            let dir = tempfile::tempdir().unwrap();
            let cmd_path = dir.path().join("npm.cmd");
            let exe_path = dir.path().join("npm.exe");
            std::fs::write(&cmd_path, "").unwrap();
            std::fs::write(&exe_path, "").unwrap();

            let codex = dir.path().join("codex.cmd").to_string_lossy().to_string();
            let found = sibling_bin_with_ext(&codex, "npm", &["cmd", "exe"]).unwrap();
            assert_eq!(found, cmd_path.to_string_lossy());
        }

        #[test]
        fn sibling_bin_volta_prefers_exe() {
            // Volta is a native binary written in Rust, so the extension order should be [exe, cmd]. When
            // only .exe exists (the common case), that is the one found.
            let dir = tempfile::tempdir().unwrap();
            let exe_path = dir.path().join("volta.exe");
            std::fs::write(&exe_path, "").unwrap();

            let codex = dir.path().join("codex.exe").to_string_lossy().to_string();
            let found = sibling_bin_with_ext(&codex, "volta", &["exe", "cmd"]).unwrap();
            assert_eq!(found, exe_path.to_string_lossy());
        }

        #[test]
        fn sibling_bin_returns_none_when_none_exist() {
            // No candidate in the same directory gives None, and the anchoring layer then falls back to the
            // static command.
            let dir = tempfile::tempdir().unwrap();
            let codex = dir.path().join("codex.cmd").to_string_lossy().to_string();
            assert!(sibling_bin_with_ext(&codex, "npm", &["cmd", "exe"]).is_none());
        }

        #[test]
        fn sibling_bin_returns_none_when_no_parent() {
            // bin_path has no directory part (a bare file name), so parent_dir is an empty string and the
            // result is None.
            assert!(sibling_bin_with_ext("codex.cmd", "npm", &["cmd"]).is_none());
        }

        #[test]
        fn wsl_hermes_command_uses_unix_installer_not_powershell_or_pip() {
            // Past the wsl.exe boundary the command runs on Linux, so the Windows PowerShell installer does
            // not apply. It must not go through the python3/python pip chain either, to avoid Python version
            // and pyenv shim problems.
            let update_cmd =
                wsl_tool_action_shell_command("hermes", ToolLifecycleAction::Update).unwrap();
            assert!(
                update_cmd.starts_with("hermes update || bash -c 'tmp=$(mktemp) && curl -fsSL "),
                "WSL hermes update should try the CLI self-update first, then fall back to the official installer, got: {update_cmd}"
            );
            let fallback = update_cmd
                .split_once("||")
                .map(|(_, fallback)| fallback)
                .expect("update should include installer fallback");
            assert!(
                !fallback.contains('|')
                    && fallback.contains(" -o $tmp && bash $tmp")
                    && !update_cmd.contains("powershell")
                    && !update_cmd.contains("pip"),
                "WSL hermes fallback must not depend on pipefail/Windows installer/pip, got: {update_cmd}"
            );

            let install_cmd =
                wsl_tool_action_shell_command("hermes", ToolLifecycleAction::Install).unwrap();
            assert!(
                install_cmd.starts_with("bash -c 'tmp=$(mktemp) && curl -fsSL "),
                "WSL hermes install should go straight to the official Unix installer, got: {install_cmd}"
            );
            assert!(
                !install_cmd.contains('|') && install_cmd.contains(" -o $tmp && bash $tmp"),
                "WSL hermes install should not depend on pipefail, got: {install_cmd}"
            );
        }

        #[test]
        fn wsl_hermes_install_line_does_not_depend_on_outer_pipefail() {
            let line = build_wsl_tool_action_line("Ubuntu", HERMES_INSTALL_UNIX, None, None)
                .expect("valid WSL command line");
            assert!(line.starts_with("wsl.exe -d Ubuntu -- sh -c "));
            assert!(
                !line.contains("| bash") && line.contains(" -o $tmp && bash $tmp"),
                "the WSL subshell must not contain a curl-pipe installer: {line}"
            );
        }

        #[test]
        fn wsl_install_uses_posix_install_priority() {
            let claude =
                wsl_tool_action_shell_command("claude", ToolLifecycleAction::Install).unwrap();
            assert!(
                claude.starts_with("bash -c 'tmp=$(mktemp) && curl -fsSL https://claude.ai/install.sh ")
                    && claude.ends_with(" || npm i -g @anthropic-ai/claude-code@latest --ignore-scripts=false --include=optional --allow-scripts=@anthropic-ai/claude-code"),
                "WSL claude install should prefer native POSIX installer with npm fallback: {claude}"
            );
            assert!(!claude.contains("| bash"));

            let opencode =
                wsl_tool_action_shell_command("opencode", ToolLifecycleAction::Install).unwrap();
            assert!(
                opencode.starts_with(
                    "bash -c 'tmp=$(mktemp) && curl -fsSL https://opencode.ai/install "
                ) && opencode.contains(" || npm i -g opencode-ai@latest"),
                "WSL opencode install should prefer native POSIX installer with npm fallback: {opencode}"
            );
            assert!(!opencode.contains("| bash"));

            let codex =
                wsl_tool_action_shell_command("codex", ToolLifecycleAction::Install).unwrap();
            assert_eq!(
                codex,
                format!(
                    "CODEX_NON_INTERACTIVE=1 {CODEX_INSTALL_UNIX} || {}",
                    npm_install_command_for("codex").unwrap()
                ),
                "WSL codex install should prefer OpenAI's installer with npm fallback"
            );
            assert!(!codex.contains("| sh"));

            let grok = wsl_tool_action_shell_command("grok", ToolLifecycleAction::Install).unwrap();
            assert!(
                grok.starts_with(
                    "bash -c 'tmp=$(mktemp) && curl -fsSL https://x.ai/cli/install.sh "
                ) && grok.ends_with(&format!(" || {}", npm_install_command_for("grok").unwrap())),
                "WSL grok install should prefer native POSIX installer with npm fallback: {grok}"
            );
            assert!(!grok.contains("| bash"));
        }

        #[test]
        fn wsl_npm_tools_use_posix_update_chain_without_batch_call() {
            // Inside WSL a POSIX shell runs the command, so it must not carry the `call` of a Windows batch
            // file. The update fallback should also still try the official CLI self-upgrade first.
            let cmd = wsl_tool_action_shell_command("claude", ToolLifecycleAction::Update).unwrap();
            assert_eq!(
                cmd,
                "claude update || npm i -g @anthropic-ai/claude-code@latest --ignore-scripts=false --include=optional --allow-scripts=@anthropic-ai/claude-code"
            );
        }
    }

    /// Pins which install source `infer_install_source` gives each path. That function is where the anchoring
    /// idiom is decided: nvm/homebrew/volta/pnpm/... each lead to a different shape of upgrade command. It
    /// already normalizes its input with `replace('\\','/').to_ascii_lowercase()`, so Windows backslashes and
    /// case differences need no per-platform handling here. Pinning which path counts as which source keeps a
    /// future reordering of the substring checks from silently changing the classification.
    mod install_source_classification {
        use super::super::*;
        use std::path::Path;

        #[test]
        fn macos_homebrew_caskroom_is_homebrew() {
            assert_eq!(
                infer_install_source(Path::new("/opt/homebrew/Caskroom/codex/0.146.0/bin/codex")),
                "homebrew"
            );
            // The Intel prefix does not contain `/homebrew/`; the match has to come from `/caskroom/` itself.
            assert_eq!(
                infer_install_source(Path::new("/usr/local/Caskroom/codex/0.146.0/bin/codex")),
                "homebrew"
            );
        }

        #[test]
        fn intel_cask_launcher_uses_resolved_target() {
            // A standard Intel cask: the PATH entry is `/usr/local/bin/codex`, and only the real file is in
            // the Caskroom. Looking at the launcher alone gives `system`, and then both the badge and the
            // conflict diagnosis are wrong.
            assert_eq!(
                infer_install_source(Path::new("/usr/local/bin/codex")),
                "system"
            );
            assert_eq!(
                infer_install_source_for_install(
                    Path::new("/usr/local/bin/codex"),
                    Path::new("/usr/local/Caskroom/codex/0.146.0/bin/codex"),
                ),
                "homebrew"
            );
            // An nvm shim is still classified by its launcher; the real path must not take that over.
            assert_eq!(
                infer_install_source_for_install(
                    Path::new("/Users/me/.nvm/versions/node/v22.0.0/bin/codex"),
                    Path::new(
                        "/Users/me/.nvm/versions/node/v22.0.0/lib/node_modules/@openai/codex/bin/codex.js"
                    ),
                ),
                "nvm"
            );
        }

        #[test]
        fn macos_volta_with_dot_prefix() {
            assert_eq!(
                infer_install_source(Path::new("/Users/me/.volta/bin/codex")),
                "volta"
            );
        }

        #[test]
        fn windows_volta_localappdata_no_dot() {
            // `%LOCALAPPDATA%\Volta\bin\codex.exe` has no leading dot and is matched by the fallback
            // `/volta/` (lowercase after normalization). If only `/.volta/` were recognized, this kind of
            // Windows path would fall to system.
            assert_eq!(
                infer_install_source(Path::new(
                    "C:\\Users\\me\\AppData\\Local\\Volta\\bin\\codex.exe"
                )),
                "volta"
            );
        }

        #[test]
        fn windows_pnpm_localappdata() {
            // `%LOCALAPPDATA%\pnpm\codex.cmd` is the global bin directory of pnpm. Once it is recognized as
            // pnpm, the anchored command is `pnpm add -g <pkg>@latest` and not the sibling npm.
            assert_eq!(
                infer_install_source(Path::new("C:\\Users\\me\\AppData\\Local\\pnpm\\codex.cmd")),
                "pnpm"
            );
        }

        #[test]
        fn windows_nvm_falls_back_to_system() {
            // The path of a tool installed under nvm-windows has no `.nvm` in it (nvm-windows usually sits in
            // `%APPDATA%\nvm` or behind the `C:\Program Files\nodejs` symlink), and it is deliberately not
            // given a source of its own. The anchoring layer treats it as system -> sibling npm.cmd, which
            // matches how nvm-windows really works (its global packages are installed by the npm of the node
            // currently selected).
            assert_eq!(
                infer_install_source(Path::new(
                    "C:\\Users\\me\\AppData\\Roaming\\nvm\\v22.0.0\\codex.cmd"
                )),
                "system"
            );
        }

        #[test]
        fn windows_scoop_still_identified() {
            // Scoop already has a `/scoop/` branch. None of our 6 tools is a scoop formula, so this does not
            // really affect the anchoring decision (the anchoring layer uses the sibling npm.cmd), but the
            // classification is kept for later.
            assert_eq!(
                infer_install_source(Path::new("C:\\Users\\me\\scoop\\shims\\codex.cmd")),
                "scoop"
            );
        }
    }

    /// Generation of the anchored upgrade command, pinned as regression assertions on install paths surveyed
    /// on a real machine. On one machine, 4 tools happen to map to 4 ways of upgrading (native self-update /
    /// brew / nvm npm / homebrew npm), and any change that breaks one of them is caught by these cases at
    /// once.
    #[cfg(not(target_os = "windows"))]
    mod anchored_upgrade {
        use super::super::*;
        use std::path::Path;

        fn inst(path: &str, is_default: bool) -> ToolInstallation {
            ToolInstallation {
                path: path.to_string(),
                version: None,
                runnable: true,
                error: None,
                exited_with_error: false,
                source: infer_install_source(Path::new(path)).to_string(),
                is_path_default: is_default,
                // A test does not need to go through filesystem canonicalize. The POSIX anchoring tests care
                // that path and real are both passed to the pure string checks of
                // anchored_command_from_paths. The existing cases (brew_formula_extraction / claude_native_*)
                // call anchored_command_from_paths directly, not through installs_anchored_command. Here real
                // is for the layer above, default_install + read, so the same value is enough.
                real: std::path::PathBuf::from(path),
            }
        }

        #[test]
        fn claude_native_installer_uses_self_update() {
            // ~/.local/bin/claude resolves to a real file in ~/.local/share/claude/versions/ and has its own
            // self-update. It is not managed by npm, and it comes before nvm/homebrew in PATH, so an upgrade
            // through npm installs a copy for nothing. The launcher is called by its absolute path: under the
            // GUI's non-login `bash -c`, PATH has no ~/.local/bin, and a bare call would fail with
            // `claude: not found` (exit 127).
            let cmd = anchored_command_from_paths(
                "claude",
                "/Users/me/.local/bin/claude",
                "/Users/me/.local/share/claude/versions/2.1.146",
            );
            assert_eq!(cmd.as_deref(), Some("/Users/me/.local/bin/claude update"));
        }

        #[test]
        fn grok_native_installer_uses_self_update_with_installer_fallback() {
            // ~/.grok/bin/grok is a launcher symlink into ~/.grok/downloads.
            // Updating it through npm would create or mutate a different install.
            let cmd = anchored_command_from_paths(
                "grok",
                "/Users/me/.grok/bin/grok",
                "/Users/me/.grok/downloads/grok-macos-aarch64",
            );
            assert_eq!(
                cmd.as_deref(),
                Some(
                    format!(
                        "npm_config_allow_scripts=@xai-official/grok npm_config_ignore_scripts=false npm_config_include=optional /Users/me/.grok/bin/grok update || {GROK_INSTALL_UNIX}"
                    )
                    .as_str()
                )
            );
        }

        #[test]
        fn grok_native_update_falls_back_to_installer_not_npm() {
            // Guard in the other direction: `grok update` does the upgrade through `npm view` + `npm i -g`
            // internally, which gives ENOENT under the GUI's narrow PATH. The fallback must be the official
            // installer. With `npm i -g` it would have the same source as the primary (both fail together
            // when there is no node or the mirror lacks the tarball), and the `||` would be useless.
            let cmd = anchored_command_from_paths(
                "grok",
                "/Users/me/.grok/bin/grok",
                "/Users/me/.grok/downloads/grok-macos-aarch64",
            )
            .expect("native grok should anchor");
            let (_, fallback) = cmd.split_once(" || ").unwrap();
            assert!(fallback.contains("x.ai/cli/install.sh"), "{cmd}");
            assert!(
                !fallback.contains("npm"),
                "npm must not be the fallback: {cmd}"
            );
        }

        #[test]
        fn grok_custom_bin_dir_is_native_when_target_is_official_download() {
            let cmd = anchored_command_from_paths(
                "grok",
                "/Users/me/bin/grok",
                "/Users/me/.grok/downloads/grok-macos-aarch64",
            );
            assert_eq!(
                cmd.as_deref(),
                Some(
                    format!(
                        "npm_config_allow_scripts=@xai-official/grok npm_config_ignore_scripts=false npm_config_include=optional /Users/me/bin/grok update || {GROK_INSTALL_UNIX}"
                    )
                    .as_str()
                )
            );
        }

        #[test]
        fn gemini_homebrew_formula_uses_brew_upgrade() {
            // /opt/homebrew/bin/gemini resolves into Cellar/gemini-cli/...: a brew formula, not an npm global
            // package, and the formula name (gemini-cli) is not the npm package name (@google/gemini-cli).
            // brew sits in the same directory as the formula's entry, and it is called by the absolute path
            // `<dir>/brew`: under the GUI's non-login `bash -c`, PATH has no /opt/homebrew/bin, and a bare
            // call would fail with `brew: not found`.
            let cmd = anchored_command_from_paths(
                "gemini",
                "/opt/homebrew/bin/gemini",
                "/opt/homebrew/Cellar/gemini-cli/0.13.0/libexec/lib/node_modules/@google/gemini-cli/dist/index.js",
            );
            assert_eq!(
                cmd.as_deref(),
                Some("/opt/homebrew/bin/brew upgrade gemini-cli")
            );
        }

        #[test]
        fn codex_homebrew_formula_uses_brew_not_self_update() {
            // A Homebrew formula is managed by brew; even though Codex has a self-update, it is not run first
            // to change what is installed inside the Cellar.
            let cmd = anchored_command_from_paths(
                "codex",
                "/opt/homebrew/bin/codex",
                "/opt/homebrew/Cellar/codex/1.2.3/bin/codex",
            );
            assert_eq!(cmd.as_deref(), Some("/opt/homebrew/bin/brew upgrade codex"));
        }

        #[test]
        fn codex_homebrew_cask_uses_brew_upgrade_cask() {
            // `/opt/homebrew/bin/codex` resolves into Caskroom/codex/...: a brew cask, not an npm global
            // package. If it wrongly took the sibling `npm i -g @openai/codex`, npm's bin-links would fail
            // with EEXIST because `/opt/homebrew/bin/codex` does not belong to npm (#6562).
            let cmd = anchored_command_from_paths(
                "codex",
                "/opt/homebrew/bin/codex",
                "/opt/homebrew/Caskroom/codex/0.146.0/bin/codex",
            );
            assert_eq!(
                cmd.as_deref(),
                Some("/opt/homebrew/bin/brew upgrade --cask codex")
            );
        }

        #[test]
        fn intel_homebrew_cask_without_homebrew_prefix_still_uses_brew() {
            // The default Intel prefix is `/usr/local`, and the Caskroom path has no `/homebrew/` in it.
            // Resolving the real file must rely on the `Caskroom` segment itself, not on a substring of the
            // prefix.
            let cmd = anchored_command_from_paths(
                "codex",
                "/usr/local/bin/codex",
                "/usr/local/Caskroom/codex/0.146.0/bin/codex",
            );
            assert_eq!(
                cmd.as_deref(),
                Some("/usr/local/bin/brew upgrade --cask codex")
            );
        }

        #[test]
        fn gemini_nvm_anchors_to_npm_without_cli_update() {
            let cmd = anchored_command_from_paths(
                "gemini",
                "/Users/me/.nvm/versions/node/v22.14.0/bin/gemini",
                "/Users/me/.nvm/versions/node/v22.14.0/lib/node_modules/@google/gemini-cli/dist/index.js",
            );
            assert_eq!(
                cmd.as_deref(),
                Some(
                    "PATH='/Users/me/.nvm/versions/node/v22.14.0/bin':\"$PATH\" /Users/me/.nvm/versions/node/v22.14.0/bin/npm i -g @google/gemini-cli@latest"
                )
            );
        }

        #[test]
        fn grok_nvm_anchors_to_npm_without_cli_update() {
            let cmd = anchored_command_from_paths(
                "grok",
                "/Users/me/.nvm/versions/node/v22.14.0/bin/grok",
                "/Users/me/.nvm/versions/node/v22.14.0/lib/node_modules/@xai-official/grok/bin/grok",
            );
            assert_eq!(
                cmd.as_deref(),
                Some(
                    "PATH='/Users/me/.nvm/versions/node/v22.14.0/bin':\"$PATH\" /Users/me/.nvm/versions/node/v22.14.0/bin/npm i -g @xai-official/grok@latest --ignore-scripts=false --include=optional --allow-scripts=@xai-official/grok"
                )
            );
        }

        #[test]
        fn mcode_script_install_reruns_official_installer_in_place() {
            // `~/.minimax-code/bin/mcode` is the sh launcher of the official installer and is not managed by
            // the global npm. `mcode update` installs nothing without a TTY, so the installer is re-run with
            // MCODE_INSTALL_DIR instead.
            let expected =
                format!("MCODE_INSTALL_DIR='/Users/me/.minimax-code' {MCODE_INSTALL_UNIX}");
            for bin_path in [
                "/Users/me/.minimax-code/bin/mcode",
                "/Users/me/.local/bin/mcode",
            ] {
                let cmd = anchored_command_from_paths(
                    "mcode",
                    bin_path,
                    "/Users/me/.minimax-code/bin/mcode",
                );
                assert_eq!(cmd.as_deref(), Some(expected.as_str()));
            }
        }

        #[test]
        fn mcode_nvm_anchors_to_npm_with_allow_scripts() {
            let cmd = anchored_command_from_paths(
                "mcode",
                "/Users/me/.nvm/versions/node/v22.19.0/bin/mcode",
                "/Users/me/.nvm/versions/node/v22.19.0/lib/node_modules/@minimax-ai/code/cli.js",
            );
            assert_eq!(
                cmd.as_deref(),
                Some(
                    "PATH='/Users/me/.nvm/versions/node/v22.19.0/bin':\"$PATH\" /Users/me/.nvm/versions/node/v22.19.0/bin/npm i -g @minimax-ai/code@latest --ignore-scripts=false --include=optional \"--allow-scripts=@minimax-ai/code,better-sqlite3\""
                )
            );
        }

        #[test]
        fn claude_npm_sources_scope_postinstall_settings_to_primary_and_full_fallback() {
            for (path, dir) in [
                (
                    "/Users/me/.nvm/versions/node/v22/bin/claude",
                    "/Users/me/.nvm/versions/node/v22/bin",
                ),
                (
                    "/Users/me/.local/share/fnm_multishells/12345_abc/bin/claude",
                    "/Users/me/.local/share/fnm_multishells/12345_abc/bin",
                ),
                (
                    "/Users/me/.local/share/mise/installs/node/22/bin/claude",
                    "/Users/me/.local/share/mise/installs/node/22/bin",
                ),
                ("/opt/homebrew/bin/claude", "/opt/homebrew/bin"),
            ] {
                let mut install = inst(path, true);
                install.real = PathBuf::from(format!(
                    "{}/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe",
                    dir.trim_end_matches("/bin")
                ));
                let command = installs_anchored_command("claude", &[install]).unwrap();
                let (primary, fallback) = command.split_once(" || ").unwrap();
                assert_eq!(
                    primary,
                    format!(
                        "npm_config_allow_scripts=@anthropic-ai/claude-code npm_config_ignore_scripts=false npm_config_include=optional {path} update"
                    )
                );
                assert_eq!(
                    fallback,
                    format!(
                        "PATH='{dir}':\"$PATH\" {dir}/npm i -g @anthropic-ai/claude-code@latest --ignore-scripts=false --include=optional --allow-scripts=@anthropic-ai/claude-code"
                    )
                );
            }
        }

        #[test]
        fn opencode_npm_sources_scope_postinstall_settings_to_primary_and_fallback() {
            // opencode-ai's postinstall lays the platform binary over the text
            // placeholder at bin/opencode.exe; npm 12 blocks it by default (#8863).
            let dir = "/Users/me/.nvm/versions/node/v22/bin";
            let path = format!("{dir}/opencode");
            let mut install = inst(&path, true);
            install.real = PathBuf::from(
                "/Users/me/.nvm/versions/node/v22/lib/node_modules/opencode-ai/bin/opencode.exe",
            );
            let command = installs_anchored_command("opencode", &[install]).unwrap();
            let (primary, fallback) = command.split_once(" || ").unwrap();
            assert_eq!(
                primary,
                format!(
                    "npm_config_allow_scripts=opencode-ai npm_config_ignore_scripts=false npm_config_include=optional {path} upgrade"
                )
            );
            assert_eq!(
                fallback,
                format!(
                    "PATH='{dir}':\"$PATH\" {dir}/npm i -g opencode-ai@latest --ignore-scripts=false --include=optional --allow-scripts=opencode-ai"
                )
            );
            assert_eq!(
                anchored_command_from_paths(
                    "opencode",
                    "/usr/local/bin/opencode",
                    "/usr/local/lib/node_modules/opencode-ai/bin/opencode.exe",
                ),
                Some(
                    "npm_config_allow_scripts=opencode-ai npm_config_ignore_scripts=false npm_config_include=optional /usr/local/bin/opencode upgrade"
                        .to_string()
                )
            );
        }

        #[test]
        fn claude_system_npm_prefixes_scope_postinstall_settings_without_fallback() {
            // Launchers classified as `system` have no sibling-npm fallback, so the
            // primary update is their only chance to keep npm 12 from breaking Claude.
            for (path, real) in [
                (
                    "/usr/local/bin/claude",
                    "/usr/local/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe",
                ),
                (
                    "/Users/me/.npm-global/bin/claude",
                    "/Users/me/.npm-global/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe",
                ),
                (
                    "/usr/bin/claude",
                    "/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js",
                ),
            ] {
                assert_eq!(
                    anchored_command_from_paths("claude", path, real),
                    Some(format!(
                        "npm_config_allow_scripts=@anthropic-ai/claude-code npm_config_ignore_scripts=false npm_config_include=optional {path} update"
                    ))
                );
            }
        }

        #[test]
        fn claude_other_install_sources_keep_their_update_policy() {
            for (path, real, expected) in [
                (
                    "/Users/me/.nvm/versions/node/v22/bin/claude",
                    "/Users/me/.local/share/claude/versions/2.1.146",
                    "/Users/me/.nvm/versions/node/v22/bin/claude update",
                ),
                (
                    "/opt/homebrew/bin/claude",
                    "/opt/homebrew/Cellar/claude-code/2.1.146/bin/claude",
                    "/opt/homebrew/bin/brew upgrade claude-code",
                ),
                (
                    "/Users/me/.volta/bin/claude",
                    "/Users/me/.volta/bin/claude",
                    "/Users/me/.volta/bin/claude update || /Users/me/.volta/bin/volta install @anthropic-ai/claude-code",
                ),
                (
                    "/Users/me/.bun/bin/claude",
                    "/Users/me/.bun/bin/claude",
                    "/Users/me/.bun/bin/claude update || /Users/me/.bun/bin/bun add -g @anthropic-ai/claude-code@latest",
                ),
                (
                    "/usr/local/bin/claude",
                    "/usr/local/bin/claude",
                    "/usr/local/bin/claude update",
                ),
            ] {
                assert_eq!(
                    anchored_command_from_paths("claude", path, real).as_deref(),
                    Some(expected)
                );
            }
        }

        #[test]
        fn claude_updater_child_inherits_scoped_settings_without_parent_leakage() {
            use std::os::unix::fs::PermissionsExt;
            use std::process::Command;

            let temp = tempfile::tempdir().expect("temp dir should be created");
            let bin = temp.path().join("home dir/.nvm/versions/node/v22/bin");
            std::fs::create_dir_all(&bin).unwrap();
            let claude = bin.join("claude");
            let npm = bin.join("npm");
            std::fs::write(
                &claude,
                "#!/bin/sh\n[ \"$1\" = update ] || exit 99\nnpm install -g @anthropic-ai/claude-code@latest\nexit \"$TEST_CLAUDE_EXIT\"\n",
            )
            .unwrap();
            std::fs::write(
                &npm,
                "#!/bin/sh\nprintf '%s|%s|%s|%s\n' \"\u{24}{npm_config_allow_scripts-unset}\" \"\u{24}{npm_config_ignore_scripts-unset}\" \"\u{24}{npm_config_include-unset}\" \"\u{24}*\"\n[ \"$1\" != i ] || exit \"$TEST_FALLBACK_EXIT\"\n",
            )
            .unwrap();
            for executable in [&claude, &npm] {
                std::fs::set_permissions(executable, std::fs::Permissions::from_mode(0o755))
                    .unwrap();
            }

            let mut install = inst(&claude.to_string_lossy(), true);
            install.real = temp.path().join(
                "home dir/.nvm/versions/node/v22/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe",
            );
            let command = installs_anchored_command("claude", &[install]).unwrap();
            let script = format!(
                "set -e\n{command}\nprintf 'after|%s|%s|%s\n' \"$npm_config_allow_scripts\" \"$npm_config_ignore_scripts\" \"$npm_config_include\""
            );
            let primary = "@anthropic-ai/claude-code|false|optional|install -g @anthropic-ai/claude-code@latest\n";
            let fallback = "previous-package|true|prod|i -g @anthropic-ai/claude-code@latest --ignore-scripts=false --include=optional --allow-scripts=@anthropic-ai/claude-code\n";
            for (primary_exit, fallback_exit, expected_code, expected_output) in [
                (
                    "0",
                    "0",
                    0,
                    format!("{primary}after|previous-package|true|prod\n"),
                ),
                (
                    "1",
                    "0",
                    0,
                    format!("{primary}{fallback}after|previous-package|true|prod\n"),
                ),
                ("1", "42", 42, format!("{primary}{fallback}")),
            ] {
                let output = Command::new("/bin/bash")
                    .args(["-c", &script])
                    .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
                    .env("npm_config_allow_scripts", "previous-package")
                    .env("npm_config_ignore_scripts", "true")
                    .env("npm_config_include", "prod")
                    .env("TEST_CLAUDE_EXIT", primary_exit)
                    .env("TEST_FALLBACK_EXIT", fallback_exit)
                    .output()
                    .expect("Claude update chain should start");
                assert_eq!(
                    output.status.code(),
                    Some(expected_code),
                    "{}",
                    String::from_utf8_lossy(&output.stderr)
                );
                assert_eq!(String::from_utf8_lossy(&output.stdout), expected_output);
            }
        }

        #[test]
        fn codex_nvm_anchors_to_that_npm() {
            // Codex does not self-update (on an npm install, `codex update` is only a bare `npm install -g`,
            // yet it reports a false success that hides a missing platform binary). It anchors straight to
            // the npm of the same node, not the first npm on PATH. For the uninstall+install self-heal of a
            // broken install, see codex_missing_platform_binary_*.
            let cmd = anchored_command_from_paths(
                "codex",
                "/Users/me/.nvm/versions/node/v22.14.0/bin/codex",
                "/Users/me/.nvm/versions/node/v22.14.0/lib/node_modules/@openai/codex/bin/codex.js",
            );
            assert_eq!(
                cmd.as_deref(),
                Some("PATH='/Users/me/.nvm/versions/node/v22.14.0/bin':\"$PATH\" /Users/me/.nvm/versions/node/v22.14.0/bin/npm i -g @openai/codex@latest")
            );
        }

        #[test]
        fn homebrew_npm_global_package_anchors_not_brew() {
            // openclaw is installed in the global directory of Homebrew's node (lib/node_modules, not
            // Cellar): it is an npm global package, and when the official update fails it anchors to npm, not
            // to brew upgrade.
            let cmd = anchored_command_from_paths(
                "openclaw",
                "/opt/homebrew/bin/openclaw",
                "/opt/homebrew/lib/node_modules/openclaw/openclaw.mjs",
            );
            assert_eq!(
                cmd.as_deref(),
                Some("/opt/homebrew/bin/openclaw update --yes || PATH='/opt/homebrew/bin':\"$PATH\" /opt/homebrew/bin/npm i -g openclaw@latest")
            );
        }

        #[test]
        fn volta_self_update_chain_anchors_to_volta() {
            // `~/.volta/bin` is usually not in the PATH of the GUI's non-login `bash -c`, and the user may
            // have another volta on PATH, so the command must anchor by absolute path to the copy the command
            // line resolves to. openclaw (still in prefers_official_update) covers the self-update chain of
            // the volta branch; codex no longer self-updates (see codex_volta_anchors_to_volta_install).
            let cmd = anchored_command_from_paths(
                "openclaw",
                "/Users/me/.volta/bin/openclaw",
                "/Users/me/.volta/tools/image/packages/openclaw/lib/node_modules/openclaw",
            );
            assert_eq!(
                cmd.as_deref(),
                Some("/Users/me/.volta/bin/openclaw update --yes || /Users/me/.volta/bin/volta install openclaw")
            );
        }

        #[test]
        fn codex_volta_anchors_to_volta_install() {
            // codex anchors to the volta the command line resolves to, but does not self-update: a plain
            // `volta install`.
            let cmd = anchored_command_from_paths(
                "codex",
                "/Users/me/.volta/bin/codex",
                "/Users/me/.volta/tools/image/packages/codex/lib/node_modules/@openai/codex",
            );
            assert_eq!(
                cmd.as_deref(),
                Some("/Users/me/.volta/bin/volta install @openai/codex")
            );
        }

        #[test]
        fn bun_uses_bun_add() {
            // OpenCode runs the official upgrade first; when that fails, bun works like volta: an absolute
            // path that writes back to the original install source.
            let cmd = anchored_command_from_paths(
                "opencode",
                "/Users/me/.bun/bin/opencode",
                "/Users/me/.bun/install/global/node_modules/opencode-ai/bin/opencode",
            );
            assert_eq!(
                cmd.as_deref(),
                Some("/Users/me/.bun/bin/opencode upgrade || /Users/me/.bun/bin/bun add -g opencode-ai@latest")
            );
        }

        #[test]
        fn omp_updates_through_its_own_updater_with_source_specific_fallbacks() {
            // Homebrew owns its formula even though `omp update` would also delegate.
            assert_eq!(
                anchored_command_from_paths(
                    "omp",
                    "/opt/homebrew/bin/omp",
                    "/opt/homebrew/Cellar/omp/14.1.0/bin/omp",
                )
                .as_deref(),
                Some("/opt/homebrew/bin/brew upgrade omp")
            );
            // A bun global keeps bun as the fallback.
            assert_eq!(
                anchored_command_from_paths(
                    "omp",
                    "/Users/me/.bun/bin/omp",
                    "/Users/me/.bun/install/global/node_modules/@oh-my-pi/pi-coding-agent/src/cli.ts",
                )
                .as_deref(),
                Some("/Users/me/.bun/bin/omp update || /Users/me/.bun/bin/bun add -g @oh-my-pi/pi-coding-agent@latest")
            );
            // The installer's prebuilt binary updates itself; no npm fallback is invented.
            assert_eq!(
                anchored_command_from_paths(
                    "omp",
                    "/Users/me/.local/bin/omp",
                    "/Users/me/.local/bin/omp",
                )
                .as_deref(),
                Some("/Users/me/.local/bin/omp update")
            );
            // npm and other node managers cannot run omp, so they never become a fallback.
            assert_eq!(
                anchored_command_from_paths(
                    "omp",
                    "/Users/me/.nvm/versions/node/v22.0.0/bin/omp",
                    "/Users/me/.nvm/versions/node/v22.0.0/lib/node_modules/@oh-my-pi/pi-coding-agent/src/cli.ts",
                )
                .as_deref(),
                Some("/Users/me/.nvm/versions/node/v22.0.0/bin/omp update")
            );
            // `omp update` exits 0 on Nix without updating: leave it to the user.
            assert_eq!(
                anchored_command_from_paths(
                    "omp",
                    "/Users/me/.nix-profile/bin/omp",
                    "/nix/store/abc-omp-14.1.0/bin/omp",
                ),
                None
            );
        }

        #[test]
        fn volta_path_with_space_is_quoted() {
            // The volta branch uses `<dir>/volta`; a directory with a space needs POSIX quoting here as well.
            let cmd = anchored_command_from_paths(
                "codex",
                "/Users/my name/.volta/bin/codex",
                "/Users/my name/.volta/tools/image/packages/codex/lib/node_modules/@openai/codex",
            );
            assert_eq!(
                cmd.as_deref(),
                Some("'/Users/my name/.volta/bin/volta' install @openai/codex")
            );
        }

        #[test]
        fn bun_path_with_space_is_quoted() {
            // The bun branch shares sibling_bin + quote_path_if_spaced with volta; this case pins the quoting
            // at the head of the `bun add -g` command.
            let cmd = anchored_command_from_paths(
                "opencode",
                "/Users/my name/.bun/bin/opencode",
                "/Users/my name/.bun/install/global/node_modules/opencode-ai/bin/opencode",
            );
            assert_eq!(
                cmd.as_deref(),
                Some("'/Users/my name/.bun/bin/opencode' upgrade || '/Users/my name/.bun/bin/bun' add -g opencode-ai@latest")
            );
        }

        #[test]
        fn hermes_uses_cli_update_anchor() {
            // Hermes has its own `hermes update`. Anchor to the CLI the command line uses by default, to keep
            // Shoal Workbench from hitting Python >=3.11 or pyenv shim problems when it guesses the system
            // Python/pip.
            let cmd = anchored_command_from_paths(
                "hermes",
                "/usr/local/bin/hermes",
                "/usr/local/bin/hermes",
            );
            assert_eq!(cmd.as_deref(), Some("/usr/local/bin/hermes update"));
        }

        #[test]
        fn agy_updates_itself_even_from_a_homebrew_cask() {
            // The cask is auto_updates, so `brew upgrade` skips it; agy replaces its own binary.
            for real in [
                "/opt/homebrew/Caskroom/antigravity-cli/1.3.4,5524158944247808/antigravity",
                "/opt/homebrew/bin/agy",
            ] {
                let cmd = anchored_command_from_paths("agy", "/opt/homebrew/bin/agy", real);
                assert_eq!(cmd.as_deref(), Some("/opt/homebrew/bin/agy update"));
            }
        }

        #[test]
        fn opencode_native_install_uses_cli_upgrade_without_package_fallback() {
            // The opencode install.sh installs to ~/.opencode/bin (a standalone binary with no sibling npm):
            // the command cannot anchor to `<dir>/npm` (that always fails), but it can anchor to the CLI
            // itself and run the official upgrade.
            let cmd = anchored_command_from_paths(
                "opencode",
                "/Users/me/.opencode/bin/opencode",
                "/Users/me/.opencode/bin/opencode",
            );
            assert_eq!(
                cmd.as_deref(),
                Some("/Users/me/.opencode/bin/opencode upgrade")
            );
        }

        #[test]
        fn go_bin_opencode_uses_cli_upgrade_without_package_fallback() {
            // The same goes for ~/go/bin: no sibling npm, but the CLI itself can handle the official OpenCode
            // upgrade.
            let cmd = anchored_command_from_paths(
                "opencode",
                "/Users/me/go/bin/opencode",
                "/Users/me/go/bin/opencode",
            );
            assert_eq!(cmd.as_deref(), Some("/Users/me/go/bin/opencode upgrade"));
        }

        #[test]
        fn fnm_install_anchors_to_that_npm() {
            // fnm is a node manager that comes with a sibling npm, so the command anchors to the npm in that
            // place.
            let cmd = anchored_command_from_paths(
                "codex",
                "/Users/me/.local/share/fnm_multishells/12345_abc/bin/codex",
                "/Users/me/.local/share/fnm_multishells/12345_abc/lib/node_modules/@openai/codex/bin/codex.js",
            );
            assert_eq!(
                cmd.as_deref(),
                Some(
                    "PATH='/Users/me/.local/share/fnm_multishells/12345_abc/bin':\"$PATH\" /Users/me/.local/share/fnm_multishells/12345_abc/bin/npm i -g @openai/codex@latest"
                )
            );
        }

        #[test]
        fn path_with_space_is_quoted() {
            let cmd = anchored_command_from_paths(
                "codex",
                "/Users/my name/.nvm/versions/node/v22/bin/codex",
                "/Users/my name/.nvm/versions/node/v22/lib/node_modules/@openai/codex/bin/codex.js",
            );
            assert_eq!(
                cmd.as_deref(),
                Some("PATH='/Users/my name/.nvm/versions/node/v22/bin':\"$PATH\" '/Users/my name/.nvm/versions/node/v22/bin/npm' i -g @openai/codex@latest")
            );
        }

        #[test]
        fn npm_anchor_supplies_sibling_node_to_env_shebang() {
            use std::os::unix::fs::PermissionsExt;
            use std::process::Command;

            let temp = tempfile::tempdir().expect("temp dir should be created");
            let bin = temp.path().join("home dir/.nvm/versions/node/v22.14.0/bin");
            std::fs::create_dir_all(&bin).expect("node bin should be created");

            let marker = temp.path().join("sibling-node-used");
            let node = bin.join("node");
            let npm = bin.join("npm");
            std::fs::write(
                &node,
                format!(
                    "#!/bin/sh\nprintf sibling-node > {}\n",
                    shell_single_quote(&marker.to_string_lossy())
                ),
            )
            .expect("fake node should be written");
            std::fs::write(&npm, "#!/usr/bin/env node\n").expect("fake npm should be written");
            for executable in [&node, &npm] {
                let mut permissions = std::fs::metadata(executable)
                    .expect("fake executable metadata should exist")
                    .permissions();
                permissions.set_mode(0o755);
                std::fs::set_permissions(executable, permissions)
                    .expect("fake executable should be executable");
            }

            let codex = bin.join("codex").to_string_lossy().into_owned();
            let real = temp
                .path()
                .join("home dir/.nvm/versions/node/v22.14.0/lib/node_modules/@openai/codex/bin/codex.js")
                .to_string_lossy()
                .into_owned();
            let command = anchored_command_from_paths("codex", &codex, &real)
                .expect("nvm codex should produce an anchored npm command");
            let output = Command::new("/bin/bash")
                .args(["-c", &command])
                .env("PATH", "/usr/bin:/bin")
                .output()
                .expect("anchored npm command should start");

            assert!(
                output.status.success(),
                "anchored npm command failed: {}",
                decode_command_output(&output.stderr)
            );
            assert_eq!(
                std::fs::read_to_string(marker).expect("sibling node should leave a marker"),
                "sibling-node"
            );
        }

        #[test]
        fn claude_native_path_with_space_is_quoted() {
            // The claude branch must POSIX-quote a bin_path with a space as well; otherwise the shell splits
            // `/Users/my name/.local/bin/claude update` into words.
            let cmd = anchored_command_from_paths(
                "claude",
                "/Users/my name/.local/bin/claude",
                "/Users/my name/.local/share/claude/versions/2.1.146",
            );
            assert_eq!(
                cmd.as_deref(),
                Some("'/Users/my name/.local/bin/claude' update")
            );
        }

        #[test]
        fn brew_path_with_space_is_quoted() {
            // The brew branch uses `<directory of bin_path>/brew`; a directory with a space must be quoted
            // here as well.
            let cmd = anchored_command_from_paths(
                "gemini",
                "/opt/my brew/bin/gemini",
                "/opt/my brew/Cellar/gemini-cli/0.13.0/libexec/lib/node_modules/@google/gemini-cli/dist/index.js",
            );
            assert_eq!(
                cmd.as_deref(),
                Some("'/opt/my brew/bin/brew' upgrade gemini-cli")
            );
        }

        #[test]
        fn brew_cask_path_with_space_is_quoted() {
            let cmd = anchored_command_from_paths(
                "codex",
                "/opt/my brew/bin/codex",
                "/opt/my brew/Caskroom/codex/0.146.0/bin/codex",
            );
            assert_eq!(
                cmd.as_deref(),
                Some("'/opt/my brew/bin/brew' upgrade --cask codex")
            );
        }

        #[test]
        fn brew_formula_extraction() {
            assert_eq!(
                brew_formula_from_path("/opt/homebrew/Cellar/gemini-cli/0.13.0/bin/gemini")
                    .as_deref(),
                Some("gemini-cli")
            );
            // A node global package is not under Cellar, so it is not a formula.
            assert_eq!(
                brew_formula_from_path("/opt/homebrew/lib/node_modules/openclaw/openclaw.mjs"),
                None
            );
            assert_eq!(
                brew_formula_from_path("/Users/me/.nvm/versions/node/v22/lib/node_modules/x"),
                None
            );
            // A Caskroom path is not a formula.
            assert_eq!(
                brew_formula_from_path("/opt/homebrew/Caskroom/codex/0.146.0/bin/codex"),
                None
            );
        }

        #[test]
        fn brew_cask_extraction() {
            assert_eq!(
                brew_cask_from_path("/opt/homebrew/Caskroom/codex/0.146.0/bin/codex").as_deref(),
                Some("codex")
            );
            // The Intel prefix has no /homebrew/ in it, and the token is still extracted.
            assert_eq!(
                brew_cask_from_path("/usr/local/Caskroom/codex/0.146.0/bin/codex").as_deref(),
                Some("codex")
            );
            // Neither a formula nor an npm global package is a cask.
            assert_eq!(
                brew_cask_from_path("/opt/homebrew/Cellar/codex/1.2.3/bin/codex"),
                None
            );
            assert_eq!(
                brew_cask_from_path("/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js"),
                None
            );
        }

        #[test]
        fn sibling_bin_returns_none_when_bin_path_has_no_directory() {
            // bin_path has no `/`, so parent_dir returns an empty string and sibling_bin cannot build an
            // absolute path: it returns None. The caller, anchored_command_from_paths, then degrades as a
            // whole to the static fallback command instead of quietly building a command that depends on
            // PATH, such as `npm i -g <pkg>` (which would break the "absolute path only" invariant). In
            // practice every bin_path that comes from enumerate_tool_installations is absolute, so this guard
            // is not expected to fire, but it keeps the helper consistent with what the function's doc says.
            assert_eq!(sibling_bin("codex", "npm"), None);
            assert_eq!(sibling_bin("", "brew"), None);
            // With a `/` in it, an absolute path can be built; this is the usual path.
            assert_eq!(
                sibling_bin("/opt/homebrew/bin/gemini", "brew").as_deref(),
                Some("/opt/homebrew/bin/brew")
            );
        }

        #[test]
        fn default_install_prefers_path_default() {
            let installs = vec![
                inst("/opt/homebrew/bin/openclaw", false),
                inst("/Users/me/.nvm/versions/node/v22/bin/openclaw", true),
            ];
            assert_eq!(
                default_install(&installs).map(|i| i.path.as_str()),
                Some("/Users/me/.nvm/versions/node/v22/bin/openclaw")
            );
        }

        #[test]
        fn default_install_falls_back_to_sole_entry() {
            let installs = vec![inst("/opt/homebrew/bin/gemini", false)];
            assert_eq!(
                default_install(&installs).map(|i| i.path.as_str()),
                Some("/opt/homebrew/bin/gemini")
            );
        }

        #[test]
        fn default_install_none_when_ambiguous() {
            let installs = vec![
                inst("/opt/homebrew/bin/openclaw", false),
                inst("/Users/me/.nvm/versions/node/v22/bin/openclaw", false),
            ];
            assert!(default_install(&installs).is_none());
        }

        #[test]
        fn codex_missing_platform_binary_self_heals_via_uninstall_install() {
            // The platform binary is missing, so `codex --version` reports "Missing optional dependency" and
            // exits non-zero, and enumerate marks runnable=false. In this state a plain `npm i -g @latest` is
            // a no-op and repairs nothing, so the upgrade path reinstalls with uninstall+install to bring the
            // platform binary back (`|| true` lets install go on under set -e when uninstall returns non-zero
            // on a half-broken package).
            let mut broken = inst("/Users/me/.nvm/versions/node/v22.14.0/bin/codex", true);
            broken.runnable = false;
            broken.exited_with_error = true;
            assert_eq!(
                installs_anchored_command("codex", &[broken]).as_deref(),
                Some("PATH='/Users/me/.nvm/versions/node/v22.14.0/bin':\"$PATH\" /Users/me/.nvm/versions/node/v22.14.0/bin/npm uninstall -g @openai/codex || true; PATH='/Users/me/.nvm/versions/node/v22.14.0/bin':\"$PATH\" /Users/me/.nvm/versions/node/v22.14.0/bin/npm i -g @openai/codex@latest")
            );
        }

        #[test]
        fn codex_probe_timeout_uses_plain_npm_not_uninstall() {
            // `--version` was killed on timeout, or failed to start: runnable=false, but the command itself
            // reported no error, so this must not be taken as a broken install. With uninstall and reinstall,
            // a failed install leaves the old version gone and the user sees "not installed"; when a plain
            // `npm i -g` fails, npm rolls back and the old version is still there.
            let mut probe_failed = inst("/Users/me/.nvm/versions/node/v22.14.0/bin/codex", true);
            probe_failed.runnable = false;
            probe_failed.error = Some("Command timed out after 10s".to_string());
            let cmd = installs_anchored_command("codex", &[probe_failed]);
            assert_eq!(
                cmd.as_deref(),
                Some("PATH='/Users/me/.nvm/versions/node/v22.14.0/bin':\"$PATH\" /Users/me/.nvm/versions/node/v22.14.0/bin/npm i -g @openai/codex@latest")
            );
            assert!(!cmd.unwrap().contains("uninstall"));
        }

        #[test]
        fn codex_runnable_uses_plain_npm_not_self_heal() {
            // Upgrading a healthy (runnable=true) codex: anchor to npm, with no reinstall and without running
            // `codex update`, whose false success would hide a broken install.
            let healthy = inst("/Users/me/.nvm/versions/node/v22.14.0/bin/codex", true);
            let cmd = installs_anchored_command("codex", &[healthy]);
            assert_eq!(
                cmd.as_deref(),
                Some("PATH='/Users/me/.nvm/versions/node/v22.14.0/bin':\"$PATH\" /Users/me/.nvm/versions/node/v22.14.0/bin/npm i -g @openai/codex@latest")
            );
            assert!(!cmd.unwrap().contains("uninstall"));
        }

        #[test]
        fn codex_broken_homebrew_formula_uses_brew_not_npm_repair() {
            // A broken codex installed by a brew formula (real in Cellar): the self-heal gate must narrow
            // what it admits, so that this falls back to `brew upgrade codex`. If it wrongly took the npm
            // reinstall, npm could not reach the copy in Cellar and would instead install a second, npm
            // global codex on the side, making a double install.
            let broken = ToolInstallation {
                path: "/opt/homebrew/bin/codex".to_string(),
                version: None,
                runnable: false,
                error: None,
                exited_with_error: true,
                source: "homebrew".to_string(),
                is_path_default: true,
                real: std::path::PathBuf::from("/opt/homebrew/Cellar/codex/1.2.3/bin/codex"),
            };
            assert_eq!(
                installs_anchored_command("codex", &[broken]).as_deref(),
                Some("/opt/homebrew/bin/brew upgrade codex")
            );
        }

        #[test]
        fn codex_broken_homebrew_cask_uses_brew_not_npm_repair() {
            // A broken codex installed by a brew cask (real in Caskroom): as with a formula, it must fall
            // back to `brew upgrade --cask`. A wrong npm uninstall+install would hit EEXIST, or install a
            // second npm global package on the side that fights over the same `/opt/homebrew/bin/codex`.
            let broken = ToolInstallation {
                path: "/opt/homebrew/bin/codex".to_string(),
                version: None,
                runnable: false,
                error: None,
                exited_with_error: true,
                source: "homebrew".to_string(),
                is_path_default: true,
                real: std::path::PathBuf::from("/opt/homebrew/Caskroom/codex/0.146.0/bin/codex"),
            };
            assert_eq!(
                installs_anchored_command("codex", &[broken]).as_deref(),
                Some("/opt/homebrew/bin/brew upgrade --cask codex")
            );
        }

        #[test]
        fn codex_broken_volta_uses_volta_install_not_npm_repair() {
            // A broken codex installed by volta falls back to `volta install`, not to the npm reinstall.
            let mut broken = inst("/Users/me/.volta/bin/codex", true);
            broken.runnable = false;
            broken.exited_with_error = true;
            assert_eq!(
                installs_anchored_command("codex", &[broken]).as_deref(),
                Some("/Users/me/.volta/bin/volta install @openai/codex")
            );
        }

        #[test]
        fn codex_broken_bun_uses_bun_add_not_phantom_npm() {
            // A broken codex installed by bun falls back to `bun add`, and must never build `~/.bun/bin/npm`
            // (the bun directory has no npm, so that path does not exist and running it fails at once).
            let mut broken = inst("/Users/me/.bun/bin/codex", true);
            broken.runnable = false;
            broken.exited_with_error = true;
            let cmd = installs_anchored_command("codex", &[broken]);
            assert_eq!(
                cmd.as_deref(),
                Some("/Users/me/.bun/bin/bun add -g @openai/codex@latest")
            );
            assert!(!cmd.unwrap().contains("npm"));
        }

        #[test]
        fn codex_standalone_reruns_official_installer_in_place() {
            // #7650: a codex installed by the official standalone installer used to be classified as a system
            // source; anchoring found nothing, and it fell back to a bare `npm i -g`, which installed a
            // second, npm copy. Now the official installer is re-run with CODEX_INSTALL_DIR / CODEX_HOME.
            // `codex update` is not used: offline, it exits 0 with a false success.
            let cmd = anchored_command_from_paths(
                "codex",
                "/Users/me/.local/bin/codex",
                "/Users/me/.codex/packages/standalone/releases/0.157.0-aarch64-apple-darwin/bin/codex",
            )
            .unwrap();
            assert_eq!(
                cmd,
                format!(
                    "CODEX_NON_INTERACTIVE=1 CODEX_INSTALL_DIR='/Users/me/.local/bin' CODEX_HOME='/Users/me/.codex' {CODEX_INSTALL_UNIX}"
                )
            );
            assert!(!cmd.contains("npm"), "npm must not be used: {cmd}");
            assert!(
                !cmd.contains("codex update"),
                "codex update fakes success: {cmd}"
            );
        }

        #[test]
        fn codex_standalone_custom_dirs_are_written_back() {
            // An install made with a custom CODEX_INSTALL_DIR / CODEX_HOME: if these are not passed back
            // explicitly, the installer installs into the default ~/.local/bin and ~/.codex, and the copy the
            // command line really uses stays as it was.
            let cmd = anchored_command_from_paths(
                "codex",
                "/opt/tools/codex bin/codex",
                "/data/codex-home/packages/standalone/releases/0.157.0-x86_64-unknown-linux-musl/bin/codex",
            );
            assert_eq!(
                cmd,
                Some(format!(
                    "CODEX_NON_INTERACTIVE=1 CODEX_INSTALL_DIR='/opt/tools/codex bin' CODEX_HOME='/data/codex-home' {CODEX_INSTALL_UNIX}"
                ))
            );
        }

        #[test]
        fn codex_broken_standalone_reinstalls_via_installer_not_npm_repair() {
            // A standalone install that does not run: the npm self-heal gate admits only
            // nvm/fnm/mise/homebrew, so this is handed back to anchoring and the official installer
            // reinstalls the same place.
            let broken = ToolInstallation {
                path: "/Users/me/.local/bin/codex".to_string(),
                version: None,
                runnable: false,
                error: None,
                exited_with_error: true,
                source: "system".to_string(),
                is_path_default: true,
                real: std::path::PathBuf::from(
                    "/Users/me/.codex/packages/standalone/releases/0.157.0-aarch64-apple-darwin/bin/codex",
                ),
            };
            let cmd = installs_anchored_command("codex", &[broken]).unwrap();
            assert!(cmd.ends_with(CODEX_INSTALL_UNIX), "{cmd}");
            assert!(!cmd.contains("npm"), "{cmd}");
        }

        #[test]
        fn codex_broken_standalone_in_node_manager_dir_skips_npm_repair() {
            // When CODEX_INSTALL_DIR points at the bin directory of Homebrew or nvm, the entry path is
            // classified as a homebrew / nvm source. If the npm self-heal gate looked only at the source of
            // the entry, it would return the npm reinstall first and replace the standalone install with the
            // npm version. The real file is still in the standalone release package, so this must be handed
            // back to the installer.
            for bin in [
                "/opt/homebrew/bin/codex",
                "/Users/me/.nvm/versions/node/v22.19.0/bin/codex",
            ] {
                let broken = ToolInstallation {
                    path: bin.to_string(),
                    version: None,
                    runnable: false,
                    error: None,
                    exited_with_error: true,
                    source: infer_install_source(Path::new(bin)).to_string(),
                    is_path_default: true,
                    real: std::path::PathBuf::from(
                        "/Users/me/.codex/packages/standalone/releases/0.157.0-aarch64-apple-darwin/bin/codex",
                    ),
                };
                let cmd = installs_anchored_command("codex", &[broken]).unwrap();
                assert!(cmd.ends_with(CODEX_INSTALL_UNIX), "{bin}: {cmd}");
                assert!(!cmd.contains("npm"), "{bin}: {cmd}");
            }
        }

        #[test]
        fn claude_homebrew_cask_uses_brew_not_self_update_or_npm() {
            // A cask is managed by brew: as with a formula, `claude update` is not run first, and no npm
            // fallback is attached.
            let cmd = anchored_command_from_paths(
                "claude",
                "/opt/homebrew/bin/claude",
                "/opt/homebrew/Caskroom/claude-code/2.1.274/claude",
            )
            .unwrap();
            assert_eq!(cmd, "/opt/homebrew/bin/brew upgrade --cask claude-code");
            assert!(!cmd.contains("claude update"));
            assert!(!cmd.contains("npm"));
        }

        #[test]
        fn merge_path_segments_dedupes_preserving_login_order() {
            // The segments of the login shell all come first and keep their order; new segments from the
            // inherited PATH are appended after them.
            assert_eq!(
                merge_path_segments(
                    "/Users/me/.nvm/versions/node/v22/bin:/usr/bin:/bin",
                    "/usr/bin:/bin:/usr/sbin"
                ),
                "/Users/me/.nvm/versions/node/v22/bin:/usr/bin:/bin:/usr/sbin"
            );
            // An empty segment (`a::b` means the current directory in POSIX) should not be injected.
            assert_eq!(merge_path_segments("/usr/bin::/bin", ""), "/usr/bin:/bin");
        }

        #[test]
        fn is_conflicting_thresholds() {
            let make = |version: Option<&str>, runnable: bool| ToolInstallation {
                path: "/x".to_string(),
                version: version.map(str::to_string),
                runnable,
                error: None,
                exited_with_error: false,
                source: "nvm".to_string(),
                is_path_default: false,
                real: std::path::PathBuf::from("/x"),
            };
            // A single install: no conflict.
            assert!(!is_conflicting(&[make(Some("1.0.0"), true)]));
            // Two installs of the same version, both runnable: no conflict (the user is not bothered about
            // the same version installed twice).
            assert!(!is_conflicting(&[
                make(Some("1.0.0"), true),
                make(Some("1.0.0"), true)
            ]));
            // Versions differ: conflict.
            assert!(is_conflicting(&[
                make(Some("1.0.0"), true),
                make(Some("2.0.0"), true)
            ]));
            // Same version but mixed run states (one runs, one does not): conflict.
            assert!(is_conflicting(&[
                make(Some("1.0.0"), true),
                make(Some("1.0.0"), false)
            ]));
        }
    }

    /// The short-circuit chain on the install side, "upstream recommendation || npm fallback". These tests
    /// pin the upstream fact of which official install method each tool has as regression assertions. Any
    /// change of approach that breaks the structure of the chain or a URL is caught by these cases.
    #[cfg(not(target_os = "windows"))]
    mod install_strategy {
        use super::super::*;

        #[test]
        fn claude_install_prefers_native_with_npm_fallback() {
            // Anthropic now puts the native installer first (claude.ai/install.sh), and when the network
            // cannot reach it the chain short-circuits to npm and still installs. Both parts must be there,
            // in the right order.
            let cmd = install_command_for("claude");
            assert!(
                cmd.contains("https://claude.ai/install.sh"),
                "should include official installer URL: {cmd}"
            );
            assert!(
                cmd.contains("@anthropic-ai/claude-code@latest"),
                "should keep npm package as fallback: {cmd}"
            );
            let parts: Vec<&str> = cmd.split("||").collect();
            assert_eq!(parts.len(), 2, "should be a two-step short-circuit chain");
            assert!(parts[0].contains("install.sh"), "native first: {cmd}");
            assert!(
                !parts[0].contains('|'),
                "native installer should avoid pipe: {cmd}"
            );
            assert!(parts[1].contains("npm i -g"), "npm second: {cmd}");
        }

        #[test]
        fn codex_install_prefers_the_official_installer_with_npm_fallback() {
            let cmd = install_command_for("codex");
            let parts: Vec<&str> = cmd.split("||").collect();
            assert_eq!(parts.len(), 2, "a two-step short-circuit chain: {cmd}");
            assert!(
                parts[0].contains("https://chatgpt.com/codex/install.sh"),
                "official installer first: {cmd}"
            );
            assert!(
                parts[0].starts_with("CODEX_NON_INTERACTIVE=1 "),
                "no prompts without a terminal: {cmd}"
            );
            assert!(
                parts[1].contains("npm i -g @openai/codex@latest"),
                "npm second: {cmd}"
            );
        }

        #[test]
        fn opencode_install_prefers_native_with_npm_fallback() {
            // SST's own install.sh has the same shape as the one for claude: a bash script, downloaded over
            // the network, that installs to ~/.opencode/bin.
            let cmd = install_command_for("opencode");
            assert!(
                cmd.contains("https://opencode.ai/install"),
                "should include official installer URL: {cmd}"
            );
            assert!(
                cmd.contains("opencode-ai@latest"),
                "should keep npm package as fallback: {cmd}"
            );
            assert!(cmd.contains("||"), "should chain fallback: {cmd}");
            assert!(
                !cmd.split("||").next().unwrap_or_default().contains('|'),
                "native installer should avoid pipe: {cmd}"
            );
        }

        #[test]
        fn gemini_install_keeps_static_npm() {
            // Google's docs support both brew and npm, but this table keeps npm, the same as the update
            // fallback. If the user already has the brew gemini-cli, anchoring on the update path recognizes
            // the formula and uses brew upgrade, so the install side does not force the "brew or npm"
            // decision on the user.
            let cmd = install_command_for("gemini");
            assert_eq!(cmd, "npm i -g @google/gemini-cli@latest");
        }

        #[test]
        fn grok_install_prefers_native_with_npm_fallback() {
            let cmd = install_command_for("grok");
            assert!(
                cmd.contains("https://x.ai/cli/install.sh"),
                "should include official installer URL: {cmd}"
            );
            assert!(
                cmd.contains("@xai-official/grok@latest"),
                "should keep npm package as fallback: {cmd}"
            );
            let parts: Vec<&str> = cmd.split("||").collect();
            assert_eq!(parts.len(), 2, "should be a two-step short-circuit chain");
            assert!(parts[0].contains("install.sh"), "native first: {cmd}");
            assert!(
                !parts[0].contains('|'),
                "native installer should avoid pipe: {cmd}"
            );
            // When npm 12 blocks postinstall, the upgrade exits 0 but stays on the old version (#8863).
            assert_eq!(
                parts[1].trim(),
                npm_install_command_for("grok").unwrap(),
                "npm second: {cmd}"
            );
        }

        #[test]
        fn mcode_install_prefers_official_installer_with_npm_fallback() {
            let cmd = install_command_for("mcode");
            let (installer, fallback) = cmd
                .split_once(" || ")
                .expect("install should chain an npm fallback");
            assert!(
                installer.contains("https://filecdn.minimax.chat/public/install.sh"),
                "official installer first: {cmd}"
            );
            assert!(
                !installer.contains('|'),
                "native installer should avoid pipe: {cmd}"
            );
            assert_eq!(Some(fallback), npm_install_command_for("mcode"));
        }

        #[test]
        fn openclaw_install_keeps_static_npm() {
            let cmd = install_command_for("openclaw");
            assert_eq!(cmd, "npm i -g openclaw@latest");
        }

        #[test]
        fn pi_install_uses_the_verified_pinned_package() {
            let cmd = install_command_for("pi");
            assert_eq!(cmd, "npm i -g @earendil-works/pi-coding-agent@latest");
            assert!(!cmd.contains("||"));
        }

        #[test]
        fn update_fallbacks_use_official_cli_only_when_supported() {
            assert_eq!(
                static_fallback_command("claude"),
                "claude update || npm i -g @anthropic-ai/claude-code@latest --ignore-scripts=false --include=optional --allow-scripts=@anthropic-ai/claude-code"
            );
            assert_eq!(
                static_fallback_command("codex"),
                "npm i -g @openai/codex@latest"
            );
            assert!(!static_fallback_command("codex").contains("codex update"));
            assert_eq!(
                static_fallback_command("gemini"),
                "npm i -g @google/gemini-cli@latest"
            );
            assert!(!static_fallback_command("gemini").contains("gemini update"));
            assert_eq!(
                static_fallback_command("grok"),
                "npm i -g @xai-official/grok@latest --ignore-scripts=false --include=optional --allow-scripts=@xai-official/grok"
            );
            assert!(!static_fallback_command("grok").contains("grok update"));
            assert_eq!(
                static_fallback_command("opencode"),
                "opencode upgrade || npm i -g opencode-ai@latest --ignore-scripts=false --include=optional --allow-scripts=opencode-ai"
            );
            assert_eq!(
                static_fallback_command("openclaw"),
                "openclaw update --yes || npm i -g openclaw@latest"
            );
            assert_eq!(
                static_fallback_command("pi"),
                "npm i -g @earendil-works/pi-coding-agent@latest"
            );
            assert!(!static_fallback_command("pi").contains("pi update"));
            assert_eq!(
                Some(static_fallback_command("mcode").as_str()),
                npm_install_command_for("mcode")
            );
            assert!(!static_fallback_command("mcode").contains("mcode update"));
        }

        #[test]
        fn hermes_install_uses_official_installer() {
            // The official Hermes installer takes care of runtimes such as Python 3.11+ and uv; do not go
            // through the `python3 || python` pip chain from Shoal Workbench any more.
            let cmd = install_command_for("hermes");
            assert!(
                cmd.starts_with("bash -c 'tmp=$(mktemp) && curl -fsSL ")
                    && cmd.contains("install.sh -o $tmp && bash $tmp"),
                "should use official installer: {cmd}"
            );
            assert!(
                !cmd.contains('|') && !cmd.contains("python") && !cmd.contains("pip"),
                "should not depend on pipefail or system Python/pip: {cmd}"
            );
        }

        #[test]
        fn agy_installs_with_official_script_and_updates_without_reinstalling() {
            let cmd = install_command_for("agy");
            assert!(
                cmd.contains("curl -fsSL https://antigravity.google/cli/install.sh -o $tmp")
                    && !cmd.contains('|')
                    && !cmd.contains("npm"),
                "should use only the official installer: {cmd}"
            );
            // The installer exits 0 when agy already exists, so it must not back up `agy update`.
            assert_eq!(static_fallback_command("agy"), "agy update");
        }

        #[test]
        fn hermes_update_fallback_uses_cli_update_then_installer() {
            // Even when anchoring fails, there is no fallback to pip: first the hermes on PATH updates
            // itself, and when it is missing or fails, the official installer runs. This keeps the `python`
            // shim of pyenv out of the error path.
            let cmd = static_fallback_command("hermes");
            assert!(
                cmd.starts_with("hermes update || bash -c 'tmp=$(mktemp) && curl -fsSL "),
                "should try CLI update before official installer: {cmd}"
            );
            let fallback = cmd
                .split_once("||")
                .map(|(_, fallback)| fallback)
                .expect("update should include installer fallback");
            assert!(
                !fallback.contains('|') && !cmd.contains("python") && !cmd.contains("pip"),
                "should not depend on pipefail or system Python/pip: {cmd}"
            );
        }
    }

    #[cfg(target_os = "windows")]
    mod wsl_helpers {
        use super::super::*;

        #[test]
        fn test_is_valid_shell_flag() {
            assert!(is_valid_shell_flag("-c"));
            assert!(is_valid_shell_flag("-lc"));
            assert!(is_valid_shell_flag("-lic"));
            assert!(!is_valid_shell_flag("-x"));
            assert!(!is_valid_shell_flag(""));
            assert!(!is_valid_shell_flag("--login"));
        }

        #[test]
        fn test_is_valid_wsl_distro_name() {
            assert!(is_valid_wsl_distro_name("Ubuntu"));
            assert!(is_valid_wsl_distro_name("Ubuntu-22.04"));
            assert!(is_valid_wsl_distro_name("my_distro"));
            assert!(!is_valid_wsl_distro_name(""));
            assert!(!is_valid_wsl_distro_name("distro with spaces"));
            assert!(!is_valid_wsl_distro_name(&"a".repeat(65)));
        }
    }

    #[test]
    fn unique_search_paths_preserve_order_and_skip_empty_entries() {
        let first = PathBuf::from("first/bin");
        let second = PathBuf::from("second/bin");
        let third = PathBuf::from("third/bin");
        let mut paths = IndexSet::new();

        for path in [
            PathBuf::new(),
            first.clone(),
            second.clone(),
            first.clone(),
            PathBuf::new(),
            third.clone(),
            second.clone(),
        ] {
            push_unique_path(&mut paths, path);
        }

        assert_eq!(
            paths.into_iter().collect::<Vec<_>>(),
            vec![first, second, third]
        );
    }

    #[test]
    fn unique_search_paths_keep_path_equality_and_first_spelling() {
        let first = PathBuf::from("node//bin");
        let equivalent = PathBuf::from("node/./bin");
        let parent = PathBuf::from("node/../node/bin");
        let different_case = PathBuf::from("Node/bin");
        assert_eq!(first, equivalent);
        let mut paths = IndexSet::new();

        for path in [
            first.clone(),
            equivalent,
            parent.clone(),
            different_case.clone(),
        ] {
            push_unique_path(&mut paths, path);
        }

        assert_eq!(paths[0].as_os_str(), first.as_os_str());
        assert_eq!(
            paths.into_iter().collect::<Vec<_>>(),
            vec![first, parent, different_case]
        );
    }

    #[test]
    fn unique_search_paths_handle_many_multishell_paths_and_late_duplicates() {
        let expected: Vec<_> = (0..4096)
            .map(|i| PathBuf::from(format!("fnm_multishells/{i}/bin")))
            .collect();
        let mut paths = IndexSet::new();

        for path in expected.iter().chain(expected.iter().rev()) {
            push_unique_path(&mut paths, path.clone());
        }

        assert_eq!(paths.into_iter().collect::<Vec<_>>(), expected);
    }

    #[cfg(unix)]
    #[test]
    fn unique_search_paths_preserve_non_utf8_paths() {
        use std::os::unix::ffi::OsStringExt;

        let first = PathBuf::from(std::ffi::OsString::from_vec(b"node-\xff/bin".to_vec()));
        let second = PathBuf::from(std::ffi::OsString::from_vec(b"node-\xfe/bin".to_vec()));
        let mut paths = IndexSet::new();
        for path in [first.clone(), second.clone(), first.clone()] {
            push_unique_path(&mut paths, path);
        }

        assert_eq!(paths.into_iter().collect::<Vec<_>>(), vec![first, second]);
    }

    #[test]
    fn child_search_paths_include_existing_children_with_suffix() {
        let temp = tempfile::tempdir().expect("temp dir should be created");
        let base = temp.path().join("node");
        let bin = base.join("25.8.0").join("bin");
        std::fs::create_dir_all(&bin).expect("version bin should be created");

        let mut paths = IndexSet::new();
        extend_existing_child_search_paths(&mut paths, &base, Some("bin"));

        assert!(paths.contains(&bin));
    }

    #[cfg(unix)]
    #[test]
    fn prepend_search_dir_to_path_preserves_non_utf8_bytes() {
        use std::os::unix::ffi::{OsStrExt, OsStringExt};

        let current = std::ffi::OsString::from_vec(b"/usr/bin:/tmp/\xff/bin".to_vec());
        let combined = prepend_search_dir_to_path(Path::new("/candidate/bin"), &current);

        assert_eq!(
            combined.as_os_str().as_bytes(),
            b"/candidate/bin:/usr/bin:/tmp/\xff/bin"
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn effective_path_keeps_process_entries_with_non_unicode_path() {
        use std::os::windows::ffi::OsStringExt;

        const CHILD: &str = "SHOAL_WORKBENCH_TEST_NON_UNICODE_PATH";
        if std::env::var_os(CHILD).is_some() {
            assert!(std::env::var("PATH").is_err());
            let effective = effective_path_string();
            assert!(effective.starts_with(r"C:\shoal-workbench-path-test;"));
            assert!(effective.contains(r";D:\shoal-workbench-path-test"));
            return;
        }
        // Use a subprocess so other tests never observe a modified process PATH.
        let mut path: Vec<u16> = r"C:\shoal-workbench-path-test;C:\".encode_utf16().collect();
        path.push(0xD800); // Unpaired UTF-16 surrogate.
        path.extend(r";D:\shoal-workbench-path-test".encode_utf16());
        // this test again, by the name the test binary knows it by (its module's path without the crate's name)
        let name = format!(
            "{}::effective_path_keeps_process_entries_with_non_unicode_path",
            module_path!().split_once("::").unwrap().1
        );
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", &name, "--nocapture"])
            .env(CHILD, "1")
            .env("PATH", std::ffi::OsString::from_wide(&path))
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
        assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
    }

    #[test]
    fn omp_search_paths_include_the_bun_global_bin() {
        // A GUI process does not inherit `~/.bun/bin`: without it a Bun global
        // omp is reported as not installed and updates lose their anchor.
        // The search lists folders under home, so it gets an empty home of its own (`dirs` reads `HOME` on Unix).
        let temp_home = tempfile::tempdir().expect("temp home should be created");
        let real_home = std::env::var_os("HOME");
        std::env::set_var("HOME", temp_home.path());
        let home = dirs::home_dir().expect("home should resolve");
        let (omp, gemini) = (
            build_tool_search_paths("omp"),
            build_tool_search_paths("gemini"),
        );
        match real_home {
            Some(real) => std::env::set_var("HOME", real),
            None => std::env::remove_var("HOME"),
        }
        let bun_bin = home.join(".bun").join("bin");
        assert!(omp.contains(&bun_bin));
        // Other Bun-installable tools keep their previous search set.
        assert!(!gemini.contains(&bun_bin));
    }

    /// A file that exists but gives no version (it does not start, or prints nothing) counts as "installed
    /// but not runnable", not as not installed. The list of install locations lists such a file all the same,
    /// and reporting it as not installed would put the same row of the Apps page in the "Installed" group and
    /// show an install button on it too.
    #[cfg(not(target_os = "windows"))]
    #[test]
    fn scan_cli_version_reports_present_but_silent_executable_as_broken() {
        use std::os::unix::fs::PermissionsExt;

        let root = tempfile::tempdir().expect("temp dir should be created");
        let make_dir = |name: &str, script: Option<&str>| {
            let dir = root.path().join(name);
            std::fs::create_dir_all(&dir).expect("dir should be created");
            let tool = dir.join("kimi");
            match script {
                Some(body) => {
                    std::fs::write(&tool, format!("#!/bin/sh\n{body}\n"))
                        .expect("script should be written");
                    std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755))
                        .expect("script should be executable");
                }
                // A file that is not executable: it fails to launch.
                None => std::fs::write(&tool, "").expect("file should be written"),
            }
            dir
        };
        let silent = make_dir("silent", Some("exit 0"));
        let silent_failure = make_dir("silent-failure", Some("exit 3"));
        let not_executable = make_dir("not-executable", None);
        let loud_failure = make_dir("loud-failure", Some("echo boom >&2\nexit 1"));
        let working = make_dir("working", Some("echo 'kimi 1.2.3'"));
        let empty = root.path().join("empty");
        std::fs::create_dir_all(&empty).expect("dir should be created");
        // A directory with the same name as the tool is not an install.
        let same_name_dir = root.path().join("same-name-dir");
        std::fs::create_dir_all(same_name_dir.join("kimi")).expect("dir should be created");

        let broken_detail = |paths: &[PathBuf]| match scan_cli_version_in("kimi", paths) {
            ShellProbe::FoundButFailed(detail) => detail,
            ShellProbe::Found(v) => panic!("expected broken, got version {v}"),
            ShellProbe::NotFound(e) => panic!("expected broken, got not found: {e}"),
        };

        assert!(broken_detail(std::slice::from_ref(&silent)).contains("printed nothing"));
        assert!(broken_detail(std::slice::from_ref(&silent_failure))
            .contains("exited with code 3 and printed nothing"));
        assert!(
            broken_detail(std::slice::from_ref(&not_executable)).starts_with("failed to launch")
        );
        // A specific error takes priority over a generic diagnosis.
        assert_eq!(broken_detail(&[silent.clone(), loud_failure]), "boom");
        // A runnable install elsewhere still decides the result.
        assert!(matches!(
            scan_cli_version_in("kimi", &[silent, working]),
            ShellProbe::Found(v) if v == "1.2.3"
        ));
        assert!(matches!(
            scan_cli_version_in("kimi", &[empty, same_name_dir]),
            ShellProbe::NotFound(_)
        ));
    }

    /// Stand-ins in a folder of their own: nothing on this computer is run.
    #[cfg(not(target_os = "windows"))]
    #[test]
    fn the_new_clients_are_found_by_their_programs_and_read_like_the_rest() {
        use std::os::unix::fs::PermissionsExt;

        let root = tempfile::tempdir().expect("temp dir should be created");
        for (tool, says, version) in [
            ("copilot", "GitHub Copilot CLI 1.0.117", "1.0.117"),
            ("qwen", "0.29.0", "0.29.0"),
            ("cursor-agent", "2026.11.22-e9042b2", "2026.11.22-e9042b2"),
        ] {
            assert!(VALID_TOOLS.contains(&tool), "{tool}");
            let dir = root.path().join(tool);
            std::fs::create_dir_all(&dir).expect("dir should be created");
            assert!(
                matches!(
                    scan_cli_version_in(tool, std::slice::from_ref(&dir)),
                    ShellProbe::NotFound(_)
                ),
                "{tool}"
            );
            let program = dir.join(tool);
            std::fs::write(&program, format!("#!/bin/sh\necho '{says}'\n"))
                .expect("script should be written");
            std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755))
                .expect("script should be executable");
            assert!(
                matches!(scan_cli_version_in(tool, &[dir]), ShellProbe::Found(v) if v == version),
                "{tool}"
            );
        }

        // Each is installed with the command its vendor documents
        assert_eq!(
            install_command_for("copilot"),
            "npm i -g @github/copilot@latest"
        );
        assert_eq!(
            install_command_for("qwen"),
            "npm i -g @qwen-code/qwen-code@latest"
        );
        assert_eq!(install_command_for("cursor-agent"), CURSOR_INSTALL_UNIX);
        assert!(CURSOR_INSTALL_UNIX.contains("https://cursor.com/install "));

        // and upgraded where it is: by the package manager that owns it, or by Cursor's installer again
        assert_eq!(
            anchored_command_from_paths(
                "copilot",
                "/opt/homebrew/bin/copilot",
                "/opt/homebrew/Caskroom/copilot-cli/1.0.117/copilot"
            )
            .as_deref(),
            Some("/opt/homebrew/bin/brew upgrade --cask copilot-cli")
        );
        assert_eq!(
            anchored_command_from_paths(
                "qwen",
                "/opt/homebrew/bin/qwen",
                "/opt/homebrew/Cellar/qwen-code/0.29.0/bin/qwen"
            )
            .as_deref(),
            Some("/opt/homebrew/bin/brew upgrade qwen-code")
        );
        let npm = anchored_command_from_paths(
            "qwen",
            "/Users/me/.nvm/versions/node/v22.1.0/bin/qwen",
            "/Users/me/.nvm/versions/node/v22.1.0/lib/node_modules/@qwen-code/qwen-code/cli-entry.js",
        )
        .expect("an nvm install is upgraded by its own npm");
        assert!(
            npm.contains("/Users/me/.nvm/versions/node/v22.1.0/bin/npm")
                && npm.ends_with("i -g @qwen-code/qwen-code@latest"),
            "{npm}"
        );
        assert_eq!(
            anchored_command_from_paths(
                "cursor-agent",
                "/Users/me/.local/bin/cursor-agent",
                "/Users/me/.local/share/cursor-agent/versions/2026.11.22-e9042b2/cursor-agent"
            )
            .as_deref(),
            Some(CURSOR_INSTALL_UNIX)
        );
        // a copy that neither a package manager nor the installer put there has no command of its own
        assert_eq!(
            anchored_command_from_paths(
                "cursor-agent",
                "/usr/local/bin/cursor-agent",
                "/usr/local/bin/cursor-agent"
            ),
            None
        );
        assert_eq!(
            anchored_command_from_paths(
                "copilot",
                "/Users/me/.local/bin/copilot",
                "/Users/me/.local/bin/copilot"
            ),
            None
        );
    }

    #[test]
    fn pathext_order_decides_whether_cmd_beats_exe() {
        assert!(!pathext_prefers_cmd_over_exe(None));
        assert!(!pathext_prefers_cmd_over_exe(Some(
            ".COM;.EXE;.BAT;.CMD;.VBS;.JS"
        )));
        assert!(pathext_prefers_cmd_over_exe(Some(".com;.cmd;.exe")));
        assert!(pathext_prefers_cmd_over_exe(Some(".COM;.CMD")));
        assert!(!pathext_prefers_cmd_over_exe(Some(".COM;.BAT")));
    }

    #[test]
    fn same_dir_cmd_is_shadowed_by_exe_sibling_issue_8839() {
        let dir = tempfile::tempdir().expect("temp dir should be created");
        let cmd = dir.path().join("hermes.cmd");
        let exe = dir.path().join("hermes.exe");
        std::fs::write(&cmd, "").expect("cmd launcher should be created");

        let default_pathext = Some(".COM;.EXE;.BAT;.CMD");
        // A lone launcher is the install itself.
        assert!(!shadowed_by_pathext_sibling(&cmd, default_pathext));

        std::fs::write(&exe, "").expect("exe launcher should be created");
        assert!(shadowed_by_pathext_sibling(&cmd, default_pathext));
        assert!(!shadowed_by_pathext_sibling(&exe, default_pathext));

        // A PATHEXT that lists .CMD first makes the .cmd the one that runs.
        let cmd_first = Some(".COM;.CMD;.EXE");
        assert!(!shadowed_by_pathext_sibling(&cmd, cmd_first));
        assert!(shadowed_by_pathext_sibling(&exe, cmd_first));

        // A different tool's launcher in the same directory never shadows.
        let other = dir.path().join("codex.cmd");
        std::fs::write(&other, "").expect("other launcher should be created");
        assert!(!shadowed_by_pathext_sibling(&other, default_pathext));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_tool_capture_accepts_canonicalized_batch_paths() {
        let root = tempfile::tempdir().unwrap();
        let bin = root.path().join("模型 tools & helpers");
        std::fs::create_dir(&bin).unwrap();
        std::fs::write(
            bin.join("shoal_workbench_capture_helper.cmd"),
            "@echo helper-found\r\n@exit /b 23\r\n",
        )
        .unwrap();
        let path = format!("{};{}", bin.display(), effective_path_string());
        for extension in ["cmd", "bat"] {
            let entry = bin.join(format!("opencode.{extension}"));
            std::fs::write(
                &entry,
                "@echo off\r\necho arg=%~1\r\necho env=%SHOAL_WORKBENCH_CAPTURE_TEST%\r\necho captured-stderr 1>&2\r\ncmd /D /C shoal_workbench_capture_helper.cmd\r\nexit /b %errorlevel%\r\n",
            )
            .unwrap();
            let canonical = std::fs::canonicalize(entry).unwrap();
            assert!(canonical.to_string_lossy().starts_with(r"\\?\"));
            let output = run_windows_tool_command_capture(
                &canonical,
                &["models"],
                &path,
                // a guard against a hang only: two cmd.exe that Defender looks at first take seconds on a busy machine
                CommandDeadline::from_timeout(Some(std::time::Duration::from_secs(60))),
                &[("SHOAL_WORKBENCH_CAPTURE_TEST", "preserved".into())],
                root.path(),
            )
            .unwrap();
            let stdout = decode_command_output(&output.stdout);
            assert_eq!(output.status.code(), Some(23), "{output:?}");
            assert!(stdout.contains("arg=models"), "{stdout}");
            assert!(stdout.contains("env=preserved"), "{stdout}");
            assert!(stdout.contains("helper-found"), "{stdout}");
            assert!(decode_command_output(&output.stderr).contains("captured-stderr"));
        }
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_shell_compatible_path_strips_verbatim_prefixes() {
        assert_eq!(
            windows_shell_compatible_path(Path::new(r"\\?\C:\tools\codex.cmd")),
            PathBuf::from(r"C:\tools\codex.cmd")
        );
        assert_eq!(
            windows_shell_compatible_path(Path::new(r"\\?\UNC\server\share\tools\codex.cmd")),
            PathBuf::from(r"\\server\share\tools\codex.cmd")
        );
        assert_eq!(
            windows_shell_compatible_path(Path::new(r"C:\tools\codex.cmd")),
            PathBuf::from(r"C:\tools\codex.cmd")
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn run_windows_tool_version_command_accepts_canonicalized_cmd_path() {
        let dir = tempfile::tempdir().expect("temp dir should be created");
        let cmd = dir.path().join("codex.cmd");
        std::fs::write(&cmd, "@echo off\r\necho codex-cli 0.144.3\r\n")
            .expect("cmd shim should be created");
        let canonical = std::fs::canonicalize(&cmd).expect("cmd shim should canonicalize");
        assert!(
            canonical.to_string_lossy().starts_with(r"\\?\"),
            "Windows canonical paths should use the verbatim prefix: {}",
            canonical.display()
        );

        let current_path = std::env::var("PATH").unwrap_or_default();
        let output = run_windows_tool_version_command(&canonical, &current_path)
            .expect("canonicalized cmd shim should execute");
        let stderr = decode_command_output(&output.stderr);

        assert!(output.status.success(), "cmd shim failed: {stderr}");
        assert_eq!(
            decode_command_output(&output.stdout).trim(),
            "codex-cli 0.144.3"
        );
    }
}
