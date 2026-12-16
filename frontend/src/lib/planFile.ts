// Reading and writing mission plans. The one gate every plan passes before it
// reaches the planner: a file, a saved mission, the drone's own mission and
// the copy kept in the browser. A bad number must never get in, because the
// plan is kept across reloads and a map given no latitude takes the page down.
//
// Files are QGroundControl .plan files. What its format has no field for goes
// under a `hyrak` key, which QGroundControl ignores. Speed follows the server's
// upload (MAVSDK): a waypoint's speed applies from that waypoint on, so it is
// written as a speed change after it.

import {
    MAP_LAYERS, MAV_FRAME_GLOBAL_RELATIVE_ALT, MAV_FRAME_GLOBAL_TERRAIN_ALT,
} from '@/types/mission'
import type { MapLayer, ReturnPoint, Waypoint, WaypointType } from '@/types/mission'
import type { WaypointAction } from '@/lib/attachments'

type Range = readonly [number, number]
type Obj = Record<string, unknown>

/** The server's limits (backend planner clean_waypoints). It flies nothing
 *  slower than 0.5 m/s. */
export const WP_LIMITS = {
    lat: [-90, 90], lng: [-180, 180], altitude: [-100, 1000], speed: [0.5, 50],
    holdTime: [0, 3600], yaw: [0, 360], turnRadius: [0, 500],
} as const satisfies Record<string, Range>

const MAX_FILE_WAYPOINTS = 2000
const TYPES: WaypointType[] = ['takeoff', 'waypoint', 'loiter', 'land', 'rtl']

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)

function fail(msg: string): never { throw new Error(msg) }

/** A number inside its limits, or an error that names the waypoint. Nothing
 *  there (undefined, null) gives the fallback when there is one. */
function read(raw: unknown, who: string, what: string, [lo, hi]: Range, unit = '', fallback?: number): number {
    if (raw === undefined || raw === null) return fallback ?? fail(`${who} has no ${what}.`)
    if (typeof raw !== 'number' || !Number.isFinite(raw)) fail(`${who}: the ${what} is not a number.`)
    if (raw < lo || raw > hi) fail(`${who}: the ${what} is ${raw}${unit}. It must be between ${lo} and ${hi}${unit}.`)
    return raw
}

function readPoint(raw: unknown, who: string): ReturnPoint {
    if (!isObj(raw)) fail(`${who} cannot be read.`)
    return {
        lat: read(raw.lat, who, 'latitude', WP_LIMITS.lat),
        lng: read(raw.lng, who, 'longitude', WP_LIMITS.lng),
        altitude: read(raw.altitude, who, 'altitude', WP_LIMITS.altitude, ' m'),
    }
}

function readActions(raw: unknown, who: string): WaypointAction[] {
    if (raw === undefined || raw === null) return []
    if (!Array.isArray(raw)) fail(`${who}: its attachment actions cannot be read.`)
    return raw.map(a => {
        if (!isObj(a) || typeof a.attachment_id !== 'string' || typeof a.action_id !== 'string'
            || (a.value != null && !Number.isFinite(a.value))) fail(`${who}: its attachment actions cannot be read.`)
        return {
            attachment_id: a.attachment_id, action_id: a.action_id,
            ...(a.value != null ? { value: a.value as number } : {}),
        }
    })
}

/** One waypoint with every field present and in range. Throws with the reason. */
export function readWaypoint(raw: unknown, index: number): Waypoint {
    const who = `Waypoint ${index + 1}`
    if (!isObj(raw)) fail(`${who} cannot be read.`)
    const type = (raw.type ?? 'waypoint') as WaypointType
    if (!TYPES.includes(type)) fail(`${who} has a type Hyrak does not know.`)
    const speed = read(raw.speed, who, 'speed', [0, WP_LIMITS.speed[1]], ' m/s', 5)
    if (speed === 0) fail(`${who}: the speed is 0 m/s. It must be above 0.`)
    const actions = readActions(raw.actions, who)
    return {
        id: typeof raw.id === 'string' && raw.id ? raw.id : `wp_${Date.now()}_r${index}`,
        ...readPoint(raw, who),
        speed,
        holdTime: read(raw.holdTime, who, 'hold time', WP_LIMITS.holdTime, ' s', 0),
        type,
        yaw: raw.yaw == null ? null : wrap(read(raw.yaw, who, 'yaw', [-360, 360], '°')),
        turnRadius: read(raw.turnRadius, who, 'turn radius', WP_LIMITS.turnRadius, ' m', 0),
        ...(actions.length ? { actions } : {}),
    }
}

