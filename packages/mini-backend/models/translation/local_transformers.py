"""Local translation through HuggingFace transformers (Marian OPUS-MT and NLLB).

torch/transformers are imported lazily so the module itself stays importable in
the default test suite and in installations without the heavy runtime.
"""

from __future__ import annotations

import hashlib
import io
import json
import logging
import os
import tempfile
import zipfile
from pathlib import Path
from typing import Protocol, cast

from core.cancellation import get_current_cancel_event, raise_if_cancelled
from models.translation.base_translator import (
    TranslationRequest,
    TranslationTextResult,
)
from models.manifests import manifest_asset_is_valid, manifest_assets_by_path
from models.translation.errors import LocalModelError, UnsupportedLanguagePairError
from models.translation.local_base import LocalTranslatorBase, normalize_output_whitespace

MAX_NEW_TOKENS = 256
_DEVICE = "cpu"
_BIN_WEIGHTS_NAME = "pytorch_model.bin"
_BIN_INDEX_NAME = "pytorch_model.bin.index.json"
_SAFE_WEIGHTS_NAME = "model.safetensors"
_SAFE_WEIGHTS_INDEX_NAME = "model.safetensors.index.json"
_LEGACY_SOURCE_STAMP = "koma-legacy-weights.json"

logger = logging.getLogger(__name__)


class _Storage(Protocol):
    def data_ptr(self) -> int: ...


class _CpuTensor(Protocol):
    def detach(self) -> _CpuTensor: ...
    def cpu(self) -> _CpuTensor: ...
    def clone(self) -> _CpuTensor: ...
    def contiguous(self) -> _CpuTensor: ...
    def untyped_storage(self) -> _Storage: ...


class _TorchRuntime(Protocol):
    def device(self, name: str) -> object: ...
    def load(self, path: str, *, map_location: str, weights_only: bool) -> object: ...
    def is_tensor(self, value: object) -> bool: ...


class _TokenBatch(Protocol):
    def __getitem__(self, key: str) -> object: ...


class _TokenizerFactory(Protocol):
    def from_pretrained(self, pretrained_model_name_or_path: str) -> object: ...


class _ModelFactory(Protocol):
    def from_pretrained(
        self, pretrained_model_name_or_path: str, **kwargs: object
    ) -> object: ...


class _TransformersTokenizer(Protocol):
    def __call__(self, text: str, *, return_tensors: str) -> _TokenBatch: ...
    def batch_decode(
        self, sequences: object, *, skip_special_tokens: bool
    ) -> list[str]: ...


class _NllbTokenizer(_TransformersTokenizer, Protocol):
    src_lang: str
    def convert_tokens_to_ids(self, token: str) -> int: ...


class _TransformersModel(Protocol):
    def to(self, device: object) -> _TransformersModel: ...
    def float(self) -> _TransformersModel: ...
    def eval(self) -> _TransformersModel: ...
    def generate(
        self,
        *,
        input_ids: object,
        attention_mask: object,
        forced_bos_token_id: int | None,
        max_new_tokens: int,
        do_sample: bool,
    ) -> object: ...


def _import_torch() -> _TorchRuntime:
    try:
        import torch  # pyright: ignore[reportMissingImports]
    except ImportError as exc:
        raise LocalModelError(
            "Local translation dependency 'torch' is not installed."
        ) from exc
    return torch


def _import_transformers_classes() -> tuple[_TokenizerFactory, _ModelFactory]:
    try:
        from transformers import (  # pyright: ignore[reportMissingImports, reportMissingTypeStubs]
            AutoModelForSeq2SeqLM,
            AutoTokenizer,
        )
    except ImportError as exc:
        raise LocalModelError(
            "Local translation dependency 'transformers' is not installed."
        ) from exc
    return (
        cast(_TokenizerFactory, AutoTokenizer),
        cast(_ModelFactory, AutoModelForSeq2SeqLM),
    )


def canonical_language(value: str) -> str:
    return value.strip().lower().replace("_", "-")


def _sha256_file(path: Path) -> str:
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def _is_legacy_torch_checkpoint(path: Path) -> bool:
    """True for pre-1.6 pickles. ``weights_only=True`` only accepts zip archives."""
    return path.is_file() and not zipfile.is_zipfile(path)


def _checkpoint_filename(name: str) -> str:
    if not name or name != Path(name).name or ".." in name:
        raise LocalModelError(f"Unsafe checkpoint name {name!r}.")
    return name


