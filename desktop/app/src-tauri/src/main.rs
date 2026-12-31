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

#[cfg(unix)]
fn desktop_path() -> Result<std::ffi::OsString> {
    // Desktop launchers can omit package-manager paths. Sign-in and account
    // inspection must resolve the same Codex executable.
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
    env::join_paths(dirs).map_err(|_| FAILED)
}

const LOGIN_FAILED: &str = "LOGIN_FAILED";
// A slow device login can outlive the IPC call. Keep its handle to prevent
// duplicate windows and to check for a later failure on the next refresh.
struct PendingLogin {
    child: tokio::process::Child,
    started: std::time::Instant,
}

static LOGIN: tokio::sync::Mutex<Option<PendingLogin>> = tokio::sync::Mutex::const_new(None);

fn login_result(success: Option<bool>, direct: bool) -> Result<Value> {
    if success == Some(false) {
        return Err(LOGIN_FAILED);
    }
    // Only a directly launched Hub CLI confirms the account before exiting.
    // Terminal launchers can exit while the user is still signing in.
    Ok(json!({"started":true, "subscription":direct && success == Some(true)}))
}

fn poll_login(child: &mut Option<PendingLogin>) -> Option<bool> {
    let login = child.as_mut()?;
    let success = match login.child.try_wait() {
        Ok(Some(status)) => status.success(),
        // Release a persistent terminal after the CLI device-code deadline,
        // without closing any external window or terminating a user process.
        Ok(None) if login.started.elapsed() < Duration::from_secs(915) => return None,
        _ => false,
    };
    *child = None;
    Some(success)
}

// "login" deliberately requires a real terminal. Only the official client
// displays the challenge. The webview never receives codes or terminal output.
async fn login(cli: &Path) -> Result<Value> {
    let mut pending = LOGIN.lock().await;
    if let Some(success) = poll_login(&mut pending) {
        return login_result(Some(success), cfg!(windows));
    }
    if pending.is_some() {
        return login_result(None, false);
    }
    #[cfg(windows)]
    let mut child = Command::new(cli)
        .arg("login")
        .creation_flags(0x10) // CREATE_NEW_CONSOLE
        .spawn()
        .map_err(|_| LOGIN_FAILED)?;
    #[cfg(target_os = "macos")]
    let mut child = Command::new("/usr/bin/osascript")
        .args([
            "-e",
            "on run argv",
            "-e",
            "set exePath to quoted form of (item 1 of argv)",
            "-e",
            "set searchPath to quoted form of (item 2 of argv)",
            "-e",
            "set launchLine to \"PATH=\" & searchPath & \" \" & exePath & \" login\"",
            "-e",
            "tell application \"Terminal\" to do script launchLine",
            "-e",
            "tell application \"Terminal\" to activate",
            "-e",
            "end run",
        ])
        .arg(cli)
        .arg(desktop_path()?)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| LOGIN_FAILED)?;
    #[cfg(target_os = "linux")]
    let mut child = {
        let path = desktop_path()?;
        [
            ("/usr/bin/x-terminal-emulator", "-e"),
            ("/usr/bin/gnome-terminal", "--"),
            ("/usr/bin/konsole", "-e"),
            ("/usr/bin/xfce4-terminal", "-x"),
            ("/usr/bin/xterm", "-e"),
        ]
        .into_iter()
        .find_map(|(bin, flag)| {
            Command::new(bin)
                .env("PATH", &path)
                .arg(flag)
                .arg(cli)
                .arg("login")
                .spawn()
                .ok()
        })
        .ok_or(LOGIN_FAILED)?
    };
    let seconds = if cfg!(target_os = "macos") { 90 } else { 8 };
    match timeout(Duration::from_secs(seconds), child.wait()).await {
        Ok(exit) => login_result(
            Some(exit.map_err(|_| LOGIN_FAILED)?.success()),
            cfg!(windows),
        ),
        // macOS can still be asking permission to control Terminal. Do not
        // report that the login window opened if the launcher timed out.
        Err(_) if cfg!(target_os = "macos") => Err("TIMEOUT"),
        Err(_) => {
            *pending = Some(PendingLogin {
                child,
                started: std::time::Instant::now(),
            });
            login_result(None, false)
        }
    }
}

