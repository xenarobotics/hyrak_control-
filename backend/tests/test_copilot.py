"""
HYRAK Copilot (app/copilot): the voice assistant's planning and safety.

  * the local parser: every example phrase of the contract and variants,
    numbers in words, yes / no / "number two";
  * the Claude planner against a fake Anthropic client: the request shape
    (model, adaptive thinking, effort low, strict tools, tool_choice auto,
    fallbacks), refusal and max_tokens handled before content, a tool
    choice validated like a local plan;
  * every skill's guard refusals (fly access, takeover, pilot, link, in
    air / on the ground, red-zone lock, destination zones, ceiling);
  * plan cards: confirm, decline, expiry after 15 s, choose, guards again
    on accept;
  * follow: Florence's grounded boxes matched to tracker track ids, the
    tracker's own follow_track / request_follow, Offboard, then tracking;
  * survey waypoints: count, inside the circle, altitude, spacing;
  * a running task stopping on takeover, pilot override, link loss, red
    zone lock, Copilot off, hold, a lost follow-me position;
  * the real socket handlers, classified and guarded.

No models load, no network, no drone: stand-ins throughout.
"""
import asyncio
import math
import time
from types import SimpleNamespace

import pytest

from app.copilot import planner, service, skills, survey
from app.copilot.planner import parse_local, parse_reply
from app.sessions import takeover


# ── the local parser ─────────────────────────────────────────────────────

@pytest.mark.parametrize("said,skill,args", [
    ("hold", "hold", {}),
    ("Hold.", "hold", {}),
    ("stop", "hold", {}),
    ("Stop!", "hold", {}),
    ("hover here", "hold", {}),
    ("land", "land", {}),
    ("Land now please", "land", {}),
    ("come back", "return_home", {}),
    ("Come back home", "return_home", {}),
    ("return home", "return_home", {}),
    ("Return to home.", "return_home", {}),
    ("go home", "return_home", {}),
    ("RTL", "return_home", {}),
    ("take off to 15 metres", "takeoff", {"altitude_m": 15.0}),
    ("Take off to fifteen meters", "takeoff", {"altitude_m": 15.0}),
    ("takeoff to 15m", "takeoff", {"altitude_m": 15.0}),
    ("take off", "takeoff", {}),
    ("Take off to one hundred and twenty metres", "takeoff", {"altitude_m": 120.0}),
    ("go up 10 metres", "change_altitude", {"delta_m": 10.0}),
    ("Go up ten metres.", "change_altitude", {"delta_m": 10.0}),
    ("climb 5 m", "change_altitude", {"delta_m": 5.0}),
    ("go up twenty five metres", "change_altitude", {"delta_m": 25.0}),
    ("go down 3 metres", "change_altitude", {"delta_m": -3.0}),
    ("descend 5 metres", "change_altitude", {"delta_m": -5.0}),
    ("climb to 40 m", "change_altitude", {"altitude_m": 40.0}),
    ("go to 30 metres", "change_altitude", {"altitude_m": 30.0}),
    ("move forward 20 metres", "move", {"forward_m": 20.0, "right_m": 0.0}),
    ("Move forward twenty metres.", "move", {"forward_m": 20.0, "right_m": 0.0}),
    ("go back 10 m", "move", {"forward_m": -10.0, "right_m": 0.0}),
    ("move left 5 metres", "move", {"forward_m": 0.0, "right_m": -5.0}),
    ("go right 12 metres", "move", {"forward_m": 0.0, "right_m": 12.0}),
    ("fly 30 metres forward", "move", {"forward_m": 30.0, "right_m": 0.0}),
    ("follow the man in the red shirt", "follow", {"target": "man in the red shirt"}),
    ("Follow the man in the red shirt.", "follow", {"target": "man in the red shirt"}),
    ("follow the white car", "follow", {"target": "white car"}),
    ("follow the one in blue", "follow", {"target": "one in blue"}),
    ("Follow the man in the red shirt and take off to fifteen metres.", "follow",
     {"target": "man in the red shirt"}),
    ("follow the man and his dog", "follow", {"target": "man and his dog"}),
    ("follow me", "follow", {"target": "me"}),
    ("Follow me please", "follow", {"target": "me"}),
    ("track the red car", "track", {"target": "red car"}),
    ("Track the red car.", "track", {"target": "red car"}),
    ("count the people", "count", {"what": "people"}),
    ("how many cars", "count", {"what": "cars"}),
    ("How many cars?", "count", {"what": "cars"}),
    ("how many people are there", "count", {"what": "people"}),
    ("what do you see?", "describe", {"question": "what do you see?"}),
    ("What do you see", "describe", {"question": "What do you see"}),
    ("is anyone lying on the ground?", "describe", {"question": "is anyone lying on the ground?"}),
    ("describe the scene", "describe", {"question": "describe the scene"}),
    ("survey a 50 metre radius at 30 metres", "survey", {"radius_m": 50.0, "altitude_m": 30.0}),
    ("Survey a 50 meter radius at 30 meters.", "survey", {"radius_m": 50.0, "altitude_m": 30.0}),
    ("survey a radius of 100 metres at 40 metres", "survey", {"radius_m": 100.0, "altitude_m": 40.0}),
    ("survey a fifty metre radius", "survey", {"radius_m": 50.0}),
    ("orbit here at 20 metres radius", "orbit", {"center": "drone", "radius_m": 20.0}),
    ("Orbit here at twenty metres radius.", "orbit", {"center": "drone", "radius_m": 20.0}),
    ("orbit the target at a radius of 30 metres", "orbit", {"center": "target", "radius_m": 30.0}),
    ("battery?", "status", {"topic": "battery"}),
    ("Battery", "status", {"topic": "battery"}),
    ("status", "status", {"topic": "all"}),
    ("how much battery is left", "status", {"topic": "battery"}),
    ("stop following", "stop_task", {}),
    ("stop tracking", "stop_task", {}),
])
def test_local_parser_covers_the_contract_phrases(said, skill, args):
    p = parse_local(said)
    assert p is not None, said
    assert (p.skill, p.args) == (skill, args), said
    assert p.source == "local"


@pytest.mark.parametrize("said", ["", "hello there", "sing me a song", "landing gear status report"])
def test_local_parser_leaves_what_it_does_not_know(said):
    p = parse_local(said)
    assert p is None or p.skill == "status"     # "...status report" may read as status


@pytest.mark.parametrize("said,reply", [
    ("yes", ("confirm", True)), ("Yes, do it.", ("confirm", True)), ("confirm", ("confirm", True)),
    ("do it", ("confirm", True)), ("go ahead", ("confirm", True)),
    ("no", ("confirm", False)), ("cancel", ("confirm", False)), ("abort", ("confirm", False)),
    ("number two", ("choose", 2)), ("Number 3.", ("choose", 3)), ("2", ("choose", 2)),
    ("option one", ("choose", 1)), ("the second one", ("choose", 2)), ("the first", ("choose", 1)),
    ("land", None), ("follow the white car", None),
])
def test_replies_to_a_card(said, reply):
    assert parse_reply(said) == reply


# ── argument checks ──────────────────────────────────────────────────────

@pytest.mark.parametrize("skill,args", [
    ("takeoff", {"altitude_m": 1}), ("takeoff", {"altitude_m": 150}),
    ("change_altitude", {}), ("change_altitude", {"delta_m": 5, "altitude_m": 20}),
    ("change_altitude", {"delta_m": 0}),
    ("move", {"forward_m": 250}), ("move", {"forward_m": 0, "right_m": 0}),
    ("follow", {"target": ""}), ("track", {"target": "me"}),
    ("survey", {"radius_m": 5}), ("survey", {"radius_m": 600}), ("survey", {}),
    ("survey", {"radius_m": 50, "center_lat": 17.6}),
    ("orbit", {"radius_m": 2}), ("orbit", {"radius_m": 20, "speed_m_s": 8}),
    ("orbit", {"radius_m": 20, "center": "moon"}),
    ("takeoff", {"altitude_m": "high"}), ("takeoff", {"altitude_m": True}),
    ("fly_to_mars", {}),
])
def test_out_of_range_arguments_are_refused_not_clamped(skill, args):
    with pytest.raises(skills.ArgError):
        skills.validate(skill, args)


def test_defaults_fill_in():
    assert skills.validate("takeoff", {}) == {"altitude_m": 10.0}
    assert skills.validate("survey", {"radius_m": 50})["altitude_m"] == 30.0
    assert skills.validate("orbit", {"radius_m": 20}) == {"radius_m": 20.0, "speed_m_s": 2.0,
                                                          "center": "drone"}
    assert skills.validate("follow", {"target": "Me"}) == {"target": "me"}


def test_tool_schemas_are_strict_and_cover_the_catalogue():
    tools = skills.tool_schemas()
    assert [t["name"] for t in tools] == list(skills.SKILLS)
    for t in tools:
        assert t["strict"] is True
        s = t["input_schema"]
        assert s["type"] == "object" and s["additionalProperties"] is False
        assert set(s["required"]) == set(s["properties"])
        for v in s["properties"].values():          # strict mode: no numeric constraints
            assert "minimum" not in v and "maximum" not in v


# ── the Claude planner, with a fake client ───────────────────────────────

class FakeMessages:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = []

    async def create(self, **kw):
        self.calls.append(kw)
        r = self.responses.pop(0)
        if isinstance(r, Exception):
            raise r
        return r


def fake_client(*responses):
    m = FakeMessages(responses)
    return SimpleNamespace(beta=SimpleNamespace(messages=m)), m


def resp(stop="tool_use", *blocks):
    return SimpleNamespace(stop_reason=stop, content=list(blocks))


def tool(name, **inp):
    return SimpleNamespace(type="tool_use", id="toolu_1", name=name, input=inp)


def text(t):
    return SimpleNamespace(type="text", text=t)


async def test_claude_request_shape_and_a_tool_choice():
    client, m = fake_client(resp("tool_use", tool("follow", target="man in the red shirt")))
    p = await planner.ClaudePlanner(client).plan("go after that guy in red", "Flight mode HOLD.",
                                                 [{"pilot": "hi", "copilot": "Hello."}])
    assert (p.skill, p.args, p.source) == ("follow", {"target": "man in the red shirt"}, "claude")
    kw = m.calls[0]
    assert kw["model"] == "claude-opus-5-5"
    assert kw["thinking"] == {"type": "adaptive"}
    assert kw["output_config"] == {"effort": "low"}
    assert kw["tool_choice"] == {"type": "auto", "disable_parallel_tool_use": True}
    assert kw["betas"] == ["server-side-fallback-2026-07-01"] and kw["fallbacks"] == "default"
    assert all(t["strict"] for t in kw["tools"])
    assert kw["messages"][0] == {"role": "user", "content": "Pilot: hi"}
    assert kw["messages"][-1]["content"].endswith("Pilot: go after that guy in red")
    assert "Flight mode HOLD." in kw["messages"][-1]["content"]


async def test_claude_history_keeps_the_last_ten_exchanges():
    client, m = fake_client(resp("end_turn", text("Sure.")))
    hist = [{"pilot": f"p{i}", "copilot": f"c{i}"} for i in range(15)]
    await planner.ClaudePlanner(client).plan("x", "", hist)
    msgs = m.calls[0]["messages"]
    assert len(msgs) == 21 and msgs[0]["content"] == "Pilot: p5"


