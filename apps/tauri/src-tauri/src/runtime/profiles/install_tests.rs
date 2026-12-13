use base64::{Engine as _, engine::general_purpose};
use sha2::{Digest, Sha512};

use super::*;

#[test]
fn install_result_populates_fields_consistently() {
    let blocked = install_result(false, "nvidia-cuda", "runtime_manual_install_dev_only_unavailable");
    assert!(!blocked.ok);
    assert_eq!(blocked.profile, "nvidia-cuda");
    assert_eq!(
        blocked.reason.as_deref(),
        Some("runtime_manual_install_dev_only_unavailable")
    );
}

#[test]
fn validated_manifest_publishes_only_its_own_profiles() {
    let raw = include_str!("fixtures/mini-backend-manifest-v2.golden.json");
    let mut manifest: MiniBackendRuntimeArtifactManifest = serde_json::from_str(raw).unwrap();
    for record in manifest.profiles.values_mut() {
        for part in &mut record.parts {
            part.sha512 = general_purpose::STANDARD.encode([0xab_u8; 64]);
        }
    }
    ensure_manifest_schema_v2(&manifest).unwrap();
    let manifest = ValidatedManifest::Legacy {
        url: "https://example.com/mini-backend-latest-win32-x64.json".to_string(),
        manifest,
    };

    assert_eq!(
        manifest.published_profiles(),
        HashSet::from(["cpu".to_string(), "nvidia-cuda".to_string()])
    );
}

#[test]
fn validate_manifest_relative_path_rejects_traversal_and_absolute_paths() {
    assert!(validate_manifest_relative_path("1.4.0").is_ok());
    assert!(validate_manifest_relative_path("koma-mini-backend.exe").is_ok());

    assert!(validate_manifest_relative_path("").is_err());
    assert!(validate_manifest_relative_path("../escape").is_err());
    assert!(validate_manifest_relative_path("nested/file").is_err());
    assert!(validate_manifest_relative_path("/etc/passwd").is_err());
    assert!(validate_manifest_relative_path("C:\\Windows\\System32").is_err());
}

#[test]
fn ensure_runtime_archive_url_allows_trusted_https_and_rejects_http() {
    let manifest_url = "https://github.com/klaus-2/koma-studio/releases/download/v1.4.0/manifest.json";
    let valid_part = "https://github.com/klaus-2/koma-studio/releases/download/v1.4.0/runtime-part1.tar.zst";
    assert!(ensure_runtime_archive_url(manifest_url, valid_part).is_ok());

    let insecure_part = "http://github.com/klaus-2/koma-studio/releases/download/v1.4.0/runtime-part1.tar.zst";
    assert!(ensure_runtime_archive_url(manifest_url, insecure_part).is_err());
}

#[test]
fn sha512_base64_file_matches_known_digest_and_errors_on_missing() {
    let dir = tempfile::tempdir().expect("create tempdir");
    let file_path = dir.path().join("part.bin");
    let payload = b"koma-runtime-part-fixture";
    fs::write(&file_path, payload).expect("write fixture");

    let expected = general_purpose::STANDARD.encode(Sha512::digest(payload));
    assert_eq!(sha512_base64_file(&file_path).unwrap(), expected);

    let missing = dir.path().join("does-not-exist.bin");
    assert!(sha512_base64_file(&missing).is_err());
}

#[test]
fn resolve_spawnable_runtime_binary_requires_binary_and_launch_manifest() {
    let dir = tempfile::tempdir().expect("create tempdir");
    let entry_rel = "koma-mini-backend";
    let entry_path = dir.path().join(entry_rel);

    assert!(resolve_spawnable_runtime_binary(dir.path(), "cpu", entry_rel).is_none());

    fs::write(&entry_path, b"stub-binary").expect("write stub binary");
    // Missing launch-manifest.json => not spawnable.
    assert!(resolve_spawnable_runtime_binary(dir.path(), "cpu", entry_rel).is_none());

    fs::write(
        dir.path().join("launch-manifest.json"),
        r#"{"defaultProfile":"cpu"}"#,
    )
    .expect("write launch manifest");
    assert_eq!(
        resolve_spawnable_runtime_binary(dir.path(), "cpu", entry_rel),
        Some(entry_path)
    );
    assert!(resolve_spawnable_runtime_binary(dir.path(), "nvidia-cuda", entry_rel).is_none());
}

