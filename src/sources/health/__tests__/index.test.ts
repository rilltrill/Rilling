import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appleWorkoutId } from '../../../core/parse/appleHealth';
import type { ParsedActivity } from '../../../core/types';
import type { HealthChanges, HealthRoute, HealthWorkout } from '../plugin';

// On a busy machine a test here can take many times longer than usual, so the limits on how long
// a test may run, and on how long it waits for something, are generous ones. A test that hangs
// still fails, only later.
vi.setConfig({ testTimeout: 120_000 });
const SOON = { timeout: 60_000, interval: 20 };

/*
 * The Apple Health reader of the iPhone app, tested with the real engine, the real store and a
 * real (in-memory) database. The stand-ins are the native plugin (a pretend Health app holding
 * workouts in the order they were saved) and the worker thread.
 *
 * Promises tested here:
 *  - Connecting reads the whole history, a page at a time, and reports it as one job.
 *  - Later reads ask only for what is new, and say nothing when there is nothing.
 *  - A read that fails or is stopped half-way carries on from where it got to.
 *  - A workout that came in through an export file earlier is recognised: one run, not two.
 *  - A run deleted here is not brought back, except by "Read everything again".
 *  - A workout that is in Health before its route is picked up once the route has arrived.
 *  - One route that cannot be read does not stand in the way of the workouts behind it.
 *  - The bookmark never gets ahead of what the app has safely stored.
 *  - Nothing of this happens outside the iPhone app.
 */

// ---------------------------------------------------------------------------------------------
// The engine in this thread (as in src/data/__tests__/library.test.ts)
// ---------------------------------------------------------------------------------------------

interface WorkerScope {
  onmessage: ((e: { data: unknown }) => void) | null;
  postMessage(event: unknown): void;
}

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
  const script: string = '../../../worker/engine.worker';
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

// ---------------------------------------------------------------------------------------------
// A pretend Health app
// ---------------------------------------------------------------------------------------------

const T0 = Date.UTC(2026, 9, 1, 7, 0, 0);
const DAY = 86_400_000;
const e7 = (degrees: number) => Math.round(degrees * 1e7);

