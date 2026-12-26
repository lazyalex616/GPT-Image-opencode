#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod request;
use request::{Action, Request, Result};
use serde_json::{Value, json};
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    time::timeout,
};

const FAILED: &str = "FAILED";
const NO_CLI: &str = "NO_CLI";
const NOTICES: [&str; 3] = ["LICENSE", "NOTICE.md", "THIRD-PARTY.txt"];
const LATEST: &str = "https://github.com/lazyalex616/GPT-Image-opencode/releases/latest";

fn sidecar(name: &str) -> Result<PathBuf> {
    let file = env::current_exe()
        .map_err(|_| NO_CLI)?
        .with_file_name(format!("{name}{}", env::consts::EXE_SUFFIX));
    if !file.symlink_metadata().is_ok_and(|m| m.is_file()) {
        return Err(NO_CLI);
    }
    Ok(file)
}

// The portable CLI copies notices next to itself during deployment. App bundles on
// macOS and Linux keep them under Resources, so stage one private set for that call.
fn staged(app: &tauri::AppHandle, cli: &Path) -> Result<Option<tempfile::TempDir>> {
    if NOTICES.iter().all(|n| cli.with_file_name(n).is_file()) {
        return Ok(None);
    }
    let resources = app.path().resource_dir().map_err(|_| NO_CLI)?;
    let dir = tempfile::tempdir().map_err(|_| FAILED)?;
    for name in NOTICES {
        fs::copy(resources.join(name), dir.path().join(name)).map_err(|_| NO_CLI)?;
    }
    for file in [cli.to_owned(), sidecar("gpt-image")?] {
        fs::copy(&file, dir.path().join(file.file_name().ok_or(NO_CLI)?)).map_err(|_| FAILED)?;
    }
    Ok(Some(dir))
}

// "login" deliberately requires a real terminal. Only the official client
// displays the challenge. The webview never receives codes or terminal output.
fn login(cli: &Path) -> Result<Value> {
    use std::process::Command;
    #[cfg(windows)]
    let mut child = {
        use std::os::windows::process::CommandExt;
        Command::new(cli)
            .arg("login")
            .creation_flags(0x10) // CREATE_NEW_CONSOLE
            .spawn()
            .map_err(|_| FAILED)?
    };
    #[cfg(target_os = "macos")]
    let mut child = Command::new("/usr/bin/osascript")
        .args([
            "-e",
            "on run argv",
            "-e",
            "set exePath to quoted form of (item 1 of argv)",
            "-e",
            "tell application \"Terminal\" to do script exePath & \" login\"",
            "-e",
            "tell application \"Terminal\" to activate",
            "-e",
            "end run",
        ])
        .arg(cli)
        .spawn()
        .map_err(|_| FAILED)?;
    #[cfg(target_os = "linux")]
    let mut child = [
        ("/usr/bin/x-terminal-emulator", "-e"),
        ("/usr/bin/gnome-terminal", "--"),
        ("/usr/bin/konsole", "-e"),
        ("/usr/bin/xfce4-terminal", "-x"),
        ("/usr/bin/xterm", "-e"),
    ]
    .into_iter()
    .find_map(|(bin, flag)| {
        Command::new(bin)
            .arg(flag)
            .arg(cli)
            .arg("login")
            .spawn()
            .ok()
    })
    .ok_or(FAILED)?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(json!({"started":true}))
}

