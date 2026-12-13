'use client'

// The page's side of the handheld shell's loopback socket (Hyrak Interact).
// First use: Interact's own on-screen keyboard on these pages.
//
// The shell opens the tab with ?embed=1&device=handheld&scale=2&bridge=<port>
// &token=<hex>; without bridge and token this does nothing (desktop, browser).
//
// Page to shell:  hello {token} | wantsKeyboard {kind, label, enter} | keyboardDone
//                 route {path}   (after every page change)
// Shell to page:  ready | text {text} | key {key: Backspace|Enter|Tab} | hide
//                 route {path}   (switch page; only the paths in ROUTES)
//
// What is typed (passwords included) only crosses this loopback socket and is
// never logged here.

import { shellBridge } from '@/lib/embed'

type Enter = 'next' | 'go' | 'done'
type Kind = 'text' | 'password' | 'email' | 'number'

const TEXT_TYPES = new Set(['text', 'search', 'email', 'password', 'number', 'tel', 'url', ''])
const RECONNECT_MS = 2000

/** Pages the shell may switch to. Fly is native on the handheld. */
export const ROUTES = ['/mission', '/modules', '/telemetry', '/settings', '/account']
export const ROUTE_EVENT = 'hyrak-shell-route'

export function allowedRoute(path: unknown): path is string {
    if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) return false
    const bare = path.split(/[?#]/)[0]
    return ROUTES.some(r => bare === r || bare.startsWith(r + '/'))
}

// The live socket's sender, for routeChanged() below.
let sendFn: ((msg: object) => void) | null = null
let lastPath: string | null = null

/** Tell the shell which page is showing (it highlights its own nav). */
export function routeChanged(path: string) {
    lastPath = path
    sendFn?.({ t: 'route', path })
}
const DONE_DEBOUNCE_MS = 100

function editable(el: Element | null): el is HTMLInputElement | HTMLTextAreaElement | HTMLElement {
    if (!el) return false
    if (el instanceof HTMLTextAreaElement) return !el.disabled && !el.readOnly
    if (el instanceof HTMLInputElement) return TEXT_TYPES.has(el.type) && !el.disabled && !el.readOnly
    return el instanceof HTMLElement && el.isContentEditable
}

function kindOf(el: Element): Kind {
    if (el instanceof HTMLInputElement) {
        if (el.type === 'password') return 'password'
        if (el.type === 'email') return 'email'
        if (el.type === 'number' || el.inputMode === 'numeric' || el.inputMode === 'decimal') return 'number'
    }
    return 'text'
}

function labelOf(el: Element): string {
    const aria = el.getAttribute('aria-label')
    if (aria) return aria
    const by = el.getAttribute('aria-labelledby')
    if (by) {
        const t = by.split(/\s+/).map(id => document.getElementById(id)?.textContent ?? '').join(' ').trim()
        if (t) return t
    }
    if ((el as HTMLInputElement).labels?.[0]?.textContent) return (el as HTMLInputElement).labels![0].textContent!.trim()
    return el.getAttribute('placeholder') || el.getAttribute('name') || ''
}

/** Editable fields after `el` in its form, in document order. */
function nextField(el: Element): HTMLElement | null {
    const scope = (el as HTMLInputElement).form ?? el.closest('form') ?? document.body
    const all = Array.from(scope.querySelectorAll('input, textarea, [contenteditable="true"]'))
        .filter(e => editable(e) && (e as HTMLElement).offsetParent !== null) as HTMLElement[]
    const i = all.indexOf(el as HTMLElement)
    return i >= 0 && i + 1 < all.length ? all[i + 1] : null
}

function enterOf(el: Element): Enter {
    if (el instanceof HTMLTextAreaElement) return 'done'
    const form = (el as HTMLInputElement).form
    if (!form) return 'done'
    return nextField(el) ? 'next' : 'go'
}

// Tapping Interact's keyboard moves window focus to the shell, so these run
// while this page has no window focus. The field is still
// document.activeElement; execCommand may refuse without focus, so the
// fallbacks edit the value directly and fire the input event React needs.

type Field = HTMLInputElement | HTMLTextAreaElement

function isField(el: HTMLElement): el is Field {
    return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
}

/** Edit [start, end) to `text` and leave the caret after it. Number inputs
 *  have no selection API, so their edit goes at the end. */
function splice(el: Field, text: string, back = 0) {
    let start: number | null = null
    let end: number | null = null
    try { start = el.selectionStart; end = el.selectionEnd } catch { /* number input */ }
    const v = el.value
    if (start == null || end == null) { start = v.length; end = v.length }
    if (back && start === end) start = Math.max(0, start - back)
    const next = v.slice(0, start) + text + v.slice(end)
    // The native setter, not el.value =, so React's value tracker sees a change.
    const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, next)
    const caret = start + text.length
    try { el.setSelectionRange(caret, caret) } catch { /* number input */ }
    el.dispatchEvent(new Event('input', { bubbles: true }))
}

