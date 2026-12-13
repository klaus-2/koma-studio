from __future__ import annotations

import base64
import json
import sys
from io import BytesIO
from pathlib import Path

import httpx
import numpy as np
import pytest
from PIL import Image

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from schemas.image_edit import ImageEditModelConfig  # noqa: E402
from services.image_edit_engine import (  # noqa: E402
    ImageEditEngineError,
    build_gemini_generation_config,
    call_openai_images_edits_multipart,
    compose_segments_seam_safe,
    composite_preserved_artwork,
    is_official_openai_api_base,
    letterbox_pad_image,
    letterbox_unpad_image,
    plan_segments_with_config,
    prepare_upload_image_bytes,
    select_gemini_aspect_ratio,
    select_openai_edit_size,
    validate_output_image_bytes,
)


def _png_bytes(width: int, height: int, color: tuple[int, int, int] = (240, 240, 240)) -> bytes:
    buf = BytesIO()
    Image.new("RGB", (width, height), color).save(buf, format="PNG")
    return buf.getvalue()


def test_letterbox_pad_and_unpad_preserves_dimensions_for_tall_webtoon() -> None:
    src = Image.new("RGB", (400, 1200), (255, 255, 255))
    src.putpixel((0, 0), (200, 10, 10))
    src.putpixel((399, 1199), (10, 200, 10))

    padded, crop_box = letterbox_pad_image(src)
    assert padded.size[0] > 400
    assert padded.size[1] == 1200
    assert crop_box != (0.0, 0.0, 1.0, 1.0)

    scaled_back = padded.resize((padded.size[0] * 2, padded.size[1] * 2), Image.Resampling.NEAREST)
    restored = letterbox_unpad_image(scaled_back, crop_box, (400, 1200))
    assert restored.size == (400, 1200)
    assert restored.getpixel((0, 0))[0] > 150
    assert restored.getpixel((399, 1199))[1] > 150


def test_letterbox_pad_skips_when_ratio_close() -> None:
    src = Image.new("RGB", (800, 1200), (255, 255, 255))
    padded, crop_box = letterbox_pad_image(src)
    assert padded.size == (800, 1200)
    assert crop_box == (0.0, 0.0, 1.0, 1.0)


def test_plan_segments_with_config_respects_slicing_modes() -> None:
    tall = Image.new("RGB", (800, 3200), (255, 255, 255))
    bboxes = [(100, 1350, 400, 1500)]

    disabled = plan_segments_with_config(
        tall, bboxes, ImageEditModelConfig(slicing_mode="disabled")
    )
    assert len(disabled) == 1
    assert disabled[0].start_y == 0 and disabled[0].end_y == 3200

    custom = plan_segments_with_config(
        tall,
        bboxes,
        ImageEditModelConfig(slicing_mode="custom", segment_height=1000, segment_overlap=120),
    )
    assert len(custom) >= 3
    assert custom[0].start_y == 0
    assert custom[-1].end_y == 3200


def test_compose_segments_seam_safe_avoids_text_ghosting() -> None:
    original = Image.new("RGB", (200, 300), (240, 240, 240))
    win1_img = Image.new("RGB", (200, 180), (10, 10, 10))
    win2_img = Image.new("RGB", (200, 180), (200, 200, 200))
    from services.image_edit_engine import SegmentWindow

    windows = [SegmentWindow(0, 180), SegmentWindow(120, 300)]
    stitched = compose_segments_seam_safe(
        original=original,
        windows=windows,
        edited_segments=[win1_img, win2_img],
        bboxes=[(20, 135, 180, 165)],
    )
    out = Image.open(BytesIO(stitched)).convert("RGB")
    assert out.size == (200, 300)
    assert out.getpixel((10, 10)) == (10, 10, 10)
    assert out.getpixel((10, 290)) == (200, 200, 200)


def test_composite_preserved_artwork_keeps_outer_pixels_exact() -> None:
    orig = Image.new("RGB", (100, 100), (20, 40, 60))
    edited = Image.new("RGB", (100, 100), (230, 230, 230))
    composited = composite_preserved_artwork(
        original=orig,
        edited=edited,
        bboxes=[(40, 40, 60, 60)],
        margin_px=4,
        feather_px=2,
    )
    assert composited.getpixel((5, 5)) == (20, 40, 60)
    assert composited.getpixel((50, 50)) == (230, 230, 230)


