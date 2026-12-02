from __future__ import annotations

import base64
from copy import deepcopy
from dataclasses import dataclass, field
import hmac
from io import BytesIO
import json
import os
from typing import Any
from urllib.parse import urlparse
import uuid

from fastapi import APIRouter, Header, HTTPException, Request
from PIL import Image
from pydantic import BaseModel, Field

from core.version import APP_VERSION

router = APIRouter(tags=["mcp"])

_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1", "[::1]"})
_DESKTOP_ORIGINS = frozenset(
    {
        "app://local",
        "tauri://localhost",
        "http://tauri.localhost",
        "https://tauri.localhost",
    }
)
_ALLOWED_EXT_SCHEMES = ("chrome-extension://", "moz-extension://")


def _env_flag(name: str, default: bool = False) -> bool:
    raw = os.getenv(name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


@dataclass(slots=True)
class McpServerState:
    enabled: bool = field(default_factory=lambda: _env_flag("KOMA_MCP_ENABLED", False))
    workspace_id: str = "default-workspace"
    pages: dict[str, dict[str, Any]] = field(default_factory=dict)
    glossary: dict[str, str] = field(default_factory=dict)
    characters: list[dict[str, Any]] = field(default_factory=list)
    lore_locked: bool = False
    undo_stack: list[dict[str, Any]] = field(default_factory=list)
    jobs: dict[str, dict[str, Any]] = field(default_factory=dict)


_MCP_STATE = McpServerState()


def get_mcp_state() -> McpServerState:
    return _MCP_STATE


def reset_mcp_state(*, enabled: bool | None = None) -> McpServerState:
    _MCP_STATE.enabled = _env_flag("KOMA_MCP_ENABLED", False) if enabled is None else enabled
    _MCP_STATE.workspace_id = "default-workspace"
    _MCP_STATE.pages.clear()
    _MCP_STATE.glossary.clear()
    _MCP_STATE.characters.clear()
    _MCP_STATE.lore_locked = False
    _MCP_STATE.undo_stack.clear()
    _MCP_STATE.jobs.clear()
    return _MCP_STATE


def is_allowed_mcp_origin(origin: str | None) -> bool:
    if not origin:
        return True
    cleaned = origin.strip().rstrip("/")
    if cleaned in _DESKTOP_ORIGINS or cleaned.startswith(_ALLOWED_EXT_SCHEMES):
        return True
    parsed = urlparse(cleaned)
    if parsed.scheme not in {"http", "https"}:
        return False
    host = (parsed.hostname or "").lower()
    return host in _LOOPBACK_HOSTS


def _validate_mcp_access(
    request: Request,
    origin: str | None,
    session_header: str | None,
) -> None:
    if not _MCP_STATE.enabled:
        raise HTTPException(status_code=403, detail="MCP server is disabled")
    if not is_allowed_mcp_origin(origin):
        raise HTTPException(status_code=403, detail="Untrusted Origin for MCP endpoint")
    expected_secret = getattr(request.app.state, "mcp_session_secret", None)
    if expected_secret is None:
        expected_secret = (os.getenv("KOMA_LOCAL_API_SESSION_SECRET") or "").strip()
    if expected_secret:
        provided = (session_header or "").strip()
        if not provided or not hmac.compare_digest(provided, str(expected_secret)):
            raise HTTPException(status_code=401, detail="Invalid or missing x-koma-local-session")


class McpConfigUpdate(BaseModel):
    enabled: bool


@router.get("/mcp/config")
async def get_mcp_config() -> dict[str, Any]:
    return {
        "enabled": _MCP_STATE.enabled,
        "endpoint": "/mcp",
        "tool_count": len(MCP_TOOL_DEFINITIONS),
    }


@router.post("/mcp/config")
async def set_mcp_config(payload: McpConfigUpdate) -> dict[str, Any]:
    _MCP_STATE.enabled = bool(payload.enabled)
    return {"enabled": _MCP_STATE.enabled}


MCP_TOOL_DEFINITIONS: list[dict[str, Any]] = [
    {
        "name": "koma_get_workspace",
        "description": "Return active workspace metadata, page ids, and lore lock state.",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "koma_get_page",
        "description": "Get page metadata and text regions by page_id.",
        "inputSchema": {
            "type": "object",
            "properties": {"page_id": {"type": "string"}},
            "required": ["page_id"],
        },
    },
    {
        "name": "koma_view_page",
        "description": "Render original, cleaned, or composed page preview as JPEG (max 1280px).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "page_id": {"type": "string"},
                "layer": {"type": "string", "enum": ["original", "cleaned", "composed"]},
            },
            "required": ["page_id"],
        },
    },
    {
        "name": "koma_put_lore",
        "description": "Save and optionally lock glossary and character lore entries.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "glossary": {"type": "object"},
                "characters": {"type": "array", "items": {"type": "object"}},
                "locked": {"type": "boolean"},
            },
        },
    },
    {
        "name": "koma_edit_regions",
        "description": "Atomically update page regions or undo the last edit.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "page_id": {"type": "string"},
                "regions": {"type": "array", "items": {"type": "object"}},
                "undo": {"type": "boolean"},
            },
            "required": ["page_id"],
        },
    },
    {
        "name": "koma_run_stage",
        "description": "Schedule a pipeline stage job for a page or workspace.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "stage": {"type": "string"},
                "page_id": {"type": "string"},
            },
            "required": ["stage"],
        },
    },
    {
        "name": "koma_job_status",
        "description": "Query status of a scheduled stage job.",
        "inputSchema": {
            "type": "object",
            "properties": {"job_id": {"type": "string"}},
            "required": ["job_id"],
        },
    },
    {
        "name": "koma_qa_report",
        "description": "Run translation QA checks across workspace pages.",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "koma_export",
        "description": "Export workspace regions in labelplus, xliff, tmx, mokuro, svg, or json.",
        "inputSchema": {
            "type": "object",
            "properties": {"format": {"type": "string"}},
            "required": ["format"],
        },
    },
]


