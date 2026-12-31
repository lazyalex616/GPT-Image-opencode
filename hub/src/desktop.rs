//! Preferences for both desktop shells. Language stays in the existing settings file.
use crate::{agents, settings};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    env, fs,
    path::{Path, PathBuf},
};

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Preferences {
    language: String,
    theme: String,
    auto_start: bool,
    silent: bool,
    auto_update: bool,
}

impl Default for Preferences {
    fn default() -> Self {
        Self {
            language: "system".into(),
            theme: "system".into(),
            auto_start: false,
            silent: false,
            auto_update: true,
        }
    }
}

fn parse(input: &str) -> Result<Preferences> {
    let mut p: Preferences = serde_json::from_str(input)?;
    ensure!(
        matches!(p.language.as_str(), "system" | "en" | "zh")
            && matches!(p.theme.as_str(), "system" | "light" | "dark"),
        "Unsupported desktop language or theme."
    );
    p.silent &= p.auto_start;
    Ok(p)
}

fn load() -> Result<(Preferences, bool)> {
    let file = settings::root()?.join("desktop.json");
    let exists = agents::exists(&file);
    let mut p = if exists {
        ensure!(
            agents::regular(&file) && file.metadata()?.len() <= 4096,
            "Invalid desktop preferences."
        );
        parse(&fs::read_to_string(file)?)?
    } else {
        Preferences::default()
    };
    p.language = settings::load()?.language;
    Ok((p, exists))
}

pub fn preferences() -> Result<Value> {
    let (p, initialized) = load()?;
    let mut result = serde_json::to_value(p)?;
    result["initialized"] = json!(initialized);
    result["canApplyUpdate"] = json!(cfg!(windows));
    Ok(result)
}

fn launcher() -> Result<PathBuf> {
    #[cfg(target_os = "linux")]
    if let Some(image) = env::var_os("APPIMAGE") {
        return Ok(PathBuf::from(image));
    }
    let exe = env::current_exe()?
        .with_file_name(format!("gpt-image-hub-desktop{}", env::consts::EXE_SUFFIX));
    Ok(if exe.is_file() {
        exe
    } else {
        exe.with_file_name("GPT-Image-Hub-Desktop.exe")
    })
}

pub fn save(input: &str) -> Result<Value> {
    let next = parse(input)?;
    let (old, _) = load()?;
    let root = settings::root()?;
    fs::create_dir_all(&root)?;
    // Saving an enabled preference also repairs a moved launcher.
    let changed = next.auto_start || old.auto_start;
    let path = launcher()?;
    if changed {
        register(&next, &path)?;
    }
    let result = (|| -> Result<()> {
        if next.language != old.language {
            let mut cfg = settings::load()?;
            cfg.language = next.language.clone();
            settings::save(&serde_json::to_string(&cfg)?)?;
        }
        agents::atomic(&root.join("desktop.json"), &serde_json::to_vec(&next)?)
    })();
    if let Err(e) = result {
        if changed {
            let _ = register(&old, &path);
        }
        if old.language != next.language {
            let mut cfg = settings::load()?;
            cfg.language = old.language;
            settings::save(&serde_json::to_string(&cfg)?)?;
        }
        return Err(e);
    }
    preferences()
}

#[cfg(windows)]
pub fn refresh_startup(path: &Path) -> Result<()> {
    let (prefs, _) = load()?;
    let previous = launcher()?;
    if prefs.auto_start
        && current_startup()?.is_none_or(|s| s.contains(&previous.to_string_lossy().to_lowercase()))
    {
        register(&prefs, path)?;
    }
    Ok(())
}

fn register(p: &Preferences, path: &Path) -> Result<()> {
    if p.auto_start {
        ensure!(
            path.is_absolute() && path.is_file(),
            "Desktop executable not found."
        );
    }
    let exe = path.to_str().context("Invalid executable name.")?;
    ensure!(!exe.contains(['\n', '\r']), "Invalid desktop path.");
    startup(exe, p.auto_start, p.silent)
}

#[cfg(windows)]
use startup_entry::{current_startup, startup};

