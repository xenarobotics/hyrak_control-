'use client'

// Click-to-go on the Fly map ("Go here"). A click while the drone is flying
// drops a target; a small card asks for the altitude and sends one
// reposition (goto_custom_rtl, MAV_CMD_DO_REPOSITION) when the pilot presses
// Go. Nothing moves on the click itself: a stray click while flying must
// never become a command. Rendered inside MissionMap's MapContainer, only on
// the Fly tab's main map.
//
// Off in Swarm mode: goto_custom_rtl sends ONE shared point to every ticked
// drone, which would fly them all to the same spot.

import { useEffect, useState } from 'react'
import { CircleMarker, Polyline, Popup, useMapEvents } from 'react-leaflet'
import { Navigation, X } from 'lucide-react'
import { useDroneStore } from '@/store/drone'
import { useSwarmStore } from '@/store/swarm'
import { useDrone } from '@/hooks/useDrone'
import { useLiveScope } from '@/hooks/useLiveScope'

const ALT_MIN = 2
const ALT_MAX = 120

function distanceM(a: [number, number], b: [number, number]): number {
    const R = 6371000
    const toRad = (d: number) => d * Math.PI / 180
    const dLat = toRad(b[0] - a[0])
    const dLng = toRad(b[1] - a[1])
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLng / 2) ** 2
    return 2 * R * Math.asin(Math.sqrt(h))
}

function fmtDist(m: number): string {
    return m >= 1000 ? `${(m / 1000).toFixed(2)} km` : `${Math.round(m)} m`
}

/** The theme's accent as a concrete colour: Leaflet writes path colours as
 *  SVG attributes, where a CSS custom property is not resolved. */
function useAccent(): string {
    const read = () => getComputedStyle(document.documentElement).getPropertyValue('--app-accent').trim() || '#E8561A'
    const [c, setC] = useState(read)
    useEffect(() => {
        const mo = new MutationObserver(() => setC(read()))
        mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme', 'style'] })
        return () => mo.disconnect()
    }, [])
    return c
}

export function GoHereLayer() {
    const accent = useAccent()
    const telemetry = useDroneStore(s => s.telemetry)
    const linked = useDroneStore(s => s.telemetryStatus === 'connected')
    const result = useDroneStore(s => s.lastActionResult)
    const pending = useDroneStore(s => s.pendingAction?.action === 'goto_custom_rtl')
    const swarm = useSwarmStore(s => s.enabled)
    const { viewOnly } = useLiveScope()
    const { sendAction } = useDrone()

    const [target, setTarget] = useState<[number, number] | null>(null)
    const [alt, setAlt] = useState('')
    const [sent, setSent] = useState(false)

    const inAir = !!telemetry?.flight_mode.is_in_air
    const pos = telemetry?.position
    const here: [number, number] | null = pos && (pos.latitude_deg || pos.longitude_deg)
        ? [pos.latitude_deg, pos.longitude_deg] : null
    const curAlt = pos?.relative_altitude_m ?? 0

    useMapEvents({
        click(e) {
            if (!linked || swarm || viewOnly) return
            setTarget([e.latlng.lat, e.latlng.lng])
            setAlt(String(Math.max(ALT_MIN, Math.round(curAlt))))
            setSent(false)
        },
    })

    // Escape closes the card.
    useEffect(() => {
        if (!target) return
        const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setTarget(null) }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
    }, [target])

    const altNum = Number(alt)
    const altOk = Number.isFinite(altNum) && altNum >= ALT_MIN && altNum <= ALT_MAX
    const why = !linked ? 'Connect a drone first'
        : !inAir ? 'Take off first'
            : !here ? 'Waiting for a GPS position'
                : !altOk ? `Altitude must be ${ALT_MIN} to ${ALT_MAX} m`
                    : null
    const dist = here && target ? distanceM(here, target) : null
    const refused = sent && !pending && result?.action === 'goto_custom_rtl' && !result.ok

    // Hide the marker once the drone is about there.
    if (!target || (sent && !pending && dist != null && dist < 3)) return null

    const go = () => {
        if (why) return
        sendAction('goto_custom_rtl', { lat: target[0], lng: target[1], altitude: altNum })
        setSent(true)
    }

    return (
        <>
            {here && (
                <Polyline positions={[here, target]} interactive={false}
                    pathOptions={{ color: accent, weight: 2.5, dashArray: '6 6', opacity: 0.9 }} />
            )}
            <CircleMarker center={target} radius={7} interactive={false}
                pathOptions={{ color: accent, weight: 3, fillColor: accent, fillOpacity: 0.35 }} />
            <Popup position={target} closeButton={false} autoClose={false} closeOnClick={false} offset={[0, -6]}
                // Clear of the view switches above the map and its buttons.
                autoPanPaddingTopLeft={[12, 60]} autoPanPaddingBottomRight={[64, 24]}
                eventHandlers={{ remove: () => setTarget(null) }}>
                <div className="flex flex-col gap-2 min-w-[190px] text-[13px]" onClick={e => e.stopPropagation()}>
                    <div className="flex items-center justify-between gap-2">
                        <span className="font-bold text-[14px]">Go here</span>
                        <button type="button" aria-label="Cancel" onClick={() => setTarget(null)}
                            className="w-7 h-7 inline-flex items-center justify-center rounded-md hover:bg-black/10">
                            <X size={14} />
                        </button>
                    </div>
                    {dist != null && <span>{fmtDist(dist)} from the drone</span>}
                    <label className="flex items-center gap-2">
                        <span>Altitude</span>
                        <input type="number" inputMode="numeric" min={ALT_MIN} max={ALT_MAX} value={alt}
                            onChange={e => setAlt(e.target.value)}
                            onKeyDown={e => { if (e.key === 'Enter') go() }}
                            className="w-16 h-8 px-2 rounded-md border border-black/20 bg-transparent tabular-nums" />
                        <span>m</span>
                    </label>
                    {sent && !refused && <span>{pending ? 'Sending...' : 'On the way. Hold or Return stop it.'}</span>}
                    {refused && <span className="font-semibold" style={{ color: 'var(--app-danger)' }}>
                        Refused{result?.msg ? `: ${result.msg}` : '.'}
                    </span>}
                    <button type="button" onClick={go} disabled={!!why || pending} title={why ?? 'Fly to this point'}
                        className="hy-pill justify-center" data-tone="warn">
                        <Navigation size={14} /> {why ?? (sent ? 'Go again' : 'Go')}
                    </button>
                </div>
            </Popup>
        </>
    )
}
