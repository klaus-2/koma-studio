from __future__ import annotations

import contextvars
import errno
import hashlib
import json
import logging
import random
import time
from collections import deque
from collections.abc import Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor, as_completed
from http.client import HTTPException, HTTPResponse, IncompleteRead
from pathlib import Path
from threading import Event, Lock
from typing import Literal, Protocol, cast
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlsplit
from urllib.request import Request, build_opener

from core.url_policy import SafeRedirectHandler, validate_download_url

_HF_API_ROOT = "https://huggingface.co/api/models"
_HF_RESOLVE_ROOT = "https://huggingface.co"
_USER_AGENT = "koma-studio-mini-backend/1.0"
_RETRYABLE_HTTP_STATUS = frozenset({408, 425, 429, 500, 502, 503, 504})
_CHUNK_SIZE = 64 * 1024
_SOCKET_TIMEOUT_SECONDS = 60.0
_MAX_BACKOFF_SECONDS = 15.0
_MAX_RETRY_AFTER_SECONDS = 120.0
_CANCEL_POLL_SECONDS = 0.25
_STALL_MIN_BYTES_PER_SEC = 16 * 1024
_STALL_WINDOW_SECONDS = 15.0
_STALL_GRACE_SECONDS = 10.0
_PARALLEL_THRESHOLD_BYTES = 16 * 1024 * 1024
_PARALLEL_WORKERS = 4
_PARALLEL_TEST_THRESHOLD_BYTES: int | None = None
_MIRROR_CACHE_TTL_SECONDS = 900.0
_mirror_latency_cache: dict[str, tuple[float, float | None]] = {}
_mirror_latency_lock = Lock()

_jitter = random.Random()  # noqa: S311

logger = logging.getLogger(__name__)

type DownloadPhase = Literal["downloading", "verifying"]


class HFDownloadError(RuntimeError):
    ...


class HFResolveError(HFDownloadError):
    ...


class NetworkDownloadError(HFDownloadError):
    ...


class DownloadStalledError(NetworkDownloadError):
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


def _open(request: Request, *, timeout: float = _SOCKET_TIMEOUT_SECONDS) -> HTTPResponse:
    validate_download_url(request.full_url)
    return cast(HTTPResponse, _SAFE_OPENER.open(request, timeout=timeout))


def _mirror_probe(url: str, timeout: float) -> float | None:
    host = urlsplit(url).hostname or url
    now = time.monotonic()
    with _mirror_latency_lock:
        cached = _mirror_latency_cache.get(host)
        if cached is not None and cached[0] > now:
            return cached[1]
    started = time.monotonic()
    try:
        with _open(
            Request(url, headers={"User-Agent": _USER_AGENT, "Range": "bytes=0-0"}),
            timeout=timeout,
        ) as response:
            if response.status not in {200, 206}:
                return None
            response.read(1)
        latency = time.monotonic() - started
    except (OSError, HTTPException):
        latency = None
    with _mirror_latency_lock:
        _mirror_latency_cache[host] = (time.monotonic() + _MIRROR_CACHE_TTL_SECONDS, latency)
    return latency


def rank_mirrors_by_latency(
    urls: Sequence[str], *, probe_timeout: float = 2.5
) -> list[str]:
    candidates = list(dict.fromkeys(urls))
    if len(candidates) <= 1:
        return candidates
    with ThreadPoolExecutor(max_workers=min(4, len(candidates))) as executor:
        futures = {executor.submit(_mirror_probe, url, probe_timeout): url for url in candidates}
        latencies = {url: future.result() for future, url in ((f, futures[f]) for f in futures)}
    if all(latency is None for latency in latencies.values()):
        return candidates
    return sorted(candidates, key=lambda url: (latencies[url] is None, latencies[url] or 0.0))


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


def _response_socket(response: HTTPResponse) -> object | None:
    fp = getattr(response, "fp", None)
    raw = getattr(fp, "raw", None)
    return getattr(raw, "_sock", None)


