from __future__ import annotations

import hashlib
import inspect
import io
import json
import logging
import os
import shutil
import tempfile
import threading
import time
import zipfile
from collections.abc import Iterator
from contextlib import contextmanager, suppress
from pathlib import Path
from typing import Protocol, cast

from filelock import FileLock, Timeout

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
_LEGACY_LOCK_NAME = ".koma-legacy-weights.lock"
_LEGACY_LOCK_TIMEOUT_SECONDS = 120.0
_MAX_METADATA_JSON_BYTES = 16 * 1024 * 1024
_WINDOWS_RESERVED_NAMES = frozenset(
    {
        "CON",
        "PRN",
        "AUX",
        "NUL",
        *(f"COM{i}" for i in range(1, 10)),
        *(f"LPT{i}" for i in range(1, 10)),
    }
)
_DIR_LOCKS_GUARD = threading.Lock()
_DIR_LOCKS: dict[Path, threading.Lock] = {}
_FILELOCK_SUPPORTS_FALLBACK_TO_SOFT = (
    "fallback_to_soft" in inspect.signature(FileLock.__init__).parameters
)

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
    def device(self, name: str, /) -> object: ...
    def load(
        self,
        f: str | io.BytesIO,
        /,
        *,
        map_location: str,
        weights_only: bool,
    ) -> object: ...
    def is_tensor(self, obj: object, /) -> bool: ...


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
    if not path.is_file():
        return False
    try:
        with path.open("rb") as handle:
            prefix = handle.read(4)
    except OSError as exc:
        raise LocalModelError(f"Could not inspect checkpoint {path.name}: {exc}") from exc
    return not (prefix == b"PK\x03\x04" and zipfile.is_zipfile(path))


def _has_bin_artifact(model_dir: Path) -> bool:
    return (model_dir / _BIN_WEIGHTS_NAME).is_file() or (
        model_dir / _BIN_INDEX_NAME
    ).is_file()


def _has_safetensors_artifact(model_dir: Path) -> bool:
    return (model_dir / _SAFE_WEIGHTS_NAME).is_file() or (
        model_dir / _SAFE_WEIGHTS_INDEX_NAME
    ).is_file()


@contextmanager
def _legacy_conversion_lock(model_dir: Path) -> Iterator[None]:
    try:
        resolved = model_dir.resolve()
    except (OSError, RuntimeError) as exc:
        raise LocalModelError(f"Could not resolve model directory {model_dir}: {exc}") from exc
    deadline = time.monotonic() + _LEGACY_LOCK_TIMEOUT_SECONDS
    with _DIR_LOCKS_GUARD:
        thread_lock = _DIR_LOCKS.setdefault(resolved, threading.Lock())
    remaining = max(0.0, deadline - time.monotonic())
    if not thread_lock.acquire(timeout=remaining):
        raise LocalModelError(
            f"Timed out waiting for legacy checkpoint conversion lock at {model_dir}."
        )
    file_lock: FileLock | None = None
    try:
        remaining = max(0.0, deadline - time.monotonic())
        lock_path = resolved / _LEGACY_LOCK_NAME
        candidate_lock = (
            FileLock(
                lock_path,
                timeout=remaining,
                mode=0o600,
                fallback_to_soft=False,
            )
            if _FILELOCK_SUPPORTS_FALLBACK_TO_SOFT
            else FileLock(lock_path, timeout=remaining, mode=0o600)
        )
        try:
            candidate_lock.acquire()
        except Timeout as exc:
            raise LocalModelError(
                f"Timed out waiting for legacy checkpoint conversion lock at {model_dir}."
            ) from exc
        except OSError as exc:
            raise LocalModelError(
                f"Could not lock legacy checkpoint directory {model_dir}: {exc}"
            ) from exc
        file_lock = candidate_lock
        yield
    finally:
        if file_lock is not None:
            with suppress(OSError):
                file_lock.release()
        thread_lock.release()


def _checkpoint_filename(name: str) -> str:
    if (
        not name
        or name != Path(name).name
        or ".." in name
        or "/" in name
        or "\\" in name
        or ":" in name
        or "\x00" in name
        or name.rstrip(". ") != name
    ):
        raise LocalModelError(f"Unsafe checkpoint name {name!r}.")
    stem = name.split(".", 1)[0].upper()
    if stem in _WINDOWS_RESERVED_NAMES:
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


