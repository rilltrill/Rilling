import { App } from '@capacitor/app';
import {
  beginJob,
  beginTally,
  endJob,
  ingestParsed,
  isBusy,
  onDeleteEverything,
  refreshTerritory,
  reportIngest,
  summaryText,
  territorySettled,
  updateJob,
} from '../../data/actions';
import { isNative } from '../../data/platform';
import { getState, setState, subscribe, toast, type HealthStatus } from '../../data/store';
import type { ParsedActivity } from '../../core/types';
import { checkWorkout, convertWorkout, isRouteSport, workoutSport } from './convert';
import { Health, type HealthRoute, type HealthWorkout } from './plugin';

/**
 * The Apple Health plugin of the iPhone app. It reads the workouts Health holds, with their GPS
 * routes, and hands them to the engine like any imported file: they are the user's own
 * recordings and stay for good.
 *
 * Health is read through a bookmark: each read asks only for what was saved since the last one,
 * so opening the app after a run picks up that run and nothing else. The first read walks the
 * whole history, a page at a time, and can be stopped and picked up again where it was.
 *
 * A workout can be in Health before its route is (the watch hands them over one after the
 * other). The bookmark only watches workouts, so such a workout is put on a short waiting list
 * and asked for its route again at every read, for a few days.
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
/**
 * An outdoor workout that came without a route is asked for it again until it ended this long
 * ago. Routes mostly follow their workout within moments; this is generous on purpose, and costs
 * one small question per waiting workout at each read.
 */
const WAIT_FOR_ROUTE_MS = 3 * 24 * 3600_000;
/** No more than this many workouts wait for a route (the oldest give way). */
const MAX_WAITING = 60;
/**
 * A route Health could not hand over (as opposed to one that is not there) is asked for at this
 * many reads, however old its workout, before the workout is taken as one without a route.
 */
const UNREADABLE_TRIES = 5;

/** A workout whose route is asked for again at the next reads. */
interface Waiting extends HealthWorkout {
  /** At how many reads Health could not hand its route over. */
  tries?: number;
}

/** How far Health has been read. */
interface Place {
  /** Health's bookmark: everything saved before it has been read. */
  anchor?: string;
  /**
   * Workouts Health has shown so far, of every kind; how many came with a route; and how many
   * were outdoor runs, walks, hikes or rides, which should have one.
   */
  seen: number;
  withRoute: number;
  outdoor: number;
  /** Outdoor workouts whose route was not in Health yet, or could not be read. */
  waiting: Waiting[];
}

interface Stored extends Place {
  connected: boolean;
  lastCheckAt?: number;
  /**
   * Set by "Read everything again" until that read has come through: runs deleted here that
   * Health delivers are taken in again.
   */
  reread?: true;
}

const NOTHING: Stored = { connected: false, seen: 0, withRoute: 0, outdoor: 0, waiting: [] };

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
      waiting: (Array.isArray(r.waiting) ? r.waiting : [])
        .map((raw: unknown): Waiting | null => {
          const workout = checkWorkout(raw);
          const tries = count((raw as { tries?: unknown } | null)?.tries);
          return workout && tries ? { ...workout, tries } : workout;
        })
        .filter((w): w is Waiting => w !== null)
        .slice(-MAX_WAITING),
    };
    if (typeof r.anchor === 'string' && r.anchor) stored.anchor = r.anchor;
    if (count(r.lastCheckAt)) stored.lastCheckAt = count(r.lastCheckAt);
    if (r.reread === true) stored.reread = true;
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

/**
 * The place reached while the app could not save runs (storage shut or full): kept for this
 * session only. Runs read then live in memory; a bookmark stored past them would lose them for
 * good if the app closed before storage came back, because Health is never asked for them again.
 */
let unstored: Place | null = null;

/** True when runs taken in now are being saved. */
function savingWorks(): boolean {
  return getState().storageError === null;
}

/** Everything known: what is stored, with this session's unstored place laid over it. */
function current(): Stored {
  return { ...load(), ...(unstored ?? {}) };
}

