"""Cross-surface parity tests for GPU acceleration profiles (Item 16).

Reconciles:
1. Development catalog (`scripts/ensure-mini-deps.py`, `apps/tauri/scripts/lib/hardware-profiles.mjs`)
2. Published Layer-1 matrix (`scripts/release/build-engine-base.mjs`, `.github/workflows/runtime-artifacts.yml`, manifest fixtures)
3. Isolated GPU probe worker contracts (`core/gpu_probe.py`)
4. `/device/info` payload contracts & low-VRAM/arena invariants (`core/device.py`)
5. Public documentation matrix (`packages/mini-backend/README.md`)
"""

from __future__ import annotations

import ast
import json
from pathlib import Path
import re
import sys

import pytest

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = MINI_BACKEND_DIR.parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from core.device import (
    CUDA_EXACT_ARENA_THRESHOLD_GB,
    DeviceInfo,
    LOW_VRAM_THRESHOLD_GB,
    build_device_payload,
    is_low_vram_gpu,
    should_use_exact_cuda_arena,
)
from core.device_providers import ALLOWED_FALLBACK_REASONS, sanitize_fallback_reason
from core.gpu_probe import (
    PROBE_PAYLOAD_SCHEMA,
    PROFILES_WITHOUT_GPU_PROBE,
    _PROFILE_CAPABILITY_MATRIX,
    _validate_success_payload,
)

EXPECTED_PUBLISHED_MATRIX: dict[str, tuple[str, ...]] = {
    "win32": ("cpu", "windows-directml", "intel-openvino", "nvidia-cuda", "nvidia-cuda-legacy"),
    "linux": ("cpu", "intel-openvino", "nvidia-cuda"),
    "darwin": ("cpu", "apple-mps"),
}

MANIFEST_FILE_BY_PLATFORM: dict[str, str] = {
    "win32": "koma-runtime-win32-x64.json",
    "linux": "koma-runtime-linux-x64.json",
    "darwin": "koma-runtime-darwin-arm64.json",
}

PYTHON_SYSTEM_BY_NODE_PLATFORM: dict[str, str] = {
    "win32": "Windows",
    "linux": "Linux",
    "darwin": "Darwin",
}


def _parse_ensure_mini_deps_catalog() -> dict[tuple[str, str], str]:
    source = (MINI_BACKEND_DIR / "scripts" / "ensure-mini-deps.py").read_text(encoding="utf-8")
    tree = ast.parse(source)
    for node in tree.body:
        if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            if node.target.id == "PROFILE_REQUIREMENTS" and node.value is not None:
                parsed = ast.literal_eval(node.value)
                assert isinstance(parsed, dict)
                return parsed
    raise AssertionError("PROFILE_REQUIREMENTS not found in scripts/ensure-mini-deps.py")


def _parse_published_profiles_from_builder() -> dict[str, tuple[str, ...]]:
    source = (REPO_ROOT / "scripts" / "release" / "build-engine-base.mjs").read_text(encoding="utf-8")
    match = re.search(
        r"export const PROFILES_BY_PLATFORM = Object\.freeze\(\{(.*?)\}\);",
        source,
        re.DOTALL,
    )
    assert match is not None, "PROFILES_BY_PLATFORM block not found in build-engine-base.mjs"
    body = match.group(1)
    result: dict[str, tuple[str, ...]] = {}
    for line_match in re.finditer(r"(\w+)\s*:\s*\[([^\]]+)\]", body):
        platform_key = line_match.group(1)
        items = tuple(re.findall(r'"([^"]+)"', line_match.group(2)))
        result[platform_key] = items
    return result


def _parse_workflow_manifest_profiles() -> dict[str, set[str]]:
    source = (REPO_ROOT / ".github" / "workflows" / "runtime-artifacts.yml").read_text(encoding="utf-8")
    manifest_profiles: dict[str, set[str]] = {}
    for block in re.finditer(
        r'profiles:\s*"([^"]+)"\s*\n\s*manifest:\s*([^\s]+)',
        source,
    ):
        profiles = {p.strip() for p in block.group(1).split(",") if p.strip()}
        manifest_name = block.group(2).strip()
        manifest_profiles.setdefault(manifest_name, set()).update(profiles)
    return manifest_profiles


