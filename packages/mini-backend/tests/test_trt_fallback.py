"""T5: TensorRT→CUDA degradation at ONNX session creation.

Plan Step 1 matrix: a TRT failure retries once without TRT and warns; a
failed retry propagates the original error chained; non-TRT lists keep the
single-attempt path; a working TRT list never retries.
"""

from __future__ import annotations

import logging
import sys
from collections.abc import Sequence
from pathlib import Path

import pytest

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from models import onnx_utils  # noqa: E402

_TRT = "TensorrtExecutionProvider"
_CUDA = "CUDAExecutionProvider"
_ONNX_UTILS_LOGGER = "models.onnx_utils"


def _install_scripted_session_factory(
    monkeypatch: pytest.MonkeyPatch,
    behaviors: Sequence[object],
    calls: list[list[str]],
) -> None:
    """Replace ``ort.InferenceSession`` on the module under test.

    Each behavior is either an ``Exception`` (that attempt fails with it) or
    a sentinel object returned as the session. Every attempt appends its
    requested provider list to ``calls``.
    """
    scripted = iter(behaviors)

    def fake_inference_session(
        model_path: str,
        sess_options: object | None = None,
        providers: list[str] | None = None,
    ) -> object:
        del model_path, sess_options
        calls.append(list(providers or []))
        outcome: object = next(scripted)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome

    monkeypatch.setattr(onnx_utils.ort, "InferenceSession", fake_inference_session)


def _warning_records(caplog: pytest.LogCaptureFixture) -> list[logging.LogRecord]:
    return [record for record in caplog.records if record.levelno >= logging.WARNING]


