//! What the new-session page asks about the harnesses on this computer: how Claude Code and Codex are signed in, as
//! they say themselves; which provider variables the environment of a launch already sets; and how any other
//! installed harness is started as it is configured here.

use serde::Serialize;
use serde_json::Value;
use shoal_core::say;
use shoal_core::terminal::Launch;
use std::path::PathBuf;

/// A client's sign-in as the client says it: no account, no token.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientStatus {
    /// `claude` or `codex`
    pub app: String,
    /// `None`: could not tell (not installed, no answer, an answer that says neither)
    pub signed_in: Option<bool>,
    pub method: Option<SignInMethod>,
    /// As the client names it: `max`, `pro`…
    pub plan: Option<String>,
    /// When the login expires, in milliseconds since the epoch, when the client says
    pub expires_at: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SignInMethod {
    Subscription,
    ApiKey,
    Other,
}

/// Claude Code's `auth status`: JSON, any key of which may be missing.
fn claude_status(out: &str) -> ClientStatus {
    let json: Value = serde_json::from_str(out.trim()).unwrap_or(Value::Null);
    let text = |key: &str| {
        json.get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
    };
    ClientStatus {
        app: "claude".into(),
        signed_in: json.get("loggedIn").and_then(Value::as_bool),
        method: text("authMethod").and_then(|method| match method {
            "none" => None,
            "claude.ai" => Some(SignInMethod::Subscription),
            // `api_key`, `api_key_helper`
            method if method.contains("api_key") => Some(SignInMethod::ApiKey),
            _ => Some(SignInMethod::Other),
        }),
        plan: text("subscriptionType")
            .or(text("planTier"))
            .map(str::to_string),
        // an RFC 3339 time (2.1.322), or milliseconds should it ever be a number
        expires_at: json.get("loginExpiresAt").and_then(|at| {
            at.as_i64().or_else(|| {
                chrono::DateTime::parse_from_rfc3339(at.as_str()?.trim())
                    .ok()
                    .map(|time| time.timestamp_millis())
            })
        }),
    }
}

/// Codex's `login status`: one line, "Logged in using ChatGPT", "Logged in using an API key - sk-…" or "Not logged
/// in", and success only when logged in, which decides when the line is none of these. It names no plan.
fn codex_status(said: &str, success: bool) -> ClientStatus {
    let said = said.to_ascii_lowercase();
    let signed_in = !said.contains("not logged in") && (said.contains("logged in") || success);
    ClientStatus {
        app: "codex".into(),
        signed_in: Some(signed_in),
        method: signed_in.then(|| {
            if said.contains("chatgpt") {
                SignInMethod::Subscription
            } else if said.contains("api key") {
                SignInMethod::ApiKey
            } else {
                SignInMethod::Other
            }
        }),
        ..ClientStatus::default()
    }
}

/// Runs a client's own status command (`claude auth status`, `codex login status`) from the environment a launch
/// starts from: whether it exited with success, and what it printed (stdout, stderr). `None` when the client is not
/// installed or does not answer in ten seconds. What it printed is never logged: it names the account, and Codex's
/// line the end of an API key.
fn ask(app: &str, env: &[(String, String)]) -> Option<(bool, String, String)> {
    use std::io::Read;
    use std::process::{Command, Stdio};
    let args: &[&str] = match app {
        "claude" => &["auth", "status"],
        "codex" => &["login", "status"],
        _ => return None,
    };
    let path = env.iter().find(|(k, _)| k.eq_ignore_ascii_case("PATH"))?;
    let program = shoal_core::terminal::find_program(app, Some(std::ffi::OsStr::new(&path.1)))?;
    let inherited: Vec<String> = std::env::vars().map(|(k, _)| k).collect();
    let mut command = Command::new(program);
    command
        .args(args)
        .env_clear()
        .envs(shoal_core::terminal::child_env(
            env.to_vec(),
            &inherited,
            &[],
        ))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // an npm launcher on Windows is cmd with Node.js behind it: one that does not answer is ended with what it started
    let mut asked =
        shoal_core::process::Owned::new(shoal_core::process::no_window(&mut command).spawn().ok()?);
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    let status = loop {
        match asked.child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(50))
            }
            _ => {
                // ended and reaped, so it leaves no zombie behind
                asked.stop();
                return None;
            }
        }
    };
    // read once it has exited: an answer is a few lines, far less than a pipe holds
    let (mut out, mut err) = (String::new(), String::new());
    asked.child.stdout.as_mut()?.read_to_string(&mut out).ok()?;
    asked.child.stderr.as_mut()?.read_to_string(&mut err).ok()?;
    Some((status.success(), out, err))
}

