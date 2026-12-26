import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { haversineM } from '../../../core/geo/measure';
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
 *  - Synced runs cleared for being a week old are noted as cleared before they leave storage,
 *    so that an app closed during the clear-out does not announce them as new ground later.
 *  - "Disconnect" pressed in another tab of the app while this one is storing a sync: nothing
 *    fetched from Strava may be left, on this page or in storage.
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
  // As long as the line and the straight way from the start to it and from it to the finish:
  // nothing of the run goes anywhere the line does not tell of.
  distance = [start, ...line, end]
    .slice(1)
    .reduce((sum, p, i) => sum + haversineM([start, ...line, end][i]!, p), 0),
): StravaActivity {
  return {
    id,
    id_str: String(id),
    name: `Run ${id}`,
    sport_type: 'Run',
    start_date: `2026-11-${day}T12:00:00Z`,
    distance,
    moving_time: 2000,
    start_latlng: [start[1], start[0]],
    end_latlng: [end[1], end[0]],
    map: { summary_polyline: encodePolyline(line, 5) },
  };
}

/** A loop of 600 m a side, its corner `east` metres east of home, with nothing hidden. */
const loop = (id: number, east: number, day: number) =>
  listed(
    id,
    along([
      [0, east],
      [600, east],
      [600, east + 600],
      [0, east + 600],
      [0, east],
    ]),
    undefined,
    undefined,
    day,
  );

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
      // Good for longer than any test lets time pass: no test here is about the tokens.
      expiresAt: Math.floor(Date.now() / 1000) + 30 * 86_400,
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
  vi.doUnmock('../../../data/db');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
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

  it('counts a run that is no longer joined to a street it only seems to stop short of', async () => {
    // Out and back from a door 300 m west of a corner, along a road that ends 35 m south of
    // that corner. Strava hides the corner: the line begins 5 m past it, with the far end of
    // the road 40 m straight behind, and stops 175 m further up the same street. Taken for a
    // whole run it was joined to the end of the road and claimed 17 hectares nobody ran round.
    const hook = listed(
      9_000_000_005,
      along([
        [405, 9000],
        [800, 9000],
        [800, 9400],
        [365, 9400],
        [365, 9000],
        [365, 9400],
        [800, 9400],
        [800, 9000],
        [575, 9000],
      ]),
      place(400, 8700),
      place(400, 8700),
      24,
    );
    // A loop round a block with 50 m hidden at each end: the ends of the line are 70 m apart,
    // near enough to be joined to each other.
    const nearlyClosed = listed(
      9_000_000_006,
      along([
        [50, 12000],
        [800, 12000],
        [800, 13500],
        [0, 13500],
        [0, 12050],
      ]),
      place(0, 12000),
      place(0, 12000),
      25,
    );
    onStrava = [hook, nearlyClosed];
    await plugin.syncStrava();

    expect(run('strava:9000000005')!.hiddenEnds).toBe('both');
    const open = store.getState().loops.get('strava:9000000005')!;
    expect(open).toMatchObject({ areaM2: 0, polygons: [], unjoined: 'passed' });
    expect(open.joins).toBeUndefined();
    expect(run('strava:9000000006')!.hiddenEnds).toBe('both');
    const closed = store.getState().loops.get('strava:9000000006')!;
    expect(closed.bridge).not.toBeNull();
    expect(closed.unjoined).toBeUndefined();
    expect(closed.areaM2).toBeGreaterThan(1_150_000);
    // All the ground on the map is the block's.
    expect(area() / closed.areaM2).toBeCloseTo(1, 3);
    // The out-and-back was left open and is counted; the loop that closed is not.
    expect(plugin.hiddenEndsNote()).toMatch(
      /^At the last sync, 1 run came from Strava without its start or finish and was left open\./,
    );

    // Stored that way: a reload brings back the same runs and the same ground.
    const before = area();
    await openApp();
    expect(run('strava:9000000005')!.hiddenEnds).toBe('both');
    expect(area()).toBe(before);
    expect(store.getState().loops.get('strava:9000000005')).toMatchObject({ areaM2: 0 });
  });

  it('leaves open, and counts, a run whose two ends a straight line cannot stand between', async () => {
    // A zigzag up a hill and the same way down, the watch stopped 20 m before home, with 600 m
    // hidden round where it began and where it stopped. Strava shows the way up from the end of
    // the first leg and a few metres of the way down: two ends 157 m apart with the top of the
    // hill between them. It says the run was 3.9 km long, of which the line shows 1.4 km.
    const east = 15_000;
    const hill = listed(
      9_000_000_007,
      along([
        [-126, east + 589],
        [-127, east + 594],
        [-51, east + 611],
        [77, east + 16],
        [153, east + 33],
        [26, east + 627],
        [27, east + 622],
      ]),
      place(0, east),
      place(-4, east + 20),
      26,
      3938,
    );
    onStrava = [hill];
    await plugin.syncStrava();

    const id = 'strava:9000000007';
    expect(run(id)!.hiddenEnds).toBe('both');
    const part = run(id)!.hiddenPart!;
    expect(part.endsApartM).toBe(20);
    // 2,550 m are missing, and 1,220 m would do: 940 m over, with a tenth of the distance off.
    expect(part.wandersM).toBeGreaterThan(900);
    expect(part.wandersM).toBeLessThan(980);
    const open = store.getState().loops.get(id)!;
    expect(open).toMatchObject({ areaM2: 0, polygons: [], bridge: null, unjoined: 'hidden' });
    expect(open.byHandM2).toBeGreaterThan(40_000);
    expect(area()).toBe(0);
    expect(plugin.hiddenEndsNote()).toMatch(
      /^At the last sync, 1 run came from Strava without its start or finish and was left open\./,
    );

    // Stored that way: a reload brings back the same run, read the same way.
    await openApp();
    expect(run(id)!.hiddenPart).toEqual(part);
    expect(store.getState().loops.get(id)).toEqual(open);
    expect(area()).toBe(0);

    // "Close the loop" joins the two ends, and the next sync no longer counts the run.
    await actions.updateActivity(id, { forceClose: true });
    expect(area()).toBeGreaterThan(40_000);
    expect(area() / open.byHandM2!).toBeCloseTo(1, 2);
    await plugin.syncStrava();
    expect(run(id)!.forceClose).toBe(true);
    expect(run(id)!.hiddenPart).toEqual(part);
    expect(plugin.hiddenEndsNote()).toBeNull();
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

describe('synced runs that are cleared for being a week old', () => {
  const DAY = 86_400_000;
  /** The session's note of what was cleared, its runs in a fixed order. */
  const note = () => {
    const session = JSON.parse(localStorage.getItem('rilling.strava.v1')!) as {
      cleared?: { ids: string[]; areaM2: number };
    };
    return session.cleared && { ...session.cleared, ids: [...session.cleared.ids].sort() };
  };

  /** Open the app as a page load does, Strava plugin and all, with the device offline or not. */
  async function openPage(online: boolean): Promise<void> {
    vi.stubGlobal('navigator', { language: 'en-GB', onLine: online, userAgent: 'test' });
    vi.stubGlobal('window', { addEventListener: () => undefined });
    vi.stubGlobal('document', { addEventListener: () => undefined, visibilityState: 'visible' });
    vi.stubGlobal('location', {
      search: '',
      hash: '',
      pathname: '/',
      origin: 'https://runner.example',
    });
    await openApp();
    await plugin.initStrava();
    await actions.territorySettled();
  }

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onStrava = [loop(9_000_000_011, 0, 20), loop(9_000_000_012, 2000, 21)];
    await plugin.syncStrava();
    expect(area()).toBeGreaterThan(700_000);
  });

  it('are noted as cleared by the time they leave storage', async () => {
    const before = store.getState().territory.areaM2;
    // What the note said at each moment runs were removed from the database.
    const notedAtRemoval: unknown[] = [];
    vi.doMock('../../../data/db', async (original) => {
      const real = await original<typeof import('../../../data/db')>();
      const writeActivities: typeof real.writeActivities = (put, remove, loops) => {
        if (remove?.length) notedAtRemoval.push(note() ?? null);
        return real.writeActivities(put, remove, loops);
      };
      return { ...real, writeActivities };
    });
    // Nine days later, opened without a connection.
    vi.setSystemTime(Date.now() + 9 * DAY);
    await openPage(false);

    expect(store.getState().activities).toEqual([]);
    const cleared = { ids: ['strava:9000000011', 'strava:9000000012'], areaM2: before };
    expect(notedAtRemoval).toEqual([cleared]);
    expect(note()).toEqual(cleared);

    // With a connection again the two are fetched again, and no new ground is announced.
    store.setState({ gain: null, toasts: [] });
    await plugin.syncStrava();
    expect(Math.round(store.getState().territory.areaM2)).toBe(Math.round(before));
    expect(store.getState().gain).toBeNull();
    expect(store.getState().toasts.map((t) => t.text)).toEqual(['Strava: 2 runs fetched again.']);
    expect(note()).toBeUndefined();
  });

  it('are refreshed like any others when the note was written and they were not removed after all', async () => {
    // The app was closed between the two: the note is there, the runs are still stored.
    const session = JSON.parse(localStorage.getItem('rilling.strava.v1')!) as object;
    localStorage.setItem(
      'rilling.strava.v1',
      JSON.stringify({
        ...session,
        cleared: {
          ids: ['strava:9000000011', 'strava:9000000012'],
          areaM2: store.getState().territory.areaM2,
        },
      }),
    );
    const before = area();
    // The next sync finds them here, and one new run on Strava.
    onStrava = [...onStrava, loop(9_000_000_013, 4000, 22)];
    store.setState({ gain: null, toasts: [] });
    await plugin.syncStrava();

    // The new run's ground is announced, and only that.
    const gain = store.getState().gain;
    expect(gain).toMatchObject({ runs: 1, ids: ['strava:9000000013'] });
    expect(Math.round(gain!.areaM2)).toBe(area() - before);
    expect(store.getState().toasts.map((t) => t.text)).toEqual(['Strava: 1 run added']);
    expect(note()).toBeUndefined();
  });
});

