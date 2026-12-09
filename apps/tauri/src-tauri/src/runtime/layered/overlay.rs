use std::{
    fs,
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime};

use crate::runtime::manifest_trust::{
    ensure_runtime_archive_url, validate_manifest_relative_path, validate_sha256_hex,
};
use crate::runtime::shared::{RuntimeError, now_millis};

use super::manifest::{
    LayeredOverlayDescriptor, LayeredStateLedger, overlay_install_dir, swap_dir_two_phase,
    validate_safe_subpath, write_layered_state,
};
use super::tar_zst::{extract_tar_zst_file, sha256_hex_file};

pub const BUNDLED_OVERLAY_ARCHIVE_NAME: &str = "koma-backend-overlay.tar.zst";
pub const BUNDLED_OVERLAY_META_NAME: &str = "koma-backend-overlay.json";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BundledOverlayMetadata {
    pub schema_version: u8,
    pub overlay_hash: String,
    #[serde(default)]
    pub content_sha256: String,
    #[serde(default)]
    pub app_version: String,
    #[serde(default)]
    pub engine_abi: String,
    #[serde(default)]
    pub file: String,
    pub sha256: String,
    #[serde(default)]
    pub size: u64,
    pub entry: String,
    #[serde(default)]
    pub required_files: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requirements_sha256: Option<String>,
}

pub fn find_bundled_overlay_pair<R: Runtime>(app: &AppHandle<R>) -> Option<(PathBuf, PathBuf)> {
    let mut candidates = Vec::new();
    if let Ok(res_dir) = app.path().resource_dir() {
        candidates.push(res_dir.join("resources"));
        candidates.push(res_dir);
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("resources"));
        candidates.push(cwd.join("src-tauri").join("resources"));
    }
    for dir in candidates {
        let meta = dir.join(BUNDLED_OVERLAY_META_NAME);
        let archive = dir.join(BUNDLED_OVERLAY_ARCHIVE_NAME);
        if meta.is_file() && archive.is_file() {
            return Some((meta, archive));
        }
    }
    None
}

pub fn read_bundled_overlay_metadata<R: Runtime>(
    app: &AppHandle<R>,
) -> Result<Option<(BundledOverlayMetadata, PathBuf)>, RuntimeError> {
    let Some((meta_path, archive_path)) = find_bundled_overlay_pair(app) else {
        return Ok(None);
    };
    let raw = fs::read_to_string(&meta_path)?;
    let metadata: BundledOverlayMetadata = serde_json::from_str(&raw)?;
    validate_manifest_relative_path(&metadata.overlay_hash)?;
    validate_safe_subpath(&metadata.entry)?;
    Ok(Some((metadata, archive_path)))
}

fn is_valid_model_assets_manifest(path: &Path) -> bool {
    let Ok(raw) = fs::read_to_string(path) else {
        return false;
    };
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return false;
    };
    let Some(models) = parsed.get("models").and_then(|v| v.as_object()) else {
        return false;
    };
    if models.is_empty() {
        return false;
    }
    models.values().all(|entry| {
        let Some(obj) = entry.as_object() else {
            return false;
        };
        if let Some(assets) = obj.get("assets").and_then(|v| v.as_array()) {
            return !assets.is_empty()
                && assets.iter().all(|asset| {
                    let sha = asset
                        .get("sha256")
                        .and_then(|v| v.as_str())
                        .unwrap_or_default();
                    let size = asset.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
                    let path_ok = asset
                        .get("path")
                        .and_then(|v| v.as_str())
                        .is_some_and(|p| !p.trim().is_empty());
                    path_ok
                        && sha.len() == 64
                        && sha.bytes().all(|b| b.is_ascii_hexdigit())
                        && size > 0
                });
        }
        obj.get("languages")
            .and_then(|v| v.as_object())
            .is_some_and(|langs| !langs.is_empty())
    })
}

