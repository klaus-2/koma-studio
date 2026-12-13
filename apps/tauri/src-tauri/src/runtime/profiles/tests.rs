use std::collections::HashSet;

use base64::Engine;

use crate::runtime::gpu::GpuAdapter;

use super::archive::{estimate_runtime_install_required_bytes, is_retryable_error};
use super::selection::{
    compatible_profiles, ensure_manifest_schema_v2, is_manifest_for_current_platform,
    list_artifact_options, node_arch, node_platform, normalize_profile_override,
    preferred_published_profile, recommended_profile, resolve_acceleration_profile,
    resolve_manifest_url_for_platform,
};
use super::types::{
    MIN_RUNTIME_INSTALL_REQUIRED_BYTES, MiniBackendRuntimeArtifactManifest,
    MiniBackendRuntimeArtifactPart, MiniBackendRuntimeArtifactRecord, RuntimeError,
};

#[cfg(unix)]
use super::archive::extract_runtime_archive;

#[test]
fn normalizes_supported_profiles_only() {
    assert_eq!(
        normalize_profile_override(Some("NVIDIA-CUDA".to_string())),
        "nvidia-cuda"
    );
    assert_eq!(normalize_profile_override(Some("cuda".to_string())), "auto");
}

#[test]
fn resolves_manifest_url_like_electron() {
    assert_eq!(
        resolve_manifest_url_for_platform(
            Some("https://github.com/klaus-2/koma-studio/releases/latest/download"),
            "win32",
            "x64"
        ),
        Some(
            "https://github.com/klaus-2/koma-studio/releases/latest/download/mini-backend-latest-win32-x64.json"
                .to_string()
        )
    );
    assert_eq!(
        resolve_manifest_url_for_platform(
            Some("https://updates.example.com/mini-backend-artifacts/"),
            "linux",
            "arm64"
        ),
        Some(
            "https://updates.example.com/mini-backend-artifacts/mini-backend-latest-linux-arm64.json"
                .to_string()
        )
    );
    assert_eq!(
        resolve_manifest_url_for_platform(
            Some("https://updates.example.com/latest.json"),
            "win32",
            "x64"
        ),
        Some("https://updates.example.com/latest.json".to_string())
    );
}

#[test]
fn golden_manifest_fixture_parses() {
    let raw = include_str!("fixtures/mini-backend-manifest-v2.golden.json");
    let mut manifest: MiniBackendRuntimeArtifactManifest = serde_json::from_str(raw).unwrap();
    assert_eq!(manifest.schema_version, 2);
    let valid_sha512 = base64::engine::general_purpose::STANDARD.encode([0xab_u8; 64]);
    for record in manifest.profiles.values_mut() {
        for part in &mut record.parts {
            part.sha512 = valid_sha512.clone();
        }
    }
    ensure_manifest_schema_v2(&manifest).unwrap();
    assert_eq!(manifest.profiles.len(), 2);
    let cuda = manifest.profiles.get("nvidia-cuda").unwrap();
    assert_eq!(cuda.parts.len(), 2);
    assert_eq!(
        cuda.total_part_bytes(),
        cuda.parts.iter().map(|part| part.size).sum::<u64>()
    );
    assert!(
        cuda.parts.iter().all(|part| part.url.starts_with(
            "https://github.com/klaus-2/koma-studio/releases/download/runtime-v1.2.0/"
        ))
    );
}

#[test]
fn rejects_schema_versions_other_than_two() {
    let manifest = MiniBackendRuntimeArtifactManifest {
        schema_version: 1,
        ..sample_manifest()
    };
    assert!(ensure_manifest_schema_v2(&manifest).is_err());
}

