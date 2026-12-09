"""Download jobs: serial background installation with real progress.

Each job runs on a single worker thread (FIFO — protects HuggingFace from
429s and prevents concurrent downloads between shells), never on the event
loop. The progress bridge travels in a ContextVar so storages and
core.hf_download never receive callbacks (see DownloadProgressBridge).
"""

from __future__ import annotations

import errno
import logging
import queue
import shutil
import socket
import ssl
import threading
import time
import uuid
from collections import deque
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from enum import StrEnum
from http.client import HTTPException
from typing import NotRequired, TypedDict
from urllib.error import URLError

from core.hf_download import (
    ChecksumMismatchError,
    DiskWriteError,
    DownloadCancelled,
    DownloadPhase,
    HFResolveError,
    NetworkDownloadError,
    RateLimitedError,
    progress_bridge_var,
)
from core.models_store import resolve_models_root

logger = logging.getLogger("mini-backend.download-jobs")


class JobState(StrEnum):
    QUEUED = "queued"
    DOWNLOADING = "downloading"
    VERIFYING = "verifying"
    READY = "ready"
    ERROR = "error"
    CANCELLED = "cancelled"


class DownloadErrorCode(StrEnum):
    NETWORK = "network"
    DISK_FULL = "disk_full"
    CHECKSUM_MISMATCH = "checksum_mismatch"
    RATE_LIMITED = "rate_limited"
    CANCELLED = "cancelled"
    UNKNOWN = "unknown"


ACTIVE_STATES = frozenset({JobState.QUEUED, JobState.DOWNLOADING, JobState.VERIFYING})
TERMINAL_STATES = frozenset({JobState.READY, JobState.ERROR, JobState.CANCELLED})

# Wire-stable names used by routers; StrEnum members compare equal to their str.
STATE_QUEUED, STATE_DOWNLOADING, STATE_VERIFYING = (
    JobState.QUEUED, JobState.DOWNLOADING, JobState.VERIFYING,
)
STATE_READY, STATE_ERROR, STATE_CANCELLED = (
    JobState.READY, JobState.ERROR, JobState.CANCELLED,
)
ERROR_NETWORK, ERROR_DISK_FULL, ERROR_CHECKSUM_MISMATCH = (
    DownloadErrorCode.NETWORK, DownloadErrorCode.DISK_FULL,
    DownloadErrorCode.CHECKSUM_MISMATCH,
)
ERROR_RATE_LIMITED, ERROR_CANCELLED, ERROR_UNKNOWN = (
    DownloadErrorCode.RATE_LIMITED, DownloadErrorCode.CANCELLED,
    DownloadErrorCode.UNKNOWN,
)

SPEED_WINDOW_SECONDS = 5.0
SPEED_SAMPLE_CAP = 1024
# The precheck margin covers concurrent installs and filesystem overhead, so it
# scales with the requirement instead of being a flat 256 MB — that constant was
# 21x the size of a whole PaddleOCR bundle and blocked installs that fitted.
DISK_CHECK_SLACK_RATIO = 0.10
DISK_CHECK_SLACK_FLOOR_BYTES = 64 * 1024 * 1024
FINISHED_JOB_HISTORY = 20

type InstallerExtras = Mapping[str, object]
type InstallerResult = dict[str, object]
type Installer = Callable[[str, str | None, InstallerExtras], InstallerResult]


class InsufficientDiskError(RuntimeError):
    """Disk precheck failed before any byte was downloaded."""

    def __init__(self, message: str, *, required_bytes: int, available_bytes: int) -> None:
        super().__init__(message)
        self.required_bytes = required_bytes
        self.available_bytes = available_bytes


class InstallerNotConfiguredError(RuntimeError):
    """JobManager.installer was never wired by the router."""


