import { describe, expect, it, vi } from 'vitest';
import type { LngLat, LoopParams } from '../../types';
import { DEFAULT_LOOP_PARAMS } from '../../types';
import { growth, proportional } from '../../__tests__/cost';
import { findLoops, type LoopOptions } from '../loops';
import { haversineM, makeLocalProjection, signedRingAreaM2 } from '../measure';
import {
  FIJI_ANTIMERIDIAN,
  NYC,
  QUITO,
  SYDNEY,
  TROMSO,
  densify,
  jitter,
  place,
  rect,
  rng,
  trimmed,
  type XY,
} from './helpers';

// On a busy machine a test here can take many times longer than usual, so the limit on how long
// a test may run is a generous one. A test that hangs still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

const P: LoopParams = { gapM: 30, finishSnapM: 0, minAreaM2: 500 };

function total(segs: XY[][], params: LoopParams = P, origin: LngLat = NYC) {
  const res = findLoops(
    segs.map((s) => place(s, origin)),
    params,
  );
  return { area: res.areasM2.reduce((a, b) => a + b, 0), count: res.polygons.length, res };
}

/** Shapes drawn in metres, with the area the route truly encloses. */
const SHAPES: Record<string, { segs: XY[][]; expect: number; tol?: number }> = {
  'closed block': { segs: [densify(rect(200, 100))], expect: 20000 },
  'block that stops 20 m short of the start': {
    segs: [
      densify([
        [0, 0],
        [200, 0],
        [200, 100],
        [0, 100],
        [0, 20],
      ]),
    ],
    expect: 20000,
  },
  'block that stops 45 m short (too far for a 30 m gap)': {
    segs: [
      densify([
        [0, 0],
        [200, 0],
        [200, 100],
        [0, 100],
        [0, 45],
      ]),
    ],
    expect: 0,
  },
  'out-and-back on the same line': {
    segs: [
      densify([
        [0, 0],
        [1000, 0],
        [0, 0],
      ]),
    ],
    expect: 0,
  },
  'out-and-back on opposite pavements 12 m apart': {
    segs: [
      densify([
        [0, 0],
        [1000, 0],
        [1000, 12],
        [0, 12],
      ]),
    ],
    expect: 0,
  },
  'both sides of a 40 m boulevard (a real, thin loop)': {
    segs: [
      densify([
        [0, 0],
        [1000, 0],
        [1000, 40],
        [0, 40],
        [0, 5],
      ]),
    ],
    expect: 40000,
  },
  lollipop: {
    segs: [
      densify([
        [0, 0],
        [500, 0],
        [500, 150],
        [800, 150],
        [800, -150],
        [500, -150],
        [500, 0],
        [0, 0],
      ]),
    ],
    expect: 90000,
  },
  'lollipop returning on the other pavement': {
    segs: [
      densify([
        [0, 0],
        [500, 0],
        [500, 150],
        [800, 150],
        [800, -150],
        [500, -150],
        [500, -8],
        [0, -8],
      ]),
    ],
    expect: 90000,
  },
  'figure eight': {
    segs: [
      densify([
        [0, 0],
        [200, 200],
        [400, 200],
        [400, 0],
        [200, 200],
        [0, 200],
        [0, 0],
      ]),
    ],
    expect: 40000,
  },
  'block narrower than a street (22 m)': { segs: [densify(rect(300, 22))], expect: 0 },
  'triangle with a sharp corner': {
    segs: [
      densify([
        [0, 0],
        [400, 0],
        [0, 230],
        [0, 0],
      ]),
    ],
    expect: 46000,
  },
  'half a square, then a teleport far away': {
    segs: [
      densify([
        [0, 0],
        [200, 0],
        [200, 200],
      ]),
      densify([
        [3000, 0],
        [3200, 0],
      ]),
    ],
    expect: 0,
  },
  'loop closed across a 15 m recording gap': {
    segs: [
      densify([
        [0, 0],
        [200, 0],
        [200, 200],
      ]),
      densify([
        [200, 215],
        [0, 215],
        [0, 10],
      ]),
    ],
    expect: 43000,
  },
  'spiral that never closes (60 m pitch)': {
    segs: [
      (() => {
        const p: XY[] = [];
        for (let a = 0; a < 6 * Math.PI; a += 0.05) {
          const r = 40 + (60 * a) / (2 * Math.PI);
          p.push([r * Math.cos(a), r * Math.sin(a)]);
        }
        return p;
      })(),
    ],
    expect: 0,
  },
  'C shape with a 20 m mouth': {
    segs: [
      densify([
        [100, 10],
        [0, 10],
        [0, 110],
        [200, 110],
        [200, -110],
        [0, -110],
        [0, -10],
        [100, -10],
      ]),
    ],
    // Encloses everything except nothing: the mouth is sealed, so the whole C interior counts.
    expect: 200 * 220,
    tol: 0.05,
  },
};

describe('findLoops: ideal shapes', () => {
  for (const [name, shape] of Object.entries(SHAPES)) {
    it(name, () => {
      const { area } = total(shape.segs);
      if (shape.expect === 0) expect(area).toBe(0);
      else expect(Math.abs(area - shape.expect) / shape.expect).toBeLessThan(shape.tol ?? 0.03);
    });
  }
});

describe('findLoops: the same shapes with 4 m of GPS drift', () => {
  for (const [name, shape] of Object.entries(SHAPES)) {
    it(name, () => {
      const noisy = shape.segs.map((s, i) => jitter(s, 4, 42 + i));
      const { area } = total(noisy);
      if (shape.expect === 0) expect(area).toBe(0);
      else expect(Math.abs(area - shape.expect) / shape.expect).toBeLessThan(0.08);
    });
  }
});

describe('findLoops: geography', () => {
  for (const [name, origin] of [
    ['Tromsø (69°N)', TROMSO],
    ['Sydney (34°S)', SYDNEY],
    ['Quito (equator)', QUITO],
    ['across the antimeridian', FIJI_ANTIMERIDIAN],
  ] as [string, LngLat][]) {
    it(`finds a 300 × 200 m block in ${name}`, () => {
      const { area, count } = total([densify(rect(300, 200, -150, -100))], P, origin);
      expect(count).toBe(1);
      expect(Math.abs(area - 60000) / 60000).toBeLessThan(0.03);
    });
  }
  it('handles a track whose longitudes wrap from +180 to -180', () => {
    const pts = place(densify(rect(300, 200, -150, -100)), FIJI_ANTIMERIDIAN).map((p): LngLat => [
      p[0] > 180 ? p[0] - 360 : p[0],
      p[1],
    ]);
    expect(pts.some((p) => p[0] < 0) && pts.some((p) => p[0] > 0)).toBe(true);
    const res = findLoops([pts], P);
    expect(res.polygons.length).toBe(1);
    expect(Math.abs(res.areasM2[0]! - 60000) / 60000).toBeLessThan(0.03);
  });
});

describe('findLoops: across the 180° meridian', () => {
  // A 400 x 300 m block lying across the line, run once starting west of it and once starting
  // east of it. Both must describe the same ground in the same numbers, or the territory would
  // count it twice, a whole world apart.
  const block = densify(rect(400, 300, -200, -150), 5);
  const origin: LngLat = [180, -16.8];
  const wrap = (p: LngLat): LngLat => [p[0] > 180 ? p[0] - 360 : p[0], p[1]];
  const fromWest = place(block, origin).map(wrap);
  const fromEast = place(
    densify(
      [
        [200, -150],
        [200, 150],
        [-200, 150],
        [-200, -150],
        [200, -150],
      ],
      5,
    ),
    origin,
  ).map(wrap);

  it('describes the same loop the same way wherever the run started', () => {
    expect(fromWest[0]![0]).toBeGreaterThan(179);
    expect(fromEast[0]![0]).toBeLessThan(-179);
    const a = findLoops([fromWest], P);
    const b = findLoops([fromEast], P);
    expect(a.polygons.length).toBe(1);
    expect(b.polygons.length).toBe(1);
    const lngs = (r: typeof a) => r.polygons[0]![0]!.map((p) => p[0]);
    for (const r of [a, b]) {
      expect(Math.min(...lngs(r))).toBeGreaterThan(179.99);
      expect(Math.max(...lngs(r))).toBeLessThan(180.01);
    }
    expect(a.areasM2[0]! / 120000).toBeCloseTo(1, 2);
    expect(b.areasM2[0]! / a.areasM2[0]!).toBeCloseTo(1, 3);
  });

  it('leaves loops on one side of the line where they are', () => {
    const east = findLoops([place(densify(rect(400, 300)), [-179.9, -16.8])], P);
    expect(east.polygons[0]![0]![0]![0]).toBeLessThan(-179);
    const west = findLoops([place(densify(rect(400, 300)), [179.9, -16.8])], P);
    expect(west.polygons[0]![0]![0]![0]).toBeGreaterThan(179);
    const denver = findLoops([place(densify(rect(400, 300)), [-104.99, 39.74])], P);
    expect(denver.polygons[0]![0]![0]![0]).toBeCloseTo(-104.99, 1);
  });
});

describe('findLoops: output is valid GeoJSON geometry', () => {
  const { res } = total([
    densify([
      [0, 0],
      [200, 200],
      [400, 200],
      [400, 0],
      [200, 200],
      [0, 200],
      [0, 0],
    ]),
  ]);
  it('returns closed rings with counter-clockwise outers', () => {
    expect(res.polygons.length).toBe(2);
    for (const polygon of res.polygons) {
      const outer = polygon[0]!;
      expect(outer.length).toBeGreaterThanOrEqual(4);
      expect(outer[0]).toEqual(outer[outer.length - 1]);
      expect(signedRingAreaM2(outer)).toBeGreaterThan(0);
      for (const hole of polygon.slice(1)) expect(signedRingAreaM2(hole)).toBeLessThan(0);
    }
  });
  it('sorts polygons largest first and reports matching areas', () => {
    expect(res.areasM2.length).toBe(res.polygons.length);
    for (let i = 1; i < res.areasM2.length; i++) {
      expect(res.areasM2[i - 1]!).toBeGreaterThanOrEqual(res.areasM2[i]!);
    }
  });
  it('keeps the territory edge on the route (within the simplification tolerance)', () => {
    const square = densify(rect(300, 300));
    const out = findLoops([place(square, NYC)], P);
    const route = place(square, NYC);
    for (const v of out.polygons[0]![0]!) {
      let best = Infinity;
      for (const q of route) best = Math.min(best, haversineM(v, q));
      // Vertices are on the route line; route samples are 5 m apart.
      expect(best).toBeLessThan(6);
    }
  });
});

