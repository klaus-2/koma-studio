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

pub(crate) const PRIVATE_CACHE_DIR_MODE: u32 = 0o700;

#[allow(dead_code)] // Non-host variant is constructed on the opposite OS target and in unit tests.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DownloadCachePlatform {
    Unix,
    Windows,
}

impl DownloadCachePlatform {
    pub(crate) const fn current() -> Self {
        #[cfg(unix)]
        {
            Self::Unix
        }
        #[cfg(not(unix))]
        {
            Self::Windows
        }
    }
}

pub(crate) fn resolve_runtime_download_cache_dir_for(
    platform: DownloadCachePlatform,
    app_cache_dir: Option<&Path>,
    temp_dir: &Path,
) -> Result<PathBuf, RuntimeError> {
    match platform {
        DownloadCachePlatform::Unix => {
            let cache_root = app_cache_dir.ok_or_else(|| {
                RuntimeError::Message(
                    "Unable to resolve per-user app cache directory for runtime downloads."
                        .to_string(),
                )
            })?;
            if cache_root.as_os_str().is_empty() {
                return Err(RuntimeError::Message(
                    "Per-user app cache directory is empty.".to_string(),
                ));
            }
            Ok(cache_root.join(RUNTIME_DOWNLOAD_DIR))
        }
        DownloadCachePlatform::Windows => Ok(temp_dir.join(RUNTIME_DOWNLOAD_DIR)),
    }
}

/// Resolves the runtime download cache directory for the current platform:
/// - Unix (Linux/macOS): private subdirectory under per-user `app_cache_dir()` (never global `/tmp`).
/// - Windows: per-user `%LOCALAPPDATA%/Temp/koma-runtime-downloads` (preserved).
pub(crate) fn runtime_download_cache_dir<R: Runtime>(
    app: &AppHandle<R>,
) -> Result<PathBuf, RuntimeError> {
    let app_cache = match DownloadCachePlatform::current() {
        DownloadCachePlatform::Unix => Some(app.path().app_cache_dir()?),
        DownloadCachePlatform::Windows => None,
    };
    resolve_runtime_download_cache_dir_for(
        DownloadCachePlatform::current(),
        app_cache.as_deref(),
        &env::temp_dir(),
    )
}

/// Resolves the download cache directory for state display or best-effort maintenance,
/// emitting a structured warning if resolution fails rather than silently discarding the error.
pub(crate) fn runtime_download_cache_dir_logged<R: Runtime>(
    app: &AppHandle<R>,
    context: &str,
) -> Option<PathBuf> {
    match runtime_download_cache_dir(app) {
        Ok(path) => Some(path),
        Err(error) => {
            tracing::warn!(
                context,
                error = %error,
                "failed to resolve runtime download cache directory"
            );
            None
        }
    }
}

/// Resolves and creates the per-user download cache directory with private (`0700`) permissions on Unix.
pub(crate) fn prepare_runtime_download_cache_dir<R: Runtime>(
    app: &AppHandle<R>,
) -> Result<PathBuf, RuntimeError> {
    let dir = runtime_download_cache_dir(app)?;
    ensure_private_download_cache_dir(&dir)?;
    Ok(dir)
}

/// Ensures `dir` exists as a real (non-symlink) directory and enforces `0700` permissions on Unix.
/// On Unix, creates missing components directly with mode `0700` (avoiding umask exposure windows)
/// and applies/verifies `0700` through a validated directory file descriptor (avoiding chmod TOCTOU).
pub(crate) fn ensure_private_download_cache_dir(dir: &Path) -> Result<(), RuntimeError> {
    ensure_private_download_cache_dir_with_hooks(
        dir,
        create_private_dir_components,
        harden_private_dir_permissions,
    )
}

fn ensure_private_download_cache_dir_with_hooks<FCreate, FHarden>(
    dir: &Path,
    create_components: FCreate,
    harden_dir: FHarden,
) -> Result<(), RuntimeError>
where
    FCreate: FnOnce(&Path, u32) -> Result<(), RuntimeError>,
    FHarden: FnOnce(&Path, u32) -> Result<(), RuntimeError>,
{
    if dir
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(RuntimeError::Integrity(format!(
            "refusing parent-dir component in runtime download cache directory: {}",
            dir.display()
        )));
    }
    if let Ok(meta) = fs::symlink_metadata(dir) {
        if meta.file_type().is_symlink() {
            return Err(RuntimeError::Integrity(format!(
                "refusing symlinked runtime download cache directory: {}",
                dir.display()
            )));
        }
        if !meta.is_dir() {
            return Err(RuntimeError::Integrity(format!(
                "runtime download cache path is not a directory: {}",
                dir.display()
            )));
        }
    }
    create_components(dir, PRIVATE_CACHE_DIR_MODE)?;
    let meta = fs::symlink_metadata(dir)?;
    if meta.file_type().is_symlink() {
        return Err(RuntimeError::Integrity(format!(
            "refusing symlinked runtime download cache directory: {}",
            dir.display()
        )));
    }
    if !meta.is_dir() {
        return Err(RuntimeError::Integrity(format!(
            "runtime download cache path is not a directory: {}",
            dir.display()
        )));
    }
    harden_dir(dir, PRIVATE_CACHE_DIR_MODE)?;
    Ok(())
}