/** A closed square of about 600 m a side, `eastM` metres east of a point in Munich. */
function square(eastM: number): { lat: number[]; lng: number[] } {
  const lat0 = 48.14;
  const lng0 = 11.56 + eastM / 74_300;
  const dLat = 600 / 111_320;
  const dLng = 600 / 74_300;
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

interface Saved {
  workout: HealthWorkout;
  route: HealthRoute | null;
}

let serial = 0;

/** An outdoor run round a square of its own, `n` days after T0 (or starting at `over.start`). */
function outdoorRun(n: number, over: Partial<HealthWorkout> = {}): Saved {
  const start = over.start ?? T0 + n * DAY;
  const shape = square(n * 2000);
  return {
    workout: {
      id: `RUN-${++serial}`,
      type: 'HKWorkoutActivityTypeRunning',
      start,
      end: start + 20 * 60_000,
      durationS: 1200,
      distanceM: 2400,
      ...over,
    },
    route: {
      segments: [
        {
          lat: shape.lat.map(e7),
          lng: shape.lng.map(e7),
          time: shape.lat.map((_, i) => start + i * 10_000),
        },
      ],
    },
  };
}

/** A session without a route: a swim, yoga, a treadmill run. */
function session(n: number, type: string, over: Partial<HealthWorkout> = {}): Saved {
  const start = T0 + n * DAY + 12 * 3_600_000;
  return {
    workout: { id: `S-${++serial}`, type, start, end: start + 30 * 60_000, ...over },
    route: null,
  };
}

class PretendHealth {
  /** In the order Health stored them. The bookmark is a position in this list. */
  saved: Saved[] = [];
  exists = true;
  calls: string[] = [];
  /** Set to make a call fail: by method name, or by workout id for `route`. */
  failing = new Map<string, unknown>();
  /** Runs before each route is handed over (to press Cancel at a chosen moment). */
  beforeRoute: ((id: string) => void) | null = null;
  /** What the app asked of the screen: true to stay on, false to lock again as usual. */
  awake: boolean[] = [];
  /** Workouts deleted in Health: reported with the next list, and their routes are "missing". */
  removed: string[] = [];
  /** Stands in for `changes` when set. */
  changesInstead: ((options: { anchor?: string; limit: number }) => HealthChanges) | null = null;

  plugin = {
    available: async () => {
      this.calls.push('available');
      return { available: this.exists };
    },
    requestAccess: async () => {
      this.calls.push('requestAccess');
      this.fail('requestAccess');
    },
    changes: async (options: { anchor?: string; limit: number }): Promise<HealthChanges> => {
      this.calls.push(`changes:${options.anchor ?? 'start'}`);
      this.fail('changes');
      if (this.changesInstead) return this.changesInstead(options);
      if (options.anchor !== undefined && !/^at-\d+$/.test(options.anchor)) {
        throw Object.assign(new Error('bad bookmark'), { code: 'bad-anchor' });
      }
      const from = options.anchor ? Number(options.anchor.slice(3)) : 0;
      const slice = this.saved.slice(from, from + options.limit);
      return {
        workouts: slice.map((s) => ({ ...s.workout })),
        deleted: [...this.removed],
        anchor: `at-${from + slice.length}`,
        more: slice.length >= options.limit,
      };
    },
    route: async (options: { id: string }): Promise<HealthRoute> => {
      this.calls.push(`route:${options.id}`);
      this.beforeRoute?.(options.id);
      this.fail(options.id);
      const found = this.saved.find((s) => s.workout.id === options.id);
      if (!found || this.removed.includes(options.id)) return { segments: [], missing: true };
      return structuredClone(found.route ?? { segments: [] });
    },
    keepAwake: async (options: { on: boolean }): Promise<void> => {
      this.awake.push(options.on);
    },
  };

  private fail(what: string): void {
    const err = this.failing.get(what);
    if (err !== undefined) throw err;
  }

  count(prefix: string): number {
    return this.calls.filter((c) => c.startsWith(prefix)).length;
  }
}

// ---------------------------------------------------------------------------------------------
// The app around it
// ---------------------------------------------------------------------------------------------

type Actions = typeof import('../../../data/actions');
type Store = typeof import('../../../data/store');
type HealthSource = typeof import('../index');

let actions: Actions;
let store: Store;
let source: HealthSource;
let health: PretendHealth;
let native = true;
/** What the app registered for coming back to the front. */
let onResume: (() => void) | null = null;
let onVisible: (() => void) | null = null;

const KEY = 'rilling.health.v1';
const stored = () => JSON.parse(localStorage.getItem(KEY) ?? '{}') as Record<string, unknown>;
const ids = () =>
  store
    .getState()
    .activities.map((a) => a.id)
    .sort();
const area = () => Math.round(store.getState().territory.areaM2);
const toasts = () => store.getState().toasts.map((t) => t.text);
const idOf = (s: Saved) => `apple-health:${appleWorkoutId(s.workout.start, s.workout.end)}`;

/** Load the app afresh over what is stored, as starting the app again does. */
async function openApp(): Promise<void> {
  vi.resetModules();
  onResume = null;
  onVisible = null;
  vi.doMock('../plugin', () => ({ Health: health.plugin }));
  vi.doMock('../../../data/platform', async (original) => ({
    ...(await original<typeof import('../../../data/platform')>()),
    isNative: () => native,
  }));
  vi.doMock('@capacitor/app', () => ({
    App: {
      addListener: async (event: string, listener: () => void) => {
        if (event === 'resume') onResume = listener;
        return { remove: async () => undefined };
      },
    },
  }));
  await startEngine();
  store = await import('../../../data/store');
  actions = await import('../../../data/actions');
  source = await import('../index');
  await actions.init();
  await actions.territorySettled();
  expect(store.getState().storageError).toBeNull();
  await source.initHealth();
}

beforeEach(async () => {
  serial = 0;
  native = true;
  health = new PretendHealth();
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('localStorage', new MemoryStorage());
  vi.stubGlobal('navigator', { language: 'en-GB', onLine: true, userAgent: 'test' });
  vi.stubGlobal('document', {
    visibilityState: 'visible',
    addEventListener: (event: string, listener: () => void) => {
      if (event === 'visibilitychange') onVisible = listener;
    },
  });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  await openApp();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.doUnmock('../plugin');
  vi.doUnmock('../../../data/platform');
  vi.doUnmock('@capacitor/app');
});

/** A history of `runs` outdoor runs with other sessions in between: 3 entries per run. */
function history(runs: number): Saved[] {
  const all: Saved[] = [];
  for (let n = 0; n < runs; n++) {
    all.push(outdoorRun(n));
    all.push(session(n, 'HKWorkoutActivityTypeSwimming'));
    all.push(session(n, 'HKWorkoutActivityTypeYoga'));
  }
  return all;
}

describe('connecting Apple Health', () => {
  it('offers Health in the app, not yet connected', () => {
    expect(store.getState().health).toMatchObject({
      available: true,
      connected: false,
      checking: false,
      lastCheckAt: null,
      seen: 0,
      withRoute: 0,
      outdoor: 0,
      error: null,
    });
    // Nothing is read before the user asks for it.
    expect(health.count('changes')).toBe(0);
    expect(health.count('requestAccess')).toBe(0);
  });

  it('reads the whole history page by page and reports it as one job', async () => {
    // 30 runs among 90 workouts: three pages of 40.
    health.saved = history(30);
    await source.connectHealth();

    expect(health.calls.filter((c) => c.startsWith('changes'))).toEqual([
      'changes:start',
      'changes:at-40',
      'changes:at-80',
    ]);
    expect(ids()).toEqual(
      health.saved
        .filter((s) => s.route)
        .map(idOf)
        .sort(),
    );
    expect(store.getState().activities.every((a) => a.source === 'apple-health')).toBe(true);
    expect(store.getState().activities.every((a) => a.sport === 'run')).toBe(true);

    const state = store.getState();
    expect(state.health).toMatchObject({
      connected: true,
      checking: false,
      seen: 90,
      withRoute: 30,
    });
    expect(state.health.lastCheckAt).not.toBeNull();
    expect(state.job).toBeNull();
    expect(stored()).toMatchObject({ connected: true, anchor: 'at-90', seen: 90, withRoute: 30 });

    // One report and one banner for the whole read, not one per page.
    expect(state.importReport).toMatchObject({
      title: 'Apple Health',
      summary: { added: 30, replaced: 0, duplicates: 0, withoutRoute: 0, cancelled: false },
    });
    expect(state.gain).toMatchObject({ runs: 30, imported: 30 });
    expect(Math.round(state.gain!.areaM2)).toBe(area());
    expect(area()).toBeGreaterThan(30 * 300_000);
    expect(toasts().at(-1)).toBe('Apple Health: 30 runs added');
  });

  it('asks iOS for permission before reading, and reads nothing when that fails', async () => {
    health.saved = history(2);
    health.failing.set(
      'requestAccess',
      Object.assign(new Error('Authorization denied'), { code: 'not-allowed' }),
    );
    await source.connectHealth();
    expect(health.count('changes')).toBe(0);
    expect(store.getState().health.connected).toBe(false);
    expect(store.getState().health.error).toMatch(/not allowed to read Apple Health/);
    expect(stored().connected).not.toBe(true);
  });

  it('counts a run without a route, and a treadmill run it never asks a route for', async () => {
    const bare = outdoorRun(1);
    bare.route = null;
    const treadmill = session(2, 'HKWorkoutActivityTypeRunning', { indoor: true });
    health.saved = [outdoorRun(0), bare, treadmill, session(3, 'HKWorkoutActivityTypeSwimming')];
    await source.connectHealth();

    expect(ids()).toEqual([idOf(health.saved[0]!)]);
    expect(health.calls).not.toContain(`route:${treadmill.workout.id}`);
    // The run without a route is worth a word; the treadmill and the swim are not runs to miss.
    expect(store.getState().importReport?.summary).toMatchObject({ added: 1, withoutRoute: 1 });
    // Two of the four were outdoor runs, which should have a route; one had.
    expect(store.getState().health).toMatchObject({ seen: 4, withRoute: 1, outdoor: 2 });
    expect(toasts().at(-1)).toBe('Apple Health: 1 run added · 1 without a GPS route');
  });

  it('takes in a kind it has no name for as another sport, never as a run', async () => {
    // A fast downhill ski day with a route: guessed from the pace it would pass for a ride.
    const ski = outdoorRun(0, { type: 'HKWorkoutActivityTypeDownhillSkiing' });
    health.saved = [ski];
    await source.connectHealth();
    expect(store.getState().activities.map((a) => a.sport)).toEqual(['other']);
  });

  it('leaves out what the native side sends that is not a workout', async () => {
    health.saved = [outdoorRun(0)];
    const real = health.plugin.changes;
    health.plugin.changes = async (options) => {
      const page = await real(options);
      return { ...page, workouts: [null, { id: 7 }, ...page.workouts] as HealthWorkout[] };
    };
    await source.connectHealth();
    expect(ids()).toHaveLength(1);
    expect(store.getState().health.error).toBeNull();
  });

  it('says so when Health shows no workouts at all', async () => {
    await source.connectHealth();
    expect(store.getState().health).toMatchObject({ connected: true, seen: 0 });
    expect(store.getState().health.lastCheckAt).not.toBeNull();
    expect(toasts().at(-1)).toMatch(/showed Rilling no workouts/);
    // Nothing happened that deserves a report.
    expect(store.getState().importReport).toBeNull();
  });
});

describe('reading again', () => {
  beforeEach(async () => {
    health.saved = history(3);
    await source.connectHealth();
    health.calls = [];
    store.setState({ gain: null, importReport: null, toasts: [] });
  });

  it('asks only for what was saved since, and says when there is nothing', async () => {
    const before = area();
    await source.checkHealth();
    expect(health.calls).toEqual(['requestAccess', 'changes:at-9']);
    expect(area()).toBe(before);
    expect(store.getState().importReport).toBeNull();
    expect(store.getState().gain).toBeNull();
    expect(toasts()).toEqual(['Apple Health: nothing new.']);
  });

  it('says nothing at all when the app looked by itself and found nothing', async () => {
    await source.checkHealth({ quiet: true });
    expect(health.calls).toEqual(['requestAccess', 'changes:at-9']);
    expect(toasts()).toEqual([]);
    expect(store.getState().importReport).toBeNull();
  });

  it('brings in a new run and announces the ground it added', async () => {
    const before = area();
    const fresh = outdoorRun(40);
    health.saved.push(fresh);
    await source.checkHealth({ quiet: true });

    expect(health.calls).toEqual(['requestAccess', 'changes:at-9', `route:${fresh.workout.id}`]);
    expect(ids()).toContain(idOf(fresh));
    expect(area()).toBeGreaterThan(before);
    expect(store.getState().gain).toMatchObject({ runs: 1, imported: 1, ids: [idOf(fresh)] });
    expect(toasts()).toEqual(['Apple Health: 1 run added']);
    expect(stored()).toMatchObject({ anchor: 'at-10', seen: 10, withRoute: 4 });
  });

  it('remembers where it was across a restart of the app', async () => {
    await openApp();
    expect(store.getState().health).toMatchObject({ connected: true, seen: 9, withRoute: 3 });
    expect(ids()).toHaveLength(3);
  });

  it('does not bring back a run that was deleted here', async () => {
    const [first] = ids();
    await actions.removeActivities([first!]);
    const after = area();

    // The bookmark is lost (as after restoring an older state of the app): everything is listed
    // again, and the deleted run is recognised and left out.
    localStorage.setItem(KEY, JSON.stringify({ connected: true, seen: 0, withRoute: 0 }));
    await source.checkHealth();
    expect(ids()).not.toContain(first);
    expect(area()).toBe(after);
    expect(store.getState().importReport?.summary).toMatchObject({
      added: 0,
      duplicates: 2,
      deleted: 1,
    });
  });

  it('brings a deleted run back with "Read everything again", and doubles nothing', async () => {
    const all = ids();
    const whole = area();
    await actions.removeActivities([all[0]!]);
    expect(area()).toBeLessThan(whole);

    await source.rereadHealth();
    expect(health.calls.filter((c) => c.startsWith('changes'))).toEqual(['changes:start']);
    expect(ids()).toEqual(all);
    expect(area()).toBe(whole);
    expect(store.getState().importReport?.summary).toMatchObject({ added: 1, duplicates: 2 });
    // The counts start again with the read, they are not added on top.
    expect(store.getState().health).toMatchObject({ seen: 9, withRoute: 3 });
  });

  it('keeps the runs after disconnecting, and stops reading', async () => {
    source.disconnectHealth();
    expect(store.getState().health.connected).toBe(false);
    expect(ids()).toHaveLength(3);
    health.saved.push(outdoorRun(40));
    await source.checkHealth();
    expect(health.calls).toEqual([]);
    expect(ids()).toHaveLength(3);
    // Connecting again carries on from the bookmark: only the new run is fetched.
    await source.connectHealth();
    expect(health.calls.filter((c) => c.startsWith('changes'))).toEqual(['changes:at-9']);
    expect(ids()).toHaveLength(4);
  });
});

describe('one run, whichever road it came in by', () => {
  it('recognises a workout that an export file brought earlier', async () => {
    const run = outdoorRun(0);
    // The same workout as the export importer hands it over: named by its start and end.
    const shape = square(0);
    const fromExport: ParsedActivity = {
      sourceId: appleWorkoutId(run.workout.start, run.workout.end),
      sport: 'run',
      startTime: run.workout.start,
      segments: [{ ...shape, time: shape.lat.map((_, i) => run.workout.start / 1000 + i * 10) }],
      detail: 'full',
    };
    await actions.ingestParsed([fromExport], 'apple-health', {
      title: 'Import',
      label: 'Reading files',
    });
    expect(ids()).toEqual([idOf(run)]);
    const before = area();

    health.saved = [run];
    await source.connectHealth();
    expect(ids()).toEqual([idOf(run)]);
    expect(area()).toBe(before);
    expect(store.getState().importReport?.summary).toMatchObject({ added: 0, duplicates: 1 });
    expect(toasts().at(-1)).toBe('Apple Health: nothing new.');
  });
});

describe('a read that does not get through', () => {
  beforeEach(() => {
    health.saved = history(30);
  });

  it('keeps what it had, says what went wrong, and carries on from there next time', async () => {
    // The 50th workout is in the second page.
    const stumble = health.saved[49]!.workout.id.startsWith('S-') ? 48 : 49;
    const at = health.saved[stumble]!.workout.id;
    health.failing.set(at, Object.assign(new Error('Protected health data'), { code: 'locked' }));
    await source.connectHealth();

    const state = store.getState();
    expect(state.job).toBeNull();
    expect(state.health.checking).toBe(false);
    expect(state.health.error).toMatch(/while the iPhone is locked/);
    expect(toasts().at(-1)).toMatch(/while the iPhone is locked/);
    // The first page is in and its bookmark kept; the page that failed is not.
    expect(stored()).toMatchObject({ connected: true, anchor: 'at-40', seen: 40 });
    expect(stored().lastCheckAt).toBeUndefined();
    const firstPage = health.saved.slice(0, 40).filter((s) => s.route);
    expect(ids()).toEqual(firstPage.map(idOf).sort());
    expect(state.importReport?.summary).toMatchObject({ added: firstPage.length });

    health.failing.clear();
    health.calls = [];
    await source.checkHealth();
    expect(health.calls.filter((c) => c.startsWith('changes'))).toEqual([
      'changes:at-40',
      'changes:at-80',
    ]);
    expect(ids()).toHaveLength(30);
    expect(store.getState().health).toMatchObject({ seen: 90, withRoute: 30, error: null });
    expect(store.getState().importReport?.summary).toMatchObject({
      added: 30 - firstPage.length,
      duplicates: 0,
    });
  });

  it('stops at once when Cancel is pressed during the first page, keeping nothing half-read', async () => {
    let routes = 0;
    health.beforeRoute = () => {
      if (++routes === 5) actions.cancelJob();
    };
    await source.connectHealth();
    expect(routes).toBe(5);
    expect(store.getState().job).toBeNull();
    expect(ids()).toEqual([]);
    expect(stored().anchor).toBeUndefined();
    expect(store.getState().importReport).toBeNull();
    expect(toasts().at(-1)).toBe('Stopped. Rilling carries on from here next time.');
  });

  it('stops when Cancel is pressed between two routes and picks the page up again later', async () => {
    let routes = 0;
    health.beforeRoute = () => {
      // Half-way through the second page (a route is asked for with every outdoor workout).
      if (++routes === 60) actions.cancelJob();
    };
    await source.connectHealth();

    expect(store.getState().job).toBeNull();
    expect(stored()).toMatchObject({ anchor: 'at-40' });
    expect(stored().lastCheckAt).toBeUndefined();
    expect(store.getState().health.error).toBeNull();
    const firstPage = health.saved.slice(0, 40).filter((s) => s.route).length;
    expect(ids()).toHaveLength(firstPage);
    expect(store.getState().importReport?.summary).toMatchObject({
      added: firstPage,
      cancelled: true,
    });
    expect(toasts().at(-1)).toBe(`Apple Health: ${firstPage} runs added · stopped early`);

    health.beforeRoute = null;
    await source.checkHealth();
    expect(ids()).toHaveLength(30);
    expect(stored()).toMatchObject({ anchor: 'at-90', seen: 90, withRoute: 30 });
  });

  it('explains a bookmark Health no longer accepts', async () => {
    localStorage.setItem(KEY, JSON.stringify({ connected: true, anchor: 'garbage' }));
    await openApp();
    // The app looked by itself at the start: no toast for that, but the card says it.
    expect(toasts()).toEqual([]);
    expect(store.getState().health.error).toMatch(/lost its place in Apple Health/);
    // "Read everything again" is the way out.
    await source.rereadHealth();
    expect(store.getState().health.error).toBeNull();
    expect(ids()).toHaveLength(30);
  });

  it('does not start while another job is running', async () => {
    localStorage.setItem(KEY, JSON.stringify({ connected: true }));
    actions.beginJob('Reading files');
    await source.checkHealth();
    expect(health.count('changes')).toBe(0);
    expect(toasts().at(-1)).toMatch(/Still busy/);
    expect(store.getState().job?.label).toBe('Reading files');
    actions.endJob();
  });
});

describe('looking by itself', () => {
  it('reads Health when the app starts, once connected', async () => {
    health.saved = history(2);
    localStorage.setItem(KEY, JSON.stringify({ connected: true }));
    await openApp();
    expect(ids()).toHaveLength(2);
    expect(toasts()).toEqual(['Apple Health: 2 runs added']);
  });

  it('reads again when the app comes back to the front, but not every few seconds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      health.saved = history(2);
      localStorage.setItem(KEY, JSON.stringify({ connected: true }));
      await openApp();
      expect(onResume).not.toBeNull();
      expect(onVisible).not.toBeNull();
      health.calls = [];

      // Back at once: the last read is seconds old.
      vi.setSystemTime(Date.now() + 5_000);
      onResume!();
      onVisible!();
      await vi.waitFor(() => expect(store.getState().job).toBeNull(), SOON);
      expect(health.count('changes')).toBe(0);

      // Back after a run.
      health.saved.push(outdoorRun(40));
      vi.setSystemTime(Date.now() + 45 * 60_000);
      onResume!();
      // Both signals arrive together on a real phone: one read, not two.
      onVisible!();
      await vi.waitFor(() => expect(ids()).toHaveLength(3), SOON);
      await vi.waitFor(() => expect(store.getState().health.checking).toBe(false), SOON);
      expect(health.count('changes')).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows no progress bar when it looks and finds nothing', async () => {
    health.saved = history(1);
    await source.connectHealth();
    const bars: string[] = [];
    const stop = store.subscribe(() => {
      const job = store.getState().job;
      if (job) bars.push(job.label);
    });
    await source.checkHealth({ quiet: true });
    expect(health.count('changes')).toBe(2);
    expect(bars).toEqual([]);
    // Asked for by hand, the bar is there from the start: something visibly happens.
    await source.checkHealth();
    expect(bars[0]).toBe('Reading Apple Health');
    stop();
  });

  it('puts the bar up as soon as Health has something, with a count that grows', async () => {
    health.saved = history(1);
    await source.connectHealth();
    health.saved.push(outdoorRun(40), outdoorRun(41));
    const bars: string[] = [];
    const stop = store.subscribe(() => {
      const job = store.getState().job;
      if (job && bars.at(-1) !== job.label) bars.push(job.label);
    });
    await source.checkHealth({ quiet: true });
    stop();
    expect(bars.slice(0, 3)).toEqual([
      'Reading Apple Health',
      'Reading Apple Health · 1 workout',
      'Reading Apple Health · 2 workouts',
    ]);
    expect(store.getState().job).toBeNull();
    expect(ids()).toHaveLength(3);
  });

  it('steps back when another job starts first, and reads once that job is done', async () => {
    health.saved = history(1);
    await source.connectHealth();
    const before = stored().anchor;
    health.saved.push(outdoorRun(40));
    health.calls = [];

    // While Health is still answering, the user starts an import.
    const real = health.plugin.changes;
    health.plugin.changes = async (options) => {
      const page = await real(options);
      if (health.count('changes') === 1) actions.beginJob('Reading files');
      return page;
    };
    await source.checkHealth({ quiet: true });
    // Nothing was taken in under the other job's feet, and the bookmark did not move.
    expect(store.getState().job?.label).toBe('Reading files');
    expect(ids()).toHaveLength(1);
    expect(stored().anchor).toBe(before);
    expect(store.getState().health.checking).toBe(false);
    expect(health.count('route')).toBe(0);

    actions.endJob();
    await vi.waitFor(() => expect(ids()).toHaveLength(2), SOON);
    await vi.waitFor(() => expect(store.getState().job).toBeNull(), SOON);
    expect(health.count('changes')).toBe(2);
    expect(toasts().at(-1)).toBe('Apple Health: 1 run added');
  });

  it('leaves Health alone for a while after a read that failed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      health.saved = history(2);
      health.failing.set('changes', new Error('nope'));
      localStorage.setItem(KEY, JSON.stringify({ connected: true }));
      await openApp();
      expect(store.getState().health.error).toMatch(/could not be read: nope/);
      // By itself, so no toast.
      expect(toasts()).toEqual([]);
      health.failing.clear();
      health.calls = [];

      vi.setSystemTime(Date.now() + 2 * 60_000);
      onResume!();
      await Promise.resolve();
      expect(health.count('changes')).toBe(0);

      vi.setSystemTime(Date.now() + 5 * 60_000);
      onResume!();
      await vi.waitFor(() => expect(ids()).toHaveLength(2), SOON);
      expect(store.getState().health.error).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('tries again at once after "the iPhone is locked": that is over when the app is back', async () => {
    health.saved = history(2);
    health.failing.set('changes', Object.assign(new Error('nope'), { code: 'locked' }));
    localStorage.setItem(KEY, JSON.stringify({ connected: true }));
    await openApp();
    expect(store.getState().health.error).toMatch(/while the iPhone is locked/);
    health.failing.clear();

    // The card says "Open Rilling again once it is unlocked", so opening it again must read.
    onResume!();
    await vi.waitFor(() => expect(ids()).toHaveLength(2), SOON);
    expect(store.getState().health.error).toBeNull();
  });

  it('waits for a running job to end before it reads', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      localStorage.setItem(KEY, JSON.stringify({ connected: true, lastCheckAt: Date.now() }));
      await openApp();
      // A fresh start looks, however recent the last read was.
      expect(health.count('changes')).toBe(1);
      health.calls = [];
      health.saved = history(1);

      vi.setSystemTime(Date.now() + 10 * 60_000);
      actions.beginJob('Reading files');
      onResume!();
      onResume!();
      await Promise.resolve();
      expect(health.count('changes')).toBe(0);
      actions.endJob();
      await vi.waitFor(() => expect(ids()).toHaveLength(1), SOON);
      expect(health.count('changes')).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a workout that is in Health before its route', () => {
  /** A run that ended twenty minutes ago; its route is held back until `arrive()`. */
  function justFinished(n = 0): { saved: Saved; arrive(): void } {
    const start = Date.now() - 40 * 60_000 - n * 3_600_000;
    const saved = outdoorRun(n, { start, end: start + 20 * 60_000 });
    const route = saved.route;
    saved.route = null;
    return { saved, arrive: () => (saved.route = route) };
  }

  it('waits for the route instead of filing the run as one without, and takes it in when it comes', async () => {
    const late = justFinished();
    health.saved = [outdoorRun(1), late.saved];
    await source.connectHealth();

    // The older run is in; the fresh one is neither in nor written off.
    expect(ids()).toEqual([idOf(health.saved[0]!)]);
    expect(store.getState().importReport?.summary).toMatchObject({ added: 1, withoutRoute: 0 });
    expect(store.getState().health).toMatchObject({
      seen: 2,
      withRoute: 1,
      outdoor: 2,
      waiting: 1,
    });
    expect(stored().anchor).toBe('at-2');
    expect((stored().waiting as HealthWorkout[]).map((w) => w.id)).toEqual([late.saved.workout.id]);

    // Still nothing: it stays on the list, and nothing is said when the app looked by itself.
    health.calls = [];
    store.setState({ toasts: [], importReport: null, gain: null });
    await source.checkHealth({ quiet: true });
    expect(health.calls).toEqual([
      'requestAccess',
      `route:${late.saved.workout.id}`,
      'changes:at-2',
    ]);
    expect(store.getState().job).toBeNull();
    expect(toasts()).toEqual([]);
    expect(store.getState().health.waiting).toBe(1);

    // The watch hands the route over; Health's list of workouts does not change with it.
    late.arrive();
    const before = area();
    await source.checkHealth({ quiet: true });
    expect(ids()).toContain(idOf(late.saved));
    expect(area()).toBeGreaterThan(before);
    expect(store.getState().health).toMatchObject({ seen: 2, withRoute: 2, waiting: 0 });
    expect(stored().waiting).toEqual([]);
    expect(toasts()).toEqual(['Apple Health: 1 run added']);
    expect(store.getState().gain).toMatchObject({ runs: 1, ids: [idOf(late.saved)] });
  });

  it('says so when a read by hand finds only a workout that still waits', async () => {
    health.saved = [justFinished().saved];
    await source.connectHealth();
    expect(ids()).toEqual([]);
    expect(toasts().at(-1)).toMatch(
      /nothing new yet\. One recent workout has no route in Health so far/,
    );
    // Not "Health showed no workouts", and not a run "without a GPS route".
    expect(store.getState().importReport).toBeNull();
  });

  it('remembers the waiting workout across a restart of the app', async () => {
    const late = justFinished();
    health.saved = [late.saved];
    await source.connectHealth();
    late.arrive();
    await openApp();
    await vi.waitFor(() => expect(ids()).toEqual([idOf(late.saved)]), SOON);
    expect(store.getState().health.waiting).toBe(0);
  });

  it('gives up after a few days and then files it as a run without a route, once', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const late = justFinished();
      health.saved = [late.saved];
      await source.connectHealth();
      expect(store.getState().health.waiting).toBe(1);

      vi.setSystemTime(Date.now() + 2 * DAY);
      await source.checkHealth();
      expect(store.getState().health.waiting).toBe(1);
      expect(store.getState().importReport).toBeNull();

      vi.setSystemTime(Date.now() + 2 * DAY);
      await source.checkHealth();
      expect(store.getState().health.waiting).toBe(0);
      expect(store.getState().importReport?.summary).toMatchObject({ added: 0, withoutRoute: 1 });

      health.calls = [];
      await source.checkHealth();
      expect(health.count('route')).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('forgets a waiting workout that was deleted in Health', async () => {
    const late = justFinished();
    health.saved = [late.saved];
    await source.connectHealth();
    expect(store.getState().health.waiting).toBe(1);

    health.removed = [late.saved.workout.id];
    await source.checkHealth();
    expect(store.getState().health.waiting).toBe(0);
    expect(ids()).toEqual([]);
    expect(store.getState().importReport).toBeNull();
  });

  it('drops it from the list when Health reports the deletion with a later page', async () => {
    const late = justFinished();
    health.saved = [late.saved];
    // The deletion is announced in the same answer that lists the workout.
    health.removed = [late.saved.workout.id];
    await source.connectHealth();
    expect(store.getState().health.waiting).toBe(0);
  });
});

describe('one bad entry', () => {
  it('does not stop the read: the workouts behind an unreadable route still come in', async () => {
    health.saved = history(3);
    const bad = health.saved[3]!; // the second run
    health.failing.set(bad.workout.id, new Error('database busy'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await source.connectHealth();

    expect(store.getState().health.error).toBeNull();
    expect(ids()).toEqual([idOf(health.saved[0]!), idOf(health.saved[6]!)].sort());
    expect(stored()).toMatchObject({ anchor: 'at-9', seen: 9, withRoute: 2 });
    expect(stored().lastCheckAt).toBeDefined();
    // Asked for again, however old the workout is.
    expect(stored().waiting).toMatchObject([{ id: bad.workout.id, tries: 1 }]);

    health.failing.clear();
    await source.checkHealth({ quiet: true });
    expect(ids()).toHaveLength(3);
    expect(stored().waiting).toEqual([]);
  });

  it('files a workout whose route stays unreadable as one without a route, in the end', async () => {
    health.saved = [outdoorRun(0), outdoorRun(1)];
    health.failing.set(health.saved[1]!.workout.id, new Error('database busy'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await source.connectHealth();
    for (let read = 2; read <= 4; read++) {
      await source.checkHealth({ quiet: true });
      expect(stored().waiting).toMatchObject([{ tries: read }]);
    }
    store.setState({ importReport: null });
    await source.checkHealth({ quiet: true });
    expect(stored().waiting).toEqual([]);
    expect(store.getState().importReport?.summary).toMatchObject({ withoutRoute: 1 });
    expect(ids()).toHaveLength(1);
  });

  it('still ends the read when the iPhone is locked: every route behind it would fail too', async () => {
    health.saved = history(3);
    health.failing.set(
      health.saved[3]!.workout.id,
      Object.assign(new Error('Protected health data'), { code: 'locked' }),
    );
    await source.connectHealth();
    expect(store.getState().health.error).toMatch(/while the iPhone is locked/);
    expect(stored().anchor).toBeUndefined();
    expect(stored().waiting).toEqual([]);
  });

  it('does not ask for the same page for ever when "more" comes without a new bookmark', async () => {
    const run = outdoorRun(0);
    health.saved = [run];
    health.changesInstead = () => ({
      workouts: [{ ...run.workout }],
      deleted: [],
      anchor: 'at-1',
      more: true,
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await source.connectHealth();
    expect(health.count('changes')).toBe(2);
    expect(ids()).toEqual([idOf(run)]);
    expect(store.getState().job).toBeNull();
  });
});

describe('the bookmark never gets ahead of what is safely here', () => {
  it('keeps no bookmark while Health has shown nothing, so that allowing it later just works', async () => {
    await source.connectHealth();
    expect(stored()).toMatchObject({ connected: true, seen: 0 });
    expect(stored().anchor).toBeUndefined();

    // Reading is switched on in the Health app; whatever bookmark iOS gave before is not used.
    health.saved = history(2);
    health.calls = [];
    await source.checkHealth();
    expect(health.calls.filter((c) => c.startsWith('changes'))).toEqual(['changes:start']);
    expect(ids()).toHaveLength(2);
    expect(stored().anchor).toBe('at-6');
  });

  it('does not store the bookmark while runs cannot be saved, and reads them again after', async () => {
    health.saved = history(2);
    await source.connectHealth();
    expect(stored().anchor).toBe('at-6');

    // Storage shuts (full, or the database refused): the run that is read now lives in memory.
    store.setState({ storageError: 'QuotaExceededError' });
    const fresh = outdoorRun(40);
    health.saved.push(fresh);
    await source.checkHealth({ quiet: true });
    expect(ids()).toContain(idOf(fresh));
    expect(store.getState().health.seen).toBe(7);
    expect(stored()).toMatchObject({ anchor: 'at-6', seen: 6 });

    // Within the session nothing is asked for twice.
    health.calls = [];
    await source.checkHealth({ quiet: true });
    expect(health.calls).toEqual(['requestAccess', 'changes:at-7']);

    // The app is closed with the run unsaved. Next time, Health is asked for it again.
    const db = await import('../../../data/db');
    await db.writeActivities([], [idOf(fresh)], []);
    health.calls = [];
    await openApp();
    await vi.waitFor(() => expect(ids()).toContain(idOf(fresh)), SOON);
    expect(health.calls).toContain(`route:${fresh.workout.id}`);
    expect(stored()).toMatchObject({ anchor: 'at-7', seen: 7 });
  });

  it('goes back to the stored bookmark as soon as saving works again', async () => {
    health.saved = history(2);
    await source.connectHealth();
    store.setState({ storageError: 'QuotaExceededError' });
    const fresh = outdoorRun(40);
    health.saved.push(fresh);
    await source.checkHealth({ quiet: true });

    store.setState({ storageError: null, importReport: null });
    health.calls = [];
    await source.checkHealth({ quiet: true });
    // Read once more, recognised as already here, and now the bookmark is kept.
    expect(health.calls).toEqual(['requestAccess', 'changes:at-6', `route:${fresh.workout.id}`]);
    expect(ids()).toHaveLength(3);
    expect(stored()).toMatchObject({ anchor: 'at-7', seen: 7 });
  });

  it('starts over after "Delete all runs", and brings the history back at the next read', async () => {
    health.saved = history(3);
    await source.connectHealth();
    expect(stored().anchor).toBe('at-9');

    await actions.deleteEverything();
    expect(ids()).toEqual([]);
    expect(stored()).toMatchObject({ connected: true, seen: 0, withRoute: 0 });
    expect(stored().anchor).toBeUndefined();
    expect(store.getState().health).toMatchObject({ connected: true, seen: 0, lastCheckAt: null });

    health.calls = [];
    await source.checkHealth();
    expect(health.calls.filter((c) => c.startsWith('changes'))).toEqual(['changes:start']);
    expect(ids()).toHaveLength(3);
  });

  it('keeps nothing of a read that "Delete all runs" interrupts', async () => {
    health.saved = history(30);
    let routes = 0;
    let wipe: Promise<void> | null = null;
    health.beforeRoute = () => {
      // In the second page: the first is in, with its bookmark.
      if (++routes === 60) wipe = actions.deleteEverything();
    };
    await source.connectHealth();
    await wipe;
    await actions.territorySettled();

    expect(store.getState().job).toBeNull();
    expect(store.getState().health.checking).toBe(false);
    expect(ids()).toEqual([]);
    expect(area()).toBe(0);
    expect(stored().anchor).toBeUndefined();
    expect(stored()).toMatchObject({ connected: true, seen: 0 });
    expect(toasts().at(-1)).toBe('All runs deleted from this device.');

    health.beforeRoute = null;
    await source.checkHealth();
    expect(ids()).toHaveLength(30);
  });
});

describe('a long first read', () => {
  it('works the territory out once, not after every page', async () => {
    health.saved = history(30);
    let territories = 0;
    let last = store.getState().territory;
    const stop = store.subscribe(() => {
      const now = store.getState().territory;
      if (now !== last) territories++;
      last = now;
    });
    await source.connectHealth();
    stop();
    expect(ids()).toHaveLength(30);
    expect(area()).toBeGreaterThan(0);
    expect(territories).toBe(1);
    expect(store.getState().job).toBeNull();
  });

  it('keeps the screen on while the bar is up, and lets it lock again after', async () => {
    health.saved = history(3);
    await source.connectHealth();
    expect(health.awake).toEqual([true, false]);

    // Looking and finding nothing does not touch the screen.
    health.awake = [];
    await source.checkHealth({ quiet: true });
    expect(health.awake).toEqual([]);
  });

  it('works in a shell that cannot keep the screen on', async () => {
    health.saved = history(1);
    (health.plugin as { keepAwake?: unknown }).keepAwake = () => {
      throw new Error('not implemented');
    };
    await source.connectHealth();
    expect(ids()).toHaveLength(1);
    expect(store.getState().health.error).toBeNull();
  });
});

describe('"Read everything again"', () => {
  beforeEach(async () => {
    health.saved = history(3);
    await source.connectHealth();
  });

  it('leaves a deleted run deleted when Health no longer has it', async () => {
    const gone = health.saved[0]!;
    await actions.removeActivities([idOf(gone)]);
    health.saved = health.saved.slice(1);

    await source.rereadHealth();
    expect(ids()).not.toContain(idOf(gone));

    // It is still remembered as deleted: saved to Health again, an automatic read leaves it out.
    health.saved.push(gone);
    store.setState({ importReport: null });
    await source.checkHealth({ quiet: true });
    expect(ids()).not.toContain(idOf(gone));
    expect(store.getState().importReport?.summary).toMatchObject({ added: 0, deleted: 1 });
  });

  it('still brings deleted runs back when its first attempt failed', async () => {
    const all = ids();
    await actions.removeActivities([all[0]!]);
    health.failing.set('changes', Object.assign(new Error('nope'), { code: 'locked' }));
    await source.rereadHealth();
    expect(ids()).toHaveLength(2);
    expect(stored().reread).toBe(true);

    // The next read, whoever starts it, is still that reread.
    health.failing.clear();
    await source.checkHealth({ quiet: true });
    expect(ids()).toEqual(all);
    expect(stored().reread).toBeUndefined();

    // Later reads leave deleted runs alone again.
    await actions.removeActivities([all[1]!]);
    localStorage.setItem(KEY, JSON.stringify({ connected: true }));
    await source.checkHealth({ quiet: true });
    expect(ids()).not.toContain(all[1]);
  });
});

describe('outside the iPhone app', () => {
  it('does nothing in a browser', async () => {
    native = false;
    health.calls = [];
    localStorage.setItem(KEY, JSON.stringify({ connected: true }));
    health.saved = history(1);
    await openApp();
    expect(health.calls).toEqual([]);
    expect(store.getState().health).toMatchObject({ available: false, connected: false });
    await source.connectHealth();
    await source.checkHealth();
    await source.rereadHealth();
    expect(health.calls).toEqual([]);
    expect(ids()).toEqual([]);
  });

  it('offers nothing on a device without Apple Health', async () => {
    health.exists = false;
    await openApp();
    expect(store.getState().health.available).toBe(false);
    await source.connectHealth();
    expect(health.count('requestAccess')).toBe(0);
  });

  it('offers nothing when the shell has no Health plugin', async () => {
    health.failing.set('x', 1);
    health.plugin.available = async () => {
      throw new Error('"RillingHealth" plugin is not implemented on android');
    };
    await openApp();
    expect(store.getState().health.available).toBe(false);
  });
});
