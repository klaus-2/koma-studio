use std::{
    ffi::{OsStr, OsString},
    fs,
    io::Read,
    path::{Component, Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::mpsc,
    time::{Duration, Instant},
};

use crate::runtime::shared::RuntimeError;

use super::{manifest::swap_dir_two_phase, tar_zst::extract_tar_zst_file};

pub(crate) const DEFAULT_PYTHON_PROBE_TIMEOUT: Duration = Duration::from_secs(15);
const PROBE_POLL_INTERVAL: Duration = Duration::from_millis(25);
const MAX_PROBE_STDERR_BYTES: usize = 2048;
const STDERR_JOIN_TIMEOUT: Duration = Duration::from_millis(200);
const CANCELLED_MESSAGE: &str = "Runtime installation cancelled.";

/// Returns `true` for any environment variable that could leak ambient Python,
/// virtualenv, Conda/Mamba, Pyenv, Poetry, Pip/UV, or `*_HOME` overrides into
/// the isolated relocated-Python probe subprocess.
pub(crate) fn should_strip_probe_env_key(key: &OsStr) -> bool {
    let upper = key.to_string_lossy().to_ascii_uppercase();
    upper.starts_with("PYTHON")
        || upper.starts_with("CONDA")
        || upper.starts_with("VIRTUAL_ENV")
        || upper == "VIRTUALENV"
        || upper.starts_with("PYENV")
        || upper.starts_with("PIP_")
        || upper.starts_with("PIPENV_")
        || upper.starts_with("POETRY_")
        || upper.starts_with("UV_PYTHON")
        || upper.starts_with("MAMBA")
        || upper.starts_with("MICROMAMBA")
        || upper.ends_with("_HOME")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PythonProbeConfig {
    pub args: Vec<String>,
    pub timeout: Duration,
}

impl Default for PythonProbeConfig {
    fn default() -> Self {
        Self {
            args: vec![
                "-I".to_string(),
                "-s".to_string(),
                "-B".to_string(),
                "-c".to_string(),
                "import fastapi, onnxruntime".to_string(),
            ],
            timeout: DEFAULT_PYTHON_PROBE_TIMEOUT,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum PythonPathPresence {
    Present(PathBuf),
    Missing,
}

fn is_symlink_or_reparse(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        meta.file_type().is_symlink()
            || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

/// Validates minimum Unix permissions on an installed or staged Python binary
/// without modifying the filesystem.
#[cfg_attr(not(any(unix, test)), allow(dead_code))]
pub(crate) fn validate_unix_executable_mode(mode: u32) -> Result<(), String> {
    let perm = mode & 0o7777;
    if (perm & 0o7000) != 0 {
        return Err(format!(
            "Python executable has unsafe special permission bits (mode {perm:04o}); refusing to execute"
        ));
    }
    if (perm & 0o002) != 0 {
        return Err(format!(
            "Python executable is world-writable (mode {perm:04o}); refusing to execute"
        ));
    }
    if (perm & 0o100) == 0 {
        return Err(format!(
            "Python executable is missing owner execute permission (mode {perm:04o}); reinstall the runtime to restore executable permissions"
        ));
    }
    if (perm & 0o400) == 0 {
        return Err(format!(
            "Python executable is missing owner read permission (mode {perm:04o})"
        ));
    }
    Ok(())
}

/// Validates that an engine directory component is not world-writable on Unix.
#[cfg_attr(not(any(unix, test)), allow(dead_code))]
pub(crate) fn validate_unix_dir_mode(mode: u32) -> Result<(), String> {
    let perm = mode & 0o7777;
    if (perm & 0o002) != 0 {
        return Err(format!(
            "Engine directory is world-writable (mode {perm:04o}); refusing to execute"
        ));
    }
    Ok(())
}

/// Normalizes Unix permissions on a newly staged Python binary: guarantees owner
/// `rwx`, strips special bits (`0o7000`), and strips group/world write (`0o022`).
#[cfg_attr(not(any(unix, test)), allow(dead_code))]
pub(crate) fn normalize_staged_python_mode(mode: u32) -> u32 {
    (mode & 0o755) | 0o700
}

fn collect_safe_relative_components(python_rel: &Path) -> Result<Vec<&OsStr>, RuntimeError> {
    let mut parts = Vec::new();
    for component in python_rel.components() {
        match component {
            Component::CurDir => {}
            Component::Normal(seg) => {
                let s = seg.to_string_lossy();
                if s.is_empty()
                    || s == ".."
                    || s.contains(':')
                    || s.chars().any(char::is_control)
                {
                    return Err(RuntimeError::Integrity(format!(
                        "unsafe python entry path segment: {}",
                        python_rel.display()
                    )));
                }
                parts.push(seg);
            }
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(RuntimeError::Integrity(format!(
                    "python entry escapes engine directory: {}",
                    python_rel.display()
                )));
            }
        }
    }
    if parts.is_empty() {
        return Err(RuntimeError::Integrity(
            "python entry path must not be empty".to_string(),
        ));
    }
    Ok(parts)
}

fn validate_regular_file_type(meta: &fs::Metadata, path: &Path) -> Result<(), RuntimeError> {
    let ft = meta.file_type();
    if is_symlink_or_reparse(meta) {
        return Err(RuntimeError::Integrity(format!(
            "refusing symlinked python executable: {}",
            path.display()
        )));
    }
    if ft.is_dir() {
        return Err(RuntimeError::Integrity(format!(
            "refusing directory as python executable: {}",
            path.display()
        )));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::FileTypeExt;
        let special = if ft.is_fifo() {
            Some("FIFO/named pipe")
        } else if ft.is_char_device() {
            Some("character device")
        } else if ft.is_block_device() {
            Some("block device")
        } else if ft.is_socket() {
            Some("socket")
        } else {
            None
        };
        if let Some(kind) = special {
            return Err(RuntimeError::Integrity(format!(
                "refusing non-regular python executable ({kind}): {}",
                path.display()
            )));
        }
    }
    if !ft.is_file() {
        return Err(RuntimeError::Integrity(format!(
            "refusing non-regular python executable: {}",
            path.display()
        )));
    }
    Ok(())
}

/// Inspects `engine_dir/python_rel` component-by-component without modifying
/// filesystem state or permissions.
///
/// - Returns `Ok(PythonPathPresence::Missing)` only when `engine_dir` or the
///   target file is absent along an otherwise real, non-symlink directory chain.
/// - Returns `Err(RuntimeError::Integrity(_))` on any symlink, Windows reparse
///   point, path escape, non-regular file (directory, FIFO, device, socket), or
///   invalid Unix permission bits (when `check_unix_permissions` is true).
/// - Accepts valid internal hardlinks (regular files canonically contained
///   inside `engine_dir`).
pub(crate) fn inspect_python_executable_in_engine(
    engine_dir: &Path,
    python_rel: &Path,
    check_unix_permissions: bool,
) -> Result<PythonPathPresence, RuntimeError> {
    let components = collect_safe_relative_components(python_rel)?;

    let root_meta = match fs::symlink_metadata(engine_dir) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(PythonPathPresence::Missing);
        }
        Err(error) => return Err(error.into()),
    };
    if is_symlink_or_reparse(&root_meta) {
        return Err(RuntimeError::Integrity(format!(
            "refusing symlinked engine root directory: {}",
            engine_dir.display()
        )));
    }
    if !root_meta.is_dir() {
        return Err(RuntimeError::Integrity(format!(
            "engine root path is not a directory: {}",
            engine_dir.display()
        )));
    }
    #[cfg(unix)]
    if check_unix_permissions {
        use std::os::unix::fs::PermissionsExt;
        validate_unix_dir_mode(root_meta.permissions().mode())
            .map_err(RuntimeError::Integrity)?;
    }

    let mut current = engine_dir.to_path_buf();
    for (idx, seg) in components.iter().enumerate() {
        current.push(seg);
        let meta = match fs::symlink_metadata(&current) {
            Ok(meta) => meta,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(PythonPathPresence::Missing);
            }
            Err(error) => return Err(error.into()),
        };
        let is_last = idx + 1 == components.len();
        if !is_last {
            if is_symlink_or_reparse(&meta) {
                return Err(RuntimeError::Integrity(format!(
                    "refusing symlinked engine directory component: {}",
                    current.display()
                )));
            }
            if !meta.is_dir() {
                return Err(RuntimeError::Integrity(format!(
                    "engine python path component is not a directory: {}",
                    current.display()
                )));
            }
            #[cfg(unix)]
            if check_unix_permissions {
                use std::os::unix::fs::PermissionsExt;
                validate_unix_dir_mode(meta.permissions().mode())
                    .map_err(RuntimeError::Integrity)?;
            }
            continue;
        }

        validate_regular_file_type(&meta, &current)?;
        let canon_root = fs::canonicalize(engine_dir)?;
        let canon_bin = fs::canonicalize(&current)?;
        if !canon_bin.starts_with(&canon_root) || canon_bin == canon_root {
            return Err(RuntimeError::Integrity(format!(
                "python executable escapes engine directory: {}",
                current.display()
            )));
        }
        #[cfg(unix)]
        if check_unix_permissions {
            use std::os::unix::fs::PermissionsExt;
            validate_unix_executable_mode(meta.permissions().mode())
                .map_err(RuntimeError::Integrity)?;
        }
    }

    #[cfg(not(unix))]
    let _ = check_unix_permissions;

    Ok(PythonPathPresence::Present(current))
}

pub(crate) fn validate_python_executable_in_engine(
    engine_dir: &Path,
    python_rel: &Path,
    check_unix_permissions: bool,
) -> Result<PathBuf, RuntimeError> {
    match inspect_python_executable_in_engine(engine_dir, python_rel, check_unix_permissions)? {
        PythonPathPresence::Present(path) => Ok(path),
        PythonPathPresence::Missing => Err(RuntimeError::Integrity(format!(
            "extracted engine missing python entry: {}",
            python_rel.display()
        ))),
    }
}

fn ensure_staged_python_unix_permissions(staged_python: &Path) -> Result<(), RuntimeError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let meta = fs::symlink_metadata(staged_python)?;
        validate_regular_file_type(&meta, staged_python)?;
        let current_mode = meta.permissions().mode() & 0o7777;
        let target_mode = normalize_staged_python_mode(current_mode);
        if current_mode != target_mode {
            fs::set_permissions(staged_python, fs::Permissions::from_mode(target_mode))?;
        }
    }
    #[cfg(not(unix))]
    let _ = staged_python;
    Ok(())
}