async fn execute(
    cli: &Path,
    req: Request,
    folder: Option<PathBuf>,
    discard: bool,
) -> Result<Value> {
    let mut command = Command::new(cli);
    command
        .args(req.args)
        .kill_on_drop(true)
        .stdin(if req.stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(if discard {
            Stdio::null()
        } else {
            Stdio::piped()
        })
        .stderr(Stdio::null());
    if let Some(dir) = folder {
        command.arg(dir);
    }
    #[cfg(windows)]
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    #[cfg(unix)]
    {
        // Finder and desktop launchers may omit package-manager locations.
        let mut dirs: Vec<_> = env::split_paths(&env::var_os("PATH").unwrap_or_default())
            .filter(|d| d.is_absolute())
            .collect();
        dirs.extend([
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
        ]);
        if let Some(home) = env::var_os("HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
        {
            dirs.push(home.join(".local/bin"));
            dirs.push(home.join(".bun/bin"));
        }
        if let Ok(path) = env::join_paths(dirs) {
            command.env("PATH", path);
        }
    }
    let mut child = command.spawn().map_err(|_| NO_CLI)?;
    if let Some(input) = req.stdin {
        let mut pipe = child.stdin.take().ok_or(FAILED)?;
        pipe.write_all(&input).await.map_err(|_| FAILED)?;
    }
    let mut bytes = Vec::new();
    if let Some(stream) = child.stdout.take() {
        const LIMIT: u64 = 8 * 1024 * 1024;
        stream
            .take(LIMIT + 1)
            .read_to_end(&mut bytes)
            .await
            .map_err(|_| FAILED)?;
        if bytes.len() as u64 > LIMIT {
            return Err(FAILED);
        }
    }
    if !child.wait().await.map_err(|_| FAILED)?.success() {
        return Err(FAILED);
    }
    if discard {
        return Ok(json!({"ok":true}));
    }
    serde_json::from_slice(&bytes).map_err(|_| FAILED)
}

#[tauri::command]
async fn hub(app: tauri::AppHandle, action: Action, input: Option<Value>) -> Result<Value> {
    let input = input.unwrap_or_default();
    if input.is_null() {
        match action {
            Action::Platform => {
                return Ok(json!({
                    "os":env::consts::OS, "arch":env::consts::ARCH,
                    "version":env!("CARGO_PKG_VERSION")
                }));
            }
            Action::OpenRelease => {
                open::that_detached(LATEST).map_err(|_| FAILED)?;
                return Ok(json!({"ok":true}));
            }
            Action::Login => return login(&sidecar("gpt-image-hub")?),
            _ => {}
        }
    }
    let req = request::prepare(action, input)?;
    let mut cli = sidecar("gpt-image-hub")?;
    let folder = if action == Action::Export {
        let picker = app.clone();
        let file = tauri::async_runtime::spawn_blocking(move || app_picker(picker)).await;
        match file.map_err(|_| FAILED)?? {
            None => return Ok(json!({"cancelled":true})),
            Some(p) => Some(p),
        }
    } else {
        None
    };
    // The CLI hashes both executables and notices to identify the deployed runtime.
    // Scan the same bundle we deploy, otherwise every scan asks for another update.
    let stage = if matches!(
        action,
        Action::Scan | Action::Export | Action::Deploy | Action::Repair | Action::Uninstall
    ) {
        staged(&app, &cli)?
    } else {
        None
    };
    if let Some(dir) = &stage {
        cli = dir.path().join(cli.file_name().ok_or(NO_CLI)?);
    }
    let mut reply = timeout(
        Duration::from_secs(120),
        execute(&cli, req, folder, action == Action::Batch),
    )
    .await
    .map_err(|_| "TIMEOUT")??;
    if action == Action::Status {
        reply["credentialStore"] = json!(if cfg!(windows) { "windows" } else { "none" });
    }
    Ok(reply)
}

fn app_picker(app: tauri::AppHandle) -> Result<Option<PathBuf>> {
    let Some(selected) = app.dialog().file().blocking_pick_folder() else {
        return Ok(None);
    };
    let path = selected.into_path().map_err(|_| "EXPORT_FAILED")?;
    if !path.is_absolute() || !path.is_dir() || path.to_string_lossy().starts_with(r"\\") {
        return Err("EXPORT_FAILED");
    }
    Ok(Some(path))
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![hub])
        .run(tauri::generate_context!())
        .expect("Could not start GPT-Image Hub");
}
