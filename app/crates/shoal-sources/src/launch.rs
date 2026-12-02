//! One launch of a client: what to start, with which arguments and variables, in which folder, and the temporary
//! files to delete when it ends. A sourced client (Claude Code, Codex, Gemini CLI, OpenCode) starts on a card: as it
//! is on this computer on its own card, or on a key card's address, key and model, which are handed to that one
//! process and never written into the client's own files. Every other client starts as it is. The shell starts the
//! [`Launch`] these functions return.

use std::path::{Path, PathBuf};
use std::str::FromStr;

use shoal_base::app_config::{tool_display_name, AppType, VALID_TOOLS};
use shoal_base::config::{atomic_write_private, get_app_config_dir, get_gemini_dir, get_home_dir};
use shoal_base::database::Database;
use shoal_core::say;
use shoal_core::terminal::{Launch, LaunchSource, TerminalInfo};

use crate::card::{self, Kind, Provider};
use crate::claude::{claude_switch_drops, write_claude_config, SwitchDrops};
use crate::codex_terminal;

/// Claude Code keeps what it was given as credentials out of the commands it runs (its Bash tool, hooks, MCP
/// servers) when this is set.
const CLAUDE_SCRUB_ENV: &str = "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB";

/// Why a card that needed the old app's router, or an account the old app managed, does not start here.
fn unavailable(provider: &Provider) -> String {
    shoal_base::error::AppError::localized(
        "source.unavailable",
        format!(
            "「{}」要经旧版的本地路由或它管理的账号才能用，这里开不了会话",
            provider.name
        ),
        format!(
            "\"{}\" only worked through the old app's local router or an account it managed, so a session can't start on it here",
            provider.name
        ),
    )
    .to_string()
}

/// A card's launch for a terminal in the app, with what it came from so that it can be resumed ([`resume_launch`]).
/// With no folder chosen the client starts in the app's own blank workspace, as a client's own app would.
pub fn provider_terminal_launch(
    db: &Database,
    app: &str,
    provider_id: &str,
    cwd: Option<String>,
    skip_permissions: bool,
    extra_args: Option<String>,
) -> Result<Launch, String> {
    AppType::from_str(app).map_err(|e| e.to_string())?;
    let launch_cwd = match resolve_launch_cwd(cwd)? {
        Some(dir) => dir,
        None => scratch_workspace(app)?,
    };
    let (launch, name) = provider_launch(
        db,
        app,
        provider_id,
        Some(skip_permissions),
        extra_args.as_deref(),
    )?;
    Ok(Launch {
        app: app.to_string(),
        title: name,
        program: launch.program.to_string(),
        args: launch.args,
        env: launch
            .env
            .into_iter()
            .map(|(k, v)| (k.to_string(), v))
            .collect(),
        cwd: Some(launch_cwd),
        cleanup: launch.cleanup,
        plain: false,
        source: Some(LaunchSource::Provider {
            provider_id: provider_id.to_string(),
            skip_permissions,
            extra_args,
        }),
        ..Default::default()
    })
}

/// [`provider_terminal_launch`] with the old command's own arguments (`open_provider_terminal_in_app`, without
/// the terminal's size): what the page sends when a session is opened on a card.
pub fn open_provider_terminal_in_app(
    db: &Database,
    app: &str,
    provider_id: &str,
    cwd: Option<String>,
    skip_permissions: Option<bool>,
    extra_args: Option<String>,
    record: Option<bool>,
) -> Result<Launch, String> {
    let mut launch = provider_terminal_launch(
        db,
        app,
        provider_id,
        cwd,
        skip_permissions.unwrap_or(false),
        extra_args,
    )?;
    launch.record = record.unwrap_or(false);
    Ok(launch)
}

/// The launch a card gives its client, and the card's name.
fn provider_launch(
    db: &Database,
    app: &str,
    provider_id: &str,
    skip_permissions: Option<bool>,
    extra_args: Option<&str>,
) -> Result<(ProviderLaunch, String), String> {
    // The arguments first: a slip in them is told before any temporary file is written
    let extra_args = split_launch_args(extra_args.unwrap_or_default())?;

    let provider = card::source(db, app, provider_id)
        .map_err(|e| format!("获取提供商列表失败: {e}"))?
        .ok_or_else(|| format!("提供商 {provider_id} 不存在"))?;
    let skip = skip_permissions == Some(true);

    let mut launch = match (app, provider.kind) {
        ("codex", kind) => codex_terminal_launch(&provider, kind == Kind::Own)?,
        ("claude", Kind::Own) => ProviderLaunch::plain("claude"),
        ("claude", Kind::Key) => {
            let env_vars = extract_env_vars_from_config(&provider.settings_config);
            let drops = claude_switch_drops(db, &provider.settings_config).unwrap_or_else(|e| {
                log::warn!(
                    "could not work out which live keys the terminal must shadow; \
                     it starts without shadowing them: {e}"
                );
                Default::default()
            });
            let mut launch =
                claude_terminal_launch(&env_vars, provider_id, &provider.name, &drops)?;
            // the card's key stays out of the commands the agent runs; Claude Code refuses this together with
            // skipping its permission checks
            if !skip {
                launch.env.push((CLAUDE_SCRUB_ENV, Some("1".to_string())));
            }
            launch
        }
        ("gemini", Kind::Own) => gemini_plain_launch(Some(provider_id), &provider, provider_id)?,
        ("gemini", Kind::Key) => gemini_terminal_launch(&provider, provider_id)?,
        ("gemini", Kind::Unavailable) => gemini_plain_launch(None, &provider, provider_id)?,
        ("opencode", Kind::Own) => ProviderLaunch::plain("opencode"),
        ("opencode", Kind::Key) => opencode_terminal_launch(&provider, provider_id)?,
        ("claude" | "opencode", Kind::Unavailable) => return Err(unavailable(&provider)),
        (other, _) => return Err(say("cannotLaunch", &[("client", &other)])),
    };
    if skip {
        launch.skip_permissions();
    }
    if let Err(e) = launch.append_user_args(extra_args) {
        for file in &launch.cleanup {
            let _ = std::fs::remove_file(file);
        }
        return Err(e);
    }
    Ok((launch, provider.name.clone()))
}

/// The variables a Claude Code card sets.
fn extract_env_vars_from_config(config: &serde_json::Value) -> Vec<(String, String)> {
    let mut env_vars = Vec::new();
    let Some(env) = config.get("env").and_then(|v| v.as_object()) else {
        return env_vars;
    };
    for (key, value) in env {
        if let Some(str_val) = value.as_str() {
            env_vars.push((key.clone(), str_val.to_string()));
        }
    }
    env_vars
}

