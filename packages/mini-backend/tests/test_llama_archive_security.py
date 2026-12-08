from __future__ import annotations

import hashlib
import io
import stat
import sys
import tarfile
import zipfile
from collections.abc import Callable
from pathlib import Path

import httpx
import pytest

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from core import llama_archive
from core.llama_archive import LlamaArchiveError
from core.url_policy import DownloadUrlPolicyError

PINNED_NAME = "llama-b12651-bin-win-cpu-x64.zip"
PINNED_URL = (
    "https://github.com/ggml-org/llama.cpp/releases/download/b12651/"
    + PINNED_NAME
)


def _digest(payload: bytes) -> str:
    return hashlib.sha256(payload).hexdigest()


_REAL_HTTPX_CLIENT = httpx.Client


def _mock_client(
    handler: Callable[[httpx.Request], httpx.Response],
) -> Callable[..., httpx.Client]:
    def factory(*_args: object, **_kwargs: object) -> httpx.Client:
        return _REAL_HTTPX_CLIENT(
            transport=httpx.MockTransport(handler),
            follow_redirects=False,
        )

    return factory


def _zip_bytes(members: list[tuple[str, bytes]], *, symlink: str | None = None) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for name, payload in members:
            archive.writestr(name, payload)
        if symlink is not None:
            info = zipfile.ZipInfo(symlink)
            info.external_attr = (stat.S_IFLNK | 0o777) << 16
            archive.writestr(info, b"llama.dll")
    return buffer.getvalue()


def _tar_bytes(
    members: list[tuple[str, bytes]],
    *,
    symlink: tuple[str, str] | None = None,
    hardlink: tuple[str, str] | None = None,
    fifo: str | None = None,
) -> bytes:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        for name, payload in members:
            info = tarfile.TarInfo(name)
            info.size = len(payload)
            archive.addfile(info, io.BytesIO(payload))
        if symlink is not None:
            info = tarfile.TarInfo(symlink[0])
            info.type = tarfile.SYMTYPE
            info.linkname = symlink[1]
            archive.addfile(info)
        if hardlink is not None:
            info = tarfile.TarInfo(hardlink[0])
            info.type = tarfile.LNKTYPE
            info.linkname = hardlink[1]
            archive.addfile(info)
        if fifo is not None:
            info = tarfile.TarInfo(fifo)
            info.type = tarfile.FIFOTYPE
            archive.addfile(info)
    return buffer.getvalue()


def test_unknown_asset_fails_closed() -> None:
    with pytest.raises(LlamaArchiveError, match="No pinned SHA-256"):
        llama_archive.expected_asset_sha256("llama-b12651-bin-win-avx2-x64.zip")


