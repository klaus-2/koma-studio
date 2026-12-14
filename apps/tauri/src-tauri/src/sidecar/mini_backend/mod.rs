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
        MiniBackendRuntimePatch, MiniBackendRuntimeState, MiniBackendRuntimeStore,
        StartupRuntimeOutcome, ensure_startup_runtime, is_cancelled_error_message,
        is_runtime_install_in_progress, patch_runtime_state, patch_runtime_state_if_idle,
        sanitize_install_error_message, sync_runtime_state_from_api_for_generation,
    },
    runtime::shared::runtime_download_cache_dir_logged,
    runtime::temp_sweeper::sweep_stale_runtime_artifacts,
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
    mini_venv_provisioning, path_to_string, resolve_mini_backend_command,
    resolve_sidecar_resource_env_pairs,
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

#[derive(Debug)]
struct StartFailure {
    message: String,
    already_folded: bool,
}

fn start_failure_patch(error: &StartFailure) -> Option<MiniBackendRuntimePatch> {
    (!error.already_folded).then(|| MiniBackendRuntimePatch {
        status: Some("crashed".to_string()),
        last_error: Some(Some(error.message.clone())),
        status_message: Some(Some(error.message.clone())),
        progress: Some(None),
        ..Default::default()
    })
}

impl StartFailure {
    fn raw(message: impl Into<String>) -> Self {
        Self { message: message.into(), already_folded: false }
    }
    fn folded(message: impl Into<String>) -> Self {
        Self { message: message.into(), already_folded: true }
    }
}

#[derive(Debug, Clone)]
pub(super) enum StartupDisposition {
    ProceedToSpawn,
    SkipWithoutStateChange,
    StopWithPatch(Box<MiniBackendRuntimePatch>),
}

pub(super) fn decide_startup_disposition(
    outcome: Result<StartupRuntimeOutcome, String>,
) -> StartupDisposition {
    let (status, reason) = match outcome {
        Ok(StartupRuntimeOutcome::Available) => return StartupDisposition::ProceedToSpawn,
        Ok(StartupRuntimeOutcome::Busy) => return StartupDisposition::SkipWithoutStateChange,
        Ok(StartupRuntimeOutcome::Cancelled { reason }) => ("idle", reason),
        Ok(StartupRuntimeOutcome::Failed { reason }) | Err(reason) => (
            if is_cancelled_error_message(&reason) { "idle" } else { "error" },
            reason,
        ),
    };
    let sanitized = sanitize_install_error_message(&reason);
    StartupDisposition::StopWithPatch(Box::new(MiniBackendRuntimePatch {
        source: Some(NO_RUNTIME_INSTALLED_SOURCE.to_string()),
        status: Some(status.to_string()),
        status_message: Some(Some(sanitized.clone())),
        last_error: Some(Some(sanitized)),
        progress: Some(None),
        attempt: Some(0),
        max_attempts: Some(0),
        ..Default::default()
    }))
}

pub(super) fn build_no_runtime_patch(
    current: &MiniBackendRuntimeState,
    requested_profile: &str,
    active_profile: &str,
) -> MiniBackendRuntimePatch {
    if let Some(existing) = current.last_error.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
        let sanitized = sanitize_install_error_message(existing);
        let status = if is_cancelled_error_message(&sanitized) { "idle" } else { "error" };
        let msg = current
            .status_message
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(sanitize_install_error_message)
            .unwrap_or_else(|| sanitized.clone());
        return MiniBackendRuntimePatch {
            requested_profile: Some(requested_profile.to_string()),
            active_profile: Some(active_profile.to_string()),
            source: Some(NO_RUNTIME_INSTALLED_SOURCE.to_string()),
            status: Some(status.to_string()),
            status_message: Some(Some(msg)),
            last_error: Some(Some(sanitized)),
            progress: Some(None),
            attempt: Some(0),
            max_attempts: Some(0),
            ..Default::default()
        };
    }
    MiniBackendRuntimePatch {
        requested_profile: Some(requested_profile.to_string()),
        active_profile: Some(active_profile.to_string()),
        source: Some(NO_RUNTIME_INSTALLED_SOURCE.to_string()),
        status: Some("idle".to_string()),
        status_message: Some(Some(
            "Local AI runtime is not installed. Install it from Settings \u{2192} Runtime to enable AI/OCR features."
                .to_string(),
        )),
        last_error: Some(None),
        progress: Some(None),
        ..Default::default()
    }
}

type RuntimePatchBuilder =
    Box<dyn FnOnce(&MiniBackendRuntimeState) -> Option<MiniBackendRuntimePatch>>;

