import type { Activity, ActivityLoops, LngLat } from '../core/types';
import { trackOf } from './geojson';

/**
 * Working out which run a tap on the map means. Done in plain geometry rather than by asking the
 * renderer, so it does not depend on what happens to be drawn.
 */

const RAD = Math.PI / 180;
const M_PER_DEG = 111_195;

function pointInRing(p: LngLat, ring: readonly LngLat[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i]!;
    const b = ring[j]!;
    if (
      a[1] > p[1] !== b[1] > p[1] &&
      p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]
    ) {
      inside = !inside;
    }
  }
  return inside;
}

export function pointInPolygon(p: LngLat, polygon: readonly (readonly LngLat[])[]): boolean {
  if (!polygon.length || !pointInRing(p, polygon[0]!)) return false;
  for (let h = 1; h < polygon.length; h++) if (pointInRing(p, polygon[h]!)) return false;
  return true;
}

/** Distance in metres from `p` to the polyline, on a flat map centred on `p`. */
function distanceToLineM(p: LngLat, line: readonly LngLat[], kx: number): number {
  let best = Infinity;
  let ax = (line[0]![0] - p[0]) * kx;
  let ay = (line[0]![1] - p[1]) * M_PER_DEG;
  for (let i = 1; i < line.length; i++) {
    const bx = (line[i]![0] - p[0]) * kx;
    const by = (line[i]![1] - p[1]) * M_PER_DEG;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
    const d = Math.hypot(ax + t * dx, ay + t * dy);
    if (d < best) best = d;
    ax = bx;
    ay = by;
  }
  return best;
}

/**
 * Runs under the tapped point, best guess first: runs whose route passes within `toleranceM`
 * (nearest first), then runs with a loop around the point (smallest loop first, as the most
 * specific). Tapping the same spot again can walk down this list.
 */
export function runsAt(
  point: LngLat,
  toleranceM: number,
  activities: readonly Activity[],
  loops: ReadonlyMap<string, ActivityLoops>,
): string[] {
  // Longitudes of drawn tracks are continuous; bring the tap into the usual range for comparison.
  const p: LngLat = [((((point[0] + 180) % 360) + 360) % 360) - 180, point[1]];
  const kx = M_PER_DEG * Math.cos(p[1] * RAD);
  // A tolerance that is not a number matches no route, but loops around the point still count.
  const reach = Number.isFinite(toleranceM) ? Math.max(0, toleranceM) : 0;
  const padLat = reach / M_PER_DEG;
  const padLng = reach / Math.max(1, kx);

  const near: { id: string; d: number }[] = [];
  const around: { id: string; area: number }[] = [];
  for (const a of activities) {
    const [w, s, e, n] = a.bbox;
    if (p[1] < s - padLat || p[1] > n + padLat) continue;
    // The tap has a twin one whole turn of the globe away on either side, and near the
    // antimeridian the twin is the one that counts: a run that stops just short of the line is a
    // few metres from a tap just across it, and a run across the line has a box as wide as the
    // world, with a drawn route and loops that continue past 180 degrees.
    const crosses = e - w > 180;
    const copies = [p[0], p[0] + 360, p[0] - 360];
    const tries = crosses ? copies : copies.filter((lng) => lng >= w - padLng && lng <= e + padLng);
    if (!tries.length) continue;
    const l = loops.get(a.id);
    let d = Infinity;
    let area = Infinity;
    for (const lng of tries) {
      const q: LngLat = [lng, p[1]];
      for (const segment of trackOf(a)) d = Math.min(d, distanceToLineM(q, segment, kx));
      if (!l) continue;
      for (let i = 0; i < l.polygons.length; i++) {
        if (pointInPolygon(q, l.polygons[i]!)) area = Math.min(area, l.areasM2[i] ?? 0);
      }
    }
    if (d <= toleranceM) near.push({ id: a.id, d });
    if (area < Infinity) around.push({ id: a.id, area });
  }
  near.sort((x, y) => x.d - y.d);
  around.sort((x, y) => x.area - y.area);
  return [...new Set([...near.map((x) => x.id), ...around.map((x) => x.id)])];
}
