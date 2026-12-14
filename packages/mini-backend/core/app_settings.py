"""Process-level settings and startup plumbing for the local API.

Split out of ``app.py``; every public name is re-exported from the facade so
``from app import X`` and ``monkeypatch.setattr(app, "X", ...)`` keep working.
"""

from __future__ import annotations

import atexit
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


def _isolate_process_group() -> int | None:
    """Place a managed POSIX sidecar into its own process group (pgid == pid).

    Runs before workers or helper subprocesses are spawned so every descendant
    inherits the isolated PGID and can be reaped together without signaling the
    parent desktop app's process group.
    """
    if os.name != "posix":
        return None
    getpgrp = getattr(os, "getpgrp", None)
    setpgid = getattr(os, "setpgid", None)
    if getpgrp is None or setpgid is None:
        return None
    pid = os.getpid()
    if pid <= 1:
        return None
    try:
        current_pgid = int(getpgrp())
    except OSError as exc:
        logger.warning(
            "sidecar.process_group_query_failed",
            extra={"pid": pid, "error": str(exc)},
        )
        return None
    if current_pgid == pid:
        return pid
    try:
        setpgid(0, 0)
    except OSError as exc:
        logger.warning(
            "sidecar.process_group_isolation_failed",
            extra={"pid": pid, "pgid": current_pgid, "error": str(exc)},
        )
        return None
    try:
        confirmed_pgid = int(getpgrp())
    except OSError as exc:
        logger.warning(
            "sidecar.process_group_confirm_failed",
            extra={"pid": pid, "error": str(exc)},
        )
        return None
    if confirmed_pgid == pid:
        return confirmed_pgid
    logger.warning(
        "sidecar.process_group_mismatch",
        extra={"pid": pid, "pgid": confirmed_pgid},
    )
    return None


def _is_parent_alive(parent_pid: int) -> bool:
    parent_alive = psutil.pid_exists(parent_pid)
    if parent_alive and sys.platform != "win32":
        if os.getppid() == 1:
            parent_alive = False
    return parent_alive


def _can_signal_isolated_group(isolated_pgid: int | None) -> bool:
    if os.name != "posix" or isolated_pgid is None or isolated_pgid <= 1:
        return False
    if isolated_pgid != os.getpid():
        return False
    getpgrp = getattr(os, "getpgrp", None)
    killpg = getattr(os, "killpg", None)
    if getpgrp is None or killpg is None:
        return False
    try:
        return int(getpgrp()) == isolated_pgid
    except OSError:
        return False


_WATCHDOG_POLL_INTERVAL_SECONDS: float = 1.0
_WATCHDOG_GRACE_SECONDS: float = 3.0


def _list_group_descendants(isolated_pgid: int) -> list[psutil.Process]:
    getpgid = getattr(os, "getpgid", None)
    if getpgid is None:
        return []
    try:
        children = psutil.Process(os.getpid()).children(recursive=True)
    except (psutil.Error, OSError):
        return []
    group_children: list[psutil.Process] = []
    for child in children:
        try:
            if int(getpgid(child.pid)) == isolated_pgid:
                group_children.append(child)
        except (psutil.Error, OSError):
            continue
    return group_children


def _kill_group_descendants_sigkill(
    isolated_pgid: int,
    candidates: list[psutil.Process] | None = None,
) -> None:
    sigkill = getattr(signal, "SIGKILL", None)
    getpgid = getattr(os, "getpgid", None)
    if sigkill is None or getpgid is None:
        return
    targets = _list_group_descendants(isolated_pgid) if candidates is None else candidates
    killed: list[psutil.Process] = []
    for child in targets:
        try:
            if int(getpgid(child.pid)) == isolated_pgid:
                os.kill(child.pid, sigkill)
                killed.append(child)
        except (psutil.Error, OSError):
            continue
    if killed:
        try:
            psutil.wait_procs(killed, timeout=0.5)
        except (psutil.Error, OSError):
            pass


