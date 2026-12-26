//! Install one skill source and one user-local runtime. A selected client never
//! chooses an executable, an arbitrary destination, a credential or a registry.
mod discovery;
mod maintenance;
mod registry;
use maintenance::verified_runtime;
mod updates;
use crate::{media, skill};
use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    env,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};
pub use updates::update;

fn chinese() -> bool {
    #[cfg(windows)]
    {
        // The primary language occupies the low ten bits of LANGID.
        unsafe { windows_sys::Win32::Globalization::GetUserDefaultUILanguage() & 0x3ff == 4 }
    }
    #[cfg(not(windows))]
    {
        ["LC_ALL", "LC_MESSAGES", "LANG"]
            .iter()
            .filter_map(|k| env::var(k).ok())
            .find(|v| !v.is_empty())
            .is_some_and(|s| s.split(['-', '_', '.']).next() == Some("zh"))
    }
}
fn reason_text(code: &str) -> &'static str {
    let (zh, en) = match code {
        "import" => (
            "需导出后按客户端要求导入",
            "Export the skill and import it in the client",
        ),
        "missing" => ("未检测到客户端", "Client not detected"),
        "protected" => (
            "存在同名文件或登记限制，已保护",
            "Existing files or registry scope protected",
        ),
        "conflict" => ("专用目录已有同名技能", "Client already has this skill"),
        "unsafe" => ("专用目录不可用", "Client directory unavailable"),
        "update" => ("可更新", "Update available"),
        "installed" => ("已部署", "Installed"),
        "link" => ("可链接共享技能", "Can link to shared skill"),
        "install" => ("可部署共享技能", "Can install shared skill"),
        "current" => ("已是当前版本", "Already up to date"),
        "runtimeFailed" => (
            "共享组件安装或校验失败",
            "Shared runtime installation or verification failed",
        ),
        "linkFailed" => (
            "共享组件已安装，专用目录链接失败",
            "Runtime installed but client link failed",
        ),
        _ => ("无法部署", "Cannot install"),
    };
    if chinese() { zh } else { en }
}

const NAME: &str = "gpt-image-hub";
const MARKER: &str = ".gpt-image-hub-owner";
const STORE: &str = ".local/share/gpt-image-hub";
const SKILLS: &str = ".agents/skills";
const REGISTRY: &str = "skill-registry/registry.json";

pub fn home() -> Result<PathBuf> {
    let p = PathBuf::from(
        env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).context("No user home.")?,
    );
    ensure!(
        p.is_absolute() && p.parent().is_some(),
        "Expected an absolute user home."
    );
    Ok(p)
}
fn link(m: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        m.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        m.is_symlink()
    }
}
pub(crate) fn regular(p: &Path) -> bool {
    p.symlink_metadata().is_ok_and(|m| m.is_file() && !link(&m))
}
pub(crate) fn exists(p: &Path) -> bool {
    !matches!(p.symlink_metadata(),Err(e) if e.kind()==std::io::ErrorKind::NotFound)
}
pub(crate) fn check_dirs(root: &Path, p: &Path) -> Result<()> {
    let mut dir = root.to_owned();
    for c in p.strip_prefix(root)?.components() {
        ensure!(
            matches!(c, std::path::Component::Normal(_)),
            "Invalid installation directory."
        );
        dir.push(c);
        if !exists(&dir) {
            break;
        }
        let m = dir.symlink_metadata()?;
        ensure!(
            m.is_dir() && !link(&m),
            "Linked or unexpected installation directory."
        );
    }
    Ok(())
}
fn atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let dir = path.parent().context("Missing destination")?;
    let mut file = tempfile::NamedTempFile::new_in(dir)?;
    file.write_all(bytes)?;
    file.as_file().sync_all()?;
    if exists(path) {
        ensure!(regular(path), "Unexpected management file.");
        file.persist(path)?;
    } else {
        file.persist_noclobber(path)?;
    }
    Ok(())
}

