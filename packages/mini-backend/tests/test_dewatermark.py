from __future__ import annotations

import io
import json
from pathlib import Path
import sys
import threading
import time

import cv2
import numpy as np
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

import app as app_mod
from core.app_memory_stats import _clear_all_caches
from core.cancellation import ExecutionCancelledError, _current_cancel_event
import routers.dewatermark as dewatermark_router_mod
from routers.dewatermark import router as dewatermark_router
from schemas.dewatermark import (
    DewatermarkApplyOptions,
    DewatermarkEstimateOptions,
    DewatermarkRoiModel,
    DewatermarkSampleBoxModel,
)
from scripts.bench_dewatermark import Placement, build_chapter, measure
from services.dewatermark import (
    DewatermarkError,
    DewatermarkNoWatermarkFoundError,
    DewatermarkTemplate,
    _TemplateCache,
    apply_dewatermark_template,
    clear_dewatermark_cache,
    encode_dewatermark_image,
    estimate_dewatermark_template,
    locate_dewatermark_areas,
)
from services.dewatermark_matching import MatchTemplate, SearchRegion, clipped_gradients, find_occurrences, to_float_rgb


def _make_watermark(height: int, width: int, *, dx: int = 0, dy: int = 0) -> tuple[np.ndarray, np.ndarray]:
    fill_mask = np.zeros((height, width), dtype=np.uint8)
    edge_mask = np.zeros((height, width), dtype=np.uint8)
    origin = (60 + dx, 155 + dy)
    cv2.putText(fill_mask, "TESTWM", origin, cv2.FONT_HERSHEY_SIMPLEX, 1.8, 255, 8, cv2.LINE_AA)
    cv2.putText(edge_mask, "TESTWM", origin, cv2.FONT_HERSHEY_SIMPLEX, 1.8, 255, 12, cv2.LINE_AA)
    outline = np.clip(edge_mask.astype(np.float32) - fill_mask.astype(np.float32), 0.0, 255.0) / 255.0
    fill = fill_mask.astype(np.float32) / 255.0
    alpha = np.clip(0.38 * fill + 0.52 * outline, 0.0, 0.75)
    color = np.broadcast_to((0.88 * fill[..., None] + 0.14 * outline[..., None]), (height, width, 3)).copy()
    return alpha, color


def _make_synthetic_chapter(
    count: int = 8,
    *,
    height: int = 280,
    width: int = 380,
    shifts: list[tuple[int, int]] | None = None,
    jpeg_quality: int | None = None,
) -> tuple[list[np.ndarray], list[np.ndarray], np.ndarray]:
    rng = np.random.default_rng(12345)
    clean_pages: list[np.ndarray] = []
    watermarked_pages: list[np.ndarray] = []
    ref_alpha, _ = _make_watermark(height, width)

    for idx in range(count):
        dx, dy = shifts[idx] if shifts is not None else (0, 0)
        wm_alpha, wm_color = _make_watermark(height, width, dx=dx, dy=dy)
        base_color = rng.uniform(0.15, 0.95, size=(1, 1, 3)).astype(np.float32)
        bg = np.broadcast_to(base_color, (height, width, 3)).copy()
        for _ in range(8):
            pt1 = (int(rng.integers(0, width)), int(rng.integers(0, height)))
            pt2 = (int(rng.integers(0, width)), int(rng.integers(0, height)))
            stroke = tuple(float(v) for v in rng.uniform(0.05, 0.95, size=3))
            cv2.line(bg, pt1, pt2, stroke, int(rng.integers(2, 6)), cv2.LINE_AA)
        clean_u8 = np.clip(np.round(bg * 255.0), 0, 255).astype(np.uint8)
        blended = (1.0 - wm_alpha[..., None]) * bg + wm_alpha[..., None] * wm_color
        wm_u8 = np.clip(np.round(blended * 255.0), 0, 255).astype(np.uint8)
        if jpeg_quality is not None:
            buf = io.BytesIO()
            Image.fromarray(wm_u8, mode="RGB").save(buf, format="JPEG", quality=jpeg_quality)
            buf.seek(0)
            wm_u8 = np.asarray(Image.open(buf).convert("RGB"), dtype=np.uint8)
        clean_pages.append(clean_u8)
        watermarked_pages.append(wm_u8)

    return clean_pages, watermarked_pages, ref_alpha


def _encode_png(image: np.ndarray) -> bytes:
    buf = io.BytesIO()
    Image.fromarray(image, mode="RGB").save(buf, format="PNG")
    return buf.getvalue()


@pytest.fixture(autouse=True)
def _reset_cache() -> None:
    clear_dewatermark_cache()


def test_fixed_alpha_matting_restores_synthetic_chapter_and_preserves_outside_pixels() -> None:
    clean_pages, wm_pages, ref_alpha = _make_synthetic_chapter(count=10)
    roi = DewatermarkRoiModel(x=40, y=95, width=300, height=90)
    estimate = estimate_dewatermark_template(
        wm_pages,
        DewatermarkEstimateOptions(roi=roi, alignment="fixed", neutralColor=True),
    )

    assert estimate.sample_count == 10
    assert estimate.warnings == []
    assert estimate.confidence > 0.5
    assert estimate.alpha_preview_data_url.startswith("data:image/png;base64,")
    assert estimate.color_preview_data_url.startswith("data:image/png;base64,")

    inside = ref_alpha > 0.05
    outside_roi = np.ones_like(inside, dtype=bool)
    outside_roi[roi.y : roi.y + roi.height, roi.x : roi.x + roi.width] = False

    before_maes: list[float] = []
    after_maes: list[float] = []
    for clean, wm in zip(clean_pages, wm_pages, strict=True):
        applied = apply_dewatermark_template(
            wm,
            DewatermarkApplyOptions(
                templateId=estimate.template.template_id,
                strength=1.0,
                alphaThreshold=0.03,
                dehalo=0.0,
            ),
        )
        assert np.array_equal(applied.image_rgb[outside_roi], wm[outside_roi])
        before_maes.append(float(np.abs(wm[inside].astype(np.float32) - clean[inside].astype(np.float32)).mean()))
        after_maes.append(
            float(
                np.abs(applied.image_rgb[inside].astype(np.float32) - clean[inside].astype(np.float32)).mean()
            )
        )

    reduction = 1.0 - (sum(after_maes) / sum(before_maes))
    assert reduction >= 0.85, f"Expected >=85% MAE reduction, got {reduction:.3f}"


