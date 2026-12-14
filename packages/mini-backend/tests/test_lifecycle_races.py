"""Regression tests for job, process, temp, and file lifecycle races."""

from __future__ import annotations

import asyncio
from io import BytesIO
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import threading
import time
from types import SimpleNamespace

import pytest

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from app import _append_crash_log  # noqa: E402
from core import app_settings  # noqa: E402
from core.cancellation import ExecutionCancelledError  # noqa: E402
from core.models_store import write_install_marker  # noqa: E402
from fastapi import HTTPException  # noqa: E402
from models.image_edit import sdcpp_server  # noqa: E402
from models.onnx_graph_cache import promote_graph_cache  # noqa: E402
from routers import export as export_router  # noqa: E402
from routers import pipeline as pipeline_router  # noqa: E402
from utils.koma_sqlite_project import (  # noqa: E402
    KomaSqlitePageInput,
    load_koma_sqlite_project,
    save_koma_sqlite_project,
)


class _Stderr:
    def readline(self) -> bytes:
        return b""


class _Proc:
    def __init__(self) -> None:
        self.stderr = _Stderr()
        self.returncode: int | None = None
        self.terminated = False
        self.killed = False
        self.waits: list[float | None] = []
        self._alive = True

    def poll(self) -> int | None:
        return None if self._alive else self.returncode

    def terminate(self) -> None:
        self.terminated = True

    def kill(self) -> None:
        self.killed = True
        self._alive = False
        self.returncode = -9

    def wait(self, timeout: float | None = None) -> int:
        self.waits.append(timeout)
        if self.killed:
            return -9
        raise subprocess.TimeoutExpired("sd-server", timeout or 0)