def test_validate_output_image_bytes_rejects_corrupt_or_empty() -> None:
    with pytest.raises(ImageEditEngineError):
        validate_output_image_bytes(b"")
    with pytest.raises(ImageEditEngineError):
        validate_output_image_bytes(b"not-an-image")
    valid = validate_output_image_bytes(_png_bytes(16, 16))
    assert valid.size == (16, 16)


def test_build_gemini_generation_config_includes_model_params() -> None:
    cfg = ImageEditModelConfig(
        temperature=0.35,
        top_p=0.9,
        seed=42,
        max_tokens=2048,
        image_quality="2k",
        aspect_ratio_strategy="pad_unpad",
    )
    gen = build_gemini_generation_config(cfg, 900, 1600)
    assert gen["responseModalities"] == ["TEXT", "IMAGE"]
    assert gen["temperature"] == 0.35
    assert gen["topP"] == 0.9
    assert gen["seed"] == 42
    assert gen["maxOutputTokens"] == 2048
    assert gen["imageConfig"] == {"imageSize": "2K", "aspectRatio": "9:16"}


def test_select_aspect_ratio_and_openai_size() -> None:
    assert select_gemini_aspect_ratio(1000, 1000) == "1:1"
    assert select_gemini_aspect_ratio(800, 1400) == "9:16"
    assert select_openai_edit_size(800, 1200) == "1024x1536"
    assert select_openai_edit_size(1400, 800) == "1536x1024"
    assert select_openai_edit_size(1000, 1000) == "1024x1024"
    assert is_official_openai_api_base("https://api.openai.com/v1")
    assert not is_official_openai_api_base("https://openrouter.ai/api/v1")


def test_prepare_upload_image_bytes_compresses_when_above_limit() -> None:
    rng = np.random.default_rng(7)
    arr = rng.integers(0, 255, size=(160, 160, 3), dtype=np.uint8)
    buf = BytesIO()
    Image.fromarray(arr, mode="RGB").save(buf, format="PNG")
    raw = buf.getvalue()
    assert len(raw) > 25_000

    compressed, mime, filename = prepare_upload_image_bytes(raw, max_bytes=20_000)
    assert len(compressed) <= 20_000
    assert mime in {"image/webp", "image/jpeg"}
    assert filename in {"image.webp", "image.jpg"}


@pytest.mark.asyncio
async def test_call_openai_images_edits_multipart_sends_form_data() -> None:
    captured: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured["url"] = str(request.url)
        captured["ct"] = request.headers.get("content-type", "")
        body = request.read()
        captured["has_image"] = b'name="image"' in body
        captured["has_fidelity"] = b'name="input_fidelity"' in body and b"high" in body
        captured["has_quality"] = b'name="quality"' in body and b"high" in body
        captured["has_size"] = b'name="size"' in body and b"1024x1536" in body
        return httpx.Response(
            200, json={"data": [{"b64_json": base64.b64encode(_png_bytes(8, 8)).decode("ascii")}]}
        )

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    res = await call_openai_images_edits_multipart(
        api_base="https://api.openai.com/v1",
        api_key="sk-test",
        model_name="gpt-image-1.5",
        prompt="Edit bubbles",
        image_bytes=_png_bytes(8, 16),
        width=800,
        height=1200,
        client=client,
        model_config=ImageEditModelConfig(image_quality="4k", input_fidelity="high"),
    )
    assert "data" in res
    assert captured["url"] == "https://api.openai.com/v1/images/edits"
    assert "multipart/form-data" in str(captured["ct"])
    assert captured["has_image"]
    assert captured["has_fidelity"]
    assert captured["has_quality"]
    assert captured["has_size"]


