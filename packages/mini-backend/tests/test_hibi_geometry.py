from __future__ import annotations

from pathlib import Path
import sys

from PIL import Image, ImageDraw
import pytest

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from models.geometry import BBox, iou
from models.ocr.base_ocr import OCRInputRegion
from models.ocr.hibi_geometry import HibiLine, detect_hibi_bubbles, merge_hibi_lines, project_line
from pipelines.detection_seeds import hibi_bubble_seeds


def _draw_dialogue(image: Image.Image, box: BBox, *, dark: bool) -> None:
    x1, y1, x2, y2 = box
    draw = ImageDraw.Draw(image)
    bounds = (x1, y1, x2 - 1, y2 - 1)
    if dark:
        draw.rectangle(bounds, fill=20)
    else:
        draw.ellipse(bounds, fill=250)
    inset = max(36, (y2 - y1) // 5)
    for x in range(x1 + 40, x2 - 40, 16):
        draw.rectangle((x, y1 + inset, x + 6, y2 - inset), fill=250 if dark else 20)


def test_35_dialogues_survive_overlaps_in_original_space() -> None:
    image = Image.new("L", (400, 7000), 128)
    expected: list[BBox] = []
    for index in range(35):
        y = 50 + 200 * index
        box = (110, y, 290, y + 100)
        expected.append(box)
        _draw_dialogue(image, box, dark=index % 2 == 1)
    seeds = hibi_bubble_seeds(image)
    assert len(seeds) == len({seed["id"] for seed in seeds}) == 35
    for seed, annotated in zip(seeds, expected, strict=True):
        x1, y1, x2, y2 = seed["bbox"]
        assert iou((x1, y1, x2, y2), annotated) >= 0.94
        assert seed["source"] == "model"
        assert seed["detector_model_key"] == "hibi_global"


@pytest.mark.parametrize("dark", [True, False])
def test_seam_sees_whole_dialogue_and_one_copy_of_the_line(dark: bool) -> None:
    image = Image.new("L", (400, 1600), 128)
    annotated = (100, 550, 280, 650)
    _draw_dialogue(image, annotated, dark=dark)
    (box,) = detect_hibi_bubbles(image)
    assert iou(box, annotated) > 0.94
    lines = [HibiLine("one copy", (130, 580, 250, 600)), HibiLine("one copy", (130, 580, 250, 620))]
    (block,) = merge_hibi_lines([OCRInputRegion("bubble", box)], lines, image.size, discover=True)
    assert block.text == "one copy"
    assert block.region.bbox == box


@pytest.mark.parametrize("dark", [True, False])
def test_dialogue_taller_than_overlap_is_recovered_across_both_cuts(dark: bool) -> None:
    image = Image.new("L", (400, 2000), 128)
    # Both [0, 600) and [300, 900) cut this component.
    annotated = (100, 260, 280, 640)
    _draw_dialogue(image, annotated, dark=dark)
    (box,) = detect_hibi_bubbles(image)
    assert iou(box, annotated) > 0.94


def test_page_tiers_follow_direction_and_ignore_empty_panels_and_margins() -> None:
    image = Image.new("L", (600, 480), 128)
    draw = ImageDraw.Draw(image)
    draw.rectangle((0, 0, 599, 50), fill=255)
    draw.ellipse((300, 300, 500, 435), fill=255)
    draw.rectangle((10, 290, 230, 420), fill=10)
    left = (60, 110, 240, 210)
    right = (345, 100, 525, 200)
    _draw_dialogue(image, left, dark=False)
    _draw_dialogue(image, right, dark=True)
    a, b = detect_hibi_bubbles(image)
    assert iou(a, left) >= 0.94 and iou(b, right) >= 0.94
    assert detect_hibi_bubbles(image, rtl=True) == [b, a]
    assert detect_hibi_bubbles(image.convert("P")) == [a, b]
    assert detect_hibi_bubbles(Image.new("RGB", (800, 1800), "white")) == []


def test_normalized_xywh_uses_crop_size_then_offset_and_clips_to_both_bounds() -> None:
    line = project_line(
        "words", (0.2, 0.25, 0.5, 0.6), crop=(100, 18000, 600, 18200),
        image_size=(720, 18950), geometry_source="real",
    )
    assert line == HibiLine("words", (200, 18050, 450, 18170))
    clipped = project_line(
        "edge", (-0.2, 0.5, 1.5, 0.7), crop=(100, 800, 500, 1000),
        image_size=(400, 980), geometry_source="real",
    )
    assert clipped == HibiLine("edge", (100, 900, 400, 980))


def test_discovery_rejects_fabricated_geometry_and_empty_crops() -> None:
    for source in ("synthetic", "estimated"):
        assert project_line(
            "text", (0, 0, 1, 1), crop=(0, 0, 100, 100), image_size=(100, 100),
            geometry_source=source,
        ) is None
    for crop in [(0, 0, 0, 50), (0, 160, 80, 170), (80, 20, 5, 60)]:
        assert project_line(
            "text", (0, 0, 1, 1), crop=crop, image_size=(100, 100), geometry_source="real",
        ) is None
    assert merge_hibi_lines([], [HibiLine("bad", (5, 5, 5, 12))], (100, 100), discover=True) == []


def test_nested_assignment_prefers_smallest_and_respects_manual_boxes_and_order() -> None:
    outer = OCRInputRegion("outer", (100, 100, 380, 415), "manual", "manual-key")
    inner = OCRInputRegion("inner", (160, 180, 300, 300), "manual")
    lines = [
        HibiLine("outside", (2, 3, 15, 17)),
        HibiLine("second word", (168, 245, 280, 270)),
        HibiLine("first word︕", (165, 195, 290, 220)),
    ]
    a, b = merge_hibi_lines([outer, inner], lines, (500, 500))
    assert a.region is outer and a.text == ""
    assert b.region is inner and b.text == "first word︕ second word"


def test_vertical_columns_run_right_to_left_then_top_to_bottom_with_latin_words() -> None:
    bubble = OCRInputRegion("jp", (10, 10, 310, 250))
    lines = [
        HibiLine("世 界︕", (80, 25, 100, 180)),
        HibiLine("んにちは", (203, 112, 223, 230)),
        HibiLine("こ", (200, 45, 220, 105)),
        HibiLine("New\n  York", (35, 35, 65, 180)),
    ]
    (group,) = merge_hibi_lines([bubble], lines, (600, 700))
    assert group.text == "こんにちは世界！New York"


def test_orphans_are_local_to_the_band_and_keep_repeated_words_in_other_places() -> None:
    lines = [
        HibiLine("free text", (15, 18300, 135, 18324)),
        HibiLine("next line", (14, 18030, 138, 18055)),
        HibiLine("free text", (15, 18000, 135, 18024)),
    ]
    assert merge_hibi_lines([], lines, (720, 18950)) == []
    groups = merge_hibi_lines([], lines, (720, 18950), discover=True)
    assert [block.text for block in groups] == ["free text next line", "free text"]
    assert groups[0].region.bbox == (0, 17986, 153, 18069)
    assert groups == merge_hibi_lines([], lines[::-1], (720, 18950), discover=True)
