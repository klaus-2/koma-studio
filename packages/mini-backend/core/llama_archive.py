"""Pinned, redirect-checked downloads and safe extraction for llama.cpp archives.

Both in-process library provisioning and llama-server provisioning use this
module so a release asset is never extracted before its digest matches the
pinned ggml-org/llama.cpp b12651 value.
"""

from __future__ import annotations

import hashlib
import hmac
import os
import stat
import tarfile
import uuid
import zipfile
from collections.abc import Callable, Iterator
from pathlib import Path
from urllib.parse import urljoin

import httpx

from core.cancellation import raise_if_cancelled
from core.url_policy import MAX_DOWNLOAD_REDIRECTS, validate_download_url

LLAMA_CPP_RELEASE_TAG = "b12651"
MAX_LLAMA_ARCHIVE_BYTES = 2 * 1024 * 1024 * 1024
MAX_LLAMA_EXTRACTED_BYTES = 4 * 1024 * 1024 * 1024
_DOWNLOAD_CHUNK_BYTES = 1024 * 1024
_REDIRECT_STATUS = frozenset({301, 302, 303, 307, 308})

# Official release asset digests for ggml-org/llama.cpp tag b12651.
LLAMA_CPP_ASSET_SHA256: dict[str, str] = {
    "llama-b12651-bin-macos-arm64.tar.gz": "264fd872de61679c45ad57e1e21c2a2a54e29b35734ecf3d50f24166447ab8d2",
    "llama-b12651-bin-macos-x64.tar.gz": "34c19771545479a783d3b68c446383ab703033890c052d3ff0b860a5c9f59e56",
    "llama-b12651-bin-ubuntu-arm64.tar.gz": "b4a8d17e16a1b42f6a1395dc5cd6967ec0d98005eb3be85b7eb893b082306ed4",
    "llama-b12651-bin-ubuntu-vulkan-x64.tar.gz": "0bbcf2093f15c64c8a9bf54b809c9b2c812b982992dc2fbc9b36720c1d32cf13",
    "llama-b12651-bin-ubuntu-x64.tar.gz": "17b242259181d5b1b1f7719aba27929700a8b0dab39bfaef1b971a992b397b38",
    "llama-b12651-bin-win-cpu-arm64.zip": "756a62761e476536f007c866d46fa14125f6ca32d98cee6af14685659bd9f244",
    "llama-b12651-bin-win-cpu-x64.zip": "b2d794fa7587aba29f654d717ff9b73e31caeabf50a7766692903008bbe0855d",
    "llama-b12651-bin-win-vulkan-x64.zip": "e58fa9a137d8046c69334005ad6fb3e904ddc7e56f2a61ad1b844335826ef3f4",
}


class LlamaArchiveError(RuntimeError):
    """A llama.cpp archive failed digest, redirect, or extraction checks."""


def expected_asset_sha256(asset_name: str) -> str:
    digest = LLAMA_CPP_ASSET_SHA256.get(asset_name)
    if digest is None:
        raise LlamaArchiveError(f"No pinned SHA-256 for llama.cpp asset '{asset_name}'.")
    return digest.strip().lower()


def staging_name(base_name: str) -> str:
    return f"{base_name}.staging-{os.getpid()}-{uuid.uuid4().hex[:8]}"


def _safe_member_path(
    dest_resolved: Path,
    member_name: str,
    *,
    flatten: bool = False,
) -> Path:
    if "\x00" in member_name:
        raise LlamaArchiveError(f"Unsafe archive member path: {member_name!r}")
    raw = member_name.replace("\\", "/")
    if not raw or raw.startswith("/"):
        raise LlamaArchiveError(f"Unsafe archive member path: {member_name}")
    while raw.startswith("./"):
        raw = raw[2:]
    raw_segments = [segment for segment in raw.split("/") if segment != ""]
    if not raw_segments or any(
        segment in {".", ".."} or ":" in segment for segment in raw_segments
    ):
        raise LlamaArchiveError(f"Unsafe archive member path: {member_name}")
    full_target = dest_resolved.joinpath(*raw_segments)
    if full_target == dest_resolved or not full_target.is_relative_to(dest_resolved):
        raise LlamaArchiveError(f"Unsafe archive member path: {member_name}")
    target = dest_resolved / raw_segments[-1] if flatten else full_target
    if target == dest_resolved or not target.is_relative_to(dest_resolved):
        raise LlamaArchiveError(f"Unsafe archive member path: {member_name}")
    return target


def _ensure_no_symlink_parents(dest_resolved: Path, target: Path) -> None:
    current = target.parent
    while current != dest_resolved:
        if current.is_symlink():
            raise LlamaArchiveError(f"Unsafe symlink parent directory: {current.name}")
        current = current.parent


def _validate_same_dir_symlink_target(
    dest_resolved: Path,
    target: Path,
    link_name: str,
    member_name: str,
) -> None:
    if (
        not link_name
        or "\x00" in link_name
        or "/" in link_name
        or "\\" in link_name
        or ":" in link_name
        or link_name in {".", ".."}
    ):
        raise LlamaArchiveError(f"Unsafe archive symlink target: {member_name}")
    resolved_link = (target.parent / link_name).resolve(strict=False)
    if resolved_link == dest_resolved or not resolved_link.is_relative_to(dest_resolved):
        raise LlamaArchiveError(f"Unsafe archive symlink target: {member_name}")


def _zip_is_symlink(member: zipfile.ZipInfo) -> bool:
    mode = (member.external_attr >> 16) & 0xFFFF
    return stat.S_ISLNK(mode)


