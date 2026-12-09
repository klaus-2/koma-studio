use std::{
    env,
    fs::{self, File},
    io::Read,
    path::{Component, Path, PathBuf},
    time::Duration,
};

use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use sha2::{Digest, Sha512};
use tauri::{AppHandle, Emitter, Manager, Runtime};

use crate::commands::desktop::build_runtime_config;

pub(crate) mod types;

pub(crate) use types::{
    MIN_RUNTIME_INSTALL_REQUIRED_BYTES, MiniBackendEngineUpdateInfo,
    MiniBackendRuntimeArtifactOption, MiniBackendRuntimePatch, MiniBackendRuntimeProgress,
    MiniBackendRuntimeSelection, MiniBackendRuntimeState, MiniBackendRuntimeStore,
    RUNTIME_DOWNLOAD_DIR, RUNTIME_DOWNLOAD_RETRY_COUNT, RUNTIME_EVENT_CHANNEL,
    RUNTIME_RETRYABLE_HTTP_STATUSES, RUNTIME_SELECTION_FILE_NAME, RuntimeError, apply_patch,
    now_millis,
};

pub fn patch_runtime_state<R: Runtime>(
    app: &AppHandle<R>,
    store: &MiniBackendRuntimeStore,
    patch: MiniBackendRuntimePatch,
) -> Result<MiniBackendRuntimeState, RuntimeError> {
    let snapshot = {
        let mut guard = store
            .state
            .lock()
            .map_err(|_| RuntimeError::StatePoisoned)?;
        apply_patch(&mut guard, patch);
        guard.updated_at = Some(now_millis());
        guard.clone()
    };
    let channel = store
        .progress_channel
        .lock()
        .ok()
        .and_then(|guard| guard.clone());
    if let Some(channel) = channel
        && let Err(error) = channel.send(snapshot.clone())
    {
        tracing::warn!(
            error = %error,
            "runtime install progress receiver disconnected"
        );
    }
    let _ = app.emit_to("main", RUNTIME_EVENT_CHANNEL, snapshot.clone());
    Ok(snapshot)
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

pub fn sanitize_profile(profile: &str) -> String {
    profile
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '-' {
                ch.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect()
}

pub fn node_platform() -> &'static str {
    match env::consts::OS {
        "windows" => "win32",
        "macos" => "darwin",
        other => other,
    }
}

pub fn node_arch() -> &'static str {
    match env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    }
}

pub(crate) fn artifact_profile_order(platform: &str, include_tensorrt: bool) -> Vec<&'static str> {
    match platform {
        "win32" => {
            let mut profiles = vec![
                "cpu",
                "nvidia-cuda",
                "nvidia-cuda-legacy",
                "intel-openvino",
                "windows-directml",
            ];
            if include_tensorrt {
                profiles.push("nvidia-tensorrt");
            }
            profiles
        }
        "linux" => {
            let mut profiles = vec!["cpu", "nvidia-cuda", "amd-rocm", "intel-openvino"];
            if include_tensorrt {
                profiles.push("nvidia-tensorrt");
            }
            profiles
        }
        "darwin" => vec!["cpu", "apple-mps"],
        _ => vec!["cpu"],
    }
}

pub(crate) fn runtime_selection_path<R: Runtime>(
    app: &AppHandle<R>,
) -> Result<PathBuf, RuntimeError> {
    Ok(app.path().app_data_dir()?.join(RUNTIME_SELECTION_FILE_NAME))
}

pub(crate) fn write_runtime_selection<R: Runtime>(
    app: &AppHandle<R>,
    selection: &MiniBackendRuntimeSelection,
) -> Result<(), RuntimeError> {
    let file_path = runtime_selection_path(app)?;
    if let Some(parent) = file_path.parent() {
        fs::create_dir_all(parent)?;
    }
    let raw = serde_json::to_string_pretty(selection)?;
    fs::write(file_path, format!("{raw}\n"))?;
    Ok(())
}

