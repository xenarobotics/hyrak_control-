'use client'

import { useEffect, useRef, useCallback, useState, useMemo } from 'react'
import { hostScale, isHandheld } from '@/lib/embed'
import { attachTouchGestures } from '@/lib/map3dGestures'
import { markerPicture, RouteLayer, tagPicture, type LatLngAlt } from '@/lib/map3dRoute'
import { useMissionStore } from '@/store/mission'
import { useDroneStore } from '@/store/drone'
import { useSwarmStore } from '@/store/swarm'
import { HYBRID_LABEL_TILES } from '@/types/mission'
import type { Waypoint } from '@/types/mission'
import type * as CesiumNS from 'cesium'
import { Map3DNavControls } from '@/components/mission/Map3DNavControls'
import { bodyFont } from '@/components/mission/ui'
import { useTheme } from '@/lib/theme'

/** What shows past the horizon: the page colour in light mode, night in the dark themes. */
function spaceColour(theme: string): string {
  return theme === 'light' ? '#C9D6E3' : theme === 'midnight' ? '#0B0D11' : theme === 'hyrak' ? '#0F0F11' : '#12171E'
}

/** The map is drawn 1:1 on the handheld's dense panel (devicePixelRatio 1),
 *  so everything on it is drawn larger there by the host's scale. */
const uiSize = () => isHandheld() ? hostScale() : 1

// ── Bezier smooth-path ──────────────────────────────────────────────────────

interface Pt2 { x: number; y: number }

function buildSmoothCoords(
  waypoints: Waypoint[],
  segsPerCurve = 12,
): { path: LatLngAlt[]; at: number[] } {
  // `at`: the index in the path where each waypoint is passed.
  if (waypoints.length < 2 || !waypoints.some(w => (w.turnRadius ?? 0) > 0)) {
    return { path: waypoints.map(w => ({ lat: w.lat, lng: w.lng, alt: w.altitude })), at: waypoints.map((_, i) => i) }
  }
  const at = [0]

  const cLat = waypoints.reduce((s, w) => s + w.lat, 0) / waypoints.length
  const cLng = waypoints.reduce((s, w) => s + w.lng, 0) / waypoints.length
  const mPerLat = 111_320
  const mPerLng = 111_320 * Math.cos((cLat * Math.PI) / 180)

  const pts: Pt2[] = waypoints.map(w => ({
    x: (w.lng - cLng) * mPerLng,
    y: (w.lat - cLat) * mPerLat,
  }))

  type Pt3 = { x: number; y: number; alt: number }
  const result: Pt3[] = [{ ...pts[0], alt: waypoints[0].altitude }]

  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1], curr = pts[i], next = pts[i + 1]
    const r = waypoints[i].turnRadius ?? 0
    if (r <= 0) { at.push(result.length); result.push({ ...curr, alt: waypoints[i].altitude }); continue }

    const toPrev = { x: prev.x - curr.x, y: prev.y - curr.y }
    const toNext = { x: next.x - curr.x, y: next.y - curr.y }
    const lenP = Math.hypot(toPrev.x, toPrev.y)
    const lenN = Math.hypot(toNext.x, toNext.y)
    if (lenP === 0 || lenN === 0) { at.push(result.length); result.push({ ...curr, alt: waypoints[i].altitude }); continue }

    const maxR = Math.min(lenP * 0.4, lenN * 0.4, r)
    const uP = { x: toPrev.x / lenP, y: toPrev.y / lenP }
    const uN = { x: toNext.x / lenN, y: toNext.y / lenN }
    const aS = { x: curr.x + uP.x * maxR, y: curr.y + uP.y * maxR }
    const aE = { x: curr.x + uN.x * maxR, y: curr.y + uN.y * maxR }

    const a0 = waypoints[i - 1].altitude
    const a1 = waypoints[i].altitude
    const a2 = waypoints[Math.min(i + 1, waypoints.length - 1)].altitude

    // Altitude at arcStart/arcEnd must match how far along each adjacent
    // segment those points actually sit (maxR / segment length) - not the
    // waypoint's own altitude - otherwise altitude races ahead of position
    // and the vertical profile kinks right where the horizontal curve is
    // smoothest. Then blend with the same quadratic Bezier weights as x/y
    // so the climb/descent follows the curve instead of a separate ramp.
    const altS = a1 + (a0 - a1) * (maxR / lenP)
    const altE = a1 + (a2 - a1) * (maxR / lenN)

    at.push(result.length + segsPerCurve / 2)
    for (let s = 0; s <= segsPerCurve; s++) {
      const t = s / segsPerCurve, it = 1 - t
      result.push({
        x: it * it * aS.x + 2 * it * t * curr.x + t * t * aE.x,
        y: it * it * aS.y + 2 * it * t * curr.y + t * t * aE.y,
        alt: it * it * altS + 2 * it * t * a1 + t * t * altE,
      })
    }
  }

  at.push(result.length)
  result.push({ ...pts[pts.length - 1], alt: waypoints[waypoints.length - 1].altitude })
  return {
    path: result.map(p => ({ lng: cLng + p.x / mPerLng, lat: cLat + p.y / mPerLat, alt: p.alt })),
    at,
  }
}

// ── Drone canvas billboard ──────────────────────────────────────────────────

let dronePicture: string | null = null
function droneImage(): string {
  if (dronePicture) return dronePicture
  const c = document.createElement('canvas')
  c.width = 112; c.height = 112
  const ctx = c.getContext('2d')!
  ctx.scale(2, 2)

  // Outer ring
  ctx.beginPath()
  ctx.arc(28, 28, 26, 0, Math.PI * 2)
  ctx.strokeStyle = 'rgba(239,68,68,0.3)'
  ctx.lineWidth = 1.5
  ctx.stroke()

  // Heading arrow - always drawn pointing canvas-up; actual world-heading
  // rotation is applied via billboard.rotation in preUpdate every frame so
  // the arrow stays world-aligned even as the user orbits the globe.
  ctx.save()
  ctx.translate(28, 28)
  ctx.fillStyle = '#f87171'
  ctx.beginPath()
  ctx.moveTo(0, -25)
  ctx.lineTo(-8, -6)
  ctx.lineTo(0, -12)
  ctx.lineTo(8, -6)
  ctx.closePath()
  ctx.fill()
  ctx.restore()

  // Center circle
  ctx.beginPath()
  ctx.arc(28, 28, 10, 0, Math.PI * 2)
  ctx.fillStyle = '#dc2626'
  ctx.fill()
  ctx.strokeStyle = 'white'
  ctx.lineWidth = 2.5
  ctx.stroke()

  return (dronePicture = c.toDataURL())
}

// ── Altitude tag over a drone ──────────────────────────────────────────────
// A picture like the waypoints' tags: Cesium's own label text does not show
// here. Whole metres above 10 m, so there are few different pictures.