def test_local_image_edit_device_selection_respects_profile_ordinal_and_cpu_override() -> None:
    import types
    from core.device import DeviceInfo
    from models.image_edit.engine import _select_device_and_dtype
    from models.image_edit.registry import LOCAL_IMAGE_EDIT_SPECS

    spec = LOCAL_IMAGE_EDIT_SPECS["flux2_klein_4b_gguf_q4"]

    # 1. CPU override never touches torch.cuda.is_available() or mps.is_available().
    def _boom() -> bool:
        raise AssertionError("must not probe GPU on CPU override or wrong backend")

    cuda_1 = DeviceInfo(
        name="RTX 1",
        has_gpu=True,
        onnx_provider="CUDAExecutionProvider",
        available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
        vram_gb=12.0,
        ordinal=1,
        acceleration_profile="nvidia-cuda",
        torch_gpu_available=True,
        onnx_gpu_available=True,
    )
    fake_boom_torch = types.SimpleNamespace(
        float32="fp32",
        float16="fp16",
        bfloat16="bf16",
        cuda=types.SimpleNamespace(is_available=_boom),
        backends=types.SimpleNamespace(mps=types.SimpleNamespace(is_available=_boom)),
    )
    dev, dtype, vram = _select_device_and_dtype(
        fake_boom_torch, spec, device_info=cuda_1, prefer_cpu=True
    )
    assert (dev, dtype, vram) == ("cpu", "fp32", None)

    # 2. DirectML profile has no Torch GPU -> stays CPU without touching CUDA.
    dml_info = DeviceInfo(
        name="AMD RX",
        has_gpu=True,
        onnx_provider="DmlExecutionProvider",
        available_onnx_providers=("DmlExecutionProvider", "CPUExecutionProvider"),
        vram_gb=8.0,
        dxgi_index=0,
        acceleration_profile="windows-directml",
        torch_gpu_available=False,
        onnx_gpu_available=True,
    )
    dev, dtype, vram = _select_device_and_dtype(fake_boom_torch, spec, device_info=dml_info)
    assert (dev, dtype, vram) == ("cpu", "fp32", None)

    # 3. CUDA ordinal 1 queries mem_get_info(1) and selects "cuda:1".
    queried: list[int] = []
    fake_cuda_torch = types.SimpleNamespace(
        float32="fp32",
        float16="fp16",
        bfloat16="bf16",
        version=types.SimpleNamespace(cuda="12.4", hip=None),
        cuda=types.SimpleNamespace(
            is_available=lambda: True,
            device_count=lambda: 2,
            is_bf16_supported=lambda: True,
            mem_get_info=lambda idx=0: (queried.append(idx) or (8 * 1024**3, 12 * 1024**3)),
        ),
    )
    dev, dtype, vram = _select_device_and_dtype(fake_cuda_torch, spec, device_info=cuda_1)
    assert dev == "cuda:1"
    assert dtype == "bf16"
    assert vram == 8 * 1024**3
    assert queried == [1]

    # 4. MPS selects "mps" without touching CUDA.
    mps_info = DeviceInfo(
        name="Apple Silicon",
        has_gpu=True,
        onnx_provider="CoreMLExecutionProvider",
        available_onnx_providers=("CoreMLExecutionProvider", "CPUExecutionProvider"),
        vram_gb=None,
        acceleration_profile="apple-mps",
        torch_gpu_available=True,
        onnx_gpu_available=True,
    )
    fake_mps_torch = types.SimpleNamespace(
        float32="fp32",
        float16="fp16",
        bfloat16="bf16",
        cuda=types.SimpleNamespace(is_available=_boom),
        backends=types.SimpleNamespace(mps=types.SimpleNamespace(is_available=lambda: True)),
    )
    dev, dtype, vram = _select_device_and_dtype(fake_mps_torch, spec, device_info=mps_info)
    assert (dev, dtype, vram) == ("mps", "fp16", None)


