import { isNative } from '../../data/platform';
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
 * it stays first; once it is gone (it cannot be reached, or answers "not found" or "gone"), the
 * others are tried and the one that works is remembered.
 */
export const DEFAULT_API_BASES = [
  'https://www.strava.com/api/v3',
  'https://api-v3.strava.com',
  'https://www.api-v3.strava.com',
];

/**
 * The access token is only ever sent to Strava's own hosts. This also holds for an address typed
 * in by hand, whatever a helpful stranger's "fix" says to paste there.
 */
export function isStravaAddress(url: string): boolean {
  try {
    const u = new URL(url.trim());
    return (
      u.protocol === 'https:' &&
      u.username === '' &&
      u.password === '' &&
      u.port === '' &&
      (u.hostname === 'strava.com' || u.hostname.endsWith('.strava.com'))
    );
  } catch {
    return false;
  }
}

/** We ask for private activities too: without it "Only you" runs and the hidden start of routes are missing. */
export const WANTED_SCOPE = 'activity:read_all';

export type StravaErrorKind =
  | 'network'
  | 'credentials'
  | 'expired'
  | 'inactive'
  | 'scope'
  | 'refused'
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

/**
 * A request that failed without an answer the page may read. With the device online that is not
 * always the connection: Strava's refusals (request limit used up, application inactive) may
 * arrive in a form browsers withhold from a page, and then look exactly like no answer at all.
 */
const UNREACHABLE_ONLINE =
  'Could not reach Strava. Check your connection. If it is working, Strava may have refused the request: the request limit of your API application may be used up, or the application may be inactive (see strava.com/settings/api). An ad or tracker blocker can also stop requests to strava.com.';

const MESSAGES: Record<StravaErrorKind, string> = {
  network: 'Could not reach Strava: this device is offline. Try again when it has a connection.',
  credentials:
    'Strava did not accept the Client ID and Client Secret. Check both against strava.com/settings/api.',
  expired: 'The Strava sign-in is no longer valid. Connect again.',
  inactive:
    'Strava says your API application is inactive. Since June 2026 the Strava account that owns the application needs an active subscription; after subscribing, reactivate it at strava.com/settings/api. Importing your Strava export file works without one.',
  scope:
    'Strava did not grant access to your activities. Connect again and leave the activity boxes ticked.',
  refused:
    'Strava refused the request. If it keeps happening, check at strava.com/settings/api that your API application is active (since June 2026 the Strava account that owns it needs a subscription).',
  'rate-limit':
    "Strava's request limit for your API application is used up for now. It resets every 15 minutes (and daily at midnight UTC); try again a little later.",
  server: 'Strava is having trouble right now. Try again in a few minutes.',
  cancelled: 'Cancelled.',
};

function fail(kind: StravaErrorKind, detail?: string): StravaError {
  // Only a browser that says outright that it is offline is taken at its word.
  const online = typeof navigator === 'undefined' || navigator.onLine !== false;
  const message = kind === 'network' && online ? UNREACHABLE_ONLINE : MESSAGES[kind];
  return new StravaError(kind, detail ? `${message} (${detail})` : message);
}

interface StravaFault {
  resource?: string;
  field?: string;
  code?: string;
}

