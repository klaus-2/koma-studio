//! Native Tauri/Wry regression harness for issue #61 (upstream wry#1822 / wry#1988).
//!
//! Exercises concurrent delayed async IPC (`ipc://`) and delayed async custom URI scheme
//! (`koma-cancel-test://`) requests cancelled repeatedly by page reloads across 100 cycles.
//! Every cycle confirms both control IPC and control custom-protocol responses before triggering
//! the next cancellation wave, and a final post-cycle-100 control check verifies that neither
//! channel wedged. Exits automatically with code 0 on pass or non-zero on timeout/failure.
//!
//! Run on macOS (Apple Silicon) in release mode:
//! ```sh
//! cargo run --locked --release --manifest-path apps/tauri/src-tauri/Cargo.toml --example macos_ipc_cancel
//! ```

use std::{
    borrow::Cow,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU8, AtomicU32, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use serde::Serialize;
use tauri::{
    AppHandle, RunEvent, Runtime, State, UriSchemeResponder, WebviewUrl, WebviewWindowBuilder,
    http::{Method, Request, Response, StatusCode, header},
    utils::assets::{AssetKey, CspHash},
};

const TEST_SCHEME: &str = "koma-cancel-test";
const TOTAL_CYCLES: u32 = 100;
const OVERALL_TIMEOUT: Duration = Duration::from_secs(120);
const STALL_TIMEOUT: Duration = Duration::from_secs(15);
const POST_PASS_EXIT_GRACE: Duration = Duration::from_secs(5);
const FINAL_SETTLE_DELAY: Duration = Duration::from_millis(120);
const PENDING_DRAIN_TIMEOUT: Duration = Duration::from_secs(5);
const PENDING_DRAIN_POLL: Duration = Duration::from_millis(25);

const HARNESS_HTML: &str = r#"<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>KOMA IPC Cancel Harness</title>
</head>
<body>
  <pre id="status">starting...</pre>
  <script>
    (async () => {
      const statusEl = document.getElementById("status");
      const setStatus = (msg) => {
        if (statusEl) statusEl.textContent = msg;
      };

      const invoke =
        (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke) ||
        (window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke);
      if (typeof invoke !== "function") {
        setStatus("FATAL: Tauri invoke bridge unavailable");
        return;
      }

      const fail = async (reason) => {
        setStatus("FAIL: " + reason);
        try {
          await invoke("report_failure", { reason: String(reason) });
        } catch (_) {
          // Watchdog exits non-zero if IPC itself is unavailable.
        }
      };

      try {
        const step = await invoke("begin_cycle");
        if (step.alreadyFinished) {
          setStatus("already finished");
          return;
        }

        const cycle = step.cycle;
        setStatus("cycle " + cycle + "/" + step.totalCycles + " control");

        // 1. Control IPC verification.
        const pong = await invoke("control_ping", { cycle });
        const expectedPong = "pong:" + cycle;
        if (pong !== expectedPong) {
          await fail("control_ping mismatch on cycle " + cycle + ": got " + pong);
          return;
        }

        // 2. Control asynchronous custom protocol verification.
        const protoResp = await fetch(step.protocolBaseUrl + "/control/" + cycle, {
          cache: "no-store",
        });
        const protoText = await protoResp.text();
        const expectedProto = "proto-ok:" + cycle;
        if (!protoResp.ok || protoText !== expectedProto) {
          await fail(
            "control protocol mismatch on cycle " +
              cycle +
              ": status=" +
              protoResp.status +
              " body=" +
              protoText
          );
          return;
        }

        // 3. Report confirmed control responses and check whether we are done.
        const action = await invoke("confirm_control", { cycle });
        if (action === "done") {
          setStatus("PASS: completed " + step.totalCycles + " cycles");
          return;
        }

        // 4. Launch staggered delayed IPC + delayed custom-protocol requests,
        //    then cancel them mid-flight via page reload.
        const delays = [15, 25, 40, 60];
        for (let slot = 0; slot < delays.length; slot += 1) {
          const delayMs = delays[slot];
          invoke("delayed_ipc", { cycle, slot, delayMs }).catch(() => {});
          fetch(
            step.protocolBaseUrl +
              "/delayed/" +
              cycle +
              "/" +
              slot +
              "?delay_ms=" +
              delayMs,
            { cache: "no-store" }
          ).catch(() => {});
        }

        const reloadDelayMs = 12 + (cycle % 4) * 5;
        setStatus(
          "cycle " + cycle + "/" + step.totalCycles + " reloading in " + reloadDelayMs + "ms"
        );
        window.setTimeout(() => {
          window.location.reload();
        }, reloadDelayMs);
      } catch (err) {
        const message = err instanceof Error ? err.stack || err.message : String(err);
        await fail("unhandled harness error: " + message);
      }
    })();
  </script>
</body>
</html>
"#;

struct HarnessAssets;

impl<R: Runtime> tauri::Assets<R> for HarnessAssets {
    fn get(&self, key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        let raw = key.as_ref().split('?').next().unwrap_or("");
        let normalized = raw.trim_start_matches('/');
        if normalized.is_empty() || normalized == "index.html" {
            Some(Cow::Borrowed(HARNESS_HTML.as_bytes()))
        } else {
            None
        }
    }

    fn iter(&self) -> Box<dyn Iterator<Item = (Cow<'_, str>, Cow<'_, [u8]>)> + '_> {
        Box::new(std::iter::once((
            Cow::Borrowed("index.html"),
            Cow::Borrowed(HARNESS_HTML.as_bytes()),
        )))
    }

    fn csp_hashes(&self, _html_path: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        Box::new(std::iter::empty())
    }
}

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TerminalState {
    Running = 0,
    Succeeded = 1,
    Failed = 2,
}