def _build_minimal_manifest_fixture(platform_key: str) -> dict[str, object]:
    profiles = EXPECTED_PUBLISHED_MATRIX[platform_key]
    return {
        "schemaVersion": 2,
        "engineVersion": "1.1.0",
        "platform": platform_key,
        "profiles": {
            profile: {
                "profile": profile,
                "parts": [{"filename": f"koma-engine-{platform_key}-{profile}.part01.tar.zst", "sha256": "0" * 64}],
            }
            for profile in profiles
        },
    }


def test_published_matrix_matches_builder_ci_and_dev_catalog() -> None:
    builder_matrix = _parse_published_profiles_from_builder()
    assert builder_matrix == EXPECTED_PUBLISHED_MATRIX

    workflow_manifests = _parse_workflow_manifest_profiles()
    for platform_key, manifest_name in MANIFEST_FILE_BY_PLATFORM.items():
        assert manifest_name in workflow_manifests
        assert workflow_manifests[manifest_name] == set(builder_matrix[platform_key])

    dev_catalog = _parse_ensure_mini_deps_catalog()
    for platform_key, profiles in builder_matrix.items():
        py_system = PYTHON_SYSTEM_BY_NODE_PLATFORM[platform_key]
        fixture = _build_minimal_manifest_fixture(platform_key)
        fixture_profiles = fixture["profiles"]
        assert isinstance(fixture_profiles, dict)
        assert tuple(fixture_profiles.keys()) == profiles

        for profile in profiles:
            if profile == "cpu":
                continue
            assert (profile, py_system) in dev_catalog, (
                f"Published profile {profile!r} on {py_system} missing from ensure-mini-deps.py"
            )
            req_file = MINI_BACKEND_DIR / dev_catalog[(profile, py_system)]
            assert req_file.is_file(), f"Missing requirements file {req_file}"


def test_unpublished_or_blocked_profiles_absent_from_published_matrix() -> None:
    builder_matrix = _parse_published_profiles_from_builder()
    # Item 13 NO-GO: items 14-15 blocked until physical Radeon Linux x64 qualification.
    assert "amd-rocm" not in builder_matrix["linux"]
    assert "amd-rocm" not in builder_matrix["win32"]
    assert "amd-rocm" not in builder_matrix["darwin"]
    # No fictitious Linux Legacy shard or distributed TensorRT shard.
    assert "nvidia-cuda-legacy" not in builder_matrix["linux"]
    for profiles in builder_matrix.values():
        assert "nvidia-tensorrt" not in profiles
    # Windows DirectML must be published on win32.
    assert "windows-directml" in builder_matrix["win32"]


def test_worker_capability_contracts_cover_every_published_profile() -> None:
    assert "cpu" in PROFILES_WITHOUT_GPU_PROBE
    published_non_cpu = {
        profile
        for profiles in EXPECTED_PUBLISHED_MATRIX.values()
        for profile in profiles
        if profile != "cpu"
    }
    for profile in published_non_cpu:
        assert profile in _PROFILE_CAPABILITY_MATRIX, f"Missing gpu_probe contract for {profile}"


