# Hyrak Autonomy redesign: proposal

Status: DRAFT for the owner's approval, 2026-12-13. Nothing here is built.
Checkpoint of the app before this work: tag `checkpoint/pre-redesign-2026-12-13`.
Branch for the work: `redesign/autonomy` (worktree `~/hyrak-autonomy`).

Inputs: the owner's brief (2026-12-13), a UX audit and an architecture audit of
this repo (both 2026-12-13, read-only), the pitch-deck session (company view)
and the ground-unit bench session (handheld facts).

## 1. Goal

One product, Hyrak Autonomy, that looks and behaves the same on four surfaces:

| Surface | Screen and input | Internet |
|---|---|---|
| Browser | any, mouse or touch | required |
| Desktop app (Linux, Windows) | laptop, mouse, touch (Surface) | only for AI, 3D maps, sync |
| Handheld (Hyrak Interact) | 11 inch, 1280x800 dp, touch plus sticks, nav stick, dial | only for AI, 3D maps, sync |
| Station (later) | 24 to 27 inch | none: AI runs on site |

Offline on desktop and handheld means everything QGroundControl does: fly,
telemetry, plan and upload missions, parameters, tuning, calibration, OSD,
logs, firmware. Features that need a connection say so, in place, calmly.

Second goal: far simpler to use. Fewer places, fewer words, faster feel.

## 2. What the audits found (short)

- 10 rail items and about 75 second-level places. Two flight pages (`/fly`,
  `/command`). Connect is offered in 8 places, avoidance in 5, video source in 4.
- Two UI modes (Normal, Dev) that are in effect two products.
- About 20,000 words of UI text; one tooltip is 450 words. "Connect a drone"
  style sentences appear over 100 times.
- 60 to 90 percent of controls are under 44 px. 714 hover-only hints. No
  focus navigation for a stick or dial.
- 12 font sizes, 14 radii, 104 hard-coded colours, 2,281 inline styles, five
  different looks, four ways of building a dialog.
- Ten large components re-render on every telemetry message.
- Everything flies through the cloud server, the desktop app loads the live
  website, and the server cannot start without the AI libraries. So nothing
  works offline. Sessions do not record a device type.

## 3. Architecture: one core, three places to run it

Keep the existing Python flight code (about 17k lines, proven in flight) and
make it run in profiles:

| Profile | Runs on | Contains |
|---|---|---|
| edge | desktop app, handheld | link, vehicle core, sessions, local data. No AI. |
| station | Hyrak Station | everything, AI on local GPUs |
| cloud | Hyrak Cloud | everything, plus platform (workspaces, fleet, admin) |

Layers, lowest first: link, vehicle core (telemetry, commands, missions,
params, calibration, logs, tuning), session and identity, data, media, AI,
platform. AI reaches the vehicle only through one narrow vehicle interface.

Rules:

1. The core nearest the radio owns the MAVLink link. Exactly one owner.
2. Every session carries `session_id`, `device_type` (browser, desktop,
   handheld, station), `core_profile` and a `capabilities` list. The UI shows
   or greys features from capabilities; that is the "needs internet" notice.
3. With internet, an edge core attaches to the cloud (or a Station) as an AI
   service: it sends video and a telemetry copy, and receives results and
   intents (hold, reroute, follow setpoints with a short time to live). If
   intents stop, the core holds. The cloud never writes MAVLink in this mode.
4. Browser-only sessions keep today's path: the cloud core owns the link
   through the browser relay.
5. The UI talks to one typed contract (socket events and REST with generated
   TypeScript types), the same for every profile.

Open point for the owner: rule 3 moves the last hop of avoidance from the
cloud to the device's core. The cloud still decides; the device executes and
fails safe. This keeps "the cloud is the companion" but changes who streams
Offboard setpoints.

Rejected: rewriting the MAVLink core in TypeScript inside the desktop app
(two implementations of flight-critical code forever); cloud-only with
caching (does not meet the offline goal).

## 4. Navigation: five spaces, one of everything

| Space | Holds | Replaces |
|---|---|---|
| Fly | video or map stage, flight actions, key telemetry, mission progress, AI layer (start a mode, see results), fleet switcher | `/fly`, `/command`, the live half of `/modules` |
| Plan | missions, survey, library, airspace permits, avoidance for the route | `/mission` |
| AI | model library, add a model, rules, past results and reports | `/modules` library, Settings > AI |
| Vehicle | setup, calibration, safety, tuning, parameters, firmware, logs, OSD | `/telemetry` (Config), drone parts of Settings |
| Review | flights, replays, logs, AI session reports | Settings > Flights, Config > Logs, history tabs |

Plus a gear (app settings, account, device) and, for staff and organisation
admins only, a separate Console (deliveries, zones, permits review, staff,
audit). The pilot never sees it in the rail.

One of everything:

- One link chip in the status bar is the only place to connect a drone or
  pick a camera. Empty pages show one line and point to it.
- One flight page. Swarm is a fleet switcher inside Fly, not a second page.
- One mode. "Normal" and "Dev" go away; each page is simple by default with
  an Advanced disclosure. A staff-only diagnostics switch keeps the dev tools.
- One dialog, one sheet, one confirm component. No native confirm or prompt.
- Safety actions (Hold, Return, Land, Kill) are in the same place on every
  space and every surface, and reachable from physical controls on the handheld.

The first ten minutes the design must make obvious (from the pitch): connect
a PX4 drone, see video, see the AI detect something, follow a target.

## 5. One layout system for every screen

Three size classes, one component set:

| Class | Width (dp) | Navigation | Density |
|---|---|---|---|
| compact | under 700 | bottom bar, 5 items | touch |
| medium | 700 to 1400 (handheld, tablet, small laptop) | slim rail | touch |
| wide | over 1400 (desktop, Station) | rail plus persistent side panels | pointer, with a touch option |

Input: every control works by pointer, touch (48 dp targets, no hover-only
information) and pad (nav stick moves focus, dial adjusts, push selects, Back).
The pad model is a focus manager in the app; the handheld shell only forwards
events. Keyboard users get the same focus model.

Embed mode: the app can run without its own rail and status bar
(`hyrakNative.embed` or `?embed=1`), so a device shell can host any space.

## 6. Look and feel

- Palette: the website's. Near-black surfaces, one orange accent (#FF5A1F),
  status colours only for status. Two themes: Hyrak (dark) and Light (for
  sunlight). Midnight and the old Dark are retired, or kept as one "Night"
  option if the owner wants it. The Normal-mode blue palette goes.
- Type: Nunito, weights 400, 600, 700. Five sizes only (13, 15, 17, 22, 28 dp),
  floor 13 on pointer and 16 on the handheld. No small labels above headings.
- Shape: three radii (6, 12, full). Fewer boxes: panels separate by spacing
  and one hairline, not nested cards. No blur over video or maps.
- Motion: 120 ms for presses, 200 ms for sheets and space changes, one easing.
  Respect reduced motion. Target 90 Hz on the handheld.
- Tokens only: no hard-coded colours, sizes or radii in components. A lint
  rule enforces it.

Words:

- Labels of 1 to 3 words. A helper line of at most 8 words, only when needed.
- Longer explanations live behind an info button that opens a sheet, written
  for a pilot, with no file paths.
- One shared empty state. A disabled control gives its reason in 2 to 4 words.
- Target: cut visible text by about two thirds; move the rest to help sheets.
- "Hyrak" in sentences and names, "HYRAK" only in the logo. No em dashes.

Speed:

- Components subscribe to the fields they use, not the whole drone store.
- Maps and 3D load only when shown. Route-level loading states.
- Budget: a space change under 100 ms on the handheld; no dropped frames
  while video plays.

## 7. The handheld: one system, not two apps

Facts from the ground-unit session: a native device UI (Hyrak Interact, Qt
Quick) is already on the unit with Fly, Plan, Fleet, Controls and Settings.
It runs at 90 Hz with hardware video decode (measured). Plan and Fleet still
open Autonomy as a separate full-screen app. Chromium on that board is not
measured for video, maps or 3D. Gloves do not work on the touch panel. The
stick path is a separate service and must stay independent of any UI.

Options:

| | A. Native everything | B. One web app | C. Native shell, embedded Autonomy (recommended) |
|---|---|---|---|
| What | Interact rebuilds Plan, Vehicle, AI natively on the shared core | Autonomy full screen replaces Interact | Interact owns the frame, Fly, sticks and device settings; Plan, Vehicle, AI, Review are Autonomy spaces in embed mode inside it |
| Feel | best | unknown until measured | native where it matters; one look through shared tokens |
| Cost | every feature built twice, forever | pad model and device API in the web app; a performance spike first | embed mode, shared tokens, pad events, one login; no duplicate features |
| Risk | drift between two UIs | video and 90 Hz in Chromium on RK3588S | two runtimes on the device; web views must hit the speed budget |

Recommendation: C now, with a measured Chromium spike on the unit. If the
spike shows smooth video and maps, B becomes possible later without redoing
the design, because the spaces, tokens and core are already shared.

Under any option: the edge core on the unit owns the MAVLink link and
exposes the vehicle API; the ground agent's local failsafe and the stick
service stay separate processes and get their vehicle state from the core or
a tee the two sessions agree on. This needs one joint decision with the
ground-unit session.

Naming to settle: the pitch calls the handheld "Hyrak Interact" and the
software "Hyrak Autonomy". Proposed: Interact is the device, Autonomy is the
software it runs.

## 8. Phases

Each phase ends with something the owner can try, on the branch, with the
live app untouched until he approves a merge.

1. Design system and shell: tokens, type, components (button, sheet, dialog,
   empty state), the five-space navigation, status bar with the one link
   chip, three size classes. Clickable preview with the existing pages inside.
2. Fly: merge the two flight pages; AI layer and fleet switcher inside it.
3. Words and settings: the text diet; Config becomes Vehicle; Settings
   shrinks to app and account; Review collects history; Console splits off.
4. Core, step 1: the server starts without AI libraries (edge profile);
   sessions carry device type and capabilities; typed contract. No behaviour
   change for the live cloud.
5. Offline desktop: the desktop app bundles the UI and runs the edge core;
   local data; offline map tiles; attach to cloud AI when online.
6. Handheld: embed mode inside Interact, pad focus, the unit's edge core,
   the Chromium spike.
7. Station profile.

Phases 1 to 3 are frontend only. Phase 4 touches the backend and is done
only when no drone is airborne.

## 9. Decisions needed from the owner

1. Handheld shell: A, B or C (recommended: C).
2. The five spaces and their names (Fly, Plan, AI, Vehicle, Review).
3. Avoidance execution moving to the device's core when one exists (section 3).
4. Themes: Hyrak dark plus Light only, or also keep a Night theme.
5. Drop Normal and Dev modes for one simple-by-default UI.
6. Renaming: user-visible names change to Hyrak Autonomy in phase 1. Renaming
   the folder `~/hyrak_control` and the GitHub repo breaks other sessions'
   paths, so it is proposed as a last step or not at all.
