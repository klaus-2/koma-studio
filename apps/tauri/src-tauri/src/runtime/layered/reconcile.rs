use std::path::Path;

use tauri::{AppHandle, Runtime};

use crate::runtime::shared::{
    MiniBackendEngineUpdateInfo, MiniBackendRuntimePatch, MiniBackendRuntimeStore, RuntimeError,
    now_millis, patch_runtime_state, sanitize_profile,
};

use super::{
    gc::sweep_layered_runtimes,
    install::{LayeredManifestFetch, ensure_remote_overlay_installed, fetch_layered_manifest},
    manifest::{
        LayeredRuntimeManifest, LayeredStateLedger, overlay_install_dir, read_layered_state,
        runtimes_root_dir, write_layered_state,
    },
    overlay::{
        ensure_bundled_overlay_seeded, parse_semver_loose, promote_bundled_overlay_if_newer,
        read_bundled_overlay_metadata, read_installed_overlay_manifest,
    },
};

fn parse_engine_abi_number(raw: &str) -> Option<u64> {
    let trimmed = raw.trim();
    let digits = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    digits.parse::<u64>().ok()
}

pub fn detect_available_engine_update(
    state: &LayeredStateLedger,
    manifest: &LayeredRuntimeManifest,
) -> Option<MiniBackendEngineUpdateInfo> {
    let record = manifest.profiles.get(&state.active_profile)?;
    let abi_breaking = record.engine_abi != state.engine_abi;
    let is_newer = if abi_breaking {
        match (
            parse_engine_abi_number(&record.engine_abi),
            parse_engine_abi_number(&state.engine_abi),
        ) {
            (Some(avail), Some(inst)) => avail > inst,
            _ => true,
        }
    } else {
        let avail_ver = parse_semver_loose(&record.engine_version)?;
        let inst_ver = parse_semver_loose(&state.engine_version)?;
        avail_ver > inst_ver
    };
    if !is_newer {
        return None;
    }
    Some(MiniBackendEngineUpdateInfo {
        profile: state.active_profile.clone(),
        installed_engine_abi: state.engine_abi.clone(),
        installed_engine_version: state.engine_version.clone(),
        available_engine_abi: record.engine_abi.clone(),
        available_engine_version: record.engine_version.clone(),
        download_size_bytes: record
            .total_part_bytes()
            .saturating_add(manifest.overlay.size),
        abi_breaking,
    })
}

pub fn should_apply_remote_overlay(
    state: &LayeredStateLedger,
    manifest: &LayeredRuntimeManifest,
    active_overlay_dir: &Path,
) -> bool {
    if manifest.engine_abi != state.engine_abi
        || manifest.overlay.overlay_hash == state.active_overlay_hash
        || super::manifest::is_semver_downgrade(
            &state.overlay_app_version,
            &manifest.overlay.app_version,
        )
    {
        return false;
    }
    if let (Some(remote_ver), Some(active_ver)) = (
        parse_semver_loose(&manifest.overlay.app_version),
        read_installed_overlay_manifest(active_overlay_dir)
            .and_then(|installed| parse_semver_loose(&installed.app_version)),
    ) && remote_ver < active_ver
    {
        return false;
    }
    if let (Some(engine_req), Some(overlay_req)) = (
        state.requirements_sha256.as_deref(),
        manifest.overlay.requirements_sha256.as_deref(),
    ) && engine_req != overlay_req
    {
        log::warn!(
            "mini-backend-runtime: skipping remote overlay {} because Python requirements hash changed ({} != {})",
            manifest.overlay.overlay_hash,
            engine_req,
            overlay_req
        );
        return false;
    }
    true
}

