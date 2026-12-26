import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gainRunsText } from '../../app/runsList';
import { loopCacheKey } from '../../core/keys';
import { multiPolygonAreaM2 } from '../../core/geo/measure';
import type { Activity, MultiPolygon, ParsedActivity } from '../../core/types';

// On a busy machine a test here can take many times longer than usual, so the limit on how long
// a test may run is a generous one. A test that hangs still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

/*
 * Promises the app makes about the runs it keeps, tested with the real engine, the real store and
 * a real (in-memory) database:
 *
 *  - A run the user deleted stays deleted. While Strava is connected the next sync finds the
 *    same activity on Strava with no copy here; it must not put it back, and neither may a full
 *    copy of it in a later import. Restoring a backup that holds it, disconnecting Strava and
 *    "Delete all runs" are the ways to get it back.
 *  - The banner about new ground names the runs that added it: not the runs a sync merely
 *    looked at again, and not a better copy of a run whose ground was on the map already.
 *  - Synced runs that were only cleared for being a week old and are then fetched again are not
 *    announced as new ground.
 *  - Restoring a backup keeps the choices made here since it was written, taking one back
 *    included.
 *  - Nothing is written before the stored runs were read: a start at which storage could not be
 *    opened must not overwrite what is there once it can. What was done on the page until then
 *    is merged with what is stored: a deleted run stays deleted, a choice made by hand holds.
 *  - Two tabs do not undo each other's work.
 *  - Settings changed in another tab are taken over, not fought.
 *  - After an update to the loop finder the old territory stays on screen until the new one is
 *    worked out.
 *
 * The only stand-in is the worker thread: the engine script runs in this thread and messages are
 * handed across by a timer, copied the way a real worker would copy them.
 */

interface WorkerScope {
  onmessage: ((e: { data: unknown }) => void) | null;
  postMessage(event: unknown): void;
}

/** Start the engine the way the app does, minus the thread. */
async function startEngine(): Promise<void> {
  let page: { onmessage: ((e: { data: unknown }) => void) | null } | null = null;
  const scope: WorkerScope = {
    onmessage: null,
    postMessage: (event) => {
      const data = structuredClone(event);
      setTimeout(() => page?.onmessage?.({ data }), 0);
    },
  };
  class SameThreadWorker {
    onmessage: ((e: { data: unknown }) => void) | null = null;
    onerror: ((e: unknown) => void) | null = null;
    constructor() {
      page = this;
    }
    postMessage(message: unknown): void {
      const data = structuredClone(message);
      setTimeout(() => scope.onmessage?.({ data }), 0);
    }
    terminate(): void {}
  }
  vi.stubGlobal('self', scope);
  vi.stubGlobal('Worker', SameThreadWorker);
  // The engine script takes `self` for its worker scope when it loads.
  const script: string = '../../worker/engine.worker';
  await import(/* @vite-ignore */ script);
}

class MemoryStorage {
  private readonly items = new Map<string, string>();
  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.items.set(key, String(value));
  }
  removeItem(key: string): void {
    this.items.delete(key);
  }
}

const T0 = Date.UTC(2026, 10, 30, 7, 12, 44);
const DAY = 86_400_000;

/**
 * A closed square with sides of about `sideM` metres, with its south-west corner `eastM` metres
 * east of a point in Munich: big enough to count as a loop, and squares far enough apart do not
 * overlap.
 */
function square(eastM: number, sideM = 600): { lat: number[]; lng: number[] } {
  const lat0 = 48.14;
  const lng0 = 11.56 + eastM / 74_300;
  const dLat = sideM / 111_320;
  const dLng = sideM / 74_300;
  const corners: [number, number][] = [
    [lat0, lng0],
    [lat0, lng0 + dLng],
    [lat0 + dLat, lng0 + dLng],
    [lat0 + dLat, lng0],
    [lat0, lng0],
  ];
  const lat: number[] = [];
  const lng: number[] = [];
  for (let c = 0; c + 1 < corners.length; c++) {
    const [aLat, aLng] = corners[c]!;
    const [bLat, bLng] = corners[c + 1]!;
    for (let i = 0; i < 30; i++) {
      lat.push(aLat + ((bLat - aLat) * i) / 30);
      lng.push(aLng + ((bLng - aLng) * i) / 30);
    }
  }
  lat.push(lat0);
  lng.push(lng0);
  return { lat, lng };
}

/** A run as a file gives it: every recorded point, with times. */
function recorded(sourceId: string, eastM: number, startTime = T0): ParsedActivity {
  const shape = square(eastM);
  return {
    sourceId,
    name: `Run ${sourceId}`,
    sport: 'run',
    startTime,
    segments: [{ ...shape, time: shape.lat.map((_, i) => startTime + i * 10_000) }],
    detail: 'full',
  };
}

/** The same run as Strava's activity list gives it: the preview line, no times. */
function listed(sourceId: string, eastM: number, startTime = T0): ParsedActivity {
  return {
    sourceId,
    name: `Run ${sourceId}`,
    sport: 'run',
    startTime,
    segments: [square(eastM)],
    detail: 'summary',
    externalUrl: `https://www.strava.com/activities/${sourceId}`,
  };
}

type Actions = typeof import('../actions');
type Store = typeof import('../store');

let actions: Actions;
let store: Store;

const ids = () =>
  store
    .getState()
    .activities.map((a) => a.id)
    .sort();
const area = () => Math.round(store.getState().territory.areaM2);
const fromFile = (items: ParsedActivity[], source: 'strava' | 'file' | 'apple-health' = 'strava') =>
  actions.ingestParsed(items, source, { title: 'Import', label: 'Reading files' });
const sync = (
  items: ParsedActivity[],
  options: Partial<Parameters<Actions['ingestParsed']>[2]> = {},
) =>
  actions.ingestParsed(items, 'strava', {
    title: 'Strava sync',
    label: 'Finding loops',
    cachedAt: Date.now(),
    ...options,
  });

/** What the database holds right now, read past the app: runs with their choices, and the notes. */
async function stored(): Promise<{ runs: string[]; decisions: Record<string, unknown> }> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('rilling');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('open failed'));
  });
  const tx = db.transaction(['activities', 'kv'], 'readonly');
  const read = <T>(request: IDBRequest<T>) =>
    new Promise<T>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('read failed'));
    });
  const activities = (await read(tx.objectStore('activities').getAll())) as Activity[];
  const decisions = (await read(tx.objectStore('kv').get('decisions'))) as
    Record<string, unknown> | undefined;
  db.close();
  return { runs: activities.map(describeRun).sort(), decisions: decisions ?? {} };
}

/** A run and what was decided about it, in a few words: "strava:1 excluded full". */
function describeRun(a: Activity): string {
  return [
    a.id,
    ...(a.excluded ? ['excluded'] : []),
    ...(a.forceClose ? ['closed'] : []),
    ...(a.sportEdited ? [a.sport] : []),
    a.trackDetail,
    ...(a.cachedAt !== undefined ? ['synced'] : []),
  ].join(' ');
}

const runs = () => store.getState().activities.map(describeRun).sort();

/** Load the app afresh over what is stored, as a reload of the page does. */
async function openApp(): Promise<void> {
  vi.resetModules();
  await startEngine();
  store = await import('../store');
  actions = await import('../actions');
  await actions.init();
  await actions.territorySettled();
  // Storage must really be working: without it nothing would be remembered across a reload.
  expect(store.getState().storageError).toBeNull();
}

/**
 * Timers the app set during a test. An app that was started without storage looks again after
 * 4, 15 and 45 seconds; left running, the app of one test would find the next test's database,
 * take it for its own and save its runs into it.
 */
const pending = new Set<ReturnType<typeof setTimeout>>();

/**
 * The channel on which tabs tell each other that they stored something, reaching nobody. Every
 * app a test starts stays in this one thread, also after the test has started the next: the
 * real channel would carry what the current app says to all of those. One of them, woken that
 * way, reads its storage again, and if it had not used its engine yet it starts one then, which
 * here means taking the current app's stand-in worker away from it. Tests about two tabs put
 * their own channel in.
 */
class NoOtherTabs {
  onmessage: (() => void) | null = null;
  postMessage(): void {}
  close(): void {}
}

beforeEach(async () => {
  const realSetTimeout = globalThis.setTimeout;
  const tracked = (...args: Parameters<typeof setTimeout>) => {
    const timer = realSetTimeout(...args);
    pending.add(timer);
    return timer;
  };
  vi.stubGlobal('setTimeout', Object.assign(tracked, realSetTimeout));
  vi.stubGlobal('BroadcastChannel', NoOtherTabs);
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('localStorage', new MemoryStorage());
  vi.stubGlobal('navigator', { language: 'en-GB', onLine: true, userAgent: 'test' });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await openApp();
});

