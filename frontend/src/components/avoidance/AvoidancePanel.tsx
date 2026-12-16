'use client'

// The Fly-tab obstacle-avoidance control: Off, Warn only, Steer. Warn turns
// on sensing (it detects and shows, commands nothing); Steer also allows the
// cloud to take control, and is a two-tap confirm because it hands an
// aircraft to the avoidance loop. Below the choice: what the loop can see and knows
// (camera feeding? destination known?), the tuning that decides how early
// and how wide it dodges, and the last things it did.
import { useCallback, useEffect, useRef, useState } from 'react'
import { useResolvedDroneId } from '@/lib/droneId'
import { useAccess } from '@/hooks/useAccess'
import { visibleInterval } from '@/lib/poll'
import { ShieldCheck, ShieldAlert, Shield, TriangleAlert, ChevronDown, ChevronRight, Plug } from 'lucide-react'
import { FOCUS_LINK_EVENT } from '@/components/layout/StatusBar'
import {
    getStatus, setEnabled, setArmed, getEvents, clearHazards, nearestAheadM, setParams,
    type AvoidanceStatus, type AvoidanceEvent, type AvoidanceParams,
} from '@/lib/avoidance'
import { cn } from '@/lib/utils'
import { FOCUS, DISABLED } from '@/components/controls/flightStyles'
import { WhyDisabled } from '@/components/controls/WhyDisabled'
import { SimpleSelect } from '@/components/ui/select'

type Tone = 'ok' | 'warn' | 'danger' | 'accent' | 'muted'
const STATE_TONE: Record<string, Tone> = {
    nominal: 'ok', holding: 'warn', rerouted: 'accent',
    climbing: 'accent', avoiding: 'accent', returning: 'danger', disabled: 'muted',
}
const TEXT: Record<Tone, string> = {
    ok: 'text-app-ok', warn: 'text-app-warn', danger: 'text-app-danger', accent: 'text-app-accent', muted: 'text-app-text-muted',
}
const SOFT: Record<Tone, string> = {
    ok: 'bg-app-ok-soft', warn: 'bg-app-warn-soft', danger: 'bg-app-danger-soft', accent: 'bg-app-accent-soft', muted: 'bg-app-surface-2',
}
const DOT: Record<Tone, string> = {
    ok: 'bg-app-ok', warn: 'bg-app-warn', danger: 'bg-app-danger', accent: 'bg-app-accent', muted: 'bg-app-text-subtle',
}

// The knobs worth exposing, with what each one means to the pilot.
const TUNING: { key: keyof AvoidanceParams; label: string; unit: string; step: number; min: number; max: number; hint: string }[] = [
    { key: 'reaction_distance_m', label: 'React at', unit: 'm', step: 1, min: 4, max: 40,
      hint: 'Obstacle closer than this -> act. A mono camera judges ~25 m; keep this below it.' },
    { key: 'clearance_m', label: 'Clearance', unit: 'm', step: 1, min: 1, max: 20,
      hint: 'Extra keep-out around every obstacle. Depth underestimates range, so err wide.' },
    { key: 'speed_cap_m_s', label: 'Speed cap', unit: 'm/s', step: 0.5, min: 1, max: 12,
      hint: 'Cruise while avoidance is on. Slower buys the camera reaction time.' },
    { key: 'hold_to_return_s', label: 'Return after', unit: 's', step: 5, min: 5, max: 120,
      hint: 'Holding with no path this long -> return to launch.' },
    { key: 'local_clearance_m', label: 'Steer gap', unit: 'm', step: 0.05, min: 0.3, max: 8,
      hint: 'Distance the local planner keeps from every obstacle while it steers (body + margin).' },
    { key: 'ttc_engage_s', label: 'Take over at', unit: 's TTC', step: 0.5, min: 2, max: 10,
      hint: 'Take control when closing on something faster than this, whatever its distance.' },
    { key: 'mono_speed_cap_m_s', label: 'Camera speed', unit: 'm/s', step: 0.5, min: 0.5, max: 5,
      hint: 'Speed cap while the camera is the only sensor (its range is estimated, not measured).' },
]

