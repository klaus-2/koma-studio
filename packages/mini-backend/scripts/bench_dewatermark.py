from __future__ import annotations

import json
from typing import Literal

import cv2
import numpy as np

from schemas.dewatermark import DewatermarkApplyOptions, DewatermarkEstimateOptions
from services.dewatermark import (
    DewatermarkNoWatermarkFoundError,
    apply_dewatermark_template,
    delete_dewatermark_template,
    estimate_dewatermark_template,
)


def _background(index: int, rng: np.random.Generator) -> np.ndarray:
    rows, columns = np.indices((640, 480))
    tone = rng.integers(90, 225, size=(1, 1, 3))
    page = np.clip(tone + rows[..., None] * 0.043, 0, 255).astype(np.uint8)
    if index % 3 == 1:
        page[(rows + columns) % (8 + index % 4) == 0] //= 3
    elif index % 3 == 2:
        page[(rows % 7 - 3) ** 2 + ((columns + 3 * (rows // 7)) % 7 - 3) ** 2 < 5] //= 3
    for _ in range(12):
        start = tuple(int(value) for value in rng.integers((0, 0), (480, 640)))
        end = tuple(int(value) for value in rng.integers((0, 0), (480, 640)))
        color = tuple(int(channel) for channel in rng.integers(0, 256, size=3))
        cv2.line(page, start, end, color, int(rng.integers(1, 5)), cv2.LINE_AA)
    cv2.ellipse(page, (int(rng.integers(80, 400)), 63), (60, 34), 0, 0, 360, (255, 255, 255), -1)
    return page


def _overlay() -> tuple[np.ndarray, np.ndarray]:
    outline = np.zeros((103, 266), np.uint8)
    letters = np.zeros_like(outline)
    caption = np.zeros_like(outline)
    for layer, stroke in ((outline, 9), (letters, 5)):
        cv2.putText(layer, "SAMPLE", (10, 53), cv2.FONT_HERSHEY_DUPLEX, 1.8, 255, stroke, cv2.LINE_AA)
    cv2.putText(caption, "chapter archive", (23, 88), cv2.FONT_HERSHEY_COMPLEX, 0.65, 255, 1, cv2.LINE_AA)
    dark = (cv2.subtract(outline, letters).astype(np.float32) * 0.46 + caption * 0.24) / 255
    light = letters.astype(np.float32) * (0.35 / 255)
    return (dark + light)[..., None], (dark * 26 + light * 242)[..., None]


type Placement = Literal["fixed", "vertical", "anywhere"]


def build_chapter(
    placement: Placement, quality: int, *, marked: int = 7,
) -> tuple[list[np.ndarray], list[tuple[np.ndarray, int, int]], np.ndarray]:
    rng = np.random.default_rng(931017)
    alpha, premultiplied = _overlay()
    footprint = cv2.dilate((alpha[:, :, 0] > 0.01).astype(np.uint8), np.ones((5, 5), np.uint8)) > 0
    pages: list[np.ndarray] = []
    references: list[tuple[np.ndarray, int, int]] = []
    for index in range(10):
        clean = _background(index, rng)
        left = int(rng.integers(9, 200))
        top = int(rng.integers(118, 520))
        if placement != "anywhere":
            left = 165
        if placement == "fixed":
            top = 285
        observed = clean.copy()
        if index < marked:
            patch = observed[top : top + alpha.shape[0], left : left + alpha.shape[1]]
            patch[:] = np.rint((1 - alpha) * patch + premultiplied).astype(np.uint8)
            references.append((clean, left, top))
        encoded, jpeg = cv2.imencode(
            ".jpg", cv2.cvtColor(observed, cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, quality]
        )
        if not encoded:
            raise RuntimeError("JPEG encoding failed")
        decoded = cv2.imdecode(jpeg, cv2.IMREAD_COLOR)
        if decoded is None:
            raise RuntimeError("JPEG decoding failed")
        pages.append(cv2.cvtColor(decoded, cv2.COLOR_BGR2RGB))
    return pages, references, footprint


def measure(placement: Placement, quality: int) -> dict[str, str | float | int]:
    pages, references, footprint = build_chapter(placement, quality)
    summary: dict[str, str | float | int] = {"placement": placement, "jpeg": quality}
    try:
        estimate = estimate_dewatermark_template(pages, DewatermarkEstimateOptions(alignment="auto", neutralColor=True))
    except DewatermarkNoWatermarkFoundError:
        return {**summary, "status": "review"}
    before: list[float] = []
    after: list[float] = []
    altered_controls = 0
    matches = 0
    both_ends = 0
    columns = np.flatnonzero(footprint.any(axis=0))
    first, last = np.array_split(columns, 4)[::3]
    outside = 0
    try:
        options = DewatermarkApplyOptions(templateId=estimate.template.template_id, alignment="anywhere")
        for index, page in enumerate(pages):
            result = apply_dewatermark_template(page, options)
            changed = np.any(page != result.image_rgb, axis=2)
            if index >= len(references):
                altered_controls += int(changed.any())
                continue
            clean, left, top = references[index]
            region = np.s_[top : top + footprint.shape[0], left : left + footprint.shape[1]]
            target = clean[region][footprint].astype(np.float32)
            before.append(float(np.abs(page[region][footprint] - target).mean()))
            after.append(float(np.abs(result.image_rgb[region][footprint] - target).mean()))
            touched = changed[region] & footprint
            matches += int(touched.sum() >= 10)
            both_ends += int(all(touched[:, side].sum() >= 10 for side in (first, last)))
            changed[region] = False
            outside += int(changed.sum())
    finally:
        delete_dewatermark_template(estimate.template.template_id)
    return {
        **summary,
        "marked": len(references),
        "matched": matches,
        "both_ends": both_ends,
        "control_changes": altered_controls,
        "outside_pixels": outside,
        "mae_before": round(float(np.mean(before)), 3),
        "mae_after": round(float(np.mean(after)), 3),
    }


if __name__ == "__main__":
    cv2.setNumThreads(1)
    for compression in (82, 95):
        for position in ("fixed", "vertical", "anywhere"):
            print(json.dumps(measure(position, compression)), flush=True)
