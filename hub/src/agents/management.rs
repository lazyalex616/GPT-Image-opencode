//! Each managed integration uses the same runtime. Switching off one consumer
//! withdraws only its own link/guide and stops its labeled Hub jobs.
use super::*;
use serde::Serialize;
use std::collections::BTreeMap;

pub(super) const FILE: &str = "agents.json";

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Preference {
    Enabled,
    Disabled,
    Removed,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Choices {
    // Before explicit selection, these clients all discovered the shared guide.
    legacy: bool,
    agents: BTreeMap<String, Preference>,
}
impl Choices {
    pub(super) fn load(home: &Path, legacy: bool) -> Result<Self> {
        let dir = home.join(STORE);
        check_dirs(home, &dir)?;
        let path = dir.join(FILE);
        if !exists(&path) {
            return Ok(Self {
                legacy,
                agents: BTreeMap::new(),
            });
        }
        serde_json::from_str(&read_small(&path)?).context("Cannot read Hub agent settings.")
    }
    pub(super) fn explicit(&self, c: &Client) -> Option<Preference> {
        self.agents.get(c.id).copied()
    }
    pub(super) fn get(&self, c: &Client) -> Option<Preference> {
        self.explicit(c).or_else(|| {
            (self.legacy
                && matches!(
                    c.id,
                    "opencode"
                        | "cursor"
                        | "grok"
                        | "qwen"
                        | "gemini"
                        | "copilot"
                        | "claude"
                        | "trae-cn"
                ))
            .then_some(Preference::Enabled)
        })
    }
    pub(super) fn selected(&self, c: &Client) -> bool {
        matches!(
            self.get(c),
            Some(Preference::Enabled | Preference::Disabled)
        )
    }
    fn set(&mut self, d: &Deployment, c: &Client, status: Preference) -> Result<()> {
        let mut next = self.clone();
        next.agents.insert(c.id.to_owned(), status);
        atomic(&d.store.join(FILE), &serde_json::to_vec(&next)?)?;
        *self = next;
        Ok(())
    }
}

fn client(id: &str) -> Result<&'static Client> {
    CLIENTS
        .iter()
        .find(|c| c.id == id)
        .context("Unknown agent.")
}

// CLI jobs and portable exports also work without a managed deployment.
// An agent label is routing metadata, not an authenticated process identity.
pub fn require_enabled(id: Option<&str>) -> Result<()> {
    let Some(id) = id else {
        return Ok(());
    };
    if matches!(id, "cli" | "other") {
        return Ok(());
    }
    let c = client(id)?;
    if c.kind == Kind::Import {
        return Ok(());
    }
    let root = home()?;
    let choices = Choices::load(&root, false)?;
    let enabled = match choices.get(c) {
        Some(Preference::Enabled) => true,
        Some(Preference::Disabled | Preference::Removed) => false,
        None => c.kind != Kind::Private && !exists(&root.join(STORE).join(FILE)),
    };
    ensure!(
        enabled,
        "This agent is disabled. Enable it in GPT-Image Hub."
    );
    Ok(())
}

impl Deployment {
    pub(super) fn verify_destination(&self, c: &Client) -> Result<()> {
        if c.private.is_empty() {
            return Ok(());
        }
        let path = self.alias(c);
        check_dirs(
            &self.home,
            path.parent().context("Missing skill directory.")?,
        )?;
        if c.kind == Kind::Private {
            check_dirs(&self.home, &path)?;
            if owned(&path)?.is_some() {
                ensure!(
                    read_small(&self.link_marker(c))? == NAME,
                    "Client guide not owned by Hub."
                );
                for entry in fs::read_dir(path)? {
                    let name = entry?.file_name();
                    ensure!(
                        name == "SKILL.md" || name == MARKER,
                        "Additional client files found."
                    );
                }
            }
        } else if exists(&path) {
            ensure!(same_dir(&path, &self.guide), "Client skill conflict.");
            if c.kind == Kind::Alias {
                ensure!(
                    link(&path.symlink_metadata()?) && read_small(&self.link_marker(c))? == NAME,
                    "Client link not owned by Hub."
                );
            }
        }
        if matches!(c.kind, Kind::Alias | Kind::Private) && exists(&self.link_marker(c)) {
            ensure!(
                read_small(&self.link_marker(c))? == NAME,
                "Unexpected ownership record."
            );
        }
        Ok(())
    }

