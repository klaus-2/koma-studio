use super::super::manifest::read_layered_state;
use super::*;

fn create_valid_overlay_dir(root: &Path, hash: &str, app_version: &str, engine_abi: &str) {
    let dir = overlay_install_dir(root, hash).unwrap();
    fs::create_dir_all(dir.join("models/manifests")).unwrap();
    fs::write(dir.join("app.py"), "# app").unwrap();
    let valid_assets = serde_json::json!({
        "models": {
            "osd_script_router": {
                "assets": [{
                    "path": "osd_lstm.onnx",
                    "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
                    "size": 128
                }],
                "totalBytes": 128
            }
        }
    });
    fs::write(
        dir.join("models/manifests/model-assets.json"),
        serde_json::to_string(&valid_assets).unwrap(),
    )
    .unwrap();
    let manifest = serde_json::json!({
        "schemaVersion": 3,
        "overlayHash": hash,
        "appVersion": app_version,
        "engineAbi": engine_abi,
        "entry": "app.py",
    });
    fs::write(
        dir.join("overlay-manifest.json"),
        serde_json::to_string_pretty(&manifest).unwrap(),
    )
    .unwrap();
}

fn sample_state(active_hash: &str) -> LayeredStateLedger {
    LayeredStateLedger {
        schema_version: 3,
        active_profile: "nvidia-cuda".to_string(),
        engine_abi: "v1".to_string(),
        engine_version: "1.0.0".to_string(),
        python_entry: "python.exe".to_string(),
        active_overlay_hash: active_hash.to_string(),
        overlay_app_version: String::new(),
        requirements_sha256: None,
        updated_at: 100,
    }
}

fn sample_bundled(hash: &str, app_version: &str, engine_abi: &str) -> BundledOverlayMetadata {
    BundledOverlayMetadata {
        schema_version: 3,
        overlay_hash: hash.to_string(),
        content_sha256: String::new(),
        app_version: app_version.to_string(),
        engine_abi: engine_abi.to_string(),
        file: format!("koma-backend-overlay-{hash}.tar.zst"),
        sha256: String::new(),
        size: 1024,
        entry: "app.py".to_string(),
        required_files: vec!["models/manifests/model-assets.json".to_string()],
        requirements_sha256: None,
    }
}

fn write_bundled_overlay_pair(dir: &Path, hash: &str, app_version: &str, app_body: &[u8]) {
    use sha2::{Digest, Sha256};

    fs::create_dir_all(dir).unwrap();
    let archive_path = dir.join(BUNDLED_OVERLAY_ARCHIVE_NAME);
    let assets = br#"{"models":{"osd":{"assets":[{"path":"osd.onnx","sha256":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","size":128}]}}}"#;
    let overlay_manifest = format!(
        r#"{{"schemaVersion":3,"overlayHash":"{hash}","appVersion":"{app_version}","engineAbi":"v1","entry":"app.py"}}"#
    );
    let out = fs::File::create(&archive_path).unwrap();
    let encoder = zstd::stream::write::Encoder::new(out, 3).unwrap();
    let mut builder = tar::Builder::new(encoder);
    for (name, bytes) in [
        ("app.py", app_body),
        ("overlay-manifest.json", overlay_manifest.as_bytes()),
        ("models/manifests/model-assets.json", assets.as_slice()),
    ] {
        let mut header = tar::Header::new_ustar();
        header.set_entry_type(tar::EntryType::Regular);
        header.set_mode(0o644);
        header.set_size(bytes.len() as u64);
        header.set_cksum();
        builder.append_data(&mut header, name, bytes).unwrap();
    }
    builder.into_inner().unwrap().finish().unwrap();

    let archive_bytes = fs::read(&archive_path).unwrap();
    let sha256 = hex::encode(Sha256::digest(&archive_bytes));
    let meta = serde_json::json!({
        "schemaVersion": 3,
        "overlayHash": hash,
        "appVersion": app_version,
        "engineAbi": "v1",
        "file": BUNDLED_OVERLAY_ARCHIVE_NAME,
        "sha256": sha256,
        "size": archive_bytes.len(),
        "entry": "app.py",
        "requiredFiles": ["models/manifests/model-assets.json"]
    });
    fs::write(
        dir.join(BUNDLED_OVERLAY_META_NAME),
        serde_json::to_string_pretty(&meta).unwrap(),
    )
    .unwrap();
}

