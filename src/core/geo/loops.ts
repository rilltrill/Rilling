import {
  Clipper64,
  ClipperOffset,
  ClipType,
  EndType,
  FillRule,
  JoinType,
  PolyTree64,
  area as pathArea,
  simplifyPath,
  union,
  type Path64,
  type Paths64,
  type PolyPath64,
} from 'clipper2-ts';
import { MAX_BRIDGE_FRACTION } from '../keys';
import type { LngLat, LoopParams, MultiPolygon, Polygon, Ring } from '../types';
import {
  bboxOfPoints,
  makeLocalProjection,
  polygonAreaM2,
  signedRingAreaM2,
  simplifyXY,
  unwrapLongitudes,
} from './measure';

/**
 * LOOP DETECTION
 * ==============
 * "Territory" is the ground a route encloses. Real GPS tracks rarely close exactly: you stop the
 * watch a few metres before the spot you started it, the return leg runs on the other pavement,
 * the signal wobbles at the junction. So instead of looking for exact self-intersections we use
 * shape morphology, which degrades gracefully:
 *
 *   1. DILATE  the route into a ribbon of half-width gap/2. Any two parts of the route that pass
 *              within `gap` of each other now touch, so nearly-closed loops become closed rings.
 *   2. FILL    every hole of that ribbon. Whatever the ribbon encloses is, by definition, ground
 *              the route went all the way around.
 *   3. ERODE   by the same gap/2, shrinking the ribbon back onto the route line. What survives is
 *              the enclosed ground, with its edge on the route. (Steps 1-3 are a morphological
 *              "closing" plus hole fill.)
 *   4. OPEN    the result (erode, then dilate) to delete anything narrower than a street: the
 *              sliver between an out-leg and a back-leg on opposite pavements, jitter blobs at
 *              traffic lights, the zero-width line an out-and-back leaves behind.
 *   5. RESTORE corners that step 4 rounded off, by growing a little further and clipping to the
 *              result of step 3.
 *
 * Start/finish forgiveness is handled before step 1: when a run finishes close enough to where it
 * started, a straight "bridge" from finish to start is added to the route.
 *
 * All offsetting is done by Clipper2 on integer centimetres in a local flat projection, which makes
 * the result deterministic and immune to the floating-point degeneracies that plague polygon code.
 */

/** Integer units per metre (centimetre grid). */
const SCALE = 100;
/**
 * Enclosed ground narrower than this is never territory (roughly: wider than a street). In
 * practice the limit is the gap tolerance plus a metre whenever that is larger, as it is with the
 * default 25 m: two legs of an out-and-back that far apart must not enclose anything, and a strip
 * between them cannot be told from a loop round a block of the same width.
 */
export const MIN_WIDTH_M = 20;
/** Route simplification before offsetting. Big speed-up, changes areas by ~0.1 %. */
const PRE_SIMPLIFY_M = 2.5;
/** How finely round joins are approximated. */
const ARC_TOLERANCE_M = 0.75;
/** Simplification of the output rings. */
const OUT_SIMPLIFY_M = 0.6;
/** Corner restoration reach as a fraction of the opening radius (restores corners down to ~70°). */
const RESTORE_FACTOR = 0.75;
/** Limits on user-tunable parameters so a bad setting cannot produce nonsense or stall. */
const GAP_RANGE: [number, number] = [4, 150];
const SNAP_RANGE: [number, number] = [0, 2000];

export interface LoopGeometry {
  polygons: MultiPolygon;
  /** Spherical area of each polygon in m², parallel to `polygons` (largest first). */
  areasM2: number[];
  /** Straight-line distance from the first to the last point of the route, metres. */
  endGapM: number;
  /** The finish-to-start line that was added to close the loop, if any. */
  bridge: [LngLat, LngLat] | null;
  /** Why finish and start were left apart, when they were (and do not touch as it is). */
  unjoined?: Unjoined;
  /** The largest area the route does go round that the smallest-loop rule threw out, m². */
  tooSmallM2?: number;
}