    // A real private guide keeps Codex opt-in independent of an existing
    // [[skills.config]] exclusion on the shared guide's canonical path.
    pub(super) fn write_private(&self, c: &Client) -> Result<()> {
        let path = self.alias(c);
        let text = owned(&path)?;
        if text.as_deref() == Some(canonical_guide(skill::GUIDE).as_str()) {
            return Ok(());
        }
        if text.is_none() {
            fs::create_dir_all(path.parent().context("Missing skill parent.")?)?;
            fs::create_dir(&path)?;
        }
        atomic(&self.link_marker(c), NAME.as_bytes())?;
        atomic(&path.join("SKILL.md"), skill::GUIDE.as_bytes())?;
        atomic(
            &path.join(MARKER),
            format!(
                "hub-v1:{}",
                fingerprint(canonical_guide(skill::GUIDE).as_bytes())
            )
            .as_bytes(),
        )
    }

    pub(super) fn disconnect(&self, c: &Client) -> Result<()> {
        if !matches!(c.kind, Kind::Alias | Kind::Private) {
            return Ok(());
        }
        self.verify_destination(c)?;
        let path = self.alias(c);
        if exists(&path) {
            if c.kind == Kind::Private {
                fs::remove_file(path.join("SKILL.md"))?;
                fs::remove_file(path.join(MARKER))?;
                fs::remove_dir(path)?;
            } else {
                #[cfg(windows)]
                {
                    junction::delete(&path)?;
                    if exists(&path) {
                        ensure!(
                            !link(&path.symlink_metadata()?),
                            "Unexpected junction remnant."
                        );
                        fs::remove_dir(path)?;
                    }
                }
                #[cfg(unix)]
                fs::remove_file(path)?;
            }
        }
        if exists(&self.link_marker(c)) {
            fs::remove_file(self.link_marker(c))?;
        }
        Ok(())
    }

    pub(super) fn install_target(
        &self,
        c: &Client,
        prefs: &mut Choices,
        enable: bool,
    ) -> Result<()> {
        if !enable && prefs.get(c) == Some(Preference::Disabled) {
            return Ok(());
        }
        self.connect(c)?;
        prefs.set(self, c, Preference::Enabled)
    }

    fn manage_target(&self, c: &Client, op: &str) -> Result<Value> {
        let _lock = self.lock()?;
        let state = self.preflight()?;
        let row = self.row(c, Some("selected"), Some(&state));
        ensure!(row["canManage"] == true, "Client skill conflict.");
        let mut prefs = state.choices;
        let reason = match op {
            "install" | "enable" => {
                self.apply()?;
                self.install_target(c, &mut prefs, true)?;
                if op == "enable" {
                    "enabled"
                } else {
                    "installed"
                }
            }
            "disable" | "uninstall" => {
                let remove = op == "uninstall";
                ensure!(
                    remove || row["installed"] == true,
                    "This agent is not installed."
                );
                self.disconnect(c)?;
                prefs.set(
                    self,
                    c,
                    if remove {
                        Preference::Removed
                    } else {
                        Preference::Disabled
                    },
                )?;
                if remove { "uninstalled" } else { "disabled" }
            }
            _ => bail!("Unknown agent operation."),
        };
        Ok(json!({"id":c.id,"success":true,"reasonCode":reason,"reason":reason_text(reason)}))
    }
}

