'use client'

import { apiFetch } from '@/lib/api'
import { useUiMode } from '@/hooks/useUiMode'
import { useState, useEffect } from 'react'
import Image from 'next/image'
import { useTheme, type Theme } from '@/lib/theme'
import { getUiFont, setUiFont, getUiZoom, setUiZoom, getUiTextSize, setUiTextSize, UI_FONTS, UI_ZOOMS, UI_TEXT_SIZES, type UiFont, type UiTextSize } from '@/lib/uiPrefs'
import {
    Sun, Moon, MoonStar, Sparkles, Info,
    SlidersHorizontal, Video, Bot, Map, Route, Bell, Database, Keyboard, AlertTriangle, Radio,
    Radar, UserRound, Users, History,
    type LucideIcon,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { formatBytes, formatRate, formatEta } from '@/lib/formatBytes'
import { useMissionStore } from '@/store/mission'
import { useWebRTCContext } from '@/contexts/WebRTCContext'
import { getOverlaySync, setOverlaySync, frameSyncSupported } from '@/lib/frameSync'
import { getVideoSettings, getFeedMode, RES_OPTIONS, FPS_OPTIONS, type VideoRes, type VideoFps, type FeedMode, getCrowdPreset, type CrowdPreset, getCrowdThresholds, getCrowdCustom, normaliseCrowdThresholds, getStandbyUplink, type StandbyUplink, getCaptureProfile, type CaptureProfile } from '@/lib/videoSettings'
import { getSocket } from '@/lib/socket'
import {
    fetchCalibration, saveCalibration, resetCalibration, derivedVfov, gsdAtNadir,
    type CalibrationField, type CalibrationSchema,
} from '@/lib/calibration'
import { useDroneStore } from '@/store/drone'
import { useDrone } from '@/hooks/useDrone'
import {
    getTelemetryAddress, setTelemetryAddress, getTelemetryBaud, setTelemetryBaud,
    BAUD_OPTIONS, DEFAULT_TELEMETRY_ADDRESS,
} from '@/lib/linkSettings'
import { setStatusBarEnabled, setStatusBarLinksEnabled } from '@/lib/statusBarSettings'
import { videoSourcesFor, sourceGroupsFor, specFor, sourceNeeds,
    getVideoSource, setVideoSource, getSiyiRtspUrl, setSiyiRtspUrl, getAirUnitVideoPort, setAirUnitVideoPort, getAirUnitFanoutPort, setAirUnitFanoutPort, type VideoSource, getRelayTransport, setRelayTransport, getRelayLatencyMs, setRelayLatencyMs, type RelayTransport, getRtspTransport, setRtspTransport, type RtspTransport, getPreviewFragMode, setPreviewFragMode, type PreviewFragMode, getLiveEdgeClamp, setLiveEdgeClamp, getGstJitterMs, setGstJitterMs, getGstAccel, setGstAccel, type GstAccel,
    getReceiverHost, setReceiverHost, getReceiverTransport, setReceiverTransport,
    getReceiverLatencyMs, setReceiverLatencyMs, getReceiverAccel, setReceiverAccel,
    getReceiverPassthrough, setReceiverPassthrough,
    type ReceiverTransport, DEFAULT_RECEIVER_LATENCY_MS } from '@/lib/videoSource'

// Sources that push to the backend's relay listener, and therefore expose the
// uplink transport and SRT latency controls. air_unit_gst was missing here,
// which hid the latency dial on the one mode that most needs it - the SRT
// window governs how far the AI overlay trails the locally-decoded picture.
const USES_RELAY: VideoSource[] = ['rtsp_relay', 'air_unit_srt', 'air_unit_gst', 'hyrak_receiver']


import { getActiveRung, getRungFailures, getReportedCodec } from '@/lib/rtspCameraStream'
import { getServerUrl } from '@/lib/server-url'
import { getStatus as avGetStatus, getSensors as avGetSensors, setSensors as avSetSensors, setEnabled as avSetEnabled, type SensorInfo, type AvoidanceParams } from '@/lib/avoidance'
import { getLiveEdgeDriftMs } from '@/lib/liveEdge'
import { probeDroneNetwork, explainResult, type ProbeReport } from '@/lib/netProbe'
import { isDesktopApp, nativeUpdater } from '@/lib/nativeBridge'
import { useAirUnitVideoBridge } from '@/hooks/useAirUnitVideoBridge'
import { useClientValue, useHydrated } from '@/hooks/useClientValue'
import { InfoTip, PrefRow, SButton, describeDevice } from '@/components/settings/primitives'
import { Segmented } from '@/components/ui/segmented'
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '@/components/ui/select'
import { OptionSelect } from '@/components/config/OptionSelect'
import { DevicesGroup, PasswordGroup, ProfileGroup } from '@/components/settings/AccountSettings'
import { InvitesGroup, MembersGroup, WorkspaceGroup } from '@/components/settings/WorkspaceSettings'
import { useAccess } from '@/hooks/useAccess'
import { FlightHistory } from '@/components/settings/FlightHistory'
import { MapCameraGroup } from '@/components/mapdetect/MapCameraSettings'
import { AutoConnectGroup } from '@/components/settings/autoconnect/AutoConnectSettings'

// ── localStorage helpers ──────────────────────────────────────────────────────

function ls<T>(key: string, fallback: T): T {
    if (typeof window === 'undefined') return fallback
    try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback } catch { return fallback }
}
function lsSet(key: string, val: unknown) {
    if (typeof window !== 'undefined') localStorage.setItem(key, JSON.stringify(val))
}

// ── Shared primitives ─────────────────────────────────────────────────────────

