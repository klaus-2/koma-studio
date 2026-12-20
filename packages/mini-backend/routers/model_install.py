from __future__ import annotations

import asyncio
import logging
from typing import Any
from urllib.parse import urlsplit

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from core.device import get_device_info
from core.download_jobs import ERROR_CANCELLED, ERROR_UNKNOWN, STATE_READY, get_job_manager
from core.hf_download import (
    ChecksumMismatchError,
    download_file,
    progress_bridge_var,
    report_bridge_file,
    sha256_file,
)
from core.models_store import (
    is_valid_model_id,
    model_assets_satisfied,
    model_is_installed,
    resolve_model_dir,
    write_install_marker,
)
from core.url_policy import DownloadUrlPolicyError, validate_download_url
from core.languages import normalize_language_code
from models.detection.storage import ensure_detection_model_installed
from models.enhance.storage import ENHANCE_MODEL_SPECS, ensure_enhance_model_installed
from models.image_edit import (
    LOCAL_IMAGE_EDIT_MODEL_IDS,
    ensure_local_image_edit_model_installed,
)
from models.inpainting.storage import ensure_inpainting_model_installed
from models.ocr.easyocr.storage import (
    declare_easyocr_total,
    ensure_easyocr_models_installed,
    resolve_easyocr_languages_for_source,
)
from models.ocr.glm_ocr_onnx.storage import ensure_glm_ocr_onnx_installed
from models.ocr.meiki.storage import ensure_meiki_models_installed
from models.ocr.manga_ocr.storage import ensure_manga_ocr_models_installed
from models.ocr.paddleocr_vl_manga.storage import ensure_paddleocr_vl_manga_installed
from models.ocr.paddleocr.storage import ensure_paddleocr_models_installed
from models.ocr.pororo.storage import ensure_pororo_models_installed
from models.ocr.baberu import ensure_baberu_models_installed
from models.ocr.charspot import ensure_charspot_models_installed
from models.ocr.hayai import ensure_hayai_models_installed
from models.ocr.hunyuan_gguf import ensure_hunyuan_ocr_gguf_installed
from models.ocr.manga_ocr_mobile import ensure_manga_ocr_mobile_installed
from models.ocr.ppocr_v6 import (
    PPOCR_V6_MANGA_MODEL_ID,
    PPOCR_V6_MEDIUM_MODEL_ID,
    ensure_ppocr_v6_installed,
)
from models.ocr.script_router import OSD_ROUTER_MODEL_ID, ensure_osd_router_installed
from models.ocr.transformers_vlm.storage import ensure_transformers_vlm_model_installed
from models.segmentation.storage import ensure_segmentation_model_installed
from models.translation.local_storage import ensure_local_translation_model_installed


logger = logging.getLogger(__name__)

router = APIRouter(tags=["model-install"])

_GENERIC_DOWNLOAD_MAX_BYTES = 32 * 1024**3


class EasyOCRInstallRequest(BaseModel):
    source_language: str | None = None


class PororoInstallRequest(BaseModel):
    source_language: str | None = None


class MangaOCRInstallRequest(BaseModel):
    source_language: str | None = None


class PaddleOCRInstallRequest(BaseModel):
    model_id: str | None = None


class InpaintingInstallRequest(BaseModel):
    model_id: str | None = None


class SegmentationInstallRequest(BaseModel):
    model_id: str | None = None


class ManagedModelInstallRequest(BaseModel):
    model_id: str
    source_language: str | None = None


def _pororo_languages_for_source(language: str | None) -> list[str]:
    if not language:
        return ["ko"]

    normalized = normalize_language_code(language or "ko", default="ko", allow_auto=False)
    if normalized in {"ko", "en"}:
        return [normalized]
    return ["ko"]


