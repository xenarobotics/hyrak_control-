'use client'

// FLY - the one flight window (it was /command until 2026-12-16, when the old
// /fly page went; that route now redirects here).
//
// The global status bar above carries the link, the aircraft's state and
// HOLD / RTL / LAND / KILL; this page adds its avoidance state to that bar
// (AvoidChips). Below it, fixed places, no chrome floating over the picture
// except the stage's own switches:
//   centre  the stage - three views: the raw video (with the Fly tab's
//           configurable OSD), the processed video (what the running AI
//           module sees, its results drawn on; see AiView) and the map (2D or
//           3D). One is the main view, the others are pictures-in-picture
//           pinned to corners (the processed one while a module runs).
//           Raw | Processed | Map switch top left, with the processed feed's
//           source (boxes drawn here, or the server's annotated video) beside
//           it; click a PiP to make it the main view, drag it to another
//           corner. Top right: the picture setting (Fill, Source, 16:9, 4:3,
//           1:1) for both videos.
//   right   the dock, four tabs, one at a time: setup (readouts, link,
//           fleet, all telemetry), avoidance (+ optional radar and
//           forward-depth views, indoor navigation), AI (pick a model, then
//           its panel) and copilot. Drag its edge to resize; P hides it. The
//           drone's messages are in the top bar, on every page.
//   bottom  the action bar: the two links (telemetry, video), arm, take off,
//           fly the mission; then the mission's altitude profile and
//           next / left / time.
// Below 768px: stage, links, dock, with the action bar pinned at the bottom.
//
// Keys: M swaps video and map, P shows/hides the dock.
// Swapping never remounts the video or the map, so the stream never restarts.
// The map is read-only here (edit missions on the Mission tab).

import { useCallback, useEffect, useRef, useState } from 'react'
import { useAccess } from '@/hooks/useAccess'
import dynamic from 'next/dynamic'
import { Maximize, Minimize, Scaling, PanelRightClose, PanelRightOpen, X, ShieldCheck, Bot, SlidersHorizontal, Video, Map as MapIcon, AudioLines, ScanEye } from 'lucide-react'
import { getSocket } from '@/lib/socket'
import { useSwarmStore } from '@/store/swarm'
import { useDroneStore } from '@/store/drone'
import { useMissionStore } from '@/store/mission'
import { getVideoSource } from '@/lib/videoSource'
import { cn } from '@/lib/utils'
import { VideoStream } from '@/components/video/VideoStream'
import { CameraWall } from '@/components/video/CameraWall'
import { AspectFrame } from '@/components/video/AspectFrame'
import { PictureFitMenu, useVideoAspect } from '@/components/video/PictureFitMenu'
import { innerFit, type FeedMode } from '@/lib/videoSettings'
import { SetupPanel } from '@/components/command/SetupPanel'
import { AvoidancePanel } from '@/components/avoidance/AvoidancePanel'
import { AvoidChips } from '@/components/command/AvoidChips'
import { ActionBar } from '@/components/command/ActionBar'
import { MissionBar } from '@/components/command/MissionBar'
import { ObstacleRadar, DepthStrip } from '@/components/command/ObstacleRadar'
import { useAvoidanceLive } from '@/components/command/useAvoidanceLive'
import { useUiMode } from '@/hooks/useUiMode'
import { useClientValue, useHydrated } from '@/hooks/useClientValue'
import { SimpleCommand } from '@/components/simple/SimpleCommand'
import { IndoorNavCard } from '@/components/command/IndoorNavCard'
import { AiView } from '@/components/command/AiView'
import { AiPanel } from '@/components/command/AiPanel'
import { useAiModule } from '@/components/command/useAiModule'
import { useLibraryEntry } from '@/components/models/useModelLibrary'
import { ViewOnlyFence } from '@/components/layout/ViewOnly'
import { useLiveScope } from '@/hooks/useLiveScope'
import { useResolvedDroneId } from '@/lib/droneId'
import { FcMessageLog } from '@/components/layout/FcMessageLog'
import { FOCUS_LINK_EVENT } from '@/lib/focusLink'
import { FOCUS, FOCUS_OVERLAY, OVERLAY_BTN } from '@/components/controls/flightStyles'
import { CopilotPanel } from '@/components/copilot/CopilotPanel'
import { CopilotHost } from '@/components/copilot/CopilotHost'
import { CopilotVideoOverlay } from '@/components/copilot/CopilotVideoOverlay'
import { PushToTalkFab } from '@/components/copilot/PushToTalk'
import { useCopilotStore } from '@/lib/copilot'

