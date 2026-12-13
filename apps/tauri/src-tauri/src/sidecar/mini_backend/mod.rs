use std::{
    env, fs,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use tauri::{AppHandle, Emitter, Manager, Runtime};
use tauri_plugin_shell::ShellExt;
use tokio::sync::oneshot;

use super::recovery::{
    MiniBackendSidecarStore, RestartTrigger, StartOutcome, fold_sidecar_failure, now_millis,
    wait_until_start_settles,
};
use crate::{
    commands::desktop::{
        build_runtime_config, check_local_backend_health, check_local_backend_ready,
    },
    runtime::profiles::{
        MiniBackendRuntimePatch, MiniBackendRuntimeStore, ensure_startup_runtime,
        patch_runtime_state, sync_runtime_state_from_api_for_generation,
    },
    runtime::temp_sweeper::sweep_stale_runtime_temp,
};

mod command_spec;
mod logs;
pub(crate) mod process_group;
mod thread_override;

#[cfg(test)]
mod tests;

pub(crate) use command_spec::embedded_mini_backend_enabled;
use command_spec::{
    NO_RUNTIME_INSTALLED_SOURCE, PROVISIONING_POLL_INTERVAL, PROVISIONING_WAIT,
    mini_venv_provisioning, path_to_string, resolve_mini_backend_command, resolve_resources_dir,
};
#[cfg(test)]
use command_spec::{REQUIRED_SIDECAR_MODULES, mini_venv_can_serve};
use logs::spawn_event_loop;
#[cfg(test)]
use logs::{
    BackendLogLevel, FALLBACK_LOG_MARKERS, classify_backend_log, parse_listening_port,
    should_ignore_progress_noise,
};

pub(crate) const LOCAL_API_SESSION_HEADER: &str = "x-koma-local-session";
pub(crate) const RUNTIME_CONFIG_UPDATED_EVENT: &str = "desktop:runtime-config:updated";

pub(crate) use thread_override::{
    MINI_BACKEND_THREAD_OVERRIDE_FILE, MiniBackendThreadOverride, mini_backend_thread_env_pairs,
    read_mini_backend_thread_override_at,
};

pub fn local_api_session_secret<R: Runtime>(app: &AppHandle<R>) -> Option<String> {
    app.state::<MiniBackendSidecarStore>().session_secret()
}

pub fn with_local_api_session<R: Runtime>(
    app: &AppHandle<R>,
    builder: reqwest::RequestBuilder,
) -> reqwest::RequestBuilder {
    match local_api_session_secret(app) {
        Some(secret) => builder.header(LOCAL_API_SESSION_HEADER, secret),
        None => builder,
    }
}

pub async fn restart_mini_backend<R: Runtime + 'static>(app: AppHandle<R>) -> Result<bool, String> {
    {
        let sidecar_store = app.state::<MiniBackendSidecarStore>();
        sidecar_store.cancel_restart_supervisor()?;
    }
    stop_mini_backend(&app)?;
    let outcome = start_mini_backend(app.clone()).await?;
    if outcome == StartOutcome::AlreadyStarting {
        wait_until_start_settles(&app).await;
    }
    Ok(true)
}

pub async fn start_mini_backend<R: Runtime + 'static>(
    app: AppHandle<R>,
) -> Result<StartOutcome, String> {
    match start_mini_backend_inner(app.clone()).await {
        Ok(outcome) => Ok(outcome),
        Err(error) => {
            let runtime_store = app.state::<MiniBackendRuntimeStore>();
            let panic_summary = app
                .path()
                .app_log_dir()
                .ok()
                .and_then(|dir| crate::services::panic_log::latest_recent_panic_log(&dir))
                .map(|(path, summary)| format!("recent panic log {}: {}", path.display(), summary));
            if let Some(ref summary) = panic_summary {
                log::warn!("mini-backend: {summary}");
            }
            if let Some(patch) = start_failure_patch(&error) {
                let _ = patch_runtime_state(&app, &runtime_store, patch);
            }
            Err(error.message)
        }
    }
}

