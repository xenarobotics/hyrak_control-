"""The handheld's backend and the cloud are two ground stations on one radio:
they must not share a GCS sysid, and each must ignore the other's ACKs."""
import json
from types import SimpleNamespace

from app.telemetry import mav_command
from app.telemetry.manager import TelemetryManager


def test_cloud_is_245_edge_is_246_fleet_passes_its_own(monkeypatch):
    monkeypatch.delenv("HYRAK_PROFILE", raising=False)
    assert TelemetryManager()._sysid == 245
    monkeypatch.setenv("HYRAK_PROFILE", "edge")
    assert TelemetryManager()._sysid == 246
    assert TelemetryManager(sysid=203)._sysid == 203


def _ack(command, target, result=0):
    return SimpleNamespace(fields_json=json.dumps(
        {"command": command, "result": result, "target_system": target}))


def test_an_ack_for_the_other_ground_station_is_not_ours():
    assert mav_command._ack_of(_ack(241, 246), 241, 246) == 0
    assert mav_command._ack_of(_ack(241, 245), 241, 246) is None
    assert mav_command._ack_of(_ack(241, 0), 241, 246) == 0        # unaddressed
    assert mav_command._ack_of(_ack(241, 245), 241) == 0            # no sysid known: as before