def _read_json_bytes_bounded(path: Path) -> bytes:
    if path.stat().st_size > _MAX_METADATA_JSON_BYTES:
        raise LocalModelError(f"{path.name} exceeds {_MAX_METADATA_JSON_BYTES} bytes.")
    with path.open("rb") as handle:
        data = handle.read(_MAX_METADATA_JSON_BYTES + 1)
    if len(data) > _MAX_METADATA_JSON_BYTES:
        raise LocalModelError(f"{path.name} exceeds {_MAX_METADATA_JSON_BYTES} bytes.")
    return data


def _indexed_checkpoints(
    model_dir: Path,
) -> tuple[list[Path], dict[str, object] | None, str]:
    index_path = model_dir / _BIN_INDEX_NAME
    if index_path.is_symlink():
        raise LocalModelError(f"Refusing symlink index {_BIN_INDEX_NAME}.")
    if not index_path.is_file():
        single = model_dir / _BIN_WEIGHTS_NAME
        if single.is_symlink():
            raise LocalModelError(f"Refusing symlink checkpoint {single.name}.")
        return ([single] if single.is_file() else []), None, ""
    try:
        raw = _read_json_bytes_bounded(index_path)
        payload: object = json.loads(raw.decode("utf-8"))
    except LocalModelError:
        raise
    except (OSError, ValueError) as exc:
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
    paths = [model_dir / name for name in unique]
    for path in paths:
        if path.is_symlink():
            raise LocalModelError(f"Refusing symlink checkpoint {path.name}.")
    return paths, payload, hashlib.sha256(raw).hexdigest()


def _pinned_asset(model_key: str, relative_path: str) -> tuple[int, str] | None:
    asset = manifest_assets_by_path(model_key).get(relative_path)
    if not isinstance(asset, dict) or not manifest_asset_is_valid(asset):
        return None
    raw_size = asset.get("size")
    raw_digest = asset.get("sha256")
    if (
        not isinstance(raw_size, int)
        or isinstance(raw_size, bool)
        or raw_size <= 0
        or not isinstance(raw_digest, str)
    ):
        return None
    return raw_size, raw_digest.lower()


def _trusted_legacy_digests(
    model_key: str, paths: list[Path], model_dir: Path
) -> dict[str, str]:
    digests: dict[str, str] = {}
    for path in paths:
        relative = path.relative_to(model_dir).as_posix()
        pinned = _pinned_asset(model_key, relative)
        if pinned is None:
            raise LocalModelError(
                f"{model_key} checkpoint {relative} is a legacy PyTorch pickle "
                "(saved before PyTorch 1.6, not a zip archive). Refusing to unpickle "
                "it without a pinned sha256 in the model asset manifest."
            )
        expected_size, expected_sha256 = pinned
        try:
            actual_size = path.stat().st_size
        except OSError as exc:
            raise LocalModelError(
                f"Could not inspect {model_key} checkpoint {relative}: {exc}"
            ) from exc
        if actual_size != expected_size:
            raise LocalModelError(
                f"{model_key} checkpoint {relative} does not match the pinned size. "
                "Refusing to unpickle a legacy weight file."
            )
        try:
            digest = _sha256_file(path)
        except OSError as exc:
            raise LocalModelError(
                f"Could not read {model_key} checkpoint {relative}: {exc}"
            ) from exc
        if digest != expected_sha256:
            raise LocalModelError(
                f"{model_key} checkpoint {relative} does not match the pinned "
                "sha256. Refusing to unpickle a legacy weight file."
            )
        digests[relative] = digest
    return digests


