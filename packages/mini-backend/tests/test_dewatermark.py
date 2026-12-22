from __future__ import annotations

import io
import json
import threading
import time

import cv2
import numpy as np
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

import app as app_mod
from core.app_memory_stats import _clear_all_caches
from core.cancellation import ExecutionCancelledError, _current_cancel_event
import routers.dewatermark as dewatermark_router_mod
from routers.dewatermark import router as dewatermark_router
from schemas.dewatermark import (
    DewatermarkApplyOptions,
    DewatermarkEstimateOptions,
    DewatermarkRoiModel,
)
from services.dewatermark import (
    DewatermarkError,
    DewatermarkNoWatermarkFoundError,
    DewatermarkTemplate,
    _TemplateCache,
    apply_dewatermark_template,
    clear_dewatermark_cache,
    encode_dewatermark_image,
    estimate_dewatermark_template,
)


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
            alignment="auto_shift",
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
            autoAlign=True,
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
            autoAlign=True,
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
