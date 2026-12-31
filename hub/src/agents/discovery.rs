//! Inspect installation metadata without running agents or reading their account stores.
use super::*;

pub(super) struct Found {
    pub path: PathBuf,
    pub(super) channel: &'static str,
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

// Orca command aliases plus the T3 Code built-in driver commands. A launcher
// such as "cursor" is kept separate from its independent "cursor-agent" CLI.
fn commands(c: &Client) -> &'static [&'static str] {
    match c.id {
        "codebuddy" => &["codebuddy", "cbc"],
        "qoder" => &["qodercli", "qoder"],
        "qoder-cn" => &["qoderclicn", "qodercn", "qoder-cn"],
        "kimi-code-cli" => &["kimi", "kimi-code"],
        "mistral-vibe" => &["vibe", "mistral-vibe"],
        "minimax-code" => &["mcode", "minimax-code", "minimax"],
        "augment" => &["auggie", "augment"],
        "command-code" => &["command-code", "commandcode"],
        "continue" => &["cn", "continue"],
        "rovodev" => &["acli", "rovodev"],
        _ => c.commands,
    }
}

pub(super) fn custom_home(c: &Client) -> Option<PathBuf> {
    let key = match c.id {
        "codex" => "CODEX_HOME",
        "claude" => "CLAUDE_CONFIG_DIR",
        "grok" => "GROK_HOME",
        "codebuddy" => "CODEBUDDY_CONFIG_DIR",
        "openclaude" => "OPENCLAUDE_CONFIG_DIR",
        "kiro-cli" => "KIRO_HOME",
        "deepseek" => "DSH_HOME",
        _ => return None,
    };
    env::var_os(key)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

fn search_dirs() -> Vec<PathBuf> {
    let path = env::var_os("PATH").unwrap_or_default();
    let mut dirs: Vec<_> = env::split_paths(&path).collect();
    if let Ok(home) = home() {
        dirs.extend(
            [
                ".local/bin",
                ".bun/bin",
                ".cargo/bin",
                ".volta/bin",
                ".npm-global/bin",
                ".local/share/pnpm",
                ".local/share/mise/shims",
                ".asdf/shims",
                ".nvm/current/bin",
                ".grok/bin",
                ".opencode/bin",
                ".claude/local",
                ".cursor/bin",
                ".dsh/bin",
                ".kiro/bin",
                ".codebuddy/bin",
                ".local/share/fnm/aliases/default/bin",
            ]
            .map(|dir| home.join(dir)),
        );
    }
    if let Some(pnpm) = env::var_os("PNPM_HOME") {
        dirs.push(pnpm.into());
    }
    #[cfg(windows)]
    {
        if let Some(dir) = env::var_os("APPDATA") {
            dirs.push(PathBuf::from(dir).join("npm"));
        }
        if let Some(dir) = env::var_os("LOCALAPPDATA") {
            dirs.extend(
                ["agy/bin", "pnpm", "Microsoft/WinGet/Links"].map(|p| Path::new(&dir).join(p)),
            );
        }
    }
    #[cfg(unix)]
    dirs.extend(["/usr/local/bin", "/opt/homebrew/bin", "/snap/bin"].map(PathBuf::from));
    let mut seen = std::collections::HashSet::new();
    dirs.retain(|p| {
        p.is_absolute() && !p.to_string_lossy().starts_with("\\\\") && seen.insert(p.clone())
    });
    dirs
}

pub(super) struct Inventory {
    paths: std::collections::HashMap<String, PathBuf>,
}
impl Inventory {
    pub(super) fn new() -> Self {
        Self::from_dirs(search_dirs())
    }

    // Enumerate each directory once, without starting any discovered program.
    fn from_dirs(dirs: Vec<PathBuf>) -> Self {
        let wanted: std::collections::HashSet<_> = CLIENTS
            .iter()
            .flat_map(|c| commands(c).iter().copied())
            .collect();
        let mut paths = std::collections::HashMap::new();
        for dir in dirs {
            let Ok(entries) = fs::read_dir(dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let name = entry.file_name();
                let Some(name) = name.to_str() else {
                    continue;
                };
                #[cfg(windows)]
                let lowered = name.to_ascii_lowercase();
                #[cfg(windows)]
                let name = lowered.as_str();
                let (stem, valid_ext) = if cfg!(windows) {
                    let Some((base, ext)) = name.rsplit_once('.') else {
                        continue;
                    };
                    (base, matches!(ext, "exe" | "cmd" | "ps1" | "bat"))
                } else {
                    (name, true)
                };
                if valid_ext && wanted.contains(stem) && usable(&entry.path()) {
                    paths.entry(name.to_owned()).or_insert_with(|| entry.path());
                }
            }
        }
        Self { paths }
    }

    fn command_path(&self, client: &Client) -> Option<PathBuf> {
        let exts: &[&str] = if cfg!(windows) {
            &[".exe", ".cmd", ".ps1", ".bat"]
        } else {
            &[""]
        };
        commands(client).iter().find_map(|cmd| {
            exts.iter()
                .find_map(|ext| self.paths.get(&format!("{cmd}{ext}")).cloned())
        })
    }
}

#[cfg(windows)]
fn desktop(client: &Client) -> Option<PathBuf> {
    let paths: &[&str] = match client.id {
        "cursor" => &["Cursor/Cursor.exe"],
        "opencode" => &["OpenCode/OpenCode.exe", "OpenCode/OpenCode Desktop.exe"],
        "antigravity" => &[
            "Antigravity/Antigravity.exe",
            "Antigravity IDE/Antigravity IDE.exe",
        ],
        "workbuddy" => &["WorkBuddy/WorkBuddy.exe", "Tencent/WorkBuddy/WorkBuddy.exe"],
        "trae-cn" => &["Trae CN/Trae CN.exe"],
        "doubao" => &[
            "Doubao Work/Doubao Work.exe",
            "Doubao/Doubao.exe",
            "Doubao/Applications/Doubao.exe",
        ],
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

#[cfg(target_os = "macos")]
fn desktop(client: &Client) -> Option<PathBuf> {
    let names: &[&str] = match client.id {
        "cursor" => &["Cursor"],
        "opencode" => &["OpenCode", "OpenCode Desktop"],
        "codex" => &["Codex"],
        "antigravity" => &["Antigravity", "Antigravity IDE"],
        "workbuddy" => &["WorkBuddy"],
        "trae-cn" => &["Trae CN"],
        "doubao" => &["Doubao Work", "Doubao", "豆包工作", "豆包"],
        _ => return None,
    };
    let roots = [
        home().ok()?.join("Applications"),
        PathBuf::from("/Applications"),
    ];
    roots.iter().find_map(|root| {
        names.iter().find_map(|name| {
            let bin = root.join(format!("{name}.app/Contents/MacOS"));
            [*name, "Electron"]
                .iter()
                .map(|entry| bin.join(entry))
                .find(|p| usable(p))
        })
    })
}

impl Inventory {
    pub(super) fn find(&self, client: &Client) -> Option<Found> {
        if let Some(path) = self.command_path(client) {
            let channel = if client.kind == Kind::Import {
                "import"
            } else if (client.id == "cursor"
                && !path.file_stem()?.eq_ignore_ascii_case("cursor-agent"))
                || client.id == "antigravity"
            {
                // The editor's launcher delegates 'agent' to Grok on recent releases.
                // An editor is never evidence of a second authenticated agent CLI.
                "editor"
            } else {
                "cli"
            };
            return Some(Found { path, channel });
        }
        #[cfg(windows)]
        if client.id == "codex"
            && env::var_os("CODEX_BIN").is_none()
            && let Some(path) = crate::codex::executable()
        {
            return Some(Found {
                path,
                channel: "cli",
            });
        }
        #[cfg(any(windows, target_os = "macos"))]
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
        let root = home().ok()?;
        let marker = custom_home(client)
            .filter(|p| p.starts_with(&root) && p != &root && p.is_dir())
            .or_else(|| catalog_marker(client.id, &root))
            .or_else(|| {
                let dir = match client.id {
                    "deepseek" => ".dsh",
                    "openclaude" => ".openclaude",
                    "workbuddy" => ".workbuddy",
                    _ => return None,
                };
                let path = root.join(dir);
                path.is_dir().then_some(path)
            })?;
        Some(Found {
            path: marker,
            channel: "config",
        })
    }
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
        "opencode" => "opencode-ai",
        "qwen" => "@qwen-code/qwen-code",
        "claude" => "@anthropic-ai/claude-code",
        "codex" => "@openai/codex",
        "deepseek" => "@deepseek-ai/dsh",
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
    let executable = found.as_ref().filter(|f| f.channel != "config");
    row["version"] = json!(executable.and_then(|f| version(client, &f.path)));
    row["executable"] = json!(executable.map(|f| &f.path));
    if channel == "config" {
        row["configuration"] = json!(found.map(|f| f.path));
    }
    row["generations"] = json!(count);
    row["login"] = json!("unknown");
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn registry_has_unique_usable_ids_and_known_orca_and_t3_commands() {
        let mut ids = std::collections::HashSet::new();
        let mut cmds = std::collections::HashSet::new();
        for c in CLIENTS.iter() {
            assert!(ids.insert(c.id));
            assert!(
                c.id.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            );
            assert!(!commands(c).is_empty());
            cmds.extend(commands(c).iter().copied());
            if matches!(c.kind, Kind::Private | Kind::Alias) {
                assert!(!c.private.is_empty());
            }
        }
        assert!(!ids.contains("chatgpt"));
        // Standalone commands, excluding Orca's own Claude Teams launcher
        // (it shares the Claude Code skill directory).
        for cmd in [
            "claude",
            "codebuddy",
            "cbc",
            "openclaude",
            "codex",
            "autohand",
            "ante",
            "traecli",
            "opencode",
            "opencode2",
            "mimo",
            "mcode",
            "pi",
            "omp",
            "prime-agent",
            "qodercli",
            "qoder",
            "qoderclicn",
            "qodercn",
            "gemini",
            "agy",
            "aider",
            "goose",
            "amp",
            "kilo",
            "kiro-cli",
            "crush",
            "auggie",
            "cline",
            "freebuff",
            "codebuff",
            "command-code",
            "cn",
            "cursor-agent",
            "droid",
            "kimi",
            "kimi-code",
            "vibe",
            "mistral-vibe",
            "qwen",
            "acli",
            "hermes",
            "openclaw",
            "copilot",
            "grok",
            "muse",
            "dsh-tui",
            "dst",
            "zcode",
            "devin",
            "jcode",
            "reasonix",
            "fx",
        ] {
            assert!(cmds.contains(cmd), "missing {cmd}");
        }
    }

    #[test]
    fn executable_detection_prefers_an_agent_cli_over_an_editor() {
        let tmp = tempfile::tempdir().unwrap();
        for name in ["cursor", "cursor-agent", "agy"] {
            let path = tmp
                .path()
                .join(format!("{name}{}", std::env::consts::EXE_SUFFIX));
            fs::write(&path, b"fixture").unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
            }
        }
        let inventory = Inventory::from_dirs(vec![tmp.path().to_owned()]);
        for (id, command) in [("cursor", "cursor-agent"), ("antigravity-cli", "agy")] {
            let c = CLIENTS.iter().find(|c| c.id == id).unwrap();
            let found = inventory.find(c).unwrap();
            assert_eq!(found.channel, "cli");
            assert_eq!(found.path.file_stem().unwrap(), command);
        }
    }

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
