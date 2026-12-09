from models.translation.base_translator import (
    BaseTranslator,
    TranslationInputRegion,
    TranslationTextResult,
)

__all__ = [
    "BaseTranslator",
    "TranslationInputRegion",
    "TranslationTextResult",
    "get_translation_engine",
    "list_translation_models",
]


def __getattr__(name: str) -> object:
    # Lazy: models.translation.factory imports the translation package, so the
    # factory is only loaded when one of its names is actually requested.
    if name in {"get_translation_engine", "list_translation_models"}:
        from importlib import import_module

        factory = import_module("models.translation.factory")
        return getattr(factory, name)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


def __dir__() -> list[str]:
    return sorted(__all__)