#[test]
fn is_retryable_status_distinguishes_transient_from_terminal_http_codes() {
    for code in [408, 429, 500, 502, 503, 504] {
        assert!(is_retryable_status(code), "expected {code} to be retryable");
    }
    for code in [200, 301, 400, 401, 403, 404] {
        assert!(!is_retryable_status(code), "expected {code} not to be retryable");
    }
}

#[test]
fn normalize_profile_override_rejects_unknown_and_blank_inputs() {
    assert_eq!(normalize_profile_override(Some("  cpu  ".to_string())), "cpu");
    assert_eq!(normalize_profile_override(Some("".to_string())), "auto");
    assert_eq!(normalize_profile_override(Some("unknown-gpu".to_string())), "auto");
    assert_eq!(normalize_profile_override(None), "auto");
}

#[test]
fn sanitize_install_error_message_strips_secrets_queries_and_newlines() {
    let raw = "Failed to fetch HTTPS://user:secret@Updates.Example.COM/manifest.json?token=abc123#frag\n\
               HTTP://CDN.EXAMPLE/part.tar.zst?sig=topsecret \
               Authorization: Bearer super_secret_jwt \
               password: segredo password:segredo2 \
               token = segredo_tok token=inline_tok \
               secret = top_secret key: my_key_123 credential: cred_val \
               at C:\\Users\\Alice\\AppData\\Local\\koma\\key.pem \
               and /Users/alice/.koma/secret.json \
               and /home/alice/.config/koma/state.json \
               and file:///Users/alice/local.json";
    let sanitized = sanitize_install_error_message(raw);
    assert!(!sanitized.contains('\n'));
    for leaked in [
        "user:secret",
        "token=abc123",
        "#frag",
        "sig=topsecret",
        "super_secret_jwt",
        "segredo",
        "segredo2",
        "segredo_tok",
        "inline_tok",
        "top_secret",
        "my_key_123",
        "cred_val",
        "Alice",
        "alice",
        "key.pem",
        "secret.json",
        "state.json",
        "local.json",
    ] {
        assert!(
            !sanitized.contains(leaked),
            "sanitized message leaked {leaked:?}: {sanitized}"
        );
    }

    // Verify individual cases clearly (avoiding truncation masking later tokens).
    assert_eq!(
        sanitize_install_error_message("password: segredo token = segredo2"),
        "password: [redacted] token = [redacted]"
    );
    assert_eq!(
        sanitize_install_error_message("secret: s1 key = k1 credential: c1 Authorization: Bearer jwt1"),
        "secret: [redacted] key = [redacted] credential: [redacted] Authorization: [redacted]"
    );
    assert_eq!(
        sanitize_install_error_message("Authorization:Bearer segredo"),
        "Authorization: [redacted]"
    );
    assert_eq!(
        sanitize_install_error_message("failed auth Authorization: Bearer tok1 tok2\nnetwork timeout"),
        "failed auth Authorization: [redacted] network timeout"
    );
    assert_eq!(
        sanitize_install_error_message("HTTPS://U:P@Host.Example/a.json?token=1#x HTTP://H.EX/b?k=2"),
        "https://host.example/a.json http://h.ex/b"
    );
    assert_eq!(
        sanitize_install_error_message(
            "failed at C:\\Users\\Alice\\secret.json and /home/bob/key.pem and file:///Users/bob/x"
        ),
        "failed at [local-path] and [local-path] and [local-path]"
    );
    let spaced_win = sanitize_install_error_message(
        "failed reading C:\\Users\\João Silva\\privado\\arquivo (os error 5)",
    );
    assert_eq!(spaced_win, "failed reading [local-path] (os error 5)");
    for leaked in ["João", "Silva", "privado", "arquivo"] {
        assert!(!spaced_win.contains(leaked), "leaked {leaked:?}: {spaced_win}");
    }
    assert_eq!(
        sanitize_install_error_message(
            "\"/Users/Maria Clara/Library/Application Support/koma/secret.json\""
        ),
        "\"[local-path]\""
    );
    assert_eq!(
        sanitize_install_error_message(
            "failed at C:\\Program Files (x86)\\koma\\key.pem (os error 5)"
        ),
        "failed at [local-path] (os error 5)"
    );
    assert_eq!(
        sanitize_install_error_message("   \n\t  "),
        "Runtime installation failed."
    );

    let overlong = "a".repeat(300);
    let truncated = sanitize_install_error_message(&overlong);
    assert!(truncated.len() <= 240);
    assert!(truncated.ends_with("..."));
}