/// Enforces OS-level read-only permissions on directories and files, restoring them on `Drop`
/// so temporary directories always clean up cleanly even if an assertion panics.
struct ReadOnlyBundleGuard {
    dirs: Vec<PathBuf>,
    files: Vec<PathBuf>,
}

impl ReadOnlyBundleGuard {
    fn lock(dirs: Vec<PathBuf>, files: Vec<PathBuf>) -> Self {
        for file in &files {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(file, fs::Permissions::from_mode(0o444)).unwrap();
            }
            #[cfg(windows)]
            {
                let mut perms = fs::metadata(file).unwrap().permissions();
                perms.set_readonly(true);
                fs::set_permissions(file, perms).unwrap();
            }
        }
        // Lock child directories before parent directories so child chmod/icacls succeeds.
        for dir in dirs.iter().rev() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(dir, fs::Permissions::from_mode(0o555)).unwrap();
            }
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                let status = std::process::Command::new("icacls")
                    .arg(dir)
                    .args(["/deny", "*S-1-1-0:(WD,AD,DC)"])
                    .creation_flags(0x08000000)
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .status()
                    .expect("run icacls /deny on bundle dir");
                assert!(status.success(), "icacls /deny failed on {}", dir.display());
            }
        }
        Self { dirs, files }
    }
}

impl Drop for ReadOnlyBundleGuard {
    fn drop(&mut self) {
        // Unlock parent directories first, then children, then files.
        for dir in &self.dirs {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o755));
            }
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                let _ = std::process::Command::new("icacls")
                    .arg(dir)
                    .args(["/remove:d", "*S-1-1-0"])
                    .creation_flags(0x08000000)
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .status();
            }
        }
        for file in &self.files {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(file, fs::Permissions::from_mode(0o644));
            }
            #[cfg(windows)]
            {
                if let Ok(meta) = fs::metadata(file) {
                    let mut perms = meta.permissions();
                    #[allow(clippy::permissions_set_readonly_false)]
                    perms.set_readonly(false);
                    let _ = fs::set_permissions(file, perms);
                }
            }
        }
    }
}

fn create_dir_symlink(link: &Path, target: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).unwrap();
    #[cfg(windows)]
    std::os::windows::fs::symlink_dir(target, link).unwrap();
}

fn create_file_symlink(link: &Path, target: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).unwrap();
    #[cfg(windows)]
    std::os::windows::fs::symlink_file(target, link).unwrap();
}

#[test]
fn promotes_bundled_overlay_when_newer_and_persists_state() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    create_valid_overlay_dir(root, "hash150", "1.5.0", "v1");
    create_valid_overlay_dir(root, "hash160", "1.6.0", "v1");

    let mut state = sample_state("hash150");
    let bundled = sample_bundled("hash160", "1.6.0", "v1");

    let promoted = promote_bundled_overlay_if_newer(root, &mut state, &bundled).unwrap();
    assert!(promoted);
    assert_eq!(state.active_overlay_hash, "hash160");
    let persisted = read_layered_state(root).unwrap().unwrap();
    assert_eq!(persisted.active_overlay_hash, "hash160");
}

#[test]
fn does_not_downgrade_newer_ota_overlay() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    create_valid_overlay_dir(root, "hash151", "1.5.1", "v1");
    create_valid_overlay_dir(root, "hash150", "1.5.0", "v1");

    let mut state = sample_state("hash151");
    let bundled = sample_bundled("hash150", "1.5.0", "v1");

    let promoted = promote_bundled_overlay_if_newer(root, &mut state, &bundled).unwrap();
    assert!(!promoted);
    assert_eq!(state.active_overlay_hash, "hash151");
}

