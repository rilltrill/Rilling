import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ParsedActivity } from '../../../core/types';
import type { StravaActivity } from '../convert';
import {
  isConnected,
  loadPending,
  loadSession,
  patchSession,
  savePending,
  saveSession,
  type StravaSession,
} from '../session';

// On a busy machine a test here can take many times longer than usual, so the limit on how long
// a test may run is a generous one. A test that hangs still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

/*
 * Adversarial tests for the Strava plugin's controller: the way back from Strava's sign-in page,
 * the "paste the code" fallback, and the two places where it deletes things (a sync removes runs
 * Strava no longer lists; signing out removes everything that came through the API).
 *
 * The sign-in is where a forged link could do harm. Strava sends the browser back to this page
 * with `?code=...&state=...`; anyone can build such a link. If the app used a code from a link it
 * did not ask for, a stranger could connect THEIR Strava account to this browser. The `state`
 * value, random and remembered only here, is what tells our own sign-in from a forged one, so
 * most of this file is about codes that must NOT be used.
 *
 * The app's store and its import engine are replaced by small stand-ins: what is tested is what
 * the controller asks of them, and what it sends to (a pretend) Strava.
 */

interface StoredRun {
  id: string;
  source: string;
  cachedAt?: number;
}

const app = vi.hoisted(() => ({
  state: {
    activities: [] as { id: string; source: string; cachedAt?: number }[],
    /** What the loop finder made of each run, as far as the plugin looks: were its ends joined? */
    loops: new Map<string, { unjoined?: 'far' | 'long' | 'passed'; joins?: unknown[] }>(),
    strava: null as Record<string, unknown> | null,
    /** How much ground the map shows; tests set it to tell "before the clear-out" from after. */
    territory: { areaM2: 0 },
  },
  toasts: [] as { text: string; kind: string }[],
  ingested: [] as { sourceId?: string }[][],
  /** What each sync told the engine about runs that were only cleared for a while (or null). */
  heldBefore: [] as ({ ids: string[]; areaM2: number } | null)[],
  /** How often the app was told to forget which runs the user deleted. */
  forgotDeleted: 0,
  /** Runs the engine takes for ones the app already has (deleted here, say): not added. */
  refused: [] as string[],
  /** Runs that claim no ground: "Don't count this run", or a kind of activity switched off. */
  uncounted: [] as string[],
  /** The engine gives up on the batch (it tells the user itself) and reports nothing. */
  engineFails: false,
  removed: [] as string[][],
  /** Runs cleared for being older than Strava's seven days, one entry per clear-out. */
  purged: [] as string[][],
  /** What had happened by the time each clear-out ran: how many batches had been ingested. */
  purgedAfterIngests: [] as number[],
  /**
   * The app is closed while a clear-out is rebuilding the territory of what is left: the runs
   * have gone from storage, and the clear-out never gets to its end.
   */
  closedDuringPurge: false,
  busy: false,
  /** Something that happens while a clear-out is being looked into. */
  whilePurging: null as (() => void) | null,
  /** Who asked to be told when the app's state changes (a job ending is such a change). */
  listeners: new Set<() => void>(),
  /** How often a running job was abandoned (its remaining results thrown away). */
  abandoned: 0,
  /** What stops the job that is running, as the progress bar's "Cancel" would. */
  cancel: null as (() => void) | null,
  /** Something that happens while the engine is storing a batch, after its first run. */
  whileStoring: null as (() => void) | null,
  /** Resolves when the app has its territory up to date; tests may hold it back. */
  settled: Promise.resolve() as Promise<void>,
  /** True while a test runs the app as the iPhone app (the native shell) rather than a page. */
  native: false,
  /** What the app registered with the shell for being opened by an address. */
  opened: [] as ((event: { url: string }) => void)[],
}));

vi.mock('../../../data/platform', () => ({
  isNative: () => app.native,
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: async (event: string, listener: (event: { url: string }) => void) => {
      if (event === 'appUrlOpen') app.opened.push(listener);
      return { remove: async () => undefined };
    },
  },
}));

vi.mock('../../../data/store', () => ({
  subscribe: (listener: () => void) => {
    app.listeners.add(listener);
    return () => app.listeners.delete(listener);
  },
  getState: () => app.state,
  setState: (patch: Record<string, unknown>) => {
    Object.assign(app.state, patch);
  },
  toast: (text: string, kind = 'info') => {
    app.toasts.push({ text, kind });
  },
}));