pub(crate) fn resolve_artifacts_url<R: Runtime>(
    app: &AppHandle<R>,
) -> Result<Option<String>, RuntimeError> {
    Ok(Some(build_runtime_config(app).runtime_artifacts_url))
}

pub(crate) fn progress_snapshot(
    transferred_bytes: u64,
    total_bytes: u64,
    speed_bytes_per_second: f64,
) -> MiniBackendRuntimeProgress {
    let resolved_total = total_bytes.max(transferred_bytes);
    MiniBackendRuntimeProgress {
        transferred_bytes,
        total_bytes: resolved_total,
        percent: if resolved_total > 0 {
            ((transferred_bytes as f64 / resolved_total as f64) * 100.0).clamp(0.0, 100.0)
        } else {
            0.0
        },
        speed_bytes_per_second,
    }
}

pub(crate) fn existing_download_bytes(
    output_path: &Path,
    expected_total_bytes: u64,
) -> Result<u64, RuntimeError> {
    if !output_path.exists() {
        return Ok(0);
    }
    let size = output_path.metadata()?.len();
    if expected_total_bytes > 0 && size >= expected_total_bytes {
        fs::remove_file(output_path)?;
        return Ok(0);
    }
    Ok(size)
}

pub(crate) fn ensure_runtime_disk_space(
    targets: &[&Path],
    required_bytes: u64,
) -> Result<(), RuntimeError> {
    for target in targets {
        let stat_path = existing_ancestor(target).ok_or_else(|| {
            RuntimeError::Message(format!(
                "Could not resolve the disk for {}.",
                target.display()
            ))
        })?;
        let free = fs2::available_space(&stat_path)?;
        if free < required_bytes {
            return Err(RuntimeError::Message(format!(
                "Insufficient disk space for the runtime. Required: {:.1} GB | Available: {:.1} GB.",
                required_bytes as f64 / 1024_f64.powi(3),
                free as f64 / 1024_f64.powi(3)
            )));
        }
    }
    Ok(())
}

pub(crate) fn estimate_runtime_install_required_bytes(archive_bytes: u64) -> u64 {
    MIN_RUNTIME_INSTALL_REQUIRED_BYTES.max(archive_bytes.saturating_mul(3))
}

fn existing_ancestor(path: &Path) -> Option<PathBuf> {
    let mut current = path.parent()?.to_path_buf();
    loop {
        if current.exists() {
            return Some(current);
        }
        let parent = current.parent()?.to_path_buf();
        if parent == current {
            return None;
        }
        current = parent;
    }
}

pub(crate) fn sha512_base64_file(path: &Path) -> Result<String, RuntimeError> {
    let mut file = File::open(path)?;
    let mut hasher = Sha512::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(BASE64.encode(hasher.finalize()))
}

pub(crate) fn resolve_runtime_transfer_timeout(expected_total_bytes: u64) -> Duration {
    if expected_total_bytes == 0 {
        return Duration::from_secs(2 * 60 * 60);
    }
    let transfer_seconds = expected_total_bytes.div_ceil(1024 * 1024);
    Duration::from_secs((transfer_seconds + 5 * 60).clamp(30 * 60, 8 * 60 * 60))
}

pub(crate) fn is_retryable_status(status: u16) -> bool {
    RUNTIME_RETRYABLE_HTTP_STATUSES.contains(&status)
}

pub(crate) fn is_retryable_error(error: &RuntimeError) -> bool {
    match error {
        RuntimeError::Integrity(_) => false,
        RuntimeError::Io(_) => false,
        RuntimeError::Http(_) => true,
        RuntimeError::Message(message) => is_retryable_message(message),
        _ => false,
    }
}

fn is_retryable_message(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    RUNTIME_RETRYABLE_HTTP_STATUSES
        .iter()
        .any(|status| lower.contains(&format!("http {status}")))
}