pub fn manage(id: &str, op: &str) -> Result<Value> {
    let c = client(id)?;
    ensure!(
        c.kind != Kind::Import,
        "This client requires manual import."
    );
    ensure!(
        discovery::Inventory::new().find(c).is_some(),
        "Client not detected."
    );
    match op {
        "install" | "enable" => {
            let engine = media::sibling()?;
            media::require_engine(&engine)?;
            media::require_gif_support(&engine)?;
        }
        "disable" | "uninstall" => {}
        _ => bail!("Unknown agent operation."),
    }
    Deployment::local()?.manage_target(c, op)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> (tempfile::TempDir, Deployment) {
        let tmp = tempfile::tempdir().unwrap();
        for (_, path) in bundle(tmp.path()) {
            fs::write(path, b"offline").unwrap();
        }
        let d = Deployment::new(tmp.path().join("home"), tmp.path(), "desk".into()).unwrap();
        (tmp, d)
    }

    #[test]
    fn new_install_is_scoped_and_updates_preserve_disabled_clients() {
        let (_tmp, d) = fixture();
        let one = client("opencode").unwrap();
        let two = client("deepseek").unwrap();
        d.manage_target(one, "install").unwrap();
        assert_eq!(
            d.row(two, Some("cli"), Some(&d.preflight().unwrap()))["installed"],
            false
        );
        d.manage_target(two, "install").unwrap();
        d.manage_target(one, "disable").unwrap();
        let mut prefs = d.preflight().unwrap().choices;
        d.install_target(one, &mut prefs, false).unwrap();
        let state = d.preflight().unwrap();
        assert_eq!(d.row(one, Some("cli"), Some(&state))["enabled"], false);
        assert_eq!(d.row(one, Some("cli"), Some(&state))["installed"], true);
        assert_eq!(d.row(two, Some("cli"), Some(&state))["enabled"], true);
        d.manage_target(one, "uninstall").unwrap();
        assert_eq!(
            d.row(one, Some("cli"), Some(&d.preflight().unwrap()))["installed"],
            false
        );
        assert!(d.guide.join("SKILL.md").is_file());
        d.remove().unwrap();
        assert!(!d.store.join(FILE).exists());
    }

    #[test]
    fn legacy_shared_clients_remain_available_without_opting_in_new_clients() {
        let (_tmp, d) = fixture();
        d.apply().unwrap();
        let two = client("cursor").unwrap();
        assert_eq!(
            d.row(two, Some("cli"), Some(&d.preflight().unwrap()))["enabled"],
            true
        );
        d.manage_target(client("opencode").unwrap(), "disable")
            .unwrap();
        let state = d.preflight().unwrap();
        assert_eq!(d.row(two, Some("cli"), Some(&state))["enabled"], true);
        assert_eq!(d.row(two, Some("config"), Some(&state))["enabled"], false);
        assert!(!state.choices.selected(client("codex").unwrap()));
        assert!(!state.choices.selected(client("deepseek").unwrap()));
    }

    #[test]
    fn synced_guide_is_read_only_during_install_upgrade_and_removal() {
        let (_tmp, d) = fixture();
        let registry = d.registry();
        fs::create_dir_all(registry.parent().unwrap()).unwrap();
        let remote = json!({"version":1,"fleets":{"opencode":["source"]},"skills":[
            {"name":NAME,"class":"opencode-only","clients":["opencode"],"machines":["source"],"source":"~/.agents/skills/gpt-image-hub"}
        ]});
        let doc = remote.to_string();
        fs::write(&registry, &doc).unwrap();
        fs::create_dir_all(&d.guide).unwrap();
        let guide = d.guide.join("SKILL.md");
        let marker = d.guide.join(MARKER);
        let text = format!("{}\nCustom instructions.\n", skill::GUIDE);
        let receipt = "hub-v1:cace9c7368be2925c74aecc5067c8cd99eec46d121ef5b9422f1cf792631543f";
        fs::write(&guide, &text).unwrap();
        fs::write(&marker, receipt).unwrap();
        let c = client("opencode").unwrap();
        let state = d.preflight().unwrap();
        assert!(
            state.synced
                && !state.installed
                && state.registration.is_none()
                && state.visibility.is_none()
        );
        d.manage_target(c, "install").unwrap();
        let state = d.preflight().unwrap();
        assert!(state.current && !state.choices.selected(client("cursor").unwrap()));
        d.manage_target(c, "disable").unwrap();
        fs::write(&d.package[0].1, b"upgrade").unwrap();
        let next = Deployment::new(
            d.home.clone(),
            d.package[0].1.parent().unwrap(),
            d.machine.clone(),
        )
        .unwrap();
        next.apply().unwrap();
        assert!(next.preflight().unwrap().current);
        assert_eq!(
            next.row(c, Some("cli"), Some(&next.preflight().unwrap()))["enabled"],
            false
        );
        next.manage_target(c, "enable").unwrap();
        next.manage_target(c, "uninstall").unwrap();
        assert!(next.remove().unwrap()["removed"] == true);
        assert!(next.remove().unwrap()["removed"] == false);
        assert_eq!(read_small(&guide).unwrap(), text);
        assert_eq!(read_small(&marker).unwrap(), receipt);
        assert_eq!(read_small(&registry).unwrap(), doc);
        assert!(!d.store.join("registry.owner").exists());
        assert!(!d.store.join("active.txt").exists());
        fs::write(&guide, "different user file").unwrap();
        assert!(next.preflight().is_err());
        fs::write(&guide, &text).unwrap();
        fs::write(&marker, format!("hub-v1:{}", "a".repeat(64))).unwrap();
        assert!(next.preflight().is_err());
        fs::write(&marker, receipt).unwrap();
        let mut duplicate = remote.clone();
        duplicate["skills"]
            .as_array_mut()
            .unwrap()
            .push(remote["skills"][0].clone());
        fs::write(&registry, duplicate.to_string()).unwrap();
        assert!(next.preflight().is_err());
        fs::write(&registry, &doc).unwrap();
        fs::write(d.store.join("active.txt"), "a".repeat(64)).unwrap();
        assert!(next.preflight().is_err());
    }

    #[test]
    fn runtime_updates_preserve_a_recognizable_custom_guide_and_its_receipt() {
        let (_tmp, d) = fixture();
        d.apply().unwrap();
        let guide = d.guide.join("SKILL.md");
        let marker = d.guide.join(MARKER);
        let text = format!("{}\nAdditional local instructions.\n", skill::GUIDE);
        fs::write(&guide, &text).unwrap();
        let receipt = read_small(&marker).unwrap();
        assert!(d.preflight().unwrap().custom_guide);
        fs::write(&d.package[0].1, b"update").unwrap();
        let next = Deployment::new(
            d.home.clone(),
            d.package[0].1.parent().unwrap(),
            d.machine.clone(),
        )
        .unwrap();
        next.manage_target(client("opencode").unwrap(), "install")
            .unwrap();
        assert!(next.preflight().unwrap().current);
        assert!(next.remove().is_err());
        next.restore().unwrap();
        assert_eq!(read_small(&guide).unwrap(), text);
        assert_eq!(read_small(&marker).unwrap(), receipt);
        fs::write(&marker, format!("hub-v1:{}", "a".repeat(64))).unwrap();
        assert!(next.preflight().is_err());
        fs::write(&marker, receipt).unwrap();
        let slot = next.store.join("runtime").join(&next.id);
        fs::write(slot.join(&d.package[0].0), b"corrupt").unwrap();
        assert!(next.preflight().is_err());
        assert!(next.restore().is_err());
        assert_eq!(read_small(&guide).unwrap(), text);
    }

    #[test]
    fn private_guides_belong_to_the_target_only_and_keep_external_edits() {
        let (_tmp, d) = fixture();
        let c = Client {
            id: "private-example",
            private: ".example/skills",
            ..*client("codex").unwrap()
        };
        d.manage_target(&c, "install").unwrap();
        let guide = d.alias(&c).join("SKILL.md");
        assert!(!same_dir(&d.alias(&c), &d.guide));
        fs::write(&guide, "personal").unwrap();
        assert!(d.manage_target(&c, "disable").is_err());
        assert!(d.manage_target(&c, "uninstall").is_err());
        assert_eq!(read_small(&guide).unwrap(), "personal");
        assert_eq!(read_small(&d.guide.join("SKILL.md")).unwrap(), skill::GUIDE);
        fs::write(&guide, skill::GUIDE).unwrap();
        d.manage_target(&c, "disable").unwrap();
        assert!(!guide.exists());
        d.manage_target(&c, "enable").unwrap();
        assert!(guide.exists());
    }
}