function GroupLabel({ text, sub, tip }: { text: string; sub?: string; tip?: string }) {
    return (
        <div style={{ padding: '28px 0 4px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <h3 style={{ margin: 0, fontSize: 15, lineHeight: '22px', fontWeight: 700, color: 'hsl(var(--app-text))' }}>{text}</h3>
                {tip && <InfoTip text={tip} label={`More about ${text.toLowerCase()}`} />}
            </div>
            {sub && <p style={{ margin: '2px 0 0', fontSize: 13, lineHeight: 1.45, color: 'hsl(var(--app-text-muted))' }}>{sub}</p>}
        </div>
    )
}

function Toggle({ value, onChange, label }: { value: boolean; onChange: () => void; label?: string }) {
    return (
        <button type="button" role="switch" aria-checked={value} aria-label={label} onClick={onChange}
            className="hover:shadow-[0_0_0_3px_var(--app-accent-soft)]" style={{
            width: 44, height: 26, borderRadius: 999, cursor: 'pointer', padding: 0, flexShrink: 0,
            background: value ? 'var(--app-accent)' : 'hsl(var(--app-raised))',
            border: 0,
            position: 'relative', transition: 'background-color var(--dur) var(--ease-out), border-color var(--dur) var(--ease-out), box-shadow var(--dur) var(--ease-out)',
        }}>
            <span style={{
                position: 'absolute', top: 3, left: 3, width: 20, height: 20, borderRadius: '50%',
                background: value ? '#fff' : 'hsl(var(--app-text-muted))',
                boxShadow: '0 1px 2px rgb(0 0 0 / 0.25)',
                transform: value ? 'translateX(18px)' : 'none',
                transition: 'transform var(--dur) var(--ease-out), background-color var(--dur) var(--ease-out)',
            }} />
        </button>
    )
}

// Both names render the one shared segmented control (components/ui/
// segmented): this page used to draw three different styles for the same
// "pick one" job.
function SegmentControl<T extends string>({ value, options, onChange }: {
    value: T; options: { value: T; label: string; icon?: React.ReactNode }[]; onChange: (v: T) => void
}) {
    return <Segmented value={value} options={options} onChange={onChange} />
}

function ChipGroup<T extends string>({ value, options, onChange }: {
    value: T; options: { value: T; label: string }[]; onChange: (v: T) => void
}) {
    return <Segmented value={value} options={options} onChange={onChange} />
}

// ── Sections ──────────────────────────────────────────────────────────────────

function DisplayGroup() {
    const { theme, setTheme } = useTheme()
    const [font, setFont] = useState<UiFont>(() => getUiFont())
    const [zoom, setZoom] = useState<number>(() => getUiZoom())
    const [textSize, setTextSize] = useState<UiTextSize>(() => getUiTextSize())
    const [uiMode] = useUiMode()

    return (
        <>
            <PrefRow
                label="Theme"
                sub="Midnight is a higher-contrast dark."
                right={
                    <SegmentControl
                        value={theme}
                        onChange={v => setTheme(v as Theme)}
                        options={[
                            { value: 'hyrak',    label: 'Hyrak',    icon: <Sparkles size={14} /> },
                            { value: 'dark',     label: 'Dark',     icon: <Moon size={14} /> },
                            { value: 'midnight', label: 'Midnight', icon: <MoonStar size={14} /> },
                            { value: 'light',    label: 'Light',    icon: <Sun size={14} /> },
                        ]}
                    />
                }
            />
            <PrefRow
                label="Font"
                sub="Used everywhere."
                right={
                    <>
                        {/* Five fonts do not fit one row on a phone: a select there. */}
                        <div className="max-[479px]:hidden">
                            <ChipGroup
                                value={font}
                                onChange={v => { setFont(v as UiFont); setUiFont(v as UiFont) }}
                                options={UI_FONTS.map(f => ({ value: f.value, label: f.label }))}
                            />
                        </div>
                        <div className="min-[480px]:hidden w-full">
                            <OptionSelect aria-label="Font" value={font}
                                onChange={v => { setFont(v as UiFont); setUiFont(v as UiFont) }}
                                options={UI_FONTS.map(f => ({ value: f.value as string, label: f.label }))} />
                        </div>
                    </>
                }
            />
            <PrefRow
                label="Text size"
                sub="Larger text, same layout."
                tip="Large is +15%, Extra large +30%."
                right={
                    <ChipGroup
                        value={textSize}
                        onChange={v => { setTextSize(v as UiTextSize); setUiTextSize(v as UiTextSize) }}
                        options={UI_TEXT_SIZES.map(t => ({ value: t.value, label: t.label }))}
                    />
                }
            />
            {uiMode === 'dev' && <PrefRow
                label="Interface scale"
                sub="Panels and text grow together."
                right={
                    <ChipGroup
                        value={String(zoom)}
                        onChange={v => { const n = Number(v); setZoom(n); setUiZoom(n) }}
                        options={UI_ZOOMS.map(z => ({ value: String(z), label: `${z}%` }))}
                    />
                }
            />}
        </>
    )
}

function StatusBarGroup() {
    const [enabled, setEnabled] = useState(() => ls('hyrak-statusbar-enabled', true))
    const [links, setLinks] = useState(() => ls('hyrak-statusbar-links-enabled', false))

    return (
        <>
            <PrefRow
                label="Status readings in the bar"
                sub="Altitude, battery, GPS and flight time in the top bar."
                tip="The bar itself always stays, with the link state, Mode, Hold, RTL, Land and Kill."
                right={<Toggle label="Status readings in the bar" value={enabled} onChange={() => { const v = !enabled; setEnabled(v); setStatusBarEnabled(v) }} />}
            />
            <PrefRow
                label="Link controls in the status bar"
                sub="Adds video, camera and telemetry pickers to the bar."
                tip="These sit next to Kill, so they are off by default. Changing the video source or camera here restarts a running stream."
                right={<Toggle label="Link controls in the status bar" value={links} onChange={() => { const v = !links; setLinks(v); setStatusBarLinksEnabled(v) }} />}
            />
        </>
    )
}

function UnitsGroup() {
    const [distance, setDistance] = useState<string>(() => ls('hyrak-unit-dist', 'metric'))
    const [altitude, setAltitude] = useState<string>(() => ls('hyrak-unit-alt',  'meters'))
    const [speed,    setSpeed]    = useState<string>(() => ls('hyrak-unit-speed', 'ms'))

    const save = (key: string, val: string) => lsSet(key, val)

    return (
        <>
            <PrefRow
                label="Distance"
                tip="Used for map measurements and planning."
                right={
                    <ChipGroup value={distance} onChange={v => { setDistance(v); save('hyrak-unit-dist', v) }} options={[
                        { value: 'metric',   label: 'm / km' },
                        { value: 'imperial', label: 'ft / mi' },
                    ]} />
                }
            />
            <PrefRow
                label="Altitude"
                tip="Used on the video, in readings and in missions."
                right={
                    <ChipGroup value={altitude} onChange={v => { setAltitude(v); save('hyrak-unit-alt', v) }} options={[
                        { value: 'meters', label: 'Meters' },
                        { value: 'feet',   label: 'Feet' },
                    ]} />
                }
            />
            <PrefRow
                label="Speed"
                tip="Used on the video and in readings."
                right={
                    <ChipGroup value={speed} onChange={v => { setSpeed(v); save('hyrak-unit-speed', v) }} options={[
                        { value: 'ms',    label: 'm/s' },
                        { value: 'kmh',   label: 'km/h' },
                        { value: 'knots', label: 'kts' },
                    ]} />
                }
            />
        </>
    )
}

function MapGroup() {
    const [style, setStyle] = useState<string>(() => ls('hyrak-map-style', 'satellite'))
    const [cache, setCache] = useState<boolean>(() => ls('hyrak-map-cache', true))

    return (
        <>
            <PrefRow
                label="Default map style"
                sub="Used in Plan. Changeable there too."
                right={
                    <ChipGroup value={style} onChange={v => { setStyle(v); lsSet('hyrak-map-style', v) }} options={[
                        { value: 'satellite', label: 'Satellite' },
                        { value: 'streets',   label: 'Streets' },
                        { value: 'hybrid',    label: 'Hybrid' },
                        { value: 'terrain',   label: 'Terrain' },
                    ]} />
                }
            />
            <PrefRow
                label="Tile caching"
                sub="Keep map tiles on this device."
                tip="Clear the browser data to remove saved tiles."
                right={<Toggle label="Tile caching" value={cache} onChange={() => { const v = !cache; setCache(v); lsSet('hyrak-map-cache', v) }} />}
            />
        </>
    )
}

type NotifKeys = 'lowBattery' | 'signalLoss' | 'geofenceBreach' | 'missionComplete' | 'armDisarm'

function NotificationsGroup() {
    const [notifs, setNotifs] = useState<Record<NotifKeys, boolean>>(() => ls('hyrak-notifs', {
        lowBattery: true, signalLoss: true, geofenceBreach: true, missionComplete: true, armDisarm: false,
    }))

    const toggle = (k: NotifKeys) => setNotifs(prev => {
        const next = { ...prev, [k]: !prev[k] }
        lsSet('hyrak-notifs', next)
        return next
    })

    const rows: { key: NotifKeys; label: string; sub: string }[] = [
        { key: 'lowBattery',      label: 'Low battery',       sub: 'When it drops below the level set in Vehicle, Power.' },
        { key: 'signalLoss',      label: 'Signal loss',        sub: 'When the radio control or telemetry link drops.' },
        { key: 'geofenceBreach',  label: 'Geofence breach',   sub: 'When the drone nears or crosses the geofence.' },
        { key: 'missionComplete', label: 'Mission complete',   sub: 'When the last waypoint is done.' },
        { key: 'armDisarm',       label: 'Arm / Disarm',       sub: 'Each time the drone arms or disarms.' },
    ]

    return (
        <>
            {rows.map(r => (
                <PrefRow key={r.key} label={r.label} sub={r.sub} right={<Toggle label={r.label} value={notifs[r.key]} onChange={() => toggle(r.key)} />} />
            ))}
        </>
    )
}

function DataGroup() {
    const [autoLog, setAutoLog] = useState(() => ls('hyrak-auto-log', true))
    const [logPath, setLogPath] = useState(() => ls('hyrak-log-path', '~/hyrak_logs'))
    const [autoUpload, setAutoUpload] = useState(() => ls('hyrak-auto-upload', false))

    return (
        <>
            <PrefRow
                label="Auto-record telemetry"
                sub="Log to file once a drone connects."
                right={<Toggle label="Auto-record telemetry" value={autoLog} onChange={() => { const v = !autoLog; setAutoLog(v); lsSet('hyrak-auto-log', v) }} />}
            />
            <PrefRow
                label="Log directory"
                sub="Where logs and recordings are saved on the server."
                right={
                    <input
                        value={logPath}
                        onChange={e => { setLogPath(e.target.value); lsSet('hyrak-log-path', e.target.value) }}
                        style={{
                            padding: '6px 10px', borderRadius: 6, width: 200,
                            background: 'hsl(var(--app-surface-2))', border: '1px solid hsl(var(--app-border-strong))',
                            color: 'hsl(var(--app-text))', fontSize: 12, fontFamily: 'monospace',
                        }}
                    />
                }
            />
            <PrefRow
                label="Upload logs after flight"
                sub="Upload logs to the server after landing."
                tip="Not working yet: the choice is saved, but nothing is uploaded."
                right={<Toggle label="Upload logs after flight" value={autoUpload} onChange={() => { const v = !autoUpload; setAutoUpload(v); lsSet('hyrak-auto-upload', v) }} />}
            />
        </>
    )
}

const SHORTCUTS = [
    { key: 'Space',         action: 'Emergency stop' },
    { key: '↑ / ↓',        action: 'Throttle' },
    { key: '← / →',        action: 'Yaw' },
    { key: 'W / S',         action: 'Pitch forward / back' },
    { key: 'A / D',         action: 'Roll left / right' },
    { key: 'L',             action: 'Toggle left panel' },
    { key: 'R',             action: 'Toggle right panel' },
    { key: 'Ctrl+Z',        action: 'Undo last waypoint' },
    { key: 'Delete',        action: 'Remove selected waypoint' },
    { key: 'Ctrl+Enter',    action: 'Upload & start mission' },
    { key: 'Esc',           action: 'Close / cancel' },
]

function ShortcutsGroup() {
    return (
        <>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '0 24px' }}>
                {SHORTCUTS.map(s => (
                    <div key={s.key} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '7px 0', borderBottom: '1px solid hsl(var(--app-border))' }}>
                        <span style={{ fontSize: 12, color: 'hsl(var(--app-text-muted))' }}>{s.action}</span>
                        <kbd style={{ padding: '2px 8px', borderRadius: 6, background: 'hsl(var(--app-surface-2))', border: '1px solid hsl(var(--app-border))', fontSize: 12, fontFamily: 'monospace', color: 'hsl(var(--app-text))', whiteSpace: 'nowrap' }}>{s.key}</kbd>
                    </div>
                ))}
            </div>
        </>
    )
}

// Desktop-app-only. Starts/stops the native air-unit-video bridge
// (desktop/src/bridges/airUnitVideoBridge.ts) - same technique as
// air_unit_relay/video_webcam.sh (SDP + low-latency ffmpeg options,
// hardware decode when a VAAPI-capable ffmpeg is available, feeds a
// v4l2loopback device), just built into the app instead of a script the
// client has to run separately. Once running, pick "HyrakAirUnit" from
// the ordinary Camera dropdown above - this row only starts the feed,
// it doesn't change how the browser consumes it. Shares useAirUnitVideoBridge
// (and its bridge id) with the Fly tab's own Start control - starting it
// from either place is reflected in both, since it's the same underlying
// bridge connection.
function NativeAirUnitVideoRow({ source }: { source: VideoSource }) {
    const mounted = useHydrated()
    const [port, setPort] = useState(5600)
    const [device, setDevice] = useState('/dev/video10')
    const bridge = useAirUnitVideoBridge()

    // Always render SOMETHING here rather than silently disappearing -
    // a row that vanishes with no explanation reads as "this feature
    // doesn't exist" rather than "here's what you need to do first",
    // which is what was actually happening (this used to hide itself
    // completely whenever source wasn't 'camera', with zero indication
    // why - easy to land on across devices with different saved settings).
    if (!mounted) return null

    if (!isDesktopApp()) {
        return (
            <PrefRow
                label="Native air-unit video bridge"
                sub="Desktop app only."
                right={<span style={{ fontSize: 12, fontFamily: 'monospace', color: 'hsl(var(--app-text-muted))' }}>-</span>}
            />
        )
    }

    if (source !== 'camera') {
        return (
            <PrefRow
                label="Native air-unit video bridge"
                sub="Needs Video source set to Camera."
                right={<span style={{ fontSize: 12, fontFamily: 'monospace', color: 'var(--app-warn)' }}>Needs Camera source</span>}
            />
        )
    }

    return (
        <>
            <PrefRow
                label="Native air-unit video bridge"
                sub="Feeds the HyrakAirUnit camera directly."
                tip="Once it runs, pick HyrakAirUnit as the camera on the Fly page. You can also start it there."
                right={
                    <button
                        onClick={() => bridge.running ? bridge.stop() : bridge.start({ port, device })}
                        disabled={bridge.busy}
                        style={{
                            minHeight: 32, padding: '6px 12px', borderRadius: 6, fontSize: 13, fontWeight: 600,
                            background: bridge.running ? 'transparent' : 'var(--app-accent)',
                            border: bridge.running ? '1px solid var(--app-danger)' : 'none',
                            color: bridge.running ? 'var(--app-danger)' : 'var(--app-accent-ink)',
                            cursor: bridge.busy ? 'progress' : 'pointer',
                        }}
                    >
                        {bridge.busy ? 'Working…' : bridge.running ? 'Stop' : 'Start'}
                    </button>
                }
            />
            {!bridge.running && (
                <PrefRow
                    label="Port / device"
                    right={
                        <div style={{ display: 'flex', gap: 6 }}>
                            <input
                                type="number" min={1} max={65535} value={port}
                                onChange={e => setPort(Number(e.target.value) || 5600)}
                                style={{ padding: '6px 10px', borderRadius: 6, width: 80, background: 'hsl(var(--app-surface-2))', border: '1px solid hsl(var(--app-border-strong))', color: 'hsl(var(--app-text))', fontSize: 12, fontFamily: 'monospace' }}
                            />
                            <input
                                value={device} onChange={e => setDevice(e.target.value)}
                                style={{ padding: '6px 10px', borderRadius: 6, width: 120, background: 'hsl(var(--app-surface-2))', border: '1px solid hsl(var(--app-border-strong))', color: 'hsl(var(--app-text))', fontSize: 12, fontFamily: 'monospace' }}
                            />
                        </div>
                    }
                />
            )}
            {bridge.status && (
                <PrefRow
                    label="Status"
                    right={<span style={{ fontSize: 12, fontFamily: 'monospace', color: bridge.status.error ? 'var(--app-danger)' : 'var(--app-accent)' }}>{bridge.status.msg}</span>}
                />
            )}
            {bridge.status?.log && (
                <pre style={{
                    margin: '4px 0 12px', padding: 10, borderRadius: 10, fontSize: 12, fontFamily: 'monospace',
                    background: 'hsl(var(--app-surface-2))', border: '1px solid hsl(var(--app-border))',
                    color: 'hsl(var(--app-text-muted))', maxHeight: 200, overflowY: 'auto',
                    whiteSpace: 'pre-wrap', wordBreak: 'break-all',
                }}>
                    {bridge.status.log}
                </pre>
            )}
        </>
    )
}

