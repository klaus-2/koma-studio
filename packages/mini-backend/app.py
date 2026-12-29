from __future__ import annotations

import asyncio
import ctypes
import gc
import hmac
import importlib
import importlib.util
import io
import json
import logging
import os
import signal
import socket
import sys
import threading
import time
import tracemalloc
import uuid
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import Final, Protocol, TypedDict

import psutil
import uvicorn
from fastapi import APIRouter, FastAPI, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel
from PIL import Image
from starlette.middleware.base import RequestResponseEndpoint

BaseModel.model_config["protected_namespaces"] = ()

from core import app_memory_stats as _memory_stats
from core import app_runtime_warmup as _runtime_warmup
from core import app_settings as _settings
from core.cancellation import get_execution_registry  # noqa: E402
from core.device import build_device_payload, get_device_info  # noqa: E402
from core.engine_idle import idle_sweeper_loop, set_idle_sweeper_task  # noqa: E402
from core.ipc_compression import IpcGzipMiddleware  # noqa: E402
from core.logging_setup import (  # noqa: E402
    configure_logging,
    get_log_file_path,
    reset_request_id,
    set_request_id,
)
from core.runtime_errors import build_runtime_error_detail  # noqa: E402
from core.version import APP_VERSION  # noqa: E402
from core.warmup_state import (  # noqa: E402
    get_warmup_snapshot,
    is_warmup_complete,
    set_startup_warmup_task,
    set_warmup_state,
)
from utils.temp_sweeper import run_startup_sweep, temp_sweeper_loop  # noqa: E402
from routers.cache import router as cache_router  # noqa: E402
from routers.calibration import router as calibration_router  # noqa: E402
from routers.cloud_tools import router as cloud_tools_router  # noqa: E402
from routers.colorization import router as colorization_router  # noqa: E402
from routers.dewatermark import router as dewatermark_router  # noqa: E402
from routers.diagnostics import router as diagnostics_router  # noqa: E402
from routers.detection import router as detection_router  # noqa: E402
from routers.enhance import router as enhance_router  # noqa: E402
from routers.export import router as export_router  # noqa: E402
from routers.font_style import router as font_style_router  # noqa: E402
from routers.ingest import router as ingest_router  # noqa: E402
from routers.inpainting import router as inpainting_router  # noqa: E402
from routers.mcp_server import is_allowed_mcp_origin, router as mcp_router  # noqa: E402
from routers.model_downloads import router as model_downloads_router  # noqa: E402
from routers.model_install import router as model_install_router  # noqa: E402
from routers.ocr import CACHE_MANAGER as OCR_CACHE_MANAGER  # noqa: E402,F401
from routers.ocr import router as ocr_router  # noqa: E402
from routers.pipeline import router as pipeline_router  # noqa: E402
from routers.segmentation import router as segmentation_router  # noqa: E402
from routers.splitter import router as splitter_router  # noqa: E402
from routers.translation import CACHE_MANAGER as TRANSLATION_CACHE_MANAGER  # noqa: E402,F401
from routers.translation import router as translation_router  # noqa: E402
from routers.typography import router as typography_router  # noqa: E402
from routers.warmup import router as warmup_router  # noqa: E402
from pipelines.stage_store import close_stage_store  # noqa: E402
from pipelines.translation_store import close_translation_store  # noqa: E402

