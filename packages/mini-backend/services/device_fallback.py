"""Run a device-bound operation with a single GPU-OOM → CPU retry."""

from __future__ import annotations

import logging
import os
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Final

from core.cancellation import ExecutionCancelledError
from core.device import (
    DeviceInfo,
    build_cpu_device_info,
    release_gpu_memory,
    run_oom_transition_releasers,
)
from core.runtime_errors import is_gpu_runtime_fallback_error, is_insufficient_memory_error
from models.execution import InferenceBusyError
from models.onnx_utils import (
    SessionProviderStatus,
    capture_onnx_provider_reports,
    summarize_provider_reports,
)

logger = logging.getLogger(__name__)

GPU_OOM_REASON: Final = "gpu_runtime_out_of_memory"
GPU_OOM_FALLBACK_REASON: Final = "gpu_oom_to_cpu"
GPU_RUNTIME_ERROR_REASON: Final = "gpu_runtime_error_to_cpu"
ONNX_EP_CPU_FALLBACK_REASON: Final = "onnx_ep_fallback_to_cpu"
_CPU_PROVIDER: Final = "CPUExecutionProvider"

_SKIP_GPU_RELEASE_ENV: Final = "KOMA_SKIP_GPU_RELEASE"


def should_skip_gpu_release() -> bool:
    """Opt-out switch for per-stage VRAM releases (measurement A/B only).

    Env unset keeps every release call — identical behavior to un-gated code.
    Never used to change the OOM hard-free path in this module.
    """
    return os.environ.get(_SKIP_GPU_RELEASE_ENV, "").strip().lower() in {"1", "true", "yes"}


type DeviceOperation[T] = Callable[[DeviceInfo, bool], Awaitable[T]]


class ExecutionError(Exception):
    """Base for failures of a device-bound operation."""


class ExecutionFailedError(ExecutionError):
    def __init__(self, original: Exception, *, stage: str) -> None:
        super().__init__(f"{stage} failed: {original}")
        self.original = original
        self.stage = stage


class CpuFallbackFailedError(ExecutionError):
    def __init__(
        self,
        *,
        gpu_error: Exception,
        cpu_error: Exception,
        stage: str,
        fallback_reason: str = GPU_OOM_REASON,
    ) -> None:
        reason_label = "OOM" if fallback_reason == GPU_OOM_REASON else fallback_reason
        super().__init__(
            f"{stage} failed on GPU ({reason_label}) and on CPU fallback: {cpu_error}"
        )
        self.gpu_error = gpu_error
        self.cpu_error = cpu_error
        self.stage = stage
        self.fallback_reason = fallback_reason


@dataclass(frozen=True, slots=True)
class ExecutionOutcome[T]:
    result: T
    device: DeviceInfo
    stage: str
    fell_back_to_cpu: bool
    fallback_reason: str | None = None
    provider_status: SessionProviderStatus | None = None
    active_providers: tuple[str, ...] = ()
    unavailable_providers: tuple[str, ...] = ()

    def fallback_headers(self, *, model_key: str) -> dict[str, str]:
        if not self.fell_back_to_cpu:
            return {}
        return {
            "X-Koma-Execution-Fallback": self.fallback_reason or GPU_OOM_FALLBACK_REASON,
            "X-Koma-Execution-Stage": self.stage,
            "X-Koma-Execution-Model": model_key,
        }


def resolve_use_gpu(device: DeviceInfo, requested: bool | None) -> bool:
    return device.has_gpu if requested is None else (requested and device.has_gpu)


