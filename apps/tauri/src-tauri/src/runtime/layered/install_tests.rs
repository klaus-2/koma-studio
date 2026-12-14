use std::io::Write;

use super::*;
use super::download::tests::{
    ScriptedHttpServer, fetch_outer, no_proxy_client, serve_range_or_full, test_retry_config,
    write_200, write_206, write_416,
};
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
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&cpu_python, fs::Permissions::from_mode(0o755)).unwrap();
    }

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
    let expected = payload.len() as u64;
    let body = payload.to_vec();
    let server = ScriptedHttpServer::spawn(3, move |_idx, req, stream| {
        if req.path.contains("missing") {
            stream
                .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .unwrap();
        } else if req.path.contains("no-range") {
            write_200(stream, &body);
        } else {
            serve_range_or_full(req, &body, stream);
        }
    });
    let client = no_proxy_client();

    // 1. HTTP 206 resume from an existing partial file through the outer production loop.
    let resumed = dir.path().join("resumed.tar.zst");
    fs::write(&resumed, &payload[..8]).unwrap();
    let mut final_transferred = 0_u64;
    download_file_with_resume_with_client(
        &client,
        &server.url("/engine.part0.tar.zst"),
        &resumed,
        expected,
        test_retry_config(),
        || false,
        |_, _| Ok(()),
        |transferred, _| {
            final_transferred = transferred;
            Ok(())
        },
        |_, _| Ok(()),
    )
    .await
    .unwrap();
    assert_eq!(fs::read(&resumed).unwrap(), payload);
    assert_eq!(final_transferred, expected);

    // 2. HTTP 200 fallback replaces stale partial bytes cleanly.
    let restarted = dir.path().join("fallback.tar.zst");
    fs::write(&restarted, b"STALE123").unwrap();
    fetch_outer(&client, &server.url("/no-range.tar.zst"), &restarted, expected)
        .await
        .unwrap();
    assert_eq!(fs::read(&restarted).unwrap(), payload);

    // 3. HTTP 404 fails closed without retrying.
    let missing = dir.path().join("missing.tar.zst");
    let err = fetch_outer(&client, &server.url("/missing.tar.zst"), &missing, expected)
        .await
        .unwrap_err();
    assert!(err.to_string().contains("HTTP 404"));

    // 4. Pre-cancelled outer loop aborts immediately without touching disk or issuing requests.
    let cancelled = dir.path().join("cancelled.tar.zst");
    fs::write(&cancelled, &payload[..8]).unwrap();
    let cancel_err = fetch_outer_cancel(
        &client,
        &server.url("/engine.part0.tar.zst"),
        &cancelled,
        expected,
        || true,
    )
    .await
    .unwrap_err();
    assert!(cancel_err.to_string().contains("cancelled"));
    assert_eq!(fs::read(&cancelled).unwrap(), &payload[..8]);

    let reqs = server.finish();
    assert_eq!(reqs.len(), 3);
    assert_eq!(reqs[0].single_range(), Some("bytes=8-"));
    assert_eq!(reqs[1].single_range(), Some("bytes=8-"));
    assert_eq!(reqs[2].single_range(), None);
}

