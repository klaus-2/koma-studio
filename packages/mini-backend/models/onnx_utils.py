"""Validated ONNX image/mask sessions and inference error translation.

Extends the shared-helpers module with declared output ranges (ONNX
``inpainting.output_range`` metadata), stricter input/output validation and
selected-output runs. ``translate_inference_error``/``ONNX_RUNTIME_ERRORS``
keep their historical signatures for the OCR engine consumers.
"""

from __future__ import annotations

import importlib
import inspect
import logging
import threading
import weakref
from contextlib import contextmanager
from contextvars import ContextVar
from collections.abc import Callable, Iterator, Mapping, Sequence
from dataclasses import dataclass
from enum import StrEnum
from pathlib import Path
from typing import Protocol, cast

from core.device import (
    DIRECTML_PROVIDER,
    OnnxProviderSpec,
    prepare_onnx_session_options,
)
from core.runtime_errors import iter_exception_chain
from core.threads import (
    INTER_OP_THREADS_ENV,
    INTRA_OP_THREADS_ENV,
    env_thread_limit,
)

import numpy as np
import onnxruntime as ort
from numpy.typing import NDArray

from models.errors import (
    GpuOutOfMemoryError,
    IncompatibleModelError,
    InferenceError,
    InvalidModelOutputError,
    ModelNotInstalledError,
)
from models.onnx_graph_cache import (
    apply_graph_cache,
    is_final_graph_cache,
    load_guard_and_purge,
    promote_graph_cache,
)

logger = logging.getLogger(__name__)

_LIVE_ONNX_SESSIONS: weakref.WeakSet[ort.InferenceSession] = weakref.WeakSet()
_LIVE_ONNX_SESSIONS_LOCK = threading.Lock()
_SESSION_PROVIDER_REPORTS: weakref.WeakKeyDictionary[object, SessionProviderReport] = (
    weakref.WeakKeyDictionary()
)
_SESSION_PROVIDER_REPORTS_LOCK = threading.Lock()


def _session_provider_order(session: object) -> tuple[str, ...]:
    """Provider names the session actually registered, preserving ORT order."""
    get_providers = getattr(session, "get_providers", None)
    if not callable(get_providers):
        return ()
    raw_active = get_providers()
    if not isinstance(raw_active, (list, tuple)):
        return ()
    return tuple(str(name) for name in raw_active)


def _session_provider_names(session: object) -> set[str]:
    """Provider names the session actually registered."""
    return set(_session_provider_order(session))


_INSTRUMENTED_SESSION_CLASSES: weakref.WeakKeyDictionary[type, type] = (
    weakref.WeakKeyDictionary()
)
_INSTRUMENTED_SESSION_CLASSES_LOCK = threading.Lock()


def _run_with_reconciliation(
    session: object,
    run_fn: Callable[..., Sequence[object]],
    requested_providers: tuple[str, ...] | None,
    args: tuple[object, ...],
    kwargs: dict[str, object],
) -> Sequence[object]:
    caught: BaseException | None = None
    try:
        return run_fn(*args, **kwargs)
    except BaseException as exc:
        caught = exc
        raise
    finally:
        if requested_providers is not None:
            _reconcile_session_report(session, requested_providers, error=caught)


def _get_instrumented_session_class(base_cls: type) -> type:
    if getattr(base_cls, "_koma_instrumented_session_cls", False):
        return base_cls
    with _INSTRUMENTED_SESSION_CLASSES_LOCK:
        cached = _INSTRUMENTED_SESSION_CLASSES.get(base_cls)
        if cached is not None:
            return cached

        class _InstrumentedSession(base_cls):  # type: ignore[valid-type, misc]
            _koma_instrumented_session_cls = True

            def run(self, *args: object, **kwargs: object) -> Sequence[object]:
                lock = getattr(self, "_koma_run_lock", None)
                requested = getattr(self, "_koma_requested_providers", None)
                if lock is not None:
                    with lock:
                        return _run_with_reconciliation(
                            self, super().run, requested, args, kwargs
                        )
                return _run_with_reconciliation(
                    self, super().run, requested, args, kwargs
                )

        _InstrumentedSession.__name__ = base_cls.__name__
        _InstrumentedSession.__qualname__ = base_cls.__qualname__
        _InstrumentedSession.__module__ = base_cls.__module__
        _INSTRUMENTED_SESSION_CLASSES[base_cls] = _InstrumentedSession
        return _InstrumentedSession


class _SerializedRunSession:
    """Thin proxy that serializes ``run`` (and its provider reconciliation) when a session forbids in-place hooks."""

    __slots__ = ("_session", "_koma_run_lock", "_requested_providers", "__weakref__")

    def __init__(
        self,
        session: object,
        lock: threading.Lock,
        requested_providers: tuple[str, ...] | None = None,
    ) -> None:
        self._session = session
        self._koma_run_lock = lock
        self._requested_providers = requested_providers

    def run(self, *args: object, **kwargs: object) -> Sequence[object]:
        run_fn = cast(Callable[..., Sequence[object]], getattr(self._session, "run"))
        with self._koma_run_lock:
            return _run_with_reconciliation(
                self, run_fn, self._requested_providers, args, kwargs
            )

    def __getattr__(self, name: str) -> object:
        return getattr(self._session, name)


class _ObservedRunSession:
    """Thin proxy that reconciles effective providers after ``run`` without creating a reference cycle."""

    __slots__ = ("_session", "_requested_providers", "__weakref__")

    def __init__(
        self,
        session: object,
        requested_providers: tuple[str, ...],
    ) -> None:
        self._session = session
        self._requested_providers = requested_providers

    def run(self, *args: object, **kwargs: object) -> Sequence[object]:
        run_fn = cast(Callable[..., Sequence[object]], getattr(self._session, "run"))
        return _run_with_reconciliation(
            self, run_fn, self._requested_providers, args, kwargs
        )

    def __getattr__(self, name: str) -> object:
        return getattr(self._session, name)


