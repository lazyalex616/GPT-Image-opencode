//! Inspect installation metadata without running agents or reading their account stores.
use super::*;

pub(super) struct Found {
    pub path: PathBuf,
    channel: &'static str,
}
fn usable(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        path.metadata()
            .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    {
        path.is_file()
    }
}

fn command_path(client: &Client) -> Option<PathBuf> {
    if client.id == "codex" {
        return codex::executable();
    }
    let path = env::var_os("PATH").unwrap_or_default();
    let exts: &[&str] = if cfg!(windows) {
        &[".exe", ".cmd", ".ps1", ".bat"]
    } else {
        &[""]
    };
    env::split_paths(&path)
        .filter(|dir| dir.is_absolute() && !dir.to_string_lossy().starts_with("\\\\"))
        .find_map(|dir| {
            client.commands.iter().find_map(|cmd| {
                exts.iter()
                    .map(|ext| dir.join(format!("{cmd}{ext}")))
                    .find(|p| usable(p))
            })
        })
}

#[cfg(windows)]
fn desktop(client: &Client) -> Option<PathBuf> {
    let paths: &[&str] = match client.id {
        "cursor" => &["Cursor/Cursor.exe"],
        "opencode" => &["OpenCode/OpenCode.exe", "OpenCode/OpenCode Desktop.exe"],
        "workbuddy" => &["WorkBuddy/WorkBuddy.exe", "Tencent/WorkBuddy/WorkBuddy.exe"],
        "trae-cn" => &["Trae CN/Trae CN.exe"],
        "doubao" => &["Doubao Work/Doubao Work.exe"],
        _ => &[],
    };
    for key in ["LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)"] {
        let Some(dir) = env::var_os(key)
            .map(PathBuf::from)
            .filter(|p| p.is_absolute() && !p.to_string_lossy().starts_with("\\\\"))
        else {
            continue;
        };
        for file in paths {
            for candidate in [dir.join(file), dir.join("Programs").join(file)] {
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

pub(super) fn find(client: &Client) -> Option<Found> {
    if let Some(path) = command_path(client) {
        let channel = if client.kind == Kind::Import {
            "import"
        } else if client.id == "cursor" && !path.file_stem()?.eq_ignore_ascii_case("cursor-agent") {
            // The editor's launcher delegates 'agent' to Grok on recent releases.
            // An editor is never evidence of a second authenticated agent CLI.
            "editor"
        } else {
            "cli"
        };
        return Some(Found { path, channel });
    }
    #[cfg(windows)]
    if let Some(path) = desktop(client) {
        return Some(Found {
            path,
            channel: if client.kind == Kind::Import {
                "import"
            } else {
                "editor"
            },
        });
    }
    None
}

#[cfg(windows)]
fn win_version(path: &Path) -> Option<String> {
    use std::{os::windows::ffi::OsStrExt, ptr};
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileVersionInfoSizeW, GetFileVersionInfoW, VS_FIXEDFILEINFO, VerQueryValueW,
    };
    let name: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    // These APIs only inspect the file's version resource. Never start GUI or
    // execute --version on a user-configured launcher during discovery.
    unsafe {
        let len = GetFileVersionInfoSizeW(name.as_ptr(), ptr::null_mut());
        if !(1..=1048576).contains(&len) {
            return None;
        }
        let mut data = vec![0u8; len as usize];
        if GetFileVersionInfoW(name.as_ptr(), 0, len, data.as_mut_ptr().cast()) == 0 {
            return None;
        }
        let mut info = ptr::null_mut();
        let mut size = 0;
        if VerQueryValueW(
            data.as_ptr().cast(),
            [92u16, 0].as_ptr(),
            &mut info,
            &mut size,
        ) == 0
            || info.is_null()
            || (size as usize) < size_of::<VS_FIXEDFILEINFO>()
        {
            return None;
        }
        let v = ptr::read_unaligned(info.cast::<VS_FIXEDFILEINFO>());
        if v.dwSignature != 0xfeef04bd || (v.dwFileVersionMS == 0 && v.dwFileVersionLS == 0) {
            return None;
        }
        Some(format!(
            "{}.{}.{}.{}",
            v.dwFileVersionMS >> 16,
            v.dwFileVersionMS & 65535,
            v.dwFileVersionLS >> 16,
            v.dwFileVersionLS & 65535
        ))
    }
}

fn version(client: &Client, path: &Path) -> Option<String> {
    let package = match client.id {
        "codex" => "@openai/codex",
        "opencode" => "opencode-ai",
        "qwen" => "@qwen-code/qwen-code",
        "claude" => "@anthropic-ai/claude-code",
        "copilot" => "@github/copilot",
        "gemini" => "@google/gemini-cli",
        _ => "",
    };
    let dir = path.parent()?;
    let mut files = Vec::new();
    if !package.is_empty() {
        files.push(dir.join("node_modules").join(package).join("package.json"));
        if let Some(root) = dir.parent() {
            files.push(
                root.join("lib/node_modules")
                    .join(package)
                    .join("package.json"),
            );
        }
    }
    if client.id == "cursor" {
        files.push(dir.join("resources/app/package.json"));
        if let Some(root) = dir.parent() {
            files.push(root.join("package.json"));
        }
    }
    for file in files {
        if let Ok(text) = read_small(&file)
            && let Ok(doc) = serde_json::from_str::<Value>(&text)
            && (doc["name"] == package
                || (client.id == "cursor"
                    && matches!(
                        doc["name"].as_str(),
                        Some("cursor" | "Cursor" | "grok-build")
                    )))
            && let Some(s) = doc["version"].as_str()
            && (1..=64).contains(&s.len())
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b".+-".contains(&b))
        {
            return Some(s.to_owned());
        }
    }
    #[cfg(windows)]
    {
        if let Some(v) = win_version(path) {
            return Some(v);
        }
        if client.id == "cursor" {
            return desktop(client).and_then(|p| win_version(&p));
        }
    }
    None
}

pub(super) fn annotate(row: &mut Value, client: &Client, found: Option<Found>, usage: &Value) {
    let channel = found.as_ref().map_or("missing", |f| f.channel);
    let count = usage["agents"][client.id].as_u64().unwrap_or(0);
    row["channel"] = json!(channel);
    row["callable"] = json!(channel == "cli");
    row["version"] = json!(found.as_ref().and_then(|f| version(client, &f.path)));
    row["executable"] = json!(found.map(|f| f.path));
    row["generations"] = json!(count);
    row["login"] = json!("unknown");
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn editor_and_usage_are_independent_evidence() {
        let editor = CLIENTS.iter().find(|c| c.id == "cursor").unwrap();
        let mut row = json!({});
        let tmp = tempfile::tempdir().unwrap();
        let found = Found {
            path: tmp.path().join("cursor"),
            channel: "editor",
        };
        annotate(&mut row, editor, Some(found), &json!({"agents":{"grok":4}}));
        assert_eq!(row["callable"], false);
        assert_eq!(row["generations"], 0);
        assert_eq!(row["login"], "unknown");
    }
}
