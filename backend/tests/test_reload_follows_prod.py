"""The live server must not restart because its files changed."""
import runpy

import pytest


@pytest.mark.parametrize("value, reload", [("0", False), ("1", True), (None, True)])
def test_reload_flag(monkeypatch, value, reload):
    import uvicorn
    seen = {}
    monkeypatch.setattr(uvicorn, "run", lambda *a, **k: seen.update(k))
    monkeypatch.delenv("HYRAK_RELOAD", raising=False)
    if value is not None:
        monkeypatch.setenv("HYRAK_RELOAD", value)
    runpy.run_module("app.main", run_name="__main__")
    assert seen["reload"] is reload
