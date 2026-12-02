from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any

import cv2
import numpy as np
import onnxruntime as ort
from PIL import Image

from core.device import get_device_info, get_onnx_execution_providers, register_gpu_cache_releaser
from core.engine_idle import register_idle_cache
from core.hf_download import ensure_file_from_hf, progress_bridge_var, report_bridge_file
from core.models_store import model_is_installed, resolve_model_dir
from models.engine_cache import LruEngineCache
from models.manifests import manifest_asset_is_valid, manifest_assets_by_path, manifest_declared_total
from models.onnx_utils import create_session_with_trt_fallback

logger = logging.getLogger(__name__)

OSD_ROUTER_MODEL_ID = "osd_script_router"
_OSD_REPO = "ogkalu/image-script-identification"
_OSD_FILES: tuple[str, ...] = ("osd_lstm.onnx", "osd_labels.json")

_SCRIPT_TO_LANGUAGE: dict[str, str] = {
    "japanese": "ja",
    "japanese_vert": "ja",
    "hangul": "ko",
    "hangul_vert": "ko",
    "hans": "zh",
    "hans_vert": "zh",
    "hant": "zh-tw",
    "hant_vert": "zh-tw",
    "cyrillic": "ru",
    "latin": "en",
    "vietnamese": "vi",
    "arabic": "ar",
    "thai": "th",
}


