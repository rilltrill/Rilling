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
 * Start/finish forgiveness is handled before step 1 by adding a straight "bridge" from the first
 * and last point of the run to the nearest other part of the route, when that is close enough.
 *
 * All offsetting is done by Clipper2 on integer centimetres in a local flat projection, which makes
 * the result deterministic and immune to the floating-point degeneracies that plague polygon code.
 */

/** Integer units per metre (centimetre grid). */
const SCALE = 100;
/** Enclosed ground narrower than this is never territory (roughly: wider than a street). */
export const MIN_WIDTH_M = 25;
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
const SNAP_RANGE: [number, number] = [0, 500];

export interface LoopGeometry {
  polygons: MultiPolygon;
  /** Spherical area of each polygon in m², parallel to `polygons` (largest first). */
  areasM2: number[];
}

const EMPTY: LoopGeometry = { polygons: [], areasM2: [] };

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

/** Find the enclosed areas of one activity's cleaned track. */
export function findLoops(segmentsIn: readonly LngLat[][], params: LoopParams): LoopGeometry {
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

  if (snapM > 0) paths = paths.concat(finishBridges(paths, snapM * SCALE));

  const d = gapM / 2;
  const w = Math.max(gapM, MIN_WIDTH_M) / 2 + 0.5;

  // 1 + 2: ribbon, then keep only its outer contours (i.e. fill every hole).
  const ribbon = offset(paths, d, EndType.Round);
  const outers = ribbon.filter((p) => pathArea(p) > 0);
  if (!outers.length) return EMPTY;
  const filled = union(outers, FillRule.NonZero);
  // 3: back onto the route line.
  const closed = offset(filled, -d, EndType.Polygon);
  if (!closed.length) return EMPTY;
  // 4: opening, first half. Anything narrower than 2w disappears here.
  const core = offset(closed, -w, EndType.Polygon);
  if (!core.length) return EMPTY;
  // 4 second half + 5: grow back past the original edge, then clip to `closed`.
  const grown = offset(core, w * (1 + RESTORE_FACTOR), EndType.Polygon);
  const tree = new PolyTree64();
  const clipper = new Clipper64();
  clipper.addSubject(grown);
  clipper.addClip(closed);
  clipper.execute(ClipType.Intersection, FillRule.NonZero, tree);

  const found: { polygon: Polygon; areaM2: number }[] = [];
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
          found.push({ polygon, areaM2: polygonAreaM2(polygon) });
        }
      }
      // Islands inside holes are polygons in their own right.
      for (const hole of holes) for (let i = 0; i < hole.count; i++) visitOuter(hole.child(i));
    }
  };
  for (let i = 0; i < tree.count; i++) visitOuter(tree.child(i));

  found.sort((a, b) => b.areaM2 - a.areaM2);
  return { polygons: found.map((f) => f.polygon), areasM2: found.map((f) => f.areaM2) };
}

/**
 * Start/finish forgiveness. For the very first and very last point of the route, find the nearest
 * point on the rest of the route (ignoring the stretch right next to the endpoint, which is always
 * "near") and, if it is within `snap`, return a two-point path joining them.
 */
function finishBridges(paths: Paths64, snap: number): Paths64 {
  // Flatten to edges with cumulative along-route distance.
  const edges: { ax: number; ay: number; bx: number; by: number; s0: number; s1: number }[] = [];
  let s = 0;
  let prevEnd: { x: number; y: number } | null = null;
  for (const path of paths) {
    if (prevEnd) s += Math.hypot(path[0]!.x - prevEnd.x, path[0]!.y - prevEnd.y);
    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1]!;
      const b = path[i]!;
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      edges.push({ ax: a.x, ay: a.y, bx: b.x, by: b.y, s0: s, s1: s + len });
      s += len;
    }
    prevEnd = path[path.length - 1]!;
  }
  const total = s;
  // Skip the part of the route adjacent to the endpoint: at least 150 m and twice the snap radius.
  const skip = Math.max(2 * snap, 150 * SCALE);
  if (total <= skip) return [];

  const start = paths[0]![0]!;
  const lastPath = paths[paths.length - 1]!;
  const finish = lastPath[lastPath.length - 1]!;

  const nearest = (
    px: number,
    py: number,
    eligible: (e: (typeof edges)[number]) => { from: number; to: number } | null,
  ): { x: number; y: number; d: number } | null => {
    let best: { x: number; y: number; d: number } | null = null;
    for (const e of edges) {
      const range = eligible(e);
      if (!range) continue;
      const dx = e.bx - e.ax;
      const dy = e.by - e.ay;
      const len2 = dx * dx + dy * dy;
      let t = len2 === 0 ? 0 : ((px - e.ax) * dx + (py - e.ay) * dy) / len2;
      t = Math.max(range.from, Math.min(range.to, t));
      const qx = e.ax + t * dx;
      const qy = e.ay + t * dy;
      const dist = Math.hypot(qx - px, qy - py);
      if (!best || dist < best.d) best = { x: Math.round(qx), y: Math.round(qy), d: dist };
    }
    return best;
  };

  const bridges: Paths64 = [];
  // Start: only the part of the route further than `skip` along from the start is eligible.
  const fromStart = nearest(start.x, start.y, (e) => {
    if (e.s1 <= skip) return null;
    const len = e.s1 - e.s0;
    return { from: len > 0 ? Math.max(0, (skip - e.s0) / len) : 0, to: 1 };
  });
  if (fromStart && fromStart.d > 0 && fromStart.d <= snap) {
    bridges.push([
      { x: start.x, y: start.y },
      { x: fromStart.x, y: fromStart.y },
    ]);
  }
  // Finish: only the part of the route more than `skip` before the end is eligible.
  const fromFinish = nearest(finish.x, finish.y, (e) => {
    if (e.s0 >= total - skip) return null;
    const len = e.s1 - e.s0;
    return { from: 0, to: len > 0 ? Math.min(1, (total - skip - e.s0) / len) : 1 };
  });
  if (fromFinish && fromFinish.d > 0 && fromFinish.d <= snap) {
    bridges.push([
      { x: finish.x, y: finish.y },
      { x: fromFinish.x, y: fromFinish.y },
    ]);
  }
  return bridges;
}
