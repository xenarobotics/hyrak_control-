"""Linked devices (docs/redesign/SYNC.md, step 1).

The route tests run without a database: scope and service are replaced.
The service test needs a real Postgres and runs only when
HYRAK_TEST_DATABASE_URL points at a SCRATCH database (never the live one);
it runs in a subprocess so its settings and engine cannot leak.
"""
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.auth.data_scope import DataScope
from app.auth.deps import require_signed_in
from app.devices import routes, service

BACKEND = Path(__file__).resolve().parents[1]
WS_A = "aaaaaaaa-0000-0000-0000-000000000001"
WS_B = "bbbbbbbb-0000-0000-0000-000000000002"


class _User:
    id = "user-1"


def _client(monkeypatch, granted: dict) -> TestClient:
    app = FastAPI()
    app.include_router(routes.router)
    app.dependency_overrides[require_signed_in] = lambda: _User()

    async def scope_for(_user):
        return DataScope(granted=granted)
    monkeypatch.setattr(routes, "scope_for", scope_for)
    return TestClient(app)


def test_key_format_and_hash():
    k = service.new_key()
    assert k.startswith("hyd_") and len(k) > 30
    assert service.hash_key(k) == service.hash_key(k)
    assert len(service.hash_key(k)) == 64
    assert service.new_key() != k


def test_link_needs_drones_manage(monkeypatch):
    calls = []

    async def link(ws, name, kind, uid):
        calls.append(ws)
        return {"key": "hyd_x", "device": {"id": "d1", "workspace_id": ws}}
    monkeypatch.setattr(service, "link", link)
    c = _client(monkeypatch, {WS_A: frozenset({"view", "drones.manage"}), WS_B: frozenset({"view"})})
    ok = c.post("/api/devices", json={"name": "Unit 1", "kind": "handheld", "workspace_id": WS_A})
    assert ok.status_code == 200 and ok.json()["key"] == "hyd_x"
    no = c.post("/api/devices", json={"name": "Unit 2", "kind": "handheld", "workspace_id": WS_B})
    assert no.status_code == 403
    assert calls == [WS_A]


def test_bad_kind_is_400(monkeypatch):
    c = _client(monkeypatch, {WS_A: frozenset({"view", "drones.manage"})})
    r = c.post("/api/devices", json={"name": "X", "kind": "toaster", "workspace_id": WS_A})
    assert r.status_code == 400


def test_revoke_outside_scope_is_404(monkeypatch):
    async def get(device_id):
        return {"id": device_id, "workspace_id": WS_B}
    revoked = []

    async def revoke(device_id):
        revoked.append(device_id)
        return {"id": device_id}
    monkeypatch.setattr(service, "get", get)
    monkeypatch.setattr(service, "revoke", revoke)
    c = _client(monkeypatch, {WS_A: frozenset({"view", "drones.manage"}), WS_B: frozenset({"view"})})
    assert c.post("/api/devices/d9/revoke").status_code == 404
    assert revoked == []


def test_me_without_key_is_401(monkeypatch):
    c = _client(monkeypatch, {})
    assert c.get("/api/devices/me").status_code == 401
    assert c.get("/api/devices/me", headers={"X-Device-Key": "not-a-key"}).status_code == 401


_DB_PROBE = r"""
import asyncio, json
from app.db.engine import init_db, close_db
from app.db.models import PLATFORM_WORKSPACE_ID
from app.devices import service

async def main():
    assert await init_db()
    made = await service.link(PLATFORM_WORKSPACE_ID, " Bench unit ", "handheld", None)
    key, dev = made["key"], made["device"]
    seen = await service.verify(key)
    listed = [d["id"] for d in await service.list_for([PLATFORM_WORKSPACE_ID])]
    none_scope = await service.list_for([])
    await service.revoke(dev["id"])
    after = await service.verify(key)
    again = await service.revoke(dev["id"])
    await close_db()
    print(json.dumps({"name": dev["name"], "prefix_ok": key.startswith(dev["prefix"]),
                      "seen": bool(seen and seen["last_seen_at"]), "listed": dev["id"] in listed,
                      "none_scope": none_scope, "after": after,
                      "revoked": bool(again["revoked_at"])}))
asyncio.run(main())
"""


@pytest.mark.skipif(not os.environ.get("HYRAK_TEST_DATABASE_URL"),
                    reason="needs HYRAK_TEST_DATABASE_URL (a scratch Postgres)")
def test_service_against_postgres():
    env = {**os.environ, "DATABASE_URL": os.environ["HYRAK_TEST_DATABASE_URL"]}
    out = subprocess.run([sys.executable, "-c", _DB_PROBE], cwd=BACKEND, env=env,
                         capture_output=True, text=True, timeout=120)
    assert out.returncode == 0, out.stderr[-2000:]
    r = json.loads(out.stdout.strip().splitlines()[-1])
    assert r == {"name": "Bench unit", "prefix_ok": True, "seen": True, "listed": True,
                 "none_scope": [], "after": None, "revoked": True}
