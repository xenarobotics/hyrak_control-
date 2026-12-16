'use client'

// Fly's first tab: everything about the drone itself, in the order a flight
// needs it. Readouts, link and devices (or the fleet), the controls that are
// not already on the two bars, then every telemetry value. Replaces the
// separate Data and Log tabs (the log is in the top bar on every page).

import { useEffect, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { OSDBar } from '@/components/osd/OSDBar'
import { DeviceSelector } from '@/components/controls/DeviceSelector'
import { DroneControls } from '@/components/controls/DroneControls'
import { TelemetryPanel } from '@/components/telemetry/TelemetryPanel'
import { SwarmSwitch } from '@/components/swarm/SwarmSwitch'
import { FleetAside } from '@/components/swarm/FleetAside'
import { ViewOnlyFence } from '@/components/layout/ViewOnly'
import { useDroneStore } from '@/store/drone'
import { useSwarmStore } from '@/store/swarm'
import { useAccess } from '@/hooks/useAccess'
import { FOCUS_LINK_EVENT } from '@/lib/focusLink'
import { cn } from '@/lib/utils'
import { FOCUS } from '@/components/controls/flightStyles'

/** A section of a Fly tab that folds: title left, a short state, a chevron. */
export function Fold({ title, hint, open, onToggle, children }: {
    title: string; hint?: string; open: boolean; onToggle: () => void; children: React.ReactNode
}) {
    return (
        <section className="border-t border-app-border pt-2">
            <button type="button" onClick={onToggle} aria-expanded={open}
                className={cn('-mx-2 flex min-h-10 w-[calc(100%+16px)] items-center gap-2 rounded-[10px] px-2 text-left transition-colors duration-[140ms] hover:bg-app-surface-2', FOCUS)}>
                <span className="shrink-0 text-[14px] font-bold text-app-text">{title}</span>
                {hint && <span className="truncate text-[13px] text-app-text-muted">{hint}</span>}
                <ChevronDown size={16} className={cn('ml-auto shrink-0 text-app-text-muted transition-transform duration-[180ms]', open && 'rotate-180')} />
            </button>
            {open && <div className="pb-2 pt-2 animate-in fade-in-0 duration-200">{children}</div>}
        </section>
    )
}

export function SetupPanel() {
    const linked = useDroneStore(s => s.telemetryStatus) === 'connected'
    const { isCustomer } = useAccess()
    const swarm = useSwarmStore(s => s.enabled) && !isCustomer
    // The link section follows the link (open until a drone is connected)
    // until the pilot folds or opens it.
    const [linkPinned, setLinkPinned] = useState<boolean | null>(null)
    const linkOpen = linkPinned ?? !linked
    const [allOpen, setAllOpen] = useState(false)
    useEffect(() => {
        const show = () => setLinkPinned(true)
        window.addEventListener(FOCUS_LINK_EVENT, show)
        return () => window.removeEventListener(FOCUS_LINK_EVENT, show)
    }, [])
    return (
        <>
            <OSDBar />
            {!isCustomer && <SwarmSwitch mounted />}
            {swarm
                ? <FleetAside embedded />
                : (
                    <Fold title="Link and devices" hint={linkOpen ? undefined : linked ? 'Connected' : 'Not connected'}
                        open={linkOpen} onToggle={() => setLinkPinned(!linkOpen)}>
                        <DeviceSelector />
                    </Fold>
                )}
            {/* Mode, arm and take off are on the bars for a single drone;
                here they would be a second set of the same buttons. */}
            <div className={cn('border-t border-app-border', swarm ? 'pt-4' : 'pt-2')}>
                <ViewOnlyFence><DroneControls barsHaveBasics /></ViewOnlyFence>
            </div>
            <Fold title="All telemetry" open={allOpen} onToggle={() => setAllOpen(o => !o)}>
                <TelemetryPanel />
            </Fold>
        </>
    )
}
