from __future__ import annotations

import contextvars
import errno
import hashlib
import json
import logging
import random
import time
from collections.abc import Mapping, Sequence
from http.client import HTTPException, HTTPResponse, IncompleteRead
from pathlib import Path
from typing import Literal, Protocol, cast
from urllib.error import HTTPError, URLError
from urllib.parse import quote
from urllib.request import Request, build_opener

from core.url_policy import SafeRedirectHandler, validate_download_url

_HF_API_ROOT = "https://huggingface.co/api/models"
_HF_RESOLVE_ROOT = "https://huggingface.co"
_USER_AGENT = "koma-studio-mini-backend/1.0"
_RETRYABLE_HTTP_STATUS = frozenset({408, 425, 429, 500, 502, 503, 504})
_CHUNK_SIZE = 1024 * 1024
_SOCKET_TIMEOUT_SECONDS = 60.0
_MAX_BACKOFF_SECONDS = 4.0
_MAX_RETRY_AFTER_SECONDS = 120.0
_CANCEL_POLL_SECONDS = 0.25

_jitter = random.Random()  # noqa: S311

logger = logging.getLogger(__name__)

type DownloadPhase = Literal["downloading", "verifying"]


class HFDownloadError(RuntimeError):
    ...


class HFResolveError(HFDownloadError):
    ...


class NetworkDownloadError(HFDownloadError):
    ...


class DiskWriteError(HFDownloadError):
    def __init__(self, message: str, *, os_errno: int | None) -> None:
        super().__init__(message)
        self.os_errno = os_errno


class DownloadSizeExceededError(HFDownloadError):
    ...


class RateLimitedError(HFDownloadError):
    def __init__(self, message: str, http_status: int = 429) -> None:
        super().__init__(message)
        self.http_status = http_status


class ChecksumMismatchError(HFDownloadError):
    def __init__(self, message: str, *, expected: str, got: str) -> None:
        super().__init__(message)
        self.expected = expected
        self.got = got

class DownloadCancelled(Exception):  # noqa: N818
    ...


class DownloadProgressBridge(Protocol):
    def report_download(self, file_key: str, delta_bytes: int) -> None:
        ...

    def declare_total(self, total_bytes: int) -> None:
        ...

    def report_phase(self, phase: DownloadPhase) -> None: ...

    def raise_if_cancelled(self) -> None: ...


progress_bridge_var: contextvars.ContextVar[DownloadProgressBridge | None] = (
    contextvars.ContextVar("hf_download_progress_bridge", default=None)
)


def _active_bridge() -> DownloadProgressBridge | None:
    return progress_bridge_var.get()


def report_bridge_file(
    filename: str | None,
    completed: int | None = None,
    total: int | None = None,
) -> None:
    bridge = _active_bridge()
    if bridge is None:
        return
    report_fn = getattr(bridge, "report_file", None)
    if callable(report_fn):
        report_fn(filename, completed, total)


_SAFE_OPENER = build_opener(SafeRedirectHandler())


def _open(request: Request) -> HTTPResponse:
    validate_download_url(request.full_url)
    return cast(
        HTTPResponse, _SAFE_OPENER.open(request, timeout=_SOCKET_TIMEOUT_SECONDS)  # noqa: S310
    )


def _normalize_sha(value: str | None) -> str | None:
    if not value:
        return None
    normalized = value.strip().lower().removeprefix("sha256:")
    if len(normalized) != 64 or any(ch not in "0123456789abcdef" for ch in normalized):
        return None
    return normalized


def _build_hf_resolve_url(repo: str, revision: str, target: str) -> str:
    return (
        f"{_HF_RESOLVE_ROOT}/{quote(repo, safe='/')}/resolve/"
        f"{quote(revision, safe='')}/{quote(target, safe='/')}"
    )


def sha256_file(path: Path) -> str:
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def fetch_hf_siblings(repo: str, revision: str = "main") -> list[dict[str, object]]:
    api_url = (
        f"{_HF_API_ROOT}/{quote(repo, safe='/')}/revision/{quote(revision, safe='')}"
    )
    request = Request(
        api_url, headers={"User-Agent": _USER_AGENT, "Accept": "application/json"}
    )
    try:
        with _open(request) as response:
            raw = response.read().decode("utf-8")
    except OSError as exc:
        raise HFResolveError(
            f"Failed to query the HuggingFace API for '{repo}': {exc}"
        ) from exc
    try:
        payload: object = json.loads(raw)
    except (ValueError, TypeError) as exc:
        raise HFResolveError(
            f"Invalid HuggingFace API response for '{repo}': {exc}"
        ) from exc
    siblings = payload.get("siblings") if isinstance(payload, dict) else None
    if not isinstance(siblings, list):
        raise HFResolveError(f"Invalid HuggingFace API response for '{repo}'.")
    return [item for item in siblings if isinstance(item, dict)]


