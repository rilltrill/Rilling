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
 * and asked for its route again at every read, for a few days. So is one whose route Health
 * could not hand over just then.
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
const DAY_MS = 24 * 3600_000;
/**
 * A workout that came without a route is asked for it again for this long: counted from when it
 * was first listed without one, and at least until it ended this long ago. Routes mostly follow
 * their workout within moments; this is generous on purpose, and costs one small question per
 * waiting workout at each read.
 */
const WAIT_FOR_ROUTE_MS = 3 * DAY_MS;
/**
 * No more than this many workouts wait for a route. When the list is full the oldest give way,
 * and are taken as workouts without a route (which the report says), never dropped in silence.
 */
const MAX_WAITING = 60;
/**
 * A route Health could not hand over (as opposed to one that is not there) is asked for at this
 * many reads at least, and for the time above, before its workout is taken as one without a
 * route. (Five reads can follow each other within a minute; the trouble may last longer.)
 */
const UNREADABLE_TRIES = 5;
/**
 * A page in which Health could not hand over this many routes, and more than half of those asked
 * for, is not a page with some bad entries: Health is in trouble, and the read ends as failed
 * with nothing of that page kept. Only so many reads in a row end that way; after that the
 * entries are taken one by one (see above), so that routes that can never be read do not keep
 * the workouts behind them out for good.
 */
const MANY_UNREADABLE = 5;
const TROUBLED_READS = 3;
/**
 * During a long read the territory is worked out after the first page that brought runs, and
 * then when this much time has passed since: the map has ground on it within moments, without
 * the whole of it being worked out again page after page.
 */
const GROUND_EVERY_MS = 20_000;

/** A workout whose route is asked for again at the next reads. */
interface Waiting extends HealthWorkout {
  /** When it was first listed without its route. */
  since?: number;
  /** Set when its route may still be on its way (see `stillWaiting`). */
  late?: true;
  /** At how many reads Health could not hand its route over. */
  tries?: number;
  /** Set when that was the answer at the last read (as against: no route there yet). */
  unreadable?: true;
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
  /** Workouts whose route was not in Health yet, or could not be read. */
  waiting: Waiting[];
}

interface Stored extends Place {
  connected: boolean;
  lastCheckAt?: number;
  /**
   * Set by "Read everything again" until that read has come through: the moment it was asked
   * for. Runs deleted here before then that Health delivers are taken in again; a run deleted
   * since stays deleted.
   */
  reread?: number;
  /** How many reads in a row ended because Health could not hand over most routes of a page. */
  trouble?: number;
}

const NOTHING: Stored = { connected: false, seen: 0, withRoute: 0, outdoor: 0, waiting: [] };

function read(): Stored {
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
          const workout: Waiting | null = checkWorkout(raw);
          if (!workout) return null;
          const more = raw as {
            since?: unknown;
            late?: unknown;
            tries?: unknown;
            unreadable?: unknown;
          };
          if (count(more.since)) workout.since = count(more.since);
          if (more.late === true) workout.late = true;
          if (count(more.tries)) workout.tries = count(more.tries);
          if (more.unreadable === true) workout.unreadable = true;
          return workout;
        })
        .filter((w): w is Waiting => w !== null)
        .slice(-MAX_WAITING),
    };
    if (typeof r.anchor === 'string' && r.anchor) stored.anchor = r.anchor;
    if (count(r.lastCheckAt)) stored.lastCheckAt = count(r.lastCheckAt);
    // An earlier version kept `true`: asked for at a time unknown, before any deletion it noted
    // the time of.
    if (r.reread === true) stored.reread = 1;
    else if (count(r.reread)) stored.reread = count(r.reread);
    if (count(r.trouble)) stored.trouble = count(r.trouble);
    return stored;
  } catch {
    return { ...NOTHING };
  }
}

/**
 * What could not be written (the device's storage refused): kept for this session, so that the
 * app goes on as it would have. After a restart Health is connected again by hand, and read from
 * an older bookmark, which finds the same workouts "already here".
 */
