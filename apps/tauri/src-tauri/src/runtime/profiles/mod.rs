use std::{
    collections::HashSet,
    env, fs,
    path::{Path, PathBuf},
    time::Duration,
};

use tauri::{AppHandle, Manager, Runtime, State, ipc::JavaScriptChannelId};

use crate::commands::desktop::build_runtime_config;

use super::launch_manifest::resolve_spawnable_runtime_binary;
pub(super) use super::shared::types;

mod archive;
mod install;
mod selection;

#[cfg(test)]
mod tests;

pub(crate) use install::ensure_startup_runtime;
use install::{install_recommended_runtime, install_runtime_profile, list_runtime_artifacts};

use archive::extract_runtime_archive;
use super::shared::{
    ensure_runtime_disk_space, estimate_runtime_install_required_bytes, is_retryable_status,
    node_arch, node_platform, resolve_artifacts_url, sha512_base64_file, write_runtime_selection,
};
pub use super::shared::patch_runtime_state;
use selection::{
    GENERIC_FALLBACK_REASON, ensure_manifest_schema_v2, format_runtime_status_message,
    is_manifest_for_current_platform, list_artifact_options, patch_resolving_profile,
    resolve_manifest_url, resolve_recommended_profile, resolve_startup_profile,
    runtime_install_dir, sanitize_runtime_fallback_reason,
};
pub use selection::{
    ResolvedSelectedRuntimeBinary, normalize_profile_override, resolve_runtime_profile,
    resolve_selected_runtime_binary, resolve_selected_runtime_binary_path,
};
use types::{MiniBackendRuntimeArtifactManifest, MiniBackendRuntimeInstallResult};
#[cfg(test)]
pub(crate) use types::apply_patch;
use types::{
    MiniBackendRuntimeArtifactOption, MiniBackendRuntimeSelection, RUNTIME_DOWNLOAD_DIR,
    RUNTIME_DOWNLOAD_RETRY_COUNT, install_result,
};
pub use types::{
    MiniBackendRuntimePatch, MiniBackendRuntimeState, MiniBackendRuntimeStore, RuntimeError,
};

#[tauri::command(rename = "desktop:list-mini-backend-runtime-artifacts")]
pub async fn list_mini_backend_runtime_artifacts<R: Runtime>(
    app: AppHandle<R>,
    store: State<'_, MiniBackendRuntimeStore>,
) -> Result<Vec<MiniBackendRuntimeArtifactOption>, RuntimeError> {
    list_runtime_artifacts(&app, &store).await
}

#[tauri::command(rename = "desktop:install-recommended-mini-backend-runtime")]
pub async fn install_recommended_mini_backend_runtime<R: Runtime>(
    app: AppHandle<R>,
    store: State<'_, MiniBackendRuntimeStore>,
    on_progress: Option<JavaScriptChannelId>,
) -> Result<MiniBackendRuntimeInstallResult, RuntimeError> {
    let channel = on_progress.and_then(|id| {
        app.get_webview_window("main").map(|webview_window| {
            id.channel_on::<_, MiniBackendRuntimeState>(webview_window.as_ref().clone())
        })
    });
    let Some(_guard) = store.try_begin_install(channel) else {
        return Ok(MiniBackendRuntimeInstallResult {
            ok: false,
            profile: "auto".to_string(),
            reason: Some("runtime_manual_install_in_progress".to_string()),
        });
    };

    install_recommended_runtime(&app, &store).await
}

#[tauri::command(rename = "desktop:install-mini-backend-runtime-profile")]
pub async fn install_mini_backend_runtime_profile<R: Runtime>(
    app: AppHandle<R>,
    store: State<'_, MiniBackendRuntimeStore>,
    profile: String,
    on_progress: Option<JavaScriptChannelId>,
) -> Result<MiniBackendRuntimeInstallResult, RuntimeError> {
    let channel = on_progress.and_then(|id| {
        app.get_webview_window("main").map(|webview_window| {
            id.channel_on::<_, MiniBackendRuntimeState>(webview_window.as_ref().clone())
        })
    });
    let Some(_guard) = store.try_begin_install(channel) else {
        return Ok(MiniBackendRuntimeInstallResult {
            ok: false,
            profile,
            reason: Some("runtime_manual_install_in_progress".to_string()),
        });
    };

    install_runtime_profile(&app, &store, &profile).await
}