def _can_swap_session_class(session: object) -> bool:
    cls = type(session)
    if not inspect.isfunction(getattr(cls, "run", None)):
        return False
    instance_dict = getattr(session, "__dict__", None)
    if not isinstance(instance_dict, dict):
        return False
    return "run" not in instance_dict


def _install_run_hooks(
    session: object,
    *,
    serialize: bool,
    requested_providers: Sequence[OnnxProviderSpec] | None,
) -> object:
    """Install cycle-free DirectML serialization and/or provider observation on ``session.run``."""
    requested_tuple = (
        tuple(_provider_name(spec) for spec in requested_providers)
        if requested_providers is not None
        else None
    )
    if requested_tuple == ():
        requested_tuple = None
    if not serialize and requested_tuple is None:
        return session

    if isinstance(session, _SerializedRunSession):
        if requested_tuple is not None and session._requested_providers is None:
            session._requested_providers = requested_tuple
        return session
    if isinstance(session, _ObservedRunSession):
        if serialize:
            return _SerializedRunSession(
                session._session,
                threading.Lock(),
                session._requested_providers or requested_tuple,
            )
        return session

    original_run = getattr(session, "run", None)
    if not callable(original_run):
        return session

    lock = getattr(session, "_koma_run_lock", None) if serialize else None
    if serialize and lock is None:
        lock = threading.Lock()

    if _can_swap_session_class(session):
        set_lock = False
        set_requested = False
        try:
            if serialize and getattr(session, "_koma_run_lock", None) is None:
                setattr(session, "_koma_run_lock", lock)
                set_lock = True
            if (
                requested_tuple is not None
                and getattr(session, "_koma_requested_providers", None) is None
            ):
                setattr(session, "_koma_requested_providers", requested_tuple)
                set_requested = True
            session.__class__ = _get_instrumented_session_class(type(session))  # type: ignore[assignment]
            return session
        except (AttributeError, TypeError):
            if set_lock:
                delattr(session, "_koma_run_lock")
            if set_requested:
                delattr(session, "_koma_requested_providers")

    if serialize:
        assert lock is not None
        return _SerializedRunSession(session, lock, requested_tuple)
    assert requested_tuple is not None
    return _ObservedRunSession(session, requested_tuple)


def _install_run_observer(
    session: object,
    requested_providers: Sequence[OnnxProviderSpec],
) -> object:
    """Reconcile and record effective providers around every ``session.run`` call."""
    return _install_run_hooks(
        session,
        serialize=False,
        requested_providers=requested_providers,
    )


def _install_run_exclusion(session: object) -> object:
    """Serialize ``run`` on a session whose provider allows one call at a time.

    DirectML accepts a single Run per session; the guard belongs to the
    session, so unrelated sessions keep running concurrently. Installation
    is atomic: ``run`` is replaced before ``_koma_run_lock`` is published,
    and if the session rejects attribute mutation we roll back any partial
    write and return a ``_SerializedRunSession`` adapter instead of handing
    out an unprotected session.
    """
    if isinstance(session, _SerializedRunSession):
        return session
    if getattr(session, "_koma_run_lock", None) is not None:
        return session
    original_run = getattr(session, "run", None)
    if not callable(original_run):
        return session
    lock = threading.Lock()
    run = cast(Callable[..., Sequence[object]], original_run)

    def serialized_run(*args: object, **kwargs: object) -> Sequence[object]:
        with lock:
            return run(*args, **kwargs)

    try:
        setattr(session, "run", serialized_run)
    except (AttributeError, TypeError):
        return _SerializedRunSession(session, lock)

    try:
        setattr(session, "_koma_run_lock", lock)
    except (AttributeError, TypeError):
        # A writable slot may hold the only copy of run. Restore it before wrapping.
        setattr(session, "run", original_run)
        return _SerializedRunSession(session, lock)

    return session


def _track_onnx_session(
    session: ort.InferenceSession,
    *,
    requested_providers: Sequence[OnnxProviderSpec] | None = None,
) -> ort.InferenceSession:
    uses_directml = DIRECTML_PROVIDER in _session_provider_names(session)
    tracked: object = _install_run_hooks(
        session,
        serialize=uses_directml,
        requested_providers=requested_providers,
    )
    try:
        with _LIVE_ONNX_SESSIONS_LOCK:
            _LIVE_ONNX_SESSIONS.add(cast(ort.InferenceSession, tracked))
    except TypeError:
        pass
    return cast(ort.InferenceSession, tracked)


def count_live_onnx_sessions() -> int:
    with _LIVE_ONNX_SESSIONS_LOCK:
        return len(_LIVE_ONNX_SESSIONS)

type FloatArray = NDArray[np.float32]
type SpatialShape = tuple[int, int]

_ORT_ERROR_NAMES: tuple[str, ...] = (
    "Fail",
    "InvalidArgument",
    "NoSuchFile",
    "NoModel",
    "EngineError",
    "RuntimeException",
    "InvalidProtobuf",
    "ModelLoaded",
    "NotImplemented",
    "InvalidGraph",
    "EPFail",
)

_OOM_MARKERS: tuple[str, ...] = (
    "allocate memory",
    "out of memory",
    "bfc_arena",
    "cuda_error_out_of_memory",
    "cudnn_status_alloc_failed",
)


