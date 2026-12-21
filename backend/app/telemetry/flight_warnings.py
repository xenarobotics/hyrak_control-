"""In-flight warnings the autopilot does not put into words itself.

PX4 says "Failsafe activated" and nothing about why, says nothing at all when
the compass or barometer drops out in the air, and does not notice that the
drone is being blown off its hold point. This works those out from telemetry
the link already carries. It only ever produces words: nothing here commands
the aircraft.

What each warning rests on (checked against PX4's source):
- GPS: GPS_RAW_INT losing its 3D fix, or "GNSS data fusion stopped".
- Compass / barometer: PX4 saying "BARO #0 failed: TIMEOUT!", the sensor's
  bit in SYS_STATUS going unhealthy, or ESTIMATOR_STATUS reporting no heading
  / no height source (PX4 sends NaN). The words matter most: a barometer that
  went silent in flight kept a healthy bit and a height from GPS.
  A barometer the estimator ignores while GPS still gives it a height, and
  that PX4 calls healthy, is not visible in anything PX4 streams.
- Pushed off its hold point: POSITION_TARGET_GLOBAL_INT is where PX4 is trying
  to be. A go-to moves that target, whoever sent it, so "getting further from
  an unchanged target in HOLD" is not something the drone was asked to do.
- Wind: WIND_COV. A multirotor only estimates wind with EKF2_DRAG_CTRL on or
  an airspeed sensor fitted; without either PX4 sends none.
"""
from __future__ import annotations

import math
import re
from typing import Optional

SENSOR_MAG = 0x04            # MAV_SYS_STATUS_SENSOR_3D_MAG
SENSOR_BARO = 0x08           # MAV_SYS_STATUS_SENSOR_ABSOLUTE_PRESSURE
EST_POS_HORIZ_ABS = 0x10     # ESTIMATOR_POS_HORIZ_ABS

# In HOLD these circle their target instead of sitting on it.
CIRCLING_TYPES = {1, 19, 20, 21, 22, 23, 24, 25}

REPEAT_S = 60.0              # a warning that comes back is not repeated sooner
DRIFT_REPEAT_S = 30.0
STALE_S = 15.0               # raw reports older than this decide nothing

DRIFT_WARN_M = 10.0          # further out than the closest it got
DRIFT_CLEAR_M = 5.0
DRIFT_SETTLE_S = 6.0         # braking / turning round after a new target
TARGET_MOVED_M = 2.0

WIND_WARN_MS = 10.0
WIND_CLEAR_MS = 8.0
WIND_STALE_S = 60.0          # a slow radio sends WIND_COV every 10 s

FAILSAFE_WAIT_S = 3.0        # for the reason to reach us after the text
FAILSAFE_SHOW_S = 30.0
CAUSE_WINDOW_S = 15.0

_TEXT_CAUSES = (
    (("gnss data fusion stopped", "gps data fusion stopped"), "GPS signal lost"),
    (("jammed", "jamming detected"), "GPS is being jammed"),
    (("spoofed",), "GPS signal is being faked"),
    (("low battery", "critical battery", "emergency battery"), "battery low"),
    (("geofence",), "geofence reached"),
    (("maximum flight time",), "flight time limit reached"),
    (("mission cannot be completed",), "mission cannot be completed"),
)

# "BARO #0 failed:  TIMEOUT!", "MAG #1 fail: STALE!". PX4 never says that it
# came back, so it stands until landing. Said once per sensor type: with a
# spare fitted PX4 has switched to it, and the pilot should land either way.
_SENSOR_FAILED = re.compile(r"\b(baro|mag) #\d+ fail")
_FAILED_BIT = {"baro": SENSOR_BARO, "mag": SENSOR_MAG}
_FAILED_TEXT = {
    SENSOR_BARO: "Barometer failed: the height reading may be wrong. Keep clear of the ground "
                 "and land when you can.",
    SENSOR_MAG: "Compass failed: the drone may turn or fly the wrong way. Land when you can.",
}

_MODE_WORDS = {"HOLD": "It is now holding its position.", "LAND": "It is now landing.",
               "RETURN_TO_LAUNCH": "It is now returning home."}


def _num(v) -> Optional[float]:
    """A finite number, or None. MAVLink NaN arrives as null, "NaN" or nan."""
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def _distance_m(lat1, lng1, lat2, lng2) -> float:
    dn = (lat2 - lat1) * 111_320.0
    de = (lng2 - lng1) * 111_320.0 * math.cos(math.radians(lat1))
    return math.hypot(dn, de)


