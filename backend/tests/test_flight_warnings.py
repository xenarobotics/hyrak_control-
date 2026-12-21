"""In-flight warnings: each trigger, and each time it must stay quiet."""
import asyncio
import json
import types

import pytest

from app.telemetry.flight_warnings import FlightWarnings
from app.telemetry.manager import TelemetryManager
from app.telemetry.schemas import TelemetrySnapshot

LAT, LNG = 17.5947, 78.1230
M = 1 / 111_320.0          # one metre of latitude
ALL_OK = 0xFFFF


class Flight:
    """A drone in HOLD at its hold point, everything healthy, ticking at 2 Hz."""

    def __init__(self, mode="HOLD", fix=3, mav_type=2):
        self.w, self.t, self.said, self.mav_type = FlightWarnings(), 1000.0, [], mav_type
        s = self.s = TelemetrySnapshot()
        s.flight_mode.mode = mode
        s.gps.fix_type, s.gps.seen = fix, True
        s.health.received = s.health.global_position_ok = True
        self.north = 0.0
        self.target = 0.0      # metres north, None = PX4 sends no target
        self.health = ALL_OK
        self.est = {"mag_ratio": 0.1, "pos_vert_ratio": 0.1, "flags": 0x1FF}
        self.wind = None
        self.run(3)
        s.flight_mode.is_armed = s.flight_mode.is_in_air = True
        self.run(10)
        assert self.said == [] and self.w.current is None

    def run(self, seconds, speed=0.0):
        for _ in range(int(seconds * 2)):
            self.t += 0.5
            self.north += speed * 0.5
            self.s.position.latitude_deg = LAT + self.north * M
            self.s.position.longitude_deg = LNG
            self.w.on_message("SYS_STATUS", {"onboard_control_sensors_enabled": ALL_OK,
                                             "onboard_control_sensors_health": self.health}, self.t)
            self.w.on_message("ESTIMATOR_STATUS", dict(self.est), self.t)
            if self.target is not None:
                self.w.on_message("POSITION_TARGET_GLOBAL_INT",
                                  {"lat_int": int((LAT + self.target * M) * 1e7),
                                   "lon_int": int(LNG * 1e7)}, self.t)
            if self.wind is not None:
                self.w.on_message("WIND_COV", {"wind_x": self.wind, "wind_y": 0.0}, self.t)
            self.said += [m["text"] for m in self.w.update(self.s, self.t, self.mav_type)]
        return self.said

    def text(self, line):
        self.w.on_status_text(line, self.t)


# ── GPS and the failsafe reason ─────────────────────────────────────────────

@pytest.mark.parametrize("how", ["fix", "fusion"])
def test_gps_loss_is_said_and_named_as_the_failsafe_reason(how):
    f = Flight()
    if how == "fix":
        f.s.gps.fix_type = 0
    else:
        f.text("GNSS data fusion stopped")
        f.est["flags"] = 0x1EF      # the raw fix is still good, the position is not
    f.text("Failsafe activated")
    f.s.flight_mode.mode = "LAND"
    f.run(5)
    assert sum(t.startswith("GPS signal lost.") for t in f.said) == 1
    assert "Failsafe: GPS signal lost. It is now landing." in f.said
    assert f.w.current == "Failsafe: GPS signal lost"
    f.run(60)
    assert len(f.said) == 2 and f.w.current == "GPS signal lost"


def test_gps_back_clears_the_line_and_a_flicker_is_not_repeated():
    f = Flight()
    f.s.gps.fix_type = 0
    f.run(3)
    f.s.gps.fix_type = 3
    f.run(5)
    assert f.w.current is None
    f.s.gps.fix_type = 0
    f.run(3)
    assert len(f.said) == 1 and f.w.current == "GPS signal lost"


def test_fusion_started_or_a_lost_started_line_clears_it():
    f = Flight()
    f.text("GNSS data fusion stopped")
    f.run(3)
    f.text("GNSS data fusion started")
    f.run(5)
    assert f.w.current is None
    f.text("GNSS data fusion stopped")
    f.run(25)
    assert f.w.current is None


def test_a_brief_fix_dropout_is_quiet():
    f = Flight()
    f.s.gps.fix_type = 1
    f.run(1)
    f.s.gps.fix_type = 3
    assert f.run(10) == []


def test_flying_without_gps_from_the_start_is_quiet():
    f = Flight(mode="ALTCTL", fix=0)
    assert f.run(30) == []


@pytest.mark.parametrize("line,reason", [
    ("Low battery", "battery low"),
    ("Geofence: exceeding maximum distance to Home", "geofence reached"),
    ("Maximum flight time reached", "flight time limit reached"),
    ("GPS jamming detected", "GPS is being jammed"),
])
def test_failsafe_reason_from_the_drones_own_words(line, reason):
    f = Flight()
    f.text(line)
    f.text("Failsafe activated: entering Hold for 5 seconds")
    f.run(2)
    assert f.said == [f"Failsafe: {reason}. It is now holding its position."]