#[test]
fn apply_runtime_patch_if_idle_is_atomic_against_active_install() {
    let store = MiniBackendRuntimeStore::default();
    let active_guard = store.try_begin_install(None).expect("acquire active install");
    {
        let mut guard = store.state.lock().unwrap();
        guard.status = "downloading".to_string();
        guard.progress = Some(types::MiniBackendRuntimeProgress {
            transferred_bytes: 600,
            total_bytes: 1000,
            percent: 60.0,
            speed_bytes_per_second: 120.0,
        });
    }

    // While an install is active, build_patch must never run and progress must remain intact.
    let skipped = apply_runtime_patch_if_idle(&store, |_| {
        panic!("build_patch must not execute while installing is true");
    })
    .expect("idle check succeeds");
    assert!(skipped.is_none());
    {
        let guard = store.state.lock().unwrap();
        assert_eq!(guard.status, "downloading");
        assert_eq!(guard.progress.as_ref().map(|p| p.percent), Some(60.0));
    }

    drop(active_guard);

    let applied = apply_runtime_patch_if_idle(&store, |current| {
        assert_eq!(current.status, "downloading");
        Some(MiniBackendRuntimePatch {
            status: Some("ready".to_string()),
            last_error: Some(None),
            progress: Some(None),
            ..Default::default()
        })
    })
    .expect("patch applies once idle")
    .expect("snapshot returned");
    assert_eq!(applied.status, "ready");
    assert!(applied.progress.is_none());
}

#[test]
fn abort_patch_preserves_sanitized_reason_without_prior_runtime() {
    let mut state = MiniBackendRuntimeStore::default()
        .state
        .lock()
        .unwrap()
        .clone();
    state.status = "downloading".to_string();
    state.progress = Some(types::MiniBackendRuntimeProgress {
        transferred_bytes: 50,
        total_bytes: 100,
        percent: 50.0,
        speed_bytes_per_second: 10.0,
    });
    state.attempt = 2;
    state.max_attempts = 3;

    let patch = build_install_abort_patch(
        InstallAbortKind::Failed,
        Some("nvidia-cuda"),
        "offline: dns error for https://cdn.example/manifest.json?sig=secret",
        None,
    );
    apply_patch(&mut state, patch);

    assert_eq!(state.status, "error");
    assert_eq!(state.source, "no-runtime-installed");
    assert_eq!(state.requested_profile, "nvidia-cuda");
    assert_eq!(state.active_profile, "cpu");
    assert!(state.progress.is_none());
    assert_eq!(state.attempt, 0);
    assert_eq!(state.max_attempts, 0);
    let err = state.last_error.as_deref().expect("last_error preserved");
    assert!(err.contains("https://cdn.example/manifest.json"));
    assert!(!err.contains("sig=secret"));
    assert_eq!(state.status_message.as_deref(), Some(err));
}

#[test]
fn abort_patch_keeps_prior_valid_runtime_usable_on_failure_and_cancellation() {
    let prior = PriorValidRuntime {
        active_profile: "cpu".to_string(),
        source: "downloaded-runtime".to_string(),
        install_dir: Some("/runtimes/v1/1.0.0/cpu".to_string()),
        version: Some("engine-v1-1.0.0".to_string()),
    };

    let mut failed_state = MiniBackendRuntimeStore::default()
        .state
        .lock()
        .unwrap()
        .clone();
    apply_patch(
        &mut failed_state,
        build_install_abort_patch(
            InstallAbortKind::Failed,
            Some("nvidia-cuda"),
            "invalid manifest schema",
            Some(&prior),
        ),
    );
    assert_eq!(failed_state.status, "ready");
    assert_eq!(failed_state.active_profile, "cpu");
    assert_eq!(failed_state.source, "downloaded-runtime");
    assert_eq!(
        failed_state.install_dir.as_deref(),
        Some("/runtimes/v1/1.0.0/cpu")
    );
    assert_eq!(failed_state.version.as_deref(), Some("engine-v1-1.0.0"));
    assert_eq!(
        failed_state.last_error.as_deref(),
        Some("invalid manifest schema")
    );
    assert!(failed_state.progress.is_none());

    let mut cancelled_no_prior = MiniBackendRuntimeStore::default()
        .state
        .lock()
        .unwrap()
        .clone();
    apply_patch(
        &mut cancelled_no_prior,
        build_install_abort_patch(
            InstallAbortKind::Cancelled,
            Some("nvidia-cuda"),
            RUNTIME_INSTALL_CANCELLED_MESSAGE,
            None,
        ),
    );
    assert_eq!(cancelled_no_prior.status, "idle");
    assert_eq!(cancelled_no_prior.source, "no-runtime-installed");
    assert_eq!(
        cancelled_no_prior.last_error.as_deref(),
        Some(RUNTIME_INSTALL_CANCELLED_MESSAGE)
    );
    assert!(cancelled_no_prior.progress.is_none());

    let mut cancelled_with_prior = MiniBackendRuntimeStore::default()
        .state
        .lock()
        .unwrap()
        .clone();
    apply_patch(
        &mut cancelled_with_prior,
        build_install_abort_patch(
            InstallAbortKind::Cancelled,
            Some("nvidia-cuda"),
            RUNTIME_INSTALL_CANCELLED_MESSAGE,
            Some(&prior),
        ),
    );
    assert_eq!(cancelled_with_prior.status, "ready");
    assert_eq!(cancelled_with_prior.active_profile, "cpu");
    assert_eq!(cancelled_with_prior.source, "downloaded-runtime");
    assert_eq!(
        cancelled_with_prior.last_error.as_deref(),
        Some(RUNTIME_INSTALL_CANCELLED_MESSAGE)
    );
}

