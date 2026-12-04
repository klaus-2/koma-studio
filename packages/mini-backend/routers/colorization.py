from __future__ import annotations

import asyncio
import base64
from io import BytesIO
from typing import Any

from fastapi import APIRouter, File, Form, HTTPException, UploadFile
from PIL import Image, UnidentifiedImageError

from models.colorization import (
    COLORIZATION_MODEL_SPECS,
    ColorizationBackend,
    ColorizerService,
)
from routers._boundary import read_upload_bytes

router = APIRouter(tags=["colorization"])
_SERVICE = ColorizerService()


def _decode_rgb(raw: bytes) -> Image.Image:
    return Image.open(BytesIO(raw)).convert("RGB")


def _encode_png_base64(image: Image.Image) -> str:
    out_buf = BytesIO()
    image.save(out_buf, format="PNG")
    return base64.b64encode(out_buf.getvalue()).decode("ascii")


@router.get("/colorize/models")
async def list_colorization_models() -> dict[str, Any]:
    return {"models": list(COLORIZATION_MODEL_SPECS.values())}


@router.post("/colorize/page")
async def colorize_page(
    file: UploadFile = File(...),
    reference_file: UploadFile | None = File(default=None),
    backend: ColorizationBackend = Form("inknhue"),
    saturation: float = Form(1.0),
    use_history: bool = Form(True),
) -> dict[str, Any]:
    raw = await read_upload_bytes(file)
    if not raw:
        raise HTTPException(status_code=400, detail="Empty image upload")
    try:
        img = await asyncio.to_thread(_decode_rgb, raw)
    except UnidentifiedImageError as exc:
        raise HTTPException(status_code=400, detail="Invalid image file") from exc

    ref_img: Image.Image | None = None
    if reference_file is not None:
        ref_raw = await read_upload_bytes(reference_file)
        if ref_raw:
            try:
                ref_img = await asyncio.to_thread(_decode_rgb, ref_raw)
            except UnidentifiedImageError as exc:
                raise HTTPException(status_code=400, detail="Invalid reference image") from exc

    try:
        result = await asyncio.to_thread(
            _SERVICE.colorize,
            img,
            backend=backend,
            reference_image=ref_img,
            saturation=saturation,
            use_history=use_history,
        )
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    image_base64 = await asyncio.to_thread(_encode_png_base64, result.image)
    return {
        "backend": result.backend,
        "used_reference": result.used_reference,
        "width": result.image.width,
        "height": result.image.height,
        "image_base64": image_base64,
    }
