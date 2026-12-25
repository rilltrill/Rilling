import { describe, expect, it, vi } from 'vitest';
import type { LngLat, MultiPolygon } from '../../types';
import { findLoops } from '../loops';
import { multiPolygonAreaM2, signedRingAreaM2 } from '../measure';
import { TerritoryBuilder, buildTerritory, type TerritoryInput } from '../territory';
import { NYC, SYDNEY, densify, jitter, place, rect, rng } from './helpers';

// On a busy machine a test here can take many times longer than usual, so the limit on how long
// a test may run is a generous one. A test that hangs still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

const P = { gapM: 30, finishSnapM: 0, minAreaM2: 500 };

function block(w: number, h: number, x0: number, y0: number, origin: LngLat = NYC): MultiPolygon {
  return findLoops([place(densify(rect(w, h, x0, y0)), origin)], P).polygons;
}

function input(id: string, t: number, polygons: MultiPolygon): TerritoryInput {
  return { activityId: id, startTime: t, polygons };
}

describe('buildTerritory', () => {
  it('is empty with no input', () => {
    const t = buildTerritory([]);
    expect(t.areaM2).toBe(0);
    expect(t.polygons).toEqual([]);
    expect(t.bbox).toBeNull();
  });

  it('credits the first run with all of its loop', () => {
    const t = buildTerritory([input('a', 1, block(200, 100, 0, 0))]);
    expect(t.areaM2).toBeCloseTo(20000, -3);
    expect(t.contributions[0]!.gainedM2).toBeCloseTo(t.areaM2, 3);
    expect(t.regionCount).toBe(1);
    expect(t.loopCount).toBe(1);
  });

  it('credits a repeat of the same loop with nothing', () => {
    const b = block(200, 100, 0, 0);
    const t = buildTerritory([input('a', 1, b), input('b', 2, b)]);
    expect(t.contributions.map((c) => c.activityId)).toEqual(['a', 'b']);
    expect(t.contributions[1]!.gainedM2).toBe(0);
    expect(t.contributions[1]!.loopAreaM2).toBeCloseTo(20000, -3);
    expect(t.areaM2).toBeCloseTo(20000, -3);
    expect(t.loopCount).toBe(2);
  });

  it('credits only the new part of an overlapping loop', () => {
    const t = buildTerritory([
      input('a', 1, block(200, 100, 0, 0)),
      input('b', 2, block(200, 100, 100, 0)),
    ]);
    expect(t.contributions[1]!.gainedM2).toBeCloseTo(10000, -3);
    expect(t.areaM2).toBeCloseTo(30000, -3);
    expect(t.regionCount).toBe(1);
  });

  it('orders by start time regardless of input order, breaking ties by id', () => {
    const big = block(400, 400, 0, 0);
    const small = block(100, 100, 100, 100);
    const t = buildTerritory([input('late', 20, small), input('early', 10, big)]);
    expect(t.contributions.map((c) => c.activityId)).toEqual(['early', 'late']);
    expect(t.contributions[1]!.gainedM2).toBe(0);
    const tie = buildTerritory([input('b', 5, small), input('a', 5, big)]);
    expect(tie.contributions.map((c) => c.activityId)).toEqual(['a', 'b']);
  });

  it('keeps separate regions separate and counts them', () => {
    const t = buildTerritory([
      input('a', 1, block(200, 100, 0, 0)),
      input('b', 2, block(200, 100, 5000, 0)),
    ]);
    expect(t.regionCount).toBe(2);
    expect(t.areaM2).toBeCloseTo(40000, -3);
  });

  it('includes activities without loops with zero gain', () => {
    const t = buildTerritory([input('a', 1, []), input('b', 2, block(200, 100, 0, 0))]);
    expect(t.contributions.length).toBe(2);
    expect(t.contributions[0]).toMatchObject({ gainedM2: 0, loopCount: 0, loopAreaM2: 0 });
  });

  it('preserves a hole ringed by loops from different runs', () => {
    // Eight blocks around an untouched centre block.
    const inputs: TerritoryInput[] = [];
    let n = 0;
    for (let ix = 0; ix < 3; ix++) {
      for (let iy = 0; iy < 3; iy++) {
        if (ix === 1 && iy === 1) continue;
        inputs.push(input(`r${n}`, n++, block(110, 110, ix * 100, iy * 100)));
      }
    }
    const t = buildTerritory(inputs);
    expect(t.regionCount).toBe(1);
    expect(t.polygons[0]!.length).toBe(2);
    expect(signedRingAreaM2(t.polygons[0]![0]!)).toBeGreaterThan(0);
    expect(signedRingAreaM2(t.polygons[0]![1]!)).toBeLessThan(0);
    expect(t.areaM2).toBeCloseTo(multiPolygonAreaM2(t.polygons), 0);
    // 310 × 310 outer minus the 90 × 90 centre that no single run enclosed.
    expect(t.areaM2).toBeCloseTo(310 * 310 - 90 * 90, -3);
  });

  it('reports an area equal to the area of its polygons', () => {
    const r = rng(4);
    const inputs: TerritoryInput[] = [];
    for (let i = 0; i < 40; i++) {
      inputs.push(
        input(`r${i}`, i, block(100 + r() * 400, 100 + r() * 300, r() * 1500, r() * 1500, SYDNEY)),
      );
    }
    const t = buildTerritory(inputs);
    expect(t.areaM2 / multiPolygonAreaM2(t.polygons)).toBeCloseTo(1, 6);
    const gained = t.contributions.reduce((s, c) => s + c.gainedM2, 0);
    expect(gained / t.areaM2).toBeCloseTo(1, 4);
    for (const c of t.contributions) {
      expect(c.gainedM2).toBeGreaterThanOrEqual(0);
      expect(c.gainedM2).toBeLessThanOrEqual(c.loopAreaM2 * 1.0001 + 1);
    }
    for (let i = 1; i < t.contributions.length; i++) {
      expect(t.contributions[i]!.totalAfterM2).toBeGreaterThanOrEqual(
        t.contributions[i - 1]!.totalAfterM2,
      );
    }
  });

  it('reports progress', () => {
    const b = block(200, 100, 0, 0);
    const calls: [number, number][] = [];
    buildTerritory(
      Array.from({ length: 60 }, (_, i) => input(`r${i}`, i, b)),
      (d, n) => calls.push([d, n]),
    );
    expect(calls[calls.length - 1]).toEqual([60, 60]);
    expect(calls.length).toBeGreaterThan(1);
  });
});

