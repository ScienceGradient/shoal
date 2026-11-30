//! Where DeepSeek Harness keeps its files.
use shoal_base::config::get_home_dir;
use std::path::PathBuf;

/// `DSH_HOME`, else `~/.dsh`.
pub fn data_dir() -> PathBuf {
    std::env::var_os("DSH_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| get_home_dir().join(".dsh"))
}
