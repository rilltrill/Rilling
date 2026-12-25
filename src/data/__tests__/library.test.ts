import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ParsedActivity } from '../../core/types';

/*
 * Promises the app makes about the runs it keeps, tested with the real engine, the real store and
 * a real (in-memory) database:
 *
 *  - A run the user deleted stays deleted. While Strava is connected the next sync finds the
 *    same activity on Strava with no copy here; it must not put it back, and neither may a full
 *    copy of it in a later import. Restoring a backup that holds it, disconnecting Strava and
 *    "Delete all runs" are the ways to get it back.
 *  - Synced runs that were only cleared for being a week old and are then fetched again are not
 *    announced as new ground.
 *  - Restoring a backup keeps the choices made here since it was written.
 *  - Nothing is written before the stored runs were read: a start at which storage could not be
 *    opened must not overwrite what is there once it can.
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

beforeEach(async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('localStorage', new MemoryStorage());
  vi.stubGlobal('navigator', { language: 'en-GB', onLine: true, userAgent: 'test' });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await openApp();
});

afterEach(() => {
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
    actions.forgetDeletedRuns();
    await sync([listed('14000000001', 0)]);
    expect(ids()).toEqual(['strava:14000000001']);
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
    await vi.waitFor(() => expect(store.getState().storageError).toBeNull(), { timeout: 5000 });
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
