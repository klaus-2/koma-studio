use super::{
    InstallerUpdaterStore, UpdaterSession, UpdaterStatusValue, UpdaterTransition, ensure_session,
};
use crate::updater::release_manifest::KomaReleaseManifest;

/// Manifest cached for one update channel. The ETag is stored with the body so a
/// `304 Not Modified` can only revive that channel's manifest.
pub(super) struct CachedChannelManifest {
    etag: Option<String>,
    url: String,
    manifest: KomaReleaseManifest,
}

/// Clears `download_in_progress` on every return path, including panic unwind.
/// Also clears an orphaned `Downloading` status if the download future aborted
/// or panicked before recording `Downloaded` or `Failed`.
pub(super) struct DownloadGuard {
    store: InstallerUpdaterStore,
}

impl Drop for DownloadGuard {
    fn drop(&mut self) {
        if let Some(session) = self.store.lock_unpoisoned().as_mut() {
            session.download_in_progress = false;
            if session.state.status == UpdaterStatusValue::Downloading {
                session.state.status = UpdaterStatusValue::Idle;
                session.state.progress = None;
            }
        }
    }
}

fn arm_session(session: &mut UpdaterSession, channel: Option<&'static str>) -> bool {
    if session.download_in_progress
        || session.install_scheduled
        || session.state.status == UpdaterStatusValue::Downloading
    {
        return false;
    }
    session.download_in_progress = true;
    if let Some(channel) = channel {
        session.last_channel = channel;
    }
    true
}

/// Arms the download latch and records `channel` atomically in one lock acquisition.
/// `Ok(None)` means another download or install already owns the session, and `last_channel`
/// is left untouched.
pub(super) fn try_arm_download_for_channel<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    store: &InstallerUpdaterStore,
    channel: &'static str,
) -> Result<Option<DownloadGuard>, String> {
    let armed = {
        let mut guard = store.lock();
        let session = ensure_session(app, &mut guard)?;
        arm_session(session, Some(channel))
    };
    Ok(armed.then(|| DownloadGuard {
        store: store.clone(),
    }))
}

/// Arms the download latch on an existing session. `None` means another download
/// or install already owns it. The mutex is released before the guard is built
/// so `Drop` can lock it again.
#[cfg(test)]
pub(super) fn try_arm_download(
    store: &InstallerUpdaterStore,
    channel: Option<&'static str>,
) -> Option<DownloadGuard> {
    let mut guard = store.lock();
    let session = guard.as_mut()?;
    if !arm_session(session, channel) {
        return None;
    }
    drop(guard);
    Some(DownloadGuard {
        store: store.clone(),
    })
}

impl UpdaterSession {
    pub(super) fn cached_etag(&self, channel: &'static str) -> Option<String> {
        self.manifest_by_channel
            .get(channel)
            .and_then(|cached| cached.etag.clone())
    }

    pub(super) fn store_channel_manifest(
        &mut self,
        channel: &'static str,
        etag: Option<String>,
        url: String,
        manifest: KomaReleaseManifest,
    ) {
        self.manifest_by_channel.insert(
            channel,
            CachedChannelManifest {
                etag,
                url: url.clone(),
                manifest: manifest.clone(),
            },
        );
        self.pending_manifest_url = Some(url);
        self.pending_manifest = Some(manifest);
    }

    /// Copies this channel's cached manifest into the pending slot.
    /// A miss drops that channel's etag and the pending slot so another channel's
    /// manifest cannot be treated as this channel's `304` body.
    pub(super) fn restore_cached_manifest(&mut self, channel: &'static str) -> bool {
        let Some(cached) = self.manifest_by_channel.get(channel) else {
            self.manifest_by_channel.remove(channel);
            self.pending_manifest = None;
            self.pending_manifest_url = None;
            self.pending_ui_bundle = None;
            return false;
        };
        self.pending_manifest_url = Some(cached.url.clone());
        self.pending_manifest = Some(cached.manifest.clone());
        self.pending_ui_bundle = None;
        true
    }

    pub(super) fn forget_channel_manifest(&mut self, channel: &'static str) {
        self.manifest_by_channel.remove(channel);
        self.pending_manifest = None;
        self.pending_manifest_url = None;
        self.pending_ui_bundle = None;
    }

    /// Native installer launched cleanly. Clear the in-flight latch and consume
    /// the pending update handle so neither `run_install` nor `install_on_quit`
    /// can launch it a second time, while subsequent checks remain unblocked on
    /// platforms that do not exit immediately.
    pub(super) fn record_install_launch_success(&mut self) {
        self.install_scheduled = false;
        self.update = None;
    }

    /// Install launch failed or the blocking task panicked. The latch must open
    /// again, and any bytes the installer did not consume stay available for retry.
    pub(super) fn record_install_launch_failure(
        &mut self,
        bytes: Option<Vec<u8>>,
        message: String,
    ) {
        self.install_scheduled = false;
        if let Some(bytes) = bytes {
            self.downloaded_bytes = Some(bytes);
        }
        self.state
            .apply(&UpdaterTransition::Failed { message }, self.last_channel);
    }
}
