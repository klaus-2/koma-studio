from __future__ import annotations

import json
import logging
import os
import re
import sys
from contextvars import ContextVar, Token
from logging.handlers import RotatingFileHandler
from typing import Final

_RESERVED: Final = frozenset(
    logging.LogRecord("", 0, "", 0, "", None, None).__dict__
    | {"message": None, "asctime": None, "color_message": None}
)

MAX_LOG_BYTES: Final = 5 * 1024 * 1024
LOG_BACKUP_COUNT: Final = 5
RUNTIME_LOG_FILENAME: Final = "mini-backend-runtime.log"
LOG_DIR_ENV: Final = "MINI_BACKEND_LOG_DIR"
APP_DATA_DIR_ENV: Final = "KOMA_APP_DATA_DIR"

_log_file_path: str | None = None

_REQUEST_ID: ContextVar[str | None] = ContextVar("koma_request_id", default=None)


def set_request_id(request_id: str | None) -> Token[str | None]:
    """Bind the correlation id merged into every record of this call chain."""
    return _REQUEST_ID.set(request_id)


def reset_request_id(token: Token[str | None]) -> None:
    """Restore the binding captured by :func:`set_request_id`."""
    _REQUEST_ID.reset(token)


_SECRET_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\bsk-[A-Za-z0-9_-]{16,}\b"), "sk-***"),
    (re.compile(r"\bAIza[0-9A-Za-z_-]{20,}\b"), "AIza***"),
    (re.compile(r"\bhf_[A-Za-z0-9]{16,}\b"), "hf_***"),
    (re.compile(r"\bghp_[A-Za-z0-9]{20,}\b"), "ghp_***"),
    (re.compile(r"(?i)(Bearer\s+)[A-Za-z0-9._~+/-]{8,}=*"), r"\1***"),
    (re.compile(r"(?i)(x-koma-local-session[\"']?\s*[:=]\s*[\"']?)[^\s\"',}]+"), r"\1***"),
    (re.compile(r"(?i)((?:api_key|apiKey|deepl_api_key|libretranslate_api_key)[\"']?\s*[:=]\s*[\"']?)[^\s\"',}]+"), r"\1***"),
)


def redact_secrets(text: str) -> str:
    masked = text
    for pattern, repl in _SECRET_PATTERNS:
        masked = pattern.sub(repl, masked)
    return masked


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        payload: dict[str, object] = {
            "ts": self.formatTime(record, "%Y-%m-%dT%H:%M:%S%z"),
            "level": record.levelname,
            "logger": record.name,
            "msg": redact_secrets(record.getMessage()),
        }
        for k, v in record.__dict__.items():
            if k not in _RESERVED:
                payload[k] = redact_secrets(v) if isinstance(v, str) else v
        request_id = _REQUEST_ID.get()
        if request_id is not None and "request_id" not in payload:
            payload["request_id"] = request_id
        if record.exc_info:
            payload["exc"] = redact_secrets(self.formatException(record.exc_info))
        return (
            json.dumps(payload, default=str, ensure_ascii=False)
            .replace("<", "\\u003c")
            .replace(">", "\\u003e")
        )


def get_log_file_path() -> str | None:
    """Path of the rotating runtime log, or None when file logging is off."""
    return _log_file_path


def resolve_log_dir() -> str:
    """``MINI_BACKEND_LOG_DIR`` override, else ``{app-data}/logs``."""
    override = os.getenv(LOG_DIR_ENV, "").strip()
    if override:
        return override
    app_data = os.getenv(APP_DATA_DIR_ENV) or os.path.join(
        os.path.expanduser("~"), ".koma-studio"
    )
    return os.path.join(app_data, "logs")


def configure_logging(level: int = logging.INFO) -> None:
    global _log_file_path
    handler = logging.StreamHandler()
    handler.setFormatter(JsonFormatter())
    handlers: list[logging.Handler] = [handler]
    _log_file_path = None
    try:
        file_handler = _build_file_handler()
        if file_handler is not None:
            handlers.append(file_handler)
    except Exception as exc:  # fail-open: file logging must never break inference
        _warn_file_logging_off(f"dir {resolve_log_dir()}: {exc!r}")
    logging.basicConfig(level=level, handlers=handlers, force=True)
    try:
        _log_backend_startup()
    except Exception as exc:  # fail-open: startup diagnostics must never break startup
        _warn_stderr(f"startup diagnostics failed: {exc!r}\n")


def _log_backend_startup() -> None:
    """One lifecycle event per process: allowlisted env snapshot, no secrets."""
    from core.diagnostics import get_environment_snapshot

    logging.getLogger(__name__).info(
        "backend.startup",
        extra={"environment_snapshot": get_environment_snapshot()},
    )


def _build_file_handler() -> RotatingFileHandler | None:
    global _log_file_path
    log_dir = resolve_log_dir()
    os.makedirs(log_dir, exist_ok=True)
    log_path = os.path.join(log_dir, RUNTIME_LOG_FILENAME)
    file_handler = RotatingFileHandler(
        log_path,
        maxBytes=MAX_LOG_BYTES,
        backupCount=LOG_BACKUP_COUNT,
        encoding="utf-8",
    )
    file_handler.setFormatter(JsonFormatter())
    _log_file_path = log_path
    return file_handler


def _warn_file_logging_off(reason: str) -> None:
    _warn_stderr(f"runtime file logging disabled: {reason}\n")


def _warn_stderr(message: str) -> None:
    """One stderr line outside logging (the handlers may not be up yet)."""
    try:
        sys.stderr.write(message)
    except Exception:
        pass
