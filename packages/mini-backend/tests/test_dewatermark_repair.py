from __future__ import annotations

import io
import json
import subprocess
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import cv2
import numpy as np
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from app import app
from core.cancellation import (
    ExecutionCancelledError,
    _current_cancel_event,
    get_current_cancel_event,
    get_execution_registry,
    raise_if_cancelled,
)
from core.device import DeviceInfo
from core.models_store import write_install_marker
from models.errors import InferenceError, MissingDependencyError, ModelNotInstalledError
from models.execution import InferenceBusyError
from models.image_edit import qwen_turbo
from models.image_edit.factory import list_local_image_edit_models
from models.image_edit.registry import LOCAL_IMAGE_EDIT_SPECS, QWEN_TURBO_ID
from models.image_edit.storage import local_image_edit_runtime_ready
from models.manifests import manifest_assets_by_path, manifest_declared_total
from routers.dewatermark import router
from schemas.dewatermark import DewatermarkRoiModel
from services import dewatermark_repair


def _model_fixture(root: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setenv("KOMA_MODELS_ROOT", str(root))
    directory = root / QWEN_TURBO_ID
    for relative in LOCAL_IMAGE_EDIT_SPECS[QWEN_TURBO_ID].required_local_paths():
        target = directory / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"test weight")
    write_install_marker(QWEN_TURBO_ID)
    return directory


