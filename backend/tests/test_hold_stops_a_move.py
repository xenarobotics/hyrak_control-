"""Hold in the middle of a move. PX4 flies a reposition in Hold mode, so
asking for Hold again changes nothing; only a reposition with every
coordinate empty stops it."""
import asyncio
import json
from types import SimpleNamespace

import pytest

from app.telemetry.manager import TelemetryManager


class Direct:
    def __init__(self, results):
        self.results, self.sent, self.acks = list(results), [], asyncio.Queue()

    async def send_message(self, msg):
        self.sent.append(json.loads(msg.fields_json))
        r = self.results.pop(0) if self.results else None
        if r is not None:
            await self.acks.put(SimpleNamespace(fields_json=json.dumps(
                {"command": 192, "result": r, "target_system": 245})))

    async def message(self, _name):
        while True:
            yield await self.acks.get()


def flying(results, in_air=True):
    t = TelemetryManager(sysid=245)
    t._REPOSITION_REFUSAL_WAIT_S = 0.0
    calls = []

    async def hold():
        calls.append("hold")
    t._drone = SimpleNamespace(action=SimpleNamespace(hold=hold), mavlink_direct=Direct(results))
    t._snapshot.flight_mode.mode = "HOLD"            # what a move reports
    t._snapshot.flight_mode.is_in_air = in_air
    return t, calls


@pytest.mark.asyncio
async def test_hold_stops_a_move_with_empty_coordinates():
    t, calls = flying([0])
    assert await t.set_flight_mode("HOLD") is True
    assert calls == ["hold"]
    (f,) = t._drone.mavlink_direct.sent
    assert (f["command"], f["param1"], f["param2"]) == (192, -1.0, 1.0)
    # null is what reaches PX4 as NaN; a number would be a place to fly to
    assert [f[f"param{i}"] for i in range(4, 8)] == [None] * 4


@pytest.mark.asyncio
async def test_an_unanswered_stop_is_sent_again():
    t, _ = flying([None, 0])
    assert await t.set_flight_mode("HOLD") is True
    assert len(t._drone.mavlink_direct.sent) == 2


@pytest.mark.asyncio
async def test_hold_never_claims_a_stop_the_drone_did_not_confirm():
    t, _ = flying([2, 2])
    assert await t.set_flight_mode("HOLD") is False
    assert "did not confirm" in t.last_action_error


@pytest.mark.asyncio
async def test_on_the_ground_nothing_is_repositioned():
    t, calls = flying([], in_air=False)
    assert await t.set_flight_mode("HOLD") is True
    assert calls == ["hold"] and t._drone.mavlink_direct.sent == []


@pytest.mark.asyncio
async def test_a_land_during_the_wait_is_not_undone_by_the_retry():
    t, _ = flying([None, 0])                          # the first stop is never answered
    task = asyncio.create_task(t.set_flight_mode("HOLD"))
    await asyncio.sleep(0.3)
    t._mode_command_no += 1                           # what any newer command does
    assert await task is False
    assert len(t._drone.mavlink_direct.sent) == 1
    assert "newer command" in t.last_action_error


@pytest.mark.asyncio
async def test_a_mode_the_pilot_chose_is_not_overridden_by_the_retry():
    t, _ = flying([None, 0])
    task = asyncio.create_task(t.set_flight_mode("HOLD"))
    await asyncio.sleep(0.3)
    t._snapshot.flight_mode.mode = "POSITION"
    assert await task is False
    assert len(t._drone.mavlink_direct.sent) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("action, data", [("hold", {}), ("set_mode", {"mode": "hold"}), ("set_mode", {})])
async def test_hold_does_not_cancel_a_red_zone_pushback(action, data):
    from app.events.telemetry_events import run_guarded_action
    t, calls = flying([0])
    s = SimpleNamespace(session_id="s-1", zone_lock=True, drone=None)
    res = await run_guarded_action(None, s, t, action, data, None)
    assert res["ok"] is False and "no-fly" in res["error"]
    assert calls == [] and t._drone.mavlink_direct.sent == []
