"""ensure-mini-deps v2 contract: mini_backend_tools.

The v2 provisioner resolves the full requirement set before uninstalling
conflicting wheel families, installs from a hashed lock, and probes the
runtime in a fresh interpreter. These tests pin the pure-logic pieces
(requirements model in `requirements.py`, torch policy in `torch_wheels.py`).
"""

from __future__ import annotations

from collections.abc import Sequence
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


def _write_dist_info(site: Path, dist_name: str, version: str) -> None:
    folder = site / f"{dist_name.replace('-', '_')}-{version}.dist-info"
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "METADATA").write_text(
        f"Metadata-Version: 2.1\nName: {dist_name}\nVersion: {version}\n",
        encoding="utf-8",
    )


def _write_synthetic_site(
    site: Path,
    *,
    ort_dists: Sequence[tuple[str, str]],
    providers: Sequence[str],
    numpy_version: str = "2.1.0",
    torch_cuda: str | None = None,
    torch_arch_list: Sequence[str] | None = None,
    torch_config_show: str = "",
    include_torch: bool = True,
    include_openvino: bool = False,
    extra_dists: Sequence[tuple[str, str]] = (),
    dll_paths: Sequence[str] = (),
) -> None:
    site.mkdir(parents=True, exist_ok=True)
    for dist_name, version in [*ort_dists, ("numpy", numpy_version), *extra_dists]:
        _write_dist_info(site, dist_name, version)

    ort_dir = site / "onnxruntime"
    (ort_dir / "capi").mkdir(parents=True, exist_ok=True)
    (ort_dir / "__init__.py").write_text(
        f"__version__ = {ort_dists[0][1]!r}\n"
        "class InferenceSession: pass\n"
        f"def get_available_providers(): return {list(providers)!r}\n",
        encoding="utf-8",
    )
    (site / "numpy").mkdir(exist_ok=True)
    (site / "numpy" / "__init__.py").write_text(
        f"__version__ = {numpy_version!r}\n", encoding="utf-8"
    )
    (site / "fastapi").mkdir(exist_ok=True)
    (site / "fastapi" / "__init__.py").write_text("__version__ = '0.115.0'\n", encoding="utf-8")

    if include_openvino:
        (site / "openvino").mkdir(exist_ok=True)
        (site / "openvino" / "__init__.py").write_text(
            "__version__ = '2026.0.0'\n", encoding="utf-8"
        )

    if include_torch:
        torch_dir = site / "torch"
        (torch_dir / "lib").mkdir(parents=True, exist_ok=True)
        arch_list = [] if torch_arch_list is None else list(torch_arch_list)
        (torch_dir / "__init__.py").write_text(
            "class version:\n"
            f"    cuda = {torch_cuda!r}\n"
            "class cuda:\n"
            "    @staticmethod\n"
            f"    def get_arch_list(): return {arch_list!r}\n"
            "class __config__:\n"
            "    @staticmethod\n"
            f"    def show(): return {torch_config_show!r}\n"
            "class backends:\n"
            "    class mps:\n"
            "        @staticmethod\n"
            "        def is_built(): return True\n",
            encoding="utf-8",
        )

    for rel in dll_paths:
        target = site / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"dll")


