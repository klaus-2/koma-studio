from __future__ import annotations

import json
import sys
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from PIL import Image

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from core.config import normalize_stage_model_key  # noqa: E402
from core.device import DeviceInfo, release_onnx_gpu_memory  # noqa: E402
from models.errors import GpuOutOfMemoryError  # noqa: E402
from models.image_edit import (  # noqa: E402
    LOCAL_IMAGE_EDIT_MODEL_IDS,
    LOCAL_IMAGE_EDIT_SPECS,
    LocalImageEditEngine,
    LocalImageEditError,
    clear_image_edit_cache,
    ensure_local_image_edit_model_installed,
    get_local_image_edit_cache_size,
    get_local_image_edit_engine,
    list_local_image_edit_models,
    local_image_edit_runtime_ready,
    prepare_local_edit_prompt,
)
from models.ocr.common import ModelFilesMissingError, RuntimeDependencyMissingError  # noqa: E402
from routers import cloud_tools, pipeline  # noqa: E402
from schemas.image_edit import AioAiOptions, AioAiRegionGuidance, ImageEditModelConfig  # noqa: E402
from services.cloud_aio_ai import run_aio_ai_image_edit  # noqa: E402
from services.cloud_cleaning import clean_image_with_ai  # noqa: E402


def _make_png(width: int = 35, height: int = 29, color: tuple[int, int, int] = (240, 240, 240)) -> bytes:
    buf = BytesIO()
    Image.new("RGB", (width, height), color).save(buf, format="PNG")
    return buf.getvalue()


def _populate_dummy_model_files(models_root: Path, model_id: str) -> Path:
    spec = LOCAL_IMAGE_EDIT_SPECS[model_id]
    model_dir = models_root / model_id
    for rel_path in spec.required_local_paths():
        target = model_dir / rel_path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"stub-weight-bytes")
    (model_dir / "manifest.json").write_text(
        json.dumps({"modelId": model_id, "status": "installed"}),
        encoding="utf-8",
    )
    return model_dir


def test_registry_specs_and_key_normalization() -> None:
    expected_ids = {
        "instruct_pix2pix",
        "magicbrush_lcm",
        "hq_edit",
        "sdxl_instruct_pix2pix",
        "flux2_klein_4b_gguf_q2",
        "flux2_klein_4b_gguf_q4",
        "flux2_klein_4b_gguf_q8",
        "flux2_klein_4b",
        "longcat_image_edit_turbo",
        "qwen_image_edit_2511_gguf_q2",
        "qwen_image_edit_2511_gguf_q4",
        "qwen_image_edit_2511",
        "firered_image_edit_1_1_gguf_q3",
        "firered_image_edit_1_1",
        "rorem_sdcpp",
        "flux3_klein_sdcpp",
        "qwen_image_2_1_sdcpp",
        "qwen_controlnet_inpaint",
    }
    assert set(LOCAL_IMAGE_EDIT_MODEL_IDS) == expected_ids
    assert (
        normalize_stage_model_key("clean", "local_image_edit:flux2_klein_4b_gguf_q4")
        == "local_image_edit:flux2_klein_4b_gguf_q4"
    )
    assert LOCAL_IMAGE_EDIT_SPECS["instruct_pix2pix"].compatibility == "clean_only"
    assert LOCAL_IMAGE_EDIT_SPECS["sdxl_instruct_pix2pix"].compatibility == "clean_only"
    assert "gguf/flux-2-klein-4b-Q4_K_M.gguf" in LOCAL_IMAGE_EDIT_SPECS["flux2_klein_4b_gguf_q4"].required_local_paths()
    assert "gguf/qwen-image-edit-2511-Q4_K_M.gguf" in LOCAL_IMAGE_EDIT_SPECS["qwen_image_edit_2511_gguf_q4"].required_local_paths()


