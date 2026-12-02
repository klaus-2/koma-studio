from __future__ import annotations

from collections import deque
from dataclasses import dataclass
from io import BytesIO
from typing import Any, Literal

import cv2
import httpx
import numpy as np
from PIL import Image

ColorizationBackend = Literal["inknhue", "flux2_lora", "api"]

COLORIZATION_MODEL_SPECS: dict[str, dict[str, Any]] = {
    "inknhue": {
        "repo_id": "memmaptensor/inknhue",
        "license": "Apache-2.0",
        "backend": "inknhue",
        "supports_reference": True,
        "local": True,
    },
    "flux2_lora": {
        "repo_id": "thedeoxen/FLUX.2-klein-9B-manga-colorization-by-reference-LORA",
        "base_model": "FLUX.2-klein-9B",
        "license": "non-commercial",
        "backend": "flux2_lora",
        "supports_reference": True,
        "local": True,
    },
    "api": {
        "repo_id": "external-colorizer-api",
        "license": "custom",
        "backend": "api",
        "supports_reference": True,
        "local": False,
    },
}


@dataclass(slots=True)
class ColorizationResult:
    image: Image.Image
    backend: ColorizationBackend
    used_reference: bool


class ColorizationHistoryBuffer:
    def __init__(self, max_pages: int = 4) -> None:
        self._ab_means: deque[tuple[float, float]] = deque(maxlen=max(1, max_pages))

    def push_reference(self, rgb: np.ndarray) -> None:
        lab = cv2.cvtColor(rgb, cv2.COLOR_RGB2LAB).astype(np.float32)
        mask = (lab[:, :, 0] > 35) & (lab[:, :, 0] < 235)
        if np.any(mask):
            a_mean = float(np.mean(lab[:, :, 1][mask]))
            b_mean = float(np.mean(lab[:, :, 2][mask]))
        else:
            a_mean = float(np.mean(lab[:, :, 1]))
            b_mean = float(np.mean(lab[:, :, 2]))
        self._ab_means.append((a_mean, b_mean))

    def average_ab(self) -> tuple[float, float] | None:
        if not self._ab_means:
            return None
        a_avg = sum(item[0] for item in self._ab_means) / len(self._ab_means)
        b_avg = sum(item[1] for item in self._ab_means) / len(self._ab_means)
        return (a_avg, b_avg)

    def __len__(self) -> int:
        return len(self._ab_means)


def colorize_inknhue_cielab(
    manga_rgb: np.ndarray,
    *,
    reference_rgb: np.ndarray | None = None,
    history: ColorizationHistoryBuffer | None = None,
    saturation: float = 1.0,
) -> np.ndarray:
    lab = cv2.cvtColor(manga_rgb, cv2.COLOR_RGB2LAB).astype(np.float32)
    l_chan = lab[:, :, 0]

    target_a = 136.0
    target_b = 142.0
    if reference_rgb is not None:
        ref_resized = cv2.resize(
            reference_rgb,
            (manga_rgb.shape[1], manga_rgb.shape[0]),
            interpolation=cv2.INTER_AREA,
        )
        ref_lab = cv2.cvtColor(ref_resized, cv2.COLOR_RGB2LAB).astype(np.float32)
        chroma_a = ref_lab[:, :, 1] - 128.0
        chroma_b = ref_lab[:, :, 2] - 128.0
        if history is not None:
            history.push_reference(reference_rgb)
    else:
        hist_ab = history.average_ab() if history is not None else None
        if hist_ab is not None:
            target_a, target_b = hist_ab
        chroma_a = np.full_like(l_chan, target_a - 128.0)
        chroma_b = np.full_like(l_chan, target_b - 128.0)

    midtone_weight = np.clip((l_chan - 28.0) / 40.0, 0.0, 1.0) * np.clip(
        (246.0 - l_chan) / 30.0, 0.0, 1.0
    )
    sat = max(0.0, min(2.5, float(saturation)))
    out_lab = np.empty_like(lab)
    out_lab[:, :, 0] = l_chan
    out_lab[:, :, 1] = np.clip(128.0 + chroma_a * midtone_weight * sat, 0.0, 255.0)
    out_lab[:, :, 2] = np.clip(128.0 + chroma_b * midtone_weight * sat, 0.0, 255.0)
    return cv2.cvtColor(out_lab.astype(np.uint8), cv2.COLOR_LAB2RGB)


class ColorizerService:
    def __init__(self) -> None:
        self.history = ColorizationHistoryBuffer(max_pages=4)

    def colorize(
        self,
        image: Image.Image,
        *,
        backend: ColorizationBackend = "inknhue",
        reference_image: Image.Image | None = None,
        api_url: str | None = None,
        api_key: str | None = None,
        saturation: float = 1.0,
        use_history: bool = True,
    ) -> ColorizationResult:
        rgb = np.asarray(image.convert("RGB"), dtype=np.uint8)
        ref_arr = (
            np.asarray(reference_image.convert("RGB"), dtype=np.uint8)
            if reference_image is not None
            else None
        )

        if backend == "inknhue":
            hist = self.history if use_history else None
            colored = colorize_inknhue_cielab(
                rgb,
                reference_rgb=ref_arr,
                history=hist,
                saturation=saturation,
            )
            return ColorizationResult(
                image=Image.fromarray(colored, mode="RGB"),
                backend="inknhue",
                used_reference=ref_arr is not None or (hist is not None and len(hist) > 0),
            )

        if backend == "flux2_lora":
            raise RuntimeError(
                "FLUX.2-klein-9B LoRA weights are not installed locally"
            )

        if backend == "api":
            if not api_url:
                raise ValueError("api_url is required for API colorization backend")
            buf = BytesIO()
            image.convert("RGB").save(buf, format="PNG")
            headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
            resp = httpx.post(
                api_url,
                files={"file": ("page.png", buf.getvalue(), "image/png")},
                headers=headers,
                timeout=60.0,
            )
            resp.raise_for_status()
            out_img = Image.open(BytesIO(resp.content)).convert("RGB")
            return ColorizationResult(
                image=out_img,
                backend="api",
                used_reference=ref_arr is not None,
            )

        raise ValueError(f"Unsupported colorization backend: {backend}")
