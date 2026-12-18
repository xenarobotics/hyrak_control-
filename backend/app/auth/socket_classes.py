"""
Every socket event, classified (docs/ACCESS_MODEL.md section 8a).

The live app is default-deny for customers: an event is reachable by a
customer session only if it is listed here as SESSION_VIEW or
SESSION_COMMAND, and its handler starts with the matching guard from
app/auth/socket_guard.py. Everything else is STAFF and keeps the
compatibility rank check it had (require_operator / require_admin, or
require_staff for the formerly ungated viewer-level events).

The rule for STAFF: anything that binds a server port, reaches a shared
server resource (the server-side Gazebo link on udp:14600 or any other
server-reachable address, the fleet, mesh units, the ground-station relay,
video relay ports, the camera wall, the RC monitor, the face gallery, the
3D reconstruction engine, global calibration) or touches another session
or drone. A customer reaches their drone only through links their own
device relays into a per-session loopback bridge (connect_browser_serial:
Web Serial, the desktop's SITL relay on its udp:14540, the desktop's
native serial / RF / SIYI relays), and their video only as a WebRTC
track their browser sends.

tests/test_socket_classes.py registers every handler on a real
socketio.AsyncServer and fails when one is missing from this table, so a
new event cannot ship unclassified.
"""
from __future__ import annotations

LIFECYCLE = "lifecycle"              # connect / disconnect, handled in server.py
SESSION_VIEW = "session_view"        # `view` on the session workspace (staff: signed in)
SESSION_COMMAND = "session_command"  # `fly` on the session workspace (staff: operator)
STAFF = "staff"                      # compatibility rank as before = staff only

CUSTOMER_CLASSES = frozenset({SESSION_VIEW, SESSION_COMMAND})