def test_auto_detect_bbox_and_auto_shift_alignment() -> None:
    shifts = [(0, 0), (14, -8), (-10, 12), (8, 6), (-12, -10), (4, 14), (-6, 4), (10, -4)]
    clean_pages, wm_pages, _ = _make_synthetic_chapter(count=8, shifts=shifts)
    roi = DewatermarkRoiModel(x=40, y=95, width=300, height=90)
    estimate = estimate_dewatermark_template(
        wm_pages,
        DewatermarkEstimateOptions(
            roi=roi,
            alignment="nearby",
            searchRadius=32,
            neutralColor=True,
        ),
    )

    for expected, actual in zip(shifts, estimate.offsets, strict=True):
        assert abs(actual.dx - expected[0]) <= 2
        assert abs(actual.dy - expected[1]) <= 2

    applied = apply_dewatermark_template(
        wm_pages[2],
        DewatermarkApplyOptions(
            templateId=estimate.template.template_id,
            alignment="nearby",
            searchRadius=32,
            dehalo=0.15,
        ),
    )
    assert abs(applied.offset_x - shifts[2][0]) <= 2
    assert abs(applied.offset_y - shifts[2][1]) <= 2
    wm_alpha_shifted, _ = _make_watermark(280, 380, dx=shifts[2][0], dy=shifts[2][1])
    inside = wm_alpha_shifted > 0.05
    before = float(np.abs(wm_pages[2][inside].astype(np.float32) - clean_pages[2][inside].astype(np.float32)).mean())
    after = float(
        np.abs(applied.image_rgb[inside].astype(np.float32) - clean_pages[2][inside].astype(np.float32)).mean()
    )
    assert after < before * 0.25


def test_auto_detection_without_manual_roi_and_jpeg_dehalo() -> None:
    clean_pages, wm_pages, ref_alpha = _make_synthetic_chapter(count=8, jpeg_quality=80)
    estimate = estimate_dewatermark_template(
        wm_pages,
        DewatermarkEstimateOptions(roi=None, alignment="fixed"),
    )

    assert estimate.template.bbox.x <= 65
    assert estimate.template.bbox.x + estimate.template.bbox.width >= 260
    applied = apply_dewatermark_template(
        wm_pages[0],
        DewatermarkApplyOptions(templateId=estimate.template.template_id, dehalo=0.3),
    )
    inside = ref_alpha > 0.05
    before = float(np.abs(wm_pages[0][inside].astype(np.float32) - clean_pages[0][inside].astype(np.float32)).mean())
    after = float(
        np.abs(applied.image_rgb[inside].astype(np.float32) - clean_pages[0][inside].astype(np.float32)).mean()
    )
    assert after < before * 0.35


@pytest.mark.parametrize("baseline", [83, 200])
def test_auto_restores_faint_repeating_caption_but_preserves_dialogue(baseline: int) -> None:
    clean, marked, _ = _make_synthetic_chapter(count=8)
    caption = np.zeros(clean[0].shape[:2], dtype=np.uint8)
    cv2.putText(caption, "library volume five", (86, baseline), cv2.FONT_HERSHEY_SIMPLEX, 0.62, 255, 1, cv2.LINE_AA)
    opacity = caption[..., None].astype(np.float32) * (0.2 / 255)
    for index, page in enumerate(marked):
        page[:] = np.rint(page * (1 - opacity) + 38 * opacity).astype(np.uint8)
        cv2.putText(page, f"Hey {index}", (48 + 16 * index, 245), cv2.FONT_HERSHEY_SIMPLEX, 0.75, (8, 12, 18), 2)
        encoded, stream = cv2.imencode(".jpg", page, [cv2.IMWRITE_JPEG_QUALITY, 92])
        assert encoded
        decoded = cv2.imdecode(stream, cv2.IMREAD_COLOR)
        assert decoded is not None
        marked[index] = np.asarray(decoded, dtype=np.uint8)
    estimate = estimate_dewatermark_template(
        marked[:6], DewatermarkEstimateOptions(alignment="auto", neutralColor=True)
    )
    before, after = [], []
    for original, page in zip(clean[6:], marked[6:], strict=True):
        restored = apply_dewatermark_template(page, DewatermarkApplyOptions(templateId=estimate.template.template_id))
        assert restored.status == "cleaned"
        assert np.array_equal(restored.image_rgb[215:], page[215:])
        before.append(_mae_inside(page, original, caption))
        after.append(_mae_inside(restored.image_rgb, original, caption))
    assert sum(after) < 0.70 * sum(before)


def test_automatic_detection_includes_a_separated_word_on_the_same_line() -> None:
    originals, _, _ = _make_synthetic_chapter(count=7, height=380, width=520)
    outline = np.zeros(originals[0].shape[:2], dtype=np.uint8)
    fill = np.zeros_like(outline)
    for mask, thickness in ((outline, 7), (fill, 3)):
        for text, left in (("Serie", 85), ("12", 245)):
            cv2.putText(mask, text, (left, 166), cv2.FONT_HERSHEY_DUPLEX, 1.6, 255, thickness, cv2.LINE_AA)
    opacity = fill.astype(np.float32) * (0.41 / 255)
    border = cv2.subtract(outline, fill).astype(np.float32) * (0.31 / 255)
    watermark = opacity[..., None] * (180, 36, 118) + border[..., None] * 220
    pages = []
    for original in originals:
        page = np.rint(original * (1 - opacity - border)[..., None] + watermark).astype(np.uint8)
        cv2.putText(page, "!", (436, 166), cv2.FONT_HERSHEY_DUPLEX, 1.6, (12, 12, 12), 2, cv2.LINE_AA)
        pages.append(page)
    estimate = estimate_dewatermark_template(pages[:6], DewatermarkEstimateOptions(alignment="auto"))
    result = apply_dewatermark_template(pages[-1], DewatermarkApplyOptions(templateId=estimate.template.template_id))
    assert result.matches == 1
    assert np.array_equal(result.image_rgb[:, 400:], pages[-1][:, 400:])
    for region in (np.s_[:, 60:215], np.s_[:, 230:330]):
        before = _mae_inside(pages[-1][region], originals[-1][region], opacity[region])
        after = _mae_inside(result.image_rgb[region], originals[-1][region], opacity[region])
        assert after < before * 0.5


@pytest.mark.parametrize("placement", ["fixed", "vertical", "anywhere"])
def test_auto_separates_repeated_letters_from_bubble_outlines(placement: Placement) -> None:
    score = measure(placement, 82)
    assert score.get("both_ends") == score.get("matched") == 7
    assert score["control_changes"] == 0
    assert score["outside_pixels"] == 0
    assert float(score["mae_after"]) < 0.5 * float(score["mae_before"])


def _variable_height_strips(pages: list[np.ndarray]) -> list[np.ndarray]:
    heights = (0, 17, 60, 102, 198, 35, 51, 94, 159, 117)
    return [
        cv2.copyMakeBorder(page[(index * 7) % 34 :], 0, extra, 0, 0, cv2.BORDER_CONSTANT, value=(241, 241, 241))
        for index, (page, extra) in enumerate(zip(pages, heights, strict=True))
    ]


@pytest.mark.parametrize("placement", ["vertical", "anywhere"])
def test_auto_aligns_variable_height_strips_without_treating_the_cover_as_a_logo(placement: Placement) -> None:
    pages, clean, mask = build_chapter(placement, 95)
    strips = _variable_height_strips(pages)
    estimate = estimate_dewatermark_template(
        [strips[-1], *strips[:-1]], DewatermarkEstimateOptions(alignment="auto", neutralColor=True)
    )
    assert estimate.sample_count == len(clean)
    settings = DewatermarkApplyOptions(templateId=estimate.template.template_id, alignment="anywhere")
    assert apply_dewatermark_template(strips[-1], settings).status == "no_match"
    for index in (0, 4):
        original, left, top = clean[index]
        start = top - (index * 7) % 34
        mark = np.s_[start : start + mask.shape[0], left : left + mask.shape[1]]
        target = original[top : top + mask.shape[0], left : left + mask.shape[1]]
        restored = apply_dewatermark_template(strips[index], settings)
        assert restored.matches == 1
        assert _mae_inside(restored.image_rgb[mark], target, mask) < 0.6 * _mae_inside(strips[index][mark], target, mask)
        changed = np.any(strips[index] != restored.image_rgb, axis=2)
        changed[mark] = False
        assert not changed.any()


