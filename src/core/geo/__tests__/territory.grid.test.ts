import {
  ClipType,
  Clipper64,
  FillRule,
  PolyTree64,
  type Path64,
  type PolyPath64,
} from 'clipper2-ts';
import { describe, expect, it, vi } from 'vitest';
import type { LngLat, MultiPolygon, Polygon, Ring } from '../../types';
import { findLoops } from '../loops';
import { multiPolygonAreaM2, signedRingAreaM2 } from '../measure';
import { TerritoryBuilder, buildTerritory, type TerritoryInput } from '../territory';
import { NYC, QUITO, SYDNEY, TROMSO, densify, jitter, place, rect, rng, type XY } from './helpers';

// On a busy machine a test here can take many times longer than usual, so the limit on how long
// a test may run is a generous one. A test that hangs still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

const P = { gapM: 25, finishSnapM: 0, minAreaM2: 500 };

function input(id: string, t: number, polygons: MultiPolygon): TerritoryInput {
  return { activityId: id, startTime: t, polygons };
}

/** The loop of a rectangular route drawn in metres around `origin`, optionally with GPS noise. */
function block(
  w: number,
  h: number,
  x0: number,
  y0: number,
  origin: LngLat = NYC,
  noise = 0,
  seed = 1,
): MultiPolygon {
  let shape: XY[] = densify(rect(w, h, x0, y0));
  if (noise) shape = jitter(shape, noise, seed);
  return findLoops([place(shape, origin)], P).polygons;
}

/** A rectangle given directly in degrees, counter-clockwise. */
function degRect(w: number, s: number, e: number, n: number): Ring {
  return [
    [w, s],
    [e, s],
    [e, n],
    [w, n],
    [w, s],
  ];
}

const holes = (mp: MultiPolygon): number => mp.reduce((sum, p) => sum + p.length - 1, 0);
const points = (mp: MultiPolygon): number =>
  mp.reduce((sum, p) => sum + p.reduce((q, r) => q + r.length, 0), 0);

/** The slow, obviously-correct way: one global union of everything, no grid, no sealing. */
function plainUnion(inputs: readonly TerritoryInput[]): MultiPolygon {
  const DEG = 1e7;
  const first = inputs.find((i) => i.polygons.length)!.polygons[0]![0]![0]!;
  const ox = Math.round(first[0] * DEG);
  const oy = Math.round(first[1] * DEG);
  const clipper = new Clipper64();
  for (const inp of inputs) {
    for (const polygon of inp.polygons) {
      polygon.forEach((ring, r) => {
        const path: Path64 = ring
          .slice(0, -1)
          .map((p) => ({ x: Math.round(p[0] * DEG) - ox, y: Math.round(p[1] * DEG) - oy }));
        if (signedRingAreaM2(ring) > 0 !== (r === 0)) path.reverse();
        clipper.addSubject([path]);
      });
    }
  }
  const tree = new PolyTree64();
  clipper.execute(ClipType.Union, FillRule.NonZero, tree);
  const out: MultiPolygon = [];
  const ringOf = (path: Path64): Ring => {
    const ring: Ring = path.map((pt): LngLat => [(pt.x + ox) / DEG, (pt.y + oy) / DEG]);
    ring.push([ring[0]![0], ring[0]![1]]);
    return ring;
  };
  const visit = (node: PolyPath64) => {
    if (!node.poly) return;
    const polygon: Polygon = [ringOf(node.poly)];
    for (let i = 0; i < node.count; i++) {
      const hole = node.child(i);
      if (hole.poly) polygon.push(ringOf(hole.poly));
      for (let k = 0; k < hole.count; k++) visit(hole.child(k));
    }
    out.push(polygon);
  };
  for (let i = 0; i < tree.count; i++) visit(tree.child(i));
  return out;
}