async def test_claude_refusal_and_max_tokens_are_never_read_as_plans():
    client, _ = fake_client(resp("refusal", tool("land")),
                            resp("max_tokens", tool("land")))
    c = planner.ClaudePlanner(client)
    p = await c.plan("x", "", [])
    assert p.skill is None and p.status == "refused"
    p = await c.plan("x", "", [])
    assert p.skill is None and p.status == "error"


async def test_claude_text_only_unknown_tool_and_null_arguments():
    client, _ = fake_client(resp("end_turn", text("How far forward?")),
                            resp("tool_use", tool("self_destruct")),
                            resp("tool_use", tool("change_altitude", delta_m=None, altitude_m=40)))
    c = planner.ClaudePlanner(client)
    p = await c.plan("move", "", [])
    assert p.skill is None and p.reply == "How far forward?" and p.status == "done"
    p = await c.plan("x", "", [])
    assert p.skill is None and p.status == "error"
    p = await c.plan("x", "", [])
    assert p.skill == "change_altitude" and p.args == {"altitude_m": 40}
    assert skills.validate(p.skill, p.args) == {"altitude_m": 40.0}


async def test_fallbacks_dropped_once_when_the_api_rejects_them():
    import anthropic
    import httpx2
    req = httpx2.Request("POST", "https://api.anthropic.com/v1/messages")
    bad = anthropic.BadRequestError("fallbacks: unknown parameter",
                                    response=httpx2.Response(400, request=req), body=None)
    client, m = fake_client(bad, resp("tool_use", tool("hold")))
    c = planner.ClaudePlanner(client)
    p = await c.plan("stop it", "", [])
    assert p.skill == "hold"
    assert "fallbacks" not in m.calls[1] and c._fallbacks is False


async def test_scene_question_sends_the_frame_as_jpeg():
    client, m = fake_client(resp("end_turn", text("Two people, nobody lying down.")))
    p = await planner.ClaudePlanner(client).answer_scene("is anyone lying down?", b"\xff\xd8jpeg",
                                                         "Video: live.")
    assert p.reply.startswith("Two people") and p.skill is None
    content = m.calls[0]["messages"][0]["content"]
    assert content[0]["type"] == "image" and content[0]["source"]["media_type"] == "image/jpeg"
    assert "tools" not in m.calls[0]


# ── a session rig ────────────────────────────────────────────────────────

class Tel:
    def __init__(self):
        self.is_connected = True
        self.pilot_has_control = False
        self.automation_locked = False
        self._offboard_active = False
        self.last_action_error = None
        self.calls = []
        self.ok = True
        self.snapshot = SimpleNamespace(
            link_ok=True, heading_deg=90.0, mission_finished=False,
            flight_mode=SimpleNamespace(mode="HOLD", is_in_air=True, is_armed=True),
            position=SimpleNamespace(latitude_deg=17.6, longitude_deg=78.1,
                                     relative_altitude_m=20.0, absolute_altitude_m=520.0),
            battery=SimpleNamespace(remaining_percent=76.0, voltage_v=15.2),
            gps=SimpleNamespace(seen=True, satellites_visible=14, fix_type=3),
            home_alt=500.0)

    async def get_param(self, *a):
        return None

    async def start_offboard(self):
        self.calls.append("start_offboard")
        self._offboard_active = self.ok
        return self.ok

    async def stop_offboard(self):
        self.calls.append("stop_offboard")
        self._offboard_active = False
        return True

    async def set_flight_mode(self, mode):
        self.calls.append(f"mode:{mode}")
        return self.ok

    async def goto_altitude(self, alt):
        self.calls.append(("goto_altitude", alt))
        return self.ok

    async def goto_custom_rtl(self, lat, lng, alt):
        self.calls.append(("goto", round(lat, 6), round(lng, 6), alt))
        return self.ok

    async def turn_to_heading(self, heading):
        self.calls.append(("turn", heading))
        return self.ok

    async def arm(self):
        self.calls.append("arm")
        self.snapshot.flight_mode.is_armed = True
        return self.ok

    async def takeoff(self, alt=None):
        self.calls.append(("takeoff", alt))
        return self.ok

    async def start_mission(self):
        self.calls.append("start_mission")
        return self.ok

    async def upload_mission(self, wps, terrain_follow=False):
        self.calls.append(("upload", len(wps)))
        return self.ok, None

    async def do_orbit(self, r, v, lat, lng, alt):
        self.calls.append(("orbit", r, v))
        return self.ok


class Tracker:
    """A built-in tracker's follow surface."""
    def __init__(self, kind="person"):
        self.kind = kind
        self.locked = None
        self.tracking = False

    def follow_track(self, cid, tid):
        self.locked = tid

    def request_follow(self, cid, tid):
        self.locked = tid

    def set_tracking(self, cid, active):
        self.tracking = active


class Sio:
    def __init__(self):
        self.emitted = []

    async def emit(self, event, data=None, to=None, **kw):
        self.emitted.append((event, data, to))

    def of(self, event):
        return [d for e, d, _ in self.emitted if e == event]


async def _no_warm(*a, **k):
    return None


def _empty_slots():
    from app.copilot import stt, vision
    stt.slot._obj = None
    vision.slot._obj = None


@pytest.fixture
def rig(monkeypatch):
    from app.zones import engine
    monkeypatch.setattr(service, "_warm", _no_warm)       # never load a real model here
    sio, tel, tr = Sio(), Tel(), Tracker()
    s = SimpleNamespace(session_id="sess-1", socket_id="sock-1", zone_lock=False, drone=None,
                        drone_fly=True, role="operator", is_staff=True, workspace_id=None,
                        perms=frozenset(), last_mission=None,
                        mode=SimpleNamespace(value="person-tracking"))
    sm = SimpleNamespace(get=lambda sid: s if sid == s.session_id else None,
                         get_telemetry=lambda sid: r.tel if sid == s.session_id else None,
                         set_mode=lambda sid, m: setattr(s, "mode", m),
                         all_sessions=lambda: [s])
    pool = SimpleNamespace(get_for_session=lambda sid: r.tracker)
    r = SimpleNamespace(sio=sio, tel=tel, tracker=tr, s=s, sm=sm)
    service.reset_for_tests()
    service.configure(sio, sm, pool)
    service.set_planner_client(None)
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    takeover.reset_for_tests()
    engine.set_zones([])
    yield r
    _empty_slots()
    service.reset_for_tests()
    service.configure(None, None, None)
    service.set_planner_client(None)
    takeover.reset_for_tests()
    engine.set_zones([])


def msgs(rig):
    return [m for m in rig.sio.of("copilot_message") if m["role"] != "pilot"]


def last(rig):
    return msgs(rig)[-1]


def card(rig):
    return next(m["card"] for m in reversed(rig.sio.of("copilot_message")) if m.get("card"))


async def on(rig):
    service.state("sess-1") or None
    st = service._states.setdefault("sess-1", service.State())
    st.enabled = True


def square(lat, lng, half_m=200.0):
    d = half_m / 111_320.0
    e = half_m / (111_320.0 * math.cos(math.radians(lat)))
    return {"type": "Polygon", "coordinates": [[[lng - e, lat - d], [lng + e, lat - d],
                                                [lng + e, lat + d], [lng - e, lat + d],
                                                [lng - e, lat - d]]]}


# ── guards ───────────────────────────────────────────────────────────────

MOTION = ["land", "return_home", "change_altitude", "move", "survey", "orbit", "follow"]
EXAMPLE = {"land": {}, "return_home": {}, "change_altitude": {"delta_m": 5.0},
           "move": {"forward_m": 20.0, "right_m": 0.0}, "survey": {"radius_m": 50.0, "altitude_m": 30.0},
           "orbit": {"radius_m": 20.0}, "follow": {"target": "me"}, "takeoff": {"altitude_m": 15.0},
           "hold": {}}


@pytest.mark.parametrize("skill", MOTION + ["takeoff", "hold"])
@pytest.mark.parametrize("setup,code", [
    ("no_fly", "no_fly_permission"),
    ("drone_read_only", "no_fly_permission"),
    ("taken_over", "taken_over"),
    ("pilot", "pilot_control"),
    ("no_link", "no_link"),
    ("zone_lock", "red_zone"),
])
async def test_every_motion_skill_refuses_on_each_guard(rig, skill, setup, code):
    await on(rig)
    if skill == "takeoff":
        rig.tel.snapshot.flight_mode.is_in_air = False
    if setup == "no_fly":
        rig.s.role = "viewer"
    elif setup == "drone_read_only":
        rig.s.drone_fly = False
    elif setup == "taken_over":
        takeover.start("sess-1", "staff-1", user_id="u", username="staff", workspace_id=None)
    elif setup == "pilot":
        rig.tel.pilot_has_control = True
    elif setup == "no_link":
        rig.tel.is_connected = False
    elif setup == "zone_lock":
        rig.s.zone_lock = True
    assert await skills.guard(rig.s, rig.tel, skill) == code
    await service.run_plan(rig.s, planner.Plan(skill=skill, args=EXAMPLE[skill]))
    m = last(rig)
    assert m["status"] == "refused" and skills.REASONS[code] in m["text"]
    assert not any(isinstance(c, tuple) or str(c).startswith("mode:") or c == "start_offboard"
                   for c in rig.tel.calls)


@pytest.mark.parametrize("skill", MOTION)
async def test_motion_skills_need_the_drone_in_the_air(rig, skill):
    await on(rig)
    rig.tel.snapshot.flight_mode.is_in_air = False
    assert await skills.guard(rig.s, rig.tel, skill) == "not_flying"


async def test_takeoff_needs_the_ground_and_non_motion_skills_need_nothing(rig):
    assert await skills.guard(rig.s, rig.tel, "takeoff") == "already_flying"
    rig.tel.is_connected = False
    for s in ("track", "count", "describe", "status"):
        assert await skills.guard(rig.s, rig.tel, s) is None


async def test_a_customer_without_fly_access_is_refused(rig):
    rig.s.is_staff, rig.s.workspace_id, rig.s.perms = False, "ws-1", frozenset({"view"})
    assert skills.control_reason(rig.s, rig.tel) == "no_fly_permission"
    rig.s.perms = frozenset({"view", "fly"})
    assert skills.control_reason(rig.s, rig.tel) is None


async def test_move_into_a_red_zone_is_refused_and_a_permit_lets_it_through(rig, monkeypatch):
    from app.zones import engine, monitor
    await on(rig)
    # Heading east (90 deg): 100 m forward lands inside a red square east of the drone.
    east = survey.offset(17.6, 78.1, 100.0, 0.0)
    engine.set_zones([{"id": "r1", "name": "Hostel", "zone_class": "red",
                       "geometry": square(east[0], east[1], 30.0)}])
    permitted = set()

    async def permits(session, lat, lng, **kw):
        return permitted
    monkeypatch.setattr(monitor, "permitted_zone_ids", permits)
    rig.s.drone = {"id": "d1"}
    await service.run_plan(rig.s, planner.Plan(skill="move", args={"forward_m": 100.0}))
    assert last(rig)["status"] == "refused" and "red" in last(rig)["text"]
    # The path crosses it too: 200 m forward ends beyond, still refused.
    await service.run_plan(rig.s, planner.Plan(skill="move", args={"forward_m": 200.0}))
    assert last(rig)["status"] == "refused"
    permitted.add("r1")
    await service.run_plan(rig.s, planner.Plan(skill="move", args={"forward_m": 100.0}))
    assert last(rig)["card"]["skill"] == "move"


