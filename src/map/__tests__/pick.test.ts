import { describe, expect, it, vi } from 'vitest';
import { computeLoops, ingestActivity } from '../../core/engine';
import {
  bboxOfPoints,
  haversineM,
  makeLocalProjection,
  polygonAreaM2,
} from '../../core/geo/measure';
import { encodePolyline } from '../../core/geo/polyline';
import { DEFAULT_LOOP_PARAMS } from '../../core/types';
import type { Activity, ActivityLoops, LngLat, Polygon } from '../../core/types';
import { pointInPolygon, runsAt } from '../pick';

// On a busy machine a test here can take many times longer than usual, so the limit on how long
// a test may run is a generous one. A test that hangs still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

/**
 * Which run does a tap mean? These tests check the answer against independent geometry (great
 * circle distances, a winding-number test) rather than against the flat-map shortcut the picker
 * uses, at latitudes where a degree of longitude is anything from 111 km to 20 km.
 */

type XY = [x: number, y: number];

const T0 = Date.UTC(2026, 5, 1, 8);

const QUITO: LngLat = [-78.4678, -0.1807];
const NYC: LngLat = [-73.9712, 40.7831];
const TROMSO: LngLat = [18.9553, 69.6492];
const SYDNEY: LngLat = [151.2093, -33.8688];
const LONGYEARBYEN: LngLat = [15.6356, 78.2232];
/** On the island of Taveuni, where roads really do cross the 180th meridian. */
const TAVEUNI: LngLat = [180, -16.8];

/** Deterministic pseudo-random numbers in [0, 1). */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A point `x` metres east and `y` metres north of `origin`. */
function at(origin: LngLat, x: number, y: number): LngLat {
  return makeLocalProjection(origin).toLngLat(x, y);
}

function place(origin: LngLat, shape: readonly XY[]): LngLat[] {
  const proj = makeLocalProjection(origin);
  return shape.map(([x, y]) => proj.toLngLat(x, y));
}

/** A stored run with the given route, built by hand (no cleaning, so vertices stay where put). */
function runOf(id: string, segments: LngLat[][], patch: Partial<Activity> = {}): Activity {
  return {
    id,
    source: 'file',
    sourceId: id,
    name: id,
    sport: 'run',
    sportGuessed: false,
    startTime: T0,
    distanceM: 1000,
    durationS: null,
    track: segments.map((s) => encodePolyline(s, 6)),
    trackDetail: 'full',
    pointCount: segments.reduce((n, s) => n + s.length, 0),
    bbox: bboxOfPoints(segments) ?? [0, 0, 0, 0],
    importedAt: T0,
    ...patch,
  };
}

function loopsOf(id: string, polygons: Polygon[], areasM2?: number[]): ActivityLoops {
  const areas = areasM2 ?? polygons.map((p) => polygonAreaM2(p));
  return {
    activityId: id,
    key: 'test',
    polygons,
    areasM2: areas,
    areaM2: areas.reduce((a, b) => a + b, 0),
    endGapM: 0,
    bridge: null,
  };
}

/** A straight stretch from (x0, y0) to (x1, y1), in metres. */
function line(x0: number, y0: number, x1: number, y1: number): XY[] {
  return [
    [x0, y0],
    [x1, y1],
  ];
}

function rectXY(x0: number, y0: number, x1: number, y1: number): XY[] {
  return [
    [x0, y0],
    [x1, y0],
    [x1, y1],
    [x0, y1],
    [x0, y0],
  ];
}

const NO_LOOPS: ReadonlyMap<string, ActivityLoops> = new Map();

/** Brings a longitude into [-180, 180), as recorded GPS samples are. */
const wrap = (lng: number) => ((((lng + 180) % 360) + 360) % 360) - 180;

/**
 * Distance from `p` to a route, the slow and obviously correct way: walk every segment in steps
 * of 20 cm and take the nearest great-circle distance.
 */
