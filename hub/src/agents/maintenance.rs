//! Repair writes a fresh, verified runtime to a separate slot. A user
//! edit, junction, competing registry entry or unknown file is never replaced.
use super::*;

// A damaged content-addressed directory can still contain running binaries.
// Derive a fresh sibling from the same digest instead of replacing live files.
fn slots(digest: &str) -> impl Iterator<Item = String> + '_ {
    std::iter::once(digest.to_owned())
        .chain((1..=32).map(move |i| fingerprint(format!("hub-slot-v1:{i}:{digest}").as_bytes())))
}
pub(super) fn matches_slot(id: &str, digest: &str) -> bool {
    slots(digest).any(|v| v == id)
}
pub(super) fn verified_runtime(home: &Path, id: &str) -> bool {
    if !valid_id(id) {
        return false;
    }
    let folder = home.join(STORE).join("runtime").join(id);
    check_dirs(home, &folder).is_ok()
        && digest_files(&bundle(&folder)).is_ok_and(|hash| matches_slot(id, &hash))
}

impl Deployment {
    pub(super) fn lock(&self) -> Result<File> {
        check_dirs(&self.home, &self.store)?;
        fs::create_dir_all(&self.store)?;
        let lock = self.store.join("deploy.lock");
        if exists(&lock) && !regular(&lock) {
            bail!("Unexpected deployment lock.")
        }
        let file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(lock)?;
        file.try_lock().context("Another installation is active.")?;
        Ok(file)
    }