/**
 * far:    further apart than the finish setting allows.
 * long:   near enough, but the joining line would be more than a quarter of the whole route.
 * passed: near enough, but the route had already come back past its start (or been where it
 *         finishes), so the line would only tie off a short stretch of it.
 */
export type Unjoined = 'far' | 'long' | 'passed';

export interface LoopOptions {
  /** Join finish to start whatever the distance (the user says this run was a loop). */
  forceClose?: boolean;
}

const EMPTY: LoopGeometry = { polygons: [], areasM2: [], endGapM: 0, bridge: null };

function clamp(v: number, [lo, hi]: [number, number]): number {
  return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : lo;
}

function offset(paths: Paths64, deltaM: number, endType: EndType): Paths64 {
  if (!paths.length) return [];
  const co = new ClipperOffset(2, ARC_TOLERANCE_M * SCALE);
  co.addPaths(paths, JoinType.Round, endType);
  const out: Paths64 = [];
  co.execute(deltaM * SCALE, out);
  return out;
}

/**
 * How much of the route a line from finish to start would actually close, in the paths' units.
 *
 * Usually all of it. But a route that comes back past its own start and carries on has already
 * closed whatever it went round; the line could then only tie off the stretch after that pass
 * (a shortcut through the block from the front door to where the watch was started, say). The
 * same goes for a finish on ground covered early on. So only the stretch between the last pass
 * of the start and the first pass of the finish counts, and the usual rule (the line may be at
 * most a quarter of what it closes) is applied to that.
 */
function openLength(paths: Paths64, reach: number): { open: number; total: number } {
  const start = paths[0]![0]!;
  const lastPath = paths[paths.length - 1]!;
  const finish = lastPath[lastPath.length - 1]!;
  // Positions are distances along the route from its start.
  let total = 0;
  let leftStart = false;
  let lastNearStart = 0;
  const nearFinish: number[] = [];
  for (const path of paths) {
    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1]!;
      const b = path[i]!;
      const length = Math.hypot(b.x - a.x, b.y - a.y);
      if (length === 0) continue;
      // The start: ignore the route setting off, count every return.
      const s = nearestOnSegment(a, b, start);
      if (s.distance <= reach) {
        if (leftStart) lastNearStart = total + s.along * length;
      } else {
        leftStart = true;
      }
      if (!leftStart && Math.hypot(b.x - start.x, b.y - start.y) > reach) leftStart = true;
      const f = nearestOnSegment(a, b, finish);
      if (f.distance <= reach) nearFinish.push(total + f.along * length);
      total += length;
    }
  }
  // The finish: ignore the route arriving, which is the last unbroken run of visits.
  let firstNearFinish = total;
  let arriving = true;
  let previous = total;
  for (let i = nearFinish.length - 1; i >= 0; i--) {
    const at = nearFinish[i]!;
    // Visits further apart along the route than the circle is wide are separate visits.
    if (arriving && previous - at <= 2 * reach) {
      previous = at;
      continue;
    }
    arriving = false;
    firstNearFinish = at;
  }
  return { open: Math.max(0, firstNearFinish - lastNearStart), total };
}

/** The point of segment a-b nearest to c: how far away it is, and where on the segment (0 to 1). */
function nearestOnSegment(
  a: { x: number; y: number },
  b: { x: number; y: number },
  c: { x: number; y: number },
): { distance: number; along: number } {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const along = Math.max(
    0,
    Math.min(1, ((c.x - a.x) * dx + (c.y - a.y) * dy) / (dx * dx + dy * dy)),
  );
  return { distance: Math.hypot(a.x + along * dx - c.x, a.y + along * dy - c.y), along };
}

