'use client'

// The handheld (Hyrak Interact) gives voice to the AI page: it records only
// while its button is held and shows the plan cards itself. This page opens
// the Copilot feed and hands the unit window.hyrakCopilot (contract:
// hyrak-ground-unit gui/interact/ARCHITECTURE.md, "Voice"). It never records
// or speaks by itself: replies are read out by the unit, not here.

import { useEffect } from 'react'
import {
    useCopilotStore, ensureCopilotFeed, setCopilotEnabled, sendCopilotAudio, confirmCard, holdCopilotSilent,
    type CopilotClipExtra,
} from '@/lib/copilot'
import { getSocket } from '@/lib/socket'
import { hasNativeCapability } from '@/lib/nativeBridge'

export interface HyrakCopilotHook {
    store: typeof useCopilotStore
    connected: () => boolean
    setEnabled: (enabled: boolean) => void
    sendAudio: (audio: ArrayBuffer, mime: string, extra?: CopilotClipExtra) => boolean
    confirm: (token: string, accept: boolean) => void
}

declare global {
    interface Window { hyrakCopilot?: HyrakCopilotHook }
}

export function useNativeCopilot(): void {
    useEffect(() => {
        if (!hasNativeCapability('copilot')) return
        const release = holdCopilotSilent()
        ensureCopilotFeed()
        const hook: HyrakCopilotHook = {
            store: useCopilotStore,
            connected: () => getSocket().connected,
            setEnabled: setCopilotEnabled,
            sendAudio: sendCopilotAudio,
            confirm: confirmCard,
        }
        window.hyrakCopilot = hook
        return () => {
            release()
            if (window.hyrakCopilot === hook) delete window.hyrakCopilot
        }
    }, [])
}
