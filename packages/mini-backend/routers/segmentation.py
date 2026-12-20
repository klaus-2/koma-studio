from __future__ import annotations

import asyncio
import json
from io import BytesIO

from fastapi import APIRouter, File, Form, HTTPException, Request, UploadFile
from PIL import Image, UnidentifiedImageError
from pydantic import ValidationError

from core.cancellation import ExecutionCancelledError, run_cancellable_request
from core.device import build_device_payload, get_device_info, release_gpu_memory, should_evict_gpu_caches
from pipelines.batch.stages import release_inpainting_gpu_cache_if_loaded
from models.errors import UnimplementedModelSelectionError
from models.execution import InferenceBusyError, run_inference
from models.segmentation.base_segmenter import SegmentInputRegion
from models.segmentation.factory import get_segmenter, list_segmentation_models
from models.segmentation.sam2_interactive import InteractivePoint, Sam2TextSegmenter
from routers._boundary import (
    inference_busy_to_http,
    read_upload_bytes,
    unimplemented_selection_to_http,
)
from schemas.segmentation import (
    InteractivePointRequest,
    InteractiveSegmentResponse,
    SegmentRegionRequest,
    SegmentRegionResult,
    SegmentResponse,
)
from services.device_fallback import should_skip_gpu_release


router = APIRouter(tags=["segmentation"])


@router.get("/segment/models")
async def segment_models():
    device = get_device_info()
    return {
        "device": build_device_payload(device),
        "models": list_segmentation_models(has_gpu=device.has_gpu),
    }


def _parse_regions(raw_regions: str | None) -> list[SegmentRegionRequest]:
    if not raw_regions:
        return []
    try:
        payload = json.loads(raw_regions)
    except json.JSONDecodeError as exc:
        raise HTTPException(
            status_code=400, detail="Invalid regions field (JSON)"
        ) from exc
    if not isinstance(payload, list):
        raise HTTPException(
            status_code=400, detail="The regions field must be a JSON list"
        )

    parsed: list[SegmentRegionRequest] = []
    for item in payload:
        try:
            parsed.append(SegmentRegionRequest.model_validate(item))
        except ValidationError as exc:
            raise HTTPException(
                status_code=400, detail=f"Invalid region: {exc}"
            ) from exc
    return parsed


def _decode_rgb_image(payload: bytes) -> Image.Image:
    return Image.open(BytesIO(payload)).convert("RGB")


def _image_size(payload: bytes) -> tuple[int, int]:
    with Image.open(BytesIO(payload)) as image:
        return image.size


@router.post("/segment", response_model=SegmentResponse)
async def segment_text(
    request: Request,
    file: UploadFile = File(...),
    model_key: str | None = Form(None),
    regions: str | None = Form(None),
    use_gpu: str | None = Form(None),
):
    device = get_device_info()
    effective_has_gpu = (
        device.has_gpu
        if use_gpu is None
        else use_gpu.lower() not in ("false", "0", "no")
    )

    try:
        payload = await read_upload_bytes(file)
        image_size = await asyncio.to_thread(_image_size, payload)
    except HTTPException:
        raise
    except UnidentifiedImageError as exc:
        raise HTTPException(
            status_code=400, detail="Invalid image file"
        ) from exc
    except Exception as exc:
        raise HTTPException(
            status_code=400, detail="Failed to read the uploaded file"
        ) from exc

    parsed_regions = _parse_regions(regions)
    if not parsed_regions:
        raise HTTPException(
            status_code=400,
            detail="The regions list is empty. Run text detection or provide at least one region with id and bbox.",
        )

    input_regions = [
        SegmentInputRegion(
            id=region.id,
            bbox=tuple(int(v) for v in region.bbox),
            source=region.source,
            detector_model_key=region.detector_model_key,
            ocr_model_key=region.ocr_model_key,
            translator_model_key=region.translator_model_key,
        )
        for region in parsed_regions
    ]

    async def _run() -> tuple[object, object]:
        if effective_has_gpu and should_evict_gpu_caches(device):
            release_inpainting_gpu_cache_if_loaded()
        seg = await asyncio.to_thread(
            get_segmenter,
            has_gpu=effective_has_gpu,
            model_key=model_key,
        )
        results = await seg.segment(
            image_bytes=payload,
            regions=input_regions,
        )
        return seg, results

    try:
        segmenter, segment_results = await run_cancellable_request(
            request,
            stage="segment",
            model_key=model_key,
            operation=_run,
        )
    except HTTPException:
        if not should_skip_gpu_release():
            release_gpu_memory()
        raise
    except InferenceBusyError as exc:
        raise inference_busy_to_http(exc, stage="segment", model_key=model_key) from exc
    except UnimplementedModelSelectionError as exc:
        if not should_skip_gpu_release():
            release_gpu_memory()
        raise unimplemented_selection_to_http(exc) from exc
    except ExecutionCancelledError:
        if not should_skip_gpu_release():
            release_gpu_memory()
        raise
    except RuntimeError as exc:
        if not should_skip_gpu_release():
            release_gpu_memory()
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        if not should_skip_gpu_release():
            release_gpu_memory()
        raise HTTPException(
            status_code=500, detail=f"Segmentation failed: {exc}"
        ) from exc
    else:
        if not should_skip_gpu_release():
            release_gpu_memory()

    response_regions = [
        SegmentRegionResult(
            id=result.id,
            bbox=[int(v) for v in result.bbox],
            segment_boxes=[[int(p) for p in box] for box in result.segment_boxes],
            merged_boxes=[[int(p) for p in box] for box in result.merged_boxes],
            source=result.source if result.source in {"model", "manual"} else "model",
            detector_model_key=result.detector_model_key,
            ocr_model_key=result.ocr_model_key,
            translator_model_key=result.translator_model_key,
            segment_model_key=result.segment_model_key or (model_key or segmenter.key),
            mask_base64=result.mask_base64,
        )
        for result in segment_results
    ]

    return SegmentResponse(
        device=device.name,
        model_used=segmenter.key,
        image_width=image_size[0],
        image_height=image_size[1],
        regions=response_regions,
    )


