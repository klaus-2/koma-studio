from __future__ import annotations

import asyncio
import hashlib
import io
import json
import pickle
import subprocess
import sys
import threading
import time
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from filelock import FileLock
from packaging.version import Version
import pytest

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from models.translation import local_transformers as local_transformers_module
from models.translation.base_translator import TranslationInputRegion, TranslationRequest
from models.translation.errors import LocalModelError, UnsupportedLanguagePairError
from models.translation.local_transformers import (
    MAX_NEW_TOKENS,
    Nllb200Translator,
    OpusMtTranslator,
)


class _StubTokenizer:
    def __init__(self, outputs: list[str]) -> None:
        self._outputs = outputs
        self.calls: list[str] = []

    def __call__(self, text: str, *, return_tensors: str) -> dict[str, object]:
        self.calls.append(text)
        return {"input_ids": [1], "attention_mask": [1]}

    def batch_decode(self, sequences: object, *, skip_special_tokens: bool) -> list[str]:
        return [self._outputs.pop(0)]


class _StubModel:
    def __init__(self) -> None:
        self.generate_calls: list[dict[str, object]] = []

    def to(self, device: object) -> "_StubModel":
        return self

    def float(self) -> "_StubModel":
        return self

    def eval(self) -> "_StubModel":
        return self

    def generate(
        self,
        *,
        input_ids: object,
        attention_mask: object,
        forced_bos_token_id: int | None,
        max_new_tokens: int,
        do_sample: bool,
    ) -> object:
        self.generate_calls.append(
            {
                "input_ids": input_ids,
                "attention_mask": attention_mask,
                "forced_bos_token_id": forced_bos_token_id,
                "max_new_tokens": max_new_tokens,
                "do_sample": do_sample,
            }
        )
        return object()


def _stub_opus(
    monkeypatch: pytest.MonkeyPatch,
    model_key: str,
    outputs: list[str],
) -> tuple[OpusMtTranslator, _StubTokenizer, _StubModel]:
    translator = OpusMtTranslator(model_key=model_key, model_dir=Path.cwd())
    tokenizer = _StubTokenizer(outputs)
    model = _StubModel()
    monkeypatch.setattr(translator, "_ensure_runtime", lambda: None)
    monkeypatch.setattr(translator, "_tokenizer", tokenizer)
    monkeypatch.setattr(translator, "_model", model)
    return translator, tokenizer, model


