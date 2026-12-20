from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
BACKEND_ROOT = HERE.parent
SNAPSHOT_PATH = BACKEND_ROOT / "models" / "manifests" / "model-assets.json"

if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

MODELSCOPE_API = "https://www.modelscope.cn/api/v1/models/{repo}/repo/files"
MODELSCOPE_REPO = "RapidAI/RapidOCR"
MODELSCOPE_REVISION = "v3.4.0"
HF_TREE_API = "https://huggingface.co/api/models/{repo}/tree/{rev}"
HF_REVISION = "main"
GITHUB_RELEASE_API = "https://api.github.com/repos/{repo}/releases"

USER_AGENT = "koma-studio-model-manifest/1.0"
TIMEOUT_SECONDS = 120
_MAX_INLINE_HASH_BYTES = 8 * 1024 * 1024

DETECTOR_PATH = "onnx/PP-OCRv5/det/ch_PP-OCRv5_mobile_det.onnx"

INSTALL_ENDPOINT = "/models/install"
MANAGED_INSTALL_STRATEGY = "backend_managed"

PADDLEOCR_MODELS: dict[str, tuple[str, str, str]] = {
    "paddleocr": ("eslav_PP-OCRv5_rec_mobile_infer", "eslav_PP-OCRv5_rec_mobile_infer.onnx", "ppocrv5_eslav_dict.txt"),
    "paddleocr_latin_v5": ("latin_PP-OCRv5_rec_mobile_infer", "latin_PP-OCRv5_rec_mobile_infer.onnx", "ppocrv5_latin_dict.txt"),
    "paddleocr_ch_v5": ("ch_PP-OCRv5_rec_mobile_infer", "ch_PP-OCRv5_rec_mobile_infer.onnx", "ppocrv5_dict.txt"),
    "paddleocr_en_v5": ("en_PP-OCRv5_rec_mobile_infer", "en_PP-OCRv5_mobile_rec.onnx", "ppocrv5_en_dict.txt"),
}


def _request_headers(url: str) -> dict[str, str]:
    headers = {"User-Agent": USER_AGENT}
    hostname = (urllib.parse.urlsplit(url).hostname or "").lower()
    if hostname == "api.github.com":
        token = (os.getenv("GITHUB_TOKEN") or os.getenv("GH_TOKEN") or "").strip()
        if token:
            headers["Authorization"] = f"Bearer {token}"
    elif hostname in {"huggingface.co", "www.huggingface.co", "hf.co"}:
        token = (os.getenv("HF_TOKEN") or "").strip()
        if token:
            headers["Authorization"] = f"Bearer {token}"
    return headers


def _origin_key(url: str) -> tuple[str, str, int]:
    parts = urllib.parse.urlsplit(url)
    scheme = parts.scheme.lower()
    hostname = (parts.hostname or "").lower()
    if parts.port is not None:
        port = parts.port
    elif scheme == "https":
        port = 443
    elif scheme == "http":
        port = 80
    else:
        port = 0
    return scheme, hostname, port


class _CrossHostAuthStripRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(
        self,
        req: urllib.request.Request,
        fp: Any,
        code: int,
        msg: str,
        headers: Any,
        newurl: str,
    ) -> urllib.request.Request | None:
        redirected = super().redirect_request(req, fp, code, msg, headers, newurl)
        if redirected is None:
            return None
        if req.get_method() == "HEAD":
            redirected.method = "HEAD"
        if _origin_key(req.full_url) != _origin_key(redirected.full_url):
            for header_map in (redirected.headers, redirected.unredirected_hdrs):
                for name in list(header_map):
                    if name.lower() == "authorization":
                        del header_map[name]
        return redirected


_HTTP_OPENER = urllib.request.build_opener(_CrossHostAuthStripRedirectHandler)


def _urlopen_with_retry(request: urllib.request.Request, *, retries: int = 3) -> Any:
    import time as _time
    import urllib.error

    last_exc: Exception | None = None
    for attempt in range(retries):
        try:
            return _HTTP_OPENER.open(request, timeout=TIMEOUT_SECONDS)
        except urllib.error.HTTPError as exc:
            last_exc = exc
            if exc.code not in {429, 500, 502, 503, 504} or attempt + 1 >= retries:
                raise
        except urllib.error.URLError as exc:
            last_exc = exc
            if attempt + 1 >= retries:
                raise
        _time.sleep(1.5 * (2**attempt))
    assert last_exc is not None
    raise last_exc


def _get(url: str) -> bytes:
    request = urllib.request.Request(url, headers=_request_headers(url))
    with _urlopen_with_retry(request) as response:
        return response.read()


def _get_json(url: str) -> Any:
    return json.loads(_get(url).decode("utf-8"))