def extract_zip_members(
    archive_path: Path,
    dest_dir: Path,
    *,
    include: Callable[[zipfile.ZipInfo], bool] | None = None,
    flatten: bool = False,
    max_extracted_bytes: int = MAX_LLAMA_EXTRACTED_BYTES,
) -> int:
    dest_resolved = dest_dir.resolve()
    extracted = 0
    total_written = 0
    with zipfile.ZipFile(archive_path, "r") as archive:
        for member in archive.infolist():
            if _zip_is_symlink(member):
                raise LlamaArchiveError(f"Archive symlink is not allowed: {member.filename}")
            if member.is_dir():
                continue
            if include is not None and not include(member):
                continue
            target = _safe_member_path(dest_resolved, member.filename, flatten=flatten)
            _ensure_no_symlink_parents(dest_resolved, target)
            target.parent.mkdir(parents=True, exist_ok=True)
            if target.is_symlink():
                target.unlink()
            with archive.open(member, "r") as source, target.open("wb") as output:
                while True:
                    raise_if_cancelled()
                    chunk = source.read(_DOWNLOAD_CHUNK_BYTES)
                    if not chunk:
                        break
                    total_written += len(chunk)
                    if total_written > max_extracted_bytes:
                        raise LlamaArchiveError("llama.cpp archive exceeds the extracted size limit.")
                    output.write(chunk)
            extracted += 1
    return extracted


def extract_tar_members(
    archive_path: Path,
    dest_dir: Path,
    *,
    include: Callable[[tarfile.TarInfo], bool] | None = None,
    same_dir_symlink: Callable[[tarfile.TarInfo], bool] | None = None,
    flatten: bool = False,
    max_extracted_bytes: int = MAX_LLAMA_EXTRACTED_BYTES,
) -> int:
    dest_resolved = dest_dir.resolve()
    extracted = 0
    total_written = 0
    with tarfile.open(archive_path, "r:*") as archive:
        for member in archive.getmembers():
            if member.isdir():
                continue
            if member.issym() or member.islnk() or member.isfifo() or member.isdev():
                allowed_symlink = (
                    member.issym()
                    and same_dir_symlink is not None
                    and same_dir_symlink(member)
                )
                if not allowed_symlink:
                    raise LlamaArchiveError(
                        f"Archive special member is not allowed: {member.name}"
                    )
            if member.issym() and same_dir_symlink is not None and same_dir_symlink(member):
                target = _safe_member_path(dest_resolved, member.name, flatten=flatten)
                _validate_same_dir_symlink_target(
                    dest_resolved,
                    target,
                    member.linkname,
                    member.name,
                )
                _ensure_no_symlink_parents(dest_resolved, target)
                target.parent.mkdir(parents=True, exist_ok=True)
                if target.is_symlink() or target.exists():
                    target.unlink()
                os.symlink(member.linkname, target)
                extracted += 1
                continue
            if not member.isreg():
                raise LlamaArchiveError(f"Archive special member is not allowed: {member.name}")
            if include is not None and not include(member):
                continue
            target = _safe_member_path(dest_resolved, member.name, flatten=flatten)
            source = archive.extractfile(member)
            if source is None:
                raise LlamaArchiveError(f"Archive member has no file body: {member.name}")
            _ensure_no_symlink_parents(dest_resolved, target)
            target.parent.mkdir(parents=True, exist_ok=True)
            if target.is_symlink():
                target.unlink()
            with source, target.open("wb") as output:
                while True:
                    raise_if_cancelled()
                    chunk = source.read(_DOWNLOAD_CHUNK_BYTES)
                    if not chunk:
                        break
                    total_written += len(chunk)
                    if total_written > max_extracted_bytes:
                        raise LlamaArchiveError("llama.cpp archive exceeds the extracted size limit.")
                    output.write(chunk)
            extracted += 1
    return extracted


def _stream_checked_download(
    client: httpx.Client,
    url: str,
    destination: Path,
    expected_sha256: str,
) -> None:
    current = validate_download_url(url)
    for _hop in range(MAX_DOWNLOAD_REDIRECTS + 1):
        with client.stream("GET", current) as response:
            if response.status_code in _REDIRECT_STATUS:
                location = response.headers.get("location")
                if not location:
                    raise LlamaArchiveError("Download redirect is missing a Location header.")
                current = validate_download_url(urljoin(str(response.url), location))
                continue
            response.raise_for_status()
            digest = hashlib.sha256()
            written = 0
            with destination.open("wb") as handle:
                for chunk in response.iter_bytes(chunk_size=_DOWNLOAD_CHUNK_BYTES):
                    raise_if_cancelled()
                    written += len(chunk)
                    if written > MAX_LLAMA_ARCHIVE_BYTES:
                        raise LlamaArchiveError("llama.cpp archive exceeds the download size limit.")
                    digest.update(chunk)
                    handle.write(chunk)
            actual = digest.hexdigest().lower()
            if not hmac.compare_digest(actual, expected_sha256):
                destination.unlink(missing_ok=True)
                raise LlamaArchiveError(
                    f"SHA-256 mismatch for '{destination.name}': expected {expected_sha256}, got {actual}."
                )
            return
    raise LlamaArchiveError("llama.cpp download exceeded the redirect limit.")


def download_pinned_archive(
    asset_name: str,
    url: str,
    destination: Path,
    *,
    timeout_seconds: float,
) -> None:
    expected = expected_asset_sha256(asset_name)
    try:
        with httpx.Client(timeout=timeout_seconds, follow_redirects=False) as client:
            _stream_checked_download(client, url, destination, expected)
    except BaseException:
        destination.unlink(missing_ok=True)
        raise


def iter_pinned_asset_names() -> Iterator[str]:
    return iter(LLAMA_CPP_ASSET_SHA256)