def test_valid_digest_downloads_and_extracts(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    payload = _zip_bytes([("bin/llama.dll", b"llama"), ("readme.txt", b"notes")])
    monkeypatch.setitem(llama_archive.LLAMA_CPP_ASSET_SHA256, PINNED_NAME, _digest(payload))

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url == PINNED_URL
        return httpx.Response(200, content=payload)

    monkeypatch.setattr(llama_archive.httpx, "Client", _mock_client(handler))
    archive_path = tmp_path / PINNED_NAME
    llama_archive.download_pinned_archive(
        PINNED_NAME,
        PINNED_URL,
        archive_path,
        timeout_seconds=5,
    )
    dest = tmp_path / "libs"
    dest.mkdir()
    count = llama_archive.extract_zip_members(
        archive_path,
        dest,
        include=lambda member: member.filename.endswith(".dll"),
        flatten=True,
    )
    assert count == 1
    assert (dest / "llama.dll").read_bytes() == b"llama"
    assert not (dest / "readme.txt").exists()


def test_tampered_archive_is_rejected_before_extraction(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    payload = _zip_bytes([("llama.dll", b"tampered")])
    monkeypatch.setitem(
        llama_archive.LLAMA_CPP_ASSET_SHA256,
        PINNED_NAME,
        "0" * 64,
    )

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=payload)

    monkeypatch.setattr(llama_archive.httpx, "Client", _mock_client(handler))
    archive_path = tmp_path / PINNED_NAME
    with pytest.raises(LlamaArchiveError, match="SHA-256 mismatch"):
        llama_archive.download_pinned_archive(
            PINNED_NAME,
            PINNED_URL,
            archive_path,
            timeout_seconds=5,
        )
    assert not archive_path.exists()


def test_disallowed_initial_url_is_rejected(tmp_path: Path) -> None:
    with pytest.raises(DownloadUrlPolicyError):
        llama_archive.download_pinned_archive(
            PINNED_NAME,
            "http://github.com/ggml-org/llama.cpp/releases/download/b12651/" + PINNED_NAME,
            tmp_path / PINNED_NAME,
            timeout_seconds=5,
        )


def test_disallowed_redirect_is_rejected(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.host == "github.com":
            return httpx.Response(302, headers={"location": "https://evil.example/llama.zip"})
        raise AssertionError("disallowed redirect was followed")

    monkeypatch.setattr(llama_archive.httpx, "Client", _mock_client(handler))
    with pytest.raises(DownloadUrlPolicyError):
        llama_archive.download_pinned_archive(
            PINNED_NAME,
            PINNED_URL,
            tmp_path / PINNED_NAME,
            timeout_seconds=5,
        )


def test_too_many_redirects_are_rejected(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        nxt = str(request.url).rstrip("/") + "/next"
        return httpx.Response(302, headers={"location": nxt})

    monkeypatch.setattr(llama_archive.httpx, "Client", _mock_client(handler))
    with pytest.raises(LlamaArchiveError, match="redirect limit"):
        llama_archive.download_pinned_archive(
            PINNED_NAME,
            "https://github.com/ggml-org/start",
            tmp_path / PINNED_NAME,
            timeout_seconds=5,
        )


@pytest.mark.parametrize(
    "member_name",
    ["../escape.dll", "../libs_evil/x.dll", "/tmp/evil.dll", "C:/evil.dll"],
)
def test_zip_slip_is_rejected(tmp_path: Path, member_name: str) -> None:
    archive_path = tmp_path / "bad.zip"
    archive_path.write_bytes(_zip_bytes([(member_name, b"bad")]))
    with pytest.raises(LlamaArchiveError, match="Unsafe archive member"):
        llama_archive.extract_zip_members(archive_path, tmp_path / "out")


def test_zip_symlink_is_rejected(tmp_path: Path) -> None:
    archive_path = tmp_path / "link.zip"
    archive_path.write_bytes(_zip_bytes([], symlink="llama.dll"))
    with pytest.raises(LlamaArchiveError, match="symlink"):
        llama_archive.extract_zip_members(archive_path, tmp_path / "out")


@pytest.mark.parametrize(
    "member_name",
    ["../escape.so", "/tmp/evil.so"],
)
def test_tar_slip_is_rejected(tmp_path: Path, member_name: str) -> None:
    archive_path = tmp_path / "bad.tar.gz"
    archive_path.write_bytes(_tar_bytes([(member_name, b"bad")]))
    with pytest.raises(LlamaArchiveError, match="Unsafe archive member"):
        llama_archive.extract_tar_members(archive_path, tmp_path / "out")


def test_tar_special_members_are_rejected(tmp_path: Path) -> None:
    outside = tmp_path / "outside"
    cases = [
        _tar_bytes([], symlink=("libllama.so", "../outside.so")),
        _tar_bytes([("llama.so", b"body")], hardlink=("llama-link.so", "llama.so")),
        _tar_bytes([], fifo="llama.fifo"),
    ]
    for index, payload in enumerate(cases):
        archive_path = tmp_path / f"special-{index}.tar.gz"
        archive_path.write_bytes(payload)
        with pytest.raises(LlamaArchiveError, match="special member"):
            llama_archive.extract_tar_members(archive_path, outside)


def test_same_directory_shared_lib_symlink_is_allowed(tmp_path: Path) -> None:
    archive_path = tmp_path / "libs.tar.gz"
    archive_path.write_bytes(
        _tar_bytes(
            [("libllama.so.0", b"library")],
            symlink=("libllama.so", "libllama.so.0"),
        )
    )
    dest = tmp_path / "out"
    count = llama_archive.extract_tar_members(
        archive_path,
        dest,
        flatten=True,
        same_dir_symlink=lambda member: member.issym() and ".so" in member.name,
    )
    assert count == 2
    assert (dest / "libllama.so").is_symlink()
    assert (dest / "libllama.so").read_bytes() == b"library"


def test_all_platform_candidates_have_pinned_sha256(monkeypatch: pytest.MonkeyPatch) -> None:
    from core import llama_runtime
    from models.translation import llama_server_provision

    for plat in ("win32", "darwin", "linux"):
        for arch in ("x86_64", "AMD64", "arm64", "aarch64"):
            monkeypatch.setattr(llama_runtime.sys, "platform", plat)
            monkeypatch.setattr(llama_runtime.platform, "machine", lambda a=arch: a)
            monkeypatch.setattr(llama_server_provision.sys, "platform", plat)
            monkeypatch.setattr(llama_server_provision.platform, "machine", lambda a=arch: a)
            for prefer_gpu in (False, True):
                rt_candidates = llama_runtime._direct_release_candidates(
                    llama_archive.LLAMA_CPP_RELEASE_TAG, prefer_gpu=prefer_gpu
                )
                srv_candidates = llama_server_provision._direct_release_candidates(
                    llama_archive.LLAMA_CPP_RELEASE_TAG, prefer_gpu=prefer_gpu
                )
                assert rt_candidates
                assert srv_candidates
                for _tag, asset in rt_candidates:
                    digest = llama_archive.expected_asset_sha256(str(asset["name"]))
                    assert len(digest) == 64
                    assert all(ch in "0123456789abcdef" for ch in digest)
                for asset in srv_candidates:
                    digest = llama_archive.expected_asset_sha256(str(asset["name"]))
                    assert len(digest) == 64
                    assert all(ch in "0123456789abcdef" for ch in digest)


def test_unpinned_asset_fails_before_opening_http_client(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def _must_not_open(*_args: object, **_kwargs: object) -> httpx.Client:
        raise AssertionError("HTTP client should not be opened for unpinned asset")

    monkeypatch.setattr(llama_archive.httpx, "Client", _must_not_open)
    with pytest.raises(LlamaArchiveError, match="No pinned SHA-256"):
        llama_archive.download_pinned_archive(
            "llama-b12651-bin-unpinned.zip",
            PINNED_URL,
            tmp_path / "unpinned.zip",
            timeout_seconds=5,
        )


def test_redirect_without_location_raises_and_relative_redirect_succeeds(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def missing_loc_handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(302)

    monkeypatch.setattr(llama_archive.httpx, "Client", _mock_client(missing_loc_handler))
    with pytest.raises(LlamaArchiveError, match="Location"):
        llama_archive.download_pinned_archive(
            PINNED_NAME,
            PINNED_URL,
            tmp_path / "missing.zip",
            timeout_seconds=5,
        )

    payload = _zip_bytes([("llama.dll", b"ok")])
    monkeypatch.setitem(llama_archive.LLAMA_CPP_ASSET_SHA256, PINNED_NAME, _digest(payload))

    def relative_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith(PINNED_NAME):
            return httpx.Response(302, headers={"location": "/ggml-org/llama.cpp/releases/download/b12651/final.zip"})
        return httpx.Response(200, content=payload)

    monkeypatch.setattr(llama_archive.httpx, "Client", _mock_client(relative_handler))
    archive_path = tmp_path / PINNED_NAME
    llama_archive.download_pinned_archive(
        PINNED_NAME,
        PINNED_URL,
        archive_path,
        timeout_seconds=5,
    )
    assert archive_path.read_bytes() == payload


@pytest.mark.parametrize(
    "member_name",
    [
        "../escape.dll",
        "\\\\host\\share\\evil.dll",
        "C:\\evil.dll",
        ".",
    ],
)
def test_zip_slip_and_unsafe_paths_rejected_even_when_flattened(
    tmp_path: Path,
    member_name: str,
) -> None:
    archive_path = tmp_path / "bad-flat.zip"
    archive_path.write_bytes(_zip_bytes([(member_name, b"bad")]))
    with pytest.raises(LlamaArchiveError, match="Unsafe archive member"):
        llama_archive.extract_zip_members(archive_path, tmp_path / "out", flatten=True)


def test_null_byte_member_path_is_rejected(tmp_path: Path) -> None:
    with pytest.raises(LlamaArchiveError, match="Unsafe archive member"):
        llama_archive._safe_member_path(tmp_path.resolve(), "llama\x00.dll", flatten=True)


def test_extract_zip_rejects_decompression_bomb_limit(tmp_path: Path) -> None:
    archive_path = tmp_path / "bomb.zip"
    archive_path.write_bytes(_zip_bytes([("llama.dll", b"A" * 2048)]))
    with pytest.raises(LlamaArchiveError, match="extracted size limit"):
        llama_archive.extract_zip_members(
            archive_path,
            tmp_path / "out",
            max_extracted_bytes=1024,
        )


def test_tar_symlink_then_regular_file_does_not_overwrite_symlink_target(tmp_path: Path) -> None:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        target_info = tarfile.TarInfo("libggml.so")
        target_info.size = len(b"original-ggml")
        archive.addfile(target_info, io.BytesIO(b"original-ggml"))

        sym_info = tarfile.TarInfo("libllama.so")
        sym_info.type = tarfile.SYMTYPE
        sym_info.linkname = "libggml.so"
        archive.addfile(sym_info)

        reg_info = tarfile.TarInfo("libllama.so")
        reg_info.size = len(b"new-llama")
        archive.addfile(reg_info, io.BytesIO(b"new-llama"))

    archive_path = tmp_path / "sym-then-reg.tar.gz"
    archive_path.write_bytes(buffer.getvalue())
    dest = tmp_path / "out"
    dest.mkdir()
    llama_archive.extract_tar_members(
        archive_path,
        dest,
        flatten=True,
        same_dir_symlink=lambda member: member.issym() and ".so" in member.name,
    )
    assert (dest / "libggml.so").read_bytes() == b"original-ggml"
    assert not (dest / "libllama.so").is_symlink()
    assert (dest / "libllama.so").read_bytes() == b"new-llama"


def test_cancellation_propagates_out_of_server_provision_loop(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from types import SimpleNamespace
    from core.cancellation import ExecutionCancelledError
    from models.translation import llama_server, llama_server_provision

    monkeypatch.setenv("KOMA_APP_DATA_DIR", str(tmp_path))
    monkeypatch.delenv("KOMA_LLAMA_SERVER_BIN", raising=False)
    monkeypatch.delenv("KOMA_DISABLE_AUTO_PROVISION", raising=False)
    monkeypatch.setattr(llama_server, "resolve_llama_server_binary", lambda: None)
    monkeypatch.setattr(
        llama_server_provision,
        "get_device_info",
        lambda: SimpleNamespace(has_gpu=True),
    )

    calls = 0

    def _cancel_download(_asset: dict[str, object], _target_dir: Path) -> Path:
        nonlocal calls
        calls += 1
        raise ExecutionCancelledError("cancelled")

    monkeypatch.setattr(llama_server_provision, "_download_and_extract", _cancel_download)
    with pytest.raises(ExecutionCancelledError):
        llama_server_provision.ensure_llama_server_binary(allow_download=True)
    assert calls == 1
