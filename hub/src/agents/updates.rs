//! Stable updates for the desktop managers. The desktop schedules checks;
//! this CLI verifies the release and activates its already enabled integrations.
use super::*;
use std::time::Duration;
const ENDPOINT: &str =
    "https://api.github.com/repos/lazyalex616/GPT-Image-opencode/releases/latest";
const RELEASES: &str = "https://github.com/lazyalex616/GPT-Image-opencode/releases";

pub(super) fn version(s: &str) -> Result<[u32; 3]> {
    let mut parts = s.split('.');
    let mut numeric = [0; 3];
    for n in &mut numeric {
        let part = parts.next().context("Invalid release version.")?;
        *n = part.parse()?;
        ensure!(n.to_string() == part, "Invalid version component.");
    }
    ensure!(parts.next().is_none(), "Expected a stable release.");
    Ok(numeric)
}

fn latest(info: &Value) -> Result<&str> {
    ensure!(
        info["draft"] == false && info["prerelease"] == false,
        "Expected a stable public release."
    );
    let tag = info["tag_name"]
        .as_str()
        .and_then(|s| s.strip_prefix('v'))
        .context("Invalid release tag.")?;
    version(tag)?;
    Ok(tag)
}
fn download(url: &str, limit: u64) -> Result<Vec<u8>> {
    let client: ureq::Agent = ureq::Agent::config_builder()
        .proxy(None)
        .https_only(true)
        .max_redirects(3)
        .user_agent(concat!("GPT-Image-Hub/", env!("CARGO_PKG_VERSION")))
        .timeout_global(Some(Duration::from_secs(45)))
        .timeout_connect(Some(Duration::from_secs(10)))
        .build()
        .into();
    let mut res = match client.get(url).call() {
        Ok(response) => response,
        Err(ureq::Error::StatusCode(status)) if github_limit(url, status) => {
            return release_via_gh(limit);
        }
        Err(_) => bail!("Unable to read the stable GitHub release."),
    };
    ensure!(res.status() == 200, "Unexpected GitHub response.");
    res.body_mut()
        .with_config()
        .limit(limit)
        .read_to_vec()
        .map_err(|_| anyhow::anyhow!("Incomplete or oversized release asset."))
}

fn github_limit(url: &str, status: u16) -> bool {
    url == ENDPOINT && matches!(status, 403 | 429)
}

// Shared public IPs can exhaust GitHub's anonymous quota. Let the installed
// GitHub CLI handle its own authentication for the same public metadata.
fn release_via_gh(limit: u64) -> Result<Vec<u8>> {
    use std::process::{Command, Stdio};
    #[cfg(windows)]
    let gh = PathBuf::from(env::var_os("ProgramFiles").context("Missing Program Files.")?)
        .join("GitHub CLI/gh.exe");
    #[cfg(not(windows))]
    let gh = ["/usr/bin/gh", "/opt/homebrew/bin/gh", "/usr/local/bin/gh"]
        .into_iter()
        .map(PathBuf::from)
        .find(|p| p.is_file())
        .context("GitHub is rate limiting update checks.")?;
    ensure!(
        gh.is_absolute() && gh.is_file(),
        "GitHub is rate limiting update checks."
    );
    let mut command = Command::new(gh);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let result = command
        .args([
            "api",
            "--hostname",
            "github.com",
            "repos/lazyalex616/GPT-Image-opencode/releases/latest",
        ])
        .env("GH_PROMPT_DISABLED", "1")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()?;
    ensure!(
        result.status.success() && result.stdout.len() as u64 <= limit,
        "GitHub is rate limiting update checks."
    );
    Ok(result.stdout)
}
#[cfg(any(windows, test))]
fn digest<'a>(info: &'a Value, file: &str) -> Result<&'a str> {
    let mut matches = info["assets"]
        .as_array()
        .context("No release assets.")?
        .iter()
        .filter(|a| a["name"] == file);
    let checksum = matches
        .next()
        .and_then(|entry| entry["digest"].as_str())
        .and_then(|d| d.strip_prefix("sha256:"))
        .context("Missing GitHub SHA-256.")?;
    ensure!(
        valid_id(checksum) && matches.next().is_none(),
        "Invalid GitHub SHA-256."
    );
    Ok(checksum)
}
#[cfg(any(windows, test))]
fn verify_manifest(info: &Value, manifest: &[u8], file: &str) -> Result<()> {
    ensure!(
        fingerprint(manifest) == digest(info, "SHA256SUMS")?,
        "Release manifest checksum mismatch."
    );
    let mut rows = std::str::from_utf8(manifest)?
        .lines()
        .filter_map(|l| l.split_once("  "))
        .filter(|(_, n)| *n == file);
    ensure!(
        rows.next() == Some((digest(info, file)?, file)) && rows.next().is_none(),
        "Release package checksum mismatch."
    );
    Ok(())
}