#[test]
fn schema_v2_rejects_empty_and_malformed_part_digests() {
    let mut empty = sample_manifest();
    empty
        .profiles
        .get_mut("cpu")
        .unwrap()
        .parts[0]
        .sha512
        .clear();
    assert!(matches!(
        ensure_manifest_schema_v2(&empty),
        Err(RuntimeError::Integrity(_))
    ));

    let mut malformed = sample_manifest();
    malformed.profiles.get_mut("cpu").unwrap().parts[0].sha512 = "sha".to_string();
    assert!(matches!(
        ensure_manifest_schema_v2(&malformed),
        Err(RuntimeError::Integrity(_))
    ));

    let mut empty_parts = sample_manifest();
    empty_parts.profiles.get_mut("cpu").unwrap().parts.clear();
    assert!(matches!(
        ensure_manifest_schema_v2(&empty_parts),
        Err(RuntimeError::Integrity(_))
    ));

    let mut unsafe_file = sample_manifest();
    unsafe_file.profiles.get_mut("cpu").unwrap().parts[0].file = "../part.zip".to_string();
    assert!(matches!(
        ensure_manifest_schema_v2(&unsafe_file),
        Err(RuntimeError::Integrity(_))
    ));
}

#[test]
fn legacy_profile_must_match_its_key_and_manifest_target() {
    let mut manifest = sample_manifest();
    ensure_manifest_schema_v2(&manifest).unwrap();
    manifest.profiles.get_mut("cpu").unwrap().profile = "nvidia-cuda".to_string();
    assert!(ensure_manifest_schema_v2(&manifest).is_err());
    manifest.profiles.get_mut("cpu").unwrap().profile = "cpu".to_string();
    manifest.platform = "linux".to_string();
    assert!(ensure_manifest_schema_v2(&manifest).is_err());
}

#[test]
fn detects_foreign_platform_manifests() {
    let mut manifest = sample_manifest();
    manifest.platform = node_platform().to_string();
    manifest.arch = node_arch().to_string();
    assert!(is_manifest_for_current_platform(&manifest));
    manifest.arch = if node_arch() == "x64" {
        "arm64".to_string()
    } else {
        "x64".to_string()
    };
    assert!(!is_manifest_for_current_platform(&manifest));
}

#[test]
fn lists_artifacts_in_platform_order() {
    let manifest = sample_manifest();

    let options = list_artifact_options(
        &manifest,
        Some("nvidia-cuda"),
        &HashSet::from(["cpu".to_string()]),
    );

    assert_eq!(
        options
            .iter()
            .map(|entry| entry.profile.as_str())
            .collect::<Vec<_>>(),
        vec!["cpu", "nvidia-cuda", "intel-openvino"]
    );
    assert!(options[0].installed);
    assert!(options[1].recommended);
}

#[test]
fn estimates_runtime_disk_need_with_floor() {
    assert_eq!(
        estimate_runtime_install_required_bytes(1),
        MIN_RUNTIME_INSTALL_REQUIRED_BYTES
    );
    assert_eq!(
        estimate_runtime_install_required_bytes(1_000_000_000),
        3_000_000_000
    );
}

#[test]
fn retry_policy_excludes_integrity_and_local_io() {
    assert!(!is_retryable_error(&RuntimeError::Integrity("x".into())));
    assert!(!is_retryable_error(&RuntimeError::Io(
        std::io::Error::other("disk full")
    )));
    assert!(is_retryable_error(&RuntimeError::Message(
        "HTTP 503".into()
    )));
    assert!(!is_retryable_error(&RuntimeError::Message(
        "HTTP 404".into()
    )));
}

#[test]
fn runtime_error_serializes_kind_and_message() {
    let json = serde_json::to_string(&RuntimeError::Integrity("bad hash".into())).unwrap();
    assert_eq!(
        json,
        r#"{"kind":"integrity","message":"integrity check failed: bad hash"}"#
    );
}

fn record(profile: &str, size: u64) -> MiniBackendRuntimeArtifactRecord {
    MiniBackendRuntimeArtifactRecord {
        profile: profile.to_string(),
        version: "1.0.0".to_string(),
        platform: "win32".to_string(),
        arch: "x64".to_string(),
        entry: "mini-backend.exe".to_string(),
        parts: vec![MiniBackendRuntimeArtifactPart {
            file: format!("{profile}.part-1-of-1.zip"),
            url: format!(
                "https://github.com/klaus-2/koma-studio/releases/download/runtime-v1.0.0/{profile}.part-1-of-1.zip"
            ),
            sha512: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==".to_string(),
            size,
        }],
    }
}

