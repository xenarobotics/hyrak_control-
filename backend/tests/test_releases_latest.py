"""/releases/latest/<platform> redirects to the installer the manifest names."""
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.releases import latest_file, register_releases_routes


def _client(tmp_path):
    app = FastAPI()
    register_releases_routes(app, tmp_path)
    return TestClient(app, follow_redirects=False)


def test_latest_redirects_to_the_manifest_installer(tmp_path):
    (tmp_path / "latest.yml").write_text(
        "version: 0.1.59\nfiles:\n  - url: HYRAK-Setup-0.1.59.exe\n    size: 3\npath: HYRAK-Setup-0.1.59.exe\n")
    (tmp_path / "HYRAK-Setup-0.1.59.exe").write_bytes(b"exe")
    (tmp_path / "HYRAK-Setup-0.1.59.exe.blockmap").write_bytes(b"x")
    r = _client(tmp_path).get("/releases/latest/windows")
    assert r.status_code == 302
    assert r.headers["location"] == "/releases/HYRAK-Setup-0.1.59.exe"
    assert r.headers["cache-control"] == "no-store"


def test_latest_picks_the_arch(tmp_path):
    (tmp_path / "latest-mac.yml").write_text(
        "version: 1\nfiles:\n  - url: HYRAK-1-arm64.dmg\n  - url: HYRAK-1-x64.dmg\n")
    (tmp_path / "HYRAK-1-arm64.dmg").write_bytes(b"a")
    (tmp_path / "HYRAK-1-x64.dmg").write_bytes(b"b")
    assert latest_file(tmp_path, "mac-arm64") == "HYRAK-1-arm64.dmg"
    assert latest_file(tmp_path, "mac-x64") == "HYRAK-1-x64.dmg"


def test_latest_404s(tmp_path):
    c = _client(tmp_path)
    assert c.get("/releases/latest/windows").status_code == 404          # no manifest
    assert c.get("/releases/latest/amiga").status_code == 404            # unknown platform
    (tmp_path / "latest-linux.yml").write_text("version: 1\npath: HYRAK-1.AppImage\n")
    assert c.get("/releases/latest/linux").status_code == 404            # file missing
    (tmp_path / "latest-linux.yml").write_text("version: 1\npath: ../../etc/passwd.AppImage\n")
    assert c.get("/releases/latest/linux").status_code == 404            # escape refused


def test_files_still_served(tmp_path):
    (tmp_path / "latest.yml").write_text("version: 1\n")
    assert _client(tmp_path).get("/releases/latest.yml").status_code == 200
