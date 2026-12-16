'use client'

import { useState, type ComponentProps } from 'react'
import { cn } from '@/lib/utils'

/** A number typed as text and committed on Enter or when the field is left,
 *  so a half-typed number is never used. Empty, unreadable or Escape puts the
 *  old value back; the rest is held to min and max. The arrow keys step it. */
export function NumberInput({ value, onCommit, min = -Infinity, max = Infinity, step = 1, onBlank, onBad, className, ...props }: {
    /** null shows an empty field. */
    value: number | null
    onCommit: (v: number) => void
    min?: number
    max?: number
    step?: number
    /** Empty is a value of its own here (say "no limit"). */
    onBlank?: () => void
    /** For a form with its own Save: text that is not a number stays in the
     *  field and is reported, so Save can refuse it. */
    onBad?: (bad: boolean) => void
} & Omit<ComponentProps<'input'>, 'value' | 'onChange' | 'onBlur' | 'onFocus' | 'onKeyDown' | 'min' | 'max' | 'step' | 'type'>) {
    const [draft, setDraft] = useState<string | null>(null)
    const parsed = Number(draft)
    const clamp = (n: number) => Math.min(max, Math.max(min, n))

    const done = () => { setDraft(null); onBad?.(false) }
    const commit = () => {
        if (draft === null) return
        if (draft.trim() === '') {
            done()
            if (value !== null) onBlank?.()
        } else if (!Number.isFinite(parsed)) {
            if (onBad) onBad(true)
            else done()
        } else {
            done()
            if (clamp(parsed) !== value) onCommit(clamp(parsed))
        }
    }

    return (
        <input {...props} type="text"
            // The decimal keypad on a phone has no minus key.
            inputMode={min >= 0 ? 'decimal' : 'text'} autoComplete="off"
            value={draft ?? (value === null ? '' : String(value))}
            aria-invalid={draft !== null && !Number.isFinite(parsed)}
            onFocus={e => e.currentTarget.select()}
            onChange={e => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={e => {
                if (e.key === 'Enter') e.currentTarget.blur()
                else if (e.key === 'Escape' && draft !== null) { e.preventDefault(); done() }
                else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                    const from = draft === null ? value ?? 0 : parsed
                    if (!Number.isFinite(from)) return
                    e.preventDefault()
                    setDraft(String(Number(clamp(from + (e.key === 'ArrowUp' ? step : -step)).toFixed(7))))
                }
            }}
            className={cn('aria-invalid:border-app-danger', className)} />
    )
}
