from __future__ import annotations

import json
import os
from pathlib import Path
import sys
import time
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener, urlopen

import pytest

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from core import hf_download
from core.hf_download import download_file, download_file_from_mirrors, resolve_hf_file, sha256_file
from models.manifests import load_manifest
from models.ocr.paddleocr.storage import paddleocr_manifests

pytestmark = pytest.mark.skipif(
    os.environ.get("KOMA_RUN_NETWORK_TESTS") != "1",
    reason="set KOMA_RUN_NETWORK_TESTS=1 to run live CDN probes",
)


def _measure(label: str, transfer, target: Path) -> tuple[float, list[int]]:
    statuses: list[int] = []
    original_open = hf_download._open

    def recording_open(request: Request, *, timeout: float = hf_download._SOCKET_TIMEOUT_SECONDS):
        response = original_open(request, timeout=timeout)
        statuses.append(response.status)
        return response

    started = time.monotonic()
    hf_download._open = recording_open
    try:
        transfer()
    finally:
        hf_download._open = original_open
    elapsed = max(time.monotonic() - started, 0.001)
    speed_kbps = target.stat().st_size / elapsed / 1024
    print(
        f"NETWORK_PROBE {label} status_codes={statuses} bytes={target.stat().st_size} "
        f"elapsed_s={elapsed:.3f} speed_KB_s={speed_kbps:.1f}"
    )
    return speed_kbps, statuses


def test_live_downloads_and_updater_release_cdn(tmp_path: Path) -> None:
    easyocr_entry = load_manifest()["models"]["easyocr"]
    english = easyocr_entry["languages"]["english_g2.pth"]
    easyocr_target = tmp_path / "english_g2.zip"
    _, easyocr_statuses = _measure(
        "easyocr_english_g2",
        lambda: download_file(
            english["url"],
            easyocr_target,
            max_retries=3,
            expected_size=english["size"],
            expected_sha256=english["sha256"],
        ),
        easyocr_target,
    )
    assert easyocr_statuses and all(status in {200, 206} for status in easyocr_statuses)
    assert sha256_file(easyocr_target) == english["sha256"]

    pp_repo = "PaddlePaddle/PP-OCRv6_medium_rec_onnx"
    pp_asset = load_manifest()["models"]["ppocr_v6_medium"]["assets"][0]
    pp_path, pp_sha, pp_url = resolve_hf_file(pp_repo, ["inference.onnx"])
    assert pp_path == "inference.onnx"
    pp_target = tmp_path / "ppocr_v6_inference.onnx"
    pp_size = int(pp_asset["size"])
    _, pp_statuses = _measure(
        "ppocr_v6_medium_inference",
        lambda: download_file_from_mirrors(
            [pp_url],
            pp_target,
            max_retries=3,
            expected_size=pp_size,
            expected_sha256=pp_sha or str(pp_asset["sha256"]),
            probe_mirrors=False,
        ),
        pp_target,
    )
    assert pp_statuses and all(status in {200, 206} for status in pp_statuses)
    assert sha256_file(pp_target) == (pp_sha or str(pp_asset["sha256"]))

    paddle_assets = paddleocr_manifests()["paddleocr_en_v5"]
    paddle_asset = next(
        asset for asset in paddle_assets if asset.target != "ch_PP-OCRv5_mobile_det.onnx"
    )
    paddle_target = tmp_path / paddle_asset.target
    ranked = hf_download.rank_mirrors_by_latency(paddle_asset.urls)
    _, paddle_statuses = _measure(
        "paddleocr_v5_recognition",
        lambda: download_file_from_mirrors(
            ranked,
            paddle_target,
            max_retries=3,
            expected_size=paddle_asset.size,
            expected_sha256=paddle_asset.sha256,
            probe_mirrors=False,
        ),
        paddle_target,
    )
    assert paddle_statuses and all(status in {200, 206} for status in paddle_statuses)
    assert sha256_file(paddle_target) == paddle_asset.sha256
    print(f"NETWORK_PROBE paddleocr_ranked_mirror={ranked[0]}")

    class _NoRedirect(HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            _ = (req, fp, code, msg, headers, newurl)
            return None

    latest = "https://github.com/klaus-2/koma-studio/releases/latest"
    opener = build_opener(_NoRedirect)
    try:
        opener.open(Request(latest, method="HEAD"), timeout=10)
    except HTTPError as exc:
        assert exc.code == 302
        location = exc.headers.get("Location", "")
    else:
        raise AssertionError("latest release endpoint did not return HTTP 302")
    assert "/releases/tag/v" in location

    manifest_url = "https://github.com/klaus-2/koma-studio/releases/latest/download/koma-release-manifest.json"
    with urlopen(Request(manifest_url, headers={"User-Agent": "koma-network-probe"}), timeout=15) as response:
        manifest_status = response.status
        final_url = response.geturl()
        manifest = json.loads(response.read())
    assert manifest_status == 200
    requested_urls = [latest, manifest_url, final_url]
    api_github_calls = sum(urlsplit(url).hostname == "api.github.com" for url in requested_urls)
    assert api_github_calls == 0
    assert isinstance(manifest.get("version"), str)
    print(
        f"NETWORK_PROBE updater latest_status=302 tag={location.rsplit('/', 1)[-1]} "
        f"manifest_status={manifest_status} final_host={urlsplit(final_url).hostname} "
        f"api_github_calls={api_github_calls}"
    )
