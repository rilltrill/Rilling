import {
  Clipper64,
  ClipperOffset,
  ClipType,
  EndType,
  FillRule,
  JoinType,
  PolyTree64,
  getBoundsPaths,
  rectClip,
  simplifyPaths,
  type Path64,
  type Paths64,
  type PolyPath64,
  type Rect64,
} from 'clipper2-ts';
import type {
  ActivityContribution,
  BBox,
  LngLat,
  MultiPolygon,
  Polygon,
  Ring,
  Territory,
} from '../types';
import { EMPTY_TERRITORY } from '../types';
import { compareByStart } from '../keys';
import { bboxOfMultiPolygon, EARTH_RADIUS_M } from './measure';

/**
 * TERRITORY = the union of every counted activity's loops, with the seams between them sealed.
 *
 * Activities are added oldest-first so each one can be credited with exactly the ground it added.
 *
 * COORDINATES. Unions are topological, so they are done directly on longitude/latitude scaled to
 * integers (1e-7 degrees, about a centimetre).
 *
 * THE GRID. Merging a new loop into one ever-growing outline costs time in proportion to the whole
 * outline, and a few years of running in one city makes that tens of thousands of points for every
 * single run. So the territory is kept as a quadtree of square tiles (0.01 degrees, roughly a
 * kilometre): a loop is cut along the tile edges and merged only into the tiles it touches, and a
 * block of tiles that is covered completely is remembered as just "full", however large it is.
 * Adding a run therefore costs what the ground around that run costs, whether the territory is a
 * park or a continent, and every tile works in small local numbers. The pieces are stitched back
 * into whole polygons only when a snapshot is asked for.
 *
 * SEAMS. Two loops that share a street never share it exactly: the GPS wobbles and you may have
 * run on the other pavement, so a plain union leaves hairline strips of "unclaimed" ground along
 * every shared street (hundreds of them in a city grid). Each time loops are added, gaps narrower
 * than `gapM` between them and the existing territory are therefore closed (a morphological
 * closing with radius gapM / 2). A closing only ever adds ground, never reaches further than
 * gapM / 2 into open space, and leaves the outer edge of the territory where it was.
 */

const DEG = 1e7;
const RAD = Math.PI / 180;
/** Once round the globe, and half of that, in integer units. */
const TURN = 360 * DEG;
const HALF_TURN = 180 * DEG;
/** Edge of a tile in integer units: 0.01 degrees. */
const TILE = 100_000;
/** Quadtree height: the largest block is 2^TOP tiles (10.24 degrees) on a side. */
const TOP = 10;
/** Snapshot stitching groups tiles by blocks of 2^COARSE tiles (1.28 degrees). */
const COARSE = 7;
/** Centimetres per integer unit of latitude. */
const CM_PER_UNIT = ((EARTH_RADIUS_M * RAD) / DEG) * 100;
/** Round corners are approximated to within this, cm. */
const SEAL_ARC_TOLERANCE_CM = 40;
/** The grown outline is thinned to within this, cm, before it is shrunk back. */
const SEAL_SIMPLIFY_CM = 30;
/**
 * The sealed shape is pulled in by this much (cm) before it is merged. Along edges it did not
 * change it then sits safely inside the exact outline instead of weaving across it (it must
 * exceed the two tolerances above together), and the countless shallow dents of a GPS trace are
 * left alone rather than each being rounded off.
 */
const SEAL_INSET_CM = 80;
/** Loops spanning more than this (integer units, 1.5 degrees) are merged without sealing. */
const SEAL_MAX_SPAN = 15_000_000;
/**
 * The columns of coarse blocks that hold the ground next to the 180° meridian: the last one west
 * of the line and the first one east of it (which is stored from -180 up).
 */
const LAST_CELL = Math.floor((HALF_TURN - 1) / (TILE << COARSE));
const FIRST_CELL = Math.floor(-HALF_TURN / (TILE << COARSE));

export interface TerritoryInput {
  activityId: string;
  /** Epoch ms; decides the order in which ground is credited. */
  startTime: number;
  polygons: MultiPolygon;
}