#[tokio::test]
async fn http_206_incoherent_range_fails_closed_and_bounded_fallback_recovers() {
    let dir = tempfile::tempdir().unwrap();
    let payload = b"layered-engine-part-bytes-0123456789";
    let expected = payload.len() as u64;
    let client = no_proxy_client();

    // 1. Repeated bad 206 (shifted start) rejects append, stops after 1 bounded fallback (2 reqs).
    let body_a = payload.to_vec();
    let server_fail = ScriptedHttpServer::spawn(2, move |_idx, _req, stream| {
        write_206(stream, 0, body_a.len() - 1, body_a.len(), &body_a);
    });
    let bad_path = dir.path().join("bad-206.tar.zst");
    fs::write(&bad_path, &payload[..8]).unwrap();
    let err = fetch_outer(&client, &server_fail.url("/bad-206.tar.zst"), &bad_path, expected)
        .await
        .unwrap_err();
    assert!(matches!(err, RuntimeError::Integrity(_)));
    assert!(!bad_path.exists());
    let reqs = server_fail.finish();
    assert_eq!(reqs.len(), 2);
    assert_eq!(reqs[0].single_range(), Some("bytes=8-"));
    assert_eq!(reqs[1].single_range(), None);

    // 2. Invalid 206 on ranged request recovers via 1 bounded non-ranged 200 OK retry.
    let body_b = payload.to_vec();
    let server_recover = ScriptedHttpServer::spawn(2, move |idx, req, stream| {
        if idx == 0 {
            write_206(stream, 12, body_b.len() - 1, body_b.len(), &body_b[12..]);
        } else {
            serve_range_or_full(req, &body_b, stream);
        }
    });
    let recover_path = dir.path().join("recover-206.tar.zst");
    fs::write(&recover_path, b"STALE123").unwrap();
    fetch_outer(&client, &server_recover.url("/recover-206.tar.zst"), &recover_path, expected)
        .await
        .unwrap();
    assert_eq!(fs::read(&recover_path).unwrap(), payload);
    let rec_reqs = server_recover.finish();
    assert_eq!(rec_reqs.len(), 2);
    assert_eq!(rec_reqs[0].single_range(), Some("bytes=8-"));
    assert_eq!(rec_reqs[1].single_range(), None);
}

#[tokio::test]
async fn http_416_allows_single_full_retry_and_stops_without_looping() {
    let dir = tempfile::tempdir().unwrap();
    let payload = b"layered-engine-part-bytes-0123456789";
    let expected = payload.len() as u64;
    let client = no_proxy_client();

    // 1. 416 on ranged request -> discards partial and succeeds on single 200 OK full retry.
    let body_ok = payload.to_vec();
    let server_ok = ScriptedHttpServer::spawn(2, move |idx, req, stream| {
        if idx == 0 {
            write_416(stream, body_ok.len());
        } else {
            serve_range_or_full(req, &body_ok, stream);
        }
    });
    let recovered = dir.path().join("416-recover.tar.zst");
    fs::write(&recovered, b"STALE_PARTIAL").unwrap();
    fetch_outer(&client, &server_ok.url("/416-recover.tar.zst"), &recovered, expected)
        .await
        .unwrap();
    assert_eq!(fs::read(&recovered).unwrap(), payload);
    let ok_reqs = server_ok.finish();
    assert_eq!(ok_reqs.len(), 2);
    assert_eq!(ok_reqs[0].single_range(), Some("bytes=13-"));
    assert_eq!(ok_reqs[1].single_range(), None);

    // 2. Repeated 416 -> stops after bounded 1 fallback (2 requests total, no outer retry).
    let server_loop = ScriptedHttpServer::spawn(2, move |_idx, _req, stream| {
        write_416(stream, payload.len());
    });
    let stuck = dir.path().join("416-stuck.tar.zst");
    fs::write(&stuck, b"PARTIAL!").unwrap();
    let err = fetch_outer(&client, &server_loop.url("/416-stuck.tar.zst"), &stuck, expected)
        .await
        .unwrap_err();
    assert!(matches!(err, RuntimeError::Integrity(_)));
    assert!(!stuck.exists());
    let loop_reqs = server_loop.finish();
    assert_eq!(loop_reqs.len(), 2);
    assert_eq!(loop_reqs[0].single_range(), Some("bytes=8-"));
    assert_eq!(loop_reqs[1].single_range(), None);
}

async fn fetch_outer_cancel<C: FnMut() -> bool>(
    client: &reqwest::Client,
    url: &str,
    path: &Path,
    expected: u64,
    is_cancelled: C,
) -> Result<(), RuntimeError> {
    download_file_with_resume_with_client(
        client, url, path, expected, test_retry_config(), is_cancelled,
        |_, _| Ok(()), |_, _| Ok(()), |_, _| Ok(()),
    )
    .await
}

