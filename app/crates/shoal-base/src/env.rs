//! The environment a client is started from, and where its program is.
//!
//! An app opened from the Dock has only launchd's environment, so a launch starts from the login shell's: what a
//! terminal the person opened would give the client. The tool checks find a client's program the same way.

use indexmap::IndexSet;
use std::path::{Path, PathBuf};

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[derive(Clone, Copy)]
pub struct CommandDeadline {
    expires_at: std::time::Instant,
    limit: std::time::Duration,
}

impl CommandDeadline {
    pub fn from_timeout(timeout: Option<std::time::Duration>) -> Option<Self> {
        timeout.map(|limit| Self {
            expires_at: std::time::Instant::now() + limit,
            limit,
        })
    }

    pub fn remaining(self) -> Result<std::time::Duration, String> {
        self.expires_at
            .checked_duration_since(std::time::Instant::now())
            .filter(|remaining| !remaining.is_zero())
            .ok_or_else(|| self.timeout_error())
    }

    pub fn timeout_error(self) -> String {
        format!("Command timed out after {}s", self.limit.as_secs())
    }
}

#[cfg(target_os = "windows")]
pub fn terminate_child_tree(child: &mut std::process::Child) -> bool {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};

    let status = Command::new("taskkill")
        .args(["/PID", &child.id().to_string(), "/T", "/F"])
        .creation_flags(CREATE_NO_WINDOW)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    matches!(status, Ok(status) if status.success()) || child.kill().is_ok()
}

#[cfg(not(target_os = "windows"))]
pub fn terminate_child_tree(child: &mut std::process::Child) -> bool {
    let process_group = -(child.id() as libc::pid_t);
    // SAFETY: runtime commands are placed in a dedicated process group before spawn.
    (unsafe { libc::kill(process_group, libc::SIGKILL) == 0 }) || child.kill().is_ok()
}

#[cfg(not(target_os = "windows"))]
pub fn isolate_child_process_group(cmd: &mut std::process::Command) {
    use std::os::unix::process::CommandExt;

    // setsid instead of process_group(0): a new session comes with a new process group (the child is its
    // own leader, so the whole-group kill by kill(-pid) in terminate_child_tree works as before) and also
    // detaches from the controlling terminal. With only the process group isolated, an interactive probe
    // shell (zsh -lic) that still holds the controlling terminal (dev mode started from a terminal, for
    // example) has its job control stopped by SIGTTIN/SIGTTOU for being in a background process group,
    // and `wait()` never sees it exit. Once detached, the shell cannot get /dev/tty and job control
    // turns itself off.
    // SAFETY: setsid is async-signal-safe; the forked child inherits the parent's process group and is
    // never a group leader, so the call cannot fail with EPERM.
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
}

pub fn wait_child_output(
    mut child: std::process::Child,
    deadline: Option<CommandDeadline>,
) -> Result<std::process::Output, String> {
    use std::io::Read;

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let stdout_handle = stdout_pipe.map(|mut pipe| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = pipe.read_to_end(&mut buf);
            buf
        })
    });
    let stderr_handle = stderr_pipe.map(|mut pipe| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = pipe.read_to_end(&mut buf);
            buf
        })
    });

    let status = match deadline {
        None => child
            .wait()
            .map_err(|e| format!("Failed to wait for command: {e}"))?,
        Some(deadline) => {
            loop {
                match child.try_wait() {
                    Ok(Some(status)) => break status,
                    Ok(None) => {
                        let remaining = match deadline.remaining() {
                            Ok(remaining) => remaining,
                            Err(error) => {
                                if terminate_child_tree(&mut child) {
                                    let _ = child.wait();
                                }
                                // Do not join pipe readers on timeout. If tree termination fails,
                                // a descendant may still own the write handle and never produce EOF.
                                drop(stdout_handle);
                                drop(stderr_handle);
                                return Err(error);
                            }
                        };
                        std::thread::sleep(std::cmp::min(
                            std::time::Duration::from_millis(50),
                            remaining,
                        ));
                    }
                    Err(e) => {
                        if terminate_child_tree(&mut child) {
                            let _ = child.wait();
                        }
                        return Err(format!("Failed to wait for command: {e}"));
                    }
                }
            }
        }
    };

    if let Some(deadline) = deadline {
        while stdout_handle
            .as_ref()
            .is_some_and(|handle| !handle.is_finished())
            || stderr_handle
                .as_ref()
                .is_some_and(|handle| !handle.is_finished())
        {
            let remaining = match deadline.remaining() {
                Ok(remaining) => remaining,
                Err(error) => {
                    let _ = terminate_child_tree(&mut child);
                    drop(stdout_handle);
                    drop(stderr_handle);
                    return Err(error);
                }
            };
            std::thread::sleep(std::cmp::min(
                std::time::Duration::from_millis(50),
                remaining,
            ));
        }
    }

    let stdout = stdout_handle
        .map(|handle| handle.join().unwrap_or_default())
        .unwrap_or_default();
    let stderr = stderr_handle
        .map(|handle| handle.join().unwrap_or_default())
        .unwrap_or_default();

    Ok(std::process::Output {
        status,
        stdout,
        stderr,
    })
}

pub fn decode_command_output(bytes: &[u8]) -> String {
    #[cfg(target_os = "windows")]
    {
        decode_windows_command_output(bytes)
    }

    #[cfg(not(target_os = "windows"))]
    {
        String::from_utf8_lossy(bytes).into_owned()
    }
}

#[cfg(target_os = "windows")]
pub fn decode_windows_command_output(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }

    if let Ok(text) = std::str::from_utf8(bytes) {
        return text.to_string();
    }

    use windows_sys::Win32::Globalization::{GetACP, GetOEMCP, MultiByteToWideChar};

    fn decode_codepage(bytes: &[u8], codepage: u32) -> Option<String> {
        if codepage == 0 {
            return None;
        }

        let input_len = i32::try_from(bytes.len()).ok()?;
        unsafe {
            let wide_len = MultiByteToWideChar(
                codepage,
                0,
                bytes.as_ptr(),
                input_len,
                std::ptr::null_mut(),
                0,
            );
            if wide_len <= 0 {
                return None;
            }

            let mut wide = vec![0u16; wide_len as usize];
            let written = MultiByteToWideChar(
                codepage,
                0,
                bytes.as_ptr(),
                input_len,
                wide.as_mut_ptr(),
                wide_len,
            );
            if written <= 0 {
                return None;
            }

            Some(String::from_utf16_lossy(&wide[..written as usize]))
        }
    }

    let oem_cp = unsafe { GetOEMCP() };
    if let Some(decoded) = decode_codepage(bytes, oem_cp) {
        return decoded;
    }

    let ansi_cp = unsafe { GetACP() };
    if ansi_cp != oem_cp {
        if let Some(decoded) = decode_codepage(bytes, ansi_cp) {
            return decoded;
        }
    }

    String::from_utf8_lossy(bytes).into_owned()
}

/// Validate that the given shell name is one of the allowed shells.
pub fn is_valid_shell(shell: &str) -> bool {
    matches!(
        shell.rsplit('/').next().unwrap_or(shell),
        "sh" | "bash" | "zsh" | "fish" | "dash"
    )
}

/// Return the default invocation flag for the given shell.
pub fn default_flag_for_shell(shell: &str) -> &'static str {
    match shell.rsplit('/').next().unwrap_or(shell) {
        "dash" | "sh" => "-c",
        "fish" => "-lc",
        _ => "-lic",
    }
}

/// Picks the first absolute-path line (starting with `/` after trim) from shell output, skipping noise
/// such as the greeting or prompt that .zshrc prints in an interactive login shell (`-lic`). The caller
/// canonicalizes, since that touches the filesystem.
#[cfg(not(target_os = "windows"))]
pub fn first_abs_path_line(raw: &str) -> Option<&str> {
    raw.lines().map(str::trim).find(|l| l.starts_with('/'))
}

/// Returns the value of the `PATH=` line in `env` output. The value must start with `/`: the first PATH
/// segment is always an absolute path, and this requirement also skips the pollution where some
/// multi-line environment variable happens to have a line starting with `PATH=`. It is the same
/// tolerance `first_abs_path_line` has for interactive shell noise.
#[cfg(not(target_os = "windows"))]
pub fn path_line_from_env_output(raw: &str) -> Option<&str> {
    raw.lines()
        .filter_map(|line| line.strip_prefix("PATH="))
        .find(|value| value.starts_with('/'))
}