export const compareInputs: (a: TerritoryInput, b: TerritoryInput) => number = compareByStart;

/** One block of the quadtree that holds ground: a tile with shapes in it, or a block that is all ground. */
interface Node {
  level: number;
  bx: number;
  by: number;
  /** Shapes relative to the block's south-west corner; null when the whole block is territory. */
  paths: Paths64 | null;
  areaM2: number;
}

const keyOf = (level: number, bx: number, by: number): string => `${level}/${bx}/${by}`;

/** A saved state of a `TerritoryBuilder`; what is inside is the builder's own business. */
export interface TerritoryCheckpoint {
  /** How many activities had been added when it was taken. */
  readonly size: number;
}

interface CheckpointState extends TerritoryCheckpoint {
  sealRadiusCm: number;
  nodes: Map<string, Node>;
  below: Map<string, number>;
  totalM2: number;
  loopCount: number;
  contributions: ActivityContribution[];
  last: { activityId: string; startTime: number } | null;
}

/** Incrementally builds a territory. Feed activities in chronological order. */
export class TerritoryBuilder {
  private readonly nodes = new Map<string, Node>();
  /** For every block above tile level: how many nodes are stored somewhere beneath it. */
  private readonly below = new Map<string, number>();
  private totalM2 = 0;
  private loopCount = 0;
  private readonly contributions: ActivityContribution[] = [];
  private last: { activityId: string; startTime: number } | null = null;
  private readonly sealRadiusCm: number;

  /**
   * @param gapM Gaps narrower than this between loops are sealed (metres). 0 gives a plain union.
   */
  constructor(gapM = 0) {
    this.sealRadiusCm = Number.isFinite(gapM) && gapM > 0 ? (gapM / 2) * 100 : 0;
  }

  /**
   * Continue from a previously built territory (e.g. one restored from storage) so that newer
   * activities can be appended without replaying history. `last` is the newest activity already
   * included; `gapM` must be the value the territory was built with.
   */
  static resume(
    territory: Territory,
    last: { activityId: string; startTime: number } | null,
    gapM = 0,
  ): TerritoryBuilder {
    const b = new TerritoryBuilder(gapM);
    for (const polygon of territory.polygons) {
      const shape = toLocal([polygon]);
      if (shape) b.merge(shape.paths, shape.cx, shape.cy);
    }
    b.loopCount = territory.loopCount;
    b.contributions.push(...territory.contributions);
    b.last = last ? { activityId: last.activityId, startTime: last.startTime } : null;
    return b;
  }

  /**
   * The builder as it stands, to come back to later with `restore`. Cheap: the blocks themselves
   * are shared, not copied, and only the index of them is duplicated. Taking one every so often
   * means that a change to one run replays the runs after it, not all of history.
   */
  checkpoint(): TerritoryCheckpoint {
    const state: CheckpointState = {
      size: this.contributions.length,
      sealRadiusCm: this.sealRadiusCm,
      nodes: new Map(this.nodes),
      below: new Map(this.below),
      totalM2: this.totalM2,
      loopCount: this.loopCount,
      contributions: this.contributions.slice(),
      last: this.last ? { ...this.last } : null,
    };
    return state;
  }

  /** A new builder that carries on from `checkpoint`; the checkpoint itself stays usable. */
  static restore(checkpoint: TerritoryCheckpoint): TerritoryBuilder {
    const state = checkpoint as CheckpointState;
    const b = new TerritoryBuilder((state.sealRadiusCm * 2) / 100);
    for (const [key, node] of state.nodes) b.nodes.set(key, node);
    for (const [key, n] of state.below) b.below.set(key, n);
    b.totalM2 = state.totalM2;
    b.loopCount = state.loopCount;
    b.contributions.push(...state.contributions);
    b.last = state.last ? { ...state.last } : null;
    return b;
  }

  /** True if `input` can be appended without breaking chronological crediting. */
  canAppend(input: TerritoryInput): boolean {
    return !this.last || compareByStart(this.last, input) <= 0;
  }

  /** Number of activities added so far. */
  get size(): number {
    return this.contributions.length;
  }

