// Obstacle-avoidance API client. Detection (enable) and control (arm) are
// separate calls on purpose - the trust ladder runs detection advisory-only
// before it ever commands the aircraft.
import { apiFetch } from '@/lib/api'
import { getServerUrl } from '@/lib/server-url'
import { liveAuthHeaders } from '@/lib/auth'

const AUTH = liveAuthHeaders({ 'Content-Type': 'application/json' })
const api = (p: string) => `${getServerUrl()}/api/avoidance${p}`

export interface AvoidanceParams {
    reaction_distance_m: number
    clearance_m: number
    forward_cone_deg: number
    min_confidence: number
    speed_cap_m_s: number
    hold_to_return_s: number
    allow_reroute?: number
    allow_return?: number
    // Redesign (docs/avoidance/ARCHITECTURE_REVIEW.md section 5)
    local_planner?: number          // 1 = grid + Offboard local planner, 0 = legacy mission upload
    local_clearance_m?: number
    ttc_engage_s?: number
    mono_min_alt_m?: number
    mono_speed_cap_m_s?: number
    range_min_alt_m?: number
    use_range_sensor?: number       // 0 = ignore range scans, sense with the video stream
    env_mode?: number               // 0 auto, 1 outdoor, 2 indoor
    mono_bench?: number             // 1 = bench test of the camera path (fixed webcam)
    bench_cam_height_m?: number
}

export interface SensorInfo {
    kind: 'monocular' | 'depth' | 'tof' | 'rangefinder' | 'lidar'
    mount: string
    max_range_m: number
    fov_deg: number
    enabled: boolean
    confidence: number
    status: 'ok' | 'no_data'
}

export interface AvoidanceStatus {
    drone_id: string
    enabled: boolean
    armed: boolean
    state: 'nominal' | 'holding' | 'rerouted' | 'climbing' | 'avoiding' | 'returning' | 'disabled'
    reason: string
    params: AvoidanceParams
    sensors: SensorInfo[]
    obstacle_count?: number
    recommended_speed_m_s?: number
    committed_path?: boolean
    obstacle_distance_cm: number[]
    sensor_mode?: 'range' | 'mono' | 'none'
    env?: 'indoor' | 'outdoor'             // environment profile in force
    env_mode?: number                      // 0 auto, 1 outdoor, 2 indoor
    env_reason?: string
    pose_source?: 'gps' | 'local' | null   // where avoidance's position comes from
    pose_age_s?: number | null
    sensor_stale?: boolean
    last_cmd?: { action: string; ok: boolean; note: string; age_s: number } | null
    // Set by useAvoidanceLive, not the backend: the status poll has failed
    // for a while and everything above is old.
    stale?: boolean
    stale_s?: number
    following?: boolean        // a tracker / follow mode is commanding through the guard
    guarding?: boolean         // the follow guard is bending / holding that command now
    pose_rate_hz?: number
    planner?: { reason: string; speed_m_s: number; free_m: number | null; ttc_s: number | null; heading_deg: number | null } | null
    /** The waypoint avoidance is steering toward, [lat, lng], while rerouting. */
    goal?: [number, number] | null
    /** suggested: a camera on this computer is feeding the drone and bench is off. */
    bench?: { active: boolean; suggested: boolean } | null
    mono_calibration?: { scale: number | null; fits: number; rejected: number; error_pct_p50: number | null; error_pct_p90: number | null } | null
}

export interface AvoidanceEvent {
    id: number
    drone_id: string
    t: string | null
    action: 'clear' | 'hold' | 'reroute' | 'return'
    state: string
    reason: string
    armed: boolean
    obstacle: { lat: number; lng: number; radius_m: number } | null
    fused_distance_m: number | null
}

/** `detail` is a sentence, or an object with one (423 during a takeover). */
async function failure(r: Response): Promise<Error> {
    const d = (await r.json().catch(() => null))?.detail
    const text = typeof d === 'string' ? d : d?.msg ?? d?.message
    return new Error(text ? String(text).replace(/\.$/, '') : `The server refused (${r.status})`)
}

// Throws on an error answer, like getStatus: a 403 body ({detail}) handed
// back as data crashed the Command map for customers (avoidance is staff-only
// in phase 2a, docs/ACCESS_MODEL.md 8a).
async function j<T>(r: Response): Promise<T> {
    if (!r.ok) throw await failure(r)
    return r.json() as Promise<T>
}

export async function getStatus(droneId: string): Promise<AvoidanceStatus> {
    // Throws on an error answer: callers keep their last good status rather
    // than render an error body as one (the Fly-tab crash of 2026-10-14).
    const r = await apiFetch(api(`/${droneId}/status`))
    if (!r.ok) throw new Error(`avoidance status HTTP ${r.status}`)
    return r.json()
}

export async function setEnabled(droneId: string, enabled: boolean,
                                 params?: Partial<AvoidanceParams>): Promise<AvoidanceStatus> {
    const r = await apiFetch(api(`/${droneId}/enable`), {
        method: 'POST', headers: AUTH,
        body: JSON.stringify({ enabled, params }),
    })
    if (!r.ok) throw await failure(r)
    return r.json()
}

// Tuning only: never re-sends `enabled` from a possibly stale snapshot (a
// Detection switched off a second ago would have come back on).
export async function setParams(droneId: string, params: Partial<AvoidanceParams>): Promise<AvoidanceStatus> {
    const r = await apiFetch(api(`/${droneId}/enable`), {
        method: 'POST', headers: AUTH, body: JSON.stringify({ params }),
    })
    if (!r.ok) throw await failure(r)
    return r.json()
}