def _download_generic_model(model_id: str, extras: dict[str, Any]) -> dict[str, Any]:
    enhance_spec = ENHANCE_MODEL_SPECS.get(model_id)
    pinned_url = str(enhance_spec.get("url") or "").strip() if enhance_spec is not None else ""
    url = pinned_url or str(extras.get("download_url") or "").strip()
    if not url:
        raise RuntimeError(f"Invalid managed model: {model_id}")

    try:
        url = validate_download_url(url)
    except DownloadUrlPolicyError as exc:
        raise RuntimeError(str(exc)) from exc
    parts = urlsplit(url)

    try:
        declared_bytes = int(extras.get("expected_download_bytes") or 0)
    except (TypeError, ValueError):
        declared_bytes = 0
    max_bytes = declared_bytes if declared_bytes > 0 else _GENERIC_DOWNLOAD_MAX_BYTES

    target_dir = resolve_model_dir(model_id)
    if target_dir is None:
        raise RuntimeError("KOMA_MODELS_ROOT is not configured for managed installs.")

    expected_sha = str(extras.get("checksum_sha256") or "").strip() or None
    if expected_sha is not None and set(expected_sha) == {"0"}:
        raise RuntimeError("Checksum placeholder is not allowed for direct model downloads.")
    if enhance_spec is not None:
        pinned_sha = str(enhance_spec.get("sha256") or "").strip().lower()
        if pinned_sha:
            expected_sha = pinned_sha
        target_name = str(enhance_spec.get("target") or "model.onnx")
    elif parts.path.lower().endswith(".onnx"):
        target_name = "model.onnx"
    else:
        target_name = "model.bin"
    target_path = target_dir / target_name
    bridge = progress_bridge_var.get()
    if bridge is not None and declared_bytes > 0:
        bridge.declare_total(declared_bytes)
    report_bridge_file(target_path.name, 0, 1)

    if target_path.exists() and expected_sha:
        if bridge is not None:
            bridge.report_phase("verifying")
        current = sha256_file(target_path)
        if current.lower() == expected_sha.lower():
            if bridge is not None:
                try:
                    cached_size = target_path.stat().st_size
                except OSError:
                    cached_size = 0
                if cached_size > 0:
                    bridge.report_download(str(target_path), cached_size)
            report_bridge_file(target_path.name, 1, 1)
            return {
                "target": str(target_path),
                "sha256": current,
                "downloaded": False,
            }

    download_file(url, target_path, max_bytes=max_bytes)
    bridge = progress_bridge_var.get()
    if bridge is not None:
        bridge.report_phase("verifying")
        bridge.raise_if_cancelled()
    actual = sha256_file(target_path)
    if expected_sha and actual.lower() != expected_sha.lower():
        target_path.unlink(missing_ok=True)
        raise ChecksumMismatchError(
            f"Invalid SHA256 checksum for '{model_id}'.",
            expected=expected_sha,
            got=actual,
        )

    report_bridge_file(target_path.name, 1, 1)
    return {"target": str(target_path), "sha256": actual, "downloaded": True}


def is_backend_managed_model(model_id: str) -> bool:
    normalized = (model_id or "").strip().lower()
    if not normalized:
        return False
    managed = {
        "easyocr", "pororo", "manga_ocr",
        "paddleocr", "paddleocr_en_v5", "paddleocr_latin_v5", "paddleocr_ch_v5",
        "aot", "lama_manga", "opencv_lama", "lama_fp32", "lama_large_onnx",
        "lama_manga_int8", "migan_onnx",
        "waifu2x_swin_unet_art_scan_2x", "waifu2x_swin_unet_art_scan_4x",
        "waifu2x_swin_unet_art_2x", "real_cugan_se_2x", "clear_reality_v1_4x",
        "anime_sharp_v4_2x", "scunet_denoise_1x",
        "baka_content_cc", "ctd_text_seg", "comic_text_mask",
        "koharu_text_sam_ts_l", "sam2_text",
        "comic_text_detector", "font_rtdetr_v2", "yolo_bubble",
        "koharu_layout_highres", "split_detector_cpu", "ysgyolo_obb",
        "style_classifier_8head", "meiki_ocr", "paddleocr_vl_manga",
        "got_ocr2", "qwen2_5_vl_3b", "mangalmm", "rolmocr", "glm_ocr_onnx",
        "sugoi_v4_ja_en_ct2", "m2m100_1_2b_ct2", "vntl_llama3_8b_v2",
        "lfm2_350m_enjp_mt", "sakura_galtransl_7b_v3_7",
        "sakura_1_5b_qwen2_5_v1_0", "hunyuan_7b_mt_v1_0", "hy_mt3_1_8b",
        "index_translate_9b", "hy_mt3_7b", "hy_mt3_30b_a3b", "gemma4_e4b_mt", "gemma4_12b_mt",
        "gemma4_26b_a4b_mt", "qwen3_8b_mt", "eurollm_9b_2512",
        "translategemma_4b", "hunyuan_mt_chimera_7b", "galtransl_v4_4b",
        "sakura_14b_qwen3", "opus-mt-ja-en", "opus-mt-zh-en", "nllb-200-3.3b",
        "nllb-200-600m-int8", "nllb-200-1.3b", "nllb-200-1.3b-int8-ct2",
        "pp_doclayout_v3", "paddleocr_vl_1_5", "paddleocr_vl_1_6",
        "qwen3_vl_4b", "osd_script_router", "baberu_ocr_v1_2",
        "hayai_ocr_v2_7", "ppocr_v6_manga", "ppocr_v6_medium",
        "hunyuan_ocr_1_5_gguf", "manga_ocr_mobile", "manga_ocr_charspot",
    }
    return normalized in managed or normalized in LOCAL_IMAGE_EDIT_MODEL_IDS