let notWritten: Stored | null = null;

function load(): Stored {
  return notWritten ? structuredClone(notWritten) : read();
}

function save(stored: Stored): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(stored));
    notWritten = null;
  } catch (err) {
    console.error('Could not store the Apple Health bookmark', err);
    notWritten = structuredClone(stored);
  }
}

/**
 * What was reached while the app could not save runs (storage shut or full): kept for this
 * session only. Runs read then live in memory; a bookmark stored past them would lose them for
 * good if the app closed before storage came back, because Health is never asked for them again.
 * What is noted about a read made in that state (that it came through) is kept with it, and
 * dropped with it.
 */
interface Unstored extends Place {
  lastCheckAt?: number;
  trouble?: number;
  rereadDone?: true;
}
let unstored: Unstored | null = null;

/** True when runs taken in now are being saved. */
function savingWorks(): boolean {
  return getState().storageError === null;
}

function placeOf(stored: Stored): Place {
  return {
    seen: stored.seen,
    withRoute: stored.withRoute,
    outdoor: stored.outdoor,
    waiting: stored.waiting,
    ...(stored.anchor ? { anchor: stored.anchor } : {}),
  };
}

/** Everything known: what is stored, with what this session could not store laid over it. */
function current(): Stored {
  const stored = load();
  if (!unstored) return stored;
  const { rereadDone, ...rest } = unstored;
  const all: Stored = { ...stored, ...rest };
  if (rest.anchor === undefined) delete all.anchor;
  if (rereadDone) delete all.reread;
  if (!all.trouble) delete all.trouble;
  return all;
}

function setConnected(connected: boolean): void {
  save({ ...load(), connected });
}

/**
 * Note how a read ended: when Health was last read through (which also ends "Read everything
 * again"), and how often in a row it could not hand over its routes. Stored when the runs of
 * that read are; otherwise kept for this session with the place it reached.
 */
function note(fields: { lastCheckAt?: number; trouble?: number }, rereadDone = false): void {
  if (unstored || !savingWorks()) {
    unstored = {
      ...(unstored ?? placeOf(load())),
      ...fields,
      ...(rereadDone ? { rereadDone: true as const } : {}),
    };
    return;
  }
  const next: Stored = { ...load(), ...fields };
  if (rereadDone) delete next.reread;
  if (!next.trouble) delete next.trouble;
  save(next);
}

/** Move the place on: stored when the runs behind it are, otherwise kept for this session. */
function advance(place: Place): void {
  if (!savingWorks()) {
    unstored = { ...(unstored ?? {}), ...place };
    if (place.anchor === undefined) delete unstored.anchor;
    return;
  }
  // Saving works (again): by now the app has saved every run it holds, so what was kept for
  // the session is true of what is stored, and goes into storage with the place.
  const { rereadDone = false, lastCheckAt, trouble } = unstored ?? {};
  unstored = null;
  const next: Stored = { ...load(), ...place };
  if (place.anchor === undefined) delete next.anchor;
  if (lastCheckAt !== undefined) next.lastCheckAt = lastCheckAt;
  if (trouble !== undefined) next.trouble = trouble;
  if (rereadDone) delete next.reread;
  if (!next.trouble) delete next.trouble;
  save(next);
}

let available = false;
let checking = false;
let error: string | null = null;
/** No automatic read before this moment (set after a failure). */
let holdUntil = 0;
/** Goes up when "Delete all runs" empties the app: a read under way stops and keeps nothing. */
let wipes = 0;

/** True for a run, walk, hike or ride: a workout that is worth a word when it has no route. */
function shouldHaveRoute(workout: HealthWorkout): boolean {
  return isRouteSport(workoutSport(workout));
}

