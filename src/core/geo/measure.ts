import type { BBox, LngLat, MultiPolygon, Polygon, Ring } from '../types';

/** Mean Earth radius (IUGG), metres. */
export const EARTH_RADIUS_M = 6371008.8;

const RAD = Math.PI / 180;

/** Great-circle distance in metres. */
export function haversineM(a: LngLat, b: LngLat): number {
  const dLat = (b[1] - a[1]) * RAD;
  const dLng = (b[0] - a[0]) * RAD;
  const s1 = Math.sin(dLat / 2);
  const s2 = Math.sin(dLng / 2);
  const h = s1 * s1 + Math.cos(a[1] * RAD) * Math.cos(b[1] * RAD) * s2 * s2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function pathLengthM(points: readonly LngLat[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) total += haversineM(points[i - 1]!, points[i]!);
  return total;
}

/**
 * Signed area of a ring on the sphere in m² (positive = counter-clockwise, i.e. a GeoJSON outer
 * ring), by the Chamberlain–Duquette formula. Only longitude differences enter the sum, so it is
 * numerically stable for block-sized polygons anywhere on Earth.
 */
export function signedRingAreaM2(ring: Ring): number {
  const n = ring.length;
  if (n < 3) return 0;
  // Ignore a duplicated closing vertex.
  const first = ring[0]!;
  const last = ring[n - 1]!;
  const m = first[0] === last[0] && first[1] === last[1] ? n - 1 : n;
  if (m < 3) return 0;
  let sum = 0;
  for (let i = 0; i < m; i++) {
    const prev = ring[(i + m - 1) % m]!;
    const cur = ring[i]!;
    const next = ring[(i + 1) % m]!;
    sum += (next[0] - prev[0]) * RAD * Math.sin(cur[1] * RAD);
  }
  return (-sum * EARTH_RADIUS_M * EARTH_RADIUS_M) / 2;
}

export function ringAreaM2(ring: Ring): number {
  return Math.abs(signedRingAreaM2(ring));
}

/** Outer ring area minus hole areas. */
export function polygonAreaM2(polygon: Polygon): number {
  let area = 0;
  for (let i = 0; i < polygon.length; i++) {
    const a = ringAreaM2(polygon[i]!);
    area += i === 0 ? a : -a;
  }
  return Math.max(0, area);
}

export function multiPolygonAreaM2(mp: MultiPolygon): number {
  let area = 0;
  for (const p of mp) area += polygonAreaM2(p);
  return area;
}

export function emptyBBox(): BBox {
  return [Infinity, Infinity, -Infinity, -Infinity];
}

export function isValidBBox(b: BBox | null | undefined): b is BBox {
  return !!b && b[0] <= b[2] && b[1] <= b[3] && Number.isFinite(b[0] + b[1] + b[2] + b[3]);
}

export function extendBBox(b: BBox, p: LngLat): void {
  if (p[0] < b[0]) b[0] = p[0];
  if (p[1] < b[1]) b[1] = p[1];
  if (p[0] > b[2]) b[2] = p[0];
  if (p[1] > b[3]) b[3] = p[1];
}

export function bboxOfPoints(segments: readonly (readonly LngLat[])[]): BBox | null {
  const b = emptyBBox();
  for (const seg of segments) for (const p of seg) extendBBox(b, p);
  return isValidBBox(b) ? b : null;
}

export function bboxOfMultiPolygon(mp: MultiPolygon): BBox | null {
  const b = emptyBBox();
  for (const poly of mp) {
    const outer = poly[0];
    if (outer) for (const p of outer) extendBBox(b, p);
  }
  return isValidBBox(b) ? b : null;
}

export function unionBBox(a: BBox | null, b: BBox | null): BBox | null {
  if (!a) return b;
  if (!b) return a;
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
}

/**
 * A flat-earth projection around an origin, accurate to well under 1 % for anything a person can
 * cover on foot or by bike in a day. x = metres east, y = metres north.
 */
export interface LocalProjection {
  toXY(p: LngLat): [x: number, y: number];
  toLngLat(x: number, y: number): LngLat;
}

export function makeLocalProjection(origin: LngLat): LocalProjection {
  const lat0 = Math.max(-89.5, Math.min(89.5, origin[1]));
  const kx = EARTH_RADIUS_M * RAD * Math.cos(lat0 * RAD);
  const ky = EARTH_RADIUS_M * RAD;
  return {
    toXY: (p) => [(p[0] - origin[0]) * kx, (p[1] - origin[1]) * ky],
    toLngLat: (x, y) => [origin[0] + x / kx, origin[1] + y / ky],
  };
}

/**
 * Shift longitudes so that consecutive points never jump by more than 180°. Makes a track that
 * crosses the antimeridian continuous (values may then fall outside ±180, which map libraries and
 * our maths both accept).
 */
export function unwrapLongitudes(segments: LngLat[][]): LngLat[][] {
  let ref: number | null = null;
  let touched = false;
  const out = segments.map((seg) =>
    seg.map((p): LngLat => {
      let lng = p[0];
      if (ref !== null) {
        while (lng - ref > 180) {
          lng -= 360;
          touched = true;
        }
        while (lng - ref < -180) {
          lng += 360;
          touched = true;
        }
      }
      ref = lng;
      return lng === p[0] ? p : [lng, p[1]];
    }),
  );
  return touched ? out : segments;
}

/** Ramer–Douglas–Peucker on planar points (iterative; safe for very long tracks). */
export function simplifyXY(
  points: readonly (readonly [number, number])[],
  tolerance: number,
): number[] {
  const n = points.length;
  if (n <= 2) return Array.from({ length: n }, (_, i) => i);
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const tol2 = tolerance * tolerance;
  const stack: number[] = [0, n - 1];
  while (stack.length) {
    const hi = stack.pop()!;
    const lo = stack.pop()!;
    if (hi - lo < 2) continue;
    const [ax, ay] = points[lo]!;
    const [bx, by] = points[hi]!;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let worst = -1;
    let worstD2 = tol2;
    for (let i = lo + 1; i < hi; i++) {
      const [px, py] = points[i]!;
      let d2: number;
      if (len2 === 0) {
        d2 = (px - ax) * (px - ax) + (py - ay) * (py - ay);
      } else {
        const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
        const qx = ax + t * dx - px;
        const qy = ay + t * dy - py;
        d2 = qx * qx + qy * qy;
      }
      if (d2 > worstD2) {
        worstD2 = d2;
        worst = i;
      }
    }
    if (worst >= 0) {
      keep[worst] = 1;
      stack.push(lo, worst, worst, hi);
    }
  }
  const idx: number[] = [];
  for (let i = 0; i < n; i++) if (keep[i]) idx.push(i);
  return idx;
}
