//! Register the shared guide for OpenCode only. Older Hub installers also
//! opted Codex in. Narrow only an exact, verified single-machine Hub entry.
use super::{NAME, atomic, regular};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
};

const SOURCE: &str = "~/.agents/skills/gpt-image-hub";

// A synced registry describes the machine that installed the guide. A
// different machine can consume it locally without joining the source fleet.
pub(super) fn synced(file: &Path, machine: &str) -> Result<bool> {
    if !super::exists(file) {
        return Ok(false);
    }
    ensure!(
        regular(file) && file.metadata()?.len() < 4 * 1024 * 1024 && !machine.is_empty(),
        "Unknown registry or machine."
    );
    let raw = fs::read_to_string(file)?;
    let doc: Value = serde_json::from_str(raw.trim_start_matches('\u{feff}'))?;
    let rows = doc["skills"].as_array().context("Missing skills.")?;
    ensure!(
        doc["version"] == 1 && rows.iter().all(|v| v["name"].is_string()),
        "Unknown registry."
    );
    let mut matching = rows
        .iter()
        .filter(|row| row["name"] == NAME || row["source"] == SOURCE);
    let Some(row) = matching.next() else {
        return Ok(false);
    };
    let Some(source) = row["machines"][0].as_str() else {
        return Ok(false);
    };
    Ok(!source.trim().is_empty()
        && !source.eq_ignore_ascii_case(machine)
        && matching.next().is_none()
        && *row == entry(source))
}

fn entry(machine: &str) -> Value {
    json!({"name":NAME,"class":"opencode-only","source":SOURCE,"clients":["opencode"],"machines":[machine.to_ascii_lowercase()]})
}

fn legacy_entry(machine: &str) -> Value {
    json!({"name":NAME,"class":"shared","source":SOURCE,"clients":["opencode","codex"],"machines":[machine.to_ascii_lowercase()]})
}

pub(super) struct Registration {
    pub(super) created: bool,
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
pub(super) fn prepare(
    file: &Path,
    machine: &str,
    can_migrate: bool,
) -> Result<Option<Registration>> {
    if !super::exists(file) {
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
        .enumerate()
        .filter(|(_, row)| row["name"] == NAME || row["source"] == SOURCE);
    let add = entry(machine);
    if let Some((index, row)) = existing.next() {
        ensure!(
            existing.next().is_none()
                && row["name"] == NAME
                && row["source"] == SOURCE
                && eligible(&row["machines"]),
            "Existing registration has a different scope."
        );
        if (row["class"] == "opencode-only" || row["class"] == "shared")
            && row["clients"] == add["clients"]
        {
            return Ok(None);
        }
        ensure!(
            can_migrate && *row == legacy_entry(machine),
            "Existing registration has a different scope."
        );
        // Require the precise serialization originally written by Hub.
        // Compare parsed documents too, so no unrelated row can be changed.
        let after = raw.replacen(&row.to_string(), &add.to_string(), 1);
        let mut expected = doc;
        expected["skills"][index] = add;
        let actual: Value = serde_json::from_str(after.trim_start_matches('\u{feff}'))?;
        ensure!(actual == expected, "Unexpected registry delta.");
        return Ok(Some(Registration {
            created: false,
            path: file.to_owned(),
            before,
            after,
        }));
    }
    ensure!(
        eligible(&doc["fleets"]["opencode"]),
        "Machine outside the registered scope."
    );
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
        created: true,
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
    let Some(index) = rows
        .iter()
        .position(|v| v["name"] == NAME || v["source"] == SOURCE)
    else {
        return Ok(None);
    };
    let removed = rows.remove(index);
    ensure!(
        (removed == entry(machine) || removed == legacy_entry(machine))
            && rows
                .iter()
                .all(|v| v["name"] != NAME && v["source"] != SOURCE),
        "Registration scope changed."
    );
    let needle = removed.to_string();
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
        created: false,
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
        assert!(prepare(&file, "unknown", false).is_err());
        // Membership in the Codex fleet is unrelated to this deployment.
        assert!(prepare(&file, "peer", false).unwrap().unwrap().created);
        let change = prepare(&file, "DESK", false).unwrap().unwrap();
        assert!(change.created);
        assert_eq!(fs::read_to_string(&file).unwrap(), text);
        change.commit().unwrap();
        assert!(prepare(&file, "desk", false).unwrap().is_none());
        assert!(prepare(&file, "peer", true).is_err());
        assert!(change.commit().is_err());
        let doc: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        assert_eq!(doc["skills"][0], entry("desk"));
        assert_eq!(doc["skills"][1], json!({"name":"other"}));
        assert!(remove(&file, "peer").is_err());
        remove(&file, "desk").unwrap().unwrap().commit().unwrap();
        let restored: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        assert_eq!(restored, serde_json::from_str::<Value>(text).unwrap());
    }

    #[test]
    fn migration_only_narrows_the_exact_legacy_entry() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("registry.json");
        let document = |row: &str| {
            format!(
                "\u{feff}{{\"version\":1,\"skills\":[{{\"name\": \"other\"}},\r\n    {row}]}}\r\n"
            )
        };
        let legacy = legacy_entry("desk");
        let old = document(&legacy.to_string());
        fs::write(&file, &old).unwrap();
        assert!(prepare(&file, "desk", false).is_err());
        let change = prepare(&file, "DESK", true).unwrap().unwrap();
        assert!(!change.created);
        assert_eq!(fs::read_to_string(&file).unwrap(), old);
        change.commit().unwrap();
        let expected = document(&entry("desk").to_string());
        assert_eq!(fs::read_to_string(&file).unwrap(), expected);
        assert!(prepare(&file, "desk", true).unwrap().is_none());
        assert!(change.commit().is_err());

        for row in [
            serde_json::to_string_pretty(&legacy).unwrap(),
            format!("{legacy},{legacy}"),
            legacy.to_string().replace("\"desk\"", "\"desk\",\"peer\""),
            legacy
                .to_string()
                .replace("\"codex\"", "\"codex\",\"other\""),
            legacy.to_string().replace("\"opencode\"", "\"excluded\""),
        ] {
            let custom = document(&row);
            fs::write(&file, &custom).unwrap();
            assert!(prepare(&file, "desk", true).is_err());
            assert!(remove(&file, "desk").is_err());
            assert_eq!(fs::read_to_string(&file).unwrap(), custom);
        }
    }
}