struct Client {
    id: &'static str,
    name: &'static str,
    commands: &'static [&'static str],
    private: &'static str,
    kind: Kind,
}
#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Shared,
    Alias,
    Import,
}
const CLIENTS: &[Client] = &[
    Client {
        id: "opencode",
        name: "OpenCode",
        commands: &["opencode"],
        private: ".config/opencode/skills",
        kind: Kind::Shared,
    },
    Client {
        id: "cursor",
        name: "Cursor",
        commands: &["cursor", "cursor-agent"],
        private: ".cursor/skills",
        kind: Kind::Shared,
    },
    Client {
        id: "grok",
        name: "Grok Build",
        commands: &["grok"],
        private: ".grok/skills",
        kind: Kind::Shared,
    },
    Client {
        id: "claude",
        name: "Claude Code",
        commands: &["claude"],
        private: ".claude/skills",
        kind: Kind::Alias,
    },
    Client {
        id: "qwen",
        name: "Qwen Code",
        commands: &["qwen"],
        private: ".qwen/skills",
        kind: Kind::Shared,
    },
    Client {
        id: "gemini",
        name: "Gemini CLI",
        commands: &["gemini"],
        private: ".gemini/skills",
        kind: Kind::Shared,
    },
    Client {
        id: "copilot",
        name: "GitHub Copilot CLI",
        commands: &["copilot"],
        private: ".copilot/skills",
        kind: Kind::Shared,
    },
    Client {
        id: "trae-cn",
        name: "TRAE 国内版",
        commands: &["trae-cn"],
        private: ".trae-cn/skills",
        kind: Kind::Alias,
    },
    Client {
        id: "workbuddy",
        name: "WorkBuddy",
        commands: &["workbuddy"],
        private: ".workbuddy/skills",
        kind: Kind::Import,
    },
    Client {
        id: "doubao",
        name: "豆包工作",
        commands: &["doubao-work"],
        private: "",
        kind: Kind::Import,
    },
];
fn fingerprint(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn digest_files(files: &[(String, PathBuf)]) -> Result<String> {
    let mut digest = Sha256::new();
    for (name, path) in files {
        ensure!(regular(path), "Missing runtime component.");
        digest.update(name.as_bytes());
        let mut file = File::open(path)?;
        let len = file.metadata()?.len();
        ensure!(
            len > 0 && len < 128 * 1024 * 1024,
            "Invalid runtime component size."
        );
        digest.update(len.to_le_bytes());
        let mut buf = [0u8; 32768];
        loop {
            let n = file.read(&mut buf)?;
            if n == 0 {
                break;
            }
            digest.update(&buf[..n]);
        }
    }
    Ok(format!("{:x}", digest.finalize()))
}
fn valid_id(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}
fn read_small(p: &Path) -> Result<String> {
    ensure!(
        regular(p) && p.metadata()?.len() <= 128 * 1024,
        "Invalid deployment file."
    );
    Ok(fs::read_to_string(p)?)
}
fn same_dir(a: &Path, b: &Path) -> bool {
    a.canonicalize()
        .ok()
        .zip(b.canonicalize().ok())
        .is_some_and(|(x, y)| x == y)
}
// Windows sync can rewrite line endings without changing an instruction.
// Never trim whitespace, case-fold, or ignore edits to the actual guidance.
fn canonical_guide(s: &str) -> String {
    s.replace("\r\n", "\n")
}
fn owned(dir: &Path) -> Result<Option<String>> {
    if !exists(dir) {
        return Ok(None);
    }
    let marker = read_small(&dir.join(MARKER))?;
    let actual = read_small(&dir.join("SKILL.md"))?;
    let normalized = canonical_guide(&actual);
    ensure!(
        marker == format!("hub-v1:{}", fingerprint(actual.as_bytes()))
            || marker == format!("hub-v1:{}", fingerprint(normalized.as_bytes())),
        "Skill was edited outside Hub."
    );
    Ok(Some(normalized))
}
fn bundle(dir: &Path) -> Vec<(String, PathBuf)> {
    let mut names = vec![
        format!("{NAME}{}", env::consts::EXE_SUFFIX),
        format!("gpt-image{}", env::consts::EXE_SUFFIX),
    ];
    for n in ["LICENSE", "NOTICE.md", "THIRD-PARTY.txt"] {
        if dir.join(n).is_file() {
            names.push(n.to_owned())
        }
    }
    names
        .into_iter()
        .map(|n| {
            let path = dir.join(&n);
            (n, path)
        })
        .collect()
}
pub fn installed() -> bool {
    home().is_ok_and(|home| {
        let data = home.join(STORE);
        let Ok(id) = read_small(&data.join("active.txt")) else {
            return false;
        };
        valid_id(&id)
            && check_dirs(&home, &home.join(SKILLS).join(NAME)).is_ok()
            && owned(&home.join(SKILLS).join(NAME)).is_ok_and(|v| v.is_some())
            && verified_runtime(&home, &id)
    })
}
struct Deployment {
    home: PathBuf,
    store: PathBuf,
    guide: PathBuf,
    package: Vec<(String, PathBuf)>,
    id: String,
    machine: String,
}
impl Deployment {
    fn local() -> Result<Self> {
        let bin = env::current_exe()?;
        Self::new(
            home()?,
            bin.parent().context("No package directory")?,
            env::var("COMPUTERNAME")
                .or_else(|_| env::var("HOSTNAME"))
                .unwrap_or_default(),
        )
    }
    fn new(home: PathBuf, source: &Path, machine: String) -> Result<Self> {
        let package = bundle(source);
        let id = digest_files(&package)?;
        let runtimes = home.join(STORE).join("runtime");
        if exists(&runtimes) && source.parent().is_some_and(|p| same_dir(p, &runtimes)) {
            ensure!(
                source
                    .file_name()
                    .and_then(|p| p.to_str())
                    .is_some_and(|slot| maintenance::matches_slot(slot, &id)),
                "Damaged managed runtime. Repair from the original manager package."
            );
        }
        Ok(Self {
            store: home.join(STORE),
            guide: home.join(SKILLS).join(NAME),
            home,
            package,
            id,
            machine,
        })
    }
    fn registry(&self) -> PathBuf {
        self.home.join(SKILLS).join(REGISTRY)
    }
    fn preflight(&self) -> Result<State> {
        self.check(false)
    }
    fn check(&self, repair: bool) -> Result<State> {
        check_dirs(&self.home, &self.store.join("runtime"))?;
        check_dirs(&self.home, &self.guide)?;
        check_dirs(&self.home, &self.home.join(SKILLS).join("skill-registry"))?;
        let guide = self.read_guide(repair)?;
        let file = self.store.join("active.txt");
        let active = if exists(&file) {
            Some(read_small(&file)?)
        } else {
            None
        };
        if let Some(value) = &active {
            ensure!(valid_id(value), "Unexpected runtime identifier.");
            check_dirs(&self.home, &self.store.join("runtime").join(value))?;
            self.guard_version(value)?;
        }
        let installed = guide.is_some()
            && active
                .as_ref()
                .is_some_and(|id| verified_runtime(&self.home, id));
        let owner = self.store.join("registry.owner");
        let can_migrate = if exists(&owner) {
            ensure!(
                read_small(&owner)? == self.machine.to_ascii_lowercase(),
                "Registry ownership changed."
            );
            true
        } else {
            // Older installations have no registry receipt. Only a verified
            // local installation may narrow the exact legacy registration.
            installed
        };
        let registration = registry::prepare(&self.registry(), &self.machine, can_migrate)?;
        let visibility = crate::codex_visibility::prepare(&self.home)?;
        let current = installed
            && guide.as_deref() == Some(canonical_guide(skill::GUIDE).as_str())
            && active
                .as_deref()
                .is_some_and(|slot| maintenance::matches_slot(slot, &self.id))
            && registration.is_none()
            && visibility.is_none();
        Ok(State {
            installed,
            current,
            registration,
            visibility,
        })
    }
    fn alias(&self, c: &Client) -> PathBuf {
        self.home.join(c.private).join(NAME)
    }
    fn row(&self, c: &Client, found: bool, state: Option<&State>) -> Value {
        let alt = self.alias(c);
        let alias = c.kind == Kind::Alias;
        let path = if alias { &alt } else { &self.guide };
        let linked = exists(&alt) && same_dir(&alt, &self.guide);
        let active = found
            && state.is_some_and(|s| s.installed)
            && (!alias || linked)
            && c.kind != Kind::Import
            && (!exists(&alt) || linked);
        let update = active && state.is_some_and(|s| !s.current);
        let (can, reason) = if c.kind == Kind::Import {
            (false, "import")
        } else if !found {
            (false, "missing")
        } else if state.is_none() {
            (false, "protected")
        } else if exists(&alt) && !linked {
            (false, "conflict")
        } else if alias && check_dirs(&self.home, alt.parent().unwrap()).is_err() {
            (false, "unsafe")
        } else if update {
            (true, "update")
        } else if active {
            (false, "installed")
        } else if alias {
            (true, "link")
        } else {
            (true, "install")
        };
        json!({"id":c.id,"name":c.name,"detected":found,"installed":active,"canInstall":can,"update":update,"path":if c.kind==Kind::Import{String::new()}else{path.components().collect::<PathBuf>().to_string_lossy().to_string()},"reasonCode":reason,"reason":reason_text(reason)})
    }
    fn prepare_bundle(&self) -> Result<String> {
        let root = self.store.join("runtime");
        let slot = self.slot()?;
        let folder = root.join(&slot);
        if exists(&folder) {
            ensure!(
                digest_files(&bundle(&folder))? == self.id,
                "Unexpected runtime."
            );
            return Ok(slot);
        }
        fs::create_dir_all(&root)?;
        let dir = tempfile::tempdir_in(&root)?;
        for (n, p) in &self.package {
            fs::copy(p, dir.path().join(n))?;
        }
        ensure!(
            digest_files(&bundle(dir.path()))? == self.id,
            "Runtime copy did not verify."
        );
        let mut staged = tempfile::TempPath::try_from_path(dir.path())?;
        staged.disable_cleanup(true);
        staged.persist_noclobber(&folder).map_err(|e| e.error)?;
        let _ = dir.keep();
        Ok(slot)
    }
    fn apply(&self) -> Result<()> {
        let state = self.preflight()?;
        if state.current {
            return Ok(());
        }
        let slot = self.prepare_bundle()?;
        if let Some(change) = state.visibility {
            change.apply()?;
        }
        if let Some(change) = state.registration {
            change.commit()?;
            if change.created {
                atomic(
                    &self.store.join("registry.owner"),
                    self.machine.to_ascii_lowercase().as_bytes(),
                )?;
            }
        }
        // Create in place for inherited permissions. Only change verified Hub files.
        let content = owned(&self.guide)?;
        let marker = format!(
            "hub-v1:{}",
            fingerprint(canonical_guide(skill::GUIDE).as_bytes())
        );
        if content.is_none() {
            fs::create_dir_all(self.home.join(SKILLS))?;
            fs::create_dir(&self.guide)?;
        }
        if content.as_deref() != Some(canonical_guide(skill::GUIDE).as_str()) {
            atomic(&self.guide.join("SKILL.md"), skill::GUIDE.as_bytes())?;
            atomic(&self.guide.join(MARKER), marker.as_bytes())?;
        }
        atomic(
            &self.store.join("runtime").join(&slot).join(".version"),
            env!("CARGO_PKG_VERSION").as_bytes(),
        )?;
        atomic(&self.store.join("active.txt"), slot.as_bytes())?;
        ensure!(self.preflight()?.current, "Deployment failed to verify.");
        Ok(())
    }
    fn connect(&self, c: &Client) -> Result<()> {
        if c.kind == Kind::Alias {
            let alt = self.alias(c);
            if !exists(&alt) {
                check_dirs(&self.home, alt.parent().unwrap())?;
                fs::create_dir_all(alt.parent().unwrap())?;
                #[cfg(windows)]
                junction::create(&self.guide, &alt)?;
                #[cfg(unix)]
                std::os::unix::fs::symlink(&self.guide, &alt)?;
                atomic(&self.link_marker(c), NAME.as_bytes())?;
            }
            ensure!(same_dir(&alt, &self.guide), "Could not verify skill link.");
        }
        Ok(())
    }
}
struct State {
    installed: bool,
    current: bool,
    registration: Option<registry::Registration>,
    visibility: Option<crate::codex_visibility::Change>,
}

pub fn scan() -> Result<Value> {
    let deploy = Deployment::local()?;
    let state = deploy.preflight().ok();
    let restored = if state.is_none() {
        deploy.check(true).ok()
    } else {
        None
    };
    let repair = state.as_ref().or(restored.as_ref());
    let usage = crate::usage::summary();
    let mut rows: Vec<_> = CLIENTS
        .iter()
        .map(|c| {
            let info = discovery::find(c);
            let mut row = deploy.row(c, info.is_some(), state.as_ref());
            let candidate = deploy.row(c, info.is_some(), repair);
            row["runtimeOk"] = json!(state.as_ref().is_some_and(|s| s.installed));
            row["repairable"] = json!(
                candidate["canInstall"] == true
                    && candidate["installed"] != true
                    && (exists(&deploy.guide) || exists(&deploy.store.join("active.txt")))
                    && (c.kind == Kind::Shared || exists(&deploy.link_marker(c)))
            );
            discovery::annotate(&mut row, c, info, &usage);
            row
        })
        .collect();
    rows.sort_by_key(|r| r["detected"] != true);
    Ok(json!({"targets":rows,"managed":exists(&deploy.registry())}))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Selection {
    targets: Vec<String>,
}
pub fn deploy(input: &str) -> Result<Value> {
    deploy_selected(input, false)
}
pub fn repair(input: &str) -> Result<Value> {
    deploy_selected(input, true)
}
pub fn uninstall() -> Result<Value> {
    Deployment::local()?.remove()
}
fn deploy_selected(input: &str, repair: bool) -> Result<Value> {
    let job: Selection =
        serde_json::from_str(input).map_err(|_| anyhow::anyhow!("Invalid agent selection."))?;
    ensure!(
        !job.targets.is_empty() && job.targets.len() <= CLIENTS.len(),
        "Select at least one agent."
    );
    let mut selected = Vec::new();
    for id in &job.targets {
        let client = CLIENTS
            .iter()
            .find(|c| c.id == id)
            .context("Unknown agent.")?;
        ensure!(
            selected.iter().all(|c: &&Client| c.id != client.id),
            "Duplicate agent."
        );
        selected.push(client);
    }
    let d = Deployment::local()?;
    let engine = media::sibling()?;
    media::require_engine(&engine)?;
    media::require_gif_support(&engine)?;
    let _lock = d.lock()?;
    let state = d.check(repair).ok();
    let mut results = Vec::new();
    let mut initialized = None;
    for client in selected {
        let row = d.row(client, discovery::find(client).is_some(), state.as_ref());
        let (success, reason) = if repair
            && (!exists(&d.guide) && !exists(&d.store.join("active.txt"))
                || (client.kind == Kind::Alias
                    && !exists(&d.link_marker(client))
                    && !exists(&d.alias(client))))
        {
            (false, "protected")
        } else if row["detected"] == true && row["installed"] == true && row["update"] == false {
            (true, "current")
        } else if row["canInstall"] != true {
            (false, row["reasonCode"].as_str().unwrap_or("unavailable"))
        } else if !*initialized.get_or_insert_with(|| {
            if repair {
                d.restore().is_ok()
            } else {
                d.apply().is_ok()
            }
        }) {
            (false, "runtimeFailed")
        } else if d.connect(client).is_err() {
            (false, "linkFailed")
        } else {
            (true, "installed")
        };
        results.push(json!({"id":client.id,"success":success,"reasonCode":reason,"reason":reason_text(reason)}));
    }
    Ok(json!({"results":results}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn windows_sync_changes_line_endings_but_never_owns_a_personal_edit() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("SKILL.md");
        let guide = canonical_guide(skill::GUIDE);
        let marker = format!("hub-v1:{}", fingerprint(guide.as_bytes()));
        fs::write(dir.path().join(MARKER), marker).unwrap();
        let crlf = guide.replace('\n', "\r\n");
        fs::write(&file, &crlf).unwrap();
        assert_eq!(owned(dir.path()).unwrap(), Some(guide));
        assert_eq!(fs::read_to_string(&file).unwrap(), crlf);
        fs::write(&file, format!("{crlf}personal")).unwrap();
        assert!(owned(dir.path()).is_err());
    }
    #[test]
    fn updates_switch_only_after_verification_and_never_replace_user_edits() {
        let temp = tempfile::tempdir().unwrap();
        let bin = temp.path().join("app");
        fs::create_dir(&bin).unwrap();
        let home = temp.path().join("home");
        for (_, file) in bundle(&bin) {
            fs::write(file, "first").unwrap();
        }
        let old = Deployment::new(home.clone(), &bin, "test".into()).unwrap();
        old.apply().unwrap();
        assert!(old.preflight().unwrap().current);
        fs::write(&old.package[0].1, "second").unwrap();
        let new = Deployment::new(home, &bin, "test".into()).unwrap();
        assert!(!new.preflight().unwrap().current);
        fs::write(&new.package[0].1, "changed mid-copy").unwrap();
        assert!(new.apply().is_err());
        assert_eq!(read_small(&old.store.join("active.txt")).unwrap(), old.id);
        fs::write(&new.package[0].1, "second").unwrap();
        new.apply().unwrap();
        assert!(new.preflight().unwrap().current);
        assert!(old.store.join("runtime").join(old.id).is_dir());
        fs::write(new.guide.join("SKILL.md"), "personal").unwrap();
        assert!(new.apply().is_err());
        assert_eq!(read_small(&new.guide.join("SKILL.md")).unwrap(), "personal");
    }
}