@pytest.mark.parametrize(
    ("profile", "provider", "torch_backend", "extra"),
    [
        (
            "nvidia-cuda",
            "CUDAExecutionProvider",
            "cuda",
            {"ordinal": 0, "vram_gb": 8.0, "torch_ok": True, "torch_status": "verified"},
        ),
        (
            "nvidia-cuda-legacy",
            "CUDAExecutionProvider",
            "cuda",
            {"ordinal": 0, "vram_gb": 4.0, "torch_ok": True, "torch_status": "verified"},
        ),
        (
            "windows-directml",
            "DmlExecutionProvider",
            None,
            {"dxgi_index": 0, "vram_gb": 8.0, "torch_ok": False, "torch_status": "not_applicable"},
        ),
        (
            "intel-openvino",
            "OpenVINOExecutionProvider",
            None,
            {"device_identity": "openvino:GPU.0", "torch_ok": False, "torch_status": "not_applicable"},
        ),
        (
            "apple-mps",
            "CoreMLExecutionProvider",
            "mps",
            {"torch_ok": True, "torch_status": "verified"},
        ),
    ],
)
def test_worker_payload_validation_accepts_valid_published_profile_fixtures(
    profile: str,
    provider: str,
    torch_backend: str | None,
    extra: dict[str, object],
) -> None:
    payload: dict[str, object] = {
        "schema": PROBE_PAYLOAD_SCHEMA,
        "profile": profile,
        "ordinal": None,
        "dxgi_index": None,
        "device_identity": None,
        "device_name": "Fixture GPU",
        "vram_gb": None,
        "luid": None,
        "onnx_ok": True,
        "onnx_status": "verified",
        "onnx_provider": provider,
        "torch_ok": False,
        "torch_status": "not_applicable",
        "torch_backend": torch_backend,
        "reason_code": None,
        "detail": "probe ok",
        "compute_capability": None,
        **extra,
    }
    raw = json.dumps(payload)
    result = _validate_success_payload(profile, raw)
    assert result.ok is True
    assert result.onnx_provider == provider

    # Negative check: CPUExecutionProvider must never validate as a GPU profile.
    bad_payload = {**payload, "onnx_provider": "CPUExecutionProvider"}
    bad_result = _validate_success_payload(profile, json.dumps(bad_payload))
    assert bad_result.ok is False


def test_device_payload_reconciles_requested_vs_active_and_memory_thresholds() -> None:
    # Low-VRAM (<= 6.0 GiB) and exact CUDA arena (<= 8.5 GiB) invariants.
    assert LOW_VRAM_THRESHOLD_GB == 6.0
    assert CUDA_EXACT_ARENA_THRESHOLD_GB == 8.5

    def _cuda_device(vram_gb: float) -> DeviceInfo:
        return DeviceInfo(
            name="Fixture CUDA GPU",
            has_gpu=True,
            onnx_provider="CUDAExecutionProvider",
            available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
            vram_gb=vram_gb,
            acceleration_profile="nvidia-cuda",
            torch_gpu_available=True,
            onnx_gpu_available=True,
        )

    assert is_low_vram_gpu(_cuda_device(4.0)) is True
    assert is_low_vram_gpu(_cuda_device(6.0)) is True
    assert is_low_vram_gpu(_cuda_device(8.0)) is False
    assert should_use_exact_cuda_arena(_cuda_device(8.5)) is True
    assert should_use_exact_cuda_arena(_cuda_device(12.0)) is False

    # GTX 1050 Ti Legacy active payload
    legacy = build_device_payload(
        DeviceInfo(
            name="NVIDIA GeForce GTX 1050 Ti",
            has_gpu=True,
            onnx_provider="CUDAExecutionProvider",
            available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
            vram_gb=4.0,
            acceleration_profile="nvidia-cuda-legacy",
            torch_gpu_available=True,
            onnx_gpu_available=True,
        )
    )
    assert legacy["profile"] == "nvidia-cuda-legacy"
    assert legacy["has_gpu"] is True
    assert legacy["provider"] == "CUDAExecutionProvider"
    assert legacy["nvidia_cuda_available"] is True
    assert legacy["vram_gb"] == 4.0

    # Fallback requested vs active with allowlisted reason
    degraded = build_device_payload(
        DeviceInfo(
            name="CPU",
            has_gpu=False,
            onnx_provider="CPUExecutionProvider",
            available_onnx_providers=("CPUExecutionProvider",),
            vram_gb=None,
            acceleration_profile="windows-directml",
            fallback_reason="onnx_directml_provider_unavailable",
            torch_gpu_available=False,
            onnx_gpu_available=False,
        )
    )
    assert degraded["profile"] == "windows-directml"
    assert degraded["active_profile"] == "cpu"
    assert degraded["fallback_reason"] in ALLOWED_FALLBACK_REASONS
    assert degraded["vram_gb"] is None
    assert sanitize_fallback_reason("C:\\secret\\path\\stderr") == "gpu_runtime_fallback_to_cpu"


