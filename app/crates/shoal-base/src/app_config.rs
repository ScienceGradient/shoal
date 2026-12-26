use serde::{Deserialize, Serialize};
use std::str::FromStr;

use crate::error::AppError;

/// A coding client the app knows: its id here, the name people read, the program it runs as, and its id in the
/// `shoal` command where that knows it too.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AppType {
    Claude,
    Codex,
    Gemini,
    GrokBuild,
    OpenCode,
    OpenClaw,
    Hermes,
    Pi,
    Mcode,
    Kimi,
    Dsh,
    Agy,
    Omp,
    Copilot,
    #[serde(rename = "qwen-code", alias = "qwen")]
    QwenCode,
    Cursor,
}

/// The programs of every known client, in the order the app lists them (see [`AppType::program`]).
pub const VALID_TOOLS: [&str; 16] = [
    "claude",
    "codex",
    "gemini",
    "grok",
    "opencode",
    "openclaw",
    "hermes",
    "pi",
    "mcode",
    "kimi",
    "dsh",
    "agy",
    "omp",
    "copilot",
    "qwen",
    "cursor-agent",
];

impl AppType {
    pub fn as_str(&self) -> &'static str {
        match self {
            AppType::Claude => "claude",
            AppType::Codex => "codex",
            AppType::Gemini => "gemini",
            AppType::GrokBuild => "grokbuild",
            AppType::OpenCode => "opencode",
            AppType::OpenClaw => "openclaw",
            AppType::Hermes => "hermes",
            AppType::Pi => "pi",
            AppType::Mcode => "mcode",
            AppType::Kimi => "kimi",
            AppType::Dsh => "dsh",
            AppType::Agy => "agy",
            AppType::Omp => "omp",
            AppType::Copilot => "copilot",
            AppType::QwenCode => "qwen-code",
            AppType::Cursor => "cursor",
        }
    }

    /// The name people read.
    pub fn display_name(&self) -> &'static str {
        match self {
            AppType::Claude => "Claude Code",
            AppType::Codex => "Codex",
            AppType::Gemini => "Gemini CLI",
            AppType::GrokBuild => "Grok Build",
            AppType::OpenCode => "OpenCode",
            AppType::OpenClaw => "OpenClaw",
            AppType::Hermes => "Hermes",
            AppType::Pi => "Pi",
            AppType::Mcode => "MiniMax Code",
            AppType::Kimi => "Kimi Code",
            AppType::Dsh => "DeepSeek Harness",
            AppType::Agy => "Antigravity CLI",
            AppType::Omp => "Oh My Pi",
            AppType::Copilot => "Copilot CLI",
            AppType::QwenCode => "Qwen Code",
            AppType::Cursor => "Cursor",
        }
    }

    /// The program's name on PATH, which is also the name the tool checks and the launches know it by.
    pub fn program(&self) -> &'static str {
        match self {
            AppType::GrokBuild => "grok",
            AppType::QwenCode => "qwen",
            AppType::Cursor => "cursor-agent",
            other => other.as_str(),
        }
    }

    pub fn from_program(program: &str) -> Option<AppType> {
        AppType::all().find(|app| app.program() == program)
    }

    /// The client's id in the `shoal` command (`cli/src/clients.js`), for the clients it knows.
    pub fn shoal_id(&self) -> Option<&'static str> {
        match self {
            AppType::Claude => Some("claude-code"),
            AppType::Codex => Some("codex"),
            AppType::Gemini => Some("gemini-cli"),
            AppType::OpenCode => Some("opencode"),
            AppType::Agy => Some("antigravity"),
            AppType::Copilot => Some("copilot"),
            AppType::QwenCode => Some("qwen-code"),
            AppType::Cursor => Some("cursor"),
            _ => None,
        }
    }

    pub fn from_shoal_id(id: &str) -> Option<AppType> {
        AppType::all().find(|app| app.shoal_id() == Some(id))
    }

    /// Return an iterator over all app types
    pub fn all() -> impl Iterator<Item = AppType> {
        [
            AppType::Claude,
            AppType::Codex,
            AppType::Gemini,
            AppType::GrokBuild,
            AppType::OpenCode,
            AppType::OpenClaw,
            AppType::Hermes,
            AppType::Pi,
            AppType::Mcode,
            AppType::Kimi,
            AppType::Dsh,
            AppType::Agy,
            AppType::Omp,
            AppType::Copilot,
            AppType::QwenCode,
            AppType::Cursor,
        ]
        .into_iter()
    }
}

