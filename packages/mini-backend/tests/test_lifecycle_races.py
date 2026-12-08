"""Regression tests for job, process, temp, and file lifecycle races."""

from __future__ import annotations

import asyncio
from io import BytesIO
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
from types import SimpleNamespace

import pytest

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from app import _append_crash_log  # noqa: E402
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
