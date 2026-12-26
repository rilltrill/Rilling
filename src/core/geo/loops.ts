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
import type {
  HiddenEnds,
  HiddenPart,
  LngLat,
  LoopParams,
  MultiPolygon,
  Polygon,
  Ring,
} from '../types';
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
  /**
   * Why finish and start were left apart, when they were. Not set for ends that meet, or that are
   * within the near-miss distance of each other and touch as they are; set for ends that near
   * when a line between them would add ground all the same (they did not quite touch).
   */
  unjoined?: Unjoined;
  /** With `passed`: how far it is from finish to start along the route itself, metres. */
  wayRoundM?: number;
  /** Shorter lines added instead of the finish-to-start line (see `Join`). */
  joins?: Join[];
  /** The largest area the route does go round that the smallest-loop rule threw out, m². */
  tooSmallM2?: number;
  /**
   * What closing the run by hand (a straight line from finish to start) is worth, in m². While
   * the ends are left apart (`unjoined` is set): how much more ground the run would enclose with
   * that line than it does now. On a run that is closed by hand: how much of its ground is there
   * because of the line, compared with what the run would enclose left to itself; below 0 where
   * it would enclose more left to itself (the line took the place of joins that closed more),
   * by that much. 0 in both cases when the line makes no difference worth the name: none at all,
   * less than the smallest patch that could count as ground on its own (about 530 m² with a 25 m
   * gap), or a line that only runs back along the route. Absent in every other case (the ends
   * meet or touch, or the line between them was drawn without being asked for).
   *
   * On a route that came without its start or its finish, closing by hand also draws the lines
   * to a street that such a route does not get by itself (see `closeEnds`), and this is what
   * all of them together are worth.
   */
  byHandM2?: number;
}

/**
 * far:    further apart than the finish setting allows.
 * long:   near enough, but the joining line would be more than a quarter of the whole route.
 * passed: near enough, and at most a quarter of the whole route, but more than a quarter of the
 *         way the route itself leads from finish to start (`wayRoundM`). That way is shorter
 *         than the route where the route meets itself on the way (it came back past its start
 *         and went on, say: the line would cut that corner). It is also shorter where part of
 *         the route is run there and back or lies off the way round (a warm-up along the
 *         street, a lap on the side): the line may then stand in for a whole side of the loop
 *         that is left, and cut no corner at all.
 * hidden: near enough by all of the above, but the route came without its start or its finish,
 *         and a straight line cannot stand for what is missing (see `closeEnds`).
 */
export type Unjoined = 'far' | 'long' | 'passed' | 'hidden';

/**
 * A line from the finish (or the start) straight on, the way that end was travelling, to the first
 * ground the route covers at another time. Drawn when the line between finish and start is not
 * (`unjoined` says why), wherever the two are: the loop is then closed the way the route itself
 * suggests, by the few metres that are missing to a street already run. `line` runs from the end
 * to the place on the route it reaches.
 *
 * Never drawn from an end that already lies on ground the route covers at another time (it has
 * not stopped short of anything), never sideways, never to close a ring of streets that were
 * only run there and back, and on a route that came without its start or its finish only when
 * the user closes the run by hand. With `far` or `long`, only from an end that had been running
 * straight at that ground for at least twice the length of the line.
 */
export interface Join {
  end: 'finish' | 'start';
  line: [LngLat, LngLat];
  lengthM: number;
}

export interface LoopOptions {
  /** Join finish to start whatever the distance (the user says this run was a loop). */
  forceClose?: boolean;
  /**
   * The route came without its start, its finish or both (see `HiddenEnds`): where the line
   * begins or stops is then not where the run did. Neither end of such a route is joined to a
   * street it stops short of, and the two to each other only when a straight line can stand for
   * what is missing; see `closeEnds`.
   */
  hiddenEnds?: HiddenEnds;
  /** With `hiddenEnds`: what the source says of the missing part. Nothing, when left out. */
  hiddenPart?: HiddenPart;
}