fn apply_startup_gate<F>(
    startup_result: Result<StartupRuntimeOutcome, String>,
    apply_if_idle: F,
) -> Result<Option<StartOutcome>, StartFailure>
where
    F: FnOnce(RuntimePatchBuilder) -> Result<bool, String>,
{
    match decide_startup_disposition(startup_result) {
        StartupDisposition::ProceedToSpawn => Ok(None),
        StartupDisposition::SkipWithoutStateChange => {
            log::info!("mini-backend-runtime: runtime install already in progress; skipping sidecar startup");
            Ok(Some(StartOutcome::NoRuntime))
        }
        StartupDisposition::StopWithPatch(patch) => {
            let reason = patch.last_error.as_ref().and_then(|v| v.as_deref()).unwrap_or("no runtime installed").to_string();
            let applied = apply_if_idle(Box::new(move |_| Some(*patch))).map_err(StartFailure::raw)?;
            if applied {
                log::warn!("mini-backend-runtime: startup runtime unavailable ({reason}); continuing without local backend.");
            } else {
                log::info!("mini-backend-runtime: runtime install started concurrently; preserving its progress");
            }
            Ok(Some(StartOutcome::NoRuntime))
        }
    }
}

fn handle_non_spawnable_command<F>(
    command_spec: &command_spec::MiniBackendCommandSpec,
    apply_if_idle: F,
) -> Result<Option<StartOutcome>, StartFailure>
where
    F: FnOnce(RuntimePatchBuilder) -> Result<bool, String>,
{
    if command_spec.source != NO_RUNTIME_INSTALLED_SOURCE && !command_spec.program.as_os_str().is_empty() {
        return Ok(None);
    }
    let (requested, profile) = (command_spec.requested_profile.clone(), command_spec.profile.clone());
    let _ = apply_if_idle(Box::new(move |cur| Some(build_no_runtime_patch(cur, &requested, &profile))))
        .map_err(StartFailure::raw)?;
    Ok(Some(StartOutcome::NoRuntime))
}

pub(super) fn build_starting_runtime_patch(
    command_spec: &command_spec::MiniBackendCommandSpec,
    spawn_profile: &str,
    cpu_fallback_reason: Option<&str>,
    download_cache_dir: Option<&std::path::Path>,
) -> MiniBackendRuntimePatch {
    MiniBackendRuntimePatch {
        requested_profile: Some(command_spec.requested_profile.clone()),
        active_profile: Some(spawn_profile.to_string()),
        source: Some(command_spec.source.clone()),
        install_dir: Some(command_spec.install_dir.as_ref().map(|p| path_to_string(p))),
        version: Some(command_spec.version.clone()),
        download_cache_dir: download_cache_dir.map(|dir| Some(path_to_string(dir))),
        status: Some("checking".to_string()),
        status_message: Some(Some(if command_spec.source == "downloaded-runtime" {
            "Starting downloaded runtime.".to_string()
        } else {
            "Starting local runtime.".to_string()
        })),
        last_error: cpu_fallback_reason.map(|reason| Some(reason.to_string())),
        progress: Some(None),
        ..Default::default()
    }
}

enum SpawnStepError {
    Skipped(StartOutcome),
    PrepareFailed(StartFailure),
    SpawnFailed(String),
}

