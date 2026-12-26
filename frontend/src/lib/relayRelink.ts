// Which page-side relay (connect_browser_serial source) is feeding the
// server right now, so the link can be asked for again when the server
// hands out a NEW session (it restarted, or the 90 s hold ran out).
//
// The relays bind their local ports and keep pumping serial_uplink across
// a server restart, but the new session has no bridge for them until a
// connect_browser_serial arrives. Before this, the pilot saw "No drone
// connected" with the radio still running and had to press Connect
// (ground unit, 26 Dec). A pilot's own Disconnect stops the relay, which
// clears this, so it never relinks something the pilot let go of.

import { getSocket } from '@/lib/socket'

let linked: string | null = null

/** A relay just sent connect_browser_serial with this source. */
export function noteRelayLinked(source: string): void { linked = source }

/** A relay stopped; forget it if it was the linked one. */
export function noteRelayStopped(source: string): void { if (linked === source) linked = null }

export const linkedRelaySource = (): string | null => linked

let relinkedFor: string | null = null

/** Ask the server for the link again on the same relay, once per session
 *  (several mounted useDrone hooks each see the same session_ready).
 *  Returns the source asked for, or null when there is nothing to do. */
export function relinkRelay(sessionId: string): string | null {
    if (!linked || relinkedFor === sessionId) return null
    relinkedFor = sessionId
    getSocket().emit('connect_browser_serial', { source: linked })
    return linked
}