/// Resolves the user's real PATH with the same login shell as `resolve_path_default`.
/// `run_tool_lifecycle_silently` injects it into install/upgrade scripts, and
/// `run_detected_tool_command_with_timeout` injects it into CLIs invoked at runtime.
///
/// The asymmetry this fixes: the probing stage (`try_get_version` / `resolve_path_default`) runs
/// `$SHELL -lic`, which reads `.zshrc`/`.zprofile` and sees nvm / homebrew / volta, while the execution
/// stage is a non-login `bash -c` that inherits the PATH launchd gives a GUI app, usually just
/// `/usr/bin:/bin:/usr/sbin:/sbin`. An anchored command calls its executable by absolute path, so in
/// principle it is unaffected, but two cases slip through:
/// 1. The executable spawns a third-party CLI internally: `grok update` uses `npm view` to look up the
///    latest version (see `grok_native_update_command`), and npm is itself a `#!/usr/bin/env node`
///    script. Any future self-update that calls node/git/python internally is the same.
/// 2. The install branch's `<official installer> || npm i -g <pkg>@latest`: the right side of `||` is a
///    bare command, which always exits 127 under the narrow PATH, so there is effectively no fallback.
///
/// Raising the execution-stage PATH to the level of the probing stage removes both cases at once.
///
/// Why `/usr/bin/env` and not `echo $PATH`: in fish `$PATH` is a list, and `"$PATH"` expands
/// space-separated instead of colon-separated, while `env` prints the child process's real environment
/// in the correct format under any shell. Writing the absolute path also sidesteps three sources of
/// uncertainty: aliases, functions and PATH (an interactive shell loads the user's aliases).
///
/// Returns `None` when the PATH cannot be resolved (including when `deadline` is exceeded); the caller
/// then keeps its previous behavior (no injection), so no new failure mode is introduced.
#[cfg(not(target_os = "windows"))]
pub fn login_shell_path(deadline: Option<CommandDeadline>) -> Option<String> {
    use std::process::{Command, Stdio};
    let shell = std::env::var("SHELL")
        .ok()
        .filter(|s| is_valid_shell(s))
        .unwrap_or_else(|| "sh".to_string());
    let flag = default_flag_for_shell(&shell);
    let mut cmd = Command::new(shell);
    cmd.arg(flag)
        .arg("/usr/bin/env")
        // Same as `resolve_path_default`: the interactive rc file must not read from inherited stdin,
        // and must not be stopped by job control for holding the controlling terminal.
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    isolate_child_process_group(&mut cmd);
    let child = cmd.spawn().ok()?;
    let out = wait_child_output(child, deadline).ok()?;
    if !out.status.success() {
        return None;
    }
    let raw = decode_command_output(&out.stdout);
    Some(path_line_from_env_output(&raw)?.to_string())
}

/// The whole environment of the person's login shell, read as `login_shell_path` reads PATH but with `env -0`:
/// what a terminal they opened would give a client (PATH, proxies, locale from their rc). `None` when it cannot be
/// read in `timeout` or has no PATH.
#[cfg(not(target_os = "windows"))]
pub fn login_shell_env(timeout: std::time::Duration) -> Option<Vec<(String, String)>> {
    use std::process::{Command, Stdio};
    let shell = std::env::var("SHELL")
        .ok()
        .filter(|s| is_valid_shell(s))
        .unwrap_or_else(|| "sh".to_string());
    let flag = default_flag_for_shell(&shell);
    let mut cmd = Command::new(shell);
    cmd.arg(flag)
        .arg("/usr/bin/env -0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    isolate_child_process_group(&mut cmd);
    let child = cmd.spawn().ok()?;
    let out = wait_child_output(child, CommandDeadline::from_timeout(Some(timeout))).ok()?;
    if !out.status.success() {
        return None;
    }
    let vars = parse_env_nul(&out.stdout);
    vars.iter().any(|(k, _)| k == "PATH").then_some(vars)
}

/// `env -0`'s records. What an interactive rc printed before `env` ran sits in front of the first variable: the
/// first record starts at its last line that begins with a variable's name.
pub fn parse_env_nul(raw: &[u8]) -> Vec<(String, String)> {
    fn named(text: &str) -> Option<(String, String)> {
        let (name, value) = text.split_once('=')?;
        let mut chars = name.chars();
        let first = chars.next()?;
        ((first.is_ascii_alphabetic() || first == '_')
            && chars.all(|c| c.is_ascii_alphanumeric() || c == '_'))
        .then(|| (name.to_string(), value.to_string()))
    }
    let mut vars = Vec::new();
    for (index, record) in raw.split(|b| *b == 0).enumerate() {
        let text = String::from_utf8_lossy(record);
        let found = if index == 0 {
            std::iter::once(0)
                .chain(text.match_indices('\n').map(|(i, _)| i + 1))
                .filter_map(|start| named(&text[start..]))
                .next_back()
        } else {
            named(&text)
        };
        vars.extend(found);
    }
    vars
}

/// The environment a terminal in the app starts from: on macOS and Linux the login shell's (an app opened from the
/// Dock has only launchd's), else this process's with the PATH the tool checks use; on Windows this process's with
/// the registry's PATH. Read anew each time, so a client installed a minute ago is found.
pub fn launch_base_env() -> Vec<(String, String)> {
    let own = || -> Vec<(String, String)> { std::env::vars().collect() };
    #[cfg(not(target_os = "windows"))]
    {
        if let Some(vars) = login_shell_env(std::time::Duration::from_secs(5)) {
            return vars;
        }
        let mut vars = own();
        if let Some(path) = login_shell_path(CommandDeadline::from_timeout(Some(
            std::time::Duration::from_secs(5),
        ))) {
            vars.retain(|(k, _)| k != "PATH");
            vars.push(("PATH".to_string(), path));
        }
        vars
    }
    #[cfg(target_os = "windows")]
    {
        let mut vars = own();
        vars.retain(|(k, _)| !k.eq_ignore_ascii_case("PATH"));
        vars.push(("PATH".to_string(), effective_path_string()));
        vars
    }
}

pub fn push_unique_path(paths: &mut IndexSet<std::path::PathBuf>, path: std::path::PathBuf) {
    if path.as_os_str().is_empty() {
        return;
    }

    paths.insert(path);
}

pub fn push_env_single_dir(
    paths: &mut IndexSet<std::path::PathBuf>,
    value: Option<std::ffi::OsString>,
) {
    if let Some(raw) = value {
        push_unique_path(paths, std::path::PathBuf::from(raw));
    }
}

pub fn extend_from_path_list(
    paths: &mut IndexSet<std::path::PathBuf>,
    value: Option<std::ffi::OsString>,
    suffix: Option<&str>,
) {
    if let Some(raw) = value {
        for p in std::env::split_paths(&raw) {
            let dir = match suffix {
                Some(s) => p.join(s),
                None => p,
            };
            push_unique_path(paths, dir);
        }
    }
}

pub fn extend_from_cli_path_env(
    paths: &mut IndexSet<std::path::PathBuf>,
    value: Option<std::ffi::OsString>,
) {
    if let Some(raw) = value {
        for p in std::env::split_paths(&raw) {
            if should_skip_cli_path_env_dir(&p) {
                continue;
            }
            push_unique_path(paths, p);
        }
    }
}

pub fn should_skip_cli_path_env_dir(path: &Path) -> bool {
    #[cfg(target_os = "windows")]
    {
        is_windows_app_execution_alias_dir(path)
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = path;
        false
    }
}

#[cfg(target_os = "windows")]
pub fn is_windows_app_execution_alias_dir(path: &Path) -> bool {
    let normalized = path
        .to_string_lossy()
        .replace('/', "\\")
        .to_ascii_lowercase();
    normalized
        .trim_end_matches('\\')
        .ends_with("\\microsoft\\windowsapps")
}

pub fn push_env_child_dir(
    paths: &mut IndexSet<std::path::PathBuf>,
    value: Option<std::ffi::OsString>,
    child: &str,
) {
    if let Some(raw) = value {
        push_unique_path(paths, std::path::PathBuf::from(raw).join(child));
    }
}

pub fn extend_existing_child_search_paths(
    paths: &mut IndexSet<std::path::PathBuf>,
    base: &Path,
    suffix: Option<&str>,
) {
    if !base.exists() {
        return;
    }

    if let Ok(entries) = std::fs::read_dir(base) {
        for entry in entries.flatten() {
            let path = match suffix {
                Some(suffix) => entry.path().join(suffix),
                None => entry.path(),
            };
            if path.exists() {
                push_unique_path(paths, path);
            }
        }
    }
}

#[cfg(target_os = "windows")]
pub fn extend_windows_cli_manager_search_paths(
    paths: &mut IndexSet<std::path::PathBuf>,
    home: &Path,
) {
    push_env_single_dir(paths, std::env::var_os("PNPM_HOME"));
    push_env_child_dir(paths, std::env::var_os("VOLTA_HOME"), "bin");
    push_env_single_dir(paths, std::env::var_os("NVM_SYMLINK"));
    push_env_child_dir(paths, std::env::var_os("SCOOP"), "shims");
    push_env_child_dir(paths, std::env::var_os("SCOOP_GLOBAL"), "shims");

    if let Some(nvm_home) = std::env::var_os("NVM_HOME") {
        let nvm_home = std::path::PathBuf::from(nvm_home);
        push_unique_path(paths, nvm_home.clone());
        extend_existing_child_search_paths(paths, &nvm_home, None);
    }

    if let Some(appdata) = dirs::data_dir() {
        let nvm_home = appdata.join("nvm");
        push_unique_path(paths, nvm_home.clone());
        extend_existing_child_search_paths(paths, &nvm_home, None);
    }

    if !home.as_os_str().is_empty() {
        push_unique_path(paths, home.join("scoop").join("shims"));
    }

    if let Some(local_data) = dirs::data_local_dir() {
        push_unique_path(paths, local_data.join("pnpm"));
        push_unique_path(paths, local_data.join("Volta").join("bin"));
        push_unique_path(paths, local_data.join("Yarn").join("bin"));
    }

    let program_data = std::env::var_os("ProgramData")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from("C:\\ProgramData"));
    push_unique_path(paths, program_data.join("scoop").join("shims"));
}

