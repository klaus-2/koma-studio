use std::ffi::OsString;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

use base64::Engine as _;
use sha2::{Digest, Sha256, Sha512};

use super::*;
use crate::runtime::layered::{
    install::{
        EngineReuseDecision, build_layered_install_abort_patch, ensure_layered_engine_installed_in,
        evaluate_reusable_engine,
    },
    manifest::{
        LayeredArtifactPart, LayeredStateLedger, engine_install_dir, overlay_install_dir,
        write_layered_state,
    },
    resolve_active_layered_runtime_in, resolve_active_layered_runtime_without_probe_in,
};

const TEST_PYTHON_REL: &str = if cfg!(windows) {
    "python/python.exe"
} else {
    "bin/python3.12"
};

fn write_tar_zst_entries<F>(archive_path: &Path, populate: F)
where
    F: FnOnce(&mut tar::Builder<zstd::stream::write::Encoder<'static, fs::File>>),
{
    let out = fs::File::create(archive_path).unwrap();
    let encoder = zstd::stream::write::Encoder::new(out, 1).unwrap();
    let mut builder = tar::Builder::new(encoder);
    populate(&mut builder);
    builder.into_inner().unwrap().finish().unwrap();
}

fn append_tar_regular(
    builder: &mut tar::Builder<zstd::stream::write::Encoder<'static, fs::File>>,
    name: &str,
    mode: u32,
    bytes: &[u8],
) {
    let mut header = tar::Header::new_ustar();
    header.set_entry_type(tar::EntryType::Regular);
    header.set_mode(mode);
    header.set_size(bytes.len() as u64);
    header.set_cksum();
    builder.append_data(&mut header, name, bytes).unwrap();
}

#[cfg(windows)]
fn portable_ok_stub_bytes() -> Vec<u8> {
    let comspec = std::env::var_os("COMSPEC")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows\System32\cmd.exe"));
    fs::read(&comspec).expect("read cmd.exe for portable Windows probe stub")
}

#[cfg(unix)]
fn portable_ok_stub_bytes() -> Vec<u8> {
    br#"#!/bin/sh
for v in PYTHONHOME PYTHONPATH PYTHONFOO PYTHONBAZ_QUX PYTHON_CUSTOM_HOOK CONDA_PREFIX CONDA_DEFAULT_ENV VIRTUAL_ENV PYENV_VERSION CUSTOM_PYTHON_HOME; do
  eval "val=\${$v:-}"
  if [ -n "$val" ]; then exit 11; fi
done
if [ "${PYTHONNOUSERSITE:-}" != "1" ]; then exit 13; fi
if [ "${PYTHONDONTWRITEBYTECODE:-}" != "1" ]; then exit 14; fi
if [ "$1" != "-I" ] || [ "$2" != "-s" ] || [ "$3" != "-B" ] || [ "$4" != "-c" ]; then exit 15; fi
exit 0
"#
    .to_vec()
}

#[cfg(windows)]
fn portable_fail_stub_bytes() -> Vec<u8> {
    portable_ok_stub_bytes()
}

#[cfg(unix)]
fn portable_fail_stub_bytes() -> Vec<u8> {
    b"#!/bin/sh\necho \"simulated_probe_failure\" >&2\nexit 7\n".to_vec()
}

#[cfg(windows)]
fn portable_hang_stub_bytes() -> Vec<u8> {
    portable_ok_stub_bytes()
}

#[cfg(unix)]
fn portable_hang_stub_bytes() -> Vec<u8> {
    b"#!/bin/sh\nexec sleep 30\n".to_vec()
}

fn probe_ok_config() -> PythonProbeConfig {
    #[cfg(windows)]
    {
        let args = [
            "/C", "(", "if", "defined", "PYTHONHOME", "exit", "11", ")", "&",
            "(", "if", "defined", "PYTHONPATH", "exit", "12", ")", "&",
            "(", "if", "not", "%PYTHONNOUSERSITE%==1", "exit", "13", ")", "&",
            "(", "if", "not", "%PYTHONDONTWRITEBYTECODE%==1", "exit", "14", ")", "&",
            "exit", "0",
        ];
        PythonProbeConfig {
            args: args.into_iter().map(String::from).collect(),
            timeout: Duration::from_secs(5),
        }
    }
    #[cfg(unix)]
    {
        PythonProbeConfig {
            timeout: Duration::from_secs(5),
            ..PythonProbeConfig::default()
        }
    }
}

fn probe_fail_config() -> PythonProbeConfig {
    #[cfg(windows)]
    {
        PythonProbeConfig {
            args: ["/C", "echo", "simulated_probe_failure", "1>&2", "&", "exit", "7"]
                .into_iter()
                .map(String::from)
                .collect(),
            timeout: Duration::from_secs(5),
        }
    }
    #[cfg(unix)]
    {
        PythonProbeConfig {
            timeout: Duration::from_secs(5),
            ..PythonProbeConfig::default()
        }
    }
}

fn probe_hang_config(timeout: Duration) -> PythonProbeConfig {
    #[cfg(windows)]
    {
        PythonProbeConfig {
            args: ["/C", "for", "/L", "%i", "in", "(1,1,100000000)", "do", "@rem"]
                .into_iter()
                .map(String::from)
                .collect(),
            timeout,
        }
    }
    #[cfg(unix)]
    {
        PythonProbeConfig {
            timeout,
            ..PythonProbeConfig::default()
        }
    }
}

fn write_stub_executable(path: &Path, bytes: &[u8]) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, bytes).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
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