  /** Number of quadtree blocks in use: what the territory costs in memory, whatever its area. */
  get blockCount(): number {
    return this.nodes.size;
  }

  add(input: TerritoryInput): ActivityContribution {
    const before = this.totalM2;
    let loopAreaM2 = 0;
    const shape = toLocal(input.polygons);
    if (shape) {
      const { paths: loops, cx, cy } = shape;
      loopAreaM2 = areaM2(loops, cy);
      let piece = loops;
      if (this.sealRadiusCm > 0) {
        const seal = this.seal(loops, cx, cy);
        if (seal.length) piece = unite(loops, seal);
      }
      this.merge(piece, cx, cy);
    }
    // Area can only grow; guard against sub-square-metre rounding noise.
    const gained = Math.max(0, this.totalM2 - before);
    this.totalM2 = Math.max(before, this.totalM2);
    this.loopCount += input.polygons.length;
    const contribution: ActivityContribution = {
      activityId: input.activityId,
      loopAreaM2,
      loopCount: input.polygons.length,
      gainedM2: gained < 0.5 ? 0 : gained,
      totalAfterM2: this.totalM2,
    };
    this.contributions.push(contribution);
    this.last = { activityId: input.activityId, startTime: input.startTime };
    return contribution;
  }

  snapshot(): Territory {
    if (!this.nodes.size) {
      return {
        ...EMPTY_TERRITORY,
        contributions: this.contributions.slice(),
        loopCount: this.loopCount,
      };
    }
    const polygons: MultiPolygon = [];
    for (const island of this.islands()) {
      // Ground on both sides of the 180° meridian is stored a whole turn apart (see `merge`).
      // It is put together again here, the part beyond the line written on past 180 as the
      // loops over it are: one block comes out as one shape, with no edge along the line.
      const turned = liesAcrossLine(island);
      const westOf = (node: Node) =>
        node.bx * (TILE << node.level) + (turned && node.bx < 0 ? TURN : 0);
      // Each island is stitched in its own small coordinates, however far apart islands are.
      const first = island[0]!;
      const ox = westOf(first);
      const oy = first.by * (TILE << first.level);
      const clipper = new Clipper64();
      clipper.preserveCollinear = false;
      for (const node of island) {
        const size = TILE << node.level;
        const dx = westOf(node) - ox;
        const dy = node.by * size - oy;
        clipper.addSubject(node.paths ? shift(node.paths, dx, dy) : [square(dx, dy, size)]);
      }
      const tree = new PolyTree64();
      clipper.execute(ClipType.Union, FillRule.NonZero, tree);
      const visit = (node: PolyPath64) => {
        if (!node.poly || node.poly.length < 3) return;
        const polygon: Polygon = [toRing(node.poly, ox, oy, true)];
        for (let i = 0; i < node.count; i++) {
          const hole = node.child(i);
          if (hole.poly && hole.poly.length >= 3) polygon.push(toRing(hole.poly, ox, oy, false));
          for (let k = 0; k < hole.count; k++) visit(hole.child(k));
        }
        polygons.push(polygon);
      };
      for (let i = 0; i < tree.count; i++) visit(tree.child(i));
    }
    return {
      polygons,
      areaM2: this.totalM2,
      regionCount: polygons.length,
      contributions: this.contributions.slice(),
      loopCount: this.loopCount,
      bbox: compactBBox(bboxOfMultiPolygon(polygons), polygons),
    };
  }

  // ------------------------------------------------------------------------------------ merging