afterEach(() => {
  for (const timer of pending) clearTimeout(timer);
  pending.clear();
  vi.doUnmock('../db');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('a run the user deleted', () => {
  it('is not brought back by a Strava sync that lists the same activity', async () => {
    // The Strava export holds two runs; one is a car journey recorded by mistake.
    await fromFile([recorded('14000000001', 0), recorded('14000000002', 2000, T0 + DAY)]);
    expect(ids()).toEqual(['strava:14000000001', 'strava:14000000002']);
    const both = area();

    await actions.removeActivities(['strava:14000000001']);
    expect(ids()).toEqual(['strava:14000000002']);
    const one = area();
    expect(one).toBeLessThan(both);

    store.setState({ gain: null });
    const summary = await sync([listed('14000000001', 0), listed('14000000002', 2000, T0 + DAY)]);
    expect(summary).toMatchObject({ added: 0, replaced: 0 });
    expect(ids()).toEqual(['strava:14000000002']);
    expect(area()).toBe(one);
    expect(store.getState().gain).toBeNull();
  });

  it('is not brought back by a better copy either, and the report says why it was left out', async () => {
    await fromFile([recorded('14000000001', 0), recorded('14000000002', 2000, T0 + DAY)]);
    await actions.removeActivities(['strava:14000000001']);
    // A sync that brings the recorded route itself, not the preview: as good a copy as there is,
    // and from the cleaner of today, which a stored run of an older version would give way to.
    const summary = await sync([
      recorded('14000000001', 0),
      recorded('14000000002', 2000, T0 + DAY),
    ]);
    expect(ids()).toEqual(['strava:14000000002']);
    // One of the two is here, the other was deleted: told apart in the report.
    expect(summary).toMatchObject({ added: 0, duplicates: 1, deleted: 1 });
    expect(actions.summaryText(summary!)).toBe('1 already here · 1 you deleted left out');
    // Under another id (the watch's own file was deleted, Strava lists the same workout).
    await fromFile([recorded('evening.gpx', 6000, T0 + 2 * DAY)], 'file');
    await actions.removeActivities(['file:evening.gpx']);
    const twin = await sync([recorded('14000000003', 6000, T0 + 2 * DAY + 15_000)]);
    expect(ids()).toEqual(['strava:14000000002']);
    expect(twin?.deleted).toBe(1);
  });

  it('stays away after the app is closed and opened again', async () => {
    await fromFile([recorded('14000000001', 0)]);
    await actions.removeActivities(['strava:14000000001']);
    await openApp();
    await sync([listed('14000000001', 0)]);
    expect(ids()).toEqual([]);
  });

  it('is known again by when and where it was run when the file gave it another name', async () => {
    // A watch file and Strava's copy of the same workout share no id, only time and place.
    await fromFile([recorded('morning.gpx', 0)], 'file');
    await actions.removeActivities(['file:morning.gpx']);
    // Strava's clock is a few seconds off, as it usually is.
    await sync([listed('14000000009', 0, T0 + 20_000)]);
    expect(ids()).toEqual([]);
  });

  it('does not keep other runs out: a different run that day comes in', async () => {
    await fromFile([recorded('morning.gpx', 0)], 'file');
    await actions.removeActivities(['file:morning.gpx']);
    await sync([listed('14000000010', 0, T0 + 6 * 3_600_000), listed('14000000011', 4000)]);
    // Hours later on the same streets, and elsewhere at the same time: both are other runs.
    expect(ids()).toEqual(['strava:14000000010', 'strava:14000000011']);
  });

  it('comes back when its file is imported again, and is then an ordinary run', async () => {
    await fromFile([recorded('14000000001', 0)]);
    await actions.removeActivities(['strava:14000000001']);
    await fromFile([recorded('14000000001', 0)]);
    expect(ids()).toEqual(['strava:14000000001']);

    // Ordinary also in this: deleted once more, it is remembered as deleted once more.
    await actions.removeActivities(['strava:14000000001']);
    await sync([listed('14000000001', 0)]);
    expect(ids()).toEqual([]);
  });

  it('is not held against a file import: only a sync leaves it out', async () => {
    await fromFile([recorded('morning.gpx', 0)], 'file');
    await actions.removeActivities(['file:morning.gpx']);
    // The same workout from another file (the Strava export, say) is imported on purpose.
    const summary = await fromFile([recorded('14000000009', 0, T0 + 20_000)]);
    expect(summary).toMatchObject({ added: 1 });
    expect(ids()).toEqual(['strava:14000000009']);
  });

  it('comes back with everything else once Strava is disconnected and connected again', async () => {
    await fromFile([recorded('14000000001', 0)]);
    await actions.removeActivities(['strava:14000000001']);
    actions.forgetDeletedRuns('strava');
    await sync([listed('14000000001', 0)]);
    expect(ids()).toEqual(['strava:14000000001']);
  });

  it("stays deleted through a disconnect when it was not Strava's run that was deleted", async () => {
    // The watch's workout, read from Apple Health and deleted; Strava lists the same run.
    await fromFile([recorded('A1B2', 0)], 'apple-health');
    await fromFile([recorded('morning.gpx', 2000, T0 + DAY)], 'file');
    await actions.removeActivities(['apple-health:A1B2', 'file:morning.gpx']);
    actions.forgetDeletedRuns('strava');
    const summary = await sync([
      listed('14000000001', 0, T0 + 20_000),
      listed('14000000002', 2000, T0 + DAY + 20_000),
    ]);
    expect(summary).toMatchObject({ added: 0, deleted: 2 });
    expect(ids()).toEqual([]);
    // And the notes are still in storage for the next start.
    expect(Object.keys((await stored()).decisions).sort()).toEqual([
      'apple-health:A1B2',
      'file:morning.gpx',
    ]);
  });

  it('is forgotten by "Delete all runs"', async () => {
    await fromFile([recorded('14000000001', 0), recorded('14000000002', 2000, T0 + DAY)]);
    await actions.removeActivities(['strava:14000000001']);
    await actions.deleteEverything();
    await openApp();
    await sync([listed('14000000001', 0), listed('14000000002', 2000, T0 + DAY)]);
    expect(ids()).toEqual(['strava:14000000001', 'strava:14000000002']);
  });

  it('is not remembered when it was a demo run or a synced copy that was merely cleared', async () => {
    await sync([listed('14000000001', 0)]);
    // What the week-old clear-out and "gone from Strava" do: remove without forgetting.
    await actions.removeActivities(['strava:14000000001'], false);
    await sync([listed('14000000001', 0)]);
    expect(ids()).toEqual(['strava:14000000001']);
  });

  describe('and a backup', () => {
    const backup = (content: Record<string, unknown>) =>
      new File(
        [JSON.stringify({ app: 'rilling', version: 1, activities: [], ...content })],
        'rilling-backup.json',
      );

    it('that holds the run puts it back, and a later sync leaves it alone', async () => {
      await fromFile([recorded('14000000001', 0)]);
      const [run] = store.getState().activities;
      await actions.removeActivities(['strava:14000000001']);
      await actions.restoreBackup(backup({ activities: [run] }));
      expect(ids()).toEqual(['strava:14000000001']);
      await sync([listed('14000000001', 0)]);
      expect(ids()).toEqual(['strava:14000000001']);
      expect(store.getState().activities[0]!.trackDetail).toBe('full');
    });

    it('keeps what the user has decided since, when its copy of a run is the better one', async () => {
      // Here: the preview from a sync, set aside by the user. In the backup: the recorded route.
      await fromFile([recorded('14000000001', 0)]);
      const [full] = store.getState().activities;
      await actions.deleteEverything();
      await sync([listed('14000000001', 0)]);
      expect(store.getState().activities[0]!.trackDetail).toBe('summary');
      await actions.updateActivity('strava:14000000001', { excluded: true });
      const without = area();

      await actions.restoreBackup(backup({ activities: [full] }));
      const [restored] = store.getState().activities;
      expect(ids()).toEqual(['strava:14000000001']);
      expect(restored!.trackDetail).toBe('full');
      expect(restored!.excluded).toBe(true);
      expect(area()).toBe(without);
    });

    it('does not bring back a choice that was taken back here since', async () => {
      // At backup time the first run was set aside and the second closed by hand.
      await fromFile([recorded('14000000001', 0), recorded('14000000002', 2000, T0 + DAY)]);
      await actions.updateActivity('strava:14000000001', { excluded: true });
      await actions.updateActivity('strava:14000000002', { forceClose: true });
      const file = backup({
        activities: store.getState().activities,
        decisions: (await stored()).decisions,
      });
      // Since then: "Count this run", and the closing by hand was undone.
      await actions.updateActivity('strava:14000000001', { excluded: false });
      await actions.updateActivity('strava:14000000002', { forceClose: false });
      const before = area();

      await actions.restoreBackup(file);
      await actions.territorySettled();
      expect(runs()).toEqual(['strava:14000000001 full', 'strava:14000000002 full']);
      expect(area()).toBe(before);
      expect((await stored()).runs).toEqual(runs());
    });

    it('nor when its copy of the run is the better one', async () => {
      await fromFile([recorded('14000000001', 0), recorded('14000000002', 2000, T0 + DAY)]);
      await actions.updateActivity('strava:14000000001', { excluded: true });
      await actions.updateActivity('strava:14000000002', { forceClose: true });
      const file = backup({
        activities: store.getState().activities,
        decisions: (await stored()).decisions,
      });
      // Here the runs are previews from a sync; both choices were made again and taken back.
      await actions.deleteEverything();
      await sync([listed('14000000001', 0), listed('14000000002', 2000, T0 + DAY)]);
      await actions.updateActivity('strava:14000000001', { excluded: true });
      await actions.updateActivity('strava:14000000002', { forceClose: true });
      await actions.updateActivity('strava:14000000001', { excluded: false });
      await actions.updateActivity('strava:14000000002', { forceClose: false });
      const before = area();

      await actions.restoreBackup(file);
      await actions.territorySettled();
      // The recorded routes are taken; what was decided here about the runs stays.
      expect(runs()).toEqual(['strava:14000000001 full', 'strava:14000000002 full']);
      expect(area()).toBe(before);
    });

    it('nor when its better copy is the same workout under another name', async () => {
      // At backup time: the watch's own file of the run, set aside.
      await fromFile([recorded('watch.gpx', 0, T0 + 5000)], 'file');
      await actions.updateActivity('file:watch.gpx', { excluded: true });
      const file = backup({
        activities: store.getState().activities,
        decisions: (await stored()).decisions,
      });
      // Here the run is the preview from a sync: set aside as well, and then counted again.
      await actions.deleteEverything();
      await sync([listed('14000000001', 0)]);
      await actions.updateActivity('strava:14000000001', { excluded: true });
      await actions.updateActivity('strava:14000000001', { excluded: false });
      const before = area();
      expect(before).toBeGreaterThan(100_000);

      await actions.restoreBackup(file);
      await actions.territorySettled();
      expect(runs()).toEqual(['file:watch.gpx full']);
      expect(area()).toBe(before);
      expect((await stored()).runs).toEqual(['file:watch.gpx full']);
      // Restoring the same backup once more changes nothing either.
      await actions.restoreBackup(file);
      await actions.territorySettled();
      expect(runs()).toEqual(['file:watch.gpx full']);
      expect(area()).toBe(before);
    });

    it('nor when the better copy took the run’s place here before the backup was restored', async () => {
      await fromFile([recorded('watch.gpx', 0, T0 + 5000)], 'file');
      await actions.updateActivity('file:watch.gpx', { excluded: true });
      const file = backup({
        activities: store.getState().activities,
        decisions: (await stored()).decisions,
      });
      // Here: the preview from a sync, set aside and counted again. Then the watch's file is
      // imported and takes the preview's place. What was decided goes with the run.
      await actions.deleteEverything();
      await sync([listed('14000000001', 0)]);
      await actions.updateActivity('strava:14000000001', { excluded: true });
      await actions.updateActivity('strava:14000000001', { excluded: false });
      await fromFile([recorded('watch.gpx', 0, T0 + 5000)], 'file');
      const before = area();
      expect(runs()).toEqual(['file:watch.gpx full']);

      await actions.restoreBackup(file);
      await actions.territorySettled();
      expect(runs()).toEqual(['file:watch.gpx full']);
      expect(area()).toBe(before);
    });

    it('nor when the run is away at that moment, cleared for being a week old', async () => {
      await fromFile([recorded('14000000001', 0)]);
      await actions.updateActivity('strava:14000000001', { excluded: true });
      const file = backup({
        activities: store.getState().activities,
        decisions: (await stored()).decisions,
      });
      // Here the run is a synced one. It was set aside and counted again, and then cleared
      // after its week: the note that the choice was taken back is kept for its return.
      await actions.deleteEverything();
      await sync([listed('14000000001', 0)], { cachedAt: T0 });
      await actions.updateActivity('strava:14000000001', { excluded: true });
      await actions.updateActivity('strava:14000000001', { excluded: false });
      await actions.removeActivities(['strava:14000000001'], false);
      expect(await stored()).toEqual({ runs: [], decisions: { 'strava:14000000001': {} } });

      await actions.restoreBackup(file);
      await actions.territorySettled();
      // The backup brings the run, and what was decided here about it stands.
      expect(runs()).toEqual(['strava:14000000001 full']);
      expect(area()).toBeGreaterThan(300_000);
      expect(await stored()).toEqual({
        runs: ['strava:14000000001 full'],
        decisions: { 'strava:14000000001': {} },
      });
      // Also at the next start, and when Strava lists the run again.
      await openApp();
      await sync([listed('14000000001', 0)]);
      expect(runs()).toEqual(['strava:14000000001 full']);
    });

    it('gives its choices to a better copy under another name when nothing was decided here', async () => {
      await fromFile([recorded('watch.gpx', 0, T0 + 5000)], 'file');
      await actions.updateActivity('file:watch.gpx', { excluded: true });
      const file = backup({
        activities: store.getState().activities,
        decisions: (await stored()).decisions,
      });
      await actions.deleteEverything();
      await sync([listed('14000000001', 0)]);

      await actions.restoreBackup(file);
      await actions.territorySettled();
      expect(runs()).toEqual(['file:watch.gpx excluded full']);
      expect(area()).toBe(0);
    });

    it('still gives its choices to runs nothing was ever decided about here', async () => {
      await fromFile([recorded('14000000001', 0)]);
      await actions.updateActivity('strava:14000000001', { excluded: true });
      const file = backup({ activities: [], decisions: (await stored()).decisions });
      // Another device, or this one after "Delete all runs": the sync came before the restore.
      await actions.deleteEverything();
      await sync([listed('14000000001', 0)]);
      await actions.restoreBackup(file);
      expect(runs()).toEqual(['strava:14000000001 excluded summary synced']);
    });

    it('remembers which version cleaned a route, so the same file is not taken for a newer copy', async () => {
      await fromFile([recorded('14000000001', 0)]);
      const [run] = store.getState().activities;
      expect(run!.cleaner).toBeGreaterThanOrEqual(2);
      await actions.deleteEverything();
      await actions.restoreBackup(backup({ activities: [JSON.parse(JSON.stringify(run))] }));
      expect(store.getState().activities[0]!.cleaner).toBe(run!.cleaner);
      const again = await fromFile([recorded('14000000001', 0)]);
      expect(again).toMatchObject({ added: 0, replaced: 0, duplicates: 1 });
      // A backup from before routes carried a version: importing the file again refreshes it.
      await actions.deleteEverything();
      const { cleaner: _, ...old } = run!;
      await actions.restoreBackup(backup({ activities: [old] }));
      expect(store.getState().activities[0]!.cleaner).toBeUndefined();
      const refreshed = await fromFile([recorded('14000000001', 0)]);
      expect(refreshed).toMatchObject({ added: 0, replaced: 1, duplicates: 0 });
      expect(store.getState().activities[0]!.cleaner).toBe(run!.cleaner);
      // Nonsense in the field is dropped, not stored.
      await actions.deleteEverything();
      await actions.restoreBackup(backup({ activities: [{ ...old, cleaner: 'newest' }] }));
      expect(store.getState().activities[0]!.cleaner).toBeUndefined();
    });

    it('remembers how much of a recording was cut out as driven', async () => {
      await fromFile([recorded('14000000001', 0)]);
      const [run] = store.getState().activities;
      await actions.deleteEverything();
      // A twin of the run is told by this figure (see isSameRun): a restored run keeps it.
      await actions.restoreBackup(backup({ activities: [{ ...run!, drivenM: 2950 }] }));
      expect(store.getState().activities[0]!.drivenM).toBe(2950);
      // Nonsense in the field is dropped, not stored.
      for (const drivenM of ['far', -5, Infinity, null]) {
        await actions.deleteEverything();
        await actions.restoreBackup(backup({ activities: [{ ...run!, drivenM }] }));
        expect(store.getState().activities[0]!.drivenM).toBeUndefined();
      }
    });

    it('remembers which ends of a route are missing', async () => {
      // A run Strava listed without its start and finish. (Backups leave synced runs out; the
      // file here holds one all the same, as one written by hand or by a later version might.)
      await sync([{ ...listed('14000000001', 0), hiddenEnds: 'both' }]);
      const { cachedAt: _, ...run } = store.getState().activities[0]!;
      expect(run.hiddenEnds).toBe('both');
      await actions.deleteEverything();
      await actions.restoreBackup(backup({ activities: [JSON.parse(JSON.stringify(run))] }));
      await actions.territorySettled();
      const [restored] = store.getState().activities;
      expect(restored!.hiddenEnds).toBe('both');
      // Its loops are those of a run with its ends missing, as they were before.
      const { loops, settings } = store.getState();
      expect(loops.get(restored!.id)!.key).toBe(loopCacheKey(run, settings.loopParams));
      for (const hiddenEnds of ['start', 'finish'] as const) {
        await actions.deleteEverything();
        await actions.restoreBackup(backup({ activities: [{ ...run, hiddenEnds }] }));
        expect(store.getState().activities[0]!.hiddenEnds).toBe(hiddenEnds);
      }
      // Nonsense in the field is dropped, not stored.
      for (const hiddenEnds of ['all', 'Start', true, 1, null, ['start'], { start: true }]) {
        await actions.deleteEverything();
        await actions.restoreBackup(backup({ activities: [{ ...run, hiddenEnds }] }));
        expect(store.getState().activities[0]).not.toHaveProperty('hiddenEnds');
      }
    });

    it('remembers what is known of the missing part of a route', async () => {
      // The loop finder goes by it, so a run must come back with it to come back the same.
      const hiddenPart = { endsApartM: 12, wandersM: 340 };
      await sync([{ ...listed('14000000001', 0), hiddenEnds: 'both', hiddenPart }]);
      const { cachedAt: _, ...run } = store.getState().activities[0]!;
      expect(run.hiddenPart).toEqual(hiddenPart);
      const { loops, settings } = store.getState();
      expect(loops.get(run.id)!.key).toBe(loopCacheKey(run, settings.loopParams));
      expect(loops.get(run.id)!.key).toContain(':both~12~340:');
      await actions.deleteEverything();
      await actions.restoreBackup(backup({ activities: [JSON.parse(JSON.stringify(run))] }));
      await actions.territorySettled();
      const [restored] = store.getState().activities;
      expect(restored!.hiddenPart).toEqual(hiddenPart);
      expect(store.getState().loops.get(restored!.id)!.key).toBe(
        loopCacheKey(run, settings.loopParams),
      );
      // It goes with the missing ends, or not at all.
      const { hiddenEnds: __, ...whole } = run;
      await actions.deleteEverything();
      await actions.restoreBackup(backup({ activities: [whole] }));
      expect(store.getState().activities[0]).not.toHaveProperty('hiddenPart');
      // Nonsense in the field is dropped, not stored: the run then says nothing of the part.
      for (const part of [
        'far',
        7,
        null,
        [12, 340],
        {},
        { endsApartM: 12 },
        { endsApartM: -1, wandersM: 0 },
        { endsApartM: 1.5, wandersM: 0 },
        { endsApartM: 12, wandersM: '340' },
        { endsApartM: 12, wandersM: Infinity },
      ]) {
        await actions.deleteEverything();
        await actions.restoreBackup(backup({ activities: [{ ...run, hiddenPart: part }] }));
        const [kept] = store.getState().activities;
        expect(kept!.hiddenEnds).toBe('both');
        expect(kept).not.toHaveProperty('hiddenPart');
      }
      // Nothing else comes in with it.
      await actions.deleteEverything();
      await actions.restoreBackup(
        backup({ activities: [{ ...run, hiddenPart: { ...hiddenPart, extra: 'x' } }] }),
      );
      expect(store.getState().activities[0]!.hiddenPart).toEqual(hiddenPart);
    });

    it('carries the deletion to the device it is restored on', async () => {
      await actions.restoreBackup(
        backup({
          decisions: {
            'strava:14000000001': {
              removed: { startTime: T0, distanceM: 2400, bbox: [11.56, 48.14, 11.57, 48.146] },
            },
          },
        }),
      );
      await sync([listed('14000000001', 0), listed('14000000002', 2000, T0 + DAY)]);
      expect(ids()).toEqual(['strava:14000000002']);
    });

    it('never lets a note in the file keep out a run that is here', async () => {
      await sync([listed('14000000001', 0)]);
      await actions.restoreBackup(
        backup({
          decisions: {
            'strava:14000000001': {
              removed: { startTime: T0, distanceM: 2400, bbox: [11.56, 48.14, 11.57, 48.146] },
            },
          },
        }),
      );
      // Cleared for being a week old, then listed again: it was never deleted by the user.
      await actions.removeActivities(['strava:14000000001'], false);
      await sync([listed('14000000001', 0)]);
      expect(ids()).toEqual(['strava:14000000001']);
    });

    it('ignores a note that is not a usable one', async () => {
      const odd: unknown[] = [
        true,
        'yes',
        {},
        { startTime: 'monday', distanceM: 2400, bbox: [11.56, 48.14, 11.57, 48.146] },
        { startTime: T0, distanceM: 2400, bbox: [11.56, 48.14, 11.57] },
        { startTime: T0, distanceM: 2400, bbox: [11.56, 48.14, 11.57, null] },
        { startTime: T0, distanceM: Number.POSITIVE_INFINITY, bbox: [0, 0, 1, 1] },
      ];
      for (const [i, removed] of odd.entries()) {
        await actions.restoreBackup(
          backup({ decisions: { [`strava:1500000000${i}`]: { removed } } }),
        );
      }
      await sync(odd.map((_, i) => listed(`1500000000${i}`, i * 2000, T0 + i * DAY)));
      expect(ids()).toHaveLength(odd.length);
    });
  });
});

describe('a file saved from the app', () => {
  it.each([
    // Christmas morning in Auckland is still the 24th in Greenwich.
    ['Pacific/Auckland', '2026-12-24T12:30:00Z', '2026-12-25'],
    // And an evening in Los Angeles is already tomorrow there.
    ['America/Los_Angeles', '2026-12-25T03:30:00Z', '2026-12-24'],
  ])('is named after the day it is where the user is (%s)', async (zone, now, day) => {
    const names: string[] = [];
    vi.doMock('../download', () => ({
      download: (name: string) => {
        names.push(name);
        return Promise.resolve('downloaded');
      },
    }));
    vi.stubEnv('TZ', zone);
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(now) });
    try {
      await openApp();
      await fromFile([recorded('14000000001', 0)]);
      await actions.exportBackup();
      await actions.exportGeoJSON();
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      vi.doUnmock('../download');
    }
    expect(names).toEqual([`rilling-backup-${day}.json`, `rilling-territory-${day}.geojson`]);
  });

  it('lists ground across the 180° line with every longitude within ±180', async () => {
    // A run round a block on Taveuni, where the line goes through the middle of the island, and
    // one in Munich. In the app the block across the line is one shape that runs on past 180.
    const side = 400;
    const corners: [number, number][] = [
      [-16.8, 179.998],
      [-16.8, 179.998 + side / 106_570],
      [-16.8 + side / 111_320, 179.998 + side / 106_570],
      [-16.8 + side / 111_320, 179.998],
      [-16.8, 179.998],
    ];
    const lat: number[] = [];
    const lng: number[] = [];
    for (let c = 0; c + 1 < corners.length; c++) {
      const [aLat, aLng] = corners[c]!;
      const [bLat, bLng] = corners[c + 1]!;
      for (let i = 0; i <= 30; i++) {
        const east = aLng + ((bLng - aLng) * i) / 30;
        lat.push(aLat + ((bLat - aLat) * i) / 30);
        lng.push(east > 180 ? east - 360 : east);
      }
    }
    const taveuni: ParsedActivity = {
      sourceId: 'taveuni',
      name: 'Run across the line',
      sport: 'run',
      startTime: T0 + DAY,
      segments: [{ lat, lng, time: lat.map((_, i) => T0 + DAY + i * 4000) }],
      detail: 'full',
    };
    let text = '';
    vi.doMock('../download', () => ({
      download: (_name: string, body: string) => {
        text = body;
        return Promise.resolve('downloaded');
      },
    }));
    try {
      await openApp();
      await fromFile([recorded('14000000001', 0), taveuni], 'file');
      await actions.exportGeoJSON();
    } finally {
      vi.doUnmock('../download');
    }
    const state = store.getState();
    const past = (polygons: number[][][][]) =>
      polygons.flat(2).filter((p) => Math.abs(p[0]!) > 180).length;
    // What the app holds is as it was: one shape for the block, out past 180.
    expect(state.territory.polygons).toHaveLength(2);
    expect(past(state.territory.polygons)).toBeGreaterThan(0);

    type Feature = {
      properties: { kind: string; name?: string; areaM2: number };
      geometry: { type: string; coordinates: number[][][][] };
    };
    const features = (JSON.parse(text) as { features: Feature[] }).features;
    expect(features.map((f) => f.properties.kind)).toEqual(['territory', 'loops', 'loops']);
    for (const f of features) expect(past(f.geometry.coordinates)).toBe(0);
    // The territory: Munich and the two halves of the block, the same ground in all.
    const [territory] = features as [Feature];
    expect(territory.geometry.coordinates).toHaveLength(3);
    expect(territory.properties.areaM2).toBe(area());
    expect(multiPolygonAreaM2(territory.geometry.coordinates as MultiPolygon)).toBeCloseTo(
      state.territory.areaM2,
      0,
    );
    // The run in Munich is written exactly as it is held; the other in two parts.
    const munich = features.find((f) => f.properties.name === 'Run 14000000001')!;
    expect(JSON.stringify(munich.geometry.coordinates)).toBe(
      JSON.stringify(state.loops.get('file:14000000001')!.polygons),
    );
    const across = features.find((f) => f.properties.name === 'Run across the line')!;
    expect(state.loops.get('file:taveuni')!.polygons).toHaveLength(1);
    expect(across.geometry.coordinates).toHaveLength(2);
    expect(multiPolygonAreaM2(across.geometry.coordinates as MultiPolygon)).toBeCloseTo(
      state.loops.get('file:taveuni')!.areaM2,
      0,
    );
    expect(across.properties.areaM2).toBe(Math.round(state.loops.get('file:taveuni')!.areaM2));
  });
});