describe('findLoops: start/finish forgiveness', () => {
  const almost = [
    densify([
      [0, 0],
      [300, 0],
      [300, 300],
      [0, 300],
      [0, 70],
    ]),
  ];
  it('does not close a 70 m miss without forgiveness', () => {
    expect(total(almost, { ...P, finishSnapM: 0 }).area).toBe(0);
  });
  it('closes a 70 m miss with 100 m forgiveness', () => {
    const { area } = total(almost, { ...P, finishSnapM: 100 });
    expect(Math.abs(area - 90000) / 90000).toBeLessThan(0.03);
  });
  it('does not close a 70 m miss with 50 m forgiveness', () => {
    expect(total(almost, { ...P, finishSnapM: 50 }).area).toBe(0);
  });
  it('reports the start/finish gap and the bridge it added', () => {
    const { res } = total(almost, { ...P, finishSnapM: 100 });
    expect(res.endGapM).toBeCloseTo(70, 0);
    expect(res.bridge).not.toBeNull();
    const [from, to] = res.bridge!;
    const route = place(almost[0]!, NYC);
    expect(haversineM(from, route[route.length - 1]!)).toBeLessThan(1);
    expect(haversineM(to, route[0]!)).toBeLessThan(1);
    // No bridge is reported when none was needed or none helped.
    expect(total([densify(rect(200, 100))], { ...P, finishSnapM: 100 }).res.bridge).toBeNull();
    expect(total(almost, { ...P, finishSnapM: 0 }).res.bridge).toBeNull();
    expect(total(almost, { ...P, finishSnapM: 0 }).res.endGapM).toBeCloseTo(70, 0);
  });
  it('does not call a short horseshoe a loop', () => {
    // 520 m of running that ends 160 m from the start: within 200 m, but hardly "nearly closed".
    const horseshoe = [
      densify([
        [0, 0],
        [0, 180],
        [160, 180],
        [160, 0],
      ]),
    ];
    expect(total(horseshoe, { ...P, finishSnapM: 200 }).area).toBe(0);
    expect(total(horseshoe, { ...P, finishSnapM: 200 }).res.unjoined).toBe('long');
  });
  it('says why finish and start were left apart', () => {
    // Beyond the finish setting.
    expect(total(almost, { ...P, finishSnapM: 50 }).res.unjoined).toBe('far');
    expect(total(almost, { ...P, finishSnapM: 0 }).res.unjoined).toBe('far');
    // Joined: nothing to explain. Nor when the ends meet or touch as they are.
    expect(total(almost, { ...P, finishSnapM: 100 }).res.unjoined).toBeUndefined();
    expect(
      total([densify(rect(200, 100))], { ...P, finishSnapM: 100 }).res.unjoined,
    ).toBeUndefined();
    const touching = [
      densify([
        [0, 0],
        [300, 0],
        [300, 300],
        [0, 300],
        [0, 15],
      ]),
    ];
    const met = total(touching, { ...P, finishSnapM: 0 });
    expect(met.res.unjoined).toBeUndefined();
    expect(met.area).toBeGreaterThan(85000);
    // Out and back past the start, ending round the corner: the line had nothing left to close.
    const pastTheStart = [
      densify([
        [0, 100],
        [0, 1600],
        [6, 1600],
        [6, 0],
        [100, 0],
      ]),
    ];
    expect(total(pastTheStart, { ...P, finishSnapM: 200 }).res.unjoined).toBe('passed');
    // The runner's own word settles it either way.
    const forced = findLoops(
      [place(almost[0]!, NYC)],
      { ...P, finishSnapM: 0 },
      { forceClose: true },
    );
    expect(forced.unjoined).toBeUndefined();
  });
  it('does not cut a corner when the route already came back past its start', () => {
    // The watch is started 100 m up the street. Out and back along that street, on past the
    // starting point to the corner, and 100 m round it to the front door. Nothing was circled;
    // joining finish to start would claim a triangle through the buildings.
    const run = [
      densify([
        [0, 100],
        [0, 1600],
        [6, 1600],
        [6, 0],
        [100, 0],
      ]),
    ];
    const snapped = total(run, { ...P, finishSnapM: 200 });
    expect(snapped.res.endGapM).toBeGreaterThan(130);
    expect(snapped.area).toBe(0);
    expect(snapped.res.bridge).toBeNull();
    // The same goes for a run that ends back on ground it covered at the very beginning.
    const reversed = [run[0]!.slice().reverse()];
    expect(total(reversed, { ...P, finishSnapM: 200 }).area).toBe(0);
  });
  it('does not cut the corner when the watch was started up a side street', () => {
    // 100 m down a side street to the main street, out and back along it, 100 m on past the
    // junction. The route went round nothing; finish and start are 137 m apart, but the way
    // between them along the route is only 200 m.
    const tee = [
      densify([
        [0, 100],
        [0, 0],
        [1000, 0],
        [1000, 6],
        [-100, 6],
      ]),
    ];
    const { area, res } = total(tee, { ...P, finishSnapM: 200 });
    expect(area).toBe(0);
    expect(res.bridge).toBeNull();
    expect(res.unjoined).toBe('passed');
    expect(res.joins).toBeUndefined();
    // By the route it is 100 m down the side street and 100 m along the main street (a little
    // less, since places within reach of each other count as joined).
    expect(res.wayRoundM).toBeGreaterThan(170);
    expect(res.wayRoundM).toBeLessThan(215);
    // Nor from a car park 40 m off the road.
    const carPark = [
      densify([
        [0, 40],
        [0, 0],
        [900, 0],
        [900, 6],
        [-150, 6],
      ]),
    ];
    expect(total(carPark, { ...P, finishSnapM: 200 }).area).toBe(0);
  });
  it('measures the way round, not whatever else the route did on the way', () => {
    // Three sides of a 150 x 120 m block are no loop...
    const threeSides: XY[] = [
      [0, 0],
      [0, 120],
      [150, 120],
      [150, 0],
    ];
    expect(total([densify(threeSides)], { ...P, finishSnapM: 200 }).area).toBe(0);
    // ...and do not become one because 700 m of out-and-back hang off the far corner.
    const withSpur: XY[] = [
      [0, 0],
      [0, 120],
      [0, 820],
      [5, 820],
      [5, 120],
      [150, 120],
      [150, 0],
    ];
    const { area, res } = total([densify(withSpur)], { ...P, finishSnapM: 200 });
    expect(area).toBe(0);
    expect(res.unjoined).toBe('passed');
    // A loop that really is five times as long as the gap still closes, whatever hangs off it.
    const realLoop: XY[] = [
      [0, 0],
      [0, 300],
      [0, 1000],
      [5, 1000],
      [5, 300],
      [150, 300],
      [150, 0],
    ];
    const closed = total([densify(realLoop)], { ...P, finishSnapM: 200 });
    expect(closed.res.bridge).not.toBeNull();
    expect(closed.area / 45000).toBeCloseTo(1, 1);
  });

  describe('a run that comes home but stops short of closing its last block', () => {
    // Out and back along the home street, on past home to the corner, then round the home
    // block (250 x 95 m), stopping `short` metres before the home street. Every side of the
    // block was run, the south side during the out-and-back.
    const run = (short: number, height = 95): XY[] => [
      [0, 0],
      [1000, 0],
      [1000, 5],
      [-100, 5],
      [-100, height],
      [150, height],
      [150, short],
    ];
    const rules = { ...P, finishSnapM: 200 };

    it('joins the finish to the street it stops short of, not to the start', () => {
      const { area, res } = total([densify(run(45))], rules);
      // The line home (158 m) would cut a diagonal through the block, and is refused...
      expect(res.unjoined).toBe('passed');
      expect(res.bridge).toBeNull();
      // ...the 40 m that are missing to the street are not.
      expect(res.joins?.length).toBe(1);
      const join = res.joins![0]!;
      expect(join.end).toBe('finish');
      expect(join.lengthM).toBeGreaterThan(38);
      expect(join.lengthM).toBeLessThan(47);
      const route = place(densify(run(45)), NYC);
      expect(haversineM(join.line[0], route[route.length - 1]!)).toBeLessThan(1);
      expect(haversineM(join.line[1], place([[150, 2.5]], NYC)[0]!)).toBeLessThan(8);
      // The block is claimed whole, not along a diagonal.
      expect(area / (250 * 92.5)).toBeCloseTo(1, 1);
    });

    it('does the same for a start, when the route is run the other way', () => {
      const { area, res } = total([densify(run(45)).reverse()], rules);
      expect(res.joins?.map((j) => j.end)).toEqual(['start']);
      expect(area / (250 * 92.5)).toBeCloseTo(1, 1);
    });

    it('joins nothing when the street is further than half the finish setting', () => {
      // 110 m short on a block 200 m deep: finish and start are 186 m apart.
      const far = total([densify(run(110, 200))], rules);
      expect(far.area).toBe(0);
      expect(far.res.joins).toBeUndefined();
      expect(far.res.unjoined).toBe('passed');
      // With the setting at 240 m the same 110 m are within its half.
      const allowed = total([densify(run(110, 200))], { ...P, finishSnapM: 240 });
      expect(allowed.res.joins?.length).toBe(1);
      expect(allowed.area / (250 * 197.5)).toBeCloseTo(1, 1);
    });

    it('joins nothing when the finish setting is off, or the street is beyond half of it', () => {
      // Finish and start are 158 m apart, the street 40 m ahead of the finish.
      for (const finishSnapM of [0, 60]) {
        const { area, res } = total([densify(run(45))], { ...P, finishSnapM });
        expect(area, `${finishSnapM}`).toBe(0);
        expect(res.joins, `${finishSnapM}`).toBeUndefined();
        expect(res.unjoined, `${finishSnapM}`).toBe('far');
      }
      // With the setting at 100 m the two ends are too far apart for a line between them, and
      // the 40 m to the street are within half the setting. But this is no longer a runner who
      // came home: the 50 m run towards the street are not enough to go by.
      const short = total([densify(run(45))], { ...P, finishSnapM: 100 });
      expect(short.res.unjoined).toBe('far');
      expect(short.area).toBe(0);
      expect(short.res.joins).toBeUndefined();
      // Round a block 200 m deep the finish has come 155 m straight at the street.
      const { area, res } = total([densify(run(45, 200))], { ...P, finishSnapM: 100 });
      expect(res.unjoined).toBe('far');
      expect(res.bridge).toBeNull();
      expect(res.joins?.map((j) => j.end)).toEqual(['finish']);
      expect(area / (250 * 197.5)).toBeCloseTo(1, 1);
    });

    it('does not join an end to its own approach, or across a street corner', () => {
      // An L: no place on it is four times further by the route than by the line.
      const ell: XY[] = [
        [0, 0],
        [400, 0],
        [400, 150],
      ];
      // A plain out-and-back that stops 150 m short.
      const outAndBack: XY[] = [
        [0, 0],
        [900, 0],
        [900, 5],
        [150, 5],
      ];
      for (const shape of [ell, outAndBack]) {
        const { area, res } = total([densify(shape)], rules);
        expect(area).toBe(0);
        expect(res.joins).toBeUndefined();
      }
      // Stopping short on an out-and-back: the way back to the start is the street itself.
      const back = total([densify(outAndBack)], rules).res;
      expect(back.unjoined).toBe('passed');
      expect(back.wayRoundM! / back.endGapM).toBeLessThan(1.1);
      // Only a refused line has a way round to report.
      expect(total([densify(ell)], rules).res.wayRoundM).toBeUndefined();
    });

    // The settings the app ships with.
    const shipped: LoopParams = { gapM: 25, finishSnapM: 200, minAreaM2: 1000 };
    const withDrift = (shape: XY[]): XY[][] => [
      densify(shape),
      ...[5, 6, 7].map((seed) => jitter(densify(shape), 3, seed)),
    ];

    it('never joins an end sideways, to a street it was not heading for', () => {
      // Home at the end of a 120 m cul-de-sac, a through street parallel to it 60 m away. Out of
      // the cul-de-sac, along the through street and back, watch stopped at the mouth. The front
      // door is 61 m from the through street, straight across the houses.
      const culDeSac: XY[] = [
        [0, 120],
        [0, 0],
        [60, 0],
        [60, 400],
        [64, 400],
        [64, 4],
        [0, 4],
      ];
      // Up four switchbacks 40 m apart and down the same way, stopped 60 m before the start.
      const up: XY[] = [
        [0, 0],
        [150, 0],
        [150, 40],
        [0, 40],
        [0, 80],
        [150, 80],
        [150, 120],
        [0, 120],
      ];
      const down: XY[] = up
        .slice(1, -1)
        .reverse()
        .map(([x, y]) => [x, y + 3]);
      const switchbacks: XY[] = [...up, ...down, [60, 3]];
      // Out along the home street, round the corner and back past home on the next street 80 m
      // away; the same way back, stopped 90 m short of home.
      const nextStreet: XY[] = [
        [0, 0],
        [-250, 0],
        [-250, 80],
        [700, 80],
        [700, 84],
        [-246, 84],
        [-246, 4],
        [-90, 4],
      ];
      for (const shape of [culDeSac, switchbacks, nextStreet]) {
        for (const track of [...withDrift(shape), densify(shape).reverse()]) {
          const { area, res } = total([track], shipped);
          expect(area).toBe(0);
          expect(res.joins).toBeUndefined();
          expect(res.unjoined).toBe('passed');
        }
      }
    });

    it('draws no line from an end that already lies on ground covered at another time', () => {
      // One lap of a 300 x 80 m block and 160 m more along the street it started on: the finish
      // stands on a street already run. It has not stopped short of anything.
      const lapAndABit: XY[] = [
        [0, 0],
        [300, 0],
        [300, 80],
        [0, 80],
        [0, 0],
        [160, 0],
      ];
      const lap = total([densify(lapAndABit)], shipped);
      expect(lap.res.joins).toBeUndefined();
      expect(lap.area).toBe(total([densify(lapAndABit)], { ...shipped, finishSnapM: 0 }).area);
      // Out along a street, round a corner and back the same way on the other pavement: the
      // finish is 4 m from the way out. A line from it to the turning point 76 m off would have
      // claimed the corner block.
      const backTheSameWay: XY[] = [
        [0, -120],
        [0, 0],
        [300, 0],
        [300, 80],
        [100, 80],
        [300, 80],
        [300, 4],
        [100, 4],
      ];
      for (const track of withDrift(backTheSameWay)) {
        const { area, res } = total([track], shipped);
        expect(area).toBe(0);
        expect(res.joins).toBeUndefined();
      }
      // Out and back from home, on past home and round the home block, stopping 49 m short of
      // the home street. The finish gets its line; the start, which the way back passed 5 m
      // from, does not.
      const homeBlock: XY[] = [
        [0, 0],
        [966, 0],
        [966, 5],
        [-195, 5],
        [-195, 96],
        [169, 96],
        [169, 54],
      ];
      const home = total([densify(homeBlock)], shipped);
      expect(home.res.joins?.map((j) => j.end)).toEqual(['finish']);
      expect(home.res.joins![0]!.lengthM).toBeGreaterThan(45);
      expect(home.res.joins![0]!.lengthM).toBeLessThan(53);
      expect(home.area / (364 * 91)).toBeCloseTo(1, 1);
    });

    it('goes straight on from the end, not to whatever is nearest', () => {
      // The showcase run, but the last street is approached at a slant: the finish heads for a
      // point 30 m along the home street from where it is nearest.
      const slanted: XY[] = [
        [0, 0],
        [1000, 0],
        [1000, 5],
        [-100, 5],
        [-100, 95],
        [180, 95],
        [156, 55],
      ];
      const { res } = total([densify(slanted)], shipped);
      expect(res.joins?.length).toBe(1);
      // The line keeps the heading of the last stretch of the run, to within a few degrees.
      const [from, to] = res.joins![0]!.line.map((p) => makeLocalProjection(NYC).toXY(p));
      const line = Math.atan2(to![1] - from![1], to![0] - from![0]);
      const run = Math.atan2(55 - 95, 156 - 180);
      expect(Math.abs(line - run) * (180 / Math.PI)).toBeLessThan(10);
      // An end that has only just turned a corner has no direction to go on in: no line.
      const justTurned: XY[] = [
        [0, 0],
        [1000, 0],
        [1000, 5],
        [-100, 5],
        [-100, 95],
        [150, 95],
        [150, 87],
      ];
      expect(total([densify(justTurned)], shipped).res.joins).toBeUndefined();
    });

    it('does not close a ring of streets that were each run there and back', () => {
      // Every street here is run out and back; nothing is circled. Home is 83 m short of the
      // far end of a side street, straight ahead on the way in, and the streets run there and
      // back make a ring of 11 ha with that one gap. Out-and-backs claim nothing.
      const ring: XY[] = [
        [294, 360],
        [294, 422],
        [466, 422],
        [294, 422],
        [294, 569],
        [57, 569],
        [0, 569],
        [0, 422],
        [0, 270],
        [57, 270],
        [57, 422],
        [57, 270],
        [0, 270],
        [0, 187],
        [0, 0],
        [0, -52],
        [0, 0],
        [0, 187],
        [57, 187],
        [294, 187],
        [57, 187],
        [0, 187],
        [0, 270],
        [0, 422],
        [0, 569],
        [57, 569],
        [294, 569],
        [294, 422],
        [294, 270],
      ];
      for (const track of [...withDrift(ring), densify(ring).reverse()]) {
        const { area, res } = total([track], shipped);
        expect(area).toBe(0);
        expect(res.joins).toBeUndefined();
      }
    });

    it('draws the same lines whichever way round the route was run', () => {
      // Two small blocks off a street that is run out and back. The recording starts 35 m after
      // the street on the first block and stops 45 m before it on the second.
      const both: XY[] = [
        [0, 40],
        [0, 90],
        [60, 90],
        [60, 0],
        [-300, 0],
        [-300, 5],
        [200, 5],
        [200, 90],
        [140, 90],
        [140, 50],
      ];
      const forward = total([densify(both)], shipped);
      const backward = total([densify(both).reverse()], shipped);
      // The shorter line comes first, whichever end it belongs to.
      expect(forward.res.joins?.map((j) => j.end)).toEqual(['start', 'finish']);
      expect(backward.res.joins?.map((j) => j.end)).toEqual(['finish', 'start']);
      expect(backward.res.joins!.map((j) => Math.round(j.lengthM))).toEqual(
        forward.res.joins!.map((j) => Math.round(j.lengthM)),
      );
      expect(forward.count).toBe(2);
      expect(backward.area).toBeCloseTo(forward.area, -1);
    });
  });

  describe('a lap at the end of a street that stops short of the street', () => {
    // Out along a street, round a 250 x 200 m park at the end of it, and the watch stopped
    // `short` metres before the street is reached again. The runner did not come home: finish
    // and start are the length of the street apart.
    const run = (street: number, short: number): XY[] => [
      [0, 0],
      [street, 0],
      [street, 200],
      [street + 250, 200],
      [street + 250, 0],
      [street + short, 0],
    ];
    const rules: LoopParams = { gapM: 25, finishSnapM: 200, minAreaM2: 1000 };

    it('joins the finish to the street, however far away the start is', () => {
      for (const street of [400, 900, 4000]) {
        for (const short of [30, 60, 80]) {
          const label = `${street} m of street, ${short} m short`;
          const { area, res } = total([densify(run(street, short))], rules);
          expect(res.unjoined, label).toBe('far');
          expect(res.bridge, label).toBeNull();
          expect(
            res.joins?.map((j) => j.end),
            label,
          ).toEqual(['finish']);
          expect(Math.abs(res.joins![0]!.lengthM - short), label).toBeLessThan(5);
          expect(area / 50000, label).toBeCloseTo(1, 2);
          // A line from finish to start would run back along the street and add nothing.
          expect(res.byHandM2, label).toBe(0);
        }
      }
    });

    it('does the same for the start, when the route is run the other way', () => {
      const { area, res } = total([densify(run(400, 30)).reverse()], rules);
      expect(res.unjoined).toBe('far');
      expect(res.joins?.map((j) => j.end)).toEqual(['start']);
      expect(area / 50000).toBeCloseTo(1, 2);
    });

    it('joins nothing beyond half the finish setting, or with the setting off', () => {
      // 140 m short: more than half of 200 m.
      const far = total([densify(run(400, 140))], rules);
      expect(far.area).toBe(0);
      expect(far.res.joins).toBeUndefined();
      expect(far.res.unjoined).toBe('far');
      // What is left is closing by hand, and the result says what that is worth.
      expect(far.res.byHandM2! / 50000).toBeCloseTo(1, 2);
      const off = total([densify(run(400, 30))], { ...rules, finishSnapM: 0 });
      expect(off.area).toBe(0);
      expect(off.res.joins).toBeUndefined();
      expect(off.res.byHandM2! / 50000).toBeCloseTo(1, 2);
    });

    it('joins nothing where the run towards the street is under twice what is missing', () => {
      // 90 m short, after 160 m along the last side of the park: left to closing by hand.
      for (const street of [400, 4000]) {
        for (const route of [densify(run(street, 90)), densify(run(street, 90)).reverse()]) {
          const { area, res } = total([route], rules);
          expect(area, `${street}`).toBe(0);
          expect(res.joins, `${street}`).toBeUndefined();
          expect(res.unjoined, `${street}`).toBe('far');
          expect(res.byHandM2! / 50000, `${street}`).toBeCloseTo(1, 2);
        }
      }
    });

    it('joins nothing for a run from A to B that ends a few metres into a dead end', () => {
      // 1.4 km east along a street, 110 m and less north, 300 m back west along the next street,
      // then `into` metres down a drive that points at the first street, which is `beyond`
      // metres further on. Start and finish are 1.1 km apart. The block behind the drive was
      // not gone round: one side of it is missing but for those few metres.
      const deadEnd = (into: number, beyond: number): XY[] => [
        [-800, 0],
        [600, 0],
        [600, into + beyond],
        [300, into + beyond],
        [300, beyond],
      ];
      for (const [into, beyond] of [
        [20, 30],
        [20, 60],
        [20, 90],
        [40, 30],
        [40, 60],
        [40, 99],
        [80, 60],
        [80, 99],
      ] as const) {
        const clean = densify(deadEnd(into, beyond));
        for (const route of [clean, clean.slice().reverse(), jitter(clean, 3, 5)]) {
          const { area, res } = total([route], rules);
          const label = `${into} m in, ${beyond} m beyond`;
          expect(area, label).toBe(0);
          expect(res.joins, label).toBeUndefined();
          expect(res.unjoined, label).toBe('far');
        }
      }
      // The line is drawn between a street corner and a place 30 m short of the next street,
      // 80 m on: most of that side was run.
      const most = total([densify(deadEnd(80, 30))], rules);
      expect(most.res.joins?.map((j) => j.end)).toEqual(['finish']);
      expect(most.area / (300 * 110)).toBeCloseTo(1, 1);
      // And a runner who came home is still given the 40 m after 50 (see above): finish and
      // start are then near each other, which is something to go by.
    });

    it('joins nothing on a route that came without its start or its finish', () => {
      for (const hiddenEnds of ['start', 'finish', 'both'] as const) {
        const res = findLoops([place(densify(run(400, 30)), NYC)], rules, { hiddenEnds });
        expect(res.polygons.length, hiddenEnds).toBe(0);
        expect(res.joins, hiddenEnds).toBeUndefined();
        expect(res.unjoined, hiddenEnds).toBe('far');
      }
    });

    it('joins nothing where a short run is three sides of a block', () => {
      // 520 m that end 160 m from the start (see above): too much of the route for a line
      // between the ends, and neither end is heading for anything.
      const horseshoe: XY[] = [
        [0, 0],
        [0, 180],
        [160, 180],
        [160, 0],
      ];
      const { area, res } = total([densify(horseshoe)], rules);
      expect(area).toBe(0);
      expect(res.unjoined).toBe('long');
      expect(res.joins).toBeUndefined();
    });

    it('still claims nothing for streets that were only run there and back', () => {
      // Out along a street, up a side street and back, on along the street, up a second side
      // street and round towards the first, ending 40 m short of it.
      const out: XY[] = [
        [0, 0],
        [300, 0],
        [300, 200],
        [300, 0],
        [600, 0],
        [600, 200],
        [340, 200],
      ];
      // Stopped there, the run has gone round the block between the two side streets but for
      // those 40 m, and they are joined.
      const oneWay = total([densify(out)], rules);
      expect(oneWay.res.unjoined).toBe('far');
      expect(oneWay.res.joins?.map((j) => j.end)).toEqual(['finish']);
      expect(oneWay.area / 60000).toBeCloseTo(1, 2);
      // Run back the same way and stopped 150 m short of the start, every street of that ring
      // was run there and back: nothing was gone round, and no end is joined to anything.
      const back = out.slice(0, -1).reverse();
      for (const stop of [150, 320]) {
        const { area, res } = total([densify(trimmed([...out, ...back], 0, stop))], rules);
        expect(area, `${stop}`).toBe(0);
        expect(res.joins, `${stop}`).toBeUndefined();
      }
    });
  });

  it('judges a plain lap on the whole route, with no shorter way back to measure', () => {
    // One lap of a 150 x 120 m block, stopped on the street one set out on: 104 m short, a
    // little under a quarter of the 436 m run. Nothing is passed and no corner is cut. (Measured
    // with every street corner cut by a step across, the way round is only 404 m.)
    const lap = (short: number): XY[] => [
      [0, 0],
      [150, 0],
      [150, 120],
      [0, 120],
      [0, short],
    ];
    const rules: LoopParams = { gapM: 25, finishSnapM: 200, minAreaM2: 1000 };
    for (const track of [
      densify(lap(104)),
      ...[1, 2, 3].map((s) => jitter(densify(lap(102)), 4, s)),
    ]) {
      const { area, res } = total([track], rules);
      expect(res.unjoined).toBeUndefined();
      expect(res.bridge).not.toBeNull();
      expect(area / 18000).toBeCloseTo(1, 1);
    }
    // Past the quarter the reason is the length of the line, not a corner it would cut.
    expect(total([densify(lap(114))], rules).res.unjoined).toBe('long');
  });

  it('draws the line between ends that touch, so the loop has no dent', () => {
    // A 60 x 50 m block that stops 23 m short of its start: within the near-miss distance, so
    // the two ends count as touching. Joined by the ribbon alone the corner would be dented.
    const lap = [
      densify(
        [
          [0, 0],
          [60, 0],
          [60, 50],
          [0, 50],
          [0, 23],
        ],
        3,
      ),
    ];
    const rules = { gapM: 25, finishSnapM: 200, minAreaM2: 1000 };
    const straight = total(lap, rules);
    expect(straight.area).toBeGreaterThan(2950);
    expect(straight.area).toBeLessThan(3050);
    // Too short a line to mention.
    expect(straight.res.bridge).toBeNull();
    expect(straight.res.unjoined).toBeUndefined();
    // With joining switched off, the ribbon alone closes it, less neatly.
    const dented = total(lap, { ...rules, finishSnapM: 0 });
    expect(dented.area).toBeGreaterThan(2500);
    expect(dented.area).toBeLessThan(straight.area - 100);
  });

  it('copes with a route in pieces', () => {
    // Out 800 m, a lift (no line), and the last 100 m home from the other side: two pieces that
    // do not touch. Nothing to close, nothing claimed, no crash.
    const apart = total(
      [
        densify([
          [0, 0],
          [800, 0],
        ]),
        densify([
          [-160, 0],
          [-60, 0],
        ]),
      ],
      { ...P, finishSnapM: 200 },
    );
    expect(apart.area).toBe(0);
    // Two pieces that meet (a pause at a corner) are one route: the loop closes as usual.
    const meeting = total(
      [
        densify([
          [0, 0],
          [300, 0],
          [300, 300],
        ]),
        densify([
          [290, 305],
          [0, 300],
          [0, 80],
        ]),
      ],
      { ...P, finishSnapM: 200 },
    );
    expect(meeting.res.bridge).not.toBeNull();
    expect(meeting.area / 90000).toBeCloseTo(1, 1);
  });

  it('still closes a loop after a warm-up that doubles back past the start', () => {
    // 60 m the wrong way, back past the start, then a 600 x 500 m loop that stops 150 m short.
    const run = [
      densify([
        [0, 0],
        [-60, 0],
        [0, 3],
        [600, 3],
        [600, 500],
        [0, 500],
        [0, 150],
      ]),
    ];
    const { area, res } = total(run, { ...P, finishSnapM: 200 });
    expect(area / 300000).toBeCloseTo(1, 1);
    expect(res.bridge).not.toBeNull();
  });
  it('gives a three-sided run the same answer with or without a warm-up there and back', () => {
    const rules: LoopParams = { gapM: 25, finishSnapM: 200, minAreaM2: 1000 };
    const run = (shape: XY[], noise: number) =>
      total([noise ? jitter(densify(shape), noise, 3) : densify(shape)], rules);
    // Three sides of a 100 x 145 m block: the ends are 100 m apart, a little over a quarter of
    // the 390 m run, so they are not joined. A few metres up the street and back, before the
    // start or after the finish, make the route longer and the loop no more of a loop.
    for (const [w, h] of [
      [100, 145],
      [150, 215],
    ] as const) {
      const threeSides: XY[] = [
        [0, 0],
        [0, h],
        [w, h],
        [w, 0],
      ];
      for (const noise of [0, 4]) {
        const plain = run(threeSides, noise);
        expect(plain.area, `${w} x ${h}, noise ${noise}`).toBe(0);
        expect(plain.res.unjoined, `${w} x ${h}, noise ${noise}`).toBe('long');
        for (const warmUp of [10, 20, 40, 60, 80, 120]) {
          const atStart: XY[] = [[0, 0], [-warmUp, 0], ...threeSides];
          const atFinish: XY[] = [...threeSides, [w, -warmUp], [w, 0]];
          for (const shape of [atStart, atFinish]) {
            const label = `${w} x ${h}, noise ${noise}, ${warmUp} m at the ${
              shape === atStart ? 'start' : 'finish'
            }`;
            const { area, res } = run(shape, noise);
            expect(area, label).toBe(0);
            expect(res.bridge, label).toBeNull();
            // Left apart either way; with the warm-up the line is no longer a quarter of the
            // whole route, only of the way round.
            expect(['long', 'passed'], label).toContain(res.unjoined);
          }
        }
      }
    }
    // Three sides of a 190 x 290 m block, where the missing side is just under a quarter: joined
    // without a warm-up, and with a short one.
    const closes: XY[] = [
      [0, 0],
      [0, 290],
      [190, 290],
      [190, 0],
    ];
    for (const warmUp of [0, 15, 40, 60]) {
      const shape: XY[] = warmUp ? [[0, 0], [0, -warmUp], ...closes] : closes;
      const { area, res } = run(shape, 0);
      expect(area / 55100, `${warmUp}`).toBeCloseTo(1, 2);
      expect(res.bridge, `${warmUp}`).not.toBeNull();
    }
  });
  it('closes a lollipop that stops on its own stem only as far as the route did', () => {
    // Up a 400 m stem, round a 300 m block, back down the stem, stopping 120 m short of the start.
    const run = [
      densify([
        [0, 0],
        [0, 400],
        [-150, 400],
        [-150, 700],
        [150, 700],
        [150, 400],
        [5, 400],
        [5, 120],
      ]),
    ];
    const { area } = total(run, { ...P, finishSnapM: 200 });
    expect(area / 90000).toBeCloseTo(1, 1);
  });
  it('closes any gap when the runner insists', () => {
    const open = [
      densify([
        [0, 0],
        [600, 0],
        [600, 500],
        [0, 500],
        [0, 320],
      ]),
    ];
    expect(total(open, { ...P, finishSnapM: 200 }).area).toBe(0);
    const forced = findLoops(
      open.map((s) => place(s, NYC)),
      { ...P, finishSnapM: 200 },
      { forceClose: true },
    );
    expect(forced.areasM2[0]! / 300000).toBeCloseTo(1, 1);
    expect(forced.bridge).not.toBeNull();
  });
  it('still finds loops in the middle of a run that ends far from its start', () => {
    const { area } = total(
      [
        densify([
          [0, 0],
          [500, 0],
          [500, 300],
          [200, 300],
          [200, -400],
          [200, -2000],
        ]),
      ],
      { ...P, finishSnapM: 200 },
    );
    expect(Math.abs(area - 90000) / 90000).toBeLessThan(0.03);
  });
  it('never turns a plain out-and-back into territory', () => {
    const { area } = total(
      [
        densify([
          [0, 0],
          [2000, 0],
          [80, 6],
        ]),
      ],
      { ...P, finishSnapM: 100 },
    );
    expect(area).toBe(0);
  });
  it('ignores forgiveness on runs too short to have a loop', () => {
    const { area } = total(
      [
        densify([
          [0, 0],
          [40, 0],
          [40, 40],
          [0, 40],
        ]),
      ],
      { ...P, finishSnapM: 100 },
    );
    expect(area).toBe(0);
  });
});