struct StartFailure {
    message: String,
    already_folded: bool,
}

fn start_failure_patch(error: &StartFailure) -> Option<MiniBackendRuntimePatch> {
    if error.already_folded {
        return None;
    }
    Some(MiniBackendRuntimePatch {
        status: Some("crashed".to_string()),
        last_error: Some(Some(error.message.clone())),
        status_message: Some(Some(error.message.clone())),
        progress: Some(None),
        ..Default::default()
    })
}

impl StartFailure {
    fn raw(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            already_folded: false,
        }
    }

    fn folded(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            already_folded: true,
        }
    }
}

async fn start_mini_backend_inner<R: Runtime + 'static>(
    app: AppHandle<R>,
) -> Result<StartOutcome, StartFailure> {
    let sidecar_store = app.state::<MiniBackendSidecarStore>();

    let Some(_start_guard) = sidecar_store.lock_start() else {
        return Ok(StartOutcome::AlreadyStarting);
    };

    if sidecar_store.has_child().map_err(StartFailure::raw)? {
        return Ok(StartOutcome::AlreadyRunning);
    }
    sidecar_store.mark_restart_intent();

    tauri::async_runtime::spawn_blocking(|| {
        let sweep_report =
            sweep_stale_runtime_temp(&env::temp_dir(), Duration::from_secs(24 * 3600));
        log::info!(
            "mini-backend: runtime temp sweep removed {} stale entries, kept {} (24h floor)",
            sweep_report.removed.len(),
            sweep_report.skipped
        );
    });

    let reuse_config = build_runtime_config(&app);
    let runtime_store = app.state::<MiniBackendRuntimeStore>();
    if cfg!(debug_assertions) && check_local_backend_health(&reuse_config.local_api_url).await {
        let generation = begin_dev_reuse_generation(&sidecar_store).map_err(StartFailure::raw)?;
        sidecar_store
            .set_active_local_api_url(Some(reuse_config.local_api_url.clone()))
            .map_err(StartFailure::raw)?;
        log::info!(
            "mini-backend: healthy instance already on {} — reusing it",
            reuse_config.local_api_url
        );
        patch_runtime_state(
            &app,
            &runtime_store,
            MiniBackendRuntimePatch {
                status: Some("checking".to_string()),
                status_message: Some(Some("Warming up local runtime.".to_string())),
                ..Default::default()
            },
        )
        .map_err(StartFailure::raw)?;
        let reuse_app = app.clone();
        let reuse_url = reuse_config.local_api_url.clone();
        tauri::async_runtime::spawn(async move {
            let is_stale = || {
                !reuse_app
                    .state::<MiniBackendSidecarStore>()
                    .is_current_generation(generation)
            };
            let outcome = run_post_health_reconciliation(
                PostHealthSyncPolicy::DEFAULT,
                is_stale,
                || check_local_backend_ready(&reuse_url),
                || {
                    let _ = reuse_app
                        .state::<MiniBackendSidecarStore>()
                        .mark_ready(now_millis());
                },
                || {
                    let app = reuse_app.clone();
                    async move {
                        let store = app.state::<MiniBackendRuntimeStore>();
                        sync_runtime_state_from_api_for_generation(&app, &store, Some(generation))
                            .await
                            .map_err(|error| error.to_string())
                    }
                },
            )
            .await;
            log_post_health_outcome(outcome);
        });
        return Ok(StartOutcome::AlreadyRunning);
    }

    if !cfg!(debug_assertions) && !embedded_mini_backend_enabled() {
        let startup_result = ensure_startup_runtime(&app, &runtime_store).await;
        if let Ok(false) = startup_result {
            log::warn!(
                "mini-backend-runtime: startup install failed; continuing without local backend. \
                 Login and other cloud-backed features will work; AI/OCR features require \
                 installing a runtime from Settings -> Runtime."
            );
        }
    }

    let resolve_app = app.clone();
    let command_spec = tauri::async_runtime::spawn_blocking(move || {
        let runtime_store = resolve_app.state::<MiniBackendRuntimeStore>();
        resolve_mini_backend_command(&resolve_app, &runtime_store)
    })
    .await
    .map_err(|error| StartFailure::raw(error.to_string()))?
    .map_err(StartFailure::raw)?;

    if command_spec.source == NO_RUNTIME_INSTALLED_SOURCE {
        patch_runtime_state(
            &app,
            &runtime_store,
            MiniBackendRuntimePatch {
                requested_profile: Some(command_spec.requested_profile.clone()),
                active_profile: Some(command_spec.profile.clone()),
                source: Some("no-runtime-installed".to_string()),
                status: Some("idle".to_string()),
                status_message: Some(Some(
                    "Local AI runtime is not installed. Install it from Settings \u{2192} Runtime to enable AI/OCR features."
                        .to_string(),
                )),
                last_error: Some(None),
                progress: Some(None),
                ..Default::default()
            },
        )
        .map_err(StartFailure::raw)?;
        return Ok(StartOutcome::NoRuntime);
    }

    if !command_spec.use_sidecar && mini_venv_provisioning(&command_spec.program) {
        log::info!(
            "mini-backend: dependency install in progress; waiting for it to finish before \
             starting the sidecar"
        );
        patch_runtime_state(
            &app,
            &runtime_store,
            MiniBackendRuntimePatch {
                requested_profile: Some(command_spec.requested_profile.clone()),
                active_profile: Some(command_spec.profile.clone()),
                source: Some(command_spec.source.clone()),
                status: Some("checking".to_string()),
                status_message: Some(Some(
                    "Installing Python dependencies (first run downloads several GB). \
                     AI/OCR features start automatically when it finishes."
                        .to_string(),
                )),
                last_error: Some(None),
                progress: Some(None),
                ..Default::default()
            },
        )
        .map_err(StartFailure::raw)?;

        let deadline = std::time::Instant::now() + PROVISIONING_WAIT;
        while mini_venv_provisioning(&command_spec.program) {
            if std::time::Instant::now() >= deadline {
                log::warn!(
                    "mini-backend: dependency install still running after {} minutes; \
                     starting anyway",
                    PROVISIONING_WAIT.as_secs() / 60
                );
                break;
            }
            tokio::time::sleep(PROVISIONING_POLL_INTERVAL).await;
        }
    }

    let config = build_runtime_config(&app);
    let pin_port = env::var("KOMA_PIN_SIDECAR_PORT").as_deref() == Ok("1");
    let configured_port = parse_configured_port(&config.local_api_url).unwrap_or(8001);
    let spawn_port = if pin_port { configured_port } else { 0 };
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| StartFailure::raw(error.to_string()))?;
    let prep_data_dir = app_data_dir.clone();
    let (models_root, thread_override) = tauri::async_runtime::spawn_blocking(move || {
        let configured_models_root =
            crate::services::models::storage_config::resolve_models_root_at(&prep_data_dir);
        let models_root = match fs::create_dir_all(&configured_models_root) {
            Ok(()) => configured_models_root,
            Err(error) => {
                let fallback =
                    crate::services::models::storage_config::default_models_root_at(&prep_data_dir);
                tracing::warn!(
                    configured_path = %configured_models_root.display(),
                    fallback_path = %fallback.display(),
                    error = %error,
                    "failed to initialize configured models directory; falling back to default"
                );
                fs::create_dir_all(&fallback)
                    .map_err(|fallback_error| fallback_error.to_string())?;
                fallback
            }
        };
        let thread_override = read_mini_backend_thread_override_at(&prep_data_dir);
        Ok::<_, String>((models_root, thread_override))
    })
    .await
    .map_err(|error| StartFailure::raw(error.to_string()))?
    .map_err(StartFailure::raw)?;
    let resources_dir = resolve_resources_dir(&app);
    let reference_images_dir = resources_dir.join("reference_images");

    let allow_unauth = env::var("KOMA_ALLOW_UNAUTHENTICATED_LOCAL_API").as_deref() == Ok("1");
    let session_secret = if allow_unauth {
        None
    } else {
        Some(format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        ))
    };
    sidecar_store
        .set_session_secret(session_secret.clone())
        .map_err(StartFailure::raw)?;

    let cpu_fallback_reason = sidecar_store.forced_cpu_fallback();
    let spawn_profile = if cpu_fallback_reason.is_some() {
        "cpu".to_string()
    } else {
        command_spec.profile.clone()
    };

    patch_runtime_state(
        &app,
        &runtime_store,
        MiniBackendRuntimePatch {
            requested_profile: Some(command_spec.requested_profile.clone()),
            active_profile: Some(spawn_profile.clone()),
            source: Some(command_spec.source.clone()),
            install_dir: Some(
                command_spec
                    .install_dir
                    .as_ref()
                    .map(|path| path_to_string(path)),
            ),
            version: Some(command_spec.version.clone()),
            download_cache_dir: Some(Some(
                env::temp_dir()
                    .join("koma-runtime-downloads")
                    .to_string_lossy()
                    .to_string(),
            )),
            status: Some("checking".to_string()),
            status_message: Some(Some(if command_spec.source == "downloaded-runtime" {
                "Starting downloaded runtime.".to_string()
            } else {
                "Starting local runtime.".to_string()
            })),
            last_error: Some(cpu_fallback_reason.clone()),
            progress: Some(None),
            ..Default::default()
        },
    )
    .map_err(StartFailure::raw)?;

    let mut command = if command_spec.use_sidecar {
        app.shell()
            .sidecar(&command_spec.program)
            .map_err(|error| StartFailure::raw(error.to_string()))?
    } else {
        app.shell().command(&command_spec.program)
    }
    .args(command_spec.args.clone())
    .current_dir(&command_spec.cwd)
    .env(
        "NODE_ENV",
        if cfg!(debug_assertions) {
            "development"
        } else {
            "production"
        },
    )
    .env("PORT", spawn_port.to_string())
    .env("KOMA_PARENT_PID", std::process::id().to_string())
    .env("KOMA_MODELS_ROOT", path_to_string(&models_root))
    .env(
        "KOMA_LOCAL_API_SESSION_SECRET",
        session_secret.clone().unwrap_or_default(),
    )
    .env("KOMA_APP_RESOURCES_DIR", path_to_string(&resources_dir))
    .env(
        "KOMA_REFERENCE_IMAGES_DIR",
        path_to_string(&reference_images_dir),
    )
    .env("KOMA_APP_DATA_DIR", path_to_string(&app_data_dir))
    .env("PYTHONUTF8", "1")
    .env("PYTHONIOENCODING", "utf-8")
    .env("MINI_BACKEND_ACCELERATION_PROFILE", &spawn_profile)
    .env("KOMA_APP_VERSION", app.package_info().version.to_string());

    if let Some(reason) = &cpu_fallback_reason {
        command = command.env("KOMA_RUNTIME_FALLBACK_REASON", reason);
    }

    if let Ok(path_value) = env::var("PATH") {
        command = command.env("PATH", path_value);
    }
    for (key, value) in &command_spec.extra_env {
        command = command.env(key, value);
    }

    for (key, value) in mini_backend_thread_env_pairs(&thread_override) {
        command = command.env(key, value);
    }

    let (receiver, child) = match command.spawn() {
        Ok(spawned) => spawned,
        Err(error) => {
            let message = error.to_string();
            let folded = fold_sidecar_failure(&app, RestartTrigger::SpawnError).is_ok();
            return Err(if folded {
                StartFailure::folded(message)
            } else {
                StartFailure::raw(message)
            });
        }
    };
    let (generation, pid) = sidecar_store
        .register_child(child)
        .map_err(StartFailure::raw)?;
    match process_group::SidecarJobObject::create().and_then(|job| {
        job.assign_pid(pid)?;
        Ok(job)
    }) {
        Ok(job) => {
            sidecar_store
                .set_job_for_pid(pid, job)
                .map_err(StartFailure::raw)?;
        }
        Err(error) => {
            log::warn!("mini-backend: failed to attach process job object: {error}");
        }
    }

    let exited = Arc::new(AtomicBool::new(false));
    let (port_tx, port_rx) = oneshot::channel::<u16>();
    spawn_event_loop(
        app.clone(),
        pid,
        generation,
        Arc::clone(&exited),
        receiver,
        Some(port_tx),
    );

    let attempts = startup_attempts(&command_spec.source);
    let bound_port = if pin_port {
        configured_port
    } else {
        match wait_for_bound_port(port_rx, attempts, &exited).await {
            Some(port) => port,
            None => {
                if exited.load(Ordering::SeqCst) {
                    let _ = sidecar_store.set_active_local_api_url(None);
                    let _ = sidecar_store.set_session_secret(None);
                    if cfg!(debug_assertions) {
                        log::warn!(
                            "mini-backend: process exited during startup. Check the log above for \
                             the Python traceback - run `bun run mini:install-deps` to create \
                             `.venv-mini` and install dependencies."
                        );
                    }
                    // `CommandEvent::Terminated` owns folding unexpected exits (and ignores
                    // superseded stops), so avoid clobbering that structured state with raw "crashed".
                    return Err(StartFailure::folded(
                        "Mini backend process exited during startup.",
                    ));
                }
                terminate_unhealthy_child(&sidecar_store);
                let message = "Mini backend did not become healthy in time.";
                fold_sidecar_failure(&app, RestartTrigger::HealthTimeout)
                    .map_err(StartFailure::raw)?;
                return Err(StartFailure::folded(message));
            }
        }
    };

    let active_url = format!("http://127.0.0.1:{bound_port}");
    let healthy = wait_for_mini_backend(&active_url, attempts, &exited).await;
    if !healthy {
        if exited.load(Ordering::SeqCst) {
            let _ = sidecar_store.set_active_local_api_url(None);
            let _ = sidecar_store.set_session_secret(None);
            if cfg!(debug_assertions) {
                log::warn!(
                    "mini-backend: process exited during startup. Check the log above for the \
                     Python traceback - the usual cause is a missing dependency; run \
                     `bun run mini:install-deps` to create `.venv-mini` and install them."
                );
            }
            // `CommandEvent::Terminated` owns folding unexpected exits (and ignores
            // superseded stops), so avoid clobbering that structured state with raw "crashed".
            return Err(StartFailure::folded(
                "Mini backend process exited during startup.",
            ));
        }
        terminate_unhealthy_child(&sidecar_store);
        let message = "Mini backend did not become healthy in time.";
        fold_sidecar_failure(&app, RestartTrigger::HealthTimeout).map_err(StartFailure::raw)?;
        return Err(StartFailure::folded(message));
    }
    sidecar_store
        .set_active_local_api_url(Some(active_url.clone()))
        .map_err(StartFailure::raw)?;
    let _ = app.emit_to(
        "main",
        RUNTIME_CONFIG_UPDATED_EVENT,
        build_runtime_config(&app),
    );
    sidecar_store
        .mark_healthy(now_millis())
        .map_err(StartFailure::raw)?;
    patch_runtime_state(
        &app,
        &runtime_store,
        MiniBackendRuntimePatch {
            status: Some("checking".to_string()),
            status_message: Some(Some("Warming up local runtime.".to_string())),
            ..Default::default()
        },
    )
    .map_err(StartFailure::raw)?;

    // Sweep stale layered runtimes (retaining active + N-1 rollback) only after /health succeeds.
    let gc_app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if let Ok(root) = crate::runtime::layered::manifest::runtimes_root_dir(&gc_app)
            && let Ok(Some(state)) = crate::runtime::layered::manifest::read_layered_state(&root)
        {
            let mut keep_overlays = vec![state.active_overlay_hash.clone()];
            if let Ok(Some((meta, _))) =
                crate::runtime::layered::overlay::read_bundled_overlay_metadata(&gc_app)
            {
                keep_overlays.push(meta.overlay_hash);
            }
            let _ = crate::runtime::layered::gc::sweep_layered_runtimes(
                &root,
                Some((
                    &state.engine_abi,
                    &state.engine_version,
                    &state.active_profile,
                )),
                &keep_overlays,
            );
        }
    });

    let sync_app = app.clone();
    let sync_exited = Arc::clone(&exited);
    tauri::async_runtime::spawn(async move {
        let is_stale = || {
            sync_exited.load(Ordering::SeqCst)
                || !sync_app
                    .state::<MiniBackendSidecarStore>()
                    .is_current_generation(generation)
        };
        let outcome = run_post_health_reconciliation(
            PostHealthSyncPolicy::DEFAULT,
            is_stale,
            || check_local_backend_ready(&active_url),
            || {
                let _ = sync_app
                    .state::<MiniBackendSidecarStore>()
                    .mark_ready(now_millis());
            },
            || {
                let app = sync_app.clone();
                async move {
                    let runtime_store = app.state::<MiniBackendRuntimeStore>();
                    sync_runtime_state_from_api_for_generation(&app, &runtime_store, Some(generation))
                        .await
                        .map_err(|error| error.to_string())
                }
            },
        )
        .await;
        log_post_health_outcome(outcome);
    });
    Ok(StartOutcome::Started)
}

