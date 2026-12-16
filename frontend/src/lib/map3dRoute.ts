// Draws the planned route on the 3D map: numbered markers with a thin line
// down to the ground, the path with its direction, and the path's track on
// the ground. Plain Cesium primitives, rebuilt only when their own input
// changes, so a static plan costs nothing to keep on screen (the handheld
// draws on demand).
//
// Every height here is "ground at that point + planned altitude" from one
// terrain sample, so markers, stems and path always meet.
import type * as CesiumNS from 'cesium'
import { WP_META } from '@/types/mission'
import type { Waypoint } from '@/types/mission'
import { bodyFont } from '@/components/mission/ui'

type CesiumModule = typeof CesiumNS
export interface LatLngAlt { lat: number; lng: number; alt: number }

export interface RouteInput {
  waypoints: Waypoint[]
  selectedId: string | null
  /** The waypoint being flown to, -1 when no mission is running. */
  currentIndex: number
  terrainFollow: boolean
  rtl: { lat: number; lng: number; altitude: number } | null
  home: { lat: number; lng: number } | null
  /** The path with rounded corners, and where each waypoint sits in it. */
  path: LatLngAlt[]
  at: number[]
}

const INK = '#0f172a'
const PLAN = '#3b82f6', TERRAIN = '#22d3ee', FLOWN = '#22c55e'

// ── Marker pictures: drawn once at twice the size, then reused ────────────

const pictures = new Map<string, HTMLCanvasElement>()
function picture(id: string, w: number, h: number, draw: (c: CanvasRenderingContext2D) => void): HTMLCanvasElement {
  const had = pictures.get(id)
  if (had) return had
  const c = document.createElement('canvas')
  c.width = Math.ceil(w * 2); c.height = Math.ceil(h * 2)
  const ctx = c.getContext('2d')!
  ctx.scale(2, 2)
  draw(ctx)
  if (pictures.size > 2000) pictures.clear()
  pictures.set(id, c)
  return c
}

export type MarkerLook = 'normal' | 'selected' | 'current' | 'dot'
const SIZE: Record<MarkerLook, number> = { normal: 28, selected: 36, current: 38, dot: 12 }

/** The 2D map's marker: dark disc, coloured ring, white number. Selected is
 *  filled; the one being flown to has a second ring. */
export function markerPicture(label: string, color: string, look: MarkerLook, ui: number) {
  const size = SIZE[look] * ui, pad = 3 * ui, box = size + pad * 2
  const id = `m|${label}|${color}|${look}|${ui}`
  const canvas = picture(id, box, box, c => {
    const m = box / 2
    const disc = (r: number, fill: string) => { c.beginPath(); c.arc(m, m, r, 0, Math.PI * 2); c.fillStyle = fill; c.fill() }
    c.shadowColor = 'rgba(0,0,0,.5)'; c.shadowBlur = 5 * ui; c.shadowOffsetY = ui
    disc(size / 2, look === 'normal' ? color : '#fff')
    c.shadowColor = 'transparent'
    if (look === 'dot') { disc(size / 2 - 2 * ui, color); return }
    if (look === 'normal') disc(size / 2 - 2.5 * ui, INK)
    else if (look === 'selected') disc(size / 2 - 2.5 * ui, color)
    else { disc(size / 2 - 2 * ui, '#15803d'); disc(size / 2 - 4.5 * ui, '#fff'); disc(size / 2 - 6 * ui, '#15803d') }
    c.fillStyle = '#fff'
    c.font = `800 ${(look === 'normal' ? 12.5 : 14) * (label.length > 2 ? 0.82 : 1) * ui}px ${bodyFont()}`
    c.textAlign = 'center'; c.textBaseline = 'middle'
    if (look === 'selected') { c.strokeStyle = 'rgba(15,23,42,.55)'; c.lineWidth = 2.5 * ui; c.lineJoin = 'round'; c.strokeText(label, m, m + 0.5 * ui) }
    c.fillText(label, m, m + 0.5 * ui)
  })
  return { id, canvas, size: box }
}

export function tagPicture(text: string, ui: number) {
  const w = (text.length * 7.2 + 12) * ui, h = 19 * ui
  const id = `t|${text}|${ui}`
  const canvas = picture(id, w, h, c => {
    c.fillStyle = 'rgba(15,23,42,.82)'
    c.beginPath(); c.roundRect(0, 0, w, h, 6 * ui); c.fill()
    c.fillStyle = '#fff'; c.font = `700 ${12 * ui}px ${bodyFont()}`
    c.textAlign = 'center'; c.textBaseline = 'middle'
    c.fillText(text, w / 2, h / 2 + 0.5 * ui)
  })
  return { id, canvas, w, h }
}