describe('the banner about new ground', () => {
  /** The words the banner uses for where the ground came from. */
  const from = () => {
    const gain = store.getState().gain;
    return gain ? gainRunsText(gain.runs, gain.imported) : null;
  };
  const one = () => area() / store.getState().territory.contributions.length;

  it('names the one new run after a sync, not every run the sync looked at again', async () => {
    const twelve = Array.from({ length: 12 }, (_, i) =>
      listed(String(14000000001 + i), i * 2000, T0 + i * DAY),
    );
    await sync(twelve);
    const each = one();
    store.setState({ gain: null });
    // Strava lists everything again, and one run more.
    const summary = await sync([...twelve, listed('14000000013', 24_000, T0 + 12 * DAY)]);
    expect(summary).toMatchObject({ added: 1, replaced: 0 });
    const gain = store.getState().gain;
    expect(gain).toMatchObject({ runs: 1, imported: 1, ids: ['strava:14000000013'] });
    expect(from()).toBe('from 1 run');
    expect(gain!.areaM2 / each).toBeCloseTo(1, 2);
  });

  it('counts the runs that are new, and of those the ones that went round new ground', async () => {
    // A first sync was stopped after two runs. The next one brings three more, one of them
    // round a block that is on the map already.
    await sync([listed('14000000001', 0), listed('14000000002', 2000, T0 + DAY)]);
    store.setState({ gain: null });
    await sync([
      listed('14000000001', 0),
      listed('14000000002', 2000, T0 + DAY),
      listed('14000000003', 4000, T0 + 2 * DAY),
      listed('14000000004', 0, T0 + 3 * DAY),
      listed('14000000005', 6000, T0 + 4 * DAY),
    ]);
    const gain = store.getState().gain;
    expect(gain).toMatchObject({ runs: 2, imported: 3 });
    expect([...gain!.ids].sort()).toEqual(['strava:14000000003', 'strava:14000000005']);
    expect(from()).toBe('from 2 of 3 new runs');
  });

  it('does not name a run that only came as a better copy of one that is here', async () => {
    await sync([listed('14000000001', 0)]);
    store.setState({ gain: null });
    // The watch's files: the same run with every recorded point, and a run that is new.
    const summary = await fromFile([
      recorded('14000000001', 0),
      recorded('14000000002', 2000, T0 + DAY),
    ]);
    expect(summary).toMatchObject({ added: 1, replaced: 1 });
    expect(store.getState().gain).toMatchObject({
      runs: 1,
      imported: 1,
      ids: ['strava:14000000002'],
    });
    expect(from()).toBe('from 1 run');
  });

  it('does not call a better copy a new run when it is the one that added the ground', async () => {
    // The preview of the first run stops well short of where it began: no loop, no ground.
    const preview = listed('14000000001', 0);
    const line = preview.segments[0]!;
    preview.segments = [{ lat: line.lat.slice(0, 80), lng: line.lng.slice(0, 80) }];
    await sync([preview]);
    expect(area()).toBe(0);
    // Its recorded route closes the loop. With it comes a second lap of the same block.
    await fromFile([recorded('14000000001', 0), recorded('14000000002', 0, T0 + DAY)]);
    expect(store.getState().gain).toMatchObject({ runs: 1, ids: ['strava:14000000001'] });
    expect(from()).toBe('from 1 run');
  });
});

describe('synced runs that were cleared for a while and are fetched again', () => {
  /** Two synced runs go (as the week-old clear-out removes them), leaving the map empty. */
  async function clearedAfterAWeek() {
    await sync([listed('14000000001', 0), listed('14000000002', 2000, T0 + DAY)]);
    const before = area();
    expect(before).toBeGreaterThan(100_000);
    const cleared = new Set(ids());
    await actions.removeActivities([...cleared], false);
    expect(area()).toBe(0);
    store.setState({ gain: null });
    return { ids: cleared, areaM2: before };
  }

  it('are announced as new ground when nobody says otherwise (the old behaviour)', async () => {
    await clearedAfterAWeek();
    await sync([listed('14000000001', 0), listed('14000000002', 2000, T0 + DAY)]);
    expect(store.getState().gain).not.toBeNull();
  });

  it('are not announced when the sync says they were only cleared', async () => {
    const heldBefore = await clearedAfterAWeek();
    await sync([listed('14000000001', 0), listed('14000000002', 2000, T0 + DAY)], { heldBefore });
    expect(ids()).toEqual(['strava:14000000001', 'strava:14000000002']);
    expect(area()).toBe(Math.round(heldBefore.areaM2));
    expect(store.getState().gain).toBeNull();
  });

  it('leave the announcement to a run that is new, with only its ground', async () => {
    const heldBefore = await clearedAfterAWeek();
    await sync(
      [
        listed('14000000001', 0),
        listed('14000000002', 2000, T0 + DAY),
        listed('14000000003', 4000, T0 + 2 * DAY),
      ],
      { heldBefore },
    );
    const gain = store.getState().gain;
    expect(gain).toMatchObject({ runs: 1, imported: 1, ids: ['strava:14000000003'] });
    // One square's worth, not three.
    expect(gain!.areaM2).toBeGreaterThan(heldBefore.areaM2 * 0.4);
    expect(gain!.areaM2).toBeLessThan(heldBefore.areaM2 * 0.6);
  });

  it('do not make the sync announce again what a file brought in the meantime', async () => {
    const heldBefore = await clearedAfterAWeek();
    // Before the next sync a file with a run somewhere else is imported, and announced.
    await fromFile([recorded('watch.gpx', 6000, T0 + 3 * DAY)], 'file');
    const announced = store.getState().gain!.areaM2;
    expect(announced).toBeGreaterThan(100_000);
    store.setState({ gain: null });
    await sync(
      [
        listed('14000000001', 0),
        listed('14000000002', 2000, T0 + DAY),
        listed('14000000003', 4000, T0 + 2 * DAY),
      ],
      { heldBefore },
    );
    const gain = store.getState().gain;
    expect(gain).toMatchObject({ runs: 1, imported: 1, ids: ['strava:14000000003'] });
    // The new run's square: not the file's on top of it.
    expect(gain!.areaM2 / announced).toBeCloseTo(1, 2);
  });

  it('leave the announcement to a new run also when a run was deleted while they were away', async () => {
    // A run of the user's own is here as well, so the map showed three squares.
    await fromFile([recorded('watch.gpx', 6000, T0 + 3 * DAY)], 'file');
    await sync([listed('14000000001', 0), listed('14000000002', 2000, T0 + DAY)]);
    const heldBefore = {
      ids: new Set(['strava:14000000001', 'strava:14000000002']),
      areaM2: store.getState().territory.areaM2,
    };
    await actions.removeActivities([...heldBefore.ids], false);
    // The user deletes the file's run: the map is now smaller than before the clear-out, and
    // stays smaller than it was then even with the new run, a 300 m square somewhere else.
    await actions.removeActivities(['file:watch.gpx']);
    store.setState({ gain: null });
    await sync(
      [
        listed('14000000001', 0),
        listed('14000000002', 2000, T0 + DAY),
        { ...listed('14000000004', -3000, T0 + 9 * DAY), segments: [square(-3000, 300)] },
      ],
      { heldBefore },
    );
    expect(area()).toBeLessThan(heldBefore.areaM2 - 100_000);
    const gain = store.getState().gain;
    expect(gain).toMatchObject({ runs: 1, imported: 1, ids: ['strava:14000000004'] });
    expect(gain!.areaM2 / (300 * 300)).toBeCloseTo(1, 1);
  });

  it('do not let a new run announce ground of a cleared run that is not back yet', async () => {
    const heldBefore = await clearedAfterAWeek();
    // The sync was stopped early: the first cleared run is still missing, and a new run went
    // round the very ground it held.
    await sync([listed('14000000002', 2000, T0 + DAY), listed('14000000004', 0, T0 + 9 * DAY)], {
      heldBefore,
    });
    expect(area()).toBe(Math.round(heldBefore.areaM2));
    expect(store.getState().gain).toBeNull();
  });

  it('count for a new run that is older than a cleared one only what goes beyond it', async () => {
    const heldBefore = await clearedAfterAWeek();
    const one = heldBefore.areaM2 / 2;
    // The new run is the oldest of all: an 800 m square round the first cleared run's 600 m.
    await sync(
      [
        listed('14000000001', 0),
        listed('14000000002', 2000, T0 + DAY),
        { ...listed('13000000001', 0, T0 - 10 * DAY), segments: [square(0, 800)] },
      ],
      { heldBefore },
    );
    const gain = store.getState().gain;
    expect(gain).toMatchObject({ runs: 1, ids: ['strava:13000000001'] });
    // 800 × 800 less 600 × 600, against 600 × 600.
    expect(gain!.areaM2 / one).toBeCloseTo(28 / 36, 1);
  });

  /** What the map loses when these runs are taken away again: what they really added. */
  async function reallyAdded(runs: string[]): Promise<number> {
    const withThem = area();
    await actions.removeActivities(runs, false);
    await actions.territorySettled();
    return withThem - area();
  }

  it('announce a new run that lies apart, however the routes that come back overlap each other', async () => {
    // Two regular routes that overlap, and a file whose run is deleted while they are away:
    // the map is smaller after the sync than it was before the clear-out.
    await fromFile([recorded('own.gpx', 6000, T0 + 30 * DAY)], 'file');
    const regular = [listed('14000000001', 0), listed('14000000002', 300, T0 + DAY)];
    await sync(regular);
    const heldBefore = {
      ids: new Set(['strava:14000000001', 'strava:14000000002']),
      areaM2: store.getState().territory.areaM2,
    };
    await actions.removeActivities([...heldBefore.ids], false);
    await actions.removeActivities(['file:own.gpx']);
    store.setState({ gain: null });

    // The new run is older than both, three kilometres away, and smaller than the deleted one.
    const apart = { ...listed('13000000001', 0, T0 - 10 * DAY), segments: [square(-3000, 300)] };
    await sync([...regular, apart], { heldBefore });
    expect(area()).toBeLessThan(heldBefore.areaM2);
    const gain = store.getState().gain;
    expect(gain).toMatchObject({ runs: 1, ids: ['strava:13000000001'] });
    expect(Math.round(gain!.areaM2)).toBe(await reallyAdded(['strava:13000000001']));
  });

  it('do not announce a new run that goes round ground a file imported meanwhile already held', async () => {
    const heldBefore = await clearedAfterAWeek();
    await fromFile([recorded('mid.gpx', -3000, T0 + 30 * DAY)], 'file');
    store.setState({ gain: null });
    const shown = area();

    // Older than the file's run, and the very same square: it is credited with that ground now.
    await sync(
      [
        listed('14000000001', 0),
        listed('14000000002', 2000, T0 + DAY),
        listed('13000000001', -3000, T0 - 10 * DAY),
      ],
      { heldBefore },
    );
    expect(store.getState().contributions.get('strava:13000000001')?.gainedM2).toBeGreaterThan(
      100_000,
    );
    expect(store.getState().gain).toBeNull();
    // Finding that out left the map as it is, on screen and at the next start.
    const page = area();
    expect(Math.abs(page - (shown + heldBefore.areaM2))).toBeLessThan(2);
    await openApp();
    expect(area()).toBe(page);
    expect(await reallyAdded(['strava:13000000001'])).toBe(0);
  });

  it('count only what goes beyond a cleared run also when a file was imported meanwhile', async () => {
    const heldBefore = await clearedAfterAWeek();
    await fromFile([recorded('mid.gpx', 6000, T0 + 30 * DAY)], 'file');
    store.setState({ gain: null });
    await sync(
      [
        listed('14000000001', 0),
        listed('14000000002', 2000, T0 + DAY),
        { ...listed('13000000001', 0, T0 - 10 * DAY), segments: [square(0, 800)] },
      ],
      { heldBefore },
    );
    const gain = store.getState().gain;
    expect(gain).toMatchObject({ runs: 1, ids: ['strava:13000000001'] });
    // 800 × 800 less 600 × 600, against 600 × 600: the file's ground is no part of it.
    expect(gain!.areaM2 / (heldBefore.areaM2 / 2)).toBeCloseTo(28 / 36, 1);
    // A run added afterwards is merged into the map as it really is.
    await fromFile([recorded('later.gpx', 9000, T0 + 40 * DAY)], 'file');
    const page = area();
    expect(Math.round(gain!.areaM2)).toBe(await reallyAdded(['strava:13000000001']));
    expect(area()).toBeLessThan(page);
  });

  it('say nothing, and leave the map right, when a run is set aside while that is found out', async () => {
    const heldBefore = await clearedAfterAWeek();
    await fromFile([recorded('mid.gpx', 6000, T0 + 30 * DAY)], 'file');
    store.setState({ gain: null });
    // The moment the new run is on the map, and the engine is asked what the map would be
    // without it, the user sets the file's run aside.
    let aside: Promise<void> | null = null;
    const stop = store.subscribe(() => {
      if (aside || !store.getState().contributions.has('strava:13000000001')) return;
      aside = Promise.resolve().then(() =>
        actions.updateActivity('file:mid.gpx', { excluded: true }),
      );
    });
    await sync(
      [
        listed('14000000001', 0),
        listed('14000000002', 2000, T0 + DAY),
        { ...listed('13000000001', 0, T0 - 10 * DAY), segments: [square(0, 800)] },
      ],
      { heldBefore },
    );
    stop();
    await aside;
    await actions.territorySettled();
    expect(aside).not.toBeNull();
    expect(store.getState().gain).toBeNull();
    // The map is that of the three synced runs: the larger square, and the second route.
    const page = area();
    expect(page / (heldBefore.areaM2 / 2)).toBeCloseTo(64 / 36 + 1, 1);
    // Built from nothing at the next start, it is the same.
    await openApp();
    await actions.updateSettings({ loopParams: { ...store.getState().settings.loopParams } });
    await actions.territorySettled();
    expect(area()).toBe(page);
  });
});

