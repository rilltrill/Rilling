import type { StravaActivity } from './convert';
import { loadSession, patchSession, type StravaSession } from './session';

/**
 * Talking to Strava from a page with no server behind it.
 *
 * Two rules keep the browser's cross-origin checks out of the way:
 *  - token requests are plain form posts with no custom headers (no "preflight" request);
 *  - the access token only ever travels in the Authorization header, never in a URL.
 */

const AUTHORIZE_URL = 'https://www.strava.com/oauth/authorize';
const TOKEN_URLS = [
  'https://www.strava.com/oauth/token',
  'https://www.strava.com/api/v3/oauth/token',
];
const DEAUTHORIZE_URL = 'https://www.strava.com/oauth/deauthorize';
const REVOKE_URL = 'https://www.strava.com/oauth/revoke';

/**
 * Strava has announced that the API moves to a new host during 2027. Until the old one is retired
 * it stays first; if it stops answering, the others are tried and the one that works is remembered.
 */
export const DEFAULT_API_BASES = [
  'https://www.strava.com/api/v3',
  'https://api-v3.strava.com',
  'https://www.api-v3.strava.com',
];

/** We ask for private activities too: without it "Only you" runs and the hidden start of routes are missing. */
export const WANTED_SCOPE = 'activity:read_all';

export type StravaErrorKind =
  | 'network'
  | 'credentials'
  | 'expired'
  | 'inactive'
  | 'scope'
  | 'rate-limit'
  | 'server'
  | 'cancelled';

export class StravaError extends Error {
  constructor(
    readonly kind: StravaErrorKind,
    message: string,
  ) {
    super(message);
    this.name = 'StravaError';
  }
}

const MESSAGES: Record<StravaErrorKind, string> = {
  network:
    'Could not reach Strava. Check your connection; if it keeps happening, an ad or tracker blocker may be stopping requests to strava.com.',
  credentials:
    'Strava did not accept the Client ID and Client Secret. Check both against strava.com/settings/api.',
  expired: 'The Strava sign-in is no longer valid. Connect again.',
  inactive:
    'Strava says your API application is inactive. Since June 2026 the Strava account that owns the application needs an active subscription; after subscribing, reactivate it at strava.com/settings/api. Importing your Strava export file works without one.',
  scope:
    'Strava did not grant access to your activities. Connect again and leave the activity boxes ticked.',
  'rate-limit':
    "Strava's request limit for your API application is used up for now. It resets every 15 minutes (and daily at midnight UTC); try again a little later.",
  server: 'Strava is having trouble right now. Try again in a few minutes.',
  cancelled: 'Cancelled.',
};

function fail(kind: StravaErrorKind, detail?: string): StravaError {
  return new StravaError(kind, detail ? `${MESSAGES[kind]} (${detail})` : MESSAGES[kind]);
}

interface StravaFault {
  resource?: string;
  field?: string;
  code?: string;
}

async function faults(res: Response): Promise<StravaFault[]> {
  try {
    const body = (await res.json()) as { errors?: StravaFault[] };
    return Array.isArray(body?.errors) ? body.errors : [];
  } catch {
    return [];
  }
}

function has(list: StravaFault[], pattern: RegExp): boolean {
  return list.some((f) => pattern.test(`${f.resource ?? ''} ${f.field ?? ''} ${f.code ?? ''}`));
}

// ---------------------------------------------------------------------------------------------
// Sign-in
// ---------------------------------------------------------------------------------------------

/** Where Strava sends the browser back to: this page, without query or fragment. */
export function redirectUri(): string {
  return location.origin + location.pathname;
}

export function authorizeUrl(clientId: string, state: string): string {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri(),
    response_type: 'code',
    approval_prompt: 'auto',
    scope: WANTED_SCOPE,
    state,
  });
  return `${AUTHORIZE_URL}?${params}`;
}

/** True when the granted scopes (comma or space separated) let us list activities. */
export function scopeAllowsActivities(scope: string | null | undefined): boolean {
  if (!scope) return false;
  const granted = scope.split(/[\s,]+/);
  return granted.includes('activity:read_all') || granted.includes('activity:read');
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_at?: number;
  expires_in?: number;
  scope?: string;
  athlete?: { firstname?: string; lastname?: string; username?: string | null };
}

