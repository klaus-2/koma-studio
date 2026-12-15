from __future__ import annotations

import asyncio
import threading
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np
import pytest
from PIL import Image

from core.device import DeviceInfo, get_device_info
from models.detection.split_detector.detector import SplitDetectorCpu
from models.detection.ysgyolo_obb.detector import _resolve_input_hw, decode_obb_predictions
from models.engine_cache import LruEngineCache
from models.segmentation.sam2_interactive import Sam2TextSegmenter
from models.translation import local_gguf
from services.device_fallback import ExecutionFailedError, run_with_cpu_fallback
from services.openai_compatible import is_loopback_url
from utils.workers import run_native


def test_ysgyolo_obb_end2end_does_not_treat_class_id_as_confidence() -> None:
    raw = np.array(
        [
            [400.0, 400.0, 200.0, 100.0, 0.01, 3.0, 0.0],
            [800.0, 800.0, 320.0, 160.0, 0.85, 1.0, 0.0],
        ],
        dtype=np.float32,
    )[None]
    dets = decode_obb_predictions(
        raw,
        img_w=800,
        img_h=1200,
        input_w=1600,
        input_h=1600,
        end2end=True,
        conf_threshold=0.25,
    )
    assert len(dets) == 1
    assert dets[0].score == pytest.approx(0.85, abs=1e-4)
    assert dets[0].bbox == (320, 540, 480, 660)


def test_ysgyolo_obb_resolves_dynamic_input_hw() -> None:
    fake_session = SimpleNamespace(
        get_inputs=lambda: [SimpleNamespace(shape=[1, 3, 1600, 1600])]
    )
    assert _resolve_input_hw(fake_session) == (1600, 1600)


def test_split_detector_cpu_feeds_orig_target_sizes_and_decodes_3_outputs() -> None:
    captured_feed: dict[str, object] = {}

    class _FakeBlockSession:
        def get_inputs(self) -> list[object]:
            return [
                SimpleNamespace(name="images", shape=["N", 3, 640, 640]),
                SimpleNamespace(name="orig_target_sizes", shape=["N", 2]),
            ]

        def run(self, _outputs: object, feed: dict[str, object]) -> list[np.ndarray]:
            captured_feed.update(feed)
            labels = np.array([[0, 1]], dtype=np.int64)
            boxes = np.array([[[80.0, 100.0, 360.0, 260.0], [10.0, 10.0, 20.0, 20.0]]], dtype=np.float32)
            scores = np.array([[0.75, 0.10]], dtype=np.float32)
            return [labels, boxes, scores]

    det = SplitDetectorCpu(confidence_threshold=0.35)
    img = Image.new("RGB", (800, 1200), (255, 255, 255))
    out = det._run_block_detector(_FakeBlockSession(), img)
    assert "orig_target_sizes" in captured_feed
    assert np.array_equal(captured_feed["orig_target_sizes"], np.array([[800, 1200]], dtype=np.int64))
    assert len(out) == 1
    assert out[0][0] == (80, 100, 360, 260)


def test_sam2_text_maps_inputs_and_named_outputs_with_and_without_bbox() -> None:
    captured_feeds: list[dict[str, np.ndarray]] = []

    class _FakeEncoder:
        def get_inputs(self) -> list[object]:
            return [SimpleNamespace(name="pixel_values", shape=[1, 3, 1024, 1024])]

        def run(self, _outputs: object, _feed: dict[str, object]) -> list[np.ndarray]:
            return [
                np.zeros((1, 32, 4, 4), dtype=np.float32),
                np.zeros((1, 64, 2, 2), dtype=np.float32),
                np.zeros((1, 256, 1, 1), dtype=np.float32),
            ]

    class _FakeDecoder:
        def get_inputs(self) -> list[object]:
            return [
                SimpleNamespace(name="input_points", shape=["B", 1, "N", 2]),
                SimpleNamespace(name="input_labels", shape=["B", 1, "N"]),
                SimpleNamespace(name="input_boxes", shape=["B", "M", 4]),
                SimpleNamespace(name="image_embeddings.0", shape=["B", 32, 4, 4]),
                SimpleNamespace(name="image_embeddings.1", shape=["B", 64, 2, 2]),
                SimpleNamespace(name="image_embeddings.2", shape=["B", 256, 1, 1]),
            ]

        def get_outputs(self) -> list[object]:
            return [
                SimpleNamespace(name="iou_scores"),
                SimpleNamespace(name="pred_masks"),
                SimpleNamespace(name="object_score_logits"),
            ]

        def run(self, _outputs: object, feed: dict[str, np.ndarray]) -> list[np.ndarray]:
            captured_feeds.append(feed)
            iou_scores = np.array([[[0.2, 0.92, 0.5]]], dtype=np.float32)
            pred_masks = np.full((1, 1, 3, 16, 16), -1.0, dtype=np.float32)
            pred_masks[0, 0, 1, 4:12, 4:12] = 2.0
            obj_logits = np.array([[[1.0]]], dtype=np.float32)
            return [iou_scores, pred_masks, obj_logits]

    seg = Sam2TextSegmenter()
    seg._encoder = _FakeEncoder()
    seg._decoder = _FakeDecoder()
    rgb = np.zeros((64, 64, 3), dtype=np.uint8)

    res_box = seg.segment_interactive(rgb, bbox=(8, 8, 56, 56))
    assert res_box.score == pytest.approx(0.92, abs=1e-4)
    assert int(np.count_nonzero(res_box.mask)) > 0
    assert set(captured_feeds[-1].keys()) == {
        "input_points",
        "input_labels",
        "input_boxes",
        "image_embeddings.0",
        "image_embeddings.1",
        "image_embeddings.2",
    }

    res_nobox = seg.segment_interactive(rgb, bbox=None)
    assert res_nobox.score == pytest.approx(0.92, abs=1e-4)
    assert captured_feeds[-1]["input_boxes"].shape == (1, 0, 4)


