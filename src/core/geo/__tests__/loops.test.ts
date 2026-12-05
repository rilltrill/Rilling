import { describe, expect, it } from 'vitest';
import type { LngLat, LoopParams } from '../../types';
import { DEFAULT_LOOP_PARAMS } from '../../types';
import { findLoops } from '../loops';
import { haversineM, signedRingAreaM2 } from '../measure';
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
  type XY,
} from './helpers';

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

describe('findLoops: parameters', () => {
  const block = [densify(rect(60, 60))];
  it('drops loops below the minimum area', () => {
    expect(total(block, { ...P, minAreaM2: 5000 }).area).toBe(0);
    expect(total(block, { ...P, minAreaM2: 500 }).area).toBeGreaterThan(3000);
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
  it('is deterministic', () => {
    const segs = [jitter(densify(rect(400, 250)), 5, 99)];
    expect(total(segs).res).toEqual(total(segs).res);
  });
  it('stays fast on a long, noisy track (marathon-length, 1 Hz)', () => {
    const r = rng(3);
    const corners: XY[] = [[0, 0]];
    for (let i = 0; i < 80; i++) {
      const [x, y] = corners[corners.length - 1]!;
      corners.push(i % 2 ? [x, y + (r() - 0.4) * 900] : [x + (r() - 0.4) * 900, y]);
    }
    const pts = jitter(densify(corners, 2), 4, 8);
    expect(pts.length).toBeGreaterThan(8000);
    const t0 = performance.now();
    total([pts]);
    expect(performance.now() - t0).toBeLessThan(3000);
  });
});
