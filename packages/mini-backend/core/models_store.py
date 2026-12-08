from __future__ import annotations

import contextlib
from datetime import UTC, datetime
import json
import os
from pathlib import Path
import re
import threading
from uuid import uuid4


MODEL_ROOT_ENV = "KOMA_MODELS_ROOT"
MANIFEST_FILE_NAME = "manifest.json"
_MAX_FAILURE_REASON_CHARS = 512

# model_id is client-supplied (POST /models/downloads, /models/install); a
# permissive value would escape the models root via separators or, on
# Windows, an absolute path (drive-letter forms replace the base entirely).
_MODEL_ID_PATTERN = re.compile(r"^[a-z0-9][a-z0-9._-]*$")


def resolve_models_root() -> Path | None:
    raw_root = os.getenv(MODEL_ROOT_ENV, "").strip()
    if not raw_root:
        return None

    root = Path(raw_root).expanduser().resolve()
    root.mkdir(parents=True, exist_ok=True)
    return root


def is_valid_model_id(model_id: str) -> bool:
    """Single validator for client-supplied model ids; the HTTP routes and
    ``resolve_model_dir`` must agree on this invariant."""
    normalized = model_id.strip().lower()
    if not _MODEL_ID_PATTERN.match(normalized) or ".." in normalized:
        return False
    if normalized.rstrip(". ") != normalized:
        # Win32 strips trailing dots/spaces from every path component, so an
        # id such as "m2m100_1_2b_ct2." aliases the dedicated directory on
        # Windows. Reject ids that rely on that equivalence.
        return False
    return True


def resolve_model_dir(model_id: str) -> Path | None:
    if not is_valid_model_id(model_id):
        return None
    normalized = model_id.strip().lower()
    root = resolve_models_root()
    if root is None:
        return None
    return root / normalized


def read_model_manifest(model_id: str) -> dict[str, object] | None:
    model_dir = resolve_model_dir(model_id)
    if model_dir is None:
        return None

    manifest_path = model_dir / "manifest.json"
    if not manifest_path.exists():
        return None

    try:
        payload: object = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, ValueError):
        return None

    if not isinstance(payload, dict):
        return None
    return {str(key): value for key, value in payload.items()}


def model_is_installed(model_id: str) -> bool:
    manifest = read_model_manifest(model_id)
    if not manifest:
        return False

    status = str(manifest.get("status", "")).strip().lower()
    manifest_model_id = str(manifest.get("modelId", "")).strip().lower()
    return status == "installed" and manifest_model_id == model_id.lower()


def compute_model_dir_size(model_dir: Path) -> int:
    if not model_dir.is_dir():
        return 0
    total = 0
    for root_str, _, filenames in os.walk(model_dir):
        root_path = Path(root_str)
        for name in filenames:
            if name == MANIFEST_FILE_NAME or name.endswith(".tmp") or name.endswith(".part"):
                continue
            try:
                total += (root_path / name).stat().st_size
            except OSError:
                continue
    return total


def write_install_marker(
    model_id: str,
    *,
    status: str = "installed",
    origin: str = "backend_install",
    version: str = "1.0.0",
    checksum_sha256: str = "",
    failure_reason: str | None = None,
) -> Path | None:
    """Write a Tauri-compatible ``manifest.json`` atomically inside the model directory."""
    model_dir = resolve_model_dir(model_id)
    if model_dir is None:
        return None
    normalized_id = model_id.strip().lower()
    normalized_status = "installed" if status.strip().lower() == "installed" else "incomplete"
    model_dir.mkdir(parents=True, exist_ok=True)
    manifest_path = model_dir / MANIFEST_FILE_NAME
    payload: dict[str, object] = {
        "modelId": normalized_id,
        "version": version,
        "installedAt": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
        "checksumSHA256": checksum_sha256,
        "status": normalized_status,
        "origin": origin,
        "sizeBytes": compute_model_dir_size(model_dir),
    }
    if failure_reason:
        payload["failureReason"] = failure_reason[:_MAX_FAILURE_REASON_CHARS]

    tmp_path = model_dir / (
        f".{MANIFEST_FILE_NAME}.{os.getpid()}.{threading.get_ident()}.{uuid4().hex[:8]}.tmp"
    )
    try:
        tmp_path.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
        os.replace(tmp_path, manifest_path)
    except BaseException:
        with contextlib.suppress(OSError):
            tmp_path.unlink(missing_ok=True)
        raise
    return manifest_path