const wrap = (deg: number) => (deg < 0 ? deg + 360 : deg)

// ── The copy kept in the browser ────────────────────────────────────────────

interface StoredPlan { waypoints: Waypoint[]; rtlPosition: ReturnPoint | null }

/** What store/mission persists, made safe. Waypoints that cannot be read are
 *  left out and counted, so a plan that used to crash the page opens again. */
export function readStored(raw: unknown) {
    if (!isObj(raw)) return { state: {}, dropped: 0 }
    let dropped = 0
    const attempt = <T,>(f: () => T): T | undefined => { try { return f() } catch { return undefined } }
    const plan = (p: unknown): StoredPlan => {
        const o = isObj(p) ? p : {}
        const seen = new Set<string>()
        const all = (Array.isArray(o.waypoints) ? o.waypoints : []).flatMap((w, i) => {
            const wp = attempt(() => readWaypoint(w, i))
            if (!wp) { dropped++; return [] }
            if (seen.has(wp.id)) wp.id = `${wp.id}_${i}`
            seen.add(wp.id)
            return [wp]
        })
        // Very old plans kept the return point in the list.
        const point = o.rtlPosition ?? all.find(w => w.type === 'rtl')
        return {
            waypoints: all.filter(w => w.type !== 'rtl'),
            rtlPosition: attempt(() => readPoint(point, 'The return point')) ?? null,
        }
    }
    const home = isObj(raw.homePosition) ? raw.homePosition : null
    const altitude = attempt(() => read(raw.defaultAltitude, '', '', WP_LIMITS.altitude))
    const speed = attempt(() => read(raw.defaultSpeed, '', '', WP_LIMITS.speed))
    const state = {
        ...plan(raw),
        homePosition: attempt(() => {
            const { lat, lng } = readPoint({ ...home, altitude: 0 }, '')
            return { lat, lng }
        }) ?? null,
        plans: Object.fromEntries(Object.entries(isObj(raw.plans) ? raw.plans : {}).map(([k, p]) => [k, plan(p)])),
        ...(typeof raw.activePlanKey === 'string' ? { activePlanKey: raw.activePlanKey } : {}),
        ...(MAP_LAYERS.some(l => l.key === raw.mapLayer) ? { mapLayer: raw.mapLayer as MapLayer } : {}),
        ...(typeof raw.terrainFollow === 'boolean' ? { terrainFollow: raw.terrainFollow } : {}),
        ...(typeof raw.autoFollowOnMission === 'boolean' ? { autoFollowOnMission: raw.autoFollowOnMission } : {}),
        ...(altitude !== undefined ? { defaultAltitude: altitude } : {}),
        ...(speed !== undefined ? { defaultSpeed: speed } : {}),
    }
    return { state, dropped }
}

// ── Files ───────────────────────────────────────────────────────────────────

const CMD = { waypoint: 16, loiter: 19, rtl: 20, land: 21, takeoff: 22, speed: 178 } as const
const TYPE_OF: Record<number, WaypointType> = { 16: 'waypoint', 19: 'loiter', 21: 'land', 22: 'takeoff' }
/** MAVLink frames: height above take-off, and height above the ground (each
 *  also has an _INT twin). */
const RELATIVE_FRAMES: unknown[] = [MAV_FRAME_GLOBAL_RELATIVE_ALT, 6]
const TERRAIN_FRAMES: unknown[] = [MAV_FRAME_GLOBAL_TERRAIN_ALT, 11]

/** Plan items Hyrak has no counterpart for, in words: [one, several]. */
const SKIPPED_COMMANDS: Record<number, [string, string]> = {
    17: ['loiter without a time', 'loiters without a time'],
    18: ['loiter in circles', 'loiters in circles'],
    82: ['spline waypoint', 'spline waypoints'],
    84: ['VTOL take-off', 'VTOL take-offs'],
    85: ['VTOL landing', 'VTOL landings'],
}
const OTHER_COMMAND: [string, string] = ['other command', 'other commands']
const SKIPPED_BLOCKS: Record<string, [string, string]> = {
    survey: ['survey block', 'survey blocks'],
    CorridorScan: ['corridor scan', 'corridor scans'],
    StructureScan: ['structure scan', 'structure scans'],
}
const OTHER_BLOCK: [string, string] = ['landing or scan block', 'landing or scan blocks']