from core.app_memory_stats import (  # noqa: E402
    MIB,
    EngineIdleStats,
    GcStats,
    GpuStats,
    MemoryStatsPayload,
    ProcessStats,
    TracemallocStats,
    _CacheManager,
    _MODEL_CACHE_CLEARERS,
    _PSUTIL_PROCESS,
    _REQUEST_CACHE_MANAGERS,
    _clear_all_caches,
    _collect_gc_stats,
    _collect_gpu_stats,
    _collect_memory_stats,
    _count_live_onnx_sessions,
    clear_enhancer_cache,
    clear_font_style_detector,
    clear_image_edit_cache,
    clear_inpainter_cache,
    clear_ocr_cache,
    clear_segmenter_cache,
    clear_translator_cache,
    get_detector_cache_size,
    get_inpainter_cache_size,
    get_ocr_cache_size,
    get_ocr_region_dedup_cache,
    get_segmenter_cache_size,
    get_translator_cache_size,
)
from core.gpu_probe import probe_gpu_runtime  # noqa: E402
from core.app_runtime_warmup import (  # noqa: E402
    PROFILES_WITHOUT_DLLS,
    _current_profile,
    _ensure_profile_runtime,
    _run_detector_smoke_test,
    _switch_to_cpu_profile,
    warmup_text_detection_model,
)
from core.app_settings import (  # noqa: E402
    DEFAULT_ALLOWED_ORIGINS,
    DESKTOP_APP_ORIGINS,
    LocalApiSettings,
    _CRASH_LOG_HANDLE,
    _allowed_hosts_for_port,
    _AnnouncingServer,
    _append_crash_log,
    _configure_crash_logging,
    _configure_stdio_utf8,
    _configure_torch_thread_limit,
    _env_flag,
    _install_parent_watchdog,
)
from core.config import get_config  # noqa: E402
from core.device import (  # noqa: E402
    build_device_payload,
    release_gpu_memory,
    release_onnx_gpu_memory,
    repair_profile_dlls,
    reset_device_runtime_cache,
    verify_profile_dlls,
)
from core.engine_idle import get_last_sweep_evicted, get_last_sweep_status  # noqa: E402
from core.threads import INTRA_OP_THREADS_ENV, env_thread_limit  # noqa: E402
from models.detection.errors import (  # noqa: E402
    DetectionModelCorruptedError,
    DetectionModelNotInstalledError,
)
from models.detection.factory import clear_detector_cache, get_detector  # noqa: E402
from pipelines.cache_manager import CacheManagerStats  # noqa: E402
from routers.ocr import CACHE_MANAGER as OCR_CACHE_MANAGER  # noqa: E402
from routers.translation import CACHE_MANAGER as TRANSLATION_CACHE_MANAGER  # noqa: E402

logger = logging.getLogger("mini-backend")

LOCAL_API_SESSION_HEADER: Final = "x-koma-local-session"
REQUEST_ID_HEADER: Final = "X-Koma-Request-Id"
REQUEST_ID_STATE_KEY: Final = "request_id"
CPU_FALLBACK_LOG_MARKER: Final = "runtime.falling_back_to_cpu"


def _request_id_from_state(request: Request) -> str | None:
    raw = getattr(request.state, REQUEST_ID_STATE_KEY, None)
    return raw if isinstance(raw, str) else None


