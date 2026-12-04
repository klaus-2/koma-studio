//! Authorized workspace assets: opaque capability tokens the renderer can hand
//! back for export/upload without ever touching filesystem paths.

pub mod api;

use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use tokio::sync::{Mutex, RwLock};
use uuid::Uuid;

use crate::{
    error::{AppError, AppResult},
    models::model_manager::DesktopModelDownloadPayload,
    models::workspace::{WorkspaceAssetId, WorkspaceAssetSource, WorkspaceAssetToken},
};

const AUTHORIZATION_TTL: Duration = Duration::from_secs(24 * 60 * 60);
const MAX_AUTHORIZED_ASSETS: usize = 10_000;

#[derive(Debug, Clone)]
pub struct AuthorizedWorkspaceAsset {
    pub id: WorkspaceAssetId,
    pub path: String,
    pub file_name: String,
    pub mime_type: String,
    pub byte_length: u64,
    pub source_path: PathBuf,
}

#[derive(Debug, Clone)]
struct StoredAuthorization {
    asset: AuthorizedWorkspaceAsset,
    expires_at: Instant,
    last_used: Instant,
}

#[derive(Debug, Default)]
struct AssetStoreInner {
    entries: HashMap<WorkspaceAssetToken, StoredAuthorization>,
    order: VecDeque<WorkspaceAssetToken>,
}

#[derive(Debug, Default)]
pub struct WorkspaceAssetStore {
    assets: RwLock<AssetStoreInner>,
}

impl WorkspaceAssetStore {
    pub async fn authorize_many(
        &self,
        batch: Vec<AuthorizedWorkspaceAsset>,
    ) -> AppResult<Vec<WorkspaceAssetSource>> {
        if batch.is_empty() {
            return Ok(Vec::new());
        }

        let mut inner = self.assets.write().await;
        let now = Instant::now();
        let AssetStoreInner { entries, order } = &mut *inner;
        entries.retain(|_, entry| entry.expires_at > now);
        order.retain(|tok| entries.contains_key(tok));

        let mut results = Vec::with_capacity(batch.len());
        let evict_count = (MAX_AUTHORIZED_ASSETS / 10).max(1);

        for asset in batch {
            if inner.entries.len() >= MAX_AUTHORIZED_ASSETS {
                let mut evicted = 0usize;
                while evicted < evict_count {
                    let Some(old_token) = inner.order.pop_front() else {
                        break;
                    };
                    if inner.entries.remove(&old_token).is_some() {
                        evicted += 1;
                    }
                }
            }

            let token = WorkspaceAssetToken(Uuid::new_v4().to_string());
            let source_path = asset.source_path.to_string_lossy().into_owned();
            inner.entries.insert(
                token.clone(),
                StoredAuthorization {
                    asset: asset.clone(),
                    expires_at: now + AUTHORIZATION_TTL,
                    last_used: now,
                },
            );
            inner.order.push_back(token.clone());

            results.push(WorkspaceAssetSource {
                id: asset.id,
                path: asset.path,
                file_name: asset.file_name,
                mime_type: asset.mime_type,
                byte_length: asset.byte_length,
                source_token: token,
                source_path,
            });
        }

        Ok(results)
    }

    pub async fn authorize(
        &self,
        asset: AuthorizedWorkspaceAsset,
    ) -> AppResult<WorkspaceAssetSource> {
        let mut results = self.authorize_many(vec![asset]).await?;
        results.pop().ok_or_else(|| {
            AppError::internal("workspace_asset_store", "authorize_many returned empty")
        })
    }

    #[allow(dead_code)] // reserved for token-based export/upload flows
    pub async fn resolve(
        &self,
        source: &WorkspaceAssetSource,
    ) -> AppResult<AuthorizedWorkspaceAsset> {
        let inner = self.assets.read().await;
        let stored = inner
            .entries
            .get(&source.source_token)
            .filter(|stored| stored.expires_at > Instant::now())
            .ok_or_else(|| {
                AppError::security("The workspace asset authorization is invalid or expired.")
            })?;

        let asset = &stored.asset;
        if asset.id != source.id
            || asset.path != source.path
            || asset.file_name != source.file_name
            || asset.mime_type != source.mime_type
            || asset.byte_length != source.byte_length
        {
            return Err(AppError::security(
                "Workspace asset metadata does not match its authorization.",
            ));
        }

        Ok(asset.clone())
    }