def test_trt_failure_retries_once_with_cuda_and_warns(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    calls: list[list[str]] = []
    sentinel: object = object()
    _install_scripted_session_factory(
        monkeypatch,
        [RuntimeError("TensorRT EP could not be loaded"), sentinel],
        calls,
    )

    with caplog.at_level(logging.WARNING, logger=_ONNX_UTILS_LOGGER):
        session = onnx_utils.create_session_with_trt_fallback(
            "model.onnx",
            [_TRT, _CUDA],
        )

    assert session is sentinel
    assert calls == [
        [_TRT, _CUDA],
        [_CUDA],
    ]
    warnings = _warning_records(caplog)
    assert len(warnings) == 1
    record = warnings[0]
    assert record.getMessage() == "onnx.session_provider_degraded"
    dropped: object = getattr(record, "dropped_provider")
    assert dropped == _TRT
    degraded: object = getattr(record, "degraded_providers")
    assert degraded == [_CUDA]


def test_both_attempts_failing_reraises_original_chained(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[list[str]] = []
    first_error = RuntimeError("TensorRT EP failed")
    second_error = RuntimeError("CUDA EP failed too")
    _install_scripted_session_factory(monkeypatch, [first_error, second_error], calls)

    with pytest.raises(RuntimeError) as excinfo:
        onnx_utils.create_session_with_trt_fallback("model.onnx", [_TRT, _CUDA])

    assert excinfo.value is first_error
    assert excinfo.value.__cause__ is second_error
    assert calls == [
        [_TRT, _CUDA],
        [_CUDA],
    ]


def test_cuda_only_list_keeps_single_attempt(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    calls: list[list[str]] = []
    failure = RuntimeError("CUDA EP failed")
    _install_scripted_session_factory(monkeypatch, [failure, failure], calls)

    with (
        caplog.at_level(logging.WARNING, logger=_ONNX_UTILS_LOGGER),
        pytest.raises(RuntimeError) as excinfo,
    ):
        onnx_utils.create_session_with_trt_fallback("model.onnx", [_CUDA])

    assert excinfo.value is failure
    assert calls == [[_CUDA]]
    assert _warning_records(caplog) == []


def test_working_trt_session_never_retries(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    calls: list[list[str]] = []
    sentinel: object = object()
    _install_scripted_session_factory(monkeypatch, [sentinel], calls)

    session = onnx_utils.create_session_with_trt_fallback("model.onnx", [_TRT, _CUDA])

    assert session is sentinel
    assert calls == [[_TRT, _CUDA]]
    assert _warning_records(caplog) == []


def test_silent_trt_loss_with_active_cuda_is_distinguishable_from_cpu_fallback(
    caplog: pytest.LogCaptureFixture,
) -> None:
    class ScriptedSession:
        def __init__(self, active: list[str]) -> None:
            self._active = active

        def get_providers(self) -> list[str]:
            return list(self._active)

    cuda_active = ScriptedSession([_CUDA, "CPUExecutionProvider"])
    cpu_only = ScriptedSession(["CPUExecutionProvider"])

    with caplog.at_level(logging.INFO, logger=_ONNX_UTILS_LOGGER):
        onnx_utils.create_session_with_trt_fallback(
            "model.onnx",
            [_TRT, _CUDA, "CPUExecutionProvider"],
            session_factory=lambda *_args, **_kwargs: cuda_active,
        )
        onnx_utils.create_session_with_trt_fallback(
            "model.onnx",
            [_TRT, _CUDA, "CPUExecutionProvider"],
            session_factory=lambda *_args, **_kwargs: cpu_only,
        )

    degraded_report = onnx_utils.inspect_session_providers(
        [_TRT, _CUDA, "CPUExecutionProvider"], cuda_active
    )
    fallback_report = onnx_utils.inspect_session_providers(
        [_TRT, _CUDA, "CPUExecutionProvider"], cpu_only
    )
    assert degraded_report is not None
    assert fallback_report is not None
    assert degraded_report.status is onnx_utils.SessionProviderStatus.DEGRADED_GPU
    assert degraded_report.unavailable_providers == (_TRT,)
    assert fallback_report.status is onnx_utils.SessionProviderStatus.FALLBACK_TO_CPU
    assert fallback_report.unavailable_providers == (_TRT, _CUDA)

    warnings = [
        record
        for record in caplog.records
        if record.getMessage() == "onnx.session_provider_unavailable"
    ]
    assert len(warnings) == 2
    assert getattr(warnings[0], "provider_status") == "degraded_gpu"
    assert getattr(warnings[1], "provider_status") == "fallback_to_cpu"


def test_trt_exception_retry_to_cuda_logs_degraded_gpu_against_original_request(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    class ScriptedSession:
        def __init__(self, active: list[str]) -> None:
            self._active = active

        def get_providers(self) -> list[str]:
            return list(self._active)

    calls: list[list[str]] = []
    cuda_session = ScriptedSession([_CUDA, "CPUExecutionProvider"])
    _install_scripted_session_factory(
        monkeypatch,
        [RuntimeError("TensorRT EP failed"), cuda_session],
        calls,
    )

    with caplog.at_level(logging.INFO, logger=_ONNX_UTILS_LOGGER):
        created = onnx_utils.create_session_with_trt_fallback(
            "model.onnx",
            [_TRT, _CUDA, "CPUExecutionProvider"],
        )

    assert created is cuda_session
    assert calls == [
        [_TRT, _CUDA, "CPUExecutionProvider"],
        [_CUDA, "CPUExecutionProvider"],
    ]
    created_records = [
        record for record in caplog.records if record.getMessage() == "onnx.session_created"
    ]
    assert len(created_records) == 1
    assert getattr(created_records[0], "provider_status") == "degraded_gpu"
    assert getattr(created_records[0], "requested_providers") == [
        _TRT,
        _CUDA,
        "CPUExecutionProvider",
    ]
    assert getattr(created_records[0], "active_providers") == [
        _CUDA,
        "CPUExecutionProvider",
    ]
    unavailable_records = [
        record
        for record in caplog.records
        if record.getMessage() == "onnx.session_provider_unavailable"
    ]
    assert len(unavailable_records) == 1
    assert getattr(unavailable_records[0], "unavailable_providers") == [_TRT]


def test_cpu_only_model_stays_matched_without_warnings(
    caplog: pytest.LogCaptureFixture,
) -> None:
    class CpuSession:
        def get_providers(self) -> list[str]:
            return ["CPUExecutionProvider"]

    session = CpuSession()
    with caplog.at_level(logging.INFO, logger=_ONNX_UTILS_LOGGER):
        onnx_utils.create_session_with_trt_fallback(
            "model.onnx",
            ["CPUExecutionProvider"],
            session_factory=lambda *_args, **_kwargs: session,
        )

    report = onnx_utils.inspect_session_providers(["CPUExecutionProvider"], session)
    assert report is not None
    assert report.status is onnx_utils.SessionProviderStatus.MATCHED
    assert _warning_records(caplog) == []


@pytest.mark.anyio
async def test_cached_ocr_sessions_report_cpu_fallback_on_second_bypass_cache_run(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """P0-1: Real run_cached_ocr with cached 2-session OCR engine (encoder+decoder)
    and bypass_cache=True must report fallback_to_cpu on BOTH the 1st and 2nd request."""
    from PIL import Image

    from core.device import DeviceInfo
    from models.ocr.base_ocr import OCRInputRegion, OCRTextResult
    from pipelines.ocr_stage import CachedOcrRequest, run_cached_ocr
    from services import device_fallback

    class CpuFallbackSession:
        def __init__(self, name: str) -> None:
            self.name = name
            self.run_count = 0

        def get_providers(self) -> list[str]:
            return ["CPUExecutionProvider"]

        def run(self, _outputs: object, _inputs: object) -> list[object]:
            self.run_count += 1
            return [f"{self.name}:{self.run_count}"]

    created_sessions: list[CpuFallbackSession] = []

    def _make_session(name: str) -> object:
        raw = CpuFallbackSession(name)
        created_sessions.append(raw)
        return onnx_utils.create_session_with_trt_fallback(
            f"{name}.onnx",
            [_CUDA, "CPUExecutionProvider"],
            session_factory=lambda *_args, **_kwargs: raw,
        )

    class CachedTwoSessionOcrEngine:
        key = "manga_ocr"
        device_decision_reason: str | None = None

        def __init__(self) -> None:
            self._encoder: object | None = None
            self._decoder: object | None = None

        async def recognize(
            self,
            image: Image.Image,
            regions: list[OCRInputRegion],
            language: str = "ja",
            cancellation_event: object = None,
        ) -> list[OCRTextResult]:
            del image, language, cancellation_event
            if self._encoder is None:
                self._encoder = _make_session("encoder")
            if self._decoder is None:
                self._decoder = _make_session("decoder")
            self._encoder.run(None, {})  # type: ignore[attr-defined]
            self._decoder.run(None, {})  # type: ignore[attr-defined]
            return [
                OCRTextResult(
                    id=region.id,
                    bbox=region.bbox,
                    text="こんにちは",
                    score=0.98,
                    source=region.source,
                    detector_model_key=region.detector_model_key,
                    model_key=self.key,
                )
                for region in regions
            ]

    cached_engine = CachedTwoSessionOcrEngine()
    gtx = DeviceInfo(
        name="GTX 1050 Ti",
        has_gpu=True,
        onnx_provider=_CUDA,
        available_onnx_providers=(_CUDA, "CPUExecutionProvider"),
        vram_gb=4.0,
        acceleration_profile="nvidia-cuda",
    )
    image = Image.new("RGB", (64, 64), (255, 255, 255))
    seed = {
        "id": "r1",
        "bbox": [4, 4, 40, 40],
        "source": "model",
        "detector_model_key": "det",
    }

    monkeypatch.setattr(device_fallback, "release_gpu_memory", lambda *, force=False: None)

    async def _op(op_device: DeviceInfo, use_gpu: bool) -> object:
        return await run_cached_ocr(
            CachedOcrRequest(
                image=image,
                image_bytes=b"fake-png",
                seeds=(seed,),
                language="ja",
                model_key="manga_ocr",
                has_gpu=use_gpu,
                device_info=op_device,
                bypass_cache=True,
            ),
            resolve_engine=lambda **_kw: cached_engine,
        )

    first = await device_fallback.run_with_cpu_fallback(
        _op, device=gtx, use_gpu=True, stage="ocr"
    )
    second = await device_fallback.run_with_cpu_fallback(
        _op, device=gtx, use_gpu=True, stage="ocr"
    )

    # Exactly 2 sessions created (encoder + decoder) and reused on the 2nd request.
    assert len(created_sessions) == 2
    assert [s.run_count for s in created_sessions] == [2, 2]

    for outcome in (first, second):
        assert outcome.fell_back_to_cpu is True
        assert outcome.device.name == "CPU"
        assert outcome.device.has_gpu is False
        assert outcome.provider_status is onnx_utils.SessionProviderStatus.FALLBACK_TO_CPU
        assert outcome.active_providers == ("CPUExecutionProvider",)
        assert outcome.fallback_reason == device_fallback.ONNX_EP_CPU_FALLBACK_REASON
        headers = outcome.fallback_headers(model_key="manga_ocr")
        assert headers["X-Koma-Execution-Fallback"] == "onnx_ep_fallback_to_cpu"
        assert headers["X-Koma-Execution-Stage"] == "ocr"
        assert headers["X-Koma-Execution-Model"] == "manga_ocr"


def test_runtime_provider_reconciliation_updates_report_for_cuda_to_cpu_and_trt_to_cuda() -> None:
    """P0-2: If ORT degrades active providers during run() (CUDA->CPU or TRT->CUDA),
    the stored session report and active collector must reflect post-run providers."""

    class DegradingSession:
        def __init__(self, initial: list[str], after_run: list[str]) -> None:
            self._providers = list(initial)
            self._after_run = list(after_run)

        def get_providers(self) -> list[str]:
            return list(self._providers)

        def run(self, _outputs: object, _inputs: object) -> list[object]:
            # Simulate internal ORT EPFail + silent fallback during run()
            self._providers = list(self._after_run)
            return ["ok"]

    cuda_to_cpu = DegradingSession(
        initial=[_CUDA, "CPUExecutionProvider"],
        after_run=["CPUExecutionProvider"],
    )
    created_cpu = onnx_utils.create_session_with_trt_fallback(
        "conv.onnx",
        [_CUDA, "CPUExecutionProvider"],
        session_factory=lambda *_args, **_kwargs: cuda_to_cpu,
    )
    # Before run(): matched with CUDA active
    before_cpu = onnx_utils.get_session_provider_report(created_cpu)
    assert before_cpu is not None
    assert before_cpu.status is onnx_utils.SessionProviderStatus.MATCHED

    with onnx_utils.capture_onnx_provider_reports() as cpu_scope:
        assert created_cpu.run(None, {}) == ["ok"]

    after_cpu = onnx_utils.get_session_provider_report(created_cpu)
    assert after_cpu is not None
    assert after_cpu.status is onnx_utils.SessionProviderStatus.FALLBACK_TO_CPU
    assert after_cpu.active_providers == ("CPUExecutionProvider",)
    assert after_cpu.unavailable_providers == (_CUDA,)
    cpu_summary = onnx_utils.summarize_provider_reports(cpu_scope.snapshot())
    assert cpu_summary.status is onnx_utils.SessionProviderStatus.FALLBACK_TO_CPU
    assert cpu_summary.active_providers == ("CPUExecutionProvider",)
    assert cpu_summary.unavailable_providers == (_CUDA,)

    # TRT -> CUDA degradation during run()
    trt_to_cuda = DegradingSession(
        initial=[_TRT, _CUDA, "CPUExecutionProvider"],
        after_run=[_CUDA, "CPUExecutionProvider"],
    )
    created_trt = onnx_utils.create_session_with_trt_fallback(
        "trt.onnx",
        [_TRT, _CUDA, "CPUExecutionProvider"],
        session_factory=lambda *_args, **_kwargs: trt_to_cuda,
    )
    with onnx_utils.capture_onnx_provider_reports() as trt_scope:
        assert created_trt.run(None, {}) == ["ok"]

    after_trt = onnx_utils.get_session_provider_report(created_trt)
    assert after_trt is not None
    assert after_trt.status is onnx_utils.SessionProviderStatus.DEGRADED_GPU
    assert after_trt.active_providers == (_CUDA, "CPUExecutionProvider")
    assert after_trt.unavailable_providers == (_TRT,)
    trt_summary = onnx_utils.summarize_provider_reports(trt_scope.snapshot())
    assert trt_summary.status is onnx_utils.SessionProviderStatus.DEGRADED_GPU
    assert trt_summary.active_providers == (_CUDA, "CPUExecutionProvider")
    assert trt_summary.unavailable_providers == (_TRT,)


def test_mixed_stage_aggregation_is_coherent_and_unexecuted_session_is_ignored() -> None:
    """P0-4: CPU-fallback session + CUDA session -> degraded_gpu without listing CUDA
    as both active and unavailable; unexecuted CPU session is not recorded."""

    class SimpleSession:
        def __init__(self, active: list[str]) -> None:
            self._active = active

        def get_providers(self) -> list[str]:
            return list(self._active)

        def run(self, _outputs: object, _inputs: object) -> list[object]:
            return ["ok"]

    with onnx_utils.capture_onnx_provider_reports() as unexecuted_scope:
        unexecuted_cpu = onnx_utils.create_session_with_trt_fallback(
            "unused.onnx",
            [_CUDA, "CPUExecutionProvider"],
            session_factory=lambda *_args, **_kwargs: SimpleSession(["CPUExecutionProvider"]),
        )
    assert unexecuted_scope.snapshot() == ()

    cuda_session = onnx_utils.create_session_with_trt_fallback(
        "gpu.onnx",
        [_CUDA, "CPUExecutionProvider"],
        session_factory=lambda *_args, **_kwargs: SimpleSession([_CUDA, "CPUExecutionProvider"]),
    )

    with onnx_utils.capture_onnx_provider_reports() as mixed_scope:
        unexecuted_cpu.run(None, {})
        cuda_session.run(None, {})

    summary = onnx_utils.summarize_provider_reports(mixed_scope.snapshot())
    assert summary.status is onnx_utils.SessionProviderStatus.DEGRADED_GPU
    assert _CUDA in summary.active_providers
    assert _CUDA not in summary.unavailable_providers
    assert set(summary.active_providers).isdisjoint(set(summary.unavailable_providers))


def test_directml_reconciliation_runs_inside_lock_for_mutable_and_adapter_sessions() -> None:
    """P0-2: DirectML run() and post-run provider reconciliation must execute atomically
    inside the same lock so Thread 2 cannot mutate providers before Thread 1 reads them."""
    import threading

    _dml = "DmlExecutionProvider"

    class RacingDmlSession:
        def __init__(self) -> None:
            self._providers = [_dml, "CPUExecutionProvider"]
            self.call_index = 0
            self.t1_in_run = threading.Event()
            self.t2_entered_run = threading.Event()
            self.t2_waiting_before_t1_reconcile = threading.Event()

        def get_providers(self) -> list[str]:
            # During Thread 1's reconciliation (call_index == 1), yield briefly to expose
            # any race if the DirectML lock had already been released.
            if self.call_index == 1:
                self.t2_waiting_before_t1_reconcile.wait(timeout=0.05)
                assert not self.t2_entered_run.is_set(), "Thread 2 entered run() before Thread 1 reconciled!"
            return list(self._providers)

        def run(self, _outputs: object, _inputs: object) -> list[object]:
            self.call_index += 1
            if self.call_index == 1:
                self.t1_in_run.set()
                # Hold briefly so Thread 2 blocks on the lock
                threading.Event().wait(0.05)
                return ["t1"]
            self.t2_entered_run.set()
            # Thread 2 degrades session to CPU
            self._providers = ["CPUExecutionProvider"]
            return ["t2"]

    class ReadOnlyRacingDmlSession:
        def __init__(self) -> None:
            self._inner = RacingDmlSession()

        def get_providers(self) -> list[str]:
            return self._inner.get_providers()

        @property
        def run(self):  # noqa: ANN202
            return self._inner.run

    for factory, get_inner in (
        (lambda: RacingDmlSession(), lambda s: s),
        (lambda: ReadOnlyRacingDmlSession(), lambda s: s._inner),
    ):
        raw = factory()
        inner = get_inner(raw)
        session = onnx_utils.create_session_with_trt_fallback(
            "dml.onnx",
            [_dml, "CPUExecutionProvider"],
            session_factory=lambda *_a, _raw=raw, **_k: _raw,
        )

        results: dict[str, tuple[onnx_utils.SessionProviderReport, ...]] = {}
        errors: list[BaseException] = []

        def worker_t1() -> None:
            try:
                with onnx_utils.capture_onnx_provider_reports() as scope:
                    session.run(None, {})
                results["t1"] = scope.snapshot()
            except BaseException as exc:  # noqa: BLE001
                errors.append(exc)

        def worker_t2() -> None:
            try:
                inner.t1_in_run.wait(timeout=5.0)
                with onnx_utils.capture_onnx_provider_reports() as scope:
                    session.run(None, {})
                results["t2"] = scope.snapshot()
            except BaseException as exc:  # noqa: BLE001
                errors.append(exc)

        t1 = threading.Thread(target=worker_t1)
        t2 = threading.Thread(target=worker_t2)
        t1.start()
        t2.start()
        t1.join(timeout=5.0)
        t2.join(timeout=5.0)

        assert errors == []
        assert len(results["t1"]) == 1
        assert len(results["t2"]) == 1
        assert results["t1"][0].status is onnx_utils.SessionProviderStatus.MATCHED
        assert results["t1"][0].active_providers == (_dml, "CPUExecutionProvider")
        assert results["t2"][0].status is onnx_utils.SessionProviderStatus.FALLBACK_TO_CPU
        assert results["t2"][0].active_providers == ("CPUExecutionProvider",)


def test_provider_reconciliation_failure_preserves_original_run_result_and_exception(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """P1-1: If get_providers() raises during post-run reconciliation, the original
    return value or exception (e.g. FileNotFoundError) must be preserved."""

    class BrokenInspectSession:
        def __init__(self, *, raise_in_run: Exception | None = None) -> None:
            self._created = False
            self._raise_in_run = raise_in_run

        def get_providers(self) -> list[str]:
            if not self._created:
                return [_CUDA, "CPUExecutionProvider"]
            raise RuntimeError("provider inspection failed")

        def run(self, _outputs: object, _inputs: object) -> list[object]:
            self._created = True
            if self._raise_in_run is not None:
                raise self._raise_in_run
            return ["ok"]

    failing_raw = BrokenInspectSession(raise_in_run=FileNotFoundError("weights missing"))
    failing_session = onnx_utils.create_session_with_trt_fallback(
        "model.onnx",
        [_CUDA, "CPUExecutionProvider"],
        session_factory=lambda *_a, **_k: failing_raw,
    )
    with caplog.at_level(logging.WARNING, logger=_ONNX_UTILS_LOGGER):
        with pytest.raises(FileNotFoundError, match="weights missing"):
            failing_session.run(None, {})

    assert any(
        r.getMessage() == "onnx.session_provider_reconcile_failed" for r in caplog.records
    )

    ok_raw = BrokenInspectSession(raise_in_run=None)
    ok_session = onnx_utils.create_session_with_trt_fallback(
        "model.onnx",
        [_CUDA, "CPUExecutionProvider"],
        session_factory=lambda *_a, **_k: ok_raw,
    )
    assert ok_session.run(None, {}) == ["ok"]


def test_instrumented_session_has_no_reference_cycle_and_survives_chained_run() -> None:
    """P1-2: Observed/DirectML sessions must not form a strong session<->method cycle,
    allowing weakref discard on gen0 collection while preserving make_session().run(...)."""
    import gc
    import weakref

    class PlainSession:
        def __init__(self, providers: list[str]) -> None:
            self._providers = providers

        def get_providers(self) -> list[str]:
            return list(self._providers)

        def run(self, _outputs: object, _inputs: object) -> list[object]:
            return ["ok"]

    for providers in (
        [_CUDA, "CPUExecutionProvider"],
        ["DmlExecutionProvider", "CPUExecutionProvider"],
    ):
        session = onnx_utils.create_session_with_trt_fallback(
            "gc.onnx",
            providers,
            session_factory=lambda *_a, _p=providers, **_k: PlainSession(_p),
        )
        assert session.run(None, {}) == ["ok"]
        # Age past gen0 to verify no cycle keeps the session alive across gen0-only collection
        gc.collect()
        ref = weakref.ref(session)
        del session
        gc.collect(0)
        assert ref() is None

        # Chained call must keep the temporary session alive until run() returns
        chained_out = onnx_utils.create_session_with_trt_fallback(
            "chained.onnx",
            providers,
            session_factory=lambda *_a, _p=providers, **_k: PlainSession(_p),
        ).run(None, {})
        assert chained_out == ["ok"]


def test_intra_session_cuda_to_cpu_degradation_reports_degraded_gpu() -> None:
    """R4-2: When the same session executes on CUDA on run 1 and degrades to CPU on run 2
    within one operation, the stage summary must report DEGRADED_GPU while the stored
    session report reflects the final CPU-only state."""

    class MidStageDegradingSession:
        def __init__(self) -> None:
            self._providers = [_CUDA, "CPUExecutionProvider"]
            self._calls = 0

        def get_providers(self) -> list[str]:
            return list(self._providers)

        def run(self, _outputs: object, _inputs: object) -> list[object]:
            self._calls += 1
            if self._calls >= 2:
                self._providers = ["CPUExecutionProvider"]
            return [f"step-{self._calls}"]

    session = onnx_utils.create_session_with_trt_fallback(
        "decoder.onnx",
        [_CUDA, "CPUExecutionProvider"],
        session_factory=lambda *_a, **_k: MidStageDegradingSession(),
    )

    with onnx_utils.capture_onnx_provider_reports() as scope:
        assert session.run(None, {}) == ["step-1"]
        assert session.run(None, {}) == ["step-2"]

    summary = onnx_utils.summarize_provider_reports(scope.snapshot())
    assert summary.status is onnx_utils.SessionProviderStatus.DEGRADED_GPU
    assert _CUDA in summary.active_providers
    assert "CPUExecutionProvider" in summary.active_providers
    assert _CUDA not in summary.unavailable_providers

    final_report = onnx_utils.get_session_provider_report(session)
    assert final_report is not None
    assert final_report.status is onnx_utils.SessionProviderStatus.FALLBACK_TO_CPU
    assert final_report.active_providers == ("CPUExecutionProvider",)
    assert final_report.unavailable_providers == (_CUDA,)
