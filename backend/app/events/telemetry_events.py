import asyncio
from types import SimpleNamespace
import time
import logging
from app.sessions import observer
from app.auth import socket_classes
from app.auth.socket_guard import (
    command_session, require_operator, require_session_fly, require_session_view, require_staff,
    takeover_stops,
)
from app.sessions.manager import SessionManager
from app.telemetry import serial_bridge
from app.telemetry.rc_monitor import RcChannelMonitor
from app.telemetry.schemas import DroneCommand
from app.sessions.models import AnalysisMode

INDOOR_TAKEOFF_MAX_M = 2.0
logger = logging.getLogger("verocore.events.telemetry")


def _pursuit_analyzers():
    """
    Every analyzer that can chase a subject, and therefore answers the shared
    follow controls - hold distance, fixed/auto altitude, altitude nudge.

    One list instead of the seven hand-copied import blocks and isinstance
    tuples this file used to carry. Those had already drifted: traffic
    management implements all three setters and was missing from every one of
    them, so its distance and altitude controls silently did nothing while the
    panel showed them as working. A single list is one place to update when a
    mode is added, rather than seven places to forget.

    Imported lazily inside the function because these modules pull in torch and
    ultralytics, which must not load at import time.
    """
    from app.vision.modules.crowd_manager import CrowdManager
    from app.vision.modules.human_tracker import HumanTracker
    from app.vision.modules.person_tracker import PersonTracker
    from app.vision.modules.plate_tracker import PlateTracker
    from app.vision.modules.traffic_manager import TrafficManager
    return (HumanTracker, PersonTracker, PlateTracker, CrowdManager, TrafficManager)


def _crowd_analyzers():
    """
    Every analyzer that draws the 3x3 density grid, and so answers the zone
    naming and density threshold controls.

    Traffic management borrows crowd-management's grid wholesale - same
    layout, same colouring, same persisted thresholds - but was routed to
    neither control, so naming a zone or setting a custom density band did
    nothing there while the panel offered both.
    """
    from app.vision.modules.crowd_manager import CrowdManager
    from app.vision.modules.traffic_manager import TrafficManager
    return (CrowdManager, TrafficManager)


#: Actions that take the drone out of a follow once it accepts them.
_ENDS_FOLLOW = frozenset({
    "hold", "land", "return", "emergency_stop", "disarm", "set_mode", "pause_mission",
    "start_mission", "arm_and_start_mission", "restart_mission", "arm_and_restart_mission",
    "rtl_home", "goto_custom_rtl",
})


async def end_follow_after(sio, session, tel, analyzer, result: dict, sid) -> bool:
    """Hold, Land and the rest end an AI follow. The drone obeyed, but the
    tracker stayed armed and the panel went on saying "Following"
    (2026-12-16). True when a follow was ended."""
    if not result.get("ok") or result.get("action") not in _ENDS_FOLLOW:
        return False
    state = (getattr(analyzer, "_client_state", None) or {}).get(session.session_id) or {}
    if not state.get("tracking") or not hasattr(analyzer, "set_tracking"):
        return False
    analyzer.set_tracking(session.session_id, False)
    tel.end_offboard_bookkeeping()
    await sio.emit("tracking_status", {"active": False}, to=sid)
    await sio.emit("vehicle_tracking_status", {"active": False}, to=sid)
    return True


async def execute_drone_action(tel, action: str, data: dict) -> dict:
    """Execute a named action on a TelemetryManager. Returns the result dict."""
    result = await _execute_drone_action(tel, action, data)
    # WHY A REFUSAL NEEDS WORDS. Every branch below returns a bare ok flag, so
    # a drone that answered "no, pre-arm checks failed" and a command that
    # never left the ground station produced the identical UI. The operator
    # then goes and checks the radio - the one part that is demonstrably
    # working, since the refusal came back over it. TelemetryManager records
    # the autopilot's own STATUSTEXT for the failure; pass it through.
    if not result.get("ok") and not result.get("error"):
        reason = getattr(tel, "last_action_error", None)
        if reason:
            result["error"] = reason
    return result


async def _execute_drone_action(tel, action: str, data: dict) -> dict:
    if action == "arm":
        return {"action": action, "ok": await tel.arm()}
    if action == "disarm":
        return {"action": action, "ok": await tel.disarm()}
    if action == "emergency_stop":
        return {"action": action, "ok": await tel.emergency_stop()}
    if action == "reboot":
        return {"action": action, "ok": await tel.reboot()}
    if action == "set_mode":
        mode = data.get("mode", "HOLD")
        return {"action": action, "mode": mode, "ok": await tel.set_flight_mode(mode)}
    if action == "start_calibration":
        ok, why = await tel.start_calibration(str(data.get("sensor", "")))
        result = {"action": action, "ok": ok, "error": None if ok else why}
        # Refused because one is already running: hand the page that run, so
        # it shows it with its Cancel instead of a Start that cannot work
        # (ground unit, 26 Dec: no way out until the backend restarted).
        cal = getattr(tel, "_calibration", None)
        if not ok and cal is not None and cal.state.phase in ("starting", "running"):
            result["state"] = cal.state.to_dict()
        return result
    if action == "cancel_calibration":
        return {"action": action, "ok": await tel.cancel_calibration()}
    if action == "dismiss_calibration":
        tel.dismiss_calibration()
        return {"action": action, "ok": True}
    if action in ("actuator_test", "configure_actuator", "esc_calibration"):
        # Config > Actuators: motor / servo test and DShot spin direction.
        # Refused unless disarmed and on the ground (app/telemetry/actuator_control.py).
        from app.telemetry import actuator_control as _at
        return await _at.handle(tel, action, data)
    if action in ("gripper_test", "rx_pair"):
        # Config > Payload gripper test, Radio Spektrum bind. Confirmed,
        # disarmed and on the ground (app/telemetry/payload_cmd.py).
        from app.telemetry import payload_cmd as _pc
        return await _pc.handle(tel, action, data)
    if action == "reset_params_default":
        # Config > Parameters: every parameter back to the firmware default
        # (PREFLIGHT_STORAGE 2). Typed confirmation, disarmed and on the ground.
        from app.telemetry import param_meta as _pm
        return await _pm.handle_reset_all(tel, data)
    if action == "handover_to_pilot":
        # THE OPERATOR'S ROUTE TO HANDING THE AIRCRAFT OVER, which until now
        # only existed on the transmitter and only worked if the airframe's
        # RC parameters allowed it. This one needs nothing but the link.
        ok, detail = await tel.handover_to_pilot()
        return {"action": action, "ok": ok,
                "msg": f"Pilot has the aircraft in {detail}" if ok else None,
                "error": None if ok else f"No manual mode would take: {detail}"}
    if action == "resume_from_pilot":
        return {"action": action, "ok": await tel.resume_from_pilot()}
    if action == "rc_takeover_check":
        return {"action": action, "ok": True, "report": await tel.rc_takeover_readiness()}
    if action == "takeoff":
        alt = data.get("altitude")
        return {"action": action, "ok": await tel.takeoff(float(alt) if alt is not None else None)}
    if action == "land":
        return {"action": action, "ok": await tel.set_flight_mode("LAND")}
    if action == "hold":
        return {"action": action, "ok": await tel.set_flight_mode("HOLD")}
    if action == "return":
        return {"action": action, "ok": await tel.set_flight_mode("RETURN")}
    if action == "start_mission":
        return {"action": action, "ok": await tel.start_mission()}
    if action == "arm_and_start_mission":
        ok, msg = await tel.arm_and_start_mission()
        return {"action": action, "ok": ok, "msg": msg}
    if action == "restart_mission":
        return {"action": action, "ok": await tel.restart_mission()}
    if action == "arm_and_restart_mission":
        ok, msg = await tel.arm_and_restart_mission()
        return {"action": action, "ok": ok, "msg": msg}
    if action == "pause_mission":
        return {"action": action, "ok": await tel.pause_mission()}
    if action == "set_altitude":
        alt = float(data.get("altitude", 10.0))
        return {"action": action, "ok": await tel.goto_altitude(alt)}
    if action == "rtl_home":
        # Per-drone RTL: each vehicle flies to ITS OWN home. Safe as a group
        # action, unlike goto_custom_rtl which broadcasts one shared point.
        alt = data.get("altitude")
        return {"action": action,
                "ok": await tel.goto_home(float(alt) if alt is not None else None)}
    if action == "goto_custom_rtl":
        ok = await tel.goto_custom_rtl(
            float(data.get("lat", 0.0)),
            float(data.get("lng", 0.0)),
            float(data.get("altitude", 10.0)),
        )
        # The FC's refusal ("Reposition is outside geofence") for the Fly
        # map's Go here card and the bar's Return.
        if not ok and getattr(tel, "last_action_error", None):
            return {"action": action, "ok": False, "msg": tel.last_action_error}
        return {"action": action, "ok": ok}
    logger.warning(f"Unknown action: {action}")
    return {"action": action, "ok": False, "msg": "Unknown action"}



