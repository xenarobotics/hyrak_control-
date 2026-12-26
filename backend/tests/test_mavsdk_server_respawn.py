"""A mavsdk_server that exits under a running session is replaced on the
same address, and the streams start again (26 Dec: a ground unit's server
died with its radio service and Level Horizon failed with UNAVAILABLE)."""
import asyncio
import logging
from types import SimpleNamespace

import pytest

from app.telemetry.manager import TelemetryManager


class _Proc:
    def __init__(self, code=None):
        self.code = code

    def poll(self):
        return self.code


def _manager(monkeypatch, connect_results):
    m = TelemetryManager(on_update=lambda d: None)
    m._address = "udpin://127.0.0.1:56156"
    m._SERVER_WATCH_S = 0.01
    m._HANDOFF_GRACE_S = 0.01
    m._RESPAWN_RETRY_S = 0.01
    calls = {"connect": [], "start": 0, "killed": []}

    async def connect(address, kill_stale=True, quiet=False):
        calls["connect"].append((address, kill_stale))
        ok = connect_results.pop(0)
        m._grpc_port = 40000 + len(calls["connect"])
        if ok:
            m._drone = SimpleNamespace(_server_process=_Proc())
            m._connected = True
        return ok

    async def start():
        calls["start"] += 1
        m._running = True

    monkeypatch.setattr(m, "connect", connect)
    monkeypatch.setattr(m, "start", start)
    monkeypatch.setattr(m, "_kill_mavsdk_by_pattern", lambda p: calls["killed"].append(p))
    monkeypatch.setattr(m, "mavsdk_server_running", lambda endpoint: False)
    m._hardware_uid = "UID-A"
    calls["uid_seen_connected"] = []

    async def uid(drone=None):
        # The link must not be usable while its identity is checked.
        calls["uid_seen_connected"].append((m._connected, m._drone is not None, drone is not None))
        return "UID-A"
    monkeypatch.setattr(m, "get_hardware_uid", uid)
    return m, calls


@pytest.mark.asyncio
async def test_dead_server_is_replaced_on_the_same_address(monkeypatch, caplog):
    m, calls = _manager(monkeypatch, [True])
    proc = _Proc()
    m._drone = SimpleNamespace(_server_process=proc)
    m._running = m._connected = True
    watch = asyncio.create_task(m._server_watch())
    await asyncio.sleep(0.05)
    assert calls["connect"] == []                   # alive: nothing happens
    proc.code = -9                                  # the server dies
    await asyncio.wait_for(watch, 1)
    await asyncio.wait_for(m._respawn_task, 1)
    assert calls["connect"] == [("udpin://127.0.0.1:56156", False)]
    assert calls["start"] == 1 and m._running and m._connected
    assert calls["uid_seen_connected"] == [(False, False, True)]
    assert any("exited (code -9)" in r.message for r in caplog.records)


@pytest.mark.asyncio
async def test_respawn_retries_until_it_connects(monkeypatch):
    m, calls = _manager(monkeypatch, [False, False, True])
    m._running = True
    await asyncio.wait_for(m._respawn_server(), 1)
    assert len(calls["connect"]) == 3 and calls["start"] == 1
    assert calls["killed"] == ["mavsdk_server -p 40001 ", "mavsdk_server -p 40002 "]


@pytest.mark.asyncio
async def test_stop_cancels_a_pending_respawn(monkeypatch):
    m, calls = _manager(monkeypatch, [False] * 1000)
    m._RESPAWN_RETRY_S = m._RESPAWN_RETRY_MAX_S = 0.05
    m._respawn_task = asyncio.create_task(m._respawn_server())
    await asyncio.sleep(0.02)
    await m.stop(kill_stale=False)
    assert m._respawn_task is None and m._drone is None and not m._running
    n = len(calls["connect"])
    await asyncio.sleep(0.15)
    assert len(calls["connect"]) == n               # no further attempts


def test_no_exit_code_without_a_server_process():
    m = TelemetryManager(on_update=lambda d: None)
    assert m._server_exit_code() is None
    m._drone = SimpleNamespace()                    # attached to an external server
    assert m._server_exit_code() is None


@pytest.mark.asyncio
async def test_a_server_killed_by_a_takeover_is_not_replaced(monkeypatch, caplog):
    caplog.set_level(logging.INFO)
    m, calls = _manager(monkeypatch, [True])
    seen = []
    monkeypatch.setattr(m, "mavsdk_server_running", lambda endpoint: seen.append(endpoint) or True)
    m._drone = SimpleNamespace(_server_process=_Proc(-15))
    m._running = m._connected = True
    await asyncio.wait_for(m._server_watch(), 1)
    assert calls["connect"] == []
    await asyncio.wait_for(m._respawn_task, 1)                # stands down
    assert not m._running and not m._connected and m._snapshot.link_ok is False
    assert m._drone is None
    assert seen == ["127.0.0.1:56156"]
    assert any("not replacing it" in r.message for r in caplog.records)


@pytest.mark.asyncio
async def test_stale_stick_input_and_sysid_are_dropped(monkeypatch):
    from app.telemetry.manager import DroneCommand
    m, calls = _manager(monkeypatch, [True])
    m._target_sysid, m._target_sysid_learned = 7, True
    await m.send_command(DroneCommand())
    assert m._command_queue.qsize() == 1
    await asyncio.wait_for(m._respawn_server(), 1)
    assert m._command_queue.empty()
    assert (m._target_sysid, m._target_sysid_learned) == (1, False)


@pytest.mark.asyncio
async def test_resumes_only_on_the_same_aircraft(monkeypatch):
    m, calls = _manager(monkeypatch, [True])
    m._hardware_uid = "UID-A"

    async def uid(drone=None):
        return "UID-B"                                      # a different drone answers
    monkeypatch.setattr(m, "get_hardware_uid", uid)
    m._running = True
    await asyncio.wait_for(m._respawn_server(), 1)
    assert calls["start"] == 0 and not m._running and m._drone is None
    assert calls["killed"] == ["mavsdk_server -p 40001 "]
    assert m._hardware_uid == "UID-A"


@pytest.mark.asyncio
async def test_resumes_on_the_same_aircraft(monkeypatch):
    m, calls = _manager(monkeypatch, [True])
    m._hardware_uid = "UID-A"

    async def uid(drone=None):
        return "UID-A"
    monkeypatch.setattr(m, "get_hardware_uid", uid)
    m._running = True
    await asyncio.wait_for(m._respawn_server(), 1)
    assert calls["start"] == 1 and m._running


@pytest.mark.asyncio
async def test_an_unidentified_aircraft_is_never_resumed(monkeypatch):
    m, calls = _manager(monkeypatch, [True])
    m._hardware_uid = None
    m._running = True
    await asyncio.wait_for(m._respawn_server(), 1)
    assert calls["connect"] == [] and calls["start"] == 0 and not m._running