def _probe_hf_resolve_url(url: str) -> bool:
    head = Request(url, method="HEAD", headers={"User-Agent": _USER_AGENT})
    try:
        with _open(head):
            return True
    except HTTPError as exc:
        if exc.code not in {405, 501}:
            return False
    except OSError:
        return False

    ranged = Request(url, headers={"User-Agent": _USER_AGENT, "Range": "bytes=0-0"})
    try:
        with _open(ranged):
            return True
    except OSError:
        return False


def resolve_hf_file(
    repo: str, candidate_paths: Sequence[str], revision: str = "main"
) -> tuple[str, str, str]:
    candidates = [item.strip() for item in candidate_paths if item.strip()]
    api_error: HFResolveError | None = None
    siblings: list[dict[str, object]] = []
    try:
        siblings = fetch_hf_siblings(repo, revision)
    except HFResolveError as exc:
        api_error = exc

    if siblings:
        by_path: dict[str, dict[str, object]] = {}
        by_path_lower: dict[str, dict[str, object]] = {}
        for sibling in siblings:
            raw_name = sibling.get("rfilename")
            if not isinstance(raw_name, str):
                continue
            normalized_name = raw_name.strip()
            if not normalized_name:
                continue
            by_path[normalized_name] = sibling
            by_path_lower[normalized_name.lower()] = sibling

        for target in candidates:
            sibling = by_path.get(target) or by_path_lower.get(target.lower())
            if sibling is None:
                continue

            resolved_target = str(sibling.get("rfilename") or "").strip() or target
            lfs = sibling.get("lfs")
            sha: str | None = None
            if isinstance(lfs, dict):
                lfs_sha = lfs.get("sha256")
                lfs_oid = lfs.get("oid")
                sha = _normalize_sha(lfs_sha if isinstance(lfs_sha, str) else None)
                if sha is None:
                    sha = _normalize_sha(lfs_oid if isinstance(lfs_oid, str) else None)

            if not sha:
                sha = ""

            url = _build_hf_resolve_url(repo, revision, resolved_target)
            return resolved_target, sha, url

    for target in candidates:
        url = _build_hf_resolve_url(repo, revision, target)
        if _probe_hf_resolve_url(url):
            return target, "", url

    tried = ", ".join(candidates)
    if api_error is not None:
        raise HFResolveError(
            f"{api_error} No accessible file in repo '{repo}' for candidates: {tried}"
        ) from api_error
    raise HFResolveError(f"No file found in repo '{repo}' for candidates: {tried}")


def _is_retryable(exc: OSError | HTTPException) -> bool:
    if isinstance(exc, HTTPError):
        return exc.code in _RETRYABLE_HTTP_STATUS
    if isinstance(exc, HTTPException):
        return True
    return exc.errno != errno.ENOSPC


def _retry_delay_seconds(exc: OSError | HTTPException, attempt: int) -> float:
    delay = min(_MAX_BACKOFF_SECONDS, 0.5 * 2 ** (attempt - 1))
    delay += _jitter.uniform(0.0, 0.35)
    if not isinstance(exc, HTTPError):
        return delay
    raw_retry_after = exc.headers.get("Retry-After") if exc.headers else None
    if not raw_retry_after:
        return delay
    try:
        server_delay = float(str(raw_retry_after).strip())
    except ValueError:
        return delay
    if server_delay <= 0:
        return delay
    return max(delay, min(server_delay, _MAX_RETRY_AFTER_SECONDS))


def _translate_failure(exc: OSError | HTTPException, url: str) -> HFDownloadError:
    if isinstance(exc, HTTPError):
        if exc.code == 429:
            return RateLimitedError(f"Rate limited by remote server (HTTP 429): {url}")
        return NetworkDownloadError(f"Failed to download file (HTTP {exc.code}): {url}")
    if isinstance(exc, URLError):
        return NetworkDownloadError(f"Failed to download file: {exc.reason} ({url})")
    if isinstance(exc, HTTPException | ConnectionError | TimeoutError):
        return NetworkDownloadError(f"Connection failed mid-download: {exc} ({url})")
    if exc.errno == errno.ENOSPC:
        return DiskWriteError(f"Disk full while writing: {url}", os_errno=exc.errno)
    return DiskWriteError(f"Failed to save downloaded file: {exc}", os_errno=exc.errno)


