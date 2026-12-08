use super::*;

fn initial() -> UpdaterState {
    UpdaterState::initial("1.3.1".to_owned())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GoldenScenario {
    name: String,
    initial_version: String,
    channel: String,
    #[serde(default)]
    pre_transitions: Vec<UpdaterTransition>,
    transition: UpdaterTransition,
    expected_state: UpdaterState,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct GoldenFixture {
    scenarios: Vec<GoldenScenario>,
}

#[test]
fn initial_state_carries_safe_defaults() {
    let state = initial();
    assert_eq!(state.status, UpdaterStatusValue::Idle);
    assert_eq!(state.current_version, "1.3.1");
    assert_eq!(state.channel, "stable");
    assert_eq!(state.provider, "github");
    assert!(state.auto_install_on_quit);
    assert!(!state.allow_prerelease);
    assert_eq!(state.progress, None);
    assert_eq!(state.blocking_reason, None);
}

#[test]
fn golden_fixture_pins_reducer_parity_with_the_electron_shell() {
    let raw = include_str!(
        "../../../../../../apps/electron/scripts/fixtures/updater-transitions.golden.json"
    );
    let golden: GoldenFixture = serde_json::from_str(raw).expect("parse golden fixture");
    assert!(
        !golden.scenarios.is_empty(),
        "the fixture carries scenarios"
    );

    for scenario in &golden.scenarios {
        let mut state = UpdaterState::initial(scenario.initial_version.clone());
        for transition in &scenario.pre_transitions {
            state.apply(transition, &scenario.channel);
        }
        state.apply(&scenario.transition, &scenario.channel);
        assert_eq!(
            state, scenario.expected_state,
            "scenario: {}",
            scenario.name
        );
    }
}

#[test]
fn status_serializes_with_kebab_case_values() {
    let state = initial();
    let json = serde_json::to_value(&state).expect("serialize");
    assert_eq!(json["status"], "idle");

    let mut unavailable = initial();
    unavailable.apply(&UpdaterTransition::NotAvailable { checked_at: 0 }, "stable");
    let json = serde_json::to_value(&unavailable).expect("serialize");
    assert_eq!(json["status"], "not-available");
    assert_eq!(json["currentVersion"], "1.3.1");
    assert_eq!(json["autoInstallOnQuit"], true);
    assert_eq!(json["blockingReason"], serde_json::Value::Null);
}

#[test]
fn transitions_serialize_with_the_golden_wire_tags() {
    let json = serde_json::to_value(UpdaterTransition::Checking).expect("serialize");
    assert_eq!(json["type"], "checking");

    let json =
        serde_json::to_value(UpdaterTransition::NotAvailable { checked_at: 1 }).expect("serialize");
    assert_eq!(json["type"], "not-available");

    let json = serde_json::to_value(UpdaterTransition::Failed {
        message: "x".into(),
    })
    .expect("serialize");
    assert_eq!(json["type"], "error");
    assert_eq!(json["message"], "x");
}

#[test]
fn channel_parsing_is_strict() {
    assert_eq!(parse_channel("stable"), Ok("stable"));
    assert_eq!(parse_channel("beta"), Ok("beta"));
    assert!(parse_channel("canary").is_err());
    assert!(parse_channel("").is_err());
}

#[test]
fn beta_channel_overrides_the_feed_and_stable_keeps_the_configured_endpoint() {
    let feed = updater_feed_override("beta").expect("beta feed parses");
    assert_eq!(
        feed.as_ref().map(url::Url::as_str),
        Some("https://github.com/klaus-2/koma-studio/releases/download/beta/latest.json")
    );
    assert_eq!(
        updater_feed_override("stable").expect("stable parses"),
        None
    );
    assert_eq!(
        updater_feed_override("canary").expect("unknown parses"),
        None
    );
    for channel in ["stable", "beta"] {
        let parsed = parse_channel(channel).expect("channel accepted by parse_channel");
        let overrides = updater_feed_override(parsed)
            .expect("override parses")
            .is_some();
        assert_eq!(
            overrides,
            channel == "beta",
            "channel {channel} must resolve to the beta feed iff it is beta"
        );
    }
}

#[test]
fn progress_percent_handles_unknown_and_zero_totals() {
    assert_eq!(progress_percent(50, Some(100)), 50.0);
    assert_eq!(progress_percent(150, Some(100)), 100.0);
    assert_eq!(progress_percent(50, None), 0.0);
    assert_eq!(progress_percent(50, Some(0)), 0.0);
}

#[test]
fn support_gate_matches_desktop_updater_policy() {
    assert!(
        !is_supported_runtime(true, true),
        "dev builds are never supported"
    );
    assert!(
        !is_supported_runtime(false, false),
        "unsupported OS stays disabled"
    );
    assert!(is_supported_runtime(false, true));
}

#[test]
fn progress_throttle_requires_an_interval() {
    let mut session = UpdaterSession::new("1.3.1".to_owned());
    assert!(session.should_emit_progress(), "first chunk always emits");
    assert!(
        !session.should_emit_progress(),
        "immediate second chunk is throttled"
    );
}

fn sample_manifest(version: &str, channel: &str) -> KomaReleaseManifest {
    KomaReleaseManifest {
        schema_version: 1,
        version: version.to_owned(),
        channel: channel.to_owned(),
        pub_date: "2026-01-01T00:00:00Z".to_owned(),
        release_notes: None,
        mandatory: false,
        native_abi_version: 1,
        min_native_version: "1.0.0".to_owned(),
        ui_bundle: None,
        backend_overlay: None,
        native_deltas: HashMap::new(),
    }
}

#[test]
fn not_modified_restores_only_the_requested_channel_manifest() {
    let mut session = UpdaterSession::new("1.0.0".to_owned());
    let stable = sample_manifest("1.4.0", "stable");
    let beta = sample_manifest("1.5.0-beta.1", "beta");

    session.store_channel_manifest(
        "stable",
        Some("etag-stable".to_owned()),
        "https://example.com/stable.json".to_owned(),
        stable,
    );
    session.store_channel_manifest(
        "beta",
        Some("etag-beta".to_owned()),
        "https://example.com/beta.json".to_owned(),
        beta,
    );
    assert_eq!(
        session.pending_manifest.as_ref().map(|manifest| manifest.version.as_str()),
        Some("1.5.0-beta.1"),
        "the latest found channel becomes pending"
    );

    assert!(session.restore_cached_manifest("stable"));
    assert_eq!(
        session.pending_manifest.as_ref().map(|manifest| manifest.channel.as_str()),
        Some("stable")
    );
    assert_eq!(
        session.pending_manifest.as_ref().map(|manifest| manifest.version.as_str()),
        Some("1.4.0")
    );
    assert_eq!(
        session.pending_manifest_url.as_deref(),
        Some("https://example.com/stable.json")
    );

    session.forget_channel_manifest("beta");
    assert!(session.cached_etag("beta").is_none());
    assert_eq!(session.cached_etag("stable").as_deref(), Some("etag-stable"));
    assert!(session.pending_manifest.is_none());

    assert!(session.restore_cached_manifest("stable"));
    assert_eq!(
        session.pending_manifest.as_ref().map(|manifest| manifest.version.as_str()),
        Some("1.4.0"),
        "stable 304 must not revive the beta manifest"
    );
    assert!(!session.restore_cached_manifest("beta"));
    assert!(session.pending_manifest.is_none());
    assert!(session.cached_etag("beta").is_none());
    assert_eq!(session.cached_etag("stable").as_deref(), Some("etag-stable"));
}

#[test]
fn download_latch_rejects_a_second_start_and_resets_on_drop() {
    let store = InstallerUpdaterStore::default();
    {
        let mut guard = store.lock();
        *guard = Some(UpdaterSession::new("1.3.1".to_owned()));
    }

    let first =
        super::latch::try_arm_download(&store, Some("stable")).expect("first download arms");
    assert!(store.lock().as_ref().expect("session").download_in_progress);
    assert_eq!(store.lock().as_ref().expect("session").last_channel, "stable");
    assert!(
        super::latch::try_arm_download(&store, Some("beta")).is_none(),
        "a concurrent download must leave the latch held"
    );
    assert_eq!(
        store.lock().as_ref().expect("session").last_channel,
        "stable",
        "a rejected concurrent download must not clobber the active channel"
    );
    // Simulate a panic/cancellation while status is still Downloading.
    {
        let mut guard = store.lock();
        guard.as_mut().expect("session").state.status = UpdaterStatusValue::Downloading;
    }
    drop(first);
    {
        let guard = store.lock();
        let session = guard.as_ref().expect("session");
        assert!(!session.download_in_progress);
        assert_eq!(
            session.state.status,
            UpdaterStatusValue::Idle,
            "dropping the guard while Downloading must unwedge the status"
        );
    }

    {
        let mut guard = store.lock();
        guard.as_mut().expect("session").install_scheduled = true;
    }
    assert!(
        super::latch::try_arm_download(&store, Some("beta")).is_none(),
        "an in-flight install must block starting a download"
    );
    {
        let mut guard = store.lock();
        let session = guard.as_mut().expect("session");
        session.install_scheduled = false;
        session.state.status = UpdaterStatusValue::Downloading;
    }
    assert!(
        super::latch::try_arm_download(&store, Some("beta")).is_none(),
        "downloading status is also a latch"
    );
    {
        let mut guard = store.lock();
        guard.as_mut().expect("session").state.status = UpdaterStatusValue::Idle;
    }
    let second =
        super::latch::try_arm_download(&store, Some("beta")).expect("latch reopens after drop");
    assert_eq!(store.lock().as_ref().expect("session").last_channel, "beta");
    drop(second);
    assert!(!store.lock().as_ref().expect("session").download_in_progress);
}

#[test]
fn install_failure_clears_the_scheduled_latch_and_keeps_bytes() {
    let mut session = UpdaterSession::new("1.3.1".to_owned());
    session.install_scheduled = true;
    session.state.status = UpdaterStatusValue::Downloaded;
    session.record_install_launch_failure(Some(b"installer".to_vec()), "launch failed".to_owned());
    assert!(!session.install_scheduled);
    assert_eq!(session.state.status, UpdaterStatusValue::Error);
    assert_eq!(session.state.error.as_deref(), Some("launch failed"));
    assert_eq!(
        session.downloaded_bytes.as_deref(),
        Some(b"installer".as_slice())
    );

    session.install_scheduled = true;
    session.record_install_launch_failure(None, "installer task failed".to_owned());
    assert!(!session.install_scheduled);
    assert_eq!(session.state.status, UpdaterStatusValue::Error);
    assert_eq!(
        session.state.error.as_deref(),
        Some("installer task failed")
    );
    assert_eq!(
        session.downloaded_bytes.as_deref(),
        Some(b"installer".as_slice()),
        "a join error must not discard bytes already restored"
    );

    session.install_scheduled = true;
    session.downloaded_bytes = None;
    session.record_install_launch_success();
    assert!(!session.install_scheduled);
    assert!(session.update.is_none());
    assert!(session.downloaded_bytes.is_none());
}