#[test]
fn startup_flow_returns_busy_without_overwriting_concurrent_progress() {
    let store = MiniBackendRuntimeStore::default();
    let _active_install = store.try_begin_install(None).expect("acquire active install");
    {
        let mut guard = store.state.lock().unwrap();
        guard.status = "downloading".to_string();
        guard.status_message = Some("Downloading nvidia-cuda part 1".to_string());
        guard.progress = Some(types::MiniBackendRuntimeProgress {
            transferred_bytes: 420,
            total_bytes: 1000,
            percent: 42.0,
            speed_bytes_per_second: 100.0,
        });
    }

    let outcome = tauri::async_runtime::block_on(run_startup_install_flow(
        &store,
        || async { panic!("must not probe active runtime while another install is running") },
        || async { Ok::<Option<()>, RuntimeError>(None) },
        |_| (None, false),
        |_, _| async { Ok(false) },
        || PriorRuntimeProbe {
            runtime: None,
            error_context: None,
        },
        |_| panic!("busy startup must never patch concurrent install state"),
    ))
    .expect("busy startup outcome");

    assert_eq!(outcome, StartupRuntimeOutcome::Busy);
    let guard = store.state.lock().unwrap();
    assert_eq!(guard.status, "downloading");
    assert_eq!(
        guard.progress.as_ref().map(|progress| progress.percent),
        Some(42.0)
    );
}

#[test]
fn startup_flow_returns_busy_when_install_starts_during_layered_check() {
    let store = MiniBackendRuntimeStore::default();
    {
        let mut guard = store.state.lock().unwrap();
        guard.last_error = Some("stale prior error".to_string());
    }

    let concurrent_guard = std::cell::RefCell::new(None);
    let outcome = tauri::async_runtime::block_on(run_startup_install_flow(
        &store,
        || async {
            // Simulate a manual install starting while `check_active_layered().await` is in flight.
            let acquired = store
                .try_begin_install(None)
                .expect("manual install acquires session during layered check");
            {
                let mut guard = store.state.lock().unwrap();
                guard.status = "downloading".to_string();
                guard.attempt = 2;
                guard.max_attempts = 3;
                guard.last_error = Some("retrying download".to_string());
                guard.progress = Some(types::MiniBackendRuntimeProgress {
                    transferred_bytes: 300,
                    total_bytes: 1000,
                    percent: 30.0,
                    speed_bytes_per_second: 50.0,
                });
            }
            *concurrent_guard.borrow_mut() = Some(acquired);
            Ok(true)
        },
        || async { panic!("must not fetch manifest after layered check returned true") },
        |_: &()| (None, false),
        |_, _| async { Ok(false) },
        || PriorRuntimeProbe {
            runtime: None,
            error_context: None,
        },
        |_| panic!("must not clear errors or overwrite progress of concurrent install"),
    ))
    .expect("concurrent install during layered check returns Busy");

    assert_eq!(outcome, StartupRuntimeOutcome::Busy);
    let guard = store.state.lock().unwrap();
    assert_eq!(guard.status, "downloading");
    assert_eq!(guard.attempt, 2);
    assert_eq!(guard.max_attempts, 3);
    assert_eq!(guard.last_error.as_deref(), Some("retrying download"));
    assert_eq!(
        guard.progress.as_ref().map(|progress| progress.percent),
        Some(30.0)
    );
    drop(guard);
    drop(concurrent_guard);
}

