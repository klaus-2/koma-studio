from __future__ import annotations

import sys
from collections.abc import Iterator
from enum import StrEnum
from typing import Final, Literal

from typing_extensions import TypedDict

from models.errors import GpuOutOfMemoryError


class GpuRuntimeFallbackError(RuntimeError):
    """Typed device-runtime failure eligible for a single CPU fallback retry."""

    def __init__(self, message: str, *, code: str = "GPU_RUNTIME_ERROR") -> None:
        super().__init__(message)
        self.code = code


_MEMORY_ERROR_CODES: Final[frozenset[str]] = frozenset({"INSUFFICIENT_VRAM"})
_GPU_RUNTIME_FALLBACK_ERROR_CODES: Final[frozenset[str]] = frozenset(
    {"GPU_RUNTIME_ERROR", "GPU_DEVICE_ERROR", "ONNX_EP_FAIL"}
)


_MEMORY_ERROR_PATTERNS = (
    "bfc_arena::allocaterawinternal failed to allocate memory",
    "failed to allocate memory for requested buffer",
    "cuda out of memory",
    "cudnn_status_alloc_failed",
    "cublas_status_alloc_failed",
    "not enough memory",
    "insufficient memory",
    "unable to allocate",  # NumPy MemoryError: "Unable to allocate N MiB for array ..."
)

_GPU_RUNTIME_FALLBACK_PATTERNS = (
    "no kernel image is available",
    "cudaerrorinvalidptx",
    "invalid ptx",
    "cudnn_status_not_initialized",
    "cudnn_status_execution_failed",
    "cudnn_status_arch_mismatch",
)

_STAGE_LABELS: dict[str, str] = {
    "detect": "Text detection",
    "ocr": "OCR",
    "inpaint": "Image cleaning",
    "enhance": "Image enhancement",
    "segment": "Segmentation",
}


class RuntimeErrorDetail(TypedDict):
    error: str
    code: Literal["INSUFFICIENT_VRAM", "RUNTIME_ERROR"]
    stage: str
    stage_label: str
    model_key: str
    backend: Literal["gpu", "cpu"]
    cpu_fallback_attempted: bool
    cpu_fallback_error: str | None
    raw_detail: str
    log_path: str | None


def iter_exception_chain(error: BaseException) -> Iterator[BaseException]:
    seen: set[int] = set()
    current: BaseException | None = error
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        yield current
        if current.__cause__ is not None:
            current = current.__cause__
        elif current.__suppress_context__:
            current = None
        else:
            current = current.__context__


_iter_exception_chain = iter_exception_chain


def _error_code_of(error: BaseException) -> str | None:
    for attr in ("code", "error_code"):
        value = getattr(error, attr, None)
        if isinstance(value, str) and value:
            return value
    return None


def _is_loaded_torch_oom(error: BaseException) -> bool:
    torch_mod = sys.modules.get("torch")
    if torch_mod is None:
        return False
    oom_types: list[type[BaseException]] = []
    top_oom = getattr(torch_mod, "OutOfMemoryError", None)
    if isinstance(top_oom, type) and issubclass(top_oom, BaseException):
        oom_types.append(top_oom)
    cuda_mod = getattr(torch_mod, "cuda", None)
    cuda_oom = getattr(cuda_mod, "OutOfMemoryError", None) if cuda_mod is not None else None
    if isinstance(cuda_oom, type) and issubclass(cuda_oom, BaseException):
        oom_types.append(cuda_oom)
    return bool(oom_types) and isinstance(error, tuple(oom_types))


def _is_loaded_ort_ep_fail(error: BaseException) -> bool:
    ort_state = sys.modules.get("onnxruntime.capi.onnxruntime_pybind11_state")
    if ort_state is None:
        return False
    ep_fail = getattr(ort_state, "EPFail", None)
    return isinstance(ep_fail, type) and issubclass(ep_fail, BaseException) and isinstance(error, ep_fail)


def flatten_exception_message(error: BaseException) -> str:
    messages: list[str] = []
    for current in _iter_exception_chain(error):
        message = str(current).strip()
        if message and message not in messages:
            messages.append(message)
    return " | ".join(messages)


class GpuFallbackClassification(StrEnum):
    """Mutually exclusive GPU fallback classification for a runtime exception."""

    NONE = "none"
    OOM = "oom"
    RUNTIME = "runtime"