@pytest.mark.skipif(sys.platform != "win32", reason="Windows DLL probe diagnostics")
def test_probe_reports_missing_dlls_and_accepts_torch_lib_layout(tmp_path: Path) -> None:
    import subprocess
    from mini_backend_tools import dependencies

    site = tmp_path / "site"
    _write_synthetic_site(
        site,
        ort_dists=[("onnxruntime-gpu", "1.32.0")],
        providers=["CUDAExecutionProvider", "CPUExecutionProvider"],
        include_torch=False,
        dll_paths=["onnxruntime/capi/onnxruntime_providers_cuda.dll"],
    )

    env = {"PYTHONPATH": str(site)}
    missing_proc = subprocess.run(
        [sys.executable, "-S", "-c", dependencies._PROBE, "nvidia-cuda"],
        env=env,
        capture_output=True,
        text=True,
    )
    assert missing_proc.returncode == 12
    assert "VALIDATION_LAYER=package" in missing_proc.stderr
    assert "VALIDATION_CODE=missing_profile_dlls" in missing_proc.stderr
    assert "probe missing DLLs for nvidia-cuda:" in missing_proc.stderr
    assert "torch_import_error=" in missing_proc.stderr

    _write_synthetic_site(
        site,
        ort_dists=[("onnxruntime-gpu", "1.32.0")],
        providers=["CUDAExecutionProvider", "CPUExecutionProvider"],
        torch_cuda="13.0",
        torch_arch_list=["sm_80", "sm_120"],
        include_torch=True,
        dll_paths=[
            "onnxruntime/capi/onnxruntime_providers_cuda.dll",
            "torch/lib/cudart64_13.dll",
            "torch/lib/cublas64_13.dll",
            "torch/lib/cublasLt64_13.dll",
            "torch/lib/cudnn64_9.dll",
            "torch/lib/cudnn_engines_precompiled64_9.dll",
            "torch/lib/cudnn_engines_runtime_compiled64_9.dll",
            "torch/lib/cudnn_graph64_9.dll",
            "torch/lib/cudnn_heuristic64_9.dll",
        ],
    )

    ok_proc = subprocess.run(
        [sys.executable, "-S", "-c", dependencies._PROBE, "nvidia-cuda"],
        env=env,
        capture_output=True,
        text=True,
    )
    assert ok_proc.returncode == 0, ok_proc.stderr
    assert "VALIDATION_LAYER=package" in ok_proc.stdout
    assert "PACKAGE_VALIDATED=true" in ok_proc.stdout
    assert "HARDWARE_VALIDATED=false" in ok_proc.stdout
    assert "HARDWARE_VALIDATION_STATUS=not_run" in ok_proc.stdout
    assert "TORCH_CUDA_VERSION=13.0" in ok_proc.stdout
    assert "TORCH_CUDA_ARCH_LIST=sm_80,sm_120" in ok_proc.stdout
    assert "TORCH_CUDA_SM120_STATUS=confirmed" in ok_proc.stdout


def test_package_validation_rejects_wrong_ep_competing_ort_and_invalid_profile(
    tmp_path: Path,
) -> None:
    import subprocess
    from mini_backend_tools import dependencies

    # 1. Invalid profile
    site_invalid = tmp_path / "invalid"
    _write_synthetic_site(
        site_invalid,
        ort_dists=[("onnxruntime", "1.24.0")],
        providers=["CPUExecutionProvider"],
    )
    bad_profile = subprocess.run(
        [sys.executable, "-S", "-c", dependencies._PROBE, "bogus-profile"],
        env={"PYTHONPATH": str(site_invalid)},
        capture_output=True,
        text=True,
    )
    assert bad_profile.returncode == 13
    assert "VALIDATION_CODE=invalid_profile" in bad_profile.stderr

    # 2. Competing ORT distributions
    site_competing = tmp_path / "competing"
    _write_synthetic_site(
        site_competing,
        ort_dists=[("onnxruntime", "1.24.0"), ("onnxruntime-gpu", "1.32.0")],
        providers=["CUDAExecutionProvider", "CPUExecutionProvider"],
    )
    competing = subprocess.run(
        [sys.executable, "-S", "-c", dependencies._PROBE, "cpu"],
        env={"PYTHONPATH": str(site_competing)},
        capture_output=True,
        text=True,
    )
    assert competing.returncode == 13
    assert "VALIDATION_CODE=competing_ort_distributions" in competing.stderr

    # 3. Wrong Execution Provider
    site_wrong_ep = tmp_path / "wrong-ep"
    _write_synthetic_site(
        site_wrong_ep,
        ort_dists=[("onnxruntime-directml", "1.24.4")],
        providers=["CPUExecutionProvider"],
    )
    wrong_ep = subprocess.run(
        [sys.executable, "-S", "-c", dependencies._PROBE, "windows-directml"],
        env={"PYTHONPATH": str(site_wrong_ep)},
        capture_output=True,
        text=True,
    )
    assert wrong_ep.returncode == 11
    assert "VALIDATION_CODE=missing_execution_provider" in wrong_ep.stderr