def _dispatch_managed_model(
    normalized_model_id: str,
    model_id: str,
    source_language: str | None,
    extras: dict[str, Any] | None = None,
) -> dict[str, Any]:

    if normalized_model_id == "easyocr":
        declare_easyocr_total(resolve_easyocr_languages_for_source(source_language))
        device = get_device_info()
        return ensure_easyocr_models_installed(
            languages=resolve_easyocr_languages_for_source(source_language),
            use_gpu=device.has_gpu,
        )
    if normalized_model_id == "pororo":
        return ensure_pororo_models_installed(languages=_pororo_languages_for_source(source_language))
    if normalized_model_id == "manga_ocr":
        return ensure_manga_ocr_models_installed()
    if normalized_model_id in {"paddleocr", "paddleocr_en_v5", "paddleocr_latin_v5", "paddleocr_ch_v5"}:
        return ensure_paddleocr_models_installed(normalized_model_id)
    if normalized_model_id in {
        "aot",
        "lama_manga",
        "opencv_lama",
        "lama_fp32",
        "lama_large_onnx",
        "lama_manga_int8",
        "migan_onnx",
    }:
        return ensure_inpainting_model_installed(normalized_model_id)
    if normalized_model_id in {
        "waifu2x_swin_unet_art_scan_2x",
        "waifu2x_swin_unet_art_scan_4x",
        "waifu2x_swin_unet_art_2x",
        "real_cugan_se_2x",
        "clear_reality_v1_4x",
        "anime_sharp_v4_2x",
        "scunet_denoise_1x",
    }:
        return ensure_enhance_model_installed(normalized_model_id)
    if normalized_model_id in {
        "baka_content_cc",
        "ctd_text_seg",
        "comic_text_mask",
        "koharu_text_sam_ts_l",
        "sam2_text",
    }:
        return ensure_segmentation_model_installed(normalized_model_id)
    if normalized_model_id in {
        "comic_text_detector",
        "font_rtdetr_v2",
        "yolo_bubble",
        "koharu_layout_highres",
        "split_detector_cpu",
        "ysgyolo_obb",
        "style_classifier_8head",
    }:
        return ensure_detection_model_installed(normalized_model_id)
    if normalized_model_id == "meiki_ocr":
        return ensure_meiki_models_installed()
    if normalized_model_id == "paddleocr_vl_manga":
        return ensure_paddleocr_vl_manga_installed()
    if normalized_model_id in {"got_ocr2", "qwen2_5_vl_3b", "mangalmm", "rolmocr"}:
        return ensure_transformers_vlm_model_installed(normalized_model_id)
    if normalized_model_id == "glm_ocr_onnx":
        return ensure_glm_ocr_onnx_installed()
    if normalized_model_id in {
        "sugoi_v4_ja_en_ct2",
        "m2m100_1_2b_ct2",
        "vntl_llama3_8b_v2",
        "lfm2_350m_enjp_mt",
        "sakura_galtransl_7b_v3_7",
        "sakura_1_5b_qwen2_5_v1_0",
        "hunyuan_7b_mt_v1_0",
        "hy_mt3_1_8b",
        "index_translate_9b",
        "hy_mt3_7b",
        "hy_mt3_30b_a3b",
        "gemma4_e4b_mt",
        "gemma4_12b_mt",
        "gemma4_26b_a4b_mt",
        "qwen3_8b_mt",
        "eurollm_9b_2512",
        "translategemma_4b",
        "hunyuan_mt_chimera_7b",
        "galtransl_v4_4b",
        "sakura_14b_qwen3",
        "opus-mt-ja-en",
        "opus-mt-zh-en",
        "nllb-200-3.3b",
        "nllb-200-600m-int8",
        "nllb-200-1.3b",
        "nllb-200-1.3b-int8-ct2",
    }:
        return ensure_local_translation_model_installed(normalized_model_id)
    if normalized_model_id == "pp_doclayout_v3":
        return ensure_detection_model_installed(normalized_model_id)
    if normalized_model_id in {"paddleocr_vl_1_5", "paddleocr_vl_1_6", "qwen3_vl_4b"}:
        return ensure_transformers_vlm_model_installed(normalized_model_id)
    if normalized_model_id == "osd_script_router":
        return ensure_osd_router_installed()
    if normalized_model_id == "baberu_ocr_v1_2":
        return ensure_baberu_models_installed()
    if normalized_model_id == "hayai_ocr_v2_7":
        return ensure_hayai_models_installed()
    if normalized_model_id in {"ppocr_v6_manga", "ppocr_v6_medium"}:
        return ensure_ppocr_v6_installed(normalized_model_id)
    if normalized_model_id == "hunyuan_ocr_1_5_gguf":
        return ensure_hunyuan_ocr_gguf_installed()
    if normalized_model_id == "manga_ocr_mobile":
        return ensure_manga_ocr_mobile_installed()
    if normalized_model_id == "manga_ocr_charspot":
        return ensure_charspot_models_installed()
    if normalized_model_id in LOCAL_IMAGE_EDIT_MODEL_IDS:
        return ensure_local_image_edit_model_installed(normalized_model_id)

    extras = extras or {}
    if extras.get("download_url"):
        return _download_generic_model(normalized_model_id, extras)

    raise RuntimeError(f"Invalid managed model: {model_id}")


