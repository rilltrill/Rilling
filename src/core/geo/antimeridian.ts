import type { LngLat, MultiPolygon, Polygon, Ring } from '../types';

/**
 * Shapes at the 180° meridian, for a file that other tools read.
 *
 * Inside the app a shape that lies across the line is kept in one piece, its longitudes running
 * on past 180 (see `settleLongitudes` in `loops.ts` and `snapshot` in `territory.ts`): the map,
 * the count of patches and the areas all want it that way. GeoJSON wants every longitude within
 * ±180, and a shape across the line cut in two there. This does the cutting, on the way out only.
 *
 * No polygon library: this runs on the page, which does not load one.
 */

const LINE = 180;
const TURN = 360;

/** Seven decimals, like every coordinate the app writes: about a centimetre. */
function round7(value: number): number {
  return Math.round(value * 1e7) / 1e7;
}

/**
 * Where an edge meets the line is written two decimals finer. A long edge that is bent by a
 * centimetre at the cut would enclose a square metre or two more or less than it did.
 */
function round9(value: number): number {
  return Math.round(value * 1e9) / 1e9;
}

/**
 * The same ground with every longitude within ±180. A shape wholly beyond the line is written
 * under its other spelling; a shape across the line is cut in two along it, holes and all, and
 * the two parts together cover what the one shape did. Shapes that need neither come back as they
 * are, and when that is all of them, so does the list itself.
 *
 * A shape that cannot be cut cleanly (a ring that crosses itself, which the app does not make)
 * is left as it came rather than guessed at.
 */
export function cutAtAntimeridian(polygons: MultiPolygon): MultiPolygon {
  let changed = false;
  const out: MultiPolygon = [];
  for (const polygon of polygons) {
    const parts = within(polygon);
    if (parts.length !== 1 || parts[0] !== polygon) changed = true;
    for (const part of parts) out.push(part);
  }
  return changed ? out : polygons;
}

/** One polygon as the polygons that say the same within ±180. */
function within(polygon: Polygon): Polygon[] {
  const outer = polygon[0];
  if (!outer || !outer.length) return [polygon];
  let min = Infinity;
  let max = -Infinity;
  for (const [lng] of outer) {
    if (lng < min) min = lng;
    if (lng > max) max = lng;
  }
  if (!Number.isFinite(min + max)) return [polygon];
  // Whole turns first, so that the shape begins within ±180.
  const turns = Math.floor((min + LINE) / TURN);
  const placed = turns === 0 ? polygon : polygon.map((ring) => moved(ring, -turns * TURN));
  if (max - turns * TURN <= LINE) return [placed];
  return cut(placed) ?? [polygon];
}

function moved(ring: Ring, by: number): Ring {
  return ring.map(([lng, lat]): LngLat => [round7(lng + by), lat]);
}

/** A stretch of a ring on one side of the line, from the place it comes off the line to the next. */
interface Chain {
  points: LngLat[];
  /** The crossing it ends at. */
  to: Crossing;
  used: boolean;
}

/** A place where a ring goes over the line. */
interface Crossing {
  lat: number;
  /** The side the ring goes to here: 0 west, 1 east. */
  into: 0 | 1;
  /** The stretch that begins here, on the side the ring goes to. */
  begins?: Chain;
  /** The crossing at the other end of the ground that lies on the line here. */
  partner?: Crossing;
}

/** West of the line or on it: 0. East of it: 1. */
function sideOf(p: LngLat): 0 | 1 {
  return p[0] > LINE ? 1 : 0;
}

/** A ring without the repeat of its first point at the end. */
function opened(ring: Ring): LngLat[] {
  const n = ring.length;
  const first = ring[0];
  const last = ring[n - 1];
  return n > 1 && first && last && first[0] === last[0] && first[1] === last[1]
    ? ring.slice(0, n - 1)
    : ring.slice();
}

/**
 * Cut a polygon that lies across the line into what lies west of it and what lies east, the
 * eastern parts written from -180 up. Null when the rings do not fit together.
 *
 * Each ring falls into stretches on either side. Along the line itself, the ground of the polygon
 * lies between the first and second place a ring crosses it (going by latitude), between the third
 * and fourth, and so on. A part is put together by following a stretch to the line, the line to
 * the other end of the ground there, and the stretch that sets out from that end, until it is
 * back where it began. Holes the line does not touch go to the part they lie in.
 */
