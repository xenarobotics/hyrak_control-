'use client'

import { useState, useEffect } from 'react'
import {
    Plus, ChevronDown, ChevronRight, Wifi, ScanLine, RefreshCw, X,
    Check, Zap, MoveVertical, AlertTriangle, Unplug, PlayCircle, Cable,
} from 'lucide-react'
import { useSwarmStore } from '@/store/swarm'
import {
    FLEET_COLORS, portForDrone, FLEET_SCAN_COUNT, GROUP_TAKEOFF_ALT,
} from '@/lib/fleet'
import { getSocket } from '@/lib/socket'
import {
    startSwarmRelay, stopSwarmRelay, isSwarmRelayActive,
    getSwarmRelayUrl, setSwarmRelayUrl, DEFAULT_SWARM_RELAY_URL,
} from '@/lib/localSwarmRelay'
import { isDesktopApp } from '@/lib/nativeBridge'

function triggerScan() {
    getSocket().emit('scan_swarm_drones', { count: FLEET_SCAN_COUNT })
}

/**
 * The fleet panel. On most pages it is its own column at the right edge of
 * the window; `embedded` drops that chrome so the Fly tab can show it inside
 * its side column, under the swarm switch, instead of opening a new column.
 */
export function FleetAside({ embedded = false }: { embedded?: boolean } = {}) {
    const {
        drones, activeDroneId, scanStatus, selectedIds, lastGroupResult,
        setActiveDrone, addDrone, removeDrone, toggleSelected, setSelected, setGroupResult,
    } = useSwarmStore()
    const latestAlert = useSwarmStore(s => s.alerts[0])
    const [showAdd, setShowAdd]         = useState(false)
    const [expandedIds, setExpandedIds] = useState<number[]>([])
    const [form, setForm]               = useState({ name: '', port: '14541' })
    const [selectedColor, setSelectedColor] = useState(FLEET_COLORS[1])
    const [killConfirm, setKillConfirm] = useState(false)
    const [groupAlt, setGroupAlt]       = useState(GROUP_TAKEOFF_ALT)

    // Local swarm relay - for a client's OWN SITL swarm running on THEIR
    // own machine (see sitl_relay/swarm_relay.py), not this same machine.
    // Connecting it BEFORE scanning routes the scan through the browser
    // relay instead of trying literal server-local ports; leave it alone
    // and everything behaves exactly as before (same-machine SITL testing).
    const [showRelay, setShowRelay]         = useState(false)
    const [relayUrl, setRelayUrl]           = useState(() => getSwarmRelayUrl())
    const [relayConnected, setRelayConnected] = useState(() => isSwarmRelayActive())
    const [relayBusy, setRelayBusy]         = useState(false)
    const [relayError, setRelayError]       = useState<string | null>(null)

    const handleRelayConnect = async () => {
        setRelayBusy(true)
        setRelayError(null)
        try {
            await startSwarmRelay(relayUrl)
            setRelayConnected(true)
            triggerScan()
        } catch (err) {
            setRelayError(err instanceof Error ? err.message : 'Could not connect')
            setRelayConnected(false)
        } finally {
            setRelayBusy(false)
        }
    }

    const handleRelayDisconnect = async () => {
        await stopSwarmRelay()
        setRelayConnected(false)
    }

    // No scan on mount: a scan opens a link to every drone that answers, so
    // it is the pilot's press, never a side effect of opening this list
    // (a tester's swarm switch cut another session's drone link, 2026-12-16).

    // Group result feedback auto-clears
    useEffect(() => {
        if (!lastGroupResult) return
        const t = setTimeout(() => setGroupResult(null), 4000)
        return () => clearTimeout(t)
    }, [lastGroupResult, setGroupResult])

    // Kill confirm times out
    useEffect(() => {
        if (!killConfirm) return
        const t = setTimeout(() => setKillConfirm(false), 3000)
        return () => clearTimeout(t)
    }, [killConfirm])

    const droneList = Object.values(drones).sort((a, b) => a.id - b.id)
    const connected = droneList.filter(d => d.connected)
    const armed     = connected.filter(d => d.telemetry?.flight_mode?.is_armed)
    const flying    = connected.filter(d => d.telemetry?.flight_mode?.is_in_air)
    const battLevels = connected
        .map(d => d.telemetry?.battery?.remaining_percent)
        .filter((n): n is number => n != null)
    const minBatt = battLevels.length ? Math.min(...battLevels) : null

    // Commands target ONLY the ticked drones (matches Flight Controls routing)
    const targetIds = selectedIds
        .filter(id => drones[id]?.connected)
        .sort((a, b) => a - b)
    const allSelected = connected.length > 0 && selectedIds.length >= connected.length

    const sendGroup = (action: string, extra: Record<string, unknown> = {}) => {
        if (targetIds.length === 0) return
        getSocket().emit('swarm_group_action', { drone_ids: targetIds, action, ...extra })
    }

    const handleKill = () => {
        if (!killConfirm) {
            setKillConfirm(true)
            return
        }
        setKillConfirm(false)
        sendGroup('emergency_stop')
    }

    const handleConnect = () => {
        const nextId = droneList.length > 0
            ? Math.max(...droneList.map(d => d.id)) + 1
            : 1
        const name = form.name.trim() || `Drone ${nextId}`
        addDrone(nextId, name, selectedColor)
        getSocket().emit('connect_swarm_drone', {
            drone_id: nextId,
            port: parseInt(form.port) || 14541,
            name,
            color: selectedColor,
        })
        setShowAdd(false)
        setForm({ name: '', port: '14541' })
    }

    const handleRemove = (id: number, e: React.MouseEvent) => {
        e.stopPropagation()
        getSocket().emit('disconnect_swarm_drone', { drone_id: id })
        removeDrone(id)
        setExpandedIds(ids => ids.filter(i => i !== id))
    }

    const handleDisconnectAll = () => {
        for (const d of droneList) {
            getSocket().emit('disconnect_swarm_drone', { drone_id: d.id })
            removeDrone(d.id)
        }
        setExpandedIds([])
    }

    // Per-drone health flags surfaced as a row warning
    const healthIssue = (d: (typeof droneList)[number]): string | null => {
        const tel = d.telemetry
        if (!d.connected) return null
        const batt = tel?.battery?.remaining_percent
        if (batt != null && batt < 25) return `Low battery: ${batt.toFixed(0)}%`
        return null
    }

    const handleSelectDrone = (id: number) => {
        setActiveDrone(activeDroneId === id ? null : id)
    }

    return (
        <aside
            aria-label="Fleet"
            className={embedded
                ? 'flex flex-col overflow-hidden rounded-[10px] border'
                : 'w-56 shrink-0 flex flex-col border-l overflow-hidden'}
            style={embedded
                ? { background: 'hsl(var(--app-surface))', borderColor: 'hsl(var(--app-border))' }
                : { background: 'hsl(var(--app-sidebar))', borderColor: 'hsl(var(--app-border))' }}
        >
            {/* Header */}
            <div
                className="flex items-center justify-between px-3 py-2.5 shrink-0 border-b"
                style={{ borderColor: 'hsl(var(--app-border))' }}
            >
                <span
                    className="text-[13px] font-semibold"
                    style={{ color: 'hsl(var(--app-text-muted))' }}
                >
                    Fleet
                </span>
                <div className="flex items-center gap-1">
                    <button
                        onClick={() => setShowRelay(v => !v)}
                        title="Connect a client's own remote SITL swarm (sitl_relay/swarm_relay.py)"
                        className="h-8 w-8 flex items-center justify-center rounded-md hover:bg-app-surface-2 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-app-accent focus-visible:ring-offset-2 focus-visible:ring-offset-app-bg relative"
                    >
                        <Cable size={15} style={{ color: relayConnected ? 'var(--app-ok)' : 'hsl(var(--app-text-muted))' }} />
                        {relayConnected && (
                            <span
                                className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 rounded-full"
                                style={{ background: 'var(--app-ok)' }}
                            />
                        )}
                    </button>
                    <button
                        onClick={triggerScan}
                        disabled={scanStatus === 'scanning'}
                        title="Re-scan for drones"
                        className="h-8 w-8 flex items-center justify-center rounded-md hover:bg-app-surface-2 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-app-accent focus-visible:ring-offset-2 focus-visible:ring-offset-app-bg disabled:opacity-40"
                    >
                        <RefreshCw
                            size={15}
                            className={scanStatus === 'scanning' ? 'animate-spin' : ''}
                            style={{ color: 'hsl(var(--app-text-muted))' }}
                        />
                    </button>
                    <button
                        onClick={() => setShowAdd(v => !v)}
                        title="Add drone manually"
                        className="h-8 w-8 flex items-center justify-center rounded-md hover:bg-app-surface-2 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-app-accent focus-visible:ring-offset-2 focus-visible:ring-offset-app-bg"
                    >
                        <Plus size={15} style={{ color: 'hsl(var(--app-text-muted))' }} />
                    </button>
                    {droneList.length > 0 && (
                        <button
                            onClick={handleDisconnectAll}
                            title="Disconnect all drones"
                            className="h-8 w-8 flex items-center justify-center rounded-md hover:bg-app-surface-2 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-app-accent focus-visible:ring-offset-2 focus-visible:ring-offset-app-bg"
                        >
                            <Unplug size={15} style={{ color: 'var(--app-danger)' }} />
                        </button>
                    )}
                </div>
            </div>

            {/* Local swarm relay connect - only needed for a swarm running
                on someone else's machine; same-machine SITL testing never
                needs this open. */}
            {showRelay && (
                <div
                    className="p-3 border-b flex flex-col gap-2 shrink-0"
                    style={{ borderColor: 'hsl(var(--app-border))' }}
                >
                    <div className="flex items-center justify-between mb-0.5">
                        <span className="text-[13px] font-semibold" style={{ color: 'hsl(var(--app-text-muted))' }}>
                            REMOTE SWARM RELAY
                        </span>
                        <button onClick={() => setShowRelay(false)} aria-label="Close" title="Close" className="h-8 w-8 -mr-2 flex items-center justify-center rounded-md hover:bg-app-surface-2 outline-none focus-visible:ring-2 focus-visible:ring-app-accent">
                            <X size={14} style={{ color: 'hsl(var(--app-text-muted))' }} />
                        </button>
                    </div>
                    <p className="text-[12px] leading-relaxed" style={{ color: 'hsl(var(--app-text-muted))' }}>
                        {isDesktopApp()
                            ? 'For a swarm running on your own machine. The desktop app bridges it directly - nothing else to run.'
                            : <>For a swarm running on your own machine, not this one. Run{' '}
                                <code>sitl_relay/swarm_relay</code> there first.</>}
                    </p>
                    {!isDesktopApp() && (
                        <input
                            value={relayUrl}
                            onChange={e => { setRelayUrl(e.target.value); setSwarmRelayUrl(e.target.value) }}
                            disabled={relayConnected}
                            placeholder={DEFAULT_SWARM_RELAY_URL}
                            className="w-full text-[13px] px-2 py-1.5 rounded border bg-transparent outline-none focus-visible:border-app-accent focus-visible:ring-2 focus-visible:ring-app-accent transition-colors disabled:opacity-60"
                            style={{ borderColor: 'hsl(var(--app-border))', color: 'hsl(var(--app-text))' }}
                        />
                    )}
                    {relayError && (
                        <p className="text-[12px]" style={{ color: 'var(--app-danger)' }}>{relayError}</p>
                    )}
                    <button
                        onClick={relayConnected ? handleRelayDisconnect : handleRelayConnect}
                        disabled={relayBusy}
                        className="w-full text-[13px] py-1.5 rounded transition-colors disabled:opacity-50"
                        style={{
                            background: relayConnected ? 'transparent' : 'var(--app-accent)',
                            border: relayConnected ? '1px solid var(--app-danger)' : 'none',
                            color: relayConnected ? 'var(--app-danger)' : 'var(--app-accent-ink)',
                        }}
                    >
                        {relayBusy ? 'Connecting…' : relayConnected ? 'Disconnect relay' : 'Connect relay'}
                    </button>
                </div>
            )}

            {/* Fleet summary strip */}
            {droneList.length > 0 && (
                <div
                    className="flex items-center gap-2 px-3 py-1.5 text-[12px] border-b shrink-0"
                    style={{ borderColor: 'hsl(var(--app-border))', color: 'hsl(var(--app-text-muted))' }}
                >
                    <span style={{ color: connected.length ? 'var(--app-ok)' : undefined }}>
                        {connected.length}/{droneList.length} ONLINE
                    </span>
                    <span style={{ color: armed.length ? 'var(--app-warn)' : undefined }}>
                        {armed.length} ARMED
                    </span>
                    <span style={{ color: flying.length ? 'var(--app-accent)' : undefined }}>
                        {flying.length} AIR
                    </span>
                    {minBatt != null && (
                        <span
                            className="ml-auto"
                            style={{ color: minBatt < 25 ? 'var(--app-danger)' : undefined }}
                            title="Lowest battery in fleet"
                        >
                            ▼{minBatt.toFixed(0)}%
                        </span>
                    )}
                </div>
            )}

            {/* Scan status banner */}
            {scanStatus === 'scanning' && (
                <div
                    className="flex items-center gap-1.5 px-3 py-1.5 text-[12px] border-b shrink-0"
                    style={{ borderColor: 'hsl(var(--app-border))', color: 'var(--app-accent)' }}
                >
                    <ScanLine size={10} className="animate-pulse" />
                    Scanning for drones…
                </div>
            )}
            {scanStatus === 'done' && droneList.length === 0 && (
                <div
                    className="flex items-center gap-1.5 px-3 py-1.5 text-[12px] border-b shrink-0"
                    style={{ borderColor: 'hsl(var(--app-border))', color: 'hsl(var(--app-text-muted))' }}
                >
                    No SITL drones found
                </div>
            )}

            {/* Group command bar */}
            {connected.length > 0 && (
                <div
                    className="px-2 py-2 border-b shrink-0 flex flex-col gap-1.5"
                    style={{ borderColor: 'hsl(var(--app-border))' }}
                >
                    <div className="flex items-center justify-between px-1">
                        <button
                            onClick={() => setSelected(allSelected ? [] : connected.map(d => d.id))}
                            className="flex min-h-9 items-center gap-1.5 text-[12px] font-semibold hover:opacity-80 transition-opacity"
                            style={{ color: 'hsl(var(--app-text-muted))' }}
                        >
                            <span
                                className="w-3 h-3 rounded-sm border flex items-center justify-center"
                                style={{
                                    borderColor: 'hsl(var(--app-border))',
                                    background: allSelected ? 'var(--app-accent)' : 'transparent',
                                }}
                            >
                                {allSelected && <Check size={9} className="text-black" />}
                            </span>
                            {targetIds.length ? `${targetIds.length} selected` : 'Select all'}
                        </button>
                        <span className="text-[12px]" style={{ color: 'hsl(var(--app-text-muted))' }}>
                            Selected drones
                        </span>
                    </div>

                    {/* SET ALT: grounded drones arm + take off to this height,
                        flying drones re-position to it. Per-drone flight
                        commands live in Flight Controls for the active drone. */}
                    <div className="flex items-center gap-1">
                        <input
                            type="number"
                            min={2}
                            max={120}
                            value={groupAlt}
                            onChange={e => setGroupAlt(Math.max(1, Number(e.target.value) || 1))}
                            className="w-14 text-[12px] px-1.5 py-1 rounded border bg-transparent outline-none focus-visible:border-app-accent focus-visible:ring-2 focus-visible:ring-app-accent transition-colors"
                            style={{ borderColor: 'hsl(var(--app-border))', color: 'hsl(var(--app-text))' }}
                            title="Fleet altitude target (m)"
                        />
                        <span className="text-[12px]" style={{ color: 'hsl(var(--app-text-muted))' }}>m</span>
                        <button
                            onClick={() => sendGroup('set_altitude', { altitude: groupAlt })}
                            disabled={targetIds.length === 0}
                            className="flex-1 flex items-center justify-center gap-1.5 text-[13px] font-semibold min-h-10 rounded-[10px] border transition-colors hover:border-cyan-500 hover:text-cyan-400 disabled:opacity-40"
                            style={{ borderColor: 'hsl(var(--app-border))', color: 'hsl(var(--app-text-muted))' }}
                            title={`All targeted drones fly to ${groupAlt} m (grounded ones take off to it)`}
                        >
                            <MoveVertical size={10} />
                            Set altitude
                        </button>
                    </div>

                    {/* Start each ticked drone's own uploaded mission (arms
                        first if needed; finished missions rewind to WP 0) */}
                    <button
                        onClick={() => sendGroup('arm_and_start_mission')}
                        disabled={targetIds.length === 0}
                        className="flex items-center justify-center gap-1.5 text-[13px] font-semibold min-h-10 rounded-[10px] border transition-colors hover:border-green-500 hover:text-green-400 disabled:opacity-40"
                        style={{ borderColor: 'hsl(var(--app-border))', color: 'var(--app-ok)' }}
                        title="Arm + start the uploaded mission on every ticked drone"
                    >
                        <PlayCircle size={10} />
                        Start mission
                    </button>

                    <button
                        onClick={handleKill}
                        disabled={targetIds.length === 0}
                        className="flex items-center justify-center gap-1.5 text-[13px] font-semibold min-h-10 rounded-[10px] border transition-colors disabled:opacity-40"
                        style={{
                            borderColor: killConfirm ? 'var(--app-danger)' : 'hsl(var(--app-border))',
                            color: 'var(--app-danger)',
                            background: killConfirm ? 'var(--app-danger-soft)' : 'transparent',
                        }}
                    >
                        <Zap size={10} />
                        {killConfirm ? `Kill ${targetIds.length} drone${targetIds.length > 1 ? 's' : ''}? Tap again` : 'Kill'}
                    </button>

                    {lastGroupResult && (
                        <div
                            className="text-[12px] text-center py-0.5 rounded"
                            style={{
                                color: lastGroupResult.okCount === lastGroupResult.total ? 'var(--app-ok)' : 'var(--app-warn)',
                                background: lastGroupResult.okCount === lastGroupResult.total ? 'var(--app-ok-soft)' : 'var(--app-warn-soft)',
                            }}
                        >
                            {lastGroupResult.action.replace(/_/g, ' ').replace(/^./, c => c.toUpperCase())}: {lastGroupResult.okCount} of {lastGroupResult.total} done
                        </div>
                    )}

                    {/* Latest supervisor alert (full feed on the mission page) */}
                    {latestAlert && (
                        <div
                            className="flex items-center gap-1.5 text-[12px] px-1.5 py-1 rounded truncate"
                            title={latestAlert.msg}
                            style={{
                                color: latestAlert.severity === 'critical' ? 'var(--app-danger)'
                                    : latestAlert.severity === 'warn' ? 'var(--app-warn)' : 'var(--app-accent)',
                                background: latestAlert.severity === 'critical' ? 'var(--app-danger-soft)'
                                    : latestAlert.severity === 'warn' ? 'var(--app-warn-soft)' : 'var(--app-accent-soft)',
                            }}
                        >
                            <span
                                className={`w-1.5 h-1.5 rounded-full shrink-0 ${latestAlert.severity === 'critical' ? 'animate-pulse' : ''}`}
                                style={{ background: 'currentColor' }}
                            />
                            <span className="truncate">{latestAlert.msg}</span>
                        </div>
                    )}
                </div>
            )}

            {/* Manual add-drone form */}
            {showAdd && (
                <div
                    className="p-3 border-b flex flex-col gap-2 shrink-0"
                    style={{ borderColor: 'hsl(var(--app-border))' }}
                >
                    <div className="flex items-center justify-between mb-0.5">
                        <span className="text-[13px] font-semibold" style={{ color: 'hsl(var(--app-text-muted))' }}>
                            Add by port
                        </span>
                        <button onClick={() => setShowAdd(false)}>
                            <X size={14} style={{ color: 'hsl(var(--app-text-muted))' }} />
                        </button>
                    </div>
                    <input
                        value={form.name}
                        onChange={e => setForm(f => ({ ...f, name: e.target.value }))}
                        placeholder="Name (e.g. Drone 2)"
                        className="w-full text-[13px] px-2 py-1.5 rounded border bg-transparent outline-none focus-visible:border-app-accent focus-visible:ring-2 focus-visible:ring-app-accent transition-colors"
                        style={{ borderColor: 'hsl(var(--app-border))', color: 'hsl(var(--app-text))' }}
                    />
                    <input
                        value={form.port}
                        onChange={e => setForm(f => ({ ...f, port: e.target.value }))}
                        placeholder="UDP port (e.g. 14541)"
                        className="w-full text-[13px] px-2 py-1.5 rounded border bg-transparent outline-none focus-visible:border-app-accent focus-visible:ring-2 focus-visible:ring-app-accent transition-colors"
                        style={{ borderColor: 'hsl(var(--app-border))', color: 'hsl(var(--app-text))' }}
                    />
                    <div className="flex items-center gap-2">
                        <span className="text-[12px]" style={{ color: 'hsl(var(--app-text-muted))' }}>Color</span>
                        <div className="flex gap-1.5 flex-wrap">
                            {FLEET_COLORS.slice(0, 10).map(c => (
                                <button
                                    key={c}
                                    onClick={() => setSelectedColor(c)}
                                    className="w-4 h-4 rounded-full transition-all"
                                    style={{
                                        background: c,
                                        outline: selectedColor === c ? `2px solid white` : 'none',
                                        outlineOffset: 1,
                                    }}
                                />
                            ))}
                        </div>
                    </div>
                    <button
                        onClick={handleConnect}
                        className="w-full text-[13px] py-1.5 rounded bg-app-accent text-[var(--app-accent-ink)] hover:brightness-110 font-bold transition-colors"
                    >
                        Connect
                    </button>
                </div>
            )}

            {/* Active drone label */}
            {activeDroneId !== null && drones[activeDroneId] && (
                <div
                    className="flex items-center justify-between px-3 py-1.5 text-[12px] shrink-0 border-b"
                    style={{ borderColor: 'hsl(var(--app-border))' }}
                >
                    <span style={{ color: 'hsl(var(--app-text-muted))' }}>Controlling</span>
                    <span
                        className="rounded px-1.5 py-0.5 font-bold"
                        style={{
                            background: drones[activeDroneId].color + '22',
                            color: drones[activeDroneId].color,
                        }}
                    >
                        {drones[activeDroneId].name}
                    </span>
                </div>
            )}

            {/* Drone list */}
            <div className={embedded ? 'py-2' : 'flex-1 overflow-y-auto py-2 min-h-0'}>
                {droneList.length === 0 && scanStatus === 'idle' && (
                    <div className="flex flex-col items-center gap-3 px-4 py-6 text-center">
                        <p className="text-[13px] text-app-text-muted">No drones in the list yet</p>
                        <button onClick={triggerScan}
                            title="Connects to every drone that answers"
                            className="inline-flex h-11 items-center gap-2 rounded-[10px] bg-app-accent px-5 text-[14px] font-bold text-app-accent-ink transition-[filter] hover:brightness-105 outline-none focus-visible:ring-2 focus-visible:ring-app-accent focus-visible:ring-offset-2 focus-visible:ring-offset-app-bg">
                            <ScanLine size={16} /> Find drones
                        </button>
                    </div>
                )}

                {droneList.map(drone => {
                    const isActive   = drone.id === activeDroneId
                    const isExpanded = expandedIds.includes(drone.id)
                    const isSelected = selectedIds.includes(drone.id)
                    const tel        = drone.telemetry
                    const droneArmed = tel?.flight_mode?.is_armed ?? false
                    const warning    = healthIssue(drone)

                    return (
                        <div
                            key={drone.id}
                            className="mx-2 mb-1.5 rounded-lg overflow-hidden cursor-pointer transition-all"
                            style={{
                                border: `${isActive ? 2 : 1}px solid ${isActive ? drone.color : 'hsl(var(--app-border))'}`,
                                boxShadow: isActive ? `0 0 0 1px ${drone.color}30` : 'none',
                            }}
                            onClick={() => handleSelectDrone(drone.id)}
                        >
                            {/* Collapsed header row */}
                            <div className="flex items-center gap-1.5 px-2 py-1.5">
                                <button
                                    className="shrink-0 w-3.5 h-3.5 rounded-sm border flex items-center justify-center transition-colors"
                                    style={{
                                        borderColor: isSelected ? drone.color : 'hsl(var(--app-border))',
                                        background: isSelected ? drone.color : 'transparent',
                                    }}
                                    title="Include in group commands"
                                    onClick={e => { e.stopPropagation(); toggleSelected(drone.id) }}
                                >
                                    {isSelected && <Check size={9} className="text-black" />}
                                </button>
                                <div
                                    className="w-2 h-2 rounded-full shrink-0 transition-colors"
                                    style={{ background: drone.connected ? drone.color : 'hsl(var(--app-text-subtle))' }}
                                />
                                <span
                                    className="text-[13px] font-medium flex-1 truncate"
                                    style={{ color: 'hsl(var(--app-text))' }}
                                >
                                    {drone.name}
                                </span>
                                {warning && (
                                    <span className="shrink-0" title={warning}>
                                        <AlertTriangle size={13} className="text-app-danger" />
                                    </span>
                                )}
                                {droneArmed && (
                                    <span
                                        className="text-[12px] font-bold px-1 rounded shrink-0"
                                        style={{ background: 'var(--app-warn-soft)', color: 'var(--app-warn)' }}
                                    >
                                        ARM
                                    </span>
                                )}
                                {isActive && (
                                    <span
                                        className="text-[12px] font-bold px-1 rounded shrink-0"
                                        style={{ background: drone.color + '30', color: drone.color }}
                                    >
                                        CTRL
                                    </span>
                                )}
                                <button
                                    className="shrink-0 opacity-40 hover:opacity-80 transition-opacity"
                                    onClick={e => {
                                        e.stopPropagation()
                                        setExpandedIds(ids => isExpanded
                                            ? ids.filter(i => i !== drone.id)
                                            : [...ids, drone.id])
                                    }}
                                >
                                    {isExpanded
                                        ? <ChevronDown size={11} />
                                        : <ChevronRight size={11} />}
                                </button>
                            </div>

                            {/* Quick-status line */}
                            {tel && (
                                <div
                                    className="flex gap-2 px-2 pb-1.5 text-[12px]"
                                    style={{ color: 'hsl(var(--app-text-muted))' }}
                                >
                                    <span>{tel.flight_mode?.mode ?? '-'}</span>
                                    <span>
                                        {tel.battery?.remaining_percent != null
                                            ? `${tel.battery.remaining_percent.toFixed(0)}%`
                                            : '-'}
                                    </span>
                                    <span>
                                        {tel.position?.relative_altitude_m != null
                                            ? `↑${tel.position.relative_altitude_m.toFixed(0)}m`
                                            : '-'}
                                    </span>
                                </div>
                            )}

                            {!tel && !drone.connected && (
                                <div
                                    className="flex items-center gap-1.5 px-2 pb-1.5 text-[12px]"
                                    style={{ color: 'hsl(var(--app-text-muted))' }}
                                >
                                    <Wifi size={9} />
                                    <span>Connecting…</span>
                                </div>
                            )}

                            {/* Expanded detail card */}
                            {isExpanded && (
                                <div
                                    className="border-t px-2.5 py-2 flex flex-col gap-1"
                                    style={{ borderColor: 'hsl(var(--app-border))' }}
                                >
                                    {([
                                        ['Mode',    tel?.flight_mode?.mode ?? '-'],
                                        ['Battery', tel?.battery
                                            ? `${tel.battery.remaining_percent.toFixed(0)}%, ${tel.battery.voltage_v.toFixed(1)} V`
                                            : '-'],
                                        ['Alt',     tel?.position
                                            ? `${tel.position.relative_altitude_m.toFixed(1)} m AGL`
                                            : '-'],
                                        ['Speed',   tel?.groundspeed_m_s != null
                                            ? `${tel.groundspeed_m_s.toFixed(1)} m/s`
                                            : '-'],
                                        ['GPS',     tel?.gps
                                            ? `${tel.gps.fix_type === 3 ? '3D fix' : tel.gps.fix_type === 2 ? '2D fix' : 'No fix'}, ${tel.gps.satellites_visible} satellites`
                                            : '-'],
                                        ['Port',    `UDP ${portForDrone(drone.id)}`],
                                    ] as [string, string][]).map(([label, value]) => (
                                        <div key={label} className="flex justify-between text-[12px]">
                                            <span style={{ color: 'hsl(var(--app-text-muted))' }}>{label}</span>
                                            <span style={{ color: 'hsl(var(--app-text))' }}>{value}</span>
                                        </div>
                                    ))}
                                    <div className="flex gap-1 mt-1">
                                        <button
                                            onClick={e => { e.stopPropagation(); handleSelectDrone(drone.id) }}
                                            className="flex-1 text-[12px] py-0.5 rounded transition-colors"
                                            style={{
                                                background: isActive ? drone.color + '22' : 'transparent',
                                                color: isActive ? drone.color : 'hsl(var(--app-text-muted))',
                                                border: `1px solid ${isActive ? drone.color + '40' : 'hsl(var(--app-border))'}`,
                                            }}
                                        >
                                            {isActive ? 'Deselect' : 'Select'}
                                        </button>
                                        <button
                                            onClick={e => handleRemove(drone.id, e)}
                                            className="text-[12px] text-app-danger hover:bg-app-danger-soft font-bold px-2 py-0.5 rounded transition-colors"
                                            style={{ border: '1px solid hsl(var(--app-border))' }}
                                        >
                                            Remove
                                        </button>
                                    </div>
                                </div>
                            )}
                        </div>
                    )
                })}
            </div>

            {/* Footer hint */}
            <div
                className="px-3 py-2 shrink-0 border-t text-[12px] text-center"
                style={{ borderColor: 'hsl(var(--app-border))', color: 'hsl(var(--app-text-muted))' }}
            >
                Click a drone to control it. Tick drones to command them as a group.
            </div>
        </aside>
    )
}
