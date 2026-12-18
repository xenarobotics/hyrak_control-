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
