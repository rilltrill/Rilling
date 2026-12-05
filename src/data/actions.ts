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
  WorkerRequest,
} from '../worker/protocol';
import { inputSignature } from '../worker/protocol';
import {
  clearAll,
  kvGet,
  kvSet,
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

/**
 * Write to the database, but never let a storage failure take the app down: the session carries on
 * in memory and the user is told once that nothing is being saved.
 */
async function persist(write: () => Promise<void>): Promise<void> {
  try {
    await write();
  } catch (err) {
    console.error('Storage write failed', err);
    if (!getState().storageError) {
      setState({ storageError: message(err) });
      toast(
        'Your browser refused to save data (storage full or private browsing). Runs added now will be gone when this tab closes.',
        'error',
        15_000,
      );
    }
  }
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

// ---------------------------------------------------------------------------------------------
// Start-up
// ---------------------------------------------------------------------------------------------

export async function init(): Promise<void> {
  let stored: Awaited<ReturnType<typeof loadAll>>;
  let cache: TerritoryCache | undefined;
  try {
    stored = await loadAll();
    decisions = (await kvGet<Record<string, Decision>>('decisions')) ?? {};
    cache = await kvGet<TerritoryCache>('territory');
  } catch (err) {
    console.error('Could not open storage', err);
    setState({ ready: true, storageError: message(err) });
    return;
  }

  const activities = sortActivities(stored.activities);
  const ids = new Set(activities.map((a) => a.id));
  const loops = new Map<string, ActivityLoops>();
  for (const l of stored.loops) if (ids.has(l.activityId)) loops.set(l.activityId, l);
  setState({ activities, loops });

  // Show the stored territory straight away when it still matches what is on disk.
  const signature = signatureOf(territoryInputs());
  if (cache && cache.signature === signature && isTerritory(cache.territory)) {
    territorySignature = signature;
    territoryOrder = Array.isArray(cache.order) ? cache.order : null;
    applyTerritory(cache.territory);
  }
  setState({ ready: true });
  await refreshTerritory();
  if (activities.length) setState({ persistent: await requestPersistence() });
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
    try {
      await engine.computeLoops(
        { kind: 'computeLoops', activities: stale, params },
        {
          onProgress: (label, done, total) => {
            if (showJob) setState({ job: { label, done, total, cancellable: false } });
          },
          onLoops: applyLoops,
        },
      ).promise;
    } finally {
      if (showJob) setState({ job: null });
    }
  }

  const inputs = territoryInputs();
  const signature = signatureOf(inputs);
  if (signature === territorySignature) return;
  const order = inputs.map(inputSignature);
  let territory = EMPTY_TERRITORY;
  if (inputs.length) {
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
    const showJob = inputs.length - (territoryOrder?.length ?? 0) > 150 && !isBusy();
    if (showJob)
      setState({ job: { label: 'Merging territory', done: 0, total: 0, cancellable: false } });
    try {
      territory = await engine.buildTerritory(
        {
          kind: 'buildTerritory',
          inputs,
          gapM: s.settings.loopParams.gapM,
          ...(base ? { base } : {}),
        },
        {
          onProgress: (label, done, total) => {
            if (showJob) setState({ job: { label, done, total, cancellable: false } });
          },
        },
      ).promise;
    } finally {
      if (showJob) setState({ job: null });
    }
    primedWorker = worker;
  }
  territorySignature = signature;
  territoryOrder = order;
  applyTerritory(territory);
  void persist(() => kvSet('territory', { signature, territory, order } satisfies TerritoryCache));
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

async function applyIngested(items: IngestedActivity[]): Promise<void> {
  const s = getState();
  const byId = new Map(s.activities.map((a) => [a.id, a]));
  const loops = new Map(s.loops);
  const put: Activity[] = [];
  const remove: string[] = [];
  const putLoops: ActivityLoops[] = [];
  for (const item of items) {
    let activity = item.activity;
    if (item.replaces !== undefined && item.replaces !== activity.id) {
      byId.delete(item.replaces);
      loops.delete(item.replaces);
      remove.push(item.replaces);
    }
    // A run we have no copy of may still carry an earlier decision (see `Decision`).
    if (item.replaces === undefined) activity = withDecision(activity);
    byId.set(activity.id, activity);
    put.push(activity);
    if (item.loops) {
      loops.set(activity.id, item.loops);
      putLoops.push(item.loops);
    }
  }
  setState({ activities: sortActivities([...byId.values()]), loops });
  await persist(() => writeActivities(put, remove, putLoops));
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
  const job = engine.ingest(request, {
    onProgress: updateJob,
    onActivities: applyIngested,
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
    updateJob('Merging territory', 0, 0);
    await refreshTerritory();
  } catch (err) {
    console.error(`${options.title} failed`, err);
    toast(`${options.title} failed: ${message(err)}`, 'error');
    // Keep whatever arrived before the failure consistent.
    void refreshTerritory();
  } finally {
    if (!options.ownsJob) endJob();
  }
  if (!summary) return null;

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
  await persist(() => writeActivities([], [...gone]));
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
  const rulesChanged =
    JSON.stringify(before.loopParams) !== JSON.stringify(settings.loopParams) ||
    before.countedSports.join() !== settings.countedSports.join();
  if (rulesChanged) void refreshTerritory();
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

interface Backup {
  app: 'rilling';
  version: 1;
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
export function exportBackup(): void {
  const s = getState();
  const activities = s.activities.filter((a) => a.cachedAt === undefined && a.source !== 'demo');
  const backup: Backup = {
    app: 'rilling',
    version: 1,
    exportedAt: new Date().toISOString(),
    settings: s.settings,
    decisions,
    activities,
  };
  download(`rilling-backup-${stamp()}.json`, JSON.stringify(backup), 'application/json');
  const left = s.activities.filter((a) => a.cachedAt !== undefined).length;
  toast(
    `Backup saved: ${activities.length.toLocaleString()} run${activities.length === 1 ? '' : 's'}.` +
      (left
        ? ` ${left.toLocaleString()} Strava-synced run${left === 1 ? ' is' : 's are'} not in it; syncing restores those.`
        : ''),
    'success',
    left ? 10_000 : undefined,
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
    // A Strava-sourced run in a backup can only be a hand-edited file; store it as a plain file.
    id: `${source === 'strava' ? 'file' : source}:${r.sourceId}`,
    source: source === 'strava' ? 'file' : source,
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
  if (typeof r.externalUrl === 'string' && /^https:\/\//.test(r.externalUrl))
    activity.externalUrl = r.externalUrl;
  if (r.excluded === true) activity.excluded = true;
  if (r.forceClose === true) activity.forceClose = true;
  if (r.sportEdited === true) activity.sportEdited = true;
  if (r.startApprox === true) activity.startApprox = true;
  return activity;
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
  await persist(() => writeActivities(put, remove));

  if (b.decisions && typeof b.decisions === 'object') {
    decisions = { ...(b.decisions as Record<string, Decision>), ...decisions };
    void persist(() => kvSet('decisions', decisions));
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
export function exportGeoJSON(): void {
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
  download(
    `rilling-territory-${stamp()}.geojson`,
    JSON.stringify({ type: 'FeatureCollection', features }),
    'application/geo+json',
  );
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
  if (isBusy()) cancelJob();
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
  await persist(() => clearAll());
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
