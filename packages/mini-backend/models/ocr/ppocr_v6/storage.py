from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from core.hf_download import ensure_file_from_hf, progress_bridge_var, report_bridge_file
from core.models_store import model_is_installed, resolve_model_dir
from models.manifests import manifest_asset_is_valid, manifest_assets_by_path, manifest_declared_total, model_entry
from models.ocr.common import InstalledFilePayload, InstallPayload, ModelsRootNotConfiguredError

PPOCR_V6_MANGA_MODEL_ID = "ppocr_v6_manga"
PPOCR_V6_MEDIUM_MODEL_ID = "ppocr_v6_medium"
PPOCR_V6_MANGA_REPO = "Kellenok/PP-OCRv6_manga"
PPOCR_V6_MEDIUM_REC_REPO = "PaddlePaddle/PP-OCRv6_medium_rec_onnx"
PPOCR_V6_MEDIUM_INFERENCE_YML_SHA256 = (
    "991b700facf5b50a7de193468207d5f4255b538dde0d312ae3b7c7a9b6873129"
)
PPOCR_V6_MEDIUM_INFERENCE_YML_SIZE = 150580
PPOCR_V6_MEDIUM_DICT_FILENAME = "ppocrv6_medium_dict.txt"
PPOCR_V6_MANGA_FILES: tuple[str, ...] = (
    "det/manga_det.onnx",
    "rec/manga_rec.onnx",
    "ppocrv6_dict.txt",
)
PPOCR_V6_MEDIUM_REC_FILES: tuple[str, ...] = (
    "inference.onnx",
    "inference.json",
    "inference.yml",
)
PPOCR_V6_MEDIUM_SHARED_FILES: tuple[str, ...] = (
    "det/manga_det.onnx",
    "ppocrv6_dict.txt",
)


def _repo_for_asset(model_id: str, src_path: str) -> str:
    if model_id == PPOCR_V6_MEDIUM_MODEL_ID and src_path.startswith("inference."):
        return PPOCR_V6_MEDIUM_REC_REPO
    return PPOCR_V6_MANGA_REPO


def _spec_entries(model_id: str) -> list[tuple[str, str, str]]:
    entry = model_entry(model_id)
    assets = entry.get("assets") if isinstance(entry, dict) else None
    if not isinstance(assets, list):
        return []
    specs: list[tuple[str, str, str]] = []
    for asset in assets:
        if not isinstance(asset, dict):
            continue
        src = str(asset.get("path") or "").strip()
        target = str(asset.get("target") or src).strip()
        repo = str(asset.get("repo") or _repo_for_asset(model_id, src)).strip()
        if repo and src and target:
            specs.append((repo, src, target))
    return specs


def resolve_ppocr_v6_model_dir(model_id: str) -> Path | None:
    return resolve_model_dir(model_id.strip().lower())


def ppocr_v6_runtime_ready(model_id: str) -> bool:
    normalized = model_id.strip().lower()
    entries = _spec_entries(normalized)
    model_dir = resolve_ppocr_v6_model_dir(normalized)
    if not entries or model_dir is None or not model_is_installed(normalized):
        return False
    if normalized == PPOCR_V6_MEDIUM_MODEL_ID:
        has_core = (model_dir / "inference.onnx").is_file() and (model_dir / "det/manga_det.onnx").is_file()
        has_dict_source = (
            (model_dir / PPOCR_V6_MEDIUM_DICT_FILENAME).is_file()
            or (model_dir / "inference.yml").is_file()
            or (model_dir / "ppocrv6_dict.txt").is_file()
        )
        return has_core and has_dict_source
    return all((model_dir / target).is_file() for _, _, target in entries)


def _parse_character_dict_from_yml(yml_text: str) -> list[str]:
    try:
        import yaml  # pyright: ignore[reportMissingModuleSource]

        parsed: Any = yaml.safe_load(yml_text)
        chars = (
            (parsed.get("PostProcess") or {}).get("character_dict")
            if isinstance(parsed, dict)
            else None
        )
        if isinstance(chars, list) and chars:
            return [str(c) for c in chars]
    except Exception:
        pass

    # Zero-dependency fallback for simple YAML list under `character_dict:`
    chars_out: list[str] = []
    in_dict = False
    for raw_line in yml_text.splitlines():
        stripped = raw_line.strip()
        if not in_dict:
            if stripped == "character_dict:":
                in_dict = True
            continue
        if stripped.startswith("- "):
            item = stripped[2:].strip()
            if len(item) >= 2 and item[0] == item[-1] and item[0] in {"'", '"'}:
                item = item[1:-1]
            chars_out.append(item)
        elif stripped and not stripped.startswith("#"):
            break
    return chars_out


def ensure_ppocr_v6_medium_dict(model_dir: Path) -> Path:
    """Ensure ppocrv6_medium_dict.txt (18,708 chars) exists, auto-fetching inference.yml if needed."""
    dict_txt = model_dir / PPOCR_V6_MEDIUM_DICT_FILENAME
    if dict_txt.is_file():
        existing_lines = dict_txt.read_text(encoding="utf-8", errors="replace").splitlines()
        if len(existing_lines) >= 18000:
            return dict_txt

    inf_yml = model_dir / "inference.yml"
    if not inf_yml.is_file():
        try:
            ensure_file_from_hf(
                repo=PPOCR_V6_MEDIUM_REC_REPO,
                candidate_paths=["inference.yml"],
                target_path=inf_yml,
                expected_sha256=PPOCR_V6_MEDIUM_INFERENCE_YML_SHA256,
                expected_size=PPOCR_V6_MEDIUM_INFERENCE_YML_SIZE,
            )
        except Exception:
            fallback_dict = model_dir / "ppocrv6_dict.txt"
            if fallback_dict.is_file():
                return fallback_dict
            raise

    chars = _parse_character_dict_from_yml(inf_yml.read_text(encoding="utf-8"))
    if not chars:
        raise RuntimeError(f"Could not extract PostProcess.character_dict from {inf_yml}")

    tmp_path = dict_txt.with_suffix(".txt.tmp")
    tmp_path.write_text("\n".join(chars) + "\n", encoding="utf-8")
    tmp_path.replace(dict_txt)
    return dict_txt


def _extract_dict_if_needed(model_dir: Path) -> None:
    if (model_dir / "inference.yml").is_file():
        try:
            ensure_ppocr_v6_medium_dict(model_dir)
            return
        except Exception:
            pass
    inf_json = model_dir / "inference.json"
    dict_txt = model_dir / PPOCR_V6_MEDIUM_DICT_FILENAME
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
    entries = _spec_entries(normalized)
    if not entries:
        raise RuntimeError(f"Missing manifest assets for {normalized}")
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
