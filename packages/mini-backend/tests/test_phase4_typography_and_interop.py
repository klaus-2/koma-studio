from __future__ import annotations

from io import BytesIO
from pathlib import Path
import zipfile

import cv2
import numpy as np
from PIL import Image

from services.typography_shapes import (
    contour_to_bezier_nodes,
    detect_shapes,
    split_bubble_mask_at_neck,
)
from utils.docx_io import DocxReviewRow, export_review_docx, import_review_docx
from utils.labelplus_io import (
    LabelPlusDocument,
    LabelPlusEntry,
    LabelPlusPage,
    apply_labelplus_raw_swap,
    export_labelplus,
    is_labelplus_text,
    parse_labelplus,
)
from utils.mokuro_export import (
    InteropPageSpec,
    InteropRegion,
    export_fixed_layout_epub,
    export_mokuro_json,
    export_svg_text_handoff,
    partition_chapter_pages,
    render_annotated_proof_sheet,
)
from utils.pdf_lossless import extract_pdf_images_lossless
from utils.psd_native_io import (
    BulkPsdPageSpec,
    NativeTextLayerSpec,
    export_bulk_multipage_psd,
    export_native_psd,
    import_native_psd,
)
from utils.xliff_io import (
    TranslationUnit,
    export_tmx,
    export_xliff_12,
    import_tmx,
    import_xliff_12,
)