/** What `closeEnds` goes by on a route that came without its start or its finish. Path units. */
interface Hidden {
  ends: HiddenEnds;
  /** See `HiddenPart`. */
  endsApart: number;
  wanders: number;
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

type End = 'finish' | 'start';

/** An end counts as having left a spot behind once it is this many times the reach away... */
const LEFT_BEHIND = 2;
/** ...or this far, whichever is more (metres). */
const LEFT_BEHIND_MIN_M = 20;
/**
 * The way an end was travelling is read off its last 30 m; when those are not straight (a corner
 * just before the end), off its last 15 m (metres).
 */
const HEADING_SPANS_M = [30, 15];
/** How far the stretch a heading is read from may stray from a straight line, as a share of it. */
const HEADING_SLACK = 0.15;
/** "Straight on" from an end allows for the width of a street: this far to either side (metres). */
const AHEAD_HALF_WIDTH_M = 8;
/** Stepping across counts as the route's own way while it skips at most this many reaches of it. */
const OWN_WINDOW = 3;
/**
 * The route doubles back between two places when it is more than this many times as far from one
 * to the other along the route as it is straight across. (Round a street corner it is 1.4 times
 * as far, along a wobbling line hardly more than once.)
 */
const DOUBLED_BACK = 2;

/**
 * Where one may step across between two places of the route that are within reach of each other:
 * anywhere; anywhere, with ground the route covers more than once counting nothing towards the
 * length; or only where the route doubles back (see `RouteGraph.distancesFrom`).
 */
type Across = 'any' | 'once' | 'back';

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
  /** What the ways from place to place along the route add up to: its length, near enough. */
  private readonly linked: number;
  /** The samples in the order they were run: where each one is, and which place it fell in. */
  readonly sx: number[] = [];
  readonly sy: number[] = [];
  readonly sPlace: number[] = [];
  /** How far along the route each sample is (breaks between pieces not counted). */
  private readonly sAlong: number[] = [];
  /** The index of the first sample of each piece of the route. */
  private readonly pieceAt: number[] = [];
  private readonly places = new Map<number, number>();
  private twice: Uint8Array | null = null;
  private passes: { first: Float64Array; last: Float64Array } | null = null;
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
    let linked = 0;
    let last = -1;
    const sample = (x: number, y: number, place: number) => {
      this.sx.push(x);
      this.sy.push(y);
      this.sPlace.push(place);
      this.sAlong.push(total);
    };
    for (const path of paths) {
      let at = this.place(path[0]!.x, path[0]!.y);
      let px = path[0]!.x;
      let py = path[0]!.y;
      this.pieceAt.push(this.sx.length);
      sample(px, py, at);
      for (let i = 1; i < path.length; i++) {
        const a = path[i - 1]!;
        const b = path[i]!;
        const span = Math.hypot(b.x - a.x, b.y - a.y);
        if (span === 0) continue;
        const before = total;
        const steps = Math.max(1, Math.ceil(span / GRAPH_STEP));
        for (let k = 1; k <= steps; k++) {
          const x = a.x + ((b.x - a.x) * k) / steps;
          const y = a.y + ((b.y - a.y) * k) / steps;
          const to = this.place(x, y);
          if (to !== at) {
            const length = Math.hypot(x - px, y - py);
            this.link(at, to, length);
            linked += length;
          }
          at = to;
          px = x;
          py = y;
          total = before + (span * k) / steps;
          sample(x, y, to);
        }
      }
      last = at;
    }
    this.total = total;
    this.linked = linked;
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

