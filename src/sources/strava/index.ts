import { App } from '@capacitor/app';
import {
  STRAVA_CACHE_MS,
  abandonJob,
  beginJob,
  endJob,
  forgetDeletedRuns,
  ingestParsed,
  isBusy,
  isCounted,
  purgeExpiredStrava,
  removeActivities,
  summaryText,
  territorySettled,
  updateJob,
} from '../../data/actions';
import { isNative } from '../../data/platform';
import { getState, setState, subscribe, toast, type StravaStatus } from '../../data/store';
import {
  APP_RETURN_ADDRESS,
  StravaError,
  authorizeUrl,
  exchangeCode,
  isStravaAddress,
  listActivities,
  redirectUri,
  revokeAccess,
} from './api';
import { convertStravaActivity } from './convert';
import {
  isConnected,
  isSignedOut,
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
/**
 * How old the last sync must be before the app syncs by itself (on opening, on coming back to the
 * front, on coming back online). A sync costs one request per 200 activities, and Strava allows a
 * personal application 100 requests per quarter of an hour.
 */
const AUTO_SYNC_AFTER_MS = 15 * 60_000;

/** Parts of the status that are not in the stored session. */
let transient: Pick<StravaStatus, 'syncing' | 'error' | 'errorKind' | 'strandedCode'> = {
  syncing: false,
  error: null,
  errorKind: null,
  strandedCode: null,
};

const NO_ERROR = { error: null, errorKind: null } as const;

/**
 * The failure the last notice was about. An automatic sync that fails in the same way again says
 * nothing: the card shows the error, and the same notice every time the app comes back to the
 * front helps nobody.
 */
let announced: string | null = null;

function failure(err: unknown): Pick<StravaStatus, 'error' | 'errorKind'> {
  return { error: text(err), errorKind: err instanceof StravaError ? err.kind : null };
}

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
  // The iPhone app has no web address of its own. Strava accepts "localhost" for both fields,
  // and sends the sign-in back to the app's own address (see APP_RETURN_ADDRESS).
  if (isNative()) return { callbackDomain: 'localhost', website: 'http://localhost' };
  return { callbackDomain: location.hostname, website: redirectUri() };
}

export function storedCredentials(): {
  clientId: string;
  clientSecret: string;
  customApiBase: string;
} {
  const s = loadSession();
  // An address stored by an earlier version that is not one of Strava's is never used (see
  // api.ts), so it is not shown either.
  const custom = s?.customApiBase;
  return {
    clientId: s?.clientId ?? '',
    clientSecret: s?.clientSecret ?? '',
    customApiBase: typeof custom === 'string' && isStravaAddress(custom) ? custom : '',
  };
}

// ---------------------------------------------------------------------------------------------
// Start-up: status, the way back from Strava's sign-in page, automatic sync
// ---------------------------------------------------------------------------------------------

export async function initStrava(): Promise<void> {
  publish();
  const handled = await handleRedirect();
  if (isNative()) {
    // In the iPhone app Strava's sign-in page opens in Safari and comes back by opening the app
    // with its own address. (A sign-in that started the app is delivered once this listens.)
    try {
      await App.addListener('appUrlOpen', (event) => void handleAppUrl(event.url));
    } catch (err) {
      console.error('Cannot receive the way back from Strava', err);
    }
  }
  // Another tab may connect, sync or disconnect: keep this one's status honest, and after a
  // disconnect there keep nothing here that it removed.
  window.addEventListener('storage', (e) => {
    if (e.key === null || e.key.startsWith('rilling.strava')) {
      publish();
      void followSignOut();
    }
  });
  // An installed phone app is hardly ever loaded afresh, only brought back to the front.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void autoSync();
  });
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) void autoSync();
  });
  window.addEventListener('online', () => void autoSync(true));
  if (handled) {
    await clearExpired();
    return;
  }
  // The stored runs may still be having their loops worked out (after an update that changes how
  // loops are found, for minutes): the status above did not wait for that, the sync does.
  await territorySettled();
  await autoSync();
}

let autoSyncing = false;

