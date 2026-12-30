from __future__ import annotations

import asyncio
from typing import Annotated, Final

from fastapi import APIRouter, File, Form, HTTPException, Request, Response, UploadFile, status
from pydantic import Field, TypeAdapter

from core.cancellation import raise_if_cancelled, run_cancellable_request
from models.errors import InferenceError, MissingDependencyError, ModelNotInstalledError
from models.execution import InferenceBusyError, run_inference
from models.image_edit.registry import QWEN_TURBO_ID
from routers._boundary import inference_busy_to_http, parse_json_form_field, read_rgb_upload
from schemas.dewatermark import (
    DewatermarkApplyOptions,
    DewatermarkEstimateOptions,
    DewatermarkEstimateResponse,
    DewatermarkRoiModel,
)
from services.dewatermark import (
    DewatermarkApplyOutcome,
    DewatermarkError,
    DewatermarkNoWatermarkFoundError,
    DewatermarkTemplateNotFoundError,
    MAX_SAMPLE_COUNT,
    MAX_TOTAL_ESTIMATE_PIXELS,
    MIN_SAMPLE_COUNT,
    apply_dewatermark_template,
    delete_dewatermark_template,
    encode_dewatermark_image,
    estimate_dewatermark_template,
    locate_dewatermark_areas,
)
from services.dewatermark_chapter import ChapterSamples
from services.dewatermark_repair import repair_with_qwen
from utils.image_codec import ImageDecodeError, RGBImage

router = APIRouter(tags=["dewatermark"])
_ESTIMATE_OPTIONS_ADAPTER: Final = TypeAdapter(DewatermarkEstimateOptions)
_APPLY_OPTIONS_ADAPTER: Final = TypeAdapter(DewatermarkApplyOptions)
_REPAIR_BOXES_ADAPTER: Final = TypeAdapter(Annotated[list[DewatermarkRoiModel], Field(min_length=1, max_length=32)])


@router.post("/dewatermark/estimate", response_model=DewatermarkEstimateResponse)
async def estimate_dewatermark(
    request: Request,
    files: Annotated[list[UploadFile], File()],
    options: Annotated[str | None, Form()] = None,
    chapter: Annotated[bool, Form()] = False,
) -> DewatermarkEstimateResponse:
    parsed_options = (
        parse_json_form_field(options, _ESTIMATE_OPTIONS_ADAPTER, field_name="options")
        or DewatermarkEstimateOptions()
    )
    if len(files) < parsed_options.minimum_pages:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            detail=f"At least {MIN_SAMPLE_COUNT} sample images are required.",
        )
    if not chapter and len(files) > MAX_SAMPLE_COUNT:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            detail=f"At most {MAX_SAMPLE_COUNT} sample images are supported per estimation.",
        )

    pages: list[RGBImage] = []
    if not chapter:
        total_pixels = 0
        for index, upload in enumerate(files):
            _, rgb = await read_rgb_upload(upload, label=f"Sample {index + 1}")
            total_pixels += int(rgb.shape[0]) * int(rgb.shape[1])
            if total_pixels > MAX_TOTAL_ESTIMATE_PIXELS:
                raise HTTPException(
                    status.HTTP_400_BAD_REQUEST,
                    detail="Total sample pixel count exceeds the estimation memory budget. Select fewer sample pages.",
                )
            pages.append(rgb)

    try:
        outcome = await run_cancellable_request(
            request,
            stage="dewatermark_estimate",
            operation=lambda: asyncio.to_thread(
                estimate_dewatermark_template,
                ChapterSamples([upload.file for upload in files]) if chapter else pages,
                parsed_options,
            ),
        )
    except DewatermarkNoWatermarkFoundError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)) from exc
    except (DewatermarkError, ImageDecodeError) as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    return DewatermarkEstimateResponse(
        templateId=outcome.template.template_id,
        bbox=outcome.template.bbox,
        sampleCount=outcome.sample_count,
        referenceWidth=outcome.template.reference_width,
        referenceHeight=outcome.template.reference_height,
        coverageRatio=outcome.coverage_ratio,
        meanAlpha=outcome.mean_alpha,
        maxAlpha=outcome.max_alpha,
        confidence=outcome.confidence,
        alphaPreviewDataUrl=outcome.alpha_preview_data_url,
        colorPreviewDataUrl=outcome.color_preview_data_url,
        offsets=outcome.offsets,
        skippedPages=outcome.skipped_pages,
        warnings=outcome.warnings,
    )


