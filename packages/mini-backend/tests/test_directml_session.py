"""DirectML session contract: options, run exclusion, worker parity.

The DirectML execution provider requires sequential execution, no memory
pattern, no compiled-graph cache and a single Run per session. The worker
and the models must build their session options from the same preparation,
so the contract is proven on both paths.
"""

from __future__ import annotations

import sys
import threading
import time
from collections.abc import Callable
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

import onnxruntime as ort

import core.gpu_probe as gpu_probe
import models.onnx_utils as onnx_utils

_DML = "DmlExecutionProvider"
_CPU = "CPUExecutionProvider"


class _TrackingSession:
    """Fake session that records how many Run calls overlap."""

    def __init__(self, shared: "_ActiveRuns | None" = None) -> None:
        self.shared = shared if shared is not None else _ActiveRuns()
        self.max_concurrent = 0

    def get_providers(self) -> list[str]:
        return [_DML, _CPU]

    def run(self, *_args: object, **_kwargs: object) -> list[object]:
        with self.shared.lock:
            self.shared.active += 1
            self.max_concurrent = max(self.max_concurrent, self.shared.active)
            self.shared.max_active = max(self.shared.max_active, self.shared.active)
        try:
            time.sleep(0.05)
            return []
        finally:
            with self.shared.lock:
                self.shared.active -= 1


