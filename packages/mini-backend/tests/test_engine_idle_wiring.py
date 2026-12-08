"""Engine idle sweeper wiring: every factory registers its engine cache for
idle eviction, and the real local-api app starts and stops the sweeper task
through its lifespan.
"""

from __future__ import annotations

import os
from pathlib import Path
import sys

import pytest
from fastapi.testclient import TestClient

os.environ["MINI_BACKEND_WARMUP_DETECTOR"] = "0"

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from _import_guard import optional_import_error

from core import engine_idle  # noqa: E402

_FACTORY_IMPORT_ERROR: Exception | None = None
try:
    from models.detection import factory as _detection_factory  # noqa: E402, F401
    from models.enhance import factory as _enhance_factory  # noqa: E402, F401
    from models.inpainting import factory as _inpainting_factory  # noqa: E402, F401
    from models.ocr import factory as _ocr_factory  # noqa: E402, F401
    from models.segmentation import factory as _segmentation_factory  # noqa: E402, F401
    from models.translation import factory as _translation_factory  # noqa: E402, F401
except Exception as exc:  # pragma: no cover - optional runtime deps
    _FACTORY_IMPORT_ERROR = optional_import_error(exc)

_APP_IMPORT_ERROR: Exception | None = None
try:
    import app as mini_app
except Exception as exc:  # pragma: no cover - optional runtime deps
    _APP_IMPORT_ERROR = optional_import_error(exc)

_EXPECTED_IDLE_CACHE_NAMES: frozenset[str] = frozenset(
    {"ocr", "translator", "segmentation", "inpainting", "detector", "enhancer"}
)


@pytest.mark.skipif(
    _FACTORY_IMPORT_ERROR is not None,
    reason=f"optional runtime dependencies missing: {_FACTORY_IMPORT_ERROR}",
)
def test_factories_register_idle_caches() -> None:
    registered = engine_idle.registered_idle_cache_names()
    missing = _EXPECTED_IDLE_CACHE_NAMES - registered
    assert missing == frozenset()


@pytest.mark.skipif(
    _APP_IMPORT_ERROR is not None,
    reason=f"optional runtime dependencies missing: {_APP_IMPORT_ERROR}",
)
def test_app_lifespan_starts_and_stops_sweeper() -> None:
    from models.execution import reset_inference_workers

    assert engine_idle.get_idle_sweeper_task() is None
    sweeper = None
    try:
        with TestClient(mini_app.app) as client:
            response = client.get("/health")
            assert response.status_code == 200
            assert response.json() == {"healthy": True}
            sweeper = engine_idle.get_idle_sweeper_task()
            assert sweeper is not None
            assert not sweeper.done()
    finally:
        reset_inference_workers()
    assert sweeper is not None
    assert sweeper.done()
    assert engine_idle.get_idle_sweeper_task() is None
