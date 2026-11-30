//! Where Antigravity keeps its files, and the words that resume one of its conversations.
use shoal_base::config::{get_app_config_dir, get_home_dir};
use std::path::{Path, PathBuf};

/// `~/.gemini/antigravity-cli`
pub fn agy_dir() -> PathBuf {
    get_home_dir().join(".gemini").join("antigravity-cli")
}

/// The folder above each key source's private `--gemini_dir`.
pub fn key_profiles_root() -> PathBuf {
    get_app_config_dir().join("agy")
}

/// The command that resumes a conversation. One of a key source lives in a private folder, so the same
/// `--gemini_dir` goes with it; the key itself never does, as the command is shown and copied.
pub fn resume_command(gemini_dir: Option<&Path>, conversation: &str) -> String {
    match gemini_dir {
        Some(dir) => format!(
            "agy {} --conversation={conversation}",
            shell_word(&format!("--gemini_dir={}", dir.to_string_lossy()))
        ),
        None => format!("agy --conversation={conversation}"),
    }
}

/// One word for a shell: as it is when it holds only safe characters, else in single quotes.
fn shell_word(value: &str) -> String {
    let plain = !value.is_empty()
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/' | ':' | '='));
    if plain {
        value.to_string()
    } else {
        format!("'{}'", value.replace('\'', r"'\''"))
    }
}
