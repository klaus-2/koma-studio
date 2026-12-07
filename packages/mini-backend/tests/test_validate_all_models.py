from __future__ import annotations

import subprocess
from types import SimpleNamespace
from unittest.mock import patch

from scripts import validate_all_models


def test_validate_all_models_timeout_is_skip_not_pass(tmp_path, monkeypatch) -> None:
    model_dir = tmp_path / "comic_text_detector"
    model_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("KOMA_MODELS_ROOT", str(tmp_path))

    with patch.object(
        validate_all_models.subprocess,
        "run",
        side_effect=subprocess.TimeoutExpired(cmd="python", timeout=5.0),
    ):
        rows = validate_all_models.run_live_smoke(5.0)

    assert rows
    assert all(status == "SKIP (timeout)" for _, _, status, _ in rows)


def test_validate_all_models_requires_ok_marker_on_zero_exit(tmp_path, monkeypatch) -> None:
    model_dir = tmp_path / "comic_text_detector"
    model_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("KOMA_MODELS_ROOT", str(tmp_path))

    with patch.object(
        validate_all_models.subprocess,
        "run",
        return_value=SimpleNamespace(returncode=0, stdout="", stderr=""),
    ):
        rows = validate_all_models.run_live_smoke(5.0)

    assert rows == [
        ("detect", "comic_text_detector", "FAIL", rows[0][3]),
    ]
    assert "without OK marker" in rows[0][3]
