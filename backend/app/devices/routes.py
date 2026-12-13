"""
Linked devices: link, list, revoke, and the device's own check-in.

- POST /api/devices                 link a device (drones.manage on the workspace)
- GET  /api/devices                 devices the caller can see
- POST /api/devices/{id}/revoke     cut a device off (drones.manage)
- GET  /api/devices/me              the device's own record, by its key

The device sends its key as `X-Device-Key`, never in a URL. See
docs/redesign/SYNC.md.
"""
from __future__ import annotations

from fastapi import APIRouter, Depends, Header, HTTPException, Query

from app.auth import perms
from app.auth.data_scope import scope_for
from app.auth.deps import require_signed_in
from app.auth.service import AuthUser
from app.db.models import PLATFORM_WORKSPACE_ID
from app.devices import service

router = APIRouter(prefix="/api/devices", tags=["devices"])


def _no_db():
    raise HTTPException(status_code=503, detail="The database is not available")


@router.post("")
async def link_device(body: dict, user: AuthUser = Depends(require_signed_in)):
    """body: {name, kind: handheld|desktop, workspace_id?}. Returns the key
    once; it is not stored and cannot be shown again."""
    ws = body.get("workspace_id") or PLATFORM_WORKSPACE_ID
    sc = await scope_for(user)
    if not sc.can(ws, perms.DRONES_MANAGE):
        # Same answer whether the workspace exists or not.
        raise HTTPException(status_code=403, detail="You cannot link devices here")
    try:
        out = await service.link(ws, body.get("name"), str(body.get("kind") or ""), user.id)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return out or _no_db()


@router.get("")
async def list_devices(workspace_id: str = Query(None),
                       user: AuthUser = Depends(require_signed_in)):
    sc = await scope_for(user)
    return {"devices": await service.list_for(sc.narrow(workspace_id, perms.VIEW))}


@router.post("/{device_id}/revoke")
async def revoke_device(device_id: str, user: AuthUser = Depends(require_signed_in)):
    d = await service.get(device_id)
    sc = await scope_for(user)
    if d is None or not sc.can(d["workspace_id"], perms.DRONES_MANAGE):
        raise HTTPException(status_code=404, detail="No such device")
    return {"device": await service.revoke(device_id)}


@router.get("/me")
async def device_me(x_device_key: str | None = Header(None, alias="X-Device-Key")):
    d = await service.verify(x_device_key)
    if d is None:
        raise HTTPException(status_code=401, detail="Device not linked or revoked")
    return {"device": d}


@router.get("/snapshot")
async def device_snapshot(x_device_key: str | None = Header(None, alias="X-Device-Key")):
    """What the device copies from the cloud (docs/redesign/SYNC.md section 1)."""
    d = await service.verify(x_device_key)
    if d is None:
        raise HTTPException(status_code=401, detail="Device not linked or revoked")
    from app.devices import snapshot
    return await snapshot.build(d["workspace_id"])


@router.get("/sync-status")
async def sync_status(user: AuthUser = Depends(require_signed_in)):
    """On a device: when the cloud copy was last refreshed, and why not if it
    failed. Plan and Fly show its age ("Zones from 3 days ago")."""
    from app.config import is_edge
    if not is_edge():
        return {"edge": False}
    from app.devices import pull
    return {"edge": True, **pull.status()}
