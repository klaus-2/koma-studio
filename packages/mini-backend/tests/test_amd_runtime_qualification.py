"""AMD Linux runtime qualification harness and go/no-go contract tests (Item 13).

This suite is intentionally split into two layers:
1. Offline contract and CPU negative-control tests (always run in the default suite;
   require no GPU and perform zero network/wheel downloads).
2. Physical AMD Linux x64 integration qualification tests (marked with
   ``@pytest.mark.integration`` and skipped automatically unless executed on a
   Linux x86_64 host with ``KOMA_AMD_QUALIFICATION=1`` and ``/dev/kfd`` access).

A skipped physical test NEVER qualifies AMD Linux for automatic distribution.
"""

from __future__ import annotations

from dataclasses import dataclass, replace
import json
import os
from pathlib import Path
import platform
import re
import subprocess
import sys
from typing import Any
from unittest.mock import patch

import pytest

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = MINI_BACKEND_DIR.parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

import core.device as device_mod
import core.gpu_probe as gpu_probe
from core.device_providers import ALLOWED_FALLBACK_REASONS
from core.device_vram import TorchCandidateSelection
from mini_backend_tools.requirements import (
    DependencyError,
    RequirementSet,
    read_requirements,
)

AMD_QUALIFICATION_ENV = "KOMA_AMD_QUALIFICATION"
AMD_RELOCATED_ENGINE_ENV = "KOMA_AMD_RELOCATED_ENGINE_DIR"
AMD_TWO_PAGE_EVIDENCE_ENV = "KOMA_AMD_TWO_PAGE_EVIDENCE_JSON"
SUPPORTED_AMD_ONNX_PROVIDERS = frozenset(
    {"MIGraphXExecutionProvider", "ROCMExecutionProvider"}
)
REQUIRED_PIPELINE_STAGES: tuple[str, ...] = ("detect", "ocr", "segment", "clean")
VALID_AMD_STAGE_PROVIDER_STATUSES = frozenset({"matched", "degraded_gpu"})
_SHA256_HEX_RE = re.compile(r"^[0-9a-fA-F]{64}$")


@dataclass(frozen=True, slots=True)
class AmdQualificationEvidence:
    """Factual evidence collected during a Linux x64 AMD qualification run."""

    os_name: str
    arch: str
    python_version: str
    gpu_family: str  # "radeon", "instinct", "unknown"
    gfx_target: str | None
    kfd_accessible: bool
    torch_hip_version: str | None
    torch_hip_tensor_ok: bool
    onnx_ep_name: str | None
    onnx_conv_assigned_to_amd_ep: bool
    relocated_two_page_ok: bool
    isolated_from_global_venv: bool
    pip_check_ok: bool
    plugin_registration_required: bool = False


def evaluate_amd_qualification(
    evidence: AmdQualificationEvidence,
) -> tuple[bool, tuple[str, ...]]:
    """Return ``(qualified_for_radeon_auto, blocking_reasons)``.

    Enforces the Item 13 go/no-go gate:
    - Linux x86_64 + Python 3.12 + accessible ``/dev/kfd``.
    - Radeon hardware with explicit ``gfx`` target (Instinct alone never qualifies Radeon).
    - Synchronized Torch HIP tensor check AND ONNX Conv2D executed on an AMD EP.
      If only Torch HIP works, automatic distribution remains blocked.
    - Relocated engine two-page smoke without global venv leakage + clean ``pip check``.
    """
    blockers: list[str] = []

    if evidence.os_name.lower() != "linux" or evidence.arch.lower() not in {
        "x86_64",
        "amd64",
    }:
        blockers.append("host_not_linux_x64")

    if not evidence.python_version.startswith("3.12."):
        blockers.append("python_version_not_3_12")

    if not evidence.kfd_accessible:
        blockers.append("kfd_inaccessible")

    if evidence.gpu_family.lower() != "radeon":
        blockers.append("non_radeon_hardware_cannot_enable_radeon")

    if not evidence.gfx_target or not evidence.gfx_target.strip().lower().startswith("gfx"):
        blockers.append("missing_gfx_target")

    torch_ok = bool(evidence.torch_hip_version and evidence.torch_hip_tensor_ok)
    onnx_ok = bool(
        evidence.onnx_ep_name in SUPPORTED_AMD_ONNX_PROVIDERS
        and evidence.onnx_conv_assigned_to_amd_ep
    )

    if not torch_ok:
        blockers.append("torch_hip_not_verified")

    if not onnx_ok:
        if torch_ok:
            blockers.append("partial_hip_only_blocks_auto_distribution")
        else:
            blockers.append("onnx_amd_ep_not_verified")

    if not evidence.relocated_two_page_ok:
        blockers.append("relocated_two_page_smoke_missing")

    if not evidence.isolated_from_global_venv:
        blockers.append("global_venv_leakage_detected")

    if not evidence.pip_check_ok:
        blockers.append("pip_check_failed")

    return len(blockers) == 0, tuple(blockers)


