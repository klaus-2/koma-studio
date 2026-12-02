from __future__ import annotations

import json
import logging
from pathlib import Path

import pytest

from core.logging_setup import JsonFormatter
from models.enhance import storage as enhance_storage
from models.onnx_utils import reject_external_data_references


def _varint(value: int) -> bytes:
    out = bytearray()
    while True:
        byte = value & 0x7F
        value >>= 7
        if value:
            out.append(byte | 0x80)
        else:
            out.append(byte)
            return bytes(out)


def _field_len(field_num: int, payload: bytes) -> bytes:
    return _varint((field_num << 3) | 2) + _varint(len(payload)) + payload


def _field_varint(field_num: int, value: int) -> bytes:
    return _varint((field_num << 3) | 0) + _varint(value)


def _tensor_proto(*, external_location: bool = False, with_external_entry: bool = False) -> bytes:
    parts = [_field_len(8, b"weight")]
    if with_external_entry:
        entry = _field_len(1, b"location") + _field_len(2, b"/etc/passwd")
        parts.append(_field_len(13, entry))
    if external_location:
        parts.append(_field_varint(14, 1))
    else:
        parts.append(_field_len(9, b"\x00\x00\x80\x3f"))
    return b"".join(parts)


def test_reject_external_data_accepts_valid_single_file_onnx_proto() -> None:
    tensor = _tensor_proto(external_location=False)
    graph = _field_len(5, tensor)
    model = _field_varint(1, 7) + _field_len(7, graph)
    reject_external_data_references(model)


def test_reject_external_data_blocks_initializer_external_location() -> None:
    tensor = _tensor_proto(external_location=True)
    graph = _field_len(5, tensor)
    model = _field_varint(1, 7) + _field_len(7, graph)
    with pytest.raises(RuntimeError, match="external data"):
        reject_external_data_references(model)


def test_reject_external_data_blocks_sparse_initializer_and_nested_subgraph() -> None:
    bad_tensor = _tensor_proto(with_external_entry=True)
    sparse = _field_len(1, bad_tensor)
    sparse_model = _field_len(7, _field_len(15, sparse))
    with pytest.raises(RuntimeError, match="external_data"):
        reject_external_data_references(sparse_model)

    inner_graph = _field_len(5, _tensor_proto(external_location=True))
    attr_graph = _field_len(6, inner_graph)
    node = _field_len(5, attr_graph)
    outer_graph = _field_len(1, node)
    nested_model = _field_len(7, outer_graph)
    with pytest.raises(RuntimeError, match="external data"):
        reject_external_data_references(nested_model)


def test_reject_external_data_fails_closed_on_malformed_bytes() -> None:
    with pytest.raises(RuntimeError):
        reject_external_data_references(b"")
    with pytest.raises(RuntimeError):
        reject_external_data_references(b"\xff\xff\xff\xff\xff\xff\xff\xff\xff\xff\x01")


def test_enhance_runtime_ready_verifies_direct_download_and_manual_import(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("KOMA_MODELS_ROOT", str(tmp_path))
    model_id = "4xnomos2_hq_mosr"
    model_dir = tmp_path / model_id
    model_dir.mkdir(parents=True)
    (model_dir / "model.onnx").write_bytes(b"tampered-bytes")
    (model_dir / "manifest.json").write_text(
        json.dumps({"modelId": model_id, "status": "installed"}), encoding="utf-8"
    )
    assert enhance_storage.enhance_runtime_ready(model_id) is False

    manual_id = "2x_hfa2kcompact"
    manual_dir = tmp_path / manual_id
    manual_dir.mkdir(parents=True)
    (manual_dir / "model.onnx").write_bytes(b"tampered-manual")
    (manual_dir / "manifest.json").write_text(
        json.dumps(
            {
                "modelId": manual_id,
                "status": "installed",
                "checksumSHA256": "a" * 64,
            }
        ),
        encoding="utf-8",
    )
    assert enhance_storage.enhance_runtime_ready(manual_id) is False


def test_json_formatter_escapes_angle_brackets() -> None:
    formatter = JsonFormatter()
    record = logging.LogRecord(
        name="test",
        level=logging.INFO,
        pathname=__file__,
        lineno=1,
        msg="<script>alert(1)</script>",
        args=(),
        exc_info=None,
    )
    formatted = formatter.format(record)
    assert "<" not in formatted
    assert ">" not in formatted
    assert "\\u003cscript\\u003e" in formatted