#[test]
fn does_not_promote_when_engine_abi_differs() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    create_valid_overlay_dir(root, "hash150", "1.5.0", "v1");
    create_valid_overlay_dir(root, "hash200", "2.0.0", "v2");

    let mut state = sample_state("hash150");
    let bundled = sample_bundled("hash200", "2.0.0", "v2");

    let promoted = promote_bundled_overlay_if_newer(root, &mut state, &bundled).unwrap();
    assert!(!promoted);
    assert_eq!(state.active_overlay_hash, "hash150");
}

#[test]
fn promotes_when_active_overlay_dir_is_missing_or_invalid() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    create_valid_overlay_dir(root, "hash160", "1.6.0", "v1");

    let mut state = sample_state("missing150");
    let bundled = sample_bundled("hash160", "1.6.0", "v1");

    let promoted = promote_bundled_overlay_if_newer(root, &mut state, &bundled).unwrap();
    assert!(promoted);
    assert_eq!(state.active_overlay_hash, "hash160");
}

#[test]
fn noop_when_hashes_match() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    create_valid_overlay_dir(root, "hash150", "1.5.0", "v1");

    let mut state = sample_state("hash150");
    let bundled = sample_bundled("hash150", "1.5.0", "v1");

    let promoted = promote_bundled_overlay_if_newer(root, &mut state, &bundled).unwrap();
    assert!(!promoted);
    assert_eq!(state.active_overlay_hash, "hash150");
}

#[test]
fn rejects_overlay_with_empty_model_assets_manifest() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    create_valid_overlay_dir(root, "hash_empty", "1.6.0", "v1");
    let dir = overlay_install_dir(root, "hash_empty").unwrap();
    fs::write(dir.join("models/manifests/model-assets.json"), "{}").unwrap();
    assert!(!is_overlay_dir_valid(
        &dir,
        "app.py",
        &["models/manifests/model-assets.json".to_string()]
    ));
}

#[test]
fn does_not_promote_bundled_overlay_with_incompatible_requirements() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    create_valid_overlay_dir(root, "hash150", "1.5.0", "v1");
    create_valid_overlay_dir(root, "hash160", "1.6.0", "v1");
    let active_dir = overlay_install_dir(root, "hash150").unwrap();
    let manifest_path = active_dir.join("overlay-manifest.json");
    let mut manifest: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&manifest_path).unwrap()).unwrap();
    manifest["requirementsSha256"] = serde_json::json!("aaa");
    fs::write(&manifest_path, serde_json::to_string(&manifest).unwrap()).unwrap();

    let mut state = sample_state("hash150");
    state.requirements_sha256 = Some("aaa".to_string());
    let mut bundled = sample_bundled("hash160", "1.6.0", "v1");
    bundled.requirements_sha256 = Some("bbb".to_string());

    assert!(!should_promote_bundled_overlay(&state, &bundled, &active_dir));
    assert!(!promote_bundled_overlay_if_newer(root, &mut state, &bundled).unwrap());
}

#[test]
fn resolves_direct_standard_and_nested_resource_roots_and_unifies_aux_root() {
    for (label, segments) in [
        ("standard", &["resources"][..]),
        ("direct", &[][..]),
        ("nested", &["sub", "dir"][..]),
    ] {
        let temp = tempfile::tempdir().unwrap();
        let res_dir = temp.path().join("KŌMA Estúdio").join("Área de Recursos");
        let pair_dir = segments.iter().fold(res_dir.clone(), |acc, seg| acc.join(seg));
        write_bundled_overlay_pair(&pair_dir, "hash171", "1.7.1", b"# bundled\n");
        fs::create_dir_all(pair_dir.join("reference_images")).unwrap();

        let loc = ResourceLocations {
            resource_dir: Some(res_dir),
            current_dir: None,
            is_dev: false,
        };
        let found = discover_bundled_overlay_in(&loc);
        let BundledOverlayLookup::Found(pair) = found else {
            panic!("expected Found for {label}, got {found:?}");
        };
        assert_eq!(pair.resources_root, pair_dir, "case {label}");
        assert_eq!(
            resolve_resources_root_in(&loc),
            Some(pair_dir.clone()),
            "aux root {label}"
        );
    }
}

