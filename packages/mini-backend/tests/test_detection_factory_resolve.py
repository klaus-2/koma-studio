from __future__ import annotations

import sys
import unittest
from pathlib import Path

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from _import_guard import optional_import_error


IMPORT_ERROR: Exception | None = None
try:
    from models.detection import factory
    from models.detection.base_detector import BaseDetector, TextDetection
    from models.detection.errors import DetectionModelNotInstalledError
    from models.detection.factory import DetectionModelSpec, resolve_detector_key
    from models.errors import (
        MODEL_NOT_IMPLEMENTED_WIRE_CODE,
        UNKNOWN_MODEL_WIRE_CODE,
        UnimplementedModelSelectionError,
    )
except Exception as exc:  # pragma: no cover - optional runtime deps
    IMPORT_ERROR = optional_import_error(exc)


def _stub_detect(image: object) -> list[TextDetection]:  # noqa: ANN001
    return []


if IMPORT_ERROR is None:

    class _Stub(BaseDetector):
        key = "stub"

        def _detect(self, image: object) -> list[TextDetection]:
            return []

    def _spec(key: str, *, ready: bool, implemented: bool = True) -> DetectionModelSpec:
        return DetectionModelSpec(
            key=key,
            name=key,
            device="cpu_gpu",
            source="",
            use_case="",
            builder=(lambda p, c, n: _Stub()) if implemented else None,
            weights_ready=lambda: ready,
        )


@unittest.skipIf(IMPORT_ERROR is not None, f"optional runtime dependencies missing: {IMPORT_ERROR}")
class ResolveDetectorKeyTests(unittest.TestCase):
    def test_requested_model_used_when_ready(self) -> None:
        registry = {
            "font_rtdetr_v2": _spec("font_rtdetr_v2", ready=True),
            "pp": _spec("pp", ready=True),
        }
        resolution = resolve_detector_key("pp", registry=registry)
        self.assertEqual(resolution.spec.key, "pp")
        self.assertIsNone(resolution.fallback_reason)

    def test_fallback_carries_explicit_reason(self) -> None:
        # "not_installed" keeps the documented fallback (governed by the
        # install flow); unknown and unimplemented keys refuse instead.
        registry = {
            "font_rtdetr_v2": _spec("font_rtdetr_v2", ready=True),
            "pp": _spec("pp", ready=False),
        }
        resolution = resolve_detector_key("pp", registry=registry)
        self.assertEqual(resolution.spec.key, "font_rtdetr_v2")
        self.assertEqual(resolution.fallback_reason, "not_installed")

    def test_explicit_unservable_selection_refuses(self) -> None:
        cases = [
            ("ghost", {}, UNKNOWN_MODEL_WIRE_CODE),
            (
                "craft",
                {"craft": _spec("craft", ready=False, implemented=False)},
                MODEL_NOT_IMPLEMENTED_WIRE_CODE,
            ),
        ]
        for requested, extra, code in cases:
            with self.subTest(requested=requested):
                registry = {"font_rtdetr_v2": _spec("font_rtdetr_v2", ready=True), **extra}
                with self.assertRaises(UnimplementedModelSelectionError) as ctx:
                    resolve_detector_key(requested, registry=registry)
                self.assertEqual(ctx.exception.code, code)
                self.assertEqual(ctx.exception.model_key, requested)
                self.assertEqual(ctx.exception.stage, "detect")
                self.assertEqual(ctx.exception.alternatives, ("font_rtdetr_v2",))

    def test_default_unavailable_raises(self) -> None:
        registry = {"font_rtdetr_v2": _spec("font_rtdetr_v2", ready=False)}
        with self.assertRaises(DetectionModelNotInstalledError):
            resolve_detector_key(None, registry=registry)

    def test_config_detection_conf_matches_font_rtdetr_default_and_honors_env(self) -> None:
        from unittest.mock import patch
        from core.config import get_config

        get_config.cache_clear()
        self.addCleanup(get_config.cache_clear)
        with patch.dict("os.environ", {}, clear=False):
            __import__("os").environ.pop("MINI_BACKEND_DETECTION_CONF", None)
            self.assertEqual(get_config().detection_conf_threshold, 0.30)

        get_config.cache_clear()
        with patch.dict("os.environ", {"MINI_BACKEND_DETECTION_CONF": "0.42"}, clear=False):
            self.assertEqual(get_config().detection_conf_threshold, 0.42)


