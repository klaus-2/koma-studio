from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from io import BytesIO
import importlib.util
from pathlib import Path
import xml.etree.ElementTree as ET
import zipfile

_HAS_PYTHON_DOCX = importlib.util.find_spec("docx") is not None

_W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"


@dataclass(slots=True)
class DocxReviewRow:
    page: str
    region_id: str
    source: str
    translation: str
    notes: str = ""


def _build_minimal_docx_bytes(rows: Sequence[DocxReviewRow]) -> bytes:
    content_types = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Override PartName="/word/document.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
        "</Types>"
    )
    rels = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" '
        'Target="word/document.xml"/>'
        "</Relationships>"
    )

    ET.register_namespace("w", _W_NS)
    doc = ET.Element(f"{{{_W_NS}}}document")
    body = ET.SubElement(doc, f"{{{_W_NS}}}body")
    tbl = ET.SubElement(body, f"{{{_W_NS}}}tbl")

    all_rows = [("Page", "Region ID", "Source", "Translation", "Notes")] + [
        (r.page, r.region_id, r.source, r.translation, r.notes) for r in rows
    ]
    for row_vals in all_rows:
        tr = ET.SubElement(tbl, f"{{{_W_NS}}}tr")
        for cell_val in row_vals:
            tc = ET.SubElement(tr, f"{{{_W_NS}}}tc")
            p = ET.SubElement(tc, f"{{{_W_NS}}}p")
            r = ET.SubElement(p, f"{{{_W_NS}}}r")
            t = ET.SubElement(r, f"{{{_W_NS}}}t")
            t.text = cell_val

    doc_xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' + ET.tostring(
        doc, encoding="unicode"
    )

    buf = BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", content_types.encode("utf-8"))
        zf.writestr("_rels/.rels", rels.encode("utf-8"))
        zf.writestr("word/document.xml", doc_xml.encode("utf-8"))
    return buf.getvalue()


def export_review_docx(
    rows: Sequence[DocxReviewRow],
    output_path: Path | None = None,
) -> bytes:
    if _HAS_PYTHON_DOCX:
        import docx  # type: ignore[import-not-found]

        document = docx.Document()
        table = document.add_table(rows=1, cols=5)
        headers = ["Page", "Region ID", "Source", "Translation", "Notes"]
        for i, header in enumerate(headers):
            table.rows[0].cells[i].text = header
        for item in rows:
            cells = table.add_row().cells
            cells[0].text = item.page
            cells[1].text = item.region_id
            cells[2].text = item.source
            cells[3].text = item.translation
            cells[4].text = item.notes
        buf = BytesIO()
        document.save(buf)
        payload = buf.getvalue()
    else:
        payload = _build_minimal_docx_bytes(rows)

    if output_path is not None:
        output_path.parent.mkdir(parents=True, exist_ok=True)
        output_path.write_bytes(payload)
    return payload


def import_review_docx(source: bytes | Path) -> list[DocxReviewRow]:
    raw_bytes = source.read_bytes() if isinstance(source, Path) else source
    with zipfile.ZipFile(BytesIO(raw_bytes), "r") as zf:
        doc_xml = zf.read("word/document.xml")

    root = ET.fromstring(doc_xml)
    parsed: list[DocxReviewRow] = []
    for row_idx, tr in enumerate(root.iter(f"{{{_W_NS}}}tr")):
        cells: list[str] = []
        for tc in tr.findall(f"{{{_W_NS}}}tc"):
            text_parts = [t.text or "" for t in tc.iter(f"{{{_W_NS}}}t")]
            cells.append("".join(text_parts))
        if row_idx == 0 and cells[:2] == ["Page", "Region ID"]:
            continue
        if len(cells) < 4:
            continue
        parsed.append(
            DocxReviewRow(
                page=cells[0],
                region_id=cells[1],
                source=cells[2],
                translation=cells[3],
                notes=cells[4] if len(cells) > 4 else "",
            )
        )
    return parsed