function referenceDistanceM(p: LngLat, segments: readonly LngLat[][]): number {
  let best = Infinity;
  for (const seg of segments) {
    for (let i = 1; i < seg.length; i++) {
      const a = seg[i - 1]!;
      const b = seg[i]!;
      const steps = Math.max(1, Math.ceil(haversineM(a, b) / 0.2));
      for (let k = 0; k <= steps; k++) {
        const t = k / steps;
        const d = haversineM(p, [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
        if (d < best) best = d;
      }
    }
  }
  return best;
}

/** Point in polygon by winding number: a different algorithm from the ray casting under test. */
function windingContains(p: LngLat, polygon: readonly (readonly LngLat[])[]): boolean {
  const wind = (ring: readonly LngLat[]): number => {
    let total = 0;
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i]!;
      const b = ring[(i + 1) % ring.length]!;
      const a1 = Math.atan2(a[1] - p[1], a[0] - p[0]);
      const a2 = Math.atan2(b[1] - p[1], b[0] - p[0]);
      let d = a2 - a1;
      while (d > Math.PI) d -= 2 * Math.PI;
      while (d < -Math.PI) d += 2 * Math.PI;
      total += d;
    }
    return Math.round(total / (2 * Math.PI));
  };
  if (!polygon.length || wind(polygon[0]!) === 0) return false;
  for (let h = 1; h < polygon.length; h++) if (wind(polygon[h]!) !== 0) return false;
  return true;
}

describe('pointInPolygon', () => {
  const square: LngLat[] = [
    [0, 0],
    [4, 0],
    [4, 4],
    [0, 4],
    [0, 0],
  ];

  it('tells inside from outside for a plain square, whichever way the ring winds', () => {
    for (const ring of [square, square.slice().reverse()]) {
      expect(pointInPolygon([2, 2], [ring])).toBe(true);
      expect(pointInPolygon([0.001, 3.999], [ring])).toBe(true);
      expect(pointInPolygon([-0.001, 2], [ring])).toBe(false);
      expect(pointInPolygon([2, 4.001], [ring])).toBe(false);
      expect(pointInPolygon([5, 5], [ring])).toBe(false);
    }
  });

  it('does not need the closing point to be repeated', () => {
    const open = square.slice(0, 4);
    expect(pointInPolygon([2, 2], [open])).toBe(true);
    expect(pointInPolygon([4.5, 2], [open])).toBe(false);
  });

  it('treats a hole as outside and the ground around the hole as inside', () => {
    const hole: LngLat[] = [
      [1, 1],
      [1, 3],
      [3, 3],
      [3, 1],
      [1, 1],
    ];
    expect(pointInPolygon([2, 2], [square, hole])).toBe(false);
    expect(pointInPolygon([0.5, 2], [square, hole])).toBe(true);
    expect(pointInPolygon([3.5, 3.5], [square, hole])).toBe(true);
    expect(pointInPolygon([9, 9], [square, hole])).toBe(false);
  });

  it('respects every hole, not just the first', () => {
    const holeA: LngLat[] = [
      [0.5, 0.5],
      [0.5, 1.5],
      [1.5, 1.5],
      [1.5, 0.5],
      [0.5, 0.5],
    ];
    const holeB: LngLat[] = [
      [2.5, 2.5],
      [2.5, 3.5],
      [3.5, 3.5],
      [3.5, 2.5],
      [2.5, 2.5],
    ];
    expect(pointInPolygon([1, 1], [square, holeA, holeB])).toBe(false);
    expect(pointInPolygon([3, 3], [square, holeA, holeB])).toBe(false);
    expect(pointInPolygon([2, 2], [square, holeA, holeB])).toBe(true);
  });

  it('is not fooled by the notch of a U-shaped loop', () => {
    const u: LngLat[] = [
      [0, 0],
      [5, 0],
      [5, 5],
      [4, 5],
      [4, 1],
      [1, 1],
      [1, 5],
      [0, 5],
      [0, 0],
    ];
    expect(pointInPolygon([2.5, 3], [u])).toBe(false); // in the notch
    expect(pointInPolygon([0.5, 3], [u])).toBe(true); // left arm
    expect(pointInPolygon([4.5, 3], [u])).toBe(true); // right arm
    expect(pointInPolygon([2.5, 0.5], [u])).toBe(true); // the bottom
  });

  it('counts a corner once when the tap is level with it', () => {
    // The classic ray-casting slip: a point at exactly the latitude of a vertex.
    const diamond: LngLat[] = [
      [0, 1],
      [1, 0],
      [0, -1],
      [-1, 0],
      [0, 1],
    ];
    expect(pointInPolygon([0, 0], [diamond])).toBe(true);
    expect(pointInPolygon([0.5, 0], [diamond])).toBe(true);
    expect(pointInPolygon([-0.5, 0], [diamond])).toBe(true);
    expect(pointInPolygon([2, 0], [diamond])).toBe(false);
    expect(pointInPolygon([-2, 0], [diamond])).toBe(false);
    expect(pointInPolygon([-2, 1], [diamond])).toBe(false);
    expect(pointInPolygon([-2, -1], [diamond])).toBe(false);
  });

  it('says "outside" for shapes with no inside, without throwing', () => {
    expect(pointInPolygon([0, 0], [])).toBe(false);
    expect(pointInPolygon([0, 0], [[]])).toBe(false);
    expect(pointInPolygon([0, 0], [[[0, 0]]])).toBe(false);
    expect(
      pointInPolygon(
        [1, 0],
        [
          [
            [0, 0],
            [2, 0],
          ],
        ],
      ),
    ).toBe(false);
    // A line run there and back along a diagonal encloses nothing.
    expect(
      pointInPolygon(
        [1.5, 1],
        [
          [
            [0, 0],
            [2, 2],
            [0, 0],
          ],
        ],
      ),
    ).toBe(false);
  });

  it('agrees with a winding-number test on 150 random star-shaped loops with holes', () => {
    const r = rng(20261205);
    let inside = 0;
    let checked = 0;
    for (let n = 0; n < 150; n++) {
      // Rings as the engine stores them: longitudes may run past 180 for runs across the antimeridian.
      const cx = [-73.97, 18.95, 179.9995, -180.0005, 0][n % 5]! + (r() - 0.5) * 0.01;
      const cy = (r() - 0.5) * 140;
      const corners = 5 + Math.floor(r() * 14);
      const star = (scale: number, reverse: boolean): LngLat[] => {
        const ring: LngLat[] = [];
        for (let i = 0; i < corners; i++) {
          const angle = ((i + r() * 0.8) / corners) * 2 * Math.PI;
          const radius = scale * (0.35 + 0.65 * r());
          ring.push([cx + Math.cos(angle) * radius * 2, cy + Math.sin(angle) * radius]);
        }
        if (reverse) ring.reverse();
        ring.push([ring[0]![0], ring[0]![1]]);
        return ring;
      };
      const outer = star(0.004, r() < 0.5);
      // The hole sits well inside the smallest radius the outer ring can have.
      const polygon = r() < 0.5 ? [outer, star(0.001, r() < 0.5)] : [outer];
      for (let k = 0; k < 40; k++) {
        const p: LngLat = [cx + (r() - 0.5) * 0.02, cy + (r() - 0.5) * 0.01];
        const expected = windingContains(p, polygon);
        expect(pointInPolygon(p, polygon), `polygon ${n}, point ${JSON.stringify(p)}`).toBe(
          expected,
        );
        if (expected) inside++;
        checked++;
      }
    }
    // The sample must exercise both answers, or the comparison proves nothing.
    expect(inside).toBeGreaterThan(checked * 0.1);
    expect(inside).toBeLessThan(checked * 0.9);
  });
});

