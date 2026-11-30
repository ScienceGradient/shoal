//! Where OpenCode keeps its database.
use shoal_base::config::get_home_dir;
use std::path::PathBuf;

/// OpenCode's SQLite database: `OPENCODE_DB` (a relative one is under the data folder), else `opencode.db` in the
/// data folder.
pub fn get_opencode_db_path() -> PathBuf {
    if let Ok(custom_path) = std::env::var("OPENCODE_DB") {
        if !custom_path.is_empty() {
            let path = PathBuf::from(&custom_path);
            if path.is_absolute() {
                return path;
            }
            return get_opencode_data_dir().join(path);
        }
    }

    get_opencode_data_dir().join("opencode.db")
}

/// `$XDG_DATA_HOME/opencode` (an empty value counts as unset), else `~/.local/share/opencode` on every platform:
/// OpenCode follows xdg-basedir, not the conventions of macOS or Windows.
fn get_opencode_data_dir() -> PathBuf {
    if let Ok(xdg_data) = std::env::var("XDG_DATA_HOME") {
        if !xdg_data.is_empty() {
            return PathBuf::from(xdg_data).join("opencode");
        }
    }

    get_home_dir().join(".local").join("share").join("opencode")
}
