"""AI results over a WebRTC DataChannel on the camera uplink PeerConnection.

Why: the backend is public through a Cloudflare tunnel, and for a far-away
viewer every Socket.IO message rides that tunnel (measured 450-960 ms, spikes
to 9.7 s, for users in India served from Marseille). The video's own
PeerConnection goes direct or via TURN at ~35 ms, so `cv_results` sent over
Socket.IO made the client-drawn boxes trail the picture by 0.5 s or more.

The channel is pre-negotiated on both sides (label "cv", id CV_CHANNEL_ID,
unordered, maxRetransmits=0): no DCEP handshake, no ondatachannel race, no
renegotiation. The browser creates it before createOffer, so its offer
carries m=application; this side creates its half after setRemoteDescription
has built the SCTP transport. A late result is worthless, hence no
retransmits.

Every message goes on exactly ONE path - the frontend would double-process a
result that arrived on both. Socket.IO stays the fallback for:
- an old browser that never offered the channel (it never opens),
- a channel that is not open yet or has closed,
- payloads that are not per-frame results (e.g. a live-enrolment outcome,
  which is one-off and must not be dropped by an unreliable channel),
- payloads too big for one SCTP message, or that do not serialise as JSON
  (Socket.IO carries bytes as binary attachments; JSON text cannot),
- a backed-up channel, where queueing more would only deliver stale boxes.
"""
from __future__ import annotations

import logging
from typing import Any, Optional

from app.utils import safe_json

logger = logging.getLogger("verocore.webrtc.cv_channel")

CV_CHANNEL_LABEL = "cv"
# Must match CV_CHANNEL_ID in frontend/src/hooks/useWebRTC.ts.
CV_CHANNEL_ID = 3
# aiortc advertises a 64 KiB max-message-size and Chrome accepts 256 KiB, but
# with maxRetransmits=0 one lost fragment loses the whole message, so stay at
# the smaller figure. Bigger results go over Socket.IO.
MAX_CV_MESSAGE_BYTES = 64 * 1024
# Bytes queued in the SCTP send buffer beyond which the channel counts as
# backed up (a few result messages' worth).
MAX_CV_BUFFERED_BYTES = 256 * 1024


def open_cv_channel(pc, pc_id: str):
    """Create this side of the negotiated "cv" channel, or return None when
    the browser's offer had no m=application (an old client): then the
    channel would never open and results stay on Socket.IO.

    Call AFTER pc.setRemoteDescription (which creates the SCTP transport
    from the offer) and before createAnswer."""
    if getattr(pc, "sctp", None) is None:
        return None
    try:
        channel = pc.createDataChannel(
            CV_CHANNEL_LABEL, negotiated=True, id=CV_CHANNEL_ID,
            ordered=False, maxRetransmits=0,
        )
    except Exception as e:
        logger.warning(f"PC {pc_id[:8]} cv channel not created: {e}")
        return None

    @channel.on("open")
    def _on_open():
        logger.info(f"PC {pc_id[:8]} cv channel open")

    return channel


def channel_message(channel, payload: Any) -> Optional[str]:
    """The text to send on `channel` for this payload, or None when it must
    go over Socket.IO instead (see the module docstring for when)."""
    if channel is None or getattr(channel, "readyState", None) != "open":
        return None
    if not isinstance(payload, dict) or "frame_w" not in payload:
        return None
    if getattr(channel, "bufferedAmount", 0) > MAX_CV_BUFFERED_BYTES:
        return None
    try:
        # The same serialiser Socket.IO uses (server.py): NaN/inf -> null.
        text = safe_json.dumps(payload)
    except (TypeError, ValueError):
        return None
    if len(text.encode("utf-8")) > MAX_CV_MESSAGE_BYTES:
        return None
    return text


async def send_cv_results(channel, sio, sid: str, payload: dict) -> str:
    """Send one cv_results payload on the channel if it can carry it, else
    over Socket.IO. Never both. Returns the path used ("channel"/"socket")."""
    text = channel_message(channel, payload)
    if text is not None:
        try:
            channel.send(text)
            return "channel"
        except Exception as e:
            # Closed between the check and the send: this message still has
            # to reach the browser.
            logger.debug(f"cv channel send failed, using socket: {e}")
    await sio.emit("cv_results", payload, to=sid)
    return "socket"