async function tokenRequest(params: Record<string, string>): Promise<TokenResponse> {
  let networkError: unknown;
  for (const url of TOKEN_URLS) {
    let res: Response;
    try {
      // A URLSearchParams body makes this a "simple" form post: no preflight, no custom headers.
      res = await fetch(url, { method: 'POST', body: new URLSearchParams(params) });
    } catch (err) {
      networkError = err;
      continue;
    }
    if (res.ok) {
      const body = (await res.json().catch(() => null)) as TokenResponse | null;
      if (body?.access_token) return body;
      throw fail('server', 'unexpected reply to the token request');
    }
    if (res.status === 404) continue;
    if (res.status === 429) throw fail('rate-limit');
    if (res.status >= 500) throw fail('server', `HTTP ${res.status}`);
    const list = await faults(res);
    if (has(list, /RefreshToken|AuthorizationCode|\bcode\b/i)) throw fail('expired');
    throw fail('credentials');
  }
  console.warn('Strava token request failed', networkError);
  throw fail('network');
}

function storeTokens(
  token: TokenResponse,
  extra: Partial<StravaSession> = {},
): StravaSession | null {
  const patch: Partial<StravaSession> = { ...extra, accessToken: token.access_token };
  if (token.refresh_token) patch.refreshToken = token.refresh_token;
  patch.expiresAt =
    typeof token.expires_at === 'number'
      ? token.expires_at
      : Math.floor(Date.now() / 1000) +
        (typeof token.expires_in === 'number' ? token.expires_in : 3600);
  if (typeof token.scope === 'string' && token.scope)
    patch.scope = token.scope.split(/[\s,]+/).join(',');
  const name = [token.athlete?.firstname, token.athlete?.lastname].filter(Boolean).join(' ').trim();
  if (name) patch.athleteName = name;
  return patchSession(patch);
}

/** Trade the code Strava sent back for tokens. `grantedScope` is the `scope` value of the redirect. */
export async function exchangeCode(
  code: string,
  grantedScope: string | null,
): Promise<StravaSession> {
  const session = loadSession();
  if (!session) throw fail('credentials');
  const token = await tokenRequest({
    client_id: session.clientId,
    client_secret: session.clientSecret,
    code,
    grant_type: 'authorization_code',
  });
  const scope = token.scope ?? grantedScope;
  if (scope && !scopeAllowsActivities(scope)) throw fail('scope');
  const extra: Partial<StravaSession> = {};
  if (grantedScope && !token.scope) extra.scope = grantedScope;
  const stored = storeTokens(token, extra);
  if (!stored?.refreshToken) throw fail('server', 'no refresh token in the reply');
  return stored;
}

/** Run `task` while holding a cross-tab lock, where the browser has one. */
function exclusive<T>(task: () => Promise<T>): Promise<T> {
  const locks = (navigator as Navigator & { locks?: LockManager }).locks;
  return locks ? (locks.request('rilling-strava-token', task) as Promise<T>) : task();
}

const EXPIRY_MARGIN_S = 300;

/**
 * A usable access token, refreshing it first when it is about to run out. Refresh tokens are
 * single-use and Strava issues a new one each time, so refreshes are serialised across tabs and
 * the session is re-read inside the lock in case another tab got there first.
 */
async function accessToken(force = false): Promise<string> {
  const valid = (s: StravaSession | null) =>
    !!s?.accessToken &&
    typeof s.expiresAt === 'number' &&
    s.expiresAt - EXPIRY_MARGIN_S > Date.now() / 1000;
  const before = loadSession();
  if (!before?.refreshToken) throw fail('expired');
  if (!force && valid(before)) return before.accessToken!;
  return exclusive(async () => {
    const session = loadSession();
    if (!session?.refreshToken) throw fail('expired');
    const refreshedElsewhere = session.accessToken !== before.accessToken;
    if (valid(session) && (!force || refreshedElsewhere)) return session.accessToken!;
    try {
      const token = await tokenRequest({
        client_id: session.clientId,
        client_secret: session.clientSecret,
        grant_type: 'refresh_token',
        refresh_token: session.refreshToken,
      });
      storeTokens(token);
      return token.access_token!;
    } catch (err) {
      if (err instanceof StravaError && err.kind === 'expired') {
        // The refresh token is dead (revoked on strava.com, or used by a copy of the app).
        patchSession({ accessToken: undefined, refreshToken: undefined, expiresAt: undefined });
      }
      throw err;
    }
  });
}