def _read_verified_legacy_bytes(
    model_key: str, path: Path, model_dir: Path
) -> bytes:
    relative = path.relative_to(model_dir).as_posix()
    pinned = _pinned_asset(model_key, relative)
    if pinned is None:
        raise LocalModelError(
            f"{model_key} checkpoint {relative} is a legacy PyTorch pickle "
            "(saved before PyTorch 1.6, not a zip archive). Refusing to unpickle "
            "it without a pinned sha256 in the model asset manifest."
        )
    expected_size, expected_sha256 = pinned
    try:
        actual_size = path.stat().st_size
        if actual_size != expected_size:
            raise LocalModelError(
                f"{model_key} checkpoint {relative} does not match the pinned size. "
                "Refusing to unpickle a legacy weight file."
            )
        with path.open("rb") as handle:
            data = handle.read(expected_size + 1)
    except LocalModelError:
        raise
    except OSError as exc:
        raise LocalModelError(
            f"Could not read {model_key} checkpoint {relative}: {exc}"
        ) from exc
    if len(data) != expected_size:
        raise LocalModelError(
            f"{model_key} checkpoint {relative} does not match the pinned size. "
            "Refusing to unpickle a legacy weight file."
        )
    digest = hashlib.sha256(data).hexdigest()
    if digest != expected_sha256:
        raise LocalModelError(
            f"{model_key} checkpoint {relative} does not match the pinned "
            "sha256. Refusing to unpickle a legacy weight file."
        )
    return data


def _stamp_path(model_dir: Path) -> Path:
    return model_dir / _LEGACY_SOURCE_STAMP


def _load_stamp(model_dir: Path) -> dict[str, object] | None:
    try:
        raw = _read_json_bytes_bounded(_stamp_path(model_dir))
        payload: object = json.loads(raw.decode("utf-8"))
    except (LocalModelError, OSError, ValueError):
        return None
    return payload if isinstance(payload, dict) else None


def _source_stamp(
    model_dir: Path,
    bins: list[Path],
    legacy: list[Path],
    legacy_digests: dict[str, str],
    index_sha256: str,
) -> dict[str, object]:
    legacy_paths = set(legacy)
    try:
        zip_sizes = {
            path.relative_to(model_dir).as_posix(): path.stat().st_size
            for path in bins
            if path not in legacy_paths
        }
    except OSError as exc:
        raise LocalModelError(f"Could not inspect zip checkpoint shard: {exc}") from exc
    return {
        "sha256": legacy_digests,
        "zip_sizes": zip_sizes,
        "index_sha256": index_sha256,
    }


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


def _fsync_path(path: Path) -> None:
    with path.open("rb+") as handle:
        handle.flush()
        os.fsync(handle.fileno())


def _write_bytes_atomically(path: Path, payload: bytes) -> None:
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".partial", dir=path.parent)
    tmp_path = Path(tmp_name)
    handle = None
    try:
        handle = os.fdopen(fd, "wb")
        with handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, path)
    except BaseException:
        if handle is None:
            with suppress(OSError):
                os.close(fd)
        with suppress(OSError):
            tmp_path.unlink(missing_ok=True)
        raise


def _write_text_atomically(path: Path, text: str) -> None:
    try:
        _write_bytes_atomically(path, text.encode("utf-8"))
    except LocalModelError:
        raise
    except Exception as exc:
        raise LocalModelError(f"Could not write {path.name}: {exc}") from exc


def _shard_names_from_bin_index(model_dir: Path) -> list[str]:
    index_path = model_dir / _BIN_INDEX_NAME
    if not index_path.is_file():
        return []
    try:
        raw = _read_json_bytes_bounded(index_path)
        payload: object = json.loads(raw.decode("utf-8"))
    except (LocalModelError, OSError, ValueError):
        return []
    weight_map = payload.get("weight_map") if isinstance(payload, dict) else None
    if not isinstance(weight_map, dict):
        return []
    names: list[str] = []
    for name in weight_map.values():
        if not isinstance(name, str):
            continue
        try:
            names.append(_safetensors_name(_checkpoint_filename(name)))
        except LocalModelError:
            continue
    return sorted(set(names))