/**
 * Longitudes come out continuous with the first point of the route, so a loop at the 180° meridian
 * could be written around +180 or around -180 depending on where the run started, and the
 * territory would hold the same ground twice, a world apart. One spelling per place: a shape is
 * moved to within ±180, and one that lies across the line is written around +180.
 *
 * `shape` decides the move; `others` (the holes of a polygon) move with it.
 */
function settleLongitudes(shape: LngLat[], others: LngLat[][] = []): void {
  let min = Infinity;
  let max = -Infinity;
  for (const [lng] of shape) {
    if (lng < min) min = lng;
    if (lng > max) max = lng;
  }
  let shift = -360 * Math.round((min + max) / 2 / 360);
  if (min + shift < -180) shift += 360;
  if (shift === 0) return;
  for (const points of [shape, ...others]) {
    for (const p of points) p[0] = Math.round((p[0] + shift) * 1e7) / 1e7;
  }
}

/** Find the enclosed areas of one activity's cleaned track. */
export function findLoops(
  segmentsIn: readonly LngLat[][],
  params: LoopParams,
  options: LoopOptions = {},
): LoopGeometry {
  const usable = segmentsIn.filter((s) => s.length >= 2);
  if (!usable.length) return EMPTY;
  const segments = unwrapLongitudes(usable);
  const bbox = bboxOfPoints(segments);
  if (!bbox) return EMPTY;

  const gapM = clamp(params.gapM, GAP_RANGE);
  const snapM = clamp(params.finishSnapM, SNAP_RANGE);
  const minAreaM2 = Math.max(0, Number.isFinite(params.minAreaM2) ? params.minAreaM2 : 0);

  const proj = makeLocalProjection([(bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2]);
  let paths: Paths64 = [];
  for (const seg of segments) {
    const xy = seg.map((p) => proj.toXY(p));
    // Our own simplifier, not Clipper's: it copes with closed tracks (first point = last point).
    const keep = simplifyXY(xy, PRE_SIMPLIFY_M);
    const path: Path64 = [];
    for (const i of keep) {
      const [x, y] = xy[i]!;
      const pt = { x: Math.round(x * SCALE), y: Math.round(y * SCALE) };
      const last = path[path.length - 1];
      if (!last || last.x !== pt.x || last.y !== pt.y) path.push(pt);
    }
    paths.push(path);
  }
  paths = paths.filter((p) => p.length >= 2);
  if (!paths.length) return EMPTY;

  // Start/finish forgiveness.
  const start = paths[0]![0]!;
  const lastPath = paths[paths.length - 1]!;
  const finish = lastPath[lastPath.length - 1]!;
  const endGap = Math.hypot(finish.x - start.x, finish.y - start.y);
  const endGapM = endGap / SCALE;
  let bridge: [LngLat, LngLat] | null = null;
  let unjoined: Unjoined | undefined;
  if (endGap > 0) {
    // "Passing" means close enough that step 1 below is sure to join the two (round joins are
    // approximated, so the ribbon can be a little thinner than the gap). Erring on the near side
    // is the safe way round: a pass that is missed can add a sliver, a pass that is imagined
    // would lose a whole loop.
    const reachM = Math.max(0, gapM - 2 * ARC_TOLERANCE_M - 0.5);
    const { open, total } = openLength(paths, reachM * SCALE);
    const allowed = endGapM <= snapM && endGap <= MAX_BRIDGE_FRACTION * open;
    if (!options.forceClose && !allowed && endGapM > reachM) {
      unjoined = endGapM > snapM ? 'far' : endGap > MAX_BRIDGE_FRACTION * total ? 'long' : 'passed';
    }
    if (options.forceClose || allowed) {
      paths = paths.concat([[{ ...finish }, { ...start }]]);
      bridge = [
        proj.toLngLat(finish.x / SCALE, finish.y / SCALE),
        proj.toLngLat(start.x / SCALE, start.y / SCALE),
      ];
      settleLongitudes(bridge);
    }
  }
  const none: LoopGeometry = {
    polygons: [],
    areasM2: [],
    endGapM,
    bridge: null,
    ...(unjoined ? { unjoined } : {}),
  };

  const d = gapM / 2;
  const w = Math.max(gapM, MIN_WIDTH_M) / 2 + 0.5;

  // 1 + 2: ribbon, then keep only its outer contours (i.e. fill every hole).
  const ribbon = offset(paths, d, EndType.Round);
  const outers = ribbon.filter((p) => pathArea(p) > 0);
  if (!outers.length) return none;
  const filled = union(outers, FillRule.NonZero);
  // 3: back onto the route line.
  const closed = offset(filled, -d, EndType.Polygon);
  if (!closed.length) return none;
  // 4: opening, first half. Anything narrower than 2w disappears here.
  const core = offset(closed, -w, EndType.Polygon);
  if (!core.length) return none;
  // 4 second half + 5: grow back past the original edge, then clip to `closed`.
  const grown = offset(core, w * (1 + RESTORE_FACTOR), EndType.Polygon);
  const tree = new PolyTree64();
  const clipper = new Clipper64();
  clipper.addSubject(grown);
  clipper.addClip(closed);
  clipper.execute(ClipType.Intersection, FillRule.NonZero, tree);

  const found: { polygon: Polygon; areaM2: number }[] = [];
  let tooSmallM2 = 0;
  const toRing = (path: Path64, wantPositive: boolean): Ring | null => {
    const simple = simplifyPath(path, OUT_SIMPLIFY_M * SCALE, true);
    if (simple.length < 3) return null;
    const ring: Ring = simple.map((pt) => {
      const [lng, lat] = proj.toLngLat(pt.x / SCALE, pt.y / SCALE);
      return [Math.round(lng * 1e7) / 1e7, Math.round(lat * 1e7) / 1e7];
    });
    if (signedRingAreaM2(ring) > 0 !== wantPositive) ring.reverse();
    ring.push([ring[0]![0], ring[0]![1]]);
    return ring;
  };
  const visitOuter = (node: PolyPath64) => {
    const outerPath = node.poly;
    if (outerPath && outerPath.length >= 3) {
      let planarM2 = Math.abs(pathArea(outerPath)) / (SCALE * SCALE);
      const holes: PolyPath64[] = [];
      for (let i = 0; i < node.count; i++) {
        const hole = node.child(i);
        holes.push(hole);
        if (hole.poly) planarM2 -= Math.abs(pathArea(hole.poly)) / (SCALE * SCALE);
      }
      if (planarM2 >= minAreaM2 && planarM2 > 0) {
        const outer = toRing(outerPath, true);
        if (outer) {
          const polygon: Polygon = [outer];
          for (const hole of holes) {
            const ring = hole.poly ? toRing(hole.poly, false) : null;
            if (ring) polygon.push(ring);
          }
          settleLongitudes(polygon[0]!, polygon.slice(1));
          found.push({ polygon, areaM2: polygonAreaM2(polygon) });
        }
      }
      if (planarM2 > 0 && planarM2 < minAreaM2) tooSmallM2 = Math.max(tooSmallM2, planarM2);
      // Islands inside holes are polygons in their own right.
      for (const hole of holes) for (let i = 0; i < hole.count; i++) visitOuter(hole.child(i));
    }
  };
  for (let i = 0; i < tree.count; i++) visitOuter(tree.child(i));

  found.sort((a, b) => b.areaM2 - a.areaM2);
  return {
    polygons: found.map((f) => f.polygon),
    areasM2: found.map((f) => f.areaM2),
    endGapM,
    // Only report the bridge when it actually produced territory.
    bridge: found.length ? bridge : null,
    ...(unjoined ? { unjoined } : {}),
    ...(tooSmallM2 > 0 ? { tooSmallM2: Math.round(tooSmallM2) } : {}),
  };
}