impl TerminalState {
    fn from_u8(raw: u8) -> Self {
        match raw {
            1 => Self::Succeeded,
            2 => Self::Failed,
            _ => Self::Running,
        }
    }
}

struct HarnessState {
    started_at: Instant,
    last_progress_ms: AtomicU64,
    cycles_started: AtomicU32,
    control_confirmed: AtomicU32,
    delayed_ipc_started: AtomicU64,
    delayed_ipc_finished: AtomicU64,
    delayed_proto_started: AtomicU64,
    delayed_proto_finished: AtomicU64,
    per_cycle_ipc: Vec<AtomicU32>,
    per_cycle_proto: Vec<AtomicU32>,
    terminal_state: AtomicU8,
    failure_reason: Mutex<Option<String>>,
}

impl HarnessState {
    fn new() -> Self {
        let cycle_buckets = || {
            (0..TOTAL_CYCLES)
                .map(|_| AtomicU32::new(0))
                .collect::<Vec<_>>()
        };
        Self {
            started_at: Instant::now(),
            last_progress_ms: AtomicU64::new(0),
            cycles_started: AtomicU32::new(0),
            control_confirmed: AtomicU32::new(0),
            delayed_ipc_started: AtomicU64::new(0),
            delayed_ipc_finished: AtomicU64::new(0),
            delayed_proto_started: AtomicU64::new(0),
            delayed_proto_finished: AtomicU64::new(0),
            per_cycle_ipc: cycle_buckets(),
            per_cycle_proto: cycle_buckets(),
            terminal_state: AtomicU8::new(TerminalState::Running as u8),
            failure_reason: Mutex::new(None),
        }
    }

