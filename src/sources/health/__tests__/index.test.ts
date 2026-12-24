import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appleWorkoutId } from '../../../core/parse/appleHealth';
import type { ParsedActivity } from '../../../core/types';
import type { HealthChanges, HealthRoute, HealthWorkout } from '../plugin';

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

/** An outdoor run round a square of its own, `n` days after T0. */
function outdoorRun(n: number, over: Partial<HealthWorkout> = {}): Saved {
  const start = T0 + n * DAY;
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
      if (options.anchor !== undefined && !/^at-\d+$/.test(options.anchor)) {
        throw Object.assign(new Error('bad bookmark'), { code: 'bad-anchor' });
      }
      const from = options.anchor ? Number(options.anchor.slice(3)) : 0;
      const slice = this.saved.slice(from, from + options.limit);
      return {
        workouts: slice.map((s) => ({ ...s.workout })),
        deleted: [],
        anchor: `at-${from + slice.length}`,
        more: slice.length >= options.limit,
      };
    },
    route: async (options: { id: string }): Promise<HealthRoute> => {
      this.calls.push(`route:${options.id}`);
      this.beforeRoute?.(options.id);
      this.fail(options.id);
      const found = this.saved.find((s) => s.workout.id === options.id);
      if (!found) return { segments: [], missing: true };
      return structuredClone(found.route ?? { segments: [] });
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
      await vi.waitFor(() => expect(store.getState().job).toBeNull());
      expect(health.count('changes')).toBe(0);

      // Back after a run.
      health.saved.push(outdoorRun(40));
      vi.setSystemTime(Date.now() + 45 * 60_000);
      onResume!();
      // Both signals arrive together on a real phone: one read, not two.
      onVisible!();
      await vi.waitFor(() => expect(ids()).toHaveLength(3));
      await vi.waitFor(() => expect(store.getState().health.checking).toBe(false));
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
    await vi.waitFor(() => expect(ids()).toHaveLength(2));
    await vi.waitFor(() => expect(store.getState().job).toBeNull());
    expect(health.count('changes')).toBe(2);
    expect(toasts().at(-1)).toBe('Apple Health: 1 run added');
  });

  it('leaves Health alone for a while after a read that failed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      health.saved = history(2);
      health.failing.set('changes', Object.assign(new Error('nope'), { code: 'locked' }));
      localStorage.setItem(KEY, JSON.stringify({ connected: true }));
      await openApp();
      expect(store.getState().health.error).toMatch(/locked/);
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
      await vi.waitFor(() => expect(ids()).toHaveLength(2));
      expect(store.getState().health.error).toBeNull();
    } finally {
      vi.useRealTimers();
    }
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
      await vi.waitFor(() => expect(ids()).toHaveLength(1));
      expect(health.count('changes')).toBe(1);
    } finally {
      vi.useRealTimers();
    }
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