/**
 * Whether an automatic sync is due: the last sync is a while ago, and no failed attempt asks for
 * patience. `backOnline` is set when the device has just regained its connection, which lifts
 * the wait after an attempt that could not reach Strava at all.
 */
function autoSyncDue(session: ReturnType<typeof loadSession>, backOnline: boolean): boolean {
  const now = Date.now();
  // A time in the future means the clock was set back since: it says nothing, so it is ignored
  // rather than obeyed for as long as the clock was ahead.
  const lastSyncAt = session?.lastSyncAt ?? 0;
  if (lastSyncAt <= now && now - lastSyncAt <= AUTO_SYNC_AFTER_MS) return false;
  const hold = session?.autoHold;
  // The same goes for a wait that ends further ahead than any wait this app sets.
  if (!hold || !(hold.until > now) || hold.until > now + AUTO_SYNC_AFTER_MS) return true;
  return backOnline && hold.reached === false;
}

/** What the session remembers of the last clear-out, or null (also when it does not read right). */
function clearedBefore(): { ids: string[]; areaM2: number } | null {
  const cleared = loadSession()?.cleared;
  if (!cleared || !Array.isArray(cleared.ids)) return null;
  return {
    ids: cleared.ids.filter((id) => typeof id === 'string'),
    areaM2: Number.isFinite(cleared.areaM2) ? cleared.areaM2 : 0,
  };
}

/**
 * Fetch what is new when the last sync is a while ago, then clear whatever is older than Strava's
 * rules allow. In that order: the sync renews the runs Strava still lists, so a week away does
 * not empty the map first and fill it again a moment later.
 */
async function autoSync(backOnline = false): Promise<void> {
  if (autoSyncing) return;
  autoSyncing = true;
  try {
    await followSignOut();
    const session = loadSession();
    if (isConnected(session) && !transient.syncing && isBusy()) {
      // Another job holds the progress bar (an import, a read of Apple Health when the app
      // starts): the sync, and the clear-out below, which does nothing during a job, are made
      // when it is over, not left to the next time the app comes to the front.
      whenIdle(backOnline);
    } else if (
      isConnected(session) &&
      navigator.onLine !== false &&
      !transient.syncing &&
      !isBusy() &&
      autoSyncDue(session, backOnline)
    ) {
      await syncStrava({ quiet: true });
    }
    await clearExpired();
  } finally {
    autoSyncing = false;
    // The job this pass was waiting for may have ended while the pass itself was still at work.
    lookWhenIdle?.();
  }
}

/** Set while an automatic sync waits for another job to end: looks whether it is over. */
let lookWhenIdle: (() => void) | null = null;

/** Make the automatic sync as soon as no job is running. */
function whenIdle(backOnline: boolean): void {
  if (lookWhenIdle) return;
  const look = () => {
    // While the pass that asked for this is still running, its own end looks again.
    if (isBusy() || autoSyncing) return;
    stop();
    lookWhenIdle = null;
    // Not from inside the change of state that ended the job: whoever made it is still at work.
    queueMicrotask(() => void autoSync(backOnline));
  };
  const stop = subscribe(look);
  lookWhenIdle = look;
}

/**
 * Clear the synced runs that are older than Strava's rules allow, and remember which they were
 * and how much ground there was: the sync that brings them back has found nothing new.
 *
 * The note is written before anything is removed. The runs leave storage at once, but the
 * clear-out then rebuilds the territory of what is left, which takes seconds with a large
 * library; an app closed in that time (a phone does it without asking) would come back with the
 * runs gone and nothing to say that they had ever been here. A note about runs that were not
 * removed after all does no harm: the next sync finds them here and takes them for what they
 * are, and its end drops the note.
 */
