import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodePolyline } from '../../../core/geo/polyline';
import type { LngLat, ParsedActivity } from '../../../core/types';
import { convertStravaActivity, type StravaActivity } from '../convert';

/*
 * The Strava sync against the real engine, the real store and a real (in-memory) database: what
 * becomes of runs that are already stored when a sync brings them again.
 *
 *  - Earlier versions drew a straight line from the true start to where Strava's line begins, and
 *    from where it ends to the true finish. Those lines could fence in ground nobody ran round.
 *    A run stored that way is put right by the next sync, which brings every listed run again.
 *  - A loop that hidden ends leave open is counted for the note on the Strava card, with what
 *    the loop finder really says about it, until it is closed by hand.
 *
 * The stand-ins are Strava itself and the worker thread: the engine script runs in this thread
 * and messages are handed across by a timer, copied the way a real worker would copy them.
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

/** The channel between tabs, reaching nobody: apps of earlier tests live on in this thread. */
class NoOtherTabs {
  onmessage: (() => void) | null = null;
  postMessage(): void {}
  close(): void {}
}

type Actions = typeof import('../../../data/actions');
type Store = typeof import('../../../data/store');
type Plugin = typeof import('../index');

let actions: Actions;
let store: Store;
let plugin: Plugin;
/** What Strava lists for the account. */
let onStrava: StravaActivity[];

const area = () => Math.round(store.getState().territory.areaM2);
const run = (id: string) => store.getState().activities.find((a) => a.id === id);

/** Load the app afresh over what is stored, as a reload of the page does. */
async function openApp(): Promise<void> {
  vi.resetModules();
  await startEngine();
  store = await import('../../../data/store');
  actions = await import('../../../data/actions');
  plugin = await import('../index');
  await actions.init();
  await actions.territorySettled();
  expect(store.getState().storageError).toBeNull();
}

const HOME = { lat: 51.5, lng: -0.12 };
const M_PER_DEG = 111_320;

/** The place `north` and `east` metres from home. */
function place(north: number, east: number): LngLat {
  return [
    HOME.lng + east / (M_PER_DEG * Math.cos((HOME.lat * Math.PI) / 180)),
    HOME.lat + north / M_PER_DEG,
  ];
}

/** A route through `corners` (metres north and east of home), a point every 40 m. */
function along(corners: readonly [north: number, east: number][]): LngLat[] {
  const points: LngLat[] = [place(...corners[0]!)];
  for (let i = 1; i < corners.length; i++) {
    const [aN, aE] = corners[i - 1]!;
    const [bN, bE] = corners[i]!;
    const steps = Math.max(1, Math.round(Math.hypot(bN - aN, bE - aE) / 40));
    for (let k = 1; k <= steps; k++) {
      points.push(place(aN + ((bN - aN) * k) / steps, aE + ((bE - aE) * k) / steps));
    }
  }
  return points;
}

/** One entry of Strava's activity list: the line it shows, and where the run began and ended. */
function listed(
  id: number,
  line: LngLat[],
  start: LngLat = line[0]!,
  end: LngLat = line[line.length - 1]!,
  day = 20,
): StravaActivity {
  return {
    id,
    id_str: String(id),
    name: `Run ${id}`,
    sport_type: 'Run',
    start_date: `2026-11-${day}T12:00:00Z`,
    distance: 6000,
    moving_time: 2000,
    start_latlng: [start[1], start[0]],
    end_latlng: [end[1], end[0]],
    map: { summary_polyline: encodePolyline(line, 5) },
  };
}

const pending = new Set<ReturnType<typeof setTimeout>>();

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
  const storage = new MemoryStorage();
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('navigator', { language: 'en-GB', onLine: true, userAgent: 'test' });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);

  // Signed in to Strava, which lists whatever `onStrava` holds.
  storage.setItem(
    'rilling.strava.v1',
    JSON.stringify({
      clientId: '123456',
      clientSecret: '0123456789abcdef0123456789abcdef01234567',
      accessToken: 'acc',
      refreshToken: 'ref',
      expiresAt: Math.floor(Date.now() / 1000) + 21_600,
      scope: 'read,activity:read_all',
    }),
  );
  onStrava = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    expect(url.pathname).toBe('/api/v3/athlete/activities');
    const body = url.searchParams.get('page') === '1' ? onStrava : [];
    return new Response(JSON.stringify(body), { status: 200 });
  });
  await openApp();
});