/** Like the 2D map: a dot on the spot, the tag up and to the right of it. */
function returnPicture(ui: number) {
  const w = 86 * ui, h = 46 * ui
  const canvas = picture(`r|${ui}`, w, h, c => {
    c.scale(ui, ui)
    c.strokeStyle = '#fff'; c.lineWidth = 3.5; c.beginPath(); c.moveTo(6, 40); c.lineTo(22, 24); c.stroke()
    c.strokeStyle = '#7e22ce'; c.lineWidth = 2; c.beginPath(); c.moveTo(6, 40); c.lineTo(22, 24); c.stroke()
    c.beginPath(); c.arc(6, 40, 5, 0, Math.PI * 2); c.fillStyle = '#fff'; c.fill()
    c.beginPath(); c.arc(6, 40, 3.5, 0, Math.PI * 2); c.fillStyle = '#7e22ce'; c.fill()
    c.shadowColor = 'rgba(0,0,0,.4)'; c.shadowBlur = 5
    c.beginPath(); c.roundRect(19, 3, 63, 23, 7); c.fillStyle = '#fff'; c.fill()
    c.shadowColor = 'transparent'
    c.beginPath(); c.roundRect(21, 5, 59, 19, 5); c.fillStyle = '#7e22ce'; c.fill()
    c.fillStyle = '#fff'; c.font = `800 12px ${bodyFont()}`; c.textAlign = 'center'; c.textBaseline = 'middle'
    c.fillText('Return', 50.5, 15)
  })
  return { id: `r|${ui}`, canvas, w, h }
}

function homePicture(ui: number) {
  const s = 28 * ui
  const canvas = picture(`h|${ui}`, s, s, c => {
    c.scale(ui, ui)
    c.shadowColor = 'rgba(0,0,0,.4)'; c.shadowBlur = 4
    c.beginPath(); c.roundRect(3, 3, 22, 22, 5); c.fillStyle = '#fff'; c.fill()
    c.shadowColor = 'transparent'
    c.beginPath(); c.roundRect(5, 5, 18, 18, 3); c.fillStyle = '#15803d'; c.fill()
    c.strokeStyle = '#fff'; c.lineWidth = 1.6; c.lineJoin = 'round'
    c.beginPath(); c.moveTo(8, 13.5); c.lineTo(14, 8); c.lineTo(20, 13.5); c.moveTo(9.8, 12.5); c.lineTo(9.8, 19.5)
    c.lineTo(18.2, 19.5); c.lineTo(18.2, 12.5); c.stroke()
  })
  return { id: `h|${ui}`, canvas, size: s }
}

function arrowPicture(ui: number) {
  const s = 18 * ui
  const canvas = picture(`a|${ui}`, s, s, c => {
    c.scale(ui, ui)
    c.lineJoin = 'round'; c.beginPath(); c.moveTo(9, 2.5); c.lineTo(15, 14.5); c.lineTo(9, 11.5); c.lineTo(3, 14.5); c.closePath()
    c.strokeStyle = INK; c.lineWidth = 3; c.stroke()
    c.fillStyle = '#fff'; c.fill()
  })
  return { id: `a|${ui}`, canvas, size: s }
}

function groundDotPicture(ui: number) {
  const s = 8 * ui
  const canvas = picture(`g|${ui}`, s, s, c => {
    c.scale(ui, ui)
    c.beginPath(); c.arc(4, 4, 3.6, 0, Math.PI * 2); c.fillStyle = INK; c.fill()
    c.beginPath(); c.arc(4, 4, 2.2, 0, Math.PI * 2); c.fillStyle = '#fff'; c.fill()
  })
  return { id: `g|${ui}`, canvas, size: s }
}

// ── The layer ──────────────────────────────────────────────────────────────

interface Placed { wp: Waypoint; n: number; pos: CesiumNS.Cartesian3; marker: CesiumNS.Billboard; tag: CesiumNS.Billboard; w: number; h: number }

