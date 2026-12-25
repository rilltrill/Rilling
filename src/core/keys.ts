import type { Activity, ActivityLite, LngLat, LoopParams } from './types';
import { decodePolyline } from './geo/polyline';

/**
 * The light half of the engine: identifiers, cache keys and duplicate detection. Kept apart from
 * the geometry code so the page can use these without loading the polygon library (which only the
 * background worker needs).
 */

/** Bump when the loop algorithm changes in a way that should invalidate cached results. */
export const ENGINE_VERSION = 6;

/**
 * Bump when the cleaning of raw tracks (`geo/clean.ts`) changes what a file is stored as. A
 * stored run keeps the route the cleaner of its day made of it, because the file it came from is
 * not kept; when the same run arrives again, a copy made by a newer cleaner replaces it. Runs
 * stored before the version was recorded count as version 1.
 */
export const CLEANER_VERSION = 4;

export const TRACK_PRECISION = 6;

/** Small, fast, stable string hash (FNV-1a, 32 bit) rendered in base 36. */
export function hashString(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

export function decodeTrack(activity: Pick<Activity, 'track'>): LngLat[][] {
  return activity.track.map((s) => decodePolyline(s, TRACK_PRECISION));
}

/** Tracks are immutable once stored, so their hash is worked out once per array. */
const trackHashes = new WeakMap<readonly string[], string>();

function trackHash(track: readonly string[]): string {
  let hash = trackHashes.get(track);
  if (hash === undefined) {
    hash = hashString(track.join('|'));
    trackHashes.set(track, hash);
  }
  return hash;
}

/**
 * Identifies one (track, rules, algorithm) combination; cached loops are valid while it matches.
 * Whatever of a run the loop finder goes by is part of it: the route, whether the run was closed
 * by hand, which of its ends are missing and what is known of the missing part (a run that has
 * them all keeps the key it had).
 */
export function loopCacheKey(
  activity: Pick<Activity, 'track' | 'forceClose' | 'hiddenEnds' | 'hiddenPart'>,
  params: LoopParams,
): string {
  const part = activity.hiddenEnds ? activity.hiddenPart : undefined;
  return [
    ENGINE_VERSION,
    params.gapM,
    params.finishSnapM,
    params.minAreaM2,
    activity.forceClose ? 'f' : '-',
    ...(activity.hiddenEnds
      ? [part ? `${activity.hiddenEnds}~${part.endsApartM}~${part.wandersM}` : activity.hiddenEnds]
      : []),
    trackHash(activity.track),
  ].join(':');
}

/**
 * Two activities are "the same run" when they started within two minutes of each other, are of
 * similar length and overlap on the map. Happens when one workout arrives via two sources (for
 * example an Apple Watch run that Strava also imported).
 *
 * Two copies that started in the very same second are the same recording whatever their lengths:
 * a newer cleaner may have cut a drive out of one of them. Seconds apart, a copy with a drive cut
 * out of it is compared by the length it had before the cut (`drivenM`). Another run that set off
 * within the same two minutes can be that long too, so the copy with the cut must also be a part
 * of the other on the ground: see `liesAlong`.
 *
 * Routes nobody recorded a start for have no time to go by. Those are recognised by their content
 * (see the id) and, failing that, by being the same line on the ground, which is what the same
 * route exported by another tool looks like. The same four edges and the same length are not
 * enough: on a street grid every route that goes round the same blocks by different corners has
 * those. Without both lines to compare, two such routes are not taken for one.
 */
export function isSameRun(a: ActivityLite, b: ActivityLite): boolean {
  if (a.startApprox || b.startApprox) {
    if (!(a.startApprox && b.startApprox)) return false;
    const longer = Math.max(a.distanceM, b.distanceM);
    if (!(longer > 0) || Math.abs(a.distanceM - b.distanceM) / longer > SAME_ROUTE_LENGTH) {
      return false;
    }
    // About ten metres north-south; east-west the same figure is tighter, which errs on the
    // side of keeping both.
    if (!a.bbox.every((edge, i) => Math.abs(edge - b.bbox[i]!) <= SAME_ROUTE_EDGE_DEG)) {
      return false;
    }
    return a.line !== undefined && b.line !== undefined && sameLine(a.line, b.line);
  }
  const apart = Math.abs(a.startTime - b.startTime);
  if (apart > 120_000) return false;
  if (apart >= 1000 && !similar(a.distanceM, b.distanceM)) {
    // One of them may be shorter only because a drive was cut out of it, which cannot be done to
    // the other (the line Strava hands out has no times). Then they agree as they were recorded.
    const cutA = a.drivenM ?? 0;
    const cutB = b.drivenM ?? 0;
    if (!(cutA + cutB > 0) || !similar(a.distanceM + cutA, b.distanceM + cutB)) return false;
    // What is left of a recording after the cut runs where the whole of it ran. (Without both
    // lines to compare, the lengths have to do.)
    if (a.line !== undefined && b.line !== undefined) {
      if (!(cutA >= cutB ? liesAlong(a.line, b.line) : liesAlong(b.line, a.line))) return false;
    }
  }
  return (
    a.bbox[0] <= b.bbox[2] &&
    b.bbox[0] <= a.bbox[2] &&
    a.bbox[1] <= b.bbox[3] &&
    b.bbox[1] <= a.bbox[3]
  );
}

/** Two lengths within a fifth of the longer one. */
function similar(a: number, b: number): boolean {
  const longer = Math.max(a, b);
  return !(longer > 0) || Math.abs(a - b) / longer <= 0.2;
}

const SAME_ROUTE_LENGTH = 0.02;
const SAME_ROUTE_EDGE_DEG = 0.0001;
/**
 * Two lines are the same route when neither strays further than this from the other, in metres.
 * Room for another tool's rounding and for corners it drew with fewer points; less than the width
 * of the narrowest block a route could go round the other side of.
 */
const SAME_ROUTE_APART_M = 10;
/** How closely, in metres along a line, it is checked against the other. */
const SAME_ROUTE_STEP_M = 5;
const M_PER_DEG = 111_195;

/**
 * A copy with a drive cut out of it lies along the copy it is a part of: this share of it, at
 * least, within this many metres of the other line. The distance leaves room for the corners that
 * the line Strava hands out cuts. The share leaves room for the ends of the run that the same
 * line leaves out when they are hidden, and is still more than two runs from the same door have in
 * common before they part.
 */
const CUT_ALONG_SHARE = 0.5;
const CUT_ALONG_M = 50;
/** How closely, in metres along the cut copy, it is checked against the other. */
const CUT_ALONG_STEP_M = 25;

/**
 * Whether at least CUT_ALONG_SHARE of the route `part`, by its length, lies within CUT_ALONG_M of
 * `whole`.
 */
function liesAlong(part: readonly string[], whole: readonly string[]): boolean {
  const first = part.length ? decodePolyline(part[0]!, TRACK_PRECISION)[0] : undefined;
  if (!first) return false;
  const edges = edgesOf(part, first);
  const near = nearTo(edgesOf(whole, first), CUT_ALONG_M);
  let length = 0;
  let along = 0;
  for (let e = 0; e < edges.length; e += 4) {
    const x1 = edges[e]!;
    const y1 = edges[e + 1]!;
    const dx = edges[e + 2]! - x1;
    const dy = edges[e + 3]! - y1;
    const step = Math.hypot(dx, dy);
    // Each stretch of the step counts for its length, and is judged by its middle.
    const parts = Math.max(1, Math.ceil(step / CUT_ALONG_STEP_M));
    for (let i = 0; i < parts; i++) {
      const t = (i + 0.5) / parts;
      if (near(x1 + dx * t, y1 + dy * t)) along += step / parts;
    }
    length += step;
  }
  return length > 0 && along >= CUT_ALONG_SHARE * length;
}

/**
 * Whether two stored routes are the same line on the ground: every place along either lies
 * within SAME_ROUTE_APART_M of the other. Which way round the line was drawn and where on a loop
 * it starts make no difference, and neither do they to the ground it encloses.
 */
function sameLine(a: readonly string[], b: readonly string[]): boolean {
  const first = a.length ? decodePolyline(a[0]!, TRACK_PRECISION)[0] : undefined;
  if (!first) return false;
  const edgesA = edgesOf(a, first);
  const edgesB = edgesOf(b, first);
  if (!edgesA.length || !edgesB.length) return false;
  return follows(edgesA, edgesB) && follows(edgesB, edgesA);
}

/**
 * The steps of a route as x1, y1, x2, y2 in metres east and north of `origin`. Longitudes are
 * taken the short way round from the origin, so a route across the 180 degree line stays whole.
 */
function edgesOf(track: readonly string[], origin: LngLat): number[] {
  const kx = M_PER_DEG * Math.cos((Math.max(-89.5, Math.min(89.5, origin[1])) * Math.PI) / 180);
  const out: number[] = [];
  for (const encoded of track) {
    const points = decodePolyline(encoded, TRACK_PRECISION);
    let px = 0;
    let py = 0;
    points.forEach((p, i) => {
      const x = ((((p[0] - origin[0] + 540) % 360) + 360) % 360) - 180;
      const qx = x * kx;
      const qy = (p[1] - origin[1]) * M_PER_DEG;
      // A segment of a single point is a step of no length.
      if (i > 0 || points.length === 1) out.push(i > 0 ? px : qx, i > 0 ? py : qy, qx, qy);
      px = qx;
      py = qy;
    });
  }
  return out;
}

/**
 * A test for places: is this one within `apartM` metres of a step of `b`? Made for places asked
 * about in the order in which a route passes them.
 */
function nearTo(b: readonly number[], apartM: number): (x: number, y: number) => boolean {
  const count = b.length / 4;
  const limit = apartM * apartM;
  // Where on `b` the last place was found. The next is nearly always on the same step or the
  // one after (or before, for a line drawn the other way), so the search starts there and works
  // outwards; the same route is then confirmed in one pass over both.
  let at = 0;
  return (x, y) => {
    for (let d = 0; d <= count / 2; d++) {
      for (const k of d === 0 ? [at] : [at + d, at - d]) {
        const e = (((k % count) + count) % count) * 4;
        if (toStepSq(x, y, b[e]!, b[e + 1]!, b[e + 2]!, b[e + 3]!) <= limit) {
          at = e / 4;
          return true;
        }
      }
    }
    return false;
  };
}

/** True when every place along the steps of `a` lies within SAME_ROUTE_APART_M of a step of `b`. */
function follows(a: readonly number[], b: readonly number[]): boolean {
  const near = nearTo(b, SAME_ROUTE_APART_M);
  for (let e = 0; e < a.length; e += 4) {
    const x1 = a[e]!;
    const y1 = a[e + 1]!;
    const dx = a[e + 2]! - x1;
    const dy = a[e + 3]! - y1;
    const parts = Math.max(1, Math.ceil(Math.hypot(dx, dy) / SAME_ROUTE_STEP_M));
    for (let i = 0; i <= parts; i++) {
      if (!near(x1 + (dx * i) / parts, y1 + (dy * i) / parts)) return false;
    }
  }
  return true;
}

/** Squared distance in metres from a place to a step from (x1, y1) to (x2, y2). */
function toStepSq(x: number, y: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = dx * dx + dy * dy;
  const t = len > 0 ? Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / len)) : 0;
  return (x - x1 - t * dx) ** 2 + (y - y1 - t * dy) ** 2;
}