  /**
   * Merge clean polygons (in a frame whose origin is the absolute point cx, cy) into the grid.
   *
   * One spelling per place: a loop that lies across the 180° meridian arrives with longitudes
   * that run on past 180, while a loop wholly beyond the line arrives with longitudes from -180
   * up. Stored as they come, the ground they share would be held twice, a world apart. So a shape
   * is cut at the line, and what lies beyond it is stored where that ground is always written.
   * (`snapshot` puts the two halves of a block across the line together again.)
   */
  private merge(piece: Paths64, cx: number, cy: number): void {
    if (!piece.length) return;
    const b = getBoundsPaths(piece);
    if (b.left + cx >= -HALF_TURN && b.right + cx <= HALF_TURN) {
      this.mergeWithin(piece, b, cx, cy);
      return;
    }
    const first = Math.floor((b.left + cx + HALF_TURN) / TURN);
    const last = Math.ceil((b.right + cx + HALF_TURN) / TURN) - 1;
    for (let turn = first; turn <= last; turn++) {
      const west = turn * TURN - HALF_TURN - cx;
      const part = rectClip(
        { left: west, top: b.top, right: west + TURN, bottom: b.bottom },
        piece,
      );
      if (part.length) this.mergeWithin(part, getBoundsPaths(part), cx - turn * TURN, cy);
    }
  }

  private mergeWithin(piece: Paths64, b: Rect64, cx: number, cy: number): void {
    const top = TILE << TOP;
    const x1 = Math.floor((b.right + cx - 1) / top);
    const y1 = Math.floor((b.bottom + cy - 1) / top);
    for (let by = Math.floor((b.top + cy) / top); by <= y1; by++) {
      for (let bx = Math.floor((b.left + cx) / top); bx <= x1; bx++) {
        this.mergeInto(piece, cx, cy, TOP, bx, by);
      }
    }
  }

  private mergeInto(
    piece: Paths64,
    cx: number,
    cy: number,
    level: number,
    bx: number,
    by: number,
  ): void {
    // Already all territory, here or further up. Looking up matters: filling the last of four
    // blocks folds them into their parent (and possibly further), and the loops below, which are
    // still walking the siblings, would otherwise store the same ground again beneath it.
    if (this.insideFull(level, bx, by)) return;
    const key = keyOf(level, bx, by);
    const node = this.nodes.get(key);
    const size = TILE << level;
    const left = bx * size - cx;
    const bottom = by * size - cy;
    const rect: Rect64 = { left, top: bottom, right: left + size, bottom: bottom + size };
    const part = rectClip(rect, piece);
    if (!part.length) return;
    if (part.length === 1 && isRect(part[0]!, rect)) {
      this.fill(level, bx, by);
      return;
    }
    if (level > 0) {
      for (let j = 0; j < 2; j++) {
        for (let i = 0; i < 2; i++) this.mergeInto(part, cx, cy, level - 1, bx * 2 + i, by * 2 + j);
      }
      return;
    }
    // A tile: merge in the tile's own small coordinates.
    const moved = shift(part, -left, -bottom);
    const merged = node?.paths ? unite(node.paths, moved) : unite(moved, []);
    if (!merged.length) return;
    if (merged.length === 1 && isRect(merged[0]!, { left: 0, top: 0, right: TILE, bottom: TILE })) {
      this.fill(0, bx, by);
      return;
    }
    const area = areaM2(merged, by * TILE);
    if (node) {
      // A new block in the old one's place, never a change to the old one: checkpoints share
      // blocks with the builder they were taken from.
      this.totalM2 += area - node.areaM2;
      this.nodes.set(key, { ...node, paths: merged, areaM2: area });
    } else {
      this.store({ level: 0, bx, by, paths: merged, areaM2: area });
    }
  }

  /** True when this block, or a larger block that contains it, is stored as all territory. */
  private insideFull(level: number, bx: number, by: number): boolean {
    for (let l = level; l <= TOP; l++) {
      const node = this.nodes.get(keyOf(l, bx, by));
      if (node && node.paths === null) return true;
      bx = Math.floor(bx / 2);
      by = Math.floor(by / 2);
    }
    return false;
  }

  /** Mark a whole block as territory, then fold four full siblings into their parent. */
  private fill(level: number, bx: number, by: number): void {
    this.removeTree(level, bx, by);
    const size = TILE << level;
    this.store({ level, bx, by, paths: null, areaM2: areaM2([square(0, 0, size)], by * size) });
    if (level >= TOP) return;
    const px = Math.floor(bx / 2);
    const py = Math.floor(by / 2);
    for (let j = 0; j < 2; j++) {
      for (let i = 0; i < 2; i++) {
        const sibling = this.nodes.get(keyOf(level, px * 2 + i, py * 2 + j));
        if (!sibling || sibling.paths !== null) return;
      }
    }
    this.fill(level + 1, px, py);
  }

