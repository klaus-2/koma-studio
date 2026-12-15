from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field
from html import escape
from io import BytesIO
from pathlib import Path
from typing import Any, Literal
import zipfile

from PIL import Image, ImageDraw

from core.languages import has_rtl_script


@dataclass(slots=True)
class InteropRegion:
    region_id: str
    bbox: tuple[int, int, int, int]
    text: str
    vertical: bool = False
    font_size: int = 16


@dataclass(slots=True)
class InteropPageSpec:
    img_path: str
    width: int
    height: int
    image: Image.Image | None = None
    regions: list[InteropRegion] = field(default_factory=list)


def export_mokuro_json(
    volume_title: str,
    pages: Sequence[InteropPageSpec],
    *,
    title_uuid: str = "koma-studio-volume",
) -> dict[str, Any]:
    return {
        "version": "0.2.0",
        "title": volume_title,
        "title_uuid": title_uuid,
        "volume": volume_title,
        "volume_uuid": f"{title_uuid}-vol1",
        "pages": [
            {
                "version": "0.2.0",
                "img_width": int(page.width),
                "img_height": int(page.height),
                "img_path": page.img_path,
                "blocks": [
                    {
                        "box": list(region.bbox),
                        "vertical": bool(region.vertical),
                        "font_size": int(region.font_size),
                        "lines": region.text.splitlines() or [region.text],
                    }
                    for region in page.regions
                ],
            }
            for page in pages
        ],
    }


def export_fixed_layout_epub(
    title: str,
    pages: Sequence[InteropPageSpec],
    output_path: Path | None = None,
) -> bytes:
    buf = BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("mimetype", b"application/epub+zip", compress_type=zipfile.ZIP_STORED)
        zf.writestr(
            "META-INF/container.xml",
            (
                '<?xml version="1.0" encoding="UTF-8"?>'
                '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
                "<rootfiles>"
                '<rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>'
                "</rootfiles>"
                "</container>"
            ).encode("utf-8"),
            compress_type=zipfile.ZIP_DEFLATED,
        )

        manifest_items: list[str] = []
        spine_items: list[str] = []

        for idx, page in enumerate(pages, start=1):
            img_name = f"images/page_{idx:03d}.png"
            xhtml_name = f"page_{idx:03d}.xhtml"
            img_obj = page.image or Image.new("RGB", (max(1, page.width), max(1, page.height)), (255, 255, 255))
            img_buf = BytesIO()
            img_obj.convert("RGB").save(img_buf, format="PNG")
            zf.writestr(f"OEBPS/{img_name}", img_buf.getvalue(), compress_type=zipfile.ZIP_DEFLATED)

            xhtml = (
                '<?xml version="1.0" encoding="UTF-8"?>'
                '<html xmlns="http://www.w3.org/1999/xhtml">'
                "<head>"
                f'<meta name="viewport" content="width={page.width}, height={page.height}"/>'
                f"<title>{escape(title)} - {idx}</title>"
                "</head>"
                '<body style="margin:0;padding:0;">'
                f'<img src="{img_name}" width="{page.width}" height="{page.height}" alt="Page {idx}"/>'
                "</body></html>"
            )
            zf.writestr(f"OEBPS/{xhtml_name}", xhtml.encode("utf-8"), compress_type=zipfile.ZIP_DEFLATED)
            manifest_items.append(f'<item id="img{idx}" href="{img_name}" media-type="image/png"/>')
            manifest_items.append(
                f'<item id="page{idx}" href="{xhtml_name}" media-type="application/xhtml+xml"/>'
            )
            spine_items.append(f'<itemref idref="page{idx}"/>')

        opf = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">'
            '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">'
            f'<dc:identifier id="uid">{escape(title)}</dc:identifier>'
            f"<dc:title>{escape(title)}</dc:title>"
            "<dc:language>en</dc:language>"
            '<meta property="rendition:layout">pre-paginated</meta>'
            "</metadata>"
            "<manifest>"
            + "".join(manifest_items)
            + "</manifest>"
            "<spine>"
            + "".join(spine_items)
            + "</spine></package>"
        )
        zf.writestr("OEBPS/content.opf", opf.encode("utf-8"), compress_type=zipfile.ZIP_DEFLATED)

    payload = buf.getvalue()
    if output_path is not None:
        output_path.parent.mkdir(parents=True, exist_ok=True)
        output_path.write_bytes(payload)
    return payload


def export_svg_text_handoff(
    width: int,
    height: int,
    regions: Sequence[InteropRegion],
) -> str:
    lines = [
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{int(width)}" height="{int(height)}" viewBox="0 0 {int(width)} {int(height)}">'
    ]
    for region in regions:
        x1, y1, x2, y2 = region.bbox
        cx = (x1 + x2) / 2
        cy = (y1 + y2) / 2
        rtl_attrs = (
            ' direction="rtl" unicode-bidi="embed"'
            if has_rtl_script(region.text)
            else ""
        )
        lines.append(
            f'  <text id="{escape(region.region_id)}" x="{cx:.1f}" y="{cy:.1f}" '
            f'font-size="{int(region.font_size)}" text-anchor="middle"{rtl_attrs}>'
        )
        for idx, line in enumerate(region.text.splitlines() or [region.text]):
            dy = "0" if idx == 0 else "1.2em"
            lines.append(f'    <tspan x="{cx:.1f}" dy="{dy}">{escape(line)}</tspan>')
        lines.append("  </text>")
    lines.append("</svg>")
    return "\n".join(lines)


def render_annotated_proof_sheet(
    image: Image.Image,
    regions: Sequence[InteropRegion],
) -> Image.Image:
    base = image.convert("RGBA")
    legend_height = max(80, 28 + len(regions) * 22)
    sheet = Image.new("RGBA", (base.width, base.height + legend_height), (24, 24, 28, 255))
    sheet.paste(base, (0, 0))
    draw = ImageDraw.Draw(sheet)

    for idx, region in enumerate(regions, start=1):
        x1, y1, x2, y2 = region.bbox
        draw.rectangle([x1, y1, x2, y2], outline=(225, 29, 72, 255), width=2)
        draw.ellipse([x1 - 10, y1 - 10, x1 + 12, y1 + 12], fill=(225, 29, 72, 255))
        draw.text((x1 - 5, y1 - 7), str(idx), fill=(255, 255, 255, 255))
        legend_y = base.height + 12 + (idx - 1) * 22
        draw.text(
            (12, legend_y),
            f"[{idx}] ({region.region_id}): {region.text[:100]}",
            fill=(240, 240, 245, 255),
        )
    return sheet.convert("RGB")


def partition_chapter_pages(
    pages: Sequence[Any],
    *,
    mode: Literal["split", "merge"],
    chunk_size: int = 20,
) -> list[list[Any]]:
    items = list(pages)
    if not items:
        return []
    if mode == "merge":
        return [items]
    size = max(1, int(chunk_size))
    return [items[i : i + size] for i in range(0, len(items), size)]
