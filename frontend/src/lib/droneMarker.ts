/**
 * The drone's marker, the same in the 2D and the 3D map: a red arrowhead that
 * points where the drone points, cased in white, on a dark disc with a white
 * ring, so it reads on pale concrete as well as on dark trees.
 */
export function droneMarkerSvg(size: number): string {
  const arrow = 'M0-19 L14 14 L0 7 L-14 14Z'
  return `<svg width="${size}" height="${size}" viewBox="-30 -30 60 60" aria-hidden="true" style="display:block;overflow:visible">
    <circle r="27" fill="rgba(15,23,42,.45)" stroke="rgba(15,23,42,.7)" stroke-width="5"/>
    <circle r="27" fill="none" stroke="#fff" stroke-width="2.5"/>
    <path d="${arrow}" fill="none" stroke="#fff" stroke-width="6" stroke-linejoin="round"/>
    <path d="${arrow}" fill="#dc2626" stroke="#dc2626" stroke-width="1" stroke-linejoin="round"/>
  </svg>`
}