/// Returns the extra directories to search for OpenCode. The path priority of its install.sh (see the README
/// of https://github.com/anomalyco/opencode) is:
///   $OPENCODE_INSTALL_DIR > $XDG_BIN_DIR > $HOME/bin > $HOME/.opencode/bin
/// Bun's default global install path (~/.bun/bin) and the Go install paths (~/go/bin, $GOPATH/*/bin) are
/// scanned in addition.
pub fn opencode_extra_search_paths(
    home: &Path,
    opencode_install_dir: Option<std::ffi::OsString>,
    xdg_bin_dir: Option<std::ffi::OsString>,
    gopath: Option<std::ffi::OsString>,
) -> Vec<std::path::PathBuf> {
    let mut paths = IndexSet::new();

    push_env_single_dir(&mut paths, opencode_install_dir);
    push_env_single_dir(&mut paths, xdg_bin_dir);

    if !home.as_os_str().is_empty() {
        push_unique_path(&mut paths, home.join("bin"));
        push_unique_path(&mut paths, home.join(".opencode").join("bin"));
        push_unique_path(&mut paths, home.join(".bun").join("bin"));
        push_unique_path(&mut paths, home.join("go").join("bin"));
    }

    extend_from_path_list(&mut paths, gopath, Some("bin"));

    paths.into_iter().collect()
}

/// Grok's official installer writes the launcher to `$GROK_BIN_DIR` or, by
/// default, `~/.grok/bin`. Keep these ahead of generic npm/Node locations so
/// version probing and anchored updates can see the native distribution even
/// when the GUI process inherited a stale PATH.
pub fn grok_extra_search_paths(
    home: &Path,
    grok_bin_dir: Option<std::ffi::OsString>,
) -> Vec<std::path::PathBuf> {
    let mut paths = IndexSet::new();
    push_env_single_dir(&mut paths, grok_bin_dir);
    if !home.as_os_str().is_empty() {
        push_unique_path(&mut paths, home.join(".grok").join("bin"));
    }
    paths.into_iter().collect()
}

/// Returns the directories that hold the entry of MiniMax Code's official installer: on POSIX the entry is
/// `<root>/bin/mcode`; on Windows `mcode.cmd` / `mcode.ps1` are placed directly under `<root>` (not in
/// `bin`). root defaults to `~/.minimax-code` and can be changed with `MCODE_INSTALL_DIR`. The installer only
/// changes the shell rc / the user PATH, which the old PATH a GUI process inherited does not show, so, as
/// with Grok, these directories are placed explicitly ahead of the generic npm/Node directories.
pub fn mcode_extra_search_paths(
    home: &Path,
    mcode_install_dir: Option<std::ffi::OsString>,
) -> Vec<std::path::PathBuf> {
    let launcher_dir = |root: std::path::PathBuf| {
        if cfg!(target_os = "windows") {
            root
        } else {
            root.join("bin")
        }
    };
    let mut paths = IndexSet::new();
    if let Some(root) = mcode_install_dir.filter(|value| !value.is_empty()) {
        push_unique_path(&mut paths, launcher_dir(std::path::PathBuf::from(root)));
    }
    if !home.as_os_str().is_empty() {
        push_unique_path(&mut paths, launcher_dir(home.join(".minimax-code")));
    }
    paths.into_iter().collect()
}

pub fn tool_executable_candidates(tool: &str, dir: &Path) -> Vec<std::path::PathBuf> {
    // a stand-in's folder (VS Code's `copilot-shim`) holds no client: probed, it would install one
    if shoal_core::terminal::stand_in(dir) {
        return Vec::new();
    }
    #[cfg(target_os = "windows")]
    {
        let extensionless = dir.join(tool);
        let exe = dir.join(format!("{tool}.exe"));
        let mut candidates = vec![dir.join(format!("{tool}.cmd"))];
        if let Some(exe) = windows_preferred_tool_executable(tool, &exe) {
            candidates.push(exe);
        }
        if windows_runnable_sibling_for_extensionless_tool(&extensionless).is_none() {
            candidates.push(extensionless);
        }
        candidates
    }

    #[cfg(not(target_os = "windows"))]
    {
        vec![dir.join(tool)]
    }
}

pub fn extend_mise_node_search_paths(paths: &mut IndexSet<std::path::PathBuf>, home: &Path) {
    if home.as_os_str().is_empty() {
        return;
    }

    let mise_base = home.join(".local/share/mise");
    push_unique_path(paths, mise_base.join("shims"));

    let node_installs = mise_base.join("installs").join("node");
    if node_installs.exists() {
        if let Ok(entries) = std::fs::read_dir(&node_installs) {
            for entry in entries.flatten() {
                let bin_path = entry.path().join("bin");
                if bin_path.exists() {
                    push_unique_path(paths, bin_path);
                }
            }
        }
    }
}

/// The "effective PATH" used for CLI detection and lifecycle commands. On Windows
/// the inherited process PATH can be incomplete — most notably after an in-app self-update,
/// where the MSI/WiX-auto-launched process inherits only the machine-level PATH
/// and drops the user-level PATH (see #6061). Any CLI installed in a user-PATH
/// location (winget Claude `%LOCALAPPDATA%\Programs\claude`, the standalone
/// Codex installer `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin`, a custom npm
/// prefix `D:\npm-global`, …) then reads as "not installed".
///
/// Reconstruct the effective PATH by merging the process PATH with the machine
/// and user registry PATH values (`REG_EXPAND_SZ` expanded), so detection sees
/// the same installations a freshly logged-in shell would — regardless of how
/// the current process was launched. Process entries are kept first (a runtime
/// override wins); registry entries fill whatever the process is missing;
/// duplicates are removed.
///
/// See `env_checker::check_system_env` for the same set of registry keys; here
/// referenced variables also fall back to these keys if absent from the process.
///
/// fnm's default Node alias is appended last (see `fnm_default_alias_dir_candidates`),
/// so a Node that only exists in `fnm env` shells is still visible, while every
/// explicit PATH entry keeps precedence.
#[cfg(target_os = "windows")]
pub fn effective_path_string() -> String {
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
    use winreg::RegKey;

    let process = std::env::var_os("PATH")
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_default();
    let user = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey("Environment")
        .and_then(|k| k.get_value::<String, &str>("Path"))
        .map(|raw| expand_env_chars(&raw))
        .unwrap_or_default();
    let machine = RegKey::predef(HKEY_LOCAL_MACHINE)
        .open_subkey("SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment")
        .and_then(|k| k.get_value::<String, &str>("Path"))
        .map(|raw| expand_env_chars(&raw))
        .unwrap_or_default();
    let fnm = fnm_default_alias_dir_candidates(
        std::env::var_os("FNM_DIR"),
        &dirs::home_dir().unwrap_or_default(),
        dirs::data_dir(),
    )
    .into_iter()
    .filter(|dir| dir.is_dir())
    .map(|dir| dir.to_string_lossy().into_owned())
    .collect::<Vec<_>>()
    .join(";");
    merge_path_segments_win(&[&process, &user, &machine, &fnm])
}

/// fnm only puts Node on PATH through `fnm env`, which prepends a per-shell
/// `%LOCALAPPDATA%\fnm_multishells\<id>` link to that shell's PATH. Nothing is
/// written to the registry PATH, so a GUI-launched Shoal Workbench sees neither node,
/// npm nor the npm global CLIs (#8484, #6991). `<fnm dir>\aliases\default` is a
/// stable link to the default Node installation; on Windows node.exe, npm.cmd
/// and npm global commands live directly in that directory (no `bin`).
///
/// Mirrors fnm's own base-dir lookup: `FNM_DIR`, then the legacy `~\.fnm`, then
/// `%APPDATA%\fnm`. Callers keep only the directories that exist.
pub fn fnm_default_alias_dir_candidates(
    fnm_dir: Option<std::ffi::OsString>,
    home: &Path,
    data_dir: Option<std::path::PathBuf>,
) -> Vec<std::path::PathBuf> {
    let mut bases = IndexSet::new();
    if let Some(dir) = fnm_dir.filter(|value| !value.is_empty()) {
        push_unique_path(&mut bases, std::path::PathBuf::from(dir));
    }
    if !home.as_os_str().is_empty() {
        push_unique_path(&mut bases, home.join(".fnm"));
    }
    if let Some(data_dir) = data_dir {
        push_unique_path(&mut bases, data_dir.join("fnm"));
    }
    bases
        .into_iter()
        .map(|base| base.join("aliases").join("default"))
        .collect()
}

/// `extend_from_cli_path_env` consumes an `OsString` via `split_paths`. On
/// Windows this is derived from `effective_path_string`; on other platforms the
/// raw process value is returned unchanged (zero behaviour change).
#[cfg(target_os = "windows")]
pub fn effective_path_os() -> Option<std::ffi::OsString> {
    Some(std::ffi::OsString::from(effective_path_string()))
}

#[cfg(not(target_os = "windows"))]
pub fn effective_path_os() -> Option<std::ffi::OsString> {
    std::env::var_os("PATH")
}

/// Expand `%VAR%` environment-variable references. The registry `Path` value is
/// `REG_EXPAND_SZ`, and the `String` returned by `winreg` is not auto-expanded.
/// MSI launches can also lose user-defined variables such as `%PNPM_HOME%`.
/// Prefer process overrides, then the user and machine registry values. Registry
/// values may reference other variables; unknown/cyclic references stay literal.
#[cfg(target_os = "windows")]
pub fn expand_env_chars(raw: &str) -> String {
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
    use winreg::RegKey;

    let user = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey("Environment")
        .ok();
    let machine = RegKey::predef(HKEY_LOCAL_MACHINE)
        .open_subkey("SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment")
        .ok();
    expand_env_chars_with_lookup(
        raw,
        &|name| std::env::var(name).ok(),
        &|name| {
            user.as_ref()
                .and_then(|key| key.get_value::<String, _>(name).ok())
                .or_else(|| {
                    machine
                        .as_ref()
                        .and_then(|key| key.get_value::<String, _>(name).ok())
                })
        },
        &mut Vec::new(),
    )
}