def _sleep_cancellable(delay: float, bridge: DownloadProgressBridge | None) -> None:
    deadline = time.monotonic() + delay
    while (remaining := deadline - time.monotonic()) > 0:
        if bridge is not None:
            bridge.raise_if_cancelled()
        time.sleep(min(_CANCEL_POLL_SECONDS, remaining))


def _response_total(response, *, requested_offset: int) -> int | None:
    """Total size of the whole file, not of the remaining range."""
    headers = getattr(response, "headers", None)
    if headers is None:
        return None
    content_range = headers.get("Content-Range")
    if content_range:
        total = content_range.rsplit("/", 1)[-1].strip()
        if total.isdigit():
            return int(total)
    length = headers.get("Content-Length")
    if length and length.isdigit():
        length_value = int(length)
        if requested_offset > 0 and getattr(response, "status", None) == 206:
            return requested_offset + length_value
        return length_value
    return None


def _response_start(response, *, requested_offset: int) -> int:
    if requested_offset <= 0:
        return 0
    headers = getattr(response, "headers", None)
    if headers is not None:
        content_range = headers.get("Content-Range")
        if content_range:
            start = content_range.split(" ", 1)[-1].split("-", 1)[0].strip()
            if start.isdigit():
                return int(start)
    if getattr(response, "status", None) == 206:
        return requested_offset
    return 0


def _open_fresh_stream(
    url: str,
    temp_path: Path,
    existing_bytes: int,
    bridge: DownloadProgressBridge | None,
) -> tuple[HTTPResponse, int | None]:
    if bridge is not None and existing_bytes > 0:
        bridge.report_download(url, -existing_bytes)
    temp_path.unlink(missing_ok=True)
    response = _open(Request(url, headers={"User-Agent": _USER_AGENT}))
    total_size = _response_total(response, requested_offset=0)
    if bridge is not None and total_size is not None and total_size > 0:
        bridge.declare_total(total_size)
    return response, total_size


def _download_once(
    url: str,
    temp_path: Path,
    existing_bytes: int,
    bridge: DownloadProgressBridge | None,
    max_bytes: int | None = None,
) -> tuple[int | None, bool]:
    headers = {"User-Agent": _USER_AGENT}
    if existing_bytes > 0:
        headers["Range"] = f"bytes={existing_bytes}-"
        logger.info("Resuming download from %d bytes: %s", existing_bytes, url)

    try:
        response = _open(Request(url, headers=headers))
    except HTTPError as exc:
        if exc.code != 416:
            raise
        return _response_total(exc, requested_offset=existing_bytes), True

    try:
        total_size = _response_total(response, requested_offset=existing_bytes)
        if bridge is not None and total_size is not None and total_size > 0:
            bridge.declare_total(total_size)
        start = _response_start(response, requested_offset=existing_bytes)
        if existing_bytes > 0 and start != existing_bytes:
            if start == 0:
                logger.info("Server ignored Range header; restarting from scratch: %s", url)
                if bridge is not None:
                    bridge.report_download(url, -existing_bytes)
                existing_bytes = 0
            else:
                logger.warning(
                    "Server returned unexpected Range start (%d != %d); "
                    "restarting from scratch: %s",
                    start,
                    existing_bytes,
                    url,
                )
                response.close()
                response, total_size = _open_fresh_stream(
                    url, temp_path, existing_bytes, bridge
                )
                existing_bytes = 0
                start = 0
        if total_size is not None and existing_bytes > 0 and total_size < existing_bytes:
            logger.warning(
                "Remote file is smaller than the local partial (%d < %d); "
                "discarding the partial: %s",
                total_size,
                existing_bytes,
                url,
            )
            if start == 0:
                if bridge is not None:
                    bridge.report_download(url, -existing_bytes)
                temp_path.unlink(missing_ok=True)
            else:
                response.close()
                response, total_size = _open_fresh_stream(
                    url, temp_path, existing_bytes, bridge
                )
            existing_bytes = 0
            start = 0
        with temp_path.open("ab" if start == existing_bytes > 0 else "wb") as handle:
            written = 0
            while chunk := response.read(_CHUNK_SIZE):
                if bridge is not None:
                    bridge.raise_if_cancelled()
                if max_bytes is not None and start + written + len(chunk) > max_bytes:
                    raise DownloadSizeExceededError(
                        f"Download exceeded the declared size limit of {max_bytes} bytes: {url}"
                    )
                handle.write(chunk)
                written += len(chunk)
                if bridge is not None:
                    bridge.report_download(url, len(chunk))
        if total_size is not None and start + written < total_size:
            raise IncompleteRead(b"", total_size - start - written)
    finally:
        response.close()
    return total_size, False