class _StallWatchdog:
    __slots__ = ("_url", "_started", "_samples")

    def __init__(self, url: str) -> None:
        now = time.monotonic()
        self._url = url
        self._started = now
        self._samples: deque[tuple[float, int]] = deque([(now, 0)])

    def record(self, written: int) -> None:
        now = time.monotonic()
        self._samples.append((now, written))
        self.check(written, now=now)

    def check(self, written: int, *, now: float | None = None) -> None:
        current = time.monotonic() if now is None else now
        cutoff = current - _STALL_WINDOW_SECONDS
        while len(self._samples) > 2 and self._samples[1][0] < cutoff:
            self._samples.popleft()
        elapsed = current - self._started
        span = current - self._samples[0][0]
        delta = written - self._samples[0][1]
        if (
            elapsed >= _STALL_GRACE_SECONDS
            and span >= _STALL_WINDOW_SECONDS * 0.8
            and delta / max(span, 0.001) < _STALL_MIN_BYTES_PER_SEC
        ):
            raise DownloadStalledError(
                f"Download throughput fell below {_STALL_MIN_BYTES_PER_SEC} B/s: {self._url}"
            )


def _read_response_chunk(response: HTTPResponse, size: int) -> bytes:
    read_once = getattr(response, "read1", None)
    if callable(read_once):
        chunk = read_once(size)
        if isinstance(chunk, bytes):
            return chunk
        raise TypeError("HTTP response read1 returned a non-bytes value")
    return response.read(size)


def _read_chunk_interruptible(
    response: HTTPResponse,
    size: int,
    *,
    bridge: DownloadProgressBridge | None,
    cancelled: Event | None,
    watchdog: _StallWatchdog,
    written: int,
) -> bytes:
    sock = _response_socket(response)
    gettimeout = getattr(sock, "gettimeout", None)
    settimeout = getattr(sock, "settimeout", None)
    if not (callable(gettimeout) and callable(settimeout)):
        if cancelled is not None and cancelled.is_set():
            raise DownloadCancelled()
        if bridge is not None:
            bridge.raise_if_cancelled()
        return _read_response_chunk(response, size)

    prev_timeout = gettimeout()
    idle_limit = prev_timeout if isinstance(prev_timeout, (int, float)) and prev_timeout > 0 else _SOCKET_TIMEOUT_SECONDS
    poll_timeout = min(_CANCEL_POLL_SECONDS, idle_limit)
    idle_started = time.monotonic()
    settimeout(poll_timeout)
    try:
        while True:
            if cancelled is not None and cancelled.is_set():
                raise DownloadCancelled()
            if bridge is not None:
                bridge.raise_if_cancelled()
            try:
                return _read_response_chunk(response, size)
            except TimeoutError:
                if cancelled is not None and cancelled.is_set():
                    raise DownloadCancelled()
                if bridge is not None:
                    bridge.raise_if_cancelled()
                watchdog.check(written)
                if time.monotonic() - idle_started >= idle_limit:
                    raise
    finally:
        try:
            settimeout(prev_timeout)
        except OSError as exc:
            logger.debug("Failed to restore socket timeout: %s", exc)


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
            watchdog = _StallWatchdog(url)
            while chunk := _read_chunk_interruptible(
                response,
                _CHUNK_SIZE,
                bridge=bridge,
                cancelled=None,
                watchdog=watchdog,
                written=written,
            ):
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
                watchdog.record(written)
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
    *,
    report_existing: bool = True,
    max_total_attempts: int | None = None,
) -> int | None:
    max_stalled_attempts = max(1, max_retries)
    attempt_limit = max_total_attempts or max(max_stalled_attempts, 50)
    stalled_attempts = 0
    total_attempts = 0
    resume_reported = False
    total_size: int | None = None

    while True:
        total_attempts += 1
        existing_bytes = temp_path.stat().st_size if temp_path.exists() else 0
        if bridge is not None:
            bridge.raise_if_cancelled()
            if report_existing and not resume_reported:
                bridge.report_download(url, existing_bytes)
                resume_reported = True
        try:
            total_size, range_satisfied = _download_once(
                url, temp_path, existing_bytes, bridge, max_bytes
            )
        except DownloadCancelled:
            raise
        except DownloadStalledError as exc:
            stalled_attempts += 1
            if stalled_attempts >= max_stalled_attempts or total_attempts >= attempt_limit:
                raise
            delay = min(_MAX_BACKOFF_SECONDS, 0.5 * 2 ** (stalled_attempts - 1))
            _sleep_cancellable(delay, bridge)
            logger.warning("Download stalled; reconnecting in %.1fs: %s", delay, exc)
            continue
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
                and total_attempts < attempt_limit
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
            raise _translate_failure(exc, url) from exc

        if range_satisfied:
            if total_size is not None and total_size == existing_bytes:
                break
            temp_path.unlink(missing_ok=True)
            if bridge is not None and existing_bytes > 0:
                bridge.report_download(url, -existing_bytes)
            if total_attempts >= attempt_limit:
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


