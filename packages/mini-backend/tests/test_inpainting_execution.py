from __future__ import annotations

import sys
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import pytest

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from core.device import DeviceInfo
from models.inpainting.base_inpainter import HDStrategy  # noqa: E402
from schemas.inpainting import InpaintOptions  # noqa: E402
from services import device_fallback  # noqa: E402
from services import inpainting_execution as execution  # noqa: E402


@dataclass(frozen=True)
class _Device:
    has_gpu: bool


@dataclass(frozen=True)
class _Heuristic:
    needs_model_inpaint: bool
    image_rgb: np.ndarray
    remaining_mask: np.ndarray
    method_label: str = "solid"
    filled_components: int = 0


class _Inpainter:
    def __init__(self, key: str, error: Exception | None = None) -> None:
        self.key = key
        self._error = error

    async def inpaint(self, image, mask, config):  # noqa: ANN001
        if self._error is not None:
            raise self._error
        return image


@pytest.fixture
def image() -> np.ndarray:
    return np.zeros((16, 16, 3), dtype=np.uint8)


@pytest.fixture
def mask() -> np.ndarray:
    return np.full((16, 16), 255, dtype=np.uint8)


@pytest.fixture(autouse=True)
def _stub_runtime(
    monkeypatch: pytest.MonkeyPatch, image: np.ndarray, mask: np.ndarray
) -> None:
    monkeypatch.setattr(device_fallback, "release_gpu_memory", lambda *, force=False: None)
    monkeypatch.setattr(
        device_fallback, "build_cpu_device_info", lambda device, fallback_reason: _Device(False)
    )
    monkeypatch.setattr(
        execution, "is_insufficient_memory_error", lambda exc: "out of memory" in str(exc)
    )
    monkeypatch.setattr(
        execution, "apply_need_inpaint_heuristic", lambda img, m: _Heuristic(True, img, m)
    )


@pytest.mark.anyio
async def test_gpu_oom_falls_back_to_cpu(monkeypatch: pytest.MonkeyPatch, image, mask) -> None:
    calls: list[bool] = []

    def fake_get_inpainter(*, has_gpu: bool, **_: object) -> _Inpainter:
        calls.append(has_gpu)
        return _Inpainter("lama", RuntimeError("CUDA out of memory") if has_gpu else None)

    monkeypatch.setattr(execution, "get_inpainter", fake_get_inpainter)
    outcome = await execution.inpaint_masked_image(
        rgb_image=image, mask=mask, options=InpaintOptions(), device=_Device(True)
    )
    assert calls == [True, False]
    assert outcome.fallback == "gpu_oom_to_cpu"
    assert outcome.headers(mask_dilation=5)["X-Koma-Execution-Model"] == "lama"


@pytest.mark.anyio
async def test_cpu_fallback_failure_is_reported_with_both_errors(
    monkeypatch: pytest.MonkeyPatch, image, mask
) -> None:
    def fake_get_inpainter(*, has_gpu: bool, **_: object) -> _Inpainter:
        return _Inpainter(
            "lama",
            RuntimeError("CUDA out of memory") if has_gpu else ValueError("boom"),
        )

    monkeypatch.setattr(execution, "get_inpainter", fake_get_inpainter)
    with pytest.raises(execution.InpaintFallbackFailedError) as info:
        await execution.inpaint_masked_image(
            rgb_image=image, mask=mask, options=InpaintOptions(), device=_Device(True)
        )
    assert isinstance(info.value.cpu_error, execution.InpaintRuntimeError)


@pytest.mark.anyio
async def test_runtime_error_without_oom_is_invalid_request(
    monkeypatch: pytest.MonkeyPatch, image, mask
) -> None:
    monkeypatch.setattr(
        execution, "get_inpainter", lambda **_: _Inpainter("lama", RuntimeError("bad cfg"))
    )
    with pytest.raises(execution.InpaintInvalidRequestError):
        await execution.inpaint_masked_image(
            rgb_image=image, mask=mask, options=InpaintOptions(), device=_Device(False)
        )


