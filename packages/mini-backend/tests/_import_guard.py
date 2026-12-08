"""Narrow optional-import skips for the backend suite.

CI re-raises every import failure. Locally, only a missing optional
third-party package may become a skip reason. First-party import bugs and
every other exception stay failures.
"""

from __future__ import annotations

import os

_FIRST_PARTY_ROOTS: frozenset[str] = frozenset(
    {
        "app",
        "cli",
        "core",
        "models",
        "pipelines",
        "routers",
        "schemas",
        "scripts",
        "services",
        "tests",
        "utils",
        "mini_backend_tools",
    }
)
_CI_DISABLED: frozenset[str] = frozenset({"", "0", "false", "no", "off"})


def ci_is_enabled() -> bool:
    raw = os.environ.get("CI")
    if raw is None:
        return False
    return raw.strip().lower() not in _CI_DISABLED


def _is_first_party(module_name: str | None) -> bool:
    if not module_name:
        return False
    root = module_name.split(".", 1)[0]
    return root in _FIRST_PARTY_ROOTS


def optional_import_error(exc: BaseException) -> ModuleNotFoundError:
    """Return ``exc`` only when a local run may skip for a missing optional package."""
    if ci_is_enabled():
        raise exc
    if not isinstance(exc, ModuleNotFoundError):
        raise exc
    if not exc.name or not exc.name.strip() or _is_first_party(exc.name):
        raise exc
    return exc