def _download_sha256(url: str, expected_size: int | None = None) -> tuple[int, str]:
    digest = hashlib.sha256()
    size = 0
    request = urllib.request.Request(url, headers=_request_headers(url))
    with _urlopen_with_retry(request) as response:
        declared = response.headers.get("Content-Length")
        declared_bytes = int(declared) if declared and declared.isdigit() else None
        if expected_size is not None and declared_bytes is not None and declared_bytes != expected_size:
            raise SystemExit(f"{url}: remote Content-Length {declared_bytes} != declared {expected_size}")
        while chunk := response.read(1024 * 1024):
            digest.update(chunk)
            size += len(chunk)
    if expected_size is not None and size != expected_size:
        raise SystemExit(
            f"{url}: downloaded {size} bytes, expected {expected_size} — a truncated "
            "transfer would otherwise be hashed as if it were the real asset"
        )
    return size, digest.hexdigest()


def _hf_tree(repo: str, rev: str = HF_REVISION) -> list[dict[str, Any]]:
    return _get_json(HF_TREE_API.format(repo=repo, rev=rev) + "?recursive=true")


def _hf_assets(repo: str, rev: str = HF_REVISION) -> dict[str, dict[str, Any]]:
    assets: dict[str, dict[str, Any]] = {}
    for entry in _hf_tree(repo, rev):
        if entry.get("type") != "file":
            continue
        path = str(entry.get("path") or "")
        size = int(entry.get("size") or 0)
        if not path or size <= 0:
            continue
        lfs = entry.get("lfs")
        sha256 = ""
        if isinstance(lfs, dict):
            oid = str(lfs.get("oid") or "")
            if len(oid) == 64:
                sha256 = oid.lower()
        assets[path] = {"size": size, "sha256": sha256}
    return assets


def _hf_resolve_url(repo: str, path: str, rev: str = HF_REVISION) -> str:
    return f"https://huggingface.co/{repo}/resolve/{rev}/{path}"


def _github_release_assets(repo: str, tag: str) -> dict[str, dict[str, Any]]:
    release = _get_json(GITHUB_RELEASE_API.format(repo=repo) + f"/tags/{tag}")
    return {
        str(asset["name"]): {
            "size": int(asset["size"]),
            "url": str(asset["browser_download_url"]),
        }
        for asset in release.get("assets", [])
    }


def _github_asset(url: str) -> dict[str, Any]:
    request = urllib.request.Request(url, method="HEAD", headers=_request_headers(url))
    with _urlopen_with_retry(request) as response:
        size = int(response.headers.get("Content-Length") or 0)
    if size <= 0:
        raise SystemExit(f"missing size for release asset {url}")
    return {"size": size, "url": url}


def _modelscope_assets() -> dict[str, dict[str, Any]]:
    roots = {
        "onnx/PP-OCRv5/det",
        "onnx/PP-OCRv5/rec",
        "paddle/PP-OCRv5/rec/eslav_PP-OCRv5_rec_mobile_infer",
        "paddle/PP-OCRv5/rec/latin_PP-OCRv5_rec_mobile_infer",
        "paddle/PP-OCRv5/rec/ch_PP-OCRv5_rec_mobile_infer",
        "paddle/PP-OCRv5/rec/en_PP-OCRv5_rec_mobile_infer",
    }
    resolved: dict[str, dict[str, Any]] = {}
    for root in sorted(roots):
        url = (
            f"{MODELSCOPE_API.format(repo=MODELSCOPE_REPO)}"
            f"?Revision={MODELSCOPE_REVISION}&Root={root}"
        )
        payload = _get_json(url)
        for entry in payload.get("Data", {}).get("Files", []):
            if entry.get("Type") != "blob":
                continue
            path = str(entry.get("Path") or "")
            size = int(entry.get("Size") or 0)
            sha256 = str(entry.get("Sha256") or "").lower()
            if not path or size <= 0 or len(sha256) != 64:
                raise SystemExit(f"modelscope manifest entry is incomplete: {entry!r}")
            resolved[path] = {"size": size, "sha256": sha256}
    return resolved


def _asset(
    path: str,
    size: int,
    sha256: str,
    *,
    url: str | None = None,
    target: str | None = None,
) -> dict[str, Any]:
    entry: dict[str, Any] = {"path": path, "size": size, "sha256": sha256}
    if url:
        entry["url"] = url
    if target:
        entry["target"] = target
    return entry


