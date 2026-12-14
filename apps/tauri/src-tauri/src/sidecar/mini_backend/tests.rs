//! Tests for the mini-backend sidecar launcher.
//! Lives in its own file so mini_backend.rs stays under the 1000-line audit limit.

use std::path::Path;

use super::command_spec::PROVISIONING_LOCK_FILE;
use super::*;

#[test]
fn detects_an_in_flight_dependency_install() {
    let temp = tempfile::tempdir().expect("tempdir");
    let venv_dir = temp.path().join(".venv-mini");
    let bin_dir = venv_dir.join(if cfg!(windows) { "Scripts" } else { "bin" });
    fs::create_dir_all(&bin_dir).expect("create venv layout");
    let python = bin_dir.join(if cfg!(windows) {
        "python.exe"
    } else {
        "python"
    });

    // No lock file: the venv is either finished or absent, never "in progress".
    assert!(!mini_venv_provisioning(&python));

    fs::write(venv_dir.join(PROVISIONING_LOCK_FILE), "{}").expect("write lock");
    assert!(mini_venv_provisioning(&python));

    // Clearing the lock must immediately release the startup wait.
    fs::remove_file(venv_dir.join(PROVISIONING_LOCK_FILE)).expect("remove lock");
    assert!(!mini_venv_provisioning(&python));
}

#[test]
fn a_folded_start_failure_keeps_the_structured_runtime_state() {
    use crate::runtime::profiles::{MiniBackendRuntimeState, apply_patch};

    let mut state = MiniBackendRuntimeState {
        status: "idle".to_string(),
        status_message: None,
        requested_profile: "cpu".to_string(),
        active_profile: "cpu".to_string(),
        source: "bundled-core".to_string(),
        runtime_artifacts_url: None,
        runtime_manifest_url: None,
        runtime_archive_url: None,
        install_dir: None,
        download_cache_dir: None,
        version: None,
        last_error: None,
        exit_code: None,
        last_stderr: None,
        crash_log_path: None,
        attempt: 0,
        max_attempts: 0,
        progress: None,
        updated_at: None,
        gpu_name: None,
        vram_gb: None,
        engine_update: None,
    };
    apply_patch(
        &mut state,
        MiniBackendRuntimePatch {
            status: Some("error".to_string()),
            status_message: Some(Some(
                "Local backend could not be started; automatic recovery stopped (spawn error)."
                    .to_string(),
            )),
            last_error: Some(Some("mini_backend_spawn_error".to_string())),
            attempt: Some(1),
            max_attempts: Some(5),
            progress: Some(None),
            ..Default::default()
        },
    );

    let folded = StartFailure::folded("os error 2");
    assert!(
        start_failure_patch(&folded).is_none(),
        "folded spawn/health/exit failures must not emit a raw crashed overwrite"
    );
    assert_eq!(folded.message, "os error 2");
    assert_eq!(state.status, "error");
    assert_eq!(state.last_error.as_deref(), Some("mini_backend_spawn_error"));

    let raw = StartFailure::raw("failed to resolve python runtime");
    let patch = start_failure_patch(&raw).expect("raw start failure builds crashed patch");
    apply_patch(&mut state, patch);
    assert_eq!(state.status, "crashed");
    assert_eq!(
        state.last_error.as_deref(),
        Some("failed to resolve python runtime")
    );
    assert_eq!(
        state.status_message.as_deref(),
        Some("failed to resolve python runtime")
    );
}

#[test]
fn provisioning_probe_tolerates_short_paths() {
    // A bare program name (system-Python fallback) has no venv ancestors;
    // the probe must report "not provisioning" instead of panicking.
    assert!(!mini_venv_provisioning(Path::new("python")));
    assert!(!mini_venv_provisioning(Path::new("")));
}

#[test]
fn required_sidecar_modules_exclude_optional_extras() {
    // `llama_cpp` is imported lazily inside the GGUF translator and guarded
    // by its own ImportError handler, so it must never gate startup: it is
    // the slowest package to install (source build) and blocking on it kept
    // the whole backend offline.
    assert!(!REQUIRED_SIDECAR_MODULES.contains("llama_cpp"));
    // The modules app.py imports at module scope must all be probed.
    for module in ["uvicorn", "fastapi", "PIL", "cv2"] {
        assert!(
            REQUIRED_SIDECAR_MODULES.contains(module),
            "{module} is imported by app.py but not probed before startup"
        );
    }
    // Importing cv2 alone cannot see a namespace package left behind by two
    // conflicting opencv distributions; the probe must read a native symbol.
    assert!(
        REQUIRED_SIDECAR_MODULES.contains("hasattr(cv2, 'imencode')"),
        "cv2 must be probed for a native symbol, not merely imported"
    );
}

#[test]
fn serve_probe_rejects_a_missing_interpreter() {
    assert!(!mini_venv_can_serve(Path::new(
        "/nonexistent/koma/python-does-not-exist"
    )));
}