describe('runsAt: taps near a route', () => {
  const places: [string, LngLat][] = [
    ['Quito (equator)', QUITO],
    ['New York', NYC],
    ['Sydney', SYDNEY],
    ['Tromsø (69°N)', TROMSO],
    ['Longyearbyen (78°N)', LONGYEARBYEN],
  ];

  it.each(places)(
    'in %s: 9 m from the route is a hit and 11 m is a miss at a 10 m tolerance, in every direction',
    (_name, origin) => {
      const routes: Record<string, LngLat[][]> = {
        ns: [place(origin, line(0, -300, 0, 300))],
        ew: [place(origin, line(-300, 0, 300, 0))],
        diag: [place(origin, line(-300, -300, 300, 300))],
      };
      const k = Math.SQRT1_2;
      const cases: [id: string, near: XY, far: XY][] = [
        ['ns', [9, 40], [11, 40]],
        ['ns', [-9, -120], [-11, -120]],
        ['ew', [40, 9], [40, 11]],
        ['ew', [-120, -9], [-120, -11]],
        ['diag', [50 + 9 * k, 50 - 9 * k], [50 + 11 * k, 50 - 11 * k]],
        ['diag', [-80 - 9 * k, -80 + 9 * k], [-80 - 11 * k, -80 + 11 * k]],
      ];
      for (const [id, near, far] of cases) {
        const segments = routes[id]!;
        const run = runOf(id, segments);
        const hit = at(origin, near[0], near[1]);
        const miss = at(origin, far[0], far[1]);
        // The fixture itself is checked against great-circle distances first.
        expect(referenceDistanceM(hit, segments)).toBeGreaterThan(8.7);
        expect(referenceDistanceM(hit, segments)).toBeLessThan(9.3);
        expect(referenceDistanceM(miss, segments)).toBeGreaterThan(10.7);
        expect(runsAt(hit, 10, [run], NO_LOOPS), `${id} ${JSON.stringify(near)}`).toEqual([id]);
        expect(runsAt(miss, 10, [run], NO_LOOPS), `${id} ${JSON.stringify(far)}`).toEqual([]);
      }
    },
  );

  it.each(places)(
    'in %s: a tap just outside the box around the run still counts when it is within tolerance',
    (_name, origin) => {
      // A straight north-south run has a box of zero width, a straight east-west run one of zero
      // height: every near miss is "outside the box", and at high latitude 10 m is three times as
      // many degrees of longitude as of latitude.
      const northSouth = runOf('ns', [place(origin, line(0, 0, 0, 400))]);
      const eastWest = runOf('ew', [place(origin, line(0, 0, 400, 0))]);
      for (const x of [-9.5, 9.5]) {
        expect(runsAt(at(origin, x, 200), 10, [northSouth], NO_LOOPS)).toEqual(['ns']);
        expect(runsAt(at(origin, 200, x), 10, [eastWest], NO_LOOPS)).toEqual(['ew']);
      }
      // Past the end of the run, off the corner of its box: 6.7 m east and 6.7 m north is 9.5 m.
      expect(runsAt(at(origin, 6.7, 406.7), 10, [northSouth], NO_LOOPS)).toEqual(['ns']);
      expect(runsAt(at(origin, 406.7, 6.7), 10, [eastWest], NO_LOOPS)).toEqual(['ew']);
      expect(runsAt(at(origin, -6.7, -6.7), 10, [northSouth], NO_LOOPS)).toEqual(['ns']);
      // ... but 8 m and 8 m is 11.3 m: a miss.
      expect(runsAt(at(origin, 8, 408), 10, [northSouth], NO_LOOPS)).toEqual([]);
      expect(runsAt(at(origin, 408, 8), 10, [eastWest], NO_LOOPS)).toEqual([]);
    },
  );

  it('measures to the line between two far-apart samples, not just to the samples', () => {
    // A straight road recorded as two points 1.2 km apart.
    const run = runOf('long', [place(NYC, line(0, 0, 1200, 0))]);
    expect(runsAt(at(NYC, 600, 4), 10, [run], NO_LOOPS)).toEqual(['long']);
    expect(runsAt(at(NYC, 317, -8), 10, [run], NO_LOOPS)).toEqual(['long']);
    expect(runsAt(at(NYC, 600, 14), 10, [run], NO_LOOPS)).toEqual([]);
  });

  it('does not extend a route past its ends', () => {
    const run = runOf('stub', [place(NYC, line(0, 0, 200, 0))]);
    expect(runsAt(at(NYC, 207, 0), 10, [run], NO_LOOPS)).toEqual(['stub']);
    expect(runsAt(at(NYC, 215, 0), 10, [run], NO_LOOPS)).toEqual([]);
    expect(runsAt(at(NYC, -215, 0), 10, [run], NO_LOOPS)).toEqual([]);
  });

  it('does not invent a line across a pause between two stretches of a run', () => {
    // Two recorded stretches with 300 m missing in between (watch paused on a ferry, say).
    const run = runOf('paused', [place(NYC, line(0, 0, 200, 0)), place(NYC, line(500, 0, 700, 0))]);
    expect(runsAt(at(NYC, 100, 3), 10, [run], NO_LOOPS)).toEqual(['paused']);
    expect(runsAt(at(NYC, 600, -3), 10, [run], NO_LOOPS)).toEqual(['paused']);
    expect(runsAt(at(NYC, 350, 0), 10, [run], NO_LOOPS)).toEqual([]);
  });

  it('lists the nearest route first, whatever order the runs are stored in', () => {
    const a = runOf('a-8m', [place(TROMSO, line(8, -200, 8, 200))]);
    const b = runOf('b-2m', [place(TROMSO, line(-2, -200, -2, 200))]);
    const c = runOf('c-5m', [place(TROMSO, line(-200, 5, 200, 5))]);
    const d = runOf('d-30m', [place(TROMSO, line(30, -200, 30, 200))]);
    const tap = at(TROMSO, 0, 0);
    const expected = ['b-2m', 'c-5m', 'a-8m'];
    for (const order of [
      [a, b, c, d],
      [d, c, b, a],
      [c, a, d, b],
    ]) {
      expect(runsAt(tap, 10, order, NO_LOOPS)).toEqual(expected);
    }
  });

  it('gives the same answer wherever on the wrapped-around world map the tap lands', () => {
    // Panning the map around the globe yields tap longitudes outside the usual range.
    const run = runOf('nyc', [place(NYC, line(0, -100, 0, 100))]);
    const tap = at(NYC, 4, 20);
    for (const turns of [-2, -1, 0, 1, 2, 5]) {
      expect(runsAt([tap[0] + 360 * turns, tap[1]], 10, [run], NO_LOOPS), `${turns} turns`).toEqual(
        ['nyc'],
      );
    }
    // The same spot on the other side of the planet is not the same spot.
    expect(runsAt([tap[0] + 180, tap[1]], 10, [run], NO_LOOPS)).toEqual([]);
    expect(runsAt([tap[0], -tap[1]], 10, [run], NO_LOOPS)).toEqual([]);
  });

  it('ignores runs that have no drawable route, without throwing', () => {
    const empty = runOf('empty', []);
    const blank = runOf('blank', [], { track: [''] });
    const dot = runOf('dot', [[at(NYC, 0, 0)]]);
    const real = runOf('real', [place(NYC, line(0, 0, 50, 0))]);
    expect(runsAt(at(NYC, 0, 0), 10, [empty, blank, dot], NO_LOOPS)).toEqual([]);
    expect(runsAt(at(NYC, 0, 0), 10, [empty, blank, dot, real], NO_LOOPS)).toEqual(['real']);
    expect(runsAt(at(NYC, 0, 0), 10, [], NO_LOOPS)).toEqual([]);
  });

  it('agrees with great-circle distances for 400 random taps around random routes', () => {
    const r = rng(7);
    let hits = 0;
    let total = 0;
    for (let n = 0; n < 40; n++) {
      const origin = places[n % places.length]![1];
      const shape: XY[] = [[0, 0]];
      let heading = r() * 2 * Math.PI;
      const legs = 3 + Math.floor(r() * 6);
      for (let i = 0; i < legs; i++) {
        heading += (r() - 0.5) * 2.4;
        const step = 15 + r() * 70;
        const last = shape[shape.length - 1]!;
        shape.push([last[0] + Math.cos(heading) * step, last[1] + Math.sin(heading) * step]);
      }
      const segments = [place(origin, shape)];
      const run = runOf(`r${n}`, segments);
      for (let k = 0; k < 10; k++) {
        const i = Math.floor(r() * (shape.length - 1));
        const t = r();
        const a = shape[i]!;
        const b = shape[i + 1]!;
        const tap = at(
          origin,
          a[0] + (b[0] - a[0]) * t + (r() - 0.5) * 50,
          a[1] + (b[1] - a[1]) * t + (r() - 0.5) * 50,
        );
        const tolerance = 3 + r() * 20;
        const d = referenceDistanceM(tap, segments);
        // Skip only the taps too close to the edge for a 20 cm reference to call.
        if (Math.abs(d - tolerance) < 0.35) continue;
        const found = runsAt(tap, tolerance, [run], NO_LOOPS).length === 1;
        expect(found, `route ${n}, tap ${k}: ${d.toFixed(2)} m at ${tolerance.toFixed(2)} m`).toBe(
          d < tolerance,
        );
        if (found) hits++;
        total++;
      }
    }
    expect(total).toBeGreaterThan(300);
    expect(hits).toBeGreaterThan(total * 0.15);
    expect(hits).toBeLessThan(total * 0.85);
  });
});