def _download_with_resumes(
    url: str,
    temp_path: Path,
    max_retries: int,
    bridge: DownloadProgressBridge | None,
    max_bytes: int | None,
) -> int | None:
    max_stalled_attempts = max(1, max_retries)
    max_total_attempts = max(max_stalled_attempts, 50)
    stalled_attempts = 0
    total_attempts = 0
    resume_reported = False
    total_size: int | None = None

    while True:
        total_attempts += 1
        existing_bytes = temp_path.stat().st_size if temp_path.exists() else 0
        if bridge is not None:
            bridge.raise_if_cancelled()
            if not resume_reported:
                bridge.report_download(url, existing_bytes)
                resume_reported = True
        try:
            total_size, range_satisfied = _download_once(
                url, temp_path, existing_bytes, bridge, max_bytes
            )
        except DownloadCancelled:
            raise
        except (OSError, HTTPException) as exc:
            post_bytes = temp_path.stat().st_size if temp_path.exists() else 0
            if post_bytes > existing_bytes:
                stalled_attempts = 0
            else:
                stalled_attempts += 1
            retryable = _is_retryable(exc)
            if (
                retryable
                and stalled_attempts < max_stalled_attempts
                and total_attempts < max_total_attempts
            ):
                delay = _retry_delay_seconds(exc, max(1, stalled_attempts))
                logger.warning(
                    "Download attempt %d (stalled %d/%d) failed; resuming in %.1fs: %s",
                    total_attempts,
                    stalled_attempts,
                    max_stalled_attempts,
                    delay,
                    exc,
                )
                _sleep_cancellable(delay, bridge)
                continue
            if not retryable:
                temp_path.unlink(missing_ok=True)
            raise _translate_failure(exc, url) from exc

        if range_satisfied:
            if total_size is not None and total_size == existing_bytes:
                break
            temp_path.unlink(missing_ok=True)
            if bridge is not None and existing_bytes > 0:
                bridge.report_download(url, -existing_bytes)
            if total_attempts >= max_total_attempts:
                raise NetworkDownloadError(
                    f"Download failed after {total_attempts} Range attempts: {url}"
                )
            continue
        break

    return total_size


def _verify_downloaded_part(
    temp_path: Path,
    target_name: str,
    total_size: int | None,
    expected_size: int | None,
    expected_sha256: str | None,
    bridge: DownloadProgressBridge | None,
) -> None:
    actual_size = temp_path.stat().st_size if temp_path.exists() else 0
    if expected_size is not None and total_size is not None and total_size != expected_size:
        raise ChecksumMismatchError(
            f"Size mismatch for '{target_name}'. "
            f"Expected: {expected_size} | Got: {total_size}",
            expected=str(expected_size),
            got=str(total_size),
        )
    if expected_size is not None and actual_size != expected_size:
        raise ChecksumMismatchError(
            f"Size mismatch for '{target_name}'. "
            f"Expected: {expected_size} | Got: {actual_size}",
            expected=str(expected_size),
            got=str(actual_size),
        )
    if total_size is not None and actual_size != total_size:
        raise ChecksumMismatchError(
            f"Size mismatch for '{target_name}'. "
            f"Expected: {total_size} | Got: {actual_size}",
            expected=str(total_size),
            got=str(actual_size),
        )
    if expected_sha256:
        if bridge is not None:
            bridge.report_phase("verifying")
            bridge.raise_if_cancelled()
        digest = sha256_file(temp_path).lower()
        if digest != expected_sha256.lower():
            raise ChecksumMismatchError(
                f"Invalid SHA256 checksum for '{target_name}'. "
                f"Expected: {expected_sha256} | Got: {digest}",
                expected=expected_sha256,
                got=digest,
            )


def download_file(
    url: str,
    target_path: Path,
    max_retries: int = 5,
    expected_size: int | None = None,
    expected_sha256: str | None = None,
    max_bytes: int | None = None,
) -> None:
    temp_path = target_path.with_suffix(f"{target_path.suffix}.part")
    target_path.parent.mkdir(parents=True, exist_ok=True)

    bridge = _active_bridge()
    had_initial_partial = temp_path.exists() and temp_path.stat().st_size > 0
    recovered_corrupt_partial = False

    while True:
        if bridge is not None:
            bridge.report_phase("downloading")
        total_size = _download_with_resumes(
            url, temp_path, max_retries, bridge, max_bytes
        )
        try:
            _verify_downloaded_part(
                temp_path,
                target_path.name,
                total_size,
                expected_size,
                expected_sha256,
                bridge,
            )
            break
        except ChecksumMismatchError:
            corrupt_bytes = temp_path.stat().st_size if temp_path.exists() else 0
            temp_path.unlink(missing_ok=True)
            if had_initial_partial and not recovered_corrupt_partial:
                logger.warning(
                    "Resumed partial failed verification for '%s'; retrying once from scratch.",
                    target_path.name,
                )
                if bridge is not None and corrupt_bytes > 0:
                    bridge.report_download(url, -corrupt_bytes)
                had_initial_partial = False
                recovered_corrupt_partial = True
                continue
            raise

    temp_path.replace(target_path)