    #[allow(dead_code)] // reserved for token-based export/upload flows
    pub async fn resolve_many(
        &self,
        sources: &[WorkspaceAssetSource],
    ) -> AppResult<Vec<AuthorizedWorkspaceAsset>> {
        let mut resolved = Vec::with_capacity(sources.len());
        for source in sources {
            resolved.push(self.resolve(source).await?);
        }
        Ok(resolved)
    }

    pub async fn active_source_paths(&self) -> HashSet<PathBuf> {
        let now = Instant::now();
        let inner = self.assets.read().await;
        inner
            .entries
            .values()
            .filter(|stored| stored.expires_at > now)
            .map(|stored| stored.asset.source_path.clone())
            .collect()
    }

    /// Token-bound resolution for upload flows: the token alone is useless
    /// without the matching asset id, and the on-disk file must still match
    /// the authorized metadata.
    pub async fn resolve_token(
        &self,
        id: &WorkspaceAssetId,
        token: &WorkspaceAssetToken,
    ) -> AppResult<AuthorizedWorkspaceAsset> {
        let asset = {
            let inner = self.assets.read().await;
            let stored = inner
                .entries
                .get(token)
                .filter(|stored| stored.expires_at > Instant::now())
                .ok_or_else(|| {
                    AppError::security("The workspace asset authorization is invalid or expired.")
                })?;

            if &stored.asset.id != id {
                return Err(AppError::security(
                    "Workspace asset ID does not match its authorization.",
                ));
            }
            stored.asset.clone()
        };

        let check_path = asset.source_path.clone();
        let expected_len = asset.byte_length;
        tauri::async_runtime::spawn_blocking(move || {
            let metadata = std::fs::metadata(&check_path)?;
            if !metadata.is_file() || metadata.len() != expected_len {
                return Err(AppError::Conflict(
                    "The authorized asset changed after authorization.".to_string(),
                ));
            }
            Ok(())
        })
        .await??;

        Ok(asset)
    }

    pub async fn resolve_staged_path(
        &self,
        token: &WorkspaceAssetToken,
        expected_byte_length: u64,
        staging_root: &Path,
    ) -> AppResult<PathBuf> {
        let mut paths = self
            .resolve_staged_paths_batch(
                &[(token.clone(), expected_byte_length)],
                staging_root.to_path_buf(),
            )
            .await?;
        paths
            .pop()
            .ok_or_else(|| AppError::security("The workspace asset authorization is invalid or expired."))
    }

    pub async fn resolve_staged_paths_batch(
        &self,
        items: &[(WorkspaceAssetToken, u64)],
        staging_root: PathBuf,
    ) -> AppResult<Vec<PathBuf>> {
        if items.is_empty() {
            return Ok(Vec::new());
        }
        let pairs: Vec<(PathBuf, u64)> = {
            let now = Instant::now();
            let inner = self.assets.read().await;
            let mut out = Vec::with_capacity(items.len());
            for (token, expected_byte_length) in items {
                let stored = inner
                    .entries
                    .get(token)
                    .filter(|stored| stored.expires_at > now)
                    .ok_or_else(|| {
                        AppError::security(
                            "The workspace asset authorization is invalid or expired.",
                        )
                    })?;
                if stored.asset.byte_length != *expected_byte_length {
                    return Err(AppError::Conflict(
                        "The authorized asset changed after authorization.".to_string(),
                    ));
                }
                out.push((stored.asset.source_path.clone(), *expected_byte_length));
            }
            out
        };

        tauri::async_runtime::spawn_blocking(move || {
            let canonical_root = std::fs::canonicalize(&staging_root)?;
            let mut resolved = Vec::with_capacity(pairs.len());
            for (source_path, expected_byte_length) in pairs {
                let canonical_path = std::fs::canonicalize(&source_path)?;
                if !canonical_path.starts_with(&canonical_root) {
                    return Err(AppError::security(
                        "The staged workspace asset path escapes staging storage.",
                    ));
                }
                let metadata = std::fs::metadata(&canonical_path)?;
                if !metadata.is_file() || metadata.len() != expected_byte_length {
                    return Err(AppError::Conflict(
                        "The authorized asset changed after authorization.".to_string(),
                    ));
                }
                resolved.push(canonical_path);
            }
            Ok(resolved)
        })
        .await?
    }
}