const heightTag = (m: number) => `${Math.abs(m) < 10 ? m.toFixed(1) : Math.round(m)} m`

interface TagRef { current: CesiumNS.Entity | null }
function setTag(Cesium: typeof CesiumNS, ref: TagRef, viewer: CesiumNS.Viewer,
  position: CesiumNS.Cartesian3, text: string, up: number) {
  if (!ref.current) {
    ref.current = viewer.entities.add({
      position,
      billboard: {
        pixelOffset: new Cesium.Cartesian2(0, -up * uiSize()),
        heightReference: Cesium.HeightReference.RELATIVE_TO_GROUND,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      },
    })
  }
  ref.current.position = new Cesium.ConstantPositionProperty(position)
  const b = ref.current.billboard
  if (!b || ref.current.name === text) return
  ref.current.name = text
  const pic = tagPicture(text, uiSize())
  b.image = new Cesium.ConstantProperty(pic.canvas.toDataURL())
  b.width = new Cesium.ConstantProperty(pic.w)
  b.height = new Cesium.ConstantProperty(pic.h)
}

// ── Component ───────────────────────────────────────────────────────────────

// readOnly: a flight view (Command window) - no waypoint add/drag/select.
/**
 * Fly so a ground point sits in the middle of the view: about 400 m above
 * it, looking 45 degrees down, north up. The ground height comes from the
 * full-detail terrain first - right after the viewer opens, the globe only
 * holds coarse tiles that can read hundreds of metres low, which put the
 * camera underground (a view of nothing but stars).
 */
function flyToPoint(Cesium: typeof CesiumNS, viewer: CesiumNS.Viewer, lng: number, lat: number, duration: number) {
  const fly = (ground: number | undefined) => {
    if (viewer.isDestroyed()) return
    viewer.camera.flyToBoundingSphere(
      new Cesium.BoundingSphere(Cesium.Cartesian3.fromDegrees(lng, lat, ground ?? 0), 0),
      // Height unknown: stand far enough back to clear high ground anywhere.
      { offset: new Cesium.HeadingPitchRange(0, Cesium.Math.toRadians(-45), ground == null ? 6000 : 570), duration },
    )
  }
  Cesium.sampleTerrainMostDetailed(viewer.scene.terrainProvider, [Cesium.Cartographic.fromDegrees(lng, lat)])
    .then(([c]) => fly(Number.isFinite(c?.height) ? c.height : undefined))
    .catch(() => fly(undefined))
}