describe('a synced run that came without its start or finish', () => {
  // Strava can leave the first and the last stretch of a run out of its line. The loop finder
  // reads such a run differently, so which ends are missing has to stay with the run wherever
  // it goes, and loops worked out without that knowledge are not its loops.
  const run = () => store.getState().activities[0]!;
  const loopsKey = () => store.getState().loops.get(run().id)!.key;
  const keyOf = (activity: Activity) =>
    loopCacheKey(activity, store.getState().settings.loopParams);

  it('is stored as one, through the engine, the database and a reload', async () => {
    await sync([{ ...listed('14000000001', 0), hiddenEnds: 'start' }]);
    expect(run().hiddenEnds).toBe('start');
    expect(loopsKey()).toBe(keyOf(run()));
    await openApp();
    expect(run().hiddenEnds).toBe('start');
    // The loops that were stored for it still count as its loops.
    expect(loopsKey()).toBe(keyOf(run()));
    const { hiddenEnds: _, ...whole } = run();
    expect(loopsKey()).not.toBe(keyOf(whole));
  });

  it('has its loops worked out again when a sync says something else about its ends', async () => {
    await sync([{ ...listed('14000000001', 0), hiddenEnds: 'start' }]);
    const before = loopsKey();
    // The same again: nothing to do.
    const same = await sync([{ ...listed('14000000001', 0), hiddenEnds: 'start' }]);
    expect(same).toMatchObject({ added: 0, replaced: 0 });
    expect(loopsKey()).toBe(before);
    // The same line, and now Strava says its finish is missing as well.
    const both = await sync([{ ...listed('14000000001', 0), hiddenEnds: 'both' }]);
    expect(both).toMatchObject({ added: 0, replaced: 1 });
    expect(run().hiddenEnds).toBe('both');
    expect(loopsKey()).not.toBe(before);
    expect(loopsKey()).toBe(keyOf(run()));
    // And now nothing: the run is one that came whole.
    const whole = await sync([listed('14000000001', 0)]);
    expect(whole).toMatchObject({ added: 0, replaced: 1 });
    expect(run()).not.toHaveProperty('hiddenEnds');
    expect(loopsKey()).toBe(keyOf(run()));
  });
});

