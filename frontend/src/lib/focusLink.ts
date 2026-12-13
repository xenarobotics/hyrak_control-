/** Fired to open the status bar's link menu (the one place to connect a drone). */
export const FOCUS_LINK_EVENT = 'hyrak-focus-link'

export function focusLink(): void {
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(FOCUS_LINK_EVENT))
}
