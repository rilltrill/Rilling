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
 * started, a straight "bridge" from finish to start is added to the route. See `closeEnds`.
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
  /** With `passed`: how far it is from finish to start along the route itself, metres. */
  wayRoundM?: number;
  /** Shorter lines added instead of the finish-to-start line (see `Join`). */
  joins?: Join[];
  /** The largest area the route does go round that the smallest-loop rule threw out, m². */
  tooSmallM2?: number;
}

/**
 * far:    further apart than the finish setting allows.
 * long:   near enough, but the joining line would be more than a quarter of the whole route.
 * passed: near enough, but the route itself already leads from one to the other by a short way
 *         (it came back past its start, say), so the line would only cut a corner.
 */
export type Unjoined = 'far' | 'long' | 'passed';

/**
 * A line from the finish (or the start) to the nearest ground the route covers at another time.
 * Drawn when the runner evidently came home (finish and start are within the finish setting) but
 * the direct line between the two would cut a corner: the loop is then closed the way the route
 * itself suggests, by the few metres that are missing to a street already run.
 */
export interface Join {
  end: 'finish' | 'start';
  line: [LngLat, LngLat];
  lengthM: number;
}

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

/** The route is sampled this often for the reach graph... */
const GRAPH_STEP = 4 * SCALE;
/** ...and samples that fall in the same square of this size are one place. */
const GRAPH_CELL = 2 * SCALE;
const CELL_OFFSET = 2 ** 25;
const CELL_SPAN = 2 ** 26;

/**
 * The route as a network of places: where one can get to from where, and how far it is.
 *
 * Along the route, of course; but also straight across wherever two parts of it pass within
 * `reach` of each other, because step 1 of the loop finder will join those anyway. The shortest
 * way between two points of this network says how much of the route a straight line between them
 * would really close: all of a loop, or merely the corner between a street and its side street.
 *
 * Samples falling in the same two-metre square are one place, so hours of GPS shimmer at a
 * standstill stay a handful of places instead of thousands.
 */
class RouteGraph {
  readonly x: number[] = [];
  readonly y: number[] = [];
  readonly start: number;
  readonly finish: number;
  /** Length of the route, in the paths' units. */
  readonly total: number;
  private readonly places = new Map<number, number>();
  /** Edges along the route, as linked lists per place. */
  private readonly head: number[] = [];
  private readonly to: number[] = [];
  private readonly length: number[] = [];
  private readonly next: number[] = [];
  /** Places by square of side `reach`, for finding what lies within reach. */
  private readonly near = new Map<number, number[]>();

  constructor(
    paths: Paths64,
    private readonly reach: number,
  ) {
    let total = 0;
    let last = -1;
    for (const path of paths) {
      let at = this.place(path[0]!.x, path[0]!.y);
      let px = path[0]!.x;
      let py = path[0]!.y;
      for (let i = 1; i < path.length; i++) {
        const a = path[i - 1]!;
        const b = path[i]!;
        const span = Math.hypot(b.x - a.x, b.y - a.y);
        if (span === 0) continue;
        total += span;
        const steps = Math.max(1, Math.ceil(span / GRAPH_STEP));
        for (let k = 1; k <= steps; k++) {
          const x = a.x + ((b.x - a.x) * k) / steps;
          const y = a.y + ((b.y - a.y) * k) / steps;
          const to = this.place(x, y);
          if (to !== at) this.link(at, to, Math.hypot(x - px, y - py));
          at = to;
          px = x;
          py = y;
        }
      }
      last = at;
    }
    this.total = total;
    this.start = this.place(paths[0]![0]!.x, paths[0]![0]!.y);
    this.finish = last;
    const size = Math.max(1, reach);
    for (let i = 0; i < this.x.length; i++) {
      const key = cellKey(this.x[i]!, this.y[i]!, size);
      const list = this.near.get(key);
      if (list) list.push(i);
      else this.near.set(key, [i]);
    }
  }