async function faults(res: Response): Promise<StravaFault[]> {
  try {
    const body = (await res.json()) as { errors?: unknown } | null;
    const list: unknown[] = Array.isArray(body?.errors) ? body.errors : [];
    return list.filter((f): f is StravaFault => !!f && typeof f === 'object');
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

/**
 * The address the iPhone app is opened by (registered in ios/App/App/Info.plist). Strava accepts
 * any address on "localhost" as the place to send a sign-in back to, whatever comes before the
 * "://"; iOS then hands this one to the app instead of a browser.
 */
export const APP_RETURN_ADDRESS = 'rilling://localhost/strava';

/**
 * Where Strava sends the sign-in back to: this page, without query or fragment. The iPhone app
 * is not a page with an address a browser could open, so there it is the app's own address.
 */
export function redirectUri(): string {
  return isNative() ? APP_RETURN_ADDRESS : location.origin + location.pathname;
}

export function authorizeUrl(clientId: string, state: string, askAgain = false): string {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri(),
    response_type: 'code',
    // "auto" skips Strava's consent page when the app was authorised before, which is no help
    // when what was authorised before left the activity boxes unticked.
    approval_prompt: askAgain ? 'force' : 'auto',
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

async function tokenRequest(
  params: Record<string, string>,
  signal?: AbortSignal,
): Promise<TokenResponse> {
  for (const url of TOKEN_URLS) {
    let res: Response;
    try {
      // A URLSearchParams body makes this a "simple" form post: no preflight, no custom headers.
      res = await fetch(url, {
        method: 'POST',
        body: new URLSearchParams(params),
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      // No second try at another address: the code or refresh token in this request is good for
      // one use, and the request may have arrived although no reply came back.
      console.warn('Strava token request failed', err);
      throw fail('network');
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
  throw fail('server', 'HTTP 404');
}

function storeTokens(
  token: TokenResponse,
  extra: Partial<StravaSession> = {},
): StravaSession | null {
  const patch: Partial<StravaSession> = {
    ...extra,
    accessToken: token.access_token,
    askAgain: undefined,
  };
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
  // The keys may have been changed, or forgotten, while Strava was answering.
  const now = loadSession();
  if (!now || now.clientId !== session.clientId || now.clientSecret !== session.clientSecret)
    throw fail('cancelled');
  const scope = token.scope ?? grantedScope;
  if (scope && !scopeAllowsActivities(scope)) {
    patchSession({ askAgain: true });
    throw fail('scope');
  }
  // Connected again: the mark of the last disconnect has done its work.
  const extra: Partial<StravaSession> = { signedOutAt: undefined };
  if (grantedScope && !token.scope) extra.scope = grantedScope;
  const stored = storeTokens(token, extra);
  if (!stored?.refreshToken) throw fail('server', 'no refresh token in the reply');
  return stored;
}

/** Where the browser has no cross-tab lock, at least this page's own requests take turns. */
let turn: Promise<unknown> = Promise.resolve();

/** Run `task` while holding a cross-tab lock, where the browser has one. */
function exclusive<T>(task: () => Promise<T>): Promise<T> {
  const locks = (navigator as Navigator & { locks?: LockManager }).locks;
  if (locks) return locks.request('rilling-strava-token', task) as Promise<T>;
  const run = turn.then(task);
  turn = run.catch(() => undefined);
  return run;
}

const EXPIRY_MARGIN_S = 300;

/**
 * A usable access token, refreshing it first when it is about to run out. Refresh tokens are
 * single-use and Strava issues a new one each time, so refreshes are serialised across tabs and
 * the session is re-read inside the lock in case another tab got there first.
 *
 * `rejected` is an access token Strava has just refused: it is not handed out again.
 */
async function accessToken(rejected?: string): Promise<string> {
  const valid = (s: StravaSession | null) =>
    !!s?.accessToken &&
    s.accessToken !== rejected &&
    typeof s.expiresAt === 'number' &&
    s.expiresAt - EXPIRY_MARGIN_S > Date.now() / 1000;
  const before = loadSession();
  if (!before?.refreshToken) throw fail('expired');
  if (valid(before)) return before.accessToken!;
  return exclusive(async () => {
    const session = loadSession();
    if (!session?.refreshToken) throw fail('expired');
    if (valid(session)) return session.accessToken!;
    try {
      const token = await tokenRequest({
        client_id: session.clientId,
        client_secret: session.clientSecret,
        grant_type: 'refresh_token',
        refresh_token: session.refreshToken,
      });
      // Disconnected, or the keys changed, while Strava was answering: these tokens belong to a
      // connection that is no longer wanted.
      if (loadSession()?.refreshToken !== session.refreshToken) throw fail('cancelled');
      storeTokens(token);
      return token.access_token!;
    } catch (err) {
      if (err instanceof StravaError && err.kind === 'expired') {
        const now = loadSession();
        if (now?.refreshToken === session.refreshToken) {
          // The refresh token is dead (revoked on strava.com, or used by a copy of the app).
          patchSession({ accessToken: undefined, refreshToken: undefined, expiresAt: undefined });
        } else if (valid(now)) {
          // Somebody else used it first (another tab, where the browser has no lock to make
          // them take turns) and has already stored what Strava gave in return.
          return now!.accessToken!;
        }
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
    .filter((u): u is string => typeof u === 'string' && isStravaAddress(u))
    .map(clean);
  return [...new Set(order)];
}

/**
 * The sign-in is of no further use (Strava will not accept it, or it cannot read activities):
 * drop the tokens so the card offers "Connect with Strava" again. The keys stay.
 */
function dropTokens(rejected: string, extra: Partial<StravaSession> = {}): void {
  // Unless somebody has signed in afresh in the meantime.
  if (loadSession()?.accessToken !== rejected) return;
  patchSession({ accessToken: undefined, refreshToken: undefined, expiresAt: undefined, ...extra });
}

async function apiGet<T>(
  path: string,
  query: Record<string, string>,
  signal?: AbortSignal,
): Promise<T> {
  let token = await accessToken();
  const bases = apiBases(loadSession());
  let reauthorised = false;
  // What to report when no address works: what Strava said, if any address answered at all, and
  // "could not reach Strava" only when none did.
  let answered: StravaError | null = null;
  for (let i = 0; i < bases.length; i++) {
    const base = bases[i]!;
    // Only the address that is asked first (the one that normally works) is believed when it
    // says the sign-in is no good. The spare addresses are guesses at where the API will live
    // from 2027; what one of them makes of today's token says nothing about the sign-in.
    const first = i === 0;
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
      continue;
    }
    if (res.status === 401) {
      // A token that is good but may not read activities gets this answer too; a new token
      // would not change it.
      if (has(await faults(res), /permission|scope/i)) {
        if (!first) continue;
        dropTokens(token, { askAgain: true });
        throw fail('scope');
      }
      if (reauthorised) {
        if (!first) continue;
        dropTokens(token);
        throw fail('expired');
      }
      // The token was revoked or expired early: get a new one and ask this address once more.
      // (A sign-in that Strava has really ended is found out here: the token address refuses.)
      reauthorised = true;
      token = await accessToken(token);
      i--;
      continue;
    }
    if (res.ok) {
      let body: T;
      try {
        body = (await res.json()) as T;
      } catch {
        if (signal?.aborted) throw fail('cancelled');
        // A page from a proxy or a Wi-Fi sign-in wall, not Strava's answer.
        answered ??= fail('server', 'unreadable reply');
        continue;
      }
      // Remember which of Strava's addresses answered (never one typed in by hand: that one is
      // tried first anyway, and must stop being used the moment it is taken out again).
      if (DEFAULT_API_BASES.includes(base) && loadSession()?.apiBase !== base) {
        patchSession({ apiBase: base });
      }
      return body;
    }
    if (res.status === 429) throw fail('rate-limit');
    if (res.status === 403) {
      const list = await faults(res);
      if (has(list, /inactive|status/i)) throw fail('inactive');
      if (has(list, /permission|scope/i)) {
        if (!first) continue;
        dropTokens(token, { askAgain: true });
        throw fail('scope');
      }
      throw fail('refused', 'HTTP 403');
    }
    const fault = fail('server', `HTTP ${res.status}`);
    // A retired address answers "not found" or "gone": move on to the next one. Anything else
    // (a server error above all) is Strava having trouble, and is reported as that: asking the
    // spare addresses instead would at best fail too, and at worst mistake their answer for
    // Strava's verdict on the sign-in.
    if (res.status !== 404 && res.status !== 410) throw fault;
    answered ??= fault;
  }
  throw answered ?? fail('network');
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
    // Only an empty list is the end. Anything else that is not a list must not pass for "no more
    // activities": the sync would go on to remove every run it did not see.
    if (!Array.isArray(batch)) throw fail('server', 'unexpected reply to the activity list');
    if (batch.length === 0) break;
    all.push(...batch);
    onProgress(all.length);
  }
  return all;
}

const REVOKE_TIMEOUT_MS = 8000;

/**
 * Tell Strava to forget this app's access, with the session as it was before disconnecting.
 * Returns true only when Strava confirmed it; otherwise the caller should point the user at
 * strava.com/settings/apps, because from a page there is no telling:
 *
 *  - /oauth/revoke wants the application's keys in an Authorization header, which a browser
 *    only sends after asking Strava's permission (a "preflight"). Where Strava grants it, the
 *    answer can be read and the revocation is certain.
 *  - /oauth/deauthorize takes the access token as a form field and needs no permission, but its
 *    answer cannot be read, it needs a token that has not run out (hence the refresh first),
 *    and Strava retires it in June 2027.
 */
export async function revokeAccess(session: StravaSession): Promise<boolean> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), REVOKE_TIMEOUT_MS);
  try {
    let access = session.accessToken;
    let refresh = session.refreshToken;
    const fresh =
      typeof session.expiresAt === 'number' && session.expiresAt - 60 > Date.now() / 1000;
    if (refresh && (!access || !fresh)) {
      try {
        const token = await tokenRequest(
          {
            client_id: session.clientId,
            client_secret: session.clientSecret,
            grant_type: 'refresh_token',
            refresh_token: refresh,
          },
          abort.signal,
        );
        access = token.access_token;
        if (token.refresh_token) refresh = token.refresh_token;
      } catch {
        // Offline, or the sign-in is already dead: go on with what there is.
      }
    }
    let confirmed = false;
    if (refresh) {
      try {
        const res = await fetch(REVOKE_URL, {
          method: 'POST',
          headers: {
            Authorization: `Basic ${btoa(`${session.clientId}:${session.clientSecret}`)}`,
          },
          body: new URLSearchParams({ token: refresh, token_type_hint: 'refresh_token' }),
          signal: abort.signal,
        });
        confirmed = res.ok;
      } catch {
        // Not permitted from a page, or offline.
      }
    }
    if (!confirmed && access) {
      // Not waited for and not cut short: there is no answer to read, and `keepalive` lets it
      // finish after the page has moved on, also when the attempts above used up the time.
      try {
        void fetch(DEAUTHORIZE_URL, {
          method: 'POST',
          body: new URLSearchParams({ access_token: access }),
          mode: 'no-cors',
          keepalive: true,
        }).catch(() => undefined);
      } catch {
        // Nothing more to try.
      }
    }
    return confirmed;
  } finally {
    clearTimeout(timer);
  }
}
