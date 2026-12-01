use std::{
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use tauri::{AppHandle, Emitter, Manager, State, ipc::JavaScriptChannelId};
use tauri_plugin_dialog::DialogExt;

use crate::{
    commands::desktop::build_runtime_config,
    error::{AppError, AppResult},
    models::model_manager::{
        DesktopDiskSpaceInfo, DesktopInstalledModelRecord, DesktopModelDownloadPayload,
        DesktopModelImportOnnxPayload, DesktopModelStorageChangeResult,
        DesktopModelStorageConfig, DesktopRemoteModelUpdateCheckResult, ModelManagerEvent,
        ModelQueueResult, ModelTransferProgress,
    },
    services::models::{
        self, DownloadObserver, ModelServiceContext, ModelServiceEvent, storage, storage_config,
    },
    state::{CancellationTarget, ModelDownloadStore},
};

const MODEL_EVENT_CHANNEL: &str = "model-manager:event";
const RETRY_BASE_DELAY: Duration = Duration::from_secs(1);
const RETRY_CANCEL_POLL_INTERVAL: Duration = Duration::from_millis(100);

struct ThrottledTransferChannel {
    channel: tauri::ipc::Channel<ModelTransferProgress>,
    last_emit_ms: AtomicU64,
}

impl ThrottledTransferChannel {
    fn emit(&self, progress: ModelTransferProgress) {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_millis() as u64)
            .unwrap_or(0);
        let previous = self.last_emit_ms.load(Ordering::Relaxed);
        let complete = progress.transferred >= progress.total;

        if !complete && now.saturating_sub(previous) < 50 {
            return;
        }

        self.last_emit_ms.store(now, Ordering::Relaxed);

        if let Err(error) = self.channel.send(progress) {
            tracing::warn!(
                error = %error,
                "model transfer progress receiver disconnected"
            );
        }
    }
}

#[tauri::command(async, rename = "desktop-models:list-installed")]
pub async fn list_installed(app: AppHandle) -> AppResult<Vec<DesktopInstalledModelRecord>> {
    let root = models_root(&app)?;
    let records = tauri::async_runtime::spawn_blocking(move || storage::list_installed_models(&root)).await??;
    Ok(records)
}

#[tauri::command(async, rename = "desktop-models:get-disk-space")]
pub async fn get_disk_space(app: AppHandle) -> AppResult<DesktopDiskSpaceInfo> {
    let root = models_root(&app)?;
    let info = tauri::async_runtime::spawn_blocking(move || storage::disk_space_info(&root)).await??;
    Ok(info)
}

#[tauri::command(rename = "desktop-models:check-updates")]
pub async fn check_updates(
    app: AppHandle,
    payloads: Vec<DesktopModelDownloadPayload>,
) -> AppResult<Vec<DesktopRemoteModelUpdateCheckResult>> {
    let root = models_root(&app)?;

    let installed = tauri::async_runtime::spawn_blocking(move || {
        storage::list_all_installed_models(&root)
    })
    .await??;

    models::check_remote_updates(payloads, installed).await
}

#[tauri::command(rename = "desktop-models:download")]
pub async fn download(
    app: AppHandle,
    store: State<'_, ModelDownloadStore>,
    payload: DesktopModelDownloadPayload,
) -> AppResult<ModelQueueResult> {
    let model = models::normalize_download_payload(payload)?;
    service_context(&app)?;

    let model_id = model.id.clone();
    let (queue_position, start_worker) = store.enqueue(model).await?;
    let queue_length = queue_position as usize;

    emit_model_event(
        &app,
        ModelManagerEvent::Queued {
            model_id,
            queue_length: Some(queue_length),
        },
    );

    if start_worker {
        let worker_app = app.clone();
        tauri::async_runtime::spawn(run_download_worker(worker_app));
    }

    Ok(ModelQueueResult {
        queued: true,
        queue_length,
    })
}

#[tauri::command(rename = "desktop-models:import-onnx")]
pub async fn import_onnx(
    app: AppHandle,
    store: State<'_, ModelDownloadStore>,
    payload: DesktopModelImportOnnxPayload,
    on_progress: Option<JavaScriptChannelId>,
) -> AppResult<DesktopInstalledModelRecord> {
    let model = models::normalize_import_payload(payload)?;
    store.reserve(&model.id).await?;

    let result = import_onnx_inner(&app, model.clone(), transfer_observer(&app, on_progress)).await;

    store.release(&model.id).await;
    result
}

