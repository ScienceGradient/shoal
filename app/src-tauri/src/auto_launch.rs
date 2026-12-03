//! Launch at login, the system's own way: a login item on macOS, the registry on Windows, an XDG autostart entry on
//! Linux.

use auto_launch::{AutoLaunch, AutoLaunchBuilder};

/// The name the system keeps it under: the login item, the autostart entry, and on Windows the `Run` value, which
/// the uninstaller removes by this name.
const NAME: &str = "Shoal Workbench";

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
        .set_app_name(NAME)
        .set_app_path(&login_command(&app_path))
        .build()
        .map_err(|e| format!("could not set up launch at login: {e}"))
}

/// The program as the system is to start it at login. Windows reads the `Run` value as a command line, in which a
/// path with spaces (the installer's `…\Shoal Workbench\…`) names the program only in quotes.
fn login_command(program: &std::path::Path) -> String {
    let path = program.to_string_lossy();
    if cfg!(target_os = "windows") {
        format!("\"{path}\"")
    } else {
        path.into_owned()
    }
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
    #[cfg(target_os = "windows")]
    forget_startup_approval();
    log::info!("launch at login is off");
    Ok(())
}

/// Whether the system will start the app at login. On Windows that is its `Run` value, unless Task Manager's
/// Startup apps or the Settings app turned it off there, which they do without the app. Unknown: nothing.
#[cfg(target_os = "windows")]
pub fn enabled() -> Option<bool> {
    get_auto_launch().ok()?.is_enabled().ok()
}

/// Turning it on wrote Task Manager's switch for it as "on" (`StartupApproved\Run`, where that key is): turned off
/// from the app, that goes too, so nothing of it is left behind. Absent already: nothing to do.
#[cfg(target_os = "windows")]
fn forget_startup_approval() {
    use windows_sys::Win32::System::Registry::{RegDeleteKeyValueW, HKEY_CURRENT_USER};
    let wide = |s: &str| s.encode_utf16().chain([0]).collect::<Vec<u16>>();
    let key = wide(r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run");
    let name = wide(NAME);
    // SAFETY: both are NUL-terminated UTF-16 strings that live through the call
    let _ = unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr()) };
}

#[cfg(test)]
mod login_tests {
    use super::*;

    #[test]
    fn windows_is_given_the_program_in_quotes_and_other_systems_as_it_is() {
        let program =
            std::path::Path::new(r"C:\Users\Ada\AppData\Local\Shoal Workbench\shoal-workbench.exe");
        let command = login_command(program);
        if cfg!(target_os = "windows") {
            assert_eq!(
                command,
                r#""C:\Users\Ada\AppData\Local\Shoal Workbench\shoal-workbench.exe""#
            );
        } else {
            assert_eq!(command, program.to_string_lossy());
        }
    }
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