async def run_guarded_action(sio, session, tel, action: str, data: dict, sid) -> dict:
    """The checks drone_action runs before an action reaches the drone, then
    the action itself. Returns the action_result payload; notices go to `sid`
    as fc_message. Shared by the drone_action handler and Copilot
    (app/copilot/skills.py), so a spoken takeoff passes exactly the checks a
    button press does: red zone (with its permit read fresh, fail closed),
    the link-loss failsafe check, the avoidance-off notice, the avoidance
    camera interlock and the indoor takeoff cap."""
    async def _note(payload: dict) -> None:
        if sio is not None and sid:
            await sio.emit("fc_message", payload, to=sid)

    # A Hold now really stops the drone, so during a red-zone pushback it
    # would park it inside the zone. The controls are locked then (Copilot
    # says the same); Land and the RC still work.
    holds = action == "hold" or (action == "set_mode"
                                 and str(data.get("mode", "HOLD")).upper() == "HOLD")
    if holds and getattr(session, "zone_lock", False):
        return {"action": action, "ok": False,
                "error": "The drone is being moved out of a no-fly (red) zone. "
                         "Land, or take over with the RC"}

    # PX4 accepts takeoff while disarmed: it only switches mode, the drone
    # stays on the ground and the page says "Taking off". Give an Arm pressed
    # a moment ago time to show up in telemetry, then say what is missing.
    if action == "takeoff":
        for _ in range(8):
            if tel.snapshot.flight_mode.is_armed:
                break
            await asyncio.sleep(0.25)
        else:
            return {"action": action, "ok": False, "error": "Arm the drone first"}

    # No arming/takeoff inside a red zone, unless an approved, in-window
    # permit for this drone covers every red zone at this spot.
    if action in ("arm", "takeoff"):
        from app.zones import engine as zone_engine
        from app.zones import monitor as zone_monitor
        snap = tel.snapshot
        lat, lng = snap.position.latitude_deg, snap.position.longitude_deg
        check = zone_engine.check_point(lat, lng)
        red_here = {z["id"] for z in check["zones"] if z["zone_class"] == "red"}
        permitted, unchecked = set(), False
        if red_here and (session.drone or {}).get("id"):
            from app.permits.service import PermitCheckUnavailable
            try:
                permitted = await zone_monitor.permitted_zone_ids(session, lat, lng, fresh=True)
            except PermitCheckUnavailable:
                unchecked = True
        if red_here and unchecked:
            names = ", ".join(z["name"] for z in check["zones"])
            logger.warning(f"{action} blocked in red zone for {session.session_id[:8]}: "
                           "permits unreadable")
            return {"action": action, "ok": False,
                    "error": f"Blocked - inside NO-FLY (red) zone: {names}. Its permit could not "
                             "be checked just now (database unreachable); try again shortly"}
        if red_here and not red_here <= permitted:
            names = ", ".join(z["name"] for z in check["zones"])
            logger.warning(f"{action} blocked in red zone for {session.session_id[:8]}")
            return {"action": action, "ok": False,
                    "error": f"Blocked - inside NO-FLY (red) zone: {names}"}

    # Link-loss failsafes (app/telemetry/failsafe_check.py): the cloud is
    # the companion computer, so what PX4 does in the seconds a link is
    # gone must be set sanely BEFORE the aircraft leaves the ground.
    if action in ("arm", "takeoff", "start_mission", "arm_and_start_mission",
                  "restart_mission", "arm_and_restart_mission"):
        try:
            from app.telemetry import failsafe_check as _fs
            params = await _fs.read_params(tel)
            gps_denied = False
            try:                    # indoors: avoidance's environment, or no GPS at all
                from app.avoidance.core import controller as _av
                did = (session.drone or {}).get("id") if isinstance(session.drone, dict) else None
                snap = tel.snapshot
                from app.avoidance.core import loop as _avl
                ctl = _av.controller(did) if (did and _av.has_controller(did)) else None
                gps_denied = (not _avl._gps_ok(snap)) or \
                    bool(ctl and (ctl.env == "indoor" or int(round(ctl.params.env_mode)) == 2))
            except Exception:
                pass
            block, warn = _fs.evaluate(
                params, _fs.mission_max_alt(getattr(session, "last_mission", None)),
                gps_denied=gps_denied)
            if block:
                logger.warning(f"{action} blocked for {session.session_id[:8]}: {block}")
                return {"action": action, "ok": False,
                        "error": "Blocked by the link-loss failsafe check - " + " ".join(block)}
            for w in warn:
                await _note({"severity": "WARNING", "text": f"Failsafe check: {w}",
                             "rank": 4, "ts": time.time()})
            if warn:
                logger.info(f"Failsafe check warnings for {session.session_id[:8]}: {warn}")
        except Exception as e:
            logger.warning(f"failsafe check failed ({e}) - not blocking")

    # Say so when a mission starts with avoidance OFF. Switching Steer off
    # mid-flight to stop a loop and forgetting it is exactly how the aircraft
    # flew a leg into a pillar with nothing watching (SITL 2026-09-26 21:50).
    # A notice, not a block: flying without avoidance can be deliberate.
    if action in ("start_mission", "arm_and_start_mission",
                  "restart_mission", "arm_and_restart_mission"):
        try:
            from app.avoidance.core import loop as _av_loop
            from app.avoidance.core import controller as _av
            c = _av_loop._controller_for_session(session.session_id)
            note = None
            if c is None:
                note = "Avoidance is OFF - this mission flies with NO obstacle avoidance."
            elif not c.armed:
                note = "Avoidance is detecting only (Steer OFF) - it will NOT steer around obstacles."
            else:
                # Mission legs below the height avoidance may act at fly unprotected.
                from app.telemetry.failsafe_check import mission_min_alt
                low = mission_min_alt(getattr(session, "last_mission", None))
                floor = c.acting_floor_m()
                if low is not None and low < floor:
                    note = (f"Part of this mission is at {low:g} m; avoidance only acts above "
                            f"{floor:g} m with the current sensor - raise the mission or those legs fly unprotected.")
            if note:
                await _note({"severity": "WARNING", "text": note, "rank": 4, "ts": time.time()})
                logger.info(f"{action} for {session.session_id[:8]}: {note}")
        except Exception as e:
            logger.debug(f"avoidance-off notice failed: {e}")

    # Avoidance interlock: steering armed but no camera frames reaching
    # the depth sensor means the aircraft would fly blind while the
    # operator believes it is covered - that is exactly how it flew into
    # a cylinder with the video started 18 s after takeoff. Refuse to
    # launch until the panel's CAMERA row says "feeding" (or Steer is off).
    if action in ("arm", "takeoff", "start_mission", "arm_and_start_mission",
                  "restart_mission", "arm_and_restart_mission"):
        try:
            from app.avoidance.core import loop as _av_loop
            c = _av_loop._controller_for_session(session.session_id)
            if c is not None and c.armed:
                from app.avoidance.sensing import registry as _sensors
                inv = _sensors.inventory(c.drone_id)
                feeding = any(x.get("status") == "ok" for x in inv)
                if not feeding:
                    logger.warning(f"{action} blocked for {session.session_id[:8]}: avoidance armed, no camera data")
                    return {"action": action, "ok": False,
                            "error": ("Blocked - avoidance steering is ON but the camera is not "
                                      "feeding the depth sensor. Start the video and wait for "
                                      "CAMERA: feeding in the AVOIDANCE card, or switch Steer off.")}
        except Exception as e:
            logger.debug(f"avoidance interlock check failed: {e}")

    logger.info(f"Action: {action} | session {session.session_id[:8]}")
    capped = None
    if action == "takeoff" and data.get("altitude") is not None:
        # Indoors a 10 m default takeoff meets the ceiling: cap at the
        # indoor takeoff height (the UI defaults to 1.5 m; this is the net).
        try:
            from app.avoidance.core import controller as _avc
            did = (session.drone or {}).get("id") if isinstance(session.drone, dict) else None
            if did and _avc.has_controller(did) and _avc.controller(did).env == "indoor" \
                    and float(data["altitude"]) > INDOOR_TAKEOFF_MAX_M:
                logger.warning(f"takeoff {float(data['altitude']):g} m capped to {INDOOR_TAKEOFF_MAX_M} m (indoor)")
                data = {**data, "altitude": INDOOR_TAKEOFF_MAX_M}
                capped = INDOOR_TAKEOFF_MAX_M
                await _note({"severity": "WARNING", "rank": 4, "ts": time.time(),
                             "text": f"Indoor: takeoff capped to {INDOOR_TAKEOFF_MAX_M:g} m"})
        except Exception:
            pass
    # execute_drone_action handles ActionError; a gRPC failure (mavsdk_server
    # died, link torn down concurrently) used to escape here, socket.io
    # swallowed it, and LAND / emergency stop produced no action_result -
    # the button just timed out with no text.
    try:
        result = await execute_drone_action(tel, action, data)
        if capped is not None and isinstance(result, dict):
            # What was really asked of the drone (Copilot says it back).
            result = {**result, "altitude": capped}
        return result
    except Exception as e:
        logger.exception(f"drone_action {action} failed: {e}")
        return {"ok": False, "action": action, "error": f"{action} failed: {e}"}


