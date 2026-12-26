"""
Sync step 2, device side: copy what the cloud owns (docs/redesign/SYNC.md
section 1) into this device's database, on connect and every 5 minutes while
online.

Runs only in the edge profile and only once the device is linked (a key file
exists, see app/devices/cli.py). Offline is normal here: a failed pull keeps
the last copy and says how old it is.

Apply rules, per table:
- rows are upserted by primary key;
- zones, map_features, pads, permits, drone_attachments: rows the cloud no
  longer has are removed, so a zone deleted in the cloud stops applying;
- drones: removed too, unless a local flight or mission still points at one
  (then it stays, and the next pull tries again);
- workspaces, users, memberships, route_profiles: added and updated, never
  removed here (local sign-in and builtin profiles live in them; removal
  comes with offline sign-in, step 5);
- a row that clashes with a local one on a unique field (a local user with
  the same username) is skipped and logged, never overwritten.
"""
from __future__ import annotations

import asyncio
import logging
import time
from datetime import datetime
from pathlib import Path
from typing import Optional

import httpx
from sqlalchemy import DateTime, delete, select
from sqlalchemy.dialects.postgresql import insert

from app.db import db_available, get_session
from app.db.models import Base

logger = logging.getLogger("verocore.devices.pull")

PULL_EVERY_S = 300.0
RETRY_OFFLINE_S = 30.0

# Users arrive without a password hash (never sent). This value is not a
# valid hash, so verify_password() is always False for it: a cloud copy can
# never be signed into with a guessed or empty password.
NO_PASSWORD = "!cloud-copy"

_REPLACE = {"zones", "map_features", "pads", "permits", "drone_attachments", "drones"}
_ORDER = ["workspaces", "users", "memberships", "drones", "drone_attachments", "pads",
          "route_profiles", "zones", "map_features", "permits"]

state: dict = {"last_pull_at": None, "last_try_at": None, "error": None,
               "generated_at": None, "counts": {}, "skipped": 0}
_task: Optional[asyncio.Task] = None


def _table(name: str):
    return Base.metadata.tables[name]


def _coerce(table, row: dict) -> dict:
    """Snapshot JSON back to column values: ISO strings to datetimes, only
    columns this database has (a newer cloud may send more)."""
    out = {}
    for col in table.columns:
        if col.name not in row:
            continue
        v = row[col.name]
        if v is not None and isinstance(col.type, DateTime) and isinstance(v, str):
            v = datetime.fromisoformat(v)
        out[col.name] = v
    if table.name == "users":
        out.setdefault("password_hash", NO_PASSWORD)
    return out


async def apply(snapshot: dict) -> dict:
    """Write a snapshot into the local database. Returns per-table counts."""
    tables = snapshot.get("tables") or {}
    counts: dict = {}
    skipped = 0
    skipped_by: dict = {}
    async with get_session() as db:
        for name in _ORDER:
            rows = tables.get(name)
            if rows is None:
                continue
            t = _table(name)
            pk = [c.name for c in t.primary_key.columns]
            for raw in rows:
                vals = _coerce(t, raw)
                if name == "users":
                    # Never replace a local password with the placeholder.
                    upd = {k: v for k, v in vals.items() if k not in pk and k != "password_hash"}
                else:
                    upd = {k: v for k, v in vals.items() if k not in pk}
                stmt = insert(t).values(**vals)
                stmt = stmt.on_conflict_do_update(index_elements=pk, set_=upd) if upd \
                    else stmt.on_conflict_do_nothing(index_elements=pk)
                try:
                    async with db.begin_nested():
                        await db.execute(stmt)
                except Exception as e:
                    skipped += 1
                    skipped_by[name] = skipped_by.get(name, 0) + 1
                    logger.warning(f"pull: skipped one {name} row ({type(e).__name__})")
            if name in _REPLACE and len(pk) == 1:
                keep = [r[pk[0]] for r in rows if pk[0] in r]
                col = t.c[pk[0]]
                gone = (await db.execute(select(col).where(col.not_in(keep)) if keep
                                         else select(col))).scalars().all()
                for key in gone:
                    try:
                        async with db.begin_nested():
                            await db.execute(delete(t).where(col == key))
                    except Exception:
                        skipped += 1    # still referenced locally; try next pull
                        skipped_by[name] = skipped_by.get(name, 0) + 1
            counts[name] = len(rows)
        await db.commit()
    return {"counts": counts, "skipped": skipped, "skipped_by": skipped_by}


async def _reload_engines() -> None:
    from app.zones import engine as zone_engine
    from app.planner import features as feature_engine
    await zone_engine.reload()
    await feature_engine.reload()


def read_key(path: Path) -> Optional[str]:
    try:
        k = path.read_text().strip()
    except OSError:
        return None
    return k or None


async def pull_once(cloud_url: str, key: str) -> bool:
    state["last_try_at"] = time.time()
    try:
        async with httpx.AsyncClient(timeout=30.0) as c:
            r = await c.get(f"{cloud_url.rstrip('/')}/api/devices/snapshot",
                            headers={"X-Device-Key": key})
        if r.status_code == 401:
            from app.zones import engine as zone_engine
            zone_engine.set_source_ok(False)     # unlinked or revoked: the copy is unvouched
            state["error"] = "This device is not linked, or it was revoked"
            return False
        r.raise_for_status()
        snap = r.json()
        # The local zone copy is complete only when this pull brought the
        # zones table and wrote (and pruned) every row of it - and only once
        # the engine has reloaded it, so it is never vouched for mid-write.
        from app.zones import engine as zone_engine
        zone_engine.set_source_ok(False)
        result = await apply(snap)
        await _reload_engines()
        zone_engine.set_source_ok("zones" in result["counts"]
                                  and not result.get("skipped_by", {}).get("zones"))
    except (httpx.HTTPError, OSError) as e:
        state["error"] = f"Offline ({type(e).__name__})"
        return False
    except Exception as e:
        logger.warning(f"pull failed: {e}")
        state["error"] = f"Pull failed ({type(e).__name__})"
        return False
    state.update(last_pull_at=time.time(), error=None, generated_at=snap.get("generated_at"),
                 counts=result["counts"], skipped=result["skipped"])
    logger.info(f"pull: copied {sum(result['counts'].values())} rows from the cloud"
                + (f", skipped {result['skipped']}" if result["skipped"] else ""))
    return True


async def _loop(cloud_url: str, key_file: Path) -> None:
    while True:
        key = read_key(key_file)
        ok = False
        if key and db_available():
            ok = await pull_once(cloud_url, key)
        elif not key:
            state["error"] = "Not linked"
        await asyncio.sleep(PULL_EVERY_S if ok else RETRY_OFFLINE_S)


def start(cloud_url: str, key_file: Path) -> None:
    global _task
    if _task is None or _task.done():
        _task = asyncio.create_task(_loop(cloud_url, key_file), name="device_pull")


def stop() -> None:
    global _task
    if _task is not None:
        _task.cancel()
        _task = None


def status() -> dict:
    now = time.time()
    last = state["last_pull_at"]
    return {**state, "age_s": (now - last) if last else None}