def _parse_readme_profile_table(readme_text: str) -> dict[str, tuple[str, str, str]]:
    """Parse the Markdown acceleration profile table into {profile: (dev, distributed, verified)}."""
    rows: dict[str, tuple[str, str, str]] = {}
    for line in readme_text.splitlines():
        stripped = line.strip()
        if not stripped.startswith("|") or not stripped.endswith("|"):
            continue
        cells = [cell.strip() for cell in stripped.strip("|").split("|")]
        if len(cells) != 4:
            continue
        profile_match = re.match(r"^`([a-z0-9-]+)`", cells[0])
        if not profile_match:
            continue
        rows[profile_match.group(1)] = (cells[1], cells[2], cells[3])
    return rows


def _extract_distributed_platforms(cell: str) -> set[str]:
    """Extract published platform keys from a README Distributed engine cell."""
    if re.search(r"\bnot published\b", cell, re.IGNORECASE):
        return set()
    # Ignore parenthetical clarifications such as "(no Linux legacy shard)"
    primary = re.sub(r"\([^)]*\)", "", cell)
    found: set[str] = set()
    if re.search(r"\bwindows\b", primary, re.IGNORECASE):
        found.add("win32")
    if re.search(r"\blinux\b", primary, re.IGNORECASE):
        found.add("linux")
    if re.search(r"\bmacos\b", primary, re.IGNORECASE):
        found.add("darwin")
    return found


def _extract_dev_systems(cell: str) -> set[str]:
    primary = re.sub(r"\([^)]*\)", "", cell)
    found: set[str] = set()
    if re.search(r"\bwindows\b", primary, re.IGNORECASE):
        found.add("Windows")
    if re.search(r"\blinux\b", primary, re.IGNORECASE):
        found.add("Linux")
    if re.search(r"\bmacos\b", primary, re.IGNORECASE):
        found.add("Darwin")
    return found


def _assert_readme_matches_matrices(
    readme_text: str,
    builder_matrix: dict[str, tuple[str, ...]],
    dev_catalog: dict[tuple[str, str], str],
) -> None:
    assert "Dev config" in readme_text
    assert "Distributed engine" in readme_text
    assert "Verified execution" in readme_text

    rows = _parse_readme_profile_table(readme_text)
    expected_all = {
        "cpu",
        "nvidia-cuda",
        "nvidia-cuda-legacy",
        "windows-directml",
        "intel-openvino",
        "apple-mps",
        "nvidia-tensorrt",
        "amd-rocm",
    }
    assert set(rows.keys()) == expected_all

    # Build expected distributed platform map per profile from PROFILES_BY_PLATFORM
    expected_dist: dict[str, set[str]] = {p: set() for p in expected_all}
    for platform_key, profiles in builder_matrix.items():
        for profile in profiles:
            expected_dist[profile].add(platform_key)

    # Build expected dev OS map per profile from ensure-mini-deps.py (+ cpu on all 3 OSes)
    expected_dev: dict[str, set[str]] = {p: set() for p in expected_all}
    expected_dev["cpu"] = {"Windows", "Linux", "Darwin"}
    for profile, py_system in dev_catalog:
        expected_dev[profile].add(py_system)

    for profile, (dev_cell, dist_cell, verified_cell) in rows.items():
        assert _extract_dev_systems(dev_cell) == expected_dev[profile], (
            f"README Dev config mismatch for {profile}: cell={dev_cell!r}"
        )
        assert _extract_distributed_platforms(dist_cell) == expected_dist[profile], (
            f"README Distributed engine mismatch for {profile}: cell={dist_cell!r}"
        )
        if not expected_dist[profile]:
            assert "Not published" in dist_cell, (
                f"Unpublished profile {profile} must be marked 'Not published' in README"
            )
        if profile == "amd-rocm":
            assert "NO-GO" in dist_cell
        if profile == "cpu":
            assert "Verified (" not in verified_cell, (
                "README must not overclaim full physical CPU verification"
            )


