from __future__ import annotations

import hashlib
import io
import subprocess
import sys
import zipfile
from pathlib import Path
from unittest.mock import Mock

import pytest

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from core.hf_download import DownloadCancelled, progress_bridge_var
from core.llama_archive import LlamaArchiveError
from models.errors import MissingDependencyError
from models.image_edit import qwen_runtime as runtime
from models.image_edit import storage
from models.image_edit.registry import QWEN_TURBO_ID


def _archive(*, unsafe: bool = False) -> bytes:
    contents = io.BytesIO()
    with zipfile.ZipFile(contents, 'w') as bundle:
        bundle.writestr(runtime._CLI, b'cli')
        bundle.writestr('ggml.dll', b'lib')
        bundle.writestr('start-server.bat', b'ignored')
        bundle.writestr('sd-server.exe', b'ignored')
        bundle.writestr('stable-diffusion.cpp.txt', b'license')
        if unsafe:
            bundle.writestr('../outside.dll', b'bad')
    return contents.getvalue()


@pytest.fixture
def root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setenv('KOMA_APP_DATA_DIR', str(tmp_path))
    monkeypatch.setenv('KOMA_MODELS_ROOT', str(tmp_path / 'models'))
    monkeypatch.delenv('KOMA_SD_CLI_BIN', raising=False)
    monkeypatch.delenv('KOMA_SD_SERVER_BIN', raising=False)
    monkeypatch.setattr(runtime.shutil, 'which', lambda name: None)
    monkeypatch.setattr(runtime.platform, 'machine', lambda: 'ARM64' if sys.platform == 'darwin' else 'AMD64')
    return tmp_path


def test_pinned_install_reuses_runtime_and_limits_extracted_files(root: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    body = _archive()
    calls: list[str] = []
    checks: list[Path] = []

    def download(url: str, destination: Path, *, expected_size: int, expected_sha256: str, max_bytes: int) -> None:
        assert url.startswith('https://github.com/leejet/stable-diffusion.cpp/releases/download/master-1352-400a530/')
        assert len(bytes.fromhex(expected_sha256)) == 32
        assert expected_size == max_bytes > 0
        calls.append(url)
        destination.write_bytes(body)

    monkeypatch.setattr(runtime, 'download_file', download)
    monkeypatch.setattr(runtime, '_check_cli', checks.append)
    assert runtime.ensure_qwen_runtime(500, 4) == 1
    binary = runtime.find_sd_cli()
    assert binary is not None and binary.is_relative_to(root) and binary.read_bytes() == b'cli'
    assert (binary.parent / 'ggml.dll').exists()
    assert (binary.parent / 'stable-diffusion.cpp.txt').exists()
    assert not (binary.parent / 'sd-server.exe').exists()
    assert not (binary.parent / 'start-server.bat').exists()
    assert runtime.ensure_qwen_runtime(500, 4) == 0
    assert len(calls) == 1 and len(checks) == 2


def test_install_rejects_unsafe_archives_before_running_cli(root: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(runtime, 'download_file', lambda url, path, **opts: path.write_bytes(_archive(unsafe=True)))
    check = Mock()
    monkeypatch.setattr(runtime, '_check_cli', check)
    with pytest.raises(LlamaArchiveError):
        runtime.ensure_qwen_runtime(500, 4)
    assert not list(root.rglob('outside.dll'))
    assert not list(root.rglob(runtime._CLI))
    check.assert_not_called()


def test_runtime_failure_never_starts_weight_download(root: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(runtime, 'download_file', lambda url, path, **opts: path.write_bytes(_archive()))
    monkeypatch.setattr(runtime.subprocess, 'run', lambda *args, **kwargs: subprocess.CompletedProcess([], 0, b'old cli'))
    weights = Mock()
    monkeypatch.setattr(storage, 'ensure_file_from_hf', weights)
    with pytest.raises(MissingDependencyError, match='cannot run'):
        storage.ensure_local_image_edit_model_installed(QWEN_TURBO_ID)
    weights.assert_not_called()
    assert not list(root.rglob(runtime._CLI))


def test_cancel_does_not_promote_staged_runtime(root: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    bridge = Mock()
    bridge.raise_if_cancelled.side_effect = [None, None, DownloadCancelled('cancelled')]
    monkeypatch.setattr(runtime, 'download_file', lambda url, path, **opts: path.write_bytes(_archive()))
    monkeypatch.setattr(runtime, '_check_cli', lambda binary: None)
    token = progress_bridge_var.set(bridge)
    try:
        with pytest.raises(DownloadCancelled):
            runtime.ensure_qwen_runtime(500, 4)
    finally:
        progress_bridge_var.reset(token)
    assert bridge.declare_total.call_args.args[0] > 500
    assert bridge.report_file.call_args.args == (runtime._CLI, 0, 5)
    assert not list(root.rglob(runtime._CLI))


def test_user_cli_takes_precedence_and_uses_a_restricted_environment(root: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    cli = root / runtime._CLI
    cli.write_bytes(b'manual')
    monkeypatch.setenv('KOMA_SD_CLI_BIN', str(cli))
    monkeypatch.setenv('KOMA_LOCAL_API_SESSION_SECRET', 'must-not-leak')
    monkeypatch.setenv('HF_TOKEN', 'must-not-leak')
    download = Mock()
    monkeypatch.setattr(runtime, 'download_file', download)
    probe = Mock(return_value=subprocess.CompletedProcess([], 0, b'--llm_vision --attn-type --sigmas'))
    monkeypatch.setattr(runtime.subprocess, 'run', probe)
    assert runtime.ensure_qwen_runtime(1, 4) == 0
    assert probe.call_args.args[0] == [str(cli.resolve()), '--help']
    assert 'KOMA_LOCAL_API_SESSION_SECRET' not in probe.call_args.kwargs['env']
    assert 'HF_TOKEN' not in probe.call_args.kwargs['env']
    monkeypatch.setenv('KOMA_SD_CLI_BIN', str(root / 'missing'))
    with pytest.raises(MissingDependencyError, match='KOMA_SD_CLI_BIN'):
        runtime.ensure_qwen_runtime(1, 4)
    download.assert_not_called()


def test_archive_verification_rejects_modified_payload(root: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from core import hf_download

    def corrupt(url: str, path: Path, *args: object, **kwargs: object) -> int:
        path.write_bytes(b'bad')
        return 3

    archive = runtime.RuntimeArchive('test', 3, hashlib.sha256(b'abc').hexdigest())
    monkeypatch.setattr(runtime, '_ARCHIVES', {(sys.platform, 'x86_64'): archive})
    monkeypatch.setattr(runtime.platform, 'machine', lambda: 'x86_64')
    monkeypatch.setattr(hf_download, '_download_with_resumes', corrupt)
    with pytest.raises(hf_download.ChecksumMismatchError):
        runtime.ensure_qwen_runtime(10, 4)
    assert not list(root.rglob(runtime._CLI))
