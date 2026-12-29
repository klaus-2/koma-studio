from __future__ import annotations

import asyncio
import base64
from copy import deepcopy
from dataclasses import dataclass, field
import hmac
from io import BytesIO
import json
import os
import re
import threading
from typing import Any
from urllib.parse import urlparse

from fastapi import APIRouter, Header, HTTPException, Request, Response
from PIL import Image
from pydantic import BaseModel, Field

from core.version import APP_VERSION
from pipelines.translation_qa import (
    audit_chapter_name_consistency,
    run_translation_qa,
)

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
_MCP_STATE_LOCK = threading.Lock()

_MAX_MCP_PAGES = 500
_MAX_MCP_REGIONS_PER_PAGE = 500
_MAX_MCP_GLOSSARY_TERMS = 500
_MAX_MCP_CHARACTERS = 500
_MAX_MCP_GLOSSARY_TERM_LEN = 200
_MAX_MCP_UNDO_STACK = 100
_MAX_QA_ISSUES = 500
_MAX_QA_GLOSSARY_CHECKS = 50_000

_QA_FLAG_NOTE_HINTS: dict[str, tuple[str, ...]] = {
    "empty": ("Tradução vazia", "vazia"),
    "identical": ("igual à origem",),
    "foreign_residue": ("Resíduo do idioma", "Resíduo"),
    "repeated_word": ("eco do modelo", "Eco do modelo"),
    "length_ratio": ("Comprimento suspeito",),
    "LINE_COUNT_MISMATCH": ("Quebras de linha divergentes",),
    "PUNCTUATION_MISMATCH": ("Pontuação terminal divergente",),
}


def _note_for_qa_flag(flag: str, notes: tuple[str, ...]) -> str:
    hints = _QA_FLAG_NOTE_HINTS.get(flag, ())
    for note in notes:
        if any(hint in note for hint in hints):
            return note
    return flag


def _compile_glossary_patterns(
    glossary: dict[str, str],
) -> list[tuple[str, str, re.Pattern[str], re.Pattern[str]]]:
    compiled: list[tuple[str, str, re.Pattern[str], re.Pattern[str]]] = []
    for raw_source, raw_target in list(glossary.items())[:_MAX_MCP_GLOSSARY_TERMS]:
        source = str(raw_source).strip()
        target = str(raw_target).strip()
        if not source or not target:
            continue
        if len(source) > _MAX_MCP_GLOSSARY_TERM_LEN or len(target) > _MAX_MCP_GLOSSARY_TERM_LEN:
            continue
        compiled.append(
            (
                source,
                target,
                re.compile(rf"(?<!\w){re.escape(source)}(?!\w)", re.IGNORECASE),
                re.compile(rf"(?<!\w){re.escape(target)}(?!\w)", re.IGNORECASE),
            )
        )
    return compiled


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


_UNIMPLEMENTED_MCP_TOOLS = frozenset({"koma_run_stage", "koma_export"})


class _McpToolNotImplementedError(Exception):
    """Raised when an MCP tool is declared for contract stability but not wired."""


def _validate_mcp_origin_and_session(
    request: Request,
    origin: str | None,
    session_header: str | None,
) -> None:
    if not is_allowed_mcp_origin(origin):
        raise HTTPException(status_code=403, detail="Untrusted Origin for MCP endpoint")
    expected_secret = getattr(request.app.state, "mcp_session_secret", None)
    if expected_secret is None:
        expected_secret = (os.getenv("KOMA_LOCAL_API_SESSION_SECRET") or "").strip()
    if expected_secret:
        provided = (session_header or "").strip()
        if not provided or not hmac.compare_digest(provided, str(expected_secret)):
            raise HTTPException(status_code=401, detail="Invalid or missing x-koma-local-session")


def _validate_mcp_access(
    request: Request,
    origin: str | None,
    session_header: str | None,
) -> None:
    if not _MCP_STATE.enabled:
        raise HTTPException(status_code=403, detail="MCP server is disabled")
    _validate_mcp_origin_and_session(request, origin, session_header)


class McpConfigUpdate(BaseModel):
    enabled: bool


