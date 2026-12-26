use anyhow::{Context, Result, ensure};
use std::{
    fs,
    path::{Path, PathBuf},
};

pub(crate) const GUIDE: &str = include_str!("../../skills/gpt-image-hub/SKILL.md");
const NAME: &str = "gpt-image-hub";
pub fn shared() -> Result<PathBuf> {
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .map(PathBuf::from)
        .context("Cannot locate home directory")?;
    ensure!(home.is_absolute(), "Expected an absolute home directory.");
    Ok(home.join(".agents").join("skills"))
}
pub fn present() -> bool {
    if super::agents::installed() {
        return true;
    }
    shared().is_ok_and(|root| {
        let dir = root.join(NAME);
        dir.join("SKILL.md").is_file()
            && ["gpt-image", "gpt-image-hub"].iter().all(|name| {
                dir.join("bin")
                    .join(format!("{name}{}", std::env::consts::EXE_SUFFIX))
                    .is_file()
            })
    })
}
pub fn install(root: &Path, hub: &Path, engine: &Path) -> Result<PathBuf> {
    ensure!(
        hub.is_file() && engine.is_file(),
        "Install the matching Hub and engine first."
    );
    let target = root.join(NAME);
    ensure!(
        !root.join("skill-registry/registry.json").try_exists()?,
        "Managed skill registry detected. Export the skill to a staging directory for registration."
    );
    ensure!(
        matches!(fs::symlink_metadata(&target),Err(ref e) if e.kind()==std::io::ErrorKind::NotFound),
        "Skill destination already exists or is inaccessible. Nothing was replaced."
    );
    fs::create_dir_all(root)?;
    let staging = tempfile::Builder::new().prefix(".hub-").tempdir_in(root)?;
    fs::write(staging.path().join("SKILL.md"), GUIDE)?;
    let bin = staging.path().join("bin");
    fs::create_dir(&bin)?;
    for (name, source) in [(NAME, hub), ("gpt-image", engine)] {
        let dest = bin.join(format!("{name}{}", std::env::consts::EXE_SUFFIX));
        let copied = fs::copy(source, &dest)?;
        ensure!(
            copied > 0 && copied == source.metadata()?.len(),
            "Incomplete skill binary."
        );
    }
    // Keep redistributable notices with the binaries, including on re-export.
    for name in ["LICENSE", "NOTICE.md", "THIRD-PARTY.txt"] {
        let notice = hub.with_file_name(name);
        if notice.is_file() {
            fs::copy(notice, bin.join(name))?;
        }
    }
    let mut entry = tempfile::TempPath::try_from_path(staging.path())?;
    entry.disable_cleanup(true);
    entry
        .persist_noclobber(&target)
        .map_err(|e| e.error)
        .context("Cannot install the directory without replacing another skill.")?;
    let _ = staging.keep();
    Ok(std::path::absolute(target)?)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn shared_files_and_conflicts() {
        let d = tempfile::tempdir().unwrap();
        let file = d.path().join("sample");
        fs::write(&file, b"offline fixture").unwrap();
        let root = d.path().join("shared");
        let target = install(&root, &file, &file).unwrap();
        assert!(target.join("SKILL.md").is_file());
        assert_eq!(fs::read_dir(target.join("bin")).unwrap().count(), 2);
        assert!(install(&root, &file, &file).is_err());
        let managed = d.path().join("managed");
        fs::create_dir_all(managed.join("skill-registry")).unwrap();
        fs::write(managed.join("skill-registry/registry.json"), "{}").unwrap();
        assert!(install(&managed, &file, &file).is_err());
        assert!(!managed.join(NAME).exists());
    }
}