const mapLoading = () => (
    <div className="w-full h-full flex items-center justify-center bg-app-surface-2">
        <p className="text-[13px] text-app-text-muted">Loading map</p>
    </div>
)
const MissionMap = dynamic(() => import('@/components/mission/MissionMap'), { ssr: false, loading: mapLoading })
const MissionMap3D = dynamic(() => import('@/components/mission/MissionMap3D'), { ssr: false, loading: mapLoading })
// Swarm: the map shows the whole fleet (staff only).
const FleetMap = dynamic(() => import('@/components/swarm/FleetMap'), { ssr: false, loading: mapLoading })

type View = 'video' | 'map' | 'ai'
type Corner = 'bl' | 'br' | 'tl' | 'tr'
type PipSize = 's' | 'm' | 'l'
type DockTab = 'setup' | 'avoid' | 'ai' | 'copilot'
interface Layout {
    big: View
    corners: Record<View, Corner>   // where each view sits while it is a PiP
    size: PipSize; dockW: number; dockHidden: boolean; tab: DockTab
    map3d: boolean; radar: boolean; depth: boolean
}

const DEFAULT: Layout = {
    big: 'video', corners: { video: 'br', map: 'br', ai: 'bl' }, size: 'm', dockW: 340,
    dockHidden: false, tab: 'setup', map3d: false, radar: false, depth: false,
}
// v5: four tabs, Setup first. A v4 layout keeps its views and sizes and opens
// on Setup once (its tab may be one that no longer exists).
const STORE_KEY = 'hyrak-command-layout-v5'
const V4_STORE_KEY = 'hyrak-command-layout-v4'
const OLD_STORE_KEY = 'hyrak-command-layout-v3'   // single-PiP layout, migrated once
const PIP_DIMS: Record<PipSize, [number, number]> = { s: [240, 150], m: [336, 210], l: [460, 288] }
const EDGE = 10             // PiP gap to the stage edge
const DOCK_MIN = 280, DOCK_MAX = 600
const TABS: { id: DockTab; label: string; hint: string; icon: typeof Bot }[] = [
    { id: 'setup', label: 'Setup', hint: 'Readouts, link, devices and all telemetry', icon: SlidersHorizontal },
    { id: 'avoid', label: 'Avoid', hint: 'Obstacle avoidance', icon: ShieldCheck },
    { id: 'ai', label: 'AI', hint: 'Pick and run an AI model', icon: Bot },
    { id: 'copilot', label: 'Copilot', hint: 'Copilot: fly and ask by voice', icon: AudioLines },
]
// The dock and the action bar follow the theme.

function loadLayout(): Layout {
    try {
        const raw = localStorage.getItem(STORE_KEY)
        if (raw) {
            const l = JSON.parse(raw)
            return { ...DEFAULT, ...l, corners: { ...DEFAULT.corners, ...(l.corners ?? {}) } }
        }
        const v4 = localStorage.getItem(V4_STORE_KEY)
        if (v4) {
            const l = JSON.parse(v4)
            return { ...DEFAULT, ...l, corners: { ...DEFAULT.corners, ...(l.corners ?? {}) }, tab: 'setup' }
        }
        const old = localStorage.getItem(OLD_STORE_KEY)
        if (old) {                       // v3: one PiP with one `corner`
            const { corner, ...rest } = JSON.parse(old)
            const c: Corner = corner ?? 'br'
            const other: Corner = `${c[0]}${c[1] === 'l' ? 'r' : 'l'}` as Corner
            return { ...DEFAULT, ...rest, corners: { video: c, map: c, ai: other }, tab: 'setup' }
        }
    } catch { /* storage unavailable */ }
    return DEFAULT
}
// Read once per page load and kept in step by saveLayout, so the hydration-
// safe read below always gets the same object until the layout changes.
let cachedLayout: Layout | null = null
const savedLayout = (): Layout => (cachedLayout ??= loadLayout())

function saveLayout(l: Layout) {
    cachedLayout = l
    try { localStorage.setItem(STORE_KEY, JSON.stringify(l)) } catch { /* not critical */ }
}