def create_app(settings: LocalApiSettings) -> FastAPI:
    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        from models.execution import reset_inference_workers

        reset_inference_workers()
        if not settings.is_production and not tracemalloc.is_tracing():
            tracemalloc.start(25)
        _configure_torch_thread_limit()
        set_warmup_state(status="warming", profile=_current_profile())
        startup_warmup_task = asyncio.create_task(warmup_text_detection_model())
        set_startup_warmup_task(startup_warmup_task)
        from core.models_store import reconcile_models_on_startup

        def _safe_reconcile_models() -> None:
            try:
                reconcile_models_on_startup()
            except Exception as exc:  # noqa: BLE001
                logger.warning("models.startup_reconcile_failed", extra={"error": str(exc)})

        startup_reconcile_task = asyncio.create_task(asyncio.to_thread(_safe_reconcile_models))
        startup_sweep_task = asyncio.create_task(asyncio.to_thread(run_startup_sweep))
        idle_sweeper_task = asyncio.create_task(idle_sweeper_loop())
        set_idle_sweeper_task(idle_sweeper_task)
        temp_sweeper_task = asyncio.create_task(temp_sweeper_loop())
        try:
            yield
        finally:
            background_tasks = [
                startup_warmup_task,
                startup_reconcile_task,
                startup_sweep_task,
                idle_sweeper_task,
                temp_sweeper_task,
            ]
            for task in background_tasks:
                task.cancel()
            await asyncio.gather(*background_tasks, return_exceptions=True)
            set_startup_warmup_task(None)
            set_idle_sweeper_task(None)
            logger.info("engine_idle.sweeper_stopped")
            from models.execution import shutdown_inference_workers
            from models.translation.llama_server import shutdown_llama_server

            await shutdown_inference_workers()
            await asyncio.to_thread(shutdown_llama_server)
            collected = await asyncio.to_thread(_clear_all_caches)
            logger.info("shutdown.caches_released", extra={"collected_objects": collected})
            from services.http_client import close_shared_client

            await close_shared_client()
            try:
                await asyncio.to_thread(close_translation_store)
            except Exception:  # noqa: BLE001 — shutdown must not raise
                logger.warning("shutdown.translation_store_close_failed", exc_info=True)
            try:
                await asyncio.to_thread(close_stage_store)
            except Exception:  # noqa: BLE001 — shutdown must not raise
                logger.warning("shutdown.stage_store_close_failed", exc_info=True)
            if tracemalloc.is_tracing():
                tracemalloc.stop()

    app = FastAPI(title="KŌMA Studio - Mini Backend", version=APP_VERSION, lifespan=lifespan)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=list(settings.allowed_origins),
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=[
            "X-Koma-Batch-Id",
            "X-Dewatermark-Offset-X",
            "X-Dewatermark-Offset-Y",
            "X-Dewatermark-Match-Score",
            "X-Dewatermark-Status",
            "X-Dewatermark-Matches",
        ],
    )
    app.add_middleware(IpcGzipMiddleware)

    trusted_origins = frozenset(origin.lower() for origin in settings.allowed_origins)
    public_paths = settings.public_paths

    def _allow_unauthenticated_local_api() -> bool:
        return (
            ENVIRONMENT != "production"
            and os.getenv("KOMA_ALLOW_UNAUTHENTICATED_LOCAL_API", "").strip() == "1"
        )

    @app.middleware("http")
    async def enforce_local_api_session(
        request: Request, call_next: RequestResponseEndpoint
    ) -> Response:
        if request.url.path in public_paths:
            return await call_next(request)

        allow_unauth = _allow_unauthenticated_local_api()

        if not allow_unauth:
            host = (request.headers.get("host") or "").strip().lower()
            allowed_hosts = _allowed_hosts_for_port(
                _ACTIVE_PORT, is_production=settings.is_production
            )
            if host not in allowed_hosts:
                return JSONResponse(
                    status_code=403,
                    content={
                        "error": "Access is only allowed from the desktop application.",
                        "code": "LOCAL_API_HOST_REJECTED",
                    },
                )

        raw_origin = (request.headers.get("origin") or "").strip().rstrip("/")
        origin = raw_origin.lower()
        is_mcp_route = request.url.path in {"/mcp", "/mcp/config"}
        allow_mcp_cors = is_mcp_route and bool(raw_origin) and is_allowed_mcp_origin(raw_origin)

        def _with_mcp_cors(response: Response) -> Response:
            if allow_mcp_cors and "access-control-allow-origin" not in response.headers:
                response.headers["Access-Control-Allow-Origin"] = raw_origin
                response.headers["Vary"] = "Origin"
            return response

        if request.method == "OPTIONS":
            if origin in trusted_origins or origin in frozenset(
                o.lower() for o in DESKTOP_APP_ORIGINS
            ):
                return await call_next(request)
            if allow_mcp_cors:
                return Response(
                    status_code=204,
                    headers={
                        "Access-Control-Allow-Origin": raw_origin,
                        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
                        "Access-Control-Allow-Headers": f"Content-Type, {LOCAL_API_SESSION_HEADER}",
                        "Vary": "Origin",
                    },
                )
            return JSONResponse(
                status_code=403,
                content={
                    "error": "Cross-origin preflight rejected.",
                    "code": "LOCAL_API_ORIGIN_REJECTED",
                },
            )

        if allow_unauth:
            return _with_mcp_cors(await call_next(request))

        if not LOCAL_API_SESSION_SECRET:
            return _with_mcp_cors(
                JSONResponse(
                    status_code=403,
                    content={
                        "error": "Local API session secret is not configured.",
                        "code": "LOCAL_API_SESSION_SECRET_REQUIRED",
                    },
                )
            )

        provided = (request.headers.get(LOCAL_API_SESSION_HEADER) or "").strip()
        if not provided or not hmac.compare_digest(
            provided.encode("utf-8"), LOCAL_API_SESSION_SECRET.encode("utf-8")
        ):
            return _with_mcp_cors(
                JSONResponse(
                    status_code=403,
                    content={
                        "error": "Access is only allowed from the desktop application.",
                        "code": "LOCAL_API_SESSION_REQUIRED",
                    },
                )
            )
        return _with_mcp_cors(await call_next(request))

    @app.middleware("http")
    async def request_context_middleware(
        request: Request, call_next: RequestResponseEndpoint
    ) -> Response:
        request_id = uuid.uuid4().hex[:12]
        request.state.request_id = request_id
        token = set_request_id(request_id)
        started = time.perf_counter()
        status_code = 500
        try:
            response = await call_next(request)
            status_code = response.status_code
            response.headers[REQUEST_ID_HEADER] = request_id
            return response
        finally:
            logger.info(
                "http.request",
                extra={
                    "method": request.method,
                    "path": request.url.path,
                    "status": status_code,
                    "duration_ms": round((time.perf_counter() - started) * 1000, 1),
                    "request_id": request_id,
                },
            )
            reset_request_id(token)

    @app.exception_handler(Exception)
    async def unhandled_exception_handler(
        request: Request, exc: Exception
    ) -> JSONResponse:
        request_id = _request_id_from_state(request)
        logger.exception(
            "unhandled.error",
            extra={"request_id": request_id, "path": request.url.path},
        )
        chained_context = exc.__context__
        exc.__context__ = None
        try:
            detail = build_runtime_error_detail(
                error=exc,
                stage="unknown",
                model_key=None,
                used_gpu=False,
                log_path=get_log_file_path(),
            )
        finally:
            exc.__context__ = chained_context
        return JSONResponse(
            status_code=500,
            content={"detail": {**detail, "request_id": request_id}},
        )

    @app.get("/")
    async def root() -> dict[str, str]:
        return {"status": "online", "service": "KŌMA Studio Mini Backend"}

    @app.get("/health")
    async def health() -> dict[str, bool]:
        return {"healthy": True}

    @app.get("/ready")
    async def ready() -> JSONResponse:
        warmup = get_warmup_snapshot()
        complete = is_warmup_complete()
        return JSONResponse(
            status_code=200 if complete else 503,
            content={"ready": complete, "warmup": warmup},
        )

    @app.get("/device/info")
    async def device_info() -> dict[str, str | bool | float | None | list[str]]:
        return build_device_payload(get_device_info())

    @app.get("/memory/stats")
    async def memory_stats() -> MemoryStatsPayload:
        return await asyncio.to_thread(_collect_memory_stats)

    @app.post("/memory/clear-caches")
    async def clear_all_caches(only_if_idle: bool = False) -> dict[str, str | int]:
        if only_if_idle:
            active_count = get_execution_registry().active_count()
            if active_count > 0:
                return {
                    "status": "skipped_busy",
                    "collected_objects": 0,
                    "active_count": active_count,
                }
        collected = await asyncio.to_thread(_clear_all_caches)
        return {"status": "all_caches_cleared", "collected_objects": collected}

    @app.get("/execution/active")
    async def list_active_executions() -> dict[str, object]:
        executions = get_execution_registry().active_snapshots()
        return {
            "activeCount": len(executions),
            "executions": executions,
        }

    @app.post("/execution/cancel")
    async def cancel_active_executions(execution_id: str | None = None) -> dict[str, int]:
        from models.translation.llama_server import shutdown_llama_server

        signalled, remaining = get_execution_registry().cancel(execution_id)
        if execution_id is None:
            await asyncio.to_thread(shutdown_llama_server)
        return {
            "cancelled": signalled,
            "activeRemaining": remaining,
        }

    routers: tuple[APIRouter, ...] = (
        detection_router,
        cloud_tools_router,
        enhance_router,
        ingest_router,
        ocr_router,
        translation_router,
        segmentation_router,
        splitter_router,
        typography_router,
        inpainting_router,
        pipeline_router,
        export_router,
        font_style_router,
        model_install_router,
        model_downloads_router,
        diagnostics_router,
        cache_router,
        calibration_router,
        warmup_router,
        mcp_router,
        colorization_router,
        dewatermark_router,
    )
    for router in routers:
        app.include_router(router)  # type: ignore[arg-type]
    return app