/** Change what is not part of the place: connected, and when Health was last read through. */
function note(
  fields: Partial<Pick<Stored, 'connected' | 'lastCheckAt'>>,
  rereadDone = false,
): void {
  const next = { ...load(), ...fields };
  if (rereadDone) delete next.reread;
  save(next);
}

/** Move the place on: stored when the runs behind it are, otherwise kept for this session. */
function advance(place: Place): void {
  if (savingWorks()) {
    unstored = null;
    const next: Stored = { ...load(), ...place };
    if (place.anchor === undefined) delete next.anchor;
    save(next);
  } else {
    unstored = place;
  }
}

let available = false;
let checking = false;
let error: string | null = null;
/** No automatic read before this moment (set after a failure). */
let holdUntil = 0;
/** Goes up when "Delete all runs" empties the app: a read under way stops and keeps nothing. */
let wipes = 0;

function publish(): void {
  const stored = current();
  const health: HealthStatus = {
    available,
    connected: available && stored.connected,
    checking,
    lastCheckAt: stored.lastCheckAt ?? null,
    seen: stored.seen,
    withRoute: stored.withRoute,
    outdoor: stored.outdoor,
    waiting: stored.waiting.length,
    error,
  };
  setState({ health });
}

/**
 * While a read with its progress bar is running the screen stays on: Health is shut while the
 * iPhone is locked, and a first read of a long history outlasts Auto-Lock.
 */
function keepAwake(on: boolean): void {
  try {
    // A shell built before this existed has no such method: the read works without it.
    void Promise.resolve(Health.keepAwake({ on })).catch(() => undefined);
  } catch {
    /* as above */
  }
}

/** The failures that end a read: asking again within the same read would fail the same way. */
function endsTheRead(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 'locked' || code === 'not-allowed' || code === 'unavailable';
}

/**
 * The route of one workout. A route Health cannot hand over just now comes back as `unreadable`
 * instead of failing the whole read: one bad entry must not stand in the way of every workout
 * behind it.
 */
async function routeOf(workout: HealthWorkout): Promise<HealthRoute> {
  try {
    return await Health.route({ id: workout.id });
  } catch (err) {
    if (endsTheRead(err)) throw err;
    console.warn('The route of a workout could not be read', err);
    return { segments: [], unreadable: true };
  }
}

/** True for a workout that ended a short while ago: its route may still be on its way. */
function isRecent(workout: HealthWorkout, now: number): boolean {
  return workout.end <= now + 24 * 3600_000 && now - workout.end < WAIT_FOR_ROUTE_MS;
}

/**
 * For an outdoor workout that came without a route: the entry to keep on the waiting list, or
 * null when there is nothing to wait for and it is taken as a workout without a route.
 */
function stillWaiting(workout: Waiting, route: HealthRoute | null, now: number): Waiting | null {
  if (route?.unreadable) {
    const tries = (workout.tries ?? 0) + 1;
    return tries < UNREADABLE_TRIES || isRecent(workout, now) ? { ...workout, tries } : null;
  }
  return isRecent(workout, now) ? workout : null;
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

  // "Delete all runs" starts Health over as well: the next read brings the history back, as a
  // connected Strava does at its next sync. Without this the bookmark would stand at the end
  // of a history the app no longer has.
  onDeleteEverything(() => {
    wipes++;
    unstored = null;
    save({ ...NOTHING, connected: load().connected });
    error = null;
    publish();
  });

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
  const stored = current();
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
  note({ connected: true });
  error = null;
  publish();
  await checkHealth();
}

/**
 * Stop reading Health by itself. The runs already read are the user's own and stay; what iOS
 * allows Rilling to read is changed in the Health app, not here.
 */
export function disconnectHealth(): void {
  note({ connected: false });
  error = null;
  publish();
}

/**
 * Start again from the beginning of the Health history. Runs already here are recognised, and
 * runs deleted here that Health still has come back: this is the way to undo a deletion.
 */