async function clearExpired(): Promise<void> {
  const before = cachedStravaIds();
  const areaM2 = getState().territory?.areaM2 ?? 0;
  // What `purgeExpiredStrava` is about to clear, by its own rule. (It clears nothing during a
  // job.)
  if (!isBusy()) {
    const now = Date.now();
    noteCleared(
      getState()
        .activities.filter((a) => a.cachedAt !== undefined && now - a.cachedAt > STRAVA_CACHE_MS)
        .map((a) => a.id),
      areaM2,
    );
  }
  if (!(await purgeExpiredStrava())) return;
  // Whatever went that was not foreseen above (a run that came of age in between) is added.
  const left = new Set(cachedStravaIds());
  noteCleared(
    before.filter((id) => !left.has(id)),
    areaM2,
  );
}

/** Add runs to the note of what was cleared, with how much ground the map showed before. */
function noteCleared(ids: readonly string[], areaM2: number): void {
  if (!ids.length) return;
  const earlier = clearedBefore();
  const all = [...new Set([...(earlier?.ids ?? []), ...ids])];
  const most = Math.max(earlier?.areaM2 ?? 0, areaM2);
  if (earlier && all.length === earlier.ids.length && most === earlier.areaM2) return;
  patchSession({ cleared: { ids: all, areaM2: most } });
}

/** Whether these are the values Strava adds to the address it sends a sign-in back to. */
function isSignInReturn(params: URLSearchParams): boolean {
  const state = params.get('state');
  return (
    !!state && state.startsWith(`${STATE_PREFIX}-`) && !!(params.get('code') || params.get('error'))
  );
}

/** Returns true when this page load was Strava sending the browser back to us. */
async function handleRedirect(): Promise<boolean> {
  const params = new URLSearchParams(location.search);
  if (!isSignInReturn(params)) return false;
  const returned = new URLSearchParams(params);

  // Take the one-time code out of the address bar (and out of the history entry) straight away.
  for (const key of ['state', 'code', 'scope', 'error']) params.delete(key);
  const rest = params.toString();
  history.replaceState(null, '', location.pathname + (rest ? `?${rest}` : '') + location.hash);

  await finishReturn(returned);
  return true;
}

/**
 * The iPhone app was opened by an address. Only Strava's way back is of interest, and only at
 * the address the sign-in was sent to; the state check in `finishReturn` sees to it that a link
 * made up by somebody else gets nowhere.
 */
async function handleAppUrl(address: string): Promise<void> {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return;
  }
  const expected = new URL(APP_RETURN_ADDRESS);
  if (url.protocol !== expected.protocol || url.host !== expected.host) return;
  if (url.pathname !== expected.pathname || !isSignInReturn(url.searchParams)) return;
  const pending = loadPending();
  if (!pending) {
    // The sign-in this answers is no longer waiting (it took longer than a sign-in may, or was
    // called off): say so, or the user sits before a page on which nothing happened.
    if (!isConnected(loadSession())) {
      toast('That Strava sign-in is no longer waiting here. Press Connect with Strava again.');
    }
    return;
  }
  // The app can be opened by a link on any web page. One that does not answer the sign-in
  // started here is not worth a word (in a browser it would be shown a code to carry over).
  if (pending.state !== url.searchParams.get('state')) return;
  await finishReturn(url.searchParams);
  await clearExpired();
}

/** Act on a sign-in that Strava sent back: complete it, call it off, or offer the code. */
async function finishReturn(params: URLSearchParams): Promise<void> {
  const state = params.get('state');
  const code = params.get('code');
  const error = params.get('error');
  const scope = params.get('scope');

  const pending = loadPending();
  if (error || !code) {
    // Only the sign-in this browser started can be called off. Anybody can make a link that
    // says "cancelled"; it must not throw away a sign-in that is under way.
    if (pending?.state !== state) return;
    savePending(null);
    publish();
    toast('Strava sign-in was cancelled.', 'info');
    return;
  }
  if (!pending || pending.state !== state) {
    // This window did not start the sign-in. That is what happens when the app is installed on an
    // iPhone home screen: Strava's page opens in Safari, which shares nothing with the installed
    // app. Offer the code for pasting into the app instead.
    publish({ strandedCode: `${code}.${state}` });
    return;
  }
  savePending(null);
  setState({ panel: 'add' });
  await completeSignIn(code, scope);
}