#[tauri::command(rename = "desktop-models:cancel")]
pub async fn cancel(
    app: AppHandle,
    store: State<'_, ModelDownloadStore>,
    model_id: String,
) -> AppResult<()> {
    let model_id = models::validate_model_id(&model_id)?;

    if let CancellationTarget::Queued(queued_id) = store.cancel(&model_id).await {
        emit_model_event(&app, ModelManagerEvent::Cancelled { model_id: queued_id });
    }

    Ok(())
}

#[tauri::command(rename = "desktop-models:cancel-all")]
pub async fn cancel_all(app: AppHandle, store: State<'_, ModelDownloadStore>) -> AppResult<()> {
    let (queued, _active) = store.cancel_all().await;

    for model_id in &queued {
        emit_model_event(&app, ModelManagerEvent::Cancelled { model_id: model_id.clone() });
    }

    Ok(())
}

#[tauri::command(async, rename = "desktop-models:uninstall")]
pub async fn uninstall(
    app: AppHandle,
    store: State<'_, ModelDownloadStore>,
    model_id: String,
) -> AppResult<()> {
    let model_id = models::validate_model_id(&model_id)?;
    store.reserve(&model_id).await?;

    let root = models_root(&app)?;
    let task_model_id = model_id.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        storage::uninstall_model(&root, &task_model_id)
    })
    .await;

    store.release(&model_id).await;
    result??;
    Ok(())
}

#[tauri::command(async, rename = "desktop-models:list-active")]
pub async fn list_active(store: State<'_, ModelDownloadStore>) -> AppResult<Vec<String>> {
    Ok(store.active_model_ids().await)
}

#[tauri::command(async, rename = "desktop-models:get-storage-config")]
pub async fn get_storage_config(app: AppHandle) -> AppResult<DesktopModelStorageConfig> {
    let app_data_dir = app.path().app_data_dir()?;
    let config =
        tauri::async_runtime::spawn_blocking(move || storage_config::get_storage_config_at(&app_data_dir))
            .await?;
    Ok(config)
}

async fn restart_sidecar_after_storage_change(app: &AppHandle) -> bool {
    match crate::sidecar::mini_backend::restart_mini_backend(app.clone()).await {
        Ok(restarted) => restarted,
        Err(error) => {
            tracing::warn!(
                error = %error,
                "failed to restart mini-backend after models storage directory change"
            );
            false
        }
    }
}

#[tauri::command(async, rename = "desktop-models:choose-storage-dir")]
pub async fn choose_storage_dir(
    app: AppHandle,
    store: State<'_, ModelDownloadStore>,
) -> AppResult<DesktopModelStorageChangeResult> {
    if !store.active_model_ids().await.is_empty() {
        return Err(AppError::Conflict(
            "Wait for active model downloads to finish before changing the models folder."
                .to_string(),
        ));
    }

    let app_data_dir = app.path().app_data_dir()?;
    let current_config = {
        let dir = app_data_dir.clone();
        tauri::async_runtime::spawn_blocking(move || storage_config::get_storage_config_at(&dir))
            .await?
    };

    let initial_dir = PathBuf::from(&current_config.path);
    let dialog_app = app.clone();
    let selected = tauri::async_runtime::spawn_blocking(move || {
        let mut dialog = dialog_app
            .dialog()
            .file()
            .set_title("Choose Model Vault folder");
        if initial_dir.is_dir() {
            dialog = dialog.set_directory(&initial_dir);
        }
        dialog.blocking_pick_folder()
    })
    .await?;

    let Some(picked) = selected else {
        return Ok(DesktopModelStorageChangeResult {
            cancelled: true,
            changed: false,
            config: current_config,
            sidecar_restarted: false,
        });
    };

    let picked_path = picked
        .into_path()
        .map_err(|_| AppError::invalid_path("Invalid models directory path."))?;

    let (config, changed) = {
        let dir = app_data_dir;
        tauri::async_runtime::spawn_blocking(move || {
            storage_config::set_custom_models_root_at(&dir, &picked_path)
        })
        .await??
    };

    let sidecar_restarted = if changed {
        restart_sidecar_after_storage_change(&app).await
    } else {
        false
    };

    Ok(DesktopModelStorageChangeResult {
        cancelled: false,
        changed,
        config,
        sidecar_restarted,
    })
}

#[tauri::command(async, rename = "desktop-models:reset-storage-dir")]
pub async fn reset_storage_dir(
    app: AppHandle,
    store: State<'_, ModelDownloadStore>,
) -> AppResult<DesktopModelStorageChangeResult> {
    if !store.active_model_ids().await.is_empty() {
        return Err(AppError::Conflict(
            "Wait for active model downloads to finish before changing the models folder."
                .to_string(),
        ));
    }

    let app_data_dir = app.path().app_data_dir()?;
    let (config, changed) = tauri::async_runtime::spawn_blocking(move || {
        storage_config::reset_custom_models_root_at(&app_data_dir)
    })
    .await??;

    let sidecar_restarted = if changed {
        restart_sidecar_after_storage_change(&app).await
    } else {
        false
    };

    Ok(DesktopModelStorageChangeResult {
        cancelled: false,
        changed,
        config,
        sidecar_restarted,
    })
}

