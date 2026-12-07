from __future__ import annotations

import ipaddress
from urllib.error import URLError
from urllib.parse import urljoin, urlsplit
from urllib.request import HTTPRedirectHandler, Request

ALLOWED_MODEL_DOWNLOAD_HOSTS: tuple[str, ...] = (
    "huggingface.co",
    "hf.co",
    "modelscope.cn",
    "github.com",
    "githubusercontent.com",
)
MAX_DOWNLOAD_REDIRECTS = 5


class DownloadUrlPolicyError(ValueError):
    """Raised when a model download URL violates the HTTPS host/redirect policy."""


def is_allowed_model_download_host(host: str) -> bool:
    normalized = host.strip().rstrip(".").lower()
    if not normalized:
        return False
    try:
        ipaddress.ip_address(normalized)
        return False
    except ValueError:
        pass
    return any(
        normalized == suffix or normalized.endswith(f".{suffix}")
        for suffix in ALLOWED_MODEL_DOWNLOAD_HOSTS
    )


def validate_download_url(value: str) -> str:
    raw = value.strip()
    if not raw:
        raise DownloadUrlPolicyError("Model download URL is required.")

    parts = urlsplit(raw)
    if parts.scheme.lower() != "https":
        raise DownloadUrlPolicyError(
            "Model downloads are restricted to approved HTTPS model providers."
        )
    if parts.username is not None or parts.password is not None:
        raise DownloadUrlPolicyError("Model download URL must not contain credentials.")
    if parts.fragment:
        raise DownloadUrlPolicyError("Model download URL must not contain a fragment.")
    try:
        port = parts.port
    except ValueError as exc:
        raise DownloadUrlPolicyError("Model download URL has an invalid port.") from exc
    if port not in (None, 443):
        raise DownloadUrlPolicyError("Model download URL must use default HTTPS port 443.")

    host = (parts.hostname or "").strip().lower()
    if not is_allowed_model_download_host(host):
        raise DownloadUrlPolicyError(
            f"Model download host '{host}' is not on the approved provider allowlist."
        )

    return raw


class SafeRedirectHandler(HTTPRedirectHandler):
    """Revalidates every HTTP redirect hop against the model download URL policy."""

    def redirect_request(
        self,
        req: Request,
        fp: object,
        code: int,
        msg: str,
        headers: object,
        newurl: str,
    ) -> Request | None:
        hops = int(getattr(req, "_koma_redirect_count", 0)) + 1
        if hops > MAX_DOWNLOAD_REDIRECTS:
            raise URLError("Model download exceeded the redirect limit.")

        resolved_url = urljoin(req.full_url, newurl)
        try:
            validated_url = validate_download_url(resolved_url)
        except DownloadUrlPolicyError as exc:
            raise URLError(f"Model download redirect left the approved origins: {exc}") from exc

        redirected = super().redirect_request(req, fp, code, msg, headers, validated_url)
        if redirected is not None:
            setattr(redirected, "_koma_redirect_count", hops)
        return redirected
