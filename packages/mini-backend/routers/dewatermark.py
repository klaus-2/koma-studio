from __future__ import annotations

import asyncio
from typing import Annotated, Final

from fastapi import APIRouter, File, Form, HTTPException, Request, Response, UploadFile, status
from pydantic import TypeAdapter

from core.cancellation import raise_if_cancelled, run_cancellable_request
from routers._boundary import parse_json_form_field, read_rgb_upload
from schemas.dewatermark import (
    DewatermarkApplyOptions,
    DewatermarkEstimateOptions,
    DewatermarkEstimateResponse,
)
from services.dewatermark import (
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
)

router = APIRouter(tags=["dewatermark"])
_ESTIMATE_OPTIONS_ADAPTER: Final = TypeAdapter(DewatermarkEstimateOptions)
_APPLY_OPTIONS_ADAPTER: Final = TypeAdapter(DewatermarkApplyOptions)


@router.post("/dewatermark/estimate", response_model=DewatermarkEstimateResponse)
async def estimate_dewatermark(
    request: Request,
    files: Annotated[list[UploadFile], File()],
    options: Annotated[str | None, Form()] = None,
) -> DewatermarkEstimateResponse:
    if len(files) < MIN_SAMPLE_COUNT:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            detail=f"At least {MIN_SAMPLE_COUNT} sample images are required.",
        )
    if len(files) > MAX_SAMPLE_COUNT:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            detail=f"At most {MAX_SAMPLE_COUNT} sample images are supported per estimation.",
        )

    parsed_options = (
        parse_json_form_field(options, _ESTIMATE_OPTIONS_ADAPTER, field_name="options")
        or DewatermarkEstimateOptions()
    )
    pages = []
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
                pages,
                parsed_options,
            ),
        )
    except DewatermarkNoWatermarkFoundError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)) from exc
    except DewatermarkError as exc:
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

    async def _run_apply() -> tuple[bytes, str, int, int, float]:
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
        return (
            encoded_bytes,
            content_type,
            outcome.offset_x,
            outcome.offset_y,
            outcome.match_score,
        )

    try:
        payload, media_type, offset_x, offset_y, match_score = await run_cancellable_request(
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
            "X-Dewatermark-Offset-X": str(offset_x),
            "X-Dewatermark-Offset-Y": str(offset_y),
            "X-Dewatermark-Match-Score": str(match_score),
        },
    )


@router.delete("/dewatermark/templates/{template_id}")
async def delete_template(template_id: str) -> dict[str, bool]:
    deleted = delete_dewatermark_template(template_id)
    return {"deleted": deleted}
