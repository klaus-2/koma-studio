use std::{
    collections::{HashMap, HashSet},
    env, fs,
    path::PathBuf,
};

use tauri::{AppHandle, Manager, Runtime};

use crate::runtime::gpu::{
    GpuAdapter, collect_gpu_adapters, descriptor_for_adapter, is_amd_vendor, is_intel_vendor,
    is_legacy_nvidia_descriptor, is_nvidia_vendor, platform_key,
};
use crate::runtime::launch_manifest::resolve_spawnable_runtime_binary;
use crate::runtime::manifest_trust::validate_manifest_relative_path;
use crate::runtime::shared::{
    artifact_profile_order, resolve_artifacts_url, runtime_selection_path, validate_safe_subpath,
};
pub use crate::runtime::shared::{node_arch, node_platform, sanitize_profile};

use super::patch_runtime_state;
use super::types::{
    MiniBackendRuntimeArtifactManifest, MiniBackendRuntimeArtifactOption, MiniBackendRuntimePatch,
    MiniBackendRuntimeSelection, MiniBackendRuntimeStore, PROFILES, RuntimeError,
};

pub fn resolve_runtime_profile<R: Runtime>(
    app: &AppHandle<R>,
    store: &MiniBackendRuntimeStore,
    silent: bool,
    ignore_manual_selection: bool,
) -> Result<String, RuntimeError> {
    let env_override =
        normalize_profile_override(env::var("MINI_BACKEND_ACCELERATION_PROFILE").ok());
    let selection = if ignore_manual_selection {
        None
    } else {
        read_runtime_selection(app)
            .ok()
            .flatten()
            .map(|value| value.profile)
    };
    let override_profile = if env_override != "auto" {
        Some(env_override)
    } else {
        selection
    };
    let profile = resolve_acceleration_profile(
        platform_key(),
        env::consts::ARCH,
        override_profile.as_deref(),
        &collect_gpu_adapters(),
    );

    if !silent {
        patch_resolving_profile(app, store, &profile);
    }

    Ok(profile)
}

/// Announces the profile being resolved so the UI shows the profile that will
/// actually be installed.
pub(super) fn patch_resolving_profile<R: Runtime>(
    app: &AppHandle<R>,
    store: &MiniBackendRuntimeStore,
    profile: &str,
) {
    let _ = patch_runtime_state(
        app,
        store,
        MiniBackendRuntimePatch {
            status: Some("resolving".to_string()),
            status_message: Some(Some(
                "Detecting the best local runtime profile.".to_string(),
            )),
            requested_profile: Some(profile.to_string()),
            attempt: Some(0),
            max_attempts: Some(0),
            progress: Some(None),
            ..Default::default()
        },
    );
}

pub fn read_runtime_selection<R: Runtime>(
    app: &AppHandle<R>,
) -> Result<Option<MiniBackendRuntimeSelection>, RuntimeError> {
    let file_path = runtime_selection_path(app)?;
    if !file_path.exists() {
        return Ok(None);
    }
    let raw = fs::read_to_string(&file_path)?;
    let parsed: MiniBackendRuntimeSelection = serde_json::from_str(&raw)?;
    if normalize_profile_override(Some(parsed.profile.clone())) == "auto"
        || parsed.version.trim().is_empty()
        || parsed.entry.trim().is_empty()
    {
        return Ok(None);
    }
    Ok(Some(parsed))
}

#[derive(Debug, Clone)]
pub struct ResolvedSelectedRuntimeBinary {
    pub program: PathBuf,
    pub profile: String,
}

pub fn resolve_selected_runtime_binary<R: Runtime>(
    app: &AppHandle<R>,
) -> Result<Option<ResolvedSelectedRuntimeBinary>, RuntimeError> {
    let Some(selection) = read_runtime_selection(app)? else {
        return Ok(None);
    };
    validate_safe_subpath(&selection.entry)?;
    let install_dir = runtime_install_dir(app, &selection.version, &selection.profile)?;
    Ok(resolve_spawnable_runtime_binary(
        &install_dir,
        &selection.profile,
        &selection.entry,
    )
    .map(|program| ResolvedSelectedRuntimeBinary {
        program,
        profile: selection.profile,
    }))
}

