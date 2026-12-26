"""engine.loaded(): whether a zone check checked against everything. Read by
Copilot's take-off card (zone_checked), which the ground unit acts on."""
import pytest

from app.zones import engine


@pytest.fixture(autouse=True)
def restore():
    yield
    engine._source_ok = None
    engine.set_zones([])


def test_a_complete_load_counts_and_a_skipped_zone_does_not():
    engine.set_zones([])
    assert engine.loaded() is True
    engine.set_zones([{"id": "bad", "name": "Broken", "zone_class": "red", "geometry": {"type": "Nope"}}])
    assert engine.loaded() is False


@pytest.mark.asyncio
async def test_a_failed_reload_clears_it_but_keeps_the_old_zones(monkeypatch):
    import app.db as db
    engine.set_zones([{"id": "r1", "name": "Hostel", "zone_class": "red",
                       "geometry": {"type": "Polygon", "coordinates": [[[78, 17], [78.1, 17], [78.1, 17.1], [78, 17]]]}}])
    assert engine.loaded() is True
    monkeypatch.setattr(db, "db_available", lambda: False)
    await engine.reload()
    assert engine.loaded() is False
    assert len(engine.snapshot()) == 1                   # still enforced, just unproven


def test_on_the_edge_only_a_clean_pull_counts():
    engine.set_zones([])
    engine.require_source()
    assert engine.loaded() is False                      # an empty copy proves nothing
    engine.set_source_ok(True)
    assert engine.loaded() is True
    engine.set_source_ok(False)                          # a pull that skipped a zone row
    assert engine.loaded() is False


def test_the_cloud_ignores_source_reports():
    engine.set_zones([])
    engine.set_source_ok(False)                          # not the edge: no effect
    assert engine.loaded() is True


def test_a_clean_pull_vouches_only_for_so_long(monkeypatch):
    engine.set_zones([])
    engine.require_source()
    engine.set_source_ok(True)
    assert engine.loaded() is True
    monkeypatch.setattr(engine, "SOURCE_MAX_AGE_S", -1.0)   # offline past the limit
    assert engine.loaded() is False