export async function rereadHealth(): Promise<void> {
  if (!available || checking) return;
  if (isBusy()) {
    toast('Still busy with the last job. Try again when the progress bar is gone.');
    return;
  }
  unstored = null;
  save({ ...NOTHING, connected: load().connected, reread: true });
  publish();
  await checkHealth();
}

/** Read what Health has saved since the last read. `quiet`: started by the app, not by a button. */
export async function checkHealth(options: { quiet?: boolean } = {}): Promise<void> {
  const quiet = options.quiet === true;
  // Saving works again: go by what was stored. Whatever was read meanwhile is recognised as
  // already here when it is read again.
  if (unstored && savingWorks()) unstored = null;
  const start = current();
  if (!available || !start.connected) return;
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
    if (!barUp) keepAwake(true);
    barUp = true;
    // Also puts Cancel back after an ingest, which takes it away when it finishes.
    beginJob(label(looked), stop);
    return true;
  };

  const wipe = wipes;
  /** "Delete all runs" was pressed during this read: it ends, and nothing more is kept. */
  const wiped = () => wipes !== wipe;
  /** Runs deleted here count as still here, except when everything is being read again. */
  const keepDeleted = start.reread !== true;

  checking = true;
  error = null;
  publish();
  if (!quiet) raiseBar();
  const tally = beginTally();
  let failed = false;
  let failure: unknown = null;
  /** True once a part was handed to the engine: the territory is worked out once, at the end. */
  let tookIn = false;
  /** True when Health had no more to give: everything up to now has been read. */
  let through = false;

  /** Hand runs to the engine. False when the read has to end here. */
  const takeIn = async (items: ParsedActivity[]): Promise<boolean> => {
    if (!items.length) return true;
    tookIn = true;
    const summary = await ingestParsed(items, 'apple-health', {
      title: 'Apple Health',
      label: 'Finding loops',
      ownsJob: true,
      keepDeleted,
      deferTerritory: true,
      tally,
    });
    if (!summary) {
      // The user has been told why, or threw the job away with "Delete all runs".
      failed = true;
      return false;
    }
    if (summary.cancelled) {
      stopped = true;
      return false;
    }
    return true;
  };

  try {
    // Shows nothing once permission has been asked for; needed before any query all the same.
    await Health.requestAccess();
    let place: Place = {
      seen: start.seen,
      withRoute: start.withRoute,
      outdoor: start.outdoor,
      waiting: start.waiting,
      ...(start.anchor ? { anchor: start.anchor } : {}),
    };

    // First the workouts that were waiting for their route.
    if (place.waiting.length) {
      const now = Date.now();
      const still: Waiting[] = [];
      const late: ParsedActivity[] = [];
      let arrived = 0;
      for (const workout of place.waiting) {
        const route = await routeOf(workout);
        // Deleted in Health since.
        if (route.missing) continue;
        const parsed = convertWorkout(workout, route);
        const wait = parsed.segments.length ? null : stillWaiting(workout, route, now);
        if (wait) still.push(wait);
        else {
          // Its route has arrived; or it is given up, and reported as a workout without one.
          if (parsed.segments.length) arrived++;
          late.push(parsed);
        }
      }
      const taken = !late.length || (!stopped && !wiped() && raiseBar() && (await takeIn(late)));
      if (taken && !wiped()) {
        place = { ...place, waiting: still, withRoute: place.withRoute + arrived };
        advance(place);
        publish();
      }
    }

    // Then what Health has saved since the bookmark, a page at a time. The bookmark is always
    // followed within a read; it is only kept once Health has shown something (see below).
    let cursor = place.anchor;
    while (!stopped && !failed && !outrun && !wiped()) {
      const page = await Health.changes({ ...(cursor ? { anchor: cursor } : {}), limit: PAGE });
      const listed: unknown[] = Array.isArray(page?.workouts) ? page.workouts : [];
      if (listed.length && !raiseBar()) break;
      const now = Date.now();
      const items: ParsedActivity[] = [];
      const waiting: Waiting[] = [];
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
        const route = workout.indoor ? null : await routeOf(workout);
        const parsed = convertWorkout(workout, route);
        if (parsed.segments.length) withRoute++;
        // A swim or a gym session without a route is not worth a word; a run without one is.
        else if (!isRouteSport(sport)) continue;
        else {
          // Its route may not have reached Health yet: asked for again at the next reads.
          const wait = stillWaiting(workout, route, now);
          if (wait) {
            waiting.push(wait);
            continue;
          }
        }
        items.push(parsed);
      }
      // A page that was not finished is read again next time: its bookmark is not kept.
      if (stopped || wiped()) break;
      if (!(await takeIn(items)) || wiped()) break;

      const gone = new Set(Array.isArray(page?.deleted) ? page.deleted : []);
      const next = typeof page?.anchor === 'string' && page.anchor ? page.anchor : undefined;
      const moved = next !== undefined && next !== cursor;
      if (moved) cursor = next;
      place = {
        seen: place.seen + seen,
        withRoute: place.withRoute + withRoute,
        outdoor: place.outdoor + outdoor,
        waiting: [...place.waiting, ...waiting].filter((w) => !gone.has(w.id)).slice(-MAX_WAITING),
        // While Health has shown nothing at all, no bookmark is kept: every read then starts
        // from the beginning. That costs nothing, and it is what makes "allow it in the Health
        // app, then press Check now" work whatever bookmark iOS gave an app it showed nothing.
        ...(place.seen + seen > 0 && cursor ? { anchor: cursor } : {}),
      };
      advance(place);
      publish();
      if (page?.more !== true) {
        through = true;
        break;
      }
      if (!moved) {
        // "More to come" without a new bookmark would ask for the same page for ever.
        console.warn('Apple Health said there was more but gave no new bookmark');
        break;
      }
    }
  } catch (err) {
    failed = true;
    failure = err;
    console.error('Reading Apple Health failed', err);
    error = explain(err);
    if (!quiet) toast(error, 'error', 12_000);
  }

  try {
    if (tookIn && !wiped()) {
      // The pages were taken in without working the territory out each time: once, now.
      if (barUp) beginJob('Merging territory');
      await refreshTerritory();
    }
  } finally {
    if (barUp) {
      endJob();
      keepAwake(false);
    }
    checking = false;
  }

  if (wiped()) {
    // Everything was deleted meanwhile; that has been said. The next read starts over.
    publish();
    return;
  }
  if (outrun) {
    // Nothing was taken in and no bookmark moved: the same read starts again after that job.
    publish();
    whenIdle();
    return;
  }
  // Locked is over as soon as the iPhone is unlocked: coming back to the app tries again.
  if (failed) {
    if ((failure as { code?: unknown } | null)?.code !== 'locked')
      holdUntil = Date.now() + HOLD_AFTER_FAILURE_MS;
  } else if (through) {
    // A Cancel that came when everything was in changes nothing: the read is complete.
    stopped = false;
    note({ lastCheckAt: Date.now() }, true);
  }
  publish();

  const { summary } = tally;
  summary.cancelled = stopped;
  const took = summary.added + summary.replaced;
  const anything = took + summary.duplicates + (summary.deleted ?? 0) + summary.withoutRoute > 0;
  // A quiet read that found nothing leaves the report of the last import where it is.
  if (anything) reportIngest('Apple Health', tally);
  if (failed) return;
  if (took) toast(`Apple Health: ${summaryText(summary)}`, 'success');
  else if (stopped) toast('Stopped. Rilling carries on from here next time.');
  else if (!quiet) {
    const now = current();
    const waiting = now.waiting.length;
    toast(
      waiting
        ? `Apple Health: nothing new yet. ${waiting === 1 ? 'One recent workout has' : `${waiting.toLocaleString()} recent workouts have`} no route in Health so far; Rilling asks again at the next read.`
        : now.seen
          ? 'Apple Health: nothing new.'
          : 'Apple Health showed Rilling no workouts. See the note under Add runs.',
    );
  }
}
