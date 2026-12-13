'use client'

// Applies the host shell's scale on every page, sign-in included. Mounted in
// the root layout so it reads the embed query of the very first URL the
// shell opens, before any redirect to /login drops it (the choice is then
// remembered for the tab, see lib/embed.ts).

import { useEffect } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { useEmbed } from '@/lib/embed'
import { applyUiZoom, getUiZoom } from '@/lib/uiPrefs'
import { ROUTE_EVENT, routeChanged, startShellBridge } from '@/lib/shellBridge'

export function EmbedScale() {
    const { embed, scale } = useEmbed()
    useEffect(() => { if (embed) applyUiZoom(getUiZoom()) }, [embed, scale])
    // The shell's loopback socket (on-screen keyboard). No-op without one.
    useEffect(() => (embed ? startShellBridge() : undefined), [embed])
    // The shell switches pages (its own nav) and is told about every change.
    const router = useRouter()
    const pathname = usePathname()
    useEffect(() => {
        if (!embed) return
        const go = (e: Event) => router.push((e as CustomEvent<string>).detail)
        window.addEventListener(ROUTE_EVENT, go)
        return () => window.removeEventListener(ROUTE_EVENT, go)
    }, [embed, router])
    useEffect(() => { if (embed && pathname) routeChanged(pathname) }, [embed, pathname])
    return null
}