def model_assets_satisfied(
    model_id: str,
    *,
    verify_sha: bool = False,
) -> tuple[bool, list[str]]:
    """Verify every manifest-declared asset exists (and matches SHA-256 when requested)."""
    from models.manifests import model_entry  # noqa: PLC0415

    normalized_id = model_id.strip().lower()
    model_dir = resolve_model_dir(normalized_id)
    if model_dir is None or not model_dir.is_dir():
        return False, ["<model_dir>"]

    entry = model_entry(normalized_id)
    assets = entry.get("assets") if isinstance(entry, dict) else None
    if not isinstance(assets, list) or not assets:
        has_payload = any(
            p.is_file() and p.name != MANIFEST_FILE_NAME and not p.name.endswith((".part", ".tmp"))
            for p in model_dir.rglob("*")
        )
        return (True, []) if has_payload else (False, ["<payload>"])

    sha_fn = None
    if verify_sha:
        from core.hf_download import sha256_file  # noqa: PLC0415

        sha_fn = sha256_file

    missing_or_corrupt: list[str] = []
    for asset in assets:
        if not isinstance(asset, dict) or "path" not in asset:
            continue
        rel_target = str(asset.get("target") or asset["path"]).strip()
        if not rel_target:
            continue
        target_path = model_dir / rel_target
        if not target_path.is_file():
            missing_or_corrupt.append(rel_target)
            continue
        try:
            if target_path.stat().st_size <= 0:
                missing_or_corrupt.append(rel_target)
                continue
        except OSError:
            missing_or_corrupt.append(rel_target)
            continue
        if sha_fn is not None:
            expected_sha = str(asset.get("sha256") or "").strip().lower()
            if expected_sha and sha_fn(target_path).lower() != expected_sha:
                missing_or_corrupt.append(rel_target)

    return len(missing_or_corrupt) == 0, missing_or_corrupt


def _has_partial_files(model_dir: Path) -> bool:
    return any(p.is_file() and p.name.endswith(".part") for p in model_dir.rglob("*"))


def reconcile_models_on_startup() -> dict[str, list[str]]:
    """Adopt complete un-marked directories and downgrade broken installed markers."""
    summary: dict[str, list[str]] = {"adopted": [], "downgraded": []}
    root = resolve_models_root()
    if root is None or not root.is_dir():
        return summary

    from models.manifests import model_entry  # noqa: PLC0415

    for child in sorted(root.iterdir()):
        if not child.is_dir() or child.name.startswith("_"):
            continue
        model_id = child.name.strip().lower()
        if not is_valid_model_id(model_id):
            continue
        manifest = read_model_manifest(model_id)
        if manifest is None:
            if _has_partial_files(child):
                continue
            satisfied, _ = model_assets_satisfied(model_id, verify_sha=False)
            if satisfied:
                write_install_marker(model_id, status="installed", origin="adopted")
                summary["adopted"].append(model_id)
            continue

        status = str(manifest.get("status", "")).strip().lower()
        if status == "installed" and model_entry(model_id) is not None:
            satisfied, missing = model_assets_satisfied(model_id, verify_sha=False)
            if not satisfied:
                reason = f"Missing or empty model files: {', '.join(missing[:5])}"
                write_install_marker(
                    model_id,
                    status="incomplete",
                    origin="startup_reconcile",
                    version=str(manifest.get("version") or "1.0.0"),
                    checksum_sha256=str(manifest.get("checksumSHA256") or ""),
                    failure_reason=reason,
                )
                summary["downgraded"].append(model_id)
        elif (
            status == "incomplete"
            and not _has_partial_files(child)
            and model_entry(model_id) is not None
        ):
            satisfied, _ = model_assets_satisfied(model_id, verify_sha=False)
            if satisfied:
                write_install_marker(
                    model_id,
                    status="installed",
                    origin="reconciled",
                    version=str(manifest.get("version") or "1.0.0"),
                    checksum_sha256=str(manifest.get("checksumSHA256") or ""),
                    failure_reason=None,
                )
                summary["adopted"].append(model_id)

    return summary


def ensure_model_files_complete(model_id: str) -> tuple[bool, list[str]]:
    """Verify SHA-256 of declared assets and sync marker status."""
    normalized_id = model_id.strip().lower()
    satisfied, missing = model_assets_satisfied(normalized_id, verify_sha=True)
    if satisfied:
        if not model_is_installed(normalized_id):
            write_install_marker(normalized_id, status="installed", origin="reconciled")
        return True, []
    return False, missing