// Which rung of the RTSP fallback ladder is actually carrying video, on screen
// rather than behind a console incantation.
//
// This exists because the ladder degraded silently: a feed that ran on the
// H.264 transcode at ~500ms fell back to MJPEG at ~1.5s and nothing said so.
// Three rounds of latency work were spent tuning a pipeline that wasn't even
// the one in use. The active path is the first thing anyone needs to know
// before touching a single latency dial.
// Answers "can this machine reach the drone hardware?" BEFORE Start is pressed.
//
// Exists because a roaming laptop silently left the ground unit's network seven
// times in one evening, and each time the failure surfaced as a video/telemetry
// timeout rather than as "you are on the wrong network". Reports the subnet, not
// the SSID - the SSID was misleading, since a bridging ground unit hands out the
// upstream router's addresses while the camera stays on its own subnet.
function NetworkCheckRow() {
    const [report, setReport] = useState<ProbeReport | null>(null)
    const [busy, setBusy] = useState(false)

    const run = async () => {
        setBusy(true)
        try { setReport(await probeDroneNetwork()) } finally { setBusy(false) }
    }

    // Checked on mount so the answer is already on screen, rather than needing
    // to be remembered and clicked.
    useEffect(() => { void run() }, [])

    return (
        <PrefRow
            label="Hardware reachability"
            sub="Can this PC reach the camera and ground unit?"
            tip="Green: on the same network, reached directly. Amber: reached through another device, which can drop out. Red: not reached, so this computer is on the wrong network or the hardware is off. The check uses network addresses because a Wi-Fi name can mislead."
            right={
                <div style={{ textAlign: 'right', fontFamily: 'monospace', fontSize: 12, maxWidth: 340 }}>
                    {report?.error && (
                        <div style={{ color: 'var(--app-warn)', whiteSpace: 'normal', lineHeight: 1.4 }}>{report.error}</div>
                    )}
                    {report?.results.map(r => {
                        const colour = !r.ok ? 'var(--app-danger)' : r.onLink ? 'var(--app-ok)' : 'var(--app-warn)'
                        return (
                            <div key={r.label} style={{ marginBottom: 4 }}>
                                <span style={{ color: colour, fontWeight: 600 }}>
                                    {r.label}: {r.ok ? (r.onLink ? 'OK' : 'routed') : 'unreachable'}
                                </span>
                                <div style={{ color: 'hsl(var(--app-text-muted))', fontSize: 12, whiteSpace: 'normal', lineHeight: 1.4 }}>
                                    {r.host}:{r.port} - {explainResult(r, report.addresses)}
                                </div>
                            </div>
                        )
                    })}
                    {report && report.addresses.length > 0 && (
                        <div style={{ color: 'hsl(var(--app-text-muted))', fontSize: 12, marginTop: 2 }}>
                            this machine: {report.addresses.map(a => a.cidr).join(', ')}
                        </div>
                    )}
                    <button
                        onClick={run}
                        disabled={busy}
                        style={{
                            marginTop: 6, padding: '4px 10px', minHeight: 32, borderRadius: 6, cursor: 'pointer',
                            background: 'hsl(var(--app-surface-2))', border: '1px solid hsl(var(--app-border-strong))',
                            color: 'hsl(var(--app-text))', fontSize: 12, fontFamily: 'monospace',
                        }}
                    >
                        {busy ? 'checking…' : 'Re-check'}
                    </button>
                </div>
            }
        />
    )
}

function RtspPathRow() {
    const [info, setInfo] = useState({
        rung: null as string | null,
        codec: null as string | null,
        failures: [] as string[],
        drift: 0,
    })

    // Polled rather than pushed: these live at module scope in
    // rtspCameraStream.ts and liveEdge.ts, written from the stream-start path
    // and the clamp's own timer. Wiring events through for a diagnostic
    // readout would couple far more than it's worth.
    useEffect(() => {
        const tick = () => setInfo({
            rung: getActiveRung(),
            codec: getReportedCodec(),
            failures: getRungFailures(),
            drift: getLiveEdgeDriftMs(),
        })
        tick()
        const t = setInterval(tick, 1000)
        return () => clearInterval(t)
    }, [])

    // MJPEG is a safety net, not an acceptable steady state - 20fps with no
    // inter-frame compression, through <img> -> canvas -> rAF -> captureStream.
    // It gets a warning colour so it can never quietly become the norm again.
    const colour = !info.rung
        ? 'hsl(var(--app-text-muted))'
        : /MJPEG/i.test(info.rung) ? 'var(--app-danger)'
            : /transcode/i.test(info.rung) ? 'var(--app-warn)'
                : 'var(--app-ok)'

    return (
        <PrefRow
            label="Active video path"
            sub="Which RTSP fallback is carrying video now."
            tip="Best first: direct, then converted to H.264 (amber), then MJPEG (red), which is about three times slower. Buffer is how far this browser is behind. If it is small and the picture is still late, the delay comes from before the browser."
            right={
                <div style={{ textAlign: 'right', fontFamily: 'monospace', fontSize: 12, maxWidth: 300 }}>
                    <div style={{ color: colour, fontWeight: 600 }}>
                        {info.rung ?? 'not streaming'}
                    </div>
                    <div style={{ color: 'hsl(var(--app-text-muted))', marginTop: 2 }}>
                        {info.codec ? `Camera ${info.codec}` : 'Camera unknown'}, buffer {info.drift} ms
                    </div>
                    {info.failures.length > 0 && (
                        <div style={{ color: 'var(--app-danger)', marginTop: 4, fontSize: 12, whiteSpace: 'normal', lineHeight: 1.4 }}>
                            {info.failures.map((f, i) => <div key={i}>skipped - {f}</div>)}
                        </div>
                    )}
                </div>
            }
        />
    )
}

