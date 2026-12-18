"""Saved hand-drawn plans keep terrain follow and a custom return point
(found missing by the 2026-12-18 SITL run: a reloaded plan came back with
terrain follow off and its RTL point gone)."""
import pytest

from app.planner.service import clean_plan_options


def test_none_means_no_options():
    assert clean_plan_options(None) == {}


def test_terrain_follow_and_return_point_are_kept():
    out = clean_plan_options({"terrain_follow": True,
                              "return_point": {"lat": 17.59, "lng": 78.12, "altitude": 25}})
    assert out == {"terrain_follow": True,
                   "return_point": {"lat": 17.59, "lng": 78.12, "altitude": 25.0}}


def test_return_point_is_optional():
    assert clean_plan_options({"terrain_follow": False}) == {"terrain_follow": False}


@pytest.mark.parametrize("bad", [
    "yes",
    {"return_point": "home"},
    {"return_point": {"lat": 17.59}},
    {"return_point": {"lat": 91, "lng": 78.12, "altitude": 10}},
    {"return_point": {"lat": 17.59, "lng": 78.12, "altitude": 900}},
    {"return_point": {"lat": float("nan"), "lng": 78.12, "altitude": 10}},
])
def test_bad_input_is_refused(bad):
    with pytest.raises(ValueError):
        clean_plan_options(bad)
