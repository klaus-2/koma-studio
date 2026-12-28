from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

from core.hf_download import ensure_file_from_hf, progress_bridge_var, report_bridge_file
from core.models_store import resolve_model_dir
from models.manifests import (
    manifest_asset_is_valid,
    manifest_assets_by_path,
    manifest_declared_total,
)


logger = logging.getLogger(__name__)

_LOCAL_TRANSLATION_MODELS: dict[str, dict[str, Any]] = {
    "sugoi_v4_ja_en_ct2": {
        "repo": "entai2965/sugoi-v4-ja-en-ctranslate2",
        "files": [
            "config.json",
            "model.bin",
            "source_vocabulary.json",
            "target_vocabulary.json",
            "spm/spm.en.nopretok.model",
            "spm/spm.en.nopretok.vocab",
            "spm/spm.ja.nopretok.model",
            "spm/spm.ja.nopretok.vocab",
        ],
    },
    "m2m100_1_2b_ct2": {
        "repo": "entai2965/m2m100-1.2B-ctranslate2",
        "files": [
            "config.json",
            "model.bin",
            "sentencepiece.bpe.model",
            "shared_vocabulary.json",
            "vocab.json",
        ],
    },
    "vntl_llama3_8b_v2": {
        "repo": "lmg-anon/vntl-llama3-8b-v2-gguf",
        "files": ["vntl-llama3-8b-v2-hf-q8_0.gguf"],
        "kind": "gguf",
    },
    "lfm2_350m_enjp_mt": {
        "repo": "LiquidAI/LFM2-350M-ENJP-MT-GGUF",
        "files": ["LFM2-350M-ENJP-MT-Q4_0.gguf"],
        "kind": "gguf",
    },
    "sakura_galtransl_7b_v3_7": {
        "repo": "SakuraLLM/Sakura-GalTransl-7B-v3.7",
        "files": ["Sakura-Galtransl-7B-v3.7-IQ4_XS.gguf"],
        "kind": "gguf",
    },
    "sakura_1_5b_qwen2_5_v1_0": {
        "repo": "shing3232/Sakura-1.5B-Qwen2.5-v1.0-GGUF-IMX",
        "files": ["sakura-1.5b-qwen2.5-v1.0-Q5KS.gguf"],
        "kind": "gguf",
    },
    "hunyuan_7b_mt_v1_0": {
        "repo": "Mungert/Hunyuan-MT-7B-GGUF",
        "files": ["Hunyuan-MT-7B-q4_k_m.gguf"],
        "kind": "gguf",
    },
    "hy_mt3_1_8b": {
        "repo": "tencent/Hy-MT3-1.8B-GGUF",
        "files": ["Hy-MT3-1.8B-Q4_K_M.gguf"],
        "kind": "gguf",
    },
    "index_translate_9b": {
        "repo": "IndexTeam/Index-Translate-9B-GGUF",
        "revision": "645939fbab839a656f1bc39975a872bc8ad749f8",
        "files": ["Index-Translate-9B.Q4_K_M.gguf"],
        "kind": "gguf",
    },
    "hy_mt3_7b": {
        "repo": "tencent/Hy-MT3-7B-GGUF",
        "files": ["Hy-MT3-7B-Q4_K_M.gguf"],
        "kind": "gguf",
    },
    "hy_mt3_30b_a3b": {
        "repo": "tencent/Hy-MT3-30B-A3B-GGUF",
        "files": ["Hy-MT3-30B-A3B-Q4_K_M.gguf"],
        "kind": "gguf",
    },
    "gemma4_e4b_mt": {
        "repo": "unsloth/gemma-4-E4B-it-GGUF",
        "files": ["gemma-4-E4B-it-Q4_K_M.gguf", "mmproj-F16.gguf"],
        "kind": "gguf",
    },
    "gemma4_12b_mt": {
        "repo": "unsloth/gemma-4-12B-it-GGUF",
        "files": ["gemma-4-12b-it-Q4_K_M.gguf", "mmproj-F16.gguf"],
        "kind": "gguf",
    },
    "gemma4_26b_a4b_mt": {
        "repo": "unsloth/gemma-4-26B-A4B-it-GGUF",
        "files": ["gemma-4-26B-A4B-it-UD-Q4_K_M.gguf", "mmproj-F16.gguf"],
        "kind": "gguf",
    },
    "qwen3_8b_mt": {
        "repo": "Qwen/Qwen3-8B-GGUF",
        "files": ["Qwen3-8B-Q4_K_M.gguf"],
        "kind": "gguf",
    },
    "eurollm_9b_2512": {
        "repo": "mradermacher/EuroLLM-9B-Instruct-2512-GGUF",
        "files": ["EuroLLM-9B-Instruct-2512.Q4_K_M.gguf"],
        "kind": "gguf",
    },
    "translategemma_4b": {
        "repo": "mradermacher/translategemma-4b-it-GGUF",
        "files": ["translategemma-4b-it.Q4_K_M.gguf", "translategemma-4b-it.mmproj-Q8_0.gguf"],
        "kind": "gguf",
    },
    "hunyuan_mt_chimera_7b": {
        "repo": "Mungert/Hunyuan-MT-Chimera-7B-GGUF",
        "files": ["Hunyuan-MT-Chimera-7B-q4_k_m.gguf"],
        "kind": "gguf",
    },
    "galtransl_v4_4b": {
        "repo": "SakuraLLM/GalTransl-v4-4B-2601",
        "files": ["Galtransl-v4-4B-2601-Q5_K_S.gguf"],
        "kind": "gguf",
    },
    "sakura_14b_qwen3": {
        "repo": "SakuraLLM/Sakura-14B-Qwen3-v1.5-GGUF",
        "files": ["sakura-14b-qwen3-v1.5-iq4xs.gguf"],
        "kind": "gguf",
    },
    # The transformers runtime loads every file from the model directory, so
    # the SentencePiece vocabs and both spm files are required, not optional.
    # Helsinki-NLP publishes these weights as a pre-1.6 pickle, not safetensors.
    # The loader checks the pinned sha256 and rewrites model.safetensors; the
    # download set stays pytorch_model.bin so that pin still applies.
    "opus-mt-ja-en": {
        "repo": "Helsinki-NLP/opus-mt-ja-en",
        "files": [
            "config.json",
            "generation_config.json",
            "pytorch_model.bin",
            "source.spm",
            "target.spm",
            "tokenizer_config.json",
            "vocab.json",
        ],
        "kind": "transformers",
    },
    "opus-mt-zh-en": {
        "repo": "Helsinki-NLP/opus-mt-zh-en",
        "files": [
            "config.json",
            "generation_config.json",
            "pytorch_model.bin",
            "source.spm",
            "target.spm",
            "tokenizer_config.json",
            "vocab.json",
        ],
        "kind": "transformers",
    },
    # A sharded checkpoint: the weights live in three shards plus an index, so
    # a single "pytorch_model.bin" URL can never describe it.
    "nllb-200-3.3b": {
        "repo": "facebook/nllb-200-3.3B",
        "files": [
            "config.json",
            "generation_config.json",
            "pytorch_model-00001-of-00003.bin",
            "pytorch_model-00002-of-00003.bin",
            "pytorch_model-00003-of-00003.bin",
            "pytorch_model.bin.index.json",
            "sentencepiece.bpe.model",
            "special_tokens_map.json",
            "tokenizer.json",
            "tokenizer_config.json",
        ],
        "kind": "transformers",
    },
    # CT2 int8 repos keep the vocab outside model.bin, and the filename differs
    # per repo (600M: plain-text shared_vocabulary.txt; 1.3B: JSON). The
    # transformers 1.3B repo is a plain single-file checkpoint (no index).
    "nllb-200-600m-int8": {
        "repo": "JustFrederik/nllb-200-distilled-600M-ct2-int8",
        "files": [
            "config.json",
            "model.bin",
            "sentencepiece.bpe.model",
            "shared_vocabulary.txt",
            "special_tokens_map.json",
            "tokenizer.json",
            "tokenizer_config.json",
        ],
    },
    "nllb-200-1.3b": {
        "repo": "facebook/nllb-200-distilled-1.3B",
        "files": [
            "config.json",
            "generation_config.json",
            "pytorch_model.bin",
            "sentencepiece.bpe.model",
            "special_tokens_map.json",
            "tokenizer.json",
            "tokenizer_config.json",
        ],
        "kind": "transformers",
    },
    "nllb-200-1.3b-int8-ct2": {
        "repo": "OpenNMT/nllb-200-distilled-1.3B-ct2-int8",
        "files": [
            "config.json",
            "generation_config.json",
            "model.bin",
            "shared_vocabulary.json",
            "special_tokens_map.json",
            "tokenizer.json",
            "tokenizer_config.json",
        ],
    },
}


