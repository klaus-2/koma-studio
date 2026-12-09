"""Per-job download routes — the single authority for installation.

POST creates a job and returns immediately (never blocks); the shell polls
GET to convert state into model-manager:event events. The legacy
/models/install* endpoints still exist as synchronous wrappers in
routers/model_install.py (same JobManager underneath).
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict, Field, HttpUrl

from core.download_jobs import ACTIVE_STATES, get_job_manager
from core.models_store import is_valid_model_id
from core.url_policy import DownloadUrlPolicyError, validate_download_url
from routers.model_install import install_managed_model_sync, is_backend_managed_model


router = APIRouter(tags=["model-downloads"])

# Installer wiring: JobManager lives in core and does not know about routers;
# this module bridges the two (tests replace manager.installer). Import-time
# wiring on purpose: TestClient consumers never run the lifespan.
_MANAGED_JOB_MANAGER = get_job_manager()
_MANAGED_JOB_MANAGER.installer = install_managed_model_sync


class ModelDownloadRequest(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    model_id: str = Field(min_length=1)
    source_language: str | None = None
    required_disk_bytes: int = Field(default=0, ge=0)
    # Extras for models without a dedicated dispatch (registry direct_download):
    download_url: HttpUrl | None = None
    checksum_sha256: str | None = Field(default=None, pattern=r"^[0-9a-fA-F]{64}$")
    expected_download_bytes: int | None = Field(default=None, ge=0)


@router.post("/models/downloads", status_code=202)
async def create_model_download(payload: ModelDownloadRequest) -> dict[str, Any]:
    model_id = payload.model_id.strip().lower()
    if not model_id:
        raise HTTPException(status_code=400, detail="model_id is required.")
    # The HTTP route is the trust boundary: the shells' IPC-layer payload
    # checks never apply to a direct HTTP caller, so the canonical validator
    # runs here too (checksum shape is already enforced by the pydantic field
    # pattern above).
    if not is_valid_model_id(model_id):
        raise HTTPException(status_code=400, detail="Invalid model_id.")

    managed = is_backend_managed_model(model_id)
    checksum = (payload.checksum_sha256 or "").strip().lower()
    if not managed and checksum and set(checksum) == {"0"}:
        raise HTTPException(status_code=400, detail="Checksum placeholder is not allowed.")
    if not managed and payload.download_url is not None:
        try:
            validate_download_url(str(payload.download_url))
        except DownloadUrlPolicyError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    try:
        declared_bytes = 0 if managed else int(payload.expected_download_bytes or 0)
    except (TypeError, ValueError):
        declared_bytes = 0

    extras: dict[str, object] = {}
    if not managed:
        extras = {
            key: value
            for key, value in {
                "download_url": str(payload.download_url) if payload.download_url else None,
                "checksum_sha256": checksum or None,
                "expected_download_bytes": payload.expected_download_bytes,
            }.items()
            if value is not None
        }

    # The disk precheck must cover at least the declared transfer size, so a
    # caller cannot zero it out and then stream more than it declared.
    required_disk_bytes = max(int(payload.required_disk_bytes or 0), declared_bytes)

    manager = _MANAGED_JOB_MANAGER
    job, created = manager.submit(
        model_id,
        payload.source_language,
        required_disk_bytes,
        extras,
    )
    snapshot = job.snapshot()
    return {
        "jobId": snapshot["jobId"],
        "state": snapshot["state"],
        "created": created,
    }


@router.get("/models/downloads")
async def list_model_downloads(
    modelId: str | None = None,
    state: str | None = None,
) -> dict[str, Any]:
    manager = _MANAGED_JOB_MANAGER
    jobs = manager.list_snapshots(include_finished=state != "active")
    if modelId:
        wanted = modelId.strip().lower()
        jobs = [job for job in jobs if job["modelId"] == wanted]
    if state == "active":
        jobs = [job for job in jobs if job["state"] in ACTIVE_STATES]
    return {"jobs": jobs}


@router.get("/models/downloads/{job_id}")
async def get_model_download(job_id: str) -> dict[str, Any]:
    job = _MANAGED_JOB_MANAGER.get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail=f"Unknown download job: {job_id}")
    return job.snapshot()


@router.post("/models/downloads/{job_id}/cancel")
async def cancel_model_download(job_id: str) -> dict[str, Any]:
    job = _MANAGED_JOB_MANAGER.get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail=f"Unknown download job: {job_id}")
    cancelled = job.request_cancel()
    snapshot = job.snapshot()
    return {
        "ok": cancelled,
        "jobId": snapshot["jobId"],
        "state": snapshot["state"],
    }
