"""PX4 ACKs a reposition as accepted and only afterwards has the navigator
refuse it with a STATUSTEXT. goto_custom_rtl must report that refusal
instead of success (SITL run 2026-12-18: Copilot said "Moving" past a
100 m geofence while the drone stayed put)."""
import asyncio
import time
from types import SimpleNamespace

from app.telemetry.manager import TelemetryManager


def _tel(status_after_ack=None):
    tel = object.__new__(TelemetryManager)
    tel._status_text = []
    tel.last_action_error = None
    tel._snapshot = SimpleNamespace(
        home_alt=500.0,
        position=SimpleNamespace(absolute_altitude_m=520.0, relative_altitude_m=20.0),
    )

    async def goto_location(*_a):
        if status_after_ack:
            sev, text = status_after_ack
            tel._status_text.append((time.monotonic(), sev, text))

    tel._drone = SimpleNamespace(action=SimpleNamespace(goto_location=goto_location))
    return tel


def _go(tel):
    # The mode-change decorator only records a claim; call the plain function.
    fn = TelemetryManager.goto_custom_rtl
    fn = getattr(fn, "__wrapped__", fn)
    return asyncio.run(fn(tel, 17.59, 78.12, 20.0))


def test_geofence_refusal_after_the_ack_is_a_failure():
    tel = _tel(("CRITICAL", "Reposition is outside geofence"))
    assert _go(tel) is False
    assert "geofence" in tel.last_action_error


def test_no_refusal_is_success():
    tel = _tel()
    assert _go(tel) is True
    assert tel.last_action_error is None


def test_unrelated_warning_is_not_a_refusal():
    tel = _tel(("WARNING", "Low battery"))
    assert _go(tel) is True


def test_old_refusal_before_the_command_does_not_count():
    tel = _tel()
    tel._status_text.append((time.monotonic() - 5, "CRITICAL", "Reposition is outside geofence"))
    assert _go(tel) is True


# The same accepted-then-refused pattern for an altitude change in the air
# and for an orbit (Copilot "climb to 150 m" above the fence's max altitude).

def _airborne(tel):
    tel._snapshot.position = SimpleNamespace(latitude_deg=17.6, longitude_deg=78.1,
                                             absolute_altitude_m=520.0, relative_altitude_m=20.0)
    tel._snapshot.flight_mode = SimpleNamespace(is_in_air=True, is_armed=True)
    tel._snapshot.commanded_altitude_m = None
    tel._snapshot.altitude_warning = None
    tel._start_altitude_verify = lambda *_a: None
    return tel


def _climb(tel, alt=150.0):
    fn = TelemetryManager.goto_altitude
    fn = getattr(fn, "__wrapped__", fn)
    return asyncio.run(fn(tel, alt))


def test_climb_refused_by_the_geofence_is_a_failure():
    tel = _airborne(_tel(("CRITICAL", "Reposition is outside geofence")))
    assert _climb(tel) is False
    assert "geofence" in tel.last_action_error


def test_climb_without_refusal_is_success():
    tel = _airborne(_tel())
    assert _climb(tel, 30.0) is True
    assert tel.last_action_error is None


def test_orbit_refused_after_the_ack_is_a_failure():
    tel = _tel(("CRITICAL", "Orbit is outside geofence"))

    async def do_orbit(*_a):
        tel._status_text.append((time.monotonic(), "CRITICAL", "Orbit is outside geofence"))
    tel._drone = SimpleNamespace(action=SimpleNamespace(do_orbit=do_orbit))
    fn = TelemetryManager.do_orbit
    fn = getattr(fn, "__wrapped__", fn)
    assert asyncio.run(fn(tel, 20.0, 2.0, 17.6, 78.1, 20.0)) is False
    assert "geofence" in tel.last_action_error


def test_a_refused_altitude_leaves_the_old_target_showing():
    tel = _airborne(_tel(("CRITICAL", "Reposition is outside geofence")))
    tel._snapshot.commanded_altitude_m = 20.0
    assert _climb(tel) is False
    assert tel._snapshot.commanded_altitude_m == 20.0


def test_an_accepted_altitude_becomes_the_target():
    tel = _airborne(_tel())
    tel._snapshot.commanded_altitude_m = 20.0
    assert _climb(tel, 40.0) is True
    assert tel._snapshot.commanded_altitude_m == 40.0