class DownloadJobSnapshot(TypedDict):
    jobId: str
    modelId: str
    state: str
    bytesDownloaded: int
    totalBytes: int | None
    speedBytesPerSecond: float
    percent: float
    attempt: int
    createdAt: float
    currentFile: NotRequired[str]
    filesCompleted: NotRequired[int]
    filesTotal: NotRequired[int]
    etaSeconds: NotRequired[float]
    sourceLanguage: NotRequired[str]
    startedAt: NotRequired[float]
    finishedAt: NotRequired[float]
    errorCode: NotRequired[str]
    errorMessage: NotRequired[str]
    httpStatus: NotRequired[int]


def classify_error(exc: BaseException) -> tuple[DownloadErrorCode, int | None]:
    """Map an exception to (errorCode, httpStatus) by type/errno, never by message."""
    if isinstance(exc, DownloadCancelled):
        return DownloadErrorCode.CANCELLED, None
    if isinstance(exc, RateLimitedError):
        return DownloadErrorCode.RATE_LIMITED, exc.http_status
    if isinstance(exc, ChecksumMismatchError):
        return DownloadErrorCode.CHECKSUM_MISMATCH, None
    if isinstance(exc, InsufficientDiskError):
        return DownloadErrorCode.DISK_FULL, None
    if isinstance(exc, DiskWriteError):
        code = (
            DownloadErrorCode.DISK_FULL
            if exc.os_errno == errno.ENOSPC
            else DownloadErrorCode.UNKNOWN
        )
        return code, None
    if isinstance(exc, NetworkDownloadError | HFResolveError | HTTPException):
        return DownloadErrorCode.NETWORK, None
    if isinstance(exc, OSError):
        if exc.errno == errno.ENOSPC:
            return DownloadErrorCode.DISK_FULL, None
        transport_error = isinstance(
            exc, URLError | ConnectionError | TimeoutError | socket.gaierror | ssl.SSLError
        )
        return (
            DownloadErrorCode.NETWORK if transport_error else DownloadErrorCode.UNKNOWN,
            None,
        )
    return DownloadErrorCode.UNKNOWN, None


def _speed_from_samples(samples: deque[tuple[float, int]]) -> float:
    """Bytes per second over the recent window.

    Falls back to the last two samples when the window holds fewer than two:
    without it the rate reads 0 B/s for the whole run of anything slower than
    one chunk per window, and for the first chunk of every transfer.
    """
    cutoff = time.monotonic() - SPEED_WINDOW_SECONDS
    recent = [item for item in samples if item[0] >= cutoff]
    if len(recent) < 2:
        recent = list(samples)[-2:]
    if len(recent) < 2:
        return 0.0
    span = recent[-1][0] - recent[0][0]
    if span <= 0:
        return 0.0
    return round(max(0.0, (recent[-1][1] - recent[0][1]) / span), 1)


def _human_bytes(value: float) -> str:
    scaled = float(value)
    for unit in ("B", "KB", "MB", "GB"):
        if scaled < 1024:
            return f"{scaled:.1f} {unit}"
        scaled /= 1024
    return f"{scaled:.1f} TB"


