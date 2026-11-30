//! Launch at login, the system's own way: a login item on macOS, the registry on Windows, an XDG autostart entry on
//! Linux.

use auto_launch::{AutoLaunch, AutoLaunchBuilder};

/// The `.app` bundle a program inside one belongs to: `/path/Shoal Workbench.app/Contents/MacOS/shoal-workbench` is
/// `/path/Shoal Workbench.app`.
#[cfg(target_os = "macos")]
fn get_macos_app_bundle_path(exe_path: &std::path::Path) -> Option<std::path::PathBuf> {
    let path_str = exe_path.to_string_lossy();
    let app_pos = path_str.find(".app/Contents/MacOS/")?;
    Some(std::path::PathBuf::from(
        &path_str[..app_pos + ".app".len()],
    ))
}

fn get_auto_launch() -> Result<AutoLaunch, String> {
    let exe_path =
        std::env::current_exe().map_err(|e| format!("could not find the app's program: {e}"))?;
    // macOS opens a login item through AppleScript, which needs the bundle: the program itself would open in a
    // terminal
    #[cfg(target_os = "macos")]
    let app_path = get_macos_app_bundle_path(&exe_path).unwrap_or(exe_path);
    #[cfg(not(target_os = "macos"))]
    let app_path = exe_path;

    AutoLaunchBuilder::new()
        .set_app_name("Shoal Workbench")
        .set_app_path(&app_path.to_string_lossy())
        .build()
        .map_err(|e| format!("could not set up launch at login: {e}"))
}

pub fn enable_auto_launch() -> Result<(), String> {
    get_auto_launch()?
        .enable()
        .map_err(|e| format!("could not turn on launch at login: {e}"))?;
    log::info!("launch at login is on");
    Ok(())
}

pub fn disable_auto_launch() -> Result<(), String> {
    get_auto_launch()?
        .disable()
        .map_err(|e| format!("could not turn off launch at login: {e}"))?;
    log::info!("launch at login is off");
    Ok(())
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use std::path::{Path, PathBuf};

    #[test]
    fn test_get_macos_app_bundle_path_valid() {
        let exe_path =
            Path::new("/Applications/Shoal Workbench.app/Contents/MacOS/Shoal Workbench");
        assert_eq!(
            get_macos_app_bundle_path(exe_path),
            Some(PathBuf::from("/Applications/Shoal Workbench.app"))
        );
    }

    #[test]
    fn test_get_macos_app_bundle_path_with_spaces() {
        let exe_path =
            Path::new("/Users/test/My Apps/Shoal Workbench.app/Contents/MacOS/Shoal Workbench");
        assert_eq!(
            get_macos_app_bundle_path(exe_path),
            Some(PathBuf::from("/Users/test/My Apps/Shoal Workbench.app"))
        );
    }

    #[test]
    fn test_get_macos_app_bundle_path_not_in_bundle() {
        let exe_path = Path::new("/usr/local/bin/shoal-workbench");
        assert_eq!(get_macos_app_bundle_path(exe_path), None);
    }

    #[test]
    fn test_get_macos_app_bundle_path_dev_build() {
        // a development build does not run from a bundle
        let exe_path = Path::new("/Users/dev/project/target/debug/shoal-workbench");
        assert_eq!(get_macos_app_bundle_path(exe_path), None);
    }
}