#[cfg(target_os = "windows")]
pub fn expand_env_chars_with_lookup(
    raw: &str,
    process: &impl Fn(&str) -> Option<String>,
    registry: &impl Fn(&str) -> Option<String>,
    expanding: &mut Vec<String>,
) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(open) = rest.find('%') {
        out.push_str(&rest[..open]);
        let after = &rest[open + 1..];
        match after.find('%') {
            None => {
                out.push('%');
                out.push_str(after);
                rest = "";
                break;
            }
            Some(close) => {
                let name = &after[..close];
                let is_ident =
                    !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
                let value = if is_ident {
                    process(name).or_else(|| {
                        // Bound nesting even for an unusually long registry chain.
                        if expanding.len() >= 32
                            || expanding.iter().any(|var| var.eq_ignore_ascii_case(name))
                        {
                            return None;
                        }
                        let raw = registry(name)?;
                        expanding.push(name.to_owned());
                        let value =
                            expand_env_chars_with_lookup(&raw, process, registry, expanding);
                        expanding.pop();
                        Some(value)
                    })
                } else {
                    None
                };
                match value {
                    Some(value) => out.push_str(&value),
                    None => {
                        out.push('%');
                        out.push_str(name);
                        out.push('%');
                    }
                }
                rest = &after[close + 1..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// Merge several Windows PATH strings (`;`-separated) in order, keeping only
/// the first occurrence of each segment (case-insensitive). Process segments
/// come first to respect runtime overrides, followed by user- and
/// machine-level registry segments.
#[cfg(target_os = "windows")]
pub fn merge_path_segments_win(parts: &[&str]) -> String {
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut merged: Vec<&str> = Vec::new();
    for part in parts {
        for seg in part.split(';') {
            let s = seg.trim();
            if s.is_empty() || !seen.insert(s.to_ascii_lowercase()) {
                continue;
            }
            merged.push(s);
        }
    }
    merged.join(";")
}

/// Builds the candidate search directories of a tool (native installations first, PATH as the fallback). The
/// single-probe fallback (`scan_cli_version`) and the full enumeration (`enumerate_tool_installations`) share
/// it, so that both paths see the same set of installation locations.
pub fn build_tool_search_paths(tool: &str) -> Vec<std::path::PathBuf> {
    let home = dirs::home_dir().unwrap_or_default();

    // Common install locations, native installers first.
    // Preserve search priority without scanning all previous paths for every insertion.
    let mut search_paths = IndexSet::new();
    if tool == "kimi" {
        let install_dir = std::env::var_os("KIMI_INSTALL_DIR")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".kimi-code"));
        push_unique_path(&mut search_paths, install_dir.join("bin"));
    }
    if tool == "grok" {
        let extra_paths = grok_extra_search_paths(&home, std::env::var_os("GROK_BIN_DIR"));
        for path in extra_paths {
            push_unique_path(&mut search_paths, path);
        }
    }
    if tool == "mcode" {
        let extra_paths = mcode_extra_search_paths(&home, std::env::var_os("MCODE_INSTALL_DIR"));
        for path in extra_paths {
            push_unique_path(&mut search_paths, path);
        }
    }
    if tool == "omp" {
        // A Bun global install (`bun install -g @oh-my-pi/pi-coding-agent`) puts
        // the launcher in Bun's global bin, which is not on the PATH a GUI process
        // inherits — same reason OpenCode scans it. The official installer's
        // prebuilt binary (`~/.local/bin`) and Homebrew are covered below.
        if !home.as_os_str().is_empty() {
            push_unique_path(&mut search_paths, home.join(".bun").join("bin"));
        }
    }
    if !home.as_os_str().is_empty() {
        push_unique_path(&mut search_paths, home.join(".local/bin"));
        push_unique_path(&mut search_paths, home.join(".npm-global/bin"));
        push_unique_path(&mut search_paths, home.join("n/bin"));
        push_unique_path(&mut search_paths, home.join(".volta/bin"));
        extend_mise_node_search_paths(&mut search_paths, &home);
    }

    #[cfg(target_os = "macos")]
    {
        push_unique_path(
            &mut search_paths,
            std::path::PathBuf::from("/opt/homebrew/bin"),
        );
        push_unique_path(
            &mut search_paths,
            std::path::PathBuf::from("/usr/local/bin"),
        );
        if tool == "hermes" {
            let python_base = home.join("Library").join("Python");
            if python_base.exists() {
                if let Ok(entries) = std::fs::read_dir(&python_base) {
                    for entry in entries.flatten() {
                        let bin_path = entry.path().join("bin");
                        if bin_path.exists() {
                            push_unique_path(&mut search_paths, bin_path);
                        }
                    }
                }
            }
        }
    }

    #[cfg(target_os = "linux")]
    {
        push_unique_path(
            &mut search_paths,
            std::path::PathBuf::from("/usr/local/bin"),
        );
        push_unique_path(&mut search_paths, std::path::PathBuf::from("/usr/bin"));
    }

    #[cfg(target_os = "windows")]
    {
        // Official standalone (non-npm) installer locations — belt-and-suspenders
        // alongside the registry-PATH merge in `effective_path_os`. These
        // installers normally register themselves on the user PATH, but some
        // per-user MSI/MSIX installs do not, and an in-app-update relaunch can
        // drop the user PATH (#6061), so add them explicitly here. Placed ahead
        // of the npm directory so a native install wins over a stale npm shim
        // (#4701).
        if let Some(local_data) = dirs::data_local_dir() {
            if tool == "codex" {
                // OpenAI Codex Installer.exe / .msi standalone install location
                // (#6061, #6047).
                push_unique_path(
                    &mut search_paths,
                    local_data
                        .join("Programs")
                        .join("OpenAI")
                        .join("Codex")
                        .join("bin"),
                );
            }
            if tool == "claude" {
                // `winget install Anthropic.ClaudeCode` / official native
                // installer location (#6278).
                push_unique_path(
                    &mut search_paths,
                    local_data.join("Programs").join("claude"),
                );
            }
            if tool == "agy" {
                // Antigravity CLI official install.ps1 location.
                push_unique_path(&mut search_paths, local_data.join("agy").join("bin"));
            }
            if tool == "copilot" {
                // GitHub's per-user MSI (`copilot-x64.msi`), as VS Code's `copilot` launcher installs it: the
                // launcher looks there after PATH (`copilot_shim/src/setup/windows.rs`, `cli_install_directory`).
                // Found here, never through the launcher, which the lookups pass over (`terminal::stand_in`).
                push_unique_path(&mut search_paths, local_data.join("GitHubCopilotCLI"));
            }
        }
        if let Some(appdata) = dirs::data_dir() {
            push_unique_path(&mut search_paths, appdata.join("npm"));
            if tool == "hermes" {
                let python_base = appdata.join("Python");
                if python_base.exists() {
                    if let Ok(entries) = std::fs::read_dir(&python_base) {
                        for entry in entries.flatten() {
                            let scripts_path = entry.path().join("Scripts");
                            if scripts_path.exists() {
                                push_unique_path(&mut search_paths, scripts_path);
                            }
                        }
                    }
                }
            }
        }
        if tool == "hermes" {
            if let Some(local_data) = dirs::data_local_dir() {
                let programs_python = local_data.join("Programs").join("Python");
                if programs_python.exists() {
                    if let Ok(entries) = std::fs::read_dir(&programs_python) {
                        for entry in entries.flatten() {
                            let scripts_path = entry.path().join("Scripts");
                            if scripts_path.exists() {
                                push_unique_path(&mut search_paths, scripts_path);
                            }
                        }
                    }
                }
            }
        }
        push_unique_path(
            &mut search_paths,
            std::path::PathBuf::from("C:\\Program Files\\nodejs"),
        );
        extend_windows_cli_manager_search_paths(&mut search_paths, &home);
    }

    let fnm_base = home.join(".local/state/fnm_multishells");
    if fnm_base.exists() {
        if let Ok(entries) = std::fs::read_dir(&fnm_base) {
            for entry in entries.flatten() {
                let bin_path = entry.path().join("bin");
                if bin_path.exists() {
                    push_unique_path(&mut search_paths, bin_path);
                }
            }
        }
    }

    let nvm_base = home.join(".nvm/versions/node");
    if nvm_base.exists() {
        if let Ok(entries) = std::fs::read_dir(&nvm_base) {
            for entry in entries.flatten() {
                let bin_path = entry.path().join("bin");
                if bin_path.exists() {
                    push_unique_path(&mut search_paths, bin_path);
                }
            }
        }
    }

    if tool == "opencode" {
        let extra_paths = opencode_extra_search_paths(
            &home,
            std::env::var_os("OPENCODE_INSTALL_DIR"),
            std::env::var_os("XDG_BIN_DIR"),
            std::env::var_os("GOPATH"),
        );

        for path in extra_paths {
            push_unique_path(&mut search_paths, path);
        }
    }

    let path_env = effective_path_os();
    extend_from_cli_path_env(&mut search_paths, path_env);
    search_paths.into_iter().collect()
}

#[cfg(target_os = "windows")]
pub fn windows_runnable_sibling_for_extensionless_tool(path: &Path) -> Option<std::path::PathBuf> {
    if path.extension().is_some() {
        return None;
    }

    ["cmd", "exe"]
        .iter()
        .map(|ext| path.with_extension(ext))
        .find(|candidate| candidate.is_file())
}

/// OpenCode Desktop has shipped both root-level and Electron `resources/` CLI sidecars.
/// Some Electron releases omitted the sidecar; `resources/app.asar` still identifies the
/// Desktop bundle, so skip its GUI instead of probing `opencode.exe` with `--version`.
/// A standalone OpenCode CLI install remains valid when no Desktop marker is present.
#[cfg(target_os = "windows")]
pub fn windows_preferred_tool_executable(tool: &str, path: &Path) -> Option<std::path::PathBuf> {
    if tool == "opencode"
        && path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.eq_ignore_ascii_case("opencode.exe"))
    {
        if let Some(parent) = path.parent() {
            let sidecar = parent.join("opencode-cli.exe");
            if sidecar.is_file() {
                return Some(sidecar);
            }

            let resources = parent.join("resources");
            let bundled_sidecar = resources.join("opencode-cli.exe");
            if bundled_sidecar.is_file() {
                return Some(bundled_sidecar);
            }

            if resources.join("app.asar").is_file() {
                return None;
            }
        }
    }

    Some(
        windows_runnable_sibling_for_extensionless_tool(path).unwrap_or_else(|| path.to_path_buf()),
    )
}

#[cfg(target_os = "windows")]
pub fn windows_preferred_path_default(tool: &str, raw: &str) -> Option<std::path::PathBuf> {
    raw.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .filter(|line| {
            !is_windows_app_execution_alias_dir(Path::new(line).parent().unwrap_or(Path::new("")))
        })
        .filter(|line| !shoal_core::terminal::stand_in(Path::new(line)))
        .find_map(|line| windows_preferred_tool_executable(tool, Path::new(line)))
}

/// Resolves the executable PATH picks by default, using the same login shell as `try_get_version`. The
/// canonicalized path is the anchor for "command-line default / upgrade target", so it matches the
/// installation an upgrade acts on.
#[cfg(not(target_os = "windows"))]
pub fn resolve_path_default(
    tool: &str,
    deadline: Option<CommandDeadline>,
) -> Result<Option<std::path::PathBuf>, String> {
    use std::process::{Command, Stdio};

    let shell = std::env::var("SHELL")
        .ok()
        .filter(|s| is_valid_shell(s))
        .unwrap_or_else(|| "sh".to_string());
    let flag = default_flag_for_shell(&shell);
    let mut cmd = Command::new(shell);
    cmd.arg(flag)
        .arg(format!("command -v {tool}"))
        // With spawn, stdin no longer defaults to null as it does with output(), so close it explicitly:
        // inherited stdin may be a terminal or a pipe, and a read in an interactive rc file would block
        // forever.
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    isolate_child_process_group(&mut cmd);
    let child = cmd
        .spawn()
        .map_err(|e| format!("Failed to locate {tool}: {e}"))?;
    let out = wait_child_output(child, deadline)?;
    if !out.status.success() {
        return Ok(None);
    }
    let raw = decode_command_output(&out.stdout);
    // Do not blindly take the first line: an interactive .zshrc may print a greeting first (such as
    // "🚀 Welcome back"), with the real path from command -v after it. Taking the first line that starts
    // with `/` is the reliable choice.
    let Some(first) = first_abs_path_line(&raw) else {
        return Ok(None);
    };
    Ok(std::fs::canonicalize(first).ok())
}

#[cfg(target_os = "windows")]
pub fn resolve_path_default(
    tool: &str,
    deadline: Option<CommandDeadline>,
) -> Result<Option<std::path::PathBuf>, String> {
    // Restrict `where` to the merged effective PATH. A bare `where {tool}` also
    // searches the current directory first, which would let a project-local
    // `codex.cmd` be executed by a passive version check. The `$PATH:pattern`
    // form searches only the supplied environment variable while still seeing
    // registry PATH entries lost by an in-app-update relaunch (#6061).
    let current_path = effective_path_os().unwrap_or_default();
    let child = windows_path_lookup_command(tool, &current_path)
        .spawn()
        .map_err(|e| format!("Failed to locate {tool}: {e}"))?;
    let out = wait_child_output(child, deadline)?;
    if !out.status.success() {
        return Ok(None);
    }
    let raw = decode_command_output(&out.stdout);
    // `where` lists every match on PATH in order. Skip entries that cannot be
    // safely probed (App Execution Aliases and Desktop GUI executables) and keep
    // looking so a later real CLI can still be the PATH default.
    let Some(preferred) = windows_preferred_path_default(tool, &raw) else {
        return Ok(None);
    };
    Ok(std::fs::canonicalize(preferred).ok())
}

#[cfg(target_os = "windows")]
pub fn windows_path_lookup_command(
    tool: &str,
    effective_path: &std::ffi::OsStr,
) -> std::process::Command {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};

    // Use the system copy explicitly so a project-local `where.exe` cannot
    // hijack the passive lookup before the PATH-only pattern is evaluated.
    let where_exe = PathBuf::from(
        std::env::var_os("SystemRoot").unwrap_or_else(|| std::ffi::OsString::from(r"C:\Windows")),
    )
    .join("System32")
    .join("where.exe");
    let mut command = Command::new(where_exe);
    command
        // `$PATH:pattern` is where.exe's documented environment-variable
        // search form. Unlike a bare pattern, it does not search the current
        // directory before PATH.
        .arg(format!("$PATH:{tool}"))
        .env("PATH", effective_path)
        .creation_flags(CREATE_NO_WINDOW)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    command
}

