"""Process-level settings and startup plumbing for the local API.

Split out of ``app.py``; every public name is re-exported from the facade so
``from app import X`` and ``monkeypatch.setattr(app, "X", ...)`` keep working.
"""

from __future__ import annotations

import ctypes
import io
import json
import logging
import os
import signal
import socket
import sys
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Final

import psutil
import uvicorn

from core.config import get_config
from core.threads import INTRA_OP_THREADS_ENV, env_thread_limit

logger = logging.getLogger("mini-backend")

DESKTOP_APP_ORIGINS: Final = (
    "app://local",
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
)
DEFAULT_ALLOWED_ORIGINS: Final = (
    "http://localhost:5173,http://127.0.0.1:5173,http://localhost:8080,http://127.0.0.1:8080"
)


def _env_flag(name: str, *, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


@dataclass(frozen=True, slots=True)
class LocalApiSettings:
    environment: str
    session_secret: str
    expose_memory_endpoints: bool
    warmup_detector: bool
    allowed_origins: tuple[str, ...]
    port: int

    @classmethod
    def from_env(cls) -> LocalApiSettings:
        raw_origins = os.getenv("ALLOWED_ORIGINS", DEFAULT_ALLOWED_ORIGINS).split(",")
        origins = [o.strip().rstrip("/") for o in raw_origins if o.strip()]
        for origin in DESKTOP_APP_ORIGINS:
            if origin not in origins:
                origins.append(origin)
        return cls(
            environment=get_config().environment,
            session_secret=(os.getenv("KOMA_LOCAL_API_SESSION_SECRET") or "").strip(),
            expose_memory_endpoints=_env_flag(
                "MINI_BACKEND_EXPOSE_MEMORY_ENDPOINTS", default=False
            ),
            warmup_detector=_env_flag("MINI_BACKEND_WARMUP_DETECTOR", default=True),
            allowed_origins=tuple(dict.fromkeys(origins)),
            port=int(os.getenv("PORT", "8001")),
        )

    @property
    def public_paths(self) -> frozenset[str]:
        paths = {"/", "/health", "/ready"}
        if self.expose_memory_endpoints:
            paths |= {"/memory/stats", "/memory/clear-caches"}
        return frozenset(paths)

    @property
    def allowed_hosts(self) -> frozenset[str]:
        return _allowed_hosts_for_port(self.port, is_production=self.is_production)

    @property
    def is_production(self) -> bool:
        return self.environment == "production"


def _allowed_hosts_for_port(port: int, *, is_production: bool) -> frozenset[str]:
    names = ("127.0.0.1", "localhost", "[::1]")
    hosts: set[str] = set(names)
    if port > 0:
        hosts.update(f"{name}:{port}" for name in names)
    if not is_production:
        hosts.add("testserver")
    return frozenset(hosts)


def _configure_torch_thread_limit() -> None:
    threads = env_thread_limit(INTRA_OP_THREADS_ENV)
    if threads is None:
        return
    try:
        import torch

        torch.set_num_threads(threads)
        logger.info("threads.torch_configured", extra={"num_threads": threads})
    except Exception:  # noqa: BLE001 — startup must not raise on an optional import
        logger.warning("threads.torch_configure_failed", exc_info=True)


def _configure_stdio_utf8() -> None:
    for stream in (sys.stdout, sys.stderr):
        if isinstance(stream, io.TextIOWrapper):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except (OSError, ValueError):
                continue


_CRASH_LOG_HANDLE: io.TextIOWrapper | None = None


def _append_crash_log(crash_log: str, write: Callable[[io.TextIOWrapper], None]) -> None:
    try:
        with open(crash_log, "a", encoding="utf-8") as handle:
            write(handle)
    except OSError:
        return


def _configure_crash_logging() -> None:
    global _CRASH_LOG_HANDLE
    import atexit
    import faulthandler
    import time
    import traceback

    log_dir = os.getenv("KOMA_APP_DATA_DIR") or os.path.join(
        os.path.expanduser("~"), ".koma-studio"
    )
    try:
        os.makedirs(log_dir, exist_ok=True)
    except Exception:
        log_dir = os.path.dirname(os.path.abspath(__file__)) or "."
    crash_log = os.path.join(log_dir, "mini-backend-crash.log")

    try:
        _CRASH_LOG_HANDLE = open(crash_log, "a", encoding="utf-8")
        faulthandler.enable(_CRASH_LOG_HANDLE)
    except Exception:
        if _CRASH_LOG_HANDLE is not None:
            _CRASH_LOG_HANDLE.close()
            _CRASH_LOG_HANDLE = None

    def _global_exception_hook(exc_type, exc_value, exc_traceback):
        def _write(handle: io.TextIOWrapper) -> None:
            handle.write(
                f"\n=== UNHANDLED EXCEPTION at {time.strftime('%Y-%m-%d %H:%M:%S')} ===\n"
            )
            traceback.print_exception(exc_type, exc_value, exc_traceback, file=handle)
            handle.write("\n")

        _append_crash_log(crash_log, _write)
        logger.critical(
            "Unhandled exception: %s",
            "".join(traceback.format_exception(exc_type, exc_value, exc_traceback)),
        )

    sys.excepthook = _global_exception_hook

    def _atexit_log() -> None:
        global _CRASH_LOG_HANDLE
        try:
            faulthandler.disable()
        except Exception:
            pass
        if _CRASH_LOG_HANDLE is not None:
            try:
                _CRASH_LOG_HANDLE.close()
            except Exception:
                pass
            _CRASH_LOG_HANDLE = None
        _append_crash_log(
            crash_log,
            lambda handle: handle.write(
                f"\n=== EXIT at {time.strftime('%Y-%m-%d %H:%M:%S')} (pid={os.getpid()}) ===\n"
            ),
        )

    atexit.register(_atexit_log)


def _install_parent_watchdog() -> None:
    raw_pid = (os.getenv("KOMA_PARENT_PID") or "").strip()
    if not raw_pid:
        return
    try:
        parent_pid = int(raw_pid)
    except ValueError:
        return
    if parent_pid <= 0 or parent_pid == os.getpid():
        return

    if sys.platform.startswith("linux"):
        try:
            ctypes.CDLL("libc.so.6").prctl(1, signal.SIGTERM)
        except Exception:  # noqa: BLE001
            pass
        if os.getppid() != parent_pid:
            os._exit(0)

    def _watch() -> None:
        while True:
            time.sleep(1.0)
            parent_alive = psutil.pid_exists(parent_pid)
            if parent_alive and sys.platform != "win32":
                ppid = os.getppid()
                if ppid == 1:
                    parent_alive = False
            if not parent_alive:
                try:
                    os.kill(os.getpid(), signal.SIGTERM)
                except Exception:  # noqa: BLE001
                    pass
                time.sleep(3.0)
                os._exit(0)

    threading.Thread(
        target=_watch, name="koma-parent-watchdog", daemon=True
    ).start()


class _AnnouncingServer(uvicorn.Server):
    def __init__(self, config: uvicorn.Config, bound_port: int, *, announced: bool = False) -> None:
        super().__init__(config)
        self._bound_port = bound_port
        self._announced = announced

    async def startup(self, sockets: list[socket.socket] | None = None) -> None:
        await super().startup(sockets=sockets)
        if self.should_exit or self._announced:
            return
        self._announced = True
        sys.stdout.write(
            json.dumps({"event": "listening", "port": self._bound_port}) + "\n"
        )
        sys.stdout.flush()