def test_package_validation_distinguishes_sm120_absent_from_signal_unavailable(
    tmp_path: Path,
) -> None:
    import subprocess
    from mini_backend_tools import dependencies

    cuda_dlls = (
        [
            "onnxruntime/capi/onnxruntime_providers_cuda.dll",
            "torch/lib/cudart64_13.dll",
            "torch/lib/cublas64_13.dll",
            "torch/lib/cublasLt64_13.dll",
            "torch/lib/cudnn64_9.dll",
            "torch/lib/cudnn_engines_precompiled64_9.dll",
            "torch/lib/cudnn_engines_runtime_compiled64_9.dll",
            "torch/lib/cudnn_graph64_9.dll",
            "torch/lib/cudnn_heuristic64_9.dll",
        ]
        if sys.platform == "win32"
        else []
    )

    # Proven absent: get_arch_list returns non-empty list without sm_120
    site_absent = tmp_path / "sm120-absent"
    _write_synthetic_site(
        site_absent,
        ort_dists=[("onnxruntime-gpu", "1.32.0")],
        providers=["CUDAExecutionProvider", "CPUExecutionProvider"],
        torch_cuda="13.0",
        torch_arch_list=["sm_80", "sm_90"],
        dll_paths=cuda_dlls,
    )
    absent_proc = subprocess.run(
        [sys.executable, "-S", "-c", dependencies._PROBE, "nvidia-cuda"],
        env={"PYTHONPATH": str(site_absent)},
        capture_output=True,
        text=True,
    )
    assert absent_proc.returncode == 15
    assert "VALIDATION_CODE=torch_cuda_sm120_absent" in absent_proc.stderr

    # Signal unavailable: headless runner with empty get_arch_list and no build config
    site_unavail = tmp_path / "sm120-unavail"
    _write_synthetic_site(
        site_unavail,
        ort_dists=[("onnxruntime-gpu", "1.32.0")],
        providers=["CUDAExecutionProvider", "CPUExecutionProvider"],
        torch_cuda="13.0",
        torch_arch_list=[],
        torch_config_show="",
        dll_paths=cuda_dlls,
    )
    unavail_proc = subprocess.run(
        [sys.executable, "-S", "-c", dependencies._PROBE, "nvidia-cuda"],
        env={"PYTHONPATH": str(site_unavail)},
        capture_output=True,
        text=True,
    )
    assert unavail_proc.returncode == 16
    assert "VALIDATION_CODE=torch_cuda_sm120_signal_unavailable" in unavail_proc.stderr

    # Fallback evidence from torch.__config__.show() when get_arch_list() is empty
    site_cfg = tmp_path / "sm120-cfg"
    _write_synthetic_site(
        site_cfg,
        ort_dists=[("onnxruntime-gpu", "1.32.0")],
        providers=["CUDAExecutionProvider", "CPUExecutionProvider"],
        torch_cuda="13.0",
        torch_arch_list=[],
        torch_config_show="PyTorch built with: TORCH_CUDA_ARCH_LIST=8.0;9.0;12.0+PTX\n",
        dll_paths=cuda_dlls,
    )
    cfg_proc = subprocess.run(
        [sys.executable, "-S", "-c", dependencies._PROBE, "nvidia-cuda"],
        env={"PYTHONPATH": str(site_cfg)},
        capture_output=True,
        text=True,
    )
    assert cfg_proc.returncode == 0, cfg_proc.stderr
    assert "TORCH_CUDA_SM120_STATUS=confirmed_from_build_config" in cfg_proc.stdout
    assert "HARDWARE_VALIDATED=false" in cfg_proc.stdout


def test_package_validation_enforces_legacy_stack_and_rejects_modern_stack(
    tmp_path: Path,
) -> None:
    import subprocess
    from mini_backend_tools import dependencies

    legacy_dlls = (
        [
            "onnxruntime/capi/onnxruntime_providers_cuda.dll",
            "nvidia/cuda_runtime/bin/cudart64_110.dll",
            "nvidia/cublas/bin/cublas64_11.dll",
            "nvidia/cublas/bin/cublasLt64_11.dll",
            "nvidia/cudnn/bin/cudnn64_8.dll",
        ]
        if sys.platform == "win32"
        else []
    )

    # Modern stack (ORT 1.32 + NumPy 2 + CUDA 13) must FAIL for nvidia-cuda-legacy
    site_modern = tmp_path / "legacy-modern"
    _write_synthetic_site(
        site_modern,
        ort_dists=[("onnxruntime-gpu", "1.32.0")],
        providers=["CUDAExecutionProvider", "CPUExecutionProvider"],
        numpy_version="2.1.0",
        torch_cuda="13.0",
        dll_paths=legacy_dlls,
    )
    modern_proc = subprocess.run(
        [sys.executable, "-S", "-c", dependencies._PROBE, "nvidia-cuda-legacy"],
        env={"PYTHONPATH": str(site_modern)},
        capture_output=True,
        text=True,
    )
    assert modern_proc.returncode == 14
    assert "VALIDATION_CODE=legacy_modern_stack_mismatch" in modern_proc.stderr

    # Valid legacy stack (ORT 1.18.1 + NumPy 1.26.4 + CUDA 11.8 + cuDNN 8) passes package-only
    site_ok = tmp_path / "legacy-ok"
    _write_synthetic_site(
        site_ok,
        ort_dists=[("onnxruntime-gpu", "1.18.1")],
        providers=["CUDAExecutionProvider", "CPUExecutionProvider"],
        numpy_version="1.26.4",
        torch_cuda="11.8",
        extra_dists=[("nvidia-cudnn-cu11", "8.9.5.29")],
        dll_paths=legacy_dlls,
    )
    ok_proc = subprocess.run(
        [sys.executable, "-S", "-c", dependencies._PROBE, "nvidia-cuda-legacy"],
        env={"PYTHONPATH": str(site_ok)},
        capture_output=True,
        text=True,
    )
    assert ok_proc.returncode == 0, ok_proc.stderr
    assert "VALIDATION_LAYER=package" in ok_proc.stdout
    assert "PACKAGE_VALIDATED=true" in ok_proc.stdout
    assert "HARDWARE_VALIDATED=false" in ok_proc.stdout
    assert "TORCH_CUDA_VERSION=11.8" in ok_proc.stdout
    assert "NUMPY_VERSION=1.26.4" in ok_proc.stdout


