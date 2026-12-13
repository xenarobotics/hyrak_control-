"""Rate adaptation of the follow controllers (HYRAK_FOLLOW_REF_HZ)."""
import pytest

from app.vision.controllers import PDController, VelocitySmoother


def _run_pd(hz, seconds=1.0):
    pd = PDController(kp=1.0, kd=2.0, max_output=100.0, deadband=0.0)
    out, n = 0.0, int(hz * seconds)
    for i in range(n + 1):
        t = i / hz
        out = pd.compute(0.5 * t, now=t)   # error ramps at 0.5 per second
    return out


def test_default_is_the_old_per_step_behaviour(monkeypatch):
    monkeypatch.delenv("HYRAK_FOLLOW_REF_HZ", raising=False)
    pd = PDController(kp=1.0, kd=2.0, max_output=100.0, deadband=0.0)
    assert pd.compute(0.1, now=0.0) == pytest.approx(0.1 + 2.0 * 0.1)
    assert pd.compute(0.3, now=5.0) == pytest.approx(0.3 + 2.0 * 0.2)
    sm = VelocitySmoother(alpha=0.4)
    sm.smooth({"f": 0.0}, now=0.0)
    assert sm.smooth({"f": 1.0}, now=9.0)["f"] == pytest.approx(0.4)


def test_pd_matches_old_behaviour_at_the_reference_rate(monkeypatch):
    monkeypatch.delenv("HYRAK_FOLLOW_REF_HZ", raising=False)
    old = _run_pd(30)
    monkeypatch.setenv("HYRAK_FOLLOW_REF_HZ", "30")
    assert _run_pd(30) == pytest.approx(old)


def test_pd_gives_the_same_output_at_any_rate(monkeypatch):
    monkeypatch.setenv("HYRAK_FOLLOW_REF_HZ", "30")
    assert _run_pd(10) == pytest.approx(_run_pd(30))
    assert _run_pd(60) == pytest.approx(_run_pd(30))


def test_pd_drops_the_derivative_across_a_pause(monkeypatch):
    monkeypatch.setenv("HYRAK_FOLLOW_REF_HZ", "30")
    pd = PDController(kp=1.0, kd=2.0, max_output=100.0, deadband=0.0)
    pd.compute(0.1, now=0.0)
    assert pd.compute(0.9, now=3.0) == pytest.approx(0.9)


def test_smoother_keeps_its_time_constant(monkeypatch):
    monkeypatch.setenv("HYRAK_FOLLOW_REF_HZ", "30")

    def settle(hz):
        sm = VelocitySmoother(alpha=0.4)
        out = sm.smooth({"f": 0.0}, now=0.0)
        for i in range(1, int(hz * 0.2) + 1):
            out = sm.smooth({"f": 1.0}, now=i / hz)
        return out["f"]

    assert settle(10) == pytest.approx(settle(30), abs=1e-6)
    assert settle(60) == pytest.approx(settle(30), abs=1e-6)
