use std::{
    io::{Read, Write},
    sync::atomic::AtomicBool,
    time::Duration,
};

use sha2::{Digest, Sha256};

use super::super::release_manifest::UiBundleDescriptor;
use super::{
    HotswapHandle, StartupDecision, UiHotswapStateFile, accept_downloaded_ui_bundle,
    ack_ui_ready_in_dir, download_and_stage_ui_bundle_with_client, read_ui_state,
    resolve_startup_decision, stage_ui_bundle_in_dir, write_ui_state,
};
use super::super::release_manifest::crypto_tests::sign_bytes_for_test;

fn append_raw_ustar(archive_path: &std::path::Path, name: &str, bytes: &[u8]) {
    let file = std::fs::File::open(archive_path).unwrap();
    let reader = std::io::BufReader::new(file);
    let mut decoder = zstd::stream::read::Decoder::new(reader).unwrap();
    let mut raw = Vec::new();
    std::io::Read::read_to_end(&mut decoder, &mut raw).unwrap();
    if let Some(end) = raw.windows(1024).rposition(|window| window.iter().all(|byte| *byte == 0)) {
        raw.truncate(end);
    }
    let mut header = tar::Header::new_ustar();
    header.set_entry_type(tar::EntryType::Regular);
    header.set_mode(0o644);
    header.set_size(bytes.len() as u64);
    header.set_cksum();
    let mut block = *header.as_bytes();
    let name_bytes = name.as_bytes();
    block[..name_bytes.len()].copy_from_slice(name_bytes);
    block[name_bytes.len()] = 0;
    let checksum = block[..148]
        .iter()
        .chain([b' '; 8].iter())
        .chain(block[156..].iter())
        .fold(0_u32, |sum, byte| sum + u32::from(*byte));
    let checksum_text = format!("{checksum:06o}\0 ");
    block[148..156].copy_from_slice(checksum_text.as_bytes());
    raw.extend_from_slice(&block);
    raw.extend_from_slice(bytes);
    let padding = (512 - (bytes.len() % 512)) % 512;
    raw.extend(std::iter::repeat_n(0_u8, padding));
    raw.extend(std::iter::repeat_n(0_u8, 1024));
    let out = std::fs::File::create(archive_path).unwrap();
    let mut encoder = zstd::stream::write::Encoder::new(out, 3).unwrap();
    std::io::Write::write_all(&mut encoder, &raw).unwrap();
    encoder.finish().unwrap();
}

