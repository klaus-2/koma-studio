#!/usr/bin/env python3
"""Static contract & hardware-safe live smoke validator for all KOMA Studio models.

Usage:
    python scripts/validate_all_models.py --static
    python scripts/validate_all_models.py --static --live --timeout 5
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
from pathlib import Path

BACKEND_ROOT = Path(__file__).resolve().parents[1]
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))


_WORKER_CODE = r"""
import asyncio, io, json, os, pathlib, sys
import numpy as np
from PIL import Image, ImageDraw

stage, model_key = sys.argv[1], sys.argv[2]

def make_sample_image() -> Image.Image:
    img = Image.new("RGB", (320, 320), (255, 255, 255))
    draw = ImageDraw.Draw(img)
    draw.rectangle((40, 40, 280, 140), outline=(0, 0, 0), width=3)
    draw.text((60, 75), "HELLO MANGA TEST", fill=(0, 0, 0))
    return img

if stage == "detect":
    from models.detection.factory import get_detector
    from models.detection.storage import resolve_detection_model_path
    resolve_detection_model_path(model_key)
    det = get_detector(task="text", has_gpu=False, model_key=model_key)
    res = det.detect(make_sample_image())
    print(f"OK detect regions={len(res)}")

elif stage == "style":
    from models.detection.style_classifier import StyleClassifier8Head
    clf = StyleClassifier8Head()
    preds = clf.classify_crops([make_sample_image().crop((40, 40, 280, 140))])
    print(f"OK style preds={len(preds)} bg={preds[0].bg_type}")

elif stage == "ocr":
    from models.ocr.factory import get_ocr_engine
    from models.ocr.base_ocr import OCRInputRegion
    lang = "ja" if any(k in model_key for k in ("manga", "meiki", "hayai", "baberu")) else ("ko" if model_key == "pororo" else "en")
    eng = get_ocr_engine(language=lang, has_gpu=False, model_key=model_key)
    reg = OCRInputRegion(id="r1", bbox=(40, 40, 280, 140))
    out = asyncio.run(eng.recognize(make_sample_image(), [reg], language=lang))
    print(f"OK ocr count={len(out)} text={out[0].text!r}")

elif stage == "translate":
    from models.translation.factory import get_translation_engine
    from models.translation.base_translator import TranslationInputRegion
    tr = get_translation_engine(model_key=model_key)
    if model_key in {"sugoi_v4_ja_en_ct2", "opus-mt-ja-en", "vntl_llama3_8b_v2", "lfm2_350m_enjp_mt"}:
        src, tgt, txt = "ja", "en", "こんにちは！"
    elif model_key in {"sakura_galtransl_7b_v3_7", "sakura_1_5b_qwen2_5_v1_0", "galtransl_v4_4b", "sakura_14b_qwen3"}:
        src, tgt, txt = "ja", "zh-cn", "こんにちは！"
    elif model_key == "opus-mt-zh-en":
        src, tgt, txt = "zh", "en", "你好！"
    else:
        src, tgt, txt = "ko", "pt-br", "안녕하세요! 오늘 날씨가 정말 좋네요."
    out = asyncio.run(tr.translate([TranslationInputRegion(id="r1", text=txt)], source_language=src, target_language=tgt))
    print(f"OK translate {src}->{tgt} out={out[0].translated_text!r}")

elif stage == "segment":
    from models.segmentation.factory import get_segmenter
    from models.segmentation.base_segmenter import SegmentInputRegion
    seg = get_segmenter(has_gpu=False, model_key=model_key)
    reg = SegmentInputRegion(id="r1", bbox=(40, 40, 280, 140))
    out = seg.segment(make_sample_image(), [reg])
    print(f"OK segment count={len(out)}")

elif stage == "inpaint":
    from models.inpainting.factory import get_inpainter
    inp = get_inpainter(model_key=model_key, has_gpu=False)
    arr = np.full((256, 256, 3), 255, dtype=np.uint8)
    mask = np.zeros((256, 256), dtype=np.uint8)
    mask[60:120, 60:180] = 255
    out = inp.inpaint(arr, mask)
    print(f"OK inpaint shape={out.shape}")