def test_split_bubble_mask_at_neck_and_bezier_nodes() -> None:
    mask = np.zeros((220, 140), dtype=np.uint8)
    cv2.circle(mask, (70, 55), 42, 255, -1)
    cv2.circle(mask, (70, 165), 42, 255, -1)
    cv2.rectangle(mask, (64, 92), (76, 128), 255, -1)

    lobes = split_bubble_mask_at_neck(mask, min_lobe_area=400)
    assert len(lobes) == 2

    contours, _ = cv2.findContours(lobes[0], cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    nodes = contour_to_bezier_nodes(contours[0], target_nodes=5)
    assert 4 <= len(nodes) <= 6
    assert "anchor" in nodes[0] and "in_handle" in nodes[0] and "out_handle" in nodes[0]

    rgb = np.zeros((220, 140, 3), dtype=np.uint8)
    rgb[mask > 0] = (255, 255, 255)
    shapes = detect_shapes(rgb)
    assert len(shapes) >= 1
    assert shapes[0].bezier_nodes is not None


def test_native_psd_roundtrip_and_bulk(tmp_path: Path) -> None:
    orig = Image.new("RGB", (120, 160), (240, 240, 240))
    clean = Image.new("RGB", (120, 160), (255, 255, 255))
    text_img = Image.new("RGBA", (60, 24), (0, 0, 0, 255))
    specs = [
        NativeTextLayerSpec(
            name="bubble_1",
            text="Olá, mundo!",
            left=20,
            top=30,
            width=60,
            height=24,
            font_family="WildWords",
            font_size=18.0,
            color_rgb=(12, 34, 56),
            alignment="center",
            bold=True,
            image=text_img,
        )
    ]

    psd_path = tmp_path / "native.psd"
    export_native_psd(
        original=orig,
        cleaned=clean,
        text_layers=specs,
        output_path=psd_path,
        compression="rle",
    )
    imported = import_native_psd(psd_path)
    assert imported.width == 120 and imported.height == 160
    assert imported.original_image is not None
    assert imported.cleaned_image is not None
    assert len(imported.text_layers) == 1
    assert imported.text_layers[0].text == "Olá, mundo!"
    assert imported.text_layers[0].font_family == "WildWords"
    assert imported.text_layers[0].left == 20 and imported.text_layers[0].top == 30

    bulk_path = tmp_path / "bulk.psd"
    export_bulk_multipage_psd(
        [
            BulkPsdPageSpec(page_name="Page 001", original=orig, cleaned=clean, text_layers=specs),
            BulkPsdPageSpec(page_name="Page 002", original=orig, cleaned=clean, text_layers=specs),
        ],
        bulk_path,
    )
    bulk_imported = import_native_psd(bulk_path)
    assert "Page 001" in bulk_imported.pages
    assert "Page 002" in bulk_imported.pages


def test_labelplus_roundtrip_and_raw_swap() -> None:
    doc = LabelPlusDocument(
        groups=["框内", "框外", "SFX"],
        comment="Chapter 01",
        pages=[
            LabelPlusPage(
                filename="001.jpg",
                entries=[
                    LabelPlusEntry(index=1, x=0.25, y=0.5, group=1, text="Line 1\nLine 2"),
                    LabelPlusEntry(index=2, x=0.75, y=0.8, group=3, text="BOOM!"),
                ],
            )
        ],
    )
    serialized = export_labelplus(doc)
    assert is_labelplus_text(serialized)
    parsed = parse_labelplus(serialized)
    assert parsed.groups == ["框内", "框外", "SFX"]
    assert len(parsed.pages) == 1
    assert parsed.pages[0].entries[0].text == "Line 1\nLine 2"

    swapped = apply_labelplus_raw_swap(parsed, {"001.jpg": (2000, 3000)})
    assert swapped["001.jpg"][0]["x_px"] == 500
    assert swapped["001.jpg"][0]["y_px"] == 1500


def test_xliff_tmx_and_docx_roundtrip(tmp_path: Path) -> None:
    units = [
        TranslationUnit(unit_id="r1", source="こんにちは", target="Olá", note="Hero"),
        TranslationUnit(unit_id="r2", source="世界", target="Mundo", note=""),
    ]
    xliff = export_xliff_12(units, source_lang="ja", target_lang="pt-BR", original_file="ch1")
    parsed_xliff = import_xliff_12(xliff)
    assert len(parsed_xliff) == 2
    assert parsed_xliff[0].source == "こんにちは"
    assert parsed_xliff[0].target == "Olá"

    tmx = export_tmx(units, source_lang="ja", target_lang="pt-BR")
    parsed_tmx = import_tmx(tmx)
    assert len(parsed_tmx) == 2
    assert parsed_tmx[1].target == "Mundo"

    docx_path = tmp_path / "review.docx"
    rows = [DocxReviewRow(page="001.png", region_id="r1", source="こんにちは", translation="Olá", notes="OK")]
    export_review_docx(rows, docx_path)
    parsed_docx = import_review_docx(docx_path)
    assert len(parsed_docx) == 1
    assert parsed_docx[0].translation == "Olá"


def test_mokuro_epub_svg_proofsheet_and_pdf_lossless() -> None:
    img = Image.new("RGB", (200, 300), (255, 255, 255))
    page = InteropPageSpec(
        img_path="001.png",
        width=200,
        height=300,
        image=img,
        regions=[InteropRegion(region_id="r1", bbox=(20, 30, 120, 80), text="Hello\nWorld", font_size=18)],
    )
    mokuro = export_mokuro_json("Test Vol", [page])
    assert mokuro["version"] == "0.2.0"
    assert mokuro["pages"][0]["blocks"][0]["lines"] == ["Hello", "World"]

    epub_bytes = export_fixed_layout_epub("Test Vol", [page])
    with zipfile.ZipFile(BytesIO(epub_bytes), "r") as zf:
        assert zf.namelist()[0] == "mimetype"
        opf = zf.read("OEBPS/content.opf").decode("utf-8")
        assert "pre-paginated" in opf

    svg = export_svg_text_handoff(200, 300, page.regions)
    assert "<text" in svg and "Hello" in svg

    sheet = render_annotated_proof_sheet(img, page.regions)
    assert sheet.size[0] == 200 and sheet.size[1] > 300

    assert len(partition_chapter_pages([1, 2, 3, 4, 5], mode="split", chunk_size=2)) == 3
    assert partition_chapter_pages([1, 2, 3], mode="merge") == [[1, 2, 3]]

    pdf_buf = BytesIO()
    img.save(pdf_buf, format="PDF")
    extracted = extract_pdf_images_lossless(pdf_buf.getvalue())
    assert len(extracted) == 1
    with Image.open(BytesIO(extracted[0].png_bytes)) as out_img:
        assert out_img.width >= 200 and out_img.height >= 300