def _install_managed_model(
    model_id: str,
    source_language: str | None,
    extras: dict[str, Any] | None = None,
) -> dict[str, Any]:
    normalized_model_id = (model_id or "").strip().lower()
    if not normalized_model_id:
        raise RuntimeError("model_id is required for a managed install.")
    result = _dispatch_managed_model(normalized_model_id, model_id, source_language, extras)
    write_install_marker(normalized_model_id, status="installed", origin="backend_install")
    return result


install_managed_model_sync = _install_managed_model


_SELF_TEST_MAX_ONNX_BYTES = 350 * 1024 * 1024


def _run_model_self_test(model_id: str) -> dict[str, Any]:
    normalized = model_id.strip().lower()
    satisfied, missing = model_assets_satisfied(normalized, verify_sha=False)
    if not satisfied:
        reason = f"Missing model files: {', '.join(missing[:5])}"
        write_install_marker(
            normalized,
            status="incomplete",
            origin="self_test",
            failure_reason=reason,
        )
        return {
            "ok": False,
            "modelId": normalized,
            "status": "missing_files",
            "missingFiles": missing,
            "failureReason": reason,
        }

    model_dir = resolve_model_dir(normalized)
    if model_dir is not None and model_dir.is_dir():
        try:
            onnx_files = [
                path
                for path in sorted(model_dir.rglob("*.onnx"))
                if path.is_file() and path.stat().st_size <= _SELF_TEST_MAX_ONNX_BYTES
            ]
            if onnx_files:
                import onnxruntime as ort  # noqa: PLC0415

                for onnx_path in onnx_files[:4]:
                    session = ort.InferenceSession(
                        str(onnx_path),
                        providers=["CPUExecutionProvider"],
                    )
                    _ = session.get_inputs()
                    del session
        except Exception as exc:  # noqa: BLE001
            reason = f"Model self-test failed: {exc}"
            write_install_marker(
                normalized,
                status="incomplete",
                origin="self_test",
                failure_reason=reason,
            )
            return {
                "ok": False,
                "modelId": normalized,
                "status": "runtime_error",
                "missingFiles": [],
                "failureReason": reason,
            }

    if not model_is_installed(normalized):
        write_install_marker(normalized, status="installed", origin="self_test")
    return {
        "ok": True,
        "modelId": normalized,
        "status": "ok",
        "missingFiles": [],
        "failureReason": None,
    }


@router.post("/models/{model_id}/self-test")
async def self_test_model(model_id: str) -> dict[str, Any]:
    normalized = model_id.strip().lower()
    if not is_valid_model_id(normalized):
        raise HTTPException(status_code=400, detail="Invalid model_id.")
    return await asyncio.to_thread(_run_model_self_test, normalized)