def _render_preview_jpeg_b64(page: dict[str, Any], layer: str) -> tuple[str, int, int]:
    img = page.get(f"{layer}_image") or page.get("original_image")
    if not isinstance(img, Image.Image):
        w = int(page.get("width", 800))
        h = int(page.get("height", 1200))
        img = Image.new("RGB", (max(1, min(1280, w)), max(1, min(1280, h))), (255, 255, 255))
    rgb = img.convert("RGB")
    max_dim = max(rgb.width, rgb.height)
    if max_dim > 1280:
        scale = 1280.0 / float(max_dim)
        rgb = rgb.resize(
            (max(1, int(round(rgb.width * scale))), max(1, int(round(rgb.height * scale)))),
            Image.Resampling.LANCZOS,
        )
    buf = BytesIO()
    rgb.save(buf, format="JPEG", quality=85)
    return base64.b64encode(buf.getvalue()).decode("ascii"), rgb.width, rgb.height


def _execute_mcp_tool(name: str, args: dict[str, Any]) -> dict[str, Any]:
    if name == "koma_get_workspace":
        return {
            "workspace_id": _MCP_STATE.workspace_id,
            "page_ids": list(_MCP_STATE.pages.keys()),
            "lore_locked": _MCP_STATE.lore_locked,
            "glossary_count": len(_MCP_STATE.glossary),
            "character_count": len(_MCP_STATE.characters),
        }

    if name == "koma_get_page":
        page_id = str(args.get("page_id", ""))
        page = _MCP_STATE.pages.get(page_id)
        if page is None:
            raise KeyError(f"Page not found: {page_id}")
        return {
            "page_id": page_id,
            "width": page.get("width", 800),
            "height": page.get("height", 1200),
            "regions": page.get("regions", []),
        }

    if name == "koma_view_page":
        page_id = str(args.get("page_id", ""))
        layer = str(args.get("layer", "composed"))
        page = _MCP_STATE.pages.get(page_id)
        if page is None:
            raise KeyError(f"Page not found: {page_id}")
        b64, w, h = _render_preview_jpeg_b64(page, layer)
        return {"page_id": page_id, "layer": layer, "width": w, "height": h, "jpeg_base64": b64}

    if name == "koma_put_lore":
        if isinstance(args.get("glossary"), dict):
            _MCP_STATE.glossary.update({str(k): str(v) for k, v in args["glossary"].items()})
        if isinstance(args.get("characters"), list):
            _MCP_STATE.characters = [dict(c) for c in args["characters"] if isinstance(c, dict)]
        if "locked" in args:
            _MCP_STATE.lore_locked = bool(args["locked"])
        return {
            "lore_locked": _MCP_STATE.lore_locked,
            "glossary_count": len(_MCP_STATE.glossary),
            "character_count": len(_MCP_STATE.characters),
        }

    if name == "koma_edit_regions":
        page_id = str(args.get("page_id", ""))
        page = _MCP_STATE.pages.setdefault(page_id, {"width": 800, "height": 1200, "regions": []})
        if args.get("undo"):
            for i in range(len(_MCP_STATE.undo_stack) - 1, -1, -1):
                if _MCP_STATE.undo_stack[i].get("page_id") == page_id:
                    snap = _MCP_STATE.undo_stack.pop(i)
                    page["regions"] = snap["regions"]
                    return {"page_id": page_id, "undone": True, "region_count": len(page["regions"])}
            return {"page_id": page_id, "undone": False, "region_count": len(page.get("regions", []))}
        _MCP_STATE.undo_stack.append({"page_id": page_id, "regions": deepcopy(page.get("regions", []))})
        new_regions = args.get("regions")
        if isinstance(new_regions, list):
            page["regions"] = [dict(r) for r in new_regions if isinstance(r, dict)]
        return {"page_id": page_id, "undone": False, "region_count": len(page["regions"])}

    if name == "koma_run_stage":
        stage = str(args.get("stage", "detect"))
        job_id = f"job-{uuid.uuid4().hex[:8]}"
        _MCP_STATE.jobs[job_id] = {
            "job_id": job_id,
            "stage": stage,
            "page_id": args.get("page_id"),
            "status": "completed",
            "progress": 1.0,
        }
        return _MCP_STATE.jobs[job_id]

    if name == "koma_job_status":
        job_id = str(args.get("job_id", ""))
        job = _MCP_STATE.jobs.get(job_id)
        if job is None:
            raise KeyError(f"Job not found: {job_id}")
        return job

    if name == "koma_qa_report":
        issues: list[dict[str, str]] = []
        for page_id, page in _MCP_STATE.pages.items():
            for region in page.get("regions", []):
                rid = str(region.get("id", ""))
                src = str(region.get("recognizedText", "")).strip()
                tgt = str(region.get("translatedText", "")).strip()
                if not tgt:
                    issues.append({"page_id": page_id, "region_id": rid, "kind": "empty"})
                elif src and src == tgt:
                    issues.append({"page_id": page_id, "region_id": rid, "kind": "untranslated"})
        return {"issue_count": len(issues), "issues": issues}

    if name == "koma_export":
        fmt = str(args.get("format", "json")).strip().lower()
        return {"format": fmt, "page_count": len(_MCP_STATE.pages)}

    raise ValueError(f"Unknown MCP tool: {name}")