/// Time budget for one probe subprocess in the upgrade pre-check and conflict diagnosis. Enumeration
/// opens one login shell per tool and runs `--version` once per installation, and any one of them
/// hanging (a blocking .zshrc, an nvm shim pointing at a deleted node, and so on) would stall the whole
/// "upgrade all" pre-check. When the budget runs out the whole process group is killed, that probe is
/// downgraded to a failed probe, and the pre-check continues.
pub const INSTALL_PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// The program a known tool's name runs on this computer, as the tool checks find it (`locate_default_tool`: the
/// entry on the login shell's PATH, else the only one in the usual folders), for starting it in a terminal in the
/// app. `None` when it is not installed, when which installation is meant cannot be told, or when it lives in WSL,
/// where a terminal in the app does not reach.
pub fn default_tool_program(tool: &'static str) -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    if wsl_distro_for_tool(tool).is_some() {
        return None;
    }
    locate_default_tool(
        tool,
        CommandDeadline::from_timeout(Some(INSTALL_PROBE_TIMEOUT)),
    )
    .ok()
}

pub fn locate_default_tool(
    tool: &str,
    deadline: Option<CommandDeadline>,
) -> Result<PathBuf, String> {
    resolve_default_tool(tool, deadline)?.ok_or_else(|| format!("{tool} is not installed"))
}

/// Resolve the default installation for a read-only probe. An absent executable is distinct
/// from a failed lookup or multiple installations with no unambiguous default.
pub fn resolve_default_tool(
    tool: &str,
    deadline: Option<CommandDeadline>,
) -> Result<Option<PathBuf>, String> {
    let path_default = resolve_path_default(tool, deadline)?;
    select_default_tool(
        tool,
        path_default,
        build_tool_search_paths(tool),
        #[cfg(not(windows))]
        deadline,
    )
}

fn select_default_tool(
    tool: &str,
    path_default: Option<PathBuf>,
    search_paths: Vec<PathBuf>,
    #[cfg(not(windows))] deadline: Option<CommandDeadline>,
) -> Result<Option<PathBuf>, String> {
    let mut seen = std::collections::HashSet::new();
    let mut candidates = Vec::new();
    for dir in search_paths {
        for candidate in tool_executable_candidates(tool, &dir) {
            if !candidate.is_file() {
                continue;
            }
            let real = std::fs::canonicalize(&candidate).unwrap_or_else(|_| candidate.clone());
            if path_default.as_ref() == Some(&real) {
                return Ok(Some(candidate));
            }
            if seen.insert(real.clone()) {
                candidates.push((candidate, real));
            }
        }
    }

    if let Some(path) = path_default {
        return Ok(Some(path));
    }

    #[cfg(not(target_os = "windows"))]
    if candidates.len() > 1 {
        if let Some(target) = candidates
            .iter()
            .find_map(|(candidate, real)| mise_shim_target(tool, candidate, real, deadline))
        {
            return Ok(Some(target));
        }
    }

    match candidates.as_slice() {
        [(only, _)] => Ok(Some(only.clone())),
        [] => Ok(None),
        _ => Err(format!(
            "{tool} is installed but its default installation is ambiguous"
        )),
    }
}

/// Asks mise which file a mise shim currently runs. A mise shim is a symlink to the mise binary itself,
/// so after canonicalize it is not the same file as the real one it dispatches to, and deduplication by
/// real path counts the shim and `installs/node/<version>/bin/<tool>` as two installations. When the
/// login shell cannot tell the default entry, let mise itself say which file the shim points to now (it
/// picks the version from the user's mise config, the same result as running the shim in a terminal)
/// and use that real file directly. Returns None when the candidate is not a mise shim or resolution
/// fails.
#[cfg(not(target_os = "windows"))]
pub fn mise_shim_target(
    tool: &str,
    candidate: &Path,
    real: &Path,
    deadline: Option<CommandDeadline>,
) -> Option<std::path::PathBuf> {
    use std::ffi::OsStr;
    use std::process::{Command, Stdio};

    let is_mise_shim = candidate.parent().and_then(Path::file_name) == Some(OsStr::new("shims"))
        && real.file_name() == Some(OsStr::new("mise"));
    if !is_mise_shim {
        return None;
    }

    let mut cmd = Command::new(real);
    cmd.args(["which", tool])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // The GUI process's working directory is `/`; resolve from home so mise sees the same config as a
    // newly opened terminal.
    if let Some(home) = dirs::home_dir() {
        cmd.current_dir(home);
    }
    isolate_child_process_group(&mut cmd);
    let out = wait_child_output(cmd.spawn().ok()?, deadline).ok()?;
    if !out.status.success() {
        return None;
    }
    let raw = decode_command_output(&out.stdout);
    let target = std::path::PathBuf::from(first_abs_path_line(&raw)?);
    target.is_file().then_some(target)
}