#[tokio::test]
async fn full_fallback_limit_is_cumulative_across_outer_retries() {
    let dir = tempfile::tempdir().unwrap();
    let payload = b"layered-engine-part-bytes-0123456789";
    let expected = payload.len() as u64;
    let client = no_proxy_client();

    // 1 & 2: Fallback makes partial progress (12 bytes) then drops TCP -> outer retry 2 resumes
    // from byte 12 and hits 416 / invalid 206 again -> fails closed (3 reqs, no 2nd fallback).
    for (label, send_416) in [("416-after-12b", true), ("206-after-12b", false)] {
        let body = payload.to_vec();
        let server = ScriptedHttpServer::spawn(3, move |idx, _req, stream| match idx {
            0 | 2 if send_416 => write_416(stream, body.len()),
            0 | 2 => write_206(stream, 0, body.len() - 1, body.len(), &body),
            1 => {
                let hdr = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                stream.write_all(hdr.as_bytes()).unwrap();
                stream.write_all(&body[..12]).unwrap();
            }
            other => panic!("unexpected extra fallback request {other} in {label}"),
        });
        let path = dir.path().join(format!("cumul-{label}.tar.zst"));
        fs::write(&path, b"STALE123").unwrap();
        let err = fetch_outer(&client, &server.url(&format!("/{label}")), &path, expected)
            .await
            .unwrap_err();
        assert!(matches!(err, RuntimeError::Integrity(_)), "case {label}");
        let reqs = server.finish();
        assert_eq!(reqs.len(), 3, "case {label}");
        assert_eq!(reqs[0].single_range(), Some("bytes=8-"));
        assert_eq!(reqs[1].single_range(), None);
        assert_eq!(reqs[2].single_range(), Some("bytes=12-"));
    }

    // 3 & 4: Fallback fails BEFORE writing any byte (0-byte drop after 200 headers leaving
    // existing == 0, and immediate TCP drop before headers) -> outer loop MUST fail closed
    // without issuing a 2nd full fallback (strictly 2 requests total).
    for (label, send_200_headers) in [("zero-bytes-after-headers", true), ("drop-before-headers", false)] {
        let body = payload.to_vec();
        let server = ScriptedHttpServer::spawn(2, move |idx, _req, stream| match idx {
            0 => write_416(stream, body.len()),
            1 => {
                if send_200_headers {
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    stream.write_all(hdr.as_bytes()).unwrap();
                }
                // Drop stream immediately without sending any body bytes.
            }
            other => panic!("unexpected 2nd fallback request {other} in {label}"),
        });
        let path = dir.path().join(format!("cumul-{label}.tar.zst"));
        fs::write(&path, b"STALE123").unwrap();
        let err = fetch_outer(&client, &server.url(&format!("/{label}")), &path, expected)
            .await
            .unwrap_err();
        assert!(matches!(err, RuntimeError::Integrity(_)), "case {label}");
        let reqs = server.finish();
        assert_eq!(reqs.len(), 2, "must not retry 2nd full fallback in {label}");
        assert_eq!(reqs[0].single_range(), Some("bytes=8-"));
        assert_eq!(reqs[1].single_range(), None);
    }
}

