import { compareByStart, hashString, loopCacheKey, mergeDecision, toLite } from '../core/keys';
import type {
  Activity,
  ActivityContribution,
  ActivityLoops,
  ParsedActivity,
  SourceKind,
  Sport,
  Territory,
} from '../core/types';
import { ALL_SPORTS, EMPTY_TERRITORY } from '../core/types';
import { EngineClient } from '../worker/client';
import type {
  ExistingActivity,
  ImportSummary,
  IngestedActivity,
  KeyedTerritoryInput,
  TerritoryInputRef,
  WorkerRequest,
} from '../worker/protocol';
import { MISSING_INPUT, inputSignature } from '../worker/protocol';
import {
  clearAll,
  kvGet,
  kvSet,
  resave,
  loadAll,
  requestPersistence,
  writeActivities,
  writeLoops,
  type TerritoryCache,
} from './db';
import { download } from './download';
import { sanitizeSettings, saveSettings, type Settings } from './settings';
import { getState, setState, toast, type AppState, type Focus, type Panel } from './store';

/**
 * Everything that changes app state goes through this module: the screens call these functions
 * and read the result back from the store.
 */

const engine = new EngineClient();

/** How long data fetched through the Strava API may be kept without being refreshed. */
export const STRAVA_CACHE_MS = 7 * 86_400_000;

/**
 * What the user decided about a run. Kept apart from the run itself so that the decision is still
 * there when a Strava-cached run is dropped and later fetched again.
 */
interface Decision {
  excluded?: true;
  forceClose?: true;
  sport?: Sport;
}

let decisions: Record<string, Decision> = {};
let cancelCurrent: (() => void) | null = null;
let focusSeq = 1;

// ---------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------

