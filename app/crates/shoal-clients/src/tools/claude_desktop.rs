//! Read-only detection of the Claude Code CLI managed by Claude Desktop on Windows.

use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::ptr::null_mut;
use windows_sys::Win32::Foundation::ERROR_INSUFFICIENT_BUFFER;
use windows_sys::Win32::Storage::FileSystem::{
    GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW, VS_FIXEDFILEINFO,
};
use windows_sys::Win32::Storage::Packaging::Appx::GetPackagesByPackageFamily;

pub(super) const MANAGER: &str = "claude_desktop";
pub(super) const MANAGED_NOTICE: &str =
    "This Claude Code installation is managed by Claude Desktop.";

fn cli_root() -> Option<PathBuf> {
    let local = PathBuf::from(std::env::var_os("LOCALAPPDATA")?);
    local.is_absolute().then(|| {
        local
            .join("Claude-Data")
            .join("claude_pzs8sxrjxfjjc")
            .join("claude-code")
    })
}

pub(super) fn desktop_is_registered() -> bool {
    let family: Vec<u16> = "Claude_pzs8sxrjxfjjc".encode_utf16().chain([0]).collect();
    let (mut count, mut length) = (0, 0);
    // SAFETY: family is NUL-terminated and the two output pointers are valid. Null buffers ask
    // Windows only for their sizes; a nonzero count means this family is registered for this user.
    let status = unsafe {
        GetPackagesByPackageFamily(
            family.as_ptr(),
            &mut count,
            null_mut(),
            &mut length,
            null_mut(),
        )
    };
    status == ERROR_INSUFFICIENT_BUFFER && count != 0
}

pub(super) fn current_version() -> Option<String> {
    let root = cli_root()?;
    if !root.is_dir() || !desktop_is_registered() {
        return None;
    }
    let [major, minor, patch] = newest_version(&root, executable_version)?;
    Some(format!("{major}.{minor}.{patch}"))
}

/// This check also protects a Desktop-managed binary explicitly put on PATH or reached through a shim.
pub(super) fn owns(path: &Path) -> bool {
    cli_root()
        .and_then(|root| root.canonicalize().ok())
        .is_some_and(|root| path.starts_with(root))
}

fn version_folder(name: &str) -> Option<[u32; 3]> {
    let mut parts = name.split('.');
    let version = [
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
    ];
    parts.next().is_none().then_some(version)
}

fn newest_version(
    root: &Path,
    read_version: impl Fn(&Path) -> Option<[u32; 3]>,
) -> Option<[u32; 3]> {
    let mut versions: Vec<_> = std::fs::read_dir(root)
        .ok()?
        .flatten()
        .filter_map(|entry| {
            if !entry.file_type().ok()?.is_dir() {
                return None;
            }
            let version = version_folder(entry.file_name().to_str()?)?;
            Some((version, entry.path()))
        })
        .collect();
    versions.sort_unstable_by(|a, b| b.0.cmp(&a.0));
    for (version, dir) in versions {
        let Ok(entries) = std::fs::read_dir(dir) else {
            continue;
        };
        let complete = entries.flatten().any(|entry| {
            let name = entry.file_name();
            let Some(hash) = name.to_str() else {
                return false;
            };
            if hash.is_empty()
                || !hash.bytes().all(|byte| byte.is_ascii_hexdigit())
                || !entry.file_type().is_ok_and(|kind| kind.is_dir())
            {
                return false;
            }
            let cli = entry.path().join("claude.exe");
            std::fs::symlink_metadata(&cli).is_ok_and(|info| info.is_file())
                && read_version(&cli) == Some(version)
        });
        if complete {
            return Some(version);
        }
    }
    None
}

fn executable_version(path: &Path) -> Option<[u32; 3]> {
    let path: Vec<_> = path.as_os_str().encode_wide().chain([0]).collect();
    // SAFETY: path is a NUL-terminated Windows path.
    let length = unsafe { GetFileVersionInfoSizeW(path.as_ptr(), null_mut()) };
    if length == 0 {
        return None;
    }

    let mut data = vec![0u8; length as usize];
    // SAFETY: Windows receives the same NUL-terminated path and a buffer of exactly the requested size.
    if unsafe { GetFileVersionInfoW(path.as_ptr(), 0, length, data.as_mut_ptr().cast()) } == 0 {
        return None;
    }

    let (mut info, mut size) = (null_mut(), 0u32);
    let root = [u16::from(b'\\'), 0];
    // SAFETY: data contains the version resource, root is a NUL-terminated query, and both outputs
    // are valid. The returned address is checked against data before it is read.
    if unsafe { VerQueryValueW(data.as_ptr().cast(), root.as_ptr(), &mut info, &mut size) } == 0 {
        return None;
    }
    let fixed_len = std::mem::size_of::<VS_FIXEDFILEINFO>();
    if (size as usize) < fixed_len {
        return None;
    }
    let offset = (info as usize).checked_sub(data.as_ptr() as usize)?;
    let bytes = data.get(offset..offset.checked_add(fixed_len)?)?;
    // SAFETY: bytes contains a full VS_FIXEDFILEINFO (all fields are u32). The resource need not be aligned.
    let info = unsafe { bytes.as_ptr().cast::<VS_FIXEDFILEINFO>().read_unaligned() };
    (info.dwSignature == 0xFEEF_04BD).then_some([
        info.dwFileVersionMS >> 16,
        info.dwFileVersionMS & 0xFFFF,
        info.dwFileVersionLS >> 16,
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn newest_desktop_cli_ignores_incomplete_and_mismatched_version_directories() {
        let root = tempfile::tempdir().unwrap();
        for subdir in [
            "2.9.0/aa",
            "2.10.0/bb",
            "2.11.0/cc",
            "2.12.0/dd",
            "2.13.0/not-hex",
        ] {
            let dir = root.path().join(subdir);
            std::fs::create_dir_all(&dir).unwrap();
            if !subdir.starts_with("2.12.") {
                std::fs::write(dir.join("claude.exe"), "").unwrap();
            }
        }
        let read = |path: &Path| {
            let folder = path.parent()?.parent()?.file_name()?.to_str()?;
            match folder {
                "2.11.0" => Some([2, 9, 0]),
                _ => version_folder(folder),
            }
        };
        assert_eq!(newest_version(root.path(), read), Some([2, 10, 0]));
    }

    #[test]
    fn windows_version_resource_is_read_without_starting_the_binary() {
        let system = PathBuf::from(std::env::var_os("SystemRoot").unwrap());
        assert!(executable_version(&system.join("System32").join("kernel32.dll")).is_some());
    }
}
