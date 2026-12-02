from __future__ import annotations

from pathlib import Path
from typing import Any

from core.hf_download import ensure_files_from_hf, progress_bridge_var
from core.models_store import model_is_installed, resolve_model_dir
from models.manifests import manifest_asset_is_valid, manifest_assets_by_path, manifest_declared_total
from models.ocr.common import InstalledFilePayload, InstallPayload, ModelsRootNotConfiguredError

BABERU_MODEL_ID = "baberu_ocr_v1_2"
BABERU_REPO = "genshiai-daichi/baberu-ocr"
BABERU_FILES: tuple[str, ...] = (
    "onnx/vision_int4.onnx",
    "onnx/decoder_prefill_int8.onnx",
    "onnx/decoder_step_int8.onnx",
    "tokenizer/vocab.json",
)


def resolve_baberu_model_dir() -> Path | None:
    return resolve_model_dir(BABERU_MODEL_ID)


def baberu_runtime_ready() -> bool:
    model_dir = resolve_baberu_model_dir()
    if model_dir is None or not model_is_installed(BABERU_MODEL_ID):
        return False
    return all((model_dir / rel).is_file() for rel in BABERU_FILES)


def ensure_baberu_models_installed() -> InstallPayload | dict[str, Any]:
    model_dir = resolve_baberu_model_dir()
    if model_dir is None:
        raise ModelsRootNotConfiguredError(BABERU_MODEL_ID)
    assets_by_path = manifest_assets_by_path(BABERU_MODEL_ID)
    malformed = [
        p for p in BABERU_FILES if p not in assets_by_path or not manifest_asset_is_valid(assets_by_path[p])
    ]
    if malformed:
        raise RuntimeError(f"Missing or malformed manifest assets for {BABERU_MODEL_ID}: {malformed}")
    total_bytes = manifest_declared_total(BABERU_MODEL_ID)
    bridge = progress_bridge_var.get()
    if bridge is not None and total_bytes is not None:
        bridge.declare_total(total_bytes)

    raw_files = ensure_files_from_hf(
        repo=BABERU_REPO,
        files=list(BABERU_FILES),
        target_dir=model_dir,
        revision="main",
        sha256_by_file={p: str(assets_by_path[p]["sha256"]) for p in BABERU_FILES},
        size_by_file={p: int(assets_by_path[p]["size"]) for p in BABERU_FILES},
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
        modelId=BABERU_MODEL_ID,
        directory=str(model_dir),
        fileCount=len(files),
        files=files,
        repo=BABERU_REPO,
    )