  private store(node: Node): void {
    this.nodes.set(keyOf(node.level, node.bx, node.by), node);
    this.totalM2 += node.areaM2;
    this.count(node, 1);
  }

  private count(node: Node, delta: number): void {
    let { bx, by } = node;
    for (let level = node.level + 1; level <= TOP; level++) {
      bx = Math.floor(bx / 2);
      by = Math.floor(by / 2);
      const key = keyOf(level, bx, by);
      const n = (this.below.get(key) ?? 0) + delta;
      if (n > 0) this.below.set(key, n);
      else this.below.delete(key);
    }
  }

  /** Remove a block and everything stored beneath it. */
  private removeTree(level: number, bx: number, by: number): void {
    const key = keyOf(level, bx, by);
    const node = this.nodes.get(key);
    if (node) {
      this.nodes.delete(key);
      this.totalM2 -= node.areaM2;
      this.count(node, -1);
    }
    if (level === 0 || !this.below.get(key)) return;
    for (let j = 0; j < 2; j++) {
      for (let i = 0; i < 2; i++) this.removeTree(level - 1, bx * 2 + i, by * 2 + j);
    }
  }

  /**
   * Territory inside `rect` (absolute units), as paths in the frame with origin (cx, cy). Shapes
   * are returned tile by tile, so neighbours share edges; full blocks are cut down to `rect`.
   */
  private collect(rect: Rect64, cx: number, cy: number): Paths64 {
    const out: Paths64 = [];
    const visit = (level: number, bx: number, by: number) => {
      const size = TILE << level;
      const left = bx * size;
      const bottom = by * size;
      if (
        left >= rect.right ||
        left + size <= rect.left ||
        bottom >= rect.bottom ||
        bottom + size <= rect.top
      )
        return;
      const key = keyOf(level, bx, by);
      const node = this.nodes.get(key);
      if (node) {
        if (node.paths) {
          for (const path of shift(node.paths, left - cx, bottom - cy)) out.push(path);
        } else {
          const l = Math.max(left, rect.left) - cx;
          const b = Math.max(bottom, rect.top) - cy;
          const r = Math.min(left + size, rect.right) - cx;
          const t = Math.min(bottom + size, rect.bottom) - cy;
          out.push([
            { x: l, y: b },
            { x: r, y: b },
            { x: r, y: t },
            { x: l, y: t },
          ]);
        }
        return;
      }
      if (level === 0 || !this.below.get(key)) return;
      for (let j = 0; j < 2; j++) {
        for (let i = 0; i < 2; i++) visit(level - 1, bx * 2 + i, by * 2 + j);
      }
    };
    const top = TILE << TOP;
    const x1 = Math.floor((rect.right - 1) / top);
    const y1 = Math.floor((rect.bottom - 1) / top);
    for (let by = Math.floor(rect.top / top); by <= y1; by++) {
      for (let bx = Math.floor(rect.left / top); bx <= x1; bx++) visit(TOP, bx, by);
    }
    return out;
  }

  // ------------------------------------------------------------------------------------ sealing