fn sample_manifest() -> MiniBackendRuntimeArtifactManifest {
    MiniBackendRuntimeArtifactManifest {
        schema_version: 2,
        version: "1.0.0".to_string(),
        generated_at: "now".to_string(),
        platform: "win32".to_string(),
        arch: "x64".to_string(),
        default_profile: "cpu".to_string(),
        profiles: [
            record("intel-openvino", 4),
            record("cpu", 1),
            record("nvidia-cuda", 2),
        ]
        .into_iter()
        .map(|record| (record.profile.clone(), record))
        .collect(),
    }
}

#[cfg(unix)]
#[test]
fn extraction_restores_the_executable_bit_from_zip_modes() {
    use std::{fs, fs::File, io::Write as _, os::unix::fs::PermissionsExt};
    use zip::write::SimpleFileOptions;

    let dir = std::env::temp_dir().join(format!("koma-exec-bit-{}", std::process::id()));
    let zip_path = dir.join("part.zip");
    let destination = dir.join("extracted");
    fs::create_dir_all(&dir).unwrap();

    let file = File::create(&zip_path).unwrap();
    let mut writer = zip::ZipWriter::new(file);
    writer
        .start_file(
            "mini-backend",
            SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated)
                .unix_permissions(0o755),
        )
        .unwrap();
    writer.write_all(b"#!/bin/sh\n").unwrap();
    writer.finish().unwrap();
    drop(writer);

    extract_runtime_archive(&zip_path, &destination).unwrap();
    let mode = fs::metadata(destination.join("mini-backend"))
        .unwrap()
        .permissions()
        .mode();
    assert_eq!(mode & 0o111, 0o111, "the entry must stay executable");

    fs::remove_dir_all(&dir).ok();
}

fn gpu_adapter(index: u32, name: &str) -> GpuAdapter {
    GpuAdapter {
        enumeration_index: index,
        vendor_id: None,
        name: name.to_string(),
        dedicated_memory_bytes: None,
        device_identity: Some(format!("test:{index}")),
    }
}

/// The profile sets the published manifests ship, per platform.
fn published_manifest_profiles(platform: &str) -> HashSet<String> {
    let profiles: &[&str] = match platform {
        "win32" => &[
            "cpu",
            "intel-openvino",
            "nvidia-cuda",
            "nvidia-cuda-legacy",
            "windows-directml",
        ],
        "linux" => &["cpu", "intel-openvino", "nvidia-cuda"],
        "darwin" => &["apple-mps", "cpu"],
        _ => &["cpu"],
    };
    profiles.iter().map(|profile| (*profile).to_string()).collect()
}

#[test]
fn saved_cpu_only_affects_startup_and_published_override_wins() {
    let published = published_manifest_profiles("linux");
    let choose = |env_override: Option<&str>, saved: Option<&str>| {
        preferred_published_profile(
            &published,
            env_override.map(str::to_string),
            saved.map(str::to_string),
            || recommended_profile(
                "linux",
                "x86_64",
                &[gpu_adapter(0, "NVIDIA RTX 4070")],
                &published,
            ),
        )
    };
    assert_eq!(choose(None, None).as_deref(), Some("nvidia-cuda"));
    assert_eq!(choose(None, Some("cpu")).as_deref(), Some("cpu"));
    assert_eq!(choose(Some("amd-rocm"), Some("cpu")).as_deref(), Some("cpu"));
    assert_eq!(choose(Some("NVIDIA-CUDA"), Some("cpu")).as_deref(), Some("nvidia-cuda"));
    assert_eq!(choose(None, Some("amd-rocm")).as_deref(), Some("nvidia-cuda"));
}

