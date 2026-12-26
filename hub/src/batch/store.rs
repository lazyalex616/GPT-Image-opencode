//! Private per-user store. Stable lock files survive atomic journal replacement.
//! Never remove a lock file that another process might already have opened.
use super::{Journal, valid};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, TryLockError},
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant},
};
use tempfile::NamedTempFile;

const MAX_FILE: u64 = 32 * 1024 * 1024;
pub(super) fn now() -> i64 {
    chrono::Utc::now().timestamp()
}
pub(super) fn digest(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}
fn file(path: &Path) -> Result<bool> {
    match path.symlink_metadata() {
        Ok(m) => {
            ensure!(m.is_file() && m.len() <= MAX_FILE, "Unsafe batch file.");
            Ok(true)
        }
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}
fn try_lock(path: &Path) -> Result<Option<File>> {
    file(path)?;
    let f = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)?;
    match f.try_lock() {
        Ok(()) => Ok(Some(f)),
        Err(TryLockError::WouldBlock) => Ok(None),
        Err(TryLockError::Error(e)) => Err(e.into()),
    }
}
fn root() -> Result<PathBuf> {
    let root = crate::settings::root()?.join("batches");
    if let Ok(m) = root.symlink_metadata() {
        ensure!(m.is_dir(), "Unsafe batch directory.")
    }
    Ok(root)
}
pub(super) struct Store {
    path: PathBuf,
}
impl Store {
    pub(super) fn new(id: &str) -> Result<Self> {
        let root = root()?;
        fs::create_dir_all(&root)?;
        Ok(Self {
            path: root.join(format!("{}.json", digest(id.as_bytes()))),
        })
    }
    pub(super) fn owner(&self) -> Result<File> {
        try_lock(&self.path.with_extension("runner"))?
            .context("This batch already has an active runner. Check status instead.")
    }
    pub(super) fn slot(&self) -> Result<Option<File>> {
        // These 32 locks are shared by every Hub batch for this OS user.
        for index in 0..32 {
            if let Some(permit) = try_lock(&self.path.with_file_name(format!("slot-{index}.lock")))?
            {
                return Ok(Some(permit));
            }
        }
        Ok(None)
    }
    pub(super) fn transaction(&self) -> Result<File> {
        let start = Instant::now();
        loop {
            if let Some(lock) = try_lock(&self.path.with_extension("lock"))? {
                return Ok(lock);
            }
            ensure!(
                start.elapsed() < Duration::from_secs(30),
                "Batch journal busy."
            );
            thread::sleep(Duration::from_millis(15));
        }
    }
    pub(super) fn read(&self) -> Result<Option<Journal>> {
        if !file(&self.path)? {
            return Ok(None);
        }
        let j: Journal = serde_json::from_slice(&fs::read(&self.path)?)
            .map_err(|_| anyhow::anyhow!("Invalid batch journal. No requests sent."))?;
        ensure!(
            valid(&j.id)
                && self.path
                    == self
                        .path
                        .with_file_name(format!("{}.json", digest(j.id.as_bytes())))
                && (1..=1000).contains(&j.items.len())
                && j.items.iter().all(|i| valid(&i.id)),
            "Journal ID mismatch or invalid items."
        );
        Ok(Some(j))
    }
    pub(super) fn save(&self, j: &mut Journal) -> Result<()> {
        let root = self.path.parent().context("Missing store directory.")?;
        j.updated_at = now();
        let bytes = serde_json::to_vec(j)?;
        ensure!(
            (bytes.len() as u64) <= MAX_FILE,
            "Journal full. Inspect saved files before starting another batch."
        );
        let mut temp = NamedTempFile::new_in(root)?;
        temp.write_all(&bytes)?;
        temp.as_file().sync_all()?;
        temp.persist(&self.path).map_err(|e| e.error)?;
        #[cfg(unix)]
        if let Err(e) = File::open(root)?.sync_all()
            && !matches!(e.kind(), ErrorKind::InvalidInput | ErrorKind::Unsupported)
        {
            return Err(e.into());
        }
        Ok(())
    }
    pub(super) fn update(&self, f: impl FnOnce(&mut Journal) -> Result<()>) -> Result<()> {
        let _guard = self.transaction()?;
        let mut j = self.read()?.context("Unknown batch ID.")?;
        f(&mut j)?;
        self.save(&mut j)
    }
    pub(super) fn report(&self, details: bool) -> Result<Value> {
        let _guard = self.transaction()?;
        let mut j = self.read()?.context("Unknown batch ID.")?;
        let owner = try_lock(&self.path.with_extension("runner"))?;
        if owner.is_some() {
            j.recover()
        }
        Ok(j.summary(owner.is_none(), details))
    }
}

