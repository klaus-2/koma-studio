use std::{
    collections::HashSet,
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
pub const REFERENCE_IMAGES_DIR_NAME: &str = "reference_images";
const MAX_NESTED_RESOURCE_DEPTH: usize = 4;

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

/// Filesystem anchors used to locate bundled overlay and auxiliary app resources.
/// Mirrors `commands/desktop/config_sources.rs`: packaged builds (`!is_dev`)
/// consult ONLY Tauri's `resource_dir`, never the process working directory.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ResourceLocations {
    pub resource_dir: Option<PathBuf>,
    pub current_dir: Option<PathBuf>,
    pub is_dev: bool,
}

impl ResourceLocations {
    pub fn from_app<R: Runtime>(app: &AppHandle<R>) -> Self {
        let resource_dir = match app.path().resource_dir() {
            Ok(dir) => Some(dir),
            Err(error) => {
                tracing::warn!(error = %error, "failed to resolve Tauri resource_dir");
                None
            }
        };
        let current_dir = if cfg!(debug_assertions) {
            match std::env::current_dir() {
                Ok(dir) => Some(dir),
                Err(error) => {
                    tracing::warn!(
                        error = %error,
                        "failed to resolve current working directory in dev build"
                    );
                    None
                }
            }
        } else {
            None
        };
        Self {
            resource_dir,
            current_dir,
            is_dev: cfg!(debug_assertions),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BundledOverlayPair {
    pub resources_root: PathBuf,
    pub meta_path: PathBuf,
    pub archive_path: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BundledOverlayLookup {
    Found(BundledOverlayPair),
    Incomplete {
        dir: PathBuf,
        present: &'static str,
        missing: &'static str,
    },
    NotFound,
}

fn push_unique_path(out: &mut Vec<PathBuf>, seen: &mut HashSet<PathBuf>, path: PathBuf) {
    if seen.insert(path.clone()) {
        out.push(path);
    }
}

fn is_symlink_or_reparse(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        meta.file_type().is_symlink()
            || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

fn is_non_symlink_path(path: &Path) -> bool {
    match fs::symlink_metadata(path) {
        Ok(meta) => !is_symlink_or_reparse(&meta),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
        Err(error) => {
            tracing::warn!(path = %path.display(), error = %error, "failed to inspect resource path");
            false
        }
    }
}

fn is_real_dir_within_root(root: &Path, candidate: &Path) -> bool {
    let root_meta = match fs::symlink_metadata(root) {
        Ok(meta) => meta,
        Err(error) => {
            if error.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!(root = %root.display(), error = %error, "failed to stat resource root");
            }
            return false;
        }
    };
    if is_symlink_or_reparse(&root_meta) || !root_meta.is_dir() {
        if is_symlink_or_reparse(&root_meta) {
            tracing::warn!(root = %root.display(), "refusing symlinked resource root");
        }
        return false;
    }
    let Ok(rel) = candidate.strip_prefix(root) else {
        return false;
    };
    let mut current = root.to_path_buf();
    for component in rel.components() {
        match component {
            std::path::Component::Normal(seg) => {
                current.push(seg);
                let meta = match fs::symlink_metadata(&current) {
                    Ok(meta) => meta,
                    Err(error) => {
                        if error.kind() != std::io::ErrorKind::NotFound {
                            tracing::warn!(path = %current.display(), error = %error, "failed to stat resource subdir");
                        }
                        return false;
                    }
                };
                if is_symlink_or_reparse(&meta) || !meta.is_dir() {
                    if is_symlink_or_reparse(&meta) {
                        tracing::warn!(path = %current.display(), "refusing symlinked resource directory");
                    }
                    return false;
                }
            }
            std::path::Component::CurDir => {}
            _ => return false,
        }
    }
    match (fs::canonicalize(root), fs::canonicalize(candidate)) {
        (Ok(canon_root), Ok(canon_cand)) => canon_cand.starts_with(&canon_root),
        (Err(error), _) | (_, Err(error)) => {
            tracing::warn!(root = %root.display(), candidate = %candidate.display(), error = %error, "failed to canonicalize resource directory");
            false
        }
    }
}

fn is_real_file_within_dir(dir: &Path, file_path: &Path) -> bool {
    let meta = match fs::symlink_metadata(file_path) {
        Ok(meta) => meta,
        Err(error) => {
            if error.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!(path = %file_path.display(), error = %error, "failed to stat bundled overlay file");
            }
            return false;
        }
    };
    if is_symlink_or_reparse(&meta) || !meta.is_file() {
        if is_symlink_or_reparse(&meta) {
            tracing::warn!(path = %file_path.display(), "refusing symlinked bundled overlay file");
        }
        return false;
    }
    match (fs::canonicalize(dir), fs::canonicalize(file_path)) {
        (Ok(canon_dir), Ok(canon_file)) => canon_file.starts_with(&canon_dir),
        (Err(error), _) | (_, Err(error)) => {
            tracing::warn!(dir = %dir.display(), path = %file_path.display(), error = %error, "failed to canonicalize bundled overlay file");
            false
        }
    }
}

fn collect_nested_subdirs(
    root_anchor: &Path,
    current: &Path,
    depth: usize,
    out: &mut Vec<PathBuf>,
    seen: &mut HashSet<PathBuf>,
) {
    if depth >= MAX_NESTED_RESOURCE_DEPTH {
        return;
    }
    let entries = match fs::read_dir(current) {
        Ok(entries) => entries,
        Err(error) => {
            if error.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!(dir = %current.display(), error = %error, "failed to list bundled resource directory");
            }
            return;
        }
    };
    let mut subdirs = Vec::new();
    for entry in entries {
        match entry {
            Ok(entry) => {
                let path = entry.path();
                if is_real_dir_within_root(root_anchor, &path) {
                    subdirs.push(path);
                }
            }
            Err(error) => {
                tracing::warn!(dir = %current.display(), error = %error, "failed to read bundled resource directory entry");
            }
        }
    }
    subdirs.sort();
    for dir in subdirs {
        push_unique_path(out, seen, dir.clone());
        collect_nested_subdirs(root_anchor, &dir, depth + 1, out, seen);
    }
}

/// Candidate directories searched for bundled overlay and auxiliary resources,
/// in strict precedence order:
/// 1. `resource_dir/resources`, `resource_dir`, and nested subdirs of `resource_dir` (real dirs only).
/// 2. ONLY in development (`locations.is_dev`), CWD fallbacks (`cwd/resources`,
///    `cwd/src-tauri/resources`, `cwd/apps/tauri/src-tauri/resources`).
pub fn candidate_resource_roots(locations: &ResourceLocations) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    let mut seen = HashSet::new();

    if let Some(res_dir) = &locations.resource_dir
        && is_real_dir_within_root(res_dir, res_dir)
    {
        let direct_resources = res_dir.join("resources");
        if is_real_dir_within_root(res_dir, &direct_resources) {
            push_unique_path(&mut candidates, &mut seen, direct_resources);
        }
        push_unique_path(&mut candidates, &mut seen, res_dir.clone());
        collect_nested_subdirs(res_dir, res_dir, 0, &mut candidates, &mut seen);
    }

    if locations.is_dev
        && let Some(cwd) = &locations.current_dir
        && is_real_dir_within_root(cwd, cwd)
    {
        for candidate in [
            cwd.join("resources"),
            cwd.join("src-tauri").join("resources"),
            cwd.join("apps")
                .join("tauri")
                .join("src-tauri")
                .join("resources"),
        ] {
            if is_real_dir_within_root(cwd, &candidate) {
                push_unique_path(&mut candidates, &mut seen, candidate);
            }
        }
    }

    candidates
}

pub fn discover_bundled_overlay_in(locations: &ResourceLocations) -> BundledOverlayLookup {
    let mut first_incomplete: Option<(PathBuf, &'static str, &'static str)> = None;

    for dir in candidate_resource_roots(locations) {
        let meta = dir.join(BUNDLED_OVERLAY_META_NAME);
        let archive = dir.join(BUNDLED_OVERLAY_ARCHIVE_NAME);
        let has_meta = is_real_file_within_dir(&dir, &meta);
        let has_archive = is_real_file_within_dir(&dir, &archive);
        if has_meta && has_archive {
            if let Some((inc_dir, present, missing)) = &first_incomplete {
                tracing::warn!(
                    incomplete_dir = %inc_dir.display(),
                    present,
                    missing,
                    resolved_dir = %dir.display(),
                    "skipped incomplete bundled overlay directory after finding a complete pair"
                );
            }
            return BundledOverlayLookup::Found(BundledOverlayPair {
                resources_root: dir,
                meta_path: meta,
                archive_path: archive,
            });
        }
        if first_incomplete.is_none() {
            if has_meta {
                first_incomplete = Some((dir, BUNDLED_OVERLAY_META_NAME, BUNDLED_OVERLAY_ARCHIVE_NAME));
            } else if has_archive {
                first_incomplete = Some((dir, BUNDLED_OVERLAY_ARCHIVE_NAME, BUNDLED_OVERLAY_META_NAME));
            }
        }
    }

    match first_incomplete {
        Some((dir, present, missing)) => BundledOverlayLookup::Incomplete { dir, present, missing },
        None => BundledOverlayLookup::NotFound,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedAppResources {
    pub resources_dir: PathBuf,
    pub reference_images_dir: Option<PathBuf>,
}

/// Validates `<resources_root>/reference_images`:
/// - `Ok(Some(path))` when it exists as a real (non-symlink, non-reparse) directory
///   canonically contained within `resources_root`.
/// - `Ok(None)` when `reference_images` does not exist.
/// - `Err(RuntimeError::Integrity(_))` when it is a symlink/reparse point, escapes
///   `resources_root`, or is not a directory.
pub fn validate_reference_images_dir(
    resources_root: &Path,
) -> Result<Option<PathBuf>, RuntimeError> {
    let candidate = resources_root.join(REFERENCE_IMAGES_DIR_NAME);
    let meta = match fs::symlink_metadata(&candidate) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    if is_symlink_or_reparse(&meta) {
        tracing::warn!(
            root = %resources_root.display(),
            path = %candidate.display(),
            "refusing symlinked reference_images directory"
        );
        return Err(RuntimeError::Integrity(format!(
            "Refusing symlinked reference_images directory outside bundle root: {}",
            candidate.display()
        )));
    }
    if !meta.is_dir() {
        tracing::warn!(
            root = %resources_root.display(),
            path = %candidate.display(),
            "refusing non-directory reference_images path"
        );
        return Err(RuntimeError::Integrity(format!(
            "Bundled reference_images path is not a directory: {}",
            candidate.display()
        )));
    }
    if !is_real_dir_within_root(resources_root, &candidate) {
        return Err(RuntimeError::Integrity(format!(
            "Bundled reference_images directory escapes resources root: {}",
            candidate.display()
        )));
    }
    Ok(Some(candidate))
}

/// Resolves BOTH the shared resources root AND its validated `reference_images`
/// subdirectory across ALL resolution paths (valid overlay pair, candidate with
/// real `reference_images`, first existing candidate, and non-symlink fallback).
/// Never returns an invalid or symlink-escaped `reference_images_dir`.
pub fn resolve_app_resources_in(locations: &ResourceLocations) -> Option<ResolvedAppResources> {
    let resources_dir = resolve_resources_root_in(locations)?;
    let reference_images_dir = match validate_reference_images_dir(&resources_dir) {
        Ok(valid_dir) => valid_dir,
        Err(error) => {
            tracing::warn!(
                resources_dir = %resources_dir.display(),
                error = %error,
                "omitting invalid KOMA_REFERENCE_IMAGES_DIR"
            );
            None
        }
    };
    Some(ResolvedAppResources {
        resources_dir,
        reference_images_dir,
    })
}

/// Resolves the shared root directory for bundled auxiliary resources (such as
/// `reference_images`) using the exact same root as the bundled overlay pair
/// when present, and restricting CWD fallbacks to dev builds only.
pub fn resolve_resources_root_in(locations: &ResourceLocations) -> Option<PathBuf> {
    if let BundledOverlayLookup::Found(pair) = discover_bundled_overlay_in(locations) {
        return Some(pair.resources_root);
    }
    let candidates = candidate_resource_roots(locations);
    if let Some(with_refs) = candidates
        .iter()
        .find(|dir| matches!(validate_reference_images_dir(dir), Ok(Some(_))))
    {
        return Some(with_refs.clone());
    }
    if let Some(existing) = candidates.first() {
        return Some(existing.clone());
    }
    if let Some(res_dir) = &locations.resource_dir {
        if is_non_symlink_path(res_dir) {
            let nested = res_dir.join("resources");
            return Some(if is_non_symlink_path(&nested) {
                nested
            } else {
                res_dir.clone()
            });
        }
        return None;
    }
    locations
        .is_dev
        .then(|| {
            locations
                .current_dir
                .as_ref()
                .filter(|cwd| is_non_symlink_path(cwd))
                .map(|cwd| cwd.join("resources"))
                .filter(|dir| is_non_symlink_path(dir))
        })
        .flatten()
}

pub fn read_bundled_overlay_metadata_in(
    locations: &ResourceLocations,
) -> Result<Option<(BundledOverlayMetadata, PathBuf)>, RuntimeError> {
    let pair = match discover_bundled_overlay_in(locations) {
        BundledOverlayLookup::Found(pair) => pair,
        BundledOverlayLookup::NotFound => return Ok(None),
        BundledOverlayLookup::Incomplete {
            dir,
            present,
            missing,
        } => {
            tracing::warn!(
                dir = %dir.display(),
                present,
                missing,
                "incomplete bundled backend overlay pair detected"
            );
            return Err(RuntimeError::Integrity(format!(
                "Incomplete bundled backend overlay pair in {}: found {present} without {missing}",
                dir.display()
            )));
        }
    };
    let raw = fs::read_to_string(&pair.meta_path)?;
    let metadata: BundledOverlayMetadata = serde_json::from_str(&raw)?;
    validate_manifest_relative_path(&metadata.overlay_hash)?;
    validate_safe_subpath(&metadata.entry)?;
    Ok(Some((metadata, pair.archive_path)))
}

pub fn read_bundled_overlay_metadata<R: Runtime>(
    app: &AppHandle<R>,
) -> Result<Option<(BundledOverlayMetadata, PathBuf)>, RuntimeError> {
    read_bundled_overlay_metadata_in(&ResourceLocations::from_app(app))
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

pub fn ensure_bundled_overlay_seeded_in(
    locations: &ResourceLocations,
    runtimes_root: &Path,
) -> Result<Option<String>, RuntimeError> {
    let Some((metadata, archive_path)) = read_bundled_overlay_metadata_in(locations)? else {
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

pub fn ensure_bundled_overlay_seeded<R: Runtime>(
    app: &AppHandle<R>,
    runtimes_root: &Path,
) -> Result<Option<String>, RuntimeError> {
    ensure_bundled_overlay_seeded_in(&ResourceLocations::from_app(app), runtimes_root)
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
#[path = "overlay_tests.rs"]
mod tests;