fn write_tar_zst(archive_path: &std::path::Path, files: &[(&str, &[u8])]) {
    let out = std::fs::File::create(archive_path).unwrap();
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

fn ui_archive(dir: &std::path::Path, name: &str, html: &str) -> (std::path::PathBuf, String) {
    let path = dir.join(name);
    write_tar_zst(&path, &[("index.html", html.as_bytes()), ("assets/app.js", b"ok")]);
    let digest = hex::encode(Sha256::digest(std::fs::read(&path).unwrap()));
    (path, digest)
}

fn signed_descriptor(
    file: &str,
    url: &str,
    payload: &[u8],
    sha256: &str,
    version: &str,
) -> (UiBundleDescriptor, String, String) {
    let (pubkey, signature) = sign_bytes_for_test(payload, version);
    let descriptor = UiBundleDescriptor {
        file: file.to_string(),
        url: url.to_string(),
        sha256: sha256.to_string(),
        size: payload.len() as u64,
        signature,
        native_abi_version: 1,
        min_native_version: "1.4.0".to_string(),
    };
    (descriptor, pubkey, sha256.to_string())
}

#[test]
fn stages_a_valid_bundle_and_rejects_bad_digest_traversal_and_missing_index() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("ui-bundles");
    let (archive, digest) = ui_archive(temp.path(), "ui.tar.zst", "<html>1.4.1</html>");

    let staged = stage_ui_bundle_in_dir(&root, &archive, &digest, "1.4.1", 1).unwrap();
    assert_eq!(
        std::fs::read_to_string(staged.join("index.html")).unwrap(),
        "<html>1.4.1</html>"
    );
    assert!(staged.join("assets/app.js").is_file());
    let state = read_ui_state(&root).unwrap();
    assert_eq!(state.active_version.as_deref(), Some("1.4.1"));
    assert_eq!(state.previous_version, None);
    assert!(state.pending_ack);
    assert_eq!(state.boot_failures, 0);
    assert_eq!(state.native_abi_version, 1);

    assert!(stage_ui_bundle_in_dir(&root, &archive, "00", "1.4.1", 1).is_err());
    let evil = temp.path().join("evil.tar.zst");
    write_tar_zst(&evil, &[("index.html", b"ok")]);
    append_raw_ustar(&evil, "../evil.txt", b"escaped");
    let evil_sha = hex::encode(Sha256::digest(std::fs::read(&evil).unwrap()));
    assert!(stage_ui_bundle_in_dir(&root, &evil, &evil_sha, "1.4.9", 1).is_err());
    assert!(!root.join("evil.txt").exists());
    assert!(!temp.path().join("evil.txt").exists());
    assert!(!root.join("bundles").join("1.4.9.tmp").exists());

    let bare = temp.path().join("bare.tar.zst");
    write_tar_zst(&bare, &[("assets/app.js", b"only")]);
    let bare_sha = hex::encode(Sha256::digest(std::fs::read(&bare).unwrap()));
    assert!(stage_ui_bundle_in_dir(&root, &bare, &bare_sha, "1.4.8", 1).is_err());
    assert!(!root.join("bundles").join("1.4.8.tmp").exists());
}

#[test]
fn ack_clears_pending_state_and_two_unacked_boots_roll_back() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("ui-bundles");
    let (first, first_sha) = ui_archive(temp.path(), "a.tar.zst", "<html>1.4.1</html>");
    stage_ui_bundle_in_dir(&root, &first, &first_sha, "1.4.1", 1).unwrap();
    assert!(ack_ui_ready_in_dir(&root));
    let acked = read_ui_state(&root).unwrap();
    assert_eq!(acked.active_version.as_deref(), Some("1.4.1"));
    assert!(!acked.pending_ack);
    assert_eq!(acked.boot_failures, 0);

    let (second, second_sha) = ui_archive(temp.path(), "b.tar.zst", "<html>1.4.2</html>");
    stage_ui_bundle_in_dir(&root, &second, &second_sha, "1.4.2", 1).unwrap();
    let staged = read_ui_state(&root).unwrap();
    assert_eq!(staged.previous_version.as_deref(), Some("1.4.1"));
    assert!(staged.pending_ack);

    let bundles = root.join("bundles");
    let mut state = read_ui_state(&root).unwrap();
    let first_boot = resolve_startup_decision(&mut state, &bundles, "1.4.0", 1);
    assert!(matches!(first_boot, StartupDecision::UseBundle { ref version, .. } if version == "1.4.2"));
    write_ui_state(&root, &state).unwrap();
    let second_boot = resolve_startup_decision(&mut state, &bundles, "1.4.0", 1);
    assert!(matches!(second_boot, StartupDecision::UseBundle { ref version, .. } if version == "1.4.1"));
    write_ui_state(&root, &state).unwrap();
    let persisted = read_ui_state(&root).unwrap();
    assert_eq!(persisted.active_version.as_deref(), Some("1.4.1"));
    assert!(!persisted.pending_ack);

    let handle = HotswapHandle::default();
    handle.resolve_startup_in_dir(root.parent().unwrap().to_path_buf(), "1.4.0", 1);
    assert_eq!(handle.active_version().as_deref(), Some("1.4.1"));
}