export interface PlanFile {
    waypoints: Waypoint[]
    returnPoint: ReturnPoint | null
    /** undefined: the file does not say. */
    terrainFollow?: boolean
    /** What the pilot should know, one line, or ''. */
    note: string
}

/** Reads a mission file. Throws an Error with a reason fit to show. */
export function parsePlanFile(text: string): PlanFile {
    let data: unknown
    try { data = JSON.parse(text) } catch { fail('This file is not a mission plan, or it is damaged.') }
    // A bare list of waypoints in the planner's own shape.
    if (Array.isArray(data)) return { waypoints: readList(data), returnPoint: null, note: '' }
    const mission = isObj(data) ? data.mission : null
    if (!isObj(data) || !isObj(mission) || !Array.isArray(mission.items)) fail('This file is not a mission plan.')

    const ours = isObj(data.hyrak) ? data.hyrak : null
    // Older Hyrak files wrote yaw 0 for "not set".
    const oldHyrak = !ours && /^hyrak$/i.test(String(data.groundStation))
    const home = Array.isArray(mission.plannedHomePosition) ? mission.plannedHomePosition : []

    const raw: Obj[] = []
    const skipped = new Map<[string, string], number>()
    const skip = (name: [string, string], n = 1) => { if (n > 0) skipped.set(name, (skipped.get(name) ?? 0) + n) }
    let speed: unknown = mission.hoverSpeed ?? 5
    const terrain: boolean[] = []
    let returns = false

    for (const it of mission.items) {
        if (!isObj(it)) fail(`Waypoint ${raw.length + 1} cannot be read.`)
        if (it.type === 'ComplexItem') { skip(SKIPPED_BLOCKS[String(it.complexItemType)] ?? OTHER_BLOCK); continue }
        const p: unknown[] = Array.isArray(it.params) ? it.params : []
        const command = Number(it.command)
        if (command === CMD.speed && (p[0] === 0 || p[0] === 1)) {
            // Below zero means "no change".
            if (typeof p[1] === 'number' && p[1] > 0) {
                speed = p[1]
                if (raw.length) raw[raw.length - 1].speed = speed
            }
            continue
        }
        if (command === CMD.rtl) { returns = true; continue }
        const type = TYPE_OF[command]
        if (!type) { skip(SKIPPED_COMMANDS[command] ?? OTHER_COMMAND); continue }

        const who = `Waypoint ${raw.length + 1}`
        if (it.frame !== undefined && !RELATIVE_FRAMES.includes(it.frame) && !TERRAIN_FRAMES.includes(it.frame)) {
            fail(`${who} gives its height above sea level. Set it to height above launch or above terrain and export the plan again.`)
        }
        // At take-off the two heights are the same, so it does not decide.
        if (it.frame !== undefined && type !== 'takeoff') terrain.push(TERRAIN_FRAMES.includes(it.frame))
        let [lat, lng] = [p[4], p[5]]
        // "Take off where the drone stands": use the planned home.
        if (type === 'takeoff' && !lat && !lng && home[0] && home[1]) [lat, lng] = home
        const hold = type === 'waypoint' || type === 'loiter' ? p[0] : 0
        const yaw = type === 'loiter' || (oldHyrak && p[3] === 0) ? null : p[3]
        // Only a waypoint flown through can have a rounded corner.
        const turnRadius = type === 'waypoint' && (ours || !hold) ? p[1] : 0
        raw.push({
            lat, lng, altitude: p[6], speed, holdTime: hold, type, yaw, turnRadius,
            ...(isObj(it.hyrak) ? it.hyrak : {}),
        })
    }

    const fence = isObj(data.geoFence) ? data.geoFence : {}
    const size = (v: unknown) => (Array.isArray(v) ? v.length : 0)
    const rally = isObj(data.rallyPoints) ? size(data.rallyPoints.points) : 0
    skip(['rally point', 'rally points'], rally)
    const left = [...skipped].map(([[one, many], n]) => `${n} ${n === 1 ? one : many}`)
    if (size(fence.circles) + size(fence.polygons) > 0) left.push('the geofence')
    // The server adds a return to the end of a plan, but not to a terrain one.
    const onTerrain = terrain.includes(true)
    if (returns && onTerrain && !ours) left.push('the return to launch')
    const list = left.join(', ')
    if (raw.length === 0 && list) fail(`This plan has no waypoints Hyrak can use, only ${list}.`)

    const notes: string[] = []
    if (list) notes.push(`Not brought over: ${list}.`)
    if (onTerrain && terrain.includes(false)) notes.push('Every height is now above the ground below.')
    return {
        waypoints: readList(raw),
        returnPoint: ours?.returnPoint ? readPoint(ours.returnPoint, 'The return point') : null,
        terrainFollow: typeof ours?.terrainFollow === 'boolean' ? ours.terrainFollow : terrain.length ? onTerrain : undefined,
        note: notes.join(' '),
    }
}