#[test]
fn packaged_ignores_conflicting_cwd_while_dev_prefers_resource_dir_then_cwd() {
    let temp = tempfile::tempdir().unwrap();
    let res_dir = temp.path().join("bundle").join("Recursos Ômega");
    let cwd_dir = temp.path().join("cwd-conflitante");

    write_bundled_overlay_pair(&cwd_dir.join("resources"), "cwd_evil", "9.9.9", b"# cwd\n");
    fs::create_dir_all(cwd_dir.join("resources").join("reference_images")).unwrap();

    // Packaged with empty resource_dir MUST NOT fall back to CWD
    fs::create_dir_all(&res_dir).unwrap();
    let packaged_empty = ResourceLocations {
        resource_dir: Some(res_dir.clone()),
        current_dir: Some(cwd_dir.clone()),
        is_dev: false,
    };
    assert_eq!(
        discover_bundled_overlay_in(&packaged_empty),
        BundledOverlayLookup::NotFound
    );
    assert_eq!(resolve_resources_root_in(&packaged_empty), Some(res_dir.clone()));

    // Dev with empty resource_dir MAY fall back to CWD/resources
    let dev_fallback = ResourceLocations {
        resource_dir: Some(res_dir.clone()),
        current_dir: Some(cwd_dir.clone()),
        is_dev: true,
    };
    let (dev_meta, _) = read_bundled_overlay_metadata_in(&dev_fallback).unwrap().unwrap();
    assert_eq!(dev_meta.overlay_hash, "cwd_evil");

    // Once resource_dir has a valid pair, BOTH packaged and dev pick resource_dir over CWD
    write_bundled_overlay_pair(&res_dir.join("resources"), "bundle_ok", "1.7.1", b"# ok\n");
    for is_dev in [false, true] {
        let loc = ResourceLocations {
            resource_dir: Some(res_dir.clone()),
            current_dir: Some(cwd_dir.clone()),
            is_dev,
        };
        let (meta, _) = read_bundled_overlay_metadata_in(&loc).unwrap().unwrap();
        assert_eq!(meta.overlay_hash, "bundle_ok", "is_dev={is_dev}");
        assert_eq!(resolve_resources_root_in(&loc), Some(res_dir.join("resources")));
    }
}