def _is_linux_x64() -> bool:
    return sys.platform.startswith("linux") and platform.machine().lower() in {
        "x86_64",
        "amd64",
    }


def _kfd_is_accessible() -> bool:
    kfd = Path("/dev/kfd")
    return kfd.exists() and os.access(kfd, os.R_OK | os.W_OK)


def _require_physical_amd_linux_env() -> None:
    if not _is_linux_x64():
        pytest.skip(
            f"Physical AMD Linux qualification requires Linux x86_64 "
            f"(current host: {sys.platform}/{platform.machine()})."
        )
    if os.environ.get(AMD_QUALIFICATION_ENV, "").strip() != "1":
        pytest.skip(
            f"Set {AMD_QUALIFICATION_ENV}=1 on a disposable AMD Radeon Linux x64 host "
            "to run physical qualification."
        )
    if not _kfd_is_accessible():
        pytest.skip(
            "/dev/kfd is absent or lacks read/write permissions (check amdgpu driver "
            "and render/video group membership)."
        )


def _try_register_migraphx_plugin(ort_module: Any) -> tuple[bool, list[str]]:
    """Register ``onnxruntime_ep_migraphx`` plugin when installed (ORT 1.24+ ABI)."""
    try:
        import onnxruntime_ep_migraphx as migraphx_plugin  # type: ignore[import-not-found]
    except ImportError:
        return False, []

    register_fn = getattr(ort_module, "register_execution_provider_library", None)
    if not callable(register_fn):
        return False, []

    names = list(migraphx_plugin.get_ep_names())
    paths = list(migraphx_plugin.get_library_paths())
    registered: list[str] = []
    for name, lib_path in zip(names, paths, strict=False):
        register_fn(name, lib_path)
        registered.append(str(name))
    return True, registered


def _select_amd_ep(available_providers: list[str]) -> str | None:
    """Prefer supported MIGraphX EP over legacy ROCm EP."""
    if "MIGraphXExecutionProvider" in available_providers:
        return "MIGraphXExecutionProvider"
    if "ROCMExecutionProvider" in available_providers:
        return "ROCMExecutionProvider"
    return None


def _classify_amd_gpu_family(device_name: str) -> str:
    lowered = device_name.lower()
    if "instinct" in lowered or "mi100" in lowered or "mi210" in lowered or "mi250" in lowered or "mi300" in lowered:
        return "instinct"
    if "radeon" in lowered or "rx " in lowered:
        return "radeon"
    return "unknown"


def _is_path_within(candidate: object, root: Path) -> bool:
    if not isinstance(candidate, (str, Path)) or not str(candidate).strip():
        return False
    try:
        resolved = Path(candidate).resolve()
    except (OSError, ValueError):
        return False
    return resolved == root or resolved.is_relative_to(root)


def validate_relocated_runtime_isolation(
    payload: dict[str, Any],
    relocated_dir: Path,
) -> tuple[bool, tuple[str, ...]]:
    """Verify relocated interpreter prefix, executable, site-packages, torch, and ORT origins."""
    root = relocated_dir.resolve()
    blockers: list[str] = []

    if not _is_path_within(payload.get("prefix"), root):
        blockers.append("prefix_outside_relocated_dir")

    if not _is_path_within(payload.get("executable"), root):
        blockers.append("executable_outside_relocated_dir")

    site_entries = payload.get("site")
    if not isinstance(site_entries, list) or not site_entries:
        blockers.append("site_packages_missing")
    elif not all(_is_path_within(entry, root) for entry in site_entries):
        blockers.append("site_packages_outside_relocated_dir")

    if not _is_path_within(payload.get("torch_file"), root):
        blockers.append("torch_origin_outside_relocated_dir")

    if not _is_path_within(payload.get("onnxruntime_file"), root):
        blockers.append("onnxruntime_origin_outside_relocated_dir")

    return len(blockers) == 0, tuple(blockers)


