from __future__ import annotations

from dataclasses import dataclass
from io import BytesIO
import importlib.util
from typing import IO
import zipfile

from PIL import Image

try:
    import pypdfium2 as pdfium  # type: ignore[import-not-found]
    import pypdfium2.raw as pdfium_c  # type: ignore[import-not-found]
except Exception:  # noqa: BLE001
    pdfium = None
    pdfium_c = None

_HAS_RARFILE = importlib.util.find_spec("rarfile") is not None
_IMAGE_EXTS = (".png", ".jpg", ".jpeg", ".webp", ".avif")


@dataclass(slots=True)
class ExtractedPdfImage:
    page_index: int
    name: str
    png_bytes: bytes
    lossless_embedded: bool


def extract_pdf_images_lossless(
    payload: bytes,
    *,
    fallback_render_scale: float = 2.0,
) -> list[ExtractedPdfImage]:
    if pdfium is None:
        raise RuntimeError("PDF support is unavailable (missing pypdfium2 dependency)")

    try:
        document = pdfium.PdfDocument(payload)
    except Exception as exc:  # noqa: BLE001
        raise ValueError(f"invalid PDF file: {exc}") from exc

    extracted: list[ExtractedPdfImage] = []
    try:
        for page_index in range(len(document)):
            page = document.get_page(page_index)
            page_images: list[ExtractedPdfImage] = []
            try:
                if pdfium_c is not None and hasattr(page, "get_objects"):
                    img_filter = [pdfium_c.FPDF_PAGEOBJ_IMAGE]
                    for obj_idx, obj in enumerate(page.get_objects(filter=img_filter)):
                        bitmap = None
                        try:
                            bitmap = obj.get_bitmap()
                            pil_img = bitmap.to_pil().convert("RGB")
                            buf = BytesIO()
                            pil_img.save(buf, format="PNG")
                            page_images.append(
                                ExtractedPdfImage(
                                    page_index=page_index,
                                    name=f"page-{page_index + 1}-img-{obj_idx + 1}.png",
                                    png_bytes=buf.getvalue(),
                                    lossless_embedded=True,
                                )
                            )
                        except Exception:  # noqa: BLE001
                            continue
                        finally:
                            if bitmap is not None and hasattr(bitmap, "close"):
                                bitmap.close()

                if page_images:
                    extracted.extend(page_images)
                    continue

                bitmap = page.render(scale=fallback_render_scale)
                try:
                    buf = BytesIO()
                    bitmap.to_pil().convert("RGB").save(buf, format="PNG")
                    extracted.append(
                        ExtractedPdfImage(
                            page_index=page_index,
                            name=f"page-{page_index + 1}.png",
                            png_bytes=buf.getvalue(),
                            lossless_embedded=False,
                        )
                    )
                finally:
                    if hasattr(bitmap, "close"):
                        bitmap.close()
            finally:
                if hasattr(page, "close"):
                    page.close()
    finally:
        if hasattr(document, "close"):
            document.close()

    return extracted


class ArchiveEntryLimitError(Exception):
    """An archive exceeds the caller's entry count or byte budget."""


def _read_limited_entry(
    handle: IO[bytes],
    *,
    max_entry_bytes: int,
    budget_bytes: int,
    consumed_bytes: int,
    chunk_size: int = 64 * 1024,
) -> tuple[bytes, int]:
    """Read one entry in bounded chunks without trusting its declared size."""
    chunks: list[bytes] = []
    entry_bytes = 0
    while True:
        chunk = handle.read(chunk_size)
        if not chunk:
            break
        entry_bytes += len(chunk)
        if entry_bytes > max_entry_bytes or consumed_bytes + entry_bytes > budget_bytes:
            raise ArchiveEntryLimitError(
                f"entry exceeds the extraction limit after {entry_bytes} bytes"
            )
        chunks.append(chunk)
    return b"".join(chunks), consumed_bytes + entry_bytes


def _is_archive_dir(info: object) -> bool:
    is_dir = getattr(info, "is_dir", None)
    if callable(is_dir):
        return bool(is_dir())
    if isinstance(is_dir, bool):
        return is_dir
    filename = str(getattr(info, "filename", ""))
    return filename.endswith(("/", "\\"))


def extract_epub_images(
    payload: bytes,
    *,
    max_entries: int,
    max_entry_bytes: int,
    budget_bytes: int,
) -> list[tuple[str, bytes]]:
    items: list[tuple[str, bytes]] = []
    consumed_bytes = 0
    with zipfile.ZipFile(BytesIO(payload), mode="r") as zf:
        all_infos = zf.infolist()
        if len(all_infos) > max_entries:
            raise ArchiveEntryLimitError("archive contains too many entries")
        infos = sorted(
            (
                info
                for info in all_infos
                if not _is_archive_dir(info) and info.filename.lower().endswith(_IMAGE_EXTS)
            ),
            key=lambda info: info.filename.lower(),
        )
        for info in infos:
            if info.file_size > max_entry_bytes or consumed_bytes + info.file_size > budget_bytes:
                raise ArchiveEntryLimitError("archive entry exceeds the maximum entry size")
            with zf.open(info, mode="r") as handle:
                raw, consumed_bytes = _read_limited_entry(
                    handle,
                    max_entry_bytes=max_entry_bytes,
                    budget_bytes=budget_bytes,
                    consumed_bytes=consumed_bytes,
                )
            with Image.open(BytesIO(raw)) as img:
                buf = BytesIO()
                img.convert("RGB").save(buf, format="PNG")
                items.append((info.filename, buf.getvalue()))
    return items


def extract_rar_images(
    payload: bytes,
    *,
    max_entries: int,
    max_entry_bytes: int,
    budget_bytes: int,
) -> list[tuple[str, bytes]]:
    if not _HAS_RARFILE:
        raise RuntimeError("CBR/RAR support requires optional 'rarfile' dependency")
    import rarfile  # type: ignore[import-not-found]

    items: list[tuple[str, bytes]] = []
    consumed_bytes = 0
    with rarfile.RarFile(BytesIO(payload)) as rf:
        all_infos = rf.infolist()
        if len(all_infos) > max_entries:
            raise ArchiveEntryLimitError("archive contains too many entries")
        infos = sorted(
            (
                info
                for info in all_infos
                if not _is_archive_dir(info) and info.filename.lower().endswith(_IMAGE_EXTS)
            ),
            key=lambda info: info.filename.lower(),
        )
        for info in infos:
            if info.file_size > max_entry_bytes or consumed_bytes + info.file_size > budget_bytes:
                raise ArchiveEntryLimitError("archive entry exceeds the maximum entry size")
            with rf.open(info, mode="r") as handle:
                raw, consumed_bytes = _read_limited_entry(
                    handle,
                    max_entry_bytes=max_entry_bytes,
                    budget_bytes=budget_bytes,
                    consumed_bytes=consumed_bytes,
                )
            with Image.open(BytesIO(raw)) as img:
                buf = BytesIO()
                img.convert("RGB").save(buf, format="PNG")
                items.append((info.filename, buf.getvalue()))
    return items