function VideoGroup() {
    const { isStreaming, applyVideoSettings } = useWebRTCContext()
    // Customer-only accounts get the customer-safe sources (lib/videoSource).
    const { isCustomer } = useAccess()
    const [res, setRes] = useState<VideoRes>(() => getVideoSettings().res)
    const [fps, setFps] = useState<VideoFps>(() => getVideoSettings().fps)
    const [feed, setFeed] = useState<FeedMode>(() => getFeedMode())
    const [overlaySync, setOverlaySyncState] = useState(() => getOverlaySync())
    const [standby, setStandby] = useState<StandbyUplink>(() => getStandbyUplink())
    const [capture, setCapture] = useState<CaptureProfile>(() => getCaptureProfile())
    const [source, setSource] = useState<VideoSource>(() => getVideoSource())
    const [rtspUrl, setRtspUrl] = useState(() => getSiyiRtspUrl())
    const [airUnitPort, setAirUnitPort] = useState(() => getAirUnitVideoPort())
    const [fanoutPort, setFanoutPort] = useState(() => getAirUnitFanoutPort())
    const [relayTransport, setRelayTransportState] = useState<RelayTransport>(() => getRelayTransport())
    const [relayLatency, setRelayLatencyState] = useState(() => getRelayLatencyMs())
    const [rtspTransport, setRtspTransportState] = useState<RtspTransport>(() => getRtspTransport())
    const [fragMode, setFragModeState] = useState<PreviewFragMode>(() => getPreviewFragMode())
    const [liveEdge, setLiveEdgeState] = useState(() => getLiveEdgeClamp())
    const [gstJitter, setGstJitterState] = useState(() => getGstJitterMs())
    const [gstAccel, setGstAccelState] = useState<GstAccel>(() => getGstAccel())
    const [rxHost, setRxHostState] = useState(() => getReceiverHost())
    const [rxTransport, setRxTransportState] = useState<ReceiverTransport>(() => getReceiverTransport())
    const [rxLatency, setRxLatencyState] = useState(() => getReceiverLatencyMs())
    const [rxAccel, setRxAccelState] = useState<GstAccel>(() => getReceiverAccel())
    const [rxPassthrough, setRxPassthroughState] = useState(() => getReceiverPassthrough())

    // Live-apply when a stream is running; otherwise takes effect next start.
    const apply = (nextRes: VideoRes, nextFps: VideoFps) => {
        lsSet('hyrak-video-res', nextRes)
        lsSet('hyrak-video-fps', nextFps)
        if (isStreaming) applyVideoSettings()
    }

    return (
        <>
            <PrefRow
                label="Video source"
                sub={isStreaming ? 'Stop and start the stream to apply a change.' : 'Applies when the next stream starts.'}
                tip="Camera uses a camera on this device. RTSP sources open a network camera. Air unit and ground decoder sources read the radio link. The box below says what the chosen one does and needs."
                right={
                    <Select value={source} onValueChange={v => {
                        if (!v) return
                        const nv = v as VideoSource
                        setSource(nv); setVideoSource(nv)
                    }}>
                        <SelectTrigger aria-label="Video source" className="w-[280px] max-w-full overflow-hidden text-[13px] [&>span]:min-w-0 [&>span]:truncate">
                            <SelectValue>
                                {(() => { const s = videoSourcesFor(isCustomer).find(x => x.value === source); return s ? s.label : source })()}
                            </SelectValue>
                        </SelectTrigger>
                        <SelectContent alignItemWithTrigger={false} align="end">
                            {/* Derived from the catalogue, NOT a hand-written list.
                                It was hardcoded to three groups, so adding
                                'Ground decoder' silently dropped the entire group
                                from the dropdown - the source existed, worked, and
                                could not be selected. Exactly the class of bug the
                                data-driven catalogue above was introduced to kill,
                                reintroduced two lines from it. */}
                            {sourceGroupsFor(isCustomer).map(group => (
                                <SelectGroup key={group}>
                                    <SelectLabel>{group}</SelectLabel>
                                    {videoSourcesFor(isCustomer).filter(s => s.group === group).map(s => (
                                        <SelectItem key={s.value} value={s.value}>
                                            {s.label}{s.desktopOnly ? ' (desktop)' : ''}
                                        </SelectItem>
                                    ))}
                                </SelectGroup>
                            ))}
                        </SelectContent>
                    </Select>
                }
            />

            {/* What the selected source actually does, and what it needs to
                work. Nine sources differ mostly in WHO opens the stream and
                whether that machine can reach it - which was buried in one
                enormous tooltip nobody could read at the moment of choosing. */}
            {specFor(source) && (
                <div style={{
                    margin: '2px 2px 10px', padding: '10px 12px', borderRadius: 10,
                    background: 'hsl(var(--app-surface-2))',
                    border: '1px solid hsl(var(--app-border))',
                    fontSize: 12, lineHeight: 1.5,
                    color: 'hsl(var(--app-text-muted))',
                }}>
                    {specFor(source)!.blurb}
                    {specFor(source)!.serverReaches && (
                        <div style={{ marginTop: 6, color: 'var(--app-warn)' }}>
                            The server must reach the source itself, not this computer.
                        </div>
                    )}
                    {specFor(source)!.desktopOnly && !isDesktopApp() && (
                        <div style={{ marginTop: 6, color: 'var(--app-warn)' }}>
                            Needs the desktop app. A browser uses the camera instead.
                        </div>
                    )}
                </div>
            )}
            <NativeAirUnitVideoRow source={source} />
            {sourceNeeds(source, 'udpPort') && (
                <PrefRow
                    label="Air unit video port"
                    sub="UDP port the video is read from."
                    tip="The port the ground station software sends video to. Usually 5600."
                    right={
                        <input
                            type="number"
                            min={1}
                            max={65535}
                            value={airUnitPort}
                            onChange={e => {
                                const v = Number(e.target.value)
                                setAirUnitPort(v)
                                if (v > 0 && v < 65536) setAirUnitVideoPort(v)
                            }}
                            style={{
                                padding: '6px 10px', borderRadius: 6, width: 100,
                                background: 'hsl(var(--app-surface-2))', border: '1px solid hsl(var(--app-border-strong))',
                                color: 'hsl(var(--app-text))', fontSize: 12, fontFamily: 'monospace',
                            }}
                        />
                    }
                />
            )}
            {sourceNeeds(source, 'fanout') && (
                <PrefRow
                    label="Local fan-out port"
                    sub="Copy the video to another local UDP port. 0 is off."
                    tip="Only one program can read a UDP port. Enter a free port such as 5601 and point your other viewer at it: both get the same video."
                    right={
                        <input
                            type="number"
                            min={0}
                            max={65535}
                            value={fanoutPort}
                            onChange={e => {
                                const v = Number(e.target.value)
                                setFanoutPort(v)
                                if (v >= 0 && v < 65536) setAirUnitFanoutPort(v)
                            }}
                            style={{
                                padding: '6px 10px', borderRadius: 6, width: 100,
                                background: 'hsl(var(--app-surface-2))', border: '1px solid hsl(var(--app-border-strong))',
                                color: 'hsl(var(--app-text))', fontSize: 12, fontFamily: 'monospace',
                            }}
                        />
                    }
                />
            )}
            {/* Camera address - only for sources that actually open one. The
                air-unit modes were previously inside this same block and got
                an RTSP URL field they have no use for. */}
            {sourceNeeds(source, 'rtspUrl') && (
                <>
                    <PrefRow
                        label="Camera URL"
                        sub="Address of the camera."
                        tip="Shared by every RTSP source. With the relay source this computer opens the camera, so only this computer has to reach it."
                        right={
                            <input
                                value={rtspUrl}
                                onChange={e => { setRtspUrl(e.target.value); setSiyiRtspUrl(e.target.value) }}
                                placeholder="rtsp://192.168.144.25:8554/video1"
                                style={{
                                    padding: '6px 10px', borderRadius: 6, width: 260,
                                    background: 'hsl(var(--app-surface-2))', border: '1px solid hsl(var(--app-border-strong))',
                                    color: 'hsl(var(--app-text))', fontSize: 12, fontFamily: 'monospace',
                                }}
                            />
                        }
                    />
                    <NetworkCheckRow />
                    <RtspPathRow />
                </>
            )}

            {sourceNeeds(source, 'rtspXport') && (
                <PrefRow
                    label="Camera transport"
                        sub="How this computer opens the camera."
                        tip="TCP loses nothing, but on a weak link the delay grows. UDP drops late packets: brief glitches, no growing delay. Try UDP if the picture is always late."
                        right={
                            <ChipGroup
                                value={rtspTransport}
                                onChange={v => { setRtspTransportState(v); setRtspTransport(v) }}
                                options={[
                                    { value: 'tcp' as RtspTransport, label: 'TCP' },
                                    { value: 'udp' as RtspTransport, label: 'UDP' },
                                ]}
                            />
                        }
                    />
            )}

            {/* Local preview tuning. Both rows drive a <video> element, which
                the GStreamer/WebCodecs path does not use - it renders to a
                canvas with no playback buffer to fragment or clamp. */}
            {sourceNeeds(source, 'preview') && (
                <>
                    <PrefRow
                        label="Preview fragmenting"
                        sub="Size of the pieces the local preview is cut into."
                        tip="Smaller chunks mean less delay. Go back to Compatible if the preview stutters."
                        right={
                            <ChipGroup
                                value={fragMode}
                                onChange={v => { setFragModeState(v); setPreviewFragMode(v) }}
                                options={[
                                    { value: 'low' as PreviewFragMode, label: 'Low latency (20 ms)' },
                                    { value: 'compatible' as PreviewFragMode, label: 'Compatible (100 ms)' },
                                ]}
                            />
                        }
                    />
                    <PrefRow
                        label="Live-edge clamp"
                        sub="Keep playback at the newest frame."
                        tip="A browser starts a little behind and never catches up by itself. This plays slightly faster for about a second until it has."
                        right={<Toggle label="Live-edge clamp" value={liveEdge} onChange={() => { const next = !liveEdge; setLiveEdgeState(next); setLiveEdgeClamp(next) }} />}
                    />
                </>
            )}

            {sourceNeeds(source, 'relay') && (
                <>
                    <PrefRow
                        label="Uplink transport"
                        sub="How the video reaches the server."
                        tip="SRT resends lost packets within a time limit: the best choice. TCP is for networks that block UDP, and can stall. UDP never resends: local networks only."
                        right={
                            <ChipGroup
                                value={relayTransport}
                                onChange={v => { setRelayTransportState(v); setRelayTransport(v) }}
                                options={[
                                    { value: 'srt' as RelayTransport, label: 'SRT' },
                                    { value: 'tcp' as RelayTransport, label: 'TCP' },
                                    { value: 'udp' as RelayTransport, label: 'UDP' },
                                ]}
                            />
                        }
                    />
                    {relayTransport === 'srt' && (
                        <PrefRow
                            label="SRT latency window"
                            sub="Buffer for resending lost packets, ms (min 80)."
                            tip="Longer survives more loss but adds delay. Use about 300 ms through a relay server, 80 to 120 ms on a local network. Below 80 ms nothing can be resent. With the GStreamer source your own picture is not delayed, only the AI boxes."
                            right={
                                <input
                                    type="number"
                                    min={20}
                                    max={2000}
                                    step={10}
                                    value={relayLatency}
                                    onChange={e => {
                                        const v = Number(e.target.value)
                                        setRelayLatencyState(v)
                                        // Floor matches getRelayLatencyMs: below ~80ms SRT cannot complete a
                                        // NAK plus resend at any real RTT, so the value would be stored and
                                        // then silently ignored.
                                        if (v >= 80 && v <= 2000) setRelayLatencyMs(v)
                                    }}
                                    style={{
                                        padding: '6px 10px', borderRadius: 6, width: 100,
                                        background: 'hsl(var(--app-surface-2))', border: '1px solid hsl(var(--app-border-strong))',
                                        color: 'hsl(var(--app-text))', fontSize: 12, fontFamily: 'monospace',
                                    }}
                                />
                            }
                        />
                    )}
                </>
            )}

            {/* HYRAK Receiver - the ground decoder. The address is a REQUIRED
                setting rather than a constant: the decoder ships with a static
                IP today, but a client on a different subnet has no way to
                reach it and no way to say so if this is hardcoded. */}
            {sourceNeeds(source, 'receiver') && (
                <>
                    <PrefRow
                        label="Ground decoder address"
                        sub="IP of the ground decoder."
                        tip="Ships as 192.168.50.12. If no picture appears, check this first: this computer must be on the same network."
                        right={
                            <input
                                type="text"
                                value={rxHost}
                                spellCheck={false}
                                onChange={e => { setRxHostState(e.target.value); setReceiverHost(e.target.value) }}
                                style={{
                                    padding: '6px 10px', borderRadius: 6, width: 160,
                                    background: 'hsl(var(--app-surface-2))', border: '1px solid hsl(var(--app-border-strong))',
                                    color: 'hsl(var(--app-text))', fontSize: 12, fontFamily: 'monospace',
                                }}
                            />
                        }
                    />
                    <PrefRow
                        label="Transport"
                        sub="How the video gets from the decoder to this computer."
                        tip="RTSP suits almost everyone: this computer connects to the decoder. SRT limits the delay when packets are lost; turn on srt in MediaMTX on the decoder first. UDP is fastest, but the decoder needs this computer's address and the firewall must let the port in."
                        right={
                            <ChipGroup
                                value={rxTransport}
                                onChange={v => {
                                    setRxTransportState(v)
                                    setReceiverTransport(v)
                                    // Latency is stored per transport, so the
                                    // displayed value has to follow the switch
                                    // - showing an SRT budget next to a UDP
                                    // jitter buffer would be a lie.
                                    setRxLatencyState(getReceiverLatencyMs(v))
                                }}
                                options={[
                                    { value: 'rtsp' as ReceiverTransport, label: 'RTSP' },
                                    { value: 'srt' as ReceiverTransport, label: 'SRT' },
                                    { value: 'udp' as ReceiverTransport, label: 'UDP' },
                                ]}
                            />
                        }
                    />
                    <PrefRow
                        label={rxTransport === 'srt' ? 'Retransmit window' : 'Jitter buffer'}
                        sub={rxTransport === 'srt'
                            ? 'Time allowed to resend lost packets, ms.'
                            : 'How long to wait for a late packet, ms.'}
                        tip="Lower is quicker but less forgiving. 20 to 25 ms is fine on a direct cable; go up toward 50 if the picture stutters. Saved separately for each transport."
                        right={
                            <input
                                type="number"
                                min={0} max={2000} step={5}
                                value={rxLatency}
                                onChange={e => {
                                    const v = Number(e.target.value)
                                    setRxLatencyState(v)
                                    if (v >= 0 && v <= 2000) setReceiverLatencyMs(rxTransport, v)
                                }}
                                style={{
                                    padding: '6px 10px', borderRadius: 6, width: 100,
                                    background: 'hsl(var(--app-surface-2))', border: '1px solid hsl(var(--app-border-strong))',
                                    color: 'hsl(var(--app-text))', fontSize: 12, fontFamily: 'monospace',
                                }}
                            />
                        }
                    />
                    <PrefRow
                        label="H.265 passthrough"
                        sub="Show the decoder's H.265 without transcoding."
                        tip="Off is safest: some computers say they can play H.265 and then show black. Worth trying on Windows with a recent NVIDIA card. If it fails, the app switches back by itself."
                        right={<Toggle label="H.265 passthrough" value={rxPassthrough} onChange={() => { const next = !rxPassthrough; setRxPassthroughState(next); setReceiverPassthrough(next) }} />}
                    />
                    <PrefRow
                        label="Decode path"
                        sub={`Auto picks the best for this computer (${DEFAULT_RECEIVER_LATENCY_MS[rxTransport]} ms buffer by default).`}
                        tip="Leave this on Auto: it uses the graphics card when it can and falls back by itself. Software helps to tell whether the graphics card is the problem. The video pane shows which path is running."
                        right={
                            <ChipGroup
                                value={rxAccel}
                                onChange={v => { setRxAccelState(v); setReceiverAccel(v) }}
                                options={[
                                    { value: 'auto' as GstAccel, label: 'Auto' },
                                    { value: 'hardware' as GstAccel, label: 'Hardware' },
                                    { value: 'software' as GstAccel, label: 'Software' },
                                ]}
                            />
                        }
                    />
                </>
            )}

            {/* GStreamer-specific. These had no UI at all, which is how a
                stale jitter value could sit in localStorage silently
                overriding a fix with no way to see or change it. */}
            {sourceNeeds(source, 'gst') && (
                <>
                    <PrefRow
                        label="Jitter buffer"
                        sub="How long to wait for a late packet, ms (min 30)."
                        tip="A packet later than this is thrown away, which can break the picture until the next full frame. 60 ms survives normal Wi-Fi. Use 100 to 150 on a long or lossy radio link; it adds that much delay."
                        right={
                            <input
                                type="number"
                                min={30}
                                max={2000}
                                step={10}
                                value={gstJitter}
                                onChange={e => {
                                    const v = Number(e.target.value)
                                    setGstJitterState(v)
                                    // Floor matches getGstJitterMs - below 30 the value
                                    // would be stored and then silently ignored.
                                    if (v >= 30 && v <= 2000) setGstJitterMs(v)
                                }}
                                style={{
                                    padding: '6px 10px', borderRadius: 6, width: 100,
                                    background: 'hsl(var(--app-surface-2))', border: '1px solid hsl(var(--app-border-strong))',
                                    color: 'hsl(var(--app-text))', fontSize: 12, fontFamily: 'monospace',
                                }}
                            />
                        }
                    />
                    <PrefRow
                        label="Decode path"
                        sub="Hardware uses the GPU. Software costs about ten times the CPU."
                        tip="Auto prefers the graphics card and falls back by itself. Pick Software only to check for a driver problem."
                        right={
                            <ChipGroup
                                value={gstAccel}
                                onChange={v => { setGstAccelState(v); setGstAccel(v) }}
                                options={[
                                    { value: 'auto' as GstAccel, label: 'Auto' },
                                    { value: 'hardware' as GstAccel, label: 'Hardware' },
                                    { value: 'software' as GstAccel, label: 'Software' },
                                ]}
                            />
                        }
                    />
                </>
            )}

            <PrefRow
                label="AI module feed"
                sub="Applies when the next stream starts."
                tip="Direct + overlay shows your own camera with AI results drawn on top: sharpest, least delay, about half the bandwidth. Processed shows the picture sent back by the server: boxes always match, at lower quality. Depth and Enhance always use Processed."
                right={
                    <ChipGroup
                        value={feed}
                        onChange={v => { setFeed(v); lsSet('hyrak-feed-mode', v) }}
                        options={[
                            { value: 'overlay' as FeedMode, label: 'Direct + overlay' },
                            { value: 'processed' as FeedMode, label: 'Processed' },
                        ]}
                    />
                }
            />
            <PrefRow
                label="Keep AI boxes on the video"
                sub={frameSyncSupported() ? 'Works with Direct + overlay.' : 'Not supported in this browser.'}
                tip="Holds the AI picture back by the measured delay, usually 100 to 300 ms, so boxes sit on their objects. Off shows it live and boxes trail. The raw view is always live."
                right={<Toggle label="Keep AI boxes on the video" value={overlaySync} onChange={() => { const v = !overlaySync; setOverlaySyncState(v); setOverlaySync(v) }} />}
            />
            <PrefRow
                label="Standby uplink"
                sub={isStreaming ? 'Applies at once.' : 'Used while no AI mode is running.'}
                tip="What the server gets when no AI mode runs. Eco sends a small 8 fps picture and frees this computer. Auto uses Eco only with the HyrakAirUnit camera. Your own view and AI modes always get full quality."
                right={
                    <ChipGroup
                        value={standby}
                        onChange={v => { setStandby(v); lsSet('hyrak-standby-uplink', v); if (isStreaming) applyVideoSettings() }}
                        options={[
                            { value: 'auto' as StandbyUplink, label: 'Auto' },
                            { value: 'full' as StandbyUplink, label: 'Full' },
                            { value: 'eco' as StandbyUplink, label: 'Eco' },
                        ]}
                    />
                }
            />
            {/* Browser capture only. Every backend-sourced mode delivers
                whatever the air unit or camera already encoded, so these
                controls did nothing there but were always shown. */}
            {sourceNeeds(source, 'capture') && (
                <>
            <PrefRow
                label="Capture priority"
                sub={isStreaming ? 'Applies at once.' : 'Applies when the next stream starts.'}
                tip="When the network is slow, Smooth keeps the frame rate and lowers the resolution: best for flying. Detail keeps the resolution and lowers the frame rate: best for number plates and small text."
                right={
                    <ChipGroup
                        value={capture}
                        onChange={v => {
                            setCapture(v); lsSet('hyrak-capture-profile', v)
                            if (isStreaming) applyVideoSettings()
                        }}
                        options={[
                            { value: 'smooth' as CaptureProfile, label: 'Smooth' },
                            { value: 'detail' as CaptureProfile, label: 'Detail' },
                        ]}
                    />
                }
            />
            <PrefRow
                label="Stream resolution"
                sub={isStreaming ? 'Applies at once.' : 'Applies when the next stream starts.'}
                tip="Plate tracking and crowd counting see more at 1080p. Close-range tracking works at 640 whatever you pick."
                right={
                    <ChipGroup
                        value={res}
                        onChange={v => { setRes(v); apply(v, fps) }}
                        options={RES_OPTIONS.map(r => ({ value: r, label: `${r}p` }))}
                    />
                }
            />
            <PrefRow
                label="Frame rate"
                sub="Pictures per second."
                tip="Lower saves bandwidth and processor time. On a slow network the resolution drops first."
                right={
                    <ChipGroup
                        value={String(fps) as `${VideoFps}`}
                        onChange={v => { const f = Number(v) as VideoFps; setFps(f); apply(res, f) }}
                        options={FPS_OPTIONS.map(f => ({ value: String(f) as `${VideoFps}`, label: String(f) }))}
                    />
                }
            />
                </>
            )}
        </>
    )
}