// Model download queue: a single worker drains the queue; every state
// transition (queue/active/reserved) is one short critical section on a
// single tokio Mutex, never held across `.await`ed I/O.

#[derive(Debug, Clone)]
pub(crate) struct QueuedModelDownload {
    pub model: DesktopModelDownloadPayload,
}

#[derive(Debug, Clone)]
pub(crate) struct ActiveModelDownload {
    pub model_id: String,
    pub cancelled: Arc<AtomicBool>,
}

#[derive(Debug, Default)]
struct ModelDownloadState {
    queue: VecDeque<QueuedModelDownload>,
    active: Option<ActiveModelDownload>,
    reserved: HashSet<String>,
    worker_running: bool,
}

#[derive(Debug, Default)]
pub struct ModelDownloadStore {
    inner: Mutex<ModelDownloadState>,
}

#[derive(Debug)]
pub(crate) enum CancellationTarget {
    Queued(String),
    Active,
    NotFound,
}

impl ModelDownloadStore {
    pub(crate) async fn enqueue(
        &self,
        model: DesktopModelDownloadPayload,
    ) -> AppResult<(u32, bool)> {
        let mut state = self.inner.lock().await;

        let duplicated = state
            .active
            .as_ref()
            .is_some_and(|active| active.model_id == model.id)
            || state.queue.iter().any(|queued| queued.model.id == model.id)
            || state.reserved.contains(&model.id);

        if duplicated {
            return Err(AppError::conflict(
                "The model already has an active operation.",
            ));
        }

        state.queue.push_back(QueuedModelDownload { model });
        let position = state.queue.len().min(u32::MAX as usize) as u32;
        let start_worker = !state.worker_running;

        if start_worker {
            state.worker_running = true;
        }

        Ok((position, start_worker))
    }

    pub(crate) async fn pop_next(&self) -> Option<QueuedModelDownload> {
        let mut state = self.inner.lock().await;
        let queued = state.queue.pop_front();

        match queued {
            Some(queued) => {
                state.active = Some(ActiveModelDownload {
                    model_id: queued.model.id.clone(),
                    cancelled: Arc::new(AtomicBool::new(false)),
                });
                Some(queued)
            }
            None => {
                state.active = None;
                state.worker_running = false;
                None
            }
        }
    }

    pub(crate) async fn active_cancellation(&self, model_id: &str) -> Option<Arc<AtomicBool>> {
        let state = self.inner.lock().await;

        state
            .active
            .as_ref()
            .filter(|active| active.model_id == model_id)
            .map(|active| Arc::clone(&active.cancelled))
    }

    pub(crate) async fn clear_active(&self, model_id: &str) {
        let mut state = self.inner.lock().await;

        if state
            .active
            .as_ref()
            .is_some_and(|active| active.model_id == model_id)
        {
            state.active = None;
        }
    }

    pub(crate) async fn cancel(&self, model_id: &str) -> CancellationTarget {
        let mut state = self.inner.lock().await;

        if let Some(index) = state
            .queue
            .iter()
            .position(|queued| queued.model.id == model_id)
        {
            if let Some(queued) = state.queue.remove(index) {
                return CancellationTarget::Queued(queued.model.id);
            }
        }

        if let Some(active) = state
            .active
            .as_ref()
            .filter(|active| active.model_id == model_id)
        {
            active.cancelled.store(true, Ordering::Release);
            return CancellationTarget::Active;
        }

        CancellationTarget::NotFound
    }

    pub(crate) async fn cancel_all(&self) -> (Vec<String>, bool) {
        let mut state = self.inner.lock().await;

        let queued = state
            .queue
            .drain(..)
            .map(|queued| queued.model.id)
            .collect::<Vec<_>>();

        let active = state.active.is_some();
        if let Some(active_download) = &state.active {
            active_download.cancelled.store(true, Ordering::Release);
        }

        (queued, active)
    }