def test_storage_readiness_and_list_models(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setenv("KOMA_MODELS_ROOT", str(tmp_path))

    initial = list_local_image_edit_models(has_gpu=True)
    assert len(initial) == len(LOCAL_IMAGE_EDIT_SPECS)
    assert len(initial) == 18
    assert all(item["available"] is False for item in initial)
    assert not local_image_edit_runtime_ready("instruct_pix2pix")

    _populate_dummy_model_files(tmp_path, "instruct_pix2pix")
    assert local_image_edit_runtime_ready("instruct_pix2pix")

    after = {item["key"]: item for item in list_local_image_edit_models(has_gpu=True)}
    assert after["instruct_pix2pix"]["available"] is True
    assert after["flux2_klein_4b_gguf_q4"]["available"] is False


def test_ensure_local_image_edit_model_installed_hybrid_repo(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.setenv("KOMA_MODELS_ROOT", str(tmp_path))
    import models.image_edit.storage as storage_mod

    spec = LOCAL_IMAGE_EDIT_SPECS["flux2_klein_4b_gguf_q4"]
    fake_assets = {
        rel_path: {
            "path": rel_path,
            "sha256": f"{index:064x}",
            "size": 100 + index,
        }
        for index, rel_path in enumerate(spec.required_local_paths(), start=1)
    }

    monkeypatch.setattr(storage_mod, "manifest_assets_by_path", lambda _id: fake_assets)
    monkeypatch.setattr(storage_mod, "manifest_declared_total", lambda _id: 99999)

    downloads: list[tuple[str, list[str], Path, str | None, int | None]] = []

    def _fake_ensure_file_from_hf(
        *,
        repo: str,
        candidate_paths: list[str],
        target_path: Path,
        revision: str = "main",
        expected_sha256: str | None = None,
        expected_size: int | None = None,
    ) -> dict[str, object]:
        del revision
        downloads.append((repo, list(candidate_paths), target_path, expected_sha256, expected_size))
        target_path.parent.mkdir(parents=True, exist_ok=True)
        target_path.write_bytes(b"ok")
        return {"size": expected_size or 2, "sha256": expected_sha256, "downloaded": True}

    monkeypatch.setattr(storage_mod, "ensure_file_from_hf", _fake_ensure_file_from_hf)

    result = ensure_local_image_edit_model_installed("flux2_klein_4b_gguf_q4")
    assert result["installed"] is True
    assert result["model_id"] == "flux2_klein_4b_gguf_q4"
    gguf_calls = [call for call in downloads if call[0] == "unsloth/FLUX.2-klein-4B-GGUF"]
    assert len(gguf_calls) == 1
    assert gguf_calls[0][1] == ["flux-2-klein-4b-Q4_K_M.gguf"]
    assert gguf_calls[0][2] == tmp_path / "flux2_klein_4b_gguf_q4" / "gguf" / "flux-2-klein-4b-Q4_K_M.gguf"


def test_prepare_local_edit_prompt_enforces_mode_and_compacts_clip() -> None:
    ip2p_spec = LOCAL_IMAGE_EDIT_SPECS["instruct_pix2pix"]
    with pytest.raises(LocalImageEditError, match="AI Clean only"):
        prepare_local_edit_prompt(spec=ip2p_spec, mode="aio_ai", regions=[])

    long_extra = " ".join(f"word{i}" for i in range(100))
    compacted = prepare_local_edit_prompt(
        spec=ip2p_spec,
        mode="clean",
        regions=[],
        additional_instructions=long_extra,
    )
    assert len(compacted.split()) <= 64

    longcat_spec = LOCAL_IMAGE_EDIT_SPECS["longcat_image_edit_turbo"]
    quoted = prepare_local_edit_prompt(
        spec=longcat_spec,
        mode="aio_ai",
        regions=[{"bbox": [10, 20, 100, 120], "translated_text": "Ola Mundo!"}],
        aio_options=AioAiOptions(style_mode="match_original", sfx_mode="translate"),
        source_language="ja",
        target_language="pt-BR",
    )
    assert '"Ola Mundo!"' in quoted
    assert "pt-BR" in quoted or "match_original" in quoted or '"Ola Mundo!"' in quoted


def test_engine_missing_diffusers_dependency_and_missing_files(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.setenv("KOMA_MODELS_ROOT", str(tmp_path))
    monkeypatch.setitem(sys.modules, "torch", SimpleNamespace(
        cuda=SimpleNamespace(is_available=lambda: False, is_initialized=lambda: False),
        backends=SimpleNamespace(mps=SimpleNamespace(is_available=lambda: False)),
        float32="float32",
    ))
    monkeypatch.setitem(sys.modules, "diffusers", None)

    engine = LocalImageEditEngine("instruct_pix2pix")
    with pytest.raises(RuntimeDependencyMissingError):
        engine.edit_image_sync(
            image=Image.new("RGB", (32, 32)),
            mode="clean",
            regions=[],
        )

    fake_diffusers = SimpleNamespace()
    monkeypatch.setitem(sys.modules, "diffusers", fake_diffusers)
    with pytest.raises(ModelFilesMissingError):
        engine.edit_image_sync(
            image=Image.new("RGB", (32, 32)),
            mode="clean",
            regions=[],
        )


def test_engine_inference_forwards_config_restores_size_and_maps_oom(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.setenv("KOMA_MODELS_ROOT", str(tmp_path))
    clear_image_edit_cache()
    _populate_dummy_model_files(tmp_path, "flux2_klein_4b_gguf_q4")

    recorded_kwargs: dict[str, Any] = {}
    loaded_dtypes: list[Any] = []
    loaded_pipes: list[Any] = []
    device_info_calls = 0
    raise_oom = False

    class _FakeGenerator:
        def __init__(self, device: str = "cpu") -> None:
            self.device = device
            self.seed: int | None = None

        def manual_seed(self, seed: int) -> _FakeGenerator:
            self.seed = seed
            return self

    class _DummyCtx:
        def __enter__(self) -> None:
            return None

        def __exit__(self, *_args: object) -> None:
            return None

    cuda_cleanup_calls: list[str] = []
    fake_torch = SimpleNamespace(
        cuda=SimpleNamespace(
            is_available=lambda: True,
            is_initialized=lambda: True,
            is_bf16_supported=lambda: True,
            mem_get_info=lambda _idx=0: (10 * 1024**3, 12 * 1024**3),
            empty_cache=lambda: cuda_cleanup_calls.append("empty_cache"),
            ipc_collect=lambda: cuda_cleanup_calls.append("ipc_collect"),
        ),
        backends=SimpleNamespace(mps=SimpleNamespace(is_available=lambda: False)),
        bfloat16="bfloat16",
        float16="float16",
        float32="float32",
        Generator=_FakeGenerator,
        inference_mode=lambda: _DummyCtx(),
    )

    class _FakePipe:
        def __init__(self) -> None:
            self.model_offloaded = False

        def enable_vae_slicing(self) -> None:
            return None

        def enable_vae_tiling(self) -> None:
            return None

        def enable_model_cpu_offload(self) -> None:
            self.model_offloaded = True

        def __call__(
            self,
            *,
            prompt: str,
            image: Image.Image,
            num_inference_steps: int,
            guidance_scale: float,
            width: int,
            height: int,
            generator: Any = None,
        ) -> Any:
            if raise_oom:
                raise RuntimeError("CUDA out of memory while running transformer")
            recorded_kwargs.update(
                {
                    "prompt": prompt,
                    "input_size": image.size,
                    "num_inference_steps": num_inference_steps,
                    "guidance_scale": guidance_scale,
                    "width": width,
                    "height": height,
                    "seed": getattr(generator, "seed", None),
                }
            )
            return SimpleNamespace(images=[Image.new("RGB", (width, height), (90, 140, 200))])

    class _FakeTransformer:
        @classmethod
        def from_single_file(cls, path: str, **_kwargs: Any) -> dict[str, str]:
            return {"gguf_path": path}

    class _FakeKleinPipe:
        @classmethod
        def from_pretrained(cls, _path: str, **kwargs: Any) -> _FakePipe:
            loaded_dtypes.append(kwargs.get("torch_dtype"))
            pipe = _FakePipe()
            loaded_pipes.append(pipe)
            return pipe

    fake_diffusers = SimpleNamespace(
        GGUFQuantizationConfig=lambda compute_dtype: {"compute_dtype": compute_dtype},
        Flux2Transformer2DModel=_FakeTransformer,
        Flux2KleinPipeline=_FakeKleinPipe,
    )

    import models.image_edit.factory as image_edit_factory

    def _fake_cuda_device_info() -> DeviceInfo:
        nonlocal device_info_calls
        device_info_calls += 1
        return DeviceInfo(
            name="Fake CUDA 12GB",
            has_gpu=True,
            onnx_provider="CUDAExecutionProvider",
            available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
            vram_gb=12.0,
            ordinal=None,
            acceleration_profile="nvidia-cuda",
            torch_gpu_available=True,
            onnx_gpu_available=True,
        )

    monkeypatch.setitem(sys.modules, "torch", fake_torch)
    monkeypatch.setitem(sys.modules, "diffusers", fake_diffusers)
    monkeypatch.setattr(image_edit_factory, "get_device_info", _fake_cuda_device_info)

    engine = get_local_image_edit_engine("local_image_edit:flux2_klein_4b_gguf_q4")
    assert get_local_image_edit_cache_size() == 1

    out_bytes = engine.edit_image_sync(
        image=Image.new("RGB", (35, 29), (255, 255, 255)),
        mode="aio_ai",
        regions=[{"bbox": [4, 4, 24, 24], "target_text": "Oi"}],
        model_config=ImageEditModelConfig(num_inference_steps=6, guidance_scale=1.5, seed=77),
    )
    out_img = Image.open(BytesIO(out_bytes))
    assert out_img.size == (35, 29)
    assert recorded_kwargs["input_size"] == (48, 32)
    assert recorded_kwargs["num_inference_steps"] == 6
    assert recorded_kwargs["guidance_scale"] == 1.5
    assert recorded_kwargs["seed"] == 77
    assert device_info_calls >= 1
    assert loaded_dtypes == ["bfloat16"]
    assert loaded_pipes[-1].model_offloaded is True
    assert "empty_cache" in cuda_cleanup_calls
    assert "ipc_collect" in cuda_cleanup_calls

    cuda_cleanup_calls.clear()
    raise_oom = True
    with pytest.raises(GpuOutOfMemoryError):
        engine.edit_image_sync(
            image=Image.new("RGB", (32, 32)),
            mode="clean",
            regions=[],
        )
    assert "empty_cache" in cuda_cleanup_calls
    assert "ipc_collect" in cuda_cleanup_calls

    cuda_cleanup_calls.clear()
    release_onnx_gpu_memory()
    assert get_local_image_edit_cache_size() == 0
    assert cuda_cleanup_calls == ["empty_cache", "ipc_collect"]


def test_flux2_klein_uses_precomputed_embeds_only_for_plain_clean(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.setenv("KOMA_MODELS_ROOT", str(tmp_path))
    clear_image_edit_cache()
    model_dir = _populate_dummy_model_files(tmp_path, "flux2_klein_4b_gguf_q4")
    embeds_path = model_dir / "flux2_prompt_textremoval.safetensors"
    embeds_path.write_bytes(b"stub-embeds")

    load_calls: list[dict[str, Any]] = []
    pipe_calls: list[dict[str, Any]] = []

    class _DummyCtx:
        def __enter__(self) -> None:
            return None

        def __exit__(self, *_args: object) -> None:
            return None

    class _FakeGenerator:
        def __init__(self, device: str = "cpu") -> None:
            self.device = device

        def manual_seed(self, seed: int) -> _FakeGenerator:
            return self

    cuda_cleanup_calls: list[str] = []
    fake_torch = SimpleNamespace(
        cuda=SimpleNamespace(
            is_available=lambda: False,
            is_initialized=lambda: False,
            empty_cache=lambda: cuda_cleanup_calls.append("empty_cache"),
            ipc_collect=lambda: cuda_cleanup_calls.append("ipc_collect"),
        ),
        backends=SimpleNamespace(mps=SimpleNamespace(is_available=lambda: False)),
        float32="float32",
        Generator=_FakeGenerator,
        inference_mode=lambda: _DummyCtx(),
    )

    class _FakePipe:
        def __call__(
            self,
            *,
            image: Image.Image,
            num_inference_steps: int,
            guidance_scale: float,
            width: int,
            height: int,
            prompt: str | None = None,
            prompt_embeds: Any = None,
        ) -> Any:
            pipe_calls.append({"prompt": prompt, "prompt_embeds": prompt_embeds})
            return SimpleNamespace(images=[Image.new("RGB", (width, height), (255, 255, 255))])

    class _FakeKleinPipe:
        @classmethod
        def from_pretrained(cls, _path: str, **kwargs: Any) -> _FakePipe:
            load_calls.append(kwargs)
            return _FakePipe()

    fake_diffusers = SimpleNamespace(
        GGUFQuantizationConfig=lambda compute_dtype: {"compute_dtype": compute_dtype},
        Flux2Transformer2DModel=SimpleNamespace(from_single_file=lambda *a, **kw: "tr"),
        Flux2KleinPipeline=_FakeKleinPipe,
    )
    monkeypatch.setitem(sys.modules, "torch", fake_torch)
    monkeypatch.setitem(sys.modules, "diffusers", fake_diffusers)
    monkeypatch.setitem(
        sys.modules,
        "safetensors.torch",
        SimpleNamespace(load_file=lambda _path, device="cpu": {"prompt_embeds": "fake-tensor"}),
    )

    engine = get_local_image_edit_engine("local_image_edit:flux2_klein_4b_gguf_q4")
    engine.edit_image_sync(
        image=Image.new("RGB", (32, 32), (240, 240, 240)),
        mode="clean",
        regions=[],
        additional_instructions="",
    )
    assert load_calls[-1].get("text_encoder") is None
    assert load_calls[-1].get("tokenizer") is None
    assert pipe_calls[-1]["prompt_embeds"] == "fake-tensor"
    assert pipe_calls[-1]["prompt"] is None

    engine.edit_image_sync(
        image=Image.new("RGB", (32, 32), (240, 240, 240)),
        mode="clean",
        regions=[],
        additional_instructions="Keep border",
    )
    assert "text_encoder" not in load_calls[-1]
    assert pipe_calls[-1]["prompt_embeds"] is None
    assert isinstance(pipe_calls[-1]["prompt"], str)
    clear_image_edit_cache()
    assert cuda_cleanup_calls == []


@pytest.mark.asyncio
async def test_services_and_routes_integrate_local_image_edit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[dict[str, Any]] = []
    orig_png = _make_png(128, 128, (250, 250, 250))

    class _StubEngine:
        def __init__(self, key: str) -> None:
            self.spec = LOCAL_IMAGE_EDIT_SPECS[key]

        async def edit_image_async(
            self,
            *,
            image: Image.Image,
            mode: str,
            regions: Any,
            additional_instructions: str = "",
            aio_options: AioAiOptions | None = None,
            model_config: ImageEditModelConfig | None = None,
            source_language: str | None = None,
            target_language: str | None = None,
        ) -> bytes:
            calls.append(
                {
                    "key": self.spec.key,
                    "mode": mode,
                    "size": image.size,
                    "regions": list(regions),
                    "additional": additional_instructions,
                    "steps": model_config.num_inference_steps if model_config else None,
                    "aio_options": aio_options,
                    "source_language": source_language,
                    "target_language": target_language,
                }
            )
            return _make_png(image.width, image.height, (100, 160, 220))

    import models.image_edit.factory as image_edit_factory

    monkeypatch.setattr(
        image_edit_factory,
        "get_local_image_edit_engine",
        lambda key: _StubEngine(key.removeprefix("local_image_edit:")),
    )

    clean_key, clean_png = await clean_image_with_ai(
        image_bytes=orig_png,
        model_key="local_image_edit:qwen_image_edit_2511_gguf_q4",
        regions_payload=[{"id": "r1", "bbox": [10, 10, 40, 40]}],
        additional_instructions="Keep borders sharp",
        custom_llm=None,
        model_config=ImageEditModelConfig(num_inference_steps=16, slicing_mode="disabled"),
    )
    assert clean_key == "local_image_edit:qwen_image_edit_2511_gguf_q4"
    assert Image.open(BytesIO(clean_png)).size == (128, 128)
    assert calls[-1]["mode"] == "clean"
    assert calls[-1]["steps"] == 16

    aio_key, aio_png, headers = await run_aio_ai_image_edit(
        image_bytes=orig_png,
        model_key="local_image_edit:flux2_klein_4b_gguf_q4",
        source_language="ja",
        target_language="pt-BR",
        options=AioAiOptions(execution_mode="hybrid_guided", preserve_artwork=True),
        model_config=ImageEditModelConfig(composite_mask_margin=0, slicing_mode="disabled"),
        regions_payload=[AioAiRegionGuidance(id="r1", bbox=[40, 40, 88, 88])],
    )
    assert aio_key == "local_image_edit:flux2_klein_4b_gguf_q4"
    assert headers["X-Aio-Ai-Model-Used"] == "local_image_edit:flux2_klein_4b_gguf_q4"
    out_img = Image.open(BytesIO(aio_png)).convert("RGB")
    assert out_img.getpixel((5, 5)) == (250, 250, 250)
    assert out_img.getpixel((64, 64)) == (100, 160, 220)

    app = FastAPI()
    app.include_router(cloud_tools.router)
    app.include_router(pipeline.router)

    class _DepFailEngine:
        async def edit_image_async(self, **_kwargs: Any) -> bytes:
            raise RuntimeDependencyMissingError("flux2_klein_4b_gguf_q4", "diffusers")

    monkeypatch.setattr(image_edit_factory, "get_local_image_edit_engine", lambda _k: _DepFailEngine())
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        options_resp = await client.get("/pipeline/options")
        assert options_resp.status_code == 200
        stages = options_resp.json()["stages"]
        assert "imageEdit" in stages
        assert len(stages["imageEdit"]) == 18

        err_resp = await client.post(
            "/aio/ai",
            files={"file": ("page.png", orig_png, "image/png")},
            data={"model_key": "local_image_edit:flux2_klein_4b_gguf_q4"},
        )
        assert err_resp.status_code == 503


def test_new_4gb_and_8gb_models_load_with_expected_schedulers_and_offload(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.setenv("KOMA_MODELS_ROOT", str(tmp_path))
    clear_image_edit_cache()

    calls: list[tuple[str, dict[str, Any]]] = []

    class _FakeVae:
        def __init__(self) -> None:
            self.sliced = False
            self.tiled = False

        def enable_slicing(self) -> None:
            self.sliced = True

        def enable_tiling(self) -> None:
            self.tiled = True

    class _FakePipe:
        def __init__(self, *, supports_group_offload: bool = True) -> None:
            self.scheduler = SimpleNamespace(config={"beta_start": 0.00085})
            self.vae = _FakeVae()
            self.seq_offloaded = False
            self.model_offloaded = False
            self.group_offload_kwargs: dict[str, Any] | None = None
            if supports_group_offload:
                self.enable_group_offload = self._enable_group_offload

        def _enable_group_offload(self, **kwargs: Any) -> None:
            self.group_offload_kwargs = kwargs

        def enable_sequential_cpu_offload(self) -> None:
            self.seq_offloaded = True

        def enable_model_cpu_offload(self) -> None:
            self.model_offloaded = True

        def enable_attention_slicing(self) -> None:
            pass

        def to(self, _device: str) -> None:
            pass

    class _FakeSd15Pipeline:
        @classmethod
        def from_pretrained(cls, path: str, **kwargs: Any) -> _FakePipe:
            calls.append(("sd15", {"path": path, **kwargs}))
            return _FakePipe()

    class _FakeFlux2Pipeline:
        supports_group_offload = True

        @classmethod
        def from_pretrained(cls, path: str, **kwargs: Any) -> _FakePipe:
            calls.append(("flux2", {"path": path, **kwargs}))
            return _FakePipe(supports_group_offload=cls.supports_group_offload)

    class _FakeQwenPipeline:
        @classmethod
        def from_pretrained(cls, path: str, **kwargs: Any) -> _FakePipe:
            calls.append(("qwen", {"path": path, **kwargs}))
            return _FakePipe()

    class _FakeLongCatPipeline:
        @classmethod
        def from_pretrained(cls, path: str, **kwargs: Any) -> _FakePipe:
            calls.append(("longcat", {"path": path, **kwargs}))
            return _FakePipe()

    fake_diffusers = SimpleNamespace(
        StableDiffusionInstructPix2PixPipeline=_FakeSd15Pipeline,
        EulerAncestralDiscreteScheduler=SimpleNamespace(from_config=lambda cfg: ("euler", cfg)),
        LCMScheduler=SimpleNamespace(from_config=lambda cfg: ("lcm", cfg)),
        GGUFQuantizationConfig=lambda compute_dtype: ("gguf", compute_dtype),
        Flux2Transformer2DModel=SimpleNamespace(from_single_file=lambda *a, **kw: "flux2-tr"),
        Flux2KleinPipeline=_FakeFlux2Pipeline,
        LongCatImageEditPipeline=_FakeLongCatPipeline,
        QwenImageTransformer2DModel=SimpleNamespace(from_single_file=lambda *a, **kw: "qwen-tr"),
        QwenImageEditPlusPipeline=_FakeQwenPipeline,
    )
    cuda_cleanup_calls: list[str] = []
    fake_torch = SimpleNamespace(
        cuda=SimpleNamespace(
            is_available=lambda: True,
            is_initialized=lambda: True,
            is_bf16_supported=lambda: False,
            mem_get_info=lambda _idx=0: (4 * 1024**3, 4 * 1024**3),
            empty_cache=lambda: cuda_cleanup_calls.append("empty_cache"),
            ipc_collect=lambda: cuda_cleanup_calls.append("ipc_collect"),
        ),
        device=lambda name: f"device:{name}",
        float16="float16",
        bfloat16="bfloat16",
        float32="float32",
    )
    import models.image_edit.engine as engine_mod
    from models.image_edit.engine import _load_diffusers_pipeline

    monkeypatch.setitem(sys.modules, "diffusers", fake_diffusers)
    monkeypatch.setitem(sys.modules, "torch", fake_torch)
    monkeypatch.setattr(
        engine_mod,
        "get_device_info",
        lambda: DeviceInfo(
            name="Fake CUDA 4GB",
            has_gpu=True,
            onnx_provider="CUDAExecutionProvider",
            available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
            vram_gb=4.0,
            ordinal=None,
            acceleration_profile="nvidia-cuda",
            torch_gpu_available=True,
            onnx_gpu_available=True,
        ),
    )

    _populate_dummy_model_files(tmp_path, "magicbrush_lcm")
    pipe_lcm, _, _ = _load_diffusers_pipeline(LOCAL_IMAGE_EDIT_SPECS["magicbrush_lcm"], tmp_path / "magicbrush_lcm")
    assert pipe_lcm.scheduler[0] == "lcm"
    assert "variant" not in calls[-1][1]
    assert calls[-1][1]["feature_extractor"] is None
    assert pipe_lcm.vae.sliced is True
    assert pipe_lcm.vae.tiled is True

    _populate_dummy_model_files(tmp_path, "hq_edit")
    pipe_hq, _, _ = _load_diffusers_pipeline(LOCAL_IMAGE_EDIT_SPECS["hq_edit"], tmp_path / "hq_edit")
    assert pipe_hq.scheduler[0] == "euler"
    assert "variant" not in calls[-1][1]
    assert calls[-1][1]["feature_extractor"] is None

    _populate_dummy_model_files(tmp_path, "flux2_klein_4b_gguf_q2")
    pipe_q2, _, _ = _load_diffusers_pipeline(LOCAL_IMAGE_EDIT_SPECS["flux2_klein_4b_gguf_q2"], tmp_path / "flux2_klein_4b_gguf_q2")
    assert pipe_q2.seq_offloaded is False
    assert pipe_q2.group_offload_kwargs == {
        "onload_device": "device:cuda",
        "offload_device": "device:cpu",
        "offload_type": "leaf_level",
        "use_stream": False,
    }
    assert pipe_q2.vae.sliced is True
    assert pipe_q2.vae.tiled is True

    _FakeFlux2Pipeline.supports_group_offload = False
    pipe_q2_fallback, _, _ = _load_diffusers_pipeline(
        LOCAL_IMAGE_EDIT_SPECS["flux2_klein_4b_gguf_q2"],
        tmp_path / "flux2_klein_4b_gguf_q2",
    )
    assert pipe_q2_fallback.seq_offloaded is False
    assert pipe_q2_fallback.model_offloaded is True
    _FakeFlux2Pipeline.supports_group_offload = True

    _populate_dummy_model_files(tmp_path, "qwen_image_edit_2511_gguf_q2")
    pipe_qw, _, _ = _load_diffusers_pipeline(LOCAL_IMAGE_EDIT_SPECS["qwen_image_edit_2511_gguf_q2"], tmp_path / "qwen_image_edit_2511_gguf_q2")
    assert pipe_qw.seq_offloaded is False
    assert pipe_qw.group_offload_kwargs is not None
    assert pipe_qw.group_offload_kwargs["offload_type"] == "leaf_level"

    _populate_dummy_model_files(tmp_path, "firered_image_edit_1_1_gguf_q3")
    pipe_fr, _, _ = _load_diffusers_pipeline(LOCAL_IMAGE_EDIT_SPECS["firered_image_edit_1_1_gguf_q3"], tmp_path / "firered_image_edit_1_1_gguf_q3")
    assert pipe_fr.seq_offloaded is False
    assert pipe_fr.group_offload_kwargs is not None

    _populate_dummy_model_files(tmp_path, "longcat_image_edit_turbo")
    pipe_lc, _, _ = _load_diffusers_pipeline(LOCAL_IMAGE_EDIT_SPECS["longcat_image_edit_turbo"], tmp_path / "longcat_image_edit_turbo")
    assert pipe_lc.seq_offloaded is True
    assert cuda_cleanup_calls.count("empty_cache") == 7
    assert cuda_cleanup_calls.count("ipc_collect") == 7


def test_longcat_aio_prompt_capped_and_error_detail_preserves_type(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    long_extra = " ".join(f"extra{i}" for i in range(400))
    longcat_prompt = prepare_local_edit_prompt(
        spec=LOCAL_IMAGE_EDIT_SPECS["longcat_image_edit_turbo"],
        mode="aio_ai",
        regions=[{"bbox": [0, 0, 50, 50], "translated_text": "Oi"}],
        additional_instructions=long_extra,
    )
    assert len(longcat_prompt.split()) <= 240

    monkeypatch.setenv("KOMA_MODELS_ROOT", str(tmp_path))
    _populate_dummy_model_files(tmp_path, "flux2_klein_4b_gguf_q2")

    cuda_cleanup_calls: list[str] = []
    fake_torch = SimpleNamespace(
        cuda=SimpleNamespace(
            is_available=lambda: False,
            is_initialized=lambda: False,
            empty_cache=lambda: cuda_cleanup_calls.append("empty_cache"),
            ipc_collect=lambda: cuda_cleanup_calls.append("ipc_collect"),
        ),
        backends=SimpleNamespace(mps=SimpleNamespace(is_available=lambda: False)),
        float32="float32",
    )
    fake_diffusers = SimpleNamespace(
        GGUFQuantizationConfig=lambda compute_dtype: compute_dtype,
        Flux2Transformer2DModel=SimpleNamespace(
            from_single_file=lambda *_a, **_kw: (_ for _ in ()).throw(KeyError(None))
        ),
        Flux2KleinPipeline=SimpleNamespace(from_pretrained=lambda *_a, **_kw: None),
    )
    monkeypatch.setitem(sys.modules, "torch", fake_torch)
    monkeypatch.setitem(sys.modules, "diffusers", fake_diffusers)

    from models.image_edit.engine import _load_diffusers_pipeline

    with pytest.raises(LocalImageEditError, match="KeyError: None"):
        _load_diffusers_pipeline(
            LOCAL_IMAGE_EDIT_SPECS["flux2_klein_4b_gguf_q2"],
            tmp_path / "flux2_klein_4b_gguf_q2",
        )
    assert cuda_cleanup_calls == []


@pytest.mark.asyncio
async def test_run_local_segmented_image_edit_evicts_onnx_caches(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import services.image_edit_engine as ie_service
    import core.device as core_device
    import models.image_edit.factory as image_edit_factory

    evicted_excludes: list[tuple[Any, ...]] = []

    def _fake_release(*, exclude: tuple[Any, ...] = ()) -> None:
        evicted_excludes.append(tuple(exclude))

    class _StubEngine:
        async def edit_image_async(self, **_kwargs: Any) -> bytes:
            return _make_png(64, 64, (200, 210, 220))

    monkeypatch.setattr(core_device, "release_onnx_gpu_memory", _fake_release)
    monkeypatch.setattr(image_edit_factory, "get_local_image_edit_engine", lambda _k: _StubEngine())

    out_bytes, seg_count = await ie_service.run_local_segmented_image_edit(
        image=Image.new("RGB", (64, 64), (255, 255, 255)),
        windows=[ie_service.SegmentWindow(0, 64)],
        bboxes=[],
        segment_regions_fn=lambda _w: [],
        model_key="local_image_edit:flux2_klein_4b_gguf_q2",
        mode="aio_ai",
        additional_instructions="",
        model_config=None,
    )
    assert seg_count == 1
    assert len(out_bytes) > 0
    assert evicted_excludes == [(image_edit_factory.clear_image_edit_cache,)]