def _credit_cached_file_bytes(target_path: Path) -> None:
    bridge = _active_bridge()
    if bridge is None:
        return
    try:
        cached_size = target_path.stat().st_size
    except OSError:
        return
    if cached_size > 0:
        bridge.report_download(str(target_path), cached_size)


def ensure_file_from_hf(
    *,
    repo: str,
    candidate_paths: Sequence[str],
    target_path: Path,
    revision: str = "main",
    expected_sha256: str | None = None,
    expected_size: int | None = None,
    require_sha256: bool = False,
) -> dict[str, object]:
    configured_sha = _normalize_sha(expected_sha256)
    if expected_sha256 and configured_sha is None:
        raise HFDownloadError(
            f"Invalid SHA256 checksum configured for '{repo}': {expected_sha256}"
        )
    if configured_sha is not None and set(configured_sha) == {"0"}:
        raise HFDownloadError(
            f"Placeholder SHA256 checksum is not allowed for '{repo}'."
        )

    selected_path, resolved_sha, download_url = resolve_hf_file(
        repo=repo,
        candidate_paths=candidate_paths,
        revision=revision,
    )
    expected_sha = configured_sha or (resolved_sha or None)
    if require_sha256 and not expected_sha:
        raise HFDownloadError(
            f"Missing required SHA256 checksum for '{repo}:{selected_path}'."
        )
    report_bridge_file(selected_path)

    if target_path.exists():
        if expected_sha:
            bridge = _active_bridge()
            if bridge is not None:
                bridge.report_phase("verifying")
            current_sha = sha256_file(target_path)
            if current_sha.lower() == expected_sha.lower():
                _credit_cached_file_bytes(target_path)
                return {
                    "path": selected_path,
                    "sha256": current_sha,
                    "downloadUrl": download_url,
                    "downloaded": False,
                }
            target_path.unlink(missing_ok=True)
        else:
            _credit_cached_file_bytes(target_path)
            return {
                "path": selected_path,
                "sha256": sha256_file(target_path),
                "downloadUrl": download_url,
                "downloaded": False,
            }

    download_file(
        download_url,
        target_path,
        expected_size=expected_size,
        expected_sha256=expected_sha,
    )
    bridge = _active_bridge()
    if bridge is not None:
        bridge.report_phase("verifying")
        bridge.raise_if_cancelled()
    current_sha = sha256_file(target_path)
    if expected_sha and current_sha.lower() != expected_sha.lower():
        target_path.unlink(missing_ok=True)
        raise ChecksumMismatchError(
            f"Invalid SHA256 checksum for '{selected_path}'. "
            f"Expected: {expected_sha} | Got: {current_sha}",
            expected=expected_sha,
            got=current_sha,
        )

    return {
        "path": selected_path,
        "sha256": current_sha,
        "downloadUrl": download_url,
        "downloaded": True,
    }


def ensure_files_from_hf(
    *,
    repo: str,
    files: Sequence[str],
    target_dir: Path,
    revision: str = "main",
    sha256_by_file: Mapping[str, str] | None = None,
    size_by_file: Mapping[str, int] | None = None,
) -> list[dict[str, object]]:
    target_dir.mkdir(parents=True, exist_ok=True)
    normalized_files = [str(item).strip() for item in files if str(item).strip()]
    total_files = len(normalized_files)
    payloads: list[dict[str, object]] = []
    for index, relative_path in enumerate(normalized_files):
        report_bridge_file(relative_path, index, total_files)
        target_path = target_dir / relative_path
        payload = ensure_file_from_hf(
            repo=repo,
            candidate_paths=[relative_path],
            target_path=target_path,
            revision=revision,
            expected_sha256=(sha256_by_file or {}).get(relative_path),
            expected_size=(size_by_file or {}).get(relative_path),
        )
        payloads.append(
            {
                "target": relative_path,
                "source": payload["path"],
                "sha256": payload["sha256"],
                "downloaded": payload["downloaded"],
            }
        )
    if total_files > 0:
        report_bridge_file(normalized_files[-1], total_files, total_files)
    return payloads