def test_failsafe_reason_remote_lost_and_position_lost():
    f = Flight(mode="POSCTL")
    f.s.rc.available = True
    f.run(1)
    f.s.rc.available = False
    f.text("Failsafe activated")
    f.s.flight_mode.mode = "RETURN_TO_LAUNCH"
    f.run(2)
    assert f.said == ["Failsafe: remote control signal lost. It is now returning home."]
    f = Flight(mode="POSCTL")
    f.est["flags"] = 0x1EF
    f.text("Failsafe activated")
    f.run(2)
    assert f.said == ["Failsafe: the drone no longer knows its position."]


def test_an_unknown_failsafe_reason_is_not_guessed():
    f = Flight()
    f.text("Low battery")
    f.run(20)                       # long before: not the reason
    f.text("Failsafe activated")
    f.run(4)
    assert f.said == ["Failsafe: the drone did not say why. It is now holding its position."]


# ── Compass and barometer ───────────────────────────────────────────────────

@pytest.mark.parametrize("bit,field,word", [(0x04, "mag_ratio", "Compass"),
                                            (0x08, "pos_vert_ratio", "Barometer")])
@pytest.mark.parametrize("how", ["sys_status", "null", "NaN"])
@pytest.mark.parametrize("mode", ["HOLD", "MISSION", "LAND"])
def test_compass_and_barometer_loss(bit, field, word, how, mode):
    f = Flight(mode=mode)
    if how == "sys_status":
        f.health &= ~bit
    else:
        f.est[field] = None if how == "null" else "NaN"
    f.run(4)
    assert f.said == []             # a short dropout says nothing
    f.run(30)
    assert len(f.said) == 1 and f.said[0].startswith(f"{word} problem")
    assert f.w.current == f"{word} problem"
    f.health, f.est[field] = ALL_OK, 0.1
    f.run(6)
    assert f.w.current is None


@pytest.mark.parametrize("line,word", [("BARO #0 failed:  TIMEOUT!", "Barometer"),
                                       ("MAG #1 failed:  STALE TIMEOUT!", "Compass"),
                                       ("Mag #0 fail: OFF!", "Compass")])
def test_the_drones_own_sensor_failure_is_put_in_plain_words(line, word):
    # Seen in the sim: health bits and the estimator's height stayed good.
    f = Flight()
    f.text(line)
    f.run(1)
    assert len(f.said) == 1 and f.said[0].startswith(f"{word} failed")
    assert f.w.current == f"{word} problem"
    f.text(line)
    f.health = ALL_OK & ~(0x08 if word == "Barometer" else 0x04)   # adds nothing new
    f.run(90)
    assert sum(t.startswith(word) for t in f.said) == 1
    assert word in f.w.current
    f.s.flight_mode.is_in_air = False
    f.run(1)
    assert f.w.current is None


def test_other_sensor_texts_are_not_a_failure():
    f = Flight()
    for line in ("BARO #0 calibration done", "Magnetometer calibration failed", "Image #3 failed"):
        f.text(line)
    assert f.run(10) == []


def test_a_sensor_that_never_worked_is_not_a_loss():
    g = Flight()
    g.s.flight_mode.is_armed = g.s.flight_mode.is_in_air = False
    g.health, g.est["mag_ratio"], g.est["pos_vert_ratio"] = ALL_OK & ~0x0C, None, None
    g.run(5)
    g.s.flight_mode.is_armed = g.s.flight_mode.is_in_air = True
    assert g.run(30) == []


def test_on_the_ground_nothing_is_said():
    f = Flight()
    f.s.flight_mode.is_in_air = False
    f.health, f.s.gps.fix_type, f.wind = 0, 0, 20.0
    f.text("Failsafe activated")
    assert f.run(30) == [] and f.w.current is None


# ── Blown off the hold point ────────────────────────────────────────────────

def test_blown_away_from_hold_is_said_within_seconds_and_repeated():
    f = Flight()
    f.run(4, speed=31)              # the 940 m in 30 s case
    assert len(f.said) == 1 and "pushed off its hold point" in f.said[0]
    f.run(26, speed=31)
    assert f.w.current.startswith("Pushed 9")
    f.run(10, speed=31)
    assert len(f.said) == 2         # once per 30 s, not per tick


def test_already_being_blown_when_hold_starts():
    f = Flight(mode="POSCTL")
    f.run(10, speed=8)
    f.s.flight_mode.mode, f.target = "HOLD", f.north
    f.run(20, speed=8)
    assert len(f.said) == 1


def test_slow_drift_is_caught_and_coming_back_clears_it():
    f = Flight()
    f.run(20, speed=1)
    assert len(f.said) == 1
    f.run(18, speed=-1)
    f.run(4)
    assert f.w.current is None


def test_blown_off_the_way_to_a_go_to():
    f = Flight()
    f.target = 200.0
    f.run(15, speed=5)
    assert f.said == []
    f.run(12, speed=-5)
    assert len(f.said) == 1