@router.post("/dewatermark/apply")
async def apply_dewatermark(
    request: Request,
    file: Annotated[UploadFile, File()],
    options: Annotated[str, Form()],
) -> Response:
    parsed_options = parse_json_form_field(
        options,
        _APPLY_OPTIONS_ADAPTER,
        field_name="options",
    )
    if parsed_options is None:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="options field is required.",
        )

    _, rgb = await read_rgb_upload(file, label="Page")

    async def _run_apply() -> tuple[bytes, str, DewatermarkApplyOutcome]:
        outcome = await asyncio.to_thread(
            apply_dewatermark_template,
            rgb,
            parsed_options,
        )
        encoded_bytes, content_type = await asyncio.to_thread(
            encode_dewatermark_image,
            outcome.image_rgb,
            output_format=parsed_options.outputFormat,
            output_quality=parsed_options.outputQuality,
        )
        raise_if_cancelled()
        return encoded_bytes, content_type, outcome

    try:
        payload, media_type, outcome = await run_cancellable_request(
            request,
            stage="dewatermark_apply",
            operation=_run_apply,
        )
    except DewatermarkTemplateNotFoundError as exc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except DewatermarkError as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    return Response(
        content=payload,
        media_type=media_type,
        headers={
            "X-Dewatermark-Status": outcome.status,
            "X-Dewatermark-Matches": str(outcome.matches),
            "X-Dewatermark-Offset-X": str(outcome.offset_x),
            "X-Dewatermark-Offset-Y": str(outcome.offset_y),
            "X-Dewatermark-Match-Score": str(outcome.match_score),
        },
    )


@router.post("/dewatermark/locate")
async def locate_dewatermark(
    request: Request,
    file: Annotated[UploadFile, File()],
    options: Annotated[str, Form()],
) -> list[DewatermarkRoiModel]:
    parsed = parse_json_form_field(options, _APPLY_OPTIONS_ADAPTER, field_name="options")
    if parsed is None:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, detail="options field is required.")
    _, page = await read_rgb_upload(file, label="Page")
    try:
        return await run_cancellable_request(
            request,
            stage="dewatermark_locate",
            operation=lambda: asyncio.to_thread(locate_dewatermark_areas, page, parsed),
        )
    except DewatermarkTemplateNotFoundError as exc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except DewatermarkError as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc


@router.post("/dewatermark/repair")
async def repair_dewatermark(
    request: Request,
    file: Annotated[UploadFile, File()],
    boxes: Annotated[str, Form()],
    seed: Annotated[int, Form(ge=0, le=2_147_483_647)] = 42,
) -> Response:
    selected = parse_json_form_field(boxes, _REPAIR_BOXES_ADAPTER, field_name="boxes")
    if not selected:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, detail="Select a watermark area.")

    async def _run_repair() -> bytes:
        _, page = await read_rgb_upload(file, label="Page")
        raise_if_cancelled()
        return await run_inference(lambda: repair_with_qwen(page, selected, seed=seed))

    try:
        payload = await run_cancellable_request(
            request,
            stage="dewatermark_repair",
            model_key=QWEN_TURBO_ID,
            operation=_run_repair,
        )
    except InferenceBusyError as exc:
        raise inference_busy_to_http(exc, stage="dewatermark_repair", model_key=QWEN_TURBO_ID) from exc
    except (DewatermarkError, ModelNotInstalledError, MissingDependencyError) as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except InferenceError as exc:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, detail=str(exc)) from exc
    return Response(content=payload, media_type="image/png")


@router.delete("/dewatermark/templates/{template_id}")
async def delete_template(template_id: str) -> dict[str, bool]:
    deleted = delete_dewatermark_template(template_id)
    return {"deleted": deleted}