describe('TerritoryBuilder', () => {
  it('only allows appending in chronological order', () => {
    const b = new TerritoryBuilder();
    b.add(input('a', 10, block(200, 100, 0, 0)));
    expect(b.canAppend(input('b', 11, []))).toBe(true);
    expect(b.canAppend(input('b', 10, []))).toBe(true);
    expect(b.canAppend(input('0', 10, []))).toBe(false);
    expect(b.canAppend(input('z', 9, []))).toBe(false);
  });

  it('resumes from a snapshot and matches a from-scratch build', () => {
    const r = rng(9);
    const inputs: TerritoryInput[] = [];
    for (let i = 0; i < 30; i++) {
      const shape = jitter(
        densify(rect(150 + r() * 300, 120 + r() * 300, r() * 900, r() * 900)),
        3,
        i,
      );
      inputs.push(
        input(`r${String(i).padStart(2, '0')}`, i, findLoops([place(shape, NYC)], P).polygons),
      );
    }
    const full = buildTerritory(inputs);
    const first = buildTerritory(inputs.slice(0, 20));
    const resumed = TerritoryBuilder.resume(first, { activityId: 'r19', startTime: 19 });
    for (const inp of inputs.slice(20)) {
      expect(resumed.canAppend(inp)).toBe(true);
      resumed.add(inp);
    }
    const snap = resumed.snapshot();
    expect(snap.areaM2 / full.areaM2).toBeCloseTo(1, 5);
    expect(snap.contributions.length).toBe(30);
    expect(snap.loopCount).toBe(full.loopCount);
    expect(snap.regionCount).toBe(full.regionCount);
    for (let i = 0; i < 30; i++) {
      expect(snap.contributions[i]!.gainedM2).toBeCloseTo(full.contributions[i]!.gainedM2, -1);
    }
  });

  describe('checkpoints', () => {
    const scattered = (count: number, seed: number, gapM = 25): TerritoryInput[] => {
      const r = rng(seed);
      const inputs: TerritoryInput[] = [];
      for (let i = 0; i < count; i++) {
        const shape = jitter(
          densify(rect(150 + r() * 300, 120 + r() * 300, r() * 1200, r() * 1200)),
          3,
          i,
        );
        const loops = findLoops([place(shape, NYC)], { ...P, gapM }).polygons;
        inputs.push(input(`r${String(i).padStart(3, '0')}`, i, loops));
      }
      return inputs;
    };

    it('carries on from a checkpoint exactly as the original would have', () => {
      const inputs = scattered(40, 77);
      const original = new TerritoryBuilder(25);
      for (const inp of inputs.slice(0, 25)) original.add(inp);
      const checkpoint = original.checkpoint();
      expect(checkpoint.size).toBe(25);
      for (const inp of inputs.slice(25)) original.add(inp);

      const restored = TerritoryBuilder.restore(checkpoint);
      expect(restored.size).toBe(25);
      expect(restored.canAppend(inputs[25]!)).toBe(true);
      expect(restored.canAppend(inputs[10]!)).toBe(false);
      for (const inp of inputs.slice(25)) restored.add(inp);
      // The very same result, block for block: not merely the same area.
      expect(restored.snapshot()).toEqual(original.snapshot());
      expect(restored.snapshot()).toEqual(buildTerritory(inputs, undefined, 25));
    });

    it('is not changed by what the builder does afterwards, nor by what is built from it', () => {
      const inputs = scattered(30, 5);
      const builder = new TerritoryBuilder(25);
      for (const inp of inputs.slice(0, 12)) builder.add(inp);
      const checkpoint = builder.checkpoint();
      const then = TerritoryBuilder.restore(checkpoint).snapshot();
      // The builder moves on over the same ground (merging into blocks the checkpoint shares).
      for (const inp of inputs.slice(12)) builder.add(inp);
      const branch = TerritoryBuilder.restore(checkpoint);
      for (const inp of inputs.slice(20)) branch.add(inp);
      expect(TerritoryBuilder.restore(checkpoint).snapshot()).toEqual(then);
      expect(then).toEqual(buildTerritory(inputs.slice(0, 12), undefined, 25));
      // And taking a run out in the middle is replaying from the checkpoint before it.
      const without = TerritoryBuilder.restore(checkpoint);
      const rest = inputs.slice(13);
      for (const inp of rest) without.add(inp);
      expect(without.snapshot()).toEqual(
        buildTerritory([...inputs.slice(0, 12), ...rest], undefined, 25),
      );
    });

    it('works from an empty builder and keeps the sealing distance', () => {
      const empty = new TerritoryBuilder(40).checkpoint();
      expect(empty.size).toBe(0);
      const a = block(200, 200, 0, 0);
      const b = block(200, 200, 230, 0); // 30 m of street between them: sealed at 40, not at 0
      const sealed = TerritoryBuilder.restore(empty);
      sealed.add(input('a', 1, a));
      sealed.add(input('b', 2, b));
      const plain = new TerritoryBuilder(0);
      plain.add(input('a', 1, a));
      plain.add(input('b', 2, b));
      expect(sealed.snapshot().regionCount).toBe(1);
      expect(plain.snapshot().regionCount).toBe(2);
      expect(sealed.snapshot().areaM2).toBeGreaterThan(plain.snapshot().areaM2 + 4000);
    });
  });

  it('gives the same total whatever the order of equal-time inputs', () => {
    const a = block(300, 200, 0, 0);
    const b = block(300, 200, 150, 100);
    const c = block(100, 500, 50, -100);
    const t1 = buildTerritory([input('a', 1, a), input('b', 2, b), input('c', 3, c)]);
    const t2 = buildTerritory([input('a', 3, a), input('b', 2, b), input('c', 1, c)]);
    expect(t1.areaM2 / t2.areaM2).toBeCloseTo(1, 6);
  });
});