async def test_orange_without_a_permit_and_a_failed_permit_read_count_as_none(rig, monkeypatch):
    from app.zones import engine, monitor
    await on(rig)
    north = survey.offset(17.6, 78.1, 0.0, 0.0)
    engine.set_zones([{"id": "o1", "name": "Campus", "zone_class": "orange",
                       "geometry": square(north[0], north[1], 400.0)}])

    async def broken(session, lat, lng, **kw):
        raise RuntimeError("db down")
    monkeypatch.setattr(monitor, "permitted_zone_ids", broken)
    rig.s.drone = {"id": "d1"}
    await service.run_plan(rig.s, planner.Plan(skill="change_altitude", args={"delta_m": 5.0}))
    assert last(rig)["status"] == "refused" and "orange" in last(rig)["text"]


async def test_climb_into_restricted_airspace_is_refused(rig):
    from app.zones import engine
    await on(rig)
    engine.set_zones([{"id": "c1", "name": "Airway", "zone_class": "red", "floor_m": 60.0,
                       "geometry": square(17.6, 78.1, 500.0)}])
    await service.run_plan(rig.s, planner.Plan(skill="change_altitude", args={"altitude_m": 80.0}))
    assert last(rig)["status"] == "refused" and "no-fly" in last(rig)["text"]
    # A layer that needs no permit is still a ceiling nothing automatic climbs through.
    engine.set_zones([{"id": "c2", "name": "Approach", "zone_class": "orange", "floor_m": 60.0,
                       "permission_required": False, "geometry": square(17.6, 78.1, 500.0)}])
    await service.run_plan(rig.s, planner.Plan(skill="change_altitude", args={"altitude_m": 80.0}))
    assert last(rig)["status"] == "refused" and "restricted airspace" in last(rig)["text"]
    await service.run_plan(rig.s, planner.Plan(skill="change_altitude", args={"altitude_m": 40.0}))
    assert last(rig)["card"]["title"] == "Climb to 40 m"


async def test_takeoff_goes_through_the_drone_action_checks(rig, monkeypatch):
    from app.events import telemetry_events
    await on(rig)
    rig.tel.snapshot.flight_mode.is_in_air = False
    rig.tel.snapshot.flight_mode.is_armed = False
    seen = []
    real = telemetry_events.run_guarded_action

    async def spy(sio, session, tel, action, data, sid):
        seen.append(action)
        return await real(sio, session, tel, action, data, sid)
    monkeypatch.setattr(telemetry_events, "run_guarded_action", spy)
    await service.run_plan(rig.s, planner.Plan(skill="takeoff", args={"altitude_m": 15}))
    c = card(rig)
    assert c["title"] == "Arm and take off to 15 m" and c["moves"] is True
    await service.confirm(rig.s, c["token"], True)
    assert seen == ["arm", "takeoff"]
    assert ("takeoff", 15.0) in rig.tel.calls
    assert rig.sio.of("copilot_card_update")[-1]["status"] == "done"


async def test_a_takeoff_card_says_whether_zones_were_checked(rig):
    """The ground unit acts on a take-off card itself: it must know when
    the card was made with no position, so no zone check ran."""
    from app.zones import engine
    await on(rig)
    rig.tel.snapshot.flight_mode.is_in_air = False
    engine.set_zones([{"id": "bad", "name": "Broken", "zone_class": "red", "geometry": {"type": "Nope"}}])
    await service.run_plan(rig.s, planner.Plan(skill="takeoff", args={"altitude_m": 15}))
    assert card(rig)["zone_checked"] is False          # a zone was skipped: not a full check
    engine.set_zones([])                               # a complete (empty) set
    await service.run_plan(rig.s, planner.Plan(skill="takeoff", args={"altitude_m": 15}))
    assert card(rig)["zone_checked"] is True
    rig.tel.snapshot.position.latitude_deg = 0.0
    rig.tel.snapshot.position.longitude_deg = 0.0
    await service.run_plan(rig.s, planner.Plan(skill="takeoff", args={"altitude_m": 15}))
    assert card(rig)["zone_checked"] is False
    rig.tel.snapshot.flight_mode.is_in_air = True
    await service.run_plan(rig.s, planner.Plan(skill="land"))
    assert card(rig)["skill"] == "land" and "zone_checked" not in card(rig)


async def test_takeoff_inside_a_red_zone_is_blocked_by_the_shared_check(rig, monkeypatch):
    from app.copilot import skills as sk
    from app.zones import engine
    await on(rig)
    rig.tel.snapshot.flight_mode.is_in_air = False
    engine.set_zones([{"id": "r1", "name": "Hostel", "zone_class": "red",
                       "geometry": square(17.6, 78.1, 50.0)}])

    async def no_dest(*a, **k):        # past Copilot's own check: the drone_action one must hold
        return None
    monkeypatch.setattr(sk, "dest_reason", no_dest)
    ok = await service.execute(rig.s, "takeoff", {"altitude_m": 15.0})
    assert ok is False and "NO-FLY" in last(rig)["text"]
    assert not any(isinstance(c, tuple) and c[0] == "takeoff" for c in rig.tel.calls)


# ── cards ────────────────────────────────────────────────────────────────

async def test_confirm_runs_the_plan_and_decline_does_nothing(rig):
    await on(rig)
    await service.run_plan(rig.s, planner.Plan(skill="change_altitude", args={"delta_m": 10.0}))
    c = card(rig)
    assert c["kind"] == "confirm" and c["moves"] is True and c["skill"] == "change_altitude"
    assert c["expires_at"] == pytest.approx(time.time() + 15.0, abs=1.0)
    await service.confirm(rig.s, c["token"], True)
    assert ("goto_altitude", 30.0) in rig.tel.calls
    ups = rig.sio.of("copilot_card_update")
    assert [u["status"] for u in ups] == ["accepted", "done"]
    # Once only.
    await service.confirm(rig.s, c["token"], True)
    assert rig.tel.calls.count(("goto_altitude", 30.0)) == 1
    await service.run_plan(rig.s, planner.Plan(skill="land"))
    c2 = card(rig)
    await service.confirm(rig.s, c2["token"], False)
    assert rig.sio.of("copilot_card_update")[-1]["status"] == "declined"
    assert "mode:LAND" not in rig.tel.calls


async def test_cards_expire_after_fifteen_seconds(rig):
    await on(rig)
    await service.run_plan(rig.s, planner.Plan(skill="land"))
    c = card(rig)
    await service.tick_once("sess-1", now=c["expires_at"] + 0.1)
    assert rig.sio.of("copilot_card_update")[-1] == {"token": c["token"], "status": "expired",
                                                     "message": "Nobody answered in time; nothing was done."}
    await service.confirm(rig.s, c["token"], True)
    assert "mode:LAND" not in rig.tel.calls and last(rig)["status"] == "refused"


async def test_spoken_yes_accepts_the_open_card_and_guards_run_again(rig):
    await on(rig)
    await service.handle_text(rig.s, "land")
    c = card(rig)
    rig.tel.pilot_has_control = True               # the pilot grabbed the sticks meanwhile
    await service.handle_text(rig.s, "yes")
    assert "mode:LAND" not in rig.tel.calls
    assert rig.sio.of("copilot_card_update")[-1]["status"] == "refused"
    rig.tel.pilot_has_control = False
    await service.handle_text(rig.s, "land")
    await service.handle_text(rig.s, "do it")
    assert "mode:LAND" in rig.tel.calls


async def test_hold_is_immediate_and_expires_an_open_card(rig):
    await on(rig)
    await service.handle_text(rig.s, "return home")
    c = card(rig)
    await service.handle_text(rig.s, "hold")
    assert "mode:HOLD" in rig.tel.calls
    assert any(u["token"] == c["token"] and u["status"] == "expired"
               for u in rig.sio.of("copilot_card_update"))
    assert last(rig)["text"] == "Holding."


async def test_safety_words_never_wait_for_the_planner(rig):
    await on(rig)
    gate = asyncio.Event()

    class Slow:
        async def create(self, **kw):
            await gate.wait()
            return resp("end_turn", text("ok"))
    service.set_planner_client(SimpleNamespace(beta=SimpleNamespace(messages=Slow())))
    slow = asyncio.create_task(service.handle_text(rig.s, "do a barrel roll"))
    await asyncio.sleep(0.05)
    await asyncio.wait_for(service.handle_text(rig.s, "stop"), 1.0)
    assert "mode:HOLD" in rig.tel.calls
    gate.set()
    await slow


async def test_planner_used_when_a_key_is_set_and_local_fallback_on_failure(rig):
    await on(rig)
    client, m = fake_client(resp("tool_use", tool("change_altitude", delta_m=5.0, altitude_m=None)),
                            RuntimeError("network"))
    service.set_planner_client(client)
    assert service.state_payload("sess-1")["ready"]["planner"] == "claude"
    await service.handle_text(rig.s, "get a bit higher, like five metres")
    assert card(rig)["skill"] == "change_altitude"
    await service.handle_text(rig.s, "go up 10 metres")       # Claude fails: the local parse
    assert card(rig)["args"] == {"delta_m": 10.0}
    assert len(m.calls) == 2


async def test_refusal_from_claude_is_said_and_nothing_runs(rig):
    await on(rig)
    client, _ = fake_client(resp("refusal"))
    service.set_planner_client(client)
    await service.handle_text(rig.s, "something odd")
    assert last(rig)["status"] == "refused" and rig.tel.calls == []


async def test_copilot_off_refuses_utterances(rig):
    await service.handle_text(rig.s, "land")
    assert last(rig)["role"] == "system" and last(rig)["status"] == "refused"


# ── follow: grounded boxes to tracker tracks ─────────────────────────────

def test_grounded_boxes_match_tracks_by_iou_or_centre():
    tracks = [{"id": 7, "box": [100, 100, 200, 300], "kind": "person", "label": "person"},
              {"id": 9, "box": [400, 100, 500, 300], "kind": "person", "label": "person"},
              {"id": 3, "box": [600, 300, 800, 400], "kind": "vehicle", "label": "white car"}]
    grounded = [{"label": "man", "box": [405, 110, 495, 290], "score": 1.0},
                {"label": "man", "box": [90, 95, 210, 310], "score": 1.0},
                {"label": "man", "box": [1000, 0, 1100, 50], "score": 1.0}]
    c = service.match_candidates(grounded, tracks, "person", 1280, 720)
    assert [x["track_id"] for x in c] == [7, 9]              # numbered left to right
    assert [x["index"] for x in c] == [1, 2]
    assert c[0]["frame_w"] == 1280 and c[0]["box"] == [100.0, 100.0, 200.0, 300.0]
    # A loose box around a small track still matches through the centres.
    loose = [{"label": "car", "box": [560, 250, 860, 470], "score": 1.0}]
    c = service.match_candidates(loose, tracks, "vehicle")
    assert [x["track_id"] for x in c] == [3]
    assert service.match_candidates(loose, tracks, "person") == []
    # Florence boxed the described part (a tie): it goes to the smallest track around it.
    big = [{"id": 1, "box": [100, 200, 1150, 716], "kind": "person", "label": "person"},
           {"id": 2, "box": [400, 300, 560, 716], "kind": "person", "label": "person"}]
    c = service.match_candidates([{"label": "tie", "box": [434, 438, 528, 600]}], big, "person")
    assert [x["track_id"] for x in c] == [2]
    # Two grounded boxes on one track give one candidate.
    c = service.match_candidates(grounded[:2] + [{"label": "m", "box": [101, 101, 199, 299]}],
                                 tracks, "person")
    assert len(c) == 2


