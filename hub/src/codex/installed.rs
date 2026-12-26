//! Windows fallbacks used only when neither CODEX_BIN nor PATH provides the CLI.
//! Query the current user's package registry. Never run a shell, JS or an npm shim.
use std::{
    env,
    ffi::{OsStr, OsString},
    fs::File,
    io::Read,
    os::windows::ffi::OsStringExt,
    path::{Path, PathBuf},
    ptr,
};

use windows_sys::{
    Win32::{
        Foundation::{ERROR_INSUFFICIENT_BUFFER, ERROR_SUCCESS},
        Storage::Packaging::Appx::{GetPackagePathByFullName, GetPackagesByPackageFamily},
    },
    core::w,
};

// The family name pins both the app identity and publisher, independent of
// package version, drive, installation path, and CPU architecture.
const FAMILY: *const u16 = w!("OpenAI.Codex_2p2nqsd0c76g0");

fn desktop() -> Option<PathBuf> {
    let (mut count, mut chars) = (0, 0);
    // SAFETY: Both buffer pointers are null for the documented size query.
    let status = unsafe {
        GetPackagesByPackageFamily(
            FAMILY,
            &mut count,
            ptr::null_mut(),
            &mut chars,
            ptr::null_mut(),
        )
    };
    if status != ERROR_INSUFFICIENT_BUFFER
        || !(1..=1024).contains(&count)
        || !(1..=1024 * 1024).contains(&chars)
    {
        return None;
    }
    let mut names = vec![ptr::null_mut(); count as usize];
    let mut buffer = vec![0u16; chars as usize];
    // SAFETY: The two lengths are the allocated pointer and UTF-16 capacities.
    let status = unsafe {
        GetPackagesByPackageFamily(
            FAMILY,
            &mut count,
            names.as_mut_ptr(),
            &mut chars,
            buffer.as_mut_ptr(),
        )
    };
    if status != ERROR_SUCCESS {
        return None;
    }
    for name in names
        .into_iter()
        .take(count as usize)
        .filter(|name| !name.is_null())
    {
        let mut len = 0;
        // SAFETY: Windows returns NUL-terminated names in buffer, which stays
        // alive through both calls. A missing package during update is harmless.
        let status = unsafe { GetPackagePathByFullName(name, &mut len, ptr::null_mut()) };
        if status != ERROR_INSUFFICIENT_BUFFER || !(2..=32768).contains(&len) {
            continue;
        }
        let mut path = vec![0u16; len as usize];
        // SAFETY: len includes the NUL and equals the output capacity.
        let status = unsafe { GetPackagePathByFullName(name, &mut len, path.as_mut_ptr()) };
        if status != ERROR_SUCCESS {
            continue;
        }
        let Some(root) = path.get(..len as usize).and_then(|s| s.strip_suffix(&[0])) else {
            continue;
        };
        let exe = PathBuf::from(OsString::from_wide(root)).join("app/resources/codex.exe");
        if exe.is_absolute() && exe.is_file() {
            return Some(exe);
        }
    }
    None
}

fn npm(prefix: &Path) -> Option<PathBuf> {
    if !prefix.is_absolute() {
        return None;
    }
    let (package, target) = match env::consts::ARCH {
        "x86_64" => ("codex-win32-x64", "x86_64-pc-windows-msvc"),
        "aarch64" => ("codex-win32-arm64", "aarch64-pc-windows-msvc"),
        _ => return None,
    };
    let scope = prefix.join("node_modules/@openai");
    let cli = scope.join("codex");
    let manifest = File::open(cli.join("package.json")).ok()?;
    let metadata: serde_json::Value = serde_json::from_reader(manifest.take(64 * 1024)).ok()?;
    if metadata["name"] != "@openai/codex" {
        return None;
    }
    // npm can nest or hoist the platform alias. Older releases used a
    // codex/ subdirectory and some shipped the vendor bundle directly.
    for base in [
        cli.join("node_modules/@openai").join(package),
        scope.join(package),
        cli,
    ] {
        let vendor = base.join("vendor").join(target);
        for file in ["bin/codex.exe", "codex/codex.exe"] {
            let exe = vendor.join(file);
            if exe.is_file() {
                return Some(exe);
            }
        }
    }
    None
}

pub(super) fn find(path: &OsStr) -> Option<PathBuf> {
    desktop()
        .or_else(|| env::split_paths(path).find_map(|prefix| npm(&prefix)))
        .or_else(|| npm(&PathBuf::from(env::var_os("APPDATA")?).join("npm")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn npm_discovery_does_not_execute_wrappers_or_unrelated_packages() {
        let dir = tempfile::tempdir().unwrap();
        let prefix = dir.path();
        let scope = prefix.join("node_modules/@openai");
        let cli = scope.join("codex");
        fs::create_dir_all(&cli).unwrap();
        fs::write(prefix.join("codex.cmd"), "fixture").unwrap();
        assert!(npm(prefix).is_none());
        let (package, target) = match env::consts::ARCH {
            "x86_64" => ("codex-win32-x64", "x86_64-pc-windows-msvc"),
            "aarch64" => ("codex-win32-arm64", "aarch64-pc-windows-msvc"),
            _ => return,
        };
        let vendor = Path::new("vendor").join(target);
        let hoisted = scope.join(package).join(&vendor).join("bin/codex.exe");
        fs::create_dir_all(hoisted.parent().unwrap()).unwrap();
        fs::write(&hoisted, "fixture").unwrap();
        let manifest = cli.join("package.json");
        fs::write(&manifest, r#"{"name":"other"}"#).unwrap();
        assert!(npm(prefix).is_none());
        fs::write(&manifest, r#"{"name":"@openai/codex"}"#).unwrap();
        assert_eq!(npm(prefix), Some(hoisted));
        let nested = cli
            .join("node_modules/@openai")
            .join(package)
            .join(&vendor)
            .join("codex/codex.exe");
        fs::create_dir_all(nested.parent().unwrap()).unwrap();
        fs::write(&nested, "fixture").unwrap();
        assert_eq!(npm(prefix), Some(nested));
    }
}