describe('runsAt: taps inside a loop', () => {
  // A 400 m square loop: its middle is 200 m from the route, far outside any tap tolerance.
  const square = place(NYC, rectXY(0, 0, 400, 400));
  const loopRun = runOf('square', [square]);
  const squareLoops = loopsOf('square', [[square]]);

  it('finds a run from the middle of the ground it encloses', () => {
    const loops = new Map([['square', squareLoops]]);
    expect(runsAt(at(NYC, 200, 200), 10, [loopRun], loops)).toEqual(['square']);
    expect(runsAt(at(NYC, 200, 460), 10, [loopRun], loops)).toEqual([]);
    // Without loops (not worked out yet, or the run made none) the middle belongs to nobody.
    expect(runsAt(at(NYC, 200, 200), 10, [loopRun], NO_LOOPS)).toEqual([]);
    expect(
      runsAt(at(NYC, 200, 200), 10, [loopRun], new Map([['square', loopsOf('square', [])]])),
    ).toEqual([]);
  });

  it('does not count the inside of a hole as enclosed', () => {
    const hole = place(NYC, rectXY(150, 150, 250, 250)).reverse();
    const loops = new Map([['square', loopsOf('square', [[square, hole]])]]);
    expect(runsAt(at(NYC, 200, 200), 10, [loopRun], loops)).toEqual([]);
    expect(runsAt(at(NYC, 80, 200), 10, [loopRun], loops)).toEqual(['square']);
  });

  it('lists the smallest enclosing loop first', () => {
    const mk = (id: string, half: number) => {
      const ring = place(NYC, rectXY(-half, -half, half, half));
      return { run: runOf(id, [ring]), loops: loopsOf(id, [[ring]]) };
    };
    const town = mk('town', 2000);
    const block = mk('block', 150);
    const district = mk('district', 600);
    const loops = new Map([town, block, district].map((x) => [x.run.id, x.loops] as const));
    const tap = at(NYC, 10, -20);
    for (const order of [
      [town.run, block.run, district.run],
      [district.run, town.run, block.run],
    ]) {
      expect(runsAt(tap, 10, order, loops)).toEqual(['block', 'district', 'town']);
    }
    // Outside the block but inside the other two.
    expect(runsAt(at(NYC, 300, 300), 10, [town.run, block.run, district.run], loops)).toEqual([
      'district',
      'town',
    ]);
  });

  it('ranks a run by the loop the tap is in, not by everything the run enclosed', () => {
    // "Long run" circled a small park here and a huge one elsewhere; "short run" circled a
    // medium block here. The small park is the most specific thing under the finger.
    const smallHere = place(NYC, rectXY(-50, -50, 50, 50));
    const hugeElsewhere = place(NYC, rectXY(1000, 1000, 3000, 3000));
    const mediumHere = place(NYC, rectXY(-200, -200, 200, 200));
    const longRun = runOf('long', [hugeElsewhere, smallHere]);
    const shortRun = runOf('short', [mediumHere]);
    const loops = new Map([
      ['long', loopsOf('long', [[hugeElsewhere], [smallHere]])],
      ['short', loopsOf('short', [[mediumHere]])],
    ]);
    expect(runsAt(at(NYC, 0, 0), 5, [shortRun, longRun], loops)).toEqual(['long', 'short']);
  });

  it('puts routes under the finger before loops around it, and never lists a run twice', () => {
    const big = place(NYC, rectXY(-300, -300, 300, 300));
    const around = runOf('around', [big]);
    const through = runOf('through', [place(NYC, line(-500, 2, 500, 2))]);
    // A run whose route passes here AND whose loop encloses the spot.
    const eight = place(NYC, [
      [0, -6],
      [200, -6],
      [200, 200],
      [-200, 200],
      [-200, -6],
      [0, -6],
    ]);
    const both = runOf('both', [eight]);
    const loops = new Map([
      ['around', loopsOf('around', [[big]])],
      ['both', loopsOf('both', [[place(NYC, rectXY(-200, -6, 200, 200))]])],
    ]);
    const result = runsAt(at(NYC, 0, 0), 10, [around, both, through], loops);
    expect(result).toEqual(['through', 'both', 'around']);
    expect(new Set(result).size).toBe(result.length);
  });

  it('ignores loops left behind by a run that is no longer there', () => {
    const loops = new Map([
      ['square', squareLoops],
      ['deleted', loopsOf('deleted', [[place(NYC, rectXY(-900, -900, 900, 900))]])],
    ]);
    expect(runsAt(at(NYC, 200, 200), 10, [loopRun], loops)).toEqual(['square']);
  });

  it('leaves what it was given untouched', () => {
    const activities = [loopRun, runOf('other', [place(NYC, line(0, 0, 50, 50))])];
    const loops = new Map([['square', squareLoops]]);
    const before = JSON.stringify([activities, [...loops]]);
    const tap = at(NYC, 200, 200);
    const tapBefore = [...tap];
    runsAt(tap, 10, activities, loops);
    expect(JSON.stringify([activities, [...loops]])).toBe(before);
    expect(tap).toEqual(tapBefore);
  });
});