def test_wobble_in_place_is_quiet():
    f = Flight()
    for _ in range(10):
        f.run(2, speed=3)
        f.run(2, speed=-3)
    assert f.said == []


def test_a_go_to_is_quiet_whoever_sent_it():
    """Also when the drone first has to stop and turn round."""
    f = Flight()
    f.target = 300.0
    f.run(30, speed=10)
    f.run(5)
    f.target = 0.0
    f.run(3, speed=8)               # still carrying its speed
    f.run(33, speed=-10)
    assert f.said == []


@pytest.mark.parametrize("mode", ["TAKEOFF", "LAND", "RETURN_TO_LAUNCH", "MISSION", "OFFBOARD",
                                  "POSCTL", "ALTCTL", "MANUAL", "STABILIZED", "FOLLOW_ME"])
def test_moving_in_any_other_mode_is_quiet(mode):
    f = Flight(mode=mode)
    assert f.run(30, speed=15) == []


def test_changing_mode_clears_it_at_once():
    f = Flight()
    f.run(5, speed=20)
    f.s.flight_mode.mode = "POSCTL"
    f.run(1, speed=20)
    assert f.w.current is None


def test_a_target_from_before_hold_is_not_used():
    f = Flight(mode="MISSION")
    f.target = None                 # nothing new arrives after the switch
    f.s.flight_mode.mode = "HOLD"
    assert f.run(12, speed=15) == []


def test_circling_aircraft_and_no_target_are_quiet():
    f = Flight(mav_type=21)
    assert f.run(20, speed=15) == []
    f = Flight()
    f.target = None
    f.run(20)
    assert f.run(20, speed=15) == []


def test_no_drift_verdict_without_a_position():
    f = Flight()
    f.s.gps.fix_type = 0
    f.run(20, speed=15)
    assert len(f.said) == 1 and f.said[0].startswith("GPS signal lost")


def test_a_silent_link_decides_nothing():
    f = Flight()
    f.s.link_ok = False
    assert f.run(20, speed=15) == []


# ── Wind ────────────────────────────────────────────────────────────────────

def test_strong_wind_with_hysteresis_and_cooldown():
    f = Flight()
    f.wind = -12.0
    f.run(3)
    assert f.said == []             # a gust
    f.run(5)
    assert f.said == ["Strong wind: 12 m/s. Consider landing."]
    f.wind = 9.0
    f.run(30)
    assert f.w.current == "Strong wind: 9 m/s"
    f.wind = 5.0
    f.run(12)
    assert f.w.current is None
    f.wind = 12.0
    f.run(10)
    assert len(f.said) == 1


def test_moderate_wind_is_quiet():
    f = Flight()
    f.wind = 9.0
    assert f.run(30) == []


def test_the_worst_comes_first():
    f = Flight()
    f.wind = 15.0
    f.run(10, speed=15)
    assert f.w.current.startswith("Pushed ") and f.w.current.endswith("(+1 more)")


# ── Wired into the manager ──────────────────────────────────────────────────

class _Actions:
    def __getattr__(self, name):
        raise AssertionError(f"a warning tried to command the drone: {name}")


@pytest.mark.asyncio
async def test_manager_reads_wind_and_sends_the_warning_without_commanding():
    said, frames = [], []
    m = TelemetryManager(on_update=frames.append, on_fc_message=said.append)
    m._running = m._connected = True

    def message(name):
        async def gen():
            for comp, wind in ((154, 99.0), (1, 3.04), (1, None), (1, float("nan"))):
                yield types.SimpleNamespace(component_id=comp, system_id=1, fields_json=json.dumps(
                    {"wind_x": wind, "wind_y": -4.0}))
            await asyncio.Event().wait()
        return gen()

    m._drone = types.SimpleNamespace(mavlink_direct=types.SimpleNamespace(message=message),
                                     action=_Actions(), offboard=_Actions())
    task = asyncio.create_task(m._subscribe_raw("WIND_COV"))
    await asyncio.sleep(0.05)
    assert (m._snapshot.wind_north_m_s, m._snapshot.wind_east_m_s) == (3.0, -4.0)
    task.cancel()
    await asyncio.gather(task, return_exceptions=True)

    s = m._snapshot
    s.gps.fix_type, s.gps.seen = 3, True
    s.flight_mode.is_armed = s.flight_mode.is_in_air = True
    import time
    now = time.monotonic()
    m._check_flight_warnings(now)
    s.gps.fix_type = 0
    for i in range(1, 6):
        m._check_flight_warnings(now + i)
    assert [x["severity"] for x in said] == ["CRITICAL"] and said[0]["rank"] == 5 and said[0]["ts"]
    assert frames[-1]["flight_warning"] == "GPS signal lost"
    m._check_flight_warnings(now + 100)
    assert s.wind_north_m_s == s.wind_east_m_s == 0.0      # stale


def test_fleet_links_carry_no_warnings():
    assert TelemetryManager(fleet_mode=True)._warnings is None
