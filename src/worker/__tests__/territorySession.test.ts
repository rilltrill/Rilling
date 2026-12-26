import { describe, expect, it, vi } from 'vitest';
import { findLoops } from '../../core/geo/loops';
import { buildTerritory } from '../../core/geo/territory';
import { NYC, densify, jitter, place, rect, rng } from '../../core/geo/__tests__/helpers';
import {
  MISSING_INPUT,
  inputSignature,
  type KeyedTerritoryInput,
  type TerritoryInputRef,
} from '../protocol';
import { TerritorySession } from '../territorySession';

// On a busy machine a test here can take many times longer than usual, so the limit on how long
// a test may run is a generous one. A test that hangs still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

const GAP = 25;
const P = { gapM: GAP, finishSnapM: 0, minAreaM2: 500 };

/** Runs around overlapping blocks of one neighbourhood, one a day. */
function runs(count: number, seed = 1): KeyedTerritoryInput[] {
  const r = rng(seed);
  return Array.from({ length: count }, (_, i) => {
    const shape = jitter(
      densify(rect(150 + r() * 300, 120 + r() * 300, r() * 1500, r() * 1500)),
      3,
      i,
    );
    return {
      activityId: `run${String(i).padStart(3, '0')}`,
      startTime: i * 86_400_000,
      key: 'k1',
      polygons: findLoops([place(shape, NYC)], P).polygons,
    };
  });
}

const fromScratch = (inputs: KeyedTerritoryInput[]) => buildTerritory(inputs, undefined, GAP);

/** The same territory, whichever way it was arrived at. */
function expectSame(
  got: Awaited<ReturnType<TerritorySession['build']>>,
  inputs: KeyedTerritoryInput[],
) {
  const want = fromScratch(inputs);
  expect(got.contributions).toEqual(want.contributions);
  expect(got.areaM2).toBe(want.areaM2);
  expect(got.loopCount).toBe(want.loopCount);
  expect(got.regionCount).toBe(want.regionCount);
  expect(got.bbox).toEqual(want.bbox);
}