@pytest.mark.anyio
async def test_heuristic_short_circuits_model(
    monkeypatch: pytest.MonkeyPatch, image, mask
) -> None:
    monkeypatch.setattr(
        execution, "apply_need_inpaint_heuristic", lambda img, m: _Heuristic(False, img, m)
    )
    monkeypatch.setattr(
        execution, "get_inpainter", lambda **_: pytest.fail("model must not run")
    )
    outcome = await execution.inpaint_masked_image(
        rgb_image=image,
        mask=mask,
        options=InpaintOptions(hd_strategy=HDStrategy.RESIZE),
        device=_Device(True),
    )
    assert outcome.hd_strategy_label == "solid-fill"


@pytest.mark.anyio
async def test_silent_onnx_cpu_fallback_propagates_real_reason_header(
    monkeypatch: pytest.MonkeyPatch, image: np.ndarray, mask: np.ndarray
) -> None:
    """P1-1: Silent ORT CPU fallback must report onnx_ep_fallback_to_cpu, not gpu_oom_to_cpu."""
    from models import onnx_utils

    class CpuOnlySession:
        def get_providers(self) -> list[str]:
            return ["CPUExecutionProvider"]

        def run(self, _outputs: object, _inputs: object) -> list[object]:
            return ["ok"]

    class SilentFallbackInpainter:
        key = "lama"

        async def inpaint(self, img, m, cfg):  # noqa: ANN001
            del m, cfg
            session = onnx_utils.create_session_with_trt_fallback(
                "lama.onnx",
                ["CUDAExecutionProvider", "CPUExecutionProvider"],
                session_factory=lambda *_args, **_kwargs: CpuOnlySession(),
            )
            session.run(None, {})
            return img

    monkeypatch.setattr(execution, "get_inpainter", lambda **_: SilentFallbackInpainter())
    outcome = await execution.inpaint_masked_image(
        rgb_image=image, mask=mask, options=InpaintOptions(), device=_Device(True)
    )
    assert outcome.fallback == "onnx_ep_fallback_to_cpu"
    assert outcome.headers(mask_dilation=5)["X-Koma-Execution-Fallback"] == "onnx_ep_fallback_to_cpu"


@pytest.mark.anyio
async def test_gpu_runtime_fallback_error_propagates_reason_and_preserves_gpu_error_on_double_failure(
    monkeypatch: pytest.MonkeyPatch, image: np.ndarray, mask: np.ndarray
) -> None:
    """P1-1: GpuRuntimeFallbackError must propagate gpu_runtime_error_to_cpu on success
    and preserve the original GPU error (not wrap as GpuOutOfMemoryError) on double failure."""
    from core.runtime_errors import GpuRuntimeFallbackError
    from routers.inpainting import _to_http_error

    gpu_err = GpuRuntimeFallbackError("EP execution crashed", code="GPU_DEVICE_ERROR")

    def fake_get_inpainter_recover(*, has_gpu: bool, **_: object) -> _Inpainter:
        return _Inpainter("lama", gpu_err if has_gpu else None)

    monkeypatch.setattr(execution, "get_inpainter", fake_get_inpainter_recover)
    outcome = await execution.inpaint_masked_image(
        rgb_image=image, mask=mask, options=InpaintOptions(), device=_Device(True)
    )
    assert outcome.fallback == "gpu_runtime_error_to_cpu"
    assert outcome.headers(mask_dilation=5)["X-Koma-Execution-Fallback"] == "gpu_runtime_error_to_cpu"

    def fake_get_inpainter_double_fail(*, has_gpu: bool, **_: object) -> _Inpainter:
        return _Inpainter("lama", gpu_err if has_gpu else ValueError("cpu crash"))

    monkeypatch.setattr(execution, "get_inpainter", fake_get_inpainter_double_fail)
    with pytest.raises(execution.InpaintFallbackFailedError) as info:
        await execution.inpaint_masked_image(
            rgb_image=image, mask=mask, options=InpaintOptions(), device=_Device(True)
        )
    assert info.value.gpu_error is gpu_err
    assert not isinstance(info.value.gpu_error, execution.GpuOutOfMemoryError)
    assert info.value.fallback_reason == "gpu_runtime_error_to_cpu"
    http_exc = _to_http_error(info.value, model_key="lama")
    assert isinstance(http_exc.detail, dict)
    assert http_exc.detail["code"] == "RUNTIME_ERROR"
    assert "EP execution crashed" in http_exc.detail["raw_detail"]


