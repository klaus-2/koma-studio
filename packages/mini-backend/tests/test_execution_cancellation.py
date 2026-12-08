from __future__ import annotations

import asyncio
import sys
import threading
import time
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from app import app  # noqa: E402
from core.cancellation import (  # noqa: E402
    ActiveExecutionRegistry,
    ExecutionCancelledError,
    _current_cancel_event,
    _current_execution_id,
    get_current_cancel_event,
    get_execution_registry,
    raise_if_cancelled,
)
from models.engine_cache import LruEngineCache  # noqa: E402
from models.enhance.engine import OnnxImageEnhancer, _create_session  # noqa: E402
from models.enhance.factory import clear_enhancer_cache  # noqa: E402
from models.execution import run_inference  # noqa: E402
from models.image_edit import factory as image_edit_factory  # noqa: E402
from models.image_edit.engine import LocalImageEditEngine  # noqa: E402
from models.ocr.base_ocr import OCRInputRegion  # noqa: E402
from models.ocr.transformers_vlm.engine import TransformersVlmOcrEngine  # noqa: E402


def test_active_execution_registry_keeps_stuck_worker_until_exit() -> None:
    registry = ActiveExecutionRegistry()
    entry = registry.register("aio_ai", execution_id="exec-1", model_key="flux2_klein_4b_gguf_q2")
    registry.enter_worker("exec-1")
    assert registry.active_count() == 1

    registry.finish_request("exec-1")
    assert registry.active_count() == 1
    snaps = registry.active_snapshots()
    assert snaps[0]["executionId"] == "exec-1"
    assert snaps[0]["activeWorkers"] == 1
    assert snaps[0]["requestFinished"] is True

    signalled, remaining = registry.cancel("exec-1")
    assert signalled == 1
    assert remaining == 1
    assert entry.cancel_event.is_set() is True

    registry.exit_worker("exec-1")
    assert registry.active_count() == 0


async def test_run_inference_propagates_cancel_event_and_unblocks_on_stuck_worker() -> None:
    registry = get_execution_registry()
    entry = registry.register("aio_ai", execution_id="stuck-exec")
    release_worker = threading.Event()
    worker_started = threading.Event()
    observed_cancel_event: list[threading.Event | None] = []

    token_ev = _current_cancel_event.set(entry.cancel_event)
    token_id = _current_execution_id.set(entry.execution_id)

    def _blocking_op() -> str:
        observed_cancel_event.append(get_current_cancel_event())
        worker_started.set()
        release_worker.wait(timeout=5.0)
        return "done"

    try:
        task = asyncio.create_task(run_inference(_blocking_op))
        for _ in range(50):
            if worker_started.is_set():
                break
            await asyncio.sleep(0.01)
        assert worker_started.is_set()

        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, timeout=3.5)

        assert entry.cancel_event.is_set() is True
        assert observed_cancel_event == [entry.cancel_event]
        registry.finish_request("stuck-exec")
        assert registry.active_count() >= 1
    finally:
        release_worker.set()
        _current_execution_id.reset(token_id)
        _current_cancel_event.reset(token_ev)
        for _ in range(50):
            if registry.active_count() == 0:
                break
            await asyncio.sleep(0.02)
        registry.finish_request("stuck-exec")


def test_lru_engine_cache_evicts_mru_when_exempt_mru_false_and_disposes() -> None:
    disposed: list[str] = []

    class _Disposable:
        def __init__(self, name: str) -> None:
            self.name = name

        def close(self) -> None:
            disposed.append(self.name)

    cache: LruEngineCache[str, _Disposable] = LruEngineCache(max_size=2, exempt_mru=False)
    with mock.patch("time.monotonic", return_value=10.0):
        cache.get_or_build("only", lambda: _Disposable("only"))

    with mock.patch("time.monotonic", return_value=100.0):
        evicted = cache.evict_idle(idle_seconds=30.0)

    assert len(evicted) == 1
    assert len(cache) == 0
    assert disposed == ["only"]


