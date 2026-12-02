from __future__ import annotations

import base64
import json
import math
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from io import BytesIO
from typing import Final

from PIL import Image, ImageDraw

from core.cancellation import raise_if_cancelled

type BBox = tuple[int, int, int, int]
type Stage1OcrFn = Callable[[bytes, str], Awaitable[str]]
type Stage2TranslateFn = Callable[[list[dict[str, object]]], Awaitable[dict[str, str]]]

DEFAULT_MOSAIC_MAX_CROPS: Final[int] = 20
DEFAULT_MOSAIC_TILE_SIZE: Final[int] = 256
DEFAULT_PAGE_MAX_EDGE: Final[int] = 1024


@dataclass(frozen=True, slots=True)
class RefinedRegionEntry:
    id: str
    text: str
    order: int


@dataclass(frozen=True, slots=True)
class ThreeStageRefineResult:
    refined_regions: tuple[RefinedRegionEntry, ...]
    translations_by_id: dict[str, str]


def build_numbered_page_overlay(
    image: Image.Image,
    regions: Sequence[tuple[str, BBox]],
    *,
    max_edge: int = DEFAULT_PAGE_MAX_EDGE,
) -> bytes:
    rgb = image.convert("RGB")
    orig_w, orig_h = rgb.size
    longest = max(1, orig_w, orig_h)
    scale = min(1.0, float(max_edge) / float(longest))
    if scale < 1.0:
        work = rgb.resize(
            (max(1, round(orig_w * scale)), max(1, round(orig_h * scale))),
            Image.Resampling.BILINEAR,
        )
    else:
        work = rgb.copy()

    draw = ImageDraw.Draw(work)
    for idx, (_rid, (x1, y1, x2, y2)) in enumerate(regions, start=1):
        sx1 = max(0, min(work.width - 1, round(x1 * scale)))
        sy1 = max(0, min(work.height - 1, round(y1 * scale)))
        sx2 = max(sx1 + 1, min(work.width, round(x2 * scale)))
        sy2 = max(sy1 + 1, min(work.height, round(y2 * scale)))
        draw.rectangle((sx1, sy1, sx2, sy2), outline=(220, 38, 38), width=2)
        tag = f"[{idx}]"
        tx = sx1
        ty = max(0, sy1 - 14)
        draw.rectangle((tx, ty, min(work.width, tx + 28), min(work.height, ty + 14)), fill=(220, 38, 38))
        draw.text((tx + 2, ty + 1), tag, fill=(255, 255, 255))

    buf = BytesIO()
    work.save(buf, format="PNG")
    work.close()
    return buf.getvalue()


def build_balloon_mosaic(
    image: Image.Image,
    regions: Sequence[tuple[str, BBox]],
    *,
    max_crops: int = DEFAULT_MOSAIC_MAX_CROPS,
    tile_size: int = DEFAULT_MOSAIC_TILE_SIZE,
) -> tuple[bytes, list[tuple[int, str]]]:
    rgb = image.convert("RGB")
    selected = list(regions[: max(1, max_crops)])
    if not selected:
        buf = BytesIO()
        Image.new("RGB", (tile_size, tile_size), (255, 255, 255)).save(buf, format="PNG")
        return buf.getvalue(), []

    cols = min(4, len(selected))
    rows = math.ceil(len(selected) / float(cols))
    canvas = Image.new("RGB", (cols * tile_size, rows * tile_size), (245, 245, 245))
    draw = ImageDraw.Draw(canvas)
    mapping: list[tuple[int, str]] = []

    for idx, (region_id, (x1, y1, x2, y2)) in enumerate(selected):
        cx1 = max(0, min(rgb.width - 1, x1))
        cy1 = max(0, min(rgb.height - 1, y1))
        cx2 = max(cx1 + 1, min(rgb.width, x2))
        cy2 = max(cy1 + 1, min(rgb.height, y2))
        crop = rgb.crop((cx1, cy1, cx2, cy2))
        crop.thumbnail((tile_size - 8, tile_size - 20), Image.Resampling.BILINEAR)

        col = idx % cols
        row = idx // cols
        ox = col * tile_size + 4
        oy = row * tile_size + 18
        canvas.paste(crop, (ox, oy))
        draw.rectangle((col * tile_size, row * tile_size, col * tile_size + 36, row * tile_size + 16), fill=(15, 23, 42))
        draw.text((col * tile_size + 4, row * tile_size + 2), f"#{idx + 1}", fill=(255, 255, 255))
        mapping.append((idx + 1, region_id))

    buf = BytesIO()
    canvas.save(buf, format="PNG")
    canvas.close()
    return buf.getvalue(), mapping


