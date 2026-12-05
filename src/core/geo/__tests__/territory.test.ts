import { describe, expect, it } from 'vitest';
import type { LngLat, MultiPolygon } from '../../types';
import { findLoops } from '../loops';
import { multiPolygonAreaM2, signedRingAreaM2 } from '../measure';
import { TerritoryBuilder, buildTerritory, type TerritoryInput } from '../territory';
import { NYC, SYDNEY, densify, jitter, place, rect, rng } from './helpers';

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
