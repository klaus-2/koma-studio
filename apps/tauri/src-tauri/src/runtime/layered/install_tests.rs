use std::io::{Read, Write};

use super::*;
use super::engine_stage::extract_layered_engine_parts;
use crate::runtime::layered::manifest::LayeredEngineProfileRecord;
use crate::runtime::layered::overlay::extract_verified_overlay_atomic;

fn write_tar_zst(archive_path: &Path, files: &[(&str, &[u8])]) {
    let out = fs::File::create(archive_path).unwrap();
    let encoder = zstd::stream::write::Encoder::new(out, 3).unwrap();
    let mut builder = tar::Builder::new(encoder);
    for (name, bytes) in files {
        let mut header = tar::Header::new_ustar();
        header.set_entry_type(tar::EntryType::Regular);
        header.set_mode(0o644);
        header.set_size(bytes.len() as u64);
        header.set_cksum();
        builder.append_data(&mut header, *name, *bytes).unwrap();
    }
    let encoder = builder.into_inner().unwrap();
    encoder.finish().unwrap();
}

fn overlay_archive(dir: &Path, name: &str, entry: &str) -> (PathBuf, String) {
    let archive = dir.join(name);
    let assets = br#"{"models":{"osd":{"assets":[{"path":"osd.onnx","sha256":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","size":128}]}}}"#;
    write_tar_zst(
        &archive,
        &[
            (entry, b"# app\n"),
            ("overlay-manifest.json", br#"{"appVersion":"1.5.2"}"#),
            ("models/manifests/model-assets.json", assets),
        ],
    );
    let digest = hex::encode(Sha256::digest(fs::read(&archive).unwrap()));
    (archive, digest)
}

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
    let sha256 = "ab".repeat(32);
    let sha512 = base64::engine::general_purpose::STANDARD.encode([0xcd_u8; 64]);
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
                sha256: sha256.clone(),
                sha512: sha512.clone(),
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
                    sha256: sha256.clone(),
                    sha512: sha512.clone(),
                    size: 2_000,
                },
                LayeredArtifactPart {
                    file: "cuda.part1.tar.zst".to_string(),
                    url: "https://example.com/cuda.part1.tar.zst".to_string(),
                    sha256: sha256.clone(),
                    sha512: sha512.clone(),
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
            sha256,
            sha512,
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

    let empty = sample_part("  ", "");
    assert!(matches!(
        verify_part_checksum(&file_path, &empty),
        Err(RuntimeError::Integrity(_))
    ));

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
fn verify_part_checksum_rejects_empty_and_malformed_digests() {
    let dir = tempfile::tempdir().unwrap();
    let file_path = dir.path().join("part.bin");
    fs::write(&file_path, b"hello world").unwrap();
    let missing = dir.path().join("does-not-exist.bin");

    for (sha256, sha512) in [("", ""), ("  ", "\t"), ("abcd", ""), ("", "not-base64-or-hex")] {
        let part = sample_part(sha256, sha512);
        assert!(
            matches!(
                verify_part_checksum(&file_path, &part),
                Err(RuntimeError::Integrity(_))
            ),
            "{sha256:?}/{sha512:?} must fail closed"
        );
    }

    let valid_sha256 = "d".repeat(64);
    let with_hash = sample_part(&valid_sha256, "");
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

#[test]
fn layered_profile_must_match_its_key_and_manifest_target() {
    let mut manifest = sample_manifest();
    ensure_layered_profile_targets(&manifest).unwrap();
    manifest.profiles.get_mut("cpu").unwrap().profile = "nvidia-cuda".to_string();
    assert!(ensure_layered_profile_targets(&manifest).is_err());
    manifest.profiles.get_mut("cpu").unwrap().profile = "cpu".to_string();
    manifest.arch = "arm64".to_string();
    assert!(ensure_layered_profile_targets(&manifest).is_err());
}

#[test]
fn list_layered_artifact_options_marks_only_a_published_recommendation() {
    let dir = tempfile::tempdir().unwrap();
    let manifest = sample_manifest();

    let options = list_layered_artifact_options(dir.path(), &manifest, Some("nvidia-cuda"));
    assert_eq!(options.iter().filter(|entry| entry.recommended).count(), 1);
    assert!(
        options
            .iter()
            .any(|entry| entry.recommended && entry.profile == "nvidia-cuda")
    );

    // A profile the manifest does not publish can never be recommended.
    let options = list_layered_artifact_options(dir.path(), &manifest, Some("amd-rocm"));
    assert_eq!(options.iter().filter(|entry| entry.recommended).count(), 0);

    // Without a safe option nothing is recommended.
    let options = list_layered_artifact_options(dir.path(), &manifest, None);
    assert_eq!(options.iter().filter(|entry| entry.recommended).count(), 0);
}

#[test]
fn overlay_swap_replaces_active_dir_and_failed_checksum_keeps_it() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let (first, first_sha) = overlay_archive(root, "overlay-a.tar.zst", "app.py");
    for bad_sha in ["", "   ", "deadbeef", &"z".repeat(64)] {
        assert!(
            matches!(
                extract_verified_overlay_atomic(&first, bad_sha, root, "hash-bad", "app.py", &[]),
                Err(RuntimeError::Integrity(_))
            ),
            "expected {bad_sha:?} to be rejected"
        );
    }
    let installed =
        extract_verified_overlay_atomic(&first, &first_sha, root, "hash-a", "app.py", &[]).unwrap();
    assert_eq!(fs::read_to_string(installed.join("app.py")).unwrap(), "# app\n");

    let stale_dir = root.join("overlays").join("hash-repair");
    fs::create_dir_all(&stale_dir).unwrap();
    fs::write(stale_dir.join("stale.txt"), b"partial-old").unwrap();
    let repaired =
        extract_verified_overlay_atomic(&first, &first_sha, root, "hash-repair", "app.py", &[])
            .unwrap();
    assert_eq!(repaired, stale_dir);
    assert_eq!(fs::read_to_string(repaired.join("app.py")).unwrap(), "# app\n");
    assert!(!repaired.join("stale.txt").exists());
    assert!(!PathBuf::from(format!("{}.tmp", repaired.to_string_lossy())).exists());
    assert!(!PathBuf::from(format!("{}.bak", repaired.to_string_lossy())).exists());

    let (second, second_sha) = overlay_archive(root, "overlay-b.tar.zst", "app.py");
    fs::write(&second, b"not a tar").unwrap();
    let failed = extract_verified_overlay_atomic(&second, &second_sha, root, "hash-b", "app.py", &[]);
    assert!(failed.is_err());
    assert!(!root.join("overlays").join("hash-b").exists());
    assert_eq!(fs::read_to_string(installed.join("app.py")).unwrap(), "# app\n");
    assert!(!PathBuf::from(format!("{}.tmp", installed.to_string_lossy())).exists());

    let corrupt = root.join("corrupt.tar.zst");
    write_tar_zst(&corrupt, &[("readme.txt", b"missing runtime files")]);
    let corrupt_sha = hex::encode(Sha256::digest(fs::read(&corrupt).unwrap()));
    let rejected =
        extract_verified_overlay_atomic(&corrupt, &corrupt_sha, root, "hash-c", "app.py", &[]);
    assert!(rejected.is_err());
    assert!(!root.join("overlays").join("hash-c").exists());
    assert!(!PathBuf::from(format!(
        "{}.tmp",
        root.join("overlays").join("hash-c").to_string_lossy()
    ))
    .exists());
    assert!(installed.join("overlay-manifest.json").is_file());
    assert!(!PathBuf::from(format!("{}.tmp", installed.to_string_lossy())).exists());
    assert!(!PathBuf::from(format!("{}.bak", installed.to_string_lossy())).exists());
}

#[test]
fn engine_extraction_rolls_back_staging_on_checksum_or_archive_failure() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let active = root.join("engines").join("v1-1.2.0").join("cpu");
    fs::create_dir_all(active.join("python")).unwrap();
    fs::write(active.join("python").join("python.exe"), b"previous-engine").unwrap();

    let good = root.join("good.tar.zst");
    write_tar_zst(&good, &[("python/python.exe", b"next-engine")]);
    let good_bytes = fs::read(&good).unwrap();
    let good_sha = hex::encode(Sha256::digest(&good_bytes));
    let part = sample_part(&good_sha, "");
    assert!(verify_part_checksum(&good, &part).is_ok());

    let tampered = root.join("tampered.tar.zst");
    fs::write(&tampered, b"broken").unwrap();
    assert!(matches!(
        verify_part_checksum(&tampered, &part),
        Err(RuntimeError::Integrity(_))
    ));
    let staging = PathBuf::from(format!("{}.tmp", active.to_string_lossy()));
    let failed = extract_layered_engine_parts(
        std::slice::from_ref(&tampered),
        &staging,
        Path::new("python/python.exe"),
    );
    assert!(failed.is_err());
    assert!(!staging.exists());
    assert_eq!(
        fs::read(active.join("python").join("python.exe")).unwrap(),
        b"previous-engine"
    );

    extract_layered_engine_parts(&[good], &staging, Path::new("python/python.exe")).unwrap();
    assert_eq!(fs::read(staging.join("python").join("python.exe")).unwrap(), b"next-engine");
    assert_eq!(
        fs::read(active.join("python").join("python.exe")).unwrap(),
        b"previous-engine"
    );
    let _ = fs::remove_dir_all(&staging);
}

