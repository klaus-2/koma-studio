"""Cached, allowlisted environment snapshot for startup diagnostics.

Reads no secrets: the only environment variables consulted are the
non-secret app version and acceleration profile, everything else comes
from runtime capability probes (torch / onnxruntime / psutil) that degrade
to ``None`` when a library is unavailable. The snapshot feeds the one-shot
``backend.startup`` log event.
"""

from __future__ import annotations

from importlib import metadata
import json
import logging
import os
import platform
from pathlib import Path
import sys
from typing import Final

logger = logging.getLogger(__name__)

ACCELERATION_PROFILE_ENV: Final = "MINI_BACKEND_ACCELERATION_PROFILE"
APP_VERSION_ENV: Final = "KOMA_APP_VERSION"
OVERLAY_HASH_ENV: Final = "KOMA_OVERLAY_HASH"
OVERLAY_APP_VERSION_ENV: Final = "KOMA_OVERLAY_APP_VERSION"
ENGINE_ABI_ENV: Final = "KOMA_ENGINE_ABI"
ENGINE_VERSION_ENV: Final = "KOMA_ENGINE_VERSION"

_OVERLAY_MANIFEST_PATH: Final = Path(__file__).resolve().parents[1] / "overlay-manifest.json"
_ENGINE_MANIFEST_PATH: Final = Path(sys.prefix) / "engine-manifest.json"

type _SnapshotValue = str | int | float | None

_snapshot_cache: dict[str, _SnapshotValue] | None = None


def get_environment_snapshot() -> dict[str, _SnapshotValue]:
    """Process-wide cached snapshot (the same dict object on every call)."""
    global _snapshot_cache
    if _snapshot_cache is None:
        _snapshot_cache = _compute_environment_snapshot()
    return _snapshot_cache


def _compute_environment_snapshot() -> dict[str, _SnapshotValue]:
    snapshot: dict[str, _SnapshotValue] = {
        "python_version": platform.python_version(),
        "platform": sys.platform,
        "app_version": os.getenv(APP_VERSION_ENV, "").strip() or None,
        "acceleration_profile": os.getenv(ACCELERATION_PROFILE_ENV, "").strip() or None,
        "gpu_name": None,
        "vram_total_gb": None,
        "vram_free_gb": None,
        "ram_total_gb": None,
        "torch_version": None,
        "onnxruntime_version": None,
        "overlay_hash": None,
        "overlay_app_version": None,
        "engine_abi": None,
        "engine_version": None,
        "gpu_compute_capability": None,
        "torch_cuda_version": None,
        "torch_cudnn_version": None,
        "nvidia_cudnn_version": None,
        "nvidia_driver_version": None,
        "torch_cuda_arch_list": None,
    }
    _collect_build_identity(snapshot)
    _collect_torch_info(snapshot)
    _collect_onnxruntime_version(snapshot)
    _collect_ram_total(snapshot)
    return snapshot


def _manifest_value(path: Path, key: str) -> str | None:
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(payload, dict):
        return None
    value = payload.get(key)
    return value.strip() if isinstance(value, str) and value.strip() else None


def _env_or_manifest(env_name: str, manifest_path: Path, manifest_key: str) -> str | None:
    value = os.getenv(env_name, "").strip()
    return value or _manifest_value(manifest_path, manifest_key)


def _collect_build_identity(snapshot: dict[str, _SnapshotValue]) -> None:
    snapshot["overlay_hash"] = _env_or_manifest(
        OVERLAY_HASH_ENV, _OVERLAY_MANIFEST_PATH, "overlayHash"
    )
    snapshot["overlay_app_version"] = _env_or_manifest(
        OVERLAY_APP_VERSION_ENV, _OVERLAY_MANIFEST_PATH, "appVersion"
    )
    snapshot["engine_abi"] = _env_or_manifest(ENGINE_ABI_ENV, _ENGINE_MANIFEST_PATH, "engineAbi")
    snapshot["engine_version"] = _env_or_manifest(
        ENGINE_VERSION_ENV, _ENGINE_MANIFEST_PATH, "engineVersion"
    )
    for distribution in ("nvidia-cudnn-cu13", "nvidia-cudnn-cu12", "nvidia-cudnn-cu11"):
        try:
            snapshot["nvidia_cudnn_version"] = metadata.version(distribution)
            return
        except metadata.PackageNotFoundError:
            continue


def _collect_torch_info(snapshot: dict[str, _SnapshotValue]) -> None:
    try:
        import torch
    except (ImportError, OSError) as exc:
        logger.debug("environment snapshot torch import failed: %s", type(exc).__name__)
        return
    snapshot["torch_version"] = str(torch.__version__)
    torch_cuda_version = getattr(getattr(torch, "version", None), "cuda", None)
    if torch_cuda_version:
        snapshot["torch_cuda_version"] = str(torch_cuda_version)
    try:
        from core.device_vram import _probe_nvml_driver_version

        driver = _probe_nvml_driver_version()
        if driver is not None:
            snapshot["nvidia_driver_version"] = ".".join(str(part) for part in driver)
    except Exception as exc:
        logger.debug("environment snapshot NVML probe failed: %s", type(exc).__name__)
    try:
        arch_getter = getattr(torch.cuda, "get_arch_list", None)
        if callable(arch_getter):
            raw_architectures = arch_getter()
            if isinstance(raw_architectures, (list, tuple)):
                architectures = [str(arch) for arch in raw_architectures][:32]
                snapshot["torch_cuda_arch_list"] = ",".join(architectures)[:512]
    except Exception as exc:
        logger.debug("environment snapshot arch list failed: %s", type(exc).__name__)
    try:
        cudnn_version = torch.backends.cudnn.version()
        if cudnn_version is not None:
            snapshot["torch_cudnn_version"] = int(cudnn_version)
    except Exception as exc:
        logger.debug("environment snapshot cuDNN probe failed: %s", type(exc).__name__)
    try:
        if not torch.cuda.is_available():
            return
        snapshot["gpu_name"] = torch.cuda.get_device_name(0)
        capability = torch.cuda.get_device_capability(0)
        if isinstance(capability, tuple) and len(capability) == 2:
            snapshot["gpu_compute_capability"] = f"{capability[0]}.{capability[1]}"
        free_bytes, total_bytes = torch.cuda.mem_get_info()
        snapshot["vram_free_gb"] = round(free_bytes / 1024**3, 2)
        snapshot["vram_total_gb"] = round(total_bytes / 1024**3, 2)
    except Exception as exc:  # best-effort probe: a broken driver stays None
        logger.debug("environment snapshot torch probe failed: %s", type(exc).__name__)


def _collect_onnxruntime_version(snapshot: dict[str, _SnapshotValue]) -> None:
    try:
        import onnxruntime
    except ImportError:
        return
    snapshot["onnxruntime_version"] = str(onnxruntime.__version__)


def _collect_ram_total(snapshot: dict[str, _SnapshotValue]) -> None:
    try:
        import psutil

        snapshot["ram_total_gb"] = round(psutil.virtual_memory().total / 1024**3, 2)
    except ImportError:
        return
    except Exception as exc:  # best-effort probe: a broken WMI/driver stays None
        logger.debug("environment snapshot ram probe failed: %s", type(exc).__name__)


def reset_environment_snapshot_cache() -> None:
    """Test seam: clears the cached snapshot."""
    global _snapshot_cache
    _snapshot_cache = None
