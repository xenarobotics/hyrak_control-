// Two-finger gestures for the 3D map, and the answer to "was that a tap?".
//
// Cesium reports one pinch as zoom, rotate and tilt at once, and it sends
// LEFT_UP for the first finger the moment a second one lands, which reads as
// a tap. So the fingers are counted here, in the capture phase, before
// Cesium sees them, and two-finger moves drive the camera directly:
//
//   pinch             zoom about the point between the fingers
//   twist             rotate about that point (together with the zoom)
//   both sideways     move
//   both up or down   tilt
//
// Which of the two kinds it is (move/zoom/twist, or tilt) is decided once,
// after a small movement, and kept until the fingers lift. One finger stays
// Cesium's own pan.
import type * as CesiumNS from 'cesium'

type CesiumModule = typeof CesiumNS
interface Pt { x: number; y: number }

/** Camera limits, shared with the on-screen controls. */
export const PITCH_MIN = -Math.PI / 2 + 0.001
export const PITCH_MAX = -0.12
export const RANGE_MIN = 8
export const RANGE_MAX = 25_000_000

const DECIDE_PX = 9            // movement before the gesture kind is chosen
const TWIST_RAD = 0.12         // a pinch may wobble this much before it turns the map
const TILT_RAD_PER_PX = 0.0055

export interface TouchGestures {
  /** The current or just-finished press used two fingers, or was cancelled:
   *  it must not add, select or drop anything. */
  spoiled: () => boolean
  /** The last press came from a finger (not a mouse or pen). */
  isTouch: () => boolean
  detach: () => void
}

