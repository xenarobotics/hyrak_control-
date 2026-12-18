"""cv_results over the uplink pc's negotiated "cv" DataChannel (cv_channel.py).

Pins the one-path rule: each payload goes on the channel when it is open and
can carry it, otherwise over Socket.IO - never both, or the browser would
process the same result twice.
"""
import asyncio
import json

import pytest
from aiortc import RTCConfiguration, RTCPeerConnection

from app.webrtc import cv_channel


def _pc():
    # No STUN: gathering would wait on the network; host candidates suffice.
    return RTCPeerConnection(RTCConfiguration(iceServers=[]))


class _Sio:
    def __init__(self):
        self.emits = []

    async def emit(self, event, payload, to=None):
        self.emits.append((event, payload, to))


class _Chan:
    def __init__(self, state="open", buffered=0, fail=False):
        self.readyState = state
        self.bufferedAmount = buffered
        self.fail = fail
        self.sent = []

    def send(self, data):
        if self.fail:
            raise RuntimeError("closed under us")
        self.sent.append(data)


def _frame(**extra):
    return {"mode": "object-detection", "session_id": "s1", "frame_w": 640,
            "frame_h": 480, "pts": 90000, "detections": [], **extra}


async def test_open_channel_carries_the_payload_and_socket_stays_silent():
    sio, ch = _Sio(), _Chan()
    payload = _frame()
    assert await cv_channel.send_cv_results(ch, sio, "sid1", payload) == "channel"
    assert sio.emits == []
    assert len(ch.sent) == 1
    assert json.loads(ch.sent[0]) == payload


@pytest.mark.parametrize("ch", [None, _Chan(state="connecting"), _Chan(state="closed")])
async def test_no_open_channel_falls_back_to_socket(ch):
    sio = _Sio()
    payload = _frame()
    assert await cv_channel.send_cv_results(ch, sio, "sid1", payload) == "socket"
    assert sio.emits == [("cv_results", payload, "sid1")]
    if ch is not None:
        assert ch.sent == []


async def test_oversized_payload_goes_over_socket():
    sio, ch = _Sio(), _Chan()
    payload = _frame(blob="x" * (cv_channel.MAX_CV_MESSAGE_BYTES + 1))
    assert await cv_channel.send_cv_results(ch, sio, "sid1", payload) == "socket"
    assert ch.sent == []
    assert sio.emits == [("cv_results", payload, "sid1")]


async def test_payload_just_under_the_limit_uses_channel():
    ch = _Chan()
    base = len(json.dumps(_frame(blob="")))
    payload = _frame(blob="x" * (cv_channel.MAX_CV_MESSAGE_BYTES - base))
    assert await cv_channel.send_cv_results(ch, _Sio(), "sid1", payload) == "channel"


async def test_backed_up_channel_goes_over_socket():
    sio, ch = _Sio(), _Chan(buffered=cv_channel.MAX_CV_BUFFERED_BYTES + 1)
    assert await cv_channel.send_cv_results(ch, sio, "sid1", _frame()) == "socket"
    assert ch.sent == [] and len(sio.emits) == 1


async def test_one_off_payloads_stay_on_the_reliable_socket():
    # The live-enrolment outcome has no frame_w and must not be dropped.
    sio, ch = _Sio(), _Chan()
    payload = {"mode": "person-tracking", "session_id": "s1",
               "enrolment_result": {"name": "a", "ok": 1, "total": 1, "errors": []}}
    assert await cv_channel.send_cv_results(ch, sio, "sid1", payload) == "socket"
    assert ch.sent == []


async def test_bytes_payload_goes_over_socket():
    # Socket.IO carries bytes as a binary attachment; JSON text cannot.
    sio, ch = _Sio(), _Chan()
    payload = _frame(jpeg=b"\xff\xd8")
    assert await cv_channel.send_cv_results(ch, sio, "sid1", payload) == "socket"
    assert ch.sent == []


async def test_nan_is_sanitised_like_socketio():
    ch = _Chan()
    await cv_channel.send_cv_results(ch, _Sio(), "sid1", _frame(depth=float("nan")))
    assert "NaN" not in ch.sent[0]
    assert json.loads(ch.sent[0])["depth"] is None


async def test_send_failure_falls_back_once():
    sio, ch = _Sio(), _Chan(fail=True)
    payload = _frame()
    assert await cv_channel.send_cv_results(ch, sio, "sid1", payload) == "socket"
    assert sio.emits == [("cv_results", payload, "sid1")]


async def test_old_browser_without_m_application_gets_no_channel():
    browser, server = _pc(), _pc()
    try:
        browser.addTransceiver("video", direction="sendonly")
        await browser.setLocalDescription(await browser.createOffer())
        await server.setRemoteDescription(browser.localDescription)
        assert cv_channel.open_cv_channel(server, "pc_test") is None
        # And the answer still has no data section.
        await server.setLocalDescription(await server.createAnswer())
        assert "m=application" not in server.localDescription.sdp
    finally:
        await browser.close()
        await server.close()


async def test_end_to_end_negotiated_channel_delivers_results(caplog):
    """A real aiortc pc plays the browser: negotiated channel created before
    createOffer, as useWebRTC does. The server side opens its half after
    setRemoteDescription and results arrive as identical JSON."""
    browser, server = _pc(), _pc()
    try:
        bch = browser.createDataChannel("cv", negotiated=True, id=cv_channel.CV_CHANNEL_ID,
                                        ordered=False, maxRetransmits=0)
        got: asyncio.Queue = asyncio.Queue()
        bch.on("message", lambda m: got.put_nowait(m))
        await browser.setLocalDescription(await browser.createOffer())
        assert "m=application" in browser.localDescription.sdp

        await server.setRemoteDescription(browser.localDescription)
        caplog.set_level("INFO", logger="verocore.webrtc.cv_channel")
        sch = cv_channel.open_cv_channel(server, "pc_e2etest")
        assert sch is not None
        await server.setLocalDescription(await server.createAnswer())
        await browser.setRemoteDescription(server.localDescription)

        for _ in range(100):
            if sch.readyState == "open":
                break
            await asyncio.sleep(0.05)
        assert sch.readyState == "open"
        assert "PC pc_e2ete cv channel open" in caplog.text

        sio = _Sio()
        payload = _frame(detections=[{"box": [1, 2, 3, 4], "label": "person", "conf": 0.9}])
        assert await cv_channel.send_cv_results(sch, sio, "sid1", payload) == "channel"
        msg = await asyncio.wait_for(got.get(), 5)
        assert isinstance(msg, str) and json.loads(msg) == payload
        assert sio.emits == []
    finally:
        await browser.close()
        await server.close()