/// The folder a launch starts in, as the person chose it: `None` when none was chosen; refused when it is not a
/// folder that is there.
pub fn resolve_launch_cwd(cwd: Option<String>) -> Result<Option<PathBuf>, String> {
    let Some(raw_path) = cwd.filter(|value| !value.trim().is_empty()) else {
        return Ok(None);
    };

    if raw_path.contains('\n') || raw_path.contains('\r') {
        return Err("目录路径包含非法换行符".to_string());
    }

    let path = Path::new(&raw_path);
    if !path.exists() {
        return Err(format!("目录不存在: {raw_path}"));
    }

    let resolved = std::fs::canonicalize(path).map_err(|e| format!("解析目录失败: {e}"))?;
    if !resolved.is_dir() {
        return Err(format!("选择的路径不是文件夹: {}", resolved.display()));
    }

    #[cfg(target_os = "windows")]
    let resolved = windows_shell_compatible_path(&resolved);

    Ok(Some(resolved))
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

/// One session of a client on a card: the program, its arguments, the variables for that process alone (`None`:
/// cleared, as the person's shell may export one of the same name), and the temporary files to delete when it ends.
struct ProviderLaunch {
    program: &'static str,
    args: Vec<String>,
    env: Vec<(&'static str, Option<String>)>,
    cleanup: Vec<PathBuf>,
}

impl ProviderLaunch {
    /// The client as it is: nothing of ours.
    fn plain(program: &'static str) -> Self {
        Self {
            program,
            args: Vec::new(),
            env: Vec::new(),
            cleanup: Vec::new(),
        }
    }

    /// Skipping the client's permission checks, for this launch alone. Claude Code's flag; Codex's also turns
    /// its sandbox off; Gemini CLI's is `--yolo`; OpenCode has none (its permissions are in its own config).
    fn skip_permissions(&mut self) {
        let flag = match self.program {
            "codex" => "--dangerously-bypass-approvals-and-sandbox",
            "gemini" => "--yolo",
            "opencode" => return,
            _ => "--dangerously-skip-permissions",
        };
        self.args.push(flag.to_string());
    }

    /// The person's own extra arguments, after the ones made here, for this launch alone.
    fn append_user_args(&mut self, args: Vec<String>) -> Result<(), String> {
        if cfg!(target_os = "windows") && args.iter().any(|arg| arg.contains(['"', '%', '^'])) {
            return Err("附加参数里有 Windows 终端传不过去的字符（\" % ^）".to_string());
        }
        self.args.extend(args);
        Ok(())
    }
}

/// How many extra arguments a launch takes.
const MAX_USER_ARGS: usize = 16;

/// How many `-c` values a Codex launch takes.
const MAX_CODEX_OVERRIDES: usize = 24;

/// Splits the extra arguments at blanks. What is inside single or double quotes is one argument (the quotes
/// themselves go); a backslash escapes nothing (a Windows path is full of them). They are only split, never run
/// through a shell: `;`, `&` and `|` reach the client as they are.
fn split_launch_args(input: &str) -> Result<Vec<String>, String> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut in_word = false;
    let mut quote: Option<char> = None;
    for c in input.chars() {
        if c.is_control() && !(quote.is_none() && c.is_whitespace()) {
            return Err("附加参数里不能有换行等控制字符".to_string());
        }
        match quote {
            Some(q) if c == q => quote = None,
            Some(_) => current.push(c),
            None if c == '"' || c == '\'' => {
                quote = Some(c);
                in_word = true;
            }
            None if c.is_whitespace() => {
                if in_word {
                    args.push(std::mem::take(&mut current));
                    in_word = false;
                }
            }
            None => {
                current.push(c);
                in_word = true;
            }
        }
    }
    if quote.is_some() {
        return Err("附加参数里的引号没有配对".to_string());
    }
    if in_word {
        args.push(current);
    }
    if args.len() > MAX_USER_ARGS {
        return Err(format!("附加参数最多 {} 个", MAX_USER_ARGS));
    }
    Ok(args)
}

/// Codex on a card: its own card runs `codex` as it is; a key card is given to this one process with `-c`, its key
/// in a variable (`codex_terminal`), and `config.toml` stays as it is.
fn codex_terminal_launch(provider: &Provider, own: bool) -> Result<ProviderLaunch, String> {
    let plan = codex_terminal::terminal_launch(provider, own).map_err(|e| e.to_string())?;
    let mut overrides = plan.overrides;
    let mut cleanup = Vec::new();
    if let Some(catalog) = plan.catalog {
        let path = unique_temp_path("codex_catalog", "json");
        atomic_write_private(&path, &catalog).map_err(|e| format!("写入临时模型目录失败: {e}"))?;
        overrides.push(codex_terminal::catalog_override(&path.to_string_lossy()));
        cleanup.push(path);
    }
    codex_launch(&provider.name, overrides, plan.env, cleanup.clone()).inspect_err(|_| {
        for file in &cleanup {
            let _ = std::fs::remove_file(file);
        }
    })
}

fn codex_launch(
    name: &str,
    overrides: Vec<String>,
    env: Vec<(&'static str, Option<String>)>,
    cleanup: Vec<PathBuf>,
) -> Result<ProviderLaunch, String> {
    if overrides.len() > MAX_CODEX_OVERRIDES {
        return Err(format!("「{name}」要覆盖的 Codex 配置项太多"));
    }
    // npm installs `codex.cmd`, which cmd runs: a double quote lets what follows out of its quotes, `%` is
    // expanded once more and a `^` in quotes is doubled
    if cfg!(target_os = "windows")
        && overrides
            .iter()
            .any(|value| value.contains(['"', '%', '^']))
    {
        return Err(format!(
            "「{name}」的 Codex 配置里有 Windows 终端传不过去的字符（\" % ^），请先切换到这张卡再打开终端"
        ));
    }
    let args = overrides
        .into_iter()
        .flat_map(|value| ["-c".to_string(), value])
        .collect();
    Ok(ProviderLaunch {
        program: "codex",
        args,
        env,
        cleanup,
    })
}

/// Claude Code on a key card: the card's variables and its `/model` menu in a temporary settings file, started
/// as `claude --settings <file>`. `drops` are the keys of the person's own settings the file blanks
/// ([`write_claude_config`]).
fn claude_terminal_launch(
    env_vars: &[(String, String)],
    provider_id: &str,
    provider_name: &str,
    drops: &SwitchDrops,
) -> Result<ProviderLaunch, String> {
    let config_file = unique_temp_path(&format!("claude_{provider_id}"), "json");
    write_claude_config(&config_file, env_vars, provider_name, drops)?;
    Ok(ProviderLaunch {
        program: "claude",
        args: vec![
            "--settings".to_string(),
            config_file.to_string_lossy().into_owned(),
        ],
        env: Vec::new(),
        cleanup: vec![config_file],
    })
}

/// The Gemini CLI variables a card may carry, each handed to this process alone.
const GEMINI_CARD_ENV: [&str; 6] = [
    "GEMINI_API_KEY",
    "GOOGLE_GEMINI_BASE_URL",
    "GEMINI_MODEL",
    "GEMINI_API_KEY_AUTH_MECHANISM",
    "GOOGLE_GENAI_API_VERSION",
    "GEMINI_CLI_CUSTOM_HEADERS",
];

/// What would send Gemini CLI elsewhere (Vertex AI, Code Assist): cleared for a card with its own key.
const GEMINI_ENV_UNSET: [&str; 4] = [
    "GOOGLE_API_KEY",
    "GOOGLE_GENAI_USE_VERTEXAI",
    "GOOGLE_GENAI_USE_GCA",
    "GOOGLE_VERTEX_BASE_URL",
];

/// What of the person's own Gemini CLI home a card's home links to: their memory file and what they added to Gemini
/// CLI (extensions, commands, skills, agents), so a card's sessions have them too. The sign-in, the settings and the
/// history stay the card's own.
const GEMINI_SHARED: [&str; 5] = ["GEMINI.md", "extensions", "commands", "skills", "agents"];

/// Gemini CLI on a key card. It runs in a home of its own (`GEMINI_CLI_HOME`, see `gemini_home_for`): Gemini CLI
/// takes the key from its environment only when its settings say to sign in with one, and the person's own
/// `~/.gemini` stays as it is. Every variable a card can set is set, empty where the card has none: Gemini CLI fills
/// one that is not set from a `.gemini/.env` above the folder (for any folder under the home, the person's own
/// `~/.gemini/.env`), which would send the card's key to that file's address and model; it reads an empty one as not
/// set. The folders trusted are the person's own (`GEMINI_CLI_TRUSTED_FOLDERS_PATH`), so a card's session neither
/// asks again nor runs a trusted folder untrusted.
fn gemini_terminal_launch(
    provider: &Provider,
    provider_id: &str,
) -> Result<ProviderLaunch, String> {
    let env_of = provider
        .settings_config
        .get("env")
        .and_then(|v| v.as_object());
    let value = |key: &str| {
        env_of
            .and_then(|env| env.get(key))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string)
    };
    let own = get_gemini_dir();
    let home = gemini_home_for(provider_id, &own, value("GEMINI_MODEL").is_some())?;
    Ok(ProviderLaunch {
        program: "gemini",
        args: Vec::new(),
        env: gemini_card_env(&value, &home),
        cleanup: Vec::new(),
    })
}

/// Gemini CLI as it is, for a card without a key: only the client's own card is that.
fn gemini_plain_launch(
    current: Option<&str>,
    provider: &Provider,
    provider_id: &str,
) -> Result<ProviderLaunch, String> {
    if current != Some(provider_id) {
        return Err(format!(
            "「{}」没有自己的 key，Gemini CLI 会用它当前生效的配置跑。先在供应商页切换到这张卡，再开会话",
            provider.name
        ));
    }
    Ok(ProviderLaunch::plain("gemini"))
}

/// The environment of a Gemini CLI session on a card with its own key: each variable a card can set, empty where the
/// card has none, the ones that would send it elsewhere empty, its home, and the person's trusted folders.
fn gemini_card_env(
    value: &dyn Fn(&str) -> Option<String>,
    home: &Path,
) -> Vec<(&'static str, Option<String>)> {
    let mut env: Vec<(&'static str, Option<String>)> = GEMINI_ENV_UNSET
        .iter()
        .map(|key| (*key, Some(String::new())))
        .collect();
    for key in GEMINI_CARD_ENV {
        env.push((key, Some(value(key).unwrap_or_default())));
    }
    env.push(("GEMINI_CLI_HOME", Some(home.to_string_lossy().into_owned())));
    env.push((
        "GEMINI_CLI_TRUSTED_FOLDERS_PATH",
        Some(
            crate::trust::gemini_trusted_folders_path()
                .to_string_lossy()
                .into_owned(),
        ),
    ));
    env
}

/// The Gemini CLI home a key card runs in, `<app data>/gemini/<card>`: the person's own Gemini CLI settings (`own`,
/// their Gemini folder, a custom one if set) copied in at each start with the sign-in set to the API key, as
/// `gemini-sub2api` does, and their memory file and additions linked in (`GEMINI_SHARED`). The card's chat history
/// stays in its home.
fn gemini_home_for(provider_id: &str, own: &Path, card_model: bool) -> Result<PathBuf, String> {
    let safe: String = provider_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let home = get_app_config_dir().join("gemini").join(safe);
    let dir = home.join(".gemini");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建 Gemini 目录失败: {e}"))?;
    let settings = gemini_key_settings(
        std::fs::read_to_string(own.join("settings.json"))
            .ok()
            .as_deref(),
        card_model,
    );
    atomic_write_private(&dir.join("settings.json"), settings.as_bytes())
        .map_err(|e| format!("写入 Gemini 设置失败: {e}"))?;
    link_gemini_shared(own, &dir);
    Ok(home)
}

/// Links the person's Gemini CLI memory file and additions into a card's home, where they exist and the card's home
/// has nothing of that name yet. A link that cannot be made is left out: the session runs without it.
fn link_gemini_shared(own: &Path, card: &Path) {
    for name in GEMINI_SHARED {
        let source = own.join(name);
        let target = card.join(name);
        if !source.exists() || target.symlink_metadata().is_ok() {
            continue;
        }
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(&source, &target);
        // A symlink needs Developer Mode or an administrator on Windows; without it a folder is linked as a
        // junction and a file as a hard link, which need neither (both stay on the same volume as the card's home)
        #[cfg(windows)]
        let linked = if source.is_dir() {
            std::os::windows::fs::symlink_dir(&source, &target)
                .or_else(|_| junction(&source, &target))
        } else {
            std::os::windows::fs::symlink_file(&source, &target)
                .or_else(|_| std::fs::hard_link(&source, &target))
        };
        if let Err(e) = linked {
            log::warn!(
                "could not link {} into a Gemini CLI card's home: {e}",
                source.display()
            );
        }
    }
}

/// A junction at `target` to the folder `source` (cmd's `mklink /J`), which a standard Windows account may make.
#[cfg(windows)]
fn junction(source: &Path, target: &Path) -> std::io::Result<()> {
    let mut mklink = std::process::Command::new("cmd");
    mklink
        .args(["/d", "/c", "mklink", "/J"])
        .arg(target)
        .arg(source)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    let made = shoal_core::process::no_window(&mut mklink).status()?;
    if made.success() {
        Ok(())
    } else {
        Err(std::io::Error::other(format!(
            "mklink /J ended with {made}"
        )))
    }
}

/// The person's Gemini CLI settings with the API key as the way to sign in; everything else kept, except the model
/// when the card names none: that one is whatever card is live in Gemini CLI's own settings, not this card's, so
/// Gemini CLI's default is used instead.
fn gemini_key_settings(own: Option<&str>, card_model: bool) -> String {
    let mut settings = own
        .and_then(|text| serde_json::from_str::<serde_json::Value>(text).ok())
        .filter(|v| v.is_object())
        .unwrap_or_else(|| serde_json::json!({}));
    if let Some(obj) = settings.as_object_mut() {
        // the older place of the same setting
        obj.remove("selectedAuthType");
        if !card_model {
            if let Some(model) = obj.get_mut("model").and_then(|m| m.as_object_mut()) {
                model.remove("name");
            }
        }
        let security = obj
            .entry("security")
            .or_insert_with(|| serde_json::json!({}));
        if !security.is_object() {
            *security = serde_json::json!({});
        }
        if let Some(security) = security.as_object_mut() {
            let auth = security
                .entry("auth")
                .or_insert_with(|| serde_json::json!({}));
            if !auth.is_object() {
                *auth = serde_json::json!({});
            }
            auth["selectedType"] = serde_json::json!("gemini-api-key");
        }
    }
    serde_json::to_string_pretty(&settings).unwrap_or_else(|_| "{}".to_string())
}

/// OpenCode on a card. The card is handed in as a config file of its own (`OPENCODE_CONFIG`, which OpenCode merges
/// over the person's own config): a card with its own address and key as the session's one provider, `shoal`; one
/// without a key under its own id, the one OpenCode keeps its sign-in under (`opencode auth login`). The file can hold
/// the key, so it is private and deleted when OpenCode ends. The card's model is named again in
/// `OPENCODE_CONFIG_CONTENT`, which OpenCode reads after a project's own `opencode.json`: a project naming a model
/// would otherwise run that one under the card's name. A card without a key or a model starts OpenCode as it is.
fn opencode_terminal_launch(
    provider: &Provider,
    provider_id: &str,
) -> Result<ProviderLaunch, String> {
    let block = &provider.settings_config;
    let keyed = block
        .pointer("/options/apiKey")
        .and_then(|v| v.as_str())
        .is_some_and(|key| !key.trim().is_empty());
    let model = block
        .get("models")
        .and_then(|m| m.as_object())
        .and_then(|m| m.keys().next().cloned());
    if !keyed && model.is_none() {
        return Ok(ProviderLaunch::plain("opencode"));
    }
    let id = if keyed {
        OPENCODE_SESSION_PROVIDER
    } else {
        provider_id
    };
    let config = opencode_session_config(id, &provider.name, block);
    let path = unique_temp_path(&format!("opencode_{provider_id}"), "json");
    atomic_write_private(&path, config.as_bytes())
        .map_err(|e| format!("写入临时 OpenCode 配置失败: {e}"))?;
    let mut env = vec![("OPENCODE_CONFIG", Some(path.to_string_lossy().into_owned()))];
    if let Some(model) = model {
        env.push((
            "OPENCODE_CONFIG_CONTENT",
            Some(serde_json::json!({ "model": format!("{id}/{model}") }).to_string()),
        ));
    }
    Ok(ProviderLaunch {
        program: "opencode",
        args: Vec::new(),
        env,
        cleanup: vec![path],
    })
}

/// The id a card with its own key has in the session's config; OpenCode names a model `<provider>/<model>`.
const OPENCODE_SESSION_PROVIDER: &str = "shoal";

/// A config file for one OpenCode session: the card as provider `id`, and its first model as the model.
fn opencode_session_config(id: &str, name: &str, block: &serde_json::Value) -> String {
    let mut provider = block.clone();
    if let Some(obj) = provider.as_object_mut() {
        obj.insert("name".to_string(), serde_json::json!(name));
    }
    let model = block
        .get("models")
        .and_then(|m| m.as_object())
        .and_then(|m| m.keys().next().cloned());
    let mut config = serde_json::json!({
        "$schema": "https://opencode.ai/config.json",
        "provider": { id: provider },
    });
    if let Some(model) = model {
        config["model"] = serde_json::json!(format!("{id}/{model}"));
    }
    serde_json::to_string_pretty(&config).unwrap_or_else(|_| "{}".to_string())
}

/// app keeps a Claude Code card's settings, its key included, for as long as the client runs and deletes them when it
/// ends; a run that did not end cleanly could not. Only files named as `unique_temp_path` names them, written as
/// `write_claude_config` writes them, by a process no longer running, are deleted.
pub fn sweep_stale_launch_files() {
    sweep_launch_files_in(&std::env::temp_dir(), process_alive);
}

fn sweep_launch_files_in(dir: &Path, alive: impl Fn(u32) -> bool) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(pid) = launch_file_pid(&name) else {
            continue;
        };
        if pid == std::process::id() || alive(pid) {
            continue;
        }
        let content = || {
            std::fs::read_to_string(entry.path())
                .ok()
                .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        };
        // Claude Code's settings carry `env`, OpenCode's session config `provider`
        let ours = name.starts_with("codex_catalog_")
            || content().is_some_and(|v| {
                v.get("env").is_some_and(|e| e.is_object())
                    || (name.starts_with("opencode_")
                        && v.get("provider").is_some_and(|p| p.is_object()))
            });
        if ours {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// The pid in a launch file's name: `claude_<provider>_<pid>_<hex>.json` or `codex_catalog_<pid>_<hex>.json`.
fn launch_file_pid(name: &str) -> Option<u32> {
    let stem = name.strip_suffix(".json")?;
    if !(stem.starts_with("claude_")
        || stem.starts_with("codex_catalog_")
        || stem.starts_with("opencode_"))
    {
        return None;
    }
    let mut parts = stem.rsplitn(3, '_');
    let tail = parts.next()?;
    let pid = parts.next()?;
    let rest = parts.next()?;
    let hex = !tail.is_empty() && tail.chars().all(|c| c.is_ascii_hexdigit());
    let digits = !pid.is_empty() && pid.chars().all(|c| c.is_ascii_digit());
    // `claude_<provider>` or `codex_catalog`: either way the rest holds an underscore
    (hex && digits && rest.contains('_'))
        .then(|| pid.parse().ok())
        .flatten()
}

#[cfg(unix)]
fn process_alive(pid: u32) -> bool {
    let Ok(pid) = i32::try_from(pid) else {
        return true;
    };
    // SAFETY: signal 0 only asks whether the process exists
    let there = unsafe { libc::kill(pid, 0) } == 0;
    there || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

/// Windows: no cheap check here, so nothing is taken for gone.
#[cfg(not(unix))]
fn process_alive(_pid: u32) -> bool {
    true
}

fn unique_temp_path(stem: &str, ext: &str) -> PathBuf {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or_default();
    std::env::temp_dir().join(format!(
        "{stem}_{}_{nanos:x}{}.{ext}",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ))
}

/// The blank workspace a session starts in when no folder is chosen: `~/Shoal/scratch`, next to the agents'
/// workspaces. One folder for all such sessions, so it is trusted once (it is the app's own and starts empty)
/// rather than a trust entry per session in the clients' settings; if trusting fails, the client asks instead.
pub fn scratch_workspace(app: &str) -> Result<PathBuf, String> {
    let dir = scratch_dir(&get_home_dir());
    std::fs::create_dir_all(&dir)
        .map_err(|e| say("makeDir", &[("path", &dir.display()), ("error", &e)]))?;
    let dir = shoal_core::real_path(&dir);
    if matches!(app, "claude" | "codex" | "gemini") {
        if let Err(e) = crate::trust::workspace(app, &dir.to_string_lossy()) {
            log::warn!("could not mark {} trusted for {app}: {e}", dir.display());
        }
    }
    Ok(dir)
}

pub fn scratch_dir(home: &Path) -> PathBuf {
    home.join("Shoal").join("scratch")
}

/// A client the app starts as this computer has it: one of the known tools, but not Claude Code or Codex, which
/// start on a card ([`provider_terminal_launch`]). The name returned is the list's own, so what is looked up is
/// never the caller's string.
pub fn harness(tool: &str) -> Result<&'static str, String> {
    VALID_TOOLS
        .iter()
        .copied()
        .find(|known| *known == tool && !matches!(*known, "claude" | "codex"))
        .ok_or_else(|| say("cannotLaunch", &[("client", &tool)]))
}

/// Its launch: the program as found, with no arguments, variables or settings of ours. Plain, as the app has no
/// hooks for these clients and cannot resume them (no `source`).
fn harness_launch(
    tool: &'static str,
    program: Option<PathBuf>,
    cwd: PathBuf,
    record: bool,
) -> Result<Launch, String> {
    let program = program.ok_or_else(|| say("cliNotFound", &[("program", &tool)]))?;
    Ok(Launch {
        app: tool.to_string(),
        title: tool_display_name(tool).to_string(),
        program: program.to_string_lossy().into_owned(),
        cwd: Some(cwd),
        plain: true,
        record,
        ..Launch::default()
    })
}

/// The launch of an installed client as it is configured on this computer: `program` is where the tool checks
/// found it ([`harness`] gives the name to look up), the folder is the one given or else the app's blank workspace.
pub fn tool_launch(
    tool: &'static str,
    program: Option<PathBuf>,
    cwd: Option<String>,
    record: bool,
) -> Result<Launch, String> {
    let cwd = match resolve_launch_cwd(cwd)? {
        Some(dir) => dir,
        None => scratch_workspace(tool)?,
    };
    harness_launch(tool, program, cwd, record)
}

/// A client's own sign-in, in a terminal of the app: Claude Code's `auth login` or Codex's `login`, as a one-off: no
/// hooks, nothing to resume. No other client is signed in from here.
pub fn sign_in_launch(app: &str) -> Result<Launch, String> {
    let args: Vec<String> = match app {
        "claude" => vec!["auth".into(), "login".into()],
        "codex" => vec!["login".into()],
        other => return Err(say("cannotLaunch", &[("client", &other)])),
    };
    Ok(Launch {
        title: format!("{app} {}", args.join(" ")),
        program: app.to_string(),
        app: app.to_string(),
        args,
        plain: true,
        ..Launch::default()
    })
}

/// The Codex session a terminal ran: its session file's folder is the terminal's, and it began while the terminal
/// ran (a minute's grace before), the closest to the terminal's start. `sessions` are Codex's sessions as its files
/// tell them: the folder, when it began, its id.
pub fn pick_codex_session<'a>(
    sessions: impl IntoIterator<Item = (&'a str, i64, &'a str)>,
    cwd: &str,
    started: i64,
    ended: Option<i64>,
) -> Option<String> {
    let same = |dir: &str| {
        let canon = |p: &str| std::fs::canonicalize(p).unwrap_or_else(|_| p.into());
        canon(dir) == canon(cwd)
    };
    sessions
        .into_iter()
        .filter(|(dir, _, _)| same(dir))
        .filter(|(_, c, _)| *c >= started - 60_000 && ended.is_none_or(|e| *c <= e))
        .min_by_key(|(_, c, _)| (c - started).abs())
        .map(|(_, _, id)| id.to_string())
}

/// The arguments that start an ended terminal's client again with its session: Claude Code with `--resume`, Codex
/// with `resume` and its session as found in its files (`codex_session`, see [`pick_codex_session`]), else Codex's
/// own picker for the folder: in a shared folder "the last session" may be another terminal's.
pub fn resume_words(
    info: &TerminalInfo,
    codex_session: Option<&str>,
) -> Result<Vec<String>, String> {
    match info.app.as_str() {
        "claude" => Ok(vec![
            "--resume".into(),
            info.session
                .clone()
                .ok_or_else(|| say("cannotResume", &[]))?,
        ]),
        "codex" => Ok([
            vec!["resume".to_string()],
            codex_session.map(str::to_string).into_iter().collect(),
        ]
        .concat()),
        _ => Err(say("cannotResume", &[])),
    }
}

/// The launch that starts an ended terminal's client again with its session, for a terminal started on a card:
/// from the same card and folder, with what the card was opened with. `codex_session` is the terminal's own
/// record of its Codex session, or the one found for it. The new terminal's recording goes on in the old one's.
pub fn resume_launch(
    db: &Database,
    info: &TerminalInfo,
    codex_session: Option<String>,
) -> Result<Launch, String> {
    if info.ended_at.is_none() {
        return Err(say("stillRunning", &[]));
    }
    let source = info
        .source
        .clone()
        .ok_or_else(|| say("cannotResume", &[]))?;
    let resume = resume_words(info, codex_session.as_deref())?;
    let LaunchSource::Provider {
        provider_id,
        skip_permissions,
        extra_args,
    } = source.clone()
    else {
        return Err(say("cannotResume", &[]));
    };
    let words = [extra_args.unwrap_or_default(), resume.join(" ")]
        .join(" ")
        .trim()
        .to_string();
    let mut launch = provider_terminal_launch(
        db,
        &info.app,
        &provider_id,
        info.cwd.clone(),
        skip_permissions,
        Some(words),
    )?;
    // a later resume starts from what the card was opened with, not from these words
    launch.source = Some(source);
    // so that the next resume needs no search
    launch.session = codex_session;
    launch.record = info.recording;
    launch.record_from = Some(info.id.clone());
    Ok(launch)
}

/// The launch that continues a session at work outside the app in a terminal of its own, as a copy of it, on the
/// client's own card: the one the session ran on, as the client reads its own configuration outside the app.
/// `words` are the arguments that make the copy (Claude Code `--resume <id> --fork-session --session-id <new>`,
/// Codex `fork <id>`).
pub fn continue_outside_launch(
    db: &Database,
    app: &str,
    words: String,
    cwd: Option<String>,
) -> Result<Launch, String> {
    if !matches!(app, "claude" | "codex") {
        return Err(say("cannotResume", &[]));
    }
    let card = card::own_source_id(db, app).map_err(|e| e.to_string())?;
    if card.is_empty() {
        return Err(say("noSource", &[("client", &app)]));
    }
    let mut launch = provider_terminal_launch(db, app, &card, cwd, false, Some(words))?;
    // a later resume starts from the card alone, not from these words
    launch.source = Some(LaunchSource::Provider {
        provider_id: card,
        skip_permissions: false,
        extra_args: None,
    });
    Ok(launch)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serial_test::serial;

    fn bare(program: &'static str) -> ProviderLaunch {
        ProviderLaunch::plain(program)
    }

    #[test]
    fn split_launch_args_groups_quoted_values_without_a_shell() {
        assert_eq!(split_launch_args("  ").unwrap(), Vec::<String>::new());
        assert_eq!(
            split_launch_args(
                "--debug --append-system-prompt \"be brief; ok\" --mcp-config 'C:\\a b\\mcp.json'\n-x=\"\""
            )
            .unwrap(),
            vec![
                "--debug",
                "--append-system-prompt",
                "be brief; ok",
                "--mcp-config",
                "C:\\a b\\mcp.json",
                "-x=",
            ]
        );
        // a quote may start inside a word, and the other kind of quote may stand inside it
        assert_eq!(
            split_launch_args("--name=\"it's\" ''").unwrap(),
            vec!["--name=it's", ""]
        );
        assert!(split_launch_args("--append-system-prompt \"oops").is_err());
        assert!(split_launch_args("\"line\nbreak\"").is_err());
        let too_many = vec!["-v"; MAX_USER_ARGS + 1].join(" ");
        assert!(split_launch_args(&too_many).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn claude_terminal_config_is_private() {
        use std::os::unix::fs::PermissionsExt;
        let launch = claude_terminal_launch(
            &[("ANTHROPIC_AUTH_TOKEN".into(), "t".into())],
            "p",
            "P",
            &Default::default(),
        )
        .unwrap();
        let file = &launch.cleanup[0];
        assert_eq!(
            std::fs::metadata(file).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(
            launch.args,
            vec![
                "--settings".to_string(),
                file.to_string_lossy().into_owned()
            ]
        );
        std::fs::remove_file(file).unwrap();
    }

    #[test]
    fn claude_terminal_config_writes_the_cards_own_model_picker() {
        let read = |env: &[(&str, &str)]| {
            let env: Vec<(String, String)> = env
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect();
            let launch =
                claude_terminal_launch(&env, "p", "DeepSeek", &Default::default()).unwrap();
            let file = &launch.cleanup[0];
            let value: serde_json::Value =
                serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap();
            std::fs::remove_file(file).unwrap();
            value["modelPicker"].clone()
        };

        // The card sets tiers itself: only those are listed, each by its alias
        let picker = read(&[
            ("ANTHROPIC_MODEL", "deepseek-v4-pro"),
            ("ANTHROPIC_DEFAULT_OPUS_MODEL", "deepseek-v4-pro[1M]"),
            ("ANTHROPIC_DEFAULT_HAIKU_MODEL", "deepseek-v4-flash"),
            ("ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME", "Flash"),
        ]);
        assert_eq!(
            picker,
            serde_json::json!({
                "replaceBuiltInOptions": true,
                "options": [
                    {
                        "model": "opus",
                        "label": "Opus · deepseek-v4-pro",
                        "description": "DeepSeek · deepseek-v4-pro · 1M",
                    },
                    {
                        "model": "haiku",
                        "label": "Haiku · Flash",
                        "description": "DeepSeek · deepseek-v4-flash",
                    },
                ],
            })
        );

        // No tier set: an empty menu, which shadows the user-level one and shows the built-in menu
        let picker = read(&[("ANTHROPIC_MODEL", "deepseek-v4-pro")]);
        assert_eq!(
            picker,
            serde_json::json!({ "replaceBuiltInOptions": false, "options": [] })
        );
    }

    #[test]
    fn claude_terminal_config_shadows_what_the_switch_clears() {
        let drops = SwitchDrops {
            env: serde_json::json!({
                "ANTHROPIC_AUTH_TOKEN": "SHOAL_WORKBENCH_PROXY",
                "ANTHROPIC_DEFAULT_OPUS_MODEL": "ccs-claude-kimi--k3[1M]",
            })
            .as_object()
            .unwrap()
            .clone(),
            top: serde_json::json!({
                "model": "ccs-claude-kimi--k3[1M]",
                "modelOverrides": { "a": "b" },
                "modelPicker": { "replaceBuiltInOptions": true, "options": [] },
            })
            .as_object()
            .unwrap()
            .clone(),
        };
        let launch = claude_terminal_launch(
            &[
                ("ANTHROPIC_API_KEY".into(), "sk".into()),
                (
                    "ANTHROPIC_DEFAULT_OPUS_MODEL".into(),
                    "deepseek-v4-pro".into(),
                ),
            ],
            "p",
            "DeepSeek",
            &drops,
        )
        .unwrap();
        let file = &launch.cleanup[0];
        let value: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap();
        std::fs::remove_file(file).unwrap();

        // What the card has is written as it is; what it lacks is written empty, shadowing the user-level value
        assert_eq!(value["env"]["ANTHROPIC_API_KEY"], "sk");
        assert_eq!(
            value["env"]["ANTHROPIC_DEFAULT_OPUS_MODEL"],
            "deepseek-v4-pro"
        );
        assert_eq!(value["env"]["ANTHROPIC_AUTH_TOKEN"], "");
        assert_eq!(value["model"], "");
        assert_eq!(value["modelOverrides"], serde_json::json!({}));
        // The menu is the card's own, not an empty object
        assert_eq!(value["modelPicker"]["options"][0]["model"], "opus");
    }

    #[test]
    fn claude_terminal_config_without_drops_writes_only_the_card() {
        let launch = claude_terminal_launch(
            &[("ANTHROPIC_MODEL".into(), "deepseek-v4-pro".into())],
            "p",
            "DeepSeek",
            &Default::default(),
        )
        .unwrap();
        let file = &launch.cleanup[0];
        let value: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap();
        std::fs::remove_file(file).unwrap();
        let keys: Vec<&String> = value.as_object().unwrap().keys().collect();
        assert_eq!(keys, ["env", "modelPicker"]);
        assert_eq!(
            value["modelPicker"],
            serde_json::json!({ "replaceBuiltInOptions": false, "options": [] })
        );
    }

    #[test]
    fn gemini_s_settings_keep_the_person_s_and_sign_in_with_the_key() {
        let own = r#"{"model":{"name":"gemini-2.5-pro"},"selectedAuthType":"oauth-personal","security":{"auth":{"selectedType":"oauth-personal"},"folderTrust":{"enabled":true}}}"#;
        let settings: serde_json::Value =
            serde_json::from_str(&gemini_key_settings(Some(own), true)).unwrap();
        assert_eq!(
            settings["security"]["auth"]["selectedType"],
            "gemini-api-key"
        );
        assert_eq!(settings["security"]["folderTrust"]["enabled"], true);
        assert_eq!(settings["model"]["name"], "gemini-2.5-pro");
        assert!(settings.get("selectedAuthType").is_none());
        // a card naming no model does not run the one live in the person's settings, which is another card's
        let own = r#"{"model":{"name":"relay-model","maxSessionTurns":40}}"#;
        let settings: serde_json::Value =
            serde_json::from_str(&gemini_key_settings(Some(own), false)).unwrap();
        assert!(settings["model"].get("name").is_none());
        assert_eq!(settings["model"]["maxSessionTurns"], 40);
        // no settings of their own, or unreadable ones: only the sign-in
        for own in [None, Some("not json"), Some("[1]")] {
            let settings: serde_json::Value =
                serde_json::from_str(&gemini_key_settings(own, true)).unwrap();
            assert_eq!(
                settings["security"]["auth"]["selectedType"],
                "gemini-api-key"
            );
        }
    }

    #[test]
    fn a_gemini_card_without_a_key_starts_gemini_as_it_is_only_while_it_is_the_live_one() {
        let provider = Provider::with_id(
            "default".into(),
            "Google".into(),
            serde_json::json!({ "env": {} }),
            None,
        );
        let launch = gemini_plain_launch(Some("default"), &provider, "default").unwrap();
        assert_eq!(launch.program, "gemini");
        assert!(launch.env.is_empty() && launch.args.is_empty());
        // another card is live: Gemini CLI would run that one under this card's name
        let Err(refused) = gemini_plain_launch(Some("relay"), &provider, "default") else {
            panic!("another card is live: the launch is refused");
        };
        assert!(refused.contains("Google"));
        assert!(gemini_plain_launch(None, &provider, "default").is_err());
    }

    #[test]
    #[serial]
    fn a_gemini_key_card_sets_every_variable_it_can_empty_where_it_has_none() {
        let _home = TestHome::new();
        let value = |key: &str| match key {
            "GEMINI_API_KEY" => Some("sk-card".to_string()),
            "GOOGLE_GEMINI_BASE_URL" => Some("https://relay.example.com".to_string()),
            _ => None,
        };
        let env = gemini_card_env(&value, Path::new("/tmp/card-home"));
        let of = |key: &str| env.iter().find(|(k, _)| *k == key).map(|(_, v)| v.clone());
        assert_eq!(of("GEMINI_API_KEY"), Some(Some("sk-card".into())));
        // not left unset: Gemini CLI would fill them from a .gemini/.env above the folder
        for key in [
            "GEMINI_MODEL",
            "GEMINI_CLI_CUSTOM_HEADERS",
            "GOOGLE_API_KEY",
            "GOOGLE_GENAI_USE_VERTEXAI",
        ] {
            assert_eq!(of(key), Some(Some(String::new())), "{key}");
        }
        assert_eq!(of("GEMINI_CLI_HOME"), Some(Some("/tmp/card-home".into())));
        assert!(of("GEMINI_CLI_TRUSTED_FOLDERS_PATH")
            .flatten()
            .is_some_and(|p| p.ends_with("trustedFolders.json")));
    }

    #[test]
    fn opencode_s_session_config_holds_the_card_as_its_one_provider_with_its_model() {
        let block = serde_json::json!({
            "npm": "@ai-sdk/openai-compatible",
            "options": { "baseURL": "https://relay.example.com/v1", "apiKey": "sk-x" },
            "models": { "glm-4.6": { "name": "glm-4.6" } }
        });
        let config: serde_json::Value =
            serde_json::from_str(&opencode_session_config("shoal", "Relay", &block)).unwrap();
        assert_eq!(config["model"], "shoal/glm-4.6");
        assert_eq!(config["provider"]["shoal"]["name"], "Relay");
        assert_eq!(
            config["provider"]["shoal"]["options"]["baseURL"],
            "https://relay.example.com/v1"
        );
        // the model again where a project's own opencode.json cannot override it
        let provider = Provider::with_id("relay".into(), "Relay".into(), block.clone(), None);
        let launch = opencode_terminal_launch(&provider, "relay").unwrap();
        let content = launch
            .env
            .iter()
            .find(|(k, _)| *k == "OPENCODE_CONFIG_CONTENT")
            .and_then(|(_, v)| v.clone())
            .unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&content).unwrap()["model"],
            "shoal/glm-4.6"
        );
        for file in &launch.cleanup {
            let _ = std::fs::remove_file(file);
        }
        // without a key, under its own id (where OpenCode keeps its sign-in), its model pinned the same way
        let own = Provider::with_id(
            "anthropic".into(),
            "Anthropic".into(),
            serde_json::json!({ "options": {}, "models": { "claude-opus-5-5": {} } }),
            None,
        );
        let launch = opencode_terminal_launch(&own, "anthropic").unwrap();
        let content = launch
            .env
            .iter()
            .find(|(k, _)| *k == "OPENCODE_CONFIG_CONTENT")
            .and_then(|(_, v)| v.clone())
            .unwrap();
        assert!(content.contains("anthropic/claude-opus-5-5"));
        for file in &launch.cleanup {
            let _ = std::fs::remove_file(file);
        }
        // neither a key nor a model: OpenCode as it is
        let bare = Provider::with_id(
            "own".into(),
            "own".into(),
            serde_json::json!({ "npm": "@ai-sdk/openai-compatible", "options": {} }),
            None,
        );
        let launch = opencode_terminal_launch(&bare, "own").unwrap();
        assert!(launch.env.is_empty() && launch.cleanup.is_empty());
    }

    #[test]
    fn stale_launch_files_of_a_gone_run_are_deleted_and_nothing_else() {
        let dir = tempfile::tempdir().unwrap();
        let write = |name: &str, text: &str| {
            std::fs::write(dir.path().join(name), text).unwrap();
        };
        let env = r#"{"env":{"ANTHROPIC_API_KEY":"sk"}}"#;
        write("claude_glm_111_5f3a0.json", env);
        write("claude_my_card_111_ab.json", env);
        write("codex_catalog_111_c0.json", "[]");
        write("claude_glm_222_5f3a0.json", env); // its run is still there
        write("claude_notes_111_zz.json", env); // not our name
        write("claude_glm_111_5f3a1.json", r#"{"theme":"dark"}"#); // not our content
        write("other_111_5f.json", env);
        let opencode = r#"{"provider":{"shoal":{"options":{"apiKey":"sk"}}}}"#;
        write("opencode_relay_card_111_9e.json", opencode);
        write("opencode_relay_111_9f.json", r#"{"theme":"dark"}"#); // not our content
        sweep_launch_files_in(dir.path(), |pid| pid == 222);
        let mut left: Vec<String> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        left.sort();
        assert_eq!(
            left,
            [
                "claude_glm_111_5f3a1.json",
                "claude_glm_222_5f3a0.json",
                "claude_notes_111_zz.json",
                "opencode_relay_111_9f.json",
                "other_111_5f.json",
            ]
        );
    }

    #[test]
    fn resolve_launch_cwd_accepts_existing_directory() {
        let resolved =
            resolve_launch_cwd(Some(std::env::temp_dir().to_string_lossy().into_owned()))
                .expect("temp dir should resolve")
                .expect("temp dir should be present");

        assert!(resolved.is_dir());
    }

    #[test]
    fn resolve_launch_cwd_rejects_missing_directory() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock should be after epoch")
            .as_nanos();
        let missing = std::env::temp_dir().join(format!("shoal-workbench-missing-{unique}"));

        let error = resolve_launch_cwd(Some(missing.to_string_lossy().into_owned()))
            .expect_err("missing directory should fail");

        assert!(error.contains("目录不存在"));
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

    #[test]
    fn a_session_without_a_folder_starts_in_one_blank_workspace() {
        let home = std::path::Path::new("/Users/me");
        assert_eq!(
            scratch_dir(home),
            std::path::Path::new("/Users/me/Shoal/scratch")
        );
    }

    #[test]
    fn only_a_known_harness_that_is_installed_is_started_and_as_it_is() {
        // not in the list, or not a name at all: refused before anything is looked up
        for tool in ["vim", "", "gemini; rm -rf ~", "Gemini"] {
            assert_eq!(
                harness(tool).unwrap_err(),
                say("cannotLaunch", &[("client", &tool)])
            );
        }
        // Claude Code and Codex start from a model source's card
        assert!(harness("claude").is_err());
        assert!(harness("codex").is_err());
        assert_eq!(harness("gemini"), Ok("gemini"));

        // known, but not on this computer
        assert_eq!(
            harness_launch("gemini", None, PathBuf::from("/work"), false).unwrap_err(),
            r#"shoal.errors.cliNotFound {"program":"gemini"}"#
        );

        let launch = harness_launch(
            "gemini",
            Some(PathBuf::from("/opt/bin/gemini")),
            PathBuf::from("/work"),
            true,
        )
        .unwrap();
        assert_eq!(
            (launch.app.as_str(), launch.title.as_str()),
            ("gemini", "Gemini CLI")
        );
        assert_eq!(launch.program, "/opt/bin/gemini");
        assert_eq!(launch.cwd.as_deref(), Some(std::path::Path::new("/work")));
        assert!(launch.plain && launch.record);
        // nothing injected, nothing to resume it by
        assert!(launch.args.is_empty() && launch.env.is_empty() && launch.cleanup.is_empty());
        assert!(launch.source.is_none());
    }

    #[test]
    fn only_claude_code_and_codex_sign_in_and_each_with_its_own_command() {
        let claude = sign_in_launch("claude").unwrap();
        assert_eq!(
            (claude.app.as_str(), claude.program.as_str()),
            ("claude", "claude")
        );
        assert_eq!(claude.args, ["auth", "login"]);
        assert_eq!(claude.title, "claude auth login");
        assert!(claude.plain && claude.source.is_none() && claude.env.is_empty());
        let codex = sign_in_launch("codex").unwrap();
        assert_eq!(codex.program, "codex");
        assert_eq!(codex.args, ["login"]);
        // another client, or a name that is none, starts nothing
        for app in ["gemini", "sh", "claude; rm -rf ~", ""] {
            assert_eq!(
                sign_in_launch(app).unwrap_err(),
                say("cannotLaunch", &[("client", &app)])
            );
        }
    }

    use crate::testing::TestHome;

    fn db() -> Database {
        Database::memory().unwrap()
    }

    fn key_card(db: &Database, app: &str, key: &str, model: Option<&str>) -> String {
        let endpoint = match app {
            "claude" | "gemini" => "https://relay.example.com",
            _ => "https://relay.example.com/v1",
        };
        card::add_source(
            db,
            card::AddSource {
                app: app.into(),
                name: "Relay".into(),
                endpoint: endpoint.into(),
                api_key: key.into(),
                model: model.map(str::to_string),
                ..Default::default()
            },
        )
        .unwrap()
    }

    fn row(db: &Database, app: &str, id: &str, settings: &str, category: Option<&str>, meta: &str) {
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO providers (id, app_type, name, settings_config, category, meta)
                 VALUES (?1, ?2, ?1, ?3, ?4, ?5)",
                rusqlite::params![id, app, settings, category, meta],
            )
            .unwrap();
    }

    fn env_of(launch: &Launch, key: &str) -> Option<Option<String>> {
        launch
            .env
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.clone())
    }

    fn clean(launch: &Launch) {
        for file in &launch.cleanup {
            let _ = std::fs::remove_file(file);
        }
    }

    #[cfg(unix)]
    fn mode(file: &Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(file).unwrap().permissions().mode() & 0o777
    }

    #[test]
    fn skip_permissions_appends_the_flag_on_every_platform() {
        let mut launch = bare("claude");
        launch.skip_permissions();
        assert_eq!(launch.args, ["--dangerously-skip-permissions"]);

        let mut launch = bare("agy");
        launch
            .args
            .push("--gemini_dir=/home/me/.shoal-workbench/agy/relay".into());
        launch.skip_permissions();
        assert_eq!(
            launch.args,
            [
                "--gemini_dir=/home/me/.shoal-workbench/agy/relay",
                "--dangerously-skip-permissions"
            ]
        );
    }

    #[test]
    fn skipping_permissions_is_each_client_s_own_flag() {
        let mut gemini = bare("gemini");
        gemini.skip_permissions();
        assert_eq!(gemini.args, ["--yolo"]);
        let mut opencode = bare("opencode");
        opencode.skip_permissions();
        assert!(opencode.args.is_empty());
    }

    #[test]
    fn user_args_follow_the_generated_args() {
        let mut launch = bare("claude");
        launch.skip_permissions();
        launch
            .append_user_args(vec!["--append-system-prompt".into(), "a & b | c".into()])
            .unwrap();
        assert_eq!(
            launch.args,
            [
                "--dangerously-skip-permissions",
                "--append-system-prompt",
                "a & b | c"
            ]
        );
    }

    #[test]
    fn codex_launch_passes_overrides_as_separate_arguments() {
        let mut launch = codex_launch(
            "Kimi",
            vec![
                "model_provider='custom'".to_string(),
                "model_providers.custom={name='K',base_url='https://k.example/v1?a=1&b=2'}"
                    .to_string(),
            ],
            vec![("SHOAL_WORKBENCH_CODEX_API_KEY", Some("sk-kimi".to_string()))],
            Vec::new(),
        )
        .unwrap();
        launch.skip_permissions();
        assert_eq!(
            launch.args,
            vec![
                "-c",
                "model_provider='custom'",
                "-c",
                "model_providers.custom={name='K',base_url='https://k.example/v1?a=1&b=2'}",
                "--dangerously-bypass-approvals-and-sandbox",
            ]
        );
        assert!(launch.args.iter().all(|arg| !arg.contains("sk-kimi")));

        let plain = codex_launch("Kimi", Vec::new(), Vec::new(), Vec::new()).unwrap();
        assert!(plain.args.is_empty());
        // more than a launch takes is refused, not cut short
        let many = vec!["a=1".to_string(); MAX_CODEX_OVERRIDES + 1];
        assert!(codex_launch("Kimi", many, Vec::new(), Vec::new()).is_err());
    }

    #[test]
    fn a_codex_session_is_the_one_its_terminal_ran() {
        let dir = tempfile::tempdir().unwrap();
        let here = dir.path().to_string_lossy().into_owned();
        let sessions = [
            ("before", here.as_str(), 1_000),
            ("elsewhere", "/other", 100_500),
            ("ours", here.as_str(), 100_800),
            ("later", here.as_str(), 900_000),
        ];
        let listed = || sessions.iter().map(|(id, dir, at)| (*dir, *at, *id));
        assert_eq!(
            pick_codex_session(listed(), &here, 100_000, Some(200_000)).as_deref(),
            Some("ours")
        );
        assert_eq!(
            pick_codex_session(listed(), "/nowhere", 100_000, None),
            None
        );
    }

    #[test]
    #[serial]
    fn the_client_s_own_card_starts_the_client_as_it_is() {
        let home = TestHome::new();
        let db = db();
        let scratch = home.path().join("Shoal").join("scratch");
        for app in card::SOURCED_CLIENTS {
            let own = card::own_source_id(&db, app).unwrap();
            let launch = provider_terminal_launch(&db, app, &own, None, false, None).unwrap();
            assert_eq!((launch.app.as_str(), launch.program.as_str()), (app, app));
            assert!(launch.args.is_empty() && launch.cleanup.is_empty(), "{app}");
            assert!(!launch.plain, "{app}: it has hooks and can be resumed");
            assert_eq!(launch.cwd.as_deref(), Some(scratch.as_path()), "{app}");
            assert_eq!(
                launch.source,
                Some(LaunchSource::Provider {
                    provider_id: own,
                    skip_permissions: false,
                    extra_args: None,
                })
            );
            if app == "codex" {
                // Codex reads the folder the app knows as Codex's, not one a shell names
                assert_eq!(
                    launch.env,
                    [(
                        "CODEX_HOME".to_string(),
                        Some(
                            home.dir
                                .path()
                                .join(".codex")
                                .to_string_lossy()
                                .into_owned()
                        )
                    )]
                );
            } else {
                assert!(launch.env.is_empty(), "{app}");
            }
        }
        // the blank workspace was trusted once, where the client keeps that
        let claude: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(home.dir.path().join(".claude.json")).unwrap(),
        )
        .unwrap();
        // under the name Claude Code gives the folder: on Windows with `/` between its parts
        let scratch = scratch.to_string_lossy();
        let key = if cfg!(windows) {
            scratch.replace('\\', "/")
        } else {
            scratch.to_string()
        };
        assert_eq!(claude["projects"][&key]["hasTrustDialogAccepted"], true);

        // the card the old app made from the client's files may hold a key it read there: it is not used
        let old = Database::memory().unwrap();
        row(
            &old,
            "claude",
            "default",
            r#"{"env":{"ANTHROPIC_BASE_URL":"https://own.example","ANTHROPIC_AUTH_TOKEN":"sk-own"}}"#,
            Some("custom"),
            "{}",
        );
        let launch = provider_terminal_launch(&old, "claude", "default", None, true, None).unwrap();
        assert_eq!(launch.args, ["--dangerously-skip-permissions"]);
        assert!(launch.env.is_empty() && launch.cleanup.is_empty());
    }

    #[test]
    #[serial]
    fn a_claude_key_card_keeps_its_key_out_of_the_commands_the_agent_runs() {
        let _home = TestHome::new();
        let db = db();
        let id = key_card(&db, "claude", "sk-card-secret", Some("relay-model"));
        let launch = provider_terminal_launch(&db, "claude", &id, None, false, None).unwrap();
        assert_eq!(env_of(&launch, CLAUDE_SCRUB_ENV), Some(Some("1".into())));
        clean(&launch);
        // Claude Code refuses it together with skipping its permission checks
        let launch = provider_terminal_launch(&db, "claude", &id, None, true, None).unwrap();
        assert_eq!(env_of(&launch, CLAUDE_SCRUB_ENV), None);
        assert_eq!(
            launch.args.last().unwrap(),
            "--dangerously-skip-permissions"
        );
        clean(&launch);
        // the client's own card has no key of ours to keep
        let own = card::own_source_id(&db, "claude").unwrap();
        let launch = provider_terminal_launch(&db, "claude", &own, None, false, None).unwrap();
        assert_eq!(env_of(&launch, CLAUDE_SCRUB_ENV), None);
    }

    #[cfg(unix)]
    #[test]
    #[serial]
    fn a_card_s_key_is_on_no_command_line_and_only_in_private_files() {
        let home = TestHome::new();
        let db = db();
        let key = "sk-card-secret-0123456789";
        let work = home.path().join("work");
        std::fs::create_dir_all(&work).unwrap();
        let folder = || Some(work.to_string_lossy().into_owned());
        let no_key_in_args = |launch: &Launch| {
            assert!(
                launch.args.iter().all(|arg| !arg.contains(key)),
                "{}: the key is in the arguments",
                launch.app
            );
        };

        // Claude Code: in its temporary settings, which it alone reads
        let id = key_card(&db, "claude", key, Some("relay-model"));
        let launch =
            provider_terminal_launch(&db, "claude", &id, folder(), false, Some("--debug".into()))
                .unwrap();
        no_key_in_args(&launch);
        assert!(launch.env.iter().all(|(_, v)| v.as_deref() != Some(key)));
        let settings = &launch.cleanup[0];
        assert_eq!(
            launch.args[..2],
            [
                "--settings".to_string(),
                settings.to_string_lossy().into_owned()
            ]
        );
        assert_eq!(launch.args[2], "--debug");
        assert_eq!(mode(settings), 0o600);
        let written: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(settings).unwrap()).unwrap();
        assert_eq!(written["env"]["ANTHROPIC_AUTH_TOKEN"], key);
        assert_eq!(
            written["env"]["ANTHROPIC_BASE_URL"],
            "https://relay.example.com"
        );
        clean(&launch);

        // Codex: in a variable its own provider table names
        let id = key_card(&db, "codex", key, Some("gpt-5-codex"));
        let launch = provider_terminal_launch(&db, "codex", &id, folder(), false, None).unwrap();
        no_key_in_args(&launch);
        assert_eq!(
            env_of(&launch, "SHOAL_WORKBENCH_CODEX_API_KEY"),
            Some(Some(key.into()))
        );
        assert!(launch
            .args
            .iter()
            .any(|arg| arg.starts_with("model_providers.custom=")
                && arg.contains("env_key='SHOAL_WORKBENCH_CODEX_API_KEY'")));
        assert!(launch.args.contains(&"model='gpt-5-codex'".to_string()));
        assert!(launch.cleanup.is_empty());

        // Gemini CLI: in its environment, with a home of the card's own
        let id = key_card(&db, "gemini", key, None);
        let launch = provider_terminal_launch(&db, "gemini", &id, folder(), true, None).unwrap();
        no_key_in_args(&launch);
        assert_eq!(launch.args, ["--yolo"]);
        assert_eq!(env_of(&launch, "GEMINI_API_KEY"), Some(Some(key.into())));
        let card_home = home
            .dir
            .path()
            .join(".shoal-workbench")
            .join("gemini")
            .join(&id);
        assert_eq!(
            env_of(&launch, "GEMINI_CLI_HOME"),
            Some(Some(card_home.to_string_lossy().into_owned()))
        );
        assert_eq!(
            mode(&card_home.join(".gemini").join("settings.json")),
            0o600
        );

        // OpenCode: in its temporary config
        let id = key_card(&db, "opencode", key, Some("glm-4.6"));
        let launch = provider_terminal_launch(&db, "opencode", &id, folder(), true, None).unwrap();
        no_key_in_args(&launch);
        assert!(
            launch.args.is_empty(),
            "OpenCode has no flag to skip its checks"
        );
        let config = &launch.cleanup[0];
        assert_eq!(
            env_of(&launch, "OPENCODE_CONFIG"),
            Some(Some(config.to_string_lossy().into_owned()))
        );
        assert!(!env_of(&launch, "OPENCODE_CONFIG_CONTENT")
            .flatten()
            .unwrap()
            .contains(key));
        assert_eq!(mode(config), 0o600);
        assert!(std::fs::read_to_string(config).unwrap().contains(key));
        clean(&launch);

        // nothing of the clients' own configuration was written
        for own in [
            ".claude.json",
            ".claude/settings.json",
            ".codex/config.toml",
            ".codex/auth.json",
            ".gemini/settings.json",
            ".gemini/.env",
            ".config/opencode/opencode.json",
        ] {
            assert!(!home.dir.path().join(own).exists(), "{own}");
        }
    }

    #[test]
    #[serial]
    fn a_card_that_cannot_start_here_is_refused() {
        let _home = TestHome::new();
        let db = db();
        let relay =
            r#"{"env":{"ANTHROPIC_BASE_URL":"https://r.example","ANTHROPIC_AUTH_TOKEN":"sk"}}"#;
        // what only the old app's router ran
        row(
            &db,
            "claude",
            "chat",
            relay,
            None,
            r#"{"apiFormat":"openai_chat"}"#,
        );
        let refused =
            provider_terminal_launch(&db, "claude", "chat", None, false, None).unwrap_err();
        assert!(refused.contains("local router"), "{refused}");
        // an account the old app managed
        row(
            &db,
            "claude",
            "max",
            r#"{"env":{}}"#,
            Some("official"),
            r#"{"authBinding":{"source":"managed_account","authProvider":"claude_official","accountId":"a1"}}"#,
        );
        assert!(provider_terminal_launch(&db, "claude", "max", None, false, None).is_err());
        // Codex says why, as before
        let codex = "model_provider = \"x\"\nmodel = \"m\"\n\n[model_providers.x]\nname = \"X\"\nbase_url = \"https://x.example/v1\"\nwire_api = \"chat\"\n";
        row(
            &db,
            "codex",
            "chat",
            &serde_json::json!({ "auth": { "OPENAI_API_KEY": "sk" }, "config": codex }).to_string(),
            None,
            "{}",
        );
        let refused =
            provider_terminal_launch(&db, "codex", "chat", None, false, None).unwrap_err();
        assert!(refused.contains("local router"), "{refused}");
        row(
            &db,
            "codex",
            "model-only",
            r#"{"auth":{},"config":"model = \"m\"\n"}"#,
            None,
            "{}",
        );
        let refused =
            provider_terminal_launch(&db, "codex", "model-only", None, false, None).unwrap_err();
        assert!(refused.contains("Codex's own sign-in"), "{refused}");
        // Gemini CLI without a key of the card's own would run whatever its own settings hold
        row(&db, "gemini", "keyless", r#"{"env":{}}"#, None, "{}");
        let refused =
            provider_terminal_launch(&db, "gemini", "keyless", None, false, None).unwrap_err();
        assert!(refused.contains("keyless"), "{refused}");
        // no such card, no such client, a client that starts only as it is, arguments that cannot be split
        assert!(provider_terminal_launch(&db, "claude", "nobody", None, false, None).is_err());
        assert!(provider_terminal_launch(&db, "vim", "default", None, false, None).is_err());
        assert_eq!(
            provider_terminal_launch(&db, "grokbuild", "default", None, false, None).unwrap_err(),
            "提供商 default 不存在"
        );
        let own = card::own_source_id(&db, "claude").unwrap();
        assert!(
            provider_terminal_launch(&db, "claude", &own, None, false, Some("\"open".into()))
                .is_err()
        );
    }

    #[test]
    #[serial]
    fn an_ended_terminal_starts_again_on_its_card_with_its_session() {
        let home = TestHome::new();
        let db = db();
        let folder = home.path().join("work");
        std::fs::create_dir_all(&folder).unwrap();
        let own = card::own_source_id(&db, "claude").unwrap();
        let source = LaunchSource::Provider {
            provider_id: own.clone(),
            skip_permissions: true,
            extra_args: Some("--debug".into()),
        };
        let ended = TerminalInfo {
            id: "t1".into(),
            app: "claude".into(),
            cwd: Some(folder.to_string_lossy().into_owned()),
            started_at: 1_000,
            ended_at: Some(2_000),
            session: Some("0199-abc".into()),
            source: Some(source.clone()),
            recording: true,
            ..TerminalInfo::default()
        };
        let launch = resume_launch(&db, &ended, None).unwrap();
        assert_eq!(
            launch.args,
            [
                "--dangerously-skip-permissions",
                "--debug",
                "--resume",
                "0199-abc"
            ]
        );
        // the folder as a launch names it: on Windows without the `\\?\` the test's home has
        #[cfg(target_os = "windows")]
        let folder = windows_shell_compatible_path(&folder);
        assert_eq!(launch.cwd.as_deref(), Some(folder.as_path()));
        // a later resume starts from what the card was opened with, and the recording goes on
        assert_eq!(launch.source, Some(source.clone()));
        assert!(launch.record);
        assert_eq!(launch.record_from.as_deref(), Some("t1"));

        // Codex: its session as found in its files, else its own picker for the folder
        let own = card::own_source_id(&db, "codex").unwrap();
        let codex = TerminalInfo {
            app: "codex".into(),
            session: None,
            source: Some(LaunchSource::Provider {
                provider_id: own,
                skip_permissions: false,
                extra_args: None,
            }),
            recording: false,
            ..ended.clone()
        };
        let launch = resume_launch(&db, &codex, Some("019a-x".into())).unwrap();
        assert_eq!(launch.args, ["resume", "019a-x"]);
        assert_eq!(launch.session.as_deref(), Some("019a-x"));
        assert_eq!(resume_launch(&db, &codex, None).unwrap().args, ["resume"]);

        // refused: still running, nothing it came from, a session that is not known, a client that cannot
        let running = TerminalInfo {
            ended_at: None,
            ..ended.clone()
        };
        assert_eq!(
            resume_launch(&db, &running, None).unwrap_err(),
            "shoal.errors.stillRunning"
        );
        for broken in [
            TerminalInfo {
                source: None,
                ..ended.clone()
            },
            TerminalInfo {
                session: None,
                ..ended.clone()
            },
            TerminalInfo {
                app: "gemini".into(),
                ..ended.clone()
            },
            TerminalInfo {
                source: Some(LaunchSource::Agent {
                    login: "bo-claude".into(),
                    job: None,
                }),
                ..ended.clone()
            },
        ] {
            assert_eq!(
                resume_launch(&db, &broken, None).unwrap_err(),
                "shoal.errors.cannotResume"
            );
        }
    }

    #[test]
    #[serial]
    fn a_session_from_outside_goes_on_as_a_copy_on_the_client_s_own_card() {
        let _home = TestHome::new();
        let db = db();
        let words = "--resume abc-1 --fork-session --session-id new-2".to_string();
        let launch = continue_outside_launch(&db, "claude", words, None).unwrap();
        assert_eq!(
            launch.args,
            [
                "--resume",
                "abc-1",
                "--fork-session",
                "--session-id",
                "new-2"
            ]
        );
        // a later resume starts from the card alone, not from these words
        assert_eq!(
            launch.source,
            Some(LaunchSource::Provider {
                provider_id: card::own_source_id(&db, "claude").unwrap(),
                skip_permissions: false,
                extra_args: None,
            })
        );
        let launch = continue_outside_launch(&db, "codex", "fork 019a-x".into(), None).unwrap();
        assert_eq!(launch.args, ["fork", "019a-x"]);
        assert_eq!(
            continue_outside_launch(&db, "gemini", "x".into(), None).unwrap_err(),
            "shoal.errors.cannotResume"
        );
    }
}