def test_local_image_edit_engine_interrupts_step_end_and_clears_cache(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    image_edit_factory._ENGINE_CACHE.clear()
    engine = LocalImageEditEngine("flux2_klein_4b_gguf_q2")
    image_edit_factory._ENGINE_CACHE.get_or_build("flux2_klein_4b_gguf_q2", lambda: engine)
    assert image_edit_factory.get_local_image_edit_cache_size() == 1

    cancel_event = threading.Event()
    interrupted_flags: list[bool] = []

    class _FakePipe:
        _interrupt = False

        def __call__(
            self,
            *,
            prompt: str,
            image: Image.Image,
            num_inference_steps: int,
            width: int,
            height: int,
            guidance_scale: float,
            callback_on_step_end: object = None,
            callback_on_step_end_tensor_inputs: object = None,
        ) -> SimpleNamespace:
            cancel_event.set()
            if callable(callback_on_step_end):
                callback_on_step_end(self, 0, 0, {})
            return SimpleNamespace(images=[image])

    fake_torch = SimpleNamespace(
        inference_mode=lambda: mock.MagicMock(__enter__=lambda s: None, __exit__=lambda s, *a: False),
        Generator=lambda device="cpu": SimpleNamespace(manual_seed=lambda s: s),
    )
    fake_pipe = _FakePipe()
    monkeypatch.setattr(engine, "_runtime", SimpleNamespace(get=lambda: (fake_pipe, fake_torch, "cuda")))

    token = _current_cancel_event.set(cancel_event)
    try:
        with pytest.raises(ExecutionCancelledError):
            engine.edit_image_sync(
                image=Image.new("RGB", (64, 64), (255, 255, 255)),
                mode="aio_ai",
                regions=[],
            )
        interrupted_flags.append(fake_pipe._interrupt)
    finally:
        _current_cancel_event.reset(token)

    assert interrupted_flags == [True]
    assert image_edit_factory.get_local_image_edit_cache_size() == 0


def test_vlm_ocr_engine_cancels_between_regions_and_releases(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    engine = TransformersVlmOcrEngine(key="rolmocr", name="RolmOCR", model_dir=tmp_path)
    cancel_event = threading.Event()
    released: list[bool] = []
    monkeypatch.setattr(engine, "release", lambda: released.append(True))
    monkeypatch.setattr(engine, "_runtime", SimpleNamespace(get=lambda: SimpleNamespace(model=None, processor=None, device="cpu")))

    calls = 0

    def _fake_generate(runtime: object, crop: Image.Image, prompt: str) -> tuple[str, float]:
        nonlocal calls
        calls += 1
        cancel_event.set()
        return "hi", 0.9

    monkeypatch.setattr(engine, "_generate", _fake_generate)
    token = _current_cancel_event.set(cancel_event)
    try:
        regions = [
            OCRInputRegion(id="r1", bbox=(0, 0, 20, 20)),
            OCRInputRegion(id="r2", bbox=(20, 20, 40, 40)),
        ]
        with pytest.raises(ExecutionCancelledError):
            engine._recognize(Image.new("RGB", (64, 64)), regions)
    finally:
        _current_cancel_event.reset(token)

    assert calls == 1


def test_enhancer_tiled_cancels_mid_tile_and_clears_session_cache(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _create_session.cache_clear()
    fake_session = SimpleNamespace(
        get_inputs=lambda: [SimpleNamespace(name="input")],
        get_outputs=lambda: [SimpleNamespace(name="output")],
    )
    monkeypatch.setattr(
        "models.enhance.engine.create_session_with_trt_fallback",
        lambda *a, **kw: fake_session,
    )
    model_file = tmp_path / "model.onnx"
    model_file.write_bytes(b"\x08\x07")
    enhancer = OnnxImageEnhancer(
        key="waifu2x_swin_unet_art_scan_2x",
        model_path=model_file,
        scale=2,
        providers=["CPUExecutionProvider"],
    )
    assert _create_session.cache_info().currsize == 1
    clear_enhancer_cache()
    assert _create_session.cache_info().currsize == 0

    cancel_event = threading.Event()
    tile_runs = 0

    def _fake_run_model(tile: np.ndarray) -> np.ndarray:
        nonlocal tile_runs
        tile_runs += 1
        cancel_event.set()
        return np.zeros((tile.shape[0] * 2, tile.shape[1] * 2, 3), dtype=np.uint8)

    monkeypatch.setattr(enhancer, "_run_model", _fake_run_model)
    token = _current_cancel_event.set(cancel_event)
    try:
        with pytest.raises(ExecutionCancelledError):
            enhancer._enhance_tiled(np.zeros((600, 600, 3), dtype=np.uint8))
    finally:
        _current_cancel_event.reset(token)

    assert tile_runs == 1


def test_execution_http_endpoints_and_only_if_idle_clear_caches() -> None:
    registry = get_execution_registry()
    entry = registry.register("aio_ai", execution_id="http-test-exec", model_key="flux2")
    client = TestClient(app)
    try:
        active_res = client.get("/execution/active")
        assert active_res.status_code == 200
        assert active_res.json()["activeCount"] >= 1

        busy_clear = client.post("/memory/clear-caches?only_if_idle=true")
        assert busy_clear.status_code == 200
        assert busy_clear.json()["status"] == "skipped_busy"

        cancel_res = client.post("/execution/cancel")
        assert cancel_res.status_code == 200
        assert entry.cancel_event.is_set() is True
    finally:
        registry.finish_request("http-test-exec")

    idle_clear = client.post("/memory/clear-caches?only_if_idle=true")
    assert idle_clear.status_code == 200
    assert idle_clear.json()["status"] == "all_caches_cleared"


def _png_bytes() -> bytes:
    buf = BytesIO()
    Image.new("RGB", (32, 32), (255, 255, 255)).save(buf, format="PNG")
    return buf.getvalue()


def test_routes_map_execution_cancelled_error_to_http_499(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import json

    from routers import inpainting as inpainting_router
    from routers import ocr as ocr_router
    from routers import segmentation as segmentation_router
    from routers import translation as translation_router
    from services import inpainting_execution

    client = TestClient(app)
    png = _png_bytes()

    # 1. /segment
    class _CancelSegmenter:
        key = "sam2_text"

        async def segment(self, **kwargs: object) -> object:
            raise ExecutionCancelledError("segment cancelled")

    monkeypatch.setattr(segmentation_router, "get_segmenter", lambda **kw: _CancelSegmenter())
    seg_res = client.post(
        "/segment",
        data={"regions": json.dumps([{"id": "r1", "bbox": [0, 0, 10, 10]}])},
        files={"file": ("page.png", png, "image/png")},
    )
    assert seg_res.status_code == 499

    # 2. /segment/interactive
    from models.segmentation.sam2_interactive import Sam2TextSegmenter

    class _CancelInteractiveSegmenter(Sam2TextSegmenter):
        def __init__(self) -> None:
            self.key = "sam2_text"

        def segment_interactive(self, *args: object, **kwargs: object) -> object:
            raise ExecutionCancelledError("interactive segment cancelled")

    monkeypatch.setattr(
        segmentation_router, "get_segmenter", lambda **kw: _CancelInteractiveSegmenter()
    )
    inter_res = client.post(
        "/segment/interactive",
        data={"points": json.dumps([{"x": 5, "y": 5, "label": 1}])},
        files={"file": ("page.png", png, "image/png")},
    )
    assert inter_res.status_code == 499

    # 3. /translate
    async def _cancel_translate(*args: object, **kwargs: object) -> object:
        raise ExecutionCancelledError("translate cancelled")

    monkeypatch.setattr(translation_router, "run_cached_translation", _cancel_translate)
    tr_res = client.post(
        "/translate",
        data={
            "source_language": "ja",
            "target_language": "en",
            "regions": json.dumps([{"id": "r1", "text": "こんにちは"}]),
        },
    )
    assert tr_res.status_code == 499

    # 4. /ocr (auto-detect path)
    async def _cancel_detect_seeds(*args: object, **kwargs: object) -> object:
        raise ExecutionCancelledError("ocr detect cancelled")

    monkeypatch.setattr(ocr_router, "detect_text_seeds", _cancel_detect_seeds)
    ocr_res = client.post(
        "/ocr",
        data={"language": "ja"},
        files={"file": ("page.png", png, "image/png")},
    )
    assert ocr_res.status_code == 499

    # 5. /inpaint (inpainter execution path)
    class _CancelInpainter:
        key = "lama_manga"

        async def inpaint(self, *args: object, **kwargs: object) -> object:
            raise ExecutionCancelledError("inpaint cancelled")

    monkeypatch.setattr(inpainting_execution, "get_inpainter", lambda **kw: _CancelInpainter())
    # Use a patterned image so solid-fill heuristic forwards to model inpaint.
    arr = np.indices((32, 32)).sum(axis=0) % 2 * 255
    rgb = np.stack([arr, (arr + 80) % 255, (arr + 160) % 255], axis=-1).astype(np.uint8)
    buf = BytesIO()
    Image.fromarray(rgb, mode="RGB").save(buf, format="PNG")
    inpaint_res = client.post(
        "/inpaint",
        data={"regions": json.dumps([{"id": "r1", "bbox": [4, 4, 28, 28]}])},
        files={"file": ("page.png", buf.getvalue(), "image/png")},
    )
    assert inpaint_res.status_code == 499

    # 6. /inpaint (auto-segment path inside _auto_detect_regions)
    class _StubDetector:
        key = "stub_det"

        async def detect(self, image: object) -> list[object]:
            return [SimpleNamespace(bbox=(4, 4, 20, 20), model_key="stub_det")]

    monkeypatch.setattr(inpainting_router, "get_detector", lambda **kw: _StubDetector())
    monkeypatch.setattr(inpainting_router, "get_segmenter", lambda **kw: _CancelSegmenter())
    inpaint_auto_res = client.post(
        "/inpaint",
        files={"file": ("page.png", buf.getvalue(), "image/png")},
    )
    assert inpaint_auto_res.status_code == 499