function CrowdGroup() {
    const { isStreaming } = useWebRTCContext()
    const mode = useDroneStore(s => s.mode)
    const [preset, setPreset] = useState<CrowdPreset>(() => getCrowdPreset())
    const [custom, setCustom] = useState(() => getCrowdCustom())

    const push = () => {
        if (isStreaming && mode === 'crowd-management') {
            const { lightMax, moderateMax } = getCrowdThresholds()
            getSocket().emit('set_crowd_thresholds', { light_max: lightMax, moderate_max: moderateMax })
        }
    }

    const apply = (next: CrowdPreset) => {
        lsSet('hyrak-crowd-preset', next)
        setPreset(next)
        push()
    }

    // Normalised on every edit, not on blur: moderateMax must stay above
    // lightMax or the "orange" band disappears and counts jump straight from
    // green to red with nothing in between.
    const applyCustom = (light: number, moderate: number) => {
        const next = normaliseCrowdThresholds(light, moderate)
        setCustom(next)
        lsSet('hyrak-crowd-custom', next)
        if (preset !== 'custom') { lsSet('hyrak-crowd-preset', 'custom'); setPreset('custom') }
        push()
    }

    return (
        <>
            <PrefRow
                label="Density sensitivity"
                sub="How many people count as light, moderate or dense."
                tip="Depends on height and framing. Tight warns sooner, for confined spaces. Loose allows more people, for open areas. Applies at once to a running stream."
                right={
                    <ChipGroup
                        value={preset}
                        onChange={apply}
                        options={[
                            { value: 'tight' as CrowdPreset, label: 'Tight' },
                            { value: 'default' as CrowdPreset, label: 'Default' },
                            { value: 'loose' as CrowdPreset, label: 'Loose' },
                            { value: 'custom' as CrowdPreset, label: 'Custom' },
                        ]}
                    />
                }
            />
            {preset === 'custom' && (
                <PrefRow
                    label="Custom thresholds"
                    sub="Up to Light is green, up to Moderate orange, above red."
                    tip="Use your own numbers if you know the site: they depend on lens, height and framing. Moderate always stays at least one above Light."
                    right={
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            {([
                                ['Light', custom.lightMax,
                                 (v: number) => applyCustom(v, custom.moderateMax)],
                                ['Moderate', custom.moderateMax,
                                 (v: number) => applyCustom(custom.lightMax, v)],
                            ] as const).map(([label, value, onChange]) => (
                                <label key={label} style={{
                                    display: 'flex', alignItems: 'center', gap: 5,
                                    fontSize: 12, color: 'hsl(var(--app-text-muted))',
                                }}>
                                    {label}
                                    <input
                                        type="number"
                                        min={1}
                                        max={999}
                                        value={value}
                                        onChange={e => onChange(Number(e.target.value))}
                                        style={{
                                            width: 62, padding: '4px 6px', borderRadius: 6,
                                            fontSize: 12, fontFamily: 'monospace',
                                            textAlign: 'right',
                                            border: '1px solid hsl(var(--app-border-strong))',
                                            background: 'hsl(var(--app-surface-2))',
                                            color: 'hsl(var(--app-text))',
                                        }}
                                    />
                                </label>
                            ))}
                        </div>
                    }
                />
            )}
        </>
    )
}

function MissionGroup() {
    const autoFollowOnMission    = useMissionStore(s => s.autoFollowOnMission)
    const setAutoFollowOnMission = useMissionStore(s => s.setAutoFollowOnMission)

    return (
        <>
            <PrefRow
                label="Auto-follow on mission start"
                sub="Open 3D with the chase camera when a mission starts."
                tip="Turn off to stay in 2D or move the map yourself."
                right={<Toggle label="Auto-follow on mission start" value={autoFollowOnMission} onChange={() => setAutoFollowOnMission(!autoFollowOnMission)} />}
            />
        </>
    )
}

// Desktop-app-only - nothing renders in the browser build (isDesktopApp()
// is false there). Manual mirror of the same consent-gated flow the
// startup UpdatePrompt uses (components/updater/UpdatePrompt.tsx) - this
// is the "check right now" entry point, that one is the "we noticed on
// launch" entry point. Both just call the same native updater API.
type UpdateStatus = 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'downloaded' | 'error'