export async function setArmed(droneId: string, armed: boolean): Promise<AvoidanceStatus> {
    return j(await apiFetch(api(`/${droneId}/arm`), {
        method: 'POST', headers: AUTH, body: JSON.stringify({ armed }),
    }))
}

export async function getSensors(droneId: string): Promise<SensorInfo[]> {
    const d = await j<{ sensors: SensorInfo[] }>(await apiFetch(api(`/${droneId}/sensors`)))
    return d.sensors
}

export async function setSensors(droneId: string,
                                 sensors: Partial<SensorInfo>[]): Promise<SensorInfo[]> {
    const d = await j<{ sensors: SensorInfo[] }>(await apiFetch(api(`/${droneId}/sensors`), {
        method: 'POST', headers: AUTH, body: JSON.stringify({ sensors }),
    }))
    return d.sensors
}

export async function getEvents(droneId: string, limit = 50): Promise<AvoidanceEvent[]> {
    const d = await j<{ events: AvoidanceEvent[] }>(
        await apiFetch(api(`/${droneId}/events?limit=${limit}`)))
    return d.events
}

// --- obstacle / hazard-map overlay data ---
export interface LiveObstacle {
    dn_m?: number                 // metres north / east of the aircraft (local frame)
    de_m?: number
    lat: number; lng: number; radius_m: number; top_m: number
    speed_mps: number; is_static: boolean; hits: number
}
export interface KnownHazard {
    id: string; lat: number; lng: number; radius_m: number
    top_m: number; confidence: number; hits: number; source: string
    last_seen: string | null
}

export interface LatLng { lat: number; lng: number }

// The drone's LIVE obstacle map (what it's sensing/planning around now).
export async function getObstacles(droneId: string): Promise<LiveObstacle[]> {
    const d = await j<{ obstacles: LiveObstacle[] }>(await apiFetch(api(`/${droneId}/obstacles`)))
    return d.obstacles
}

// Live obstacles PLUS the active reroute path and the mission goal, so the
// Mission map can show the planned route, the destination, and the plan
// updating in real time.
export async function getObstaclesAndPath(
    droneId: string): Promise<{ obstacles: LiveObstacle[]; reroutePath: LatLng[] | null; goal: LatLng | null }> {
    const d = await j<{ obstacles: LiveObstacle[]; reroute_path: LatLng[] | null; goal: LatLng | null }>(
        await apiFetch(api(`/${droneId}/obstacles`)))
    return { obstacles: d.obstacles, reroutePath: d.reroute_path ?? null, goal: d.goal ?? null }
}

// The persistent SHARED hazard map (known static obstacles across all flights).
export async function getHazards(): Promise<KnownHazard[]> {
    const d = await j<{ hazards: KnownHazard[] }>(await apiFetch(api('/hazards')))
    return d.hazards
}

export async function addHazard(lat: number, lng: number, radius_m = 5,
                                top_m = 0): Promise<void> {
    await apiFetch(api('/hazards'), {
        method: 'POST', headers: AUTH,
        body: JSON.stringify({ lat, lng, radius_m, top_m }),
    })
}

export async function clearHazards(): Promise<number> {
    const d = await j<{ removed: number }>(await apiFetch(api('/hazards/clear'), {
        method: 'POST', headers: AUTH,
    }))
    return d.removed
}

// The nearest obstacle straight ahead (sectors around 0 deg), in metres, or
// null if the forward arc is clear. obstacle_distance_cm is the 72-sector
// MAVLink-shaped array (65535 = no reading).
export function nearestAheadM(cm: number[], coneDeg = 30): number | null {
    if (!cm || cm.length !== 72) return null
    const sectors = Math.round(coneDeg / 5)
    let best: number | null = null
    // sector 0 = [0, 5) deg clockwise of the nose, so +-N sectors is
    // symmetric only as -N .. N-1
    for (let k = -sectors; k < sectors; k++) {
        const idx = (k + 72) % 72
        const v = cm[idx]
        if (v > 0 && v < 65535) {
            const m = v / 100
            if (best === null || m < best) best = m
        }
    }
    return best
}

// Person-ruler depth calibration (backend app/avoidance/sensing/person_ruler.py).
export interface PersonCalibration {
    state: 'idle' | 'collecting' | 'done' | 'failed'
    reason?: string
    samples?: number
    scale?: number
    height_m?: number
    profiles?: Record<string, { scale: number; spread: number; height_m: number; at: string }>
}

export async function startPersonCalibration(droneId: string, heightM: number): Promise<PersonCalibration> {
    const r = await apiFetch(api(`/${droneId}/calibrate_person`), {
        method: 'POST', headers: AUTH, body: JSON.stringify({ height_m: heightM }),
    })
    if (!r.ok) throw await failure(r)
    return r.json()
}

export async function cancelPersonCalibration(droneId: string): Promise<void> {
    await apiFetch(api(`/${droneId}/calibrate_person`), {
        method: 'POST', headers: AUTH, body: JSON.stringify({ cancel: true }),
    })
}

export async function getPersonCalibration(droneId: string): Promise<PersonCalibration> {
    return j(await apiFetch(api(`/${droneId}/calibrate_person`)))
}