const flipH = (c: Corner): Corner => `${c[0]}${c[1] === 'l' ? 'r' : 'l'}` as Corner
const flipV = (c: Corner): Corner => `${c[0] === 't' ? 'b' : 't'}${c[1]}` as Corner

// Corner of every PiP: its own saved corner, or - when an earlier PiP already
// sits there - the one across, so two PiPs never stack.
function placePips(small: View[], corners: Record<View, Corner>): Partial<Record<View, Corner>> {
    const out: Partial<Record<View, Corner>> = {}
    const taken = new Set<Corner>()
    for (const v of small) {
        let c = corners[v]
        for (const alt of [c, flipH(c), flipV(c), flipH(flipV(c))]) {
            if (!taken.has(alt)) { c = alt; break }
        }
        taken.add(c)
        out[v] = c
    }
    return out
}

function pipBox(corner: Corner, size: PipSize, narrow: boolean): React.CSSProperties {
    const [w, h] = PIP_DIMS[size]
    const pos: React.CSSProperties = { width: w, height: h, maxWidth: narrow ? '33%' : '45%', maxHeight: narrow ? '33%' : '45%' }
    if (corner[0] === 'b') pos.bottom = EDGE; else pos.top = EDGE
    if (corner[1] === 'l') pos.left = EDGE; else pos.right = EDGE
    return pos
}

function Toggle({ on, label, hint, onClick }: { on: boolean; label: string; hint: string; onClick: () => void }) {
    return (
        <button onClick={onClick} title={hint} aria-pressed={on}
            data-on={on || undefined} className="hy-pill flex-1">
            {label} <span className="font-normal">{on ? 'on' : 'off'}</span>
        </button>
    )
}

/** A segmented switch drawn over the stage (video or map). */
function FullScreenButton() {
    const [on, setOn] = useState(false)
    useEffect(() => {
        const sync = () => setOn(!!document.fullscreenElement)
        document.addEventListener('fullscreenchange', sync)
        return () => document.removeEventListener('fullscreenchange', sync)
    }, [])
    const label = on ? 'Leave full screen' : 'Full screen'
    return (
        <button title={label} aria-label={label} aria-pressed={on}
            onClick={() => { void (on ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() => {}) }}
            className={cn(OVERLAY_BTN, FOCUS_OVERLAY, 'hidden md:inline-flex h-9 w-9 px-0')}>
            {on ? <Minimize size={16} /> : <Maximize size={16} />}
        </button>
    )
}

function StageSeg<T extends string>({ value, options, onChange, label }: {
    value: T; options: { id: T; label: string; icon?: React.ReactNode; hint?: string }[]; onChange: (v: T) => void; label: string
}) {
    return (
        <div role="group" aria-label={label}
            className="flex gap-0.5 p-1 rounded-full bg-overlay-scrim shadow-[var(--app-shadow)]">
            {options.map(o => (
                <button key={o.id} onClick={() => onChange(o.id)} aria-pressed={value === o.id} title={o.hint}
                    className={cn('flex items-center gap-1.5 h-8 pointer-coarse:h-10 px-3 sm:px-3.5 rounded-full text-[13px] font-bold transition-colors duration-[140ms]', FOCUS_OVERLAY,
                        value === o.id ? 'bg-overlay-text text-[hsl(var(--app-bg))]'
                            : 'text-overlay-muted hover:text-overlay-text')}>
                    {o.icon}{o.label}
                </button>
            ))}
        </div>
    )
}

// Normal mode (anyone can fly) or Dev mode (this full engineering screen).
export default function FlyPage() {
    const [uiMode] = useUiMode()
    if (uiMode === null) return null
    return uiMode === 'normal' ? <SimpleCommand /> : <DevCommand />
}