function DesktopUpdateRow() {
    const mounted = useHydrated()
    const [version, setVersion]   = useState('')
    const [newVersion, setNewVersion] = useState('')
    const [status, setStatus]     = useState<UpdateStatus>('idle')
    const [statusMsg, setStatusMsg] = useState('')
    // Undefined until the first progress event - distinguishes "authorized,
    // nothing has moved yet" from "0% downloaded", which look identical if you
    // only track a number.
    const [progress, setProgress] = useState<{ percent: number; transferred?: number; total?: number; rate?: number } | null>(null)

    useEffect(() => {
        if (!isDesktopApp()) return
        const updater = nativeUpdater()
        if (!updater) return
        void updater.appVersion().then(setVersion)
        return updater.onEvent(event => {
            if (event.type === 'checking') { setStatus('checking'); setStatusMsg('') }
            else if (event.type === 'not-available') { setStatus('current'); setStatusMsg('Up to date') }
            else if (event.type === 'available') {
                setNewVersion(event.version ?? '')
                setStatus('available'); setStatusMsg(`v${event.version} available`)
            }
            // download-progress / downloaded were dropped on the floor here, so
            // this row went silent for the entire download - the one part of
            // the flow where the user most wants to see something happening.
            else if (event.type === 'download-progress') {
                setStatus('downloading')
                setProgress({
                    percent: Math.round(event.percent ?? 0),
                    transferred: event.transferred,
                    total: event.total,
                    rate: event.bytesPerSecond,
                })
                setStatusMsg('')
            }
            else if (event.type === 'downloaded') {
                setStatus('downloaded')
                if (event.version) setNewVersion(event.version)
                setStatusMsg('Downloaded - restart to apply')
            }
            else if (event.type === 'error') {
                setStatus('error')
                setStatusMsg(event.message || 'Could not check for updates')
            }
        })
    }, [])

    if (!mounted || !isDesktopApp()) return null

    const startDownload = () => {
        setProgress(null)
        setStatus('downloading')
        void nativeUpdater()?.authorizeDownload()
    }

    // One button whose job follows the stage, rather than a check-only button
    // that leaves the user with nowhere to go once an update is found.
    const action = (() => {
        if (status === 'available')   return { label: `Download v${newVersion}`, onClick: startDownload, primary: true }
        if (status === 'downloaded')  return { label: 'Restart & install', onClick: () => void nativeUpdater()?.install(), primary: true }
        if (status === 'downloading') return { label: 'Downloading…', onClick: () => {}, disabled: true }
        if (status === 'checking')    return { label: 'Checking…', onClick: () => {}, disabled: true }
        return { label: 'Check for updates', onClick: () => void nativeUpdater()?.checkNow() }
    })()

    const detail = progress
        ? [
            progress.transferred !== undefined && progress.total
                ? `${formatBytes(progress.transferred)} / ${formatBytes(progress.total)}` : null,
            progress.rate ? formatRate(progress.rate) : null,
            progress.transferred !== undefined && progress.total && progress.rate
                ? formatEta(progress.transferred, progress.total, progress.rate) : null,
        ].filter(Boolean).join(', ')
        : ''

    return (
        <>
            <PrefRow
                label="Desktop app"
                sub={version ? `Installed version ${version}` : undefined}
                tip="Most updates arrive with the page itself. Only the desktop program is updated here."
                right={
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        {statusMsg && status !== 'error' && (
                            <span style={{ fontSize: 12, fontFamily: 'monospace', color: status === 'available' || status === 'downloaded' ? 'var(--app-accent)' : 'hsl(var(--app-text-muted))' }}>
                                {statusMsg}
                            </span>
                        )}
                        <button
                            onClick={action.onClick}
                            disabled={action.disabled}
                            style={{
                                minHeight: 32, padding: '6px 12px', borderRadius: 6, fontSize: 13, fontWeight: 600,
                                whiteSpace: 'nowrap',
                                background: action.primary && !action.disabled ? 'var(--app-accent)' : 'hsl(var(--app-surface-2))',
                                border: '1px solid ' + (action.primary && !action.disabled ? 'var(--app-accent)' : action.disabled ? 'hsl(var(--app-border))' : 'hsl(var(--app-border-strong))'),
                                color: action.disabled ? 'hsl(var(--app-text-muted))' : action.primary ? 'var(--app-accent-ink)' : 'hsl(var(--app-text))',
                                cursor: action.disabled ? 'not-allowed' : 'pointer',
                            }}
                        >
                            {action.label}
                        </button>
                    </div>
                }
            />

            {status === 'downloading' && (
                <div style={{ padding: '10px 0', borderBottom: '1px solid hsl(var(--app-border))' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, marginBottom: 6 }}>
                        <span style={{ fontSize: 12, fontFamily: 'monospace', color: 'hsl(var(--app-text))' }}>
                            {progress ? `${progress.percent}%` : 'Starting download…'}
                        </span>
                        {detail && <span style={{ fontSize: 12, fontFamily: 'monospace', color: 'hsl(var(--app-text-muted))' }}>{detail}</span>}
                    </div>
                    <div style={{ height: 5, borderRadius: 999, background: 'hsl(var(--app-surface-2))', overflow: 'hidden' }}>
                        {/* Without a first progress event there is no honest percentage
                            to draw, so pulse instead of asserting 0%. */}
                        <div
                            className={progress ? undefined : 'animate-pulse'}
                            style={{
                                height: '100%', borderRadius: 999, background: 'var(--app-accent)',
                                width: progress ? `${progress.percent}%` : '33%',
                                transition: progress ? 'width 200ms linear' : undefined,
                            }}
                        />
                    </div>
                </div>
            )}

            {status === 'error' && statusMsg && (
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6, padding: '10px 0', borderBottom: '1px solid hsl(var(--app-border))' }}>
                    <AlertTriangle size={12} style={{ color: 'var(--app-warn)', flexShrink: 0, marginTop: 2 }} />
                    <span style={{ fontSize: 12, fontFamily: 'monospace', color: 'hsl(var(--app-text-muted))', lineHeight: 1.5 }}>{statusMsg}</span>
                </div>
            )}
        </>
    )
}

const APP_VERSION = '0.1.0-dev'

interface ServerHealth { version?: string; gpus?: { name?: string; memory_gb?: number }[] }

/** What a pilot or whoever helps them needs: the version, whether it is up to
 *  date, whether the server answers and which device this is. The server's
 *  own hardware is for staff. */
function AboutGroup() {
    const { isStaff } = useAccess()
    const [health, setHealth] = useState<ServerHealth | null | undefined>(undefined)
    const [copied, setCopied] = useState('')

    useEffect(() => {
        let alive = true
        fetch(`${getServerUrl()}/api/health`)
            .then(r => (r.ok ? r.json() : null))
            .then(h => { if (alive) setHealth(h) })
            .catch(() => { if (alive) setHealth(null) })
        return () => { alive = false }
    }, [])

    const device = describeDevice(navigator.userAgent).name
    const server = health === undefined ? 'Checking...'
        : health ? `Connected${health.version ? `, version ${health.version}` : ''}` : 'Not reachable'
    const gpus = (health?.gpus ?? []).map(g => [g.name, g.memory_gb ? `${g.memory_gb} GB` : ''].filter(Boolean).join(', ')).filter(Boolean)

    const copy = async () => {
        try {
            await navigator.clipboard.writeText(
                `Hyrak Autonomy ${APP_VERSION}\nServer: ${server}\nDevice: ${device}\nScreen: ${window.innerWidth} x ${window.innerHeight}\nTime: ${new Date().toISOString()}`)
            setCopied('Copied.')
        } catch { setCopied('The browser did not allow copying.') }
    }

    const value = (text: string) => <span style={{ fontSize: 13, color: 'hsl(var(--app-text-muted))' }}>{text}</span>
    return (
        <>
            <div style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '0 0 16px', borderBottom: '1px solid hsl(var(--app-border))' }}>
                <Image src="/brand/icon-dark.png" alt="" width={36} height={36} className="dark:hidden" />
                <Image src="/brand/icon.png" alt="" width={36} height={36} className="hidden dark:block" />
                <div>
                    <p style={{ fontSize: 16, fontWeight: 700, color: 'hsl(var(--app-text))', margin: 0 }}>Hyrak Autonomy</p>
                    <p style={{ fontSize: 13, color: 'hsl(var(--app-text-muted))', margin: '2px 0 0' }}>Version {APP_VERSION}</p>
                </div>
            </div>
            {isDesktopApp() ? <DesktopUpdateRow /> : <PrefRow label="Updates" sub="Reload the page to get the newest version." right={<SButton onClick={() => window.location.reload()}>Reload</SButton>} />}
            <PrefRow label="Server" right={value(server)} />
            <PrefRow label="This device" right={value(device)} />
            <PrefRow label="Works with" right={value('PX4 and ArduPilot')} />
            {isStaff && gpus.length > 0 && <PrefRow label="Server graphics card" sub="Only staff see this." right={value(gpus.join('; '))} />}
            <PrefRow label="Details for support" sub={copied || 'Version, server and device, ready to paste in a message.'} right={<SButton onClick={() => void copy()}>Copy</SButton>} />
        </>
    )
}


// ── Camera calibration ────────────────────────────────────────────────────────
//
// The only group on this page backed by the SERVER rather than localStorage.
// These are properties of the airframe and the mission: they must apply to any
// session from any browser and survive a restart, so the backend owns them
// (backend/app/vision/calibration.py) and this renders whatever field table it
// serves. Ranges and help text are NOT duplicated here - that is how a form
// starts accepting values the backend then rejects.

function CalibrationRow({ field, onSave, busy }: {
    field: CalibrationField
    onSave: (key: string, value: number | string) => Promise<void>
    busy: boolean
}) {
    const [draft, setDraft] = useState(String(field.value))
    const [error, setError] = useState('')

    // Re-sync when the server sends a new value (another tab, or a reset).
    // Adjusted during render rather than in an effect, so the stale draft is
    // never painted for a frame.
    const [syncedValue, setSyncedValue] = useState(field.value)
    if (field.value !== syncedValue) {
        setSyncedValue(field.value)
        setDraft(String(field.value))
        setError('')
    }

    const dirty = draft !== String(field.value)

    const commit = async () => {
        if (!dirty) return
        setError('')
        try {
            await onSave(field.key, field.type === 'enum' ? draft : Number(draft))
        } catch (e) {
            setError((e as Error).message)
            setDraft(String(field.value))   // snap back; nothing was saved
        }
    }

    const sub = [
        field.overridden ? 'Changed' : 'Default',
        field.min !== undefined ? `${field.min} to ${field.max}${field.unit ? ' ' + field.unit : ''}` : '',
    ].filter(Boolean).join(', ')

    return (
        <PrefRow
            label={field.label}
            sub={error || sub}
            tip={field.help}
            right={
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    {field.type === 'enum' ? (
                        <ChipGroup
                            value={draft}
                            onChange={async (v: string) => {
                                setDraft(v)
                                setError('')
                                try { await onSave(field.key, v) }
                                catch (e) { setError((e as Error).message); setDraft(String(field.value)) }
                            }}
                            options={(field.options ?? []).map(o => ({ value: o, label: o }))}
                        />
                    ) : (
                        <>
                            <input
                                type="number"
                                value={draft}
                                min={field.min}
                                max={field.max}
                                step={field.step}
                                disabled={busy}
                                onChange={e => setDraft(e.target.value)}
                                // Commit on blur or Enter rather than per
                                // keystroke: each save is a server round trip,
                                // and half-typed numbers are out of range.
                                onBlur={commit}
                                onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
                                style={{
                                    width: 84, padding: '5px 8px', fontSize: 12,
                                    fontFamily: 'monospace', textAlign: 'right',
                                    borderRadius: 6,
                                    background: 'hsl(var(--app-surface))',
                                    border: `1px solid ${error ? 'var(--app-danger)'
                                        : dirty ? 'var(--app-accent)' : 'hsl(var(--app-border))'}`,
                                    color: 'hsl(var(--app-text))',
                                }}
                            />
                            {field.unit && (
                                <span style={{ fontSize: 12, fontFamily: 'monospace', color: 'hsl(var(--app-text-muted))', width: 28 }}>
                                    {field.unit}
                                </span>
                            )}
                        </>
                    )}
                </div>
            }
        />
    )
}

function useCalibration() {
    const [schema, setSchema] = useState<CalibrationSchema | null>(null)
    const [busy, setBusy] = useState(false)
    const [offline, setOffline] = useState(false)

    useEffect(() => {
        fetchCalibration().then(s => { setSchema(s); setOffline(s === null) })
    }, [])

    const save = async (key: string, value: number | string) => {
        setBusy(true)
        try { setSchema(await saveCalibration({ [key]: value })) }
        finally { setBusy(false) }
    }
    const reset = async () => {
        setBusy(true)
        try { setSchema(await resetCalibration()) }
        finally { setBusy(false) }
    }
    return { schema, busy, offline, save, reset }
}