  /**
   * The ground that closes the gaps between `loops` and the territory around them (same frame as
   * `loops`).
   *
   * Sealing is local: adding loops can only close gaps that lie within one radius of them, and
   * whether a spot is sealed depends only on what is within three more radii of it. So only the
   * territory within four radii of the new loops is looked at, however large the whole has grown.
   * The work is done in centimetres on a local flat projection, because "12 metres" is not the
   * same number of degrees east-west as north-south.
   */
  private seal(loops: Paths64, cx: number, cy: number): Paths64 {
    const r = this.sealRadiusCm;
    const b = getBoundsPaths(loops);
    if (b.right - b.left > SEAL_MAX_SPAN || b.bottom - b.top > SEAL_MAX_SPAN) return [];
    const ky = CM_PER_UNIT;
    const kx = ky * Math.max(0.01, Math.cos((cy / DEG) * RAD));
    const reach = 4 * r + 100;
    const toCm = (paths: Paths64): Paths64 =>
      paths.map((path) =>
        path.map((pt) => ({ x: Math.round(pt.x * kx), y: Math.round(pt.y * ky) })),
      );

    const loopsCm = toCm(loops);
    let local = loopsCm;
    const around: Rect64 = {
      left: Math.floor(b.left - reach / kx) + cx,
      top: Math.floor(b.top - reach / ky) + cy,
      right: Math.ceil(b.right + reach / kx) + cx,
      bottom: Math.ceil(b.bottom + reach / ky) + cy,
    };
    const near = this.collect(around, cx, cy);
    // Ground beyond the 180° meridian is stored under its other spelling (see `merge`), a whole
    // turn away from where these loops would look for it. Fetch it from there, into this frame.
    for (const turn of [
      around.right > HALF_TURN ? TURN : 0,
      around.left < -HALF_TURN ? -TURN : 0,
    ]) {
      if (!turn) continue;
      const beyond = this.collect(
        { ...around, left: around.left - turn, right: around.right - turn },
        cx - turn,
        cy,
      );
      for (const path of beyond) near.push(path);
    }
    if (near.length) {
      // The new loops plus the territory within reach of them. (The same pass stitches tile seams.)
      const joined: Paths64 = [];
      const cut = new Clipper64();
      cut.addSubject(toCm(near));
      cut.addSubject(loopsCm);
      cut.addClip(offsetPolygons(loopsCm, reach));
      cut.execute(ClipType.Intersection, FillRule.NonZero, joined);
      if (joined.length) local = joined;
    }
    // Grow, then shrink back. The grown outline is smooth, so thinning it first makes the
    // shrinking step (the expensive one) about twice as fast without moving anything visibly.
    const grown = simplifyPaths(offsetPolygons(local, r), SEAL_SIMPLIFY_CM, true);
    const closed = offsetPolygons(grown, -(r + SEAL_INSET_CM));
    const out: Paths64 = [];
    for (const path of closed) {
      const back: Path64 = [];
      for (const pt of path) {
        const q = { x: Math.round(pt.x / kx), y: Math.round(pt.y / ky) };
        const prev = back[back.length - 1];
        if (!prev || prev.x !== q.x || prev.y !== q.y) back.push(q);
      }
      if (back.length >= 3) out.push(back);
    }
    return out;
  }

  // ---------------------------------------------------------------------------------- stitching

  /**
   * Groups of nodes that can possibly touch one another: blocks of 2^COARSE tiles that are
   * occupied and adjacent (corners included) belong to the same island. The last block before
   * the 180° meridian and the first one beyond it are adjacent too.
   */
  private islands(): Node[][] {
    const parent = new Map<string, string>();
    const find = (k: string): string => {
      let root = k;
      for (let p = parent.get(root); p !== undefined && p !== root; p = parent.get(root)) root = p;
      for (let cur = k; cur !== root;) {
        const next = parent.get(cur)!;
        parent.set(cur, root);
        cur = next;
      }
      return root;
    };
    const cellsOf = (node: Node): [number, number, number] => {
      if (node.level <= COARSE) {
        const shiftBy = 2 ** (COARSE - node.level);
        return [Math.floor(node.bx / shiftBy), Math.floor(node.by / shiftBy), 1];
      }
      const span = 2 ** (node.level - COARSE);
      return [node.bx * span, node.by * span, span];
    };
    for (const node of this.nodes.values()) {
      const [x0, y0, span] = cellsOf(node);
      const first = `${x0},${y0}`;
      for (let j = 0; j < span; j++) {
        for (let i = 0; i < span; i++) {
          const k = `${x0 + i},${y0 + j}`;
          if (!parent.has(k)) parent.set(k, k);
          parent.set(find(k), find(first));
        }
      }
    }
    for (const k of [...parent.keys()]) {
      const comma = k.indexOf(',');
      const x = Number(k.slice(0, comma));
      const y = Number(k.slice(comma + 1));
      for (let j = -1; j <= 1; j++) {
        for (let i = 0; i <= 1; i++) {
          if (i === 0 && j <= 0) continue; // each pair once: east, north-east, south-east, north
          const other = `${x + i},${y + j}`;
          if (parent.has(other)) parent.set(find(other), find(k));
        }
      }
      if (x !== LAST_CELL) continue;
      for (let j = -1; j <= 1; j++) {
        const other = `${FIRST_CELL},${y + j}`;
        if (parent.has(other)) parent.set(find(other), find(k));
      }
    }
    const groups = new Map<string, Node[]>();
    for (const node of this.nodes.values()) {
      const [x0, y0] = cellsOf(node);
      const root = find(`${x0},${y0}`);
      const group = groups.get(root);
      if (group) group.push(node);
      else groups.set(root, [node]);
    }
    // A stable order, so the same territory always comes out as the same list of polygons.
    const order = (n: Node) => [n.level, n.by, n.bx] as const;
    const cmp = (a: Node, b: Node) => {
      const [al, ay, ax] = order(a);
      const [bl, by, bx] = order(b);
      return ay * 2 ** al - by * 2 ** bl || ax * 2 ** al - bx * 2 ** bl || al - bl;
    };
    const out = [...groups.values()];
    for (const group of out) group.sort(cmp);
    return out.sort((a, b) => cmp(a[0]!, b[0]!));
  }
}

