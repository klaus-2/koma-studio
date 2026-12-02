from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
import xml.etree.ElementTree as ET


@dataclass(slots=True)
class TranslationUnit:
    unit_id: str
    source: str
    target: str
    note: str = ""


def export_xliff_12(
    units: Sequence[TranslationUnit],
    *,
    source_lang: str = "ja",
    target_lang: str = "en",
    original_file: str = "chapter",
) -> str:
    root = ET.Element(
        "xliff",
        attrib={"version": "1.2", "xmlns": "urn:oasis:names:tc:xliff:document:1.2"},
    )
    file_el = ET.SubElement(
        root,
        "file",
        attrib={
            "original": original_file,
            "source-language": source_lang,
            "target-language": target_lang,
            "datatype": "plaintext",
        },
    )
    body = ET.SubElement(file_el, "body")
    for unit in units:
        tu = ET.SubElement(body, "trans-unit", attrib={"id": unit.unit_id})
        src = ET.SubElement(tu, "source")
        src.text = unit.source
        tgt = ET.SubElement(tu, "target")
        tgt.text = unit.target
        if unit.note:
            note = ET.SubElement(tu, "note")
            note.text = unit.note
    return '<?xml version="1.0" encoding="UTF-8"?>\n' + ET.tostring(
        root, encoding="unicode"
    )


def import_xliff_12(xml_text: str) -> list[TranslationUnit]:
    root = ET.fromstring(xml_text)
    units: list[TranslationUnit] = []
    for elem in root.iter():
        if not elem.tag.endswith("trans-unit"):
            continue
        unit_id = elem.attrib.get("id", "")
        source = ""
        target = ""
        note = ""
        for child in elem:
            if child.tag.endswith("source"):
                source = child.text or ""
            elif child.tag.endswith("target"):
                target = child.text or ""
            elif child.tag.endswith("note"):
                note = child.text or ""
        units.append(
            TranslationUnit(unit_id=unit_id, source=source, target=target, note=note)
        )
    return units


def export_tmx(
    units: Sequence[TranslationUnit],
    *,
    source_lang: str = "ja",
    target_lang: str = "en",
) -> str:
    root = ET.Element("tmx", attrib={"version": "1.4"})
    ET.SubElement(
        root,
        "header",
        attrib={
            "creationtool": "koma-studio",
            "creationtoolversion": "1.5.0",
            "datatype": "plaintext",
            "segtype": "sentence",
            "srclang": source_lang,
        },
    )
    body = ET.SubElement(root, "body")
    for unit in units:
        tu = ET.SubElement(body, "tu", attrib={"tuid": unit.unit_id})
        if unit.note:
            note = ET.SubElement(tu, "note")
            note.text = unit.note
        src_tuv = ET.SubElement(
            tu, "tuv", attrib={"{http://www.w3.org/XML/1998/namespace}lang": source_lang}
        )
        src_seg = ET.SubElement(src_tuv, "seg")
        src_seg.text = unit.source
        tgt_tuv = ET.SubElement(
            tu, "tuv", attrib={"{http://www.w3.org/XML/1998/namespace}lang": target_lang}
        )
        tgt_seg = ET.SubElement(tgt_tuv, "seg")
        tgt_seg.text = unit.target
    return '<?xml version="1.0" encoding="UTF-8"?>\n' + ET.tostring(
        root, encoding="unicode"
    )


def import_tmx(xml_text: str) -> list[TranslationUnit]:
    root = ET.fromstring(xml_text)
    units: list[TranslationUnit] = []
    for tu in root.iter():
        if not tu.tag.endswith("tu"):
            continue
        unit_id = tu.attrib.get("tuid", "")
        note = ""
        segs: list[str] = []
        for child in tu:
            if child.tag.endswith("note"):
                note = child.text or ""
            elif child.tag.endswith("tuv"):
                for sub in child:
                    if sub.tag.endswith("seg"):
                        segs.append(sub.text or "")
        source = segs[0] if len(segs) >= 1 else ""
        target = segs[1] if len(segs) >= 2 else ""
        units.append(
            TranslationUnit(unit_id=unit_id, source=source, target=target, note=note)
        )
    return units