export default function MissionMap3D({ readOnly = false, showNav = true, navStyle }: {
  readOnly?: boolean
  /** On-screen zoom / rotate / tilt controls (off for a small corner picture). */
  showNav?: boolean
  /** Where the controls sit (default: right edge, under the home button). */
  navStyle?: React.CSSProperties
} = {}) {
  const readOnlyRef     = useRef(readOnly)
  readOnlyRef.current = readOnly
  const { theme } = useTheme()
  const themeRef        = useRef(theme)
  const containerRef    = useRef<HTMLDivElement>(null)
  const viewerRef       = useRef<CesiumNS.Viewer | null>(null)
  const CesiumRef       = useRef<typeof CesiumNS | null>(null)
  const routeRef        = useRef<RouteLayer | null>(null)
  const svEntitiesRef   = useRef<CesiumNS.Entity[]>([])
  const surveyEntityRef = useRef<CesiumNS.Entity | null>(null)
  const droneEntityRef  = useRef<CesiumNS.Entity | null>(null)
  const droneTagRef     = useRef<CesiumNS.Entity | null>(null)
  const fleetTagsRef    = useRef<Map<number, TagRef>>(new Map())
  const fleetEntitiesRef = useRef<Map<number, CesiumNS.Entity>>(new Map())
  const handlerRef      = useRef<CesiumNS.ScreenSpaceEventHandler | null>(null)
  // Removes the chase-cam preUpdate listener; set once the viewer is built.
  const chaseCleanupRef = useRef<(() => void) | null>(null)
  // Removes the window/canvas listeners the pointer handling adds.
  const inputCleanupRef = useRef<(() => void) | null>(null)
  // Pauses the chase cam like a gesture does (used by the on-screen controls).
  const pauseFollowRef  = useRef<(() => void) | null>(null)
  const flewRef         = useRef(false)
  const draggingIdRef   = useRef<string | null>(null)
  // Chase-cam state - refs so the preUpdate listener always reads current values
  const followDroneRef  = useRef(false)
  const droneHeadingRef = useRef(0)
  // dronePosRef: lat/lng/absAlt for the chase cam - uses absolute_altitude_m
  // (WGS84/MSL from PX4, same datum as Cesium's Cartesian3.fromDegrees height)
  // so the camera is never placed underground at inland sites.
  const dronePosRef = useRef<{ lng: number; lat: number; relAlt: number; absAlt: number } | null>(null)
  // Chase-cam spherical offset relative to drone (in drone-heading-relative frame).
  // Defaults: 80 m behind drone, 25° above horizontal. Updated when Follow is
  // activated so the user can pre-position the camera and then click Follow to
  // lock that exact perspective. Scroll adjusts range while following.
  const followOffsetRef = useRef({ behindM: 30, upM: 10 })
  // Smooth camera state - EMA-interpolated values written every frame
  const camModeRef       = useRef<'follow' | 'perspective'>('follow')
  const camSmoothPosRef  = useRef<CesiumNS.Cartesian3 | null>(null)   // Cartesian3 camera ECEF pos, null = uninitialised
  const camSmoothLookRef = useRef<CesiumNS.Cartesian3 | null>(null)   // Cartesian3 look-target ECEF, null = uninitialised
  const perspOffsetRef   = useRef<CesiumNS.Cartesian3 | null>(null)   // ECEF offset from drone to camera
  const userInteractingRef  = useRef(false)        // true while user is orbiting
  const inactivityTimerRef  = useRef<ReturnType<typeof setTimeout> | null>(null)

  // Tracks whether the Cesium viewer has finished its async init. viewerRef
  // is a ref, so flipping it alone doesn't re-trigger effects that bailed
  // out early because the viewer wasn't ready yet - this state does.
  const [viewerReady, setViewerReady] = useState(false)
  // The viewer once built, for the on-screen controls.
  const [navViewer, setNavViewer] = useState<CesiumNS.Viewer | null>(null)

  // Daylight globe in every theme: no real-sun shading, so the imagery is
  // never a near-black night globe with the route floating on nothing
  // (design audit 3). The theme only sets the colour past the horizon.
  useEffect(() => {
    themeRef.current = theme
    const viewer = viewerRef.current
    const Cesium = CesiumRef.current
    if (!viewer || !Cesium || viewer.isDestroyed()) return
    viewer.scene.globe.enableLighting = false
    viewer.scene.backgroundColor = Cesium.Color.fromCssColorString(spaceColour(theme))
    viewer.scene.requestRender()
  }, [theme, viewerReady])

  const cameraMode          = useMissionStore(s => s.cameraMode)
  const rawWaypoints        = useMissionStore(s => s.waypoints)
  const getRtlWaypoint      = useMissionStore(s => s.getRtlWaypoint)
  const rtlPosition         = useMissionStore(s => s.rtlPosition)
  const homePosition        = useMissionStore(s => s.homePosition)
  const selectedId          = useMissionStore(s => s.selectedId)
  const surveyPolygon       = useMissionStore(s => s.surveyPolygon)
  const surveyMode          = useMissionStore(s => s.surveyMode)
  const terrainFollow       = useMissionStore(s => s.terrainFollow)
  const followDrone         = useMissionStore(s => s.followDrone)
  const setFollowDrone      = useMissionStore(s => s.setFollowDrone)

  // RTL is a separate, non-mission control now (see rtlPosition in the
  // mission store) - never part of the flown/displayed path. Defensive
  // filter in case older persisted data still has a legacy 'rtl' entry.
  const waypoints = useMemo(() => rawWaypoints.filter(w => w.type !== 'rtl'), [rawWaypoints])
  const telemetry           = useDroneStore(s => s.telemetry)
  const swarmEnabled        = useSwarmStore(s => s.enabled)
  const fleetDrones         = useSwarmStore(s => s.drones)
  // mission_current_index freezes at the last waypoint index after the mission
  // finishes (PX4 never resets it to -1 on its own), so the path would show
  // entirely green after completion. Treat it as -1 when mission_finished=true
  // so the full planned path reverts to blue once the flight is done.
  const rawMissionIndex   = telemetry?.mission_current_index ?? -1
  const missionFinished   = telemetry?.mission_finished ?? false
  const missionCurrentIndex = missionFinished ? -1 : rawMissionIndex

  // Keep the chase-cam ref in sync with store so the preUpdate listener (init
  // closure) always reads the current value without a stale-closure problem.
  useEffect(() => { followDroneRef.current = followDrone }, [followDrone])
  useEffect(() => {
    camModeRef.current = cameraMode
    // Reset relevant smooth state so the new mode starts from current position
    if (cameraMode === 'perspective') {
      perspOffsetRef.current = null       // capture offset on next frame
    } else {
      camSmoothPosRef.current  = null
      camSmoothLookRef.current = null
    }
  }, [cameraMode])

  // Reset smooth state whenever Follow is toggled on; clear timer on toggle off.
  useEffect(() => {
    if (followDrone) {
      useMissionStore.getState().setCameraMode('follow')  // always start in chase mode
      followOffsetRef.current = { behindM: 30, upM: 10 }
      camSmoothPosRef.current = null
      camSmoothLookRef.current = null
      perspOffsetRef.current  = null
      userInteractingRef.current = false
      if (inactivityTimerRef.current) clearTimeout(inactivityTimerRef.current)
    } else {
      if (inactivityTimerRef.current) clearTimeout(inactivityTimerRef.current)
      userInteractingRef.current = false
    }
  }, [followDrone])

  // NOTE: we intentionally do NOT reset followDrone on unmount here.
  // React StrictMode calls cleanup between the two mount passes in development,
  // which would cancel the auto-follow that page.tsx just set before this
  // component even finished initializing. page.tsx resets followDrone when the
  // user explicitly switches to 2D or navigates away from the mission page.

  // ── Init Cesium viewer ───────────────────────────────────────────────────
  useEffect(() => {
    if (!containerRef.current || viewerRef.current) return
    let destroyed = false
    let lightHeartbeat: number | undefined

    // Cesium requires its CSS for proper canvas sizing
    if (!document.getElementById('cesium-widgets-css')) {
      const link = document.createElement('link')
      link.id   = 'cesium-widgets-css'
      link.rel  = 'stylesheet'
      link.href = '/cesium/Widgets/widgets.css'
      document.head.appendChild(link)
    }

    // Must set base URL before importing Cesium
    ;(window as Window & { CESIUM_BASE_URL?: string }).CESIUM_BASE_URL = '/cesium/'

    import('cesium').then(async (Cesium) => {
      if (destroyed || !containerRef.current) return

      CesiumRef.current = Cesium

      const ionToken   = process.env.NEXT_PUBLIC_CESIUM_ION_TOKEN
      const googleKey  = process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY

      if (ionToken) Cesium.Ion.defaultAccessToken = ionToken

      // ── Base imagery ─────────────────────────────────────────────────────
      // ArcGIS World Imagery renders "Map data not yet available" as pixel
      // text directly onto tile images (HTTP 200, not 404) for zoom 18-19 in
      // data-sparse regions (India, rural areas globally). Because it's a
      // valid tile response, Cesium has no fallback - it just displays the
      // text. The only fix is to not use ArcGIS at those zoom levels, or to
      // use a different provider that has genuine global coverage.
      //
      // With an Ion token: use Bing Maps Aerial via createWorldImageryAsync -
      // Bing has real high-resolution imagery globally including all of India
      // at zoom 18-19, with no placeholder tiles. ImageryLayer.fromProviderAsync
      // accepts the promise directly so the viewer starts up immediately and
      // the Bing tiles stream in as soon as the Ion auth resolves.
      //
      // Without an Ion token: fall back to ArcGIS capped at level 17. Level 17
      // has genuine global coverage without "not available" tiles; Cesium
      // upsamples those tiles for closer zoom positions so camera zoom is never
      // blocked, just blurrier at extreme close zoom.
      let baseLayer: CesiumNS.ImageryLayer | undefined
      if (ionToken) {
        try {
          baseLayer = Cesium.ImageryLayer.fromProviderAsync(
            Cesium.createWorldImageryAsync({
              style: Cesium.IonWorldImageryStyle.AERIAL,
            })
          )
        } catch (e) {
          console.warn('createWorldImageryAsync failed, falling back to ArcGIS:', e)
        }
      }
      if (!baseLayer) {
        baseLayer = new Cesium.ImageryLayer(
          new Cesium.UrlTemplateImageryProvider({
            url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
            maximumLevel: 17,
            credit: new Cesium.Credit('Esri, DigitalGlobe, GeoEye', false),
          })
        )
      }

      // ── Viewer ──────────────────────────────────────────────────────────
      const light = isHandheld()
      const viewer = new Cesium.Viewer(containerRef.current, {
        animation: false,
        baseLayerPicker: false,
        fullscreenButton: false,
        geocoder: false,
        // The stock grey home button is off: Map3DNavControls is the one
        // control stack (compass, zoom, rotate, tilt).
        homeButton: false,
        infoBox: false,
        sceneModePicker: false,
        selectionIndicator: false,
        timeline: false,
        navigationHelpButton: false,
        baseLayer,
        // Handheld: no multisampling (see the light profile below).
        // Handheld: no multisampling, and draw only when something changes
        // (an idle globe then costs almost nothing; see the light profile).
        ...(light ? { msaaSamples: 1, requestRenderMode: true, maximumRenderTimeChange: Infinity } : {}),
      })

      // LIGHT PROFILE for the handheld (2026-12-13). A full-quality globe
      // hard-restarted the unit in a bench test; cause not confirmed (GPU
      // driver, heat or supply). Until it is, draw less: half the frame
      // rate, CSS-pixel resolution, coarser tiles, no fog or atmosphere.
      // Terrain stays: mission heights depend on it.
      if (light) {
        viewer.targetFrameRate = 30
        viewer.useBrowserRecommendedResolution = true
        viewer.resolutionScale = 1
        viewer.scene.globe.maximumScreenSpaceError = 4
        viewer.scene.globe.tileCacheSize = 60
        if (viewer.scene.postProcessStages?.fxaa) viewer.scene.postProcessStages.fxaa.enabled = false
        // Draw-on-change covers camera moves and Cesium's own entity
        // updates. Anything else that changes the picture is caught by a
        // slow heartbeat, so a missed update is at most half a second old.
        lightHeartbeat = window.setInterval(() => { if (!viewer.isDestroyed()) viewer.scene.requestRender() }, 500)
      }

      // Cleaner globe look
      // Daylight in every theme (see the theme effect above): no sun shading.
      viewer.scene.globe.enableLighting = false
      viewer.scene.fog.enabled = !light
      viewer.scene.globe.showGroundAtmosphere = !light
      if (viewer.scene.skyAtmosphere) viewer.scene.skyAtmosphere.show = !light
      viewer.scene.backgroundColor = Cesium.Color.fromCssColorString(spaceColour(themeRef.current))

      // Opening view: IITH from 3 km up instead of the whole globe, when
      // there is no plan to fly to yet (the plan / drone fly-to still runs).
      if (useMissionStore.getState().waypoints.length === 0) {
        viewer.camera.setView({ destination: Cesium.Cartesian3.fromDegrees(78.12, 17.59, 3000) })
      }

      // Remove the ugly Cesium ion credit bar
      const creditContainer = viewer.cesiumWidget.creditContainer as HTMLElement
      creditContainer.style.display = 'none'

      viewerRef.current = viewer

      // ── Terrain ──────────────────────────────────────────────────────────
      // When an Ion token is set, use Cesium World Terrain - it's calibrated
      // against the same dataset as Cesium Ion OSM Buildings, so building
      // extrusions actually sit on the ground everywhere. Mixing OSM
      // Buildings with a third-party terrain provider (e.g. ArcGIS) causes
      // a height-datum mismatch that varies by region - buildings float or
      // sink relative to the terrain since the two were never calibrated
      // together. Falls back to free ArcGIS terrain when no token is set.
      try {
        const terrain = ionToken
          ? await Cesium.createWorldTerrainAsync({ requestVertexNormals: true })
          : await Cesium.ArcGISTiledElevationTerrainProvider.fromUrl(
              'https://elevation3d.arcgis.com/arcgis/rest/services/WorldElevation3D/Terrain3D/ImageServer'
            )
        if (!destroyed) {
          viewer.scene.terrainProvider = terrain
        }
      } catch (e) {
        console.warn('Terrain provider failed:', e)
      }

      if (destroyed) return

      // ── Esri roads + place labels overlay (Cesium 1.138+ API: add ImageryLayer directly)
      for (const url of HYBRID_LABEL_TILES) {
        viewer.imageryLayers.add(
          new Cesium.ImageryLayer(
            new Cesium.UrlTemplateImageryProvider({
              url,
              maximumLevel: 19,
              credit: new Cesium.Credit('© Esri', false),
            })
          )
        )
      }

      // ── 3D Buildings / Photorealistic tiles ────────────────────────────
      // The handheld's light profile takes OSM Buildings even with a Google
      // key: Photorealistic tiles are far heavier, and the unit has no
      // cooling yet (the full globe restarted it once).
      if (googleKey && !light) {
        // Google Photorealistic 3D Tiles - best quality
        try {
          Cesium.GoogleMaps.defaultApiKey = googleKey
          const googleTileset = await Cesium.createGooglePhotorealistic3DTileset()
          viewer.scene.primitives.add(googleTileset)
        } catch (e) {
          console.warn('Google Photorealistic 3D failed:', e)
        }
      } else if (ionToken) {
        // Cesium Ion OSM Buildings
        try {
          const buildings = await Cesium.createOsmBuildingsAsync?.()
          if (buildings && light) buildings.maximumScreenSpaceError = 24   // fewer, coarser tiles
          if (buildings && !destroyed) viewer.scene.primitives.add(buildings)
        } catch (e) {
          console.warn('Cesium Ion OSM buildings failed:', e)
        }
      }

      if (destroyed) return

      // ── Camera gestures ─────────────────────────────────────────────────
      // One mapping for mouse, trackpad and touch:
      //   drag (one finger)                  pan
      //   scroll                             zoom
      //   right-drag, Ctrl/Shift+drag        rotate (sideways) and tilt (up/down)
      //   two fingers                        zoom, rotate, move or tilt
      //                                      (lib/map3dGestures.ts)
      // Cesium's defaults put zoom on right-drag and rotate on middle-drag or
      // Ctrl only, which a trackpad cannot reach; the on-screen controls
      // (NavControls below) cover every gesture with a tap as well.
      const ctl = viewer.scene.screenSpaceCameraController
      const CET = Cesium.CameraEventType
      const MOD = Cesium.KeyboardEventModifier
      ctl.zoomEventTypes = [CET.WHEEL]
      ctl.tiltEventTypes = [
        CET.RIGHT_DRAG, CET.MIDDLE_DRAG,
        { eventType: CET.LEFT_DRAG, modifier: MOD.CTRL },
        { eventType: CET.LEFT_DRAG, modifier: MOD.SHIFT },
      ]
      // Free-look (turning the camera in place) reads as "the map got stuck".
      ctl.lookEventTypes = []
      const canvas = viewer.scene.canvas
      const noMenu = (e: Event) => e.preventDefault()
      canvas.addEventListener('contextmenu', noMenu)

      // ── Pointer input ───────────────────────────────────────────────────
      const handler = new Cesium.ScreenSpaceEventHandler(canvas)
      handlerRef.current = handler

      // Temporarily pause chase cam for 3 s then smoothly return to follow.
      // The user's orbit/zoom is not interrupted - Cesium's own camera controller
      // still handles input; we simply stop overriding it during this window.
      // Every move of a gesture restarts it, so a long drag never snaps back.
      const startInactivityTimer = () => {
        userInteractingRef.current = true
        if (inactivityTimerRef.current) clearTimeout(inactivityTimerRef.current)
        inactivityTimerRef.current = setTimeout(() => {
          userInteractingRef.current = false
          camSmoothPosRef.current  = null
          camSmoothLookRef.current = null
          perspOffsetRef.current   = null
        }, 3000)
      }
      pauseFollowRef.current = () => { if (followDroneRef.current) startInactivityTimer() }

      // A press that moves further than this is a pan (or a waypoint drag),
      // never a click: releasing after panning must not drop a waypoint.
      // A finger wobbles more than a mouse.
      const ui = uiSize()
      const tapPx = () => touch.isTouch() ? 17 * ui : 8
      const reach = () => touch.isTouch() ? 30 * ui : 19 * ui
      let press: { x: number; y: number } | null = null
      let pressMoved = false
      // A right or middle button is held (rotate/tilt drag in progress).
      let orbitPress = false
      // The dragged waypoint: the spot it was grabbed at, and where it is now.
      let grab: { dx: number; dy: number; from: CesiumNS.Cartesian3; now: CesiumNS.Cartesian3 | null } | null = null

      const route = new RouteLayer(Cesium, viewer, ui)
      routeRef.current = route
      const touch = attachTouchGestures(Cesium, viewer, containerRef.current!, {
        scale: ui,
        // A second finger: whatever the first one was doing is called off.
        onSecondFinger: () => {
          finishDrag(false)
          press = null
          if (followDroneRef.current) startInactivityTimer()
        },
        onMove: () => { if (followDroneRef.current) startInactivityTimer() },
      })

      const setCameraInputs = (on: boolean) => {
        ctl.enableRotate = on
        ctl.enableTranslate = on
        ctl.enableTilt = on
      }
      // Ends a waypoint drag however the press finished: commits the new spot
      // when the pointer moved, otherwise it was a tap and selects the
      // waypoint. Always hands the camera back, so a waypoint can never leave
      // the map locked (the release may land outside the map, or a touch may
      // turn into a pinch without a LEFT_UP).
      const finishDrag = (commit: boolean) => {
        const id = draggingIdRef.current
        if (!id) return
        if (commit && pressMoved && grab?.now) {
          const carto = Cesium.Cartographic.fromCartesian(grab.now)
          useMissionStore.getState().updateWaypoint(id, {
            lat: Math.round(Cesium.Math.toDegrees(carto.latitude) * 1e7) / 1e7,
            lng: Math.round(Cesium.Math.toDegrees(carto.longitude) * 1e7) / 1e7,
          })
        } else {
          route.preview(id, null)
          if (commit && !pressMoved) useMissionStore.getState().selectWaypoint(id)
        }
        draggingIdRef.current = null
        grab = null
        setCameraInputs(true)
        canvas.style.cursor = ''
      }
      const onWindowRelease = () => { orbitPress = false; finishDrag(true) }
      const onWindowCancel = () => { orbitPress = false; finishDrag(false) }
      window.addEventListener('pointerup', onWindowRelease)
      window.addEventListener('pointercancel', onWindowCancel)
      window.addEventListener('blur', onWindowCancel)
      inputCleanupRef.current = () => {
        window.removeEventListener('pointerup', onWindowRelease)
        window.removeEventListener('pointercancel', onWindowCancel)
        window.removeEventListener('blur', onWindowCancel)
        canvas.removeEventListener('contextmenu', noMenu)
        touch.detach()
      }

      // LEFT_DOWN: pause follow temporarily; arm a waypoint drag if pressed on one.
      handler.setInputAction((down: CesiumNS.ScreenSpaceEventHandler.PositionedEvent) => {
        press = { x: down.position.x, y: down.position.y }
        pressMoved = false
        if (followDroneRef.current) startInactivityTimer()
        const id = readOnlyRef.current || touch.spoiled() ? null : route.hit(down.position.x, down.position.y, reach())
        const from = id && route.positionOf(id), on = id && route.screenOf(id)
        if (id && from && on) {
          draggingIdRef.current = id
          grab = { dx: on.x - down.position.x, dy: on.y - down.position.y, from, now: null }
          setCameraInputs(false)
        }
      }, Cesium.ScreenSpaceEventType.LEFT_DOWN)

      // MOUSE_MOVE: drag a waypoint, tell a click from a pan, hover cursor.
      let lastHover = 0
      handler.setInputAction((move: CesiumNS.ScreenSpaceEventHandler.MotionEvent) => {
        if (orbitPress && followDroneRef.current) startInactivityTimer()
        if (press) {
          if (!pressMoved && Math.hypot(move.endPosition.x - press.x, move.endPosition.y - press.y) > tapPx()) {
            pressMoved = true
          }
          if (followDroneRef.current) startInactivityTimer()
          if (!draggingIdRef.current || !pressMoved) return
          canvas.style.cursor = 'grabbing'
          // Slide it level, at its own height, so it stays under the pointer.
          const ray = grab && viewer.camera.getPickRay(new Cesium.Cartesian2(move.endPosition.x + grab.dx, move.endPosition.y + grab.dy))
          if (!grab || !ray) return
          const up = Cesium.Cartesian3.normalize(grab.from, new Cesium.Cartesian3())
          const spot = Cesium.IntersectionTests.rayPlane(ray, Cesium.Plane.fromPointNormal(grab.from, up))
          // Toward the horizon a pixel is kilometres: stop there.
          if (!spot || Cesium.Cartesian3.distance(spot, viewer.camera.positionWC)
              > 8 * Cesium.Cartesian3.distance(grab.from, viewer.camera.positionWC)) return
          grab.now = spot
          route.preview(draggingIdRef.current, spot)
          return
        }
        // Hover: show that waypoints can be grabbed (picking is throttled).
        if (readOnlyRef.current) return
        const now = performance.now()
        if (now - lastHover < 80) return
        lastHover = now
        canvas.style.cursor = route.hit(move.endPosition.x, move.endPosition.y, reach()) ? 'grab' : ''
      }, Cesium.ScreenSpaceEventType.MOUSE_MOVE)

      // LEFT_UP: end a drag, or click to select / add.
      handler.setInputAction((up: CesiumNS.ScreenSpaceEventHandler.PositionedEvent) => {
        // No press: a second finger called it off. Cesium sends this LEFT_UP
        // for the first finger the moment the second one lands.
        const tapped = press !== null && !pressMoved && !touch.spoiled()
        press = null
        if (draggingIdRef.current) { finishDrag(true); return }
        if (!tapped) return

        // Regular click - select or add waypoint
        if (readOnlyRef.current) return
        const picked = viewer.scene.pick(up.position)
        if (picked?.id?._id?.startsWith?.('sv-')) return // survey vertex click

        const store = useMissionStore.getState()
        const cart = viewer.scene.pickPosition(up.position)
          ?? viewer.camera.pickEllipsoid(up.position, Cesium.Ellipsoid.WGS84)
        if (!cart) return
        const carto = Cesium.Cartographic.fromCartesian(cart)
        const lat = Cesium.Math.toDegrees(carto.latitude)
        const lng = Cesium.Math.toDegrees(carto.longitude)

        if (store.surveyMode) {
          store.addSurveyPoint(lat, lng)
        } else {
          store.addWaypoint(lat, lng)
        }
      }, Cesium.ScreenSpaceEventType.LEFT_UP)

      // ── Chase-cam: runs every frame via preUpdate ──────────────────────
      // Positions the camera behind and above the drone, oriented
      // to follow the drone's heading. Called every frame so the chase stays
      // smooth between telemetry ticks. Any mouse interaction releases it.
      // Reuse a single ConstantProperty for rotation instead of allocating
      // a new one every frame - setValue updates it in-place with no GC churn.
      let droneRotationProp: CesiumNS.ConstantProperty | null = null
      const chaseCamHandler = () => {
        // Keep the heading arrow world-aligned every frame. billboard.rotation
        // is in screen space (CCW positive), so we offset by camera.heading
        // to cancel out the camera's own yaw before applying drone heading.
        if (droneEntityRef.current?.billboard) {
          const rotRad = viewer.camera.heading - Cesium.Math.toRadians(droneHeadingRef.current)
          if (!droneRotationProp) {
            droneRotationProp = new Cesium.ConstantProperty(rotRad)
            droneEntityRef.current.billboard.rotation = droneRotationProp
          } else {
            droneRotationProp.setValue(rotRad)
          }
        }

        if (!followDroneRef.current || !dronePosRef.current) return

        const dp = dronePosRef.current
        // globe.getHeight() samples the same terrain dataset that
        // HeightReference.RELATIVE_TO_GROUND uses for the drone billboard - both
        // go through the same DEM. This guarantees the camera is placed at the
        // same absolute height as the rendered drone entity, regardless of whether
        // PX4 has sent home_alt yet (which caused the underground-camera bug at
        // elevated sites like Hyderabad where absAlt=0 before home is set).
        const droneCarto = Cesium.Cartographic.fromDegrees(dp.lng, dp.lat)
        const surfaceAlt = viewer.scene.globe.getHeight(droneCarto)
          ?? Math.max(dp.absAlt - dp.relAlt, 0)   // fallback: infer from PX4 if terrain not yet loaded
        const droneAbsPos = Cesium.Cartesian3.fromDegrees(dp.lng, dp.lat, surfaceAlt + dp.relAlt)

        if (camModeRef.current === 'follow') {
          // ── Follow / Chase mode - body-frame camera ─────────────────────
          //
          // All positioning is done in the drone's local ENU frame (East-North-Up)
          // at the drone's ECEF position, then transformed to world ECEF.
          // This avoids Euler-angle gimbal lock and never inverts the horizon.
          //
          // Aircraft body axes in ENU (heading measured CW from North):
          //   Forward: (sin H,  cos H, 0)
          //   Right:   (cos H, -sin H, 0)
          //   Up:      (0,      0,     1)
          //
          // Camera is placed behindM in the −forward direction and upM in +up,
          // then looks 20 m ahead of the drone (not at the drone center).
          const headingRad = Cesium.Math.toRadians(droneHeadingRef.current)
          const sinH = Math.sin(headingRad)
          const cosH = Math.cos(headingRad)
          const { behindM, upM } = followOffsetRef.current

          // Local ENU frame at drone's ECEF position
          const enuToEcef = Cesium.Transforms.eastNorthUpToFixedFrame(droneAbsPos)

          // Camera offset in ENU: behind = −forward, above = +Z
          const camOffsetENU = new Cesium.Cartesian3(-sinH * behindM, -cosH * behindM, upM)
          // multiplyByPoint applies translation + rotation → gives absolute ECEF position
          const targetCamPos = Cesium.Matrix4.multiplyByPoint(enuToEcef, camOffsetENU, new Cesium.Cartesian3())

          // Look-at target: 20 m ahead in drone's forward direction
          const lookOffsetENU = new Cesium.Cartesian3(sinH * 20, cosH * 20, 0)
          const targetLookPos = Cesium.Matrix4.multiplyByPoint(enuToEcef, lookOffsetENU, new Cesium.Cartesian3())

          // Initialise smooth state on first frame
          if (!camSmoothPosRef.current) {
            camSmoothPosRef.current  = Cesium.Cartesian3.clone(targetCamPos)
            camSmoothLookRef.current = Cesium.Cartesian3.clone(targetLookPos)
          }

          const smoothPos = camSmoothPosRef.current
          const smoothLook = camSmoothLookRef.current ?? Cesium.Cartesian3.clone(targetLookPos)
          camSmoothLookRef.current = smoothLook
          if (!userInteractingRef.current) {
            // EMA-smooth camera position and look target (α=0.08 ≈ 200 ms lag at 60 fps)
            Cesium.Cartesian3.lerp(smoothPos,  targetCamPos,  0.08, smoothPos)
            Cesium.Cartesian3.lerp(smoothLook, targetLookPos, 0.08, smoothLook)

            // Direction vector: from camera toward look target
            const direction = Cesium.Cartesian3.subtract(
              smoothLook,
              smoothPos,
              new Cesium.Cartesian3(),
            )
            Cesium.Cartesian3.normalize(direction, direction)

            // Up vector: ENU +Z (radial outward from Earth center at drone position).
            // Using ENU up - not body up - keeps the horizon level regardless of
            // drone pitch/roll and prevents any camera inversion.
            const upECEF = Cesium.Matrix4.multiplyByPointAsVector(
              enuToEcef,
              new Cesium.Cartesian3(0, 0, 1),
              new Cesium.Cartesian3(),
            )
            Cesium.Cartesian3.normalize(upECEF, upECEF)

            // setView with direction+up avoids all Euler-angle heading/pitch/roll
            // ambiguity - Cesium computes right = cross(direction, up) internally.
            viewer.camera.setView({
              destination: camSmoothPosRef.current,
              orientation: { direction, up: upECEF },
            })
          }
        } else {
          // ── Perspective / Orbit mode ────────────────────────────────────
          // Camera translates with the drone while preserving whatever
          // heading/pitch/roll the user has set. When the user is orbiting,
          // we track the offset live so resuming translate uses the new angle.
          if (userInteractingRef.current) {
            perspOffsetRef.current = Cesium.Cartesian3.subtract(
              viewer.camera.position,
              droneAbsPos,
              perspOffsetRef.current ?? new Cesium.Cartesian3(),
            )
            camSmoothPosRef.current = Cesium.Cartesian3.clone(viewer.camera.position)
            return
          }

          if (!perspOffsetRef.current) {
            perspOffsetRef.current = Cesium.Cartesian3.subtract(
              viewer.camera.position,
              droneAbsPos,
              new Cesium.Cartesian3(),
            )
            camSmoothPosRef.current = Cesium.Cartesian3.clone(viewer.camera.position)
          }

          const offset = perspOffsetRef.current
          const smoothPos = camSmoothPosRef.current ?? Cesium.Cartesian3.clone(viewer.camera.position)
          camSmoothPosRef.current = smoothPos
          const targetPos = Cesium.Cartesian3.add(
            droneAbsPos,
            offset,
            new Cesium.Cartesian3(),
          )
          Cesium.Cartesian3.lerp(smoothPos, targetPos, 0.10, smoothPos)
          // Preserve user's current orientation: read heading/pitch/roll then
          // re-apply at the new position via setView so the camera frame stays
          // valid (direct .position assignment leaves direction/up undefined).
          viewer.camera.setView({
            destination: smoothPos,
            orientation: {
              heading: viewer.camera.heading,
              pitch:   viewer.camera.pitch,
              roll:    viewer.camera.roll,
            },
          })
        }
      }
      viewer.scene.preUpdate.addEventListener(chaseCamHandler)

      // Middle/right drag also temporarily pauses follow; user re-engages by
      // letting the inactivity timer fire or pressing the Follow button again.
      handler.setInputAction(() => {
        orbitPress = true
        if (followDroneRef.current) startInactivityTimer()
      }, Cesium.ScreenSpaceEventType.MIDDLE_DOWN)
      handler.setInputAction(() => {
        orbitPress = true
        if (followDroneRef.current) startInactivityTimer()
      }, Cesium.ScreenSpaceEventType.RIGHT_DOWN)
      handler.setInputAction(() => { orbitPress = false }, Cesium.ScreenSpaceEventType.MIDDLE_UP)
      handler.setInputAction(() => { orbitPress = false }, Cesium.ScreenSpaceEventType.RIGHT_UP)
      // Scroll adjusts the follow distance so the user can zoom in/out while
      // following. When NOT in follow mode, Cesium's own WHEEL handler (on a
      // separate ScreenSpaceEventHandler) handles zoom normally.
      handler.setInputAction((delta: number) => {
        if (followDroneRef.current) {
          // delta > 0: wheel forward (zoom in) → shrink range; < 0: zoom out
          const cur = followOffsetRef.current
          followOffsetRef.current = { ...cur, behindM: Math.max(10, Math.min(200, cur.behindM - delta * 0.02)) }
        }
      }, Cesium.ScreenSpaceEventType.WHEEL)

      setViewerReady(true)
      // Store the chaseCamHandler removal callback for cleanup
      chaseCleanupRef.current = () => viewer.scene.preUpdate.removeEventListener(chaseCamHandler)
      setNavViewer(viewer)
      // DEV ONLY, like __hyrakSocket: lets a test read the camera.
      if (process.env.NODE_ENV !== 'production') (window as unknown as Record<string, unknown>).__hyrakMap3D = viewer
    })

    return () => {
      destroyed = true
      if (lightHeartbeat) window.clearInterval(lightHeartbeat)
      if (inactivityTimerRef.current) clearTimeout(inactivityTimerRef.current)
      chaseCleanupRef.current?.()
      chaseCleanupRef.current = null
      inputCleanupRef.current?.()
      inputCleanupRef.current = null
      pauseFollowRef.current = null
      setNavViewer(null)
      handlerRef.current?.destroy()
      routeRef.current?.destroy()
      routeRef.current = null
      viewerRef.current?.destroy()
      viewerRef.current = null
      CesiumRef.current = null
      svEntitiesRef.current = []
      surveyEntityRef.current = null
      droneEntityRef.current = null
      droneTagRef.current = null
      fleetEntitiesRef.current.clear()
      fleetTagsRef.current.clear()
      flewRef.current = false
      draggingIdRef.current = null
      setViewerReady(false)
    }
  }, [])

  // ── Sync waypoints + path ────────────────────────────────────────────────
  useEffect(() => {
    const viewer = viewerRef.current
    const Cesium = CesiumRef.current
    if (!viewer || !Cesium) return

    routeRef.current?.update({
      waypoints, selectedId, terrainFollow, currentIndex: missionCurrentIndex,
      // The return point is not part of the path: the drone goes there only
      // when Return is used.
      rtl: waypoints.length > 0 ? getRtlWaypoint() : null,
      home: homePosition, ...buildSmoothCoords(waypoints),
    })

    // Fly to first waypoint if not done yet
    if (waypoints.length > 0 && !flewRef.current) {
      flewRef.current = true
      const wp0 = waypoints[0]
      flyToPoint(Cesium, viewer, wp0.lng, wp0.lat, 2)
    }
  }, [waypoints, selectedId, missionCurrentIndex, terrainFollow, viewerReady, rtlPosition, homePosition, getRtlWaypoint])

  // ── Survey polygon ───────────────────────────────────────────────────────
  useEffect(() => {
    const viewer = viewerRef.current
    const Cesium = CesiumRef.current
    if (!viewer || !Cesium) return

    // Clear old survey entities
    if (surveyEntityRef.current) {
      viewer.entities.remove(surveyEntityRef.current)
      surveyEntityRef.current = null
    }
    svEntitiesRef.current.forEach(e => viewer.entities.remove(e))
    svEntitiesRef.current = []

    if (!surveyMode || surveyPolygon.length === 0) return

    // Survey polygon fill
    if (surveyPolygon.length >= 3) {
      surveyEntityRef.current = viewer.entities.add({
        polygon: {
          hierarchy: new Cesium.PolygonHierarchy(
            surveyPolygon.map((p: { lat: number; lng: number }) =>
              Cesium.Cartesian3.fromDegrees(p.lng, p.lat, 2)
            )
          ),
          material: new Cesium.Color(0.66, 0.33, 0.97, 0.18),
          heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
        },
      })
    }

    // Its edge, on the ground (a polygon on terrain cannot draw its own).
    if (surveyPolygon.length >= 2) {
      const ring = surveyPolygon.length >= 3 ? [...surveyPolygon, surveyPolygon[0]] : surveyPolygon
      svEntitiesRef.current.push(viewer.entities.add({
        polyline: {
          positions: ring.map(p => Cesium.Cartesian3.fromDegrees(p.lng, p.lat)),
          width: 4 * uiSize(), clampToGround: true,
          material: new Cesium.PolylineDashMaterialProperty({
            color: Cesium.Color.fromCssColorString('#c084fc'), gapColor: Cesium.Color.fromCssColorString('#3b0764').withAlpha(0.7), dashLength: 18 * uiSize(),
          }),
        },
      }))
    }

    // Survey corners, numbered like the waypoints
    surveyPolygon.forEach((p: { lat: number; lng: number }, i: number) => {
      const pic = markerPicture(String(i + 1), '#a855f7', 'normal', uiSize())
      const entity = viewer.entities.add({
        id: `sv-${i}`,
        position: Cesium.Cartesian3.fromDegrees(p.lng, p.lat, 1),
        billboard: {
          image: pic.canvas.toDataURL(), width: pic.size, height: pic.size,
          heightReference: Cesium.HeightReference.RELATIVE_TO_GROUND,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      })
      svEntitiesRef.current.push(entity)
    })
    viewer.scene.requestRender()
  }, [surveyPolygon, surveyMode, viewerReady])

  // ── Drone live position ──────────────────────────────────────────────────
  const updateDrone = useCallback(() => {
    const viewer = viewerRef.current
    const Cesium = CesiumRef.current
    if (!viewer || !Cesium) return

    const dronePos = telemetry?.position
    if (!dronePos || dronePos.latitude_deg === 0) return

    const ui = uiSize()
    const heading = telemetry?.heading_deg ?? 0
    const relAlt  = dronePos.relative_altitude_m ?? 0
    droneHeadingRef.current = heading
    dronePosRef.current = {
      lng: dronePos.longitude_deg,
      lat: dronePos.latitude_deg,
      relAlt,
      absAlt: dronePos.absolute_altitude_m ?? 0,
    }

    // Same height convention as waypoints/path: meters above local terrain
    // (AGL), not absolute MSL - keeps the drone aligned with the rendered
    // terrain mesh regardless of geoid/ellipsoid offset at this location.
    const position = Cesium.Cartesian3.fromDegrees(
      dronePos.longitude_deg,
      dronePos.latitude_deg,
      relAlt,
    )

    if (droneEntityRef.current) {
      const ent = droneEntityRef.current
      ent.position = new Cesium.ConstantPositionProperty(position)
      setTag(Cesium, droneTagRef, viewer, position, heightTag(relAlt), 40)
    } else {
      droneEntityRef.current = viewer.entities.add({
        position,
        billboard: {
          image: droneImage(),
          width: 56 * ui,
          height: 56 * ui,
          heightReference: Cesium.HeightReference.RELATIVE_TO_GROUND,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      })

      setTag(Cesium, droneTagRef, viewer, position, heightTag(relAlt), 40)

      // Fly to drone if no waypoints yet.
      // Height must be above terrain - use globe.getHeight so sites at elevated
      // altitude (e.g. Hyderabad ≈ 525 m) don't land the camera underground.
      if (!flewRef.current && useMissionStore.getState().waypoints.length === 0) {
        flewRef.current = true
        flyToPoint(Cesium, viewer, dronePos.longitude_deg, dronePos.latitude_deg, 1.5)
      }
    }
  }, [telemetry, viewerReady])

  useEffect(() => { updateDrone() }, [updateDrone])

  // ── Fleet drone positions (swarm mode) ───────────────────────────────────
  useEffect(() => {
    const viewer = viewerRef.current
    const Cesium = CesiumRef.current
    if (!viewer || !Cesium) return

    // Remove all fleet entities when swarm is off or viewer not ready
    if (!swarmEnabled || !viewerReady) {
      for (const entity of fleetEntitiesRef.current.values()) {
        viewer.entities.remove(entity)
      }
      for (const t of fleetTagsRef.current.values()) if (t.current) viewer.entities.remove(t.current)
      fleetEntitiesRef.current.clear()
      fleetTagsRef.current.clear()
      return
    }

    const currentIds = new Set(Object.keys(fleetDrones).map(Number))

    // Remove entities for drones that were removed from the fleet
    for (const [id, entity] of fleetEntitiesRef.current) {
      if (!currentIds.has(id)) {
        viewer.entities.remove(entity)
        fleetEntitiesRef.current.delete(id)
        const tag = fleetTagsRef.current.get(id)?.current
        if (tag) viewer.entities.remove(tag)
        fleetTagsRef.current.delete(id)
      }
    }

    // Add or update each fleet drone's entity
    for (const drone of Object.values(fleetDrones)) {
      const pos = drone.telemetry?.position
      if (!pos || pos.latitude_deg === 0) continue

      const color    = Cesium.Color.fromCssColorString(drone.color)
      const position = Cesium.Cartesian3.fromDegrees(
        pos.longitude_deg, pos.latitude_deg, pos.relative_altitude_m ?? 0
      )
      let tag = fleetTagsRef.current.get(drone.id)
      if (!tag) fleetTagsRef.current.set(drone.id, tag = { current: null })
      setTag(Cesium, tag, viewer, position, `${drone.name}  ${heightTag(pos.relative_altitude_m ?? 0)}`, 24)

      if (fleetEntitiesRef.current.has(drone.id)) {
        const entity = fleetEntitiesRef.current.get(drone.id)!
        entity.position = new Cesium.ConstantPositionProperty(position)
      } else {
        const entity = viewer.entities.add({
          id: `fleet-${drone.id}`,
          position,
          point: {
            pixelSize: 14,
            color,
            outlineColor: Cesium.Color.WHITE,
            outlineWidth: 2.5,
            heightReference: Cesium.HeightReference.RELATIVE_TO_GROUND,
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
        })
        fleetEntitiesRef.current.set(drone.id, entity)
      }
    }
  }, [fleetDrones, swarmEnabled, viewerReady])

  return (
    <div style={{ position: 'absolute', inset: 0 }}>
      <div ref={containerRef} style={{ position: 'absolute', inset: 0 }} />
      {/* While Cesium initialises, a calm themed placeholder instead of an
          empty canvas. */}
      {!viewerReady && (
        <div role="status" className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-app-surface-2 text-app-text-muted pointer-events-none">
          <span aria-hidden className="h-5 w-5 rounded-full border-2 border-app-border-strong border-t-transparent animate-spin" />
          <span className="text-[13px] font-semibold">Loading 3D map</span>
        </div>
      )}
      {showNav && navViewer && CesiumRef.current && (
        <Map3DNavControls Cesium={CesiumRef.current} viewer={navViewer}
          onUse={() => pauseFollowRef.current?.()}
          style={navStyle ?? { right: 8, top: 52 }} />
      )}

      {/* Camera mode is controlled via the Follow split-button in the mission toolbar */}
    </div>
  )
}