def test_local_image_edit_factory_cache_separates_ordinals_and_cpu_and_propagates_to_runtimes(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from core.device import DeviceInfo
    from models.image_edit import engine as ie_engine
    from models.image_edit import factory as ie_factory

    ie_factory.clear_image_edit_cache()
    try:
        cuda_1 = DeviceInfo(
            name="RTX 1",
            has_gpu=True,
            onnx_provider="CUDAExecutionProvider",
            available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
            vram_gb=12.0,
            ordinal=1,
            acceleration_profile="nvidia-cuda",
            torch_gpu_available=True,
            onnx_gpu_available=True,
        )
        cuda_0 = DeviceInfo(
            name="RTX 0",
            has_gpu=True,
            onnx_provider="CUDAExecutionProvider",
            available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
            vram_gb=12.0,
            ordinal=0,
            acceleration_profile="nvidia-cuda",
            torch_gpu_available=True,
            onnx_gpu_available=True,
        )
        cpu_info = DeviceInfo(
            name="CPU",
            has_gpu=False,
            onnx_provider="CPUExecutionProvider",
            available_onnx_providers=("CPUExecutionProvider",),
            vram_gb=None,
            acceleration_profile="cpu",
            torch_gpu_available=False,
            onnx_gpu_available=False,
        )

        active_device: list[DeviceInfo] = [cuda_1]
        monkeypatch.setattr(ie_factory, "get_device_info", lambda: active_device[0], raising=False)
        monkeypatch.setattr(ie_engine, "resolve_local_image_edit_model_dir", lambda _k: tmp_path)

        load_calls: list[tuple[bool, int | None, bool, bool]] = []

        def _fake_load(
            spec: object,
            model_dir: Path,
            *,
            skip_text_encoder: bool = False,
            device_info: DeviceInfo | None = None,
            prefer_cpu: bool = False,
        ) -> tuple[object, object, str]:
            del spec, model_dir
            load_calls.append(
                (
                    skip_text_encoder,
                    device_info.ordinal if device_info is not None else None,
                    bool(device_info.has_gpu) if device_info is not None else False,
                    prefer_cpu,
                )
            )
            target = (
                "cpu"
                if prefer_cpu or device_info is None or not device_info.has_gpu
                else f"cuda:{device_info.ordinal}"
            )
            return object(), object(), target

        monkeypatch.setattr(ie_engine, "_load_diffusers_pipeline", _fake_load)

        model_key = "local_image_edit:flux2_klein_4b_gguf_q4"
        eng_c1_a = ie_factory.get_local_image_edit_engine(model_key, device_info=cuda_1)
        eng_c1_b = ie_factory.get_local_image_edit_engine(model_key, device_info=cuda_1)
        assert eng_c1_a is eng_c1_b

        # Switch global device to cuda:0 and ensure cuda:1 engine still uses cuda:1 on normal + clean.
        active_device[0] = cuda_0
        assert eng_c1_a._build_runtime()[2] == "cuda:1"
        assert eng_c1_a._build_clean_runtime()[2] == "cuda:1"

        eng_c0 = ie_factory.get_local_image_edit_engine(model_key, device_info=cuda_0)
        assert eng_c0 is not eng_c1_a
        assert eng_c0._build_runtime()[2] == "cuda:0"
        assert eng_c0._build_clean_runtime()[2] == "cuda:0"

        eng_cpu = ie_factory.get_local_image_edit_engine(model_key, device_info=cpu_info)
        assert eng_cpu is not eng_c0
        assert eng_cpu._build_runtime()[2] == "cpu"
        assert eng_cpu._build_clean_runtime()[2] == "cpu"

        assert load_calls == [
            (False, 1, True, False),
            (True, 1, True, False),
            (False, 0, True, False),
            (True, 0, True, False),
            (False, None, False, False),
            (True, None, False, False),
        ]
    finally:
        ie_factory.clear_image_edit_cache()


def test_local_image_edit_bf16_queries_selected_ordinal_context() -> None:
    import contextlib
    import types
    from core.device import DeviceInfo
    from models.image_edit.engine import _select_device_and_dtype
    from models.image_edit.registry import LOCAL_IMAGE_EDIT_SPECS

    spec = LOCAL_IMAGE_EDIT_SPECS["flux2_klein_4b_gguf_q4"]
    cuda_1 = DeviceInfo(
        name="RTX 1",
        has_gpu=True,
        onnx_provider="CUDAExecutionProvider",
        available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
        vram_gb=12.0,
        ordinal=1,
        acceleration_profile="nvidia-cuda",
        torch_gpu_available=True,
        onnx_gpu_available=True,
    )

    current_device = [0]
    bf16_queried_on: list[int] = []

    @contextlib.contextmanager
    def _cuda_device(idx: int):
        prev = current_device[0]
        current_device[0] = idx
        try:
            yield
        finally:
            current_device[0] = prev

    def _is_bf16_supported() -> bool:
        bf16_queried_on.append(current_device[0])
        return current_device[0] == 0

    fake_torch = types.SimpleNamespace(
        float32="fp32",
        float16="fp16",
        bfloat16="bf16",
        version=types.SimpleNamespace(cuda="12.4", hip=None),
        cuda=types.SimpleNamespace(
            is_available=lambda: True,
            device_count=lambda: 2,
            device=_cuda_device,
            is_bf16_supported=_is_bf16_supported,
            mem_get_info=lambda idx=0: (8 * 1024**3, 12 * 1024**3),
        ),
    )

    dev, dtype, _vram = _select_device_and_dtype(fake_torch, spec, device_info=cuda_1)
    assert dev == "cuda:1"
    assert bf16_queried_on == [1]
    assert dtype == "fp16"


def test_local_image_edit_offload_failure_on_ordinal_does_not_retry_default_gpu() -> None:
    from models.image_edit.engine import _apply_memory_optimizations
    from models.image_edit.registry import LOCAL_IMAGE_EDIT_SPECS

    # 1. Sequential CPU offload failure on ordinal 1 must propagate, not retry on GPU 0.
    seq_calls: list[int] = []

    class _SeqPipe:
        def enable_vae_slicing(self) -> None:
            pass

        def enable_vae_tiling(self) -> None:
            pass

        def enable_sequential_cpu_offload(self, gpu_id: int = 0) -> None:
            seq_calls.append(gpu_id)
            raise ValueError("sequential offload failed on cuda:1")

    spec_seq = LOCAL_IMAGE_EDIT_SPECS["longcat_image_edit_turbo"]
    with pytest.raises(ValueError, match="sequential offload failed"):
        _apply_memory_optimizations(
            _SeqPipe(), spec=spec_seq, device="cuda:1", free_vram_bytes=4 * 1024**3
        )
    assert seq_calls == [1]

    # 2. Model CPU offload failure on ordinal 1 must propagate, not retry on GPU 0.
    model_calls: list[int] = []

    class _ModelPipe:
        def enable_vae_slicing(self) -> None:
            pass

        def enable_vae_tiling(self) -> None:
            pass

        def enable_model_cpu_offload(self, gpu_id: int = 0) -> None:
            model_calls.append(gpu_id)
            raise TypeError("model offload failed on cuda:1")

    spec_model = LOCAL_IMAGE_EDIT_SPECS["instruct_pix2pix"]
    with pytest.raises(TypeError, match="model offload failed"):
        _apply_memory_optimizations(
            _ModelPipe(), spec=spec_model, device="cuda:1", free_vram_bytes=4 * 1024**3
        )
    assert model_calls == [1]


def test_image_edit_offload_preserves_explicit_zero_and_rejects_implicit_gpu_one() -> None:
    from models.image_edit.engine import LocalImageEditError, _apply_memory_optimizations
    from models.image_edit.registry import LOCAL_IMAGE_EDIT_SPECS

    calls: list[int | None] = []

    class IndexedPipe:
        def enable_model_cpu_offload(self, gpu_id: int | None = None) -> None:
            calls.append(gpu_id)

    class DefaultOnlyPipe:
        def enable_model_cpu_offload(self) -> None:
            pytest.fail("cannot offload to an implicit GPU when cuda:1 was requested")

    spec = LOCAL_IMAGE_EDIT_SPECS["instruct_pix2pix"]
    _apply_memory_optimizations(IndexedPipe(), spec=spec, device="cuda:0", free_vram_bytes=None)
    assert calls == [0]
    with pytest.raises(LocalImageEditError, match="cuda:1"):
        _apply_memory_optimizations(DefaultOnlyPipe(), spec=spec, device="cuda:1", free_vram_bytes=None)
