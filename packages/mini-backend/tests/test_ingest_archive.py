from __future__ import annotations

from io import BytesIO
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
import zipfile
from types import SimpleNamespace
from unittest.mock import patch

from PIL import Image

os.environ["MINI_BACKEND_WARMUP_DETECTOR"] = "0"

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from _import_guard import optional_import_error
import utils.pdf_lossless as pdf_lossless
EPUB_IMPORT_ERROR: Exception | None = None
try:
    from utils.pdf_lossless import ArchiveEntryLimitError, extract_epub_images
except Exception as exc:  # pragma: no cover - optional runtime deps
    EPUB_IMPORT_ERROR = optional_import_error(exc)

IMPORT_ERROR: Exception | None = None
try:
    from routers import ingest
except Exception as exc:  # pragma: no cover - optional runtime deps
    IMPORT_ERROR = optional_import_error(exc)

try:
    import py7zr
except Exception:  # pragma: no cover - optional runtime deps
    py7zr = None

APP_IMPORT_ERROR: Exception | None = None
try:
    from fastapi.testclient import TestClient

    import app as mini_app
except Exception as exc:  # pragma: no cover - optional runtime deps
    APP_IMPORT_ERROR = optional_import_error(exc)


def _png_bytes(seed: int, size: int = 8) -> bytes:
    color = ((seed * 37) % 256, (seed * 71) % 256, (seed * 113) % 256)
    buffer = BytesIO()
    Image.new("RGB", (size, size), color).save(buffer, format="PNG")
    return buffer.getvalue()


def _build_7z(members: list[tuple[str, bytes]]) -> bytes:
    buffer = BytesIO()
    with py7zr.SevenZipFile(buffer, mode="w") as archive:
        for name, data in members:
            archive.writef(BytesIO(data), arcname=name)
    return buffer.getvalue()


def _build_zip(members: list[tuple[str, bytes]]) -> bytes:
    buffer = BytesIO()
    with zipfile.ZipFile(buffer, mode="w", compression=zipfile.ZIP_STORED) as archive:
        for name, data in members:
            archive.writestr(name, data)
    return buffer.getvalue()


def _pdf_bytes(page_seeds: list[int]) -> bytes:
    pages = [Image.new("RGB", (32, 32), (seed * 29 % 256, 80, 140)) for seed in page_seeds]
    buffer = BytesIO()
    pages[0].save(buffer, format="PDF", save_all=True, append_images=pages[1:])
    return buffer.getvalue()