#[test]
fn read_only_unicode_bundle_seeds_into_writable_runtimes_and_preserves_newer_ota() {
    let temp = tempfile::tempdir().unwrap();
    let res_dir = temp.path().join("KŌMA Estúdio (RO)").join("Recursos Áudio");
    let pair_dir = res_dir.join("resources");
    let runtimes_root = temp.path().join("writable-app-data").join("mini-backend-runtimes");
    write_bundled_overlay_pair(&pair_dir, "bundled170", "1.7.0", b"# bundled 1.7.0\n");

    let meta_path = pair_dir.join(BUNDLED_OVERLAY_META_NAME);
    let archive_path = pair_dir.join(BUNDLED_OVERLAY_ARCHIVE_NAME);
    let entries_before: Vec<PathBuf> = fs::read_dir(&pair_dir)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect();

    // Lock BOTH directories (res_dir and pair_dir) AND the bundled files as truly read-only.
    let _ro_guard = ReadOnlyBundleGuard::lock(
        vec![res_dir.clone(), pair_dir.clone()],
        vec![meta_path, archive_path],
    );

    // Prove the OS genuinely blocks writes inside both the bundle root and resources subdir.
    assert!(
        fs::write(res_dir.join(".write-probe"), b"denied").is_err(),
        "bundle root must reject writes while locked read-only"
    );
    assert!(
        fs::write(pair_dir.join(".write-probe"), b"denied").is_err(),
        "bundle resources dir must reject writes while locked read-only"
    );

    let loc = ResourceLocations {
        resource_dir: Some(res_dir.clone()),
        current_dir: None,
        is_dev: false,
    };
    let seeded_hash = ensure_bundled_overlay_seeded_in(&loc, &runtimes_root)
        .unwrap()
        .expect("bundled overlay must seed from truly read-only Unicode bundle");
    assert_eq!(seeded_hash, "bundled170");

    // Re-prove the bundle stayed un-writable and untouched throughout the full seeding flow.
    assert!(
        fs::write(pair_dir.join(".write-probe-after"), b"denied").is_err(),
        "bundle dir must still reject writes after seeding"
    );
    let entries_after: Vec<PathBuf> = fs::read_dir(&pair_dir)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect();
    assert_eq!(entries_before, entries_after, "bundle dir entries must remain unchanged");

    // Newer valid OTA overlay (1.7.2) MUST remain active over bundled (1.7.0).
    create_valid_overlay_dir(&runtimes_root, "ota172", "1.7.2", "v1");
    let (bundled_meta, _) = read_bundled_overlay_metadata_in(&loc).unwrap().unwrap();
    let mut state = sample_state("ota172");
    assert!(!promote_bundled_overlay_if_newer(&runtimes_root, &mut state, &bundled_meta).unwrap());
    assert_eq!(state.active_overlay_hash, "ota172");

    // If active OTA dir is missing/invalid, verified bundled overlay takes over as fallback.
    let mut broken_state = sample_state("missing_ota");
    assert!(promote_bundled_overlay_if_newer(&runtimes_root, &mut broken_state, &bundled_meta).unwrap());
    assert_eq!(broken_state.active_overlay_hash, "bundled170");
}

#[test]
fn incomplete_bundled_overlay_pair_reports_integrity_diagnostic() {
    let temp = tempfile::tempdir().unwrap();
    let res_dir = temp.path().join("bundle");
    let pair_dir = res_dir.join("resources");
    fs::create_dir_all(&pair_dir).unwrap();

    // Only metadata, missing archive
    fs::write(pair_dir.join(BUNDLED_OVERLAY_META_NAME), "{}").unwrap();
    let loc = ResourceLocations {
        resource_dir: Some(res_dir.clone()),
        current_dir: None,
        is_dev: false,
    };
    let err = read_bundled_overlay_metadata_in(&loc).unwrap_err();
    assert!(matches!(err, RuntimeError::Integrity(_)));
    assert!(err.to_string().contains(BUNDLED_OVERLAY_ARCHIVE_NAME));

    // Only archive, missing metadata
    fs::remove_file(pair_dir.join(BUNDLED_OVERLAY_META_NAME)).unwrap();
    fs::write(pair_dir.join(BUNDLED_OVERLAY_ARCHIVE_NAME), b"fake").unwrap();
    let err = read_bundled_overlay_metadata_in(&loc).unwrap_err();
    assert!(matches!(err, RuntimeError::Integrity(_)));
    assert!(err.to_string().contains(BUNDLED_OVERLAY_META_NAME));

    // If a sibling valid candidate in resource_dir has a complete pair, recover cleanly.
    write_bundled_overlay_pair(&res_dir, "direct_ok", "1.7.1", b"# direct\n");
    let (meta, _) = read_bundled_overlay_metadata_in(&loc).unwrap().unwrap();
    assert_eq!(meta.overlay_hash, "direct_ok");
}

