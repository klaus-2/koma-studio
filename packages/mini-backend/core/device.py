"""Device detection facade (public import surface: ``core.device``).

The implementation lives in four siblings; this module re-exports every
name that was previously importable from ``core.device`` so existing
imports — and pytest monkeypatches of ``core.device.<name>`` — keep working.
Siblings resolve their collaborators through this facade at call time.
"""

from __future__ import annotations

from collections.abc import Callable, Collection, Sequence
import ctypes
from dataclasses import dataclass
from functools import lru_cache
import gc
import importlib
import logging
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import sysconfig
import threading
from typing import Any, Final

# Bound first: the DLL preload below resolves ``os``/``ctypes``/``Path``
# through this module so patched globals take effect during import too.
LOGGER = logging.getLogger("mini-backend")

import core.device_memory as _memory  # noqa: E402
from core.device_memory import (  # noqa: E402
    acquire_gpu_memory_lease,
    active_gpu_memory_leases,
    register_gpu_cache_releaser,
    register_oom_transition_releaser,
    release_gpu_memory,
    release_gpu_memory_lease,
    release_onnx_gpu_memory,
    run_oom_transition_releasers,
    unregister_gpu_cache_releaser,
    unregister_oom_transition_releaser,
)
from core.device_dlls import (  # noqa: E402
    _add_nvidia_dll_directories,
    _AMD_DLL_CRITICAL_FILES,
    _cuda_preload_dlls_for_profile,
    _cudnn_preload_dlls_for_profile,
    _cudnn9_preload_is_atomic,
    _get_site_packages_root,
    _glob_exists,
    _INTEL_DLL_CRITICAL_FILES,
    _NVIDIA_DLL_CRITICAL_FILES,
    _NVIDIA_DLL_CRITICAL_FILES_CUDA_LEGACY,
    _ONNXRUNTIME_STALE_PATTERNS,
    _preload_nvidia_dlls,
    _preload_single_source_torch_lib,
    _preload_onnx_runtime_gpu_dlls,
    _PROFILE_CRITICAL_FILES,
    _purge_broken_onnxruntime_install,
    _reload_onnxruntime_module,
    _resolve_onnxruntime_site_packages_root,
    repair_profile_dlls,
    verify_profile_dlls,
)

# Load NVIDIA DLLs in dependency order BEFORE importing onnxruntime, then
# import it, then register the DLL directories — same order as before the split.
_preload_nvidia_dlls()

import onnxruntime as ort  # noqa: E402  — requires the DLLs to be pre-loaded

_add_nvidia_dll_directories()

from core.device_vram import (  # noqa: E402
    DxgiAdapterInfo,
    _com_vtable_fn,
    _detect_system_ram_gb,
    _DxgiAdapterDesc1,
    _Guid,
    _Luid,
    _NvmlMemory,
    _nvml_indexes_for_identity,
    _probe_dxgi_adapters,
    _probe_dxgi_best_adapter,
    _probe_dxgi_vram_bytes,
    _probe_fallback_vram_gb,
    _probe_nvml_correlated_vram,
    _probe_nvml_device,
    _probe_nvml_driver_version,
    _probe_nvml_vram_for_identity,
    _probe_nvml_vram_info,
    _read_total_memory_gb,
    CUDA_EXACT_ARENA_THRESHOLD_GB,
    DeviceInfo,
    get_free_vram_bytes,
    is_low_vram_gpu,
    LOW_VRAM_THRESHOLD_GB,
    should_evict_gpu_caches,
    should_use_exact_cuda_arena,
    SUPPORTED_MODEL_FAMILIES,
    TorchRuntimeInfo,
    VerifiedGpuCapabilities,
)
from core.device_providers import (  # noqa: E402
    _CUDA_LEGACY_PROVIDER_OPTIONS,
    CPU_PROVIDER,
    DIRECTML_PROVIDER,
    OPENVINO_PROVIDER,
    WEBGPU_PROVIDER,
    is_webgpu_provider,
    _detect_onnx_providers,
    _detect_torch_device,
    _get_onnx_available_providers,
    _LOW_VRAM_CUDA_PROVIDER_OPTIONS,
    _resolve_auto_profile,
    _resolve_forced_profile,
    _resolve_cuda_device_indices,
    _resolve_provider_for_profile,
    _resolve_requested_profile,
    _coerce_torch_runtime_info,
    accelerator_identity,
    is_torch_cuda_arch_supported,
    AccelerationProfile,
    build_cpu_device_info,
    build_device_payload,
    freeze_provider_specs,
    get_device_info,
    get_onnx_execution_providers,
    get_provider_specs,
    get_verified_gpu_capabilities,
    prepare_onnx_session_options,
    probe_openvino_targets,
    resolve_openvino_device_type,
    resolve_torch_device,
    sanitize_fallback_reason,
    set_verified_gpu_capabilities,
    torch_device_cache_key,
    torch_device_ordinal,
    OnnxProviderSpec,
    FrozenOnnxProviderSpec,
    PROFILE_PROVIDER_ORDER,
    VALID_ACCELERATION_PROFILES,
    _select_torch_cuda_ordinal,
    _torch_device_count,
)

# Original module-level globals the siblings look up through the facade.
_gpu_cache_releasers = _memory._gpu_cache_releasers
_gpu_cache_releasers_lock = _memory._gpu_cache_releasers_lock
_oom_transition_releasers = _memory._oom_transition_releasers
_oom_transition_releasers_lock = _memory._oom_transition_releasers_lock
_gpu_lease_lock = _memory._gpu_lease_lock
_gpu_lease_count = _memory._gpu_lease_count
_CONSERVATIVE_LOW_VRAM_WARNED = False


def reset_device_runtime_cache() -> None:
    set_verified_gpu_capabilities(None)
    _detect_onnx_providers.cache_clear()
    get_device_info.cache_clear()
    probe_openvino_targets.cache_clear()


__all__ = [name for name in globals() if not name.startswith("__")]
