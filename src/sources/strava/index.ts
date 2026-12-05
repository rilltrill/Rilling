import {
  beginJob,
  endJob,
  ingestParsed,
  isBusy,
  removeActivities,
  summaryText,
  updateJob,
} from '../../data/actions';
import { getState, setState, toast, type StravaStatus } from '../../data/store';
import {
  StravaError,
  authorizeUrl,
  exchangeCode,
  listActivities,
  redirectUri,
  revokeAccess,
} from './api';
import { convertStravaActivity } from './convert';
import {
  isConnected,
  loadPending,
  loadSession,
  patchSession,
  savePending,
  saveSession,
} from './session';

/**
 * The Strava plugin: optional, and the only part of the app that talks to anyone but the map
 * server. It reads the list of the user's activities (with the preview route Strava draws for
 * each) and hands them to the engine. Runs that arrive this way are a cache with a seven-day
 * life, as Strava's API terms require; importing the account export is the permanent route.
 */

const STATE_PREFIX = 'rl';
const AUTO_SYNC_AFTER_MS = 60 * 60_000;

/** Parts of the status that are not in the stored session. */
let transient: Pick<StravaStatus, 'syncing' | 'error' | 'strandedCode'> = {
  syncing: false,
  error: null,
  strandedCode: null,
};

function publish(patch: Partial<typeof transient> = {}): void {
  transient = { ...transient, ...patch };
  const session = loadSession();
  setState({
    strava: {
      configured: !!session,
      connected: isConnected(session),
      athleteName: session?.athleteName ?? null,
      lastSyncAt: session?.lastSyncAt ?? null,
      awaitingCode: !isConnected(session) && loadPending() !== null,
      ...transient,
    },
  });
}

