// What to offer the pilot right now. Every line here is one the server's
// built-in planner understands without Claude (backend/app/copilot/planner.py),
// and none is offered when it could only be refused: no "Land" on the ground,
// no "Count the people" without a picture.

import { useDroneStore } from '@/store/drone'
import { useWebRTCContext } from '@/contexts/WebRTCContext'
import { useCopilotStore, isFollowMe } from '@/lib/copilot'
import { useShallow } from 'zustand/react/shallow'

export interface Situation {
    linked: boolean
    inAir: boolean
    video: boolean
    mode: string
    /** The box the pilot tapped, or the one being followed. */
    selected: number | null
    vehicle: boolean
    task: 'follow' | 'other' | null
}

export function suggestionsFor(s: Situation): string[] {
    const out: string[] = []
    if (s.task) out.push(s.task === 'follow' ? 'Stop following' : 'Hold')
    if (s.video && s.selected !== null && !s.task) {
        const who = s.vehicle ? `vehicle ${s.selected}` : `person ${s.selected}`
        if (s.linked && s.inAir) out.push(`Follow ${who}`)
        out.push(`Track ${who}`)
    }
    if (s.video) out.push('What do you see?', s.mode === 'traffic-management' ? 'Count the cars' : 'Count the people')
    if (s.linked && s.inAir) {
        if (!s.task) out.push('Hold')
        out.push('Go up 5 metres', 'Orbit here at 20 metres radius', 'Come home', 'Land')
    } else if (s.linked) out.push('Take off to 10 metres')
    if (s.linked) out.push('Battery?')
    return out.slice(0, 6)
}

export function useSuggestions(): string[] {
    const { isStreaming } = useWebRTCContext()
    const task = useCopilotStore(s => s.task)
    const now = useDroneStore(useShallow(s => ({
        linked: s.telemetryStatus === 'connected',
        inAir: !!s.telemetry?.flight_mode?.is_in_air,
        mode: String(s.mode),
        // The trackers that give a box a number Copilot can act on
        // (NUMBER_MODES in backend/app/copilot/service.py).
        selected: s.mode === 'human-tracking' ? s.cvResults?.selected_id ?? null
            : s.mode === 'person-tracking' ? s.cvResults?.target_id ?? null
                : s.mode === 'traffic-management' ? s.cvResults?.locked_track_id ?? null : null,
        vehicle: s.mode === 'traffic-management' && s.cvResults?.locked_kind !== 'person',
    })))
    return suggestionsFor({
        ...now, video: isStreaming,
        task: !task ? null : isFollowMe(task) || /^(follow|track)/i.test(task.kind) ? 'follow' : 'other',
    })
}
