import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_API_BASES,
  WANTED_SCOPE,
  authorizeUrl,
  exchangeCode,
  isStravaAddress,
  listActivities,
  redirectUri,
  revokeAccess,
  scopeAllowsActivities,
} from '../api';
import type { StravaActivity } from '../convert';
import {
  isConnected,
  loadSession,
  patchSession,
  saveSession,
  type StravaSession,
} from '../session';

// On a busy machine a test here can take many times longer than usual, so the limit on how long
// a test may run is a generous one. A test that hangs still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

/*
 * Adversarial tests for the part of the Strava plugin that talks to Strava: signing in, keeping the
 * access token fresh, listing activities, finding the API when its address moves, and signing out.
 *
 * Nothing here reaches the network. `FakeStrava` below stands in for strava.com and behaves the
 * way Strava documents (and the way people have measured it to behave in 2026):
 *
 *  - a sign-in code works once; a refresh token is replaced on refresh and the old one is dead
 *    from that moment; while an access token still has more than an hour left, "refreshing" hands
 *    back the same one; the refresh reply carries neither `scope` nor `athlete`;
 *  - the API wants `Authorization: Bearer ...`, answers 401 to a dead token and to a token without
 *    the activity scope, 403 "Inactive" when the application's owner has no subscription, and 429
 *    when the request limit is used up;
 *  - a page of the activity list can be short without being the last; only an empty page is the
 *    end;
 *  - only https://www.strava.com answers a browser today; the two candidate names of the 2027 API
 *    host do not resolve yet, and the bare strava.com host fails the browser's cross-origin check.
 *
 * The fake also keeps a record of everything it was sent, and after EVERY test that record is
 * checked for secrets in the wrong place (see `leaks`): a secret or token in an address, a token
 * sent to a host it does not belong to, a request a browser would have blocked.
 */

// ---------------------------------------------------------------------------------------------
// Test equipment: storage, cross-tab locks, and a pretend strava.com
// ---------------------------------------------------------------------------------------------

/** A small repeatable random generator, so a failing case can be run again. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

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

type LockMode = 'exclusive' | 'shared';
interface HeldLock {
  name: string;
  mode: LockMode;
}
interface LockOptions {
  mode?: LockMode;
  ifAvailable?: boolean;
  steal?: boolean;
  signal?: AbortSignal;
}

/**
 * The browser's `navigator.locks`, shared by every tab of the app: requests for the same name are
 * granted one at a time in the order they were made (several at once only if all are "shared"),
 * the callback runs later than the request call, and the lock is held until the promise the
 * callback returned has settled, whether it succeeded or failed.
 */
class FakeLocks {
  private readonly held: HeldLock[] = [];
  private readonly waiting: { name: string; mode: LockMode; grant: () => void }[] = [];
  granted = 0;

  request(name: string, a: unknown, b?: unknown): Promise<unknown> {
    const callback = (typeof a === 'function' ? a : b) as (lock: HeldLock | null) => unknown;
    const options = (typeof a === 'function' ? {} : (a ?? {})) as LockOptions;
    if (options.steal || options.signal) throw new Error('FakeLocks does not model steal/signal');
    const mode = options.mode ?? 'exclusive';
    return new Promise((resolve, reject) => {
      const run = (lock: HeldLock | null) => {
        queueMicrotask(() => {
          let result: Promise<unknown>;
          try {
            result = Promise.resolve(callback(lock));
          } catch (err) {
            result = Promise.reject(err);
          }
          result.then(resolve, reject).finally(() => {
            if (lock) this.held.splice(this.held.indexOf(lock), 1);
            this.pump();
          });
        });
      };
      if (options.ifAvailable && !this.free(name, mode)) return run(null);
      this.waiting.push({
        name,
        mode,
        grant: () => {
          const lock = { name, mode };
          this.held.push(lock);
          this.granted++;
          run(lock);
        },
      });
      this.pump();
    });
  }

  private free(name: string, mode: LockMode): boolean {
    const holders = this.held.filter((h) => h.name === name);
    return holders.length === 0 || (mode === 'shared' && holders.every((h) => h.mode === 'shared'));
  }

  private pump(): void {
    const blocked = new Set<string>();
    for (const entry of [...this.waiting]) {
      if (blocked.has(entry.name)) continue;
      if (this.free(entry.name, entry.mode)) {
        this.waiting.splice(this.waiting.indexOf(entry), 1);
        entry.grant();
      } else {
        blocked.add(entry.name); // first come, first served: nobody overtakes a waiting request
      }
    }
  }
}

const WWW_API = 'https://www.strava.com/api/v3';
const NEW_API = 'https://api-v3.strava.com';
const NEW_API_WWW = 'https://www.api-v3.strava.com';

type HostBehaviour = 'up' | 'unreachable' | { status: number; body?: string };

interface Call {
  url: URL;
  method: string;
  headers: Headers;
  form: URLSearchParams | null;
  init: RequestInit;
  kind: 'token' | 'revoke' | 'api' | 'elsewhere';
  /** For API calls: which address was asked, and for which page. */
  base?: string;
  page?: number;
  bearer?: string;
  status?: number | 'unreachable' | 'aborted';
}

type Interference = Response | Error | undefined | void;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

const REPLY = {
  badClientId: () =>
    json(400, {
      message: 'Bad Request',
      errors: [{ resource: 'Application', field: 'client_id', code: 'invalid' }],
    }),
  badSecret: () =>
    json(401, {
      message: 'Authorization Error',
      errors: [{ resource: 'Application', field: 'client_secret', code: 'invalid' }],
    }),
  badCode: () =>
    json(400, {
      message: 'Bad Request',
      errors: [{ resource: 'AuthorizationCode', field: 'code', code: 'invalid' }],
    }),
  badRefreshToken: () =>
    json(400, {
      message: 'Bad Request',
      errors: [{ resource: 'RefreshToken', field: 'refresh_token', code: 'invalid' }],
    }),
  badAccessToken: () =>
    json(401, {
      message: 'Authorization Error',
      errors: [{ resource: 'Athlete', field: 'access_token', code: 'invalid' }],
    }),
  missingScope: () =>
    json(401, {
      message: 'Authorization Error',
      errors: [{ resource: 'AccessToken', field: 'activity:read_permission', code: 'missing' }],
    }),
  inactive: () =>
    json(403, {
      message: 'Forbidden',
      errors: [{ resource: 'Application', field: 'Status', code: 'Inactive' }],
    }),
  rateLimited: (field = 'rate limit') =>
    json(429, {
      message: 'Rate Limit Exceeded',
      errors: [{ resource: 'Application', field, code: 'exceeded' }],
    }),
};

class FakeStrava {
  readonly clientId = '123456';
  clientSecret = '0123456789abcdef0123456789abcdef01234567';
  athlete = { id: 4242, username: null, firstname: 'Robin', lastname: 'Example' };
  /** What the athlete left ticked on Strava's consent page. */
  grantedScopes = ['read', 'activity:read_all'];
  /** Since April 2026 the code-exchange reply names the granted scopes (space separated). */
  scopeInTokenReply = true;
  rotateRefreshTokens = true;
  inactive = false;
  rateLimited = false;
  /** The most entries Strava puts on one page, whatever is asked for. */
  maxPerPage = 200;
  /** How far Strava's clock is ahead of this device's, in seconds. */
  clockAheadS = 0;
  /**
   * The account's activities, newest first; `null` is one Strava leaves out of its page (a short
   * page).
   */
  slots: (StravaActivity | null)[] = [];
  readonly hosts = new Map<string, HostBehaviour>([
    [WWW_API, 'up'],
    [NEW_API, 'unreachable'],
    [NEW_API_WWW, 'unreachable'],
  ]);
  /** Hosts a test has declared fit to receive the access token, besides Strava's own. */
  readonly trustedBases: string[] = [];
  /** Called when a request's turn comes; may answer in Strava's place, or fail the request. */
  interfere: ((call: Call) => Interference | Promise<Interference>) | null = null;
  /** Called once a request has been answered, before the caller sees the answer. */
  afterwards: ((call: Call) => void) | null = null;

  readonly calls: Call[] = [];
  /** Refresh requests that presented a refresh token Strava had already replaced. */
  staleRefreshAttempts = 0;
  /** API requests that presented an access token past its time. */
  deadTokenUses = 0;
  newTokensIssued = 0;

  private serial = 0;
  private readonly codes = new Map<string, boolean>();
  private readonly accessTokens = new Map<string, { expiresAt: number; scopes: string[] }>();
  private readonly everIssued = new Set<string>();
  private currentAccess: string | null = null;
  private refreshToken: string | null = null;
  private refreshScopes: string[] = [];
  private queue: Promise<unknown> = Promise.resolve();

  now(): number {
    return Math.floor(Date.now() / 1000) + this.clockAheadS;
  }

  get currentRefreshToken(): string | null {
    return this.refreshToken;
  }

  get secrets(): string[] {
    return [this.clientSecret, ...this.everIssued, ...this.codes.keys()];
  }

  /** The athlete presses "Authorize": Strava hands the browser a one-time code. */
  authorize(): { code: string; redirectScope: string } {
    const code = `c0de${String(++this.serial).padStart(4, '0')}${'ab12'.repeat(8)}`;
    this.codes.set(code, false);
    return { code, redirectScope: this.grantedScopes.join(',') };
  }

  /** Put a connected session into storage as an earlier sign-in would have left it. */
  connect(extra: Partial<StravaSession> = {}): StravaSession {
    const issued = this.issue(this.grantedScopes, true);
    const session: StravaSession = {
      clientId: this.clientId,
      clientSecret: this.clientSecret,
      accessToken: issued.access_token,
      refreshToken: issued.refresh_token,
      expiresAt: issued.expires_at,
      athleteName: 'Robin Example',
      scope: this.grantedScopes.join(','),
      ...extra,
    };
    saveSession(session);
    return session;
  }

  /** The athlete removes the app at strava.com/settings/apps: every token is dead at once. */
  revokeEverything(): void {
    this.accessTokens.clear();
    this.currentAccess = null;
    this.refreshToken = null;
  }

  history(count: number): StravaActivity[] {
    const list = Array.from({ length: count }, (_, i): StravaActivity => {
      const id = 14_000_000_000 + (count - i);
      return { id, id_str: String(id), name: `Run ${count - i}`, sport_type: 'Run' };
    });
    this.slots = [...list];
    return list;
  }

  callsOf(kind: Call['kind']): Call[] {
    return this.calls.filter((c) => c.kind === kind);
  }

  refreshCalls(): Call[] {
    return this.callsOf('token').filter((c) => c.form?.get('grant_type') === 'refresh_token');
  }

  readonly fetch = (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const signal = init.signal ?? undefined;
    const aborted = () => new DOMException('The operation was aborted.', 'AbortError');
    // A request on an already cancelled signal never leaves the browser.
    if (signal?.aborted) return Promise.reject(aborted());
    if (this.calls.length > 5000) return Promise.reject(new Error('FakeStrava: runaway requests'));
    const call = this.record(new URL(href), init);
    // Requests are answered one at a time in the order they arrived, each a few turns of the event
    // loop after the one before, so that whatever the caller does with one answer has happened
    // before the next request is looked at: the order of events is the same on every run.
    const answer = this.queue.then(async () => {
      for (let i = 0; i < 3; i++) await new Promise<void>((resolve) => setImmediate(resolve));
      try {
        const response = await this.answer(call);
        call.status = response.status;
        return response;
      } finally {
        this.afterwards?.(call);
      }
    });
    this.queue = answer.catch(() => undefined);
    if (!signal) return answer;
    return new Promise<Response>((resolve, reject) => {
      signal.addEventListener(
        'abort',
        () => {
          call.status = 'aborted';
          reject(aborted());
        },
        { once: true },
      );
      answer.then(resolve, reject);
    });
  };