describe('findLoops: a route that came without its start or its finish', () => {
  // Strava leaves the first and the last stretch of a run out of the line it hands over: near an
  // address the runner marked, or over a distance the runner set. The line then begins and stops
  // somewhere along the run. Such an end has not stopped short of anything, and what lies
  // straight on from it says nothing about where the run went. `hiddenEnds` says which ends of
  // the line are like that.
  const rules = DEFAULT_LOOP_PARAMS;
  type Hidden = NonNullable<LoopOptions['hiddenEnds']>;
  type Part = NonNullable<LoopOptions['hiddenPart']>;
  const seen = (line: XY[], hiddenEnds?: Hidden, forceClose = false, step = 5, hiddenPart?: Part) =>
    findLoops([place(densify(line, step), NYC)], rules, {
      forceClose,
      ...(hiddenEnds ? { hiddenEnds } : {}),
      ...(hiddenPart ? { hiddenPart } : {}),
    });
  const area = (found: ReturnType<typeof findLoops>) => found.areasM2.reduce((a, b) => a + b, 0);
  /** Along `road` and the same way back, the watch stopped `stop` metres before the start. */
  const outAndBack = (road: XY[], stop = 0): XY[] =>
    trimmed([...road, ...road.slice(0, -1).reverse()], 0, stop);
  const lengthOf = (route: XY[]) =>
    route
      .slice(1)
      .reduce((sum, [x, y], i) => sum + Math.hypot(x - route[i]![0], y - route[i]![1]), 0);
  const apart = (a: XY, b: XY) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  /**
   * What the source says of the part of `run` that `line` leaves out, worked out as the Strava
   * conversion does: from where the run began and stopped, and from its length as the distance.
   */
  const partOf = (run: XY[], line: XY[]): Part => {
    const [began, stopped] = [run[0]!, run[run.length - 1]!];
    const endsApart = apart(began, stopped);
    const least = apart(line[line.length - 1]!, stopped) + endsApart + apart(began, line[0]!);
    const distance = lengthOf(run);
    return {
      endsApartM: Math.round(endsApart),
      wandersM: Math.round(Math.max(0, distance - lengthOf(line) - least - 0.1 * distance)),
    };
  };
  /** `run` without what lies within `radius` of where it began and of where it stopped. */
  const circled = (run: XY[], radius: number): XY[] => {
    const points = densify(run, 5);
    let from = 0;
    while (from < points.length && apart(points[from]!, points[0]!) < radius) from++;
    let to = points.length - 1;
    while (to >= 0 && apart(points[to]!, points[points.length - 1]!) < radius) to--;
    return points.slice(from, to + 1);
  };
  /** Which ends of `line` count as missing: those that are 20 m or more from the run's own. */
  const flagOf = (run: XY[], line: XY[]): Hidden | undefined => {
    const start = apart(run[0]!, line[0]!) >= 20;
    const finish = apart(run[run.length - 1]!, line[line.length - 1]!) >= 20;
    return start && finish ? 'both' : start ? 'start' : finish ? 'finish' : undefined;
  };

  /**
   * A road from a door 300 m west of a corner: east to the corner, north, east, south again and
   * back west along a parallel street, ending `tip` metres short of the corner it started
   * round. Run out and back, it goes round nothing.
   */
  const hook = (tip: number): XY[] => [
    [-300, 400],
    [0, 400],
    [0, 800],
    [400, 800],
    [400, 400 - tip],
    [0, 400 - tip],
  ];

  it('is not joined to a street that only looks passed because the corner before it is hidden', () => {
    expect(area(seen(outAndBack(hook(35))))).toBe(0);
    for (const [fromStart, fromEnd] of [
      [305, 475],
      [305, 495],
      [303, 480],
    ] as const) {
      // The line begins 3 to 5 m past the corner, heading north. Straight back from there, 40 m
      // on, lies the far end of the road: not a street the run set out next to, but where it
      // turned round, 1.6 km of road later.
      const line = trimmed(outAndBack(hook(35)), fromStart, fromEnd);
      for (const [route, end] of [
        [line, 'start'],
        [line.slice().reverse(), 'finish'],
      ] as const) {
        // Taken for a whole run, the route would be joined there and fence in 17 hectares.
        const whole = seen(route);
        expect(whole.joins?.map((j) => j.end)).toEqual([end]);
        expect(area(whole)).toBeGreaterThan(170_000);
        for (const hidden of ['both', 'start', 'finish'] as const) {
          const found = seen(route, hidden);
          expect(found.polygons).toEqual([]);
          expect(found.joins).toBeUndefined();
          expect(found.bridge).toBeNull();
          expect(found.unjoined).toBe('passed');
          // Whether the run went on round the block cannot be told from the line: a loop that
          // closes by those 40 m looks the same. Closing it by hand says that it did, and draws
          // the line a whole run would have got; the result says beforehand what that is worth.
          // (The line between the two ends alone runs back along the route and adds nothing.)
          expect(found.byHandM2! / area(whole)).toBeCloseTo(1, 2);
          const byHand = seen(route, hidden, true);
          expect(byHand.joins?.map((j) => j.end)).toEqual([end]);
          expect(area(byHand) / area(whole)).toBeCloseTo(1, 3);
          expect(byHand.byHandM2! / area(whole)).toBeCloseTo(1, 3);
        }
      }
    }
  });

  it('is not joined at its other end either, when only one end is missing', () => {
    // 500 m along a street, north round a long block and back west along a street 40 m south of
    // the first; then the same way back, and the watch stopped 505 m before home: 5 m short of
    // the first corner. With the first 695 m hidden, the line begins 195 m up the street that
    // the run comes back down at the end.
    const road: XY[] = [
      [0, 0],
      [500, 0],
      [500, 800],
      [900, 800],
      [900, -40],
      [500, -40],
    ];
    const whole = outAndBack(road, 505);
    expect(area(seen(whole))).toBe(0);
    const line = trimmed(whole, 695);
    // The finish is the run's own, and 45 m straight on from it lies the far end of the road.
    // But the run stopped on the street it had gone up at the beginning, and an end that stands
    // on ground covered at another time is never joined to anything. That beginning is not in
    // the line: with the start missing, the line cannot show what the finish stands on.
    const asIfWhole = seen(line);
    expect(asIfWhole.joins?.map((j) => j.end)).toEqual(['finish']);
    expect(area(asIfWhole)).toBeGreaterThan(330_000);
    const found = seen(line, 'start');
    expect(found.polygons).toEqual([]);
    expect(found.joins).toBeUndefined();
    expect(found.unjoined).toBe('passed');
    const mirrored = seen(line.slice().reverse(), 'finish');
    expect(mirrored.polygons).toEqual([]);
    expect(mirrored.joins).toBeUndefined();
  });

  it('claims nothing for a horseshoe run out and back, whatever is hidden of it', () => {
    // North, east, south and west again to 80 m from the way out: run there and back. (These
    // claimed nothing before the loop finder knew of hidden ends, too: a join goes straight on
    // from its end, and nothing lies straight on here.)
    const shoe: XY[] = [
      [0, 0],
      [0, 800],
      [400, 800],
      [400, 400],
      [80, 400],
    ];
    expect(area(seen(outAndBack(shoe)))).toBe(0);
    for (const [fromStart, fromEnd, stop] of [
      [400, 250, 0],
      [400, 400, 150],
      [350, 200, 0],
      [450, 300, 0],
      [400, 400, 0],
    ] as const) {
      const line = trimmed(outAndBack(shoe, stop), fromStart, fromEnd);
      for (const route of [line, line.slice().reverse()]) {
        const found = seen(route, 'both');
        expect(found.polygons, `${fromStart}/${fromEnd} m hidden`).toEqual([]);
        expect(found.joins).toBeUndefined();
        expect(found.bridge).toBeNull();
      }
    }
  });

  it('claims nothing for generated hooks whose hidden corner makes the far end look passed', () => {
    const r = rng(20261225);
    let asIfWhole = 0;
    for (let i = 0; i < 40; i++) {
      const way = 150 + r() * 300;
      const wide = 250 + r() * 400;
      const high = 250 + r() * 400;
      const tip = 26 + r() * 10;
      const road: XY[] = [
        [-way, 0],
        [0, 0],
        [0, high],
        [wide, high],
        [wide, -tip],
        [0, -tip],
      ];
      // The line begins a few metres past the corner and stops further up the same street.
      const past = 3 + r() * 4;
      const apart = 4 * (tip + past) + 6 + r() * (190 - 4 * (tip + past));
      const line = trimmed(outAndBack(road), way + past, way + past + apart);
      if (area(seen(line)) > 0) asIfWhole++;
      for (const hidden of ['both', 'start', 'finish'] as const) {
        const found = seen(line, hidden);
        expect(found.polygons, `hook ${i}`).toEqual([]);
        expect(found.joins).toBeUndefined();
      }
    }
    // What the same lines would claim if they were taken for whole runs.
    expect(asIfWhole).toBeGreaterThanOrEqual(30);
  });

  it('claims nothing for generated roads of a few long legs run there and back, whatever is hidden of them', () => {
    // Legs of 150 m to 1.6 km that bend by up to a right angle or so: roads that seldom fold
    // back on themselves. These claimed nothing before the loop finder knew of hidden ends, so
    // this guards what was right already. Roads that do fold back, where the two ends of the
    // line come to lie across a leg from each other, are the zigzags further down.
    const r = rng(20261225);
    const hide = [0, 50, 100, 200, 400, 800, 1600];
    let tried = 0;
    for (let i = 0; i < 260; i++) {
      // A road of two to five legs that turns at random, run there and back.
      const legs = 2 + Math.floor(r() * 4);
      const road: XY[] = [[0, 0]];
      let heading = r() * Math.PI * 2;
      for (let k = 0; k < legs; k++) {
        const length = 150 + r() * 1500;
        const [x, y] = road[road.length - 1]!;
        road.push([x + Math.cos(heading) * length, y + Math.sin(heading) * length]);
        heading += (r() - 0.5) * Math.PI * 1.2;
      }
      const whole = outAndBack(road, r() < 0.5 ? 0 : r() * 300);
      const fromStart = hide[Math.floor(r() * hide.length)]!;
      // The same distance off both ends is Strava's ordinary setting.
      const fromEnd = r() < 0.5 ? fromStart : hide[Math.floor(r() * hide.length)]!;
      if (!fromStart && !fromEnd) continue;
      if (fromStart + fromEnd + 200 > lengthOf(whole)) continue;
      // A road that crosses itself does go round something: not what is asked here.
      if (area(seen(whole, undefined, false, 20)) > 0) continue;
      tried++;
      const hidden = fromStart && fromEnd ? 'both' : fromStart ? 'start' : 'finish';
      const found = seen(trimmed(whole, fromStart, fromEnd), hidden, false, 20);
      expect(found.polygons, `road ${i}, ${fromStart}/${fromEnd} m hidden`).toEqual([]);
      expect(found.joins).toBeUndefined();
    }
    expect(tried).toBeGreaterThan(150);
  });

  it('leaves its two ends apart where the run itself stopped far from where it began', () => {
    // Up one street, across and down the next, on past the level of the start: the run stopped
    // 292 m from where it began, further than the 200 m of the finish setting, and claims
    // nothing as a whole run. With 30 m hidden at the start and 250 m at the finish, the two
    // ends of the line are 153 m apart, and joining them would claim the block.
    const run: XY[] = [
      [0, 0],
      [0, 600],
      [150, 600],
      [150, -250],
    ];
    expect(seen(run)).toMatchObject({ polygons: [], unjoined: 'far' });
    const line = trimmed(run, 30, 250);
    const asIfWhole = seen(line);
    expect(asIfWhole.bridge).not.toBeNull();
    expect(area(asIfWhole)).toBeGreaterThan(87_000);
    const part = partOf(run, line);
    expect(part).toEqual({ endsApartM: 292, wandersM: 0 });
    for (const route of [line, line.slice().reverse()]) {
      const found = seen(route, 'both', false, 5, part);
      expect(found.polygons).toEqual([]);
      expect(found.bridge).toBeNull();
      expect(found.unjoined).toBe('hidden');
      // Closing it by hand still joins the two ends, and the result says what that is worth.
      expect(found.byHandM2! / area(asIfWhole)).toBeCloseTo(1, 2);
      const byHand = seen(route, 'both', true, 5, part);
      expect(byHand.bridge).not.toBeNull();
      expect(area(byHand) / area(asIfWhole)).toBeCloseTo(1, 3);
    }
    // At the finish setting or within it, the run would have been joined as a whole one too.
    const within = seen(line, 'both', false, 5, { endsApartM: 200, wandersM: 0 });
    expect(area(within) / area(asIfWhole)).toBeCloseTo(1, 6);
    expect(seen(line, 'both', false, 5, { endsApartM: 201, wandersM: 0 }).polygons).toEqual([]);
  });

  it('leaves its two ends apart where a missing end was cut on a street run twice', () => {
    // Three legs of a road up a slope, 80 m apart, run up and down again: it goes round nothing.
    // With the first 1,000 m hidden the line begins on the second leg, and it stops 100 m before
    // home on the first: 197 m apart, across the ground between the two legs.
    const road: XY[] = [
      [0, 0],
      [600, 0],
      [600, 80],
      [0, 80],
      [0, 160],
      [600, 160],
    ];
    const run = outAndBack(road);
    expect(area(seen(run))).toBe(0);
    const line = trimmed(run, 1000, 100);
    const asIfWhole = seen(line);
    expect(asIfWhole.bridge).not.toBeNull();
    expect(area(asIfWhole)).toBeGreaterThan(32_000);
    // The end on the second leg is the one that tells: the line passes it again on the way down.
    for (const [route, telling, other] of [
      [line, 'start', 'finish'],
      [line.slice().reverse(), 'finish', 'start'],
    ] as const) {
      for (const hidden of ['both', telling] as const) {
        const found = seen(route, hidden);
        expect(found.polygons).toEqual([]);
        expect(found.bridge).toBeNull();
        expect(found.unjoined).toBe('hidden');
        expect(found.byHandM2! / area(asIfWhole)).toBeCloseTo(1, 2);
        expect(area(seen(route, hidden, true)) / area(asIfWhole)).toBeCloseTo(1, 3);
      }
      // The other end was cut on the first leg, whose other passing is not in the line. With
      // that end alone missing, nothing in the line itself speaks against joining the two...
      expect(area(seen(route, other)) / area(asIfWhole)).toBeCloseTo(1, 6);
      // ...but the distance does: 1,100 m are missing where 391 m would do.
      const part = partOf(run, line);
      expect(part).toEqual({ endsApartM: 0, wandersM: 317 });
      expect(seen(route, other, false, 5, part)).toMatchObject({
        polygons: [],
        unjoined: 'hidden',
      });
    }
  });

  it('leaves its two ends apart where what is missing is much longer than it need be', () => {
    // A zigzag up a hill and the same way down, the watch stopped 20 m before home. Strava hides
    // 600 m round where the run began and round where it stopped: the line shows the way up
    // from the end of the first leg and nine metres of the way down. Its two ends are 157 m
    // apart, with the top of the hill between them.
    const hill: XY[] = [
      [0, 0],
      [594, -127],
      [611, -51],
      [16, 77],
      [33, 153],
      [627, 26],
    ];
    const run = outAndBack(hill, 20);
    expect(area(seen(run))).toBe(0);
    const line = circled(run, 600);
    expect(flagOf(run, line)).toBe('both');
    const asIfWhole = seen(line);
    expect(asIfWhole.bridge).not.toBeNull();
    expect(area(asIfWhole)).toBeGreaterThan(47_000);
    // Neither end stands on ground the line covers twice: without the distance it is joined.
    expect(area(seen(line, 'both')) / area(asIfWhole)).toBeCloseTo(1, 6);
    // 2,540 m are missing, and 1,220 m would do: over by 937 m with a tenth of the distance off.
    const part = partOf(run, line);
    expect(part).toEqual({ endsApartM: 20, wandersM: 937 });
    for (const route of [line, line.slice().reverse()]) {
      const found = seen(route, 'both', false, 5, part);
      expect(found.polygons).toEqual([]);
      expect(found.bridge).toBeNull();
      expect(found.unjoined).toBe('hidden');
      expect(found.byHandM2! / area(asIfWhole)).toBeCloseTo(1, 2);
    }
    // Over by the finish setting or less is within what a line may stand for.
    const within = seen(line, 'both', false, 5, { endsApartM: 20, wandersM: 200 });
    expect(area(within) / area(asIfWhole)).toBeCloseTo(1, 6);
    expect(seen(line, 'both', false, 5, { endsApartM: 20, wandersM: 201 }).polygons).toEqual([]);
  });

  it('claims nothing for generated zigzags run there and back, whatever is hidden of them', () => {
    // Three to five legs up a slope and the same way down, the watch stopped up to 30 m before
    // home; hidden by a circle round each end, as Strava does it, or by any length of the run
    // at either end. (A whole run of that kind claims nothing.)
    const r = rng(1225);
    let lines = 0;
    let asIfWhole = 0;
    for (let i = 0; i < 60; i++) {
      const legs = 3 + Math.floor(r() * 3);
      const long = 300 + r() * 400;
      const rise = 60 + r() * 60;
      const lean = (r() - 0.5) * 0.3;
      const turn = r() * Math.PI * 2;
      const road: XY[] = [];
      for (let k = 0; k < legs; k++) {
        const near: XY = [lean * rise * k, rise * k];
        const far: XY = [long + lean * rise * k, rise * k];
        road.push(...(k % 2 ? [far, near] : [near, far]));
      }
      const run = outAndBack(
        road.map(([x, y]): XY => [
          x * Math.cos(turn) - y * Math.sin(turn),
          x * Math.sin(turn) + y * Math.cos(turn),
        ]),
        r() * 30,
      );
      expect(area(seen(run, undefined, false, 10))).toBe(0);
      const total = lengthOf(run);
      const cuts: XY[][] = [
        circled(run, [200, 400, 600][Math.floor(r() * 3)]!),
        trimmed(run, 20 + r() * 0.7 * total, 20 + r() * 0.2 * total),
        trimmed(run, 20 + r() * 0.2 * total, 20 + r() * 0.7 * total),
        trimmed(run, 20 + r() * 0.45 * total, 0),
      ];
      for (const line of cuts) {
        if (line.length < 2 || lengthOf(line) < 100) continue;
        const flag = flagOf(run, line);
        if (!flag) continue;
        lines++;
        if (area(seen(line, undefined, false, 10)) > 0) asIfWhole++;
        const found = seen(line, flag, false, 10, partOf(run, line));
        expect(found.polygons, `zigzag ${i}, ${line[0]} to ${line[line.length - 1]}`).toEqual([]);
      }
    }
    // The set bites: taken for whole runs, this many of the lines claim ground.
    expect(lines).toBeGreaterThan(200);
    expect(asIfWhole).toBeGreaterThan(30);
  });

  it('still has its two ends joined to each other when they are near enough', () => {
    // A lap of a 600 x 400 m block from the middle of a side. With up to 90 m hidden at each
    // end the ends of the line are within the 200 m at which finish and start are joined: what
    // is missing lies between them. The result is that of the same line taken for a whole run.
    const lap: XY[] = [
      [300, 0],
      [600, 0],
      [600, 400],
      [0, 400],
      [0, 0],
      [300, 0],
    ];
    for (const metres of [30, 50, 90]) {
      const line = trimmed(lap, metres, metres);
      const found = seen(line, 'both');
      expect(found.bridge).not.toBeNull();
      expect(found.unjoined).toBeUndefined();
      expect(area(found) / 240_000).toBeCloseTo(1, 2);
      expect(found).toEqual(seen(line));
    }
    // Further apart than that they stay apart, as any two ends do, and "Close the loop" joins
    // them: the result says beforehand what that is worth.
    for (const metres of [110, 250]) {
      const line = trimmed(lap, metres, metres);
      const found = seen(line, 'both');
      expect(found.polygons).toEqual([]);
      expect(found.unjoined).toBe('far');
      expect(found.byHandM2! / 240_000).toBeCloseTo(1, 2);
      expect(found).toEqual(seen(line));
      const byHand = seen(line, 'both', true);
      expect(byHand.bridge).not.toBeNull();
      expect(area(byHand) / 240_000).toBeCloseTo(1, 2);
      expect(byHand.byHandM2! / 240_000).toBeCloseTo(1, 2);
    }
  });

  it('is closed by hand where a whole run would have been joined to its home street', () => {
    // Out and back along the home street, on past home, then round the home block, stopping
    // 45 m short of the home street. A whole run is joined to the street by a 40 m line. With an
    // end missing the same line is left open: where the run stopped, or where it had been
    // before, is not known. Closing it by hand draws that line as well as the one between the
    // two ends, and claims the block as the whole run does; the result says so beforehand.
    const run: XY[] = [
      [0, 0],
      [1000, 0],
      [1000, 5],
      [-100, 5],
      [-100, 95],
      [150, 95],
      [150, 45],
    ];
    const whole = seen(run);
    expect(whole.joins?.length).toBe(1);
    expect(area(whole)).toBeGreaterThan(23_000);
    for (const hidden of ['finish', 'start', 'both'] as const) {
      const found = seen(run, hidden);
      expect(found.polygons).toEqual([]);
      expect(found.joins).toBeUndefined();
      expect(found.unjoined).toBe('passed');
      expect(found.byHandM2).toBeGreaterThan(20_000);
      const byHand = seen(run, hidden, true);
      expect(byHand.bridge).not.toBeNull();
      expect(byHand.joins).toEqual(whole.joins);
      expect(area(byHand) / found.byHandM2!).toBeCloseTo(1, 2);
      expect(area(byHand) / area(whole)).toBeCloseTo(1, 3);
      expect(byHand.byHandM2! / found.byHandM2!).toBeCloseTo(1, 3);
      // A run that came whole is closed by hand with the one line between its ends, as ever.
      expect(seen(run, undefined, true).joins).toBeUndefined();
      expect(area(seen(run, undefined, true))).toBeLessThan(area(whole));
    }
  });

  it('closes generated loops by itself up to 100 m hidden at each end, and by hand beyond', () => {
    // Rings of five to nine corners, 250 m to 1.2 km across, with the same distance hidden at
    // each end. How many claim their ground as they come, and how many once closed by hand.
    const r = rng(7);
    const table: Record<number, { loops: number; alone: number; byHand: number }> = {};
    for (let i = 0; i < 90; i++) {
      const corners = 5 + Math.floor(r() * 5);
      const radius = 250 + r() * 950;
      const turn = r() * Math.PI * 2;
      const ring: XY[] = [];
      for (let k = 0; k < corners; k++) {
        const angle = turn + (k / corners) * Math.PI * 2;
        const out = radius * (0.7 + r() * 0.6);
        ring.push([Math.cos(angle) * out, Math.sin(angle) * out]);
      }
      const route: XY[] = [...ring, ring[0]!];
      const metres = [50, 100, 200, 400][Math.floor(r() * 4)]!;
      if (2 * metres + 300 > lengthOf(route)) continue;
      const truth = area(seen(route, undefined, false, 20));
      expect(truth).toBeGreaterThan(0);
      const line = trimmed(route, metres, metres);
      const found = seen(line, 'both', false, 20);
      const byHand = area(seen(line, 'both', true, 20));
      // Never more than the run went round (but for the width of a street), by either way.
      expect(area(found)).toBeLessThanOrEqual(truth * 1.02);
      expect(byHand).toBeLessThanOrEqual(truth * 1.02);
      // And never less than a run with both ends there would get for the same line.
      expect(found).toEqual(seen(line, undefined, false, 20));
      const row = (table[metres] ??= { loops: 0, alone: 0, byHand: 0 });
      row.loops++;
      if (area(found) > 0) row.alone++;
      if (byHand > 0) row.byHand++;
    }
    expect(table).toEqual({
      50: { loops: 32, alone: 32, byHand: 32 },
      100: { loops: 21, alone: 21, byHand: 21 },
      200: { loops: 17, alone: 0, byHand: 17 },
      400: { loops: 20, alone: 0, byHand: 20 },
    });
  });
});