def _runtime_error_types() -> tuple[type[Exception], ...]:
    module = importlib.import_module(
        "onnxruntime.capi.onnxruntime_pybind11_state"
    )
    errors: list[type[Exception]] = []

    for name in _ORT_ERROR_NAMES:
        candidate: object = getattr(module, name, None)
        if isinstance(candidate, type) and issubclass(candidate, Exception):
            errors.append(cast(type[Exception], candidate))

    return tuple(errors)


ONNX_RUNTIME_ERRORS: tuple[type[Exception], ...] = _runtime_error_types()


class OutputRange(StrEnum):
    ZERO_ONE = "zero_one"
    MINUS_ONE_ONE = "minus_one_one"
    ZERO_255 = "zero_255"


class OnnxInputLike(Protocol):
    @property
    def name(self) -> str: ...

    @property
    def shape(self) -> Sequence[int | str | None]: ...


class OnnxTensorMetadata(OnnxInputLike, Protocol):
    @property
    def type(self) -> str: ...


class OnnxModelMetadata(Protocol):
    @property
    def custom_metadata_map(self) -> Mapping[str, str]: ...


class OnnxSession(Protocol):
    def get_inputs(self) -> Sequence[OnnxTensorMetadata]: ...

    def get_outputs(self) -> Sequence[OnnxTensorMetadata]: ...

    def get_modelmeta(self) -> OnnxModelMetadata: ...

    def run(
        self,
        output_names: Sequence[str] | None,
        input_feed: Mapping[str, FloatArray],
    ) -> Sequence[object]: ...


def is_out_of_memory_error(exc: BaseException) -> bool:
    message = str(exc).lower()
    return any(marker in message for marker in _OOM_MARKERS)


def translate_inference_error(
    exc: Exception,
    *,
    model_key: str,
) -> InferenceError:
    if is_out_of_memory_error(exc):
        return GpuOutOfMemoryError(
            f"{model_key}: memory allocation failed during inference"
        )
    return InferenceError(f"{model_key}: ONNX inference failed")


def _channels_of(shape: Sequence[int | str | None]) -> int | None:
    if len(shape) != 4:
        return None
    channels = shape[1]
    return channels if isinstance(channels, int) else None


def resolve_image_and_mask_inputs(
    inputs: Sequence[OnnxInputLike],
) -> tuple[str, str]:
    if len(inputs) != 2:
        raise IncompatibleModelError(
            "Inpainting requires exactly two NCHW inputs"
        )

    names = [meta.name for meta in inputs]
    if len(set(names)) != 2 or any(not name for name in names):
        raise IncompatibleModelError("ONNX input names must be distinct")

    def role(meta: OnnxInputLike) -> str | None:
        lowered = meta.name.lower()
        named_role: str | None = None

        if "mask" in lowered:
            named_role = "mask"
        elif "image" in lowered or "img" in lowered:
            named_role = "image"

        channels = _channels_of(meta.shape)
        channel_role = (
            {1: "mask", 3: "image"}.get(channels) if channels is not None else None
        )

        if (
            named_role is not None
            and channel_role is not None
            and named_role != channel_role
        ):
            raise IncompatibleModelError(
                "ONNX input name conflicts with its channel count"
            )

        return named_role or channel_role

    first_role, second_role = role(inputs[0]), role(inputs[1])

    if first_role == "image" and second_role in {"mask", None}:
        return names[0], names[1]
    if first_role == "mask" and second_role in {"image", None}:
        return names[1], names[0]
    if first_role is None and second_role == "mask":
        return names[0], names[1]
    if first_role is None and second_role == "image":
        return names[1], names[0]

    raise IncompatibleModelError(
        "Cannot unambiguously identify image and mask inputs"
    )


def fixed_spatial_shape(
    inputs: Sequence[OnnxInputLike],
    input_name: str,
) -> SpatialShape | None:
    for meta in inputs:
        if meta.name != input_name:
            continue

        if len(meta.shape) != 4:
            raise IncompatibleModelError("Expected a rank-four NCHW input")

        height, width = meta.shape[2], meta.shape[3]
        height_fixed = isinstance(height, int)
        width_fixed = isinstance(width, int)

        if height_fixed != width_fixed:
            raise IncompatibleModelError(
                "Partially fixed spatial dimensions are unsupported"
            )

        if isinstance(height, int) and isinstance(width, int):
            if height <= 0 or width <= 0:
                raise IncompatibleModelError(
                    "Fixed spatial dimensions must be positive"
                )
            return height, width

        return None

    raise IncompatibleModelError("Requested ONNX input does not exist")


def chw_output_to_hwc(output: FloatArray) -> FloatArray:
    if output.dtype != np.float32:
        raise InvalidModelOutputError("Model output must be float32")

    if output.ndim == 4:
        if output.shape[0] != 1 or output.shape[1] != 3:
            raise InvalidModelOutputError(
                f"Expected output (1, 3, H, W); got {output.shape}"
            )
        result = output[0].transpose(1, 2, 0)
    elif output.ndim == 3:
        is_chw = output.shape[0] == 3
        is_hwc = output.shape[2] == 3

        if is_chw == is_hwc:
            raise InvalidModelOutputError(
                f"Ambiguous or invalid output layout: {output.shape}"
            )

        result = output.transpose(1, 2, 0) if is_chw else output
    else:
        raise InvalidModelOutputError(
            f"Unsupported model output shape: {output.shape}"
        )

    if result.shape[0] == 0 or result.shape[1] == 0:
        raise InvalidModelOutputError("Model output has empty dimensions")
    if not np.isfinite(result).all():
        raise InvalidModelOutputError("Model output contains NaN or infinity")

    return np.ascontiguousarray(result)