// What the loop may do on its own. The ladder is always reroute -> hold ->
// return; the choice is how far down it may go.
const RESPONSES: { value: string; label: string; flags: Partial<AvoidanceParams> }[] = [
    { value: 'reroute-hold-rtl', label: 'Reroute, hold, return', flags: { allow_reroute: 1, allow_return: 1 } },
    { value: 'reroute-hold',     label: 'Reroute, hold', flags: { allow_reroute: 1, allow_return: 0 } },
    { value: 'hold-rtl',         label: 'Hold, return', flags: { allow_reroute: 0, allow_return: 1 } },
    { value: 'hold',             label: 'Hold only', flags: { allow_reroute: 0, allow_return: 0 } },
]
function responseOf(p?: AvoidanceParams): string {
    if (!p) return 'reroute-hold-rtl'
    const r = (p.allow_reroute ?? 1) ? 1 : 0, t = (p.allow_return ?? 1) ? 1 : 0
    return r && t ? 'reroute-hold-rtl' : r ? 'reroute-hold' : t ? 'hold-rtl' : 'hold'
}

type Level = 'off' | 'warn' | 'steer'
const LEVELS: { value: Level; label: string; line: string }[] = [
    { value: 'off', label: 'Off', line: 'Not looking for obstacles.' },
    { value: 'warn', label: 'Warn only', line: 'Shows obstacles. Never moves the drone.' },
    { value: 'steer', label: 'Steer', line: 'Moves the drone away from obstacles by itself.' },
]
const LEVEL_ON: Record<Level, string> = {
    off: 'bg-[hsl(var(--app-raised))] text-app-text shadow-sm',
    warn: 'bg-app-accent text-[var(--app-accent-ink)]',
    steer: 'bg-app-danger text-[hsl(var(--app-bg))]',
}

function LevelPicker({ level, confirming, busy, onPick }: {
    level: Level; confirming: boolean; busy: boolean; onPick: (l: Level) => void
}) {
    const onKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
        const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0
        if (!step) return
        // Arrows move focus only: a choice here can hand over the aircraft.
        e.preventDefault()
        const all = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button')]
        const i = all.indexOf(document.activeElement as HTMLButtonElement)
        all[(i + step + all.length) % all.length]?.focus()
    }
    return (
        <div role="radiogroup" aria-label="Obstacle avoidance" aria-busy={busy} onKeyDown={onKey}
            className="grid grid-cols-3 gap-1 rounded-[12px] bg-app-surface-2 p-1">
            {LEVELS.map(l => {
                const on = l.value === level, ask = l.value === 'steer' && confirming
                return (
                    <button key={l.value} type="button" role="radio" aria-checked={on} disabled={busy} onClick={() => onPick(l.value)}
                        className={cn('h-10 rounded-[9px] text-[14px] font-bold transition-colors duration-[140ms] disabled:cursor-progress', FOCUS,
                            ask ? 'bg-app-warn text-[hsl(var(--app-bg))]' : on ? LEVEL_ON[l.value] : 'text-app-text-muted enabled:hover:text-app-text')}>
                        {ask ? 'Confirm' : l.label}
                    </button>
                )
            })}
        </div>
    )
}

function Row({ label, value, tone, hint }: { label: string; value: string; tone?: Tone; hint?: string }) {
    return (
        <div className="flex items-center justify-between gap-3 min-h-8 text-[13px] px-2.5 py-1 rounded-md bg-app-surface-2" title={hint}>
            <span className="text-[13px] font-semibold text-app-text-muted shrink-0">{label}</span>
            <span className={cn('font-semibold text-right min-w-0 break-words', tone ? TEXT[tone] : 'text-app-text')}>{value}</span>
        </div>
    )
}

