"""
Sync step 2, cloud side: what a linked device copies (docs/redesign/SYNC.md
section 1). Read-only on the device; the cloud owns all of it.

Scoped to the device's workspace, except zones: the cloud checks every flight
against ALL active zones, so a device flying offline needs all of them too.
A device that only knew its own workspace's zones could fly into a no-fly
zone the cloud would have refused.

Never sent: password hashes, emails, tokens, invites, API keys, face and
plate data (section 4).
"""
from __future__ import annotations

from datetime import datetime, timezone

from sqlalchemy import or_, select

from app.db import get_session
from app.db.models import (
    PLATFORM_WORKSPACE_ID, Drone, DroneAttachment, MapFeature, Membership, Pad,
    Permit, RouteProfile, User, Workspace, Zone,
)

SNAPSHOT_VERSION = 1

# Columns a device must never receive, per table.
_WITHHELD = {
    "users": {"password_hash", "email", "email_verified", "last_login_at"},
}


def row_dict(row) -> dict:
    """Every column of a row, JSON-safe (datetimes as ISO strings)."""
    out = {}
    skip = _WITHHELD.get(row.__tablename__, set())
    for col in row.__table__.columns:
        if col.name in skip:
            continue
        v = getattr(row, col.key)
        out[col.name] = v.isoformat() if isinstance(v, datetime) else v
    return out


# Parent workspaces are needed only for the tree (foreign keys, paths); a
# device must not learn a parent's features, operating area or creator.
_ANCESTOR_FIELDS = ("id", "kind", "name", "parent_id", "path", "disabled", "created_at")

# Zones owned by OTHER workspaces are sent because every flight is checked
# against them, but only with what that check uses. Their name, who made
# them and when stay in the cloud.
_FOREIGN_ZONE_FIELDS = ("id", "zone_class", "geometry", "floor_m", "ceiling_m", "active",
                        "layer", "workspace_id", "permission_required", "created_at")
FOREIGN_ZONE_NAME = "Restricted area"


def _only(d: dict, fields) -> dict:
    return {k: d[k] for k in fields if k in d}


def _ancestors(ws: Workspace) -> list[str]:
    """Workspace ids from the root down to `ws`, from its materialised path."""
    parts = [p for p in (ws.path or "").split("/") if p]
    return parts if ws.id in parts else parts + [ws.id]


async def build(workspace_id: str) -> dict:
    async with get_session() as db:
        async def rows(q):
            return [row_dict(r) for r in (await db.execute(q)).scalars().all()]

        ws = (await db.execute(select(Workspace).where(Workspace.id == workspace_id))).scalar_one()
        chain = _ancestors(ws)
        workspaces = await rows(select(Workspace).where(Workspace.id.in_(chain)))
        workspaces.sort(key=lambda w: chain.index(w["id"]) if w["id"] in chain else 0)
        workspaces = [w if w["id"] == workspace_id else _only(w, _ANCESTOR_FIELDS)
                      for w in workspaces]

        zones = []
        for z in await rows(select(Zone).where(Zone.active == True)):  # noqa: E712
            if z.get("workspace_id") != workspace_id:
                z = {**_only(z, _FOREIGN_ZONE_FIELDS), "name": FOREIGN_ZONE_NAME}
            zones.append(z)

        memberships = await rows(select(Membership).where(Membership.workspace_id == workspace_id))
        user_ids = sorted({m["user_id"] for m in memberships})
        users = await rows(select(User).where(User.id.in_(user_ids))) if user_ids else []

        drones = await rows(select(Drone).where(Drone.workspace_id == workspace_id))
        drone_ids = [d["id"] for d in drones]
        attachments = (await rows(select(DroneAttachment).where(DroneAttachment.drone_id.in_(drone_ids)))
                       if drone_ids else [])

        return {
            "version": SNAPSHOT_VERSION,
            "workspace_id": workspace_id,
            "generated_at": datetime.now(timezone.utc).isoformat(),
            # Order matters: the device applies them top to bottom (parents first).
            "tables": {
                "workspaces": workspaces,
                "users": users,
                "memberships": memberships,
                "drones": drones,
                "drone_attachments": attachments,
                "pads": await rows(select(Pad).where(Pad.workspace_id == workspace_id)),
                "route_profiles": await rows(select(RouteProfile).where(
                    or_(RouteProfile.workspace_id == workspace_id,
                        RouteProfile.workspace_id == PLATFORM_WORKSPACE_ID))),
                "zones": zones,
                "map_features": await rows(select(MapFeature).where(MapFeature.active == True)),  # noqa: E712
                "permits": await rows(select(Permit).where(Permit.workspace_id == workspace_id)),
            },
        }
