"""
Cloud simulator socket events (docs/ACCESS_MODEL.md 8c).

    start_cloud_sim   {airframe?, home?: {lat, lon}, reattach?}   session command (fly)
    stop_cloud_sim                                      session view
    cloud_sim_status                                    session view

All three answer with the status (as the ack and as a `cloud_sim_status`
event), and the server pushes `cloud_sim_status` on every state change:
starting -> ready -> stopping -> none, or error with a code and message.

The cloud simulator is a premium extra: a customer workspace needs the
`cloud_sim` feature (a founder switches it on in the console); staff
sessions can always use it. The customer's default simulator is still
their own PX4 / Gazebo through the desktop app's "SITL" link.

The customer never supplies an address. When the sim is ready the server
links the session's telemetry to the loopback port it chose for it, with
origin start_cloud_sim (a simulator-type link, live_scope.CLOUD_SIM_LINK)
and the sim's synthetic registry identity, so the record is simulated,
never claimed, and never blocks by ownership.

A page reload is a new session (the resume secret dies with the page), so
the sim would be left to the old one and stopped 90 s later. Instead the
status carries `reattach`: "ready" when the same user's sim in the same
workspace has lost its page, "waiting" while that page still looks open. The
client then sends start_cloud_sim {reattach: true}, which hands the running
sim over and links it, and never starts a new one.

stop_cloud_sim is session VIEW, not command: like disconnect_telemetry,
releasing your own resource never needs more than holding it (a pilot
demoted to viewer mid-session can still stop the sim they started).
"""
from __future__ import annotations

import asyncio
import logging

from app.auth.service import LEGACY_USER_ID
from app.auth.socket_guard import require_session_fly, require_session_view
from app.sessions import takeover
from app.sim import manager as sim_manager

logger = logging.getLogger("verocore.events.cloud_sim")