    pub(crate) async fn reserve(&self, model_id: &str) -> AppResult<()> {
        let mut state = self.inner.lock().await;

        let busy = state
            .active
            .as_ref()
            .is_some_and(|active| active.model_id == model_id)
            || state.queue.iter().any(|queued| queued.model.id == model_id)
            || state.reserved.contains(model_id);

        if busy {
            return Err(AppError::conflict(
                "The model already has an active operation.",
            ));
        }

        state.reserved.insert(model_id.to_string());
        Ok(())
    }

    pub(crate) async fn release(&self, model_id: &str) {
        self.inner.lock().await.reserved.remove(model_id);
    }

    pub(crate) async fn active_model_ids(&self) -> Vec<String> {
        let state = self.inner.lock().await;

        let mut ids = Vec::new();
        if let Some(active) = &state.active {
            ids.push(active.model_id.clone());
        }
        ids.extend(state.queue.iter().map(|queued| queued.model.id.clone()));
        ids.extend(state.reserved.iter().cloned());
        ids.sort();
        ids.dedup();
        ids
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn payload(model_id: &str) -> DesktopModelDownloadPayload {
        DesktopModelDownloadPayload {
            id: model_id.to_string(),
            name: model_id.to_string(),
            version: "1.0.0".to_string(),
            download_url: "https://example.com/model.bin".to_string(),
            checksum_sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
                .to_string(),
            expected_download_bytes: 10,
            required_disk_bytes: 10,
            source_language: None,
            install_strategy: None,
            runtime_family: None,
            backend_install_endpoint: None,
        }
    }

    #[tokio::test]
    async fn active_model_ids_tracks_enqueued_active_and_drained_models() {
        let store = ModelDownloadStore::default();

        store.enqueue(payload("b_model")).await.unwrap();
        assert_eq!(store.active_model_ids().await, vec!["b_model".to_string()]);

        let task = store.pop_next().await.expect("queued task");
        assert_eq!(store.active_model_ids().await, vec!["b_model".to_string()]);

        store.clear_active(&task.model.id).await;
        assert!(store.active_model_ids().await.is_empty());
    }

    #[tokio::test]
    async fn active_model_ids_tracks_reserved_until_released() {
        let store = ModelDownloadStore::default();

        store.reserve("a_model").await.unwrap();
        assert_eq!(store.active_model_ids().await, vec!["a_model".to_string()]);

        store.release("a_model").await;
        assert!(store.active_model_ids().await.is_empty());
    }

    #[tokio::test]
    async fn active_model_ids_is_sorted_and_duplicate_free_across_sources() {
        let store = ModelDownloadStore::default();

        store.reserve("c_reserved").await.unwrap();
        store.enqueue(payload("b_queued")).await.unwrap();
        store.enqueue(payload("a_zz")).await.unwrap();

        let task = store.pop_next().await.expect("queued task");
        assert_eq!(task.model.id, "b_queued");

        assert_eq!(
            store.active_model_ids().await,
            vec![
                "a_zz".to_string(),
                "b_queued".to_string(),
                "c_reserved".to_string(),
            ]
        );
    }

    #[tokio::test]
    async fn authorize_many_preserves_order_and_resolves_all_entries() {
        let store = WorkspaceAssetStore::default();
        assert!(store.authorize_many(Vec::new()).await.unwrap().is_empty());

        let batch: Vec<AuthorizedWorkspaceAsset> = (0..5)
            .map(|i| AuthorizedWorkspaceAsset {
                id: WorkspaceAssetId(format!("asset-{i}")),
                path: format!("pages/page-{i}.png"),
                file_name: format!("page-{i}.png"),
                mime_type: "image/png".to_string(),
                byte_length: 128 + i as u64,
                source_path: PathBuf::from(format!("/tmp/page-{i}.png")),
            })
            .collect();

        let authorized = store.authorize_many(batch).await.unwrap();
        assert_eq!(authorized.len(), 5);
        for (i, src) in authorized.iter().enumerate() {
            assert_eq!(src.id.0, format!("asset-{i}"));
            let resolved = store.resolve(src).await.unwrap();
            assert_eq!(resolved.byte_length, 128 + i as u64);
        }
        assert_eq!(store.active_source_paths().await.len(), 5);
    }
}
