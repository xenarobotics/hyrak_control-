'use client'

import { useEffect, useCallback } from 'react'
import { forgetLink, noteServerLink, relinkRelay } from '@/lib/relayRelink'
import { getSocket, connectSocket, setResumeSession } from '@/lib/socket'
import { setCloudUp } from '@/lib/localLink'
import { startBrowserSerial, stopBrowserSerial, isBrowserSerialActive, type SerialPortLike } from '@/lib/browserSerial'
import { startLocalRelay, stopLocalRelay, isLocalRelayActive } from '@/lib/localRfRelay'
import { startRemoteSitlRelay, stopRemoteSitlRelay, isRemoteSitlRelayActive, setSitlSilenceHandler } from '@/lib/remoteSitlRelay'
import { startNativeSerial, stopNativeSerial, isNativeSerialActive, setSerialSilenceHandler, DEFAULT_SERIAL_BAUD } from '@/lib/nativeSerialRelay'
import { startNativeRfRelay, stopNativeRfRelay, isNativeRfRelayActive, setRfSilenceHandler } from '@/lib/nativeRfRelay'
import { stopSiyiTelemetry, isSiyiTelemetryActive } from '@/lib/siyiTelemetryRelay'
import { useDroneStore, type DroneMissionWaypoint } from '@/store/drone'
import { useSwarmStore } from '@/store/swarm'
import { colorForDrone, FLEET_SCAN_COUNT } from '@/lib/fleet'
import type { TelemetrySnapshot } from '@/types/telemetry'
import type { AnalysisMode, BoundDrone, SessionInfo, TelemetryStatus } from '@/types/session'
import type { CVResult } from '@/types/vision'

// Slightly past the server's SESSION_GRACE_S (90 s): after this the session is gone anyway.
const RESUME_GIVE_UP_MS = 95_000

/** How long a command may sit unanswered before the UI stops claiming it is
 *  in flight. Generous: a takeoff over a slow radio legitimately takes several
 *  seconds to acknowledge, and cutting the spinner short would put the button
 *  back to its idle look while the command is still very much alive. */
const ACTION_PENDING_TIMEOUT_MS = 8000

/** Tears the link down from this end.
 *
 *  The backend has handled `disconnect_telemetry` all along
 *  (events/telemetry_events.py) - it ends the flight recording, drops zone
 *  monitoring and clears the session's drone - but nothing in the UI ever
 *  emitted it, and TelemetryConnect hid its whole control block once
 *  connected. So a link could be established and then never released
 *  without reloading the page or restarting the backend.
 *
 *  Stops the LOCAL relay first. Every connect path other than a plain
 *  server-side UDP address is really "this device owns the radio and
 *  forwards MAVLink" - browser Web Serial, native serial, native RF - and
 *  those keep pumping regardless of what the server thinks. Telling the
 *  server to forget the link while a relay is still feeding it would have
 *  it immediately re-establish from the incoming traffic. */
export async function disconnectTelemetryLink(): Promise<void> {
    try {
        if (isBrowserSerialActive()) await stopBrowserSerial()
        if (isNativeSerialActive()) await stopNativeSerial()
        if (isNativeRfRelayActive()) await stopNativeRfRelay()
        // The other three relays are the same shape and were missed:
        // each one owns a source of MAVLink and keeps pumping it into the
        // server's serial_uplink after the link is "released". Any of
        // them still running re-establishes the link from its own traffic,
        // so Disconnect appears to do nothing at all.
        if (isLocalRelayActive()) await stopLocalRelay()
        if (isSiyiTelemetryActive()) await stopSiyiTelemetry()
        if (isRemoteSitlRelayActive()) await stopRemoteSitlRelay()
    } catch (err) {
        // A relay that fails to close cleanly must not block the
        // disconnect - the server-side teardown is what matters.
        console.error('Local relay teardown failed', err)
    }
    forgetLink()
    getSocket().emit('disconnect_telemetry')
    useDroneStore.getState().setTelemetryStatus('disconnected')
}

