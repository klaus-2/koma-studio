from __future__ import annotations

import os
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch


os.environ["MINI_BACKEND_WARMUP_DETECTOR"] = "0"

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from _import_guard import optional_import_error

IMPORT_ERROR: Exception | None = None
try:
    from models.inpainting import factory as inpainting_factory
except Exception as exc:  # pragma: no cover
    IMPORT_ERROR = optional_import_error(exc)


@unittest.skipIf(IMPORT_ERROR is not None, f"optional runtime dependencies missing: {IMPORT_ERROR}")
class InpaintingFactoryTests(unittest.TestCase):
    def setUp(self) -> None:
        inpainting_factory.clear_inpainter_cache()

    def tearDown(self) -> None:
        inpainting_factory.clear_inpainter_cache()

    def test_list_inpainting_models_includes_new_cpu_options(self) -> None:
        with (
            patch.object(inpainting_factory, "model_is_installed", return_value=True),
            patch.object(inpainting_factory, "inpainting_runtime_ready", return_value=True),
        ):
            models = inpainting_factory.list_inpainting_models(has_gpu=False)

        keys = {item["key"] for item in models}
        self.assertIn("aot", keys)
        self.assertIn("lama_manga", keys)
        self.assertIn("opencv_lama", keys)
        self.assertIn("lama_fp32", keys)

    def test_auto_prefers_contextual_lama_variants_when_available(self) -> None:
        with patch.object(inpainting_factory, "_is_available", return_value=True):
            selected = inpainting_factory._resolve_model_key("auto")

        self.assertEqual(selected, "lama_manga")

    def test_cpu_friendly_variants_force_cpu_provider(self) -> None:
        fake_device = SimpleNamespace(
            name="Legacy GPU",
            has_gpu=True,
            onnx_provider="CUDAExecutionProvider",
            available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
            vram_gb=4.0,
            acceleration_profile="nvidia-cuda-legacy",
        )

        with (
            patch.object(inpainting_factory, "get_device_info", return_value=fake_device),
            patch.object(
                inpainting_factory,
                "_is_available",
                side_effect=lambda spec: spec.key == "opencv_lama",
            ),
            patch.object(inpainting_factory, "resolve_inpainting_model_path", return_value=Path(__file__)),
            patch.object(inpainting_factory, "LaMaInpainter") as lama_cls,
        ):
            inpainting_factory.get_inpainter(True, model_key="opencv_lama")

        self.assertEqual(
            list(lama_cls.call_args.kwargs["providers"]), ["CPUExecutionProvider"]
        )

    def test_auto_preference_and_lama_fp32_output_range(self) -> None:
        from models.inpainting.registry import AUTO_PREFERENCE, INPAINT_MODEL_SPECS

        self.assertEqual(
            AUTO_PREFERENCE,
            (
                "lama_manga",
                "lama_large_onnx",
                "lama_fp32",
                "migan_onnx",
                "aot",
                "lama_manga_int8",
                "opencv_lama",
            ),
        )
        self.assertEqual(
            INPAINT_MODEL_SPECS["lama_fp32"].output_range.value,
            "zero_255",
        )
        with (
            patch.object(inpainting_factory, "_is_available", return_value=True),
            patch.object(
                inpainting_factory,
                "resolve_inpainting_model_path",
                return_value=Path(__file__),
            ),
            patch.object(inpainting_factory, "LaMaInpainter") as lama_cls,
        ):
            inpainting_factory.get_inpainter(False, model_key="lama_fp32")
        self.assertEqual(
            lama_cls.call_args.kwargs["output_range"],
            INPAINT_MODEL_SPECS["lama_fp32"].output_range,
        )

    def test_low_vram_gpu_evicts_other_caches_before_building_inpainter(self) -> None:
        fake_low_vram = SimpleNamespace(
            name="GTX 1050 Ti",
            has_gpu=True,
            onnx_provider="CUDAExecutionProvider",
            available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
            vram_gb=4.0,
            acceleration_profile="nvidia-cuda-legacy",
        )
        fake_high_vram = SimpleNamespace(
            name="RTX 4090",
            has_gpu=True,
            onnx_provider="CUDAExecutionProvider",
            available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
            vram_gb=24.0,
            acceleration_profile="nvidia-cuda",
        )

        with (
            patch.object(inpainting_factory, "_is_available", return_value=True),
            patch.object(inpainting_factory, "resolve_inpainting_model_path", return_value=Path(__file__)),
            patch.object(inpainting_factory, "LaMaInpainter"),
            patch.object(inpainting_factory, "release_onnx_gpu_memory") as mock_release,
        ):
            inpainting_factory.get_inpainter(
                True, model_key="lama_manga", device_info=fake_low_vram  # type: ignore[arg-type]
            )
            mock_release.assert_called_once_with(
                exclude=(inpainting_factory.clear_inpainter_cache,)
            )

            mock_release.reset_mock()
            inpainting_factory.clear_inpainter_cache()
            inpainting_factory.get_inpainter(
                True, model_key="lama_manga", device_info=fake_high_vram  # type: ignore[arg-type]
            )
            mock_release.assert_not_called()

    def test_default_mask_dilation_is_three_while_explicit_mask_stays_zero(self) -> None:
        from schemas.inpainting import CleanRequest, InpaintMaskForm, InpaintOptions

        self.assertEqual(InpaintOptions().mask_dilation, 3)
        self.assertEqual(CleanRequest().mask_dilation, 3)
        self.assertEqual(InpaintMaskForm().mask_dilation, 0)


if __name__ == "__main__":
    unittest.main()