def _remove_generated_artifacts(model_dir: Path) -> None:
    if not _stamp_path(model_dir).is_file():
        return
    targets: set[str] = {_SAFE_WEIGHTS_NAME}
    index = model_dir / _SAFE_WEIGHTS_INDEX_NAME
    if index.is_symlink():
        targets.update(_shard_names_from_bin_index(model_dir))
        targets.add(_SAFE_WEIGHTS_INDEX_NAME)
    elif index.is_file():
        try:
            raw = _read_json_bytes_bounded(index)
            payload: object = json.loads(raw.decode("utf-8"))
        except (LocalModelError, OSError, ValueError) as exc:
            logger.warning("Could not parse %s during cleanup: %s", index.name, exc)
            payload = None
        weight_map = payload.get("weight_map") if isinstance(payload, dict) else None
        if isinstance(weight_map, dict) and weight_map:
            for name in weight_map.values():
                if not isinstance(name, str) or not name.endswith(".safetensors"):
                    continue
                try:
                    targets.add(_checkpoint_filename(name))
                except LocalModelError:
                    continue
        else:
            targets.update(_shard_names_from_bin_index(model_dir))
        targets.add(_SAFE_WEIGHTS_INDEX_NAME)
    else:
        targets.update(_shard_names_from_bin_index(model_dir))
    failed: list[str] = []
    for filename in sorted(targets):
        try:
            (model_dir / filename).unlink(missing_ok=True)
        except OSError as exc:
            failed.append(f"{filename}: {exc}")
    if failed:
        raise LocalModelError(
            f"Could not remove generated safetensors artifacts in {model_dir}: "
            f"{'; '.join(failed)}"
        )
    try:
        _stamp_path(model_dir).unlink(missing_ok=True)
    except OSError as exc:
        raise LocalModelError(
            f"Could not remove {_LEGACY_SOURCE_STAMP} in {model_dir}: {exc}"
        ) from exc


def _storage_nbytes(storage: object) -> int:
    nbytes = getattr(storage, "nbytes", None)
    value: object = nbytes() if callable(nbytes) else nbytes
    if isinstance(value, int) and not isinstance(value, bool):
        return value
    raise LocalModelError("Checkpoint tensor storage reported an invalid byte size.")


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
    source: str | io.BytesIO = io.BytesIO(data) if data is not None else str(path)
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
        from safetensors.torch import save_file  # pyright: ignore[reportMissingImports]
    except ImportError as exc:
        raise LocalModelError(
            "Local translation dependency 'safetensors' is not installed."
        ) from exc
    tmp_dir = Path(
        tempfile.mkdtemp(prefix=f".{path.name}.", suffix=".partial", dir=path.parent)
    )
    tmp_path = tmp_dir / path.name
    try:
        save_file(tensors, str(tmp_path), metadata={"format": "pt"})  # type: ignore[arg-type]
        _fsync_path(tmp_path)
        os.replace(tmp_path, path)
    except LocalModelError:
        raise
    except Exception as exc:
        raise LocalModelError(f"Could not write {path.name}: {exc}") from exc
    finally:
        with suppress(OSError):
            shutil.rmtree(tmp_dir, ignore_errors=True)


def _build_safetensors_weight_map(
    bins: list[Path], index_payload: dict[str, object]
) -> dict[str, str]:
    weight_map = index_payload.get("weight_map")
    if not isinstance(weight_map, dict):
        raise LocalModelError(f"{_BIN_INDEX_NAME} has no weight_map.")
    safe_map: dict[str, str] = {}
    for key, name in weight_map.items():
        if not isinstance(key, str) or not isinstance(name, str):
            raise LocalModelError(f"{_BIN_INDEX_NAME} weight_map is malformed.")
        safe_map[key] = _safetensors_name(_checkpoint_filename(name))
    target_names = [_safetensors_name(path.name) for path in bins]
    if len(target_names) != len(set(target_names)):
        raise LocalModelError(f"{_BIN_INDEX_NAME} maps multiple shards to the same safetensors file.")
    return safe_map


def _needs_legacy_lock(model_dir: Path) -> bool:
    bins, _index_payload, _index_sha = _indexed_checkpoints(model_dir)
    if not bins:
        return False
    missing = [path.name for path in bins if not path.is_file()]
    if missing:
        return False
    legacy = [path for path in bins if _is_legacy_torch_checkpoint(path)]
    return bool(legacy) or _stamp_path(model_dir).is_file()