def validate_two_page_smoke_evidence(
    evidence: dict[str, Any],
    relocated_dir: Path,
) -> tuple[bool, tuple[str, ...]]:
    """Require structured 2-page BatchOrchestrator execution and effective AMD acceleration."""
    blockers: list[str] = []

    if str(evidence.get("pipeline_source", "")).strip() != "batch_orchestrator":
        blockers.append("missing_real_pipeline_source")

    if not str(evidence.get("batch_id", "") or "").strip():
        blockers.append("missing_pipeline_batch_id")

    if str(evidence.get("relocated_dir", "")).strip() != str(relocated_dir.resolve()):
        blockers.append("relocated_dir_mismatch")

    if evidence.get("global_venv_used") is not False:
        blockers.append("global_venv_used_flag_not_false")

    if str(evidence.get("gpu_family", "")).strip().lower() != "radeon":
        blockers.append("non_radeon_smoke_evidence")

    gfx_target = str(evidence.get("gfx_target", "")).strip().lower()
    if not gfx_target.startswith("gfx"):
        blockers.append("missing_smoke_gfx_target")

    pages = evidence.get("pages")
    pages_completed = evidence.get("pages_completed")
    if (
        not isinstance(pages, list)
        or len(pages) < 2
        or not isinstance(pages_completed, int)
        or pages_completed < 2
        or pages_completed != len(pages)
    ):
        blockers.append("insufficient_pages_evidence")
        return False, tuple(dict.fromkeys(blockers))

    seen_page_hashes: set[str] = set()
    for page in pages:
        if not isinstance(page, dict) or page.get("status") != "ok":
            blockers.append("page_status_not_ok")
            continue

        input_file = str(page.get("input_file", "") or "").strip()
        input_sha256 = str(page.get("input_sha256", "") or "").strip()
        if not input_file:
            blockers.append("page_missing_real_input_evidence")
        if not _SHA256_HEX_RE.fullmatch(input_sha256):
            blockers.append("page_invalid_input_sha256")
            if not input_sha256:
                blockers.append("page_missing_real_input_evidence")
        else:
            normalized_hash = input_sha256.lower()
            if normalized_hash in seen_page_hashes:
                blockers.append("duplicate_page_input_sha256")
            seen_page_hashes.add(normalized_hash)

        cleaned_bytes = page.get("cleaned_output_bytes")
        if not isinstance(cleaned_bytes, int) or cleaned_bytes <= 0:
            blockers.append("page_missing_cleaned_output")

        page_errors = page.get("errors")
        if isinstance(page_errors, list) and page_errors:
            blockers.append("page_reported_pipeline_errors")

        skipped_stages = page.get("completed_without_work")
        if isinstance(skipped_stages, list) and any(
            stage in REQUIRED_PIPELINE_STAGES for stage in skipped_stages
        ):
            blockers.append("page_skipped_required_stage")

        device_name = str(page.get("device_name", "") or "")
        if _classify_amd_gpu_family(device_name) != "radeon":
            blockers.append("page_device_not_radeon")

        amd_ep = str(page.get("amd_onnx_ep", "") or "")
        torch_device = str(page.get("torch_device", "") or "")
        if amd_ep not in SUPPORTED_AMD_ONNX_PROVIDERS:
            blockers.append("page_missing_amd_onnx_acceleration")
        if not torch_device.startswith("cuda:"):
            blockers.append("page_missing_hip_torch_device")

        stages = page.get("stages")
        if not isinstance(stages, dict):
            blockers.append("page_stages_missing")
            continue

        for stage_name in REQUIRED_PIPELINE_STAGES:
            stage = stages.get(stage_name)
            if not isinstance(stage, dict) or stage.get("status") != "ok":
                blockers.append(f"stage_missing_or_failed:{stage_name}")
                continue
            if not str(stage.get("device", "") or "").strip():
                blockers.append(f"stage_missing_device:{stage_name}")
            elapsed = stage.get("elapsed_seconds")
            if not isinstance(elapsed, (int, float)) or elapsed <= 0:
                blockers.append(f"stage_missing_timing:{stage_name}")
            active_providers = stage.get("active_providers")
            if not isinstance(active_providers, list) or not active_providers:
                blockers.append(f"stage_missing_active_providers:{stage_name}")
                continue
            provider_status = str(stage.get("provider_status", "") or "").strip().lower()
            has_amd_ep = any(str(p) in SUPPORTED_AMD_ONNX_PROVIDERS for p in active_providers)
            if not has_amd_ep or provider_status in {"fallback_to_cpu", "cpu_fallback"}:
                blockers.append(f"stage_not_accelerated_on_amd:{stage_name}")
                blockers.append("page_missing_amd_onnx_acceleration")
                continue
            if provider_status not in VALID_AMD_STAGE_PROVIDER_STATUSES:
                blockers.append(f"stage_missing_or_invalid_provider_status:{stage_name}")

    # Deduplicate blockers while preserving order.
    unique_blockers = tuple(dict.fromkeys(blockers))
    return len(unique_blockers) == 0, unique_blockers


# ---------------------------------------------------------------------------
# Group A: Go/No-Go Qualification Contract & CPU Negative Controls (offline)
# ---------------------------------------------------------------------------


def _passing_radeon_evidence() -> AmdQualificationEvidence:
    return AmdQualificationEvidence(
        os_name="linux",
        arch="x86_64",
        python_version="3.12.10",
        gpu_family="radeon",
        gfx_target="gfx1100",
        kfd_accessible=True,
        torch_hip_version="6.4.43484",
        torch_hip_tensor_ok=True,
        onnx_ep_name="MIGraphXExecutionProvider",
        onnx_conv_assigned_to_amd_ep=True,
        relocated_two_page_ok=True,
        isolated_from_global_venv=True,
        pip_check_ok=True,
        plugin_registration_required=True,
    )


def test_qualification_gate_passes_only_with_complete_radeon_evidence() -> None:
    ok, blockers = evaluate_amd_qualification(_passing_radeon_evidence())
    assert ok is True
    assert blockers == ()