def _safetensors_name(bin_name: str) -> str:
    if bin_name == _BIN_WEIGHTS_NAME:
        return _SAFE_WEIGHTS_NAME
    prefix = "pytorch_model-"
    if bin_name.startswith(prefix) and bin_name.endswith(".bin"):
        stem = bin_name[len(prefix) : -len(".bin")]
        return f"model-{stem}.safetensors"
    return f"{Path(bin_name).stem}.safetensors"


def _indexed_checkpoints(model_dir: Path) -> tuple[list[Path], dict[str, object] | None]:
    index_path = model_dir / _BIN_INDEX_NAME
    if not index_path.is_file():
        single = model_dir / _BIN_WEIGHTS_NAME
        return ([single] if single.is_file() else []), None
    try:
        payload: object = json.loads(index_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise LocalModelError(f"Could not read {_BIN_INDEX_NAME}: {exc}") from exc
    if not isinstance(payload, dict):
        raise LocalModelError(f"{_BIN_INDEX_NAME} is not a JSON object.")
    weight_map = payload.get("weight_map")
    if not isinstance(weight_map, dict) or not weight_map:
        raise LocalModelError(f"{_BIN_INDEX_NAME} has no weight_map.")
    names: list[str] = []
    for key, name in weight_map.items():
        if not isinstance(key, str) or not isinstance(name, str):
            raise LocalModelError(f"{_BIN_INDEX_NAME} weight_map is malformed.")
        names.append(_checkpoint_filename(name))
    unique = sorted(set(names))
    return [model_dir / name for name in unique], payload


def _pinned_asset(model_key: str, relative_path: str) -> dict[str, object] | None:
    asset = manifest_assets_by_path(model_key).get(relative_path)
    if not isinstance(asset, dict) or not manifest_asset_is_valid(asset):
        return None
    return asset


def _trusted_legacy_bytes(
    model_key: str, paths: list[Path], model_dir: Path
) -> dict[Path, bytes]:
    """Read each legacy file once, bounded by the pinned size.

    The returned buffer is the only input passed to ``torch.load``. Hashing a
    path and then opening it again would let a writer swap the pickle after the
    check.
    """
    verified: dict[Path, bytes] = {}
    for path in paths:
        relative = path.relative_to(model_dir).as_posix()
        asset = _pinned_asset(model_key, relative)
        if asset is None:
            raise LocalModelError(
                f"{model_key} checkpoint {relative} is a legacy PyTorch pickle "
                "(saved before PyTorch 1.6, not a zip archive). Refusing to unpickle "
                "it without a pinned sha256 in the model asset manifest."
            )
        expected_size = int(asset["size"])
        with path.open("rb") as handle:
            data = handle.read(expected_size + 1)
        if len(data) != expected_size:
            raise LocalModelError(
                f"{model_key} checkpoint {relative} does not match the pinned size. "
                "Refusing to unpickle a legacy weight file."
            )
        digest = hashlib.sha256(data).hexdigest()
        if digest != str(asset["sha256"]).lower():
            raise LocalModelError(
                f"{model_key} checkpoint {relative} does not match the pinned "
                "sha256. Refusing to unpickle a legacy weight file."
            )
        verified[path] = data
    return verified


def _stamp_path(model_dir: Path) -> Path:
    return model_dir / _LEGACY_SOURCE_STAMP


def _load_stamp(model_dir: Path) -> dict[str, object] | None:
    try:
        payload: object = json.loads(_stamp_path(model_dir).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    return payload if isinstance(payload, dict) else None


def _source_stamp(
    model_dir: Path,
    bins: list[Path],
    legacy: list[Path],
    verified: dict[Path, bytes],
    *,
    sharded: bool,
) -> dict[str, object]:
    legacy_paths = set(legacy)
    digests = {
        path.relative_to(model_dir).as_posix(): hashlib.sha256(verified[path]).hexdigest()
        for path in legacy
    }
    zip_sizes = {
        path.relative_to(model_dir).as_posix(): path.stat().st_size
        for path in bins
        if path not in legacy_paths
    }
    index_sha = _sha256_file(model_dir / _BIN_INDEX_NAME) if sharded else ""
    return {"sha256": digests, "zip_sizes": zip_sizes, "index_sha256": index_sha}


def _stamp_matches(model_dir: Path, expected: dict[str, object]) -> bool:
    saved = _load_stamp(model_dir)
    if saved is None:
        return False
    return (
        saved.get("sha256") == expected["sha256"]
        and saved.get("zip_sizes") == expected["zip_sizes"]
        and saved.get("index_sha256") == expected["index_sha256"]
    )


def _artifacts_ready(model_dir: Path, bins: list[Path], sharded: bool) -> bool:
    if not sharded:
        return (model_dir / _SAFE_WEIGHTS_NAME).is_file()
    if not (model_dir / _SAFE_WEIGHTS_INDEX_NAME).is_file():
        return False
    return all((model_dir / _safetensors_name(path.name)).is_file() for path in bins)


def _write_bytes_atomically(path: Path, payload: bytes) -> None:
    """Write through a private descriptor, then replace the destination.

    A predictable ``*.partial`` name can be planted as a symlink, and two
    conversions of the same model would share it. ``mkstemp`` creates an
    exclusive file; the bytes are written to that descriptor.
    """
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".partial", dir=path.parent)
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(payload)
        os.replace(tmp_path, path)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise


def _write_text_atomically(path: Path, text: str) -> None:
    try:
        _write_bytes_atomically(path, text.encode("utf-8"))
    except LocalModelError:
        raise
    except Exception as exc:
        raise LocalModelError(f"Could not write {path.name}: {exc}") from exc


def _remove_generated_artifacts(model_dir: Path) -> None:
    """Drop a safetensors rewrite this loader created. Leave other files alone."""
    if not _stamp_path(model_dir).is_file():
        return
    index = model_dir / _SAFE_WEIGHTS_INDEX_NAME
    if index.is_file():
        try:
            payload: object = json.loads(index.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            payload = None
        weight_map = payload.get("weight_map") if isinstance(payload, dict) else None
        if isinstance(weight_map, dict):
            for name in weight_map.values():
                if not isinstance(name, str):
                    continue
                try:
                    filename = _checkpoint_filename(name)
                except LocalModelError:
                    continue
                (model_dir / filename).unlink(missing_ok=True)
        index.unlink(missing_ok=True)
    (model_dir / _SAFE_WEIGHTS_NAME).unlink(missing_ok=True)
    _stamp_path(model_dir).unlink(missing_ok=True)


def _storage_nbytes(storage: object) -> int:
    nbytes = getattr(storage, "nbytes")
    return int(nbytes() if callable(nbytes) else nbytes)


def _tensors_for_safetensors(
    torch_mod: _TorchRuntime, payload: object, filename: str
) -> dict[str, _CpuTensor]:
    if isinstance(payload, dict):
        nested = payload.get("state_dict")
        if isinstance(nested, dict):
            payload = nested
    if not isinstance(payload, dict):
        raise LocalModelError(f"Checkpoint {filename} is not a state dict.")
    seen: set[int] = set()
    tensors: dict[str, _CpuTensor] = {}
    for key, value in payload.items():
        if not torch_mod.is_tensor(value):
            continue
        tensor = cast(_CpuTensor, value).detach().cpu()
        storage = tensor.untyped_storage()
        pointer = int(storage.data_ptr())
        if _storage_nbytes(storage) > 0 and pointer in seen:
            tensor = tensor.clone()
        else:
            seen.add(pointer)
        tensors[str(key)] = tensor.contiguous()
    return tensors


def _read_state_dict(
    torch_mod: _TorchRuntime,
    path: Path,
    *,
    weights_only: bool,
    data: bytes | None = None,
) -> dict[str, _CpuTensor]:
    source: object = io.BytesIO(data) if data is not None else str(path)
    try:
        payload = torch_mod.load(source, map_location="cpu", weights_only=weights_only)
    except Exception as exc:
        raise LocalModelError(f"Could not read checkpoint {path.name}: {exc}") from exc
    tensors = _tensors_for_safetensors(torch_mod, payload, path.name)
    if not tensors:
        raise LocalModelError(f"Checkpoint {path.name} did not contain any tensors.")
    return tensors


def _save_tensor_file(path: Path, tensors: dict[str, _CpuTensor]) -> None:
    try:
        from safetensors.torch import save  # pyright: ignore[reportMissingImports]
    except ImportError as exc:
        raise LocalModelError(
            "Local translation dependency 'safetensors' is not installed."
        ) from exc
    try:
        payload = save(tensors)  # type: ignore[arg-type]
    except Exception as exc:
        raise LocalModelError(f"Could not encode {path.name}: {exc}") from exc
    try:
        _write_bytes_atomically(path, payload)
    except LocalModelError:
        raise
    except Exception as exc:
        raise LocalModelError(f"Could not write {path.name}: {exc}") from exc


def _materialize_legacy_torch_weights(
    model_key: str, model_dir: Path, torch_mod: _TorchRuntime
) -> bool:
    """Rewrite pre-1.6 pickle checkpoints to safetensors before transformers loads them.

    Returns whether the caller should load ``model.safetensors``. PyTorch 2.6
    defaults ``weights_only=True``, and PyTorch 2.16 rejects that mode for
    checkpoints that are not zip archives. Helsinki-NLP OPUS-MT publishes only
    pickle-protocol-2 ``pytorch_model.bin`` files. ``weights_only=False`` can run
    pickle opcodes, so it is used only on the byte buffer whose size and sha256
    match the model asset manifest. Zip checkpoints such as NLLB stay on the
    safe loader. A previous rewrite is deleted when those inputs change.
    """
    bins, index_payload = _indexed_checkpoints(model_dir)
    if not bins:
        return False
    missing = [path.name for path in bins if not path.is_file()]
    if missing:
        raise LocalModelError(
            f"{model_key} checkpoint is missing {', '.join(missing)}."
        )
    legacy = [path for path in bins if _is_legacy_torch_checkpoint(path)]
    if not legacy:
        _remove_generated_artifacts(model_dir)
        return False
    sharded = index_payload is not None
    verified = _trusted_legacy_bytes(model_key, legacy, model_dir)
    stamp = _source_stamp(model_dir, bins, legacy, verified, sharded=sharded)
    if _artifacts_ready(model_dir, bins, sharded) and _stamp_matches(model_dir, stamp):
        return True
    _remove_generated_artifacts(model_dir)
    if not sharded:
        _save_tensor_file(
            model_dir / _SAFE_WEIGHTS_NAME,
            _read_state_dict(torch_mod, bins[0], weights_only=False, data=verified[bins[0]]),
        )
    else:
        assert index_payload is not None
        weight_map = index_payload.get("weight_map")
        if not isinstance(weight_map, dict):
            raise LocalModelError(f"{_BIN_INDEX_NAME} has no weight_map.")
        safe_map: dict[str, str] = {}
        for key, name in weight_map.items():
            if not isinstance(key, str) or not isinstance(name, str):
                raise LocalModelError(f"{_BIN_INDEX_NAME} weight_map is malformed.")
            safe_map[key] = _safetensors_name(_checkpoint_filename(name))
        for bin_path in bins:
            payload = verified.get(bin_path)
            _save_tensor_file(
                model_dir / _safetensors_name(bin_path.name),
                _read_state_dict(
                    torch_mod,
                    bin_path,
                    weights_only=payload is None,
                    data=payload,
                ),
            )
        metadata = index_payload.get("metadata")
        body: dict[str, object] = {"weight_map": safe_map}
        if isinstance(metadata, dict):
            body["metadata"] = metadata
        _write_text_atomically(
            model_dir / _SAFE_WEIGHTS_INDEX_NAME,
            json.dumps(body) + "\n",
        )
    _write_text_atomically(_stamp_path(model_dir), json.dumps(stamp) + "\n")
    logger.info(
        "Rewrote legacy PyTorch checkpoint for %s to safetensors after the pinned sha256 check",
        model_key,
    )
    return True


class LocalTransformersTranslator(LocalTranslatorBase):
    """Seq2seq inference shared by the Marian and NLLB adapters."""

    required_files: tuple[str, ...] = ()

    def __init__(self, *, key: str, model_dir: str | Path | None = None) -> None:
        super().__init__(key=key, model_dir=model_dir)
        self.key = key
        self._tokenizer: _TransformersTokenizer | None = None
        self._model: _TransformersModel | None = None

    def _required_files(self) -> tuple[str, ...]:
        return self.required_files

    def _ensure_runtime(self) -> None:
        if self._tokenizer is not None and self._model is not None:
            return

        torch = _import_torch()
        tokenizer_factory, model_factory = _import_transformers_classes()

        missing = [
            name for name in self._required_files() if not (self.model_dir / name).is_file()
        ]
        if missing:
            raise LocalModelError(
                f"{self.key} runtime is incomplete at {self.model_dir}: "
                f"missing {', '.join(missing)}"
            )

        load_kwargs: dict[str, object] = {}
        if _materialize_legacy_torch_weights(self.key, self.model_dir, torch):
            # The rewrite matches the current checkpoint. Do not fall back to the pickle.
            load_kwargs["use_safetensors"] = True

        tokenizer = cast(
            _TransformersTokenizer,
            tokenizer_factory.from_pretrained(str(self.model_dir)),
        )
        model = cast(
            _TransformersModel,
            model_factory.from_pretrained(str(self.model_dir), **load_kwargs),
        )
        self._model = model.to(torch.device(_DEVICE)).float().eval()
        self._tokenizer = tokenizer

    def _require_runtime(self) -> tuple[_TransformersTokenizer, _TransformersModel]:
        if self._tokenizer is None or self._model is None:
            raise LocalModelError(f"{self.key} runtime is not loaded.")
        return self._tokenizer, self._model

    def _generate(
        self,
        tokenizer: _TransformersTokenizer,
        model: _TransformersModel,
        text: str,
        *,
        forced_bos_token_id: int | None,
    ) -> str:
        cancel_event = get_current_cancel_event()
        raise_if_cancelled(cancel_event)
        encoded = tokenizer(text, return_tensors="pt")
        generate_kwargs: dict[str, object] = {
            "input_ids": encoded["input_ids"],
            "attention_mask": encoded["attention_mask"],
            "forced_bos_token_id": forced_bos_token_id,
            "max_new_tokens": MAX_NEW_TOKENS,
            "do_sample": False,
            "repetition_penalty": 1.2,
            "no_repeat_ngram_size": 3,
        }
        if cancel_event is not None:
            try:
                from transformers import StoppingCriteria, StoppingCriteriaList

                class _CancelStoppingCriteria(StoppingCriteria):
                    def __call__(self, input_ids: object, scores: object, **kwargs: object) -> bool:
                        return cancel_event.is_set()

                generate_kwargs["stopping_criteria"] = StoppingCriteriaList(
                    [_CancelStoppingCriteria()]
                )
            except ImportError:
                pass
        try:
            output = model.generate(**generate_kwargs)  # type: ignore[arg-type]
        except TypeError:
            generate_kwargs.pop("repetition_penalty", None)
            generate_kwargs.pop("no_repeat_ngram_size", None)
            output = model.generate(**generate_kwargs)  # type: ignore[arg-type]
        raise_if_cancelled(cancel_event)
        decoded = tokenizer.batch_decode(output, skip_special_tokens=True)
        return normalize_output_whitespace(decoded[0]) if decoded else ""

    def _results_in_order(
        self, request: TranslationRequest, translations: list[str]
    ) -> list[TranslationTextResult]:
        """One result per input region; blank regions never reach the model."""
        pending = iter(translations)
        return [
            self._result(region, next(pending) if region.text.strip() else "")
            for region in request.regions
        ]


_OPUS_SOURCE_LANGUAGES: dict[str, frozenset[str]] = {
    "opus-mt-ja-en": frozenset({"ja"}),
    "opus-mt-zh-en": frozenset({"zh", "zh-cn", "zh-tw"}),
}

_OPUS_REQUIRED_FILES: tuple[str, ...] = (
    "config.json",
    "generation_config.json",
    "pytorch_model.bin",
    "source.spm",
    "target.spm",
    "tokenizer_config.json",
    "vocab.json",
)


class OpusMtTranslator(LocalTransformersTranslator):
    """Helsinki-NLP Marian model with a fixed source->English direction."""

    required_files = _OPUS_REQUIRED_FILES

    def __init__(self, model_key: str, model_dir: str | Path | None = None) -> None:
        source_languages = _OPUS_SOURCE_LANGUAGES.get(model_key)
        if source_languages is None:
            raise LocalModelError(f"Unknown OPUS-MT model: {model_key}")
        super().__init__(key=model_key, model_dir=model_dir)
        self.name = f"OPUS-MT {model_key.removeprefix('opus-mt-').replace('-', '→').upper()}"
        self._source_languages = source_languages

    def _validate_language_pair(self, request: TranslationRequest) -> None:
        if (
            canonical_language(request.source_language) not in self._source_languages
            or canonical_language(request.target_language) != "en"
        ):
            raise UnsupportedLanguagePairError(
                self.key, request.source_language, request.target_language
            )

    def _infer(self, request: TranslationRequest) -> list[TranslationTextResult]:
        tokenizer, model = self._require_runtime()
        translations = [
            self._generate(
                tokenizer, model, region.text.strip(), forced_bos_token_id=None
            )
            for region in request.non_empty_regions()
        ]
        return self._results_in_order(request, translations)


_NLLB_LANGUAGE_CODES: dict[str, str] = {
    "en": "eng_Latn",
    "pt": "por_Latn",
    "pt-br": "por_Latn",
    "ja": "jpn_Jpan",
    "zh": "zho_Hans",
    "zh-cn": "zho_Hans",
    "zh-tw": "zho_Hant",
    "ko": "kor_Hang",
    "fr": "fra_Latn",
    "de": "deu_Latn",
    "es": "spa_Latn",
    "it": "ita_Latn",
    "ru": "rus_Cyrl",
    "tr": "tur_Latn",
    "pl": "pol_Latn",
    "vi": "vie_Latn",
    "id": "ind_Latn",
    "hu": "hun_Latn",
    "fi": "fin_Latn",
    "ar": "arb_Arab",
    "fa": "pes_Arab",
    "th": "tha_Thai",
    "nl": "nld_Latn",
}


class Nllb200Translator(LocalTransformersTranslator):
    key = "nllb-200-3.3b"
    name = "NLLB-200 3.3B"
    required_files: tuple[str, ...] = (
        "config.json",
        "generation_config.json",
        "pytorch_model.bin.index.json",
        "sentencepiece.bpe.model",
        "special_tokens_map.json",
        "tokenizer.json",
        "tokenizer_config.json",
    )

    def __init__(self, model_dir: str | Path | None = None) -> None:
        super().__init__(key=self.key, model_dir=model_dir)

    def _required_files(self) -> tuple[str, ...]:
        """The sharded checkpoint's shard names come from its index.json."""
        files = super()._required_files()
        index_path = self.model_dir / "pytorch_model.bin.index.json"
        try:
            payload: object = json.loads(index_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return files
        if not isinstance(payload, dict):
            return files
        weight_map = payload.get("weight_map")
        if not isinstance(weight_map, dict):
            return files
        shards = tuple(
            sorted({path for path in weight_map.values() if isinstance(path, str)})
        )
        return (*files, *shards)

    def _validate_language_pair(self, request: TranslationRequest) -> None:
        if (
            canonical_language(request.source_language) not in _NLLB_LANGUAGE_CODES
            or canonical_language(request.target_language) not in _NLLB_LANGUAGE_CODES
        ):
            raise UnsupportedLanguagePairError(
                self.key, request.source_language, request.target_language
            )

    def _nllb_code(self, language: str, request: TranslationRequest) -> str:
        code = _NLLB_LANGUAGE_CODES.get(canonical_language(language))
        if code is None:
            raise UnsupportedLanguagePairError(
                self.key, request.source_language, request.target_language
            )
        return code

    def _infer(self, request: TranslationRequest) -> list[TranslationTextResult]:
        tokenizer, model = self._require_runtime()
        nllb_tokenizer = cast(_NllbTokenizer, tokenizer)
        nllb_tokenizer.src_lang = self._nllb_code(request.source_language, request)
        forced_bos_token_id = nllb_tokenizer.convert_tokens_to_ids(
            self._nllb_code(request.target_language, request)
        )
        translations = [
            self._generate(
                tokenizer,
                model,
                region.text.strip(),
                forced_bos_token_id=forced_bos_token_id,
            )
            for region in request.non_empty_regions()
        ]
        return self._results_in_order(request, translations)


class Nllb200Distilled13BTranslator(Nllb200Translator):
    """Single-file checkpoint, no index — the upstream repo ships one plain
    ``pytorch_model.bin`` instead of the 3.3B's shards plus index."""

    key = "nllb-200-1.3b"
    name = "NLLB-200 1.3B"
    required_files: tuple[str, ...] = (
        "config.json",
        "generation_config.json",
        "pytorch_model.bin",
        "sentencepiece.bpe.model",
        "special_tokens_map.json",
        "tokenizer.json",
        "tokenizer_config.json",
    )

    def _required_files(self) -> tuple[str, ...]:
        return self.required_files
