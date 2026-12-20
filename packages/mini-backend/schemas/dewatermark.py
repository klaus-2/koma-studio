from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field


class DewatermarkRoiModel(BaseModel):
    x: int = Field(ge=0)
    y: int = Field(ge=0)
    width: int = Field(ge=8)
    height: int = Field(ge=8)


class DewatermarkEstimateOptions(BaseModel):
    roi: DewatermarkRoiModel | None = None
    alignment: Literal["fixed", "auto_shift"] = "fixed"
    searchRadius: int = Field(default=64, ge=8, le=200)
    maxAlpha: float = Field(default=0.78, ge=0.1, le=0.9)
    neutralColor: bool = False


class DewatermarkOffsetModel(BaseModel):
    pageIndex: int = Field(ge=0)
    dx: int
    dy: int
    score: float


class DewatermarkEstimateResponse(BaseModel):
    templateId: str
    bbox: DewatermarkRoiModel
    sampleCount: int = Field(ge=2)
    referenceWidth: int = Field(ge=1)
    referenceHeight: int = Field(ge=1)
    coverageRatio: float = Field(ge=0.0, le=1.0)
    meanAlpha: float = Field(ge=0.0, le=1.0)
    maxAlpha: float = Field(ge=0.0, le=1.0)
    confidence: float = Field(ge=0.0, le=1.0)
    alphaPreviewDataUrl: str
    colorPreviewDataUrl: str
    offsets: list[DewatermarkOffsetModel]
    warnings: list[str]


class DewatermarkApplyOptions(BaseModel):
    templateId: str = Field(min_length=1, max_length=128)
    strength: float = Field(default=1.0, ge=0.0, le=1.5)
    alphaThreshold: float = Field(default=0.03, ge=0.0, le=0.5)
    dehalo: float = Field(default=0.25, ge=0.0, le=1.0)
    autoAlign: bool = False
    searchRadius: int = Field(default=64, ge=8, le=200)
    offsetX: int = Field(default=0, ge=-2000, le=2000)
    offsetY: int = Field(default=0, ge=-2000, le=2000)
    outputFormat: Literal["png", "jpeg", "webp"] = "png"
    outputQuality: int = Field(default=92, ge=1, le=100)
