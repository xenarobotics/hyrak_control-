# Device sync (handheld ground unit, offline desktop)

Status: design agreed by the owner on 2026-12-13 ("the data will sync once
there is internet back"). Nothing built yet.

Each device (Hyrak Interact handheld, the desktop app on a PC) runs the edge
profile with its own Postgres. It flies and plans offline, and syncs with the
cloud when the internet returns. Every table has one owner, so the two sides
rarely edit the same row.

## 1. Cloud owns it, device keeps a read-only copy

users (no password hashes), workspaces, memberships, zones, map_features,
route_profiles, permits, drones, drone_attachments, pads, models (names and
versions only, no weights).

- Pulled on connect and every 5 minutes while online. A pull replaces the
  device's copy for the device's workspace.
- Zones change only online (owner, 2026-12-13). Flying offline uses the last
  copy, and Fly shows its age ("Zones from 3 days ago").

## 2. Device creates it, cloud collects it

flights, flight_samples, avoidance_events, known_obstacles, tasks,
task_events, audit_events.

- Append only: rows are never edited after the fact, so there are no
  conflicts.
- Every row carries `origin_device` and a sync state (`pending`, `sent`).
  String ids are UUIDs already, so they are kept. Integer ids
  (flight_samples, task_events) are reassigned by the cloud; their parent's
  UUID is what links them.
- Uploaded in order, in batches, oldest first. A batch is marked `sent` only
  after the cloud confirms it, so a drop mid-upload resends the batch; the
  cloud ignores rows it already has.

## 3. Edited on both sides: missions

- Every mission gets a `version` (count of saves) and `base_version` (the
  version it was edited from).
- On sync, if the cloud still holds `base_version`, the device's copy wins.
- If both changed it while apart, the cloud keeps both: the device's copy is
  saved as "<name> (edited on <device>)" and Plan shows both for the operator
  to pick. Nothing is overwritten silently.

## 4. Never leaves the cloud

persons, person_faces, person_sightings, plate_events, crowd_snapshots,
crowd_alerts, map_sightings, auth_tokens, password_resets, invites, api_keys.
AI is cloud-only, and face and plate data is sensitive.

## 5. Signing in offline

- A device is linked once while online: a signed-in user approves it, and the
  cloud issues a device key (stored on the device, revocable from Console).
- The device keeps the users of its workspace (from 1) with a short-lived
  offline grant per user, so the operator signs in without internet.
- Losing a unit: revoke its key in Console; on its next connect it is
  refused and its local sign-ins stop.

## Build order

1. Device link and device key (cloud side + Console revoke).
2. Pull of section 1 for the device's workspace.
3. Upload of section 2 (sync state columns, batch endpoint).
4. Missions with versions (section 3) and the conflict view in Plan.
5. Offline sign-in (section 5).