@dataclass(slots=True)
class DownloadJob:
    model_id: str
    source_language: str | None = None
    required_disk_bytes: int = 0
    extras: dict[str, object] = field(default_factory=dict)
    job_id: str = field(default_factory=lambda: uuid.uuid4().hex)
    state: JobState = JobState.QUEUED
    bytes_downloaded: int = 0
    total_bytes: int | None = None
    current_file: str | None = None
    files_completed: int | None = None
    files_total: int | None = None
    attempt: int = 1
    error_code: DownloadErrorCode | None = None
    error_message: str | None = None
    http_status: int | None = None
    result: InstallerResult | None = None
    created_at: float = field(default_factory=time.time)
    started_at: float | None = None
    finished_at: float | None = None
    cancel_event: threading.Event = field(default_factory=threading.Event, repr=False)
    done_event: threading.Event = field(default_factory=threading.Event, repr=False)
    lock: threading.Lock = field(default_factory=threading.Lock, repr=False)
    _speed_samples: deque[tuple[float, int]] = field(
        default_factory=lambda: deque(maxlen=SPEED_SAMPLE_CAP), repr=False
    )

    # ------------------------------------------------------------------ query

    @property
    def is_active(self) -> bool:
        return self.state in ACTIVE_STATES

    def wait(self, timeout: float | None = None) -> bool:
        return self.done_event.wait(timeout)

    def snapshot(self) -> DownloadJobSnapshot:
        with self.lock:
            if self.state is JobState.READY:
                percent = 100.0
            elif self.total_bytes:
                percent = min(100.0, max(0.0, self.bytes_downloaded / self.total_bytes * 100.0))
            else:
                percent = 0.0
            speed = _speed_from_samples(self._speed_samples)
            payload: DownloadJobSnapshot = {
                "jobId": self.job_id,
                "modelId": self.model_id,
                "state": self.state.value,
                "bytesDownloaded": self.bytes_downloaded,
                "totalBytes": self.total_bytes,
                "speedBytesPerSecond": speed,
                "percent": round(percent, 2),
                "attempt": self.attempt,
                "createdAt": self.created_at,
            }
            if self.current_file is not None:
                payload["currentFile"] = self.current_file
            if self.files_completed is not None:
                payload["filesCompleted"] = self.files_completed
            if self.files_total is not None:
                payload["filesTotal"] = self.files_total
            if (
                self.state in (JobState.DOWNLOADING, JobState.VERIFYING)
                and self.total_bytes is not None
                and self.total_bytes > 0
                and speed > 0
            ):
                remaining = max(0, self.total_bytes - self.bytes_downloaded)
                payload["etaSeconds"] = round(remaining / speed, 1)
            if self.source_language is not None:
                payload["sourceLanguage"] = self.source_language
            if self.started_at is not None:
                payload["startedAt"] = self.started_at
            if self.finished_at is not None:
                payload["finishedAt"] = self.finished_at
            if self.error_code is not None:
                payload["errorCode"] = self.error_code.value
            if self.error_message is not None:
                payload["errorMessage"] = self.error_message
            if self.http_status is not None:
                payload["httpStatus"] = self.http_status
            return payload

    # -------------------------------------------------------------- progress

    def record_download(self, file_key: str, delta_bytes: int) -> None:
        """Accumulate transferred bytes.

        The total is NOT derived here: it is declared once by the installer
        (see ``declare_total``) so it stays constant for the whole job. A
        per-file running sum made the percentage jump backwards whenever a
        later asset revealed its size.
        """
        with self.lock:
            if delta_bytes < 0:
                # A resume was discarded by the server: rewind and drop stale speed.
                self.bytes_downloaded = max(0, self.bytes_downloaded + delta_bytes)
                self._speed_samples.clear()
            elif delta_bytes > 0:
                self.bytes_downloaded += delta_bytes
                self._speed_samples.append((time.monotonic(), self.bytes_downloaded))
            if self.state is JobState.QUEUED:
                self.state = JobState.DOWNLOADING

    def declare_total(self, total_bytes: int) -> None:
        """Declare the whole bundle size before the first byte is transferred.

        The first declaration wins: the installer owns the asset manifest, so
        the total is a fact, not something the transport discovers halfway
        through the transfer.
        """
        if total_bytes <= 0:
            return
        with self.lock:
            if self.total_bytes is None:
                self.total_bytes = total_bytes

    def set_phase(self, phase: DownloadPhase) -> None:
        with self.lock:
            if self.state not in ACTIVE_STATES:
                return
            # Multi-file: verifying file N precedes downloading N+1, so the
            # state legitimately moves back and forth.
            self.state = JobState.VERIFYING if phase == "verifying" else JobState.DOWNLOADING

    def record_file(
        self,
        filename: str | None,
        completed: int | None = None,
        total: int | None = None,
    ) -> None:
        with self.lock:
            if filename is not None:
                stripped = filename.strip()
                if stripped:
                    self.current_file = stripped
            if completed is not None:
                self.files_completed = max(0, completed)
            if total is not None and total > 0:
                self.files_total = total

    # ------------------------------------------------------------- lifecycle

    def request_cancel(self) -> bool:
        """Mark cancellation. Returns False if already terminal."""
        with self.lock:
            if self.state in TERMINAL_STATES:
                return False
            self.cancel_event.set()
            if self.state is JobState.QUEUED:
                # Never picked up by the worker: terminal now, no file touched.
                self.state = JobState.CANCELLED
                self.error_code = DownloadErrorCode.CANCELLED
                self.finished_at = time.time()
                self.done_event.set()
            return True

    def run(self, installer: Installer, extras: dict[str, object] | None = None) -> None:
        """Body executed by the worker thread (never on the event loop)."""
        with self.lock:
            if self.cancel_event.is_set() or self.state in TERMINAL_STATES:
                if self.state not in TERMINAL_STATES:
                    self.state = JobState.CANCELLED
                    self.error_code = DownloadErrorCode.CANCELLED
                    self.finished_at = time.time()
                self.done_event.set()
                return
            self.started_at = time.time()
            self.state = JobState.DOWNLOADING

        token = progress_bridge_var.set(JobProgressBridge(self))
        try:
            self._precheck_disk()
            result = installer(self.model_id, self.source_language, extras if extras is not None else self.extras)
        except Exception as exc:  # noqa: BLE001 - boundary: classify_error owns the taxonomy
            self.fail(exc)
        else:
            with self.lock:
                self.finished_at = time.time()
                # Third-party installers that ignore the cancel flag may still
                # return normally after cancellation.
                if self.cancel_event.is_set():
                    self.state = JobState.CANCELLED
                    self.error_code = DownloadErrorCode.CANCELLED
                    self.result = None
                else:
                    self.state = JobState.READY
                    self.result = result
        finally:
            progress_bridge_var.reset(token)
            self.done_event.set()

    def fail(self, exc: BaseException) -> None:
        code, status = classify_error(exc)
        message = str(exc).strip() or type(exc).__name__
        log = logger.info if code is DownloadErrorCode.CANCELLED else logger.warning
        log(
            "Download job finished with error",
            extra={"model_id": self.model_id, "job_id": self.job_id, "error_code": code.value, "detail": message},
        )
        with self.lock:
            self.state = JobState.CANCELLED if code is DownloadErrorCode.CANCELLED else JobState.ERROR
            self.error_code = code
            self.error_message = message
            self.http_status = status
            self.finished_at = time.time()
            self.done_event.set()

    def _precheck_disk(self) -> None:
        if self.required_disk_bytes <= 0:
            return
        root = resolve_models_root()
        if root is None:
            return
        available = shutil.disk_usage(root).free
        slack = max(
            DISK_CHECK_SLACK_FLOOR_BYTES,
            int(self.required_disk_bytes * DISK_CHECK_SLACK_RATIO),
        )
        needed = self.required_disk_bytes + slack
        if available < needed:
            raise InsufficientDiskError(
                f"Insufficient disk space for '{self.model_id}'. "
                f"Required: {_human_bytes(needed)} | Available: {_human_bytes(available)}.",
                required_bytes=needed,
                available_bytes=available,
            )