fn create_private_dir_components(dir: &Path, mode: u32) -> Result<(), RuntimeError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;

        let mut current = PathBuf::new();
        for component in dir.components() {
            match component {
                Component::Prefix(prefix) => current.push(prefix.as_os_str()),
                Component::RootDir => current.push(Path::new("/")),
                Component::CurDir => {}
                Component::ParentDir => {
                    return Err(RuntimeError::Integrity(format!(
                        "refusing parent-dir component in runtime download cache directory: {}",
                        dir.display()
                    )));
                }
                Component::Normal(part) => {
                    current.push(part);
                    match fs::symlink_metadata(&current) {
                        Ok(meta) => {
                            if current == dir && meta.file_type().is_symlink() {
                                return Err(RuntimeError::Integrity(format!(
                                    "refusing symlinked runtime download cache directory: {}",
                                    dir.display()
                                )));
                            }
                            // Allow pre-existing OS symlinks on ancestor paths (e.g. macOS `/var -> /private/var`),
                            // but ensure any existing component resolves to a directory.
                            if !meta.is_dir() && !fs::metadata(&current).map(|m| m.is_dir()).unwrap_or(false) {
                                return Err(RuntimeError::Integrity(format!(
                                    "runtime download cache component is not a directory: {}",
                                    current.display()
                                )));
                            }
                        }
                        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                            let mut builder = fs::DirBuilder::new();
                            builder.mode(mode);
                            match builder.create(&current) {
                                Ok(()) => {}
                                Err(create_err)
                                    if create_err.kind() == std::io::ErrorKind::AlreadyExists =>
                                {
                                    let existing = fs::symlink_metadata(&current)?;
                                    if existing.file_type().is_symlink() || !existing.is_dir() {
                                        return Err(RuntimeError::Integrity(format!(
                                            "refusing unexpected non-directory or symlink created at: {}",
                                            current.display()
                                        )));
                                    }
                                }
                                Err(create_err) => return Err(create_err.into()),
                            }
                        }
                        Err(err) => return Err(err.into()),
                    }
                }
            }
        }
        Ok(())
    }
    #[cfg(not(unix))]
    {
        let _ = mode;
        fs::create_dir_all(dir)?;
        Ok(())
    }
}

