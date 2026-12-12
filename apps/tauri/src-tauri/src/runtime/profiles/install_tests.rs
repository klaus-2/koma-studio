use base64::{Engine as _, engine::general_purpose};
use sha2::{Digest, Sha512};

use super::*;

#[test]
fn install_result_populates_fields_consistently() {
    let blocked = install_result(false, "nvidia-cuda", "runtime_manual_install_dev_only_unavailable");
    assert!(!blocked.ok);
    assert_eq!(blocked.profile, "nvidia-cuda");
    assert_eq!(
        blocked.reason.as_deref(),
        Some("runtime_manual_install_dev_only_unavailable")
    );
}

#[test]
fn validated_manifest_publishes_only_its_own_profiles() {
    let raw = include_str!("fixtures/mini-backend-manifest-v2.golden.json");
    let mut manifest: MiniBackendRuntimeArtifactManifest = serde_json::from_str(raw).unwrap();
    for record in manifest.profiles.values_mut() {
        for part in &mut record.parts {
            part.sha512 = general_purpose::STANDARD.encode([0xab_u8; 64]);
        }
    }
    ensure_manifest_schema_v2(&manifest).unwrap();
    let manifest = ValidatedManifest::Legacy {
        url: "https://example.com/mini-backend-latest-win32-x64.json".to_string(),
        manifest,
    };

    assert_eq!(
        manifest.published_profiles(),
        HashSet::from(["cpu".to_string(), "nvidia-cuda".to_string()])
    );
}

#[test]
fn validate_manifest_relative_path_rejects_traversal_and_absolute_paths() {
    assert!(validate_manifest_relative_path("1.4.0").is_ok());
    assert!(validate_manifest_relative_path("koma-mini-backend.exe").is_ok());

    assert!(validate_manifest_relative_path("").is_err());
    assert!(validate_manifest_relative_path("../escape").is_err());
    assert!(validate_manifest_relative_path("nested/file").is_err());
    assert!(validate_manifest_relative_path("/etc/passwd").is_err());
    assert!(validate_manifest_relative_path("C:\\Windows\\System32").is_err());
}

#[test]
fn ensure_runtime_archive_url_allows_trusted_https_and_rejects_http() {
    let manifest_url = "https://github.com/klaus-2/koma-studio/releases/download/v1.4.0/manifest.json";
    let valid_part = "https://github.com/klaus-2/koma-studio/releases/download/v1.4.0/runtime-part1.tar.zst";
    assert!(ensure_runtime_archive_url(manifest_url, valid_part).is_ok());

    let insecure_part = "http://github.com/klaus-2/koma-studio/releases/download/v1.4.0/runtime-part1.tar.zst";
    assert!(ensure_runtime_archive_url(manifest_url, insecure_part).is_err());
}

#[test]
fn sha512_base64_file_matches_known_digest_and_errors_on_missing() {
    let dir = tempfile::tempdir().expect("create tempdir");
    let file_path = dir.path().join("part.bin");
    let payload = b"koma-runtime-part-fixture";
    fs::write(&file_path, payload).expect("write fixture");

    let expected = general_purpose::STANDARD.encode(Sha512::digest(payload));
    assert_eq!(sha512_base64_file(&file_path).unwrap(), expected);

    let missing = dir.path().join("does-not-exist.bin");
    assert!(sha512_base64_file(&missing).is_err());
}

#[test]
fn resolve_spawnable_runtime_binary_requires_binary_and_launch_manifest() {
    let dir = tempfile::tempdir().expect("create tempdir");
    let entry_rel = "koma-mini-backend";
    let entry_path = dir.path().join(entry_rel);

    assert!(resolve_spawnable_runtime_binary(dir.path(), "cpu", entry_rel).is_none());

    fs::write(&entry_path, b"stub-binary").expect("write stub binary");
    // Missing launch-manifest.json => not spawnable.
    assert!(resolve_spawnable_runtime_binary(dir.path(), "cpu", entry_rel).is_none());

    fs::write(
        dir.path().join("launch-manifest.json"),
        r#"{"defaultProfile":"cpu"}"#,
    )
    .expect("write launch manifest");
    assert_eq!(
        resolve_spawnable_runtime_binary(dir.path(), "cpu", entry_rel),
        Some(entry_path)
    );
    assert!(resolve_spawnable_runtime_binary(dir.path(), "nvidia-cuda", entry_rel).is_none());
}

#[test]
fn is_retryable_status_distinguishes_transient_from_terminal_http_codes() {
    for code in [408, 429, 500, 502, 503, 504] {
        assert!(is_retryable_status(code), "expected {code} to be retryable");
    }
    for code in [200, 301, 400, 401, 403, 404] {
        assert!(!is_retryable_status(code), "expected {code} not to be retryable");
    }
}

#[test]
fn normalize_profile_override_rejects_unknown_and_blank_inputs() {
    assert_eq!(normalize_profile_override(Some("  cpu  ".to_string())), "cpu");
    assert_eq!(normalize_profile_override(Some("".to_string())), "auto");
    assert_eq!(normalize_profile_override(Some("unknown-gpu".to_string())), "auto");
    assert_eq!(normalize_profile_override(None), "auto");
}