describe('territory grid', () => {
  // Regression: when one tile completes a block of four, the block is folded into its parent. The
  // rest of the loop used to be stored again underneath the full parent and counted twice.
  describe('counts ground once when a block of tiles fills up', () => {
    const box = (w: number, s: number, e: number, n: number): MultiPolygon => [
      [
        [
          [w, s],
          [e, s],
          [e, n],
          [w, n],
          [w, s],
        ],
      ],
    ];
    // Two overlapping loops of about 2.2 x 3.3 km: together they cover whole tiles (0.01 degrees).
    const one = input('one', 1, box(0.005, 9.995, 0.025, 10.025));
    const two = input('two', 2, box(-0.005, 9.995, 0.015, 10.025));
    const inside = input('inside', 3, box(0.011, 10.001, 0.014, 10.004));
    const truth = multiPolygonAreaM2(box(-0.005, 9.995, 0.025, 10.025));

    for (const gapM of [0, 25]) {
      it(`with seams ${gapM ? 'sealed' : 'left alone'}`, () => {
        const builder = new TerritoryBuilder(gapM);
        const first = builder.add(one);
        const second = builder.add(two);
        const t = builder.snapshot();
        expect(multiPolygonAreaM2(t.polygons) / truth).toBeCloseTo(1, 5);
        expect(t.areaM2 / truth).toBeCloseTo(1, 5);
        expect((first.gainedM2 + second.gainedM2) / truth).toBeCloseTo(1, 5);
        expect(second.gainedM2 / (truth - first.loopAreaM2)).toBeCloseTo(1, 4);

        // The number must not change when the app is reopened and carries on from storage.
        const stored = JSON.parse(JSON.stringify(t)) as typeof t;
        const resumed = TerritoryBuilder.resume(stored, two, gapM);
        expect(resumed.add(inside).gainedM2).toBe(0);
        expect(resumed.snapshot().areaM2 / truth).toBeCloseTo(1, 5);
        expect(builder.add(inside).gainedM2).toBe(0);
        expect(builder.snapshot().areaM2 / truth).toBeCloseTo(1, 5);
      });
    }

    it('in a long history around one home', () => {
      const r = rng(11);
      const builder = new TerritoryBuilder(25);
      for (let i = 0; i < 120; i++) {
        const w = 0.006 + r() * 0.03;
        const h = 0.006 + r() * 0.03;
        const x = -0.03 + r() * 0.04;
        const y = 51.47 + r() * 0.04;
        builder.add(input(`r${i}`, i, box(x, y, x + w, y + h)));
        if (i % 10 === 9) {
          const t = builder.snapshot();
          expect(t.areaM2 / multiPolygonAreaM2(t.polygons)).toBeCloseTo(1, 5);
        }
      }
      const t = builder.snapshot();
      const gained = t.contributions.reduce((sum, c) => sum + c.gainedM2, 0);
      expect(gained / t.areaM2).toBeCloseTo(1, 4);
    });
  });

  it('matches a plain union for loops spread over many tiles', () => {
    for (const origin of [NYC, SYDNEY, TROMSO, QUITO, [0.0003, 0.0002] as LngLat]) {
      const r = rng(origin[0] > 0 ? 11 : 12);
      const inputs: TerritoryInput[] = [];
      for (let i = 0; i < 50; i++) {
        // 0.3 to 3 km across, scattered over 8 km: every loop crosses tile borders.
        inputs.push(
          input(
            `r${i}`,
            i,
            block(
              300 + r() * 2700,
              300 + r() * 2700,
              (r() - 0.5) * 8000,
              (r() - 0.5) * 8000,
              origin,
            ),
          ),
        );
      }
      const t = buildTerritory(inputs);
      const plain = plainUnion(inputs);
      expect(t.areaM2 / multiPolygonAreaM2(plain)).toBeCloseTo(1, 7);
      expect(t.areaM2 / multiPolygonAreaM2(t.polygons)).toBeCloseTo(1, 7);
      expect(t.regionCount).toBe(plain.length);
      expect(holes(t.polygons)).toBe(holes(plain));
      // Stitching leaves no extra points behind along the tile borders.
      expect(points(t.polygons)).toBeLessThanOrEqual(points(plain) * 1.02 + 8);
      const gained = t.contributions.reduce((s, c) => s + c.gainedM2, 0);
      expect(gained / t.areaM2).toBeCloseTo(1, 6);
    }
  });

  it('matches a plain union for noisy loops with holes, step by step', () => {
    const r = rng(77);
    const inputs: TerritoryInput[] = [];
    for (let i = 0; i < 40; i++) {
      inputs.push(
        input(
          `r${i}`,
          i,
          block(
            200 + r() * 900,
            200 + r() * 900,
            (r() - 0.5) * 3000,
            (r() - 0.5) * 3000,
            NYC,
            4,
            i + 1,
          ),
        ),
      );
    }
    const builder = new TerritoryBuilder();
    for (let i = 0; i < inputs.length; i++) {
      const c = builder.add(inputs[i]!);
      const plain = multiPolygonAreaM2(plainUnion(inputs.slice(0, i + 1)));
      // Cutting an edge at a tile border changes how its (spherical) area is summed by a hair.
      expect(c.totalAfterM2 / plain).toBeCloseTo(1, 6);
    }
    const snap = builder.snapshot();
    const plain = plainUnion(inputs);
    expect(snap.regionCount).toBe(plain.length);
    expect(holes(snap.polygons)).toBe(holes(plain));
  });

  it('stores a loop that covers thousands of tiles as a handful of blocks', () => {
    // Exactly 64 x 64 tiles, on the grid: one block.
    const aligned = new TerritoryBuilder();
    const a = aligned.add(input('a', 1, [[degRect(10.24, 50.56, 10.88, 51.2)]]));
    expect(aligned.blockCount).toBe(1);
    const snapA = aligned.snapshot();
    expect(snapA.polygons).toHaveLength(1);
    expect(snapA.polygons[0]![0]).toHaveLength(5);
    expect(a.gainedM2 / multiPolygonAreaM2([[degRect(10.24, 50.56, 10.88, 51.2)]])).toBeCloseTo(
      1,
      9,
    );

    // About 3 degrees across and off the grid: 90 000 tiles' worth of ground.
    const big = new TerritoryBuilder(25);
    const ring = degRect(-3.4567, 40.1234, -0.4321, 43.2109);
    const b = big.add(input('b', 1, [[ring]]));
    expect(big.blockCount).toBeLessThan(6000);
    expect(b.gainedM2 / multiPolygonAreaM2([[ring]])).toBeCloseTo(1, 9);
    const snapB = big.snapshot();
    expect(snapB.polygons).toHaveLength(1);
    expect(snapB.polygons[0]).toHaveLength(1);
    expect(snapB.polygons[0]![0]!.length).toBeLessThanOrEqual(9);
    expect(snapB.areaM2 / multiPolygonAreaM2(snapB.polygons)).toBeCloseTo(1, 9);

    // A run inside it adds nothing; one across its edge adds only the part outside.
    const inside = big.add(input('c', 2, block(500, 400, 0, 0, [-2, 41.5])));
    expect(inside.gainedM2).toBe(0);
    const across = big.add(input('d', 3, block(1000, 400, -500, 0, [-0.4321, 41.5])));
    expect(across.gainedM2).toBeGreaterThan(190_000);
    expect(across.gainedM2).toBeLessThan(210_000);
    expect(big.snapshot().regionCount).toBe(1);
  });

  it('keeps a hole inside a large filled area, and lets a later loop fill it', () => {
    const outer = degRect(5.001, 45.001, 5.3, 45.3);
    const hole = degRect(5.1005, 45.1005, 5.1105, 45.1085).reverse() as Ring;
    const builder = new TerritoryBuilder(25);
    const first = builder.add(input('a', 1, [[outer, hole]]));
    const holeArea = multiPolygonAreaM2([[degRect(5.1005, 45.1005, 5.1105, 45.1085)]]);
    // Exactly the ring, plus the four inside corners of the hole rounded off by the sealing.
    const corners = first.gainedM2 - (multiPolygonAreaM2([[outer]]) - holeArea);
    expect(corners).toBeGreaterThan(0);
    expect(corners).toBeLessThan(4 * 34);
    const snap = builder.snapshot();
    expect(snap.regionCount).toBe(1);
    expect(snap.polygons[0]).toHaveLength(2);
    expect(signedRingAreaM2(snap.polygons[0]![1]!)).toBeLessThan(0);

    const second = builder.add(input('b', 2, [[degRect(5.09, 45.09, 5.12, 45.12)]]));
    expect(second.gainedM2 + corners).toBeCloseTo(holeArea, 1);
    const filled = builder.snapshot();
    expect(filled.polygons[0]).toHaveLength(1);
    expect(filled.areaM2 / multiPolygonAreaM2([[outer]])).toBeCloseTo(1, 8);
  });

  it('handles the equator, the prime meridian and far-apart places together', () => {
    const inputs = [
      input('zero', 1, block(2500, 2500, -1250, -1250, [0, 0])),
      input('nyc', 2, block(400, 300, 0, 0, NYC)),
      input('sydney', 3, block(400, 300, 0, 0, SYDNEY)),
      input('tromso', 4, block(400, 300, 0, 0, TROMSO)),
      input('south-west', 5, block(400, 300, 0, 0, [-70.65, -33.45])),
    ];
    const t = buildTerritory(inputs, undefined, 25);
    expect(t.regionCount).toBe(5);
    expect(t.contributions[0]!.gainedM2).toBeCloseTo(2500 * 2500, -4);
    for (const c of t.contributions.slice(1)) expect(c.gainedM2).toBeCloseTo(120_000, -4);
    expect(t.areaM2 / multiPolygonAreaM2(t.polygons)).toBeCloseTo(1, 7);
    expect(t.bbox![0]).toBeLessThan(-73);
    expect(t.bbox![2]).toBeGreaterThan(151);
  });

  it('gives the same polygons every time for the same input', () => {
    const r = rng(5);
    const inputs: TerritoryInput[] = [];
    for (let i = 0; i < 25; i++) {
      inputs.push(
        input(
          `r${i}`,
          i,
          block(
            200 + r() * 800,
            200 + r() * 800,
            (r() - 0.5) * 3000,
            (r() - 0.5) * 3000,
            NYC,
            3,
            i,
          ),
        ),
      );
    }
    expect(buildTerritory(inputs, undefined, 25)).toEqual(
      buildTerritory(inputs.slice().reverse(), undefined, 25),
    );
  });

  it('resumes a sealed territory and carries on exactly as a from-scratch build would', () => {
    const r = rng(21);
    const inputs: TerritoryInput[] = [];
    for (let i = 0; i < 36; i++) {
      // A street grid of 150 m blocks, so loops share streets.
      const x = Math.floor(r() * 8) * 150;
      const y = Math.floor(r() * 8) * 150;
      const w = (1 + Math.floor(r() * 4)) * 150;
      const h = (1 + Math.floor(r() * 4)) * 150;
      inputs.push(input(`r${String(i).padStart(2, '0')}`, i, block(w, h, x, y, NYC, 3, i + 1)));
    }
    const full = buildTerritory(inputs, undefined, 25);
    const first = buildTerritory(inputs.slice(0, 24), undefined, 25);
    const resumed = TerritoryBuilder.resume(first, { activityId: 'r23', startTime: 23 }, 25);
    for (const inp of inputs.slice(24)) resumed.add(inp);
    const snap = resumed.snapshot();
    expect(snap.areaM2 / full.areaM2).toBeCloseTo(1, 5);
    expect(snap.regionCount).toBe(full.regionCount);
    expect(holes(snap.polygons)).toBe(holes(full.polygons));
    expect(snap.contributions).toHaveLength(36);
    for (let i = 24; i < 36; i++) {
      expect(snap.contributions[i]!.gainedM2).toBeCloseTo(full.contributions[i]!.gainedM2, -1);
    }
  });
});

