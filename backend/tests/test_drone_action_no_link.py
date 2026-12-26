"""A drone_action with no drone linked is always answered with an
action_result, so a page waiting on one (calibration's "Asking the
autopilot...") gets a reason instead of waiting forever (26 Dec, unit)."""
from test_history_scope import staffed
from test_live_scope import connect, live, session  # noqa: F401  (live is a fixture)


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