/// The name people read for a program in [`VALID_TOOLS`].
pub fn tool_display_name(tool: &str) -> &'static str {
    AppType::from_program(tool).map_or("Unknown", |app| app.display_name())
}

impl FromStr for AppType {
    type Err = AppError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        let normalized = s.trim().to_lowercase();
        match normalized.as_str() {
            "claude" => Ok(AppType::Claude),
            "codex" => Ok(AppType::Codex),
            "gemini" => Ok(AppType::Gemini),
            "grokbuild" | "grok-build" | "grok_build" | "grok" => Ok(AppType::GrokBuild),
            "opencode" => Ok(AppType::OpenCode),
            "openclaw" => Ok(AppType::OpenClaw),
            "hermes" => Ok(AppType::Hermes),
            "pi" => Ok(AppType::Pi),
            "mcode" => Ok(AppType::Mcode),
            "kimi" | "kimi-code" => Ok(AppType::Kimi),
            "dsh" | "deepseek-harness" => Ok(AppType::Dsh),
            "agy" | "antigravity" | "antigravity-cli" => Ok(AppType::Agy),
            "omp" | "oh-my-pi" | "oh_my_pi" | "ohmypi" => Ok(AppType::Omp),
            "copilot" => Ok(AppType::Copilot),
            "qwen-code" | "qwen_code" | "qwen" => Ok(AppType::QwenCode),
            "cursor" | "cursor-agent" => Ok(AppType::Cursor),
            other => Err(AppError::localized(
                "unsupported_app",
                format!("不支持的应用标识: '{other}'。可选值: claude, codex, gemini, grokbuild, opencode, openclaw, hermes, pi, mcode, kimi, dsh, agy, omp, copilot, qwen-code, cursor。"),
                format!("Unsupported app id: '{other}'. Allowed: claude, codex, gemini, grokbuild, opencode, openclaw, hermes, pi, mcode, kimi, dsh, agy, omp, copilot, qwen-code, cursor."),
            )),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_client_reads_back_from_its_id_its_program_and_its_json() {
        assert_eq!(AppType::all().count(), VALID_TOOLS.len());
        for (app, tool) in AppType::all().zip(VALID_TOOLS) {
            assert_eq!(app.program(), tool);
            assert_eq!(AppType::from_program(tool).as_ref(), Some(&app));
            assert_eq!(app.as_str().parse::<AppType>().unwrap(), app);
            assert_eq!(
                serde_json::to_value(&app).unwrap(),
                serde_json::json!(app.as_str())
            );
            assert_eq!(
                serde_json::from_value::<AppType>(serde_json::json!(app.as_str())).unwrap(),
                app
            );
            assert_eq!(tool_display_name(tool), app.display_name());
        }
        assert_eq!(tool_display_name("grok"), "Grok Build");
        assert_eq!(tool_display_name("vim"), "Unknown");
        assert!("claude-desktop".parse::<AppType>().is_err());
    }

    #[test]
    fn the_shoal_command_s_ids_go_both_ways() {
        // cli/src/clients.js: id and program
        let known = [
            ("claude-code", "claude"),
            ("codex", "codex"),
            ("copilot", "copilot"),
            ("gemini-cli", "gemini"),
            ("opencode", "opencode"),
            ("qwen-code", "qwen"),
            ("cursor", "cursor-agent"),
            ("antigravity", "agy"),
        ];
        for (id, program) in known {
            let app = AppType::from_shoal_id(id).unwrap_or_else(|| panic!("{id} is known"));
            assert_eq!(app.shoal_id(), Some(id));
            assert_eq!(app.program(), program);
        }
        assert_eq!(
            AppType::all()
                .filter(|app| app.shoal_id().is_some())
                .count(),
            known.len()
        );
        assert_eq!(AppType::Hermes.shoal_id(), None);
        assert_eq!(AppType::from_shoal_id("claude"), None);
    }
}