@unittest.skipIf(IMPORT_ERROR is not None, f"optional runtime dependencies missing: {IMPORT_ERROR}")
@unittest.skipUnless(py7zr is not None, "py7zr is not installed")
class SevenZipIngestTests(unittest.TestCase):
    def test_valid_cb7_archive_returns_png_items(self) -> None:
        payload = _build_7z([("p0.png", _png_bytes(1)), ("p1.png", _png_bytes(2))])

        items, warnings = ingest._extract_from_7z_payload(payload, "chapter.cb7")

        self.assertEqual(warnings, [])
        self.assertEqual([item["original_name"] for item in items], ["p0.png", "p1.png"])
        self.assertTrue(all(item["mime_type"] == "image/png" for item in items))
        for item in items:
            with Image.open(BytesIO(item["payload"])) as image:
                self.assertEqual(image.format, "PNG")

    def test_non_image_members_are_ignored(self) -> None:
        payload = _build_7z([("notes.txt", b"plain text"), ("p0.png", _png_bytes(3))])

        items, warnings = ingest._extract_from_7z_payload(payload, "chapter.cb7")

        self.assertEqual(warnings, [])
        self.assertEqual([item["original_name"] for item in items], ["p0.png"])

    def test_entry_count_cap_keeps_the_first_entries_and_warns(self) -> None:
        members = [(f"p{index}.png", _png_bytes(index)) for index in range(3)]
        payload = _build_7z(members)

        with patch.object(ingest, "_MAX_ENTRIES", 2):
            items, warnings = ingest._extract_from_7z_payload(payload, "chapter.cb7")

        self.assertEqual([item["original_name"] for item in items], ["p0.png", "p1.png"])
        self.assertEqual(len(warnings), 1)
        self.assertIn("too many archive entries (3)", warnings[0])
        self.assertIn("processing only the first 2", warnings[0])

    def test_entry_larger_than_the_per_entry_cap_is_skipped(self) -> None:
        png = _png_bytes(4)
        payload = _build_7z([("big.png", png)])

        with patch.object(ingest, "_MAX_ENTRY_BYTES", len(png) - 1):
            items, warnings = ingest._extract_from_7z_payload(payload, "chapter.cb7")

        self.assertEqual(items, [])
        self.assertEqual(warnings, ["chapter.cb7: entry too large, skipped: big.png"])

    def test_output_budget_is_enforced_during_extraction(self) -> None:
        payload = _build_7z([("p0.png", _png_bytes(12)), ("p1.png", _png_bytes(13))])

        with self.assertRaises(ValueError) as caught:
            ingest._extract_from_7z_payload(payload, "chapter.cb7", budget_bytes=1)

        self.assertIn("CB7 archive expands beyond the supported limit", str(caught.exception))

    def test_corrupt_cb7_raises_value_error(self) -> None:
        with self.assertRaises(ValueError) as caught:
            ingest._extract_from_7z_payload(b"not a seven zip archive", "chapter.cb7")

        self.assertIn("invalid CB7 file", str(caught.exception))

    def test_decompression_bomb_is_reported_as_an_expansion_limit(self) -> None:
        payload = _build_7z([("p0.png", _png_bytes(9))])

        with patch.object(
            py7zr.SevenZipFile,
            "extract",
            side_effect=ingest.DecompressionBombError("decompressed size exceeds limit"),
        ):
            with self.assertRaises(ValueError) as caught:
                ingest._extract_from_7z_payload(payload, "chapter.cb7")

        self.assertIn("CB7 archive expands beyond the supported limit", str(caught.exception))
        self.assertNotIn("invalid CB7 file", str(caught.exception))

    def test_missing_py7zr_raises_runtime_error(self) -> None:
        with patch.object(ingest, "py7zr", None):
            with self.assertRaises(RuntimeError) as caught:
                ingest._extract_from_7z_payload(_build_7z([("p0.png", _png_bytes(5))]), "chapter.cb7")

        self.assertEqual(str(caught.exception), "CB7 support is unavailable (missing py7zr dependency)")


@unittest.skipIf(IMPORT_ERROR is not None, f"optional runtime dependencies missing: {IMPORT_ERROR}")
class ZipIngestTests(unittest.TestCase):
    def test_valid_cbz_archive_returns_png_items(self) -> None:
        payload = _build_zip([("p0.png", _png_bytes(6)), ("p1.png", _png_bytes(7))])

        items, warnings = ingest._extract_from_zip_payload(payload, "chapter.cbz")

        self.assertEqual(warnings, [])
        self.assertEqual([item["original_name"] for item in items], ["p0.png", "p1.png"])
        for item in items:
            with Image.open(BytesIO(item["payload"])) as image:
                self.assertEqual(image.format, "PNG")

    def test_non_image_members_are_ignored(self) -> None:
        payload = _build_zip([("notes.txt", b"plain text"), ("p0.png", _png_bytes(8))])

        items, warnings = ingest._extract_from_zip_payload(payload, "chapter.cbz")

        self.assertEqual(warnings, [])
        self.assertEqual([item["original_name"] for item in items], ["p0.png"])

    def test_invalid_zip_raises_value_error(self) -> None:
        with self.assertRaises(ValueError) as caught:
            ingest._extract_from_zip_payload(b"not a zip archive", "chapter.cbz")

        self.assertIn("invalid ZIP/CBZ file", str(caught.exception))

    def test_entry_count_cap_keeps_the_first_entries_and_warns(self) -> None:
        members = [(f"p{index}.png", _png_bytes(index)) for index in range(3)]
        payload = _build_zip(members)

        with patch.object(ingest, "_MAX_ENTRIES", 2):
            items, warnings = ingest._extract_from_zip_payload(payload, "chapter.cbz")

        self.assertEqual([item["original_name"] for item in items], ["p0.png", "p1.png"])
        self.assertEqual(len(warnings), 1)
        self.assertIn("too many archive entries (3)", warnings[0])

    def test_output_budget_stops_before_the_first_page(self) -> None:
        payload = _build_zip([("p0.png", _png_bytes(14)), ("p1.png", _png_bytes(15))])

        items, warnings = ingest._extract_from_zip_payload(payload, "chapter.cbz", budget_bytes=1)

        self.assertEqual(items, [])
        self.assertEqual(warnings, ["chapter.cbz: output exceeds the supported size, remaining items skipped"])


