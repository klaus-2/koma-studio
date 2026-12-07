from __future__ import annotations

from pathlib import Path
from typing import Any

import logging

from core.hf_download import (
    ensure_file_from_hf,
    progress_bridge_var,
    report_bridge_file,
    sha256_file,
)
from core.models_store import model_is_installed, read_model_manifest, resolve_model_dir
from models.manifests import manifest_asset_is_valid, manifest_assets_by_path, manifest_declared_total


logger = logging.getLogger(__name__)

ENHANCE_MODEL_SPECS: dict[str, dict[str, Any]] = {
    "waifu2x_swin_unet_art_scan_2x": {
        "name": "Waifu2x Swin UNet Art Scan 2x",
        "scale": 2,
        "profile": "manga_scan",
        "runtime_family": "enhance_onnx_bundle",
        "install_strategy": "backend_managed",
        "repo": "deepghs/waifu2x_onnx",
        "revision": "main",
        "target": "model.onnx",
        "source_path": "20250502/onnx_models/swin_unet/art_scan/scale2x.onnx",
        "recommended": True,
    },
    "waifu2x_swin_unet_art_scan_4x": {
        "name": "Waifu2x Swin UNet Art Scan 4x",
        "scale": 4,
        "profile": "manga_scan",
        "runtime_family": "enhance_onnx_bundle",
        "install_strategy": "backend_managed",
        "repo": "deepghs/waifu2x_onnx",
        "revision": "main",
        "target": "model.onnx",
        "source_path": "20250502/onnx_models/swin_unet/art_scan/scale4x.onnx",
        "recommended": True,
    },
    "waifu2x_swin_unet_art_2x": {
        "name": "Waifu2x Swin UNet Art 2x",
        "scale": 2,
        "profile": "anime_art",
        "runtime_family": "enhance_onnx_bundle",
        "install_strategy": "backend_managed",
        "repo": "deepghs/waifu2x_onnx",
        "revision": "main",
        "target": "model.onnx",
        "source_path": "20250502/onnx_models/swin_unet/art/scale2x.onnx",
        "recommended": False,
    },
    "real_cugan_se_2x": {
        "name": "Real-CUGAN SE 2x",
        "scale": 2,
        "profile": "manga_scan",
        "runtime_family": "enhance_onnx_bundle",
        "install_strategy": "backend_managed",
        "repo": "Hoshino-Yumetsuki/Real-CUGAN-ONNX",
        "revision": "main",
        "target": "model.onnx",
        "source_path": "weights_pro/pro-conservative-up2x.onnx",
        "recommended": True,
    },
    "clear_reality_v1_4x": {
        "name": "4x-ClearRealityV1",
        "scale": 4,
        "profile": "high_quality_4x",
        "runtime_family": "enhance_onnx_bundle",
        "install_strategy": "backend_managed",
        "repo": "Kim2091/ClearRealityV1",
        "revision": "main",
        "target": "model.onnx",
        "source_path": "ONNX/fp32/4x-ClearRealityV1-fp32-opset17.onnx",
        "recommended": True,
    },
    "anime_sharp_v4_2x": {
        "name": "2x-AnimeSharpV4 Fast",
        "scale": 2,
        "profile": "anime_art",
        "runtime_family": "enhance_onnx_bundle",
        "install_strategy": "backend_managed",
        "repo": "Kim2091/2x-AnimeSharpV4",
        "revision": "main",
        "target": "model.onnx",
        "source_path": "2x-AnimeSharpV4_Fast_RCAN_PU_fp16_opset17.onnx",
        "recommended": False,
    },
    "scunet_denoise_1x": {
        "name": "SCUNet 1x Denoise",
        "scale": 1,
        "profile": "denoise_1x",
        "runtime_family": "enhance_onnx_bundle",
        "install_strategy": "backend_managed",
        "repo": "Heliosoph/scunet-onnx",
        "revision": "main",
        "target": "scunet_color_real_gan.onnx",
        "source_path": "scunet_color_real_gan.onnx",
        "extra_files": [
            {
                "source_path": "scunet_color_real_gan.onnx.data",
                "target": "scunet_color_real_gan.onnx.data",
            }
        ],
        "recommended": False,
    },
    "4xnomos2_hq_mosr": {
        "name": "4xNomos2 HQ MOSR",
        "scale": 4,
        "profile": "high_quality_4x",
        "runtime_family": "onnx",
        "install_strategy": "direct_download",
        "url": "https://github.com/Phhofm/models/releases/download/4xNomos2_hq_mosr/4xNomos2_hq_mosr_fp32.onnx",
        "sha256": "f31fde6bd0e3475759aa5677d37b43b4e660d75e3629cd096bbc590feb746808",
        "target": "model.onnx",
        "recommended": False,
    },
    "4xspankendata": {
        "name": "4xSPANkendata",
        "scale": 4,
        "profile": "general",
        "runtime_family": "onnx",
        "install_strategy": "direct_download",
        "url": "https://raw.githubusercontent.com/terrainer/AI-Upscaling-Models/main/4xSPANkendata/4xSPANkendata_fp32.onnx",
        "sha256": "7478c40953a5902efd785ef1fe8e07a8bb7e7ee9b1977273550813ceefae6348",
        "target": "model.onnx",
        "recommended": False,
    },
    "2x_hfa2kcompact": {
        "name": "2x-HFA2kCompact",
        "scale": 2,
        "profile": "manual_import",
        "runtime_family": "onnx",
        "install_strategy": "manual_import",
        "target": "model.onnx",
        "recommended": False,
    },
    "2x_digitalfilm_superultracompact": {
        "name": "2x-DigitalFilm-SuperUltraCompact",
        "scale": 2,
        "profile": "manual_import",
        "runtime_family": "onnx",
        "install_strategy": "manual_import",
        "target": "model.onnx",
        "recommended": False,
    },
    "2x_anifilm_compact": {
        "name": "2x-AniFilm-Compact",
        "scale": 2,
        "profile": "manual_import",
        "runtime_family": "onnx",
        "install_strategy": "manual_import",
        "target": "model.onnx",
        "recommended": False,
    },
    "2xnomosuni_span_multijpg_ldl": {
        "name": "2xNomosUni span multijpg LDL",
        "scale": 2,
        "profile": "manual_import",
        "runtime_family": "onnx",
        "install_strategy": "manual_import",
        "target": "model.onnx",
        "recommended": False,
    },
    "realesrgan_x4plus": {
        "name": "Real-ESRGAN x4plus",
        "scale": 4,
        "profile": "manual_import",
        "runtime_family": "onnx",
        "install_strategy": "manual_import",
        "target": "model.onnx",
        "recommended": False,
    },
    "4xhfa2kludvaeswinir_light": {
        "name": "4xHFA2kLUDVAESwinIR light",
        "scale": 4,
        "profile": "manual_import",
        "runtime_family": "onnx",
        "install_strategy": "manual_import",
        "target": "model.onnx",
        "recommended": False,
    },
}