/**
 * The route goes along only where `isSameRun` compares by it: for a run without a recorded start,
 * for a copy with a drive cut out of it, and for a preview, which is the kind of copy nothing can
 * be cut from. A preview that leaves out the ends of the run is not the line of the whole run,
 * and does not carry it.
 */
export function toLite(a: Activity): ActivityLite {
  const byLine =
    a.startApprox ||
    a.drivenM !== undefined ||
    (a.trackDetail === 'summary' && a.hiddenEnds === undefined);
  return {
    id: a.id,
    startTime: a.startTime,
    ...(a.startApprox ? { startApprox: true } : {}),
    ...(byLine ? { line: a.track } : {}),
    distanceM: a.distanceM,
    bbox: a.bbox,
    trackDetail: a.trackDetail,
    importedAt: a.importedAt,
    ...(a.cleaner !== undefined ? { cleaner: a.cleaner } : {}),
    ...(a.drivenM !== undefined ? { drivenM: a.drivenM } : {}),
  };
}

export type MergeDecision =
  | { action: 'add' }
  /** Already have this run (or a better copy of it). */
  | { action: 'skip'; existingId: string }
  /** The incoming copy is better: delete `existingId` and store the incoming activity instead. */
  | { action: 'replace'; existingId: string };

/**
 * Decide what to do with a freshly ingested activity given what is already stored.
 * A recorded track ("full") beats a simplified preview ("summary"), and of two copies of the same
 * kind the one made by the newer cleaner wins; otherwise first come, first kept. Works across
 * sources: an Apple Health import and a Strava sync of the same run do not produce two entries.
 */