class JobProgressBridge:
    """DownloadProgressBridge implementation bound to one job."""

    __slots__ = ("_job",)

    def __init__(self, job: DownloadJob) -> None:
        self._job = job

    def report_download(self, file_key: str, delta_bytes: int) -> None:
        self._job.record_download(file_key, delta_bytes)

    def declare_total(self, total_bytes: int) -> None:
        self._job.declare_total(total_bytes)

    def report_phase(self, phase: DownloadPhase) -> None:
        self._job.set_phase(phase)

    def report_file(
        self,
        filename: str | None,
        completed: int | None = None,
        total: int | None = None,
    ) -> None:
        self._job.record_file(filename, completed, total)

    def raise_if_cancelled(self) -> None:
        if self._job.cancel_event.is_set():
            raise DownloadCancelled()


class JobManager:
    """Serial queue of DownloadJobs with per-model dedup.

    Every access to ``_jobs`` is under ``_lock``: the worker prunes history
    concurrently with router reads.
    """

    def __init__(self) -> None:
        self.installer: Installer | None = None
        self._jobs: dict[str, DownloadJob] = {}
        self._queue: queue.Queue[DownloadJob] = queue.Queue()
        self._lock = threading.Lock()
        self._worker: threading.Thread | None = None

    # ------------------------------------------------------------------ api

    def submit(
        self,
        model_id: str,
        source_language: str | None = None,
        required_disk_bytes: int = 0,
        extras: InstallerExtras | None = None,
    ) -> tuple[DownloadJob, bool]:
        """Create a job or return the existing active one (created=False)."""
        with self._lock:
            existing = self._find_active_locked(model_id)
            if existing is not None:
                return existing, False
            job = DownloadJob(
                model_id=model_id,
                source_language=source_language,
                required_disk_bytes=max(0, required_disk_bytes),
                extras=dict(extras or {}),
            )
            self._jobs[job.job_id] = job
            self._ensure_worker_locked()
        self._queue.put(job)
        return job, True

    def get(self, job_id: str) -> DownloadJob | None:
        with self._lock:
            return self._jobs.get(job_id)

    def find_active_by_model(self, model_id: str) -> DownloadJob | None:
        with self._lock:
            return self._find_active_locked(model_id)

    def list_snapshots(self, include_finished: bool = True) -> list[DownloadJobSnapshot]:
        with self._lock:
            jobs = sorted(self._jobs.values(), key=lambda item: item.created_at)
        return [job.snapshot() for job in jobs if include_finished or job.is_active]

    def cancel(self, job_id: str) -> bool:
        job = self.get(job_id)
        return job.request_cancel() if job is not None else False

    # --------------------------------------------------------------- worker

    def _find_active_locked(self, model_id: str) -> DownloadJob | None:
        return next(
            (job for job in self._jobs.values() if job.model_id == model_id and job.is_active),
            None,
        )

    def _ensure_worker_locked(self) -> None:
        if self._worker is not None and self._worker.is_alive():
            return
        self._worker = threading.Thread(
            target=self._worker_loop, name="model-download-worker", daemon=True
        )
        self._worker.start()

    def _worker_loop(self) -> None:
        while True:
            job = self._queue.get()
            try:
                if job.cancel_event.is_set():
                    job.request_cancel()
                    continue
                installer = self.installer
                if installer is None:
                    job.fail(InstallerNotConfiguredError("Download installer is not wired."))
                    continue
                job.run(installer)
            except Exception as exc:  # noqa: BLE001 - boundary: the worker must outlive any job
                logger.exception("Download worker crashed", extra={"job_id": job.job_id})
                job.fail(exc)
            finally:
                self._queue.task_done()
                self._prune_history()

    def _prune_history(self) -> None:
        with self._lock:
            finished = [job for job in self._jobs.values() if not job.is_active]
            overflow = len(finished) - FINISHED_JOB_HISTORY
            if overflow <= 0:
                return
            finished.sort(key=lambda item: item.finished_at or 0.0)
            for stale in finished[:overflow]:
                self._jobs.pop(stale.job_id, None)


_manager: JobManager | None = None
_manager_lock = threading.Lock()


def get_job_manager() -> JobManager:
    global _manager  # noqa: PLW0603 - process-wide singleton by design
    with _manager_lock:
        if _manager is None:
            _manager = JobManager()
        return _manager