def _hf_bundle(
    repo: str,
    paths: list[str],
    *,
    targets: dict[str, str] | None = None,
    verify: bool = False,
    revision: str = HF_REVISION,
) -> list[dict[str, Any]]:
    assets = _hf_assets(repo, revision)
    bundle: list[dict[str, Any]] = []
    for path in paths:
        info = assets.get(path)
        if info is None:
            raise SystemExit(f"{repo}: missing file {path}")
        sha256 = info["sha256"]
        if len(sha256) != 64:
            if info["size"] > _MAX_INLINE_HASH_BYTES:
                raise SystemExit(
                    f"{repo}: {path} is not LFS-backed and too large to hash inline"
                )
            _, sha256 = _download_sha256(_hf_resolve_url(repo, path, revision))
        entry = _asset(path, info["size"], sha256)
        if targets:
            target = targets.get(path, path.rsplit("/", 1)[-1])
            if target != path:
                entry["target"] = target
        bundle.append(entry)
    return bundle


def _model_total(models: dict[str, dict[str, Any]]) -> None:
    for model_id, entry in models.items():
        entry["totalBytes"] = sum(int(asset["size"]) for asset in entry["assets"])


def _paddleocr_models(verify: bool) -> dict[str, dict[str, Any]]:
    modelscope = _modelscope_assets()
    models: dict[str, dict[str, Any]] = {}
    for model_id, (upstream, rec_target, dictionary) in PADDLEOCR_MODELS.items():
        targets = [
            (DETECTOR_PATH, "ch_PP-OCRv5_mobile_det.onnx"),
            (f"onnx/PP-OCRv5/rec/{upstream}.onnx", rec_target),
            (f"paddle/PP-OCRv5/rec/{upstream}/{dictionary}", dictionary),
        ]
        assets = []
        for path, target in targets:
            info = modelscope.get(path)
            if info is None:
                raise SystemExit(f"modelscope manifest is missing {path}")
            entry = _asset(path, info["size"], info["sha256"])
            entry["target"] = target
            assets.append(entry)
        models[model_id] = {"assets": assets}
    _model_total(models)
    return models


def _inpainting_models(_verify: bool) -> dict[str, dict[str, Any]]:
    from models.inpainting.registry import INPAINT_MODEL_SPECS

    models: dict[str, dict[str, Any]] = {}
    for key, spec in INPAINT_MODEL_SPECS.items():
        assets = _hf_assets(spec.repo)
        chosen = ""
        info: dict[str, Any] | None = None
        for candidate in spec.source_candidates:
            found = assets.get(candidate)
            if found is not None:
                chosen = candidate
                info = found
                break
        if info is None:
            raise SystemExit(
                f"{spec.repo}: none of {list(spec.source_candidates)} exist"
            )
        sha256 = str(info.get("sha256") or "").lower()
        if len(sha256) != 64:
            if int(info["size"]) > _MAX_INLINE_HASH_BYTES:
                raise SystemExit(
                    f"{spec.repo}: {chosen} is not LFS-backed and too large to hash inline"
                )
            _, sha256 = _download_sha256(_hf_resolve_url(spec.repo, chosen))
            sha256 = sha256.lower()
        if sha256 != spec.sha256.lower():
            raise SystemExit(
                f"{spec.repo}: {chosen} sha256 {sha256} != pinned {spec.sha256}"
            )
        models[key] = {
            "assets": [_asset(spec.target_file, int(info["size"]), spec.sha256)]
        }
    _model_total(models)
    return models


def _translation_models(verify: bool) -> dict[str, dict[str, Any]]:
    from models.translation.local_storage import _LOCAL_TRANSLATION_MODELS

    models: dict[str, dict[str, Any]] = {}
    for model_id, source in _LOCAL_TRANSLATION_MODELS.items():
        files = [str(item).strip() for item in source["files"]]
        models[model_id] = {
            "assets": _hf_bundle(
                str(source["repo"]), files, verify=verify,
                revision=str(source.get("revision", HF_REVISION)),
            )
        }
    _model_total(models)
    return models


def _pororo_models(verify: bool) -> dict[str, dict[str, Any]]:
    from models.ocr.pororo.storage import _REQUIRED_FILES

    bundle = []
    for filename, source in _REQUIRED_FILES.items():
        url = str(source["url"])
        path = url.rsplit("/", 1)[-1]
        repo = url.split("/huggingface.co/", 1)[-1].split("/resolve/", 1)[0]
        asset = _hf_bundle(repo, [path], verify=verify)[0]
        asset["sha256"] = str(source["sha256"])
        bundle.append(asset)
    models = {"pororo": {"assets": bundle}}
    _model_total(models)
    return models


def _hf_resolve_parts(url: str) -> tuple[str, str, str]:
    marker = "huggingface.co/"
    index = url.lower().find(marker)
    if index < 0 or "/resolve/" not in url:
        raise SystemExit(f"not a huggingface resolve url: {url}")
    tail = url[index + len(marker):]
    repo, _, after_repo = tail.partition("/resolve/")
    revision, _, encoded_path = after_repo.partition("/")
    encoded_path = encoded_path.split("?", 1)[0].split("#", 1)[0]
    if not repo or not revision or not encoded_path:
        raise SystemExit(f"incomplete huggingface resolve url: {url}")
    return repo, revision, urllib.parse.unquote(encoded_path)