#[test]
fn spawn_profile_uses_effectively_installed_engine() {
    use super::command_spec::resolve_packaged_command;
    use crate::runtime::{layered::ActiveLayeredRuntime, profiles::ResolvedSelectedRuntimeBinary};

    let root = tempfile::tempdir().unwrap();
    let layered = ActiveLayeredRuntime {
        profile: "cpu".into(),
        engine_abi: "v1".into(),
        engine_version: "1.0.0".into(),
        overlay_hash: "12345678".into(),
        python_bin: root.path().join("cpu/python"),
        app_py: root.path().join("overlay/app.py"),
        engine_dir: root.path().join("cpu"),
        overlay_dir: root.path().join("overlay"),
    };
    let command = resolve_packaged_command("nvidia-cuda".into(), Some(layered), || {
        panic!("an active engine must take precedence over stale legacy selection")
    })
    .unwrap();
    assert_eq!(command.program, root.path().join("cpu/python"));
    assert_eq!(command.requested_profile, "nvidia-cuda");
    assert_eq!(command.profile, "cpu");

    let legacy = resolve_packaged_command("cpu".into(), None, || {
        Ok(Some(ResolvedSelectedRuntimeBinary {
            program: root.path().join("legacy/mini-backend"),
            profile: "nvidia-cuda".into(),
        }))
    })
    .unwrap();
    assert_eq!(legacy.program, root.path().join("legacy/mini-backend"));
    assert_eq!(legacy.requested_profile, "cpu");
    assert_eq!(legacy.profile, "nvidia-cuda");

    let fallback = resolve_packaged_command("windows-directml".into(), None, || Ok(None)).unwrap();
    assert_eq!(fallback.profile, "windows-directml");
    assert_eq!(fallback.requested_profile, fallback.profile);
}

#[test]
fn parses_configured_port_from_loopback_url() {
    assert_eq!(parse_configured_port("http://127.0.0.1:8001"), Some(8001));
    assert_eq!(parse_configured_port("http://127.0.0.1"), None);
}

#[test]
fn startup_attempts_match_electron_policy() {
    if cfg!(debug_assertions) {
        assert_eq!(startup_attempts("bundled-core"), 240);
    } else {
        assert_eq!(startup_attempts("downloaded-runtime"), 120);
        assert_eq!(startup_attempts("bundled-core"), 30);
    }
}

#[test]
fn sidecar_fallback_markers_match_backend_log_strings() {
    // The markers are matched against log output produced by another
    // language, so nothing but reading that file can prove they still
    // line up. A PT->EN translation pass previously changed the Python
    // messages and silently disabled the CPU-fallback banner.
    let app_py =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../packages/mini-backend/app.py");
    let source = fs::read_to_string(&app_py)
        .unwrap_or_else(|error| panic!("read {}: {error}", app_py.display()));

    for marker in FALLBACK_LOG_MARKERS {
        assert!(
            source.contains(marker),
            "mini-backend/app.py no longer logs {marker:?}; the CPU-fallback banner \
                 would never fire again"
        );
    }
}