export class RouteLayer {
  private input: RouteInput | null = null
  private heights = new Map<string, number>()
  private sampling = ''
  private lines: CesiumNS.Primitive[] = []
  private lineKey = ''
  private arrows: { position: CesiumNS.Cartesian3; alignedAxis: CesiumNS.Cartesian3; until: number }[] = []
  private marks: CesiumNS.BillboardCollection
  private rubber: CesiumNS.PolylineCollection
  private placed: Placed[] = []
  private rtlPos: CesiumNS.Cartesian3 | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private unhook: (() => void)[] = []
  private dead = false

  /** ui: how much larger than CSS pixels to draw (the handheld's panel). */
  constructor(private C: CesiumModule, private viewer: CesiumNS.Viewer, private ui: number) {
    const add = viewer.scene.primitives
    this.rubber = add.add(new C.PolylineCollection())
    // TRANSLUCENT: later ones are painted over earlier ones. The default lets
    // the first one win, which put ground dots on top of the numbers.
    this.marks = add.add(new C.BillboardCollection({ scene: viewer.scene, blendOption: C.BlendOption.TRANSLUCENT }))
    viewer.camera.percentageChanged = 0.08
    const soon = () => { this.timer ??= setTimeout(() => { this.timer = null; this.declutter() }, 100) }
    this.unhook.push(viewer.camera.changed.addEventListener(soon), viewer.camera.moveEnd.addEventListener(soon))
  }

  destroy() {
    this.dead = true
    if (this.timer) clearTimeout(this.timer)
    this.unhook.forEach(f => f())
    if (this.viewer.isDestroyed()) return
    const p = this.viewer.scene.primitives
    for (const x of [...this.lines, this.rubber, this.marks]) p.remove(x)
  }

  update(input: RouteInput) {
    this.input = input
    this.draw()
    this.sample()
  }

  // ── Heights ──
  private key = (p: { lat: number; lng: number }) => `${p.lat.toFixed(6)},${p.lng.toFixed(6)}`
  private ground(p: { lat: number; lng: number }): number {
    return this.heights.get(this.key(p))
      ?? this.viewer.scene.globe.getHeight(this.C.Cartographic.fromDegrees(p.lng, p.lat)) ?? 0
  }
  /** 0.3 m is added to everything: a line lying on the ground would flicker. */
  private world(p: { lat: number; lng: number }, above: number) {
    return this.C.Cartesian3.fromDegrees(p.lng, p.lat, this.ground(p) + above + 0.3)
  }

