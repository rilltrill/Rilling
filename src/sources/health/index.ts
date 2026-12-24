import { App } from '@capacitor/app';
import {
  beginJob,
  beginTally,
  endJob,
  forgetDeletedRuns,
  ingestParsed,
  isBusy,
  reportIngest,
  summaryText,
  territorySettled,
  updateJob,
} from '../../data/actions';
import { isNative } from '../../data/platform';
import { getState, setState, subscribe, toast, type HealthStatus } from '../../data/store';
import type { ParsedActivity } from '../../core/types';
import { checkWorkout, convertWorkout, isRouteSport, workoutSport } from './convert';
import { Health } from './plugin';

/**
 * The Apple Health plugin of the iPhone app. It reads the workouts Health holds, with their GPS
 * routes, and hands them to the engine like any imported file: they are the user's own
 * recordings and stay for good.
 *
 * Health is read through a bookmark: each read asks only for what was saved since the last one,
 * so opening the app after a run picks up that run and nothing else. The first read walks the
 * whole history, a page at a time, and can be stopped and picked up again where it was.
 *
 * None of this exists on the web (a website cannot read Apple Health); there, the export file
 * from the Health app is the way in.
 */

const KEY = 'rilling.health.v1';

/** Workouts per page. Each page is taken in, and its bookmark stored, before the next is asked for. */
const PAGE = 40;

/**
 * Coming back to the app reads Health again when the last read is at least this old. Asking
 * Health for what is new costs next to nothing; this only keeps two signals that arrive
 * together (the app "resumes" and its page becomes "visible") from asking twice.
 */
const AUTO_CHECK_AFTER_MS = 15_000;
/** After a read that failed, the app does not try by itself again for this long. */
const HOLD_AFTER_FAILURE_MS = 5 * 60_000;

interface Stored {
  connected: boolean;
  /** Health's bookmark: everything saved before it has been read. */
  anchor?: string;
  lastCheckAt?: number;
  /**
   * Workouts Health has shown so far, of every kind; how many came with a route; and how many
   * were outdoor runs, walks, hikes or rides, which should have one.
   */
  seen: number;
  withRoute: number;
  outdoor: number;
}

const NOTHING: Stored = { connected: false, seen: 0, withRoute: 0, outdoor: 0 };

function load(): Stored {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    if (!raw || typeof raw !== 'object') return { ...NOTHING };
    const r = raw as Record<string, unknown>;
    const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
    const stored: Stored = {
      connected: r.connected === true,
      seen: count(r.seen),
      withRoute: count(r.withRoute),
      outdoor: count(r.outdoor),
    };
    if (typeof r.anchor === 'string' && r.anchor) stored.anchor = r.anchor;
    if (count(r.lastCheckAt)) stored.lastCheckAt = count(r.lastCheckAt);
    return stored;
  } catch {
    return { ...NOTHING };
  }
}

function save(stored: Stored): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(stored));
  } catch (err) {
    // The read itself worked; the next one starts from an older bookmark and finds the same
    // workouts "already here".
    console.error('Could not store the Apple Health bookmark', err);
  }
}

let available = false;
let checking = false;
let error: string | null = null;
/** No automatic read before this moment (set after a failure). */
let holdUntil = 0;

function publish(): void {
  const stored = load();
  const health: HealthStatus = {
    available,
    connected: available && stored.connected,
    checking,
    lastCheckAt: stored.lastCheckAt ?? null,
    seen: stored.seen,
    withRoute: stored.withRoute,
    outdoor: stored.outdoor,
    error,
  };
  setState({ health });
}

/** What went wrong, in words for the card. The native side sends a short code with each failure. */
function explain(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === 'not-allowed')
    return 'Rilling is not allowed to read Apple Health. Allow it in the Settings app under Health → Data Access & Devices → Rilling.';
  if (code === 'locked')
    return 'Apple Health cannot be read while the iPhone is locked. Open Rilling again once it is unlocked.';
  if (code === 'unavailable') return 'Apple Health is not available on this device.';
  if (code === 'bad-anchor')
    return 'Rilling lost its place in Apple Health. “Read everything again” below starts over; runs already here are recognised.';
  const text = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  return text ? `Apple Health could not be read: ${text}` : 'Apple Health could not be read.';
}