def build_prompt_cache_messages(
    *,
    system_rules: str,
    glossary_and_memory: str,
    recent_history: Sequence[tuple[str, str]],
    current_page_prompt: str,
    image_bytes: bytes | None = None,
) -> list[dict[str, object]]:
    messages: list[dict[str, object]] = [
        {"role": "system", "content": system_rules},
    ]
    if glossary_and_memory.strip():
        messages.append({"role": "system", "content": glossary_and_memory.strip()})

    for user_msg, assistant_msg in recent_history:
        if user_msg.strip():
            messages.append({"role": "user", "content": user_msg})
        if assistant_msg.strip():
            messages.append({"role": "assistant", "content": assistant_msg})

    if image_bytes is not None:
        b64 = base64.b64encode(image_bytes).decode("ascii")
        messages.append(
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": current_page_prompt},
                    {
                        "type": "image_url",
                        "image_url": {"url": f"data:image/png;base64,{b64}"},
                    },
                ],
            }
        )
    else:
        messages.append({"role": "user", "content": current_page_prompt})
    return messages


def build_stage1_ocr_order_refine_prompt(
    regions: Sequence[tuple[str, str]],
) -> str:
    payload = [
        {"id": rid, "index": idx, "ocr_text": text}
        for idx, (rid, text) in enumerate(regions, start=1)
    ]
    return (
        "Inspect the numbered regions on this comic page. Fix any OCR typos and determine the "
        "true reading order (1..N). Return strict JSON:\n"
        '{"regions":[{"id":"<id>","text":"<corrected_ocr>","order":1}]}\n'
        f"Input:\n{json.dumps(payload, ensure_ascii=False)}"
    )


def parse_stage1_ocr_order_refine(
    raw_json: str,
    fallback_regions: Sequence[tuple[str, str]],
) -> list[RefinedRegionEntry]:
    fallback_map = {rid: text for rid, text in fallback_regions}
    fallback_order = {rid: idx for idx, (rid, _) in enumerate(fallback_regions, start=1)}
    parsed_items: list[RefinedRegionEntry] = []
    try:
        data = json.loads(raw_json)
        items = data.get("regions") if isinstance(data, dict) else data
        if isinstance(items, list):
            seen: set[str] = set()
            for item in items:
                if not isinstance(item, dict):
                    continue
                rid = str(item.get("id") or "").strip()
                if not rid or rid not in fallback_map or rid in seen:
                    continue
                seen.add(rid)
                text = str(item.get("text") or fallback_map[rid]).strip()
                raw_order = item.get("order")
                order = int(raw_order) if isinstance(raw_order, (int, float)) else fallback_order[rid]
                parsed_items.append(RefinedRegionEntry(id=rid, text=text, order=order))
    except (json.JSONDecodeError, TypeError, ValueError):
        parsed_items = []

    present = {entry.id for entry in parsed_items}
    for rid, text in fallback_regions:
        if rid not in present:
            parsed_items.append(
                RefinedRegionEntry(id=rid, text=text, order=fallback_order[rid])
            )
    parsed_items.sort(key=lambda e: (e.order, fallback_order.get(e.id, 0)))
    return parsed_items


async def run_three_stage_vlm_refine(
    *,
    image: Image.Image,
    regions: Sequence[tuple[str, BBox, str]],
    stage1_refine: Stage1OcrFn,
    stage2_translate: Stage2TranslateFn,
) -> ThreeStageRefineResult:
    raise_if_cancelled()
    overlay_bytes = build_numbered_page_overlay(
        image,
        [(rid, bbox) for rid, bbox, _ in regions],
    )
    ocr_pairs = [(rid, text) for rid, _, text in regions]
    stage1_prompt = build_stage1_ocr_order_refine_prompt(ocr_pairs)
    raw_refined = await stage1_refine(overlay_bytes, stage1_prompt)
    raise_if_cancelled()
    refined = parse_stage1_ocr_order_refine(raw_refined, ocr_pairs)

    ordered_payload: list[dict[str, object]] = [
        {"id": entry.id, "text": entry.text, "order": entry.order}
        for entry in refined
    ]
    translated_map = await stage2_translate(ordered_payload)
    raise_if_cancelled()
    remapped = {
        rid: str(translated_map.get(rid, "")).strip()
        for rid, _, _ in regions
    }
    return ThreeStageRefineResult(
        refined_regions=tuple(refined),
        translations_by_id=remapped,
    )