export function AvoidancePanel() {
    // Resolved by the shared, backed-off resolver (lib/droneId.ts) - this
    // panel and the Command strip used to each poll three endpoints every
    // 1.5 s for as long as no drone was attached.
    const droneId = useResolvedDroneId()
    // The learned hazard map is shared by every drone: staff clear it.
    const { isCustomer } = useAccess()
    const [status, setStatus] = useState<AvoidanceStatus | null>(null)
    const [events, setEvents] = useState<AvoidanceEvent[]>([])
    const [confirmArm, setConfirmArm] = useState(false)
    const [busy, setBusy] = useState(false)
    const [showTuning, setShowTuning] = useState(false)
    const [draft, setDraft] = useState<Partial<AvoidanceParams>>({})
    const [note, setNote] = useState<string | null>(null)
    const [failed, setFailed] = useState<string | null>(null)

    // Every change bumps this, so a poll sent before it cannot put the old
    // answer back on screen.
    const seq = useRef(0)
    const refresh = useCallback(async (): Promise<AvoidanceStatus | null> => {
        if (!droneId) return null
        const n = seq.current
        try {
            const st = await getStatus(droneId)
            if (n !== seq.current) return null
            setStatus(st)
            const ev = await getEvents(droneId, 4)
            if (n === seq.current) setEvents(ev)
            return st
        } catch { return null /* backend away */ }
    }, [droneId])

    useEffect(() => {
        if (!droneId) return
        void refresh()
        return visibleInterval(() => void refresh(), 1500)
    }, [droneId, refresh])

    // One choice, two server switches: Warn is detection alone, Steer is
    // detection plus permission to command. Going up to Steer is the only
    // step that hands over an aircraft, so it alone takes a second tap;
    // every step down acts at once.
    const level: Level = status?.armed ? 'steer' : status?.enabled ? 'warn' : 'off'
    const choose = useCallback(async (next: Level) => {
        if (!droneId || busy || !status) return
        // Off always goes out: what the panel shows may be behind the drone.
        if (next === level && next !== 'off') { setConfirmArm(false); return }
        if (next === 'steer' && !confirmArm) { setConfirmArm(true); return }
        setConfirmArm(false); setBusy(true); setFailed(null)
        seq.current++
        try {
            if (next === 'off') setStatus(await setEnabled(droneId, false))
            else {
                let st = status
                if (!st.enabled) setStatus(st = await setEnabled(droneId, true))
                if (st.armed !== (next === 'steer')) setStatus(st = await setArmed(droneId, next === 'steer'))
                if (next === 'steer' && !st.armed) setFailed('Steer was not allowed. Try again.')
            }
        } catch (e) {
            // Two calls, or a lost answer: say what is true now, not "not changed".
            seq.current++
            const st = await refresh()
            const now = st && LEVELS.find(l => l.value === (st.armed ? 'steer' : st.enabled ? 'warn' : 'off'))?.label
            const why = e instanceof Error ? e.message : 'the server did not answer'
            setFailed(now ? `${why}. Avoidance is on "${now}".` : `${why}. Check the state before flying.`)
        } finally { seq.current++; setBusy(false) }
    }, [droneId, busy, status, level, confirmArm, refresh])
    useEffect(() => {
        if (!confirmArm) return
        const t = setTimeout(() => setConfirmArm(false), 4000)
        return () => clearTimeout(t)
    }, [confirmArm])

    const applyTuning = useCallback(async () => {
        if (!droneId || !status || Object.keys(draft).length === 0) return
        setBusy(true)
        try { setStatus(await setParams(droneId, draft)); setDraft({}); setNote('tuning applied') }
        finally { setBusy(false); setTimeout(() => setNote(null), 2500) }
    }, [droneId, status, draft])

    const forget = useCallback(async () => {
        setBusy(true)
        try { const n = await clearHazards(); setNote(`forgot ${n} learned hazard(s)`) }
        finally { setBusy(false); setTimeout(() => setNote(null), 2500) }
    }, [])

    if (!droneId) {
        // A real empty state, said once for the whole area.
        return (
            <div className="flex flex-col items-center justify-center gap-2 py-8 px-4 text-center">
                <span className="flex h-10 w-10 items-center justify-center rounded-full bg-app-surface-2 text-app-text-muted">
                    <Shield size={18} />
                </span>
                <p className="text-[14px] font-semibold text-app-text">Avoidance needs a drone</p>
                <button type="button" onClick={() => window.dispatchEvent(new CustomEvent(FOCUS_LINK_EVENT))}
                    className="hy-pill mt-1">
                    <Plug size={15} /> Connect
                </button>
            </div>
        )
    }

    const state = status?.state ?? 'disabled'
    const tone: Tone = STATE_TONE[state] ?? 'muted'
    const nearest = status ? nearestAheadM(status.obstacle_distance_cm) : null
    // Any sensor streaming counts, exactly like the takeoff interlock: with the
    // sim's depth camera running, the mono path is switched off on purpose.
    const camOk = !!status?.sensors?.some(s => s.status === 'ok')
    const goal = status?.goal ?? null
    const p = status?.params

    return (
        <div className="flex flex-col gap-2.5">
            {/* header + state pill */}
            <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                    {status?.armed
                        ? <ShieldAlert size={18} className={TEXT[tone]} />
                        : status?.enabled ? <ShieldCheck size={18} className={TEXT[tone]} />
                            : <Shield size={18} className={TEXT[tone]} />}
                    <span className="text-[14px] font-bold text-app-text">Obstacle avoidance</span>
                </div>
                <div className={cn('flex items-center gap-1.5 h-7 px-2.5 rounded-full', SOFT[tone])}>
                    <span className={cn('w-2 h-2 rounded-full', DOT[tone])} />
                    <span className={cn('text-[12px] font-bold', TEXT[tone])}>{state.charAt(0).toUpperCase() + state.slice(1)}</span>
                </div>
            </div>

            <LevelPicker level={level} confirming={confirmArm} busy={busy || !status} onPick={choose} />
            <p role="status" className={cn('-mt-1 text-[13px]', confirmArm ? 'font-semibold text-app-warn' : 'text-app-text-muted')}>
                {confirmArm ? 'Avoidance will be able to fly this drone. Tap Confirm to allow it.' : LEVELS.find(l => l.value === level)!.line}
            </p>
            {failed && <p role="alert" className="text-[13px] font-semibold text-app-danger">{failed}</p>}

            <div className="flex items-center justify-between gap-2">
                <label htmlFor="avoid-response" className="text-[14px] font-semibold text-app-text shrink-0">Response</label>
                <SimpleSelect id="avoid-response" value={responseOf(p)} disabled={busy || !status}
                    onValueChange={async v => {
                        const r = RESPONSES.find(x => x.value === v)
                        if (!r || !droneId || !status) return
                        setBusy(true)
                        try { setStatus(await setParams(droneId, r.flags)) }
                        finally { setBusy(false) }
                    }}
                    ariaLabel="Response"
                    title="What it may do on its own when the path is blocked. Order is always reroute, then hold, then return; this is how far it may go."
                    className="data-[size=default]:h-9 max-w-[62%] text-[13px]"
                    options={RESPONSES.map(r => ({ value: r.value, label: r.label }))} />
            </div>

            {status?.armed && !camOk && (
                <div role="alert" className="flex items-start gap-2 text-[13px] px-2.5 py-2 rounded-md border border-app-warn bg-app-warn-soft text-app-text">
                    <TriangleAlert size={15} className="mt-0.5 shrink-0 text-app-warn" />
                    <span><b className="text-app-warn">No video.</b> Steering is on but the camera is not feeding. Start the video: arming and takeoff are refused until it is.</span>
                </div>
            )}
            {status?.armed && camOk && (
                <div className="flex items-start gap-2 text-[13px] px-2.5 py-2 rounded-md border border-app-danger bg-app-danger-soft text-app-text">
                    <TriangleAlert size={15} className="mt-0.5 shrink-0 text-app-danger" />
                    <span><b className="text-app-danger">Steering on.</b> Avoidance may steer, hold or return this drone. A mode switch on the RC hands it back at once.</span>
                </div>
            )}

            {/* what it sees and knows: only while it is sensing. With detection
                off the rows read "clear", which is not something it knows. */}
            {status?.enabled && <div className="flex flex-col gap-1">
                {status?.enabled && status.bench?.suggested && (
                    <div role="note" className="rounded-[10px] border border-app-warn bg-app-warn-soft px-2.5 py-2 text-[13px] leading-snug text-app-text">
                        <p className="font-semibold">This video is from a camera on your computer</p>
                        <p className="mt-0.5 opacity-90">
                            Camera avoidance on a drone measures distance from the ground below it, which this camera never sees, so nothing is detected.
                            For a desk test, turn on the bench test: it uses the camera as-is at about {p?.bench_cam_height_m ?? 1} m height. Do not use it on a real flight.
                        </p>
                        <button type="button" className="hy-pill mt-2"
                            onClick={() => { if (droneId) void setParams(droneId, { use_range_sensor: 0, mono_bench: 1 }).then(setStatus).catch(() => {}) }}>
                            Turn on bench test
                        </button>
                    </div>
                )}
                <Row label="Camera" value={camOk ? 'Feeding' : status?.enabled ? 'No video' : 'Off'}
                    tone={camOk ? 'ok' : status?.enabled ? 'warn' : undefined}
                    hint="Depth observations arriving from this session's video. Connect the camera before takeoff." />
                <Row label="Destination" value={goal ? `${goal[0].toFixed(5)}, ${goal[1].toFixed(5)}` : 'Upload a mission'}
                    tone={goal ? undefined : 'warn'}
                    hint="Without a destination it can only hold, never route around." />
                <Row label="Nearest ahead"
                    value={`${nearest !== null ? `${nearest.toFixed(1)} m`  : 'Clear'}${status?.obstacle_count ? `  (${status.obstacle_count} tracked)` : ''}`}
                    tone={nearest !== null && nearest < (p?.reaction_distance_m ?? 12) ? 'warn' : undefined} />
                {status?.enabled && (
                    <Row label="Sensor"
                        value={status.sensor_mode === 'range' ? 'Depth camera, measured'
                            : status.sensor_mode === 'mono'
                                ? `Camera, estimated${status.mono_calibration?.error_pct_p50 != null ? ` (${status.mono_calibration.error_pct_p50}% error)` : ', not calibrated'}`
                                : 'None'}
                        tone={status.sensor_mode === 'range' ? 'ok' : status.sensor_mode === 'mono' ? 'warn' : undefined}
                        hint={`What the map is built from. Camera-only: senses above ${p?.mono_min_alt_m ?? 8} m, capped at ${p?.mono_speed_cap_m_s ?? 1.5} m/s. Pose ${status.pose_rate_hz ?? 0} Hz.`} />
                )}
                {status?.state === 'avoiding' && status.planner && (
                    <Row label="Steering"
                        value={`${status.planner.reason}${status.planner.ttc_s != null ? `  TTC ${status.planner.ttc_s}s` : ''}  ${status.planner.speed_m_s.toFixed(1)} m/s`}
                        tone="accent" hint="The local planner has the aircraft in Offboard; it hands back to the mission once the way to the waypoint is clear." />
                )}
                {!!status?.recommended_speed_m_s && status.enabled && (
                    <Row label="Speed" value={`${status.recommended_speed_m_s.toFixed(1)} m/s`}
                        hint="What the governor is asking of the aircraft right now." />
                )}
            </div>}

            {/* tuning */}
            <button onClick={() => setShowTuning(v => !v)} aria-expanded={showTuning}
                className={cn('self-start flex items-center gap-1 h-8 pr-2 rounded-md text-[13px] font-bold text-app-text-muted hover:text-app-text', FOCUS)}>
                {showTuning ? <ChevronDown size={15} /> : <ChevronRight size={15} />} Tuning
            </button>
            {showTuning && p && (
                <div className="flex flex-col gap-1.5">
                    {TUNING.map(t => (
                        <div key={t.key} className="flex items-center gap-2" title={t.hint}>
                            <label htmlFor={`avoid-${t.key}`} className="text-[13px] font-semibold w-24 shrink-0 text-app-text-muted">{t.label}</label>
                            <input id={`avoid-${t.key}`} type="number" step={t.step} min={t.min} max={t.max}
                                value={draft[t.key] ?? p[t.key]}
                                onChange={e => setDraft(d => ({ ...d, [t.key]: Number(e.target.value) }))}
                                className={cn('h-8 w-full rounded-md px-2 text-[14px] font-semibold tabular-nums bg-app-surface border border-app-border-strong text-app-text', FOCUS)} />
                            <span className="text-[12px] w-10 shrink-0 text-app-text-muted">{t.unit}</span>
                        </div>
                    ))}
                    <div className="flex gap-2">
                        <WhyDisabled reason={busy ? 'Saving' : Object.keys(draft).length === 0 ? 'Change a value first' : null} className="flex-1">
                            <button onClick={applyTuning} disabled={busy || Object.keys(draft).length === 0}
                                className={cn('w-full h-9 text-[13px] font-bold rounded-md border border-app-accent bg-app-accent text-[var(--app-accent-ink)] hover:brightness-110', FOCUS, DISABLED)}>
                                Apply
                            </button>
                        </WhyDisabled>
                        {!isCustomer && <button onClick={forget} disabled={busy}
                            className={cn('flex-1 h-9 text-[13px] font-bold rounded-md border border-app-danger text-app-danger hover:bg-app-danger-soft', FOCUS, DISABLED)}
                            title="Clear every obstacle it has learned and stored. Do this before an honest re-run.">
                            Forget hazards
                        </button>}
                    </div>
                </div>
            )}

            {/* last actions */}
            {events.length > 0 && (
                <div className="flex flex-col gap-0.5">
                    {events.slice(0, 3).map(e => (
                        <div key={e.id} className={cn('text-[13px] truncate', TEXT[STATE_TONE[e.state] ?? 'muted'])} title={e.reason}>
                            {e.t ? new Date(e.t).toLocaleTimeString([], { hour12: false }) : ''} {e.action.replace(/_/g, ' ')} - {e.reason}
                        </div>
                    ))}
                </div>
            )}
            {(note || status?.reason) && (
                <span role="status" className={cn('text-[13px]', note ? 'text-app-ok font-semibold' : 'text-app-text-muted')}>
                    {note ?? status?.reason}
                </span>
            )}
        </div>
    )
}