#[test]
fn recommends_only_profiles_published_for_the_platform() {
    let linux_profiles = published_manifest_profiles("linux");

    // AMD Linux without a published shard falls back to CPU.
    assert_eq!(
        recommended_profile(
            "linux",
            "x86_64",
            &[gpu_adapter(0, "AMD Radeon RX 7800 XT")],
            &linux_profiles
        ),
        Some("cpu".to_string())
    );
    // An Intel iGPU is preferred over CPU when the manifest publishes it.
    assert_eq!(
        recommended_profile(
            "linux",
            "x86_64",
            &[
                gpu_adapter(0, "AMD Radeon RX 7800 XT"),
                gpu_adapter(1, "Intel UHD Graphics 770"),
            ],
            &linux_profiles
        ),
        Some("intel-openvino".to_string())
    );
    // A published candidate is kept as-is.
    assert_eq!(
        recommended_profile(
            "linux",
            "x86_64",
            &[gpu_adapter(0, "NVIDIA GeForce RTX 4070")],
            &linux_profiles
        ),
        Some("nvidia-cuda".to_string())
    );
    // Nothing is recommended when the manifest publishes no safe option.
    assert_eq!(
        recommended_profile(
            "linux",
            "x86_64",
            &[gpu_adapter(0, "AMD Radeon RX 7800 XT")],
            &HashSet::from(["nvidia-cuda".to_string()])
        ),
        None
    );
    assert_eq!(
        recommended_profile("linux", "x86_64", &[], &HashSet::new()),
        None
    );

    // With an eligible AMD shard published, the simulation allows AMD.
    let amd_shard = HashSet::from([
        "cpu".to_string(),
        "amd-rocm".to_string(),
        "nvidia-cuda".to_string(),
    ]);
    assert_eq!(
        recommended_profile(
            "linux",
            "x86_64",
            &[gpu_adapter(0, "AMD Radeon RX 7800 XT")],
            &amd_shard
        ),
        Some("amd-rocm".to_string())
    );
}

#[test]
fn published_manifests_never_recommend_an_unpublished_engine() {
    // Every published platform recommends an engine the manifest actually ships.
    assert_eq!(
        recommended_profile(
            "win32",
            "x86_64",
            &[gpu_adapter(0, "NVIDIA GeForce RTX 4070")],
            &published_manifest_profiles("win32")
        ),
        Some("nvidia-cuda".to_string())
    );
    assert_eq!(
        recommended_profile(
            "win32",
            "x86_64",
            &[gpu_adapter(0, "AMD Radeon RX 7800 XT")],
            &published_manifest_profiles("win32")
        ),
        Some("windows-directml".to_string())
    );
    assert_eq!(
        recommended_profile(
            "darwin",
            "aarch64",
            &[],
            &published_manifest_profiles("darwin")
        ),
        Some("apple-mps".to_string())
    );
    // Linux publishes no AMD shard, so an AMD card is recommended CPU.
    assert_eq!(
        recommended_profile(
            "linux",
            "x86_64",
            &[gpu_adapter(0, "AMD Radeon RX 7800 XT")],
            &published_manifest_profiles("linux")
        ),
        Some("cpu".to_string())
    );
}

#[test]
fn ranks_physical_adapters_before_choosing_a_profile() {
    let published = published_manifest_profiles("win32");

    // Enumeration order does not decide: a modern NVIDIA card still wins when
    // the legacy card is listed first.
    let legacy_first = [
        gpu_adapter(0, "NVIDIA GeForce GTX 1050 Ti"),
        gpu_adapter(1, "NVIDIA GeForce RTX 5060"),
    ];
    let modern_first = [
        gpu_adapter(0, "NVIDIA GeForce RTX 5060"),
        gpu_adapter(1, "NVIDIA GeForce GTX 1050 Ti"),
    ];
    assert_eq!(
        recommended_profile("win32", "x86_64", &legacy_first, &published).as_deref(),
        Some("nvidia-cuda")
    );
    assert_eq!(
        recommended_profile("win32", "x86_64", &modern_first, &published).as_deref(),
        Some("nvidia-cuda")
    );
    assert_eq!(
        recommended_profile("win32", "x86_64", &legacy_first[..1], &published).as_deref(),
        Some("nvidia-cuda-legacy")
    );
    let legacy_only = HashSet::from(["nvidia-cuda-legacy".to_string(), "cpu".to_string()]);
    assert_eq!(
        recommended_profile("win32", "x86_64", &modern_first[..1], &legacy_only).as_deref(),
        Some("cpu")
    );
    assert_eq!(
        recommended_profile("win32", "x86_64", &modern_first, &legacy_only).as_deref(),
        Some("nvidia-cuda-legacy")
    );
}