def _detection_models(verify: bool) -> dict[str, dict[str, Any]]:
    from models.detection.storage import _DETECTION_MODEL_SOURCES

    models: dict[str, dict[str, Any]] = {}
    for model_id, source in _DETECTION_MODEL_SOURCES.items():
        kind = source.get("kind")
        if kind == "hf_bundle":
            repo = str(source["repo"])
            files = [str(item) for item in source.get("files", [])]
            models[model_id] = {"assets": _hf_bundle(repo, files, verify=verify)}
            continue
        if kind == "multi_hf":
            assets: list[dict[str, Any]] = []
            for item in source.get("items", []):
                remote_path = str(item["path"])
                fetched = _hf_bundle(str(item["repo"]), [remote_path], verify=verify)[0]
                assets.append(
                    _asset(str(item["target"]), int(fetched["size"]), str(fetched["sha256"]))
                )
            models[model_id] = {"assets": assets}
            continue
        url = str(source["urls"][0])
        pinned = str(source.get("sha256") or "").strip().lower()
        if "github.com" in url:
            info = _github_asset(url)
            size = int(info["size"])
            sha256 = ""
            if verify:
                _, sha256 = _download_sha256(str(info["url"]), expected_size=size)
                sha256 = sha256.lower()
            if pinned and sha256 and sha256 != pinned:
                raise SystemExit(f"{model_id}: sha256 {sha256} != pinned {pinned}")
            asset = _asset(str(source["target"]), size, pinned or sha256, url=str(info["url"]))
        else:
            repo, revision, subpath = _hf_resolve_parts(url)
            fetched = _hf_bundle(repo, [subpath], verify=verify, revision=revision)[0]
            remote_sha = str(fetched.get("sha256") or "").lower()
            if pinned and remote_sha != pinned:
                raise SystemExit(
                    f"{model_id}: {subpath} sha256 {remote_sha or '<missing>'} != pinned {pinned}"
                )
            asset = _asset(str(source["target"]), int(fetched["size"]), pinned or remote_sha)
        models[model_id] = {"assets": [asset]}
    _model_total(models)
    return models


def _transformers_vlm_models(verify: bool) -> dict[str, dict[str, Any]]:
    from models.ocr.transformers_vlm.storage import _TRANSFORMERS_VLM_MODEL_SOURCES

    models: dict[str, dict[str, Any]] = {}
    for model_id, spec in _TRANSFORMERS_VLM_MODEL_SOURCES.items():
        models[model_id] = {
            "assets": _hf_bundle(spec.repo, list(spec.files), verify=verify)
        }
    _model_total(models)
    return models


def _load_easyocr_catalog() -> tuple[dict[str, Any], dict[str, Any]]:
    import importlib.util

    spec = importlib.util.find_spec("easyocr")
    search = getattr(spec, "submodule_search_locations", None) if spec is not None else None
    config_path = Path(next(iter(search))) / "config.py" if search else None
    if config_path is not None and config_path.is_file():
        module_spec = importlib.util.spec_from_file_location("_koma_easyocr_config", config_path)
        if module_spec is not None and module_spec.loader is not None:
            module = importlib.util.module_from_spec(module_spec)
            module_spec.loader.exec_module(module)
            detection = getattr(module, "detection_models", None)
            recognition = getattr(module, "recognition_models", None)
            if isinstance(detection, dict) and isinstance(recognition, dict):
                return detection, recognition
    from easyocr.config import detection_models, recognition_models

    return detection_models, recognition_models