#[tokio::test]
async fn duplicate_headers_are_rejected_over_http_and_range_never_duplicates() {
    let dir = tempfile::tempdir().unwrap();
    let payload = b"layered-engine-part-bytes-0123456789";
    let expected = payload.len() as u64;
    let client = no_proxy_client();

    let body = payload.to_vec();
    let server = ScriptedHttpServer::spawn(3, move |idx, req, stream| match req.path.as_str() {
        // Duplicate Content-Range on 206 -> treated as invalid 206 -> bounded 200 OK fallback succeeds
        "/dup-cr" if idx == 0 => {
            let slice = &body[8..];
            let hdr = format!(
                "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 8-{}/{}\r\nContent-Range: bytes 8-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len() - 1,
                body.len(),
                body.len() - 1,
                body.len(),
                slice.len()
            );
            stream.write_all(hdr.as_bytes()).unwrap();
            stream.write_all(slice).unwrap();
        }
        "/dup-cr" => serve_range_or_full(req, &body, stream),
        // Duplicate Content-Length on 200 -> rejected immediately with Integrity
        "/dup-cl" => {
            let hdr = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len(),
                body.len()
            );
            stream.write_all(hdr.as_bytes()).unwrap();
            let _ = stream.write_all(&body);
        }
        other => panic!("unexpected path {other}"),
    });

    let p_cr = dir.path().join("dup-cr.tar.zst");
    fs::write(&p_cr, b"STALE123").unwrap();
    fetch_outer(&client, &server.url("/dup-cr"), &p_cr, expected)
        .await
        .unwrap();
    assert_eq!(fs::read(&p_cr).unwrap(), payload);

    let p_cl = dir.path().join("dup-cl.tar.zst");
    let err = fetch_outer(&client, &server.url("/dup-cl"), &p_cl, expected)
        .await
        .unwrap_err();
    assert!(matches!(err, RuntimeError::Integrity(_)));
    assert!(!p_cl.exists());

    let reqs = server.finish();
    assert_eq!(reqs.len(), 3);
    assert_eq!(reqs[0].ranges, vec!["bytes=8-".to_string()]);
    assert!(reqs[1].ranges.is_empty());
    assert!(reqs[2].ranges.is_empty());
}

#[tokio::test]
async fn truncation_and_excess_bytes_fail_closed_for_200_and_206() {
    let dir = tempfile::tempdir().unwrap();
    let payload = b"layered-engine-part-bytes-0123456789";
    let expected = payload.len() as u64;
    let client = no_proxy_client();
    let body = payload.to_vec();

    let server = ScriptedHttpServer::spawn(6, move |_idx, req, stream| match req.path.as_str() {
        "/trunc-cl" => stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nabcd").unwrap(),
        "/trunc-stream" => stream.write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nabcd").unwrap(),
        "/trunc-206" => {
            let hdr = format!("HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 8-{}/{}\r\nConnection: close\r\n\r\n", body.len() - 1, body.len());
            stream.write_all(hdr.as_bytes()).unwrap();
            stream.write_all(&body[8..13]).unwrap();
        }
        "/excess-cl" => {
            let extra = vec![b'X'; body.len() + 8];
            let hdr = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", extra.len());
            stream.write_all(hdr.as_bytes()).unwrap();
            let _ = stream.write_all(&extra);
        }
        "/excess-stream" => {
            stream.write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n").unwrap();
            let _ = stream.write_all(&vec![b'Y'; body.len() + 12]);
        }
        "/excess-206" => {
            let hdr = format!("HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 8-{}/{}\r\nConnection: close\r\n\r\n", body.len() - 1, body.len());
            stream.write_all(hdr.as_bytes()).unwrap();
            let _ = stream.write_all(&vec![b'Z'; body.len()]);
        }
        other => panic!("unexpected path {other}"),
    });

    for (endpoint, seed_partial, must_keep_partial) in [
        ("/trunc-cl", true, true),
        ("/trunc-stream", true, false),
        ("/trunc-206", true, false),
        ("/excess-cl", false, false),
        ("/excess-stream", false, false),
        ("/excess-206", true, false),
    ] {
        let path = dir.path().join(format!("{}.tar.zst", &endpoint[1..]));
        if seed_partial {
            fs::write(&path, &payload[..8]).unwrap();
        }
        let err = fetch_outer(&client, &server.url(endpoint), &path, expected)
            .await
            .unwrap_err();
        assert!(matches!(err, RuntimeError::Integrity(_)), "case {endpoint}");
        if must_keep_partial {
            assert_eq!(fs::read(&path).unwrap(), &payload[..8]);
        } else {
            assert!(!path.exists(), "corrupt file must be purged for {endpoint}");
        }
    }
    assert_eq!(server.finish().len(), 6);
}

