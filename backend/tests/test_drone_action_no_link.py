"""A drone_action with no drone linked is always answered with an
action_result, so a page waiting on one (calibration's "Asking the
autopilot...") gets a reason instead of waiting forever (26 Dec, unit)."""
from test_history_scope import staffed
from test_live_scope import connect, live, session  # noqa: F401  (live is a fixture)

connect_sock = connect


async def test_calibration_start_without_a_link_gets_a_refusal(live):
    w = await staffed(live)
    await connect(live, "p", w.pat[1])
    s = session(live, "p")
    s.drone = {"id": "d1", "name": "Hawk", "workspace_id": w.iith["id"]}
    s.drone_fly = True
    assert s.session_id not in live.sm._telemetry          # no link
    await live.sio.handlers["/"]["drone_action"]("p", {"action": "start_calibration", "sensor": "level"})
    res = live.rec.of("action_result", "p")[-1]
    assert res["action"] == "start_calibration" and res["ok"] is False
    assert "No drone connected" in res["error"]


async def test_a_second_connect_stops_the_sessions_previous_link(live, monkeypatch):
    """Ground unit, 26 Dec: two Connect presses in one session left the first
    link running beside the second, and every FC line was logged twice."""
    from app.telemetry.manager import TelemetryManager
    stopped = []

    async def connect(self, address="", kill_stale=True, quiet=False):
        self._address = address
        self._connected = True
        return True

    async def start(self):
        self._running = True

    async def stop(self, kill_stale=True):
        stopped.append(self)
        self._running = self._connected = False

    async def no_mission(self):
        return []

    monkeypatch.setattr(TelemetryManager, "connect", connect)
    monkeypatch.setattr(TelemetryManager, "start", start)
    monkeypatch.setattr(TelemetryManager, "stop", stop)
    monkeypatch.setattr(TelemetryManager, "download_mission", no_mission)
    monkeypatch.setattr(TelemetryManager, "get_hardware_uid", lambda self, drone=None: _none())

    w = await staffed(live)
    await connect_sock(live, "f", w.founder[1])
    s = session(live, "f")
    h = live.sio.handlers["/"]["connect_telemetry"]
    await h("f", {"address": "udpin://0.0.0.0:14600"})
    first = live.sm.get_telemetry(s.session_id)
    await h("f", {"address": "udpin://0.0.0.0:14600"})
    second = live.sm.get_telemetry(s.session_id)
    assert first is not None and second is not first
    assert stopped == [first]


async def _none():
    return None
