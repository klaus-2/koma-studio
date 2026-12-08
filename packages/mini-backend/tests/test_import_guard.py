from __future__ import annotations

import pytest

from _import_guard import optional_import_error


def test_ci_reraises_a_missing_optional_package(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("CI", "1")
    error = ModuleNotFoundError("missing optional package", name="onnxruntime")
    with pytest.raises(ModuleNotFoundError):
        optional_import_error(error)


def test_local_run_keeps_a_missing_optional_package(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("CI", raising=False)
    error = ModuleNotFoundError("missing optional package", name="onnxruntime")
    assert optional_import_error(error) is error


@pytest.mark.parametrize("name", ["routers.foo", "core.bar", "app", "cli", "scripts.tool"])
def test_local_run_reraises_first_party_modules(
    monkeypatch: pytest.MonkeyPatch,
    name: str,
) -> None:
    monkeypatch.delenv("CI", raising=False)
    error = ModuleNotFoundError(f"missing {name}", name=name)
    with pytest.raises(ModuleNotFoundError):
        optional_import_error(error)


@pytest.mark.parametrize("name", [None, "", "   "])
def test_local_run_reraises_nameless_module_not_found(
    monkeypatch: pytest.MonkeyPatch,
    name: str | None,
) -> None:
    monkeypatch.delenv("CI", raising=False)
    error = ModuleNotFoundError("manual module error", name=name)
    with pytest.raises(ModuleNotFoundError):
        optional_import_error(error)


@pytest.mark.parametrize(
    "error",
    [
        NameError("factory"),
        ImportError("cannot import factory"),
        SyntaxError("broken"),
        AttributeError("missing"),
        RuntimeError("boom"),
    ],
)
def test_local_run_reraises_non_missing_module_errors(
    monkeypatch: pytest.MonkeyPatch,
    error: Exception,
) -> None:
    monkeypatch.delenv("CI", raising=False)
    with pytest.raises(type(error)):
        optional_import_error(error)


@pytest.mark.parametrize("value", ["", "0", "false", "no", "off"])
def test_disabled_ci_values_stay_local(monkeypatch: pytest.MonkeyPatch, value: str) -> None:
    monkeypatch.setenv("CI", value)
    error = ModuleNotFoundError("missing optional package", name="nonexistent_third_party_pkg")
    assert optional_import_error(error) is error