#[tokio::test]
async fn cancellation_preserves_partial_on_416_invalid_206_and_during_full_fallback() {
    use std::sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc,
    };

    let dir = tempfile::tempdir().unwrap();
    let payload = b"0123456789abcdef-cancel-and-resume-payload-end-9876543210";
    let expected = payload.len() as u64;
    let client = no_proxy_client();

    // 1 & 2: Cancel arrives while awaiting 416 or invalid 206 -> MUST preserve existing partial
    // and exit without purging or issuing a fallback request.
    for (label, send_416) in [("416", true), ("bad-206", false)] {
        let cancelled = Arc::new(AtomicBool::new(false));
        let srv_cancel = Arc::clone(&cancelled);
        let body = payload.to_vec();
        let server = ScriptedHttpServer::spawn(1, move |_idx, _req, stream| {
            srv_cancel.store(true, Ordering::SeqCst);
            if send_416 {
                write_416(stream, body.len());
            } else {
                write_206(stream, 0, body.len() - 1, body.len(), &body);
            }
        });
        let path = dir.path().join(format!("cancel-before-purge-{label}.tar.zst"));
        fs::write(&path, &payload[..8]).unwrap();
        let chk = Arc::clone(&cancelled);
        let err = fetch_outer_cancel(&client, &server.url(&format!("/{label}")), &path, expected, move || {
            chk.load(Ordering::SeqCst)
        })
        .await
        .unwrap_err();
        assert!(err.to_string().contains("cancelled"), "case {label}");
        assert_eq!(fs::read(&path).unwrap(), &payload[..8], "partial lost on {label}");
        assert_eq!(server.finish().len(), 1, "must not issue fallback after cancel on {label}");
    }

    // 3: Cancel arrives WHILE AWAITING HEADERS of the full fallback (after 416) -> partial MUST
    // still exist during header wait and remain preserved on cancel without overwriting disk.
    let (entered_tx, entered_rx) = mpsc::channel::<()>();
    let (release_tx, release_rx) = mpsc::channel::<()>();
    let cancelled_hdr = Arc::new(AtomicBool::new(false));
    let body_hdr = payload.to_vec();
    let server_hdr = ScriptedHttpServer::spawn(2, move |idx, _req, stream| match idx {
        0 => write_416(stream, body_hdr.len()),
        1 => {
            let _ = entered_tx.send(());
            let _ = release_rx.recv_timeout(std::time::Duration::from_secs(5));
            write_200(stream, &body_hdr);
        }
        other => panic!("unexpected req {other}"),
    });
    let hdr_path = dir.path().join("cancel-fallback-headers.tar.zst");
    fs::write(&hdr_path, &payload[..8]).unwrap();
    let wait_path = hdr_path.clone();
    let wait_cancel = Arc::clone(&cancelled_hdr);
    let expected_prefix = payload[..8].to_vec();
    let waiter = std::thread::spawn(move || {
        entered_rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
        assert_eq!(
            fs::read(&wait_path).unwrap(),
            expected_prefix,
            "partial must not be purged before fallback headers arrive"
        );
        wait_cancel.store(true, Ordering::SeqCst);
        let _ = release_tx.send(());
    });
    let chk_hdr = Arc::clone(&cancelled_hdr);
    let err = fetch_outer_cancel(&client, &server_hdr.url("/cancel-fb-hdr"), &hdr_path, expected, move || {
        chk_hdr.load(Ordering::SeqCst)
    })
    .await
    .unwrap_err();
    waiter.join().unwrap();
    assert!(err.to_string().contains("cancelled"));
    assert_eq!(fs::read(&hdr_path).unwrap(), &payload[..8]);
    let hdr_reqs = server_hdr.finish();
    assert_eq!(hdr_reqs.len(), 2);
    assert_eq!(hdr_reqs[0].single_range(), Some("bytes=8-"));
    assert_eq!(hdr_reqs[1].single_range(), None);

    // 4: Cancel mid-stream DURING full fallback (after 416) -> flushes valid prefix downloaded
    // during fallback without retrying, and next call resumes cleanly via 206.
    let (cancel_tx, cancel_rx) = mpsc::channel::<()>();
    let in_fallback = Arc::new(AtomicBool::new(false));
    let srv_fb = Arc::clone(&in_fallback);
    let body = payload.to_vec();
    let server = ScriptedHttpServer::spawn(3, move |idx, req, stream| match idx {
        0 => write_416(stream, body.len()),
        1 => {
            srv_fb.store(true, Ordering::SeqCst);
            let hdr = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            stream.write_all(hdr.as_bytes()).unwrap();
            stream.write_all(&body[..16]).unwrap();
            stream.flush().unwrap();
            let _ = cancel_rx.recv_timeout(std::time::Duration::from_secs(5));
        }
        2 => serve_range_or_full(req, &body, stream),
        other => panic!("unexpected req {other}"),
    });

    let target = dir.path().join("cancel-during-fallback.tar.zst");
    fs::write(&target, b"STALE123").unwrap();
    let fb_checks = Arc::new(AtomicUsize::new(0));
    let checks_clone = Arc::clone(&fb_checks);
    let chk_fb = Arc::clone(&in_fallback);
    let tx_clone = cancel_tx.clone();
    let err = fetch_outer_cancel(&client, &server.url("/cancel-fallback.tar.zst"), &target, expected, move || {
        if !chk_fb.load(Ordering::SeqCst) {
            return false;
        }
        let n = checks_clone.fetch_add(1, Ordering::SeqCst) + 1;
        if n >= 5 {
            let _ = tx_clone.send(());
            true
        } else {
            false
        }
    })
    .await
    .unwrap_err();
    assert!(err.to_string().contains("cancelled"));

    let partial = fs::read(&target).unwrap();
    assert!(!partial.is_empty() && partial.len() < payload.len());
    assert!(payload.starts_with(&partial));

    fetch_outer(&client, &server.url("/cancel-fallback.tar.zst"), &target, expected)
        .await
        .unwrap();
    assert_eq!(fs::read(&target).unwrap(), payload);
    let reqs = server.finish();
    assert_eq!(reqs.len(), 3);
    assert_eq!(reqs[0].single_range(), Some("bytes=8-"));
    assert_eq!(reqs[1].single_range(), None);
    assert_eq!(reqs[2].single_range(), Some(format!("bytes={}-", partial.len()).as_str()));
}