function readList(raw: unknown[]): Waypoint[] {
    if (raw.length === 0) fail('This plan has no waypoints.')
    if (raw.length > MAX_FILE_WAYPOINTS) fail(`This plan has ${raw.length} waypoints. The most is ${MAX_FILE_WAYPOINTS}.`)
    const stamp = Date.now()
    return raw.map((w, i) => ({ ...readWaypoint(w, i), id: `imp_${stamp}_${i}` }))
}

/** The plan as a QGroundControl .plan file, with nothing lost on the way back. */
export function buildPlanFile(all: Waypoint[], { terrainFollow, returnPoint }: {
    terrainFollow: boolean; returnPoint: ReturnPoint | null
}) {
    const wps = all.filter(w => w.type !== 'rtl')
    const frame = terrainFollow ? MAV_FRAME_GLOBAL_TERRAIN_ALT : MAV_FRAME_GLOBAL_RELATIVE_ALT
    const items: Obj[] = []
    const add = (command: number, itemFrame: number, params: (number | null)[], extra: Obj = {}) => items.push({
        autoContinue: true, command, doJumpId: items.length + 1, frame: itemFrame, params, type: 'SimpleItem',
        ...(Object.keys(extra).length ? { hyrak: extra } : {}),
    })

    let speed = wps[0]?.speed ?? 5
    wps.forEach((w, i) => {
        const at = [w.lat, w.lng, w.altitude]
        const last = i === wps.length - 1
        const extra: Obj = {}
        if (w.actions?.length) extra.actions = w.actions
        if (w.type !== 'waypoint' && w.turnRadius) extra.turnRadius = w.turnRadius
        // No leg follows the last waypoint, so no speed change either.
        if (last && w.speed !== speed) extra.speed = w.speed
        if (w.type === 'loiter') {
            if (w.yaw !== null) extra.yaw = w.yaw
            add(CMD.loiter, frame, [w.holdTime, 0, 0, null, ...at], extra)
        } else if (w.type === 'waypoint') {
            add(CMD.waypoint, frame, [w.holdTime, w.turnRadius ?? 0, 0, w.yaw, ...at], extra)
        } else {
            if (w.holdTime) extra.holdTime = w.holdTime
            add(CMD[w.type], frame, [0, 0, 0, w.yaw, ...at], extra)
        }
        if (!last && w.speed !== speed) {
            speed = w.speed
            add(CMD.speed, 2, [1, speed, -1, 0, 0, 0, 0])
        }
    })
    // What the server adds at upload, so the file flies the same elsewhere.
    if (wps.length && !terrainFollow && wps[wps.length - 1].type !== 'land') add(CMD.rtl, 2, [0, 0, 0, 0, 0, 0, 0])

    return {
        fileType: 'Plan', groundStation: 'Hyrak', version: 1,
        geoFence: { circles: [], polygons: [], version: 2 },
        rallyPoints: { points: [], version: 2 },
        mission: {
            version: 2, vehicleType: 2, firmwareType: 12,
            cruiseSpeed: 15, hoverSpeed: wps[0]?.speed ?? 5,
            items,
            plannedHomePosition: [wps[0]?.lat ?? 0, wps[0]?.lng ?? 0, 0],
        },
        hyrak: { version: 1, returnPoint, terrainFollow },
    }
}
