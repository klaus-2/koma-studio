//! Trust boundary for the runtime-artifacts manifest: path-segment policy,
//! archive-origin policy and detached-signature verification.

use base64::{engine::general_purpose::STANDARD as BASE64, Engine};

use super::profiles::RuntimeError;

/// Manifest-controlled path segments (`version`, `entry`, `fileName`) are
/// joined into filesystem paths. They must be single, relative, Win32-safe
/// components: separators, drive markers, dot-segments and trailing dots
/// (which Win32 strips, aliasing a sibling directory) are rejected.
pub fn validate_manifest_relative_path(value: &str) -> Result<(), RuntimeError> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed != value
        || value.len() > 200
        || value.starts_with('/')
        || value.starts_with('\\')
        || value.contains("..")
        || value.ends_with('.')
        || value.ends_with(' ')
        || value
            .chars()
            .any(|ch| matches!(ch, '/' | '\\' | ':') || ch.is_control())
    {
        return Err(RuntimeError::Integrity(format!(
            "unsafe path segment in runtime manifest: {value:?}"
        )));
    }
    Ok(())
}

/// The archive URL named by the manifest must stay on the manifest origin over
/// https. Debug builds may use a plain-http loopback feed for local testing.
pub fn ensure_runtime_archive_url(
    manifest_url: &str,
    archive_url: &str,
) -> Result<(), RuntimeError> {
    let base = url::Url::parse(manifest_url)?;
    let target = url::Url::parse(archive_url)?;
    let same_origin = target.host_str() == base.host_str()
        && target.port_or_known_default() == base.port_or_known_default();
    let loopback_http = cfg!(debug_assertions)
        && target.scheme() == "http"
        && matches!(
            target.host_str(),
            Some("127.0.0.1" | "localhost" | "[::1]" | "::1")
        );
    if !same_origin || (target.scheme() != "https" && !loopback_http) {
        return Err(RuntimeError::Integrity(format!(
            "runtime archive URL leaves the manifest origin: {archive_url}"
        )));
    }
    Ok(())
}

/// Official Ed25519 verifying key for the runtime-artifacts feed (raw 32-byte
/// key, standard base64). Matches `DEFAULT_RUNTIME_PUBKEY` in
/// `scripts/release/verify-release.mjs`. A build that does not set
/// `KOMA_MINI_BACKEND_ARTIFACTS_PUBKEY` still verifies against this key.
pub const DEFAULT_ARTIFACTS_PUBKEY: &str = "HdJwZKhP6eGVAVUrWh5QdYtlEPW5kzqsbD9xRNlN98w=";

/// Build-time override of [`DEFAULT_ARTIFACTS_PUBKEY`]. An empty value is a
/// misconfigured build and must fail closed, never disable verification.
const BUILD_ARTIFACTS_PUBKEY: Option<&str> = option_env!("KOMA_MINI_BACKEND_ARTIFACTS_PUBKEY");

/// Resolves the artifacts verifying key. A set-but-blank build override fails
/// closed; an unset override falls back to [`DEFAULT_ARTIFACTS_PUBKEY`].
pub fn resolved_artifacts_pubkey() -> Result<&'static str, RuntimeError> {
    resolve_artifacts_pubkey(BUILD_ARTIFACTS_PUBKEY)
}

pub(crate) fn resolve_artifacts_pubkey(env_override: Option<&str>) -> Result<&str, RuntimeError> {
    match env_override {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err(RuntimeError::Integrity(
                    "KOMA_MINI_BACKEND_ARTIFACTS_PUBKEY is empty; runtime manifest verification cannot be disabled."
                        .to_string(),
                ));
            }
            Ok(trimmed)
        }
        None => {
            if DEFAULT_ARTIFACTS_PUBKEY.trim().is_empty() {
                return Err(RuntimeError::Integrity(
                    "embedded runtime artifacts public key is empty.".to_string(),
                ));
            }
            Ok(DEFAULT_ARTIFACTS_PUBKEY)
        }
    }
}

/// Requires at least one digest. `sha256` is 64 hex chars; `sha512` is the
/// standard base64 of 64 bytes used by the artifact builders. An empty pair
/// is not a skip.
pub fn validate_digest_pair(sha256: &str, sha512: &str, label: &str) -> Result<(), RuntimeError> {
    let sha256 = sha256.trim();
    let sha512 = sha512.trim();
    if sha256.is_empty() && sha512.is_empty() {
        return Err(RuntimeError::Integrity(format!(
            "{label} is missing sha256 and sha512 digests"
        )));
    }
    if !sha256.is_empty() {
        validate_sha256_hex(sha256, label)?;
    }
    if !sha512.is_empty() {
        validate_sha512_base64(sha512, label)?;
    }
    Ok(())
}

