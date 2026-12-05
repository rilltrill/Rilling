import {
  Clipper64,
  ClipType,
  FillRule,
  PolyTree64,
  area as pathArea,
  type Path64,
  type Paths64,
  type PolyPath64,
} from 'clipper2-ts';
import type {
  ActivityContribution,
  LngLat,
  MultiPolygon,
  Polygon,
  Ring,
  Territory,
} from '../types';
import { EMPTY_TERRITORY } from '../types';
import { bboxOfMultiPolygon, EARTH_RADIUS_M } from './measure';

/**
 * TERRITORY = the union of every counted activity's loops.
 *
 * Unions are topological, so they are done directly on longitude/latitude scaled to integers
 * (1e-7 degrees, about a centimetre) and shifted to a nearby origin to keep the numbers small.
 * Activities are added oldest-first so each one can be credited with exactly the ground it added.
 */

const DEG = 1e7;
const RAD = Math.PI / 180;

export interface TerritoryInput {
  activityId: string;
  /** Epoch ms; decides the order in which ground is credited. */
  startTime: number;
  polygons: MultiPolygon;
}

export function compareInputs(a: TerritoryInput, b: TerritoryInput): number {
  return a.startTime - b.startTime || (a.activityId < b.activityId ? -1 : a.activityId > b.activityId ? 1 : 0);
}

/** Incrementally builds a territory. Feed activities in chronological order. */
export class TerritoryBuilder {
  private origin: [number, number] | null = null;
  private paths: Paths64 = [];
  private totalM2 = 0;
  private loopCount = 0;
  private readonly contributions: ActivityContribution[] = [];
  private last: TerritoryInput | null = null;

  /**
   * Continue from a previously built territory (e.g. one restored from storage) so that newer
   * activities can be appended without replaying history. `last` is the newest activity already
   * included.
   */
  static resume(
    territory: Territory,
    last: { activityId: string; startTime: number } | null,
  ): TerritoryBuilder {
    const b = new TerritoryBuilder();
    b.paths = b.toPaths(territory.polygons);
    b.totalM2 = territory.areaM2;
    b.loopCount = territory.loopCount;
    b.contributions.push(...territory.contributions);
    b.last = last ? { ...last, polygons: [] } : null;
    return b;
  }

  /** True if `input` can be appended without breaking chronological crediting. */
  canAppend(input: TerritoryInput): boolean {
    return !this.last || compareInputs(this.last, input) <= 0;
  }

  /** Number of activities added so far. */
  get size(): number {
    return this.contributions.length;
  }

  add(input: TerritoryInput): ActivityContribution {
    const incoming = this.toPaths(input.polygons);
    let loopAreaM2 = 0;
    if (incoming.length) {
      loopAreaM2 = this.areaM2(incoming);
      const merged: Paths64 = [];
      const clipper = new Clipper64();
      clipper.addSubject(this.paths);
      clipper.addClip(incoming);
      clipper.execute(ClipType.Union, FillRule.NonZero, merged);
      this.paths = merged;
    }
    const after = incoming.length ? this.areaM2(this.paths) : this.totalM2;
    // Area can only grow; guard against sub-square-metre rounding noise.
    const gained = Math.max(0, after - this.totalM2);
    this.totalM2 = Math.max(this.totalM2, after);
    this.loopCount += input.polygons.length;
    const contribution: ActivityContribution = {
      activityId: input.activityId,
      loopAreaM2,
      loopCount: input.polygons.length,
      gainedM2: gained < 0.5 ? 0 : gained,
      totalAfterM2: this.totalM2,
    };
    this.contributions.push(contribution);
    this.last = { activityId: input.activityId, startTime: input.startTime, polygons: [] };
    return contribution;
  }

  snapshot(): Territory {
    if (!this.paths.length) {
      return { ...EMPTY_TERRITORY, contributions: this.contributions.slice() };
    }
    const tree = new PolyTree64();
    const clipper = new Clipper64();
    clipper.addSubject(this.paths);
    clipper.execute(ClipType.Union, FillRule.NonZero, tree);
    const polygons: MultiPolygon = [];
    const visit = (node: PolyPath64) => {
      if (!node.poly || node.poly.length < 3) return;
      const polygon: Polygon = [this.toRing(node.poly, true)];
      for (let i = 0; i < node.count; i++) {
        const hole = node.child(i);
        if (hole.poly && hole.poly.length >= 3) polygon.push(this.toRing(hole.poly, false));
        for (let k = 0; k < hole.count; k++) visit(hole.child(k));
      }
      polygons.push(polygon);
    };
    for (let i = 0; i < tree.count; i++) visit(tree.child(i));
    return {
      polygons,
      areaM2: this.totalM2,
      regionCount: polygons.length,
      contributions: this.contributions.slice(),
      loopCount: this.loopCount,
      bbox: bboxOfMultiPolygon(polygons),
    };
  }

  private toPaths(mp: MultiPolygon): Paths64 {
    const out: Paths64 = [];
    for (const polygon of mp) {
      for (let r = 0; r < polygon.length; r++) {
        const ring = polygon[r]!;
        if (ring.length < 4) continue;
        if (!this.origin) {
          this.origin = [Math.round(ring[0]![0] * DEG), Math.round(ring[0]![1] * DEG)];
        }
        const [ox, oy] = this.origin;
        const path: Path64 = [];
        // Skip the duplicated closing vertex.
        for (let i = 0; i < ring.length - 1; i++) {
          const p = ring[i]!;
          const pt = { x: Math.round(p[0] * DEG) - ox, y: Math.round(p[1] * DEG) - oy };
          const prev = path[path.length - 1];
          if (!prev || prev.x !== pt.x || prev.y !== pt.y) path.push(pt);
        }
        if (path.length < 3) continue;
        // Outer rings must wind positively and holes negatively for the non-zero fill rule.
        const positive = pathArea(path) > 0;
        if (positive !== (r === 0)) path.reverse();
        out.push(path);
      }
    }
    return out;
  }

  private toRing(path: Path64, wantPositive: boolean): Ring {
    const [ox, oy] = this.origin ?? [0, 0];
    const pts = pathArea(path) > 0 === wantPositive ? path : path.slice().reverse();
    const ring: Ring = pts.map((pt): LngLat => [(pt.x + ox) / DEG, (pt.y + oy) / DEG]);
    ring.push([ring[0]![0], ring[0]![1]]);
    return ring;
  }

  /** Net spherical area (holes subtract) of integer paths, in m². */
  private areaM2(paths: Paths64): number {
    const oy = this.origin ? this.origin[1] : 0;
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
}

/** Build a territory from scratch. Inputs may be in any order. */
export function buildTerritory(
  inputs: readonly TerritoryInput[],
  onProgress?: (done: number, total: number) => void,
): Territory {
  const sorted = inputs.slice().sort(compareInputs);
  const builder = new TerritoryBuilder();
  for (let i = 0; i < sorted.length; i++) {
    builder.add(sorted[i]!);
    if (onProgress && (i % 25 === 24 || i === sorted.length - 1)) onProgress(i + 1, sorted.length);
  }
  return builder.snapshot();
}