function publish(): void {
  const stored = current();
  // Of the workouts that wait, only those are spoken of that are worth a word without a route:
  // a yoga session waits as well (Health does not say that it never has one), in silence.
  const spoken = stored.waiting.filter(shouldHaveRoute);
  const unreadable = spoken.filter((w) => w.unreadable).length;
  const health: HealthStatus = {
    available,
    connected: available && stored.connected,
    checking,
    lastCheckAt: stored.lastCheckAt ?? null,
    seen: stored.seen,
    withRoute: stored.withRoute,
    outdoor: stored.outdoor,
    waiting: spoken.length - unreadable,
    unreadable,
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
  return workout.end <= now + DAY_MS && now - workout.end < WAIT_FOR_ROUTE_MS;
}

/**
 * For a workout that was not indoors and came without a route: the entry to keep on the waiting
 * list, or null when there is nothing (more) to wait for.
 *
 * Whether its route may still be on its way is decided when it is first listed: it may when the
 * workout ended a short while ago, or when it is `fresh`, listed by a read after one that came
 * through. Then it has only just reached Health, however long ago it ended (a watch that was
 * away from the iPhone for a week hands everything over at once, workouts before routes).
 * Without one of these it is part of an old history, in which a workout without a route simply
 * has none. Apart from that, a route Health could not hand over is always asked for again.
 */
function stillWaiting(
  workout: Waiting,
  route: HealthRoute | null,
  now: number,
  fresh = false,
): Waiting | null {
  const unreadable = route?.unreadable === true;
  const first = workout.since === undefined;
  // A time in the future means the clock was set back since: counted from now.
  const since = workout.since !== undefined && workout.since <= now + DAY_MS ? workout.since : now;
  const late = first ? fresh || isRecent(workout, now) : workout.late === true;
  const tries = (workout.tries ?? 0) + (unreadable ? 1 : 0);
  const wait = unreadable
    ? tries < UNREADABLE_TRIES || now - since < WAIT_FOR_ROUTE_MS
    : (late && now - since < WAIT_FOR_ROUTE_MS) || isRecent(workout, now);
  if (!wait) return null;
  const { unreadable: _before, late: _was, ...entry } = workout;
  return {
    ...entry,
    since,
    ...(late ? { late: true as const } : {}),
    ...(tries ? { tries } : {}),
    ...(unreadable ? { unreadable: true as const } : {}),
  };
}

/** What went wrong, in words for the card. The native side sends a short code with each failure. */
function explain(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  const said = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  // iOS words it "Missing com.apple.developer.healthkit entitlement", and files it with the
  // refusals; no switch in Settings can change it.
  if (/entitlement/i.test(said))
    return 'This copy of Rilling was put together without the permission to use Apple Health, so it cannot read it. That happens when an app is signed again by another tool; a copy installed from TestFlight or from Xcode has it. Your Health export file still works, under Add runs.';
  if (code === 'not-allowed')
    return 'Rilling is not allowed to read Apple Health. Allow it in the Settings app under Health → Data Access & Devices → Rilling.';
  if (code === 'locked')
    return 'Apple Health cannot be read while the iPhone is locked. Open Rilling again once it is unlocked.';
  if (code === 'unavailable') return 'Apple Health is not available on this device.';
  if (code === 'bad-anchor')
    return 'Rilling lost its place in Apple Health. “Read everything again” below starts over; runs already here are recognised.';
  if (code === 'routes-unreadable')
    return 'Apple Health could not hand over the routes of its workouts just now. Rilling tries again in a few minutes; nothing was skipped.';
  return said ? `Apple Health could not be read: ${said}` : 'Apple Health could not be read.';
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
  // A page that was loaded again in the middle of a read (iOS does that when memory is short)
  // never told the iPhone that it may lock again.
  keepAwake(false);

  // "Delete all runs" starts Health over as well: the next read brings the history back, as a
  // connected Strava does at its next sync. Without this the bookmark would stand at the end
  // of a history the app no longer has.
  onDeleteEverything(() => {
    wipes++;
    unstored = null;
    save({ ...NOTHING, connected: load().connected });
    error = null;
    // A read that was only waiting for another job to end is not made now, in the middle of
    // the deleting: the next time the app is opened is early enough, and is what was announced.
    forgetIdleWish?.();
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
  // Not connected: nothing to read, and nothing for the rest of the start-up to wait for.
  if (!current().connected) return;
  await territorySettled();
  // A fresh start always looks, however recent the last read.
  await autoCheck(true);
}

/** Set while a read waits for another job to end: calling it gives the wish up. */
let forgetIdleWish: (() => void) | null = null;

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
  if (forgetIdleWish) return;
  const stop = subscribe(() => {
    if (getState().job !== null) return;
    forgetIdleWish?.();
    void autoCheck(true);
  });
  forgetIdleWish = () => {
    stop();
    forgetIdleWish = null;
  };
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
  // Pressed twice (Apple's sheet can be slow to come up): iOS answers both requests, and the
  // read that the first answer started is the one read there is to make.
  if (checking) return;
  setConnected(true);
  error = null;
  publish();
  if (notWritten) {
    toast(
      'This iPhone is not letting Rilling store anything right now (its storage may be full). Apple Health stays connected until the app is closed.',
      'error',
      12_000,
    );
  }
  await checkHealth();
}

/**
 * Stop reading Health by itself. The runs already read are the user's own and stay; what iOS
 * allows Rilling to read is changed in the Health app, not here.
 */
export function disconnectHealth(): void {
  setConnected(false);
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
  save({ ...NOTHING, connected: load().connected, reread: Date.now() });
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
  /**
   * Runs deleted here count as still here. While everything is being read again that holds only
   * for runs deleted since that was asked for: the others are what it is there to bring back.
   */
  const deleted =
    start.reread !== undefined ? { keepDeletedSince: start.reread } : { keepDeleted: true };
  /**
   * True when a read came through before and left a bookmark: what Health lists now has only
   * just reached it, however long ago it was recorded (see `stillWaiting`).
   */
  const fresh = start.lastCheckAt !== undefined && start.anchor !== undefined;

  checking = true;
  error = null;
  publish();
  if (!quiet) raiseBar();
  const tally = beginTally();
  let failed = false;
  let failure: unknown = null;
  /**
   * True while the engine holds runs of this read that the territory does not show yet. The
   * territory is not worked out page by page (see GROUND_EVERY_MS), and always at the end.
   */
  let owed = false;
  let lastGround = 0;
  /** True when Health had no more to give: everything up to now has been read. */
  let through = false;

  /** Hand runs to the engine. False when the read has to end here. */
  const takeIn = async (items: ParsedActivity[]): Promise<boolean> => {
    if (!items.length) return true;
    owed = true;
    const summary = await ingestParsed(items, 'apple-health', {
      title: 'Apple Health',
      label: 'Finding loops',
      ownsJob: true,
      ...deleted,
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
    let place: Place = placeOf(start);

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
        if (parsed.segments.length) {
          arrived++;
          late.push(parsed);
          continue;
        }
        const wait = stillWaiting(workout, route, now);
        if (wait) still.push(wait);
        // Given up. A run is then reported as a workout without a route; of any other kind of
        // workout that is not worth a word.
        else if (shouldHaveRoute(workout)) late.push(parsed);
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
      const ids = new Set<string>();
      let seen = 0;
      let withRoute = 0;
      let outdoor = 0;
      /** Routes asked for in this page, and how many of them Health could not hand over. */
      let asked = 0;
      let unreadable = 0;
      for (const raw of listed) {
        if (stopped) break;
        const workout = checkWorkout(raw);
        seen++;
        looked++;
        updateJob(label(looked), 0, 0);
        if (!workout) continue;
        ids.add(workout.id);
        const wanted = shouldHaveRoute(workout);
        if (wanted) outdoor++;
        // An indoor session has no route to ask for.
        let route: HealthRoute | null = null;
        if (!workout.indoor) {
          asked++;
          route = await routeOf(workout);
          if (route.unreadable) unreadable++;
        }
        const parsed = convertWorkout(workout, route);
        if (parsed.segments.length) withRoute++;
        else {
          // Its route may not have reached Health yet, or could not be read: asked for again at
          // the next reads, whatever kind of workout it is.
          const wait = workout.indoor ? null : stillWaiting(workout, route, now, fresh);
          if (wait) {
            waiting.push(wait);
            continue;
          }
          // A swim or a gym session without a route is not worth a word; a run without one is.
          if (!wanted) continue;
        }
        items.push(parsed);
      }
      // A page that was not finished is read again next time: its bookmark is not kept.
      if (stopped || wiped()) break;
      if (
        unreadable >= MANY_UNREADABLE &&
        unreadable * 2 > asked &&
        (start.trouble ?? 0) < TROUBLED_READS
      ) {
        // Health is in trouble, not these workouts: nothing of this page is kept (see
        // MANY_UNREADABLE).
        throw Object.assign(new Error('Most routes of a page could not be read'), {
          code: 'routes-unreadable',
        });
      }

      // The waiting list as it is after this page: without what Health has deleted, and with one
      // entry at most for a workout (a page can list again what is waiting already).
      const gone = new Set(Array.isArray(page?.deleted) ? page.deleted : []);
      let list = [...place.waiting.filter((w) => !ids.has(w.id)), ...waiting].filter(
        (w) => !gone.has(w.id),
      );
      if (list.length > MAX_WAITING) {
        // A full list. Sessions of other kinds give way first (few of them ever have a route),
        // then the oldest; a run that gives way is taken as a workout without a route.
        const order = list
          .map((workout, at) => ({ workout, at, run: shouldHaveRoute(workout) }))
          .sort((a, b) => Number(a.run) - Number(b.run) || a.at - b.at);
        const out = new Set(order.slice(0, list.length - MAX_WAITING).map((o) => o.workout));
        for (const workout of out) {
          if (shouldHaveRoute(workout)) items.push(convertWorkout(workout, null));
        }
        list = list.filter((workout) => !out.has(workout));
      }
      if (!(await takeIn(items)) || wiped()) break;

      const next = typeof page?.anchor === 'string' && page.anchor ? page.anchor : undefined;
      const moved = next !== undefined && next !== cursor;
      if (moved) cursor = next;
      place = {
        seen: place.seen + seen,
        withRoute: place.withRoute + withRoute,
        outdoor: place.outdoor + outdoor,
        waiting: list,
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
      // A long read: ground on the map before the end (see GROUND_EVERY_MS).
      if (owed && Date.now() - lastGround >= GROUND_EVERY_MS) {
        if (barUp) beginJob('Merging territory', stop);
        await refreshTerritory();
        owed = false;
        lastGround = Date.now();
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
    if (owed && !wiped()) {
      // The pages were taken in without working the territory out each time: now.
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
  if (failed) {
    const code = (failure as { code?: unknown } | null)?.code;
    // Locked is over as soon as the iPhone is unlocked: coming back to the app tries again.
    if (code !== 'locked') holdUntil = Date.now() + HOLD_AFTER_FAILURE_MS;
    if (code === 'routes-unreadable') note({ trouble: (start.trouble ?? 0) + 1 });
  } else if (through) {
    // A Cancel that came when everything was in changes nothing: the read is complete.
    stopped = false;
    note({ lastCheckAt: Date.now(), trouble: 0 }, true);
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
    const { waiting, unreadable, seen } = getState().health;
    const noRoute =
      waiting === 1
        ? 'one workout has no route in Health so far'
        : `${waiting.toLocaleString()} workouts have no route in Health so far`;
    const notRead =
      unreadable === 1
        ? 'the route of one workout could not be read just now'
        : `the routes of ${unreadable.toLocaleString()} workouts could not be read just now`;
    const open = [...(waiting ? [noRoute] : []), ...(unreadable ? [notRead] : [])].join(', and ');
    toast(
      open
        ? `Apple Health: nothing new yet, but ${open}. Rilling asks again at the next read.`
        : seen
          ? 'Apple Health: nothing new.'
          : 'Apple Health showed Rilling no workouts. See the note under Add runs.',
    );
  }
}