describe('territory at the 180° meridian', () => {
  // Taveuni, where streets do cross the line. A loop that lies across it is written with
  // longitudes that run on past 180; a loop wholly east of it is written from -180 up.
  const LINE: LngLat = [180, -16.8];
  const wrap = (p: LngLat): LngLat => [p[0] > 180 ? p[0] - 360 : p[0], p[1]];
  const at = (w: number, h: number, x0: number, y0: number): MultiPolygon =>
    findLoops([place(densify(rect(w, h, x0, y0)), LINE).map(wrap)], P).polygons;

  it('holds ground beyond the line once, however the loops over it are written', () => {
    const across = at(500, 300, -300, 0); // from 300 m west of the line to 200 m east of it
    const east = at(300, 300, 50, 100); // wholly east of it, overlapping the first
    expect(Math.max(...across[0]![0]!.map((p) => p[0]))).toBeGreaterThan(180);
    expect(Math.max(...east[0]![0]!.map((p) => p[0]))).toBeLessThan(-179);

    const t = buildTerritory([input('a', 1, across), input('b', 2, east)]);
    // 500 x 300, plus the part of the second block that sticks out: 150 x 300 + 150 x 100.
    expect(t.areaM2 / 210000).toBeCloseTo(1, 1);
    expect(t.contributions[1]!.gainedM2 / 60000).toBeCloseTo(1, 1);
    // The other way round, the first run holds the overlap and the second gains the rest.
    const reversed = buildTerritory([input('b', 1, east), input('a', 2, across)]);
    expect(reversed.areaM2 / t.areaM2).toBeCloseTo(1, 4);
    expect(reversed.contributions[1]!.gainedM2 / 120000).toBeCloseTo(1, 1);
  });

  it('counts a block on the line once when the recordings wander either side of it', () => {
    // The same block, whose western street lies within a metre or two of the line, run on eight
    // days. On some of them the recording strays just west of the line.
    const days = [1.5, -1, 2, 0.5, -2, 1, -0.5, 3].map((x0, i) =>
      input(`day${i}`, i, at(300, 260, x0, 0)),
    );
    const spellings = new Set(days.map((d) => Math.sign(d.polygons[0]![0]![0]![0])));
    expect(spellings.size).toBe(2);
    const t = buildTerritory(days);
    expect(t.areaM2).toBeGreaterThan(78000);
    expect(t.areaM2).toBeLessThan(80500);
    for (const c of t.contributions.slice(1)) expect(c.gainedM2).toBeLessThan(900);
  });

  it('gives a block across the line back in one piece, and frames the ground rather than the globe', () => {
    const t = buildTerritory([input('a', 1, at(500, 300, -300, 0))]);
    expect(t.areaM2 / 150000).toBeCloseTo(1, 1);
    // One block, one shape, written on past 180 as the loop over it is: cut in two at the line,
    // it would be drawn with an outline down its middle and counted as two patches.
    expect(t.regionCount).toBe(1);
    expect(t.polygons.length).toBe(1);
    const outline = t.polygons[0]![0]!;
    const lngs = outline.map((p) => p[0]);
    expect(Math.min(...lngs)).toBeGreaterThan(179.99);
    expect(Math.max(...lngs)).toBeGreaterThan(180.001);
    expect(Math.max(...lngs)).toBeLessThan(180.01);
    for (let i = 1; i < outline.length; i++) {
      expect(outline[i - 1]![0] === 180 && outline[i]![0] === 180, 'an edge on the line').toBe(
        false,
      );
    }
    expect(multiPolygonAreaM2(t.polygons) / t.areaM2).toBeCloseTo(1, 3);
    // The box runs across the line: 500 m wide, not 360 degrees.
    const [west, , east] = t.bbox!;
    expect(west).toBeGreaterThan(179.99);
    expect(east).toBeLessThan(180.01);
    expect(east - west).toBeGreaterThan(0.004);
    // Ground on one side only keeps its ordinary box.
    const oneSide = buildTerritory([input('b', 1, at(300, 300, 50, 100))]);
    expect(oneSide.bbox![0]).toBeGreaterThan(-180);
    expect(oneSide.bbox![2]).toBeLessThan(-179.99);
  });

  it('closes a street on the line as it would anywhere else, whichever side was run first', () => {
    // The same loops a quarter of the way round the world, where no line runs between them.
    const elsewhere = (mp: MultiPolygon): MultiPolygon =>
      mp.map((polygon) =>
        polygon.map((ring) =>
          ring.map(([lng, lat]): LngLat => [(lng < 0 ? lng + 360 : lng) - 90, lat]),
        ),
      );
    const sealed = (list: MultiPolygon[]) =>
      buildTerritory(
        list.map((polygons, i) => input(`run${i}`, i, polygons)),
        undefined,
        25,
      );
    // Two blocks with 12 m of street between them, the street on the line.
    const west = at(300, 300, -306, 0);
    const east = at(300, 300, 6, 0);
    // A block that lies across the line, and one east of it on the far pavement of its east side.
    const across = at(500, 300, -300, 0);
    const beyond = at(300, 300, 208, 0);
    for (const list of [
      [west, east],
      [east, west],
      [beyond, across],
      [across, beyond],
    ]) {
      const here = sealed(list);
      const there = sealed(list.map(elsewhere));
      expect(there.regionCount).toBe(1);
      // The street: 12 m x 300 m in the first pair, 8 m x 300 m in the second.
      expect(here.areaM2).toBeGreaterThan(
        buildTerritory(list.map((p, i) => input(`run${i}`, i, p))).areaM2 + 2000,
      );
      expect(Math.abs(here.areaM2 - there.areaM2)).toBeLessThan(5);
      expect(
        Math.abs(here.contributions[1]!.gainedM2 - there.contributions[1]!.gainedM2),
      ).toBeLessThan(5);
    }
  });

  it('counts the patches there are on the ground', () => {
    // A block across the line, one east of it that overlaps it, and one apart to the west.
    const across = at(500, 300, -300, 0);
    const east = at(300, 300, 50, 100);
    const apart = at(300, 300, -700, -50);
    const t = buildTerritory([input('a', 1, across), input('b', 2, east), input('c', 3, apart)]);
    expect(t.regionCount).toBe(2);
    expect(t.areaM2 / 300000).toBeCloseTo(1, 1);
    expect(multiPolygonAreaM2(t.polygons) / t.areaM2).toBeCloseTo(1, 3);
    // Two blocks that face each other across the line without touching stay two, and are
    // written the same way round, so the box around them is the ground's.
    const facing = buildTerritory([
      input('w', 1, at(300, 300, -350, 0)),
      input('e', 2, at(300, 300, 50, 0)),
    ]);
    expect(facing.regionCount).toBe(2);
    for (const polygon of facing.polygons) {
      for (const [lng] of polygon[0]!) expect(lng).toBeGreaterThan(179.99);
    }
    expect(facing.bbox![2] - facing.bbox![0]).toBeLessThan(0.01);
  });

  it('is the same after it has been stored and resumed', () => {
    const across = at(500, 300, -300, 0);
    const east = at(300, 300, 50, 100);
    const first = buildTerritory([input('a', 1, across)]);
    const resumed = TerritoryBuilder.resume(first, { activityId: 'a', startTime: 1 });
    // What was stored comes back as it was, shape for shape.
    expect(resumed.snapshot().polygons).toEqual(first.polygons);
    resumed.add(input('b', 2, east));
    const whole = buildTerritory([input('a', 1, across), input('b', 2, east)]);
    expect(resumed.snapshot().areaM2 / whole.areaM2).toBeCloseTo(1, 5);
    expect(resumed.snapshot().contributions[1]!.gainedM2 / 60000).toBeCloseTo(1, 1);
    expect(resumed.snapshot().regionCount).toBe(1);
    // A territory stored by an earlier version holds the two halves apart, each ending at the
    // line. Resumed, it is the same ground in one piece.
    const ring = first.polygons[0]![0]!;
    const halves: MultiPolygon = [
      [ring.map((p): LngLat => [Math.min(p[0], 180), p[1]])],
      [ring.map((p): LngLat => [Math.max(p[0], 180) - 360, p[1]])],
    ];
    const old = TerritoryBuilder.resume(
      { ...first, polygons: halves, regionCount: 2 },
      { activityId: 'a', startTime: 1 },
    ).snapshot();
    expect(old.regionCount).toBe(1);
    expect(old.areaM2 / first.areaM2).toBeCloseTo(1, 3);
  });

  it('leaves ground far from the line exactly as it was', () => {
    for (const origin of [NYC, SYDNEY, [179.5, 10], [-179.5, -40]] as LngLat[]) {
      const t = buildTerritory([input('a', 1, block(300, 200, 0, 0, origin))]);
      expect(t.regionCount).toBe(1);
      expect(t.areaM2 / 60000).toBeCloseTo(1, 1);
      expect(t.bbox![2] - t.bbox![0]).toBeLessThan(0.01);
      expect(Math.abs(t.bbox![0] - origin[0])).toBeLessThan(0.01);
    }
  });
});
