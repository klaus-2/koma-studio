from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
import re

_PAGE_HEADER_RE = re.compile(r"^>{8}\[(.+?)\]<{8}\s*$")
_ENTRY_HEADER_RE = re.compile(
    r"^-{16}\[(\d+)\]-{16}\[([0-9eE.+-]+),([0-9eE.+-]+),(\d+)\]\s*$"
)
_DEFAULT_GROUPS = ["框内", "框外", "涂白"]


@dataclass(slots=True)
class LabelPlusEntry:
    index: int
    x: float
    y: float
    group: int
    text: str


@dataclass(slots=True)
class LabelPlusPage:
    filename: str
    entries: list[LabelPlusEntry] = field(default_factory=list)


@dataclass(slots=True)
class LabelPlusDocument:
    groups: list[str] = field(default_factory=lambda: list(_DEFAULT_GROUPS))
    comment: str = ""
    pages: list[LabelPlusPage] = field(default_factory=list)


def is_labelplus_text(text: str) -> bool:
    first_line = (text.lstrip("\ufeff").splitlines() or [""])[0].strip()
    return first_line.startswith("1,0")


def parse_labelplus(text: str) -> LabelPlusDocument:
    cleaned = text.lstrip("\ufeff")
    lines = cleaned.splitlines()
    if not lines or not lines[0].strip().startswith("1,0"):
        raise ValueError("Invalid LabelPlus header (expected '1,0')")

    groups: list[str] = []
    comment_lines: list[str] = []
    pages: list[LabelPlusPage] = []

    idx = 1
    while idx < len(lines) and lines[idx].strip() != "-":
        val = lines[idx].strip()
        if val:
            groups.append(val)
        idx += 1
    if idx < len(lines) and lines[idx].strip() == "-":
        idx += 1

    while idx < len(lines):
        stripped = lines[idx].strip()
        if stripped == "-" or _PAGE_HEADER_RE.match(stripped):
            if stripped == "-":
                idx += 1
            break
        comment_lines.append(lines[idx])
        idx += 1

    current_page: LabelPlusPage | None = None
    current_entry: LabelPlusEntry | None = None
    entry_lines: list[str] = []

    def _flush_entry() -> None:
        nonlocal current_entry, entry_lines
        if current_page is not None and current_entry is not None:
            current_entry.text = "\n".join(entry_lines).strip("\r\n")
            current_page.entries.append(current_entry)
        current_entry = None
        entry_lines = []

    while idx < len(lines):
        raw_line = lines[idx]
        stripped = raw_line.strip()
        page_match = _PAGE_HEADER_RE.match(stripped)
        if page_match:
            _flush_entry()
            current_page = LabelPlusPage(filename=page_match.group(1).strip())
            pages.append(current_page)
            idx += 1
            continue

        entry_match = _ENTRY_HEADER_RE.match(stripped)
        if entry_match:
            _flush_entry()
            if current_page is None:
                current_page = LabelPlusPage(filename="page-1.png")
                pages.append(current_page)
            x_val = max(0.0, min(1.0, float(entry_match.group(2))))
            y_val = max(0.0, min(1.0, float(entry_match.group(3))))
            group_id = max(1, min(9, int(entry_match.group(4))))
            current_entry = LabelPlusEntry(
                index=int(entry_match.group(1)),
                x=x_val,
                y=y_val,
                group=group_id,
                text="",
            )
            idx += 1
            continue

        if current_entry is not None:
            entry_lines.append(raw_line)
        idx += 1

    _flush_entry()
    return LabelPlusDocument(
        groups=groups or list(_DEFAULT_GROUPS),
        comment="\n".join(comment_lines).strip(),
        pages=pages,
    )


def export_labelplus(doc: LabelPlusDocument) -> str:
    out: list[str] = ["1,0"]
    for g in (doc.groups or _DEFAULT_GROUPS)[:9]:
        out.append(g)
    out.append("-")
    if doc.comment:
        out.append(doc.comment)
    out.append("-")

    for page in doc.pages:
        out.append(f">>>>>>>>[{page.filename}]<<<<<<<<")
        for idx, entry in enumerate(page.entries, start=1):
            entry_idx = entry.index if entry.index > 0 else idx
            x_clamped = max(0.0, min(1.0, float(entry.x)))
            y_clamped = max(0.0, min(1.0, float(entry.y)))
            grp = max(1, min(9, int(entry.group)))
            out.append(
                f"----------------[{entry_idx}]----------------[{x_clamped:.3f},{y_clamped:.3f},{grp}]"
            )
            if entry.text:
                out.append(entry.text)
            out.append("")
    return "\n".join(out).rstrip() + "\n"


def apply_labelplus_raw_swap(
    doc: LabelPlusDocument,
    target_dimensions_by_page: Mapping[str, tuple[int, int]],
) -> dict[str, list[dict[str, object]]]:
    mapped: dict[str, list[dict[str, object]]] = {}
    for page in doc.pages:
        dims = target_dimensions_by_page.get(page.filename)
        if dims is None:
            continue
        width, height = max(1, int(dims[0])), max(1, int(dims[1]))
        items: list[dict[str, object]] = []
        for entry in page.entries:
            items.append(
                {
                    "index": entry.index,
                    "group": entry.group,
                    "text": entry.text,
                    "x_norm": entry.x,
                    "y_norm": entry.y,
                    "x_px": round(entry.x * width),
                    "y_px": round(entry.y * height),
                }
            )
        mapped[page.filename] = items
    return mapped
