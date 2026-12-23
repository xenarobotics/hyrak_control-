"""
relay_video_source: the free-port probe must see a port another socket
holds (SO_REUSEADDR hid it), and the ingest table is guarded by a lock.
udp_video_source: the SDP temp file is removed once ffmpeg has read it,
whether the open succeeded or not.
"""
import glob
import os
import socket
import tempfile
import threading

import pytest

from app.webrtc import relay_video_source as rvs
from app.webrtc import udp_video_source as uvs


def test_free_port_skips_a_port_someone_else_holds():
    base, limit = 47400, 47410
    holder = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        holder.bind(("0.0.0.0", base))
        assert rvs._free_port(base, limit, "udp") == base + 1
    finally:
        holder.close()


def test_free_port_exhausted():
    holders = []
    base, limit = 47420, 47423
    try:
        for p in range(base, limit):
            s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            s.bind(("0.0.0.0", p))
            holders.append(s)
        with pytest.raises(RuntimeError):
            rvs._free_port(base, limit, "tcp")
    finally:
        for s in holders:
            s.close()


def test_ingest_table_has_a_thread_lock():
    assert isinstance(rvs._ingests_lock, type(threading.Lock()))
    assert rvs.get("no-such-session") is None
    rvs.release("no-such-session")       # no-op, must not raise


def _sdp_files():
    return glob.glob(os.path.join(tempfile.gettempdir(), "hyrak_air_unit_*.sdp"))


def test_sdp_file_removed_after_failed_open(monkeypatch):
    before = set(_sdp_files())

    def boom(path, port, timeout, max_delay_us):
        assert os.path.exists(path), "ffmpeg must still be able to read it during open"
        raise RuntimeError("no stream")

    monkeypatch.setattr(uvs, "_open_player", boom)
    with pytest.raises(RuntimeError):
        uvs.open_air_unit_video(port=5699, timeout=0.1)
    assert set(_sdp_files()) == before


def test_sdp_file_removed_after_successful_open(monkeypatch):
    before = set(_sdp_files())

    class _Player:
        video = object()

    seen = {}

    def ok(path, port, timeout, max_delay_us):
        seen["content"] = open(path).read()
        return _Player()

    monkeypatch.setattr(uvs, "_open_player", ok)
    assert uvs.open_air_unit_video(port=5698, timeout=0.1) is _Player.video
    assert "m=video 5698 RTP/AVP 96" in seen["content"]
    assert set(_sdp_files()) == before


def test_sdp_carries_parameter_sets():
    path = uvs._sdp_file(5600, {33: b"\x00\x00\x00\x01\x42\x01", 34: b"\x00\x00\x01\x44\x01"})
    try:
        text = open(path).read()
        assert "sprop-sps=QgE=" in text and "sprop-pps=RAE=" in text
    finally:
        uvs._remove_sdp(path)
    assert not os.path.exists(path)


# --------------------------------------------------------------------------- #
# The ingest lock guards the dict only: ffmpeg spawn and teardown run outside  #
# it, so a slow allocate never stalls get() on the event loop.                 #
# --------------------------------------------------------------------------- #

class _FakeIngest:
    """Stands in for RelayIngest: records whether the module lock was held
    while the blocking calls ran, and can hold start() open on demand."""
    gate = None            # threading.Event: start() waits on it when set
    started_locked = []
    closed_locked = []

    def __init__(self, session_id, transport="srt", latency_ms=0, owner=None):
        self.session_id, self.transport, self.owner = session_id, transport, owner
        self.public_port = 3478
        self.proc = None
        self.closed = False

    def start(self):
        _FakeIngest.started_locked.append(rvs._ingests_lock.locked())
        if _FakeIngest.gate is not None:
            _FakeIngest.gate.wait(5.0)
        self.proc = type("P", (), {"poll": staticmethod(lambda: None)})()

    def close(self):
        _FakeIngest.closed_locked.append(rvs._ingests_lock.locked())
        self.closed = True
        self.proc = type("P", (), {"poll": staticmethod(lambda: 0)})()


@pytest.fixture
def fake_ingests(monkeypatch):
    monkeypatch.setattr(rvs, "RelayIngest", _FakeIngest)
    monkeypatch.setattr(rvs, "_ingests", {})
    _FakeIngest.gate = None
    _FakeIngest.started_locked.clear()
    _FakeIngest.closed_locked.clear()
    yield


def test_allocate_blocks_outside_the_lock_and_get_never_waits(fake_ingests):
    _FakeIngest.gate = threading.Event()
    worker = threading.Thread(target=rvs.allocate, args=("slow-session",), daemon=True)
    worker.start()
    # allocate is now parked inside start(); the lock must be free.
    for _ in range(50):
        if _FakeIngest.started_locked:
            break
        threading.Event().wait(0.01)
    assert _FakeIngest.started_locked == [False]
    assert rvs._ingests_lock.acquire(timeout=0.2), "lock held across ffmpeg spawn"
    rvs._ingests_lock.release()
    assert rvs.get("other-session") is None          # does not block
    _FakeIngest.gate.set()
    worker.join(2.0)
    assert rvs.get("slow-session") is not None