def test_instinct_hardware_alone_never_enables_radeon() -> None:
    instinct = replace(_passing_radeon_evidence(), gpu_family="instinct", gfx_target="gfx942")
    ok, blockers = evaluate_amd_qualification(instinct)
    assert ok is False
    assert "non_radeon_hardware_cannot_enable_radeon" in blockers


def test_hip_only_without_onnx_amd_ep_blocks_automatic_distribution() -> None:
    hip_only = replace(
        _passing_radeon_evidence(),
        onnx_ep_name="CPUExecutionProvider",
        onnx_conv_assigned_to_amd_ep=False,
    )
    ok, blockers = evaluate_amd_qualification(hip_only)
    assert ok is False
    assert "partial_hip_only_blocks_auto_distribution" in blockers


def test_missing_relocation_or_global_venv_leakage_blocks_qualification() -> None:
    leaked = replace(
        _passing_radeon_evidence(),
        relocated_two_page_ok=False,
        isolated_from_global_venv=False,
        kfd_accessible=False,
        pip_check_ok=False,
    )
    ok, blockers = evaluate_amd_qualification(leaked)
    assert ok is False
    assert "relocated_two_page_smoke_missing" in blockers
    assert "global_venv_leakage_detected" in blockers
    assert "kfd_inaccessible" in blockers
    assert "pip_check_failed" in blockers


def test_non_linux_host_cannot_qualify_amd_linux_profile() -> None:
    win_host = replace(_passing_radeon_evidence(), os_name="win32")
    ok, blockers = evaluate_amd_qualification(win_host)
    assert ok is False
    assert "host_not_linux_x64" in blockers