def output_to_u8(output: FloatArray, output_range: OutputRange) -> NDArray[np.uint8]:
    if output.size == 0 or not np.isfinite(output).all():
        raise InvalidModelOutputError("Model output is empty or non-finite")

    scaled = output.copy()
    if output_range is OutputRange.ZERO_ONE:
        np.clip(scaled, 0.0, 1.0, out=scaled)
        scaled *= np.float32(255.0)
    elif output_range is OutputRange.MINUS_ONE_ONE:
        np.clip(scaled, -1.0, 1.0, out=scaled)
        scaled += np.float32(1.0)
        scaled *= np.float32(127.5)
    else:
        np.clip(scaled, 0.0, 255.0, out=scaled)

    np.rint(scaled, out=scaled)
    return scaled.astype(np.uint8)


def _validate_input_metadata(
    meta: OnnxTensorMetadata,
    *,
    expected_channels: int,
) -> None:
    if meta.type != "tensor(float)" or len(meta.shape) != 4:
        raise IncompatibleModelError("Inputs must be float32 NCHW tensors")

    batch, channels = meta.shape[:2]
    if isinstance(batch, int) and batch != 1:
        raise IncompatibleModelError("Only batch size one is supported")
    if isinstance(channels, int) and channels != expected_channels:
        raise IncompatibleModelError("Unexpected ONNX input channel count")


@dataclass(frozen=True, slots=True)
class LoadedImageMaskModel:
    session: OnnxSession
    image_input: str
    mask_input: str
    fixed_hw: SpatialShape | None
    output_name: str
    output_range: OutputRange


_TENSORRT_PROVIDER = "TensorrtExecutionProvider"


def _provider_name(spec: OnnxProviderSpec) -> str:
    return spec if isinstance(spec, str) else spec[0]


def _is_cpu_only_providers(providers: Sequence[OnnxProviderSpec]) -> bool:
    names = [_provider_name(spec) for spec in providers]
    return bool(names) and all(name == _CPU_PROVIDER for name in names)


_DENORMAL_AS_ZERO_CONFIG_KEY = "session.set_denormal_as_zero"


def build_default_session_options() -> ort.SessionOptions:
    """Fresh SessionOptions with env-configured thread limits.

    ``MINI_BACKEND_INTRA_OP_THREADS`` / ``MINI_BACKEND_INTER_OP_THREADS``
    are read at call time; absent, malformed, or non-positive values leave
    ORT's defaults untouched. A new instance is returned per call, so every
    session creation is independent.
    """
    options = ort.SessionOptions()
    options.add_session_config_entry(_DENORMAL_AS_ZERO_CONFIG_KEY, "1")
    intra = env_thread_limit(INTRA_OP_THREADS_ENV)
    if intra is not None:
        options.intra_op_num_threads = intra
    inter = env_thread_limit(INTER_OP_THREADS_ENV)
    if inter is not None:
        options.inter_op_num_threads = inter
    options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    return options


_CPU_PROVIDER = "CPUExecutionProvider"


class SessionProviderStatus(StrEnum):
    """Distinguishable outcomes of requested vs active ONNX execution providers."""

    MATCHED = "matched"
    DEGRADED_GPU = "degraded_gpu"
    FALLBACK_TO_CPU = "fallback_to_cpu"


@dataclass(frozen=True, slots=True)
class SessionProviderReport:
    status: SessionProviderStatus
    requested_providers: tuple[str, ...]
    active_providers: tuple[str, ...]
    unavailable_providers: tuple[str, ...]
    session_id: int | None = None


@dataclass(frozen=True, slots=True)
class ProviderReportsSummary:
    status: SessionProviderStatus | None
    active_providers: tuple[str, ...]
    unavailable_providers: tuple[str, ...]


class _ProviderReportCollector:
    """Thread-safe, task-scoped collector for executed ONNX session provider reports."""

    __slots__ = ("_lock", "_reports", "_failed_entries", "_parent")

    def __init__(self, parent: _ProviderReportCollector | None = None) -> None:
        self._lock = threading.Lock()
        self._reports: list[SessionProviderReport] = []
        self._failed_entries: list[tuple[BaseException | None, SessionProviderReport]] = []
        self._parent = parent

    def record(
        self,
        report: SessionProviderReport,
        *,
        failed: bool = False,
        error: BaseException | None = None,
    ) -> None:
        with self._lock:
            self._reports.append(report)
            if failed or error is not None:
                self._failed_entries.append((error, report))
        if self._parent is not None:
            self._parent.record(report, failed=failed, error=error)

    def snapshot(self) -> tuple[SessionProviderReport, ...]:
        with self._lock:
            return tuple(self._reports)

    def failed_snapshot(self) -> tuple[SessionProviderReport, ...]:
        with self._lock:
            return tuple(report for _, report in self._failed_entries)

    def failed_report_for_exception(
        self, error: BaseException
    ) -> SessionProviderReport | None:
        """Return the failed session report causally linked to ``error``, respecting ``__suppress_context__``."""
        with self._lock:
            entries = tuple(self._failed_entries)
        if not entries:
            return None
        for current in iter_exception_chain(error):
            for recorded_error, report in reversed(entries):
                if recorded_error is current:
                    return report
        return None


_ACTIVE_PROVIDER_COLLECTOR: ContextVar[_ProviderReportCollector | None] = ContextVar(
    "koma_active_onnx_provider_collector",
    default=None,
)


@contextmanager
def capture_onnx_provider_reports() -> Iterator[_ProviderReportCollector]:
    """Capture executed ONNX session provider reports within the current async task/thread."""
    parent = _ACTIVE_PROVIDER_COLLECTOR.get()
    collector = _ProviderReportCollector(parent=parent)
    token = _ACTIVE_PROVIDER_COLLECTOR.set(collector)
    try:
        yield collector
    finally:
        _ACTIVE_PROVIDER_COLLECTOR.reset(token)