describe('runsAt: tolerance', () => {
  const straight = runOf('straight', [place(NYC, line(0, 0, 300, 0))]);
  const ring = place(NYC, rectXY(1000, 1000, 1400, 1400));
  const loopRun = runOf('loop', [ring]);
  const loops = new Map([['loop', loopsOf('loop', [[ring]])]]);
  const all = [straight, loopRun];

  it('a wider tolerance never loses a run a narrower one found', () => {
    const r = rng(99);
    for (let k = 0; k < 60; k++) {
      const tap = at(NYC, r() * 1600 - 100, r() * 1600 - 100);
      let previous: string[] = [];
      for (const tolerance of [0, 2, 8, 30, 120, 500]) {
        const found = runsAt(tap, tolerance, all, loops);
        for (const id of previous) expect(found).toContain(id);
        previous = found;
      }
    }
  });

  it('with no tolerance at all only a loop around the tap can match', () => {
    expect(runsAt(at(NYC, 150, 1), 0, all, loops)).toEqual([]);
    expect(runsAt(at(NYC, 1200, 1200), 0, all, loops)).toEqual(['loop']);
  });

  it.each([
    ['negative', -25],
    ['not a number', NaN],
  ])(
    'a %s tolerance matches no route, still finds loops, and does not throw',
    (_name, tolerance) => {
      expect(runsAt(at(NYC, 150, 0.5), tolerance, all, loops)).toEqual([]);
      expect(runsAt(at(NYC, 1200, 1200), tolerance, all, loops)).toEqual(['loop']);
    },
  );
});

