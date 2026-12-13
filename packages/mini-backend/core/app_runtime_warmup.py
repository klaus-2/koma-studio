"""Acceleration-profile verification and detector warm-up.

Split out of ``app.py``; every public name is re-exported from the facade.
Tests monkeypatch the device/detector collaborators and the profile helpers on
the facade module, so those names are resolved through ``sys.modules["app"]``
at call time rather than bound here at import.
"""

from __future__ import annotations

import asyncio
import logging
import os
import sys
import time
from collections.abc import Awaitable, Callable
from typing import Final, TypeVar, cast

from PIL import Image

from core.app_settings import _env_flag
from core.config import get_config
from core.device import (
    DeviceInfo,
    VerifiedGpuCapabilities,
    _resolve_forced_profile,
    get_device_info as _get_device_info,
    repair_profile_dlls as _repair_profile_dlls,
    reset_device_runtime_cache as _reset_device_runtime_cache,
    sanitize_fallback_reason,
    set_verified_gpu_capabilities as _set_verified_gpu_capabilities,
    verify_profile_dlls,
)
from core.gpu_probe import GpuProbeResult, probe_gpu_runtime as _probe_gpu_runtime
from core.warmup_state import set_warmup_state
from models.detection.base_detector import BaseDetector
from models.detection.errors import DetectionModelCorruptedError, DetectionModelNotInstalledError
from models.detection.factory import (
    clear_detector_cache as _clear_detector_cache,
    get_detector as _get_detector,
)

logger = logging.getLogger("mini-backend")

PROFILES_WITHOUT_DLLS: Final = frozenset({"cpu", "apple-mps"})

_T = TypeVar("_T")


def _facade_attr(name: str, fallback: _T) -> _T:
    """Return the facade's binding of ``name`` when it differs from ``fallback``.

    Tests rebind collaborators on ``app`` (``patch.object(app, "get_detector")``);
    reading them through the facade keeps those patches effective here. The
    cast is sound because callers only pass names whose facade binding has the
    same type as ``fallback`` (the facade re-exports exactly these objects).
    """
    facade = sys.modules.get("app")
    if facade is None:
        return fallback
    value: object = getattr(facade, name, fallback)
    if value is None or value is fallback:
        return fallback
    return cast(_T, value)


def _current_profile() -> str:
    forced = _resolve_forced_profile()
    if forced != "auto":
        return forced
    get_device_info: Callable[[], DeviceInfo] = _facade_attr("get_device_info", _get_device_info)
    info = get_device_info()
    resolved = getattr(info, "acceleration_profile", None)
    if isinstance(resolved, str) and resolved.strip():
        return resolved.strip().lower()
    return "cpu"


def _switch_to_cpu_profile(*, reason: str | None = None) -> None:
    previous = _current_profile()
    safe_reason = sanitize_fallback_reason(reason)
    os.environ["MINI_BACKEND_ACCELERATION_PROFILE"] = "cpu"
    if safe_reason:
        os.environ["KOMA_RUNTIME_FALLBACK_REASON"] = safe_reason
    reset_cache: Callable[[], None] = _facade_attr(
        "reset_device_runtime_cache", _reset_device_runtime_cache
    )
    clear_cache: Callable[[], None] = _facade_attr("clear_detector_cache", _clear_detector_cache)
    reset_cache()
    clear_cache()
    if previous != "cpu":
        marker: str = _facade_attr("CPU_FALLBACK_LOG_MARKER", "runtime.falling_back_to_cpu")
        logger.warning(
            marker,
            extra={"from_profile": previous, "reason": safe_reason or "runtime_warmup_fallback_to_cpu"},
        )


def _probe_profile_runtime(profile: str) -> str | None:
    """Return ``"cpu"`` after a downgrade, or ``None`` when GPU probe passes."""
    if profile == "cpu":
        return None
    env_flag: Callable[..., bool] = _facade_attr("_env_flag", _env_flag)
    if not env_flag("MINI_BACKEND_GPU_PROBE", default=True):
        return None
    probe_runtime: Callable[[str], GpuProbeResult] = _facade_attr(
        "probe_gpu_runtime", _probe_gpu_runtime
    )
    probe = probe_runtime(profile)
    if probe.ok:
        if (
            probe.onnx_status != "not_applicable"
            or probe.torch_status != "not_applicable"
        ):
            _set_verified_gpu_capabilities(
                VerifiedGpuCapabilities(
                    profile=probe.profile or profile,
                    onnx_ok=probe.onnx_ok,
                    onnx_provider=probe.onnx_provider,
                    torch_ok=probe.torch_ok,
                    torch_backend=probe.torch_backend,
                    ordinal=probe.ordinal,
                    dxgi_index=probe.dxgi_index,
                    device_identity=probe.device_identity,
                    device_name=probe.device_name,
                    vram_gb=probe.vram_gb,
                    luid=probe.luid,
                    onnx_status=probe.onnx_status,
                    torch_status=probe.torch_status,
                    reason_code=probe.reason_code,
                )
            )
            if not probe.onnx_ok or probe.reason_code:
                logger.warning(
                    "runtime.gpu_probe_partial",
                    extra={
                        "profile": profile,
                        "onnx_ok": probe.onnx_ok,
                        "onnx_provider": probe.onnx_provider,
                        "torch_ok": probe.torch_ok,
                        "torch_backend": probe.torch_backend,
                        "reason": probe.reason_code,
                        "detail": probe.detail,
                    },
                )
        return None
    logger.warning(
        "runtime.gpu_probe_failed",
        extra={
            "profile": profile,
            "reason": probe.reason_code,
            "detail": probe.detail,
            "exit_code": probe.exit_code,
            "compute_capability": probe.compute_capability,
        },
    )
    switch_to_cpu: Callable[..., None] = _facade_attr(
        "_switch_to_cpu_profile", _switch_to_cpu_profile
    )
    switch_to_cpu(reason=probe.reason_code or "gpu_runtime_probe_failed_to_cpu")
    return "cpu"