#[test]
fn mixed_vendors_have_stable_profile_priority() {
    for (first, second) in [(0, 1), (1, 0)] {
        let intel = GpuAdapter {
            vendor_id: Some(0x8086),
            ..gpu_adapter(first, "")
        };
        let nvidia = gpu_adapter(second, "NVIDIA GeForce RTX 5060");
        let amd = gpu_adapter(first, "AMD Radeon RX 7800 XT");
        assert_eq!(
            compatible_profiles("win32", "x86_64", &[intel, nvidia.clone()]),
            vec!["nvidia-cuda", "intel-openvino", "cpu"]
        );
        assert_eq!(
            compatible_profiles("linux", "x86_64", &[amd, nvidia]),
            vec!["nvidia-cuda", "amd-rocm", "cpu"]
        );
    }
    assert_eq!(
        compatible_profiles(
            "win32",
            "x86_64",
            &[
                gpu_adapter(0, "AMD Radeon RX 7800 XT"),
                gpu_adapter(1, "Intel UHD Graphics 770"),
            ]
        ),
        vec!["intel-openvino", "windows-directml", "cpu"]
    );
}

#[test]
fn ranks_distinct_identical_names_and_collapses_only_physical_drm_aliases() {
    let mut cards = [
        gpu_adapter(1, "AMD Radeon"),
        gpu_adapter(3, "AMD Radeon"),
    ];
    cards[0].dedicated_memory_bytes = Some(4 << 30);
    cards[1].dedicated_memory_bytes = Some(8 << 30);
    assert_eq!(
        super::selection::ranked_gpu_candidates("win32", &cards),
        vec![(&cards[1], "windows-directml"), (&cards[0], "windows-directml")]
    );
    cards[1].device_identity = cards[0].device_identity.clone();
    assert_eq!(
        super::selection::ranked_gpu_candidates("linux", &cards),
        vec![(&cards[0], "amd-rocm")]
    );
}

#[test]
fn missing_or_unknown_hardware_defaults_to_cpu() {
    assert_eq!(compatible_profiles("linux", "x86_64", &[]), vec!["cpu"]);
    assert_eq!(
        compatible_profiles(
            "win32",
            "x86_64",
            &[gpu_adapter(1, "Microsoft Basic Render Driver"), gpu_adapter(2, "")]
        ),
        vec!["cpu"]
    );
}

#[test]
fn compatible_profiles_cover_every_detected_hardware_family() {
    assert_eq!(
        compatible_profiles("linux", "x86_64", &[gpu_adapter(0, "AMD Radeon RX 7800 XT")]),
        vec!["amd-rocm", "cpu"]
    );
    assert_eq!(
        compatible_profiles(
            "win32",
            "x86_64",
            &[gpu_adapter(0, "NVIDIA GeForce GTX 1060 6GB")]
        ),
        vec!["nvidia-cuda-legacy", "cpu"]
    );
    assert_eq!(
        compatible_profiles(
            "win32",
            "x86_64",
            &[gpu_adapter(0, "NVIDIA GeForce RTX 4070")]
        ),
        vec!["nvidia-cuda", "cpu"]
    );
    assert_eq!(
        compatible_profiles("darwin", "aarch64", &[]),
        vec!["apple-mps", "cpu"]
    );
}