@router.post("/segment/interactive", response_model=InteractiveSegmentResponse)
async def segment_interactive(
    request: Request,
    file: UploadFile = File(...),
    points: str | None = Form(None),
    bbox: str | None = Form(None),
    model_key: str | None = Form("sam2_text"),
    use_gpu: str | None = Form(None),
):
    device = get_device_info()
    effective_has_gpu = (
        device.has_gpu
        if use_gpu is None
        else use_gpu.lower() not in ("false", "0", "no")
    )

    try:
        payload = await read_upload_bytes(file)
        image = await asyncio.to_thread(_decode_rgb_image, payload)
    except HTTPException:
        raise
    except UnidentifiedImageError as exc:
        raise HTTPException(status_code=400, detail="Invalid image file") from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail="Failed to read the uploaded file") from exc

    parsed_points: list[InteractivePoint] = []
    if points:
        try:
            raw_pts = json.loads(points)
            if not isinstance(raw_pts, list):
                raise ValueError("points must be a list")
            for item in raw_pts:
                pt = InteractivePointRequest.model_validate(item)
                parsed_points.append(InteractivePoint(x=pt.x, y=pt.y, label=pt.label))
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Invalid points field: {exc}") from exc

    parsed_bbox: tuple[int, int, int, int] | None = None
    if bbox:
        try:
            raw_bbox = json.loads(bbox)
            if not isinstance(raw_bbox, list) or len(raw_bbox) != 4:
                raise ValueError("bbox must be a 4-element list")
            parsed_bbox = (
                int(raw_bbox[0]),
                int(raw_bbox[1]),
                int(raw_bbox[2]),
                int(raw_bbox[3]),
            )
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Invalid bbox field: {exc}") from exc

    if not parsed_points and parsed_bbox is None:
        raise HTTPException(
            status_code=400,
            detail="At least one interactive point or bbox must be provided",
        )

    import numpy as np

    async def _run() -> tuple[str, object]:
        if effective_has_gpu and should_evict_gpu_caches(device):
            release_inpainting_gpu_cache_if_loaded()
        seg = await asyncio.to_thread(
            get_segmenter,
            has_gpu=effective_has_gpu,
            model_key=model_key or "sam2_text",
        )
        if not isinstance(seg, Sam2TextSegmenter):
            raise RuntimeError(f"Model '{seg.key}' does not support interactive point prompts")

        def _exec() -> object:
            rgb_array = np.asarray(image, dtype=np.uint8)
            return seg.segment_interactive(
                rgb_array,
                points=parsed_points,
                bbox=parsed_bbox,
            )

        res = await run_inference(_exec)
        return seg.key, res

    try:
        used_key, inter_result = await run_cancellable_request(
            request,
            stage="segment",
            model_key=model_key or "sam2_text",
            operation=_run,
        )
    except HTTPException:
        if not should_skip_gpu_release():
            release_gpu_memory()
        raise
    except InferenceBusyError as exc:
        raise inference_busy_to_http(exc, stage="segment", model_key=model_key) from exc
    except UnimplementedModelSelectionError as exc:
        if not should_skip_gpu_release():
            release_gpu_memory()
        raise unimplemented_selection_to_http(exc) from exc
    except ExecutionCancelledError:
        if not should_skip_gpu_release():
            release_gpu_memory()
        raise
    except RuntimeError as exc:
        if not should_skip_gpu_release():
            release_gpu_memory()
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        if not should_skip_gpu_release():
            release_gpu_memory()
        raise HTTPException(
            status_code=500, detail=f"Interactive segmentation failed: {exc}"
        ) from exc
    else:
        if not should_skip_gpu_release():
            release_gpu_memory()

    return InteractiveSegmentResponse(
        device=device.name,
        model_used=used_key,
        image_width=image.width,
        image_height=image.height,
        bbox=[int(v) for v in inter_result.bbox],
        score=float(inter_result.score),
        mask_base64=inter_result.mask_base64,
    )