function sortActivities(list: Activity[]): Activity[] {
  return list.sort((a, b) => b.startTime - a.startTime || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Does this run claim territory under the current settings? */
export function isCounted(activity: Activity, settings: Settings): boolean {
  return !activity.excluded && settings.countedSports.includes(activity.sport);
}

/** What storage is missing, or still wrongly holds, because a write to it failed. */
const unsaved = { any: false, removed: new Set<string>(), cleared: false };

/**
 * Write to the database, but never let a storage failure take the app down: the session carries on
 * in memory and the user is told that nothing is being saved. `removes` names the runs the write
 * deletes ('all' for everything), so that a failed deletion can be made good later.
 */
async function persist(
  write: () => Promise<void>,
  removes: readonly string[] | 'all' = [],
): Promise<void> {
  try {
    await write();
  } catch (err) {
    console.error('Storage write failed', err);
    unsaved.any = true;
    if (removes === 'all') {
      unsaved.cleared = true;
      unsaved.removed.clear();
    } else {
      for (const id of removes) unsaved.removed.add(id);
    }
    warnStorage(
      err,
      'Your browser refused to save data (storage full or private browsing). Runs added now will be gone when this tab closes.',
    );
    return;
  }
  announceChange();
  if (unsaved.any) void catchUp();
}

let storageWarned = false;

/** Say once that nothing is being saved; a notice stays on screen for as long as that is so. */
function warnStorage(err: unknown, text: string): void {
  setState({ storageError: message(err) });
  if (storageWarned) return;
  storageWarned = true;
  toast(text, 'error', 20_000);
}

let catchingUp = false;

/**
 * After a failed write the database lacks things the page shows, and would go on lacking them even
 * once writes work again (space was freed, say): only what changes from then on would be saved,
 * and the rest would be gone at the next visit without a word. So the first write that succeeds
 * again is followed by saving everything the page holds.
 */
async function catchUp(): Promise<void> {
  if (catchingUp) return;
  catchingUp = true;
  try {
    const s = getState();
    const removed = [...unsaved.removed];
    const cleared = unsaved.cleared;
    await resave(
      { activities: s.activities, loops: [...s.loops.values()], kv: { decisions } },
      removed,
      cleared,
    );
    // Only what this pass covered is settled; a write may have failed while it ran.
    for (const id of removed) unsaved.removed.delete(id);
    if (cleared) unsaved.cleared = false;
    if (!unsaved.removed.size && !unsaved.cleared) {
      unsaved.any = false;
      storageWarned = false;
      setState({ storageError: null });
      toast('Storage is working again. Everything you see here is saved.', 'success');
      announceChange();
    }
  } catch (err) {
    console.error('Storage is still not taking everything', err);
  } finally {
    catchingUp = false;
  }
}

/** Try once more to save everything, at the user's request. True when storage is whole again. */
export async function retrySaving(): Promise<boolean> {
  if (!unsaved.any) {
    // Nothing failed to be written (storage could not be opened at all, say): see whether it can now.
    try {
      const s = getState();
      await resave(
        { activities: s.activities, loops: [...s.loops.values()], kv: { decisions } },
        [],
        false,
      );
      storageWarned = false;
      setState({ storageError: null });
      toast('Storage is working again. Everything you see here is saved.', 'success');
      announceChange();
      return true;
    } catch (err) {
      setState({ storageError: message(err) });
      toast('Still not able to save here. A backup file keeps your runs safe.', 'error');
      return false;
    }
  }
  await catchUp();
  const whole = !unsaved.any;
  if (!whole) toast('Still not able to save here. A backup file keeps your runs safe.', 'error');
  return whole;
}

// ---------------------------------------------------------------------------------------------
// Other tabs
// ---------------------------------------------------------------------------------------------

/**
 * Two tabs of the app share one database but each has its own picture of it in memory. Without a
 * word between them, a tab left open would write runs back that the other has just deleted. So
 * every tab says when it has stored something, and the others read the database again.
 */
let channel: BroadcastChannel | null = null;
let announceTimer: ReturnType<typeof setTimeout> | null = null;
let reloadTimer: ReturnType<typeof setTimeout> | null = null;
let reloadWanted = false;

function announceChange(): void {
  if (!channel || announceTimer) return;
  // An import writes many times a second: one word for the lot.
  announceTimer = setTimeout(() => {
    announceTimer = null;
    try {
      channel?.postMessage({ type: 'changed' });
    } catch {
      // A closed channel: nobody to tell.
    }
  }, 250);
}

function listenToOtherTabs(): void {
  if (channel || typeof BroadcastChannel !== 'function') return;
  channel = new BroadcastChannel('rilling');
  channel.onmessage = () => {
    reloadWanted = true;
    scheduleReload(600);
  };
}

function scheduleReload(delayMs: number): void {
  if (reloadTimer) return;
  reloadTimer = setTimeout(() => {
    reloadTimer = null;
    if (!reloadWanted) return;
    // Not in the middle of this tab's own work: its results would be lost or written twice. And
    // not while this tab holds runs it could not save, which a reload from storage would drop.
    if (isBusy() || refreshing || unsaved.any) {
      scheduleReload(1500);
      return;
    }
    reloadWanted = false;
    void reloadFromStorage();
  }, delayMs);
}

async function reloadFromStorage(): Promise<void> {
  try {
    await loadStored();
  } catch (err) {
    console.error('Could not read what another tab stored', err);
    return;
  }
  await refreshTerritory();
}

function existing(s: AppState = getState()): ExistingActivity[] {
  return s.activities.map((a) => {
    const e: ExistingActivity = toLite(a);
    if (a.cachedAt !== undefined) e.cachedAt = a.cachedAt;
    const loops = s.loops.get(a.id);
    if (loops) e.loopKey = loops.key;
    if (a.excluded) e.excluded = true;
    if (a.forceClose) e.forceClose = true;
    if (a.sportEdited) e.userSport = a.sport;
    return e;
  });
}

function saveDecision(activity: Activity): void {
  const d: Decision = {};
  if (activity.excluded) d.excluded = true;
  if (activity.forceClose) d.forceClose = true;
  if (activity.sportEdited) d.sport = activity.sport;
  const next = { ...decisions };
  if (Object.keys(d).length) next[activity.id] = d;
  else delete next[activity.id];
  decisions = next;
  void persist(() => kvSet('decisions', decisions));
}

function withDecision(activity: Activity): Activity {
  const d = decisions[activity.id];
  if (!d) return activity;
  const next = { ...activity };
  if (d.excluded) next.excluded = true;
  if (d.forceClose) next.forceClose = true;
  if (d.sport) {
    next.sport = d.sport;
    next.sportGuessed = false;
    next.sportEdited = true;
  }
  return next;
}

// ---------------------------------------------------------------------------------------------
// Jobs (one long-running thing at a time, with a progress bar)
// ---------------------------------------------------------------------------------------------

export function isBusy(): boolean {
  return getState().job !== null;
}

export function beginJob(label: string, cancel?: () => void): void {
  cancelCurrent = cancel ?? null;
  setState({ job: { label, done: 0, total: 0, cancellable: !!cancel } });
}

export function updateJob(label: string, done: number, total: number): void {
  const job = getState().job;
  if (job) setState({ job: { ...job, label, done, total } });
}

export function endJob(): void {
  cancelCurrent = null;
  setState({ job: null });
}

export function cancelJob(): void {
  cancelCurrent?.();
}

/**
 * Goes up whenever stored runs are wiped while a job may still be delivering: whatever a job
 * started before that still sends is dropped, and it reports nothing.
 */
let ingestEpoch = 0;

/** Stop the running job, if any, and discard what it has not delivered yet. */
export function abandonJob(): void {
  ingestEpoch++;
  cancelJob();
}

// ---------------------------------------------------------------------------------------------
// Start-up
// ---------------------------------------------------------------------------------------------

export async function init(): Promise<void> {
  try {
    await loadStored();
  } catch (err) {
    console.error('Could not open storage', err);
    setState({ ready: true });
    warnStorage(
      err,
      'Your browser is not letting Rilling store anything (private browsing, or storage is blocked or full). You can look around, but runs added now will be gone when this tab closes.',
    );
    return;
  }
  setState({ ready: true });
  listenToOtherTabs();
  // Not waited for: with many runs and changed loop rules this takes minutes, and the rest of the
  // start-up (the Strava connection, a sign-in on its way back) has no reason to wait behind it.
  void refreshTerritory().then(async () => {
    if (getState().activities.length) setState({ persistent: await requestPersistence() });
  });
}

/** Read everything from the database into the store: at start-up, and after another tab wrote. */
async function loadStored(): Promise<void> {
  const stored = await loadAll();
  decisions = (await kvGet<Record<string, Decision>>('decisions')) ?? {};
  const cache = await kvGet<TerritoryCache>('territory');

  const activities = sortActivities(stored.activities);
  const ids = new Set(activities.map((a) => a.id));
  const loops = new Map<string, ActivityLoops>();
  for (const l of stored.loops) if (ids.has(l.activityId)) loops.set(l.activityId, l);
  const selectedId = getState().selectedId;
  setState({
    activities,
    loops,
    selectedId: selectedId !== null && ids.has(selectedId) ? selectedId : null,
  });

  // Show the stored territory straight away when it still matches what is on disk.
  const signature = signatureOf(territoryInputs());
  if (cache && cache.signature === signature && isTerritory(cache.territory)) {
    territorySignature = signature;
    territoryOrder = Array.isArray(cache.order) ? cache.order : null;
    applyTerritory(cache.territory);
  }
}

/** Resolves once loops and territory are up to date with what is stored (at once if they are). */
export function territorySettled(): Promise<void> {
  return refreshing ?? Promise.resolve();
}

/**
 * Strava's API terms: data fetched through the API may not be kept for more than seven days
 * unless it is refreshed. Anything older goes; the next sync brings it back.
 *
 * Called by the Strava plugin after it has had its chance to refresh the cache (a sync renews
 * every run Strava still lists), so that opening the app after a week away does not empty the map
 * only to fill it again a moment later. Returns how many runs were cleared.
 */
export async function purgeExpiredStrava(): Promise<number> {
  if (isBusy()) return 0;
  const now = Date.now();
  const expired = getState()
    .activities.filter((a) => a.cachedAt !== undefined && now - a.cachedAt > STRAVA_CACHE_MS)
    .map((a) => a.id);
  if (!expired.length) return 0;
  // The user's decisions about these runs are kept for when they come back.
  await removeActivities(expired, false);
  toast(
    `${expired.length.toLocaleString()} run${expired.length === 1 ? '' : 's'} fetched from Strava more than a week ago ${expired.length === 1 ? 'was' : 'were'} cleared (Strava's caching rule). Syncing brings them back.`,
    'info',
    10_000,
  );
  return expired.length;
}

function isTerritory(t: unknown): t is Territory {
  const c = t as Territory | undefined;
  return (
    !!c &&
    Array.isArray(c.polygons) &&
    Array.isArray(c.contributions) &&
    typeof c.areaM2 === 'number'
  );
}

// ---------------------------------------------------------------------------------------------
// Territory
// ---------------------------------------------------------------------------------------------

let territorySignature = signatureOf([]);
/** The inputs the territory on screen was built from, oldest first; null when not known. */
let territoryOrder: string[] | null = [];
/** The engine worker that built (and so remembers) the territory on screen. */
let primedWorker = -1;
let refreshing: Promise<void> | null = null;
let dirty = false;
/** The loop search of the refresh in hand, so a change of rules can stop it. */
let loopsJob: { cancel(): void } | null = null;
/** Which loops the engine worker has been sent and still remembers (see TerritoryInputRef). */
let sentToWorker: { worker: number; signatures: Set<string> } = {
  worker: -1,
  signatures: new Set(),
};

function territoryInputs(s: AppState = getState()): KeyedTerritoryInput[] {
  const params = s.settings.loopParams;
  const out: KeyedTerritoryInput[] = [];
  for (const a of s.activities) {
    if (!isCounted(a, s.settings)) continue;
    const l = s.loops.get(a.id);
    if (!l || !l.polygons.length || l.key !== loopCacheKey(a, params)) continue;
    out.push({ activityId: a.id, startTime: a.startTime, polygons: l.polygons, key: l.key });
  }
  return out.sort(compareByStart);
}

function signatureOf(inputs: readonly KeyedTerritoryInput[]): string {
  const list = inputs.map((i) => `${i.activityId}|${i.key}|${i.startTime}`).join('\n');
  // Two independent hashes: a collision would show a stale territory, so make it implausible.
  return `${inputs.length}:${hashString(list)}:${hashString(`~${list}`)}`;
}

function applyTerritory(territory: Territory): void {
  const contributions = new Map<string, ActivityContribution>();
  for (const c of territory.contributions) contributions.set(c.activityId, c);
  setState({ territory, contributions });
}

/**
 * Bring loops and territory up to date with the current runs and settings. Safe to call at any
 * time and as often as you like: calls made while a refresh is running fold into one more pass.
 */
export function refreshTerritory(): Promise<void> {
  dirty = true;
  if (!refreshing) {
    refreshing = (async () => {
      try {
        while (dirty) {
          dirty = false;
          await refreshOnce();
        }
      } catch (err) {
        console.error('Territory refresh failed', err);
        toast(`Could not update the territory: ${message(err)}`, 'error');
      } finally {
        refreshing = null;
      }
    })();
  }
  return refreshing;
}

async function refreshOnce(): Promise<void> {
  const s = getState();
  const params = s.settings.loopParams;
  const stale = s.activities.filter((a) => s.loops.get(a.id)?.key !== loopCacheKey(a, params));
  if (stale.length) {
    // Only take over the progress bar when nothing else is using it.
    const showJob = stale.length > 12 && !isBusy();
    if (showJob)
      setState({
        job: { label: 'Finding loops', done: 0, total: stale.length, cancellable: false },
      });
    const job = engine.computeLoops(
      { kind: 'computeLoops', activities: stale, params },
      {
        onProgress: (label, done, total) => {
          if (showJob) setState({ job: { label, done, total, cancellable: false } });
        },
        onLoops: applyLoops,
      },
    );
    loopsJob = job;
    try {
      await job.promise;
    } finally {
      loopsJob = null;
      if (showJob) setState({ job: null });
    }
    // The rules changed, or runs came or went, while that was going on. A territory built now
    // would be built from loops that are partly void (after a change of rules: from none at
    // all, which would show as "no territory"). Leave what is on screen and go round again.
    if (dirty) return;
  }

  const inputs = territoryInputs();
  const signature = signatureOf(inputs);
  if (signature === territorySignature) return;
  const order = inputs.map(inputSignature);
  let territory = EMPTY_TERRITORY;
  if (inputs.length) {
    territory = await buildTerritory(inputs, s.settings.loopParams.gapM);
    // Out of date before it arrived: keep what is on screen until the next pass has the real one.
    if (dirty && signatureOf(territoryInputs()) !== signature) return;
  }
  territorySignature = signature;
  territoryOrder = order;
  applyTerritory(territory);
  // Only there to make the next start quick, and by far the largest thing stored: if it does not
  // fit, nothing is lost, so that is no reason to tell the user their runs are not being saved.
  void kvSet('territory', { signature, territory, order } satisfies TerritoryCache).catch((err) =>
    console.error('The territory could not be kept for a quick start', err),
  );
}

/** How long a territory build may take before the progress bar says what is going on. */
const QUIET_BUILD_MS = 500;

async function buildTerritory(inputs: KeyedTerritoryInput[], gapM: number): Promise<Territory> {
  // A worker that has just started knows nothing: hand it the territory on screen, so that when
  // only newer runs were added it can carry on from there instead of replaying every run.
  const worker = engine.ready();
  const current = getState().territory;
  const base =
    worker !== primedWorker &&
    territoryOrder &&
    territoryOrder.length &&
    current.contributions.length
      ? { territory: current, order: territoryOrder }
      : undefined;
  if (sentToWorker.worker !== worker) sentToWorker = { worker, signatures: new Set() };

  // Taking one run out can mean replaying many: say so when it takes long enough to wonder,
  // whatever the cause, but only if nothing else is using the progress bar.
  let shown = false;
  const timer = setTimeout(() => {
    if (isBusy()) return;
    shown = true;
    setState({ job: { label: 'Updating territory', done: 0, total: 0, cancellable: false } });
  }, QUIET_BUILD_MS);
  const run = (refs: TerritoryInputRef[]) =>
    engine.buildTerritory(
      { kind: 'buildTerritory', inputs: refs, gapM, ...(base ? { base } : {}) },
      {
        onProgress: (label, done, total) => {
          if (shown) setState({ job: { label, done, total, cancellable: false } });
        },
      },
    ).promise;
  try {
    let territory: Territory;
    try {
      // Loops the worker already holds are not copied across again.
      territory = await run(
        inputs.map((input) =>
          sentToWorker.signatures.has(inputSignature(input))
            ? { activityId: input.activityId, startTime: input.startTime, key: input.key }
            : input,
        ),
      );
    } catch (err) {
      if (message(err) !== MISSING_INPUT) throw err;
      territory = await run(inputs);
    }
    primedWorker = worker;
    if (engine.ready() === worker) {
      sentToWorker = { worker, signatures: new Set(inputs.map(inputSignature)) };
    }
    return territory;
  } finally {
    clearTimeout(timer);
    if (shown) setState({ job: null });
  }
}

async function applyLoops(items: ActivityLoops[]): Promise<void> {
  const s = getState();
  const params = s.settings.loopParams;
  const byId = new Map(s.activities.map((a) => [a.id, a]));
  const loops = new Map(s.loops);
  const fresh: ActivityLoops[] = [];
  for (const item of items) {
    const activity = byId.get(item.activityId);
    // The run may have been deleted, or the rules changed, while the worker was busy.
    if (!activity || item.key !== loopCacheKey(activity, params)) continue;
    loops.set(item.activityId, item);
    fresh.push(item);
  }
  if (!fresh.length) return;
  setState({ loops });
  await persist(() => writeLoops(fresh));
}

// ---------------------------------------------------------------------------------------------
// Adding runs
// ---------------------------------------------------------------------------------------------

/**
 * The user's choices about `from` (not counted, closed by hand, type corrected), put on a newer
 * copy of the same run.
 */
function withChoicesOf(activity: Activity, from: Activity): Activity {
  const next = { ...activity };
  delete next.excluded;
  delete next.forceClose;
  if (from.excluded) next.excluded = true;
  if (from.forceClose) next.forceClose = true;
  if (from.sportEdited) {
    next.sport = from.sport;
    next.sportGuessed = false;
    next.sportEdited = true;
  }
  return next;
}

async function applyIngested(items: IngestedActivity[]): Promise<void> {
  const s = getState();
  const params = s.settings.loopParams;
  const byId = new Map(s.activities.map((a) => [a.id, a]));
  const loops = new Map(s.loops);
  const put: Activity[] = [];
  const remove: string[] = [];
  const putLoops: ActivityLoops[] = [];
  for (const item of items) {
    let activity = item.activity;
    // The copy of this run the page holds right now. The worker went by a list made when the job
    // started; what the user has decided about the run since then must not be undone by it.
    const held = byId.get(activity.id) ?? byId.get(item.replaces ?? '');
    if (item.replaces !== undefined && item.replaces !== activity.id) {
      byId.delete(item.replaces);
      loops.delete(item.replaces);
      remove.push(item.replaces);
    }
    // A run we have no copy of may still carry an earlier decision (see `Decision`).
    activity = held ? withChoicesOf(activity, held) : withDecision(activity);
    byId.set(activity.id, activity);
    put.push(activity);
    if (item.loops) {
      if (item.loops.key === loopCacheKey(activity, params)) {
        loops.set(activity.id, item.loops);
        putLoops.push(item.loops);
      } else {
        // Worked out for other choices or rules than now hold: the refresh does them again.
        loops.delete(activity.id);
      }
    }
  }
  setState({ activities: sortActivities([...byId.values()]), loops });
  await persist(() => writeActivities(put, remove, putLoops), remove);
}

type IngestRequest = Extract<WorkerRequest, { kind: 'importFiles' | 'ingest' | 'demo' }>;

interface IngestOptions {
  /** Heading for the report, e.g. "Import" or "Strava sync". */
  title: string;
  label: string;
  /** True when the caller already put up the progress bar and will take it down. */
  ownsJob?: boolean;
}

/** Run one ingest job in the worker. Returns null when it failed (the user has been told). */
async function runIngest(
  request: IngestRequest,
  options: IngestOptions,
): Promise<ImportSummary | null> {
  const before = getState().territory.areaM2;
  const hadRuns = getState().activities.length > 0;
  const epoch = ingestEpoch;
  const job = engine.ingest(request, {
    onProgress: updateJob,
    // After "Delete all runs" or a Strava sign-out, what this job still delivers is not wanted.
    onActivities: (items) => (epoch === ingestEpoch ? applyIngested(items) : undefined),
  });
  if (options.ownsJob) {
    const outer = cancelCurrent;
    cancelCurrent = () => {
      outer?.();
      job.cancel();
    };
  } else {
    beginJob(options.label, job.cancel);
  }
  let summary: ImportSummary | null = null;
  try {
    summary = await job.promise;
    // Nothing left that "Cancel" could stop.
    cancelCurrent = null;
    if (getState().job) {
      setState({ job: { label: 'Merging territory', done: 0, total: 0, cancellable: false } });
    }
    await refreshTerritory();
  } catch (err) {
    console.error(`${options.title} failed`, err);
    toast(`${options.title} failed: ${message(err)}`, 'error');
    // Keep whatever arrived before the failure consistent.
    void refreshTerritory();
  } finally {
    if (!options.ownsJob) endJob();
  }
  // Abandoned: the runs it brought were dropped, so there is nothing to report.
  if (!summary || epoch !== ingestEpoch) return null;

  setState({ importReport: { title: options.title, at: Date.now(), summary } });
  const territory = getState().territory;
  const gained = territory.areaM2 - before;
  if (summary.added + summary.replaced > 0) {
    if (gained > 0.5)
      setState({ gain: { areaM2: gained, runs: summary.added + summary.replaced } });
    if (!hadRuns) focus(territory.bbox ? 'territory' : 'everything');
    if (getState().persistent === null)
      void requestPersistence().then((persistent) => setState({ persistent }));
  }
  return summary;
}

/** One line saying what an import did. */
export function summaryText(summary: ImportSummary): string {
  const parts: string[] = [];
  const runs = (n: number) => `${n.toLocaleString()} run${n === 1 ? '' : 's'}`;
  if (summary.added) parts.push(`${runs(summary.added)} added`);
  if (summary.replaced) parts.push(`${summary.replaced.toLocaleString()} updated`);
  if (summary.duplicates) parts.push(`${summary.duplicates.toLocaleString()} already here`);
  if (summary.withoutRoute)
    parts.push(`${summary.withoutRoute.toLocaleString()} without a GPS route`);
  if (summary.skipped.length) {
    parts.push(
      `${summary.skipped.length.toLocaleString()} file${summary.skipped.length === 1 ? '' : 's'} skipped`,
    );
  }
  if (summary.cancelled) parts.push('stopped early');
  return parts.length ? parts.join(' · ') : 'Nothing new found';
}

export async function importFiles(files: readonly File[]): Promise<void> {
  if (!files.length) return;
  if (isBusy()) {
    toast('Still busy with the last job. Try again when the progress bar is gone.');
    return;
  }
  const backups = files.filter((f) => /\.json$/i.test(f.name));
  const rest = files.filter((f) => !/\.json$/i.test(f.name));
  for (const file of backups) await restoreBackup(file);
  if (!rest.length) return;

  const summary = await runIngest(
    {
      kind: 'importFiles',
      files: rest.map((f) => ({ name: f.name, blob: f })),
      existing: existing(),
      params: getState().settings.loopParams,
    },
    { title: 'Import', label: 'Reading files' },
  );
  if (!summary) return;
  const nothing = summary.added + summary.replaced === 0;
  toast(
    summaryText(summary),
    nothing && (summary.skipped.length || summary.withoutRoute) ? 'error' : 'success',
  );
}

/** Used by source plugins (Strava) that fetch activities themselves. */
export function ingestParsed(
  items: ParsedActivity[],
  source: SourceKind,
  options: IngestOptions & { cachedAt?: number },
): Promise<ImportSummary | null> {
  const request: IngestRequest = {
    kind: 'ingest',
    items,
    source,
    existing: existing(),
    params: getState().settings.loopParams,
    ...(options.cachedAt !== undefined ? { cachedAt: options.cachedAt } : {}),
  };
  return runIngest(request, options);
}

export async function loadDemo(): Promise<void> {
  if (isBusy()) return;
  const summary = await runIngest(
    { kind: 'demo', existing: existing(), params: getState().settings.loopParams },
    { title: 'Demo', label: 'Loading demo runs' },
  );
  if (!summary) return;
  focus(getState().territory.bbox ? 'territory' : 'everything');
  toast(
    summary.added
      ? 'Demo runs loaded: a made-up runner in Manhattan. Remove them any time under Add runs.'
      : 'The demo runs are already loaded.',
    'success',
  );
}

export function hasDemo(s: AppState = getState()): boolean {
  return s.activities.some((a) => a.source === 'demo');
}

export async function removeDemo(): Promise<void> {
  await removeActivities(
    getState()
      .activities.filter((a) => a.source === 'demo')
      .map((a) => a.id),
  );
  toast('Demo runs removed.');
}

// ---------------------------------------------------------------------------------------------
// Changing and removing runs
// ---------------------------------------------------------------------------------------------

export async function removeActivities(ids: readonly string[], forget = true): Promise<void> {
  if (!ids.length) return;
  const gone = new Set(ids);
  const s = getState();
  const loops = new Map(s.loops);
  for (const id of gone) loops.delete(id);
  setState({
    activities: s.activities.filter((a) => !gone.has(a.id)),
    loops,
    selectedId: s.selectedId && gone.has(s.selectedId) ? null : s.selectedId,
  });
  if (forget) {
    const next = { ...decisions };
    let changed = false;
    for (const id of gone) {
      if (id in next) {
        delete next[id];
        changed = true;
      }
    }
    if (changed) {
      decisions = next;
      void persist(() => kvSet('decisions', decisions));
    }
  }
  await persist(() => writeActivities([], [...gone]), [...gone]);
  await refreshTerritory();
}

export async function updateActivity(
  id: string,
  patch: { excluded?: boolean; forceClose?: boolean; sport?: Sport },
): Promise<void> {
  const s = getState();
  const current = s.activities.find((a) => a.id === id);
  if (!current) return;
  const next: Activity = { ...current };
  if (patch.excluded !== undefined) {
    if (patch.excluded) next.excluded = true;
    else delete next.excluded;
  }
  if (patch.forceClose !== undefined) {
    if (patch.forceClose) next.forceClose = true;
    else delete next.forceClose;
  }
  if (
    patch.sport !== undefined &&
    patch.sport !== current.sport &&
    ALL_SPORTS.includes(patch.sport)
  ) {
    next.sport = patch.sport;
    next.sportGuessed = false;
    next.sportEdited = true;
  }
  setState({ activities: s.activities.map((a) => (a.id === id ? next : a)) });
  saveDecision(next);
  await persist(() => writeActivities([next]));
  await refreshTerritory();
}

// ---------------------------------------------------------------------------------------------
// Settings and navigation
// ---------------------------------------------------------------------------------------------

export function updateSettings(patch: Partial<Settings>): void {
  const before = getState().settings;
  const settings = sanitizeSettings({ ...before, ...patch });
  setState({ settings });
  saveSettings(settings);
  const loopRulesChanged =
    JSON.stringify(before.loopParams) !== JSON.stringify(settings.loopParams);
  // A search under the old rules is void from here on: stop it rather than let it run out.
  if (loopRulesChanged) loopsJob?.cancel();
  if (loopRulesChanged || before.countedSports.join() !== settings.countedSports.join()) {
    void refreshTerritory();
  }
}

export function openPanel(panel: Panel): void {
  setState((s) => ({ panel: s.panel === panel ? 'none' : panel, selectedId: null }));
}

export function closePanel(): void {
  setState({ panel: 'none' });
}

/**
 * Show one run's card. The map moves to the run unless `move` is false (the user tapped the run on
 * the map, so they are already looking at it).
 */
export function selectRun(id: string | null, move = true): void {
  if (id === null) {
    setState({ selectedId: null });
    return;
  }
  setState({ selectedId: id, panel: 'none', gain: null });
  if (move) focus('run', id);
}

export function focus(target: Focus['target'], id?: string): void {
  setState({ focus: { target, seq: focusSeq++, ...(id !== undefined ? { id } : {}) } });
}

export function dismissGain(): void {
  setState({ gain: null });
}

export function dismissImportReport(): void {
  setState({ importReport: null });
}

// ---------------------------------------------------------------------------------------------
// Backup, export, reset
// ---------------------------------------------------------------------------------------------

/** The format of backup files this version writes, and the newest it can read. */
const BACKUP_VERSION = 1;

interface Backup {
  app: 'rilling';
  version: number;
  exportedAt: string;
  settings: Settings;
  decisions: Record<string, Decision>;
  activities: Activity[];
}

function stamp(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Save everything that is the user's own to a file. Runs fetched through the Strava API are left
 * out on purpose (they may only be cached for a week); a sync restores them.
 */
export async function exportBackup(): Promise<void> {
  const s = getState();
  const activities = s.activities.filter((a) => a.cachedAt === undefined && a.source !== 'demo');
  const backup: Backup = {
    app: 'rilling',
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    settings: s.settings,
    decisions,
    activities,
  };
  const how = await download(
    `rilling-backup-${stamp()}.json`,
    JSON.stringify(backup),
    'application/json',
  );
  if (how === 'cancelled') {
    // Saying "saved" here would be the worst kind of wrong: the next step may be "Delete all".
    toast(
      'No backup was saved: the share sheet was closed before choosing where to put it.',
      'error',
    );
    return;
  }
  const count = `${activities.length.toLocaleString()} run${activities.length === 1 ? '' : 's'}`;
  const left = s.activities.filter((a) => a.cachedAt !== undefined).length;
  toast(
    (how === 'shared'
      ? `Backup with ${count} handed over. With “Save to Files” it is in the folder you chose.`
      : `Backup saved: ${count}.`) +
      (left
        ? ` ${left.toLocaleString()} Strava-synced run${left === 1 ? ' is' : 's are'} not in it; syncing restores those.`
        : ''),
    'success',
    left || how === 'shared' ? 10_000 : undefined,
  );
}

function isBBox(v: unknown): v is Activity['bbox'] {
  return (
    Array.isArray(v) &&
    v.length === 4 &&
    v.every((n) => typeof n === 'number' && Number.isFinite(n))
  );
}

/** Accept a run from a backup file only if every field the app relies on is sound. */
function sanitizeActivity(raw: unknown): Activity | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const source = r.source;
  if (source !== 'file' && source !== 'apple-health' && source !== 'strava') return null;
  if (typeof r.sourceId !== 'string' || !r.sourceId) return null;
  if (!Array.isArray(r.track) || !r.track.length || !r.track.every((t) => typeof t === 'string'))
    return null;
  // Finite is not enough: beyond ±8.64e15 ms no calendar date exists, and one would be shown.
  if (typeof r.startTime !== 'number' || Number.isNaN(new Date(r.startTime).getTime())) return null;
  if (typeof r.distanceM !== 'number' || !Number.isFinite(r.distanceM) || r.distanceM < 0)
    return null;
  if (!isBBox(r.bbox)) return null;
  const sport = ALL_SPORTS.includes(r.sport as Sport) ? (r.sport as Sport) : 'run';
  const activity: Activity = {
    // Runs from a Strava export archive are the user's own files and are stored as 'strava' for
    // good. They come back as what they were; no cache stamp is ever taken from a backup, so
    // nothing restored is mistaken for (or kept as) data fetched through Strava's API.
    id: `${source}:${r.sourceId}`,
    source,
    sourceId: r.sourceId,
    name: typeof r.name === 'string' && r.name.trim() ? r.name.slice(0, 200) : 'Run',
    sport,
    sportGuessed: r.sportGuessed === true,
    startTime: r.startTime,
    distanceM: r.distanceM,
    durationS: typeof r.durationS === 'number' && Number.isFinite(r.durationS) ? r.durationS : null,
    track: r.track as string[],
    trackDetail: r.trackDetail === 'summary' ? 'summary' : 'full',
    pointCount:
      typeof r.pointCount === 'number' && Number.isFinite(r.pointCount) ? r.pointCount : 0,
    bbox: r.bbox,
    importedAt:
      typeof r.importedAt === 'number' && Number.isFinite(r.importedAt) ? r.importedAt : Date.now(),
  };
  if (
    typeof r.externalUrl === 'string' &&
    (source === 'strava'
      ? /^https:\/\/www\.strava\.com\/activities\/\d+$/.test(r.externalUrl)
      : /^https:\/\//.test(r.externalUrl))
  )
    activity.externalUrl = r.externalUrl;
  if (r.excluded === true) activity.excluded = true;
  if (r.forceClose === true) activity.forceClose = true;
  if (r.sportEdited === true) activity.sportEdited = true;
  if (r.startApprox === true) activity.startApprox = true;
  return activity;
}

/** The choices in a backup file, keeping only what a choice can be. */
function sanitizeDecisions(raw: unknown): Record<string, Decision> {
  const out: Record<string, Decision> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || !/^[a-z-]+:./.test(id)) continue;
    const v = value as Record<string, unknown>;
    const d: Decision = {};
    if (v.excluded === true) d.excluded = true;
    if (v.forceClose === true) d.forceClose = true;
    if (ALL_SPORTS.includes(v.sport as Sport)) d.sport = v.sport as Sport;
    if (Object.keys(d).length) out[id] = d;
  }
  return out;
}

export async function restoreBackup(file: File): Promise<void> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await file.text());
  } catch {
    toast(`${file.name} is not a Rilling backup (it is not valid JSON).`, 'error');
    return;
  }
  const b = parsed as Partial<Backup> | null;
  if (!b || b.app !== 'rilling' || !Array.isArray(b.activities)) {
    toast(`${file.name} is not a Rilling backup.`, 'error');
    return;
  }
  if (typeof b.version === 'number' && b.version > BACKUP_VERSION) {
    toast(
      `${file.name} was saved by a newer version of Rilling than this one. Reload the app while online to update it, then restore again.`,
      'error',
      12_000,
    );
    return;
  }
  const known = existing();
  const put: Activity[] = [];
  const remove: string[] = [];
  let duplicates = 0;
  let broken = 0;
  for (const raw of b.activities) {
    const activity = sanitizeActivity(raw);
    if (!activity) {
      broken++;
      continue;
    }
    const lite = toLite(activity);
    const decision = mergeDecision(lite, known);
    if (decision.action === 'skip') {
      duplicates++;
      continue;
    }
    if (decision.action === 'replace') {
      remove.push(decision.existingId);
      const at = known.findIndex((k) => k.id === decision.existingId);
      if (at >= 0) known.splice(at, 1);
    }
    known.push(lite);
    put.push(activity);
  }

  const s = getState();
  const gone = new Set(remove);
  const byId = new Map(s.activities.filter((a) => !gone.has(a.id)).map((a) => [a.id, a]));
  for (const a of put) byId.set(a.id, a);
  const loops = new Map(s.loops);
  for (const id of gone) loops.delete(id);
  const hadRuns = s.activities.length > 0;
  setState({ activities: sortActivities([...byId.values()]), loops });
  await persist(() => writeActivities(put, remove), remove);

  const restored = sanitizeDecisions(b.decisions);
  const fresh = new Set(Object.keys(restored).filter((id) => !(id in decisions)));
  if (fresh.size) {
    decisions = { ...restored, ...decisions };
    void persist(() => kvSet('decisions', decisions));
    // Runs that are already here take the restored choices as well: a Strava sync before the
    // restore must give the same result as one after it.
    const changed: Activity[] = [];
    const next = getState().activities.map((a) => {
      if (!fresh.has(a.id)) return a;
      const chosen = withDecision(a);
      changed.push(chosen);
      return chosen;
    });
    if (changed.length) {
      setState({ activities: next });
      await persist(() => writeActivities(changed));
    }
  }
  // Settings come along only into an empty app; otherwise the current ones stay.
  if (!hadRuns && b.settings) {
    const settings = sanitizeSettings(b.settings);
    setState({ settings });
    saveSettings(settings);
  }
  await refreshTerritory();
  if (!hadRuns && put.length) focus(getState().territory.bbox ? 'territory' : 'everything');
  const bits = [`${put.length.toLocaleString()} run${put.length === 1 ? '' : 's'} restored`];
  if (duplicates) bits.push(`${duplicates.toLocaleString()} already here`);
  if (broken) bits.push(`${broken.toLocaleString()} unreadable`);
  toast(bits.join(' · '), put.length || !broken ? 'success' : 'error');
}