#[test]
fn resolves_acceleration_profile_across_platforms() {
    assert_eq!(
        resolve_acceleration_profile(
            "win32",
            "x86_64",
            None,
            &[gpu_adapter(0, "AMD Radeon RX 7800 XT")]
        ),
        "windows-directml"
    );
    assert_eq!(
        resolve_acceleration_profile(
            "linux",
            "x86_64",
            None,
            &[gpu_adapter(0, "AMD Radeon RX 7800 XT")]
        ),
        "amd-rocm"
    );
    assert_eq!(
        resolve_acceleration_profile(
            "win32",
            "x86_64",
            None,
            &[gpu_adapter(0, "NVIDIA GeForce GTX 1060 6GB")]
        ),
        "nvidia-cuda-legacy"
    );
    assert_eq!(
        resolve_acceleration_profile(
            "win32",
            "x86_64",
            None,
            &[gpu_adapter(0, "NVIDIA GeForce RTX 4070")]
        ),
        "nvidia-cuda"
    );
    assert_eq!(
        resolve_acceleration_profile("darwin", "aarch64", None, &[]),
        "apple-mps"
    );
}

fn sample_runtime_state(requested: &str, active: &str) -> super::MiniBackendRuntimeState {
    super::MiniBackendRuntimeState {
        status: "checking".to_string(),
        status_message: None,
        requested_profile: requested.to_string(),
        active_profile: active.to_string(),
        source: "downloaded-runtime".to_string(),
        runtime_artifacts_url: None,
        runtime_manifest_url: None,
        runtime_archive_url: None,
        install_dir: None,
        download_cache_dir: None,
        version: None,
        last_error: None,
        exit_code: None,
        last_stderr: None,
        crash_log_path: None,
        attempt: 0,
        max_attempts: 0,
        progress: None,
        updated_at: None,
        gpu_name: None,
        vram_gb: None,
        engine_update: None,
    }
}

#[test]
fn reconciles_legacy_and_new_payloads_including_manual_cpu() {
    let legacy_cpu_downgrade = serde_json::json!({
        "name": "CPU",
        "has_gpu": false,
        "provider": "CPUExecutionProvider",
        "available_providers": ["CPUExecutionProvider"],
        "vram_gb": null,
        "profile": "nvidia-cuda",
        "fallback_reason": "onnx_cuda_provider_unavailable"
    });
    let current = sample_runtime_state("nvidia-cuda", "nvidia-cuda");
    let patch = super::build_runtime_patch_from_device_payload(&current, &legacy_cpu_downgrade, None);
    assert_eq!(patch.requested_profile.as_deref(), Some("nvidia-cuda"));
    assert_eq!(patch.active_profile.as_deref(), Some("cpu"));
    assert_eq!(patch.status.as_deref(), Some("fallback"));
    assert_eq!(
        patch.last_error.as_ref().and_then(|v| v.as_deref()),
        Some("onnx_cuda_provider_unavailable")
    );

    let new_divergent = serde_json::json!({
        "name": "CPU",
        "has_gpu": false,
        "provider": "CPUExecutionProvider",
        "available_providers": ["CPUExecutionProvider"],
        "vram_gb": null,
        "profile": "nvidia-cuda",
        "active_profile": "cpu",
        "torch_gpu_available": false,
        "onnx_gpu_available": false,
        "fallback_reason": "dll_verify_failed_to_cpu"
    });
    let patch = super::build_runtime_patch_from_device_payload(&current, &new_divergent, None);
    assert_eq!(patch.requested_profile.as_deref(), Some("nvidia-cuda"));
    assert_eq!(patch.active_profile.as_deref(), Some("cpu"));
    assert_eq!(patch.status.as_deref(), Some("fallback"));
    assert_eq!(
        patch.last_error.as_ref().and_then(|v| v.as_deref()),
        Some("dll_verify_failed_to_cpu")
    );

    let manual_cpu = serde_json::json!({
        "name": "CPU (forced)",
        "has_gpu": false,
        "provider": "CPUExecutionProvider",
        "available_providers": ["CPUExecutionProvider"],
        "vram_gb": null,
        "profile": "cpu",
        "fallback_reason": null,
        "torch_gpu_available": false,
        "onnx_gpu_available": false
    });
    let cpu_state = sample_runtime_state("cpu", "cpu");
    let patch = super::build_runtime_patch_from_device_payload(&cpu_state, &manual_cpu, None);
    assert_eq!(patch.requested_profile.as_deref(), Some("cpu"));
    assert_eq!(patch.active_profile.as_deref(), Some("cpu"));
    assert_eq!(patch.status.as_deref(), Some("ready"));
    assert_eq!(patch.last_error, Some(None));
    assert_eq!(patch.status_message, Some(None));
}

