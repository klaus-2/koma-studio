from __future__ import annotations

from pathlib import Path

from core.hf_download import ensure_files_from_hf, progress_bridge_var
from core.models_store import model_is_installed, resolve_model_dir
from models.manifests import manifest_asset_is_valid, manifest_assets_by_path, manifest_declared_total
from models.ocr.common import InstalledFilePayload, InstallPayload, ModelsRootNotConfiguredError

MANGA_OCR_MOBILE_MODEL_ID = "manga_ocr_mobile"
MANGA_OCR_MOBILE_REPO = "ogkalu/manga-ocr-mobile"
MANGA_OCR_MOBILE_FILES: tuple[str, ...] = (
    "encoder.onnx",
    "decoder_init.onnx",
    "decoder_step.onnx",
    "vocab.txt",
)


def resolve_manga_ocr_mobile_model_dir() -> Path | None:
    return resolve_model_dir(MANGA_OCR_MOBILE_MODEL_ID)


def manga_ocr_mobile_runtime_ready() -> bool:
    model_dir = resolve_manga_ocr_mobile_model_dir()
    if model_dir is None or not model_is_installed(MANGA_OCR_MOBILE_MODEL_ID):
        return False
    return all((model_dir / f).is_file() for f in MANGA_OCR_MOBILE_FILES)


def ensure_manga_ocr_mobile_installed() -> InstallPayload:
    model_dir = resolve_manga_ocr_mobile_model_dir()
    if model_dir is None:
        raise ModelsRootNotConfiguredError(MANGA_OCR_MOBILE_MODEL_ID)
    assets_by_path = manifest_assets_by_path(MANGA_OCR_MOBILE_MODEL_ID)
    malformed = [
        p for p in MANGA_OCR_MOBILE_FILES if p not in assets_by_path or not manifest_asset_is_valid(assets_by_path[p])
    ]
    if malformed:
        raise RuntimeError(f"Missing or malformed manifest assets for {MANGA_OCR_MOBILE_MODEL_ID}: {malformed}")
    total_bytes = manifest_declared_total(MANGA_OCR_MOBILE_MODEL_ID)
    bridge = progress_bridge_var.get()
    if bridge is not None and total_bytes is not None:
        bridge.declare_total(total_bytes)

    raw_files = ensure_files_from_hf(
        repo=MANGA_OCR_MOBILE_REPO,
        files=list(MANGA_OCR_MOBILE_FILES),
        target_dir=model_dir,
        revision="main",
        sha256_by_file={p: str(assets_by_path[p]["sha256"]) for p in MANGA_OCR_MOBILE_FILES},
        size_by_file={p: int(assets_by_path[p]["size"]) for p in MANGA_OCR_MOBILE_FILES},
    )
    files = [
        InstalledFilePayload(
            target=str(item["target"]),
            source=str(item["source"]),
            sha256=str(item["sha256"]),
            downloaded=bool(item["downloaded"]),
        )
        for item in raw_files
    ]
    return InstallPayload(
        modelId=MANGA_OCR_MOBILE_MODEL_ID,
        directory=str(model_dir),
        fileCount=len(files),
        files=files,
        repo=MANGA_OCR_MOBILE_REPO,
    )
