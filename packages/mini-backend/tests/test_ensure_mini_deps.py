"""ensure-mini-deps v2 contract: mini_backend_tools.

The v2 provisioner resolves the full requirement set before uninstalling
conflicting wheel families, installs from a hashed lock, and probes the
runtime in a fresh interpreter. These tests pin the pure-logic pieces
(requirements model in `requirements.py`, torch policy in `torch_wheels.py`).
"""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from unittest.mock import patch

import pytest

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from packaging.requirements import Requirement  # noqa: E402

from mini_backend_tools.dependencies import load_settings  # noqa: E402
from mini_backend_tools.requirements import (  # noqa: E402
    DependencyError,
    RequirementSet,
    effective_requirements,
    read_requirements,
)
from mini_backend_tools.torch_wheels import (  # noqa: E402
    TORCH_CPU_INDEX_URL,
    TORCH_CUDA_INDEX_URL,
    TORCH_CUDA_LEGACY_INDEX_URL,
    TORCH_CUDA_SPECS,
    drop_torch_entries_from_lock,
    should_override_torch_wheel,
    torch_cuda_install_specs,
    torch_index_url_for_profile,
)


def test_profile_mapping_survives_parity_contract() -> None:
    """The Tauri/electron parity consumers pin the profile mapping literal."""
    spec = importlib.util.spec_from_file_location(
        "ensure_mini_deps",
        MINI_BACKEND_DIR / "scripts" / "ensure-mini-deps.py",
    )
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    mapping = module.PROFILE_REQUIREMENTS
    assert mapping[("nvidia-cuda", "Windows")] == "requirements-windows-nvidia.txt"
    assert (
        mapping[("nvidia-cuda-legacy", "Windows")]
        == "requirements-windows-nvidia-legacy.txt"
    )
    assert mapping[("amd-rocm", "Linux")] == "requirements-linux-amd.txt"
    assert mapping[("windows-directml", "Windows")] == "requirements-windows-directml.txt"


def test_apple_mps_probe_checks_coreml_on_apple_silicon() -> None:
    from mini_backend_tools import dependencies

    assert "CoreMLExecutionProvider" in dependencies._PROBE
    assert "DmlExecutionProvider" in dependencies._PROBE
    assert "WebGPUExecutionProvider" in dependencies._PROBE


def test_requirements_profiles_share_common_without_wget_or_dual_ort() -> None:
    from mini_backend_tools.requirements import ONNX_VARIANTS

    profile_files = [
        "requirements-windows-nvidia.txt",
        "requirements-linux-nvidia.txt",
        "requirements-linux-amd.txt",
        "requirements-linux-intel.txt",
        "requirements-windows-intel.txt",
        "requirements-windows-directml.txt",
    ]
    for filename in profile_files:
        base = RequirementSet()
        profile = RequirementSet()
        read_requirements(MINI_BACKEND_DIR / "requirements.txt", root=MINI_BACKEND_DIR, result=base)
        read_requirements(MINI_BACKEND_DIR / filename, root=MINI_BACKEND_DIR, result=profile)
        expected_onnx = next(item.name for item in profile.requirements if item.name in ONNX_VARIANTS)
        merged = effective_requirements(
            base,
            profile,
            selected="windows-directml" if expected_onnx == "onnxruntime-directml" else "nvidia-cuda",
            expected_onnx=expected_onnx,
        )
        names = [item.name for item in merged.requirements]
        assert "wget" not in names
        assert len(names) == len(set(names)), f"duplicate entries in {filename}: {names}"
        assert [n for n in names if n in ONNX_VARIANTS] == [expected_onnx]


def test_environment_validation() -> None:
    settings = load_settings({"MINI_BACKEND_ACCELERATION_PROFILE": " NVIDIA-CUDA "})
    assert settings.profile == "nvidia-cuda"
    assert settings.standalone_python is False

    standalone = load_settings({"KOMA_STANDALONE_PYTHON": "1"})
    assert standalone.standalone_python is True

    with pytest.raises(Exception):
        load_settings({"MINI_DEPS_OUTER_ATTEMPTS": "-1"})


