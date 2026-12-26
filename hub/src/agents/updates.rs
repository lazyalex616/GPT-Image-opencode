//! Stable updates are fetched only on request. There is no background updater,
//! caller-provided URL, shell interpolation of paths, or in-place replacement.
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
        .timeout_global(Some(Duration::from_secs(30)))
        .timeout_connect(Some(Duration::from_secs(10)))
        .build()
        .into();
    let mut res = client
        .get(url)
        .call()
        .map_err(|_| anyhow::anyhow!("Unable to read the stable GitHub release."))?;
    ensure!(res.status() == 200, "Unexpected GitHub response.");
    res.body_mut()
        .with_config()
        .limit(limit)
        .read_to_vec()
        .map_err(|_| anyhow::anyhow!("Incomplete or oversized release asset."))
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

    // Extract only known basenames, never an archive path. The archive and the
    // checksum manifest were already checked against GitHub's asset digests.
    fn extract(zip: &Path, out: &Path) -> Result<()> {
        let script = r#"
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$z=[IO.Compression.ZipFile]::OpenRead($env:HUB_ZIP)
try {
 $prefix='GPT-Image-Hub-Windows-x64/'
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
   $s=$z.CreateEntry('GPT-Image-Hub-Windows-x64/'+$name).Open()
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
    pub(super) fn apply(info: &Value, tag: &str) -> Result<PathBuf> {
        ensure!(cfg!(target_arch = "x86_64"), "Windows x64 is required.");
        let root = home()?;
        let releases = root.join(STORE).join("releases");
        let target = releases.join(tag);
        check_dirs(&root, &target)?;
        let file = format!("gpt-image-hub-{tag}-win32-x64.zip");
        let url = format!("{RELEASES}/download/v{tag}");
        let manifest = download(&format!("{url}/SHA256SUMS"), 64 * 1024)?;
        verify_manifest(info, &manifest, &file)?;
        let bytes = download(&format!("{url}/{file}"), 64 * 1024 * 1024)?;
        ensure!(
            fingerprint(&bytes) == digest(info, &file)?,
            "ZIP checksum mismatch."
        );
        fs::create_dir_all(&releases)?;
        let mut zip = tempfile::Builder::new()
            .suffix(".zip")
            .tempfile_in(&releases)?;
        zip.write_all(&bytes)?;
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
        let targets: Vec<_> = super::super::scan()?["targets"]
            .as_array()
            .context("Unable to detect current agents.")?
            .iter()
            .filter(|row| row["installed"] == true)
            .filter_map(|row| row["id"].as_str().map(str::to_owned))
            .collect();
        activate(&target, &targets)?;
        Ok(target.join(FILES[0]))
    }
}

pub fn update(apply: bool) -> Result<Value> {
    let info: Value = serde_json::from_slice(&download(ENDPOINT, 1024 * 1024)?)?;
    let tag = latest(&info)?;
    let current = env!("CARGO_PKG_VERSION");
    let available = version(tag)? > version(current)?;
    let path: Option<PathBuf> = if apply && available {
        #[cfg(windows)]
        {
            Some(windows::apply(&info, tag)?)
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