// ------------------------------------------------------------------------------------- helpers

/** The columns of coarse blocks a node lies in: the first, and how many. */
function columnsOf(node: Node): [first: number, count: number] {
  if (node.level <= COARSE) return [Math.floor(node.bx / 2 ** (COARSE - node.level)), 1];
  const span = 2 ** (node.level - COARSE);
  return [node.bx * span, span];
}

/** True for an island with ground next to the 180° meridian on both sides of it. */
function liesAcrossLine(island: readonly Node[]): boolean {
  let west = false;
  let east = false;
  for (const node of island) {
    const [first, count] = columnsOf(node);
    if (first <= LAST_CELL && LAST_CELL < first + count) west = true;
    if (first <= FIRST_CELL && FIRST_CELL < first + count) east = true;
    if (west && east) return true;
  }
  return false;
}

/**
 * A multipolygon as clean integer paths around a nearby origin: outer rings counter-clockwise,
 * holes clockwise, overlaps dissolved. Null when nothing usable is left.
 */
function toLocal(mp: MultiPolygon): { paths: Paths64; cx: number; cy: number } | null {
  const bbox: BBox | null = bboxOfMultiPolygon(mp);
  if (!bbox) return null;
  const cx = Math.round(((bbox[0] + bbox[2]) / 2) * DEG);
  const cy = Math.round(((bbox[1] + bbox[3]) / 2) * DEG);
  const raw: Paths64 = [];
  for (const polygon of mp) {
    for (let r = 0; r < polygon.length; r++) {
      const ring = polygon[r]!;
      if (ring.length < 4) continue;
      const path: Path64 = [];
      // Skip the duplicated closing vertex.
      for (let i = 0; i < ring.length - 1; i++) {
        const p = ring[i]!;
        const pt = { x: Math.round(p[0] * DEG) - cx, y: Math.round(p[1] * DEG) - cy };
        const prev = path[path.length - 1];
        if (!prev || prev.x !== pt.x || prev.y !== pt.y) path.push(pt);
      }
      if (path.length < 3) continue;
      // Outer rings must wind positively and holes negatively for the non-zero fill rule.
      if (signedArea2(path) > 0 !== (r === 0)) path.reverse();
      raw.push(path);
    }
  }
  if (!raw.length) return null;
  const paths = unite(raw, []);
  return paths.length ? { paths, cx, cy } : null;
}

/**
 * Ground on both sides of the 180° meridian has a box that runs all the way round the world the
 * long way. Give the box that runs across the line instead (its east edge is then past 180), so
 * that "show my territory" shows an island and not the Pacific.
 */
