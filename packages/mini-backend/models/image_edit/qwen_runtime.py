from __future__ import annotations

import os
import platform
import shutil
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Final

from core.hf_download import download_file, progress_bridge_var, report_bridge_file
from core.llama_archive import extract_zip_members
from models.errors import MissingDependencyError
from models.image_edit.sdcpp_server import managed_sd_server_dir

_RELEASE: Final = "master-1352-400a530"
_CLI: Final = "sd-cli.exe" if sys.platform == "win32" else "sd-cli"


@dataclass(frozen=True)
class RuntimeArchive:
    suffix: str
    size: int
    sha256: str


_ARCHIVES: Final = {
    ("win32", "x86_64"): RuntimeArchive(
        "win-vulkan-x64", 23999917, "8deed846e8ca3d3aff009f64bbde37b23719b9484e8fd091382640bfecce694a",
    ),
    ("linux", "x86_64"): RuntimeArchive(
        "Linux-Ubuntu-24.04-x86_64-vulkan", 40653433, "62a5d3f3913ec80cda499c2d2bd52e6d2e49eff6aa021dfbb2a5aa2bb8193d61",
    ),
    ("darwin", "arm64"): RuntimeArchive(
        "Darwin-macOS-26.7.3-arm64", 49982121, "102e391f5a3cebfba1c31aa78d00bf3f26a6f5fcb013e5100797234af396a904",
    ),
}
_RUNTIME_ENV: Final = frozenset({
    "PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "LOCALAPPDATA",
    "LANG", "LC_ALL", "LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH", "CUDA_PATH", "CUDA_VISIBLE_DEVICES",
    "HIP_VISIBLE_DEVICES", "ROCR_VISIBLE_DEVICES", "GGML_VK_VISIBLE_DEVICES", "VK_ICD_FILENAMES",
    "XDG_RUNTIME_DIR", "XDG_CACHE_HOME", "OMP_NUM_THREADS",
})


def _managed_directory() -> Path:
    return managed_sd_server_dir() / f"qwen-{_RELEASE}"


def runtime_environment(binary: Path) -> dict[str, str]:
    env = {key: value for key, value in os.environ.items() if key.upper() in _RUNTIME_ENV}
    if sys.platform == "linux":
        env["LD_LIBRARY_PATH"] = os.pathsep.join(filter(None, (str(binary.parent), env.get("LD_LIBRARY_PATH"))))
    return env


def find_sd_cli() -> Path | None:
    explicit = os.environ.get("KOMA_SD_CLI_BIN", "").strip()
    if explicit:
        path = Path(explicit).expanduser()
        return path.resolve() if path.is_file() else None
    server = os.environ.get("KOMA_SD_SERVER_BIN", "").strip()
    directory = Path(server).expanduser().parent if server else managed_sd_server_dir()
    for candidate in (directory / _CLI, _managed_directory() / _CLI):
        if candidate.is_file():
            return candidate.resolve()
    found = shutil.which(_CLI)
    return Path(found).resolve() if found else None


def _check_cli(binary: Path) -> None:
    try:
        check = subprocess.run(
            [str(binary), "--help"], cwd=binary.parent, env=runtime_environment(binary),
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=20,
            creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise MissingDependencyError("Could not start sd-cli. Check your OS and graphics drivers.") from exc
    if check.returncode != 0 or not all(flag in check.stdout for flag in (b"--llm_vision", b"--attn-type", b"--sigmas")):
        raise MissingDependencyError("The installed sd-cli cannot run Qwen-Image 2.1 Turbo.")


def ensure_qwen_runtime(model_bytes: int, model_files: int) -> int:
    existing = find_sd_cli()
    if existing:
        _check_cli(existing)
        return 0
    if os.environ.get("KOMA_SD_CLI_BIN", "").strip():
        raise MissingDependencyError("KOMA_SD_CLI_BIN does not point to an existing sd-cli executable.")
    machine = platform.machine().lower()
    archive = _ARCHIVES.get((sys.platform, "x86_64" if machine == "amd64" else machine))
    if archive is None:
        raise MissingDependencyError("Install sd-cli on PATH for this platform before installing Qwen-Image.")
    bridge = progress_bridge_var.get()
    if bridge:
        bridge.raise_if_cancelled()
        bridge.declare_total(model_bytes + archive.size)
    report_bridge_file(_CLI, 0, model_files + 1)
    target = _managed_directory()
    target.parent.mkdir(parents=True, exist_ok=True)
    url = f"https://github.com/leejet/stable-diffusion.cpp/releases/download/{_RELEASE}/sd-master-400a530-bin-{archive.suffix}.zip"
    with tempfile.TemporaryDirectory(dir=target.parent, prefix=".qwen-") as temp:
        bundle = Path(temp) / "runtime.zip"
        stage = Path(temp) / "runtime"
        download_file(url, bundle, expected_size=archive.size, expected_sha256=archive.sha256, max_bytes=archive.size)
        if bridge:
            bridge.raise_if_cancelled()
        extract_zip_members(
            bundle, stage, max_extracted_bytes=256 * 1024**2,
            include=lambda member: member.filename == _CLI or member.filename.endswith(
                (".dll", ".dylib", ".so", ".so.1", ".so.1.3.0", ".txt")
            ),
        )
        binary = stage / _CLI
        binary.chmod(0o755)
        _check_cli(binary)
        if bridge:
            bridge.raise_if_cancelled()
        if target.exists():
            raise MissingDependencyError(f"Incomplete sd-cli installation in {target}. Check the directory and retry.")
        stage.rename(target)
    return 1
