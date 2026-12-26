//! Strictly opt into the version-1 shared skill registry layout. Never change
//! existing registrations, permissions, clients, machine scopes or sync settings.
use super::{NAME, atomic, regular};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
};

const SOURCE: &str = "~/.agents/skills/gpt-image-hub";

pub(super) struct Registration {
    path: PathBuf,
    before: Vec<u8>,
    after: String,
}
impl Registration {
    pub(super) fn commit(&self) -> Result<()> {
        ensure!(
            regular(&self.path) && fs::read(&self.path)? == self.before,
            "Registry changed during deployment."
        );
        atomic(&self.path, self.after.as_bytes())
    }
}
pub(super) fn prepare(file: &Path, machine: &str) -> Result<Option<Registration>> {
    if !file.try_exists()? {
        return Ok(None);
    }
    ensure!(
        regular(file) && file.metadata()?.len() < 4 * 1024 * 1024 && !machine.is_empty(),
        "Unknown registry or machine."
    );
    let before = fs::read(file)?;
    let raw = std::str::from_utf8(&before)?;
    let text = raw.trim_start_matches('\u{feff}');
    let doc: Value = serde_json::from_str(text)?;
    let rows = doc["skills"].as_array().context("Missing skills.")?;
    ensure!(
        doc["version"] == 1 && rows.iter().all(|v| v["name"].is_string()),
        "Unknown registry."
    );
    let eligible = |list: &Value| {
        list.as_array().is_some_and(|a| {
            a.iter()
                .any(|x| x.as_str().is_some_and(|s| s.eq_ignore_ascii_case(machine)))
        })
    };
    let mut existing = rows
        .iter()
        .filter(|row| row["name"] == NAME || row["source"] == SOURCE);
    if let Some(row) = existing.next() {
        ensure!(
            existing.next().is_none()
                && row["name"] == NAME
                && row["source"] == SOURCE
                && row["class"] == "shared"
                && eligible(&row["machines"])
                && ["opencode", "codex"].iter().all(|name| row["clients"]
                    .as_array()
                    .is_some_and(|v| v.iter().any(|x| x == name))),
            "Existing registration has a different scope."
        );
        return Ok(None);
    }
    // Only install where both registered clients already include this machine.
    ensure!(
        ["opencode", "codex"]
            .iter()
            .all(|name| eligible(&doc["fleets"][name])),
        "Machine outside the registered scope."
    );
    let add = json!({"name":NAME,"class":"shared","source":SOURCE,"clients":["opencode","codex"],"machines":[machine.to_ascii_lowercase()]});
    let (_, tail) = raw.split_once("\"skills\"").context("No skills.")?;
    let rest = tail
        .trim_start()
        .strip_prefix(':')
        .context("Invalid field.")?
        .trim_start()
        .strip_prefix('[')
        .context("Invalid list.")?;
    let nl = if raw.contains("\r\n") { "\r\n" } else { "\n" };
    let mut after = raw.to_string();
    after.insert_str(
        raw.len() - rest.len(),
        &format!("{nl}    {add}{}", if rows.is_empty() { "" } else { "," }),
    );
    // Verify the semantic delta before touching the file, preserving its formatting.
    let mut check: Value = serde_json::from_str(after.trim_start_matches('\u{feff}'))?;
    ensure!(
        check["skills"].get(0) == Some(&add)
            && check["skills"]
                .as_array_mut()
                .context("Invalid skills.")?
                .remove(0)
                == add
            && check == doc,
        "Unexpected registry delta."
    );
    Ok(Some(Registration {
        path: file.to_owned(),
        before,
        after,
    }))
}

// Only remove the exact single-machine row written by this installer. If
// another tool reformatted or expanded it, the installer no longer owns it.
pub(super) fn remove(file: &Path, machine: &str) -> Result<Option<Registration>> {
    if !super::exists(file) {
        return Ok(None);
    }
    ensure!(
        regular(file) && file.metadata()?.len() < 4 * 1024 * 1024 && !machine.is_empty(),
        "Unknown registry."
    );
    let before = fs::read(file)?;
    let raw = std::str::from_utf8(&before)?;
    let mut doc: Value = serde_json::from_str(raw.trim_start_matches('\u{feff}'))?;
    ensure!(doc["version"] == 1, "Unknown registry.");
    let rows = doc["skills"].as_array_mut().context("Invalid skills.")?;
    let entry = json!({"name":NAME,"class":"shared","source":SOURCE,"clients":["opencode","codex"],"machines":[machine.to_ascii_lowercase()]});
    let Some(index) = rows
        .iter()
        .position(|v| v["name"] == NAME || v["source"] == SOURCE)
    else {
        return Ok(None);
    };
    ensure!(
        rows.remove(index) == entry
            && rows
                .iter()
                .all(|v| v["name"] != NAME && v["source"] != SOURCE),
        "Registration scope changed."
    );
    let needle = entry.to_string();
    let mut start = raw.find(&needle).context("Registration format changed.")?;
    let mut end = start + needle.len();
    if let Some(rest) = raw[end..].trim_start().strip_prefix(',') {
        end = raw.len() - rest.len();
    } else if let Some(prefix) = raw[..start].trim_end().strip_suffix(',') {
        start = prefix.len();
    }
    let mut after = raw.to_owned();
    after.replace_range(start..end, "");
    let check: Value = serde_json::from_str(after.trim_start_matches('\u{feff}'))?;
    ensure!(check == doc, "Unexpected registry delta.");
    Ok(Some(Registration {
        path: file.to_owned(),
        before,
        after,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_register_one_eligible_machine() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("registry.json");
        let text = "{\"version\":1,\"fleets\":{\"opencode\":[\"desk\",\"peer\"],\"codex\":[\"desk\"]},\"skills\":[{\"name\":\"other\"}]}";
        fs::write(&file, text).unwrap();
        assert!(prepare(&file, "peer").is_err());
        let change = prepare(&file, "DESK").unwrap().unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), text);
        change.commit().unwrap();
        assert!(prepare(&file, "desk").unwrap().is_none());
        assert!(prepare(&file, "peer").is_err());
        assert!(change.commit().is_err());
        let doc: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        assert_eq!(doc["skills"][0]["machines"], json!(["desk"]));
        assert_eq!(doc["skills"][1], json!({"name":"other"}));
        assert!(remove(&file, "peer").is_err());
        remove(&file, "desk").unwrap().unwrap().commit().unwrap();
        let restored: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        assert_eq!(restored, serde_json::from_str::<Value>(text).unwrap());
    }
}