def test_subject_and_tracker_mode():
    assert service.subject_of("white car") == "vehicle"
    assert service.subject_of("man in the red shirt") == "person"
    assert service.subject_of("red thing") is None
    assert service.mode_for("person", "manual-control") == "person-tracking"
    assert service.mode_for("person", "traffic-management") == "traffic-management"
    assert service.mode_for("vehicle", "person-tracking") == "traffic-management"
    assert service.mode_for(None, "person-tracking") == "traffic-management"


def test_tracks_from_each_tracker():
    person = {"persons": [{"id": 4, "box": [1, 2, 3, 4], "conf": 0.9}]}
    traffic = {"people": [{"id": 5, "box": [1, 2, 3, 4]}],
               "vehicles": [{"track_id": 6, "box": [5, 6, 7, 8], "type": "car", "color": "white"},
                            {"track_id": 8, "box": [5, 6, 7, 8], "type": "truck", "color": "unknown"}]}
    assert service.tracks_from_meta("person-tracking", person) == [
        {"id": 4, "box": [1, 2, 3, 4], "kind": "person", "label": "person"}]
    t = service.tracks_from_meta("traffic-management", traffic)
    assert [(x["id"], x["kind"], x["label"]) for x in t] == [
        (5, "person", "person"), (6, "vehicle", "white car"), (8, "vehicle", "truck")]


def feed(rig, persons, mode="person-tracking", **extra):
    meta = {"persons": persons, "person_count": len(persons), **extra}
    service.on_result("sess-1", mode, meta, {"width": 1280, "height": 720}, None)
    return meta


async def follow_setup(rig, monkeypatch, boxes):
    import numpy as np
    from app.copilot import vision
    await on(rig)
    st = service.state("sess-1")
    # What arrives live is an av.VideoFrame, which has no .shape.
    from av import VideoFrame
    st.frame = VideoFrame.from_ndarray(np.zeros((720, 1280, 3), dtype=np.uint8), format="bgr24")
    st.frame_t = time.monotonic()
    feed(rig, [{"id": 7, "box": [100, 100, 200, 300]}, {"id": 9, "box": [400, 100, 500, 300]}])
    vision.slot.set_for_tests(object())
    monkeypatch.setattr(vision, "ground", lambda frame, phrase: boxes)


async def test_follow_one_match_confirm_locks_the_track_then_offboard_then_tracking(rig, monkeypatch):
    await follow_setup(rig, monkeypatch, [{"label": "man", "box": [402, 98, 498, 305], "score": 1.0}])
    await service.handle_text(rig.s, "follow the man in the red shirt")
    c = card(rig)
    assert c["kind"] == "confirm" and c["skill"] == "follow" and c["moves"] is True
    assert c["candidates"][0]["box"] == [400.0, 100.0, 500.0, 300.0]
    await service.handle_text(rig.s, "yes")
    assert rig.tracker.locked == 9 and rig.tracker.tracking is True
    assert rig.tel.calls == ["start_offboard"]
    task = service.state_payload("sess-1")["task"]
    assert task["kind"] == "follow" and task["label"] == "man in the red shirt"
    meta = feed(rig, [{"id": 9, "box": [410, 100, 510, 300]}], target_id=9, tracking=True)
    assert meta["copilot_target"]["box"] == [410, 100, 510, 300]
    assert meta["copilot_target"]["label"] == "man in the red shirt"


@pytest.mark.parametrize("said", ["follow person 9", "Follow person #9", "follow person number nine",
                                  "follow target 9"])
async def test_follow_by_number_takes_that_box_and_never_searches_the_picture(rig, monkeypatch, said):
    from app.copilot import vision
    # The picture search would find the OTHER person.
    await follow_setup(rig, monkeypatch, [{"label": "person", "box": [98, 102, 203, 296]}])
    monkeypatch.setattr(vision, "ground", lambda frame, phrase: pytest.fail("searched the picture"))
    await service.handle_text(rig.s, said)
    c = card(rig)
    assert c["kind"] == "confirm" and c["candidates"][0]["box"] == [400.0, 100.0, 500.0, 300.0]
    assert rig.tel.calls == []
    await service.handle_text(rig.s, "yes")
    assert rig.tracker.locked == 9 and rig.tracker.tracking is True


@pytest.mark.parametrize("said", ["follow person 4", "follow car 9"])
async def test_follow_by_number_refuses_a_number_that_is_not_there(rig, monkeypatch, said):
    await follow_setup(rig, monkeypatch, [{"label": "person", "box": [98, 102, 203, 296]}])
    await service.handle_text(rig.s, said)
    assert last(rig)["status"] == "refused" and rig.tracker.locked is None and rig.tel.calls == []


async def test_follow_by_number_in_the_people_model(rig, monkeypatch):
    await follow_setup(rig, monkeypatch, [])
    picked = []
    rig.tracker.set_selected_person = lambda cid, pid: picked.append(pid)
    from app.sessions.models import AnalysisMode
    rig.s.mode = AnalysisMode("human-tracking")
    service.on_result("sess-1", "human-tracking", {"persons": [{"id": 4, "box": [400, 100, 500, 300]}]})
    await service.handle_text(rig.s, "follow person 4")
    await service.handle_text(rig.s, "yes")
    assert picked == [4] and rig.tracker.tracking is True and rig.tracker.locked is None
    assert service.state_payload("sess-1")["task"]["label"] == "person 4"


@pytest.mark.parametrize("said", ["follow person 1", "track person 1"])
async def test_a_number_answers_the_open_choice_not_the_tracker_id(rig, monkeypatch, said):
    await follow_setup(rig, monkeypatch, [{"label": "man", "box": [402, 98, 498, 305]},
                                          {"label": "man", "box": [98, 102, 203, 296]}])
    # Tracker ids the other way round from the card's numbers: 1 on the card
    # (left) is tracker id 2.
    feed(rig, [{"id": 2, "box": [100, 100, 200, 300]}, {"id": 1, "box": [400, 100, 500, 300]}])
    await service.handle_text(rig.s, "follow the person")
    await service.handle_text(rig.s, said)
    c = card(rig)
    assert c["kind"] == "confirm" and c["candidates"][0]["box"][0] == 100.0
    await service.confirm(rig.s, c["token"], True)
    assert rig.tracker.locked == 2


async def test_follow_several_matches_choose_then_confirm(rig, monkeypatch):
    await follow_setup(rig, monkeypatch, [{"label": "man", "box": [402, 98, 498, 305]},
                                          {"label": "man", "box": [98, 102, 203, 296]}])
    await service.handle_text(rig.s, "follow the man")
    c = card(rig)
    assert c["kind"] == "choose" and [x["index"] for x in c["candidates"]] == [1, 2]
    assert rig.tel.calls == []
    await service.handle_text(rig.s, "number two")
    c2 = card(rig)
    assert c2["kind"] == "confirm" and c2["candidates"][0]["box"][0] == 400.0
    await service.confirm(rig.s, c2["token"], True)
    assert rig.tracker.locked == 9 and rig.tracker.tracking


async def test_choose_with_a_bad_index_or_token_does_nothing(rig, monkeypatch):
    await follow_setup(rig, monkeypatch, [{"label": "man", "box": [402, 98, 498, 305]},
                                          {"label": "man", "box": [98, 102, 203, 296]}])
    await service.handle_text(rig.s, "follow the man")
    c = card(rig)
    await service.choose(rig.s, c["token"], 5)
    assert last(rig)["status"] == "refused"
    await service.choose(rig.s, "wrong", 1)
    assert last(rig)["status"] == "refused"
    assert rig.tracker.locked is None


async def test_follow_with_nothing_matched_says_so(rig, monkeypatch):
    await follow_setup(rig, monkeypatch, [])
    await service.handle_text(rig.s, "follow the woman in green")
    assert last(rig)["status"] == "refused" and "can't see" in last(rig)["text"]


async def test_follow_refused_when_offboard_is(rig, monkeypatch):
    await follow_setup(rig, monkeypatch, [{"label": "man", "box": [402, 98, 498, 305]}])
    await service.handle_text(rig.s, "follow the man")
    rig.tel.ok = False
    await service.handle_text(rig.s, "yes")
    assert rig.tracker.tracking is False and rig.tracker.locked is None
    assert service.state_payload("sess-1")["task"] is None


async def test_track_highlights_without_moving(rig, monkeypatch):
    await follow_setup(rig, monkeypatch, [{"label": "man", "box": [402, 98, 498, 305]}])
    await service.handle_text(rig.s, "track the man in red")
    assert rig.tel.calls == [] and rig.tracker.tracking is False and rig.tracker.locked is None
    assert service.state_payload("sess-1")["task"]["kind"] == "track"
    meta = feed(rig, [{"id": 9, "box": [400, 100, 500, 300]}])
    assert meta["copilot_target"]["box"] == [400, 100, 500, 300]
    meta = {"persons": []}
    service.on_result("sess-1", "person-tracking", meta, None, None)
    assert "copilot_target" in meta                     # last box, marked lost after a second


async def test_follow_switches_the_tracker_on_when_another_mode_runs(rig, monkeypatch):
    from app.events import telemetry_events
    import numpy as np
    from app.copilot import vision
    await on(rig)
    rig.s.mode = SimpleNamespace(value="manual-control")
    st = service.state("sess-1")
    st.frame, st.frame_t = np.zeros((720, 1280, 3), dtype=np.uint8), time.monotonic()
    switched = []

    async def switch(sio, sm, pool, session, old, new, sid):
        switched.append(new.value)
        feed(rig, [{"id": 3, "box": [10, 10, 60, 120]}])
        return True
    monkeypatch.setattr(telemetry_events, "apply_mode_switch", switch)
    vision.slot.set_for_tests(object())
    monkeypatch.setattr(vision, "ground", lambda f, p: [{"label": "man", "box": [12, 8, 62, 118]}])
    await service.handle_text(rig.s, "follow the man")
    assert switched == ["person-tracking"] and rig.s.mode.value == "person-tracking"
    assert card(rig)["candidates"][0]["box"] == [10.0, 10.0, 60.0, 120.0]
    assert {"mode": "person-tracking"} in rig.sio.of("mode_changed")


# ── survey ───────────────────────────────────────────────────────────────

