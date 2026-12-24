import type { Activity, ActivityLite, LngLat, LoopParams } from './types';
import { decodePolyline } from './geo/polyline';

/**
 * The light half of the engine: identifiers, cache keys and duplicate detection. Kept apart from
 * the geometry code so the page can use these without loading the polygon library (which only the
 * background worker needs).
 */

/** Bump when the loop algorithm changes in a way that should invalidate cached results. */
export const ENGINE_VERSION = 5;

/**
 * Bump when the cleaning of raw tracks (`geo/clean.ts`) changes what a file is stored as. A
 * stored run keeps the route the cleaner of its day made of it, because the file it came from is
 * not kept; when the same run arrives again, a copy made by a newer cleaner replaces it. Runs
 * stored before the version was recorded count as version 1.
 */
export const CLEANER_VERSION = 2;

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

/** Identifies one (track, rules, algorithm) combination; cached loops are valid while it matches. */
export function loopCacheKey(
  activity: Pick<Activity, 'track' | 'forceClose'>,
  params: LoopParams,
): string {
  return [
    ENGINE_VERSION,
    params.gapM,
    params.finishSnapM,
    params.minAreaM2,
    activity.forceClose ? 'f' : '-',
    trackHash(activity.track),
  ].join(':');
}

/**
 * Two activities are "the same run" when they started within two minutes of each other, are of
 * similar length and overlap on the map. Happens when one workout arrives via two sources (for
 * example an Apple Watch run that Strava also imported).
 *
 * Two copies that started in the very same second are the same recording whatever their lengths:
 * a newer cleaner may have cut a drive out of one of them.
 *
 * Routes nobody recorded a start for have no time to go by. Those are recognised by their content
 * (see the id) and, failing that, by covering the same ground: the same four edges and the same
 * length, which is what the same route exported by another tool looks like.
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
    return a.bbox.every((edge, i) => Math.abs(edge - b.bbox[i]!) <= SAME_ROUTE_EDGE_DEG);
  }
  const apart = Math.abs(a.startTime - b.startTime);
  if (apart > 120_000) return false;
  const longer = Math.max(a.distanceM, b.distanceM);
  if (apart >= 1000 && longer > 0 && Math.abs(a.distanceM - b.distanceM) / longer > 0.2) {
    return false;
  }
  return (
    a.bbox[0] <= b.bbox[2] &&
    b.bbox[0] <= a.bbox[2] &&
    a.bbox[1] <= b.bbox[3] &&
    b.bbox[1] <= a.bbox[3]
  );
}

const SAME_ROUTE_LENGTH = 0.02;
const SAME_ROUTE_EDGE_DEG = 0.0001;

export function toLite(a: Activity): ActivityLite {
  return {
    id: a.id,
    startTime: a.startTime,
    ...(a.startApprox ? { startApprox: true } : {}),
    distanceM: a.distanceM,
    bbox: a.bbox,
    trackDetail: a.trackDetail,
    importedAt: a.importedAt,
    ...(a.cleaner !== undefined ? { cleaner: a.cleaner } : {}),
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