export function attachTouchGestures(
  Cesium: CesiumModule, viewer: CesiumNS.Viewer, host: HTMLElement,
  opts: { scale: number; onSecondFinger: () => void; onMove: () => void },
): TouchGestures {
  const canvas = viewer.scene.canvas
  const camera = viewer.camera
  const ctl = viewer.scene.screenSpaceCameraController
  const touches = new Map<number, Pt>()
  let spoiled = false
  let touch = false
  let raf = 0

  let mode: 'move' | 'tilt' | null = null
  let turning = false
  let start: { a: Pt; b: Pt } | null = null
  let last: { mid: Pt; dist: number; angle: number } | null = null
  let anchor: CesiumNS.Cartesian3 | null = null

  const at = (e: PointerEvent): Pt => {
    const r = canvas.getBoundingClientRect()
    return { x: e.clientX - r.left, y: e.clientY - r.top }
  }
  const pair = (): [Pt, Pt] | null => {
    const v = [...touches.values()]
    return v.length === 2 ? [v[0], v[1]] : null
  }
  const measure = ([a, b]: [Pt, Pt]) => ({
    mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
    dist: Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)),
    angle: Math.atan2(b.y - a.y, b.x - a.x),
  })
  const wrap = (r: number) => Math.atan2(Math.sin(r), Math.cos(r))

  /** The ground between the fingers. Near the horizon that can be very far
   *  away, which would make a pinch leap, so it is held to a sane distance. */
  const findAnchor = (mid: Pt): CesiumNS.Cartesian3 | null => {
    for (const p of [mid, { x: canvas.clientWidth / 2, y: canvas.clientHeight / 2 }]) {
      const ray = camera.getPickRay(new Cesium.Cartesian2(p.x, p.y))
      if (!ray) continue
      const hit = viewer.scene.globe.pick(ray, viewer.scene)
        ?? camera.pickEllipsoid(new Cesium.Cartesian2(p.x, p.y))
      if (!hit) continue
      const ground = viewer.scene.globe.getHeight(camera.positionCartographic) ?? 0
      const far = 12 * Math.max(20, camera.positionCartographic.height - ground)
      return Cesium.Cartesian3.distance(hit, camera.positionWC) > far
        ? Cesium.Ray.getPoint(ray, far, new Cesium.Cartesian3()) : hit
    }
    return null
  }

  /** Turn the whole camera about the anchor; the anchor stays put on screen. */
  const turnAbout = (point: CesiumNS.Cartesian3, heading: number, pitch: number) => {
    camera.lookAtTransform(Cesium.Transforms.eastNorthUpToFixedFrame(point))
    if (heading) camera.rotate(Cesium.Cartesian3.UNIT_Z, heading)
    if (pitch) {
      const now = Math.asin(Cesium.Math.clamp(camera.direction.z, -1, 1))
      const next = Cesium.Math.clamp(now + pitch, PITCH_MIN, Math.max(now, PITCH_MAX))
      if (next !== now) camera.rotate(camera.right, now - next)
    }
    camera.lookAtTransform(Cesium.Matrix4.IDENTITY)
  }

  const zoomAbout = (point: CesiumNS.Cartesian3, factor: number) => {
    const range = Cesium.Cartesian3.distance(camera.position, point)
    const f = Cesium.Math.clamp(range * factor, RANGE_MIN, RANGE_MAX) / range
    camera.position = Cesium.Cartesian3.lerp(point, camera.position, f, new Cesium.Cartesian3())
  }

  /** Slide the camera so the anchor sits under the fingers again. */
  const slideTo = (point: CesiumNS.Cartesian3, mid: Pt) => {
    const ray = camera.getPickRay(new Cesium.Cartesian2(mid.x, mid.y))
    if (!ray) return
    const up = Cesium.Cartesian3.normalize(point, new Cesium.Cartesian3())
    const hit = Cesium.IntersectionTests.rayPlane(ray, Cesium.Plane.fromPointNormal(point, up))
    if (!hit) return
    const move = Cesium.Cartesian3.subtract(point, hit, new Cesium.Cartesian3())
    const most = Cesium.Cartesian3.distance(camera.position, point) * 0.5
    const len = Cesium.Cartesian3.magnitude(move)
    if (len > most) Cesium.Cartesian3.multiplyByScalar(move, most / len, move)
    camera.position = Cesium.Cartesian3.add(camera.position, move, new Cesium.Cartesian3())
  }

  const decide = (now: [Pt, Pt]) => {
    if (!start || !last) return
    const px = DECIDE_PX * opts.scale
    const m = measure(now)
    const da = { x: now[0].x - start.a.x, y: now[0].y - start.a.y }
    const db = { x: now[1].x - start.b.x, y: now[1].y - start.b.y }
    const spread = Math.abs(m.dist - last.dist)
    const twist = Math.abs(wrap(m.angle - last.angle)) * last.dist / 2
    const dx = Math.abs(m.mid.x - last.mid.x), dy = Math.abs(m.mid.y - last.mid.y)
    if (da.y * db.y > 0 && Math.min(Math.abs(da.y), Math.abs(db.y)) > px * 0.7
        && dy > 1.5 * dx && spread < dy * 0.6 && twist < dy * 0.6) mode = 'tilt'
    else if (spread > px * 1.4 || twist > px * 1.4 || dx > px * 1.4) mode = 'move'
    else return
    last = m               // from here on, so the choice itself moves nothing
    anchor = findAnchor(m.mid)
  }

  const step = () => {
    raf = 0
    const now = pair()
    if (!now || !last || viewer.isDestroyed()) return
    opts.onMove()
    if (!mode) { decide(now); return }
    const m = measure(now)
    const before = Cesium.Cartesian3.clone(camera.position)
    if (anchor && mode === 'tilt') {
      turnAbout(anchor, 0, -(m.mid.y - last.mid.y) * TILT_RAD_PER_PX / opts.scale)
      const carto = camera.positionCartographic
      const ground = viewer.scene.globe.getHeight(carto)
      if (ground !== undefined && carto.height < ground + 3) {
        // Would go into a hill: stay level with its surface.
        camera.position = Cesium.Cartesian3.fromRadians(carto.longitude, carto.latitude, ground + 3)
      }
    } else if (anchor) {
      let turn = wrap(m.angle - last.angle)
      if (!turning) {
        if (Math.abs(turn) > TWIST_RAD) turning = true
        turn = 0
        if (!turning) m.angle = last.angle       // keep adding up to the threshold
      }
      zoomAbout(anchor, last.dist / m.dist)
      if (turn) turnAbout(anchor, -turn, 0)
      slideTo(anchor, m.mid)
      const carto = camera.positionCartographic
      const ground = viewer.scene.globe.getHeight(carto)
      if (ground !== undefined && carto.height < ground + 3) camera.position = before
    }
    last = m
    viewer.scene.requestRender()
  }

  const onDown = (e: PointerEvent) => {
    if (e.target !== canvas) return
    touch = e.pointerType === 'touch'
    if (!touch) { spoiled = false; return }
    if (e.isPrimary) touches.clear()             // a finger whose end we never saw
    touches.set(e.pointerId, at(e))
    if (touches.size === 1) { spoiled = false; return }
    spoiled = true
    ctl.enableInputs = false                     // this gesture is ours, inertia included
    const now = pair()
    mode = null; turning = false; anchor = null
    start = now && { a: { ...now[0] }, b: { ...now[1] } }
    last = now && measure(now)
    opts.onSecondFinger()
  }
  const onPointerMove = (e: PointerEvent) => {
    if (!touches.has(e.pointerId)) return
    touches.set(e.pointerId, at(e))
    if (last && !raf) raf = requestAnimationFrame(step)
  }
  const onEnd = (e: PointerEvent) => {
    if (!touches.delete(e.pointerId)) return
    if (e.type === 'pointercancel') spoiled = true
    // One of two fingers lifted: the other does nothing until it lifts too.
    last = null; start = null; mode = null; anchor = null
    if (touches.size === 0) ctl.enableInputs = true
  }

  host.addEventListener('pointerdown', onDown, true)
  window.addEventListener('pointermove', onPointerMove, true)
  window.addEventListener('pointerup', onEnd, true)
  window.addEventListener('pointercancel', onEnd, true)
  return {
    spoiled: () => spoiled,
    isTouch: () => touch,
    detach: () => {
      if (raf) cancelAnimationFrame(raf)
      host.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('pointermove', onPointerMove, true)
      window.removeEventListener('pointerup', onEnd, true)
      window.removeEventListener('pointercancel', onEnd, true)
    },
  }
}