describe('findLoops: what closing by hand is worth', () => {
  const rules: LoopParams = { gapM: 25, finishSnapM: 200, minAreaM2: 1000 };
  const both = (shape: XY[]) => {
    const track = [place(densify(shape), NYC)];
    const sum = (areas: number[]) => areas.reduce((a, b) => a + b, 0);
    const asItIs = findLoops(track, rules);
    const byHand = findLoops(track, rules, { forceClose: true });
    return { asItIs, byHand, added: sum(byHand.areasM2) - sum(asItIs.areasM2) };
  };

  it('is nothing when the line would only run along the route', () => {
    // 700 m out, round a loop, back along the same street, stopped 260 m before home: the line
    // from finish to start lies on the street the run went out on.
    const lollipop: XY[] = [
      [0, 0],
      [700, 0],
      [700, 90],
      [980, 90],
      [980, -90],
      [700, -90],
      [700, 0],
      [260, 0],
    ];
    // One lap of a block and 230 m more along its first side.
    const lapAndMore: XY[] = [
      [0, 0],
      [400, 0],
      [400, 250],
      [0, 250],
      [0, 0],
      [230, 0],
    ];
    // A dead-straight 5 km.
    const straight: XY[] = [
      [0, 0],
      [5000, 0],
    ];
    for (const shape of [lollipop, lapAndMore, straight]) {
      const { asItIs, byHand, added } = both(shape);
      expect(asItIs.unjoined).toBe('far');
      expect(asItIs.byHandM2).toBe(0);
      expect(Math.abs(added)).toBeLessThan(5);
      // Once closed by hand, the result says the same of the line that was drawn.
      expect(byHand.byHandM2).toBe(0);
    }
  });

  it('is the ground the line would add when it closes a ring', () => {
    // A lap of a park, then three sides and a bit of a 600 x 500 m block, 260 m short.
    const parkAndBlock: XY[] = [
      [0, 0],
      [-200, 0],
      [-200, -150],
      [0, -150],
      [0, 0],
      [0, 500],
      [600, 500],
      [600, 0],
      [260, 0],
    ];
    // 3 km east, then 4 km north: no loop at all as it is.
    const ell: XY[] = [
      [0, 0],
      [3000, 0],
      [3000, 4000],
    ];
    for (const shape of [parkAndBlock, ell]) {
      const { asItIs, byHand, added } = both(shape);
      expect(asItIs.unjoined).toBe('far');
      expect(added).toBeGreaterThan(250000);
      expect(asItIs.byHandM2! / added).toBeCloseTo(1, 2);
      expect(byHand.byHandM2! / added).toBeCloseTo(1, 2);
    }
    expect(both(parkAndBlock).asItIs.byHandM2! / 300000).toBeCloseTo(1, 1);
  });

  it('is nothing when the line would enclose less than the run does now', () => {
    // The run that stops 45 m short of its home street (see above): it has its block through a
    // 40 m line to that street. The line from finish to start would cut the block's corner off.
    const { asItIs, added } = both([
      [0, 0],
      [1000, 0],
      [1000, 5],
      [-100, 5],
      [-100, 95],
      [150, 95],
      [150, 45],
    ]);
    expect(asItIs.joins?.length).toBe(1);
    expect(added).toBeLessThan(0);
    expect(asItIs.byHandM2).toBe(0);
  });

  it('is below zero on a run closed by hand that would enclose more left to itself', () => {
    // Round a 248 x 126 m block and on along the home street, the recording starting 57 m up the
    // side street: left to itself that end is joined to the street and the run has the whole
    // block, some 3.1 ha. The line from finish to start cuts a corner of 0.47 ha off it.
    const home: XY[] = [
      [183, 62],
      [183, 126],
      [-65, 126],
      [-65, 5],
      [495, 5],
      [495, 0],
      [0, 0],
    ];
    for (const shape of [home, home.slice().reverse()]) {
      const { asItIs, byHand, added } = both(shape);
      expect(asItIs.joins).toHaveLength(1);
      expect(asItIs.byHandM2).toBe(0);
      expect(byHand.bridge).not.toBeNull();
      expect(byHand.joins).toBeUndefined();
      expect(added).toBeLessThan(-4000);
      expect(byHand.byHandM2! / added).toBeCloseTo(1, 1);
    }
  });

  it('counts an edge that moves a little as nothing', () => {
    // A lap of a block, then 300 m away along the street and 20 m round a corner. The line home
    // runs beside that street and shifts the block's edge by some tens of m²: no more ground in
    // any sense a person would recognise.
    const { asItIs, byHand, added } = both([
      [0, 0],
      [400, 0],
      [400, 250],
      [0, 250],
      [0, 0],
      [-300, 0],
      [-300, -20],
    ]);
    expect(asItIs.unjoined).toBe('far');
    expect(added).toBeGreaterThan(5);
    expect(added).toBeLessThan(500);
    expect(asItIs.byHandM2).toBe(0);
    expect(byHand.byHandM2).toBe(0);
  });

  it('is what the line adds however low the near-miss setting', () => {
    const sum = (areas: number[]) => areas.reduce((a, b) => a + b, 0);
    const worth = (shape: XY[], gapM: number) => {
      const track = [place(densify(shape), NYC)];
      const low: LoopParams = { gapM, finishSnapM: 0, minAreaM2: 1000 };
      const asItIs = findLoops(track, low);
      const byHand = findLoops(track, low, { forceClose: true });
      return { asItIs, byHand, added: sum(byHand.areasM2) - sum(asItIs.areasM2) };
    };
    // A lap of a 200 x 120 m block stopped a few metres short of its start, with "Near misses"
    // set lower than that and "Start and finish" off: the ends neither touch nor are joined, and
    // the few metres between them are all that is missing.
    for (const [gapM, short] of [
      [5, 5.5],
      [5, 9],
      [5, 15.5],
      [10, 14],
      [15, 15.5],
    ] as const) {
      const { asItIs, byHand, added } = worth(
        [
          [0, 0],
          [200, 0],
          [200, 120],
          [0, 120],
          [0, short],
        ],
        gapM,
      );
      const label = `near misses ${gapM} m, ${short} m short`;
      expect(asItIs.unjoined, label).toBe('far');
      expect(sum(asItIs.areasM2), label).toBe(0);
      expect(added, label).toBeGreaterThan(23000);
      expect(asItIs.byHandM2! / added, label).toBeCloseTo(1, 2);
      expect(byHand.byHandM2! / added, label).toBeCloseTo(1, 2);
    }
    // A lap of a 300 x 200 m block that comes back on the other pavement, 8 m from the street it
    // set out on, and stops 60 m past the start. The line between the ends runs beside the route
    // all the way, but with near misses at 5 m the two pavements do not touch: the line is what
    // closes the lap.
    const otherPavement = worth(
      [
        [100, 0],
        [300, 0],
        [300, 200],
        [0, 200],
        [0, 8],
        [160, 8],
      ],
      5,
    );
    expect(otherPavement.asItIs.unjoined).toBe('far');
    expect(otherPavement.added).toBeGreaterThan(50000);
    expect(otherPavement.asItIs.byHandM2! / otherPavement.added).toBeCloseTo(1, 2);
    // With the default 25 m the two pavements touch, the lap is closed as it is, and the same
    // line adds nothing.
    const touching = worth(
      [
        [100, 0],
        [300, 0],
        [300, 200],
        [0, 200],
        [0, 8],
        [160, 8],
      ],
      25,
    );
    expect(sum(touching.asItIs.areasM2)).toBeGreaterThan(50000);
    expect(touching.asItIs.byHandM2).toBe(0);
    expect(Math.abs(touching.added)).toBeLessThan(500);
  });

  it('is left out when the ends meet, touch or were joined without being asked', () => {
    const lap = findLoops([place(densify(rect(200, 100)), NYC)], rules);
    expect(lap.byHandM2).toBeUndefined();
    const short: XY[] = [
      [0, 0],
      [300, 0],
      [300, 300],
      [0, 300],
    ];
    const joined = findLoops([place(densify([...short, [0, 70]]), NYC)], rules);
    expect(joined.bridge).not.toBeNull();
    expect(joined.byHandM2).toBeUndefined();
    const touching = findLoops([place(densify([...short, [0, 15]]), NYC)], {
      ...rules,
      finishSnapM: 0,
    });
    expect(touching.unjoined).toBeUndefined();
    expect(touching.byHandM2).toBeUndefined();
    // Whatever the reason the ends were left apart, the figure is there: a horseshoe too short
    // for its gap, and a run started up a side street (see above).
    const horseshoe: XY[] = [
      [0, 0],
      [0, 180],
      [160, 180],
      [160, 0],
    ];
    const tee: XY[] = [
      [0, 100],
      [0, 0],
      [1000, 0],
      [1000, 6],
      [-100, 6],
    ];
    for (const [shape, why] of [
      [horseshoe, 'long'],
      [tee, 'passed'],
    ] as const) {
      const apart = findLoops([place(densify(shape), NYC)], rules);
      expect(apart.unjoined).toBe(why);
      expect(apart.byHandM2).toBeGreaterThan(1000);
    }
  });
  it('says so when ends within the near-miss distance did not touch after all', () => {
    const sum = (areas: number[]) => areas.reduce((a, b) => a + b, 0);
    const lap = (short: number): LngLat[][] => [
      place(
        densify([
          [0, 0],
          [200, 0],
          [200, 120],
          [0, 120],
          [0, short],
        ]),
        NYC,
      ),
    ];
    // "Start and finish" below the 25 m of "Near misses": no line is drawn between ends that
    // close to each other, they are left to touch. Stopped 24.5 m short they do not quite: the
    // lap stays open, and the result says that the ends were left apart, and what a line between
    // them would be worth.
    for (const finishSnapM of [0, 20]) {
      const open = findLoops(lap(24.5), { ...rules, finishSnapM });
      expect(sum(open.areasM2), `${finishSnapM}`).toBe(0);
      expect(open.endGapM, `${finishSnapM}`).toBeCloseTo(24.5, 0);
      expect(open.unjoined, `${finishSnapM}`).toBe('far');
      expect(open.bridge, `${finishSnapM}`).toBeNull();
      expect(open.byHandM2! / 24000, `${finishSnapM}`).toBeCloseTo(1, 2);
      // Closing it by hand does what the figure says.
      const byHand = findLoops(lap(24.5), { ...rules, finishSnapM }, { forceClose: true });
      expect(sum(byHand.areasM2) / open.byHandM2!, `${finishSnapM}`).toBeCloseTo(1, 2);
      expect(byHand.unjoined, `${finishSnapM}`).toBeUndefined();
      // Two metres nearer the ends do touch, the lap is there, and nothing is said about them:
      // a line would only straighten the dent between them.
      const closed = findLoops(lap(22.5), { ...rules, finishSnapM });
      expect(sum(closed.areasM2), `${finishSnapM}`).toBeGreaterThan(23500);
      expect(closed.unjoined, `${finishSnapM}`).toBeUndefined();
      expect(closed.byHandM2, `${finishSnapM}`).toBeUndefined();
    }
    // With the finish setting above the near-miss distance the line is simply drawn.
    const joined = findLoops(lap(24.5), rules);
    expect(sum(joined.areasM2) / 24000).toBeCloseTo(1, 2);
    expect(joined.unjoined).toBeUndefined();
    expect(joined.byHandM2).toBeUndefined();
    // The same at another near-miss setting: 10 m, stopped 9.6 m short.
    const fine = findLoops(lap(9.6), { gapM: 10, finishSnapM: 0, minAreaM2: 1000 });
    expect(sum(fine.areasM2)).toBe(0);
    expect(fine.unjoined).toBe('far');
    expect(fine.byHandM2! / 24000).toBeCloseTo(1, 2);
  });
});

