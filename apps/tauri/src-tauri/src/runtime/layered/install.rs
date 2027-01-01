use std::{
    collections::{HashMap, HashSet},
    fs,
    io::Read,
    path::{Path, PathBuf},
    time::Duration,
};

use base64::Engine;
use sha2::{Digest, Sha256, Sha512};
use tauri::{AppHandle, Manager, Runtime};

use crate::runtime::manifest_trust::{
    ensure_runtime_archive_url, validate_digest_pair, validate_manifest_relative_path,
    verify_fetched_manifest_signature,
};
use crate::runtime::shared::{
    MiniBackendRuntimeArtifactOption, MiniBackendRuntimePatch, MiniBackendRuntimeSelection,
    MiniBackendRuntimeStore, RUNTIME_DOWNLOAD_RETRY_COUNT, RuntimeError, artifact_profile_order,
    ensure_runtime_disk_space, estimate_runtime_install_required_bytes, is_retryable_status,
    node_arch, node_platform, now_millis, patch_runtime_state, prepare_runtime_download_cache_dir,
    resolve_artifacts_url, sha512_base64_file, write_runtime_selection,
};

#[path = "download.rs"]
mod download;

use self::download::remove_file_logged;
pub(crate) use self::download::download_file_with_resume;
#[cfg(test)]
pub(crate) use self::download::{
    download_file_with_resume_with_client, download_once_with_resume_with_client,
};
#[cfg(test)]
use super::engine_stage;
use super::{
    ActiveLayeredRuntime,
    engine_stage::{
        PythonPathPresence, PythonProbeConfig, inspect_python_executable_in_engine,
        probe_python_binary_raw, stage_probe_and_activate_engine,
        validate_python_executable_in_engine,
    },
    manifest::{
        LayeredArtifactPart, LayeredOverlayDescriptor, LayeredRuntimeManifest, LayeredStateLedger,
        engine_install_dir, ensure_manifest_schema_v3, read_layered_state,
        resolve_layered_manifest_url, runtimes_root_dir, validate_safe_subpath,
        write_layered_state,
    },
    overlay::{
        ensure_bundled_overlay_seeded, extract_verified_overlay_atomic, is_overlay_dir_valid,
        read_bundled_overlay_metadata, verify_overlay_download_url,
    },
    resolve_active_layered_runtime, resolve_active_layered_runtime_without_probe,
    tar_zst::sha256_hex_file,
};
#[cfg(test)]
use super::manifest::swap_dir_two_phase;

pub(crate) use super::reconcile::reconcile_startup_overlay;

pub(crate) enum LayeredManifestFetch {
    Found(String, Box<LayeredRuntimeManifest>),
    NotFound,
}

pub(crate) async fn fetch_layered_manifest<R: Runtime>(
    app: &AppHandle<R>,
    store: &MiniBackendRuntimeStore,
    silent: bool,
) -> Result<LayeredManifestFetch, RuntimeError> {
    let raw_url = resolve_artifacts_url(app)?;
    fetch_layered_manifest_from(app, store, raw_url.as_deref(), silent).await
}