def test_auto_rejects_clean_strips_with_matching_balloon_shapes_at_different_heights() -> None:
    pages, _, _ = build_chapter("vertical", 95, marked=0)
    with pytest.raises(DewatermarkNoWatermarkFoundError):
        estimate_dewatermark_template(_variable_height_strips(pages), DewatermarkEstimateOptions(alignment="auto"))


@pytest.mark.parametrize("artwork", ["balloons", "dialogue", "frame"])
def test_auto_rejects_repeated_opaque_artwork(artwork: str) -> None:
    pages, _, _ = build_chapter("fixed", 95, marked=0)
    for index, page in enumerate(pages):
        if artwork == "dialogue":
            start = (102 + (index % 3) * 60, 165 + index * 10)
            cv2.putText(page, "Boom!", start, cv2.FONT_HERSHEY_DUPLEX, 1.65, (0, 0, 0), 4, cv2.LINE_AA)
        elif artwork == "frame":
            cv2.rectangle(page, (12, 416), (470, 601), (0, 0, 0), 4)
    with pytest.raises(DewatermarkNoWatermarkFoundError):
        estimate_dewatermark_template(pages, DewatermarkEstimateOptions(alignment="auto", neutralColor=True))


def test_auto_detection_rejects_unrelated_textures_and_opposite_edges() -> None:
    rng = np.random.default_rng(155)
    pages = [rng.integers(0, 256, (600, 400, 3), dtype=np.uint8) for _ in range(4)]
    for index, page in enumerate(pages):
        cv2.rectangle(page, (86, 130), (310, 240), (255, 255, 255) if index % 2 else (0, 0, 0), 6)
    with pytest.raises(DewatermarkNoWatermarkFoundError):
        estimate_dewatermark_template(pages, DewatermarkEstimateOptions())


@pytest.mark.parametrize("contrast_flip", [False, True])
def test_flat_peak_cannot_suppress_a_nearby_logo(monkeypatch: pytest.MonkeyPatch, contrast_flip: bool) -> None:
    page = np.full((94, 180, 3), 223, np.uint8)
    cv2.rectangle(page, (28, 37), (45, 48), (118, 55, 164), 2)
    gradients = clipped_gradients(to_float_rgb(page[30:58, 16:62]))
    template = MatchTemplate(*gradients, allow_contrast_flip=contrast_flip)

    def match_with_flat_peak(image: np.ndarray, needle: np.ndarray, method: int) -> np.ndarray:
        scores = np.zeros((image.shape[0] - needle.shape[0] + 1, image.shape[1] - needle.shape[1] + 1), np.float32)
        scores[52, 54] = 1.0
        scores[30, 16] = 0.5
        return scores

    monkeypatch.setattr(cv2, "matchTemplate", match_with_flat_peak)
    hits = find_occurrences(page, template, SearchRegion(0, 0, 180, 94), min_score=0.18, max_count=1)
    assert [(hit.x, hit.y) for hit in hits] == [(16, 30)]


def test_apply_handles_shorter_and_flat_target_pages_and_clamped_strength() -> None:
    _, wm_pages, _ = _make_synthetic_chapter(count=6)
    roi = DewatermarkRoiModel(x=40, y=95, width=300, height=90)
    estimate = estimate_dewatermark_template(
        wm_pages,
        DewatermarkEstimateOptions(roi=roi),
    )
    shorter = wm_pages[0][:140, :300]
    applied = apply_dewatermark_template(
        shorter,
        DewatermarkApplyOptions(templateId=estimate.template.template_id, strength=1.5),
    )
    assert applied.image_rgb.shape == shorter.shape

    flat = np.full((280, 380, 3), 200, dtype=np.uint8)
    flat_applied = apply_dewatermark_template(
        flat,
        DewatermarkApplyOptions(
            templateId=estimate.template.template_id,
            alignment="nearby",
            searchRadius=24,
        ),
    )
    assert flat_applied.offset_x == 0
    assert flat_applied.offset_y == 0
    assert flat_applied.match_score == 0.0


def test_invalid_roi_small_images_zero_variance_and_cancellation() -> None:
    tiny = np.zeros((40, 6, 3), dtype=np.uint8)
    normal = np.zeros((40, 40, 3), dtype=np.uint8)
    with pytest.raises(DewatermarkError):
        estimate_dewatermark_template(
            [tiny, normal],
            DewatermarkEstimateOptions(roi=DewatermarkRoiModel(x=0, y=0, width=20, height=20)),
        )

    with pytest.raises(DewatermarkError):
        estimate_dewatermark_template(
            [normal, normal],
            DewatermarkEstimateOptions(roi=DewatermarkRoiModel(x=500, y=500, width=20, height=20)),
        )

    identical = np.full((120, 120, 3), 128, dtype=np.uint8)
    with pytest.raises(DewatermarkNoWatermarkFoundError):
        estimate_dewatermark_template(
            [identical, identical, identical],
            DewatermarkEstimateOptions(roi=DewatermarkRoiModel(x=10, y=10, width=80, height=80)),
        )

    cancel_event = threading.Event()
    cancel_event.set()
    token = _current_cancel_event.set(cancel_event)
    try:
        _, wm_pages, _ = _make_synthetic_chapter(count=4)
        with pytest.raises(ExecutionCancelledError):
            estimate_dewatermark_template(wm_pages, DewatermarkEstimateOptions())
    finally:
        _current_cancel_event.reset(token)


def test_template_cache_evicts_by_lru_byte_budget_and_ttl() -> None:
    cache = _TemplateCache(max_items=4, max_bytes=2000, ttl_seconds=0.05)

    def _dummy(tid: str, side: int) -> DewatermarkTemplate:
        return DewatermarkTemplate(
            template_id=tid,
            bbox=DewatermarkRoiModel(x=0, y=0, width=side, height=side),
            reference_width=side,
            reference_height=side,
            alpha=np.zeros((side, side), dtype=np.float32),
            color_weighted=np.zeros((side, side, 3), dtype=np.float32),
            ref_gx=np.zeros((side, side), dtype=np.float32),
            ref_gy=np.zeros((side, side), dtype=np.float32),
            max_alpha_cap=0.78,
            created_at=time.monotonic(),
        )

    cache.put(_dummy("a", 8))
    cache.put(_dummy("b", 8))
    assert cache.get("a") is None
    assert cache.get("b") is not None
    cache.put(_dummy("huge", 16))
    assert cache.get("huge") is None
    assert cache.get("b") is not None
    time.sleep(0.07)
    assert cache.get("b") is None

    _, wm_pages, _ = _make_synthetic_chapter(count=4)
    est = estimate_dewatermark_template(
        wm_pages,
        DewatermarkEstimateOptions(roi=DewatermarkRoiModel(x=40, y=95, width=300, height=90)),
    )
    _clear_all_caches()
    with pytest.raises(LookupError):
        apply_dewatermark_template(
            wm_pages[0],
            DewatermarkApplyOptions(templateId=est.template.template_id),
        )


