from __future__ import annotations

from dataclasses import dataclass
from io import BytesIO
import importlib.util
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


def extract_epub_images(payload: bytes) -> list[tuple[str, bytes]]:
    items: list[tuple[str, bytes]] = []
    with zipfile.ZipFile(BytesIO(payload), mode="r") as zf:
        names = sorted(
            (n for n in zf.namelist() if n.lower().endswith(_IMAGE_EXTS)),
            key=str.lower,
        )
        for name in names:
            raw = zf.read(name)
            with Image.open(BytesIO(raw)) as img:
                buf = BytesIO()
                img.convert("RGB").save(buf, format="PNG")
                items.append((name, buf.getvalue()))
    return items


def extract_rar_images(payload: bytes) -> list[tuple[str, bytes]]:
    if not _HAS_RARFILE:
        raise RuntimeError("CBR/RAR support requires optional 'rarfile' dependency")
    import rarfile  # type: ignore[import-not-found]

    items: list[tuple[str, bytes]] = []
    with rarfile.RarFile(BytesIO(payload)) as rf:
        names = sorted(
            (n for n in rf.namelist() if n.lower().endswith(_IMAGE_EXTS)),
            key=str.lower,
        )
        for name in names:
            raw = rf.read(name)
            with Image.open(BytesIO(raw)) as img:
                buf = BytesIO()
                img.convert("RGB").save(buf, format="PNG")
                items.append((name, buf.getvalue()))
    return items