@pytest.mark.parametrize("radius,alt", [(50, 30), (100, 40), (10, 5), (500, 120), (200, 20)])
def test_survey_waypoints(radius, alt):
    p = survey.plan(17.6, 78.1, radius, alt)
    spacing = 2 * alt * math.tan(math.radians(70) / 2) * 0.7
    assert p["spacing_m"] == pytest.approx(spacing, abs=0.1)
    n = math.ceil(2 * radius / spacing)
    assert p["lines"] == n
    wps = p["waypoints"]
    assert len(wps) in (2 * n, 2 * n - 1, 2 * n - 2)
    for w in wps:
        assert w["altitude"] == alt and w["type"] == "waypoint"
        assert survey.distance_m(17.6, 78.1, w["lat"], w["lng"]) <= radius + 0.5
    # Lines are `spacing` apart north-south, and alternate direction.
    norths = sorted({round((w["lat"] - 17.6) * survey.M_PER_DEG_LAT, 1) for w in wps})
    gaps = [b - a for a, b in zip(norths, norths[1:])]
    assert all(g == pytest.approx(spacing, abs=0.3) for g in gaps)
    if len(wps) >= 4:
        assert (wps[1]["lng"] - wps[0]["lng"]) * (wps[3]["lng"] - wps[2]["lng"]) < 0
    assert p["preview"]["area"]["radius_m"] == radius
    assert len(p["preview"]["waypoints"]) == len(wps)


def test_survey_at_30_metres_spaces_lines_about_29_metres():
    assert survey.line_spacing_m(30) == pytest.approx(29.4, abs=0.1)


async def test_survey_card_previews_then_uploads_through_the_gate_and_starts(rig, monkeypatch):
    from app.permits import service as permits
    await on(rig)
    gates = []
    real = permits.gate_upload

    async def gate(drone, wps, *, ack_orange, **kw):
        gates.append(ack_orange)
        return await real(drone, wps, ack_orange=ack_orange, **kw)
    monkeypatch.setattr(permits, "gate_upload", gate)
    monkeypatch.setattr("app.attachments.mission.prepare", _no_attachments)
    monkeypatch.setattr("app.planner.service.mark_uploaded_by_hash", _nothing)
    await service.handle_text(rig.s, "survey a 50 metre radius at 30 metres")
    c = card(rig)
    assert c["skill"] == "survey" and c["preview"]["area"]["radius_m"] == 50.0
    n = len(c["preview"]["waypoints"])
    await service.confirm(rig.s, c["token"], True)
    assert ("upload", n) in rig.tel.calls and "start_mission" in rig.tel.calls
    assert gates and not any(gates)                     # orange is never acked by voice
    assert service.state_payload("sess-1")["task"]["kind"] == "survey"


async def _no_attachments(*a, **k):
    return SimpleNamespace(by_wp={})


async def _nothing(*a, **k):
    return None


async def test_survey_over_an_orange_zone_without_a_permit_is_refused(rig):
    from app.zones import engine
    await on(rig)
    engine.set_zones([{"id": "o1", "name": "Campus", "zone_class": "orange",
                       "geometry": square(17.6, 78.1, 30.0)}])
    await service.handle_text(rig.s, "survey a 50 metre radius at 30 metres")
    assert last(rig)["status"] == "refused" and "orange" in last(rig)["text"]


# ── orbit ────────────────────────────────────────────────────────────────

async def test_orbit_around_the_drone_and_not_supported(rig):
    await on(rig)
    await service.handle_text(rig.s, "orbit here at 20 metres radius")
    c = card(rig)
    assert c["preview"]["area"]["radius_m"] == 20.0
    await service.confirm(rig.s, c["token"], True)
    assert ("orbit", 20.0, 2.0) in rig.tel.calls
    assert service.state_payload("sess-1")["task"]["kind"] == "orbit"

    async def none(*a):
        raise NotImplementedError
    rig.tel.do_orbit = none
    await service.handle_text(rig.s, "orbit here at 20 metres radius")
    await service.confirm(rig.s, card(rig)["token"], True)
    assert "does not support" in last(rig)["text"]


async def test_orbit_refuses_a_red_zone_inside_the_circle_or_on_the_way(rig):
    from app.zones import engine
    await on(rig)
    # A small no-fly box 8 m east of the drone: inside the 20 m orbit,
    # touching neither the circle nor its centre.
    lat, lng = survey.offset(17.6, 78.1, 8.0, 0.0)
    engine.set_zones([{"id": "r1", "name": "Mast", "zone_class": "red", "geometry": square(lat, lng, 2.0)}])
    await service.handle_text(rig.s, "orbit here at 20 metres radius")
    assert last(rig)["status"] == "refused"
    # The transit leg: a no-fly box between the drone and a far circle.
    mid = survey.offset(17.6, 78.1, 0.0, 150.0)
    far = survey.offset(17.6, 78.1, 0.0, 300.0)
    engine.set_zones([{"id": "r2", "name": "Tower", "zone_class": "red", "geometry": square(*mid, 10.0)}])
    assert await service._ring_reason(rig.s, far[0], far[1], 20.0, 30.0, from_point=(17.6, 78.1)) == "dest_red"
    assert await service._ring_reason(rig.s, far[0], far[1], 20.0, 30.0) is None


def test_audio_container_comes_from_the_file_not_the_client():
    from app.copilot import stt
    assert stt.container_of(b"\x1a\x45\xdf\xa3" + b"\0" * 8) == "matroska"
    assert stt.container_of(b"OggS" + b"\0" * 8) == "ogg"
    assert stt.container_of(b"RIFF\0\0\0\0WAVE") == "wav"
    assert stt.container_of(b"\0\0\0\x18ftypmp42") == "mov"
    for bad in (b"#EXTM3U\nhttp://example.com/x.ts", b"ffconcat version 1.0\nfile /etc/passwd", b"\0" * 16):
        with pytest.raises(stt.AudioError):
            stt.decode_audio(bad)


async def test_orbit_round_the_target_needs_its_position(rig):
    await on(rig)
    await service.handle_text(rig.s, "orbit the target at 30 metres radius")
    assert last(rig)["status"] == "refused" and "target is on the map" in last(rig)["text"]


# ── follow me ────────────────────────────────────────────────────────────

def test_standoff_point_is_ten_metres_from_the_pilot_on_the_drones_side():
    pilot = (17.6, 78.1)
    drone = survey.offset(17.6, 78.1, 0.0, 40.0)            # 40 m north
    lat, lng = service.standoff_point(*pilot, *drone)
    assert survey.distance_m(*pilot, lat, lng) == pytest.approx(10.0, abs=0.1)
    assert lat > pilot[0]


async def follow_me(rig):
    await on(rig)
    await service.handle_text(rig.s, "follow me")
    await service.handle_text(rig.s, "yes")
    assert service.state_payload("sess-1")["task"]["kind"] == "follow_me"


async def test_follow_me_repositions_at_most_once_a_second(rig):
    await follow_me(rig)
    pos = survey.offset(17.6, 78.1, 0.0, -50.0)              # pilot 50 m south
    await service.pilot_position(rig.s, {"lat": pos[0], "lon": pos[1], "accuracy_m": 5})
    gotos = [c for c in rig.tel.calls if isinstance(c, tuple) and c[0] == "goto"]
    assert len(gotos) == 1 and gotos[0][3] == 20.0           # altitude held
    assert survey.distance_m(pos[0], pos[1], gotos[0][1], gotos[0][2]) == pytest.approx(10, abs=0.5)
    await service.pilot_position(rig.s, {"lat": pos[0] + 0.0001, "lon": pos[1], "accuracy_m": 5})
    assert len([c for c in rig.tel.calls if isinstance(c, tuple) and c[0] == "goto"]) == 1
    # Coarse fixes are not steered by.
    service.state("sess-1").last_reposition = 0
    await service.pilot_position(rig.s, {"lat": pos[0] + 0.001, "lon": pos[1], "accuracy_m": 80})
    assert len([c for c in rig.tel.calls if isinstance(c, tuple) and c[0] == "goto"]) == 1


async def test_follow_me_stops_with_hold_when_the_position_stops(rig):
    await follow_me(rig)
    pos = survey.offset(17.6, 78.1, 0.0, -50.0)
    await service.pilot_position(rig.s, {"lat": pos[0], "lon": pos[1], "accuracy_m": 5})
    service.state("sess-1").pilot_pos["mono"] -= 6.0
    await service.tick_once("sess-1")
    assert service.state_payload("sess-1")["task"] is None
    assert "mode:HOLD" in rig.tel.calls
    assert "position stopped arriving" in last(rig)["text"]


async def test_follow_me_refuses_a_red_destination(rig, monkeypatch):
    from app.zones import engine
    await follow_me(rig)
    spot = survey.offset(17.6, 78.1, 0.0, -45.0)
    engine.set_zones([{"id": "r1", "name": "Hostel", "zone_class": "red",
                       "geometry": square(spot[0], spot[1], 15.0)}])
    pos = survey.offset(17.6, 78.1, 0.0, -50.0)
    await service.pilot_position(rig.s, {"lat": pos[0], "lon": pos[1], "accuracy_m": 5})
    assert not any(isinstance(c, tuple) and c[0] == "goto" for c in rig.tel.calls)
    assert service.state_payload("sess-1")["task"] is None


# ── tasks stop on their triggers ─────────────────────────────────────────

async def running_follow(rig, monkeypatch):
    await follow_setup(rig, monkeypatch, [{"label": "man", "box": [402, 98, 498, 305]}])
    await service.handle_text(rig.s, "follow the man")
    await service.handle_text(rig.s, "yes")
    assert rig.tracker.tracking
    rig.tel.calls.clear()


@pytest.mark.parametrize("trigger,holds", [
    ("takeover", False), ("pilot", False), ("link", False), ("zone_lock", False),
    ("off", True), ("hold", True), ("stop", True), ("cancel", True), ("mode", True),
    ("socket_gone", True), ("released", False),
])
async def test_follow_stops_on_each_trigger(rig, monkeypatch, trigger, holds):
    await running_follow(rig, monkeypatch)
    if trigger == "takeover":
        takeover.start("sess-1", "staff-1", user_id="u", username="staff", workspace_id=None)
        await service.on_takeover("sess-1")
    elif trigger == "pilot":
        rig.tel.pilot_has_control = True
        await service.on_pilot_override("sess-1")
    elif trigger == "link":
        rig.tel.is_connected = False
        service.on_telemetry("sess-1")
    elif trigger == "zone_lock":
        rig.s.zone_lock = True
        service.on_telemetry("sess-1")
    elif trigger == "off":
        await service.set_enabled(rig.s, False)
    elif trigger == "hold":
        await service.handle_text(rig.s, "hold")
    elif trigger == "stop":
        await service.handle_text(rig.s, "stop following")
    elif trigger == "cancel":
        await service.cancel(rig.s)
    elif trigger == "mode":
        await service.on_mode_changed("sess-1", "crowd-management")
    elif trigger == "socket_gone":
        await service.switch_off("sess-1", "page_lost", hold=True)
    elif trigger == "released":
        await service.on_link_released("sess-1")
    for _ in range(5):
        await asyncio.sleep(0)
    assert service.state_payload("sess-1")["task"] is None
    assert rig.tracker.tracking is False
    assert ("mode:HOLD" in rig.tel.calls) is holds