    fn elapsed_ms(&self) -> u64 {
        u64::try_from(self.started_at.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    fn touch_progress(&self) {
        self.last_progress_ms
            .store(self.elapsed_ms(), Ordering::SeqCst);
    }

    fn terminal_state(&self) -> TerminalState {
        TerminalState::from_u8(self.terminal_state.load(Ordering::SeqCst))
    }

    fn is_terminal(&self) -> bool {
        self.terminal_state() != TerminalState::Running
    }

    fn mark_succeeded(&self) -> bool {
        self.terminal_state
            .compare_exchange(
                TerminalState::Running as u8,
                TerminalState::Succeeded as u8,
                Ordering::SeqCst,
                Ordering::SeqCst,
            )
            .is_ok()
    }

    fn set_failure(&self, reason: String) -> bool {
        if let Ok(mut guard) = self.failure_reason.lock()
            && guard.is_none()
        {
            *guard = Some(reason);
        }
        self.terminal_state
            .compare_exchange(
                TerminalState::Running as u8,
                TerminalState::Failed as u8,
                Ordering::SeqCst,
                Ordering::SeqCst,
            )
            .is_ok()
    }

    fn record_delayed_ipc_start(&self, cycle: u32) {
        self.delayed_ipc_started.fetch_add(1, Ordering::SeqCst);
        if let Some(bucket) = cycle
            .checked_sub(1)
            .and_then(|idx| self.per_cycle_ipc.get(idx as usize))
        {
            bucket.fetch_add(1, Ordering::SeqCst);
        }
    }

    fn record_delayed_proto_start(&self, cycle: Option<u32>) {
        self.delayed_proto_started.fetch_add(1, Ordering::SeqCst);
        if let Some(bucket) = cycle
            .and_then(|c| c.checked_sub(1))
            .and_then(|idx| self.per_cycle_proto.get(idx as usize))
        {
            bucket.fetch_add(1, Ordering::SeqCst);
        }
    }

    fn missing_cycles(buckets: &[AtomicU32]) -> Vec<u32> {
        buckets
            .iter()
            .enumerate()
            .filter_map(|(idx, count)| {
                (count.load(Ordering::SeqCst) == 0).then_some(idx as u32 + 1)
            })
            .collect()
    }

    fn covered_cycles(buckets: &[AtomicU32]) -> usize {
        buckets
            .iter()
            .filter(|count| count.load(Ordering::SeqCst) > 0)
            .count()
    }

    fn pending_responses_drained(&self) -> bool {
        let ipc_started = self.delayed_ipc_started.load(Ordering::SeqCst);
        let ipc_finished = self.delayed_ipc_finished.load(Ordering::SeqCst);
        let proto_started = self.delayed_proto_started.load(Ordering::SeqCst);
        let proto_finished = self.delayed_proto_finished.load(Ordering::SeqCst);
        ipc_finished >= ipc_started && proto_finished >= proto_started
    }

    fn summary_line(&self) -> String {
        format!(
            "elapsed={}ms cycles_started={} control_confirmed={} delayed_ipc={}/{} (cycles={}/{}) delayed_proto={}/{} (cycles={}/{})",
            self.elapsed_ms(),
            self.cycles_started.load(Ordering::SeqCst),
            self.control_confirmed.load(Ordering::SeqCst),
            self.delayed_ipc_finished.load(Ordering::SeqCst),
            self.delayed_ipc_started.load(Ordering::SeqCst),
            Self::covered_cycles(&self.per_cycle_ipc),
            TOTAL_CYCLES,
            self.delayed_proto_finished.load(Ordering::SeqCst),
            self.delayed_proto_started.load(Ordering::SeqCst),
            Self::covered_cycles(&self.per_cycle_proto),
            TOTAL_CYCLES,
        )
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BeginCycleResponse {
    cycle: u32,
    total_cycles: u32,
    protocol_base_url: &'static str,
    already_finished: bool,
}

fn protocol_base_url() -> &'static str {
    if cfg!(windows) {
        "http://koma-cancel-test.localhost"
    } else {
        "koma-cancel-test://localhost"
    }
}

#[tauri::command]
fn begin_cycle(state: State<'_, Arc<HarnessState>>) -> BeginCycleResponse {
    if state.is_terminal() {
        return BeginCycleResponse {
            cycle: state.cycles_started.load(Ordering::SeqCst),
            total_cycles: TOTAL_CYCLES,
            protocol_base_url: protocol_base_url(),
            already_finished: true,
        };
    }

    let cycle = state.cycles_started.fetch_add(1, Ordering::SeqCst) + 1;
    state.touch_progress();
    BeginCycleResponse {
        cycle,
        total_cycles: TOTAL_CYCLES,
        protocol_base_url: protocol_base_url(),
        already_finished: false,
    }
}

#[tauri::command]
async fn control_ping(cycle: u32, state: State<'_, Arc<HarnessState>>) -> Result<String, String> {
    state.touch_progress();
    tokio::task::yield_now().await;
    Ok(format!("pong:{cycle}"))
}

#[tauri::command]
async fn delayed_ipc(
    cycle: u32,
    slot: u32,
    delay_ms: u64,
    state: State<'_, Arc<HarnessState>>,
) -> Result<String, String> {
    let clamped = delay_ms.min(250);
    state.record_delayed_ipc_start(cycle);
    tokio::time::sleep(Duration::from_millis(clamped)).await;
    state.delayed_ipc_finished.fetch_add(1, Ordering::SeqCst);
    Ok(format!("delayed-ipc:{cycle}:{slot}"))
}

async fn wait_for_pending_responses(state: &HarnessState) -> bool {
    tokio::time::sleep(FINAL_SETTLE_DELAY).await;
    let deadline = Instant::now() + PENDING_DRAIN_TIMEOUT;
    loop {
        if state.pending_responses_drained() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(PENDING_DRAIN_POLL).await;
    }
}

#[tauri::command]
async fn confirm_control(
    cycle: u32,
    app: AppHandle,
    state: State<'_, Arc<HarnessState>>,
) -> Result<&'static str, String> {
    if state.is_terminal() {
        return Ok("done");
    }

    let confirmed = state.control_confirmed.fetch_add(1, Ordering::SeqCst) + 1;
    state.touch_progress();

    if cycle == 1 || cycle.is_multiple_of(25) || cycle > TOTAL_CYCLES {
        println!(
            "[macos_ipc_cancel] cycle {cycle}/{TOTAL_CYCLES} control confirmed ({})",
            state.summary_line()
        );
    }

    if cycle > TOTAL_CYCLES {
        // Wait (with timeout) for all in-flight delayed IPC and custom-protocol tasks
        // to finish responding onto cancelled WKURLSchemeTasks before declaring PASS.
        let drained = wait_for_pending_responses(&state).await;
        state.touch_progress();

        let missing_ipc = HarnessState::missing_cycles(&state.per_cycle_ipc);
        let missing_proto = HarnessState::missing_cycles(&state.per_cycle_proto);
        if !drained
            || confirmed < TOTAL_CYCLES + 1
            || !missing_ipc.is_empty()
            || !missing_proto.is_empty()
        {
            let reason = format!(
                "incomplete coverage or drain timeout at finish: drained={drained} confirmed={confirmed}/{} missing_ipc_cycles={missing_ipc:?} missing_proto_cycles={missing_proto:?}",
                TOTAL_CYCLES + 1
            );
            eprintln!(
                "[macos_ipc_cancel] FAIL: {reason} ({})",
                state.summary_line()
            );
            if state.set_failure(reason) {
                app.exit(1);
            }
            return Ok("done");
        }

        if state.mark_succeeded() {
            println!(
                "[macos_ipc_cancel] PASS: completed {TOTAL_CYCLES} cancel+reload cycles ({})",
                state.summary_line()
            );
            app.exit(0);
        }
        return Ok("done");
    }

    Ok("cancel_and_reload")
}

#[tauri::command]
fn report_failure(reason: String, app: AppHandle, state: State<'_, Arc<HarnessState>>) {
    if state.set_failure(reason.clone()) {
        eprintln!(
            "[macos_ipc_cancel] FAIL: {reason} ({})",
            state.summary_line()
        );
        app.exit(1);
    }
}

fn plain_response(status: StatusCode, body: String) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(header::CACHE_CONTROL, "no-store")
        .body(body.into_bytes())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn parse_delay_ms(query: Option<&str>) -> u64 {
    query
        .and_then(|q| {
            q.split('&')
                .find_map(|pair| pair.strip_prefix("delay_ms="))
                .and_then(|raw| raw.parse::<u64>().ok())
        })
        .unwrap_or(20)
        .min(250)
}

fn handle_test_protocol(
    state: Arc<HarnessState>,
    request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    if request.method() == Method::OPTIONS {
        let response = Response::builder()
            .status(StatusCode::NO_CONTENT)
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .header(header::ACCESS_CONTROL_ALLOW_METHODS, "GET, OPTIONS")
            .body(Vec::new())
            .unwrap_or_else(|_| Response::new(Vec::new()));
        responder.respond(response);
        return;
    }

    let path = request.uri().path().to_string();
    let delay_ms = parse_delay_ms(request.uri().query());

    // Deliberately respond directly from a tokio worker thread without main-thread
    // marshaling so Wry's #1988 fix is exercised end-to-end on cancelled tasks.
    let _join = tauri::async_runtime::spawn(async move {
        if let Some(cycle) = path.strip_prefix("/control/") {
            tokio::task::yield_now().await;
            responder.respond(plain_response(StatusCode::OK, format!("proto-ok:{cycle}")));
            return;
        }

        if let Some(rest) = path.strip_prefix("/delayed/") {
            let cycle = rest
                .split('/')
                .next()
                .and_then(|raw| raw.parse::<u32>().ok());
            state.record_delayed_proto_start(cycle);
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            responder.respond(plain_response(
                StatusCode::OK,
                format!("proto-delayed:{rest}"),
            ));
            state.delayed_proto_finished.fetch_add(1, Ordering::SeqCst);
            return;
        }

        responder.respond(plain_response(
            StatusCode::NOT_FOUND,
            format!("unknown path: {path}"),
        ));
    });
}

fn spawn_watchdog(state: Arc<HarnessState>) {
    std::thread::spawn(move || {
        let mut passed_at: Option<Instant> = None;
        loop {
            std::thread::sleep(Duration::from_millis(250));

            match state.terminal_state() {
                TerminalState::Succeeded => {
                    let since = passed_at.get_or_insert_with(Instant::now);
                    if since.elapsed() >= POST_PASS_EXIT_GRACE {
                        eprintln!(
                            "[macos_ipc_cancel] FAIL: process did not exit within {}s after pass ({})",
                            POST_PASS_EXIT_GRACE.as_secs(),
                            state.summary_line()
                        );
                        std::process::exit(1);
                    }
                    continue;
                }
                TerminalState::Failed => {
                    std::thread::sleep(Duration::from_secs(2));
                    std::process::exit(1);
                }
                TerminalState::Running => {}
            }

            let elapsed = state.started_at.elapsed();
            if elapsed >= OVERALL_TIMEOUT {
                eprintln!(
                    "[macos_ipc_cancel] FAIL: overall timeout after {}s ({})",
                    OVERALL_TIMEOUT.as_secs(),
                    state.summary_line()
                );
                std::process::exit(1);
            }

            let elapsed_ms = state.elapsed_ms();
            let last_ms = state.last_progress_ms.load(Ordering::SeqCst);
            let stall_ms = elapsed_ms.saturating_sub(last_ms);
            if Duration::from_millis(stall_ms) >= STALL_TIMEOUT {
                eprintln!(
                    "[macos_ipc_cancel] FAIL: stalled for {}ms without control progress ({})",
                    stall_ms,
                    state.summary_line()
                );
                std::process::exit(1);
            }
        }
    });
}

fn main() {
    println!(
        "[macos_ipc_cancel] starting harness (os={}, arch={}, target_cycles={}, overall_timeout={}s, stall_timeout={}s)",
        std::env::consts::OS,
        std::env::consts::ARCH,
        TOTAL_CYCLES,
        OVERALL_TIMEOUT.as_secs(),
        STALL_TIMEOUT.as_secs(),
    );

    let state = Arc::new(HarnessState::new());
    spawn_watchdog(Arc::clone(&state));

    let mut context: tauri::Context<tauri::Wry> = tauri::generate_context!();
    context.config_mut().build.dev_url = None;
    context.config_mut().app.windows.clear();
    context.config_mut().app.security.csp = None;
    context.set_assets(Box::new(HarnessAssets));

    let proto_state = Arc::clone(&state);
    let exit_state = Arc::clone(&state);

    let app = tauri::Builder::default()
        .manage(state)
        .register_asynchronous_uri_scheme_protocol(TEST_SCHEME, move |_ctx, request, responder| {
            handle_test_protocol(Arc::clone(&proto_state), request, responder);
        })
        .invoke_handler(tauri::generate_handler![
            begin_cycle,
            control_ping,
            delayed_ipc,
            confirm_control,
            report_failure,
        ])
        .setup(|app| {
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("KOMA macOS IPC Cancel Harness")
                .inner_size(480.0, 320.0)
                .visible(true)
                .build()?;
            Ok(())
        })
        .build(context)
        .expect("failed to build macos_ipc_cancel Tauri harness");

    app.run(move |_app_handle, event| {
        if let RunEvent::Exit = event
            && exit_state.terminal_state() != TerminalState::Succeeded
        {
            let reason = exit_state
                .failure_reason
                .lock()
                .ok()
                .and_then(|guard| guard.clone())
                .unwrap_or_else(|| "application exited before completing all cycles".to_string());
            eprintln!(
                "[macos_ipc_cancel] FAIL: {reason} ({})",
                exit_state.summary_line()
            );
            std::process::exit(1);
        }
    });
}