  private record(url: URL, init: RequestInit): Call {
    const body = init.body;
    let form: URLSearchParams | null = null;
    if (body instanceof URLSearchParams) form = new URLSearchParams(body);
    else if (typeof body === 'string') form = new URLSearchParams(body);
    const where = url.origin + url.pathname;
    let kind: Call['kind'] = 'elsewhere';
    if (where === 'https://www.strava.com/oauth/token') kind = 'token';
    else if (where === 'https://www.strava.com/api/v3/oauth/token') kind = 'token';
    else if (where === 'https://www.strava.com/oauth/revoke') kind = 'revoke';
    else if (where === 'https://www.strava.com/oauth/deauthorize') kind = 'revoke';
    const call: Call = {
      url,
      method: (init.method ?? 'GET').toUpperCase(),
      headers: new Headers(init.headers),
      form,
      init,
      kind,
    };
    if (kind === 'elsewhere') {
      const base = [...this.hosts.keys()]
        .sort((x, y) => y.length - x.length)
        .find((b) => where === b || where.startsWith(`${b}/`));
      if (base !== undefined) {
        call.kind = 'api';
        call.base = base;
        const page = Number(url.searchParams.get('page') ?? '1');
        call.page = page;
      }
    }
    const auth = call.headers.get('authorization');
    if (auth?.startsWith('Bearer ')) call.bearer = auth.slice(7);
    this.calls.push(call);
    return call;
  }

  private async answer(call: Call): Promise<Response> {
    const unreachable = () => {
      call.status = 'unreachable';
      // What fetch reports for a name that does not resolve, a refused connection, or an answer the
      // browser withholds for lack of cross-origin permission. All three look the same to a page.
      return new TypeError('Failed to fetch');
    };
    if (this.interfere) {
      const result = await this.interfere(call);
      if (result instanceof Response) return result;
      if (result instanceof Error) {
        call.status = 'unreachable';
        throw result;
      }
    }
    if (call.kind === 'token') return this.token(call);
    if (call.kind === 'revoke') return new Response('', { status: 200 });
    if (call.kind === 'api') {
      const behaviour = this.hosts.get(call.base!)!;
      if (behaviour === 'unreachable') throw unreachable();
      if (behaviour !== 'up')
        return new Response(behaviour.body ?? '', { status: behaviour.status });
      return this.api(call);
    }
    throw unreachable();
  }

  private issue(scopes: string[], newRefreshToken: boolean) {
    const n = ++this.serial;
    const access = `acc${String(n).padStart(3, '0')}${'5e'.repeat(17)}`;
    const expiresAt = this.now() + 21_600;
    this.accessTokens.set(access, { expiresAt, scopes });
    this.currentAccess = access;
    this.everIssued.add(access);
    if (newRefreshToken || this.refreshToken === null) {
      this.refreshToken = `ref${String(n).padStart(3, '0')}${'7a'.repeat(17)}`;
      this.everIssued.add(this.refreshToken);
    }
    this.refreshScopes = scopes;
    this.newTokensIssued++;
    return {
      token_type: 'Bearer',
      access_token: access,
      refresh_token: this.refreshToken,
      expires_at: expiresAt,
      expires_in: 21_600,
    };
  }

  private token(call: Call): Response {
    if (call.method !== 'POST') return new Response('', { status: 404 });
    // Strava takes these as form fields or in the address; the address is where they must not be.
    const field = (name: string) => call.form?.get(name) ?? call.url.searchParams.get(name);
    if (field('client_id') !== this.clientId) return REPLY.badClientId();
    if (field('client_secret') !== this.clientSecret) return REPLY.badSecret();
    const grant = field('grant_type');
    if (grant === 'authorization_code') {
      const code = field('code') ?? '';
      if (this.codes.get(code) !== false) return REPLY.badCode();
      this.codes.set(code, true);
      const scopes = [...this.grantedScopes];
      return json(200, {
        ...this.issue(scopes, true),
        ...(this.scopeInTokenReply ? { scope: scopes.join(' ') } : {}),
        athlete: this.athlete,
      });
    }
    if (grant === 'refresh_token') {
      const presented = field('refresh_token');
      if (this.refreshToken === null || presented !== this.refreshToken) {
        if (presented && this.everIssued.has(presented)) this.staleRefreshAttempts++;
        return REPLY.badRefreshToken();
      }
      const current = this.currentAccess ? this.accessTokens.get(this.currentAccess) : undefined;
      if (this.currentAccess && current && current.expiresAt - this.now() > 3600) {
        return json(200, {
          token_type: 'Bearer',
          access_token: this.currentAccess,
          refresh_token: this.refreshToken,
          expires_at: current.expiresAt,
          expires_in: current.expiresAt - this.now(),
        });
      }
      return json(200, this.issue(this.refreshScopes, this.rotateRefreshTokens));
    }
    return json(400, {
      message: 'Bad Request',
      errors: [{ resource: 'Application', field: 'grant_type', code: 'invalid' }],
    });
  }

  private api(call: Call): Response {
    const token = call.bearer !== undefined ? this.accessTokens.get(call.bearer) : undefined;
    if (!token || token.expiresAt <= this.now()) {
      if (call.bearer !== undefined && this.everIssued.has(call.bearer)) this.deadTokenUses++;
      return REPLY.badAccessToken();
    }
    if (!token.scopes.some((s) => s === 'activity:read' || s === 'activity:read_all')) {
      return REPLY.missingScope();
    }
    if (this.inactive) return REPLY.inactive();
    if (this.rateLimited) return REPLY.rateLimited();
    const path = (call.url.origin + call.url.pathname).slice(call.base!.length);
    if (path !== '/athlete/activities' || call.method !== 'GET') {
      return json(404, { message: 'Record Not Found', errors: [] });
    }
    const asked = Number(call.url.searchParams.get('per_page') ?? '30');
    const perPage = Math.max(1, Math.min(this.maxPerPage, Number.isFinite(asked) ? asked : 30));
    const page = Math.max(1, call.page ?? 1);
    const window = this.slots.slice((page - 1) * perPage, page * perPage);
    return json(
      200,
      window.filter((a) => a !== null),
    );
  }

  /**
   * Everything in the record of requests that a careful app would not have sent. Checked after
   * every test in this file.
   */
  leaks(): string[] {
    const found: string[] = [];
    const safeHeaders = new Set(['accept', 'accept-language', 'content-language', 'content-type']);
    const tokenHosts = [...DEFAULT_API_BASES, ...this.trustedBases];
    for (const call of this.calls) {
      const where = `${call.method} ${call.url.origin}${call.url.pathname}`;
      if (call.url.protocol !== 'https:') found.push(`${where}: not https`);
      for (const secret of this.secrets) {
        if (call.url.href.includes(secret))
          found.push(`${where}: a secret or token in the address`);
      }
      if (call.init.credentials === 'include') found.push(`${where}: sends cookies`);
      const oauth = call.kind === 'token' || call.kind === 'revoke';
      const body = call.form?.toString() ?? '';
      if (!oauth) {
        for (const secret of this.secrets) {
          if (body.includes(secret)) found.push(`${where}: a secret or token in the body`);
        }
        if (call.headers.get('authorization')?.includes(this.clientSecret)) {
          found.push(`${where}: the client secret in a header`);
        }
        if (
          call.bearer !== undefined &&
          !tokenHosts.some((b) => call.url.href.startsWith(`${b}/`))
        ) {
          found.push(`${where}: the access token sent to a host that is not Strava's`);
        }
      }
      const custom = [...call.headers.keys()].filter((h) => !safeHeaders.has(h));
      if (call.kind === 'token' && custom.length) {
        // Any header beyond the basic ones makes the browser ask permission first ("preflight"),
        // which nobody has seen Strava's token address grant.
        found.push(`${where}: custom headers on a token request (${custom.join(', ')})`);
      }
      if (call.kind === 'token') {
        const type = call.headers.get('content-type') ?? '';
        if (type && !/^application\/x-www-form-urlencoded/i.test(type)) {
          found.push(`${where}: token request is not a plain form post (${type})`);
        }
      }
      if (call.kind === 'api' && custom.some((h) => h !== 'authorization')) {
        // Strava's API allows exactly one extra header from a browser: authorization.
        found.push(
          `${where}: headers Strava's API does not allow from a page (${custom.join(', ')})`,
        );
      }
      if (call.init.mode === 'no-cors' && custom.length) {
        found.push(`${where}: headers a no-cors request silently drops (${custom.join(', ')})`);
      }
    }
    return found;
  }
}

/** The error "kind" a promise is rejected with; never throws, so a wrong outcome reads clearly. */
async function kindOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'resolved';
  } catch (err) {
    // Compared by name, not by class: some tests load a second copy of the module (a second tab).
    if (err instanceof Error && err.name === 'StravaError') {
      return String((err as Error & { kind?: unknown }).kind);
    }
    return `not a StravaError: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`;
  }
}

/** The message a promise is rejected with; empty when it is not rejected. */
async function messageOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return '';
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

async function list(
  signal?: AbortSignal,
  listing: typeof listActivities = listActivities,
): Promise<{ ids: (string | undefined)[]; progress: number[] }> {
  const progress: number[] = [];
  const activities = await listing((count) => progress.push(count), signal);
  return { ids: activities.map((a) => a.id_str), progress };
}

const T0 = Date.UTC(2026, 11, 5, 8, 0, 0);
const HOUR_MS = 3_600_000;

let storage: MemoryStorage;
let locks: FakeLocks;
let strava: FakeStrava;
let logged: string[];

function useLocation(href: string): void {
  const url = new URL(href);
  vi.stubGlobal('location', {
    href: url.href,
    origin: url.origin,
    pathname: url.pathname,
    search: url.search,
    hash: url.hash,
    hostname: url.hostname,
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  storage = new MemoryStorage();
  locks = new FakeLocks();
  strava = new FakeStrava();
  logged = [];
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('navigator', { locks, onLine: true });
  vi.stubGlobal('fetch', strava.fetch);
  useLocation('https://runner.example/rilling/');
  const keep = (...args: unknown[]) => {
    logged.push(
      args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : String(a))).join(' '),
    );
  };
  vi.spyOn(console, 'warn').mockImplementation(keep);
  vi.spyOn(console, 'error').mockImplementation(keep);
});