fn create_valid_overlay(runtimes_root: &Path, overlay_hash: &str) {
    let overlay_dir = overlay_install_dir(runtimes_root, overlay_hash).unwrap();
    fs::create_dir_all(overlay_dir.join("models/manifests")).unwrap();
    fs::write(overlay_dir.join("app.py"), b"# app\n").unwrap();
    fs::write(
        overlay_dir.join("overlay-manifest.json"),
        format!(r#"{{"schemaVersion":3,"overlayHash":"{overlay_hash}","appVersion":"1.7.1","entry":"app.py"}}"#),
    )
    .unwrap();
    fs::write(
        overlay_dir.join("models/manifests/model-assets.json"),
        br#"{"models":{"osd":{"assets":[{"path":"osd.onnx","sha256":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","size":128}]}}}"#,
    )
    .unwrap();
}

fn seed_test_layered_state(runtimes_root: &Path, engine_version: &str) {
    create_valid_overlay(runtimes_root, "ov123456");
    write_layered_state(
        runtimes_root,
        &LayeredStateLedger {
            schema_version: 3,
            active_profile: "cpu".to_string(),
            engine_abi: "v1".to_string(),
            engine_version: engine_version.to_string(),
            python_entry: TEST_PYTHON_REL.to_string(),
            active_overlay_hash: "ov123456".to_string(),
            overlay_app_version: "1.7.1".to_string(),
            requirements_sha256: None,
            updated_at: 100,
        },
    )
    .unwrap();
}

async fn install_engine_from_local_part(
    part: &LayeredArtifactPart,
    src_archive: &Path,
    cache_path: &Path,
    engine_dir: &Path,
    staging_dir: &Path,
    probe_cfg: &PythonProbeConfig,
) -> Result<u64, RuntimeError> {
    let src = src_archive.to_path_buf();
    ensure_layered_engine_installed_in(
        "cpu",
        std::slice::from_ref(part),
        std::slice::from_ref(&cache_path.to_path_buf()),
        engine_dir,
        staging_dir,
        Path::new(TEST_PYTHON_REL),
        part.size,
        probe_cfg,
        || false,
        move |_part, dest, _done| {
            let src = src.clone();
            async move {
                fs::copy(&src, &dest)?;
                Ok(())
            }
        },
        |_| Ok(()),
        || Ok(()),
    )
    .await
}

#[cfg(windows)]
fn run_icacls(dir: &Path, flag: &str, arg: &str) -> std::process::ExitStatus {
    use std::os::windows::process::CommandExt;
    Command::new("icacls")
        .arg(dir)
        .args([flag, arg])
        .creation_flags(0x08000000)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .expect("run icacls on engine dir")
}

/// Locks directories/files read-only at the OS level and restores them on Drop.
struct ReadOnlyEngineGuard {
    dirs: Vec<PathBuf>,
    files: Vec<PathBuf>,
}

impl ReadOnlyEngineGuard {
    fn lock(dirs: Vec<PathBuf>, files: Vec<PathBuf>) -> Self {
        for file in &files {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(file, fs::Permissions::from_mode(0o555)).unwrap();
            }
            #[cfg(windows)]
            {
                let mut perms = fs::metadata(file).unwrap().permissions();
                perms.set_readonly(true);
                fs::set_permissions(file, perms).unwrap();
            }
        }
        for dir in dirs.iter().rev() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(dir, fs::Permissions::from_mode(0o555)).unwrap();
            }
            #[cfg(windows)]
            assert!(run_icacls(dir, "/deny", "*S-1-1-0:(WD,AD,DC)").success());
        }
        Self { dirs, files }
    }
}

impl Drop for ReadOnlyEngineGuard {
    fn drop(&mut self) {
        for dir in &self.dirs {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o755));
            }
            #[cfg(windows)]
            let _ = run_icacls(dir, "/remove:d", "*S-1-1-0");
        }
        for file in &self.files {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(file, fs::Permissions::from_mode(0o755));
            }
            #[cfg(windows)]
            if let Ok(meta) = fs::metadata(file) {
                let mut perms = meta.permissions();
                #[allow(clippy::permissions_set_readonly_false)]
                perms.set_readonly(false);
                let _ = fs::set_permissions(file, perms);
            }
        }
    }
}