@unittest.skipIf(
    IMPORT_ERROR is not None or EPUB_IMPORT_ERROR is not None,
    f"optional runtime dependencies missing: {IMPORT_ERROR or EPUB_IMPORT_ERROR}",
)
class EpubIngestTests(unittest.TestCase):
    def test_valid_epub_returns_png_items(self) -> None:
        payload = _build_zip([("p0.png", _png_bytes(30)), ("p1.png", _png_bytes(31))])

        items = extract_epub_images(
            payload, max_entries=10, max_entry_bytes=1024 * 1024, budget_bytes=1024 * 1024
        )

        self.assertEqual([name for name, _ in items], ["p0.png", "p1.png"])
        for _, png_bytes in items:
            with Image.open(BytesIO(png_bytes)) as image:
                self.assertEqual(image.format, "PNG")

    def test_entry_count_limit_rejects_before_decoding(self) -> None:
        payload = _build_zip([(f"p{index}.png", _png_bytes(40 + index)) for index in range(3)])

        with self.assertRaises(ArchiveEntryLimitError):
            extract_epub_images(
                payload, max_entries=2, max_entry_bytes=1024 * 1024, budget_bytes=1024 * 1024
            )

    def test_non_image_entries_count_toward_entry_limit(self) -> None:
        payload = _build_zip(
            [
                ("meta0.xhtml", b"<html/>"),
                ("meta1.xhtml", b"<html/>"),
                ("p0.png", _png_bytes(44)),
            ]
        )

        with self.assertRaises(ArchiveEntryLimitError):
            extract_epub_images(
                payload, max_entries=2, max_entry_bytes=1024 * 1024, budget_bytes=1024 * 1024
            )

    def test_declared_entry_size_limit_rejects_before_reading(self) -> None:
        png = _png_bytes(41)
        payload = _build_zip([("big.png", png)])

        with self.assertRaises(ArchiveEntryLimitError):
            extract_epub_images(
                payload, max_entries=10, max_entry_bytes=len(png) - 1, budget_bytes=1024 * 1024
            )

    def test_total_budget_limit_rejects_second_entry(self) -> None:
        first = _png_bytes(42)
        second = _png_bytes(43)
        payload = _build_zip([("p0.png", first), ("p1.png", second)])

        with self.assertRaises(ArchiveEntryLimitError):
            extract_epub_images(
                payload,
                max_entries=10,
                max_entry_bytes=1024 * 1024,
                budget_bytes=len(first) + 1,
            )

    def test_http_large_archive_returns_413(self) -> None:
        if APP_IMPORT_ERROR is not None:
            self.skipTest(f"backend app unavailable: {APP_IMPORT_ERROR}")
        payload = _build_zip([(f"p{index}.png", _png_bytes(50 + index)) for index in range(3)])
        client = TestClient(mini_app.app)
        with patch.object(ingest, "_MAX_ENTRIES", 2):
            response = client.post(
                "/ingest/images",
                files=[("files", ("chapter.epub", payload, "application/epub+zip"))],
            )

        self.assertEqual(response.status_code, 413)
        self.assertIn("archive", response.json()["detail"])