  private place(x: number, y: number): number {
    const key = cellKey(x, y, GRAPH_CELL);
    let id = this.places.get(key);
    if (id === undefined) {
      id = this.x.length;
      this.places.set(key, id);
      this.x.push(x);
      this.y.push(y);
      this.head.push(-1);
    }
    return id;
  }

  /** A way between two places, there and back. */
  link(a: number, b: number, length: number): void {
    for (const [from, to] of [
      [a, b],
      [b, a],
    ] as const) {
      this.to.push(to);
      this.length.push(length);
      this.next.push(this.head[from]!);
      this.head[from] = this.to.length - 1;
    }
  }

  /** The shortest way from `source` to every place (Infinity where there is none). */
  distancesFrom(source: number): Float64Array {
    const n = this.x.length;
    const best = new Float64Array(n).fill(Infinity);
    best[source] = 0;
    // A binary heap of (distance, place); stale entries are skipped when they surface.
    const keys: number[] = [0];
    const ids: number[] = [source];
    const push = (key: number, id: number) => {
      let i = keys.length;
      keys.push(key);
      ids.push(id);
      while (i > 0) {
        const parent = (i - 1) >> 1;
        if (keys[parent]! <= key) break;
        keys[i] = keys[parent]!;
        ids[i] = ids[parent]!;
        i = parent;
      }
      keys[i] = key;
      ids[i] = id;
    };
    const pop = (): number => {
      const top = ids[0]!;
      const key = keys.pop()!;
      const id = ids.pop()!;
      const size = keys.length;
      if (size) {
        let i = 0;
        for (;;) {
          let child = 2 * i + 1;
          if (child >= size) break;
          if (child + 1 < size && keys[child + 1]! < keys[child]!) child++;
          if (keys[child]! >= key) break;
          keys[i] = keys[child]!;
          ids[i] = ids[child]!;
          i = child;
        }
        keys[i] = key;
        ids[i] = id;
      }
      return top;
    };
    const size = Math.max(1, this.reach);
    const reach2 = this.reach * this.reach;
    while (keys.length) {
      const d = keys[0]!;
      const i = pop();
      if (d > best[i]!) continue;
      for (let e = this.head[i]!; e >= 0; e = this.next[e]!) {
        const j = this.to[e]!;
        const through = d + this.length[e]!;
        if (through < best[j]!) {
          best[j] = through;
          push(through, j);
        }
      }
      const x = this.x[i]!;
      const y = this.y[i]!;
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          const list = this.near.get(cellKey(x + dx * size, y + dy * size, size));
          if (!list) continue;
          for (const j of list) {
            const ax = this.x[j]! - x;
            const ay = this.y[j]! - y;
            const d2 = ax * ax + ay * ay;
            if (d2 > reach2) continue;
            const through = d + Math.sqrt(d2);
            if (through < best[j]!) {
              best[j] = through;
              push(through, j);
            }
          }
        }
      }
    }
    return best;
  }
}

/** Routes with more points than this are checked for ground covered over and over. */
const REPEAT_CHECK_POINTS = 1000;

/**
 * A recording left running at a standstill piles hours of GPS shimmer on one spot, and the ribbon
 * of every stretch then overlaps the ribbon of every other: minutes of work for nothing. So
 * stretches that repeat ground already covered are left out. Points are put on a grid, and a step
 * between two squares that an earlier step already joined is skipped. The squares are small
 * enough (`cell`, a third of the ribbon's width at most) that the earlier step's ribbon covers the
 * skipped one's line and still touches what comes before and after it.
 */
function dropRepeats(paths: Paths64, cell: number): Paths64 {
  const seen = new Set<string>();
  const out: Paths64 = [];
  for (const path of paths) {
    let piece: Path64 = [path[0]!];
    let from = cellKey(path[0]!.x, path[0]!.y, cell);
    for (let i = 1; i < path.length; i++) {
      const pt = path[i]!;
      const to = cellKey(pt.x, pt.y, cell);
      if (to === from) continue;
      const step = from < to ? `${from}|${to}` : `${to}|${from}`;
      if (seen.has(step)) {
        if (piece.length >= 2) out.push(piece);
        piece = [pt];
      } else {
        seen.add(step);
        piece.push(pt);
      }
      from = to;
    }
    if (piece.length >= 2) out.push(piece);
  }
  return out;
}