export function useDrone() {
    const store = useDroneStore()

    useEffect(() => {
        const socket = getSocket()
        if (!socket.connected && !socket.active) {
            store.setConnectionStatus('connecting')
            connectSocket()
        }

        // Named handler refs - .off(fn) removes ONLY this handler,
        // not all handlers for the event (which happens with bare .off('event')).
        // Critical: multiple components call useDrone(); without named refs,
        // one component's cleanup nukes every other component's listeners.
        const onConnect        = () => { setCloudUp(true); store.setConnectionStatus('connected') }
        // A dropped socket is NOT a lost session: the server holds the session,
        // its drone link and our radio relay for SESSION_GRACE_S and hands it
        // back when we reconnect. Tear down locally only if that fails.
        let giveUpTimer: ReturnType<typeof setTimeout> | null = null
        const fullReset = () => {
            if (giveUpTimer) { clearTimeout(giveUpTimer); giveUpTimer = null }
            setResumeSession(null)
            store.setConnectionStatus('disconnected')
            store.setTelemetryStatus('disconnected')
            store.reset()
            void stopBrowserSerial()
        }
        const onDisconnect     = (reason?: string) => {
            // The local link fallback takes over the radio/SITL link now (it
            // keeps a ground-station heartbeat going and offers HOLD/RTL/LAND).
            setCloudUp(false)
            // Our own disconnect (logout, page teardown): nothing to hold.
            if (reason === 'io client disconnect' || !useDroneStore.getState().session) {
                fullReset()
                return
            }
            store.setConnectionStatus('reconnecting')
            if (giveUpTimer) clearTimeout(giveUpTimer)
            giveUpTimer = setTimeout(fullReset, RESUME_GIVE_UP_MS)
        }
        const onConnectError   = () => store.setConnectionStatus('error')
        const onSessionReady = (data: SessionInfo) => {
            if (giveUpTimer) { clearTimeout(giveUpTimer); giveUpTimer = null }
            if (data.resumed) {
                // Same session, same drone link: keep everything as it is.
                store.setSession(data)
                store.setTakeover(data.takeover ? { by: data.takeover.by, since: data.takeover.since } : null)
                store.setConnectionStatus('connected')
                console.info(`[socket] session resumed after ${data.away_s ?? '?'}s away`)
                window.dispatchEvent(new Event('hyrak-session-resumed'))   // video restarts itself
                return
            }
            if (useDroneStore.getState().session && useDroneStore.getState().session?.session_id !== data.session_id) {
                // The server could not give our session back (expired or restarted):
                // everything held locally belongs to a session that no longer exists.
                store.setTelemetryStatus('disconnected')
                store.reset()
                void stopBrowserSerial()
            }
            setResumeSession(data.session_id)
            store.setSession(data)
            store.setTakeover(data.takeover ? { by: data.takeover.by, since: data.takeover.since } : null)
            // A page-side relay (native radio, SIYI, SITL relay...) is still
            // running and pumping MAVLink, but this new session has no link
            // for it yet: ask again on the same relay (see relayRelink.ts).
            const relinked = relinkRelay(data.session_id, data.workspace_id)
            if (relinked) {
                store.setTelemetryStatus('connecting')
                console.info(`[socket] new session - linking the drone again through ${relinked}`)
            }
            // If swarm mode was enabled before this page load/reconnect, clear stale
            // drone entries and re-scan so the fleet repopulates automatically.
            const swarm = useSwarmStore.getState()
            if (swarm.enabled) {
                swarm.clearFleet()
                getSocket().emit('scan_swarm_drones', { count: FLEET_SCAN_COUNT })
            }
        }
        const onTelStatus      = (data: { status: TelemetryStatus; message?: string }) => {
            store.setTelemetryStatus(data.status)
            if (data.status === 'error') {
                store.setTelemetryError(data.message || 'Connection failed')
            }
            // The bound drone goes with the link.
            if (data.status === 'disconnected' || data.status === 'error') {
                const s = useDroneStore.getState().session
                if (s?.drone) store.setSession({ ...s, drone: null, hardware_uid: null })
            }
            // Link gone (disconnect, takeover, failed connect) → release the
            // local radio so the user can reconnect cleanly. No-op otherwise.
            if (data.status === 'disconnected' || data.status === 'error') {
                void stopBrowserSerial()
                forgetLink()     // the server ended it: a restart must not take it back
            }
        }

        // The backend's generic `error` event had NO listener at all, so every
        // path that reports failure that way instead of via telemetry_status
        // (e.g. connect_browser_serial's "No session found") left the UI stuck
        // on "connecting" forever with nothing to show - the connect flow can
        // only ever be un-stuck by a telemetry_status event. Treat it as a
        // failed connect whenever a connect is what we were waiting on.
        //
        // Access refusals (docs/ACCESS_MODEL.md section 8a) come the same way,
        // with a code: `forbidden` and `drone_not_in_workspace`. Their message
        // names the fix, so it goes to the pilot as the server wrote it.
        const onServerError = (data: { code?: string; msg?: string }) => {
            // The normal end of a client-overlay stream (the camera or relay
            // track ended; backend webrtc/signaling.py _drive) also arrives as
            // `error`, beside the stream_stopped that useWebRTC handles. It is
            // not a failure, and it is not about telemetry: a connect waiting
            // here must not be marked failed because the video stopped.
            if (!data?.code && data?.msg === 'video source ended') {
                console.info('Video source ended')
                return
            }
            if (data?.code === 'taken_over') {
                // Hyrak operations hold the drone: the takeover banner says
                // so; the refused button just stops waiting.
                useDroneStore.setState({ pendingAction: null })
                console.info('Command held back - Hyrak operations have control')
                return
            }
            console.error('Server error', data?.code ?? '', data?.msg)
            if (data?.code === 'forbidden' || data?.code === 'drone_not_in_workspace') {
                store.setCommandRefusal({
                    code: data.code,
                    msg: data.msg || (data.code === 'forbidden'
                        ? 'Your role in this workspace does not allow that.'
                        : 'This drone belongs to another workspace. Ask its owner to move it to yours.'),
                    at: Date.now(),
                })
            }
            if (useDroneStore.getState().telemetryStatus === 'connecting') {
                store.setTelemetryError(data?.msg || 'Connection failed')
                store.setTelemetryStatus('error')
                void stopBrowserSerial()
            }
        }

        // Staff takeover (docs/ACCESS_MODEL.md 8b): the banner, and the quick
        // hold / return / land Hyrak operations sent without taking over.
        const onTakeoverStatus = (data: { active?: boolean; by?: string; since?: number }) => {
            store.setTakeover(data?.active ? { by: data.by ?? 'Hyrak operations', since: data.since ?? Date.now() / 1000 } : null)
        }
        const onStaffIntervention = (data: { action?: string; by?: string }) => {
            store.setStaffIntervention({ action: data?.action ?? '', by: data?.by ?? 'Hyrak operations', at: Date.now() })
        }

        // Primary drone telemetry - suppressed when a fleet drone has focus so
        // the OSD/HUD always shows the actively controlled vehicle's data.
        const onTelUpdate = (data: TelemetrySnapshot) => {
            const { enabled, activeDroneId } = useSwarmStore.getState()
            if (enabled && activeDroneId !== null) return
            store.setTelemetry(data)
        }

        // The FC's UID is read asynchronously after connect; this is how the
        // session learns which registry drone it is flying (lib/droneId.ts).
        const onDroneIdentity  = (data: { hardware_uid?: string | null; drone?: BoundDrone | null }) => {
            const s = useDroneStore.getState().session
            if (s) store.setSession({ ...s, drone: data.drone ?? null, hardware_uid: data.hardware_uid ?? null })
        }
        const onCvResults      = (data: CVResult) => store.setCvResults(data)
        const onModeChanged    = (data: { mode: AnalysisMode }) => store.setMode(data.mode)
        // Custom Models reuse this event for their check progress, with an
        // `id`; those belong to the model library (useModelLibrary), not to
        // the running mode's loading flag.
        const onModelStatus    = (data: { status: string; mode?: string; id?: string }) => {
            if (typeof data?.id === 'string') return
            store.setModelLoading(data.status === 'loading')
        }
        const onTrackingStatus = (_data: { active: boolean }) => { /* handled in panel */ }
        const onMissionUpload  = (data: { ok: boolean; count?: number; terrain_follow?: boolean; msg: string }) =>
            store.setMissionUploadResult(data)
        // Swarm mission upload result - mirror to primary store so the mission
        // page's upload indicator, orange-ack dialog and red/permit flow all
        // work for fleet drones exactly like the primary drone.
        const onSwarmMissionUpload = (data: {
            drone_id: number; ok: boolean; count?: number; msg: string
            needs_ack?: boolean; blocked?: 'red'; can_request?: boolean
            zones?: { id: string; name: string; zone_class: string }[]
        }) => {
            const { activeDroneId } = useSwarmStore.getState()
            if (data.drone_id === activeDroneId) {
                store.setMissionUploadResult({
                    ok: data.ok, count: data.count, msg: data.msg,
                    needs_ack: data.needs_ack, blocked: data.blocked,
                    can_request: data.can_request, zones: data.zones,
                })
            }
        }
        const onActionResult   = (data: { action: string; ok: boolean; msg?: string; error?: string }) =>
            store.setLastActionResult(data)
        const onDroneMission   = (data: { waypoints?: DroneMissionWaypoint[] }) =>
            store.setDroneMissionOffer(data?.waypoints ?? null)
        const onFcMessage      = (data: { severity: string; text: string; rank: number; ts: number }) =>
            store.addFcMessage(data)

        // Fleet drone telemetry - updates swarm store and also mirrors to the
        // primary store when this drone is the actively selected one.
        // We also mirror telemetryStatus → 'connected' so every connection-gated
        // UI element (ARM button, Upload button, mission controls) enables itself
        // for fleet drones exactly as it does for the primary drone.
        const onDroneTelemetry = (data: { drone_id: number } & TelemetrySnapshot) => {
            const { drone_id, ...snapshot } = data
            const swarm = useSwarmStore.getState()
            swarm.updateDroneTelemetry(drone_id, snapshot as TelemetrySnapshot)
            if (swarm.enabled && drone_id === swarm.activeDroneId) {
                store.setTelemetry(snapshot as TelemetrySnapshot)
                // Open every connection gate in the UI for this fleet drone
                const { telemetryStatus } = useDroneStore.getState()
                if (telemetryStatus !== 'connected') {
                    store.setTelemetryStatus('connected')
                }
            }
        }

        // Batched fleet telemetry - one event carries the latest snapshot for
        // every fleet drone. Single store update, then mirror the actively
        // controlled drone into the primary store (OSD/HUD/connection gates).
        const onFleetTelemetry = (data: { drones: Record<string, TelemetrySnapshot> }) => {
            const swarm = useSwarmStore.getState()
            // In-flight packets can arrive just after the user disables swarm
            // mode - applying them would resurrect the cleared drone list.
            if (!swarm.enabled) return
            const drones = data?.drones ?? {}
            swarm.updateFleetTelemetry(drones)
            const active = swarm.activeDroneId
            const snapshot = active !== null ? drones[String(active)] : undefined
            if (swarm.enabled && snapshot) {
                store.setTelemetry(snapshot)
                if (useDroneStore.getState().telemetryStatus !== 'connected') {
                    store.setTelemetryStatus('connected')
                }
            }
        }

        // Group command result - stash in the swarm store for FleetAside feedback
        const onSwarmGroupResult = (data: {
            action: string; ok_count: number; total: number
            results: Array<{ drone_id: number; ok: boolean; msg?: string }>
        }) => {
            useSwarmStore.getState().setGroupResult({
                action: data.action, okCount: data.ok_count, total: data.total, at: Date.now(),
            })
        }

        // Supervisor alerts - into the swarm store for the fleet panels
        const onFleetAlert = (data: {
            drone_id: number; kind: string
            severity: 'info' | 'warn' | 'critical'; msg: string; at: number
        }) => {
            useSwarmStore.getState().pushAlert({
                droneId: data.drone_id, kind: data.kind,
                severity: data.severity, msg: data.msg, at: data.at,
            })
        }

        const onSwarmDroneStatus = (data: {
            drone_id: number; connected: boolean; name?: string; color?: string
        }) => {
            useSwarmStore.getState().setDroneConnected(
                data.drone_id, data.connected, data.name, data.color
            )
        }

        // Swarm action result - route to primary store so DroneControls sees it
        const onSwarmActionResult = (data: { drone_id: number; action: string; ok: boolean }) => {
            const { activeDroneId } = useSwarmStore.getState()
            if (data.drone_id === activeDroneId) {
                store.setLastActionResult({ action: data.action, ok: data.ok })
            }
        }

        // Auto-scan results - populate store so FleetAside shows drones before
        // the individual swarm_drone_status events arrive.
        const onSwarmScanStarted = (_data: { ports: number[] }) => {
            useSwarmStore.getState().setScanStatus('scanning')
        }

        const onSwarmScanResult = (data: {
            drones: Array<{ port: number; drone_id: number; name: string; color: string }>
            found: number
        }) => {
            const swarm = useSwarmStore.getState()
            swarm.setScanStatus('done')
            ;(data?.drones ?? []).forEach((d) => {
                swarm.addDrone(d.drone_id, d.name, d.color ?? colorForDrone(d.drone_id))
            })
        }

        // Sync primary telemetry store whenever the selected fleet drone changes.
        // Without this, switching from Drone A → Drone B keeps showing A's stale
        // telemetry (e.g. is_armed=true) until the next packet arrives from B,
        // which misleads the ARM button and blocks takeoff.
        const swarmSub = useSwarmStore.subscribe((state, prev) => {
            if (prev.activeDroneId === state.activeDroneId) return

            if (state.activeDroneId === null) {
                // Deselected - gates should close
                useDroneStore.getState().setTelemetryStatus('disconnected')
                return
            }

            // Switched to a different drone: immediately push its stored telemetry
            // so the UI reflects the new drone's actual state rather than stale values.
            const newDrone = state.drones[state.activeDroneId]
            if (newDrone?.telemetry) {
                useDroneStore.getState().setTelemetry(newDrone.telemetry)
            } else {
                // No telemetry received yet - clear stale values
                useDroneStore.setState({ telemetry: null })
            }
            if (newDrone?.connected) {
                useDroneStore.getState().setTelemetryStatus('connected')
            }
        })

        socket.on('connect',               onConnect)
        socket.on('disconnect',            onDisconnect)
        socket.on('connect_error',         onConnectError)
        socket.on('session_ready',         onSessionReady)
        socket.on('error',                 onServerError)
        socket.on('takeover_status',       onTakeoverStatus)
        socket.on('staff_intervention',    onStaffIntervention)
        socket.on('telemetry_status',      onTelStatus)
        socket.on('drone_identity',        onDroneIdentity)
        socket.on('telemetry_update',      onTelUpdate)
        socket.on('cv_results',            onCvResults)
        socket.on('mode_changed',          onModeChanged)
        socket.on('model_status',          onModelStatus)
        socket.on('tracking_status',       onTrackingStatus)
        socket.on('mission_upload_result',       onMissionUpload)
        socket.on('swarm_mission_upload_result', onSwarmMissionUpload)
        socket.on('action_result',         onActionResult)
        socket.on('drone_mission_loaded',  onDroneMission)
        socket.on('fc_message',            onFcMessage)
        socket.on('drone_telemetry',       onDroneTelemetry)
        socket.on('fleet_telemetry',       onFleetTelemetry)
        socket.on('swarm_drone_status',    onSwarmDroneStatus)
        socket.on('fleet_alert',           onFleetAlert)
        socket.on('swarm_action_result',   onSwarmActionResult)
        socket.on('swarm_group_result',    onSwarmGroupResult)
        socket.on('swarm_scan_started',    onSwarmScanStarted)
        socket.on('swarm_scan_result',     onSwarmScanResult)

        return () => {
            // A pending give-up would otherwise fire fullReset() up to 95 s
            // later against whatever mounted next.
            if (giveUpTimer) { clearTimeout(giveUpTimer); giveUpTimer = null }
            socket.off('connect',               onConnect)
            socket.off('disconnect',            onDisconnect)
            socket.off('connect_error',         onConnectError)
            socket.off('session_ready',         onSessionReady)
            socket.off('error',                 onServerError)
            socket.off('telemetry_status',      onTelStatus)
            socket.off('drone_identity',        onDroneIdentity)
            socket.off('takeover_status',       onTakeoverStatus)
            socket.off('staff_intervention',    onStaffIntervention)
            socket.off('telemetry_update',      onTelUpdate)
            socket.off('cv_results',            onCvResults)
            socket.off('mode_changed',          onModeChanged)
            socket.off('model_status',          onModelStatus)
            socket.off('tracking_status',       onTrackingStatus)
            socket.off('mission_upload_result',       onMissionUpload)
            socket.off('swarm_mission_upload_result', onSwarmMissionUpload)
            socket.off('action_result',         onActionResult)
            socket.off('drone_mission_loaded',  onDroneMission)
            socket.off('fc_message',            onFcMessage)
            socket.off('drone_telemetry',       onDroneTelemetry)
            socket.off('fleet_telemetry',       onFleetTelemetry)
            socket.off('swarm_drone_status',    onSwarmDroneStatus)
            socket.off('fleet_alert',           onFleetAlert)
            socket.off('swarm_action_result',   onSwarmActionResult)
            socket.off('swarm_group_result',    onSwarmGroupResult)
            socket.off('swarm_scan_started',    onSwarmScanStarted)
            socket.off('swarm_scan_result',     onSwarmScanResult)
            swarmSub()
            // DO NOT call disconnectSocket() here - socket lives for app lifetime
        }
    }, [])

    const connectTelemetry = useCallback((address: string) => {
        useDroneStore.getState().setTelemetryStatus('connecting')
        getSocket().emit('connect_telemetry', { address })
        noteServerLink('connect_telemetry', { address })
    }, [])

    /** Tears the link down from this end: see disconnectTelemetryLink. */
    const disconnectTelemetry = useCallback(() => disconnectTelemetryLink(), [])

    // Cloud flow: the radio is on the USER'S device - the browser reads it
    // via Web Serial and relays MAVLink to the backend (lib/browserSerial.ts).
    const connectBrowserSerial = useCallback(async (radio: SerialPortLike, baudRate = 57600) => {
        if (isBrowserSerialActive()) return
        useDroneStore.getState().setTelemetryStatus('connecting')
        try {
            await startBrowserSerial(radio, baudRate)
        } catch (err) {
            // Port busy in another app/tab, or radio just unplugged
            console.error('Browser serial connect failed', err)
            useDroneStore.getState().setTelemetryError(err instanceof Error ? err.message : 'Could not open the radio port')
            useDroneStore.getState().setTelemetryStatus('disconnected')
        }
    }, [])

    // Same radio, same bytes, but opened natively instead of through Web
    // Serial - the desktop app's only working serial path, since Electron
    // ships navigator.serial with no port picker behind it
    // (see lib/nativeSerialRelay.ts).
    const connectNativeSerial = useCallback(async (path: string, baudRate = DEFAULT_SERIAL_BAUD) => {
        if (isNativeSerialActive()) return
        useDroneStore.getState().setTelemetryStatus('connecting')
        // A port that opens but never speaks is the common failure here (baud
        // mismatch, unpaired radios) - report that rather than the backend's
        // generic timeout, same as the SITL bridge does.
        setSerialSilenceHandler((message) => {
            useDroneStore.getState().setTelemetryError(message)
            useDroneStore.getState().setTelemetryStatus('error')
            void stopNativeSerial()
        })
        try {
            await startNativeSerial(path, baudRate)
        } catch (err) {
            console.error('Native serial connect failed', err)
            useDroneStore.getState().setTelemetryError(err instanceof Error ? err.message : 'Could not open the radio port')
            useDroneStore.getState().setTelemetryStatus('disconnected')
        }
    }, [])

    // Same wfb-ng ground station as connectLocalRelay, but reading its UDP
    // ports directly instead of through telemetry_relay.py - desktop only
    // (see lib/nativeRfRelay.ts). Preferred where available: one fewer process
    // for the operator to remember to start.
    const connectNativeRf = useCallback(async () => {
        if (isNativeRfRelayActive()) return
        useDroneStore.getState().setTelemetryStatus('connecting')
        setRfSilenceHandler((message) => {
            useDroneStore.getState().setTelemetryError(message)
            useDroneStore.getState().setTelemetryStatus('error')
            void stopNativeRfRelay()
        })
        try {
            await startNativeRfRelay()
        } catch (err) {
            console.error('Native RF relay connect failed', err)
            useDroneStore.getState().setTelemetryError(err instanceof Error ? err.message : 'Could not bind the air unit ports')
            useDroneStore.getState().setTelemetryStatus('disconnected')
        }
    }, [])

    // Same cloud flow, but for a custom RF air unit (wfb-ng) instead of a
    // USB radio - the browser can't read raw UDP directly, so a local relay
    // agent re-exposes it as a loopback WebSocket (lib/localRfRelay.ts).
    const connectLocalRelay = useCallback(async (url?: string) => {
        if (isLocalRelayActive()) return
        useDroneStore.getState().setTelemetryStatus('connecting')
        try {
            await startLocalRelay(url)
        } catch (err) {
            console.error('Local RF relay connect failed', err)
            useDroneStore.getState().setTelemetryError(err instanceof Error ? err.message : 'Could not reach the local relay')
            useDroneStore.getState().setTelemetryStatus('disconnected')
        }
    }, [])

    // The client's own SITL instance (port 14540, the classic PX4 default),
    // bridged via the desktop app's native UDP bridge - desktop only, no
    // browser path (see lib/remoteSitlRelay.ts).
    const connectRemoteSitl = useCallback(async (port?: number, bindAddress?: string) => {
        if (isRemoteSitlRelayActive()) return
        useDroneStore.getState().setTelemetryStatus('connecting')
        // The port binding succeeding tells us nothing about whether SITL is
        // actually sending - report that specific case with its actual causes
        // instead of waiting out the backend's generic mavsdk timeout.
        setSitlSilenceHandler((message) => {
            useDroneStore.getState().setTelemetryError(message)
            useDroneStore.getState().setTelemetryStatus('error')
            void stopRemoteSitlRelay()
        })
        try {
            await startRemoteSitlRelay(port, bindAddress)
        } catch (err) {
            console.error('SITL bridge connect failed', err)
            useDroneStore.getState().setTelemetryError(err instanceof Error ? err.message : 'Could not start the SITL bridge')
            useDroneStore.getState().setTelemetryStatus('disconnected')
        }
    }, [])

    // Command routing. In swarm mode the CHECKBOXES are the only command
    // targets - one group action to every ticked drone (tick one box to fly
    // one drone). The highlighted (CTRL) drone only selects whose telemetry
    // is shown; with nothing ticked, commands are inert. Swarm off → primary.
    const sendAction = useCallback((action: string, payload?: Record<string, unknown>) => {
        const { enabled, selectedIds, drones } = useSwarmStore.getState()
        if (enabled) {
            const targets = selectedIds.filter(id => drones[id]?.connected)
            if (targets.length > 0) {
                getSocket().emit('swarm_group_action', { drone_ids: targets, action, ...payload })
            }
            return
        }
        // Mark it in flight BEFORE emitting. Everything up to the drone's ACK
        // is dead air - the button does not change, no spinner appears, and on
        // a 3DR radio that lasts about a second, which is long enough to read
        // as a click that missed. The press itself is the one event we can
        // report instantly, so report it.
        useDroneStore.getState().setPendingAction(action)
        getSocket().emit('drone_action', { action, ...payload })
        // A result that never comes must not leave the button spinning
        // forever - that trades one misleading state for a worse one. Clear
        // it only if THIS press is still the pending one, so a later command
        // is never cancelled by an earlier press's timer.
        const mine = useDroneStore.getState().pendingAction
        setTimeout(() => {
            if (useDroneStore.getState().pendingAction === mine) {
                useDroneStore.getState().setPendingAction(null)
            }
        }, ACTION_PENDING_TIMEOUT_MS)
    }, [])

    const arm          = useCallback(() => sendAction('arm'),    [sendAction])
    const disarm       = useCallback(() => sendAction('disarm'), [sendAction])
    const emergencyStop = useCallback(() => {
        sendAction('emergency_stop')
        useDroneStore.getState().setEmergencyConfirm(false)
    }, [sendAction])

    const setMode = useCallback((mode: string) => {
        useDroneStore.getState().setMode(mode as AnalysisMode)
        getSocket().emit('set_analysis_mode', { mode })
    }, [])

    return {
        ...store,
        connectTelemetry,
        disconnectTelemetry,
        connectBrowserSerial,
        connectNativeSerial,
        connectNativeRf,
        connectLocalRelay,
        connectRemoteSitl,
        arm,
        disarm,
        emergencyStop,
        setMode,
        sendAction,
    }
}
