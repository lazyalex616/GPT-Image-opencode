//! User-local preferences. Payment consent is never persisted.
use anyhow::{Result, ensure};
use gpt_image_hub::{Job, MODELS, Mode};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Settings {
    pub language: String,
    pub mode: Mode,
    pub model: String,
    pub concurrency: usize,
    pub max_requests: usize,
    pub max_paid: usize,
    pub unit_cents: u64,
    pub budget_cents: u64,
}
impl Default for Settings {
    fn default() -> Self {
        Self {
            language: "system".into(),
            mode: Mode::Subscription,
            model: MODELS[0].into(),
            concurrency: 3,
            max_requests: 1000,
            max_paid: 1,
            unit_cents: 0,
            budget_cents: 0,
        }
    }
}
fn parse(s: &str) -> Result<Settings> {
    let prefs: Settings = serde_json::from_str(s).map_err(|_| {
        anyhow::anyhow!("Invalid Hub settings. Provide the complete settings object.")
    })?;
    ensure!(
        matches!(prefs.language.as_str(), "en" | "zh" | "system")
            && MODELS.contains(&prefs.model.as_str()),
        "Unknown language or model."
    );
    ensure!(
        (1..=32).contains(&prefs.concurrency)
            && (1..=100000).contains(&prefs.max_requests)
            && prefs.max_paid <= 100000,
        "Invalid concurrency or request limit."
    );
    ensure!(
        prefs.unit_cents <= 100000000
            && prefs.budget_cents <= 100000000
            && (prefs.budget_cents == 0 || prefs.unit_cents > 0),
        "A cost cap requires a positive estimated unit price."
    );
    Ok(prefs)
}
pub fn root() -> Result<PathBuf> {
    let mut dir = crate::agents::home()?;
    for name in [".local", "share", "gpt-image-hub"] {
        dir.push(name);
        match fs::symlink_metadata(&dir) {
            Ok(m) => ensure!(
                m.is_dir() && !m.is_symlink(),
                "Local Hub settings require a regular directory."
            ),
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
    }
    Ok(dir)
}
fn read(p: &Path) -> Result<Settings> {
    match fs::symlink_metadata(p) {
        Ok(m) => ensure!(m.is_file() && m.len() <= 4096, "Invalid settings file."),
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Settings::default()),
        Err(e) => return Err(e.into()),
    }
    parse(&fs::read_to_string(p)?)
}
pub fn load() -> Result<Settings> {
    read(&root()?.join("settings.json"))
}
pub fn save(s: &str) -> Result<Value> {
    let prefs = parse(s)?;
    let root = root()?;
    fs::create_dir_all(&root)?;
    let path = root.join("settings.json");
    if let Ok(m) = fs::symlink_metadata(&path) {
        ensure!(m.is_file(), "Not a settings file.")
    }
    let mut f = NamedTempFile::new_in(root)?;
    serde_json::to_writer(&mut f, &prefs)?;
    f.as_file().sync_all()?;
    f.persist(path).map_err(|e| e.error)?;
    Ok(serde_json::to_value(prefs)?)
}
pub fn apply(job: &mut Job, s: &Settings, explicit_mode: bool) -> Result<()> {
    if !explicit_mode {
        job.mode = s.mode;
    }
    if job.model.as_deref().is_none_or(|m| m.trim() == "auto") && job.plan()?.paid {
        job.model = Some(s.model.clone());
    }
    job.plan()?;
    Ok(())
}
pub fn check_paid(s: &Settings) -> Result<()> {
    ensure!(s.max_paid > 0, "Paid jobs disabled by local settings.");
    ensure!(
        s.budget_cents == 0 || s.unit_cents <= s.budget_cents,
        "Estimated cost exceeds the configured budget."
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn billing_cannot_be_saved() {
        let mut v = serde_json::to_value(Settings::default()).unwrap();
        assert!(parse(&v.to_string()).is_ok());
        v["allowApi"] = true.into();
        assert!(parse(&v.to_string()).is_err());
        assert!(
            check_paid(&Settings {
                max_paid: 0,
                ..Default::default()
            })
            .is_err()
        );
        assert!(
            check_paid(&Settings {
                unit_cents: 10,
                budget_cents: 9,
                ..Default::default()
            })
            .is_err()
        );
    }
    #[test]
    fn explicit_subscription_beats_api_preference() {
        let s = Settings {
            mode: Mode::Api,
            ..Default::default()
        };
        let mut j = Job {
            prompt: "test".into(),
            out: "a.png".into(),
            ..Default::default()
        };
        apply(&mut j, &s, true).unwrap();
        assert!(!j.plan().unwrap().paid);
        apply(&mut j, &s, false).unwrap();
        assert!(j.plan().unwrap().authorize(false).is_err());
    }
}
