
from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path
from typing import Any

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from models import manifests  # noqa: E402
from models.image_edit import registry as image_edit_registry  # noqa: E402

_REQUIRED_COMPONENT_DIRS = {
    "instruct_pix2pix": {"feature_extractor", "scheduler", "text_encoder", "tokenizer", "unet", "vae"},
    "magicbrush_lcm": {"feature_extractor", "scheduler", "text_encoder", "tokenizer", "unet", "vae"},
    "hq_edit": {"feature_extractor", "scheduler", "text_encoder", "tokenizer", "unet", "vae"},
    "sdxl_instruct_pix2pix": {"scheduler", "text_encoder", "text_encoder_2", "tokenizer", "tokenizer_2", "unet", "vae"},
    "flux2_klein_4b": {"scheduler", "text_encoder", "tokenizer", "transformer", "vae"},
    "flux2_klein_4b_gguf_q2": {"scheduler", "text_encoder", "tokenizer", "transformer", "vae", "gguf"},
    "flux2_klein_4b_gguf_q4": {"scheduler", "text_encoder", "tokenizer", "transformer", "vae", "gguf"},
    "flux2_klein_4b_gguf_q8": {"scheduler", "text_encoder", "tokenizer", "transformer", "vae", "gguf"},
    "longcat_image_edit_turbo": {"scheduler", "text_encoder", "text_processor", "tokenizer", "transformer", "vae"},
    "qwen_image_edit_2511": {"processor", "scheduler", "text_encoder", "tokenizer", "transformer", "vae"},
    "qwen_image_edit_2511_gguf_q2": {"processor", "scheduler", "text_encoder", "tokenizer", "transformer", "vae", "gguf"},
    "qwen_image_edit_2511_gguf_q4": {"processor", "scheduler", "text_encoder", "tokenizer", "transformer", "vae", "gguf"},
    "firered_image_edit_1_1": {"processor", "scheduler", "text_encoder", "tokenizer", "transformer", "vae"},
    "firered_image_edit_1_1_gguf_q3": {"processor", "scheduler", "text_encoder", "tokenizer", "transformer", "vae", "gguf"},
    "rorem_sdcpp": {"gguf"},
    "flux3_klein_sdcpp": {"gguf"},
    "qwen_image_2_1_sdcpp": {"gguf"},
    "qwen_controlnet_inpaint": set(),
}