pub(super) async fn fetch_layered_manifest_from<R: Runtime>(
    app: &AppHandle<R>,
    store: &MiniBackendRuntimeStore,
    raw_url: Option<&str>,
    silent: bool,
) -> Result<LayeredManifestFetch, RuntimeError> {
    let Some(manifest_url) = resolve_layered_manifest_url(raw_url, node_platform(), node_arch())
    else {
        return Ok(LayeredManifestFetch::NotFound);
    };

    if !silent {
        patch_runtime_state(
            app,
            store,
            MiniBackendRuntimePatch {
                status: Some("checking".to_string()),
                status_message: Some(Some("Checking layered runtime manifest.".to_string())),
                runtime_manifest_url: Some(Some(manifest_url.clone())),
                ..Default::default()
            },
        )?;
    }

    let client = crate::security::cert_pinning::pinned_http_client(app, Duration::from_secs(30))
        .map_err(|error| RuntimeError::Message(error.to_string()))?;

    for attempt in 1..=RUNTIME_DOWNLOAD_RETRY_COUNT + 1 {
        match client
            .get(&manifest_url)
            .timeout(Duration::from_secs(30))
            .send()
            .await
        {
            Ok(response) if response.status().is_success() => {
                let body = response.text().await?;
                verify_fetched_manifest_signature(&client, &manifest_url, body.as_bytes()).await?;
                let manifest: LayeredRuntimeManifest = serde_json::from_str(&body)?;
                ensure_manifest_schema_v3(&manifest)?;
                ensure_layered_profile_targets(&manifest)?;
                return Ok(LayeredManifestFetch::Found(
                    manifest_url,
                    Box::new(manifest),
                ));
            }
            Ok(response) if matches!(response.status().as_u16(), 404 | 410) => {
                return Ok(LayeredManifestFetch::NotFound);
            }
            Ok(response) if is_retryable_status(response.status().as_u16()) => {
                if !silent && attempt <= RUNTIME_DOWNLOAD_RETRY_COUNT {
                    patch_runtime_state(
                        app,
                        store,
                        MiniBackendRuntimePatch {
                            last_error: Some(Some(format!("HTTP {}", response.status()))),
                            attempt: Some(attempt + 1),
                            max_attempts: Some(RUNTIME_DOWNLOAD_RETRY_COUNT + 1),
                            ..Default::default()
                        },
                    )?;
                }
            }
            Ok(response) => {
                let message = format!("HTTP {}", response.status());
                if !silent {
                    patch_runtime_state(
                        app,
                        store,
                        MiniBackendRuntimePatch {
                            last_error: Some(Some(format!(
                                "Failed to read layered runtime manifest: {message}"
                            ))),
                            ..Default::default()
                        },
                    )?;
                }
                return Ok(LayeredManifestFetch::NotFound);
            }
            Err(error) => {
                if attempt > RUNTIME_DOWNLOAD_RETRY_COUNT {
                    if !silent {
                        patch_runtime_state(
                            app,
                            store,
                            MiniBackendRuntimePatch {
                                last_error: Some(Some(format!(
                                    "Failed to read layered runtime manifest: {error}"
                                ))),
                                ..Default::default()
                            },
                        )?;
                    }
                    return Ok(LayeredManifestFetch::NotFound);
                }
            }
        }
        if attempt <= RUNTIME_DOWNLOAD_RETRY_COUNT {
            tokio::time::sleep(Duration::from_millis(1_000 * u64::from(attempt))).await;
        }
    }

    Ok(LayeredManifestFetch::NotFound)
}

fn ensure_layered_profile_targets(manifest: &LayeredRuntimeManifest) -> Result<(), RuntimeError> {
    for (name, record) in &manifest.profiles {
        if name != &record.profile
            || record.platform != manifest.platform
            || record.arch != manifest.arch
        {
            return Err(RuntimeError::Integrity(format!(
                "Layered runtime profile {name} does not match its manifest target"
            )));
        }
    }
    Ok(())
}

const CHECKSUM_BUF_BYTES: usize = 256 * 1024;

fn verify_part_checksum(path: &Path, part: &LayeredArtifactPart) -> Result<(), RuntimeError> {
    validate_digest_pair(&part.sha256, &part.sha512, &format!("runtime part {}", part.file))?;
    let expected_sha512 = part.sha512.trim();
    let expected_sha256 = part.sha256.trim();

    let mut file = fs::File::open(path)?;
    let mut sha512 = (!expected_sha512.is_empty()).then(Sha512::new);
    let mut sha256 = (!expected_sha256.is_empty()).then(Sha256::new);
    let mut buf = vec![0_u8; CHECKSUM_BUF_BYTES];

    loop {
        let read = file.read(&mut buf)?;
        if read == 0 {
            break;
        }
        let chunk = &buf[..read];
        if let Some(hasher) = sha512.as_mut() {
            hasher.update(chunk);
        }
        if let Some(hasher) = sha256.as_mut() {
            hasher.update(chunk);
        }
    }

    if let Some(hasher) = sha512 {
        let actual = base64::engine::general_purpose::STANDARD.encode(hasher.finalize());
        if actual != expected_sha512 {
            return Err(RuntimeError::Integrity(format!(
                "Runtime part sha512 mismatch: {}",
                part.file
            )));
        }
    }
    if let Some(hasher) = sha256 {
        let actual = hex::encode(hasher.finalize());
        if !actual.eq_ignore_ascii_case(expected_sha256) {
            return Err(RuntimeError::Integrity(format!(
                "Runtime part sha256 mismatch: {}",
                part.file
            )));
        }
    }
    Ok(())
}

