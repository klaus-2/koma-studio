"""Tests for the additive `free_mb` field on /memory/stats GPU stats."""

from __future__ import annotations

import sys
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import patch

import pytest

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

import app as mini_app
from core.device import DeviceInfo


def _fake_torch(*, free_bytes: int = 300 * mini_app.MIB, broken_probe: bool = False) -> ModuleType:
    def mem_get_info(_device: int) -> tuple[int, int]:
        if broken_probe:
            raise RuntimeError("driver unavailable")
        return free_bytes, 1000 * mini_app.MIB

    torch = ModuleType("torch")
    torch.__version__ = "test"
    torch.cuda = SimpleNamespace(
        is_available=lambda: True,
        memory_allocated=lambda _device: 100 * mini_app.MIB,
        memory_reserved=lambda _device: 200 * mini_app.MIB,
        get_device_properties=lambda _device: SimpleNamespace(total_memory=1000 * mini_app.MIB),
        mem_get_info=mem_get_info,
    )
    return torch


def _collect(torch_module: ModuleType) -> dict[str, float | None]:
    device = DeviceInfo(
        name="RTX Test",
        has_gpu=True,
        onnx_provider="CUDAExecutionProvider",
        available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
        vram_gb=8.0,
        ordinal=1,
        device_identity="GPU-1111",
        acceleration_profile="nvidia-cuda",
    )
    with (
        patch.object(mini_app.importlib.util, "find_spec", return_value=object()),
        patch.dict(sys.modules, {"torch": torch_module}),
        patch("core.device.get_device_info", return_value=device),
    ):
        stats = mini_app._collect_gpu_stats()
    assert stats is not None
    return dict(stats)


def test_free_mb_and_device_used_mb_are_reported_from_mem_get_info() -> None:
    stats = _collect(_fake_torch(free_bytes=300 * mini_app.MIB))

    assert stats["free_mb"] == 300.0
    assert stats["device_used_mb"] == 700.0
    assert stats["allocated_mb"] == 100.0
    assert stats["total_mb"] == 1000.0


def test_free_mb_falls_back_to_none_when_probe_fails() -> None:
    stats = _collect(_fake_torch(broken_probe=True))

    assert stats["free_mb"] is None
    assert stats["device_used_mb"] is None
    assert stats["allocated_mb"] == 100.0


def test_gpu_stats_use_selected_cuda_ordinal_in_every_probe() -> None:
    torch_module = _fake_torch(free_bytes=300 * mini_app.MIB)
    calls: list[tuple[str, int]] = []
    torch_module.cuda.mem_get_info = lambda device: (  # type: ignore[method-assign]
        calls.append(("mem_get_info", device)) or (300 * mini_app.MIB, 1000 * mini_app.MIB)
    )
    torch_module.cuda.memory_allocated = lambda device: (  # type: ignore[method-assign]
        calls.append(("memory_allocated", device)) or 100 * mini_app.MIB
    )
    torch_module.cuda.memory_reserved = lambda device: (  # type: ignore[method-assign]
        calls.append(("memory_reserved", device)) or 200 * mini_app.MIB
    )
    torch_module.cuda.get_device_properties = lambda device: (  # type: ignore[method-assign]
        calls.append(("get_device_properties", device))
        or SimpleNamespace(total_memory=1000 * mini_app.MIB)
    )
    _collect(torch_module)
    assert calls == [
        ("mem_get_info", 1),
        ("memory_allocated", 1),
        ("memory_reserved", 1),
        ("get_device_properties", 1),
    ]


def test_gpu_stats_never_uses_cuda_for_directml() -> None:
    device = DeviceInfo(
        name="AMD Radeon",
        has_gpu=True,
        onnx_provider="DmlExecutionProvider",
        available_onnx_providers=("DmlExecutionProvider", "CPUExecutionProvider"),
        vram_gb=8.0,
        dxgi_index=1,
        luid="LUID-1",
        device_identity="LUID-1",
        acceleration_profile="windows-directml",
    )
    torch_module = _fake_torch()
    with (
        patch.object(mini_app.importlib.util, "find_spec", return_value=object()),
        patch.dict(sys.modules, {"torch": torch_module}),
        patch("core.device.get_device_info", return_value=device),
    ):
        assert mini_app._collect_gpu_stats() is None