# Default namespace.
EVENTS: dict[str, str] = {
    "connect": LIFECYCLE,
    "disconnect": LIFECYCLE,

    # ── the session's own video (WebRTC track from the client) ──────────
    "offer": SESSION_VIEW,            # server-sourced videoSource values are staff-only
    "ice_candidate": SESSION_VIEW,
    "stop_stream": SESSION_VIEW,

    # ── the session's own telemetry link ────────────────────────────────
    "connect_browser_serial": SESSION_COMMAND,
    "serial_uplink": SESSION_VIEW,    # bytes into this session's own bridge only
    "disconnect_telemetry": SESSION_VIEW,  # dropping your own link is always allowed
    "fetch_params": SESSION_VIEW,
    "get_param": SESSION_VIEW,
    "param_metadata": SESSION_VIEW,   # PX4's parameter metadata, read-only (config_events.py)
    "config_live": SESSION_VIEW,      # passive read of the session's own link (config_live_events.py)
    "tuning_stream": SESSION_VIEW,    # Config > Tuning chart: setpoint vs response (tuning_events.py)
    "setup_live": SESSION_VIEW,       # Config GPS / traffic / Remote ID live readings, passive (gps_events.py)
    "ntrip_status": SESSION_VIEW,     # this session's own NTRIP client state (gps_events.py)
    "ntrip_stop": SESSION_VIEW,       # stopping your own corrections, like disconnect_telemetry
    "inspector_stream": SESSION_VIEW, # Config > Analyze: MAVLink Inspector (inspector_events.py)
    "vehicle_info": SESSION_VIEW,     # firmware / board / ids of the session's drone

    # ── the session's own cloud simulator (8c, premium) ─────────────────
    # The server picks the ports, launches the process and links the
    # session to it; the client sends at most an airframe and a home.
    "start_cloud_sim": SESSION_COMMAND,   # plus the workspace's cloud_sim feature (staff: always)
    "stop_cloud_sim": SESSION_VIEW,       # stopping your own sim, like disconnect_telemetry
    "cloud_sim_status": SESSION_VIEW,

    # ── commands to the session's drone ─────────────────────────────────
    "drone_action": SESSION_COMMAND,
    "drone_command": SESSION_COMMAND,
    "set_param": SESSION_COMMAND,
    "mavlink_shell": SESSION_COMMAND,  # PX4 console (app/events/shell_events.py)
    # Config > Logs (app/events/config_events.py): the drone's own ULog files.
    "log_list": SESSION_COMMAND,
    "log_download": SESSION_COMMAND,   # disarmed, one at a time, one-time link for the caller
    "log_cancel": SESSION_COMMAND,
    "log_erase": SESSION_COMMAND,      # typed confirmation, disarmed and on the ground
    "ntrip_start": SESSION_COMMAND,    # RTK corrections to the drone; public casters only for customers
    "set_tracking": SESSION_COMMAND,
    "set_vehicle_tracking": SESSION_COMMAND,
    "set_follow_vehicle": SESSION_COMMAND,
    "set_follow_person": SESSION_COMMAND,
    "set_multi_follow": SESSION_COMMAND,
    "select_person": SESSION_COMMAND,
    "set_pd_params": SESSION_COMMAND,
    "set_altitude_mode": SESSION_COMMAND,
    "set_altitude_nudge": SESSION_COMMAND,
    "set_tracking_params": SESSION_COMMAND,
    "upload_mission": SESSION_COMMAND,  # phase 2b: customers fly their own plans

    # ── the session's AI pipeline ───────────────────────────────────────
    "set_analysis_mode": SESSION_COMMAND,  # minus CUSTOMER_BLOCKED_MODES
    "set_profile_override": SESSION_COMMAND,
    "set_zone_names": SESSION_COMMAND,
    "set_enhance_params": SESSION_COMMAND,
    "clear_reference": SESSION_COMMAND,

    # ── detections on the map (app/mapdetect) ───────────────────────────
    "set_map_camera": SESSION_VIEW,       # this session's own projection only
    "set_map_recording": SESSION_COMMAND,  # writes history: fly on the workspace

    # ── custom-model rules (app/models_custom/events.py) ────────────────
    "set_model_control": SESSION_COMMAND,  # "Allow model control": rules may move the drone
    "rule_confirm": SESSION_COMMAND,       # yes / no to a rule's "Ask me first" chip

    # ── attachments fitted to the drone (app/attachments/events.py) ─────
    "attachment_action": SESSION_COMMAND,  # drop, open, light on: the guards are in control.py

    # ── HYRAK Copilot, the voice assistant (app/copilot/events.py) ──────
    # Every one may lead to a plan that moves the drone; the guards are in
    # app/copilot/skills.py and run again when a plan card is accepted.
    "copilot_set": SESSION_COMMAND,
    "copilot_audio": SESSION_COMMAND,
    "copilot_text": SESSION_COMMAND,
    "copilot_confirm": SESSION_COMMAND,
    "copilot_choose": SESSION_COMMAND,
    "copilot_cancel": SESSION_COMMAND,
    "copilot_pilot_position": SESSION_COMMAND,  # follow-me only
    "copilot_sync": SESSION_VIEW,      # the session's own conversation, read only

    # ── video relay (app/webrtc/signaling.py) ───────────────────────────
    # One SRT listener per session, on a port the SERVER picks, admitted by a
    # per-allocation passphrase. Needs the right to fly, so a view-only
    # account cannot bind a port. Customers get SRT only: the tcp and udp
    # relay transports have no admission control (KNOWN_ISSUES 15).
    "allocate_video_relay": SESSION_COMMAND,
    "release_video_relay": SESSION_COMMAND,

    # ── staff only ──────────────────────────────────────────────────────
    "connect_telemetry": STAFF,       # arbitrary address: server Gazebo udp:14600, LAN, anything
    "connect_rf_bridge": STAFF,       # the one shared RF bridge / ground-station relay
    "start_rc_monitor": STAFF,        # binds a server port, one monitor for the whole server
    "set_gallery_mode": STAFF,        # the face gallery is global
    "enrol_person_live": STAFF,       # writes the global face gallery
    "set_crowd_thresholds": STAFF,    # persisted to the server-wide calibration file
    "datachannel_video_offer": STAFF,  # loopback port from a fixed shared pool
    "datachannel_video_stats": STAFF,
    "wall_offer": STAFF,              # mesh unit feeds on server ports
    "wall_ice_candidate": STAFF,
    "wall_close": STAFF,
    "admin_hello": STAFF,             # console observer, scoped to the workspaces it can view
    "watch_session": STAFF,           # another session's telemetry and video (view only)
    "unwatch_session": STAFF,
    "takeover_session": STAFF,        # + sessions.takeover on the target session's workspace
    "release_session": STAFF,
    "request_permit": STAFF,          # swarm / fleet drones; customers use REST /api/permits
    "list_my_permits": STAFF,
    "connect_swarm_relay": STAFF,
    "swarm_relay_uplink": STAFF,
    "scan_swarm_drones": STAFF,
    "set_swarm_mode": STAFF,
    "connect_swarm_drone": STAFF,
    "disconnect_swarm_drone": STAFF,
    "swarm_action": STAFF,
    "swarm_group_action": STAFF,
    "swarm_upload_mission": STAFF,
}

# Server-to-client events with no handler, and who receives them. Not part
# of the completeness test (nothing to guard), listed so a push that would
# leak across workspaces is reviewed like a handler.
PUSHED_EVENTS: dict[str, str] = {
    # docs/custom_models/DESIGN.md section 0: a library model's check moved on.
    # Every live socket of the model's own workspace, nobody else.
    "model_status": "workspace",
    # A custom model's alert rule fired: the one session running it.
    "model_alert": "session",
    # Detections on the map: deltas of the one live session's sightings,
    # to that session's own socket.
    "map_sightings": "session",
    # Custom-model rules (app/models_custom/actions.py): the session's
    # model control state, and what each fired rule did.
    "model_control": "session",
    "rule_event": "session",
    # Attachments (app/attachments/control.py): what a use did, and the
    # last command per attachment, to the session whose drone it is (and
    # the staff session that sent it during a takeover).
    "attachment_result": "session",
    "attachment_state": "session",
    # HYRAK Copilot (app/copilot/service.py): its state, the conversation
    # and plan cards, to the session's own socket.
    "copilot_state": "session",
    "copilot_message": "session",
    "copilot_card_update": "session",
    "copilot_history": "session",     # the answer to copilot_sync
    # Config > Console: PX4 shell output, to the socket that last typed.
    "shell_output": "session",
    # Config > Sensors / Radio: raw readings off the session's own link.
    "config_live_data": "session",
    # Config > Tuning: setpoint vs response rows, to the asking socket.
    "tuning_data": "session",
    "setup_live_data": "session",
    "ntrip_state": "session",
    # Config > Analyze: MAVLink Inspector summaries, to the asking socket.
    "inspector_data": "session",
}

