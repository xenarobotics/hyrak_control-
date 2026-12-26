// Which drone link this page asked for - a page-side relay (connect_browser_
// serial source) or an address the server opens itself (connect_rf_bridge,
// connect_telemetry) - so it can be asked for again when the server hands
// out a NEW session (it restarted, or the 90 s hold ran out).
//
// The relays bind their local ports and keep pumping serial_uplink across
// a server restart, but the new session has no bridge for them until a
// connect_browser_serial arrives. Before this, the pilot saw "No drone
// connected" with the radio still running and had to press Connect
// (ground unit, 26 Dec). A pilot's own Disconnect clears this
// (disconnectTelemetryLink), so it never relinks what the pilot let go of.

import { getSocket } from '@/lib/socket'
import { getUser } from '@/lib/auth'
import { useDroneStore } from '@/store/drone'

// scope: the account and workspace the link was made in. A new session for
// anyone or anywhere else (sign-out, workspace switch) never inherits it.
type Link = { event: string; payload: Record<string, unknown>; label: string; scope: string }
let linked: Link | null = null

function currentScope(workspaceId?: string | null): string {
    const ws = workspaceId === undefined ? useDroneStore.getState().session?.workspace_id : workspaceId
    return `${getUser()?.id ?? ''}|${ws ?? ''}`
}

/** A relay just sent connect_browser_serial with this source. */
export function noteRelayLinked(source: string): void {
    linked = { event: 'connect_browser_serial', payload: { source }, label: source, scope: currentScope() }
}

/** A relay stopped; forget it if it was the linked one. */
export function noteRelayStopped(source: string): void {
    if (linked?.event === 'connect_browser_serial' && linked.payload.source === source) linked = null
}

/** The page asked the server to open a link itself (RF bridge, address). */
export function noteServerLink(event: string, payload: Record<string, unknown>): void {
    linked = {
        event, payload: { ...payload }, scope: currentScope(),
        label: event === 'connect_rf_bridge' ? 'the RF bridge' : String(payload.address ?? event),
    }
}

/** The pilot let the link go, or the server ended it (another client took
 *  the drone, a connect failed): never ask for it again on its own. */
export function forgetLink(): void { linked = null }

export const linkedRelaySource = (): string | null => linked?.label ?? null

let relinkedFor: string | null = null

/** Ask the server for the link again on the same relay, once per session
 *  (several mounted useDrone hooks each see the same session_ready).
 *  Returns the source asked for, or null when there is nothing to do. */
export function relinkRelay(sessionId: string, workspaceId?: string | null): string | null {
    if (!linked || relinkedFor === sessionId) return null
    relinkedFor = sessionId
    if (linked.scope !== currentScope(workspaceId ?? null)) {
        linked = null
        return null
    }
    getSocket().emit(linked.event, linked.payload)
    return linked.label
}
