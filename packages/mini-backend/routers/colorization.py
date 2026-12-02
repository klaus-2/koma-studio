from __future__ import annotations

import asyncio
import base64
from io import BytesIO
from typing import Any

from fastapi import APIRouter, File, Form, HTTPException, UploadFile
from PIL import Image

from models.colorization import (
    COLORIZATION_MODEL_SPECS,
    ColorizationBackend,
    ColorizerService,
)

router = APIRouter(tags=["colorization"])
_SERVICE = ColorizerService()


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
    raw = await file.read()
    if not raw:
        raise HTTPException(status_code=400, detail="Empty image upload")
    img = Image.open(BytesIO(raw)).convert("RGB")

    ref_img: Image.Image | None = None
    if reference_file is not None:
        ref_raw = await reference_file.read()
        if ref_raw:
            ref_img = Image.open(BytesIO(ref_raw)).convert("RGB")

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

    out_buf = BytesIO()
    result.image.save(out_buf, format="PNG")
    return {
        "backend": result.backend,
        "used_reference": result.used_reference,
        "width": result.image.width,
        "height": result.image.height,
        "image_base64": base64.b64encode(out_buf.getvalue()).decode("ascii"),
    }