@unittest.skipIf(IMPORT_ERROR is not None, f"optional runtime dependencies missing: {IMPORT_ERROR}")
class RarIngestTests(unittest.TestCase):
    @staticmethod
    def _fake_rar(payloads: list[tuple[str, bytes]], *, declared_sizes: dict[str, int] | None = None):
        sizes = declared_sizes or {}

        class FakeInfo:
            def __init__(self, name: str, data: bytes) -> None:
                self.filename = name
                self.is_dir = False
                self.file_size = sizes.get(name, len(data))

        class FakeRarFile:
            def __init__(self, _payload: bytes) -> None:
                self.payloads = payloads

            def __enter__(self) -> "FakeRarFile":
                return self

            def __exit__(self, *_args: object) -> bool:
                return False

            def infolist(self) -> list[FakeInfo]:
                return [FakeInfo(name, data) for name, data in payloads]

            def open(self, info: FakeInfo, mode: str = "r") -> BytesIO:
                data = next(data for name, data in payloads if name == info.filename)
                return BytesIO(data + b"x" * 32)

        return SimpleNamespace(RarFile=FakeRarFile)

    def _extract(self, payloads: list[tuple[str, bytes]], *, max_entries: int, max_entry_bytes: int, budget_bytes: int, declared_sizes: dict[str, int] | None = None):
        fake_rar = self._fake_rar(payloads, declared_sizes=declared_sizes)
        with patch.dict(sys.modules, {"rarfile": fake_rar}), patch.object(
            pdf_lossless, "_HAS_RARFILE", True
        ):
            from utils.pdf_lossless import extract_rar_images

            return extract_rar_images(
                b"fake-rar",
                max_entries=max_entries,
                max_entry_bytes=max_entry_bytes,
                budget_bytes=budget_bytes,
            )

    def test_valid_rar_bytes_become_png_items(self) -> None:
        items = self._extract(
            [("p0.png", _png_bytes(60)), ("p1.png", _png_bytes(61))],
            max_entries=10,
            max_entry_bytes=1024 * 1024,
            budget_bytes=1024 * 1024,
        )
        self.assertEqual([name for name, _ in items], ["p0.png", "p1.png"])

    def test_entry_count_and_declared_size_limits_apply(self) -> None:
        png = _png_bytes(62)
        with self.assertRaises(ArchiveEntryLimitError):
            self._extract(
                [("p0.png", png), ("p1.png", png), ("p2.png", png)],
                max_entries=2,
                max_entry_bytes=1024 * 1024,
                budget_bytes=1024 * 1024,
            )
        with self.assertRaises(ArchiveEntryLimitError):
            self._extract(
                [("p0.png", png)],
                max_entries=10,
                max_entry_bytes=len(png) - 1,
                budget_bytes=1024 * 1024,
            )

    def test_chunked_read_enforces_cap_when_header_understates_size(self) -> None:
        png = _png_bytes(63)
        with self.assertRaises(ArchiveEntryLimitError):
            self._extract(
                [("p0.png", png)],
                max_entries=10,
                max_entry_bytes=len(png) - 1,
                budget_bytes=1024 * 1024,
                declared_sizes={"p0.png": 1},
            )

    def test_non_image_entries_count_toward_rar_entry_limit(self) -> None:
        png = _png_bytes(64)
        with self.assertRaises(ArchiveEntryLimitError):
            self._extract(
                [("note1.txt", b"a"), ("note2.txt", b"b"), ("p0.png", png)],
                max_entries=2,
                max_entry_bytes=1024 * 1024,
                budget_bytes=1024 * 1024,
            )