class _ProcessGroupShutdownCoordinator:
    """Thread-safe single-owner shutdown coordinator shared by the parent
    watchdog, POSIX termination signal handlers, and ``atexit`` reaper.

    Ensures ``SIGTERM -> grace -> SIGKILL`` runs at most once without
    conflicting duplicate signals, while keeping the process alive in ``atexit``
    until the owning escalation finishes reaping descendants.
    """

    def __init__(
        self,
        *,
        parent_pid: int,
        isolated_pgid: int | None,
        grace_seconds: float | None = None,
    ) -> None:
        self.parent_pid = parent_pid
        self.isolated_pgid = isolated_pgid
        self.grace_seconds = (
            _WATCHDOG_GRACE_SECONDS if grace_seconds is None else grace_seconds
        )
        self._lock = threading.Lock()
        self._started = False
        self._in_atexit = threading.Event()
        self._main_exiting = threading.Event()
        self._descendants_reaped = threading.Event()
        self._done = threading.Event()

    def is_shutdown_started(self) -> bool:
        with self._lock:
            return self._started

    def claim_shutdown(self) -> bool:
        with self._lock:
            if self._started:
                return False
            self._started = True
            return True

    def trigger_from_watchdog(self) -> None:
        if not self.claim_shutdown():
            self._done.wait(timeout=self.grace_seconds + 1.0)
            return
        _terminate_self_and_group(
            self.isolated_pgid,
            grace_seconds=self.grace_seconds,
            coordinator=self,
        )

    def reap_on_atexit(self) -> None:
        self._in_atexit.set()
        self._main_exiting.set()
        if not _can_signal_isolated_group(self.isolated_pgid) or self.isolated_pgid is None:
            return
        if _is_parent_alive(self.parent_pid) and not self.is_shutdown_started():
            return
        if not self.claim_shutdown():
            # Watchdog already sent SIGTERM; wait for its grace + SIGKILL escalation
            # instead of emitting a duplicate SIGTERM.
            self._descendants_reaped.wait(timeout=self.grace_seconds + 1.0)
            if not self._descendants_reaped.is_set():
                _kill_group_descendants_sigkill(self.isolated_pgid)
                self._descendants_reaped.set()
                self._done.set()
            return
        try:
            group_children = _list_group_descendants(self.isolated_pgid)
            if group_children:
                for child in group_children:
                    try:
                        os.kill(child.pid, signal.SIGTERM)
                    except OSError:
                        continue
                _, alive = psutil.wait_procs(group_children, timeout=self.grace_seconds)
                if alive:
                    _kill_group_descendants_sigkill(self.isolated_pgid, alive)
        finally:
            self._descendants_reaped.set()
            self._done.set()

    def install_signal_handlers(self) -> None:
        """Install POSIX SIGTERM/SIGHUP handlers before PR_SET_PDEATHSIG so a
        kernel-delivered signal unwinds through ``atexit`` instead of dying via
        SIG_DFL and orphaning descendants."""
        if os.name != "posix" or threading.current_thread() is not threading.main_thread():
            return
        handled_signals: list[int] = [signal.SIGTERM]
        sighup = getattr(signal, "SIGHUP", None)
        if sighup is not None:
            handled_signals.append(int(sighup))
        for sig in handled_signals:
            try:
                previous = signal.getsignal(sig)
            except (OSError, ValueError):
                continue
            if previous == signal.SIG_IGN:
                continue

            def _make_handler(prev: object) -> Callable[[int, object], None]:
                def _handler(signum: int, frame: object) -> None:
                    if self._in_atexit.is_set():
                        return
                    if callable(prev):
                        prev(signum, frame)
                        return
                    raise SystemExit(128 + signum)

                return _handler

            try:
                signal.signal(sig, _make_handler(previous))
            except (OSError, ValueError):
                continue


def _terminate_self_and_group(
    isolated_pgid: int | None,
    *,
    grace_seconds: float = 3.0,
    coordinator: _ProcessGroupShutdownCoordinator | None = None,
) -> None:
    """Gracefully terminate this sidecar (and its verified POSIX process group)."""
    if _can_signal_isolated_group(isolated_pgid) and isolated_pgid is not None:
        killpg = getattr(os, "killpg")
        try:
            killpg(isolated_pgid, signal.SIGTERM)
        except ProcessLookupError:
            if coordinator is not None:
                coordinator._descendants_reaped.set()
                coordinator._done.set()
            os._exit(0)
            return
        except OSError as exc:
            logger.warning(
                "sidecar.watchdog_killpg_term_failed",
                extra={"pgid": isolated_pgid, "error": str(exc)},
            )
            try:
                os.kill(os.getpid(), signal.SIGTERM)
            except OSError:
                pass
        if coordinator is not None and grace_seconds > 0:
            deadline = time.monotonic() + grace_seconds
            while True:
                if not _list_group_descendants(isolated_pgid):
                    coordinator._descendants_reaped.set()
                    if coordinator._main_exiting.is_set():
                        coordinator._done.set()
                        return
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                if coordinator._descendants_reaped.is_set():
                    coordinator._main_exiting.wait(timeout=min(0.05, remaining))
                else:
                    time.sleep(min(0.05, remaining))
        elif grace_seconds > 0:
            time.sleep(grace_seconds)
        sigkill = getattr(signal, "SIGKILL", None)
        if sigkill is not None:
            try:
                killpg(isolated_pgid, sigkill)
            except ProcessLookupError:
                pass
            except OSError as exc:
                logger.warning(
                    "sidecar.watchdog_killpg_kill_failed",
                    extra={"pgid": isolated_pgid, "error": str(exc)},
                )
        if coordinator is not None:
            coordinator._descendants_reaped.set()
            coordinator._done.set()
        os._exit(0)
        return

    try:
        os.kill(os.getpid(), signal.SIGTERM)
    except OSError:
        pass
    if grace_seconds > 0:
        time.sleep(grace_seconds)
    if coordinator is not None:
        coordinator._descendants_reaped.set()
        coordinator._done.set()
    os._exit(0)


def _reap_orphaned_group_descendants(
    isolated_pgid: int,
    parent_pid: int,
    *,
    grace_seconds: float = 1.0,
    coordinator: _ProcessGroupShutdownCoordinator | None = None,
) -> None:
    """Reap remaining descendants in our isolated POSIX PGID only if parent died."""
    active = coordinator or _ProcessGroupShutdownCoordinator(
        parent_pid=parent_pid,
        isolated_pgid=isolated_pgid,
        grace_seconds=grace_seconds,
    )
    active.reap_on_atexit()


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

    isolated_pgid = _isolate_process_group()
    coordinator = _ProcessGroupShutdownCoordinator(
        parent_pid=parent_pid,
        isolated_pgid=isolated_pgid,
        grace_seconds=_WATCHDOG_GRACE_SECONDS,
    )
    coordinator.install_signal_handlers()

    if isolated_pgid is not None:
        atexit.register(coordinator.reap_on_atexit)

    if sys.platform.startswith("linux"):
        try:
            ctypes.CDLL("libc.so.6").prctl(1, signal.SIGTERM)
        except Exception:  # noqa: BLE001
            logger.warning("sidecar.prctl_pdeathsig_failed", exc_info=True)
        if os.getppid() != parent_pid:
            coordinator.trigger_from_watchdog()
            return

    def _watch() -> None:
        while not coordinator.is_shutdown_started():
            time.sleep(_WATCHDOG_POLL_INTERVAL_SECONDS)
            if not _is_parent_alive(parent_pid):
                coordinator.trigger_from_watchdog()
                return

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