export function mergeDecision(
  incoming: ActivityLite,
  existing: readonly ActivityLite[],
): MergeDecision {
  const cleanerOf = (o: ActivityLite) => o.cleaner ?? 1;
  const better = (o: ActivityLite) =>
    incoming.trackDetail === o.trackDetail
      ? cleanerOf(incoming) > cleanerOf(o)
      : incoming.trackDetail === 'full';
  const same = existing.find((e) => e.id === incoming.id);
  if (same)
    return better(same)
      ? { action: 'replace', existingId: same.id }
      : { action: 'skip', existingId: same.id };
  const twin = existing.find((e) => isSameRun(e, incoming));
  if (twin)
    return better(twin)
      ? { action: 'replace', existingId: twin.id }
      : { action: 'skip', existingId: twin.id };
  return { action: 'add' };
}

/** Order in which runs are credited with ground: oldest first, ties broken by id. */
export function compareByStart(
  a: { activityId: string; startTime: number },
  b: { activityId: string; startTime: number },
): number {
  return (
    a.startTime - b.startTime ||
    (a.activityId < b.activityId ? -1 : a.activityId > b.activityId ? 1 : 0)
  );
}

/**
 * The closing line from finish to start may be at most this fraction of the route's length. Stops
 * a short horseshoe (say 500 m of running that ends 190 m from its start) from being called a loop.
 */
export const MAX_BRIDGE_FRACTION = 0.25;
