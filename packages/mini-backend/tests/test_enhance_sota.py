from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from models.enhance import factory as enhance_factory  # noqa: E402
from models.enhance import storage as enhance_storage  # noqa: E402
from models.enhance.engine import OnnxImageEnhancer  # noqa: E402
from models.manifests import manifest_assets_by_path  # noqa: E402


def test_enhance_sota_models_have_valid_manifests_and_external_data() -> None:
    for key in ("real_cugan_se_2x", "clear_reality_v1_4x", "anime_sharp_v4_2x", "scunet_denoise_1x"):
        spec = enhance_storage.get_enhance_model_spec(key)
        assets = manifest_assets_by_path(key)
        assert str(spec["source_path"]) in assets
        for extra in spec.get("extra_files") or ():
            assert str(extra["source_path"]) in assets


def test_scunet_runtime_ready_requires_external_data_file(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("KOMA_MODELS_ROOT", str(tmp_path))
    model_dir = tmp_path / "scunet_denoise_1x"
    model_dir.mkdir(parents=True, exist_ok=True)
    (model_dir / "manifest.json").write_text(json.dumps({"modelId": "scunet_denoise_1x", "status": "installed"}), encoding="utf-8")

    assets = manifest_assets_by_path("scunet_denoise_1x")
    onnx_size = int(assets["scunet_color_real_gan.onnx"]["size"])
    data_size = int(assets["scunet_color_real_gan.onnx.data"]["size"])

    monkeypatch.setattr(
        enhance_storage,
        "manifest_assets_by_path",
        lambda _k: {
            "scunet_color_real_gan.onnx": {"size": 4, "sha256": "0" * 64},
            "scunet_color_real_gan.onnx.data": {"size": 4, "sha256": "0" * 64},
        },
    )
    assert onnx_size > 0 and data_size > 0
    (model_dir / "scunet_color_real_gan.onnx").write_bytes(b"1234")
    assert enhance_storage.enhance_runtime_ready("scunet_denoise_1x") is False
    (model_dir / "scunet_color_real_gan.onnx.data").write_bytes(b"1234")
    assert enhance_storage.enhance_runtime_ready("scunet_denoise_1x") is True


def test_onnx_enhancer_autocasts_fp16_inputs(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    seen_dtypes: list[np.dtype] = []

    class _FakeSession:
        def get_inputs(self):
            return [SimpleNamespace(name="input", type="tensor(float16)")]

        def get_outputs(self):
            return [SimpleNamespace(name="output")]

        def run(self, _outs, feed):
            arr = feed["input"]
            seen_dtypes.append(arr.dtype)
            h, w = arr.shape[2], arr.shape[3]
            return [np.ones((1, 3, h * 2, w * 2), dtype=np.float16) * np.float16(0.5)]

    monkeypatch.setattr("models.enhance.engine._create_session", lambda *_a, **_kw: _FakeSession())
    enhancer = OnnxImageEnhancer(
        key="anime_sharp_v4_2x",
        model_path=tmp_path / "model.onnx",
        scale=2,
        providers=["CPUExecutionProvider"],
    )
    out = asyncio.run(enhancer.enhance(np.zeros((32, 32, 3), dtype=np.uint8)))
    assert seen_dtypes == [np.dtype(np.float16)]
    assert out.shape == (64, 64, 3)
    assert out.dtype == np.uint8


def test_pre_denoise_skips_gracefully_when_not_installed(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setenv("KOMA_MODELS_ROOT", str(tmp_path))
    img = np.full((16, 16, 3), 120, dtype=np.uint8)
    out = asyncio.run(enhance_factory.pre_denoise_image(img, has_gpu=False))
    assert np.array_equal(out, img)