def test_readme_table_reconciles_per_profile_and_rejects_drift() -> None:
    readme = (MINI_BACKEND_DIR / "README.md").read_text(encoding="utf-8")
    builder_matrix = _parse_published_profiles_from_builder()
    dev_catalog = _parse_ensure_mini_deps_catalog()
    _assert_readme_matches_matrices(readme, builder_matrix, dev_catalog)

    # Regression guards: any false claim in the README table must fail parity.
    bad_legacy_linux = readme.replace(
        "Windows x64 only (no Linux legacy shard)",
        "Windows x64, Linux x64",
    )
    with pytest.raises(AssertionError, match="nvidia-cuda-legacy"):
        _assert_readme_matches_matrices(bad_legacy_linux, builder_matrix, dev_catalog)

    bad_dml_missing_win = readme.replace(
        "| `windows-directml`   | Windows                            | Windows x64",
        "| `windows-directml`   | Windows                            | Not published",
    )
    with pytest.raises(AssertionError, match="windows-directml"):
        _assert_readme_matches_matrices(bad_dml_missing_win, builder_matrix, dev_catalog)

    bad_amd_published = readme.replace(
        "Not published (**NO-GO**, items 14–15 blocked)",
        "Linux x64",
    )
    with pytest.raises(AssertionError, match="amd-rocm"):
        _assert_readme_matches_matrices(bad_amd_published, builder_matrix, dev_catalog)


