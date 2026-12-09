from __future__ import annotations

import logging
from collections.abc import Mapping
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Final

from core.hf_download import (
    ChecksumMismatchError as CoreChecksumMismatchError,
    HFDownloadError,
    download_file,
    download_file_from_mirrors,
    report_bridge_file,
    sha256_file,
)
from core.models_store import resolve_model_dir
from models.manifests import load_manifest
from models.ocr.common import (
    ChecksumMismatchError,
    InstalledFilePayload,
    InstallPayload,
    ModelDownloadError,
    ModelsRootNotConfiguredError,
    UnknownManagedModelError,
    missing_files,
)

logger = logging.getLogger(__name__)

# `download_file` (core.hf_download) raises HFDownloadError (a RuntimeError)
# for transport/verify failures and raw OSError for filesystem problems.
# DownloadCancelled deliberately does NOT match: cancellation must propagate.
_DOWNLOAD_FAILURES: Final[tuple[type[Exception], ...]] = (HFDownloadError, OSError)
_DOWNLOAD_MAX_RETRIES: Final = 3

# Two independent hosts that serve the SAME upstream tree with the SAME relative
# paths and byte-identical content. The previous mirror served a different model
# family (server-grade detector/recogniser under the mobile filenames), which
# turned any transient failure into a hard checksum error.
_MODELSCOPE_BASE: Final = "https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.4.0"
_HF_MIRROR_BASE: Final = "https://huggingface.co/pitapo/rapidocr/resolve/main"
_MIRROR_BASES: Final = (_HF_MIRROR_BASE, _MODELSCOPE_BASE)
_SHARED_DETECTOR_REPO: Final = "RapidAI/RapidOCR"
_ORIGINAL_DOWNLOAD_FILE = download_file

# The generated manifest owns every asset's path, size and digest. Regenerate
# with python packages/mini-backend/scripts/generate_model_asset_manifest.py
_DETECTOR_TARGET: Final = "ch_PP-OCRv5_mobile_det.onnx"
_RECOGNIZER_TARGETS: Final[Mapping[str, str]] = {
    "paddleocr": "eslav_PP-OCRv5_rec_mobile_infer.onnx",
    "paddleocr_latin_v5": "latin_PP-OCRv5_rec_mobile_infer.onnx",
    "paddleocr_ch_v5": "ch_PP-OCRv5_rec_mobile_infer.onnx",
    "paddleocr_en_v5": "en_PP-OCRv5_mobile_rec.onnx",
}
_DICTIONARY_TARGETS: Final[Mapping[str, str]] = {
    "paddleocr": "ppocrv5_eslav_dict.txt",
    "paddleocr_latin_v5": "ppocrv5_latin_dict.txt",
    "paddleocr_ch_v5": "ppocrv5_dict.txt",
    "paddleocr_en_v5": "ppocrv5_en_dict.txt",
}


@dataclass(frozen=True, slots=True)
class RemoteAsset:
    target: str
    path: str
    size: int
    sha256: str

    @property
    def urls(self) -> tuple[str, ...]:
        """Every candidate that must serve byte-identical content."""
        return tuple(f"{base}/{self.path}" for base in _MIRROR_BASES)