def test_encode_rejects_pages_beyond_webp_dimension_limit() -> None:
    tall = np.zeros((16400, 8, 3), dtype=np.uint8)
    with pytest.raises(DewatermarkError, match="WEBP"):
        encode_dewatermark_image(tall, output_format="webp", output_quality=90)
    png_bytes, content_type = encode_dewatermark_image(tall, output_format="png", output_quality=90)
    assert content_type == "image/png"
    assert png_bytes[:8] == b"\x89PNG\r\n\x1a\n"


def test_chapter_estimate_uses_the_whole_selection_and_reports_the_last_page(monkeypatch: pytest.MonkeyPatch) -> None:
    app = FastAPI()
    app.include_router(dewatermark_router)
    client = TestClient(app)
    _, marked, _ = _make_synthetic_chapter(count=10)
    encoded = [_encode_png(page) for page in marked]
    monkeypatch.setattr(dewatermark_router_mod, "MAX_TOTAL_ESTIMATE_PIXELS", marked[0].shape[0] * marked[0].shape[1] * 2)
    area = {"x": 40, "y": 95, "width": 300, "height": 90}
    files = [("files", (f"page-{index}.png", encoded[index % len(encoded)], "image/png")) for index in range(100)]
    response = client.post(
        "/dewatermark/estimate", files=files,
        data={"chapter": "true", "options": json.dumps({"alignment": "fixed", "boxes": [{"pageIndex": 99, **area}]})},
    )
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["sampleCount"] == 100
    assert result["skippedPages"] == []
    assert {offset["pageIndex"] for offset in result["offsets"]} == set(range(100))
    assert client.delete("/dewatermark/templates/" + result["templateId"]).status_code in (200, 204)
    invalid = client.post(
        "/dewatermark/estimate", files=[files[0], ("files", ("bad.png", b"invalid", "image/png"))],
        data={"chapter": "true", "options": json.dumps({"roi": area})},
    )
    assert invalid.status_code == 400 and "Sample 2" in invalid.text


def test_router_endpoints_contract_error_handling_and_cors_headers() -> None:
    app = FastAPI()
    app.include_router(dewatermark_router)
    client = TestClient(app)

    _, wm_pages, _ = _make_synthetic_chapter(count=4)
    encoded = [_encode_png(page) for page in wm_pages]

    bad_resp = client.post(
        "/dewatermark/estimate",
        files=[("files", ("p0.png", encoded[0], "image/png"))],
    )
    assert bad_resp.status_code == 400

    too_many_resp = client.post(
        "/dewatermark/estimate",
        files=[("files", (f"p{i}.png", encoded[0], "image/png")) for i in range(33)],
    )
    assert too_many_resp.status_code == 400

    oob_roi_resp = client.post(
        "/dewatermark/estimate",
        files=[("files", (f"p{i}.png", data, "image/png")) for i, data in enumerate(encoded[:2])],
        data={"options": json.dumps({"roi": {"x": 5000, "y": 5000, "width": 20, "height": 20}})},
    )
    assert oob_roi_resp.status_code == 400

    prev_budget = dewatermark_router_mod.MAX_TOTAL_ESTIMATE_PIXELS
    dewatermark_router_mod.MAX_TOTAL_ESTIMATE_PIXELS = 10_000
    try:
        budget_resp = client.post(
            "/dewatermark/estimate",
            files=[("files", (f"p{i}.png", data, "image/png")) for i, data in enumerate(encoded[:2])],
        )
        assert budget_resp.status_code == 400
    finally:
        dewatermark_router_mod.MAX_TOTAL_ESTIMATE_PIXELS = prev_budget

    est_resp = client.post(
        "/dewatermark/estimate",
        files=[("files", (f"p{i}.png", data, "image/png")) for i, data in enumerate(encoded)],
        data={"options": json.dumps({"roi": {"x": 40, "y": 95, "width": 300, "height": 90}})},
    )
    assert est_resp.status_code == 200
    payload = est_resp.json()
    assert payload["sampleCount"] == len(encoded)
    assert "low_sample_count" in payload["warnings"]
    template_id = payload["templateId"]

    apply_resp = client.post(
        "/dewatermark/apply",
        files={"file": ("p0.png", encoded[0], "image/png")},
        data={
            "options": json.dumps(
                {
                    "templateId": template_id,
                    "strength": 1.0,
                    "outputFormat": "webp",
                    "outputQuality": 90,
                }
            )
        },
    )
    assert apply_resp.status_code == 200
    assert apply_resp.headers["content-type"] == "image/webp"
    assert "x-dewatermark-offset-x" in apply_resp.headers

    del_resp = client.delete(f"/dewatermark/templates/{template_id}")
    assert del_resp.status_code == 200
    assert del_resp.json() == {"deleted": True}

    missing_resp = client.post(
        "/dewatermark/apply",
        files={"file": ("p0.png", encoded[0], "image/png")},
        data={"options": json.dumps({"templateId": template_id})},
    )
    assert missing_resp.status_code == 404

    rng = np.random.default_rng(7)
    noise_pages = [
        _encode_png(rng.integers(0, 256, size=(120, 120, 3), dtype=np.uint8)) for _ in range(4)
    ]
    none_resp = client.post(
        "/dewatermark/estimate",
        files=[("files", (f"n{i}.png", data, "image/png")) for i, data in enumerate(noise_pages)],
    )
    assert none_resp.status_code == 422

    full_client = TestClient(app_mod.app)
    origin = app_mod.SETTINGS.allowed_origins[0]
    preflight = full_client.options(
        "/dewatermark/apply",
        headers={"Origin": origin, "Access-Control-Request-Method": "POST"},
    )
    assert preflight.status_code == 200
    full_secret = "cors-check-secret"
    prev_secret = app_mod.LOCAL_API_SESSION_SECRET
    app_mod.LOCAL_API_SESSION_SECRET = full_secret
    try:
        resp_with_cors = full_client.post(
            "/dewatermark/apply",
            headers={
                "Origin": origin,
                app_mod.LOCAL_API_SESSION_HEADER: full_secret,
            },
            files={"file": ("p0.png", encoded[0], "image/png")},
            data={"options": json.dumps({"templateId": "missing-id"})},
        )
        exposed = resp_with_cors.headers.get("access-control-expose-headers", "")
        assert "X-Dewatermark-Offset-X" in exposed
        assert "X-Dewatermark-Offset-Y" in exposed
        assert "X-Dewatermark-Match-Score" in exposed
    finally:
        app_mod.LOCAL_API_SESSION_SECRET = prev_secret