/// The WSL distro a UNC path is in (`\\wsl$\Ubuntu\...` or `\\wsl.localhost\Ubuntu\...`).
#[cfg(target_os = "windows")]
pub fn wsl_distro_from_path(path: &Path) -> Option<String> {
    use std::path::{Component, Prefix};
    let Some(Component::Prefix(prefix)) = path.components().next() else {
        return None;
    };
    match prefix.kind() {
        Prefix::UNC(server, share) | Prefix::VerbatimUNC(server, share) => {
            let server_name = server.to_string_lossy();
            if server_name.eq_ignore_ascii_case("wsl$")
                || server_name.eq_ignore_ascii_case("wsl.localhost")
            {
                let distro = share.to_string_lossy().to_string();
                if !distro.is_empty() {
                    return Some(distro);
                }
            }
            None
        }
        _ => None,
    }
}

#[cfg(target_os = "windows")]
pub fn wsl_distro_for_tool(tool: &str) -> Option<String> {
    let override_dir = match tool {
        "claude" => crate::settings::get_claude_override_dir(),
        "codex" => crate::settings::get_codex_override_dir(),
        "gemini" => crate::settings::get_gemini_override_dir(),
        "grok" => crate::settings::get_grok_override_dir(),
        "opencode" => crate::settings::get_opencode_override_dir(),
        "openclaw" => crate::settings::get_openclaw_override_dir(),
        "hermes" => crate::settings::get_hermes_override_dir(),
        "pi" => crate::settings::get_pi_override_dir(),
        "omp" => crate::settings::get_omp_override_dir(),
        _ => None,
    }?;

    wsl_distro_from_path(&override_dir)
}

