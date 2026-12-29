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