class _Alarm:
    """On after the condition held `on_after` s, off after it was gone
    `off_after` s. An unknown condition (None) changes nothing."""

    def __init__(self, on_after: float, off_after: float, repeat_s: float = REPEAT_S):
        self.on_after, self.off_after, self.repeat_s = on_after, off_after, repeat_s
        self.active = False
        self._since: Optional[float] = None
        self._said: Optional[float] = None

    def reset(self) -> None:
        self.active = False
        self._since = self._said = None

    def pause(self) -> None:
        self._since = None

    def update(self, cond: Optional[bool], now: float) -> bool:
        """True when the pilot should be told now."""
        if cond is None or cond == self.active:
            self._since = None
            return False
        if self._since is None:
            self._since = now
        if now - self._since < (self.on_after if cond else self.off_after):
            return False
        self.active, self._since = cond, None
        return cond and self._due(now)

    def _due(self, now: float) -> bool:
        if self._said is not None and now - self._said < self.repeat_s:
            return False
        self._said = now
        return True


class FlightWarnings:
    """One per drone link. Feed it what arrives, call update() about twice a
    second, send what it returns. `current` is the line to show right now."""

    def __init__(self):
        self.current: Optional[str] = None
        self._sys: Optional[tuple[float, int, int]] = None      # t, enabled, health
        self._est: Optional[tuple[float, dict]] = None
        self._target: Optional[tuple[float, float, float]] = None  # t, lat, lng
        self._wind: Optional[tuple[float, float]] = None        # t, m/s
        self._had_fix = self._mag_used = self._hgt_used = False
        self._healthy = 0                                       # sensor bits seen healthy
        self._gps = _Alarm(1.5, 3.0)
        self._mag = _Alarm(5.0, 5.0)
        self._baro = _Alarm(5.0, 5.0)
        self._windy = _Alarm(5.0, 10.0, 120.0)
        self._drift = _Alarm(2.0, 3.0, DRIFT_REPEAT_S)
        self._reset_flight()

    def _reset_flight(self) -> None:
        for a in (self._gps, self._mag, self._baro, self._windy, self._drift):
            a.reset()
        self._fusion_stopped: Optional[float] = None
        self._cause: Optional[tuple[float, str]] = None
        self._failsafe_at: Optional[float] = None               # waiting for a reason
        self._failsafe: Optional[tuple[float, str]] = None      # t, reason
        self._failsafe_said: Optional[tuple[float, str]] = None
        self._failed = 0            # sensor bits PX4 said failed
        self._failed_said = 0
        self._rc_seen = False
        self._rc_lost: Optional[float] = None
        self._drift_m = 0.0
        self._reset_hold()

    def _reset_hold(self) -> None:
        self._hold_since: Optional[float] = None
        self._hold_target: Optional[tuple[float, float]] = None
        self._target_since = 0.0
        self._best: Optional[float] = None

    # ── What arrives ──────────────────────────────────────────────────────
    def on_status_text(self, text: str, now: float) -> None:
        low = text.lower()
        if low.startswith("failsafe activated"):
            self._failsafe_at = now
            return
        if "fusion started" in low and ("gnss" in low or "gps" in low):
            self._fusion_stopped = None
            return
        failed = _SENSOR_FAILED.search(low)
        if failed:
            self._failed |= _FAILED_BIT[failed[1]]
            return
        for words, cause in _TEXT_CAUSES:
            if any(w in low for w in words):
                self._cause = (now, cause)
                if "fusion stopped" in low:
                    self._fusion_stopped = now
                return

    def on_message(self, name: str, fields: dict, now: float) -> None:
        if name == "SYS_STATUS":
            en = _num(fields.get("onboard_control_sensors_enabled"))
            ok = _num(fields.get("onboard_control_sensors_health"))
            if en is not None and ok is not None:
                self._sys = (now, int(en), int(ok))
        elif name == "ESTIMATOR_STATUS":
            # A key that is absent says nothing; one that is NaN says "unused".
            if "mag_ratio" in fields and "pos_vert_ratio" in fields:
                self._est = (now, fields)
        elif name == "POSITION_TARGET_GLOBAL_INT":
            lat, lng = _num(fields.get("lat_int")), _num(fields.get("lon_int"))
            if lat is not None and lng is not None and (lat or lng):
                self._target = (now, lat / 1e7, lng / 1e7)
        elif name == "WIND_COV":
            n, e = _num(fields.get("wind_x")), _num(fields.get("wind_y"))
            if n is not None and e is not None:
                self._wind = (now, math.hypot(n, e))

    def wind_stale(self, now: float) -> bool:
        return self._wind is None or now - self._wind[0] > WIND_STALE_S

    # ── What it means ─────────────────────────────────────────────────────
    def update(self, snap, now: float, mav_type: Optional[int] = None) -> list[dict]:
        """Messages to send to the pilot now, most important first."""
        if not snap.link_ok:
            # Silence proves nothing about the aircraft; LINK LOST says so.
            for a in (self._gps, self._mag, self._baro, self._windy, self._drift):
                a.pause()
            self._reset_hold()
            return []

        flying = snap.flight_mode.is_armed and snap.flight_mode.is_in_air
        self._learn(snap, now, flying)
        if not flying:
            self._reset_flight()
            self.current = None
            return []

        out: list[dict] = []
        if self._gps.update(self._gps_lost(snap, now), now):
            out.append(_msg("CRITICAL", "GPS signal lost. The drone cannot hold its position and "
                                        "will drift with the wind. Take control or land."))
        for bit in (SENSOR_BARO, SENSOR_MAG):
            if self._failed & bit & ~self._failed_said:
                self._failed_said |= bit
                out.append(_msg("CRITICAL", _FAILED_TEXT[bit]))
        if self._mag.update(self._sensor_bad(SENSOR_MAG, "mag_ratio", self._mag_used, now), now) \
                and not self._failed & SENSOR_MAG:
            out.append(_msg("CRITICAL", "Compass problem: the drone has stopped trusting its compass. "
                                        "It may turn or fly the wrong way. Land when you can."))
        if self._baro.update(self._sensor_bad(SENSOR_BARO, "pos_vert_ratio", self._hgt_used, now), now) \
                and not self._failed & SENSOR_BARO:
            out.append(_msg("CRITICAL", "Barometer problem: the height reading may be wrong. "
                                        "Keep clear of the ground and land when you can."))
        if self._drift.update(self._drifting(snap, now, mav_type), now) or (
                self._drift.active and self._drift._due(now)):
            out.insert(0, _msg("CRITICAL", f"The drone is being pushed off its hold point: "
                                           f"{self._drift_m:.0f} m away. Strong wind or a fault can do "
                                           f"this. Take control or land."))
        if self._windy.update(self._strong_wind(now), now):
            out.append(_msg("WARNING", f"Strong wind: {self._wind[1]:.0f} m/s. Consider landing."))
        failsafe = self._explain_failsafe(snap, now)
        if failsafe:
            out.insert(0, failsafe)
        self.current = self._line(now)
        return out

    def _learn(self, snap, now: float, flying: bool) -> None:
        """What worked, so that only a LOSS is reported: a drone flown indoors
        without GPS, or set up without a compass, has lost nothing."""
        fix = snap.gps.fix_type >= 3
        self._had_fix = fix or (flying and self._had_fix)
        if self._est and now - self._est[0] <= STALE_S:
            f = self._est[1]
            self._mag_used = _num(f["mag_ratio"]) is not None or (flying and self._mag_used)
            self._hgt_used = _num(f["pos_vert_ratio"]) is not None or (flying and self._hgt_used)
        if self._sys:
            _, enabled, health = self._sys
            good = enabled & health
            self._healthy = good | (self._healthy if flying else 0)
        if snap.rc.available:
            self._rc_seen, self._rc_lost = True, None
        elif self._rc_seen and self._rc_lost is None:
            self._rc_lost = now

    def _position_ok(self, now: float) -> Optional[bool]:
        """The estimator's own word on its global position, None if unknown."""
        flags = _num(self._est[1].get("flags")) if self._est and now - self._est[0] <= STALE_S else None
        return None if flags is None else bool(int(flags) & EST_POS_HORIZ_ABS)

    def _gps_lost(self, snap, now: float) -> bool:
        no_fix = snap.gps.seen and snap.gps.fix_type < 3
        if self._had_fix and no_fix:
            return True
        if self._fusion_stopped is None:
            return False
        # The "fusion started" line can be lost on a radio: a good fix and a
        # good position for a while mean it is being used again.
        if now - self._fusion_stopped > 15.0 and not no_fix and (
                snap.health.global_position_ok and self._position_ok(now) is not False):
            self._fusion_stopped = None
            return False
        return True

    def _sensor_bad(self, bit: int, ratio: str, was_used: bool, now: float) -> Optional[bool]:
        known = False
        if self._sys and now - self._sys[0] <= STALE_S and self._healthy & bit:
            known = True
            if self._sys[1] & bit and not self._sys[2] & bit:
                return True
        if self._est and now - self._est[0] <= STALE_S and was_used:
            known = True
            if _num(self._est[1][ratio]) is None:
                return True
        return False if known else None

    def _strong_wind(self, now: float) -> Optional[bool]:
        if self.wind_stale(now):
            return False
        limit = WIND_CLEAR_MS if self._windy.active else WIND_WARN_MS
        return self._wind[1] >= limit

    def _drifting(self, snap, now: float, mav_type: Optional[int]) -> bool:
        """Further and further from the point PX4 itself is trying to hold."""
        if (snap.flight_mode.mode != "HOLD" or mav_type in CIRCLING_TYPES
                or self._gps_lost(snap, now)):      # no position to judge by
            self._reset_hold()
            self._drift.reset()
            return False
        if self._hold_since is None:
            self._hold_since = now
        t = self._target
        if t is None or t[0] < self._hold_since or now - t[0] > STALE_S:
            return False
        pos = snap.position
        if not (pos.latitude_deg or pos.longitude_deg):
            return False
        if self._hold_target is None or _distance_m(*self._hold_target, t[1], t[2]) > TARGET_MOVED_M:
            # A new place to be: a go-to, from this app or any other.
            self._hold_target, self._target_since, self._best = (t[1], t[2]), now, None
            self._drift.reset()
        d = _distance_m(pos.latitude_deg, pos.longitude_deg, *self._hold_target)
        self._drift_m = d
        if self._best is None or d < self._best or now - self._target_since < DRIFT_SETTLE_S:
            self._best = d
        return d - self._best > (DRIFT_CLEAR_M if self._drift.active else DRIFT_WARN_M)

    # ── Why the failsafe ──────────────────────────────────────────────────
    def _failsafe_cause(self, snap, now: float) -> Optional[str]:
        if self._gps_lost(snap, now):
            return "GPS signal lost"
        if self._cause and now - self._cause[0] <= CAUSE_WINDOW_S:
            return self._cause[1]
        if self._mag.active or self._failed & SENSOR_MAG:
            return "compass problem"
        if self._baro.active or self._failed & SENSOR_BARO:
            return "barometer problem"
        if self._had_fix and self._position_ok(now) is False:
            return "the drone no longer knows its position"
        if self._rc_lost is not None and now - self._rc_lost <= CAUSE_WINDOW_S:
            return "remote control signal lost"
        return None

    def _explain_failsafe(self, snap, now: float) -> Optional[dict]:
        if self._failsafe_at is None:
            return None
        waited = now - self._failsafe_at
        cause = self._failsafe_cause(snap, now)
        # At least a second either way, so the mode it switched to is in.
        if waited < 1.0 or (cause is None and waited < FAILSAFE_WAIT_S):
            return None
        self._failsafe_at = None
        reason = cause or "the drone did not say why"
        self._failsafe = (now, reason)
        text = f"Failsafe: {reason}. {_MODE_WORDS.get(snap.flight_mode.mode, '')}".strip()
        if self._failsafe_said and self._failsafe_said[1] == text and now - self._failsafe_said[0] < REPEAT_S:
            return None
        self._failsafe_said = (now, text)
        return _msg("CRITICAL", text)

    def _line(self, now: float) -> Optional[str]:
        """The short line for the status bar: the worst one, and how many more."""
        lines = []
        reason = None
        if self._failsafe and now - self._failsafe[0] <= FAILSAFE_SHOW_S:
            reason = self._failsafe[1]
            lines.append(f"Failsafe: {reason}")
        if self._drift.active:
            # In steps of 5 m, so the line is not rewritten twice a second.
            lines.append(f"Pushed {5 * int(self._drift_m // 5)} m off its hold point")
        if self._gps.active and reason != "GPS signal lost":
            lines.append("GPS signal lost")
        if (self._mag.active or self._failed & SENSOR_MAG) and reason != "compass problem":
            lines.append("Compass problem")
        if (self._baro.active or self._failed & SENSOR_BARO) and reason != "barometer problem":
            lines.append("Barometer problem")
        if self._windy.active and self._wind:
            lines.append(f"Strong wind: {self._wind[1]:.0f} m/s")
        if not lines:
            return None
        return lines[0] + (f" (+{len(lines) - 1} more)" if len(lines) > 1 else "")


def _msg(severity: str, text: str) -> dict:
    # MAVSDK's ascending ranks, as fc_message carries them.
    return {"severity": severity, "text": text, "rank": {"WARNING": 3, "CRITICAL": 5}[severity]}
