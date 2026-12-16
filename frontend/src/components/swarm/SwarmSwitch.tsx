'use client'

// The swarm switch (staff only). With swarm on, the fleet list takes the
// place of the device pickers and the map shows the whole fleet.

import { useSwarmStore } from '@/store/swarm'
import { cn } from '@/lib/utils'
import { FOCUS } from '@/components/controls/flightStyles'

export function SwarmSwitch({ mounted }: { mounted: boolean }) {
    const swarmEnabled = useSwarmStore(s => s.enabled)
    const setSwarmEnabled = useSwarmStore(s => s.setEnabled)
    const on = mounted && swarmEnabled
    return (
        <div className="flex items-center justify-between gap-3">
            <span id="swarm-switch-label" className="text-[14px] font-bold text-app-text">Swarm</span>
            <button
                onClick={() => setSwarmEnabled(!swarmEnabled)}
                role="switch" aria-checked={on} aria-labelledby="swarm-switch-label"
                title={on ? 'Turn swarm off' : 'Turn swarm on'}
                className={cn('relative h-[26px] w-11 shrink-0 rounded-full transition-colors duration-[var(--dur)]',
                    'after:absolute after:-inset-1.5 after:content-[""]', FOCUS,
                    on ? 'bg-app-accent' : 'bg-app-surface-2 shadow-[inset_0_0_0_1px_hsl(var(--app-border-strong))]')}>
                <span className={cn('absolute left-0 top-1/2 h-5 w-5 -translate-y-1/2 rounded-full shadow-md transition-transform duration-[var(--dur)]',
                    on ? 'translate-x-[21px] bg-white' : 'translate-x-[3px] bg-app-text-muted')} />
            </button>
        </div>
    )
}
