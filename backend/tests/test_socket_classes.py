"""
Every socket handler is classified, and its guard matches its class
(docs/ACCESS_MODEL.md 8a, app/auth/socket_classes.py).

Builds the real server (create_app, no startup, no network) and walks the
handlers socketio actually registered, so an event added anywhere - a new
module, a new namespace - fails here until it is put in the table. The
guard check reads each handler's source: a SESSION_VIEW handler must call
require_session_view, a SESSION_COMMAND handler require_session_fly, a
STAFF handler one of the compatibility-rank guards.
"""
import inspect

import pytest

from app.auth import socket_classes as classes

STAFF_GUARDS = ("require_operator(", "require_admin(", "require_staff(")

# Staff handlers whose check is not a socket_guard call, and why.
STAFF_EXCEPTIONS = {
    # The ground-station relay agent's namespace: connect demands an
    # operator token, every other event only listens to that one socket.
    ("/gs-relay", "connect"): 'has_role("operator")',
    ("/gs-relay", "disconnect"): "gs_relay.get_active()",
    ("/gs-relay", "gs_relay_video"): "gs_relay.get_active()",
    ("/gs-relay", "gs_relay_mavlink_down"): "gs_relay.get_active()",
}


@pytest.fixture(scope="module")
def handlers():
    from app.events import admin_events
    from app.server import create_app
    create_app()
    sio = admin_events._sio
    return {ns: dict(h) for ns, h in sio.handlers.items()}


def test_every_registered_handler_is_classified(handlers):
    missing = [(ns, ev) for ns, evs in handlers.items() for ev in evs
               if classes.classify(ev, ns) is None]
    assert not missing, f"unclassified socket events (add them to app/auth/socket_classes.py): {missing}"


def test_table_has_no_stale_entries(handlers):
    stale = [ev for ev in classes.EVENTS if ev not in handlers.get("/", {})]
    for ns, evs in classes.NAMESPACES.items():
        stale += [f"{ns}:{ev}" for ev in evs if ev not in handlers.get(ns, {})]
    assert not stale, f"classified events with no handler: {stale}"


def test_each_handler_uses_the_guard_of_its_class(handlers):
    wrong = []
    for ns, evs in handlers.items():
        for ev, fn in evs.items():
            cls = classes.classify(ev, ns)
            src = inspect.getsource(fn)
            if cls == classes.LIFECYCLE:
                continue
            if cls == classes.SESSION_VIEW:
                ok = f'require_session_view(sid, "{ev}"' in src
            elif cls == classes.SESSION_COMMAND:
                ok = f'require_session_fly(sid, "{ev}"' in src
            else:
                marker = STAFF_EXCEPTIONS.get((ns, ev))
                ok = (marker in src) if marker else any(g in src for g in STAFF_GUARDS)
                # A staff handler must never be reachable through a session guard.
                ok = ok and "require_session_" not in src
            if not ok:
                wrong.append((ns, ev, cls))
    assert not wrong, f"handlers whose guard does not match their class: {wrong}"


def test_drone_events_and_safety_names():
    assert classes.DRONE_EVENTS <= {e for e, c in classes.EVENTS.items() if c == classes.SESSION_COMMAND}
    # The safety names are real drone_action names.
    from app.events import telemetry_events
    src = inspect.getsource(telemetry_events._execute_drone_action)
    for action in classes.SAFETY_ACTIONS:
        assert f'action == "{action}"' in src
    assert classes.is_safety_action({"action": "land"})
    assert classes.is_safety_action({"action": "set_mode", "mode": "return"})
    assert not classes.is_safety_action({"action": "set_mode", "mode": "OFFBOARD"})
    assert not classes.is_safety_action({"action": "arm"})
    assert not classes.is_safety_action(None)


def test_server_video_sources_match_signaling():
    """The server-sourced video sources are exactly signaling's
    server-sourced list (the two must not drift)."""
    from app.webrtc import signaling
    src = inspect.getsource(signaling)
    for s in classes.SERVER_VIDEO_SOURCES:
        assert f'"{s}"' in src
    assert "camera" not in classes.SERVER_VIDEO_SOURCES


def test_relay_sources_are_open_to_customers_and_the_rest_are_not():
    """SRT pushed to the session's own listener is how a customer's desktop
    app or ground unit sends radio video. Sources where the server opens
    something itself, or takes a shared ingest port, stay staff only."""
    from app.webrtc import signaling
    assert classes.RELAY_VIDEO_SOURCES < classes.SERVER_VIDEO_SOURCES
    assert set(signaling._RELAY_SOURCES) == set(classes.RELAY_VIDEO_SOURCES)
    assert classes.CUSTOMER_BLOCKED_VIDEO_SOURCES == {
        "air_unit_udp", "siyi_rtsp", "rtsp_datachannel", "air_unit_datachannel"}
    assert classes.EVENTS["allocate_video_relay"] == classes.SESSION_COMMAND
    assert classes.EVENTS["release_video_relay"] == classes.SESSION_COMMAND
    assert classes.EVENTS["datachannel_video_offer"] == classes.STAFF


def test_frontend_video_source_lists_match_the_server():
    """frontend/src/lib/videoSource.ts spells the same lists out again. When
    they disagree nothing errors: the peer connects and the feed is black
    (a server-sourced value missing from one side), or a customer is offered
    a source the server then refuses."""
    import pathlib
    import re
    ts = (pathlib.Path(__file__).resolve().parents[2]
          / "frontend" / "src" / "lib" / "videoSource.ts").read_text()

    def quoted(block: str) -> set[str]:
        return set(re.findall(r"'([a-z_]+)'", block))

    body = ts[ts.index("export function isServerSourced"):]
    body = re.sub(r"//[^\n]*", "", body[:body.index("\n}\n")])
    assert quoted(body) == set(classes.SERVER_VIDEO_SOURCES)

    staff = ts[ts.index("export const STAFF_ONLY_SOURCES"):]
    staff = staff[staff.index("= [") + 3:]
    staff = re.sub(r"//[^\n]*", "", staff[:staff.index("]")])
    assert quoted(staff) == set(classes.CUSTOMER_BLOCKED_VIDEO_SOURCES)

    all_sources = ts[ts.index("const SOURCES: VideoSource[] = [") + len("const SOURCES: VideoSource[] = ["):]
    all_sources = quoted(all_sources[:all_sources.index("]")])
    assert all_sources - {"camera", "rtsp_camera"} == set(classes.SERVER_VIDEO_SOURCES)
    catalogue = set(re.findall(r"value: '([a-z_]+)', label:", ts))
    assert catalogue == all_sources
