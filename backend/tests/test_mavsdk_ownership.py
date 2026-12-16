"""Clearing a stale mavsdk_server must never end another backend's live link."""
import subprocess
import sys
import time

from app.telemetry.manager import TelemetryManager


def _alive(pid: int) -> bool:
    try:
        with open(f"/proc/{pid}/stat") as f:
            return f.read().rsplit(")", 1)[1].split()[0] != "Z"
    except OSError:
        return False


def test_another_backends_server_is_left_alone_and_ours_is_ended():
    tag = f"fake_mavsdk_{time.time_ns()}"
    sleeper = f"import time; time.sleep(60)  # {tag}"
    other = subprocess.Popen(
        [sys.executable, "-c",
         "import subprocess,sys,time;"
         f"p=subprocess.Popen([sys.executable,'-c',{sleeper!r}]);print(p.pid,flush=True);time.sleep(60)"],
        stdout=subprocess.PIPE, text=True)
    ours = subprocess.Popen([sys.executable, "-c", sleeper])
    theirs = int(other.stdout.readline())
    try:
        assert TelemetryManager._owned_by_another_backend(theirs)
        assert not TelemetryManager._owned_by_another_backend(ours.pid)
        TelemetryManager._kill_mavsdk_by_pattern(f"time.sleep.60.  # {tag}$")
        assert _alive(theirs)
        assert not _alive(ours.pid)
    finally:
        for p in (other, ours):
            p.kill()
        subprocess.run(["kill", "-9", str(theirs)], check=False)