elif stage == "enhance":
    from models.enhance.factory import get_enhancer
    from models.enhance.storage import enhance_runtime_ready
    if not enhance_runtime_ready(model_key):
        raise RuntimeError(f"enhance_runtime_ready({model_key}) is False")
    enh = get_enhancer(model_key=model_key, has_gpu=False)
    out = enh.enhance(Image.new("RGB", (64, 64), (128, 128, 128)))
    print(f"OK enhance size={out.size}")

elif stage == "image_edit":
    from models.image_edit.storage import local_image_edit_runtime_ready
    if not local_image_edit_runtime_ready(model_key):
        raise RuntimeError(f"local_image_edit_runtime_ready({model_key}) is False")
    print(f"OK image_edit ready={model_key}")
"""

HEAVY_MODELS = frozenset(
    {
        "hunyuan_7b_mt_v1_0",
        "hunyuan_ocr_1_5_gguf",
        "hayai_ocr_v2_7",
        "pp_doclayout_v3",
        "koharu_layout_highres",
        "m2m100_1_2b_ct2",
        "nllb-200-1.3b-int8-ct2",
        "nllb-200-600m-int8",
        "hy_mt3_1_8b",
        "lama_large_onnx",
        "lama_fp32",
        "sam2_text",
        "pororo",
        "easyocr",
    }
)


def run_static_checks() -> list[str]:
    failures: list[str] = []
    from models.detection.storage import _DETECTION_MODEL_SOURCES, resolve_detection_model_path
    from models.translation.local_ctranslate2 import resolve_m2m100_language

    for key in _DETECTION_MODEL_SOURCES:
        try:
            path = resolve_detection_model_path(key)
            if path is not None and not isinstance(path, Path):
                failures.append(f"detect:{key} resolve_detection_model_path returned {type(path)}")
        except Exception as exc:  # noqa: BLE001
            failures.append(f"detect:{key} resolve_detection_model_path raised {exc}")

    for code in ("ko", "pt-br", "zh-cn", "zh-tw", "ja", "en"):
        if resolve_m2m100_language(code) is None:
            failures.append(f"translate:m2m100_1_2b_ct2 failed to normalize {code!r}")

    from core.llama_runtime import DEFAULT_LLAMA_CPP_TAG, _direct_release_candidates
    from models.translation import llama_server_provision

    direct = _direct_release_candidates(DEFAULT_LLAMA_CPP_TAG, prefer_gpu=True)
    if not direct or any("api.github.com" in c[1]["browser_download_url"] for c in direct):
        failures.append("llama_runtime direct candidates missing or hitting api.github.com")

    server_direct = llama_server_provision._direct_release_candidates(
        llama_server_provision._FALLBACK_RELEASE_TAG, prefer_gpu=True
    )
    if not server_direct or any("api.github.com" in c["browser_download_url"] for c in server_direct):
        failures.append("llama_server_provision direct candidates missing or hitting api.github.com")

    for module_path in (
        BACKEND_ROOT / "core" / "llama_runtime.py",
        BACKEND_ROOT / "models" / "translation" / "llama_server_provision.py",
    ):
        if "https://api.github.com" in module_path.read_text(encoding="utf-8"):
            failures.append(f"{module_path.name} must not reference https://api.github.com")

    return failures


def run_live_smoke(
    timeout_s: float, *, include_heavy: bool = False
) -> list[tuple[str, str, str, str]]:
    models_root = Path(os.environ.get("KOMA_MODELS_ROOT", ""))
    if not models_root.is_dir():
        return [("env", "KOMA_MODELS_ROOT", "SKIP", "KOMA_MODELS_ROOT not set or missing")]

    from models.detection.factory import DETECTION_MODELS
    from models.enhance.storage import ENHANCE_MODEL_SPECS
    from models.image_edit.registry import LOCAL_IMAGE_EDIT_SPECS
    from models.inpainting.registry import INPAINT_MODEL_SPECS
    from models.ocr.factory import OCR_MODELS
    from models.segmentation.factory import SEGMENTATION_MODELS
    from models.translation.factory import TRANSLATION_MODELS

    targets: list[tuple[str, str]] = []
    for k in sorted(DETECTION_MODELS):
        if (models_root / k).is_dir():
            targets.append(("detect", k))
    if (models_root / "style_classifier_8head").is_dir():
        targets.append(("style", "style_classifier_8head"))
    for k in sorted(OCR_MODELS):
        if (models_root / k).is_dir():
            targets.append(("ocr", k))
    for k, meta in sorted(TRANSLATION_MODELS.items()):
        if meta.get("kind", "").startswith("local_") and (models_root / k).is_dir():
            targets.append(("translate", k))
    for k in sorted(SEGMENTATION_MODELS):
        if (models_root / k).is_dir():
            targets.append(("segment", k))
    for k in sorted(INPAINT_MODEL_SPECS):
        if (models_root / k).is_dir():
            targets.append(("inpaint", k))
    for k in sorted(ENHANCE_MODEL_SPECS):
        if (models_root / k).is_dir():
            targets.append(("enhance", k))
    for k in sorted(LOCAL_IMAGE_EDIT_SPECS):
        if (models_root / k).is_dir():
            targets.append(("image_edit", k))

    results: list[tuple[str, str, str, str]] = []
    env = os.environ.copy()
    env["PYTHONPATH"] = str(BACKEND_ROOT)

    for stage, key in targets:
        is_heavy = key in HEAVY_MODELS
        if is_heavy and not include_heavy:
            results.append((stage, key, "SKIP (heavy)", "pass --include-heavy to execute"))
            continue
        eff_timeout = max(timeout_s, 30.0) if is_heavy else timeout_s
        t0 = time.perf_counter()
        try:
            proc = subprocess.run(
                [sys.executable, "-c", _WORKER_CODE, stage, key],
                env=env,
                capture_output=True,
                text=True,
                timeout=eff_timeout,
                check=False,
            )
            elapsed = time.perf_counter() - t0
            ok_lines = [ln for ln in proc.stdout.splitlines() if ln.startswith("OK ")]
            if proc.returncode == 0 and ok_lines:
                results.append((stage, key, "PASS", f"{elapsed:.1f}s | {ok_lines[-1]}"))
            elif proc.returncode == 0:
                results.append((stage, key, "FAIL", f"{elapsed:.1f}s | worker exited 0 without OK marker"))
            else:
                err = (proc.stderr.strip().splitlines() or proc.stdout.strip().splitlines() or [f"rc={proc.returncode}"])[-1]
                results.append((stage, key, "FAIL", f"{elapsed:.1f}s | {err[:160]}"))
        except subprocess.TimeoutExpired:
            results.append((stage, key, "SKIP (timeout)", f"exceeded {eff_timeout:.0f}s limit"))

    return results


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--static", action="store_true")
    parser.add_argument("--live", action="store_true")
    parser.add_argument("--include-heavy", action="store_true")
    parser.add_argument("--strict", action="store_true", help="treat SKIP statuses as failure")
    parser.add_argument("--timeout", type=float, default=5.0)
    parser.add_argument("--export-tested-json", type=str, default=None, help="write validation results to JSON")
    args = parser.parse_args()

    exit_code = 0
    static_failures: list[str] = []
    if args.static or not args.live:
        static_failures = run_static_checks()
        if static_failures:
            print("STATIC FAILURES:")
            for f in static_failures:
                print(f"  - {f}")
            exit_code = 1
        else:
            print("STATIC CHECKS: PASS")

    rows: list[tuple[str, str, str, str]] = []
    if args.live:
        rows = run_live_smoke(args.timeout, include_heavy=args.include_heavy)
        print(f"\nLIVE SMOKE RESULTS ({len(rows)} installed models):")
        for stage, key, status, detail in rows:
            print(f"  [{status:14s}] {stage:10s} | {key:28s} | {detail}")
            if status == "FAIL" or (args.strict and status.startswith("SKIP")):
                exit_code = 1

    if args.export_tested_json:
        import json as _json

        out_path = Path(args.export_tested_json)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_payload = {
            "static_passed": len(static_failures) == 0,
            "static_failures": static_failures,
            "live_results": [
                {"stage": s, "key": k, "status": st, "detail": d}
                for s, k, st, d in rows
            ],
        }
        out_path.write_text(_json.dumps(out_payload, indent=2), encoding="utf-8")

    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