describe('findLoops: parameters', () => {
  const block = [densify(rect(60, 60))];
  it('drops loops below the minimum area', () => {
    expect(total(block, { ...P, minAreaM2: 5000 }).area).toBe(0);
    expect(total(block, { ...P, minAreaM2: 500 }).area).toBeGreaterThan(3000);
  });
  it('says how much ground the minimum area threw out', () => {
    const dropped = total(block, { ...P, minAreaM2: 5000 }).res;
    expect(dropped.polygons).toHaveLength(0);
    expect(dropped.tooSmallM2).toBeGreaterThan(3400);
    expect(dropped.tooSmallM2).toBeLessThan(3700);
    // Nothing to report when the loop counts, or when there was never a loop at all.
    expect(total(block, { ...P, minAreaM2: 500 }).res.tooSmallM2).toBeUndefined();
    const outAndBack = [
      densify([
        [0, 0],
        [800, 0],
        [0, 4],
      ]),
    ];
    expect(total(outAndBack, { ...P, minAreaM2: 5000 }).res.tooSmallM2).toBeUndefined();
    // A big loop and a small one in the same run: the big one counts, the small one is named.
    const both = [
      densify(rect(300, 300)),
      densify(rect(60, 60)).map(([x, y]): XY => [x + 1000, y]),
    ];
    const mixed = total(both, { ...P, minAreaM2: 5000 }).res;
    expect(mixed.polygons).toHaveLength(1);
    expect(mixed.tooSmallM2).toBeGreaterThan(3400);
  });
  it('survives absurd settings', () => {
    for (const params of [
      { gapM: 0, finishSnapM: 0, minAreaM2: 0 },
      { gapM: -5, finishSnapM: -1, minAreaM2: -1 },
      { gapM: NaN, finishSnapM: NaN, minAreaM2: NaN },
      { gapM: 1e9, finishSnapM: 1e9, minAreaM2: 0 },
    ]) {
      expect(() => total(block, params)).not.toThrow();
    }
  });
  it('uses sensible defaults', () => {
    const { area } = total([densify(rect(200, 100))], DEFAULT_LOOP_PARAMS);
    expect(Math.abs(area - 20000) / 20000).toBeLessThan(0.03);
    // A loop that ends 150 m short still counts (forgiving, like the game this replaces)...
    const short = densify([
      [0, 0],
      [600, 0],
      [600, 500],
      [0, 500],
      [0, 150],
    ]);
    expect(total([short], DEFAULT_LOOP_PARAMS).area / 300000).toBeCloseTo(1, 1);
    // ...while out-and-backs never do, on the same pavement or the opposite one.
    for (const offset of [0, 6, 14]) {
      const outBack = densify([
        [0, 0],
        [1500, 0],
        [1500, offset],
        [0, offset],
      ]);
      expect(total([outBack], DEFAULT_LOOP_PARAMS).area).toBe(0);
      expect(total([jitter(outBack, 4, offset + 1)], DEFAULT_LOOP_PARAMS).area).toBe(0);
    }
  });
});