#[tauri::command(rename = "desktop:runtime:cancel-install")]
pub fn cancel_mini_backend_runtime_install(store: State<'_, MiniBackendRuntimeStore>) -> bool {
    store.request_cancel()
}

pub fn snapshot_runtime_state<R: Runtime>(
    app: &AppHandle<R>,
    store: &MiniBackendRuntimeStore,
) -> Result<MiniBackendRuntimeState, RuntimeError> {
    refresh_runtime_context(app, store)?;
    let guard = store
        .state
        .lock()
        .map_err(|_| RuntimeError::StatePoisoned)?;
    Ok(guard.clone())
}

pub(crate) fn build_runtime_patch_from_device_payload(
    current: &MiniBackendRuntimeState,
    payload: &serde_json::Value,
    forced_cpu_fallback: Option<&str>,
) -> MiniBackendRuntimePatch {
    let requested_from_payload = normalize_profile_override(
        payload
            .get("profile")
            .and_then(|value| value.as_str())
            .map(ToOwned::to_owned),
    );
    let active_from_payload = normalize_profile_override(
        payload
            .get("active_profile")
            .and_then(|value| value.as_str())
            .map(ToOwned::to_owned),
    );
    let has_gpu = payload.get("has_gpu").and_then(|value| value.as_bool());
    let torch_gpu_available = payload
        .get("torch_gpu_available")
        .and_then(|value| value.as_bool());
    let onnx_gpu_available = payload
        .get("onnx_gpu_available")
        .and_then(|value| value.as_bool());
    let provider = payload
        .get("provider")
        .and_then(|value| value.as_str())
        .map(str::trim);

    let active_profile = if active_from_payload != "auto" {
        active_from_payload
    } else if has_gpu == Some(false) {
        "cpu".to_string()
    } else if requested_from_payload == "nvidia-tensorrt"
        && has_gpu == Some(true)
        && provider == Some("CUDAExecutionProvider")
    {
        "nvidia-cuda".to_string()
    } else if requested_from_payload != "auto" {
        requested_from_payload.clone()
    } else {
        current.active_profile.clone()
    };

    let payload_reason = sanitize_runtime_fallback_reason(
        payload
            .get("fallback_reason")
            .and_then(|value| value.as_str()),
    );
    let supervisor_reason = sanitize_runtime_fallback_reason(forced_cpu_fallback);
    let effective_reason = if active_profile == "cpu" {
        payload_reason.or(supervisor_reason)
    } else {
        payload_reason
    };

    let requested_profile = if requested_from_payload != "auto"
        && (requested_from_payload != "cpu" || effective_reason.is_none())
    {
        requested_from_payload
    } else if current.requested_profile != "auto" && !current.requested_profile.is_empty() {
        current.requested_profile.clone()
    } else {
        active_profile.clone()
    };

    let gpu_downgraded_to_cpu = active_profile == "cpu"
        && requested_profile != "cpu"
        && requested_profile != "auto";
    let effective_reason = if gpu_downgraded_to_cpu {
        effective_reason.or_else(|| Some(GENERIC_FALLBACK_REASON.to_string()))
    } else {
        effective_reason
    };

    let is_partial_onnx_fallback = active_profile != "cpu"
        && has_gpu != Some(false)
        && ((torch_gpu_available == Some(true) && onnx_gpu_available == Some(false))
            || (torch_gpu_available.is_none()
                && onnx_gpu_available.is_none()
                && provider == Some("CPUExecutionProvider"))
            || (active_profile == "apple-mps"
                && effective_reason.as_deref() == Some("coreml_only_for_onnx")));
    let is_total_fallback =
        active_profile == "cpu" && (gpu_downgraded_to_cpu || effective_reason.is_some());
    let status_message = format_runtime_status_message(
        effective_reason.as_deref(),
        &active_profile,
        is_partial_onnx_fallback,
    );

    MiniBackendRuntimePatch {
        requested_profile: Some(requested_profile),
        active_profile: Some(active_profile),
        last_error: Some(effective_reason),
        gpu_name: Some(
            payload
                .get("name")
                .and_then(|value| value.as_str())
                .filter(|value| !value.trim().is_empty())
                .map(|value| value.trim().to_string()),
        ),
        vram_gb: Some(payload.get("vram_gb").and_then(|value| value.as_f64())),
        status: Some(if is_total_fallback {
            "fallback".to_string()
        } else {
            "ready".to_string()
        }),
        status_message: Some(status_message),
        ..Default::default()
    }
}