describe('a start at which storage could not be opened', () => {
  /*
   * The database refuses to open when the app starts and works a moment later (a phone waking
   * up, another tab letting go). The page then knows nothing of the stored library. Whatever
   * happens next, nothing may be written over that library before it has been read.
   */
  let blocked = false;

  /** Start the app afresh while the database cannot be opened. */
  async function openAppBlind(): Promise<void> {
    const real = globalThis.indexedDB;
    blocked = true;
    vi.stubGlobal('indexedDB', {
      open: (...args: Parameters<IDBFactory['open']>) => {
        if (blocked) throw new Error('The browser did not open its storage in time.');
        return real.open(...args);
      },
      deleteDatabase: (name: string) => real.deleteDatabase(name),
      cmp: (a: unknown, b: unknown) => real.cmp(a, b),
    });
    vi.resetModules();
    await startEngine();
    store = await import('../store');
    actions = await import('../actions');
    await actions.init();
    expect(store.getState().storageError).not.toBeNull();
    expect(ids()).toEqual([]);
  }

  const three = () => [
    recorded('14000000001', 0),
    recorded('14000000002', 2000, T0 + DAY),
    recorded('14000000003', 4000, T0 + 2 * DAY),
  ];
  const excluded = () =>
    store
      .getState()
      .activities.filter((a) => a.excluded)
      .map((a) => a.id);

  it('"Try again" brings the stored library back instead of saving an empty page over it', async () => {
    await fromFile(three());
    await actions.updateActivity('strava:14000000002', { excluded: true });
    const before = area();

    await openAppBlind();
    blocked = false;
    expect(await actions.retrySaving()).toBe(true);
    await actions.territorySettled();
    expect(ids()).toHaveLength(3);
    expect(excluded()).toEqual(['strava:14000000002']);
    expect(area()).toBe(before);
    expect(store.getState().storageError).toBeNull();

    // And it is all still there at the next, ordinary start.
    await openApp();
    expect(ids()).toHaveLength(3);
    expect(excluded()).toEqual(['strava:14000000002']);
    expect(area()).toBe(before);
  });

  it('keeps what was decided about stored runs when the same files are added meanwhile', async () => {
    await fromFile(three());
    await actions.updateActivity('strava:14000000002', { excluded: true });
    await actions.updateActivity('strava:14000000003', { forceClose: true });
    const before = area();

    await openAppBlind();
    // The page is empty, so the user adds the files again, plus one new run.
    const summary = await fromFile([...three(), recorded('14000000004', 6000, T0 + 3 * DAY)]);
    expect(summary).toMatchObject({ added: 4 });
    expect(excluded()).toEqual([]);
    blocked = false;
    expect(await actions.retrySaving()).toBe(true);
    await actions.territorySettled();

    expect(ids()).toHaveLength(4);
    expect(excluded()).toEqual(['strava:14000000002']);
    expect(
      store
        .getState()
        .activities.filter((a) => a.forceClose)
        .map((a) => a.id),
    ).toEqual(['strava:14000000003']);
    expect(area()).toBeGreaterThan(before);
    await openApp();
    expect(ids()).toHaveLength(4);
    expect(excluded()).toEqual(['strava:14000000002']);
  });

  it('does not let a sync that ran against the empty page undo "Don’t count this run"', async () => {
    await sync([listed('14000000001', 0), listed('14000000002', 2000, T0 + DAY)], {
      cachedAt: T0,
    });
    await actions.updateActivity('strava:14000000002', { excluded: true });
    const before = area();

    await openAppBlind();
    // The automatic sync finds an empty page and fetches both runs again; storage works by now.
    blocked = false;
    const later = T0 + 3 * DAY;
    await sync([listed('14000000001', 0), listed('14000000002', 2000, T0 + DAY)], {
      cachedAt: later,
    });
    // Nobody presses anything: the merge follows by itself once the sync is done.
    await vi.waitFor(() => expect(store.getState().storageError).toBeNull(), { timeout: 60_000 });
    await actions.territorySettled();
    expect(ids()).toHaveLength(2);
    expect(excluded()).toEqual(['strava:14000000002']);
    expect(area()).toBe(before);
    // The copies are the fresh ones: the week they may be kept for starts again.
    for (const a of store.getState().activities) expect(a.cachedAt).toBe(later);

    await openApp();
    expect(excluded()).toEqual(['strava:14000000002']);
    expect(area()).toBe(before);
  });

  it('writes nothing at all while storage stays shut, and says so', async () => {
    await fromFile(three());
    await openAppBlind();
    await fromFile([recorded('14000000009', 8000, T0 + 5 * DAY)]);
    expect(await actions.retrySaving()).toBe(false);
    expect(store.getState().storageError).not.toBeNull();
    // What was stored is untouched: an ordinary start finds the three runs, not the one.
    blocked = false;
    await openApp();
    expect(ids()).toEqual(['strava:14000000001', 'strava:14000000002', 'strava:14000000003']);
  });

  /** Apple Health in the iPhone app hands over a workout it read by itself. */
  const fromHealth = (items: ParsedActivity[]) =>
    actions.ingestParsed(items, 'apple-health', {
      title: 'Apple Health',
      label: 'Reading',
      keepDeleted: true,
    });

  /** Storage answers again; wait until the page has taken the stored library in and saved. */
  async function storageBack(): Promise<void> {
    blocked = false;
    expect(await actions.retrySaving()).toBe(true);
    await actions.territorySettled();
  }

  it('takes down a banner about new ground when the runs turn out to be stored already', async () => {
    await fromFile(three());
    await openAppBlind();
    // The page is empty, so the user adds the files again: new ground, as far as the page knows.
    await fromFile(three());
    expect(store.getState().gain).toMatchObject({ runs: 3 });
    await storageBack();
    expect(ids()).toHaveLength(3);
    expect(store.getState().gain).toBeNull();
  });

  it('leaves the banner when nothing was stored', async () => {
    await openAppBlind();
    await fromFile(three());
    await storageBack();
    expect(store.getState().gain).toMatchObject({ runs: 3 });
  });

  it('takes the banner down when a run it names is left out as one that was deleted', async () => {
    // Nothing is stored but the note that the one run was deleted.
    await fromFile([recorded('14000000001', 0)]);
    await actions.removeActivities(['strava:14000000001']);
    expect((await stored()).runs).toEqual([]);

    await openAppBlind();
    await sync([
      listed('14000000001', 0),
      listed('14000000002', 2000, T0 + DAY),
      listed('14000000003', 4000, T0 + 2 * DAY),
    ]);
    expect(store.getState().gain).toMatchObject({ runs: 3 });
    expect(store.getState().gain!.ids).toContain('strava:14000000001');
    await storageBack();
    expect(ids()).toEqual(['strava:14000000002', 'strava:14000000003']);
    // "See it on the map" would have pointed at a run that is gone.
    expect(store.getState().gain).toBeNull();
  });

  it('takes the banner down when a run it names turns out to have been set aside', async () => {
    // A synced run was set aside and then cleared for being a week old: only the note is left.
    await sync([listed('14000000001', 0)], { cachedAt: T0 });
    await actions.updateActivity('strava:14000000001', { excluded: true });
    await actions.removeActivities(['strava:14000000001'], false);

    await openAppBlind();
    await sync([listed('14000000001', 0)]);
    expect(store.getState().gain).toMatchObject({ runs: 1, ids: ['strava:14000000001'] });
    await storageBack();
    expect(runs()).toEqual(['strava:14000000001 excluded summary synced']);
    expect(area()).toBe(0);
    expect(store.getState().gain).toBeNull();
  });

  describe('and a run that was deleted before', () => {
    it('is not brought back by the sync that ran while the page knew nothing of it', async () => {
      await fromFile([recorded('14000000001', 0), recorded('14000000002', 2000, T0 + DAY)]);
      await actions.removeActivities(['strava:14000000001']);
      const one = area();

      await openAppBlind();
      // The automatic sync runs against the empty page and fetches both; storage works by now.
      blocked = false;
      const summary = await sync([listed('14000000001', 0), listed('14000000002', 2000, T0 + DAY)]);
      expect(summary).toMatchObject({ added: 2 });
      await vi.waitFor(() => expect(store.getState().storageError).toBeNull(), { timeout: 5000 });
      await actions.territorySettled();
      expect(runs()).toEqual(['strava:14000000002 full']);
      expect(area()).toBe(one);
      expect((await stored()).runs).toEqual(['strava:14000000002 full']);

      // And it stays away: the note that it was deleted is still there for the next sync.
      await openApp();
      const next = await sync([listed('14000000001', 0), listed('14000000002', 2000, T0 + DAY)]);
      expect(next).toMatchObject({ added: 0, deleted: 1 });
      expect(runs()).toEqual(['strava:14000000002 full']);
      expect(area()).toBe(one);
    });

    it('is not brought back under the name Strava has for it either', async () => {
      await fromFile([recorded('morning.gpx', 0), recorded('other.gpx', 2000, T0 + DAY)], 'file');
      await actions.removeActivities(['file:morning.gpx']);
      const one = area();

      await openAppBlind();
      blocked = false;
      await sync([listed('14000000009', 0, T0 + 20_000)]);
      await vi.waitFor(() => expect(store.getState().storageError).toBeNull(), { timeout: 5000 });
      await actions.territorySettled();
      expect(runs()).toEqual(['file:other.gpx full']);
      expect(area()).toBe(one);
      expect((await stored()).runs).toEqual(['file:other.gpx full']);
    });

    it('is back when the user imported its file again meanwhile, and no longer noted as deleted', async () => {
      await fromFile([recorded('14000000001', 0), recorded('14000000002', 2000, T0 + DAY)]);
      await actions.removeActivities(['strava:14000000001']);

      await openAppBlind();
      await fromFile([recorded('14000000001', 0)]);
      await storageBack();
      expect(runs()).toEqual(['strava:14000000001 full', 'strava:14000000002 full']);
      const after = await stored();
      expect(after.runs).toEqual(['strava:14000000001 full', 'strava:14000000002 full']);
      expect(after.decisions).toEqual({});
    });

    it('is back as well when the sync fetched it first and its file was imported after', async () => {
      await fromFile([recorded('14000000001', 0), recorded('14000000002', 2000, T0 + DAY)]);
      await actions.removeActivities(['strava:14000000001']);

      await openAppBlind();
      await sync([listed('14000000001', 0), listed('14000000002', 2000, T0 + DAY)]);
      // The recorded route takes the place of the preview: the run is now here on purpose.
      await fromFile([recorded('14000000001', 0)]);
      await storageBack();
      expect(runs()).toEqual(['strava:14000000001 full', 'strava:14000000002 full']);
      expect((await stored()).decisions).toEqual({});
    });

    it('is back when Apple Health read it first and its file, imported after, was only a copy', async () => {
      await fromFile([recorded('14000000001', 0), recorded('14000000002', 2000, T0 + DAY)]);
      await actions.removeActivities(['strava:14000000001']);

      await openAppBlind();
      // Apple Health reads the workout with every point: the file that follows brings nothing
      // the page lacks, and is reported as already here.
      expect(await fromHealth([recorded('morning', 0, T0 + 20_000)])).toMatchObject({ added: 1 });
      expect(await fromFile([recorded('14000000001', 0)])).toMatchObject({
        added: 0,
        duplicates: 1,
      });
      await storageBack();
      expect(runs()).toEqual(['apple-health:morning full', 'strava:14000000002 full']);
      // It is no longer noted as deleted either, though it is here under another name.
      expect(await stored()).toEqual({
        runs: ['apple-health:morning full', 'strava:14000000002 full'],
        decisions: {},
      });
      await openApp();
      expect(runs()).toEqual(['apple-health:morning full', 'strava:14000000002 full']);
    });

    it('is back as well when a backup that holds it was restored after Apple Health read it', async () => {
      await fromFile([recorded('14000000001', 0), recorded('14000000002', 2000, T0 + DAY)]);
      const file = new File(
        [JSON.stringify({ app: 'rilling', version: 1, activities: store.getState().activities })],
        'rilling-backup.json',
      );
      await actions.removeActivities(['strava:14000000001']);

      await openAppBlind();
      await fromHealth([recorded('morning', 0, T0 + 20_000)]);
      await actions.restoreBackup(file);
      expect(store.getState().toasts.at(-1)?.text).toBe('1 run restored · 1 already here');
      await storageBack();
      expect(runs()).toEqual(['apple-health:morning full', 'strava:14000000002 full']);
    });

    it('stays deleted when Apple Health read it by itself and nobody asked for it', async () => {
      await fromFile([recorded('14000000001', 0), recorded('14000000002', 2000, T0 + DAY)]);
      await actions.removeActivities(['strava:14000000001']);

      await openAppBlind();
      await fromHealth([recorded('morning', 0, T0 + 20_000)]);
      // Another file is imported, which has nothing to do with the deleted run.
      await fromFile([recorded('14000000003', 4000, T0 + 2 * DAY)]);
      await storageBack();
      expect(runs()).toEqual(['strava:14000000002 full', 'strava:14000000003 full']);
    });

    it('stays deleted whatever was decided about the copy the sync fetched', async () => {
      await fromFile([recorded('14000000001', 0), recorded('14000000002', 2000, T0 + DAY)]);
      await actions.removeActivities(['strava:14000000001']);

      await openAppBlind();
      await sync([listed('14000000001', 0), listed('14000000002', 2000, T0 + DAY)]);
      await actions.updateActivity('strava:14000000001', { excluded: true });
      await storageBack();
      expect(runs()).toEqual(['strava:14000000002 full']);
      await openApp();
      const next = await sync([listed('14000000001', 0)]);
      expect(next).toMatchObject({ added: 0, deleted: 1 });
      expect(runs()).toEqual(['strava:14000000002 full']);
    });

    it('is forgotten when Strava was disconnected meanwhile, as a disconnect always forgets', async () => {
      await fromFile([recorded('14000000001', 0), recorded('14000000002', 2000, T0 + DAY)]);
      await actions.removeActivities(['strava:14000000001']);

      await openAppBlind();
      actions.forgetDeletedRuns('strava');
      await storageBack();
      expect((await stored()).decisions).toEqual({});
      // Connecting again starts from scratch: everything Strava lists comes in.
      await sync([listed('14000000001', 0), listed('14000000002', 2000, T0 + DAY)]);
      expect(ids()).toEqual(['strava:14000000001', 'strava:14000000002']);
    });
  });

  describe('and a run deleted meanwhile', () => {
    it('goes from the stored library as well, and a later sync leaves it out', async () => {
      await fromFile(three());
      await openAppBlind();
      await fromFile(three());
      await actions.removeActivities(['strava:14000000001']);
      await storageBack();
      expect(ids()).toEqual(['strava:14000000002', 'strava:14000000003']);
      await openApp();
      expect(ids()).toEqual(['strava:14000000002', 'strava:14000000003']);
      expect((await sync([listed('14000000001', 0)]))?.deleted).toBe(1);
    });

    it('goes also when the stored copy came from another file of the same workout', async () => {
      // Stored: the watch's own file. Added and deleted meanwhile: the same run from the export.
      await fromFile([recorded('morning.gpx', 0), recorded('other.gpx', 2000, T0 + DAY)], 'file');
      await openAppBlind();
      await fromFile([recorded('14000000009', 0, T0 + 20_000)]);
      await actions.removeActivities(['strava:14000000009']);
      await storageBack();
      expect(runs()).toEqual(['file:other.gpx full']);
      expect((await stored()).runs).toEqual(['file:other.gpx full']);
    });
  });

  describe('and a choice made meanwhile', () => {
    it('wins over what is stored about the run, and the run and the notes agree', async () => {
      await fromFile(three());
      const all = area();

      await openAppBlind();
      // The page is empty, so the user adds the files again and then decides about the runs.
      await fromFile(three());
      await actions.updateActivity('strava:14000000001', { forceClose: true });
      await actions.updateActivity('strava:14000000002', { excluded: true });
      await actions.updateActivity('strava:14000000003', { sport: 'ride' });
      await actions.territorySettled();
      const chosen = area();
      expect(chosen).toBeLessThan(all);
      await storageBack();

      const expected = [
        'strava:14000000001 closed full',
        'strava:14000000002 excluded full',
        'strava:14000000003 ride full',
      ];
      expect(runs()).toEqual(expected);
      expect(area()).toBe(chosen);
      const after = await stored();
      expect(after.runs).toEqual(expected);
      expect(after.decisions).toEqual({
        'strava:14000000001': { forceClose: true },
        'strava:14000000002': { excluded: true },
        'strava:14000000003': { sport: 'ride' },
      });
      await openApp();
      expect(runs()).toEqual(expected);
      expect(area()).toBe(chosen);
    });

    it('is not undone by the very press that made storage answer', async () => {
      await fromFile(three());
      await openAppBlind();
      await fromFile(three());
      // Storage works again, and the first thing to find that out is "Don’t count this run".
      blocked = false;
      await actions.updateActivity('strava:14000000002', { excluded: true });
      await vi.waitFor(() => expect(store.getState().storageError).toBeNull(), { timeout: 5000 });
      await actions.territorySettled();
      expect(excluded()).toEqual(['strava:14000000002']);
      const after = await stored();
      expect(after.runs).toContain('strava:14000000002 excluded full');
      expect(after.decisions).toEqual({ 'strava:14000000002': { excluded: true } });
    });

    it('holds for a synced run too, whichever copy of it is kept', async () => {
      await sync([listed('14000000001', 0), listed('14000000002', 2000, T0 + DAY)], {
        cachedAt: T0,
      });
      await openAppBlind();
      await sync([listed('14000000001', 0), listed('14000000002', 2000, T0 + DAY)], {
        cachedAt: T0 + DAY,
      });
      await actions.updateActivity('strava:14000000002', { excluded: true });
      await storageBack();
      expect(runs()).toEqual([
        'strava:14000000001 summary synced',
        'strava:14000000002 excluded summary synced',
      ]);
      expect((await stored()).decisions).toEqual({ 'strava:14000000002': { excluded: true } });
    });

    it('to count a run again wins over a stored "Don’t count this run"', async () => {
      await fromFile(three());
      await actions.updateActivity('strava:14000000002', { excluded: true });
      await actions.updateActivity('strava:14000000003', { forceClose: true });
      const all = area();

      await openAppBlind();
      await fromFile(three());
      // Set aside by mistake and counted again: the last word is that it counts.
      await actions.updateActivity('strava:14000000002', { excluded: true });
      await actions.updateActivity('strava:14000000002', { excluded: false });
      await storageBack();
      // What was not touched meanwhile stays as it was stored.
      expect(runs()).toEqual([
        'strava:14000000001 full',
        'strava:14000000002 full',
        'strava:14000000003 closed full',
      ]);
      expect(area()).toBeGreaterThan(all);
      expect((await stored()).runs).toEqual(runs());
    });
  });

  describe('and a copy that took a run’s place meanwhile', () => {
    it('keeps what was decided about the stored copy: giving way is not being deleted', async () => {
      await sync([listed('14000000001', 0), listed('14000000002', 2000, T0 + DAY)], {
        cachedAt: T0,
      });
      await actions.updateActivity('strava:14000000001', { excluded: true });
      const before = area();

      await openAppBlind();
      // The sync fetches the previews again, then the watch's file of the first run is imported.
      await sync([listed('14000000001', 0), listed('14000000002', 2000, T0 + DAY)], {
        cachedAt: T0 + DAY,
      });
      await fromFile([recorded('watch.gpx', 0, T0 + 5000)], 'file');
      expect(runs()).toEqual(['file:watch.gpx full', 'strava:14000000002 summary synced']);
      await storageBack();
      expect(runs()).toEqual(['file:watch.gpx excluded full', 'strava:14000000002 summary synced']);
      expect(area()).toBe(before);
      expect((await stored()).runs).toEqual(runs());
    });

    it('keeps it when a backup brought the better copy under the same name', async () => {
      await fromFile([recorded('14000000001', 0)]);
      const [full] = store.getState().activities;
      await actions.deleteEverything();
      await sync([listed('14000000001', 0)], { cachedAt: T0 });
      await actions.updateActivity('strava:14000000001', { forceClose: true });

      await openAppBlind();
      await sync([listed('14000000001', 0)], { cachedAt: T0 + DAY });
      // Something else is decided about the run meanwhile: both choices hold in the end.
      await actions.updateActivity('strava:14000000001', { sport: 'trail-run' });
      await actions.restoreBackup(
        new File(
          [JSON.stringify({ app: 'rilling', version: 1, activities: [full] })],
          'rilling-backup.json',
        ),
      );
      expect(runs()).toEqual(['strava:14000000001 trail-run full']);
      await storageBack();
      expect(runs()).toEqual(['strava:14000000001 closed trail-run full']);
      const after = await stored();
      expect(after.runs).toEqual(['strava:14000000001 closed trail-run full']);
      expect(after.decisions).toEqual({
        'strava:14000000001': { forceClose: true, sport: 'trail-run' },
      });
    });
  });

  it('shows the stored runs on the map and hears other tabs even when the first save fails', async () => {
    let channels = 0;
    class Channel {
      onmessage: (() => void) | null = null;
      constructor() {
        channels++;
      }
      postMessage(): void {}
      close(): void {}
    }
    vi.stubGlobal('BroadcastChannel', Channel);
    vi.stubGlobal('addEventListener', () => undefined);
    await fromFile(three());
    const before = area();

    await openAppBlind();
    channels = 0;
    await fromFile([recorded('14000000004', 6000, T0 + 3 * DAY)]);
    // Storage can be read again, but the first thing written to it is refused: it is full.
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (
      this: IDBObjectStore,
    ) {
      this.transaction.abort();
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    });
    blocked = false;
    expect(await actions.retrySaving()).toBe(false);
    await actions.territorySettled();
    // The list shows four runs, and so does the map.
    expect(ids()).toHaveLength(4);
    expect(store.getState().territory.contributions).toHaveLength(4);
    expect(area()).toBeGreaterThan(before);
    expect(channels).toBe(1);

    expect(await actions.retrySaving()).toBe(true);
    await openApp();
    expect(ids()).toHaveLength(4);
  });

  it('waits for a job that began while the stored runs were being read', async () => {
    // Stored: the recorded route of one run, closed by hand, and another run from a watch file.
    await fromFile([recorded('14000000001', 0)]);
    await fromFile([recorded('watch.gpx', 2000, T0 + DAY)], 'file');
    await actions.updateActivity('strava:14000000001', { forceClose: true });
    const before = await stored();

    // Reading what is stored takes a while (a large library on a phone that is waking up).
    let release = (): void => undefined;
    const slow = new Promise<void>((resolve) => (release = resolve));
    vi.doMock('../db', async () => {
      const real = await vi.importActual<typeof import('../db')>('../db');
      return {
        ...real,
        loadAll: async () => {
          const all = await real.loadAll();
          await slow;
          return all;
        },
      };
    });
    await openAppBlind();
    blocked = false;
    const retry = actions.retrySaving();
    // Meanwhile the automatic sync starts, against the page as it is: empty.
    const syncing = sync(
      [listed('14000000001', 0), listed('14000000002', 2000, T0 + DAY + 15_000)],
      { cachedAt: T0 + 3 * DAY },
    );
    release();
    // "Try again" could not finish, and says why: not that storage is refusing.
    expect(await retry).toBe(false);
    expect(store.getState().toasts.at(-1)?.text).toBe(
      'Still busy with the last job. Rilling tries to save again as soon as it is done.',
    );
    await syncing;
    await vi.waitFor(() => expect(store.getState().storageError).toBeNull(), { timeout: 5000 });
    await actions.territorySettled();
    // The preview did not overwrite the recorded route, and the watch's run is there once.
    expect(runs()).toEqual(before.runs);
    expect(await stored()).toEqual(before);
  });

  it('lets what is stored about a run win over what a backup restored meanwhile says', async () => {
    // At backup time the first run was set aside and a synced run was closed by hand.
    await fromFile([recorded('14000000001', 0)]);
    await sync([listed('14000000002', 2000, T0 + DAY)], { cachedAt: T0 });
    await actions.updateActivity('strava:14000000001', { excluded: true });
    await actions.updateActivity('strava:14000000002', { forceClose: true });
    const file = new File(
      [
        JSON.stringify({
          app: 'rilling',
          version: 1,
          activities: store.getState().activities.filter((a) => a.cachedAt === undefined),
          decisions: (await stored()).decisions,
        }),
      ],
      'rilling-backup.json',
    );
    // Since then the first run was closed by hand instead, and the synced run was set aside
    // before it was cleared for being a week old.
    await actions.updateActivity('strava:14000000001', { excluded: false, forceClose: true });
    await actions.updateActivity('strava:14000000002', { excluded: true, forceClose: false });
    await actions.removeActivities(['strava:14000000002'], false);
    const before = await stored();
    expect(before.runs).toEqual(['strava:14000000001 closed full']);

    await openAppBlind();
    await actions.restoreBackup(file);
    expect(runs()).toEqual(['strava:14000000001 excluded full']);
    await storageBack();
    expect(runs()).toEqual(before.runs);
    expect(await stored()).toEqual(before);
    // The synced run comes back as it was left here, not as the backup remembers it.
    await sync([listed('14000000002', 2000, T0 + DAY)], { cachedAt: T0 + DAY });
    expect(runs()).toContain('strava:14000000002 excluded summary synced');
  });

  describe('and a backup with choices, restored meanwhile', () => {
    /** A backup of the page as it is: the user's own runs and what was decided about them. */
    const backupNow = async () =>
      new File(
        [
          JSON.stringify({
            app: 'rilling',
            version: 1,
            activities: store.getState().activities.filter((a) => a.cachedAt === undefined),
            decisions: (await stored()).decisions,
          }),
        ],
        'rilling-backup.json',
      );

    it('gives them to stored runs nothing was decided about, as a restore always does', async () => {
      // The backup: two runs, the first set aside. Stored here: the same runs, nothing decided.
      const two = [recorded('14000000001', 0), recorded('14000000002', 2000, T0 + DAY)];
      await fromFile(two);
      await actions.updateActivity('strava:14000000001', { excluded: true });
      const file = await backupNow();
      await actions.deleteEverything();
      await fromFile(two);
      expect((await stored()).decisions).toEqual({});

      await openAppBlind();
      await actions.restoreBackup(file);
      await storageBack();
      const expected = {
        runs: ['strava:14000000001 excluded full', 'strava:14000000002 full'],
        decisions: { 'strava:14000000001': { excluded: true } },
      };
      expect(runs()).toEqual(expected.runs);
      // In particular no note that a choice was taken back: nobody took one back.
      expect(await stored()).toEqual(expected);

      // The same as restoring it with storage working, and restoring it again changes nothing.
      await actions.restoreBackup(file);
      await actions.territorySettled();
      expect(await stored()).toEqual(expected);
    });

    it('gives them to a stored preview as well, which the backup’s copy replaces', async () => {
      await fromFile([recorded('14000000001', 0)]);
      await actions.updateActivity('strava:14000000001', { excluded: true, sport: 'hike' });
      const file = await backupNow();
      await actions.deleteEverything();
      await sync([listed('14000000001', 0)], { cachedAt: T0 });
      expect((await stored()).decisions).toEqual({});

      await openAppBlind();
      await actions.restoreBackup(file);
      await storageBack();
      expect(runs()).toEqual(['strava:14000000001 excluded hike full']);
      expect(await stored()).toEqual({
        runs: ['strava:14000000001 excluded hike full'],
        decisions: { 'strava:14000000001': { excluded: true, sport: 'hike' } },
      });
    });

    /** A backup that holds the one stored run set aside; nothing was decided about it here. */
    async function backupSetsAside(): Promise<File> {
      await fromFile([recorded('14000000001', 0)]);
      await actions.updateActivity('strava:14000000001', { excluded: true });
      const file = await backupNow();
      await actions.deleteEverything();
      await fromFile([recorded('14000000001', 0)]);
      expect(await stored()).toEqual({ runs: ['strava:14000000001 full'], decisions: {} });
      return file;
    }
    const setAside = {
      runs: ['strava:14000000001 excluded full'],
      decisions: { 'strava:14000000001': { excluded: true } },
    };

    it('gives them to a stored run that Apple Health had read under its own name before the restore', async () => {
      const file = await backupSetsAside();
      await openAppBlind();
      // In the iPhone app this is the ordinary order: Health is read as the app opens.
      await fromHealth([recorded('morning', 0, T0 + 20_000)]);
      await actions.restoreBackup(file);
      expect(runs()).toEqual(['apple-health:morning full']);
      await storageBack();
      expect(runs()).toEqual(setAside.runs);
      expect(area()).toBe(0);
      expect(await stored()).toEqual(setAside);

      // As with storage working, where Health finds the run here already.
      await actions.deleteEverything();
      await fromFile([recorded('14000000001', 0)]);
      await fromHealth([recorded('morning', 0, T0 + 20_000)]);
      await actions.restoreBackup(file);
      expect(await stored()).toEqual(setAside);
    });

    it('gives them to it when the user had imported the watch’s file of the run before, and what was chosen by hand goes on top', async () => {
      const file = await backupSetsAside();
      await openAppBlind();
      await fromFile([recorded('watch.gpx', 0, T0 + 5000)], 'file');
      await actions.restoreBackup(file);
      await actions.updateActivity('file:watch.gpx', { forceClose: true });
      await storageBack();
      expect(runs()).toEqual(['strava:14000000001 excluded closed full']);
      expect(await stored()).toMatchObject({
        runs: ['strava:14000000001 excluded closed full'],
        decisions: { 'strava:14000000001': { excluded: true, forceClose: true } },
      });
    });

    it('gives them to a stored run of which the page held no copy at all', async () => {
      await backupSetsAside();
      // A backup made where the run was a synced one: it holds the note, not the run.
      const notes = new File(
        [
          JSON.stringify({
            app: 'rilling',
            version: 1,
            activities: [],
            decisions: setAside.decisions,
          }),
        ],
        'rilling-backup.json',
      );
      await openAppBlind();
      await actions.restoreBackup(notes);
      await storageBack();
      expect(runs()).toEqual(setAside.runs);
      expect(await stored()).toEqual(setAside);
    });

    it('does not pass on a choice that the backup’s copy of a run carries without a note of it', async () => {
      // With storage working such a copy is one that is here already, and is left out whole.
      const undecided = { runs: ['strava:14000000001 full'], decisions: {} };
      await fromFile([recorded('14000000001', 0)]);
      const file = new File(
        [
          JSON.stringify({
            app: 'rilling',
            version: 1,
            activities: store.getState().activities.map((a) => ({ ...a, excluded: true })),
          }),
        ],
        'rilling-backup.json',
      );
      await actions.restoreBackup(file);
      expect(await stored()).toEqual(undecided);

      await openAppBlind();
      await actions.restoreBackup(file);
      expect(runs()).toEqual(['strava:14000000001 excluded full']);
      await storageBack();
      expect(runs()).toEqual(undecided.runs);
      expect(await stored()).toEqual(undecided);
    });

    it('does not undo "Count this run" on a stored run that its copy replaces under another name', async () => {
      // The backup: the watch's file of a run, set aside.
      await fromFile([recorded('watch.gpx', 0, T0 + 5000)], 'file');
      await actions.updateActivity('file:watch.gpx', { excluded: true });
      const file = await backupNow();
      // Stored here: the preview of the same run from a sync, set aside and counted again.
      await actions.deleteEverything();
      await sync([listed('14000000001', 0)], { cachedAt: T0 });
      await actions.updateActivity('strava:14000000001', { excluded: true });
      await actions.updateActivity('strava:14000000001', { excluded: false });
      const before = area();
      expect(before).toBeGreaterThan(100_000);

      await openAppBlind();
      await actions.restoreBackup(file);
      await storageBack();
      expect(runs()).toEqual(['file:watch.gpx full']);
      expect(area()).toBe(before);
      // Restored once more with storage working, the backup still does not set the run aside.
      await actions.restoreBackup(file);
      await actions.territorySettled();
      expect(runs()).toEqual(['file:watch.gpx full']);
      expect((await stored()).runs).toEqual(['file:watch.gpx full']);
    });
  });

  it('"Delete all runs" meanwhile keeps what was decided about synced runs, as it always does', async () => {
    const connected = () =>
      store.setState({ strava: { ...store.getState().strava, connected: true } });
    connected();
    await sync([listed('14000000001', 0), listed('14000000002', 2000, T0 + DAY)], {
      cachedAt: T0,
    });
    await actions.updateActivity('strava:14000000002', { excluded: true });

    await openAppBlind();
    connected();
    await actions.deleteEverything();
    await storageBack();
    const after = await stored();
    expect(after.runs).toEqual([]);
    expect(after.decisions).toEqual({ 'strava:14000000002': { excluded: true } });
    // The next sync brings the runs back, and the one that was set aside still is.
    await sync([listed('14000000001', 0), listed('14000000002', 2000, T0 + DAY)], {
      cachedAt: T0,
    });
    expect(runs()).toEqual([
      'strava:14000000001 summary synced',
      'strava:14000000002 excluded summary synced',
    ]);
  });

  it('"Delete all runs" meanwhile does not lose what was chosen by hand just before it', async () => {
    const connected = () =>
      store.setState({ strava: { ...store.getState().strava, connected: true } });
    const both = () => [listed('14000000001', 0), listed('14000000002', 2000, T0 + DAY)];
    connected();
    // Stored: the first run closed by hand, the second set aside and its type corrected.
    await sync(both(), { cachedAt: T0 });
    await actions.updateActivity('strava:14000000001', { forceClose: true });
    await actions.updateActivity('strava:14000000002', { excluded: true, sport: 'hike' });

    await openAppBlind();
    connected();
    await sync(both(), { cachedAt: T0 + DAY });
    // "Count this run" on the second run, then "Delete all runs".
    await actions.updateActivity('strava:14000000002', { excluded: false });
    await actions.deleteEverything();
    await storageBack();
    const after = await stored();
    expect(after.runs).toEqual([]);
    // The newer word about the second run on top of what was stored; the first run untouched.
    expect(after.decisions).toEqual({
      'strava:14000000001': { forceClose: true },
      'strava:14000000002': { sport: 'hike' },
    });
    await sync(both(), { cachedAt: T0 + 2 * DAY });
    expect(runs()).toEqual([
      'strava:14000000001 closed summary synced',
      'strava:14000000002 hike summary synced',
    ]);
  });

  it('"Delete all runs" meanwhile forgets a choice made before it when Strava is not connected', async () => {
    await sync([listed('14000000001', 0)], { cachedAt: T0 });
    await actions.updateActivity('strava:14000000001', { excluded: true });

    await openAppBlind();
    await sync([listed('14000000001', 0)], { cachedAt: T0 + DAY });
    await actions.updateActivity('strava:14000000001', { forceClose: true });
    await actions.deleteEverything();
    await storageBack();
    expect(await stored()).toEqual({ runs: [], decisions: {} });
  });

  it('does not take the settings of a backup restored meanwhile: the app is unread, not empty', async () => {
    await fromFile(three());
    const file = new File(
      [
        JSON.stringify({
          app: 'rilling',
          version: 1,
          activities: store.getState().activities,
          settings: {
            ...store.getState().settings,
            units: 'imperial',
            countedSports: ['walk'],
            loopParams: { gapM: 40, finishSnapM: 0, minAreaM2: 25_000 },
          },
        }),
      ],
      'rilling-backup.json',
    );
    actions.updateSettings({ units: 'metric', countedSports: ['run', 'trail-run', 'hike'] });
    await actions.territorySettled();
    const settings = store.getState().settings;
    const before = area();
    expect(before).toBeGreaterThan(600_000);

    await openAppBlind();
    await actions.restoreBackup(file);
    await storageBack();
    expect(store.getState().settings).toEqual(settings);
    expect(JSON.parse(localStorage.getItem('rilling.settings.v1')!)).toEqual(settings);
    expect(ids()).toHaveLength(3);
    expect(area()).toBe(before);
  });

  describe('and the settings of a backup restored onto the empty page', () => {
    const storedSettings = () =>
      JSON.parse(localStorage.getItem('rilling.settings.v1')!) as unknown;
    const two = () => [recorded('14000000001', 0), recorded('14000000002', 2000, T0 + DAY)];

    /**
     * A backup of two runs, made where runs count and distances are in miles. On this device
     * only hikes count, so the two runs claim no ground under its own settings.
     */
    async function backupFromElsewhere(): Promise<File> {
      await fromFile(two());
      const file = new File(
        [
          JSON.stringify({
            app: 'rilling',
            version: 1,
            activities: store.getState().activities,
            settings: { ...store.getState().settings, units: 'imperial', countedSports: ['run'] },
          }),
        ],
        'rilling-backup.json',
      );
      await actions.deleteEverything();
      actions.updateSettings({ units: 'metric', countedSports: ['hike'] });
      return file;
    }
    const theirs = { units: 'imperial', countedSports: ['run'] };
    const mine = { units: 'metric', countedSports: ['hike'] };

    it('are in use at once, and stored once the app is known to hold no runs', async () => {
      const file = await backupFromElsewhere();
      await openAppBlind();
      await actions.restoreBackup(file);
      await actions.territorySettled();
      // The runs count as they did where the backup was made.
      expect(store.getState().settings).toMatchObject(theirs);
      expect(area()).toBeGreaterThan(600_000);
      // Nothing is stored yet: the app is not known to be empty.
      expect(storedSettings()).toMatchObject(mine);

      await storageBack();
      expect(store.getState().settings).toMatchObject(theirs);
      expect(storedSettings()).toEqual(store.getState().settings);
      expect(area()).toBeGreaterThan(600_000);
      await openApp();
      expect(store.getState().settings).toMatchObject(theirs);
      expect(area()).toBeGreaterThan(600_000);
    });

    it('stay in use when storage never opens, as in private browsing, and are not stored', async () => {
      const file = await backupFromElsewhere();
      await openAppBlind();
      await actions.restoreBackup(file);
      await actions.territorySettled();
      expect(await actions.retrySaving()).toBe(false);
      expect(store.getState().settings).toMatchObject(theirs);
      expect(area()).toBeGreaterThan(600_000);
      expect(storedSettings()).toMatchObject(mine);
    });

    it('give way to the stored ones when runs turn out to be stored, a change made meanwhile kept', async () => {
      const file = await backupFromElsewhere();
      // Unlike above, runs are stored here: a hike of the user's own.
      await fromFile([{ ...recorded('14000000003', 4000, T0 + 2 * DAY), sport: 'hike' }]);
      const hike = area();
      expect(hike).toBeGreaterThan(300_000);

      await openAppBlind();
      await actions.restoreBackup(file);
      expect(store.getState().settings).toMatchObject(theirs);
      // Changed by hand while the backup's settings are on trial: only the change is stored.
      actions.updateSettings({ mapTheme: 'light' });
      expect(store.getState().settings).toMatchObject({ ...theirs, mapTheme: 'light' });
      expect(storedSettings()).toMatchObject({ ...mine, mapTheme: 'light' });

      await storageBack();
      expect(store.getState().settings).toMatchObject({ ...mine, mapTheme: 'light' });
      expect(storedSettings()).toEqual(store.getState().settings);
      expect(ids()).toHaveLength(3);
      // Under the device's own settings only the hike claims ground, as before.
      expect(area()).toBe(hike);
    });

    const OWN_AGAIN =
      'Runs were already stored on this device, so its own settings are in use again, not the backup’s.';
    /** Everything the app has said so far, also what has faded since. */
    function everythingSaid(): string[] {
      const said: string[] = [];
      const seen = new Set<number>();
      store.subscribe(() => {
        for (const t of store.getState().toasts) {
          if (!seen.has(t.id)) said.push(t.text);
          seen.add(t.id);
        }
      });
      return said;
    }

    it('give way with a word of explanation, and only when they do give way', async () => {
      const file = await backupFromElsewhere();
      await fromFile([{ ...recorded('14000000003', 4000, T0 + 2 * DAY), sport: 'hike' }]);
      await openAppBlind();
      let said = everythingSaid();
      await actions.restoreBackup(file);
      await actions.territorySettled();
      expect(area()).toBeGreaterThan(600_000);
      await storageBack();
      // The map has just changed under the user's eyes: miles to kilometres, two runs' ground gone.
      expect(store.getState().settings).toMatchObject(mine);
      expect(said.filter((text) => text === OWN_AGAIN)).toHaveLength(1);

      // Nothing is said where the backup's settings stay: the app turns out to hold no runs.
      await actions.deleteEverything();
      await openAppBlind();
      said = everythingSaid();
      await actions.restoreBackup(file);
      await storageBack();
      expect(store.getState().settings).toMatchObject(theirs);
      expect(said).not.toContain(OWN_AGAIN);

      // Nor where runs are stored but the settings stored with them are the backup's own.
      await openAppBlind();
      said = everythingSaid();
      await actions.restoreBackup(file);
      await storageBack();
      expect(ids()).toHaveLength(2);
      expect(said).not.toContain(OWN_AGAIN);
    });

    it('take a banner about new ground down with them when they give way', async () => {
      const file = await backupFromElsewhere();
      await fromFile([{ ...recorded('14000000003', 4000, T0 + 2 * DAY), sport: 'hike' }]);
      await openAppBlind();
      await actions.restoreBackup(file);
      // The user starts over, and imports a run: under the backup's settings it counts.
      await actions.deleteEverything();
      await fromFile([recorded('14000000004', 6000, T0 + 3 * DAY)]);
      expect(store.getState().gain).toMatchObject({ runs: 1 });
      expect(area()).toBeGreaterThan(300_000);

      await storageBack();
      // Under this device's own settings only hikes count: the run claims nothing.
      expect(store.getState().settings).toMatchObject(mine);
      expect(ids()).toEqual(['strava:14000000004']);
      expect(area()).toBe(0);
      expect(store.getState().gain).toBeNull();
    });

    it('are kept when "Delete all runs" was used before the restore: the app was empty then', async () => {
      const file = await backupFromElsewhere();
      await fromFile([{ ...recorded('14000000003', 4000, T0 + 2 * DAY), sport: 'hike' }]);

      await openAppBlind();
      await actions.deleteEverything();
      await actions.restoreBackup(file);
      await storageBack();
      expect(ids()).toEqual(['strava:14000000001', 'strava:14000000002']);
      expect(store.getState().settings).toMatchObject(theirs);
      expect(storedSettings()).toEqual(store.getState().settings);
    });
  });
});

