"""
Linked devices (docs/redesign/SYNC.md, step 1).

A device key is "hyd_" + 32 url-safe random characters. Only its SHA-256 is
stored, so verifying is one indexed lookup and a database dump leaks nothing
usable (same scheme as the /v1 API keys in app/tasks/auth.py).
"""
import hashlib
import logging
import secrets
from datetime import datetime, timezone
from typing import Optional

from sqlalchemy import select

from app.db import db_available, get_session
from app.db.models import Device

logger = logging.getLogger("verocore.devices")

KEY_PREFIX = "hyd_"
KINDS = ("handheld", "desktop")


def hash_key(plaintext: str) -> str:
    return hashlib.sha256(plaintext.encode()).hexdigest()


def new_key() -> str:
    return KEY_PREFIX + secrets.token_urlsafe(24)


def clean_name(name) -> str:
    return (str(name or "").strip()[:120]) or "Unnamed device"


async def link(workspace_id: str, name, kind: str, user_id: Optional[str]) -> Optional[dict]:
    """Create a device. Returns {key: <plaintext>, device: {...}}: the only
    time the plaintext exists outside the device. None without a database."""
    if kind not in KINDS:
        raise ValueError(f"kind must be one of {', '.join(KINDS)}")
    if not db_available():
        return None
    plaintext = new_key()
    row = Device(workspace_id=workspace_id, name=clean_name(name), kind=kind,
                 prefix=plaintext[:10], key_hash=hash_key(plaintext), created_by=user_id)
    async with get_session() as db:
        db.add(row)
        await db.commit()
        d = row.to_dict()
    logger.info(f"Device linked: '{d['name']}' ({kind}, {d['prefix']}...) in {workspace_id}")
    return {"key": plaintext, "device": d}


async def verify(plaintext: Optional[str]) -> Optional[dict]:
    """The device if the key is valid and not revoked, else None. Touches
    last_seen_at, so Console can tell when a unit last synced."""
    if not plaintext or not plaintext.startswith(KEY_PREFIX) or not db_available():
        return None
    try:
        async with get_session() as db:
            row = (await db.execute(
                select(Device).where(Device.key_hash == hash_key(plaintext),
                                     Device.revoked_at.is_(None))
            )).scalar_one_or_none()
            if row is None:
                return None
            row.last_seen_at = datetime.now(timezone.utc)
            await db.commit()
            return row.to_dict()
    except Exception as e:
        logger.warning(f"Device key check failed: {e}")
        return None


async def list_for(workspace_ids: Optional[list[str]]) -> list[dict]:
    """Devices in these workspaces (None = all, for founders), newest first."""
    if not db_available():
        return []
    q = select(Device).order_by(Device.created_at.desc())
    if workspace_ids is not None:
        if not workspace_ids:
            return []
        q = q.where(Device.workspace_id.in_(workspace_ids))
    async with get_session() as db:
        rows = (await db.execute(q)).scalars().all()
    return [r.to_dict() for r in rows]


async def get(device_id: str) -> Optional[dict]:
    if not db_available():
        return None
    async with get_session() as db:
        row = (await db.execute(select(Device).where(Device.id == device_id))).scalar_one_or_none()
        return row.to_dict() if row else None


async def revoke(device_id: str) -> Optional[dict]:
    """Cut a device off. Idempotent; the row is kept for the record."""
    if not db_available():
        return None
    async with get_session() as db:
        row = (await db.execute(select(Device).where(Device.id == device_id))).scalar_one_or_none()
        if row is None:
            return None
        if row.revoked_at is None:
            row.revoked_at = datetime.now(timezone.utc)
            await db.commit()
            logger.info(f"Device revoked: '{row.name}' ({row.prefix}...)")
        return row.to_dict()