def test_local_gguf_uses_in_process_llama_runtime_by_default(tmp_path) -> None:
    gguf_file = tmp_path / "Hy-MT3-1.8B-Q4_K_M.gguf"
    gguf_file.write_bytes(b"GGUF")
    translator = local_gguf.GGUFLocalTranslator("hy_mt3_1_8b", model_dir=tmp_path)
    sentinel = object()

    with (
        patch.object(translator, "_build_llama_cpp", return_value=sentinel) as mock_inproc,
        patch.object(translator, "_build_llama_server") as mock_srv,
    ):
        translator._ensure_runtime()

    assert translator._llm is sentinel
    mock_inproc.assert_called_once()
    mock_srv.assert_not_called()


def test_workers_run_native_handles_six_concurrent_jobs_without_busy_error() -> None:
    async def _run() -> list[int]:
        return await asyncio.gather(*(run_native(lambda x: x * 2, i) for i in range(6)))

    assert asyncio.run(_run()) == [0, 2, 4, 6, 8, 10]


def test_engine_cache_clear_unblocks_in_flight_waiter() -> None:
    cache: LruEngineCache[str, str] = LruEngineCache(2)
    started = threading.Event()
    release = threading.Event()
    waiter_attached = threading.Event()
    builder_errors: list[Exception] = []
    waiter_errors: list[Exception] = []
    unexpected_builds: list[str] = []

    def _slow_build() -> str:
        started.set()
        release.wait(timeout=5.0)
        return "engine"

    def _builder() -> None:
        try:
            cache.get_or_build("k", _slow_build)
        except Exception as exc:  # noqa: BLE001
            builder_errors.append(exc)

    def _unexpected_waiter_build() -> str:
        unexpected_builds.append("unexpected")
        return "unused"

    def _waiter() -> None:
        try:
            cache.get_or_build("k", _unexpected_waiter_build)
        except Exception as exc:  # noqa: BLE001
            waiter_errors.append(exc)

    t1 = threading.Thread(target=_builder)
    t2 = threading.Thread(target=_waiter)
    t1.start()
    try:
        assert started.wait(timeout=5.0)
        in_flight_future = cache._builds["k"].future
        original_result = in_flight_future.result

        def _signal_and_wait(timeout: float | None = None) -> str:
            waiter_attached.set()
            return original_result(timeout=timeout)

        with patch.object(in_flight_future, "result", side_effect=_signal_and_wait):
            t2.start()
            assert waiter_attached.wait(timeout=5.0)
            cache.clear()
            t2.join(timeout=5.0)
    finally:
        release.set()
        t1.join(timeout=5.0)
        if t2.ident is not None:
            t2.join(timeout=5.0)

    assert not t1.is_alive()
    assert not t2.is_alive()
    assert not builder_errors
    assert not unexpected_builds
    assert len(waiter_errors) == 1 and "cleared" in str(waiter_errors[0]).lower()


def test_device_fallback_does_not_release_oom_caches_on_non_oom_error() -> None:
    device = get_device_info()

    async def _failing(_dev: DeviceInfo, _use_gpu: bool) -> None:
        raise ValueError("INVALID_ARGUMENT: wrong input shape")

    with (
        patch("services.device_fallback.run_oom_transition_releasers") as mock_oom_rel,
        patch("services.device_fallback.release_gpu_memory") as mock_gpu_rel,
    ):
        with pytest.raises(ExecutionFailedError):
            asyncio.run(run_with_cpu_fallback(_failing, device=device, use_gpu=True, stage="detect"))

    mock_oom_rel.assert_not_called()
    mock_gpu_rel.assert_not_called()


def test_is_loopback_url_recognizes_local_endpoints() -> None:
    assert is_loopback_url("http://127.0.0.1:31415/v1") is True
    assert is_loopback_url("http://localhost:11434/v1") is True
    assert is_loopback_url("http://[::1]:8080/v1") is True
    assert is_loopback_url("http://0.0.0.0:31415/v1") is True
    assert is_loopback_url("https://api.openai.com/v1") is False
