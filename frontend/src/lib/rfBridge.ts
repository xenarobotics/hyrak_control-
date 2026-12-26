// Configurable ports for the "Custom RF air unit (wfb-ng)" telemetry
// preset - see backend/app/telemetry/rf_bridge.py. Defaults match
// communication/start-gs.sh's fixed ports (video 5600 lives in
// videoSource.ts, alongside the other video-source settings); editable
// here in case a ground-station config uses different ports.

import { IS_EDGE } from '@/lib/edge'

const DOWNLINK_KEY = 'hyrak-rf-downlink-port'
const UPLINK_KEY = 'hyrak-rf-uplink-port'
const UPLINK_HOST_KEY = 'hyrak-rf-uplink-host'

// On the handheld (edge build) the radio is on the unit itself: its app owns
// 14550 and copies the downlink to 14670 for the backend, and wfb_tx listens
// on the unit's own 127.0.0.1:14551.
const UNIT_APP_PORT = 14550
export const EDGE_RF_DOWNLINK_PORT = 14670
export const DEFAULT_RF_DOWNLINK_PORT = IS_EDGE ? EDGE_RF_DOWNLINK_PORT : 14550
export const DEFAULT_RF_UPLINK_PORT = 14551
// The ground decoder's address on the local network.
//
// NOT loopback. Loopback was right only while the RTL dongle was plugged into
// the same PC as the backend and wfb_tx was a process on this machine. The
// decoder now runs on its own board (Luckfox over Ethernet), so the uplink has
// to leave this host.
//
// Why the wrong value here is worse than a missing one: downlink and uplink
// are not symmetric. The downlink is a UDP send TO us and the bridge binds
// 0.0.0.0, so it keeps working from anywhere with no configuration at all. The
// uplink is a send FROM us to a fixed listener. Point it at 127.0.0.1 with an
// off-box decoder and telemetry reads perfectly while every command, mission
// upload and parameter write is dropped into local loopback - a ground station
// that looks connected and cannot fly the aircraft.
// The one place loopback IS right: the handheld, where wfb_tx runs on the
// same unit as the backend.
export const EDGE_RF_UPLINK_HOST = '127.0.0.1'
const CLOUD_RF_UPLINK_HOST = '192.168.50.12'
export const DEFAULT_RF_UPLINK_HOST = IS_EDGE ? EDGE_RF_UPLINK_HOST : CLOUD_RF_UPLINK_HOST
// TX HOST = "auto": reply to whoever the downlink comes from, exactly as
// QGroundControl does. Right for any ground station that is ONE process
// sending and receiving on one socket (PX4 SITL, mavlink-router, a SIYI
// unit). Wrong for wfb-ng, where wfb_rx sends from an ephemeral port and the
// uplink must go to wfb_tx - keep the host there.
export const RF_UPLINK_AUTO = 'auto'
export function isRfUplinkAuto(host: string): boolean {
    return host.trim().toLowerCase() === RF_UPLINK_AUTO
}

function getPort(key: string, fallback: number): number {
    if (typeof window === 'undefined') return fallback
    try {
        const v = Number(localStorage.getItem(key))
        return v > 0 && v < 65536 ? v : fallback
    } catch {
        return fallback
    }
}

export function getRfDownlinkPort(): number {
    const port = getPort(DOWNLINK_KEY, DEFAULT_RF_DOWNLINK_PORT)
    // A 14550 saved before this default existed can never bind on the unit.
    return IS_EDGE && port === UNIT_APP_PORT ? DEFAULT_RF_DOWNLINK_PORT : port
}
export function setRfDownlinkPort(port: number): void {
    if (typeof window !== 'undefined') localStorage.setItem(DOWNLINK_KEY, String(port))
}
export function getRfUplinkPort(): number {
    return getPort(UPLINK_KEY, DEFAULT_RF_UPLINK_PORT)
}
export function setRfUplinkPort(port: number): void {
    if (typeof window !== 'undefined') localStorage.setItem(UPLINK_KEY, String(port))
}

/** Host running the uplink listener (wfb_tx / the ground decoder). */
export function getRfUplinkHost(): string {
    if (typeof window === 'undefined') return DEFAULT_RF_UPLINK_HOST
    try {
        const host = localStorage.getItem(UPLINK_HOST_KEY)?.trim() || DEFAULT_RF_UPLINK_HOST
        // The decoder board's address, saved before the unit had its own
        // default: on the unit wfb_tx is local, so it would lose every command.
        return IS_EDGE && host === CLOUD_RF_UPLINK_HOST ? DEFAULT_RF_UPLINK_HOST : host
    } catch {
        return DEFAULT_RF_UPLINK_HOST
    }
}
export function setRfUplinkHost(host: string): void {
    if (typeof window !== 'undefined') {
        localStorage.setItem(UPLINK_HOST_KEY, host.trim() || DEFAULT_RF_UPLINK_HOST)
    }
}

// Optional verbatim copy of the MAVLink DOWNLINK to another local UDP port.
//
// Only one process can receive a unicast UDP port, so HYRAK binding 14550
// takes it away from anything else pointed there - QGroundControl being the
// case that came up (to load the full parameter set and upload missions).
// Set this and point QGC at the fan-out port instead: HYRAK keeps the real
// link, QGC gets its own copy of the same downlink.
//
// Read-only for QGC by design. The fan-out carries downlink only - the uplink
// stays exclusively HYRAK's, because two ground stations commanding one
// aircraft is a genuinely bad idea. QGC will show telemetry, parameters and the
// mission it downloads, but its writes do not reach the aircraft through here.
const FANOUT_KEY = 'hyrak-rf-fanout-port'
export const DEFAULT_RF_FANOUT_PORT = 0   // 0 = off

export function getRfFanoutPort(): number {
    return getPort(FANOUT_KEY, DEFAULT_RF_FANOUT_PORT)
}
export function setRfFanoutPort(port: number): void {
    if (typeof window !== 'undefined') localStorage.setItem(FANOUT_KEY, String(port))
}