@unittest.skipIf(IMPORT_ERROR is not None, f"optional runtime dependencies missing: {IMPORT_ERROR}")
class PdfIngestTests(unittest.TestCase):
    def setUp(self) -> None:
        if ingest.pdfium is None:
            self.skipTest("pypdfium2 is not installed")

    def test_pdf_pages_become_png_items(self) -> None:
        items, warnings = ingest._extract_from_pdf_payload(_pdf_bytes([1, 2]), "chapter.pdf")

        self.assertEqual(warnings, [])
        self.assertEqual(
            [item["original_name"] for item in items],
            ["page-1-img-1.png", "page-2-img-1.png"],
        )
        for item in items:
            with Image.open(BytesIO(item["payload"])) as image:
                self.assertEqual(image.format, "PNG")

    def test_pdf_stops_at_the_output_budget(self) -> None:
        items, warnings = ingest._extract_from_pdf_payload(
            _pdf_bytes([3, 4]), "chapter.pdf", budget_bytes=1
        )

        self.assertEqual(items, [])
        self.assertEqual(
            warnings,
            ["chapter.pdf: output exceeds the supported size, remaining items skipped"],
        )


@unittest.skipIf(APP_IMPORT_ERROR is not None, f"backend app unavailable: {APP_IMPORT_ERROR}")
class IngestRequestBudgetTests(unittest.TestCase):
    @staticmethod
    def _post_two_images(*, budget: int | None = None):
        files = [
            ("files", ("a.png", _png_bytes(20), "image/png")),
            ("files", ("b.png", _png_bytes(21), "image/png")),
        ]
        client = TestClient(mini_app.app)
        if budget is None:
            return client.post("/ingest/images", files=files)
        with patch.object(ingest, "_MAX_REQUEST_OUTPUT_BYTES", budget):
            return client.post("/ingest/images", files=files)

    def test_two_uploads_are_returned(self) -> None:
        response = self._post_two_images()

        self.assertEqual(response.status_code, 200)
        with zipfile.ZipFile(BytesIO(response.content)) as bundle:
            pages = [name for name in bundle.namelist() if name.startswith("images/")]
        self.assertEqual(len(pages), 2)

    def test_budget_applies_across_uploads(self) -> None:
        response = self._post_two_images(budget=1)

        self.assertEqual(response.status_code, 400)
        self.assertIn("output exceeds the supported size", response.json()["detail"])

    def test_budget_accepts_the_first_page_and_refuses_the_next_file(self) -> None:
        first_page_bytes = len(ingest._to_png_bytes(_png_bytes(20)))

        response = self._post_two_images(budget=first_page_bytes + 1)

        self.assertEqual(response.status_code, 200)
        with zipfile.ZipFile(BytesIO(response.content)) as bundle:
            pages = [name for name in bundle.namelist() if name.startswith("images/")]
            manifest = json.loads(bundle.read("manifest.json"))
        self.assertEqual(len(pages), 1)
        self.assertEqual(manifest["total_output_images"], 1)
        self.assertTrue(
            any("output exceeds the supported size" in warning for warning in manifest["warnings"])
        )

    def test_response_stores_png_deflates_manifest_and_closes_spool(self) -> None:
        created: list[tempfile.SpooledTemporaryFile[bytes]] = []
        real_spool = tempfile.SpooledTemporaryFile

        def tracking_spool(*args: object, **kwargs: object) -> tempfile.SpooledTemporaryFile[bytes]:
            spool = real_spool(*args, **kwargs)
            created.append(spool)
            return spool

        with patch("tempfile.SpooledTemporaryFile", tracking_spool):
            response = self._post_two_images()

        self.assertEqual(response.status_code, 200)
        self.assertEqual(len(created), 1)
        self.assertTrue(created[0].closed)
        with zipfile.ZipFile(BytesIO(response.content)) as bundle:
            for name in bundle.namelist():
                info = bundle.getinfo(name)
                if name == "manifest.json":
                    self.assertEqual(info.compress_type, zipfile.ZIP_DEFLATED)
                else:
                    self.assertTrue(name.endswith(".png"))
                    self.assertEqual(info.compress_type, zipfile.ZIP_STORED)

    def test_write_error_closes_spool_without_leaking(self) -> None:
        created: list[tempfile.SpooledTemporaryFile[bytes]] = []
        real_spool = tempfile.SpooledTemporaryFile

        def tracking_spool(*args: object, **kwargs: object) -> tempfile.SpooledTemporaryFile[bytes]:
            spool = real_spool(*args, **kwargs)
            created.append(spool)
            return spool

        with (
            patch("tempfile.SpooledTemporaryFile", tracking_spool),
            patch.object(ingest, "_write_ingest_zip", side_effect=RuntimeError("disk full")),
            self.assertRaises(RuntimeError),
        ):
            self._post_two_images()

        self.assertEqual(len(created), 1)
        self.assertTrue(created[0].closed)