fn verify_downloaded_part_or_purge(
    path: &Path,
    part: &LayeredArtifactPart,
) -> Result<(), RuntimeError> {
    let actual_len = fs::metadata(path)?.len();
    if part.size > 0 && actual_len != part.size {
        remove_file_logged(path, "purge runtime part with mismatched size");
        return Err(RuntimeError::Integrity(format!(
            "Runtime part size mismatch for {}: expected {} bytes, got {} bytes",
            part.file, part.size, actual_len
        )));
    }
    if let Err(error) = verify_part_checksum(path, part) {
        if matches!(error, RuntimeError::Integrity(_)) {
            remove_file_logged(path, "purge runtime part with invalid digest");
        }
        return Err(error);
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn verify_and_extract_overlay_or_purge(
    archive_path: &Path,
    expected_size: u64,
    expected_sha256: &str,
    expected_sha512: &str,
    runtimes_root: &Path,
    overlay_hash: &str,
    entry: &str,
    required_files: &[String],
    file_label: &str,
) -> Result<PathBuf, RuntimeError> {
    let result = (|| -> Result<PathBuf, RuntimeError> {
        let actual_len = fs::metadata(archive_path)?.len();
        if expected_size > 0 && actual_len != expected_size {
            return Err(RuntimeError::Integrity(format!(
                "Backend overlay size mismatch for {file_label}: expected {expected_size} bytes, got {actual_len} bytes"
            )));
        }
        validate_digest_pair(expected_sha256, expected_sha512, "backend overlay")?;
        let expected_sha512 = expected_sha512.trim();
        if !expected_sha512.is_empty() && sha512_base64_file(archive_path)? != expected_sha512 {
            return Err(RuntimeError::Integrity(format!(
                "Backend overlay sha512 mismatch: {file_label}"
            )));
        }
        extract_verified_overlay_atomic(
            archive_path,
            expected_sha256,
            runtimes_root,
            overlay_hash,
            entry,
            required_files,
        )
    })();

    match result {
        Ok(installed_dir) => {
            remove_file_logged(archive_path, "cleanup extracted backend overlay archive");
            Ok(installed_dir)
        }
        Err(error) => {
            if matches!(error, RuntimeError::Integrity(_)) {
                remove_file_logged(archive_path, "purge corrupt backend overlay archive");
            }
            Err(error)
        }
    }
}

pub(crate) struct OverlayProgressWindow {
    pub completed_bytes: u64,
    pub total_bytes: u64,
}

pub(crate) async fn ensure_remote_overlay_installed<R: Runtime>(
    app: &AppHandle<R>,
    store: &MiniBackendRuntimeStore,
    runtimes_root: &Path,
    manifest_url: &str,
    overlay: &LayeredOverlayDescriptor,
    profile: &str,
    progress: Option<OverlayProgressWindow>,
) -> Result<String, RuntimeError> {
    verify_overlay_download_url(manifest_url, overlay)?;
    let target_dir = super::manifest::overlay_install_dir(runtimes_root, &overlay.overlay_hash)?;
    if is_overlay_dir_valid(&target_dir, &overlay.entry, &overlay.required_files) {
        return Ok(overlay.overlay_hash.clone());
    }

    let temp_dir = prepare_runtime_download_cache_dir(app)?;
    let archive_path = temp_dir.join(&overlay.file);
    let cached_valid = if fs::metadata(&archive_path).map(|meta| meta.len()).ok()
        == Some(overlay.size)
        && !overlay.sha256.trim().is_empty()
    {
        let check_path = archive_path.clone();
        let expected_sha256 = overlay.sha256.trim().to_string();
        tokio::task::spawn_blocking(move || {
            sha256_hex_file(&check_path).map(|actual| actual.eq_ignore_ascii_case(&expected_sha256))
        })
        .await
        .map_err(|error| RuntimeError::Message(error.to_string()))??
    } else {
        false
    };

    if !cached_valid && let Some(progress) = progress {
        download_file_with_resume(
            app,
            store,
            profile,
            &overlay.file,
            &overlay.url,
            &archive_path,
            overlay.size,
            progress.completed_bytes,
            progress.total_bytes,
        )
        .await?;
    } else if !cached_valid {
        let client = crate::security::cert_pinning::pinned_http_client(
            app,
            crate::runtime::shared::resolve_runtime_transfer_timeout(overlay.size),
        )
        .map_err(|error| RuntimeError::Message(error.to_string()))?;
        download::download_file_with_resume_with_client(
            &client,
            &overlay.url,
            &archive_path,
            overlay.size,
            download::DownloadRetryConfig::default(),
            || store.is_cancelled(),
            |_, _| Ok(()),
            |_, _| Ok(()),
            |_, _| Ok(()),
        )
        .await?;
    }

    let archive_clone = archive_path.clone();
    let expected_size = overlay.size;
    let expected_sha256 = overlay.sha256.clone();
    let expected_sha512 = overlay.sha512.clone();
    let root_clone = runtimes_root.to_path_buf();
    let hash_clone = overlay.overlay_hash.clone();
    let entry_clone = overlay.entry.clone();
    let req_clone = overlay.required_files.clone();
    let file_clone = overlay.file.clone();

    tokio::task::spawn_blocking(move || {
        verify_and_extract_overlay_or_purge(
            &archive_clone,
            expected_size,
            &expected_sha256,
            &expected_sha512,
            &root_clone,
            &hash_clone,
            &entry_clone,
            &req_clone,
            &file_clone,
        )?;
        Ok::<(), RuntimeError>(())
    })
    .await
    .map_err(|error| RuntimeError::Message(error.to_string()))??;

    Ok(overlay.overlay_hash.clone())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum EngineReuseDecision {
    Reuse,
    Missing,
    NeedsReinstall(String),
}

pub(crate) fn evaluate_reusable_engine(
    engine_dir: &Path,
    python_rel: &Path,
    probe_config: &PythonProbeConfig,
    mut is_cancelled: impl FnMut() -> bool,
) -> Result<EngineReuseDecision, RuntimeError> {
    if is_cancelled() {
        return Err(RuntimeError::Message(
            crate::runtime::profiles::RUNTIME_INSTALL_CANCELLED_MESSAGE.to_string(),
        ));
    }
    let python_bin = match inspect_python_executable_in_engine(engine_dir, python_rel, true) {
        Ok(PythonPathPresence::Present(path)) => path,
        Ok(PythonPathPresence::Missing) => return Ok(EngineReuseDecision::Missing),
        Err(error) => return Ok(EngineReuseDecision::NeedsReinstall(error.to_string())),
    };
    match probe_python_binary_raw(engine_dir, &python_bin, probe_config, is_cancelled) {
        Ok(()) => Ok(EngineReuseDecision::Reuse),
        Err(error)
            if crate::runtime::profiles::is_cancelled_error_message(&error.to_string()) =>
        {
            Err(error)
        }
        Err(error) => Ok(EngineReuseDecision::NeedsReinstall(error.to_string())),
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn ensure_layered_engine_installed_in<FDl, FutDl, FV, FE, FC>(
    profile: &str,
    parts: &[LayeredArtifactPart],
    part_paths: &[PathBuf],
    engine_dir: &Path,
    temp_extract_dir: &Path,
    python_rel: &Path,
    total_bytes: u64,
    probe_config: &PythonProbeConfig,
    is_cancelled: FC,
    mut download_part: FDl,
    mut on_verifying: FV,
    mut on_extracting: FE,
) -> Result<u64, RuntimeError>
where
    FDl: FnMut(LayeredArtifactPart, PathBuf, u64) -> FutDl,
    FutDl: std::future::Future<Output = Result<(), RuntimeError>>,
    FV: FnMut(&LayeredArtifactPart) -> Result<(), RuntimeError>,
    FE: FnMut() -> Result<(), RuntimeError>,
    FC: Fn() -> bool + Send + Sync + Clone + 'static,
{
    let total_part_bytes: u64 = parts.iter().map(|part| part.size).sum();
    let reuse_engine_dir = engine_dir.to_path_buf();
    let reuse_py_rel = python_rel.to_path_buf();
    let reuse_cfg = probe_config.clone();
    let reuse_cancel = is_cancelled.clone();
    let reuse_decision = tokio::task::spawn_blocking(move || {
        evaluate_reusable_engine(&reuse_engine_dir, &reuse_py_rel, &reuse_cfg, reuse_cancel)
    })
    .await
    .map_err(|error| RuntimeError::Message(error.to_string()))??;

    match reuse_decision {
        EngineReuseDecision::Reuse => return Ok(total_part_bytes),
        EngineReuseDecision::Missing => {}
        EngineReuseDecision::NeedsReinstall(reason) => {
            tracing::warn!(
                profile,
                engine_dir = %engine_dir.display(),
                reason,
                "existing layered engine failed executability validation; reinstalling"
            );
        }
    }

    let existing_part_bytes: u64 = parts
        .iter()
        .zip(part_paths)
        .map(|(part, path)| {
            fs::metadata(path)
                .map(|meta| meta.len().min(part.size))
                .unwrap_or(0)
        })
        .sum();
    let required_bytes = estimate_runtime_install_required_bytes(0)
        .max(total_bytes.saturating_mul(2))
        .saturating_sub(existing_part_bytes);
    let disk_targets: Vec<&Path> = part_paths
        .iter()
        .map(PathBuf::as_path)
        .chain(std::iter::once(engine_dir))
        .collect();
    ensure_runtime_disk_space(&disk_targets, required_bytes)?;

    let mut completed_bytes: u64 = 0;
    for (part, part_path) in parts.iter().zip(part_paths) {
        let already_ok = if fs::metadata(part_path).map(|m| m.len()).ok() == Some(part.size) {
            let check_path = part_path.clone();
            let check_part = part.clone();
            tokio::task::spawn_blocking(move || verify_part_checksum(&check_path, &check_part).is_ok())
                .await
                .unwrap_or(false)
        } else {
            false
        };
        if already_ok {
            completed_bytes += part.size;
            continue;
        }
        download_part(part.clone(), part_path.clone(), completed_bytes).await?;
        on_verifying(part)?;
        let part_check_path = part_path.clone();
        let part_clone = part.clone();
        tokio::task::spawn_blocking(move || {
            verify_downloaded_part_or_purge(&part_check_path, &part_clone)
        })
        .await
        .map_err(|error| RuntimeError::Message(error.to_string()))??;
        completed_bytes += part.size;
    }

    on_extracting()?;
    let tmp_clone = temp_extract_dir.to_path_buf();
    let parts_clone = part_paths.to_vec();
    let py_rel_clone = python_rel.to_path_buf();
    let engine_dir_clone = engine_dir.to_path_buf();
    let stage_cfg = probe_config.clone();
    tokio::task::spawn_blocking(move || {
        stage_probe_and_activate_engine(
            &parts_clone,
            &tmp_clone,
            &engine_dir_clone,
            &py_rel_clone,
            &stage_cfg,
            is_cancelled,
        )?;
        Ok::<(), RuntimeError>(())
    })
    .await
    .map_err(|error| RuntimeError::Message(error.to_string()))??;

    for part_path in part_paths {
        remove_file_logged(part_path, "cleanup extracted layered engine part");
    }
    Ok(completed_bytes)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_layered_install_abort_patch(
    runtimes_root: &Path,
    temp_extract_dir: &Path,
    profile: &str,
    manifest_url: &str,
    first_url: String,
    message: &str,
    cancelled: bool,
    resolve_without_probe: impl FnOnce() -> Result<Option<ActiveLayeredRuntime>, RuntimeError>,
    resolve_with_probe: impl FnOnce() -> Result<Option<ActiveLayeredRuntime>, RuntimeError>,
) -> MiniBackendRuntimePatch {
    if let Err(cleanup_err) = fs::remove_dir_all(temp_extract_dir)
        && cleanup_err.kind() != std::io::ErrorKind::NotFound
    {
        tracing::warn!(
            path = %temp_extract_dir.display(),
            error = %cleanup_err,
            "failed to remove staging dir after layered install abort"
        );
    }
    // After cancellation, NEVER spawn a 15-second subprocess probe during rollback;
    // inspect existing runtime metadata/permissions only so cancel returns fast.
    let existing_result = if cancelled {
        resolve_without_probe()
    } else {
        resolve_with_probe()
    };
    let existing = match existing_result {
        Ok(active) => active,
        Err(inspect_err) => {
            tracing::warn!(
                cancelled,
                error = %inspect_err,
                "prior layered runtime failed validation during install rollback"
            );
            None
        }
    };
    let existing_profile = match read_layered_state(runtimes_root) {
        Ok(Some(ledger)) => ledger.active_profile,
        Ok(None) => "cpu".to_string(),
        Err(state_err) => {
            tracing::warn!(
                error = %state_err,
                "failed to read layered state ledger during install rollback"
            );
            "cpu".to_string()
        }
    };
    if let Some(active) = existing {
        let active_version = format!("engine-{}-{}", active.engine_abi, active.engine_version);
        MiniBackendRuntimePatch {
            requested_profile: Some(profile.to_string()),
            active_profile: Some(existing_profile),
            source: Some("downloaded-runtime".to_string()),
            runtime_manifest_url: Some(Some(manifest_url.to_string())),
            runtime_archive_url: Some(Some(first_url)),
            install_dir: Some(Some(active.engine_dir.to_string_lossy().to_string())),
            version: Some(Some(active_version)),
            last_error: Some(Some(message.to_string())),
            status: Some("ready".to_string()),
            status_message: Some(Some(message.to_string())),
            progress: Some(None),
            ..Default::default()
        }
    } else {
        MiniBackendRuntimePatch {
            requested_profile: Some(profile.to_string()),
            active_profile: Some("cpu".to_string()),
            source: Some("no-runtime-installed".to_string()),
            runtime_manifest_url: Some(Some(manifest_url.to_string())),
            runtime_archive_url: Some(Some(first_url)),
            install_dir: Some(None),
            version: Some(None),
            last_error: Some(Some(message.to_string())),
            status: Some(if cancelled { "idle" } else { "fallback" }.to_string()),
            status_message: Some(Some(message.to_string())),
            progress: Some(None),
            ..Default::default()
        }
    }
}

pub(crate) async fn install_layered_runtime_from_manifest<R: Runtime>(
    app: &AppHandle<R>,
    store: &MiniBackendRuntimeStore,
    manifest_url: &str,
    manifest: &LayeredRuntimeManifest,
    profile: &str,
) -> Result<Option<(String, String)>, RuntimeError> {
    if manifest.platform != node_platform() || manifest.arch != node_arch() {
        let message = format!(
            "Runtime manifest platform mismatch: manifest is {}/{}, build is {}/{}.",
            manifest.platform,
            manifest.arch,
            node_platform(),
            node_arch()
        );
        patch_runtime_state(
            app,
            store,
            MiniBackendRuntimePatch {
                status: Some("fallback".to_string()),
                status_message: Some(Some(message.clone())),
                runtime_manifest_url: Some(Some(manifest_url.to_string())),
                last_error: Some(Some(message)),
                ..Default::default()
            },
        )?;
        return Ok(None);
    }

    let Some(record) = manifest.profiles.get(profile).cloned() else {
        let mut published = manifest.profiles.keys().map(String::as_str).collect::<Vec<_>>();
        published.sort_unstable();
        let message = format!(
            "Runtime profile not available in manifest: {profile}. Published profiles: {}.",
            published.join(", ")
        );
        patch_runtime_state(
            app,
            store,
            MiniBackendRuntimePatch {
                status: Some("fallback".to_string()),
                status_message: Some(Some(message.clone())),
                runtime_manifest_url: Some(Some(manifest_url.to_string())),
                last_error: Some(Some(message)),
                ..Default::default()
            },
        )?;
        return Ok(None);
    };

    validate_manifest_relative_path(&record.engine_abi)?;
    validate_manifest_relative_path(&record.engine_version)?;
    let python_rel = validate_safe_subpath(&record.python_entry)?;
    for part in &record.parts {
        validate_manifest_relative_path(&part.file)?;
        ensure_runtime_archive_url(manifest_url, &part.url)?;
    }
    verify_overlay_download_url(manifest_url, &manifest.overlay)?;

    let runtimes_root = runtimes_root_dir(app)?;
    if let Some(state) = super::manifest::read_layered_state(&runtimes_root)?
        && state.active_profile.eq_ignore_ascii_case(profile)
        && (super::manifest::is_semver_downgrade(&state.engine_version, &record.engine_version)
            || super::manifest::is_semver_downgrade(
                &state.overlay_app_version,
                &manifest.overlay.app_version,
            ))
    {
        let message = format!(
            "Refusing runtime downgrade: engine {} -> {}, overlay app {} -> {}.",
            state.engine_version,
            record.engine_version,
            state.overlay_app_version,
            manifest.overlay.app_version
        );
        patch_runtime_state(
            app,
            store,
            MiniBackendRuntimePatch {
                status: Some("fallback".to_string()),
                status_message: Some(Some(message.clone())),
                runtime_manifest_url: Some(Some(manifest_url.to_string())),
                last_error: Some(Some(message)),
                ..Default::default()
            },
        )?;
        return Ok(None);
    }
    let engine_dir = engine_install_dir(
        &runtimes_root,
        &record.engine_abi,
        &record.engine_version,
        profile,
    )?;
    let temp_dir = prepare_runtime_download_cache_dir(app)?;
    let temp_extract_dir = PathBuf::from(format!("{}.tmp", engine_dir.to_string_lossy()));
    let part_paths: Vec<PathBuf> = record
        .parts
        .iter()
        .map(|part| temp_dir.join(&part.file))
        .collect();
    let total_bytes = record.total_part_bytes() + manifest.overlay.size;
    let first_url = record
        .parts
        .first()
        .map(|part| part.url.clone())
        .unwrap_or_default();

    let result: Result<(String, String), RuntimeError> = async {
        let cancel_app = app.clone();
        let completed_bytes = ensure_layered_engine_installed_in(
            profile,
            &record.parts,
            &part_paths,
            &engine_dir,
            &temp_extract_dir,
            &python_rel,
            total_bytes,
            &PythonProbeConfig::default(),
            move || {
                cancel_app
                    .try_state::<MiniBackendRuntimeStore>()
                    .is_some_and(|s| s.is_cancelled())
            },
            |part, part_path, completed| async move {
                download_file_with_resume(
                    app,
                    store,
                    profile,
                    &part.file,
                    &part.url,
                    &part_path,
                    part.size,
                    completed,
                    total_bytes,
                )
                .await
            },
            |part| {
                patch_runtime_state(
                    app,
                    store,
                    MiniBackendRuntimePatch {
                        status: Some("verifying".to_string()),
                        status_message: Some(Some(format!(
                            "Verifying {profile} runtime part {}.",
                            part.file
                        ))),
                        ..Default::default()
                    },
                )?;
                Ok(())
            },
            || {
                patch_runtime_state(
                    app,
                    store,
                    MiniBackendRuntimePatch {
                        status: Some("extracting".to_string()),
                        status_message: Some(Some(format!(
                            "Extracting {profile} runtime engine ({} part{}).",
                            record.parts.len(),
                            if record.parts.len() == 1 { "" } else { "s" }
                        ))),
                        ..Default::default()
                    },
                )?;
                Ok(())
            },
        )
        .await?;

        let bundled_meta = read_bundled_overlay_metadata(app).ok().flatten();
        let bundled_hash = ensure_bundled_overlay_seeded(app, &runtimes_root)?;
        let (active_overlay_hash, active_overlay_app_version) = match ensure_remote_overlay_installed(
            app,
            store,
            &runtimes_root,
            manifest_url,
            &manifest.overlay,
            profile,
            Some(OverlayProgressWindow {
                completed_bytes,
                total_bytes,
            }),
        )
        .await
        {
            Ok(hash) => (hash, manifest.overlay.app_version.clone()),
            Err(error) => {
                if let Some(fallback_hash) = bundled_hash {
                    log::warn!(
                        "failed to fetch remote overlay ({error}); using bundled offline overlay"
                    );
                    let bundled_version = bundled_meta
                        .map(|(meta, _)| meta.app_version)
                        .unwrap_or_default();
                    (fallback_hash, bundled_version)
                } else {
                    return Err(error);
                }
            }
        };

        Ok((active_overlay_hash, active_overlay_app_version))
    }
    .await;

    match result {
        Ok((active_overlay_hash, active_overlay_app_version)) => {
            let ledger = LayeredStateLedger {
                schema_version: 3,
                active_profile: profile.to_string(),
                engine_abi: record.engine_abi.clone(),
                engine_version: record.engine_version.clone(),
                python_entry: record.python_entry.clone(),
                active_overlay_hash: active_overlay_hash.clone(),
                overlay_app_version: active_overlay_app_version,
                requirements_sha256: record.requirements_sha256.clone(),
                updated_at: now_millis(),
            };
            write_layered_state(&runtimes_root, &ledger)?;

            let composite_version =
                format!("engine-{}-{}", record.engine_abi, record.engine_version);
            write_runtime_selection(
                app,
                &MiniBackendRuntimeSelection {
                    profile: profile.to_string(),
                    version: composite_version.clone(),
                    entry: record.python_entry.clone(),
                },
            )?;

            patch_runtime_state(
                app,
                store,
                MiniBackendRuntimePatch {
                    requested_profile: Some(profile.to_string()),
                    active_profile: Some(profile.to_string()),
                    source: Some("downloaded-runtime".to_string()),
                    runtime_manifest_url: Some(Some(manifest_url.to_string())),
                    runtime_archive_url: Some(Some(first_url)),
                    install_dir: Some(Some(engine_dir.to_string_lossy().to_string())),
                    version: Some(Some(composite_version.clone())),
                    last_error: Some(None),
                    status: Some("ready".to_string()),
                    status_message: Some(Some(format!(
                        "{profile} layered runtime installed successfully."
                    ))),
                    progress: Some(None),
                    attempt: Some(0),
                    max_attempts: Some(0),
                    engine_update: Some(None),
                    ..Default::default()
                },
            )?;

            Ok(Some((composite_version, record.python_entry)))
        }
        Err(error) => {
            let message = error.to_string();
            let cancelled = store.is_cancelled()
                || crate::runtime::profiles::is_cancelled_error_message(&message);
            let patch = build_layered_install_abort_patch(
                &runtimes_root,
                &temp_extract_dir,
                profile,
                manifest_url,
                first_url,
                &message,
                cancelled,
                || resolve_active_layered_runtime_without_probe(app, None),
                || resolve_active_layered_runtime(app, None),
            );
            patch_runtime_state(app, store, patch)?;
            log::warn!("mini-backend-runtime layered install failed: {message}");
            Ok(None)
        }
    }
}

pub(crate) fn list_layered_artifact_options(
    runtimes_root: &Path,
    manifest: &LayeredRuntimeManifest,
    recommended_profile: Option<&str>,
) -> Vec<MiniBackendRuntimeArtifactOption> {
    let installed_profiles: HashSet<String> = manifest
        .profiles
        .values()
        .filter(|record| {
            let Ok(dir) = engine_install_dir(
                runtimes_root,
                &record.engine_abi,
                &record.engine_version,
                &record.profile,
            ) else {
                return false;
            };
            validate_safe_subpath(&record.python_entry)
                .map(|rel| validate_python_executable_in_engine(&dir, &rel, true).is_ok())
                .unwrap_or(false)
        })
        .map(|record| record.profile.clone())
        .collect();

    let order = artifact_profile_order(
        &manifest.platform,
        manifest.profiles.contains_key("nvidia-tensorrt"),
    );
    let order_index = order
        .iter()
        .enumerate()
        .map(|(index, profile)| ((*profile).to_string(), index))
        .collect::<HashMap<_, _>>();
    let mut records = manifest.profiles.values().collect::<Vec<_>>();
    records.sort_by(|left, right| {
        let left_index = order_index
            .get(&left.profile)
            .copied()
            .unwrap_or(usize::MAX);
        let right_index = order_index
            .get(&right.profile)
            .copied()
            .unwrap_or(usize::MAX);
        left_index
            .cmp(&right_index)
            .then_with(|| left.profile.cmp(&right.profile))
    });
    records
        .into_iter()
        .map(|entry| MiniBackendRuntimeArtifactOption {
            profile: entry.profile.clone(),
            version: format!("engine-{}-{}", entry.engine_abi, entry.engine_version),
            size: entry.total_part_bytes() + manifest.overlay.size,
            installed: installed_profiles.contains(&entry.profile),
            recommended: recommended_profile == Some(entry.profile.as_str()),
        })
        .collect()
}

#[cfg(test)]
#[path = "install_tests.rs"]
mod tests;
