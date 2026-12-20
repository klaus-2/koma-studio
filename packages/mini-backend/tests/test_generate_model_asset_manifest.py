"""Offline checks for the model-asset manifest generator.

Network helpers are mocked. These tests must not download model weights.
"""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path
from types import ModuleType
from urllib.parse import unquote

import pytest

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

GENERATOR_PATH = MINI_BACKEND_DIR / "scripts" / "generate_model_asset_manifest.py"
MANIFEST_PATH = MINI_BACKEND_DIR / "models" / "manifests" / "model-assets.json"
GENERIC_SHA = "ab" * 32
LAMA_SHA = "77f755491ce57992a873bc5d007ef9f58b0ff84b38206784f72d3db219bed4ea"
YOLO_SHA = "a141fcf0597b0b2d73798d71d8a2f578182f78164bf37dc14c8459fcdf615201"
CRAFT_URL = "https://github.com/JaidedAI/EasyOCR/releases/download/koma-test/craft_mlt_25k.zip"
ENGLISH_URL = "https://github.com/JaidedAI/EasyOCR/releases/download/koma-test/english_g2.zip"


def _load_generator() -> ModuleType:
    spec = importlib.util.spec_from_file_location(
        "generate_model_asset_manifest_under_test",
        GENERATOR_PATH,
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_request_headers_scope_github_token_to_api_host(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("GITHUB_TOKEN", "github-test-token")
    monkeypatch.delenv("GH_TOKEN", raising=False)
    monkeypatch.delenv("HF_TOKEN", raising=False)
    generator = _load_generator()

    api_headers = generator._request_headers(
        "https://api.github.com/repos/org/repo/releases/tags/v1"
    )
    assert api_headers["Authorization"] == "Bearer github-test-token"

    public_urls = (
        "https://github.com/zyddnys/manga-image-translator/releases/download/beta-0.3/comictextdetector.pt.onnx",
        "https://github.com/JaidedAI/EasyOCR/releases/download/pre-v1.1.6/craft_mlt_25k.zip",
        "https://release-assets.githubusercontent.com/github-production-release-asset/1/2",
        "https://evil.example/?next=api.github.com",
    )
    for url in public_urls:
        assert "Authorization" not in generator._request_headers(url)


def test_request_headers_scope_hf_token_to_hf_hosts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("GITHUB_TOKEN", raising=False)
    monkeypatch.delenv("GH_TOKEN", raising=False)
    monkeypatch.setenv("HF_TOKEN", "hf-test-token")
    generator = _load_generator()

    authorized_urls = (
        "https://huggingface.co/api/models/org/repo/tree/main",
        "https://hf.co/org/repo/resolve/main/model.onnx",
    )
    for url in authorized_urls:
        headers = generator._request_headers(url)
        assert headers["Authorization"] == "Bearer hf-test-token"

    public_urls = (
        "https://cas-bridge.xethub.hf.co/file.bin",
        "https://www.modelscope.cn/api/v1/models/RapidAI/RapidOCR/repo/files",
    )
    for url in public_urls:
        assert "Authorization" not in generator._request_headers(url)


def test_cross_host_redirect_strips_authorization_and_keeps_head() -> None:
    generator = _load_generator()
    handler = generator._CrossHostAuthStripRedirectHandler()

    def redirected_from(url: str, location: str) -> object:
        request = generator.urllib.request.Request(
            url,
            method="HEAD",
            headers={"Authorization": "Bearer secret", "X-Test": "kept"},
        )
        redirected = handler.redirect_request(
            request,
            None,
            302,
            "Found",
            {},
            location,
        )
        assert redirected is not None
        return redirected

    same_origin = redirected_from("https://huggingface.co/a", "https://huggingface.co/b")
    assert same_origin.get_method() == "HEAD"
    assert same_origin.headers["Authorization"] == "Bearer secret"

    cross_host_pairs = (
        ("https://huggingface.co/a", "https://cdn-lfs.hf.co/b"),
        ("https://api.github.com/a", "https://objects.githubusercontent.com/b"),
        ("https://huggingface.co/a", "http://huggingface.co/b"),
    )
    for source, location in cross_host_pairs:
        redirected = redirected_from(source, location)
        assert redirected.get_method() == "HEAD"
        header_names = [name.lower() for name in redirected.headers]
        header_names.extend(name.lower() for name in redirected.unredirected_hdrs)
        assert "authorization" not in header_names
        assert redirected.headers["X-test"] == "kept"


def _assets(models: dict[str, object], model_id: str) -> list[dict[str, object]]:
    entry = models[model_id]
    assert isinstance(entry, dict)
    raw_assets = entry["assets"]
    assert isinstance(raw_assets, list)
    assets: list[dict[str, object]] = []
    for asset in raw_assets:
        assert isinstance(asset, dict)
        assets.append(asset)
    return assets


def test_inpainting_resolves_source_candidate_to_local_target(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from models.inpainting.registry import InpaintModelSpec

    spec = InpaintModelSpec(
        key="lama_large_onnx",
        name="LaMa Large",
        quality="q",
        use_case="u",
        repo="neavo/LaMa-Large-ONNX-FP32",
        target_file="lama_large.onnx",
        source_candidates=("missing.onnx", "model.onnx"),
        sha256=LAMA_SHA,
    )
    monkeypatch.setattr(
        "models.inpainting.registry.INPAINT_MODEL_SPECS",
        {spec.key: spec},
    )
    generator = _load_generator()

    def fake_assets(repo: str, rev: str = "main") -> dict[str, dict[str, object]]:
        assert repo == spec.repo
        assert rev == "main"
        return {"model.onnx": {"size": 204452450, "sha256": LAMA_SHA}}

    monkeypatch.setattr(generator, "_hf_assets", fake_assets)
    models = generator._inpainting_models(False)
    assert isinstance(models, dict)
    asset = _assets(models, "lama_large_onnx")[0]
    assert asset["path"] == "lama_large.onnx"
    assert "target" not in asset
    assert asset["sha256"] == LAMA_SHA
    assert asset["size"] == 204452450

    def missing_assets(repo: str, rev: str = "main") -> dict[str, dict[str, object]]:
        del repo, rev
        return {}

    monkeypatch.setattr(generator, "_hf_assets", missing_assets)
    with pytest.raises(SystemExit, match="none of"):
        generator._inpainting_models(False)

    def mismatched_assets(repo: str, rev: str = "main") -> dict[str, dict[str, object]]:
        del repo, rev
        return {"model.onnx": {"size": 10, "sha256": GENERIC_SHA}}

    monkeypatch.setattr(generator, "_hf_assets", mismatched_assets)
    with pytest.raises(SystemExit, match="sha256"):
        generator._inpainting_models(False)


def test_detection_multi_hf_and_percent_encoded_subdir(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from models.detection.storage import _DETECTION_MODEL_SOURCES

    subset = {
        "split_detector_cpu": _DETECTION_MODEL_SOURCES["split_detector_cpu"],
        "ysgyolo_obb": _DETECTION_MODEL_SOURCES["ysgyolo_obb"],
    }
    monkeypatch.setattr("models.detection.storage._DETECTION_MODEL_SOURCES", subset)
    generator = _load_generator()
    recorded: list[tuple[str, tuple[str, ...], str]] = []

    def fake_bundle(
        repo: str,
        paths: list[str],
        *,
        targets: dict[str, str] | None = None,
        verify: bool = False,
        revision: str = "main",
    ) -> list[dict[str, object]]:
        del targets, verify
        recorded.append((repo, tuple(paths), revision))
        sha = YOLO_SHA if repo == "YSGforMTL/YSGYoloDetector" else GENERIC_SHA
        return [{"path": path, "size": 11, "sha256": sha} for path in paths]

    monkeypatch.setattr(generator, "_hf_bundle", fake_bundle)
    models = generator._detection_models(False)
    assert isinstance(models, dict)
    split = _assets(models, "split_detector_cpu")
    assert [asset["path"] for asset in split] == [
        "detector-v4-s_int8.onnx",
        "det/manga_det.onnx",
    ]
    assert all("target" not in asset for asset in split)
    yolo = _assets(models, "ysgyolo_obb")[0]
    assert yolo["path"] == "yolo26obb.onnx"
    assert "target" not in yolo
    assert yolo["sha256"] == YOLO_SHA
    yolo_url = str(subset["ysgyolo_obb"]["urls"][0])
    decoded = unquote(yolo_url.split("/resolve/main/", 1)[1])
    assert decoded == "YOLOv26拆/OBB/YOLO26obb.onnx"
    assert ("YSGforMTL/YSGYoloDetector", (decoded,), "main") in recorded

    def mismatched_bundle(
        repo: str,
        paths: list[str],
        *,
        targets: dict[str, str] | None = None,
        verify: bool = False,
        revision: str = "main",
    ) -> list[dict[str, object]]:
        del targets, verify, revision
        sha = GENERIC_SHA if repo == "YSGforMTL/YSGYoloDetector" else YOLO_SHA
        return [{"path": path, "size": 11, "sha256": sha} for path in paths]

    monkeypatch.setattr(generator, "_hf_bundle", mismatched_bundle)
    with pytest.raises(SystemExit, match="sha256"):
        generator._detection_models(False)


def test_enhance_includes_external_data_files(monkeypatch: pytest.MonkeyPatch) -> None:
    generator = _load_generator()
    seen: list[tuple[str, list[str], dict[str, str]]] = []

    def fake_bundle(
        repo: str,
        paths: list[str],
        *,
        targets: dict[str, str] | None = None,
        verify: bool = False,
        revision: str = "main",
    ) -> list[dict[str, object]]:
        del verify, revision
        mapped = dict(targets or {})
        seen.append((repo, list(paths), mapped))
        return [
            {
                "path": path,
                "size": 4,
                "sha256": GENERIC_SHA,
                **({"target": mapped[path]} if mapped.get(path, path) != path else {}),
            }
            for path in paths
        ]

    monkeypatch.setattr(generator, "_hf_bundle", fake_bundle)
    models = generator._enhance_models(False)
    assert isinstance(models, dict)
    scunet = next(
        item
        for item in seen
        if item[0] == "Heliosoph/scunet-onnx"
    )
    assert scunet[1] == [
        "scunet_color_real_gan.onnx",
        "scunet_color_real_gan.onnx.data",
    ]
    assert scunet[2]["scunet_color_real_gan.onnx.data"] == "scunet_color_real_gan.onnx.data"
    assets = _assets(models, "scunet_denoise_1x")
    assert [asset["path"] for asset in assets] == scunet[1]
    assert all("target" not in asset for asset in assets)
    entry = models["scunet_denoise_1x"]
    assert isinstance(entry, dict)
    assert entry["totalBytes"] == 8


def test_hf_assets_forwards_revision(monkeypatch: pytest.MonkeyPatch) -> None:
    generator = _load_generator()
    seen: list[tuple[str, str]] = []

    def fake_tree(repo: str, rev: str = "main") -> list[dict[str, object]]:
        seen.append((repo, rev))
        return []

    monkeypatch.setattr(generator, "_hf_tree", fake_tree)
    assets = generator._hf_assets("org/model", "abc123")
    assert assets == {}
    assert seen == [("org/model", "abc123")]


def test_builders_match_manifest_model_ids(monkeypatch: pytest.MonkeyPatch) -> None:
    from models.detection.storage import _DETECTION_MODEL_SOURCES

    generator = _load_generator()

    def detection_sha(repo: str, path: str) -> str:
        for source in _DETECTION_MODEL_SOURCES.values():
            urls = source.get("urls")
            if not isinstance(urls, list) or not urls:
                continue
            url = str(urls[0])
            if "huggingface.co" not in url:
                continue
            url_repo, _revision, decoded = generator._hf_resolve_parts(url)
            del _revision
            if url_repo == repo and decoded == path:
                return str(source["sha256"])
        return GENERIC_SHA

    def fake_bundle(
        repo: str,
        paths: list[str],
        *,
        targets: dict[str, str] | None = None,
        verify: bool = False,
        revision: str = "main",
    ) -> list[dict[str, object]]:
        del verify, revision
        mapped = dict(targets or {})
        assets: list[dict[str, object]] = []
        for path in paths:
            entry: dict[str, object] = {
                "path": path,
                "size": 8,
                "sha256": detection_sha(repo, path),
            }
            if mapped:
                target = mapped.get(path, path.rsplit("/", 1)[-1])
                if target != path:
                    entry["target"] = target
            assets.append(entry)
        return assets

    def fake_assets(repo: str, rev: str = "main") -> dict[str, dict[str, object]]:
        del rev
        from models.inpainting.registry import INPAINT_MODEL_SPECS

        found: dict[str, dict[str, object]] = {}
        for spec in INPAINT_MODEL_SPECS.values():
            if spec.repo == repo:
                for candidate in spec.source_candidates:
                    found[candidate] = {"size": 8, "sha256": spec.sha256}

        class AnyAssets(dict[str, dict[str, object]]):
            def get(self, key: str, default: object = None) -> dict[str, object]:
                del default
                if key in found:
                    return found[key]
                return {"size": 8, "sha256": GENERIC_SHA}

        return AnyAssets()

    class AnyScope(dict[str, dict[str, object]]):
        def get(self, key: str, default: object = None) -> dict[str, object]:
            del key, default
            return {"size": 4, "sha256": GENERIC_SHA}

    monkeypatch.setattr(generator, "_hf_bundle", fake_bundle)
    monkeypatch.setattr(generator, "_hf_assets", fake_assets)
    monkeypatch.setattr(generator, "_modelscope_assets", lambda: AnyScope())
    monkeypatch.setattr(
        generator,
        "_github_asset",
        lambda url: {"size": 16, "url": url},
    )
    monkeypatch.setattr(
        generator,
        "_download_sha256",
        lambda url, expected_size=None: (int(expected_size or 16), GENERIC_SHA),
    )

    snapshot = generator.build_snapshot(verify=False)
    models = snapshot["models"]
    assert isinstance(models, dict)
    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    assert isinstance(manifest, dict)
    manifest_models = manifest["models"]
    assert isinstance(manifest_models, dict)
    assert set(models) == set(manifest_models)
    assert len(models) == 94
    assert "index_translate_9b" in models
    for entry in models.values():
        assert isinstance(entry, dict)
        assert "repo" not in entry


def test_easyocr_reuses_pinned_sha_without_downloading(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    config_dir = tmp_path / "easyocr"
    config_dir.mkdir()
    (config_dir / "config.py").write_text(
        "\n".join(
            [
                "detection_models = {",
                "    'craft': {",
                "        'filename': 'craft_mlt_25k.pth',",
                f"        'url': {CRAFT_URL!r},",
                "    },",
                "}",
                "recognition_models = {",
                "    'gen2': {",
                "        'en': {",
                "            'filename': 'english_g2.pth',",
                f"            'url': {ENGLISH_URL!r},",
                "        },",
                "    },",
                "}",
                "",
            ]
        ),
        encoding="utf-8",
    )
    easyocr_was_loaded = "easyocr" in sys.modules

    class FoundSpec:
        def __init__(self, folder: Path) -> None:
            self.submodule_search_locations = [str(folder)]

    def fake_find_spec(name: str, package: str | None = None) -> FoundSpec | None:
        del package
        if name == "easyocr":
            return FoundSpec(config_dir)
        return None

    generator = _load_generator()
    snapshot_path = tmp_path / "model-assets.json"
    monkeypatch.setattr(generator, "SNAPSHOT_PATH", snapshot_path)
    monkeypatch.setattr(importlib.util, "find_spec", fake_find_spec)
    head = {"size": 100}
    downloads: list[tuple[str, int | None]] = []

    resolved_urls = {CRAFT_URL: CRAFT_URL, ENGLISH_URL: ENGLISH_URL}

    def fake_head(url: str) -> dict[str, object]:
        return {"size": head["size"], "url": resolved_urls[url]}

    def fake_download(url: str, expected_size: int | None = None) -> tuple[int, str]:
        downloads.append((url, expected_size))
        return (int(expected_size or 0), "cd" * 32)

    monkeypatch.setattr(generator, "_github_asset", fake_head)
    monkeypatch.setattr(generator, "_download_sha256", fake_download)

    fresh = generator._easyocr_models(False)
    assert isinstance(fresh, dict)
    detection = fresh["easyocr"]["detection"]
    assert isinstance(detection, dict)
    assert detection["url"] == CRAFT_URL
    assert detection["target"] == "craft_mlt_25k.pth"
    assert [item[0] for item in downloads] == [CRAFT_URL, ENGLISH_URL]
    if not easyocr_was_loaded:
        assert "easyocr" not in sys.modules

    pinned = "ef" * 32
    snapshot_path.write_text(
        json.dumps(
            {
                "models": {
                    "easyocr": {
                        "detection": {
                            "path": "craft_mlt_25k.zip",
                            "sha256": pinned,
                            "size": 100,
                            "target": "craft_mlt_25k.pth",
                            "url": CRAFT_URL,
                        },
                        "languages": {
                            "english_g2.pth": {
                                "path": "english_g2.zip",
                                "sha256": pinned,
                                "size": 100,
                                "target": "english_g2.pth",
                                "url": ENGLISH_URL,
                            }
                        },
                        "totalBytes": 100,
                    }
                }
            }
        ),
        encoding="utf-8",
    )
    downloads.clear()
    reused = generator._easyocr_models(False)
    assert downloads == []
    assert isinstance(reused, dict)
    reused_detection = reused["easyocr"]["detection"]
    assert isinstance(reused_detection, dict)
    assert reused_detection["sha256"] == pinned

    head["size"] = 250
    drifted = generator._easyocr_models(False)
    assert [item[1] for item in downloads] == [250, 250]
    assert isinstance(drifted, dict)
    drifted_detection = drifted["easyocr"]["detection"]
    assert isinstance(drifted_detection, dict)
    assert drifted_detection["sha256"] == "cd" * 32

    downloads.clear()
    head["size"] = 100
    forced = generator._easyocr_models(True)
    assert [item[0] for item in downloads] == [CRAFT_URL, ENGLISH_URL]
    assert isinstance(forced, dict)
    forced_detection = forced["easyocr"]["detection"]
    assert isinstance(forced_detection, dict)
    assert forced_detection["sha256"] == "cd" * 32
