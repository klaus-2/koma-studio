from __future__ import annotations

from collections.abc import Sequence
from dataclasses import asdict, dataclass, field
from io import BytesIO
import importlib.util
import json
from pathlib import Path
from typing import Any

from PIL import Image
from psd_tools import PSDImage
from psd_tools.constants import BlendMode, Compression, Resource
from psd_tools.psd.image_resources import ImageResource

_HAS_PHOTOSHOPAPI = importlib.util.find_spec("photoshopapi") is not None

_COMPRESSION_MAP: dict[str, Compression] = {
    "rle": Compression.RLE,
    "zip": Compression.ZIP,
    "raw": Compression.RAW,
}

GROUP_ORIGINAL = "Original"
GROUP_INPAINTED_PATCHES = "Inpainted Patches"
GROUP_EDITABLE_TEXT = "Editable Text"
_KOMA_META_MAGIC = "KOMA_NATIVE_PSD_V1:"


@dataclass(slots=True)
class NativeTextLayerSpec:
    name: str
    text: str
    left: int = 0
    top: int = 0
    width: int = 100
    height: int = 40
    font_family: str = "Arial"
    font_size: float = 16.0
    color_rgb: tuple[int, int, int] = (0, 0, 0)
    alignment: str = "center"
    bold: bool = False
    italic: bool = False
    outline_width: float = 0.0
    outline_color_rgb: tuple[int, int, int] = (255, 255, 255)
    style_ranges: list[dict[str, Any]] = field(default_factory=list)
    image: Image.Image | None = None

    def to_metadata_dict(self) -> dict[str, Any]:
        data = asdict(self)
        data.pop("image", None)
        data["color_rgb"] = list(self.color_rgb)
        data["outline_color_rgb"] = list(self.outline_color_rgb)
        return data

    @classmethod
    def from_metadata_dict(cls, raw: dict[str, Any]) -> "NativeTextLayerSpec":
        color = raw.get("color_rgb") or [0, 0, 0]
        outline_color = raw.get("outline_color_rgb") or [255, 255, 255]
        return cls(
            name=str(raw.get("name", "text")),
            text=str(raw.get("text", "")),
            left=int(raw.get("left", 0)),
            top=int(raw.get("top", 0)),
            width=max(1, int(raw.get("width", 100))),
            height=max(1, int(raw.get("height", 40))),
            font_family=str(raw.get("font_family", "Arial")),
            font_size=float(raw.get("font_size", 16.0)),
            color_rgb=(int(color[0]), int(color[1]), int(color[2])),
            alignment=str(raw.get("alignment", "center")),
            bold=bool(raw.get("bold", False)),
            italic=bool(raw.get("italic", False)),
            outline_width=float(raw.get("outline_width", 0.0)),
            outline_color_rgb=(
                int(outline_color[0]),
                int(outline_color[1]),
                int(outline_color[2]),
            ),
            style_ranges=list(raw.get("style_ranges") or []),
            image=None,
        )


@dataclass(slots=True)
class BulkPsdPageSpec:
    page_name: str
    original: Image.Image
    cleaned: Image.Image | None = None
    text_layers: list[NativeTextLayerSpec] = field(default_factory=list)


@dataclass(slots=True)
class ImportedPsdDocument:
    width: int
    height: int
    composite_image: Image.Image
    original_image: Image.Image | None
    cleaned_image: Image.Image | None
    text_layers: list[NativeTextLayerSpec]
    pages: dict[str, list[NativeTextLayerSpec]] = field(default_factory=dict)


def _normalize_compression(compression: str) -> Compression:
    key = (compression or "rle").strip().lower()
    if key not in _COMPRESSION_MAP:
        raise ValueError(f"Unsupported PSD compression: {compression}")
    return _COMPRESSION_MAP[key]


def _placeholder_text_image(spec: NativeTextLayerSpec) -> Image.Image:
    if spec.image is not None:
        return spec.image.convert("RGBA")
    return Image.new("RGBA", (max(1, spec.width), max(1, spec.height)), (0, 0, 0, 0))