function compactBBox(bbox: BBox | null, polygons: MultiPolygon): BBox | null {
  if (!bbox || bbox[2] - bbox[0] <= 180) return bbox;
  let west = Infinity;
  let east = -Infinity;
  for (const polygon of polygons) {
    for (const [lng] of polygon[0] ?? []) {
      const turned = lng < 0 ? lng + 360 : lng;
      if (turned < west) west = turned;
      if (turned > east) east = turned;
    }
  }
  return east - west < bbox[2] - bbox[0] ? [west, bbox[1], east, bbox[3]] : bbox;
}

function toRing(path: Path64, ox: number, oy: number, wantPositive: boolean): Ring {
  const pts = signedArea2(path) > 0 === wantPositive ? path : path.slice().reverse();
  const ring: Ring = pts.map((pt): LngLat => [(pt.x + ox) / DEG, (pt.y + oy) / DEG]);
  ring.push([ring[0]![0], ring[0]![1]]);
  return ring;
}

/** Twice the signed planar area; only its sign is used. Relative to the first point to stay exact. */
function signedArea2(path: Path64): number {
  const o = path[0]!;
  let sum = 0;
  for (let i = 1; i < path.length - 1; i++) {
    const a = path[i]!;
    const b = path[i + 1]!;
    sum += (a.x - o.x) * (b.y - o.y) - (b.x - o.x) * (a.y - o.y);
  }
  return sum;
}

/** Net spherical area (holes subtract) of integer paths whose y origin is `oy`, in m². */
function areaM2(paths: Paths64, oy: number): number {
  let sum = 0;
  for (const path of paths) {
    const n = path.length;
    if (n < 3) continue;
    let prev = path[n - 2]!;
    let cur = path[n - 1]!;
    for (let i = 0; i < n; i++) {
      const next = path[i]!;
      sum += (next.x - prev.x) * Math.sin(((cur.y + oy) / DEG) * RAD);
      prev = cur;
      cur = next;
    }
  }
  return Math.abs((sum / DEG) * RAD * EARTH_RADIUS_M * EARTH_RADIUS_M) / 2;
}

function unite(a: Paths64, b: Paths64): Paths64 {
  const out: Paths64 = [];
  const clipper = new Clipper64();
  clipper.addSubject(a);
  if (b.length) clipper.addClip(b);
  clipper.execute(ClipType.Union, FillRule.NonZero, out);
  return out;
}

function shift(paths: Paths64, dx: number, dy: number): Paths64 {
  return paths.map((path) => path.map((pt) => ({ x: pt.x + dx, y: pt.y + dy })));
}

function square(x: number, y: number, size: number): Path64 {
  return [
    { x, y },
    { x: x + size, y },
    { x: x + size, y: y + size },
    { x, y: y + size },
  ];
}

/** True when `path` is exactly the rectangle, wound positively (so it is ground, not a hole). */
function isRect(path: Path64, rect: Rect64): boolean {
  if (path.length !== 4) return false;
  for (const pt of path) {
    if ((pt.x !== rect.left && pt.x !== rect.right) || (pt.y !== rect.top && pt.y !== rect.bottom))
      return false;
  }
  return signedArea2(path) === 2 * (rect.right - rect.left) * (rect.bottom - rect.top);
}

/** Grow (positive) or shrink (negative) clean polygons by `deltaCm`, rounding the corners. */
function offsetPolygons(paths: Paths64, deltaCm: number): Paths64 {
  if (!paths.length) return [];
  const co = new ClipperOffset(2, SEAL_ARC_TOLERANCE_CM);
  co.addPaths(paths, JoinType.Round, EndType.Polygon);
  const out: Paths64 = [];
  co.execute(deltaCm, out);
  return out;
}

/** Build a territory from scratch. Inputs may be in any order. `gapM`: see TerritoryBuilder. */
export function buildTerritory(
  inputs: readonly TerritoryInput[],
  onProgress?: (done: number, total: number) => void,
  gapM = 0,
): Territory {
  const sorted = inputs.slice().sort(compareInputs);
  const builder = new TerritoryBuilder(gapM);
  for (let i = 0; i < sorted.length; i++) {
    builder.add(sorted[i]!);
    if (onProgress && (i % 25 === 24 || i === sorted.length - 1)) onProgress(i + 1, sorted.length);
  }
  return builder.snapshot();
}