def _logo() -> tuple[np.ndarray, np.ndarray]:
    fill_mask = np.zeros((90, 300), dtype=np.uint8)
    edge_mask = np.zeros((90, 300), dtype=np.uint8)
    cv2.putText(fill_mask, "TESTWM", (20, 62), cv2.FONT_HERSHEY_SIMPLEX, 1.8, 255, 8, cv2.LINE_AA)
    cv2.putText(edge_mask, "TESTWM", (20, 62), cv2.FONT_HERSHEY_SIMPLEX, 1.8, 255, 12, cv2.LINE_AA)
    outline = np.clip(edge_mask.astype(np.float32) - fill_mask.astype(np.float32), 0.0, 255.0) / 255.0
    fill = fill_mask.astype(np.float32) / 255.0
    alpha = np.clip(0.38 * fill + 0.52 * outline, 0.0, 0.75)
    color = np.broadcast_to((0.88 * fill[..., None] + 0.14 * outline[..., None]), (90, 300, 3)).copy()
    return alpha, color


def _page_with_logos(
    rng: np.random.Generator,
    height: int,
    width: int,
    positions: list[tuple[int, int]],
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    base_color = rng.uniform(0.15, 0.95, size=(1, 1, 3)).astype(np.float32)
    bg = np.broadcast_to(base_color, (height, width, 3)).copy()
    for _ in range(max(8, height // 40)):
        pt1 = (int(rng.integers(0, width)), int(rng.integers(0, height)))
        pt2 = (int(rng.integers(0, width)), int(rng.integers(0, height)))
        stroke = tuple(float(v) for v in rng.uniform(0.05, 0.95, size=3))
        cv2.line(bg, pt1, pt2, stroke, int(rng.integers(2, 6)), cv2.LINE_AA)
    alpha_full = np.zeros((height, width), dtype=np.float32)
    color_full = np.zeros((height, width, 3), dtype=np.float32)
    logo_alpha, logo_color = _logo()
    lh, lw = logo_alpha.shape
    for x, y in positions:
        alpha_full[y : y + lh, x : x + lw] = logo_alpha
        color_full[y : y + lh, x : x + lw] = logo_color
    blended = (1.0 - alpha_full[..., None]) * bg + alpha_full[..., None] * color_full
    clean_u8 = np.clip(np.round(bg * 255.0), 0, 255).astype(np.uint8)
    wm_u8 = np.clip(np.round(blended * 255.0), 0, 255).astype(np.uint8)
    return clean_u8, wm_u8, alpha_full


def _mae_inside(page: np.ndarray, clean: np.ndarray, alpha_full: np.ndarray) -> float:
    inside = alpha_full > 0.05
    return float(np.abs(page[inside].astype(np.float32) - clean[inside].astype(np.float32)).mean())


def test_vertical_alignment_tracks_height_changes_and_skips_pages_without_watermark() -> None:
    rng = np.random.default_rng(2024)
    heights = [40, 610, 260, 720, 130, 480, 350, 560]
    chapter = [_page_with_logos(rng, 900, 380, [(50, y)]) for y in heights]
    absent = [_page_with_logos(rng, 900, 380, []) for _ in range(2)]
    pages = [wm for _, wm, _ in chapter] + [wm for _, wm, _ in absent]
    box = DewatermarkSampleBoxModel(pageIndex=0, x=44, y=34, width=312, height=102)

    estimate = estimate_dewatermark_template(
        pages,
        DewatermarkEstimateOptions(boxes=[box], alignment="vertical", neutralColor=True),
    )

    assert estimate.skipped_pages == [8, 9]
    assert "pages_skipped" in estimate.warnings
    used = {offset.pageIndex: offset for offset in estimate.offsets}
    assert sorted(used) == list(range(8))
    for index, y in enumerate(heights):
        assert abs(used[index].dy - (y - heights[0])) <= 2
        assert abs(used[index].dx) <= 2

    clean, wm, alpha_full = chapter[3]
    applied = apply_dewatermark_template(
        wm,
        DewatermarkApplyOptions(templateId=estimate.template.template_id, alignment="vertical"),
    )
    assert applied.status == "cleaned"
    assert applied.matches == 1
    assert abs(applied.offset_y - (heights[3] - heights[0])) <= 2
    assert _mae_inside(applied.image_rgb, clean, alpha_full) < 0.35 * _mae_inside(wm, clean, alpha_full)

    _, absent_page, _ = absent[0]
    untouched = apply_dewatermark_template(
        absent_page,
        DewatermarkApplyOptions(templateId=estimate.template.template_id, alignment="vertical"),
    )
    assert untouched.status == "no_match"
    assert untouched.matches == 0
    assert np.array_equal(untouched.image_rgb, absent_page)


def test_anywhere_alignment_removes_every_occurrence_on_a_tall_page() -> None:
    rng = np.random.default_rng(77)
    positions = [(20, 30), (300, 520), (140, 900), (360, 260), (60, 1210), (250, 70)]
    chapter = [_page_with_logos(rng, 1400, 700, [pos]) for pos in positions]
    pages = [wm for _, wm, _ in chapter]
    first_x, first_y = positions[0]
    box = DewatermarkSampleBoxModel(pageIndex=0, x=first_x - 6, y=first_y - 6, width=312, height=102)

    estimate = estimate_dewatermark_template(
        pages,
        DewatermarkEstimateOptions(boxes=[box], alignment="anywhere", neutralColor=True),
    )
    assert estimate.skipped_pages == []
    assert estimate.sample_count == len(positions)

    clean, wm, alpha_full = _page_with_logos(rng, 1600, 700, [(80, 120), (330, 1180)])
    applied = apply_dewatermark_template(
        wm,
        DewatermarkApplyOptions(templateId=estimate.template.template_id, alignment="anywhere"),
    )
    assert applied.status == "cleaned"
    assert applied.matches == 2
    assert _mae_inside(applied.image_rgb, clean, alpha_full) < 0.35 * _mae_inside(wm, clean, alpha_full)
    original = wm.copy()
    settings = DewatermarkApplyOptions(templateId=estimate.template.template_id, alignment="anywhere")
    areas = locate_dewatermark_areas(wm, settings)
    assert sorted((box.x, box.y, box.width, box.height) for box in areas) == [
        (74, 114, 312, 102), (324, 1174, 312, 102),
    ]
    assert np.array_equal(wm, original)
    assert locate_dewatermark_areas(clean, settings) == []


def test_phase_alignment_checks_the_budget_for_each_reference(monkeypatch: pytest.MonkeyPatch) -> None:
    from services import dewatermark_matching

    rng = np.random.default_rng(150)
    small = rng.integers(0, 256, (72, 80, 3), dtype=np.uint8)
    large = rng.integers(0, 256, (80, 80, 3), dtype=np.uint8)
    monkeypatch.setattr(dewatermark_matching, "_MAX_PHASE_PIXELS", 72 * 80)
    assert dewatermark_matching.align_repeating_samples([small, large, large, large]) is None
    match = dewatermark_matching.align_repeating_samples([large, small, small, small])
    assert match is not None and match[0] == 1


@pytest.mark.parametrize("vertical", [False, True])
def test_automatic_estimate_finds_moving_marks_without_a_box_and_ignores_a_clean_cover(vertical: bool) -> None:
    rng = np.random.default_rng(934)
    positions = [(30, 60), (180, 367), (344, 20), (104, 610), (65, 135)]
    if vertical:
        positions = [(330, top) for _, top in positions]
    pages = [_page_with_logos(rng, 740, 680, [])]
    pages.extend(_page_with_logos(rng, 740, 680, [position]) for position in positions)
    estimate = estimate_dewatermark_template(
        [marked for _, marked, _ in pages], DewatermarkEstimateOptions(alignment="auto", neutralColor=True)
    )
    assert estimate.skipped_pages == [0]
    assert estimate.sample_count == len(positions)
    settings = DewatermarkApplyOptions(templateId=estimate.template.template_id, alignment="anywhere")
    assert apply_dewatermark_template(pages[0][1], settings).status == "no_match"
    for original, marked, opacity in pages[1:]:
        result = apply_dewatermark_template(marked, settings)
        assert result.matches == 1
        assert _mae_inside(result.image_rgb, original, opacity) < 0.5 * _mae_inside(marked, original, opacity)


def test_partial_watermarks_at_strip_edges_use_only_the_visible_template() -> None:
    rng = np.random.default_rng(510)
    pages = [_page_with_logos(rng, 450, 560, [(104, 150)])[1] for _ in range(6)]
    estimate = estimate_dewatermark_template(
        pages,
        DewatermarkEstimateOptions(roi=DewatermarkRoiModel(x=104, y=150, width=300, height=90)),
    )
    target = DewatermarkApplyOptions(templateId=estimate.template.template_id, alignment="anywhere")
    for left, top in [(-86, 180), (360, 180), (104, -23), (104, 386)]:
        background, marked, opacity = _page_with_logos(rng, 600, 960, [(left + 180, top + 70)])
        visible = np.s_[70:490, 180:740]
        if left == 104:
            target.alignment = "vertical"
        result = apply_dewatermark_template(marked[visible], target)
        assert result.matches == 1
        assert (result.offset_x, result.offset_y) == (left - 104, top - 150)
        assert _mae_inside(result.image_rgb, background[visible], opacity[visible]) < (
            0.6 * _mae_inside(marked[visible], background[visible], opacity[visible])
        )
        changed = (result.image_rgb != marked[visible]).any(axis=2)
        changed[max(0, top) : top + 90, max(0, left) : left + 300] = False
        assert not changed.any()
        assert apply_dewatermark_template(background[visible], target).status == "no_match"


def test_review_finds_a_resized_logo_without_applying_an_unverified_matte() -> None:
    rng = np.random.default_rng(224)
    pages = [_page_with_logos(rng, 450, 560, [(104, 150)])[1] for _ in range(6)]
    estimate = estimate_dewatermark_template(
        pages, DewatermarkEstimateOptions(roi=DewatermarkRoiModel(x=104, y=150, width=300, height=90)),
    )
    _, marked, _ = _page_with_logos(rng, 450, 560, [(104, 150)])
    original = np.full((720, 940, 3), 248, dtype=np.uint8)
    target = original.copy()
    target[50:190, 60:780] = cv2.resize(marked[150:240, 104:404], (720, 140))
    options = DewatermarkApplyOptions(templateId=estimate.template.template_id, alignment="anywhere")
    matches = locate_dewatermark_areas(target, options)
    assert len(matches) == 1
    assert abs(matches[0].x - 60) < 12 and abs(matches[0].y - 50) < 12
    assert abs(matches[0].width - 720) < 20 and abs(matches[0].height - 140) < 12
    assert locate_dewatermark_areas(original, options) == []
    assert np.array_equal(apply_dewatermark_template(target, options).image_rgb, target)


def test_three_samples_with_periodic_hatching_keep_the_logo_and_reject_plain_hatching() -> None:
    alpha, color = _logo()
    positions = [(40, 28), (60, 162), (20, 410), (51, 36)]
    pages = []
    grid = np.indices((580, 420)).sum(axis=0)
    for index, (left, top) in enumerate(positions):
        page = np.full((580, 420, 3), (125, 142, 150, 180)[index], np.uint8)
        if index != 1:
            page[(grid - left - top + 2 * index) % 10 == 0] = 30
        if index < 3:
            patch = page[top : top + 90, left : left + 300]
            patch[:] = np.round((1 - alpha[..., None]) * patch + 255 * alpha[..., None] * color)
        pages.append(page)

    reference = DewatermarkRoiModel(x=40, y=28, width=300, height=90)
    estimate = estimate_dewatermark_template(
        pages[:3], DewatermarkEstimateOptions(alignment="anywhere", roi=reference)
    )
    options = DewatermarkApplyOptions(templateId=estimate.template.template_id, alignment="anywhere")
    for page, (left, top) in zip(pages[:3], positions[:3], strict=True):
        applied = apply_dewatermark_template(page, options)
        assert applied.matches == 1
        assert (applied.offset_x, applied.offset_y) == (left - reference.x, top - reference.y)
    absent = apply_dewatermark_template(pages[-1], options)
    assert absent.status == "no_match"
    assert np.array_equal(absent.image_rgb, pages[-1])


@pytest.mark.parametrize("background", [(243, 242, 233), (78, 25, 49)])
def test_color_matte_recovers_a_moving_banner_and_translucent_frame(background: tuple[int, int, int]) -> None:
    opacity = np.zeros((76, 166), np.uint8)
    color = np.zeros((76, 166, 3), np.uint8)
    for layer, border, paper, ink, letters in (
        (opacity, 88, 116, 180, 150),
        (color, (222, 82, 198), (248, 239, 215), (43, 34, 62), (160, 60, 188)),
    ):
        cv2.rectangle(layer, (7, 6), (158, 69), border, 3, cv2.LINE_AA)
        cv2.rectangle(layer, (29, 42), (139, 57), paper, -1)
        cv2.putText(layer, "PAGES", (31, 36), cv2.FONT_HERSHEY_DUPLEX, 1.05, letters, 4, cv2.LINE_AA)
        cv2.putText(layer, "vol. five", (55, 54), cv2.FONT_HERSHEY_DUPLEX, 0.42, ink, 1, cv2.LINE_AA)
    alpha = opacity[..., None].astype(np.float32) / 255
    positions = [(18, 67), (128, 195), (83, 132), (31, 221), (154, 30), (98, 209)]
    shades = [(252, 250, 247), (63, 40, 73), (88, 168, 209), (218, 173, 92), (118, 61, 29), background]
    samples = []
    for index, ((left, top), shade) in enumerate(zip(positions, shades, strict=True)):
        clean = np.full((340, 360, 3), shade, np.uint8)
        cv2.line(clean, (left + 18 * index, top - 18), (left + 24 + 19 * index, top + 90), (12, 23, 34), 4)
        observed = clean.copy()
        region = np.s_[top : top + 76, left : left + 166]
        observed[region] = np.rint(observed[region] * (1 - alpha) + color * alpha)
        encoded = cv2.imencode(".jpg", observed, [cv2.IMWRITE_JPEG_QUALITY, 92])[1]
        samples.append(cv2.imdecode(encoded, cv2.IMREAD_COLOR))
    box = DewatermarkSampleBoxModel(pageIndex=0, x=18, y=67, width=166, height=76)
    estimated = estimate_dewatermark_template(
        samples[:5], DewatermarkEstimateOptions(alignment="anywhere", boxes=[box], neutralColor=False),
    )
    options = DewatermarkApplyOptions(templateId=estimated.template.template_id, alignment="anywhere")
    result = apply_dewatermark_template(samples[-1], options)
    assert result.matches == 1
    error = np.abs(result.image_rgb[region].astype(np.float32) - clean[region])
    original = np.abs(samples[-1][region].astype(np.float32) - clean[region])
    for selected in (opacity == 88, opacity >= 116):
        assert error[selected].mean() < 0.4 * original[selected].mean()
    outside = np.any(samples[-1] != result.image_rgb, axis=2)
    outside[region] = False
    assert not outside.any()
    assert np.array_equal(apply_dewatermark_template(clean, options).image_rgb, clean)


@pytest.mark.parametrize("pattern", ["hatching", "dots"])
def test_dehalo_preserves_screentone_and_crossing_ink(pattern: str) -> None:
    height, width = 288, 390
    clean = np.full((height, width, 3), (84, 175, 194), dtype=np.uint8)
    rows, columns = np.indices((height, width))
    if pattern == "hatching":
        ink = (rows - columns) % 9 == 2
    else:
        ink = (rows % 6 - 3) ** 2 + ((columns + 3 * (rows // 6 % 2)) % 6 - 3) ** 2 <= 4
    clean[ink] = (22, 35, 52)
    cv2.line(clean, (175, 50), (209, 224), (209, 22, 64), 3)
    stroke = clean[:, :, 0] == 209
    alpha, color = _make_watermark(height, width)
    observed = np.rint((1 - alpha[..., None]) * clean + 255 * alpha[..., None] * color).astype(np.uint8)
    _, samples, _ = _make_synthetic_chapter(count=8, height=height, width=width, jpeg_quality=90)
    estimate = estimate_dewatermark_template(
        samples, DewatermarkEstimateOptions(roi=DewatermarkRoiModel(x=44, y=88, width=300, height=99), neutralColor=True)
    )
    result = apply_dewatermark_template(observed, DewatermarkApplyOptions(templateId=estimate.template.template_id))
    assert result.matches == 1
    inside = (alpha > 0.05) & ink & ~stroke
    assert _mae_inside(result.image_rgb, clean, inside) < 0.14 * _mae_inside(observed, clean, inside)
    crossing = (alpha > 0.05) & stroke
    assert crossing.any()
    assert _mae_inside(result.image_rgb, clean, crossing) < _mae_inside(observed, clean, crossing)
    off = apply_dewatermark_template(observed, DewatermarkApplyOptions(templateId=estimate.template.template_id, strength=0))
    assert np.array_equal(off.image_rgb, observed)


def test_manual_mode_uses_marked_boxes_and_leaves_unmarked_pages_untouched() -> None:
    rng = np.random.default_rng(9)
    positions = [(30, 40), (210, 400), (90, 650), (250, 120)]
    chapter = [_page_with_logos(rng, 800, 600, [pos]) for pos in positions]
    pages = [wm for _, wm, _ in chapter]
    boxes = [
        DewatermarkSampleBoxModel(pageIndex=index, x=x - 5 + index, y=y - 4, width=314, height=99)
        for index, (x, y) in enumerate(positions)
    ]

    estimate = estimate_dewatermark_template(
        pages,
        DewatermarkEstimateOptions(boxes=boxes, alignment="manual", neutralColor=True),
    )
    assert estimate.sample_count == len(positions)
    assert estimate.skipped_pages == []

    clean, wm, alpha_full = _page_with_logos(rng, 800, 600, [(160, 300)])
    anchored = apply_dewatermark_template(
        wm,
        DewatermarkApplyOptions(
            templateId=estimate.template.template_id,
            alignment="manual",
            anchors=[DewatermarkRoiModel(x=150, y=290, width=330, height=110)],
        ),
    )
    assert anchored.status == "cleaned"
    assert anchored.matches == 1
    repeated = DewatermarkRoiModel(x=150, y=290, width=330, height=110)
    duplicate = apply_dewatermark_template(
        wm,
        DewatermarkApplyOptions(
            templateId=estimate.template.template_id, alignment="manual", anchors=[repeated, repeated]
        ),
    )
    assert duplicate.matches == 1
    assert np.array_equal(duplicate.image_rgb, anchored.image_rgb)
    unmatched = apply_dewatermark_template(
        clean,
        DewatermarkApplyOptions(
            templateId=estimate.template.template_id, alignment="manual", anchors=[repeated]
        ),
    )
    assert unmatched.status == "no_match"
    assert np.array_equal(unmatched.image_rgb, clean)
    narrow = DewatermarkRoiModel(x=180, y=300, width=256, height=90)
    partial = apply_dewatermark_template(
        wm,
        DewatermarkApplyOptions(
            templateId=estimate.template.template_id, alignment="manual", anchors=[narrow]
        ),
    )
    assert partial.matches == 1
    assert np.array_equal(partial.image_rgb[:, :narrow.x], wm[:, :narrow.x])
    assert _mae_inside(anchored.image_rgb, clean, alpha_full) < 0.35 * _mae_inside(wm, clean, alpha_full)

    skipped = apply_dewatermark_template(
        wm,
        DewatermarkApplyOptions(templateId=estimate.template.template_id, alignment="manual"),
    )
    assert skipped.status == "skipped"
    assert np.array_equal(skipped.image_rgb, wm)

    with pytest.raises(DewatermarkNoWatermarkFoundError):
        estimate_dewatermark_template(
            pages,
            DewatermarkEstimateOptions(boxes=boxes[:1], alignment="manual"),
        )


def test_manual_estimate_checks_refined_matches_against_the_requested_score() -> None:
    rng = np.random.default_rng(42)
    pages = [_page_with_logos(rng, 400, 400, [(40, 60)])[1] for _ in range(4)]
    noisy = pages[-1][60:150, 40:340]
    noise = rng.integers(0, 256, size=noisy.shape, dtype=np.uint8)
    noisy[:] = cv2.addWeighted(noisy, 0.5, noise, 0.5, 0)
    boxes = [
        DewatermarkSampleBoxModel(pageIndex=index, x=40, y=60, width=300, height=90)
        for index in range(len(pages))
    ]
    options = DewatermarkEstimateOptions(boxes=boxes, alignment="manual", minMatchScore=0.5)
    outcome = estimate_dewatermark_template(pages, options)
    assert outcome.skipped_pages == [3]
    assert outcome.sample_count == 3
    assert all(offset.score >= options.minMatchScore for offset in outcome.offsets)


def test_rejects_excessive_reference_before_building_a_match_template(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("services.dewatermark.MAX_MATTE_PIXELS", 2 * 80 * 80 - 1)
    page = np.full((100, 100, 3), 128, dtype=np.uint8)
    options = DewatermarkEstimateOptions(roi=DewatermarkRoiModel(x=0, y=0, width=80, height=80))
    with pytest.raises(DewatermarkError, match="memory budget"):
        estimate_dewatermark_template([page, page], options)


def test_estimate_option_validation_for_boxes_and_search_modes() -> None:
    rng = np.random.default_rng(5)
    pages = [_page_with_logos(rng, 400, 400, [(40, 60)])[1] for _ in range(3)]
    with pytest.raises(DewatermarkError, match="Draw a box"):
        estimate_dewatermark_template(pages, DewatermarkEstimateOptions(alignment="anywhere"))
    with pytest.raises(DewatermarkError, match="page index"):
        estimate_dewatermark_template(
            pages,
            DewatermarkEstimateOptions(
                boxes=[DewatermarkSampleBoxModel(pageIndex=7, x=0, y=0, width=50, height=50)],
            ),
        )
    legacy = DewatermarkEstimateOptions.model_validate({"alignment": "auto_shift"})
    assert legacy.alignment == "nearby"
    legacy_apply = DewatermarkApplyOptions.model_validate({"templateId": "t", "autoAlign": True})
    assert legacy_apply.alignment == "nearby"


def test_manual_estimate_uses_two_distinct_occurrences_on_one_strip() -> None:
    rng = np.random.default_rng(203)
    pixels = [_page_with_logos(rng, 360, 400, [(50, 55)])[1] for _ in range(2)]
    strip = np.concatenate(pixels)
    boxes = [DewatermarkSampleBoxModel(pageIndex=0, x=50, y=top, width=300, height=90) for top in (55, 415)]
    estimate = estimate_dewatermark_template(
        [strip], DewatermarkEstimateOptions(boxes=boxes, alignment="manual")
    )
    assert estimate.sample_count == 2
    with pytest.raises(DewatermarkError):
        estimate_dewatermark_template(
            [strip], DewatermarkEstimateOptions(boxes=[boxes[0], boxes[0]], alignment="manual")
        )


def test_router_reports_page_status_and_match_count_headers() -> None:
    app = FastAPI()
    app.include_router(dewatermark_router)
    client = TestClient(app)
    rng = np.random.default_rng(31)
    heights = [30, 400, 210, 560]
    pages = [_page_with_logos(rng, 800, 380, [(40, y)])[1] for y in heights]
    absent_page = _page_with_logos(rng, 800, 380, [])[1]
    encoded = [_encode_png(page) for page in pages + [absent_page]]

    est_resp = client.post(
        "/dewatermark/estimate",
        files=[("files", (f"p{i}.png", data, "image/png")) for i, data in enumerate(encoded)],
        data={
            "options": json.dumps(
                {
                    "alignment": "vertical",
                    "boxes": [{"pageIndex": 0, "x": 34, "y": 24, "width": 312, "height": 102}],
                }
            )
        },
    )
    assert est_resp.status_code == 200
    payload = est_resp.json()
    assert payload["skippedPages"] == [4]
    template_id = payload["templateId"]

    cleaned = client.post(
        "/dewatermark/apply",
        files={"file": ("p1.png", encoded[1], "image/png")},
        data={"options": json.dumps({"templateId": template_id, "alignment": "vertical"})},
    )
    assert cleaned.status_code == 200
    assert cleaned.headers["x-dewatermark-status"] == "cleaned"
    assert cleaned.headers["x-dewatermark-matches"] == "1"

    missed = client.post(
        "/dewatermark/apply",
        files={"file": ("absent.png", encoded[4], "image/png")},
        data={"options": json.dumps({"templateId": template_id, "alignment": "vertical"})},
    )
    assert missed.status_code == 200
    assert missed.headers["x-dewatermark-status"] == "no_match"
    assert missed.headers["x-dewatermark-matches"] == "0"
    restored = np.asarray(Image.open(io.BytesIO(missed.content)).convert("RGB"))
    assert np.array_equal(restored, absent_page)

    manual_skip = client.post(
        "/dewatermark/apply",
        files={"file": ("p2.png", encoded[2], "image/png")},
        data={"options": json.dumps({"templateId": template_id, "alignment": "manual"})},
    )
    assert manual_skip.headers["x-dewatermark-status"] == "skipped"


def test_fixed_mode_physical_inversion_gate_leaves_clean_pages_untouched() -> None:
    rng = np.random.default_rng(123)
    pages = [_page_with_logos(rng, 520, 420, [(60, 200)])[1] for _ in range(6)]
    estimate = estimate_dewatermark_template(
        pages,
        DewatermarkEstimateOptions(alignment="fixed", neutralColor=True),
    )

    for _ in range(4):
        absent_page = _page_with_logos(rng, 520, 420, [])[1]
        outcome = apply_dewatermark_template(
            absent_page,
            DewatermarkApplyOptions(
                templateId=estimate.template.template_id,
                alignment="fixed",
                minMatchScore=0.0,
            ),
        )
        assert outcome.status == "no_match"
        assert outcome.matches == 0
        assert np.array_equal(outcome.image_rgb, absent_page)


def test_tall_strip_pyramid_search_cleans_multiple_occurrences() -> None:
    rng = np.random.default_rng(456)
    pages = [_page_with_logos(rng, 800, 500, [(90, y)])[1] for y in (60, 320, 560, 180, 440, 640)]
    box = DewatermarkSampleBoxModel(pageIndex=0, x=84, y=54, width=312, height=102)
    estimate = estimate_dewatermark_template(
        pages,
        DewatermarkEstimateOptions(boxes=[box], alignment="vertical", neutralColor=True),
    )

    clean, tall_wm, alpha_full = _page_with_logos(
        rng, 3600, 500, [(96, 220), (82, 1750), (100, 3180)]
    )
    applied_vert = apply_dewatermark_template(
        tall_wm,
        DewatermarkApplyOptions(templateId=estimate.template.template_id, alignment="vertical"),
    )
    assert applied_vert.status == "cleaned"
    assert applied_vert.matches == 3
    assert _mae_inside(applied_vert.image_rgb, clean, alpha_full) < 0.35 * _mae_inside(
        tall_wm, clean, alpha_full
    )

    applied_any = apply_dewatermark_template(
        tall_wm,
        DewatermarkApplyOptions(templateId=estimate.template.template_id, alignment="anywhere"),
    )
    assert applied_any.status == "cleaned"
    assert applied_any.matches == 3


def test_low_max_alpha_does_not_trigger_opaque_inpaint_on_translucent_mark() -> None:
    rng = np.random.default_rng(789)
    chapter = [_page_with_logos(rng, 420, 420, [(45, 160)]) for _ in range(6)]
    pages = [wm for _, wm, _ in chapter]
    estimate = estimate_dewatermark_template(
        pages,
        DewatermarkEstimateOptions(alignment="fixed", maxAlpha=0.45, neutralColor=True),
    )
    clean, wm, alpha_full = chapter[2]
    with_fill = apply_dewatermark_template(
        wm,
        DewatermarkApplyOptions(
            templateId=estimate.template.template_id,
            alignment="fixed",
            fillOpaque=True,
            dehalo=0.0,
        ),
    )
    without_fill = apply_dewatermark_template(
        wm,
        DewatermarkApplyOptions(
            templateId=estimate.template.template_id,
            alignment="fixed",
            fillOpaque=False,
            dehalo=0.0,
        ),
    )
    assert np.array_equal(with_fill.image_rgb, without_fill.image_rgb)
    assert _mae_inside(with_fill.image_rgb, clean, alpha_full) < 0.45 * _mae_inside(
        wm, clean, alpha_full
    )