#[test]
fn rollback_uses_embedded_without_previous_or_on_abi_mismatch() {
    let temp = tempfile::tempdir().unwrap();
    let bundles = temp.path().join("bundles");
    std::fs::create_dir_all(bundles.join("1.4.2")).unwrap();
    std::fs::write(bundles.join("1.4.2/index.html"), "<html>bad</html>").unwrap();
    let mut state = UiHotswapStateFile {
        active_version: Some("1.4.2".to_string()),
        previous_version: None,
        pending_ack: true,
        boot_failures: 1,
        native_abi_version: 1,
    };
    let rolled = resolve_startup_decision(&mut state, &bundles, "1.4.0", 1);
    assert_eq!(
        rolled,
        StartupDecision::UseEmbedded {
            state_changed: true
        }
    );
    assert_eq!(state.active_version, None);

    state = UiHotswapStateFile {
        active_version: Some("1.4.2".to_string()),
        previous_version: Some("1.4.1".to_string()),
        pending_ack: false,
        boot_failures: 0,
        native_abi_version: 1,
    };
    let abi = resolve_startup_decision(&mut state, &bundles, "1.4.0", 2);
    assert_eq!(
        abi,
        StartupDecision::UseEmbedded {
            state_changed: true
        }
    );
    assert_eq!(state.native_abi_version, 2);
    assert_eq!(state.active_version, None);
}

fn read_http_request(stream: &mut std::net::TcpStream) -> (String, Vec<u8>) {
    let mut collected = Vec::new();
    let mut buf = [0_u8; 1024];
    let header_end = loop {
        let read = stream.read(&mut buf).unwrap();
        assert!(read > 0);
        collected.extend_from_slice(&buf[..read]);
        if let Some(pos) = collected.windows(4).position(|window| window == b"\r\n\r\n") {
            break pos + 4;
        }
    };
    let header = String::from_utf8(collected[..header_end].to_vec()).unwrap();
    let mut body = collected[header_end..].to_vec();
    let length = header
        .lines()
        .find_map(|line| {
            line.split_once(':')
                .filter(|(name, _)| name.eq_ignore_ascii_case("content-length"))
                .and_then(|(_, value)| value.trim().parse::<usize>().ok())
        })
        .unwrap_or(0);
    while body.len() < length {
        let read = stream.read(&mut buf).unwrap();
        body.extend_from_slice(&buf[..read]);
    }
    body.truncate(length);
    (header, body)
}

fn serve_resume(payload: Vec<u8>, sidecar_sig: Option<String>) -> String {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    std::thread::spawn(move || {
        for _ in 0..6 {
            let Ok((mut stream, _)) = listener.accept() else {
                break;
            };
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let (header, _) = read_http_request(&mut stream);
            let path = header
                .lines()
                .next()
                .and_then(|line| line.split_whitespace().nth(1))
                .unwrap_or("/");
            if path.contains("missing") {
                stream
                    .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .unwrap();
                continue;
            }
            if path.ends_with(".sig") {
                if let Some(sig) = sidecar_sig.as_deref() {
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        sig.len()
                    );
                    stream.write_all(response.as_bytes()).unwrap();
                    stream.write_all(sig.as_bytes()).unwrap();
                } else {
                    stream
                        .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        .unwrap();
                }
                continue;
            }
            let start = header
                .lines()
                .find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    if name.eq_ignore_ascii_case("range") {
                        value
                            .trim()
                            .strip_prefix("bytes=")?
                            .split('-')
                            .next()?
                            .parse::<usize>()
                            .ok()
                    } else {
                        None
                    }
                })
                .unwrap_or(0);
            let slice = &payload[start.min(payload.len())..];
            let status = if start > 0 {
                "206 Partial Content"
            } else {
                "200 OK"
            };
            let range = if start > 0 {
                format!(
                    "Content-Range: bytes {start}-{}/{}\r\n",
                    payload.len() - 1,
                    payload.len()
                )
            } else {
                String::new()
            };
            let response = format!(
                "HTTP/1.1 {status}\r\nContent-Length: {}\r\n{range}Connection: close\r\n\r\n",
                slice.len()
            );
            stream.write_all(response.as_bytes()).unwrap();
            stream.write_all(slice).unwrap();
        }
    });
    format!("http://{address}")
}

