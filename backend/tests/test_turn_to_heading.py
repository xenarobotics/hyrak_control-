"""Turning in place: a reposition to where the drone is, with only the yaw changed."""
from types import SimpleNamespace

import pytest

from app.telemetry.manager import TelemetryManager


@pytest.mark.asyncio
async def test_turn_keeps_position_and_altitude(monkeypatch):
    sent = []

    async def goto(*a):
        sent.append(a)

    async def accepted(self, since, words=()):
        return None
    monkeypatch.setattr(TelemetryManager, "_reposition_refusal", accepted)
    t = TelemetryManager()
    t._drone = SimpleNamespace(action=SimpleNamespace(goto_location=goto))
    assert await t.turn_to_heading(90) is False and not sent        # no position yet
    p = t._snapshot.position
    p.latitude_deg, p.longitude_deg, p.absolute_altitude_m = 17.5, 78.1, 600.0
    assert await t.turn_to_heading(-45) is True
    assert sent == [(17.5, 78.1, 600.0, 315.0)]