def _classify_typed_gpu_error(error: BaseException) -> GpuFallbackClassification:
    """Classify by explicit exception type or error code before any text heuristic."""
    for current in _iter_exception_chain(error):
        if isinstance(current, (MemoryError, GpuOutOfMemoryError)):
            return GpuFallbackClassification.OOM
        if _is_loaded_torch_oom(current):
            return GpuFallbackClassification.OOM
        code = _error_code_of(current)
        if code in _MEMORY_ERROR_CODES:
            return GpuFallbackClassification.OOM
        if isinstance(current, GpuRuntimeFallbackError):
            return GpuFallbackClassification.RUNTIME
        if _is_loaded_ort_ep_fail(current):
            return GpuFallbackClassification.RUNTIME
        if code in _GPU_RUNTIME_FALLBACK_ERROR_CODES:
            return GpuFallbackClassification.RUNTIME
    return GpuFallbackClassification.NONE


def classify_gpu_fallback_error(error: BaseException) -> GpuFallbackClassification:
    """Classify a failure for CPU fallback with typed/coded errors taking precedence over text."""
    typed = _classify_typed_gpu_error(error)
    if typed is not GpuFallbackClassification.NONE:
        return typed
    message = flatten_exception_message(error).lower()
    if any(pattern in message for pattern in _MEMORY_ERROR_PATTERNS):
        return GpuFallbackClassification.OOM
    if any(pattern in message for pattern in _GPU_RUNTIME_FALLBACK_PATTERNS):
        return GpuFallbackClassification.RUNTIME
    return GpuFallbackClassification.NONE


def is_insufficient_memory_error(error: BaseException) -> bool:
    return classify_gpu_fallback_error(error) is GpuFallbackClassification.OOM


def is_gpu_runtime_fallback_error(error: BaseException) -> bool:
    return classify_gpu_fallback_error(error) is GpuFallbackClassification.RUNTIME


def build_runtime_error_detail(
    *,
    error: BaseException,
    stage: str,
    model_key: str | None,
    used_gpu: bool,
    cpu_fallback_attempted: bool = False,
    cpu_fallback_error: BaseException | None = None,
    log_path: str | None = None,
) -> RuntimeErrorDetail:
    stage_label = _STAGE_LABELS.get(stage, stage)
    resolved_model = (model_key or "auto").strip() or "auto"
    raw_detail = flatten_exception_message(error)

    if used_gpu and is_insufficient_memory_error(error):
        if cpu_fallback_attempted and cpu_fallback_error is not None:
            error_message = (
                f"Out of VRAM while running the \"{stage_label}\" stage with model "
                f"\"{resolved_model}\" on the GPU. The app retried on CPU/RAM, but it "
                "could not finish either. The process stopped at this stage. "
                "Try a lighter model, reduce the image resolution, or use an API/Cloud model."
            )
        elif cpu_fallback_attempted:
            error_message = (
                f"Out of VRAM while running the \"{stage_label}\" stage with model "
                f"\"{resolved_model}\" on the GPU. The app retried on CPU/RAM, "
                "and the fallback could not be completed. The process stopped at this stage. "
                "Try another model, reduce the resolution, or use an API/Cloud model."
            )
        else:
            error_message = (
                f"Out of VRAM while running the \"{stage_label}\" stage with model "
                f"\"{resolved_model}\" on the GPU. The process stopped at this stage. "
                "Try another model, run on CPU, or use an API/Cloud model."
            )
        return {
            "error": error_message,
            "code": "INSUFFICIENT_VRAM",
            "stage": stage,
            "stage_label": stage_label,
            "model_key": resolved_model,
            "backend": "gpu",
            "cpu_fallback_attempted": cpu_fallback_attempted,
            "cpu_fallback_error": flatten_exception_message(cpu_fallback_error)
            if cpu_fallback_error is not None
            else None,
            "raw_detail": raw_detail,
            "log_path": log_path,
        }

    return {
        "error": raw_detail or f"Failed to run the \"{stage_label}\" stage.",
        "code": "RUNTIME_ERROR",
        "stage": stage,
        "stage_label": stage_label,
        "model_key": resolved_model,
        "backend": "gpu" if used_gpu else "cpu",
        "cpu_fallback_attempted": cpu_fallback_attempted,
        "cpu_fallback_error": flatten_exception_message(cpu_fallback_error)
        if cpu_fallback_error is not None
        else None,
        "raw_detail": raw_detail,
        "log_path": log_path,
    }