#[test]
fn classifies_backend_stderr_by_printed_level() {
    // uvicorn's healthy boot lines must not be reported as errors.
    assert_eq!(
        classify_backend_log("INFO:     Started server process [30708]"),
        BackendLogLevel::Info
    );
    assert_eq!(
        classify_backend_log("INFO:mini-backend:Detector warmup finished"),
        BackendLogLevel::Info
    );
    assert_eq!(
        classify_backend_log("WARNING:mini-backend:DLL verification failed"),
        BackendLogLevel::Warn
    );
    assert_eq!(
        classify_backend_log("ERROR:mini-backend:boom"),
        BackendLogLevel::Error
    );
    // Unlabelled output (tracebacks) keeps the loudest level.
    assert_eq!(
        classify_backend_log("Traceback (most recent call last):"),
        BackendLogLevel::Error
    );
    // A level name must be a prefix, not a substring, or a traceback
    // mentioning INFO would be silently downgraded.
    assert_eq!(
        classify_backend_log("RuntimeError: INFO was not found"),
        BackendLogLevel::Error
    );
    // The structured logger writes JSON with the level inside the object.
    assert_eq!(
        classify_backend_log(
            r#"{"ts":"2026-10-21T17:08:53-0300","level":"INFO","msg":"server.starting"}"#
        ),
        BackendLogLevel::Info
    );
    assert_eq!(
        classify_backend_log(r#"{"level":"WARNING","msg":"slow"}"#),
        BackendLogLevel::Warn
    );
    assert_eq!(
        classify_backend_log(r#"{"level":"ERROR","msg":"boom"}"#),
        BackendLogLevel::Error
    );
    assert_eq!(
        classify_backend_log(r#"{"msg":"no level field"}"#),
        BackendLogLevel::Error
    );
}

#[test]
fn filters_known_progress_noise() {
    assert!(should_ignore_progress_noise("Progress: |######"));
    assert!(!should_ignore_progress_noise("backend ready"));
}

#[test]
fn embedded_mini_backend_defaults_to_enabled_for_non_thin_builds() {
    assert!(matches!(
        option_env!("KOMA_EMBEDDED_MINI_BACKEND"),
        Some("0") | Some("1")
    ));
}

#[test]
fn extracts_port_from_local_api_url() {
    assert_eq!(
        parse_configured_port("http://127.0.0.1:8001/health"),
        Some(8001)
    );
    assert_eq!(parse_configured_port("http://localhost:5173/"), Some(5173));
    assert_eq!(parse_configured_port("http://127.0.0.1:9"), Some(9));
    assert_eq!(parse_configured_port("not a url"), None);
}

#[test]
fn parses_listening_handshake_from_stdout() {
    assert_eq!(
        parse_listening_port(r#"{"event":"listening","port":54321}"#),
        Some(54321)
    );
    assert_eq!(
        parse_listening_port(r#"{"event":"listening","port":0}"#),
        None
    );
    assert_eq!(
        parse_listening_port(r#"{"event":"ready","port":54321}"#),
        None
    );
    assert_eq!(
        parse_listening_port(
            r#"{"ts":"2026-11-28T18:21:13-0300","level":"INFO","logger":"uvicorn.error","msg":"Uvicorn running on http://127.0.0.1:50975 (Press CTRL+C to quit)"}"#
        ),
        Some(50975)
    );
    assert_eq!(
        parse_listening_port(
            "INFO: Uvicorn running on http://127.0.0.1:8001 (Press CTRL+C to quit)"
        ),
        Some(8001)
    );
    assert_eq!(parse_listening_port("INFO: Started server process"), None);
}

#[test]
fn startup_gate_handles_available_busy_cancelled_failed_and_err_atomically() {
    use crate::runtime::profiles::{
        MiniBackendRuntimeStore, StartupRuntimeOutcome, apply_runtime_patch_if_idle,
    };

    let store = MiniBackendRuntimeStore::default();
    let apply_on_store = |build: RuntimePatchBuilder| {
        apply_runtime_patch_if_idle(&store, build)
            .map(|applied| applied.is_some())
            .map_err(|error| error.to_string())
    };

    assert_eq!(
        apply_startup_gate(Ok(StartupRuntimeOutcome::Available), apply_on_store).ok(),
        Some(None)
    );

    // Concurrent install active => apply_startup_gate must never overwrite progress,
    // even if a Failed/Err/Cancelled outcome arrives concurrently.
    let active_guard = store.try_begin_install(None).expect("acquire install");
    {
        let mut guard = store.state.lock().unwrap();
        guard.status = "downloading".to_string();
        guard.status_message = Some("Downloading 55%".to_string());
    }
    for outcome in [
        Ok(StartupRuntimeOutcome::Busy),
        Ok(StartupRuntimeOutcome::Failed {
            reason: "offline".to_string(),
        }),
        Err("network error".to_string()),
    ] {
        let res = apply_startup_gate(outcome, apply_on_store)
            .expect("concurrent install returns NoRuntime without error");
        assert_eq!(res, Some(StartOutcome::NoRuntime));
        let guard = store.state.lock().unwrap();
        assert_eq!(guard.status, "downloading");
        assert_eq!(guard.status_message.as_deref(), Some("Downloading 55%"));
    }
    drop(active_guard);

    // Cancelled without active install => idle + preserved cancelled diagnostic.
    let cancelled = apply_startup_gate(
        Ok(StartupRuntimeOutcome::Cancelled {
            reason: "Runtime installation cancelled.".to_string(),
        }),
        apply_on_store,
    )
    .expect("cancelled returns NoRuntime");
    assert_eq!(cancelled, Some(StartOutcome::NoRuntime));
    {
        let guard = store.state.lock().unwrap();
        assert_eq!(guard.status, "idle");
        assert_eq!(guard.source, NO_RUNTIME_INSTALLED_SOURCE);
        assert_eq!(
            guard.last_error.as_deref(),
            Some("Runtime installation cancelled.")
        );
        assert!(guard.progress.is_none());
    }

    // Err with secrets/uppercase URL => sanitized error preserved (never ignored).
    let errored = apply_startup_gate(
        Err("manifest error at HTTPS://user:pw@Host.Invalid/m.json?token=secret password: p1".to_string()),
        apply_on_store,
    )
    .expect("err returns NoRuntime with diagnostic");
    assert_eq!(errored, Some(StartOutcome::NoRuntime));
    let guard = store.state.lock().unwrap();
    assert_eq!(guard.status, "error");
    assert_eq!(guard.source, NO_RUNTIME_INSTALLED_SOURCE);
    let err = guard.last_error.as_deref().expect("sanitized error preserved");
    assert!(err.contains("https://host.invalid/m.json"));
    assert!(!err.contains("user:pw"));
    assert!(!err.contains("token=secret"));
    assert!(!err.contains("p1"));
    assert!(guard.progress.is_none());
}

#[test]
fn non_spawnable_command_preserves_diagnostics_skips_active_install_and_propagates_poison() {
    use super::command_spec::MiniBackendCommandSpec;
    use crate::runtime::profiles::{MiniBackendRuntimeStore, apply_runtime_patch_if_idle};
    use std::path::PathBuf;

    let make_spec = |source: &str, program: &str| MiniBackendCommandSpec {
        program: PathBuf::from(program),
        args: Vec::new(),
        cwd: PathBuf::from("."),
        requested_profile: "nvidia-cuda".to_string(),
        profile: "cpu".to_string(),
        source: source.to_string(),
        install_dir: None,
        version: None,
        use_sidecar: false,
        extra_env: Vec::new(),
    };

    let store = MiniBackendRuntimeStore::default();
    let apply_on_store = |build: RuntimePatchBuilder| {
        apply_runtime_patch_if_idle(&store, build)
            .map(|applied| applied.is_some())
            .map_err(|error| error.to_string())
    };

    // Valid spawnable command => returns None (proceed to spawn).
    let valid_spec = make_spec("downloaded-runtime", "/runtimes/cpu/python");
    assert_eq!(
        handle_non_spawnable_command(&valid_spec, apply_on_store).ok(),
        Some(None)
    );

    // Empty program path even with non-no-runtime source => refused without spawning.
    let empty_program_spec = make_spec("downloaded-runtime", "");
    assert_eq!(
        handle_non_spawnable_command(&empty_program_spec, apply_on_store).ok(),
        Some(Some(StartOutcome::NoRuntime))
    );

    // Active install => leaves downloading progress untouched.
    let active_guard = store.try_begin_install(None).expect("acquire install");
    {
        let mut guard = store.state.lock().unwrap();
        guard.status = "downloading".to_string();
        guard.last_error = None;
    }
    let no_runtime_spec = make_spec(NO_RUNTIME_INSTALLED_SOURCE, "");
    assert_eq!(
        handle_non_spawnable_command(&no_runtime_spec, apply_on_store).ok(),
        Some(Some(StartOutcome::NoRuntime))
    );
    assert_eq!(store.state.lock().unwrap().status, "downloading");
    drop(active_guard);

    // Prior error diagnostic => preserved (never wiped to idle/None).
    {
        let mut guard = store.state.lock().unwrap();
        guard.status = "error".to_string();
        guard.last_error = Some("Failed to read runtime manifest: offline".to_string());
        guard.status_message = Some("Failed to read runtime manifest: offline".to_string());
    }
    assert_eq!(
        handle_non_spawnable_command(&no_runtime_spec, apply_on_store).ok(),
        Some(Some(StartOutcome::NoRuntime))
    );
    {
        let guard = store.state.lock().unwrap();
        assert_eq!(guard.status, "error");
        assert_eq!(guard.source, NO_RUNTIME_INSTALLED_SOURCE);
        assert_eq!(
            guard.last_error.as_deref(),
            Some("Failed to read runtime manifest: offline")
        );
    }

    // Prior cancellation diagnostic => keeps idle status and preserves cancellation notice.
    {
        let mut guard = store.state.lock().unwrap();
        guard.status = "idle".to_string();
        guard.last_error = Some("Runtime installation cancelled.".to_string());
        guard.status_message = Some("Runtime installation cancelled.".to_string());
    }
    assert_eq!(
        handle_non_spawnable_command(&no_runtime_spec, apply_on_store).ok(),
        Some(Some(StartOutcome::NoRuntime))
    );
    {
        let guard = store.state.lock().unwrap();
        assert_eq!(guard.status, "idle");
        assert_eq!(
            guard.last_error.as_deref(),
            Some("Runtime installation cancelled.")
        );
    }

    // Snapshot / lock error must be propagated explicitly (never swallowed with .ok() into idle).
    let poisoned = handle_non_spawnable_command(&no_runtime_spec, |_| {
        Err("runtime state lock poisoned".to_string())
    });
    assert!(poisoned.is_err());
}

#[test]
fn startup_failures_leave_sidecar_store_restart_budget_intact() {
    use std::path::PathBuf;

    use crate::runtime::profiles::{
        MiniBackendRuntimeStore, StartupRuntimeOutcome, apply_runtime_patch_if_idle,
    };
    use crate::sidecar::failure_report::RestartDecision;

    let runtime_store = MiniBackendRuntimeStore::default();
    let sidecar_store = MiniBackendSidecarStore::default();
    let make_spec = |source: &str, program: &str| command_spec::MiniBackendCommandSpec {
        program: PathBuf::from(program),
        args: vec![],
        cwd: PathBuf::from("."),
        use_sidecar: false,
        requested_profile: "auto".to_string(),
        profile: "cpu".to_string(),
        source: source.to_string(),
        install_dir: None,
        version: None,
        extra_env: vec![],
    };

    // Run startup install failure, cancellation, busy, error, and no-runtime command through the
    // real launch sequence wired to the SAME `sidecar_store` restart-budget evaluator.
    let cases = [
        (
            Some(Ok(StartupRuntimeOutcome::Failed {
                reason: "offline".to_string(),
            })),
            make_spec("downloaded-runtime", "python"),
        ),
        (
            Some(Ok(StartupRuntimeOutcome::Cancelled {
                reason: "Runtime installation cancelled.".to_string(),
            })),
            make_spec("downloaded-runtime", "python"),
        ),
        (
            Some(Ok(StartupRuntimeOutcome::Busy)),
            make_spec("downloaded-runtime", "python"),
        ),
        (
            Some(Err("manifest integrity error".to_string())),
            make_spec("downloaded-runtime", "python"),
        ),
        (
            Some(Ok(StartupRuntimeOutcome::Available)),
            make_spec(NO_RUNTIME_INSTALLED_SOURCE, ""),
        ),
    ];

    for (startup_result, spec) in cases {
        let outcome = tauri::async_runtime::block_on(run_start_launch_sequence(
            startup_result,
            &runtime_store,
            |build| {
                apply_runtime_patch_if_idle(&runtime_store, build)
                    .map(|applied| applied.is_some())
                    .map_err(|error| error.to_string())
            },
            || async { Ok(spec) },
            |_| async {
                panic!("startup failure/no-runtime cases must never reach spawn");
                #[allow(unreachable_code)]
                Ok::<_, SpawnStepError>((make_spec("downloaded-runtime", "python"), ()))
            },
            |trigger| sidecar_store.evaluate_restart(1_000, trigger).is_ok(),
        ))
        .expect("startup gate / no-runtime returns Ok(Err(NoRuntime)) without failing");
        assert_eq!(outcome.err(), Some(StartOutcome::NoRuntime));
    }

    // Because `sidecar_store` was wired directly into `run_start_launch_sequence`, its restart
    // budget is still at attempt 0 — the first real sidecar failure starts at attempt 1.
    let first_real = sidecar_store
        .evaluate_restart(2_000, RestartTrigger::HealthTimeout)
        .expect("evaluate real sidecar restart policy");
    assert!(
        matches!(first_real, RestartDecision::Restart { attempt: 1, .. }),
        "startup install failures must not consume sidecar crash budget; got {first_real:?}"
    );

    // Control check: a genuine spawn failure routed through the SAME `run_start_launch_sequence`
    // consumes 1 restart attempt from the coupled `MiniBackendSidecarStore`.
    let control_store = MiniBackendSidecarStore::default();
    let spawn_err = tauri::async_runtime::block_on(run_start_launch_sequence(
        Some(Ok(StartupRuntimeOutcome::Available)),
        &runtime_store,
        |build| {
            apply_runtime_patch_if_idle(&runtime_store, build)
                .map(|applied| applied.is_some())
                .map_err(|error| error.to_string())
        },
        || async { Ok(make_spec("downloaded-runtime", "python")) },
        |_| async { Err::<(_, ()), SpawnStepError>(SpawnStepError::SpawnFailed("os error 2".into())) },
        |trigger| control_store.evaluate_restart(1_000, trigger).is_ok(),
    ))
    .expect_err("real spawn failure must return StartFailure");
    assert!(spawn_err.already_folded);
    let after_spawn_err = control_store
        .evaluate_restart(2_000, RestartTrigger::HealthTimeout)
        .expect("evaluate restart policy after spawn error");
    assert!(
        matches!(after_spawn_err, RestartDecision::Restart { attempt: 2, .. }),
        "genuine spawn failure must consume 1 crash-budget attempt on the coupled store; got {after_spawn_err:?}"
    );
}

#[test]
fn concurrent_install_during_resolve_command_skips_spawn_and_preserves_progress() {
    use std::cell::RefCell;
    use std::path::PathBuf;

    use crate::runtime::profiles::{
        MiniBackendRuntimeStore, StartupRuntimeOutcome, apply_runtime_patch_if_idle,
    };

    let runtime_store = MiniBackendRuntimeStore::default();
    let valid_spec = command_spec::MiniBackendCommandSpec {
        program: PathBuf::from("python"),
        args: vec![],
        cwd: PathBuf::from("."),
        use_sidecar: false,
        requested_profile: "nvidia-cuda".to_string(),
        profile: "cpu".to_string(),
        source: "downloaded-runtime".to_string(),
        install_dir: Some(PathBuf::from("/runtimes/cpu")),
        version: Some("1.0.0".to_string()),
        extra_env: vec![],
    };

    let concurrent_guard = RefCell::new(None);
    let outcome = tauri::async_runtime::block_on(run_start_launch_sequence(
        Some(Ok(StartupRuntimeOutcome::Available)),
        &runtime_store,
        |build| {
            apply_runtime_patch_if_idle(&runtime_store, build)
                .map(|applied| applied.is_some())
                .map_err(|error| error.to_string())
        },
        || async {
            let acquired = runtime_store
                .try_begin_install(None)
                .expect("manual install starts during resolve_command");
            {
                let mut guard = runtime_store.state.lock().unwrap();
                guard.status = "downloading".to_string();
                guard.status_message = Some("Downloading 45%".to_string());
                guard.last_error = Some("retrying part 2".to_string());
            }
            *concurrent_guard.borrow_mut() = Some(acquired);
            Ok(valid_spec.clone())
        },
        |_| async {
            panic!("must not prepare or spawn sidecar after concurrent install starts");
            #[allow(unreachable_code)]
            Ok::<_, SpawnStepError>((valid_spec.clone(), ()))
        },
        |_| panic!("must not fold sidecar failure when skipped for concurrent install"),
    ))
    .expect("concurrent install during resolve_command returns NoRuntime");

    assert_eq!(outcome.err(), Some(StartOutcome::NoRuntime));

    // Also verify the pre-spawn starting patch itself cannot overwrite active install progress.
    let patch = build_starting_runtime_patch(&valid_spec, "cpu", None, None);
    let applied = apply_runtime_patch_if_idle(&runtime_store, move |_| Some(patch))
        .expect("idle check succeeds");
    assert!(applied.is_none());

    let guard = runtime_store.state.lock().unwrap();
    assert_eq!(guard.status, "downloading");
    assert_eq!(guard.status_message.as_deref(), Some("Downloading 45%"));
    assert_eq!(guard.last_error.as_deref(), Some("retrying part 2"));
    drop(guard);
    drop(concurrent_guard);
}

#[test]
fn starting_prior_runtime_preserves_last_error_when_cpu_fallback_is_none() {
    use std::path::PathBuf;

    use crate::runtime::profiles::{MiniBackendRuntimeStore, apply_runtime_patch_if_idle};

    let runtime_store = MiniBackendRuntimeStore::default();
    let prior_spec = command_spec::MiniBackendCommandSpec {
        program: PathBuf::from("python"),
        args: vec![],
        cwd: PathBuf::from("."),
        use_sidecar: false,
        requested_profile: "nvidia-cuda".to_string(),
        profile: "cpu".to_string(),
        source: "downloaded-runtime".to_string(),
        install_dir: Some(PathBuf::from("/runtimes/v1/1.0.0/cpu")),
        version: Some("engine-v1-1.0.0".to_string()),
        extra_env: vec![],
    };

    // Case 1: prior runtime reused after install failure, with cpu_fallback_reason = None.
    {
        let mut guard = runtime_store.state.lock().unwrap();
        guard.status = "ready".to_string();
        guard.active_profile = "cpu".to_string();
        guard.source = "downloaded-runtime".to_string();
        guard.last_error = Some("Failed to read runtime manifest: offline".to_string());
    }
    let private_cache = PathBuf::from("/home/João Silva/.cache/com.koma.studio/koma-runtime-downloads");
    let patch = build_starting_runtime_patch(&prior_spec, "cpu", None, Some(&private_cache));
    assert!(patch.last_error.is_none());
    let updated = apply_runtime_patch_if_idle(&runtime_store, move |_| Some(patch))
        .expect("apply starting patch")
        .expect("patch applied while idle");
    assert_eq!(updated.status, "checking");
    assert_eq!(
        updated.download_cache_dir.as_deref(),
        Some("/home/João Silva/.cache/com.koma.studio/koma-runtime-downloads")
    );
    assert_eq!(
        updated.status_message.as_deref(),
        Some("Starting downloaded runtime.")
    );
    assert_eq!(
        updated.last_error.as_deref(),
        Some("Failed to read runtime manifest: offline")
    );

    // Case 2: prior runtime reused after user cancellation, with cpu_fallback_reason = None.
    {
        let mut guard = runtime_store.state.lock().unwrap();
        guard.last_error = Some("Runtime installation cancelled.".to_string());
    }
    let cancel_patch = build_starting_runtime_patch(&prior_spec, "cpu", None, None);
    let updated_cancel = apply_runtime_patch_if_idle(&runtime_store, move |_| Some(cancel_patch))
        .expect("apply starting patch after cancel")
        .expect("patch applied while idle");
    assert_eq!(
        updated_cancel.last_error.as_deref(),
        Some("Runtime installation cancelled.")
    );

    // Case 3: explicit forced CPU fallback reason DOES update last_error.
    let fallback_patch = build_starting_runtime_patch(
        &prior_spec,
        "cpu",
        Some("Forced CPU fallback after repeated GPU crashes."),
        None,
    );
    let updated_fallback =
        apply_runtime_patch_if_idle(&runtime_store, move |_| Some(fallback_patch))
            .expect("apply fallback patch")
            .expect("patch applied while idle");
    assert_eq!(
        updated_fallback.last_error.as_deref(),
        Some("Forced CPU fallback after repeated GPU crashes.")
    );
}

#[test]
fn sidecar_resource_env_unifies_root_ignores_cwd_when_packaged_and_supports_unicode_nested() {
    use super::command_spec::{resolve_resources_dir_in, resolve_sidecar_resource_env_pairs_in};
    use crate::runtime::layered::overlay::{
        BUNDLED_OVERLAY_ARCHIVE_NAME, BUNDLED_OVERLAY_META_NAME, BundledOverlayLookup,
        ResourceLocations, discover_bundled_overlay_in,
    };

    let temp = tempfile::tempdir().unwrap();
    let cwd = temp.path().join("cwd-conflitante");
    fs::create_dir_all(cwd.join("resources").join("reference_images")).unwrap();
    fs::write(cwd.join("resources").join(BUNDLED_OVERLAY_META_NAME), "{}").unwrap();
    fs::write(cwd.join("resources").join(BUNDLED_OVERLAY_ARCHIVE_NAME), b"cwd").unwrap();

    // Direct, standard, and nested layouts under Unicode resource_dir all resolve to the same root
    // for BOTH overlay discovery and KOMA_APP_RESOURCES_DIR / KOMA_REFERENCE_IMAGES_DIR.
    for (label, segments) in [
        ("direct", &[][..]),
        ("standard", &["resources"][..]),
        ("nested", &["sub", "dir"][..]),
    ] {
        let res_dir = temp.path().join(format!("KŌMA Estúdio {label}")).join("Área de Recursos");
        let pair_dir = segments.iter().fold(res_dir.clone(), |acc, seg| acc.join(seg));
        fs::create_dir_all(pair_dir.join("reference_images")).unwrap();
        fs::write(pair_dir.join(BUNDLED_OVERLAY_META_NAME), "{}").unwrap();
        fs::write(pair_dir.join(BUNDLED_OVERLAY_ARCHIVE_NAME), b"bundle").unwrap();

        let packaged = ResourceLocations {
            resource_dir: Some(res_dir.clone()),
            current_dir: Some(cwd.clone()),
            is_dev: false,
        };
        let BundledOverlayLookup::Found(pair) = discover_bundled_overlay_in(&packaged) else {
            panic!("expected overlay pair in {label}");
        };
        assert_eq!(pair.resources_root, pair_dir);
        assert_eq!(resolve_resources_dir_in(&packaged), Some(pair_dir.clone()));

        let envs = resolve_sidecar_resource_env_pairs_in(&packaged);
        assert_eq!(
            envs,
            vec![
                ("KOMA_APP_RESOURCES_DIR".to_string(), path_to_string(&pair_dir)),
                (
                    "KOMA_REFERENCE_IMAGES_DIR".to_string(),
                    path_to_string(&pair_dir.join("reference_images"))
                ),
            ],
            "sidecar env vars must match overlay root for {label}"
        );
    }

    // Packaged with missing resource_dir MUST NOT fall back to CWD or relative "resources".
    let packaged_missing = ResourceLocations {
        resource_dir: None,
        current_dir: Some(cwd.clone()),
        is_dev: false,
    };
    assert_eq!(resolve_resources_dir_in(&packaged_missing), None);
    assert!(resolve_sidecar_resource_env_pairs_in(&packaged_missing).is_empty());

    // Dev build with no resource_dir MAY fall back to CWD/resources.
    let dev_fallback = ResourceLocations {
        resource_dir: None,
        current_dir: Some(cwd.clone()),
        is_dev: true,
    };
    assert_eq!(resolve_resources_dir_in(&dev_fallback), Some(cwd.join("resources")));
}

#[test]
fn packaged_command_diagnoses_incomplete_layered_pairs_and_honors_validated_legacy_fallback() {
    use super::command_spec::{
        diagnose_incomplete_layered_runtime, resolve_packaged_command_with_diagnostics,
    };
    use crate::runtime::{
        layered::manifest::{
            LayeredStateLedger, engine_install_dir, overlay_install_dir, write_layered_state,
        },
        profiles::ResolvedSelectedRuntimeBinary,
    };

    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();

    // Fresh root without layered-state.json has no incomplete-pair diagnostic.
    assert!(diagnose_incomplete_layered_runtime(root).is_none());

    let state = LayeredStateLedger {
        schema_version: 3,
        active_profile: "cpu".to_string(),
        engine_abi: "v1".to_string(),
        engine_version: "1.2.0".to_string(),
        python_entry: "python/python.exe".to_string(),
        active_overlay_hash: "ov171".to_string(),
        overlay_app_version: "1.7.1".to_string(),
        requirements_sha256: None,
        updated_at: 100,
    };
    write_layered_state(root, &state).unwrap();

    let engine_dir = engine_install_dir(root, "v1", "1.2.0", "cpu").unwrap();
    let python_bin = engine_dir.join("python").join("python.exe");
    let overlay_dir = overlay_install_dir(root, "ov171").unwrap();

    // 1. Engine exists WITHOUT valid overlay -> clear diagnostic surfaces in packaged resolution.
    fs::create_dir_all(python_bin.parent().unwrap()).unwrap();
    fs::write(&python_bin, b"fake-python").unwrap();
    let diag_no_overlay = diagnose_incomplete_layered_runtime(root)
        .expect("engine without overlay must produce diagnostic");
    assert!(diag_no_overlay.contains("engine Python binary exists"));
    assert!(diag_no_overlay.contains("ov171"));
    let err = resolve_packaged_command_with_diagnostics(
        "cpu".into(),
        None,
        || Ok(None),
        Some(diag_no_overlay.clone()),
    )
    .unwrap_err();
    assert!(err.contains("Incomplete layered runtime"));

    // 2. Valid overlay exists WITHOUT engine binary -> clear diagnostic.
    fs::remove_file(&python_bin).unwrap();
    fs::create_dir_all(overlay_dir.join("models/manifests")).unwrap();
    fs::write(overlay_dir.join("app.py"), "# app").unwrap();
    fs::write(overlay_dir.join("overlay-manifest.json"), r#"{"appVersion":"1.7.1"}"#).unwrap();
    fs::write(
        overlay_dir.join("models/manifests/model-assets.json"),
        r#"{"models":{"osd":{"assets":[{"path":"osd.onnx","sha256":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","size":128}]}}}"#,
    )
    .unwrap();
    let diag_no_engine = diagnose_incomplete_layered_runtime(root)
        .expect("overlay without engine must produce diagnostic");
    assert!(diag_no_engine.contains("overlay 'ov171' is present"));
    assert!(diag_no_engine.contains("engine Python binary is missing"));

    // 3. Validated legacy fallback still succeeds even if layered state is incomplete.
    let legacy = resolve_packaged_command_with_diagnostics(
        "cpu".into(),
        None,
        || {
            Ok(Some(ResolvedSelectedRuntimeBinary {
                program: root.join("legacy/mini-backend"),
                profile: "cpu".into(),
            }))
        },
        Some(diag_no_engine),
    )
    .unwrap();
    assert_eq!(legacy.program, root.join("legacy/mini-backend"));

    // 4. Complete pair (engine + valid overlay) clears the diagnostic.
    fs::write(&python_bin, b"fake-python").unwrap();
    assert!(diagnose_incomplete_layered_runtime(root).is_none());
}

#[test]
fn sidecar_env_omits_symlinked_reference_images_for_valid_pair_and_fallback() {
    use super::command_spec::resolve_sidecar_resource_env_pairs_in;
    use crate::runtime::layered::overlay::{
        BUNDLED_OVERLAY_ARCHIVE_NAME, BUNDLED_OVERLAY_META_NAME, REFERENCE_IMAGES_DIR_NAME,
        ResourceLocations, validate_reference_images_dir,
    };

    let temp = tempfile::tempdir().unwrap();
    let outside_refs = temp.path().join("outside-refs");
    fs::create_dir_all(&outside_refs).unwrap();

    let link_dir = |link: &Path, target: &Path| {
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, link).unwrap();
        #[cfg(windows)]
        std::os::windows::fs::symlink_dir(target, link).unwrap();
    };

    // (a) Valid overlay pair + external symlink `reference_images` -> KOMA_REFERENCE_IMAGES_DIR omitted.
    let res_pair = temp.path().join("bundle-pair");
    let pair_dir = res_pair.join("resources");
    fs::create_dir_all(&pair_dir).unwrap();
    fs::write(pair_dir.join(BUNDLED_OVERLAY_META_NAME), "{}").unwrap();
    fs::write(pair_dir.join(BUNDLED_OVERLAY_ARCHIVE_NAME), b"bundle").unwrap();
    link_dir(&pair_dir.join(REFERENCE_IMAGES_DIR_NAME), &outside_refs);

    let loc_pair = ResourceLocations {
        resource_dir: Some(res_pair),
        current_dir: None,
        is_dev: false,
    };
    assert!(validate_reference_images_dir(&pair_dir).is_err());
    let envs_pair = resolve_sidecar_resource_env_pairs_in(&loc_pair);
    assert_eq!(
        envs_pair,
        vec![("KOMA_APP_RESOURCES_DIR".to_string(), path_to_string(&pair_dir))],
        "valid pair path must never export symlinked KOMA_REFERENCE_IMAGES_DIR"
    );

    // (b) Fallback `candidates.first()` (no overlay pair) + external symlink `reference_images` -> omitted.
    let res_fb = temp.path().join("bundle-fallback");
    let fb_dir = res_fb.join("resources");
    fs::create_dir_all(&fb_dir).unwrap();
    link_dir(&fb_dir.join(REFERENCE_IMAGES_DIR_NAME), &outside_refs);

    let loc_fb = ResourceLocations {
        resource_dir: Some(res_fb),
        current_dir: None,
        is_dev: false,
    };
    assert!(validate_reference_images_dir(&fb_dir).is_err());
    let envs_fb = resolve_sidecar_resource_env_pairs_in(&loc_fb);
    assert_eq!(
        envs_fb,
        vec![("KOMA_APP_RESOURCES_DIR".to_string(), path_to_string(&fb_dir))],
        "candidates.first() fallback must never export symlinked KOMA_REFERENCE_IMAGES_DIR"
    );
}

#[test]
fn stop_and_timeout_on_dev_reuse_generation_leave_unmanaged_service_untouched() {
    let store = MiniBackendSidecarStore::default();
    let gen1 = begin_dev_reuse_generation(&store).expect("dev reuse generation");
    store
        .set_active_local_api_url(Some("http://127.0.0.1:8001".to_string()))
        .expect("set dev url");
    assert!(!store.has_child().expect("has_child"));

    stop_managed_sidecar_store(&store).expect("stop dev reuse store");
    assert!(!store.is_current_generation(gen1));
    assert!(store.active_local_api_url().is_none());
    assert!(store.session_secret().is_none());
    assert!(!store.has_child().expect("still unmanaged"));

    let gen2 = begin_dev_reuse_generation(&store).expect("second dev reuse");
    terminate_unhealthy_child(&store);
    assert!(!store.is_current_generation(gen2));
    assert!(!store.has_child().expect("timeout keeps unmanaged service untouched"));
}