describe('two tabs open at once', () => {
  /*
   * Two tabs share one database, and each has its own picture of it in memory. A tab is told
   * when the other has stored something and reads the database again, but not in the middle of
   * its own work. Until it has, what it writes must not undo what the other tab wrote, and what
   * it reads must not undo what the user has done in it since the reading began.
   */
  interface Tab {
    actions: Actions;
    store: Store;
    /** The other tab says that it has stored something. */
    told(): void;
  }

  /** How many times the tabs have read the stored runs, and ways to make a read take long or fail. */
  let reads = 0;
  let slow: Promise<void> | null = null;
  let unreadable = false;

  /** Open the app as a tab that hears of the other tab's writes only when the test says so. */
  async function openTab(): Promise<Tab> {
    let hear: (() => void) | null = null;
    class Channel {
      set onmessage(listener: () => void) {
        hear = listener;
      }
      postMessage(): void {}
      close(): void {}
    }
    vi.stubGlobal('BroadcastChannel', Channel);
    vi.stubGlobal('addEventListener', () => undefined);
    vi.doMock('../db', async () => {
      const real = await vi.importActual<typeof import('../db')>('../db');
      return {
        ...real,
        loadAll: async () => {
          reads++;
          if (unreadable) throw new Error('The stored runs could not be read.');
          const all = await real.loadAll();
          if (slow) await slow;
          return all;
        },
      };
    });
    await openApp();
    return { actions, store, told: () => hear?.() };
  }

  beforeEach(() => {
    reads = 0;
    slow = null;
    unreadable = false;
  });

  it('keeps a run deleted in one tab deleted when the other, not yet up to date, notes a choice', async () => {
    const first = await openTab();
    await fromFile([recorded('14000000001', 0), recorded('14000000002', 2000, T0 + DAY)]);
    const second = await openTab();
    await second.actions.removeActivities(['strava:14000000001']);
    // The first tab has not read storage again (it is in the middle of a long import), still
    // shows both runs, and the user sets the other one aside there.
    expect(first.store.getState().activities).toHaveLength(2);
    await first.actions.updateActivity('strava:14000000002', { excluded: true });
    const after = await stored();
    expect(after.runs).toEqual(['strava:14000000002 excluded full']);
    expect(Object.keys(after.decisions).sort()).toEqual([
      'strava:14000000001',
      'strava:14000000002',
    ]);

    // So the deleted run still stays away at the next sync.
    await openApp();
    const summary = await sync([listed('14000000001', 0), listed('14000000002', 2000, T0 + DAY)]);
    expect(summary).toMatchObject({ added: 0, deleted: 1 });
    expect(runs()).toEqual(['strava:14000000002 excluded full']);
  });

  it('keeps it deleted as well when the other tab, not yet up to date, sets that very run aside', async () => {
    const first = await openTab();
    await fromFile([recorded('14000000001', 0), recorded('14000000002', 2000, T0 + DAY)]);
    const second = await openTab();
    await second.actions.removeActivities(['strava:14000000001']);
    const deleted = await stored();
    expect(deleted.runs).toEqual(['strava:14000000002 full']);
    // The first tab still shows the run, and the user presses "Don’t count this run" on it.
    await first.actions.updateActivity('strava:14000000001', { excluded: true });
    await vi.waitFor(() => expect(first.store.getState().job).toBeNull());
    // Neither the run nor the note that it was deleted is touched by that.
    expect(await stored()).toEqual(deleted);

    await openApp();
    const summary = await sync([listed('14000000001', 0), listed('14000000002', 2000, T0 + DAY)]);
    expect(summary).toMatchObject({ added: 0, deleted: 1 });
    expect(runs()).toEqual(['strava:14000000002 full']);
  });

  /** Storage refuses the runs, or the notes about them, for as long as `full` is set. */
  function refusing(what: 'runs' | 'notes'): { full: boolean } {
    const state = { full: true };
    const put = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      ...args: Parameters<IDBObjectStore['put']>
    ) {
      const hit =
        what === 'runs'
          ? this.name === 'activities'
          : this.name === 'kv' && args[1] === 'decisions';
      if (state.full && hit) {
        this.transaction.abort();
        throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      }
      return put.apply(this, args);
    });
    return state;
  }

  it('does not bring back what the other tab deleted when a save that failed here is made good', async () => {
    const first = await openTab();
    await fromFile([
      recorded('14000000001', 0),
      recorded('14000000002', 2000, T0 + DAY),
      recorded('14000000003', 4000, T0 + 2 * DAY),
    ]);
    const second = await openTab();
    await second.actions.removeActivities(['strava:14000000001']);
    await second.actions.updateActivity('strava:14000000002', { forceClose: true });

    // The first tab has read none of that. Storage is full for a moment while the user sets
    // the third run aside there: neither the run nor the note about it is saved.
    const storage = refusing('runs');
    await first.actions.updateActivity('strava:14000000003', { excluded: true });
    await vi.waitFor(() => expect(first.store.getState().storageError).not.toBeNull());
    storage.full = false;
    expect(await first.actions.retrySaving()).toBe(true);
    expect(first.store.getState().storageError).toBeNull();

    // Saved is what the first tab changed. What the other tab did since stands.
    const after = await stored();
    expect(after.runs).toEqual([
      'strava:14000000002 closed full',
      'strava:14000000003 excluded full',
    ]);
    expect(after.decisions).toMatchObject({
      'strava:14000000001': { removed: expect.anything() as unknown },
      'strava:14000000002': { forceClose: true },
      'strava:14000000003': { excluded: true },
    });
    // And the first tab reads storage again by itself: what it shows is what is saved.
    await vi.waitFor(
      () => expect(first.store.getState().activities.map(describeRun).sort()).toEqual(after.runs),
      { timeout: 10_000 },
    );

    await openApp();
    const summary = await sync([listed('14000000001', 0)]);
    expect(summary).toMatchObject({ added: 0, deleted: 1 });
    expect(runs()).toEqual(after.runs);
  });

  it('does not bring it back either when this tab read the stored runs late and its first save failed', async () => {
    await openTab();
    await fromFile([
      recorded('14000000001', 0),
      recorded('14000000002', 2000, T0 + DAY),
      recorded('14000000003', 4000, T0 + 2 * DAY),
    ]);
    // A tab is opened while the database cannot be opened, and a fourth run is imported there.
    const real = globalThis.indexedDB;
    let shut = true;
    vi.stubGlobal('indexedDB', {
      open: (...args: Parameters<IDBFactory['open']>) => {
        if (shut) throw new Error('The browser did not open its storage in time.');
        return real.open(...args);
      },
      deleteDatabase: (name: string) => real.deleteDatabase(name),
      cmp: (a: unknown, b: unknown) => real.cmp(a, b),
    });
    vi.doUnmock('../db');
    vi.resetModules();
    await startEngine();
    const late = { store: await import('../store'), actions: await import('../actions') };
    await late.actions.init();
    expect(late.store.getState().storageError).not.toBeNull();
    await late.actions.ingestParsed([recorded('14000000004', 6000, T0 + 3 * DAY)], 'strava', {
      title: 'Import',
      label: 'Reading files',
    });
    // The database opens, and the stored runs are merged with the page, but saving is refused.
    shut = false;
    const storage = refusing('runs');
    expect(await late.actions.retrySaving()).toBe(false);
    expect(late.store.getState().activities).toHaveLength(4);
    storage.full = false;
    // Before it is tried again, another tab deletes the first run.
    const other = await openTab();
    await other.actions.removeActivities(['strava:14000000001']);
    const deleted = await stored();
    expect(deleted.runs).toEqual(['strava:14000000002 full', 'strava:14000000003 full']);

    expect(await late.actions.retrySaving()).toBe(true);
    // Saved is the run this tab added. The page it merged before the deletion is not written
    // over what the other tab did since.
    const after = await stored();
    expect(after.runs).toEqual([...deleted.runs, 'strava:14000000004 full']);
    expect(after.decisions).toEqual(deleted.decisions);
    expect(late.store.getState().activities.map(describeRun).sort()).toEqual(after.runs);

    await openApp();
    expect(await sync([listed('14000000001', 0)])).toMatchObject({ added: 0, deleted: 1 });
    expect(runs()).toEqual(after.runs);
  });

  describe('and "Delete all runs" pressed in the other tab', () => {
    const files = () => [recorded('14000000001', 0), recorded('14000000002', 2000, T0 + DAY)];

    it('leaves no note of a choice made about a run in the tab that still showed it', async () => {
      const first = await openTab();
      await fromFile(files());
      const second = await openTab();
      await second.actions.deleteEverything();
      // The first tab has not read storage again, and the user sets a run aside there.
      expect(first.store.getState().activities).toHaveLength(2);
      await first.actions.updateActivity('strava:14000000001', { excluded: true });
      expect(await stored()).toEqual({ runs: [], decisions: {} });

      // So the run counts when its file is imported again: nothing is left of the old library.
      await openApp();
      await fromFile(files());
      expect(runs()).toEqual(['strava:14000000001 full', 'strava:14000000002 full']);
      expect((await stored()).decisions).toEqual({});
    });

    it('nor when that choice could not be saved at first and is made good afterwards', async () => {
      const first = await openTab();
      await fromFile(files());
      const storage = refusing('notes');
      await first.actions.updateActivity('strava:14000000002', { excluded: true });
      await vi.waitFor(() => expect(first.store.getState().storageError).not.toBeNull());
      storage.full = false;
      const second = await openTab();
      await second.actions.deleteEverything();

      expect(await first.actions.retrySaving()).toBe(true);
      expect(await stored()).toEqual({ runs: [], decisions: {} });
      await openApp();
      await fromFile(files());
      expect(runs()).toEqual(['strava:14000000001 full', 'strava:14000000002 full']);
    });

    it('still keeps what is chosen there about a synced run, for the day Strava lists it again', async () => {
      const first = await openTab();
      await sync([listed('14000000001', 0)], { cachedAt: T0 });
      const second = await openTab();
      await second.actions.deleteEverything();
      await first.actions.updateActivity('strava:14000000001', { excluded: true });
      expect(await stored()).toEqual({
        runs: [],
        decisions: { 'strava:14000000001': { excluded: true } },
      });

      await openApp();
      await sync([listed('14000000001', 0)]);
      expect(runs()).toEqual(['strava:14000000001 excluded summary synced']);
    });
  });

  it('notes a choice about a run whose first save is still under way, and then fails', async () => {
    await openTab();
    const storage = refusing('runs');
    // The choice is made the moment the run is on the page, before its save has ended.
    let chosen: Promise<void> | null = null;
    const stop = store.subscribe(() => {
      if (chosen || !store.getState().activities.length) return;
      chosen = Promise.resolve().then(() =>
        actions.updateActivity('strava:14000000001', { forceClose: true }),
      );
    });
    await fromFile([recorded('14000000001', 0)]);
    stop();
    await chosen;
    expect(store.getState().storageError).not.toBeNull();
    expect((await stored()).runs).toEqual([]);

    storage.full = false;
    expect(await actions.retrySaving()).toBe(true);
    // The run was not in storage when the choice was noted, but for no other tab's doing.
    expect(await stored()).toEqual({
      runs: ['strava:14000000001 closed full'],
      decisions: { 'strava:14000000001': { forceClose: true } },
    });
  });

  it('makes good everything a tab could not save: new runs, their loops, a choice, a deletion', async () => {
    await openTab();
    await fromFile([recorded('14000000001', 0), recorded('14000000002', 2000, T0 + DAY)]);
    const storage = refusing('runs');
    // Two files are imported and one of the new runs is set aside while nothing can be saved.
    await fromFile(
      [recorded('14000000003', 4000, T0 + 2 * DAY), recorded('watch.gpx', 6000)],
      'file',
    );
    await actions.updateActivity('file:14000000003', { excluded: true });
    await actions.removeActivities(['strava:14000000002']);
    expect(store.getState().storageError).not.toBeNull();
    expect((await stored()).runs).toEqual(['strava:14000000001 full']);
    const page = runs();
    const shown = area();
    expect(page).toEqual([
      'file:14000000003 excluded full',
      'file:watch.gpx full',
      'strava:14000000001 full',
    ]);

    storage.full = false;
    expect(await actions.retrySaving()).toBe(true);
    const after = await stored();
    expect(after.runs).toEqual(page);
    expect(after.decisions).toMatchObject({
      'file:14000000003': { excluded: true },
      'strava:14000000002': { removed: expect.anything() as unknown },
    });
    // The loops were saved with the runs: the next start has nothing to work out again.
    await openApp();
    expect(runs()).toEqual(page);
    expect(area()).toBe(shown);
    expect(store.getState().loops.size).toBe(3);
  });

  describe('says that everything shown is saved', () => {
    const SAVED = 'Storage is working again. Everything you see here is saved.';

    /** The runs the map counted at the moment the sentence was said. */
    let onMap: string[] | null = null;

    /** What the tab showed at the moment it said that everything shown is saved (null: not said). */
    function pageWhenSaid(tab: Tab): () => string[] | null {
      let page: string[] | null = null;
      onMap = null;
      tab.store.subscribe(() => {
        const state = tab.store.getState();
        if (page === null && state.toasts.some((t) => t.text === SAVED)) {
          page = state.activities.map(describeRun).sort();
          onMap = state.territory.contributions.map((c) => c.activityId).sort();
        }
      });
      return () => page;
    }

    /** Two tabs with three runs. The second deletes the first run; the first tab is not told. */
    async function oneBehind(): Promise<{ first: Tab; second: Tab }> {
      const first = await openTab();
      await fromFile([
        recorded('14000000001', 0),
        recorded('14000000002', 2000, T0 + DAY),
        recorded('14000000003', 4000, T0 + 2 * DAY),
      ]);
      const second = await openTab();
      await second.actions.removeActivities(['strava:14000000001']);
      return { first, second };
    }

    /** A choice made in the first tab while storage is full: the run is not saved. */
    async function failedSave(first: Tab): Promise<void> {
      const storage = refusing('runs');
      await first.actions.updateActivity('strava:14000000003', { excluded: true });
      await vi.waitFor(() => expect(first.store.getState().storageError).not.toBeNull());
      storage.full = false;
    }

    it('only once the page has been read again, when a later save sets the catch-up off', async () => {
      const { first } = await oneBehind();
      const said = pageWhenSaid(first);
      await failedSave(first);
      // The user goes on, and the next choice is saved. What was owed is saved after it, by
      // itself, while the territory is still being worked out for that choice.
      await first.actions.updateActivity('strava:14000000002', { forceClose: true });
      await vi.waitFor(() => expect(said()).not.toBeNull(), { timeout: 10_000 });
      // The run the other tab deleted was still on this page when the saving caught up. The
      // sentence waited for the page to be read again, and is true of what it then showed.
      expect(said()).toEqual((await stored()).runs);
      expect(said()).toEqual([
        'strava:14000000002 closed full',
        'strava:14000000003 excluded full',
      ]);
      // Of the map as well: the deleted run's ground had gone from it by then.
      expect(onMap).toEqual(['strava:14000000002']);
    });

    it('after one more read, not two, when "Try again" is pressed while that read was put off', async () => {
      const { first } = await oneBehind();
      const said = pageWhenSaid(first);
      await failedSave(first);
      // The next choice is saved and what was owed after it, while the territory is worked
      // out: the read that the sentence waits for is put off for a moment.
      await first.actions.updateActivity('strava:14000000002', { forceClose: true });
      expect(said()).toBeNull();
      const before = reads;
      // The user does not wait for it.
      expect(await first.actions.retrySaving()).toBe(true);
      await vi.waitFor(() => expect(said()).not.toBeNull(), { timeout: 10_000 });
      expect(reads - before).toBe(1);
      expect(said()).toEqual((await stored()).runs);
      // And the read that was put off is not made as well.
      await new Promise((resolve) => setTimeout(resolve, 900));
      expect(reads - before).toBe(1);
    });

    it('not while the page cannot be read again, and reads again by itself until it can', async () => {
      const { first } = await oneBehind();
      const said = pageWhenSaid(first);
      await failedSave(first);
      // Writing works again, reading does not just now.
      unreadable = true;
      expect(await first.actions.retrySaving()).toBe(true);
      expect(first.store.getState().storageError).toBeNull();
      expect(first.store.getState().activities).toHaveLength(3);
      expect(said()).toBeNull();
      unreadable = false;
      await vi.waitFor(() => expect(said()).not.toBeNull(), { timeout: 10_000 });
      expect(said()).toEqual(['strava:14000000002 full', 'strava:14000000003 excluded full']);
      expect(onMap).toEqual(['strava:14000000002']);
    });

    it('of the page as it is stored, also when nothing was owed and "Try again" is pressed', async () => {
      const { first } = await oneBehind();
      const said = pageWhenSaid(first);
      expect(first.store.getState().activities).toHaveLength(3);
      expect(await first.actions.retrySaving()).toBe(true);
      await vi.waitFor(() => expect(said()).not.toBeNull());
      expect(said()).toEqual(['strava:14000000002 full', 'strava:14000000003 full']);
      expect(onMap).toEqual(['strava:14000000002', 'strava:14000000003']);
    });
  });

  it('lets a choice stand on a run that was put back while its "deleted" note could not be dropped', async () => {
    await openTab();
    await fromFile([recorded('14000000001', 0), recorded('14000000002', 2000, T0 + DAY)]);
    await actions.removeActivities(['strava:14000000001']);
    // The file is imported again, on purpose. The run is saved, the change to the notes is not.
    const storage = refusing('notes');
    await fromFile([recorded('14000000001', 0)]);
    await vi.waitFor(() => expect(store.getState().storageError).not.toBeNull());
    expect((await stored()).decisions).toMatchObject({
      'strava:14000000001': { removed: expect.anything() as unknown },
    });
    storage.full = false;
    await actions.updateActivity('strava:14000000001', { excluded: true });
    await vi.waitFor(() => expect(store.getState().storageError).toBeNull());
    expect(await stored()).toEqual({
      runs: ['strava:14000000001 excluded full', 'strava:14000000002 full'],
      decisions: { 'strava:14000000001': { excluded: true } },
    });
  });

  it('keeps a deletion made after Strava was disconnected when the forgetting is saved late', async () => {
    await openTab();
    await fromFile([recorded('14000000001', 0), recorded('14000000002', 2000, T0 + DAY)]);
    await actions.removeActivities(['strava:14000000001']);
    // Strava is disconnected, which forgets the deleted run, but that cannot be saved.
    const storage = refusing('notes');
    actions.forgetDeletedRuns('strava');
    await vi.waitFor(() => expect(store.getState().storageError).not.toBeNull());
    storage.full = false;
    // The run deleted now is noted, and what was owed is saved after it.
    await actions.removeActivities(['strava:14000000002']);
    await vi.waitFor(() => expect(store.getState().storageError).toBeNull());
    expect(Object.keys((await stored()).decisions)).toEqual(['strava:14000000002']);
  });

  it('keeps a choice about a run that came back after Strava was disconnected, the forgetting unsaved', async () => {
    await openTab();
    await fromFile([recorded('14000000001', 0), recorded('14000000002', 2000, T0 + DAY)]);
    await actions.removeActivities(['strava:14000000001']);
    // Strava is disconnected and connected again, and the forgetting cannot be saved.
    const storage = refusing('notes');
    actions.forgetDeletedRuns('strava');
    await vi.waitFor(() => expect(store.getState().storageError).not.toBeNull());
    // The next sync brings the run back, and the user sets it aside. Storage still says
    // "deleted" about it at that moment: a note this tab has dropped, not news from another.
    await sync([listed('14000000001', 0), listed('14000000002', 2000, T0 + DAY)]);
    expect(await actions.retrySaving()).toBe(false);
    storage.full = false;
    await actions.updateActivity('strava:14000000001', { excluded: true });
    await vi.waitFor(() => expect(store.getState().storageError).toBeNull());
    expect((await stored()).decisions).toEqual({ 'strava:14000000001': { excluded: true } });
  });

  it('forgets every deleted run when Strava is disconnected, also one deleted in the other tab', async () => {
    const first = await openTab();
    await fromFile([recorded('14000000001', 0), recorded('14000000002', 2000, T0 + DAY)]);
    const second = await openTab();
    await second.actions.removeActivities(['strava:14000000001']);
    // The first tab has not read storage again when Strava is disconnected in it.
    first.actions.forgetDeletedRuns('strava');
    await vi.waitFor(async () => expect((await stored()).decisions).toEqual({}));

    // Connecting again starts from scratch: everything Strava lists comes in.
    await openApp();
    const summary = await sync([listed('14000000001', 0), listed('14000000002', 2000, T0 + DAY)]);
    expect(summary).toMatchObject({ added: 1 });
    expect(summary?.deleted ?? 0).toBe(0);
    expect(ids()).toEqual(['strava:14000000001', 'strava:14000000002']);
  });

  /** The other tab stored something: wait until this tab is in the middle of reading it. */
  async function readingAgain(tab: Tab): Promise<() => void> {
    let release = (): void => undefined;
    slow = new Promise<void>((resolve) => (release = resolve));
    const before = reads;
    tab.told();
    await vi.waitFor(() => expect(reads).toBe(before + 1), { timeout: 5000 });
    return () => {
      slow = null;
      release();
    };
  }

  /** Long enough for a read that was let go to be put on the page, or thrown away. */
  const applied = () => new Promise<void>((resolve) => setTimeout(resolve, 100));

  it('does not lose an import that began while storage was being read again', async () => {
    const tab = await openTab();
    await fromFile([recorded('14000000001', 0), recorded('14000000002', 2000, T0 + DAY)]);
    const release = await readingAgain(tab);
    // Meanwhile the user imports a file here.
    await fromFile([recorded('14000000003', 4000, T0 + 2 * DAY)]);
    const three = area();
    release();
    await applied();
    await actions.territorySettled();
    expect(ids()).toHaveLength(3);
    expect(area()).toBe(three);
    // What was read was out of date before it arrived: it is read once more, and then fits.
    const before = reads;
    await vi.waitFor(() => expect(reads).toBe(before + 1), { timeout: 5000 });
    await applied();
    await actions.territorySettled();
    expect(ids()).toHaveLength(3);
    expect(area()).toBe(three);
  });

  it('does not undo "Don’t count this run" pressed while storage was being read again', async () => {
    const tab = await openTab();
    await fromFile([recorded('14000000001', 0), recorded('14000000002', 2000, T0 + DAY)]);
    const release = await readingAgain(tab);
    await actions.updateActivity('strava:14000000002', { excluded: true });
    const one = area();
    release();
    await applied();
    await actions.territorySettled();
    expect(runs()).toEqual(['strava:14000000001 full', 'strava:14000000002 excluded full']);
    expect(area()).toBe(one);
  });

  it('still takes over what the other tab stored when nothing happened here meanwhile', async () => {
    const first = await openTab();
    await fromFile([recorded('14000000001', 0), recorded('14000000002', 2000, T0 + DAY)]);
    const both = area();
    const second = await openTab();
    await second.actions.updateActivity('strava:14000000002', { excluded: true });
    const release = await readingAgain(first);
    release();
    await applied();
    await first.actions.territorySettled();
    expect(first.store.getState().activities.filter((a) => a.excluded)).toHaveLength(1);
    expect(Math.round(first.store.getState().territory.areaM2)).toBeLessThan(both);
  });
});