  /**
   * The shortest way from `source` to every place (Infinity where there is none).
   *
   * With `once`, only ground the route covers a single time counts towards the length: a street
   * run there and back leads somewhere, but going along it is not going round anything.
   *
   * With `back`, one may step across only where the route doubles back on itself or comes by
   * again: between two places that are much further apart along the route than they are straight
   * across (`DOUBLED_BACK`). No street corner is cut that way and no wobble straightened, so
   * the way found is as long as the route is where it follows the route, and leaves out only
   * what the route does besides: a stretch run there and back, a lap on the side.
   */
  distancesFrom(source: number, across: Across = 'any'): Float64Array {
    const twice = across === 'once' ? this.coveredTwice() : null;
    const passes = across === 'back' ? this.passedAt() : null;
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
        const through = twice?.[i] && twice[j] ? d : d + this.length[e]!;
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
            if (passes) {
              const apart =
                Math.max(passes.last[i]!, passes.last[j]!) -
                Math.min(passes.first[i]!, passes.first[j]!);
              if (apart <= DOUBLED_BACK * Math.sqrt(d2)) continue;
            }
            const through = twice?.[i] && twice[j] ? d : d + Math.sqrt(d2);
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

  /** How far along the route it is when it first comes to each place, and when it last does. */
  private passedAt(): { first: Float64Array; last: Float64Array } {
    if (this.passes) return this.passes;
    const n = this.x.length;
    const first = new Float64Array(n).fill(Infinity);
    const last = new Float64Array(n).fill(-Infinity);
    for (let i = 0; i < this.sPlace.length; i++) {
      const place = this.sPlace[i]!;
      const along = this.sAlong[i]!;
      if (along < first[place]!) first[place] = along;
      if (along > last[place]!) last[place] = along;
    }
    this.passes = { first, last };
    return this.passes;
  }

  /**
   * Which places lie on ground the route covers at another time as well: within reach of a place
   * the route is at more than `OWN_WINDOW` reaches of running earlier or later. Both legs of an
   * out-and-back are such ground, a street run once is not.
   */
  private coveredTwice(): Uint8Array {
    if (this.twice) return this.twice;
    const n = this.x.length;
    const { first, last } = this.passedAt();
    const twice = new Uint8Array(n);
    const size = Math.max(1, this.reach);
    const reach2 = this.reach * this.reach;
    const apart = OWN_WINDOW * this.reach;
    for (let i = 0; i < n; i++) {
      const x = this.x[i]!;
      const y = this.y[i]!;
      search: for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          const list = this.near.get(cellKey(x + dx * size, y + dy * size, size));
          if (!list) continue;
          for (const j of list) {
            const ax = this.x[j]! - x;
            const ay = this.y[j]! - y;
            if (ax * ax + ay * ay > reach2) continue;
            if (Math.max(last[i]!, last[j]!) - Math.min(first[i]!, first[j]!) > apart) {
              twice[i] = 1;
              break search;
            }
          }
        }
      }
    }
    this.twice = twice;
    return twice;
  }

  /**
   * How much of the route is not on the way from finish to start: what it runs there and back
   * on the way (a warm-up up the street, a look into a side street), or does on the side. Taken
   * as the difference between the route and the shortest way back along it without cutting
   * corners (`back`), so for a route that only leads from start to finish it is nothing at all.
   * (Where a stretch run there and back hangs off a street corner, that one corner is cut with
   * it: some ten metres too much.) Less than one step of the graph counts as nothing, and so
   * does a route in pieces with no such way from one piece to the next.
   */
  doubledBack(): number {
    const way = this.distancesFrom(this.finish, 'back')[this.start]!;
    const besides = this.linked - way;
    return Number.isFinite(besides) && besides > GRAPH_STEP ? besides : 0;
  }

  /**
   * The length of the route with its wobble straightened and its corners cut the way
   * `distancesFrom` cuts them, but always going the route's own way: stepping across is allowed
   * only where it skips a short stretch (`OWN_WINDOW` reaches of route at most). When the shortest
   * way from finish to start is about as long as this, the route offers no way back shorter than
   * itself.
   */
  ownLength(): number {
    const n = this.sx.length;
    const best = new Float64Array(n).fill(Infinity);
    best[0] = 0;
    const reach2 = this.reach * this.reach;
    const window = OWN_WINDOW * this.reach;
    let piece = 1;
    for (let i = 1; i < n; i++) {
      // Across a break between two pieces there is no way along the route, only a step across.
      const broken = this.pieceAt[piece] === i;
      if (broken) piece++;
      let shortest = Infinity;
      for (let k = i - 1; k >= 0 && k >= i - 64; k--) {
        const next = k === i - 1;
        if (!next && this.sAlong[i]! - this.sAlong[k]! > window) break;
        const dx = this.sx[i]! - this.sx[k]!;
        const dy = this.sy[i]! - this.sy[k]!;
        const d2 = dx * dx + dy * dy;
        if (d2 > reach2 && !(next && !broken)) continue;
        const through = best[k]! + Math.sqrt(d2);
        if (through < shortest) shortest = through;
      }
      best[i] = shortest;
    }
    return best[n - 1]!;
  }

  /** The samples of the route as seen from one end: where it begins, and which way it runs. */
  private from(end: End): { at: number; step: 1 | -1; pieceEnd: number } {
    const n = this.sx.length;
    if (end === 'finish') {
      return { at: n - 1, step: -1, pieceEnd: this.pieceAt[this.pieceAt.length - 1]! };
    }
    return { at: 0, step: 1, pieceEnd: (this.pieceAt[1] ?? n) - 1 };
  }

  /**
   * True when an end lies on ground the route covers at another time: having left the end behind,
   * the route comes back to within reach of it. Such an end touches the route as it is (step 1
   * of the loop finder joins the two), and has not stopped short of anything.
   */
  returnsTo(end: End): boolean {
    const { at, step } = this.from(end);
    const n = this.sx.length;
    const near2 = this.reach * this.reach;
    const gone = Math.max(LEFT_BEHIND * this.reach, LEFT_BEHIND_MIN_M * SCALE);
    const gone2 = gone * gone;
    let left = false;
    for (let i = at + step; i >= 0 && i < n; i += step) {
      const dx = this.sx[i]! - this.sx[at]!;
      const dy = this.sy[i]! - this.sy[at]!;
      const d2 = dx * dx + dy * dy;
      if (!left) left = d2 > gone2;
      else if (d2 <= near2) return true;
    }
    return false;
  }

  /**
   * The way an end was travelling, as a unit vector pointing on past it: for the finish, where
   * the runner was heading; for the start, where the recording would have come from. Null when
   * the end's last stretch is too short or too bent to tell (a corner just before the end, a
   * turn on the spot).
   */
  heading(end: End): { x: number; y: number } | null {
    const { at, step, pieceEnd } = this.from(end);
    const ex = this.sx[at]!;
    const ey = this.sy[at]!;
    for (const spanM of HEADING_SPANS_M) {
      const span = spanM * SCALE;
      // The first sample this far from the end, on the end's own piece of the route.
      let back = -1;
      for (let i = at + step; i !== pieceEnd + step; i += step) {
        if (Math.hypot(this.sx[i]! - ex, this.sy[i]! - ey) >= span) {
          back = i;
          break;
        }
      }
      if (back < 0) continue;
      const length = Math.hypot(ex - this.sx[back]!, ey - this.sy[back]!);
      const ux = (ex - this.sx[back]!) / length;
      const uy = (ey - this.sy[back]!) / length;
      // Straight enough? Nothing in between may lie far off the line, or beyond the end.
      const slack = HEADING_SLACK * span;
      let straight = true;
      for (let i = at + step; i !== back; i += step) {
        const dx = this.sx[i]! - ex;
        const dy = this.sy[i]! - ey;
        if (Math.abs(dx * uy - dy * ux) > slack || dx * ux + dy * uy > slack) {
          straight = false;
          break;
        }
      }
      if (straight) return { x: ux, y: uy };
    }
    return null;
  }

  /**
   * True when an end had been running straight at the point (`tx`, `ty`) for at least `span`:
   * from the first sample that far back, through the end and on to the point, the route keeps
   * to one line. It may stray from it by as much as a heading may (`HEADING_SLACK` of the span),
   * or by the width a street is allowed to either side where that is more.
   */
  ranStraightAt(end: End, tx: number, ty: number, span: number): boolean {
    const { at, step, pieceEnd } = this.from(end);
    const ex = this.sx[at]!;
    const ey = this.sy[at]!;
    let back = -1;
    for (let i = at + step; i !== pieceEnd + step; i += step) {
      if (Math.hypot(this.sx[i]! - ex, this.sy[i]! - ey) >= span) {
        back = i;
        break;
      }
    }
    if (back < 0) return false;
    const length = Math.hypot(ex - this.sx[back]!, ey - this.sy[back]!);
    const ux = (ex - this.sx[back]!) / length;
    const uy = (ey - this.sy[back]!) / length;
    const slack = Math.max(HEADING_SLACK * span, AHEAD_HALF_WIDTH_M * SCALE);
    for (let i = at + step; i !== back; i += step) {
      const dx = this.sx[i]! - ex;
      const dy = this.sy[i]! - ey;
      if (Math.abs(dx * uy - dy * ux) > slack || dx * ux + dy * uy > slack) return false;
    }
    const dx = tx - ex;
    const dy = ty - ey;
    return Math.abs(dx * uy - dy * ux) <= slack && dx * ux + dy * uy > 0;
  }

  /**
   * The first of the route straight on from an end: the sample that lies ahead in direction
   * `dir`, further than the reach and nearer than `within`, no more than a street's width to
   * either side. -1 when there is nothing there.
   */
  ahead(end: End, dir: { x: number; y: number }, within: number): number {
    const { at } = this.from(end);
    const ex = this.sx[at]!;
    const ey = this.sy[at]!;
    const halfWidth = AHEAD_HALF_WIDTH_M * SCALE;
    let found = -1;
    let first = Infinity;
    for (let i = 0; i < this.sx.length; i++) {
      const dx = this.sx[i]! - ex;
      const dy = this.sy[i]! - ey;
      const along = dx * dir.x + dy * dir.y;
      if (along <= this.reach || along >= within) continue;
      const across = Math.abs(dx * dir.y - dy * dir.x);
      if (across > halfWidth) continue;
      // Nearest first; of what is about equally near, what lies most nearly straight on.
      const order = along + 2 * across;
      if (order < first && dx * dx + dy * dy < within * within) {
        first = order;
        found = i;
      }
    }
    return found;
  }
}