@pytest.mark.parametrize("busy", [False, True])
async def test_a_dropped_page_is_told_why_copilot_is_off(rig, monkeypatch, busy):
    if busy:
        await running_follow(rig, monkeypatch)
    else:
        await on(rig)
    assert await service.switch_off("sess-1", "page_lost", hold=True)
    assert not await service.switch_off("sess-1", "page_lost", hold=True)     # said once
    texts = [m["text"] for m in service.history_payload("sess-1")["messages"]]
    assert sum("Copilot switched off because this page lost" in t for t in texts) == 1
    assert not any("drone link" in t for t in texts)
    assert any(t.startswith("Stopped") and t.endswith("Holding.") for t in texts) is busy
    assert service.state_payload("sess-1")["enabled"] is False


async def test_orbit_ends_when_the_flight_mode_moves_on(rig):
    await on(rig)
    await service.handle_text(rig.s, "orbit here at 20 metres radius")
    await service.confirm(rig.s, card(rig)["token"], True)
    t = service.state("sess-1").task
    t.started -= 5
    rig.tel.snapshot.flight_mode.mode = "UNKNOWN"
    service.on_telemetry("sess-1")
    assert service.state("sess-1").task is not None       # the mode it orbits in, noted
    rig.tel.snapshot.flight_mode.mode = "POSCTL"
    service.on_telemetry("sess-1")
    for _ in range(5):
        await asyncio.sleep(0)
    assert service.state("sess-1").task is None and "mode:HOLD" not in rig.tel.calls


# ── status, count, describe without Claude ───────────────────────────────

async def test_status(rig):
    await on(rig)
    await service.handle_text(rig.s, "status")
    t = last(rig)["text"]
    assert "Battery 76 percent" in t and "20 metres" in t and "14 satellites" in t
    await service.handle_text(rig.s, "battery?")
    assert last(rig)["text"] == "Battery 76 percent, 15.2 volts."


async def test_count_uses_the_tracker_then_florence(rig, monkeypatch):
    import numpy as np
    from app.copilot import vision
    await on(rig)
    feed(rig, [{"id": 1, "box": [0, 0, 1, 1]}, {"id": 2, "box": [2, 2, 3, 3]}])
    await service.handle_text(rig.s, "how many people are there")
    assert last(rig)["text"] == "I count 2 people in view."
    st = service.state("sess-1")
    st.frame, st.frame_t = np.zeros((10, 10, 3), dtype=np.uint8), time.monotonic()
    vision.slot.set_for_tests(object())
    asked = []
    monkeypatch.setattr(vision, "ground",
                        lambda f, p, **kw: asked.append(kw) or [{"box": [0, 0, 1, 1]}] * 3)
    await service.handle_text(rig.s, "count the boats")
    assert last(rig)["text"] == "I count 3 boats in view."
    assert asked == [{"every": True}]          # counts ask for every instance


async def test_describe_uses_florence_without_a_key(rig, monkeypatch):
    import numpy as np
    from app.copilot import vision
    await on(rig)
    await service.handle_text(rig.s, "what do you see?")
    assert "start the video" in last(rig)["text"]
    st = service.state("sess-1")
    st.frame, st.frame_t = np.zeros((10, 10, 3), dtype=np.uint8), time.monotonic()
    vision.slot.set_for_tests(object())
    monkeypatch.setattr(vision, "caption", lambda f: "A road with two cars.")
    await service.handle_text(rig.s, "what do you see?")
    assert last(rig)["text"] == "A road with two cars."
    await service.handle_text(rig.s, "is anyone lying on the ground?")
    assert last(rig)["text"] == "Here is what I see: A road with two cars."


async def test_describe_with_a_key_sends_the_frame_to_claude(rig):
    import numpy as np
    await on(rig)
    client, m = fake_client(resp("end_turn", text("Nobody is lying down.")))
    service.set_planner_client(client)
    st = service.state("sess-1")
    st.frame, st.frame_t = np.zeros((720, 1920, 3), dtype=np.uint8), time.monotonic()
    await service.handle_text(rig.s, "is anyone lying on the ground?")
    assert last(rig)["text"] == "Nobody is lying down."
    img = m.calls[0]["messages"][0]["content"][0]
    assert img["type"] == "image"


def test_florence_box_parsing():
    from app.copilot import vision
    out = vision.parse_boxes({"bboxes": [[10, 20, 30, 40], [5, 5, 4, 4]], "labels": ["man", "x"]},
                             back=2.0, phrase="man")
    assert out == [{"label": "man", "box": [20.0, 40.0, 60.0, 80.0], "score": 1.0}]
    out = vision.parse_boxes({"bboxes": [[1, 1, 2, 2]], "bboxes_labels": ["<s>car</s>"]})
    assert out[0]["label"] == "car"
    assert vision.parse_boxes("not a dict") == []


def test_audio_decoding_rejects_empty_and_huge():
    from app.copilot import stt
    with pytest.raises(stt.AudioError):
        stt.decode_audio(b"")
    with pytest.raises(stt.AudioError):
        stt.decode_audio(b"x" * (stt.MAX_BYTES + 1))


def test_audio_decoding_reads_a_wav(tmp_path):
    import shutil
    import struct
    from app.copilot import stt
    if not shutil.which("ffmpeg"):
        pytest.skip("no ffmpeg")
    n = 16000
    pcm = b"".join(struct.pack("<h", int(8000 * math.sin(i / 10))) for i in range(n))
    wav = (b"RIFF" + struct.pack("<I", 36 + len(pcm)) + b"WAVEfmt " +
           struct.pack("<IHHIIHH", 16, 1, 1, 16000, 32000, 2, 16) + b"data" +
           struct.pack("<I", len(pcm)) + pcm)
    a = stt.decode_audio(wav)
    assert a.dtype.name == "float32" and abs(len(a) - n) < 200
    # What browsers record: webm/opus (Chrome), ogg/opus (Firefox), mp4/aac (Safari).
    import subprocess
    src = tmp_path / "a.wav"
    src.write_bytes(wav)
    for ext, codec, mime in (("webm", "libopus", "audio/webm"), ("ogg", "libopus", "audio/ogg"),
                             ("m4a", "aac", "audio/mp4")):
        out = tmp_path / f"a.{ext}"
        r = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", str(src),
                            "-c:a", codec, str(out)], capture_output=True)
        if r.returncode != 0:
            continue                      # this ffmpeg lacks the encoder
        a = stt.decode_audio(out.read_bytes(), mime=mime)
        assert abs(len(a) - n) < 2000, ext


# ── models unload after Copilot goes off ─────────────────────────────────

async def test_models_unload_after_the_last_session_switches_off(rig, monkeypatch):
    from app.copilot import models, stt, vision
    monkeypatch.setattr(service, "UNLOAD_AFTER_S", 0.01)
    stt.slot.set_for_tests(object())
    vision.slot.set_for_tests(object())
    await service.set_enabled(rig.s, True)
    await service.set_enabled(rig.s, False)
    for _ in range(500):
        await asyncio.sleep(0.01)
        if not stt.slot.loaded and not vision.slot.loaded:
            break
    assert not stt.slot.loaded and not vision.slot.loaded
    assert models.UNLOAD_AFTER_S == 600.0


async def test_state_payload_shape(rig):
    await service.set_enabled(rig.s, True)
    st = rig.sio.of("copilot_state")[-1]
    assert st["enabled"] is True and set(st["ready"]) == {"stt", "vision", "planner"}
    assert st["ready"]["planner"] == "local" and isinstance(st["ready"]["stt"], bool)
    assert st["task"] is None and isinstance(st["loading"], list)
    await service.set_enabled(rig.s, False)


# ── the real handlers ────────────────────────────────────────────────────

async def test_handlers_are_guarded_and_answer(live, monkeypatch):  # noqa: F811
    monkeypatch.setattr(service, "_warm", _no_warm)
    from test_live_scope import connect, errors, world
    w = await world(live)
    await connect(live, "v", w.vic[1])
    await connect(live, "hp", w.hp[1])
    h = live.sio.handlers["/"]
    await h["copilot_set"]("v", {"enabled": True})
    assert errors(live, "v")[-1]["event"] == "copilot_set"           # viewers do not command
    refused = live.rec.of("copilot_message", "v")[-1]
    assert refused["role"] == "system" and refused["status"] == "refused"
    await h["copilot_set"]("hp", {"enabled": True})
    assert live.rec.of("copilot_state", "hp")[-1]["enabled"] is True
    await h["copilot_text"]("hp", {"text": "land"})
    m = live.rec.of("copilot_message", "hp")[-1]
    assert m["status"] == "refused" and "no drone link" in m["text"]
    await h["copilot_sync"]("hp", {})
    hist = live.rec.of("copilot_history", "hp")[-1]
    assert hist["messages"][-1]["id"] == m["id"]
    await h["copilot_confirm"]("hp", {"token": "nope", "accept": True})
    assert live.rec.of("copilot_message", "hp")[-1]["status"] == "refused"
    await h["copilot_set"]("hp", {"enabled": False})
    assert live.rec.of("copilot_state", "hp")[-1]["enabled"] is False
    service.reset_for_tests()


from test_live_scope import live  # noqa: E402,F401  (fixture)


def test_steady_noise_is_not_speech_and_repeats_are_dropped():
    import numpy as np
    from app.copilot import stt
    rng = np.random.default_rng(1)
    t = np.arange(16000 * 2) / 16000
    assert not stt.has_speech((rng.standard_normal(t.size) * 0.03).astype(np.float32))
    assert not stt.has_speech((0.02 * np.sin(2 * np.pi * 50 * t)).astype(np.float32))
    # Syllable-like bursts with pauses between them are speech.
    bursts = np.where((t % 0.4) < 0.2, 0.2, 0.002) * np.sin(2 * np.pi * 220 * t)
    assert stt.has_speech(bursts.astype(np.float32))
    assert stt.looks_invented("What do you see, what do you see, what do you see, what do you see")
    assert stt.looks_invented("....")
    assert not stt.looks_invented("Take off to 10 metres.")
    assert not stt.looks_invented("Follow the man in the red shirt and take off to 15 metres.")


def test_quiet_audio_is_brought_up_and_padded():
    import numpy as np
    from app.copilot import stt
    a = (0.01 * np.sin(np.arange(16000) / 5)).astype(np.float32)
    out = stt.prepare(a)
    assert out.size == a.size + 2 * int(0.25 * 16000)
    assert 0.25 < float(np.max(np.abs(out))) <= 0.71


# Compass moves (SITL run 2026-12-18: "fly 200 metres north" was not understood).
@pytest.mark.parametrize("text,north,east", [
    ("Fly 200 metres north", 200.0, 0.0),
    ("Move 150 metres north", 150.0, 0.0),
    ("move north 150 m", 150.0, 0.0),
    ("go 50 m to the west", 0.0, -50.0),
    ("head south 30m", -30.0, 0.0),
])
def test_compass_moves_parse(text, north, east):
    from app.copilot.planner import parse_local
    p = parse_local(text)
    assert p is not None and p.skill == "move"
    assert p.args["north_m"] == north and p.args["east_m"] == east


