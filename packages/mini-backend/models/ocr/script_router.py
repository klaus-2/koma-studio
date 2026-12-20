from __future__ import annotations

import json
import logging
from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass
from itertools import groupby
from pathlib import Path
from typing import Any, Final

import cv2
import numpy as np
import onnxruntime as ort
from PIL import Image

from core.device import get_device_info, is_low_vram_gpu, register_gpu_cache_releaser
from core.engine_idle import register_idle_cache
from core.hf_download import ensure_file_from_hf, progress_bridge_var, report_bridge_file
from core.models_store import model_is_installed, resolve_model_dir
from models.engine_cache import LruEngineCache
from models.manifests import manifest_asset_is_valid, manifest_assets_by_path, manifest_declared_total, model_entry
from models.onnx_utils import create_session_with_trt_fallback
from models.ocr.base_ocr import BaseOCR, OCRInputRegion, OCRTextResult
from models.ocr.common import ModelFilesMissingError, OcrEngineError, missing_files
from models.ocr.registry import (
    _default_model_candidates_for_language,
    get_ocr_engine_resolver,
)

logger = logging.getLogger(__name__)

OSD_ROUTER_MODEL_ID = "osd_script_router"
HIBI_GLOBAL_MODEL_ID = "hibi_global"
ROUTER_MODEL_KEYS: Final[frozenset[str]] = frozenset(
    {OSD_ROUTER_MODEL_ID, HIBI_GLOBAL_MODEL_ID}
)
_OSD_REPO = "ogkalu/image-script-identification"
OSD_ROUTER_FILES: tuple[str, ...] = ("osd_lstm.onnx", "osd_labels.json")

type ResolveEngine = Callable[[str, bool, str | None], tuple[str, BaseOCR]]


def _fallback_candidates(language: str) -> list[str]:
    return _default_model_candidates_for_language(language)


def _default_resolve_engine(
    language: str, has_gpu: bool, model_key: str | None
) -> tuple[str, BaseOCR]:
    resolver = get_ocr_engine_resolver()
    if resolver is None:
        raise RuntimeError(
            "OCR engine resolver is not registered. Import models.ocr.factory or inject resolve_engine."
        )
    return resolver(language, has_gpu, model_key)


def _osd_files() -> tuple[str, ...]:
    entry = model_entry(OSD_ROUTER_MODEL_ID)
    assets = entry.get("assets") if isinstance(entry, dict) else None
    if isinstance(assets, list) and assets:
        names = [
            str(asset.get("target") or asset.get("path") or "").strip()
            for asset in assets
            if isinstance(asset, dict)
        ]
        filtered = tuple(name for name in names if name)
        if filtered:
            return filtered
    return OSD_ROUTER_FILES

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
    "fraktur": "en",
    "common": "en",
    "vietnamese": "vi",
    "arabic": "ar",
    "thai": "th",
}

_SCRIPT_FAMILY_MAP: dict[str, tuple[str, str | None]] = {
    "japanese": ("japanese", "ja"),
    "japanese_vert": ("japanese", "ja"),
    "hangul": ("hangul", "ko"),
    "hangul_vert": ("hangul", "ko"),
    "hans": ("hans", "zh-cn"),
    "hans_vert": ("hans", "zh-cn"),
    "hant": ("hant", "zh-tw"),
    "hant_vert": ("hant", "zh-tw"),
    "cyrillic": ("cyrillic", None),
    "latin": ("latin", None),
    "fraktur": ("latin", None),
    "common": ("unknown", None),
    "vietnamese": ("latin", "vi"),
    "arabic": ("arabic", None),
    "thai": ("thai", "th"),
}

_NON_SCRIPT_LABELS: frozenset[str] = frozenset({"null", "joined", "broken", "common", "common-dn"})


@dataclass(frozen=True, slots=True)
class ScriptDetection:
    """OSD script identification that separates script family from language."""

    script: str
    unambiguous_language: str | None
    raw_label: str = ""
    confidence: float = 0.0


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
    return all((model_dir / fname).is_file() for fname in _osd_files())


def ensure_osd_router_installed() -> dict[str, Any]:
    model_dir = resolve_model_dir(OSD_ROUTER_MODEL_ID)
    if model_dir is None:
        raise RuntimeError("KOMA_MODELS_ROOT is not configured for osd_script_router.")
    osd_files = _osd_files()
    assets_by_path = manifest_assets_by_path(OSD_ROUTER_MODEL_ID)
    malformed = [f for f in osd_files if f not in assets_by_path or not manifest_asset_is_valid(assets_by_path[f])]
    if malformed:
        raise RuntimeError(f"Missing/malformed manifest assets for {OSD_ROUTER_MODEL_ID}: {malformed}")
    total_bytes = manifest_declared_total(OSD_ROUTER_MODEL_ID)
    bridge = progress_bridge_var.get()
    if bridge is not None and total_bytes is not None:
        bridge.declare_total(total_bytes)
    model_dir.mkdir(parents=True, exist_ok=True)
    files: list[dict[str, Any]] = []
    for idx, fname in enumerate(osd_files):
        report_bridge_file(fname, idx, len(osd_files))
        asset = assets_by_path[fname]
        payload = ensure_file_from_hf(
            repo=_OSD_REPO,
            candidate_paths=[fname],
            target_path=model_dir / fname,
            expected_sha256=str(asset["sha256"]),
            expected_size=int(asset["size"]),
        )
        files.append({"target": fname, **payload})
    report_bridge_file(osd_files[-1], len(osd_files), len(osd_files))
    return {"modelId": OSD_ROUTER_MODEL_ID, "directory": str(model_dir), "fileCount": len(files), "files": files}