async def _install_via_job(
    model_id: str,
    source_language: str | None,
) -> dict[str, Any]:
    job, _created = get_job_manager().submit(model_id, source_language)
    await asyncio.to_thread(job.wait)

    if job.state == STATE_READY:
        return {"ok": True, "modelId": model_id, **(job.result or {})}
    if job.error_code == ERROR_CANCELLED:
        raise RuntimeError("Download cancelled.")
    if job.error_code == ERROR_UNKNOWN:
        raise RuntimeError(f"Failed to install managed model: {job.error_message}")
    raise RuntimeError(job.error_message or f"Download failed ({job.error_code}).")


@router.post("/models/install")
async def install_managed_model(payload: ManagedModelInstallRequest) -> dict[str, Any]:
    try:
        result = await _install_via_job(payload.model_id, payload.source_language)
        return {
            "ok": True,
            "modelId": payload.model_id.strip().lower(),
            **result,
        }
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Failed to install managed model: {exc}") from exc


@router.post("/models/easyocr/install")
async def install_easyocr_model(payload: EasyOCRInstallRequest | None = None) -> dict[str, Any]:
    source_language = payload.source_language if payload else None
    try:
        result = await _install_via_job("easyocr", source_language)
        return {
            "ok": True,
            "modelId": "easyocr",
            **result,
        }
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=f"Invalid parameters for EasyOCR: {exc}") from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Failed to install EasyOCR: {exc}") from exc


@router.post("/models/pororo/install")
async def install_pororo_model(payload: PororoInstallRequest | None = None) -> dict[str, Any]:
    source_language = payload.source_language if payload else None
    try:
        result = await _install_via_job("pororo", source_language)
        return {
            "ok": True,
            "modelId": "pororo",
            **result,
        }
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Failed to install Pororo OCR: {exc}") from exc


@router.post("/models/manga-ocr/install")
async def install_manga_ocr_model(payload: MangaOCRInstallRequest | None = None) -> dict[str, Any]:
    _ = payload

    try:
        result = await _install_via_job("manga_ocr", None)
        return {
            "ok": True,
            "modelId": "manga_ocr",
            **result,
        }
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Failed to install Manga OCR: {exc}") from exc


@router.post("/models/paddleocr/install")
async def install_paddleocr_model(payload: PaddleOCRInstallRequest | None = None) -> dict[str, Any]:
    model_id = (payload.model_id if payload else None) or "paddleocr"
    normalized_model_id = model_id.strip().lower()
    if normalized_model_id not in {"paddleocr", "paddleocr_en_v5", "paddleocr_latin_v5", "paddleocr_ch_v5"}:
        raise HTTPException(status_code=400, detail=f"Invalid PaddleOCR model: {model_id}")

    try:
        result = await _install_via_job(normalized_model_id, None)
        return {
            "ok": True,
            "modelId": normalized_model_id,
            **result,
        }
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Failed to install PaddleOCR: {exc}") from exc


@router.post("/models/inpainting/install")
async def install_inpainting_model(payload: InpaintingInstallRequest | None = None) -> dict[str, Any]:
    model_id = (payload.model_id if payload else None) or "aot"
    normalized_model_id = model_id.strip().lower()
    if normalized_model_id not in {"aot", "lama_manga", "opencv_lama", "lama_fp32"}:
        raise HTTPException(status_code=400, detail=f"Invalid inpainting model: {model_id}")

    try:
        result = await _install_via_job(normalized_model_id, None)
        return {
            "ok": True,
            "modelId": normalized_model_id,
            **result,
        }
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Failed to install inpainting model: {exc}") from exc


@router.post("/models/segmentation/install")
async def install_segmentation_model(payload: SegmentationInstallRequest | None = None) -> dict[str, Any]:
    model_id = (payload.model_id if payload else None) or "baka_content_cc"
    normalized_model_id = model_id.strip().lower()
    if normalized_model_id not in {"baka_content_cc", "ctd_text_seg", "comic_text_mask"}:
        raise HTTPException(status_code=400, detail=f"Invalid segmentation model: {model_id}")

    try:
        result = await _install_via_job(normalized_model_id, None)
        return {
            "ok": True,
            "modelId": normalized_model_id,
            **result,
        }
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Failed to install segmentation model: {exc}") from exc
