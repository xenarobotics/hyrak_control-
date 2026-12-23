// What the server's AI found, reduced to boxes for a host that draws them on
// its own picture (the handheld: the unit's live video has no delay, the
// server's processed video had over 2 s on a phone hotspot). Results only,
// never video. Contract: hyrak-ground-unit gui/interact/ARCHITECTURE.md.

import type { CVResult } from '@/types/vision'

export interface NativeDetectionItem {
    /** 0..1 of the frame, top-left origin. */
    x: number; y: number; w: number; h: number
    label: string
    score: number
    id: string | number | null
    kind: 'box'
}

export interface NativeDetections {
    mode: string | null
    label?: string
    seq?: number
    /** The analysed frame's PTS in ms, on the server's copy of the stream. */
    pts?: number | null
    /** How old the frame was when the server sent this, ms (server's estimate). */
    age_ms?: number | null
    width?: number
    height?: number
    items: NativeDetectionItem[]
}

const MAX_ITEMS = 100
const MAX_LABEL = 40
type Box = [number, number, number, number]

/** The handheld message for one cv_results, or null when it has no frame size. */
export function toNativeDetections(r: CVResult, label: string, seq: number): NativeDetections | null {
    const W = r.frame_w, H = r.frame_h
    if (!W || !H) return null
    const items: NativeDetectionItem[] = []
    const add = (box: Box | undefined | null, name: string, score: number | undefined | null, id: string | number | null | undefined) => {
        if (!box || items.length >= MAX_ITEMS) return
        const [x1, y1, x2, y2] = box
        const x = Math.max(0, Math.min(1, x1 / W)), y = Math.max(0, Math.min(1, y1 / H))
        const w = Math.max(0, Math.min(1, x2 / W) - x), h = Math.max(0, Math.min(1, y2 / H) - y)
        if (!(w > 0 && h > 0)) return
        const q = (v: number) => Math.round(v * 1e4) / 1e4
        items.push({ x: q(x), y: q(y), w: q(w), h: q(h), label: (name || 'object').slice(0, MAX_LABEL),
            score: typeof score === 'number' && isFinite(score) ? Math.max(0, Math.min(1, score)) : 1,
            id: id ?? null, kind: 'box' })
    }
    for (const d of r.detections ?? []) add(d.box, d.name, d.score, null)
    for (const p of r.persons ?? []) add(p.box, 'person', p.conf, p.id)
    for (const p of r.people ?? []) add(p.box, 'person', null, p.id)
    for (const v of r.vehicles ?? []) add(v.box, v.plate ? `${v.type} ${v.plate}` : v.type, null, v.vehicle_id ?? v.track_id)
    if (r.copilot_target) add(r.copilot_target.box, r.copilot_target.label, null, 'copilot')
    const age = (r as { capture_age_ms?: number }).capture_age_ms
    return {
        mode: r.mode, label, seq,
        pts: typeof r.pts === 'number' ? Math.round(r.pts / 90) : null,
        age_ms: typeof age === 'number' ? age : null,
        width: W, height: H, items,
    }
}
