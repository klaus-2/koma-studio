from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Final

from PIL import Image

from core.cancellation import raise_if_cancelled
from core.device import DeviceInfo, get_device_info
from models.errors import InferenceError, MissingDependencyError, ModelNotInstalledError
from models.execution import InferenceBusyError
from models.image_edit.registry import LOCAL_IMAGE_EDIT_SPECS, QWEN_TURBO_ID
from models.image_edit.sdcpp_server import managed_sd_server_dir
from models.image_edit.storage import local_image_edit_runtime_ready, resolve_local_image_edit_model_dir

_TIMEOUT_SECONDS: Final = 2 * 60 * 60
_TURBO_SIGMAS: Final = "1.0,0.978453,0.95418,0.926626,0.89508,0.845148,0.704534,0.414568,0.0"
_EDIT_LOCK = threading.Lock()
_RUNTIME_ENV: Final = frozenset({
    "PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "LOCALAPPDATA",
    "LANG", "LC_ALL", "LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH", "CUDA_PATH", "CUDA_VISIBLE_DEVICES",
    "HIP_VISIBLE_DEVICES", "ROCR_VISIBLE_DEVICES", "GGML_VK_VISIBLE_DEVICES", "VK_ICD_FILENAMES",
    "XDG_RUNTIME_DIR", "XDG_CACHE_HOME", "OMP_NUM_THREADS",
})


def find_sd_cli() -> Path | None:
    explicit = os.environ.get("KOMA_SD_CLI_BIN", "").strip()
    if explicit:
        path = Path(explicit).expanduser()
        return path.resolve() if path.is_file() else None
    name = "sd-cli.exe" if sys.platform == "win32" else "sd-cli"
    server = os.environ.get("KOMA_SD_SERVER_BIN", "").strip()
    directory = Path(server).expanduser().parent if server else managed_sd_server_dir()
    sibling = directory / name
    if sibling.is_file():
        return sibling.resolve()
    found = shutil.which(name)
    return Path(found).resolve() if found else None


def _run_cli(arguments: list[str], directory: Path) -> None:
    raise_if_cancelled()
    with subprocess.Popen(
        arguments,
        cwd=directory,
        env={key: value for key, value in os.environ.items() if key.upper() in _RUNTIME_ENV},
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=(
            subprocess.CREATE_NO_WINDOW | subprocess.BELOW_NORMAL_PRIORITY_CLASS if sys.platform == "win32" else 0
        ),
    ) as process:
        deadline = time.monotonic() + _TIMEOUT_SECONDS
        try:
            while process.poll() is None:
                raise_if_cancelled()
                if time.monotonic() >= deadline:
                    raise InferenceError("Qwen-Image exceeded the local editing time limit.")
                try:
                    process.wait(timeout=0.25)
                except subprocess.TimeoutExpired:
                    continue
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
        raise_if_cancelled()
        if process.returncode:
            raise InferenceError(
                f"sd-cli exited with code {process.returncode}. Check the sd.cpp version and available memory."
            )


def edit_qwen_turbo(
    image: Image.Image,
    prompt: str,
    *,
    device_info: DeviceInfo | None = None,
    prefer_cpu: bool = False,
    seed: int = 42,
) -> Image.Image:
    spec = LOCAL_IMAGE_EDIT_SPECS[QWEN_TURBO_ID]
    directory = resolve_local_image_edit_model_dir(spec.key)
    if directory is None or not local_image_edit_runtime_ready(spec.key):
        raise ModelNotInstalledError("Install the complete Qwen-Image 2.1 Turbo Q4_K_M bundle in Models.")
    binary = find_sd_cli()
    if binary is None:
        raise MissingDependencyError(
            "Qwen-Image 2.1 Turbo needs stable-diffusion.cpp. Install sd-cli on PATH or set KOMA_SD_CLI_BIN."
        )
    if not _EDIT_LOCK.acquire(timeout=0.75):
        raise InferenceBusyError("Another Qwen-Image edit is running.")
    try:
        raise_if_cancelled()
        device = device_info or get_device_info()
        profile = device.active_profile or device.acceleration_profile
        use_cpu = prefer_cpu or profile == "cpu" or not device.has_gpu or (device.vram_gb or 0) < 12
        denoiser, encoder, vision, vae = (str(directory / path) for path in spec.required_local_paths())
        scale = min(1.0, spec.max_edge_px / max(image.size))
        width, height = (max(64, (round(edge * scale) + 15) // 16 * 16) for edge in image.size)
        threads = max(1, min(8, (os.cpu_count() or 2) // 2 - 1))
        with tempfile.TemporaryDirectory(prefix="koma-qwen-") as temp:
            folder = Path(temp)
            reference, output = folder / "reference.png", folder / "output.png"
            image.save(reference, format="PNG")
            arguments = [
                str(binary),
                "--diffusion-model", denoiser,
                "--llm", encoder,
                "--llm_vision", vision,
                "--vae", vae,
                "--threads", str(threads),
                *(["--backend", "cpu"] if use_cpu else []),
                "--mmap",
                "--steps", str(spec.default_steps),
                "--cfg-scale", str(spec.default_guidance_scale),
                "--sampling-method", "euler",
                "--sigmas", _TURBO_SIGMAS,
                "--attn-type", "off,diffusion=flash",
                "--seed", str(seed),
                "-W", str(width), "-H", str(height),
                "-r", str(reference), "-p", prompt, "-o", str(output),
            ]
            _run_cli(arguments, folder)
            with Image.open(output) as rendered:
                if rendered.size != (width, height):
                    raise InferenceError("Qwen-Image returned an unexpected image size.")
                return rendered.convert("RGB").resize(image.size, Image.Resampling.LANCZOS)
    except OSError as exc:
        raise InferenceError("Could not run sd-cli or read its PNG. Check the local sd.cpp installation.") from exc
    finally:
        _EDIT_LOCK.release()