async fn import_onnx_inner(
    app: &AppHandle,
    model: DesktopModelImportOnnxPayload,
    observer: Option<models::TransferObserver>,
) -> AppResult<DesktopInstalledModelRecord> {
    let dialog_app = app.clone();
    let selected = tauri::async_runtime::spawn_blocking(move || {
        dialog_app
            .dialog()
            .file()
            .set_title("Import ONNX model")
            .add_filter("ONNX", &["onnx"])
            .blocking_pick_file()
    })
    .await?;

    let selected =
        selected.ok_or_else(|| AppError::Cancelled("ONNX import cancelled.".to_string()))?;
    let source_path = selected
        .into_path()
        .map_err(|_| AppError::invalid_path("Invalid ONNX path."))?;
    let context = service_context(app)?;

    models::import_onnx_model(&context, model, source_path, observer).await
}

async fn run_download_worker(app: AppHandle) {
    loop {
        let store = app.state::<ModelDownloadStore>();
        let Some(task) = store.pop_next().await else {
            break;
        };

        process_download_task(&app, &task.model).await;
        store.clear_active(&task.model.id).await;
    }
}

async fn process_download_task(app: &AppHandle, model: &DesktopModelDownloadPayload) {
    let store = app.state::<ModelDownloadStore>();
    let Some(cancelled) = store.active_cancellation(&model.id).await else {
        tracing::error!(
            model_id = %model.id,
            "active model cancellation state is missing"
        );
        return;
    };

    let context = match service_context(app) {
        Ok(context) => context,
        Err(error) => {
            emit_model_event(
                app,
                ModelManagerEvent::Failed {
                    model_id: model.id.clone(),
                    message: error.to_string(),
                    attempt: 0,
                    will_retry: false,
                    code: Some("network".to_string()),
                },
            );
            return;
        }
    };

    let root = context.root.clone();
    let prepared_model = model.clone();
    let previous_manifest = match tauri::async_runtime::spawn_blocking(move || {
        storage::prepare_download(&root, &prepared_model)
    })
    .await
    {
        Ok(Ok(previous)) => previous,
        Ok(Err(error)) => {
            emit_failure(app, model, 0, error.into(), false);
            return;
        }
        Err(error) => {
            emit_failure(app, model, 0, AppError::from(error).into(), false);
            return;
        }
    };

    let mut final_error = None;

    for attempt in 1..=models::max_download_attempts() {
        if cancelled.load(Ordering::Acquire) {
            emit_cancelled(app, model);
            restore_previous_state(&context.root, &model.id, previous_manifest.as_ref()).await;
            return;
        }

        emit_model_event(
            app,
            ModelManagerEvent::Started {
                model_id: model.id.clone(),
                attempt,
            },
        );

        let progress_app = app.clone();
        let progress_model = model.clone();
        let observer: DownloadObserver = Arc::new(move |event| match event {
            ModelServiceEvent::Queued => emit_model_event(
                &progress_app,
                ModelManagerEvent::Queued {
                    model_id: progress_model.id.clone(),
                    queue_length: None,
                },
            ),
            ModelServiceEvent::Progress {
                bytes_downloaded,
                total_bytes,
                speed_bytes_per_second,
                percent,
                current_file,
                files_completed,
                files_total,
                eta_seconds,
                phase,
            } => emit_model_event(
                &progress_app,
                ModelManagerEvent::Progress {
                    model_id: progress_model.id.clone(),
                    bytes_downloaded,
                    total_bytes,
                    speed_bytes_per_second,
                    percent,
                    attempt,
                    current_file,
                    files_completed,
                    files_total,
                    eta_seconds,
                    phase,
                },
            ),
            ModelServiceEvent::Verifying => emit_model_event(
                &progress_app,
                ModelManagerEvent::Verifying {
                    model_id: progress_model.id.clone(),
                },
            ),
        });

        match models::download_and_install(&context, model, cancelled.as_ref(), observer).await {
            Ok(record) => {
                emit_model_event(
                    app,
                    ModelManagerEvent::Completed {
                        model_id: model.id.clone(),
                        version: record.version,
                        installed_at: record.installed_at,
                    },
                );
                return;
            }
            Err(error)
                if error.code == models::CODE_CANCELLED || cancelled.load(Ordering::Acquire) =>
            {
                emit_cancelled(app, model);
                restore_previous_state(&context.root, &model.id, previous_manifest.as_ref()).await;
                return;
            }
            Err(error)
                if error.should_retry() && attempt < models::max_download_attempts() =>
            {
                tracing::warn!(
                    model_id = %model.id,
                    attempt,
                    code = %error.code,
                    "model download will be retried"
                );

                emit_model_event(
                    app,
                    ModelManagerEvent::Failed {
                        model_id: model.id.clone(),
                        message: error.message.clone(),
                        attempt,
                        will_retry: true,
                        code: Some(error.code.clone()),
                    },
                );
                if wait_before_retry(&cancelled, attempt).await {
                    emit_cancelled(app, model);
                    restore_previous_state(&context.root, &model.id, previous_manifest.as_ref())
                        .await;
                    return;
                }
            }
            Err(error) => {
                final_error = Some(error);
                break;
            }
        }
    }

    restore_previous_state(&context.root, &model.id, previous_manifest.as_ref()).await;

    if let Some(error) = final_error {
        emit_failure(app, model, models::max_download_attempts(), error, false);
    }
}

