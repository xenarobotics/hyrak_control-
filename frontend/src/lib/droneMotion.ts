/**
 * One smooth position for the drone, made from telemetry that arrives in
 * steps. Every new fix is reached over about the time fixes take to arrive,
 * then eased, so the picture runs about a quarter of a second behind.
 * For drawing only: never use it for a reading or a command.
 */
export interface DronePose { lat: number; lng: number; rel: number; heading: number }

const M = 111_320
const TAU = 0.12                       // s, the easing on top of the glide

const metres = (a: DronePose, b: DronePose) => Math.hypot(
  (a.lat - b.lat) * M, (a.lng - b.lng) * M * Math.cos(a.lat * Math.PI / 180), a.rel - b.rel)

const mix = (a: DronePose, b: DronePose, k: number): DronePose => ({
  lat: a.lat + (b.lat - a.lat) * k, lng: a.lng + (b.lng - a.lng) * k,
  rel: a.rel + (b.rel - a.rel) * k, heading: a.heading + (b.heading - a.heading) * k,
})

export class DroneMotion {
  /** Where to draw the drone now; null before the first fix. Its heading may
   *  run past 360: it never jumps. */
  pose: DronePose | null = null
  private from!: DronePose
  private to!: DronePose
  private at = 0
  private span = 250
  private every = 250

  /** A new fix, at `now` in ms. */
  push(fix: DronePose, now: number) {
    if (!this.pose || metres(this.to, fix) > 150) {      // the first one, or another place: no glide
      this.pose = this.from = this.to = { ...fix }
      this.at = now
      return
    }
    const turn = ((fix.heading - this.to.heading) % 360 + 540) % 360 - 180
    // Less than this is noise: standing still, the map can stop drawing.
    if (metres(this.to, fix) < 0.05 && Math.abs(turn) < 0.3) return
    const gap = now - this.at
    if (gap < 1500) this.every += (Math.max(40, gap) - this.every) * 0.25
    this.from = this.glide(now)
    this.to = { ...fix, heading: this.to.heading + turn }
    this.at = now
    this.span = Math.min(800, Math.max(80, this.every * 1.15))
  }

  private glide(now: number) {
    return mix(this.from, this.to, Math.min(1, (now - this.at) / this.span))
  }

  /** Move on by `dt` seconds. False once the drone stands still. */
  step(now: number, dt: number): boolean {
    if (!this.pose) return false
    const goal = this.glide(now)
    const left = metres(this.pose, this.to)
    const turn = Math.abs(this.pose.heading - this.to.heading)
    if (left === 0 && turn === 0) return false
    this.pose = left < 0.005 && turn < 0.02 ? { ...this.to } : mix(this.pose, goal, 1 - Math.exp(-dt / TAU))
    return true
  }
}