def compute_black_white_crop(crop_rgb: np.ndarray) -> np.ndarray:
    if crop_rgb.size == 0:
        return crop_rgb
    work = crop_rgb
    h, w = work.shape[:2]
    if h > w * 1.4:
        work = cv2.rotate(work, cv2.ROTATE_90_COUNTERCLOCKWISE)
    gray = cv2.cvtColor(work, cv2.COLOR_RGB2GRAY) if work.ndim == 3 else work
    border = np.concatenate([gray[0, :], gray[-1, :], gray[:, 0], gray[:, -1]])
    border_mean = float(np.mean(border))
    center = gray[max(0, gray.shape[0] // 4) : max(1, (gray.shape[0] * 3) // 4), :]
    center_mean = float(np.mean(center)) if center.size else border_mean
    if border_mean < 110.0 and center_mean > border_mean + 20.0:
        gray = 255 - gray
    if work.ndim == 3:
        return cv2.cvtColor(gray, cv2.COLOR_GRAY2RGB)
    return gray


def osd_router_runtime_ready() -> bool:
    model_dir = resolve_model_dir(OSD_ROUTER_MODEL_ID)
    if model_dir is None or not model_is_installed(OSD_ROUTER_MODEL_ID):
        return False
    return all((model_dir / fname).is_file() for fname in _OSD_FILES)


def ensure_osd_router_installed() -> dict[str, Any]:
    model_dir = resolve_model_dir(OSD_ROUTER_MODEL_ID)
    if model_dir is None:
        raise RuntimeError("KOMA_MODELS_ROOT is not configured for osd_script_router.")
    assets_by_path = manifest_assets_by_path(OSD_ROUTER_MODEL_ID)
    malformed = [f for f in _OSD_FILES if f not in assets_by_path or not manifest_asset_is_valid(assets_by_path[f])]
    if malformed:
        raise RuntimeError(f"Missing/malformed manifest assets for {OSD_ROUTER_MODEL_ID}: {malformed}")
    total_bytes = manifest_declared_total(OSD_ROUTER_MODEL_ID)
    bridge = progress_bridge_var.get()
    if bridge is not None and total_bytes is not None:
        bridge.declare_total(total_bytes)
    model_dir.mkdir(parents=True, exist_ok=True)
    files: list[dict[str, Any]] = []
    for idx, fname in enumerate(_OSD_FILES):
        report_bridge_file(fname, idx, len(_OSD_FILES))
        asset = assets_by_path[fname]
        payload = ensure_file_from_hf(
            repo=_OSD_REPO,
            candidate_paths=[fname],
            target_path=model_dir / fname,
            expected_sha256=str(asset["sha256"]),
            expected_size=int(asset["size"]),
        )
        files.append({"target": fname, **payload})
    report_bridge_file(_OSD_FILES[-1], len(_OSD_FILES), len(_OSD_FILES))
    return {"modelId": OSD_ROUTER_MODEL_ID, "directory": str(model_dir), "fileCount": len(files), "files": files}


class OsdScriptRouter:
    def __init__(self, model_dir: Path, providers: list[Any] | None = None) -> None:
        self._model_dir = model_dir
        self._providers = providers or list(get_onnx_execution_providers(get_device_info()))
        self._session: ort.InferenceSession | None = None
        self._labels: list[str] = []

    def _ensure_loaded(self) -> tuple[ort.InferenceSession, list[str]]:
        if self._session is None:
            self._session = create_session_with_trt_fallback(
                str(self._model_dir / "osd_lstm.onnx"),
                self._providers,
            )
            labels_path = self._model_dir / "osd_labels.json"
            self._labels = list(json.loads(labels_path.read_text(encoding="utf-8"))) if labels_path.is_file() else []
        return self._session, self._labels

    def detect_script(self, crop_rgb: np.ndarray) -> str:
        session, labels = self._ensure_loaded()
        prepped = compute_black_white_crop(crop_rgb)
        gray = cv2.cvtColor(prepped, cv2.COLOR_RGB2GRAY) if prepped.ndim == 3 else prepped
        inp = session.get_inputs()[0]
        shape = inp.shape
        target_h = int(shape[2]) if len(shape) >= 4 and isinstance(shape[2], int) else 48
        w = max(16, int(round(gray.shape[1] * (target_h / float(max(1, gray.shape[0]))))))
        resized = cv2.resize(gray, (w, target_h), interpolation=cv2.INTER_LINEAR)
        tensor = (resized.astype(np.float32) / 255.0)[None, None, :, :]
        if len(shape) >= 4 and shape[1] == 3:
            tensor = np.repeat(tensor, 3, axis=1)
        out = np.asarray(session.run(None, {inp.name: tensor})[0])
        logits = out.reshape(-1)
        idx = int(np.argmax(logits))
        label = labels[idx] if idx < len(labels) else "Latin"
        normalized = label.lower().removesuffix("-dn")
        return _SCRIPT_TO_LANGUAGE.get(normalized, "en")


_ROUTER_CACHE: LruEngineCache[str, OsdScriptRouter] = LruEngineCache(2, exempt_mru=False)


@register_gpu_cache_releaser
def clear_script_router_cache() -> None:
    _ROUTER_CACHE.clear()


register_idle_cache("ocr_script_router", _ROUTER_CACHE)


def recommend_ocr_model_for_region(
    *,
    detected_language: str,
    bbox: tuple[int, int, int, int],
    page_size: tuple[int, int],
    has_gpu: bool,
    is_installed_fn: Any = None,
) -> str:
    check_installed = is_installed_fn or (lambda key: model_is_installed(key))
    page_w, page_h = page_size
    bw = max(1, bbox[2] - bbox[0])
    bh = max(1, bbox[3] - bbox[1])
    if (bh > 0.30 * max(1, page_h) or bw > 0.50 * max(1, page_w)) and check_installed("ppocr_v6_medium"):
        return "ppocr_v6_medium"

    lang = detected_language.lower()
    if lang == "ja":
        if has_gpu and check_installed("hayai_ocr_v2_7"):
            return "hayai_ocr_v2_7"
        if check_installed("baberu_ocr_v1_2"):
            return "baberu_ocr_v1_2"
        if check_installed("ppocr_v6_manga"):
            return "ppocr_v6_manga"
        return "meiki_ocr" if check_installed("meiki_ocr") else "manga_ocr"
    if lang == "ko":
        return "pororo"
    if lang in {"zh", "zh-cn", "zh-tw"}:
        return "ppocr_v6_medium" if check_installed("ppocr_v6_medium") else "paddleocr_ch_v5"
    if lang == "ru":
        return "paddleocr"
    return "paddleocr_en_v5" if lang == "en" else "paddleocr_latin_v5"
