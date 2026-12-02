//! Keychain-backed secret storage. All keychain I/O happens off the async
//! runtime; secrets are held in zeroizing containers.

use zeroize::Zeroizing;

use crate::error::{AppError, AppResult};

const KEYCHAIN_SERVICE: &str = "com.komastudio.desktop";
const MAX_ACCOUNT_BYTES: usize = 512;
#[allow(dead_code)]
pub const MAX_PROVIDER_KEY_SLOTS: usize = 30;

/// Fails fast on programming errors (empty/oversized/control-char accounts)
/// before they turn into opaque platform-specific keyring failures.
fn validate_account(account: &str) -> AppResult<()> {
    if account.is_empty()
        || account.len() > MAX_ACCOUNT_BYTES
        || account.chars().any(char::is_control)
    {
        return Err(AppError::invalid_input("Invalid keychain account name."));
    }
    Ok(())
}

pub struct SecretString(Zeroizing<String>);

impl SecretString {
    pub fn expose(&self) -> &str {
        self.0.as_str()
    }

    pub fn snapshot(&self) -> Zeroizing<String> {
        Zeroizing::new(self.0.to_string())
    }
}

impl std::fmt::Debug for SecretString {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("SecretString([REDACTED])")
    }
}

pub async fn get(account: impl Into<String>) -> AppResult<Option<SecretString>> {
    let account = account.into();
    validate_account(&account)?;

    tokio::task::spawn_blocking(move || {
        let entry = keyring::Entry::new(KEYCHAIN_SERVICE, &account)?;

        match entry.get_password() {
            Ok(secret) => Ok(Some(SecretString(Zeroizing::new(secret)))),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(AppError::from(error)),
        }
    })
    .await?
}

pub async fn set(account: impl Into<String>, secret: impl AsRef<str>) -> AppResult<()> {
    let account = account.into();
    validate_account(&account)?;
    let secret = Zeroizing::new(secret.as_ref().to_string());

    tokio::task::spawn_blocking(move || {
        let entry = keyring::Entry::new(KEYCHAIN_SERVICE, &account)?;
        entry.set_password(secret.as_str())?;
        Ok(())
    })
    .await?
}

pub async fn delete(account: impl Into<String>) -> AppResult<()> {
    let account = account.into();
    validate_account(&account)?;

    tokio::task::spawn_blocking(move || {
        let entry = keyring::Entry::new(KEYCHAIN_SERVICE, &account)?;

        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(AppError::from(error)),
        }
    })
    .await?
}

#[allow(dead_code)]
pub fn slot_account_name(provider_id: &str, slot: usize) -> AppResult<String> {
    let trimmed = provider_id.trim();
    if trimmed.is_empty() || slot >= MAX_PROVIDER_KEY_SLOTS {
        return Err(AppError::invalid_input("Invalid provider key pool slot."));
    }
    let account = format!("{trimmed}::slot_{slot}");
    validate_account(&account)?;
    Ok(account)
}

#[allow(dead_code)]
pub async fn get_key_pool(provider_id: &str) -> AppResult<Vec<SecretString>> {
    let mut keys = Vec::new();
    for slot in 0..MAX_PROVIDER_KEY_SLOTS {
        let account = slot_account_name(provider_id, slot)?;
        if let Some(secret) = get(account).await? {
            keys.push(secret);
        }
    }
    Ok(keys)
}

#[allow(dead_code)]
pub async fn set_key_pool(provider_id: &str, keys: &[String]) -> AppResult<()> {
    if keys.len() > MAX_PROVIDER_KEY_SLOTS {
        return Err(AppError::invalid_input("Provider key pool exceeds 30-slot maximum."));
    }
    for slot in 0..MAX_PROVIDER_KEY_SLOTS {
        let account = slot_account_name(provider_id, slot)?;
        match keys.get(slot).map(|k| k.trim()).filter(|k| !k.is_empty()) {
            Some(secret) => set(account, secret).await?,
            None => delete(account).await?,
        }
    }
    Ok(())
}

#[allow(dead_code)]
pub async fn delete_key_pool(provider_id: &str) -> AppResult<()> {
    for slot in 0..MAX_PROVIDER_KEY_SLOTS {
        let account = slot_account_name(provider_id, slot)?;
        delete(account).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slot_account_name_enforces_30_slot_limit() {
        assert_eq!(slot_account_name("gemini", 0).unwrap(), "gemini::slot_0");
        assert_eq!(slot_account_name("gemini", 29).unwrap(), "gemini::slot_29");
        assert!(slot_account_name("gemini", 30).is_err());
        assert!(slot_account_name("", 0).is_err());
    }

    #[test]
    fn secret_string_debug_is_redacted() {
        let s = SecretString(Zeroizing::new("AIzaSySuperSecretKey".to_string()));
        assert_eq!(format!("{s:?}"), "SecretString([REDACTED])");
    }
}