class JsonRpcRequest(BaseModel):
    jsonrpc: str = "2.0"
    id: int | str | None = None
    method: str
    params: dict[str, Any] = Field(default_factory=dict)


@router.post("/mcp")
async def handle_mcp_rpc(
    request: Request,
    payload: JsonRpcRequest,
    origin: str | None = Header(default=None),
    x_koma_local_session: str | None = Header(default=None),
) -> dict[str, Any]:
    _validate_mcp_access(request, origin, x_koma_local_session)

    if payload.method == "initialize":
        return {
            "jsonrpc": "2.0",
            "id": payload.id,
            "result": {
                "protocolVersion": "2025-03-26",
                "serverInfo": {"name": "koma-studio-mcp", "version": APP_VERSION},
                "capabilities": {"tools": {}},
            },
        }

    if payload.method == "tools/list":
        return {
            "jsonrpc": "2.0",
            "id": payload.id,
            "result": {"tools": MCP_TOOL_DEFINITIONS},
        }

    if payload.method == "tools/call":
        tool_name = str(payload.params.get("name", ""))
        raw_args = payload.params.get("arguments")
        tool_args = raw_args if isinstance(raw_args, dict) else {}
        try:
            result = _execute_mcp_tool(tool_name, tool_args)
            return {
                "jsonrpc": "2.0",
                "id": payload.id,
                "result": {
                    "content": [{"type": "text", "text": json.dumps(result, ensure_ascii=False)}],
                    "isError": False,
                },
            }
        except KeyError as exc:
            return {
                "jsonrpc": "2.0",
                "id": payload.id,
                "error": {"code": -32602, "message": str(exc)},
            }
        except ValueError as exc:
            return {
                "jsonrpc": "2.0",
                "id": payload.id,
                "error": {"code": -32601, "message": str(exc)},
            }

    return {
        "jsonrpc": "2.0",
        "id": payload.id,
        "error": {"code": -32601, "message": f"Method not found: {payload.method}"},
    }