pub fn resolve_selected_runtime_binary_path<R: Runtime>(
    app: &AppHandle<R>,
) -> Result<Option<PathBuf>, RuntimeError> {
    Ok(resolve_selected_runtime_binary(app)?.map(|resolved| resolved.program))
}

pub fn runtime_install_dir<R: Runtime>(
    app: &AppHandle<R>,
    version: &str,
    profile: &str,
) -> Result<PathBuf, RuntimeError> {
    validate_manifest_relative_path(version)?;
    validate_manifest_relative_path(profile)?;
    Ok(app
        .path()
        .app_data_dir()?
        .join("mini-backend-runtimes")
        .join(version)
        .join(sanitize_profile(profile)))
}

pub fn normalize_profile_override(value: Option<String>) -> String {
    let normalized = value.unwrap_or_default().trim().to_ascii_lowercase();
    if PROFILES.contains(&normalized.as_str()) {
        normalized
    } else {
        "auto".to_string()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum ProfilePreference {
    ModernNvidia,
    LegacyNvidia,
    AmdRocm,
    Intel,
    Alternate,
    Cpu,
}

fn profile_preference(profile: &str) -> ProfilePreference {
    match profile {
        "nvidia-cuda" => ProfilePreference::ModernNvidia,
        "nvidia-cuda-legacy" => ProfilePreference::LegacyNvidia,
        "amd-rocm" => ProfilePreference::AmdRocm,
        "intel-openvino" => ProfilePreference::Intel,
        "windows-directml" => ProfilePreference::Alternate,
        _ => ProfilePreference::Cpu,
    }
}

fn adapter_candidates(platform: &str, adapter: &GpuAdapter) -> Vec<&'static str> {
    let descriptor = descriptor_for_adapter(adapter);
    let mut candidates = Vec::new();
    let nvidia = is_nvidia_vendor(&descriptor);
    let intel = is_intel_vendor(&descriptor);
    let amd = is_amd_vendor(&descriptor);
    let legacy = platform == "win32" && is_legacy_nvidia_descriptor(&descriptor);
    if nvidia {
        candidates.push(if legacy {
            "nvidia-cuda-legacy"
        } else {
            "nvidia-cuda"
        });
    }
    if platform == "win32" && amd && !intel {
        candidates.push("windows-directml");
    }
    if platform == "linux" && amd {
        // Until an AMD Linux engine is qualified and published, this candidate
        // is filtered by the manifest intersection in `recommended_profile`.
        candidates.push("amd-rocm");
    }
    if intel {
        candidates.push("intel-openvino");
    }
    candidates
}

/// Rank physical candidates before projecting them onto unique engine profiles.
pub fn compatible_profiles(
    platform: &str,
    arch: &str,
    gpu_adapters: &[GpuAdapter],
) -> Vec<&'static str> {
    // Apple Silicon has no DXGI or DRM inventory.
    if platform == "darwin" && arch == "aarch64" {
        return vec!["apple-mps", "cpu"];
    }
    let candidates = ranked_gpu_candidates(platform, gpu_adapters);
    let mut profiles: Vec<_> = candidates.into_iter().map(|(_, profile)| profile).collect();
    profiles.dedup();
    profiles.push("cpu");
    profiles
}

pub(super) fn ranked_gpu_candidates<'a>(
    platform: &str,
    gpu_adapters: &'a [GpuAdapter],
) -> Vec<(&'a GpuAdapter, &'static str)> {
    let mut candidates = Vec::new();
    let adapters = collect_gpu_adapters_for_selection(platform, gpu_adapters);
    for adapter in adapters {
        for profile in adapter_candidates(platform, adapter) {
            candidates.push((adapter, profile));
        }
    }
    candidates.sort_by_key(|(adapter, profile)| {
        (
            profile_preference(profile),
            std::cmp::Reverse(adapter.dedicated_memory_bytes),
            adapter.enumeration_index,
        )
    });
    candidates
}