async function completeSignIn(code: string, scope: string | null): Promise<void> {
  publish({ syncing: true, ...NO_ERROR });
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
    publish({ syncing: false, ...failure(err) });
    toast(text(err), 'error');
    return;
  }
  // The first sync waits for a territory rebuild that may be going on (after an update, say)
  // rather than giving up on finding the progress bar taken.
  await territorySettled();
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
  publish(NO_ERROR);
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
  // Reuse the state of a sign-in already under way, so a code obtained in another window still
  // matches; the half hour it is good for starts again with this press.
  const pending = { state: loadPending()?.state ?? randomState(), startedAt: Date.now() };
  savePending(pending);
  // An installed iPhone app stays alive underneath Strava's sign-in sheet: have the "paste the
  // code" box showing for the case where the sheet hands the sign-in over to Safari.
  publish(NO_ERROR);
  location.assign(authorizeUrl(session.clientId, pending.state, session.askAgain === true));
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
  // A whole address: the page Strava sent the browser to, or the app's own (see redirectUri).
  if (/^(https?|rilling):\/\//i.test(raw)) {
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

/**
 * Use another address for Strava's API (empty: the standard ones). Returns what is wrong with the
 * address, or null when it was taken. Whatever is stored here is sent the Strava sign-in with
 * every request, so only Strava's own hosts are accepted.
 */
export function setCustomApiBase(url: string): string | null {
  const clean = url.trim();
  if (clean && !isStravaAddress(clean)) {
    return 'Only https addresses on strava.com are accepted here: your Strava sign-in is sent to this address.';
  }
  if ((loadSession()?.customApiBase ?? '') !== clean) {
    // The remembered "address that worked" belongs to the old setting.
    patchSession({ customApiBase: clean || undefined, apiBase: undefined });
    publish();
  }
  return null;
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
  syncRunning = true;
  publish({ syncing: true, ...NO_ERROR });
  try {
    const listed = await listActivities(
      (count) => updateJob(`Fetched ${count.toLocaleString()} activities from Strava`, 0, 0),
      abort.signal,
    );
    const now = Date.now();
    const items = [];
    const listedIds = new Set<string>();
    /** Runs whose line does not reach the start or the finish Strava reports. */
    const hiddenEnds = new Set<string>();
    let withoutRoute = 0;
    for (const entry of listed) {
      const converted = convertStravaActivity(entry);
      if ('skip' in converted) {
        if (converted.skip === 'no-route') withoutRoute++;
        continue;
      }
      items.push(converted.parsed);
      listedIds.add(`strava:${converted.id}`);
      if (converted.hiddenEnd) hiddenEnds.add(`strava:${converted.id}`);
    }

    // Runs cleared for being a week old come back with this sync. That is not new ground.
    const cleared = clearedBefore();
    const clearedIds = new Set(cleared?.ids ?? []);
    const hereBefore = new Set(getState().activities.map((a) => a.id));
    const summary = await ingestParsed(items, 'strava', {
      title: 'Strava sync',
      label: 'Finding loops',
      ownsJob: true,
      cachedAt: now,
      ...(cleared ? { heldBefore: { ids: clearedIds, areaM2: cleared.areaM2 } } : {}),
    });
    if (!summary) {
      // Signed out in the meantime: there is nothing left to report an error on.
      if (isConnected(loadSession())) {
        publish({ syncing: false, error: 'The sync did not finish.', errorKind: null });
        // Strava answered, but its runs could not be taken in (the user has been told why, or
        // threw the job away with "Delete all runs"). Fetching the same list again at every
        // return to the app would end the same way: wait as after any other failed sync.
        patchSession({ autoHold: { until: Date.now() + AUTO_SYNC_AFTER_MS, reached: true } });
      } else {
        publish({ syncing: false });
      }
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
    // Disconnected in another tab while the runs were being stored, and the news of it has not
    // come (or came between two steps above): what was fetched goes again, and there is nothing
    // to report. From here to the end nothing waits, so this is the last look needed.
    if (isSignedOut(loadSession())) {
      await removeActivities(cachedStravaIds(), false);
      publish({ syncing: false });
      return;
    }
    patchSession({
      lastSyncAt: now,
      autoHold: undefined,
      cleared: undefined,
      hiddenEnds: leftOpen(hiddenEnds) || undefined,
    });
    announced = null;

    // Of the runs that were "added", those that had merely been cleared are reported as what
    // they are: fetched again.
    const again = Math.min(
      summary.added,
      getState().activities.filter((a) => clearedIds.has(a.id) && !hereBefore.has(a.id)).length,
    );
    summary.added -= again;
    summary.withoutRoute += withoutRoute;
    setState({ importReport: { title: 'Strava sync', at: now, summary: { ...summary } } });
    publish({ syncing: false });
    const changed = summary.added + summary.replaced + vanished.length > 0;
    if (changed) {
      const removed = vanished.length
        ? ` · ${vanished.length.toLocaleString()} removed (gone from Strava)`
        : '';
      toast(`Strava: ${summaryText(summary)}${removed}`, 'success');
    } else if (again) {
      // The notice that they were cleared said that syncing brings them back: say that it has,
      // also after "Sync now" ("already up to date" would be odd for a map that was just filled).
      toast(
        `Strava: ${again.toLocaleString()} run${again === 1 ? '' : 's'} fetched again.`,
        'success',
      );
    } else if (!quiet) {
      toast('Strava: already up to date.', 'success');
    }
  } catch (err) {
    // Stopped by "Cancel", or Strava was disconnected meanwhile, here or in another tab (see
    // `followSignOut`). Whatever the request that was under way made of that, it is not "the
    // sign-in is no longer valid" but what the user asked for: there is nothing to report.
    if ((err instanceof StravaError && err.kind === 'cancelled') || isSignedOut(loadSession())) {
      publish({ syncing: false });
      return;
    }
    console.error('Strava sync failed', err);
    publish({ syncing: false, ...failure(err) });
    // Asking again at once would get the same answer (and, with the request limit used up, cost
    // another request each time): the app does not try by itself again for a while. That goes
    // for "could not reach Strava" too, which is also what a refusal can look like from a page.
    // Only the device coming back online ends that wait early (see `autoSyncDue`). "Sync now"
    // is not held back by any of this.
    const unreachable = err instanceof StravaError && err.kind === 'network';
    patchSession({
      autoHold: { until: Date.now() + AUTO_SYNC_AFTER_MS, reached: !unreachable },
    });
    // A background sync that merely could not get online is not worth interrupting anyone for,
    // and neither is one that fails the way the last one was already reported to.
    const silent = quiet && (unreachable || text(err) === announced);
    if (!silent) {
      announced = text(err);
      toast(text(err), 'error', 14_000);
    }
  } finally {
    syncRunning = false;
    endJob();
  }
}

/**
 * How many of the runs held from this sync came without their start or finish and were left
 * open: the two ends of the line are apart and nothing joins them. The line is taken as Strava
 * gives it (see convert.ts), so a loop that closes in the missing part stays open until the user
 * closes the run by hand or imports the file. Not counted: a run that is here as a copy from a
 * file (that holds the whole route); one whose ends were joined, by hand or by the loop finder's
 * own rules; and one that claims no ground whatever its loops (the user took it out of the
 * count, or its kind of activity is switched off).
 *
 * The loop finder joins the two ends of such a run to each other when they are near enough and
 * a straight line can stand for what is missing, and neither of them to a street it seems to
 * stop short of (see `closeEnds` in core/geo/loops.ts). A run that a line to a street would have
 * closed, had it come whole, is left open and counted; so is one whose two ends are near each
 * other with more missing between them than a line can stand for.
 */
function leftOpen(hiddenEnds: ReadonlySet<string>): number {
  if (!hiddenEnds.size) return 0;
  const { activities, loops, settings } = getState();
  return activities.filter((a) => {
    if (a.cachedAt === undefined || !hiddenEnds.has(a.id) || !isCounted(a, settings)) return false;
    const found = loops.get(a.id);
    return found?.unjoined !== undefined && !found.joins?.length;
  }).length;
}

/**
 * What the Strava section says about runs that came without their start or finish, or null when
 * there is nothing to say. The count is that of the last sync (see `leftOpen`), and the sentence
 * says so: a run closed by hand since is still in it until the next sync.
 */
export function hiddenEndsNote(): string | null {
  const session = loadSession();
  const count = isConnected(session) ? session?.hiddenEnds : undefined;
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 1) return null;
  const came =
    count === 1
      ? '1 run came from Strava without its start or finish and was left open'
      : `${count.toLocaleString()} runs came from Strava without their start or finish and were left open`;
  return `At the last sync, ${came}. If you did go all the way round, press “Close the loop” on the run’s card where it is offered. Or import your Strava export, described below: its files hold the whole route.`;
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
  await signOut(false);
}

/** Disconnect and also forget the Client ID and Secret. */
export async function forgetStrava(): Promise<void> {
  await signOut(true);
}

/** True while this page's own sync holds the progress bar (from the first request to the end). */
let syncRunning = false;

/**
 * Strava was disconnected somewhere else: in another tab of the app while this one was open, or
 * on this device at a time when this page (or the tab that was storing a sync, closed since)
 * could not be reached. What this page holds from the API goes as it went there, and a sync it
 * is in the middle of is thrown away so that it cannot put runs back. Nothing is said: the tab
 * that was told to disconnect has said it.
 *
 * Which runs were deleted is not forgotten here, as it is in the tab that disconnects: that tab
 * has dropped those notes from storage, and this one reads storage again after any change there
 * (see `listenToOtherTabs` in the data layer). Dropping them here as well, at whatever later
 * moment this page gets round to it, could lose a note made since the disconnect.
 */
async function followSignOut(): Promise<void> {
  if (!isSignedOut(loadSession())) return;
  if (syncRunning) abandonJob();
  await removeActivities(cachedStravaIds(), false);
}

async function signOut(forgetKeys: boolean): Promise<void> {
  const session = loadSession();
  if (!session) return;
  // A sync that is still running must not put runs back after they were removed here.
  if (transient.syncing) abandonJob();
  patchSession({
    signedOutAt: Date.now(),
    accessToken: undefined,
    refreshToken: undefined,
    expiresAt: undefined,
    athleteName: undefined,
    scope: undefined,
    lastSyncAt: undefined,
    apiBase: undefined,
    askAgain: undefined,
    autoHold: undefined,
    cleared: undefined,
    hiddenEnds: undefined,
  });
  announced = null;
  savePending(null);
  const ids = cachedStravaIds();
  await removeActivities(ids, false);
  // Connecting again starts from scratch: every run Strava lists comes in, also those of its
  // runs that were deleted here before. (A run deleted as a workout from Apple Health or as a
  // file stays deleted: that was a decision about a run that was here for good.)
  forgetDeletedRuns('strava');
  publish({ ...NO_ERROR, syncing: false });
  // This device has forgotten the sign-in. Whether Strava has too cannot always be told from a
  // page, so say so unless Strava confirmed it. The keys are needed for the asking, which is why
  // they are only dropped afterwards.
  const wasConnected = isConnected(session);
  const confirmed = wasConnected ? await revokeAccess(session) : true;
  if (forgetKeys) {
    saveSession(null);
    publish(NO_ERROR);
  }
  const removed = ids.length
    ? ` ${ids.length.toLocaleString()} synced run${ids.length === 1 ? '' : 's'} removed; imported files are untouched.`
    : '';
  const keys = forgetKeys ? ' Your API keys are gone from this device too.' : '';
  if (!wasConnected) {
    toast(
      forgetKeys ? `Strava keys removed from this device.${removed}` : `Signed out.${removed}`,
      'info',
    );
    return;
  }
  toast(
    confirmed
      ? `Disconnected from Strava.${removed}${keys}`
      : `Disconnected on this device.${removed}${keys} To be certain Strava has forgotten the app too, remove it under strava.com/settings/apps.`,
    'info',
    confirmed ? 5000 : 16_000,
  );
}
