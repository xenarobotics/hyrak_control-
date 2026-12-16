import type * as CesiumNS from 'cesium'
import { bodyFont } from '@/components/mission/ui'
import { DroneMotion, type DronePose } from './droneMotion'
import { droneMarkerSvg } from './droneMarker'

/**
 * The drone on the 3D map, and the camera that follows it. Marker, height
 * tag, stem and camera all use the same smoothed position in the same frame,
 * so the drone stands still on screen while the ground moves under it.
 *
 * The marker is page content over the canvas: always on top of the route and
 * its numbers. Frames are asked for only while something moves.
 */
export interface DroneLayerOptions {
  ui: number
  /** Null: do not follow. */
  follow: () => 'follow' | 'perspective' | null
  /** The user has the camera. */
  paused: () => boolean
  /** Chase distance in metres. */
  offset: () => { behindM: number; upM: number }
}

const LOOK_AHEAD_M = 20
const CLEARANCE_M = 3
/** Coarse terrain can read hundreds of metres low while the fine tiles load. */
const COARSE_M = 15

/** Ground height from the most detailed terrain; undefined when unknown. */
export async function groundAt(Cesium: typeof CesiumNS, viewer: CesiumNS.Viewer, lng: number, lat: number, withinMs = 5000) {
  const late = new Promise<undefined>(r => setTimeout(() => r(undefined), withinMs))
  const got = Cesium.sampleTerrainMostDetailed(viewer.scene.terrainProvider, [Cesium.Cartographic.fromDegrees(lng, lat)])
    .then(([c]) => Number.isFinite(c?.height) ? c.height : undefined, () => undefined)
  return Promise.race([got, late])
}

export class DroneLayer {
  private motion = new DroneMotion()
  private ground: number | undefined
  private seed: { lat: number; lng: number; height: number | undefined } | null = null
  private seeding = false
  private absAlt = 0
  private pos: CesiumNS.Cartesian3 | null = null
  private foot: CesiumNS.Cartesian3 | null = null
  private last = 0
  // Chase state
  private mode: 'follow' | 'perspective' | null = null
  private before: CesiumNS.Cartesian3 | null = null
  private lag: { pos: CesiumNS.Cartesian3; dir: CesiumNS.Cartesian3 } | null = null
  private view: { heading: number; behindM: number; upM: number } | null = null

  private root = document.createElement('div')
  private marker = document.createElement('div')
  private tag = document.createElement('div')
  private stem = document.createElement('div')
  private dot = document.createElement('div')
  private unhook: (() => void)[]
  private dead = false

  constructor(private C: typeof CesiumNS, private viewer: CesiumNS.Viewer, private opts: DroneLayerOptions) {
    const { ui } = opts
    this.root.setAttribute('aria-hidden', 'true')
    this.root.style.cssText = 'position:absolute;inset:0;overflow:hidden;pointer-events:none;display:none'
    const at = 'position:absolute;left:0;top:0;will-change:transform;'
    this.stem.style.cssText = `${at}width:${4 * ui}px;height:100px;transform-origin:50% 0;background:linear-gradient(90deg,#0f172a 25%,#fff 25% 75%,#0f172a 75%)`
    this.dot.style.cssText = `${at}width:${16 * ui}px;height:${9 * ui}px;box-sizing:border-box;border-radius:50%;background:rgba(15,23,42,.75);border:${2 * ui}px solid #fff`
    this.marker.style.cssText = `${at}width:${58 * ui}px;height:${58 * ui}px`
    this.marker.innerHTML = droneMarkerSvg(58 * ui)
    this.tag.style.cssText = `${at}padding:0 ${7 * ui}px;border-radius:${6 * ui}px;background:rgba(15,23,42,.88);color:#fff;font-family:${bodyFont()};font-weight:700;font-size:${13 * ui}px;line-height:${21 * ui}px;white-space:nowrap;font-variant-numeric:tabular-nums`
    this.root.append(this.stem, this.dot, this.marker, this.tag)
    // Inside the map widget: beside it, the handheld's page scale would move it.
    viewer.scene.canvas.after(this.root)
    this.unhook = [
      viewer.scene.preUpdate.addEventListener(() => this.frame()),
      viewer.scene.postRender.addEventListener(() => this.place()),
    ]
  }

