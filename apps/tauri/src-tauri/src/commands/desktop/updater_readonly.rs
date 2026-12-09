use tauri::{AppHandle, Runtime};

use super::{
    InstallerUpdaterStore, UpdaterFlowResult, UpdaterState, UpdaterTransition, ensure_session,
};
use crate::updater::release_manifest::{
    fetch_latest_tag_from_redirect, parse_semver_lenient,
};

pub(super) async fn run_check_readonly<R: Runtime>(
    app: &AppHandle<R>,
    store: &InstallerUpdaterStore,
    channel: &'static str,
    current_effective: &str,
) -> UpdaterFlowResult<UpdaterState> {
    let cached_manifest = {
        let mut guard = store.lock();
        let session = ensure_session(app, &mut guard)?;
        session.pending_manifest.clone()
    };
    let candidate = if let Some(manifest) = cached_manifest {
        Some((manifest.version, manifest.release_notes, manifest.mandatory))
    } else if channel == "stable" {
        match fetch_latest_tag_from_redirect(app).await {
            Ok(version) => version.map(|ver| (ver, None, false)),
            Err(error) => {
                let mut guard = store.lock();
                let session = ensure_session(app, &mut guard)?;
                session.update = None;
                session.downloaded_bytes = None;
                session.pending_ui_bundle = None;
                session.commit(
                    app,
                    UpdaterTransition::Failed {
                        message: error.clone(),
                    },
                );
                return Err(error);
            }
        }
    } else {
        None
    };
    let mut guard = store.lock();
    let session = ensure_session(app, &mut guard)?;
    session.update = None;
    session.downloaded_bytes = None;
    session.pending_ui_bundle = None;
    session.staged_ui_version = None;
    let is_newer = candidate.as_ref().is_some_and(|(version, _, _)| {
        matches!(
            (parse_semver_lenient(version), parse_semver_lenient(current_effective)),
            (Some(remote), Some(current)) if remote > current
        )
    });
    if is_newer && let Some((version, release_notes, mandatory)) = candidate {
        session.state.mandatory = mandatory;
        session.state.blocking = mandatory;
        session.commit(
            app,
            UpdaterTransition::Available {
                version,
                release_notes,
                checked_at: super::now_ms(),
            },
        );
    } else {
        session.state.new_version = None;
        session.state.mandatory = false;
        session.state.blocking = false;
        session.state.blocking_reason = None;
        session.state.release_notes = None;
        session.commit(
            app,
            UpdaterTransition::NotAvailable {
                checked_at: super::now_ms(),
            },
        );
    }
    Ok(session.state.clone())
}