@router.get("/mcp/config")
async def get_mcp_config(
    request: Request,
    origin: str | None = Header(default=None),
    x_koma_local_session: str | None = Header(default=None),
) -> dict[str, Any]:
    _validate_mcp_origin_and_session(request, origin, x_koma_local_session)
    return {
        "enabled": _MCP_STATE.enabled,
        "endpoint": "/mcp",
        "tool_count": len(MCP_TOOL_DEFINITIONS),
        "unimplemented_tools": sorted(_UNIMPLEMENTED_MCP_TOOLS),
    }


@router.post("/mcp/config")
async def set_mcp_config(
    request: Request,
    payload: McpConfigUpdate,
    origin: str | None = Header(default=None),
    x_koma_local_session: str | None = Header(default=None),
) -> dict[str, Any]:
    _validate_mcp_origin_and_session(request, origin, x_koma_local_session)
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
        "description": (
            "Unimplemented: fails closed until pipeline stage execution and "
            "workspace ingest are wired to the MCP server."
        ),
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
        "description": (
            "Query status of a scheduled stage job (no jobs are created while "
            "koma_run_stage is unimplemented)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {"job_id": {"type": "string"}},
            "required": ["job_id"],
        },
    },
    {
        "name": "koma_qa_report",
        "description": "Run translation QA checks (empty, residue, echo, structure, glossary, name consistency) across MCP pages.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "target_language": {"type": "string"},
            },
        },
    },
    {
        "name": "koma_export",
        "description": (
            "Unimplemented: fails closed until workspace export is wired to "
            "the MCP server."
        ),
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
            incoming_glossary: dict[str, str] = {}
            for raw_k, raw_v in args["glossary"].items():
                key = str(raw_k)
                val = str(raw_v)
                if len(key) > _MAX_MCP_GLOSSARY_TERM_LEN or len(val) > _MAX_MCP_GLOSSARY_TERM_LEN:
                    raise KeyError(
                        f"Glossary term exceeds maximum length ({_MAX_MCP_GLOSSARY_TERM_LEN})"
                    )
                incoming_glossary[key] = val
            projected_keys = set(_MCP_STATE.glossary.keys()) | set(incoming_glossary.keys())
            if len(projected_keys) > _MAX_MCP_GLOSSARY_TERMS:
                raise KeyError(
                    f"Glossary exceeds maximum allowed terms ({_MAX_MCP_GLOSSARY_TERMS})"
                )
            _MCP_STATE.glossary.update(incoming_glossary)
        if isinstance(args.get("characters"), list):
            characters = [dict(c) for c in args["characters"] if isinstance(c, dict)]
            if len(characters) > _MAX_MCP_CHARACTERS:
                raise KeyError(
                    f"Characters exceed maximum allowed entries ({_MAX_MCP_CHARACTERS})"
                )
            _MCP_STATE.characters = characters
        if "locked" in args:
            _MCP_STATE.lore_locked = bool(args["locked"])
        return {
            "lore_locked": _MCP_STATE.lore_locked,
            "glossary_count": len(_MCP_STATE.glossary),
            "character_count": len(_MCP_STATE.characters),
        }

    if name == "koma_edit_regions":
        page_id = str(args.get("page_id", ""))
        if page_id not in _MCP_STATE.pages and len(_MCP_STATE.pages) >= _MAX_MCP_PAGES:
            raise KeyError(f"Workspace exceeds maximum allowed pages ({_MAX_MCP_PAGES})")
        new_regions = args.get("regions")
        if isinstance(new_regions, list) and len(new_regions) > _MAX_MCP_REGIONS_PER_PAGE:
            raise KeyError(
                f"Page regions exceed maximum allowed count ({_MAX_MCP_REGIONS_PER_PAGE})"
            )
        page = _MCP_STATE.pages.setdefault(page_id, {"width": 800, "height": 1200, "regions": []})
        if args.get("undo"):
            for i in range(len(_MCP_STATE.undo_stack) - 1, -1, -1):
                if _MCP_STATE.undo_stack[i].get("page_id") == page_id:
                    snap = _MCP_STATE.undo_stack.pop(i)
                    page["regions"] = snap["regions"]
                    return {"page_id": page_id, "undone": True, "region_count": len(page["regions"])}
            return {"page_id": page_id, "undone": False, "region_count": len(page.get("regions", []))}
        _MCP_STATE.undo_stack.append({"page_id": page_id, "regions": deepcopy(page.get("regions", []))})
        if len(_MCP_STATE.undo_stack) > _MAX_MCP_UNDO_STACK:
            del _MCP_STATE.undo_stack[:-_MAX_MCP_UNDO_STACK]
        if isinstance(new_regions, list):
            page["regions"] = [dict(r) for r in new_regions if isinstance(r, dict)]
        return {"page_id": page_id, "undone": False, "region_count": len(page["regions"])}

    if name == "koma_run_stage":
        raise _McpToolNotImplementedError(
            "koma_run_stage is not implemented: pipeline stage execution and page ingest are not wired to the MCP server."
        )

    if name == "koma_job_status":
        job_id = str(args.get("job_id", ""))
        job = _MCP_STATE.jobs.get(job_id)
        if job is None:
            raise KeyError(f"Job not found: {job_id}")
        return job

    if name == "koma_qa_report":
        target_language = str(args.get("target_language") or "en").strip() or "en"
        pages_snapshot, glossary_snapshot, input_truncated = _snapshot_qa_inputs()
        return _evaluate_qa_report(
            pages_snapshot, glossary_snapshot, target_language, input_truncated
        )

    if name == "koma_export":
        raise _McpToolNotImplementedError(
            "koma_export is not implemented: workspace export is not wired to the MCP server."
        )

    raise ValueError(f"Unknown MCP tool: {name}")


def _snapshot_qa_inputs() -> tuple[list[tuple[str, list[dict[str, Any]]]], dict[str, str], bool]:
    input_truncated = (
        len(_MCP_STATE.pages) > _MAX_MCP_PAGES
        or len(_MCP_STATE.glossary) > _MAX_MCP_GLOSSARY_TERMS
    )
    pages_snapshot: list[tuple[str, list[dict[str, Any]]]] = []
    for page_id, page in list(_MCP_STATE.pages.items())[:_MAX_MCP_PAGES]:
        raw_regions = page.get("regions", [])
        if len(raw_regions) > _MAX_MCP_REGIONS_PER_PAGE:
            input_truncated = True
        pages_snapshot.append(
            (
                page_id,
                [dict(r) for r in raw_regions[:_MAX_MCP_REGIONS_PER_PAGE] if isinstance(r, dict)],
            )
        )
    glossary_snapshot = dict(list(_MCP_STATE.glossary.items())[:_MAX_MCP_GLOSSARY_TERMS])
    return pages_snapshot, glossary_snapshot, input_truncated


def _evaluate_qa_report(
    pages_snapshot: list[tuple[str, list[dict[str, Any]]]],
    glossary_snapshot: dict[str, str],
    target_language: str,
    input_truncated: bool,
) -> dict[str, Any]:
    glossary_patterns = _compile_glossary_patterns(glossary_snapshot)
    issues: list[dict[str, str]] = []
    truncated = input_truncated
    glossary_checks_remaining = _MAX_QA_GLOSSARY_CHECKS
    consistency_items: list[tuple[str, str, str]] = []
    item_meta: dict[str, tuple[str, str]] = {}

    def _append_issue(entry: dict[str, str]) -> bool:
        nonlocal truncated
        if len(issues) >= _MAX_QA_ISSUES:
            truncated = True
            return False
        issues.append(entry)
        return True

    for page_id, regions in pages_snapshot:
        for region in regions:
            rid = str(region.get("id", ""))
            src = str(region.get("recognizedText", "")).strip()
            tgt = str(region.get("translatedText", "")).strip()
            mode = str(region.get("translationMode") or "dialogue")
            raw_role = region.get("role")
            role = str(raw_role).strip() if isinstance(raw_role, str) and raw_role.strip() else None

            if not tgt and not src:
                if not _append_issue(
                    {
                        "page_id": page_id,
                        "region_id": rid,
                        "kind": "empty",
                        "note": "Empty source and translation.",
                    }
                ):
                    break
                continue

            outcome = run_translation_qa(
                src,
                tgt,
                target_language=target_language,
                translation_mode=mode,
                region_role=role,
                check_structure=True,
                allow_echo_repair=False,
            )
            for flag in sorted(outcome.flags):
                if not _append_issue(
                    {
                        "page_id": page_id,
                        "region_id": rid,
                        "kind": flag,
                        "note": _note_for_qa_flag(flag, outcome.notes),
                    }
                ):
                    break

            if src and tgt and tgt == src and "identical" not in outcome.flags and not truncated:
                if not _append_issue(
                    {
                        "page_id": page_id,
                        "region_id": rid,
                        "kind": "untranslated",
                        "note": "Translation matches source text verbatim.",
                    }
                ):
                    break

            if src and tgt and glossary_patterns and not truncated:
                for term_src, term_tgt, src_re, tgt_re in glossary_patterns:
                    if glossary_checks_remaining <= 0:
                        truncated = True
                        break
                    glossary_checks_remaining -= 1
                    if src_re.search(src) and not tgt_re.search(tgt):
                        if not _append_issue(
                            {
                                "page_id": page_id,
                                "region_id": rid,
                                "kind": "glossary_missing",
                                "note": (
                                    f"NT: Glossário: termo '{term_src}' ausente"
                                    f" (esperado '{term_tgt}')"
                                ),
                            }
                        ):
                            break

            if src and tgt:
                item_key = f"item-{len(consistency_items)}"
                consistency_items.append((item_key, src, tgt))
                item_meta[item_key] = (page_id, rid)

            if truncated:
                break

        if truncated:
            break

    if not truncated and consistency_items:
        for finding in audit_chapter_name_consistency(consistency_items):
            page_id, rid = item_meta.get(finding.divergent_id, ("", finding.divergent_id))
            if not _append_issue(
                {
                    "page_id": page_id,
                    "region_id": rid,
                    "kind": "name_inconsistency",
                    "note": (
                        f"Inconsistent rendering for '{finding.source_term}': "
                        f"'{finding.divergent_text}' vs majority '{finding.majority_rendering}'."
                    ),
                }
            ):
                break

    return {
        "issue_count": len(issues),
        "issues": issues,
        "target_language": target_language,
        "truncated": truncated,
    }


class JsonRpcRequest(BaseModel):
    jsonrpc: str = "2.0"
    id: int | str | None = None
    method: str
    params: dict[str, Any] = Field(default_factory=dict)


def _execute_mcp_tool_locked(name: str, args: dict[str, Any]) -> dict[str, Any]:
    if name == "koma_qa_report":
        target_language = str(args.get("target_language") or "en").strip() or "en"
        with _MCP_STATE_LOCK:
            pages_snapshot, glossary_snapshot, input_truncated = _snapshot_qa_inputs()
        return _evaluate_qa_report(
            pages_snapshot, glossary_snapshot, target_language, input_truncated
        )
    with _MCP_STATE_LOCK:
        return _execute_mcp_tool(name, args)


@router.post("/mcp", response_model=None)
async def handle_mcp_rpc(
    request: Request,
    payload: JsonRpcRequest,
    origin: str | None = Header(default=None),
    x_koma_local_session: str | None = Header(default=None),
) -> dict[str, Any] | Response:
    _validate_mcp_access(request, origin, x_koma_local_session)

    if payload.id is None and payload.method.startswith("notifications/"):
        return Response(status_code=202)

    if payload.method == "ping":
        return {"jsonrpc": "2.0", "id": payload.id, "result": {}}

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
            result = await asyncio.to_thread(_execute_mcp_tool_locked, tool_name, tool_args)
            return {
                "jsonrpc": "2.0",
                "id": payload.id,
                "result": {
                    "content": [{"type": "text", "text": json.dumps(result, ensure_ascii=False)}],
                    "isError": False,
                },
            }
        except _McpToolNotImplementedError as exc:
            return {
                "jsonrpc": "2.0",
                "id": payload.id,
                "result": {
                    "content": [
                        {
                            "type": "text",
                            "text": json.dumps(
                                {
                                    "error": str(exc),
                                    "code": "NOT_IMPLEMENTED",
                                    "tool": tool_name,
                                },
                                ensure_ascii=False,
                            ),
                        }
                    ],
                    "isError": True,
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