    pub(super) fn guard_version(&self, id: &str) -> Result<()> {
        let file = self.store.join("runtime").join(id).join(".version");
        if exists(&file) && self.id != id {
            ensure!(
                updates::version(&read_small(&file)?)?
                    <= updates::version(env!("CARGO_PKG_VERSION"))?,
                "A newer Hub runtime is installed. Use its manager."
            );
        }
        Ok(())
    }
    pub(super) fn link_marker(&self, c: &Client) -> PathBuf {
        self.store.join(format!("alias-{}.owner", c.id))
    }
    pub(super) fn read_guide(&self, repair: bool) -> Result<Option<String>> {
        if repair && exists(&self.guide) && !exists(&self.guide.join("SKILL.md")) {
            let owner = read_small(&self.guide.join(MARKER))?;
            ensure!(
                owner.strip_prefix("hub-v1:").is_some_and(valid_id),
                "Unknown guide owner."
            );
            return Ok(None);
        }
        owned(&self.guide)
    }
    pub(super) fn slot(&self) -> Result<String> {
        for id in slots(&self.id) {
            let path = self.store.join("runtime").join(&id);
            check_dirs(&self.home, &path)?;
            if !exists(&path) || digest_files(&bundle(&path)).is_ok_and(|hash| hash == self.id) {
                return Ok(id);
            }
        }
        bail!("No undamaged runtime location is available.")
    }
    pub(super) fn restore(&self) -> Result<()> {
        self.check(true)?;
        if exists(&self.guide) && self.read_guide(true)?.is_none() {
            let mut file = tempfile::NamedTempFile::new_in(&self.guide)?;
            file.write_all(skill::GUIDE.as_bytes())?;
            file.persist_noclobber(self.guide.join("SKILL.md"))?;
            atomic(
                &self.guide.join(MARKER),
                format!(
                    "hub-v1:{}",
                    fingerprint(canonical_guide(skill::GUIDE).as_bytes())
                )
                .as_bytes(),
            )?;
        }
        self.apply()
    }
    pub(super) fn remove(&self) -> Result<Value> {
        let _lock = self.lock()?;
        check_dirs(&self.home, &self.guide)?;
        check_dirs(&self.home, &self.home.join(SKILLS).join("skill-registry"))?;
        if owned(&self.guide)?.is_none() {
            return Ok(json!({"removed":false}));
        }
        for item in fs::read_dir(&self.guide)? {
            let name = item?.file_name();
            ensure!(
                name == "SKILL.md" || name == MARKER,
                "Additional files found. Uninstall stopped."
            );
        }
        let pointer = self.store.join("active.txt");
        let active = read_small(&pointer)?;
        ensure!(valid_id(&active), "Unexpected runtime pointer.");
        check_dirs(&self.home, &self.store.join("runtime").join(&active))?;
        self.guard_version(&active)?;
        let owner = self.store.join("registry.owner");
        let registration = if exists(&owner) {
            ensure!(
                read_small(&owner)? == self.machine.to_ascii_lowercase(),
                "Registry ownership changed."
            );
            registry::remove(&self.registry(), &self.machine)?
        } else {
            None
        };
        let mut links = Vec::new();
        for client in CLIENTS.iter().filter(|c| c.kind == Kind::Alias) {
            let path = self.alias(client);
            let marker = self.link_marker(client);
            if !exists(&marker) {
                ensure!(
                    !exists(&path) || !same_dir(&path, &self.guide),
                    "A client link is not owned by this installation. Uninstall stopped."
                );
                continue;
            }
            check_dirs(&self.home, path.parent().context("Missing link parent.")?)?;
            ensure!(read_small(&marker)? == NAME, "Unknown alias owner.");
            if exists(&path) {
                ensure!(
                    link(&fs::symlink_metadata(&path)?) && same_dir(&path, &self.guide),
                    "Client link changed."
                );
            }
            links.push((marker, path));
        }
        if let Some(change) = registration {
            change.commit()?;
        }
        if exists(&owner) {
            fs::remove_file(&owner)?
        }
        for (marker, path) in links {
            if exists(&path) {
                #[cfg(windows)]
                {
                    junction::delete(&path)?;
                    if exists(&path) {
                        ensure!(
                            !link(&path.symlink_metadata()?),
                            "Unexpected junction remnant."
                        );
                        fs::remove_dir(&path)?;
                    }
                }
                #[cfg(unix)]
                fs::remove_file(path)?;
            }
            fs::remove_file(marker)?;
        }
        // Never remove a live executable, credential, journal, user directory
        // or unmanaged registration. A running process can finish normally.
        fs::remove_file(self.guide.join("SKILL.md"))?;
        fs::remove_file(self.guide.join(MARKER))?;
        fs::remove_dir(&self.guide)?;
        fs::remove_file(pointer)?;
        Ok(json!({"removed":true, "runtimesRetained":true}))
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> (tempfile::TempDir, Deployment) {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("bin");
        fs::create_dir(&source).unwrap();
        for (_, path) in bundle(&source) {
            fs::write(path, "original").unwrap();
        }
        let deployment = Deployment::new(root.path().join("home"), &source, "desk".into()).unwrap();
        deployment.apply().unwrap();
        (root, deployment)
    }
    #[test]
    fn restore_only_missing_owned_parts() {
        let (_root, d) = fixture();
        let guide = d.guide.join("SKILL.md");
        let dest = d.store.join("runtime").join(&d.id).join(&d.package[1].0);
        fs::remove_file(&dest).unwrap();
        fs::remove_file(&guide).unwrap();
        assert!(d.preflight().is_err());
        d.restore().unwrap();
        assert!(d.preflight().unwrap().current);
        assert!(!exists(&dest));
        let first = read_small(&d.store.join("active.txt")).unwrap();
        assert_ne!(first, d.id);
        let damaged = d.store.join("runtime").join(&first).join(&d.package[1].0);
        fs::write(&damaged, "custom").unwrap();
        d.restore().unwrap();
        let next = read_small(&d.store.join("active.txt")).unwrap();
        assert!(verified_runtime(&d.home, &next));
        assert_ne!(next, first);
        assert!(d.preflight().unwrap().current);
        assert_eq!(fs::read_to_string(damaged).unwrap(), "custom");
    }
    #[test]
    fn legacy_install_upgrades_without_claiming_the_existing_registry() {
        let (root, old) = fixture();
        let folder = old.store.join("runtime").join(&old.id);
        // A 0.7 install had no runtime version file or registration receipt.
        fs::remove_file(folder.join(".version")).unwrap();
        let prior = "# Legacy Hub\nOld guide\n";
        fs::write(
            old.guide.join(MARKER),
            format!("hub-v1:{}", fingerprint(prior.as_bytes())),
        )
        .unwrap();
        fs::write(old.guide.join("SKILL.md"), prior.replace('\n', "\r\n")).unwrap();
        let entry=json!({"version":1,"skills":[{"name":NAME,"class":"shared","source":"~/.agents/skills/gpt-image-hub","clients":["opencode","codex"],"machines":["desk"]}]}).to_string();
        fs::create_dir_all(old.registry().parent().unwrap()).unwrap();
        fs::write(old.registry(), &entry).unwrap();
        fs::write(&old.package[0].1, "new version").unwrap();
        let new =
            Deployment::new(old.home.clone(), &root.path().join("bin"), "desk".into()).unwrap();
        let state = new.preflight().unwrap();
        assert!(state.installed && !state.current);
        new.apply().unwrap();
        assert!(new.preflight().unwrap().current);
        assert!(!exists(&old.store.join("registry.owner")));
        let migrated = entry
            .replace("\"shared\"", "\"opencode-only\"")
            .replace("[\"opencode\",\"codex\"]", "[\"opencode\"]");
        assert_eq!(read_small(&old.registry()).unwrap(), migrated);
        assert_eq!(
            read_small(&folder.join(&new.package[0].0)).unwrap(),
            "original"
        );
        assert_eq!(new.remove().unwrap()["removed"], true);
        assert_eq!(read_small(&old.registry()).unwrap(), migrated);
        assert!(verified_runtime(&old.home, &old.id));
    }

    #[test]
    fn uninstall_recognizes_owned_legacy_registration_before_or_after_repair() {
        for repair in [false, true] {
            let (_root, d) = fixture();
            let file = d.registry();
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            let old = json!({"version":1,"skills":[{"name":NAME,"class":"shared","source":"~/.agents/skills/gpt-image-hub","clients":["opencode","codex"],"machines":["desk"]}]});
            fs::write(&file, old.to_string()).unwrap();
            fs::write(d.store.join("registry.owner"), "desk").unwrap();
            if repair {
                assert!(!d.preflight().unwrap().current);
                d.restore().unwrap();
                assert!(d.preflight().unwrap().current);
                let current: Value = serde_json::from_str(&read_small(&file).unwrap()).unwrap();
                assert_eq!(current["skills"][0]["clients"], json!(["opencode"]));
            }
            assert_eq!(d.remove().unwrap()["removed"], true);
            let after: Value = serde_json::from_str(&read_small(&file).unwrap()).unwrap();
            assert_eq!(after, json!({"version":1,"skills":[]}));
        }
    }
    #[test]
    fn registration_and_alias_cleanup_only_touch_the_owned_scope() {
        let (root, d) = fixture();
        let registry = d.registry();
        fs::create_dir_all(registry.parent().unwrap()).unwrap();
        let doc = json!({"version":1, "fleets":{"opencode":["desk"],"codex":["desk"]},"skills":[{"name":"unrelated"}]});
        fs::write(&registry, doc.to_string()).unwrap();
        d.apply().unwrap();
        let client = CLIENTS.iter().find(|c| c.id == "trae-cn").unwrap();
        d.connect(client).unwrap();
        let marker = d.link_marker(client);
        fs::remove_file(&marker).unwrap();
        assert!(d.remove().is_err());
        assert!(same_dir(&d.alias(client), &d.guide));
        assert!(d.preflight().unwrap().current);
        fs::write(marker, NAME).unwrap();
        let external = root.path().join("external");
        fs::write(&external, "untouched").unwrap();
        fs::write(d.guide.join("SKILL.md"), "user changes").unwrap();
        assert!(d.restore().is_err());
        assert!(d.remove().is_err());
        assert_eq!(
            read_small(&d.guide.join("SKILL.md")).unwrap(),
            "user changes"
        );
        fs::write(d.guide.join("SKILL.md"), skill::GUIDE).unwrap();
        assert!(d.remove().is_ok());
        assert_eq!(
            serde_json::from_str::<Value>(&read_small(&registry).unwrap()).unwrap(),
            doc
        );
        assert_eq!(read_small(&external).unwrap(), "untouched");
    }

    #[test]
    fn uninstall_ignores_unrelated_files_and_preserves_runtimes() {
        let (_root, d) = fixture();
        let client = CLIENTS.iter().find(|c| c.id == "claude").unwrap();
        d.connect(client).unwrap();
        let note = d.guide.join("user.md");
        fs::write(&note, "custom").unwrap();
        assert!(d.remove().is_err());
        assert_eq!(fs::read_to_string(&note).unwrap(), "custom");
        fs::remove_file(&note).unwrap();
        let usage = d.store.join("usage.json");
        fs::write(&usage, "retained").unwrap();
        assert_eq!(d.remove().unwrap()["removed"], true);
        assert!(!exists(&d.guide));
        assert!(!exists(&d.alias(client)));
        assert!(verified_runtime(&d.home, &d.id));
        assert_eq!(fs::read_to_string(usage).unwrap(), "retained");
        assert_eq!(d.remove().unwrap()["removed"], false);
    }
}