def test_forced_cpu_does_not_call_cuda_availability() -> None:
    device = DeviceInfo(
        name="CPU (forced)",
        has_gpu=False,
        onnx_provider="CPUExecutionProvider",
        available_onnx_providers=("CPUExecutionProvider",),
        vram_gb=None,
        acceleration_profile="cpu",
    )
    torch_module = _fake_torch()
    calls: list[str] = []
    torch_module.cuda.is_available = lambda: calls.append("is_available") or True  # type: ignore[method-assign]
    with (
        patch.object(mini_app.importlib.util, "find_spec", return_value=object()),
        patch.dict(sys.modules, {"torch": torch_module}),
        patch("core.device.get_device_info", return_value=device),
    ):
        assert mini_app._collect_gpu_stats() is None
    assert calls == []


def test_gpu_stats_remain_none_when_cuda_is_unavailable() -> None:
    torch_module = _fake_torch()
    torch_module.cuda.is_available = lambda: False  # type: ignore[method-assign]

    with (
        patch.object(mini_app.importlib.util, "find_spec", return_value=object()),
        patch.dict(sys.modules, {"torch": torch_module}),
        patch(
            "core.device.get_device_info",
            return_value=DeviceInfo(
                name="RTX Test",
                has_gpu=True,
                onnx_provider="CUDAExecutionProvider",
                available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
                vram_gb=8.0,
                ordinal=1,
                acceleration_profile="nvidia-cuda",
            ),
        ),
    ):
        assert mini_app._collect_gpu_stats() is None


@pytest.mark.parametrize(
    ("broken_probe", "field"),
    [
        ("is_available", None),
        ("mem_get_info", "free_mb"),
        ("memory_allocated", "allocated_mb"),
        ("memory_reserved", "reserved_mb"),
        ("get_device_properties", "total_mb"),
    ],
)
def test_gpu_probe_failures_are_contained(
    broken_probe: str, field: str | None
) -> None:
    torch_module = _fake_torch(free_bytes=300 * mini_app.MIB)
    fail = lambda: (_ for _ in ()).throw(RuntimeError("driver unavailable"))

    def fail_device(_device: int) -> None:
        raise RuntimeError("driver unavailable")

    if broken_probe == "is_available":
        torch_module.cuda.is_available = fail  # type: ignore[method-assign]
    elif broken_probe == "mem_get_info":
        torch_module.cuda.mem_get_info = fail_device  # type: ignore[method-assign]
    elif broken_probe == "memory_allocated":
        torch_module.cuda.memory_allocated = fail_device  # type: ignore[method-assign]
    elif broken_probe == "memory_reserved":
        torch_module.cuda.memory_reserved = fail_device  # type: ignore[method-assign]
    elif broken_probe == "get_device_properties":
        torch_module.cuda.get_device_properties = fail_device  # type: ignore[method-assign]

    device = DeviceInfo(
        name="RTX Test",
        has_gpu=True,
        onnx_provider="CUDAExecutionProvider",
        available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
        vram_gb=8.0,
        ordinal=1,
        acceleration_profile="nvidia-cuda",
    )
    with (
        patch.object(mini_app.importlib.util, "find_spec", return_value=object()),
        patch.dict(sys.modules, {"torch": torch_module}),
        patch("core.device.get_device_info", return_value=device),
    ):
        stats = mini_app._collect_gpu_stats()

    if field is None:
        assert stats is None
        return

    assert stats is not None
    assert stats[field] is None
    if field == "allocated_mb":
        assert stats["reserved_mb"] == 200.0
        assert stats["total_mb"] == 1000.0
    elif field == "reserved_mb":
        assert stats["allocated_mb"] == 100.0
        assert stats["total_mb"] == 1000.0
    elif field == "total_mb":
        assert stats["allocated_mb"] == 100.0
        assert stats["reserved_mb"] == 200.0
    if field == "free_mb":
        assert stats["device_used_mb"] is None
    else:
        assert stats["free_mb"] == 300.0
        assert stats["device_used_mb"] == 700.0


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, "-q"]))
