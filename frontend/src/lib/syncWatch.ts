'use client'

// Is the frame-synced picture really on screen? The delayed copy
// (lib/frameSync.ts) goes camera -> processor -> copy -> generator -> <video>,
// and on some devices one of those steps gives nothing or gives black while
// every call succeeds. Seen on an Android tablet: boxes over a black picture.
// The pilot needs the picture more than boxes on their exact frame, so this
// watches what the <video> presents and calls `onFail` once when it is wrong.
//
//   nothing presented for STALL_MS while the camera track is live
//   black for BLACK_STRIKES looks while the camera itself is not black
//
// "Black" is always judged against the camera played directly, so a dark
// scene or a covered lens is never mistaken for a broken pipeline.

const LOOK_MS = 400
const STALL_MS = 2000
const BLACK_STRIKES = 3
const BLACK_MAX = 12        // brightest sample of a picture that shows nothing
const LIT_MIN = 40          // brightest sample of a camera that sees something

let ctx: CanvasRenderingContext2D | null | undefined

/** Brightest of a 16 x 9 sample of the picture, 0..255; null = cannot tell. */
function brightest(el: HTMLVideoElement): number | null {
    if (el.readyState < 2 || !el.videoWidth) return null
    if (ctx === undefined) {
        const c = document.createElement('canvas')
        c.width = 16; c.height = 9
        ctx = c.getContext('2d', { willReadFrequently: true })
    }
    if (!ctx) return null
    try {
        ctx.drawImage(el, 0, 0, 16, 9)
        const d = ctx.getImageData(0, 0, 16, 9).data
        let max = 0
        for (let i = 0; i < d.length; i += 4) max = Math.max(max, d[i], d[i + 1], d[i + 2])
        return max
    } catch { return null }
}

/** On screen and playing: a hidden or paused <video> presents nothing and
 *  that says nothing about the pipeline. */
function watchable(el: HTMLVideoElement): boolean {
    // Autoplay reads as paused until the first frame: with none yet, that is
    // the fault being looked for, not a pause.
    if (document.hidden || (el.paused && el.readyState >= 2)) return false
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0
        && r.top < window.innerHeight && r.left < window.innerWidth
        && getComputedStyle(el).visibility !== 'hidden'
}

export function watchSyncedVideo(
    el: HTMLVideoElement, camera: MediaStream, onFail: (why: string) => void,
): { presented: () => void; stop: () => void } {
    const track = camera.getVideoTracks()[0]
    let last = performance.now()
    let strikes = 0
    // The camera played directly, only while the picture looks black.
    let direct: HTMLVideoElement | null = null
    const dropDirect = () => { if (direct) { direct.pause(); direct.srcObject = null; direct = null } }

    const stop = () => { clearInterval(timer); dropDirect() }
    const fail = (why: string) => { stop(); onFail(why) }

    const timer = setInterval(() => {
        const now = performance.now()
        if (!watchable(el) || track?.readyState !== 'live' || track.muted || !track.enabled) {
            last = now; strikes = 0; dropDirect()
            return
        }
        if (now - last > STALL_MS) { fail(`no picture for ${Math.round(now - last)} ms`); return }
        const seen = brightest(el)
        if (seen === null) return
        if (seen > BLACK_MAX) { strikes = 0; dropDirect(); return }
        if (!direct) {
            direct = document.createElement('video')
            direct.muted = true; direct.playsInline = true
            direct.srcObject = camera
            void direct.play().catch(() => {})
            return
        }
        const real = brightest(direct)
        if (real === null) return
        strikes = real >= LIT_MIN ? strikes + 1 : 0
        if (strikes >= BLACK_STRIKES) fail('the synced picture is black while the camera is not')
    }, LOOK_MS)

    return { presented: () => { last = performance.now() }, stop }
}