def get_enhance_model_spec(model_id: str) -> dict[str, Any]:
    normalized = (model_id or "").strip().lower()
    spec = ENHANCE_MODEL_SPECS.get(normalized)
    if not spec:
        raise RuntimeError(f"Invalid enhance model: {model_id}")
    return spec


def list_enhance_model_specs() -> list[dict[str, Any]]:
    return [{"key": key, **value} for key, value in ENHANCE_MODEL_SPECS.items()]


def resolve_enhance_model_dir(model_id: str) -> Path | None:
    return resolve_model_dir(model_id.strip().lower())


def resolve_enhance_model_path(model_id: str) -> Path | None:
    model_dir = resolve_enhance_model_dir(model_id)
    if model_dir is None:
        return None
    spec = get_enhance_model_spec(model_id)
    primary = model_dir / str(spec.get("target", "model.onnx"))
    if primary.is_file():
        return primary
    # Legacy v1.1.0 direct-download installs saved ONNX weights as model.bin.
    if str(spec.get("install_strategy") or "") == "direct_download":
        legacy_bin = model_dir / "model.bin"
        if legacy_bin.is_file():
            return legacy_bin
    return primary


def enhance_runtime_ready(model_id: str) -> bool:
    model_path = resolve_enhance_model_path(model_id)
    if not model_path or not model_path.exists() or not model_is_installed(model_id):
        return False
    normalized = (model_id or "").strip().lower()
    spec = get_enhance_model_spec(normalized)
    if str(spec.get("install_strategy") or "") != "backend_managed":
        pinned_sha = str(spec.get("sha256") or "").strip().lower()
        if pinned_sha:
            try:
                return sha256_file(model_path).lower() == pinned_sha
            except OSError:
                return False
        manifest = read_model_manifest(normalized) or {}
        manifest_sha = str(
            manifest.get("checksumSHA256") or manifest.get("checksumSha256") or ""
        ).strip().lower()
        if manifest_sha and set(manifest_sha) != {"0"}:
            try:
                return sha256_file(model_path).lower() == manifest_sha
            except OSError:
                return False
        return False
    model_dir = model_path.parent
    assets_by_path = manifest_assets_by_path(normalized)
    required_entries = [
        {"source_path": str(spec["source_path"]), "target": str(spec.get("target", "model.onnx"))},
        *list(spec.get("extra_files") or ()),
    ]
    try:
        for entry in required_entries:
            target_file = model_dir / str(entry["target"])
            if not target_file.is_file():
                return False
            asset = assets_by_path.get(str(entry["source_path"]))
            if asset is not None and target_file.stat().st_size != int(asset["size"]):
                return False
    except OSError:
        return False
    except (KeyError, TypeError, ValueError):
        logger.warning("Enhance readiness hit malformed manifest data for %s", normalized)
        return False
    return True