pub(crate) fn build_isolated_python_probe_command_with_env<I, K, V>(
    engine_dir: &Path,
    python_bin: &Path,
    config: &PythonProbeConfig,
    base_env: I,
) -> Command
where
    I: IntoIterator<Item = (K, V)>,
    K: AsRef<OsStr>,
    V: AsRef<OsStr>,
{
    let mut cmd = Command::new(python_bin);
    cmd.args(&config.args)
        .current_dir(engine_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .env_clear();
    let raw_env: Vec<(OsString, OsString)> = base_env
        .into_iter()
        .map(|(k, v)| (k.as_ref().to_os_string(), v.as_ref().to_os_string()))
        .collect();
    let appdir_root =
        crate::sidecar::mini_backend::env_sanitize::find_posix_appdir(&raw_env);
    for (key, value) in raw_env {
        if !should_strip_probe_env_key(&key)
            && let Some(sanitized) =
                crate::sidecar::mini_backend::env_sanitize::sanitize_appdir_loader_env_entry(
                    &key,
                    value,
                    appdir_root.as_deref(),
                )
        {
            cmd.env(key, sanitized);
        }
    }
    // Always re-apply explicit no-user-site and no-bytecode flags after clearing
    // all ambient PYTHON* variables.
    cmd.env("PYTHONNOUSERSITE", "1")
        .env("PYTHONDONTWRITEBYTECODE", "1");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd
}

pub(crate) fn build_isolated_python_probe_command(
    engine_dir: &Path,
    python_bin: &Path,
    config: &PythonProbeConfig,
) -> Command {
    build_isolated_python_probe_command_with_env(
        engine_dir,
        python_bin,
        config,
        std::env::vars_os(),
    )
}

pub(crate) fn classify_probe_spawn_error(
    python_bin: &Path,
    engine_dir: &Path,
    error: &std::io::Error,
) -> RuntimeError {
    tracing::warn!(
        python = %python_bin.display(),
        engine_dir = %engine_dir.display(),
        error = %error,
        raw_os_error = ?error.raw_os_error(),
        "isolated python probe failed to launch"
    );
    let raw = error.raw_os_error();
    let is_eacces = error.kind() == std::io::ErrorKind::PermissionDenied
        || (cfg!(unix) && matches!(raw, Some(13) | Some(1)));
    if is_eacces {
        return RuntimeError::Integrity(
            "Python runtime cannot execute (EACCES/noexec): the runtime directory may be mounted noexec or blocked by permissions. Reinstall the runtime on an executable filesystem."
                .to_string(),
        );
    }
    let is_bad_format =
        (cfg!(unix) && raw == Some(8)) || (cfg!(windows) && raw == Some(193));
    if is_bad_format {
        return RuntimeError::Integrity(format!(
            "Python runtime executable is invalid or incompatible with this platform (ENOEXEC/bad format): {error}. Reinstall the runtime."
        ));
    }
    if error.kind() == std::io::ErrorKind::NotFound {
        return RuntimeError::Integrity(format!(
            "Python runtime failed to launch due to missing interpreter or shared dynamic loader: {error}. Reinstall the runtime."
        ));
    }
    RuntimeError::Integrity(format!(
        "Python runtime probe failed to launch: {error}"
    ))
}

struct ChildReaper {
    child: Option<Child>,
}

impl ChildReaper {
    fn new(child: Child) -> Self {
        Self { child: Some(child) }
    }

    fn as_mut(&mut self) -> Option<&mut Child> {
        self.child.as_mut()
    }

    fn mark_exited(&mut self) {
        self.child = None;
    }

    fn reap_now(&mut self) {
        if let Some(mut child) = self.child.take() {
            if let Err(error) = child.kill()
                && error.kind() != std::io::ErrorKind::InvalidInput
            {
                tracing::warn!(
                    pid = child.id(),
                    error = %error,
                    "failed to kill timed-out or cancelled python probe child"
                );
            }
            if let Err(error) = child.wait() {
                tracing::warn!(
                    pid = child.id(),
                    error = %error,
                    "failed to reap python probe child"
                );
            }
        }
    }
}

impl Drop for ChildReaper {
    fn drop(&mut self) {
        self.reap_now();
    }
}

fn spawn_bounded_stderr_drain(
    stderr: Option<std::process::ChildStderr>,
) -> mpsc::Receiver<String> {
    let (tx, rx) = mpsc::channel();
    let Some(mut pipe) = stderr else {
        let _ = tx.send(String::new());
        return rx;
    };
    if let Err(error) = std::thread::Builder::new()
        .name("koma-python-probe-stderr".to_string())
        .spawn(move || {
            let mut captured = Vec::new();
            let mut buf = [0_u8; 512];
            loop {
                match pipe.read(&mut buf) {
                    Ok(0) => break,
                    Ok(read) => {
                        let remaining = MAX_PROBE_STDERR_BYTES.saturating_sub(captured.len());
                        if remaining > 0 {
                            captured.extend_from_slice(&buf[..read.min(remaining)]);
                        }
                    }
                    Err(read_error) => {
                        tracing::debug!(error = %read_error, "stopped reading python probe stderr");
                        break;
                    }
                }
            }
            let snippet = String::from_utf8_lossy(&captured)
                .replace(['\r', '\n'], " ")
                .trim()
                .to_string();
            let _ = tx.send(snippet);
        })
    {
        tracing::warn!(error = %error, "failed to spawn python probe stderr drain thread");
    }
    rx
}

/// Runs the isolated subprocess probe against an already-located binary path.
/// Caller is responsible for path/type/permission validation via
/// `probe_python_executable` (exposed directly for targeted `EACCES` tests).
pub(crate) fn probe_python_binary_raw(
    engine_dir: &Path,
    python_bin: &Path,
    config: &PythonProbeConfig,
    mut is_cancelled: impl FnMut() -> bool,
) -> Result<(), RuntimeError> {
    if is_cancelled() {
        return Err(RuntimeError::Message(CANCELLED_MESSAGE.to_string()));
    }

    let mut cmd = build_isolated_python_probe_command(engine_dir, python_bin, config);
    let mut child = cmd
        .spawn()
        .map_err(|error| classify_probe_spawn_error(python_bin, engine_dir, &error))?;
    let stderr_rx = spawn_bounded_stderr_drain(child.stderr.take());
    let mut reaper = ChildReaper::new(child);

    let deadline = Instant::now() + config.timeout;
    let status = loop {
        let try_status = match reaper.as_mut() {
            Some(child) => child.try_wait(),
            None => {
                return Err(RuntimeError::Integrity(
                    "Python runtime probe lost child process handle".to_string(),
                ));
            }
        };
        match try_status {
            Ok(Some(status)) => {
                reaper.mark_exited();
                break status;
            }
            Ok(None) => {}
            Err(error) => {
                reaper.reap_now();
                return Err(error.into());
            }
        }
        if is_cancelled() {
            reaper.reap_now();
            return Err(RuntimeError::Message(CANCELLED_MESSAGE.to_string()));
        }
        if Instant::now() >= deadline {
            reaper.reap_now();
            return Err(RuntimeError::Integrity(format!(
                "Python runtime probe timed out after {}ms; reinstall the runtime",
                config.timeout.as_millis()
            )));
        }
        std::thread::sleep(PROBE_POLL_INTERVAL);
    };

    if !status.success() {
        let stderr_snippet = match stderr_rx.recv_timeout(STDERR_JOIN_TIMEOUT) {
            Ok(text) => text,
            Err(recv_error) => {
                tracing::debug!(
                    error = %recv_error,
                    "python probe stderr snippet unavailable before timeout"
                );
                String::new()
            }
        };
        let suffix = if stderr_snippet.is_empty() {
            String::new()
        } else {
            let truncated: String = stderr_snippet.chars().take(180).collect();
            format!(" ({truncated})")
        };
        return Err(RuntimeError::Integrity(format!(
            "Python runtime probe exited with {status}{suffix}"
        )));
    }
    Ok(())
}

/// Validates `engine_dir/python_rel` (regular file, no symlink/escape, valid
/// Unix permissions — without mutating disk permissions) and runs the isolated
/// subprocess probe with timeout and cancellation support.
pub(crate) fn probe_python_executable(
    engine_dir: &Path,
    python_rel: &Path,
    config: &PythonProbeConfig,
    mut is_cancelled: impl FnMut() -> bool,
) -> Result<PathBuf, RuntimeError> {
    if is_cancelled() {
        return Err(RuntimeError::Message(CANCELLED_MESSAGE.to_string()));
    }
    let python_bin = validate_python_executable_in_engine(engine_dir, python_rel, true)?;
    probe_python_binary_raw(engine_dir, &python_bin, config, is_cancelled)?;
    Ok(python_bin)
}

fn remove_staging_dir_logged(temp_extract_dir: &Path, context: &str) {
    if let Err(error) = fs::remove_dir_all(temp_extract_dir)
        && error.kind() != std::io::ErrorKind::NotFound
    {
        tracing::warn!(
            path = %temp_extract_dir.display(),
            context,
            error = %error,
            "failed to remove layered engine staging directory"
        );
    }
}

pub(crate) fn extract_layered_engine_parts(
    part_paths: &[PathBuf],
    temp_extract_dir: &Path,
    python_rel: &Path,
) -> Result<PathBuf, RuntimeError> {
    match fs::symlink_metadata(temp_extract_dir) {
        Ok(meta) => {
            if is_symlink_or_reparse(&meta) {
                return Err(RuntimeError::Integrity(format!(
                    "refusing symlinked engine staging directory: {}",
                    temp_extract_dir.display()
                )));
            }
            if meta.is_dir() {
                fs::remove_dir_all(temp_extract_dir)?;
            } else {
                fs::remove_file(temp_extract_dir)?;
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let extracted = (|| -> Result<PathBuf, RuntimeError> {
        for part_path in part_paths {
            extract_tar_zst_file(part_path, temp_extract_dir)?;
        }
        let staged_python =
            validate_python_executable_in_engine(temp_extract_dir, python_rel, false)?;
        ensure_staged_python_unix_permissions(&staged_python)?;
        validate_python_executable_in_engine(temp_extract_dir, python_rel, true)
    })();
    if extracted.is_err() {
        remove_staging_dir_logged(temp_extract_dir, "rollback failed engine extraction");
    }
    extracted
}

/// Extracts engine parts into `temp_extract_dir`, validates and probes the
/// relocated Python executable in isolation, and atomically swaps the staged
/// directory into `engine_dir` only after the probe succeeds.
///
/// On failure OR cancellation, removes `temp_extract_dir`, preserves any
/// previously installed `engine_dir`, and never deletes cached `part_paths`.
pub(crate) fn stage_probe_and_activate_engine(
    part_paths: &[PathBuf],
    temp_extract_dir: &Path,
    engine_dir: &Path,
    python_rel: &Path,
    config: &PythonProbeConfig,
    mut is_cancelled: impl FnMut() -> bool,
) -> Result<PathBuf, RuntimeError> {
    if is_cancelled() {
        return Err(RuntimeError::Message(CANCELLED_MESSAGE.to_string()));
    }
    let _staged_python = extract_layered_engine_parts(part_paths, temp_extract_dir, python_rel)?;
    if let Err(error) = probe_python_executable(
        temp_extract_dir,
        python_rel,
        config,
        &mut is_cancelled,
    ) {
        remove_staging_dir_logged(temp_extract_dir, "rollback engine staging after probe failure");
        return Err(error);
    }
    if is_cancelled() {
        remove_staging_dir_logged(temp_extract_dir, "cleanup engine staging after cancel");
        return Err(RuntimeError::Message(CANCELLED_MESSAGE.to_string()));
    }
    if let Some(parent) = engine_dir.parent()
        && let Err(error) = fs::create_dir_all(parent)
    {
        remove_staging_dir_logged(temp_extract_dir, "rollback engine staging after parent mkdir");
        return Err(error.into());
    }
    if let Err(error) = swap_dir_two_phase(temp_extract_dir, engine_dir) {
        remove_staging_dir_logged(temp_extract_dir, "rollback engine staging after swap error");
        return Err(error);
    }
    Ok(engine_dir.join(python_rel))
}

#[cfg(test)]
#[path = "engine_stage_tests.rs"]
mod tests;
