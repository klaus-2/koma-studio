from __future__ import annotations

from pathlib import Path
import xml.etree.ElementTree as ET

from PIL import Image
from psd_tools import PSDImage

from core.languages import (
    get_language_label,
    get_target_language_options,
    has_rtl_script,
    normalize_language_code,
)
from models.translation.lang_codes import (
    _deepl_target_lang,
    _google_lang,
    _libretranslate_target_lang,
    _microsoft_target_lang,
    _yandex_target_lang,
)
from models.translation.local_ctranslate2 import (
    _needs_echo_retry,
    resolve_m2m100_language,
)
from models.translation.local_transformers import _NLLB_LANGUAGE_CODES
from models.translation.prompts import _llm_system_prompt
from schemas.export import ExportRequest, PipelineResult, TextLayerEngine
from services.cloud_aio_ai import _language_label as cloud_language_label
from utils.mokuro_export import InteropRegion, export_svg_text_handoff
from utils.photoshop_text_layers import TextLayerEntry, TextLayerStyle, requires_raster_layer
from utils.psd_exporter import PSDExporter


def test_persian_registered_in_canonical_language_catalog() -> None:
    target_codes = [item["value"] for item in get_target_language_options()]
    assert "fa" in target_codes
    assert get_language_label("fa") == "Persian"
    for alias in ("fa", "FA", "farsi", "Farsi", "fa-IR", "fa_ir", "pes", "Persian"):
        assert normalize_language_code(alias) == "fa"


def test_persian_prompts_and_provider_code_mappings() -> None:
    prompt = _llm_system_prompt("ja", "fa", translation_notes_enabled=False)
    assert "Persian" in prompt
    assert cloud_language_label("fa") == "Persian"
    assert _google_lang("fa") == "fa"
    assert _microsoft_target_lang("fa") == "fa"
    assert _yandex_target_lang("fa") == "fa"
    assert _deepl_target_lang("fa") == "FA"
    assert _libretranslate_target_lang("fa") == "fa"


def test_persian_supported_by_local_nmt_adapters() -> None:
    assert _NLLB_LANGUAGE_CODES["fa"] == "pes_Arab"
    assert resolve_m2m100_language("fa") == "fa"
    assert _needs_echo_retry("これは日本語のテストです", "これは日本語のテストです", "fa") is True
    assert _needs_echo_retry("これは日本語のテストです", "این یک آزمایش فارسی است", "fa") is False


def test_has_rtl_script_detects_rtl_scripts_and_ignores_utf8_bom() -> None:
    assert has_rtl_script("سلام دنیا!") is True
    assert has_rtl_script("فصل 12: KŌMA Studio آماده است") is True
    assert has_rtl_script("می‌روم") is True
    assert has_rtl_script("مرحبا") is True
    assert has_rtl_script("שלום") is True
    assert has_rtl_script("\uFEFFHello world 123!") is False
    assert has_rtl_script("Hello world 123!") is False
    assert has_rtl_script("日本語テスト") is False
    assert has_rtl_script("") is False
    assert has_rtl_script(None) is False


def test_svg_handoff_sets_rtl_attributes_for_persian_regions() -> None:
    svg = export_svg_text_handoff(
        800,
        1200,
        [
            InteropRegion(region_id="r_fa", bbox=(10, 20, 210, 120), text="سلام دنیا!"),
            InteropRegion(region_id="r_en", bbox=(10, 140, 210, 240), text="Hello world!"),
        ],
    )
    root = ET.fromstring(svg)
    assert root.attrib.get("direction") is None
    assert root.attrib.get("unicode-bidi") is None
    text_nodes = {
        node.attrib.get("id"): node
        for node in root.findall("{http://www.w3.org/2000/svg}text")
    }
    fa_node = text_nodes["r_fa"]
    en_node = text_nodes["r_en"]
    assert fa_node.attrib.get("direction") == "rtl"
    assert fa_node.attrib.get("unicode-bidi") == "embed"
    assert en_node.attrib.get("direction") is None
    assert en_node.attrib.get("unicode-bidi") is None


def test_photoshop_text_layers_normalize_direction_and_rasterize_rtl_content() -> None:
    assert requires_raster_layer({"textDirection": "rtl"}) is True
    assert requires_raster_layer({"textDirection": "auto"}, text="سلام دنیا!") is True
    assert requires_raster_layer({"wrappedText": "می‌خواهم بروم."}) is True
    assert requires_raster_layer({"textDirection": "auto"}, text="\uFEFFPlain English") is False

    normalized_none = TextLayerStyle.model_validate({"textDirection": None})
    assert normalized_none.text_direction == "auto"
    normalized_upper = TextLayerStyle.model_validate({"textDirection": "RTL"})
    assert normalized_upper.text_direction == "rtl"
    assert normalized_upper.requires_raster is True

    wrapped_rtl = TextLayerStyle.model_validate({"wrappedText": "سلام دنیا!"})
    assert wrapped_rtl.requires_raster is True

    rtl_entry = TextLayerEntry(
        name="bubble_fa",
        text="سلام دنیا!",
        style=TextLayerStyle(fontFamily="Vazirmatn", fontSize=24),
    )
    assert rtl_entry.is_editable is False

    ltr_entry = TextLayerEntry(
        name="bubble_en",
        text="Hello world!",
        style=TextLayerStyle(fontFamily="Arial", fontSize=24),
    )
    assert ltr_entry.is_editable is True


def test_psd_exporter_keeps_rtl_layers_rasterized_under_photoshop_engine(tmp_path: Path) -> None:
    base = Image.new("RGB", (200, 200), (255, 255, 255))
    mask = Image.new("L", (200, 200), 0)
    layer_img = Image.new("RGBA", (80, 40), (20, 20, 20, 255))
    result = PipelineResult(
        original=base,
        cleaned=base.copy(),
        mask=mask,
        detections=[],
        render_text_layers=[
            {
                "name": "rendered_text_fa",
                "text": "سلام دنیا!",
                "left": 20,
                "top": 30,
                "image": layer_img,
                "style": {"fontFamily": "Vazirmatn", "fontSize": 24, "textDirection": "auto"},
            },
            {
                "name": "rendered_text_en",
                "text": "Hello world!",
                "left": 20,
                "top": 100,
                "image": layer_img,
                "style": {"fontFamily": "Arial", "fontSize": 24, "textDirection": "auto"},
            },
        ],
    )
    output_path = tmp_path / "rtl-photoshop-engine.psd"
    PSDExporter().export(
        result,
        output_path,
        ExportRequest(text_layer_engine=TextLayerEngine.PHOTOSHOP),
    )
    psd = PSDImage.open(str(output_path))
    layer_names = [layer.name for layer in psd.descendants()]
    assert "rendered_text_fa" in layer_names
    assert "rendered_text_en" not in layer_names