/// Adapters in deterministic enumeration order. DRM entries for the same
/// physical device are collapsed before selection; DXGI software adapters are
/// already filtered at the source while original indices remain intact.
fn collect_gpu_adapters_for_selection<'a>(
    platform: &str,
    gpu_adapters: &'a [GpuAdapter],
) -> Vec<&'a GpuAdapter> {
    let mut adapters = gpu_adapters.iter().collect::<Vec<_>>();
    adapters.sort_by(|left, right| {
        left.enumeration_index
            .cmp(&right.enumeration_index)
            .then_with(|| left.name.cmp(&right.name))
    });
    if platform == "linux" {
        let mut seen_devices = HashSet::new();
        adapters.retain(|adapter| {
            seen_devices.insert(
                adapter
                    .device_identity
                    .clone()
                    .unwrap_or_else(|| format!("index:{}", adapter.enumeration_index)),
            )
        });
    }
    adapters
}

/// The automatic recommendation: the most preferred compatible profile that the
/// validated manifest actually publishes. `None` when nothing safe is published.
pub fn recommended_profile(
    platform: &str,
    arch: &str,
    gpu_adapters: &[GpuAdapter],
    published_profiles: &HashSet<String>,
) -> Option<String> {
    compatible_profiles(platform, arch, gpu_adapters)
        .into_iter()
        .find(|candidate| published_profiles.contains(*candidate))
        .map(str::to_string)
}

/// Profile to install for the automatic flows (artifact listing, recommended
/// install). A valid environment override wins when the manifest publishes it;
/// the saved selection is deliberately not consulted here.
pub fn resolve_recommended_profile(published_profiles: &HashSet<String>) -> Option<String> {
    resolve_published_profile(published_profiles, None)
}

/// Profile to install on first boot. The saved selection is respected while the
/// manifest still publishes it; otherwise the automatic recommendation applies.
pub fn resolve_startup_profile<R: Runtime>(
    app: &AppHandle<R>,
    published_profiles: &HashSet<String>,
) -> Option<String> {
    let saved = read_runtime_selection(app)
        .ok()
        .flatten()
        .map(|value| value.profile);
    resolve_published_profile(published_profiles, saved)
}

fn resolve_published_profile(published: &HashSet<String>, saved: Option<String>) -> Option<String> {
    preferred_published_profile(
        published,
        env::var("MINI_BACKEND_ACCELERATION_PROFILE").ok(),
        saved,
        || recommended_profile(platform_key(), env::consts::ARCH, &collect_gpu_adapters(), published),
    )
}

pub(super) fn preferred_published_profile(
    published: &HashSet<String>,
    env_override: Option<String>,
    saved: Option<String>,
    automatic: impl FnOnce() -> Option<String>,
) -> Option<String> {
    [env_override, saved]
        .into_iter()
        .flatten()
        .map(|profile| normalize_profile_override(Some(profile)))
        .find(|profile| profile != "auto" && published.contains(profile))
        .or_else(automatic)
}

pub fn resolve_acceleration_profile(
    platform: &str,
    arch: &str,
    override_profile: Option<&str>,
    gpu_adapters: &[GpuAdapter],
) -> String {
    if let Some(profile) = override_profile {
        let normalized = normalize_profile_override(Some(profile.to_string()));
        if normalized != "auto" {
            return normalized;
        }
    }
    compatible_profiles(platform, arch, gpu_adapters)
        .into_iter()
        .next()
        .unwrap_or("cpu")
        .to_string()
}

pub(super) fn resolve_manifest_url<R: Runtime>(
    app: &AppHandle<R>,
) -> Result<Option<String>, RuntimeError> {
    Ok(resolve_manifest_url_from_base(
        resolve_artifacts_url(app)?.as_deref(),
    ))
}

fn resolve_manifest_url_from_base(raw_url: Option<&str>) -> Option<String> {
    resolve_manifest_url_for_platform(raw_url, node_platform(), node_arch())
}

fn runtime_manifest_file_name(platform: &str, arch: &str) -> String {
    format!("mini-backend-latest-{platform}-{arch}.json")
}

pub fn is_manifest_for_current_platform(manifest: &MiniBackendRuntimeArtifactManifest) -> bool {
    manifest.platform == node_platform() && manifest.arch == node_arch()
}

