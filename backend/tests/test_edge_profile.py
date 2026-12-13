"""The edge profile (HYRAK_PROFILE=edge) must build the server with the
torch-based AI stack absent: the handheld ground unit and the offline desktop
have none of it installed. Run in a subprocess so the import blocker cannot
leak into other tests' sys.modules."""

import json
import os
import subprocess
import sys
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]

_PROBE = r"""
import importlib.abc, json, sys
HEAVY = {"torch", "torchvision", "ultralytics", "fast_alpr", "transformers",
         "timm", "open3d", "boxmot", "onnxruntime", "depth_anything_3"}
class Block(importlib.abc.MetaPathFinder):
    def find_spec(self, name, path, target=None):
        if name.split(".")[0] in HEAVY:
            raise ImportError("blocked " + name)
sys.meta_path.insert(0, Block())
from app.server import create_app
app = create_app()
fa = getattr(app, "other_asgi_app", app)
# This FastAPI wraps included routers, so read paths from the schema.
paths = sorted(fa.openapi()["paths"])
from app.config import get_settings
print(json.dumps({"paths": paths, "device": get_settings().device,
                  "heavy": sorted(m for m in sys.modules if m.split(".")[0] in HEAVY)}))
"""


def _run(profile: str) -> dict:
    env = {**os.environ, "HYRAK_PROFILE": profile}
    out = subprocess.run([sys.executable, "-c", _PROBE], cwd=BACKEND, env=env,
                         capture_output=True, text=True, timeout=180)
    assert out.returncode == 0, out.stderr[-2000:]
    return json.loads(out.stdout.strip().splitlines()[-1])


def test_edge_builds_without_the_ai_stack():
    r = _run("edge")
    assert r["heavy"] == []
    assert r["device"] == "cpu"
    paths = r["paths"]
    # Kept: sign-in and the flight/mission API.
    assert any(p.startswith("/api/auth") for p in paths)
    assert any("mission" in p for p in paths)
    # Left out: cloud-only and AI routes.
    assert not any(p.startswith("/api/avoidance") for p in paths)
    assert not any(p.startswith("/api/reconstruction") for p in paths)
    assert not any(p.startswith("/api/models") for p in paths)