#[test]
fn rejects_directory_symlinks_and_path_escapes_as_python_executable() {
    let temp = tempfile::tempdir().unwrap();
    let outside = temp.path().join("outside");
    let outside_py = outside.join("real-python.bin");
    write_stub_executable(&outside_py, &portable_ok_stub_bytes());

    // 1. Directory in place of python binary
    let dir_engine = temp.path().join("engine-dir-target");
    fs::create_dir_all(dir_engine.join(TEST_PYTHON_REL)).unwrap();
    let err = validate_python_executable_in_engine(&dir_engine, Path::new(TEST_PYTHON_REL), true)
        .unwrap_err();
    assert!(matches!(err, RuntimeError::Integrity(_)));
    assert!(err.to_string().contains("directory"));

    // 2. File symlink pointing outside engine_dir
    let sym_out_engine = temp.path().join("engine-sym-out");
    let sym_out_py = sym_out_engine.join(TEST_PYTHON_REL);
    fs::create_dir_all(sym_out_py.parent().unwrap()).unwrap();
    create_file_symlink(&sym_out_py, &outside_py);
    let err =
        validate_python_executable_in_engine(&sym_out_engine, Path::new(TEST_PYTHON_REL), true)
            .unwrap_err();
    assert!(matches!(err, RuntimeError::Integrity(_)));
    assert!(err.to_string().contains("symlink"));

    // 3. File symlink even to an internal regular file inside engine_dir is rejected
    let sym_in_engine = temp.path().join("engine-sym-in");
    let real_internal = sym_in_engine.join("real-python.bin");
    write_stub_executable(&real_internal, &portable_ok_stub_bytes());
    let sym_in_py = sym_in_engine.join(TEST_PYTHON_REL);
    fs::create_dir_all(sym_in_py.parent().unwrap()).unwrap();
    create_file_symlink(&sym_in_py, &real_internal);
    assert!(matches!(
        validate_python_executable_in_engine(&sym_in_engine, Path::new(TEST_PYTHON_REL), true),
        Err(RuntimeError::Integrity(_))
    ));

    // 4. Symlinked intermediate directory inside engine_dir
    let sym_dir_engine = temp.path().join("engine-sym-subdir");
    fs::create_dir_all(&sym_dir_engine).unwrap();
    let outside_bin = outside.join("bin");
    let outside_bin_py = outside_bin.join(Path::new(TEST_PYTHON_REL).file_name().unwrap());
    write_stub_executable(&outside_bin_py, &portable_ok_stub_bytes());
    let subdir_name = Path::new(TEST_PYTHON_REL).parent().unwrap();
    create_dir_symlink(&sym_dir_engine.join(subdir_name), &outside_bin);
    assert!(matches!(
        validate_python_executable_in_engine(&sym_dir_engine, Path::new(TEST_PYTHON_REL), true),
        Err(RuntimeError::Integrity(_))
    ));

    // 5. Symlinked engine_dir root itself
    let sym_root = temp.path().join("engine-sym-root");
    let real_engine = temp.path().join("real-engine");
    write_stub_executable(&real_engine.join(TEST_PYTHON_REL), &portable_ok_stub_bytes());
    create_dir_symlink(&sym_root, &real_engine);
    assert!(matches!(
        validate_python_executable_in_engine(&sym_root, Path::new(TEST_PYTHON_REL), true),
        Err(RuntimeError::Integrity(_))
    ));

    // 6. Path traversal and absolute paths rejected
    assert!(matches!(
        validate_python_executable_in_engine(&real_engine, Path::new("../outside/real-python.bin"), true),
        Err(RuntimeError::Integrity(_))
    ));
    assert!(matches!(
        validate_python_executable_in_engine(&real_engine, Path::new("/usr/bin/python3"), true),
        Err(RuntimeError::Integrity(_))
    ));
}

#[test]
fn allows_internal_hardlinks_in_engine_and_staged_archives() {
    let temp = tempfile::tempdir().unwrap();
    let stub_bytes = portable_ok_stub_bytes();

    // 1. Direct internal hardlink inside engine_dir passes validation AND isolated probe
    let engine_dir = temp.path().join("engine-hardlink");
    let canonical_target = engine_dir.join("python-base.bin");
    write_stub_executable(&canonical_target, &stub_bytes);
    let linked_python = engine_dir.join(TEST_PYTHON_REL);
    fs::create_dir_all(linked_python.parent().unwrap()).unwrap();
    fs::hard_link(&canonical_target, &linked_python).unwrap();

    let validated =
        probe_python_executable(&engine_dir, Path::new(TEST_PYTHON_REL), &probe_ok_config(), || {
            false
        })
        .unwrap();
    assert_eq!(validated, linked_python);

    // 2. Archive containing internal hardlink extracts, validates, probes, and activates
    let archive_path = temp.path().join("hardlink-engine.tar.zst");
    write_tar_zst_entries(&archive_path, |builder| {
        append_tar_regular(builder, "bin/python-base", 0o755, &stub_bytes);
        let mut link_hdr = tar::Header::new_ustar();
        link_hdr.set_entry_type(tar::EntryType::Link);
        link_hdr.set_mode(0o755);
        link_hdr.set_size(0);
        link_hdr.set_link_name("bin/python-base").unwrap();
        link_hdr.set_cksum();
        builder
            .append_data(&mut link_hdr, TEST_PYTHON_REL, &[][..])
            .unwrap();
    });
    let staged_dir = temp.path().join("active.tmp");
    let active_dir = temp.path().join("active");
    let activated = stage_probe_and_activate_engine(
        &[archive_path],
        &staged_dir,
        &active_dir,
        Path::new(TEST_PYTHON_REL),
        &probe_ok_config(),
        || false,
    )
    .unwrap();
    assert_eq!(activated, active_dir.join(TEST_PYTHON_REL));
    assert!(!staged_dir.exists());
}

#[test]
fn validates_and_normalizes_unix_permission_bits() {
    for ok_mode in [0o755, 0o700, 0o555, 0o500, 0o750] {
        assert!(
            validate_unix_executable_mode(ok_mode).is_ok(),
            "mode {ok_mode:04o} should be valid"
        );
    }
    for bad_mode in [0o644, 0o600, 0o777, 0o757, 0o4755, 0o2755, 0o1755, 0o100] {
        assert!(
            validate_unix_executable_mode(bad_mode).is_err(),
            "mode {bad_mode:04o} must be rejected"
        );
    }
    assert!(validate_unix_dir_mode(0o755).is_ok());
    assert!(validate_unix_dir_mode(0o555).is_ok());
    assert!(validate_unix_dir_mode(0o777).is_err());
    assert!(validate_unix_dir_mode(0o757).is_err());

    assert_eq!(normalize_staged_python_mode(0o644), 0o744);
    assert_eq!(normalize_staged_python_mode(0o777), 0o755);
    assert_eq!(normalize_staged_python_mode(0o4755), 0o755);
    assert_eq!(normalize_staged_python_mode(0o700), 0o700);
}

