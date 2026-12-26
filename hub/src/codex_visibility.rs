//! Codex also discovers ~/.agents/skills, even when it isn't a deployment target.
//! A registered profile owns visibility itself. On an unmanaged installation,
//! exclude just the shared guide from existing user-local Codex profiles.
use crate::agents::{check_dirs, exists, regular};
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use std::{
    env, fs,
    io::{Read, Write},
    path::{Path, PathBuf},
};
use zeroize::Zeroizing;

#[derive(Deserialize, Default)]
struct Config {
    #[serde(default)]
    skills: Skills,
}
#[derive(Deserialize, Default)]
struct Skills {
    #[serde(default)]
    config: Vec<Rule>,
}
#[derive(Deserialize)]
struct Rule {
    path: Option<PathBuf>,
    name: Option<String>,
    enabled: Option<bool>,
}

// Do not include config data or parser excerpts in CLI errors.
fn excluded(input: &str, guide: &Path) -> Result<bool> {
    let config: Config = toml::from_str(input.trim_start_matches('\u{feff}'))
        .map_err(|_| anyhow::anyhow!("Cannot read Codex skill settings."))?;
    let mut disabled = false;
    for rule in config.skills.config {
        if rule.name.as_deref() == Some("gpt-image-hub")
            || rule.path.is_some_and(|p| {
                p == guide
                    || (cfg!(windows)
                        && p.to_string_lossy()
                            .replace('\\', "/")
                            .eq_ignore_ascii_case(&guide.to_string_lossy().replace('\\', "/")))
            })
        {
            ensure!(
                rule.enabled == Some(false),
                "Existing Codex skill preference conflicts with Hub deployment."
            );
            disabled = true;
        }
    }
    Ok(disabled)
}

struct Edit {
    path: PathBuf,
    before: Option<Zeroizing<String>>,
    suffix: String,
}
pub(crate) struct Change {
    home: PathBuf,
    edits: Vec<Edit>,
}
pub(crate) fn prepare(home: &Path) -> Result<Option<Change>> {
    let custom = env::var_os("CODEX_HOME").map(PathBuf::from);
    prepare_profiles(home, custom.as_deref())
}
fn prepare_profiles(home: &Path, custom: Option<&Path>) -> Result<Option<Change>> {
    let skills = home.join(".agents").join("skills");
    if exists(&skills.join("skill-registry/registry.json")) {
        return Ok(None);
    }
    let guide = skills.join("gpt-image-hub").join("SKILL.md");
    let mut profiles = vec![home.join(".codex")];
    if let Some(dir) = custom
        && dir.starts_with(home)
        && dir != home
        && !profiles.contains(&dir.to_path_buf())
    {
        profiles.push(dir.to_owned());
    }
    let mut edits = Vec::new();
    for dir in profiles {
        if !exists(&dir) {
            continue;
        }
        check_dirs(home, &dir)?;
        let path = dir.join("config.toml");
        let before = if exists(&path) {
            ensure!(regular(&path), "Unexpected Codex configuration file.");
            Some(Zeroizing::new(fs::read_to_string(&path)?))
        } else {
            None
        };
        let raw = before.as_ref().map_or("", |s| s.as_str());
        if excluded(raw, &guide)? {
            continue;
        }
        let name = guide.to_str().context("Expected Unicode skill path.")?;
        let nl = if raw.contains("\r\n") { "\r\n" } else { "\n" };
        let suffix = format!(
            "{nl}# GPT-Image Hub is for other clients.{nl}[[skills.config]]{nl}path = {}{nl}enabled = false{nl}",
            serde_json::to_string(name)?
        );
        let proposed = Zeroizing::new(format!("{raw}{suffix}"));
        ensure!(
            excluded(&proposed, &guide)?,
            "Unable to exclude the shared guide from Codex."
        );
        edits.push(Edit {
            path,
            before,
            suffix,
        });
    }
    Ok((!edits.is_empty()).then(|| Change {
        home: home.to_owned(),
        edits,
    }))
}

impl Change {
    pub(crate) fn apply(self) -> Result<()> {
        for Edit {
            path,
            before,
            suffix,
        } in self.edits
        {
            let parent = path.parent().context("Missing profile directory.")?;
            check_dirs(&self.home, parent)?;
            if let Some(expected) = before {
                // Append under lock to retain ownership, permissions, formatting
                // and local edits. Never replace the rest of the profile.
                ensure!(regular(&path), "Unexpected Codex configuration file.");
                let mut file = fs::File::options().read(true).append(true).open(&path)?;
                file.try_lock().context("Codex settings are busy.")?;
                let mut live = Zeroizing::new(String::new());
                file.read_to_string(&mut live)?;
                ensure!(
                    live == expected,
                    "Codex settings changed during deployment."
                );
                file.write_all(suffix.as_bytes())?;
                file.sync_all()?;
            } else {
                let mut file = tempfile::NamedTempFile::new_in(parent)?;
                file.write_all(suffix.as_bytes())?;
                file.as_file().sync_all()?;
                file.persist_noclobber(path)?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exclude_only_the_hub_guide_and_keep_existing_settings() {
        let d = tempfile::tempdir().unwrap();
        let home = d.path();
        assert!(prepare_profiles(home, None).unwrap().is_none());
        let profile = home.join(".codex");
        let custom = home.join("profiles/test");
        fs::create_dir(&profile).unwrap();
        fs::create_dir_all(&custom).unwrap();
        let file = profile.join("config.toml");
        let old = "# local settings\r\n[[skills.config]]\r\npath = 'other/SKILL.md'\r\nenabled = true\r\n";
        fs::write(&file, old).unwrap();
        let change = prepare_profiles(home, Some(&custom)).unwrap().unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), old);
        change.apply().unwrap();
        let current = fs::read_to_string(file).unwrap();
        assert!(current.starts_with(old));
        assert_eq!(current.matches("enabled = false").count(), 1);
        assert!(!current.replace("\r\n", "").contains('\n'));
        assert!(prepare_profiles(home, Some(&custom)).unwrap().is_none());
        assert!(custom.join("config.toml").is_file());
    }
    #[test]
    fn protects_modified_or_managed_configurations() {
        let d = tempfile::tempdir().unwrap();
        let home = d.path();
        let profile = home.join(".codex");
        fs::create_dir(&profile).unwrap();
        let file = profile.join("config.toml");
        fs::write(&file, "# original").unwrap();
        let change = prepare_profiles(home, None).unwrap().unwrap();
        fs::write(&file, "# edited").unwrap();
        assert!(change.apply().is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), "# edited");
        fs::write(
            &file,
            "[[skills.config]]\nname='gpt-image-hub'\nenabled=true\n",
        )
        .unwrap();
        assert!(prepare_profiles(home, None).is_err());
        fs::write(&file, "private_data = [").unwrap();
        assert!(prepare_profiles(home, None).is_err());
        let managed = home.join(".agents/skills/skill-registry");
        fs::create_dir_all(&managed).unwrap();
        fs::write(managed.join("registry.json"), "{}").unwrap();
        assert!(prepare_profiles(home, None).unwrap().is_none());
    }
}