pub fn ensure_manifest_schema_v2(
    manifest: &MiniBackendRuntimeArtifactManifest,
) -> Result<(), RuntimeError> {
    if manifest.schema_version != 2 {
        return Err(RuntimeError::Integrity(format!(
            "unsupported runtime manifest schemaVersion {}",
            manifest.schema_version
        )));
    }
    for (profile_name, record) in &manifest.profiles {
        if profile_name != &record.profile
            || record.platform != manifest.platform
            || record.arch != manifest.arch
        {
            return Err(RuntimeError::Integrity(format!(
                "Runtime profile {profile_name} does not match its manifest target"
            )));
        }
        if record.parts.is_empty() {
            return Err(RuntimeError::Integrity(format!(
                "runtime profile {profile_name} has no artifact parts"
            )));
        }
        for part in &record.parts {
            crate::runtime::manifest_trust::validate_manifest_relative_path(&part.file)?;
            crate::runtime::manifest_trust::validate_sha512_base64(
                &part.sha512,
                &format!("runtime part {}", part.file),
            )?;
        }
    }
    Ok(())
}

pub(super) fn resolve_manifest_url_for_platform(
    raw_url: Option<&str>,
    platform: &str,
    arch: &str,
) -> Option<String> {
    let trimmed = raw_url?.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.to_ascii_lowercase().ends_with(".json") {
        return Some(trimmed.to_string());
    }
    let base = if trimmed.ends_with('/') {
        trimmed.to_string()
    } else {
        format!("{trimmed}/")
    };
    Some(format!(
        "{base}{}",
        runtime_manifest_file_name(platform, arch)
    ))
}

pub(super) fn list_artifact_options(
    manifest: &MiniBackendRuntimeArtifactManifest,
    recommended_profile: Option<&str>,
    installed_profiles: &HashSet<String>,
) -> Vec<MiniBackendRuntimeArtifactOption> {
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
            version: entry.version.clone(),
            size: entry.total_part_bytes(),
            installed: installed_profiles.contains(&entry.profile),
            recommended: recommended_profile == Some(entry.profile.as_str()),
        })
        .collect()
}

pub(super) const GENERIC_FALLBACK_REASON: &str = "gpu_runtime_fallback_to_cpu";

pub(super) const ALLOWED_FALLBACK_REASONS: &[&str] = &[
    "onnx_cuda_provider_unavailable",
    "onnx_cuda_legacy_provider_unavailable",
    "onnx_tensorrt_provider_unavailable",
    "onnx_rocm_provider_unavailable",
    "openvino_provider_unavailable",
    "openvino_gpu_unavailable",
    "openvino_runtime_unavailable",
    "coreml_only_for_onnx",
    "onnx_directml_provider_unavailable",
    "onnx_directml_fallback_to_webgpu",
    "onnx_provider_unavailable",
    "runtime_warmup_fallback_to_cpu",
    "gpu_native_crash_to_cpu",
    "cuda_arch_unsupported_to_cpu",
    "cuda_properties_unreadable_to_cpu",
    "nvidia_driver_too_old_to_cpu",
    "dll_verify_failed_to_cpu",
    "gpu_runtime_probe_failed_to_cpu",
    "gpu_probe_timeout_to_cpu",
    "gpu_probe_unverified_to_cpu",
    "gpu_probe_invalid_output_to_cpu",
    "gpu_probe_onnx_failed_to_cpu",
    "gpu_probe_onnx_unverified_to_cpu",
    "gpu_probe_torch_failed_to_cpu",
    "gpu_probe_reverification_required",
    GENERIC_FALLBACK_REASON,
];

pub(super) fn is_safe_reason_code(value: &str) -> bool {
    ALLOWED_FALLBACK_REASONS.contains(&value)
}

pub(super) fn sanitize_runtime_fallback_reason(value: Option<&str>) -> Option<String> {
    let normalized = value?.trim();
    if normalized.is_empty() {
        return None;
    }
    if is_safe_reason_code(normalized) {
        Some(normalized.to_string())
    } else {
        Some(GENERIC_FALLBACK_REASON.to_string())
    }
}