describe('findLoops: degenerate input', () => {
  it('returns nothing for empty, single-point and stationary tracks', () => {
    expect(findLoops([], P).polygons).toEqual([]);
    expect(findLoops([[NYC]], P).polygons).toEqual([]);
    expect(findLoops([[NYC, NYC, NYC, NYC]], P).polygons).toEqual([]);
  });
  it('ignores a jitter blob at a traffic light', () => {
    const r = rng(7);
    const pts = densify([
      [0, 0],
      [300, 0],
    ]);
    for (let i = 0; i < 200; i++) pts.push([300 + (r() - 0.5) * 16, (r() - 0.5) * 16]);
    pts.push(
      ...densify([
        [300, 0],
        [600, 0],
      ]),
    );
    expect(total([pts]).area).toBe(0);
  });
  it('counts five laps of a 400 m track once', () => {
    const p: XY[] = [];
    const R = 36.5;
    const S = 84.39;
    for (let lap = 0; lap < 5; lap++) {
      for (let x = 0; x <= S; x += 4) p.push([x, -R]);
      for (let a = -Math.PI / 2; a <= Math.PI / 2; a += 0.1)
        p.push([S + R * Math.cos(a), R * Math.sin(a)]);
      for (let x = S; x >= 0; x -= 4) p.push([x, R]);
      for (let a = Math.PI / 2; a <= 1.5 * Math.PI; a += 0.1)
        p.push([R * Math.cos(a), R * Math.sin(a)]);
    }
    const { area, count } = total([p]);
    const infield = 2 * R * S + Math.PI * R * R;
    expect(count).toBe(1);
    expect(Math.abs(area - infield) / infield).toBeLessThan(0.03);
  });
  it('finds the same loop under hours of shimmer from a watch left running at home', () => {
    // A 1.5 x 1 km loop, then four hours of the position wandering around the front door.
    const r = rng(42);
    const noise = () => {
      let sum = 0;
      for (let i = 0; i < 6; i++) sum += r();
      return (sum - 3) * Math.SQRT2;
    };
    const loop = densify(rect(1500, 1000), 3);
    const pts = loop.slice();
    let x = 0;
    let y = 0;
    for (let i = 0; i < 4 * 3600; i++) {
      x = x * 0.99 + noise() * 1.5;
      y = y * 0.99 + noise() * 1.5;
      pts.push([x, y]);
    }
    const rules = { ...DEFAULT_LOOP_PARAMS };
    const clean = total([loop], rules);
    const piled = total([pts], rules);
    expect(piled.count).toBe(1);
    // The wander adds its own blob at the corner, nothing more.
    expect(piled.area).toBeGreaterThan(clean.area - 50);
    expect(piled.area).toBeLessThan(clean.area * 1.01);
  });

  it('does a bounded amount of work when the wander is wide, however long the watch ran', () => {
    // The same loop, then eight hours of fixes that jump about within some 100 m of the door:
    // nearly every step joins two squares that no step joined before.
    const r = rng(42);
    const noise = () => {
      let sum = 0;
      for (let i = 0; i < 6; i++) sum += r();
      return (sum - 3) * Math.SQRT2;
    };
    const loop = densify(rect(1500, 1000), 3);
    const pts = loop.slice();
    let x = 0;
    let y = 0;
    for (let i = 0; i < 8 * 3600; i++) {
      x = x * 0.99 + noise() * 4.23;
      y = y * 0.99 + noise() * 4.23;
      pts.push([x, y]);
    }
    const rules = { ...DEFAULT_LOOP_PARAMS };
    const clean = total([loop], rules);
    const t0 = performance.now();
    const piled = total([pts], rules);
    // Around a second; it was more than twenty before squares could wear out.
    expect(performance.now() - t0).toBeLessThan(8000);
    expect(piled.count).toBe(1);
    expect(piled.area).toBeGreaterThan(clean.area - 50);
    expect(piled.area).toBeLessThan(clean.area * 1.03);
  }, 60_000);

  it('keeps both ways of an out-and-back and every lap that strays', () => {
    // Thinning only starts above a thousand points. Twenty times out along a street, round a
    // block and back the same way, with 5 m of drift: what is left out lies inside what is kept,
    // so the block comes out as it does from a single round, give or take the drift.
    const round: XY[] = [
      [0, 0],
      [800, 0],
      [800, 300],
      [1100, 300],
      [1100, 0],
      [800, 0],
      [0, 0],
    ];
    const many: XY[] = [];
    for (let i = 0; i < 20; i++) many.push(...round);
    const once = total([densify(round, 3)]);
    const often = total([jitter(densify(many, 3), 5, 31)]);
    expect(often.count).toBe(1);
    expect(often.area).toBeGreaterThan(once.area);
    expect(often.area).toBeLessThan(once.area * 1.1);
  });

  it('is deterministic', () => {
    const segs = [jitter(densify(rect(400, 250)), 5, 99)];
    expect(total(segs).res).toEqual(total(segs).res);
  });
  it('stays fast on a long, noisy track (marathon-length, 1 Hz)', async () => {
    /** A noisy track with `turns` corners: 80 of them come to marathon length. */
    const track = (turns: number): XY[] => {
      const r = rng(3);
      const corners: XY[] = [[0, 0]];
      for (let i = 0; i < turns; i++) {
        const [x, y] = corners[corners.length - 1]!;
        corners.push(i % 2 ? [x, y + (r() - 0.4) * 900] : [x + (r() - 0.4) * 900, y]);
      }
      return jitter(densify(corners, 2), 4, 8);
    };
    expect(track(80).length).toBeGreaterThan(8000);
    // "Fast" on a long track means that it costs what its length costs: the marathon takes
    // about 16 times what a sixteenth of it takes. Comparing every stretch with every other
    // would take 16 x 16 times as much. (Measured as processor time, the two back to back, so
    // that a busy machine does not decide the outcome.)
    const cost = await growth([5, 80], track, (pts) => total([pts]));
    expect(cost.ratio).toBeLessThan(proportional(16));
  }, 120_000);
});