_configure_stdio_utf8()
_configure_crash_logging()
configure_logging()
SETTINGS = LocalApiSettings.from_env()
LOCAL_API_SESSION_SECRET = SETTINGS.session_secret
ENVIRONMENT = SETTINGS.environment
_ACTIVE_PORT: int = SETTINGS.port
app = create_app(SETTINGS)


def set_active_port(port: int) -> None:
    global _ACTIVE_PORT
    _ACTIVE_PORT = port


def get_active_port() -> int:
    return _ACTIVE_PORT


def main() -> None:
    _install_parent_watchdog()
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        if sys.platform != "win32":
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind(("127.0.0.1", SETTINGS.port))
        sock.listen(2048)
        bound_port = int(sock.getsockname()[1])
        set_active_port(bound_port)
        sys.stdout.write(json.dumps({"event": "listening", "port": bound_port}) + "\n")
        sys.stdout.flush()
        logger.info("server.starting", extra={"host": "127.0.0.1", "port": bound_port})
        server = _AnnouncingServer(
            uvicorn.Config(
                app,
                host="127.0.0.1",
                port=bound_port,
                log_config=None,
                access_log=False,
            ),
            bound_port=bound_port,
            announced=True,
        )
        server.run(sockets=[sock])
    finally:
        sock.close()


if __name__ == "__main__":
    main()
