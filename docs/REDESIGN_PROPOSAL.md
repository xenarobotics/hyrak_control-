# Hyrak Autonomy redesign: proposal

Status: DRAFT 2 for the owner's approval, 2026-12-13, revised after an
independent critic review. Nothing here is built.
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

Who owns what, per surface (ownership never changes while armed):

| Surface | MAVLink owner, heartbeat | Offboard setpoints | Manual control (sticks) | Local Hold/Return/Land |
|---|---|---|---|---|
| Browser | cloud core, through the browser relay | cloud | none | the page's fallback (`localLink.ts`), as today |
| Desktop | the app's edge core | edge core | edge core (joystick) | edge core |
| Handheld | the ground agent (small, separate service); the edge core attaches as a client | none while avoidance is cloud-only | stick service straight to the radio (wfb_tx), never through the core | the ground agent; works with the edge core dead |
| Station | station core | station core | none | station core |

The page-level fallback is retired wherever an edge core exists. System ids
and the exact port plan for the handheld are a joint spec with the
ground-unit session before phase 6.

Intents (cloud or Station to an edge core), to be written as a one-page spec
before any code:

- Kinds: hold, reroute (waypoints), velocity or follow setpoint.
- Each carries a time to live (setpoints well under a second, reroutes a few
  seconds). When they lapse the core does the vehicle's own safe action:
  hold for a multicopter, loiter for fixed wing and VTOL in forward flight.
- The core hands Offboard back to PX4 with the fix for the known hand-back
  brake bug, tested in SITL by the owner.
- If internet returns mid-flight, the cloud attaches for results only. It
  sends no intents until the pilot turns AI control on again.

Offline data and login:

- Login: the device caches the last signed-in account for a set time (30
  days proposed). A device that has never been online gets a local-only
  pilot account. No cloud features until it signs in.
- Records: missions and plans keep both copies on conflict and ask; flights
  and logs are append-only and upload later; parameters are read from the
  vehicle, never synced over it.
- Permits and zones: cached copies are enforced offline; a mission that
  needs a new permit can be planned offline but shows "permit needed" and
  the owner decides whether offline flight without one is allowed (decision 6).
- Offline video: decoded and shown on the device (as the desktop bridges do
  today), with no server in the path.

Open point for the owner: rule 3 moves the last hop of avoidance from the
cloud to the device's core. The cloud still decides; the device executes and
fails safe. This keeps "the cloud is the companion" but changes who streams
Offboard setpoints.

Rejected: rewriting the MAVLink core in TypeScript inside the desktop app
(two implementations of flight-critical code forever); cloud-only with
caching (does not meet the offline goal).

## 4. Navigation: four spaces, one of everything

| Space | Holds | Replaces |
|---|---|---|
| Fly | one stage (video, AI view or map), one action row, key telemetry, mission progress, fleet switcher, and an AI sheet: start a mode, see results, pick a model | `/fly`, `/command`, the live half of `/modules` |
| Plan | missions, survey, library, airspace permits, route avoidance | `/mission` |
| Vehicle | four groups: Setup, Safety, Tuning, Tools | `/telemetry` (Config), drone parts of Settings |
| Review | flights, replays, logs, AI reports, 3D scans | Settings > Flights, Config > Logs, history tabs |

AI is a layer in Fly, not a place to visit: pilots start a mode and watch
results where they fly. The model library (browse, add, rules) opens from
the AI sheet as a full page. If the owner wants the "learns new jobs"
promise visible in the navigation, AI becomes a fifth space holding only
that library (decision 2).

Fly has a cap: one stage, one action row, one side sheet open at a time.

A gear holds app settings, account and device. Staff and organisation admins
also get a separate Console (deliveries, zones, permit review, workspaces,
staff, audit); the pilot never sees it.

One of everything:

- One link chip in the status bar is the only place to connect a drone or
  pick a camera. Empty pages show one line and point to it.
- One flight page. Swarm is a fleet switcher inside Fly.
- One mode. "Normal" and "Dev" go away. Each page shows the common controls;
  the rest sit under a single "More" row per section. A staff diagnostics
  switch in the gear keeps the developer tools.
- One dialog, one sheet, one confirm component. No native confirm or prompt.

Safety contract:

- Hold, Return, Land and Kill, plus command-refused and takeover alerts,
  belong to the frame, not to a page. The frame shows them at the same screen
  position in every space (top right of the status bar on web and desktop).
- Hold is one press. Kill is press and hold, on web and on the device.
- On the handheld the native frame owns them and binds them to physical
  controls; they never depend on touch or on web focus. Embedded pages never
  draw their own.

The first ten minutes the design must make obvious (from the pitch): connect
a PX4 drone, see video, see the AI detect something, follow a target.

Where every existing feature goes:

| Today | New home |
|---|---|
| Fly, Command (both pages), OSD bar, FC messages, recording | Fly |
| AI page live view, mode results, follow controls, copilot voice | Fly > AI sheet |
| Model library, add a model, rules, Settings > AI modules, crowd thresholds, follow tuning | Model library (from the AI sheet) |
| Mission, survey, plans, fleet mission, permits request | Plan |
| Config: Airframe, Sensors, Radio, Actuators, Power, GPS and RTK, Camera and gimbal, Payload, Attachments, Firmware | Vehicle > Setup |
| Config: Safety, Flight behaviour, Traffic and Remote ID, avoidance settings | Vehicle > Safety |
| Config: Tuning, VTOL | Vehicle > Tuning |
| Config: Parameters, PX4 console, MAVLink inspector, Analyze, OSD setup | Vehicle > Tools |
| Config: Logs, geotagging; Settings > Flights; crowd and plate history; 3D scan results | Review |
| Config: Joystick | Gear > Controls (on the handheld this is the unit's stick setup) |
| Settings: Comm links, Auto-connect, Video source and transport | the link chip's sheet (advanced video under More) |
| Settings: General, Theme, Units, Map, Alerts, Shortcuts, camera calibration | Gear |
| Settings: Account, Workspace, Members, Invites; `/account` | Gear > Account |
| Cloud SITL | the link chip (a "Simulator" link type, when the capability exists) |
| Deliveries, Console tabs, client keys | Console (staff and org admins) |

## 5. One layout system for every screen

Two independent settings, both taken from the session's device type and
overridable in the gear:

| Width class | Width (dp) | Navigation |
|---|---|---|
| compact | under 700 | bottom bar, 4 items |
| medium | 700 to 1500 | slim rail |
| wide | over 1500 | rail plus at most two side panels; content capped at 1600 dp, the stage takes the rest |

| Input class | Used on | Targets and type |
|---|---|---|
| pointer | browser and desktop with a mouse | 36 dp controls, standard type scale |
| touch | tablets, Surface, touch laptops | 48 dp controls, standard type scale |
| pad | the handheld | 56 dp controls, large type scale, visible focus, every action reachable by nav stick, dial, OK and Back |

The pad model is a focus manager inside the app; a device shell only
forwards nav, dial, OK and Back events. Back closes the open sheet, then
goes up one level, then (at a space root) returns to Fly.

Embed mode: the app can run without its own rail and status bar
(`hyrakNative.embed`), so a device shell can host any space. In embed mode
the shell supplies login, theme and text size, and owns the safety actions.

## 6. Look and feel

- Palette: the website's. Near-black surfaces, one orange accent (#FF5A1F),
  status colours only for status. Two themes: Hyrak (dark) and Light (for
  sunlight). Midnight and the old Dark are retired, or kept as one "Night"
  option if the owner wants it. The Normal-mode blue palette goes.
- Type: Nunito, weights 400, 600, 700. Two scales of five sizes: standard
  (13, 15, 17, 22, 28 dp) and large for the handheld (17, 20, 24, 32, and 44
  for flight numbers). No small labels above headings.
- Contrast: text at least 4.5:1, flight-critical readouts at least 7:1, in
  both themes. Orange is for fills and icons; on the Light theme text and
  thin lines use a darker orange that passes 4.5:1. Sunlight legibility of
  both themes is measured on the unit before the handheld phase.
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
| What | Interact rebuilds Plan, Vehicle, AI natively on the shared core | Autonomy full screen replaces Interact | Interact owns the frame, the Fly stage, safety, sticks and device settings; everything else is Autonomy in embed mode inside it |
| Feel | best | unknown until measured | native where it matters; one look through shared tokens |
| Cost | every feature built twice, forever | pad model and device API in the web app; a performance spike first | embed mode, shared tokens, pad events, one login; only the Fly stage exists twice |
| Risk | drift between two UIs | video and 90 Hz in Chromium on RK3588S | two runtimes on the device; web views must hit the speed budget |

Recommendation: C now, with a measured Chromium spike on the unit. If the
spike shows smooth video and maps, B becomes possible later without redoing
the design, because the spaces, tokens and core are already shared.

What "Fly" means under C: the native side draws only the stage (video,
flight numbers, safety actions, sticks). The AI sheet, fleet switcher and
mission progress are the same web components as on desktop, shown as an
overlay sheet over the native video. So the detect-and-follow flow is built
once. If the spike shows web overlays cannot keep 90 Hz over video, those
three pieces are the only ones that would need a native twin.

What keeps it feeling like one system: one sign-in (the shell passes the
session to the web views), one theme and text size (pushed by the shell),
one focus ring that moves across the native and web parts, one Back rule,
and a space change inside 100 ms because the web views stay loaded.

Under any option: the edge core on the unit owns the MAVLink link and
exposes the vehicle API; the ground agent's local failsafe and the stick
service stay separate processes and get their vehicle state from the core or
a tee the two sessions agree on. This needs one joint decision with the
ground-unit session.

Naming to settle: the pitch calls the handheld "Hyrak Interact" and the
software "Hyrak Autonomy". Proposed: Interact is the device, Autonomy is the
software it runs.

Agreed with the ground-unit session on 2026-12-13 (for the owner to confirm):

- Fly on the handheld is fully native, including a small native AI sheet
  fed by the shared contract. Web is embedded only as full pages (Plan,
  Vehicle, Review, model library). No web layer over video.
- Focus: the shell forwards nav, dial, OK and Back; an embedded page owns
  focus inside itself and reports "at edge" so the shell takes over.
- Kill on the handheld is the physical switch; no on-screen Kill there.
- "No avoidance offline" is shown at arm time in Fly, not only at start.
- The handheld type scale comes from Interact's Theme.qml (16 minimum, 20
  body, 22, 30, 48 for flight numbers). Night stays as a device theme.