@unittest.skipIf(IMPORT_ERROR is not None, f"optional runtime dependencies missing: {IMPORT_ERROR}")
class IngestZipCompressionTests(unittest.TestCase):
    def test_zip_compress_type_follows_extension(self) -> None:
        self.assertEqual(ingest._zip_compress_type("a.PNG"), zipfile.ZIP_STORED)
        self.assertEqual(ingest._zip_compress_type("dir/a.JPG"), zipfile.ZIP_STORED)
        self.assertEqual(ingest._zip_compress_type("a.jpeg"), zipfile.ZIP_STORED)
        self.assertEqual(ingest._zip_compress_type("a.webp"), zipfile.ZIP_STORED)
        self.assertEqual(ingest._zip_compress_type("a.avif"), zipfile.ZIP_STORED)
        self.assertEqual(ingest._zip_compress_type("a.gif"), zipfile.ZIP_STORED)
        self.assertEqual(ingest._zip_compress_type("a.jxl"), zipfile.ZIP_STORED)
        self.assertEqual(ingest._zip_compress_type("a.HEIC"), zipfile.ZIP_STORED)
        self.assertEqual(ingest._zip_compress_type("a.heif"), zipfile.ZIP_STORED)
        self.assertEqual(ingest._zip_compress_type(".png"), zipfile.ZIP_DEFLATED)
        self.assertEqual(ingest._zip_compress_type("README"), zipfile.ZIP_DEFLATED)
        self.assertEqual(ingest._zip_compress_type("manifest.json"), zipfile.ZIP_DEFLATED)
        self.assertEqual(ingest._zip_compress_type("note.txt"), zipfile.ZIP_DEFLATED)

    def test_write_ingest_zip_stores_images_and_deflates_manifest(self) -> None:
        spool = tempfile.SpooledTemporaryFile(max_size=32)
        try:
            ingest._write_ingest_zip(
                spool,
                [],
                [
                    {
                        "source_file": "chapter.png",
                        "original_name": "page.jpg",
                        "mime_type": "image/jpeg",
                        "payload": b"jpeg-bytes",
                    }
                ],
                [],
            )
            spool.seek(0)
            with zipfile.ZipFile(spool) as archive:
                image_name = "images/0001-chapter-page.png"
                self.assertEqual(archive.read(image_name), b"jpeg-bytes")
                self.assertEqual(
                    archive.getinfo(image_name).compress_type,
                    zipfile.ZIP_STORED,
                )
                self.assertEqual(
                    archive.getinfo("manifest.json").compress_type,
                    zipfile.ZIP_DEFLATED,
                )
        finally:
            spool.close()

    def test_iter_ingest_archive_closes_spool(self) -> None:
        spool = tempfile.SpooledTemporaryFile(max_size=8)
        payload = b"abcdefghij" * 20
        spool.write(payload)
        spool.seek(0)
        chunks = list(ingest._iter_ingest_archive(spool, chunk_size=7))
        self.assertEqual(b"".join(chunks), payload)
        self.assertTrue(spool.closed)
        # BackgroundTask(archive.close) runs after generator cleanup; double-close must be safe.
        spool.close()
        self.assertTrue(spool.closed)


if __name__ == "__main__":
    unittest.main()