#[test]
fn classifies_eacces_noexec_and_bad_format_spawn_errors() {
    let dir = Path::new("engine");
    let bin = Path::new("engine/bin/python3.12");

    let eacces = std::io::Error::new(std::io::ErrorKind::PermissionDenied, "Permission denied");
    let err = classify_probe_spawn_error(bin, dir, &eacces);
    assert!(matches!(err, RuntimeError::Integrity(_)));
    let msg = err.to_string();
    assert!(msg.contains("EACCES"));
    assert!(msg.contains("noexec"));
    assert!(msg.to_ascii_lowercase().contains("reinstall"));

    let not_found = std::io::Error::new(std::io::ErrorKind::NotFound, "No such file");
    let err = classify_probe_spawn_error(bin, dir, &not_found);
    assert!(matches!(err, RuntimeError::Integrity(_)));
    assert!(err.to_string().contains("dynamic loader"));

    #[cfg(windows)]
    let bad_fmt = std::io::Error::from_raw_os_error(193);
    #[cfg(unix)]
    let bad_fmt = std::io::Error::from_raw_os_error(8);
    let err = classify_probe_spawn_error(bin, dir, &bad_fmt);
    assert!(matches!(err, RuntimeError::Integrity(_)));
    assert!(err.to_string().contains("ENOEXEC"));
}

#[test]
fn default_probe_config_and_command_isolate_python_environment() {
    let cfg = PythonProbeConfig::default();
    assert_eq!(
        cfg.args,
        vec!["-I", "-s", "-B", "-c", "import fastapi, onnxruntime"]
    );
    assert_eq!(cfg.timeout, DEFAULT_PYTHON_PROBE_TIMEOUT);

    let temp = tempfile::tempdir().unwrap();
    let py = temp.path().join(TEST_PYTHON_REL);
    write_stub_executable(&py, &portable_ok_stub_bytes());

    // Inject unknown/arbitrary PYTHON*, CONDA*, VIRTUAL_ENV, PYENV*, and *_HOME vars
    // alongside ambient OS vars to detect any stripping omission dynamically.
    let poisoned_keys = [
        "PYTHONHOME",
        "PYTHONPATH",
        "PYTHONFOO",
        "PYTHONBAZ_QUX",
        "PYTHON_CUSTOM_HOOK",
        "CONDA_PREFIX",
        "CONDA_DEFAULT_ENV",
        "VIRTUAL_ENV",
        "PYENV_VERSION",
        "CUSTOM_PYTHON_HOME",
    ];
    let mut poisoned_env: Vec<(OsString, OsString)> = std::env::vars_os().collect();
    for key in poisoned_keys {
        poisoned_env.push((OsString::from(key), OsString::from("poisoned_value")));
    }
    poisoned_env.push((OsString::from("KOMA_SAFE_MARKER"), OsString::from("keep_me")));

    let cmd = build_isolated_python_probe_command_with_env(
        temp.path(),
        &py,
        &cfg,
        poisoned_env.iter().map(|(k, v)| (k.as_os_str(), v.as_os_str())),
    );
    let envs: std::collections::HashMap<String, Option<&OsStr>> = cmd
        .get_envs()
        .map(|(k, v)| (k.to_string_lossy().to_ascii_uppercase(), v))
        .collect();
    for key in poisoned_keys {
        assert!(
            !envs.contains_key(key),
            "poisoned env var {key} leaked into isolated probe command"
        );
    }
    for k in envs.keys() {
        if k.starts_with("PYTHON") {
            assert!(
                matches!(k.as_str(), "PYTHONNOUSERSITE" | "PYTHONDONTWRITEBYTECODE"),
                "unexpected ambient PYTHON* var leaked into probe: {k}"
            );
        }
    }
    assert_eq!(envs.get("PYTHONNOUSERSITE"), Some(&Some(OsStr::new("1"))));
    assert_eq!(envs.get("PYTHONDONTWRITEBYTECODE"), Some(&Some(OsStr::new("1"))));
    assert_eq!(envs.get("KOMA_SAFE_MARKER"), Some(&Some(OsStr::new("keep_me"))));

    // Execute a real child process with the filtered env to confirm zero leakage at runtime.
    #[cfg(windows)]
    let check_cfg = PythonProbeConfig {
        args: [
            "/C", "(", "if", "defined", "PYTHONFOO", "exit", "21", ")", "&",
            "(", "if", "defined", "PYTHONBAZ_QUX", "exit", "22", ")", "&",
            "(", "if", "defined", "PYTHON_CUSTOM_HOOK", "exit", "23", ")", "&",
            "(", "if", "defined", "CONDA_DEFAULT_ENV", "exit", "24", ")", "&",
            "(", "if", "defined", "VIRTUAL_ENV", "exit", "25", ")", "&",
            "(", "if", "defined", "CUSTOM_PYTHON_HOME", "exit", "26", ")", "&",
            "(", "if", "not", "%PYTHONNOUSERSITE%==1", "exit", "27", ")", "&",
            "(", "if", "not", "%KOMA_SAFE_MARKER%==keep_me", "exit", "28", ")", "&",
            "exit", "0",
        ]
        .into_iter()
        .map(String::from)
        .collect(),
        timeout: Duration::from_secs(5),
    };
    #[cfg(unix)]
    let check_cfg = probe_ok_config();

    let status = build_isolated_python_probe_command_with_env(
        temp.path(),
        &py,
        &check_cfg,
        poisoned_env.iter().map(|(k, v)| (k.as_os_str(), v.as_os_str())),
    )
    .status()
    .expect("spawn dynamic env-isolation check stub");
    assert!(
        status.success(),
        "real child process saw leaked env var or missing isolation flag: {status}"
    );
}

