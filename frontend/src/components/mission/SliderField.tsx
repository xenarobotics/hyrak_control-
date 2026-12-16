'use client'

import { useRef, useState } from 'react'
import { NumberInput } from '@/components/ui/number-input'
import { FOCUS, INPUT } from '@/components/mission/ui'
import { cn } from '@/lib/utils'

/** A labelled number with a slider under it. The slider covers the everyday
 *  range; the field takes anything up to the limits. A slider drag is one
 *  change, made when it is let go. */
export function SliderField({ label, value, unit, slider, limits, step, onChange }: {
  label: string
  value: number
  unit: string
  slider: readonly [number, number]
  limits: readonly [number, number]
  step: number
  onChange: (v: number) => void
}) {
  const [drag, setDrag] = useState<number | null>(null)
  const held = useRef(false)
  const shown = drag ?? value
  const release = () => {
    held.current = false
    if (drag !== null && drag !== value) onChange(drag)
    setDrag(null)
  }
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[13px] font-semibold text-app-text">{label}</span>
        <div className="flex items-center gap-1">
          <NumberInput value={shown} onCommit={onChange} min={limits[0]} max={limits[1]} step={step}
            aria-label={`${label} (${unit})`}
            className={cn(INPUT, 'w-16 text-right font-bold')} />
          <span className="text-xs font-semibold w-7 text-app-text-muted">{unit}</span>
        </div>
      </div>
      <input
        type="range"
        min={Math.min(slider[0], value)}
        max={Math.max(slider[1], value)}
        step={step}
        value={shown}
        aria-label={label}
        onPointerDown={() => { held.current = true }}
        onPointerUp={release}
        onPointerCancel={release}
        onBlur={release}
        onChange={e => {
          const v = Number(e.target.value)
          if (held.current) setDrag(v)
          else onChange(v)
        }}
        className={cn('w-full h-5 cursor-pointer rounded-full', FOCUS)}
        style={{ accentColor: 'var(--app-accent)' }}
      />
    </div>
  )
}