#[tokio::test]
async fn local_archive_download_resumes_falls_back_and_handles_cancel_and_http_errors() {
    let dir = tempfile::tempdir().unwrap();
    let payload = b"layered-engine-part-bytes-0123456789";
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let body = payload.to_vec();
    std::thread::spawn(move || {
        for _ in 0..4 {
            let Ok((mut stream, _)) = listener.accept() else {
                break;
            };
            stream
                .set_read_timeout(Some(std::time::Duration::from_secs(5)))
                .unwrap();
            let mut collected = Vec::new();
            let mut buf = [0_u8; 512];
            loop {
                let read = stream.read(&mut buf).unwrap();
                if read == 0 {
                    break;
                }
                collected.extend_from_slice(&buf[..read]);
                if collected.windows(4).any(|window| window == b"\r\n\r\n") {
                    break;
                }
            }
            let header = String::from_utf8_lossy(&collected);
            let path = header
                .lines()
                .next()
                .and_then(|line| line.split_whitespace().nth(1))
                .unwrap_or("/");
            if path.contains("missing") {
                stream
                    .write_all(
                        b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    )
                    .unwrap();
                continue;
            }
            let start = if path.contains("no-range") {
                0
            } else {
                header
                    .lines()
                    .find_map(|line| {
                        let (name, value) = line.split_once(':')?;
                        if !name.eq_ignore_ascii_case("range") {
                            return None;
                        }
                        value
                            .trim()
                            .strip_prefix("bytes=")?
                            .split('-')
                            .next()?
                            .parse::<usize>()
                            .ok()
                    })
                    .unwrap_or(0)
            };
            let slice = &body[start.min(body.len())..];
            let response = if start > 0 {
                format!(
                    "HTTP/1.1 206 Partial Content\r\nContent-Length: {}\r\nContent-Range: bytes {start}-{}/{}\r\nConnection: close\r\n\r\n",
                    slice.len(),
                    body.len() - 1,
                    body.len()
                )
            } else {
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    slice.len()
                )
            };
            stream.write_all(response.as_bytes()).unwrap();
            stream.write_all(slice).unwrap();
        }
    });

    let client = reqwest::Client::new();
    let expected = payload.len() as u64;

    // 1. HTTP 206 resume from an existing partial file.
    let resumed = dir.path().join("resumed.tar.zst");
    fs::write(&resumed, &payload[..8]).unwrap();
    let mut final_transferred = 0_u64;
    download_once_with_resume_with_client(
        &client,
        &format!("http://{address}/engine.part0.tar.zst"),
        &resumed,
        expected,
        || false,
        |transferred, _| {
            final_transferred = transferred;
            Ok(())
        },
    )
    .await
    .unwrap();
    assert_eq!(fs::read(&resumed).unwrap(), payload);
    assert_eq!(final_transferred, expected);

    // 2. HTTP 200 fallback replaces stale partial bytes cleanly.
    let truncated = dir.path().join("fallback.tar.zst");
    fs::write(&truncated, b"STALE123").unwrap();
    download_once_with_resume_with_client(
        &client,
        &format!("http://{address}/no-range.tar.zst"),
        &truncated,
        expected,
        || false,
        |_, _| Ok(()),
    )
    .await
    .unwrap();
    assert_eq!(fs::read(&truncated).unwrap(), payload);

    // 3. HTTP 404 fails closed.
    let missing = dir.path().join("missing.tar.zst");
    let err = download_once_with_resume_with_client(
        &client,
        &format!("http://{address}/missing.tar.zst"),
        &missing,
        expected,
        || false,
        |_, _| Ok(()),
    )
    .await
    .unwrap_err();
    assert!(err.to_string().contains("HTTP 404"));

    // 4. Cancellation aborts mid-stream.
    let cancelled = dir.path().join("cancelled.tar.zst");
    let cancel_err = download_once_with_resume_with_client(
        &client,
        &format!("http://{address}/engine.part0.tar.zst"),
        &cancelled,
        expected,
        || true,
        |_, _| Ok(()),
    )
    .await
    .unwrap_err();
    assert!(cancel_err.to_string().contains("cancelled"));
}
