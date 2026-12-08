use std::{
    collections::HashMap,
    fs,
    path::{Component, Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime};

use crate::runtime::manifest_trust::{
    validate_digest_pair, validate_manifest_relative_path, validate_sha256_hex,
};
use crate::runtime::profiles::{RuntimeError, sanitize_profile};

pub(crate) const LAYERED_STATE_FILE_NAME: &str = "layered-state.json";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LayeredArtifactPart {
    pub file: String,
    pub url: String,
    #[serde(default)]
    pub sha256: String,
    #[serde(default)]
    pub sha512: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LayeredOverlayDescriptor {
    pub overlay_hash: String,
    pub app_version: String,
    pub file: String,
    pub url: String,
    pub sha256: String,
    #[serde(default)]
    pub sha512: String,
    pub size: u64,
    pub entry: String,
    #[serde(default)]
    pub required_files: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requirements_sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LayeredEngineProfileRecord {
    pub profile: String,
    pub engine_abi: String,
    pub engine_version: String,
    pub platform: String,
    pub arch: String,
    pub python_entry: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requirements_sha256: Option<String>,
    pub parts: Vec<LayeredArtifactPart>,
}

impl LayeredEngineProfileRecord {
    pub fn total_part_bytes(&self) -> u64 {
        self.parts.iter().map(|part| part.size).sum()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LayeredRuntimeManifest {
    pub schema_version: u8,
    pub engine_abi: String,
    pub engine_version: String,
    pub generated_at: String,
    pub platform: String,
    pub arch: String,
    pub default_profile: String,
    pub overlay: LayeredOverlayDescriptor,
    pub profiles: HashMap<String, LayeredEngineProfileRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LayeredStateLedger {
    pub schema_version: u8,
    pub active_profile: String,
    pub engine_abi: String,
    pub engine_version: String,
    pub python_entry: String,
    pub active_overlay_hash: String,
    #[serde(default)]
    pub overlay_app_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requirements_sha256: Option<String>,
    pub updated_at: u64,
}

pub(crate) fn is_semver_downgrade(current: &str, remote: &str) -> bool {
    let parse = |raw: &str| {
        let trimmed = raw.trim();
        let normalized = trimmed
            .strip_prefix('v')
            .or_else(|| trimmed.strip_prefix('V'))
            .unwrap_or(trimmed);
        semver::Version::parse(normalized)
    };
    match (parse(current), parse(remote)) {
        (Ok(current_version), Ok(remote_version)) => remote_version < current_version,
        _ => false,
    }
}

pub fn runtimes_root_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, RuntimeError> {
    Ok(app.path().app_data_dir()?.join("mini-backend-runtimes"))
}

pub fn layered_state_path(runtimes_root: &Path) -> PathBuf {
    runtimes_root.join(LAYERED_STATE_FILE_NAME)
}

pub fn engine_install_dir(
    runtimes_root: &Path,
    engine_abi: &str,
    engine_version: &str,
    profile: &str,
) -> Result<PathBuf, RuntimeError> {
    validate_manifest_relative_path(engine_abi)?;
    validate_manifest_relative_path(engine_version)?;
    validate_manifest_relative_path(profile)?;
    Ok(runtimes_root
        .join("engines")
        .join(format!("{engine_abi}-{engine_version}"))
        .join(sanitize_profile(profile)))
}

pub fn overlay_install_dir(
    runtimes_root: &Path,
    overlay_hash: &str,
) -> Result<PathBuf, RuntimeError> {
    validate_manifest_relative_path(overlay_hash)?;
    Ok(runtimes_root.join("overlays").join(overlay_hash))
}

pub fn validate_safe_subpath(raw: &str) -> Result<PathBuf, RuntimeError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed != raw
        || raw.len() > 240
        || raw.starts_with('/')
        || raw.starts_with('\\')
        || raw.contains('\\')
        || raw.contains(':')
        || raw.chars().any(char::is_control)
    {
        return Err(RuntimeError::Integrity(format!(
            "unsafe relative path in runtime manifest: {raw:?}"
        )));
    }
    let mut clean = PathBuf::new();
    for component in Path::new(trimmed).components() {
        match component {
            Component::Normal(part) => {
                let s = part.to_string_lossy();
                if s.ends_with('.') || s.ends_with(' ') || s == ".." {
                    return Err(RuntimeError::Integrity(format!(
                        "unsafe path segment in runtime manifest: {raw:?}"
                    )));
                }
                clean.push(part);
            }
            _ => {
                return Err(RuntimeError::Integrity(format!(
                    "unsafe path component in runtime manifest: {raw:?}"
                )));
            }
        }
    }
    if clean.as_os_str().is_empty() {
        return Err(RuntimeError::Integrity(format!(
            "empty relative path in runtime manifest: {raw:?}"
        )));
    }
    Ok(clean)
}

pub fn resolve_layered_manifest_url(
    raw_url: Option<&str>,
    platform: &str,
    arch: &str,
) -> Option<String> {
    let trimmed = raw_url?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let file_name = format!("koma-runtime-{platform}-{arch}.json");
    if trimmed.to_ascii_lowercase().ends_with(".json") {
        let lower = trimmed.to_ascii_lowercase();
        if lower.contains("koma-runtime-") {
            return Some(trimmed.to_string());
        }
        let v2_name = format!("mini-backend-latest-{platform}-{arch}.json");
        if trimmed.ends_with(&v2_name) {
            return Some(trimmed.replacen(&v2_name, &file_name, 1));
        }
        return None;
    }
    let base = if trimmed.ends_with('/') {
        trimmed.to_string()
    } else {
        format!("{trimmed}/")
    };
    Some(format!("{base}{file_name}"))
}

pub fn ensure_manifest_schema_v3(manifest: &LayeredRuntimeManifest) -> Result<(), RuntimeError> {
    if manifest.schema_version != 3 {
        return Err(RuntimeError::Integrity(format!(
            "unsupported layered runtime manifest schemaVersion {}",
            manifest.schema_version
        )));
    }
    validate_manifest_relative_path(&manifest.engine_abi)?;
    validate_manifest_relative_path(&manifest.engine_version)?;
    validate_manifest_relative_path(&manifest.overlay.overlay_hash)?;
    validate_manifest_relative_path(&manifest.overlay.file)?;
    validate_safe_subpath(&manifest.overlay.entry)?;
    validate_sha256_hex(&manifest.overlay.sha256, "layered runtime overlay")?;
    validate_digest_pair(
        &manifest.overlay.sha256,
        &manifest.overlay.sha512,
        "layered runtime overlay",
    )?;
    for (profile_name, record) in &manifest.profiles {
        if record.parts.is_empty() {
            return Err(RuntimeError::Integrity(format!(
                "layered runtime profile {profile_name} has no artifact parts"
            )));
        }
        for part in &record.parts {
            validate_manifest_relative_path(&part.file)?;
            validate_digest_pair(
                &part.sha256,
                &part.sha512,
                &format!("layered runtime part {}", part.file),
            )?;
        }
    }
    Ok(())
}

pub fn read_layered_state(
    runtimes_root: &Path,
) -> Result<Option<LayeredStateLedger>, RuntimeError> {
    let path = layered_state_path(runtimes_root);
    if !path.is_file() {
        return Ok(None);
    }
    let raw = fs::read_to_string(&path)?;
    let parsed: LayeredStateLedger = match serde_json::from_str(&raw) {
        Ok(value) => value,
        Err(error) => {
            tracing::warn!("layered-state.json unreadable, ignoring: {error}");
            return Ok(None);
        }
    };
    if parsed.schema_version != 3
        || parsed.active_profile.trim().is_empty()
        || parsed.engine_abi.trim().is_empty()
        || parsed.engine_version.trim().is_empty()
        || parsed.python_entry.trim().is_empty()
        || parsed.active_overlay_hash.trim().is_empty()
    {
        return Ok(None);
    }
    Ok(Some(parsed))
}

pub fn swap_dir_two_phase(tmp: &Path, target: &Path) -> Result<(), RuntimeError> {
    let backup = PathBuf::from(format!("{}.bak", target.to_string_lossy()));
    if backup.exists() {
        let _ = fs::remove_dir_all(&backup);
    }
    let had_target = target.exists();
    if had_target {
        fs::rename(target, &backup)?;
    }
    if let Err(error) = fs::rename(tmp, target) {
        if had_target && backup.exists() {
            let _ = fs::rename(&backup, target);
        }
        return Err(error.into());
    }
    if had_target && backup.exists() {
        let _ = fs::remove_dir_all(&backup);
    }
    Ok(())
}

pub fn atomic_write_file_preserve(tmp: &Path, dest: &Path) -> std::io::Result<()> {
    let backup = PathBuf::from(format!("{}.bak", dest.to_string_lossy()));
    if backup.exists() {
        let _ = fs::remove_file(&backup);
    }
    let had_dest = dest.exists();
    if had_dest {
        fs::rename(dest, &backup)?;
    }
    if let Err(error) = fs::rename(tmp, dest) {
        if had_dest && backup.exists() {
            let _ = fs::rename(&backup, dest);
        }
        return Err(error);
    }
    if had_dest && backup.exists() {
        let _ = fs::remove_file(&backup);
    }
    Ok(())
}

pub fn write_layered_state(
    runtimes_root: &Path,
    ledger: &LayeredStateLedger,
) -> Result<(), RuntimeError> {
    fs::create_dir_all(runtimes_root)?;
    let path = layered_state_path(runtimes_root);
    let tmp_path = runtimes_root.join(format!("{LAYERED_STATE_FILE_NAME}.tmp"));
    let raw = serde_json::to_string_pretty(ledger)?;
    fs::write(&tmp_path, format!("{raw}\n"))?;
    atomic_write_file_preserve(&tmp_path, &path)?;
    Ok(())
}

#[cfg(test)]
fn valid_sha() -> (String, String) {
    use base64::Engine;
    (
        "ab".repeat(32),
        base64::engine::general_purpose::STANDARD.encode([0xcd_u8; 64]),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_layered_manifest_url_from_directory_or_v2_sibling() {
        assert_eq!(
            resolve_layered_manifest_url(
                Some("https://github.com/klaus-2/koma-studio/releases/latest/download"),
                "win32",
                "x64"
            ),
            Some(
                "https://github.com/klaus-2/koma-studio/releases/latest/download/koma-runtime-win32-x64.json"
                    .to_string()
            )
        );
        assert_eq!(
            resolve_layered_manifest_url(
                Some("https://example.com/mini-backend-latest-linux-x64.json"),
                "linux",
                "x64"
            ),
            Some("https://example.com/koma-runtime-linux-x64.json".to_string())
        );
    }

    #[test]
    fn safe_subpath_allows_nested_python_entry_and_blocks_traversal() {
        assert_eq!(
            validate_safe_subpath("bin/python3.12").unwrap(),
            PathBuf::from("bin/python3.12")
        );
        assert!(validate_safe_subpath("../python.exe").is_err());
        assert!(validate_safe_subpath("/usr/bin/python3").is_err());
        assert!(validate_safe_subpath("C:\\evil.exe").is_err());
    }

    #[test]
    fn semver_downgrade_blocks_older_versions_and_allows_upgrades() {
        assert!(is_semver_downgrade("1.5.0", "1.4.9"));
        assert!(is_semver_downgrade("v1.5.0", "v1.4.9"));
        assert!(!is_semver_downgrade("1.5.0", "1.5.0"));
        assert!(!is_semver_downgrade("1.5.0", "1.5.1"));
        assert!(!is_semver_downgrade("", "1.4.0"));
    }

    fn sample_part(file: &str, sha256: &str, sha512: &str) -> LayeredArtifactPart {
        LayeredArtifactPart {
            file: file.to_string(),
            url: format!("https://example.com/{file}"),
            sha256: sha256.to_string(),
            sha512: sha512.to_string(),
            size: 10,
        }
    }

    fn sample_v3() -> LayeredRuntimeManifest {
        let (sha256, sha512) = valid_sha();
        let mut profiles = HashMap::new();
        profiles.insert(
            "cpu".to_string(),
            LayeredEngineProfileRecord {
                profile: "cpu".to_string(),
                engine_abi: "v1".to_string(),
                engine_version: "1.2.0".to_string(),
                platform: "win32".to_string(),
                arch: "x64".to_string(),
                python_entry: "python.exe".to_string(),
                requirements_sha256: None,
                parts: vec![sample_part("cpu.part0.tar.zst", &sha256, &sha512)],
            },
        );
        LayeredRuntimeManifest {
            schema_version: 3,
            engine_abi: "v1".to_string(),
            engine_version: "1.2.0".to_string(),
            generated_at: "2026-01-01T00:00:00Z".to_string(),
            platform: "win32".to_string(),
            arch: "x64".to_string(),
            default_profile: "cpu".to_string(),
            overlay: LayeredOverlayDescriptor {
                overlay_hash: "abc123".to_string(),
                app_version: "1.5.2".to_string(),
                file: "overlay.tar.zst".to_string(),
                url: "https://example.com/overlay.tar.zst".to_string(),
                sha256,
                sha512,
                size: 250,
                entry: "main.py".to_string(),
                required_files: vec![],
                requirements_sha256: None,
            },
            profiles,
        }
    }

    #[test]
    fn schema_v3_rejects_empty_or_malformed_digests_and_unsafe_part_names() {
        assert!(ensure_manifest_schema_v3(&sample_v3()).is_ok());

        let mut empty_overlay = sample_v3();
        empty_overlay.overlay.sha256.clear();
        empty_overlay.overlay.sha512.clear();
        assert!(matches!(
            ensure_manifest_schema_v3(&empty_overlay),
            Err(RuntimeError::Integrity(_))
        ));

        let mut malformed_overlay = sample_v3();
        malformed_overlay.overlay.sha256 = "abcd".to_string();
        malformed_overlay.overlay.sha512.clear();
        assert!(matches!(
            ensure_manifest_schema_v3(&malformed_overlay),
            Err(RuntimeError::Integrity(_))
        ));

        let mut empty_part = sample_v3();
        empty_part.profiles.get_mut("cpu").unwrap().parts[0].sha256.clear();
        empty_part.profiles.get_mut("cpu").unwrap().parts[0].sha512.clear();
        assert!(matches!(
            ensure_manifest_schema_v3(&empty_part),
            Err(RuntimeError::Integrity(_))
        ));

        let mut malformed_part = sample_v3();
        malformed_part.profiles.get_mut("cpu").unwrap().parts[0].sha512 = "zz".to_string();
        assert!(matches!(
            ensure_manifest_schema_v3(&malformed_part),
            Err(RuntimeError::Integrity(_))
        ));

        let mut missing_overlay_sha256 = sample_v3();
        missing_overlay_sha256.overlay.sha256.clear();
        assert!(matches!(
            ensure_manifest_schema_v3(&missing_overlay_sha256),
            Err(RuntimeError::Integrity(_))
        ));

        let mut empty_parts = sample_v3();
        empty_parts.profiles.get_mut("cpu").unwrap().parts.clear();
        assert!(matches!(
            ensure_manifest_schema_v3(&empty_parts),
            Err(RuntimeError::Integrity(_))
        ));

        let mut unsafe_file = sample_v3();
        unsafe_file.profiles.get_mut("cpu").unwrap().parts[0].file = "../escape.tar.zst".to_string();
        assert!(matches!(
            ensure_manifest_schema_v3(&unsafe_file),
            Err(RuntimeError::Integrity(_))
        ));
    }

    #[test]
    fn legacy_ledger_without_overlay_app_version_deserializes() {
        let json = r#"{
            "schemaVersion": 3,
            "activeProfile": "cpu",
            "engineAbi": "v1",
            "engineVersion": "1.0.0",
            "pythonEntry": "python.exe",
            "activeOverlayHash": "abc123",
            "updatedAt": 1
        }"#;
        let parsed: LayeredStateLedger = serde_json::from_str(json).expect("legacy ledger parses");
        assert_eq!(parsed.overlay_app_version, "");
    }
}