#[test]
fn probe_nonzero_exit_timeout_and_bad_binary_roll_back_and_allow_retry() {
    let temp = tempfile::tempdir().unwrap();
    let active_dir = temp.path().join("engines").join("v1-1.2.0").join("cpu");
    let staging_dir = temp.path().join("engines").join("v1-1.2.0").join("cpu.tmp");
    let prior_marker = active_dir.join("prior.marker");
    write_stub_executable(&active_dir.join(TEST_PYTHON_REL), &portable_ok_stub_bytes());
    fs::write(&prior_marker, b"prior-v1").unwrap();

    let run_stage = |part: &PathBuf, cfg: &PythonProbeConfig| {
        stage_probe_and_activate_engine(
            std::slice::from_ref(part), &staging_dir, &active_dir, Path::new(TEST_PYTHON_REL), cfg, || false,
        )
    };

    // 1. Non-zero exit -> diagnostic includes exit code & stderr, rolls back staging, preserves part & prior engine
    let fail_part = temp.path().join("fail.part0.tar.zst");
    write_tar_zst_entries(&fail_part, |b| append_tar_regular(b, TEST_PYTHON_REL, 0o755, &portable_fail_stub_bytes()));
    let err = run_stage(&fail_part, &probe_fail_config()).unwrap_err();
    assert!(matches!(err, RuntimeError::Integrity(_)));
    assert!(err.to_string().contains("simulated_probe_failure"), "expected stderr diagnostic, got: {err}");
    assert!(!staging_dir.exists() && fail_part.is_file());
    assert_eq!(fs::read(&prior_marker).unwrap(), b"prior-v1");

    // 2. Timeout -> kills & reaps child, rolls back staging, preserves prior engine
    let hang_part = temp.path().join("hang.part0.tar.zst");
    write_tar_zst_entries(&hang_part, |b| append_tar_regular(b, TEST_PYTHON_REL, 0o755, &portable_hang_stub_bytes()));
    let start = Instant::now();
    let err = run_stage(&hang_part, &probe_hang_config(Duration::from_millis(250))).unwrap_err();
    assert!(matches!(err, RuntimeError::Integrity(_)) && err.to_string().contains("timed out"));
    assert!(start.elapsed() < Duration::from_secs(5));
    assert!(!staging_dir.exists() && hang_part.is_file());
    assert_eq!(fs::read(&prior_marker).unwrap(), b"prior-v1");

    // 3. Corrupt non-executable binary -> fails to launch, rolls back staging, preserves prior engine
    let corrupt_part = temp.path().join("corrupt.part0.tar.zst");
    write_tar_zst_entries(&corrupt_part, |b| append_tar_regular(b, TEST_PYTHON_REL, 0o755, b"not-a-valid-binary"));
    assert!(matches!(run_stage(&corrupt_part, &probe_ok_config()), Err(RuntimeError::Integrity(_))));
    assert!(!staging_dir.exists());
    assert_eq!(fs::read(&prior_marker).unwrap(), b"prior-v1");

    // 4. Retry with a valid archive succeeds and atomically swaps in the new engine
    let good_part = temp.path().join("good.part0.tar.zst");
    write_tar_zst_entries(&good_part, |b| {
        append_tar_regular(b, TEST_PYTHON_REL, 0o755, &portable_ok_stub_bytes());
        append_tar_regular(b, "next.marker", 0o644, b"next-v2");
    });
    run_stage(&good_part, &probe_ok_config()).unwrap();
    assert!(!staging_dir.exists() && !prior_marker.exists());
    assert_eq!(fs::read(active_dir.join("next.marker")).unwrap(), b"next-v2");
}

#[test]
fn cancellation_during_probe_reaps_child_and_preserves_parts_and_prior_engine() {
    let temp = tempfile::tempdir().unwrap();
    let active_dir = temp.path().join("engines").join("v1-1.2.0").join("cpu");
    let staging_dir = temp.path().join("engines").join("v1-1.2.0").join("cpu.tmp");
    let prior_marker = active_dir.join("prior.marker");
    write_stub_executable(&active_dir.join(TEST_PYTHON_REL), &portable_ok_stub_bytes());
    fs::write(&prior_marker, b"prior-v1").unwrap();

    let hang_part = temp.path().join("cancel.part0.tar.zst");
    write_tar_zst_entries(&hang_part, |builder| {
        append_tar_regular(builder, TEST_PYTHON_REL, 0o755, &portable_hang_stub_bytes());
    });

    let cancelled = Arc::new(AtomicBool::new(false));
    let trigger = Arc::clone(&cancelled);
    let cancel_thread = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(120));
        trigger.store(true, Ordering::SeqCst);
    });

    let started = Instant::now();
    let chk = Arc::clone(&cancelled);
    let err = stage_probe_and_activate_engine(
        std::slice::from_ref(&hang_part),
        &staging_dir,
        &active_dir,
        Path::new(TEST_PYTHON_REL),
        &probe_hang_config(Duration::from_secs(10)),
        move || chk.load(Ordering::SeqCst),
    )
    .unwrap_err();
    cancel_thread.join().unwrap();

    assert!(
        matches!(err, RuntimeError::Message(_)),
        "cancellation must be distinguished from Integrity failure, got: {err:?}"
    );
    assert!(crate::runtime::profiles::is_cancelled_error_message(
        &err.to_string()
    ));
    assert!(
        started.elapsed() < Duration::from_secs(4),
        "cancellation must interrupt probe before full timeout"
    );
    assert!(!staging_dir.exists(), "incomplete staging dir must be cleaned");
    assert!(
        hang_part.is_file(),
        "cancellation must preserve valid downloaded part archive"
    );
    assert_eq!(
        fs::read(&prior_marker).unwrap(),
        b"prior-v1",
        "cancellation must leave prior valid engine untouched"
    );
}