#[test]
fn startup_flow_preserves_sanitized_err_allows_retry_and_clears_error_on_success() {
    let store = MiniBackendRuntimeStore::default();

    let first = tauri::async_runtime::block_on(run_startup_install_flow(
        &store,
        || async { Ok(false) },
        || async {
            Err::<Option<()>, RuntimeError>(RuntimeError::Integrity(
                "manifest signature invalid for HTTPS://user:pw@cdn.example/m.json?token=secret"
                    .to_string(),
            ))
        },
        |_| (None, false),
        |_, _| async { Ok(false) },
        || PriorRuntimeProbe {
            runtime: None,
            error_context: None,
        },
        |patch| {
            let mut guard = store.state.lock().unwrap();
            apply_patch(&mut guard, patch);
            Ok(())
        },
    ))
    .expect("failed startup should return structured outcome");

    match first {
        StartupRuntimeOutcome::Failed { reason } => {
            assert!(reason.contains("https://cdn.example/m.json"));
            assert!(!reason.contains("user:pw"));
            assert!(!reason.contains("token=secret"));
        }
        other => panic!("expected Failed outcome, got {other:?}"),
    }
    assert!(!is_runtime_install_in_progress(&store));
    {
        let guard = store.state.lock().unwrap();
        assert_eq!(guard.status, "error");
        assert_eq!(guard.source, "no-runtime-installed");
        assert!(guard.last_error.is_some());
        assert!(guard.progress.is_none());
    }

    // Immediate retry succeeds; mock install_profile does NOT clear last_error itself,
    // verifying that run_startup_install_flow clears stale errors upon success.
    let second = tauri::async_runtime::block_on(run_startup_install_flow(
        &store,
        || async { Ok(false) },
        || async { Ok::<Option<()>, RuntimeError>(Some(())) },
        |_| (Some("cpu".to_string()), true),
        |_, _| async { Ok(true) },
        || PriorRuntimeProbe {
            runtime: None,
            error_context: None,
        },
        |patch| {
            let mut guard = store.state.lock().unwrap();
            apply_patch(&mut guard, patch);
            Ok(())
        },
    ))
    .expect("retry succeeds");

    assert_eq!(second, StartupRuntimeOutcome::Available);
    let guard = store.state.lock().unwrap();
    assert_eq!(guard.last_error, None);
    assert!(guard.progress.is_none());
}

#[test]
fn startup_flow_falls_back_to_legacy_and_preserves_context_when_layered_check_errors() {
    let store = MiniBackendRuntimeStore::default();
    let legacy = PriorValidRuntime {
        active_profile: "cpu".to_string(),
        source: "downloaded-runtime".to_string(),
        install_dir: Some("/runtimes/legacy/cpu".to_string()),
        version: Some("1.3.0".to_string()),
    };

    // Even if check_active_layered returns Err, startup must NOT abort before checking legacy.
    let with_legacy = tauri::async_runtime::block_on(run_startup_install_flow(
        &store,
        || async {
            Err(RuntimeError::Integrity(
                "corrupt ledger at /Users/alice/layered-state.json".to_string(),
            ))
        },
        || async { Ok::<Option<()>, RuntimeError>(None) },
        |_| (None, false),
        |_, _| async { Ok(false) },
        || PriorRuntimeProbe {
            runtime: Some(legacy.clone()),
            error_context: Some("layered runtime check failed: corrupt ledger".to_string()),
        },
        |patch| {
            let mut guard = store.state.lock().unwrap();
            apply_patch(&mut guard, patch);
            Ok(())
        },
    ))
    .expect("legacy fallback should remain available");

    assert_eq!(with_legacy, StartupRuntimeOutcome::Available);
    {
        let guard = store.state.lock().unwrap();
        assert_eq!(guard.status, "ready");
        assert_eq!(guard.active_profile, "cpu");
        assert_eq!(guard.install_dir.as_deref(), Some("/runtimes/legacy/cpu"));
        let err = guard.last_error.as_deref().expect("error context recorded");
        assert!(err.contains("Failed to inspect installed layered runtime"));
        assert!(!err.contains("alice"));
        assert!(err.contains("[local-path]"));
    }

    // When neither layered nor legacy is valid, both resolution errors are preserved in Failed.
    let store_no_legacy = MiniBackendRuntimeStore::default();
    let no_legacy = tauri::async_runtime::block_on(run_startup_install_flow(
        &store_no_legacy,
        || async { Err(RuntimeError::Message("corrupt layered ledger".to_string())) },
        || async { Ok::<Option<()>, RuntimeError>(None) },
        |_| (None, false),
        |_, _| async { Ok(false) },
        || PriorRuntimeProbe {
            runtime: None,
            error_context: Some("legacy runtime check failed: bad selection json".to_string()),
        },
        |patch| {
            let mut guard = store_no_legacy.state.lock().unwrap();
            apply_patch(&mut guard, patch);
            Ok(())
        },
    ))
    .expect("returns structured Failed outcome");

    match no_legacy {
        StartupRuntimeOutcome::Failed { reason } => {
            assert!(reason.contains("corrupt layered ledger"));
            assert!(reason.contains("legacy runtime check failed: bad selection json"));
        }
        other => panic!("expected Failed outcome, got {other:?}"),
    }
}

