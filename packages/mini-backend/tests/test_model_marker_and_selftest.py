from __future__ import annotations

import json
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient
import pytest

import app as mini_app
from core.models_store import (
    ensure_model_files_complete,
    model_assets_satisfied,
    model_is_installed,
    read_model_manifest,
    reconcile_models_on_startup,
    write_install_marker,
)
from models.manifests import model_entry


def test_write_install_marker_and_startup_reconciliation(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("KOMA_MODELS_ROOT", str(tmp_path))

    # 1. Unmarked complete model directory is adopted on startup.
    osd_dir = tmp_path / "osd_script_router"
    osd_dir.mkdir(parents=True, exist_ok=True)
    for asset in model_entry("osd_script_router")["assets"]:
        (osd_dir / asset["path"]).write_bytes(b"weights")

    # 2. Installed marker with missing asset is downgraded to incomplete.
    manga_dir = tmp_path / "ppocr_v6_manga"
    manga_dir.mkdir(parents=True, exist_ok=True)
    (manga_dir / "ppocrv6_dict.txt").write_text("a\n", encoding="utf-8")
    write_install_marker("ppocr_v6_manga", status="installed", origin="download")

    summary = reconcile_models_on_startup()
    assert "osd_script_router" in summary["adopted"]
    assert "ppocr_v6_manga" in summary["downgraded"]

    assert model_is_installed("osd_script_router")
    osd_manifest = read_model_manifest("osd_script_router")
    assert osd_manifest is not None
    assert osd_manifest["origin"] == "adopted"
    assert set(osd_manifest.keys()) >= {
        "modelId",
        "version",
        "installedAt",
        "checksumSHA256",
        "status",
    }

    assert not model_is_installed("ppocr_v6_manga")
    manga_manifest = read_model_manifest("ppocr_v6_manga")
    assert manga_manifest is not None
    assert manga_manifest["status"] == "incomplete"
    assert "failureReason" in manga_manifest


def test_model_self_test_route_reports_missing_files_and_runtime_error(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("KOMA_MODELS_ROOT", str(tmp_path))
    client = TestClient(mini_app.app)

    # Missing files case
    resp = client.post("/models/osd_script_router/self-test")
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is False
    assert body["status"] == "missing_files"

    # Present files, corrupt ONNX case
    osd_dir = tmp_path / "osd_script_router"
    osd_dir.mkdir(parents=True, exist_ok=True)
    (osd_dir / "osd_lstm.onnx").write_bytes(b"not-a-valid-onnx")
    (osd_dir / "osd_labels.json").write_text(json.dumps(["ja"]), encoding="utf-8")

    resp2 = client.post("/models/osd_script_router/self-test")
    assert resp2.status_code == 200
    body2 = resp2.json()
    assert body2["ok"] is False
    assert body2["status"] == "runtime_error"
    assert body2["failureReason"]
    manifest = read_model_manifest("osd_script_router")
    assert manifest is not None and manifest["status"] == "incomplete"

    # Valid mock session case -> ok + installed marker
    with patch("onnxruntime.InferenceSession") as mock_ort:
        mock_ort.return_value.get_inputs.return_value = []
        resp3 = client.post("/models/osd_script_router/self-test")
    assert resp3.status_code == 200
    assert resp3.json()["ok"] is True
    assert model_is_installed("osd_script_router")


def test_ensure_model_files_complete_checks_sha(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("KOMA_MODELS_ROOT", str(tmp_path))
    osd_dir = tmp_path / "osd_script_router"
    osd_dir.mkdir(parents=True, exist_ok=True)
    for asset in model_entry("osd_script_router")["assets"]:
        (osd_dir / asset["path"]).write_bytes(b"wrong-sha")

    satisfied_size, _ = model_assets_satisfied("osd_script_router", verify_sha=False)
    assert satisfied_size is True

    ok_sha, bad_files = ensure_model_files_complete("osd_script_router")
    assert ok_sha is False
    assert len(bad_files) == 2


def test_paddleocr_en_v5_runtime_targets_pass_selftest_and_heal_incomplete(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("KOMA_MODELS_ROOT", str(tmp_path))
    model_dir = tmp_path / "paddleocr_en_v5"
    model_dir.mkdir(parents=True, exist_ok=True)
    for filename in (
        "ch_PP-OCRv5_mobile_det.onnx",
        "en_PP-OCRv5_mobile_rec.onnx",
        "ppocrv5_en_dict.txt",
    ):
        (model_dir / filename).write_bytes(b"weights")

    write_install_marker(
        "paddleocr_en_v5",
        status="incomplete",
        origin="self_test",
        failure_reason="Missing model files: onnx/PP-OCRv5/det/ch_PP-OCRv5_mobile_det.onnx",
    )

    satisfied, missing = model_assets_satisfied("paddleocr_en_v5", verify_sha=False)
    assert satisfied is True
    assert missing == []

    summary = reconcile_models_on_startup()
    assert "paddleocr_en_v5" in summary["adopted"]
    assert model_is_installed("paddleocr_en_v5")
    healed = read_model_manifest("paddleocr_en_v5")
    assert healed is not None
    assert healed["status"] == "installed"
    assert "failureReason" not in healed

    client = TestClient(mini_app.app)
    with patch("onnxruntime.InferenceSession") as mock_ort:
        mock_ort.return_value.get_inputs.return_value = []
        resp = client.post("/models/paddleocr_en_v5/self-test")
    assert resp.status_code == 200
    assert resp.json()["ok"] is True
