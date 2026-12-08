from __future__ import annotations

import atexit
import base64
import logging
import os
import shutil
import socket
import subprocess
import sys
import threading
import time
from io import BytesIO
from pathlib import Path
from typing import Any, Final

import httpx
from PIL import Image

from core.cancellation import raise_if_cancelled
from core.device import register_gpu_cache_releaser

logger = logging.getLogger(__name__)

_START_TIMEOUT_SECONDS: Final[float] = 45.0
_REQUEST_TIMEOUT_SECONDS: Final[float] = 240.0


def _pick_loopback_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def managed_sd_server_dir() -> Path:
    app_data = os.getenv("KOMA_APP_DATA_DIR", "").strip()
    if app_data:
        return Path(app_data).expanduser() / "tools" / "sd-server"
    models_root = os.getenv("KOMA_MODELS_ROOT", "").strip()
    if models_root:
        return Path(models_root).expanduser() / "_tools" / "sd-server"
    return Path.home() / ".koma-studio" / "tools" / "sd-server"


def find_sd_server_binary() -> Path | None:
    env_bin = os.environ.get("KOMA_SD_SERVER_BIN", "").strip()
    if env_bin:
        candidate = Path(env_bin)
        if candidate.is_file():
            return candidate
    for name in ("sd-server", "sd-server.exe", "sd"):
        found = shutil.which(name)
        if found:
            return Path(found)
    managed_dir = managed_sd_server_dir()
    if managed_dir.is_dir():
        for name in ("sd-server.exe", "sd-server", "sd.exe", "sd"):
            for candidate in managed_dir.rglob(name):
                if candidate.is_file():
                    return candidate.resolve()
    return None


class SdCppServerManager:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._stop_event = threading.Event()
        self._proc: subprocess.Popen[bytes] | None = None
        self._port: int | None = None
        self._model_path: Path | None = None
        atexit.register(self.stop)

    @property
    def is_running(self) -> bool:
        return self._proc is not None and self._proc.poll() is None

    def _drain_stderr(self, proc: subprocess.Popen[bytes]) -> None:
        stream = proc.stderr
        if stream is None:
            return
        try:
            for _ in iter(stream.readline, b""):
                pass
        except Exception:  # noqa: BLE001
            pass
        finally:
            try:
                stream.close()
            except Exception:  # noqa: BLE001
                pass

    def ensure_started(self, model_path: Path) -> str:
        with self._lock:
            if self.is_running and self._model_path == model_path and self._port is not None:
                return f"http://127.0.0.1:{self._port}"
            self.stop_locked()
            self._stop_event.clear()
            binary = find_sd_server_binary()
            if binary is None:
                raise RuntimeError(
                    "stable-diffusion.cpp 'sd-server' binary not found. "
                    "Set KOMA_SD_SERVER_BIN or install Layer-1 sd.cpp runtime."
                )
            port = _pick_loopback_port()
            cmd = [
                str(binary),
                "-m",
                str(model_path),
                "--listen-ip",
                "127.0.0.1",
                "--listen-port",
                str(port),
            ]
            proc = subprocess.Popen(
                cmd,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                creationflags=(
                    subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
                ),
            )
            threading.Thread(
                target=self._drain_stderr,
                args=(proc,),
                daemon=True,
                name="sdcpp-stderr-drain",
            ).start()
            self._proc = proc
            self._port = port
            self._model_path = model_path
            base_url = f"http://127.0.0.1:{port}"
            try:
                deadline = time.monotonic() + _START_TIMEOUT_SECONDS
                while time.monotonic() < deadline:
                    raise_if_cancelled()
                    if self._stop_event.is_set():
                        raise RuntimeError("sd-server stop requested during startup")
                    if proc.poll() is not None:
                        raise RuntimeError(
                            f"sd-server exited prematurely with code {proc.returncode}"
                        )
                    try:
                        resp = httpx.get(f"{base_url}/health", timeout=1.0)
                        if resp.status_code < 500:
                            return base_url
                    except httpx.HTTPError:
                        pass
                    self._stop_event.wait(0.2)
                raise RuntimeError("Timed out waiting for sd-server to become ready")
            except BaseException:
                self.stop_locked()
                raise

    def edit_image(
        self,
        *,
        model_path: Path,
        image: Image.Image,
        prompt: str,
        mask: Image.Image | None = None,
        steps: int = 8,
        cfg_scale: float = 1.5,
    ) -> bytes:
        raise_if_cancelled()
        base_url = self.ensure_started(model_path)
        buf = BytesIO()
        image.convert("RGB").save(buf, format="PNG")
        payload: dict[str, Any] = {
            "prompt": prompt,
            "image": base64.b64encode(buf.getvalue()).decode("ascii"),
            "steps": steps,
            "cfg_scale": cfg_scale,
            "width": image.width,
            "height": image.height,
        }
        if mask is not None:
            mbuf = BytesIO()
            mask.convert("L").save(mbuf, format="PNG")
            payload["mask"] = base64.b64encode(mbuf.getvalue()).decode("ascii")

        raise_if_cancelled()
        response = httpx.post(
            f"{base_url}/v1/images/edits",
            json=payload,
            timeout=_REQUEST_TIMEOUT_SECONDS,
        )
        response.raise_for_status()
        data = response.json()
        b64 = data["data"][0]["b64_json"]
        return base64.b64decode(b64)

    def stop_locked(self) -> None:
        proc = self._proc
        self._proc = None
        self._port = None
        self._model_path = None
        if proc is None:
            return
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=3.0)
            except subprocess.TimeoutExpired:
                proc.kill()
                try:
                    proc.wait(timeout=2.0)
                except subprocess.TimeoutExpired:
                    pass

    def stop(self) -> None:
        self._stop_event.set()
        with self._lock:
            self.stop_locked()


_SDCPP_MANAGER: Final[SdCppServerManager] = SdCppServerManager()


def get_sdcpp_manager() -> SdCppServerManager:
    return _SDCPP_MANAGER


@register_gpu_cache_releaser
def stop_sdcpp_server() -> None:
    _SDCPP_MANAGER.stop()