class ImageEditBundleCompletenessTests(unittest.TestCase):
    def test_every_bundle_is_fully_manifested(self) -> None:
        for model_id, spec in image_edit_registry.LOCAL_IMAGE_EDIT_SPECS.items():
            with self.subTest(model_id=model_id):
                assets = manifests.manifest_assets_by_path(model_id)
                required = spec.required_local_paths()
                missing = [path for path in required if path not in assets]
                self.assertEqual(missing, [], f"{model_id} missing from the manifest")

    def test_every_bundle_installs_its_component_folders(self) -> None:
        for model_id, spec in image_edit_registry.LOCAL_IMAGE_EDIT_SPECS.items():
            with self.subTest(model_id=model_id):
                required = spec.required_local_paths()
                installed_dirs = {path.split("/", 1)[0] for path in required if "/" in path}
                expected = _REQUIRED_COMPONENT_DIRS[model_id]
                self.assertEqual(
                    expected - installed_dirs,
                    set(),
                    f"{model_id} does not install the folders its pipeline loads: "
                    f"{sorted(expected - installed_dirs)}",
                )

    def test_instruct_pix2pix_installs_the_feature_extractor(self) -> None:
        """The CLIPImageProcessor is built from feature_extractor/."""
        spec = image_edit_registry.LOCAL_IMAGE_EDIT_SPECS["instruct_pix2pix"]
        required = spec.required_local_paths()
        self.assertIn(
            "feature_extractor/preprocessor_config.json",
            required,
            "InstructPix2Pix needs feature_extractor/preprocessor_config.json "
            "to build its image processor",
        )

    def test_model_index_declares_the_feature_extractor(self) -> None:
        """The pinned index of InstructPix2Pix must declare a feature extractor."""
        if "instruct_pix2pix" not in _INDEX_PAYLOADS:
            self.skipTest("Offline or HuggingFace unreachable during test run.")
        entry = manifests.model_entry("instruct_pix2pix")
        assert entry is not None
        index_asset = next(
            asset for asset in entry["assets"] if asset["path"] == "model_index.json"
        )
        index = json.loads(_INDEX_PAYLOADS[model_id := "instruct_pix2pix"])
        del index_asset, model_id
        self.assertIn("feature_extractor", index)

    def test_installer_reports_file_counts_not_byte_sizes(self) -> None:
        """report_file must receive file indices and total count, never byte sizes."""
        import tempfile
        from unittest.mock import patch
        from core.hf_download import progress_bridge_var
        from models.image_edit import storage as image_edit_storage

        reported: list[tuple[str | None, int | None, int | None]] = []

        class _FakeBridge:
            def declare_total(self, total_bytes: int) -> None:
                pass

            def report_download(self, file_key: str, delta_bytes: int) -> None:
                pass

            def report_phase(self, phase: str) -> None:
                pass

            def report_file(
                self,
                filename: str | None,
                completed: int | None = None,
                total: int | None = None,
            ) -> None:
                reported.append((filename, completed, total))

            def raise_if_cancelled(self) -> None:
                pass

        spec = image_edit_registry.LOCAL_IMAGE_EDIT_SPECS["flux2_klein_4b_gguf_q4"]
        expected_total_files = len(spec.required_local_paths())

        with tempfile.TemporaryDirectory() as root:
            token = progress_bridge_var.set(_FakeBridge())
            try:
                with (
                    patch.object(
                        image_edit_storage,
                        "resolve_model_dir",
                        return_value=Path(root) / "flux2_klein_4b_gguf_q4",
                    ),
                    patch.object(
                        image_edit_storage,
                        "ensure_file_from_hf",
                        return_value={"size": 1, "sha256": "0" * 64, "downloaded": False},
                    ),
                ):
                    image_edit_storage.ensure_local_image_edit_model_installed(
                        "flux2_klein_4b_gguf_q4"
                    )
            finally:
                progress_bridge_var.reset(token)

        self.assertEqual(len(reported), expected_total_files + 1)
        for idx in range(expected_total_files):
            _name, completed, total = reported[idx]
            self.assertEqual(completed, idx)
            self.assertEqual(total, expected_total_files)
            self.assertLess(total, 2**32 - 1)
        self.assertEqual(
            reported[-1],
            ("gguf/flux-2-klein-4b-Q4_K_M.gguf", expected_total_files, expected_total_files),
        )


_INDEX_PAYLOADS: dict[str, str] = {}


def setUpModule() -> None:
    _load_index_payloads()


def _load_index_payloads() -> None:
    """Load the pinned model_index.json payload of every bundle."""
    import hashlib
    import urllib.request

    for model_id, spec in image_edit_registry.LOCAL_IMAGE_EDIT_SPECS.items():
        for group in spec.assets:
            if group.hf_repo != spec.hf_repo:
                continue
            url = f"https://huggingface.co/{group.hf_repo}/resolve/main/model_index.json"
            try:
                with urllib.request.urlopen(url, timeout=30) as response:
                    payload = response.read().decode("utf-8")
            except OSError:
                continue
            _INDEX_PAYLOADS[model_id] = payload
            digest = hashlib.sha256(payload.encode("utf-8")).hexdigest()
            entry = manifests.model_entry(model_id)
            assert entry is not None
            index_asset = next(
                asset for asset in entry["assets"] if asset["path"] == "model_index.json"
            )
            if index_asset["sha256"] != digest:
                raise AssertionError(
                    f"{model_id} pins a model_index.json digest that differs from "
                    "the upstream file"
                )
            break


if __name__ == "__main__":
    unittest.main()