- Order: link spec, spike (full-page web view with a map, memory with
  everything running), Fly with AI follow, Plan, Vehicle tools last.

## 8. Phases

Each phase ends with something the owner can try, on the branch, with the
live app untouched until he approves a merge.

0. Proof of direction (small, first):
   - Chromium spike on the handheld with the ground-unit session: video,
     map, a sheet over video; frame rate and input delay measured. This
     settles option B versus C.
   - Backend import audit: the full list of files that pull in AI and media
     libraries at import time, so phase 3 is sized honestly.
   - One slice: the new frame (rail, status bar, link chip, safety actions)
     around a first cut of the merged Fly, in a browser, a desktop window
     and embed mode. This is what the owner approves the look on.
1. Foundations: tokens, type scales, components, size and input classes,
   the pad focus manager; components read only the telemetry fields they use.
2. Contract: typed events and routes, sessions with device type and
   capabilities. No behaviour change for the live cloud.
3. Core profiles: the server starts without AI libraries (edge profile).
4. The spaces, built once on the new foundations and contract: Fly, then
   Plan, Vehicle, Review, gear, Console. Words are written short as each
   page is rebuilt, not trimmed twice.
5. Offline desktop: the app bundles the UI and runs the edge core; local
   login and data; offline map tiles; attach to cloud AI when online.
6. Handheld: embed inside Interact, the unit's edge core, physical safety
   bindings, joint link spec.
7. Station profile.

Phases 2, 3 and 5 touch the backend and are done only when no drone is
airborne. Phases 0, 1 and 4 are frontend only.

## 9. Decisions

Answered by the owner on 2026-12-13:

- Simple must not mean fewer features. Every function stays reachable,
  including professional tools such as parameters. One UI that is easy by
  default and gives full access and control without a separate Dev mode.
- Two builds, one design language: the handheld and the desktop app share
  foundations and are each optimised for their controls. Desktop is
  pointer-first (touch is rare there). So handheld option C stands.
- Avoidance stays cloud-only for now and needs internet. Section 3 rule 3
  (intents to an edge core) is parked until the owner's controller does
  onboard avoidance. Offline, avoidance shows as unavailable.
- The app nudges users to be online: a notice at start when there is no
  internet, listing what is unavailable.
- Zones: update only with internet today; flying offline is allowed.
  Later, government zones are stored on the ground station.
- Start trials and iterate. The AI models and their tabs get a full pass
  that loses no function.

Still open:

1. Four spaces with AI as a layer in Fly, or AI as a fifth space. Trials
   keep AI as its own space until the owner has seen both.
2. Themes: Hyrak dark plus Light only, or also a Night theme.
3. Renaming the folder and the GitHub repo (user-visible names change to
   Hyrak Autonomy as pages are rebuilt).

## Handheld embed: first measurements (2026-12-13, from the ground-unit bench)

Orange Pi 5, Qt WebEngine 6.4.2 full page inside the Qt Quick shell, local
test page. Promising, not proven.

- Web content is fixed at 60 fps (16.7 ms, worst frame 50 ms); the native
  layer keeps the panel's 90 Hz. Design embedded pages for 60 fps.
- The page sees devicePixelRatio 1 at 2560x1600, so embedded pages need a
  zoom of 2 (or their own scale) to match the 1280x800 dp canvas.
- About 500 MB more memory, two processes at 30 to 40 percent of a core.
- One of three runs completed; the cause of the two failures is not found.
- Not tested: touch delay, a real map with tiles, video in a web view (video
  stays native).
- Keep compositor-heavy effects (blur, large shadows) out of embedded pages.

Decisions the same day: arming, take-off and mission start stay available on
the handheld screen; "sticks off" is offered only in automatic modes or
disarmed; Auto source order for basic follow is flight controller, this unit,
cloud.

Update the same day: web pages reach the panel's 90 Hz in the unit's own
Chromium 114 window (kiosk, GPU compositing on), not in Qt WebEngine (fixed
at 60). The embed design therefore becomes a Chromium window stacked under
the native status bar, with events over a local socket rather than a Qt
bridge. Target Chromium 114 features on the handheld, handle
devicePixelRatio explicitly, and watch page memory (about 1 GB in the test).
Still untested: a real map with tiles, touch delay, long-run heat.
