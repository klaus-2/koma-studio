from __future__ import annotations

import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

import onnxruntime as ort

import models.onnx_utils as onnx_utils


def test_directml_session_disables_mem_pattern_and_uses_sequential_mode() -> None:
    options = SimpleNamespace(
        enable_cpu_mem_arena=True,
        enable_mem_pattern=True,
        execution_mode=ort.ExecutionMode.ORT_PARALLEL,
        optimized_model_filepath="",
        graph_optimization_level=ort.GraphOptimizationLevel.ORT_ENABLE_ALL,
    )
    captured: list[object] = []

    with (
        patch.object(onnx_utils, "build_default_session_options", return_value=options),
        patch.object(onnx_utils, "_track_onnx_session"),
        patch.object(onnx_utils, "_log_session_created"),
    ):
        onnx_utils.create_session_with_trt_fallback(
            Path("model.onnx"),
            [("DmlExecutionProvider", {"device_id": "1"})],
            session_factory=lambda *_args, **_kwargs: captured.append(_kwargs) or object(),
        )

    assert options.enable_mem_pattern is False
    assert options.execution_mode == ort.ExecutionMode.ORT_SEQUENTIAL
    assert options.optimized_model_filepath == ""
    assert captured and captured[0]["sess_options"] is options