class OsdScriptRouter:
    def __init__(self, model_dir: Path, providers: list[Any] | None = None) -> None:
        self._model_dir = model_dir
        self._providers = providers or ["CPUExecutionProvider"]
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

    def detect_script_info(self, crop_rgb: np.ndarray) -> ScriptDetection:
        if crop_rgb.size == 0:
            return ScriptDetection(script="unknown", unambiguous_language=None)
        session, labels = self._ensure_loaded()
        prepped = compute_black_white_crop(crop_rgb)
        gray = cv2.cvtColor(prepped, cv2.COLOR_RGB2GRAY) if prepped.ndim == 3 else prepped
        inp = session.get_inputs()[0]
        shape = inp.shape
        target_h = int(shape[2]) if len(shape) >= 4 and isinstance(shape[2], int) else 48
        w = max(16, int(round(gray.shape[1] * (target_h / float(max(1, gray.shape[0]))))))
        resized = cv2.resize(gray, (w, target_h), interpolation=cv2.INTER_LINEAR)
        tensor = ((resized.astype(np.float32) / 127.5) - 1.0)[None, None, :, :]
        if len(shape) >= 4 and shape[1] == 3:
            tensor = np.repeat(tensor, 3, axis=1)
        out = np.asarray(session.run(None, {inp.name: tensor})[0])
        if not out.size or out.ndim == 0 or out.shape[-1] != len(labels):
            return ScriptDetection(script="unknown", unambiguous_language=None)
        # Collapse consecutive CTC repeats before dropping blank and non-script labels.
        frames = out.reshape(-1, len(labels))
        winners = np.argmax(frames, axis=1)
        winners[~np.isfinite(frames).all(axis=1)] = -1
        votes = Counter(
            labels[idx] for idx, _ in groupby(winners)
            if idx >= 0 and labels[idx].lower() not in _NON_SCRIPT_LABELS
        )
        if not votes:
            return ScriptDetection(script="unknown", unambiguous_language=None)
        label, count = votes.most_common(1)[0]
        normalized = label.lower().removesuffix("-dn")
        script, unambiguous_lang = _SCRIPT_FAMILY_MAP.get(normalized, ("unknown", None))
        return ScriptDetection(
            script=script,
            unambiguous_language=unambiguous_lang,
            raw_label=label,
            confidence=round(count / votes.total(), 4),
        )

    def detect_script(self, crop_rgb: np.ndarray) -> str:
        info = self.detect_script_info(crop_rgb)
        normalized = info.raw_label.lower().removesuffix("-dn")
        return _SCRIPT_TO_LANGUAGE.get(normalized, "en")


_ROUTER_CACHE: LruEngineCache[Path, OsdScriptRouter] = LruEngineCache(2, exempt_mru=False)


@register_gpu_cache_releaser
def clear_script_router_cache() -> None:
    _ROUTER_CACHE.clear()


register_idle_cache("ocr_script_router", _ROUTER_CACHE)


def get_cached_script_router(model_dir: str | Path) -> OsdScriptRouter:
    resolved = Path(model_dir).expanduser().resolve()
    return _ROUTER_CACHE.get_or_build(resolved, lambda: OsdScriptRouter(resolved))


_PPOCR_V6_MEDIUM_COMPATIBLE_LANGS = frozenset({"", "auto", "zh", "zh-cn", "zh-tw", "en"})


def recommend_ocr_model_for_region(
    *,
    detected_language: str,
    bbox: tuple[int, int, int, int],
    page_size: tuple[int, int],
    has_gpu: bool,
    low_vram: bool = False,
    is_installed_fn: Any = None,
) -> str:
    check_installed = is_installed_fn or (lambda key: model_is_installed(key))
    page_w, page_h = page_size
    bw = max(1, bbox[2] - bbox[0])
    bh = max(1, bbox[3] - bbox[1])
    lang = detected_language.strip().lower()

    if (
        lang in _PPOCR_V6_MEDIUM_COMPATIBLE_LANGS
        and (bh > 0.30 * max(1, page_h) or bw > 0.50 * max(1, page_w))
        and check_installed("ppocr_v6_medium")
    ):
        return "ppocr_v6_medium"

    if lang == "ja":
        if has_gpu and not low_vram and check_installed("hayai_ocr_v2_7"):
            return "hayai_ocr_v2_7"
        if check_installed("baberu_ocr_v1_2"):
            return "baberu_ocr_v1_2"
        if check_installed("manga_ocr"):
            return "manga_ocr"
        if check_installed("ppocr_v6_manga"):
            return "ppocr_v6_manga"
        if check_installed("manga_ocr_mobile"):
            return "manga_ocr_mobile"
        if check_installed("meiki_ocr"):
            return "meiki_ocr"
        return "manga_ocr"
    if lang == "ko":
        return "pororo"
    if lang in {"zh", "zh-cn", "zh-tw"}:
        return "ppocr_v6_medium" if check_installed("ppocr_v6_medium") else "paddleocr_ch_v5"
    if lang == "ru":
        return "paddleocr"
    if lang == "en":
        return "baberu_ocr_v1_2" if check_installed("baberu_ocr_v1_2") else "paddleocr_en_v5"
    return "paddleocr_latin_v5"


