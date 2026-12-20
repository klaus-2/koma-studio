from __future__ import annotations

from pathlib import Path
import sys
import unittest
from unittest.mock import patch


MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from _import_guard import optional_import_error


IMPORT_ERROR: Exception | None = None
try:
    from models.ocr import factory as ocr_factory
except Exception as exc:  # pragma: no cover - optional runtime deps
    IMPORT_ERROR = optional_import_error(exc)


@unittest.skipIf(IMPORT_ERROR is not None, f"optional runtime dependencies missing: {IMPORT_ERROR}")
class OCRFactoryTests(unittest.TestCase):
    def test_auto_only_uses_ocr_candidates_for_the_requested_language(self) -> None:
        from core.languages import get_source_language_options
        from models.ocr.easyocr.storage import _EASYOCR_LANGUAGE_MAP

        self.assertEqual(set(ocr_factory.OCR_MODELS["easyocr"]["languages"]), set(_EASYOCR_LANGUAGE_MAP))
        for option in get_source_language_options():
            language = option["value"]
            for key in ocr_factory._default_model_candidates_for_language(language):
                self.assertIn(language, ocr_factory.OCR_MODELS[key]["languages"], key)

        def only_easyocr(key: str, meta: object) -> bool:
            return key == "easyocr"

        with patch.object(ocr_factory, "_model_is_implemented", side_effect=only_easyocr):
            for language in ("id", "pt-br", "th", "ar"):
                self.assertEqual(ocr_factory._resolve_auto_model(language, False), "easyocr")
            for language in ("fi", "yue", "ast"):
                self.assertIsNone(ocr_factory._resolve_auto_model(language, False))
        with patch.object(ocr_factory, "_model_is_implemented", return_value=True):
            options = ocr_factory.list_ocr_models(has_gpu=False, language="yue")
            self.assertFalse(next(item for item in options if item["key"] == "auto")["available"])
            self.assertNotIn("paddleocr_en_v5", {item["key"] for item in options})

    def test_easyocr_metadata_supports_multiple_languages(self) -> None:
        self.assertIn("ja", ocr_factory.OCR_MODELS["easyocr"]["languages"])

    def test_meiki_metadata_supports_japanese(self) -> None:
        self.assertIn("ja", ocr_factory.OCR_MODELS["meiki_ocr"]["languages"])

    def test_got_ocr2_metadata_is_present(self) -> None:
        self.assertTrue(ocr_factory.OCR_MODELS["got_ocr2"]["implemented"])

    def test_paddleocr_vl_manga_metadata_is_present(self) -> None:
        self.assertTrue(ocr_factory.OCR_MODELS["paddleocr_vl_manga"]["implemented"])

    def test_get_ocr_engine_allows_easyocr_when_available(self) -> None:
        fake_engine = object()
        fake_device = ocr_factory.DeviceInfo(
            name="test",
            has_gpu=False,
            onnx_provider="CPUExecutionProvider",
            available_onnx_providers=("CPUExecutionProvider",),
            vram_gb=None,
        )

        with (
            patch.object(ocr_factory, "get_device_info", return_value=fake_device),
            patch.object(ocr_factory, "_model_is_implemented", return_value=True),
            patch.object(ocr_factory, "_build_ocr_engine", return_value=fake_engine),
        ):
            engine = ocr_factory.get_ocr_engine(
                language="en",
                has_gpu=False,
                model_key="easyocr",
            )

        self.assertIs(engine, fake_engine)

    def test_get_ocr_engine_allows_got_ocr2_when_available(self) -> None:
        fake_engine = object()
        fake_device = ocr_factory.DeviceInfo(
            name="test",
            has_gpu=True,
            onnx_provider="CUDAExecutionProvider",
            available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
            vram_gb=12.0,
        )

        with (
            patch.object(ocr_factory, "get_device_info", return_value=fake_device),
            patch.object(ocr_factory, "_model_is_implemented", return_value=True),
            patch.object(ocr_factory, "_build_ocr_engine", return_value=fake_engine),
        ):
            engine = ocr_factory.get_ocr_engine(
                language="ja",
                has_gpu=True,
                model_key="got_ocr2",
            )

        self.assertIs(engine, fake_engine)

    def test_get_ocr_engine_allows_meiki_when_available(self) -> None:
        fake_engine = object()
        fake_device = ocr_factory.DeviceInfo(
            name="test",
            has_gpu=False,
            onnx_provider="CPUExecutionProvider",
            available_onnx_providers=("CPUExecutionProvider",),
            vram_gb=None,
        )

        with (
            patch.object(ocr_factory, "get_device_info", return_value=fake_device),
            patch.object(ocr_factory, "_model_is_implemented", return_value=True),
            patch.object(ocr_factory, "_build_ocr_engine", return_value=fake_engine),
        ):
            engine = ocr_factory.get_ocr_engine(
                language="ja",
                has_gpu=False,
                model_key="meiki_ocr",
            )

        self.assertIs(engine, fake_engine)

    def test_easyocr_availability_is_language_aware(self) -> None:
        with (
            patch.object(ocr_factory, "model_is_installed", return_value=True),
            patch.object(ocr_factory, "easyocr_runtime_ready", side_effect=lambda langs=None: langs == ["ja"]),
        ):
            japanese_options = ocr_factory.list_ocr_models(has_gpu=False, language="ja")
            korean_options = ocr_factory.list_ocr_models(has_gpu=False, language="ko")

        easyocr_ja = next(option for option in japanese_options if option["key"] == "easyocr")
        easyocr_ko = next(option for option in korean_options if option["key"] == "easyocr")
        self.assertTrue(easyocr_ja["available"])
        self.assertFalse(easyocr_ko["available"])

    def test_dml_and_openvino_keep_onnx_accelerated_while_torch_stays_cpu(self) -> None:
        ocr_factory.clear_ocr_cache()
        self.addCleanup(ocr_factory.clear_ocr_cache)

        dml_device = ocr_factory.DeviceInfo(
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
        ov_device = ocr_factory.DeviceInfo(
            name="Intel Arc",
            has_gpu=True,
            onnx_provider="OpenVINOExecutionProvider",
            available_onnx_providers=("OpenVINOExecutionProvider", "CPUExecutionProvider"),
            vram_gb=8.0,
            device_identity="openvino:GPU",
            acceleration_profile="intel-openvino",
            torch_gpu_available=False,
            onnx_gpu_available=True,
        )

        for device, expected_ep in (
            (dml_device, "DmlExecutionProvider"),
            (ov_device, "OpenVINOExecutionProvider"),
        ):
            with self.subTest(profile=device.acceleration_profile):
                ocr_factory.clear_ocr_cache()
                captured_onnx: dict[str, object] = {}
                captured_easy: dict[str, object] = {}

                class _FakeManga:
                    def __init__(self, *, providers, model_dir) -> None:  # noqa: ANN001
                        captured_onnx["providers"] = providers
                        captured_onnx["model_dir"] = model_dir

                class _FakeEasy:
                    def __init__(self, *, languages, use_gpu, device_info) -> None:  # noqa: ANN001
                        captured_easy["languages"] = languages
                        captured_easy["use_gpu"] = use_gpu
                        captured_easy["device_info"] = device_info

                with (
                    patch.object(ocr_factory, "_model_is_implemented", return_value=True),
                    patch.object(ocr_factory, "MangaOCROnnxEngine", _FakeManga),
                    patch.object(ocr_factory, "EasyOCREngine", _FakeEasy),
                    patch.object(ocr_factory, "resolve_manga_ocr_model_dir", return_value=Path(".")),
                ):
                    ocr_factory.get_ocr_engine("ja", has_gpu=True, model_key="manga_ocr", device_info=device)
                    ocr_factory.get_ocr_engine("ja", has_gpu=True, model_key="easyocr", device_info=device)

                providers = captured_onnx["providers"]
                assert isinstance(providers, list)
                first_ep = providers[0][0] if isinstance(providers[0], tuple) else providers[0]
                self.assertEqual(first_ep, expected_ep)
                self.assertIs(captured_easy["use_gpu"], False)
                self.assertEqual(ocr_factory.resolve_torch_device(device), "cpu")

    def test_cache_key_separates_ordinals_and_hits_on_same_target(self) -> None:
        ocr_factory.clear_ocr_cache()
        self.addCleanup(ocr_factory.clear_ocr_cache)

        cuda_0 = ocr_factory.DeviceInfo(
            name="GPU 0",
            has_gpu=True,
            onnx_provider="CUDAExecutionProvider",
            available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
            vram_gb=12.0,
            ordinal=0,
            acceleration_profile="nvidia-cuda",
            torch_gpu_available=True,
            onnx_gpu_available=True,
        )
        cuda_1 = ocr_factory.DeviceInfo(
            name="GPU 1",
            has_gpu=True,
            onnx_provider="CUDAExecutionProvider",
            available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
            vram_gb=12.0,
            ordinal=1,
            acceleration_profile="nvidia-cuda",
            torch_gpu_available=True,
            onnx_gpu_available=True,
        )
        dml_0 = ocr_factory.DeviceInfo(
            name="DML 0",
            has_gpu=True,
            onnx_provider="DmlExecutionProvider",
            available_onnx_providers=("DmlExecutionProvider", "CPUExecutionProvider"),
            vram_gb=8.0,
            dxgi_index=0,
            acceleration_profile="windows-directml",
            torch_gpu_available=False,
            onnx_gpu_available=True,
        )
        dml_1 = ocr_factory.DeviceInfo(
            name="DML 1",
            has_gpu=True,
            onnx_provider="DmlExecutionProvider",
            available_onnx_providers=("DmlExecutionProvider", "CPUExecutionProvider"),
            vram_gb=8.0,
            dxgi_index=1,
            acceleration_profile="windows-directml",
            torch_gpu_available=False,
            onnx_gpu_available=True,
        )

        builds: list[tuple[str, int | None, int | None]] = []

        def _fake_build(model_key: str, device_info: ocr_factory.DeviceInfo, language: str) -> object:
            del language
            builds.append((model_key, device_info.ordinal, device_info.dxgi_index))
            return object()

        with (
            patch.object(ocr_factory, "_model_is_implemented", return_value=True),
            patch.object(ocr_factory, "_build_ocr_engine", side_effect=_fake_build),
        ):
            eng_c0_a = ocr_factory.get_ocr_engine("ja", has_gpu=True, model_key="got_ocr2", device_info=cuda_0)
            eng_c0_b = ocr_factory.get_ocr_engine("en", has_gpu=True, model_key="got_ocr2", device_info=cuda_0)
            eng_c1 = ocr_factory.get_ocr_engine("ja", has_gpu=True, model_key="got_ocr2", device_info=cuda_1)

            eng_d0 = ocr_factory.get_ocr_engine("ja", has_gpu=True, model_key="manga_ocr", device_info=dml_0)
            eng_d1 = ocr_factory.get_ocr_engine("ja", has_gpu=True, model_key="manga_ocr", device_info=dml_1)

        self.assertIs(eng_c0_a, eng_c0_b)
        self.assertIsNot(eng_c0_a, eng_c1)
        self.assertIsNot(eng_d0, eng_d1)
        self.assertEqual(
            builds,
            [
                ("got_ocr2", 0, None),
                ("got_ocr2", 1, None),
                ("manga_ocr", None, 0),
                ("manga_ocr", None, 1),
            ],
        )

    def test_cpu_opt_out_and_easyocr_never_jump_back_to_gpu(self) -> None:
        import types
        from models.ocr.easyocr.engine import EasyOCREngine

        recorded_kwargs: list[dict[str, object]] = []

        class _FakeEasyOcr:
            @staticmethod
            def Reader(languages, **kwargs):  # noqa: ANN001, N802
                recorded_kwargs.append({"languages": languages, **kwargs})
                return object()

        def _boom() -> bool:
            raise AssertionError("is_available must not be called on CPU opt-out")

        fake_torch = types.SimpleNamespace(
            cuda=types.SimpleNamespace(is_available=_boom),
            backends=types.SimpleNamespace(mps=types.SimpleNamespace(is_available=_boom)),
        )
        cuda_device = ocr_factory.DeviceInfo(
            name="RTX",
            has_gpu=True,
            onnx_provider="CUDAExecutionProvider",
            available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
            vram_gb=12.0,
            ordinal=1,
            acceleration_profile="nvidia-cuda",
            torch_gpu_available=True,
            onnx_gpu_available=True,
        )

        with patch.dict(sys.modules, {"easyocr": _FakeEasyOcr, "torch": fake_torch}):
            engine_cpu = EasyOCREngine(languages=["en"], use_gpu=False, device_info=cuda_device)
            engine_cpu._build_reader()

        self.assertIs(recorded_kwargs[0]["gpu"], False)

        # With GPU active on ordinal 1, EasyOCR receives explicit "cuda:1" string.
        fake_torch_gpu = types.SimpleNamespace(
            cuda=types.SimpleNamespace(is_available=lambda: True, device_count=lambda: 2),
            backends=types.SimpleNamespace(mps=types.SimpleNamespace(is_available=lambda: False)),
            version=types.SimpleNamespace(cuda="12.4", hip=None),
        )
        with patch.dict(sys.modules, {"easyocr": _FakeEasyOcr, "torch": fake_torch_gpu}):
            engine_gpu = EasyOCREngine(languages=["en"], use_gpu=True, device_info=cuda_device)
            engine_gpu._build_reader()

        self.assertEqual(recorded_kwargs[1]["gpu"], "cuda:1")

    def test_hayai_respects_hip_mps_ordinal_and_cpu_opt_out(self) -> None:
        import tempfile
        import types
        from models.ocr.hayai.engine import HayaiOcrEngine
        from models.ocr.hayai.storage import HAYAI_FILES

        with tempfile.TemporaryDirectory() as tmp:
            model_dir = Path(tmp)
            for name in HAYAI_FILES:
                (model_dir / name).write_bytes(b"ok")

            class _FakeModel:
                def __init__(self) -> None:
                    self.device: str | None = None

                def to(self, device: str) -> _FakeModel:
                    self.device = device
                    return self

                def eval(self) -> _FakeModel:
                    return self

            fake_transformers = types.SimpleNamespace(
                AutoProcessor=types.SimpleNamespace(from_pretrained=lambda *_a, **_kw: object()),
                AutoModel=types.SimpleNamespace(from_pretrained=lambda *_a, **_kw: _FakeModel()),
            )

            # 1. HIP on ordinal 1 must not hit NVIDIA get_device_capability gate.
            def _no_nvidia_cap(_idx: int = 0) -> tuple[int, int]:
                raise AssertionError("HIP must not call NVIDIA get_device_capability gate")

            fake_hip_torch = types.SimpleNamespace(
                float16="fp16",
                float32="fp32",
                version=types.SimpleNamespace(hip="6.2", cuda=None),
                cuda=types.SimpleNamespace(
                    is_available=lambda: True,
                    device_count=lambda: 2,
                    get_device_capability=_no_nvidia_cap,
                ),
            )
            hip_device = ocr_factory.DeviceInfo(
                name="AMD RX",
                has_gpu=True,
                onnx_provider="ROCMExecutionProvider",
                available_onnx_providers=("ROCMExecutionProvider", "CPUExecutionProvider"),
                vram_gb=16.0,
                ordinal=1,
                acceleration_profile="amd-rocm",
                torch_gpu_available=True,
                onnx_gpu_available=True,
            )
            with (
                patch.dict(sys.modules, {"torch": fake_hip_torch, "transformers": fake_transformers}),
                patch("models.ocr.hayai.engine.release_onnx_gpu_memory"),
            ):
                eng = HayaiOcrEngine(model_dir=model_dir, use_gpu=True, device_info=hip_device)
                _m, _p, _t, device, dtype, use_cuda_graph, _batch = eng._load_runtime()
            self.assertEqual(device, "cuda:1")
            self.assertEqual(dtype, "fp16")
            self.assertFalse(use_cuda_graph)

            # 2. MPS must never touch torch.cuda.
            def _no_cuda() -> bool:
                raise AssertionError("MPS must not touch torch.cuda")

            fake_mps_torch = types.SimpleNamespace(
                float16="fp16",
                float32="fp32",
                cuda=types.SimpleNamespace(is_available=_no_cuda),
                backends=types.SimpleNamespace(mps=types.SimpleNamespace(is_available=lambda: True)),
            )
            mps_device = ocr_factory.DeviceInfo(
                name="Apple Silicon",
                has_gpu=True,
                onnx_provider="CoreMLExecutionProvider",
                available_onnx_providers=("CoreMLExecutionProvider", "CPUExecutionProvider"),
                vram_gb=None,
                acceleration_profile="apple-mps",
                torch_gpu_available=True,
                onnx_gpu_available=True,
            )
            with (
                patch.dict(sys.modules, {"torch": fake_mps_torch, "transformers": fake_transformers}),
                patch("models.ocr.hayai.engine.release_onnx_gpu_memory"),
            ):
                eng_mps = HayaiOcrEngine(model_dir=model_dir, use_gpu=True, device_info=mps_device)
                _m, _p, _t, device, dtype, use_cuda_graph, _batch = eng_mps._load_runtime()
            self.assertEqual(device, "mps")
            self.assertEqual(dtype, "fp16")
            self.assertFalse(use_cuda_graph)

            # 3. CPU opt-out stays on CPU even if torch.cuda.is_available() is True.
            fake_cuda_torch = types.SimpleNamespace(
                float16="fp16",
                float32="fp32",
                cuda=types.SimpleNamespace(is_available=_no_cuda),
            )
            with patch.dict(sys.modules, {"torch": fake_cuda_torch, "transformers": fake_transformers}):
                eng_cpu = HayaiOcrEngine(model_dir=model_dir, use_gpu=False, device_info=hip_device)
                _m, _p, _t, device, dtype, use_cuda_graph, _batch = eng_cpu._load_runtime()
            self.assertEqual(device, "cpu")
            self.assertEqual(dtype, "fp32")
            self.assertFalse(use_cuda_graph)

    def test_cpu_device_info_never_upgrades_effective_gpu(self) -> None:
        ocr_factory.clear_ocr_cache()
        self.addCleanup(ocr_factory.clear_ocr_cache)

        cpu_device = ocr_factory.build_cpu_device_info(
            ocr_factory.DeviceInfo(
                name="RTX",
                has_gpu=True,
                onnx_provider="CUDAExecutionProvider",
                available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
                vram_gb=12.0,
                acceleration_profile="nvidia-cuda",
                torch_gpu_available=True,
                onnx_gpu_available=True,
            ),
            fallback_reason="probe_failed",
        )
        self.assertIs(cpu_device.torch_gpu_available, False)
        self.assertIs(cpu_device.onnx_gpu_available, False)

        seen_has_gpu: list[bool] = []

        def _record_auto(*, language: str, has_gpu: bool) -> str:
            del language
            seen_has_gpu.append(has_gpu)
            return "manga_ocr"

        with (
            patch.object(ocr_factory, "_resolve_auto_model", side_effect=_record_auto),
            patch.object(ocr_factory, "_build_ocr_engine", return_value=object()),
        ):
            ocr_factory.get_ocr_engine("ja", has_gpu=True, model_key="auto", device_info=cpu_device)

        self.assertEqual(seen_has_gpu, [False])

    def test_paddleocr_vl_manga_and_glm_propagate_device_info_without_redetection(self) -> None:
        import concurrent.futures
        import tempfile
        import types
        from models.ocr.transformers_vlm import engine as vlm_mod

        ocr_factory.clear_ocr_cache()
        self.addCleanup(ocr_factory.clear_ocr_cache)

        cuda_0 = ocr_factory.DeviceInfo(
            name="RTX 0",
            has_gpu=True,
            onnx_provider="CUDAExecutionProvider",
            available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
            vram_gb=16.0,
            ordinal=0,
            acceleration_profile="nvidia-cuda",
            torch_gpu_available=True,
            onnx_gpu_available=True,
        )
        cuda_1 = ocr_factory.DeviceInfo(
            name="RTX 1",
            has_gpu=True,
            onnx_provider="CUDAExecutionProvider",
            available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
            vram_gb=16.0,
            ordinal=1,
            acceleration_profile="nvidia-cuda",
            torch_gpu_available=True,
            onnx_gpu_available=True,
        )

        class _FakeModel:
            def __init__(self) -> None:
                self.device: str | None = None

            def to(self, device: str) -> _FakeModel:
                self.device = device
                return self

            def eval(self) -> _FakeModel:
                return self

        fake_torch = types.SimpleNamespace(
            float16="fp16",
            float32="fp32",
            version=types.SimpleNamespace(cuda="12.4", hip=None),
            cuda=types.SimpleNamespace(
                is_available=lambda: True,
                device_count=lambda: 2,
                mem_get_info=lambda ordinal=0: (16 * 1024**3, 16 * 1024**3),
            ),
        )
        fake_transformers = types.SimpleNamespace(
            AutoProcessor=types.SimpleNamespace(from_pretrained=lambda *_a, **_kw: object()),
        )

        redetections: list[str] = []

        def _global_cuda_0() -> ocr_factory.DeviceInfo:
            redetections.append("called")
            return cuda_0

        with tempfile.TemporaryDirectory() as tmp:
            model_dir = Path(tmp)
            for model_key, resolver_attr in (
                ("paddleocr_vl_manga", "resolve_paddleocr_vl_manga_model_dir"),
                ("glm_ocr_onnx", "resolve_glm_ocr_onnx_model_dir"),
            ):
                with (
                    patch.object(ocr_factory, "_model_is_implemented", return_value=True),
                    patch.object(ocr_factory, resolver_attr, return_value=model_dir),
                ):
                    eng = ocr_factory.get_ocr_engine(
                        "ja", has_gpu=True, model_key=model_key, device_info=cuda_1
                    )

                with (
                    patch.dict(sys.modules, {"torch": fake_torch, "transformers": fake_transformers}),
                    patch.object(vlm_mod, "get_device_info", side_effect=_global_cuda_0),
                    patch.object(eng, "_instantiate_model", return_value=_FakeModel()),
                ):
                    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
                        runtime = pool.submit(eng._load_runtime).result()

                self.assertEqual(runtime.device, "cuda:1", msg=model_key)
        self.assertEqual(redetections, [])

    def test_script_router_keeps_onnx_only_decision_for_torch_child(self) -> None:
        ocr_factory.clear_ocr_cache()
        self.addCleanup(ocr_factory.clear_ocr_cache)
        dml = ocr_factory.DeviceInfo(
            "DirectML", True, "DmlExecutionProvider", ("DmlExecutionProvider", "CPUExecutionProvider"),
            8.0, acceleration_profile="windows-directml", dxgi_index=1,
            torch_gpu_available=False, onnx_gpu_available=True,
        )
        with (
            patch.object(ocr_factory, "resolve_model_dir", return_value=Path.cwd()),
            patch.object(ocr_factory, "_model_is_implemented", return_value=True),
            patch.object(ocr_factory, "get_device_info", side_effect=AssertionError("redetection")),
        ):
            router = ocr_factory.get_ocr_engine("en", True, ocr_factory.OSD_ROUTER_MODEL_ID, dml)
            _, child = router._resolve_engine("en", router.use_gpu, "easyocr")
        self.assertIs(child._device_info, dml)
        self.assertFalse(child._use_gpu)

    def test_easyocr_cuda_ordinal_pins_dataparallel_components_and_runs_forward(self) -> None:
        import types
        import numpy as np
        from models.ocr.easyocr.engine import EasyOCREngine

        cuda_1 = ocr_factory.DeviceInfo(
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

        moved_targets: list[tuple[str, str]] = []
        forward_called: list[str] = []

        class _FakeDataParallel:
            def __init__(self, module: object, device_ids: list[int] | None = None) -> None:
                self.module = module
                self.device_ids = [0, 1] if device_ids is None else list(device_ids)
                self.src_device_obj = f"cuda:{self.device_ids[0]}"
                self.training = True

            def to(self, device: str) -> _FakeDataParallel:
                self.module.to(device)  # type: ignore[attr-defined]
                return self

            def eval(self) -> _FakeDataParallel:
                self.training = False
                self.module.eval()  # type: ignore[attr-defined]
                return self

            def __call__(self, x: object) -> object:
                param_device = getattr(self.module, "pinned_device", "cpu")
                if param_device != self.src_device_obj:
                    raise RuntimeError(
                        f"module must have its parameters and buffers on device "
                        f"{self.src_device_obj} (device_ids[0]) but found one of them on device: {param_device}"
                    )
                return self.module(x)  # type: ignore[operator]

        class _TinyComponent:
            def __init__(self, kind: str) -> None:
                self.kind = kind
                self.pinned_device = "cpu"
                self.training = True

            def to(self, device: str) -> _TinyComponent:
                self.pinned_device = str(device)
                moved_targets.append((self.kind, self.pinned_device))
                return self

            def eval(self) -> _TinyComponent:
                self.training = False
                return self

            def __call__(self, x: object) -> object:
                forward_called.append(f"{self.kind}:{self.pinned_device}")
                return x

        created_readers: list[object] = []

        class _FakeEasyOcrReader:
            def __init__(self, languages: list[str], **kwargs: object) -> None:
                self.languages = languages
                self.gpu_arg = kwargs.get("gpu")
                self.device = str(self.gpu_arg) if self.gpu_arg else "cpu"
                self.recognizer: object = _FakeDataParallel(_TinyComponent("recognizer")).to(self.device)
                self.detector: object = _FakeDataParallel(_TinyComponent("detector")).to(self.device)
                self.recognizer.eval()  # type: ignore[attr-defined]
                self.detector.eval()  # type: ignore[attr-defined]
                created_readers.append(self)

            def recognize(self, *_args: object, **_kwargs: object) -> list[tuple[object, str, float]]:
                self.recognizer("crop_tensor")  # type: ignore[operator]
                return [(None, "HELLO", 0.99)]

        fake_torch = types.SimpleNamespace(
            version=types.SimpleNamespace(cuda="12.4", hip=None),
            cuda=types.SimpleNamespace(is_available=lambda: True, device_count=lambda: 2),
            backends=types.SimpleNamespace(mps=types.SimpleNamespace(is_available=lambda: False)),
            nn=types.SimpleNamespace(DataParallel=_FakeDataParallel),
        )
        fake_easyocr = types.SimpleNamespace(Reader=_FakeEasyOcrReader)

        with patch.dict(sys.modules, {"easyocr": fake_easyocr, "torch": fake_torch}):
            engine = EasyOCREngine(languages=["en"], use_gpu=True, device_info=cuda_1)
            crop = np.full((16, 32, 3), 255, dtype=np.uint8)
            text, conf = engine._recognize_crop(crop, "en")

        self.assertEqual(text, "HELLO")
        self.assertAlmostEqual(conf, 0.99)
        self.assertEqual(len(created_readers), 1)
        reader = created_readers[0]
        self.assertEqual(getattr(reader, "gpu_arg"), "cuda:1")
        self.assertNotIsInstance(getattr(reader, "recognizer"), _FakeDataParallel)
        self.assertNotIsInstance(getattr(reader, "detector"), _FakeDataParallel)
        self.assertEqual(forward_called, ["recognizer:cuda:1"])
        self.assertIn(("recognizer", "cuda:1"), moved_targets)
        self.assertIn(("detector", "cuda:1"), moved_targets)
        self.assertFalse(getattr(getattr(reader, "recognizer"), "training"))
        self.assertFalse(getattr(getattr(reader, "detector"), "training"))

    def test_hayai_cache_key_separates_cuda_only_and_hip_only_on_same_ordinal(self) -> None:
        ocr_factory.clear_ocr_cache()
        self.addCleanup(ocr_factory.clear_ocr_cache)

        cuda_only_1 = ocr_factory.DeviceInfo(
            name="RTX 1 (Torch-only)",
            has_gpu=True,
            onnx_provider="CPUExecutionProvider",
            available_onnx_providers=("CPUExecutionProvider",),
            vram_gb=16.0,
            ordinal=1,
            acceleration_profile="nvidia-cuda",
            torch_gpu_available=True,
            onnx_gpu_available=False,
        )
        hip_only_1 = ocr_factory.DeviceInfo(
            name="AMD RX 1 (Torch-only)",
            has_gpu=True,
            onnx_provider="CPUExecutionProvider",
            available_onnx_providers=("CPUExecutionProvider",),
            vram_gb=16.0,
            ordinal=1,
            acceleration_profile="amd-rocm",
            torch_gpu_available=True,
            onnx_gpu_available=False,
        )

        self.assertNotEqual(
            ocr_factory._cache_key("hayai_ocr_v2_7", cuda_only_1, "ja"),
            ocr_factory._cache_key("hayai_ocr_v2_7", hip_only_1, "ja"),
        )

        built_profiles: list[str] = []

        def _fake_build(model_key: str, device_info: ocr_factory.DeviceInfo, language: str) -> object:
            del model_key, language
            built_profiles.append(device_info.acceleration_profile)
            return object()

        with (
            patch.object(ocr_factory, "_model_is_implemented", return_value=True),
            patch.object(ocr_factory, "_build_ocr_engine", side_effect=_fake_build),
        ):
            eng_cuda_a = ocr_factory.get_ocr_engine(
                "ja", has_gpu=True, model_key="hayai_ocr_v2_7", device_info=cuda_only_1
            )
            eng_cuda_b = ocr_factory.get_ocr_engine(
                "ja", has_gpu=True, model_key="hayai_ocr_v2_7", device_info=cuda_only_1
            )
            eng_hip = ocr_factory.get_ocr_engine(
                "ja", has_gpu=True, model_key="hayai_ocr_v2_7", device_info=hip_only_1
            )

        self.assertIs(eng_cuda_a, eng_cuda_b)
        self.assertIsNot(eng_cuda_a, eng_hip)
        self.assertEqual(built_profiles, ["nvidia-cuda", "amd-rocm"])

    def test_pororo_cpu_opt_out_without_device_info_skips_hardware_detection(self) -> None:
        ocr_factory.clear_ocr_cache()
        self.addCleanup(ocr_factory.clear_ocr_cache)
        with (
            patch.object(ocr_factory, "get_device_info", side_effect=AssertionError("GPU detection")),
            patch.object(ocr_factory, "_model_is_implemented", return_value=True),
        ):
            explicit = ocr_factory.get_ocr_engine("ko", has_gpu=False, model_key="pororo")
            automatic = ocr_factory.get_ocr_engine("ko", has_gpu=False, model_key="auto")
        self.assertIs(explicit, automatic)
        self.assertIsInstance(explicit, ocr_factory.PororoOCREngine)
        self.assertEqual(explicit._resolve_target_device(), "cpu")

    def test_pororo_factory_propagates_device_info_and_separates_cache_targets(self) -> None:
        ocr_factory.clear_ocr_cache()
        self.addCleanup(ocr_factory.clear_ocr_cache)

        cuda_0 = ocr_factory.DeviceInfo(
            name="RTX 0",
            has_gpu=True,
            onnx_provider="CUDAExecutionProvider",
            available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
            vram_gb=8.0,
            ordinal=0,
            acceleration_profile="nvidia-cuda",
            torch_gpu_available=True,
            onnx_gpu_available=True,
        )
        cuda_1 = ocr_factory.DeviceInfo(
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
        dml_0 = ocr_factory.DeviceInfo(
            name="RX 6800",
            has_gpu=True,
            onnx_provider="DmlExecutionProvider",
            available_onnx_providers=("DmlExecutionProvider", "CPUExecutionProvider"),
            vram_gb=16.0,
            ordinal=0,
            acceleration_profile="windows-directml",
            torch_gpu_available=False,
            onnx_gpu_available=True,
        )

        created: list[tuple[str, bool, ocr_factory.DeviceInfo | None]] = []

        class _FakePororoEngine:
            def __init__(
                self,
                language: str = "ko",
                use_gpu: bool = False,
                device_info: ocr_factory.DeviceInfo | None = None,
            ) -> None:
                created.append((language, use_gpu, device_info))

        with (
            patch.object(ocr_factory, "_model_is_implemented", return_value=True),
            patch.object(ocr_factory, "PororoOCREngine", side_effect=_FakePororoEngine),
        ):
            eng_cpu = ocr_factory.get_ocr_engine("ko", has_gpu=False, model_key="pororo", device_info=cuda_0)
            eng_dml = ocr_factory.get_ocr_engine("ko", has_gpu=True, model_key="pororo", device_info=dml_0)
            eng_cuda_0_a = ocr_factory.get_ocr_engine("ko", has_gpu=True, model_key="pororo", device_info=cuda_0)
            eng_cuda_0_b = ocr_factory.get_ocr_engine("ko", has_gpu=True, model_key="pororo", device_info=cuda_0)
            eng_cuda_1 = ocr_factory.get_ocr_engine("ko", has_gpu=True, model_key="pororo", device_info=cuda_1)

        self.assertIs(eng_cuda_0_a, eng_cuda_0_b)
        self.assertIsNot(eng_cpu, eng_cuda_0_a)
        self.assertIsNot(eng_cuda_0_a, eng_cuda_1)
        self.assertIsNot(eng_dml, eng_cuda_0_a)
        self.assertEqual(
            [(lang, use_gpu, info.acceleration_profile if info else None, info.ordinal if info else None)
             for lang, use_gpu, info in created],
            [
                ("ko", False, "cpu", None),
                ("ko", False, "windows-directml", 0),
                ("ko", True, "nvidia-cuda", 0),
                ("ko", True, "nvidia-cuda", 1),
            ],
        )

    def test_auto_candidate_order_matches_verified_ocr_winners(self) -> None:
        self.assertEqual(
            ocr_factory._default_model_candidates_for_language("en"),
            ["baberu_ocr_v1_2", "paddleocr_en_v5", "easyocr"],
        )
        self.assertEqual(
            ocr_factory._default_model_candidates_for_language("ja"),
            [
                "hayai_ocr_v2_7",
                "baberu_ocr_v1_2",
                "manga_ocr",
                "ppocr_v6_manga",
                "manga_ocr_mobile",
                "meiki_ocr",
                "easyocr",
            ],
        )
        self.assertEqual(
            ocr_factory._default_model_candidates_for_language("zh-tw")[0],
            "ppocr_v6_medium",
        )
        self.assertEqual(
            ocr_factory._default_model_candidates_for_language("pt-br")[0],
            "paddleocr_latin_v5",
        )
        self.assertEqual(
            ocr_factory._default_model_candidates_for_language("ko")[0],
            "pororo",
        )
        self.assertEqual(
            ocr_factory._default_model_candidates_for_language("ru")[0],
            "paddleocr",
        )


if __name__ == "__main__":
    unittest.main()