def _build_manifests() -> Mapping[str, tuple[RemoteAsset, ...]]:
    models = load_manifest().get("models")
    if not isinstance(models, dict):
        raise ModelDownloadError("paddleocr manifest", ["no models section"])
    manifests: dict[str, tuple[RemoteAsset, ...]] = {}
    for model_id, entry in models.items():
        if model_id not in _RECOGNIZER_TARGETS:
            continue
        assets = entry.get("assets") if isinstance(entry, dict) else None
        if not isinstance(assets, list) or len(assets) != 3:
            raise ModelDownloadError("paddleocr manifest", [f"{model_id}: expected 3 assets"])
        built: list[RemoteAsset] = []
        for asset in assets:
            if not isinstance(asset, dict):
                raise ModelDownloadError("paddleocr manifest", [f"{model_id}: bad asset entry"])
            path = str(asset.get("path") or "")
            size = int(asset.get("size") or 0)
            sha256 = str(asset.get("sha256") or "").lower()
            if not path or size <= 0 or len(sha256) != 64:
                raise ModelDownloadError(
                    "paddleocr manifest", [f"{model_id}: incomplete asset {path!r}"]
                )
            built.append(RemoteAsset(target=path.rsplit("/", 1)[-1], path=path, size=size, sha256=sha256))
        # Apply the runtime file-name contract on top of the upstream names.
        renamed = []
        for asset in built:
            if asset.target == _DETECTOR_TARGET:
                renamed.append(asset)
            elif asset.target.endswith(".onnx"):
                renamed.append(
                    RemoteAsset(
                        target=_RECOGNIZER_TARGETS[model_id],
                        path=asset.path,
                        size=asset.size,
                        sha256=asset.sha256,
                    )
                )
            else:
                renamed.append(
                    RemoteAsset(
                        target=_DICTIONARY_TARGETS[model_id],
                        path=asset.path,
                        size=asset.size,
                        sha256=asset.sha256,
                    )
                )
        manifests[model_id] = tuple(renamed)
    if not manifests:
        raise ModelDownloadError("paddleocr manifest", ["no paddleocr models declared"])
    return manifests


@lru_cache(maxsize=1)
def paddleocr_manifests() -> Mapping[str, tuple[RemoteAsset, ...]]:
    """The paddleocr manifest entries, built on first use.

    Building them at import time made every packaged backend die at boot when
    the manifest data file was missing from the bundle: the frozen app reads
    it next to the loader module, so the failure was a bare
    ``FileNotFoundError`` raised while the module was still being imported,
    which took down detection, translation and every other local feature
    with it. The manifests are only needed when an OCR model is resolved, so
    both the cost and the blast radius belong there.
    """
    return _build_manifests()


def _normalize_model_id(model_id: str) -> str:
    return model_id.strip().lower()


def _manifest_for(model_id: str) -> tuple[RemoteAsset, ...]:
    manifest = paddleocr_manifests().get(_normalize_model_id(model_id))
    if manifest is None:
        raise UnknownManagedModelError(model_id)
    return manifest


def resolve_paddleocr_model_dir(model_id: str) -> Path | None:
    return resolve_model_dir(_normalize_model_id(model_id))


def paddleocr_runtime_ready(model_id: str) -> bool:
    model_dir = resolve_paddleocr_model_dir(model_id)
    if model_dir is None:
        return False
    return not missing_files(model_dir, (asset.target for asset in _manifest_for(model_id)))


