pub(crate) mod engine_stage;
pub mod gc;
pub mod install;
pub mod manifest;
pub mod overlay;
pub(crate) mod paired_update;
pub mod reconcile;
pub mod tar_zst;

use std::path::{Path, PathBuf};

use tauri::{AppHandle, Runtime};

use crate::runtime::shared::RuntimeError;

use self::{
    engine_stage::{
        PythonPathPresence, PythonProbeConfig, inspect_python_executable_in_engine,
        probe_python_binary_raw,
    },
    manifest::{
        engine_install_dir, overlay_install_dir, read_layered_state, runtimes_root_dir,
        validate_safe_subpath, write_layered_state,
    },
    overlay::{ensure_bundled_overlay_seeded, is_overlay_dir_valid},
};

#[derive(Debug, Clone)]
pub struct ActiveLayeredRuntime {
    pub profile: String,
    pub engine_abi: String,
    pub engine_version: String,
    pub overlay_hash: String,
    pub python_bin: PathBuf,
    pub app_py: PathBuf,
    pub engine_dir: PathBuf,
    pub overlay_dir: PathBuf,
}

fn resolve_active_layered_runtime_core<FSeed>(
    runtimes_root: &Path,
    expected_profile: Option<&str>,
    seed_bundled_overlay: FSeed,
    probe_config: Option<&PythonProbeConfig>,
) -> Result<Option<ActiveLayeredRuntime>, RuntimeError>
where
    FSeed: FnOnce() -> Result<Option<String>, RuntimeError>,
{
    let Some(mut state) = read_layered_state(runtimes_root)? else {
        return Ok(None);
    };

    if let Some(profile) = expected_profile
        && !profile.eq_ignore_ascii_case("auto")
        && state.active_profile != profile
    {
        return Ok(None);
    }

    let engine_dir = engine_install_dir(
        runtimes_root,
        &state.engine_abi,
        &state.engine_version,
        &state.active_profile,
    )?;
    let profile = crate::runtime::profiles::normalize_profile_override(Some(
        state.active_profile.clone(),
    ));
    if profile == "auto" {
        return Ok(None);
    }
    let python_rel = validate_safe_subpath(&state.python_entry)?;
    let python_bin = match inspect_python_executable_in_engine(&engine_dir, &python_rel, true)? {
        PythonPathPresence::Present(path) => path,
        PythonPathPresence::Missing => return Ok(None),
    };
    if let Some(config) = probe_config {
        probe_python_binary_raw(&engine_dir, &python_bin, config, || false)?;
    }

    let mut overlay_dir = overlay_install_dir(runtimes_root, &state.active_overlay_hash)?;
    if !is_overlay_dir_valid(&overlay_dir, "app.py", &[]) {
        if let Some(seeded_hash) = seed_bundled_overlay()? {
            let seeded_dir = overlay_install_dir(runtimes_root, &seeded_hash)?;
            if is_overlay_dir_valid(&seeded_dir, "app.py", &[]) {
                state.active_overlay_hash = seeded_hash;
                if let Err(error) = write_layered_state(runtimes_root, &state) {
                    tracing::warn!(
                        runtimes_root = %runtimes_root.display(),
                        error = %error,
                        "failed to persist seeded bundled overlay hash in layered-state.json"
                    );
                }
                overlay_dir = seeded_dir;
            } else {
                return Ok(None);
            }
        } else {
            return Ok(None);
        }
    }

    let app_py = overlay_dir.join("app.py");
    if !app_py.is_file() {
        return Ok(None);
    }

    Ok(Some(ActiveLayeredRuntime {
        profile,
        engine_abi: state.engine_abi,
        engine_version: state.engine_version,
        overlay_hash: state.active_overlay_hash,
        python_bin,
        app_py,
        engine_dir,
        overlay_dir,
    }))
}

pub(crate) fn resolve_active_layered_runtime_in<FSeed>(
    runtimes_root: &Path,
    expected_profile: Option<&str>,
    seed_bundled_overlay: FSeed,
    probe_config: &PythonProbeConfig,
) -> Result<Option<ActiveLayeredRuntime>, RuntimeError>
where
    FSeed: FnOnce() -> Result<Option<String>, RuntimeError>,
{
    resolve_active_layered_runtime_core(
        runtimes_root,
        expected_profile,
        seed_bundled_overlay,
        Some(probe_config),
    )
}

/// Fast metadata-only resolution (no subprocess probe, no overlay extraction).
/// Used on post-cancellation rollback so cancelling an install returns
/// immediately without spawning a 15-second probe.
pub(crate) fn resolve_active_layered_runtime_without_probe_in(
    runtimes_root: &Path,
    expected_profile: Option<&str>,
) -> Result<Option<ActiveLayeredRuntime>, RuntimeError> {
    resolve_active_layered_runtime_core(runtimes_root, expected_profile, || Ok(None), None)
}

pub(crate) fn resolve_active_layered_runtime_without_probe<R: Runtime>(
    app: &AppHandle<R>,
    expected_profile: Option<&str>,
) -> Result<Option<ActiveLayeredRuntime>, RuntimeError> {
    let runtimes_root = runtimes_root_dir(app)?;
    resolve_active_layered_runtime_without_probe_in(&runtimes_root, expected_profile)
}

pub fn resolve_active_layered_runtime<R: Runtime>(
    app: &AppHandle<R>,
    expected_profile: Option<&str>,
) -> Result<Option<ActiveLayeredRuntime>, RuntimeError> {
    let runtimes_root = runtimes_root_dir(app)?;
    resolve_active_layered_runtime_in(
        &runtimes_root,
        expected_profile,
        || ensure_bundled_overlay_seeded(app, &runtimes_root),
        &PythonProbeConfig::default(),
    )
}