/// The program's file on the PATH of an environment such as [`launch_base_env`] gives, as a shell would find it.
pub fn find_program_in_env(program: &str, env: &[(String, String)]) -> Option<PathBuf> {
    let path = env.iter().find(|(k, _)| k.eq_ignore_ascii_case("PATH"))?;
    shoal_core::terminal::find_program(program, Some(std::ffi::OsStr::new(&path.1)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn quota_lookup_finds_off_path_install_and_distinguishes_ambiguous_installations() {
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        let cli = first.path().join("claude.exe");
        std::fs::write(&cli, "").unwrap();
        std::fs::write(second.path().join("claude.exe"), "").unwrap();

        assert_eq!(
            select_default_tool("claude", None, vec![first.path().to_path_buf()]).unwrap(),
            Some(cli.clone())
        );
        assert_eq!(select_default_tool("claude", None, vec![]).unwrap(), None);

        let all = vec![first.path().to_path_buf(), second.path().to_path_buf()];
        assert!(select_default_tool("claude", None, all.clone()).is_err());
        let canonical = std::fs::canonicalize(&cli).unwrap();
        assert_eq!(
            select_default_tool("claude", Some(canonical), all).unwrap(),
            Some(cli)
        );
    }

    /// Timeout kill path: a hung child is killed as a whole process group when the deadline passes, and wait
    /// returns a timeout error instead of waiting forever. This also pins the semantics after the move to
    /// setsid: the child leads a new session and a new process group, and the kill(-pid) in
    /// terminate_child_tree still reaches it. It is a regression guard: going back to process_group, or
    /// dropping the isolation, breaks the kill path this test checks.
    #[cfg(not(target_os = "windows"))]
    #[test]
    fn isolated_hung_child_is_killed_on_deadline() {
        use std::process::{Command, Stdio};

        let mut cmd = Command::new("/bin/sh");
        cmd.args(["-c", "sleep 30"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        isolate_child_process_group(&mut cmd);
        let child = cmd.spawn().expect("spawn sleep");
        let started = std::time::Instant::now();
        let result = wait_child_output(
            child,
            CommandDeadline::from_timeout(Some(std::time::Duration::from_millis(200))),
        );
        assert!(result.is_err(), "expected timeout error, got {result:?}");
        assert!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "kill should return promptly instead of waiting out the sleep"
        );
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn first_abs_path_line_skips_shell_noise() {
        // An interactive .zshrc prints a greeting first (for example powerlevel10k or a custom prompt),
        // and the real path from command -v comes after it, so the noise is skipped and the real path
        // taken.
        assert_eq!(
            first_abs_path_line("🚀 Welcome back!\n/Users/me/.local/bin/claude\n"),
            Some("/Users/me/.local/bin/claude")
        );
        // With no noise, the first line is taken.
        assert_eq!(
            first_abs_path_line("/opt/homebrew/bin/gemini\n"),
            Some("/opt/homebrew/bin/gemini")
        );
        // No absolute path anywhere in the output gives None.
        assert_eq!(first_abs_path_line("welcome\nbye\n"), None);
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn path_line_from_env_output_survives_shell_noise() {
        // The stdout of `$SHELL -lic /usr/bin/env` may start with the greeting of an interactive rc file.
        let raw = "🚀 Welcome back, Jason!\nSHELL=/bin/zsh\nPATH=/opt/homebrew/bin:/usr/bin\nHOME=/Users/me\n";
        assert_eq!(
            path_line_from_env_output(raw),
            Some("/opt/homebrew/bin:/usr/bin")
        );
        // When a multi-line value of an environment variable happens to have a line that starts with
        // `PATH=`, the rule that the value must start with / filters it out.
        let poisoned = "SOME_SCRIPT=line1\nPATH=not-a-path\nPATH=/usr/bin:/bin\n";
        assert_eq!(path_line_from_env_output(poisoned), Some("/usr/bin:/bin"));
        // No PATH line at all gives None, and the caller injects nothing.
        assert_eq!(path_line_from_env_output("HOME=/Users/me\n"), None);
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn env_records_skip_the_rc_s_greeting_and_keep_multiline_values() {
        let raw = b"Welcome back!\nLast login: today\nSHELL=/bin/zsh\0PATH=/opt/homebrew/bin:/usr/bin\0NOTE=line1\nline2\0HTTPS_PROXY=http://127.0.0.1:7890\0";
        assert_eq!(
            parse_env_nul(raw),
            vec![
                ("SHELL".to_string(), "/bin/zsh".to_string()),
                ("PATH".to_string(), "/opt/homebrew/bin:/usr/bin".to_string()),
                ("NOTE".to_string(), "line1\nline2".to_string()),
                (
                    "HTTPS_PROXY".to_string(),
                    "http://127.0.0.1:7890".to_string()
                ),
            ]
        );
        // a first variable whose value has lines of its own is kept whole when nothing was printed before it
        assert_eq!(
            parse_env_nul(b"A=1\n2\0"),
            vec![("A".to_string(), "1\n2".to_string())]
        );
        assert!(parse_env_nul(b"no variables here").is_empty());
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn the_login_shell_s_environment_has_a_path() {
        // what a terminal in the app starts from, read the way it is in the app
        let env = launch_base_env();
        assert!(env.iter().any(|(k, v)| k == "PATH" && !v.is_empty()));
    }

    #[test]
    fn test_is_valid_shell() {
        assert!(is_valid_shell("bash"));
        assert!(is_valid_shell("zsh"));
        assert!(is_valid_shell("sh"));
        assert!(is_valid_shell("fish"));
        assert!(is_valid_shell("dash"));
        assert!(is_valid_shell("/usr/bin/bash"));
        assert!(is_valid_shell("/bin/zsh"));
        assert!(!is_valid_shell("powershell"));
        assert!(!is_valid_shell("cmd"));
        assert!(!is_valid_shell(""));
    }

    #[test]
    fn test_default_flag_for_shell() {
        assert_eq!(default_flag_for_shell("sh"), "-c");
        assert_eq!(default_flag_for_shell("dash"), "-c");
        assert_eq!(default_flag_for_shell("/bin/dash"), "-c");
        assert_eq!(default_flag_for_shell("fish"), "-lc");
        assert_eq!(default_flag_for_shell("bash"), "-lic");
        assert_eq!(default_flag_for_shell("zsh"), "-lic");
        assert_eq!(default_flag_for_shell("/usr/bin/zsh"), "-lic");
    }

    #[test]
    fn opencode_extra_search_paths_includes_install_and_fallback_dirs() {
        let home = PathBuf::from("/home/tester");
        let install_dir = Some(std::ffi::OsString::from("/custom/opencode/bin"));
        let xdg_bin_dir = Some(std::ffi::OsString::from("/xdg/bin"));
        let gopath =
            std::env::join_paths([PathBuf::from("/go/path1"), PathBuf::from("/go/path2")]).ok();

        let paths = opencode_extra_search_paths(&home, install_dir, xdg_bin_dir, gopath);

        assert_eq!(paths[0], PathBuf::from("/custom/opencode/bin"));
        assert_eq!(paths[1], PathBuf::from("/xdg/bin"));
        assert!(paths.contains(&PathBuf::from("/home/tester/bin")));
        assert!(paths.contains(&PathBuf::from("/home/tester/.opencode/bin")));
        assert!(paths.contains(&PathBuf::from("/home/tester/.bun/bin")));
        assert!(paths.contains(&PathBuf::from("/home/tester/go/bin")));
        assert!(paths.contains(&PathBuf::from("/go/path1/bin")));
        assert!(paths.contains(&PathBuf::from("/go/path2/bin")));
    }

    #[test]
    fn opencode_extra_search_paths_deduplicates_repeated_entries() {
        let home = PathBuf::from("/home/tester");
        let same_dir = Some(std::ffi::OsString::from("/same/path"));

        let paths = opencode_extra_search_paths(&home, same_dir.clone(), same_dir, None);

        let count = paths
            .iter()
            .filter(|path| path.as_path() == Path::new("/same/path"))
            .count();
        assert_eq!(count, 1);
    }

    #[test]
    fn opencode_extra_search_paths_deduplicates_bun_default_dir() {
        let home = PathBuf::from("/home/tester");
        let paths = opencode_extra_search_paths(&home, None, None, None);

        let count = paths
            .iter()
            .filter(|path| path.as_path() == Path::new("/home/tester/.bun/bin"))
            .count();
        assert_eq!(count, 1);
    }

    #[test]
    fn grok_extra_search_paths_prefers_override_then_default_native_dir() {
        let home = PathBuf::from("/home/tester");
        let paths =
            grok_extra_search_paths(&home, Some(std::ffi::OsString::from("/custom/grok/bin")));

        assert_eq!(paths[0], PathBuf::from("/custom/grok/bin"));
        assert_eq!(paths[1], PathBuf::from("/home/tester/.grok/bin"));
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn mcode_extra_search_paths_use_installer_bin_dir() {
        let home = PathBuf::from("/home/tester");
        let paths = mcode_extra_search_paths(&home, Some(std::ffi::OsString::from("/opt/mcode")));
        assert_eq!(
            paths,
            vec![
                PathBuf::from("/opt/mcode/bin"),
                PathBuf::from("/home/tester/.minimax-code/bin"),
            ]
        );
        // An empty MCODE_INSTALL_DIR counts as unset (the installer falls back to the default directory in
        // the same way).
        let paths = mcode_extra_search_paths(&home, Some(std::ffi::OsString::new()));
        assert_eq!(paths, vec![PathBuf::from("/home/tester/.minimax-code/bin")]);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn mcode_extra_search_paths_use_installer_root_on_windows() {
        // The Windows installer puts mcode.cmd / mcode.ps1 in the install root, not under bin.
        let home = PathBuf::from("C:\\Users\\tester");
        let paths = mcode_extra_search_paths(&home, None);
        assert_eq!(paths, vec![home.join(".minimax-code")]);
    }

    #[test]
    fn grok_extra_search_paths_deduplicates_default_override() {
        let home = PathBuf::from("/home/tester");
        let paths = grok_extra_search_paths(
            &home,
            Some(std::ffi::OsString::from("/home/tester/.grok/bin")),
        );

        assert_eq!(paths, vec![PathBuf::from("/home/tester/.grok/bin")]);
    }

    #[test]
    fn cli_path_env_search_paths_include_path_entries_and_dedupe() {
        let temp = tempfile::tempdir().expect("temp dir should be created");
        let first = temp.path().join("first");
        let second = temp.path().join("second");
        std::fs::create_dir_all(&first).expect("first dir should be created");
        std::fs::create_dir_all(&second).expect("second dir should be created");

        let path_env = std::env::join_paths([first.clone(), second.clone(), first.clone()])
            .expect("test path env should be joinable");
        let mut paths = IndexSet::from([first.clone()]);

        extend_from_cli_path_env(&mut paths, Some(path_env));

        assert!(paths.contains(&second));
        assert_eq!(paths.iter().filter(|path| *path == &first).count(), 1);
    }

    #[test]
    fn env_child_dir_appends_child_and_dedupes() {
        let base = std::ffi::OsString::from("/custom/toolchain");
        let mut paths = IndexSet::new();

        push_env_child_dir(&mut paths, Some(base.clone()), "bin");
        push_env_child_dir(&mut paths, Some(base), "bin");

        assert_eq!(
            paths.into_iter().collect::<Vec<_>>(),
            vec![PathBuf::from("/custom/toolchain").join("bin")]
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn cli_path_env_skips_windows_apps_alias_dir() {
        assert!(is_windows_app_execution_alias_dir(Path::new(
            r"C:\Users\tester\AppData\Local\Microsoft\WindowsApps"
        )));
        assert!(!is_windows_app_execution_alias_dir(Path::new(
            r"C:\Users\tester\AppData\Roaming\npm"
        )));
    }

    #[test]
    fn fnm_default_alias_dir_candidates_follow_fnm_base_dir_order() {
        let home = Path::new("/home/tester");
        let data_dir = std::path::PathBuf::from("/home/tester/AppData/Roaming");
        let alias = |base: &str| {
            std::path::PathBuf::from(base)
                .join("aliases")
                .join("default")
        };

        assert_eq!(
            fnm_default_alias_dir_candidates(Some("/opt/fnm".into()), home, Some(data_dir.clone())),
            vec![
                alias("/opt/fnm"),
                alias("/home/tester/.fnm"),
                alias("/home/tester/AppData/Roaming/fnm"),
            ]
        );
        // Empty FNM_DIR / home are ignored instead of becoming relative paths.
        assert_eq!(
            fnm_default_alias_dir_candidates(Some("".into()), Path::new(""), Some(data_dir)),
            vec![alias("/home/tester/AppData/Roaming/fnm")]
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn merge_path_segments_win_preserves_order_and_dedupes_case_insensitively() {
        let merged = merge_path_segments_win(&[
            r"C:\a;C:\B;%SystemRoot%\system32",
            r"C:\b;C:\a", // dup of C:\a (case-insensitive) and C:\B
            "",
        ]);
        assert_eq!(merged, r"C:\a;C:\B;%SystemRoot%\system32");
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn expand_env_chars_preserves_unknown_vars_and_plain_text() {
        // No percent signs -> verbatim.
        assert_eq!(
            expand_env_chars(r"C:\Program Files\nodejs"),
            r"C:\Program Files\nodejs"
        );
        // Undefined variable is preserved verbatim (nothing dropped).
        assert_eq!(
            expand_env_chars(r"D:\npm-global\%DEFINITELY_NOT_A_REAL_VAR_xyz%\bin"),
            r"D:\npm-global\%DEFINITELY_NOT_A_REAL_VAR_xyz%\bin"
        );
        // Empty percent pair is not treated as a variable name.
        assert_eq!(expand_env_chars(r"C:\path\%%\tail"), r"C:\path\%%\tail");
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn expand_env_chars_recovers_missing_user_variables_and_nested_references() {
        let process = |name: &str| match name.to_ascii_uppercase().as_str() {
            "USERPROFILE" => Some(r"C:\Users\tester".into()),
            "OVERRIDE" => Some(r"D:\runtime".into()),
            _ => None,
        };
        let registry = |name: &str| match name.to_ascii_uppercase().as_str() {
            "PNPM_HOME" => Some(r"%LOCALAPPDATA%\pnpm".into()),
            "LOCALAPPDATA" => Some(r"%USERPROFILE%\AppData\Local".into()),
            "OVERRIDE" => Some(r"D:\registry".into()),
            "CYCLE_A" => Some("%CYCLE_B%".into()),
            "CYCLE_B" => Some("%cycle_a%".into()),
            _ => None,
        };
        let expanded = expand_env_chars_with_lookup(
            r"%pnpm_home%;%OVERRIDE%;%MISSING%;%CYCLE_A%;%PNPM_HOME%;unfinished%",
            &process,
            &registry,
            &mut Vec::new(),
        );
        assert_eq!(
            expanded,
            r"C:\Users\tester\AppData\Local\pnpm;D:\runtime;%MISSING%;%cycle_a%;C:\Users\tester\AppData\Local\pnpm;unfinished%"
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn build_tool_search_paths_includes_standalone_installer_dirs() {
        // Non-npm installer locations must be scanned even when the process PATH
        // dropped them (regression guard for #6061 / #6278 / #6047).
        let local_data = dirs::data_local_dir().expect("LOCALAPPDATA should resolve");

        let codex_paths = build_tool_search_paths("codex");
        assert!(codex_paths.contains(
            &local_data
                .join("Programs")
                .join("OpenAI")
                .join("Codex")
                .join("bin")
        ));

        let claude_paths = build_tool_search_paths("claude");
        assert!(claude_paths.contains(&local_data.join("Programs").join("claude")));

        // GitHub's per-user MSI of Copilot CLI, which VS Code's launcher installs
        let copilot_paths = build_tool_search_paths("copilot");
        assert!(copilot_paths.contains(&local_data.join("GitHubCopilotCLI")));
        assert!(!claude_paths.contains(&local_data.join("GitHubCopilotCLI")));

        // The standalone Codex dir is codex-specific; it must not pollute other tools.
        assert!(!build_tool_search_paths("gemini").contains(
            &local_data
                .join("Programs")
                .join("OpenAI")
                .join("Codex")
                .join("bin")
        ));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_path_lookup_ignores_same_named_file_in_current_directory() {
        let current_dir = tempfile::tempdir().expect("current directory should be created");
        let path_dir = tempfile::tempdir().expect("PATH directory should be created");
        std::fs::write(current_dir.path().join("codex.cmd"), "@echo current\r\n")
            .expect("current-directory shim should be created");
        let expected = path_dir.path().join("codex.cmd");
        std::fs::write(&expected, "@echo path\r\n").expect("PATH shim should be created");

        let effective_path =
            std::env::join_paths([path_dir.path()]).expect("test PATH should join");
        let output = windows_path_lookup_command("codex", &effective_path)
            .current_dir(current_dir.path())
            .output()
            .expect("where.exe should execute");
        let stderr = decode_command_output(&output.stderr);
        let matches = decode_command_output(&output.stdout)
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(PathBuf::from)
            .collect::<Vec<_>>();

        assert!(output.status.success(), "where.exe failed: {stderr}");
        assert_eq!(matches.len(), 1);
        assert_eq!(
            std::fs::canonicalize(&matches[0]).expect("where.exe match should canonicalize"),
            std::fs::canonicalize(&expected).expect("expected PATH shim should canonicalize")
        );
    }

    #[test]
    fn mise_node_search_paths_include_shims_and_installed_node_bins() {
        let temp = tempfile::tempdir().expect("temp dir should be created");
        let home = temp.path();
        let node_bin = home
            .join(".local/share/mise/installs/node/25.8.0")
            .join("bin");
        std::fs::create_dir_all(&node_bin).expect("node bin should be created");

        let mut paths = IndexSet::new();
        extend_mise_node_search_paths(&mut paths, home);

        assert!(paths.contains(&home.join(".local/share/mise/shims")));
        assert!(paths.contains(&node_bin));
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn mise_shim_target_resolves_shim_through_mise_which() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().expect("temp dir should be created");
        let root = temp.path();
        let node_bin = root.join("installs/node/22.12.0/bin");
        std::fs::create_dir_all(&node_bin).expect("node bin should be created");
        let target = node_bin.join("claude");
        std::fs::write(&target, "").expect("target should be written");

        let mise_dir = root.join("bin");
        std::fs::create_dir_all(&mise_dir).expect("mise dir should be created");
        let mise = mise_dir.join("mise");
        std::fs::write(
            &mise,
            format!(
                "#!/bin/sh\n[ \"$1\" = which ] && [ \"$2\" = claude ] && echo '{}'\n",
                target.display()
            ),
        )
        .expect("fake mise should be written");
        std::fs::set_permissions(&mise, std::fs::Permissions::from_mode(0o755))
            .expect("fake mise should be executable");

        let shims = root.join("shims");
        std::fs::create_dir_all(&shims).expect("shims dir should be created");
        let shim = shims.join("claude");
        std::os::unix::fs::symlink(&mise, &shim).expect("shim symlink should be created");
        let shim_real = std::fs::canonicalize(&shim).expect("shim should canonicalize");

        assert_eq!(
            mise_shim_target("claude", &shim, &shim_real, None),
            Some(target.clone())
        );
        // mise is not asked about a candidate that is not a mise shim.
        let target_real = std::fs::canonicalize(&target).expect("target should canonicalize");
        assert_eq!(
            mise_shim_target("claude", &target, &target_real, None),
            None
        );
        // When mise cannot name a path (the tool is not installed in the current version), there is no
        // guessing.
        assert_eq!(mise_shim_target("codex", &shim, &shim_real, None), None);
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn tool_executable_candidates_non_windows_uses_plain_binary_name() {
        let dir = PathBuf::from("/usr/local/bin");
        let candidates = tool_executable_candidates("opencode", &dir);

        assert_eq!(candidates, vec![PathBuf::from("/usr/local/bin/opencode")]);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn tool_executable_candidates_windows_includes_cmd_exe_and_plain_name() {
        let dir = PathBuf::from("C:\\tools");
        let candidates = tool_executable_candidates("opencode", &dir);

        assert_eq!(
            candidates,
            vec![
                PathBuf::from("C:\\tools\\opencode.cmd"),
                PathBuf::from("C:\\tools\\opencode.exe"),
                PathBuf::from("C:\\tools\\opencode"),
            ]
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn tool_executable_candidates_windows_prefers_opencode_desktop_cli_sidecar() {
        let dir = tempfile::tempdir().expect("temp dir should be created");
        let gui = dir.path().join("opencode.exe");
        let sidecar = dir.path().join("opencode-cli.exe");
        std::fs::write(&gui, "").expect("desktop executable should be created");
        std::fs::write(&sidecar, "").expect("CLI sidecar should be created");

        let candidates = tool_executable_candidates("opencode", dir.path());

        assert_eq!(
            candidates,
            vec![dir.path().join("opencode.cmd"), sidecar.clone()]
        );
        assert!(!candidates.contains(&gui));
        assert_eq!(
            windows_preferred_tool_executable("opencode", &gui),
            Some(sidecar)
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn tool_executable_candidates_windows_prefers_opencode_resources_cli_sidecar() {
        let dir = tempfile::tempdir().expect("temp dir should be created");
        let gui = dir.path().join("opencode.exe");
        let resources = dir.path().join("resources");
        let sidecar = resources.join("opencode-cli.exe");
        std::fs::create_dir(&resources).expect("resources dir should be created");
        std::fs::write(&gui, "").expect("desktop executable should be created");
        std::fs::write(resources.join("app.asar"), "").expect("app.asar should be created");
        std::fs::write(&sidecar, "").expect("CLI sidecar should be created");

        let candidates = tool_executable_candidates("opencode", dir.path());

        assert_eq!(
            candidates,
            vec![dir.path().join("opencode.cmd"), sidecar.clone()]
        );
        assert!(!candidates.contains(&gui));
        assert_eq!(
            windows_preferred_tool_executable("opencode", &gui),
            Some(sidecar)
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn tool_executable_candidates_windows_skips_electron_desktop_without_cli_sidecar() {
        let dir = tempfile::tempdir().expect("temp dir should be created");
        let gui = dir.path().join("opencode.exe");
        let resources = dir.path().join("resources");
        std::fs::create_dir(&resources).expect("resources dir should be created");
        std::fs::write(&gui, "").expect("desktop executable should be created");
        std::fs::write(resources.join("app.asar"), "").expect("app.asar should be created");

        let candidates = tool_executable_candidates("opencode", dir.path());

        assert_eq!(candidates, vec![dir.path().join("opencode.cmd")]);
        assert!(!candidates.contains(&gui));
        assert_eq!(windows_preferred_tool_executable("opencode", &gui), None);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_preferred_tool_executable_keeps_standalone_opencode_exe() {
        let dir = tempfile::tempdir().expect("temp dir should be created");
        let standalone = dir.path().join("opencode.exe");
        std::fs::write(&standalone, "").expect("standalone executable should be created");

        assert_eq!(
            windows_preferred_tool_executable("opencode", &standalone),
            Some(standalone)
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_path_default_skips_desktop_without_sidecar_and_uses_next_cli() {
        let desktop_dir = tempfile::tempdir().expect("desktop temp dir should be created");
        let resources = desktop_dir.path().join("resources");
        std::fs::create_dir(&resources).expect("resources dir should be created");
        let desktop = desktop_dir.path().join("opencode.exe");
        std::fs::write(&desktop, "").expect("desktop executable should be created");
        std::fs::write(resources.join("app.asar"), "").expect("app.asar should be created");

        let cli_dir = tempfile::tempdir().expect("CLI temp dir should be created");
        let cli = cli_dir.path().join("opencode.exe");
        std::fs::write(&cli, "").expect("standalone executable should be created");

        let raw = format!("{}\r\n{}\r\n", desktop.display(), cli.display());

        assert_eq!(windows_preferred_path_default("opencode", &raw), Some(cli));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_path_default_passes_over_vs_code_s_copilot_stand_in() {
        let dir = tempfile::tempdir().expect("temp dir should be created");
        let shim = dir
            .path()
            .join("Microsoft VS Code")
            .join("bin")
            .join("copilot-shim")
            .join("copilot.exe");
        let npm = dir.path().join("npm").join("copilot.cmd");
        let raw = format!("{}\r\n{}\r\n", shim.display(), npm.display());

        assert_eq!(windows_preferred_path_default("copilot", &raw), Some(npm));
        assert_eq!(
            windows_preferred_path_default("copilot", &format!("{}\r\n", shim.display())),
            None
        );
    }

    #[test]
    fn a_stand_in_s_folder_has_no_candidates() {
        let dir = tempfile::tempdir().expect("temp dir should be created");
        let shim = dir.path().join("bin").join("copilot-shim");
        assert!(tool_executable_candidates("copilot", &shim).is_empty());
        assert!(!tool_executable_candidates("copilot", dir.path()).is_empty());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn tool_executable_candidates_windows_skips_shadowed_npm_unix_shim() {
        let dir = tempfile::tempdir().expect("temp dir should be created");
        let extensionless = dir.path().join("codex");
        let cmd = dir.path().join("codex.cmd");
        std::fs::write(&extensionless, "").expect("extensionless shim should be created");
        std::fs::write(&cmd, "").expect("cmd shim should be created");

        let candidates = tool_executable_candidates("codex", dir.path());

        assert_eq!(candidates, vec![cmd.clone(), dir.path().join("codex.exe")]);
        assert!(!candidates.contains(&extensionless));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_runnable_sibling_prefers_cmd_over_extensionless_tool() {
        let dir = tempfile::tempdir().expect("temp dir should be created");
        let extensionless = dir.path().join("codex");
        let cmd = dir.path().join("codex.cmd");
        std::fs::write(&extensionless, "").expect("extensionless shim should be created");
        std::fs::write(&cmd, "").expect("cmd shim should be created");

        let preferred = windows_runnable_sibling_for_extensionless_tool(&extensionless);

        assert_eq!(preferred.as_deref(), Some(cmd.as_path()));
    }
}