def test_torch_wheel_index_policy_separates_legacy_and_linux_cpu() -> None:
    assert torch_index_url_for_profile("nvidia-cuda", platform_name="win32") == TORCH_CUDA_INDEX_URL
    assert torch_index_url_for_profile("nvidia-tensorrt", platform_name="win32") == TORCH_CUDA_INDEX_URL
    assert (
        torch_index_url_for_profile("nvidia-cuda-legacy", platform_name="win32")
        == TORCH_CUDA_LEGACY_INDEX_URL
    )
    assert torch_index_url_for_profile("cpu", platform_name="win32") is None
    assert torch_index_url_for_profile("cpu", platform_name="linux") == TORCH_CPU_INDEX_URL
    assert torch_index_url_for_profile("intel-openvino", platform_name="linux") == TORCH_CPU_INDEX_URL
    assert should_override_torch_wheel("cpu", platform_name="linux") is True
    assert should_override_torch_wheel("nvidia-cuda-legacy", platform_name="win32") is True
    assert should_override_torch_wheel("windows-directml", platform_name="win32") is False


def test_torch_cuda_13_policy_pins_wheels_and_covers_linux() -> None:
    assert TORCH_CUDA_INDEX_URL.endswith("/cu130")
    assert TORCH_CUDA_SPECS == ("torch==2.14.1", "torchvision==0.29.1")
    assert torch_cuda_install_specs("nvidia-cuda") == TORCH_CUDA_SPECS
    assert torch_cuda_install_specs("nvidia-cuda-legacy") == ("torch", "torchvision")
    assert torch_index_url_for_profile("nvidia-cuda", platform_name="linux") == TORCH_CUDA_INDEX_URL


def test_probe_accepts_single_source_torch_lib_and_logs_arch_list() -> None:
    from mini_backend_tools import dependencies

    assert '"cuda_runtime/bin/cudart64_*.dll"' not in dependencies._PROBE
    assert '"cudart64_*.dll"' in dependencies._PROBE
    assert "torch_lib" in dependencies._PROBE
    assert "TORCH_CUDA_ARCH_LIST=" in dependencies._PROBE
    assert 'assert "sm_120" in arch_list' in dependencies.TORCH_BUILD_SMOKE


@pytest.mark.skipif(sys.platform != "win32", reason="Windows DLL probe diagnostics")
def test_probe_reports_missing_dlls_and_accepts_torch_lib_layout(tmp_path: Path) -> None:
    import subprocess
    from mini_backend_tools import dependencies

    site = tmp_path / "site"
    ort_dir = site / "onnxruntime"
    (ort_dir / "capi").mkdir(parents=True)
    (ort_dir / "__init__.py").write_text(
        "class InferenceSession: pass\n"
        "def get_available_providers(): return ['CUDAExecutionProvider', 'CPUExecutionProvider']\n",
        encoding="utf-8",
    )
    (ort_dir / "capi" / "onnxruntime_providers_cuda.dll").write_bytes(b"dll")

    env = {"PYTHONPATH": str(site)}
    missing_proc = subprocess.run(
        [sys.executable, "-S", "-c", dependencies._PROBE, "nvidia-cuda"],
        env=env,
        capture_output=True,
        text=True,
    )
    assert missing_proc.returncode == 12
    assert "probe missing DLLs for nvidia-cuda:" in missing_proc.stderr
    assert "torch_import_error=" in missing_proc.stderr

    torch_dir = site / "torch"
    torch_lib = torch_dir / "lib"
    torch_lib.mkdir(parents=True)
    (torch_dir / "__init__.py").write_text(
        "class version:\n"
        "    cuda = '13.0'\n"
        "class cuda:\n"
        "    @staticmethod\n"
        "    def get_arch_list(): return ['sm_80', 'sm_120']\n",
        encoding="utf-8",
    )
    for dll in (
        "cudart64_13.dll",
        "cublas64_13.dll",
        "cublasLt64_13.dll",
        "cudnn64_9.dll",
        "cudnn_engines_precompiled64_9.dll",
        "cudnn_engines_runtime_compiled64_9.dll",
        "cudnn_graph64_9.dll",
        "cudnn_heuristic64_9.dll",
    ):
        (torch_lib / dll).write_bytes(b"dll")

    ok_proc = subprocess.run(
        [sys.executable, "-S", "-c", dependencies._PROBE, "nvidia-cuda"],
        env=env,
        capture_output=True,
        text=True,
    )
    assert ok_proc.returncode == 0, ok_proc.stderr
    assert "TORCH_CUDA_VERSION=13.0" in ok_proc.stdout
    assert "TORCH_CUDA_ARCH_LIST=sm_80,sm_120" in ok_proc.stdout