def _range_total(content_range: str | None) -> int | None:
    if not content_range or not content_range.startswith("bytes 0-0/"):
        return None
    total = content_range.rsplit("/", 1)[-1]
    return int(total) if total.isdigit() else None


def _write_parallel_meta(path: Path, payload: dict[str, object]) -> None:
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
    temporary.replace(path)


def _download_range_slice(
    urls: Sequence[str],
    temp_path: Path,
    start: int,
    end: int,
    total_size: int,
    etag: str | None,
    bridge: DownloadProgressBridge | None,
    cancelled: Event,
    used_urls: set[str],
    used_lock: Lock,
    reported_total: list[int],
    reported_lock: Lock,
) -> None:
    failures: list[str] = []
    expected_len = end - start + 1
    for url in urls:
        if cancelled.is_set():
            raise DownloadCancelled()
        headers = {"User-Agent": _USER_AGENT, "Range": f"bytes={start}-{end}"}
        attempt_reported = 0
        try:
            with _open(Request(url, headers=headers)) as response:
                content_range = response.headers.get("Content-Range", "")
                if response.status != 206 or content_range != f"bytes {start}-{end}/{total_size}":
                    raise NetworkDownloadError(f"Unexpected range response for {url}")
                response_etag = response.headers.get("ETag")
                same_host = urlsplit(url).hostname == urlsplit(urls[0]).hostname
                if same_host and etag is not None and response_etag is not None and response_etag != etag:
                    raise NetworkDownloadError(f"Mirror ETag differs for {url}")
                received = 0
                watchdog = _StallWatchdog(url)
                with temp_path.open("r+b") as handle:
                    handle.seek(start)
                    while chunk := _read_chunk_interruptible(
                        response,
                        _CHUNK_SIZE,
                        bridge=bridge,
                        cancelled=cancelled,
                        watchdog=watchdog,
                        written=received,
                    ):
                        if cancelled.is_set():
                            raise DownloadCancelled()
                        if bridge is not None:
                            bridge.raise_if_cancelled()
                        if received + len(chunk) > expected_len:
                            raise NetworkDownloadError(f"Range exceeded its declared size: {url}")
                        handle.write(chunk)
                        chunk_len = len(chunk)
                        received += chunk_len
                        attempt_reported += chunk_len
                        with reported_lock:
                            reported_total[0] += chunk_len
                        if bridge is not None:
                            bridge.report_download(url, chunk_len)
                        watchdog.record(received)
                if received != expected_len:
                    raise NetworkDownloadError(f"Truncated range response: {url}")
                with used_lock:
                    used_urls.add(url)
                return
        except DownloadCancelled:
            raise
        except (OSError, HTTPException, NetworkDownloadError) as exc:
            if attempt_reported > 0:
                with reported_lock:
                    reported_total[0] -= attempt_reported
                if bridge is not None:
                    bridge.report_download(url, -attempt_reported)
            failures.append(f"{url}: {exc}")
    raise NetworkDownloadError("All mirrors failed for range: " + " | ".join(failures))