pub(crate) async fn reconcile_startup_overlay<R: Runtime>(
    app: &AppHandle<R>,
    store: &MiniBackendRuntimeStore,
) -> Result<(), RuntimeError> {
    let version = crate::updater::ui_hotswap::active_app_version(app);
    let active_version = version.clone();
    let prep_app = app.clone();
    let (runtimes_root, state_opt) = tauri::async_runtime::spawn_blocking(move || {
        let runtimes_root = runtimes_root_dir(&prep_app)?;
        if let Err(error) = ensure_bundled_overlay_seeded(&prep_app, &runtimes_root) {
            log::warn!("Could not seed bundled backend: {error}");
        }
        let Some(mut state) = read_layered_state(&runtimes_root)? else {
            return Ok::<_, RuntimeError>((runtimes_root, None));
        };
        if let Err(error) =
            super::paired_update::activate_for_ui(&runtimes_root, &mut state, &active_version)
        {
            log::warn!("Could not activate staged backend for {active_version}: {error}");
        }
        if let Some((bundled_meta, _)) = read_bundled_overlay_metadata(&prep_app)?
            && promote_bundled_overlay_if_newer(&runtimes_root, &mut state, &bundled_meta)?
        {
            log::info!(
                "mini-backend-runtime: promoted bundled overlay {} (appVersion={})",
                state.active_overlay_hash,
                bundled_meta.app_version
            );
            let abi = state.engine_abi.clone();
            let ver = state.engine_version.clone();
            let prof = sanitize_profile(&state.active_profile);
            let keep = vec![state.active_overlay_hash.clone()];
            let _ = sweep_layered_runtimes(&runtimes_root, Some((&abi, &ver, &prof)), &keep);
        }
        Ok((runtimes_root, Some(state)))
    })
    .await
    .map_err(|error| RuntimeError::Message(error.to_string()))??;

    let Some(mut state) = state_opt else {
        return Ok(());
    };

    let LayeredManifestFetch::Found(manifest_url, manifest) =
        fetch_layered_manifest(app, store, true).await?
    else {
        return Ok(());
    };
    let engine_update = detect_available_engine_update(&state, &manifest);
    if let Some(ref info) = engine_update {
        log::info!(
            "mini-backend-runtime: newer engine available for {}: {}-{} -> {}-{}",
            info.profile,
            info.installed_engine_abi,
            info.installed_engine_version,
            info.available_engine_abi,
            info.available_engine_version
        );
    }
    let _ = patch_runtime_state(
        app,
        store,
        MiniBackendRuntimePatch {
            engine_update: Some(engine_update),
            ..Default::default()
        },
    );

    let active_overlay_dir = overlay_install_dir(&runtimes_root, &state.active_overlay_hash)?;
    if parse_semver_loose(&manifest.overlay.app_version) > parse_semver_loose(&version)
        || !should_apply_remote_overlay(&state, &manifest, &active_overlay_dir)
    {
        return Ok(());
    }
    let new_hash = ensure_remote_overlay_installed(
        app,
        store,
        &runtimes_root,
        &manifest_url,
        &manifest.overlay,
        &state.active_profile,
        None,
    )
    .await?;
    state.active_overlay_hash = new_hash.clone();
    state.overlay_app_version = manifest.overlay.app_version.clone();
    state.updated_at = now_millis();
    write_layered_state(&runtimes_root, &state)?;
    let bundled = read_bundled_overlay_metadata(app)?.map(|(metadata, _)| metadata.overlay_hash);
    let mut keep = vec![new_hash];
    if let Some(b) = bundled {
        keep.push(b);
    }
    let abi = state.engine_abi.clone();
    let ver = state.engine_version.clone();
    let prof = sanitize_profile(&state.active_profile);
    let _ = sweep_layered_runtimes(&runtimes_root, Some((&abi, &ver, &prof)), &keep);
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::{collections::HashMap, fs};

    use base64::Engine;

    use super::super::manifest::{
        LayeredArtifactPart, LayeredEngineProfileRecord, LayeredOverlayDescriptor,
    };
    use super::*;

    fn sample_state(
        profile: &str,
        abi: &str,
        version: &str,
        overlay_hash: &str,
    ) -> LayeredStateLedger {
        LayeredStateLedger {
            schema_version: 3,
            active_profile: profile.to_string(),
            engine_abi: abi.to_string(),
            engine_version: version.to_string(),
            python_entry: "python.exe".to_string(),
            active_overlay_hash: overlay_hash.to_string(),
            overlay_app_version: String::new(),
            requirements_sha256: None,
            updated_at: 100,
        }
    }

    fn sample_manifest(
        profile: &str,
        abi: &str,
        version: &str,
        overlay_hash: &str,
        overlay_app_version: &str,
    ) -> LayeredRuntimeManifest {
        let mut profiles = HashMap::new();
        profiles.insert(
            profile.to_string(),
            LayeredEngineProfileRecord {
                profile: profile.to_string(),
                engine_abi: abi.to_string(),
                engine_version: version.to_string(),
                platform: "win32".to_string(),
                arch: "x64".to_string(),
                python_entry: "python.exe".to_string(),
                requirements_sha256: None,
                parts: vec![LayeredArtifactPart {
                    file: "part1.tar.zst".to_string(),
                    url: "https://example.com/part1.tar.zst".to_string(),
                    sha256: "ab".repeat(32),
                    sha512: base64::engine::general_purpose::STANDARD.encode([0xcd_u8; 64]),
                    size: 1_000_000,
                }],
            },
        );
        LayeredRuntimeManifest {
            schema_version: 3,
            engine_abi: abi.to_string(),
            engine_version: version.to_string(),
            generated_at: "2026-12-02T00:00:00Z".to_string(),
            platform: "win32".to_string(),
            arch: "x64".to_string(),
            default_profile: profile.to_string(),
            overlay: LayeredOverlayDescriptor {
                overlay_hash: overlay_hash.to_string(),
                app_version: overlay_app_version.to_string(),
                file: format!("koma-backend-overlay-{overlay_hash}.tar.zst"),
                url: format!("https://example.com/koma-backend-overlay-{overlay_hash}.tar.zst"),
                sha256: "ab".repeat(32),
                sha512: base64::engine::general_purpose::STANDARD.encode([0xcd_u8; 64]),
                size: 500_000,
                entry: "app.py".to_string(),
                required_files: Vec::new(),
                requirements_sha256: None,
            },
            profiles,
        }
    }

    #[test]
    fn detects_same_abi_engine_version_bump() {
        let state = sample_state("nvidia-cuda", "v1", "1.0.0", "ov150");
        let manifest = sample_manifest("nvidia-cuda", "v1", "1.1.0", "ov150", "1.5.0");
        let update = detect_available_engine_update(&state, &manifest).unwrap();
        assert_eq!(update.profile, "nvidia-cuda");
        assert_eq!(update.installed_engine_abi, "v1");
        assert_eq!(update.installed_engine_version, "1.0.0");
        assert_eq!(update.available_engine_abi, "v1");
        assert_eq!(update.available_engine_version, "1.1.0");
        assert_eq!(update.download_size_bytes, 1_500_000);
        assert!(!update.abi_breaking);
    }

    #[test]
    fn detects_abi_breaking_engine_bump() {
        let state = sample_state("nvidia-cuda", "v1", "1.0.0", "ov150");
        let manifest = sample_manifest("nvidia-cuda", "v2", "1.0.0", "ov200", "2.0.0");
        let update = detect_available_engine_update(&state, &manifest).unwrap();
        assert!(update.abi_breaking);
        assert_eq!(update.available_engine_abi, "v2");
    }

    #[test]
    fn ignores_same_or_older_or_missing_engine() {
        let state = sample_state("nvidia-cuda", "v1", "1.1.0", "ov150");
        assert!(
            detect_available_engine_update(
                &state,
                &sample_manifest("nvidia-cuda", "v1", "1.1.0", "ov150", "1.5.0"),
            )
            .is_none()
        );
        assert!(
            detect_available_engine_update(
                &state,
                &sample_manifest("nvidia-cuda", "v1", "1.0.0", "ov150", "1.5.0"),
            )
            .is_none()
        );
        let v2_state = sample_state("nvidia-cuda", "v2", "1.0.0", "ov200");
        assert!(
            detect_available_engine_update(
                &v2_state,
                &sample_manifest("nvidia-cuda", "v1", "9.0.0", "ov150", "1.5.0"),
            )
            .is_none()
        );
        assert!(
            detect_available_engine_update(
                &state,
                &sample_manifest("cpu", "v1", "2.0.0", "ov150", "1.5.0"),
            )
            .is_none()
        );
    }

    #[test]
    fn ota_uses_only_the_backend_paired_with_the_activated_ui() {
        use crate::runtime::layered::paired_update::{
            activate_for_ui, paired_metadata, stage_metadata, staged_metadata,
        };
        use crate::runtime::shared::{node_arch, node_platform};
        use crate::updater::release_manifest::BackendOverlayUpdateDescriptor;

        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let old = "1.9.2-beta.7";
        let new = "1.9.2-beta.8";
        let mut state = sample_state("cpu", "v1", "1.1.0", "ov7");
        state.overlay_app_version = old.to_string();
        let mut manifest = sample_manifest("cpu", "v1", "1.1.0", "ov8", new);
        manifest.platform = node_platform().to_owned();
        manifest.arch = node_arch().to_owned();
        let expected = BackendOverlayUpdateDescriptor {
            overlay_hash: manifest.overlay.overlay_hash.clone(),
            app_version: new.to_owned(),
            engine_abi: manifest.engine_abi.clone(),
            file: manifest.overlay.file.clone(),
            url: manifest.overlay.url.clone(),
            size: manifest.overlay.size,
            sha256: manifest.overlay.sha256.clone(),
            sha512: manifest.overlay.sha512.clone(),
        };
        let metadata = paired_metadata(new, &expected, &manifest).unwrap();
        assert!(paired_metadata(old, &expected, &manifest).is_err());
        let mut mismatched = expected.clone();
        mismatched.sha512 = base64::engine::general_purpose::STANDARD.encode([0xff_u8; 64]);
        assert!(paired_metadata(new, &mismatched, &manifest).is_err());
        manifest.overlay.sha256 = "ff".repeat(32);
        assert!(paired_metadata(new, &expected, &manifest).is_err());
        for (hash, version) in [("ov7", old), ("ov8", new)] {
            let dir = overlay_install_dir(root, hash).unwrap();
            fs::create_dir_all(dir.join("models/manifests")).unwrap();
            fs::write(dir.join("app.py"), "pass").unwrap();
            fs::write(
                dir.join("overlay-manifest.json"),
                serde_json::json!({"appVersion": version}).to_string(),
            )
            .unwrap();
            fs::write(
                dir.join("models/manifests/model-assets.json"),
                r#"{"models":{"ocr":{"languages":{"ko":true}}}}"#,
            )
            .unwrap();
        }
        stage_metadata(root, &metadata).unwrap();
        assert!(!activate_for_ui(root, &mut state, old).unwrap());
        assert_eq!(state.active_overlay_hash, "ov7");
        sweep_layered_runtimes(root, None, &["ov7".to_string()]).unwrap();
        assert!(activate_for_ui(root, &mut state, new).unwrap());
        assert_eq!(state.active_overlay_hash, "ov8");
        assert_eq!(
            read_layered_state(root)
                .unwrap()
                .unwrap()
                .overlay_app_version,
            new
        );
        assert!(staged_metadata(root).unwrap().is_none());
    }

    #[test]
    fn remote_overlay_guard_prevents_downgrade_and_allows_upgrade() {
        let temp = tempfile::tempdir().unwrap();
        let active_dir = overlay_install_dir(temp.path(), "ov160").unwrap();
        fs::create_dir_all(&active_dir).unwrap();
        fs::write(
            active_dir.join("overlay-manifest.json"),
            r#"{"appVersion":"1.6.0","engineAbi":"v1"}"#,
        )
        .unwrap();

        let state = sample_state("nvidia-cuda", "v1", "1.0.0", "ov160");
        let older_remote = sample_manifest("nvidia-cuda", "v1", "1.0.0", "ov150", "1.5.0");
        assert!(!should_apply_remote_overlay(
            &state,
            &older_remote,
            &active_dir
        ));

        let newer_remote = sample_manifest("nvidia-cuda", "v1", "1.0.0", "ov161", "1.6.1");
        assert!(should_apply_remote_overlay(
            &state,
            &newer_remote,
            &active_dir
        ));
    }
}