fn client_status(app: &str, env: &[(String, String)]) -> ClientStatus {
    match (app, ask(app, env)) {
        ("claude", Some((_, out, _))) => claude_status(&out),
        // Codex says it on stderr
        ("codex", Some((success, out, err))) => codex_status(&format!("{out}\n{err}"), success),
        _ => ClientStatus {
            app: app.to_string(),
            ..ClientStatus::default()
        },
    }
}

/// How Claude Code and Codex are signed in, as they say themselves.
pub async fn shoal_client_status() -> Result<Vec<ClientStatus>, String> {
    tokio::task::spawn_blocking(|| {
        let env = &shoal_base::env::launch_base_env();
        // each waits on its own client (up to ten seconds): together, not one after the other
        std::thread::scope(|scope| {
            ["claude", "codex"]
                .map(|app| (app, scope.spawn(move || client_status(app, env))))
                .into_iter()
                .map(|(app, asked)| {
                    asked.join().unwrap_or_else(|_| ClientStatus {
                        app: app.to_string(),
                        ..ClientStatus::default()
                    })
                })
                .collect()
        })
    })
    .await
    .map_err(|e| e.to_string())
}

/// The provider variables Claude Code and Codex read on their own.
const PROVIDER_ENV_KEYS: [&str; 5] = [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
];

/// Which of them an environment sets to something: their names, never their values.
fn env_keys(env: &[(String, String)]) -> Vec<String> {
    PROVIDER_ENV_KEYS
        .iter()
        .filter(|key| {
            env.iter().any(|(name, value)| {
                shoal_core::terminal::same_name(name, key) && !value.trim().is_empty()
            })
        })
        .map(|key| key.to_string())
        .collect()
}

/// Which provider variables are set in the environment a launch starts from (`launch_base_env`): a client started
/// from the workbench reads them unless its card says otherwise.
pub async fn shoal_env_keys() -> Result<Vec<String>, String> {
    tokio::task::spawn_blocking(|| env_keys(&shoal_base::env::launch_base_env()))
        .await
        .map_err(|e| e.to_string())
}

/// A harness the workbench starts as this computer has it: one of the known tools, but not Claude Code or Codex,
/// which start from a model source's card (`open_provider_terminal_in_app`). The name returned is the list's own,
/// so what is looked up in a shell is never the caller's string.
pub fn harness(tool: &str) -> Result<&'static str, String> {
    shoal_base::app_config::VALID_TOOLS
        .iter()
        .copied()
        .find(|known| *known == tool && !matches!(*known, "claude" | "codex"))
        .ok_or_else(|| say("cannotLaunch", &[("client", &tool)]))
}