def test_audit_doc_cpu_status_and_shell_specific_reproducible_commands() -> None:
    audit_path = REPO_ROOT / "docs" / "audits" / "gpu-profile-parity.md"
    audit_text = audit_path.read_text(encoding="utf-8")

    # CPU row must NOT claim VERIFIED_PHYSICAL without full CPU-profile E2E evidence.
    cpu_row = next(
        (line for line in audit_text.splitlines() if line.startswith("| `cpu`")),
        "",
    )
    assert cpu_row, "Missing `cpu` row in consolidated audit matrix"
    assert "VERIFIED_PHYSICAL" not in cpu_row
    assert "PHYSICAL_STAGE_ONLY" in cpu_row
    assert "PENDING_PHYSICAL_HOST" in cpu_row

    # Scenario 9 (Windows CPU/fallback) must not mix POSIX inline env syntax into Windows PowerShell.
    scenario_9 = next(
        (line for line in audit_text.splitlines() if line.startswith("| 9 |")),
        "",
    )
    assert scenario_9, "Missing Scenario 9 row in audit matrix"
    assert "MINI_BACKEND_ACCELERATION_PROFILE=cpu python" not in scenario_9
    assert "$env:MINI_BACKEND_ACCELERATION_PROFILE" in scenario_9
    assert "PHYSICAL_STAGE_ONLY" in scenario_9

    # Reproducible commands must cover 2-page HTTP smoke (with all 4 proof models in BOTH shells)
    # and an end-to-end reproducible offline + failure + rollback protocol.
    assert "/pipeline/batch" in audit_text
    assert "/memory/stats" in audit_text
    assert "style_classifier_8head" in audit_text

    ps_block_match = re.search(
        r"\*\*Windows \(PowerShell\):\*\*\s*```powershell(.*?)```",
        audit_text,
        re.DOTALL,
    )
    posix_block_match = re.search(
        r"\*\*Linux / macOS \(POSIX sh/bash\):\*\*\s*```bash(.*?)```",
        audit_text,
        re.DOTALL,
    )
    assert ps_block_match is not None, "Missing PowerShell 2-page HTTP smoke block"
    assert posix_block_match is not None, "Missing POSIX 2-page HTTP smoke block"
    required_model_fields = (
        "detect_model_key=comic_text_detector",
        "ocr_model_key=manga_ocr_mobile",
        "segment_model_key=ctd_text_seg",
        "clean_model_key=migan_onnx",
    )
    for field in required_model_fields:
        assert field in ps_block_match.group(1), f"PowerShell HTTP smoke missing {field}"
        assert field in posix_block_match.group(1), f"POSIX HTTP smoke missing {field}"

    scenario_10 = next(
        (line for line in audit_text.splitlines() if line.startswith("| 10 |")),
        "",
    )
    assert scenario_10, "Missing Scenario 10 row in audit matrix"
    assert "cargo test" in scenario_10

    offline_block_match = re.search(
        r"### Protocolo reproduzível — Cenário 10 \(Offline, perfil manual, falha e rollback\)(.*?)---",
        audit_text,
        re.DOTALL,
    )
    assert offline_block_match is not None, "Missing dedicated reproducible offline/rollback protocol section"
    offline_section = offline_block_match.group(1)
    for marker in (
        "$env:HTTPS_PROXY",
        "127.0.0.1:9",
        "layered-state.json",
        "mini-backend-runtime-selection.json",
        "KOMA_MINI_BACKEND_ARTIFACTS_PUBKEY",
        "/device/info",
        "/ready",
    ):
        assert marker in offline_section, f"Offline/rollback protocol missing {marker!r}"

    # Step 4 -> Step 5 ordering guard:
    # Step 4 isolated CPU server on dedicated port -> stop/wait Step 4 server ->
    # Step 5 stop/wait Step 3 app -> rename -> relaunch -> discover effective packaged port
    # -> poll effective port (never hardcoded 8001/18001) -> verify state -> finally restore.
    step4_match = re.search(r"# 4\. Validar CPU manual.*?(?=# 5\. Simular falha)", offline_section, re.DOTALL)
    step5_match = re.search(r"# 5\. Simular falha.*", offline_section, re.DOTALL)
    assert step4_match is not None, "Missing Step 4 isolated CPU validation in offline protocol"
    assert step5_match is not None, "Missing Step 5 rollback simulation in offline protocol"
    step4 = step4_match.group(0)
    step5 = step5_match.group(0)

    assert "127.0.0.1:18001" in step4, "Step 4 isolated CPU server must use dedicated isolated port 18001"
    idx_stop_cpu = step4.find("Stop-Process -Id $cpuServerProc.Id")
    idx_wait_cpu = step4.find("Wait-Process -Id $cpuServerProc.Id")
    assert 0 <= idx_stop_cpu < idx_wait_cpu, (
        "Step 4 must stop and wait for $cpuServerProc before proceeding to Step 5"
    )

    assert "127.0.0.1:8001" not in step5, "Step 5 must NOT poll hardcoded 127.0.0.1:8001"
    assert "127.0.0.1:18001" not in step5, "Step 5 must NOT poll Step 4 isolated port 127.0.0.1:18001"

    idx_stop_prev = step5.find("Stop-Process -Id $offlineProc.Id")
    idx_wait_prev = step5.find("Wait-Process -Id $offlineProc.Id")
    idx_rename = step5.find('Rename-Item $activePy "$activePy.bak"')
    idx_relaunch = step5.find("Start-Process", idx_rename if idx_rename >= 0 else 0)
    idx_discover = step5.find("Get-NetTCPConnection", idx_relaunch if idx_relaunch >= 0 else 0)
    idx_poll = step5.find("http://127.0.0.1:$packagedPort/ready", idx_discover if idx_discover >= 0 else 0)
    idx_inspect = step5.find("Get-Content $layeredState", idx_poll if idx_poll >= 0 else 0)
    idx_finally = step5.find("finally {", idx_inspect if idx_inspect >= 0 else 0)
    idx_restore = step5.find('Rename-Item "$activePy.bak" $activePy', idx_finally if idx_finally >= 0 else 0)

    assert min(
        idx_stop_prev,
        idx_wait_prev,
        idx_rename,
        idx_relaunch,
        idx_discover,
        idx_poll,
        idx_inspect,
        idx_finally,
        idx_restore,
    ) >= 0, (
        "Step 5 must stop/wait Step 3 app, rename, relaunch, discover $packagedPort, "
        "poll effective port, inspect state, and restore only in finally"
    )
    assert (
        idx_stop_prev
        < idx_wait_prev
        < idx_rename
        < idx_relaunch
        < idx_discover
        < idx_poll
        < idx_inspect
        < idx_finally
        < idx_restore
    ), "Step 5 ordering violated"