def test_nvidia_requirements_drop_duplicate_cudnn_wheels() -> None:
    text = (MINI_BACKEND_DIR / "requirements-windows-nvidia.txt").read_text(encoding="utf-8")
    assert "onnxruntime-gpu==1.32.0" in text
    assert "nvidia-cudnn-cu12" not in text
    assert "nvidia-cublas-cu12" not in text


def test_read_requirements_resolves_includes_and_rejects_urls(
    tmp_path: Path,
) -> None:
    (tmp_path / "base.txt").write_text(
        "fastapi==0.115.0\nnumpy>=2.0.0\n", encoding="utf-8"
    )
    (tmp_path / "profile.txt").write_text(
        "-r base.txt\nonnxruntime-gpu==1.22.0\n", encoding="utf-8"
    )

    result = RequirementSet()
    read_requirements(tmp_path / "profile.txt", root=tmp_path, result=result)

    names = {item.name for item in result.requirements}
    assert names == {"fastapi", "numpy", "onnxruntime-gpu"}

    (tmp_path / "bad.txt").write_text("-e git+https://x\n", encoding="utf-8")
    with pytest.raises(DependencyError):
        bad_result = RequirementSet()
        read_requirements(tmp_path / "bad.txt", root=tmp_path, result=bad_result)


def test_effective_requirements_filters_onnx_variants() -> None:
    def req(line: str) -> Requirement:
        return Requirement(line)

    base = RequirementSet(requirements=[req("torch>=2.5.0"), req("onnxruntime")])
    profile = RequirementSet(requirements=[req("onnxruntime-gpu==1.22.0")])

    effective = effective_requirements(
        base, profile, selected="nvidia-cuda", expected_onnx="onnxruntime-gpu"
    )
    names = {item.name for item in effective.requirements}
    # torch stays in the effective set: uv resolves it transitively into the
    # lock anyway (easyocr/transformers), and the authoritative handling is the
    # lock trim (torch_wheels.drop_torch_entries_from_lock) plus the CUDA wheel
    # install — not a filter at this layer.
    assert names == {"torch", "onnxruntime-gpu"}


def test_drop_torch_entries_from_lock_removes_whole_blocks() -> None:
    lock = (
        "# This file was autogenerated by uv via the following command:\n"
        "easyocr==1.7.2 \\\n"
        "    --hash=sha256:aa \\\n"
        "    # via -r requirements.in\n"
        "torch==2.15.0 \\\n"
        "    --hash=sha256:bb \\\n"
        "    --hash=sha256:bc \\\n"
        "    # via easyocr\n"
        "torchvision==0.29.2 \\\n"
        "    --hash=sha256:cc \\\n"
        "    # via easyocr\n"
        "fastapi==0.115.0 \\\n"
        "    --hash=sha256:dd \\\n"
        "    # via -r requirements.in\n"
    )

    trimmed = drop_torch_entries_from_lock(lock)

    assert "torch==2.15.0" not in trimmed
    assert "torchvision" not in trimmed
    assert "--hash=sha256:bb" not in trimmed, (
        "continuation lines of a dropped entry must go with it"
    )
    assert "--hash=sha256:bc" not in trimmed
    assert "easyocr==1.7.2" in trimmed
    assert "fastapi==0.115.0" in trimmed
    assert "--hash=sha256:dd" in trimmed, "other entries keep their hashes"


@pytest.mark.skipif(sys.platform != "win32", reason="legacy numpy rule is Windows-only")
def test_legacy_windows_profile_requires_explicit_numpy() -> None:
    def req(line: str) -> Requirement:
        return Requirement(line)

    base = RequirementSet(requirements=[req("numpy>=2.0.0"), req("onnxruntime")])
    without_numpy = RequirementSet(
        requirements=[req("onnxruntime-gpu==1.18.1")]
    )
    with pytest.raises(DependencyError):
        effective_requirements(
            base,
            without_numpy,
            selected="nvidia-cuda-legacy",
            expected_onnx="onnxruntime-gpu",
        )

    with_numpy = RequirementSet(
        requirements=[req("onnxruntime-gpu==1.18.1"), req("numpy<2")]
    )
    effective = effective_requirements(
        base,
        with_numpy,
        selected="nvidia-cuda-legacy",
        expected_onnx="onnxruntime-gpu",
    )
    numpy_versions = [
        str(item.specifier)
        for item in effective.requirements
        if item.name == "numpy"
    ]
    assert numpy_versions == ["<2"]


if __name__ == "__main__":
    import unittest

    unittest.main()