def _download_atomically(asset: RemoteAsset, target_path: Path) -> tuple[str, str]:
    """Download atomically via `download_file`'s `.part` suffix and verify SHA-256.

    Passing `target_path` directly lets `download_file` manage `target_path.part`
    for genuine resume support across transient retries and cancellations without
    creating a `.part.part` file.
    """
    part_path = target_path.with_suffix(f"{target_path.suffix}.part")
    bridge = _active_bridge()
    failures: list[str] = []
    if download_file is _ORIGINAL_DOWNLOAD_FILE:
        try:
            source_url = download_file_from_mirrors(
                asset.urls,
                target_path,
                max_retries=_DOWNLOAD_MAX_RETRIES,
                expected_size=asset.size,
                expected_sha256=asset.sha256,
            )
        except (CoreChecksumMismatchError, ChecksumMismatchError):
            raise
        except _DOWNLOAD_FAILURES as exc:
            if bridge is not None and part_path.exists():
                try:
                    partial_size = part_path.stat().st_size
                except OSError as stat_error:
                    logger.debug(
                        "paddleocr_partial_size_unavailable",
                        extra={"target": asset.target, "error": type(stat_error).__name__},
                    )
                    partial_size = 0
                if partial_size > 0:
                    bridge.report_download(asset.urls[0], -partial_size)
            raise ModelDownloadError(asset.target, [str(exc)]) from exc
        if bridge is not None:
            bridge.report_phase("verifying")
            bridge.raise_if_cancelled()
        digest = sha256_file(target_path).lower()
        if digest != asset.sha256:
            target_path.unlink(missing_ok=True)
            raise ChecksumMismatchError(asset.target, expected=asset.sha256, actual=digest)
        return source_url, digest

    for url in asset.urls:
        try:
            download_file(
                url,
                target_path,
                max_retries=_DOWNLOAD_MAX_RETRIES,
                expected_size=asset.size,
                expected_sha256=asset.sha256,
            )
        except (CoreChecksumMismatchError, ChecksumMismatchError):
            # A pinned-hash or size mismatch is a supply-chain signal, not a
            # transient error: never silently fall through to another mirror.
            raise
        except _DOWNLOAD_FAILURES as exc:
            if bridge is not None and part_path.exists():
                try:
                    partial_size = part_path.stat().st_size
                except OSError as stat_error:
                    logger.debug(
                        "paddleocr_partial_size_unavailable",
                        extra={"target": asset.target, "error": type(stat_error).__name__},
                    )
                    partial_size = 0
                if partial_size > 0:
                    bridge.report_download(url, -partial_size)
            failures.append(f"{url}: {exc}")
            logger.warning(
                "paddleocr_download_failed",
                extra={"target": asset.target, "url": url, "error": str(exc)},
            )
            continue
        if bridge is not None:
            bridge.report_phase("verifying")
            bridge.raise_if_cancelled()
        digest = sha256_file(target_path).lower()
        if digest != asset.sha256:
            target_path.unlink(missing_ok=True)
            raise ChecksumMismatchError(
                asset.target,
                expected=asset.sha256,
                actual=digest,
            )
        return url, digest
    raise ModelDownloadError(asset.target, failures)


def _ensure_asset(model_dir: Path, asset: RemoteAsset) -> InstalledFilePayload:
    target_path = model_dir / asset.target
    if target_path.is_file():
        digest = sha256_file(target_path).lower()
        if digest == asset.sha256:
            _report_cached_bytes(asset)
            return InstalledFilePayload(
                target=asset.target, source="local-cache", sha256=digest, downloaded=False
            )
        logger.warning(
            "paddleocr_cached_file_rejected",
            extra={"target": asset.target, "expected_sha256": asset.sha256, "actual_sha256": digest},
        )
        target_path.unlink()

    source_url, digest = _download_atomically(asset, target_path)
    return InstalledFilePayload(target=asset.target, source=source_url, sha256=digest, downloaded=True)


def _report_cached_bytes(asset: RemoteAsset) -> None:
    """Count a cached asset as already-present bytes.

    Without it a retried install reports 0 bytes until the first byte of the
    next asset arrives, which makes the bar jump backwards.
    """
    bridge = _active_bridge()
    if bridge is None:
        return
    bridge.report_download(asset.path, asset.size)


def _active_bridge():
    from core.hf_download import progress_bridge_var

    return progress_bridge_var.get()


def ensure_paddleocr_models_installed(model_id: str) -> InstallPayload:
    normalized_id = _normalize_model_id(model_id)
    manifest = _manifest_for(normalized_id)
    model_dir = resolve_paddleocr_model_dir(normalized_id)
    if model_dir is None:
        raise ModelsRootNotConfiguredError(normalized_id)

    model_dir.mkdir(parents=True, exist_ok=True)

    bridge = _active_bridge()
    if bridge is not None:
        # The bundle size is known before the first byte: declare it so the
        # percentage is monotonic for the whole install.
        bridge.declare_total(sum(asset.size for asset in manifest))

    files: list[InstalledFilePayload] = []
    total_assets = len(manifest)
    for index, asset in enumerate(manifest):
        report_bridge_file(asset.target, index, total_assets)
        files.append(_ensure_asset(model_dir, asset))
    if total_assets > 0:
        report_bridge_file(manifest[-1].target, total_assets, total_assets)
    return InstallPayload(
        modelId=normalized_id,
        directory=str(model_dir),
        fileCount=len(files),
        files=files,
        repo=_SHARED_DETECTOR_REPO,
    )