pub(super) fn format_runtime_status_message(
    value: Option<&str>,
    active_profile: &str,
    partial_onnx_fallback: bool,
) -> Option<String> {
    let sanitized = sanitize_runtime_fallback_reason(value)?;
    if partial_onnx_fallback {
        let message = match sanitized.as_str() {
            "coreml_only_for_onnx" => {
                "Apple MPS is active for PyTorch models; ONNX stages are running on CPU."
            }
            _ => "PyTorch GPU acceleration is active; ONNX stages are running on CPU.",
        };
        return Some(message.to_string());
    }
    if active_profile != "cpu" && sanitized == "gpu_probe_torch_failed_to_cpu" {
        return Some(
            "ONNX GPU acceleration is active; PyTorch models are running on CPU.".to_string(),
        );
    }
    if active_profile == "nvidia-cuda" && sanitized == "onnx_tensorrt_provider_unavailable" {
        return Some(
            "TensorRT is unavailable on this runtime; using NVIDIA CUDA acceleration.".to_string(),
        );
    }
    if active_profile == "windows-directml" && sanitized == "onnx_directml_fallback_to_webgpu" {
        return Some(
            "DirectML is unavailable on this runtime; using WebGPU acceleration.".to_string(),
        );
    }
    format_runtime_fallback_reason(Some(&sanitized))
}

pub(super) fn format_runtime_fallback_reason(value: Option<&str>) -> Option<String> {
    let sanitized = sanitize_runtime_fallback_reason(value)?;
    let message = match sanitized.as_str() {
        "onnx_cuda_provider_unavailable" => {
            "The requested CUDA runtime is unavailable, so the app is using CPU execution."
        }
        "onnx_cuda_legacy_provider_unavailable" => {
            "The requested CUDA Legacy runtime is unavailable, so the app is using CPU execution."
        }
        "onnx_tensorrt_provider_unavailable" => {
            "TensorRT is unavailable on this runtime, so the app is using CPU execution."
        }
        "onnx_rocm_provider_unavailable" => {
            "ROCm is unavailable on this runtime, so the app is using CPU execution."
        }
        "openvino_provider_unavailable" => {
            "OpenVINO is unavailable on this runtime, so the app is using CPU execution."
        }
        "openvino_gpu_unavailable" | "openvino_runtime_unavailable" => {
            "OpenVINO GPU acceleration is unavailable on this runtime, so the app is using CPU execution."
        }
        "coreml_only_for_onnx" => {
            "CoreML acceleration is unavailable for the current ONNX runtime, so the app is using CPU execution."
        }
        "onnx_directml_provider_unavailable" => {
            "DirectML / WebGPU acceleration is unavailable on this runtime, so the app is using CPU execution."
        }
        "onnx_directml_fallback_to_webgpu" => {
            "DirectML is unavailable on this runtime; using WebGPU acceleration."
        }
        "onnx_provider_unavailable" => {
            "The requested ONNX GPU provider is unavailable, so the app is using CPU execution."
        }
        "runtime_warmup_fallback_to_cpu" => {
            "The selected runtime profile failed warmup and was downgraded to CPU."
        }
        "gpu_native_crash_to_cpu" => {
            "The GPU runtime crashed unexpectedly, so KŌMA switched automatically to CPU mode."
        }
        "cuda_arch_unsupported_to_cpu" => {
            "Your GPU architecture is not supported by the installed CUDA engine, so KŌMA switched automatically to CPU mode. Check Settings → Runtime for engine updates."
        }
        "cuda_properties_unreadable_to_cpu" => {
            "CUDA device properties could not be read, so KŌMA switched automatically to CPU mode."
        }
        "gpu_runtime_probe_failed_to_cpu" => {
            "The GPU runtime failed its startup compatibility check, so KŌMA switched automatically to CPU mode."
        }
        "gpu_probe_timeout_to_cpu" => {
            "The GPU startup compatibility check timed out, so KŌMA switched automatically to CPU mode."
        }
        "gpu_probe_onnx_failed_to_cpu" | "gpu_probe_onnx_unverified_to_cpu" => {
            "The ONNX GPU startup check failed, so KŌMA switched automatically to CPU mode."
        }
        "gpu_probe_reverification_required" => {
            "The GPU runtime could not be reverified for the active profile, so KŌMA switched automatically to CPU mode."
        }
        "nvidia_driver_too_old_to_cpu" => {
            "Your NVIDIA driver is older than the installed CUDA engine requires. Update the driver or switch to DirectML to restore GPU acceleration."
        }
        "dll_verify_failed_to_cpu" => {
            "Required GPU runtime libraries are missing or could not be repaired, so KŌMA switched automatically to CPU mode."
        }
        _ => "The GPU runtime could not be activated, so KŌMA switched automatically to CPU mode.",
    };
    Some(message.to_string())
}
