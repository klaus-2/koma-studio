from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
import pytest

from models.translation import llama_server_provision
from models.translation.errors import LocalModelError


def test_provisioning_modules_do_not_reference_github_api() -> None:
    backend_root = Path(__file__).resolve().parents[1]
    for rel in (
        Path("core/llama_runtime.py"),
        Path("models/translation/llama_server_provision.py"),
    ):
        source = (backend_root / rel).read_text(encoding="utf-8")
        assert "https://api.github.com" not in source


def test_ensure_llama_server_binary_uses_direct_cdn_only(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from models.translation import llama_server

    monkeypatch.setenv("KOMA_APP_DATA_DIR", str(tmp_path))
    monkeypatch.delenv("KOMA_LLAMA_SERVER_BIN", raising=False)
    monkeypatch.delenv("KOMA_DISABLE_AUTO_PROVISION", raising=False)
    monkeypatch.setattr(llama_server, "resolve_llama_server_binary", lambda: None)
    monkeypatch.setattr(
        llama_server_provision,
        "get_device_info",
        lambda: SimpleNamespace(has_gpu=False),
    )

    attempted_urls: list[str] = []

    def _fail_download(asset: dict[str, object], _target_dir: Path) -> Path:
        attempted_urls.append(str(asset["browser_download_url"]))
        raise RuntimeError("CDN offline")

    monkeypatch.setattr(llama_server_provision, "_download_and_extract", _fail_download)

    def _forbid_httpx(*_args: object, **_kwargs: object) -> object:
        raise AssertionError("httpx.Client should never be invoked for api.github.com")

    monkeypatch.setattr(llama_server_provision.httpx, "Client", _forbid_httpx)

    with pytest.raises(LocalModelError, match="direct CDN"):
        llama_server_provision.ensure_llama_server_binary(allow_download=True)

    assert attempted_urls
    assert all(url.startswith("https://github.com/ggml-org/llama.cpp/releases/download/") for url in attempted_urls)