/// Validates a 64-character hexadecimal SHA-256 digest. Blank and malformed
/// values fail closed.
pub fn validate_sha256_hex(value: &str, label: &str) -> Result<(), RuntimeError> {
    let trimmed = value.trim();
    if trimmed.len() != 64 || !trimmed.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(RuntimeError::Integrity(format!(
            "{label} sha256 must be 64 hexadecimal characters"
        )));
    }
    Ok(())
}

/// v2 runtime parts store SHA-512 as standard base64 (88 chars, including
/// padding), matching `sha512_base64_file`. Blank and truncated values fail.
pub fn validate_sha512_base64(value: &str, label: &str) -> Result<(), RuntimeError> {
    let trimmed = value.trim();
    let decoded = (!trimmed.is_empty())
        .then(|| BASE64.decode(trimmed).ok())
        .flatten();
    if decoded.as_deref().is_none_or(|bytes| bytes.len() != 64) {
        return Err(RuntimeError::Integrity(format!(
            "{label} sha512 must be standard base64 of 64 bytes"
        )));
    }
    Ok(())
}

/// Fetches `{manifest_url}.sig` and verifies it against `body`. A missing,
/// non-success or invalid signature fails closed. The caller supplies the
/// client so tests can point at a loopback listener.
pub(crate) async fn verify_fetched_manifest_signature(
    client: &reqwest::Client,
    manifest_url: &str,
    body: &[u8],
) -> Result<(), RuntimeError> {
    let public_key = resolved_artifacts_pubkey()?;
    let signature_url = format!("{manifest_url}.sig");
    let signature_response = client
        .get(&signature_url)
        .timeout(std::time::Duration::from_secs(30))
        .send()
        .await?;
    if !signature_response.status().is_success() {
        return Err(RuntimeError::Integrity(format!(
            "runtime manifest signature unavailable (HTTP {})",
            signature_response.status()
        )));
    }
    let signature = signature_response.text().await?;
    verify_artifacts_manifest_signature(public_key, body, &signature)
}