class _ActiveRuns:
    """Counter shared by the sessions of one test."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.active = 0
        self.max_active = 0


def _session_options() -> SimpleNamespace:
    return SimpleNamespace(
        enable_cpu_mem_arena=True,
        enable_mem_pattern=True,
        execution_mode=ort.ExecutionMode.ORT_PARALLEL,
        optimized_model_filepath="",
        graph_optimization_level=ort.GraphOptimizationLevel.ORT_ENABLE_ALL,
    )


def test_directml_session_disables_mem_pattern_and_uses_sequential_mode() -> None:
    options = _session_options()
    captured: list[object] = []

    with (
        patch.object(onnx_utils, "build_default_session_options", return_value=options),
        patch.object(onnx_utils, "_track_onnx_session"),
        patch.object(onnx_utils, "_log_session_created"),
    ):
        onnx_utils.create_session_with_trt_fallback(
            "model.onnx",
            [(_DML, {"device_id": "1"})],
            session_factory=lambda *_args, **_kwargs: captured.append(_kwargs) or object(),
        )

    assert options.enable_mem_pattern is False
    assert options.execution_mode == ort.ExecutionMode.ORT_SEQUENTIAL
    assert options.optimized_model_filepath == ""
    assert captured and captured[0]["sess_options"] is options


def test_directml_caller_options_keep_the_contract_and_drop_the_graph_cache() -> None:
    options = _session_options()
    options.intra_op_num_threads = 3
    options.inter_op_num_threads = 1
    options.optimized_model_filepath = "cache/model.onnx"

    with (
        patch.object(onnx_utils, "_track_onnx_session"),
        patch.object(onnx_utils, "_log_session_created"),
    ):
        onnx_utils.create_session_with_trt_fallback(
            "model.onnx",
            [(_DML, {"device_id": "1"})],
            sess_options=options,
            session_factory=lambda *_args, **_kwargs: object(),
        )

    assert options.enable_mem_pattern is False
    assert options.execution_mode == ort.ExecutionMode.ORT_SEQUENTIAL
    assert options.optimized_model_filepath == ""
    assert options.intra_op_num_threads == 3
    assert options.inter_op_num_threads == 1


def test_default_cpu_only_session_disables_arena_and_mem_pattern() -> None:
    options = _session_options()

    with (
        patch.object(onnx_utils, "build_default_session_options", return_value=options),
        patch.object(onnx_utils, "apply_graph_cache"),
        patch.object(onnx_utils, "_track_onnx_session"),
        patch.object(onnx_utils, "_log_session_created"),
    ):
        onnx_utils.create_session_with_trt_fallback(
            "model.onnx",
            [_CPU],
            session_factory=lambda *_args, **_kwargs: object(),
        )

    assert options.enable_cpu_mem_arena is False
    assert options.enable_mem_pattern is False


def test_webgpu_session_keeps_caller_options_distinct_from_directml() -> None:
    options = _session_options()

    with (
        patch.object(onnx_utils, "_track_onnx_session"),
        patch.object(onnx_utils, "_log_session_created"),
    ):
        onnx_utils.create_session_with_trt_fallback(
            "model.onnx",
            ["WebGpuExecutionProvider", _CPU],
            sess_options=options,
            session_factory=lambda *_args, **_kwargs: object(),
        )

    assert options.enable_mem_pattern is True
    assert options.execution_mode == ort.ExecutionMode.ORT_PARALLEL


def test_directml_serialized_run_forwards_run_options_and_is_idempotent() -> None:
    seen_run_options: list[object] = []

    class OptionsSession:
        def get_providers(self) -> list[str]:
            return [_DML, _CPU]

        def run(
            self,
            output_names: object,
            input_feed: object,
            run_options: object | None = None,
        ) -> list[object]:
            del output_names, input_feed
            seen_run_options.append(run_options)
            return ["ok"]

    session = OptionsSession()
    assert onnx_utils._install_run_exclusion(session) is session
    first_wrapped = session.run
    assert onnx_utils._install_run_exclusion(session) is session

    assert session.run is first_wrapped
    sentinel = object()
    assert session.run(None, {}, run_options=sentinel) == ["ok"]
    assert seen_run_options == [sentinel]


def test_cpu_only_session_keeps_the_caller_options() -> None:
    options = _session_options()

    with (
        patch.object(onnx_utils, "_track_onnx_session"),
        patch.object(onnx_utils, "_log_session_created"),
    ):
        onnx_utils.create_session_with_trt_fallback(
            "model.onnx",
            [_CPU],
            sess_options=options,
            session_factory=lambda *_args, **_kwargs: object(),
        )

    assert options.enable_mem_pattern is True
    assert options.execution_mode == ort.ExecutionMode.ORT_PARALLEL


def test_directml_serializes_concurrent_runs_on_one_session() -> None:
    session = _TrackingSession()
    created = onnx_utils.create_session_with_trt_fallback(
        "model.onnx",
        [(_DML, {"device_id": "0"})],
        session_factory=lambda *_args, **_kwargs: session,
    )

    assert created is session
    assert getattr(created, "_koma_run_lock", None) is not None

    barrier = threading.Barrier(2)

    def worker() -> None:
        barrier.wait()
        created.run(None, {})

    threads = [threading.Thread(target=worker) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=10)

    assert session.max_concurrent == 1


def test_separate_directml_sessions_are_not_blocked_by_a_global_lock() -> None:
    shared = _ActiveRuns()
    first = _TrackingSession(shared)
    second = _TrackingSession(shared)
    created_sessions: list[object] = []

    for session in (first, second):
        created = onnx_utils.create_session_with_trt_fallback(
            "model.onnx",
            [(_DML, {"device_id": "0"})],
            session_factory=lambda *_args, _session=session, **_kwargs: _session,
        )
        created_sessions.append(created)

    assert created_sessions[0] is first
    assert created_sessions[1] is second
    first_lock = getattr(first, "_koma_run_lock", None)
    second_lock = getattr(second, "_koma_run_lock", None)
    assert first_lock is not None
    assert second_lock is not None
    assert first_lock is not second_lock

    barrier = threading.Barrier(2)

    def worker(session: _TrackingSession) -> None:
        barrier.wait()
        session.run(None, {})

    threads = [
        threading.Thread(target=worker, args=(session,)) for session in (first, second)
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=10)

    assert shared.max_active == 2


def test_directml_readonly_run_uses_atomic_adapter_without_leaking_lock() -> None:
    class ReadOnlyRunSession:
        def __init__(self) -> None:
            self._inner = _TrackingSession()

        def get_providers(self) -> list[str]:
            return [_DML, _CPU]

        @property
        def run(self) -> Callable[..., list[object]]:
            return self._inner.run

    raw = ReadOnlyRunSession()
    created = onnx_utils.create_session_with_trt_fallback(
        "model.onnx",
        [(_DML, {"device_id": "0"})],
        session_factory=lambda *_args, **_kwargs: raw,
    )

    assert created is not raw
    assert getattr(raw, "_koma_run_lock", None) is None
    assert getattr(created, "_koma_run_lock", None) is not None
    assert created.get_providers() == [_DML, _CPU]

    barrier = threading.Barrier(2)

    def worker() -> None:
        barrier.wait()
        created.run(None, {})

    threads = [threading.Thread(target=worker) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=10)

    assert raw._inner.max_concurrent == 1


def test_directml_slotted_run_survives_lock_installation_failure() -> None:
    class SlottedSession:
        __slots__ = ("run",)

        def __init__(self) -> None:
            self.run = _TrackingSession().run

        def get_providers(self) -> list[str]:
            return [_DML, _CPU]

    raw = SlottedSession()
    original_run = raw.run
    created = onnx_utils.create_session_with_trt_fallback(
        "model.onnx", [_DML, _CPU], session_factory=lambda *_args, **_kwargs: raw
    )
    assert raw.run is original_run
    assert getattr(created, "_koma_run_lock", None) is not None
    assert created.run(None, {}) == []


def test_directml_chained_session_run_preserves_session_lifetime() -> None:
    result = onnx_utils.create_session_with_trt_fallback(
        "model.onnx",
        [(_DML, {"device_id": "0"})],
        session_factory=lambda *_args, **_kwargs: _TrackingSession(),
    ).run(None, {})

    assert result == []


def test_requested_directml_that_disappears_does_not_raise() -> None:
    class CpuOnlySession:
        def get_providers(self) -> list[str]:
            return [_CPU]

        def run(self, *_args: object, **_kwargs: object) -> list[object]:
            return []

    session = CpuOnlySession()
    created = onnx_utils.create_session_with_trt_fallback(
        "model.onnx",
        [(_DML, {"device_id": "0"})],
        session_factory=lambda *_args, **_kwargs: session,
    )

    assert created is session
    assert session.run(None, {}) == []


def test_worker_applies_the_same_directml_session_contract() -> None:
    captured: list[ort.SessionOptions] = []

    class FakeSession:
        def __init__(
            self,
            _model: object,
            providers: object,
            sess_options: ort.SessionOptions,
        ) -> None:
            del providers
            captured.append(sess_options)

        def get_providers(self) -> list[str]:
            return [_DML, _CPU]

        def run(self, _outputs: object, inputs: dict[str, object]) -> list[object]:
            return [inputs["X"] * 2.0]  # type: ignore[operator]

    import core.device as device

    device_info = device.DeviceInfo(
        name="Fake DML GPU",
        has_gpu=True,
        onnx_provider=_DML,
        available_onnx_providers=(_DML, _CPU),
        vram_gb=None,
        acceleration_profile="windows-directml",
        dxgi_index=1,
    )

    with (
        patch.object(device, "get_device_info", return_value=device_info),
        patch.object(
            device,
            "get_onnx_execution_providers",
            return_value=[(_DML, {"device_id": "1"})],
        ),
        patch("onnxruntime.InferenceSession", FakeSession),
    ):
        code = gpu_probe.run_gpu_probe_worker("windows-directml")

    assert code == 0
    assert len(captured) == 1
    assert captured[0].enable_mem_pattern is False
    assert captured[0].execution_mode == ort.ExecutionMode.ORT_SEQUENTIAL