#[test]
fn reuse_resolve_and_install_evaluator_run_same_probe_without_mutating_read_only_engine() {
    let temp = tempfile::tempdir().unwrap();
    let runtimes_root = temp.path().join("runtimes");
    let engine_dir = engine_install_dir(&runtimes_root, "v1", "1.2.0", "cpu").unwrap();
    let py_path = engine_dir.join(TEST_PYTHON_REL);
    write_stub_executable(&py_path, &portable_ok_stub_bytes());
    seed_test_layered_state(&runtimes_root, "1.2.0");

    // 1. Valid read-only engine passes both startup resolution and install reuse without mutation
    {
        let _ro_guard = ReadOnlyEngineGuard::lock(
            vec![engine_dir.clone(), py_path.parent().unwrap().to_path_buf()],
            vec![py_path.clone()],
        );
        let active = resolve_active_layered_runtime_in(&runtimes_root, Some("cpu"), || Ok(None), &probe_ok_config())
            .unwrap()
            .expect("valid read-only engine must resolve");
        assert_eq!(active.python_bin, py_path);
        assert_eq!(
            evaluate_reusable_engine(&engine_dir, Path::new(TEST_PYTHON_REL), &probe_ok_config(), || false).unwrap(),
            EngineReuseDecision::Reuse
        );
    }

    // 2. Broken engine (probe fails non-zero) -> startup returns Integrity Err; install triggers reinstall
    write_stub_executable(&py_path, &portable_fail_stub_bytes());
    assert!(matches!(
        resolve_active_layered_runtime_in(&runtimes_root, Some("cpu"), || Ok(None), &probe_fail_config()),
        Err(RuntimeError::Integrity(_))
    ));
    assert!(matches!(
        evaluate_reusable_engine(&engine_dir, Path::new(TEST_PYTHON_REL), &probe_fail_config(), || false).unwrap(),
        EngineReuseDecision::NeedsReinstall(_)
    ));

    // 3. Cancellation during reuse check returns cancel error without triggering reinstall
    let cancel_err =
        evaluate_reusable_engine(&engine_dir, Path::new(TEST_PYTHON_REL), &probe_ok_config(), || true).unwrap_err();
    assert!(crate::runtime::profiles::is_cancelled_error_message(&cancel_err.to_string()));

    // 4. Binary replaced with symlink -> startup returns Integrity Err; install triggers reinstall
    let outside = temp.path().join("outside-py");
    write_stub_executable(&outside, &portable_ok_stub_bytes());
    fs::remove_file(&py_path).unwrap();
    create_file_symlink(&py_path, &outside);
    assert!(matches!(
        resolve_active_layered_runtime_in(&runtimes_root, Some("cpu"), || Ok(None), &probe_ok_config()),
        Err(RuntimeError::Integrity(_))
    ));
    assert!(matches!(
        evaluate_reusable_engine(&engine_dir, Path::new(TEST_PYTHON_REL), &probe_ok_config(), || false).unwrap(),
        EngineReuseDecision::NeedsReinstall(_)
    ));

    // 5. Missing binary along real directory chain -> Ok(None) / Missing
    fs::remove_file(&py_path).unwrap();
    assert!(resolve_active_layered_runtime_in(&runtimes_root, Some("cpu"), || Ok(None), &probe_ok_config()).unwrap().is_none());
    assert_eq!(
        evaluate_reusable_engine(&engine_dir, Path::new(TEST_PYTHON_REL), &probe_ok_config(), || false).unwrap(),
        EngineReuseDecision::Missing
    );
}

#[test]
fn post_cancel_rollback_skips_probe_and_returns_fast_preserving_state() {
    let temp = tempfile::tempdir().unwrap();
    let runtimes_root = temp.path().join("runtimes");
    let engine_dir = engine_install_dir(&runtimes_root, "v1", "1.2.0", "cpu").unwrap();
    let py_path = engine_dir.join(TEST_PYTHON_REL);
    // Hang stub would block 10s if probed; post-cancel rollback must NEVER spawn it.
    write_stub_executable(&py_path, &portable_hang_stub_bytes());
    seed_test_layered_state(&runtimes_root, "1.2.0");
    let stale_tmp = PathBuf::from(format!("{}.tmp", engine_dir.to_string_lossy()));
    fs::create_dir_all(&stale_tmp).unwrap();

    let started = Instant::now();
    let patch = build_layered_install_abort_patch(
        &runtimes_root, &stale_tmp, "cpu", "https://example.com/manifest.json",
        "https://example.com/part0.tar.zst".to_string(), "Runtime installation cancelled.", true,
        || resolve_active_layered_runtime_without_probe_in(&runtimes_root, None),
        || panic!("post-cancel rollback must never invoke subprocess probe"),
    );
    assert!(started.elapsed() < Duration::from_secs(1), "post-cancel rollback must not probe");
    assert!(!stale_tmp.exists());
    assert_eq!(patch.status.as_deref(), Some("ready"));
    assert_eq!(patch.source.as_deref(), Some("downloaded-runtime"));
    assert_eq!(patch.install_dir.as_ref().and_then(|v| v.as_deref()), Some(engine_dir.to_string_lossy().as_ref()));

    // Tampered symlink binary is still rejected by metadata-only check on cancel -> idle fallback
    let outside = temp.path().join("outside.bin");
    write_stub_executable(&outside, &portable_ok_stub_bytes());
    fs::remove_file(&py_path).unwrap();
    create_file_symlink(&py_path, &outside);
    let patch_bad = build_layered_install_abort_patch(
        &runtimes_root, &stale_tmp, "cpu", "https://example.com/manifest.json",
        "https://example.com/part0.tar.zst".to_string(), "Runtime installation cancelled.", true,
        || resolve_active_layered_runtime_without_probe_in(&runtimes_root, None),
        || panic!("post-cancel rollback must never invoke subprocess probe"),
    );
    assert_eq!(patch_bad.status.as_deref(), Some("idle"));
    assert_eq!(patch_bad.source.as_deref(), Some("no-runtime-installed"));
    assert_eq!(patch_bad.install_dir, Some(None));
}