describe('territory seams', () => {
  it('fuses two loops that share a street', () => {
    // Two blocks either side of the same street, each run with its own GPS wobble.
    const inputs = [
      input('a', 1, block(200, 150, 0, 0, NYC, 3, 1)),
      input('b', 2, block(200, 150, 200, 0, NYC, 3, 2)),
    ];
    const plain = buildTerritory(inputs);
    const sealed = buildTerritory(inputs, undefined, 25);
    expect(sealed.regionCount).toBe(1);
    expect(holes(sealed.polygons)).toBe(0);
    expect(sealed.areaM2).toBeGreaterThanOrEqual(plain.areaM2);
    // Only the hairline strips along the shared street were added.
    expect(sealed.areaM2 - plain.areaM2).toBeLessThan(150 * 8);
    expect(sealed.areaM2 / multiPolygonAreaM2(sealed.polygons)).toBeCloseTo(1, 7);
  });

  it('joins loops run on opposite pavements, claiming the street between', () => {
    const inputs = [input('a', 1, block(200, 150, 0, 0)), input('b', 2, block(200, 150, 215, 0))];
    const plain = buildTerritory(inputs);
    expect(plain.regionCount).toBe(2);
    const sealed = buildTerritory(inputs, undefined, 25);
    expect(sealed.regionCount).toBe(1);
    const street = sealed.areaM2 - plain.areaM2;
    // 15 m x 150 m, less the rounded-in mouths at each end.
    expect(street).toBeGreaterThan(1900);
    expect(street).toBeLessThanOrEqual(2250);
    // The second run is credited with its loop plus the street it joined up.
    expect(sealed.contributions[1]!.gainedM2).toBeGreaterThan(
      sealed.contributions[1]!.loopAreaM2 + 1900,
    );
  });

  it('leaves a gap wider than the tolerance alone', () => {
    const inputs = [input('a', 1, block(200, 150, 0, 0)), input('b', 2, block(200, 150, 240, 0))];
    const plain = buildTerritory(inputs);
    const sealed = buildTerritory(inputs, undefined, 25);
    expect(sealed.regionCount).toBe(2);
    expect(sealed.areaM2).toBeCloseTo(plain.areaM2, 3);
    // And a wider tolerance does close it.
    expect(buildTerritory(inputs, undefined, 50).regionCount).toBe(1);
  });

  it('does not touch the outline of a lone loop, clean or wobbly', () => {
    for (const noise of [0, 4]) {
      const inputs = [input('a', 1, block(400, 300, 0, 0, SYDNEY, noise, 3))];
      const plain = buildTerritory(inputs);
      const sealed = buildTerritory(inputs, undefined, 25);
      expect(sealed.areaM2).toBeCloseTo(plain.areaM2, 3);
      expect(points(sealed.polygons)).toBe(points(plain.polygons));
    }
  });

  it('rounds an inside corner by no more than a small fillet', () => {
    const inputs = [input('a', 1, block(400, 150, 0, 0)), input('b', 2, block(150, 400, 0, 0))];
    const plain = buildTerritory(inputs);
    const sealed = buildTerritory(inputs, undefined, 25);
    expect(sealed.regionCount).toBe(1);
    const fillet = sealed.areaM2 - plain.areaM2;
    expect(fillet).toBeGreaterThanOrEqual(0);
    // r^2 (1 - pi / 4) for r = 12.5 m is 33.5 m².
    expect(fillet).toBeLessThan(40);
  });

  it('seals a seam that runs along a tile border', () => {
    // Tile borders sit on multiples of 0.01 degrees: put the shared street exactly on one.
    const origin: LngLat = [-73.97, 40.78];
    const inputs = [
      input('west', 1, block(300, 400, -305, -200, origin, 2, 5)),
      input('east', 2, block(300, 400, 5, -200, origin, 2, 6)),
      input('north', 3, block(700, 300, -350, 205, origin, 2, 7)),
    ];
    const sealed = buildTerritory(inputs, undefined, 25);
    expect(sealed.regionCount).toBe(1);
    expect(holes(sealed.polygons)).toBe(0);
    expect(sealed.areaM2 / multiPolygonAreaM2(sealed.polygons)).toBeCloseTo(1, 7);
  });

  it('only ever adds a little to a plain union, and clears out the slivers', () => {
    const r = rng(3);
    const inputs: TerritoryInput[] = [];
    for (let i = 0; i < 80; i++) {
      const x = Math.floor(r() * 12) * 150;
      const y = Math.floor(r() * 12) * 150;
      const w = (1 + Math.floor(r() * 4)) * 150;
      const h = (1 + Math.floor(r() * 4)) * 150;
      inputs.push(input(`r${i}`, i, block(w, h, x, y, NYC, 6, i + 1)));
    }
    const plain = buildTerritory(inputs);
    const sealed = buildTerritory(inputs, undefined, 25);
    expect(holes(plain.polygons)).toBeGreaterThan(10);
    expect(holes(sealed.polygons)).toBeLessThanOrEqual(holes(plain.polygons) / 4);
    expect(sealed.areaM2).toBeGreaterThanOrEqual(plain.areaM2);
    expect(sealed.areaM2 / plain.areaM2).toBeLessThan(1.02);
    expect(points(sealed.polygons)).toBeLessThan(points(plain.polygons) * 1.1);
    const gained = sealed.contributions.reduce((s, c) => s + c.gainedM2, 0);
    expect(gained / sealed.areaM2).toBeCloseTo(1, 5);
    for (let i = 0; i < sealed.contributions.length; i++) {
      const c = sealed.contributions[i]!;
      expect(c.gainedM2).toBeGreaterThanOrEqual(0);
      // Every run still holds at least what a plain union would have given it in total.
      expect(c.totalAfterM2).toBeGreaterThanOrEqual(plain.contributions[i]!.totalAfterM2 - 1);
    }
  });

  it('merges a continent-sized loop without sealing and without choking', () => {
    const ring = degRect(-9.3, 36.1, 3.2, 43.7);
    const builder = new TerritoryBuilder(25);
    const c = builder.add(input('iberia', 1, [[ring]]));
    builder.add(input('run', 2, block(400, 300, 0, 0, [-3.7, 40.4])));
    const snap = builder.snapshot();
    expect(c.gainedM2 / multiPolygonAreaM2([[ring]])).toBeCloseTo(1, 9);
    expect(snap.regionCount).toBe(1);
    // "Without choking" is a matter of how much is built, not of how long this machine took: a
    // loop the size of Spain is kept in coarse blocks, some thousands of them. At the size of
    // block that sealing works with it would be hundreds of millions.
    expect(builder.blockCount).toBeLessThan(20_000);
  }, 120_000);
});