def test_move_cannot_mix_relative_and_compass():
    from app.copilot import skills
    with pytest.raises(skills.ArgError):
        skills.validate("move", {"forward_m": 10, "right_m": 0, "north_m": 10, "east_m": 0})


# ── a missed reply comes back (SITL run 2026-12-18: "Battery?" got no answer) ──

async def test_a_reply_pushed_while_the_socket_was_away_comes_back_on_sync(rig):
    """The first answer was said to a socket that was going away (the
    session resumed on a new one a moment later, or the page's store reset
    on session_ready after the push). The client asks copilot_sync on every
    session_ready; the reply must be in what it gets back."""
    await service.set_enabled(rig.s, True)
    rig.s.socket_id = None                     # the push goes nowhere
    await service.handle_text(rig.s, "Battery?")
    assert rig.sio.of("copilot_message") == []
    rig.s.socket_id = "sock-2"                 # resumed on a new socket
    await service.sync(rig.s)
    assert rig.sio.of("copilot_state")[-1]["enabled"] is True
    h = rig.sio.of("copilot_history")[-1]
    said = [(m["role"], m["text"]) for m in h["messages"]]
    assert said[0] == ("pilot", "Battery?")
    assert said[1][0] == "copilot" and "Battery 76 percent" in said[1][1]
    assert h["messages"][1]["speak"] is True and h["messages"][0]["speak"] is False


async def test_sync_keeps_card_outcomes_and_a_bounded_log(rig):
    await on(rig)
    await service.run_plan(rig.s, planner.Plan(skill="land"))
    c = card(rig)
    await service.confirm(rig.s, c["token"], False)
    for i in range(service.LOG_KEEP + 5):
        await service.say("sess-1", f"line {i}")
    await service.sync(rig.s)
    h = rig.sio.of("copilot_history")[-1]
    assert h["cards"][c["token"]]["status"] == "declined"
    assert len(h["messages"]) == service.LOG_KEEP
    assert h["messages"][-1]["text"] == f"line {service.LOG_KEEP + 4}"


async def test_sync_of_a_session_without_copilot_is_empty(rig):
    await service.sync(rig.s)
    assert rig.sio.of("copilot_history")[-1] == {"messages": [], "cards": {}}


# ── phrase coverage: what the help text advertises, said the ways pilots say it ──

@pytest.mark.parametrize("said,skill,args", [
    # hold
    ("hold position", "hold", {}), ("Hold your position.", "hold", {}), ("please hold", "hold", {}),
    ("can you hold", "hold", {}), ("stay there", "hold", {}), ("stay put", "hold", {}),
    ("stop right there", "hold", {}), ("Stop the drone!", "hold", {}), ("pause", "hold", {}),
    ("Hey Hyrak, hover here", "hold", {}), ("brake", "hold", {}),
    # land
    ("land now", "land", {}), ("Land right now!", "land", {}), ("please land", "land", {}),
    ("could you land the drone", "land", {}), ("land immediately", "land", {}),
    ("bring it down", "land", {}), ("come down and land", "land", {}), ("touch down", "land", {}),
    # come back
    ("go back home", "return_home", {}), ("come back", "return_home", {}),
    ("Come back home please.", "return_home", {}), ("return to base", "return_home", {}),
    ("return to launch", "return_home", {}), ("fly home", "return_home", {}),
    ("head home", "return_home", {}), ("bring it home", "return_home", {}),
    ("bring the drone back", "return_home", {}), ("R.T.L.", "return_home", {}),
    ("can you come back home", "return_home", {}),
    # take off
    ("take off to ten metres", "takeoff", {"altitude_m": 10.0}),
    ("Take off to 10 meters.", "takeoff", {"altitude_m": 10.0}),
    ("take-off to 12 m", "takeoff", {"altitude_m": 12.0}),
    ("please take off to twenty metres", "takeoff", {"altitude_m": 20.0}),
    ("can you take off", "takeoff", {}),
    ("take off and hover at 10 metres", "takeoff", {"altitude_m": 10.0}),
    ("launch to 20 m", "takeoff", {"altitude_m": 20.0}),
    # altitude
    ("go up five meters", "change_altitude", {"delta_m": 5.0}),
    ("Could you go up by 3 m?", "change_altitude", {"delta_m": 3.0}),
    ("go higher by 5 metres", "change_altitude", {"delta_m": 5.0}),
    ("climb ten metres please", "change_altitude", {"delta_m": 10.0}),
    ("go down by 2 m", "change_altitude", {"delta_m": -2.0}),
    ("descend to 15 metres", "change_altitude", {"altitude_m": 15.0}),
    ("go to an altitude of thirty metres", "change_altitude", {"altitude_m": 30.0}),
    ("set altitude to 40", "change_altitude", {"altitude_m": 40.0}),
    ("go higher", "change_altitude", {}),                 # the argument check asks how far
    # moves
    ("go forward ten meters", "move", {"forward_m": 10.0, "right_m": 0.0}),
    ("please move forward 10 metres", "move", {"forward_m": 10.0, "right_m": 0.0}),
    ("can you move left 5 metres", "move", {"forward_m": 0.0, "right_m": -5.0}),
    ("fly 30 m to the left", "move", {"forward_m": 0.0, "right_m": -30.0}),
    ("go backwards five m", "move", {"forward_m": -5.0, "right_m": 0.0}),
    # stops of a task
    ("stop following me", "stop_task", {}), ("cancel the task", "stop_task", {}),
    ("stop orbiting", "stop_task", {}), ("end the survey", "stop_task", {}),
    # status, by topic
    ("What's the battery?", "status", {"topic": "battery"}),
    ("what's my battery", "status", {"topic": "battery"}),
    ("how's the battery", "status", {"topic": "battery"}),
    ("battery level", "status", {"topic": "battery"}),
    ("what's my altitude", "status", {"topic": "altitude"}),
    ("how high are we", "status", {"topic": "altitude"}),
    ("altitude?", "status", {"topic": "altitude"}),
    ("what's my speed", "status", {"topic": "speed"}),
    ("how fast are we going", "status", {"topic": "speed"}),
    ("what's the distance home", "status", {"topic": "home"}),
    ("distance to home", "status", {"topic": "home"}),
    ("how far am I from home?", "status", {"topic": "home"}),
    ("how far is home", "status", {"topic": "home"}),
    ("where is home", "status", {"topic": "home"}),
    ("how many satellites", "status", {"topic": "gps"}),
    ("what mode are we in", "status", {"topic": "mode"}),
    ("give me a status report", "status", {"topic": "all"}),
    ("sitrep", "status", {"topic": "all"}),
])
def test_local_parser_understands_common_variants(said, skill, args):
    p = parse_local(said)
    assert p is not None, said
    assert (p.skill, p.args) == (skill, args), said


def test_help_is_answered_locally():
    p = parse_local("what can you do?")
    assert p is not None and p.skill is None and "battery" in p.reply
    assert "\u2014" not in planner.HELP and len(planner.NOT_UNDERSTOOD) < 130


@pytest.mark.parametrize("said", ["stay with me", "count the people", "what do you see"])
def test_variants_do_not_steal_other_skills(said):
    assert parse_local(said).skill in ("follow", "count", "describe")


def test_status_topic_is_validated():
    assert skills.validate("status", {}) == {"topic": "all"}
    assert skills.validate("status", {"topic": "Battery"}) == {"topic": "battery"}
    assert skills.validate("status", {"topic": "weather"}) == {"topic": "all"}


@pytest.mark.parametrize("topic,expect", [
    ("battery", "Battery 76 percent, 15.2 volts."),
    ("altitude", "Altitude 20 metres above home."),
    ("speed", "Ground speed 4.2 metres a second."),
    ("home", "Home is 111 metres away, to the south."),
    ("gps", "GPS 14 satellites, a 3D fix."),
    ("mode", "Mode hold, flying."),
])
async def test_status_answers_one_topic_with_units(rig, topic, expect):
    await on(rig)
    rig.tel.snapshot.groundspeed_m_s = 4.2
    rig.tel.snapshot.home_lat, rig.tel.snapshot.home_lng = 17.599, 78.1
    t = service.status_text("sess-1", topic)
    assert t == expect
    assert len(t) <= 120


async def test_status_without_readings_says_so_plainly(rig):
    await on(rig)
    rig.tel.snapshot.battery = SimpleNamespace(remaining_percent=float("nan"), voltage_v=0.0)
    rig.tel.snapshot.home_lat = rig.tel.snapshot.home_lng = 0.0
    assert service.status_text("sess-1", "battery") == "No battery reading yet."
    assert service.status_text("sess-1", "home") == "I don't know where home is yet."
    rig.tel.snapshot.flight_mode.mode = "POSCTL"
    assert "mode position" in service.status_text("sess-1")
    assert "nan" not in service.status_text("sess-1").lower()
    rig.tel.is_connected = False
    assert service.status_text("sess-1", "battery") == "No drone is linked, so I have no readings."


async def test_yes_or_cancel_with_nothing_open(rig):
    await on(rig)
    await service.handle_text(rig.s, "cancel")
    assert last(rig)["text"] == "There is nothing to cancel."
    await service.handle_text(rig.s, "yes")
    assert "no plan waiting" in last(rig)["text"]
    await service.run_plan(rig.s, planner.Plan(skill="land"))
    c = card(rig)
    await service.tick_once("sess-1", now=c["expires_at"] + 0.1)
    await service.handle_text(rig.s, "yes")
    assert "ran out" in last(rig)["text"] and "mode:LAND" not in rig.tel.calls


# ── every reply reflects what really happened ────────────────────────────

@pytest.mark.parametrize("skill,args,attr", [
    ("change_altitude", {"delta_m": 5.0}, "goto_altitude"),
    ("move", {"forward_m": 20.0, "right_m": 0.0}, "goto_custom_rtl"),
    ("orbit", {"radius_m": 20.0}, "do_orbit"),
])
async def test_a_refusal_after_the_ack_is_never_reported_as_done(rig, skill, args, attr):
    await on(rig)
    rig.tel.ok = False
    rig.tel.last_action_error = "Reposition is outside geofence"
    await service.run_plan(rig.s, planner.Plan(skill=skill, args=args))
    c = card(rig)
    await service.confirm(rig.s, c["token"], True)
    up = rig.sio.of("copilot_card_update")[-1]
    assert up["status"] == "refused" and "geofence" in up["message"]
    m = last(rig)
    assert m["status"] == "refused" and "geofence" in m["text"]
    assert not any(w in m["text"] for w in ("Moving", "Going to", "Orbiting"))
    assert service.state("sess-1").task is None


@pytest.mark.parametrize("skill", ["land", "return_home", "takeoff"])
async def test_a_refused_action_says_why_in_plain_words(rig, monkeypatch, skill):
    await on(rig)
    if skill == "takeoff":
        rig.tel.snapshot.flight_mode.is_in_air = False

    async def refused(session, tel, action, data=None):
        if action == "arm":
            return {"ok": True}
        return {"ok": False, "error": f"{action} failed: <AioRpcError status=StatusCode.UNAVAILABLE>"}
    monkeypatch.setattr(service, "_guarded_action", refused)
    await service.run_plan(rig.s, planner.Plan(skill=skill, args=EXAMPLE[skill]))
    await service.confirm(rig.s, card(rig)["token"], True)
    m = last(rig)
    assert m["status"] == "refused" and "did not accept the command" in m["text"]
    assert "Rpc" not in m["text"] and "StatusCode" not in m["text"]
    assert not m["text"].startswith(("Landing", "Returning", "Taking off"))