def _encode_koma_metadata(payload: dict[str, Any]) -> bytes:
    encoded = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    return f"{_KOMA_META_MAGIC}{encoded}".encode("utf-8")


def _decode_koma_metadata(psd: PSDImage) -> dict[str, Any] | None:
    res = psd.image_resources.get(Resource.IPTC_NAA)
    if res is None or not getattr(res, "data", None):
        return None
    raw_bytes = bytes(res.data)
    try:
        text = raw_bytes.decode("utf-8")
    except UnicodeDecodeError:
        return None
    if not text.startswith(_KOMA_META_MAGIC):
        return None
    try:
        parsed = json.loads(text[len(_KOMA_META_MAGIC) :])
        return parsed if isinstance(parsed, dict) else None
    except json.JSONDecodeError:
        return None


def export_native_psd(
    *,
    original: Image.Image,
    cleaned: Image.Image | None,
    text_layers: Sequence[NativeTextLayerSpec],
    output_path: Path,
    inpainted_patches: Sequence[tuple[str, Image.Image, int, int]] | None = None,
    compression: str = "rle",
) -> Path:
    output_path.parent.mkdir(parents=True, exist_ok=True)
    comp = _normalize_compression(compression)
    orig_rgba = original.convert("RGBA")
    psd = PSDImage.new(mode="RGB", size=orig_rgba.size, depth=8)

    orig_group = psd.create_group(name=GROUP_ORIGINAL)
    orig_layer = psd.create_pixel_layer(
        image=orig_rgba,
        name="original_scan",
        top=0,
        left=0,
        compression=comp,
        blend_mode=BlendMode.NORMAL,
        opacity=255,
    )
    orig_layer.move_to_group(orig_group)

    patch_group = psd.create_group(name=GROUP_INPAINTED_PATCHES)
    if cleaned is not None:
        cleaned_layer = psd.create_pixel_layer(
            image=cleaned.convert("RGBA"),
            name="cleaned_base",
            top=0,
            left=0,
            compression=comp,
            blend_mode=BlendMode.NORMAL,
            opacity=255,
        )
        cleaned_layer.move_to_group(patch_group)
    for patch_name, patch_img, left, top in inpainted_patches or ():
        p_layer = psd.create_pixel_layer(
            image=patch_img.convert("RGBA"),
            name=patch_name,
            top=int(top),
            left=int(left),
            compression=comp,
            blend_mode=BlendMode.NORMAL,
            opacity=255,
        )
        p_layer.move_to_group(patch_group)

    text_group = psd.create_group(name=GROUP_EDITABLE_TEXT)
    for idx, spec in enumerate(text_layers):
        layer_img = _placeholder_text_image(spec)
        t_layer = psd.create_pixel_layer(
            image=layer_img,
            name=spec.name or f"text_{idx:03d}",
            top=max(0, int(spec.top)),
            left=max(0, int(spec.left)),
            compression=comp,
            blend_mode=BlendMode.NORMAL,
            opacity=255,
        )
        t_layer.move_to_group(text_group)

    meta_payload = {
        "version": 1,
        "engine": "photoshopapi" if _HAS_PHOTOSHOPAPI else "koma_native_psd",
        "text_layers": [spec.to_metadata_dict() for spec in text_layers],
    }
    psd.image_resources[Resource.IPTC_NAA] = ImageResource(
        key=Resource.IPTC_NAA,
        name="",
        data=_encode_koma_metadata(meta_payload),
    )
    psd.save(str(output_path), encoding="utf-8")
    return output_path


