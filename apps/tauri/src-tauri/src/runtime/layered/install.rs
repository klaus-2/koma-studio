use std::{
    collections::{HashMap, HashSet},
    fs,
    io::Read,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use base64::Engine;
use sha2::{Digest, Sha256, Sha512};
use tauri::{AppHandle, Runtime};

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
#[path = "engine_stage.rs"]
mod engine_stage;

use self::download::remove_file_logged;
pub(crate) use self::download::download_file_with_resume;
#[cfg(test)]
pub(crate) use self::download::{
    download_file_with_resume_with_client, download_once_with_resume_with_client,
};
use self::engine_stage::extract_layered_engine_parts;
use super::{
    manifest::{
        LayeredArtifactPart, LayeredOverlayDescriptor, LayeredRuntimeManifest, LayeredStateLedger,
        engine_install_dir, ensure_manifest_schema_v3, read_layered_state,
        resolve_layered_manifest_url, runtimes_root_dir, swap_dir_two_phase, validate_safe_subpath,
        write_layered_state,
    },
    overlay::{
        ensure_bundled_overlay_seeded, extract_verified_overlay_atomic, is_overlay_dir_valid,
        read_bundled_overlay_metadata, verify_overlay_download_url,
    },
    resolve_active_layered_runtime,
    tar_zst::sha256_hex_file,
};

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
    let Some(manifest_url) =
        resolve_layered_manifest_url(raw_url.as_deref(), node_platform(), node_arch())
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
    progress: OverlayProgressWindow,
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

    if !cached_valid {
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
    let python_bin = engine_dir.join(&python_rel);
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
        let mut completed_bytes: u64 = 0;
        if !python_bin.is_file() {
            let existing_part_bytes: u64 = record
                .parts
                .iter()
                .zip(&part_paths)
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
                .chain(std::iter::once(engine_dir.as_path()))
                .collect();
            ensure_runtime_disk_space(&disk_targets, required_bytes)?;

            for (part, part_path) in record.parts.iter().zip(&part_paths) {
                let already_ok = if fs::metadata(part_path).map(|m| m.len()).ok() == Some(part.size)
                {
                    let check_path = part_path.clone();
                    let check_part = part.clone();
                    tokio::task::spawn_blocking(move || {
                        verify_part_checksum(&check_path, &check_part).is_ok()
                    })
                    .await
                    .unwrap_or(false)
                } else {
                    false
                };
                if already_ok {
                    completed_bytes += part.size;
                    continue;
                }
                download_file_with_resume(
                    app,
                    store,
                    profile,
                    &part.file,
                    &part.url,
                    part_path,
                    part.size,
                    completed_bytes,
                    total_bytes,
                )
                .await?;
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
                let part_check_path = part_path.clone();
                let part_clone = part.clone();
                tokio::task::spawn_blocking(move || {
                    verify_downloaded_part_or_purge(&part_check_path, &part_clone)
                })
                .await
                .map_err(|error| RuntimeError::Message(error.to_string()))??;
                completed_bytes += part.size;
            }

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

            let tmp_clone = temp_extract_dir.clone();
            let parts_clone = part_paths.clone();
            let py_rel_clone = python_rel.clone();
            let engine_dir_clone = engine_dir.clone();
            tokio::task::spawn_blocking(move || {
                let staged_python =
                    extract_layered_engine_parts(&parts_clone, &tmp_clone, &py_rel_clone)?;
                // Proof-of-life import probe before swapping the new engine into place.
                let mut probe_cmd = std::process::Command::new(&staged_python);
                probe_cmd.args(["-c", "import fastapi, onnxruntime"]);
                #[cfg(windows)]
                {
                    use std::os::windows::process::CommandExt;
                    probe_cmd.creation_flags(0x08000000);
                }
                let mut probe_child = probe_cmd.spawn().map_err(|error| {
                    RuntimeError::Integrity(format!(
                        "staged python import probe failed to launch: {error}"
                    ))
                })?;
                let probe_deadline = Instant::now() + Duration::from_secs(15);
                let probe_status = loop {
                    if let Some(status) = probe_child.try_wait()? {
                        break status;
                    }
                    if Instant::now() >= probe_deadline {
                        let _ = probe_child.kill();
                        let _ = probe_child.wait();
                        let _ = fs::remove_dir_all(&tmp_clone);
                        return Err(RuntimeError::Integrity(
                            "staged python import probe timed out".to_string(),
                        ));
                    }
                    std::thread::sleep(Duration::from_millis(50));
                };
                if !probe_status.success() {
                    let _ = fs::remove_dir_all(&tmp_clone);
                    return Err(RuntimeError::Integrity(format!(
                        "staged python import probe exited with {probe_status}"
                    )));
                }
                if let Some(parent) = engine_dir_clone.parent() {
                    fs::create_dir_all(parent)?;
                }
                swap_dir_two_phase(&tmp_clone, &engine_dir_clone)?;
                Ok::<(), RuntimeError>(())
            })
            .await
            .map_err(|error| RuntimeError::Message(error.to_string()))??;

            for part_path in &part_paths {
                let _ = fs::remove_file(part_path);
            }
        } else {
            completed_bytes = record.total_part_bytes();
        }

        let bundled_meta = read_bundled_overlay_metadata(app).ok().flatten();
        let bundled_hash = ensure_bundled_overlay_seeded(app, &runtimes_root)?;
        let (active_overlay_hash, active_overlay_app_version) = match ensure_remote_overlay_installed(
            app,
            store,
            &runtimes_root,
            manifest_url,
            &manifest.overlay,
            profile,
            OverlayProgressWindow {
                completed_bytes,
                total_bytes,
            },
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
            let _ = fs::remove_dir_all(&temp_extract_dir);
            let message = error.to_string();
            let existing = resolve_active_layered_runtime(app, None).ok().flatten();
            let existing_profile = read_layered_state(&runtimes_root)
                .ok()
                .flatten()
                .map(|ledger| ledger.active_profile)
                .unwrap_or_else(|| "cpu".to_string());
            if let Some(active) = existing {
                let active_version =
                    format!("engine-{}-{}", active.engine_abi, active.engine_version);
                patch_runtime_state(
                    app,
                    store,
                    MiniBackendRuntimePatch {
                        requested_profile: Some(profile.to_string()),
                        active_profile: Some(existing_profile),
                        source: Some("downloaded-runtime".to_string()),
                        runtime_manifest_url: Some(Some(manifest_url.to_string())),
                        runtime_archive_url: Some(Some(first_url)),
                        install_dir: Some(Some(active.engine_dir.to_string_lossy().to_string())),
                        version: Some(Some(active_version)),
                        last_error: Some(Some(message.clone())),
                        status: Some("ready".to_string()),
                        status_message: Some(Some(message.clone())),
                        progress: Some(None),
                        ..Default::default()
                    },
                )?;
            } else {
                patch_runtime_state(
                    app,
                    store,
                    MiniBackendRuntimePatch {
                        requested_profile: Some(profile.to_string()),
                        active_profile: Some("cpu".to_string()),
                        source: Some("no-runtime-installed".to_string()),
                        runtime_manifest_url: Some(Some(manifest_url.to_string())),
                        runtime_archive_url: Some(Some(first_url)),
                        install_dir: Some(None),
                        version: Some(None),
                        last_error: Some(Some(message.clone())),
                        status: Some("fallback".to_string()),
                        status_message: Some(Some(message.clone())),
                        progress: Some(None),
                        ..Default::default()
                    },
                )?;
            }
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
                .map(|rel| dir.join(rel).is_file())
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