function CameraCalibrationGroup() {
    const { schema, busy, offline, save, reset } = useCalibration()
    const fields = (schema?.fields ?? []).filter(f => f.group === 'camera')
    const hfov = Number(fields.find(f => f.key === 'camera_hfov_deg')?.value ?? 70)

    if (offline) {
        return (
            <p style={{ fontSize: 12, color: 'var(--app-warn)', lineHeight: 1.6 }}>
                The server cannot be reached, so calibration cannot be read or changed right now.
            </p>
        )
    }
    if (!schema) {
        return <p style={{ fontSize: 12, color: 'hsl(var(--app-text-muted))' }}>Loading…</p>
    }

    return (
        <>
            {/* Until something is measured every metric output rests on a
                guessed lens. Saying so is more useful than a silent default. */}
            {!schema.calibrated && (
                <div style={{
                    display: 'flex', gap: 8, alignItems: 'flex-start',
                    padding: '8px 12px', marginBottom: 8, borderRadius: 10,
                    background: 'var(--app-warn-soft)',
                    border: '1px solid hsl(var(--app-border))',
                    fontSize: 12, lineHeight: 1.6, color: 'var(--app-warn)',
                }}>
                    <Info size={13} style={{ marginTop: 1, flexShrink: 0 }} />
                    <span>
                        <b>Not measured yet.</b> Speed, distance and ground position are rough
                        until you set the horizontal FOV.
                    </span>
                </div>
            )}

            {fields.map(f => (
                <CalibrationRow key={f.key} field={f} onSave={save} busy={busy} />
            ))}

            {/* Consequences of the numbers above, so the effect of a change is
                visible without flying to find out. */}
            <PrefRow
                label="Implied geometry"
                sub="Worked out from the values above."
                tip="Vertical view decides whether one mount angle covers both a shallow and a steep look. mm/px is the ground size of one pixel straight down: it tells whether a target is large enough to read."
                right={
                    <div style={{ fontSize: 12, fontFamily: 'monospace', textAlign: 'right', color: 'hsl(var(--app-text-muted))', lineHeight: 1.6 }}>
                        <div>VFOV {derivedVfov(hfov).toFixed(1)}°</div>
                        <div>{(gsdAtNadir(hfov, 50) * 1000).toFixed(1)} mm/px @ 50 m</div>
                    </div>
                }
            />

            <div style={{ paddingTop: 10 }}>
                <button
                    onClick={reset}
                    disabled={busy || !schema.calibrated}
                    style={{
                        border: 'none', background: 'none', padding: 0,
                        minHeight: 32, fontSize: 13, fontWeight: 600, cursor: schema.calibrated && !busy ? 'pointer' : 'not-allowed',
                        color: schema.calibrated ? 'var(--app-danger)' : 'hsl(var(--app-text-muted))',
                    }}
                >
                    Reset calibration to defaults
                </button>
            </div>
        </>
    )
}

function FollowTuningGroup() {
    const { schema, busy, offline, save } = useCalibration()
    const fields = (schema?.fields ?? []).filter(f => f.group === 'follow')

    if (offline || !schema) {
        return (
            <p style={{ fontSize: 12, color: 'hsl(var(--app-text-muted))' }}>
                {offline ? 'The server cannot be reached.' : 'Loading…'}
            </p>
        )
    }
    return (
        <>
            {fields.map(f => (
                <CalibrationRow key={f.key} field={f} onSave={save} busy={busy} />
            ))}
        </>
    )
}

function VisionLimitsGroup() {
    const { schema, busy, offline, save } = useCalibration()
    const fields = (schema?.fields ?? []).filter(f => f.group === 'limits')

    if (offline || !schema) {
        return (
            <p style={{ fontSize: 12, color: 'hsl(var(--app-text-muted))' }}>
                {offline ? 'The server cannot be reached.' : 'Loading…'}
            </p>
        )
    }
    return (
        <>
            {fields.map(f => (
                <CalibrationRow key={f.key} field={f} onSave={save} busy={busy} />
            ))}
        </>
    )
}

// ── Page ──────────────────────────────────────────────────────────────────────

// The groups above are pure content - no headings of their own. Section
// headings live HERE instead, so the page's structure is declarative and
// visible in one place rather than implied by the order of eleven components
// that each printed their own label. Adding a settings group means adding a
// line to this table, and it lands in a deliberate category instead of at the
// bottom of one long scroll.
//
// `staffOnly` hides a category or section from customer-only accounts
// (docs/ACCESS_MODEL.md section 8a): server-wide vision calibration and
// tuning, server log paths and missions stay with staff. Avoidance is open
// to customers since phase 2b, for their own drone (section 8b).
interface Section {
    label: string                        // divider text within a category
    sub?: string                         // one line under the divider
    tip?: string                         // the rest, behind the info button
    Body: () => React.JSX.Element
    staffOnly?: boolean
}
interface Category {
    id: string
    label: string
    icon: LucideIcon
    blurb: string                        // one line under the category heading
    /** Where the choices live, when the category has any. Some categories mix
     *  both: their sections say which. */
    saved?: 'device' | 'server'
    /** Keyboard help: pointless where there is no keyboard. */
    needsKeyboard?: boolean
    sections: Section[]
    staffOnly?: boolean
}


// ── Comm links ────────────────────────────────────────────────────────────────

function LinkGroup() {
    const { telemetryStatus, disconnectTelemetry } = useDrone()
    const [address, setAddressState] = useState(() => getTelemetryAddress())
    const [baud, setBaudState] = useState(() => getTelemetryBaud())
    const [busy, setBusy] = useState(false)
    // A typed MAVLink address is a server-side link: staff only.
    const { isCustomer } = useAccess()

    const connected = telemetryStatus === 'connected'

    return (
        <>
            <PrefRow
                label="Link status"
                sub={connected
                    ? 'Connected.'
                    : 'Not connected.'}
                tip="Stops the local link first, then tells the server, so it does not reconnect by itself."
                right={
                    connected ? (
                        <button
                            onClick={async () => {
                                setBusy(true)
                                try { await disconnectTelemetry() } finally { setBusy(false) }
                            }}
                            disabled={busy}
                            style={{
                                padding: '6px 12px', borderRadius: 6,
                                background: 'hsl(var(--app-surface-2))',
                                border: '1px solid hsl(var(--app-border-strong))',
                                color: 'hsl(var(--app-text))',
                                minHeight: 32, fontSize: 13, fontWeight: 600,
                                cursor: busy ? 'progress' : 'pointer',
                            }}
                        >
                            {busy ? 'Disconnecting...' : 'Disconnect'}
                        </button>
                    ) : (
                        <span style={{
                            fontSize: 12, fontFamily: 'monospace',
                            color: 'hsl(var(--app-text-muted))',
                        }}>
                            {telemetryStatus === 'connecting' ? 'Connecting...' : '-'}
                        </span>
                    )
                }
            />
            {!isCustomer && <PrefRow
                label="Default MAVLink address"
                sub="For a link the server opens itself."
                tip="For example udp://:14550 for a drone on the network, udp://:14540 for PX4 SITL. Serial radios use the baud rate below instead."
                right={
                    <input
                        value={address}
                        onChange={e => { setAddressState(e.target.value); setTelemetryAddress(e.target.value) }}
                        placeholder={DEFAULT_TELEMETRY_ADDRESS}
                        style={{
                            padding: '6px 10px', borderRadius: 6, width: 200,
                            background: 'hsl(var(--app-surface-2))', border: '1px solid hsl(var(--app-border-strong))',
                            color: 'hsl(var(--app-text))', fontSize: 12, fontFamily: 'monospace',
                        }}
                    />
                }
            />}
            <PrefRow
                label="Radio baud rate"
                sub="For serial telemetry radios."
                tip="Most 433 and 915 MHz radios use 57600. RFD900 and some copies use 115200. If the port connects but no readings arrive, try the other one."
                right={
                    <OptionSelect aria-label="Radio baud rate" value={baud} className="w-[120px] tabular-nums"
                        onChange={v => { setBaudState(v); setTelemetryBaud(v) }}
                        options={BAUD_OPTIONS.map(b => ({ value: b, label: String(b) }))} />
                }
            />
        </>
    )
}

function SensorsGroup() {
    const sessionId = useDroneStore(s => s.session?.session_id)
    const boundDroneId = useDroneStore(s => s.session?.drone?.id ?? null)
    const [listedDroneId, setDroneId] = useState<string | null>(null)
    // The session's own drone first: /api/sessions lists every client and
    // is admin-only, so other accounts only get the bound drone.
    const droneId = boundDroneId ?? listedDroneId
    const [sensors, setSensors] = useState<SensorInfo[]>([])
    const [params, setParams] = useState<AvoidanceParams | null>(null)
    const [enabled, setEnabledState] = useState(false)

    const { isCustomer } = useAccess()
    useEffect(() => {
        // Customers only ever configure the drone bound to their session
        // (the session list is staff-only).
        if (boundDroneId || isCustomer) return
        let alive = true
        apiFetch(`${getServerUrl()}/api/sessions`).then(r => r.json()).then(j => {
            if (!alive) return
            const mine = (j.sessions ?? []).find((s: { session_id?: string }) => s.session_id === sessionId)
            setDroneId(mine?.drone?.id ?? null)
        }).catch(() => {})
        return () => { alive = false }
    }, [sessionId, boundDroneId, isCustomer])

    useEffect(() => {
        if (!droneId) return
        let alive = true
        const run = async () => {
            try {
                const [st, sn] = await Promise.all([avGetStatus(droneId), avGetSensors(droneId)])
                if (!alive) return
                setParams(st.params); setEnabledState(st.enabled)
                setSensors(sn.length ? sn : st.sensors)
            } catch { /* backend away */ }
        }
        run()
        const t = setInterval(run, 3000)
        return () => { alive = false; clearInterval(t) }
    }, [droneId])

    const KINDS: SensorInfo['kind'][] = ['monocular', 'tof', 'rangefinder', 'lidar']
    const has = (k: string) => sensors.find(s => s.kind === k)

    const toggleKind = async (kind: SensorInfo['kind']) => {
        if (!droneId) return
        // Monocular is implicit and always present; the rest are declared here.
        const next = KINDS.filter(k => k === 'monocular' || (k === kind ? !has(kind) : !!has(k)))
            .map(k => ({ kind: k, mount: 'forward', enabled: true }))
        try { setSensors(await avSetSensors(droneId, next)) } catch { /* */ }
    }

    const setParam = async (k: keyof AvoidanceParams, v: number) => {
        if (!droneId || !params) return
        const np = { ...params, [k]: v }
        setParams(np)
        try { await avSetEnabled(droneId, enabled, { [k]: v }) } catch { /* */ }
    }

    if (!droneId) {
        return <p style={{ fontSize: 12, fontFamily: 'monospace', color: 'hsl(var(--app-text-muted))', padding: '10px 0' }}>
            Connect a drone to set its obstacle sensors.
        </p>
    }

    return (
        <>
            <PrefRow label="Monocular camera" sub="Always available. Assist only: it never outvotes a range sensor."
                right={<span style={{ fontSize: 12, fontFamily: 'monospace', color: 'var(--app-ok)' }}>ALWAYS ON</span>} />
            {(['tof', 'rangefinder', 'lidar'] as const).map(kind => {
                const s = has(kind)
                return (
                    <PrefRow key={kind}
                        label={kind === 'tof' ? 'Time-of-flight (ToF)' : kind === 'rangefinder' ? 'Rangefinder' : 'LiDAR'}
                        sub={s ? `Status: ${s.status === 'ok' ? 'receiving data' : 'no data - fitted but not publishing'}` : 'Fit and stream this sensor to the cloud'}
                        right={<div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            {s && <span style={{ fontSize: 12, fontFamily: 'monospace', color: s.status === 'ok' ? 'var(--app-ok)' : 'var(--app-warn)' }}>{s.status === 'ok' ? 'OK' : 'NO DATA'}</span>}
                            <Toggle label={kind} value={!!s} onChange={() => toggleKind(kind)} />
                        </div>} />
                )
            })}
            {params && (<>
                <GroupLabel text="Avoidance tuning" />
                {([
                    ['reaction_distance_m', 'Reaction distance', 'm', 'Start avoiding within this range'],
                    ['clearance_m', 'Clearance', 'm', 'Keep at least this far from an obstacle'],
                    ['speed_cap_m_s', 'Speed cap', 'm/s', 'Max speed while avoidance is enabled'],
                    ['hold_to_return_s', 'Hold before return', 's', 'Boxed-in this long, then return home'],
                ] as const).map(([key, label, unit, sub]) => (
                    <PrefRow key={key} label={label} sub={sub}
                        right={<input type="number" value={params[key]}
                            onChange={e => setParam(key, Number(e.target.value))}
                            style={{ width: 76, padding: '5px 8px', borderRadius: 6, fontFamily: 'monospace', fontSize: 12,
                                background: 'hsl(var(--app-surface-2))', border: '1px solid hsl(var(--app-border-strong))', color: 'hsl(var(--app-text))' }} />} />
                ))}
            </>)}
        </>
    )
}