#[tokio::test]
async fn startup_reuse_failure_recovers_via_reinstall_and_falls_back_cleanly_when_unrecoverable() {
    let temp = tempfile::tempdir().unwrap();
    let runtimes_root = temp.path().join("runtimes");
    let cache_dir = temp.path().join("cache");
    fs::create_dir_all(&cache_dir).unwrap();
    let engine_dir = engine_install_dir(&runtimes_root, "v1", "1.2.0", "cpu").unwrap();
    let py_path = engine_dir.join(TEST_PYTHON_REL);
    seed_test_layered_state(&runtimes_root, "1.2.0");

    let build_part = |name: &str, bin_bytes: &[u8], marker: &[u8]| {
        let src = temp.path().join(name);
        write_tar_zst_entries(&src, |b| {
            append_tar_regular(b, TEST_PYTHON_REL, 0o755, bin_bytes);
            append_tar_regular(b, "engine.marker", 0o644, marker);
        });
        let raw = fs::read(&src).unwrap();
        let part = LayeredArtifactPart {
            file: name.to_string(),
            url: format!("https://example.com/{name}"),
            sha256: hex::encode(Sha256::digest(&raw)),
            sha512: base64::engine::general_purpose::STANDARD.encode(Sha512::digest(&raw)),
            size: raw.len() as u64,
        };
        (src, part)
    };

    // Scenario 1: Previously valid engine became non-executable -> startup fails closed,
    // reinstall recovery downloads+verifies+probes+swaps healthy engine -> startup resolves Ok(Some).
    write_stub_executable(&py_path, b"corrupted-not-executable");
    assert!(matches!(
        resolve_active_layered_runtime_in(&runtimes_root, None, || Ok(None), &probe_ok_config()),
        Err(RuntimeError::Integrity(_))
    ));
    let (good_src, good_part) = build_part("good.part0.tar.zst", &portable_ok_stub_bytes(), b"recovered-v1.2");
    let cached_good = cache_dir.join(&good_part.file);
    let staging = PathBuf::from(format!("{}.tmp", engine_dir.to_string_lossy()));
    install_engine_from_local_part(&good_part, &good_src, &cached_good, &engine_dir, &staging, &probe_ok_config())
        .await
        .expect("reinstall recovery must replace broken engine");
    assert!(!staging.exists() && !cached_good.exists());
    let recovered = resolve_active_layered_runtime_in(&runtimes_root, None, || Ok(None), &probe_ok_config())
        .unwrap()
        .expect("recovered engine must pass startup reuse probe");
    assert_eq!(recovered.python_bin, py_path);
    assert_eq!(fs::read(engine_dir.join("engine.marker")).unwrap(), b"recovered-v1.2");

    // Scenario 2: Upgrade to v1.3.0 fails probe -> rollback preserves valid prior v1.2.0 runtime.
    let v13_dir = engine_install_dir(&runtimes_root, "v1", "1.3.0", "cpu").unwrap();
    let v13_tmp = PathBuf::from(format!("{}.tmp", v13_dir.to_string_lossy()));
    let (bad_src, bad_part) = build_part("bad-v13.part0.tar.zst", &portable_fail_stub_bytes(), b"broken-v1.3");
    let cached_bad = cache_dir.join(&bad_part.file);
    let upg_err = install_engine_from_local_part(&bad_part, &bad_src, &cached_bad, &v13_dir, &v13_tmp, &probe_fail_config())
        .await
        .unwrap_err();
    assert!(matches!(upg_err, RuntimeError::Integrity(_)));
    assert!(!v13_dir.exists() && !v13_tmp.exists());
    let upg_patch = build_layered_install_abort_patch(
        &runtimes_root, &v13_tmp, "cpu", "https://example.com/manifest.json",
        bad_part.url.clone(), &upg_err.to_string(), false,
        || resolve_active_layered_runtime_without_probe_in(&runtimes_root, None),
        || resolve_active_layered_runtime_in(&runtimes_root, None, || Ok(None), &probe_ok_config()),
    );
    assert_eq!(upg_patch.status.as_deref(), Some("ready"));
    assert_eq!(upg_patch.source.as_deref(), Some("downloaded-runtime"));
    assert_eq!(upg_patch.version.as_ref().and_then(|v| v.as_deref()), Some("engine-v1-1.2.0"));

    // Scenario 3: Active binary stopped executing AND real reinstall recovery fails probe ->
    // staging rolls back, broken recovery never swaps in, and abort patch falls back with THIS error.
    write_stub_executable(&py_path, b"broken-active-binary");
    assert!(matches!(
        resolve_active_layered_runtime_in(&runtimes_root, None, || Ok(None), &probe_ok_config()),
        Err(RuntimeError::Integrity(_))
    ));
    let (rec_bad_src, rec_bad_part) =
        build_part("bad-recovery.part0.tar.zst", &portable_fail_stub_bytes(), b"broken-recovery");
    let cached_rec_bad = cache_dir.join(&rec_bad_part.file);
    let recovery_err = install_engine_from_local_part(
        &rec_bad_part, &rec_bad_src, &cached_rec_bad, &engine_dir, &staging, &probe_fail_config(),
    )
    .await
    .unwrap_err();
    let recovery_msg = recovery_err.to_string();
    assert!(matches!(recovery_err, RuntimeError::Integrity(_)));
    assert!(recovery_msg.contains("simulated_probe_failure"), "got: {recovery_msg}");
    assert!(!staging.exists(), "failed recovery staging must roll back");
    assert_eq!(fs::read(engine_dir.join("engine.marker")).unwrap(), b"recovered-v1.2");
    let fb_patch = build_layered_install_abort_patch(
        &runtimes_root, &staging, "cpu", "https://example.com/manifest.json",
        rec_bad_part.url, &recovery_msg, false,
        || resolve_active_layered_runtime_without_probe_in(&runtimes_root, None),
        || resolve_active_layered_runtime_in(&runtimes_root, None, || Ok(None), &probe_ok_config()),
    );
    assert_eq!(fb_patch.status.as_deref(), Some("fallback"));
    assert_eq!(fb_patch.source.as_deref(), Some("no-runtime-installed"));
    assert_eq!(fb_patch.install_dir, Some(None));
    assert_eq!(fb_patch.version, Some(None));
    assert_eq!(fb_patch.last_error.as_ref().and_then(|v| v.as_deref()), Some(recovery_msg.as_str()));
    assert!(matches!(
        resolve_active_layered_runtime_in(&runtimes_root, None, || Ok(None), &probe_ok_config()),
        Err(RuntimeError::Integrity(_))
    ));
}

