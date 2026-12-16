'use client'

// Fly's AI tab. No module running: the model list, one row each, tap to run.
// Running: that module's own panel - the same components the AI page renders
// per mode (its ResultsPanel), so the controls (lock a person, follow,
// thresholds...) behave identically here - with "Change" back to the list.
// The list is the AI page's library (useModelLibrary). It replaced a drawer
// that floated over the picture (2026-12-16): picking a model and using it
// now happen in one place, and nothing covers the video.

import { useState } from 'react'
import Link from 'next/link'
import { ChevronLeft, Loader2, Play, Square } from 'lucide-react'
import { useDroneStore } from '@/store/drone'
import { cn } from '@/lib/utils'
import { FOCUS } from '@/components/controls/flightStyles'
import { panelFor } from '@/components/vision/ModeSelector'
import { useLibraryEntry, useModelAccess, useModelLibrary, type LibraryEntry } from '@/components/models/useModelLibrary'
import { CustomResultsPanel } from '@/components/models/CustomResultsPanel'
import { css as cmCss } from '@/components/models/ui'
import { ModulePerformance } from '@/components/vision/ModulePerformance'
import { MapDetectionsControls } from '@/components/mapdetect/MapDetectionsUi'
import { useLiveSightings } from '@/components/mapdetect/useLiveSightings'
import { useWebRTCContext } from '@/contexts/WebRTCContext'
import { Fold } from './SetupPanel'

function Body({ mode }: { mode: string }) {
    if (mode.startsWith('custom:')) return <div className={cmCss.cm}><CustomResultsPanel mode={mode} /></div>
    return panelFor(mode)
}

// Set once and rarely looked at, so both start folded: what the model found
// and who to follow stay at the top. The hint carries the one thing worth
// seeing while closed.
function MapFold() {
    const s = useLiveSightings()
    const [open, setOpen] = useState(false)
    if (!s.modelRunning) return null
    const placed = s.list.length > 0 ? `${s.list.length} placed` : s.show ? 'Shown' : 'Hidden'
    return (
        <Fold title="On the map" hint={s.recording ? `${placed}, recording` : placed} open={open} onToggle={() => setOpen(v => !v)}>
            <MapDetectionsControls />
        </Fold>
    )
}

function PerformanceFold() {
    const { isStreaming } = useWebRTCContext()
    const fps = useDroneStore(s => s.cvResults?.delivered_fps)
    const [open, setOpen] = useState(false)
    if (!isStreaming) return null
    return (
        <Fold title="Performance" hint={fps ? `${Math.round(fps)} frames a second` : undefined} open={open} onToggle={() => setOpen(v => !v)}>
            <ModulePerformance />
        </Fold>
    )
}

function ModelTile({ m }: { m: LibraryEntry }) {
    const Icon = m.icon
    return (
        <span aria-hidden className="flex size-9 shrink-0 items-center justify-center rounded-[10px]"
            style={{ background: `color-mix(in srgb, ${m.color} 16%, transparent)` }}>
            {/* Mixed toward the text colour so the pale hues hold on white. */}
            <Icon size={18} style={{ color: `color-mix(in srgb, ${m.color} 72%, hsl(var(--app-text)))` }} />
        </span>
    )
}

function ModelRow({ m, active, canRun, onPick }: {
    m: LibraryEntry; active: boolean; canRun: boolean; onPick: () => void
}) {
    const off = m.status !== 'ready' || !canRun
    const line = !canRun ? 'View only' : m.status === 'checking' ? 'Being checked'
        : m.status === 'failed' ? 'Needs attention on the AI page' : active ? 'Running' : m.blurb
    return (
        <button onClick={onPick} disabled={off} aria-pressed={active} title={off ? line : active ? `Open ${m.name}` : `Run ${m.name}`}
            className={cn('group flex w-full min-h-[52px] items-center gap-3 rounded-[12px] px-2 py-1.5 text-left transition-colors duration-[140ms]',
                'disabled:cursor-not-allowed', FOCUS,
                active ? 'bg-app-accent-soft' : 'enabled:hover:bg-app-surface-2')}>
            <ModelTile m={m} />
            <span className="flex min-w-0 flex-1 flex-col">
                <span className={cn('truncate text-[14px] font-bold leading-tight', off ? 'text-app-text-muted' : 'text-app-text')}>{m.name}</span>
                <span className={cn('truncate text-[13px]', active ? 'text-app-selected-ink font-semibold' : 'text-app-text-muted')}>{line}</span>
            </span>
            {m.status === 'checking'
                ? <Loader2 size={15} className="mr-1 shrink-0 animate-spin text-app-text-muted motion-reduce:animate-none" />
                : !off && !active && <Play size={15} aria-hidden className="mr-1 shrink-0 text-app-text-subtle transition-colors duration-[140ms] group-hover:text-app-selected-ink" />}
        </button>
    )
}

function ModelPicker({ mode, onPick }: { mode: string; onPick: (m: string) => void }) {
    const { entries } = useModelLibrary()
    const { canRun } = useModelAccess()
    const groups = [
        { title: null, list: entries.filter(e => e.group === 'hyrak') },
        { title: 'Our models', list: entries.filter(e => e.group === 'ours') },
    ].filter(g => g.list.length > 0)
    return (
        <div className="-mx-2 flex flex-col gap-3">
            {groups.map(g => (
                <div key={g.title ?? 'hyrak'} role="group" aria-label={g.title ?? 'Hyrak models'} className="flex flex-col gap-0.5">
                    {g.title && <span className="px-2 pb-0.5 text-[13px] font-semibold text-app-text-muted">{g.title}</span>}
                    {g.list.map(m => <ModelRow key={m.key} m={m} active={m.mode === mode} canRun={canRun} onPick={() => onPick(m.mode)} />)}
                </div>
            ))}
            <Link href="/modules" className={cn('mx-2 self-start rounded-sm text-[13px] font-semibold text-app-selected-ink hover:underline', FOCUS)}>
                Add or manage models</Link>
        </div>
    )
}

export function AiPanel({ onRun, onStop }: { onRun: (mode: string) => void; onStop: () => void }) {
    const mode = useDroneStore(s => s.mode)
    const m = useLibraryEntry(mode)
    const [picking, setPicking] = useState(false)

    if (!m || picking) {
        return (
            <>
                <div className="flex min-h-9 items-center gap-2">
                    {m && (
                        <button onClick={() => setPicking(false)} aria-label={`Back to ${m.name}`} title={`Back to ${m.name}`}
                            className="hy-pill !w-9 !px-0"><ChevronLeft size={16} /></button>
                    )}
                    <h2 className="text-[16px] font-bold text-app-text">{m ? 'Change model' : 'Pick a model'}</h2>
                </div>
                <ModelPicker mode={mode} onPick={next => { setPicking(false); if (next !== mode) onRun(next) }} />
            </>
        )
    }
    return (
        <>
            <div className="flex items-center gap-3">
                <ModelTile m={m} />
                <div className="min-w-0 flex-1">
                    <h2 className="truncate text-[16px] font-bold leading-tight text-app-text">{m.name}</h2>
                    <button onClick={() => setPicking(true)}
                        className={cn('rounded-sm text-[13px] font-semibold text-app-selected-ink hover:underline', FOCUS)}>
                        Change model</button>
                </div>
                <button onClick={onStop} title={`Stop ${m.name}`} data-tone="danger" className="hy-pill shrink-0">
                    <Square size={12} className="fill-current" /> Stop</button>
            </div>
            <Body mode={mode} />
            <MapFold />
            <PerformanceFold />
        </>
    )
}