def record_session_provider_report(
    report: SessionProviderReport,
    *,
    failed: bool = False,
    error: BaseException | None = None,
) -> None:
    collector = _ACTIVE_PROVIDER_COLLECTOR.get()
    if collector is not None:
        collector.record(report, failed=failed, error=error)


def _store_session_provider_report(
    session: object, report: SessionProviderReport
) -> None:
    try:
        with _SESSION_PROVIDER_REPORTS_LOCK:
            _SESSION_PROVIDER_REPORTS[session] = report
    except TypeError:
        pass


def get_session_provider_report(session: object) -> SessionProviderReport | None:
    try:
        with _SESSION_PROVIDER_REPORTS_LOCK:
            return _SESSION_PROVIDER_REPORTS.get(session)
    except TypeError:
        return None


def _reconcile_session_report(
    session: object,
    requested_providers: Sequence[OnnxProviderSpec],
    *,
    failed: bool = False,
    error: BaseException | None = None,
) -> SessionProviderReport | None:
    """Re-inspect a session's active EPs after ``run``, update its stored report, and record execution.

    Observation failures (e.g. ``get_providers()`` raising on a disposed session) are logged
    and never replace the return value or exception of ``run()``.
    """
    is_failed = failed or error is not None
    try:
        report = inspect_session_providers(
            requested_providers,
            session,
            session_id=id(session),
        )
        if report is None:
            return None
        previous = get_session_provider_report(session)
        _store_session_provider_report(session, report)
        if previous is not None and (
            previous.status is not report.status
            or previous.active_providers != report.active_providers
        ):
            logger.warning(
                "onnx.session_provider_changed",
                extra={
                    "previous_status": previous.status.value,
                    "provider_status": report.status.value,
                    "requested_providers": list(report.requested_providers),
                    "previous_active_providers": list(previous.active_providers),
                    "active_providers": list(report.active_providers),
                    "unavailable_providers": list(report.unavailable_providers),
                },
            )
        record_session_provider_report(report, failed=is_failed, error=error)
        return report
    except Exception:  # noqa: BLE001 — observer must never mask run() result or exception
        logger.warning(
            "onnx.session_provider_reconcile_failed",
            extra={
                "requested_providers": [
                    _provider_name(spec) for spec in requested_providers
                ],
                "run_failed": is_failed,
            },
            exc_info=True,
        )
        return None


def summarize_provider_reports(
    reports: Sequence[SessionProviderReport],
) -> ProviderReportsSummary:
    """Aggregate one or more executed session provider reports into a coherent stage summary."""
    if not reports:
        return ProviderReportsSummary(
            status=None,
            active_providers=(),
            unavailable_providers=(),
        )
    active: list[str] = []
    raw_unavailable: list[str] = []
    any_fallback = False
    any_degraded = False
    for report in reports:
        if report.status is SessionProviderStatus.FALLBACK_TO_CPU:
            any_fallback = True
        elif report.status is SessionProviderStatus.DEGRADED_GPU:
            any_degraded = True
        for name in report.active_providers:
            if name not in active:
                active.append(name)
        for name in report.unavailable_providers:
            if name not in raw_unavailable:
                raw_unavailable.append(name)

    active_set = set(active)
    unavailable = tuple(name for name in raw_unavailable if name not in active_set)
    has_active_gpu = any(name != _CPU_PROVIDER for name in active)

    if any_fallback and not has_active_gpu:
        status = SessionProviderStatus.FALLBACK_TO_CPU
    elif any_fallback or any_degraded:
        status = SessionProviderStatus.DEGRADED_GPU
    else:
        status = SessionProviderStatus.MATCHED

    return ProviderReportsSummary(
        status=status,
        active_providers=tuple(active),
        unavailable_providers=unavailable,
    )


def inspect_session_providers(
    requested: Sequence[OnnxProviderSpec],
    session: object,
    *,
    session_id: int | None = None,
) -> SessionProviderReport | None:
    """Classify whether requested EPs stayed active, degraded to another GPU EP, or fell back to CPU."""
    get_providers = getattr(session, "get_providers", None)
    if not callable(get_providers):
        return None
    requested_names = tuple(_provider_name(spec) for spec in requested)
    active_names = _session_provider_order(session)
    active_set = set(active_names)
    unavailable = tuple(
        name for name in requested_names if name != _CPU_PROVIDER and name not in active_set
    )
    requested_gpu = any(name != _CPU_PROVIDER for name in requested_names)
    active_gpu = any(name != _CPU_PROVIDER for name in active_names)
    if not unavailable:
        status = SessionProviderStatus.MATCHED
    elif requested_gpu and not active_gpu:
        status = SessionProviderStatus.FALLBACK_TO_CPU
    else:
        status = SessionProviderStatus.DEGRADED_GPU
    return SessionProviderReport(
        status=status,
        requested_providers=requested_names,
        active_providers=active_names,
        unavailable_providers=unavailable,
        session_id=id(session) if session_id is None else session_id,
    )


def _unavailable_providers(
    requested: Sequence[OnnxProviderSpec], session: object
) -> list[str] | None:
    report = inspect_session_providers(requested, session)
    if report is None:
        return None
    return list(report.unavailable_providers)


def _settle_graph_cache(
    graph_cache_file: Path | None,
    requested: Sequence[OnnxProviderSpec],
    session: object,
) -> None:
    if graph_cache_file is None or is_final_graph_cache(graph_cache_file):
        return
    if _unavailable_providers(requested, session):
        load_guard_and_purge(graph_cache_file)
        return
    promote_graph_cache(graph_cache_file)