class OsdScriptRouterOcrEngine(BaseOCR):
    key = OSD_ROUTER_MODEL_ID
    name = "OSD Script Router (ONNX)"
    batch_size = 8

    def __init__(
        self,
        *,
        model_dir: str | Path | None = None,
        use_gpu: bool = True,
        resolve_engine: ResolveEngine | None = None,
    ) -> None:
        resolved = Path(model_dir).expanduser().resolve() if model_dir is not None else resolve_model_dir(OSD_ROUTER_MODEL_ID)
        if resolved is None:
            raise RuntimeError("KOMA_MODELS_ROOT is not configured for osd_script_router.")
        self.model_dir = resolved
        self.use_gpu = use_gpu
        self._router: OsdScriptRouter | None = None
        self._resolve_engine = resolve_engine or _default_resolve_engine

    def _get_router(self) -> OsdScriptRouter:
        if self._router is None:
            missing = missing_files(self.model_dir, _osd_files())
            if missing:
                raise ModelFilesMissingError(self.model_dir, missing)
            self._router = OsdScriptRouter(self.model_dir)
        return self._router

    def _resolve_target_model(
        self,
        detected_language: str,
        bbox: tuple[int, int, int, int],
        page_size: tuple[int, int],
    ) -> str:
        candidate = recommend_ocr_model_for_region(
            detected_language=detected_language,
            bbox=bbox,
            page_size=page_size,
            has_gpu=self.use_gpu,
            low_vram=is_low_vram_gpu(get_device_info()),
        )
        if candidate in ROUTER_MODEL_KEYS:
            candidate = None
        selected, _engine = self._resolve_engine(detected_language, self.use_gpu, candidate)
        if not selected:
            raise RuntimeError(
                f"No installed target OCR model available for detected script '{detected_language}'."
            )
        return selected

    def _recognize(
        self,
        image: Image.Image,
        regions: list[OCRInputRegion],
        language: str = "ja",
    ) -> list[OCRTextResult]:
        _ = language
        router = self._get_router()
        rgb = image.convert("RGB")
        results: list[OCRTextResult | None] = [None] * len(regions)
        grouped: dict[tuple[str, str], list[tuple[int, OCRInputRegion]]] = {}

        for idx, region in enumerate(regions):
            x1, y1, x2, y2 = region.bbox
            crop = rgb.crop((max(0, x1), max(0, y1), min(rgb.width, x2), min(rgb.height, y2)))
            if crop.width <= 0 or crop.height <= 0:
                results[idx] = OCRTextResult.empty(region, model_key=self.key)
                continue
            detected_lang = router.detect_script(np.asarray(crop))
            target_key = self._resolve_target_model(detected_lang, region.bbox, (rgb.width, rgb.height))
            grouped.setdefault((target_key, detected_lang), []).append((idx, region))

        for (target_key, detected_lang), entries in grouped.items():
            group_regions = [region for _, region in entries]
            group_results: list[OCRTextResult] | None = None
            last_error: Exception | None = None
            candidates = [target_key] + [
                fb
                for fb in _fallback_candidates(detected_lang)
                if fb not in ROUTER_MODEL_KEYS and fb != target_key
            ]
            for candidate_key in candidates:
                try:
                    _selected, engine = self._resolve_engine(detected_lang, self.use_gpu, candidate_key)
                    group_results = engine._recognize(rgb, group_regions, language=detected_lang)
                    break
                except (ModelFilesMissingError, OcrEngineError) as exc:
                    if not getattr(exc, "model_key", None):
                        setattr(exc, "model_key", candidate_key)
                    last_error = exc
                    logger.warning(
                        "osd_script_router.target_failed_trying_fallback",
                        extra={"target": candidate_key, "language": detected_lang, "error": str(exc)},
                    )
            if group_results is None:
                if last_error is not None:
                    raise last_error
                raise RuntimeError(
                    f"No working target OCR model available for detected script '{detected_lang}'."
                )
            for (orig_idx, _), item in zip(entries, group_results, strict=False):
                results[orig_idx] = item

        return [
            item if item is not None else OCRTextResult.empty(regions[idx], model_key=self.key)
            for idx, item in enumerate(results)
        ]

    def release(self) -> None:
        self._router = None