def test_dead_ingest_is_closed_outside_the_lock_and_replaced(fake_ingests):
    first = rvs.allocate("s1", transport="srt")
    first.close()                                    # ffmpeg died
    _FakeIngest.closed_locked.clear()
    second = rvs.allocate("s1", transport="srt")
    assert second is not first and rvs.get("s1") is second
    assert _FakeIngest.closed_locked == [False]
    assert rvs.allocate("s1", transport="srt") is second, "live ingest is reused"
    rvs.release("s1")
    assert rvs.get("s1") is None and second.closed


def test_concurrent_allocates_for_one_session_keep_a_single_ingest(fake_ingests):
    _FakeIngest.gate = threading.Event()
    results = []
    threads = [threading.Thread(target=lambda: results.append(rvs.allocate("race")), daemon=True)
               for _ in range(2)]
    for t in threads:
        t.start()
    threading.Event().wait(0.05)
    _FakeIngest.gate.set()
    for t in threads:
        t.join(2.0)
    assert len(results) == 2 and results[0] is results[1]
    assert rvs.get("race") is results[0] and not results[0].closed
    assert len(rvs._ingests) == 1


def test_free_port_never_hands_one_port_to_two_callers():
    """Nothing binds the loopback port between allocation and the consumer
    opening it, so the bind probe alone gave two sessions the same port and
    one could read the other's video. A handed-out port is reserved until
    it is released."""
    base, limit = 45310, 45314
    got = [rvs._free_port(base, limit, "udp") for _ in range(4)]
    try:
        assert sorted(got) == [base, base + 1, base + 2, base + 3]
        with pytest.raises(RuntimeError):
            rvs._free_port(base, limit, "udp")
        rvs._release_port("udp", base + 2)
        assert rvs._free_port(base, limit, "udp") == base + 2
    finally:
        for p in range(base, limit):
            rvs._release_port("udp", p)


def test_ingest_ports_are_distinct_and_returned_on_close(monkeypatch):
    monkeypatch.setattr(rvs, "_PUBLIC_PORT_BASE", 45320)
    monkeypatch.setattr(rvs, "_PUBLIC_PORT_LIMIT", 45324)
    monkeypatch.setattr(rvs, "_LOOPBACK_PORT_BASE", 45330)
    monkeypatch.setattr(rvs, "_LOOPBACK_PORT_LIMIT", 45334)
    a = rvs.RelayIngest("session-a", owner="ws-1")
    b = rvs.RelayIngest("session-b", owner="ws-2")
    try:
        assert a.loopback_port != b.loopback_port
        assert a.public_port != b.public_port
        assert a.token != b.token
    finally:
        a.close()
        b.close()
    c = rvs.RelayIngest("session-c")
    try:
        assert (c.public_port, c.loopback_port) == (45320, 45330)
    finally:
        c.close()


def test_owner_limit_counts_dead_and_pending_listeners(monkeypatch):
    """A customer workspace holds at most `owner_limit` listeners. A dead
    one still counts (it holds its ports), a claim is made under the same
    lock as the check, and a failed start gives the claim back."""
    monkeypatch.setattr(rvs, "RelayIngest", _FakeIngest)
    monkeypatch.setattr(rvs, "_ingests", {})
    monkeypatch.setattr(rvs, "_pending", {})
    _FakeIngest.gate = None
    rvs.allocate("s1", owner="ws", owner_limit=2)
    rvs.allocate("s2", owner="ws", owner_limit=2)
    assert rvs.count_for_owner("ws") == 2          # the fakes are "dead": still counted
    with pytest.raises(rvs.RelayLimitError):
        rvs.allocate("s3", owner="ws", owner_limit=2)
    rvs.allocate("s1", owner="ws", owner_limit=2)   # the session's own slot is free to redo
    rvs.allocate("other", owner="ws2", owner_limit=2)   # another workspace is unaffected
    rvs.allocate("staff", owner=None, owner_limit=2)    # staff are not limited
    assert rvs._pending == {}
    rvs.release("s2")
    rvs.allocate("s3", owner="ws", owner_limit=2)
    assert rvs.count_for_owner("ws") == 2

    class _Boom(_FakeIngest):
        def start(self):
            raise RuntimeError("ffmpeg missing")
    monkeypatch.setattr(rvs, "RelayIngest", _Boom)
    rvs.release("s3")
    with pytest.raises(RuntimeError):
        rvs.allocate("s4", owner="ws", owner_limit=2)
    assert rvs._pending == {} and rvs.count_for_owner("ws") == 1


def test_a_wait_on_a_closed_ingest_ends_at_once(monkeypatch):
    """A reconnect closes the first listener and opens a second. The first
    one's wait must end then, not run on to 25 s and fail: that failure took
    the second, working video down with it (handheld, 23 Dec)."""
    import threading
    import time as _time
    monkeypatch.setattr(rvs, "_PUBLIC_PORT_BASE", 45340)
    monkeypatch.setattr(rvs, "_PUBLIC_PORT_LIMIT", 45344)
    monkeypatch.setattr(rvs, "_LOOPBACK_PORT_BASE", 45350)
    monkeypatch.setattr(rvs, "_LOOPBACK_PORT_LIMIT", 45354)

    def silent(*a, **k):
        raise OSError("Immediate exit requested")
    monkeypatch.setattr(rvs, "MediaPlayer", silent)
    ing = rvs.RelayIngest("session-r")
    threading.Timer(0.3, ing.close).start()
    t0 = _time.monotonic()
    with pytest.raises(rvs.IngestClosed):
        ing.open_track(timeout=25.0)
    assert _time.monotonic() - t0 < 2.0
