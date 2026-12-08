"""ZIP packaging for cleaned outputs, spooled to disk beyond a memory threshold."""

from __future__ import annotations

from collections.abc import Iterator, Mapping, Sequence
import json
import os
import tempfile
from typing import IO
import zipfile

from pipelines.batch.orchestrator import CleanedImage

# PNGs are already held in memory by the batch; spooling the archive keeps the
# peak from doubling on large batches.
_SPOOL_MAX_BYTES = 32 * 1024 * 1024
_CHUNK_BYTES = 64 * 1024
REPORT_FILENAME = "batch_report.json"
_STORED_IMAGE_EXTENSIONS = frozenset(
    {".png", ".jpg", ".jpeg", ".webp", ".avif", ".gif", ".jxl", ".heic", ".heif"}
)


def _entry_compress_type(name: str) -> int:
    extension = os.path.splitext((name or "").strip().lower())[1]
    if extension in _STORED_IMAGE_EXTENSIONS:
        return zipfile.ZIP_STORED
    return zipfile.ZIP_DEFLATED


def build_batch_archive(
    cleaned: Sequence[CleanedImage],
    report_payload: Mapping[str, object],
) -> IO[bytes]:
    """Return a readable, rewound file object owned by the caller (must close)."""
    spool = tempfile.SpooledTemporaryFile(max_size=_SPOOL_MAX_BYTES)
    try:
        with zipfile.ZipFile(spool, mode="w") as archive:
            for item in cleaned:
                compress_type = _entry_compress_type(item.output_file)
                if item.path is not None:
                    archive.write(
                        item.path,
                        arcname=item.output_file,
                        compress_type=compress_type,
                    )
                else:
                    archive.writestr(
                        item.output_file,
                        item.read_bytes(),
                        compress_type=compress_type,
                    )
            archive.writestr(
                REPORT_FILENAME,
                json.dumps(report_payload, ensure_ascii=False, indent=2),
                compress_type=zipfile.ZIP_DEFLATED,
            )
        spool.seek(0)
    except BaseException:
        spool.close()
        raise
    return spool


def iter_file_chunks(handle: IO[bytes], chunk_size: int = _CHUNK_BYTES) -> Iterator[bytes]:
    while chunk := handle.read(chunk_size):
        yield chunk
