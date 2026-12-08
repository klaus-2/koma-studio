import threading
from abc import abstractmethod
from pathlib import Path

from models.execution import run_inference
from models.translation.base_translator import (
    BaseTranslator,
    TranslationRequest,
    TranslationTextResult,
)
from models.translation.errors import LocalModelError
from models.translation.local_storage import resolve_local_translation_model_dir


def normalize_output_whitespace(text: str) -> str:
    return " ".join(text.replace("\u2581", " ").split())


class LocalTranslatorBase(BaseTranslator):
    """Runs blocking local inference off the event loop.

    One lock per instance: ctranslate2/llama.cpp handles must not be driven
    concurrently from several threads, and the lazy model load must also be
    serialized so two first-callers do not load the weights twice.
    """

    def __init__(self, *, key: str, model_dir: str | Path | None) -> None:
        resolved = (
            Path(model_dir).expanduser().resolve()
            if model_dir
            else resolve_local_translation_model_dir(key)
        )
        if resolved is None:
            raise LocalModelError(f"Managed models directory is not configured for {key}.")
        self.model_dir: Path = resolved
        self._inference_lock = threading.Lock()
        self._close_lock = threading.Lock()
        self._in_inference = False
        self._close_pending = False

    def _validate_language_pair(self, request: TranslationRequest) -> None:
        return None

    @abstractmethod
    def _ensure_runtime(self) -> None: ...

    @abstractmethod
    def _infer(self, request: TranslationRequest) -> list[TranslationTextResult]: ...

    def _exit_inference(self) -> None:
        """Mark inference exited and close any runtime deferred during the call."""
        with self._close_lock:
            self._in_inference = False

    def _translate_blocking(self, request: TranslationRequest) -> list[TranslationTextResult]:
        with self._inference_lock:
            with self._close_lock:
                self._in_inference = True
            try:
                self._ensure_runtime()
                return self._infer(request)
            finally:
                self._exit_inference()

    async def _translate(self, request: TranslationRequest) -> list[TranslationTextResult]:
        if not request.regions:
            return []
        self._validate_language_pair(request)
        return await run_inference(lambda: self._translate_blocking(request))