def test_emits_one_result_per_input_region_in_order(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    translator, tokenizer, model = _stub_opus(
        monkeypatch, "opus-mt-ja-en", ["  Hello\u2581world  ", "Second   line"]
    )

    results = asyncio.run(
        translator.translate(
            [
                TranslationInputRegion(id="r1", text="こんにちは"),
                TranslationInputRegion(id="r2", text="   "),
                TranslationInputRegion(id="r3", text="二番目"),
            ],
            "ja",
            "en",
        )
    )

    assert [result.id for result in results] == ["r1", "r2", "r3"]
    assert results[0].translated_text == "Hello world"
    assert results[1].translated_text == ""
    assert results[2].translated_text == "Second line"
    assert results[0].source_text == "こんにちは"
    assert results[0].translator_model_key == "opus-mt-ja-en"
    assert tokenizer.calls == ["こんにちは", "二番目"]
    assert len(model.generate_calls) == 2
    assert model.generate_calls[0]["max_new_tokens"] == MAX_NEW_TOKENS
    assert model.generate_calls[0]["do_sample"] is False


def test_missing_torch_is_a_typed_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    translator = OpusMtTranslator(model_key="opus-mt-ja-en", model_dir=Path.cwd())
    monkeypatch.setitem(sys.modules, "torch", None)

    with pytest.raises(LocalModelError, match="'torch'"):
        translator._ensure_runtime()


def test_missing_transformers_is_a_typed_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    translator = OpusMtTranslator(model_key="opus-mt-ja-en", model_dir=Path.cwd())
    monkeypatch.setattr(local_transformers_module, "_import_torch", lambda: object())
    monkeypatch.setitem(sys.modules, "transformers", None)

    with pytest.raises(LocalModelError, match="'transformers'"):
        translator._ensure_runtime()


def test_missing_weights_name_the_model_directory(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    translator = OpusMtTranslator(model_key="opus-mt-ja-en", model_dir=tmp_path)
    monkeypatch.setattr(local_transformers_module, "_import_torch", lambda: object())
    monkeypatch.setattr(
        local_transformers_module,
        "_import_transformers_classes",
        lambda: (object(), object()),
    )

    with pytest.raises(LocalModelError) as error:
        translator._ensure_runtime()

    assert str(tmp_path) in str(error.value)
    assert "pytorch_model.bin" in str(error.value)


def _request(source: str, target: str) -> TranslationRequest:
    return TranslationRequest(
        regions=(TranslationInputRegion(id="r", text="x"),),
        source_language=source,
        target_language=target,
    )


def test_opus_accepts_declared_language_pairs() -> None:
    ja = OpusMtTranslator(model_key="opus-mt-ja-en", model_dir=Path.cwd())
    zh = OpusMtTranslator(model_key="opus-mt-zh-en", model_dir=Path.cwd())

    for source, target in (("ja", "en"), ("JA", "EN")):
        ja._validate_language_pair(_request(source, target))

    for source in ("zh", "zh-cn", "zh-tw", "ZH_CN", "zh_TW"):
        zh._validate_language_pair(_request(source, "en"))


@pytest.mark.parametrize(
    ("model_key", "source", "target"),
    [
        ("opus-mt-ja-en", "en", "ja"),
        ("opus-mt-ja-en", "zh", "en"),
        ("opus-mt-zh-en", "ja", "en"),
        ("opus-mt-zh-en", "zh", "ja"),
        ("opus-mt-zh-en", "zh", "en-us"),
    ],
)
def test_opus_rejects_unsupported_pairs(
    model_key: str, source: str, target: str
) -> None:
    translator = OpusMtTranslator(model_key=model_key, model_dir=Path.cwd())

    with pytest.raises(UnsupportedLanguagePairError):
        translator._validate_language_pair(_request(source, target))


def test_unknown_opus_model_key_is_a_typed_error(tmp_path: Path) -> None:
    with pytest.raises(LocalModelError, match="Unknown OPUS-MT model"):
        OpusMtTranslator(model_key="opus-mt-fr-en", model_dir=tmp_path)


def test_nllb_unknown_language_raises_before_inference() -> None:
    translator = Nllb200Translator(model_dir=Path.cwd())

    with pytest.raises(UnsupportedLanguagePairError):
        asyncio.run(
            translator.translate(
                [TranslationInputRegion(id="r", text="x")], "xx", "en"
            )
        )


class _CpuTorch:
    def device(self, name: str, /) -> object:
        return name

    def load(
        self,
        f: str | io.BytesIO,
        /,
        *,
        map_location: str,
        weights_only: bool,
    ) -> object:
        raise AssertionError("legacy checkpoint was unpickled")

    def is_tensor(self, obj: object, /) -> bool:
        return False


class _RecordingFactory:
    def __init__(self, product: object) -> None:
        self.product = product
        self.calls: list[tuple[str, dict[str, object]]] = []

    def from_pretrained(self, path: str, **kwargs: object) -> object:
        self.calls.append((path, dict(kwargs)))
        return self.product


def _write_opus_dir(directory: Path, weights: bytes) -> None:
    for name in local_transformers_module._OPUS_REQUIRED_FILES:
        target = directory / name
        if name == "pytorch_model.bin":
            target.write_bytes(weights)
        else:
            target.write_text("{}\n", encoding="utf-8")


def _pin_assets(
    monkeypatch: pytest.MonkeyPatch, assets: dict[str, dict[str, object]]
) -> None:
    monkeypatch.setattr(
        local_transformers_module,
        "manifest_assets_by_path",
        lambda _model_key: assets,
    )


def _forbid_checkpoint_read(monkeypatch: pytest.MonkeyPatch) -> None:
    def _read(*_args: object, **_kwargs: object) -> dict[str, object]:
        raise AssertionError("legacy checkpoint was unpickled")

    monkeypatch.setattr(local_transformers_module, "_read_state_dict", _read)


def _prepare_runtime(
    monkeypatch: pytest.MonkeyPatch,
) -> tuple[_RecordingFactory, _RecordingFactory]:
    tokenizer_factory = _RecordingFactory(_StubTokenizer(["ok"]))
    model_factory = _RecordingFactory(_StubModel())
    monkeypatch.setattr(local_transformers_module, "_import_torch", lambda: _CpuTorch())
    monkeypatch.setattr(
        local_transformers_module,
        "_import_transformers_classes",
        lambda: (tokenizer_factory, model_factory),
    )
    return tokenizer_factory, model_factory


def test_opus_pickle_protocol_prefix_is_legacy(tmp_path: Path) -> None:
    path = tmp_path / "pytorch_model.bin"
    path.write_bytes(bytes.fromhex("80028a0a6cfc9c46"))

    assert local_transformers_module._is_legacy_torch_checkpoint(path)


def test_zip_checkpoint_is_not_unpickled(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    with zipfile.ZipFile(tmp_path / "weights.zip", "w") as archive:
        archive.writestr("stub", b"zip-weights")
    _write_opus_dir(tmp_path, (tmp_path / "weights.zip").read_bytes())
    _forbid_checkpoint_read(monkeypatch)
    _tokenizer_factory, model_factory = _prepare_runtime(monkeypatch)

    OpusMtTranslator(model_key="opus-mt-ja-en", model_dir=tmp_path)._ensure_runtime()

    assert model_factory.calls == [(str(tmp_path), {})]
    assert not (tmp_path / "model.safetensors").exists()


def test_unpinned_legacy_checkpoint_is_not_unpickled(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _write_opus_dir(tmp_path, b"\x80\x02legacy")
    _pin_assets(monkeypatch, {})
    _forbid_checkpoint_read(monkeypatch)
    _prepare_runtime(monkeypatch)

    with pytest.raises(LocalModelError, match="pinned sha256"):
        OpusMtTranslator(model_key="opus-mt-ja-en", model_dir=tmp_path)._ensure_runtime()


def test_legacy_checkpoint_size_mismatch_is_not_unpickled(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    payload = b"\x80\x02legacy-pickle"
    _write_opus_dir(tmp_path, payload)
    _pin_assets(
        monkeypatch,
        {
            "pytorch_model.bin": {
                "sha256": hashlib.sha256(payload).hexdigest(),
                "size": len(payload) + 8,
            }
        },
    )
    _forbid_checkpoint_read(monkeypatch)
    _prepare_runtime(monkeypatch)

    with pytest.raises(LocalModelError, match="pinned size"):
        OpusMtTranslator(model_key="opus-mt-ja-en", model_dir=tmp_path)._ensure_runtime()


def test_legacy_checkpoint_digest_mismatch_is_not_unpickled(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    payload = b"\x80\x02legacy-pickle"
    _write_opus_dir(tmp_path, payload)
    _pin_assets(
        monkeypatch,
        {"pytorch_model.bin": {"sha256": "ab" * 32, "size": len(payload)}},
    )
    _forbid_checkpoint_read(monkeypatch)
    _prepare_runtime(monkeypatch)

    with pytest.raises(LocalModelError, match="pinned sha256"):
        OpusMtTranslator(model_key="opus-mt-ja-en", model_dir=tmp_path)._ensure_runtime()


def test_pinned_legacy_checkpoint_loads_through_safetensors(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    payload = b"\x80\x02not-a-zip"
    _write_opus_dir(tmp_path, payload)
    _pin_assets(
        monkeypatch,
        {
            "pytorch_model.bin": {
                "sha256": hashlib.sha256(payload).hexdigest(),
                "size": len(payload),
            }
        },
    )
    reads: list[bool] = []

    def _read(
        _torch: object,
        path: Path,
        *,
        weights_only: bool,
        data: bytes | None = None,
    ) -> dict[str, str]:
        reads.append(weights_only)
        assert data is not None
        return {"layer.weight": path.name}

    def _save(path: Path, _tensors: object) -> None:
        path.write_bytes(b"safetensors")

    monkeypatch.setattr(local_transformers_module, "_read_state_dict", _read)
    monkeypatch.setattr(local_transformers_module, "_save_tensor_file", _save)
    _tokenizer_factory, model_factory = _prepare_runtime(monkeypatch)

    OpusMtTranslator(model_key="opus-mt-ja-en", model_dir=tmp_path)._ensure_runtime()
    OpusMtTranslator(model_key="opus-mt-ja-en", model_dir=tmp_path)._ensure_runtime()

    assert reads == [False]
    assert [kwargs for _path, kwargs in model_factory.calls] == [
        {"use_safetensors": True},
        {"use_safetensors": True},
    ]
    assert (tmp_path / "model.safetensors").read_bytes() == b"safetensors"
    stamp = json.loads((tmp_path / "koma-legacy-weights.json").read_text(encoding="utf-8"))
    assert stamp["sha256"]["pytorch_model.bin"] == hashlib.sha256(payload).hexdigest()


def test_unsafe_shard_name_is_rejected(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    (tmp_path / "pytorch_model.bin.index.json").write_text(
        json.dumps({"weight_map": {"w": "../pytorch_model.bin"}}),
        encoding="utf-8",
    )
    _forbid_checkpoint_read(monkeypatch)

    with pytest.raises(LocalModelError, match="Unsafe checkpoint name"):
        local_transformers_module._materialize_legacy_torch_weights(
            "nllb-200-3.3b", tmp_path, _CpuTorch()
        )


def test_zip_shards_stay_on_the_torch_loader(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    shard = tmp_path / "pytorch_model-00001-of-00001.bin"
    with zipfile.ZipFile(shard, "w") as archive:
        archive.writestr("stub", b"zip")
    (tmp_path / "pytorch_model.bin.index.json").write_text(
        json.dumps({"weight_map": {"a": shard.name}}),
        encoding="utf-8",
    )
    _forbid_checkpoint_read(monkeypatch)

    assert (
        local_transformers_module._materialize_legacy_torch_weights(
            "nllb-200-3.3b", tmp_path, _CpuTorch()
        )
        is False
    )

    assert not (tmp_path / "model.safetensors.index.json").exists()


def test_unpinned_legacy_shard_blocks_unpickle(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    first = tmp_path / "pytorch_model-00001-of-00002.bin"
    second = tmp_path / "pytorch_model-00002-of-00002.bin"
    first.write_bytes(b"\x80\x02one")
    second.write_bytes(b"\x80\x02two")
    (tmp_path / "pytorch_model.bin.index.json").write_text(
        json.dumps({"weight_map": {"a": first.name, "b": second.name}}),
        encoding="utf-8",
    )
    _pin_assets(
        monkeypatch,
        {
            first.name: {
                "sha256": hashlib.sha256(first.read_bytes()).hexdigest(),
                "size": first.stat().st_size,
            }
        },
    )
    _forbid_checkpoint_read(monkeypatch)

    with pytest.raises(LocalModelError, match=second.name):
        local_transformers_module._materialize_legacy_torch_weights(
            "nllb-200-3.3b", tmp_path, _CpuTorch()
        )


def test_sharded_legacy_checkpoint_rewrites_safetensors_index(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    legacy = tmp_path / "pytorch_model-00001-of-00002.bin"
    zipped = tmp_path / "pytorch_model-00002-of-00002.bin"
    legacy.write_bytes(b"\x80\x02legacy")
    with zipfile.ZipFile(zipped, "w") as archive:
        archive.writestr("stub", b"zip-weights")
    (tmp_path / "pytorch_model.bin.index.json").write_text(
        json.dumps(
            {
                "metadata": {"total_size": 4},
                "weight_map": {"b.weight": zipped.name, "a.weight": legacy.name},
            }
        ),
        encoding="utf-8",
    )
    _pin_assets(
        monkeypatch,
        {
            legacy.name: {
                "sha256": hashlib.sha256(legacy.read_bytes()).hexdigest(),
                "size": legacy.stat().st_size,
            }
        },
    )
    reads: list[tuple[str, bool, bool]] = []

    def _read(
        _torch: object,
        path: Path,
        *,
        weights_only: bool,
        data: bytes | None = None,
    ) -> dict[str, str]:
        reads.append((path.name, weights_only, data is None))
        if not weights_only:
            assert data == path.read_bytes()
        return {"w": path.name}

    def _save(path: Path, _tensors: object) -> None:
        path.write_bytes(b"ok")

    monkeypatch.setattr(local_transformers_module, "_read_state_dict", _read)
    monkeypatch.setattr(local_transformers_module, "_save_tensor_file", _save)

    assert (
        local_transformers_module._materialize_legacy_torch_weights(
            "nllb-200-3.3b", tmp_path, _CpuTorch()
        )
        is True
    )
    assert (
        local_transformers_module._materialize_legacy_torch_weights(
            "nllb-200-3.3b", tmp_path, _CpuTorch()
        )
        is True
    )

    assert reads == [
        ("pytorch_model-00001-of-00002.bin", False, False),
        ("pytorch_model-00002-of-00002.bin", True, True),
    ]
    assert (tmp_path / "model-00001-of-00002.safetensors").is_file()
    assert (tmp_path / "model-00002-of-00002.safetensors").is_file()
    index = json.loads((tmp_path / "model.safetensors.index.json").read_text(encoding="utf-8"))
    assert index["metadata"] == {"total_size": 4}
    assert index["weight_map"] == {
        "a.weight": "model-00001-of-00002.safetensors",
        "b.weight": "model-00002-of-00002.safetensors",
    }
    stamp = json.loads((tmp_path / "koma-legacy-weights.json").read_text(encoding="utf-8"))
    assert stamp["sha256"][legacy.name] == hashlib.sha256(legacy.read_bytes()).hexdigest()
    assert stamp["zip_sizes"][zipped.name] == zipped.stat().st_size
    assert stamp["index_sha256"] == hashlib.sha256(
        (tmp_path / "pytorch_model.bin.index.json").read_bytes()
    ).hexdigest()


def test_zip_replacement_drops_generated_safetensors(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    payload = b"\x80\x02not-a-zip"
    _write_opus_dir(tmp_path, payload)
    _pin_assets(
        monkeypatch,
        {
            "pytorch_model.bin": {
                "sha256": hashlib.sha256(payload).hexdigest(),
                "size": len(payload),
            }
        },
    )

    def _read(
        _torch: object,
        path: Path,
        *,
        weights_only: bool,
        data: bytes | None = None,
    ) -> dict[str, str]:
        assert data == payload
        return {"layer.weight": path.name}

    def _save(path: Path, _tensors: object) -> None:
        path.write_bytes(b"safetensors")

    monkeypatch.setattr(local_transformers_module, "_read_state_dict", _read)
    monkeypatch.setattr(local_transformers_module, "_save_tensor_file", _save)
    assert (
        local_transformers_module._materialize_legacy_torch_weights(
            "opus-mt-ja-en", tmp_path, _CpuTorch()
        )
        is True
    )
    with zipfile.ZipFile(tmp_path / "replacement.zip", "w") as archive:
        archive.writestr("stub", b"now-a-zip")
    (tmp_path / "pytorch_model.bin").write_bytes((tmp_path / "replacement.zip").read_bytes())

    def _unexpected(*_args: object, **_kwargs: object) -> dict[str, object]:
        raise AssertionError("zip checkpoint was unpickled")

    monkeypatch.setattr(local_transformers_module, "_read_state_dict", _unexpected)

    assert (
        local_transformers_module._materialize_legacy_torch_weights(
            "opus-mt-ja-en", tmp_path, _CpuTorch()
        )
        is False
    )
    assert not (tmp_path / "model.safetensors").exists()
    assert not (tmp_path / "koma-legacy-weights.json").exists()


def test_changed_zip_shard_invalidates_the_rewrite(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    legacy = tmp_path / "pytorch_model-00001-of-00002.bin"
    zipped = tmp_path / "pytorch_model-00002-of-00002.bin"
    legacy.write_bytes(b"\x80\x02legacy")
    with zipfile.ZipFile(zipped, "w") as archive:
        archive.writestr("stub", b"zip")
    (tmp_path / "pytorch_model.bin.index.json").write_text(
        json.dumps({"weight_map": {"a": legacy.name, "b": zipped.name}}),
        encoding="utf-8",
    )
    _pin_assets(
        monkeypatch,
        {
            legacy.name: {
                "sha256": hashlib.sha256(legacy.read_bytes()).hexdigest(),
                "size": legacy.stat().st_size,
            }
        },
    )
    reads: list[str] = []

    def _read(
        _torch: object,
        path: Path,
        *,
        weights_only: bool,
        data: bytes | None = None,
    ) -> dict[str, str]:
        reads.append(path.name)
        return {"w": path.name}

    def _save(path: Path, _tensors: object) -> None:
        path.write_bytes(b"ok")

    monkeypatch.setattr(local_transformers_module, "_read_state_dict", _read)
    monkeypatch.setattr(local_transformers_module, "_save_tensor_file", _save)
    local_transformers_module._materialize_legacy_torch_weights(
        "nllb-200-3.3b", tmp_path, _CpuTorch()
    )
    reads.clear()
    with zipfile.ZipFile(zipped, "w") as archive:
        archive.writestr("stub", b"zip-replaced-with-different-bytes")

    local_transformers_module._materialize_legacy_torch_weights(
        "nllb-200-3.3b", tmp_path, _CpuTorch()
    )

    assert reads == [legacy.name, zipped.name]


def test_shared_legacy_pickle_is_rewritten_once(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    torch = pytest.importorskip("torch")
    safetensors_torch = pytest.importorskip("safetensors.torch")
    weight = torch.arange(12, dtype=torch.float32).reshape(3, 4)
    bin_path = tmp_path / "pytorch_model.bin"
    torch.save(
        {"model.shared.weight": weight, "lm_head.weight": weight},
        bin_path,
        _use_new_zipfile_serialization=False,
    )
    for name in local_transformers_module._OPUS_REQUIRED_FILES:
        if name == "pytorch_model.bin":
            continue
        (tmp_path / name).write_text("{}\n", encoding="utf-8")
    assert local_transformers_module._is_legacy_torch_checkpoint(bin_path)
    if Version(torch.__version__).release[:2] >= (2, 16):
        with pytest.raises(pickle.UnpicklingError):
            torch.load(bin_path, map_location="cpu", weights_only=True)
    _pin_assets(
        monkeypatch,
        {
            "pytorch_model.bin": {
                "sha256": hashlib.sha256(bin_path.read_bytes()).hexdigest(),
                "size": bin_path.stat().st_size,
            }
        },
    )
    loads: list[object] = []
    sources: list[object] = []
    real_load = torch.load

    def _spy(path: object, *args: object, **kwargs: object) -> object:
        loads.append(kwargs.get("weights_only"))
        sources.append(path)
        return real_load(path, *args, **kwargs)

    monkeypatch.setattr(torch, "load", _spy)
    _tokenizer_factory, model_factory = _prepare_runtime(monkeypatch)
    monkeypatch.setattr(local_transformers_module, "_import_torch", lambda: torch)

    OpusMtTranslator(model_key="opus-mt-ja-en", model_dir=tmp_path)._ensure_runtime()
    loaded = safetensors_torch.load_file(tmp_path / "model.safetensors")
    OpusMtTranslator(model_key="opus-mt-ja-en", model_dir=tmp_path)._ensure_runtime()

    assert torch.equal(loaded["model.shared.weight"], weight)
    assert torch.equal(loaded["lm_head.weight"], weight)
    assert loads == [False]
    assert isinstance(sources[0], io.BytesIO)
    assert sources[0].getvalue() == bin_path.read_bytes()
    assert [kwargs for _path, kwargs in model_factory.calls] == [
        {"use_safetensors": True},
        {"use_safetensors": True},
    ]


def test_float_pinned_size_is_rejected(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    payload = b"\x80\x02legacy-pickle"
    _write_opus_dir(tmp_path, payload)
    _pin_assets(
        monkeypatch,
        {
            "pytorch_model.bin": {
                "sha256": hashlib.sha256(payload).hexdigest(),
                "size": float(len(payload)) + 0.5,
            }
        },
    )
    _forbid_checkpoint_read(monkeypatch)
    _prepare_runtime(monkeypatch)

    with pytest.raises(LocalModelError, match="pinned sha256"):
        OpusMtTranslator(model_key="opus-mt-ja-en", model_dir=tmp_path)._ensure_runtime()


def test_partial_sharded_conversion_cleans_written_artifacts(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    first = tmp_path / "pytorch_model-00001-of-00002.bin"
    second = tmp_path / "pytorch_model-00002-of-00002.bin"
    first.write_bytes(b"\x80\x02one")
    second.write_bytes(b"\x80\x02two")
    (tmp_path / "pytorch_model.bin.index.json").write_text(
        json.dumps({"weight_map": {"a": first.name, "b": second.name}}),
        encoding="utf-8",
    )
    _pin_assets(
        monkeypatch,
        {
            first.name: {
                "sha256": hashlib.sha256(first.read_bytes()).hexdigest(),
                "size": first.stat().st_size,
            },
            second.name: {
                "sha256": hashlib.sha256(second.read_bytes()).hexdigest(),
                "size": second.stat().st_size,
            },
        },
    )

    def _read(
        _torch: object,
        path: Path,
        *,
        weights_only: bool,
        data: bytes | None = None,
    ) -> dict[str, str]:
        if path.name == second.name:
            raise LocalModelError("boom on shard 2")
        return {"w": path.name}

    def _save(path: Path, _tensors: object) -> None:
        path.write_bytes(b"ok")

    monkeypatch.setattr(local_transformers_module, "_read_state_dict", _read)
    monkeypatch.setattr(local_transformers_module, "_save_tensor_file", _save)

    with pytest.raises(LocalModelError, match="boom on shard 2"):
        local_transformers_module._materialize_legacy_torch_weights(
            "nllb-200-3.3b", tmp_path, _CpuTorch()
        )

    assert not (tmp_path / "model-00001-of-00002.safetensors").exists()
    assert not (tmp_path / "model-00002-of-00002.safetensors").exists()
    assert not (tmp_path / "model.safetensors.index.json").exists()
    assert not (tmp_path / "koma-legacy-weights.json").exists()


def test_orphan_safetensors_on_zip_checkpoint_forces_torch_loader(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    with zipfile.ZipFile(tmp_path / "weights.zip", "w") as archive:
        archive.writestr("stub", b"zip-weights")
    _write_opus_dir(tmp_path, (tmp_path / "weights.zip").read_bytes())
    (tmp_path / "model.safetensors").write_bytes(b"orphan")
    _forbid_checkpoint_read(monkeypatch)
    _tokenizer_factory, model_factory = _prepare_runtime(monkeypatch)

    OpusMtTranslator(model_key="opus-mt-ja-en", model_dir=tmp_path)._ensure_runtime()

    assert model_factory.calls == [(str(tmp_path), {"use_safetensors": False})]


def test_save_tensor_file_writes_pt_metadata_without_partials(tmp_path: Path) -> None:
    torch = pytest.importorskip("torch")
    safetensors = pytest.importorskip("safetensors")
    target = tmp_path / "model.safetensors"
    weight = torch.arange(6, dtype=torch.float32).reshape(2, 3)

    local_transformers_module._save_tensor_file(target, {"layer.weight": weight})

    assert list(tmp_path.glob("*.partial")) == []
    with safetensors.safe_open(target, framework="pt", device="cpu") as handle:
        assert handle.metadata() == {"format": "pt"}
        assert torch.equal(handle.get_tensor("layer.weight"), weight)


def test_save_tensor_file_cleans_temp_file_on_error(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    safetensors_torch = pytest.importorskip("safetensors.torch")

    def _boom(*_args: object, **_kwargs: object) -> None:
        raise RuntimeError("encode failed")

    monkeypatch.setattr(safetensors_torch, "save_file", _boom)

    with pytest.raises(LocalModelError, match="encode failed"):
        local_transformers_module._save_tensor_file(tmp_path / "model.safetensors", {})

    assert list(tmp_path.glob("*.partial")) == []
    assert not (tmp_path / "model.safetensors").exists()


def test_conversion_lock_timeout_raises_local_model_error(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    payload = b"\x80\x02legacy-pickle"
    _write_opus_dir(tmp_path, payload)
    _pin_assets(
        monkeypatch,
        {
            "pytorch_model.bin": {
                "sha256": hashlib.sha256(payload).hexdigest(),
                "size": len(payload),
            }
        },
    )
    monkeypatch.setattr(local_transformers_module, "_LEGACY_LOCK_TIMEOUT_SECONDS", 0.05)
    _forbid_checkpoint_read(monkeypatch)
    lock = FileLock(
        tmp_path.resolve() / local_transformers_module._LEGACY_LOCK_NAME,
        mode=0o600,
    )
    with lock:
        with pytest.raises(LocalModelError, match="conversion lock"):
            local_transformers_module._materialize_legacy_torch_weights(
                "opus-mt-ja-en", tmp_path, _CpuTorch()
            )


def test_concurrent_threads_convert_legacy_checkpoint_once(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    payload = b"\x80\x02legacy-pickle"
    _write_opus_dir(tmp_path, payload)
    _pin_assets(
        monkeypatch,
        {
            "pytorch_model.bin": {
                "sha256": hashlib.sha256(payload).hexdigest(),
                "size": len(payload),
            }
        },
    )
    barrier = threading.Barrier(4, timeout=10.0)
    count_lock = threading.Lock()
    reads = 0
    saves = 0

    def _read(
        _torch: object,
        path: Path,
        *,
        weights_only: bool,
        data: bytes | None = None,
    ) -> dict[str, str]:
        nonlocal reads
        with count_lock:
            reads += 1
        assert data == payload
        return {"w": path.name}

    def _save(path: Path, _tensors: object) -> None:
        nonlocal saves
        with count_lock:
            saves += 1
        path.write_bytes(b"safetensors")

    monkeypatch.setattr(local_transformers_module, "_read_state_dict", _read)
    monkeypatch.setattr(local_transformers_module, "_save_tensor_file", _save)

    def _run(_index: int) -> bool:
        barrier.wait()
        return local_transformers_module._materialize_legacy_torch_weights(
            "opus-mt-ja-en", tmp_path, _CpuTorch()
        )

    with ThreadPoolExecutor(max_workers=4) as executor:
        results = list(executor.map(_run, range(4)))

    assert results == [True, True, True, True]
    assert reads == 1
    assert saves == 1
    assert list(tmp_path.glob("*.partial")) == []
    assert (tmp_path / "model.safetensors").read_bytes() == b"safetensors"
    assert (tmp_path / "koma-legacy-weights.json").is_file()


def test_concurrent_processes_convert_legacy_checkpoint(tmp_path: Path) -> None:
    torch = pytest.importorskip("torch")
    safetensors_torch = pytest.importorskip("safetensors.torch")
    weight = torch.arange(12, dtype=torch.float32).reshape(3, 4)
    bin_path = tmp_path / "pytorch_model.bin"
    torch.save(
        {"model.shared.weight": weight, "lm_head.weight": weight},
        bin_path,
        _use_new_zipfile_serialization=False,
    )
    sha256 = hashlib.sha256(bin_path.read_bytes()).hexdigest()
    size = bin_path.stat().st_size
    go_flag = tmp_path / "go.flag"
    reads_log = tmp_path / "reads.log"
    worker = (
        "import sys, time, torch\n"
        "from pathlib import Path\n"
        f"sys.path.insert(0, {str(MINI_BACKEND_DIR)!r})\n"
        "from models.translation import local_transformers as mod\n"
        f"root = Path({str(tmp_path)!r})\n"
        f"go_flag = Path({str(go_flag)!r})\n"
        f"reads_log = Path({str(reads_log)!r})\n"
        "ready = root / f'ready-{sys.argv[1]}'\n"
        "ready.write_text('1', encoding='utf-8')\n"
        "deadline = time.monotonic() + 30.0\n"
        "while not go_flag.exists():\n"
        "    if time.monotonic() > deadline:\n"
        "        raise TimeoutError('go flag timed out')\n"
        "    time.sleep(0.01)\n"
        f"mod.manifest_assets_by_path = lambda _k: {{'pytorch_model.bin': {{'sha256': {sha256!r}, 'size': {size}}}}}\n"
        "orig_read = mod._read_state_dict\n"
        "def _counting_read(*args, **kwargs):\n"
        "    with reads_log.open('a', encoding='utf-8') as h:\n"
        "        h.write(sys.argv[1] + '\\n')\n"
        "    return orig_read(*args, **kwargs)\n"
        "mod._read_state_dict = _counting_read\n"
        "assert mod._materialize_legacy_torch_weights('opus-mt-ja-en', root, torch) is True\n"
    )
    procs = [
        subprocess.Popen(
            [sys.executable, "-c", worker, str(idx)],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        for idx in range(2)
    ]
    try:
        deadline = time.monotonic() + 30.0
        while not all((tmp_path / f"ready-{idx}").exists() for idx in range(2)):
            if time.monotonic() > deadline:
                raise TimeoutError("workers did not become ready")
            time.sleep(0.02)
        go_flag.write_text("go", encoding="utf-8")
        outputs = [(proc.communicate(timeout=45), proc.returncode) for proc in procs]
    finally:
        for proc in procs:
            if proc.poll() is None:
                proc.kill()
                proc.communicate(timeout=5)
    for (stdout, stderr), code in outputs:
        assert code == 0, f"stdout={stdout}\nstderr={stderr}"
    assert len(reads_log.read_text(encoding="utf-8").splitlines()) == 1
    loaded = safetensors_torch.load_file(tmp_path / "model.safetensors")
    assert torch.equal(loaded["model.shared.weight"], weight)
    assert torch.equal(loaded["lm_head.weight"], weight)
    assert list(tmp_path.glob("*.partial")) == []


def test_tampered_legacy_checkpoint_after_conversion_fails_closed(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    payload = b"\x80\x02valid-pickle"
    _write_opus_dir(tmp_path, payload)
    _pin_assets(
        monkeypatch,
        {
            "pytorch_model.bin": {
                "sha256": hashlib.sha256(payload).hexdigest(),
                "size": len(payload),
            }
        },
    )
    monkeypatch.setattr(
        local_transformers_module,
        "_read_state_dict",
        lambda _t, p, *, weights_only, data=None: {"w": p.name},
    )
    monkeypatch.setattr(
        local_transformers_module,
        "_save_tensor_file",
        lambda path, _tensors: path.write_bytes(b"safetensors"),
    )
    assert (
        local_transformers_module._materialize_legacy_torch_weights(
            "opus-mt-ja-en", tmp_path, _CpuTorch()
        )
        is True
    )
    (tmp_path / "pytorch_model.bin").write_bytes(b"\x80\x02OTHER-pickle")
    _forbid_checkpoint_read(monkeypatch)

    with pytest.raises(LocalModelError, match="pinned sha256"):
        local_transformers_module._materialize_legacy_torch_weights(
            "opus-mt-ja-en", tmp_path, _CpuTorch()
        )


def test_oversized_legacy_checkpoint_is_not_unpickled(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    payload = b"\x80\x02legacy-pickle-too-big"
    _write_opus_dir(tmp_path, payload)
    _pin_assets(
        monkeypatch,
        {
            "pytorch_model.bin": {
                "sha256": hashlib.sha256(payload[:8]).hexdigest(),
                "size": 8,
            }
        },
    )
    _forbid_checkpoint_read(monkeypatch)
    _prepare_runtime(monkeypatch)

    with pytest.raises(LocalModelError, match="pinned size"):
        OpusMtTranslator(model_key="opus-mt-ja-en", model_dir=tmp_path)._ensure_runtime()


@pytest.mark.parametrize(
    "bad_name",
    [
        "",
        "../x.bin",
        "sub/x.bin",
        "sub\\x.bin",
        "foo:bar.bin",
        "C:foo.bin",
        "x.bin ",
        "x.bin.",
        "x\x00.bin",
        "CON.bin",
    ],
)
def test_unsafe_checkpoint_names_are_rejected(bad_name: str) -> None:
    with pytest.raises(LocalModelError, match="Unsafe checkpoint name"):
        local_transformers_module._checkpoint_filename(bad_name)


def test_sharded_zip_replacement_and_tampered_index_preserve_config(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    first = tmp_path / "pytorch_model-00001-of-00002.bin"
    second = tmp_path / "pytorch_model-00002-of-00002.bin"
    config = tmp_path / "config.json"
    config.write_text('{"keep": true}\n', encoding="utf-8")
    first.write_bytes(b"\x80\x02one")
    second.write_bytes(b"\x80\x02two")
    (tmp_path / "pytorch_model.bin.index.json").write_text(
        json.dumps({"weight_map": {"a": first.name, "b": second.name}}),
        encoding="utf-8",
    )
    _pin_assets(
        monkeypatch,
        {
            first.name: {"sha256": hashlib.sha256(first.read_bytes()).hexdigest(), "size": first.stat().st_size},
            second.name: {"sha256": hashlib.sha256(second.read_bytes()).hexdigest(), "size": second.stat().st_size},
        },
    )
    monkeypatch.setattr(
        local_transformers_module,
        "_read_state_dict",
        lambda _t, p, *, weights_only, data=None: {"w": p.name},
    )
    monkeypatch.setattr(
        local_transformers_module,
        "_save_tensor_file",
        lambda path, _tensors: path.write_bytes(b"ok"),
    )
    assert (
        local_transformers_module._materialize_legacy_torch_weights(
            "nllb-200-3.3b", tmp_path, _CpuTorch()
        )
        is True
    )
    (tmp_path / "model.safetensors.index.json").write_text(
        json.dumps({"weight_map": {"a": "model-00001-of-00002.safetensors", "b": "model-00002-of-00002.safetensors", "c": "config.json"}}),
        encoding="utf-8",
    )
    for target in (first, second):
        with zipfile.ZipFile(target, "w") as archive:
            archive.writestr("stub", b"zip")

    assert (
        local_transformers_module._materialize_legacy_torch_weights(
            "nllb-200-3.3b", tmp_path, _CpuTorch()
        )
        is False
    )
    assert config.read_text(encoding="utf-8") == '{"keep": true}\n'
    assert not (tmp_path / "model-00001-of-00002.safetensors").exists()
    assert not (tmp_path / "model-00002-of-00002.safetensors").exists()
    assert not (tmp_path / "model.safetensors.index.json").exists()
    assert not (tmp_path / "koma-legacy-weights.json").exists()


def test_corrupt_safetensors_index_with_invalid_utf8_still_cleans_shards(tmp_path: Path) -> None:
    shard = tmp_path / "model-00001-of-00001.safetensors"
    shard.write_bytes(b"old")
    (tmp_path / "pytorch_model.bin.index.json").write_text(
        json.dumps({"weight_map": {"a": "pytorch_model-00001-of-00001.bin"}}),
        encoding="utf-8",
    )
    (tmp_path / "model.safetensors.index.json").write_bytes(b"\xff\xfe")
    (tmp_path / "koma-legacy-weights.json").write_text("{}\n", encoding="utf-8")

    local_transformers_module._remove_generated_artifacts(tmp_path)

    assert not shard.exists()
    assert not (tmp_path / "model.safetensors.index.json").exists()
    assert not (tmp_path / "koma-legacy-weights.json").exists()


def test_no_stamp_preserves_existing_safetensors_on_zip_checkpoint(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    with zipfile.ZipFile(tmp_path / "weights.zip", "w") as archive:
        archive.writestr("stub", b"zip-weights")
    _write_opus_dir(tmp_path, (tmp_path / "weights.zip").read_bytes())
    (tmp_path / "model.safetensors").write_bytes(b"existing")
    _forbid_checkpoint_read(monkeypatch)
    _tokenizer_factory, model_factory = _prepare_runtime(monkeypatch)

    OpusMtTranslator(model_key="opus-mt-ja-en", model_dir=tmp_path)._ensure_runtime()

    assert (tmp_path / "model.safetensors").read_bytes() == b"existing"
    assert model_factory.calls == [(str(tmp_path), {"use_safetensors": False})]


def test_orphan_safetensors_index_on_zip_checkpoint_forces_torch_loader(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    with zipfile.ZipFile(tmp_path / "weights.zip", "w") as archive:
        archive.writestr("stub", b"zip-weights")
    _write_opus_dir(tmp_path, (tmp_path / "weights.zip").read_bytes())
    (tmp_path / "model.safetensors.index.json").write_text("{}\n", encoding="utf-8")
    _forbid_checkpoint_read(monkeypatch)
    _tokenizer_factory, model_factory = _prepare_runtime(monkeypatch)

    OpusMtTranslator(model_key="opus-mt-ja-en", model_dir=tmp_path)._ensure_runtime()

    assert model_factory.calls == [(str(tmp_path), {"use_safetensors": False})]


def test_duplicate_safetensors_target_is_rejected_before_cleanup(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    first = tmp_path / "foo.bin"
    second = tmp_path / "foo.pt"
    first.write_bytes(b"\x80\x02one")
    second.write_bytes(b"\x80\x02two")
    (tmp_path / "pytorch_model.bin.index.json").write_text(
        json.dumps({"weight_map": {"a": first.name, "b": second.name}}),
        encoding="utf-8",
    )
    (tmp_path / "model.safetensors").write_bytes(b"keep-me")
    (tmp_path / "koma-legacy-weights.json").write_text("{}\n", encoding="utf-8")
    _pin_assets(
        monkeypatch,
        {
            first.name: {"sha256": hashlib.sha256(first.read_bytes()).hexdigest(), "size": first.stat().st_size},
            second.name: {"sha256": hashlib.sha256(second.read_bytes()).hexdigest(), "size": second.stat().st_size},
        },
    )
    _forbid_checkpoint_read(monkeypatch)

    with pytest.raises(LocalModelError, match="same safetensors file"):
        local_transformers_module._materialize_legacy_torch_weights(
            "nllb-200-3.3b", tmp_path, _CpuTorch()
        )

    assert (tmp_path / "model.safetensors").read_bytes() == b"keep-me"
    assert (tmp_path / "koma-legacy-weights.json").is_file()


def test_real_manifest_opus_pins_are_valid() -> None:
    for model_key in ("opus-mt-ja-en", "opus-mt-zh-en"):
        pinned = local_transformers_module._pinned_asset(model_key, "pytorch_model.bin")
        assert pinned is not None
        size, digest = pinned
        assert size > 0
        assert len(digest) == 64
