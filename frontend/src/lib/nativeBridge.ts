// Feature-detection + typed wrapper around window.hyrakNative, which only
// exists when this page is loaded inside the HYRAK desktop app (see
// desktop/src/preload.ts) instead of a plain browser tab. Its presence is
// the single signal the rest of the frontend checks before preferring a
// native bridge (raw UDP/TCP/serial/RTSP) over the browser-only fallback
// (an externally-run relay script, or "unsupported" for RTSP). The UI
// itself never branches on this - only the low-level data-source code does
// (see localSwarmRelay.ts for the first wired example).
//
// This is also the single place window.hyrakNative's shape is declared -
// nativeUpdater.ts reuses isDesktopApp() from here rather than redeclaring
// the global, to avoid two conflicting `declare global` blocks.

export interface BridgeEvent {
    bridge: string
    id: string
    type: string
    data?: Uint8Array
    meta?: Record<string, unknown>
}

export interface UpdaterEvent {
    type: 'checking' | 'available' | 'not-available' | 'download-progress' | 'downloaded' | 'error'
    version?: string
    percent?: number
    // Mirrors desktop/src/updater.ts - bytes and rate travel with percent so a
    // slow or Content-Length-less download can still be shown as moving.
    transferred?: number
    total?: number
    bytesPerSecond?: number
    message?: string
}

interface HyrakNativeBridgeApi {
    start: (kind: string, id: string, config: Record<string, unknown>) => Promise<{ ok: boolean; error?: string; meta?: Record<string, unknown> }>
    stop: (kind: string, id: string) => Promise<void>
    send: (kind: string, id: string, data: Uint8Array, meta?: Record<string, unknown>) => void
    list: (kind: string) => Promise<unknown[]>
    onEvent: (cb: (event: BridgeEvent) => void) => () => void
    // Only implemented by desktop builds carrying the webrtc-sender bridge;
    // optional so an older shell degrades to "unavailable" rather than throwing.
    acceptWebrtcAnswer?: (id: string, sdp: string) => Promise<{ ok: boolean; error?: string }>
    // Reachability pre-check; optional so an older shell degrades gracefully.
    probeNetwork?: (targets: unknown[]) => Promise<unknown>
}

interface HyrakNativeUpdaterApi {
    appVersion: () => Promise<string>
    checkNow: () => Promise<void>
    authorizeDownload: () => Promise<void>
    install: () => Promise<void>
    onEvent: (cb: (event: UpdaterEvent) => void) => () => void
}

// Auto-connect and firmware flashing (desktop/src/hardwareIpc.ts). Optional:
// shells older than these features simply lack them, and the pages say so.
export interface HyrakNativeAutoConnectApi {
    get: () => Promise<unknown>
    set: (patch: Record<string, unknown>) => Promise<unknown>
    gate: (gate: { ready?: boolean; linkActive?: boolean }) => void
    suppress: () => void
    release: (key: string) => void
    onEvent: (cb: (event: unknown) => void) => () => void
}

export interface HyrakNativeFirmwareApi {
    status: () => Promise<unknown>
    start: () => Promise<{ ok: boolean; error?: string }>
    cancel: () => Promise<{ ok: boolean; error?: string }>
    flash: (source: Record<string, unknown>) => Promise<{ ok: boolean; error?: string }>
    onEvent: (cb: (event: unknown) => void) => () => void
}

interface HyrakNative {
    // True only in the desktop app. A host that offers part of the native
    // surface (the handheld ground unit's own shell) leaves it unset and
    // lists what it has in `capabilities` instead, so none of the other
    // desktop-only paths (UDP and serial bridges, the updater, auto-connect)
    // turn on there.
    isElectron?: boolean
    /** Named features of a partial host. Known: 'video-uplink' = the
     *  'gstreamer-preview' bridge can push the radio video to the relay
     *  listener over SRT (the page draws no local preview of its own);
     *  'copilot' = it records and speaks for Copilot (window.hyrakCopilot);
     *  'overlay' = it draws the AI boxes on its own picture (detections). */
    capabilities?: string[]
    /** 'overlay' hosts: every AI result as boxes, and {mode: null} at the end. */
    detections?: (msg: import('@/lib/nativeDetections').NativeDetections) => void
    bridge: HyrakNativeBridgeApi
    updater?: HyrakNativeUpdaterApi
    autoConnect?: HyrakNativeAutoConnectApi
    firmware?: HyrakNativeFirmwareApi
}

declare global {
    interface Window {
        hyrakNative?: HyrakNative
    }
}

export function isDesktopApp(): boolean {
    return typeof window !== 'undefined' && !!window.hyrakNative?.isElectron
}

/** True when this host can run `capability`: the desktop app has all of
 *  them, a partial host only the ones it lists. */
export function hasNativeCapability(capability: string): boolean {
    if (typeof window === 'undefined' || !window.hyrakNative) return false
    if (window.hyrakNative.isElectron) return true
    return Array.isArray(window.hyrakNative.capabilities)
        && window.hyrakNative.capabilities.includes(capability)
}

/** The radio video can be pushed to the server over SRT from this host:
 *  the desktop app, or a ground unit whose shell offers the uplink. */
export function hasVideoUplink(): boolean {
    return hasNativeCapability('video-uplink')
}

export function nativeBridge(): HyrakNativeBridgeApi | null {
    return typeof window !== 'undefined' && window.hyrakNative ? window.hyrakNative.bridge : null
}

export function nativeAutoConnect(): HyrakNativeAutoConnectApi | null {
    return typeof window !== 'undefined' ? window.hyrakNative?.autoConnect ?? null : null
}

export function nativeFirmware(): HyrakNativeFirmwareApi | null {
    return typeof window !== 'undefined' ? window.hyrakNative?.firmware ?? null : null
}

export function nativeUpdater(): HyrakNativeUpdaterApi | null {
    return typeof window !== 'undefined' && window.hyrakNative ? (window.hyrakNative.updater ?? null) : null
}
