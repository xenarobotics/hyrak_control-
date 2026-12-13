'use client'

// Embed mode: the page runs inside another shell that already draws the
// navigation and the status bar (the handheld's native Hyrak Interact shell
// places these pages in a window under its own bar). The shell opens the
// page with ?embed=1&device=handheld; that is remembered for the tab so
// in-app navigation keeps it.
//
// In embed mode the rail and the top bar are not drawn, so Hold, Return,
// Land, Kill, the mode picker and the link chip are NOT on the page. The
// host shell must carry them.

import { useSyncExternalStore } from 'react'

const KEY = 'hyrak-embed'

export type EmbedInfo = { embed: boolean; device: string | null }
const OFF: EmbedInfo = { embed: false, device: null }
let cached: EmbedInfo | null = null

// Embed mode removes the bar that holds Hold, Return, Land and Kill, so a
// link must not be able to switch it on for an operator on the public site.
// It is honoured only when the page is served from this same machine, which
// is how the handheld's shell loads it (from the unit's own core). The
// socket handshake with the shell replaces this check when it exists.
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

function read(): EmbedInfo {
    if (cached) return cached
    try {
        if (!LOCAL_HOSTS.has(window.location.hostname)) {
            sessionStorage.removeItem(KEY)
            return (cached = OFF)
        }
        const q = new URLSearchParams(window.location.search)
        if (q.get('embed') === '1') {
            cached = { embed: true, device: q.get('device') }
            sessionStorage.setItem(KEY, JSON.stringify(cached))
            return cached
        }
        const saved = sessionStorage.getItem(KEY)
        cached = saved ? (JSON.parse(saved) as EmbedInfo) : OFF
    } catch {
        cached = OFF
    }
    return cached
}

const subscribe = () => () => {}

/** Whether a host shell draws the navigation and status bar for this page. */
export function useEmbed(): EmbedInfo {
    return useSyncExternalStore(subscribe, read, () => OFF)
}

/** The handheld's GPU and thermals are tight: heavy views use lighter
 *  settings there. Not a hook; safe to call inside effects. */
export function isHandheld(): boolean {
    return typeof window !== 'undefined' && read().embed && read().device === 'handheld'
}