def _get_translation_model_source(model_id: str) -> dict[str, Any]:
    normalized = (model_id or "").strip().lower()
    source = _LOCAL_TRANSLATION_MODELS.get(normalized)
    if not source:
        raise RuntimeError(
            f"Invalid local translation model for managed install: {model_id}"
        )
    return source


def resolve_local_translation_model_dir(model_id: str) -> Path | None:
    return resolve_model_dir(model_id.strip().lower())


def local_translation_runtime_ready(model_id: str) -> bool:
    """True only when every managed file exists.

    A key without a managed file set (the direct-download catalog entries) is
    never ready, and a partial directory is never ready either.
    """
    normalized = (model_id or "").strip().lower()
    source = _LOCAL_TRANSLATION_MODELS.get(normalized)
    if source is None:
        return False
    model_dir = resolve_local_translation_model_dir(normalized)
    if model_dir is None:
        return False
    assets_by_path = manifest_assets_by_path(normalized)
    for item in source["files"]:
        relative_path = str(item).strip()
        file_path = model_dir / relative_path
        try:
            if not file_path.exists():
                return False
            asset = assets_by_path.get(relative_path)
            if asset is None:
                continue
            if file_path.stat().st_size != int(asset["size"]):
                return False
        except OSError:
            return False
        except (KeyError, TypeError, ValueError):
            logger.warning(
                "Translation readiness hit malformed manifest data for %s", normalized
            )
            return False
    return True


