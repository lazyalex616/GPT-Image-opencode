//! Narrow IPC surface. Paths, commands and billing switches never come from the webview.
use serde::Deserialize;
use serde_json::{Value, json};
use zeroize::Zeroizing;

pub type Result<T> = std::result::Result<T, &'static str>;
const INVALID: &str = "INVALID_INPUT";

#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    Platform,
    Status,
    Scan,
    Quota,
    Tasks,
    Models,
    Capabilities,
    Settings,
    Preferences,
    SavePreferences,
    Manage,
    ApplyUpdate,
    SaveSettings,
    SetKey,
    Login,
    Deploy,
    Repair,
    Uninstall,
    Batch,
    Export,
    Update,
    OpenRelease,
}

pub struct Request {
    pub args: &'static [&'static str],
    pub stdin: Option<Zeroizing<Vec<u8>>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Key {
    key: String,
    replace: bool,
}

fn valid_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 96
        && s.chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_'))
}

// The bundled CLI owns the agent catalog and resolves all destinations.
fn agent_id(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|id| id != "chatgpt" && valid_id(id))
}

pub fn prepare(action: Action, input: Value) -> Result<Request> {
    use Action::*;
    let mut stdin = None;
    let args: &'static [&str] = match action {
        SaveSettings | SavePreferences | Manage | Deploy | Repair | Batch => {
            let fields = input.as_object().ok_or(INVALID)?;
            let bytes = serde_json::to_vec(&input).map_err(|_| INVALID)?;
            if bytes.len() > 4096 {
                return Err(INVALID);
            }
            stdin = Some(Zeroizing::new(bytes));
            match action {
                SaveSettings => &["settings", "--stdin"], // CLI validates the complete settings schema.
                SavePreferences => &["desktop", "save", "--stdin"],
                Manage => {
                    if fields.len() != 2
                        || !agent_id(&input["id"])
                        || !matches!(
                            input["operation"].as_str(),
                            Some("install" | "uninstall" | "enable" | "disable")
                        )
                    {
                        return Err(INVALID);
                    }
                    &["agents", "manage", "--stdin"]
                }
                Batch => {
                    if fields.len() != 2
                        || !input["id"].as_str().is_some_and(valid_id)
                        || !matches!(input["action"].as_str(), Some("pause" | "cancel"))
                    {
                        return Err(INVALID);
                    }
                    &["batch", "--stdin"]
                }
                _ => {
                    let ids = input["targets"].as_array().ok_or(INVALID)?;
                    if fields.len() != 1 || ids.is_empty() || !ids.iter().all(agent_id) {
                        return Err(INVALID);
                    }
                    if action == Deploy {
                        &["agents", "deploy", "--stdin"]
                    } else {
                        &["agents", "repair", "--stdin"]
                    }
                }
            }
        }
        SetKey => {
            let key: Key = serde_json::from_value(input).map_err(|_| INVALID)?;
            let bytes = Zeroizing::new(key.key.into_bytes());
            if !(24..=1024).contains(&bytes.len())
                || !bytes.starts_with(b"sk-")
                || bytes.starts_with(b"sk-admin-")
                || !bytes
                    .iter()
                    .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(b))
            {
                return Err(INVALID);
            }
            stdin = Some(bytes);
            if key.replace {
                &["key", "set", "--stdin", "--replace"]
            } else {
                &["key", "set", "--stdin"]
            }
        }
        Uninstall if input == json!({"confirm":true}) => &["agents", "uninstall", "--confirm"],
        ApplyUpdate if input == json!({"quiet":true}) => {
            &["agents", "update", "--apply", "--desktop", "--quiet"]
        }
        _ if !input.is_null() => return Err(INVALID),
        Status => &["status"],
        Quota => &["quota"],
        Tasks => &["tasks"],
        Models => &["models"],
        Capabilities => &["capabilities"],
        Settings => &["settings"],
        Preferences => &["desktop", "preferences"],
        ApplyUpdate => &["agents", "update", "--apply", "--desktop"],
        Scan => &["agents", "scan"],
        Update => &["agents", "update"],
        Export => &["skill", "export", "--dir"],
        Platform | Login | OpenRelease | Uninstall => return Err(INVALID),
    };
    Ok(Request { args, stdin })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_raw_commands_or_implicit_privileges() {
        for action in ["generate", "shell", "openUrl", "apply", "batchStart"] {
            assert!(serde_json::from_value::<Action>(json!(action)).is_err());
        }
        assert!(prepare(Action::Export, json!({"dir":"/tmp"})).is_err());
        assert!(prepare(Action::Update, json!({"apply":true})).is_err());
        assert!(prepare(Action::Uninstall, Value::Null).is_err());
        assert!(prepare(Action::Uninstall, json!({"confirm":true})).is_ok());
    }

    #[test]
    fn explicit_supported_targets_only() {
        for ids in [
            json!([]),
            json!(["../codex"]),
            json!(["chatgpt"]),
            json!(["cursor", ""]),
        ] {
            assert!(prepare(Action::Deploy, json!({"targets":ids})).is_err());
        }
        let req = prepare(
            Action::Repair,
            json!({"targets":["cursor","opencode","grok"]}),
        )
        .unwrap();
        assert_eq!(req.args, &["agents", "repair", "--stdin"]);
        assert!(req.stdin.is_some());
        assert!(prepare(Action::Manage, json!({"id":"codex","operation":"enable"})).is_ok());
        assert!(prepare(Action::Manage, json!({"id":"claude","operation":"run"})).is_err());
        assert!(prepare(Action::ApplyUpdate, json!({"url":"file:///"})).is_err());
        assert_eq!(
            prepare(Action::ApplyUpdate, json!({"quiet":true}))
                .unwrap()
                .args
                .last(),
            Some(&"--quiet")
        );
    }

    #[test]
    fn never_start_resume_or_bill() {
        for op in ["resume", "run", "start", "retry", "submit"] {
            assert!(prepare(Action::Batch, json!({"action":op,"id":"a"})).is_err());
        }
        assert!(
            prepare(
                Action::Batch,
                json!({"action":"cancel","id":"a","allowApi":true})
            )
            .is_err()
        );
        assert!(prepare(Action::Batch, json!({"action":"pause","id":"a"})).is_ok());
    }

    #[test]
    fn credential_only_sent_as_stdin() {
        let key = "sk-this-is-an-offline-test-value";
        let req = prepare(Action::SetKey, json!({"key":key,"replace":false})).unwrap();
        assert_eq!(req.args, &["key", "set", "--stdin"]);
        assert_eq!(req.stdin.unwrap().as_slice(), key.as_bytes());
    }
}