#[cfg(windows)]
mod windows {
    use super::*;
    use std::{
        os::windows::process::CommandExt,
        process::{Command, Stdio},
    };
    const FILES: [&str; 7] = [
        "GPT-Image-Hub-Desktop.exe",
        "gpt-image-hub.exe",
        "gpt-image.exe",
        "LICENSE",
        "NOTICE.md",
        "README.md",
        "THIRD-PARTY.txt",
    ];
    const ARCH: &str = if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        "x64"
    };

    // Extract only known basenames, never an archive path. The archive and the
    // checksum manifest were already checked against GitHub's asset digests.
    fn extract(zip: &Path, out: &Path) -> Result<()> {
        let script = r#"
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$z=[IO.Compression.ZipFile]::OpenRead($env:HUB_ZIP)
try {
 $prefix=$env:HUB_PREFIX
 $names=$env:HUB_NAMES.Split('|')
 foreach ($item in $z.Entries) {
   $name=$item.Name
   if ($item.FullName -cne ($prefix+$name) -or $names -cnotcontains $name -or $item.Length -lt 1 -or $item.Length -gt 67108864) { throw 'Unexpected member' }
   [IO.Compression.ZipFileExtensions]::ExtractToFile($item, [IO.Path]::Combine($env:HUB_DIR,$name), $false)
 }
} finally { $z.Dispose() }
"#;
        let system =
            PathBuf::from(env::var_os("SystemRoot").context("Missing Windows directory.")?);
        ensure!(system.is_absolute(), "Invalid Windows directory.");
        let status = Command::new(system.join("System32/WindowsPowerShell/v1.0/powershell.exe"))
            .args([
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                script,
            ])
            .current_dir(out)
            .env_clear()
            .env("SystemRoot", &system)
            .env("WINDIR", &system)
            .env("TEMP", out)
            .env("TMP", out)
            .env("HUB_ZIP", zip)
            .env("HUB_DIR", out)
            .env("HUB_PREFIX", format!("GPT-Image-Hub-Windows-{ARCH}/"))
            .env("HUB_NAMES", FILES.join("|"))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(0x08000000)
            .status()?;
        ensure!(status.success(), "Invalid Windows archive.");
        Ok(())
    }
    fn package_id(path: &Path) -> Result<String> {
        let list: Vec<_> = FILES
            .iter()
            .map(|&n| (n.to_owned(), path.join(n)))
            .collect();
        ensure!(
            fs::read_dir(path)?.count() == FILES.len(),
            "Unexpected package files."
        );
        digest_files(&list)
    }
    #[test]
    fn windows_zip_extracts_only_allowlisted_names() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("本地 fixture");
        fs::create_dir(&source).unwrap();
        let zip = root.path().join("release.zip");
        let script = r#"
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$z=[IO.Compression.ZipFile]::Open($env:HUB_ZIP, [IO.Compression.ZipArchiveMode]::Create)
try {
 foreach ($name in $env:HUB_NAMES.Split('|')) {
   $s=$z.CreateEntry($env:HUB_PREFIX+$name).Open()
   try { $s.WriteByte(65) } finally { $s.Dispose() }
 }
} finally { $z.Dispose() }
"#;
        let ps = PathBuf::from(env::var_os("SystemRoot").unwrap())
            .join("System32/WindowsPowerShell/v1.0/powershell.exe");
        let status = Command::new(ps)
            .args([
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                script,
            ])
            .current_dir(root.path())
            .env("HUB_ZIP", &zip)
            .env("HUB_PREFIX", format!("GPT-Image-Hub-Windows-{ARCH}/"))
            .env("HUB_NAMES", FILES.join("|"))
            .creation_flags(0x08000000)
            .status()
            .unwrap();
        assert!(status.success());
        extract(&zip, &source).unwrap();
        assert!(package_id(&source).is_ok());
        assert!(extract(&zip, &source).is_err());
        fs::write(source.join("other"), "unrelated").unwrap();
        assert!(package_id(&source).is_err());
    }

    fn activate(source: &Path, targets: &[String]) -> Result<()> {
        if targets.is_empty() {
            return Ok(());
        }
        let mut cmd = Command::new(source.join("gpt-image-hub.exe"));
        cmd.arg("agents")
            .arg("deploy")
            .arg("--stdin")
            .current_dir(source)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .creation_flags(0x08000000);
        let mut child = cmd.spawn()?;
        let input = child.stdin.take().context("Cannot activate update.")?;
        let written = serde_json::to_writer(input, &json!({"targets":targets}));
        let output = child.wait_with_output()?;
        written?;
        ensure!(
            output.status.success(),
            "New manager installed. Could not switch the active tools."
        );
        let summary: Value = serde_json::from_slice(&output.stdout)?;
        ensure!(
            summary["results"].as_array().is_some_and(
                |rows| rows.len() == targets.len() && rows.iter().all(|r| r["success"] == true)
            ),
            "Review the deployment results in the new manager."
        );
        Ok(())
    }
    fn asset(info: &Value, tag: &str, manifest: &[u8], suffix: &str) -> Result<Vec<u8>> {
        let file = format!("gpt-image-hub-{tag}-win32-{ARCH}{suffix}");
        verify_manifest(info, manifest, &file)?;
        let bytes = download(
            &format!("{RELEASES}/download/v{tag}/{file}"),
            128 * 1024 * 1024,
        )?;
        ensure!(
            fingerprint(&bytes) == digest(info, &file)?,
            "Downloaded release checksum mismatch."
        );
        Ok(bytes)
    }

    fn stage(tag: &str, bytes: &[u8]) -> Result<PathBuf> {
        let root = home()?;
        let releases = root.join(STORE).join("releases");
        let target = releases.join(tag);
        check_dirs(&root, &target)?;
        fs::create_dir_all(&releases)?;
        let mut zip = tempfile::Builder::new()
            .suffix(".zip")
            .tempfile_in(&releases)?;
        zip.write_all(bytes)?;
        zip.as_file().sync_all()?;
        let zip = zip.into_temp_path();
        let staged = tempfile::tempdir_in(&releases)?;
        extract(&zip, staged.path())?;
        let id = package_id(staged.path())?;
        if !exists(&target) {
            let mut entry = tempfile::TempPath::try_from_path(staged.path())?;
            entry.disable_cleanup(true);
            entry.persist_noclobber(&target).map_err(|e| e.error)?;
            let _ = staged.keep();
        }
        check_dirs(&root, &target)?;
        ensure!(
            package_id(&target)? == id,
            "Installed package differs from the verified release."
        );
        Ok(target)
    }

    fn powershell(script: &str) -> Result<Command> {
        let root = PathBuf::from(env::var_os("SystemRoot").context("Missing system directory.")?);
        let mut command = Command::new(root.join("System32/WindowsPowerShell/v1.0/powershell.exe"));
        command
            .creation_flags(0x08000000)
            .args([
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                script,
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        Ok(command)
    }

    // A Windows child can inherit the original pipe handles in addition to
    // its redirected standard streams. The old GUI reads until EOF. Keeping
    // either writer in the new tray process would keep the old GUI alive.
    fn isolate_pipes() -> Result<()> {
        use windows_sys::Win32::{
            Foundation::{HANDLE_FLAG_INHERIT, INVALID_HANDLE_VALUE, SetHandleInformation},
            Storage::FileSystem::{FILE_TYPE_PIPE, GetFileType},
            System::Console::{
                GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
            },
        };
        for stream in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
            // These are borrowed process handles. Keep them open to send the
            // result back to our caller, clearing only the inheritance bit.
            let handle = unsafe { GetStdHandle(stream) };
            if !handle.is_null()
                && handle != INVALID_HANDLE_VALUE
                && unsafe { GetFileType(handle) } == FILE_TYPE_PIPE
                && unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0) } == 0
            {
                return Err(std::io::Error::last_os_error().into());
            }
        }
        Ok(())
    }

    #[test]
    fn tray_handoff_releases_the_callers_pipes() {
        use std::{thread, time::Instant};
        const ROLE: &str = "HUB_TEST_PIPE_ROLE";
        const DIR: &str = "HUB_TEST_PIPE_DIR";
        let child = || {
            let mut c = Command::new(env::current_exe().unwrap());
            c.args([
                "--exact",
                "agents::updates::windows::tray_handoff_releases_the_callers_pipes",
                "--nocapture",
            ])
            .stdin(Stdio::null())
            .creation_flags(0x08000000);
            c
        };
        match env::var(ROLE).as_deref() {
            Ok("tray") => {
                let dir = PathBuf::from(env::var_os(DIR).unwrap());
                fs::write(dir.join("running"), "").unwrap();
                let begin = Instant::now();
                while !dir.join("exit").exists() && begin.elapsed() < Duration::from_secs(15) {
                    thread::sleep(Duration::from_millis(25));
                }
                let _ = fs::write(dir.join("done"), "");
                return;
            }
            Ok("updater") => {
                isolate_pipes().unwrap();
                let tray = child()
                    .env(ROLE, "tray")
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
                    .unwrap();
                drop(tray);
                println!("handover");
                return;
            }
            _ => {}
        }
        let dir = tempfile::tempdir().unwrap();
        let runner = child()
            .env(ROLE, "updater")
            .env(DIR, dir.path())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let reader = thread::spawn(move || runner.wait_with_output().unwrap());
        let wait = |file: &str| {
            let start = Instant::now();
            while !dir.path().join(file).exists() && start.elapsed() < Duration::from_secs(5) {
                thread::sleep(Duration::from_millis(25));
            }
            assert!(dir.path().join(file).exists());
        };
        wait("running");
        let start = Instant::now();
        while !reader.is_finished() && start.elapsed() < Duration::from_secs(3) {
            thread::sleep(Duration::from_millis(25));
        }
        let released = reader.is_finished() && !dir.path().join("done").exists();
        fs::write(dir.path().join("exit"), "").unwrap();
        wait("done");
        let output = reader.join().unwrap();
        assert!(
            output.status.success() && String::from_utf8_lossy(&output.stdout).contains("handover")
        );
        assert!(released, "The replacement kept the updater's pipe open.");
    }

    fn portable(manager: &Path, quiet: bool) -> Result<()> {
        crate::desktop::refresh_startup(manager)?;
        let previous = env::current_exe()?.with_file_name(FILES[0]);
        let script = r#"
$ErrorActionPreference='Stop'
$ws=New-Object -ComObject WScript.Shell
foreach ($place in 'Programs','DesktopDirectory') {
    $folder=[Environment]::GetFolderPath($place)
    if (!$folder) {continue}
    $path=Join-Path $folder 'GPT-Image Hub.lnk'
    if ($place -ne 'Programs' -and !(Test-Path -LiteralPath $path)) {continue}
    $link=$ws.CreateShortcut($path)
    if (!$link.TargetPath -or $link.TargetPath -eq $env:HUB_PREVIOUS) {
        $link.TargetPath=$env:HUB_NEW
        $link.WorkingDirectory=[IO.Path]::GetDirectoryName($env:HUB_NEW)
        $link.IconLocation=$env:HUB_NEW+',0'
        $link.Save()
    }
}
"#;
        let status = powershell(script)?
            .env("HUB_PREVIOUS", previous)
            .env("HUB_NEW", manager)
            .status()?;
        ensure!(status.success(), "Unable to update the desktop shortcut.");
        let mut command = Command::new(manager);
        if quiet {
            command.arg("--silent");
        }
        command
            .current_dir(manager.parent().context("Missing release folder.")?)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        Ok(())
    }

    fn installer(manager: &Path, quiet: bool, bytes: &[u8]) -> Result<()> {
        let pid = env::var("GPT_IMAGE_MANAGER_PID")?.parse::<u32>()?;
        let dir = tempfile::tempdir()?;
        let setup = dir.path().join("HubSetup.exe");
        fs::write(&setup, bytes)?;
        // Meet the installer only after the calling Hub and its CLI have exited.
        let script = r#"
$ErrorActionPreference='Stop'
try {
    foreach ($id in @($env:HUB_MANAGER_PID,$env:HUB_CLI_PID)) {
        $app=Get-Process -Id $id -ErrorAction SilentlyContinue
        if ($app -and !$app.WaitForExit(60000)) {throw 'Hub did not exit'}
    }
    if ((Get-FileHash -LiteralPath $env:HUB_SETUP -Algorithm SHA256).Hash -ne $env:HUB_DIGEST) {throw 'Checksum mismatch'}
    $dest=[IO.Path]::GetDirectoryName($env:HUB_MANAGER)
    $p=Start-Process -FilePath $env:HUB_SETUP -ArgumentList ('/S /UPDATE /D='+$dest) -PassThru -Wait
    if ($p.ExitCode -ne 0) {throw 'Installer failed'}
    if ($env:HUB_QUIET -eq '1') {Start-Process -FilePath $env:HUB_MANAGER -ArgumentList '--silent'}
    else {Start-Process -FilePath $env:HUB_MANAGER}
} catch {
    if ($env:HUB_QUIET -ne '1') {Start-Process 'https://github.com/lazyalex616/GPT-Image-opencode/releases/latest'}
} finally {
    Remove-Item -LiteralPath $env:HUB_SETUP -Force
    [IO.Directory]::Delete([IO.Path]::GetDirectoryName($env:HUB_SETUP))
}
"#;
        powershell(script)?
            .env("HUB_MANAGER_PID", pid.to_string())
            .env("HUB_CLI_PID", std::process::id().to_string())
            .env("HUB_MANAGER", manager)
            .env("HUB_SETUP", setup)
            .env("HUB_DIGEST", fingerprint(bytes))
            .env("HUB_QUIET", if quiet { "1" } else { "0" })
            .current_dir(env::temp_dir())
            .spawn()?;
        let _ = dir.keep();
        Ok(())
    }

    pub(super) fn apply(info: &Value, tag: &str, quiet: bool, desktop: bool) -> Result<PathBuf> {
        isolate_pipes()?;
        let manifest = download(&format!("{RELEASES}/download/v{tag}/SHA256SUMS"), 64 * 1024)?;
        let targets: Vec<_> = super::super::scan()?["targets"]
            .as_array()
            .context("Unable to detect current agents.")?
            .iter()
            .filter(|row| row["installed"] == true && row["enabled"] == true)
            .filter_map(|row| row["id"].as_str().map(str::to_owned))
            .collect();
        let installed = env::current_exe()?.with_file_name("gpt-image-hub-desktop.exe");
        let setup = if desktop {
            ensure!(
                installed.is_file()
                    && installed.with_file_name("uninstall.exe").is_file()
                    && env::var("GPT_IMAGE_MANAGER_PID").is_ok(),
                "Start the installed manager first."
            );
            Some(asset(info, tag, &manifest, "-setup.exe")?)
        } else {
            None
        };
        if !desktop || !targets.is_empty() {
            let target = stage(tag, &asset(info, tag, &manifest, ".zip")?)?;
            activate(&target, &targets)?;
            if !desktop {
                let manager = target.join(FILES[0]);
                portable(&manager, quiet)?;
                return Ok(manager);
            }
        }
        installer(&installed, quiet, &setup.context("Missing installer.")?)?;
        Ok(installed)
    }
}