#[tokio::test]
async fn engine_and_overlay_digest_failure_rolls_back_and_recovers_on_second_attempt() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let cache = root.join("cache");
    fs::create_dir_all(&cache).unwrap();

    let active_engine = root.join("engines").join("v1-1.2.0").join("cpu");
    fs::create_dir_all(active_engine.join("python")).unwrap();
    fs::write(active_engine.join("python").join("python.exe"), b"previous-engine").unwrap();
    let (prev_overlay_src, prev_overlay_sha) = overlay_archive(root, "prev-overlay.tar.zst", "app.py");
    let active_overlay = extract_verified_overlay_atomic(
        &prev_overlay_src, &prev_overlay_sha, root, "hash-prev", "app.py", &[],
    )
    .unwrap();

    let next_engine_src = root.join("next-engine-src.tar.zst");
    write_tar_zst(&next_engine_src, &[("python/python.exe", b"next-engine")]);
    let engine_bytes = fs::read(&next_engine_src).unwrap();
    let engine_part = LayeredArtifactPart {
        file: "engine.part0.tar.zst".to_string(),
        url: "http://127.0.0.1/engine.part0.tar.zst".to_string(),
        size: engine_bytes.len() as u64,
        sha256: hex::encode(Sha256::digest(&engine_bytes)),
        sha512: base64::engine::general_purpose::STANDARD.encode(Sha512::digest(&engine_bytes)),
    };

    let next_overlay_src = root.join("next-overlay-src.tar.zst");
    let assets = br#"{"models":{"osd":{"assets":[{"path":"osd.onnx","sha256":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","size":128}]}}}"#;
    write_tar_zst(
        &next_overlay_src,
        &[
            ("app.py", b"# next overlay\n"),
            ("overlay-manifest.json", br#"{"appVersion":"1.6.0"}"#),
            ("models/manifests/model-assets.json", assets),
        ],
    );
    let overlay_bytes = fs::read(&next_overlay_src).unwrap();
    let overlay_sha256 = hex::encode(Sha256::digest(&overlay_bytes));
    let overlay_sha512 =
        base64::engine::general_purpose::STANDARD.encode(Sha512::digest(&overlay_bytes));

    let srv_engine = engine_bytes.clone();
    let srv_overlay = overlay_bytes.clone();
    let server = ScriptedHttpServer::spawn(4, move |_idx, req, stream| match req.path.as_str() {
        "/engine.part0.tar.zst" => serve_range_or_full(req, &srv_engine, stream),
        "/overlay.tar.zst" => serve_range_or_full(req, &srv_overlay, stream),
        other => panic!("unexpected request path {other}"),
    });
    let client = no_proxy_client();

    // Engine Attempt 1 -> corrupted partial fails SHA-256 -> purged, active engine preserved
    let engine_cache = cache.join("engine.part0.tar.zst");
    fs::write(&engine_cache, b"CORRUPT!").unwrap();
    fetch_outer(&client, &server.url("/engine.part0.tar.zst"), &engine_cache, engine_part.size)
        .await
        .unwrap();
    assert!(matches!(
        verify_downloaded_part_or_purge(&engine_cache, &engine_part),
        Err(RuntimeError::Integrity(_))
    ));
    assert!(!engine_cache.exists());
    assert_eq!(
        fs::read(active_engine.join("python").join("python.exe")).unwrap(),
        b"previous-engine"
    );

    // Engine Attempt 2 -> clean full download passes digest -> activates via two-phase swap
    fetch_outer(&client, &server.url("/engine.part0.tar.zst"), &engine_cache, engine_part.size)
        .await
        .unwrap();
    verify_downloaded_part_or_purge(&engine_cache, &engine_part).unwrap();
    let engine_staging = PathBuf::from(format!("{}.tmp", active_engine.to_string_lossy()));
    extract_layered_engine_parts(&[engine_cache], &engine_staging, Path::new("python/python.exe")).unwrap();
    swap_dir_two_phase(&engine_staging, &active_engine).unwrap();
    assert_eq!(fs::read(active_engine.join("python/python.exe")).unwrap(), b"next-engine");

    // Overlay Attempt 1 -> corrupted partial fails digest -> purged, active overlay preserved
    let overlay_cache = cache.join("overlay.tar.zst");
    let verify_overlay = || {
        verify_and_extract_overlay_or_purge(
            &overlay_cache,
            overlay_bytes.len() as u64,
            &overlay_sha256,
            &overlay_sha512,
            root,
            "hash-next",
            "app.py",
            &[],
            "overlay.tar.zst",
        )
    };
    fs::write(&overlay_cache, b"BADPREFX").unwrap();
    fetch_outer(&client, &server.url("/overlay.tar.zst"), &overlay_cache, overlay_bytes.len() as u64)
        .await
        .unwrap();
    assert!(matches!(verify_overlay(), Err(RuntimeError::Integrity(_))));
    assert!(!overlay_cache.exists());
    assert!(!root.join("overlays").join("hash-next").exists());
    assert_eq!(fs::read_to_string(active_overlay.join("app.py")).unwrap(), "# app\n");

    // Overlay Attempt 2 -> clean full download passes digest -> activates atomically
    fetch_outer(&client, &server.url("/overlay.tar.zst"), &overlay_cache, overlay_bytes.len() as u64)
        .await
        .unwrap();
    let next_overlay = verify_overlay().unwrap();
    assert!(!overlay_cache.exists());
    assert_eq!(fs::read_to_string(next_overlay.join("app.py")).unwrap(), "# next overlay\n");

    let reqs = server.finish();
    assert_eq!(reqs.len(), 4);
    assert_eq!(reqs[0].single_range(), Some("bytes=8-"));
    assert_eq!(reqs[1].single_range(), None);
    assert_eq!(reqs[2].single_range(), Some("bytes=8-"));
    assert_eq!(reqs[3].single_range(), None);
}
