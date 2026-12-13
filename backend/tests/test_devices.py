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


_PULL_PROBE = r"""
import asyncio, json, os
from sqlalchemy import select, delete
from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker
import app.db.engine as eng
from app.db.models import PLATFORM_WORKSPACE_ID, Zone, Drone, User, Membership
from app.devices import snapshot, pull

def use(url):
    e = create_async_engine(url)
    eng._engine, eng._session_factory, eng._available = e, async_sessionmaker(e, expire_on_commit=False), True
    return e

async def main():
    cloud, dev = os.environ["CLOUD_DB"], os.environ["DEVICE_DB"]
    ws = PLATFORM_WORKSPACE_ID
    e = use(cloud)
    async with eng.get_session() as db:
        for t in (Membership, User, Zone, Drone):
            await db.execute(delete(t))
        db.add(User(id="u-cloud", username="pilot", password_hash="scrypt$x$y", display_name="Pilot"))
        await db.flush()
        db.add(Membership(user_id="u-cloud", workspace_id=ws, role="pilot"))
        db.add(Zone(id="z-keep", name="Keep", zone_class="red", geometry={"type": "Point", "coordinates": [0, 0]}, workspace_id=ws))
        db.add(Zone(id="z-drop", name="Drop", zone_class="red", geometry={"type": "Point", "coordinates": [1, 1]}, workspace_id=ws))
        db.add(Drone(hardware_uid="hw-1", name="D1", workspace_id=ws))
        await db.commit()
    s1 = await snapshot.build(ws)
    async with eng.get_session() as db:
        await db.execute(delete(Zone).where(Zone.id == "z-drop"))
        await db.commit()
    s2 = await snapshot.build(ws)
    await e.dispose()

    e = use(dev)
    async with eng.get_session() as db:
        for t in (Membership, User, Zone, Drone):
            await db.execute(delete(t))
        db.add(User(id="u-local", username="pilot", password_hash="scrypt$a$b"))
        await db.commit()
    r1 = await pull.apply(json.loads(json.dumps(s1)))
    async with eng.get_session() as db:
        z1 = sorted((await db.execute(select(Zone.id))).scalars().all())
    r2 = await pull.apply(json.loads(json.dumps(s2)))
    async with eng.get_session() as db:
        z2 = sorted((await db.execute(select(Zone.id))).scalars().all())
        users = sorted((u.id, u.username, u.password_hash) for u in (await db.execute(select(User))).scalars().all())
        drones = (await db.execute(select(Drone.name))).scalars().all()
    await e.dispose()
    zs = {z["id"]: z for z in s1["tables"]["zones"]}
    print(json.dumps({"z1": z1, "own_zone_names": sorted(z["name"] for z in zs.values()), "z2": z2, "users": users, "drones": drones,
                      "skipped": r1["skipped"], "has_hash": any("password_hash" in u for u in s1["tables"]["users"])}))
asyncio.run(main())
"""


@pytest.mark.skipif(not os.environ.get("HYRAK_TEST_DATABASE_URL") or not os.environ.get("HYRAK_TEST_DEVICE_DATABASE_URL"),
                    reason="needs two scratch Postgres databases")
def test_pull_copies_cloud_rows_and_follows_deletes():
    env = {**os.environ, "CLOUD_DB": os.environ["HYRAK_TEST_DATABASE_URL"],
           "DEVICE_DB": os.environ["HYRAK_TEST_DEVICE_DATABASE_URL"]}
    out = subprocess.run([sys.executable, "-c", _PULL_PROBE], cwd=BACKEND, env=env,
                         capture_output=True, text=True, timeout=120)
    assert out.returncode == 0, out.stderr[-3000:]
    r = json.loads(out.stdout.strip().splitlines()[-1])
    assert r["has_hash"] is False                 # never sent
    assert r["own_zone_names"] == ["Drop", "Keep"]   # own zones keep their names
    assert r["z1"] == ["z-drop", "z-keep"]
    assert r["z2"] == ["z-keep"]                  # deleted in the cloud, gone here
    assert r["drones"] == ["D1"]
    # The local "pilot" keeps its password; the cloud's clashing user is skipped.
    assert r["users"] == [["u-local", "pilot", "scrypt$a$b"]]
    assert r["skipped"] >= 1


def test_foreign_zone_and_ancestor_fields_are_trimmed():
    from app.devices import snapshot as snap
    z = {"id": "z", "name": "Client site", "zone_class": "red", "geometry": {}, "created_by": "u",
         "updated_by": "u", "workspace_id": "other"}
    out = {**snap._only(z, snap._FOREIGN_ZONE_FIELDS), "name": snap.FOREIGN_ZONE_NAME}
    assert out["name"] == "Restricted area" and "created_by" not in out and "updated_by" not in out
    w = {"id": "p", "kind": "platform", "name": "Hyrak", "features": {"cloud_sim": True},
         "operating_area": {}, "created_by": "u", "path": "/p/"}
    trimmed = snap._only(w, snap._ANCESTOR_FIELDS)
    assert set(trimmed) == {"id", "kind", "name", "path"}