vi.mock('../../../data/actions', () => ({
  abandonJob: () => {
    app.abandoned++;
    app.cancel?.();
  },
  territorySettled: () => app.settled,
  beginJob: (_label: string, cancel?: () => void) => {
    app.cancel = cancel ?? null;
  },
  endJob: () => {
    app.cancel = null;
  },
  updateJob: () => undefined,
  STRAVA_CACHE_MS: 7 * 86_400_000,
  isBusy: () => app.busy,
  isCounted: (run: { id: string }) => !app.uncounted.includes(run.id),
  summaryText: () => 'summary',
  // The stale-cache clear-out as the app does it: runs cached more than seven days ago go,
  // unless a job is running.
  purgeExpiredStrava: async () => {
    if (app.whilePurging) {
      const happens = app.whilePurging;
      app.whilePurging = null;
      happens();
      await new Promise<void>((resolve) => setImmediate(resolve));
      return 0;
    }
    if (app.busy) return 0;
    const old = app.state.activities
      .filter((a) => a.cachedAt !== undefined && Date.now() - a.cachedAt > 7 * 86_400_000)
      .map((a) => a.id);
    app.purgedAfterIngests.push(app.ingested.length);
    if (!old.length) return 0;
    app.purged.push(old);
    app.state.activities = app.state.activities.filter((a) => !old.includes(a.id));
    if (app.closedDuringPurge) await new Promise<never>(() => undefined);
    return old.length;
  },
  // What the engine does with a batch, as far as the controller can tell: every run it is given
  // ends up in the store under "strava:<id>", stamped as cached now.
  ingestParsed: async (
    items: { sourceId?: string }[],
    source: string,
    options: { cachedAt?: number; heldBefore?: { ids: ReadonlySet<string>; areaM2: number } },
  ) => {
    app.ingested.push(items);
    app.heldBefore.push(
      options.heldBefore
        ? { ids: [...options.heldBefore.ids].sort(), areaM2: options.heldBefore.areaM2 }
        : null,
    );
    if (app.engineFails) return null;
    let added = 0;
    let duplicates = 0;
    const abandoned = app.abandoned;
    for (const item of items) {
      // What an abandoned job still delivers is dropped, and it reports nothing.
      if (app.abandoned !== abandoned) return null;
      const id = `${source}:${item.sourceId}`;
      if (app.refused.includes(id)) {
        duplicates++;
        continue;
      }
      // A run the app already holds is refreshed in place, which is not an addition.
      if (app.state.activities.some((a) => a.id === id)) duplicates++;
      else added++;
      app.state.activities = app.state.activities.filter((a) => a.id !== id);
      const run: { id: string; source: string; cachedAt?: number } = { id, source };
      if (options.cachedAt !== undefined) run.cachedAt = options.cachedAt;
      app.state.activities.push(run);
      if (app.whileStoring) {
        const happens = app.whileStoring;
        app.whileStoring = null;
        happens();
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    if (app.abandoned !== abandoned) return null;
    return {
      added,
      replaced: 0,
      duplicates,
      skipped: [],
      skippedCount: 0,
      withoutRoute: 0,
      cancelled: false,
    };
  },
  removeActivities: async (ids: readonly string[]) => {
    app.removed.push([...ids]);
    app.state.activities = app.state.activities.filter((a) => !ids.includes(a.id));
  },
  forgetDeletedRuns: (source: string) => {
    if (source === 'strava') app.forgotDeleted++;
  },
}));

// ---------------------------------------------------------------------------------------------
// Test equipment
// ---------------------------------------------------------------------------------------------

class MemoryStorage {
  private readonly items = new Map<string, string>();
  get length(): number {
    return this.items.size;
  }
  key(index: number): string | null {
    return [...this.items.keys()][index] ?? null;
  }
  getItem(key: string): string | null {
    return this.items.get(String(key)) ?? null;
  }
  setItem(key: string, value: string): void {
    this.items.set(String(key), String(value));
  }
  removeItem(key: string): void {
    this.items.delete(String(key));
  }
  clear(): void {
    this.items.clear();
  }
}

const CLIENT_ID = '123456';
const CLIENT_SECRET = '0123456789abcdef0123456789abcdef01234567';
const KEYS: StravaSession = { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET };
const HOME = 'https://runner.example/rilling/';
const T0 = Date.UTC(2026, 11, 5, 8, 0, 0);
/** A 2 km line through Munich as Strava would encode it (five decimals, latitude first). */
const POLYLINE = 'kzxdHwqteAcBc@cBc@cBc@cBc@cBc@cBc@cBc@cBc@';

function stravaRun(id: number): StravaActivity {
  return {
    id,
    id_str: String(id),
    name: `Run ${id}`,
    sport_type: 'Run',
    start_date: '2026-11-30T07:12:44Z',
    map: { summary_polyline: POLYLINE },
  };
}

interface Call {
  url: URL;
  method: string;
  form: URLSearchParams | null;
  bearer: string | null;
}

/** Just enough of strava.com for the controller: one-time codes, tokens, the activity list. */
class TinyStrava {
  readonly codes = new Map<string, { used: boolean; scopes: string[] }>();
  scopeInTokenReply = true;
  activities: StravaActivity[] = [];
  /** When set, every activity-list request gets this instead. */
  listReply: (() => Response | Error) | null = null;
  reachable = true;
  readonly calls: Call[] = [];
  private serial = 0;
  private readonly tokens = new Set<string>();

  /** The athlete (or an attacker, on their own account) approves the app: Strava issues a code. */
  issueCode(scopes = ['read', 'activity:read_all']): string {
    const code = `${String(++this.serial).padStart(4, '0')}${'c0de'.repeat(9)}`;
    this.codes.set(code, { used: false, scopes });
    return code;
  }

  connected(extra: Partial<StravaSession> = {}): StravaSession {
    const access = `acc${++this.serial}${'5e'.repeat(18)}`;
    this.tokens.add(access);
    const session: StravaSession = {
      ...KEYS,
      accessToken: access,
      refreshToken: `ref${this.serial}${'7a'.repeat(18)}`,
      expiresAt: Math.floor(Date.now() / 1000) + 21_600,
      athleteName: 'Robin Example',
      scope: 'read,activity:read_all',
      ...extra,
    };
    saveSession(session);
    return session;
  }

  tokenCalls(): Call[] {
    return this.calls.filter((c) => c.url.pathname.endsWith('/oauth/token'));
  }
  listCalls(): Call[] {
    return this.calls.filter((c) => c.url.pathname.endsWith('/athlete/activities'));
  }
  revokeCalls(): Call[] {
    return this.calls.filter((c) => /\/oauth\/(revoke|deauthorize)$/.test(c.url.pathname));
  }

  readonly fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    );
    if (init.signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
    const body = init.body;
    const call: Call = {
      url,
      method: (init.method ?? 'GET').toUpperCase(),
      form: body instanceof URLSearchParams ? new URLSearchParams(body) : null,
      bearer: new Headers(init.headers).get('authorization'),
    };
    this.calls.push(call);
    happened.push(`request ${url.origin}${url.pathname}`);
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (!this.reachable || url.hostname !== 'www.strava.com')
      throw new TypeError('Failed to fetch');
    const reply = (status: number, value: unknown) =>
      new Response(JSON.stringify(value), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    if (call.url.pathname.endsWith('/oauth/token')) {
      const form = call.form ?? new URLSearchParams();
      const code = this.codes.get(form.get('code') ?? '');
      if (form.get('client_secret') !== CLIENT_SECRET || !code || code.used) {
        return reply(400, {
          message: 'Bad Request',
          errors: [{ resource: 'AuthorizationCode', field: 'code', code: 'invalid' }],
        });
      }
      code.used = true;
      const access = `acc${++this.serial}${'5e'.repeat(18)}`;
      this.tokens.add(access);
      return reply(200, {
        token_type: 'Bearer',
        access_token: access,
        refresh_token: `ref${this.serial}${'7a'.repeat(18)}`,
        expires_at: Math.floor(Date.now() / 1000) + 21_600,
        expires_in: 21_600,
        ...(this.scopeInTokenReply ? { scope: code.scopes.join(' ') } : {}),
        athlete: { id: 1, firstname: 'Robin', lastname: 'Example' },
      });
    }
    if (call.url.pathname.endsWith('/athlete/activities')) {
      if (this.listReply) {
        const forced = this.listReply();
        if (forced instanceof Error) throw forced;
        return forced;
      }
      if (!call.bearer || !this.tokens.has(call.bearer.replace(/^Bearer /, ''))) {
        return reply(401, { message: 'Authorization Error', errors: [] });
      }
      const page = Number(url.searchParams.get('page') ?? '1');
      return reply(200, page === 1 ? this.activities : []);
    }
    return new Response('', { status: 200 });
  };
}

let storage: MemoryStorage;
let strava: TinyStrava;
/** Addresses the app navigated to (location.assign). */
let navigations: string[];
/** Things in the order they happened: address-bar rewrites and network requests. */
let happened: string[];
let storageListeners: ((event: { key: string | null }) => void)[];
/** Listeners the app put on the window and the document, by event name. */
let listeners: Map<string, ((event: Record<string, unknown>) => void)[]>;
let page: { visibilityState: 'visible' | 'hidden' };

/** Fire a window or document event the way the browser would. */
function fire(type: string, event: Record<string, unknown> = {}): void {
  for (const listener of listeners.get(type) ?? []) listener(event);
}
let address: {
  href: string;
  origin: string;
  pathname: string;
  search: string;
  hash: string;
  hostname: string;
};

/** Open the app at `href`, as a fresh page load would. */
function visit(href: string): void {
  const url = new URL(href);
  address = {
    href: url.href,
    origin: url.origin,
    pathname: url.pathname,
    search: url.search,
    hash: url.hash,
    hostname: url.hostname,
  };
  vi.stubGlobal('location', {
    ...address,
    get href() {
      return address.href;
    },
    get search() {
      return address.search;
    },
    get hash() {
      return address.hash;
    },
    get pathname() {
      return address.pathname;
    },
    assign: (to: string) => {
      navigations.push(to);
    },
  });
}

/** A fresh copy of the controller, as each page load gets one. */
async function loadApp() {
  vi.resetModules();
  return import('../index');
}

/** Wait until the plugin reports that it is no longer busy. */
async function idle(): Promise<void> {
  for (let i = 0; i < 200; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (app.state.strava && app.state.strava.syncing === false) return;
  }
  throw new Error('the Strava plugin never became idle');
}

function redirectBack(params: Record<string, string>, extra = ''): string {
  return `${HOME}?${new URLSearchParams(params)}${extra}`;
}

function status(): Record<string, unknown> {
  expect(app.state.strava).not.toBeNull();
  return app.state.strava!;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  storage = new MemoryStorage();
  strava = new TinyStrava();
  navigations = [];
  happened = [];
  storageListeners = [];
  listeners = new Map();
  page = { visibilityState: 'visible' };
  app.purged.length = 0;
  app.purgedAfterIngests.length = 0;
  app.closedDuringPurge = false;
  app.busy = false;
  app.whilePurging = null;
  app.listeners.clear();
  app.abandoned = 0;
  app.cancel = null;
  app.whileStoring = null;
  app.settled = Promise.resolve();
  app.state.activities = [];
  app.state.loops = new Map();
  app.state.strava = null;
  app.state.territory = { areaM2: 0 };
  app.toasts.length = 0;
  app.ingested.length = 0;
  app.heldBefore.length = 0;
  app.forgotDeleted = 0;
  app.refused.length = 0;
  app.uncounted.length = 0;
  app.engineFails = false;
  app.removed.length = 0;
  app.native = false;
  app.opened.length = 0;
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('navigator', { onLine: true });
  vi.stubGlobal('fetch', strava.fetch);
  // The browser hands each kind of event its own shape; the test fires plain objects.
  type Listener = (event: Record<string, unknown>) => void;
  const addEventListener = (type: string, listener: Listener) => {
    if (type === 'storage') {
      storageListeners.push(listener as unknown as (event: { key: string | null }) => void);
    }
    listeners.set(type, [...(listeners.get(type) ?? []), listener]);
  };
  vi.stubGlobal('window', { addEventListener });
  vi.stubGlobal('document', {
    addEventListener,
    get visibilityState() {
      return page.visibilityState;
    },
  });
  vi.stubGlobal('history', {
    replaceState: (_state: unknown, _title: string, to: string) => {
      const next = new URL(to, address.href);
      address.href = next.href;
      address.pathname = next.pathname;
      address.search = next.search;
      address.hash = next.hash;
      happened.push(`address ${next.pathname}${next.search}${next.hash}`);
    },
  });
  visit(HOME);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  try {
    // Whatever happened, no secret and no one-time code ever belongs in an address or a message.
    const sensitive = [CLIENT_SECRET, ...strava.codes.keys()];
    for (const call of strava.calls) {
      for (const value of sensitive) expect(call.url.href).not.toContain(value);
    }
    for (const to of navigations) expect(to).not.toContain(CLIENT_SECRET);
    for (const toast of app.toasts) {
      for (const value of sensitive) expect(toast.text).not.toContain(value);
    }
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

// ---------------------------------------------------------------------------------------------
// Starting a sign-in
// ---------------------------------------------------------------------------------------------

describe('starting a sign-in', () => {
  it('remembers a random state and sends the browser to Strava with exactly that state', async () => {
    saveSession(KEYS);
    const plugin = await loadApp();
    plugin.beginConnect();
    expect(navigations).toHaveLength(1);
    const to = new URL(navigations[0]!);
    expect(to.origin + to.pathname).toBe('https://www.strava.com/oauth/authorize');
    const pending = loadPending();
    expect(pending).not.toBeNull();
    expect(to.searchParams.get('state')).toBe(pending!.state);
    expect(to.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(to.searchParams.get('redirect_uri')).toBe(HOME);
    // At least 128 bits, or the value could be guessed by trying.
    expect(pending!.state.replace(/^rl-/, '')).toMatch(/^[0-9a-f]{32,}$/);
    expect(pending!.startedAt).toBe(T0);
  });

  it('takes the state from the cryptographic random source, a new one for each new sign-in', async () => {
    saveSession(KEYS);
    let fill = 0xa0;
    const getRandomValues = vi.fn((bytes: Uint8Array) => {
      bytes.fill(fill++);
      return bytes;
    });
    vi.stubGlobal('crypto', { getRandomValues });
    const random = vi.spyOn(Math, 'random');
    const plugin = await loadApp();
    plugin.beginConnect();
    const first = loadPending()!.state;
    expect(first).toBe(`rl-${'a0'.repeat(16)}`);
    expect(random).not.toHaveBeenCalled();

    // A sign-in that was finished or abandoned leaves nothing to reuse.
    savePending(null);
    plugin.beginConnect();
    const second = loadPending()!.state;
    expect(second).not.toBe(first);
    expect(new URL(navigations[1]!).searchParams.get('state')).toBe(second);
  });

  it('does nothing without stored keys', async () => {
    const plugin = await loadApp();
    plugin.beginConnect();
    expect(navigations).toEqual([]);
    expect(loadPending()).toBeNull();
  });

  it('lets a second press of "Connect" a few minutes after the first finish the sign-in', async () => {
    saveSession(KEYS);
    const plugin = await loadApp();
    plugin.beginConnect();
    vi.setSystemTime(T0 + 5 * 60_000);
    plugin.beginConnect();
    const state = new URL(navigations[1]!).searchParams.get('state')!;

    vi.setSystemTime(T0 + 9 * 60_000);
    const code = strava.issueCode();
    visit(redirectBack({ state, code, scope: 'read,activity:read_all' }));
    await (await loadApp()).initStrava();
    expect(isConnected(loadSession())).toBe(true);
    expect(strava.tokenCalls()).toHaveLength(1);
  });

  // Once a bug, since fixed (index.ts, beginConnect): a sign-in that is already under way is
  // reused, state AND start time (`loadPending() ?? { state: randomState(), startedAt: Date.now()
  // }`), so that a code obtained in another window still matches. But the half hour it is good for
  // keeps counting from the FIRST press. Someone who gave up on Strava's page, comes back 29
  // minutes later and presses "Connect with Strava" again gets one minute to finish; after the
  // password and the two-step check the returning code is treated as one this browser never asked
  // for, and the paste box then answers "Start with Connect with Strava". The sign-in fails for no
  // visible reason.
  it('gives a sign-in that is started again its full half hour', async () => {
    saveSession(KEYS);
    const plugin = await loadApp();
    plugin.beginConnect(); // first attempt, abandoned on Strava's page
    vi.setSystemTime(T0 + 29 * 60_000);
    plugin.beginConnect(); // second attempt
    const state = new URL(navigations[1]!).searchParams.get('state')!;
    expect(state).toBe(loadPending()!.state);

    vi.setSystemTime(T0 + 33 * 60_000); // four minutes on Strava's page
    const code = strava.issueCode();
    visit(redirectBack({ state, code, scope: 'read,activity:read_all' }));
    await (await loadApp()).initStrava();
    expect(isConnected(loadSession())).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// The way back from Strava
// ---------------------------------------------------------------------------------------------

describe("coming back from Strava's sign-in page", () => {
  const STATE = `rl-${'5f'.repeat(16)}`;

  beforeEach(() => {
    saveSession(KEYS);
    savePending({ state: STATE, startedAt: T0 - 60_000 });
    strava.activities = [stravaRun(9_000_000_001), stravaRun(9_000_000_002)];
  });

  it('finishes the sign-in when the state is the one this browser started with, then syncs', async () => {
    const code = strava.issueCode();
    visit(redirectBack({ state: STATE, code, scope: 'read,activity:read_all' }));
    const plugin = await loadApp();
    await plugin.initStrava();

    expect(strava.tokenCalls()).toHaveLength(1);
    expect(strava.tokenCalls()[0]!.form!.get('code')).toBe(code);
    expect(isConnected(loadSession())).toBe(true);
    expect(loadPending()).toBeNull();
    expect(status().connected).toBe(true);
    expect(status().athleteName).toBe('Robin Example');
    expect(status().syncing).toBe(false);
    expect(status().error).toBeNull();
    expect(app.ingested).toHaveLength(1);
    expect(app.ingested[0]!.map((run) => run.sourceId)).toEqual(['9000000001', '9000000002']);
    expect(typeof loadSession()?.lastSyncAt).toBe('number');
  });

  it('takes the code out of the address bar before anything is sent, and keeps the rest of the address', async () => {
    const code = strava.issueCode();
    visit(
      redirectBack(
        { map: 'blank', state: STATE, code, scope: 'read,activity:read_all' },
        '#12/48.1/11.5',
      ),
    );
    const plugin = await loadApp();
    await plugin.initStrava();

    // A code left in the address would sit in the browser history and in anything the page loads.
    expect(happened[0]).toBe('address /rilling/?map=blank#12/48.1/11.5');
    expect(happened.findIndex((e) => e.startsWith('request'))).toBeGreaterThan(0);
    expect(address.href).toBe(`${HOME}?map=blank#12/48.1/11.5`);
    expect(address.href).not.toContain(code);
    expect(address.href).not.toContain(STATE);
  });

  const forgeries: [string, (code: string) => string, () => void][] = [
    [
      'a state this browser never issued',
      (code) =>
        redirectBack({ state: `rl-${'66'.repeat(16)}`, code, scope: 'read,activity:read_all' }),
      () => undefined,
    ],
    [
      'the right state, but half an hour too late',
      (code) => redirectBack({ state: STATE, code, scope: 'read,activity:read_all' }),
      () => vi.setSystemTime(T0 + 31 * 60_000),
    ],
    [
      'a well-formed state while no sign-in is under way',
      (code) => redirectBack({ state: STATE, code }),
      () => savePending(null),
    ],
    [
      'the right state in capitals',
      (code) => redirectBack({ state: STATE.toUpperCase(), code }),
      () => undefined,
    ],
    [
      'the right state with something added',
      (code) => redirectBack({ state: `${STATE}00`, code }),
      () => undefined,
    ],
    [
      'only the beginning of the right state',
      (code) => redirectBack({ state: STATE.slice(0, 10), code }),
      () => undefined,
    ],
    ['an empty state', (code) => redirectBack({ state: '', code }), () => undefined],
    ['no state at all', (code) => redirectBack({ code }), () => undefined],
    [
      'the right state given twice, the forged one first',
      (code) => `${HOME}?state=rl-${'66'.repeat(16)}&state=${STATE}&code=${code}`,
      () => undefined,
    ],
    [
      'the right state hidden in the fragment',
      (code) => `${HOME}?code=${code}&state=rl-${'66'.repeat(16)}#state=${STATE}`,
      () => undefined,
    ],
  ];
  for (const [label, link, arrange] of forgeries) {
    it(`does not use a code that arrives with ${label}`, async () => {
      // The code itself is perfectly good at Strava: it was issued to someone else's account.
      const code = strava.issueCode();
      arrange();
      visit(link(code));
      const plugin = await loadApp();
      await plugin.initStrava();
      expect(strava.tokenCalls()).toHaveLength(0);
      expect(strava.calls).toHaveLength(0);
      expect(isConnected(loadSession())).toBe(false);
      expect(status().connected).toBe(false);
      expect(app.ingested).toEqual([]);
      expect(strava.codes.get(code)!.used).toBe(false);
    });
  }

  it('cannot be talked into using a forged code through the paste box either', async () => {
    const code = strava.issueCode();
    const forgedState = `rl-${'66'.repeat(16)}`;
    visit(redirectBack({ state: forgedState, code, scope: 'read,activity:read_all' }));
    const plugin = await loadApp();
    await plugin.initStrava();
    // The app offers a code it did not ask for as something to paste (the iPhone hand-over)...
    const offered = status().strandedCode;
    expect(typeof offered).toBe('string');
    // ...and pasting exactly what it offered, here, is still refused: the state does not match.
    await plugin.submitPastedCode(String(offered));
    await plugin.submitPastedCode(redirectBack({ state: forgedState, code }));
    expect(strava.tokenCalls()).toHaveLength(0);
    expect(isConnected(loadSession())).toBe(false);
    // The athlete's own sign-in, still under way, is not disturbed by the forged link.
    expect(loadPending()?.state).toBe(STATE);
  });

  it('uses a redirect only once', async () => {
    const code = strava.issueCode();
    const link = redirectBack({ state: STATE, code, scope: 'read,activity:read_all' });
    visit(link);
    await (await loadApp()).initStrava();
    expect(strava.tokenCalls()).toHaveLength(1);

    // The same address again (history, a restored tab, a shared screenshot of the address bar).
    visit(link);
    await (await loadApp()).initStrava();
    await idle();
    expect(strava.tokenCalls()).toHaveLength(1);
    expect(isConnected(loadSession())).toBe(true);
  });

  it('treats "access denied" as a cancelled sign-in: nothing is sent, nothing is half done', async () => {
    visit(redirectBack({ state: STATE, error: 'access_denied' }));
    const plugin = await loadApp();
    await plugin.initStrava();
    expect(strava.calls).toHaveLength(0);
    expect(isConnected(loadSession())).toBe(false);
    expect(loadPending()).toBeNull();
    expect(status().awaitingCode).toBe(false);
    expect(address.href).toBe(HOME);
    expect(app.toasts).toHaveLength(1);
    expect(app.toasts[0]!.kind).not.toBe('error');
  });

  // Once a bug, since fixed (index.ts, handleRedirect): the "sign-in was cancelled" branch runs
  // before the state is compared with the one this browser issued. Any link of the form
  // `?state=rl-anything&error=x` therefore throws away the sign-in that is under way (and shows
  // "Strava sign-in was cancelled."). When the athlete then comes back from Strava with a perfectly
  // good code, the app no longer recognises it and falls back to the paste box, which answers
  // "Start with Connect with Strava". Nothing is stolen, but a stranger's link can make signing in
  // fail.
  it('does not let a forged "cancelled" link throw away the sign-in that is under way', async () => {
    visit(redirectBack({ state: `rl-${'66'.repeat(16)}`, error: 'access_denied' }));
    await (await loadApp()).initStrava();
    expect(strava.calls).toHaveLength(0);
    expect(loadPending()?.state).toBe(STATE);
  });

  it('leaves alone a code that is not addressed to this app', async () => {
    // Another tool on the same site may use ?code=&state= for a sign-in of its own.
    const link = `${HOME}?code=${'9'.repeat(40)}&state=xyz-other-tool`;
    visit(link);
    await (await loadApp()).initStrava();
    expect(strava.calls).toHaveLength(0);
    expect(address.href).toBe(link);
    expect(happened).toEqual([]);
    expect(loadPending()?.state).toBe(STATE);
  });

  it('refuses a sign-in without access to activities and says what to do about it', async () => {
    strava.scopeInTokenReply = false;
    const code = strava.issueCode(['read']);
    visit(redirectBack({ state: STATE, code, scope: 'read' }));
    const plugin = await loadApp();
    await plugin.initStrava();
    expect(isConnected(loadSession())).toBe(false);
    expect(status().connected).toBe(false);
    expect(String(status().error)).toMatch(/activit/i);
    expect(app.ingested).toEqual([]);
    expect(strava.listCalls()).toHaveLength(0);
  });

  it('reports a failed code exchange and stays signed out', async () => {
    strava.reachable = false;
    const code = strava.issueCode();
    visit(redirectBack({ state: STATE, code, scope: 'read,activity:read_all' }));
    const plugin = await loadApp();
    await plugin.initStrava();
    expect(isConnected(loadSession())).toBe(false);
    expect(status().syncing).toBe(false);
    expect(typeof status().error).toBe('string');
    expect(app.toasts.some((t) => t.kind === 'error')).toBe(true);
    expect(address.href).toBe(HOME);
  });
});

// ---------------------------------------------------------------------------------------------
// The iPhone app: Strava's sign-in leaves for Safari and comes back by opening the app
// ---------------------------------------------------------------------------------------------

describe('signing in from the iPhone app', () => {
  const STATE = `rl-${'5f'.repeat(16)}`;
  const APP_ADDRESS = 'rilling://localhost/strava';
  // Where the page inside the app lives; no browser can be sent there.
  const INSIDE = 'capacitor://localhost/';

  /** iOS opens the app with an address, as it does when Safari follows Strava's redirect. */
  async function openAppWith(address: string): Promise<void> {
    expect(app.opened).toHaveLength(1);
    app.opened[0]!({ url: address });
    for (let i = 0; i < 50; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  }

  const back = (params: Record<string, string>) => `${APP_ADDRESS}?${new URLSearchParams(params)}`;

  beforeEach(() => {
    app.native = true;
    visit(INSIDE);
    saveSession(KEYS);
    strava.activities = [stravaRun(9_000_000_001)];
  });

  it('asks Strava to send the sign-in back to the app, not to a web page', async () => {
    const plugin = await loadApp();
    await plugin.initStrava();
    plugin.beginConnect();
    const to = new URL(navigations[0]!);
    expect(to.searchParams.get('redirect_uri')).toBe(APP_ADDRESS);
    // What to type into Strava's form: "localhost" is the one callback domain Strava accepts for
    // an address like the app's.
    expect(plugin.stravaSetupInfo()).toEqual({
      callbackDomain: 'localhost',
      website: 'http://localhost',
    });
  });

  it('finishes the sign-in when iOS opens the app with the address Strava sent', async () => {
    const plugin = await loadApp();
    await plugin.initStrava();
    plugin.beginConnect();
    const state = loadPending()!.state;
    const code = strava.issueCode();
    await openAppWith(back({ state, code, scope: 'read,activity:read_all' }));
    await idle();

    expect(strava.tokenCalls()).toHaveLength(1);
    expect(strava.tokenCalls()[0]!.form!.get('code')).toBe(code);
    expect(isConnected(loadSession())).toBe(true);
    expect(loadPending()).toBeNull();
    expect(status().connected).toBe(true);
    expect(app.ingested).toHaveLength(1);
    // The page inside the app never went anywhere.
    expect(happened.filter((e) => e.startsWith('address'))).toEqual([]);
  });

  it('calls the sign-in off when Strava reports that access was refused', async () => {
    savePending({ state: STATE, startedAt: T0 - 60_000 });
    const plugin = await loadApp();
    await plugin.initStrava();
    await openAppWith(back({ state: STATE, error: 'access_denied' }));
    expect(loadPending()).toBeNull();
    expect(app.toasts.at(-1)?.text).toBe('Strava sign-in was cancelled.');
    expect(strava.tokenCalls()).toHaveLength(0);
  });

  const strays: [string, (code: string) => string][] = [
    [
      'a link that carries a state this app did not make',
      (code) => back({ state: `rl-${'66'.repeat(16)}`, code }),
    ],
    ['a link without a state', (code) => back({ code })],
    [
      'a link to another place in the app',
      (code) => `rilling://localhost/other?${new URLSearchParams({ state: STATE, code })}`,
    ],
    [
      'a link to another host',
      (code) => `rilling://evil.example/strava?${new URLSearchParams({ state: STATE, code })}`,
    ],
    [
      'a web address',
      (code) => `https://localhost/strava?${new URLSearchParams({ state: STATE, code })}`,
    ],
    ['something that is not an address', () => 'not an address'],
    ['an empty address', () => ''],
  ];
  it.each(strays)(
    'ignores %s: any web page can make a link that opens the app',
    async (_, make) => {
      savePending({ state: STATE, startedAt: T0 - 60_000 });
      const plugin = await loadApp();
      await plugin.initStrava();
      // An attacker's own code, valid at Strava: accepting it would tie the app to their account.
      await openAppWith(make(strava.issueCode()));
      expect(strava.tokenCalls()).toHaveLength(0);
      expect(isConnected(loadSession())).toBe(false);
      // The sign-in that is under way is not thrown away either, and nothing is shown.
      expect(loadPending()?.state).toBe(STATE);
      expect(status().strandedCode ?? null).toBeNull();
      expect(app.toasts).toEqual([]);
    },
  );

  it('uses no link when no sign-in is waiting here, and says that the sign-in has to be started again', async () => {
    const plugin = await loadApp();
    await plugin.initStrava();
    await openAppWith(back({ state: STATE, code: strava.issueCode() }));
    expect(strava.tokenCalls()).toHaveLength(0);
    expect(status().strandedCode ?? null).toBeNull();
    expect(isConnected(loadSession())).toBe(false);
    // A sign-in that took too long comes back like this: without a word the user would sit
    // before a page on which nothing happened.
    expect(app.toasts.map((t) => t.text)).toEqual([
      'That Strava sign-in is no longer waiting here. Press Connect with Strava again.',
    ]);
  });

  it('says nothing about such a link when Strava is connected already', async () => {
    strava.connected();
    const plugin = await loadApp();
    await plugin.initStrava();
    await idle();
    app.toasts.length = 0;
    await openAppWith(back({ state: STATE, code: strava.issueCode() }));
    expect(strava.tokenCalls()).toHaveLength(0);
    expect(app.toasts).toEqual([]);
  });

  it('takes the whole address pasted by hand when iOS did not open the app', async () => {
    const plugin = await loadApp();
    await plugin.initStrava();
    plugin.beginConnect();
    const state = loadPending()!.state;
    const code = strava.issueCode();
    await plugin.submitPastedCode(back({ state, code, scope: 'read,activity:read_all' }));
    await idle();
    expect(isConnected(loadSession())).toBe(true);
  });

  it('does not listen for addresses in a browser', async () => {
    app.native = false;
    visit(HOME);
    const plugin = await loadApp();
    await plugin.initStrava();
    expect(app.opened).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------
// Pasting a code by hand (the installed iPhone app)
// ---------------------------------------------------------------------------------------------

describe('a pasted sign-in code', () => {
  const STATE = `rl-${'5f'.repeat(16)}`;

  beforeEach(() => {
    saveSession(KEYS);
    savePending({ state: STATE, startedAt: T0 - 60_000 });
  });

  it('is used when it comes with the state of the sign-in started here', async () => {
    const plugin = await loadApp();
    const code = strava.issueCode();
    await plugin.submitPastedCode(`  ${code}.${STATE}\n`);
    expect(strava.tokenCalls()).toHaveLength(1);
    expect(isConnected(loadSession())).toBe(true);
    expect(loadPending()).toBeNull();
  });

  it('is used when pasted as the whole address Strava sent the browser to', async () => {
    const plugin = await loadApp();
    const code = strava.issueCode();
    await plugin.submitPastedCode(
      redirectBack({ state: STATE, code, scope: 'read,activity:read_all' }),
    );
    expect(strava.tokenCalls()).toHaveLength(1);
    expect(isConnected(loadSession())).toBe(true);
  });

  it('honours the scope in a pasted address: no activity access, no connection', async () => {
    strava.scopeInTokenReply = false;
    const plugin = await loadApp();
    const code = strava.issueCode(['read']);
    await plugin.submitPastedCode(redirectBack({ state: STATE, code, scope: 'read' }));
    expect(isConnected(loadSession())).toBe(false);
  });

  const refused: [string, (code: string) => string, () => void][] = [
    ['the state of another sign-in', (code) => `${code}.rl-${'66'.repeat(16)}`, () => undefined],
    [
      'an address carrying the state of another sign-in',
      (code) => redirectBack({ state: `rl-${'66'.repeat(16)}`, code }),
      () => undefined,
    ],
    [
      'the right state after the sign-in has run out',
      (code) => `${code}.${STATE}`,
      () => vi.setSystemTime(T0 + 31 * 60_000),
    ],
    ['no sign-in under way', (code) => `${code}.${STATE}`, () => savePending(null)],
    ['an empty state after the dot', (code) => `${code}.`, () => undefined],
    // A code on its own says nothing about where it came from. It is only ever taken as the
    // answer to a sign-in this browser started and is still waiting for.
    ['nothing but the code while no sign-in is under way', (code) => code, () => savePending(null)],
    [
      'nothing but the code after the sign-in has run out',
      (code) => code,
      () => vi.setSystemTime(T0 + 31 * 60_000),
    ],
  ];
  for (const [label, text, arrange] of refused) {
    it(`is refused with ${label}`, async () => {
      const plugin = await loadApp();
      const code = strava.issueCode();
      arrange();
      await plugin.submitPastedCode(text(code));
      expect(strava.calls).toHaveLength(0);
      expect(isConnected(loadSession())).toBe(false);
      expect(app.toasts).toHaveLength(1);
      expect(app.toasts[0]!.kind).toBe('error');
    });
  }

  const garbage = [
    '',
    '   ',
    'hello',
    '12345',
    `${'z'.repeat(40)}.${STATE}`,
    `<script>alert(1)</script>.${STATE}`,
    `../../oauth/revoke?x=${'a'.repeat(40)}`,
    `${'a'.repeat(400)}.${STATE}`,
    'https://',
    'https://www.strava.com/oauth/authorize',
    `javascript:alert(1)//${'a'.repeat(40)}`,
  ];
  for (const text of garbage) {
    it(`sends nothing for ${JSON.stringify(text.slice(0, 40))}`, async () => {
      const plugin = await loadApp();
      await plugin.submitPastedCode(text);
      expect(strava.calls).toHaveLength(0);
      expect(isConnected(loadSession())).toBe(false);
      // Refusing what was pasted does not throw away the sign-in that is under way.
      expect(loadPending()?.state).toBe(STATE);
      expect(app.toasts).toHaveLength(1);
    });
  }
});

// ---------------------------------------------------------------------------------------------
// The API keys
// ---------------------------------------------------------------------------------------------

describe('saving the API keys', () => {
  it('accepts what Strava hands out, with stray spaces from copying', async () => {
    const plugin = await loadApp();
    expect(plugin.saveCredentials(` ${CLIENT_ID}\t`, `\n${CLIENT_SECRET}  `)).toBeNull();
    expect(loadSession()).toEqual(KEYS);
    expect(plugin.storedCredentials()).toEqual({ ...KEYS, customApiBase: '' });
    expect(status().configured).toBe(true);
    expect(status().connected).toBe(false);
  });

  const bad: [string, string, string][] = [
    ['an empty client id', '', CLIENT_SECRET],
    ['a client id with letters', '12a456', CLIENT_SECRET],
    ['a client id with a query', '123456&client_secret=x', CLIENT_SECRET],
    ['an empty secret', CLIENT_ID, ''],
    ['a secret that is too short', CLIENT_ID, 'abc123'],
    ['a secret with other characters', CLIENT_ID, `${'g'.repeat(39)}!`],
    ['a secret with a line break in the middle', CLIENT_ID, `${'a'.repeat(20)}\n${'b'.repeat(20)}`],
  ];
  for (const [label, id, secret] of bad) {
    it(`explains and stores nothing for ${label}`, async () => {
      const plugin = await loadApp();
      const message = plugin.saveCredentials(id, secret);
      expect(typeof message).toBe('string');
      expect(message!.length).toBeGreaterThan(10);
      expect(loadSession()).toBeNull();
      expect(storage.length).toBe(0);
    });
  }

  it('keeps the connection when the same keys are saved again', async () => {
    const session = strava.connected();
    const plugin = await loadApp();
    expect(plugin.saveCredentials(CLIENT_ID, CLIENT_SECRET)).toBeNull();
    expect(loadSession()).toEqual(session);
  });

  it('drops the tokens when the keys change: they belong to the other application', async () => {
    strava.connected({ customApiBase: 'https://proxy.example/strava', lastSyncAt: 5 });
    const plugin = await loadApp();
    expect(plugin.saveCredentials('654321', CLIENT_SECRET)).toBeNull();
    const session = loadSession()!;
    expect(session.clientId).toBe('654321');
    expect(isConnected(session)).toBe(false);
    expect(session.accessToken).toBeUndefined();
    expect(session.refreshToken).toBeUndefined();
    expect(session.athleteName).toBeUndefined();
    expect(status().connected).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// Syncing: what gets removed, and when not
// ---------------------------------------------------------------------------------------------

describe('a sync', () => {
  const cached = (id: number): StoredRun => ({
    id: `strava:${id}`,
    source: 'strava',
    cachedAt: T0 - 86_400_000,
  });
  const imported: StoredRun = { id: 'file:morning.gpx', source: 'file' };
  /** A run from the Strava export file: same source name, but never fetched through the API. */
  const fromExport: StoredRun = { id: 'strava:7000000001', source: 'strava' };

  beforeEach(() => {
    app.state.activities = [cached(9_000_000_001), cached(9_000_000_002), imported, fromExport];
  });

  it('hands every listed run with a route to the engine and removes cached runs Strava no longer lists', async () => {
    strava.connected();
    strava.activities = [
      stravaRun(9_000_000_003),
      stravaRun(9_000_000_001),
      {
        id: 9_000_000_004,
        id_str: '9000000004',
        sport_type: 'Run',
        trainer: true,
        map: { summary_polyline: '' },
      },
      {
        id: 9_000_000_005,
        id_str: '9000000005',
        sport_type: 'VirtualRun',
        map: { summary_polyline: POLYLINE },
      },
    ];
    const plugin = await loadApp();
    await plugin.syncStrava();

    expect(app.ingested).toHaveLength(1);
    const handed = app.ingested[0] as ParsedActivity[];
    expect(handed.map((run) => run.sourceId)).toEqual(['9000000003', '9000000001']);
    // 9000000002 was deleted on Strava; the file import and the export run are none of its
    // business.
    expect(app.removed.flat()).toEqual(['strava:9000000002']);
    expect(app.state.activities.map((a) => a.id).sort()).toEqual(
      ['file:morning.gpx', 'strava:7000000001', 'strava:9000000001', 'strava:9000000003'].sort(),
    );
    expect(loadSession()?.lastSyncAt).toBe(T0);
    expect(status().syncing).toBe(false);
    expect(status().error).toBeNull();
  });

  const failures: [string, () => Response | Error][] = [
    ['Strava cannot be reached', () => new TypeError('Failed to fetch')],
    [
      'the request limit is used up',
      () => new Response('{"message":"Rate Limit Exceeded"}', { status: 429 }),
    ],
    ['Strava is down', () => new Response('<html>Bad Gateway</html>', { status: 502 })],
    [
      'the application is inactive',
      () =>
        new Response(
          '{"message":"Forbidden","errors":[{"resource":"Application","field":"Status","code":"Inactive"}]}',
          { status: 403 },
        ),
    ],
  ];
  for (const [label, reply] of failures) {
    it(`removes nothing and records no sync when ${label}`, async () => {
      strava.connected({ lastSyncAt: 1234 });
      strava.listReply = reply;
      const before = [...app.state.activities];
      const plugin = await loadApp();
      await plugin.syncStrava();
      expect(app.removed.flat()).toEqual([]);
      expect(app.ingested).toEqual([]);
      expect(app.state.activities).toEqual(before);
      expect(loadSession()?.lastSyncAt).toBe(1234);
      expect(status().syncing).toBe(false);
      expect(typeof status().error).toBe('string');
      expect(String(status().error)).not.toMatch(/undefined|\[object|TypeError|<html/);
      expect(isConnected(loadSession())).toBe(true);
    });
  }

  // Once a bug, since fixed (api.ts, listActivities, with its consequence in syncStrava): a reply
  // with status 200 that is not a list (here `{}`) is taken for the empty page that ends the
  // listing. The sync then believes the account has no activities and removes every cached Strava
  // run as "gone from Strava". The runs come back with the next good sync, but the territory map is
  // empty until then. Reported once, under api.ts; this test shows what it costs. See the matching
  // test in api.test.ts for the suggested fix.
  it('does not wipe the cached runs when Strava answers 200 with something that is not a list', async () => {
    strava.connected();
    strava.listReply = () => new Response('{}', { status: 200 });
    const plugin = await loadApp();
    await plugin.syncStrava();
    expect(app.removed.flat()).toEqual([]);
  });

  it('does nothing when not signed in', async () => {
    saveSession(KEYS);
    const plugin = await loadApp();
    await plugin.syncStrava();
    expect(strava.calls).toHaveLength(0);
    expect(app.removed).toEqual([]);
  });

  it('starts by itself on opening the app when the last sync is over a quarter of an hour old, and only then', async () => {
    strava.connected({ lastSyncAt: T0 - 16 * 60_000 });
    strava.activities = [stravaRun(9_000_000_001), stravaRun(9_000_000_002)];
    await (await loadApp()).initStrava();
    await idle();
    expect(strava.listCalls().length).toBeGreaterThan(0);
    expect(loadSession()?.lastSyncAt).toBe(T0);

    strava.calls.length = 0;
    await (await loadApp()).initStrava();
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(strava.calls).toHaveLength(0);
  });

  it('shows the connection at once on opening, and holds the first sync until the territory is ready', async () => {
    strava.connected({ lastSyncAt: T0 - 3 * 3_600_000 });
    strava.activities = [stravaRun(9000000100)];
    let ready!: () => void;
    app.settled = new Promise<void>((resolve) => (ready = resolve));
    const plugin = await loadApp();
    const started = plugin.initStrava();
    for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    // After an update that changes how loops are found, the rebuild takes minutes with many
    // runs: the card must not say "never set up" for all that time.
    expect(status().connected).toBe(true);
    expect(strava.listCalls()).toHaveLength(0);
    ready();
    await started;
    await idle();
    expect(strava.listCalls().length).toBeGreaterThan(0);
    expect(app.ingested.flat().map((r) => r.sourceId)).toEqual(['9000000100']);
  });

  describe('runs that came without their start or finish', () => {
    // Strava can hide both ends of a route and still say where the run began and ended. The
    // line is taken as it comes, so a loop that closes in the hidden part stays open; the card
    // says how many runs that was, and what to do.
    const FAR_FROM_THE_LINE = [48.2, 11.7];
    const hiddenEnds = (id: number): StravaActivity => ({
      ...stravaRun(id),
      start_latlng: FAR_FROM_THE_LINE,
      end_latlng: FAR_FROM_THE_LINE,
    });
    const NOTE_FOR_TWO =
      'At the last sync, 2 runs came from Strava without their start or finish and were left open. If you did go all the way round, press “Close the loop” on the run’s card where it is offered. Or import your Strava export, described below: its files hold the whole route.';

    beforeEach(() => {
      app.state.activities = [];
    });

    it('are counted when their ends were left apart, and the card says what to do', async () => {
      strava.connected();
      strava.activities = [hiddenEnds(1), hiddenEnds(2), stravaRun(3)];
      for (const id of ['strava:1', 'strava:2', 'strava:3']) {
        app.state.loops.set(id, { unjoined: 'far' });
      }
      const plugin = await loadApp();
      expect(plugin.hiddenEndsNote()).toBeNull();
      await plugin.syncStrava();
      // Run 3 was left open as well, but nothing of it is missing: it is as open as it was run.
      expect(loadSession()?.hiddenEnds).toBe(2);
      expect(plugin.hiddenEndsNote()).toBe(NOTE_FOR_TWO);
    });

    it('says "1 run" for one', async () => {
      strava.connected();
      strava.activities = [hiddenEnds(1), stravaRun(2)];
      app.state.loops.set('strava:1', { unjoined: 'long' });
      const plugin = await loadApp();
      await plugin.syncStrava();
      expect(plugin.hiddenEndsNote()).toBe(
        'At the last sync, 1 run came from Strava without its start or finish and was left open. If you did go all the way round, press “Close the loop” on the run’s card where it is offered. Or import your Strava export, described below: its files hold the whole route.',
      );
    });

    it('do not count once their ends are joined, when a copy from a file is here instead, or when they claim nothing anyway', async () => {
      strava.connected();
      strava.activities = [1, 2, 3, 4, 5, 6, 7].map(hiddenEnds);
      // 1: the two ends of the line are near each other and the loop finder joined them, or the
      //    user closed the run by hand. Either way nothing says they were left apart.
      app.state.loops.set('strava:1', {});
      // 2: each end was joined to ground the run covers at another time. (The loop finder draws
      //    no such line for a run that came without its start or finish. Loops that hold one
      //    all the same say that the run did close.)
      app.state.loops.set('strava:2', { unjoined: 'passed', joins: [{}, {}] });
      // 3: left open. It counts.
      app.state.loops.set('strava:3', { unjoined: 'passed' });
      // 4: here from the Strava export, which holds the whole route. The engine keeps that copy.
      app.state.activities.push({ id: 'strava:4', source: 'strava' });
      app.refused.push('strava:4');
      app.state.loops.set('strava:4', { unjoined: 'far' });
      // 5: its file was imported under the file's own name, and the engine takes the listed run
      //    for the same one.
      app.refused.push('strava:5');
      // 6: the loop finder has not said anything about it. Nothing is claimed about it either.
      // 7: left open, but the user pressed "Don't count this run" (or it is a ride, and rides
      //    are switched off): its loops claim nothing either way.
      app.state.loops.set('strava:7', { unjoined: 'far' });
      app.uncounted.push('strava:7');
      const plugin = await loadApp();
      await plugin.syncStrava();
      expect(loadSession()?.hiddenEnds).toBe(1);
      expect(plugin.hiddenEndsNote()).toContain('1 run came from Strava');
    });

    it('are counted afresh by every sync, and the note goes when none is left', async () => {
      strava.connected();
      strava.activities = [hiddenEnds(1), hiddenEnds(2)];
      app.state.loops.set('strava:1', { unjoined: 'far' });
      app.state.loops.set('strava:2', { unjoined: 'far' });
      const plugin = await loadApp();
      await plugin.syncStrava();
      expect(plugin.hiddenEndsNote()).toBe(NOTE_FOR_TWO);

      // The user pressed "Close the loop" on both cards.
      app.state.loops.set('strava:1', {});
      app.state.loops.set('strava:2', {});
      // The count is that of the last sync, as the note says, until the next one.
      expect(plugin.hiddenEndsNote()).toBe(NOTE_FOR_TWO);
      await plugin.syncStrava();
      expect(loadSession()?.hiddenEnds).toBeUndefined();
      expect(plugin.hiddenEndsNote()).toBeNull();
    });

    it('keep their count through a sync that fails, and through a reload', async () => {
      strava.connected();
      strava.activities = [hiddenEnds(1), hiddenEnds(2)];
      app.state.loops.set('strava:1', { unjoined: 'far' });
      app.state.loops.set('strava:2', { unjoined: 'far' });
      const plugin = await loadApp();
      await plugin.syncStrava();
      strava.listReply = () => new Response('', { status: 503 });
      await plugin.syncStrava();
      expect(plugin.hiddenEndsNote()).toBe(NOTE_FOR_TWO);
      expect((await loadApp()).hiddenEndsNote()).toBe(NOTE_FOR_TWO);
    });

    it('are not spoken of once Strava is disconnected, or the sign-in has gone', async () => {
      strava.connected();
      strava.activities = [hiddenEnds(1), hiddenEnds(2)];
      app.state.loops.set('strava:1', { unjoined: 'far' });
      app.state.loops.set('strava:2', { unjoined: 'far' });
      const plugin = await loadApp();
      await plugin.syncStrava();
      expect(plugin.hiddenEndsNote()).toBe(NOTE_FOR_TWO);

      // Strava ended the sign-in: the runs stay for up to a week, but the card is about signing
      // in again.
      const signedIn = loadSession()!;
      patchSession({ accessToken: undefined, refreshToken: undefined, expiresAt: undefined });
      expect(plugin.hiddenEndsNote()).toBeNull();
      saveSession(signedIn);
      expect(plugin.hiddenEndsNote()).toBe(NOTE_FOR_TWO);

      await plugin.disconnectStrava();
      expect(loadSession()?.hiddenEnds).toBeUndefined();
      expect(plugin.hiddenEndsNote()).toBeNull();
    });

    it('copes with a count that does not read right', async () => {
      strava.connected({ hiddenEnds: 'many' as never });
      const plugin = await loadApp();
      expect(plugin.hiddenEndsNote()).toBeNull();
      for (const odd of [0, -3, 2.5, NaN, Infinity]) {
        patchSession({ hiddenEnds: odd });
        expect(plugin.hiddenEndsNote(), String(odd)).toBeNull();
      }
    });
  });

  describe('when the app comes back to the front without being loaded afresh', () => {
    // An installed phone app is hardly ever reloaded: it is put away and brought back. The run
    // done in between has to arrive all the same.
    async function opened(): Promise<void> {
      strava.connected({ lastSyncAt: T0 });
      strava.activities = [stravaRun(9_000_000_001)];
      await (await loadApp()).initStrava();
      expect(strava.calls).toHaveLength(0);
    }
    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 30));

    it('syncs when it becomes visible again after a run', async () => {
      await opened();
      vi.setSystemTime(T0 + 45 * 60_000);
      page.visibilityState = 'hidden';
      fire('visibilitychange');
      await settle();
      expect(strava.calls).toHaveLength(0);
      page.visibilityState = 'visible';
      fire('visibilitychange');
      await settle();
      expect(strava.listCalls().length).toBeGreaterThan(0);
      expect(loadSession()?.lastSyncAt).toBe(T0 + 45 * 60_000);
    });

    it('syncs when the page is restored from the back/forward cache, and when the device comes back online', async () => {
      await opened();
      vi.setSystemTime(T0 + 20 * 60_000);
      fire('pageshow', { persisted: false });
      await settle();
      expect(strava.calls).toHaveLength(0);
      fire('pageshow', { persisted: true });
      await settle();
      expect(strava.listCalls().length).toBeGreaterThan(0);

      strava.calls.length = 0;
      vi.setSystemTime(T0 + 60 * 60_000);
      fire('online');
      await settle();
      expect(strava.listCalls().length).toBeGreaterThan(0);
    });

    it('leaves Strava alone when the last sync was minutes ago, however often the app is brought forward', async () => {
      await opened();
      for (let minute = 1; minute <= 14; minute++) {
        vi.setSystemTime(T0 + minute * 60_000);
        fire('visibilitychange');
        fire('pageshow', { persisted: true });
        fire('online');
      }
      await settle();
      expect(strava.calls).toHaveLength(0);
    });

    it('does not start a second sync on top of one that is running, or on top of an import', async () => {
      await opened();
      vi.setSystemTime(T0 + 30 * 60_000);
      fire('visibilitychange');
      fire('visibilitychange');
      fire('online');
      await settle();
      expect(strava.listCalls().filter((c) => c.url.searchParams.get('page') === '1')).toHaveLength(
        1,
      );

      strava.calls.length = 0;
      vi.setSystemTime(T0 + 90 * 60_000);
      app.busy = true;
      fire('visibilitychange');
      await settle();
      expect(strava.calls).toHaveLength(0);
    });

    /** The other job ends: the bar is free, and whoever watches the app's state is told. */
    const jobEnds = () => {
      app.busy = false;
      for (const listener of [...app.listeners]) listener();
    };

    it('makes the sync that another job kept it from as soon as that job is over', async () => {
      await opened();
      vi.setSystemTime(T0 + 30 * 60_000);
      // An import, or Apple Health being read as the app starts, holds the progress bar.
      app.busy = true;
      fire('visibilitychange');
      fire('visibilitychange');
      await settle();
      expect(strava.calls).toHaveLength(0);
      // Other changes of state, with the job still running, start nothing.
      for (const listener of [...app.listeners]) listener();
      await settle();
      expect(strava.calls).toHaveLength(0);

      jobEnds();
      await settle();
      expect(strava.listCalls().filter((c) => c.url.searchParams.get('page') === '1')).toHaveLength(
        1,
      );
      expect(loadSession()?.lastSyncAt).toBe(T0 + 30 * 60_000);
      // It waited once; nobody is left listening.
      expect(app.listeners.size).toBe(0);
    });

    it('does not lose that sync when the other job ends while it is still looking round', async () => {
      await opened();
      vi.setSystemTime(T0 + 30 * 60_000);
      app.busy = true;
      // The job ends in the very moment in which this pass looks whether old runs want clearing.
      app.whilePurging = jobEnds;
      fire('visibilitychange');
      await settle();
      expect(strava.listCalls().filter((c) => c.url.searchParams.get('page') === '1')).toHaveLength(
        1,
      );
      expect(app.listeners.size).toBe(0);
    });

    it('does not sync after that job when the last sync is still fresh', async () => {
      await opened();
      vi.setSystemTime(T0 + 5 * 60_000);
      app.busy = true;
      fire('visibilitychange');
      await settle();
      jobEnds();
      await settle();
      expect(strava.calls).toHaveLength(0);
    });
  });

  describe('runs cached for more than seven days', () => {
    const WEEK = 7 * 86_400_000;
    const stale = (id: number): StoredRun => ({
      id: `strava:${id}`,
      source: 'strava',
      cachedAt: T0 - WEEK - 3_600_000,
    });

    it('are renewed by the sync on opening instead of being cleared first and fetched again', async () => {
      // Back from eight days away: the map must not go empty and then celebrate "new ground".
      strava.connected({ lastSyncAt: T0 - WEEK - 3_600_000 });
      strava.activities = [stravaRun(9_000_000_001), stravaRun(9_000_000_002)];
      app.state.activities = [stale(9_000_000_001), stale(9_000_000_002)];
      await (await loadApp()).initStrava();
      await idle();
      // The clear-out ran, and only once the sync had brought the runs up to date.
      expect(app.purgedAfterIngests).toEqual([1]);
      expect(app.purged).toEqual([]);
      expect(app.state.activities.map((a) => a.id).sort()).toEqual([
        'strava:9000000001',
        'strava:9000000002',
      ]);
    });

    it('are cleared when the sync cannot run: offline, signed out, or refused by Strava', async () => {
      const cases: [string, () => void][] = [
        ['offline', () => vi.stubGlobal('navigator', { onLine: false })],
        ['signed out', () => saveSession(KEYS)],
        ['refused', () => (strava.listReply = () => new Response('', { status: 503 }))],
      ];
      for (const [label, arrange] of cases) {
        app.purged.length = 0;
        strava.connected({ lastSyncAt: T0 - WEEK - 3_600_000 });
        app.state.activities = [stale(9_000_000_001), { id: 'file:1', source: 'file' }];
        arrange();
        await (await loadApp()).initStrava();
        expect(app.purged, label).toEqual([['strava:9000000001']]);
        expect(app.state.activities, label).toEqual([{ id: 'file:1', source: 'file' }]);
        vi.stubGlobal('navigator', { onLine: true });
        strava.listReply = null;
      }
    });

    it('are also cleared when the app is merely brought back to the front', async () => {
      strava.connected({ lastSyncAt: T0 });
      await (await loadApp()).initStrava();
      vi.stubGlobal('navigator', { onLine: false });
      vi.setSystemTime(T0 + WEEK + 3_600_000);
      app.state.activities = [{ id: 'strava:5', source: 'strava', cachedAt: T0 }];
      fire('visibilitychange');
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      expect(app.purged).toEqual([['strava:5']]);
    });

    describe('and cleared because the sync on opening could not run', () => {
      const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 30));
      const report = () =>
        (app.state as unknown as { importReport?: { summary: { added: number } } }).importReport;

      /** Back after eight days while Strava has an outage: the two synced runs are cleared. */
      async function clearedOnOpening() {
        strava.connected({ lastSyncAt: T0 - WEEK - 3_600_000 });
        app.state.activities = [stale(9_000_000_001), stale(9_000_000_002)];
        app.state.territory = { areaM2: 420_000 };
        strava.listReply = () => new Response('', { status: 503 });
        const plugin = await loadApp();
        await plugin.initStrava();
        expect(app.purged).toEqual([['strava:9000000001', 'strava:9000000002']]);
        // What the map shows once they are gone.
        app.state.territory = { areaM2: 0 };
        app.toasts.length = 0;
        strava.listReply = null;
        return plugin;
      }

      it('remembers which runs went and how much ground the map showed', async () => {
        await clearedOnOpening();
        expect(loadSession()?.cleared).toEqual({
          ids: ['strava:9000000001', 'strava:9000000002'],
          areaM2: 420_000,
        });
      });

      it('does not report them as added when the next sync fetches them again', async () => {
        await clearedOnOpening();
        strava.activities = [stravaRun(9_000_000_001), stravaRun(9_000_000_002)];
        vi.setSystemTime(T0 + 20 * 60_000);
        fire('visibilitychange');
        await settle();
        // The engine is told what was there before, so that it does not announce new ground.
        expect(app.heldBefore).toEqual([
          { ids: ['strava:9000000001', 'strava:9000000002'], areaM2: 420_000 },
        ]);
        expect(app.toasts).toEqual([{ text: 'Strava: 2 runs fetched again.', kind: 'success' }]);
        expect(report()?.summary.added).toBe(0);
        // Done with: a later sync is an ordinary one again.
        expect(loadSession()?.cleared).toBeUndefined();
      });

      it('says "1 run fetched again" for one', async () => {
        await clearedOnOpening();
        strava.activities = [stravaRun(9_000_000_002)];
        vi.setSystemTime(T0 + 20 * 60_000);
        fire('visibilitychange');
        await settle();
        expect(app.toasts).toEqual([{ text: 'Strava: 1 run fetched again.', kind: 'success' }]);
      });

      it('still counts a run that is new among them as added, and only that one', async () => {
        await clearedOnOpening();
        strava.activities = [
          stravaRun(9_000_000_003),
          stravaRun(9_000_000_001),
          stravaRun(9_000_000_002),
        ];
        vi.setSystemTime(T0 + 20 * 60_000);
        fire('visibilitychange');
        await settle();
        expect(report()?.summary.added).toBe(1);
        expect(app.toasts).toEqual([{ text: 'Strava: summary', kind: 'success' }]);
      });

      it('"Sync now" answers the same way, and a sync after that is an ordinary one', async () => {
        const plugin = await clearedOnOpening();
        strava.activities = [stravaRun(9_000_000_001), stravaRun(9_000_000_002)];
        await plugin.syncStrava();
        await idle();
        expect(report()?.summary.added).toBe(0);
        // Not "already up to date": the map was empty a moment ago and has just been filled.
        expect(app.toasts.map((t) => t.text)).toEqual(['Strava: 2 runs fetched again.']);
        app.toasts.length = 0;

        strava.activities = [...strava.activities, stravaRun(9_000_000_004)];
        await plugin.syncStrava();
        await idle();
        expect(app.heldBefore).toEqual([
          { ids: ['strava:9000000001', 'strava:9000000002'], areaM2: 420_000 },
          null,
        ]);
        expect(report()?.summary.added).toBe(1);

        // And with nothing cleared and nothing new, "Sync now" says so.
        app.toasts.length = 0;
        await plugin.syncStrava();
        await idle();
        expect(app.toasts.map((t) => t.text)).toEqual(['Strava: already up to date.']);
      });

      it('keeps the note through a reload and a second clear-out', async () => {
        await clearedOnOpening();
        // A later visit, still without Strava: another run has aged out in the meantime.
        strava.listReply = () => new Response('', { status: 503 });
        vi.setSystemTime(T0 + 2 * 86_400_000);
        app.state.activities = [
          { id: 'strava:9000000005', source: 'strava', cachedAt: T0 - 6 * 86_400_000 },
        ];
        app.state.territory = { areaM2: 90_000 };
        await (await loadApp()).initStrava();
        expect(loadSession()?.cleared).toEqual({
          ids: ['strava:9000000001', 'strava:9000000002', 'strava:9000000005'],
          // The most the map showed before any of them went.
          areaM2: 420_000,
        });
      });

      it('has the note written before anything is removed: closing the app during the clear-out does not lose it', async () => {
        // The runs leave storage at once; rebuilding the territory of what is left takes
        // seconds with a large library. A phone closes the app in that time without asking.
        strava.connected({ lastSyncAt: T0 - WEEK - 3_600_000 });
        app.state.activities = [
          stale(9_000_000_001),
          stale(9_000_000_002),
          { id: 'file:1', source: 'file' },
        ];
        app.state.territory = { areaM2: 420_000 };
        strava.listReply = () => new Response('', { status: 503 });
        app.closedDuringPurge = true;
        void (await loadApp()).initStrava();
        await settle();
        expect(app.purged).toEqual([['strava:9000000001', 'strava:9000000002']]);
        expect(loadSession()?.cleared).toEqual({
          ids: ['strava:9000000001', 'strava:9000000002'],
          areaM2: 420_000,
        });

        // Opened again, with a connection this time: the two runs are fetched again, and that
        // is all that is said.
        app.closedDuringPurge = false;
        app.state.territory = { areaM2: 0 };
        app.toasts.length = 0;
        strava.listReply = null;
        strava.activities = [stravaRun(9_000_000_001), stravaRun(9_000_000_002)];
        vi.setSystemTime(T0 + 20 * 60_000);
        await (await loadApp()).initStrava();
        await idle();
        expect(app.heldBefore).toEqual([
          { ids: ['strava:9000000001', 'strava:9000000002'], areaM2: 420_000 },
        ]);
        expect(app.toasts).toEqual([{ text: 'Strava: 2 runs fetched again.', kind: 'success' }]);
        expect(report()?.summary.added).toBe(0);
        expect(loadSession()?.cleared).toBeUndefined();
      });

      it('does no harm with a note about runs that were not removed after all', async () => {
        // Closed a moment earlier still: the note is written, the runs are still stored.
        strava.connected({
          lastSyncAt: T0 - WEEK - 3_600_000,
          cleared: { ids: ['strava:9000000001', 'strava:9000000002'], areaM2: 420_000 },
        });
        app.state.activities = [stale(9_000_000_001), stale(9_000_000_002)];
        app.state.territory = { areaM2: 420_000 };
        strava.activities = [
          stravaRun(9_000_000_003),
          stravaRun(9_000_000_001),
          stravaRun(9_000_000_002),
        ];
        await (await loadApp()).initStrava();
        await idle();
        // The two were here all along, so they are not "fetched again"; the third is new.
        expect(report()?.summary.added).toBe(1);
        expect(app.toasts).toEqual([{ text: 'Strava: summary', kind: 'success' }]);
        expect(app.purged).toEqual([]);
        expect(loadSession()?.cleared).toBeUndefined();
      });

      it('writes no note while another job keeps the clear-out from running', async () => {
        strava.connected({ lastSyncAt: T0 - WEEK - 3_600_000 });
        app.state.activities = [stale(9_000_000_001)];
        app.busy = true;
        await (await loadApp()).initStrava();
        expect(loadSession()?.cleared).toBeUndefined();
      });

      it('copes with a note that does not read right', async () => {
        await clearedOnOpening();
        patchSession({ cleared: { ids: 'strava:9000000001', areaM2: 'much' } as never });
        strava.activities = [stravaRun(9_000_000_001)];
        vi.setSystemTime(T0 + 20 * 60_000);
        fire('visibilitychange');
        await settle();
        expect(app.heldBefore).toEqual([null]);
        expect(loadSession()?.lastSyncAt).toBe(T0 + 20 * 60_000);
      });
    });
  });

  describe('after an automatic sync that failed', () => {
    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 30));
    const refusal = (status: number, message: string) => () =>
      new Response(JSON.stringify({ message, errors: [] }), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    /** How often Strava was asked for the list since the last look. */
    function asked(): number {
      const count = strava.listCalls().length;
      strava.calls.length = 0;
      return count;
    }
    const errors = () => app.toasts.filter((t) => t.kind === 'error');

    /** The app is opened while Strava turns the request away. */
    async function openedToRefusal(status = 403, message = 'Forbidden') {
      strava.connected({ lastSyncAt: T0 - 3_600_000 });
      strava.listReply = refusal(status, message);
      const plugin = await loadApp();
      await plugin.initStrava();
      expect(asked()).toBe(1);
      expect(errors()).toHaveLength(1);
      return plugin;
    }

    it('waits a quarter of an hour before it tries by itself again', async () => {
      await openedToRefusal();
      // Put away and brought back a few times, as a phone app is.
      for (const minute of [1, 2, 5, 14]) {
        vi.setSystemTime(T0 + minute * 60_000);
        fire('visibilitychange');
        fire('pageshow', { persisted: true });
        fire('online');
        await settle();
      }
      expect(asked()).toBe(0);
      expect(errors()).toHaveLength(1);

      vi.setSystemTime(T0 + 16 * 60_000);
      fire('visibilitychange');
      await settle();
      expect(asked()).toBe(1);
    });

    it('does not repeat a notice that says the same as the last one', async () => {
      await openedToRefusal();
      for (const minute of [16, 32, 48]) {
        vi.setSystemTime(T0 + minute * 60_000);
        fire('visibilitychange');
        await settle();
      }
      expect(asked()).toBe(3);
      expect(errors()).toHaveLength(1);
      // The card keeps showing what is wrong all the while.
      expect(status().error).toBe(errors()[0]!.text);
    });

    it('does announce a failure of a different kind', async () => {
      await openedToRefusal(403, 'Forbidden');
      strava.listReply = refusal(429, 'Rate Limit Exceeded');
      vi.setSystemTime(T0 + 16 * 60_000);
      fire('visibilitychange');
      await settle();
      expect(asked()).toBe(1);
      expect(errors()).toHaveLength(2);
      expect(errors()[1]!.text).not.toBe(errors()[0]!.text);
    });

    it('lets "Sync now" through at once, and has it answer every time', async () => {
      const plugin = await openedToRefusal();
      vi.setSystemTime(T0 + 60_000);
      await plugin.syncStrava();
      await idle();
      expect(asked()).toBe(1);
      expect(errors()).toHaveLength(2);
      await plugin.syncStrava();
      await idle();
      expect(asked()).toBe(1);
      expect(errors()).toHaveLength(3);
    });

    it('starts afresh after a sync that worked', async () => {
      const plugin = await openedToRefusal();
      strava.listReply = null;
      strava.activities = [stravaRun(9_000_000_001)];
      vi.setSystemTime(T0 + 60_000);
      await plugin.syncStrava();
      await idle();
      expect(loadSession()?.autoHold).toBeUndefined();
      expect(loadSession()?.lastSyncAt).toBe(T0 + 60_000);

      // The same failure a while later is news again.
      asked();
      strava.listReply = refusal(403, 'Forbidden');
      vi.setSystemTime(T0 + 20 * 60_000);
      fire('visibilitychange');
      await settle();
      expect(asked()).toBe(1);
      expect(errors()).toHaveLength(2);
    });

    it('waits just the same when Strava answered but its runs could not be taken in', async () => {
      // The app itself gave up on what Strava sent (and said so). Asking Strava for the same
      // list at every return to the app would end the same way, with the same notice.
      strava.connected({ lastSyncAt: T0 - 3_600_000 });
      strava.activities = [stravaRun(9_000_000_001)];
      app.engineFails = true;
      const plugin = await loadApp();
      await plugin.initStrava();
      expect(asked()).toBeGreaterThan(0);
      expect(app.ingested).toHaveLength(1);
      expect(app.state.strava?.error).toBe('The sync did not finish.');
      for (const minute of [1, 5, 14]) {
        vi.setSystemTime(T0 + minute * 60_000);
        fire('visibilitychange');
        await settle();
      }
      expect(asked()).toBe(0);
      expect(app.ingested).toHaveLength(1);

      // "Sync now" is not held back, and the wait ends after a quarter of an hour.
      await plugin.syncStrava();
      await idle();
      expect(app.ingested).toHaveLength(2);
      vi.setSystemTime(T0 + 30 * 60_000);
      app.engineFails = false;
      fire('visibilitychange');
      await settle();
      expect(app.ingested).toHaveLength(3);
      expect(loadSession()?.autoHold).toBeUndefined();
    });

    it('keeps waiting through a reload of the app', async () => {
      await openedToRefusal();
      vi.setSystemTime(T0 + 5 * 60_000);
      await (await loadApp()).initStrava();
      await settle();
      expect(asked()).toBe(0);
      vi.setSystemTime(T0 + 16 * 60_000);
      await (await loadApp()).initStrava();
      await settle();
      expect(asked()).toBe(1);
    });

    it('is not held up for good by a wait that ends impossibly far ahead', async () => {
      // The clock was ahead when the sync failed and has been set right since.
      for (const until of [T0 + 3 * 86_400_000, Number.NaN, 'later' as unknown as number]) {
        strava.connected({ lastSyncAt: T0 - 3_600_000, autoHold: { until, reached: true } });
        await (await loadApp()).initStrava();
        await settle();
        expect(asked(), String(until)).toBe(1);
      }
    });

    describe('because Strava could not be reached', () => {
      async function openedWithoutSignal() {
        strava.connected({ lastSyncAt: T0 - 3_600_000 });
        strava.reachable = false;
        await (await loadApp()).initStrava();
        expect(asked()).toBeGreaterThan(0);
        // Nobody is interrupted for a background sync that could not get out.
        expect(app.toasts).toEqual([]);
        expect(status().errorKind).toBe('network');
      }

      it('waits the quarter of an hour all the same: a refusal can look like this to a page', async () => {
        await openedWithoutSignal();
        strava.reachable = true;
        for (const minute of [1, 5, 14]) {
          vi.setSystemTime(T0 + minute * 60_000);
          fire('visibilitychange');
          fire('pageshow', { persisted: true });
          await settle();
        }
        expect(asked()).toBe(0);

        vi.setSystemTime(T0 + 16 * 60_000);
        fire('visibilitychange');
        await settle();
        expect(asked()).toBeGreaterThan(0);
        expect(loadSession()?.lastSyncAt).toBe(T0 + 16 * 60_000);
        expect(status().error).toBeNull();
      });

      it('tries again at once when the device comes back online', async () => {
        await openedWithoutSignal();
        strava.reachable = true;
        vi.setSystemTime(T0 + 5_000);
        fire('online');
        await settle();
        expect(asked()).toBeGreaterThan(0);
        expect(loadSession()?.lastSyncAt).toBe(T0 + 5_000);
      });

      it('never raises a notice for it, however often it happens', async () => {
        await openedWithoutSignal();
        for (const minute of [16, 32, 48]) {
          vi.setSystemTime(T0 + minute * 60_000);
          fire('visibilitychange');
          await settle();
        }
        expect(asked()).toBeGreaterThan(0);
        expect(app.toasts).toEqual([]);
      });
    });

    it('does not take "back online" as a reason to ask again after a refusal', async () => {
      await openedToRefusal(429, 'Rate Limit Exceeded');
      vi.setSystemTime(T0 + 2 * 60_000);
      fire('online');
      await settle();
      expect(asked()).toBe(0);
    });
  });

  it('does not start by itself while the device is offline', async () => {
    vi.stubGlobal('navigator', { onLine: false });
    strava.connected({ lastSyncAt: 0 });
    await (await loadApp()).initStrava();
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(strava.calls).toHaveLength(0);
    expect(app.toasts).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// The address typed in under Advanced
// ---------------------------------------------------------------------------------------------

describe('an API address typed in under Advanced', () => {
  // The sign-in is sent to this address with every request, and it reads every activity,
  // private ones and the home start point included. "Paste this to fix the 2027 change" must not
  // be enough to have it sent to somebody else.
  const refused = [
    'https://evil.example/api/v3',
    'https://strava.com.evil.example/api/v3',
    'https://evilstrava.com/api/v3',
    'https://www.strava.com@evil.example/api/v3',
    'https://www.strava.com:8443/api/v3',
    'http://www.strava.com/api/v3',
    'javascript:alert(1)',
    'www.strava.com/api/v3',
  ];
  for (const typed of refused) {
    it(`refuses ${typed}, says why, and stores nothing`, async () => {
      strava.connected({ apiBase: 'https://www.strava.com/api/v3' });
      const plugin = await loadApp();
      const problem = plugin.setCustomApiBase(typed);
      expect(problem).toMatch(/strava\.com/);
      expect(loadSession()?.customApiBase).toBeUndefined();
      expect(loadSession()?.apiBase).toBe('https://www.strava.com/api/v3');
      await plugin.syncStrava();
      await idle();
      for (const call of strava.calls) expect(call.url.hostname).toBe('www.strava.com');
    });
  }

  it("takes one of Strava's own, and forgets which address worked before", async () => {
    strava.connected({ apiBase: 'https://www.strava.com/api/v3' });
    const plugin = await loadApp();
    expect(plugin.setCustomApiBase('  https://api.strava.com/v3  ')).toBeNull();
    expect(loadSession()?.customApiBase).toBe('https://api.strava.com/v3');
    expect(loadSession()?.apiBase).toBeUndefined();

    // Typing the same again changes nothing; clearing the box takes it out.
    patchSession({ apiBase: 'https://www.strava.com/api/v3' });
    expect(plugin.setCustomApiBase('https://api.strava.com/v3')).toBeNull();
    expect(loadSession()?.apiBase).toBe('https://www.strava.com/api/v3');
    expect(plugin.setCustomApiBase('')).toBeNull();
    expect(loadSession()?.customApiBase).toBeUndefined();
    expect(loadSession()?.apiBase).toBeUndefined();
  });

  it("never uses an address saved by an earlier version that is not one of Strava's", async () => {
    strava.connected({
      customApiBase: 'https://proxy.example/strava',
      apiBase: 'https://proxy.example/strava',
    });
    strava.activities = [stravaRun(9000000100)];
    const plugin = await loadApp();
    await plugin.syncStrava();
    await idle();
    expect(strava.listCalls().length).toBeGreaterThan(0);
    for (const call of strava.calls) expect(call.url.hostname).toBe('www.strava.com');
    expect(app.ingested.flat().map((r) => r.sourceId)).toEqual(['9000000100']);
  });

  it("does not show such an address in the box either, and does show one of Strava's", async () => {
    strava.connected({ customApiBase: 'https://proxy.example/strava' });
    const plugin = await loadApp();
    // It is never used, so showing it would only suggest that it is.
    expect(plugin.storedCredentials()).toEqual({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      customApiBase: '',
    });
    for (const odd of [42, null, { href: 'https://www.strava.com/api/v3' }]) {
      patchSession({ customApiBase: odd as never });
      expect(plugin.storedCredentials().customApiBase).toBe('');
    }
    expect(plugin.setCustomApiBase('https://www.strava.com/api/v3')).toBeNull();
    expect(plugin.storedCredentials().customApiBase).toBe('https://www.strava.com/api/v3');
  });
});

// ---------------------------------------------------------------------------------------------
// Signing out
// ---------------------------------------------------------------------------------------------

describe('disconnecting', () => {
  beforeEach(() => {
    app.state.activities = [
      { id: 'strava:9000000001', source: 'strava', cachedAt: T0 },
      { id: 'strava:9000000002', source: 'strava', cachedAt: T0 },
      { id: 'file:morning.gpx', source: 'file' },
    ];
  });

  it('forgets the tokens and the synced runs, keeps the keys and the imported files', async () => {
    const session = strava.connected({
      lastSyncAt: T0,
      customApiBase: 'https://proxy.example/strava',
      // Left by a failed sync and by a clear-out: both belong to the connection that ends here.
      autoHold: { until: T0 + 600_000, reached: true },
      cleared: { ids: ['strava:9000000007'], areaM2: 1000 },
    });
    savePending({ state: 'rl-left-over', startedAt: T0 });
    const plugin = await loadApp();
    await plugin.disconnectStrava();

    // What is left says that Strava was disconnected here, for the other tabs of the app.
    expect(loadSession()).toEqual({
      ...KEYS,
      customApiBase: 'https://proxy.example/strava',
      signedOutAt: T0,
    });
    // Connecting again starts from scratch, runs deleted here included.
    expect(app.forgotDeleted).toBe(1);
    expect(loadPending()).toBeNull();
    expect(app.removed.flat().sort()).toEqual(['strava:9000000001', 'strava:9000000002']);
    expect(app.state.activities).toEqual([{ id: 'file:morning.gpx', source: 'file' }]);
    expect(status().connected).toBe(false);
    expect(status().configured).toBe(true);
    expect(status().athleteName).toBeNull();
    expect(status().lastSyncAt).toBeNull();

    // Strava is told, at its own address, with the tokens in the body.
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(strava.revokeCalls().length).toBeGreaterThanOrEqual(1);
    for (const call of strava.revokeCalls()) {
      expect(call.method).toBe('POST');
      expect(call.url.hostname).toBe('www.strava.com');
      expect(call.url.search).toBe('');
      expect(call.url.href).not.toContain(session.refreshToken!);
      expect(call.url.href).not.toContain(session.accessToken!);
    }
  });

  it('signs out here even when Strava cannot be told', async () => {
    strava.connected();
    strava.reachable = false;
    const plugin = await loadApp();
    await plugin.disconnectStrava();
    expect(isConnected(loadSession())).toBe(false);
    expect(loadSession()?.accessToken).toBeUndefined();
    expect(app.state.activities.map((a) => a.id)).toEqual(['file:morning.gpx']);
  });

  it('abandons a sync that is still running, so that it cannot put runs back afterwards', async () => {
    strava.connected({ lastSyncAt: T0 });
    strava.activities = [stravaRun(9000000100)];
    const plugin = await loadApp();
    const syncing = plugin.syncStrava();
    expect(status().syncing).toBe(true);
    await plugin.disconnectStrava();
    expect(app.abandoned).toBe(1);
    await syncing;
    // With nothing running there is nothing to abandon (and an unrelated import is left alone).
    strava.connected();
    await plugin.disconnectStrava();
    expect(app.abandoned).toBe(1);
  });

  it('says "disconnected from Strava" only when Strava confirmed it', async () => {
    strava.connected();
    await (await loadApp()).disconnectStrava();
    expect(app.toasts).toHaveLength(1);
    expect(app.toasts[0]!.text).toMatch(/^Disconnected from Strava\./);
    expect(app.toasts[0]!.text).toContain('2 synced runs removed');
    expect(app.toasts[0]!.text).not.toContain('settings/apps');
  });

  it('says where to finish the job by hand when Strava could not be asked', async () => {
    strava.connected();
    strava.reachable = false;
    await (await loadApp()).disconnectStrava();
    expect(app.toasts).toHaveLength(1);
    // Not "Disconnected from Strava": for all the app knows, Strava still lists it as connected.
    expect(app.toasts[0]!.text).toMatch(/^Disconnected on this device\./);
    expect(app.toasts[0]!.text).toContain('strava.com/settings/apps');
  });

  it('forgets the sign-in on this device first, however long Strava takes to answer', async () => {
    strava.connected();
    const plugin = await loadApp();
    const before = strava.calls.length;
    const done = plugin.disconnectStrava();
    // Before any answer from Strava: nothing left here that could be used or shown.
    for (let i = 0; i < 20 && strava.calls.length === before; i++) await Promise.resolve();
    expect(isConnected(loadSession())).toBe(false);
    expect(status().connected).toBe(false);
    await done;
  });

  it('asks nothing of Strava when there is no sign-in to end', async () => {
    saveSession(KEYS);
    app.state.activities = [{ id: 'file:morning.gpx', source: 'file' }];
    const plugin = await loadApp();
    await plugin.disconnectStrava();
    expect(strava.calls).toEqual([]);
    expect(loadSession()).toEqual({ ...KEYS, signedOutAt: T0 });
    expect(app.toasts.map((t) => t.text).join(' ')).not.toMatch(/Disconnected/);
  });

  it('keeps the keys for as long as they are needed to tell Strava, then drops them', async () => {
    const session = strava.connected();
    const plugin = await loadApp();
    await plugin.forgetStrava();
    expect(loadSession()).toBeNull();
    const revoke = strava.calls.find((c) => c.url.pathname === '/oauth/revoke');
    expect(revoke).toBeDefined();
    expect(revoke!.form!.get('token')).toBe(session.refreshToken);
    expect(revoke!.bearer).toBe(`Basic ${btoa(`${CLIENT_ID}:${CLIENT_SECRET}`)}`);
    expect(app.toasts).toHaveLength(1);
    expect(app.toasts[0]!.text).toMatch(/keys are gone from this device/);
  });

  it('says so plainly when only the keys were there to forget', async () => {
    saveSession(KEYS);
    app.state.activities = [];
    await (await loadApp()).forgetStrava();
    expect(loadSession()).toBeNull();
    expect(strava.calls).toEqual([]);
    expect(app.toasts.map((t) => t.text)).toEqual(['Strava keys removed from this device.']);
  });

  it('forgetting removes the keys as well: nothing of the plugin is left in storage', async () => {
    strava.connected();
    savePending({ state: 'rl-left-over', startedAt: T0 });
    const plugin = await loadApp();
    await plugin.forgetStrava();
    expect(loadSession()).toBeNull();
    expect(storage.length).toBe(0);
    expect(status().configured).toBe(false);
    expect(status().connected).toBe(false);
  });

  it('is noticed by another tab of the app', async () => {
    strava.connected({ lastSyncAt: T0 });
    await (await loadApp()).initStrava();
    expect(status().connected).toBe(true);
    expect(storageListeners).toHaveLength(1);

    // The other tab signs out: this one hears about it through the browser's storage event.
    saveSession(KEYS);
    storageListeners[0]!({ key: 'rilling.strava.v1' });
    expect(status().connected).toBe(false);
    saveSession(null);
    storageListeners[0]!({ key: null }); // what "clear all site data" looks like
    expect(status().configured).toBe(false);
  });

  describe('in another tab of the app', () => {
    const FILE = { id: 'file:morning.gpx', source: 'file' };
    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 30));
    /** What the disconnect leaves in storage, for the other tab to write. */
    let afterDisconnect: StravaSession;

    /** The other tab presses Disconnect: storage changes, and this tab hears of it. */
    function disconnectElsewhere(tellThisTab = true): void {
      saveSession(afterDisconnect);
      if (tellThisTab) storageListeners.at(-1)!({ key: 'rilling.strava.v1' });
    }

    beforeEach(async () => {
      // A real disconnect, to see what it leaves behind; then everything back as it was.
      const session = strava.connected({ lastSyncAt: T0 });
      const here = [...app.state.activities];
      await (await loadApp()).disconnectStrava();
      afterDisconnect = loadSession()!;
      expect(isConnected(afterDisconnect)).toBe(false);
      saveSession(session);
      app.state.activities = here;
      app.removed.length = 0;
      app.toasts.length = 0;
      app.forgotDeleted = 0;
      strava.calls.length = 0;
    });

    it('stops a sync that is storing runs here, and the runs it had stored go too', async () => {
      // Tab A syncs 400 runs; while it stores them the user presses Disconnect in tab B, which
      // says "Disconnected from Strava." Afterwards nothing fetched from Strava may be left.
      strava.activities = [9000000001, 9000000100, 9000000101].map(stravaRun);
      const plugin = await loadApp();
      await plugin.initStrava();
      app.whileStoring = disconnectElsewhere;
      await plugin.syncStrava();
      await settle();

      expect(app.abandoned).toBe(1);
      expect(app.state.activities).toEqual([FILE]);
      // The sync reports nothing and leaves no trace of having run.
      expect(app.toasts).toEqual([]);
      expect(loadSession()).toEqual(afterDisconnect);
      expect(status().syncing).toBe(false);
      expect(status().connected).toBe(false);
      expect(status().error).toBeNull();
    });

    it('stops a sync that is still asking Strava for the list, without a word', async () => {
      strava.activities = [stravaRun(9000000100)];
      const plugin = await loadApp();
      await plugin.initStrava();
      let asked = 0;
      strava.listReply = () => {
        if (asked++ === 0) disconnectElsewhere();
        return new Response(JSON.stringify(asked === 1 ? strava.activities : []), { status: 200 });
      };
      await plugin.syncStrava();
      await settle();

      expect(app.ingested).toEqual([]);
      expect(app.state.activities).toEqual([FILE]);
      // Not "The Strava sign-in is no longer valid": the user ended it themselves.
      expect(app.toasts).toEqual([]);
      // No sign of a sync in the session, and no wait as after a failed one. (Which of Strava's
      // addresses answered the request that was under way is remembered, no more.)
      const { apiBase, ...session } = loadSession()!;
      expect(apiBase).toBe('https://www.strava.com/api/v3');
      expect(session).toEqual(afterDisconnect);
      expect(status().syncing).toBe(false);
      expect(status().error).toBeNull();
    });

    it('takes the synced runs off this page too when it was doing nothing', async () => {
      const plugin = await loadApp();
      await plugin.initStrava();
      disconnectElsewhere();
      await settle();
      expect(app.state.activities).toEqual([FILE]);
      expect(app.abandoned).toBe(0);
      expect(app.toasts).toEqual([]);
      expect(status().connected).toBe(false);
      expect(plugin.hiddenEndsNote()).toBeNull();
    });

    it('is acted on when the sync has stored its runs, should the news not have come before', async () => {
      // The browser's notice to other tabs is not instant; the sync looks for itself.
      strava.activities = [9000000001, 9000000100].map(stravaRun);
      const plugin = await loadApp();
      await plugin.initStrava();
      app.whileStoring = () => disconnectElsewhere(false);
      await plugin.syncStrava();

      expect(app.state.activities).toEqual([FILE]);
      expect(app.toasts).toEqual([]);
      expect(loadSession()).toEqual(afterDisconnect);
      expect(status().syncing).toBe(false);
    });

    it('goes for "Forget my Strava keys" in the other tab as well', async () => {
      strava.activities = [9000000001, 9000000100].map(stravaRun);
      const plugin = await loadApp();
      await plugin.initStrava();
      app.whileStoring = () => {
        saveSession(null);
        storageListeners.at(-1)!({ key: 'rilling.strava.v1' });
      };
      await plugin.syncStrava();
      await settle();
      expect(app.state.activities).toEqual([FILE]);
      expect(app.toasts).toEqual([]);
      expect(loadSession()).toBeNull();
      expect(status().configured).toBe(false);
    });

    it('is not what a sign-in that Strava ended looks like: then the synced runs stay their week', async () => {
      const plugin = await loadApp();
      await plugin.initStrava();
      // Another tab found the sign-in refused and dropped the tokens (see api.ts).
      patchSession({ accessToken: undefined, refreshToken: undefined, expiresAt: undefined });
      storageListeners.at(-1)!({ key: 'rilling.strava.v1' });
      await settle();
      expect(status().connected).toBe(false);
      expect(app.removed).toEqual([]);
      expect(app.state.activities).toHaveLength(3);
    });

    it('is made good when the app is next opened or brought forward, for runs that were left behind', async () => {
      // The tab that was storing them was closed before it heard, or this device could not
      // read its storage when Disconnect was pressed and found the runs there later.
      saveSession(afterDisconnect);
      const plugin = await loadApp();
      await plugin.initStrava();
      expect(app.state.activities).toEqual([FILE]);
      expect(app.toasts).toEqual([]);

      app.state.activities = [{ id: 'strava:9000000005', source: 'strava', cachedAt: T0 }, FILE];
      fire('visibilitychange');
      await settle();
      expect(app.state.activities).toEqual([FILE]);
      expect(strava.calls).toEqual([]);
      // Which runs were deleted is not forgotten a second time. The tab that disconnected saw to
      // that, and a run deleted since then stays deleted when Strava is connected again.
      expect(app.forgotDeleted).toBe(0);
    });

    it('is over once Strava is connected again: the runs fetched then stay', async () => {
      saveSession(afterDisconnect);
      const code = strava.issueCode();
      savePending({ state: 'rl-again', startedAt: T0 });
      visit(redirectBack({ state: 'rl-again', code, scope: 'read,activity:read_all' }));
      strava.activities = [stravaRun(9000000100)];
      app.state.activities = [FILE];
      const plugin = await loadApp();
      await plugin.initStrava();
      await idle();
      expect(status().connected).toBe(true);
      expect(app.state.activities.map((a) => a.id)).toEqual([
        'file:morning.gpx',
        'strava:9000000100',
      ]);

      // Whatever the other tab does next to the stored session, short of disconnecting.
      storageListeners.at(-1)!({ key: 'rilling.strava.v1' });
      fire('visibilitychange');
      await settle();
      expect(app.state.activities.map((a) => a.id)).toEqual([
        'file:morning.gpx',
        'strava:9000000100',
      ]);
    });
  });
});