#[tokio::test]
async fn downloads_with_range_resume_verifies_and_stages() {
    let temp = tempfile::tempdir().unwrap();
    let (archive, digest) = ui_archive(temp.path(), "koma-ui-1.4.3.tar.zst", "<html>1.4.3</html>");
    let payload = std::fs::read(&archive).unwrap();
    let (descriptor_stub, pubkey, _) = signed_descriptor(
        "koma-ui-1.4.3.tar.zst",
        "http://127.0.0.1/placeholder",
        &payload,
        &digest,
        "1.4.3",
    );
    let base = serve_resume(payload.clone(), Some(descriptor_stub.signature.clone()));
    let descriptor = UiBundleDescriptor {
        url: format!("{base}/koma-ui-1.4.3.tar.zst"),
        signature: String::new(),
        ..descriptor_stub
    };
    let downloads = temp.path().join("downloads");
    std::fs::create_dir_all(&downloads).unwrap();
    let partial = downloads.join(&descriptor.file);
    std::fs::write(&partial, &payload[..payload.len() / 2]).unwrap();
    let root = temp.path().join("ui-bundles");
    let cancel = AtomicBool::new(false);
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap();
    let mut last_transferred = 0_u64;
    download_and_stage_ui_bundle_with_client(
        &client,
        &downloads,
        &root,
        &format!("{base}/koma-release-manifest.json"),
        &descriptor,
        "1.4.3",
        &pubkey,
        Some(&cancel),
        |transferred, _, _| {
            last_transferred = transferred;
        },
    )
    .await
    .unwrap();
    assert_eq!(last_transferred, payload.len() as u64);
    assert!(!partial.exists());
    let state = read_ui_state(&root).unwrap();
    assert_eq!(state.active_version.as_deref(), Some("1.4.3"));
    assert!(root.join("bundles/1.4.3/index.html").is_file());
}

#[tokio::test]
async fn download_cancel_http_error_and_bad_signature_fail_closed() {
    let temp = tempfile::tempdir().unwrap();
    let (archive, digest) = ui_archive(temp.path(), "koma-ui-1.4.4.tar.zst", "<html>1.4.4</html>");
    let payload = std::fs::read(&archive).unwrap();
    let base = serve_resume(payload.clone(), None);
    let (descriptor, pubkey, _) = signed_descriptor(
        "koma-ui-1.4.4.tar.zst",
        &format!("{base}/koma-ui-1.4.4.tar.zst"),
        &payload,
        &digest,
        "1.4.4",
    );
    let downloads = temp.path().join("downloads");
    let root = temp.path().join("ui-bundles");
    let manifest_url = format!("{base}/koma-release-manifest.json");
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap();

    let cancel = AtomicBool::new(true);
    let cancelled = download_and_stage_ui_bundle_with_client(
        &client,
        &downloads,
        &root,
        &manifest_url,
        &descriptor,
        "1.4.4",
        &pubkey,
        Some(&cancel),
        |_, _, _| {},
    )
    .await;
    assert!(cancelled.unwrap_err().contains("cancelled"));
    assert!(!root.join("bundles/1.4.4").exists());

    let missing = download_and_stage_ui_bundle_with_client(
        &client,
        &downloads,
        &root,
        &manifest_url,
        &UiBundleDescriptor {
            file: "missing.tar.zst".to_string(),
            url: format!("{base}/missing.tar.zst"),
            ..descriptor.clone()
        },
        "1.4.4",
        &pubkey,
        None,
        |_, _, _| {},
    )
    .await;
    assert!(missing.unwrap_err().contains("HTTP"));

    let bad = accept_downloaded_ui_bundle(
        &root,
        &archive,
        "not-a-signature",
        &digest,
        "1.4.4",
        1,
        &pubkey,
    )
    .await;
    assert!(bad.is_err());
    assert!(!root.join("bundles/1.4.4").exists());
}