// ---------------------------------------------------------------------------------------------
// Start-up and automatic reads
// ---------------------------------------------------------------------------------------------

export async function initHealth(): Promise<void> {
  if (!isNative()) return;
  try {
    available = (await Health.available()).available === true;
  } catch (err) {
    // An Android build, or a shell built without the plugin: there is no Health to offer.
    console.info('Apple Health is not offered here', err);
    available = false;
  }
  publish();
  // One line for whoever reads the app's log (the build check looks for it).
  console.info(`[rilling] app shell running; Apple Health available: ${available}`);
  if (!available) return;

  // The app is hardly ever started afresh, only brought back to the front: that is when a run
  // that has just been recorded is waiting in Health.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void autoCheck();
  });
  try {
    await App.addListener('resume', () => void autoCheck());
  } catch (err) {
    console.info('No resume events', err);
  }
  await territorySettled();
  // A fresh start always looks, however recent the last read.
  await autoCheck(true);
}

let waitingForIdle = false;

/**
 * Read Health when connected and the last read is a little while ago (or `now`: whenever it
 * was). Says nothing unless it finds something.
 */
async function autoCheck(now = false): Promise<void> {
  const stored = load();
  if (!available || !stored.connected || checking) return;
  const time = Date.now();
  if (time < holdUntil) return;
  const last = stored.lastCheckAt ?? 0;
  // A time in the future means the clock was set back since: it says nothing.
  if (!now && last <= time && time - last < AUTO_CHECK_AFTER_MS) return;
  if (isBusy()) {
    // Something else is running (an import, a Strava sync): read Health once it is done.
    whenIdle();
    return;
  }
  await checkHealth({ quiet: true });
}

/** Look again, whenever the last read was, as soon as no job is running. */
function whenIdle(): void {
  if (waitingForIdle) return;
  waitingForIdle = true;
  const stop = subscribe(() => {
    if (getState().job !== null) return;
    stop();
    waitingForIdle = false;
    void autoCheck(true);
  });
}

// ---------------------------------------------------------------------------------------------
// Connecting, reading, disconnecting
// ---------------------------------------------------------------------------------------------

/** The Connect button: ask iOS for permission, then read the whole history. */
export async function connectHealth(): Promise<void> {
  if (!available || checking) return;
  try {
    await Health.requestAccess();
  } catch (err) {
    error = explain(err);
    publish();
    toast(error, 'error', 12_000);
    return;
  }
  save({ ...load(), connected: true });
  error = null;
  publish();
  await checkHealth();
}

/**
 * Stop reading Health by itself. The runs already read are the user's own and stay; what iOS
 * allows Rilling to read is changed in the Settings app, not here.
 */
export function disconnectHealth(): void {
  save({ ...load(), connected: false });
  error = null;
  publish();
}

/**
 * Start again from the beginning of the Health history. Runs already here are recognised, and
 * runs deleted here come back: this is the way to undo a deletion.
 */
export async function rereadHealth(): Promise<void> {
  if (!available || checking) return;
  if (isBusy()) {
    toast('Still busy with the last job. Try again when the progress bar is gone.');
    return;
  }
  const stored = load();
  save({ ...NOTHING, connected: stored.connected });
  forgetDeletedRuns();
  publish();
  await checkHealth();
}