fn harden_private_dir_permissions(dir: &Path, mode: u32) -> Result<(), RuntimeError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        let before = fs::symlink_metadata(dir)?;
        if before.file_type().is_symlink() || !before.is_dir() {
            return Err(RuntimeError::Integrity(format!(
                "refusing non-directory or symlinked runtime download cache: {}",
                dir.display()
            )));
        }
        let dir_fd = File::open(dir)?;
        let fd_meta = dir_fd.metadata()?;
        if !fd_meta.is_dir()
            || fd_meta.dev() != before.dev()
            || fd_meta.ino() != before.ino()
        {
            return Err(RuntimeError::Integrity(format!(
                "runtime download cache directory changed concurrently before chmod: {}",
                dir.display()
            )));
        }
        // Apply mode on the validated file descriptor (`fchmod`) rather than by path.
        dir_fd.set_permissions(fs::Permissions::from_mode(mode))?;
        let after = fs::symlink_metadata(dir)?;
        if after.file_type().is_symlink()
            || after.dev() != fd_meta.dev()
            || after.ino() != fd_meta.ino()
        {
            return Err(RuntimeError::Integrity(format!(
                "runtime download cache directory was replaced during chmod: {}",
                dir.display()
            )));
        }
        Ok(())
    }
    #[cfg(not(unix))]
    {
        let _ = (dir, mode);
        Ok(())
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unix_download_cache_isolates_distinct_users_and_never_uses_shared_tmp() {
        let shared_tmp = Path::new("/tmp");
        let alice_cache = Path::new("/home/alice/.cache/com.koma.studio");
        let bob_cache = Path::new("/home/bob/.cache/com.koma.studio");

        let alice_dir = resolve_runtime_download_cache_dir_for(
            DownloadCachePlatform::Unix,
            Some(alice_cache),
            shared_tmp,
        )
        .expect("alice unix cache resolves");
        let bob_dir = resolve_runtime_download_cache_dir_for(
            DownloadCachePlatform::Unix,
            Some(bob_cache),
            shared_tmp,
        )
        .expect("bob unix cache resolves");

        assert_eq!(alice_dir, alice_cache.join(RUNTIME_DOWNLOAD_DIR));
        assert_eq!(bob_dir, bob_cache.join(RUNTIME_DOWNLOAD_DIR));
        assert_ne!(alice_dir, bob_dir);
        assert!(!alice_dir.starts_with(shared_tmp));
        assert!(!bob_dir.starts_with(shared_tmp));

        // Missing or empty app_cache_dir on Unix must fail rather than falling back to /tmp.
        assert!(
            resolve_runtime_download_cache_dir_for(
                DownloadCachePlatform::Unix,
                None,
                shared_tmp,
            )
            .is_err()
        );
        assert!(
            resolve_runtime_download_cache_dir_for(
                DownloadCachePlatform::Unix,
                Some(Path::new("")),
                shared_tmp,
            )
            .is_err()
        );
    }

    #[test]
    fn windows_download_cache_preserves_per_user_temp_location() {
        let win_temp = Path::new(r"C:\Users\João Silva\AppData\Local\Temp");
        let app_cache = Path::new(r"C:\Users\João Silva\AppData\Local\com.koma.studio");

        let resolved = resolve_runtime_download_cache_dir_for(
            DownloadCachePlatform::Windows,
            Some(app_cache),
            win_temp,
        )
        .expect("windows cache resolves");

        assert_eq!(resolved, win_temp.join(RUNTIME_DOWNLOAD_DIR));
    }

    #[test]
    fn private_cache_dir_supports_spaces_accents_enforces_0700_and_reuses_partials() {
        let root = tempfile::tempdir().expect("tempdir");
        let user_cache = root.path().join("João Silva").join("Área de Cache");
        let cache_dir = resolve_runtime_download_cache_dir_for(
            DownloadCachePlatform::Unix,
            Some(&user_cache),
            root.path(),
        )
        .expect("resolve accented unix path");

        let mut create_mode: Option<u32> = None;
        let mut harden_mode: Option<u32> = None;
        ensure_private_download_cache_dir_with_hooks(
            &cache_dir,
            |path, mode| {
                assert_eq!(path, cache_dir.as_path());
                create_mode = Some(mode);
                create_private_dir_components(path, mode)
            },
            |path, mode| {
                assert_eq!(path, cache_dir.as_path());
                harden_mode = Some(mode);
                harden_private_dir_permissions(path, mode)
            },
        )
        .expect("create private cache dir");

        assert!(cache_dir.is_dir());
        assert_eq!(create_mode, Some(0o700));
        assert_eq!(harden_mode, Some(0o700));

        // Parent-dir traversal in cache path must be rejected.
        let traversal = user_cache.join("..").join(RUNTIME_DOWNLOAD_DIR);
        assert!(matches!(
            ensure_private_download_cache_dir(&traversal),
            Err(RuntimeError::Integrity(_))
        ));

        // Reusing a recent partial file inside the private cache directory works with accents/spaces.
        let partial = cache_dir.join("engine-part-00.tar.zst");
        fs::write(&partial, b"partial-bytes-12345").expect("write partial");
        assert_eq!(
            existing_download_bytes(&partial, 1024).expect("read partial length"),
            19
        );

        // Non-directory file at the cache path must be rejected with Integrity error.
        let file_instead = root.path().join("not-a-dir");
        fs::write(&file_instead, b"file").expect("write blocking file");
        let err = ensure_private_download_cache_dir(&file_instead)
            .expect_err("file at cache path must fail");
        assert!(matches!(err, RuntimeError::Integrity(_)));
    }

    #[tokio::test]
    async fn private_cache_resumes_existing_partial_with_range_without_redownloading() {
        use std::io::{Read, Write};
        use std::sync::{
            Arc, Mutex,
            atomic::{AtomicUsize, Ordering},
        };

        let root = tempfile::tempdir().expect("tempdir");
        let shared_tmp = root.path().join("tmp");
        let user_cache = root.path().join("João Silva").join("Área de Cache");
        let cache_dir = resolve_runtime_download_cache_dir_for(
            DownloadCachePlatform::Unix,
            Some(&user_cache),
            &shared_tmp,
        )
        .expect("resolve private cache dir");
        ensure_private_download_cache_dir(&cache_dir).expect("prepare private cache dir");

        let payload = b"0123456789abcdef-private-cache-resume-payload-rest-of-archive-ok";
        let partial_len = 16;
        let partial_path = cache_dir.join("engine-part-00.tar.zst");
        fs::write(&partial_path, &payload[..partial_len]).expect("seed recent partial");

        // Run 24h sweep first to confirm the recent private partial survives before resuming.
        let store = MiniBackendRuntimeStore::default();
        let sweep = crate::runtime::temp_sweeper::sweep_stale_download_cache(
            &cache_dir,
            Duration::from_secs(24 * 3600),
            &store,
        );
        assert!(sweep.removed.is_empty());
        assert!(partial_path.is_file());

        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind local server");
        let address = listener.local_addr().expect("local addr");
        let received_ranges = Arc::new(Mutex::new(Vec::<String>::new()));
        let bytes_served = Arc::new(AtomicUsize::new(0));
        let request_count = Arc::new(AtomicUsize::new(0));

        let srv_ranges = Arc::clone(&received_ranges);
        let srv_bytes = Arc::clone(&bytes_served);
        let srv_reqs = Arc::clone(&request_count);
        let body = payload.to_vec();
        let server_thread = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept resume request");
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .expect("read timeout");
            let mut req_buf = Vec::new();
            let mut chunk = [0_u8; 512];
            loop {
                let n = stream.read(&mut chunk).expect("read http request");
                if n == 0 {
                    break;
                }
                req_buf.extend_from_slice(&chunk[..n]);
                if req_buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
            srv_reqs.fetch_add(1, Ordering::SeqCst);
            let header = String::from_utf8_lossy(&req_buf);
            let range_val = header.lines().find_map(|line| {
                let (k, v) = line.split_once(':')?;
                k.eq_ignore_ascii_case("range").then(|| v.trim().to_string())
            });
            let start = range_val
                .as_deref()
                .and_then(|v| v.strip_prefix("bytes="))
                .and_then(|v| v.split('-').next())
                .and_then(|v| v.parse::<usize>().ok())
                .unwrap_or(0);
            if let Some(val) = range_val {
                srv_ranges.lock().unwrap().push(val);
            }
            let slice = &body[start.min(body.len())..];
            srv_bytes.fetch_add(slice.len(), Ordering::SeqCst);
            let response = format!(
                "HTTP/1.1 206 Partial Content\r\nContent-Length: {}\r\nContent-Range: bytes {start}-{}/{}\r\nConnection: close\r\n\r\n",
                slice.len(),
                body.len() - 1,
                body.len()
            );
            stream.write_all(response.as_bytes()).expect("write headers");
            stream.write_all(slice).expect("write partial body");
        });

        let client = reqwest::Client::builder()
            .no_proxy()
            .build()
            .expect("http client");
        let url = format!("http://{address}/engine-part-00.tar.zst");
        crate::runtime::layered::install::download_once_with_resume_with_client(
            &client,
            &url,
            &partial_path,
            payload.len() as u64,
            || false,
            |_, _| Ok(()),
        )
        .await
        .expect("resume download from private cache must succeed");

        server_thread.join().expect("server thread exits cleanly");

        assert_eq!(request_count.load(Ordering::SeqCst), 1);
        assert_eq!(
            *received_ranges.lock().unwrap(),
            vec![format!("bytes={partial_len}-")]
        );
        assert_eq!(
            bytes_served.load(Ordering::SeqCst),
            payload.len() - partial_len,
            "server must only transfer the remaining tail, never re-downloading the whole file"
        );
        assert_eq!(
            fs::read(&partial_path).expect("read completed file"),
            payload
        );
    }

    #[cfg(unix)]
    #[test]
    fn unix_private_cache_dir_enforces_0700_permissions_and_rejects_symlinks() {
        use std::os::unix::fs::{PermissionsExt, symlink};

        let root = tempfile::tempdir().expect("tempdir");
        let cache_dir = root.path().join("João Silva").join(RUNTIME_DOWNLOAD_DIR);
        fs::create_dir_all(&cache_dir).expect("precreate dir");
        fs::set_permissions(&cache_dir, fs::Permissions::from_mode(0o755))
            .expect("set loose perms");

        ensure_private_download_cache_dir(&cache_dir).expect("tighten permissions to 0700");
        let mode = fs::symlink_metadata(&cache_dir)
            .expect("metadata")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o700);

        let target = root.path().join("target-dir");
        fs::create_dir(&target).expect("create target");
        let link = root.path().join("symlink-cache");
        symlink(&target, &link).expect("create symlink");
        let err = ensure_private_download_cache_dir(&link)
            .expect_err("symlinked cache directory must be rejected");
        assert!(matches!(err, RuntimeError::Integrity(_)));
    }
}
