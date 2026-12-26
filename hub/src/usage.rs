//! Local counts of successfully saved images. No job data or account identifiers.
use anyhow::{Result, anyhow, ensure};
use chrono::{Local, NaiveDate};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fs::{self, File, TryLockError},
    io::{ErrorKind, Read},
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant},
};
use tempfile::NamedTempFile;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Counts {
    date: String,
    today: u64,
    subscription: u64,
    api: u64,
}

fn path() -> Result<PathBuf> {
    let home = crate::agents::home()?;
    ensure!(home.is_absolute(), "Expected an absolute home directory.");
    Ok(home.join(".local/share/gpt-image-hub/usage.json"))
}

fn local_day() -> NaiveDate {
    Local::now().date_naive()
}

// A dangling link is not a missing file. Never replace it or follow it.
fn exists(file: &Path) -> Result<bool> {
    match fs::symlink_metadata(file) {
        Ok(m) => {
            ensure!(m.is_file(), "Expected a regular usage file.");
            Ok(true)
        }
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

impl Counts {
    fn total(&self) -> Result<u64> {
        self.subscription
            .checked_add(self.api)
            .ok_or_else(|| anyhow!("Usage counter overflow."))
    }

    fn load(file: &Path, day: NaiveDate) -> Result<Self> {
        let date = day.to_string();
        if !exists(file)? {
            return Ok(Self {
                date,
                today: 0,
                subscription: 0,
                api: 0,
            });
        }
        let mut bytes = Vec::new();
        File::open(file)?.take(1025).read_to_end(&mut bytes)?;
        ensure!(bytes.len() <= 1024, "Unexpected usage file size.");
        let mut counts: Self =
            serde_json::from_slice(&bytes).map_err(|_| anyhow!("Invalid usage file."))?;
        ensure!(
            counts.today <= counts.total()? && counts.date.parse::<NaiveDate>().is_ok(),
            "Inconsistent usage counters."
        );
        if counts.date != date {
            counts.date = date;
            counts.today = 0;
        }
        Ok(counts)
    }
}

// Lock a stable sibling, not the snapshot inode that gets replaced. Keep this
// empty file across runs so waiting writers always lock the same object.
fn lock(file: &Path, timeout: Duration) -> Result<File> {
    let sibling = file.with_extension("lock");
    exists(&sibling)?;
    let handle = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(sibling)?;
    let start = Instant::now();
    loop {
        match handle.try_lock() {
            Ok(()) => return Ok(handle),
            Err(TryLockError::Error(e)) => return Err(e.into()),
            Err(TryLockError::WouldBlock) => {
                let left = timeout.saturating_sub(start.elapsed());
                ensure!(!left.is_zero(), "Usage counters are busy.");
                thread::sleep(left.min(Duration::from_millis(5)));
            }
        }
    }
}

fn record_at(file: &Path, paid: bool, day: impl FnOnce() -> NaiveDate) -> Result<()> {
    let dir = file
        .parent()
        .ok_or_else(|| anyhow!("Missing usage directory."))?;
    fs::create_dir_all(dir)?;
    ensure!(
        fs::symlink_metadata(dir)?.is_dir(),
        "Expected a local usage directory."
    );
    let _guard = lock(file, Duration::from_secs(2))?;
    let mut counts = Counts::load(file, day())?;
    // Both counters are at most total, so this check covers both increments.
    ensure!(counts.total()? < u64::MAX, "Usage counter overflow.");
    counts.today += 1;
    if paid {
        counts.api += 1;
    } else {
        counts.subscription += 1;
    }
    let mut tmp = NamedTempFile::new_in(dir)?;
    serde_json::to_writer(&mut tmp, &counts)?;
    tmp.as_file().sync_all()?;
    tmp.persist(file).map_err(|e| e.error)?;
    Ok(())
}

pub fn record(paid: bool) -> Result<()> {
    record_at(&path()?, paid, local_day)
}

// Readers see a complete old or new snapshot without creating a lock, a
// directory or a zero-valued record. A bad snapshot is never reset to zero.
fn snapshot(file: &Path, day: NaiveDate) -> Result<Value> {
    let counts = Counts::load(file, day)?;
    Ok(json!({
        "available": true, "today": counts.today, "total": counts.total()?,
        "subscription": counts.subscription, "api": counts.api
    }))
}

pub fn summary() -> Value {
    path()
        .and_then(|p| snapshot(&p, local_day()))
        .unwrap_or_else(
            |_| json!({"available": false, "today": 0, "total": 0, "subscription": 0, "api": 0}),
        )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Barrier;

    fn day() -> NaiveDate {
        NaiveDate::from_ymd_opt(2026, 12, 31).unwrap()
    }

    #[test]
    fn queries_are_read_only_even_at_midnight() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let file = tmp.path().join("nested/usage.json");
        let next = day().succ_opt().unwrap();
        assert_eq!(
            snapshot(&file, day())?,
            json!({"available":true,"today":0,"total":0,"subscription":0,"api":0})
        );
        assert!(!file.parent().unwrap().exists());
        record_at(&file, false, day)?;
        record_at(&file, true, day)?;
        let bytes = fs::read(&file)?;
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes)?,
            json!({"date":"2026-12-31","today":2,"subscription":1,"api":1})
        );
        assert_eq!(
            snapshot(&file, next)?,
            json!({"available":true,"today":0,"total":2,"subscription":1,"api":1})
        );
        assert_eq!(fs::read(&file)?, bytes);
        record_at(&file, true, || next)?;
        assert_eq!(
            snapshot(&file, next)?,
            json!({"available":true,"today":1,"total":3,"subscription":1,"api":2})
        );
        Ok(())
    }

    #[test]
    fn concurrent_writers_share_one_counter() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let file = tmp.path().join("usage.json");
        let start = Barrier::new(8);
        thread::scope(|s| {
            for n in 0..8 {
                let (start, file) = (&start, &file);
                s.spawn(move || {
                    start.wait();
                    record_at(file, n < 4, day).unwrap();
                });
            }
        });
        assert_eq!(
            snapshot(&file, day())?,
            json!({"available":true,"today":8,"total":8,"subscription":4,"api":4})
        );
        Ok(())
    }

    #[test]
    fn lock_wait_is_bounded_and_readers_do_not_wait() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let file = tmp.path().join("usage.json");
        record_at(&file, false, day)?;
        let held = lock(&file, Duration::ZERO)?;
        assert!(lock(&file, Duration::from_millis(10)).is_err());
        assert_eq!(snapshot(&file, day())?["total"], 1);
        drop(held);
        record_at(&file, true, day)?;
        assert_eq!(snapshot(&file, day())?["total"], 2);
        Ok(())
    }

    #[test]
    fn invalid_or_full_counters_are_not_replaced() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let file = tmp.path().join("usage.json");
        for data in [
            "incomplete",
            r#"{"date":"2026-12-31","today":3,"subscription":1,"api":1}"#,
            r#"{"date":"unknown","today":0,"subscription":1,"api":1}"#,
            r#"{"date":"2026-12-31","today":1,"subscription":1,"api":0,"extra":42}"#,
            r#"{"date":"2026-12-31","today":1,"subscription":18446744073709551615,"api":0}"#,
            r#"{"date":"2026-12-31","today":1,"subscription":18446744073709551615,"api":1}"#,
        ] {
            fs::write(&file, data)?;
            assert!(record_at(&file, true, day).is_err());
            assert_eq!(fs::read_to_string(&file)?, data);
        }
        Ok(())
    }
}