const CATEGORIES: Category[] = [
    {
        id: 'general', label: 'General', icon: SlidersHorizontal,
        blurb: 'Theme, status bar and units', saved: 'device',
        sections: [
            { label: 'Appearance', Body: DisplayGroup },
            { label: 'Status bar', Body: StatusBarGroup },
            { label: 'Units',      Body: UnitsGroup },
        ],
    },
    {
        id: 'account', label: 'Account', icon: UserRound,
        blurb: 'Your profile, password and signed-in devices', saved: 'server',
        sections: [
            { label: 'Profile',    Body: ProfileGroup },
            { label: 'Password',   Body: PasswordGroup },
            { label: 'My devices', Body: DevicesGroup },
        ],
    },
    {
        id: 'workspace', label: 'Workspace', icon: Users,
        blurb: 'Who is in this workspace, and invite links', saved: 'server',
        sections: [
            { label: 'Workspace', Body: WorkspaceGroup },
            { label: 'Members',   Body: MembersGroup },
            { label: 'Invites',   Body: InvitesGroup },
        ],
    },
    {
        id: 'flights', label: 'Flights', icon: History,
        blurb: 'Replay a recorded flight, or save it as CSV or GeoJSON',
        sections: [{ label: 'Flight history', Body: FlightHistory }],
    },
    {
        id: 'video', label: 'Video', icon: Video,
        blurb: 'Where the picture comes from, its quality and how AI results are drawn',
        sections: [
            { label: 'Video', Body: VideoGroup, sub: 'Saved on this device.' },
            { label: 'Detections on the map', Body: MapCameraGroup, sub: 'Saved on this device.' },
            { label: 'Camera calibration', Body: CameraCalibrationGroup, staffOnly: true, sub: 'Saved on the server. A change applies at once.' },
        ],
    },
    {
        id: 'links', label: 'Comm links', icon: Radio,
        blurb: 'The drone link, its defaults and auto-connect', saved: 'device',
        sections: [{ label: 'Comm links', Body: LinkGroup }, { label: 'Auto-connect', Body: AutoConnectGroup }],
    },
    {
        id: 'ai', label: 'AI Modules', icon: Bot, staffOnly: true,
        blurb: 'How the AI modes follow, count and measure',
        sections: [
            {
                label: 'Follow tuning', Body: FollowTuningGroup,
                sub: 'How hard the drone turns to keep a subject centred. Saved on the server.',
                tip: 'Used by every mode that follows: human, person, crowd, traffic and plate tracking. Switch the AI mode or restart the stream to use a change. The sliders in Human Tracking and Person Tracker change the running session only.',
            },
            { label: 'Crowd management', Body: CrowdGroup, sub: 'Saved on this device.' },
            {
                label: 'Tracking and speed limits', Body: VisionLimitsGroup,
                sub: 'Limits you choose for a flight. Saved on the server.',
                tip: 'The lens and how the camera is mounted are set under Video, Camera calibration.',
            },
        ],
    },
    {
        id: 'map', label: 'Map', icon: Map,
        blurb: 'Map style and saved tiles', saved: 'device',
        sections: [{ label: 'Map', Body: MapGroup }],
    },
    {
        id: 'mission', label: 'Mission', icon: Route, staffOnly: true,
        blurb: 'What happens when a mission starts', saved: 'device',
        sections: [{ label: 'Mission', Body: MissionGroup }],
    },
    {
        id: 'avoidance', label: 'Avoidance', icon: Radar,
        blurb: 'Obstacle sensors and how the drone avoids them',
        sections: [{ label: 'Sensors and avoidance', Body: SensorsGroup }],
    },
    {
        id: 'alerts', label: 'Alerts', icon: Bell,
        blurb: 'What you are told about', saved: 'device',
        sections: [{ label: 'Alerts', Body: NotificationsGroup }],
    },
    {
        id: 'data', label: 'Data & Logs', icon: Database, staffOnly: true,
        blurb: 'Recording and where logs go', saved: 'device',
        sections: [{ label: 'Data and logs', Body: DataGroup }],
    },
    {
        id: 'shortcuts', label: 'Shortcuts', icon: Keyboard, needsKeyboard: true,
        blurb: 'Keys you can use while flying',
        sections: [{ label: 'Shortcuts', Body: ShortcutsGroup }],
    },
    {
        id: 'about', label: 'About', icon: Info,
        blurb: 'Version, updates and details for support',
        sections: [{ label: 'About', Body: AboutGroup }],
    },
]

const TAB_KEY = 'hyrak-settings-tab'

// A phone or tablet with nothing but a touch screen. A tablet with a trackpad
// or mouse attached has a fine pointer, so it keeps its keyboard help.
const HAS_POINTER = '(any-pointer: fine), (any-hover: hover)'

function categoriesFor(customer: boolean, touchOnly: boolean): Category[] {
    const shown = touchOnly ? CATEGORIES.filter(c => !c.needsKeyboard) : CATEGORIES
    if (!customer) return shown
    return shown
        .filter(c => !c.staffOnly)
        .map(c => ({ ...c, sections: c.sections.filter(sec => !sec.staffOnly) }))
}

function SettingsNav({ categories, active, onSelect }: {
    categories: Category[]; active: string; onSelect: (id: string) => void
}) {
    return (
        <nav aria-label="Settings sections" className="flex flex-col gap-0.5">
            {categories.map(({ id, label, icon: Icon }) => {
                const on = id === active
                return (
                    <button
                        key={id}
                        onClick={() => onSelect(id)}
                        aria-current={on ? 'page' : undefined}
                        className={cn(
                            'relative flex min-h-10 cursor-pointer items-center gap-2.5 whitespace-nowrap rounded-full px-3.5 text-left text-[15px] transition-colors',
                            on
                                ? 'bg-app-accent-soft font-bold text-app-selected-ink'
                                : 'font-semibold text-app-text hover:bg-app-surface-2',
                        )}
                    >
                        <Icon size={17} className={cn('shrink-0', on ? 'text-app-accent' : 'text-app-text-muted')} />
                        {label}
                    </button>
                )
            })}
        </nav>
    )
}

export default function SettingsPage() {
    // Every group below reads a localStorage-backed preference straight into
    // its initial state (theme, video source, units, ...). The server has no
    // localStorage to read, so it always renders the fallback default -
    // whenever a saved value differs, the client's first render disagrees
    // with the server-rendered HTML and React flags a hydration mismatch
    // (harmless in practice, but noisy and technically unsound). Delaying
    // the settings groups themselves until after mount sidesteps this for
    // the whole page in one place instead of per-component. The active tab is
    // read the same way, for the same reason.
    const mounted = useHydrated()
    const { isCustomer } = useAccess()
    const touchOnly = useClientValue(() => !window.matchMedia(HAS_POINTER).matches, false)
    const categories = categoriesFor(isCustomer, touchOnly)
    const savedTab = useClientValue(() => ls(TAB_KEY, CATEGORIES[0].id), CATEGORIES[0].id)
    const [pickedTab, setActiveId] = useState<string | null>(null)
    // A saved tab this account cannot see (a staff category, or one that no
    // longer exists) falls back to the first one.
    const active = categories.find(c => c.id === (pickedTab ?? savedTab)) ?? categories[0]
    const activeId = active.id

    const select = (id: string) => { setActiveId(id); lsSet(TAB_KEY, id) }

    const intro = (
        <h1 style={{ fontSize: 'var(--fs-xl)', lineHeight: '28px', fontWeight: 700, color: 'hsl(var(--app-text))', margin: 0 }}>Settings</h1>
    )

    return (
        <div className="flex h-full min-h-0">
            {/* Section navigation on the left (setup-screen layout). */}
            <aside className="flex w-[232px] shrink-0 flex-col gap-5 overflow-y-auto border-r border-app-border bg-app-surface px-2.5 py-5 max-md:hidden">
                <div className="px-3">{intro}</div>
                {mounted && <SettingsNav categories={categories} active={activeId} onSelect={select} />}
            </aside>

            <div className="min-w-0 flex-1 overflow-y-auto">
                <div style={{ maxWidth: 824, padding: '24px clamp(16px, 3vw, 32px) 56px' }}>
                    {/* Phone width: the section list becomes a select. */}
                    <div className="mb-6 flex flex-col gap-4 md:hidden">
                        <div>{intro}</div>
                        {mounted && (
                            <label className="flex flex-col gap-1.5">
                                <span style={{ fontSize: 13, fontWeight: 600, color: 'hsl(var(--app-text-muted))' }}>Section</span>
                                <OptionSelect aria-label="Section" value={activeId} onChange={select}
                                    className="data-[size=default]:h-11 text-[15px] font-semibold"
                                    options={categories.map(c => ({ value: c.id, label: c.label }))} />
                            </label>
                        )}
                    </div>

                    {mounted && (
                        <div key={activeId} className="animate-in fade-in-0 slide-in-from-bottom-1 duration-200">
                            <h2 style={{ fontSize: 'var(--fs-lg)', lineHeight: '24px', fontWeight: 700, color: 'hsl(var(--app-text))', margin: 0 }}>{active.label}</h2>
                            <p style={{ fontSize: 14, color: 'hsl(var(--app-text-muted))', margin: '4px 0 0' }}>
                                {active.blurb}.{active.saved && ` Saved on ${active.saved === 'server' ? 'the server' : 'this device'}.`}
                            </p>

                            {active.sections.map(({ label, Body, sub, tip }) => {
                                // A lone section whose name just repeats the category heading
                                // would be pure noise - only show the heading when it adds
                                // information (several sections, or a different name). Without
                                // it the rows still keep their distance from the page title.
                                const headed = active.sections.length > 1 || label.toLowerCase() !== active.label.toLowerCase()
                                return (
                                    <div key={label} style={headed ? undefined : { paddingTop: 16 }}>
                                        {headed && <GroupLabel text={label} sub={sub} tip={tip} />}
                                        <Body />
                                    </div>
                                )
                            })}
                        </div>
                    )}
                </div>
            </div>
        </div>
    )
}