def _log_session_created(
    model_path: str,
    load_path: str,
    requested: Sequence[OnnxProviderSpec],
    session: object,
) -> SessionProviderReport | None:
    report = inspect_session_providers(requested, session, session_id=id(session))
    if report is None:
        return None
    _store_session_provider_report(session, report)
    payload = {
        "model_path": model_path,
        "graph_cache_hit": load_path != model_path,
        "requested_providers": list(report.requested_providers),
        "active_providers": list(report.active_providers),
        "provider_status": report.status.value,
    }
    logger.info("onnx.session_created", extra=payload)
    if report.unavailable_providers:
        logger.warning(
            "onnx.session_provider_unavailable",
            extra={
                **payload,
                "unavailable_providers": list(report.unavailable_providers),
            },
        )
    return report


def create_session_with_trt_fallback(
    model_path: str,
    providers: Sequence[OnnxProviderSpec],
    sess_options: ort.SessionOptions | None = None,
    session_factory: Callable[..., ort.InferenceSession] | None = None,
) -> ort.InferenceSession:
    """Create an ONNX session, degrading TensorRT once on failure.

    The device layer trusts ORT's provider list, so a stock install without
    a usable TensorRT runtime can fail here even though CUDA would work.
    When TensorRT is requested and creation fails, retry exactly once with
    it filtered out; any other failure — or a failed retry — propagates the
    original error. Broad ``Exception`` is deliberate: provider
    unavailability surfaces as errors outside ONNX_RUNTIME_ERRORS too.
    ``session_factory`` lets a caller keep the construction resolved through
    its own patchable ``ort`` name (consumer-module monkeypatch seams).

    When ``sess_options`` is None a default SessionOptions with the
    env-configured thread limits and ``ORT_ENABLE_ALL`` graph optimization
    (``build_default_session_options``) is passed to both the primary
    construction and the degraded retry, so every session-creation site
    inherits CPU thread control without per-site edits. With no explicit
    options, CPU and CUDA loads also get a compiled-graph cache path assigned
    (``apply_graph_cache``); a failed construct with that path retries once
    without it after purging the cache entry, and a second failure raises
    the original error — same doctrine as the TRT degradation below.
    """
    construct = (
        session_factory if session_factory is not None else ort.InferenceSession
    )
    resolved_options = (
        sess_options if sess_options is not None else build_default_session_options()
    )
    if sess_options is None and _is_cpu_only_providers(providers):
        resolved_options.enable_cpu_mem_arena = False
        resolved_options.enable_mem_pattern = False
    provider_names = {_provider_name(spec) for spec in providers}
    uses_directml = DIRECTML_PROVIDER in provider_names
    prepare_onnx_session_options(resolved_options, providers)
    model_file = Path(model_path)
    if sess_options is None and not uses_directml:
        apply_graph_cache(model_file, providers, resolved_options)
    assigned_cache: str = getattr(resolved_options, "optimized_model_filepath", "")
    graph_cache_file = Path(assigned_cache) if assigned_cache else None
    load_path = model_path
    original_level = getattr(resolved_options, "graph_optimization_level", None)
    if graph_cache_file is not None and is_final_graph_cache(graph_cache_file):
        load_path = str(graph_cache_file)
        resolved_options.optimized_model_filepath = ""
        resolved_options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_DISABLE_ALL
    try:
        session = construct(
            load_path,
            sess_options=resolved_options,
            providers=list(providers),
        )
        _settle_graph_cache(graph_cache_file, providers, session)
        session = _track_onnx_session(session, requested_providers=providers)
        _log_session_created(model_path, load_path, providers, session)
        return session
    except Exception as exc:
        if graph_cache_file is not None and graph_cache_file.exists():
            load_guard_and_purge(graph_cache_file)
            logger.warning(
                "onnx.graph_cache.load_retried_without_cache",
                extra={
                    "model_path": model_path,
                    "cache_file": str(graph_cache_file),
                    "error": str(exc),
                },
            )
            resolved_options.optimized_model_filepath = ""
            if original_level is not None:
                resolved_options.graph_optimization_level = original_level
            try:
                session = construct(
                    model_path,
                    sess_options=resolved_options,
                    providers=list(providers),
                )
                session = _track_onnx_session(session, requested_providers=providers)
                _log_session_created(model_path, model_path, providers, session)
                return session
            except Exception as retry_exc:
                raise exc from retry_exc
        if _TENSORRT_PROVIDER not in {_provider_name(spec) for spec in providers}:
            raise
        degraded = [
            spec for spec in providers if _provider_name(spec) != _TENSORRT_PROVIDER
        ]
        if not degraded:
            raise
        logger.warning(
            "onnx.session_provider_degraded",
            extra={
                "model_path": model_path,
                "dropped_provider": _TENSORRT_PROVIDER,
                "degraded_providers": degraded,
                "error": str(exc),
            },
        )
        try:
            session = construct(
                model_path,
                sess_options=resolved_options,
                providers=degraded,
            )
            session = _track_onnx_session(session, requested_providers=providers)
            _log_session_created(model_path, model_path, providers, session)
            return session
        except Exception as retry_exc:
            raise exc from retry_exc