def export_bulk_multipage_psd(
    pages: Sequence[BulkPsdPageSpec],
    output_path: Path,
    *,
    compression: str = "rle",
) -> Path:
    if not pages:
        raise ValueError("Bulk PSD export requires at least one page")
    output_path.parent.mkdir(parents=True, exist_ok=True)
    comp = _normalize_compression(compression)
    max_w = max(p.original.width for p in pages)
    max_h = max(p.original.height for p in pages)
    psd = PSDImage.new(mode="RGB", size=(max_w, max_h), depth=8)

    pages_meta: dict[str, list[dict[str, Any]]] = {}
    for idx, page in enumerate(pages, start=1):
        group_name = page.page_name or f"Page {idx:03d}"
        page_group = psd.create_group(name=group_name)
        page_group.visible = idx == 1
        orig_layer = psd.create_pixel_layer(
            image=page.original.convert("RGBA"),
            name=f"{group_name}_original",
            top=0,
            left=0,
            compression=comp,
        )
        orig_layer.move_to_group(page_group)
        if page.cleaned is not None:
            clean_layer = psd.create_pixel_layer(
                image=page.cleaned.convert("RGBA"),
                name=f"{group_name}_cleaned",
                top=0,
                left=0,
                compression=comp,
            )
            clean_layer.move_to_group(page_group)
        for t_idx, spec in enumerate(page.text_layers):
            t_layer = psd.create_pixel_layer(
                image=_placeholder_text_image(spec),
                name=spec.name or f"{group_name}_text_{t_idx:03d}",
                top=max(0, int(spec.top)),
                left=max(0, int(spec.left)),
                compression=comp,
            )
            t_layer.move_to_group(page_group)
        pages_meta[group_name] = [s.to_metadata_dict() for s in page.text_layers]

    psd.image_resources[Resource.IPTC_NAA] = ImageResource(
        key=Resource.IPTC_NAA,
        name="",
        data=_encode_koma_metadata({"version": 1, "bulk_pages": pages_meta}),
    )
    psd.save(str(output_path), encoding="utf-8")
    return output_path


def _extract_native_type_layers(psd: PSDImage) -> list[NativeTextLayerSpec]:
    extracted: list[NativeTextLayerSpec] = []
    for layer in psd.descendants():
        if layer.kind == "type":
            text_val = getattr(layer, "text", "") or ""
            left = int(getattr(layer, "left", 0))
            top = int(getattr(layer, "top", 0))
            width = max(1, int(getattr(layer, "width", 100)))
            height = max(1, int(getattr(layer, "height", 40)))
            extracted.append(
                NativeTextLayerSpec(
                    name=str(getattr(layer, "name", "type_layer")),
                    text=str(text_val),
                    left=left,
                    top=top,
                    width=width,
                    height=height,
                )
            )
    return extracted


def import_native_psd(psd_source: Path | bytes) -> ImportedPsdDocument:
    if isinstance(psd_source, bytes):
        psd = PSDImage.open(BytesIO(psd_source))
    else:
        psd = PSDImage.open(str(psd_source))

    composite = psd.composite().convert("RGBA")
    original_img: Image.Image | None = None
    cleaned_img: Image.Image | None = None

    for layer in psd.descendants():
        lname = (getattr(layer, "name", "") or "").strip().lower()
        if layer.is_group():
            continue
        if original_img is None and lname in {"original_scan", "scan_original", "background"}:
            original_img = layer.composite().convert("RGBA")
        elif cleaned_img is None and lname in {"cleaned_base", "cleaned_image"}:
            cleaned_img = layer.composite().convert("RGBA")

    meta = _decode_koma_metadata(psd)
    text_layers: list[NativeTextLayerSpec] = []
    pages: dict[str, list[NativeTextLayerSpec]] = {}

    if meta is not None:
        raw_layers = meta.get("text_layers")
        if isinstance(raw_layers, list):
            for entry in raw_layers:
                if isinstance(entry, dict):
                    text_layers.append(NativeTextLayerSpec.from_metadata_dict(entry))
        raw_pages = meta.get("bulk_pages")
        if isinstance(raw_pages, dict):
            for page_name, items in raw_pages.items():
                if isinstance(items, list):
                    pages[str(page_name)] = [
                        NativeTextLayerSpec.from_metadata_dict(e)
                        for e in items
                        if isinstance(e, dict)
                    ]

    if not text_layers:
        text_layers = _extract_native_type_layers(psd)

    return ImportedPsdDocument(
        width=psd.width,
        height=psd.height,
        composite_image=composite,
        original_image=original_img,
        cleaned_image=cleaned_img,
        text_layers=text_layers,
        pages=pages,
    )