afterEach(() => {
  for (const timer of pending) clearTimeout(timer);
  pending.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('a synced run stored with straight lines to its hidden start and finish', () => {
  // Out and back along a road with a corner, the watch stopped 200 m before home, and Strava
  // hiding 400 m at each end. Nothing is enclosed. The line Strava shows begins 100 m past the
  // corner and ends 300 m past it.
  const start = place(0, 0);
  const finish = place(200, 0);
  const shown = along([
    [300, 100],
    [300, 2400],
    [300, 300],
  ]);
  const entry = listed(9_000_000_001, shown, start, finish);

  /** The run as earlier versions stored it: true start and finish added to the line. */
  function withStraightLines(): ParsedActivity {
    const converted = convertStravaActivity(entry);
    if ('skip' in converted) throw new Error(`skipped: ${converted.skip}`);
    const segment = converted.parsed.segments[0]!;
    return {
      ...converted.parsed,
      segments: [
        {
          lat: [start[1], ...segment.lat, finish[1]],
          lng: [start[0], ...segment.lng, finish[0]],
        },
      ],
    };
  }

  beforeEach(async () => {
    await actions.ingestParsed([withStraightLines()], 'strava', {
      title: 'Strava sync',
      label: 'Finding loops',
      cachedAt: Date.now() - 3_600_000,
    });
  });

  it('keeps the ground those lines fenced in until the next sync, also through a reload', async () => {
    // The two lines cross, and with the road between them fence in over half a hectare.
    expect(area()).toBeGreaterThan(5000);
    const before = area();
    await openApp();
    expect(area()).toBe(before);
  });

  it('is brought again by the next sync as Strava shows it, and claims nothing', async () => {
    const stored = run('strava:9000000001')!;
    onStrava = [entry];
    await plugin.syncStrava();

    expect(area()).toBe(0);
    const refreshed = run('strava:9000000001')!;
    expect(refreshed.pointCount).toBeLessThan(stored.pointCount);
    expect(refreshed.cachedAt).toBeGreaterThan(stored.cachedAt!);
    expect(store.getState().loops.get('strava:9000000001')).toMatchObject({
      areaM2: 0,
      polygons: [],
    });

    // And that is what is stored now.
    await openApp();
    expect(area()).toBe(0);
    expect(run('strava:9000000001')!.pointCount).toBe(refreshed.pointCount);
  });
});

describe('the note about runs that came without their start or finish', () => {
  // A loop round a block from home, 400 m hidden at each end: the two ends of the line Strava
  // shows are 800 m apart.
  const openLoop = listed(
    9_000_000_002,
    along([
      [400, 0],
      [800, 0],
      [800, 1500],
      [0, 1500],
      [0, 400],
    ]),
    place(0, 0),
    place(0, 0),
    21,
  );
  // Out and back from the same door along one street, 400 m hidden at each end: the line begins
  // and ends at the same spot, and nothing of a loop is missing.
  const outAndBack = listed(
    9_000_000_003,
    along([
      [-400, 3000],
      [-2000, 3000],
      [-400, 3000],
    ]),
    place(0, 3000),
    place(0, 3000),
    22,
  );
  // A loop elsewhere with nothing hidden.
  const wholeLoop = listed(
    9_000_000_004,
    along([
      [0, 6000],
      [600, 6000],
      [600, 6600],
      [0, 6600],
      [0, 6000],
    ]),
    undefined,
    undefined,
    23,
  );

  it('counts the loop that was left open, not the runs that lost nothing by it', async () => {
    onStrava = [openLoop, outAndBack, wholeLoop];
    await plugin.syncStrava();

    // Only the loop with nothing hidden claims ground: the open one is not closed by guesswork.
    expect(area()).toBeGreaterThan(350_000);
    expect(area()).toBeLessThan(365_000);
    expect(store.getState().loops.get('strava:9000000002')).toMatchObject({
      areaM2: 0,
      unjoined: 'far',
    });
    expect(plugin.hiddenEndsNote()).toMatch(
      /^At the last sync, 1 run came from Strava without its start or finish and was left open\./,
    );
  });

  it('stops counting a run once it is closed by hand, from the next sync on', async () => {
    onStrava = [openLoop, outAndBack, wholeLoop];
    await plugin.syncStrava();
    const without = area();

    await actions.updateActivity('strava:9000000002', { forceClose: true });
    // "Close the loop" joins the two ends that are there: most of the block, none of it outside.
    expect(area() - without).toBeGreaterThan(1_000_000);
    expect(area() - without).toBeLessThan(1_200_000);

    await plugin.syncStrava();
    expect(run('strava:9000000002')!.forceClose).toBe(true);
    expect(area() - without).toBeGreaterThan(1_000_000);
    expect(plugin.hiddenEndsNote()).toBeNull();
  });
});