function cut(polygon: Polygon): Polygon[] | null {
  const crossings: Crossing[] = [];
  const chains: [Chain[], Chain[]] = [[], []];
  const holes: [Ring[], Ring[]] = [[], []];
  const outerSign = Math.sign(shoelace(opened(polygon[0]!)));
  for (let r = 0; r < polygon.length; r++) {
    const ring = opened(polygon[r]!);
    const n = ring.length;
    if (n < 3) continue;
    // A hole goes round the other way from the outline, so that the ground is on the same hand
    // along every ring. (One that came the same way round is read backwards.)
    if (r > 0 && Math.sign(shoelace(ring)) === outerSign) ring.reverse();
    // Begin at a step over the line, so that every stretch is met from its beginning.
    let start = -1;
    for (let i = 0; i < n; i++) {
      if (sideOf(ring[i]!) !== sideOf(ring[(i + 1) % n]!)) {
        start = i;
        break;
      }
    }
    if (start < 0) {
      if (r === 0) return null;
      holes[sideOf(ring[0]!)].push(polygon[r]!);
      continue;
    }
    let first: Crossing | undefined;
    let current: Chain | undefined;
    for (let k = 0; k < n; k++) {
      const a = ring[(start + k) % n]!;
      const b = ring[(start + k + 1) % n]!;
      const side = sideOf(b);
      if (sideOf(a) !== side) {
        const t = (LINE - a[0]) / (b[0] - a[0]);
        const crossing: Crossing = { lat: round9(a[1] + t * (b[1] - a[1])), into: side };
        crossings.push(crossing);
        first ??= crossing;
        if (current) current.to = crossing;
        current = { points: [[LINE, crossing.lat]], to: crossing, used: false };
        crossing.begins = current;
        chains[side].push(current);
      }
      current!.points.push(b);
    }
    // The walk ends on the point it set out from: the last stretch runs up to the first crossing.
    current!.to = first!;
  }

  if (crossings.length % 2 !== 0) return null;
  crossings.sort((p, q) => p.lat - q.lat);
  for (let i = 0; i + 1 < crossings.length; i += 2) {
    // Two crossings at one latitude (a corner that touches the line) can come in either order.
    const next = crossings[i + 2];
    if (crossings[i]!.into === crossings[i + 1]!.into && next?.lat === crossings[i + 1]!.lat) {
      crossings[i + 2] = crossings[i + 1]!;
      crossings[i + 1] = next;
    }
    const p = crossings[i]!;
    const q = crossings[i + 1]!;
    // The ground on the line is entered at one end and left at the other.
    if (p.into === q.into) return null;
    p.partner = q;
    q.partner = p;
  }

  const out: Polygon[] = [];
  for (const side of [0, 1] as const) {
    const parts: Polygon[] = [];
    for (const first of chains[side]) {
      if (first.used) continue;
      const points: LngLat[] = [];
      let chain = first;
      for (let guard = 0; ; guard++) {
        if (chain.used || guard > crossings.length) return null;
        chain.used = true;
        for (const p of chain.points) points.push(p);
        points.push([LINE, chain.to.lat]);
        const next = chain.to.partner?.begins;
        if (!next) return null;
        if (next === first) break;
        chain = next;
      }
      const ring = tidied(points);
      if (ring.length < 3) continue;
      const sign = Math.sign(shoelace(ring));
      if (sign === 0) continue;
      // Whatever is made with a stretch of the line in it has the ground on its inside.
      if (sign !== outerSign) return null;
      parts.push([ring]);
    }
    for (const hole of holes[side]) {
      const a = hole[0]!;
      const b = hole[1]!;
      const inside: LngLat = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      const home = parts.find((part) => contains(part[0]!, inside));
      if (!home) return null;
      home.push(hole);
    }
    for (const part of parts) {
      const outer = part[0]!;
      outer.push(outer[0]!);
      out.push(side === 0 ? part : part.map((ring) => moved(ring, -TURN)));
    }
  }
  return out.length ? out : null;
}

/**
 * A ring as put together, without points said twice and without the points in the middle of a
 * run along the line: such a run is one straight edge, however the pieces arrived at it.
 */
function tidied(points: readonly LngLat[]): LngLat[] {
  let ring: LngLat[] = [];
  for (const p of points) {
    const last = ring[ring.length - 1];
    if (!last || last[0] !== p[0] || last[1] !== p[1]) ring.push(p);
  }
  for (let again = true; again && ring.length >= 3;) {
    again = false;
    const first = ring[0]!;
    const last = ring[ring.length - 1]!;
    if (first[0] === last[0] && first[1] === last[1]) {
      ring.pop();
      again = true;
      continue;
    }
    const n = ring.length;
    const kept = ring.filter((p, i) => {
      const before = ring[(i + n - 1) % n]!;
      const after = ring[(i + 1) % n]!;
      return !(p[0] === LINE && before[0] === LINE && after[0] === LINE);
    });
    if (kept.length !== n) {
      ring = kept;
      again = true;
    }
  }
  return ring;
}

/** Twice the area of a ring in degrees, signed by the way it goes round. */
function shoelace(ring: readonly LngLat[]): number {
  let sum = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % ring.length]!;
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum;
}

/** Whether a place lies inside a ring (which may or may not repeat its first point). */
function contains(ring: readonly LngLat[], p: LngLat): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i]!;
    const b = ring[j]!;
    if (
      a[1] > p[1] !== b[1] > p[1] &&
      p[0] < a[0] + ((p[1] - a[1]) / (b[1] - a[1])) * (b[0] - a[0])
    ) {
      inside = !inside;
    }
  }
  return inside;
}