/** Read what Health has saved since the last read. `quiet`: started by the app, not by a button. */
export async function checkHealth(options: { quiet?: boolean } = {}): Promise<void> {
  const quiet = options.quiet === true;
  let stored = load();
  if (!available || !stored.connected) return;
  if (checking || isBusy()) {
    if (!quiet) toast('Still busy with the last job. Try again when the progress bar is gone.');
    return;
  }

  let stopped = false;
  const stop = () => {
    stopped = true;
  };
  const label = (count: number) =>
    count
      ? `Reading Apple Health · ${count.toLocaleString()} workout${count === 1 ? '' : 's'}`
      : 'Reading Apple Health';
  /** Workouts looked at in this read, for the progress line. */
  let looked = 0;
  /**
   * The progress bar, which also keeps other jobs from starting. A read the app started by
   * itself only puts it up once Health turns out to have something: most times it has not, and
   * a bar that flashes up each time the app is opened would be noise.
   */
  let barUp = false;
  /** Another job took the bar while this read was still asking: it steps back and looks later. */
  let outrun = false;
  const raiseBar = (): boolean => {
    if (!barUp && isBusy()) {
      outrun = true;
      return false;
    }
    barUp = true;
    // Also puts Cancel back after an ingest, which takes it away when it finishes.
    beginJob(label(looked), stop);
    return true;
  };

  checking = true;
  error = null;
  publish();
  if (!quiet) raiseBar();
  const tally = beginTally();
  let failed = false;

  try {
    // Shows nothing once permission has been asked for; needed before any query all the same.
    await Health.requestAccess();
    for (;;) {
      const page = await Health.changes({
        ...(stored.anchor ? { anchor: stored.anchor } : {}),
        limit: PAGE,
      });
      const listed: unknown[] = Array.isArray(page?.workouts) ? page.workouts : [];
      if (listed.length && !raiseBar()) break;
      const items: ParsedActivity[] = [];
      let seen = 0;
      let withRoute = 0;
      let outdoor = 0;
      for (const raw of listed) {
        if (stopped) break;
        const workout = checkWorkout(raw);
        seen++;
        looked++;
        updateJob(label(looked), 0, 0);
        if (!workout) continue;
        const sport = workoutSport(workout);
        if (isRouteSport(sport)) outdoor++;
        // An indoor session has no route to ask for.
        const route = workout.indoor ? null : await Health.route({ id: workout.id });
        const parsed = convertWorkout(workout, route);
        if (parsed.segments.length) withRoute++;
        // A swim or a gym session without a route is not worth a word; a run without one is.
        else if (!isRouteSport(sport)) continue;
        items.push(parsed);
      }
      // A page that was not finished is read again next time: its bookmark is not kept.
      if (stopped) break;

      if (items.length) {
        const summary = await ingestParsed(items, 'apple-health', {
          title: 'Apple Health',
          label: 'Finding loops',
          ownsJob: true,
          keepDeleted: true,
          tally,
        });
        if (!summary) {
          // The user has been told why, or threw the job away with "Delete all runs".
          failed = true;
          break;
        }
        if (summary.cancelled) {
          stopped = true;
          break;
        }
      }
      stored = {
        ...load(),
        seen: stored.seen + seen,
        withRoute: stored.withRoute + withRoute,
        outdoor: stored.outdoor + outdoor,
        ...(typeof page?.anchor === 'string' && page.anchor ? { anchor: page.anchor } : {}),
      };
      save(stored);
      publish();
      if (page?.more !== true) break;
    }
  } catch (err) {
    failed = true;
    console.error('Reading Apple Health failed', err);
    error = explain(err);
    if (!quiet) toast(error, 'error', 12_000);
  } finally {
    if (barUp) endJob();
    checking = false;
  }

  if (outrun) {
    // Nothing was taken in and no bookmark moved: the same read starts again after that job.
    publish();
    whenIdle();
    return;
  }
  if (failed) holdUntil = Date.now() + HOLD_AFTER_FAILURE_MS;
  else if (!stopped) save({ ...load(), lastCheckAt: Date.now() });
  publish();

  const { summary } = tally;
  if (stopped) summary.cancelled = true;
  const took = summary.added + summary.replaced;
  const anything = took + summary.duplicates + (summary.deleted ?? 0) + summary.withoutRoute > 0;
  // A quiet read that found nothing leaves the report of the last import where it is.
  if (anything) reportIngest('Apple Health', tally);
  if (failed) return;
  if (took) toast(`Apple Health: ${summaryText(summary)}`, 'success');
  else if (stopped) toast('Stopped. Rilling carries on from here next time.');
  else if (!quiet) {
    toast(
      load().seen
        ? 'Apple Health: nothing new.'
        : 'Apple Health showed Rilling no workouts. See the note under Add runs.',
    );
  }
}