pub fn is_overlay_dir_valid(overlay_dir: &Path, entry: &str, required_files: &[String]) -> bool {
    let Ok(entry_rel) = validate_safe_subpath(entry) else {
        return false;
    };
    if !overlay_dir.join(entry_rel).is_file()
        || !overlay_dir.join("overlay-manifest.json").is_file()
    {
        return false;
    }
    let manifest_rel = "models/manifests/model-assets.json";
    if !is_valid_model_assets_manifest(&overlay_dir.join(manifest_rel)) {
        return false;
    }
    if required_files.is_empty() {
        return true;
    }
    required_files.iter().all(|rel| {
        validate_safe_subpath(rel)
            .map(|clean| overlay_dir.join(clean).is_file())
            .unwrap_or(false)
    })
}

pub fn extract_verified_overlay_atomic(
    archive_path: &Path,
    expected_sha256: &str,
    runtimes_root: &Path,
    overlay_hash: &str,
    entry: &str,
    required_files: &[String],
) -> Result<PathBuf, RuntimeError> {
    validate_manifest_relative_path(overlay_hash)?;
    validate_safe_subpath(entry)?;
    validate_sha256_hex(expected_sha256, "backend overlay")?;
    let expected_sha256 = expected_sha256.trim();
    let target_dir = overlay_install_dir(runtimes_root, overlay_hash)?;
    if is_overlay_dir_valid(&target_dir, entry, required_files) {
        return Ok(target_dir);
    }

    let actual_sha256 = sha256_hex_file(archive_path)?;
    if !actual_sha256.eq_ignore_ascii_case(expected_sha256) {
        return Err(RuntimeError::Integrity(format!(
            "backend overlay sha256 mismatch: expected {expected_sha256}, got {actual_sha256}"
        )));
    }

    let tmp_dir = PathBuf::from(format!("{}.tmp", target_dir.to_string_lossy()));
    if tmp_dir.exists() {
        let _ = fs::remove_dir_all(&tmp_dir);
    }
    if let Err(error) = extract_tar_zst_file(archive_path, &tmp_dir) {
        let _ = fs::remove_dir_all(&tmp_dir);
        return Err(error);
    }
    if !is_overlay_dir_valid(&tmp_dir, entry, required_files) {
        let _ = fs::remove_dir_all(&tmp_dir);
        return Err(RuntimeError::Integrity(format!(
            "extracted backend overlay {overlay_hash} is missing required runtime files"
        )));
    }
    swap_dir_two_phase(&tmp_dir, &target_dir)?;
    Ok(target_dir)
}

pub fn ensure_bundled_overlay_seeded<R: Runtime>(
    app: &AppHandle<R>,
    runtimes_root: &Path,
) -> Result<Option<String>, RuntimeError> {
    let Some((metadata, archive_path)) = read_bundled_overlay_metadata(app)? else {
        return Ok(None);
    };
    extract_verified_overlay_atomic(
        &archive_path,
        &metadata.sha256,
        runtimes_root,
        &metadata.overlay_hash,
        &metadata.entry,
        &metadata.required_files,
    )?;
    Ok(Some(metadata.overlay_hash))
}