async def upload_mission_for(session, tel, data: dict) -> dict:
    """The upload itself, after the caller has checked the session and its
    link: the zone gate (app/permits/service.gate_upload: red blocks unless a
    permit covers the path, orange needs an ack or a permit), attachment
    actions at waypoints, the upload, avoidance's goal and the planner's
    'uploaded' mark. Returns the mission_upload_result payload. Shared by
    upload_mission and Copilot's survey (which never acks orange)."""
    waypoints = data.get("waypoints", [])
    terrain_follow = bool(data.get("terrain_follow", False))

    if not waypoints:
        return {"ok": False, "msg": "No waypoints provided"}
    from app.planner.service import checked_upload
    waypoints, problem = checked_upload(waypoints, tel)
    if problem:
        return {"ok": False, "msg": problem}

    # ── Zone validation before anything reaches the drone ────────
    # Red blocks unless an approved, in-window permit of the drone's
    # workspace covers this path; orange needs an ack unless a
    # permit covers it too (app/permits/service.gate_upload).
    from app.permits import service as permit_service
    try:
        gate = await permit_service.gate_upload(
            session.drone, waypoints, ack_orange=bool(data.get("ack_orange")))
    except (KeyError, TypeError, ValueError):
        return {"ok": False, "msg": "Every waypoint needs numeric lat and lng"}
    if not gate["ok"]:
        if gate.get("blocked"):
            logger.warning(f"Mission blocked ({gate['msg']}) for {session.session_id[:8]}")
        return {k: v for k, v in gate.items() if k != "permit"}
    permit = gate["permit"]
    if permit is not None:
        logger.info(
            f"Mission allowed under permit {permit['id'][:8]} "
            f"for {session.session_id[:8]}"
        )

    # Attachment actions at waypoints (app/attachments/mission.py):
    # checked against the drone's attachments now, run by the
    # backend when each waypoint is reached, never written into the
    # flight controller's mission. Hazard ones need the pilot's tick.
    from app.attachments import mission as attachment_mission
    try:
        attachment_plan = await attachment_mission.prepare(
            session, waypoints, allow=data.get("allow_attachment_actions") is True,
            terrain=terrain_follow)
    except attachment_mission.MissionActionError as e:
        return {"ok": False, "msg": str(e), "code": e.code}

    logger.info(
        f"Uploading {len(waypoints)} waypoints "
        f"(terrain_follow={terrain_follow}) for session {session.session_id[:8]}"
    )

    ok, err_msg = await tel.upload_mission(waypoints, terrain_follow=terrain_follow)
    if ok:
        attachment_mission.arm(session.session_id, attachment_plan)
        # Tell avoidance where this aircraft is now going, so an
        # obstacle on the way is routed around, not just held for.
        try:
            from app.avoidance.core import loop as _av_loop
            _av_loop.note_mission_goal(session.session_id, waypoints)
            session.last_mission = list(waypoints)   # failsafe check: RTL vs mission altitude
        except Exception:
            pass
        # A planned mission whose waypoints match advances to
        # 'uploaded' - hand-drawn missions simply match nothing.
        from app.planner import service as mission_service
        await mission_service.mark_uploaded_by_hash(
            waypoints,
            drone_id=session.drone["id"] if session.drone else None,
            workspace_id=(session.drone or {}).get("workspace_id")
            or getattr(session, "workspace_id", None),
        )
    return {
        "ok": ok,
        "count": len(waypoints) if ok else 0,
        "terrain_follow": terrain_follow,
        "permit_id": permit["id"] if ok and permit else None,
        "attachment_actions": sum(len(v) for v in attachment_plan.by_wp.values())
        if ok and attachment_plan else 0,
        "msg": f"Mission uploaded: {len(waypoints)} waypoints" if ok
               else f"Upload failed: {err_msg}",
    }


async def apply_mode_switch(sio, session_manager, vision_pool, session, old_mode, mode, sid) -> bool:
    """Swap the session's analyzer after session.mode was set: what
    set_analysis_mode runs in the background, and what Copilot awaits when it
    puts a tracker on for follow / track. Pushes model_status to `sid`.
    True when the new analyzer is running (or the mode needs none)."""
    # Leaving a custom model: its model control ends, and a rule
    # follow stops with HOLD before the analyzer goes.
    if getattr(old_mode, "spec", None) is not None:
        from app.models_custom import actions as model_actions
        await model_actions.switch_off(session.session_id, "mode_changed")
    # A Copilot follow or track runs on the analyzer being replaced.
    from app.copilot import service as copilot
    await copilot.on_mode_changed(session.session_id, mode.value)
    # If we're leaving human-tracking, stop offboard cleanly BEFORE
    # the analyzer is swapped - this gives the drone a proper HOLD
    # command instead of letting PX4 hit its setpoint-loss failsafe.
    if old_mode == AnalysisMode.HUMAN_TRACKING:
        tel = session_manager.get_telemetry(session.session_id)
        if tel and tel.is_connected and tel._offboard_active:
            # Freeze the tracker so no new velocity commands are queued
            analyzer = vision_pool.get_for_session(session.session_id)
            from app.vision.modules.human_tracker import HumanTracker
            if isinstance(analyzer, HumanTracker):
                analyzer.set_tracking(session.session_id, False)
            await tel.stop_offboard()
            logger.info(
                f"Session {session.session_id[:8]}: offboard stopped "
                f"on mode switch → {mode.value}"
            )

    ok = await vision_pool.switch_mode(session.session_id, old_mode, mode)
    if ok or mode == AnalysisMode.MANUAL_CONTROL:
        await sio.emit("model_status", {"status": "ready", "mode": mode.value}, to=sid)
        return True
    # Previously "ready" was emitted whatever happened and the
    # stream relayed raw video with no boxes and no message.
    err = vision_pool.last_error(session.session_id) or "model failed to load"
    await sio.emit("model_status", {"status": "error", "mode": mode.value,
                                    "error": err}, to=sid)
    await sio.emit("error", {"msg": f"{mode.value}: {err}"}, to=sid)
    return False


RC_MONITOR_ROOM = "rc-monitor"

_ENHANCE_KEYS = frozenset({"preset", "denoise", "sharpen", "contrast", "saturation",
                           "brightness", "gamma", "resolution", "ai_upscale", "fps_cap"})