async fn wait_before_retry(cancelled: &AtomicBool, attempt: u32) -> bool {
    let exponent = attempt.saturating_sub(1).min(8);
    let total = RETRY_BASE_DELAY.saturating_mul(1_u32 << exponent);
    let deadline = tokio::time::Instant::now() + total;

    loop {
        if cancelled.load(Ordering::Acquire) {
            return true;
        }
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return false;
        }
        tokio::time::sleep((deadline - now).min(RETRY_CANCEL_POLL_INTERVAL)).await;
    }
}

async fn restore_previous_state(root: &std::path::Path, model_id: &str, previous: Option<&crate::models::model_manager::DesktopModelManifest>) {
    let root = root.to_path_buf();
    let model_id = model_id.to_string();
    let previous = previous.cloned();

    match tauri::async_runtime::spawn_blocking(move || {
        storage::restore_previous_manifest(&root, &model_id, previous.as_ref())
    })
    .await
    {
        Ok(Ok(())) => {}
        Ok(Err(error)) => {
            tracing::error!(
                error_kind = error.kind(),
                "previous model manifest restoration failed"
            );
        }
        Err(error) => {
            tracing::error!(
                error = %error,
                "model manifest restoration task failed"
            );
        }
    }
}

fn emit_cancelled(app: &AppHandle, model: &DesktopModelDownloadPayload) {
    emit_model_event(
        app,
        ModelManagerEvent::Cancelled {
            model_id: model.id.clone(),
        },
    );
}

fn emit_failure(
    app: &AppHandle,
    model: &DesktopModelDownloadPayload,
    attempt: u32,
    error: models::DownloadTaskError,
    will_retry: bool,
) {
    emit_model_event(
        app,
        ModelManagerEvent::Failed {
            model_id: model.id.clone(),
            message: error.message,
            attempt,
            will_retry,
            code: Some(error.code),
        },
    );
}

fn emit_model_event(app: &AppHandle, event: ModelManagerEvent) {
    if let Err(error) = app.emit(MODEL_EVENT_CHANNEL, event) {
        tracing::error!(
            error = %error,
            "model manager event emission failed"
        );
    }
}

fn service_context(app: &AppHandle) -> AppResult<ModelServiceContext> {
    let runtime = build_runtime_config(app);

    if runtime.local_api_url.trim().is_empty() {
        return Err(AppError::not_configured(
            "The local mini-backend is not configured.",
        ));
    }

    ModelServiceContext::new(
        models_root(app)?,
        &runtime.local_api_url,
        crate::sidecar::mini_backend::local_api_session_secret(app),
    )
}

fn models_root(app: &AppHandle) -> AppResult<PathBuf> {
    Ok(storage_config::resolve_models_root_at(&app.path().app_data_dir()?))
}

fn transfer_observer(
    app: &AppHandle,
    channel: Option<JavaScriptChannelId>,
) -> Option<models::TransferObserver> {
    let channel = channel.and_then(|id| {
        app
            .get_webview_window("main")
            .map(|webview_window| id.channel_on::<_, ModelTransferProgress>(webview_window.as_ref().clone()))
    });
    channel.map(|channel| {
        let progress = Arc::new(ThrottledTransferChannel {
            channel,
            last_emit_ms: AtomicU64::new(0),
        });

        Arc::new(move |payload| progress.emit(payload)) as models::TransferObserver
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn retry_wait_honours_cancellation_immediately() {
        let cancelled = AtomicBool::new(true);
        let started = std::time::Instant::now();
        assert!(wait_before_retry(&cancelled, 3).await);
        assert!(started.elapsed() < RETRY_CANCEL_POLL_INTERVAL);
    }
}
