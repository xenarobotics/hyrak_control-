import { useDroneStore } from '@/store/drone'
import { useMissionStore } from '@/store/mission'
import { useSwarmStore } from '@/store/swarm'

/** Further away than this, the plan is for another place. */
const NEAR_M = 2000

/**
 * A tap on an empty spot of the map (2D and 3D). The first point of an empty
 * plan also sets the take-off point where the drone stands, as one step to
 * undo. Not in the air: the drone has taken off already, and the plan would
 * send it back down to the take-off height.
 */
export function tapWaypoint(lat: number, lng: number) {
  const plan = useMissionStore.getState()
  const { telemetry: t, telemetryStatus } = useDroneStore.getState()
  const p = t?.position
  const ready = plan.waypoints.length === 0 && !useSwarmStore.getState().enabled
    && telemetryStatus === 'connected' && p && p.latitude_deg !== 0
    && (t.gps?.fix_type ?? 0) >= 3 && !t.flight_mode?.is_in_air
  if (ready) {
    const m = Math.hypot(lat - p.latitude_deg, (lng - p.longitude_deg) * Math.cos(lat * Math.PI / 180)) * 111_320
    if (m < NEAR_M) { plan.startPlan({ lat: p.latitude_deg, lng: p.longitude_deg }, m > 2 ? { lat, lng } : null); return }
  }
  plan.addWaypoint(lat, lng)
}