def _stub_qwen_runtime(root: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    directory = _model_fixture(root, monkeypatch)
    binary = root / "sd-cli"
    binary.write_bytes(b"stub")
    monkeypatch.setenv("KOMA_SD_CLI_BIN", str(binary))
    return directory


def _png(page: np.ndarray) -> bytes:
    output = io.BytesIO()
    Image.fromarray(page).save(output, format="PNG")
    return output.getvalue()


def _client() -> TestClient:
    application = FastAPI()
    application.include_router(router)
    return TestClient(application)


def test_qwen_requires_all_four_components_and_the_matching_cli(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    directory = _model_fixture(tmp_path, monkeypatch)
    paths = LOCAL_IMAGE_EDIT_SPECS[QWEN_TURBO_ID].required_local_paths()
    assets = manifest_assets_by_path(QWEN_TURBO_ID)
    assert len(paths) == 4
    assert sum(assets[path]["size"] for path in paths) == manifest_declared_total(QWEN_TURBO_ID)
    assert local_image_edit_runtime_ready(QWEN_TURBO_ID)
    source = Image.new("RGB", (100, 99))
    monkeypatch.setenv("KOMA_SD_CLI_BIN", str(tmp_path / "missing-sd-cli"))
    assert not next(item for item in list_local_image_edit_models(has_gpu=False) if item["key"] == QWEN_TURBO_ID)["available"]
    with pytest.raises(MissingDependencyError, match="sd-cli"):
        qwen_turbo.edit_qwen_turbo(source, "Remove watermark")
    (directory / paths[2]).write_bytes(b"")
    assert not local_image_edit_runtime_ready(QWEN_TURBO_ID)
    with pytest.raises(ModelNotInstalledError):
        qwen_turbo.edit_qwen_turbo(source, "Remove watermark")


def test_qwen_cli_schedule_cpu_limits_and_cleanup(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    directory = _model_fixture(tmp_path, monkeypatch)
    binary = tmp_path / "sd-cli"
    binary.write_bytes(b"stub")
    monkeypatch.setenv("KOMA_SD_CLI_BIN", str(binary))
    inputs = Image.new("RGB", (566, 566), (7, 42, 99))
    folders: list[Path] = []
    runs: list[list[str]] = []

    def run(arguments: list[str], folder: Path) -> None:
        folders.append(folder)
        runs.append(arguments)
        assert Path(arguments[0]).samefile(binary)
        for option, path in zip(
            ("--diffusion-model", "--llm", "--llm_vision", "--vae"),
            LOCAL_IMAGE_EDIT_SPECS[QWEN_TURBO_ID].required_local_paths(),
            strict=True,
        ):
            assert Path(arguments[arguments.index(option) + 1]) == directory / path
        for option, value in (
            ("--steps", "8"), ("--cfg-scale", "1.0"), ("--backend", "cpu"), ("-W", "576"), ("-H", "576"),
        ):
            assert arguments[arguments.index(option) + 1] == value
        assert len(arguments[arguments.index("--sigmas") + 1].split(",")) == 9
        with Image.open(arguments[arguments.index("-r") + 1]) as reference:
            assert reference.size == inputs.size
        assert arguments[arguments.index("-p") + 1] == "erase logo"
        Image.new("RGB", (576, 576), (88, 77, 66)).save(arguments[arguments.index("-o") + 1])

    monkeypatch.setattr(qwen_turbo, "_run_cli", run)
    device = DeviceInfo(
        name="GPU",
        has_gpu=True,
        onnx_provider="CPUExecutionProvider",
        available_onnx_providers=("CPUExecutionProvider",),
        vram_gb=24,
        acceleration_profile="nvidia-cuda",
        active_profile="cpu",
    )
    edited = qwen_turbo.edit_qwen_turbo(inputs, "erase logo", device_info=device)
    assert edited.size == inputs.size
    assert edited.getpixel((111, 111)) == (88, 77, 66)
    assert len(runs) == 1
    assert not folders[0].exists()
    with qwen_turbo._EDIT_LOCK, pytest.raises(InferenceBusyError):
        qwen_turbo.edit_qwen_turbo(inputs, "erase logo")


@pytest.mark.parametrize("size", [(576, 357), (357, 576), (1000, 601), (1513, 2001), (320, 224)])
def test_qwen_matches_sd_cli_reference_grid_and_returns_original_size(
    size: tuple[int, int], tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    _model_fixture(tmp_path, monkeypatch)
    binary = tmp_path / "sd-cli"
    binary.write_bytes(b"stub")
    monkeypatch.setenv("KOMA_SD_CLI_BIN", str(binary))
    source = Image.new("RGB", size, (32, 54, 72))

    def run(arguments: list[str], folder: Path) -> None:
        width = int(arguments[arguments.index("-W") + 1])
        height = int(arguments[arguments.index("-H") + 1])
        assert width % 32 == height % 32 == 0
        assert 64 <= min(width, height) <= max(width, height) <= 1024
        with Image.open(folder / "reference.png") as reference:
            assert reference.width * height == reference.height * width
        Image.new("RGB", (width, height), (67, 70, 92)).save(folder / "output.png")

    monkeypatch.setattr(qwen_turbo, "_run_cli", run)
    result = qwen_turbo.edit_qwen_turbo(source, "Remove the watermark", prefer_cpu=True)
    assert result.size == size
    assert result.getpixel((0, 0)) == (67, 70, 92)


def test_qwen_cancel_stops_process_and_waits_for_cleanup(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    event = threading.Event()
    steps: list[str] = []

    class RunningEdit:
        returncode: int | None = None

        def __enter__(self) -> RunningEdit:
            return self

        def __exit__(self, *args: object) -> None:
            steps.append("close")

        def poll(self) -> int | None:
            return self.returncode

        def wait(self, timeout: float | None = None) -> int:
            if self.returncode is not None:
                steps.append("wait")
                return self.returncode
            event.set()
            raise subprocess.TimeoutExpired("sd-cli", timeout or 0)

        def terminate(self) -> None:
            steps.append("terminate")
            self.returncode = -1

    monkeypatch.setattr(qwen_turbo.subprocess, "Popen", lambda *args, **kwargs: RunningEdit())
    token = _current_cancel_event.set(event)
    try:
        with pytest.raises(ExecutionCancelledError):
            qwen_turbo._run_cli(["sd-cli"], tmp_path)
    finally:
        _current_cancel_event.reset(token)
    assert steps == ["terminate", "wait", "close"]


def test_cli_only_receives_runtime_environment(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("KOMA_LOCAL_API_SESSION_SECRET", "test-session")
    monkeypatch.setenv("UNRELATED_SERVICE_TOKEN", "test-only")
    monkeypatch.setenv("CUDA_VISIBLE_DEVICES", "1")
    program = (
        "import os, sys\n"
        "safe = 'KOMA_LOCAL_API_SESSION_SECRET' not in os.environ and 'UNRELATED_SERVICE_TOKEN' not in os.environ\n"
        "sys.exit(0 if safe and os.getenv('CUDA_VISIBLE_DEVICES') == '1' else 1)"
    )
    qwen_turbo._run_cli([sys.executable, "-c", program], tmp_path)


def test_cancelling_qwen_does_not_stop_another_stage(monkeypatch: pytest.MonkeyPatch) -> None:
    registry = get_execution_registry()
    other = registry.register("ocr", execution_id="separate-ocr")
    execution_id = "dewatermark-scoped-cancel"
    started = threading.Event()
    finished = threading.Event()

    def wait_for_cancel(image: Image.Image, prompt: str, *, seed: int) -> Image.Image:
        event = get_current_cancel_event()
        assert event is not None
        started.set()
        try:
            assert event.wait(10)
            raise_if_cancelled()
            pytest.fail("Expected the local edit to be cancelled")
        finally:
            finished.set()

    monkeypatch.setattr(dewatermark_repair, "edit_qwen_turbo", wait_for_cancel)
    try:
        with _client() as client, ThreadPoolExecutor(max_workers=1) as worker:
            pending = worker.submit(
                client.post,
                "/dewatermark/repair",
                headers={"X-Koma-Execution-Id": execution_id},
                files={"file": ("page.png", _png(np.zeros((120, 240, 3), dtype=np.uint8)), "image/png")},
                data={"boxes": json.dumps([dict(x=2, y=0, width=88, height=40)])},
            )
            assert started.wait(10)
            cancelled = TestClient(app).post("/execution/cancel", params={"execution_id": execution_id})
            assert cancelled.status_code == 200
            assert cancelled.json()["cancelled"] == 1
            assert pending.result(timeout=10).status_code == 499
            assert finished.wait(5)
            assert not other.cancel_event.is_set()
    finally:
        registry.finish_request(other.execution_id)


def test_local_repair_matches_border_color_and_feathers_only_inward(monkeypatch: pytest.MonkeyPatch) -> None:
    source = np.full((160, 200, 3), (145, 137, 178), dtype=np.uint8)
    source[65:75, 65:108] = (238, 225, 255)

    def shifted(image: Image.Image, prompt: str, *, seed: int) -> Image.Image:
        return Image.new("RGB", image.size, (141, 134, 171))

    monkeypatch.setattr(dewatermark_repair, "edit_qwen_turbo", shifted)
    box = DewatermarkRoiModel(x=50, y=50, width=75, height=42)
    with Image.open(io.BytesIO(dewatermark_repair.repair_with_qwen(source, [box]))) as result:
        observed = np.asarray(result)
    assert np.all(observed == (145, 137, 178))


def test_manual_repair_limits_context_and_writes_only_selected_pixels(monkeypatch: pytest.MonkeyPatch) -> None:
    page = np.random.default_rng(44).integers(0, 256, size=(3000, 700, 3), dtype=np.uint8)
    boxes = [dict(x=88, y=2300, width=96, height=56), dict(x=320, y=2410, width=40, height=40)]
    calls: list[tuple[int, int]] = []

    def edit(image: Image.Image, prompt: str, *, seed: int) -> Image.Image:
        assert seed == 43
        calls.append(image.size)
        assert "watermark" in prompt and "dialogue" in prompt
        return Image.new("RGB", image.size, (50, 240, 130))

    monkeypatch.setattr(dewatermark_repair, "edit_qwen_turbo", edit)
    with _client() as client:
        response = client.post(
            "/dewatermark/repair", files={"file": ("strip.png", _png(page), "image/png")},
            data={"boxes": json.dumps(boxes), "seed": "43"},
        )
    assert response.status_code == 200
    assert response.headers["content-type"] == "image/png"
    assert calls == [(576, 576)]
    with Image.open(io.BytesIO(response.content)) as image:
        pixels = np.asarray(image)
    mask = np.zeros(page.shape[:2], dtype=bool)
    mask[2300:2356, 88:184] = True
    mask[2410:2450, 320:360] = True
    assert np.array_equal(page[~mask], pixels[~mask])
    assert np.all(pixels[mask] == (50, 240, 130))


@pytest.mark.parametrize("error, code", [
    (ModelNotInstalledError("incomplete bundle"), 400),
    (MissingDependencyError("missing sd-cli"), 400),
    (InferenceBusyError("busy"), 503),
    (InferenceError("failed"), 503),
    (ExecutionCancelledError("cancelled"), 499),
])
def test_manual_repair_handles_local_failures(monkeypatch: pytest.MonkeyPatch, error: RuntimeError, code: int) -> None:
    def fail(image: Image.Image, prompt: str, *, seed: int) -> Image.Image:
        raise error

    monkeypatch.setattr(dewatermark_repair, "edit_qwen_turbo", fail)
    page = np.zeros((120, 240, 3), dtype=np.uint8)
    with _client() as client:
        response = client.post(
            "/dewatermark/repair", files={"file": ("page.png", _png(page), "image/png")},
            data={"boxes": json.dumps([dict(x=2, y=0, width=88, height=40)])},
        )
    assert response.status_code == code
    assert response.headers["content-type"] == "application/json"


@pytest.mark.parametrize("vertical", [False, True])
@pytest.mark.parametrize("inverted", [False, True])
def test_qwen_keeps_crossing_dialogue_even_if_the_edit_erases_it(
    monkeypatch: pytest.MonkeyPatch, vertical: bool, inverted: bool,
) -> None:
    original = np.full((180, 400, 3), 255, np.uint8)
    cv2.putText(original, "READ THIS LINE", (23, 112), cv2.FONT_HERSHEY_DUPLEX, 0.82, (18, 18, 18), 2, cv2.LINE_AA)
    cv2.rectangle(original, (141, 56), (265, 73), (198, 79, 205), -1)
    if inverted:
        original = 255 - original
    box = DewatermarkRoiModel(x=130, y=44, width=171, height=77)
    if vertical:
        original = np.ascontiguousarray(original.transpose(1, 0, 2))
        box = DewatermarkRoiModel(x=44, y=130, width=77, height=171)
    blank = 0 if inverted else 255

    def erase(image: Image.Image, prompt: str, *, seed: int) -> Image.Image:
        assert ("black speech bubble" if inverted else "white speech bubble") in prompt
        return Image.new("RGB", image.size, (blank, blank, blank))

    monkeypatch.setattr(dewatermark_repair, "edit_qwen_turbo", erase)
    output = dewatermark_repair.repair_with_qwen(original, [box])
    result = np.asarray(Image.open(io.BytesIO(output)))
    letters = original[:, :, 0] == (237 if inverted else 18)
    assert np.array_equal(result[letters], original[letters])
    assert (result[60, 172] if not vertical else result[172, 60]).tolist() == [blank] * 3


def test_qwen_rejects_new_artwork_inside_a_light_dialogue_area(monkeypatch: pytest.MonkeyPatch) -> None:
    page = np.full((180, 400, 3), 255, np.uint8)
    cv2.putText(page, "READ THIS LINE", (23, 112), cv2.FONT_HERSHEY_DUPLEX, 0.82, (18, 18, 18), 2, cv2.LINE_AA)
    cv2.rectangle(page, (141, 56), (265, 73), (198, 79, 205), -1)
    boxes = [dict(x=130, y=44, width=171, height=77)]

    def draw_over_dialogue(image: Image.Image, prompt: str, *, seed: int) -> Image.Image:
        changed = np.array(image)
        cv2.circle(changed, (200, 80), 32, (47, 51, 85), -1)
        return Image.fromarray(changed)

    monkeypatch.setattr(dewatermark_repair, "edit_qwen_turbo", draw_over_dialogue)
    with _client() as client:
        response = client.post(
            "/dewatermark/repair", files={"file": ("bubble.png", _png(page), "image/png")},
            data={"boxes": json.dumps(boxes)},
        )
    assert response.status_code == 400
    assert "text area" in response.json()["detail"]


def _grain_paper(height: int, width: int, *, seed: int = 19, mean: float = 236.0, stdev: float = 3.0) -> np.ndarray:
    noise = np.random.default_rng(seed).normal(mean, stdev, size=(height, width, 1))
    return np.clip(np.rint(np.repeat(noise, 3, axis=2)), 0, 255).astype(np.uint8)


def _colored_mark(page: np.ndarray, left: int, top: int, right: int, bottom: int) -> None:
    cv2.rectangle(page, (left, top), (right, bottom), (78, 78, 78), -1)
    cv2.rectangle(page, (left + 12, top + 14), (right - 12, bottom - 28), (42, 96, 198), -1)
    cv2.circle(page, ((left + right) // 2, (top + bottom) // 2 - 6), 16, (228, 226, 220), -1)
    cv2.rectangle(page, (left + 18, bottom - 24), (right - 18, bottom - 8), (214, 176, 64), -1)


def _luma(pixels: np.ndarray) -> np.ndarray:
    return pixels.astype(np.float32).mean(axis=2)


def test_qwen_rebuilds_isolated_colored_mark_on_grained_paper(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    _stub_qwen_runtime(tmp_path, monkeypatch)
    page = _grain_paper(420, 420)
    _colored_mark(page, 148, 268, 268, 388)
    box = DewatermarkRoiModel(x=140, y=260, width=136, height=136)
    calls: list[tuple[int, int]] = []

    def hallucinate(image: Image.Image, prompt: str, *, seed: int) -> Image.Image:
        calls.append(image.size)
        canvas = np.array(image)
        cv2.circle(canvas, (208, 328), 28, (36, 34, 48), -1)
        cv2.ellipse(canvas, (208, 320), (16, 9), 0, 0, 360, (210, 210, 214), -1)
        return Image.fromarray(canvas)

    monkeypatch.setattr(dewatermark_repair, "edit_qwen_turbo", hallucinate)
    output = dewatermark_repair.repair_with_qwen(page, [box], seed=42)
    result = np.asarray(Image.open(io.BytesIO(output)))
    selected = np.zeros(page.shape[:2], dtype=bool)
    selected[box.y : box.y + box.height, box.x : box.x + box.width] = True
    mark = _luma(result[276:380, 156:260])
    neighbor = _luma(page[220:252, 148:268])
    assert calls == []
    assert np.array_equal(result[~selected], page[~selected])
    assert float(mark.mean()) > 220
    assert abs(float(mark.mean()) - float(neighbor.mean())) < 6
    assert 1.2 < float(mark.std()) < 7.5
    assert float((mark < 200).mean()) < 0.01
    assert float((_luma(result)[selected] < 80).mean()) < 0.002


@pytest.mark.parametrize(
    "kind",
    ["text", "stroke", "gradient", "detail", "partial", "flat"],
)
def test_qwen_keeps_model_pixels_when_paper_evidence_is_weak(
    monkeypatch: pytest.MonkeyPatch, kind: str,
) -> None:
    if kind == "detail":
        page = np.random.default_rng(23).integers(30, 220, size=(360, 360, 3), dtype=np.uint8)
    elif kind == "gradient":
        page = np.zeros((360, 360, 3), dtype=np.uint8)
        for row in range(360):
            page[row] = int(208 + 42 * row / 359)
        page = np.clip(
            page.astype(np.float32) + np.random.default_rng(5).normal(0, 2.4, page.shape), 0, 255,
        ).astype(np.uint8)
    elif kind == "flat":
        page = np.full((360, 360, 3), 255, dtype=np.uint8)
    else:
        page = _grain_paper(360, 360, seed=29)
    _colored_mark(page, 118, 198, 238, 318)
    box = DewatermarkRoiModel(x=110, y=190, width=136, height=136)
    if kind == "text":
        cv2.putText(page, "READ THIS", (36, 250), cv2.FONT_HERSHEY_DUPLEX, 0.9, (18, 18, 18), 2, cv2.LINE_AA)
    elif kind == "stroke":
        cv2.line(page, (20, 250), (340, 250), (16, 16, 16), 3)
    elif kind == "partial":
        box = DewatermarkRoiModel(x=150, y=230, width=48, height=48)

    def identity(image: Image.Image, prompt: str, *, seed: int) -> Image.Image:
        return image.copy()

    def paint(image: Image.Image, prompt: str, *, seed: int) -> Image.Image:
        return Image.new("RGB", image.size, (12, 220, 90))

    monkeypatch.setattr(dewatermark_repair, "edit_qwen_turbo", identity if kind == "text" else paint)
    result = np.asarray(Image.open(io.BytesIO(dewatermark_repair.repair_with_qwen(page, [box]))))
    selected = np.zeros(page.shape[:2], dtype=bool)
    selected[box.y : box.y + box.height, box.x : box.x + box.width] = True
    writable = selected.copy()
    if kind == "text":
        letters = page[:, :, 0] == 18
        assert np.array_equal(result[~selected], page[~selected])
        assert np.array_equal(result[letters], page[letters])
        return
    assert np.array_equal(result[~selected], page[~selected])
    assert np.all(result[writable] == (12, 220, 90))


def test_qwen_keeps_model_pixels_for_multiple_boxes(monkeypatch: pytest.MonkeyPatch) -> None:
    page = _grain_paper(420, 520, seed=31)
    _colored_mark(page, 48, 268, 168, 388)
    _colored_mark(page, 300, 268, 420, 388)
    boxes = [
        DewatermarkRoiModel(x=40, y=260, width=136, height=136),
        DewatermarkRoiModel(x=292, y=260, width=136, height=136),
    ]

    def paint(image: Image.Image, prompt: str, *, seed: int) -> Image.Image:
        return Image.new("RGB", image.size, (12, 220, 90))

    monkeypatch.setattr(dewatermark_repair, "edit_qwen_turbo", paint)
    result = np.asarray(Image.open(io.BytesIO(dewatermark_repair.repair_with_qwen(page, boxes))))
    selected = np.zeros(page.shape[:2], dtype=bool)
    selected[260:396, 40:176] = True
    selected[260:396, 292:428] = True
    assert np.array_equal(result[~selected], page[~selected])
    assert np.all(result[selected] == (12, 220, 90))


def test_paper_rebuild_still_requires_the_qwen_bundle(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setenv("KOMA_MODELS_ROOT", str(tmp_path))
    page = _grain_paper(420, 420, seed=41)
    _colored_mark(page, 148, 268, 268, 388)
    box = DewatermarkRoiModel(x=140, y=260, width=136, height=136)
    with pytest.raises(ModelNotInstalledError, match="Qwen-Image"):
        dewatermark_repair.repair_with_qwen(page, [box])


def test_paper_rebuild_requires_sd_cli(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _model_fixture(tmp_path, monkeypatch)
    monkeypatch.setenv("KOMA_SD_CLI_BIN", str(tmp_path / "missing-sd-cli"))
    page = _grain_paper(420, 420, seed=41)
    _colored_mark(page, 148, 268, 268, 388)
    box = DewatermarkRoiModel(x=140, y=260, width=136, height=136)
    with pytest.raises(MissingDependencyError, match="sd-cli"):
        dewatermark_repair.repair_with_qwen(page, [box])


def test_paper_rebuild_does_not_skip_busy_or_cancellation(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    _stub_qwen_runtime(tmp_path, monkeypatch)
    page = _grain_paper(420, 420, seed=43)
    _colored_mark(page, 148, 268, 268, 388)
    box = DewatermarkRoiModel(x=140, y=260, width=136, height=136)
    with qwen_turbo._EDIT_LOCK, pytest.raises(InferenceBusyError, match="running"):
        dewatermark_repair.repair_with_qwen(page, [box])
    event = threading.Event()
    event.set()
    token = _current_cancel_event.set(event)
    try:
        with pytest.raises(ExecutionCancelledError):
            dewatermark_repair.repair_with_qwen(page, [box])
    finally:
        _current_cancel_event.reset(token)


@pytest.mark.parametrize("level", [95, 150, 190])
def test_qwen_keeps_crossing_gray_letters_when_the_model_is_identity(
    monkeypatch: pytest.MonkeyPatch, level: int,
) -> None:
    page = _grain_paper(420, 420, seed=47)
    _colored_mark(page, 148, 268, 268, 388)
    cv2.putText(page, "TEXT", (96, 330), cv2.FONT_HERSHEY_SIMPLEX, 1.4, (level, level, level), 2, cv2.LINE_AA)
    box = DewatermarkRoiModel(x=140, y=260, width=136, height=136)

    def identity(image: Image.Image, prompt: str, *, seed: int) -> Image.Image:
        return image.copy()

    monkeypatch.setattr(dewatermark_repair, "edit_qwen_turbo", identity)
    result = np.asarray(Image.open(io.BytesIO(dewatermark_repair.repair_with_qwen(page, [box]))))
    selected = np.zeros(page.shape[:2], dtype=bool)
    selected[box.y : box.y + box.height, box.x : box.x + box.width] = True
    letters = np.all(page == level, axis=2)
    assert int(letters.sum()) > 40
    assert np.array_equal(result[~selected], page[~selected])
    assert np.array_equal(result[letters], page[letters])
    assert np.array_equal(result, page)


@pytest.mark.parametrize("level", [150, 190])
@pytest.mark.parametrize("slope", [0, 18])
def test_qwen_keeps_tight_gray_stroke_across_isolated_paper_mark(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, level: int, slope: int,
) -> None:
    _stub_qwen_runtime(tmp_path, monkeypatch)
    page = _grain_paper(420, 420, seed=47)
    _colored_mark(page, 148, 268, 268, 388)
    cv2.line(page, (70, 328), (350, 328 + slope), (level, level, level), 1)
    box = DewatermarkRoiModel(x=147, y=267, width=123, height=123)
    calls: list[tuple[int, int]] = []

    def identity(image: Image.Image, prompt: str, *, seed: int) -> Image.Image:
        calls.append(image.size)
        return image.copy()

    monkeypatch.setattr(dewatermark_repair, "edit_qwen_turbo", identity)
    result = np.asarray(Image.open(io.BytesIO(dewatermark_repair.repair_with_qwen(page, [box]))))
    selected = np.zeros(page.shape[:2], dtype=bool)
    selected[box.y : box.y + box.height, box.x : box.x + box.width] = True
    stroke = np.all(page == level, axis=2)
    assert int(stroke.sum()) > 40
    assert calls
    assert np.array_equal(result[~selected], page[~selected])
    assert np.array_equal(result[stroke], page[stroke])
    assert np.array_equal(result, page)


def test_paper_rebuild_does_not_copy_dark_donor_detail(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    _stub_qwen_runtime(tmp_path, monkeypatch)
    page = _grain_paper(420, 420, seed=53)
    _colored_mark(page, 148, 268, 268, 388)
    page[230, 170:190] = 18
    box = DewatermarkRoiModel(x=140, y=260, width=136, height=136)

    def identity(image: Image.Image, prompt: str, *, seed: int) -> Image.Image:
        return image.copy()

    monkeypatch.setattr(dewatermark_repair, "edit_qwen_turbo", identity)
    result = np.asarray(Image.open(io.BytesIO(dewatermark_repair.repair_with_qwen(page, [box]))))
    selected = np.zeros(page.shape[:2], dtype=bool)
    selected[box.y : box.y + box.height, box.x : box.x + box.width] = True
    filled = _luma(result[276:380, 156:260])
    assert np.array_equal(result[~selected], page[~selected])
    assert np.array_equal(result[230, 170:190], page[230, 170:190])
    assert float(filled.mean()) > 220
    assert float((filled < 200).mean()) < 0.01
    assert int(filled.min()) > 200


def test_paper_rebuild_is_stable_when_the_next_edit_is_identity(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    _stub_qwen_runtime(tmp_path, monkeypatch)
    page = _grain_paper(420, 420, seed=59)
    _colored_mark(page, 148, 268, 268, 388)
    box = DewatermarkRoiModel(x=140, y=260, width=136, height=136)
    first = np.asarray(Image.open(io.BytesIO(dewatermark_repair.repair_with_qwen(page, [box]))))

    def identity(image: Image.Image, prompt: str, *, seed: int) -> Image.Image:
        return image.copy()

    monkeypatch.setattr(dewatermark_repair, "edit_qwen_turbo", identity)
    second = np.asarray(Image.open(io.BytesIO(dewatermark_repair.repair_with_qwen(first, [box]))))
    selected = np.zeros(page.shape[:2], dtype=bool)
    selected[box.y : box.y + box.height, box.x : box.x + box.width] = True
    assert np.array_equal(first[~selected], page[~selected])
    assert np.array_equal(second, first)


def test_manual_repair_refuses_empty_invalid_or_outside_rectangles(monkeypatch: pytest.MonkeyPatch) -> None:
    def reject(image: Image.Image, prompt: str, *, seed: int) -> Image.Image:
        pytest.fail("The model must not run on invalid boxes.")

    monkeypatch.setattr(dewatermark_repair, "edit_qwen_turbo", reject)
    raw = _png(np.zeros((120, 240, 3), dtype=np.uint8))
    valid = dict(x=12, y=12, width=18, height=28)
    with _client() as client:
        for boxes in ([], [valid] * 33, [dict(valid, x=236)], [dict(valid, height=1)]):
            response = client.post(
                "/dewatermark/repair", files={"file": ("page.png", raw, "image/png")},
                data={"boxes": json.dumps(boxes)},
            )
            assert response.status_code in (400, 422)