def test_package_validation_rejects_cuda_torch_in_cpu_and_runs_real_cli(
    tmp_path: Path,
) -> None:
    import subprocess
    from mini_backend_tools import dependencies

    site_bad_cpu = tmp_path / "cpu-with-cuda"
    _write_synthetic_site(
        site_bad_cpu,
        ort_dists=[("onnxruntime", "1.24.0")],
        providers=["CPUExecutionProvider"],
        torch_cuda="13.0",
    )
    bad_cpu = subprocess.run(
        [sys.executable, "-S", "-c", dependencies._PROBE, "cpu"],
        env={"PYTHONPATH": str(site_bad_cpu)},
        capture_output=True,
        text=True,
    )
    assert bad_cpu.returncode == 14
    assert "VALIDATION_CODE=unexpected_cuda_torch" in bad_cpu.stderr

    site_good_cpu = tmp_path / "cpu-ok"
    _write_synthetic_site(
        site_good_cpu,
        ort_dists=[("onnxruntime", "1.24.0")],
        providers=["CPUExecutionProvider"],
        torch_cuda=None,
    )
    good_cpu = subprocess.run(
        [sys.executable, "-S", "-c", dependencies._PROBE, "cpu"],
        env={"PYTHONPATH": str(site_good_cpu)},
        capture_output=True,
        text=True,
    )
    assert good_cpu.returncode == 0, good_cpu.stderr
    assert "PACKAGE_VALIDATED=true" in good_cpu.stdout
    assert "HARDWARE_VALIDATED=false" in good_cpu.stdout


def test_package_validation_auto_profile_resolves_installed_ort_without_exit_13(
    tmp_path: Path,
) -> None:
    import subprocess
    from mini_backend_tools import dependencies

    site_auto_cpu = tmp_path / "auto-cpu"
    _write_synthetic_site(
        site_auto_cpu,
        ort_dists=[("onnxruntime", "1.24.0")],
        providers=["CPUExecutionProvider"],
    )
    auto_cpu = subprocess.run(
        [sys.executable, "-S", "-c", dependencies._PROBE, "auto"],
        env={"PYTHONPATH": str(site_auto_cpu)},
        capture_output=True,
        text=True,
    )
    assert auto_cpu.returncode == 0, auto_cpu.stderr
    assert "VALIDATION_LAYER=package" in auto_cpu.stdout
    assert "VALIDATION_PROFILE=auto" in auto_cpu.stdout
    assert "ORT_DISTRIBUTION=onnxruntime" in auto_cpu.stdout
    assert "PACKAGE_VALIDATED=true" in auto_cpu.stdout
    assert "HARDWARE_VALIDATED=false" in auto_cpu.stdout

    site_auto_gpu = tmp_path / "auto-gpu"
    _write_synthetic_site(
        site_auto_gpu,
        ort_dists=[("onnxruntime-gpu", "1.32.0")],
        providers=["CUDAExecutionProvider", "CPUExecutionProvider"],
    )
    auto_gpu = subprocess.run(
        [sys.executable, "-S", "-c", dependencies._PROBE, "auto"],
        env={"PYTHONPATH": str(site_auto_gpu)},
        capture_output=True,
        text=True,
    )
    assert auto_gpu.returncode == 0, auto_gpu.stderr
    assert "ORT_DISTRIBUTION=onnxruntime-gpu" in auto_gpu.stdout

    site_auto_competing = tmp_path / "auto-competing"
    _write_synthetic_site(
        site_auto_competing,
        ort_dists=[("onnxruntime", "1.24.0"), ("onnxruntime-gpu", "1.32.0")],
        providers=["CUDAExecutionProvider", "CPUExecutionProvider"],
    )
    auto_competing = subprocess.run(
        [sys.executable, "-S", "-c", dependencies._PROBE, "auto"],
        env={"PYTHONPATH": str(site_auto_competing)},
        capture_output=True,
        text=True,
    )
    assert auto_competing.returncode == 13
    assert "VALIDATION_CODE=competing_ort_distributions" in auto_competing.stderr