// ---------------------------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------------------------

function apiBases(session: StravaSession | null): string[] {
  const clean = (u: string) => u.trim().replace(/\/+$/, '');
  const order = [session?.customApiBase, session?.apiBase, ...DEFAULT_API_BASES]
    .filter((u): u is string => typeof u === 'string' && /^https:\/\//.test(u.trim()))
    .map(clean);
  return [...new Set(order)];
}

async function apiGet<T>(
  path: string,
  query: Record<string, string>,
  signal?: AbortSignal,
): Promise<T> {
  let token = await accessToken();
  const bases = apiBases(loadSession());
  let reauthorised = false;
  let lastError: StravaError = fail('network');
  for (let i = 0; i < bases.length; i++) {
    const base = bases[i]!;
    let res: Response;
    try {
      res = await fetch(`${base}${path}?${new URLSearchParams(query)}`, {
        headers: { Authorization: `Bearer ${token}` },
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      if (signal?.aborted) throw fail('cancelled');
      // Unreachable host, or the browser refused the reply: try the next address.
      console.warn(`Strava request to ${base} failed`, err);
      lastError = fail('network');
      continue;
    }
    if (res.status === 401 && !reauthorised) {
      // The token was revoked or expired early: get a new one and ask this address once more.
      reauthorised = true;
      token = await accessToken(true);
      i--;
      continue;
    }
    if (res.ok) {
      if (loadSession()?.apiBase !== base) patchSession({ apiBase: base });
      return (await res.json()) as T;
    }
    if (res.status === 401) throw fail('expired');
    if (res.status === 429) throw fail('rate-limit');
    if (res.status === 403) {
      const list = await faults(res);
      if (has(list, /inactive|status/i)) throw fail('inactive');
      if (has(list, /permission|scope/i)) throw fail('scope');
      throw fail('inactive', 'HTTP 403');
    }
    // A retired address answers "not found" or "gone": move on to the next one.
    lastError = fail('server', `HTTP ${res.status}`);
    if (res.status === 404 || res.status === 410 || res.status >= 500) continue;
    throw lastError;
  }
  throw lastError;
}

const PAGE_SIZE = 200;
/** A stop for runaway paging: 400 pages of 200 is far beyond any athlete's history. */
const MAX_PAGES = 400;

/**
 * Every activity on the account, newest first. Pages are requested until one comes back empty
 * (Strava may return short pages, so a short page does not mean the end).
 */
export async function listActivities(
  onProgress: (count: number) => void,
  signal?: AbortSignal,
): Promise<StravaActivity[]> {
  const all: StravaActivity[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const batch = await apiGet<StravaActivity[]>(
      '/athlete/activities',
      { per_page: String(PAGE_SIZE), page: String(page) },
      signal,
    );
    if (!Array.isArray(batch) || batch.length === 0) break;
    all.push(...batch);
    onProgress(all.length);
  }
  return all;
}

/**
 * Tell Strava to forget this app's access. Best effort and fire-and-forget: the replies cannot be
 * read from a page, and the local data is wiped whatever happens.
 */
export function revokeAccess(session: StravaSession): void {
  const post = (url: string, params: Record<string, string>) =>
    fetch(url, {
      method: 'POST',
      body: new URLSearchParams(params),
      mode: 'no-cors',
      keepalive: true,
    }).catch(() => undefined);
  if (session.accessToken) void post(DEAUTHORIZE_URL, { access_token: session.accessToken });
  if (session.refreshToken) {
    void post(REVOKE_URL, {
      token: session.refreshToken,
      token_type_hint: 'refresh_token',
      client_id: session.clientId,
      client_secret: session.clientSecret,
    });
  }
}
