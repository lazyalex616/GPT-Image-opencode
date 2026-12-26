//! Only the dedicated Hub credential and the explicitly scoped process override are consulted.
use anyhow::{Context, Result, ensure};
use zeroize::Zeroizing;

const ENV: &str = "GPT_IMAGE_HUB_API_KEY";
pub type Secret = Zeroizing<String>;
pub fn validate(key: &str) -> Result<()> {
    ensure!(
        key.starts_with("sk-")
            && !key.starts_with("sk-admin-")
            && (24..=1024).contains(&key.len())
            && key
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c)),
        "Expected an OpenAI project key."
    );
    Ok(())
}
pub fn load() -> Result<Secret> {
    let key = match std::env::var(ENV) {
        Ok(k) => Zeroizing::new(k),
        Err(std::env::VarError::NotPresent) => platform::read()?
            .context("No Hub credential. Set GPT_IMAGE_HUB_API_KEY through a secret manager.")?,
        Err(_) => anyhow::bail!("Invalid Hub credential encoding."),
    };
    validate(&key)?;
    Ok(key)
}
pub fn state() -> (bool, &'static str, bool) {
    let stored = platform::read().ok().flatten().is_some();
    if let Some(key) = std::env::var_os(ENV) {
        (
            key.to_str().is_some_and(|k| validate(k).is_ok()),
            "environment",
            stored,
        )
    } else if stored {
        (true, "credential", true)
    } else {
        (false, "none", false)
    }
}
pub fn set(key: &str, replace: bool) -> Result<()> {
    validate(key)?;
    ensure!(
        std::env::var_os(ENV).is_none(),
        "A process credential currently overrides saved keys. No change made."
    );
    ensure!(
        replace || platform::read()?.is_none(),
        "Credential already exists. Use --replace to change it."
    );
    platform::write(key)?;
    ensure!(
        platform::read()?.as_deref().map(|k| k.as_str()) == Some(key),
        "Credential verification failed."
    );
    Ok(())
}

#[cfg(not(windows))]
mod platform {
    use super::*;
    pub(super) fn read() -> Result<Option<Secret>> {
        Ok(None)
    }
    pub(super) fn write(_: &str) -> Result<()> {
        anyhow::bail!("Use a secret manager to inject GPT_IMAGE_HUB_API_KEY on this platform.")
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use windows_sys::Win32::Security::Credentials::{
        CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC, CREDENTIALW, CredFree, CredReadW, CredWriteW,
    };
    use windows_sys::core::w;
    const TARGET: *const u16 = w!("GPT-Image Hub/OpenAI Images");
    pub(super) fn read() -> Result<Option<Secret>> {
        let mut record = std::ptr::null_mut();
        // The OS owns the returned allocation until CredFree. Copy only the bounded blob.
        if unsafe { CredReadW(TARGET, CRED_TYPE_GENERIC, 0, &mut record) } == 0 {
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() == Some(1168) {
                return Ok(None);
            }
            anyhow::bail!("Cannot read Windows Credential Manager.")
        }
        let value = unsafe {
            let entry = &*record;
            let len = entry.CredentialBlobSize as usize;
            let result = if !entry.CredentialBlob.is_null() && (1..=1024).contains(&len) {
                std::str::from_utf8(std::slice::from_raw_parts(entry.CredentialBlob, len))
                    .ok()
                    .map(|s| Zeroizing::new(s.to_owned()))
            } else {
                None
            };
            CredFree(record.cast());
            result
        };
        let secret = value.context("Invalid stored credential.")?;
        validate(&secret)?;
        Ok(Some(secret))
    }
    pub(super) fn write(key: &str) -> Result<()> {
        let credential = CREDENTIALW {
            Type: CRED_TYPE_GENERIC,
            TargetName: TARGET.cast_mut(),
            UserName: w!("OpenAI").cast_mut(),
            CredentialBlobSize: key.len() as u32,
            CredentialBlob: key.as_ptr().cast_mut(),
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            ..Default::default()
        };
        // CredWriteW takes a const credential and copies its input before returning.
        ensure!(
            unsafe { CredWriteW(&credential, 0) } != 0,
            "Windows Credential Manager refused the write."
        );
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reject_non_project_secrets() {
        for key in [
            "",
            "invalid",
            "sk-too-short",
            "sk-admin-not-a-valid-project-credential",
            "sk-should-not-be-sent\nas-a-header",
        ] {
            assert!(validate(key).is_err());
        }
    }
}