  /** Points along the path close enough together to follow the ground. */
  private dense(points: LatLngAlt[]): LatLngAlt[] {
    const most = points.length > 60 ? 4 : 14
    const out: LatLngAlt[] = points.slice(0, 1)
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1], b = points[i]
      const m = Math.hypot((b.lat - a.lat) * 111_320, (b.lng - a.lng) * 111_320 * Math.cos(a.lat * Math.PI / 180))
      const n = Math.min(most, Math.max(1, Math.round(m / 25)))
      for (let s = 1; s <= n; s++) {
        const t = s / n
        out.push({ lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t, alt: a.alt + (b.alt - a.alt) * t })
      }
    }
    return out
  }

  /** Fetch the real ground heights still missing, then draw once more. */
  private sample() {
    const { input, C } = this
    if (!input) return
    const want = new Map<string, { lat: number; lng: number }>()
    for (const p of [...this.dense(input.path), ...input.path, ...input.waypoints,
      ...(input.rtl ? [input.rtl] : []), ...(input.home ? [input.home] : [])]) {
      const k = this.key(p)
      if (!this.heights.has(k)) want.set(k, p)
    }
    const asked = [...want.keys()].join('|')
    if (!want.size || asked === this.sampling) return
    this.sampling = asked
    if (this.heights.size > 20_000) this.heights.clear()
    const points = [...want.values()]
    C.sampleTerrainMostDetailed(this.viewer.scene.terrainProvider,
      points.map(p => C.Cartographic.fromDegrees(p.lng, p.lat)))
      .then(got => {
        if (this.dead) return
        got.forEach((c, i) => { if (Number.isFinite(c?.height)) this.heights.set(this.key(points[i]), c.height) })
        this.lineKey = ''
        this.draw()
      })
      .catch(() => {
        // No detailed terrain: use the globe's own height, once its tiles are in.
        for (const ms of [2500, 8000]) setTimeout(() => { this.lineKey = ''; this.draw() }, ms)
      })
      .finally(() => { if (this.sampling === asked) this.sampling = '' })
  }

  // ── Drawing ──
  private line(runs: CesiumNS.Cartesian3[][], width: number, material: CesiumNS.Material, hidden: string) {
    const { C } = this
    const good = runs.map(r => r.filter((p, i) => i === 0 || C.Cartesian3.distance(p, r[i - 1]) > 0.05)).filter(r => r.length > 1)
    if (!good.length) return
    // Solid, so they are drawn before (under) the markers; and they leave the
    // depth alone, so a tap on a line still finds the ground behind it.
    const look = (m: CesiumNS.Material) => new C.PolylineMaterialAppearance({
      material: m, translucent: false, renderState: { depthMask: false, depthTest: { enabled: true } },
    })
    const prim = new C.Primitive({
      geometryInstances: good.map(positions => new C.GeometryInstance({
        geometry: new C.PolylineGeometry({
          positions, width: width * this.ui, arcType: C.ArcType.NONE,
          vertexFormat: C.PolylineMaterialAppearance.VERTEX_FORMAT,
        }),
      })),
      appearance: look(material),
      // Behind a building it stays visible, dashed.
      depthFailAppearance: look(C.Material.fromType('PolylineDash', {
        color: C.Color.fromCssColorString(hidden), gapColor: C.Color.TRANSPARENT, dashLength: 12 * this.ui,
      })),
      asynchronous: false, allowPicking: false,
    })
    this.lines.push(this.viewer.scene.primitives.add(prim, 0))
  }

  private cased(core: string, edge: string, edgePx: number) {
    const { C } = this
    return C.Material.fromType('PolylineOutline', {
      color: C.Color.fromCssColorString(core), outlineColor: C.Color.fromCssColorString(edge), outlineWidth: edgePx * this.ui,
    })
  }
  private plain(color: string) {
    return this.C.Material.fromType('Color', { color: this.C.Color.fromCssColorString(color) })
  }

  private draw() {
    const { input, C } = this
    if (!input || this.dead || this.viewer.isDestroyed()) return
    const key = JSON.stringify([input.path, input.currentIndex, input.terrainFollow, input.waypoints.map(w => [w.lat, w.lng, w.altitude])])
    if (key !== this.lineKey) { this.lineKey = key; this.drawLines(input) }

    this.rubber.removeAll()
    this.marks.removeAll()
    this.placed = []
    const over = { disableDepthTestDistance: Number.POSITIVE_INFINITY }
    if (input.home) {
      const h = homePicture(this.ui)
      this.marks.add({ position: this.world(input.home, 0), width: h.size, height: h.size, ...over }).setImage(h.id, h.canvas)
    }
    const arrow = arrowPicture(this.ui)
    for (const { position, alignedAxis, until } of this.arrows) {
      this.marks.add({
        position, alignedAxis, width: arrow.size, height: arrow.size, ...over,
        distanceDisplayCondition: new C.DistanceDisplayCondition(0, until),
      }).setImage(arrow.id, arrow.canvas)
    }
    const g = groundDotPicture(this.ui)
    for (const w of input.waypoints) {
      this.marks.add({ position: this.world(w, 0), width: g.size, height: g.size, ...over }).setImage(g.id, g.canvas)
    }
    // Under the markers: it usually shares a waypoint's spot.
    this.rtlPos = input.rtl && this.world(input.rtl, input.rtl.altitude)
    if (this.rtlPos) {
      const r = returnPicture(this.ui)
      this.marks.add({
        position: this.rtlPos, width: r.w, height: r.h, ...over,
        horizontalOrigin: C.HorizontalOrigin.LEFT, verticalOrigin: C.VerticalOrigin.BOTTOM,
        pixelOffset: new C.Cartesian2(-6 * this.ui, 6 * this.ui),
      }).setImage(r.id, r.canvas)
    }
    // Last to first, so waypoint 1 lies on top where points share a spot.
    const order = input.waypoints.map((wp, i) => ({ wp, i })).reverse()
      .sort((a, b) => this.rank(a.wp, a.i) - this.rank(b.wp, b.i))
    for (const { wp, i } of order) {
      const pos = this.world(wp, wp.altitude)
      const tag = tagPicture(`${Math.round(wp.altitude * 10) / 10} m`, this.ui)
      const t = this.marks.add({ position: pos, width: tag.w, height: tag.h, show: false, verticalOrigin: C.VerticalOrigin.TOP, ...over })
      t.setImage(tag.id, tag.canvas)
      const marker = this.marks.add({ position: pos, ...over })
      this.placed.push({ wp, n: i, pos, marker, tag: t, w: tag.w, h: tag.h })
    }
    this.declutter()
  }

  private drawLines(input: RouteInput) {
    const { C } = this
    for (const l of this.lines) this.viewer.scene.primitives.remove(l)
    this.lines = []
    this.arrows = []
    const { path, at, currentIndex: cur, waypoints } = input
    const stems = waypoints.filter(w => w.altitude > 0.5).map(w => [this.world(w, 0), this.world(w, w.altitude)])
    const colour = input.terrainFollow ? TERRAIN : PLAN
    const bend = (a: number, b: number) => {
      const part = path.slice(a, b + 1)
      // Terrain follow keeps its height above the ground between the points too.
      if (input.terrainFollow) return this.dense(part).map(p => this.world(p, p.alt))
      // Straight legs, in pieces: Cesium drops a whole segment once one end
      // is well behind the camera, as it is when chasing the drone.
      const ends = part.map(p => this.world(p, p.alt))
      const out = ends.slice(0, 1)
      for (let i = 1; i < ends.length; i++) {
        const n = Math.min(part.length > 120 ? 4 : 16, Math.max(1, Math.ceil(C.Cartesian3.distance(ends[i - 1], ends[i]) / 25)))
        for (let k = 1; k <= n; k++) out.push(C.Cartesian3.lerp(ends[i - 1], ends[i], k / n, new C.Cartesian3()))
      }
      return out
    }
    const end = path.length - 1
    const running = cur >= 0 && path.length > 1
    const to = running ? at[Math.min(cur, at.length - 1)] : 0
    const from = running && cur > 0 ? at[cur - 1] ?? to : to
    // Each is added underneath the one before it.
    if (running && to > from) this.line([bend(from, to)], 9, this.cased('#ffffff', colour, 5), colour)
    if (path.length > 1) this.line([bend(to, end)], 6, this.cased(colour, INK, 2.5), colour)
    // Flown: thinner, and without arrows.
    if (running && from > 0) this.line([bend(0, from)], 4, this.cased(FLOWN, INK, 1.5), FLOWN)
    this.line(stems, 1.6, this.plain('#e2e8f0'), '#cbd5e1')
    if (path.length > 1) {
      this.line([this.dense(path).map(p => this.world(p, 0.1))], 2, this.plain('#334155'), '#475569')
    }

    for (let i = 1; i < waypoints.length; i++) {
      if (running && i < cur) continue
      const a = this.world(waypoints[i - 1], waypoints[i - 1].altitude), b = this.world(waypoints[i], waypoints[i].altitude)
      const len = C.Cartesian3.distance(a, b)
      if (len < 2) continue
      const axis = C.Cartesian3.normalize(C.Cartesian3.subtract(b, a, new C.Cartesian3()), new C.Cartesian3())
      const n = Math.min(4, Math.max(1, Math.round(len / 200)))
      for (let k = 0; k < n; k++) {
        const t = (k + 0.5) / n
        const here = input.terrainFollow
          ? this.world({ lat: waypoints[i - 1].lat + (waypoints[i].lat - waypoints[i - 1].lat) * t,
            lng: waypoints[i - 1].lng + (waypoints[i].lng - waypoints[i - 1].lng) * t },
          waypoints[i - 1].altitude + (waypoints[i].altitude - waypoints[i - 1].altitude) * t)
          : C.Cartesian3.lerp(a, b, t, new C.Cartesian3())
        // Only while the leg is long enough on screen to carry it.
        this.arrows.push({ position: here, alignedAxis: axis, until: (len / n) * 12 / this.ui })
      }
    }
  }

  // ── What fits on screen ──
  private screen(p: CesiumNS.Cartesian3) {
    return this.C.SceneTransforms.worldToWindowCoordinates(this.viewer.scene, p)
  }
  private rank(wp: Waypoint, i: number) {
    const n = this.input?.waypoints.length ?? 0
    return wp.id === this.input?.selectedId ? 3 : i === this.input?.currentIndex ? 2 : i === 0 || i === n - 1 ? 1 : 0
  }

  /** Full markers where there is room, small dots where they would pile up;
   *  altitude under the selected one always, under others only when free. */
  private declutter() {
    const { input, ui } = this
    if (!input || this.dead || this.viewer.isDestroyed()) return
    const discs: { x: number; y: number; r: number }[] = []
    const boxes: { x: number; y: number; w: number; h: number }[] = []
    const rtl = this.rtlPos && this.screen(this.rtlPos)
    if (rtl) boxes.push({ x: rtl.x + 13 * ui, y: rtl.y - 37 * ui, w: 63 * ui, h: 23 * ui })
    const first = [...this.placed].reverse()
    const seen = first.map(p => ({ p, s: this.screen(p.pos), rank: this.rank(p.wp, p.n) }))
    for (const { p, s, rank } of seen) {
      let look: MarkerLook = rank === 3 ? 'selected' : rank === 2 ? 'current' : 'normal'
      let show = true
      if (s && rank < 2) {
        const r = SIZE.normal * ui / 2
        if (discs.some(d => Math.hypot(d.x - s.x, d.y - s.y) < (d.r + r) * 0.85)) look = 'dot'
        if (look === 'dot' && discs.some(d => Math.hypot(d.x - s.x, d.y - s.y) < d.r + 5 * ui)) show = false
      }
      const pic = markerPicture(look === 'dot' ? '' : String(p.n + 1), WP_META[p.wp.type]?.color ?? PLAN, look, ui)
      p.marker.setImage(pic.id, pic.canvas)
      p.marker.width = p.marker.height = pic.size
      p.marker.show = show
      p.tag.show = false
      if (s && show) discs.push({ x: s.x, y: s.y, r: SIZE[look] * ui / 2 })
      p.tag.pixelOffset = new this.C.Cartesian2(0, (SIZE[look] / 2 + 4) * ui)
    }
    for (const { p, s, rank } of seen) {
      if (!s || !p.marker.show || (p.marker.width ?? 0) < SIZE.normal * ui) continue
      const { w, h } = p
      const b = { x: s.x - w / 2, y: s.y + p.tag.pixelOffset.y, w, h }
      const free = !boxes.some(o => b.x < o.x + o.w && o.x < b.x + b.w && b.y < o.y + o.h && o.y < b.y + b.h)
        && !discs.some(d => d.x + d.r > b.x && d.x - d.r < b.x + w && d.y + d.r > b.y + 1 && d.y - d.r < b.y + h
          && Math.hypot(d.x - s.x, d.y - s.y) > 1)
      if (rank < 2 && (!free || this.placed.length > 40)) continue
      p.tag.show = true
      boxes.push(b)
    }
    this.viewer.scene.requestRender()
  }

  // ── Pointing ──
  /** The waypoint under a point on screen: the nearest within reach. */
  hit(x: number, y: number, reach: number): string | null {
    let best: string | null = null, near = reach
    for (const p of this.placed) {
      const s = this.screen(p.pos)
      const d = s ? Math.hypot(s.x - x, s.y - y) : Infinity
      if (d < near || (d === near && best === null)) { near = d; best = p.wp.id }
    }
    return best
  }
  positionOf(id: string) { return this.placed.find(p => p.wp.id === id)?.pos }
  screenOf(id: string) { const p = this.positionOf(id); return p && this.screen(p) }

  /** Show a waypoint somewhere else while it is dragged: dashed lines to its
   *  neighbours, the saved route stays. null puts it back. */
  preview(id: string, pos: CesiumNS.Cartesian3 | null) {
    const { C } = this
    this.rubber.removeAll()
    const p = this.placed.find(q => q.wp.id === id)
    if (!p) return
    p.marker.position = p.tag.position = pos ?? p.pos
    if (pos) {
      const carto = C.Cartographic.fromCartesian(pos)
      const foot = C.Cartesian3.fromRadians(carto.longitude, carto.latitude, carto.height - p.wp.altitude)
      const near = (i: number) => this.placed.find(q => q.n === i)?.pos
      const dash = () => C.Material.fromType('PolylineDash', { color: C.Color.WHITE, gapColor: C.Color.fromCssColorString(INK).withAlpha(0.6), dashLength: 14 * this.ui })
      for (const [a, b, w] of [[near(p.n - 1), pos, 3], [pos, near(p.n + 1), 3], [foot, pos, 2]] as const) {
        if (a && b) this.rubber.add({ positions: [a, b], width: w * this.ui, material: dash() })
      }
    }
    this.viewer.scene.requestRender()
  }
}