pub fn verify_overlay_download_url(
    manifest_url: &str,
    overlay: &LayeredOverlayDescriptor,
) -> Result<(), RuntimeError> {
    validate_manifest_relative_path(&overlay.overlay_hash)?;
    validate_manifest_relative_path(&overlay.file)?;
    validate_safe_subpath(&overlay.entry)?;
    ensure_runtime_archive_url(manifest_url, &overlay.url)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledOverlayManifest {
    #[serde(default)]
    pub app_version: String,
}

pub fn read_installed_overlay_manifest(overlay_dir: &Path) -> Option<InstalledOverlayManifest> {
    let raw = fs::read_to_string(overlay_dir.join("overlay-manifest.json")).ok()?;
    serde_json::from_str(&raw).ok()
}

pub(crate) fn parse_semver_loose(raw: &str) -> Option<semver::Version> {
    let trimmed = raw.trim();
    let normalized = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    semver::Version::parse(normalized).ok()
}

pub fn should_promote_bundled_overlay(
    state: &LayeredStateLedger,
    bundled: &BundledOverlayMetadata,
    active_overlay_dir: &Path,
) -> bool {
    if bundled.overlay_hash.trim().is_empty() || bundled.overlay_hash == state.active_overlay_hash {
        return false;
    }
    if !bundled.engine_abi.trim().is_empty() && bundled.engine_abi != state.engine_abi {
        return false;
    }
    if let (Some(state_requirements), Some(bundled_requirements)) = (
        state.requirements_sha256.as_ref(),
        bundled.requirements_sha256.as_ref(),
    ) && state_requirements != bundled_requirements
    {
        return false;
    }
    if !is_overlay_dir_valid(active_overlay_dir, &bundled.entry, &bundled.required_files) {
        return true;
    }
    let Some(bundled_ver) = parse_semver_loose(&bundled.app_version) else {
        return false;
    };
    let Some(active_ver) = read_installed_overlay_manifest(active_overlay_dir)
        .and_then(|manifest| parse_semver_loose(&manifest.app_version))
    else {
        return false;
    };
    bundled_ver > active_ver
}

pub fn promote_bundled_overlay_if_newer(
    runtimes_root: &Path,
    state: &mut LayeredStateLedger,
    bundled: &BundledOverlayMetadata,
) -> Result<bool, RuntimeError> {
    let active_dir = overlay_install_dir(runtimes_root, &state.active_overlay_hash)?;
    if !should_promote_bundled_overlay(state, bundled, &active_dir) {
        return Ok(false);
    }
    let bundled_dir = overlay_install_dir(runtimes_root, &bundled.overlay_hash)?;
    if !is_overlay_dir_valid(&bundled_dir, &bundled.entry, &bundled.required_files) {
        return Ok(false);
    }
    state.active_overlay_hash = bundled.overlay_hash.clone();
    state.overlay_app_version = bundled.app_version.clone();
    state.updated_at = now_millis();
    write_layered_state(runtimes_root, state)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::super::manifest::read_layered_state;
    use super::*;

    fn create_valid_overlay_dir(root: &Path, hash: &str, app_version: &str, engine_abi: &str) {
        let dir = overlay_install_dir(root, hash).unwrap();
        fs::create_dir_all(dir.join("models/manifests")).unwrap();
        fs::write(dir.join("app.py"), "# app").unwrap();
        let valid_assets = serde_json::json!({
            "models": {
                "osd_script_router": {
                    "assets": [{
                        "path": "osd_lstm.onnx",
                        "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
                        "size": 128
                    }],
                    "totalBytes": 128
                }
            }
        });
        fs::write(
            dir.join("models/manifests/model-assets.json"),
            serde_json::to_string(&valid_assets).unwrap(),
        )
        .unwrap();
        let manifest = serde_json::json!({
            "schemaVersion": 3,
            "overlayHash": hash,
            "appVersion": app_version,
            "engineAbi": engine_abi,
            "entry": "app.py",
        });
        fs::write(
            dir.join("overlay-manifest.json"),
            serde_json::to_string_pretty(&manifest).unwrap(),
        )
        .unwrap();
    }

    fn sample_state(active_hash: &str) -> LayeredStateLedger {
        LayeredStateLedger {
            schema_version: 3,
            active_profile: "nvidia-cuda".to_string(),
            engine_abi: "v1".to_string(),
            engine_version: "1.0.0".to_string(),
            python_entry: "python.exe".to_string(),
            active_overlay_hash: active_hash.to_string(),
            overlay_app_version: String::new(),
            requirements_sha256: None,
            updated_at: 100,
        }
    }

    fn sample_bundled(hash: &str, app_version: &str, engine_abi: &str) -> BundledOverlayMetadata {
        BundledOverlayMetadata {
            schema_version: 3,
            overlay_hash: hash.to_string(),
            content_sha256: String::new(),
            app_version: app_version.to_string(),
            engine_abi: engine_abi.to_string(),
            file: format!("koma-backend-overlay-{hash}.tar.zst"),
            sha256: String::new(),
            size: 1024,
            entry: "app.py".to_string(),
            required_files: vec!["models/manifests/model-assets.json".to_string()],
            requirements_sha256: None,
        }
    }

    #[test]
    fn promotes_bundled_overlay_when_newer_and_persists_state() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        create_valid_overlay_dir(root, "hash150", "1.5.0", "v1");
        create_valid_overlay_dir(root, "hash160", "1.6.0", "v1");

        let mut state = sample_state("hash150");
        let bundled = sample_bundled("hash160", "1.6.0", "v1");

        let promoted = promote_bundled_overlay_if_newer(root, &mut state, &bundled).unwrap();
        assert!(promoted);
        assert_eq!(state.active_overlay_hash, "hash160");
        let persisted = read_layered_state(root).unwrap().unwrap();
        assert_eq!(persisted.active_overlay_hash, "hash160");
    }

    #[test]
    fn does_not_downgrade_newer_ota_overlay() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        create_valid_overlay_dir(root, "hash151", "1.5.1", "v1");
        create_valid_overlay_dir(root, "hash150", "1.5.0", "v1");

        let mut state = sample_state("hash151");
        let bundled = sample_bundled("hash150", "1.5.0", "v1");

        let promoted = promote_bundled_overlay_if_newer(root, &mut state, &bundled).unwrap();
        assert!(!promoted);
        assert_eq!(state.active_overlay_hash, "hash151");
    }

    #[test]
    fn does_not_promote_when_engine_abi_differs() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        create_valid_overlay_dir(root, "hash150", "1.5.0", "v1");
        create_valid_overlay_dir(root, "hash200", "2.0.0", "v2");

        let mut state = sample_state("hash150");
        let bundled = sample_bundled("hash200", "2.0.0", "v2");

        let promoted = promote_bundled_overlay_if_newer(root, &mut state, &bundled).unwrap();
        assert!(!promoted);
        assert_eq!(state.active_overlay_hash, "hash150");
    }

    #[test]
    fn promotes_when_active_overlay_dir_is_missing_or_invalid() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        create_valid_overlay_dir(root, "hash160", "1.6.0", "v1");

        let mut state = sample_state("missing150");
        let bundled = sample_bundled("hash160", "1.6.0", "v1");

        let promoted = promote_bundled_overlay_if_newer(root, &mut state, &bundled).unwrap();
        assert!(promoted);
        assert_eq!(state.active_overlay_hash, "hash160");
    }

    #[test]
    fn noop_when_hashes_match() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        create_valid_overlay_dir(root, "hash150", "1.5.0", "v1");

        let mut state = sample_state("hash150");
        let bundled = sample_bundled("hash150", "1.5.0", "v1");

        let promoted = promote_bundled_overlay_if_newer(root, &mut state, &bundled).unwrap();
        assert!(!promoted);
        assert_eq!(state.active_overlay_hash, "hash150");
    }

    #[test]
    fn rejects_overlay_with_empty_model_assets_manifest() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        create_valid_overlay_dir(root, "hash_empty", "1.6.0", "v1");
        let dir = overlay_install_dir(root, "hash_empty").unwrap();
        fs::write(dir.join("models/manifests/model-assets.json"), "{}").unwrap();
        assert!(!is_overlay_dir_valid(
            &dir,
            "app.py",
            &["models/manifests/model-assets.json".to_string()]
        ));
    }

    #[test]
    fn does_not_promote_bundled_overlay_with_incompatible_requirements() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        create_valid_overlay_dir(root, "hash150", "1.5.0", "v1");
        create_valid_overlay_dir(root, "hash160", "1.6.0", "v1");
        let active_dir = overlay_install_dir(root, "hash150").unwrap();
        let manifest_path = active_dir.join("overlay-manifest.json");
        let mut manifest: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&manifest_path).unwrap()).unwrap();
        manifest["requirementsSha256"] = serde_json::json!("aaa");
        fs::write(&manifest_path, serde_json::to_string(&manifest).unwrap()).unwrap();

        let mut state = sample_state("hash150");
        state.requirements_sha256 = Some("aaa".to_string());
        let mut bundled = sample_bundled("hash160", "1.6.0", "v1");
        bundled.requirements_sha256 = Some("bbb".to_string());

        assert!(!should_promote_bundled_overlay(&state, &bundled, &active_dir));
        assert!(!promote_bundled_overlay_if_newer(root, &mut state, &bundled).unwrap());
    }
}