def test_package_validation_empty_torch_config_arch_list_returns_16_not_15(
    tmp_path: Path,
) -> None:
    import subprocess
    from mini_backend_tools import dependencies

    cuda_dlls = (
        [
            "onnxruntime/capi/onnxruntime_providers_cuda.dll",
            "torch/lib/cudart64_13.dll",
            "torch/lib/cublas64_13.dll",
            "torch/lib/cublasLt64_13.dll",
            "torch/lib/cudnn64_9.dll",
            "torch/lib/cudnn_engines_precompiled64_9.dll",
            "torch/lib/cudnn_engines_runtime_compiled64_9.dll",
            "torch/lib/cudnn_graph64_9.dll",
            "torch/lib/cudnn_heuristic64_9.dll",
        ]
        if sys.platform == "win32"
        else []
    )

    # Empty TORCH_CUDA_ARCH_LIST= must return 16 (signal unavailable), NOT 15 (proven absent)
    site_empty_cfg = tmp_path / "sm120-empty-cfg"
    _write_synthetic_site(
        site_empty_cfg,
        ort_dists=[("onnxruntime-gpu", "1.32.0")],
        providers=["CUDAExecutionProvider", "CPUExecutionProvider"],
        torch_cuda="13.0",
        torch_arch_list=[],
        torch_config_show="PyTorch built with:\n  TORCH_CUDA_ARCH_LIST=\n",
        dll_paths=cuda_dlls,
    )
    empty_proc = subprocess.run(
        [sys.executable, "-S", "-c", dependencies._PROBE, "nvidia-cuda"],
        env={"PYTHONPATH": str(site_empty_cfg)},
        capture_output=True,
        text=True,
    )
    assert empty_proc.returncode == 16
    assert "VALIDATION_CODE=torch_cuda_sm120_signal_unavailable" in empty_proc.stderr

    # Empty TORCH_CUDA_ARCH_LIST followed by another field on the same line must still return 16
    site_empty_same_line = tmp_path / "sm120-empty-same-line"
    _write_synthetic_site(
        site_empty_same_line,
        ort_dists=[("onnxruntime-gpu", "1.32.0")],
        providers=["CUDAExecutionProvider", "CPUExecutionProvider"],
        torch_cuda="13.0",
        torch_arch_list=[],
        torch_config_show="PyTorch built with: TORCH_CUDA_ARCH_LIST=, CUDA_VERSION=13.0\n",
        dll_paths=cuda_dlls,
    )
    same_line_proc = subprocess.run(
        [sys.executable, "-S", "-c", dependencies._PROBE, "nvidia-cuda"],
        env={"PYTHONPATH": str(site_empty_same_line)},
        capture_output=True,
        text=True,
    )
    assert same_line_proc.returncode == 16
    assert "VALIDATION_CODE=torch_cuda_sm120_signal_unavailable" in same_line_proc.stderr

    # Readable non-empty TORCH_CUDA_ARCH_LIST without 12.0 proves absence => 15
    site_absent_cfg = tmp_path / "sm120-absent-cfg"
    _write_synthetic_site(
        site_absent_cfg,
        ort_dists=[("onnxruntime-gpu", "1.32.0")],
        providers=["CUDAExecutionProvider", "CPUExecutionProvider"],
        torch_cuda="13.0",
        torch_arch_list=[],
        torch_config_show="PyTorch built with:\n  TORCH_CUDA_ARCH_LIST=8.0;9.0\n",
        dll_paths=cuda_dlls,
    )
    absent_proc = subprocess.run(
        [sys.executable, "-S", "-c", dependencies._PROBE, "nvidia-cuda"],
        env={"PYTHONPATH": str(site_absent_cfg)},
        capture_output=True,
        text=True,
    )
    assert absent_proc.returncode == 15
    assert "VALIDATION_CODE=torch_cuda_sm120_absent" in absent_proc.stderr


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