describe('runsAt: runs across the antimeridian', () => {
  /** Stores a run exactly as an import would: samples with longitudes in the usual ±180 range. */
  function imported(id: string, shape: readonly XY[], patch: Partial<Activity> = {}): Activity {
    const dense: XY[] = [];
    for (let i = 0; i < shape.length - 1; i++) {
      const [x0, y0] = shape[i]!;
      const [x1, y1] = shape[i + 1]!;
      const n = Math.max(1, Math.round(Math.hypot(x1 - x0, y1 - y0) / 5));
      for (let k = 0; k < n; k++) dense.push([x0 + ((x1 - x0) * k) / n, y0 + ((y1 - y0) * k) / n]);
    }
    dense.push(shape[shape.length - 1]!);
    const points = place(TAVEUNI, dense);
    const activity = ingestActivity(
      {
        sourceId: id,
        sport: 'run',
        startTime: T0,
        segments: [
          {
            lat: points.map((p) => p[1]),
            lng: points.map((p) => wrap(p[0])),
            time: points.map((_, i) => T0 / 1000 + i * 2),
          },
        ],
      },
      'file',
      T0,
    );
    if (!activity) throw new Error('fixture run was rejected');
    return { ...activity, ...patch };
  }

  const directions: [string, XY[]][] = [
    ['starting west of the line', rectXY(-200, -150, 200, 150)],
    ['starting east of the line', rectXY(200, -150, -200, 150)],
  ];

  it.each(directions)('finds a loop %s from either side of the line', (_name, shape) => {
    const run = imported('crossing', shape);
    const found = computeLoops(run, DEFAULT_LOOP_PARAMS);
    expect(found.polygons).toHaveLength(1);
    const loops = new Map([[run.id, found]]);
    const spots: [string, XY, boolean][] = [
      ['on the western edge', [-200, 40], true],
      ['on the eastern edge', [200, -40], true],
      ['on the northern edge, west of the line', [-90, 150], true],
      ['on the northern edge, east of the line', [90, 150], true],
      ['inside, west of the line', [-100, 0], true],
      ['inside, east of the line', [100, 0], true],
      ['inside, exactly on the line', [0, 10], true],
      ['60 m outside to the west', [-260, 0], false],
      ['60 m outside to the east', [260, 0], false],
      ['60 m outside to the north', [0, 210], false],
    ];
    for (const [label, [x, y], expected] of spots) {
      const tap = at(TAVEUNI, x, y);
      // The map may report the same spot as 180.001, as -179.999, or a whole turn further on.
      for (const lng of [tap[0], wrap(tap[0]), tap[0] + 360, tap[0] - 360, tap[0] - 720]) {
        expect(runsAt([lng, tap[1]], 10, [run], loops), `${label} at longitude ${lng}`).toEqual(
          expected ? [run.id] : [],
        );
      }
    }
  });

  it('measures across the line in metres, not in degrees the long way round', () => {
    // A straight road over the line. 8 m to the side is a hit on both halves; 12 m is not.
    // Run eastwards, the far half is drawn past +180; run westwards, past -180. A tap is reported
    // within ±180 either way, so each direction needs the tap moved a whole turn the other way.
    const roads = [
      imported('eastwards', line(-150, 0, 150, 0)),
      imported('westwards', line(150, 0, -150, 0)),
    ];
    for (const road of roads) {
      for (const x of [-120, -3, 3, 120]) {
        const hit = at(TAVEUNI, x, 8);
        const miss = at(TAVEUNI, x, 12);
        const what = `${road.id}, x=${x}`;
        expect(runsAt([wrap(hit[0]), hit[1]], 10, [road], NO_LOOPS), what).toEqual([road.id]);
        expect(runsAt([wrap(miss[0]), miss[1]], 10, [road], NO_LOOPS), what).toEqual([]);
      }
    }
  });

  it('does not match a run across the line from anywhere else at the same latitude', () => {
    // Its stored box is as wide as the world, which must not turn into "it is everywhere".
    const run = imported('crossing', rectXY(-200, -150, 200, 150));
    const loops = new Map([[run.id, computeLoops(run, DEFAULT_LOOP_PARAMS)]]);
    for (const lng of [0, 90, -90, 179.9, -179.9, 178, -178]) {
      expect(runsAt([lng, TAVEUNI[1]], 25, [run], loops), `longitude ${lng}`).toEqual([]);
    }
  });

  it('orders a run across the line and a run beside it like any other two runs', () => {
    const crossing = imported('crossing', line(-150, 6, 150, 6));
    const beside = imported('beside', line(-150, -2, -20, -2));
    const tap = at(TAVEUNI, -60, 0);
    expect(runsAt([wrap(tap[0]), tap[1]], 10, [crossing, beside], NO_LOOPS)).toEqual([
      beside.id,
      crossing.id,
    ]);
    const east = at(TAVEUNI, 60, 0);
    expect(runsAt([wrap(east[0]), east[1]], 10, [crossing, beside], NO_LOOPS)).toEqual([
      crossing.id,
    ]);
  });

  // Once a bug, since fixed (src/map/pick.ts, the box test before the `crosses` branch): a run that
  // stops just short of the line is only compared with the tap's longitude as given (say
  // -179.99999), never with the copy one turn away (180.00001). A tap a few metres past the end of
  // the route, but on the other side of the line, is thrown out by the box test although it is well
  // within tolerance.
  it('finds a run that ends just short of the line when the tap lands just across it', () => {
    const stopsShort = imported('short', line(-300, 0, -4, 0));
    // Sanity: the same tap distance on the near side is found.
    const near = at(TAVEUNI, -1, 3);
    expect(runsAt([wrap(near[0]), near[1]], 15, [stopsShort], NO_LOOPS)).toEqual([stopsShort.id]);
    // 5 m past the end of the route, 1 m beyond the line: about 6 m from the route.
    const across = at(TAVEUNI, 1, 3);
    const route = [[at(TAVEUNI, -300, 0), at(TAVEUNI, -4, 0)]];
    expect(referenceDistanceM(across, route)).toBeLessThan(7);
    expect(runsAt([wrap(across[0]), across[1]], 15, [stopsShort], NO_LOOPS)).toEqual([
      stopsShort.id,
    ]);
  });
});