async def run_with_cpu_fallback[T](
    operation: DeviceOperation[T],
    *,
    device: DeviceInfo,
    use_gpu: bool,
    stage: str,
) -> ExecutionOutcome[T]:
    """Execute ``operation`` once; on GPU OOM or device runtime failure, release memory and retry on CPU.

    ``FileNotFoundError`` (model not installed), ``InferenceBusyError``, and
    ``ExecutionCancelledError`` propagate untouched without releasing caches
    or retrying. If ONNX Runtime already fell back silently to a CPU-only
    session during the primary call, the result is reported as a CPU fallback
    without duplicating the operation.
    """
    effective_use_gpu = resolve_use_gpu(device, use_gpu)
    effective_device = (
        build_cpu_device_info(device, fallback_reason=None)
        if (not effective_use_gpu and device.has_gpu)
        else device
    )
    with capture_onnx_provider_reports() as primary_reports:
        try:
            result = await operation(effective_device, effective_use_gpu)
        except FileNotFoundError:
            raise
        except InferenceBusyError:
            # Admission-pool saturation is not a device failure: wrapping it here
            # (or releasing VRAM for it) would mask the named busy signal that the
            # HTTP boundary maps to 503/INFERENCE_BUSY.
            raise
        except ExecutionCancelledError:
            raise
        # torch / onnxruntime / cuda raise heterogeneous exception types; device
        # failures can only be recognised by inspecting the instance, hence the
        # broad catch here and nowhere else.
        except Exception as gpu_error:  # noqa: BLE001
            failed_report = primary_reports.failed_report_for_exception(gpu_error)
            primary_summary = summarize_provider_reports(primary_reports.snapshot())
            if failed_report is not None:
                failed_on_cpu_only = bool(failed_report.active_providers) and not any(
                    provider != _CPU_PROVIDER
                    for provider in failed_report.active_providers
                )
                if failed_on_cpu_only:
                    raise ExecutionFailedError(gpu_error, stage=stage) from gpu_error
            is_oom = is_insufficient_memory_error(gpu_error)
            is_gpu_runtime_error = is_gpu_runtime_fallback_error(gpu_error)
            if not (effective_use_gpu and (is_oom or is_gpu_runtime_error)):
                raise ExecutionFailedError(gpu_error, stage=stage) from gpu_error
            run_oom_transition_releasers()
            release_gpu_memory(force=True)

            device_reason = GPU_OOM_REASON if is_oom else GPU_RUNTIME_ERROR_REASON
            outcome_reason = (
                GPU_OOM_FALLBACK_REASON if is_oom else GPU_RUNTIME_ERROR_REASON
            )
            cpu_device = build_cpu_device_info(device, fallback_reason=device_reason)
            logger.warning(
                "execution.gpu_oom_fallback" if is_oom else "execution.gpu_runtime_error_fallback",
                extra={
                    "stage": stage,
                    "reason": device_reason,
                    "gpu_error": type(gpu_error).__name__,
                },
            )
            with capture_onnx_provider_reports() as cpu_reports:
                try:
                    result = await operation(cpu_device, False)
                except (FileNotFoundError, InferenceBusyError, ExecutionCancelledError):
                    raise
                except Exception as cpu_error:  # noqa: BLE001 — same runtime boundary
                    raise CpuFallbackFailedError(
                        gpu_error=gpu_error,
                        cpu_error=cpu_error,
                        stage=stage,
                        fallback_reason=device_reason,
                    ) from cpu_error
            cpu_summary = summarize_provider_reports(cpu_reports.snapshot())
            return ExecutionOutcome(
                result=result,
                device=cpu_device,
                stage=stage,
                fell_back_to_cpu=True,
                fallback_reason=outcome_reason,
                provider_status=SessionProviderStatus.FALLBACK_TO_CPU,
                active_providers=cpu_summary.active_providers,
                unavailable_providers=primary_summary.unavailable_providers,
            )

    primary_summary = summarize_provider_reports(primary_reports.snapshot())
    if effective_use_gpu and primary_summary.status is SessionProviderStatus.FALLBACK_TO_CPU:
        cpu_device = build_cpu_device_info(
            device, fallback_reason=ONNX_EP_CPU_FALLBACK_REASON
        )
        logger.warning(
            "execution.silent_cpu_fallback",
            extra={
                "stage": stage,
                "reason": ONNX_EP_CPU_FALLBACK_REASON,
                "active_providers": list(primary_summary.active_providers),
                "unavailable_providers": list(primary_summary.unavailable_providers),
            },
        )
        return ExecutionOutcome(
            result=result,
            device=cpu_device,
            stage=stage,
            fell_back_to_cpu=True,
            fallback_reason=ONNX_EP_CPU_FALLBACK_REASON,
            provider_status=SessionProviderStatus.FALLBACK_TO_CPU,
            active_providers=primary_summary.active_providers,
            unavailable_providers=primary_summary.unavailable_providers,
        )

    ran_cpu_only = bool(primary_summary.active_providers) and not any(
        provider != _CPU_PROVIDER for provider in primary_summary.active_providers
    )
    reported_device = (
        build_cpu_device_info(device, fallback_reason=None)
        if (ran_cpu_only and effective_device.has_gpu)
        else effective_device
    )
    if effective_use_gpu:
        release_gpu_memory()
    return ExecutionOutcome(
        result=result,
        device=reported_device,
        stage=stage,
        fell_back_to_cpu=False,
        fallback_reason=None,
        provider_status=primary_summary.status,
        active_providers=primary_summary.active_providers,
        unavailable_providers=primary_summary.unavailable_providers,
    )
