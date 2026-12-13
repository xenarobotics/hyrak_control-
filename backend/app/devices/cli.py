"""
Link this device to the cloud, once, while online (docs/redesign/SYNC.md).

    python -m app.devices.cli link --name "Unit 1" --kind handheld [--workspace ID]
    python -m app.devices.cli status

`link` asks for a cloud account that may manage the workspace's drones (the
password is typed, never stored or passed on the command line), creates the
device in the cloud, and writes the device key to DEVICE_KEY_FILE with mode
600. The cloud sign-in is ended straight after. Run it as the user the
server runs as, so the server can read the key.
"""
from __future__ import annotations

import argparse
import getpass
import os
import sys

import httpx

from app.config import get_settings


def _link(args) -> int:
    s = get_settings()
    cloud = (args.cloud or s.cloud_url).rstrip("/")
    key_file = s.device_key_file
    if key_file.exists() and not args.force:
        print(f"Already linked ({key_file}). Use --force to link again.")
        return 1
    login = input(f"Cloud account at {cloud}: ").strip()
    password = getpass.getpass("Password: ")
    with httpx.Client(timeout=30.0) as c:
        r = c.post(f"{cloud}/api/auth/login",
                   json={"login": login, "password": password, "label": "device link"})
        password = ""
        if r.status_code != 200:
            print(f"Sign-in refused ({r.status_code}).")
            return 1
        token = r.json()["token"]
        auth = {"Authorization": f"Bearer {token}"}
        try:
            body = {"name": args.name, "kind": args.kind}
            if args.workspace:
                body["workspace_id"] = args.workspace
            r = c.post(f"{cloud}/api/devices", json=body, headers=auth)
            if r.status_code != 200:
                print(f"Linking refused ({r.status_code}): {r.json().get('detail', '')}")
                return 1
            out = r.json()
        finally:
            c.post(f"{cloud}/api/auth/logout", headers=auth)
    key_file.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(key_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(out["key"] + "\n")
    d = out["device"]
    print(f"Linked '{d['name']}' ({d['kind']}) to workspace {d['workspace_id']}.")
    print(f"Key saved to {key_file}. Revoke it from the Console if this unit is lost.")
    return 0


def _status(_args) -> int:
    s = get_settings()
    key = s.device_key_file.read_text().strip() if s.device_key_file.exists() else None
    if not key:
        print("Not linked.")
        return 1
    r = httpx.get(f"{s.cloud_url.rstrip('/')}/api/devices/me",
                  headers={"X-Device-Key": key}, timeout=15.0)
    if r.status_code == 200:
        d = r.json()["device"]
        print(f"Linked: '{d['name']}' ({d['kind']}), workspace {d['workspace_id']}.")
        return 0
    print(f"The cloud refused this key ({r.status_code}): not linked or revoked.")
    return 1


def main(argv=None) -> int:
    p = argparse.ArgumentParser(prog="app.devices.cli")
    sub = p.add_subparsers(dest="cmd", required=True)
    lk = sub.add_parser("link", help="link this device to the cloud")
    lk.add_argument("--name", required=True)
    lk.add_argument("--kind", choices=["handheld", "desktop"], required=True)
    lk.add_argument("--workspace", help="workspace id (default: the platform workspace)")
    lk.add_argument("--cloud", help="cloud URL (default: CLOUD_URL setting)")
    lk.add_argument("--force", action="store_true", help="replace an existing key")
    lk.set_defaults(fn=_link)
    st = sub.add_parser("status", help="check the key with the cloud")
    st.set_defaults(fn=_status)
    args = p.parse_args(argv)
    return args.fn(args)


if __name__ == "__main__":
    sys.exit(main())