describe('settings changed in another tab', () => {
  /*
   * Two tabs share the stored runs and loops, but each holds its own settings in memory. A tab
   * left on the old loop rules would find the other tab's loops out of date, work them out again
   * under its own rules and store those, and so would the other, in turns, without end.
   */
  type Listener = (event: { key: string | null }) => void;

  /** Start the app with a window that can be told of changes other tabs stored. */
  async function openAppListening(): Promise<Listener[]> {
    const heard: Listener[] = [];
    class Channel {
      onmessage: (() => void) | null = null;
      postMessage(): void {}
      close(): void {}
    }
    vi.stubGlobal('BroadcastChannel', Channel);
    vi.stubGlobal('addEventListener', (type: string, listener: Listener) => {
      if (type === 'storage') heard.push(listener);
    });
    await openApp();
    return heard;
  }

  it('are taken over, and the territory follows the new rules', async () => {
    const heard = await openAppListening();
    await fromFile([recorded('14000000001', 0), recorded('14000000002', 2000, T0 + DAY)]);
    expect(heard).toHaveLength(1);
    const before = area();
    expect(before).toBeGreaterThan(600_000);

    // The other tab switches runs off (only walks count) and stores that.
    const settings = store.getState().settings;
    localStorage.setItem(
      'rilling.settings.v1',
      JSON.stringify({ ...settings, countedSports: ['walk'] }),
    );
    heard[0]!({ key: 'rilling.settings.v1' });
    await actions.territorySettled();
    expect(store.getState().settings.countedSports).toEqual(['walk']);
    expect(area()).toBe(0);

    // Then it switches them on again and changes a loop rule.
    const rules = { ...settings.loopParams, gapM: 40 };
    expect(settings.loopParams.gapM).not.toBe(40);
    localStorage.setItem('rilling.settings.v1', JSON.stringify({ ...settings, loopParams: rules }));
    heard[0]!({ key: 'rilling.settings.v1' });
    await actions.territorySettled();
    expect(store.getState().settings.loopParams).toEqual(rules);
    expect(area()).toBeGreaterThan(600_000);
    // The loops this tab holds were found under the shared rules, not its old ones.
    const { activities, loops } = store.getState();
    for (const a of activities) {
      expect(loops.get(a.id)?.key.split(':')[1]).toBe(String(rules.gapM));
    }
  });

  it('are left alone when something else was stored, or nothing changed', async () => {
    const heard = await openAppListening();
    await fromFile([recorded('14000000001', 0)]);
    const settings = store.getState().settings;
    const before = area();
    heard[0]!({ key: 'rilling.strava.session' });
    heard[0]!({ key: 'rilling.settings.v1' });
    await actions.territorySettled();
    expect(store.getState().settings).toBe(settings);
    expect(area()).toBe(before);
    // A change that does not touch the territory (the units) is taken over without a rebuild.
    localStorage.setItem(
      'rilling.settings.v1',
      JSON.stringify({ ...settings, units: settings.units === 'metric' ? 'imperial' : 'metric' }),
    );
    const territory = store.getState().territory;
    heard[0]!({ key: null });
    expect(store.getState().settings.units).not.toBe(settings.units);
    expect(store.getState().territory).toBe(territory);
  });
});

