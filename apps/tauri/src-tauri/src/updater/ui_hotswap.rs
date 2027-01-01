use std::{
    borrow::Cow,
    fs,
    path::{Component, Path, PathBuf},
    sync::{
        Arc, RwLock,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use tauri::{
    App, AppHandle, Manager, Runtime,
    utils::assets::{AssetKey, CspHash},
};
use tokio::io::AsyncWriteExt;

use crate::runtime::{
    layered::{
        manifest::{atomic_write_file_preserve, swap_dir_two_phase, validate_safe_subpath},
        tar_zst::{extract_tar_zst_file, sha256_hex_file},
    },
    manifest_trust::{
        ensure_runtime_archive_url, validate_manifest_relative_path, validate_sha256_hex,
    },
};

use super::release_manifest::{
    UPDATER_MINISIGN_PUBKEY, UiBundleDescriptor, current_native_abi_version, effective_version,
    parse_semver_lenient, verify_minisign_file_and_sha256, verify_minisign_trusted_version,
};

const UI_STATE_FILE_NAME: &str = "ui-state.json";

pub(crate) fn active_app_version<R: Runtime>(app: &AppHandle<R>) -> String {
    let ui_version = app
        .try_state::<HotswapHandle>()
        .and_then(|handle| handle.active_version());
    effective_version(
        &app.package_info().version.to_string(),
        ui_version.as_deref(),
    )
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UiHotswapStateFile {
    pub active_version: Option<String>,
    pub previous_version: Option<String>,
    pub pending_ack: bool,
    pub boot_failures: u32,
    pub native_abi_version: u32,
}

impl Default for UiHotswapStateFile {
    fn default() -> Self {
        Self {
            active_version: None,
            previous_version: None,
            pending_ack: false,
            boot_failures: 0,
            native_abi_version: current_native_abi_version(),
        }
    }
}

#[derive(Debug, Default)]
struct HotswapInner {
    active_bundle_dir: Option<PathBuf>,
    active_version: Option<String>,
    app_data_dir: Option<PathBuf>,
    startup_resolved: bool,
}

#[derive(Clone, Default)]
pub struct HotswapHandle {
    inner: Arc<RwLock<HotswapInner>>,
}

impl HotswapHandle {
    pub fn set_active(&self, version: Option<String>, bundle_dir: Option<PathBuf>) {
        if let Ok(mut guard) = self.inner.write() {
            guard.active_version = version;
            guard.active_bundle_dir = bundle_dir;
        }
    }

    pub fn active_version(&self) -> Option<String> {
        self.inner
            .read()
            .ok()
            .and_then(|guard| guard.active_version.clone())
    }

    pub fn active_bundle_dir(&self) -> Option<PathBuf> {
        self.inner
            .read()
            .ok()
            .and_then(|guard| guard.active_bundle_dir.clone())
    }

    /// Resolve any staged UI OTA bundle once on startup (before the main window loads).
    pub fn resolve_startup_if_needed<R: Runtime>(&self, app: &AppHandle<R>) {
        let Ok(app_data_dir) = app.path().app_data_dir() else {
            return;
        };
        if cfg!(dev) {
            if let Ok(mut guard) = self.inner.write() {
                guard.app_data_dir = Some(app_data_dir);
                guard.startup_resolved = true;
            }
            return;
        }
        let native_version = app.package_info().version.to_string();
        let abi = current_native_abi_version();
        self.resolve_startup_in_dir(app_data_dir, &native_version, abi);
    }

    pub fn resolve_startup_in_dir(&self, app_data_dir: PathBuf, native_version: &str, abi: u32) {
        let root = app_data_dir.join("ui-bundles");
        if let Ok(mut guard) = self.inner.write() {
            if guard.startup_resolved {
                return;
            }
            guard.startup_resolved = true;
            guard.app_data_dir = Some(app_data_dir);
        } else {
            return;
        }

        let bundles_root = root.join("bundles");
        let mut state = read_ui_state(&root).unwrap_or_default();

        match resolve_startup_decision(&mut state, &bundles_root, native_version, abi) {
            StartupDecision::UseBundle {
                version,
                dir,
                state_changed,
            } => {
                if state_changed {
                    let _ = write_ui_state(&root, &state);
                }
                self.set_active(Some(version.clone()), Some(dir.clone()));
                log::info!(
                    "ui-hotswap: serving staged UI bundle v{version} from {}",
                    dir.display()
                );
            }
            StartupDecision::UseEmbedded { state_changed } => {
                if state_changed {
                    let _ = write_ui_state(&root, &state);
                }
                self.set_active(None, None);
                log::info!("ui-hotswap: serving embedded UI (native v{native_version})");
            }
        }
    }
}

pub struct NoopAssets;

impl<R: Runtime> tauri::Assets<R> for NoopAssets {
    fn get(&self, _key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        None
    }

    fn iter(&self) -> Box<dyn Iterator<Item = (Cow<'_, str>, Cow<'_, [u8]>)> + '_> {
        Box::new(std::iter::empty())
    }

    fn csp_hashes(&self, _html_path: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        Box::new(std::iter::empty())
    }
}

pub struct HotswapAssets<R: Runtime> {
    embedded: Box<dyn tauri::Assets<R>>,
    handle: HotswapHandle,
}

impl<R: Runtime> HotswapAssets<R> {
    pub fn new(embedded: Box<dyn tauri::Assets<R>>, handle: HotswapHandle) -> Self {
        Self { embedded, handle }
    }
}

impl<R: Runtime> tauri::Assets<R> for HotswapAssets<R> {
    fn setup(&self, app: &App<R>) {
        self.embedded.setup(app);
        self.handle.resolve_startup_if_needed(app.handle());
    }

    fn get(&self, key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        if let Some(bundle_dir) = self.handle.active_bundle_dir()
            && let Some(rel) = sanitize_asset_key(key.as_ref())
        {
            let candidate = bundle_dir.join(rel);
            if candidate.is_file()
                && let Ok(bytes) = fs::read(&candidate)
            {
                return Some(Cow::Owned(bytes));
            }
        }
        self.embedded.get(key)
    }

    fn iter(&self) -> Box<dyn Iterator<Item = (Cow<'_, str>, Cow<'_, [u8]>)> + '_> {
        self.embedded.iter()
    }

    fn csp_hashes(&self, html_path: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        if self.handle.active_bundle_dir().is_some() {
            Box::new(std::iter::empty())
        } else {
            self.embedded.csp_hashes(html_path)
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum StartupDecision {
    UseBundle {
        version: String,
        dir: PathBuf,
        state_changed: bool,
    },
    UseEmbedded {
        state_changed: bool,
    },
}

pub fn sanitize_asset_key(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim().trim_start_matches('/');
    let rel = if trimmed.is_empty() {
        "index.html"
    } else {
        trimmed
    };
    if rel.contains('\\') || rel.contains(':') || rel.chars().any(char::is_control) {
        return None;
    }
    let mut clean = PathBuf::new();
    for component in Path::new(rel).components() {
        match component {
            Component::Normal(part) => {
                let s = part.to_string_lossy();
                if s == ".." || s.is_empty() {
                    return None;
                }
                clean.push(part);
            }
            _ => return None,
        }
    }
    if clean.as_os_str().is_empty() {
        None
    } else {
        Some(clean)
    }
}

pub fn resolve_startup_decision(
    state: &mut UiHotswapStateFile,
    bundles_root: &Path,
    native_pkg_version: &str,
    current_native_abi: u32,
) -> StartupDecision {
    if state.native_abi_version != current_native_abi {
        *state = UiHotswapStateFile {
            native_abi_version: current_native_abi,
            ..Default::default()
        };
        return StartupDecision::UseEmbedded {
            state_changed: true,
        };
    }

    let Some(active) = state.active_version.clone() else {
        return StartupDecision::UseEmbedded {
            state_changed: false,
        };
    };

    if let (Some(native_v), Some(active_v)) = (
        parse_semver_lenient(native_pkg_version),
        parse_semver_lenient(&active),
    ) && native_v >= active_v
    {
        state.active_version = None;
        state.previous_version = None;
        state.pending_ack = false;
        state.boot_failures = 0;
        return StartupDecision::UseEmbedded {
            state_changed: true,
        };
    }

    let mut changed = false;
    if state.pending_ack {
        state.boot_failures = state.boot_failures.saturating_add(1);
        changed = true;
        if state.boot_failures >= 2 {
            log::warn!(
                "ui-hotswap: bundle {active} crashed/unacked {} times; rolling back",
                state.boot_failures
            );
            state.active_version = state.previous_version.take();
            state.pending_ack = false;
            state.boot_failures = 0;
            if let Some(ref fallback) = state.active_version
                && let Some(dir) = valid_bundle_dir(bundles_root, fallback, native_pkg_version)
            {
                return StartupDecision::UseBundle {
                    version: fallback.clone(),
                    dir,
                    state_changed: true,
                };
            }
            state.active_version = None;
            return StartupDecision::UseEmbedded {
                state_changed: true,
            };
        }
    }

    if let Some(dir) = valid_bundle_dir(bundles_root, &active, native_pkg_version) {
        return StartupDecision::UseBundle {
            version: active,
            dir,
            state_changed: changed,
        };
    }

    state.active_version = None;
    state.pending_ack = false;
    state.boot_failures = 0;
    if let Some(fallback) = state.previous_version.take()
        && let Some(dir) = valid_bundle_dir(bundles_root, &fallback, native_pkg_version)
    {
        state.active_version = Some(fallback.clone());
        return StartupDecision::UseBundle {
            version: fallback,
            dir,
            state_changed: true,
        };
    }

    StartupDecision::UseEmbedded {
        state_changed: true,
    }
}

fn valid_bundle_dir(
    bundles_root: &Path,
    version: &str,
    native_pkg_version: &str,
) -> Option<PathBuf> {
    if validate_manifest_relative_path(version).is_err() {
        return None;
    }
    if let (Some(native_v), Some(ver)) = (
        parse_semver_lenient(native_pkg_version),
        parse_semver_lenient(version),
    ) && native_v >= ver
    {
        return None;
    }
    let dir = bundles_root.join(version);
    if dir.join("index.html").is_file() {
        Some(dir)
    } else {
        None
    }
}

pub fn ui_bundles_root<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("ui-bundles"))
        .map_err(|error| error.to_string())
}

pub fn read_ui_state(root: &Path) -> Option<UiHotswapStateFile> {
    let raw = fs::read_to_string(root.join(UI_STATE_FILE_NAME)).ok()?;
    serde_json::from_str(&raw).ok()
}

pub fn write_ui_state(root: &Path, state: &UiHotswapStateFile) -> Result<(), String> {
    fs::create_dir_all(root).map_err(|error| error.to_string())?;
    let raw = serde_json::to_string_pretty(state).map_err(|error| error.to_string())?;
    let tmp = root.join(format!("{UI_STATE_FILE_NAME}.tmp"));
    fs::write(&tmp, format!("{raw}\n")).map_err(|error| error.to_string())?;
    let dest = root.join(UI_STATE_FILE_NAME);
    atomic_write_file_preserve(&tmp, &dest).map_err(|error| error.to_string())?;
    Ok(())
}

/// User-private UI OTA scratch dir. Lives under the app data bundles root,
/// never the shared system temp directory.
pub(crate) fn ui_downloads_dir(bundles_root: &Path) -> PathBuf {
    bundles_root.join("downloads")
}

/// Rejects a path that exists and is a symlink before we create or resume
/// a download into it. A dangling or swapped link is a TOCTOU window.
fn reject_symlink(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => Err(format!(
            "refusing symlink in UI download path: {}",
            path.display()
        )),
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

fn discard_download(path: &Path) {
    let _ = fs::remove_file(path);
}

pub fn stage_ui_bundle_in_dir(
    root: &Path,
    archive_path: &Path,
    expected_sha256: &str,
    version: &str,
    native_abi_version: u32,
) -> Result<PathBuf, String> {
    validate_manifest_relative_path(version).map_err(|error| error.to_string())?;
    validate_sha256_hex(expected_sha256, "UI bundle").map_err(|error| error.to_string())?;
    let actual = sha256_hex_file(archive_path).map_err(|error| error.to_string())?;
    if !actual.eq_ignore_ascii_case(expected_sha256.trim()) {
        return Err(format!(
            "UI bundle sha256 mismatch: expected {expected_sha256}, got {actual}"
        ));
    }

    let bundles_root = root.join("bundles");
    fs::create_dir_all(&bundles_root).map_err(|error| error.to_string())?;

    let target_dir = bundles_root.join(version);
    let tmp_dir = bundles_root.join(format!("{version}.tmp"));
    if tmp_dir.exists() {
        let _ = fs::remove_dir_all(&tmp_dir);
    }
    if let Err(error) = extract_tar_zst_file(archive_path, &tmp_dir) {
        let _ = fs::remove_dir_all(&tmp_dir);
        return Err(error.to_string());
    }
    if !tmp_dir.join("index.html").is_file() {
        let _ = fs::remove_dir_all(&tmp_dir);
        return Err("Extracted UI bundle missing index.html".to_string());
    }
    swap_dir_two_phase(&tmp_dir, &target_dir).map_err(|error| error.to_string())?;

    let mut state = read_ui_state(root).unwrap_or_default();
    if state.active_version.as_deref() != Some(version) {
        state.previous_version = state.active_version.take();
    }
    state.active_version = Some(version.to_string());
    state.pending_ack = true;
    state.boot_failures = 0;
    state.native_abi_version = native_abi_version;
    write_ui_state(root, &state)?;

    if let Ok(entries) = fs::read_dir(&bundles_root) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if entry.path().is_dir()
                && state.active_version.as_deref() != Some(name.as_str())
                && state.previous_version.as_deref() != Some(name.as_str())
            {
                let _ = fs::remove_dir_all(entry.path());
            }
        }
    }

    let _ = validate_safe_subpath("index.html");
    Ok(target_dir)
}

pub fn ack_ui_ready<R: Runtime>(app: &AppHandle<R>) -> bool {
    let Ok(root) = ui_bundles_root(app) else {
        return false;
    };
    ack_ui_ready_in_dir(&root)
}

pub fn ack_ui_ready_in_dir(root: &Path) -> bool {
    let Some(mut state) = read_ui_state(root) else {
        return false;
    };
    if !state.pending_ack && state.boot_failures == 0 {
        return true;
    }
    state.pending_ack = false;
    state.boot_failures = 0;
    write_ui_state(root, &state).is_ok()
}

pub fn apply_staged_ui_hotswap<R: Runtime>(
    app: &AppHandle<R>,
    handle: &HotswapHandle,
    staged_version: &str,
) -> Result<(), String> {
    let root = ui_bundles_root(app)?;
    let bundle_dir = root.join("bundles").join(staged_version);
    if !bundle_dir.join("index.html").is_file() {
        return Err(format!(
            "Staged UI bundle {staged_version} is missing index.html"
        ));
    }
    handle.set_active(Some(staged_version.to_string()), Some(bundle_dir));
    if let Some(window) = app.get_webview_window("main") {
        window
            .eval("window.location.reload()")
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[derive(Clone)]
pub enum StagedUiUpdate {
    Reload(String),
    Restart,
}

pub async fn download_and_stage_ui_bundle<R: Runtime, F>(
    app: &AppHandle<R>,
    manifest_url: &str,
    descriptor: &UiBundleDescriptor,
    version: &str,
    overlay: Option<&super::release_manifest::BackendOverlayUpdateDescriptor>,
    on_progress: F,
) -> Result<StagedUiUpdate, String>
where
    F: FnMut(u64, u64, f64),
{
    let restart =
        crate::runtime::layered::paired_update::stage_for_ui(app, manifest_url, version, overlay)
            .await
            .map_err(|error| error.to_string())?;
    download_and_stage_ui_bundle_with_cancel(
        app,
        manifest_url,
        descriptor,
        version,
        None,
        on_progress,
    )
    .await?;
    Ok(if restart {
        StagedUiUpdate::Restart
    } else {
        StagedUiUpdate::Reload(version.to_owned())
    })
}

pub async fn download_and_stage_ui_bundle_with_cancel<R: Runtime, F>(
    app: &AppHandle<R>,
    manifest_url: &str,
    descriptor: &UiBundleDescriptor,
    version: &str,
    cancel: Option<&AtomicBool>,
    on_progress: F,
) -> Result<(), String>
where
    F: FnMut(u64, u64, f64),
{
    let root = ui_bundles_root(app)?;
    let downloads_dir = ui_downloads_dir(&root);
    let client = crate::security::cert_pinning::pinned_http_client(app, Duration::from_secs(60))
        .map_err(|error| error.to_string())?;
    download_and_stage_ui_bundle_with_client(
        &client,
        &downloads_dir,
        &root,
        manifest_url,
        descriptor,
        version,
        UPDATER_MINISIGN_PUBKEY,
        cancel,
        on_progress,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn download_and_stage_ui_bundle_with_client<F>(
    client: &reqwest::Client,
    downloads_dir: &Path,
    bundles_root: &Path,
    manifest_url: &str,
    descriptor: &UiBundleDescriptor,
    version: &str,
    pubkey: &str,
    cancel: Option<&AtomicBool>,
    mut on_progress: F,
) -> Result<(), String>
where
    F: FnMut(u64, u64, f64),
{
    validate_manifest_relative_path(&descriptor.file).map_err(|error| error.to_string())?;
    validate_manifest_relative_path(version).map_err(|error| error.to_string())?;
    ensure_runtime_archive_url(manifest_url, &descriptor.url).map_err(|error| error.to_string())?;

    reject_symlink(downloads_dir)?;
    tokio::fs::create_dir_all(downloads_dir)
        .await
        .map_err(|error| error.to_string())?;
    reject_symlink(downloads_dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tokio::fs::set_permissions(downloads_dir, fs::Permissions::from_mode(0o700))
            .await
            .map_err(|error| error.to_string())?;
    }
    let temp_archive = downloads_dir.join(&descriptor.file);
    reject_symlink(&temp_archive)?;

    let existing_len = tokio::fs::metadata(&temp_archive)
        .await
        .map(|meta| meta.len())
        .unwrap_or(0);
    // A partial larger than the signed size cannot be a prefix of this
    // archive. Drop it so the next request starts clean instead of appending.
    if descriptor.size > 0 && existing_len > descriptor.size {
        discard_download(&temp_archive);
    }
    let existing_len = tokio::fs::metadata(&temp_archive)
        .await
        .map(|meta| meta.len())
        .unwrap_or(0);
    let already_complete = descriptor.size > 0 && existing_len == descriptor.size;

    if !already_complete {
        let mut request = client.get(&descriptor.url).timeout(Duration::from_secs(60));
        let resume_offset =
            if existing_len > 0 && (descriptor.size == 0 || existing_len < descriptor.size) {
                request = request.header("Range", format!("bytes={existing_len}-"));
                existing_len
            } else {
                0
            };

        let response = request.send().await.map_err(|error| error.to_string())?;
        let status = response.status();
        let (append_mode, mut transferred) =
            if status == reqwest::StatusCode::PARTIAL_CONTENT && resume_offset > 0 {
                (true, resume_offset)
            } else if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE
                && existing_len > 0
                && existing_len == descriptor.size
            {
                (true, existing_len)
            } else if status.is_success() {
                (false, 0)
            } else {
                return Err(format!("HTTP {status} downloading UI bundle"));
            };

        if status != reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
            let total = if append_mode {
                descriptor
                    .size
                    .max(
                        response
                            .content_length()
                            .unwrap_or(0)
                            .saturating_add(transferred),
                    )
                    .max(1)
            } else {
                response.content_length().unwrap_or(descriptor.size).max(1)
            };

            let mut out = if append_mode {
                tokio::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&temp_archive)
                    .await
                    .map_err(|error| error.to_string())?
            } else {
                tokio::fs::OpenOptions::new()
                    .create(true)
                    .write(true)
                    .truncate(true)
                    .open(&temp_archive)
                    .await
                    .map_err(|error| error.to_string())?
            };

            let started = Instant::now();
            let mut last_emit = Instant::now();
            let session_start = transferred;
            let mut stream = response.bytes_stream();

            while let Some(chunk_res) = tokio::time::timeout(Duration::from_secs(30), stream.next())
                .await
                .map_err(|_| "UI bundle download timed out".to_string())?
            {
                if cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
                    return Err("UI bundle download cancelled".to_string());
                }
                let chunk = chunk_res.map_err(|error| error.to_string())?;
                out.write_all(&chunk)
                    .await
                    .map_err(|error| error.to_string())?;
                transferred += chunk.len() as u64;
                if last_emit.elapsed() >= Duration::from_millis(100) {
                    last_emit = Instant::now();
                    let elapsed = started.elapsed().as_secs_f64().max(0.001);
                    on_progress(
                        transferred,
                        total,
                        (transferred.saturating_sub(session_start) as f64) / elapsed,
                    );
                }
            }
            out.flush().await.map_err(|error| error.to_string())?;
            drop(out);
            let elapsed = started.elapsed().as_secs_f64().max(0.001);
            on_progress(
                transferred,
                total,
                (transferred.saturating_sub(session_start) as f64) / elapsed,
            );
        }
    }

    let signature_text = if !descriptor.signature.trim().is_empty() {
        descriptor.signature.clone()
    } else {
        let sig_res = client
            .get(format!("{}.sig", descriptor.url))
            .timeout(Duration::from_secs(15))
            .send()
            .await
            .map_err(|error| {
                discard_download(&temp_archive);
                error.to_string()
            })?;
        if !sig_res.status().is_success() {
            discard_download(&temp_archive);
            return Err(format!(
                "UI bundle signature unavailable (HTTP {})",
                sig_res.status()
            ));
        }
        sig_res.text().await.map_err(|error| {
            discard_download(&temp_archive);
            error.to_string()
        })?
    };

    accept_downloaded_ui_bundle(
        bundles_root,
        &temp_archive,
        &signature_text,
        descriptor.sha256.trim(),
        version,
        descriptor.native_abi_version,
        pubkey,
    )
    .await
}

pub(crate) async fn accept_downloaded_ui_bundle(
    bundles_root: &Path,
    temp_archive: &Path,
    signature_text: &str,
    expected_sha: &str,
    version: &str,
    native_abi_version: u32,
    pubkey: &str,
) -> Result<(), String> {
    let verify_path = temp_archive.to_path_buf();
    let signature_owned = signature_text.to_string();
    let pubkey_owned = pubkey.to_string();
    let verified = tokio::task::spawn_blocking(move || {
        verify_minisign_file_and_sha256(&pubkey_owned, &verify_path, &signature_owned)
    })
    .await
    .map_err(|error| error.to_string());
    let (trusted_comment, actual_sha) = match verified {
        Ok(Ok(pair)) => pair,
        Ok(Err(error)) => {
            discard_download(temp_archive);
            return Err(error);
        }
        Err(error) => {
            discard_download(temp_archive);
            return Err(error);
        }
    };

    let expected_sha = expected_sha.trim();
    if !expected_sha.is_empty() && !actual_sha.eq_ignore_ascii_case(expected_sha) {
        discard_download(temp_archive);
        return Err(format!(
            "UI bundle sha256 mismatch: expected {expected_sha}, got {actual_sha}"
        ));
    }
    if let Err(error) = verify_minisign_trusted_version(&trusted_comment, version, false) {
        discard_download(temp_archive);
        return Err(error);
    }

    let root = bundles_root.to_path_buf();
    let archive = temp_archive.to_path_buf();
    let version_owned = version.to_string();
    let digest = actual_sha.clone();
    let stage_res = tokio::task::spawn_blocking(move || {
        stage_ui_bundle_in_dir(&root, &archive, &digest, &version_owned, native_abi_version)
    })
    .await
    .map_err(|error| {
        discard_download(temp_archive);
        error.to_string()
    })?;

    discard_download(temp_archive);
    stage_res.map(|_| ())
}

#[cfg(test)]
#[path = "ui_hotswap_tests.rs"]
mod extra_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rolls_back_after_two_unacked_boots_and_clears_when_native_catches_up() {
        let temp = tempfile::tempdir().unwrap();
        let bundles = temp.path().join("bundles");
        fs::create_dir_all(bundles.join("1.4.1")).unwrap();
        fs::write(bundles.join("1.4.1/index.html"), "<html>prev</html>").unwrap();
        fs::create_dir_all(bundles.join("1.4.2")).unwrap();
        fs::write(bundles.join("1.4.2/index.html"), "<html>bad</html>").unwrap();

        let mut state = UiHotswapStateFile {
            active_version: Some("1.4.2".to_string()),
            previous_version: Some("1.4.1".to_string()),
            pending_ack: true,
            boot_failures: 0,
            native_abi_version: 1,
        };

        let first = resolve_startup_decision(&mut state, &bundles, "1.4.0", 1);
        assert!(
            matches!(first, StartupDecision::UseBundle { ref version, .. } if version == "1.4.2")
        );
        assert_eq!(state.boot_failures, 1);

        let second = resolve_startup_decision(&mut state, &bundles, "1.4.0", 1);
        assert!(
            matches!(second, StartupDecision::UseBundle { ref version, .. } if version == "1.4.1")
        );
        assert_eq!(state.active_version.as_deref(), Some("1.4.1"));
        assert!(!state.pending_ack);

        let caught_up = resolve_startup_decision(&mut state, &bundles, "1.4.1", 1);
        assert_eq!(
            caught_up,
            StartupDecision::UseEmbedded {
                state_changed: true
            }
        );
        assert_eq!(state.active_version, None);
    }

    #[test]
    fn sanitizes_asset_keys_against_traversal() {
        assert_eq!(
            sanitize_asset_key("/assets/index.js"),
            Some(PathBuf::from("assets/index.js"))
        );
        assert_eq!(sanitize_asset_key(""), Some(PathBuf::from("index.html")));
        assert_eq!(sanitize_asset_key("/../etc/passwd"), None);
        assert_eq!(sanitize_asset_key("C:\\Windows\\win.ini"), None);
    }

    #[test]
    fn startup_resolution_is_idempotent_and_does_not_double_count_boot_failures() {
        let temp = tempfile::tempdir().unwrap();
        let ui_root = temp.path().join("ui-bundles");
        let bundles = ui_root.join("bundles");
        fs::create_dir_all(bundles.join("1.4.5")).unwrap();
        fs::write(bundles.join("1.4.5/index.html"), "<html>ok</html>").unwrap();

        let initial_state = UiHotswapStateFile {
            active_version: Some("1.4.5".to_string()),
            previous_version: None,
            pending_ack: true,
            boot_failures: 0,
            native_abi_version: 2,
        };
        write_ui_state(&ui_root, &initial_state).unwrap();

        let handle = HotswapHandle::default();
        handle.resolve_startup_in_dir(temp.path().to_path_buf(), "1.4.4", 2);
        handle.resolve_startup_in_dir(temp.path().to_path_buf(), "1.4.4", 2);

        assert_eq!(handle.active_version().as_deref(), Some("1.4.5"));
        let persisted = read_ui_state(&ui_root).unwrap();
        assert_eq!(persisted.boot_failures, 1);
    }

    #[test]
    fn lib_rs_wires_hotswap_context_into_builder() {
        let lib_rs = include_str!("../lib.rs");
        assert!(lib_rs.contains(".build(context)"));
        assert_eq!(lib_rs.matches("tauri::generate_context!()").count(), 1);
    }
}
