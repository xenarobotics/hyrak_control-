import { hostScale } from '@/lib/embed'
// Interface preferences that are not the colour theme: font family and UI
// scale. Both are DOM-level (an attribute and a zoom style on <html>), so
// they apply to every page without threading a context through the tree -
// and both are re-applied before first paint by the inline script in
// app/layout.tsx, so a reload doesn't flash the defaults.

// The default face is Nunito (docs/DESIGN_SYSTEM.md). 'nunito' stays in the
// type so a preference saved before Nunito became the default still reads,
// but it is the default now, so it is offered once, as "Nunito (default)".
export type UiFont = 'default' | 'geist' | 'system' | 'ubuntu' | 'inter' | 'nunito'
export const UI_FONTS: { value: UiFont; label: string }[] = [
    { value: 'default', label: 'Nunito (default)' },
    { value: 'geist', label: 'Geist' },
    { value: 'inter', label: 'Inter' },
    { value: 'ubuntu', label: 'Ubuntu' },
    { value: 'system', label: 'System' },
]
const LEGACY_FONTS: UiFont[] = ['nunito']

/** Percent. 100 = as designed. The whole interface scales - the request
 *  behind this was "the text is too small", and scaling only the text
 *  breaks every panel that was sized around it. */
export const UI_ZOOMS = [90, 100, 110, 120, 135] as const

export type UiTextSize = 'default' | 'large' | 'xlarge'
export const UI_TEXT_SIZES: { value: UiTextSize; label: string }[] = [
    { value: 'default', label: 'Default' },
    { value: 'large', label: 'Large' },
    { value: 'xlarge', label: 'Extra large' },
]

const FONT_KEY = 'hyrak-ui-font'
const ZOOM_KEY = 'hyrak-ui-zoom'
const TEXTSIZE_KEY = 'hyrak-ui-textsize'

// Every localStorage access is wrapped: a private window, cleared site data
// or a blocked storage policy throws, and a preference read must never take
// the page down with it.
function readKey(key: string): string | null {
    try { return localStorage.getItem(key) } catch { return null }
}
function writeKey(key: string, value: string) {
    try { localStorage.setItem(key, value) } catch { /* not critical */ }
}

export function getUiFont(): UiFont {
    if (typeof window === 'undefined') return 'default'
    const v = readKey(FONT_KEY)
    if (LEGACY_FONTS.includes(v as UiFont)) return 'default'
    return (UI_FONTS.some(f => f.value === v) ? v : 'default') as UiFont
}

export function setUiFont(font: UiFont) {
    writeKey(FONT_KEY, font)
    applyUiFont(font)
}

export function applyUiFont(font: UiFont) {
    const d = document.documentElement
    if (font === 'default') delete d.dataset.font
    else d.dataset.font = font
}

export function getUiZoom(): number {
    if (typeof window === 'undefined') return 100
    const v = Number(readKey(ZOOM_KEY))
    return UI_ZOOMS.includes(v as (typeof UI_ZOOMS)[number]) ? v : 100
}

export function setUiZoom(pct: number) {
    writeKey(ZOOM_KEY, String(pct))
    applyUiZoom(pct)
}

export function applyUiZoom(pct: number) {
    // CSS zoom on the root: standardised in 2024, supported by Chromium,
    // Firefox 126+ and Safari - and unlike a font-size hack it scales the
    // panels WITH the text, which is what "make everything bigger" means.
    const root = document.documentElement
    const host = hostScale()
    if (host > 1) {
        // A host shell asked for its own factor (see lib/embed). It is NOT
        // put on the root: on the handheld panel a zoomed map was imprecise
        // under the finger (owner's test, 2026-12-13). The stylesheet zooms
        // everything except the map canvases (html.hy-host-scaled).
        root.classList.add('hy-host-scaled')
        root.style.setProperty('--host-scale', String((pct / 100) * host))
        root.style.zoom = ''
        return
    }
    root.classList.remove('hy-host-scaled')
    root.style.zoom = pct === 100 ? '' : String(pct / 100)
}

export function getUiTextSize(): UiTextSize {
    if (typeof window === 'undefined') return 'default'
    const v = readKey(TEXTSIZE_KEY)
    return (UI_TEXT_SIZES.some(t => t.value === v) ? v : 'default') as UiTextSize
}

export function setUiTextSize(size: UiTextSize) {
    writeKey(TEXTSIZE_KEY, size)
    applyUiTextSize(size)
}

export function applyUiTextSize(size: UiTextSize) {
    const d = document.documentElement
    if (size === 'default') delete d.dataset.fontsize
    else d.dataset.fontsize = size
}


// -- Interface mode ------------------------------------------------------------
// normal: the plain-language flight screen anyone can use (opt-in, still
//         being refined).
// dev:    the full engineering interface (every tab, panel and readout) -
//         the default.
export type UiMode = 'normal' | 'dev'
const MODE_KEY = 'hyrak-ui-mode'
export const UI_MODE_EVENT = 'hyrak-ui-mode-change'

export function getUiMode(): UiMode {
    if (typeof window === 'undefined') return 'dev'
    return readKey(MODE_KEY) === 'normal' ? 'normal' : 'dev'
}

export function setUiMode(mode: UiMode) {
    writeKey(MODE_KEY, mode)
    window.dispatchEvent(new CustomEvent(UI_MODE_EVENT, { detail: mode }))
}