pub(super) fn list() -> Result<Value> {
    let mut tasks = Vec::new();
    let mut unreadable = 0usize;
    let root = root()?;
    if root.try_exists()? {
        for entry in fs::read_dir(root)? {
            let path = entry?.path();
            if !path
                .file_stem()
                .and_then(|s| s.to_str())
                .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
                || path.extension().is_none_or(|s| s != "json")
            {
                continue;
            }
            match (Store { path }).report(false) {
                Ok(v) => tasks.push(v),
                Err(_) => unreadable += 1,
            }
        }
    }
    tasks.sort_by_key(|v| std::cmp::Reverse(v["updatedAt"].as_i64()));
    Ok(json!({"tasks":tasks,"unreadable":unreadable}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn user_slots_are_shared_by_different_batch_ids_and_reusable_after_release() {
        let tmp = tempfile::tempdir().unwrap();
        let a = Store {
            path: tmp.path().join("a.json"),
        };
        let b = Store {
            path: tmp.path().join("b.json"),
        };
        let owner = a.owner().unwrap();
        assert!(a.owner().is_err());
        assert!(b.owner().is_ok());
        drop(owner);
        assert!(a.owner().is_ok());
        let mut slots = (0..32)
            .map(|n| {
                if n % 2 == 0 { a.slot() } else { b.slot() }
                    .unwrap()
                    .unwrap()
            })
            .collect::<Vec<_>>();
        assert!(a.slot().unwrap().is_none());
        assert!(b.slot().unwrap().is_none());
        slots.pop();
        let _held = b.slot().unwrap().unwrap();
        assert!(a.slot().unwrap().is_none());
    }

    #[test]
    fn a_crashed_submitter_becomes_uncertain_without_releasing_the_budget() {
        let tmp = tempfile::tempdir().unwrap();
        let a = Store {
            path: tmp.path().join(format!("{}.json", digest(b"book"))),
        };
        let owner = a.owner().unwrap();
        let mut j = Journal {
            id: "book".into(),
            attempts: 0,
            paid_attempts: 0,
            unit_cents: Some(1),
            max_total: 1,
            max_paid: 1,
            review_every: 0,
            paused: false,
            cancelled: false,
            limited: false,
            updated_at: now(),
            reason: None,
            items: vec![super::super::Item {
                id: "first".into(),
                revision: 1,
                state: super::super::State::Queued,
                fingerprint: "example".into(),
                paid: true,
                receipt: None,
                history: vec![],
            }],
        };
        j.claim(0, false).unwrap();
        a.save(&mut j).unwrap();
        assert_eq!(a.report(true).unwrap()["state"], "running");
        drop(owner);
        let v = a.report(true).unwrap();
        assert_eq!(v["state"], "uncertain");
        assert_eq!(v["paidAttempts"], 1);
        assert_eq!(v["items"][0]["state"], "uncertain");
        let mut recovered = a.read().unwrap().unwrap();
        recovered.recover();
        assert!(recovered.claim(0, false).is_err());
        assert_eq!(recovered.attempts, 1);
    }
}