describe('the first start after an update to the loop finder', () => {
  /** Rewrite what is stored as an earlier version of the loop finder left it. */
  async function ageStoredLoops(): Promise<void> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('rilling');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('open failed'));
    });
    const tx = db.transaction('loops', 'readwrite');
    const all = await new Promise<{ activityId: string; key: string }[]>((resolve, reject) => {
      const request = tx.objectStore('loops').getAll();
      request.onsuccess = () => resolve(request.result as { activityId: string; key: string }[]);
      request.onerror = () => reject(request.error ?? new Error('read failed'));
    });
    expect(all.length).toBeGreaterThan(0);
    for (const loops of all) tx.objectStore('loops').put({ ...loops, key: `1${loops.key}` });
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('write failed'));
    });
    db.close();
  }

  it('shows the territory as it last was while every loop is found again', async () => {
    await fromFile([recorded('14000000001', 0), recorded('14000000002', 2000, T0 + DAY)]);
    const before = area();
    expect(before).toBeGreaterThan(600_000);
    await ageStoredLoops();

    // As `openApp`, but looking at the page before the loops have been found again.
    vi.resetModules();
    await startEngine();
    store = await import('../store');
    actions = await import('../actions');
    // What the page shows at the moment it first has something to show.
    let first: { areaM2: number; runsWithLoops: number; current: number } | null = null;
    const stop = store.subscribe(() => {
      const s = store.getState();
      if (first || !s.ready) return;
      first = {
        areaM2: Math.round(s.territory.areaM2),
        runsWithLoops: s.territory.contributions.length,
        current: [...s.loops.values()].filter((l) => !l.key.startsWith('1')).length,
      };
    });
    await actions.init();
    stop();
    // No loop has been found again yet, and it is not "0 m², no loops yet" all the same: the
    // territory as it last was stays until the new one is ready.
    expect(first).toEqual({ areaM2: before, runsWithLoops: 2, current: 0 });

    await actions.territorySettled();
    expect(area()).toBe(before);
    for (const loops of store.getState().loops.values())
      expect(loops.key.startsWith('1')).toBe(false);
  });

  it('does not keep that old territory when the runs no longer claim anything', async () => {
    await fromFile([recorded('14000000001', 0)]);
    expect(area()).toBeGreaterThan(300_000);
    await ageStoredLoops();
    // Meanwhile runs were switched off altogether (in another tab, say).
    const settings = store.getState().settings;
    localStorage.setItem(
      'rilling.settings.v1',
      JSON.stringify({ ...settings, countedSports: ['walk'] }),
    );
    await openApp();
    expect(area()).toBe(0);
    expect(store.getState().territory.contributions).toHaveLength(0);
  });
});