function DevCommand() {
    const mounted = useHydrated()
    // The saved layout comes in hydration-safely; the first change made here
    // forks it into local state (and saveLayout keeps the cache in step).
    const saved = useClientValue(savedLayout, DEFAULT)
    const [own, setOwn] = useState<Layout | null>(null)
    const layout = own ?? saved
    // Updaters only ever run in the browser, where savedLayout() is the real
    // stored layout - so this stays stable and never forks from DEFAULT.
    const setLayout = useCallback(
        (f: (prev: Layout) => Layout) => setOwn(prev => f(prev ?? savedLayout())), [])
    const [wallOn, setWallOn] = useState(false)
    const [drag, setDrag] = useState<{ view: View; x: number; y: number } | null>(null)
    const ai = useAiModule()
    const swarmEnabled = useSwarmStore(s => s.enabled)
    // Swarm and the fleet are staff-only (docs/ACCESS_MODEL.md section 8a).
    const { isCustomer } = useAccess()
    // Workspace viewers (docs/ACCESS_MODEL.md section 8a) watch only: the
    // command surfaces below are fenced.
    const { viewOnly } = useLiveScope()
    const avoid = useAvoidanceLive()
    const copilotOn = useCopilotStore(s => s.enabled)
    const dockDrag = useRef<{ x: number; w: number } | null>(null)
    const stageRef = useRef<HTMLDivElement>(null)
    // The handheld's stage is ~600 px beside the panel: smaller insets, one at
    // a time, and no controls the panel already has.
    const [narrow, setNarrow] = useState(false)
    useEffect(() => {
        const el = stageRef.current
        if (!el) return
        const ro = new ResizeObserver(([e]) => setNarrow(e.contentRect.width < 760))
        ro.observe(el)
        return () => ro.disconnect()
    }, [])

    useEffect(() => {
        // Resync the backend to the raw feed only when no module is selected.
        // A module the operator started (from this window's AI tab, still
        // in the store after a layout change or a trip to another tab) keeps
        // running - resetting it here used to stop every AI module the moment
        // Command opened.
        if (useDroneStore.getState().mode === 'manual-control') {
            getSocket().emit('set_analysis_mode', { mode: 'manual-control' })
        }
    }, [])

    const update = useCallback((patch: Partial<Layout>) => {
        setLayout(prev => { const next = { ...prev, ...patch }; saveLayout(next); return next })
    }, [setLayout])
    // `v` becomes the main view; the old main view takes v's PiP corner.
    const makeBig = useCallback((v: View) => setLayout(prev => {
        if (prev.big === v) return prev
        const next = { ...prev, big: v, corners: { ...prev.corners, [prev.big]: prev.corners[v] } }
        saveLayout(next); return next
    }), [setLayout])
    const swap = useCallback(() => setLayout(prev => {
        const v: View = prev.big === 'map' ? 'video' : 'map'
        const next = { ...prev, big: v, corners: { ...prev.corners, [prev.big]: prev.corners[v] } }
        saveLayout(next); return next
    }), [setLayout])

    // The processed view can always be picked (it explains itself while no
    // module runs), but when the module the pilot was watching stops, the
    // raw video takes over rather than leaving an empty main view.
    // Adjusted during render: an effect would paint one frame of the empty view.
    const [wasRunning, setWasRunning] = useState(ai.running)
    if (wasRunning !== ai.running) {
        setWasRunning(ai.running)
        if (mounted && !ai.running && layout.big === 'ai') makeBig('video')
    }
    const aspect = useVideoAspect()
    const toggleDock = useCallback(() => setLayout(prev => {
        const next = { ...prev, dockHidden: !prev.dockHidden }; saveLayout(next); return next
    }), [setLayout])

    // 3D chase camera follows the aircraft while it is shown here; the
    // Mission tab's own setting is put back on the way out.
    useEffect(() => {
        if (!mounted || !layout.map3d) return
        const st = useMissionStore.getState()
        const before = st.followDrone
        st.setFollowDrone(true)
        return () => useMissionStore.getState().setFollowDrone(before)
    }, [mounted, layout.map3d])

    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            const el = e.target as HTMLElement | null
            if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)) return
            if (e.ctrlKey || e.metaKey || e.altKey) return
            if (e.key === 'm' || e.key === 'M') swap()
            if (e.key === 'p' || e.key === 'P') toggleDock()
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
    }, [swap, toggleDock])

    const onDockDrag = (e: React.MouseEvent) => {
        e.preventDefault()
        dockDrag.current = { x: e.clientX, w: layout.dockW }
        const move = (ev: MouseEvent) => {
            if (!dockDrag.current) return
            const w = Math.max(DOCK_MIN, Math.min(DOCK_MAX, dockDrag.current.w + (dockDrag.current.x - ev.clientX)))
            setLayout(prev => ({ ...prev, dockW: w }))
        }
        const up = () => {
            dockDrag.current = null
            window.removeEventListener('mousemove', move)
            window.removeEventListener('mouseup', up)
            setLayout(prev => { saveLayout(prev); return prev })
        }
        window.addEventListener('mousemove', move)
        window.addEventListener('mouseup', up)
    }

    // PiP: a click makes it the main view, a drag moves it and it snaps to
    // the nearest corner (trading places with a PiP already there).
    const onPipDown = (e: React.PointerEvent, view: View) => {
        if (e.button !== 0) return
        const stage = stageRef.current?.getBoundingClientRect()
        const box = (e.currentTarget.parentElement as HTMLElement).getBoundingClientRect()
        if (!stage) return
        const sx = e.clientX, sy = e.clientY
        const ox = sx - box.left, oy = sy - box.top
        let moved = false
        const move = (ev: PointerEvent) => {
            if (!moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 6) return
            moved = true
            setDrag({
                view,
                x: Math.max(0, Math.min(stage.width - box.width, ev.clientX - stage.left - ox)),
                y: Math.max(0, Math.min(stage.height - box.height, ev.clientY - stage.top - oy)),
            })
        }
        const up = (ev: PointerEvent) => {
            window.removeEventListener('pointermove', move)
            window.removeEventListener('pointerup', up)
            if (!moved) { makeBig(view); return }
            const cx = ev.clientX - stage.left - ox + box.width / 2
            const cy = ev.clientY - stage.top - oy + box.height / 2
            const to = `${cy > stage.height / 2 ? 'b' : 't'}${cx > stage.width / 2 ? 'r' : 'l'}` as Corner
            setLayout(prev => {
                const from = placed[view] ?? prev.corners[view]
                const corners = { ...prev.corners, [view]: to }
                for (const o of small) if (o !== view && placed[o] === to) corners[o] = from
                const next = { ...prev, corners }
                saveLayout(next); return next
            })
            setDrag(null)
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
    }

    // The processed PiP only while a module runs: without one it is an empty card.
    const views: View[] = ai.running || layout.big === 'ai' ? ['video', 'map', 'ai'] : ['video', 'map']
    const others = views.filter(v => v !== layout.big)
    const small = narrow && others.length > 1 ? others.filter(v => v !== (layout.big === 'video' ? 'ai' : 'video')) : others
    const placed = placePips(small, layout.corners)

    const boxFor = (v: View): React.CSSProperties =>
        layout.big === v
            ? { position: 'absolute', inset: 0, zIndex: 0 }
            : {
                position: 'absolute', zIndex: 30, borderRadius: 10, overflow: 'hidden',
                boxShadow: '0 10px 30px rgba(0,0,0,.6)', border: '1px solid rgba(255,255,255,.22)',
                ...pipBox(placed[v] ?? layout.corners[v], layout.size, narrow),
                ...(drag?.view === v ? { left: drag.x, top: drag.y, right: 'auto', bottom: 'auto', zIndex: 40 } : {}),
            }

    // PiP chrome: a header band (label left, size right) and the picture
    // below it. Both start a drag or, on a plain click, make the PiP the main
    // view; the size button sits inside the band, so no two controls overlap.
    const pipChrome = (view: View, label: string) => (
        <>
            <div onPointerDown={e => onPipDown(e, view)} role="button" aria-label={`Show ${label} full screen`}
                className="absolute inset-x-0 bottom-0 top-11 z-[1500] cursor-pointer touch-none select-none" style={{ background: 'transparent' }} />
            <div onPointerDown={e => onPipDown(e, view)}
                className="absolute top-0 inset-x-0 h-11 px-1.5 z-[1600] flex items-center justify-between cursor-pointer touch-none select-none"
                title="Click to enlarge, drag to move">
                <span className="px-2 py-1 rounded-md text-[12px] font-bold bg-overlay-scrim text-overlay-text">
                    {label}</span>
                <button onPointerDown={e => e.stopPropagation()}
                    onClick={() => update({ size: layout.size === 's' ? 'm' : layout.size === 'm' ? 'l' : 's' })}
                    className={cn(OVERLAY_BTN, 'w-8 px-0', FOCUS_OVERLAY)}
                    title={`Picture size: ${layout.size === 's' ? 'small' : layout.size === 'm' ? 'medium' : 'large'}`} aria-label="Picture size">
                    <Scaling size={14} /></button>
            </div>
        </>
    )

    const dockHidden = mounted && layout.dockHidden
    // Swarm mode has no AVOID tab: a persisted 'avoid' left the dock blank.
    // Customers have it since phase 2b, for their own drone
    // (docs/ACCESS_MODEL.md 8b; the server scopes every route to it).
    const noAvoid = swarmEnabled
    const activeTab: DockTab = noAvoid && layout.tab === 'avoid' ? 'setup' : layout.tab
    const mapBig = layout.big === 'map'
    const runningMod = useLibraryEntry(ai.mode)
    // On a phone the link menu is inside the status sheet, so "Connect"
    // anywhere on this page opens Setup, where the link section is.
    useEffect(() => {
        const show = () => { if (window.matchMedia('(max-width: 767px)').matches) update({ tab: 'setup', dockHidden: false }) }
        window.addEventListener(FOCUS_LINK_EVENT, show)
        return () => window.removeEventListener(FOCUS_LINK_EVENT, show)
    }, [update])
    const openAiTab = () => update({ tab: 'ai', dockHidden: false })
    // Running a model shows what it sees: boxes can only be tapped (to pick
    // who to follow) on the processed view, never on the raw one.
    const runModule = (m: string) => { ai.toggle(m); update({ tab: 'ai' }); makeBig('ai') }

    const tabs = TABS.filter(tb => !(tb.id === 'avoid' && noAvoid))
    const tabIdx = Math.max(0, tabs.findIndex(tb => tb.id === activeTab))
    const bigSel: 'video' | 'map' | 'ai' = layout.big
    // Avoid tab with no drone: one empty state, filling the panel.
    const avoidDroneId = useResolvedDroneId()

    return (
        <div className="flex flex-col h-full min-h-0 text-app-text overflow-y-auto md:overflow-hidden">
            {/* Command's own status (avoidance, home) goes into the global bar. */}
            <AvoidChips avoid={avoid} />

            <div className="flex flex-col md:flex-row md:flex-1 md:min-h-0">
                {/* ── Stage ───────────────────────────────────────────────── */}
                <div ref={stageRef} className="relative shrink-0 aspect-video min-h-[200px] md:aspect-auto md:min-h-0 md:shrink md:flex-1 min-w-0 overflow-hidden bg-app-surface-2">
                    <div style={boxFor('video')} className={cn('flex', layout.big !== 'video' && 'max-md:hidden', layout.big !== 'video' && !small.includes('video') && 'invisible')}>
                        <div className="absolute inset-0 flex">
                            {wallOn ? <CameraWall onClose={() => setWallOn(false)} /> : <VideoStream bare cleanFeed record={layout.big === 'video'} />}
                            {!wallOn && (
                                <AspectFrame aspect={aspect}>
                                    <CopilotVideoOverlay fit={innerFit(aspect)} interactive={layout.big === 'video'} />
                                </AspectFrame>
                            )}
                        </div>
                        {layout.big !== 'video' && pipChrome('video', 'Raw video')}
                    </div>
                    <div style={boxFor('map')} className={cn(!mapBig && 'max-md:hidden')}>
                        {mounted && (swarmEnabled && !isCustomer
                            ? <FleetMap />
                            : layout.map3d
                                ? <MissionMap3D readOnly showNav={mapBig} />
                                : <MissionMap readOnly follow compact={!mapBig} goHere={mapBig} />)}
                        {!mapBig && pipChrome('map', layout.map3d ? 'Map 3D' : 'Map')}
                    </div>
                    {mounted && views.includes('ai') && (
                        <div style={boxFor('ai')} className={cn(layout.big !== 'ai' && 'max-md:hidden', layout.big !== 'ai' && !small.includes('ai') && 'invisible')}>
                            <AiView onPickModule={viewOnly ? undefined : openAiTab} />
                            {layout.big !== 'ai' && pipChrome('ai', runningMod ? `Processed: ${runningMod.name}` : 'Processed')}
                        </div>
                    )}

                    {/* Stage switches: what is big, the processed feed's source,
                        and the map's 2D / 3D. */}
                    <div className="pointer-events-none absolute inset-x-2 top-2 z-[1600] flex items-start justify-between gap-2">
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 [&>*]:pointer-events-auto">
                        <StageSeg label="Main view" value={bigSel}
                            onChange={v => { makeBig(v); if (v === 'ai' && !ai.running) openAiTab() }}
                            options={[
                                { id: 'video', label: 'Raw', icon: <Video size={14} />, hint: 'Raw video: the camera picture as it arrives' },
                                { id: 'ai', label: 'Processed', icon: <ScanEye size={14} />, hint: 'Processed video: what the AI module sees, with its results' },
                                { id: 'map', label: 'Map', icon: <MapIcon size={14} />, hint: 'Map (M swaps raw video and map)' },
                            ]} />
                        {layout.big === 'ai' && mounted && ai.running && (
                            <StageSeg<FeedMode> label="Processed feed" value={ai.feedMode}
                                onChange={v => ai.setFeed(v)}
                                options={[
                                    { id: 'overlay', label: 'Overlay', hint: 'Raw picture with the results drawn here: sharpest, lowest latency' },
                                    { id: 'processed', label: 'Server', hint: 'The server\'s annotated video: picture and results in sync (restarts the video)' },
                                ]} />
                        )}
                        {mapBig && (
                            <StageSeg label="Map view" value={layout.map3d ? '3d' : '2d'}
                                onChange={v => update({ map3d: v === '3d' })}
                                options={[{ id: '2d', label: '2D' }, { id: '3d', label: '3D' }]} />
                        )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5 [&>*]:pointer-events-auto">
                        {mounted && runningMod && !narrow && (
                            <div className="h-9 flex items-center rounded-full bg-overlay-scrim overflow-hidden text-[13px]">
                                <button onClick={openAiTab} title="Show the module's panel"
                                    className={cn('h-full pl-2.5 pr-2 flex items-center gap-1.5', FOCUS_OVERLAY)} style={{ color: runningMod.color }}>
                                    <runningMod.icon size={14} />
                                    <span className="font-bold text-overlay-text">AI: {runningMod.name}</span>
                                </button>
                                <button onClick={ai.stop} aria-label={`Stop ${runningMod.name}`} title="Stop the module"
                                    className={cn('h-full w-8 flex items-center justify-center border-l border-overlay-border text-overlay-muted hover:text-overlay-text', FOCUS_OVERLAY)}>
                                    <X size={13} />
                                </button>
                            </div>
                        )}
                        {mounted && !wallOn && layout.big !== 'map' && <PictureFitMenu iconOnly={narrow} />}
                        {mounted && !wallOn && getVideoSource() === 'air_unit_udp' && (
                            <button onClick={() => setWallOn(true)} className={cn(OVERLAY_BTN, FOCUS_OVERLAY, 'h-9')}
                                title="Show every mesh unit delivering video">Wall</button>
                        )}
                        <FullScreenButton />
                        <button onClick={toggleDock} title={dockHidden ? 'Show panel (P)' : 'Hide panel (P)'}
                            aria-label={dockHidden ? 'Show panel' : 'Hide panel'} aria-expanded={!dockHidden}
                            className={cn(OVERLAY_BTN, FOCUS_OVERLAY, 'hidden md:inline-flex h-9 w-9 px-0')}>
                            {dockHidden ? <PanelRightOpen size={16} /> : <PanelRightClose size={16} />}
                        </button>
                    </div>
                    </div>
                    {/* On a phone the status bar keeps the drone's messages in
                        its sheet; a refusal must not wait to be found there. */}
                    <div className="absolute bottom-2 right-2 z-[1600] md:hidden"><FcMessageLog variant="floating" /></div>
                </div>

                {/* Links: on a phone they sit under the stage (the action bar
                    at the bottom carries only the flight actions there). */}

                {/* ── Dock: icon tabs, resizable, hideable ────────────────── */}
                {!dockHidden && (
                    <>
                        <div onMouseDown={onDockDrag} className="hidden md:flex w-1.5 -mx-[3px] z-10 shrink-0 cursor-col-resize items-center justify-center group"
                            title="Drag to resize">
                            <div className="w-0.5 h-10 rounded bg-app-accent opacity-0 transition-opacity duration-[140ms] group-hover:opacity-100" />
                        </div>
                        <aside className={cn('w-full md:w-[var(--dock-w)] shrink-0 flex flex-col md:min-h-0 border-l border-app-border overflow-hidden bg-app-surface')}
                            style={{ '--dock-w': `${layout.dockW}px` } as React.CSSProperties}>
                            {/* Tabs: icon and a short word, the full name in the
                                tooltip; a soft pill slides behind the open one. */}
                            <div role="tablist" aria-label="Panel" className="relative flex shrink-0 p-1.5">
                                <span aria-hidden className="absolute inset-y-1.5 left-1.5 rounded-[12px] bg-app-accent-soft transition-transform duration-[220ms] ease-[var(--ease-out)] motion-reduce:transition-none"
                                    style={{ width: `calc((100% - 12px) / ${tabs.length})`, transform: `translateX(${tabIdx * 100}%)` }} />
                                {tabs.map(tb => (
                                    <button key={tb.id} role="tab" aria-selected={activeTab === tb.id} onClick={() => update({ tab: tb.id })}
                                        title={tb.hint} aria-label={tb.hint}
                                        className={cn('relative flex-1 min-w-0 h-[52px] rounded-[12px] flex flex-col items-center justify-center gap-0.5 text-[12px] font-bold transition-colors duration-[140ms]', FOCUS,
                                            activeTab === tb.id ? 'text-app-selected-ink' : 'text-app-text-muted hover:text-app-text')}>
                                        <tb.icon size={18} />
                                        <span className="whitespace-nowrap">{tb.label}</span>
                                    </button>
                                ))}
                            </div>
                            <div key={activeTab} className="md:flex-1 md:min-h-0 overflow-y-auto p-4 flex flex-col gap-4 animate-in fade-in-0 duration-200">
                                {activeTab === 'setup' && mounted && <SetupPanel />}
                                {activeTab === 'avoid' && !noAvoid && !avoidDroneId && (
                                    <div className="flex-1 flex items-center justify-center">
                                        <ViewOnlyFence><AvoidancePanel /></ViewOnlyFence>
                                    </div>
                                )}
                                {activeTab === 'avoid' && !noAvoid && avoidDroneId && (
                                    <>
                                        <ViewOnlyFence><AvoidancePanel key={avoidDroneId} /></ViewOnlyFence>
                                        {avoid?.enabled && (
                                            <div className="flex flex-col gap-3 border-t border-app-border pt-3">
                                                <div className="flex gap-2">
                                                    <Toggle on={layout.radar} label="Radar" onClick={() => update({ radar: !layout.radar })}
                                                        hint="Top-down view of sensor sectors and mapped obstacles (polls the map once a second while on)" />
                                                    <Toggle on={layout.depth} label="Depth" onClick={() => update({ depth: !layout.depth })}
                                                        hint="Forward 90 degrees as a proximity bar" />
                                                </div>
                                                {layout.radar && <ObstacleRadar avoid={avoid} />}
                                                {layout.depth && <DepthStrip avoid={avoid} />}
                                            </div>
                                        )}
                                        <ViewOnlyFence note={false}><IndoorNavCard avoid={avoid} /></ViewOnlyFence>
                                    </>
                                )}
                                {activeTab === 'ai' && <ViewOnlyFence><AiPanel onRun={runModule} onStop={ai.stop} /></ViewOnlyFence>}
                                {activeTab === 'copilot' && <ViewOnlyFence><CopilotPanel /></ViewOnlyFence>}
                            </div>
                        </aside>
                    </>
                )}
            </div>

            {mounted && !viewOnly && <CopilotHost />}

            {/* ── Action bar: links, arm, take off, mission ───────────────── */}
            <div className={cn('shrink-0 border-t border-app-border bg-app-surface px-3 py-2.5 flex items-center gap-3 min-w-0',
                'max-md:sticky max-md:bottom-0 max-md:z-20 max-md:mt-auto max-md:shadow-[var(--app-shadow)]')}>
                {/* Phone: hold to talk under the thumb, just above this bar,
                    while the Copilot tab is open. */}
                {mounted && !viewOnly && !dockHidden && activeTab === 'copilot' && copilotOn && (
                    <div className="md:hidden absolute right-2 bottom-[calc(100%+12px)]"><PushToTalkFab disabled={false} /></div>
                )}
                <ViewOnlyFence compact>
                    <ActionBar avoid={avoid} />
                </ViewOnlyFence>
                <div className="hidden lg:block flex-1 min-w-[240px] h-12 border-l border-app-border pl-3">
                    <MissionBar avoid={avoid} />
                </div>
            </div>
        </div>
    )
}
