//! Read the Windows install records for Google's desktop apps without launching them.

use std::path::Path;
use winreg::{enums::*, RegKey};

const UNINSTALL: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall";

pub(super) fn is_installed(tool: &str) -> bool {
    let (product, executable) = match tool {
        "agy" => ("Antigravity", "Antigravity.exe"),
        "gemini" => ("Gemini", "Gemini.exe"),
        _ => return false,
    };
    let user = RegKey::predef(HKEY_CURRENT_USER);
    let machine = RegKey::predef(HKEY_LOCAL_MACHINE);
    [
        user.open_subkey(UNINSTALL),
        machine.open_subkey_with_flags(UNINSTALL, KEY_READ | KEY_WOW64_64KEY),
        machine.open_subkey_with_flags(UNINSTALL, KEY_READ | KEY_WOW64_32KEY),
    ]
    .into_iter()
    .flatten()
    .any(|uninstall| {
        uninstall.enum_keys().flatten().any(|name| {
            let Ok(record) = uninstall.open_subkey(&name) else {
                return false;
            };
            let display = record
                .get_value::<String, _>("DisplayName")
                .unwrap_or_default();
            let publisher = record
                .get_value::<String, _>("Publisher")
                .unwrap_or_default();
            if !matches_record(&display, &publisher, product) {
                return false;
            }
            let icon = record
                .get_value::<String, _>("DisplayIcon")
                .unwrap_or_default();
            let location = record
                .get_value::<String, _>("InstallLocation")
                .unwrap_or_default();
            let location = Path::new(location.trim().trim_matches('"'));
            (location.is_absolute() && location.join(executable).is_file())
                || icon_path(&icon).is_some_and(|path| {
                    path.is_absolute()
                        && path.file_name().is_some_and(|name| {
                            name.to_string_lossy().eq_ignore_ascii_case(executable)
                        })
                        && path.is_file()
                })
        })
    })
}

fn matches_record(display: &str, publisher: &str, product: &str) -> bool {
    matches!(publisher.trim(), "Google" | "Google LLC")
        && (display == product
            || display
                .strip_prefix(product)
                .and_then(|version| version.strip_prefix(' '))
                .is_some_and(|version| version.starts_with(|ch: char| ch.is_ascii_digit())))
}

fn icon_path(icon: &str) -> Option<&Path> {
    let icon = icon.trim();
    let path = icon
        .rsplit_once(',')
        .filter(|(_, index)| index.trim().parse::<i32>().is_ok())
        .map_or(icon, |(path, _)| path.trim())
        .trim_matches('"');
    (!path.is_empty()).then(|| Path::new(path))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_desktop_records_and_rejects_cli_and_non_vendor_records() {
        assert!(matches_record("Gemini", "Google LLC", "Gemini"));
        assert!(matches_record(
            "Antigravity 2.35.2",
            "Google",
            "Antigravity"
        ));
        assert!(!matches_record("Gemini CLI", "Google LLC", "Gemini"));
        assert!(!matches_record("Antigravity", "Other", "Antigravity"));
    }

    #[test]
    fn reads_icon_paths_with_or_without_quotes_and_index() {
        for icon in [
            r#"C:\Apps, Inc\Gemini.exe,0"#,
            r#""C:\Apps, Inc\Gemini.exe",0"#,
            r#"C:\Apps, Inc\Gemini.exe"#,
        ] {
            assert_eq!(icon_path(icon), Some(Path::new(r"C:\Apps, Inc\Gemini.exe")));
        }
        assert_eq!(icon_path(""), None);
    }
}