def ensure_enhance_model_installed(model_id: str) -> dict[str, Any]:
    normalized = (model_id or "").strip().lower()
    spec = get_enhance_model_spec(normalized)
    if spec.get("install_strategy") != "backend_managed":
        raise RuntimeError(f"Enhance model '{model_id}' does not use managed installation.")

    model_dir = resolve_enhance_model_dir(normalized)
    if model_dir is None:
        raise RuntimeError("KOMA_MODELS_ROOT is not configured for managed enhance installs.")

    total_bytes = manifest_declared_total(normalized)
    if total_bytes is not None:
        bridge = progress_bridge_var.get()
        if bridge is not None:
            bridge.declare_total(total_bytes)

    assets_by_path = manifest_assets_by_path(normalized)
    entries = [
        {"source_path": str(spec["source_path"]), "target": str(spec["target"])},
        *list(spec.get("extra_files") or ()),
    ]
    for entry in entries:
        declared_asset = assets_by_path.get(str(entry["source_path"]))
        if declared_asset is None or not manifest_asset_is_valid(declared_asset):
            raise RuntimeError(
                f"Enhance model '{normalized}' has a missing or malformed manifest "
                "asset digest or size."
            )

    model_dir.mkdir(parents=True, exist_ok=True)
    installed_files: list[dict[str, Any]] = []
    for idx, entry in enumerate(entries):
        src_path = str(entry["source_path"])
        tgt_name = str(entry["target"])
        declared_asset = assets_by_path[src_path]
        target_path = model_dir / tgt_name
        report_bridge_file(tgt_name, idx, len(entries))
        payload = ensure_file_from_hf(
            repo=str(spec["repo"]),
            candidate_paths=[src_path],
            target_path=target_path,
            revision=str(spec.get("revision", "main")),
            expected_sha256=str(declared_asset["sha256"]),
            expected_size=int(declared_asset["size"]),
        )
        installed_files.append({
            "target": tgt_name,
            "source": payload["path"],
            "sha256": payload["sha256"],
            "downloaded": payload["downloaded"],
        })
    report_bridge_file(entries[-1]["target"], len(entries), len(entries))

    return {
        "modelId": normalized,
        "directory": str(model_dir),
        "fileCount": len(installed_files),
        "file": installed_files[0],
        "files": installed_files,
        "repo": str(spec["repo"]),
    }
