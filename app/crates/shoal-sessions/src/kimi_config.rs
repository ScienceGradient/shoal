//! Where Kimi Code keeps its files.
use shoal_base::config::get_home_dir;
use std::path::PathBuf;

/// `KIMI_CODE_HOME`, else `~/.kimi-code`.
pub fn data_dir() -> PathBuf {
    std::env::var_os("KIMI_CODE_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| get_home_dir().join(".kimi-code"))
}