/** The territory and every counted loop as GeoJSON, for use in other map tools. */
export async function exportGeoJSON(): Promise<void> {
  const s = getState();
  const features: unknown[] = [];
  if (s.territory.polygons.length) {
    features.push({
      type: 'Feature',
      properties: {
        kind: 'territory',
        areaM2: Math.round(s.territory.areaM2),
        loops: s.territory.loopCount,
        runs: s.territory.contributions.length,
      },
      geometry: { type: 'MultiPolygon', coordinates: s.territory.polygons },
    });
  }
  let synced = 0;
  for (const a of s.activities) {
    const contribution = s.contributions.get(a.id);
    const loops = s.loops.get(a.id);
    if (!contribution || !loops || !loops.polygons.length) continue;
    // Like the backup: what came through Strava's API is a seven-day cache, not for keeping.
    if (a.cachedAt !== undefined) {
      synced++;
      continue;
    }
    features.push({
      type: 'Feature',
      properties: {
        kind: 'loops',
        name: a.name,
        date: new Date(a.startTime).toISOString(),
        sport: a.sport,
        areaM2: Math.round(loops.areaM2),
        gainedM2: Math.round(contribution.gainedM2),
      },
      geometry: { type: 'MultiPolygon', coordinates: loops.polygons },
    });
  }
  const how = await download(
    `rilling-territory-${stamp()}.geojson`,
    JSON.stringify({ type: 'FeatureCollection', features }),
    'application/geo+json',
  );
  if (how === 'cancelled') return;
  if (synced) {
    toast(
      `The file lists your territory and the runs imported from files. ${synced.toLocaleString()} run${synced === 1 ? '' : 's'} synced from Strava ${synced === 1 ? 'is' : 'are'} not listed one by one (Strava's caching rule).`,
      'info',
      10_000,
    );
  }
}