@unittest.skipIf(IMPORT_ERROR is not None, f"optional runtime dependencies missing: {IMPORT_ERROR}")
class DetectorCacheTests(unittest.TestCase):
    def test_put_prefers_existing_instance(self) -> None:
        cache = factory.LruEngineCache(max_size=2)
        key = ("k", "CPUExecutionProvider", -1.0, -1.0)
        first, second = _Stub(), _Stub()
        self.assertIs(cache.get_or_build(key, lambda: first), first)
        self.assertIs(cache.get_or_build(key, lambda: second), first)

    def test_evicts_least_recently_used(self) -> None:
        cache = factory.LruEngineCache(max_size=2)
        k1 = ("a", (), 0.0, 0.0)
        k2 = ("b", (), 0.0, 0.0)
        k3 = ("c", (), 0.0, 0.0)
        cache.get_or_build(k1, _Stub)
        cache.get_or_build(k2, _Stub)
        cache.get_or_build(k1, _Stub)  # refresh LRU position
        cache.get_or_build(k3, _Stub)
        self.assertEqual(len(cache), 2)

    def test_pp_doclayout_respects_cpu_opt_out_dml_mps_and_ordinal(self) -> None:
        import tempfile
        import types
        from unittest.mock import patch
        from core.device import DeviceInfo
        from models.detection.pp_doclayout_v3.detector import PPDocLayoutV3Detector

        class _FakeModel:
            config = types.SimpleNamespace(id2label={0: "text"})

            def __init__(self) -> None:
                self.device: str | None = None

            def to(self, device: str) -> _FakeModel:
                self.device = device
                return self

            def eval(self) -> _FakeModel:
                return self

        fake_transformers = types.SimpleNamespace(
            AutoImageProcessor=types.SimpleNamespace(from_pretrained=lambda *_a, **_kw: object()),
            AutoModelForObjectDetection=types.SimpleNamespace(from_pretrained=lambda *_a, **_kw: _FakeModel()),
        )

        def _boom() -> bool:
            raise AssertionError("CUDA must not be queried on CPU opt-out, DML, or MPS")

        with tempfile.TemporaryDirectory() as tmp:
            model_dir = Path(tmp)
            (model_dir / "model.safetensors").write_bytes(b"weights")

            # 1. CPU provider opt-out stays CPU even with GPU device_info.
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
                cuda=types.SimpleNamespace(is_available=_boom),
                backends=types.SimpleNamespace(mps=types.SimpleNamespace(is_available=_boom)),
            )
            with patch.dict(sys.modules, {"torch": fake_boom_torch, "transformers": fake_transformers}):
                det_cpu = PPDocLayoutV3Detector(
                    model_path=model_dir,
                    providers=("CPUExecutionProvider",),
                    device_info=cuda_1,
                )
                rt_cpu = det_cpu._load()
            self.assertEqual(rt_cpu.device, "cpu")

            # 2. DML profile stays CPU for Torch detector without touching CUDA.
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
            with patch.dict(sys.modules, {"torch": fake_boom_torch, "transformers": fake_transformers}):
                det_dml = PPDocLayoutV3Detector(
                    model_path=model_dir,
                    providers=(("DmlExecutionProvider", {"device_id": "0"}), "CPUExecutionProvider"),
                    device_info=dml_info,
                )
                rt_dml = det_dml._load()
            self.assertEqual(rt_dml.device, "cpu")

            # 3. CUDA ordinal 1 resolves "cuda:1".
            fake_cuda_torch = types.SimpleNamespace(
                version=types.SimpleNamespace(cuda="12.4", hip=None),
                cuda=types.SimpleNamespace(is_available=lambda: True, device_count=lambda: 2),
            )
            with patch.dict(sys.modules, {"torch": fake_cuda_torch, "transformers": fake_transformers}):
                det_cuda = PPDocLayoutV3Detector(
                    model_path=model_dir,
                    providers=(("CUDAExecutionProvider", {"device_id": "1"}), "CPUExecutionProvider"),
                    device_info=cuda_1,
                )
                rt_cuda = det_cuda._load()
            self.assertEqual(rt_cuda.device, "cuda:1")

            # 4. MPS resolves "mps" without touching CUDA.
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
                cuda=types.SimpleNamespace(is_available=_boom),
                backends=types.SimpleNamespace(mps=types.SimpleNamespace(is_available=lambda: True)),
            )
            with patch.dict(sys.modules, {"torch": fake_mps_torch, "transformers": fake_transformers}):
                det_mps = PPDocLayoutV3Detector(
                    model_path=model_dir,
                    providers=("CoreMLExecutionProvider", "CPUExecutionProvider"),
                    device_info=mps_info,
                )
                rt_mps = det_mps._load()
            self.assertEqual(rt_mps.device, "mps")

    def test_cpu_only_detector_stays_cpu_and_ordinal_change_misses_cache(self) -> None:
        from unittest.mock import patch
        from core.device import DeviceInfo

        factory.clear_detector_cache()
        self.addCleanup(factory.clear_detector_cache)

        cuda_0 = DeviceInfo(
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
        cuda_1 = DeviceInfo(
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

        # CPU-only detector stays on CPU and hits cache across GPU ordinals.
        with (
            patch.object(factory, "model_is_installed", return_value=True),
            patch.object(factory, "detection_runtime_ready", return_value=True),
            patch.object(factory, "SplitDetectorCpu", side_effect=lambda **_kw: _Stub()) as split_cls,
        ):
            s0 = factory.get_detector("detect", has_gpu=True, model_key="split_detector_cpu", device_info=cuda_0)
            s1 = factory.get_detector("detect", has_gpu=True, model_key="split_detector_cpu", device_info=cuda_1)
        self.assertIs(s0, s1)
        split_cls.assert_called_once()
        self.assertEqual(split_cls.call_args.kwargs["providers"], ("CPUExecutionProvider",))

        # GPU-capable detector separates cache entries when ordinal changes,
        # and Torch-MPS-only (ONNX CPU) does not collide with CPU-only.
        mps_torch_only = DeviceInfo(
            name="Apple Silicon",
            has_gpu=True,
            onnx_provider="CPUExecutionProvider",
            available_onnx_providers=("CPUExecutionProvider",),
            vram_gb=None,
            acceleration_profile="apple-mps",
            torch_gpu_available=True,
            onnx_gpu_available=False,
        )
        cpu_only = DeviceInfo(
            name="CPU",
            has_gpu=False,
            onnx_provider="CPUExecutionProvider",
            available_onnx_providers=("CPUExecutionProvider",),
            vram_gb=None,
            acceleration_profile="cpu",
            torch_gpu_available=False,
            onnx_gpu_available=False,
        )
        with (
            patch.object(factory, "model_is_installed", return_value=True),
            patch.object(factory, "detection_runtime_ready", return_value=True),
            patch.object(factory, "PPDocLayoutV3Detector", side_effect=lambda **_kw: _Stub()) as pp_cls,
        ):
            p0_a = factory.get_detector("detect", has_gpu=True, model_key="pp_doclayout_v3", device_info=cuda_0)
            p0_b = factory.get_detector("detect", has_gpu=True, model_key="pp_doclayout_v3", device_info=cuda_0)
            p1 = factory.get_detector("detect", has_gpu=True, model_key="pp_doclayout_v3", device_info=cuda_1)
            p_mps = factory.get_detector("detect", has_gpu=True, model_key="pp_doclayout_v3", device_info=mps_torch_only)
            p_cpu = factory.get_detector("detect", has_gpu=True, model_key="pp_doclayout_v3", device_info=cpu_only)
        self.assertIs(p0_a, p0_b)
        self.assertIsNot(p0_a, p1)
        self.assertIsNot(p_mps, p_cpu)
        self.assertEqual(pp_cls.call_count, 4)
        self.assertIs(pp_cls.call_args_list[0].kwargs["device_info"], cuda_0)

    def test_factory_pp_doclayout_loads_torch_only_cuda_mps_and_explicit_cpu_opt_out(self) -> None:
        import concurrent.futures
        import tempfile
        import types
        from dataclasses import replace
        from unittest.mock import patch
        from core.device import DeviceInfo
        from models.detection.pp_doclayout_v3 import detector as pp_mod

        factory.clear_detector_cache()
        self.addCleanup(factory.clear_detector_cache)

        class _FakeModel:
            config = types.SimpleNamespace(id2label={0: "text"})

            def __init__(self) -> None:
                self.device: str | None = None

            def to(self, device: str) -> _FakeModel:
                self.device = device
                return self

            def eval(self) -> _FakeModel:
                return self

        fake_transformers = types.SimpleNamespace(
            AutoImageProcessor=types.SimpleNamespace(from_pretrained=lambda *_a, **_kw: object()),
            AutoModelForObjectDetection=types.SimpleNamespace(from_pretrained=lambda *_a, **_kw: _FakeModel()),
        )

        def _boom() -> bool:
            raise AssertionError("unexpected GPU probe")

        with tempfile.TemporaryDirectory() as tmp:
            model_dir = Path(tmp)
            (model_dir / "model.safetensors").write_bytes(b"weights")

            cuda_torch_only = DeviceInfo(
                name="RTX 1 (Torch-only)",
                has_gpu=True,
                onnx_provider="CPUExecutionProvider",
                available_onnx_providers=("CPUExecutionProvider",),
                vram_gb=12.0,
                ordinal=1,
                acceleration_profile="nvidia-cuda",
                torch_gpu_available=True,
                onnx_gpu_available=False,
            )
            mps_torch_only = DeviceInfo(
                name="Apple Silicon (Torch-only)",
                has_gpu=True,
                onnx_provider="CPUExecutionProvider",
                available_onnx_providers=("CPUExecutionProvider",),
                vram_gb=None,
                acceleration_profile="apple-mps",
                torch_gpu_available=True,
                onnx_gpu_available=False,
            )

            fake_cuda_torch = types.SimpleNamespace(
                version=types.SimpleNamespace(cuda="12.4", hip=None),
                cuda=types.SimpleNamespace(is_available=lambda: True, device_count=lambda: 2),
            )
            fake_mps_torch = types.SimpleNamespace(
                cuda=types.SimpleNamespace(is_available=_boom),
                backends=types.SimpleNamespace(mps=types.SimpleNamespace(is_available=lambda: True)),
            )
            fake_cpu_torch = types.SimpleNamespace(
                cuda=types.SimpleNamespace(is_available=_boom),
                backends=types.SimpleNamespace(mps=types.SimpleNamespace(is_available=_boom)),
            )

            with (
                patch.object(factory, "model_is_installed", return_value=True),
                patch.object(factory, "detection_runtime_ready", return_value=True),
                patch.object(pp_mod, "resolve_model_dir", return_value=model_dir),
            ):
                # 1. CUDA Torch-only (ONNX CPU) via real factory -> loads on cuda:1 in worker thread.
                det_cuda = factory.get_detector(
                    "detect", has_gpu=True, model_key="pp_doclayout_v3", device_info=cuda_torch_only
                )
                with patch.dict(sys.modules, {"torch": fake_cuda_torch, "transformers": fake_transformers}):
                    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
                        rt_cuda = pool.submit(det_cuda._load).result()
                self.assertEqual(rt_cuda.device, "cuda:1")

                hip_only = replace(cuda_torch_only, acceleration_profile="amd-rocm")
                det_hip = factory.get_detector(
                    "detect", has_gpu=True, model_key="pp_doclayout_v3", device_info=hip_only
                )
                self.assertIsNot(det_cuda, det_hip)
                self.assertIs(det_hip._device_info, hip_only)

                # 2. MPS Torch-only (ONNX CPU) via real factory -> loads on mps in worker thread.
                det_mps = factory.get_detector(
                    "detect", has_gpu=True, model_key="pp_doclayout_v3", device_info=mps_torch_only
                )
                with patch.dict(sys.modules, {"torch": fake_mps_torch, "transformers": fake_transformers}):
                    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
                        rt_mps = pool.submit(det_mps._load).result()
                self.assertEqual(rt_mps.device, "mps")

                # 3. Explicit CPU opt-out (has_gpu=False) via real factory -> loads on cpu without probing GPU.
                det_cpu = factory.get_detector(
                    "detect", has_gpu=False, model_key="pp_doclayout_v3", device_info=cuda_torch_only
                )
                with patch.dict(sys.modules, {"torch": fake_cpu_torch, "transformers": fake_transformers}):
                    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
                        rt_cpu = pool.submit(det_cpu._load).result()
                self.assertEqual(rt_cpu.device, "cpu")


if __name__ == "__main__":
    unittest.main()