def register_telemetry_events(sio, session_manager: SessionManager, vision_pool=None):
    """
    Registers all Socket.IO events for telemetry, drone commands, and mode switching.
    vision_pool is passed in so set_analysis_mode can re-register sessions.
    """

    # ── Raw RC channels, for the Radio & RC page ─────────────────────────
    # One passive monitor for the whole server, started lazily on the first
    # client that asks for it. Sent to every socket that asked (one room)
    # rather than per-session: the monitor listens on a server port, so it
    # sees whichever aircraft streams there, and that is staff-only (docs/
    # ACCESS_MODEL.md 8a). It used to be a broadcast to every socket.
    rc_monitor = RcChannelMonitor(
        lambda payload: asyncio.get_event_loop().create_task(
            sio.emit("rc_channels", payload, room=RC_MONITOR_ROOM)
        )
    )

    @sio.on("start_rc_monitor")
    async def on_start_rc_monitor(sid, data=None):
        """Ask for live RC channel data. Replies rc_monitor_status with
        {listening, port, live} - `listening` false means the port could not
        be bound; `live` false means bound but nothing is arriving, which is
        what a serial-only link (USB FC) looks like and the page must say so
        rather than show dead bars."""
        if not await require_staff(sid, "start_rc_monitor"): return
        await sio.enter_room(sid, RC_MONITOR_ROOM)
        ok = await rc_monitor.start()
        await sio.emit("rc_monitor_status", {
            "listening": ok,
            "port": rc_monitor._port,
            "live": rc_monitor.live,
        }, to=sid)


    @sio.on("connect_telemetry")
    async def on_connect_telemetry(sid, data):
        # Staff only: the address is anything the SERVER can reach - the
        # Gazebo sim on this server (udp:14600), a LAN radio, a port another
        # session uses. Customers link through connect_browser_serial.
        if not await require_operator(sid, "connect_telemetry", data): return
        await _connect_telemetry(sid, data, origin="connect_telemetry")

    async def _connect_telemetry(sid, data, *, origin: str, identity: str | None = None):
        """The connect flow itself, for an address the caller has already
        vetted: connect_telemetry's (staff), the RF bridge's (staff), the
        session's own loopback bridge (connect_browser_serial), or the
        session's own cloud simulator (start_cloud_sim). `origin` names the
        calling handler, never the client: it decides whether the link can
        count as a simulator (live_scope.link_kind_for). `identity` is a
        server-assigned UID used instead of the FC's (the cloud sim's)."""
        session = session_manager.get_by_socket(sid)
        if not session:
            await sio.emit("error", {"msg": "No session found"}, to=sid)
            return

        data = data if isinstance(data, dict) else {}
        address = str(data.get("address") or "udp://:14540")
        logger.info(f"Session {session.session_id[:8]} connecting telemetry → {address}")

        # Switching from a browser radio to another source? Drop the old bridge.
        own_bridge = serial_bridge.get_bridge(session.session_id)
        if own_bridge and own_bridge.address != address:
            serial_bridge.close_bridge(session.session_id)

        # Only one mavsdk_server can hold the drone link at a time. Hand off
        # gracefully instead of letting the new connect's stale-process kill
        # blow away another session's still-active telemetry out from under it
        # (that previously surfaced as random "Socket closed" gRPC errors).
        other = session_manager.find_other_telemetry_session(session.session_id, address)
        if other:
            other_session_id, other_tel = other
            other_session = session_manager.get(other_session_id)
            logger.info(f"Session {session.session_id[:8]}: taking over telemetry from {other_session_id[:8]}")
            await other_tel.stop()
            session_manager.detach_telemetry(other_session_id)
            serial_bridge.close_bridge(other_session_id)
            from app.flights import recorder
            await recorder.end_flight(other_session_id)
            if other_session:
                other_session.hardware_uid = None
                other_session.drone = None
                other_session.drone_fly = None
                other_session.link_simulated = False
                other_session.link_kind = ""
                await sio.emit(
                    "telemetry_status",
                    {"status": "disconnected", "message": "Disconnected - another client connected to this drone"},
                    to=other_session.socket_id,
                )

        from app.telemetry.manager import TelemetryManager

        def on_telemetry_update(snapshot_dict: dict):
            try:
                asyncio.create_task(
                    sio.emit("telemetry_update", snapshot_dict, to=sid)
                )
                # Flight recorder - no-op unless armed and identified
                from app.flights import recorder
                asyncio.create_task(
                    recorder.on_snapshot(
                        session.session_id,
                        session.drone["id"] if session.drone else None,
                        snapshot_dict,
                        workspace_id=((session.drone or {}).get("workspace_id")
                                      or session.workspace_id),
                    )
                )
                # Zone enforcement monitor
                from app.zones import monitor as zone_monitor
                asyncio.create_task(
                    zone_monitor.on_snapshot(
                        sio, session_manager, session, manager, snapshot_dict
                    )
                )
                # Custom-model control switches itself off on link loss,
                # a red-zone lock, a pilot or a takeover.
                from app.models_custom import actions as model_actions
                model_actions.on_telemetry(session.session_id)
                # So does a Copilot task (app/copilot/service.py).
                from app.copilot import service as copilot
                copilot.on_telemetry(session.session_id)
                # A mission's "at this waypoint" attachment actions run when
                # the drone gets there (app/attachments/mission.py).
                from app.attachments import mission as attachment_mission
                attachment_mission.on_telemetry(session, manager)
                # Mirror to any /admin observers watching this session
                if observer.has_watchers(session.session_id):
                    asyncio.create_task(
                        sio.emit(
                            "admin_telemetry",
                            {"session_id": session.session_id, "data": snapshot_dict},
                            room=observer.watch_room(session.session_id),
                        )
                    )
            except RuntimeError:
                pass

        def on_fc_message(msg: dict):
            # The autopilot's own words, streamed to the message log - the
            # same thing QGroundControl's vehicle messages panel shows.
            try:
                asyncio.create_task(sio.emit("fc_message", msg, to=sid))
            except Exception as e:
                logger.debug(f"Could not forward FC message: {e}")

        def on_pilot_override(mode: str):
            """The aircraft left Offboard without us asking - a human has it.

            STOPPING THE TRACKER IS THE POINT, and it has to happen here rather
            than in the telemetry manager, which knows nothing about analyzers.
            A tracker left armed keeps computing a chase; the aircraft is only
            spared it because PX4 is discarding the setpoints, and that lasts
            exactly until something re-enters Offboard.
            """
            async def _stand_down():
                try:
                    if vision_pool:
                        analyzer = vision_pool.get_for_session(session.session_id)
                        if isinstance(analyzer, _pursuit_analyzers()):
                            analyzer.set_tracking(session.session_id, False)
                    # Both, because which one armed the follow depends on the
                    # subject kind and this is not the moment to guess: a
                    # control left showing "following" after the pilot has
                    # taken the aircraft is the exact lie this fixes.
                    await sio.emit("tracking_status", {"active": False}, to=sid)
                    await sio.emit("vehicle_tracking_status", {"active": False}, to=sid)
                    await sio.emit("pilot_override", {"mode": mode}, to=sid)
                    # A custom model's rules lose control too (no HOLD: the
                    # pilot is flying).
                    from app.models_custom import actions as model_actions
                    await model_actions.switch_off(session.session_id, "pilot_control")
                    from app.copilot import service as copilot
                    await copilot.on_pilot_override(session.session_id)
                except Exception as e:
                    logger.error(f"Pilot-override stand-down failed: {e}")
            try:
                asyncio.create_task(_stand_down())
            except RuntimeError:
                pass

        def on_calibration(state: dict):
            """Calibration state, pushed whole on every change.

            Whole rather than as deltas: a calibration is a few dozen events
            over half a minute, so there is nothing to save by diffing, and a
            panel rebuilt from a full state cannot drift out of step with the
            aircraft the way one accumulating patches can - which on this
            screen would mean showing a side as done that the autopilot is
            still waiting for.
            """
            try:
                asyncio.create_task(sio.emit("calibration_state", state, to=sid))
            except RuntimeError:
                pass

        manager = TelemetryManager(on_update=on_telemetry_update,
                                   on_fc_message=on_fc_message,
                                   on_pilot_override=on_pilot_override)
        manager.set_calibration_listener(on_calibration)
        # TELL IT WHAT THE LINK REALLY IS, before start() picks stream rates.
        #
        # The address cannot say. In this product the radio is plugged into the
        # operator's machine and relayed here (serial_bridge / rf_bridge), so
        # MAVSDK always sees a loopback udpin:// whatever is at the far end -
        # which is why the manager's own startswith("serial://") test had never
        # once been true on a real-radio flight, and the conservative profile
        # it guards was never selected. `link_kind` is passed by whichever
        # handler knows: the browser-radio and RF-relay flows say "radio", a
        # direct SITL connect says nothing and gets "local".
        manager.set_link_kind(data.get("link_kind") or "local")
        # connect() can raise (grpc/OSError: mavsdk_server binary missing,
        # port refused). Only telemetry_status or error can move the UI off
        # "connecting", so an escaped exception left it there forever.
        try:
            connected = await manager.connect(address)
        except Exception as e:
            logger.exception(f"Session {session.session_id[:8]} telemetry connect raised: {e}")
            await sio.emit("telemetry_status",
                           {"status": "error", "message": f"Could not connect: {e}"}, to=sid)
            return

        if not connected:
            # SAY WHY, not just that. "Could not connect to udpin://127.0.0.1:59810"
            # names a loopback port the operator has never heard of and cannot
            # act on. When the link is a browser radio the bridge knows the one
            # thing that matters - whether any bytes arrived from it at all.
            detail = ""
            own = serial_bridge.get_bridge(session.session_id)
            if own is not None and own.address == address:
                detail = f" - {own.traffic()}"
                logger.warning(
                    f"Session {session.session_id[:8]} radio connect failed{detail}"
                )
            await sio.emit(
                "telemetry_status",
                {"status": "error",
                 "message": f"Could not connect to the drone{detail or f' at {address}'}"},
                to=sid,
            )
            return

        await manager.start()
        # This session's previous link, if any (a second Connect, or two
        # connects racing): stop it, or it keeps its own mavsdk_server and
        # subscriptions running beside the new one, every FC line arrives
        # twice and two links answer for one drone (ground unit, 26 Dec).
        previous = session_manager.get_telemetry(session.session_id)
        if previous is not None and previous is not manager:
            logger.info(f"Session {session.session_id[:8]}: replacing its previous link "
                        f"{getattr(previous, 'address', '?')}")
            try:
                await previous.stop()
            except Exception as e:
                logger.warning(f"Session {session.session_id[:8]}: previous link stop failed: {e}")
        # A new link is a new drone until its identity says otherwise: the
        # previous drone's access answer must not carry over to it.
        session.drone = None
        session.drone_fly = None
        session.link_simulated = False
        session_manager.attach_telemetry(session.session_id, manager)
        session.drone_address = address
        # A relinked radio during a takeover: the new link is locked too.
        from app.sessions import takeover as _takeover
        if _takeover.is_taken_over(session.session_id):
            _takeover.lock_link(manager, True)
        from app.auth import live_scope as _live_scope
        session.link_kind = _live_scope.link_kind_for(
            origin, address, has_bridge=serial_bridge.get_bridge(session.session_id) is not None)

        await sio.emit(
            "telemetry_status",
            {"status": "connected", "address": address},
            to=sid,
        )
        logger.info(f"✅ Telemetry live for session {session.session_id[:8]}")

        async def _resolve_identity():
            """Read the FC's hardware UID and map it to a persistent drone
            record, in the background so connect isn't delayed. Whether the
            link can count as a simulator comes from the handler that opened
            it (origin), not the address: a browser radio and the RF bridge
            both arrive as loopback udp."""
            from app.auth import live_scope

            uid = identity or await manager.get_hardware_uid()
            session.hardware_uid = uid
            if uid:
                kind = live_scope.link_kind_for(
                    origin, address,
                    has_bridge=serial_bridge.get_bridge(session.session_id) is not None)
                # Registry upsert plus the claim: a drone never seen before
                # joins this session's workspace, and drone_fly says whether
                # this session may command it (docs/ACCESS_MODEL.md 8a).
                await live_scope.identify_drone(session, uid, link_kind=kind)
            # drone_fly: true = this session may command it, false = read-only
            # here (its workspace is not one where the user flies), null =
            # unknown (no UID / registry offline; customers cannot command).
            await sio.emit(
                "drone_identity",
                {"hardware_uid": uid, "drone": session.drone, "drone_fly": session.drone_fly},
                to=sid,
            )
            # FC-level backstop: push red zones to PX4 as exclusion fences
            from app.zones import fence
            asyncio.create_task(fence.upload_red_fence(manager))

        asyncio.create_task(_resolve_identity())

        # Download existing mission from drone and send to frontend
        existing = await manager.download_mission()
        if existing:
            await sio.emit("drone_mission_loaded", {"waypoints": existing}, to=sid)
            logger.info(f"Sent {len(existing)} existing mission waypoints to {sid[:8]}")

    @sio.on("connect_rf_bridge")
    async def on_connect_rf_bridge(sid, data=None):
        """RF link where telemetry already arrives over UDP (e.g. wfb-ng)
        but on fixed split ports the normal udpin:// 'reply to sender'
        trick can't reach - see app/telemetry/rf_bridge.py for why."""
        if not await require_operator(sid, "connect_rf_bridge", data): return
        from app.telemetry import rf_bridge
        data = data or {}
        # THE UPLINK HOST IS NOT ALWAYS LOOPBACK, and it was hardcoded to be.
        #
        # Downlink and uplink are not symmetric. The downlink is a UDP send TO
        # us and we bind 0.0.0.0, so it arrives from anywhere on the network
        # without configuration. The uplink is a send FROM us to a fixed
        # listener, and that listener is only on 127.0.0.1 while the RF decoder
        # runs on this same machine.
        #
        # Move the decoder onto its own board - which is exactly what the
        # Luckfox ground dongle is - and the uplink target moves with it, while
        # the downlink looks completely unaffected. The failure is therefore
        # silent and one-directional: telemetry streams in perfectly, and every
        # command, mission upload and parameter write is sent into the local
        # loopback and dropped. RFBridge has always taken uplink_host; nothing
        # passed it.
        bridge = await rf_bridge.ensure_started(
            downlink_port=int(data.get("downlinkPort") or 14550),
            uplink_port=int(data.get("uplinkPort") or 14551),
            # None, not a literal - ensure_started resolves the deployed
            # default from settings, so the address lives in one place.
            uplink_host=(str(data.get("uplinkHost") or "").strip() or None),
        )
        await _connect_telemetry(sid, {"address": bridge.address, "link_kind": "radio"},
                                 origin="connect_rf_bridge")

    @sio.on("connect_browser_serial")
    async def on_connect_browser_serial(sid, data=None):
        """Cloud flow: the user's telemetry radio is plugged into THEIR device.
        The browser reads it via the Web Serial API and relays raw MAVLink
        bytes here; a loopback SerialBridge feeds them to this session's
        mavsdk_server exactly as if the radio were local."""
        # Customer-reachable: the bridge is a per-session loopback port fed
        # only by this socket's own serial_uplink bytes, whichever device
        # relays them (Web Serial, the desktop's SITL / serial / RF / SIYI
        # relays).
        if not await require_session_fly(sid, "connect_browser_serial", data): return
        # The client sets its UI to "connecting" the moment it asks, and ONLY a
        # telemetry_status event can move it off that. Any path out of here
        # that doesn't emit one leaves the operator staring at "connecting"
        # forever - so every failure below reports as telemetry_status,
        # including an unexpected exception (which socket.io would otherwise
        # swallow silently).
        session = session_manager.get_by_socket(sid)
        if not session:
            await sio.emit(
                "telemetry_status",
                {"status": "error", "message": "No session found - reload the page and try again"},
                to=sid,
            )
            return

        # Which of the six relays this is. They all arrive on this one event,
        # and every one of them used to log as "browser radio" - so when a
        # link half-worked the log could not say what was carrying it.
        source = str((data or {}).get("source") or "").strip() or "radio"
        try:
            bridge = await serial_bridge.SerialBridge.create(sio, sid, source)
        except Exception as e:
            logger.error(f"Session {session.session_id[:8]} serial bridge setup failed: {e}")
            await sio.emit(
                "telemetry_status",
                {"status": "error", "message": f"Could not set up the telemetry bridge: {e}"},
                to=sid,
            )
            return

        serial_bridge.register_bridge(session.session_id, bridge)
        logger.info(
            f"Session {session.session_id[:8]} telemetry relay '{source}' → {bridge.address}"
        )

        # Reuse the normal connect flow; the heartbeat mavsdk waits for arrives
        # through serial_uplink events the browser is already pumping.
        try:
            await _connect_telemetry(sid, {"address": bridge.address, "link_kind": "radio"},
                                     origin="connect_browser_serial")
        except Exception as e:
            logger.error(f"Session {session.session_id[:8]} telemetry connect raised: {e}")
            serial_bridge.close_bridge(session.session_id)
            await sio.emit(
                "telemetry_status",
                {"status": "error", "message": f"Telemetry connect failed: {e}"},
                to=sid,
            )
            return
        if getattr(session, "drone_address", None) != bridge.address:
            serial_bridge.close_bridge(session.session_id)  # connect failed

    @sio.on("serial_uplink")
    async def on_serial_uplink(sid, data):
        """Raw MAVLink bytes read from the user's radio in the browser."""
        if not isinstance(data, (bytes, bytearray)):
            return
        if not await require_session_view(sid, "serial_uplink"): return
        session = session_manager.get_by_socket(sid)
        if not session:
            return
        bridge = serial_bridge.get_bridge(session.session_id)
        if bridge:
            # Taken over by HYRAK operations: the relay keeps carrying the
            # downlink, minus any command / setpoint frames (the residual
            # risk is in docs/ACCESS_MODEL.md 8b "Takeover").
            bridge.set_command_filter(takeover_stops(session, "serial_uplink") is not None)
            bridge.uplink(bytes(data))

    @sio.on("disconnect_telemetry")
    async def on_disconnect_telemetry(sid):
        if not await require_session_view(sid, "disconnect_telemetry"): return
        session = session_manager.get_by_socket(sid)
        if not session:
            return
        await _release_link(session, sid)

    async def _release_link(session, sid):
        """Drop the session's telemetry link: disconnect_telemetry, and the
        cloud sim when it stops under a linked session."""
        tel = session_manager.get_telemetry(session.session_id)
        if tel:
            await tel.stop()
        serial_bridge.close_bridge(session.session_id)
        from app.flights import recorder
        await recorder.end_flight(session.session_id)
        from app.zones import monitor as zone_monitor
        zone_monitor.drop(session.session_id)
        session.zone_lock = False
        from app.models_custom import actions as model_actions
        await model_actions.switch_off(session.session_id, "link_lost")
        from app.copilot import service as copilot
        await copilot.on_link_released(session.session_id)
        from app.attachments import mission as attachment_mission
        attachment_mission.clear(session.session_id)
        session.telemetry_connected = False
        session.hardware_uid = None
        session.drone = None
        session.drone_fly = None
        session.link_simulated = False
        await sio.emit("telemetry_status", {"status": "disconnected"}, to=sid)

    @sio.on("drone_command")
    async def on_drone_command(sid, data):
        if not await require_session_fly(sid, "drone_command", data, quiet=True): return
        # The caller's own session, or the one a staff console has taken
        # over (data.target_session, checked by the guard).
        session = command_session(sid, data)
        if not session:
            return
        if session.mode != AnalysisMode.MANUAL_CONTROL:
            return
        # Red-zone pushback owns the drone - pilot input is dropped until
        # the monitor releases the lock.
        if getattr(session, "zone_lock", False):
            return
        tel = session_manager.get_telemetry(session.session_id)
        if not tel:
            return
        cmd = DroneCommand(
            roll=float(data.get("roll", 0.0)),
            pitch=float(data.get("pitch", 0.0)),
            yaw=float(data.get("yaw", 0.0)),
            throttle=float(data.get("throttle", 0.5)),
        )
        await tel.send_command(cmd)

    @sio.on("drone_action")
    async def on_drone_action(sid, data):
        if not await require_session_fly(sid, "drone_action", data): return
        action = data.get("action", "") if isinstance(data, dict) else ""
        session = command_session(sid, data)
        tel = session_manager.get_telemetry(session.session_id) if session else None
        if not tel:
            if session:
                await sio.emit("error", {"msg": "No telemetry connected"}, to=sid)
            # Always answer: a page waiting on action_result (calibration's
            # "Asking the autopilot...") otherwise waits forever.
            await sio.emit("action_result", {"action": action, "ok": False,
                                             "error": "No drone connected. Connect one first."}, to=sid)
            return
        result = await run_guarded_action(sio, session, tel, action, data, sid)
        if vision_pool:
            await end_follow_after(sio, session, tel,
                                   vision_pool.get_for_session(session.session_id), result, sid)
        await sio.emit("action_result", result, to=sid)


    @sio.on("set_analysis_mode")
    async def on_set_analysis_mode(sid, data):
        if not await require_session_fly(sid, "set_analysis_mode", data): return
        session = session_manager.get_by_socket(sid)
        if not session:
            return

        raw_mode = data.get("mode", "manual-control") if isinstance(data, dict) else None
        if isinstance(raw_mode, str) and raw_mode.startswith("custom:"):
            # A model from the workspace's library or the HYRAK catalogue
            # (docs/custom_models/DESIGN.md section 0): models.run, its
            # workspace (or published) and ready, checked in resolve_run.
            from app.models_custom import service as model_service
            from app.models_custom.errors import ModelFailure
            try:
                mode = await model_service.resolve_run(session, raw_mode[len("custom:"):])
            except ModelFailure as e:
                await sio.emit("error", {"msg": e.message, "hint": e.hint, "event": "set_analysis_mode",
                                         "code": e.code}, to=sid)
                await sio.emit("model_status", {"status": "error", "mode": raw_mode,
                                                "error": e.message, "code": e.code}, to=sid)
                return
        else:
            try:
                mode = AnalysisMode(raw_mode)
            except ValueError:
                await sio.emit("error", {"msg": f"Invalid mode: {raw_mode}"}, to=sid)
                return
        if session.workspace_id and not session.is_staff and \
                mode.value in socket_classes.CUSTOMER_BLOCKED_MODES:
            # One reconstruction engine for the whole server: staff only.
            await sio.emit("error", {"msg": f"{mode.value} is not available in this workspace",
                                     "event": "set_analysis_mode", "code": "forbidden"}, to=sid)
            return

        old_mode = session.mode
        session_manager.set_mode(session.session_id, mode)

        # Re-register with vision pool so new analyzer gets frames
        if vision_pool and old_mode != mode:
            await sio.emit("model_status", {"status": "loading", "mode": mode.value}, to=sid)
            asyncio.create_task(
                apply_mode_switch(sio, session_manager, vision_pool, session, old_mode, mode, sid))
            logger.info(f"Session {session.session_id[:8]}: switching {old_mode.value} → {mode.value}")

        await sio.emit("mode_changed", {"mode": mode.value}, to=sid)

    @sio.on("select_person")
    async def on_select_person(sid, data):
        if not await require_session_fly(sid, "select_person", data): return
        session = session_manager.get_by_socket(sid)
        if not session:
            return
        # None is NOT "ignore" - it is Release, which is how every panel
        # clears a selection. Returning early here meant Release silently did
        # nothing, and the target stayed locked with no way to let it go.
        person_id = data.get("person_id")
        if vision_pool:
            analyzer = vision_pool.get_for_session(session.session_id)
            logger.info(
                f"select_person: session={session.session_id[:8]} "
                f"person_id={person_id} analyzer={type(analyzer).__name__}"
            )
            from app.vision.modules.crowd_manager import CrowdManager
            from app.vision.modules.human_tracker import HumanTracker
            from app.vision.modules.person_tracker import PersonTracker
            # Crowd management follows one person out of the crowd using the
            # same tracker ids it already counts with, so it takes the same
            # selection event rather than needing a parallel one.
            if isinstance(analyzer, (HumanTracker, CrowdManager)):
                analyzer.set_selected_person(session.session_id, person_id)
            # person-tracking normally locks an ENROLLED identity, but an
            # operator pointing at somebody who is not in the database still
            # means "follow that person". Falling back to the track keeps the
            # gesture consistent across every mode instead of silently doing
            # nothing, which is how it behaved before.
            elif isinstance(analyzer, PersonTracker):
                analyzer.follow_track(session.session_id, person_id)
            else:
                logger.warning(
                    f"select_person ignored - {type(analyzer).__name__} does "
                    f"not support person selection"
                )
                return
        await sio.emit("person_selected", {"person_id": person_id}, to=sid)

    @sio.on("set_pd_params")
    async def on_set_pd_params(sid, data):
        if not await require_session_fly(sid, "set_pd_params", data): return
        session = session_manager.get_by_socket(sid)
        if not session or not vision_pool:
            return
        analyzer = vision_pool.get_for_session(session.session_id)
        from app.vision.modules.human_tracker import HumanTracker
        from app.vision.modules.person_tracker import PersonTracker
        if isinstance(analyzer, (HumanTracker, PersonTracker)):
            analyzer.set_pd_params(
                session.session_id,
                kp=float(data.get("kp", 0.8)),
                kd=float(data.get("kd", 0.4)),
                max_output=float(data.get("max_output", 300)),
                deadband=float(data.get("deadband", 0.05)),
            )

    @sio.on("set_altitude_mode")
    async def on_set_altitude_mode(sid, data):
        """Payload: { mode: 'fixed' | 'auto' }
        fixed = hold current altitude; auto = altitude PD follows person vertically."""
        if not await require_session_fly(sid, "set_altitude_mode", data): return
        session = session_manager.get_by_socket(sid)
        if not session or not vision_pool:
            return
        analyzer = vision_pool.get_for_session(session.session_id)
        if isinstance(analyzer, _pursuit_analyzers()):
            analyzer.set_altitude_mode(
                session.session_id,
                mode=str(data.get("mode", "fixed")),
            )

    @sio.on("set_altitude_nudge")
    async def on_set_altitude_nudge(sid, data):
        """Payload: { velocity: float }  (−=ascend, +=descend, 0=stop).
        Active only in Fixed altitude mode while tracking. Hold button → send velocity; release → send 0."""
        if not await require_session_fly(sid, "set_altitude_nudge", data, quiet=True): return
        session = session_manager.get_by_socket(sid)
        if not session or not vision_pool:
            return
        analyzer = vision_pool.get_for_session(session.session_id)
        if isinstance(analyzer, _pursuit_analyzers()):
            analyzer.set_altitude_nudge(
                session.session_id,
                velocity=float(data.get("velocity", 0.0)),
            )

    @sio.on("set_tracking_params")
    async def on_set_tracking_params(sid, data):
        """Set distance hold target. Payload: { target_distance_ratio: float }

        For human/person tracking, 0.15 -> far (~10m), 0.30 -> default (~5m),
        0.50 -> close (~2m), against a subject whose real height is a stable
        ~1.7m regardless of heading.

        vehicle-plate-tracking shares the same event and payload shape, but
        there is no fixed "this ratio means this many metres" table for a
        vehicle: its apparent height depends on its heading as much as its
        range, so the right target is something an operator finds by
        watching vehicle_fill_pct in the panel and nudging this, not a
        number this handler can assume.
        """
        if not await require_session_fly(sid, "set_tracking_params", data): return
        session = session_manager.get_by_socket(sid)
        if not session or not vision_pool:
            return
        analyzer = vision_pool.get_for_session(session.session_id)
        if isinstance(analyzer, _pursuit_analyzers()):
            analyzer.set_tracking_params(
                session.session_id,
                target_distance_ratio=float(data.get("target_distance_ratio", 0.30)),
            )

    @sio.on("set_profile_override")
    async def on_set_profile_override(sid, data):
        """Force a traffic-management analytic on/off. Payload:
        { subject: "plate" | "face", mode: "auto" | "on" | "off" }

        An override rather than a mode switch, so the automatic decision stays
        visible beside it: an operator forcing plate OCR on at 40m should still
        be able to read that the plate is 34px short of readable. The analyzer
        validates subject and mode - this handler deliberately does not
        second-guess it, so there is one place the rules live.
        """
        if not await require_session_fly(sid, "set_profile_override", data): return
        session = session_manager.get_by_socket(sid)
        if not session or not vision_pool:
            return
        analyzer = vision_pool.get_for_session(session.session_id)
        from app.vision.modules.traffic_manager import TrafficManager
        if isinstance(analyzer, TrafficManager):
            analyzer.set_profile_override(
                session.session_id,
                str(data.get("subject", "")),
                str(data.get("mode", "auto")),
            )

    @sio.on("set_zone_names")
    async def on_set_zone_names(sid, data):
        """Payload: { names: { "0": "North Gate", ... } } keyed by cell index.

        Names, not coordinates: the grid is fixed at 3x3 in frame, so a label
        is only meaningful while the drone holds a position. That is exactly
        how this gets used - park over a venue, name the cells once, and every
        alert afterwards says "North Gate" instead of "cell 1".
        """
        if not await require_session_fly(sid, "set_zone_names", data): return
        session = session_manager.get_by_socket(sid)
        if not session or not vision_pool:
            return
        analyzer = vision_pool.get_for_session(session.session_id)
        if isinstance(analyzer, _crowd_analyzers()):
            analyzer.set_zone_names(session.session_id, data.get("names") or {})

    @sio.on("set_crowd_thresholds")
    async def on_set_crowd_thresholds(sid, data):
        """Payload: { light_max: int, moderate_max: int }. Whole-frame
        density is FOV-dependent - operator-calibrated from the Settings
        page, no universal default is correct."""
        if not await require_operator(sid, "set_crowd_thresholds", data): return
        session = session_manager.get_by_socket(sid)
        if not session or not vision_pool:
            return
        analyzer = vision_pool.get_for_session(session.session_id)
        if isinstance(analyzer, _crowd_analyzers()):
            analyzer.set_thresholds(
                session.session_id,
                light_max=int(data.get("light_max", 8)),
                moderate_max=int(data.get("moderate_max", 20)),
            )

    @sio.on("set_enhance_params")
    async def on_set_enhance_params(sid, data):
        if not await require_session_fly(sid, "set_enhance_params", data): return
        session = session_manager.get_by_socket(sid)
        if not session or not vision_pool:
            return
        analyzer = vision_pool.get_for_session(session.session_id)
        from app.vision.modules.enhancer import Enhancer
        if isinstance(analyzer, Enhancer) and isinstance(data, dict):
            # Only the enhancer's own keys, scalar values: the payload comes
            # straight from the socket and used to be splatted as **kwargs.
            params = {k: v for k, v in data.items()
                      if k in _ENHANCE_KEYS and (v is None or isinstance(v, (bool, int, float, str)))}
            analyzer.set_params(session.session_id, **params)

    @sio.on("upload_mission")
    async def on_upload_mission(sid, data):
        """
        Upload a mission plan to the connected drone.

        Expected payload:
          {
            "terrain_follow": bool,
            "waypoints": [
              { "lat": float, "lng": float, "altitude": float,
                "speed": float, "hold_time": float, "type": str, "yaw": float|null }
            ]
          }

        Terrain following:
        - terrain_follow=False → mission.MissionItem with frame=3 (relative to home)
        - terrain_follow=True  → mission_raw.MissionItem with frame=10
          (MAV_FRAME_GLOBAL_TERRAIN_ALT) - requires TERRAIN_ENABLE=1 on the drone.
        """
        # A session command on the vehicle (docs/ACCESS_MODEL.md 8d): `fly`
        # on the session workspace and on the drone's.
        if not await require_session_fly(sid, "upload_mission", data): return
        if not isinstance(data, dict):
            return
        try:
            session = session_manager.get_by_socket(sid)
            if not session:
                await sio.emit("mission_upload_result", {
                    "ok": False, "msg": "No active session - reconnect to the backend"
                }, to=sid)
                return

            tel = session_manager.get_telemetry(session.session_id)
            if not tel or not tel.is_connected:
                await sio.emit("mission_upload_result", {
                    "ok": False, "msg": "Drone not connected - connect via Telemetry tab first"
                }, to=sid)
                return

            result = await upload_mission_for(session, tel, data)
            await sio.emit("mission_upload_result", result, to=sid)

        except Exception as e:
            logger.error(f"on_upload_mission unhandled error: {e}", exc_info=True)
            try:
                await sio.emit("mission_upload_result", {
                    "ok": False, "msg": f"Server error: {e}"
                }, to=sid)
            except Exception:
                pass

    @sio.on("set_gallery_mode")
    async def on_set_gallery_mode(sid, data):
        """Payload: { enabled: bool }

        Turns database face matching on for this session, so the tracker can
        name and lock onto anyone enrolled without a target being selected
        first. An uploaded reference photo still takes precedence, so this
        cannot disturb a target the operator chose deliberately.

        Reloads the gallery on enable rather than reusing the snapshot taken
        at session start - otherwise someone enrolled mid-session would be
        invisible until the mode was switched away and back.
        """
        if not await require_operator(sid, "set_gallery_mode", data): return
        session = session_manager.get_by_socket(sid)
        if not session or not vision_pool:
            return
        analyzer = vision_pool.get_for_session(session.session_id)
        from app.vision.modules.person_tracker import PersonTracker
        if not isinstance(analyzer, PersonTracker):
            return

        enabled = bool(data.get("enabled", False))
        if enabled:
            try:
                from app.vision.persistence import load_face_gallery
                analyzer.set_gallery(await load_face_gallery())
            except Exception as e:
                logger.warning(f"Gallery reload failed: {e}")
        analyzer.set_gallery_mode(session.session_id, enabled)
        gallery = getattr(analyzer, "_gallery", None)
        await sio.emit("gallery_mode_set", {
            "enabled": enabled,
            "enrolled": gallery.person_count if gallery else 0,
            "faces": gallery.size if gallery else 0,
        }, to=sid)

    @sio.on("set_follow_vehicle")
    async def on_set_follow_vehicle(sid, data):
        """Payload: { track_id: int | null }

        Lock onto a vehicle in traffic-management OR vehicle-plate-tracking
        mode, or null to release. Both modules expose the same
        request_follow(client_id, track_id) shape, so one handler routes to
        whichever is actually running this session. Takes effect as soon as
        that vehicle is in frame - locking a track that is not visible would
        commit the aircraft to nothing.
        """
        if not await require_session_fly(sid, "set_follow_vehicle", data): return
        session = session_manager.get_by_socket(sid)
        if not session or not vision_pool:
            return
        analyzer = vision_pool.get_for_session(session.session_id)
        from app.vision.modules.plate_tracker import PlateTracker
        from app.vision.modules.traffic_manager import TrafficManager
        if not isinstance(analyzer, (TrafficManager, PlateTracker)):
            logger.warning(
                f"set_follow_vehicle ignored - analyzer is "
                f"{type(analyzer).__name__}, not a vehicle module"
            )
            return
        tid = data.get("track_id")
        logger.info(
            f"set_follow_vehicle: session={session.session_id[:8]} track_id={tid} "
            f"analyzer={type(analyzer).__name__}"
        )
        analyzer.request_follow(session.session_id, None if tid is None else int(tid))
        await sio.emit("follow_vehicle_set", {"track_id": tid}, to=sid)

    @sio.on("set_multi_follow")
    async def on_set_multi_follow(sid, data):
        """Payload: { enabled: bool }

        Turn GROUP follow on or off - traffic-management only. With it on, a
        tap on the video adds or removes a subject from the group instead of
        replacing the lock, and the aircraft backs off and climbs to keep every
        member in frame rather than centring one.

        Restricted to traffic-management on purpose. It is the only module
        that finds people and vehicles in ONE detection pass, so a group can
        mix the two and a track id still identifies exactly one subject. In the
        other modes the same feature would need a second id space to disambiguate
        and would mean something different in each.
        """
        if not await require_session_fly(sid, "set_multi_follow", data): return
        session = session_manager.get_by_socket(sid)
        if not session or not vision_pool:
            return
        analyzer = vision_pool.get_for_session(session.session_id)
        from app.vision.modules.traffic_manager import TrafficManager
        if not isinstance(analyzer, TrafficManager):
            logger.warning(
                f"set_multi_follow ignored - analyzer is "
                f"{type(analyzer).__name__}, not traffic-management"
            )
            return
        enabled = bool(data.get("enabled"))
        analyzer.set_multi_follow(session.session_id, enabled)
        await sio.emit("multi_follow_set", {"enabled": enabled}, to=sid)

    @sio.on("set_vehicle_tracking")
    async def on_set_vehicle_tracking(sid, data):
        """Payload: { active: bool } - start/stop flying after the locked
        vehicle, in either traffic-management or vehicle-plate-tracking.

        ARMING OFFBOARD IS HALF THE JOB, AND IT WAS MISSING.
        Setting the analyzer's flag only makes it COMPUTE velocity setpoints.
        PX4 discards every one of them unless Offboard mode is running, so the
        drone sat still while the module happily produced commands - no error
        anywhere, because nothing had failed. `set_tracking` (human/person
        tracking) has always done both halves; this handler did only the first,
        which is why vehicle follow looked implemented and did nothing.
        """
        if not await require_session_fly(sid, "set_vehicle_tracking", data): return
        session = session_manager.get_by_socket(sid)
        if not session or not vision_pool:
            return
        analyzer = vision_pool.get_for_session(session.session_id)
        from app.vision.modules.plate_tracker import PlateTracker
        from app.vision.modules.traffic_manager import TrafficManager
        if not isinstance(analyzer, (TrafficManager, PlateTracker)):
            return

        active = bool(data.get("active"))
        tel = session_manager.get_telemetry(session.session_id)
        if tel and tel.is_connected:
            if active:
                if not await tel.start_offboard():
                    # Do NOT arm the analyzer: it would report "following"
                    # while the aircraft ignores every setpoint.
                    await sio.emit("error", {
                        "msg": "Failed to start Offboard mode - is the drone "
                               "armed and airborne?",
                    }, to=sid)
                    await sio.emit("vehicle_tracking_status",
                                   {"active": False}, to=sid)
                    return
            else:
                await tel.stop_offboard()

        analyzer.set_tracking(session.session_id, active)
        await sio.emit("vehicle_tracking_status", {"active": active}, to=sid)

    @sio.on("enrol_person_live")
    async def on_enrol_person_live(sid, data):
        """Payload: { track_id: int, name: str } - or { cancel: true }.

        Enrols somebody the drone is looking at RIGHT NOW. The gallery then
        holds this camera, this lens, this angle and this lighting, which is
        what the recogniser is actually asked to match later - an uploaded
        photo is a different imaging problem and matches less well.
        """
        if not await require_operator(sid, "enrol_person_live", data): return
        session = session_manager.get_by_socket(sid)
        if not session or not vision_pool:
            return
        analyzer = vision_pool.get_for_session(session.session_id)
        from app.vision.modules.person_tracker import PersonTracker
        if not isinstance(analyzer, PersonTracker):
            await sio.emit("enrolment_started", {
                "ok": False,
                "msg": "Live enrolment only runs in person-tracking mode",
            }, to=sid)
            return
        if data.get("cancel"):
            analyzer.cancel_capture(session.session_id)
            await sio.emit("enrolment_started", {"ok": False, "msg": "cancelled"}, to=sid)
            return
        name = str(data.get("name") or "").strip()
        tid = data.get("track_id")
        if not name or tid is None:
            await sio.emit("enrolment_started", {
                "ok": False, "msg": "A name and a selected person are both required",
            }, to=sid)
            return
        started = analyzer.begin_capture(session.session_id, int(tid), name)
        await sio.emit("enrolment_started", {
            "ok": started, "name": name, "track_id": int(tid),
            "msg": (f"Capturing shots of {name} - keep them in frame"
                    if started else "Could not start capture"),
        }, to=sid)

    @sio.on("set_follow_person")
    async def on_set_follow_person(sid, data):
        """Payload: { person_id: str | null }

        Follow a specific enrolled person, or null to release and let the
        tracker choose automatically again.

        Applied on the next face check, not immediately: the person has to be
        identified in frame before there is a body track to follow.
        """
        if not await require_session_fly(sid, "set_follow_person", data): return
        session = session_manager.get_by_socket(sid)
        if not session or not vision_pool:
            return
        analyzer = vision_pool.get_for_session(session.session_id)
        from app.vision.modules.person_tracker import PersonTracker
        if not isinstance(analyzer, PersonTracker):
            return
        person_id = data.get("person_id") or None
        analyzer.request_follow(session.session_id, person_id)
        await sio.emit("follow_person_set", {"person_id": person_id}, to=sid)

    @sio.on("clear_reference")
    async def on_clear_reference(sid):
        """Clear the stored face embedding and reset tracking for person-tracking mode."""
        if not await require_session_fly(sid, "clear_reference", None): return
        session = session_manager.get_by_socket(sid)
        if not session or not vision_pool:
            return
        analyzer = vision_pool.get_for_session(session.session_id)
        from app.vision.modules.person_tracker import PersonTracker
        if isinstance(analyzer, PersonTracker):
            analyzer.clear_reference(session.session_id)
        await sio.emit("reference_cleared", {}, to=sid)

    @sio.on("fetch_params")
    async def on_fetch_params(sid):
        """Download all parameters from the connected flight controller.
        Emits params_result with {ok: None, loading: True} immediately,
        then {ok: True, params: {...}, count: N} when done,
        or {ok: False, error: str} on failure.
        """
        if not await require_session_view(sid, "fetch_params"): return
        session = session_manager.get_by_socket(sid)
        if not session:
            return
        tel = session_manager.get_telemetry(session.session_id)
        if not tel or not tel.is_connected:
            await sio.emit(
                "params_result",
                {"ok": False, "error": "Drone not connected - connect via the Connection section first"},
                to=sid,
            )
            return

        logger.info(f"Session {session.session_id[:8]}: downloading all parameters…")
        await sio.emit("params_result", {"ok": None, "loading": True}, to=sid)

        params = await tel.get_all_params()
        if params:
            await sio.emit(
                "params_result",
                {"ok": True, "params": params, "count": len(params)},
                to=sid,
            )
            logger.info(f"Session {session.session_id[:8]}: sent {len(params)} parameters")
        else:
            await sio.emit(
                "params_result",
                {"ok": False, "error": "Parameter download failed - check drone connection and try again"},
                to=sid,
            )

    @sio.on("get_param")
    async def on_get_param(sid, data):
        """Read a single parameter. Payload: {key, param_type?}.
        Emits param_get_ack: {key, ok, value}. One read, not the 30 s
        everything-download fetch_params runs - the sensors page asks for
        two mount rotations and must not pay that price."""
        if not await require_session_view(sid, "get_param"): return
        session = session_manager.get_by_socket(sid)
        if not session:
            return
        tel = session_manager.get_telemetry(session.session_id)
        key = data.get("key", "")
        if not tel or not tel.is_connected:
            await sio.emit("param_get_ack", {"key": key, "ok": False, "value": None}, to=sid)
            return
        value = await tel.get_param(key, data.get("param_type", "int"))
        await sio.emit(
            "param_get_ack",
            {"key": key, "ok": value is not None, "value": value},
            to=sid,
        )

    @sio.on("vehicle_info")
    async def on_vehicle_info(sid, data=None):
        """What the connected flight controller says about itself (Config >
        Vehicle and Connection): firmware, board, hardware UID, flight stack,
        system ids and the link's last-message age. Emits vehicle_info_result.
        A read: nothing is sent to the aircraft but the AUTOPILOT_VERSION
        request MAVSDK already makes."""
        if not await require_session_view(sid, "vehicle_info"): return
        session = session_manager.get_by_socket(sid)
        if not session:
            return
        tel = session_manager.get_telemetry(session.session_id)
        if not tel or not tel.is_connected:
            await sio.emit("vehicle_info_result", {"ok": False, "error": "No drone connected"}, to=sid)
            return
        await sio.emit("vehicle_info_result", await tel.get_vehicle_info(), to=sid)

    @sio.on("set_param")
    async def on_set_param(sid, data):
        """Write a single parameter to the flight controller.
        Payload: {key: str, value: number, param_type: 'int'|'float'}
        Emits param_set_ack: {key, ok, value, error?}
        """
        if not await require_session_fly(sid, "set_param", data): return
        session = session_manager.get_by_socket(sid)
        if not session:
            return
        tel = session_manager.get_telemetry(session.session_id)
        key = data.get("key", "")
        value = data.get("value", 0)
        param_type = data.get("param_type", "float")

        if not tel or not tel.is_connected:
            await sio.emit(
                "param_set_ack",
                {"key": key, "ok": False, "error": "Drone not connected"},
                to=sid,
            )
            return

        ok = await tel.set_param(key, float(value), param_type)
        if ok:
            # The pre-arm failsafe check caches these for 2 minutes; a value
            # just changed on Config > Safety must count on the next arm.
            from app.telemetry import failsafe_check as _fs
            if key in _fs.PARAMS:
                _fs.forget(tel)
        await sio.emit(
            "param_set_ack",
            {
                "key": key,
                "ok": ok,
                "value": value,
                "error": None if ok else f"Failed to set {key} - check connection and try again",
            },
            to=sid,
        )

    @sio.on("set_tracking")
    async def on_set_tracking(sid, data):
        if not await require_session_fly(sid, "set_tracking", data): return
        logger.info(f"🎯 SET_TRACKING received: active={data.get('active')} sid={sid[:8]}")
        session = session_manager.get_by_socket(sid)
        if not session:
            return
        active = data.get("active", False)

        tel = session_manager.get_telemetry(session.session_id)

        # Offboard FIRST, tracker second (the order set_vehicle_tracking
        # already uses): if the aircraft refuses Offboard the tracker must
        # not be left computing setpoints with the panel saying "following".
        if tel and tel.is_connected:
            if active:
                ok = await tel.start_offboard()
                if not ok:
                    await sio.emit(
                        "error",
                        {"msg": "Failed to start Offboard mode - is drone armed and airborne?"},
                        to=sid
                    )
                    await sio.emit("tracking_status", {"active": False}, to=sid)
                    return
            else:
                await tel.stop_offboard()

        if vision_pool:
            analyzer = vision_pool.get_for_session(session.session_id)
            # The shared list, not a hand-written tuple. TrafficManager was
            # missing here, and the effect was the reported one: in traffic
            # mode a locked PERSON arms through this event (FollowControls
            # picks the event by subject kind), so Offboard started on the
            # aircraft while the analyzer never learned it was tracking and
            # emitted no commands. Clicking a person then "did nothing".
            if isinstance(analyzer, _pursuit_analyzers()):
                analyzer.set_tracking(session.session_id, active)

        await sio.emit("tracking_status", {"active": active}, to=sid)
    # The connect and release flows, for the cloud simulator's events
    # (app/events/cloud_sim_events.py), which open and drop the session's
    # link to a server-launched sim the same way.
    return SimpleNamespace(connect=_connect_telemetry, release=_release_link)