  destroy() {
    this.dead = true
    this.unhook.forEach(f => f())
    this.root.remove()
  }

  push(fix: DronePose & { abs: number }) {
    this.absAlt = fix.abs
    this.motion.push({ lat: fix.lat, lng: fix.lng, rel: fix.rel, heading: fix.heading }, performance.now())
    const text = `${Math.abs(fix.rel) < 10 ? fix.rel.toFixed(1) : Math.round(fix.rel)} m`
    if (this.tag.textContent !== text) this.tag.textContent = text
  }

  // ── Each frame, before drawing ──
  private frame() {
    const now = performance.now()
    const dt = Math.min(0.1, (now - this.last) / 1000)
    this.last = now
    let moved = this.motion.step(now, dt)
    const { pose } = this.motion
    if (!pose) return
    moved = this.stepGround(pose, dt) || moved
    if (this.ground === undefined) return
    if (moved || !this.pos) {
      this.pos = this.C.Cartesian3.fromDegrees(pose.lng, pose.lat, this.ground + Math.max(0, pose.rel))
      this.foot = this.C.Cartesian3.fromDegrees(pose.lng, pose.lat, this.ground)
      moved = true
    }
    if (this.chase(pose, this.pos, dt) || moved) this.viewer.scene.requestRender()
  }

  private stepGround(pose: DronePose, dt: number): boolean {
    const { C, viewer } = this
    const away = this.seed ? Math.hypot(pose.lat - this.seed.lat, (pose.lng - this.seed.lng) * Math.cos(pose.lat * Math.PI / 180)) * 111_320 : Infinity
    if (away > 100 && !this.seeding) {
      this.seeding = true
      void groundAt(C, viewer, pose.lng, pose.lat).then(height => {
        this.seeding = false
        this.seed = { lat: pose.lat, lng: pose.lng, height }
        if (!this.dead && !viewer.isDestroyed()) viewer.scene.requestRender()
      })
    }
    if (!this.seed) return false                       // nothing to trust yet: wait
    const { height } = this.seed
    let g = viewer.scene.globe.getHeight(C.Cartographic.fromDegrees(pose.lng, pose.lat))
    if (height !== undefined && (g === undefined || (away < 100 && Math.abs(g - height) > COARSE_M))) g = height
    g ??= this.ground ?? Math.max(this.absAlt - pose.rel, 0)
    if (this.ground === g) return false
    const gap = this.ground === undefined ? 0 : g - this.ground
    this.ground = Math.abs(gap) < 0.05 ? g : g - gap * Math.exp(-dt / 0.4)
    return true
  }

  // ── The camera ──
  /** True while it is moving. */
  private chase(pose: DronePose, pos: CesiumNS.Cartesian3, dt: number): boolean {
    const { C, viewer: { camera } } = this
    const V = C.Cartesian3
    const mode = this.opts.follow()
    if (!mode) { this.mode = null; return false }
    if (this.opts.paused()) { this.mode = null; this.before = V.clone(pos); return false }
    const fresh = this.mode !== mode
    this.mode = mode

    if (mode === 'perspective') {
      // Keeps the user's angle: the camera moves exactly as the drone does.
      const was = fresh || !this.before ? pos : this.before
      this.before = V.clone(pos)
      const by = V.subtract(pos, was, new V())
      if (V.magnitude(by) < 1e-4) return false
      return this.look(V.add(camera.positionWC, by, new V()), V.clone(camera.directionWC), V.clone(camera.upWC))
    }

    // Behind and above, looking a little ahead; turns and distance are eased.
    const want = this.opts.offset()
    if (fresh || !this.view) this.view = { heading: pose.heading, ...want }
    const view = this.view, k = 1 - Math.exp(-dt / 0.45)
    const ease = (a: number, b: number) => Math.abs(b - a) < 0.01 ? b : a + (b - a) * k
    view.heading = ease(view.heading, pose.heading)
    view.behindM = ease(view.behindM, want.behindM)
    view.upM = ease(view.upM, want.upM)
    const s = Math.sin(view.heading * Math.PI / 180), c = Math.cos(view.heading * Math.PI / 180)
    const enu = C.Transforms.eastNorthUpToFixedFrame(pos)
    const local = (e: number, n: number, u: number) => C.Matrix4.multiplyByPoint(enu, new V(e, n, u), new V())
    const at = local(-s * view.behindM, -c * view.behindM, view.upM)
    const dir = V.normalize(V.subtract(local(s * LOOK_AHEAD_M, c * LOOK_AHEAD_M, 0), at, new V()), new V())

    // Come in from wherever the camera was, instead of jumping.
    if (fresh) {
      const off = V.subtract(camera.positionWC, at, new V())
      this.lag = V.magnitude(off) < 1500 ? { pos: off, dir: V.subtract(camera.directionWC, dir, new V()) } : null
    }
    if (this.lag) {
      const left = Math.exp(-dt / 0.35)
      V.multiplyByScalar(this.lag.pos, left, this.lag.pos)
      V.multiplyByScalar(this.lag.dir, left, this.lag.dir)
      const seen = V.add(dir, this.lag.dir, new V())
      V.add(at, this.lag.pos, at)
      if (V.magnitude(seen) > 0.1) V.normalize(seen, dir)
      if (V.magnitude(this.lag.pos) < 0.02 && V.magnitude(this.lag.dir) < 1e-3) this.lag = null
    }
    const up = C.Matrix4.multiplyByPointAsVector(enu, V.UNIT_Z, new V())
    return this.look(at, dir, up)
  }