def ensure_local_translation_model_installed(model_id: str) -> dict[str, Any]:
    normalized = (model_id or "").strip().lower()
    source = _get_translation_model_source(normalized)
    model_dir = resolve_local_translation_model_dir(normalized)
    if model_dir is None:
        raise RuntimeError(
            "KOMA_MODELS_ROOT is not configured for managed local translation installs.",
        )

    assets_by_path = manifest_assets_by_path(normalized)
    managed_files = [str(item).strip() for item in source["files"]]
    missing = [path for path in managed_files if path not in assets_by_path]
    if missing:
        raise RuntimeError(
            f"Managed translation model '{normalized}' has assets missing from "
            f"the model asset manifest: {', '.join(missing)}"
        )
    malformed = [
        path for path in managed_files if not manifest_asset_is_valid(assets_by_path[path])
    ]
    if malformed:
        raise RuntimeError(
            f"Managed translation model '{normalized}' has malformed manifest "
            f"asset digests or sizes: {', '.join(malformed)}"
        )
    total_bytes = manifest_declared_total(normalized)
    if total_bytes is None:
        raise RuntimeError(
            f"Managed translation model '{normalized}' has a malformed manifest "
            "totalBytes."
        )

    bridge = progress_bridge_var.get()
    if bridge is not None:
        bridge.declare_total(int(total_bytes))

    model_dir.mkdir(parents=True, exist_ok=True)
    files_payload: list[dict[str, Any]] = []
    total_files = len(managed_files)
    for index, relative_path in enumerate(managed_files):
        report_bridge_file(relative_path, index, total_files)
        target_path = model_dir / relative_path
        asset = assets_by_path[relative_path]
        payload = ensure_file_from_hf(
            repo=str(source["repo"]),
            candidate_paths=[relative_path],
            target_path=target_path,
            revision=source.get("revision", "main"),
            expected_sha256=str(asset["sha256"]),
            expected_size=int(asset["size"]),
        )
        files_payload.append(
            {
                "target": relative_path,
                "source": payload["path"],
                "sha256": payload["sha256"],
                "downloaded": payload["downloaded"],
            }
        )
    if total_files > 0:
        report_bridge_file(managed_files[-1], total_files, total_files)

    return {
        "modelId": normalized,
        "directory": str(model_dir),
        "fileCount": len(files_payload),
        "files": files_payload,
        "repo": str(source["repo"]),
    }