function text(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** What to type into Strava's "create an API application" form for this copy of the app. */
export function stravaSetupInfo(): { callbackDomain: string; website: string } {
  return { callbackDomain: location.hostname, website: redirectUri() };
}

export function storedCredentials(): {
  clientId: string;
  clientSecret: string;
  customApiBase: string;
} {
  const s = loadSession();
  return {
    clientId: s?.clientId ?? '',
    clientSecret: s?.clientSecret ?? '',
    customApiBase: s?.customApiBase ?? '',
  };
}

// ---------------------------------------------------------------------------------------------
// Start-up: status, the way back from Strava's sign-in page, automatic sync
// ---------------------------------------------------------------------------------------------

export async function initStrava(): Promise<void> {
  publish();
  const handled = await handleRedirect();
  // Another tab may connect, sync or disconnect: keep this one's status honest.
  window.addEventListener('storage', (e) => {
    if (e.key === null || e.key.startsWith('rilling.strava')) publish();
  });
  if (handled) return;
  const session = loadSession();
  if (
    isConnected(session) &&
    navigator.onLine !== false &&
    Date.now() - (session?.lastSyncAt ?? 0) > AUTO_SYNC_AFTER_MS
  ) {
    void syncStrava({ quiet: true });
  }
}

/** Returns true when this page load was Strava sending the browser back to us. */
async function handleRedirect(): Promise<boolean> {
  const params = new URLSearchParams(location.search);
  const state = params.get('state');
  const code = params.get('code');
  const error = params.get('error');
  if (!state || !state.startsWith(`${STATE_PREFIX}-`) || (!code && !error)) return false;

  // Take the one-time code out of the address bar (and out of the history entry) straight away.
  const scope = params.get('scope');
  for (const key of ['state', 'code', 'scope', 'error']) params.delete(key);
  const rest = params.toString();
  history.replaceState(null, '', location.pathname + (rest ? `?${rest}` : '') + location.hash);

  const pending = loadPending();
  if (error || !code) {
    savePending(null);
    publish();
    toast('Strava sign-in was cancelled.', 'info');
    return true;
  }
  if (!pending || pending.state !== state) {
    // This window did not start the sign-in. That is what happens when the app is installed on an
    // iPhone home screen: Strava's page opens in Safari, which shares nothing with the installed
    // app. Offer the code for pasting into the app instead.
    publish({ strandedCode: `${code}.${state}` });
    return true;
  }
  savePending(null);
  setState({ panel: 'add' });
  await completeSignIn(code, scope);
  return true;
}

async function completeSignIn(code: string, scope: string | null): Promise<void> {
  publish({ syncing: true, error: null });
  try {
    const session = await exchangeCode(code, scope);
    publish({ syncing: false });
    toast(
      session.athleteName
        ? `Connected to Strava as ${session.athleteName}.`
        : 'Connected to Strava.',
      'success',
    );
  } catch (err) {
    publish({ syncing: false, error: text(err) });
    toast(text(err), 'error');
    return;
  }
  await syncStrava();
}

// ---------------------------------------------------------------------------------------------
// Connecting
// ---------------------------------------------------------------------------------------------

export function saveCredentials(clientId: string, clientSecret: string): string | null {
  const id = clientId.trim();
  const secret = clientSecret.trim();
  if (!/^\d{1,12}$/.test(id))
    return 'The Client ID is a number, shown at the top of your API application page.';
  if (!/^[0-9a-f]{20,80}$/i.test(secret)) {
    return 'The Client Secret is a long string of letters and digits (press "show" on the Strava page to see it).';
  }
  const current = loadSession();
  if (current && current.clientId === id && current.clientSecret === secret) return null;
  // New application: any tokens belong to the old one.
  saveSession({
    clientId: id,
    clientSecret: secret,
    ...(current?.customApiBase ? { customApiBase: current.customApiBase } : {}),
  });
  publish({ error: null });
  return null;
}

function randomState(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `${STATE_PREFIX}-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/** Leave for Strava's sign-in page. The browser comes back to `handleRedirect`. */
export function beginConnect(): void {
  const session = loadSession();
  if (!session) return;
  // Reuse a sign-in started moments ago, so a code obtained in another window still matches.
  const pending = loadPending() ?? { state: randomState(), startedAt: Date.now() };
  savePending(pending);
  // An installed iPhone app stays alive underneath Strava's sign-in sheet: have the "paste the
  // code" box showing for the case where the sheet hands the sign-in over to Safari.
  publish({ error: null });
  location.assign(authorizeUrl(session.clientId, pending.state));
}

/**
 * Finish a sign-in with a code the user pasted (see `handleRedirect`). Accepts the "code.state"
 * string this app shows, a whole redirect address, or a bare code.
 */
export async function submitPastedCode(input: string): Promise<void> {
  const raw = input.trim();
  let code = '';
  let state: string | null = null;
  let scope: string | null = null;
  if (/^https?:\/\//i.test(raw)) {
    try {
      const params = new URL(raw).searchParams;
      code = params.get('code') ?? '';
      state = params.get('state');
      scope = params.get('scope');
    } catch {
      code = '';
    }
  } else {
    const dot = raw.indexOf('.');
    code = dot >= 0 ? raw.slice(0, dot) : raw;
    state = dot >= 0 ? raw.slice(dot + 1) : null;
  }
  if (!/^[0-9a-f]{20,80}$/i.test(code)) {
    toast('That does not look like a Strava sign-in code.', 'error');
    return;
  }
  const pending = loadPending();
  if (!pending) {
    toast('Start with "Connect with Strava" in this app, then paste the code you get.', 'error');
    return;
  }
  if (state !== null && state !== pending.state) {
    toast(
      'That code belongs to a different sign-in attempt. Press "Connect with Strava" again and use the new code.',
      'error',
    );
    return;
  }
  savePending(null);
  await completeSignIn(code, scope);
}

export function dismissStrandedCode(): void {
  publish({ strandedCode: null });
}

export function setCustomApiBase(url: string): void {
  const clean = url.trim();
  patchSession({ customApiBase: /^https:\/\/\S+$/.test(clean) ? clean : undefined });
  publish();
}

// ---------------------------------------------------------------------------------------------
// Syncing
// ---------------------------------------------------------------------------------------------

export async function syncStrava(options: { quiet?: boolean } = {}): Promise<void> {
  const quiet = options.quiet === true;
  if (!isConnected(loadSession())) return;
  if (transient.syncing || isBusy()) {
    if (!quiet) toast('Still busy with the last job. Try again when the progress bar is gone.');
    return;
  }
  const abort = new AbortController();
  beginJob('Asking Strava for your activities', () => abort.abort());
  publish({ syncing: true, error: null });
  try {
    const listed = await listActivities(
      (count) => updateJob(`Fetched ${count.toLocaleString()} activities from Strava`, 0, 0),
      abort.signal,
    );
    const now = Date.now();
    const items = [];
    const listedIds = new Set<string>();
    let withoutRoute = 0;
    for (const entry of listed) {
      const converted = convertStravaActivity(entry);
      if ('skip' in converted) {
        if (converted.skip === 'no-route') withoutRoute++;
        continue;
      }
      items.push(converted.parsed);
      listedIds.add(`strava:${converted.id}`);
    }

    const summary = await ingestParsed(items, 'strava', {
      title: 'Strava sync',
      label: 'Finding loops',
      ownsJob: true,
      cachedAt: now,
    });
    if (!summary) {
      publish({ syncing: false, error: 'The sync did not finish.' });
      return;
    }
    if (summary.cancelled) {
      publish({ syncing: false });
      return;
    }
    // Whatever we hold from the API that Strava no longer lists was deleted there (or hidden from
    // this app): it goes here too. The user's own decisions about those runs are kept.
    const vanished = getState()
      .activities.filter(
        (a) => a.source === 'strava' && a.cachedAt !== undefined && !listedIds.has(a.id),
      )
      .map((a) => a.id);
    await removeActivities(vanished, false);
    patchSession({ lastSyncAt: now });

    summary.withoutRoute += withoutRoute;
    setState({ importReport: { title: 'Strava sync', at: now, summary: { ...summary } } });
    publish({ syncing: false });
    const changed = summary.added + summary.replaced + vanished.length > 0;
    if (!quiet || changed) {
      const removed = vanished.length
        ? ` · ${vanished.length.toLocaleString()} removed (gone from Strava)`
        : '';
      toast(
        changed ? `Strava: ${summaryText(summary)}${removed}` : 'Strava: already up to date.',
        'success',
      );
    }
  } catch (err) {
    if (err instanceof StravaError && err.kind === 'cancelled') {
      publish({ syncing: false });
      return;
    }
    console.error('Strava sync failed', err);
    publish({ syncing: false, error: text(err) });
    // A background sync that merely could not get online is not worth interrupting anyone for.
    const silent = quiet && err instanceof StravaError && err.kind === 'network';
    if (!silent) toast(text(err), 'error', 14_000);
  } finally {
    endJob();
  }
}

// ---------------------------------------------------------------------------------------------
// Disconnecting
// ---------------------------------------------------------------------------------------------

function cachedStravaIds(): string[] {
  return getState()
    .activities.filter((a) => a.cachedAt !== undefined)
    .map((a) => a.id);
}

/** Sign out of Strava and drop everything that came through its API. The API keys stay for next time. */
export async function disconnectStrava(): Promise<void> {
  const session = loadSession();
  if (!session) return;
  revokeAccess(session);
  patchSession({
    accessToken: undefined,
    refreshToken: undefined,
    expiresAt: undefined,
    athleteName: undefined,
    scope: undefined,
    lastSyncAt: undefined,
  });
  savePending(null);
  const ids = cachedStravaIds();
  await removeActivities(ids, false);
  publish({ error: null, syncing: false });
  toast(
    ids.length
      ? `Disconnected from Strava. ${ids.length.toLocaleString()} synced run${ids.length === 1 ? '' : 's'} removed; imported files are untouched.`
      : 'Disconnected from Strava.',
  );
}

/** Disconnect and also forget the Client ID and Secret. */
export async function forgetStrava(): Promise<void> {
  await disconnectStrava();
  saveSession(null);
  publish({ error: null });
}