/** Routes with more points than this are checked for ground covered over and over. */
const REPEAT_CHECK_POINTS = 1000;

/**
 * How often a square may be crossed before more of the same is left out (see dropRepeats). Two
 * keeps both ways of an out-and-back as they were run.
 */
const WORN_AFTER = 2;

/**
 * A recording left running at a standstill piles hours of GPS shimmer on one spot, and the ribbon
 * of every stretch then overlaps the ribbon of every other: minutes of work for nothing. So
 * stretches that repeat ground already covered are left out. Points are put on a grid of squares
 * (`cell`, a quarter of the ribbon's width at most), and a step is skipped when
 *
 * - an earlier step already joined the same two squares, or
 * - every square it enters has been crossed `WORN_AFTER` times by steps that were kept.
 *
 * Either way the skipped step's line lies well inside the ribbon of steps that were kept, and
 * that ribbon is in one piece along it. Only the ribbon's outer edge matters to the steps that
 * follow, and it moves by a square at most, always inwards: leaving steps out can lose a sliver
 * but never adds ground. The second rule is what bounds the work: the steps kept can be no more
 * than `WORN_AFTER` times the squares the recording ever touched, however long it ran.
 */
function dropRepeats(paths: Paths64, cell: number): Paths64 {
  const seen = new Set<string>();
  const crossed = new Map<number, number>();
  const entered: number[] = [];
  const out: Paths64 = [];
  for (const path of paths) {
    let piece: Path64 = [path[0]!];
    let from = cellKey(path[0]!.x, path[0]!.y, cell);
    for (let i = 1; i < path.length; i++) {
      const pt = path[i]!;
      const to = cellKey(pt.x, pt.y, cell);
      if (to === from) continue;
      // The squares the step enters on its way, the last one included.
      const last = piece[piece.length - 1]!;
      const hops = Math.max(1, Math.ceil((2 * Math.hypot(pt.x - last.x, pt.y - last.y)) / cell));
      entered.length = 0;
      let before = from;
      let worn = true;
      for (let k = 1; k <= hops; k++) {
        const square = cellKey(
          last.x + ((pt.x - last.x) * k) / hops,
          last.y + ((pt.y - last.y) * k) / hops,
          cell,
        );
        if (square === before) continue;
        before = square;
        entered.push(square);
        if ((crossed.get(square) ?? 0) < WORN_AFTER) worn = false;
      }
      const step = from < to ? `${from}|${to}` : `${to}|${from}`;
      if (worn || seen.has(step)) {
        if (piece.length >= 2) out.push(piece);
        piece = [pt];
      } else {
        seen.add(step);
        for (const square of entered) crossed.set(square, (crossed.get(square) ?? 0) + 1);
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
/**
 * A join from an end that is not near the other end needs a run-up: the route must have been
 * running straight at the place joined for this many times the length of the join, and for no
 * less than a heading is read off. (A lap of a park that stops 60 m short of the street has come
 * 100 m and more along its last side. Twenty metres into a drive that points at a street 90 m
 * further on is not a lap that stopped short.)
 */
const RUN_UP = 2;
/**
 * A way round at least this share of the route's own length is the route itself: nothing on it
 * leads back any sooner.
 */
const NO_SHORTCUT = 0.9;

interface Closing {
  /** Lines to add to the route before the ribbon is drawn. */
  lines: Line64[];
  /** True when the first line is the finish-to-start line and worth telling the user about. */
  bridged: boolean;
  /** The lines that are joins to ground covered at another time, in order. */
  joins: { end: 'finish' | 'start'; line: Line64 }[];
  unjoined?: Unjoined;
  /**
   * Why no line was drawn between two ends that are within the near-miss distance of each other.
   * Such ends are expected to touch as they are; this is the reason to give if they turn out
   * not to (see `findLoops`).
   */
  ifApart?: Unjoined;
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
 * line would claim the buildings on the corner: no. (Stepping across also cuts every street
 * corner a little. A way round that is shorter than the route for that reason alone is the route
 * itself, and the line is then judged against the whole of it, less whatever the route runs
 * there and back on the way: a warm-up up the street and back is no part of the way round.)
 *
 * When that line is refused, for whichever reason, the runner may still have stopped just short
 * of closing a loop: round the block and 40 m before the street they set out on, or out along a
 * street, round the park at the end of it and 30 m before the street is reached again, a long
 * way from the door. So an end may then be joined to the street it stopped short of:
 *
 *   - The line goes straight on, the way the end was travelling (for the start: back the way the
 *     recording would have come from), to the first of the route that lies ahead, give or take
 *     the width of a street. Never sideways: a street that merely runs past the end, across a
 *     block, is not one the runner was heading for.
 *   - An end that already lies on ground the route covers at another time gets no line. It
 *     touches the route as it is and has stopped short of nothing.
 *   - The same condition holds as between the two ends (at most a quarter of what the line
 *     closes), and here only ground the route covers once counts towards what is closed. Streets
 *     run there and back are an out-and-back however they are arranged, and a line that would
 *     close a ring of them claims ground nobody went round.
 *   - Such a line has less going for it than one between the two ends, so it may be half as long
 *     at most (JOIN_SHARE of the finish setting, so none at all with the setting off), and never
 *     longer than the line that was refused.
 *   - Where the two ends are too far apart for a line between them, or that line would be too
 *     much of the whole route, nothing says that the runner came home, and a few metres that
 *     happen to point at a street are not a loop stopped short: a run from A to B that ends 20 m
 *     into a drive, with a street it ran earlier 90 m beyond. The end must then have been running
 *     straight at the place it is joined to for twice the length of the line (`RUN_UP`), as one
 *     has who stops on the last side of a park. Less than that is left to closing by hand.
 *
 * Both ends are judged on the route as it was run, and the shorter line is drawn first, so the
 * same route run the other way round gets the same lines.
 *
 * A route that came without its start or its finish (`hidden`) gets no line to a street at
 * either end. Where such a line begins or stops, the runner neither set out nor stopped: they
 * were on their way, and what looks like stopping short of a street is only where the line was
 * cut. Nor can the other end be judged, when only one is missing. That the two are near each
 * other does not show that the runner came home, and the stretch that is missing lies just
 * there: whether the end that is real stands on ground covered at another time, and which
 * streets were run only once, cannot be told without it.
 *
 * The two ends of such a line may still be joined to each other under the rule at the top: what
 * is missing then lies between them, and the line stands for it. It cannot, and the ends are
 * left apart (`hidden`), in three cases:
 *
 *   - The run itself stopped further from where it began than the finish setting allows. Had it
 *     come whole, its ends would not have been joined; that the line was cut where its two ends
 *     happen to be near each other closes nothing.
 *   - An end that is missing was cut on ground the route covers at another time. The runner was
 *     on a street they ran twice, there and back as a rule, and what is missing most likely goes
 *     on along it. A line from there across to the other end fences in the hillside between two
 *     legs of a road that was run up and down.
 *   - What is missing is much longer than it need be, by more than the finish setting (see
 *     `HiddenPart`): it goes somewhere the line knows nothing of. Up a zigzag and down again,
 *     with the way down hidden, is that case: the visible way up ends beside where it began.
 *
 * Closing such a run by hand joins its two ends whatever the above says, and draws the lines to
 * a street as well that the route would have got had it come whole. The user says the run went
 * all the way round, which is what could not be told; without those lines a loop that closes by
 * a few metres to a street already run could not be closed at all.
 *
 * Ends no further apart than the near-miss setting touch anyway. The line is still drawn between
 * them, because a straight edge is truer than the dent the ribbon would leave (and a very small
 * loop does not survive the dent). Where the line may not be drawn (the finish setting is lower
 * still, or the route is too short for it), the ends are left to touch by themselves, which at
 * the last metre or two of the near-miss distance they do not always do: `findLoops` looks at
 * what came of it, and where a line would have made a difference it says that the ends were left
 * apart, and why, as it does for ends further apart.
 */
function closeEnds(
  paths: Paths64,
  reach: number,
  touching: number,
  strip: number,
  snap: number,
  forceClose: boolean,
  hidden: Hidden | null,
): Closing {
  const start = paths[0]![0]!;
  const lastPath = paths[paths.length - 1]!;
  const finish = lastPath[lastPath.length - 1]!;
  const endGap = Math.hypot(finish.x - start.x, finish.y - start.y);
  const direct: Line64 = [{ ...finish }, { ...start }];
  if (endGap === 0) return { lines: [], bridged: false, joins: [] };
  if (forceClose) {
    // With the lines to a street that the route would get as a whole one, if any (see above).
    const whole = hidden ? closeEnds(paths, reach, touching, strip, snap, false, null) : null;
    return whole?.joins.length
      ? { lines: [direct, ...whole.lines], bridged: true, joins: whole.joins }
      : { lines: [direct], bridged: true, joins: [] };
  }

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
    if (short && endGap <= snap) return { lines: [direct], bridged: false, joins: [] };
    return { lines: [], bridged: false, joins: [], ifApart: endGap > snap ? 'far' : 'long' };
  }
  // Too far apart for the line between them, or the line would be too much of the whole route.
  // Such ends may still be joined to a street they stop short of (see above), unless there is
  // nothing a join could reach: further than the reach it would have to be, and nearer than
  // `within`.
  const refused: Unjoined | null = endGap > snap ? 'far' : !short ? 'long' : null;
  const within = Math.min(endGap, JOIN_SHARE * snap);
  if (refused && (hidden || within <= reach)) {
    return { lines: [], bridged: false, joins: [], unjoined: refused };
  }

  const graph = new RouteGraph(paths, reach);
  // The line between the two ends, where the rule at the top allows it. On a route that came
  // without its start or its finish it must also be able to stand for what is missing (see above).
  const joined = (): Closing => {
    const standsIn =
      !hidden ||
      (hidden.endsApart <= snap &&
        hidden.wanders <= snap &&
        !(hidden.ends !== 'finish' && graph.returnsTo('start')) &&
        !(hidden.ends !== 'start' && graph.returnsTo('finish')));
    return standsIn
      ? { lines: [direct], bridged: true, joins: [] }
      : { lines: [], bridged: false, joins: [], unjoined: 'hidden' };
  };
  const closing: Closing = { lines: [], bridged: false, joins: [], unjoined: refused ?? 'passed' };
  if (!refused) {
    const fromFinish = graph.distancesFrom(graph.finish);
    const round = fromFinish[graph.start]!;
    // (No way round at all: the route is in pieces, across a lift say. The whole of it then
    // stands in for the way round, as far as that goes; the line cannot close a loop across the
    // break.)
    if (!Number.isFinite(round) || endGap <= MAX_BRIDGE_FRACTION * round) return joined();
    // The way round came out shorter than the route only because corners are cut and wobble is
    // straightened on the way: there is no shorter way back than the route itself, and the line
    // was already found to be at most a quarter of that. This lets a line through that the
    // measure above refused, so it is settled with a longer reach: a route that passes itself
    // within the width that never counts as ground (`strip`) does have a shorter way back.
    //
    // "The route" is then the route less what it runs there and back or does on the side: a
    // warm-up up the street and back makes the route longer, not the loop, and must not get a
    // line through that is refused without it.
    const wide = new RouteGraph(paths, Math.max(reach, strip));
    if (
      wide.distancesFrom(wide.finish)[wide.start]! >= NO_SHORTCUT * wide.ownLength() &&
      endGap <= MAX_BRIDGE_FRACTION * (total - wide.doubledBack())
    ) {
      return joined();
    }
    closing.way = round;
  }
  // An end that is not the run's own has not stopped short of anything (see above).
  if (hidden) return closing;
  /** Where a line from an end would go: straight on to the first of the route that lies ahead. */
  const ahead = (end: End, from: { x: number; y: number }) => {
    if (graph.returnsTo(end)) return null;
    const dir = graph.heading(end);
    if (!dir) return null;
    const to = graph.ahead(end, dir, within);
    if (to < 0) return null;
    const line: Line64 = [
      { ...from },
      { x: Math.round(graph.sx[to]!), y: Math.round(graph.sy[to]!) },
    ];
    const length = Math.hypot(line[1].x - from.x, line[1].y - from.y);
    // Far from the other end, a few metres that happen to point at a street are not enough.
    const runUp = Math.max(RUN_UP * length, HEADING_SPANS_M[0]! * SCALE);
    if (refused && !graph.ranStraightAt(end, line[1].x, line[1].y, runUp)) return null;
    return {
      end,
      line,
      place: graph.sPlace[to]!,
      own: end === 'finish' ? graph.finish : graph.start,
      length,
    };
  };
  type Ahead = NonNullable<ReturnType<typeof ahead>>;
  // Worth drawing when it is at most a quarter of what it closes, counting only ground the route
  // covers once: a ring of streets that were each run there and back was not gone round. (A place
  // there is no way round to is on another piece of the route; a line to it would close nothing.)
  const worth = (join: Ahead) => {
    const way = graph.distancesFrom(join.own, 'once')[join.place]!;
    return Number.isFinite(way) && join.length <= MAX_BRIDGE_FRACTION * way;
  };
  const add = (join: Ahead) => {
    closing.lines.push(join.line);
    closing.joins.push({ end: join.end, line: join.line });
    graph.link(join.own, join.place, join.length);
  };
  let atFinish = ahead('finish', finish);
  if (atFinish && !worth(atFinish)) atFinish = null;
  let atStart = ahead('start', start);
  if (atStart && !worth(atStart)) atStart = null;
  if (atFinish && atStart) {
    // Both ends, each judged on the route as it was run. The shorter line goes first whichever
    // end it belongs to (the route run the other way round gets the same lines); the other is
    // drawn only if, with the first in place, it still has enough left to close.
    const [first, second] =
      atStart.length < atFinish.length ? [atStart, atFinish] : [atFinish, atStart];
    add(first);
    if (worth(second)) add(second);
  } else if (atFinish ?? atStart) {
    add((atFinish ?? atStart)!);
  }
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

/**
 * The squares `runsAlong` works on are this share of the near-miss distance at most, and never
 * larger than GRAPH_STEP (which is what the share comes to at the default 25 m).
 */
const ALONG_SHARE = 0.16;

/**
 * True when `line` lies on the route from end to end: every square of side `cell` that it crosses
 * has the route passing through it or through a square next to it.
 *
 * A line like that lies inside the ribbon the route already has, and adding it changes nothing
 * worth the name. That only holds while the squares are small against the ribbon: with `cell` at
 * `ALONG_SHARE` of the near-miss distance, no part of the line is further from the route than
 * 0.45 of that distance (two squares, corner to corner), and the ribbon reaches half of it. A
 * wider tolerance would also take a line for the route where it is what closes a loop: the few
 * metres missing between two ends that do not touch, or the way across between two pavements
 * that do not.
 */
function runsAlong(line: Line64, route: Paths64, cell: number): boolean {
  const [from, to] = line;
  const length = Math.hypot(to.x - from.x, to.y - from.y);
  const steps = Math.max(1, Math.ceil(length / cell));
  const onLine = new Set<number>();
  for (let k = 0; k <= steps; k++) {
    onLine.add(
      cellKey(from.x + ((to.x - from.x) * k) / steps, from.y + ((to.y - from.y) * k) / steps, cell),
    );
  }
  // Tick off the squares of the line that the route passes through or next to.
  const tick = (x: number, y: number) => {
    for (let dx = -1; dx <= 1 && onLine.size; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        onLine.delete(cellKey(x + dx * cell, y + dy * cell, cell));
      }
    }
  };
  for (const path of route) {
    tick(path[0]!.x, path[0]!.y);
    for (let i = 1; i < path.length && onLine.size; i++) {
      const a = path[i - 1]!;
      const b = path[i]!;
      const hops = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / cell));
      for (let k = 1; k <= hops; k++) {
        tick(a.x + ((b.x - a.x) * k) / hops, a.y + ((b.y - a.y) * k) / hops);
      }
    }
  }
  return onLine.size === 0;
}

/** Steps 1 and 2: the ribbon along `paths`, with every hole filled. */
function ribbonOf(paths: Paths64, d: number): Paths64 {
  const outers = offset(paths, d, EndType.Round).filter((p) => pathArea(p) > 0);
  return outers.length ? union(outers, FillRule.NonZero) : [];
}

/** Steps 3 to 5: the ground a filled ribbon encloses, as outlines with their holes. */
function groundOf(filled: Paths64, d: number, w: number): PolyTree64 | null {
  // 3: back onto the route line.
  const closed = offset(filled, -d, EndType.Polygon);
  if (!closed.length) return null;
  // 4: opening, first half. Anything narrower than 2w disappears here.
  const core = offset(closed, -w, EndType.Polygon);
  if (!core.length) return null;
  // 4 second half + 5: grow back past the original edge, then clip to `closed`.
  const grown = offset(core, w * (1 + RESTORE_FACTOR), EndType.Polygon);
  const tree = new PolyTree64();
  const clipper = new Clipper64();
  clipper.addSubject(grown);
  clipper.addClip(closed);
  clipper.execute(ClipType.Intersection, FillRule.NonZero, tree);
  return tree;
}

/** The area of one outline less its holes, in m² on the flat map. */
function planarM2(node: PolyPath64): number {
  let area = node.poly ? Math.abs(pathArea(node.poly)) : 0;
  for (let i = 0; i < node.count; i++) {
    const hole = node.child(i).poly;
    if (hole) area -= Math.abs(pathArea(hole));
  }
  return area / (SCALE * SCALE);
}

/** All the ground in `tree` that counts: every outline of at least the smallest loop. */
function countedM2(tree: PolyTree64 | null, minAreaM2: number): number {
  let sum = 0;
  const visit = (node: PolyPath64) => {
    if (!node.poly || node.poly.length < 3) return;
    const area = planarM2(node);
    if (area >= minAreaM2 && area > 0) sum += area;
    for (let i = 0; i < node.count; i++) {
      const hole = node.child(i);
      for (let k = 0; k < hole.count; k++) visit(hole.child(k));
    }
  };
  if (tree) for (let i = 0; i < tree.count; i++) visit(tree.child(i));
  return sum;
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
  const d = gapM / 2;
  const w = Math.max(gapM, MIN_WIDTH_M) / 2 + 0.5;
  const whole = paths;
  const hidden: Hidden | null = options.hiddenEnds
    ? {
        ends: options.hiddenEnds,
        endsApart: (options.hiddenPart?.endsApartM ?? 0) * SCALE,
        wanders: (options.hiddenPart?.wandersM ?? 0) * SCALE,
      }
    : null;
  const ends = (forceClose: boolean) =>
    closeEnds(
      whole,
      reachM * SCALE,
      gapM * SCALE,
      2 * w * SCALE,
      snapM * SCALE,
      forceClose,
      hidden,
    );
  const closing = ends(!!options.forceClose);
  let points = 0;
  for (const path of paths) points += path.length;
  if (points > REPEAT_CHECK_POINTS) {
    paths = dropRepeats(paths, Math.max(1, Math.round(Math.min(4, 0.25 * gapM) * SCALE)));
  }
  const route = paths;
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
  let unjoined = closing.unjoined;
  const wayRound = closing.way !== undefined ? { wayRoundM: Math.round(closing.way / SCALE) } : {};
  // 1 + 2: ribbon, then keep only its outer contours (i.e. fill every hole). 3 to 5: see groundOf.
  const filled = ribbonOf(paths, d);
  const tree = groundOf(filled, d, w);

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
      const area = planarM2(node);
      const holes: PolyPath64[] = [];
      for (let i = 0; i < node.count; i++) holes.push(node.child(i));
      if (area >= minAreaM2 && area > 0) {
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
      if (area > 0 && area < minAreaM2) tooSmallM2 = Math.max(tooSmallM2, area);
      // Islands inside holes are polygons in their own right.
      for (const hole of holes) for (let i = 0; i < hole.count; i++) visitOuter(hole.child(i));
    }
  };
  if (tree) for (let i = 0; i < tree.count; i++) visitOuter(tree.child(i));

  // What closing by hand is worth (see `byHandM2`).
  let byHandM2: number | undefined;
  const direct: Line64 = [{ ...finish }, { ...start }];
  if (options.forceClose) {
    // What would the run enclose left to itself? The same, when the line would have been drawn
    // anyway or there is no line to speak of.
    const own = closing.lines.length ? ends(false) : null;
    byHandM2 =
      !own || own.bridged
        ? 0
        : countedM2(tree, minAreaM2) -
          countedM2(groundOf(ribbonOf(route.concat(own.lines), d), d, w), minAreaM2);
  } else if (unjoined ?? closing.ifApart) {
    // The lines closing by hand would draw: the one from finish to start and, on a route that
    // came without its start or its finish, those to a street that it does not get by itself.
    const byHand = hidden ? ends(true).lines : [direct];
    // A line that only runs along the route (back down the street the run went out on) encloses
    // nothing, and is told apart cheaply. For any other line the area steps are run once more,
    // on the ribbon with the lines added.
    const cell = Math.max(1, Math.round(Math.min(GRAPH_STEP, ALONG_SHARE * gapM * SCALE)));
    if (!closing.lines.length && byHand.length === 1 && runsAlong(direct, whole, cell)) {
      byHandM2 = 0;
    } else {
      const before = closing.lines.length ? ribbonOf(route, d) : filled;
      const after = union(before.concat(offset(byHand, d, EndType.Round)), FillRule.NonZero);
      byHandM2 =
        countedM2(
          groundOf(
            after.filter((p) => pathArea(p) > 0),
            d,
            w,
          ),
          minAreaM2,
        ) - countedM2(tree, minAreaM2);
    }
  }
  // Less than the smallest patch that can count (a circle as wide as the narrowest ground that
  // survives step 4) is an edge moving a little, not more ground. A run that is closed by hand
  // can also have lost by it: the line took the place of joins that enclosed more. That much
  // or more is reported as a loss, below zero.
  if (byHandM2 !== undefined) {
    const least = Math.PI * w * w;
    if (byHandM2 < least && !(options.forceClose && byHandM2 <= -least)) byHandM2 = 0;
  }
  if (closing.ifApart) {
    // Ends within the near-miss distance of each other, and no line between them. Where a line
    // would add ground all the same, they did not touch after all (or touch with a dent that
    // cost the run a loop): they were left apart like any others. Otherwise there is nothing
    // to say about them.
    if (byHandM2) unjoined = closing.ifApart;
    else byHandM2 = undefined;
  }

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
    ...(byHandM2 !== undefined ? { byHandM2: Math.round(byHandM2) } : {}),
  };
}