pub fn update(apply: bool, quiet: bool, desktop: bool) -> Result<Value> {
    #[cfg(not(windows))]
    let _ = (quiet, desktop);
    let info: Value = serde_json::from_slice(&download(ENDPOINT, 1024 * 1024)?)?;
    let tag = latest(&info)?;
    let current = env!("CARGO_PKG_VERSION");
    let available = version(tag)? > version(current)?;
    let path: Option<PathBuf> = if apply && available {
        #[cfg(windows)]
        {
            Some(windows::apply(&info, tag, quiet, desktop)?)
        }
        #[cfg(not(windows))]
        bail!("Download the archive for your platform from {RELEASES}/tag/v{tag}.")
    } else {
        None
    };
    Ok(
        json!({"current":current,"version":tag,"available":available,"installed":path.is_some(),"managerPath":path,"url":format!("{RELEASES}/tag/v{tag}")}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn github_cli_is_only_used_for_rate_limited_release_metadata() {
        assert!(github_limit(ENDPOINT, 403));
        assert!(github_limit(ENDPOINT, 429));
        assert!(!github_limit(RELEASES, 403));
        assert!(!github_limit(ENDPOINT, 404));
        assert!(!github_limit(ENDPOINT, 500));
    }
    #[test]
    fn validate_release_and_double_check_digest() {
        let hash = fingerprint(b"verified");
        let manifest = format!("{hash}  package.zip\n");
        let mut info = json!({"tag_name":"v1.10.3","draft":false,"prerelease":false,
            "assets":[{"name":"package.zip","digest":format!("sha256:{hash}")},
                      {"name":"SHA256SUMS","digest":format!("sha256:{}",fingerprint(manifest.as_bytes()))}]});
        assert!(version(latest(&info).unwrap()).unwrap() > version("1.9.10").unwrap());
        verify_manifest(&info, manifest.as_bytes(), "package.zip").unwrap();
        assert!(verify_manifest(&info, b"bad", "package.zip").is_err());
        info["assets"][0]["digest"] = json!(format!("sha256:{}", fingerprint(b"bad")));
        assert!(verify_manifest(&info, manifest.as_bytes(), "package.zip").is_err());
        for invalid in [
            "1.0",
            "01.2.3",
            "1.2.3-rc.1",
            "1.2.3/../../a",
            "+1.0.0",
            "1.0.0.1",
        ] {
            assert!(version(invalid).is_err());
        }
        info["draft"] = json!(true);
        assert!(latest(&info).is_err());
    }
}