#[test]
fn startup_flow_respects_cancellation_before_cpu_fallback() {
    let store = MiniBackendRuntimeStore::default();
    let attempted = std::sync::Mutex::new(Vec::<String>::new());

    let outcome = tauri::async_runtime::block_on(run_startup_install_flow(
        &store,
        || async { Ok(false) },
        || async { Ok::<Option<()>, RuntimeError>(Some(())) },
        |_| (Some("nvidia-cuda".to_string()), true),
        |_, profile| {
            attempted.lock().unwrap().push(profile.to_string());
            let cancelled = store.request_cancel();
            async move {
                assert!(cancelled, "cancel must succeed while install guard is held");
                Ok(false)
            }
        },
        || PriorRuntimeProbe {
            runtime: None,
            error_context: None,
        },
        |patch| {
            let mut guard = store.state.lock().unwrap();
            apply_patch(&mut guard, patch);
            Ok(())
        },
    ))
    .expect("cancelled startup outcome");

    assert_eq!(
        *attempted.lock().unwrap(),
        vec!["nvidia-cuda".to_string()],
        "CPU fallback must NOT run after user cancels primary profile install"
    );
    assert_eq!(
        outcome,
        StartupRuntimeOutcome::Cancelled {
            reason: RUNTIME_INSTALL_CANCELLED_MESSAGE.to_string()
        }
    );
    let guard = store.state.lock().unwrap();
    assert_eq!(guard.status, "idle");
    assert_eq!(guard.source, "no-runtime-installed");
    assert_eq!(
        guard.last_error.as_deref(),
        Some(RUNTIME_INSTALL_CANCELLED_MESSAGE)
    );
    assert!(guard.progress.is_none());
}

#[test]
fn startup_flow_preserves_prior_valid_runtime_when_new_install_fails() {
    let store = MiniBackendRuntimeStore::default();
    let prior = PriorValidRuntime {
        active_profile: "cpu".to_string(),
        source: "downloaded-runtime".to_string(),
        install_dir: Some("/runtimes/legacy/cpu".to_string()),
        version: Some("1.3.0".to_string()),
    };

    let outcome = tauri::async_runtime::block_on(run_startup_install_flow(
        &store,
        || async { Ok(false) },
        || async {
            let mut guard = store.state.lock().unwrap();
            guard.last_error = Some("Failed to read runtime manifest: offline".to_string());
            Ok::<Option<()>, RuntimeError>(None)
        },
        |_| (None, false),
        |_, _| async { Ok(false) },
        || PriorRuntimeProbe {
            runtime: Some(prior.clone()),
            error_context: None,
        },
        |patch| {
            let mut guard = store.state.lock().unwrap();
            apply_patch(&mut guard, patch);
            Ok(())
        },
    ))
    .expect("prior valid runtime stays available");

    assert_eq!(outcome, StartupRuntimeOutcome::Available);
    let guard = store.state.lock().unwrap();
    assert_eq!(guard.status, "ready");
    assert_eq!(guard.active_profile, "cpu");
    assert_eq!(guard.source, "downloaded-runtime");
    assert_eq!(guard.install_dir.as_deref(), Some("/runtimes/legacy/cpu"));
    assert_eq!(
        guard.last_error.as_deref(),
        Some("Failed to read runtime manifest: offline")
    );
    assert!(guard.progress.is_none());
}
