from __future__ import annotations

from pathlib import Path

from core.hf_download import ensure_files_from_hf, progress_bridge_var
from core.models_store import model_is_installed, resolve_model_dir
from models.manifests import manifest_asset_is_valid, manifest_assets_by_path, manifest_declared_total
from models.ocr.common import InstalledFilePayload, InstallPayload, ModelsRootNotConfiguredError

HAYAI_MODEL_ID = "hayai_ocr_v2_7"
HAYAI_REPO = "JustANormalTinkerer/hayai-ocr-v2.7-supernova"
HAYAI_FILES: tuple[str, ...] = (
    "config.json",
    "configuration_hayai.py",
    "modeling_hayai.py",
    "processing_hayai.py",
    "preprocessor_config.json",
    "processor_config.json",
    "tokenizer.json",
    "tokenizer_config.json",
    "model.safetensors",
)


def resolve_hayai_model_dir() -> Path | None:
    return resolve_model_dir(HAYAI_MODEL_ID)


def hayai_runtime_ready() -> bool:
    model_dir = resolve_hayai_model_dir()
    if model_dir is None or not model_is_installed(HAYAI_MODEL_ID):
        return False
    return all((model_dir / rel).is_file() for rel in HAYAI_FILES)


def ensure_hayai_models_installed() -> InstallPayload:
    model_dir = resolve_hayai_model_dir()
    if model_dir is None:
        raise ModelsRootNotConfiguredError(HAYAI_MODEL_ID)
    assets_by_path = manifest_assets_by_path(HAYAI_MODEL_ID)
    malformed = [
        p for p in HAYAI_FILES if p not in assets_by_path or not manifest_asset_is_valid(assets_by_path[p])
    ]
    if malformed:
        raise RuntimeError(f"Missing or malformed manifest assets for {HAYAI_MODEL_ID}: {malformed}")
    total_bytes = manifest_declared_total(HAYAI_MODEL_ID)
    bridge = progress_bridge_var.get()
    if bridge is not None and total_bytes is not None:
        bridge.declare_total(total_bytes)

    raw_files = ensure_files_from_hf(
        repo=HAYAI_REPO,
        files=list(HAYAI_FILES),
        target_dir=model_dir,
        revision="main",
        sha256_by_file={p: str(assets_by_path[p]["sha256"]) for p in HAYAI_FILES},
        size_by_file={p: int(assets_by_path[p]["size"]) for p in HAYAI_FILES},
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
        modelId=HAYAI_MODEL_ID,
        directory=str(model_dir),
        fileCount=len(files),
        files=files,
        repo=HAYAI_REPO,
    )