describe('Strava disconnected in another tab of the app', () => {
  const KEY = 'rilling.strava.v1';
  /** The session as "Disconnect" leaves it. */
  let afterDisconnect: string;
  /** What this page asked the browser to tell it about changes to storage made by other tabs. */
  let onStorage: ((e: { key: string | null }) => void)[];
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 50));
  const synced = () => store.getState().activities.filter((a) => a.cachedAt !== undefined);

  /** Open the app as a page load does, Strava plugin and all. */
  async function openPage(): Promise<void> {
    onStorage = [];
    vi.stubGlobal('window', {
      addEventListener: (type: string, listener: (e: { key: string | null }) => void) => {
        if (type === 'storage') onStorage.push(listener);
      },
    });
    vi.stubGlobal('document', { addEventListener: () => undefined, visibilityState: 'visible' });
    vi.stubGlobal('location', {
      search: '',
      hash: '',
      pathname: '/',
      origin: 'https://runner.example',
    });
    await openApp();
    await plugin.initStrava();
    await actions.territorySettled();
  }

  /** The other tab presses Disconnect: the session changes, and the browser tells this tab. */
  function disconnectElsewhere(): void {
    localStorage.setItem(KEY, afterDisconnect);
    for (const listener of onStorage) listener({ key: KEY });
  }

  beforeEach(async () => {
    const list = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) =>
      new URL(String(input)).pathname.startsWith('/oauth/')
        ? new Response('{}', { status: 200 })
        : list(input),
    );
    // A real disconnect, to see what it leaves in the session; then signed in as before.
    const connected = localStorage.getItem(KEY)!;
    await plugin.disconnectStrava();
    afterDisconnect = localStorage.getItem(KEY)!;
    expect(JSON.parse(afterDisconnect)).not.toHaveProperty('refreshToken');
    localStorage.setItem(KEY, connected);
  });

  it('stops the sync that is storing runs here: none of them is left, on the page or in storage', async () => {
    // Enough runs for the engine to hand them over in more than one batch.
    onStrava = Array.from({ length: 25 }, (_, i) => loop(9_000_000_100 + i, i * 700, 1 + i));
    // The news comes while the first batch is being written.
    let told = false;
    vi.doMock('../../../data/db', async (original) => {
      const real = await original<typeof import('../../../data/db')>();
      const writeActivities: typeof real.writeActivities = (put, remove, loops) => {
        const written = real.writeActivities(put, remove, loops);
        if (!told && put.some((a) => a.cachedAt !== undefined)) {
          told = true;
          disconnectElsewhere();
        }
        return written;
      };
      return { ...real, writeActivities };
    });
    await openPage();
    await settle();

    expect(told).toBe(true);
    expect(synced()).toEqual([]);
    expect(area()).toBe(0);
    expect(store.getState().job).toBeNull();
    expect(store.getState().strava).toMatchObject({
      connected: false,
      syncing: false,
      error: null,
    });
    // The other tab has said "Disconnected from Strava." This one adds nothing, least of all
    // "25 runs added", and the session shows no sign of a sync.
    expect(store.getState().toasts).toEqual([]);
    expect(store.getState().gain).toBeNull();
    expect(localStorage.getItem(KEY)).toBe(afterDisconnect);

    // Nothing is left in storage either, for a later visit to find.
    vi.doUnmock('../../../data/db');
    await openApp();
    expect(store.getState().activities).toEqual([]);
  });

  it('removes what an earlier sync left here, and leaves the files alone', async () => {
    onStrava = [loop(9_000_000_011, 0, 20), loop(9_000_000_012, 2000, 21)];
    await openPage();
    expect(synced()).toHaveLength(2);
    const file: ParsedActivity = {
      ...(convertStravaActivity(loop(9_000_000_013, 4000, 22)) as { parsed: ParsedActivity })
        .parsed,
      sourceId: 'evening.gpx',
    };
    await actions.ingestParsed([file], 'file', { title: 'Import', label: 'Finding loops' });
    const withFile = area();
    store.setState({ gain: null, toasts: [] });

    disconnectElsewhere();
    await settle();
    await actions.territorySettled();
    expect(store.getState().activities.map((a) => a.id)).toEqual(['file:evening.gpx']);
    expect(area()).toBeGreaterThan(300_000);
    expect(area()).toBeLessThan(withFile);
    expect(store.getState().toasts).toEqual([]);

    await openApp();
    expect(store.getState().activities.map((a) => a.id)).toEqual(['file:evening.gpx']);
  });

  it('is made good at the next visit when synced runs were left in storage all the same', async () => {
    // The tab that was storing them was closed before the news reached it.
    onStrava = [loop(9_000_000_011, 0, 20), loop(9_000_000_012, 2000, 21)];
    await plugin.syncStrava();
    expect(synced()).toHaveLength(2);
    localStorage.setItem(KEY, afterDisconnect);

    await openPage();
    expect(store.getState().activities).toEqual([]);
    expect(area()).toBe(0);
    await openApp();
    expect(store.getState().activities).toEqual([]);
  });
});