def _easyocr_pinned_sha() -> dict[tuple[str, str, int], str]:
    pinned: dict[tuple[str, str, int], str] = {}
    if not SNAPSHOT_PATH.is_file():
        return pinned
    try:
        snapshot = json.loads(SNAPSHOT_PATH.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return pinned
    models = snapshot.get("models") if isinstance(snapshot, dict) else None
    entry = models.get("easyocr") if isinstance(models, dict) else None
    if not isinstance(entry, dict):
        return pinned
    raw_assets: list[object] = []
    detection = entry.get("detection")
    if isinstance(detection, dict):
        raw_assets.append(detection)
    languages = entry.get("languages")
    if isinstance(languages, dict):
        raw_assets.extend(languages.values())
    for asset in raw_assets:
        if not isinstance(asset, dict):
            continue
        target = str(asset.get("target") or "")
        url = str(asset.get("url") or "")
        sha = str(asset.get("sha256") or "").lower()
        try:
            size = int(asset.get("size") or 0)
        except (TypeError, ValueError):
            continue
        if (
            target
            and url
            and size > 0
            and len(sha) == 64
            and all(char in "0123456789abcdef" for char in sha)
        ):
            pinned[(target, url, size)] = sha
    return pinned


def _easyocr_models(verify: bool) -> dict[str, dict[str, Any]]:
    from models.ocr.easyocr.storage import _EASYOCR_BUCKETS

    detection_models, recognition_models = _load_easyocr_catalog()
    supported = {str(bucket["recognition_file"]) for bucket in _EASYOCR_BUCKETS.values()}
    if not detection_models:
        raise SystemExit("easyocr config has no detection models")
    first_detector = next(iter(detection_models.values()))
    if not isinstance(first_detector, dict):
        raise SystemExit("easyocr detection catalog entry is malformed")
    detection_filename = str(first_detector["filename"])

    specs: dict[str, dict[str, Any]] = {}
    for generation in ("gen1", "gen2"):
        generation_specs = recognition_models.get(generation, {})
        if not isinstance(generation_specs, dict):
            continue
        for spec in generation_specs.values():
            if isinstance(spec, dict) and str(spec.get("filename")) in supported:
                specs[str(spec["filename"])] = spec
    for spec in detection_models.values():
        if isinstance(spec, dict) and str(spec.get("filename")) == detection_filename:
            specs[detection_filename] = spec

    pins = {} if verify else _easyocr_pinned_sha()

    def resolve(spec: dict[str, Any]) -> dict[str, Any]:
        url = str(spec["url"])
        info = _github_asset(url)
        size = int(info["size"])
        resolved_url = str(info["url"])
        target = str(spec["filename"])
        pinned = pins.get((target, resolved_url, size))
        if pinned is None:
            _, sha256 = _download_sha256(resolved_url, expected_size=size)
        else:
            sha256 = pinned
        return _asset(url.rsplit("/", 1)[-1], size, sha256, url=resolved_url, target=target)

    detection = resolve(specs[detection_filename])
    languages = {
        filename: resolve(spec)
        for filename, spec in sorted(specs.items())
        if filename != detection_filename
    }
    return {
        "easyocr": {
            "detection": detection,
            "languages": languages,
            "totalBytes": int(detection["size"]),
        }
    }


def _meiki_models(verify: bool) -> dict[str, dict[str, Any]]:
    from models.ocr.meiki.storage import MEIKI_HF_REPO, MEIKI_MODEL_FILES

    models: dict[str, dict[str, Any]] = {
        "meiki_ocr": {
            "assets": _hf_bundle(MEIKI_HF_REPO, list(MEIKI_MODEL_FILES), verify=verify)
        }
    }
    _model_total(models)
    return models


def _glm_ocr_onnx_models(verify: bool) -> dict[str, dict[str, Any]]:
    from models.ocr.glm_ocr_onnx.storage import _MODEL_FILES, _MODEL_REPO

    models: dict[str, dict[str, Any]] = {
        "glm_ocr_onnx": {"assets": _hf_bundle(_MODEL_REPO, list(_MODEL_FILES), verify=verify)}
    }
    _model_total(models)
    return models


def _enhance_models(verify: bool) -> dict[str, dict[str, Any]]:
    from models.enhance.storage import ENHANCE_MODEL_SPECS

    models: dict[str, dict[str, Any]] = {}
    for model_id, spec in ENHANCE_MODEL_SPECS.items():
        if str(spec.get("install_strategy") or "") != MANAGED_INSTALL_STRATEGY:
            continue
        pairs: list[tuple[str, str]] = [
            (str(spec["source_path"]), str(spec["target"])),
        ]
        for extra in spec.get("extra_files") or ():
            pairs.append((str(extra["source_path"]), str(extra["target"])))
        source_paths = [pair[0] for pair in pairs]
        targets = {pair[0]: pair[1] for pair in pairs}
        models[model_id] = {
            "assets": _hf_bundle(
                str(spec["repo"]),
                source_paths,
                verify=verify,
                revision=str(spec.get("revision", HF_REVISION)),
                targets=targets,
            )
        }
    _model_total(models)
    return models


def _manga_ocr_models(verify: bool) -> dict[str, dict[str, Any]]:
    from models.ocr.manga_ocr.storage import REQUIRED_FILES, _HF_REPO

    bundle = _hf_bundle(_HF_REPO, [item.name for item in REQUIRED_FILES], verify=verify)
    for asset, managed in zip(bundle, REQUIRED_FILES):
        asset["sha256"] = managed.sha256
    models: dict[str, dict[str, Any]] = {"manga_ocr": {"assets": bundle}}
    _model_total(models)
    return models


def _paddleocr_vl_manga_models(verify: bool) -> dict[str, dict[str, Any]]:
    from models.ocr.paddleocr_vl_manga.storage import (
        _HF_REPO,
        _HF_REVISION,
        _MODEL_FILES,
        _PINNED_SHA256,
    )

    bundle = _hf_bundle(
        _HF_REPO,
        list(_MODEL_FILES),
        verify=verify,
        revision=_HF_REVISION,
    )
    for asset in bundle:
        pinned = _PINNED_SHA256.get(str(asset["path"]))
        if pinned:
            asset["sha256"] = pinned
    models: dict[str, dict[str, Any]] = {"paddleocr_vl_manga": {"assets": bundle}}
    _model_total(models)
    return models


def _local_image_edit_models(verify: bool) -> dict[str, dict[str, Any]]:
    from models.image_edit.registry import LOCAL_IMAGE_EDIT_SPECS

    models: dict[str, dict[str, Any]] = {}
    for model_id, spec in LOCAL_IMAGE_EDIT_SPECS.items():
        assets: list[dict[str, Any]] = []
        for group in spec.assets:
            assets.extend(
                _hf_bundle(
                    group.hf_repo,
                    list(group.files),
                    targets=dict(group.targets) if group.targets else None,
                    verify=verify,
                )
            )
        models[model_id] = {"assets": assets}
    _model_total(models)
    return models


def _segmentation_models(verify: bool) -> dict[str, dict[str, Any]]:
    from models.segmentation.storage import (
        COMIC_TEXT_MASK_MODEL_ID,
        _BUNDLE_REPOS,
        _COMIC_TEXT_MASK_FILE,
        _COMIC_TEXT_MASK_REPO,
        _COMIC_TEXT_MASK_SHA256,
    )

    asset = _hf_bundle(_COMIC_TEXT_MASK_REPO, [_COMIC_TEXT_MASK_FILE], verify=verify)[0]
    asset["sha256"] = _COMIC_TEXT_MASK_SHA256
    models: dict[str, dict[str, Any]] = {COMIC_TEXT_MASK_MODEL_ID: {"assets": [asset]}}
    for model_id, (repo, files) in _BUNDLE_REPOS.items():
        models[model_id] = {"assets": _hf_bundle(repo, list(files), verify=verify)}
    _model_total(models)
    return models


def _sota_ocr_models(verify: bool) -> dict[str, dict[str, Any]]:
    from models.ocr.baberu.storage import BABERU_FILES, BABERU_MODEL_ID, BABERU_REPO
    from models.ocr.charspot.storage import CHARSPOT_FILES, CHARSPOT_MODEL_ID, CHARSPOT_REPO
    from models.ocr.hayai.storage import HAYAI_FILES, HAYAI_MODEL_ID, HAYAI_REPO
    from models.ocr.hunyuan_gguf.storage import (
        HUNYUAN_OCR_GGUF_FILES,
        HUNYUAN_OCR_GGUF_MODEL_ID,
        HUNYUAN_OCR_GGUF_REPO,
    )
    from models.ocr.manga_ocr_mobile.storage import (
        MANGA_OCR_MOBILE_FILES,
        MANGA_OCR_MOBILE_MODEL_ID,
        MANGA_OCR_MOBILE_REPO,
    )
    from models.ocr.ppocr_v6.storage import (
        PPOCR_V6_MANGA_FILES,
        PPOCR_V6_MANGA_MODEL_ID,
        PPOCR_V6_MANGA_REPO,
        PPOCR_V6_MEDIUM_MODEL_ID,
        PPOCR_V6_MEDIUM_REC_FILES,
        PPOCR_V6_MEDIUM_REC_REPO,
        PPOCR_V6_MEDIUM_SHARED_FILES,
    )
    from models.ocr.script_router import OSD_ROUTER_FILES, OSD_ROUTER_MODEL_ID, _OSD_REPO

    catalogs: tuple[tuple[str, str, tuple[str, ...]], ...] = (
        (BABERU_MODEL_ID, BABERU_REPO, BABERU_FILES),
        (HAYAI_MODEL_ID, HAYAI_REPO, HAYAI_FILES),
        (HUNYUAN_OCR_GGUF_MODEL_ID, HUNYUAN_OCR_GGUF_REPO, HUNYUAN_OCR_GGUF_FILES),
        (CHARSPOT_MODEL_ID, CHARSPOT_REPO, CHARSPOT_FILES),
        (MANGA_OCR_MOBILE_MODEL_ID, MANGA_OCR_MOBILE_REPO, MANGA_OCR_MOBILE_FILES),
        (PPOCR_V6_MANGA_MODEL_ID, PPOCR_V6_MANGA_REPO, PPOCR_V6_MANGA_FILES),
        (OSD_ROUTER_MODEL_ID, _OSD_REPO, OSD_ROUTER_FILES),
    )
    models: dict[str, dict[str, Any]] = {
        model_id: {"assets": _hf_bundle(repo, list(files), verify=verify)}
        for model_id, repo, files in catalogs
    }
    manga_by_path = {
        str(asset["path"]): asset for asset in models[PPOCR_V6_MANGA_MODEL_ID]["assets"]
    }
    shared: list[dict[str, Any]] = []
    for path in PPOCR_V6_MEDIUM_SHARED_FILES:
        asset = manga_by_path.get(path)
        if asset is None:
            raise SystemExit(f"{PPOCR_V6_MANGA_REPO}: missing file {path}")
        shared.append(asset)
    rec_assets = _hf_bundle(
        PPOCR_V6_MEDIUM_REC_REPO,
        list(PPOCR_V6_MEDIUM_REC_FILES),
        verify=verify,
    )
    models[PPOCR_V6_MEDIUM_MODEL_ID] = {"assets": [*rec_assets, *shared]}
    _model_total(models)
    return models


BUILDERS = (
    ("paddleocr", _paddleocr_models),
    ("meiki", _meiki_models),
    ("glm_ocr_onnx", _glm_ocr_onnx_models),
    ("enhance", _enhance_models),
    ("manga_ocr", _manga_ocr_models),
    ("paddleocr_vl_manga", _paddleocr_vl_manga_models),
    ("inpainting", _inpainting_models),
    ("translation", _translation_models),
    ("pororo", _pororo_models),
    ("detection", _detection_models),
    ("segmentation", _segmentation_models),
    ("sota_ocr", _sota_ocr_models),
    ("transformers_vlm", _transformers_vlm_models),
    ("easyocr", _easyocr_models),
    ("image_edit", _local_image_edit_models),
)


def _install_metadata(models: dict[str, dict[str, Any]]) -> dict[str, dict[str, str]]:
    from models.enhance.storage import ENHANCE_MODEL_SPECS

    install: dict[str, dict[str, str]] = {
        model_id: {"strategy": MANAGED_INSTALL_STRATEGY, "endpoint": INSTALL_ENDPOINT}
        for model_id in models
    }
    for model_id, spec in ENHANCE_MODEL_SPECS.items():
        strategy = str(spec.get("install_strategy") or "").strip() or "unknown"
        entry = {"strategy": strategy}
        if strategy == MANAGED_INSTALL_STRATEGY:
            entry["endpoint"] = INSTALL_ENDPOINT
        install[model_id] = entry
    return install


def build_snapshot(*, verify: bool) -> dict[str, object]:
    models: dict[str, Any] = {}
    for _group, builder in BUILDERS:
        models.update(builder(verify))
    return {
        "sources": {
            "huggingface": {"api": HF_TREE_API, "revision": HF_REVISION},
            "modelscope": {"api": MODELSCOPE_API, "repo": MODELSCOPE_REPO},
            "github": {"api": GITHUB_RELEASE_API},
        },
        "models": models,
        "install": _install_metadata(models),
    }


def serialize(snapshot: dict[str, object]) -> str:
    return json.dumps(snapshot, indent=2, sort_keys=True, ensure_ascii=False) + "\n"


REGISTRY_FILES = (
    BACKEND_ROOT.parent / "interface" / "src" / "models" / "translation-text-model-registry-data.ts",
    BACKEND_ROOT.parent / "interface" / "src" / "models" / "translation-image-model-registry-data.ts",
)


def human_size(total_bytes: int) -> str:
    value = float(total_bytes)
    for unit in ("B", "KB", "MB", "GB"):
        if value < 1024 or unit == "GB":
            return f"{value:.2f}{unit}" if unit != "B" else f"{int(value)}B"
        value /= 1024
    return f"{value:.2f}GB"


def _registry_total(snapshot: dict[str, object], model_id: str) -> int | None:
    models = snapshot.get("models")
    if not isinstance(models, dict):
        return None
    entry = models.get(model_id)
    if not isinstance(entry, dict):
        return None
    total = entry.get("totalBytes")
    return int(total) if isinstance(total, int) else None


def registry_size_drift(snapshot: dict[str, object]) -> list[str]:
    drifted: list[str] = []
    for path in REGISTRY_FILES:
        if not path.exists():
            continue
        text = path.read_text(encoding="utf-8")
        for match in re.finditer(r'id: "([^"]+)"', text):
            model_id = match.group(1)
            total = _registry_total(snapshot, model_id)
            if total is None:
                continue
            end = text.find("\n  },", match.end())
            if end < 0:
                continue
            block = text[match.end():end]
            declared = re.search(r'fileSize: "([^"]*)"', block)
            if declared and not _same_size(declared.group(1), human_size(total)):
                drifted.append(
                    f"{path.name}: {model_id} declares {declared.group(1)}, "
                    f"upstream says {human_size(total)}"
                )
    return drifted


def _same_size(current: str, size: str) -> bool:
    def to_bytes(raw: str) -> int:
        match = re.match(r"^\s*([\d.]+)\s*([KMGT]?B)\s*$", raw, re.IGNORECASE)
        if not match:
            return -1
        units = {"B": 1, "KB": 1024, "MB": 1024 ** 2, "GB": 1024 ** 3, "TB": 1024 ** 4}
        return int(float(match.group(1)) * units[match.group(2).upper()])

    current_bytes = to_bytes(current)
    size_bytes = to_bytes(size)
    if current_bytes < 0 or size_bytes < 0:
        return False
    return abs(current_bytes - size_bytes) <= max(1024, size_bytes * 0.02)


def _check_offline_snapshot() -> int:
    if not SNAPSHOT_PATH.exists():
        print(f"missing snapshot: {SNAPSHOT_PATH}")
        return 1
    try:
        snapshot = json.loads(SNAPSHOT_PATH.read_text(encoding="utf-8"))
    except Exception as exc:  # noqa: BLE001
        print(f"invalid snapshot JSON: {exc}")
        return 1
    models = snapshot.get("models")
    if not isinstance(models, dict) or not models:
        print("snapshot models map is missing or empty")
        return 1
    for model_id, entry in models.items():
        if not isinstance(entry, dict):
            print(f"malformed model entry: {model_id}")
            return 1
        raw_assets = entry.get("assets")
        if isinstance(raw_assets, list):
            asset_list = raw_assets
        elif isinstance(entry.get("languages"), dict):
            asset_list = []
            if isinstance(entry.get("detection"), dict):
                asset_list.append(entry["detection"])
            for lang_entry in entry["languages"].values():
                if isinstance(lang_entry, dict):
                    asset_list.append(lang_entry)
        else:
            print(f"malformed model entry: {model_id}")
            return 1
        asset_sum = 0
        for asset in asset_list:
            sha = str(asset.get("sha256") or "")
            size = int(asset.get("size") or 0)
            if len(sha) != 64 or any(c not in "0123456789abcdef" for c in sha.lower()) or size <= 0:
                print(f"invalid asset in {model_id}: {asset}")
                return 1
            asset_sum += size
        if isinstance(raw_assets, list):
            if int(entry.get("totalBytes") or 0) != asset_sum:
                print(f"totalBytes mismatch in {model_id}: {entry.get('totalBytes')} != {asset_sum}")
                return 1
        elif int(entry.get("totalBytes") or 0) <= 0:
            print(f"invalid totalBytes in {model_id}: {entry.get('totalBytes')}")
            return 1
    drifted = registry_size_drift(snapshot)
    if drifted:
        print("registry fileSize drift warnings:")
        for line in drifted:
            print(f"  - {line}")
    print(f"offline snapshot OK ({len(models)} models)")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="fail when the snapshot drifted")
    parser.add_argument("--check-offline", action="store_true", help="validate local snapshot without network")
    parser.add_argument("--verify", action="store_true", help="re-download and hash every asset")
    args = parser.parse_args()

    if args.check_offline:
        return _check_offline_snapshot()

    snapshot = build_snapshot(verify=args.verify)
    payload = serialize(snapshot)

    if args.check:
        if not SNAPSHOT_PATH.exists():
            print(f"missing snapshot: {SNAPSHOT_PATH}")
            return 1
        current = SNAPSHOT_PATH.read_text(encoding="utf-8")
        if current != payload:
            print(f"model asset manifest drifted: {SNAPSHOT_PATH}")
            print("run: python packages/mini-backend/scripts/generate_model_asset_manifest.py")
            return 1
        drifted = registry_size_drift(snapshot)
        if drifted:
            print("registry sizes drifted from the manifest:")
            for line in drifted:
                print(f"  {line}")
            return 1
        print(f"model asset manifest is up to date: {SNAPSHOT_PATH}")
        print("registry sizes match the manifest")
        return 0

    SNAPSHOT_PATH.parent.mkdir(parents=True, exist_ok=True)
    SNAPSHOT_PATH.write_text(payload, encoding="utf-8", newline="\n")
    drifted = registry_size_drift(snapshot)
    if drifted:
        print("registry entries to update:")
        for line in drifted:
            print(f"  {line}")
    models = snapshot["models"]
    assert isinstance(models, dict)
    for model_id, entry in models.items():
        print(f"{model_id}: {entry['totalBytes']} bytes")
    print(f"wrote {SNAPSHOT_PATH}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
