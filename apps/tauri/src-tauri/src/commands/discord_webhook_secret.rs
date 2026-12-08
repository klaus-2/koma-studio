use crate::services::secret_store;

const WEBHOOK_URL_ACCOUNT: &str = "discord_webhook_url";

#[tauri::command(rename = "desktop-api:discord-webhook:secret-url:load")]
pub async fn discord_webhook_secret_load() -> Result<Option<String>, String> {
    let secret = secret_store::get(WEBHOOK_URL_ACCOUNT)
        .await
        .map_err(|error| error.to_string())?;
    Ok(secret.map(|value| value.expose().to_owned()))
}

#[tauri::command(rename = "desktop-api:discord-webhook:secret-url:save")]
pub async fn discord_webhook_secret_save(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        secret_store::delete(WEBHOOK_URL_ACCOUNT)
            .await
            .map_err(|error| error.to_string())?;
        return Ok(());
    }
    secret_store::set(WEBHOOK_URL_ACCOUNT, trimmed)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command(rename = "desktop-api:discord-webhook:secret-url:clear")]
pub async fn discord_webhook_secret_clear() -> Result<(), String> {
    secret_store::delete(WEBHOOK_URL_ACCOUNT)
        .await
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn webhook_url_account_is_fixed() {
        assert_eq!(WEBHOOK_URL_ACCOUNT, "discord_webhook_url");
    }
}