  private look(at: CesiumNS.Cartesian3, dir: CesiumNS.Cartesian3, up: CesiumNS.Cartesian3): boolean {
    const { C, viewer: { camera, scene } } = this
    const V = C.Cartesian3
    // Never under the ground, whatever the drone or the terrain says.
    const carto = C.Cartographic.fromCartesian(at)
    const floor = Math.max(scene.globe.getHeight(carto) ?? -Infinity, 0) + CLEARANCE_M
    if (carto.height < floor) { carto.height = floor; at = C.Cartographic.toCartesian(carto) }
    if (V.distance(at, camera.positionWC) < 1e-3 && V.distance(dir, camera.directionWC) < 1e-5) return false
    let right = V.cross(dir, up, new V())
    if (V.magnitude(right) < 1e-3) right = V.clone(camera.rightWC)      // looking straight down
    V.normalize(right, right)
    camera.setView({ destination: at, orientation: { direction: dir, up: V.normalize(V.cross(right, dir, new V()), new V()) } })
    return true
  }

  // ── After drawing: put the marker where the drone was drawn ──
  private place() {
    const { pose } = this.motion
    const { C, viewer: { scene }, pos, foot, opts: { ui } } = this
    if (!pose || !pos || !foot) return
    const ahead = C.Cartesian3.dot(C.Cartesian3.subtract(pos, scene.camera.positionWC, new C.Cartesian3()), scene.camera.directionWC) > 0
    const on = ahead ? C.SceneTransforms.worldToWindowCoordinates(scene, pos) : undefined
    this.root.style.display = on ? '' : 'none'
    if (!on) return
    const put = (el: HTMLElement, x: number, y: number, more = '') => { el.style.transform = `translate(${x.toFixed(1)}px,${y.toFixed(1)}px)${more}` }
    put(this.marker, on.x - 29 * ui, on.y - 29 * ui, ` rotate(${(pose.heading - scene.camera.heading * 180 / Math.PI).toFixed(1)}deg)`)
    put(this.tag, on.x, on.y - 58 * ui, ' translateX(-50%)')
    const down = pose.rel > 0.5 ? C.SceneTransforms.worldToWindowCoordinates(scene, foot) : undefined
    const length = down ? Math.hypot(down.x - on.x, down.y - on.y) : 0
    const show = down && length > 6 * ui ? '' : 'none'
    this.stem.style.display = this.dot.style.display = show
    if (show || !down) return
    put(this.stem, on.x - 2 * ui, on.y, ` rotate(${Math.atan2(on.x - down.x, down.y - on.y).toFixed(4)}rad) scaleY(${(length / 100).toFixed(4)})`)
    put(this.dot, down.x - 8 * ui, down.y - 4.5 * ui)
  }
}
