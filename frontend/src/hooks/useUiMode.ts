'use client'

import { useSyncExternalStore } from 'react'
import { setUiMode, UI_MODE_EVENT, type UiMode } from '@/lib/uiPrefs'

function subscribe(onChange: () => void) {
    window.addEventListener(UI_MODE_EVENT, onChange)
    return () => window.removeEventListener(UI_MODE_EVENT, onChange)
}
const serverSnapshot = (): UiMode | null => null
const clientSnapshot = (): UiMode | null => 'dev'

/** The interface mode, live across components. null until hydrated (the
 *  server render cannot read localStorage), so callers render nothing
 *  mode-specific on the first pass instead of flashing the wrong UI. */
export function useUiMode(): [UiMode | null, (m: UiMode) => void] {
    // Redesign 2026-12: one interface for everyone. The Normal / Dev split is
    // gone; callers still ask, and always get the full interface.
    const mode = useSyncExternalStore(subscribe, clientSnapshot, serverSnapshot)
    return [mode, setUiMode]
}
