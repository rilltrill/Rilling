/**
 * What the Strava plugin remembers, all of it in this browser's localStorage and nowhere else.
 *
 * The Client ID and Client Secret belong to the user's own Strava API application ("bring your own
 * key"): Strava's OAuth needs the secret to trade a sign-in code for a token, and a page with no
 * server has nowhere to keep one of its own.
 */
export interface StravaSession {
  clientId: string;
  clientSecret: string;
  accessToken?: string;
  refreshToken?: string;
  /** Epoch seconds. */
  expiresAt?: number;
  athleteName?: string;
  /** Scopes Strava says were granted, comma separated. */
  scope?: string;
  /** Epoch ms of the last completed sync. */
  lastSyncAt?: number;
  /** The API address that last worked (Strava is moving hosts in 2027). */
  apiBase?: string;
  /** An address typed in by the user under Advanced; tried first when set. */
  customApiBase?: string;
  /**
   * The last sign-in came back without access to activities: show Strava's consent page again
   * next time instead of letting Strava wave the same grant through.
   */
  askAgain?: boolean;
  /**
   * A sync failed: no automatic sync is started before `until` (epoch ms). `reached` says whether
   * Strava answered (a refusal or an outage: asking again at once changes nothing) or could not
   * be reached at all (then coming back online is reason enough to try again).
   */
  autoHold?: { until: number; reached: boolean };
  /**
   * Synced runs were cleared for being a week old and have not been fetched again yet: which
   * ones, and how much ground the map showed before. When the next sync brings them back, that
   * is not new ground and is not announced as such.
   */
  cleared?: { ids: string[]; areaM2: number };
  /**
   * How many of the runs held from the last sync came without their start or finish (Strava can
   * hide both ends of a route) and were left open. The Strava section says what to do about them.
   */
  hiddenEnds?: number;
  /**
   * Epoch ms of the last "Disconnect" on this device, gone again with the next sign-in. It tells
   * the other tabs of the app (and this one, when it is opened again) that the sign-in was ended
   * on purpose, and that nothing fetched through the API may be left. A sign-in that Strava ended
   * leaves no such mark, and the runs fetched until then may stay their week.
   */
  signedOutAt?: number;
}

const KEY = 'rilling.strava.v1';
const PENDING_KEY = 'rilling.strava.pending';

export function loadSession(): StravaSession | null {
  try {
    const text = localStorage.getItem(KEY);
    if (!text) return null;
    const s = JSON.parse(text) as StravaSession;
    return s && typeof s.clientId === 'string' && typeof s.clientSecret === 'string' ? s : null;
  } catch {
    return null;
  }
}

export function saveSession(session: StravaSession | null): void {
  try {
    if (session) localStorage.setItem(KEY, JSON.stringify(session));
    else localStorage.removeItem(KEY);
  } catch {
    // Storage unavailable: the connection will not survive a reload, nothing else breaks.
  }
}

/** Read-modify-write so two tabs do not clobber each other's fields. */
export function patchSession(patch: Partial<StravaSession>): StravaSession | null {
  const current = loadSession();
  if (!current) return null;
  const next = { ...current, ...patch };
  for (const key of Object.keys(next) as (keyof StravaSession)[]) {
    if (next[key] === undefined) delete next[key];
  }
  saveSession(next);
  return next;
}

export function isConnected(session: StravaSession | null): boolean {
  return !!session?.refreshToken;
}

/**
 * True when Strava was disconnected on this device and not connected again since (see
 * `signedOutAt`), or when the keys are gone altogether ("Forget my Strava keys").
 */
export function isSignedOut(session: StravaSession | null): boolean {
  return !session || (!isConnected(session) && session.signedOutAt !== undefined);
}

/** A sign-in that has been started and not yet finished: the anti-forgery value we expect back. */
export interface PendingSignIn {
  state: string;
  startedAt: number;
}

const PENDING_MAX_AGE_MS = 30 * 60_000;

export function loadPending(): PendingSignIn | null {
  try {
    const p = JSON.parse(localStorage.getItem(PENDING_KEY) ?? 'null') as PendingSignIn | null;
    if (!p || typeof p.state !== 'string' || !Number.isFinite(p.startedAt)) return null;
    // A start time in the future means the clock was changed; a minute of slack for small
    // adjustments, no more, or the entry would stay good for as long as the clock was ahead.
    const age = Date.now() - p.startedAt;
    if (age > PENDING_MAX_AGE_MS || age < -60_000) return null;
    return p;
  } catch {
    return null;
  }
}

export function savePending(pending: PendingSignIn | null): void {
  try {
    if (pending) localStorage.setItem(PENDING_KEY, JSON.stringify(pending));
    else localStorage.removeItem(PENDING_KEY);
  } catch {
    // see saveSession
  }
}