#[test]
fn preserves_requested_profile_on_driver_dll_timeout_and_supervisor_crash_downgrades() {
    let current = sample_runtime_state("nvidia-cuda", "cpu");
    for reason in [
        "nvidia_driver_too_old_to_cpu",
        "dll_verify_failed_to_cpu",
        "gpu_probe_timeout_to_cpu",
        "gpu_native_crash_to_cpu",
    ] {
        let payload = serde_json::json!({
            "name": "CPU (forced)",
            "has_gpu": false,
            "provider": "CPUExecutionProvider",
            "available_providers": ["CPUExecutionProvider"],
            "vram_gb": null,
            "profile": "cpu",
            "fallback_reason": reason
        });
        let patch = super::build_runtime_patch_from_device_payload(&current, &payload, None);
        assert_eq!(
            patch.requested_profile.as_deref(),
            Some("nvidia-cuda"),
            "reason {reason} must preserve requested profile"
        );
        assert_eq!(patch.active_profile.as_deref(), Some("cpu"));
        assert_eq!(patch.status.as_deref(), Some("fallback"));
        assert_eq!(
            patch.last_error.as_ref().and_then(|v| v.as_deref()),
            Some(reason)
        );
        assert!(patch.status_message.as_ref().and_then(|v| v.as_deref()).is_some());
    }

    // Supervisor-forced CPU must retain requested profile and reason even if payload omits fallback_reason.
    let payload_without_reason = serde_json::json!({
        "name": "CPU (forced)",
        "has_gpu": false,
        "provider": "CPUExecutionProvider",
        "available_providers": ["CPUExecutionProvider"],
        "vram_gb": null,
        "profile": "cpu",
        "fallback_reason": null
    });
    let patch = super::build_runtime_patch_from_device_payload(
        &current,
        &payload_without_reason,
        Some("gpu_native_crash_to_cpu"),
    );
    assert_eq!(patch.requested_profile.as_deref(), Some("nvidia-cuda"));
    assert_eq!(patch.active_profile.as_deref(), Some("cpu"));
    assert_eq!(patch.status.as_deref(), Some("fallback"));
    assert_eq!(
        patch.last_error.as_ref().and_then(|v| v.as_deref()),
        Some("gpu_native_crash_to_cpu")
    );
}

#[test]
fn treats_partial_mps_and_trt_to_cuda_as_ready_without_total_fallback_warning() {
    let mps_state = sample_runtime_state("apple-mps", "apple-mps");
    let mps_onnx_cpu = serde_json::json!({
        "name": "Apple M3 Max",
        "has_gpu": true,
        "provider": "CPUExecutionProvider",
        "available_providers": ["CPUExecutionProvider"],
        "vram_gb": null,
        "profile": "apple-mps",
        "fallback_reason": "coreml_only_for_onnx",
        "torch_gpu_available": true,
        "onnx_gpu_available": false
    });
    let patch = super::build_runtime_patch_from_device_payload(&mps_state, &mps_onnx_cpu, None);
    assert_eq!(patch.requested_profile.as_deref(), Some("apple-mps"));
    assert_eq!(patch.active_profile.as_deref(), Some("apple-mps"));
    assert_eq!(patch.status.as_deref(), Some("ready"));
    assert_eq!(
        patch.last_error.as_ref().and_then(|v| v.as_deref()),
        Some("coreml_only_for_onnx")
    );
    let msg = patch
        .status_message
        .as_ref()
        .and_then(|v| v.as_deref())
        .expect("partial message");
    assert!(msg.contains("Apple MPS"));
    assert!(!msg.contains("switched automatically to CPU"));

    let trt_state = sample_runtime_state("nvidia-tensorrt", "nvidia-tensorrt");
    let trt_to_cuda = serde_json::json!({
        "name": "RTX 4070",
        "has_gpu": true,
        "provider": "CUDAExecutionProvider",
        "available_providers": ["CUDAExecutionProvider", "CPUExecutionProvider"],
        "vram_gb": 12.0,
        "profile": "nvidia-tensorrt",
        "active_profile": "nvidia-cuda",
        "fallback_reason": "onnx_tensorrt_provider_unavailable",
        "torch_gpu_available": true,
        "onnx_gpu_available": true
    });
    let patch = super::build_runtime_patch_from_device_payload(&trt_state, &trt_to_cuda, None);
    assert_eq!(patch.requested_profile.as_deref(), Some("nvidia-tensorrt"));
    assert_eq!(patch.active_profile.as_deref(), Some("nvidia-cuda"));
    assert_eq!(patch.status.as_deref(), Some("ready"));
    assert_eq!(
        patch.last_error.as_ref().and_then(|v| v.as_deref()),
        Some("onnx_tensorrt_provider_unavailable")
    );
    let msg = patch
        .status_message
        .as_ref()
        .and_then(|v| v.as_deref())
        .expect("trt->cuda message");
    assert!(msg.contains("CUDA"));
    assert!(!msg.contains("CPU"));
}

