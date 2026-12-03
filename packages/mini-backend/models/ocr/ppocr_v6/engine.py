from __future__ import annotations

from pathlib import Path
from typing import Sequence

from core.device import OnnxProviderSpec
from models.ocr.paddleocr.engine import PPOCRV5RecEngine
from models.ocr.ppocr_v6.storage import (
    PPOCR_V6_MANGA_MODEL_ID,
    PPOCR_V6_MEDIUM_DICT_FILENAME,
    PPOCR_V6_MEDIUM_MODEL_ID,
    ensure_ppocr_v6_medium_dict,
    resolve_ppocr_v6_model_dir,
)


class PPOCRV6MangaEngine(PPOCRV5RecEngine):
    key = PPOCR_V6_MANGA_MODEL_ID
    name = "PP-OCRv6 Manga (ONNX)"

    def __init__(
        self,
        providers: Sequence[OnnxProviderSpec] | None = None,
        model_dir: str | Path | None = None,
    ) -> None:
        resolved = model_dir if model_dir is not None else resolve_ppocr_v6_model_dir(PPOCR_V6_MANGA_MODEL_ID)
        super().__init__(
            providers=providers,
            rec_model_filename="rec/manga_rec.onnx",
            dict_filename="ppocrv6_dict.txt",
            det_model_filename="det/manga_det.onnx",
            model_dir=resolved,
            model_id=PPOCR_V6_MANGA_MODEL_ID,
        )


class PPOCRV6MediumEngine(PPOCRV5RecEngine):
    key = PPOCR_V6_MEDIUM_MODEL_ID
    name = "PP-OCRv6 Medium (ONNX)"

    def __init__(
        self,
        providers: Sequence[OnnxProviderSpec] | None = None,
        model_dir: str | Path | None = None,
    ) -> None:
        resolved = Path(model_dir).expanduser().resolve() if model_dir is not None else resolve_ppocr_v6_model_dir(PPOCR_V6_MEDIUM_MODEL_ID)
        super().__init__(
            providers=providers,
            rec_model_filename="inference.onnx",
            dict_filename=PPOCR_V6_MEDIUM_DICT_FILENAME,
            det_model_filename="det/manga_det.onnx",
            model_dir=resolved,
            model_id=PPOCR_V6_MEDIUM_MODEL_ID,
        )

    def _load_runtime(self):  # type: ignore[override]
        if (self.model_dir / "inference.onnx").is_file():
            dict_path = ensure_ppocr_v6_medium_dict(self.model_dir)
            self._dict_rel = dict_path.name
            self.dict_path = dict_path
        return super()._load_runtime()
