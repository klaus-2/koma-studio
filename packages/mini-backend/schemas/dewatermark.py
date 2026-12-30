from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field, field_validator, model_validator

DewatermarkAlignment = Literal["fixed", "nearby", "vertical", "anywhere", "manual"]
DewatermarkEstimateAlignment = DewatermarkAlignment | Literal["auto"]
DewatermarkPageStatus = Literal["cleaned", "no_match", "skipped"]

DEFAULT_MIN_MATCH_SCORE = 0.18
_LEGACY_ALIGNMENT_ALIASES = {"auto_shift": "nearby"}


def _normalize_alignment(value: object) -> object:
    if isinstance(value, str):
        return _LEGACY_ALIGNMENT_ALIASES.get(value, value)
    return value


class DewatermarkRoiModel(BaseModel):
    x: int = Field(ge=0)
    y: int = Field(ge=0)
    width: int = Field(ge=8)
    height: int = Field(ge=8)


class DewatermarkSampleBoxModel(DewatermarkRoiModel):
    pageIndex: int = Field(ge=0)


class DewatermarkEstimateOptions(BaseModel):
    roi: DewatermarkRoiModel | None = None
    boxes: list[DewatermarkSampleBoxModel] = Field(default_factory=list, max_length=1000)
    alignment: DewatermarkEstimateAlignment = "fixed"
    searchRadius: int = Field(default=64, ge=8, le=200)
    minMatchScore: float = Field(default=DEFAULT_MIN_MATCH_SCORE, ge=0.0, le=0.9)
    maxAlpha: float = Field(default=0.78, ge=0.1, le=0.9)
    neutralColor: bool = False

    @property
    def minimum_pages(self) -> int:
        return 1 if self.alignment == "manual" and len(self.boxes) >= 2 else 2

    _alignment_alias = field_validator("alignment", mode="before")(_normalize_alignment)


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
    skippedPages: list[int]
    warnings: list[str]


class DewatermarkApplyOptions(BaseModel):
    templateId: str = Field(min_length=1, max_length=128)
    strength: float = Field(default=1.0, ge=0.0, le=1.5)
    alphaThreshold: float = Field(default=0.03, ge=0.0, le=0.5)
    dehalo: float = Field(default=0.25, ge=0.0, le=1.0)
    alignment: DewatermarkAlignment = "fixed"
    searchRadius: int = Field(default=64, ge=8, le=200)
    minMatchScore: float = Field(default=DEFAULT_MIN_MATCH_SCORE, ge=0.0, le=0.9)
    anchors: list[DewatermarkRoiModel] = Field(default_factory=list, max_length=32)
    fillOpaque: bool = True
    offsetX: int = Field(default=0, ge=-2000, le=2000)
    offsetY: int = Field(default=0, ge=-2000, le=2000)
    outputFormat: Literal["png", "jpeg", "webp"] = "png"
    outputQuality: int = Field(default=92, ge=1, le=100)

    _alignment_alias = field_validator("alignment", mode="before")(_normalize_alignment)

    @model_validator(mode="before")
    @classmethod
    def _map_legacy_auto_align(cls, data: object) -> object:
        if isinstance(data, dict) and "alignment" not in data and data.get("autoAlign") is True:
            return {**data, "alignment": "nearby"}
        return data
