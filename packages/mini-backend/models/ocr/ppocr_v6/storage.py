from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from core.hf_download import ensure_file_from_hf, progress_bridge_var, report_bridge_file
from core.models_store import model_is_installed, resolve_model_dir
from models.manifests import manifest_asset_is_valid, manifest_assets_by_path, manifest_declared_total
from models.ocr.common import InstalledFilePayload, InstallPayload, ModelsRootNotConfiguredError

PPOCR_V6_MANGA_MODEL_ID = "ppocr_v6_manga"
PPOCR_V6_MEDIUM_MODEL_ID = "ppocr_v6_medium"

_SPECS: dict[str, list[tuple[str, str, str]]] = {
    PPOCR_V6_MANGA_MODEL_ID: [
        ("Kellenok/PP-OCRv6_manga", "det/manga_det.onnx", "det/manga_det.onnx"),
        ("Kellenok/PP-OCRv6_manga", "rec/manga_rec.onnx", "rec/manga_rec.onnx"),
        ("Kellenok/PP-OCRv6_manga", "ppocrv6_dict.txt", "ppocrv6_dict.txt"),
    ],
    PPOCR_V6_MEDIUM_MODEL_ID: [
        ("PaddlePaddle/PP-OCRv6_medium_rec_onnx", "inference.onnx", "inference.onnx"),
        ("PaddlePaddle/PP-OCRv6_medium_rec_onnx", "inference.json", "inference.json"),
        ("Kellenok/PP-OCRv6_manga", "det/manga_det.onnx", "det/manga_det.onnx"),
        ("Kellenok/PP-OCRv6_manga", "ppocrv6_dict.txt", "ppocrv6_dict.txt"),
    ],
}


def resolve_ppocr_v6_model_dir(model_id: str) -> Path | None:
    return resolve_model_dir(model_id.strip().lower())


def ppocr_v6_runtime_ready(model_id: str) -> bool:
    normalized = model_id.strip().lower()
    entries = _SPECS.get(normalized)
    model_dir = resolve_ppocr_v6_model_dir(normalized)
    if entries is None or model_dir is None or not model_is_installed(normalized):
        return False
    return all((model_dir / target).is_file() for _, _, target in entries)


def _extract_dict_if_needed(model_dir: Path) -> None:
    inf_json = model_dir / "inference.json"
    dict_txt = model_dir / "ppocrv6_medium_dict.txt"
    if inf_json.is_file() and not dict_txt.is_file():
        try:
            parsed: Any = json.loads(inf_json.read_text(encoding="utf-8"))
            chars = (parsed.get("PostProcess") or {}).get("character_dict") if isinstance(parsed, dict) else None
            if isinstance(chars, list) and chars:
                dict_txt.write_text("\n".join(str(c) for c in chars) + "\n", encoding="utf-8")
        except Exception:
            pass


def ensure_ppocr_v6_installed(model_id: str) -> InstallPayload:
    normalized = model_id.strip().lower()
    entries = _SPECS[normalized]
    model_dir = resolve_ppocr_v6_model_dir(normalized)
    if model_dir is None:
        raise ModelsRootNotConfiguredError(normalized)
    assets_by_path = manifest_assets_by_path(normalized)
    malformed = [
        src for _, src, _ in entries if src not in assets_by_path or not manifest_asset_is_valid(assets_by_path[src])
    ]
    if malformed:
        raise RuntimeError(f"Missing or malformed manifest assets for {normalized}: {malformed}")

    total_bytes = manifest_declared_total(normalized)
    bridge = progress_bridge_var.get()
    if bridge is not None and total_bytes is not None:
        bridge.declare_total(total_bytes)

    model_dir.mkdir(parents=True, exist_ok=True)
    files: list[InstalledFilePayload] = []
    for idx, (repo, src, target) in enumerate(entries):
        report_bridge_file(target, idx, len(entries))
        asset = assets_by_path[src]
        target_path = model_dir / target
        target_path.parent.mkdir(parents=True, exist_ok=True)
        payload = ensure_file_from_hf(
            repo=repo,
            candidate_paths=[src],
            target_path=target_path,
            expected_sha256=str(asset["sha256"]),
            expected_size=int(asset["size"]),
        )
        files.append(
            InstalledFilePayload(
                target=target,
                source=str(payload["path"]),
                sha256=str(payload["sha256"]),
                downloaded=bool(payload["downloaded"]),
            )
        )
    _extract_dict_if_needed(model_dir)
    report_bridge_file(entries[-1][2], len(entries), len(entries))
    return InstallPayload(
        modelId=normalized,
        directory=str(model_dir),
        fileCount=len(files),
        files=files,
        repo=entries[0][0],
    )