afterEach(() => {
  try {
    expect(strava.leaks()).toEqual([]);
    for (const line of logged) {
      for (const secret of strava.secrets) expect(line).not.toContain(secret);
    }
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

// ---------------------------------------------------------------------------------------------
// Sign-in
// ---------------------------------------------------------------------------------------------

describe("the address of Strava's sign-in page", () => {
  it('asks the web sign-in page for read access to activities, and nothing more', () => {
    const url = new URL(authorizeUrl('123456', 'rl-0123abcd'));
    expect(url.origin + url.pathname).toBe('https://www.strava.com/oauth/authorize');
    const params = url.searchParams;
    expect(params.get('client_id')).toBe('123456');
    expect(params.get('response_type')).toBe('code');
    expect(params.get('state')).toBe('rl-0123abcd');
    expect(['auto', 'force']).toContain(params.get('approval_prompt'));
    // Scopes go out comma separated. Private runs and the hidden start of a route need read_all.
    const scopes = (params.get('scope') ?? '').split(',');
    expect(scopes).toContain('activity:read_all');
    expect(scopes).toContain(WANTED_SCOPE);
    for (const scope of scopes)
      expect(scope).toMatch(/^(read|read_all|activity:read|activity:read_all)$/);
  });

  it('never carries the client secret', () => {
    saveSession({ clientId: strava.clientId, clientSecret: strava.clientSecret });
    const url = authorizeUrl(strava.clientId, 'rl-0123abcd');
    expect(url).not.toContain(strava.clientSecret);
    expect(new URL(url).searchParams.has('client_secret')).toBe(false);
  });

  it('sends Strava back to this page without whatever is in the address bar right now', () => {
    useLocation(
      'https://runner.example/rilling/index.html?code=0123456789abcdef0123&state=rl-old&scope=read#map=12/48.1/11.5',
    );
    expect(redirectUri()).toBe('https://runner.example/rilling/index.html');
    const params = new URL(authorizeUrl('123456', 'rl-new')).searchParams;
    expect(params.get('redirect_uri')).toBe('https://runner.example/rilling/index.html');
    expect(params.getAll('state')).toEqual(['rl-new']);
    expect(params.has('code')).toBe(false);
  });

  it('cannot be bent by odd characters in the state or the client id', () => {
    const state =
      'rl-x&scope=activity:write&redirect_uri=https://evil.example/#frag?client_id=9 +%26';
    const clientId = '123456&client_secret=oops&state=rl-forged';
    const url = new URL(authorizeUrl(clientId, state));
    expect(url.hostname).toBe('www.strava.com');
    expect(url.hash).toBe('');
    expect(url.searchParams.getAll('state')).toEqual([state]);
    expect(url.searchParams.getAll('client_id')).toEqual([clientId]);
    expect(url.searchParams.getAll('redirect_uri')).toEqual(['https://runner.example/rilling/']);
    expect(url.searchParams.getAll('scope')).toEqual([WANTED_SCOPE]);
    expect(url.searchParams.has('client_secret')).toBe(false);
  });
});

describe('reading the scopes Strava says were granted', () => {
  const cases: [string | null | undefined, boolean][] = [
    ['read,activity:read_all', true], // the redirect: comma separated
    ['read activity:read_all', true], // the token reply: space separated
    ['activity:read', true],
    ['activity:read_all,profile:read_all,read_all', true],
    [' activity:read_all ', true],
    ['read', false], // the athlete unticked the activity boxes
    ['read,read_all,profile:read_all', false], // "read_all" is about profile data, not activities
    ['activity:write', false],
    ['read,activity:write,profile:write', false],
    ['activity:read_allx', false],
    ['xactivity:read', false],
    ['activity:reader', false],
    ['activity', false],
    ['', false],
    [' , ', false],
    [null, false],
    [undefined, false],
  ];
  for (const [scope, allowed] of cases) {
    it(`${JSON.stringify(scope)} ${allowed ? 'lets' : 'does not let'} us list activities`, () => {
      expect(scopeAllowsActivities(scope)).toBe(allowed);
    });
  }
});

describe('trading the sign-in code for tokens', () => {
  beforeEach(() => {
    saveSession({ clientId: strava.clientId, clientSecret: strava.clientSecret });
  });

  it('posts the code and the keys as form fields to Strava, and stores what comes back', async () => {
    const { code, redirectScope } = strava.authorize();
    const session = await exchangeCode(code, redirectScope);

    const calls = strava.callsOf('token');
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.method).toBe('POST');
    expect(call.url.search).toBe('');
    expect(call.url.hostname).toBe('www.strava.com');
    expect(Object.fromEntries(call.form!)).toEqual({
      client_id: strava.clientId,
      client_secret: strava.clientSecret,
      code,
      grant_type: 'authorization_code',
    });
    // No headers of our own: that is what keeps the browser from asking Strava's permission first
    // (`leaks()` after the test checks this for every token request).
    expect(call.headers.has('authorization')).toBe(false);

    expect(session.refreshToken).toBe(strava.currentRefreshToken);
    expect(session.accessToken).toMatch(/^acc/);
    expect(session.expiresAt).toBe(Math.floor(T0 / 1000) + 21_600);
    expect(session.athleteName).toBe('Robin Example');
    expect(scopeAllowsActivities(session.scope)).toBe(true);
    expect(session.clientId).toBe(strava.clientId);
    expect(loadSession()).toEqual(session);
    expect(isConnected(loadSession())).toBe(true);
  });

  it('leaves the session usable straight away: the first listing needs no second token request', async () => {
    strava.history(3);
    const { code, redirectScope } = strava.authorize();
    await exchangeCode(code, redirectScope);
    const { ids } = await list();
    expect(ids).toHaveLength(3);
    expect(strava.callsOf('token')).toHaveLength(1);
  });

  it('refuses when the athlete unticked access to activities, and stores no tokens', async () => {
    strava.grantedScopes = ['read'];
    const { code, redirectScope } = strava.authorize();
    expect(await kindOf(exchangeCode(code, redirectScope))).toBe('scope');
    expect(isConnected(loadSession())).toBe(false);
    // Remembered, so that the next attempt makes Strava show its consent page again: left on
    // "auto", Strava would hand back the same too-narrow permission without asking.
    expect(loadSession()).toEqual({
      clientId: strava.clientId,
      clientSecret: strava.clientSecret,
      askAgain: true,
    });
    expect(
      new URL(authorizeUrl(strava.clientId, 'state', true)).searchParams.get('approval_prompt'),
    ).toBe('force');
    expect(
      new URL(authorizeUrl(strava.clientId, 'state')).searchParams.get('approval_prompt'),
    ).toBe('auto');

    // Once a sign-in with the right permission has gone through, there is no need to ask again.
    strava.grantedScopes = ['read', 'activity:read_all'];
    const again = strava.authorize();
    await exchangeCode(again.code, again.redirectScope);
    expect(loadSession()?.askAgain).toBeUndefined();
  });

  it('goes by the redirect when an older token reply does not name the scopes', async () => {
    strava.scopeInTokenReply = false;
    strava.grantedScopes = ['read'];
    const refused = strava.authorize();
    expect(await kindOf(exchangeCode(refused.code, refused.redirectScope))).toBe('scope');
    expect(isConnected(loadSession())).toBe(false);

    strava.grantedScopes = ['read', 'activity:read'];
    const fine = strava.authorize();
    const session = await exchangeCode(fine.code, fine.redirectScope);
    expect(scopeAllowsActivities(session.scope)).toBe(true);
  });

  it('believes the token reply, not the address bar, about what was granted', async () => {
    // The `scope` in the redirect address is typed by whoever built the link.
    strava.grantedScopes = ['read'];
    const { code } = strava.authorize();
    expect(await kindOf(exchangeCode(code, 'read,activity:read_all'))).toBe('scope');
    expect(isConnected(loadSession())).toBe(false);
  });

  it('accepts the narrower activity:read (public and follower-only runs)', async () => {
    strava.grantedScopes = ['read', 'activity:read'];
    const { code, redirectScope } = strava.authorize();
    const session = await exchangeCode(code, redirectScope);
    expect(isConnected(session)).toBe(true);
  });

  it('reports a code that was used before as a sign-in to start over, keeping the first result', async () => {
    const { code, redirectScope } = strava.authorize();
    const first = await exchangeCode(code, redirectScope);
    expect(await kindOf(exchangeCode(code, redirectScope))).toBe('expired');
    // The replay must not cost the athlete the connection the first use made.
    expect(loadSession()).toEqual(first);
  });

  it('never sends a code anywhere but www.strava.com, and only in the body', async () => {
    patchSession({ customApiBase: 'https://api.strava.com/v3', apiBase: NEW_API });
    const { code, redirectScope } = strava.authorize();
    await exchangeCode(code, redirectScope);
    for (const call of strava.calls) {
      expect(call.url.hostname).toBe('www.strava.com');
      expect(call.url.href).not.toContain(code);
    }
  });

  it('says "check the keys" for a wrong secret or client id', async () => {
    const { code, redirectScope } = strava.authorize();
    patchSession({ clientSecret: 'f'.repeat(40) });
    expect(await kindOf(exchangeCode(code, redirectScope))).toBe('credentials');
    patchSession({ clientSecret: strava.clientSecret, clientId: '999' });
    expect(await kindOf(exchangeCode(code, redirectScope))).toBe('credentials');
    expect(isConnected(loadSession())).toBe(false);
  });

  it('does nothing without stored keys', async () => {
    saveSession(null);
    expect(await kindOf(exchangeCode('0123456789abcdef0123', 'read,activity:read_all'))).toBe(
      'credentials',
    );
    expect(strava.calls).toHaveLength(0);
  });

  const replies: [string, () => Response | Error, string][] = [
    ['429', () => REPLY.rateLimited(), 'rate-limit'],
    [
      '429 with a body that is not JSON',
      () => new Response('slow down', { status: 429 }),
      'rate-limit',
    ],
    ['500', () => new Response('', { status: 500 }), 'server'],
    [
      '503 with an HTML page',
      () => new Response('<html>Service Unavailable</html>', { status: 503 }),
      'server',
    ],
    ['no answer at all', () => new TypeError('Failed to fetch'), 'network'],
    [
      '200 with an HTML page',
      () => new Response('<!DOCTYPE html><html></html>', { status: 200 }),
      'server',
    ],
    ['200 with JSON null', () => json(200, null), 'server'],
    [
      '200 without an access token',
      () => json(200, { token_type: 'Bearer', refresh_token: 'r' }),
      'server',
    ],
    [
      '200 without a refresh token',
      () =>
        json(200, {
          token_type: 'Bearer',
          access_token: 'a'.repeat(40),
          expires_at: 1,
          expires_in: 21_600,
        }),
      'server',
    ],
  ];
  for (const [label, reply, kind] of replies) {
    it(`maps a token reply of ${label} to "${kind}" and does not pretend to be connected`, async () => {
      strava.interfere = () => reply();
      const { code, redirectScope } = strava.authorize();
      const failure = exchangeCode(code, redirectScope);
      expect(await kindOf(failure)).toBe(kind);
      expect(isConnected(loadSession())).toBe(false);
      expect(loadSession()?.clientSecret).toBe(strava.clientSecret);
      // Bounded: a failing token address is not hammered.
      expect(strava.calls.length).toBeLessThanOrEqual(2);
      const message = await messageOf(failure);
      expect(message).not.toContain(strava.clientSecret);
      expect(message).not.toContain(code);
    });
  }
});

// ---------------------------------------------------------------------------------------------
// Keeping the access token fresh
// ---------------------------------------------------------------------------------------------

describe('the access token', () => {
  beforeEach(() => {
    strava.history(5);
  });

  it('is used as it is while it has hours left, in the Authorization header only', async () => {
    const session = strava.connect();
    vi.setSystemTime(T0 + 4 * HOUR_MS);
    await list();
    expect(strava.callsOf('token')).toHaveLength(0);
    const api = strava.callsOf('api');
    expect(api.length).toBeGreaterThan(0);
    for (const call of api) {
      expect(call.headers.get('authorization')).toBe(`Bearer ${session.accessToken}`);
      expect(call.url.searchParams.has('access_token')).toBe(false);
    }
  });

  it('is renewed before use once it has run out; the dead one is never sent', async () => {
    const old = strava.connect();
    vi.setSystemTime(T0 + 7 * HOUR_MS);
    const { ids } = await list();
    expect(ids).toHaveLength(5);
    expect(strava.deadTokenUses).toBe(0);
    expect(strava.refreshCalls()).toHaveLength(1);
    const refresh = strava.refreshCalls()[0]!;
    expect(refresh.url.search).toBe('');
    expect(Object.fromEntries(refresh.form!)).toEqual({
      client_id: strava.clientId,
      client_secret: strava.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: old.refreshToken,
    });
    for (const call of strava.callsOf('api')) expect(call.bearer).not.toBe(old.accessToken);
  });

  it('is renewed ahead of time when it is about to run out', async () => {
    const old = strava.connect();
    vi.setSystemTime(T0 + 6 * HOUR_MS - 30_000);
    await list();
    expect(strava.refreshCalls()).toHaveLength(1);
    for (const call of strava.callsOf('api')) expect(call.bearer).not.toBe(old.accessToken);
  });

  it('saves the replacement refresh token before the new access token is first used', async () => {
    const old = strava.connect();
    vi.setSystemTime(T0 + 7 * HOUR_MS);
    const storedAtFirstUse: (string | undefined)[] = [];
    strava.interfere = (call) => {
      if (call.kind === 'api') storedAtFirstUse.push(loadSession()?.refreshToken);
    };
    await list();
    expect(strava.currentRefreshToken).not.toBe(old.refreshToken);
    // If the tab were closed right after this request, the next visit must still be signed in.
    expect(storedAtFirstUse[0]).toBe(strava.currentRefreshToken);
    expect(loadSession()?.refreshToken).toBe(strava.currentRefreshToken);
  });

  it('stays connected through many renewals, each with the refresh token of the one before', async () => {
    strava.connect();
    for (let cycle = 1; cycle <= 8; cycle++) {
      vi.setSystemTime(T0 + cycle * 7 * HOUR_MS);
      const { ids } = await list();
      expect(ids).toHaveLength(5);
      expect(loadSession()?.refreshToken).toBe(strava.currentRefreshToken);
    }
    expect(strava.staleRefreshAttempts).toBe(0);
    expect(strava.refreshCalls()).toHaveLength(8);
    expect(strava.deadTokenUses).toBe(0);
  });

  it('also works with a Strava that keeps the same refresh token', async () => {
    strava.rotateRefreshTokens = false;
    const old = strava.connect();
    vi.setSystemTime(T0 + 7 * HOUR_MS);
    await list();
    vi.setSystemTime(T0 + 14 * HOUR_MS);
    await list();
    expect(loadSession()?.refreshToken).toBe(old.refreshToken);
    expect(isConnected(loadSession())).toBe(true);
  });

  it('keeps the athlete name and the granted scopes, which a refresh reply does not repeat', async () => {
    strava.connect({ lastSyncAt: 123, customApiBase: WWW_API });
    vi.setSystemTime(T0 + 7 * HOUR_MS);
    await list();
    const session = loadSession()!;
    expect(session.athleteName).toBe('Robin Example');
    expect(scopeAllowsActivities(session.scope)).toBe(true);
    expect(session.lastSyncAt).toBe(123);
    expect(session.customApiBase).toBe(WWW_API);
    expect(session.expiresAt).toBe(Math.floor((T0 + 7 * HOUR_MS) / 1000) + 21_600);
  });

  it('is renewed in the middle of a long listing when it runs out between pages', async () => {
    strava.history(1000);
    strava.connect();
    let clock = T0;
    strava.afterwards = (call) => {
      // Three hours pass after every page (a laptop lid closed and opened again).
      if (call.kind === 'api') vi.setSystemTime((clock += 3 * HOUR_MS));
    };
    const { ids } = await list();
    expect(ids).toHaveLength(1000);
    // Six requests over fifteen hours outlive two tokens; neither was sent after its time.
    expect(strava.deadTokenUses).toBe(0);
    expect(strava.staleRefreshAttempts).toBe(0);
    expect(strava.refreshCalls()).toHaveLength(2);
    expect(loadSession()?.refreshToken).toBe(strava.currentRefreshToken);
  });

  it('recovers when Strava rejects a token this device still thinks is good', async () => {
    // The device clock is seven hours slow: by its reckoning the token has hours left.
    strava.connect();
    strava.clockAheadS = 7 * 3600;
    const { ids } = await list();
    expect(ids).toHaveLength(5);
    expect(strava.refreshCalls()).toHaveLength(1);
    expect(loadSession()?.refreshToken).toBe(strava.currentRefreshToken);
  });

  it('works on a device whose clock runs far ahead', async () => {
    // By this device's clock the token ran out hours ago; by Strava's it is brand new, so every
    // "refresh" hands the same token back. That must not end in an error or an endless loop.
    const session = strava.connect();
    strava.clockAheadS = -9 * 3600;
    vi.setSystemTime(T0 + 9 * HOUR_MS);
    const { ids } = await list();
    expect(ids).toHaveLength(5);
    expect(strava.staleRefreshAttempts).toBe(0);
    expect(strava.deadTokenUses).toBe(0);
    expect(strava.callsOf('token').length).toBeLessThanOrEqual(strava.callsOf('api').length);
    expect(loadSession()?.refreshToken).toBe(session.refreshToken);
    expect(isConnected(loadSession())).toBe(true);
  });

  it('keeps the new tokens when the listing is cancelled while they are being fetched', async () => {
    const old = strava.connect();
    vi.setSystemTime(T0 + 7 * HOUR_MS);
    const abort = new AbortController();
    strava.interfere = (call) => {
      if (call.kind === 'token') abort.abort();
    };
    expect(await kindOf(list(abort.signal))).toBe('cancelled');
    // Strava has already replaced the refresh token: throwing the answer away would sign us out.
    expect(strava.currentRefreshToken).not.toBe(old.refreshToken);
    expect(loadSession()?.refreshToken).toBe(strava.currentRefreshToken);
    expect(strava.callsOf('api')).toHaveLength(0);
  });

  it('uses the other documented token address when the first one is not found', async () => {
    // Strava documents both /oauth/token and /api/v3/oauth/token. A "not found" consumes nothing,
    // so asking the other one is safe.
    strava.connect();
    vi.setSystemTime(T0 + 7 * HOUR_MS);
    let first: string | null = null;
    strava.interfere = (call) => {
      if (call.kind !== 'token') return undefined;
      first ??= call.url.pathname;
      return call.url.pathname === first ? new Response('', { status: 404 }) : undefined;
    };
    const { ids } = await list();
    expect(ids).toHaveLength(5);
    expect(new Set(strava.callsOf('token').map((c) => c.url.pathname))).toEqual(
      new Set(['/oauth/token', '/api/v3/oauth/token']),
    );
    expect(loadSession()?.refreshToken).toBe(strava.currentRefreshToken);
  });

  it('gives up after one retry when Strava keeps answering 401, without looping', async () => {
    strava.connect();
    strava.interfere = (call) => (call.kind === 'api' ? REPLY.badAccessToken() : undefined);
    expect(await kindOf(list())).toBe('expired');
    expect(strava.callsOf('api')).toHaveLength(2);
    expect(strava.callsOf('token').length).toBeLessThanOrEqual(1);
  });

  describe('when the refresh token is dead (access removed at strava.com)', () => {
    it('asks for a new sign-in, forgets the tokens, keeps the API keys', async () => {
      strava.connect({ lastSyncAt: 5 });
      strava.revokeEverything();
      vi.setSystemTime(T0 + 7 * HOUR_MS);
      expect(await kindOf(list())).toBe('expired');
      const session = loadSession()!;
      expect(isConnected(session)).toBe(false);
      expect(session.accessToken).toBeUndefined();
      expect(session.refreshToken).toBeUndefined();
      expect(session.clientId).toBe(strava.clientId);
      expect(session.clientSecret).toBe(strava.clientSecret);

      // And from then on it does not bother Strava at all.
      const before = strava.calls.length;
      expect(await kindOf(list())).toBe('expired');
      expect(strava.calls).toHaveLength(before);
    });

    it('does the same when the access token still looked valid', async () => {
      strava.connect();
      strava.revokeEverything();
      expect(await kindOf(list())).toBe('expired');
      expect(isConnected(loadSession())).toBe(false);
      expect(strava.callsOf('api')).toHaveLength(1);
    });
  });

  describe('when refreshing fails for a reason that will pass', () => {
    const passing: [string, () => Response | Error, string][] = [
      ['Strava is down (503)', () => new Response('', { status: 503 }), 'server'],
      ['the request limit is used up (429)', () => REPLY.rateLimited(), 'rate-limit'],
      ['the device is offline', () => new TypeError('Failed to fetch'), 'network'],
      ['the secret was mistyped (401)', () => REPLY.badSecret(), 'credentials'],
    ];
    for (const [label, reply, kind] of passing) {
      it(`keeps the connection when ${label}`, async () => {
        const old = strava.connect();
        vi.setSystemTime(T0 + 7 * HOUR_MS);
        strava.interfere = (call) => (call.kind === 'token' ? reply() : undefined);
        expect(await kindOf(list())).toBe(kind);
        expect(loadSession()?.refreshToken).toBe(old.refreshToken);
        expect(isConnected(loadSession())).toBe(true);
        expect(strava.callsOf('api')).toHaveLength(0);
        expect(strava.callsOf('token').length).toBeLessThanOrEqual(2);

        // Once the trouble is over the same session simply works again.
        strava.interfere = null;
        const { ids } = await list();
        expect(ids).toHaveLength(5);
      });
    }
  });

  it('does not bring a forgotten session back when a refresh finishes late', async () => {
    strava.connect();
    vi.setSystemTime(T0 + 7 * HOUR_MS);
    strava.interfere = (call) => {
      // The athlete presses "forget" in another tab while the token request is on its way.
      if (call.kind === 'token') saveSession(null);
    };
    await list().catch(() => undefined);
    expect(loadSession()).toBeNull();
    expect(storage.length).toBe(0);
  });

  it('does not reconnect by itself when the athlete disconnects while a refresh is on its way', async () => {
    strava.connect();
    vi.setSystemTime(T0 + 7 * HOUR_MS);
    strava.interfere = (call) => {
      // "Disconnect" in another tab: the tokens go, the API keys stay.
      if (call.kind === 'token')
        patchSession({ accessToken: undefined, refreshToken: undefined, expiresAt: undefined });
    };
    expect(await kindOf(list())).toBe('cancelled');
    expect(isConnected(loadSession())).toBe(false);
    expect(loadSession()?.accessToken).toBeUndefined();
    expect(strava.callsOf('api')).toHaveLength(0);
  });

  it("does not file the old application's tokens under new keys entered while a refresh is on its way", async () => {
    strava.connect();
    vi.setSystemTime(T0 + 7 * HOUR_MS);
    const newKeys = { clientId: '777777', clientSecret: 'f'.repeat(40) };
    strava.interfere = (call) => {
      if (call.kind === 'token') saveSession(newKeys);
    };
    expect(await kindOf(list())).toBe('cancelled');
    expect(loadSession()).toEqual(newKeys);
  });

  it('asks the token address once only when no reply comes back', async () => {
    // The refresh token in the request is good for one use, and "no reply" does not mean the
    // request did not arrive: sending it again elsewhere could only get it refused.
    const old = strava.connect();
    vi.setSystemTime(T0 + 7 * HOUR_MS);
    strava.interfere = (call) =>
      call.kind === 'token' ? new TypeError('Failed to fetch') : undefined;
    expect(await kindOf(list())).toBe('network');
    expect(strava.callsOf('token')).toHaveLength(1);
    expect(loadSession()?.refreshToken).toBe(old.refreshToken);
  });

  it('sends the client secret and refresh token to www.strava.com only, whatever the API address', async () => {
    strava.hosts.set('https://api.strava.com/v3', 'up');
    strava.trustedBases.push('https://api.strava.com/v3');
    strava.connect({ customApiBase: 'https://api.strava.com/v3', apiBase: NEW_API });
    vi.setSystemTime(T0 + 7 * HOUR_MS);
    await list();
    expect(strava.callsOf('api')[0]!.url.hostname).toBe('api.strava.com');
    for (const call of strava.callsOf('token')) expect(call.url.hostname).toBe('www.strava.com');
    // `leaks()` after the test checks that nothing but the bearer token went to the proxy.
  });
});

describe('several requests wanting a fresh token at once', () => {
  beforeEach(() => {
    strava.history(450);
  });

  it('refresh once between them when the browser has cross-tab locks', async () => {
    strava.connect();
    vi.setSystemTime(T0 + 7 * HOUR_MS);
    const results = await Promise.all([list(), list(), list(), list(), list()]);
    for (const { ids } of results) expect(ids).toHaveLength(450);
    expect(strava.refreshCalls()).toHaveLength(1);
    expect(strava.staleRefreshAttempts).toBe(0);
    expect(strava.deadTokenUses).toBe(0);
    expect(loadSession()?.refreshToken).toBe(strava.currentRefreshToken);
  });

  it('refresh once between two tabs (two copies of the app sharing storage and locks)', async () => {
    strava.connect();
    vi.setSystemTime(T0 + 7 * HOUR_MS);
    vi.resetModules();
    const tabA = await import('../api');
    vi.resetModules();
    const tabB = await import('../api');
    expect(tabA.listActivities).not.toBe(tabB.listActivities);
    const [a, b, c] = await Promise.all([
      list(undefined, tabA.listActivities),
      list(undefined, tabB.listActivities),
      list(undefined, tabA.listActivities),
    ]);
    expect(a.ids).toHaveLength(450);
    expect(b.ids).toHaveLength(450);
    expect(c.ids).toHaveLength(450);
    expect(strava.refreshCalls()).toHaveLength(1);
    expect(strava.staleRefreshAttempts).toBe(0);
    expect(loadSession()?.refreshToken).toBe(strava.currentRefreshToken);
  });

  it('refresh once between them when all of them were turned away with 401', async () => {
    strava.connect();
    strava.clockAheadS = 7 * 3600; // all three hold a token only Strava knows is dead
    const results = await Promise.all([list(), list(), list()]);
    for (const { ids } of results) expect(ids).toHaveLength(450);
    expect(strava.staleRefreshAttempts).toBe(0);
    expect(strava.newTokensIssued).toBe(2); // the sign-in, and one renewal
    // The two that found the token already renewed when their turn came did not ask again.
    expect(strava.refreshCalls()).toHaveLength(1);
    expect(loadSession()?.refreshToken).toBe(strava.currentRefreshToken);
  });

  it('use the refresh token that is current when their turn comes, not the one they first read', async () => {
    // Two requests find the token expired. The first renews it; then the laptop sleeps for seven
    // hours with the second still waiting its turn. On waking, the token the first one fetched has
    // run out as well, so the second has to renew after all, and the refresh token it read before
    // waiting is the one Strava has replaced in the meantime.
    const old = strava.connect();
    vi.setSystemTime(T0 + 7 * HOUR_MS);
    let slept = false;
    strava.afterwards = (call) => {
      if (call.kind === 'token' && !slept) {
        slept = true;
        vi.setSystemTime(T0 + 14 * HOUR_MS);
      }
    };
    const outcomes = await Promise.all([kindOf(list()), kindOf(list())]);
    expect(outcomes).toEqual(['resolved', 'resolved']);
    expect(strava.staleRefreshAttempts).toBe(0);
    expect(strava.refreshCalls().length).toBeGreaterThanOrEqual(2);
    expect(strava.refreshCalls()[1]!.form!.get('refresh_token')).not.toBe(old.refreshToken);
    expect(loadSession()?.refreshToken).toBe(strava.currentRefreshToken);
  });

  it('a failed refresh lets go of the lock, so the next request is not stuck behind it', async () => {
    strava.connect();
    vi.setSystemTime(T0 + 7 * HOUR_MS);
    let failures = 1;
    strava.interfere = (call) =>
      call.kind === 'token' && failures-- > 0 ? new Response('', { status: 503 }) : undefined;
    const [first, second] = await Promise.all([kindOf(list()), kindOf(list())]);
    expect([first, second].sort()).toEqual(['resolved', 'server']);
    expect(strava.staleRefreshAttempts).toBe(0);
    expect(isConnected(loadSession())).toBe(true);
  });

  it('survive random bursts over days of use without ever losing the refresh token', async () => {
    const random = seeded(8675309);
    strava.history(230);
    strava.connect();
    let clock = T0;
    for (let round = 0; round < 40; round++) {
      // Anything from a minute to nine hours passes between bursts.
      clock += Math.floor((1 + random() * 540) * 60_000);
      vi.setSystemTime(clock);
      const burst = 1 + Math.floor(random() * 4);
      const results = await Promise.all(Array.from({ length: burst }, () => list()));
      for (const { ids } of results) expect(ids).toHaveLength(230);
      expect(loadSession()?.refreshToken).toBe(strava.currentRefreshToken);
    }
    expect(strava.staleRefreshAttempts).toBe(0);
    expect(strava.deadTokenUses).toBe(0);
    // One renewal per expiry at most: never two requests renewing the same token.
    expect(strava.refreshCalls().length).toBe(strava.newTokensIssued - 1);
  });

  describe('in a browser without cross-tab locks', () => {
    beforeEach(() => {
      vi.stubGlobal('navigator', { onLine: true });
    });

    it('a single request still renews and lists', async () => {
      strava.connect();
      vi.setSystemTime(T0 + 7 * HOUR_MS);
      const { ids } = await list();
      expect(ids).toHaveLength(450);
      expect(loadSession()?.refreshToken).toBe(strava.currentRefreshToken);
    });

    // Once a bug, since fixed (api.ts, the catch in accessToken): when a refresh is refused as
    // "invalid refresh token", the stored tokens are wiped without checking that the token in
    // storage is still the one that was refused. Without navigator.locks (insecure origins, Safari
    // before 15.4) nothing stops two requests, or two tabs starting their automatic sync together,
    // from refreshing at once with the same refresh token: Strava accepts the first and replaces
    // the token, refuses the second, and the second then deletes the brand-new tokens the first had
    // just stored. The athlete is signed out for no reason, and the request that had succeeded
    // fails on its next page.
    it('two requests refreshing at once do not sign the athlete out', async () => {
      strava.connect();
      vi.setSystemTime(T0 + 7 * HOUR_MS);
      const outcomes = await Promise.all([kindOf(list()), kindOf(list())]);
      expect(isConnected(loadSession())).toBe(true);
      expect(loadSession()?.refreshToken).toBe(strava.currentRefreshToken);
      expect(outcomes).toEqual(['resolved', 'resolved']);
    });
  });
});

// ---------------------------------------------------------------------------------------------
// Listing activities
// ---------------------------------------------------------------------------------------------

describe('listing activities page by page', () => {
  it('asks for pages of 200, counting up from 1, until one comes back empty', async () => {
    const all = strava.history(450);
    strava.connect();
    const { ids, progress } = await list();
    expect(ids).toEqual(all.map((a) => a.id_str));
    expect(progress).toEqual([200, 400, 450]);
    const api = strava.callsOf('api');
    expect(api.map((c) => c.page)).toEqual([1, 2, 3, 4]);
    for (const call of api) {
      expect(call.method).toBe('GET');
      expect(call.url.origin + call.url.pathname).toBe(`${WWW_API}/athlete/activities`);
      expect(call.url.searchParams.get('per_page')).toBe('200');
    }
  });

  it('asks once more after a full last page, and once in total for an empty account', async () => {
    strava.history(400);
    strava.connect();
    expect((await list()).ids).toHaveLength(400);
    expect(strava.callsOf('api').map((c) => c.page)).toEqual([1, 2, 3]);

    strava.calls.length = 0;
    strava.history(0);
    const { ids, progress } = await list();
    expect(ids).toEqual([]);
    expect(progress).toEqual([]);
    expect(strava.callsOf('api').map((c) => c.page)).toEqual([1]);
  });

  it('still lists everything when Strava hands out smaller pages than asked for', async () => {
    // The page size is a request, not a promise: only the page NUMBER may be relied on.
    const all = strava.history(450);
    strava.maxPerPage = 50;
    strava.connect();
    const { ids } = await list();
    expect(ids).toEqual(all.map((a) => a.id_str));
    expect(strava.callsOf('api').map((c) => c.page)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('is refused as "sign in again" without a connection, without touching the network', async () => {
    expect(await kindOf(list())).toBe('expired');
    saveSession({ clientId: strava.clientId, clientSecret: strava.clientSecret });
    expect(await kindOf(list())).toBe('expired');
    // An access token without a refresh token is a half-finished sign-in, not a connection.
    patchSession({ accessToken: 'a'.repeat(40), expiresAt: Math.floor(T0 / 1000) + 21_600 });
    expect(await kindOf(list())).toBe('expired');
    expect(strava.calls).toHaveLength(0);
  });

  it('does not take a short page for the last one', async () => {
    // Strava fills a page with 200 activities and then drops the ones this app may not see, so a
    // page can come back with 3 entries and be followed by full ones.
    const all = strava.history(700);
    for (let i = 200; i < 397; i++) strava.slots[i] = null; // page 2 keeps 3
    for (let i = 400; i < 600; i += 2) strava.slots[i] = null; // page 3 keeps 100
    strava.connect();
    const expected = strava.slots.filter((a) => a !== null).map((a) => a.id_str);
    const { ids, progress } = await list();
    expect(ids).toEqual(expected);
    expect(ids).toHaveLength(700 - 197 - 100);
    expect(progress).toEqual([200, 203, 303, 403]);
    expect(strava.callsOf('api').map((c) => c.page)).toEqual([1, 2, 3, 4, 5]);
    expect(all).toHaveLength(700);
  });

  it('lists every activity exactly once, in order, for random histories with random gaps', async () => {
    const random = seeded(1234567);
    strava.connect();
    for (let round = 0; round < 25; round++) {
      const total = Math.floor(random() ** 2 * 1500);
      strava.history(total);
      const pages = Math.ceil(total / 200);
      for (let p = 0; p < pages; p++) {
        const from = p * 200;
        const to = Math.min(total, from + 200);
        // Drop a random share of the page, but always keep one entry: an empty page IS the end.
        const keep = from + Math.floor(random() * (to - from));
        const share = random() < 0.5 ? 0 : random();
        for (let i = from; i < to; i++) if (i !== keep && random() < share) strava.slots[i] = null;
      }
      const expected = strava.slots.filter((a) => a !== null).map((a) => a.id_str);
      strava.calls.length = 0;
      const { ids, progress } = await list();
      expect(ids).toEqual(expected);
      expect(new Set(ids).size).toBe(ids.length);
      expect(progress[progress.length - 1] ?? 0).toBe(expected.length);
      expect([...progress].sort((x, y) => x - y)).toEqual(progress);
      expect(strava.callsOf('api').map((c) => c.page)).toEqual(
        Array.from({ length: pages + 1 }, (_, i) => i + 1),
      );
    }
  });

  it('stops eventually when a broken server never sends an empty page', async () => {
    strava.connect();
    strava.interfere = (call) =>
      call.kind === 'api' ? json(200, [{ id: call.page, id_str: String(call.page) }]) : undefined;
    const outcome = await kindOf(list());
    expect(['resolved', 'server']).toContain(outcome);
    expect(strava.callsOf('api').length).toBeLessThanOrEqual(2000);
  });

  it('does not report a listing as complete when a page fails half way', async () => {
    strava.history(900);
    strava.connect();
    strava.interfere = (call) =>
      call.kind === 'api' && call.page === 3 ? REPLY.rateLimited() : undefined;
    const progress: number[] = [];
    expect(await kindOf(listActivities((n) => progress.push(n)))).toBe('rate-limit');
    expect(progress).toEqual([200, 400]);
    // Used up means used up: asking again straight away would only dig the hole deeper.
    expect(strava.callsOf('api').map((c) => c.page)).toEqual([1, 2, 3]);
  });

  // Once a bug, since fixed (api.ts, listActivities): `if (!Array.isArray(batch) || batch.length
  // === 0) break` treats a reply that is not a list at all (`{}`, `null`, an error object sent with
  // status 200) exactly like the empty page that ends the listing, and returns what it has as if it
  // were the whole account. The caller (syncStrava in index.ts) then removes every cached Strava
  // run that is "no longer listed". Only an empty ARRAY is the documented end.
  it('treats a 200 reply that is not a list as a failure, not as the end of the list', async () => {
    strava.history(900);
    strava.connect();
    strava.interfere = (call) =>
      call.kind === 'api' && call.page === 2
        ? json(200, { message: 'Temporarily unavailable' })
        : undefined;
    expect(await kindOf(list())).toBe('server');
  });

  // Once a bug, since fixed (api.ts, apiGet, the `res.ok` branch): a 200 reply whose body is not
  // JSON makes `res.json()` throw a SyntaxError that goes out as it is. The message shown to the
  // user is then the JavaScript engine's ("Unexpected token '<', "<!DOCTYPE "... is not valid
  // JSON"), and the address that sent the page has already been stored as "the API address that
  // works".
  it('treats a 200 reply that is not JSON as a server fault, in its own words', async () => {
    strava.history(10);
    strava.connect();
    strava.interfere = (call) =>
      call.kind === 'api'
        ? new Response('<!DOCTYPE html><html><body>Hello</body></html>', { status: 200 })
        : undefined;
    expect(await kindOf(list())).toBe('server');
  });
});

// ---------------------------------------------------------------------------------------------
// Finding the API when its address moves (announced for 2027)
// ---------------------------------------------------------------------------------------------

describe('the API address', () => {
  beforeEach(() => {
    strava.history(250);
  });

  it("starts with today's address, knows both announced names of the new one, all https at strava.com", () => {
    expect(DEFAULT_API_BASES[0]).toBe(WWW_API);
    expect(DEFAULT_API_BASES).toContain(NEW_API);
    expect(DEFAULT_API_BASES).toContain(NEW_API_WWW);
    for (const base of DEFAULT_API_BASES) {
      const url = new URL(base);
      expect(url.protocol).toBe('https:');
      expect(url.hostname.endsWith('.strava.com')).toBe(true);
      // The bare host redirects, which browsers refuse for requests that carry a token.
      expect(url.hostname).not.toBe('strava.com');
      expect(base.endsWith('/')).toBe(false);
    }
    expect(new Set(DEFAULT_API_BASES).size).toBe(DEFAULT_API_BASES.length);
  });

  it('does not touch the new names while the old address works', async () => {
    strava.connect();
    await list();
    expect(new Set(strava.callsOf('api').map((c) => c.base))).toEqual(new Set([WWW_API]));
  });

  const retired: [string, HostBehaviour][] = [
    ['stops resolving', 'unreachable'],
    ['answers 404', { status: 404, body: '{"message":"Record Not Found","errors":[]}' }],
    ['answers 410 Gone', { status: 410, body: '' }],
  ];
  for (const [label, behaviour] of retired) {
    it(`moves on when the old address ${label}, and remembers where it found the API`, async () => {
      strava.hosts.set(WWW_API, behaviour);
      strava.hosts.set(NEW_API, 'up');
      const session = strava.connect();
      const { ids } = await list();
      expect(ids).toHaveLength(250);
      const working = strava.callsOf('api').filter((c) => c.base === NEW_API);
      expect(working.map((c) => c.page)).toEqual([1, 2, 3]);
      for (const call of working) {
        expect(call.url.origin + call.url.pathname).toBe(`${NEW_API}/athlete/activities`);
        expect(call.bearer).toBe(session.accessToken);
        expect(call.url.searchParams.get('per_page')).toBe('200');
      }
      // The dead address costs one attempt, not one per page...
      expect(strava.callsOf('api').filter((c) => c.base === WWW_API)).toHaveLength(1);
      expect(loadSession()?.apiBase).toBe(NEW_API);

      // ...and none at all the next time.
      strava.calls.length = 0;
      await list();
      expect(new Set(strava.callsOf('api').map((c) => c.base))).toEqual(new Set([NEW_API]));
    });
  }

  it('finds the API under the second candidate name too', async () => {
    strava.hosts.set(WWW_API, { status: 410 });
    strava.hosts.set(NEW_API_WWW, 'up');
    strava.connect();
    expect((await list()).ids).toHaveLength(250);
    expect(loadSession()?.apiBase).toBe(NEW_API_WWW);
  });

  it('goes back to the other addresses when the remembered one dies', async () => {
    strava.connect({ apiBase: NEW_API });
    // NEW_API is unreachable by default; the old address is up.
    expect((await list()).ids).toHaveLength(250);
    expect(loadSession()?.apiBase).toBe(WWW_API);
    expect(strava.callsOf('api').filter((c) => c.base === NEW_API)).toHaveLength(1);
  });

  it('gives up with "network" after one try per address when none can be reached', async () => {
    for (const base of DEFAULT_API_BASES) strava.hosts.set(base, 'unreachable');
    strava.connect();
    expect(await kindOf(list())).toBe('network');
    expect(strava.callsOf('api').map((c) => c.base)).toEqual([...DEFAULT_API_BASES]);
    expect(isConnected(loadSession())).toBe(true);
    expect(loadSession()?.apiBase).toBeUndefined();
  });

  // A server error is Strava having a bad moment, not the address having moved. The spare
  // addresses are not asked: at best they fail too, and what a host that may not serve this app
  // yet makes of the token must never be taken for Strava's word on the sign-in.
  const outages: [string, HostBehaviour][] = [
    ['500', { status: 500, body: '' }],
    ['502', { status: 502, body: '<html>Bad Gateway</html>' }],
    ['503 with an HTML page', { status: 503, body: '<html>Service Unavailable</html>' }],
    ['504', { status: 504, body: '' }],
  ];
  for (const [label, behaviour] of outages) {
    it(`reports ${label} from the usual address as an outage, without asking the spare addresses`, async () => {
      strava.hosts.set(WWW_API, behaviour);
      strava.hosts.set(NEW_API, 'up');
      strava.hosts.set(NEW_API_WWW, 'up');
      const session = strava.connect();
      const failure = list();
      expect(await kindOf(failure)).toBe('server');
      expect(await messageOf(failure)).toMatch(/having trouble/);
      expect(strava.callsOf('api').map((c) => c.base)).toEqual([WWW_API]);
      expect(strava.callsOf('token')).toHaveLength(0);
      // Nothing about the connection changed: same tokens, and no "address that works" noted.
      expect(loadSession()).toEqual({ ...session });
    });
  }

  it('reports an outage of the remembered address the same way', async () => {
    strava.hosts.set(NEW_API, { status: 503 });
    const session = strava.connect({ apiBase: NEW_API });
    expect(await kindOf(list())).toBe('server');
    expect(strava.callsOf('api').map((c) => c.base)).toEqual([NEW_API]);
    expect(loadSession()).toEqual({ ...session });
  });

  describe('a spare address that turns the token away', () => {
    // The spare names are where Strava has said the API will live from 2027. Until they are known
    // to work for this app, a "401" from one of them says nothing about the sign-in: it must not
    // sign the athlete out (and have the synced runs cleared a week later).
    const usual: [string, HostBehaviour, string][] = [
      ['answers 404', { status: 404, body: '' }, 'server'],
      ['answers 410 Gone', { status: 410, body: '' }, 'server'],
      ['cannot be reached', 'unreachable', 'network'],
    ];
    for (const [label, behaviour, kind] of usual) {
      it(`does not end the sign-in when the usual address ${label}`, async () => {
        strava.hosts.set(WWW_API, behaviour);
        strava.hosts.set(NEW_API, 'up');
        strava.hosts.set(NEW_API_WWW, 'up');
        strava.connect({ lastSyncAt: 5 });
        strava.interfere = (call) =>
          call.kind === 'api' && call.base !== WWW_API ? REPLY.badAccessToken() : undefined;
        expect(await kindOf(list())).toBe(kind);
        const session = loadSession();
        expect(isConnected(session)).toBe(true);
        expect(session?.accessToken).toBeTruthy();
        expect(session?.refreshToken).toBe(strava.currentRefreshToken);
        expect(session?.askAgain).toBeUndefined();
        expect(session?.apiBase).toBeUndefined();
        // One fresh token is tried at most; nobody is asked over and over.
        expect(strava.callsOf('token').length).toBeLessThanOrEqual(1);
        expect(strava.callsOf('api').length).toBeLessThanOrEqual(DEFAULT_API_BASES.length + 1);
      });
    }

    it('does not take its "no permission for activities" for a verdict either', async () => {
      strava.hosts.set(WWW_API, { status: 404 });
      strava.hosts.set(NEW_API, 'up');
      strava.connect();
      for (const reply of [REPLY.missingScope, () => json(403, { errors: [{ field: 'scope' }] })]) {
        strava.calls.length = 0;
        strava.interfere = (call) =>
          call.kind === 'api' && call.base !== WWW_API ? reply() : undefined;
        expect(await kindOf(list())).toBe('server');
        expect(isConnected(loadSession())).toBe(true);
        expect(loadSession()?.askAgain).toBeUndefined();
      }
    });

    it('still gets a fresh token there when the one in hand has run out early', async () => {
      // The first sync after the move, on a device whose clock is seven hours slow: the usual
      // address is gone, the new one says 401 to a token Strava considers expired.
      strava.hosts.set(WWW_API, { status: 404 });
      strava.hosts.set(NEW_API, 'up');
      strava.connect();
      strava.clockAheadS = 7 * 3600;
      expect((await list()).ids).toHaveLength(250);
      expect(strava.refreshCalls()).toHaveLength(1);
      expect(loadSession()?.apiBase).toBe(NEW_API);
      expect(loadSession()?.refreshToken).toBe(strava.currentRefreshToken);
    });

    it('is believed once it is the address that works: then a dead sign-in is a dead sign-in', async () => {
      strava.hosts.set(NEW_API, 'up');
      strava.connect({ apiBase: NEW_API });
      strava.interfere = (call) => (call.kind === 'api' ? REPLY.badAccessToken() : undefined);
      expect(await kindOf(list())).toBe('expired');
      expect(isConnected(loadSession())).toBe(false);
      expect(strava.callsOf('api').map((c) => c.base)).toEqual([NEW_API, NEW_API]);
    });
  });

  // Once a bug, since fixed (api.ts, apiGet, `lastError`): the error reported after trying every
  // address is simply the one from the LAST address. Today the two new host names do not exist yet,
  // so whenever www.strava.com has a bad moment (any 5xx) the two others fail with a network error
  // and the athlete is told "Could not reach Strava. Check your connection; ... an ad or tracker
  // blocker may be stopping requests" although Strava was reached and said it was having trouble.
  it('blames Strava, not the connection, when Strava answered 503 and the spare addresses do not exist', async () => {
    strava.hosts.set(WWW_API, { status: 503, body: '<html>Service Unavailable</html>' });
    strava.connect();
    expect(await kindOf(list())).toBe('server');
  });

  describe('when no address gives an answer the page may read', () => {
    beforeEach(() => {
      for (const base of DEFAULT_API_BASES) strava.hosts.set(base, 'unreachable');
      strava.connect();
    });

    // Strava's own refusals (request limit used up, application inactive) may come without the
    // permission a browser needs to show them to a page. They then look like no answer at all,
    // and "check your connection" alone would send the athlete looking in the wrong place.
    it('says, on a device that is online, that Strava may have refused, and where to look', async () => {
      const message = await messageOf(list());
      expect(message).toMatch(/^Could not reach Strava/);
      expect(message).toMatch(/connection/i);
      expect(message).toMatch(/request limit/i);
      expect(message).toMatch(/inactive/i);
      expect(message).toMatch(/strava\.com\/settings\/api/);
      expect(message).toMatch(/blocker/i);
    });

    it('says the same when the browser does not say whether it is online', async () => {
      vi.stubGlobal('navigator', { locks });
      expect(await messageOf(list())).toMatch(/request limit/i);
    });

    it('keeps it short on a device that is offline', async () => {
      vi.stubGlobal('navigator', { locks, onLine: false });
      const message = await messageOf(list());
      expect(message).toMatch(/^Could not reach Strava/);
      expect(message).toMatch(/offline/i);
      expect(message).not.toMatch(/request limit|inactive|blocker/i);
    });
  });

  describe('typed in by the user (Advanced)', () => {
    it("is tried first, and Strava's own addresses after it", async () => {
      strava.hosts.set('https://api.strava.com/v3', 'up');
      strava.trustedBases.push('https://api.strava.com/v3');
      strava.connect({ customApiBase: 'https://api.strava.com/v3' });
      await list();
      expect(new Set(strava.callsOf('api').map((c) => c.base))).toEqual(
        new Set(['https://api.strava.com/v3']),
      );

      strava.calls.length = 0;
      strava.hosts.set('https://api.strava.com/v3', 'unreachable');
      expect((await list()).ids).toHaveLength(250);
      expect(strava.callsOf('api')[0]!.base).toBe('https://api.strava.com/v3');
      expect(strava.callsOf('api')[1]!.base).toBe(WWW_API);
    });

    it('is tidied: spaces and trailing slashes do not end up in the request', async () => {
      strava.hosts.set('https://api.strava.com/v3', 'up');
      strava.trustedBases.push('https://api.strava.com/v3');
      strava.connect({ customApiBase: '  https://api.strava.com/v3///  ' });
      await list();
      const first = strava.callsOf('api')[0]!;
      expect(first.url.origin + first.url.pathname).toBe(
        'https://api.strava.com/v3/athlete/activities',
      );
    });

    it('is not asked twice when it is one of the known addresses', async () => {
      for (const base of DEFAULT_API_BASES) strava.hosts.set(base, 'unreachable');
      strava.connect({ customApiBase: `${NEW_API}/`, apiBase: NEW_API });
      expect(await kindOf(list())).toBe('network');
      expect(strava.callsOf('api').map((c) => c.base)).toEqual([NEW_API, WWW_API, NEW_API_WWW]);
    });

    const refused = [
      'http://proxy.example/strava',
      'http://www.strava.com/api/v3',
      '//proxy.example/strava',
      'proxy.example/strava',
      'javascript:alert(1)',
      'ftp://proxy.example/strava',
      ' http://proxy.example ',
      '',
    ];
    for (const address of refused) {
      it(`never sends the token to ${JSON.stringify(address)} (not https)`, async () => {
        strava.connect({ customApiBase: address, apiBase: address });
        await list();
        for (const call of strava.calls) {
          expect(call.url.protocol).toBe('https:');
          expect(call.url.hostname).toBe('www.strava.com');
        }
      });
    }

    // The access token reads every activity, private ones and the home start point included.
    // "Paste this address to fix the 2027 change" must not be enough to have it sent elsewhere.
    const notStrava = [
      'https://proxy.example/strava',
      'https://evil.example/api/v3',
      'https://strava.com.evil.example/api/v3',
      'https://evilstrava.com/api/v3',
      'https://www.strava.com@evil.example/api/v3',
      'https://www.strava.com:8443/api/v3',
      'https://www.strava.com.',
      'https://xn--strav-yqa.com/api/v3',
    ];
    for (const address of notStrava) {
      it(`never sends the token to ${address} (not a Strava host)`, async () => {
        const host = new URL(address).host;
        strava.hosts.set(address, 'up');
        strava.connect({ customApiBase: address, apiBase: address });
        expect((await list()).ids).toHaveLength(250);
        for (const call of strava.calls) {
          expect(call.url.host).not.toBe(host);
          expect(call.url.hostname).toBe('www.strava.com');
        }
        expect(isStravaAddress(address)).toBe(false);
      });
    }

    it('accepts any https host under strava.com, which is where the 2027 addresses live', () => {
      for (const address of [
        ...DEFAULT_API_BASES,
        'https://strava.com/api/v3',
        ' https://api.strava.com/v3/ ',
      ]) {
        expect(isStravaAddress(address)).toBe(true);
      }
    });

    it('does not go on using a hand-typed address once it has been taken out again', async () => {
      // It answered, but it is not remembered as "the address that works": only Strava's own are.
      strava.hosts.set('https://api.strava.com/v3', 'up');
      strava.trustedBases.push('https://api.strava.com/v3');
      strava.connect({ customApiBase: 'https://api.strava.com/v3' });
      await list();
      expect(loadSession()?.apiBase).toBeUndefined();
      patchSession({ customApiBase: undefined });
      strava.calls.length = 0;
      await list();
      for (const call of strava.callsOf('api')) expect(call.base).toBe(WWW_API);
    });

    it('survives stored addresses that are not text', async () => {
      strava.connect({
        customApiBase: 42 as unknown as string,
        apiBase: { href: 'https://evil.example' } as unknown as string,
      });
      expect((await list()).ids).toHaveLength(250);
      for (const call of strava.calls) expect(call.url.hostname).toBe('www.strava.com');
    });
  });
});

// ---------------------------------------------------------------------------------------------
// What Strava's refusals mean
// ---------------------------------------------------------------------------------------------

describe('refusals from the API', () => {
  beforeEach(() => {
    strava.history(10);
  });

  it('recognises an inactive application (owner without a subscription) and leaves the sign-in alone', async () => {
    const session = strava.connect();
    strava.inactive = true;
    const failure = list();
    expect(await kindOf(failure)).toBe('inactive');
    // It looks like a token problem and is not one: no refresh, no retry, nothing forgotten.
    expect(strava.callsOf('api')).toHaveLength(1);
    expect(strava.callsOf('token')).toHaveLength(0);
    expect(loadSession()).toEqual({ ...session });
    const message = await messageOf(failure);
    expect(message).toMatch(/subscription/i);
    expect(message).toMatch(/strava\.com\/settings\/api/);
  });

  it('does not blame the subscription for a refusal that does not mention it', async () => {
    const session = strava.connect();
    for (const body of [{ message: 'Forbidden' }, { message: 'Forbidden', errors: [] }, 'nope']) {
      strava.calls.length = 0;
      strava.interfere = (call) =>
        call.kind === 'api'
          ? typeof body === 'string'
            ? new Response(body, { status: 403 })
            : json(403, body)
          : undefined;
      const failure = list();
      expect(await kindOf(failure)).toBe('refused');
      const message = await messageOf(failure);
      // It says what was seen and where to look, without claiming to know the cause.
      expect(message).toMatch(/refused/i);
      expect(message).toMatch(/strava\.com\/settings\/api/);
      expect(strava.callsOf('api')).toHaveLength(1);
      expect(strava.callsOf('token')).toHaveLength(0);
    }
    expect(loadSession()).toEqual({ ...session });
  });

  it('recognises "Inactive" however it is capitalised', async () => {
    strava.connect();
    for (const code of ['Inactive', 'inactive', 'INACTIVE']) {
      strava.interfere = (call) =>
        call.kind === 'api'
          ? json(403, {
              message: 'Forbidden',
              errors: [{ resource: 'Application', field: 'Status', code }],
            })
          : undefined;
      expect(await kindOf(list())).toBe('inactive');
    }
  });

  it('recognises a used-up request limit by its status alone, and does not try other addresses', async () => {
    strava.connect();
    const bodies: (() => Response)[] = [
      () => REPLY.rateLimited('rate limit'),
      () => REPLY.rateLimited('overall rate limit'),
      () => new Response('Too Many Requests', { status: 429 }),
      () => new Response('', { status: 429 }),
      () => json(429, { message: 'Rate Limit Exceeded' }),
    ];
    for (const body of bodies) {
      strava.calls.length = 0;
      strava.interfere = (call) => (call.kind === 'api' ? body() : undefined);
      const failure = list();
      expect(await kindOf(failure)).toBe('rate-limit');
      expect(strava.calls).toHaveLength(1);
      expect(await messageOf(failure)).toMatch(/15 minutes/);
    }
    expect(isConnected(loadSession())).toBe(true);
  });

  // Once a bug, since fixed (api.ts, apiGet, the two 401 checks): every 401 is read as "the token
  // is dead": one forced refresh, one retry, then 'expired' ("The Strava sign-in is no longer
  // valid. Connect again."). But Strava also answers 401 when the token is fine and merely lacks
  // the activity scope (errors: [{resource: "AccessToken", field: "activity:read_permission", code:
  // "missing"}]). That happens when the sign-in was finished without scope information (a pasted
  // bare code and a token reply without `scope`), or with the read-only token from Strava's
  // settings page. Connecting again the same way changes nothing; the message the app already has
  // for this, 'scope' ("leave the activity boxes ticked"), is the one that helps. The 403 branch
  // already looks for "permission"; the 401 branch does not look at the body at all.
  it('tells a token without the activity scope (401, "activity:read_permission missing") apart from a dead one', async () => {
    strava.grantedScopes = ['read'];
    strava.connect();
    expect(await kindOf(list())).toBe('scope');
  });

  // Once a bug, since fixed (api.ts, `has`): `f.resource` is read from every entry of `errors`
  // without checking that the entry is an object. A body of {"errors":[null]} on a 403 from the
  // API, or on a 400 from the token address, throws "TypeError: Cannot read properties of null",
  // and that text is what the athlete gets to see.
  it('answers in its own words to an error body with a null entry', async () => {
    strava.connect();
    strava.interfere = (call) => (call.kind === 'api' ? json(403, { errors: [null] }) : undefined);
    expect(await kindOf(list())).not.toMatch(/not a StravaError/);

    vi.setSystemTime(T0 + 7 * HOUR_MS);
    strava.interfere = (call) =>
      call.kind === 'token' ? json(400, { errors: [null] }) : undefined;
    expect(await kindOf(list())).not.toMatch(/not a StravaError/);
  });

  it('always fails as a StravaError, after a bounded number of requests, whatever the reply', async () => {
    const random = seeded(55555);
    const statuses = [
      400, 401, 402, 403, 404, 405, 409, 410, 418, 422, 429, 500, 501, 502, 503, 504, 599,
    ];
    const bodies = [
      '',
      'null',
      '[]',
      '{}',
      '"Forbidden"',
      '42',
      '<html><body><h1>Request blocked</h1></body></html>',
      '{"message":"Forbidden"}',
      '{"errors":null}',
      '{"errors":"Inactive"}',
      '{"errors":{}}',
      '{"errors":[]}',
      '{"errors":[1,"x",true]}',
      '{"errors":[{}]}',
      '{"errors":[{"resource":7,"field":[],"code":{}}]}',
      '{"errors":[{"resource":"Application","field":"Status","code":"Inactive"}]}',
      '{"errors":[{"resource":"Athlete","field":"access_token","code":"invalid"}]}',
      '{"errors":[{"resource":"Application","field":"rate limit","code":"exceeded"}]}',
      '{"message":"Authorization Error","errors":[{"resource":"AccessToken","field":"activity:read_permission","code":"missing"}]}',
      '{"errors":[{"resource":"RefreshToken","field":"refresh_token","code":"invalid"}]',
    ];
    const kinds = [
      'network',
      'credentials',
      'expired',
      'inactive',
      'scope',
      'refused',
      'rate-limit',
      'server',
    ];
    for (let round = 0; round < 250; round++) {
      strava.calls.length = 0;
      strava.connect();
      const status = statuses[Math.floor(random() * statuses.length)]!;
      const body = bodies[Math.floor(random() * bodies.length)]!;
      // Sometimes only the old address misbehaves, sometimes everything Strava has.
      const everywhere = random() < 0.5;
      strava.interfere = (call) =>
        call.kind === 'api' && (everywhere || call.base === WWW_API)
          ? new Response(body, { status })
          : undefined;
      const failure = list();
      const kind = await kindOf(failure);
      const context = `${status} ${body}`;
      expect(kinds, context).toContain(kind);
      if (status === 429) expect(kind, context).toBe('rate-limit');
      if (status === 401) expect(['expired', 'scope'], context).toContain(kind);
      expect(strava.callsOf('api').length, context).toBeLessThanOrEqual(
        DEFAULT_API_BASES.length + 1,
      );
      expect(strava.callsOf('token').length, context).toBeLessThanOrEqual(1);
      const message = await messageOf(failure);
      expect(message, context).not.toMatch(/undefined|\[object|<html|TypeError|SyntaxError/);
      expect(message.length, context).toBeGreaterThan(5);
      // The keys survive every kind of refusal: the athlete never has to type them again.
      expect(loadSession()?.clientSecret, context).toBe(strava.clientSecret);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Cancelling
// ---------------------------------------------------------------------------------------------

describe('cancelling a listing', () => {
  beforeEach(() => {
    strava.history(1000);
  });

  it('stops with "cancelled" and asks for nothing more', async () => {
    strava.connect();
    const abort = new AbortController();
    strava.interfere = (call) => {
      if (call.kind === 'api' && call.page === 2) abort.abort();
    };
    const progress: number[] = [];
    expect(await kindOf(listActivities((n) => progress.push(n), abort.signal))).toBe('cancelled');
    expect(progress).toEqual([200]);
    expect(strava.callsOf('api').map((c) => c.page)).toEqual([1, 2]);
    // Cancelling is not a failure of the address: nothing else is tried.
    expect(new Set(strava.callsOf('api').map((c) => c.base))).toEqual(new Set([WWW_API]));
    expect(isConnected(loadSession())).toBe(true);
  });

  it('sends nothing when it was cancelled before it began', async () => {
    strava.connect();
    const abort = new AbortController();
    abort.abort();
    expect(await kindOf(list(abort.signal))).toBe('cancelled');
    expect(strava.callsOf('api')).toHaveLength(0);
  });

  it('is "cancelled", not "network", when cancelled while hunting for a working address', async () => {
    strava.hosts.set(WWW_API, 'unreachable');
    strava.hosts.set(NEW_API, 'unreachable');
    strava.connect();
    const abort = new AbortController();
    strava.interfere = (call) => {
      if (call.kind === 'api' && call.base === NEW_API) abort.abort();
    };
    expect(await kindOf(list(abort.signal))).toBe('cancelled');
    expect(strava.callsOf('api').filter((c) => c.base === NEW_API_WWW)).toHaveLength(0);
  });

  it('is "network", not "cancelled", when the connection drops with nobody cancelling', async () => {
    strava.connect();
    const abort = new AbortController();
    strava.interfere = (call) =>
      call.kind === 'api' ? new TypeError('Failed to fetch') : undefined;
    expect(await kindOf(list(abort.signal))).toBe('network');
  });
});

// ---------------------------------------------------------------------------------------------
// Signing out
// ---------------------------------------------------------------------------------------------

describe('telling Strava to forget this app', () => {
  const basic = () => `Basic ${btoa(`${strava.clientId}:${strava.clientSecret}`)}`;
  const revokes = () => strava.calls.filter((c) => c.url.pathname === '/oauth/revoke');
  const legacy = () => strava.calls.filter((c) => c.url.pathname === '/oauth/deauthorize');

  it('asks Strava to revoke, and reports it done once Strava has said so', async () => {
    const session = strava.connect();
    expect(await revokeAccess(session)).toBe(true);
    // /oauth/revoke is the address that outlives June 2027; /oauth/deauthorize is retired then.
    expect(strava.calls).toHaveLength(1);
    const revoke = revokes()[0]!;
    expect(revoke.method).toBe('POST');
    expect(revoke.url.search).toBe('');
    expect(revoke.url.hostname).toBe('www.strava.com');
    expect(revoke.form!.get('token')).toBe(session.refreshToken);
    expect(revoke.form!.get('token_type_hint')).toBe('refresh_token');
    // The application's keys go in the header, as the standard for this address has it.
    expect(revoke.headers.get('authorization')).toBe(basic());
    expect(revoke.form!.toString()).not.toContain(strava.clientSecret);
    expect(revoke.init.mode).not.toBe('no-cors');
  });

  const unconfirmed: [string, () => Interference][] = [
    ['gets no answer a page may read', () => new TypeError('Failed to fetch')],
    ['is refused', () => json(401, { message: 'Authorization Error', errors: [] })],
    ['is not known there', () => new Response('', { status: 404 })],
    ['breaks', () => new Response('<html>Bad gateway</html>', { status: 502 })],
  ];
  for (const [what, reply] of unconfirmed) {
    it(`admits it cannot be sure when the request ${what}, and tries the older address`, async () => {
      const session = strava.connect();
      strava.interfere = (call) => (call.url.pathname === '/oauth/revoke' ? reply() : undefined);
      expect(await revokeAccess(session)).toBe(false);
      expect(revokes()).toHaveLength(1);
      expect(legacy()).toHaveLength(1);
      const older = legacy()[0]!;
      expect(strava.calls).toHaveLength(2);
      expect(older.method).toBe('POST');
      expect(older.url.search).toBe('');
      expect(older.form!.get('access_token')).toBe(session.accessToken);
      // Its answer cannot be read from a page, so it is sent the one way that needs no permission,
      // and allowed to finish after the page has moved on.
      expect(older.init.mode).toBe('no-cors');
      expect(older.init.keepalive).toBe(true);
      expect([...older.headers.keys()]).toEqual([]);
      expect(older.form!.toString()).not.toContain(strava.clientSecret);
    });
  }

  it('fetches a token that still works first, since the older address takes no other', async () => {
    const session = strava.connect();
    vi.setSystemTime(T0 + 7 * HOUR_MS);
    strava.interfere = (call) =>
      call.url.pathname === '/oauth/revoke' ? new TypeError('Failed to fetch') : undefined;
    expect(await revokeAccess(session)).toBe(false);
    expect(strava.refreshCalls()).toHaveLength(1);
    const older = legacy()[0]!;
    expect(older.form!.get('access_token')).not.toBe(session.accessToken);
    expect(strava.secrets).toContain(older.form!.get('access_token'));
    // Strava replaced the refresh token on the way: the new one is the one to revoke.
    expect(revokes()[0]!.form!.get('token')).toBe(strava.currentRefreshToken);
    expect(revokes()[0]!.form!.get('token')).not.toBe(session.refreshToken);
    // None of it is kept: the caller has already forgotten the sign-in.
    expect(loadSession()).toEqual(session);
  });

  it('goes on with what it has when that token cannot be fetched', async () => {
    const session = strava.connect();
    vi.setSystemTime(T0 + 7 * HOUR_MS);
    strava.interfere = (call) =>
      call.kind === 'token' ? new TypeError('Failed to fetch') : undefined;
    expect(await revokeAccess(session)).toBe(true);
    expect(revokes()[0]!.form!.get('token')).toBe(session.refreshToken);
    expect(legacy()).toHaveLength(0);
  });

  it('sends only what it has', async () => {
    const keys = { clientId: strava.clientId, clientSecret: strava.clientSecret };
    expect(await revokeAccess(keys)).toBe(false);
    expect(strava.calls).toHaveLength(0);

    // An access token alone: nothing to revoke by, only the older address can be told.
    expect(await revokeAccess({ ...keys, accessToken: 'a'.repeat(40) })).toBe(false);
    expect(revokes()).toHaveLength(0);
    expect(legacy()).toHaveLength(1);
    expect(legacy()[0]!.form!.toString()).toBe(`access_token=${'a'.repeat(40)}`);

    strava.calls.length = 0;
    strava.interfere = (call) => (call.kind === 'token' ? REPLY.badRefreshToken() : undefined);
    expect(await revokeAccess({ ...keys, refreshToken: 'b'.repeat(40) })).toBe(true);
    expect(revokes()).toHaveLength(1);
    expect(legacy()).toHaveLength(0);
    for (const call of strava.calls) expect(call.form!.toString()).not.toContain('undefined');
  });

  it('never throws and leaves no unhandled failure behind when Strava cannot be reached', async () => {
    const session = strava.connect();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      strava.interfere = () => new TypeError('Failed to fetch');
      expect(await revokeAccess(session)).toBe(false);
      vi.stubGlobal('fetch', () => Promise.reject(new TypeError('Failed to fetch')));
      expect(await revokeAccess(session)).toBe(false);
      vi.stubGlobal('fetch', () => {
        throw new TypeError('fetch is not available');
      });
      expect(await kindOf(revokeAccess(session))).toBe('resolved');
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('gives up waiting after a few seconds, so disconnecting never hangs on a dead network', async () => {
    const session = strava.connect();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(T0);
    strava.interfere = (call) =>
      call.url.pathname === '/oauth/revoke' ? new Promise<Response>(() => undefined) : undefined;
    let outcome: boolean | 'waiting' = 'waiting';
    void revokeAccess(session).then((confirmed) => (outcome = confirmed));
    await vi.advanceTimersByTimeAsync(7000);
    expect(outcome).toBe('waiting');
    await vi.advanceTimersByTimeAsync(2000);
    expect(outcome).toBe(false);
    expect(revokes()[0]!.status).toBe('aborted');
    // The older address is still told, with no time limit of its own to cut it short.
    expect(legacy()).toHaveLength(1);
    expect(legacy()[0]!.init.signal ?? null).toBeNull();
  });

  it('leaves the stored session to its caller', async () => {
    const session = strava.connect();
    await revokeAccess(session);
    expect(loadSession()).toEqual(session);
  });
});