def _materialize_legacy_torch_weights_locked(
    model_key: str, model_dir: Path, torch_mod: _TorchRuntime
) -> bool:
    bins, index_payload, index_sha256 = _indexed_checkpoints(model_dir)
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
    legacy_digests = _trusted_legacy_digests(model_key, legacy, model_dir)
    stamp = _source_stamp(model_dir, bins, legacy, legacy_digests, index_sha256)
    if _artifacts_ready(model_dir, bins, sharded) and _stamp_matches(model_dir, stamp):
        return True
    safe_map: dict[str, str] = {}
    if sharded:
        if index_payload is None:
            raise LocalModelError(f"{_BIN_INDEX_NAME} is missing.")
        safe_map = _build_safetensors_weight_map(bins, index_payload)
    legacy_paths = set(legacy)
    _remove_generated_artifacts(model_dir)
    created: list[Path] = []
    try:
        if not sharded:
            target = model_dir / _SAFE_WEIGHTS_NAME
            data = _read_verified_legacy_bytes(model_key, bins[0], model_dir)
            _save_tensor_file(
                target,
                _read_state_dict(torch_mod, bins[0], weights_only=False, data=data),
            )
            created.append(target)
        else:
            for bin_path in bins:
                payload = (
                    _read_verified_legacy_bytes(model_key, bin_path, model_dir)
                    if bin_path in legacy_paths
                    else None
                )
                target = model_dir / _safetensors_name(bin_path.name)
                _save_tensor_file(
                    target,
                    _read_state_dict(
                        torch_mod,
                        bin_path,
                        weights_only=payload is None,
                        data=payload,
                    ),
                )
                created.append(target)
            metadata = index_payload.get("metadata") if index_payload is not None else None
            body: dict[str, object] = {"weight_map": safe_map}
            if isinstance(metadata, dict):
                body["metadata"] = metadata
            index_target = model_dir / _SAFE_WEIGHTS_INDEX_NAME
            _write_text_atomically(index_target, json.dumps(body) + "\n")
            created.append(index_target)
        _write_text_atomically(_stamp_path(model_dir), json.dumps(stamp) + "\n")
    except BaseException:
        for artifact in reversed(created):
            try:
                artifact.unlink(missing_ok=True)
            except OSError as cleanup_exc:
                logger.warning("Could not remove partial artifact %s: %s", artifact, cleanup_exc)
        raise
    logger.info(
        "Rewrote legacy PyTorch checkpoint for %s to safetensors after the pinned sha256 check",
        model_key,
    )
    return True


def _materialize_legacy_torch_weights(
    model_key: str, model_dir: Path, torch_mod: _TorchRuntime
) -> bool:
    bins, _index_payload, _index_sha = _indexed_checkpoints(model_dir)
    if not bins:
        return False
    missing = [path.name for path in bins if not path.is_file()]
    if missing:
        raise LocalModelError(
            f"{model_key} checkpoint is missing {', '.join(missing)}."
        )
    legacy = [path for path in bins if _is_legacy_torch_checkpoint(path)]
    if not legacy and not _stamp_path(model_dir).is_file():
        return False
    with _legacy_conversion_lock(model_dir):
        return _materialize_legacy_torch_weights_locked(model_key, model_dir, torch_mod)


class LocalTransformersTranslator(LocalTranslatorBase):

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

        if _needs_legacy_lock(self.model_dir):
            with _legacy_conversion_lock(self.model_dir):
                load_kwargs: dict[str, object] = {}
                if _materialize_legacy_torch_weights_locked(self.key, self.model_dir, torch):
                    load_kwargs["use_safetensors"] = True
                elif _has_bin_artifact(self.model_dir) and _has_safetensors_artifact(
                    self.model_dir
                ):
                    load_kwargs["use_safetensors"] = False
                tokenizer = cast(
                    _TransformersTokenizer,
                    tokenizer_factory.from_pretrained(str(self.model_dir)),
                )
                model = cast(
                    _TransformersModel,
                    model_factory.from_pretrained(str(self.model_dir), **load_kwargs),
                )
        else:
            load_kwargs = {}
            if _has_bin_artifact(self.model_dir) and _has_safetensors_artifact(
                self.model_dir
            ):
                load_kwargs["use_safetensors"] = False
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
        files = super()._required_files()
        index_path = self.model_dir / _BIN_INDEX_NAME
        if index_path.is_symlink() or not index_path.is_file():
            return files
        try:
            raw = _read_json_bytes_bounded(index_path)
            payload: object = json.loads(raw.decode("utf-8"))
        except (LocalModelError, OSError, ValueError):
            return files
        if not isinstance(payload, dict):
            return files
        weight_map = payload.get("weight_map")
        if not isinstance(weight_map, dict):
            return files
        valid_shards: list[str] = []
        for path in weight_map.values():
            if not isinstance(path, str):
                continue
            try:
                valid_shards.append(_checkpoint_filename(path))
            except LocalModelError:
                continue
        shards = tuple(sorted(set(valid_shards)))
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