async fn execute(
    cli: &Path,
    req: Request,
    folder: Option<PathBuf>,
    discard: bool,
) -> Result<Value> {
    let mut command = Command::new(cli);
    if req.args.contains(&"--desktop") {
        command.env("GPT_IMAGE_MANAGER_PID", std::process::id().to_string());
    }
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
    command.env("PATH", desktop_path()?);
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
            Action::Login => return login(&sidecar("gpt-image-hub")?).await,
            _ => {}
        }
    }
    let input = if action == Action::ApplyUpdate
        && input == json!({"quiet":true})
        && app
            .get_webview_window("main")
            .is_some_and(|window| window.is_visible().unwrap_or(true))
    {
        Value::Null
    } else {
        input
    };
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
        Action::Scan
            | Action::Export
            | Action::Deploy
            | Action::Repair
            | Action::Uninstall
            | Action::Manage
    ) {
        staged(&app, &cli)?
    } else {
        None
    };
    if let Some(dir) = &stage {
        cli = dir.path().join(cli.file_name().ok_or(NO_CLI)?);
    }
    let mut reply = timeout(
        Duration::from_secs(if action == Action::ApplyUpdate {
            300
        } else {
            120
        }),
        execute(&cli, req, folder, action == Action::Batch),
    )
    .await
    .map_err(|_| "TIMEOUT")??;
    if action == Action::Status {
        let mut pending = LOGIN.lock().await;
        let failed = poll_login(&mut pending) == Some(false);
        let signed_in = reply["subscription"] == true;
        if signed_in {
            *pending = None;
        }
        reply["loginPending"] = json!(!signed_in && pending.is_some());
        reply["loginFailed"] = json!(!signed_in && failed);
        reply["credentialStore"] = json!(if cfg!(windows) { "windows" } else { "none" });
    }
    // The NSIS installer updates its own per-user installation. MSI deployments
    // are maintained by Windows Installer instead.
    if cfg!(windows) && matches!(action, Action::Preferences | Action::SavePreferences) {
        reply["canApplyUpdate"] = json!(cli.with_file_name("uninstall.exe").is_file());
    }
    if action == Action::ApplyUpdate && reply["installed"] == true {
        app.exit(0);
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

fn startup_tray(app: &tauri::App) -> tauri::Result<()> {
    use tauri::{menu::MenuBuilder, tray::TrayIconBuilder};
    let menu = MenuBuilder::new(app)
        .text("show", "打开 / Open GPT-Image Hub")
        .text("exit", "退出 / Quit")
        .build()?;
    let mut tray = TrayIconBuilder::new().tooltip("GPT-Image Hub").menu(&menu);
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.on_menu_event(|app, event| match event.id.as_ref() {
        "show" => {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }
        "exit" => app.exit(0),
        _ => {}
    })
    .build(app)?;
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let silent = env::args_os().any(|arg| arg == "--silent");
            if (!silent || startup_tray(app).is_err())
                && let Some(window) = app.get_webview_window("main")
            {
                window.show()?;
            }
            Ok(())
        })
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![hub])
        .run(tauri::generate_context!())
        .expect("Could not start GPT-Image Hub");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn launcher_success_is_not_account_confirmation() {
        assert_eq!(
            login_result(Some(true), false).unwrap()["subscription"],
            false
        );
        assert_eq!(login_result(None, true).unwrap()["subscription"], false);
        assert_eq!(
            login_result(Some(true), true).unwrap()["subscription"],
            true
        );
    }

    #[test]
    fn terminal_and_cli_failures_are_reported() {
        for direct in [true, false] {
            assert_eq!(login_result(Some(false), direct), Err(LOGIN_FAILED));
        }
    }
}
