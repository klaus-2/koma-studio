use std::{fs, io::ErrorKind, path::Path};

use tauri::{AppHandle, Manager, Runtime};

use crate::{
    runtime::shared::{MiniBackendRuntimeStore, RuntimeError, node_arch, node_platform},
    updater::release_manifest::BackendOverlayUpdateDescriptor,
};

use super::{
    install::{LayeredManifestFetch, ensure_remote_overlay_installed, fetch_layered_manifest_from},
    manifest::{
        LayeredRuntimeManifest, LayeredStateLedger, atomic_write_file_preserve,
        overlay_install_dir, read_layered_state, runtimes_root_dir,
    },
    overlay::{BundledOverlayMetadata, promote_bundled_overlay_if_newer},
    reconcile::should_apply_remote_overlay,
};

const STAGED_OVERLAY: &str = "staged-overlay.json";

pub(super) fn paired_metadata(
    target: &str,
    expected: &BackendOverlayUpdateDescriptor,
    manifest: &LayeredRuntimeManifest,
) -> Result<BundledOverlayMetadata, RuntimeError> {
    let overlay = &manifest.overlay;
    if manifest.platform != node_platform()
        || manifest.arch != node_arch()
        || manifest.engine_abi != expected.engine_abi
        || expected.app_version != target
        || overlay.app_version != target
        || overlay.overlay_hash != expected.overlay_hash
        || overlay.sha256 != expected.sha256
        || (!expected.sha512.is_empty() && overlay.sha512 != expected.sha512)
        || overlay.size != expected.size
        || overlay.file != expected.file
        || overlay.url != expected.url
    {
        return Err(RuntimeError::Integrity(format!(
            "The signed runtime and desktop manifests disagree for {target}. Check for updates again."
        )));
    }
    Ok(BundledOverlayMetadata {
        schema_version: manifest.schema_version,
        app_version: target.to_owned(),
        engine_abi: manifest.engine_abi.clone(),
        overlay_hash: overlay.overlay_hash.clone(),
        requirements_sha256: overlay.requirements_sha256.clone(),
        entry: overlay.entry.clone(),
        required_files: overlay.required_files.clone(),
        file: overlay.file.clone(),
        sha256: overlay.sha256.clone(),
        size: overlay.size,
        content_sha256: String::new(),
    })
}

pub(crate) async fn stage_for_ui<R: Runtime>(
    app: &AppHandle<R>,
    release_url: &str,
    target: &str,
    expected: Option<&BackendOverlayUpdateDescriptor>,
) -> Result<bool, RuntimeError> {
    let Some(expected) = expected else {
        return Ok(false);
    };
    let root = runtimes_root_dir(app)?;
    let store = app.state::<MiniBackendRuntimeStore>();
    let _guard = store.try_begin_install(None).ok_or_else(|| {
        RuntimeError::Message("A runtime installation is already in progress.".to_string())
    })?;
    let Some(state) = read_layered_state(&root)? else {
        return Ok(true);
    };
    if expected.overlay_hash == state.active_overlay_hash && expected.engine_abi == state.engine_abi
    {
        return Ok(false);
    }
    let base = url::Url::parse(release_url)?.join("./")?;
    let LayeredManifestFetch::Found(url, manifest) =
        fetch_layered_manifest_from(app, &store, Some(base.as_str()), true).await?
    else {
        return Err(RuntimeError::Message(format!(
            "The signed runtime manifest for {target} is unavailable. Check for updates again."
        )));
    };
    let metadata = paired_metadata(target, expected, &manifest)?;
    let active = overlay_install_dir(&root, &state.active_overlay_hash)?;
    if !should_apply_remote_overlay(&state, &manifest, &active) {
        return Err(RuntimeError::Integrity(format!(
            "The installed runtime is incompatible with the backend for {target}."
        )));
    }
    ensure_remote_overlay_installed(
        app,
        &store,
        &root,
        &url,
        &manifest.overlay,
        &state.active_profile,
        None,
    )
    .await?;
    stage_metadata(&root, &metadata)?;
    Ok(true)
}

pub(super) fn stage_metadata(
    root: &Path,
    metadata: &BundledOverlayMetadata,
) -> Result<(), RuntimeError> {
    let temp = root.join("staged-overlay.json.tmp");
    fs::write(&temp, serde_json::to_vec(metadata)?)?;
    atomic_write_file_preserve(&temp, &root.join(STAGED_OVERLAY))?;
    Ok(())
}

pub(super) fn staged_metadata(root: &Path) -> Result<Option<BundledOverlayMetadata>, RuntimeError> {
    match fs::read(root.join(STAGED_OVERLAY)) {
        Ok(bytes) => Ok(Some(serde_json::from_slice(&bytes)?)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

pub(super) fn activate_for_ui(
    root: &Path,
    state: &mut LayeredStateLedger,
    active_version: &str,
) -> Result<bool, RuntimeError> {
    let Some(metadata) = staged_metadata(root)? else {
        return Ok(false);
    };
    if metadata.app_version != active_version {
        return Ok(false);
    }
    let activated = promote_bundled_overlay_if_newer(root, state, &metadata)?;
    if activated || state.active_overlay_hash == metadata.overlay_hash {
        if let Err(error) = fs::remove_file(root.join(STAGED_OVERLAY)) {
            log::warn!("Could not clear staged backend marker: {error}");
        }
    } else {
        log::warn!("Staged backend for {active_version} is unavailable or incompatible");
    }
    Ok(activated)
}
