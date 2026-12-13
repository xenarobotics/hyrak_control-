# AI features today: what the redesign must keep

Read-only inventory of the frontend, 2026-12-13 (branch redesign/autonomy).
Condensed from a full code read; file paths are under `frontend/src/`.
Rule for the redesign: every item here keeps a home.

## Modes (id, name shown, panel)

| Mode id | Name | Panel | Operator sets | Results and actions |
|---|---|---|---|---|
| object-detection | Objects | vision/ObjectDetectionPanel | text filter | counts per class |
| human-tracking | People | vision/HumanTrackingPanel | pick a person (list or tap video), follow, distance, altitude fixed/auto, nudge, 4 tuning sliders, reset | person list, command output |
| person-tracking | Find a person | vision/PersonTrackerPanel + FaceGalleryPanel | face photo upload, live enrol (name, capture), start/stop, distance, height, nudge, tuning | lock state, match bar, steering output, face database |
| crowd-management | Crowd | vision/CrowdManagementPanel | 9 zone names, follow one person | density, now/peak, trend, alerts, session list, report download, clear history (staff) |
| vehicle-plate-tracking | Number plates | vision/VehiclePlateTrackingPanel | tap a vehicle to lock, follow | vehicles, plates, breakdown, recent with photos, report ZIP, clear history (staff) |
| traffic-management | Traffic | vision/TrafficManagementPanel | per-subject auto/on/off, lock, group follow | 6 stats, against-flow alert, identities, logged plates, report, clear (staff) |
| depth-mapping | Depth | vision/DepthMappingPanel | none | nearest, average, farthest |
| enhance | Clearer picture | vision/EnhancePanel | denoise, look, output size, upscale, 6 sliders, reset | in/out resolution |
| 3d-reconstruction | 3D scan | vision/Reconstruction3DPanel + Recon3DView | quality, sensor scale, save snapshot, orbit view | state, keyframes, scans list, refine, download |
| custom:<id> | the model's name | models/CustomResultsPanel | settings chips, rules sound, allow model control | detect table or classify answers, rule states, confirm toasts |

Shared follow controls: vision/FollowControls (crowd, plates, traffic). People
and Find a person carry their own copies (nudge 0.4 instead of 0.8, no Release).

## Model library (components/models)

Search, filter All / HYRAK / Ours, run, stop, details, retry. Browse
recommended and all of Hugging Face (search, task filter, ready-only). Add
by card, by link, or by .onnx upload (3 steps: task and class names, test,
save). Detail: rename, re-test, settings (task, sensitivity, classes, small
objects), class labels, rules editor, versions, publish (founder), delete.
Gates: run needs models.run; manage needs models.manage; adding needs the
workspace premium flag; publish is founder only.

Rules editor: per rule on/off, class, confidence, duration, action (alert,
pin, hover, follow, attachment), ask first, repeat delay, delete. One
enabled follow rule at most.

## Also AI

- Copilot (components/copilot): on/off, readiness chips, text and hold-to-talk,
  mute, candidate and confirm cards, route preview, follow-me location.
- Map detections (components/mapdetect): show on map, record to map, legend,
  clear; camera direction, tilt, FOV in video settings.
- Face gallery: auto-identify, add photos, import folder, per-person
  match on/off, delete, erase all.
- Settings: AI feed (overlay or processed), keep boxes on video, follow
  tuning and limits (staff), crowd thresholds (staff), camera calibration (staff).
- Command page: AI models drawer, Raw / Processed / Map, Overlay / Server
  feed, running-module pill, AI dock tab, performance readout.

## The same control in more than one place

| Control | AI page | Fly | Settings |
|---|---|---|---|
| Run or stop a mode | library | drawer, pill, dock | - |
| Feed overlay or processed | - | switch | chip group |
| Follow tuning gains | per panel (session) | same | saved values |
| Crowd thresholds | read-only | read-only | editable |
| Follow distance, altitude, nudge | 3 implementations | same | - |
| Performance | hidden unless Dev (now always) | always | - |
| Map detection toggles | results column | AI dock | camera setup |

## Found broken or unfinished (fix during the AI pass)

- Find a person never passes identities to the face panel, so "Seen now",
  tap-to-follow and "Back to auto" never show (PersonTrackerPanel:640).
- "Import sample folder" posts a hard-coded developer path (lib/faceGallery:134).
- People keeps distance and altitude mode in local state (0.25); the shared
  follow controls read the server value (0.22). They can disagree.
- Clearing crowd or plate history has no confirmation.
- ModeSelector grid and the "coming soon" modes are dead code.
- No action to disable a model, unpublish, or roll back a version.