def test_sdcpp_cancel_during_health_stops_the_process(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    proc = _Proc()
    captured: dict[str, object] = {}

    def _popen(*_args: object, **kwargs: object) -> _Proc:
        captured.update(kwargs)
        return proc

    def _cancel() -> None:
        raise ExecutionCancelledError("cancelled")

    monkeypatch.setattr(sdcpp_server, "find_sd_server_binary", lambda: Path("sd-server"))
    monkeypatch.setattr(sdcpp_server.subprocess, "Popen", _popen)
    monkeypatch.setattr(sdcpp_server, "raise_if_cancelled", _cancel)
    manager = sdcpp_server.SdCppServerManager()
    with pytest.raises(ExecutionCancelledError):
        manager.ensure_started(Path("model.gguf"))
    assert manager._proc is None
    assert proc.terminated
    expected = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
    assert captured.get("creationflags") == expected


def test_sdcpp_timeout_and_early_exit_clear_the_process(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    proc = _Proc()
    proc._alive = False
    proc.returncode = 3
    monkeypatch.setattr(sdcpp_server, "find_sd_server_binary", lambda: Path("sd-server"))
    monkeypatch.setattr(sdcpp_server.subprocess, "Popen", lambda *_a, **_k: proc)
    monkeypatch.setattr(sdcpp_server, "raise_if_cancelled", lambda: None)
    manager = sdcpp_server.SdCppServerManager()
    with pytest.raises(RuntimeError, match="exited prematurely"):
        manager.ensure_started(Path("model.gguf"))
    assert manager._proc is None


def test_sdcpp_kill_waits_after_terminate_times_out() -> None:
    proc = _Proc()
    manager = sdcpp_server.SdCppServerManager()
    manager._proc = proc
    manager.stop_locked()
    assert proc.terminated
    assert proc.killed
    assert proc.waits == [3.0, 2.0]
    assert manager._proc is None


def test_sdcpp_second_caller_waits_until_health_succeeds(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    proc = _Proc()
    started = threading.Event()
    release = threading.Event()
    popen_calls = 0

    def _popen(*_args: object, **_kwargs: object) -> _Proc:
        nonlocal popen_calls
        popen_calls += 1
        return proc

    def _health(_url: str, timeout: float = 1.0) -> SimpleNamespace:
        del timeout
        started.set()
        assert release.wait(timeout=5)
        return SimpleNamespace(status_code=200)

    monkeypatch.setattr(sdcpp_server, "find_sd_server_binary", lambda: Path("sd-server"))
    monkeypatch.setattr(sdcpp_server.subprocess, "Popen", _popen)
    monkeypatch.setattr(sdcpp_server, "raise_if_cancelled", lambda: None)
    monkeypatch.setattr(sdcpp_server.httpx, "get", _health)
    manager = sdcpp_server.SdCppServerManager()
    model = Path("model.gguf")
    urls: list[str] = []

    def _first() -> None:
        urls.append(manager.ensure_started(model))

    first = threading.Thread(target=_first)
    first.start()
    assert started.wait(timeout=5)
    second_started = threading.Event()

    def _second() -> None:
        second_started.set()
        urls.append(manager.ensure_started(model))

    second = threading.Thread(target=_second)
    second.start()
    assert second_started.wait(timeout=5)
    release.set()
    first.join(timeout=5)
    second.join(timeout=5)
    assert not first.is_alive()
    assert not second.is_alive()
    assert popen_calls == 1
    assert len(urls) == 2
    assert urls[0] == urls[1]


def test_sdcpp_stop_interrupts_startup_health_poll(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    proc = _Proc()
    polling = threading.Event()
    errors: list[BaseException] = []

    def _health(_url: str, timeout: float = 1.0) -> SimpleNamespace:
        del timeout
        polling.set()
        return SimpleNamespace(status_code=503)

    monkeypatch.setattr(sdcpp_server, "find_sd_server_binary", lambda: Path("sd-server"))
    monkeypatch.setattr(sdcpp_server.subprocess, "Popen", lambda *_a, **_k: proc)
    monkeypatch.setattr(sdcpp_server, "raise_if_cancelled", lambda: None)
    monkeypatch.setattr(sdcpp_server.httpx, "get", _health)
    manager = sdcpp_server.SdCppServerManager()

    def _start() -> None:
        try:
            manager.ensure_started(Path("model.gguf"))
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)

    starter = threading.Thread(target=_start)
    starter.start()
    assert polling.wait(timeout=5)
    manager.stop()
    starter.join(timeout=5)
    assert not starter.is_alive()
    assert len(errors) == 1
    assert isinstance(errors[0], RuntimeError)
    assert manager._proc is None
    assert proc.terminated


def test_install_marker_temps_are_unique_and_removed_on_replace_failure(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("KOMA_MODELS_ROOT", str(tmp_path))
    names: list[str] = []
    real_replace = os.replace

    def _capture(src: str | Path, dst: str | Path) -> None:
        names.append(Path(src).name)
        real_replace(src, dst)

    monkeypatch.setattr(os, "replace", _capture)
    barrier = threading.Barrier(2)

    def _write() -> None:
        barrier.wait(timeout=5)
        write_install_marker("demo_model", status="installed")

    threads = [threading.Thread(target=_write) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=5)
    assert len(names) == 2
    assert len(set(names)) == 2
    assert all(name.endswith(".tmp") for name in names)

    def _boom(_src: str | Path, _dst: str | Path) -> None:
        raise OSError("replace failed")

    monkeypatch.setattr(os, "replace", _boom)
    with pytest.raises(OSError):
        write_install_marker("demo_model", status="incomplete")
    leftovers = list((tmp_path / "demo_model").glob("*.tmp"))
    assert leftovers == []


def test_promote_graph_cache_unlinks_tmp_when_replace_fails(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    src = tmp_path / "weights.onnx.tmp-1-2-abcd"
    src.write_bytes(b"cache")

    def _boom(_src: str | Path, _dst: str | Path) -> None:
        raise OSError("busy")

    monkeypatch.setattr("models.onnx_graph_cache.os.replace", _boom)
    promote_graph_cache(src)
    assert not src.exists()


def test_spool_uploads_removes_dir_on_oserror(monkeypatch: pytest.MonkeyPatch) -> None:
    created: list[str] = []
    real_mkdtemp = tempfile.mkdtemp

    def _tracking(*_args: object, **kwargs: object) -> str:
        path = real_mkdtemp(**kwargs)
        created.append(path)
        return path

    def _boom(*_args: object, **_kwargs: object) -> None:
        raise OSError("disk")

    monkeypatch.setattr(pipeline_router.tempfile, "mkdtemp", _tracking)
    monkeypatch.setattr(pipeline_router, "_spool_upload_sync", _boom)
    upload = SimpleNamespace(filename="a.png", file=BytesIO(b"png"))
    with pytest.raises(OSError):
        asyncio.run(pipeline_router._spool_uploads([upload], limit_bytes=100))
    assert created
    assert not Path(created[0]).exists()


def test_export_request_rejects_invalid_enum_with_422() -> None:
    with pytest.raises(HTTPException) as raised:
        export_router._build_export_request(
            language="en",
            include_ocr_overlay=False,
            include_individual_crops=False,
            include_metadata_json=False,
            compression="not-a-codec",
            text_layer_engine="raster",
            dpi=72,
        )
    assert raised.value.status_code == 422

    with pytest.raises(HTTPException) as engine_raised:
        export_router._build_export_request(
            language="en",
            include_ocr_overlay=False,
            include_individual_crops=False,
            include_metadata_json=False,
            compression="rle",
            text_layer_engine="not-an-engine",
            dpi=72,
        )
    assert engine_raised.value.status_code == 422


def test_sqlite_replace_failure_keeps_the_existing_project(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    path = tmp_path / "volume.koma"
    path.write_bytes(b"original-project")

    def _boom(_src: str | Path, _dst: str | Path) -> None:
        raise OSError("replace failed")

    monkeypatch.setattr("utils.koma_sqlite_project.os.replace", _boom)
    with pytest.raises(OSError):
        save_koma_sqlite_project(path, {"title": "kept"}, [KomaSqlitePageInput("p1", 8, 8)])
    assert path.read_bytes() == b"original-project"
    assert list(tmp_path.glob(".volume.koma.*.tmp")) == []

    monkeypatch.undo()
    save_koma_sqlite_project(path, {"title": "new"}, [KomaSqlitePageInput("p1", 8, 8)])
    loaded = load_koma_sqlite_project(path)
    assert loaded.pages[0].page_id == "p1"
    path.unlink()


def test_crash_log_append_swallows_oserror(monkeypatch: pytest.MonkeyPatch) -> None:
    def _boom(*_args: object, **_kwargs: object) -> object:
        raise PermissionError("read-only")

    monkeypatch.setattr("builtins.open", _boom)
    _append_crash_log("mini-backend-crash.log", lambda handle: handle.write("x"))


def test_watchdog_skips_isolation_and_thread_without_parent_pid(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("KOMA_PARENT_PID", raising=False)
    called: list[str] = []
    monkeypatch.setattr(
        app_settings, "_isolate_process_group", lambda: called.append("isolate") or None
    )
    monkeypatch.setattr(
        app_settings.threading,
        "Thread",
        lambda *_a, **_k: called.append("thread"),
    )
    app_settings._install_parent_watchdog()
    assert called == []


def test_isolate_process_group_calls_setpgid_on_posix_and_handles_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    pgid_state = {"current": 900}
    setpgid_calls: list[tuple[int, int]] = []

    def _fake_setpgid(pid: int, pgid: int) -> None:
        setpgid_calls.append((pid, pgid))
        pgid_state["current"] = 4200

    monkeypatch.setattr(app_settings.os, "name", "posix")
    monkeypatch.setattr(app_settings.os, "getpid", lambda: 4200)
    monkeypatch.setattr(app_settings.os, "getpgrp", lambda: pgid_state["current"], raising=False)
    monkeypatch.setattr(app_settings.os, "setpgid", _fake_setpgid, raising=False)

    assert app_settings._isolate_process_group() == 4200
    assert setpgid_calls == [(0, 0)]

    # If setpgid fails while still in parent group, isolation returns None (never claims parent pgid).
    pgid_state["current"] = 900

    def _fail_setpgid(_pid: int, _pgid: int) -> None:
        raise PermissionError("EPERM")

    monkeypatch.setattr(app_settings.os, "setpgid", _fail_setpgid, raising=False)
    assert app_settings._isolate_process_group() is None


def test_watchdog_terminate_uses_killpg_sigterm_then_sigkill_and_skips_killpg_when_unisolated(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    events: list[tuple[str, int, int]] = []
    fake_sigkill = 9

    monkeypatch.setattr(app_settings.os, "name", "posix")
    monkeypatch.setattr(app_settings.os, "getpid", lambda: 4200)
    monkeypatch.setattr(app_settings.os, "getpgrp", lambda: 4200, raising=False)
    monkeypatch.setattr(
        app_settings.os,
        "killpg",
        lambda pgid, sig: events.append(("killpg", pgid, int(sig))),
        raising=False,
    )
    monkeypatch.setattr(
        app_settings.os,
        "kill",
        lambda pid, sig: events.append(("kill", pid, int(sig))),
    )
    monkeypatch.setattr(app_settings.signal, "SIGKILL", fake_sigkill, raising=False)
    monkeypatch.setattr(app_settings.time, "sleep", lambda secs: events.append(("sleep", int(secs * 1000), 0)))
    monkeypatch.setattr(app_settings.os, "_exit", lambda code: events.append(("exit", code, 0)))

    app_settings._terminate_self_and_group(4200, grace_seconds=0.5)
    assert events == [
        ("killpg", 4200, int(signal.SIGTERM)),
        ("sleep", 500, 0),
        ("killpg", 4200, fake_sigkill),
        ("exit", 0, 0),
    ]

    # When isolation failed (None), watchdog MUST NEVER call killpg (protects app/shell pgid).
    events.clear()
    app_settings._terminate_self_and_group(None, grace_seconds=0.25)
    assert events == [
        ("kill", 4200, int(signal.SIGTERM)),
        ("sleep", 250, 0),
        ("exit", 0, 0),
    ]


def test_reap_orphaned_group_descendants_respects_live_parent_and_filters_by_pgid(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    killed: list[tuple[int, int]] = []
    fake_sigkill = 9
    group_child = SimpleNamespace(pid=4301)
    foreign_child = SimpleNamespace(pid=4302)

    class _FakeSelfProc:
        def __init__(self, _pid: int) -> None:
            pass

        def children(self, *, recursive: bool = False) -> list[SimpleNamespace]:
            assert recursive
            return [group_child, foreign_child]

    monkeypatch.setattr(app_settings.os, "name", "posix")
    monkeypatch.setattr(app_settings.os, "getpid", lambda: 4200)
    monkeypatch.setattr(app_settings.os, "getpgrp", lambda: 4200, raising=False)
    monkeypatch.setattr(app_settings.os, "killpg", lambda *_a: None, raising=False)
    monkeypatch.setattr(
        app_settings.os,
        "getpgid",
        lambda pid: 4200 if pid == 4301 else 9999,
        raising=False,
    )
    monkeypatch.setattr(app_settings.os, "kill", lambda pid, sig: killed.append((pid, int(sig))))
    monkeypatch.setattr(app_settings.signal, "SIGKILL", fake_sigkill, raising=False)
    monkeypatch.setattr(app_settings.psutil, "Process", _FakeSelfProc)
    monkeypatch.setattr(
        app_settings.psutil,
        "wait_procs",
        lambda procs, timeout=None: ([], list(procs)),
    )

    # While parent Tauri app is still alive, Python must not interfere with Rust's group shutdown.
    monkeypatch.setattr(app_settings, "_is_parent_alive", lambda _ppid: True)
    app_settings._reap_orphaned_group_descendants(4200, 1000, grace_seconds=0.05)
    assert killed == []

    # Once parent is dead, reap ONLY descendants in our isolated PGID (SIGTERM -> SIGKILL).
    monkeypatch.setattr(app_settings, "_is_parent_alive", lambda _ppid: False)
    app_settings._reap_orphaned_group_descendants(4200, 1000, grace_seconds=0.05)
    assert killed == [
        (4301, int(signal.SIGTERM)),
        (4301, fake_sigkill),
    ]


def test_shutdown_coordinator_prevents_duplicate_sigterm_and_installs_signal_handler(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    signals_sent: list[tuple[str, int, int]] = []
    fake_sigkill = 9

    class _FakeSelfProc:
        def __init__(self, _pid: int) -> None:
            pass

        def children(self, *, recursive: bool = False) -> list[SimpleNamespace]:
            assert recursive
            return [SimpleNamespace(pid=4301)]

    monkeypatch.setattr(app_settings.os, "name", "posix")
    monkeypatch.setattr(app_settings.os, "getpid", lambda: 4200)
    monkeypatch.setattr(app_settings.os, "getpgrp", lambda: 4200, raising=False)
    monkeypatch.setattr(app_settings.os, "getpgid", lambda _pid: 4200, raising=False)
    monkeypatch.setattr(
        app_settings.os,
        "killpg",
        lambda pgid, sig: signals_sent.append(("killpg", pgid, int(sig))),
        raising=False,
    )
    monkeypatch.setattr(
        app_settings.os,
        "kill",
        lambda pid, sig: signals_sent.append(("kill", pid, int(sig))),
    )
    monkeypatch.setattr(app_settings.signal, "SIGKILL", fake_sigkill, raising=False)
    monkeypatch.setattr(app_settings.psutil, "Process", _FakeSelfProc)
    monkeypatch.setattr(
        app_settings.psutil,
        "wait_procs",
        lambda procs, timeout=None: ([], list(procs)),
    )
    monkeypatch.setattr(app_settings, "_is_parent_alive", lambda _ppid: False)

    # 1. Watchdog already owns shutdown -> atexit waits for completion and never duplicates SIGTERM.
    coord = app_settings._ProcessGroupShutdownCoordinator(
        parent_pid=1000, isolated_pgid=4200, grace_seconds=0.05
    )
    assert coord.claim_shutdown() is True
    coord._descendants_reaped.set()
    coord._done.set()
    coord.reap_on_atexit()
    coord.trigger_from_watchdog()
    assert signals_sent == []

    # 2. Signal handler installed before PR_SET_PDEATHSIG raises SystemExit (so atexit runs)
    #    and ignores re-entrant SIGTERM once _in_atexit is set.
    registered: dict[int, object] = {}
    monkeypatch.setattr(app_settings.signal, "getsignal", lambda _sig: signal.SIG_DFL)
    monkeypatch.setattr(
        app_settings.signal,
        "signal",
        lambda sig, handler: registered.__setitem__(int(sig), handler),
    )
    coord2 = app_settings._ProcessGroupShutdownCoordinator(
        parent_pid=1000, isolated_pgid=4200, grace_seconds=0.05
    )
    coord2.install_signal_handlers()
    term_handler = registered[int(signal.SIGTERM)]
    assert callable(term_handler)
    with pytest.raises(SystemExit) as raised:
        term_handler(int(signal.SIGTERM), None)
    assert raised.value.code == 128 + int(signal.SIGTERM)

    coord2._in_atexit.set()
    # Must not interrupt an in-progress atexit reap with a nested SystemExit.
    term_handler(int(signal.SIGTERM), None)


def _safe_kill_verified_process(
    pid: int,
    *,
    expected_pgid: int,
    expected_create_time: float,
    confirmed_dead: set[int],
) -> bool:
    """Send SIGKILL during test cleanup only if ``pid`` is still the same live
    process instance (not confirmed dead, matching PGID and exact create_time)."""
    if pid in confirmed_dead or pid <= 1:
        return False
    getpgid = getattr(os, "getpgid", None)
    if getpgid is None:
        return False
    try:
        proc = app_settings.psutil.Process(pid)
        observed_create_time = float(proc.create_time())
        observed_pgid = int(getpgid(pid))
    except app_settings.psutil.NoSuchProcess:
        confirmed_dead.add(pid)
        return False
    except (app_settings.psutil.Error, OSError):
        return False
    if observed_pgid != expected_pgid or observed_create_time != expected_create_time:
        return False
    sigkill = getattr(signal, "SIGKILL", signal.SIGTERM)
    try:
        os.kill(pid, sigkill)
    except ProcessLookupError:
        confirmed_dead.add(pid)
        return False
    except OSError:
        return False
    return True


def test_safe_kill_verified_process_skips_dead_and_recycled_pids(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    killed: list[tuple[int, int]] = []
    fake_sigkill = 9
    state = {"create_time": 1000.25, "pgid": 4200, "exists": True}

    class _FakeProc:
        def __init__(self, _pid: int) -> None:
            if not state["exists"]:
                raise app_settings.psutil.NoSuchProcess(4200)

        def create_time(self) -> float:
            return float(state["create_time"])

    monkeypatch.setattr(app_settings.psutil, "Process", _FakeProc)
    monkeypatch.setattr(os, "getpgid", lambda _pid: int(state["pgid"]), raising=False)
    monkeypatch.setattr(signal, "SIGKILL", fake_sigkill, raising=False)
    monkeypatch.setattr(os, "kill", lambda pid, sig: killed.append((pid, int(sig))))

    confirmed_dead: set[int] = {4200}
    # 1. Already confirmed dead => never signals again.
    assert not _safe_kill_verified_process(
        4200, expected_pgid=4200, expected_create_time=1000.25, confirmed_dead=confirmed_dead
    )
    assert killed == []

    # 2. Recycled PID (different create_time) => never signals.
    confirmed_dead.clear()
    state["create_time"] = 2500.0
    assert not _safe_kill_verified_process(
        4200, expected_pgid=4200, expected_create_time=1000.25, confirmed_dead=confirmed_dead
    )
    assert killed == []

    # 2b. Fast PID reuse (same PID/PGID, create_time shifted by 0.1s) => never signals.
    state["create_time"] = 1000.25 + 0.1
    assert not _safe_kill_verified_process(
        4200, expected_pgid=4200, expected_create_time=1000.25, confirmed_dead=confirmed_dead
    )
    assert killed == []

    # 3. Different PGID => never signals.
    state["create_time"] = 1000.25
    state["pgid"] = 9999
    assert not _safe_kill_verified_process(
        4200, expected_pgid=4200, expected_create_time=1000.25, confirmed_dead=confirmed_dead
    )
    assert killed == []

    # 4. Matching live process => sends SIGKILL once.
    state["pgid"] = 4200
    assert _safe_kill_verified_process(
        4200, expected_pgid=4200, expected_create_time=1000.25, confirmed_dead=confirmed_dead
    )
    assert killed == [(4200, fake_sigkill)]


@pytest.mark.skipif(os.name != "posix", reason="POSIX process group test")
def test_posix_watchdog_reaps_child_and_stubborn_grandchild_on_real_parent_death(
    tmp_path: Path,
) -> None:
    import json

    sigterm_log = tmp_path / "grandchild_sigterm.log"
    foreign = subprocess.Popen(
        [sys.executable, "-c", "import time; time.sleep(60)"],
        start_new_session=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )

    grandchild_code = (
        "import pathlib, signal, time\n"
        f"log = pathlib.Path({str(sigterm_log)!r})\n"
        "def _ignore(sig, _frame):\n"
        "    with log.open('a', encoding='utf-8') as f:\n"
        "        f.write('TERM\\n')\n"
        "        f.flush()\n"
        "signal.signal(signal.SIGTERM, _ignore)\n"
        "print('ready', flush=True)\n"
        "while True:\n"
        "    time.sleep(1)\n"
    )
    child_code = (
        "import json, os, psutil, subprocess, sys, time\n"
        f"sys.path.insert(0, {str(MINI_BACKEND_DIR)!r})\n"
        "from core import app_settings\n"
        "app_settings._WATCHDOG_POLL_INTERVAL_SECONDS = 0.1\n"
        "app_settings._WATCHDOG_GRACE_SECONDS = 0.5\n"
        "app_settings._install_parent_watchdog()\n"
        f"gc = subprocess.Popen([sys.executable, '-c', {grandchild_code!r}], stdout=subprocess.PIPE, text=True)\n"
        "assert gc.stdout is not None and gc.stdout.readline().strip() == 'ready'\n"
        "print(json.dumps({\n"
        "    'child_pid': os.getpid(),\n"
        "    'child_pgid': os.getpgrp(),\n"
        "    'child_create_time': psutil.Process(os.getpid()).create_time(),\n"
        "    'gc_pid': gc.pid,\n"
        "    'gc_pgid': os.getpgid(gc.pid),\n"
        "    'gc_create_time': psutil.Process(gc.pid).create_time(),\n"
        "}), flush=True)\n"
        "while True:\n"
        "    time.sleep(1)\n"
    )
    parent_code = (
        "import json, os, subprocess, sys, time\n"
        "env = {**os.environ, 'KOMA_PARENT_PID': str(os.getpid())}\n"
        f"child = subprocess.Popen([sys.executable, '-c', {child_code!r}], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)\n"
        "assert child.stdout is not None\n"
        "line = child.stdout.readline().strip()\n"
        "assert line, child.stderr.read() if child.stderr else 'no child handshake'\n"
        "payload = json.loads(line)\n"
        "payload['parent_pid'] = os.getpid()\n"
        "payload['parent_pgid'] = os.getpgrp()\n"
        "print(json.dumps(payload), flush=True)\n"
        "time.sleep(60)\n"
    )

    fake_parent = subprocess.Popen(
        [sys.executable, "-c", parent_code],
        start_new_session=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    info: dict[str, int | float] | None = None
    confirmed_dead: set[int] = set()
    try:
        assert fake_parent.stdout is not None
        raw = fake_parent.stdout.readline().strip()
        assert raw, (
            f"fake parent produced no handshake; "
            f"stderr={fake_parent.stderr.read() if fake_parent.stderr else ''}"
        )
        info = json.loads(raw)
        assert info["parent_pid"] == fake_parent.pid
        assert info["child_pgid"] == info["child_pid"]
        assert info["gc_pgid"] == info["child_pid"]
        assert info["child_pgid"] != info["parent_pgid"]
        assert info["child_pgid"] != os.getpgrp()

        # Kill the simulated desktop parent app for real (SIGKILL) and verify that the
        # sidecar watchdog/reaper sends SIGTERM once and escalates the stubborn grandchild to SIGKILL.
        fake_parent.kill()
        fake_parent.wait(timeout=5)

        deadline = time.monotonic() + 6.0
        for target_pid in (int(info["child_pid"]), int(info["gc_pid"])):
            while time.monotonic() < deadline:
                try:
                    os.kill(target_pid, 0)
                except ProcessLookupError:
                    confirmed_dead.add(target_pid)
                    break
                time.sleep(0.05)
            else:
                pytest.fail(f"process {target_pid} survived real parent death")

        sigterm_lines = (
            sigterm_log.read_text(encoding="utf-8").splitlines()
            if sigterm_log.exists()
            else []
        )
        assert sigterm_lines == ["TERM"], (
            f"expected exactly one SIGTERM before SIGKILL escalation, got {sigterm_lines!r}"
        )
        assert foreign.poll() is None, "foreign process in another group must survive"
    finally:
        if fake_parent.poll() is None:
            fake_parent.kill()
            fake_parent.wait(timeout=5)
        if info is not None:
            _safe_kill_verified_process(
                int(info["gc_pid"]),
                expected_pgid=int(info["gc_pgid"]),
                expected_create_time=float(info["gc_create_time"]),
                confirmed_dead=confirmed_dead,
            )
            _safe_kill_verified_process(
                int(info["child_pid"]),
                expected_pgid=int(info["child_pgid"]),
                expected_create_time=float(info["child_create_time"]),
                confirmed_dead=confirmed_dead,
            )
        if foreign.poll() is None:
            foreign.kill()
            foreign.wait(timeout=5)