def _download_parallel_ranges(
    urls: Sequence[str],
    temp_path: Path,
    *,
    expected_size: int | None,
    expected_sha256: str | None = None,
    max_bytes: int | None,
    bridge: DownloadProgressBridge | None,
    reported_total: list[int] | None = None,
) -> str | None:
    meta_path = temp_path.with_suffix(temp_path.suffix + ".meta")
    if temp_path.exists() and not meta_path.exists():
        return None
    probe_request = Request(
        urls[0], headers={"User-Agent": _USER_AGENT, "Range": "bytes=0-0"}
    )
    try:
        with _open(probe_request, timeout=2.5) as response:
            total_size = _range_total(response.headers.get("Content-Range"))
            if response.status != 206 or total_size is None:
                return None
            etag = response.headers.get("ETag")
    except (OSError, HTTPException):
        return None

    threshold = _PARALLEL_TEST_THRESHOLD_BYTES or _PARALLEL_THRESHOLD_BYTES
    if total_size < threshold or (expected_size is not None and total_size != expected_size):
        return None
    if max_bytes is not None and total_size > max_bytes:
        raise DownloadSizeExceededError(
            f"Download exceeded the declared size limit of {max_bytes} bytes: {urls[0]}"
        )
    if bridge is not None:
        bridge.declare_total(total_size)

    slice_urls: Sequence[str] = urls if expected_sha256 else [urls[0]]
    ranges = [
        (start, min(total_size - 1, start + (total_size + _PARALLEL_WORKERS - 1) // _PARALLEL_WORKERS - 1))
        for start in range(0, total_size, (total_size + _PARALLEL_WORKERS - 1) // _PARALLEL_WORKERS)
    ]
    done = [False] * len(ranges)
    if meta_path.exists():
        try:
            metadata = json.loads(meta_path.read_text(encoding="utf-8"))
            raw_ranges = metadata.get("ranges") if isinstance(metadata, dict) else None
            if (
                isinstance(metadata, dict)
                and metadata.get("total") == total_size
                and metadata.get("etag") == etag
                and isinstance(raw_ranges, list)
                and len(raw_ranges) == len(ranges)
                and all(
                    isinstance(item, list)
                    and len(item) == 3
                    and item[0] == expected[0]
                    and item[1] == expected[1]
                    and isinstance(item[2], bool)
                    for item, expected in zip(raw_ranges, ranges)
                )
                and temp_path.is_file()
                and temp_path.stat().st_size == total_size
            ):
                done = [bool(item[2]) for item in raw_ranges]
            else:
                raise ValueError("parallel range metadata does not match probe")
        except (OSError, ValueError, json.JSONDecodeError):
            meta_path.unlink(missing_ok=True)
            temp_path.unlink(missing_ok=True)
    if not meta_path.exists():
        with temp_path.open("wb") as handle:
            handle.truncate(total_size)
        _write_parallel_meta(
            meta_path,
            {"total": total_size, "etag": etag, "ranges": [[start, end, False] for start, end in ranges]},
        )

    reported = reported_total if reported_total is not None else [0]
    reported_lock = Lock()
    preexisting_done = sum(
        end - start + 1 for (start, end), complete in zip(ranges, done) if complete
    )
    if preexisting_done > 0:
        reported[0] += preexisting_done
        if bridge is not None:
            bridge.report_download(urls[0], preexisting_done)

    used_urls: set[str] = set()
    used_lock = Lock()
    cancelled = Event()
    meta_lock = Lock()

    def run_slice(index: int, bounds: tuple[int, int]) -> None:
        if done[index]:
            return
        _download_range_slice(
            slice_urls,
            temp_path,
            bounds[0],
            bounds[1],
            total_size,
            etag,
            bridge,
            cancelled,
            used_urls,
            used_lock,
            reported,
            reported_lock,
        )
        with meta_lock:
            done[index] = True
            _write_parallel_meta(
                meta_path,
                {"total": total_size, "etag": etag, "ranges": [[a, b, complete] for (a, b), complete in zip(ranges, done)]},
            )

    try:
        with ThreadPoolExecutor(max_workers=_PARALLEL_WORKERS) as executor:
            futures = [executor.submit(run_slice, index, bounds) for index, bounds in enumerate(ranges)]
            for future in as_completed(futures):
                future.result()
    except DownloadCancelled:
        cancelled.set()
        raise
    except (OSError, HTTPException, NetworkDownloadError):
        cancelled.set()
        raise
    if not all(done):
        return None
    meta_path.unlink(missing_ok=True)
    if not used_urls:
        return urls[0]
    return next((url for url in slice_urls if url in used_urls), None)


def download_file_from_mirrors(
    urls: Sequence[str],
    target_path: Path,
    *,
    max_retries: int = 5,
    expected_size: int | None = None,
    expected_sha256: str | None = None,
    max_bytes: int | None = None,
    probe_mirrors: bool = True,
) -> str:
    candidates = rank_mirrors_by_latency(urls) if probe_mirrors else list(urls)
    if not candidates:
        raise HFDownloadError("No download mirrors were provided.")
    target_path.parent.mkdir(parents=True, exist_ok=True)
    threshold = _PARALLEL_TEST_THRESHOLD_BYTES or _PARALLEL_THRESHOLD_BYTES
    if expected_size is not None and expected_size >= threshold:
        temp_path = target_path.with_suffix(f"{target_path.suffix}.part")
        bridge = _active_bridge()
        parallel_reported = [0]
        try:
            selected = _download_parallel_ranges(
                candidates,
                temp_path,
                expected_size=expected_size,
                expected_sha256=expected_sha256,
                max_bytes=max_bytes,
                bridge=bridge,
                reported_total=parallel_reported,
            )
            if selected is not None:
                _verify_downloaded_part(
                    temp_path, target_path.name, expected_size, expected_size,
                    expected_sha256, bridge,
                )
                temp_path.replace(target_path)
                return selected
        except DownloadCancelled:
            raise
        except (ChecksumMismatchError, DownloadSizeExceededError, DiskWriteError):
            if bridge is not None and parallel_reported[0] > 0:
                bridge.report_download(candidates[0], -parallel_reported[0])
            temp_path.unlink(missing_ok=True)
            temp_path.with_suffix(temp_path.suffix + ".meta").unlink(missing_ok=True)
            raise
        except (HFDownloadError, OSError, HTTPException) as exc:
            logger.warning("Parallel mirror download failed; retrying single-stream: %s", exc)
            if bridge is not None and parallel_reported[0] > 0:
                bridge.report_download(candidates[0], -parallel_reported[0])
            temp_path.unlink(missing_ok=True)
            temp_path.with_suffix(temp_path.suffix + ".meta").unlink(missing_ok=True)

    failures: list[str] = []
    existing_credited = False
    per_mirror_retries = max(1, min(2, max_retries))
    for url in candidates:
        try:
            download_file(
                url,
                target_path,
                max_retries=per_mirror_retries,
                expected_size=expected_size,
                expected_sha256=expected_sha256,
                max_bytes=max_bytes,
                report_existing=not existing_credited,
            )
            return url
        except (ChecksumMismatchError, DownloadSizeExceededError, DownloadCancelled, DiskWriteError):
            raise
        except (HFDownloadError, OSError, HTTPException) as exc:
            failures.append(f"{url}: {exc}")
            existing_credited = True
    raise NetworkDownloadError("All download mirrors failed: " + " | ".join(failures))


def download_file(
    url: str,
    target_path: Path,
    max_retries: int = 5,
    expected_size: int | None = None,
    expected_sha256: str | None = None,
    max_bytes: int | None = None,
    report_existing: bool = True,
    max_total_attempts: int | None = None,
) -> None:
    temp_path = target_path.with_suffix(f"{target_path.suffix}.part")
    target_path.parent.mkdir(parents=True, exist_ok=True)

    bridge = _active_bridge()
    had_initial_partial = temp_path.exists() and temp_path.stat().st_size > 0
    recovered_corrupt_partial = False

    while True:
        if bridge is not None:
            bridge.report_phase("downloading")
        parallel_source: str | None = None
        threshold = _PARALLEL_TEST_THRESHOLD_BYTES or _PARALLEL_THRESHOLD_BYTES
        if expected_size is not None and expected_size >= threshold:
            parallel_reported = [0]
            try:
                parallel_source = _download_parallel_ranges(
                    [url],
                    temp_path,
                    expected_size=expected_size,
                    expected_sha256=expected_sha256,
                    max_bytes=max_bytes,
                    bridge=bridge,
                    reported_total=parallel_reported,
                )
            except DownloadCancelled:
                raise
            except (OSError, HTTPException, NetworkDownloadError) as exc:
                logger.warning("Parallel range download failed; retrying single-stream: %s", exc)
                if bridge is not None and parallel_reported[0] > 0:
                    bridge.report_download(url, -parallel_reported[0])
                temp_path.unlink(missing_ok=True)
                temp_path.with_suffix(temp_path.suffix + ".meta").unlink(missing_ok=True)
        total_size = (
            temp_path.stat().st_size
            if parallel_source is not None
            else _download_with_resumes(
                url,
                temp_path,
                max_retries,
                bridge,
                max_bytes,
                report_existing=report_existing,
                max_total_attempts=max_total_attempts,
            )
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