function cellKey(x: number, y: number, size: number): number {
  return (Math.floor(x / size) + CELL_OFFSET) * CELL_SPAN + (Math.floor(y / size) + CELL_OFFSET);
}

type Line64 = [{ x: number; y: number }, { x: number; y: number }];

/** How long a join to ground covered at another time may be, as a share of the finish setting. */
const JOIN_SHARE = 0.5;

interface Closing {
  /** Lines to add to the route before the ribbon is drawn. */
  lines: Line64[];
  /** True when the first line is the finish-to-start line and worth telling the user about. */
  bridged: boolean;
  /** The lines that are joins to ground covered at another time, in order. */
  joins: { end: 'finish' | 'start'; line: Line64 }[];
  unjoined?: Unjoined;
  /** With `passed`: the way from finish to start along the route, in path units. */
  way?: number;
}

/**
 * START/FINISH FORGIVENESS
 *
 * Few people stop their watch on the exact spot they started it. So when the finish is within the
 * finish setting of the start, the two are joined with a straight line, on one condition: the
 * line may be at most a quarter of what it closes. "What it closes" is the shortest way from
 * finish to start along the route itself, stepping across wherever it passes within reach of
 * itself (see RouteGraph). For a loop that is the whole way round. For a route that came back
 * past its start and went on round the corner it is the short way back along the street, and the
 * line would claim the buildings on the corner: no.
 *
 * When that line is refused although the two ends are near enough, the runner did come home, and
 * may still have stopped just short of closing a loop: round the block and 40 m before the street
 * they set out on. So each end is then joined to the nearest ground the route covers at another
 * time, under the same condition (at most a quarter of what the line closes). Such a line has
 * less going for it than one between the two ends, so it may be half as long at most
 * (JOIN_SHARE of the finish setting), and never longer than the line that was refused.
 *
 * Ends no further apart than the near-miss setting touch anyway. The line is still drawn between
 * them, because a straight edge is truer than the dent the ribbon would leave (and a very small
 * loop does not survive the dent).
 */