async def test_hold_that_fails_says_so(rig, monkeypatch):
    await on(rig)

    async def refused(session, tel, action, data=None):
        return {"ok": False, "error": "Command denied"}
    monkeypatch.setattr(service, "_guarded_action", refused)
    await service.handle_text(rig.s, "hold")
    assert last(rig)["text"] == "Hold failed: Command denied." and last(rig)["status"] == "error"


async def test_capped_takeoff_says_the_altitude_it_really_flies_to(rig, monkeypatch):
    await on(rig)
    rig.tel.snapshot.flight_mode.is_in_air = False

    async def capped(session, tel, action, data=None):
        return {"ok": True, "altitude": 1.5} if action == "takeoff" else {"ok": True}
    monkeypatch.setattr(service, "_guarded_action", capped)
    await service.run_plan(rig.s, planner.Plan(skill="takeoff", args={"altitude_m": 15.0}))
    await service.confirm(rig.s, card(rig)["token"], True)
    assert last(rig)["text"] == "Taking off to 1.5 metres, the indoor limit, not 15."


async def test_an_internal_error_is_not_read_out(rig, monkeypatch):
    await on(rig)

    async def boom(*a, **k):
        raise KeyError("_lat")
    monkeypatch.setattr(service, "_dispatch", boom)
    await service.run_plan(rig.s, planner.Plan(skill="land"))
    m = last(rig)
    assert m["status"] == "error" and "KeyError" not in m["text"] and "_lat" not in m["text"]


@pytest.mark.parametrize("raw,said", [
    ("Blocked - inside NO-FLY (red) zone: Airport", "Blocked - inside NO-FLY (red) zone: Airport"),
    ("Arm the drone first", "Arm the drone first"),
    ("takeoff failed: <_MultiThreadedRendezvous of RPC that terminated>", "the drone did not accept the command"),
    ("ValueError: could not convert", "the drone did not accept the command"),
    ("", "the drone did not accept the command"),
])
def test_plain_reasons(raw, said):
    assert service.plain(raw) == said


# ── plan cards stay honest ───────────────────────────────────────────────

async def test_a_second_yes_to_an_answered_card_does_nothing(rig):
    await on(rig)
    await service.run_plan(rig.s, planner.Plan(skill="land"))
    c = card(rig)
    await service.confirm(rig.s, c["token"], True)
    n_msgs, n_ups = len(rig.sio.of("copilot_message")), len(rig.sio.of("copilot_card_update"))
    await service.confirm(rig.s, c["token"], True)         # the click after the spoken yes
    assert rig.tel.calls.count("mode:LAND") <= 1
    assert len(rig.sio.of("copilot_message")) == n_msgs
    assert len(rig.sio.of("copilot_card_update")) == n_ups   # "done" is not overwritten by "expired"


async def test_an_open_card_expires_when_a_guard_starts_failing(rig):
    await on(rig)
    await service.run_plan(rig.s, planner.Plan(skill="return_home"))
    c = card(rig)
    await service.tick_once("sess-1", now=time.time())
    assert service.state("sess-1").card is not None         # nothing changed: still open
    rig.tel.pilot_has_control = True
    await service.tick_once("sess-1", now=time.time())
    assert service.state("sess-1").card is None
    up = rig.sio.of("copilot_card_update")[-1]
    assert up["token"] == c["token"] and up["status"] == "expired" and "sticks" in up["message"]
    assert "Plan cancelled" in last(rig)["text"]


async def test_a_plan_made_where_the_drone_no_longer_is_is_not_run(rig):
    await on(rig)
    await service.run_plan(rig.s, planner.Plan(skill="move", args={"forward_m": 20.0, "right_m": 0.0}))
    c = card(rig)
    rig.tel.snapshot.position.latitude_deg += 30 / 111_320.0          # drifted 30 m north
    await service.confirm(rig.s, c["token"], True)
    assert not any(isinstance(x, tuple) and x[0] == "goto" for x in rig.tel.calls)
    assert rig.sio.of("copilot_card_update")[-1]["status"] == "expired"
    assert "moved" in last(rig)["text"]


async def test_a_relative_move_is_stale_once_the_drone_turns(rig):
    await on(rig)
    await service.run_plan(rig.s, planner.Plan(skill="move", args={"forward_m": 20.0, "right_m": 0.0}))
    rig.tel.snapshot.heading_deg = 180.0
    await service.tick_once("sess-1", now=time.time())
    assert service.state("sess-1").card is None and "turned" in last(rig)["text"]


@pytest.mark.parametrize("said", ["cancel", "no", "never mind", "abort"])
async def test_typed_cancel_declines_the_open_card(rig, said):
    await on(rig)
    await service.handle_text(rig.s, "land")
    c = card(rig)
    await service.handle_text(rig.s, said)
    assert rig.sio.of("copilot_card_update")[-1] == {"token": c["token"], "status": "declined",
                                                     "message": "Cancelled. Nothing was done."}
    await service.confirm(rig.s, c["token"], True)
    assert "mode:LAND" not in rig.tel.calls


async def test_stop_during_a_card_holds_and_closes_it(rig):
    await on(rig)
    await service.handle_text(rig.s, "go forward 20 metres")
    c = card(rig)
    await service.handle_text(rig.s, "stop")
    assert service.state("sess-1").card is None and "mode:HOLD" in rig.tel.calls
    await service.confirm(rig.s, c["token"], True)
    assert not any(isinstance(x, tuple) and x[0] == "goto" for x in rig.tel.calls)


# ── refusals in a pilot's words ──────────────────────────────────────────

def test_every_reason_is_plain_words():
    for code, text in skills.REASONS.items():
        assert "_" not in text and text == text.strip() and not text.endswith("."), code


@pytest.mark.parametrize("said", ["come back", "go forward 20 metres", "go up 5 metres",
                                  "orbit here at 20 metres radius"])
async def test_no_gps_is_said_plainly_before_any_card(rig, said):
    await on(rig)
    rig.tel.snapshot.position.latitude_deg = rig.tel.snapshot.position.longitude_deg = 0.0
    await service.handle_text(rig.s, said)
    m = last(rig)
    assert m["status"] == "refused" and "no GPS position yet" in m["text"] and "card" not in m
    assert service.state("sess-1").card is None


async def test_no_link_and_on_the_ground_are_said_plainly(rig):
    await on(rig)
    rig.tel.is_connected = False
    await service.handle_text(rig.s, "land")
    assert last(rig)["text"] == "I can't land: there is no drone link."
    rig.tel.is_connected = True
    rig.tel.snapshot.flight_mode.is_in_air = False
    rig.tel.snapshot.flight_mode.is_armed = False
    await service.handle_text(rig.s, "come back")
    assert last(rig)["text"] == "I can't come back: the drone is not flying."


# ── voice on the ground unit: clip ids, its own take-off height, turning, plates ──

@pytest.mark.parametrize("said, args", [
    ("turn left 45", {"degrees": -45.0}),
    ("Turn to the right forty five degrees.", {"degrees": 45.0}),
    ("yaw 90 degrees", {"degrees": 90.0}),
    ("rotate 20 degrees to the left", {"degrees": -20.0}),
    ("turn around", {"degrees": 180.0}),
    ("face north east", {"heading_deg": 45.0}),
])
def test_turn_phrases(said, args):
    p = planner.parse_local(said)
    assert (p.skill, p.args) == ("yaw", args)


def test_head_north_is_not_a_turn():
    p = planner.parse_local("head north")
    assert p is None or p.skill != "yaw"


@pytest.mark.parametrize("args", [{}, {"degrees": 0}, {"degrees": 270}, {"heading_deg": 360},
                                  {"degrees": 10, "heading_deg": 10}])
def test_bad_turns_are_refused(args):
    with pytest.raises(skills.ArgError):
        skills.validate("yaw", args)


async def test_a_turn_is_confirmed_then_flown_from_the_heading_now(rig):
    await on(rig)                                            # heading 90
    await service.handle_text(rig.s, "turn left 45", clip="c-1")
    c = card(rig)
    assert c["skill"] == "yaw" and c["moves"] is True and c["title"] == "Turn left 45°"
    assert not rig.tel.calls
    await service.confirm(rig.s, c["token"], True)
    assert ("turn", 45.0) in rig.tel.calls


async def test_a_turn_card_goes_stale_when_the_drone_has_turned(rig):
    await on(rig)
    await service.handle_text(rig.s, "turn right 45")
    rig.tel.snapshot.heading_deg = 180.0
    await service.confirm(rig.s, card(rig)["token"], True)
    assert not [c for c in rig.tel.calls if c[0] == "turn"]


async def test_the_clip_id_is_on_the_pilot_message_and_its_card_only(rig):
    await on(rig)
    await service.handle_text(rig.s, "land", clip="clip-7")
    pilot = [m for m in rig.sio.of("copilot_message") if m["role"] == "pilot"][-1]
    assert pilot["clip"] == "clip-7"
    assert card(rig)["clip"] == "clip-7" and last(rig)["clip"] == "clip-7"
    await service.handle_text(rig.s, "return home")          # no id sent: none echoed
    assert "clip" not in card(rig) and "clip" not in last(rig)
    await service.handle_text(rig.s, "land", clip="<bad id>")
    assert "clip" not in card(rig)


async def test_background_work_does_not_carry_the_clip(rig):
    seen = []

    async def later():
        seen.append(service._clip.get())
    token = service._clip.set("c-9")
    try:
        service._spawn(later())
        await asyncio.sleep(0)
    finally:
        service._clip.reset(token)
    assert seen == [None]


async def test_take_off_without_a_height_uses_the_clients_own_default(rig):
    await on(rig)
    rig.tel.snapshot.flight_mode.is_in_air = False
    await service.handle_text(rig.s, "take off", takeoff_default_m=2)
    assert card(rig)["args"]["altitude_m"] == 2.0
    await service.handle_text(rig.s, "take off to 15 metres", takeoff_default_m=2)
    assert card(rig)["args"]["altitude_m"] == 15.0
    assert service.clean_takeoff_default(500) is None and service.clean_takeoff_default("2") is None


async def test_plate_questions_use_the_trackers_reads(rig):
    await on(rig)
    st = service.state("sess-1")
    service.note_plates(st, {"vehicles": [
        {"track_id": 3, "type": "car", "color": "white", "plate": "TS09AB1234", "plate_strong": True},
        {"track_id": 4, "type": "truck", "color": "unknown", "plate": "TS0", "plate_strong": False},
        {"track_id": 5, "type": "car", "plate": None}]})
    assert service.plates_text(st) == "White car: TS09AB1234. truck: TS0, not certain."
    for p in st.plates.values():
        p["t"] -= 60
    assert service.plates_text(st) is None
    assert planner.parse_local("what is the number plate").skill == "describe"
    assert planner.parse_local("follow the car with the plate TS09").skill == "follow"