@pytest.fixture
def cpu_device() -> DeviceInfo:
    return DeviceInfo("CPU", False, "CPUExecutionProvider", ("CPUExecutionProvider",), None)


@pytest.mark.anyio
async def test_qwen_clean_uses_installed_editor_only_inside_mask(
    monkeypatch: pytest.MonkeyPatch, cpu_device: DeviceInfo,
) -> None:
    from PIL import Image

    from models.image_edit.registry import QWEN_TURBO_ID
    from models.inpainting import factory, qwen

    calls: list[tuple[int, int]] = []

    def edit(crop: Image.Image, prompt: str, *, device_info: object, prefer_cpu: bool) -> Image.Image:
        assert prefer_cpu and "printed text" in prompt
        calls.append(crop.size)
        return Image.new("RGB", crop.size, (196, 125, 64))

    monkeypatch.setattr(factory, "_qwen_ready", lambda: True)
    monkeypatch.setattr(qwen, "edit_qwen_turbo", edit)
    source = np.full((1420, 640, 3), 12, dtype=np.uint8)
    selection = np.zeros(source.shape[:2], dtype=np.uint8)
    selection[10:62, 20:92] = 255
    selection[25:36, 37:48] = 0
    selection[1370:1400, 20:92] = 255
    options = InpaintOptions(model_key=QWEN_TURBO_ID, use_gpu=False)
    outcome = await execution.inpaint_masked_image(
        rgb_image=source, mask=selection, options=options, device=cpu_device,
    )
    assert len(calls) == 2
    assert all(max(size) < 600 for size in calls)
    assert outcome.model_label == QWEN_TURBO_ID
    assert np.array_equal(outcome.image_rgb[selection == 0], source[selection == 0])
    assert tuple(outcome.image_rgb[20, 60]) == (196, 125, 64)
    assert tuple(outcome.image_rgb[1380, 60]) == (196, 125, 64)
    empty = await execution.inpaint_masked_image(
        rgb_image=source, mask=np.zeros_like(selection), options=options, device=cpu_device,
    )
    assert np.array_equal(empty.image_rgb, source)
    assert len(calls) == 2


def test_qwen_clean_requires_the_runtime_and_never_becomes_auto(
    monkeypatch: pytest.MonkeyPatch, cpu_device: DeviceInfo,
) -> None:
    from models.image_edit.registry import QWEN_TURBO_ID
    from models.inpainting import factory

    monkeypatch.setattr(factory, "_is_available", lambda spec: False)
    monkeypatch.setattr(factory, "local_image_edit_runtime_ready", lambda key: key == QWEN_TURBO_ID)
    monkeypatch.setattr(factory, "find_sd_cli", lambda: None)
    assert not any(item["key"] == QWEN_TURBO_ID for item in factory.list_inpainting_models(False))
    with pytest.raises(factory.NoInpaintModelAvailableError, match="sd-cli"):
        factory.get_inpainter(False, model_key=QWEN_TURBO_ID, device_info=cpu_device)
    monkeypatch.setattr(factory, "find_sd_cli", lambda: Path("sd-cli"))
    assert [item["key"] for item in factory.list_inpainting_models(False) if item["available"]] == [QWEN_TURBO_ID]
    with pytest.raises(factory.NoInpaintModelAvailableError):
        factory.get_inpainter(False, model_key="auto", device_info=cpu_device)