function closeEnds(
  paths: Paths64,
  reach: number,
  touching: number,
  snap: number,
  forceClose: boolean,
): Closing {
  const start = paths[0]![0]!;
  const lastPath = paths[paths.length - 1]!;
  const finish = lastPath[lastPath.length - 1]!;
  const endGap = Math.hypot(finish.x - start.x, finish.y - start.y);
  const direct: Line64 = [{ ...finish }, { ...start }];
  if (endGap === 0) return { lines: [], bridged: false, joins: [] };
  if (forceClose) return { lines: [direct], bridged: true, joins: [] };

  let total = 0;
  for (const path of paths) {
    for (let i = 1; i < path.length; i++) {
      total += Math.hypot(path[i]!.x - path[i - 1]!.x, path[i]!.y - path[i - 1]!.y);
    }
  }
  const short = endGap <= MAX_BRIDGE_FRACTION * total;
  // Ends no further apart than the near-miss setting count as touching, like any two parts of a
  // route. No line that short can cut a corner worth the name.
  if (endGap <= touching) {
    return { lines: short && endGap <= snap ? [direct] : [], bridged: false, joins: [] };
  }
  if (endGap > snap) return { lines: [], bridged: false, joins: [], unjoined: 'far' };
  if (!short) return { lines: [], bridged: false, joins: [], unjoined: 'long' };

  const graph = new RouteGraph(paths, reach);
  let ways = graph.distancesFrom(graph.finish);
  const round = ways[graph.start]!;
  // (No way round at all: the route is in pieces, across a lift say. The whole of it then stands
  // in for the way round, as far as that goes; the line cannot close a loop across the break.)
  if (!Number.isFinite(round) || endGap <= MAX_BRIDGE_FRACTION * round) {
    return { lines: [direct], bridged: true, joins: [] };
  }

  // The nearest place worth joining an end to: one a line can reach that is at most a quarter of
  // the way round to it. (A place there is no way round to is on another piece of the route; a
  // line to it would close nothing.)
  const target = (from: { x: number; y: number }): number => {
    let found = -1;
    let nearest = Math.min(endGap, JOIN_SHARE * snap);
    for (let i = 0; i < graph.x.length; i++) {
      const d = Math.hypot(graph.x[i]! - from.x, graph.y[i]! - from.y);
      if (d >= nearest || d <= reach) continue;
      const way = ways[i]!;
      if (Number.isFinite(way) && d <= MAX_BRIDGE_FRACTION * way) {
        found = i;
        nearest = d;
      }
    }
    return found;
  };
  const closing: Closing = {
    lines: [],
    bridged: false,
    joins: [],
    unjoined: 'passed',
    way: round,
  };
  const add = (end: 'finish' | 'start', from: { x: number; y: number }, to: number) => {
    const line: Line64 = [
      { ...from },
      { x: Math.round(graph.x[to]!), y: Math.round(graph.y[to]!) },
    ];
    closing.lines.push(line);
    closing.joins.push({ end, line });
    graph.link(
      end === 'finish' ? graph.finish : graph.start,
      to,
      Math.hypot(line[1].x - from.x, line[1].y - from.y),
    );
  };
  const fromFinish = target(finish);
  if (fromFinish >= 0) add('finish', finish, fromFinish);
  // With that line in place, is there still something for the start to close?
  ways = graph.distancesFrom(graph.start);
  const fromStart = target(start);
  if (fromStart >= 0) add('start', start, fromStart);
  return closing;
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
  const endGapM = Math.hypot(finish.x - start.x, finish.y - start.y) / SCALE;
  // "Within reach" means close enough that step 1 below is sure to join the two (round joins are
  // approximated, so the ribbon can be a little thinner than the gap). Erring on the near side is
  // the safe way round: a pass that is missed can add a sliver, a pass that is imagined would
  // lose a whole loop.
  const reachM = Math.max(0, gapM - 2 * ARC_TOLERANCE_M - 0.5);
  const closing = closeEnds(
    paths,
    reachM * SCALE,
    gapM * SCALE,
    snapM * SCALE,
    !!options.forceClose,
  );
  let points = 0;
  for (const path of paths) points += path.length;
  if (points > REPEAT_CHECK_POINTS) {
    paths = dropRepeats(paths, Math.max(1, Math.round(Math.min(4, 0.35 * gapM) * SCALE)));
  }
  if (closing.lines.length) paths = paths.concat(closing.lines);
  const toLine = (line: Line64): [LngLat, LngLat] => {
    const out: [LngLat, LngLat] = [
      proj.toLngLat(line[0].x / SCALE, line[0].y / SCALE),
      proj.toLngLat(line[1].x / SCALE, line[1].y / SCALE),
    ];
    settleLongitudes(out);
    return out;
  };
  const bridge = closing.bridged ? toLine(closing.lines[0]!) : null;
  const joins: Join[] = closing.joins.map(({ end, line }) => ({
    end,
    line: toLine(line),
    lengthM: Math.hypot(line[1].x - line[0].x, line[1].y - line[0].y) / SCALE,
  }));
  const unjoined = closing.unjoined;
  const wayRound = closing.way !== undefined ? { wayRoundM: Math.round(closing.way / SCALE) } : {};
  const none: LoopGeometry = {
    polygons: [],
    areasM2: [],
    endGapM,
    bridge: null,
    ...(unjoined ? { unjoined } : {}),
    ...wayRound,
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
    // Only report the lines when there is territory they may have produced.
    bridge: found.length ? bridge : null,
    ...(unjoined ? { unjoined } : {}),
    ...wayRound,
    ...(found.length && joins.length ? { joins } : {}),
    ...(tooSmallM2 > 0 ? { tooSmallM2: Math.round(tooSmallM2) } : {}),
  };
}