def test_negative_control_amd_profile_without_gpu_access_falls_back_to_explained_cpu(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Host without AMD GPU/EP/HIP access must resolve to explained CPU, never false GPU."""
    monkeypatch.setenv("MINI_BACKEND_ACCELERATION_PROFILE", "amd-rocm")
    device_mod.reset_device_runtime_cache()
    try:
        with (
            patch.dict(sys.modules, {"torch": None}),
            patch.object(device_mod, "_get_onnx_available_providers", return_value=["CPUExecutionProvider"]),
            patch.object(
                device_mod,
                "_detect_torch_device",
                return_value=TorchCandidateSelection(winner=None),
            ),
        ):
            info = device_mod.get_device_info()
            assert info.has_gpu is False
            assert info.active_profile == "cpu"
            assert info.onnx_provider == "CPUExecutionProvider"
            assert info.fallback_reason is not None
            assert info.fallback_reason in ALLOWED_FALLBACK_REASONS
    finally:
        device_mod.reset_device_runtime_cache()


def test_negative_control_amd_gpu_probe_rejects_cpu_only_runtime(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """GPU probe for amd-rocm must fail (never report verified) when only CPU is available."""
    monkeypatch.setenv("MINI_BACKEND_ACCELERATION_PROFILE", "amd-rocm")
    device_mod.reset_device_runtime_cache()
    try:
        with (
            patch.dict(sys.modules, {"torch": None}),
            patch.object(device_mod, "_get_onnx_available_providers", return_value=["CPUExecutionProvider"]),
            patch.object(
                device_mod,
                "_detect_torch_device",
                return_value=TorchCandidateSelection(winner=None),
            ),
        ):
            exit_code = gpu_probe.run_gpu_probe_worker("amd-rocm")
            captured = capsys.readouterr().out.strip()
            payload = json.loads(captured.splitlines()[-1])
            assert exit_code != 0
            assert payload["schema"] == gpu_probe.PROBE_PAYLOAD_SCHEMA
            assert payload["profile"] == "amd-rocm"
            assert payload["onnx_ok"] is False
            assert payload["torch_ok"] is False
            assert payload["onnx_provider"] != "CPUExecutionProvider"
    finally:
        device_mod.reset_device_runtime_cache()


def test_requirements_linux_amd_stays_dev_only_and_parser_rejects_unpinned_direct_urls(
    tmp_path: Path,
) -> None:
    """Pre-qualification guard: matrix is unchanged and requirements parser blocks direct URLs."""
    amd_req = MINI_BACKEND_DIR / "requirements-linux-amd.txt"
    parsed = RequirementSet()
    read_requirements(amd_req, root=MINI_BACKEND_DIR, result=parsed)
    names = {req.name.lower() for req in parsed.requirements}
    assert "onnxruntime-rocm" in names

    # Direct wheel URLs (as commonly documented for AMD repo.radeon.com / rocm.frameworks.amd.com)
    # and --extra-index-url are intentionally rejected by the current parser until Item 14 designs
    # an explicit lock workflow.
    direct_url_req = tmp_path / "amd-direct.txt"
    direct_url_req.write_text(
        "onnxruntime-migraphx @ https://rocm.frameworks.amd.com/whl-multi-arch/onnxruntime-migraphx/test.whl\n",
        encoding="utf-8",
    )
    with pytest.raises(DependencyError, match="Direct URL"):
        read_requirements(direct_url_req, root=tmp_path, result=RequirementSet())

    extra_index_req = tmp_path / "amd-extra-index.txt"
    extra_index_req.write_text(
        "--extra-index-url https://stable.repo.amd.com/rocm/onnxruntime/whl-next/\n"
        "onnxruntime-ep-migraphx==1.0.0\n",
        encoding="utf-8",
    )
    with pytest.raises(DependencyError, match="Unsupported requirement-file directive"):
        read_requirements(extra_index_req, root=tmp_path, result=RequirementSet())

    # Confirm build-engine-base.mjs has NOT published amd-rocm in Linux defaults yet.
    builder_src = (REPO_ROOT / "scripts" / "release" / "build-engine-base.mjs").read_text(
        encoding="utf-8"
    )
    assert 'linux: ["cpu", "intel-openvino", "nvidia-cuda"]' in builder_src


def test_relocated_isolation_rejects_global_site_packages_or_torch_ort_origin(
    tmp_path: Path,
) -> None:
    """Matching sys.prefix alone is insufficient if site-packages, torch, or ort leak globally."""
    relocated_dir = (tmp_path / "koma-amd-engine-moved").resolve()
    global_venv = (tmp_path / "global-venv").resolve()

    clean_payload: dict[str, Any] = {
        "prefix": str(relocated_dir),
        "executable": str(relocated_dir / "bin" / "python3.12"),
        "site": [str(relocated_dir / "lib" / "python3.12" / "site-packages")],
        "torch_file": str(
            relocated_dir / "lib" / "python3.12" / "site-packages" / "torch" / "__init__.py"
        ),
        "onnxruntime_file": str(
            relocated_dir / "lib" / "python3.12" / "site-packages" / "onnxruntime" / "__init__.py"
        ),
    }
    ok, blockers = validate_relocated_runtime_isolation(clean_payload, relocated_dir)
    assert ok is True
    assert blockers == ()

    leaked_site = {
        **clean_payload,
        "site": [
            str(relocated_dir / "lib" / "python3.12" / "site-packages"),
            str(global_venv / "lib" / "python3.12" / "site-packages"),
        ],
    }
    ok_site, blockers_site = validate_relocated_runtime_isolation(leaked_site, relocated_dir)
    assert ok_site is False
    assert "site_packages_outside_relocated_dir" in blockers_site

    leaked_torch = {
        **clean_payload,
        "torch_file": str(global_venv / "lib" / "python3.12" / "site-packages" / "torch" / "__init__.py"),
    }
    ok_torch, blockers_torch = validate_relocated_runtime_isolation(leaked_torch, relocated_dir)
    assert ok_torch is False
    assert "torch_origin_outside_relocated_dir" in blockers_torch

    leaked_ort = {
        **clean_payload,
        "onnxruntime_file": str(
            global_venv / "lib" / "python3.12" / "site-packages" / "onnxruntime" / "__init__.py"
        ),
    }
    ok_ort, blockers_ort = validate_relocated_runtime_isolation(leaked_ort, relocated_dir)
    assert ok_ort is False
    assert "onnxruntime_origin_outside_relocated_dir" in blockers_ort


def test_two_page_smoke_evidence_rejects_shallow_json_and_requires_amd_stages(
    tmp_path: Path,
) -> None:
    """Shallow 3-field JSON or CPU-only stages must be rejected as insufficient evidence."""
    relocated_dir = (tmp_path / "koma-amd-engine-moved").resolve()

    shallow_json: dict[str, Any] = {
        "pages_completed": 2,
        "relocated_dir": str(relocated_dir),
        "global_venv_used": False,
    }
    ok_shallow, blockers_shallow = validate_two_page_smoke_evidence(shallow_json, relocated_dir)
    assert ok_shallow is False
    assert "insufficient_pages_evidence" in blockers_shallow

    valid_page = {
        "status": "ok",
        "input_file": "page1.png",
        "input_sha256": "a" * 64,
        "cleaned_output_bytes": 128450,
        "errors": [],
        "completed_without_work": [],
        "device_name": "AMD Radeon RX 7900 XTX",
        "amd_onnx_ep": "MIGraphXExecutionProvider",
        "torch_device": "cuda:0",
        "stages": {
            "detect": {
                "status": "ok",
                "active_providers": ["MIGraphXExecutionProvider"],
                "provider_status": "matched",
                "device": "MIGraphXExecutionProvider",
                "elapsed_seconds": 0.42,
            },
            "ocr": {
                "status": "ok",
                "active_providers": ["MIGraphXExecutionProvider"],
                "provider_status": "matched",
                "device": "cuda:0",
                "elapsed_seconds": 0.85,
            },
            "segment": {
                "status": "ok",
                "active_providers": ["MIGraphXExecutionProvider"],
                "provider_status": "matched",
                "device": "MIGraphXExecutionProvider",
                "elapsed_seconds": 0.31,
            },
            "clean": {
                "status": "ok",
                "active_providers": ["MIGraphXExecutionProvider"],
                "provider_status": "matched",
                "device": "MIGraphXExecutionProvider",
                "elapsed_seconds": 0.64,
            },
        },
    }
    valid_evidence: dict[str, Any] = {
        "pipeline_source": "batch_orchestrator",
        "batch_id": "amd-qual-20261213-01",
        "pages_completed": 2,
        "relocated_dir": str(relocated_dir),
        "global_venv_used": False,
        "gpu_family": "radeon",
        "gfx_target": "gfx1100",
        "pages": [
            {"page_index": 1, **valid_page},
            {"page_index": 2, **{**valid_page, "input_file": "page2.png", "input_sha256": "b" * 64}},
        ],
    }
    ok_valid, blockers_valid = validate_two_page_smoke_evidence(valid_evidence, relocated_dir)
    assert ok_valid is True
    assert blockers_valid == ()

    cpu_only_page = {
        **valid_page,
        "amd_onnx_ep": "CPUExecutionProvider",
        "stages": {
            name: {
                "status": "ok",
                "active_providers": ["CPUExecutionProvider"],
                "provider_status": "cpu_fallback",
                "device": "cpu",
                "elapsed_seconds": 0.5,
            }
            for name in ("detect", "ocr", "segment", "clean")
        },
    }
    cpu_evidence = {
        **valid_evidence,
        "pages": [
            {"page_index": 1, **valid_page},
            {"page_index": 2, **cpu_only_page},
        ],
    }
    ok_cpu, blockers_cpu = validate_two_page_smoke_evidence(cpu_evidence, relocated_dir)
    assert ok_cpu is False
    assert "page_missing_amd_onnx_acceleration" in blockers_cpu


def test_two_page_smoke_evidence_rejects_fabricated_conv_probe_json(
    tmp_path: Path,
) -> None:
    """Fabricated JSON from repeated Conv2D/tensor probes (no real pipeline run) must be rejected."""
    relocated_dir = (tmp_path / "koma-amd-engine-moved").resolve()
    fabricated_page = {
        "page_index": 1,
        "status": "ok",
        "device_name": "AMD Radeon RX 7900 XTX",
        "amd_onnx_ep": "MIGraphXExecutionProvider",
        "torch_device": "cuda:0",
        "stages": {
            "detect": {"status": "ok", "onnx_provider": "MIGraphXExecutionProvider", "device": "gpu"},
            "ocr": {"status": "ok", "onnx_provider": "MIGraphXExecutionProvider", "device": "cuda:0"},
            "segment": {"status": "ok", "onnx_provider": "MIGraphXExecutionProvider", "device": "gpu"},
            "clean": {"status": "ok", "onnx_provider": "MIGraphXExecutionProvider", "device": "gpu"},
        },
    }
    fabricated_evidence: dict[str, Any] = {
        "pages_completed": 2,
        "relocated_dir": str(relocated_dir),
        "global_venv_used": False,
        "gpu_family": "radeon",
        "gfx_target": "gfx1100",
        "pages": [
            fabricated_page,
            {**fabricated_page, "page_index": 2},
        ],
    }
    ok, blockers = validate_two_page_smoke_evidence(fabricated_evidence, relocated_dir)
    assert ok is False
    assert "missing_real_pipeline_source" in blockers
    assert "missing_pipeline_batch_id" in blockers
    assert "page_missing_real_input_evidence" in blockers
    assert "page_missing_cleaned_output" in blockers


def test_two_page_smoke_evidence_rejects_partial_stage_cpu_fallback_or_missing_provider_status(
    tmp_path: Path,
) -> None:
    """Every required stage must run on AMD EP with a valid non-fallback provider_status."""
    relocated_dir = (tmp_path / "koma-amd-engine-moved").resolve()
    partial_page = {
        "page_index": 1,
        "status": "ok",
        "input_file": "page1.png",
        "input_sha256": "a" * 64,
        "cleaned_output_bytes": 128450,
        "errors": [],
        "completed_without_work": [],
        "device_name": "AMD Radeon RX 7900 XTX",
        "amd_onnx_ep": "MIGraphXExecutionProvider",
        "torch_device": "cuda:0",
        "stages": {
            "detect": {
                "status": "ok",
                "active_providers": ["MIGraphXExecutionProvider"],
                "provider_status": "matched",
                "device": "MIGraphXExecutionProvider",
                "elapsed_seconds": 0.42,
            },
            "ocr": {
                "status": "ok",
                "active_providers": ["CPUExecutionProvider"],
                "provider_status": "fallback_to_cpu",
                "device": "cpu",
                "elapsed_seconds": 0.85,
            },
            "segment": {
                "status": "ok",
                "active_providers": ["MIGraphXExecutionProvider"],
                "provider_status": "",
                "device": "MIGraphXExecutionProvider",
                "elapsed_seconds": 0.31,
            },
            "clean": {
                "status": "ok",
                "active_providers": ["CPUExecutionProvider"],
                "provider_status": "cpu_fallback",
                "device": "cpu",
                "elapsed_seconds": 0.64,
            },
        },
    }
    evidence: dict[str, Any] = {
        "pipeline_source": "batch_orchestrator",
        "batch_id": "amd-qual-partial-01",
        "pages_completed": 2,
        "relocated_dir": str(relocated_dir),
        "global_venv_used": False,
        "gpu_family": "radeon",
        "gfx_target": "gfx1100",
        "pages": [
            partial_page,
            {**partial_page, "page_index": 2, "input_file": "page2.png", "input_sha256": "b" * 64},
        ],
    }
    ok, blockers = validate_two_page_smoke_evidence(evidence, relocated_dir)
    assert ok is False
    assert "stage_not_accelerated_on_amd:ocr" in blockers
    assert "stage_missing_or_invalid_provider_status:segment" in blockers
    assert "stage_not_accelerated_on_amd:clean" in blockers


def test_two_page_smoke_evidence_rejects_non_hex_or_duplicate_page_sha256(
    tmp_path: Path,
) -> None:
    """input_sha256 must be valid 64-char hex and distinct across pages."""
    relocated_dir = (tmp_path / "koma-amd-engine-moved").resolve()
    base_stage = {
        "status": "ok",
        "active_providers": ["MIGraphXExecutionProvider"],
        "provider_status": "matched",
        "device": "MIGraphXExecutionProvider",
        "elapsed_seconds": 0.4,
    }
    page_template = {
        "status": "ok",
        "input_file": "page1.png",
        "input_sha256": "a" * 64,
        "cleaned_output_bytes": 128450,
        "errors": [],
        "completed_without_work": [],
        "device_name": "AMD Radeon RX 7900 XTX",
        "amd_onnx_ep": "MIGraphXExecutionProvider",
        "torch_device": "cuda:0",
        "stages": {name: dict(base_stage) for name in ("detect", "ocr", "segment", "clean")},
    }

    non_hex_evidence: dict[str, Any] = {
        "pipeline_source": "batch_orchestrator",
        "batch_id": "amd-qual-nonhex-01",
        "pages_completed": 2,
        "relocated_dir": str(relocated_dir),
        "global_venv_used": False,
        "gpu_family": "radeon",
        "gfx_target": "gfx1100",
        "pages": [
            {"page_index": 1, **{**page_template, "input_sha256": "z" * 64}},
            {"page_index": 2, **{**page_template, "input_file": "page2.png", "input_sha256": "b" * 64}},
        ],
    }
    ok_non_hex, blockers_non_hex = validate_two_page_smoke_evidence(non_hex_evidence, relocated_dir)
    assert ok_non_hex is False
    assert "page_invalid_input_sha256" in blockers_non_hex

    duplicate_evidence: dict[str, Any] = {
        "pipeline_source": "batch_orchestrator",
        "batch_id": "amd-qual-dup-01",
        "pages_completed": 2,
        "relocated_dir": str(relocated_dir),
        "global_venv_used": False,
        "gpu_family": "radeon",
        "gfx_target": "gfx1100",
        "pages": [
            {"page_index": 1, **page_template},
            {"page_index": 2, **{**page_template, "input_file": "page2.png", "input_sha256": "A" * 64}},
        ],
    }
    ok_dup, blockers_dup = validate_two_page_smoke_evidence(duplicate_evidence, relocated_dir)
    assert ok_dup is False
    assert "duplicate_page_input_sha256" in blockers_dup


def test_qualification_audit_protocol_uses_relocated_engine_and_generates_smoke_json() -> None:
    """Audit protocol must run the real BatchOrchestrator on 2 pages without synthetic Conv smoke."""
    audit_md = (REPO_ROOT / "docs" / "audits" / "gpu-amd-linux-qualification.md").read_text(
        encoding="utf-8"
    )
    protocol_section = audit_md.split("## 4.", maxsplit=1)[1]
    assert "koma-amd-two-page-smoke.json" in protocol_section
    assert "/tmp/koma-amd-engine-moved/bin/python3.12" in protocol_section
    assert "mv " in protocol_section
    assert "BatchOrchestrator" in protocol_section
    assert "outcome.report" in protocol_section
    assert "build_minimal_conv2d_onnx" not in protocol_section
    # Per-stage EP/device must not inherit/accumulate observed_amd_ep from an earlier stage.
    assert "observed_amd_ep" not in protocol_section
    assert "stage_amd_ep" in protocol_section
    # Must NOT repeat external `python3.12 -m pytest` for relocated qualification.
    assert protocol_section.count("python3.12 -m pytest") <= 1


# ---------------------------------------------------------------------------
# Group B: Physical AMD Linux x64 Qualification (integration, hardware-gated)
# ---------------------------------------------------------------------------


@pytest.mark.integration
def test_amd_linux_physical_torch_hip_synchronized_tensor() -> None:
    """Positive hardware check: synchronized Torch HIP tensor on Radeon Linux x64."""
    _require_physical_amd_linux_env()

    import torch

    hip_version = getattr(getattr(torch, "version", None), "hip", None)
    assert hip_version, "Installed torch is not a ROCm/HIP build (torch.version.hip is empty)."
    assert torch.cuda.is_available(), "torch.cuda.is_available() returned False on AMD Linux host."

    props = torch.cuda.get_device_properties(0)
    device_name = str(getattr(props, "name", "") or "")
    gfx_target = str(getattr(props, "gcnArchName", "") or "")
    gpu_family = _classify_amd_gpu_family(device_name)
    assert gpu_family == "radeon", (
        f"Physical qualification target '{device_name}' (family={gpu_family}, gfx={gfx_target}) "
        "is not a Radeon GPU; Instinct hardware alone does not qualify Radeon."
    )
    assert gfx_target.lower().startswith("gfx"), f"Missing valid gfx target: {gfx_target!r}"

    tensor = torch.tensor([1.0, 2.0, 3.0, 4.0], dtype=torch.float32, device="cuda:0")
    result = (tensor * 2.0 + 1.0).sum()
    torch.cuda.synchronize(0)
    value = float(result.item())
    assert abs(value - 24.0) <= 1e-3, f"Unexpected HIP tensor result: {value!r}"


@pytest.mark.integration
def test_amd_linux_physical_onnx_conv2d_assigned_to_amd_ep() -> None:
    """Positive hardware check: ONNX Conv2D executes on AMD EP with CPU fallback disabled."""
    _require_physical_amd_linux_env()

    import numpy as np
    import onnxruntime as ort

    _try_register_migraphx_plugin(ort)
    available = list(ort.get_available_providers())
    selected_ep = _select_amd_ep(available)
    assert selected_ep is not None, (
        f"No AMD ONNX Execution Provider available (found: {available}). "
        "If only Torch HIP works, keep automatic distribution blocked."
    )

    session_options = ort.SessionOptions()
    session_options.add_session_config_entry("session.disable_cpu_ep_fallback", "1")

    session = ort.InferenceSession(
        gpu_probe.build_minimal_conv2d_onnx(),
        sess_options=session_options,
        providers=[selected_ep],
    )
    active_providers = list(session.get_providers())
    assert selected_ep in active_providers, (
        f"Expected {selected_ep} in active session providers, got {active_providers}"
    )

    probe_input, expected_output = gpu_probe._probe_conv_input_and_expected(np)
    outputs = session.run(None, {"X": probe_input})
    assert len(outputs) == 1
    assert np.allclose(outputs[0], expected_output, rtol=1e-3, atol=1e-3)


@pytest.mark.integration
def test_amd_linux_physical_relocated_engine_isolation_and_two_page_evidence() -> None:
    """Positive hardware check: relocated engine runs isolated from global venv + 2-page smoke."""
    _require_physical_amd_linux_env()

    relocated_dir_raw = os.environ.get(AMD_RELOCATED_ENGINE_ENV, "").strip()
    if not relocated_dir_raw:
        pytest.skip(
            f"Set {AMD_RELOCATED_ENGINE_ENV} to a moved Layer-1 engine directory to verify "
            "relocation isolation and two-page smoke."
        )

    relocated_dir = Path(relocated_dir_raw).resolve()
    python_bin = relocated_dir / "bin" / "python3.12"
    assert python_bin.is_file(), f"Relocated Python 3.12 binary not found at {python_bin}"

    # Verify the relocated interpreter stays isolated from any global venv:
    # prefix, executable, site-packages, and actual torch/onnxruntime origins.
    env = {
        key: value
        for key, value in os.environ.items()
        if key not in {"VIRTUAL_ENV", "PYTHONPATH", "PYTHONHOME"}
    }
    proc = subprocess.run(
        [
            str(python_bin),
            "-s",
            "-B",
            "-c",
            (
                "import json, site, sys, onnxruntime, torch; "
                "print(json.dumps({"
                "'prefix': sys.prefix, "
                "'executable': sys.executable, "
                "'site': site.getsitepackages(), "
                "'torch_file': getattr(torch, '__file__', None), "
                "'onnxruntime_file': getattr(onnxruntime, '__file__', None)"
                "}))"
            ),
        ],
        capture_output=True,
        text=True,
        env=env,
        timeout=30,
        check=True,
    )
    payload = json.loads(proc.stdout.strip())
    isolated_ok, isolation_blockers = validate_relocated_runtime_isolation(
        payload, relocated_dir
    )
    assert isolated_ok, (
        f"Relocated interpreter isolation check failed for {relocated_dir}: "
        f"{isolation_blockers} (payload={payload})"
    )

    evidence_path_raw = os.environ.get(AMD_TWO_PAGE_EVIDENCE_ENV, "").strip()
    assert evidence_path_raw, (
        f"Provide {AMD_TWO_PAGE_EVIDENCE_ENV} pointing to the structured JSON summary of the "
        "relocated two-page pipeline smoke (detect/ocr/segment/clean + AMD EP/HIP per page)."
    )
    evidence_data = json.loads(Path(evidence_path_raw).read_text(encoding="utf-8"))
    smoke_ok, smoke_blockers = validate_two_page_smoke_evidence(
        evidence_data, relocated_dir
    )
    assert smoke_ok, (
        f"Relocated two-page smoke evidence is insufficient for {relocated_dir}: "
        f"{smoke_blockers}"
    )