#[test]
fn rejects_symlink_escape_in_direct_candidates_pair_files_and_enforces_depth_4() {
    // (a) Direct candidate `resource_dir/resources` is a symlink escaping outside the bundle root.
    let temp = tempfile::tempdir().unwrap();
    let outside = temp.path().join("outside-bundle");
    write_bundled_overlay_pair(&outside, "escaped_dir", "9.0.0", b"# escaped\n");
    fs::create_dir_all(outside.join("reference_images")).unwrap();

    let res_dir = temp.path().join("packaged-bundle");
    fs::create_dir_all(&res_dir).unwrap();
    let linked_resources = res_dir.join("resources");
    create_dir_symlink(&linked_resources, &outside);

    let loc_dir_link = ResourceLocations {
        resource_dir: Some(res_dir.clone()),
        current_dir: None,
        is_dev: false,
    };
    assert!(
        !candidate_resource_roots(&loc_dir_link).contains(&linked_resources),
        "symlinked direct candidate resource_dir/resources must be excluded"
    );
    assert_eq!(discover_bundled_overlay_in(&loc_dir_link), BundledOverlayLookup::NotFound);
    assert_eq!(resolve_resources_root_in(&loc_dir_link), Some(res_dir.clone()));

    // Symlinked resource_dir itself must also be rejected.
    let linked_root = temp.path().join("linked-root");
    create_dir_symlink(&linked_root, &outside);
    let loc_root_link = ResourceLocations {
        resource_dir: Some(linked_root),
        current_dir: None,
        is_dev: false,
    };
    assert!(candidate_resource_roots(&loc_root_link).is_empty());
    assert_eq!(discover_bundled_overlay_in(&loc_root_link), BundledOverlayLookup::NotFound);
    assert_eq!(resolve_resources_root_in(&loc_root_link), None);

    // (b) Real `resource_dir/resources`, but one or both pair files are symlinks escaping outside.
    let res_file_link = temp.path().join("bundle-file-symlink");
    let pair_dir = res_file_link.join("resources");
    fs::create_dir_all(&pair_dir).unwrap();
    fs::copy(
        outside.join(BUNDLED_OVERLAY_META_NAME),
        pair_dir.join(BUNDLED_OVERLAY_META_NAME),
    )
    .unwrap();
    create_file_symlink(
        &pair_dir.join(BUNDLED_OVERLAY_ARCHIVE_NAME),
        &outside.join(BUNDLED_OVERLAY_ARCHIVE_NAME),
    );
    let loc_file_link = ResourceLocations {
        resource_dir: Some(res_file_link),
        current_dir: None,
        is_dev: false,
    };
    assert!(matches!(
        discover_bundled_overlay_in(&loc_file_link),
        BundledOverlayLookup::Incomplete {
            present: BUNDLED_OVERLAY_META_NAME,
            missing: BUNDLED_OVERLAY_ARCHIVE_NAME,
            ..
        }
    ));
    assert!(matches!(
        read_bundled_overlay_metadata_in(&loc_file_link),
        Err(RuntimeError::Integrity(_))
    ));

    // Flip: real archive + symlinked metadata must also fail closed.
    fs::remove_file(pair_dir.join(BUNDLED_OVERLAY_META_NAME)).unwrap();
    fs::remove_file(pair_dir.join(BUNDLED_OVERLAY_ARCHIVE_NAME)).unwrap();
    fs::copy(
        outside.join(BUNDLED_OVERLAY_ARCHIVE_NAME),
        pair_dir.join(BUNDLED_OVERLAY_ARCHIVE_NAME),
    )
    .unwrap();
    create_file_symlink(
        &pair_dir.join(BUNDLED_OVERLAY_META_NAME),
        &outside.join(BUNDLED_OVERLAY_META_NAME),
    );
    assert!(matches!(
        read_bundled_overlay_metadata_in(&loc_file_link),
        Err(RuntimeError::Integrity(_))
    ));

    // (c) Nested depth limit = 4: depth 5 must NOT be discovered, while depth 4 IS discovered.
    let depth_root = temp.path().join("bundle-depth");
    let depth4 = depth_root.join("d1").join("d2").join("d3").join("d4");
    let depth5 = depth4.join("d5");
    write_bundled_overlay_pair(&depth5, "too_deep_5", "1.7.1", b"# depth 5\n");

    let loc_depth = ResourceLocations {
        resource_dir: Some(depth_root),
        current_dir: None,
        is_dev: false,
    };
    assert_eq!(
        discover_bundled_overlay_in(&loc_depth),
        BundledOverlayLookup::NotFound,
        "depth 5 exceeds MAX_NESTED_RESOURCE_DEPTH=4 and must not be discovered"
    );

    write_bundled_overlay_pair(&depth4, "exact_depth_4", "1.7.1", b"# depth 4\n");
    let BundledOverlayLookup::Found(found4) = discover_bundled_overlay_in(&loc_depth) else {
        panic!("depth 4 must be discovered");
    };
    assert_eq!(found4.resources_root, depth4);
}