pub(crate) fn verify_artifacts_manifest_signature(
    public_key: &str,
    body: &[u8],
    signature: &str,
) -> Result<(), RuntimeError> {
    let decode = |value: &str| -> Result<Vec<u8>, RuntimeError> {
        let trimmed = value.trim();
        let normalized = trimmed.strip_prefix("ed25519-").unwrap_or(trimmed);
        BASE64.decode(normalized.trim()).map_err(|_| {
            RuntimeError::Integrity("invalid base64 in runtime manifest signature.".to_string())
        })
    };

    let key_bytes = decode(public_key)?;
    let key_array: [u8; 32] = key_bytes.as_slice().try_into().map_err(|_| {
        RuntimeError::Integrity("runtime manifest public key must be 32 bytes.".to_string())
    })?;
    let verifying_key = ed25519_dalek::VerifyingKey::from_bytes(&key_array).map_err(|error| {
        RuntimeError::Integrity(format!("invalid runtime manifest public key: {error}"))
    })?;

    let signature_bytes = decode(signature)?;
    let signature = ed25519_dalek::Signature::from_slice(&signature_bytes).map_err(|error| {
        RuntimeError::Integrity(format!("invalid runtime manifest signature: {error}"))
    })?;

    verifying_key
        .verify_strict(body, &signature)
        .map_err(|error| {
            RuntimeError::Integrity(format!(
                "runtime manifest signature verification failed: {error}"
            ))
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_or_invalid_manifest_signature_fails_closed() {
        use ed25519_dalek::{Signer, SigningKey};
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let body = br#"{"schemaVersion":3}"#;
        let signing = SigningKey::from_bytes(&[9_u8; 32]);
        let foreign_signature = format!(
            "ed25519-{}",
            BASE64.encode(signing.sign(body).to_bytes())
        );
        let server = std::thread::spawn(move || {
            for stream in listener.incoming().take(2) {
                let mut stream = stream.unwrap();
                let mut request = [0_u8; 1024];
                let read = stream.read(&mut request).unwrap_or(0);
                let head = String::from_utf8_lossy(&request[..read]);
                let path = head.split_whitespace().nth(1).unwrap_or("/");
                let (status, payload) = if path.ends_with("manifest.json.sig") {
                    ("404 Not Found", String::new())
                } else {
                    ("200 OK", foreign_signature.clone())
                };
                let response = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
                    payload.len()
                );
                let _ = stream.write_all(response.as_bytes());
            }
        });

        let client = reqwest::Client::new();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let missing = runtime.block_on(verify_fetched_manifest_signature(
            &client,
            &format!("http://{address}/manifest.json"),
            body,
        ));
        assert!(matches!(missing, Err(RuntimeError::Integrity(_))));

        let invalid = runtime.block_on(verify_fetched_manifest_signature(
            &client,
            &format!("http://{address}/other.json"),
            body,
        ));
        assert!(matches!(invalid, Err(RuntimeError::Integrity(_))));
        server.join().unwrap();
    }

    #[test]
    fn rejects_unsafe_manifest_path_segments() {
        for safe in [
            "1.1.0",
            "mini-backend.exe",
            "runtime-cpu-1.1.0-win32-x64.zip",
        ] {
            assert!(validate_manifest_relative_path(safe).is_ok(), "{safe}");
        }
        for unsafe_value in [
            "",
            ".",
            "..",
            "../escape",
            "nested/file",
            "nested\\file",
            "C:evil",
            "name.",
            "name ",
            " lead",
        ] {
            assert!(
                validate_manifest_relative_path(unsafe_value).is_err(),
                "{unsafe_value:?} must be rejected"
            );
        }
    }

    #[test]
    fn rejects_archive_urls_off_the_manifest_origin() {
        let manifest = "https://api.example.com/updates/latest.json";
        assert!(ensure_runtime_archive_url(
            manifest,
            "https://api.example.com/updates/runtime.zip"
        )
        .is_ok());
        assert!(
            ensure_runtime_archive_url(manifest, "https://attacker.example/runtime.zip").is_err()
        );
        assert!(
            ensure_runtime_archive_url(manifest, "http://api.example.com/runtime.zip").is_err()
        );
    }

    #[test]
    fn verifies_and_rejects_manifest_signatures() {
        use ed25519_dalek::{Signer, SigningKey};

        let signing = SigningKey::from_bytes(&[7_u8; 32]);
        let body = br#"{"version":"1.0.0"}"#;
        let signature = signing.sign(body);
        let public_key = format!(
            "ed25519-{}",
            BASE64.encode(signing.verifying_key().to_bytes())
        );
        let signature_value = format!("ed25519-{}", BASE64.encode(signature.to_bytes()));

        assert!(verify_artifacts_manifest_signature(&public_key, body, &signature_value).is_ok());
        assert!(
            verify_artifacts_manifest_signature(&public_key, b"tampered", &signature_value)
                .is_err()
        );

        let other = SigningKey::from_bytes(&[8_u8; 32]);
        let other_key = format!(
            "ed25519-{}",
            BASE64.encode(other.verifying_key().to_bytes())
        );
        assert!(verify_artifacts_manifest_signature(&other_key, body, &signature_value).is_err());
    }

    #[test]
    fn default_artifacts_pubkey_is_a_32_byte_verifying_key() {
        let bytes = BASE64
            .decode(DEFAULT_ARTIFACTS_PUBKEY)
            .expect("default pubkey is standard base64");
        let key_array: [u8; 32] = bytes
            .as_slice()
            .try_into()
            .expect("default pubkey is 32 bytes");
        assert!(ed25519_dalek::VerifyingKey::from_bytes(&key_array).is_ok());
    }

    #[test]
    fn resolve_artifacts_pubkey_falls_back_and_fails_closed_on_blank() {
        assert_eq!(
            resolve_artifacts_pubkey(None).unwrap(),
            DEFAULT_ARTIFACTS_PUBKEY
        );
        assert!(matches!(
            resolve_artifacts_pubkey(Some("")),
            Err(RuntimeError::Integrity(_))
        ));
        assert!(matches!(
            resolve_artifacts_pubkey(Some("   ")),
            Err(RuntimeError::Integrity(_))
        ));
        assert_eq!(resolve_artifacts_pubkey(Some("  custom  ")).unwrap(), "custom");
    }

    #[test]
    fn validate_sha512_base64_requires_64_decoded_bytes() {
        let valid = BASE64.encode([0xab_u8; 64]);
        assert!(validate_sha512_base64(&valid, "part").is_ok());
        assert!(validate_sha512_base64(&format!("  {valid}  "), "part").is_ok());
        for invalid in ["", "   ", "not-base64", &BASE64.encode([0_u8; 32])] {
            assert!(
                matches!(
                    validate_sha512_base64(invalid, "part"),
                    Err(RuntimeError::Integrity(_))
                ),
                "{invalid:?} must be rejected"
            );
        }
    }

    #[test]
    fn validate_digest_pair_rejects_empty_and_malformed_digests() {
        let sha256 = "a".repeat(64);
        let sha512 = BASE64.encode([0xcd_u8; 64]);
        assert!(validate_digest_pair(&sha256, "", "overlay").is_ok());
        assert!(validate_digest_pair("", &sha512, "overlay").is_ok());
        assert!(validate_digest_pair(&sha256, &sha512, "overlay").is_ok());
        for (sha256, sha512) in [
            ("", ""),
            ("  ", "\t"),
            ("abcd", ""),
            ("", "not-base64"),
            ("", &BASE64.encode([0_u8; 32])),
        ] {
            assert!(
                matches!(
                    validate_digest_pair(sha256, sha512, "overlay"),
                    Err(RuntimeError::Integrity(_))
                ),
                "{sha256:?}/{sha512:?} must be rejected"
            );
        }
    }
}
