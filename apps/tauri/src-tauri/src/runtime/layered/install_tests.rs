use super::*;
use crate::runtime::layered::manifest::LayeredEngineProfileRecord;

fn sample_part(sha256: &str, sha512: &str) -> LayeredArtifactPart {
    LayeredArtifactPart {
        file: "engine.part0.tar.zst".to_string(),
        url: "https://example.com/engine.part0.tar.zst".to_string(),
        size: 11,
        sha256: sha256.to_string(),
        sha512: sha512.to_string(),
    }
}

fn sample_manifest() -> LayeredRuntimeManifest {
    let mut profiles = HashMap::new();
    profiles.insert(
        "cpu".to_string(),
        LayeredEngineProfileRecord {
            profile: "cpu".to_string(),
            engine_abi: "v1".to_string(),
            engine_version: "1.2.0".to_string(),
            platform: "win32".to_string(),
            arch: "x64".to_string(),
            python_entry: "python/python.exe".to_string(),
            requirements_sha256: None,
            parts: vec![LayeredArtifactPart {
                file: "cpu.part0.tar.zst".to_string(),
                url: "https://example.com/cpu.part0.tar.zst".to_string(),
                sha256: String::new(),
                sha512: String::new(),
                size: 1_000,
            }],
        },
    );
    profiles.insert(
        "nvidia-cuda".to_string(),
        LayeredEngineProfileRecord {
            profile: "nvidia-cuda".to_string(),
            engine_abi: "v1".to_string(),
            engine_version: "1.2.0".to_string(),
            platform: "win32".to_string(),
            arch: "x64".to_string(),
            python_entry: "python/python.exe".to_string(),
            requirements_sha256: None,
            parts: vec![
                LayeredArtifactPart {
                    file: "cuda.part0.tar.zst".to_string(),
                    url: "https://example.com/cuda.part0.tar.zst".to_string(),
                    sha256: String::new(),
                    sha512: String::new(),
                    size: 2_000,
                },
                LayeredArtifactPart {
                    file: "cuda.part1.tar.zst".to_string(),
                    url: "https://example.com/cuda.part1.tar.zst".to_string(),
                    sha256: String::new(),
                    sha512: String::new(),
                    size: 500,
                },
            ],
        },
    );

    LayeredRuntimeManifest {
        schema_version: 3,
        engine_abi: "v1".to_string(),
        engine_version: "1.2.0".to_string(),
        generated_at: "2026-01-01T00:00:00Z".to_string(),
        platform: "win32".to_string(),
        arch: "x64".to_string(),
        default_profile: "cpu".to_string(),
        overlay: LayeredOverlayDescriptor {
            overlay_hash: "abc123".to_string(),
            app_version: "1.5.2".to_string(),
            file: "overlay.tar.zst".to_string(),
            url: "https://example.com/overlay.tar.zst".to_string(),
            sha256: String::new(),
            sha512: String::new(),
            size: 250,
            entry: "main.py".to_string(),
            required_files: vec![],
            requirements_sha256: None,
        },
        profiles,
    }
}

#[test]
fn verify_part_checksum_validates_sha256_and_sha512_in_single_pass() {
    let dir = tempfile::tempdir().unwrap();
    let file_path = dir.path().join("part.bin");
    let payload = b"hello world";
    fs::write(&file_path, payload).unwrap();

    let expected_sha256 = hex::encode(Sha256::digest(payload));
    let expected_sha512 = base64::engine::general_purpose::STANDARD.encode(Sha512::digest(payload));

    let ok_part = sample_part(&expected_sha256, &expected_sha512);
    assert!(verify_part_checksum(&file_path, &ok_part).is_ok());

    let upper_sha256 = sample_part(&expected_sha256.to_ascii_uppercase(), "");
    assert!(verify_part_checksum(&file_path, &upper_sha256).is_ok());

    let bad_sha512 = sample_part(&expected_sha256, "invalid-sha512");
    assert!(matches!(
        verify_part_checksum(&file_path, &bad_sha512),
        Err(RuntimeError::Integrity(_))
    ));

    let bad_sha256 = sample_part("0000", &expected_sha512);
    assert!(matches!(
        verify_part_checksum(&file_path, &bad_sha256),
        Err(RuntimeError::Integrity(_))
    ));
}

#[test]
fn verify_part_checksum_skips_when_empty_and_errors_on_missing_file() {
    let dir = tempfile::tempdir().unwrap();
    let missing = dir.path().join("does-not-exist.bin");

    let empty_hashes = sample_part("  ", "");
    assert!(verify_part_checksum(&missing, &empty_hashes).is_ok());

    let with_hash = sample_part("deadbeef", "");
    assert!(matches!(
        verify_part_checksum(&missing, &with_hash),
        Err(RuntimeError::Io(_))
    ));
}

#[test]
fn list_layered_artifact_options_reports_order_sizes_installed_and_recommended() {
    let dir = tempfile::tempdir().unwrap();
    let manifest = sample_manifest();

    // Mark "cpu" as installed by creating its python entry file
    let cpu_dir = engine_install_dir(dir.path(), "v1", "1.2.0", "cpu").unwrap();
    let cpu_python = cpu_dir.join("python").join("python.exe");
    fs::create_dir_all(cpu_python.parent().unwrap()).unwrap();
    fs::write(&cpu_python, b"fake-python").unwrap();

    let options = list_layered_artifact_options(dir.path(), &manifest, Some("nvidia-cuda"));
    assert_eq!(options.len(), 2);

    // On win32, cpu precedes nvidia-cuda in artifact_profile_order
    assert_eq!(options[0].profile, "cpu");
    assert_eq!(options[0].version, "engine-v1-1.2.0");
    assert_eq!(options[0].size, 1_250); // 1000 + 250 overlay
    assert!(options[0].installed);
    assert!(!options[0].recommended);

    assert_eq!(options[1].profile, "nvidia-cuda");
    assert_eq!(options[1].version, "engine-v1-1.2.0");
    assert_eq!(options[1].size, 2_750); // 2000 + 500 + 250 overlay
    assert!(!options[1].installed);
    assert!(options[1].recommended);
}