#[test]
fn never_exposes_stderr_or_sensitive_paths_as_reason_codes() {
    let current = sample_runtime_state("nvidia-cuda", "cpu");
    for unsafe_reason in [
        r"Traceback: C:\Users\alice\AppData\Local\koma\cublas64_12.dll not found",
        "segfault",
        "secret_token",
    ] {
        let payload = serde_json::json!({
            "name": "CPU",
            "has_gpu": false,
            "provider": "CPUExecutionProvider",
            "available_providers": ["CPUExecutionProvider"],
            "vram_gb": null,
            "profile": "cpu",
            "fallback_reason": unsafe_reason
        });
        let patch = super::build_runtime_patch_from_device_payload(&current, &payload, None);
        assert_eq!(patch.status.as_deref(), Some("fallback"));
        assert_eq!(
            patch.last_error.as_ref().and_then(|v| v.as_deref()),
            Some("gpu_runtime_fallback_to_cpu"),
            "unsafe reason {unsafe_reason:?} must be sanitized against the allowlist"
        );
        let msg = patch
            .status_message
            .as_ref()
            .and_then(|v| v.as_deref())
            .expect("sanitized message");
        assert!(!msg.contains("alice"));
        assert!(!msg.contains("cublas64_12.dll"));
        assert!(!msg.contains("Traceback"));
        assert!(!msg.contains("segfault"));
        assert!(!msg.contains("secret_token"));
    }
}

#[test]
fn gpu_to_cpu_divergence_without_reason_is_total_fallback_never_silent_ready() {
    let current = sample_runtime_state("nvidia-cuda", "nvidia-cuda");
    for payload in [
        serde_json::json!({
            "name": "CPU",
            "has_gpu": false,
            "provider": "CPUExecutionProvider",
            "available_providers": ["CPUExecutionProvider"],
            "vram_gb": null,
            "profile": "nvidia-cuda",
            "fallback_reason": null
        }),
        serde_json::json!({
            "name": "CPU",
            "has_gpu": false,
            "provider": "CPUExecutionProvider",
            "available_providers": ["CPUExecutionProvider"],
            "vram_gb": null,
            "profile": "nvidia-cuda",
            "active_profile": "cpu",
            "fallback_reason": null
        }),
    ] {
        let patch = super::build_runtime_patch_from_device_payload(&current, &payload, None);
        assert_eq!(patch.requested_profile.as_deref(), Some("nvidia-cuda"));
        assert_eq!(patch.active_profile.as_deref(), Some("cpu"));
        assert_eq!(patch.status.as_deref(), Some("fallback"));
        assert_eq!(
            patch.last_error.as_ref().and_then(|v| v.as_deref()),
            Some("gpu_runtime_fallback_to_cpu")
        );
        assert!(
            patch
                .status_message
                .as_ref()
                .and_then(|v| v.as_deref())
                .is_some()
        );
    }
}
