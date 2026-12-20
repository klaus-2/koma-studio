from __future__ import annotations

import json
import re
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from PIL import Image

from models.manifests import load_manifest, manifest_assets_by_path
from models.ocr.base_ocr import OCRInputRegion
from models.ocr.common import ModelFilesMissingError
from models.ocr.ppocr_v6.engine import PPOCRV6MangaEngine, PPOCRV6MediumEngine
from models.ocr.ppocr_v6.storage import (
    PPOCR_V6_MANGA_MODEL_ID,
    PPOCR_V6_MEDIUM_MODEL_ID,
    _spec_entries,
)
from models.ocr.script_router import OsdScriptRouterOcrEngine, _osd_files, get_cached_script_router


def _write_fake_ppocr_v6_manga(model_dir: Path, *, include_det: bool = True, flat_det: bool = False) -> None:
    (model_dir / "rec").mkdir(parents=True, exist_ok=True)
    (model_dir / "rec" / "manga_rec.onnx").write_bytes(b"rec")
    (model_dir / "ppocrv6_dict.txt").write_text("a\nb\n", encoding="utf-8")
    if include_det:
        (model_dir / "det").mkdir(parents=True, exist_ok=True)
        (model_dir / "det" / "manga_det.onnx").write_bytes(b"det")
    if flat_det:
        (model_dir / "manga_det.onnx").write_bytes(b"wrong-location")


def test_ppocr_v6_manga_load_runtime_checks_relative_subdir_paths(tmp_path: Path) -> None:
    good_dir = tmp_path / "good"
    _write_fake_ppocr_v6_manga(good_dir, include_det=True)

    fake_session = SimpleNamespace(get_inputs=lambda: [SimpleNamespace(name="x", shape=[1, 3, 48, 320])])
    engine = PPOCRV6MangaEngine(model_dir=good_dir)
    with patch("models.ocr.paddleocr.engine.create_session_with_trt_fallback", return_value=fake_session):
        runtime = engine._load_runtime()
    assert runtime is not None

    bad_dir = tmp_path / "flat_only"
    _write_fake_ppocr_v6_manga(bad_dir, include_det=False, flat_det=True)
    bad_engine = PPOCRV6MangaEngine(model_dir=bad_dir)
    with pytest.raises(ModelFilesMissingError) as exc_info:
        bad_engine._load_runtime()
    assert "det/manga_det.onnx" in exc_info.value.missing


def test_ppocr_v6_medium_load_runtime_checks_relative_subdir_paths(tmp_path: Path) -> None:
    model_dir = tmp_path / "medium"
    (model_dir / "det").mkdir(parents=True, exist_ok=True)
    (model_dir / "inference.onnx").write_bytes(b"rec")
    (model_dir / "det" / "manga_det.onnx").write_bytes(b"det")
    (model_dir / "ppocrv6_medium_dict.txt").write_text("\n".join(["x"] * 18050) + "\n", encoding="utf-8")

    fake_session = SimpleNamespace(get_inputs=lambda: [SimpleNamespace(name="x", shape=[1, 3, 48, 320])])
    engine = PPOCRV6MediumEngine(model_dir=model_dir)
    with patch("models.ocr.paddleocr.engine.create_session_with_trt_fallback", return_value=fake_session):
        runtime = engine._load_runtime()
    assert runtime is not None


def test_cached_osd_router_loads_session_and_labels_from_same_directory(tmp_path: Path) -> None:
    (tmp_path / "osd_labels.json").write_text('["japanese"]', encoding="utf-8")
    router = get_cached_script_router(str(tmp_path))
    assert get_cached_script_router(tmp_path) is router
    with patch("models.ocr.script_router.create_session_with_trt_fallback") as create:
        session, labels = router._ensure_loaded()
        create.assert_called_once_with(str(tmp_path.resolve() / "osd_lstm.onnx"), ["CPUExecutionProvider"])
        assert session is create.return_value
        assert labels == ["japanese"]


def test_osd_router_attributes_delegate_error_model_key(tmp_path: Path) -> None:
    router_dir = tmp_path / "osd_script_router"
    router_dir.mkdir(parents=True, exist_ok=True)
    (router_dir / "osd_lstm.onnx").write_bytes(b"osd")
    (router_dir / "osd_labels.json").write_text(json.dumps(["japanese"]), encoding="utf-8")

    router_engine = OsdScriptRouterOcrEngine(model_dir=router_dir, use_gpu=False)
    fake_router = SimpleNamespace(detect_script=lambda _arr: "ja")
    router_engine._router = fake_router

    delegate_error = ModelFilesMissingError(tmp_path / "ppocr_v6_medium", ["det/manga_det.onnx"])
    with (
        patch.object(router_engine, "_resolve_target_model", return_value="ppocr_v6_medium"),
        patch("models.ocr.factory._default_model_candidates_for_language", return_value=["ppocr_v6_medium"]),
        patch("models.ocr.factory.get_ocr_engine", side_effect=delegate_error),
    ):
        img = Image.new("RGB", (64, 64), (255, 255, 255))
        region = OCRInputRegion(id="r1", bbox=(0, 0, 32, 32))
        with pytest.raises(ModelFilesMissingError) as exc_info:
            router_engine._recognize(img, [region], language="ja")

    assert getattr(exc_info.value, "model_key", None) == "ppocr_v6_medium"


def test_ppocr_v6_and_osd_assets_match_manifest_and_rust_payload() -> None:
    manifest = load_manifest()["models"]
    for model_id in (PPOCR_V6_MANGA_MODEL_ID, PPOCR_V6_MEDIUM_MODEL_ID):
        manifest_targets = {str(a.get("target") or a["path"]) for a in manifest[model_id]["assets"]}
        spec_targets = {target for _, _, target in _spec_entries(model_id)}
        assert spec_targets == manifest_targets

    osd_targets = {str(a.get("target") or a["path"]) for a in manifest["osd_script_router"]["assets"]}
    assert set(_osd_files()) == osd_targets

    repo_root = Path(__file__).resolve().parents[3]
    payload_rs = (repo_root / "apps/tauri/src-tauri/src/services/models/payload.rs").read_text(encoding="utf-8")
    for model_id in ("ppocr_v6_manga", "ppocr_v6_medium", "osd_script_router"):
        match = re.search(rf'"{model_id}"\s*=>\s*(.*?)(?:\n\s*"[a-z0-9_]+?"\s*=>|\n\s*_\s*=>)', payload_rs, re.S)
        assert match is not None, f"Missing {model_id} arm in payload.rs"
        rust_files = set(re.findall(r'"([^"]+)"', match.group(1)))
        assets = manifest_assets_by_path(model_id)
        for rf in rust_files:
            if rf == "ppocrv6_medium_dict.txt":
                continue
            assert rf in assets, f"{rf} in payload.rs ({model_id}) missing from model-assets.json"