async fn run_start_launch_sequence<TSpawn, FApply, FResolve, FutResolve, FSpawn, FutSpawn, FFold>(
    startup_result: Option<Result<StartupRuntimeOutcome, String>>,
    runtime_store: &MiniBackendRuntimeStore,
    mut apply_if_idle: FApply,
    resolve_command: FResolve,
    prepare_and_spawn: FSpawn,
    on_spawn_error: FFold,
) -> Result<Result<(command_spec::MiniBackendCommandSpec, TSpawn), StartOutcome>, StartFailure>
where
    FApply: FnMut(RuntimePatchBuilder) -> Result<bool, String>,
    FResolve: FnOnce() -> FutResolve,
    FutResolve: std::future::Future<Output = Result<command_spec::MiniBackendCommandSpec, String>>,
    FSpawn: FnOnce(command_spec::MiniBackendCommandSpec) -> FutSpawn,
    FutSpawn: std::future::Future<Output = Result<(command_spec::MiniBackendCommandSpec, TSpawn), SpawnStepError>>,
    FFold: FnOnce(RestartTrigger) -> bool,
{
    if let Some(startup) = startup_result
        && let Some(early) = apply_startup_gate(startup, &mut apply_if_idle)?
    {
        return Ok(Err(early));
    }
    if is_runtime_install_in_progress(runtime_store) {
        log::info!("mini-backend-runtime: runtime install already in progress; skipping sidecar startup");
        return Ok(Err(StartOutcome::NoRuntime));
    }
    let command_spec = resolve_command().await.map_err(StartFailure::raw)?;
    if is_runtime_install_in_progress(runtime_store) {
        log::info!("mini-backend-runtime: runtime install started during command resolution; skipping sidecar startup");
        return Ok(Err(StartOutcome::NoRuntime));
    }
    if let Some(early) = handle_non_spawnable_command(&command_spec, &mut apply_if_idle)? {
        return Ok(Err(early));
    }
    match prepare_and_spawn(command_spec).await {
        Ok(launched) => Ok(Ok(launched)),
        Err(SpawnStepError::Skipped(early)) => Ok(Err(early)),
        Err(SpawnStepError::PrepareFailed(failure)) => Err(failure),
        Err(SpawnStepError::SpawnFailed(message)) => Err(if on_spawn_error(RestartTrigger::SpawnError) {
            StartFailure::folded(message)
        } else {
            StartFailure::raw(message)
        }),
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

    let sweep_app = app.clone();
    let sweep_cache_dir = runtime_download_cache_dir_logged(&app, "startup-sweep");
    tauri::async_runtime::spawn_blocking(move || {
        let store = sweep_app.state::<MiniBackendRuntimeStore>();
        let report = sweep_stale_runtime_artifacts(&env::temp_dir(), sweep_cache_dir.as_deref(), Duration::from_secs(24 * 3600), &store);
        log::info!(
            "mini-backend: runtime temp sweep removed {} stale entries, kept {} (24h floor)",
            report.removed.len(),
            report.skipped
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

    let startup_result = if !cfg!(debug_assertions) && !embedded_mini_backend_enabled() {
        Some(
            ensure_startup_runtime(&app, &runtime_store)
                .await
                .map_err(|error| error.to_string()),
        )
    } else {
        None
    };

    let pin_port = env::var("KOMA_PIN_SIDECAR_PORT").as_deref() == Ok("1");
    let config = build_runtime_config(&app);
    let configured_port = parse_configured_port(&config.local_api_url).unwrap_or(8001);
    let spawn_port = if pin_port { configured_port } else { 0 };

    let (command_spec, (receiver, child)) = match run_start_launch_sequence(
        startup_result,
        &runtime_store,
        |build| {
            patch_runtime_state_if_idle(&app, &runtime_store, build)
                .map(|applied| applied.is_some())
                .map_err(|error| error.to_string())
        },
        || async {
            let resolve_app = app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let runtime_store = resolve_app.state::<MiniBackendRuntimeStore>();
                resolve_mini_backend_command(&resolve_app, &runtime_store)
            })
            .await
            .map_err(|error| error.to_string())?
        },
        |command_spec| async {
            if !command_spec.use_sidecar && mini_venv_provisioning(&command_spec.program) {
                log::info!("mini-backend: dependency install in progress; waiting before starting sidecar");
                let prov_patch = MiniBackendRuntimePatch {
                    requested_profile: Some(command_spec.requested_profile.clone()),
                    active_profile: Some(command_spec.profile.clone()),
                    source: Some(command_spec.source.clone()),
                    status: Some("checking".to_string()),
                    status_message: Some(Some(
                        "Installing Python dependencies (first run downloads several GB). \
                         AI/OCR features start automatically when it finishes."
                            .to_string(),
                    )),
                    progress: Some(None),
                    ..Default::default()
                };
                if patch_runtime_state_if_idle(&app, &runtime_store, move |_| Some(prov_patch))
                    .map_err(|e| SpawnStepError::PrepareFailed(StartFailure::raw(e.to_string())))?
                    .is_none()
                {
                    log::info!("mini-backend-runtime: concurrent install active before provisioning wait; skipping");
                    return Err(SpawnStepError::Skipped(StartOutcome::NoRuntime));
                }

                let deadline = std::time::Instant::now() + PROVISIONING_WAIT;
                while mini_venv_provisioning(&command_spec.program) {
                    if std::time::Instant::now() >= deadline {
                        log::warn!(
                            "mini-backend: dependency install still running after {} minutes; starting anyway",
                            PROVISIONING_WAIT.as_secs() / 60
                        );
                        break;
                    }
                    tokio::time::sleep(PROVISIONING_POLL_INTERVAL).await;
                }
            }

            let app_data_dir = app
                .path()
                .app_data_dir()
                .map_err(|error| SpawnStepError::PrepareFailed(StartFailure::raw(error.to_string())))?;
            let prep_data_dir = app_data_dir.clone();
            let (models_root, thread_override) = tauri::async_runtime::spawn_blocking(move || {
                let configured_models_root =
                    crate::services::models::storage_config::resolve_models_root_at(&prep_data_dir);
                let models_root = match fs::create_dir_all(&configured_models_root) {
                    Ok(()) => configured_models_root,
                    Err(error) => {
                        let fallback =
                            crate::services::models::storage_config::default_models_root_at(
                                &prep_data_dir,
                            );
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
            .map_err(|error| SpawnStepError::PrepareFailed(StartFailure::raw(error.to_string())))?
            .map_err(|error| SpawnStepError::PrepareFailed(StartFailure::raw(error)))?;
            let resource_env_pairs = resolve_sidecar_resource_env_pairs(&app);

            let allow_unauth =
                env::var("KOMA_ALLOW_UNAUTHENTICATED_LOCAL_API").as_deref() == Ok("1");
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
                .map_err(|error| SpawnStepError::PrepareFailed(StartFailure::raw(error)))?;

            let cpu_fallback_reason = sidecar_store.forced_cpu_fallback();
            let spawn_profile = if cpu_fallback_reason.is_some() {
                "cpu".to_string()
            } else {
                command_spec.profile.clone()
            };

            let download_cache_dir = runtime_download_cache_dir_logged(&app, "sidecar-start-patch");
            let starting_patch = build_starting_runtime_patch(
                &command_spec,
                &spawn_profile,
                cpu_fallback_reason.as_deref(),
                download_cache_dir.as_deref(),
            );
            if patch_runtime_state_if_idle(&app, &runtime_store, move |_| Some(starting_patch))
                .map_err(|e| SpawnStepError::PrepareFailed(StartFailure::raw(e.to_string())))?
                .is_none()
            {
                log::info!("mini-backend-runtime: concurrent install started before sidecar spawn; skipping");
                return Err(SpawnStepError::Skipped(StartOutcome::NoRuntime));
            }

            let mut command = if command_spec.use_sidecar {
                app.shell().sidecar(&command_spec.program).map_err(|error| {
                    SpawnStepError::PrepareFailed(StartFailure::raw(error.to_string()))
                })?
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
            .env("KOMA_APP_DATA_DIR", path_to_string(&app_data_dir))
            .env("PYTHONUTF8", "1")
            .env("PYTHONIOENCODING", "utf-8")
            .env("MINI_BACKEND_ACCELERATION_PROFILE", &spawn_profile)
            .env("KOMA_APP_VERSION", app.package_info().version.to_string());

            for (key, value) in &resource_env_pairs {
                command = command.env(key, value);
            }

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

            let spawned = command
                .spawn()
                .map_err(|error| SpawnStepError::SpawnFailed(error.to_string()))?;
            Ok((command_spec, spawned))
        },
        |trigger| fold_sidecar_failure(&app, trigger).is_ok(),
    )
    .await?
    {
        Ok(launched) => launched,
        Err(early_outcome) => return Ok(early_outcome),
    };
    let (generation, pid) = sidecar_store
        .register_child(child)
        .map_err(StartFailure::raw)?;
    let group_handle = match process_group::SidecarJobObject::create().and_then(|job| {
        job.assign_pid(pid)?;
        Ok(job)
    }) {
        Ok(job) => {
            let handle = job.confirmation_handle();
            sidecar_store.set_job_for_pid(pid, job).map_err(StartFailure::raw)?;
            Some(handle)
        }
        Err(error) => {
            log::warn!("mini-backend: failed to attach process job object: {error}");
            None
        }
    };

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

    if let Some(ref handle) = group_handle { handle.confirm_isolation(); }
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
    if let Some(ref handle) = group_handle { handle.confirm_isolation(); }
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
            match crate::runtime::layered::overlay::read_bundled_overlay_metadata(&gc_app) {
                Ok(Some((meta, _))) => keep_overlays.push(meta.overlay_hash),
                Ok(None) => {}
                Err(error) => log::warn!("mini-backend: skipping bundled overlay GC pin: {error}"),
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

fn terminate_taken_process(taken: crate::sidecar::recovery::SidecarProcessState, context: &str) {
    if let Some(job_handle) = taken.job {
        job_handle.terminate();
        drop(job_handle);
    }
    if let Some(child) = taken.child
        && let Err(error) = child.kill()
    {
        log::warn!("mini-backend: failed to kill child during {context}: {error}");
    }
}

pub(super) fn terminate_unhealthy_child(store: &MiniBackendSidecarStore) {
    if let Err(error) = store.invalidate_generation() {
        log::warn!("mini-backend: failed to invalidate generation on timeout: {error}");
    }
    let _ = store.set_active_local_api_url(None);
    let _ = store.set_session_secret(None);
    match store.take_process() {
        Ok(taken) => terminate_taken_process(taken, "health-timeout"),
        Err(error) => log::warn!("mini-backend: failed to take unhealthy process: {error}"),
    }
}

pub(super) fn stop_managed_sidecar_store(store: &MiniBackendSidecarStore) -> Result<(), String> {
    let _ = store.invalidate_generation()?;
    store.mark_expected_stop();
    store.set_session_secret(None)?;
    store.set_active_local_api_url(None)?;
    let taken = store.take_process()?;
    terminate_taken_process(taken, "stop");
    Ok(())
}

pub fn stop_mini_backend<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    stop_managed_sidecar_store(&app.state::<MiniBackendSidecarStore>())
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