pub async fn sync_runtime_state_from_api_for_generation<R: Runtime>(
    app: &AppHandle<R>,
    store: &MiniBackendRuntimeStore,
    expected_generation: Option<u64>,
) -> Result<(), RuntimeError> {
    let config = build_runtime_config(app);
    let endpoint = format!("{}/device/info", config.local_api_url.trim_end_matches('/'));
    let response = crate::sidecar::mini_backend::with_local_api_session(
        app,
        reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(10))
            .build()?
            .get(endpoint),
    )
    .send()
    .await?;

    if !response.status().is_success() {
        return Err(RuntimeError::Message(format!(
            "device info request returned HTTP {}",
            response.status().as_u16()
        )));
    }

    let payload: serde_json::Value = response.json().await?;
    let sidecar_store = app.state::<crate::sidecar::recovery::MiniBackendSidecarStore>();
    if let Some(generation) = expected_generation
        && !sidecar_store.is_current_generation(generation)
    {
        return Ok(());
    }

    let current = snapshot_runtime_state(app, store)?;
    let forced_cpu_fallback = sidecar_store.forced_cpu_fallback();
    let patch =
        build_runtime_patch_from_device_payload(&current, &payload, forced_cpu_fallback.as_deref());

    if let Some(generation) = expected_generation
        && !sidecar_store.is_current_generation(generation)
    {
        return Ok(());
    }

    patch_runtime_state(app, store, patch)?;
    Ok(())
}

fn refresh_runtime_context<R: Runtime>(
    app: &AppHandle<R>,
    store: &MiniBackendRuntimeStore,
) -> Result<(), RuntimeError> {
    let runtime_artifacts_url = resolve_artifacts_url(app)?;
    let download_cache_dir = Some(
        env::temp_dir()
            .join(RUNTIME_DOWNLOAD_DIR)
            .to_string_lossy()
            .to_string(),
    );
    let mut guard = store
        .state
        .lock()
        .map_err(|_| RuntimeError::StatePoisoned)?;
    guard.runtime_artifacts_url = runtime_artifacts_url;
    guard.download_cache_dir = download_cache_dir;
    Ok(())
}

fn set_manual_install_blocked<R: Runtime>(
    app: &AppHandle<R>,
    store: &MiniBackendRuntimeStore,
    reason: &str,
    requested_profile: &str,
) -> Result<(), RuntimeError> {
    let snapshot = snapshot_runtime_state(app, store)?;
    let message = if reason == "cpu-not-required" {
        "This device does not need a downloadable GPU runtime profile."
    } else {
        "Manual runtime artifact install is only available in the packaged app."
    };
    patch_runtime_state(
        app,
        store,
        MiniBackendRuntimePatch {
            status: Some("ready".to_string()),
            status_message: Some(Some(message.to_string())),
            requested_profile: Some(requested_profile.to_string()),
            active_profile: Some(snapshot.active_profile),
            source: Some(snapshot.source),
            last_error: Some(None),
            attempt: Some(0),
            max_attempts: Some(0),
            progress: Some(None),
            ..Default::default()
        },
    )?;
    Ok(())
}