def register_cloud_sim_events(sio, session_manager, links) -> None:
    """`links` is what register_telemetry_events returns: the connect and
    release flows for the session's telemetry link."""
    sims = sim_manager.get_manager()
    linking: set[str] = set()      # sim ids with a connect in progress

    async def entitled(session) -> bool:
        if session.is_staff:
            return True
        try:
            from app.auth import live_scope
            tree = await live_scope._tree()
            ws = tree.get(session.workspace_id)
        except Exception as e:
            logger.warning(f"cloud sim entitlement: workspace tree unavailable: {e}")
            return False
        return bool(ws is not None and not ws.disabled and ws.has_feature("cloud_sim"))

    def linked(inst) -> bool:
        tel = session_manager.get_telemetry(inst.session_id)
        return bool(tel is not None and tel.is_connected and tel.address == inst.address)

    def left_behind(session) -> list:
        """[(sim, its session)] this user's other pages in this workspace
        hold, those without a page first. Never one under a HYRAK takeover
        (a reload must not shake that off), and never for the shared legacy
        token, which is not one person."""
        if session.user_id in (None, LEGACY_USER_ID):
            return []
        out = []
        for inst in sims.live():
            other = session_manager.get(inst.session_id)
            if (other is None or other is session or inst.state == sim_manager.STOPPING
                    or other.user_id != session.user_id
                    or inst.workspace_id != session.workspace_id
                    or takeover.is_taken_over(other.session_id)):
                continue
            out.append((inst, other))
        return sorted(out, key=lambda row: row[1].detached_at is None)

    def reattach_state(session) -> str | None:
        if (sims.for_session(session.session_id) is not None
                or session_manager.get_telemetry(session.session_id) is not None):
            return None
        rows = left_behind(session)
        if not rows:
            return None
        return "ready" if rows[0][1].detached_at is not None else "waiting"

    async def reattach(session) -> None:
        """Take over the sim a reloaded page left behind, if there is one."""
        if reattach_state(session) != "ready":
            return
        inst, old = left_behind(session)[0]
        # No await between the check and this: two new pages cannot both win.
        sims.adopt(inst, session)
        tel = session_manager.get_telemetry(old.session_id)
        if tel is not None and tel.is_connected and getattr(tel, "_offboard_active", False):
            # Its steering ends with the old link: hold first, as teardown does.
            try:
                await asyncio.wait_for(tel.stop_offboard(), timeout=2.0)
            except Exception as e:
                logger.warning(f"cloud sim reattach: stop_offboard failed: {e}")

    async def status_for(session) -> dict:
        inst = sims.for_session(session.session_id)
        out = sims.status(session, entitled=await entitled(session),
                          linked=bool(inst and linked(inst)))
        again = reattach_state(session)
        if again:
            out["reattach"] = again
        return out

    async def push(session_id: str) -> None:
        session = session_manager.get(session_id)
        if session is None or not session.socket_id or session.detached_at is not None:
            return
        await sio.emit("cloud_sim_status", await status_for(session), to=session.socket_id)

    async def link(inst) -> None:
        session = session_manager.get(inst.session_id)
        if session is None or not session.socket_id or session.detached_at is not None:
            return       # linked on the next start_cloud_sim after a resume
        # One connect at a time: two on the same port fight over it, and the
        # loser reports a timeout over the link that works.
        if inst.sim_id in linking:
            return
        linking.add(inst.sim_id)
        try:
            await links.connect(session.socket_id, {"address": inst.address, "link_kind": "local"},
                                origin="start_cloud_sim", identity=inst.hardware_uid)
        finally:
            linking.discard(inst.sim_id)
        await push(inst.session_id)

    async def unlink(inst) -> None:
        session = session_manager.get(inst.session_id)
        if session is None or not linked(inst):
            return
        await links.release(session, session.socket_id)

    def is_active(inst) -> bool:
        """On the ground does not count: the session holds the link to this
        sim and the vehicle is armed."""
        if not linked(inst):
            return False
        tel = session_manager.get_telemetry(inst.session_id)
        try:
            return bool(tel.snapshot.flight_mode.is_armed)
        except Exception:
            return False

    sims.notify = push
    sims.link = link
    sims.unlink = unlink
    sims.is_active = is_active

    async def _reply(sid, session, extra: dict | None = None) -> dict:
        out = await status_for(session)
        if extra:
            out.update(extra)
        await sio.emit("cloud_sim_status", out, to=sid)
        return out

    @sio.on("start_cloud_sim")
    async def on_start_cloud_sim(sid, data=None):
        if not await require_session_fly(sid, "start_cloud_sim", data): return
        session = session_manager.get_by_socket(sid)
        if not session:
            return {"state": "error", "code": "no_session", "error": "No session"}
        data = data if isinstance(data, dict) else {}
        await reattach(session)
        if data.get("reattach") and sims.for_session(session.session_id) is None:
            return await _reply(sid, session)
        try:
            inst = await sims.start(session, entitled=await entitled(session),
                                    airframe=data.get("airframe") or None,
                                    home=data.get("home") or None)
        except sim_manager.SimRefused as e:
            logger.info(f"start_cloud_sim refused for {session.username}: {e.code}")
            return await _reply(sid, session, {"state": "error", "code": e.code, "error": e.msg})
        # Already running and ready but not linked (after a resume or a
        # disconnect_telemetry): link again.
        if inst.state == sim_manager.READY and not linked(inst):
            await link(inst)
        return await _reply(sid, session)

    @sio.on("stop_cloud_sim")
    async def on_stop_cloud_sim(sid, data=None):
        if not await require_session_view(sid, "stop_cloud_sim"): return
        session = session_manager.get_by_socket(sid)
        if not session:
            return {"state": "none"}
        await sims.stop_for_session(session.session_id, "stopped")
        return await _reply(sid, session)

    @sio.on("cloud_sim_status")
    async def on_cloud_sim_status(sid, data=None):
        if not await require_session_view(sid, "cloud_sim_status"): return
        session = session_manager.get_by_socket(sid)
        if not session:
            return {"state": "none"}
        return await _reply(sid, session)