class ImageMaskOnnxModel:
    """Lazily-loaded, thread-safe ONNX session with (image, mask) inputs.

    Loading (including file existence) is deferred to the first
    ``load``/``run`` so that constructing an inpainter inside a request
    handler never blocks the event loop.
    """

    __slots__ = (
        "_default_output_range",
        "_loaded",
        "_lock",
        "_model_key",
        "_path",
        "_providers",
    )

    def __init__(
        self,
        path: Path | str,
        providers: Sequence[OnnxProviderSpec],
        *,
        model_key: str,
        output_range: OutputRange = OutputRange.ZERO_ONE,
    ) -> None:
        if not providers or any(not provider for provider in providers):
            raise ValueError("At least one non-empty ONNX provider is required")

        self._path = Path(path)
        self._providers = tuple(providers)
        self._model_key = model_key
        self._default_output_range = output_range
        self._lock = threading.Lock()
        self._loaded: LoadedImageMaskModel | None = None

    def load(self) -> LoadedImageMaskModel:
        with self._lock:
            if self._loaded is not None:
                return self._loaded

            if not self._path.is_file():
                raise ModelNotInstalledError(
                    f"{self._model_key}: model file is unavailable"
                )

            try:
                session = cast(
                    OnnxSession,
                    create_session_with_trt_fallback(
                        str(self._path),
                        self._providers,
                    ),
                )
            except ONNX_RUNTIME_ERRORS as exc:
                msg = str(exc).lower()
                if (
                    "notimplemented" in msg
                    or "not_implemented" in msg
                    or "could not find an implementation" in msg
                ) and ("cos(" in msg or "sin(" in msg or "double" in msg):
                    from models.onnx_f32_patch import ensure_float32_cast_onnx  # noqa: PLC0415

                    patched_path = ensure_float32_cast_onnx(self._path)
                    if patched_path != self._path:
                        try:
                            session = cast(
                                OnnxSession,
                                create_session_with_trt_fallback(
                                    str(patched_path),
                                    self._providers,
                                ),
                            )
                        except ONNX_RUNTIME_ERRORS as retry_exc:
                            if is_out_of_memory_error(retry_exc):
                                raise GpuOutOfMemoryError(
                                    f"{self._model_key}: memory allocation failed while loading"
                                ) from retry_exc
                            raise IncompatibleModelError(
                                f"{self._model_key}: failed to load ONNX graph"
                            ) from retry_exc
                    else:
                        raise IncompatibleModelError(
                            f"{self._model_key}: failed to load ONNX graph"
                        ) from exc
                elif is_out_of_memory_error(exc):
                    raise GpuOutOfMemoryError(
                        f"{self._model_key}: memory allocation failed while loading"
                    ) from exc
                else:
                    raise IncompatibleModelError(
                        f"{self._model_key}: failed to load ONNX graph"
                    ) from exc

            inputs = session.get_inputs()
            image_input, mask_input = resolve_image_and_mask_inputs(inputs)
            by_name = {meta.name: meta for meta in inputs}

            _validate_input_metadata(
                by_name[image_input],
                expected_channels=3,
            )
            _validate_input_metadata(
                by_name[mask_input],
                expected_channels=1,
            )

            image_hw = fixed_spatial_shape(inputs, image_input)
            mask_hw = fixed_spatial_shape(inputs, mask_input)

            if image_hw is not None and mask_hw is not None and image_hw != mask_hw:
                raise IncompatibleModelError(
                    "Image and mask fixed dimensions do not match"
                )

            metadata = session.get_modelmeta().custom_metadata_map
            output_name = metadata.get("inpainting.output_name")
            outputs = session.get_outputs()

            if output_name is None:
                if len(outputs) != 1:
                    raise IncompatibleModelError(
                        "Multiple outputs require inpainting.output_name metadata"
                    )
                output_name = outputs[0].name

            output_meta = next(
                (meta for meta in outputs if meta.name == output_name),
                None,
            )
            if output_meta is None or output_meta.type != "tensor(float)":
                raise IncompatibleModelError(
                    "Selected model output must be a float32 tensor"
                )

            declared_range = metadata.get(
                "inpainting.output_range",
                self._default_output_range.value,
            )
            try:
                output_range = OutputRange(declared_range)
            except ValueError as exc:
                raise IncompatibleModelError(
                    "Invalid inpainting.output_range metadata"
                ) from exc

            loaded = LoadedImageMaskModel(
                session=session,
                image_input=image_input,
                mask_input=mask_input,
                fixed_hw=image_hw or mask_hw,
                output_name=output_name,
                output_range=output_range,
            )
            self._loaded = loaded

            logger.info(
                "onnx.session_loaded",
                extra={
                    "model_key": self._model_key,
                    "providers": self._providers,
                },
            )
            return loaded

    def run(
        self,
        image_nchw: FloatArray,
        mask_nchw: FloatArray,
        *,
        loaded: LoadedImageMaskModel | None = None,
    ) -> FloatArray:
        active = loaded if loaded is not None else self.load()

        if (
            image_nchw.dtype != np.float32
            or mask_nchw.dtype != np.float32
            or image_nchw.ndim != 4
            or mask_nchw.ndim != 4
            or image_nchw.shape[:2] != (1, 3)
            or mask_nchw.shape[:2] != (1, 1)
            or image_nchw.shape[2:] != mask_nchw.shape[2:]
            or min(image_nchw.shape[2:]) <= 0
        ):
            raise InferenceError("Invalid image/mask inference tensor contract")

        spatial_shape = (image_nchw.shape[2], image_nchw.shape[3])
        if active.fixed_hw is not None and spatial_shape != active.fixed_hw:
            raise InferenceError("Inference dimensions do not match the ONNX graph")

        try:
            outputs = active.session.run(
                [active.output_name],
                {
                    active.image_input: np.ascontiguousarray(image_nchw),
                    active.mask_input: np.ascontiguousarray(mask_nchw),
                },
            )
        except ONNX_RUNTIME_ERRORS as exc:
            raise translate_inference_error(
                exc,
                model_key=self._model_key,
            ) from exc

        if len(outputs) != 1:
            raise InvalidModelOutputError(
                f"{self._model_key}: expected one selected output"
            )

        raw = outputs[0]
        if not isinstance(raw, np.ndarray):
            raise InvalidModelOutputError(
                f"{self._model_key}: output is not a NumPy tensor"
            )

        output = chw_output_to_hwc(cast(FloatArray, raw))
        if output.shape[:2] != spatial_shape:
            raise InvalidModelOutputError(
                f"{self._model_key}: output spatial dimensions changed"
            )
        return output

    def release(self) -> None:
        """Drop this owner's session reference without invalidating active snapshots."""
        with self._lock:
            previous = self._loaded
            self._loaded = None
        del previous