#[cfg(unix)]
#[test]
fn unix_rejects_fifo_and_bad_permissions_without_mutating_bundle_and_diagnoses_eacces() {
    use std::os::unix::fs::PermissionsExt;

    let temp = tempfile::tempdir().unwrap();

    // 1. FIFO at python_rel must be rejected with clear diagnostic
    let fifo_engine = temp.path().join("fifo-engine");
    let fifo_path = fifo_engine.join(TEST_PYTHON_REL);
    fs::create_dir_all(fifo_path.parent().unwrap()).unwrap();
    let mkfifo_status = Command::new("mkfifo").arg(&fifo_path).status().unwrap();
    assert!(mkfifo_status.success(), "mkfifo failed");
    let err = validate_python_executable_in_engine(&fifo_engine, Path::new(TEST_PYTHON_REL), true)
        .unwrap_err();
    assert!(matches!(err, RuntimeError::Integrity(_)));
    assert!(err.to_string().contains("FIFO"), "got: {err}");

    // 2. Non-executable (0644) and world-writable (0777) binaries are rejected on reuse WITHOUT mutating mode
    let perm_engine = temp.path().join("perm-engine");
    let perm_py = perm_engine.join(TEST_PYTHON_REL);
    write_stub_executable(&perm_py, &portable_ok_stub_bytes());
    fs::set_permissions(&perm_py, fs::Permissions::from_mode(0o644)).unwrap();

    let err = validate_python_executable_in_engine(&perm_engine, Path::new(TEST_PYTHON_REL), true)
        .unwrap_err();
    assert!(matches!(err, RuntimeError::Integrity(_)));
    assert!(err.to_string().contains("execute permission"), "got: {err}");
    assert_eq!(
        fs::symlink_metadata(&perm_py).unwrap().permissions().mode() & 0o7777,
        0o644,
        "reuse validation must never mutate permissions on disk"
    );

    // Direct raw probe on a 0644 file hits real kernel EACCES -> diagnoses EACCES/noexec
    let eacces_err = probe_python_binary_raw(&perm_engine, &perm_py, &probe_ok_config(), || false)
        .unwrap_err();
    assert!(matches!(eacces_err, RuntimeError::Integrity(_)));
    assert!(eacces_err.to_string().contains("EACCES"));
    assert!(eacces_err.to_string().contains("noexec"));

    fs::set_permissions(&perm_py, fs::Permissions::from_mode(0o777)).unwrap();
    let ww_err = validate_python_executable_in_engine(&perm_engine, Path::new(TEST_PYTHON_REL), true)
        .unwrap_err();
    assert!(matches!(ww_err, RuntimeError::Integrity(_)));
    assert!(ww_err.to_string().contains("world-writable"), "got: {ww_err}");
    assert_eq!(
        fs::symlink_metadata(&perm_py).unwrap().permissions().mode() & 0o7777,
        0o777
    );

    // 3. Staging restores exec bit from 0644 and strips world-writable/setuid from 4777
    let archive_0644 = temp.path().join("noexec-entry.tar.zst");
    write_tar_zst_entries(&archive_0644, |builder| {
        append_tar_regular(builder, TEST_PYTHON_REL, 0o644, &portable_ok_stub_bytes());
    });
    let staging = temp.path().join("staged-0644.tmp");
    let active = temp.path().join("staged-0644");
    let activated = stage_probe_and_activate_engine(
        &[archive_0644],
        &staging,
        &active,
        Path::new(TEST_PYTHON_REL),
        &probe_ok_config(),
        || false,
    )
    .unwrap();
    let final_mode = fs::symlink_metadata(&activated).unwrap().permissions().mode() & 0o7777;
    assert_ne!(final_mode & 0o100, 0, "owner exec bit must be restored");
    assert_eq!(final_mode & 0o002, 0, "must not be world-writable");
    assert_eq!(final_mode & 0o7000, 0, "must not have special bits");
}