def _ensure_profile_runtime(profile: str) -> str:
    if profile == "cpu":
        return "cpu"
    if profile in PROFILES_WITHOUT_DLLS:
        probed = _probe_profile_runtime(profile)
        return probed or profile
    ok, missing = verify_profile_dlls(profile)
    if ok:
        probed = _probe_profile_runtime(profile)
        return probed or profile
    logger.warning("dll.verify_failed", extra={"profile": profile, "missing": missing})
    if _repair_profile_dlls(profile):
        ok, missing = verify_profile_dlls(profile)
        if ok:
            logger.info("dll.repaired", extra={"profile": profile})
            _reset_device_runtime_cache()
            probed = _probe_profile_runtime(profile)
            return probed or profile
        logger.warning(
            "dll.still_missing_after_repair",
            extra={"profile": profile, "missing": missing},
        )
    else:
        logger.error("dll.repair_failed", extra={"profile": profile})
    switch_to_cpu: Callable[..., None] = _facade_attr("_switch_to_cpu_profile", _switch_to_cpu_profile)
    switch_to_cpu(reason="dll_verify_failed_to_cpu")
    return "cpu"


async def _run_detector_smoke_test() -> None:
    get_device_info: Callable[[], DeviceInfo] = _facade_attr("get_device_info", _get_device_info)
    get_detector: Callable[..., BaseDetector] = _facade_attr("get_detector", _get_detector)
    device = get_device_info()
    detector = await asyncio.to_thread(
        get_detector,
        task="text",
        has_gpu=device.has_gpu,
        model_key=get_config().default_detection_model,
    )
    await detector.detect(Image.new("RGB", (64, 64), (255, 255, 255)))


async def warmup_text_detection_model() -> None:
    env_flag: Callable[..., bool] = _facade_attr("_env_flag", _env_flag)
    warmup_detector = env_flag("MINI_BACKEND_WARMUP_DETECTOR", default=True)
    start = time.perf_counter()
    initial_profile = _current_profile()
    set_warmup_state(status="warming", profile=initial_profile)
    ensure_profile_runtime: Callable[[str], str] = _facade_attr(
        "_ensure_profile_runtime", _ensure_profile_runtime
    )
    profile = await asyncio.to_thread(ensure_profile_runtime, initial_profile)
    if not warmup_detector:
        set_warmup_state(
            status="skipped",
            profile=profile,
            elapsed_s=round(time.perf_counter() - start, 2),
        )
        return
    attempts: tuple[str, ...] = (profile,) if profile == "cpu" else (profile, "cpu")
    for attempt in attempts:
        try:
            run_smoke_test: Callable[[], Awaitable[None]] = _facade_attr(
                "_run_detector_smoke_test", _run_detector_smoke_test
            )
            await run_smoke_test()
        except (DetectionModelNotInstalledError, DetectionModelCorruptedError) as error:
            set_warmup_state(
                status="skipped",
                profile=attempt,
                elapsed_s=round(time.perf_counter() - start, 2),
                error=str(error),
            )
            logger.info(
                "warmup.skipped_model_unavailable",
                extra={"profile": attempt, "reason": str(error)},
            )
            return
        except Exception as exc:  # noqa: BLE001 — native runtime boundary (onnxruntime/torch)
            logger.warning("warmup.failed", extra={"profile": attempt}, exc_info=True)
            if attempt != "cpu":
                switch_to_cpu: Callable[..., None] = _facade_attr(
                    "_switch_to_cpu_profile", _switch_to_cpu_profile
                )
                switch_to_cpu(reason="runtime_warmup_fallback_to_cpu")
            if attempt == attempts[-1]:
                set_warmup_state(
                    status="failed",
                    profile=attempt,
                    elapsed_s=round(time.perf_counter() - start, 2),
                    error=str(exc),
                )
            continue
        elapsed_s = round(time.perf_counter() - start, 2)
        set_warmup_state(status="ready", profile=attempt, elapsed_s=elapsed_s)
        logger.info(
            "warmup.done",
            extra={"profile": attempt, "elapsed_s": elapsed_s},
        )
        return