_MAX_ONNX_SCAN_DEPTH = 32
_TENSOR_DATA_LOCATION_EXTERNAL = 1


def _read_varint(buf: memoryview, pos: int, end: int) -> tuple[int, int]:
    result = 0
    shift = 0
    while pos < end:
        byte = buf[pos]
        pos += 1
        result |= (byte & 0x7F) << shift
        if not (byte & 0x80):
            return result, pos
        shift += 7
        if shift >= 64:
            raise RuntimeError("Malformed ONNX protobuf: varint overflow.")
    raise RuntimeError("Malformed ONNX protobuf: truncated varint.")


def _skip_field(buf: memoryview, pos: int, end: int, wire_type: int) -> int:
    if wire_type == 0:
        _, pos = _read_varint(buf, pos, end)
        return pos
    if wire_type == 1:
        if pos + 8 > end:
            raise RuntimeError("Malformed ONNX protobuf: truncated 64-bit field.")
        return pos + 8
    if wire_type == 2:
        length, pos = _read_varint(buf, pos, end)
        if pos + length > end:
            raise RuntimeError("Malformed ONNX protobuf: truncated length-delimited field.")
        return pos + length
    if wire_type == 5:
        if pos + 4 > end:
            raise RuntimeError("Malformed ONNX protobuf: truncated 32-bit field.")
        return pos + 4
    raise RuntimeError(f"Malformed ONNX protobuf: unsupported wire type {wire_type}.")


def _iter_proto_fields(buf: memoryview, start: int, end: int):
    pos = start
    while pos < end:
        tag, pos = _read_varint(buf, pos, end)
        field_num = tag >> 3
        wire_type = tag & 0x07
        if field_num == 0:
            raise RuntimeError("Malformed ONNX protobuf: zero field number.")
        if wire_type == 2:
            length, val_start = _read_varint(buf, pos, end)
            val_end = val_start + length
            if val_end > end:
                raise RuntimeError("Malformed ONNX protobuf: truncated submessage.")
            yield field_num, wire_type, val_start, val_end
            pos = val_end
        elif wire_type == 0:
            val, next_pos = _read_varint(buf, pos, end)
            yield field_num, wire_type, val, 0
            pos = next_pos
        else:
            pos = _skip_field(buf, pos, end, wire_type)


def _check_tensor_proto(buf: memoryview, start: int, end: int) -> None:
    for field_num, wire_type, val_a, _val_b in _iter_proto_fields(buf, start, end):
        if field_num == 14 and wire_type == 0 and val_a == _TENSOR_DATA_LOCATION_EXTERNAL:
            raise RuntimeError(
                "ONNX model declares external data references, which "
                "are not supported for models loaded by this service."
            )
        if field_num == 13 and wire_type == 2:
            raise RuntimeError(
                "ONNX model declares external_data entries, which "
                "are not supported for models loaded by this service."
            )


def _check_sparse_tensor_proto(buf: memoryview, start: int, end: int) -> None:
    for field_num, wire_type, val_a, val_b in _iter_proto_fields(buf, start, end):
        if field_num in (1, 2) and wire_type == 2:
            _check_tensor_proto(buf, val_a, val_b)


def _check_attribute_proto(buf: memoryview, start: int, end: int, depth: int) -> None:
    for field_num, wire_type, val_a, val_b in _iter_proto_fields(buf, start, end):
        if wire_type != 2:
            continue
        if field_num in (5, 10):
            _check_tensor_proto(buf, val_a, val_b)
        elif field_num in (22, 23):
            _check_sparse_tensor_proto(buf, val_a, val_b)
        elif field_num in (6, 11):
            _check_graph_proto(buf, val_a, val_b, depth + 1)


def _check_node_proto(buf: memoryview, start: int, end: int, depth: int) -> None:
    for field_num, wire_type, val_a, val_b in _iter_proto_fields(buf, start, end):
        if field_num == 5 and wire_type == 2:
            _check_attribute_proto(buf, val_a, val_b, depth)


def _check_graph_proto(buf: memoryview, start: int, end: int, depth: int) -> None:
    if depth > _MAX_ONNX_SCAN_DEPTH:
        raise RuntimeError("ONNX model exceeds maximum nested subgraph depth.")
    for field_num, wire_type, val_a, val_b in _iter_proto_fields(buf, start, end):
        if wire_type != 2:
            continue
        if field_num == 5:
            _check_tensor_proto(buf, val_a, val_b)
        elif field_num == 15:
            _check_sparse_tensor_proto(buf, val_a, val_b)
        elif field_num == 1:
            _check_node_proto(buf, val_a, val_b, depth)


def reject_external_data_references(model_bytes: bytes) -> None:
    """Refuse ONNX models that declare external data references without needing `onnx`."""
    if not model_bytes:
        raise RuntimeError("Empty ONNX model payload.")
    buf = memoryview(model_bytes)
    for field_num, wire_type, val_a, val_b in _iter_proto_fields(buf, 0, len(buf)):
        if field_num == 7 and wire_type == 2:
            _check_graph_proto(buf, val_a, val_b, 0)