#[test]
fn reference_images_symlink_is_rejected_for_both_valid_pair_and_first_candidate_fallback() {
    let temp = tempfile::tempdir().unwrap();
    let outside_refs = temp.path().join("outside-reference-images");
    fs::create_dir_all(&outside_refs).unwrap();

    // (a) Valid bundled overlay pair + symlinked `reference_images` pointing outside bundle root.
    let res_with_pair = temp.path().join("bundle-valid-pair");
    let pair_dir = res_with_pair.join("resources");
    write_bundled_overlay_pair(&pair_dir, "valid_pair_ok", "1.7.1", b"# ok\n");
    create_dir_symlink(&pair_dir.join(REFERENCE_IMAGES_DIR_NAME), &outside_refs);

    let loc_pair = ResourceLocations {
        resource_dir: Some(res_with_pair),
        current_dir: None,
        is_dev: false,
    };
    assert!(matches!(
        validate_reference_images_dir(&pair_dir),
        Err(RuntimeError::Integrity(_))
    ));
    let resolved_pair = resolve_app_resources_in(&loc_pair).expect("resources root still resolves");
    assert_eq!(resolved_pair.resources_dir, pair_dir);
    assert_eq!(
        resolved_pair.reference_images_dir, None,
        "symlinked reference_images alongside valid overlay pair must be omitted"
    );

    // (b) Fallback `candidates.first()` (no overlay pair) + symlinked `reference_images`.
    let res_fallback = temp.path().join("bundle-fallback-only");
    let fb_dir = res_fallback.join("resources");
    fs::create_dir_all(&fb_dir).unwrap();
    create_dir_symlink(&fb_dir.join(REFERENCE_IMAGES_DIR_NAME), &outside_refs);

    let loc_fb = ResourceLocations {
        resource_dir: Some(res_fallback),
        current_dir: None,
        is_dev: false,
    };
    assert!(matches!(
        validate_reference_images_dir(&fb_dir),
        Err(RuntimeError::Integrity(_))
    ));
    let resolved_fb = resolve_app_resources_in(&loc_fb).expect("fallback resources root resolves");
    assert_eq!(resolved_fb.resources_dir, fb_dir);
    assert_eq!(
        resolved_fb.reference_images_dir, None,
        "symlinked reference_images on candidates.first() fallback must be omitted"
    );

    // Non-directory file at `reference_images` is also rejected cleanly.
    let res_file = temp.path().join("bundle-file-refs");
    let file_dir = res_file.join("resources");
    fs::create_dir_all(&file_dir).unwrap();
    fs::write(file_dir.join(REFERENCE_IMAGES_DIR_NAME), b"not-a-dir").unwrap();
    assert!(matches!(
        validate_reference_images_dir(&file_dir),
        Err(RuntimeError::Integrity(_))
    ));
}