#[cfg(windows)]
mod startup_entry {
    use super::*;
    use windows_sys::{
        Win32::{
            Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS},
            System::Registry::*,
        },
        core::w,
    };

    const RUN: *const u16 = w!(r"Software\Microsoft\Windows\CurrentVersion\Run");
    const NAME: *const u16 = w!("GPT-Image Hub");

    pub(super) fn current_startup() -> Result<Option<String>> {
        let mut value = [0u16; 1024];
        let mut bytes = std::mem::size_of_val(&value) as u32;
        // RegGetValueW returns the size in bytes including the UTF-16 terminator.
        let result = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                RUN,
                NAME,
                RRF_RT_REG_SZ,
                std::ptr::null_mut(),
                value.as_mut_ptr().cast(),
                &mut bytes,
            )
        };
        if result == ERROR_FILE_NOT_FOUND {
            return Ok(None);
        }
        ensure!(
            result == ERROR_SUCCESS,
            "Unable to read the Windows startup entry."
        );
        let entry = String::from_utf16(&value[..(bytes as usize / 2).saturating_sub(1)])?;
        Ok(Some(entry.to_lowercase()))
    }

    pub(super) fn startup(exe: &str, enabled: bool, silent: bool) -> Result<()> {
        let status = if enabled {
            let args = if silent { " --silent" } else { "" };
            let value: Vec<u16> = format!("\"{exe}\" --autostart{args}\0")
                .encode_utf16()
                .collect();
            ensure!(value.len() <= 260, "Windows startup command is too long.");
            // The UTF-16 buffer includes a terminator and lives across this call.
            unsafe {
                RegSetKeyValueW(
                    HKEY_CURRENT_USER,
                    RUN,
                    NAME,
                    REG_SZ,
                    value.as_ptr().cast(),
                    (value.len() * 2) as u32,
                )
            }
        } else {
            unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, RUN, NAME) }
        };
        ensure!(
            status == ERROR_SUCCESS || (!enabled && status == ERROR_FILE_NOT_FOUND),
            "Unable to change Windows startup."
        );
        Ok(())
    }
}

#[cfg(not(windows))]
fn startup(exe: &str, enabled: bool, silent: bool) -> Result<()> {
    #[cfg(target_os = "macos")]
    let (path, content) = {
        let path =
            agents::home()?.join("Library/LaunchAgents/io.github.lazyalex616.gpt-image-hub.plist");
        (path, plist(exe, silent))
    };
    #[cfg(not(target_os = "macos"))]
    let (path, content) = {
        let config = env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .unwrap_or(agents::home()?.join(".config"));
        (
            config.join("autostart/gpt-image-hub.desktop"),
            xdg(exe, silent),
        )
    };
    if enabled {
        fs::create_dir_all(path.parent().context("Missing startup directory.")?)?;
        agents::atomic(&path, content.as_bytes())?;
    } else if agents::regular(&path) {
        fs::remove_file(path)?;
    }
    Ok(())
}

#[cfg(any(target_os = "macos", test))]
fn plist(exe: &str, silent: bool) -> String {
    let path = exe
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    let arg = if silent {
        "<string>--silent</string>"
    } else {
        ""
    };
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>Label</key><string>io.github.lazyalex616.gpt-image-hub</string>
<key>ProgramArguments</key><array><string>{path}</string><string>--autostart</string>{arg}</array>
<key>RunAtLoad</key><true/></dict></plist>"#
    )
}

#[cfg(any(target_os = "linux", test))]
fn xdg(exe: &str, silent: bool) -> String {
    let path = exe
        .replace('\\', r"\\")
        .replace('"', "\\\"")
        .replace('$', r"\$")
        .replace('`', r"\`")
        .replace('%', "%%")
        .replace('\\', r"\\");
    let arg = if silent { " --silent" } else { "" };
    format!(
        "[Desktop Entry]\nType=Application\nName=GPT-Image Hub\nExec=\"{path}\" --autostart{arg}\nTerminal=false\n"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn startup_defaults_and_launchers() {
        let p = Preferences::default();
        assert!(!p.auto_start && !p.silent && p.auto_update);
        let mut object = serde_json::to_value(&p).unwrap();
        object["silent"] = json!(true);
        assert_eq!(parse(&object.to_string()).unwrap(), p);
        object["theme"] = json!("blue");
        assert!(parse(&object.to_string()).is_err());
        let xml = plist("/A & B/Hub", true);
        assert!(xml.contains("&amp;") && roxmltree::Document::parse(&xml).is_ok());
        assert!(!plist("/Hub", false).contains("--silent"));
        assert!(xdg("/A B/100%/Hub", true).contains("\"/A B/100%%/Hub\" --autostart --silent"));
    }
}
