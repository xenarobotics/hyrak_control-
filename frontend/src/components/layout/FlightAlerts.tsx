'use client'

// What is wrong with the drone right now, in a row of its own under the status
// bar. It was a chip among the bar's readings, which scroll sideways: at every
// width up to 1440 px the warning sat outside the visible part. Its own row
// cannot be scrolled away or squeezed out, on any page or screen size.

import { useEffect, useRef } from 'react'
import { TriangleAlert } from 'lucide-react'
import { useDroneStore } from '@/store/drone'

export function FlightAlerts() {
    const flight = useDroneStore(s => s.telemetry?.flight_warning ?? null)
    const altitude = useDroneStore(s => s.telemetry?.altitude_warning ?? null)
    const lines = [flight, altitude].filter((l): l is string => !!l)
    const ref = useRef<HTMLDivElement>(null)

    // The zone and takeover banners float just under the bar: move them down
    // by whatever this takes (a long line wraps on a narrow screen).
    useEffect(() => {
        const el = ref.current
        if (!el) return
        const root = document.documentElement
        const ro = new ResizeObserver(() => root.style.setProperty('--flight-alerts-h', `${el.offsetHeight}px`))
        ro.observe(el)
        return () => { ro.disconnect(); root.style.removeProperty('--flight-alerts-h') }
    }, [])

    // Always in the page, so a screen reader announces a line when it appears.
    return (
        <div ref={ref} role="status" className="relative z-[1500] shrink-0">
            {lines.map(line => (
                <div key={line}
                    className="flex min-h-9 items-center justify-center gap-2 px-3 py-1.5 bg-app-danger text-[hsl(var(--app-bg))] text-[14px] leading-snug font-bold tabular-nums">
                    <TriangleAlert size={16} className="shrink-0" aria-hidden />
                    <span className="min-w-0">{line}</span>
                </div>
            ))}
        </div>
    )
}
