from __future__ import annotations

from pathlib import Path

from core.hf_download import ensure_files_from_hf, progress_bridge_var
from core.models_store import model_is_installed, resolve_model_dir
from models.manifests import manifest_asset_is_valid, manifest_assets_by_path, manifest_declared_total
from models.ocr.common import InstalledFilePayload, InstallPayload, ModelsRootNotConfiguredError

CHARSPOT_MODEL_ID = "manga_ocr_charspot"
CHARSPOT_REPO = "muscgab/manga-ocr-charspot-small"
CHARSPOT_FILES: tuple[str, ...] = (
    "config.json",
    "model.onnx",
    "vocab.json",
)


def resolve_charspot_model_dir() -> Path | None:
    return resolve_model_dir(CHARSPOT_MODEL_ID)


def charspot_runtime_ready() -> bool:
    model_dir = resolve_charspot_model_dir()
    if model_dir is None or not model_is_installed(CHARSPOT_MODEL_ID):
        return False
    return all((model_dir / f).is_file() for f in CHARSPOT_FILES)


def ensure_charspot_models_installed() -> InstallPayload:
    model_dir = resolve_charspot_model_dir()
    if model_dir is None:
        raise ModelsRootNotConfiguredError(CHARSPOT_MODEL_ID)
    assets_by_path = manifest_assets_by_path(CHARSPOT_MODEL_ID)
    malformed = [
        p for p in CHARSPOT_FILES if p not in assets_by_path or not manifest_asset_is_valid(assets_by_path[p])
    ]
    if malformed:
        raise RuntimeError(f"Missing or malformed manifest assets for {CHARSPOT_MODEL_ID}: {malformed}")
    total_bytes = manifest_declared_total(CHARSPOT_MODEL_ID)
    bridge = progress_bridge_var.get()
    if bridge is not None and total_bytes is not None:
        bridge.declare_total(total_bytes)

    raw_files = ensure_files_from_hf(
        repo=CHARSPOT_REPO,
        files=list(CHARSPOT_FILES),
        target_dir=model_dir,
        revision="main",
        sha256_by_file={p: str(assets_by_path[p]["sha256"]) for p in CHARSPOT_FILES},
        size_by_file={p: int(assets_by_path[p]["size"]) for p in CHARSPOT_FILES},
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
        modelId=CHARSPOT_MODEL_ID,
        directory=str(model_dir),
        fileCount=len(files),
        files=files,
        repo=CHARSPOT_REPO,
    )
