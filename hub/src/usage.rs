//! Local counts of successfully saved images. No job data or account identifiers.
use anyhow::{Result, anyhow, ensure};
use chrono::{Datelike, Local, NaiveDate};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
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

// Keep v0.7 counters readable by running clients. The second file contains
// only low-cardinality counts and measured native capabilities, never job data.
#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct History {
    days: BTreeMap<NaiveDate, u64>,
    agents: BTreeMap<String, u64>,
    failures: u64,
    retries: u64,
    estimated_cents: u64,
    unpriced: u64,
    observed: BTreeMap<String, u64>,
}
fn history(file: &Path) -> Result<History> {
    if !exists(file)? {
        return Ok(History::default());
    }
    ensure!(fs::metadata(file)?.len() < 65536, "Large usage history.");
    Ok(serde_json::from_reader(File::open(file)?)?)
}
fn event(
    file: &Path,
    agent: &str,
    retry: bool,
    receipt: Option<&Value>,
    price: u64,
    day: NaiveDate,
) -> Result<()> {
    let parent = file.parent().ok_or_else(|| anyhow!("Usage path."))?;
    fs::create_dir_all(parent)?;
    ensure!(
        parent.symlink_metadata()?.is_dir(),
        "Invalid usage directory."
    );
    let _guard = lock(file, Duration::from_secs(3))?;
    let mut data = history(file)?;
    let inc = |c: &mut u64| *c = c.saturating_add(1);
    if retry {
        inc(&mut data.retries);
    }
    if let Some(r) = receipt {
        inc(data.days.entry(day).or_default());
        data.days
            .retain(|d, _| day.signed_duration_since(*d).num_days().unsigned_abs() <= 62);
        inc(data.agents.entry(agent.to_string()).or_default());
        if r["paid"] == true {
            if price == 0 {
                inc(&mut data.unpriced)
            }
            data.estimated_cents = data.estimated_cents.saturating_add(price);
        } else {
            for (key, ok) in [
                ("png", r["format"] == "png"),
                ("gif", r["format"] == "gif"),
                ("transparent", r["transparent"] == true),
                (
                    "4k",
                    (r["width"] == 3840 && r["height"] == 2160)
                        || (r["width"] == 2160 && r["height"] == 3840),
                ),
                (
                    "model26",
                    r["reported"]["model"]
                        .as_str()
                        .is_some_and(|v| v.starts_with("gpt-image-2.6")),
                ),
            ] {
                if ok {
                    inc(data.observed.entry(key.into()).or_default())
                }
            }
        }
    } else {
        inc(&mut data.failures);
    }
    let mut tmp = NamedTempFile::new_in(parent)?;
    serde_json::to_writer(&mut tmp, &data)?;
    tmp.as_file().sync_all()?;
    tmp.persist(file).map_err(|e| e.error)?;
    Ok(())
}
pub fn record(job: &gpt_image_hub::Job, receipt: Option<&Value>, price: u64) -> Result<()> {
    let base = path()?;
    if let Some(r) = receipt {
        record_at(&base, r["paid"] == true, local_day)?;
    }
    event(
        &base.with_file_name("activity.json"),
        job.agent.as_deref().unwrap_or("cli"),
        job.retry,
        receipt,
        price,
        local_day(),
    )
}
fn details(mut v: Value, h: History, day: NaiveDate) -> Value {
    let period = |week: bool| {
        h.days
            .iter()
            .filter(|(date, _)| {
                **date <= day
                    && if week {
                        date.iso_week() == day.iso_week()
                    } else {
                        date.year() == day.year() && date.month() == day.month()
                    }
            })
            .fold(0u64, |s, (_, n)| s.saturating_add(*n))
    };
    v["week"] = json!(period(true).max(v["today"].as_u64().unwrap_or_default()));
    v["month"] = json!(period(false).max(v["today"].as_u64().unwrap_or_default()));
    v["agents"] = json!(h.agents);
    v["failures"] = json!(h.failures);
    v["retries"] = json!(h.retries);
    v["estimatedCents"] = json!(h.estimated_cents);
    v["unpriced"] = json!(h.unpriced);
    v["observedSubscription"] = json!(h.observed);
    v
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
        .and_then(|p| {
            let day = local_day();
            Ok(details(
                snapshot(&p, day)?,
                history(&p.with_file_name("activity.json"))?,
                day,
            ))
        })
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
    fn activity_does_not_store_content_or_paths() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let file = tmp.path().join("activity.json");
        let d = day();
        event(
            &file,
            "codex",
            false,
            Some(&json!({"format":"png","path":"private","width":3840,"height":2160})),
            0,
            d,
        )?;
        event(&file, "grok", true, Some(&json!({"paid":true})), 9, d)?;
        event(&file, "grok", false, None, 0, d)?;
        let data = details(json!({}), history(&file)?, d);
        assert_eq!(data["agents"]["codex"], 1);
        assert_eq!(data["estimatedCents"], 9);
        assert_eq!(data["retries"], 1);
        assert_eq!(data["failures"], 1);
        assert_eq!(data["week"], 2);
        assert_eq!(data["observedSubscription"]["4k"], 1);
        assert_eq!(
            details(json!({}), history(&file)?, d.succ_opt().unwrap())["month"],
            0
        );
        assert!(!fs::read_to_string(file)?.contains("private"));
        Ok(())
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