/// Its launch: the program as found, with no arguments, variables or settings of ours. Plain, as the workbench has
/// no hooks for these clients and cannot resume them (no `source`).
pub fn harness_launch(
    tool: &'static str,
    program: Option<PathBuf>,
    cwd: PathBuf,
    record: bool,
) -> Result<Launch, String> {
    let program = program.ok_or_else(|| say("cliNotFound", &[("program", &tool)]))?;
    Ok(Launch {
        app: tool.to_string(),
        title: shoal_base::app_config::tool_display_name(tool).to_string(),
        program: program.to_string_lossy().into_owned(),
        cwd: Some(cwd),
        plain: true,
        record,
        ..Launch::default()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_says_how_it_is_signed_in_and_any_key_may_be_missing() {
        let full = claude_status(
            r#"{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty",
                "email":"someone@example.com","orgName":"Example","subscriptionType":"max",
                "planTier":"max_20x","loginExpiresAt":"2027-01-02T03:04:05.678Z"}"#,
        );
        assert_eq!(
            full,
            ClientStatus {
                app: "claude".into(),
                signed_in: Some(true),
                method: Some(SignInMethod::Subscription),
                plan: Some("max".into()),
                expires_at: Some(1_798_859_045_678),
            }
        );
        // only what the page needs leaves: no account, no organisation
        let sent = serde_json::to_string(&full).unwrap();
        assert_eq!(
            sent,
            r#"{"app":"claude","signedIn":true,"method":"subscription","plan":"max","expiresAt":1798859045678}"#
        );

        // an API key: no plan, no expiry
        let key = claude_status(r#"{"loggedIn":true,"authMethod":"api_key"}"#);
        assert_eq!(key.method, Some(SignInMethod::ApiKey));
        assert_eq!((key.plan, key.expires_at), (None, None));
        assert_eq!(
            claude_status(r#"{"loggedIn":true,"authMethod":"api_key_helper"}"#).method,
            Some(SignInMethod::ApiKey)
        );
        // a way of signing in this does not know
        assert_eq!(
            claude_status(r#"{"loggedIn":true,"authMethod":"oauth_token"}"#).method,
            Some(SignInMethod::Other)
        );
        // the tier when the plan's name is missing; a time that is a number, or not a time
        let tier = claude_status(r#"{"loggedIn":true,"planTier":"pro","loginExpiresAt":1700}"#);
        assert_eq!(
            (tier.method, tier.plan.as_deref(), tier.expires_at),
            (None, Some("pro"), Some(1700))
        );
        assert_eq!(
            claude_status(r#"{"loggedIn":true,"loginExpiresAt":"soon"}"#).expires_at,
            None
        );

        // signed out
        let out = claude_status(r#"{"loggedIn":false,"authMethod":"none"}"#);
        assert_eq!((out.signed_in, out.method), (Some(false), None));
        // no `loggedIn`, values of the wrong kind, no JSON at all: could not tell
        for unknown in [
            r#"{"authMethod":"claude.ai"}"#,
            r#"{"loggedIn":"yes","subscriptionType":7}"#,
            "Not logged in",
            "",
        ] {
            let status = claude_status(unknown);
            assert_eq!(status.signed_in, None, "{unknown}");
            assert_eq!(status.plan, None, "{unknown}");
        }
    }

    #[test]
    fn codex_s_line_says_whether_and_how_it_is_signed_in() {
        let status = |said: &str, success: bool| {
            let status = codex_status(said, success);
            assert_eq!((status.plan, status.expires_at), (None, None));
            (status.signed_in, status.method)
        };
        assert_eq!(
            status("\nLogged in using ChatGPT\n", true),
            (Some(true), Some(SignInMethod::Subscription))
        );
        assert_eq!(
            status("Logged in using an API key - sk-proj-***ABCD", true),
            (Some(true), Some(SignInMethod::ApiKey))
        );
        assert_eq!(status("Not logged in", false), (Some(false), None));
        // a line this does not know: its exit code decides
        assert_eq!(
            status("Signed in with a device code", true),
            (Some(true), Some(SignInMethod::Other))
        );
        assert_eq!(
            status("Error checking login status: boom", false),
            (Some(false), None)
        );
        // the key's end never leaves
        let sent = serde_json::to_string(&codex_status(
            "Logged in using an API key - sk-***ABCD",
            true,
        ))
        .unwrap();
        assert_eq!(
            sent,
            r#"{"app":"codex","signedIn":true,"method":"apiKey","plan":null,"expiresAt":null}"#
        );
    }

    /// Stand-ins for the clients in a folder of their own: nothing of the real ones is run or read.
    #[cfg(unix)]
    #[test]
    fn a_client_is_asked_with_its_own_command_and_heard_on_either_stream() {
        let dir = tempfile::tempdir().unwrap();
        let client = |name: &str, script: &str| {
            shoal_core::terminal::testing::executable(&dir.path().join(name), script)
        };
        let env = vec![(
            "PATH".to_string(),
            dir.path().to_string_lossy().into_owned(),
        )];

        // not installed: could not tell
        assert_eq!(client_status("claude", &env).signed_in, None);
        assert_eq!(client_status("codex", &env).signed_in, None);

        client(
            "claude",
            r#"[ "$1 $2" = "auth status" ] || exit 2
echo '{"loggedIn":false,"authMethod":"none"}'; echo 'a warning' >&2; exit 1"#,
        );
        client(
            "codex",
            r#"[ "$1 $2" = "login status" ] || exit 2
echo 'Logged in using ChatGPT' >&2"#,
        );
        assert_eq!(client_status("claude", &env).signed_in, Some(false));
        let codex = client_status("codex", &env);
        assert_eq!(
            (codex.signed_in, codex.method),
            (Some(true), Some(SignInMethod::Subscription))
        );
        // only these two are asked
        assert_eq!(
            client_status("sh", &env),
            ClientStatus {
                app: "sh".into(),
                ..ClientStatus::default()
            }
        );
    }

    #[test]
    fn env_keys_are_the_provider_variables_that_are_set_by_name_only() {
        let env: Vec<(String, String)> = [
            ("PATH", "/usr/bin"),
            ("OPENAI_API_KEY", "sk-secret"),
            ("ANTHROPIC_BASE_URL", "https://relay.example"),
            ("ANTHROPIC_API_KEY", ""),
            ("ANTHROPIC_AUTH_TOKEN", "  "),
            ("ANTHROPIC_MODEL", "some-model"),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
        // in the list's order; an empty one is not set; no other variable, no value
        assert_eq!(env_keys(&env), ["ANTHROPIC_BASE_URL", "OPENAI_API_KEY"]);
        assert!(env_keys(&[]).is_empty());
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
}