# Other namespaces: the ground-station relay agent (a script, operator token).
NAMESPACES: dict[str, dict[str, str]] = {
    "/gs-relay": {
        "connect": STAFF,
        "disconnect": STAFF,
        "gs_relay_video": STAFF,
        "gs_relay_mavlink_down": STAFF,
    },
}

# SESSION_COMMAND events that act on the vehicle itself (directly, or by
# arming a follow that streams setpoints). These also need drone access:
# `fly` on the drone's own workspace. The rest act on the session's AI
# pipeline only.
DRONE_EVENTS = frozenset({
    "drone_action", "drone_command", "set_param", "mavlink_shell",
    "log_list", "log_download", "log_cancel", "log_erase", "ntrip_start",
    "set_tracking", "set_vehicle_tracking", "set_follow_vehicle", "set_follow_person",
    "set_multi_follow", "select_person", "set_pd_params", "set_altitude_mode",
    "set_altitude_nudge", "set_tracking_params", "upload_mission",
    "set_model_control", "rule_confirm", "attachment_action",
    "copilot_set", "copilot_audio", "copilot_text", "copilot_confirm", "copilot_choose",
    "copilot_cancel", "copilot_pilot_position",
})

# Session commands a staff console socket may route to ANOTHER session's
# drone by naming `target_session` (docs/ACCESS_MODEL.md 8b "Takeover"):
# hold / return / land as quick actions, anything while it holds the
# takeover. Everything else stays bound to the caller's own session.
ROUTABLE_EVENTS = frozenset({"drone_action", "drone_command", "attachment_action"})

# What a session in TAKEOVER may no longer send (socket_guard.takeover_stops):
# every SESSION_COMMAND, safety actions included - staff own the decision
# while they hold control - plus these, which would cut, replace or reprogram
# the link staff now command through. connect_browser_serial is let through
# only while the session has no link at all (relinking a dropped radio gives
# staff their link back).
TAKEOVER_LINK_EVENTS = frozenset({
    "disconnect_telemetry", "connect_browser_serial",
    "connect_telemetry", "connect_rf_bridge", "upload_mission",
})

# drone_action names that are never refused for a session holding the
# drone's link, whoever owns the drone and whatever the session's perms
# became: hold, return-to-launch, land. Blocking one of these on a link the
# pilot physically holds is worse than any ownership rule.
# Not rtl_home: it takes a caller-chosen altitude (goto_home), so it is a
# goto, not a return; `return` is the parameterless RTL.
SAFETY_ACTIONS = frozenset({"hold", "pause_mission", "return", "land"})
# The same, spelled as a set_mode request.
SAFETY_MODES = frozenset({"HOLD", "RETURN", "LAND"})

# Analysis modes a customer session may not select: the 3D reconstruction
# engine is one sidecar process for the whole server.
CUSTOMER_BLOCKED_MODES = frozenset({"3d-reconstruction"})

# WebRTC videoSource values where the browser sends no track: the server
# opens or receives the stream itself. The frontend's isServerSourced() in
# frontend/src/lib/videoSource.ts must list exactly these; a mismatch is a
# silent black feed (tests/test_socket_classes.py checks both).
SERVER_VIDEO_SOURCES = frozenset({
    "air_unit_udp", "siyi_rtsp", "rtsp_relay", "rtsp_datachannel",
    "air_unit_datachannel", "air_unit_srt", "air_unit_gst", "hyrak_receiver",
})

# The server-sourced values that arrive on the session's own relay listener
# (allocate_video_relay): pushed over SRT from the desktop app or a ground
# unit, admitted by passphrase. Open to customers.
RELAY_VIDEO_SOURCES = frozenset({
    "rtsp_relay", "air_unit_srt", "air_unit_gst", "hyrak_receiver",
})

# What a customer session may not offer: the sources where the SERVER opens
# something on its own network (an RTSP URL, a shared UDP feed port) or
# takes a port from a pool shared by every session (the DataChannel ingest).
CUSTOMER_BLOCKED_VIDEO_SOURCES = SERVER_VIDEO_SOURCES - RELAY_VIDEO_SOURCES


def is_safety_action(data) -> bool:
    if not isinstance(data, dict):
        return False
    action = data.get("action")
    if action in SAFETY_ACTIONS:
        return True
    return action == "set_mode" and str(data.get("mode", "")).upper() in SAFETY_MODES


def classify(event: str, namespace: str = "/") -> str | None:
    if namespace == "/":
        return EVENTS.get(event)
    return NAMESPACES.get(namespace, {}).get(event)


def customer_events() -> list[str]:
    return sorted(e for e, c in EVENTS.items() if c in CUSTOMER_CLASSES)