/** Delete every run and everything derived from it. Settings stay. */
export async function deleteEverything(): Promise<void> {
  // An import or sync that is still running must not put runs back after this.
  abandonJob();
  loopsJob?.cancel();
  // While Strava stays connected its runs come back at the next sync. What was decided about
  // them (not counted, closed by hand, type corrected) must still hold then.
  const s = getState();
  const returning = new Set(
    s.strava.connected ? s.activities.filter((a) => a.cachedAt !== undefined).map((a) => a.id) : [],
  );
  decisions = Object.fromEntries(Object.entries(decisions).filter(([id]) => returning.has(id)));
  setState({
    activities: [],
    loops: new Map(),
    selectedId: null,
    gain: null,
    importReport: null,
  });
  await persist(() => clearAll(), 'all');
  if (Object.keys(decisions).length) await persist(() => kvSet('decisions', decisions));
  await refreshTerritory();
  toast('All runs deleted from this device.');
}

export interface StorageUse {
  usedBytes: number | null;
  quotaBytes: number | null;
}

export async function storageUse(): Promise<StorageUse> {
  try {
    const estimate = await navigator.storage?.estimate?.();
    return { usedBytes: estimate?.usage ?? null, quotaBytes: estimate?.quota ?? null };
  } catch {
    return { usedBytes: null, quotaBytes: null };
  }
}