pub(crate) fn begin_dev_reuse_generation(
    store: &MiniBackendSidecarStore,
) -> Result<u64, String> {
    let generation = store.record_spawn()?;
    store.mark_healthy(now_millis())?;
    Ok(generation)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PostHealthSyncPolicy {
    pub(crate) ready_attempts: u32,
    pub(crate) ready_delay: Duration,
    pub(crate) sync_attempts: u32,
    pub(crate) sync_delay: Duration,
}

impl PostHealthSyncPolicy {
    pub(crate) const DEFAULT: Self = Self {
        ready_attempts: 60,
        ready_delay: Duration::from_secs(1),
        sync_attempts: 20,
        sync_delay: Duration::from_secs(3),
    };
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum PostHealthSyncOutcome {
    Synced { attempts: u32 },
    Stale,
    ReadyTimedOut,
    SyncExhausted { attempts: u32, last_error: String },
}

pub(crate) async fn run_post_health_reconciliation<
    FStale,
    FReady,
    FutReady,
    FOnReady,
    FSync,
    FutSync,
>(
    policy: PostHealthSyncPolicy,
    is_stale: FStale,
    mut check_ready: FReady,
    mut on_ready: FOnReady,
    mut sync_once: FSync,
) -> PostHealthSyncOutcome
where
    FStale: Fn() -> bool,
    FReady: FnMut() -> FutReady,
    FutReady: std::future::Future<Output = bool>,
    FOnReady: FnMut(),
    FSync: FnMut() -> FutSync,
    FutSync: std::future::Future<Output = Result<(), String>>,
{
    let mut ready_confirmed = false;
    for attempt in 1..=policy.ready_attempts {
        if is_stale() {
            return PostHealthSyncOutcome::Stale;
        }
        let is_ready = check_ready().await;
        if is_stale() {
            return PostHealthSyncOutcome::Stale;
        }
        if is_ready {
            on_ready();
            ready_confirmed = true;
            break;
        }
        if attempt < policy.ready_attempts && !policy.ready_delay.is_zero() {
            tokio::time::sleep(policy.ready_delay).await;
        }
    }
    if !ready_confirmed {
        return PostHealthSyncOutcome::ReadyTimedOut;
    }

    let mut last_error = String::new();
    for attempt in 1..=policy.sync_attempts {
        if is_stale() {
            return PostHealthSyncOutcome::Stale;
        }
        match sync_once().await {
            Ok(()) => {
                if is_stale() {
                    return PostHealthSyncOutcome::Stale;
                }
                return PostHealthSyncOutcome::Synced { attempts: attempt };
            }
            Err(error) => {
                last_error = error;
                if is_stale() {
                    return PostHealthSyncOutcome::Stale;
                }
                if attempt < policy.sync_attempts {
                    log::warn!("runtime state sync attempt {attempt} failed: {last_error}; retrying");
                    if !policy.sync_delay.is_zero() {
                        tokio::time::sleep(policy.sync_delay).await;
                    }
                }
            }
        }
    }

    PostHealthSyncOutcome::SyncExhausted {
        attempts: policy.sync_attempts,
        last_error,
    }
}

fn log_post_health_outcome(outcome: PostHealthSyncOutcome) {
    match outcome {
        PostHealthSyncOutcome::Synced { attempts } => {
            log::info!("runtime state synced after {attempts} attempt(s)");
        }
        PostHealthSyncOutcome::Stale => {
            log::debug!("runtime state sync aborted because sidecar generation changed");
        }
        PostHealthSyncOutcome::ReadyTimedOut => {
            log::warn!("mini-backend did not report ready before sync timeout; skipping ready state");
        }
        PostHealthSyncOutcome::SyncExhausted {
            attempts,
            last_error,
        } => {
            log::warn!("runtime state sync gave up after {attempts} attempts: {last_error}");
        }
    }
}

fn terminate_unhealthy_child(store: &MiniBackendSidecarStore) {
    let _ = store.invalidate_generation();
    let _ = store.set_active_local_api_url(None);
    let _ = store.set_session_secret(None);
    if let Ok(taken) = store.take_process() {
        if let Some(job) = taken.job {
            job.terminate();
            drop(job);
        }
        if let Some(child) = taken.child
            && let Err(error) = child.kill()
        {
            log::warn!("mini-backend: failed to kill unhealthy child: {error}");
        }
    }
}

pub fn stop_mini_backend<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let store = app.state::<MiniBackendSidecarStore>();
    let _ = store.invalidate_generation();
    store.mark_expected_stop();
    store.set_session_secret(None)?;
    store.set_active_local_api_url(None)?;

    let taken = store.take_process()?;
    if let Some(job_handle) = taken.job {
        job_handle.terminate();
        drop(job_handle);
    }
    if let Some(child) = taken.child
        && let Err(error) = child.kill()
    {
        log::warn!("mini-backend: CommandChild::kill failed: {error}");
    }
    Ok(())
}

async fn wait_for_bound_port(
    mut port_rx: oneshot::Receiver<u16>,
    attempts: u32,
    exited: &AtomicBool,
) -> Option<u16> {
    let deadline = tokio::time::Instant::now() + Duration::from_millis(u64::from(attempts) * 500);
    loop {
        if exited.load(Ordering::SeqCst) {
            return None;
        }
        tokio::select! {
            received = &mut port_rx => return received.ok(),
            _ = tokio::time::sleep(Duration::from_millis(50)) => {
                if tokio::time::Instant::now() >= deadline {
                    return None;
                }
            }
        }
    }
}

async fn wait_for_mini_backend(local_api_url: &str, attempts: u32, exited: &AtomicBool) -> bool {
    for _ in 0..attempts {
        if exited.load(Ordering::SeqCst) {
            return false;
        }
        if check_local_backend_health(local_api_url).await {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    false
}

fn startup_attempts(source: &str) -> u32 {
    if cfg!(debug_assertions) {
        240
    } else if source == "downloaded-runtime" {
        120
    } else {
        30
    }
}

fn parse_configured_port(raw_url: &str) -> Option<u16> {
    let parsed = url::Url::parse(raw_url).ok()?;
    let port = parsed.port()?;
    (port > 0).then_some(port)
}
