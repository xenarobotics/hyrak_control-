'use client'

// Hands every AI result to a host that draws the boxes itself
// (hyrakNative.detections, capability 'overlay'), and one empty message when
// the model stops or the page goes. See lib/nativeDetections.ts.

import { useEffect, useRef } from 'react'
import { useDroneStore } from '@/store/drone'
import { hasNativeCapability } from '@/lib/nativeBridge'
import { toNativeDetections, type NativeDetections } from '@/lib/nativeDetections'

function send(msg: NativeDetections): void {
    try { window.hyrakNative?.detections?.(msg) } catch { /* the host's problem, not the page's */ }
}

export function useNativeDetections(label: string, streaming: boolean): void {
    const labelRef = useRef(label)
    const streamingRef = useRef(streaming)
    const clearRef = useRef<() => void>(() => {})
    useEffect(() => { labelRef.current = label }, [label])
    useEffect(() => {
        streamingRef.current = streaming
        if (!streaming) clearRef.current()
    }, [streaming])
    useEffect(() => {
        if (!hasNativeCapability('overlay')) return
        let seq = 0
        let live = false
        const clear = () => { if (live) { live = false; send({ mode: null, items: [] }) } }
        clearRef.current = clear
        const unsub = useDroneStore.subscribe((s, prev) => {
            if (s.mode === 'manual-control' || !streamingRef.current) { clear(); return }
            const r = s.cvResults
            if (!r || r === prev.cvResults) return
            const msg = toNativeDetections(r, labelRef.current, ++seq)
            if (msg) { live = true; send(msg) }
        })
        return () => { unsub(); clear(); clearRef.current = () => {} }
    }, [])
}