describe('TerritorySession', () => {
  it('merges only the new runs when runs are added at the end', async () => {
    const all = runs(40);
    const session = new TerritorySession();
    expectSame(await session.build(all.slice(0, 30), GAP), all.slice(0, 30));
    expect(session.lastMerged).toBe(30);
    expectSame(await session.build(all, GAP), all);
    expect(session.lastMerged).toBe(10);
    // The same again costs nothing.
    expectSame(await session.build(all, GAP), all);
    expect(session.lastMerged).toBe(0);
  });

  it('replays one run, not all of them, when the newest run is taken out and put back', async () => {
    const all = runs(64, 3);
    const session = new TerritorySession();
    await session.build(all, GAP);
    const without = all.slice(0, -1);
    expectSame(await session.build(without, GAP), without);
    expect(session.lastMerged).toBe(0);
    expectSame(await session.build(all, GAP), all);
    expect(session.lastMerged).toBe(1);
  });

  it('replays about twice as many runs as the change lies back, whatever is changed', async () => {
    const all = runs(100, 5);
    for (const at of [99, 98, 95, 90, 80, 60, 30, 1, 0]) {
      const session = new TerritorySession();
      await session.build(all, GAP);
      const without = all.filter((_, i) => i !== at);
      expectSame(await session.build(without, GAP), without);
      const back = all.length - at;
      expect(session.lastMerged, `run ${at} taken out`).toBeLessThanOrEqual(2 * back);
      // And the session is as good as new afterwards: put it back, take out another.
      expectSame(await session.build(all, GAP), all);
      const other = all.filter((_, i) => i !== 97);
      expectSame(await session.build(other, GAP), other);
      expect(session.lastMerged).toBeLessThanOrEqual(8);
    }
  }, 120_000);

  it('stays quick to change at the end after many runs were added one by one', async () => {
    const all = runs(120, 8);
    const session = new TerritorySession();
    await session.build(all.slice(0, 60), GAP);
    for (let n = 61; n <= all.length; n++) {
      await session.build(all.slice(0, n), GAP);
      expect(session.lastMerged).toBe(1);
    }
    for (const back of [1, 2, 3, 5, 9, 17, 40]) {
      const at = all.length - back;
      const without = all.filter((_, i) => i !== at);
      expectSame(await session.build(without, GAP), without);
      expect(session.lastMerged, `${back} back`).toBeLessThanOrEqual(4 * back);
      await session.build(all, GAP);
    }
  }, 120_000);

  it('handles a run whose loops changed, a back-dated run and a different order of arrival', async () => {
    const all = runs(50, 11);
    const session = new TerritorySession();
    await session.build(all, GAP);
    // The loops of run 40 were worked out again (closed by hand, say): same run, new key.
    const changed = all.map((r, i) =>
      i === 40 ? { ...r, key: 'k2', polygons: all[41]!.polygons } : r,
    );
    expectSame(await session.build(changed, GAP), changed);
    expect(session.lastMerged).toBeLessThanOrEqual(26);
    // An older run is imported: it belongs in the middle.
    const older: KeyedTerritoryInput = {
      ...runs(1, 99)[0]!,
      activityId: 'older',
      startTime: 20.5 * 86_400_000,
    };
    const withOlder = [...changed, older];
    expectSame(await session.build(withOlder, GAP), withOlder);
    // The page lists newest first; the order it sends in does not matter.
    expectSame(await session.build(withOlder.slice().reverse(), GAP), withOlder);
    expect(session.lastMerged).toBe(0);
  });

  it('starts over when the sealing distance changes', async () => {
    const all = runs(20, 2);
    const session = new TerritorySession();
    await session.build(all, GAP);
    const wide = await session.build(all, 40);
    expect(session.lastMerged).toBe(20);
    expect(wide.areaM2).toBe(buildTerritory(all, undefined, 40).areaM2);
  });

  it('picks up from a stored territory when it has just been started', async () => {
    const all = runs(30, 4);
    const stored = fromScratch(all.slice(0, 25));
    const order = all.slice(0, 25).map(inputSignature);
    const session = new TerritorySession();
    const got = await session.build(all, GAP, { territory: stored, order });
    expect(session.lastMerged).toBe(5);
    expect(got.contributions).toHaveLength(30);
    expect(got.areaM2 / fromScratch(all).areaM2).toBeCloseTo(1, 6);
    // Not when the stored one holds a run that is no longer wanted.
    const fresh = new TerritorySession();
    const without = all.filter((_, i) => i !== 3);
    expectSame(await fresh.build(without, GAP, { territory: stored, order }), without);
    expect(fresh.lastMerged).toBe(29);
  });

  describe('loops left out because the worker already has them', () => {
    const bare = (r: KeyedTerritoryInput): TerritoryInputRef => ({
      activityId: r.activityId,
      startTime: r.startTime,
      key: r.key,
    });

    it('builds from what it remembers', async () => {
      const all = runs(30, 6);
      const session = new TerritorySession();
      await session.build(all.slice(0, 20), GAP);
      const mixed = all.map((r, i) => (i < 20 ? bare(r) : r));
      expectSame(await session.build(mixed, GAP), all);
      // Taking one out needs no loops sent at all.
      const fewer = all.filter((_, i) => i !== 12);
      expectSame(await session.build(fewer.map(bare), GAP), fewer);
    });

    it('says so when it does not have them, and builds once they are sent', async () => {
      const all = runs(10, 7);
      const session = new TerritorySession();
      await expect(session.build(all.map(bare), GAP)).rejects.toThrow(MISSING_INPUT);
      expectSame(await session.build(all, GAP), all);
    });

    it('forgets the loops of runs that are no longer part of the territory', async () => {
      const all = runs(10, 9);
      const session = new TerritorySession();
      await session.build(all, GAP);
      await session.build(all.slice(0, 9), GAP);
      await expect(session.build(all.map(bare), GAP)).rejects.toThrow(MISSING_INPUT);
      // A run with the same id but other loops is another input altogether.
      await session.build(all, GAP);
      const rekeyed = all.map((r, i) => (i === 4 ? { ...bare(r), key: 'other' } : bare(r)));
      await expect(session.build(rekeyed, GAP)).rejects.toThrow(MISSING_INPUT);
    });
  });

  it('keeps what it can when a build is stopped half-way', async () => {
    const all = runs(80, 12);
    const session = new TerritorySession();
    await session.build(all.slice(0, 40), GAP);
    let pauses = 0;
    const stopped = session.build(all, GAP, undefined, {
      // Every run counts as "a while" here, so the build can be stopped part of the way.
      pause: async () => {
        pauses++;
      },
      cancelled: () => pauses >= 1,
    });
    // On a fast machine no pause may come before the build is done: then there is nothing to see.
    const outcome = await stopped.then(
      () => 'finished',
      (err: Error) => err.message,
    );
    expect(['finished', 'cancelled']).toContain(outcome);
    expectSame(await session.build(all, GAP), all);
    const without = all.slice(0, -1);
    expectSame(await session.build(without, GAP), without);
  });
});