/** Insert text at the caret so React's controlled inputs see a real input event. */
function insert(el: HTMLElement, text: string) {
    if (document.hasFocus() && document.execCommand('insertText', false, text)) return
    if (isField(el)) splice(el, text)
}

function backspace(el: HTMLElement) {
    if (document.hasFocus() && document.execCommand('delete', false)) return
    if (isField(el)) splice(el, '', 1)
}

function enter(el: HTMLElement) {
    if (el instanceof HTMLTextAreaElement) { insert(el, '\n'); return }
    const how = enterOf(el)
    if (how === 'next') { nextField(el)?.focus(); return }
    if (how === 'go') {
        const form = (el as HTMLInputElement).form
        if (form) { form.requestSubmit(); return }
    }
    el.blur()
}

/** Start the bridge once per tab. Returns a stop function (for tests and HMR). */
export function startShellBridge(): () => void {
    const cfg = shellBridge()
    if (!cfg) return () => {}

    let ws: WebSocket | null = null
    let ready = false
    let stopped = false
    let retry: ReturnType<typeof setTimeout> | null = null
    let doneTimer: ReturnType<typeof setTimeout> | null = null

    const send = (msg: object) => {
        if (ws && ready && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg))
    }
    const focused = (): HTMLElement | null => {
        const a = document.activeElement
        return editable(a) ? (a as HTMLElement) : null
    }
    const announce = (el: Element) =>
        send({ t: 'wantsKeyboard', kind: kindOf(el), label: labelOf(el).slice(0, 80), enter: enterOf(el) })

    const connect = () => {
        if (stopped) return
        ready = false
        try {
            ws = new WebSocket(`ws://127.0.0.1:${cfg.port}/`)
        } catch {
            retry = setTimeout(connect, RECONNECT_MS)
            return
        }
        ws.onopen = () => ws?.send(JSON.stringify({ t: 'hello', token: cfg.token }))
        ws.onmessage = ev => {
            let m: { t?: string; text?: string; key?: string }
            try { m = JSON.parse(String(ev.data)) } catch { return }
            if (m.t === 'ready') {
                ready = true
                if (lastPath) send({ t: 'route', path: lastPath })
                const el = focused()
                if (el) announce(el)          // a field was focused before we connected
                return
            }
            if (!ready) return
            const el = focused()
            if (m.t === 'route') {
                const path = (m as { path?: unknown }).path
                if (allowedRoute(path)) window.dispatchEvent(new CustomEvent(ROUTE_EVENT, { detail: path }))
                return
            }
            if (m.t === 'hide') { el?.blur(); return }
            if (!el) return
            if (m.t === 'text' && typeof m.text === 'string') insert(el, m.text)
            else if (m.t === 'key' && m.key === 'Backspace') backspace(el)
            else if (m.t === 'key' && m.key === 'Enter') enter(el)
            else if (m.t === 'key' && m.key === 'Tab') nextField(el)?.focus()
        }
        ws.onclose = () => {
            ready = false
            ws = null
            if (!stopped) retry = setTimeout(connect, RECONNECT_MS)
        }
        ws.onerror = () => ws?.close()
    }

    const onFocusIn = (e: FocusEvent) => {
        const el = e.target as Element
        if (!editable(el)) return
        if (doneTimer) { clearTimeout(doneTimer); doneTimer = null }
        announce(el)
    }
    const onFocusOut = () => {
        if (doneTimer) clearTimeout(doneTimer)
        doneTimer = setTimeout(() => {
            doneTimer = null
            // The window lost focus to the shell's keyboard: the field is still
            // the active element and the keyboard stays up.
            if (!document.hasFocus()) return
            if (!focused()) send({ t: 'keyboardDone' })
        }, DONE_DEBOUNCE_MS)
    }
    // Focus back from the shell: say again which field is being typed in.
    const onWindowFocus = () => {
        const el = focused()
        if (el) announce(el)
    }
    // The shell shortens the window while the keyboard is up: keep the field in view.
    const onResize = () => focused()?.scrollIntoView({ block: 'center' })

    sendFn = send
    document.addEventListener('focusin', onFocusIn)
    document.addEventListener('focusout', onFocusOut)
    window.addEventListener('resize', onResize)
    window.addEventListener('focus', onWindowFocus)
    connect()

    return () => {
        stopped = true
        sendFn = null
        if (retry) clearTimeout(retry)
        if (doneTimer) clearTimeout(doneTimer)
        document.removeEventListener('focusin', onFocusIn)
        document.removeEventListener('focusout', onFocusOut)
        window.removeEventListener('resize', onResize)
        window.removeEventListener('focus', onWindowFocus)
        ws?.close()
    }
}
