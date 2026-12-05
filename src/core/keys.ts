import type { Activity, ActivityLite, LngLat, LoopParams } from './types';
import { decodePolyline } from './geo/polyline';

/**
 * The light half of the engine: identifiers, cache keys and duplicate detection. Kept apart from
 * the geometry code so the page can use these without loading the polygon library (which only the
 * background worker needs).
 */

/** Bump when the loop algorithm changes in a way that should invalidate cached results. */
export const ENGINE_VERSION = 3;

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
 */
export function isSameRun(a: ActivityLite, b: ActivityLite): boolean {
  // Without a recorded start there is nothing to compare: files imported together would all
  // "start" at the same moment. Those are recognised by their content instead (see the id).
  if (a.startApprox || b.startApprox) return false;
  if (Math.abs(a.startTime - b.startTime) > 120_000) return false;
  const longer = Math.max(a.distanceM, b.distanceM);
  if (longer > 0 && Math.abs(a.distanceM - b.distanceM) / longer > 0.2) return false;
  return (
    a.bbox[0] <= b.bbox[2] &&
    b.bbox[0] <= a.bbox[2] &&
    a.bbox[1] <= b.bbox[3] &&
    b.bbox[1] <= a.bbox[3]
  );
}

export function toLite(a: Activity): ActivityLite {
  return {
    id: a.id,
    startTime: a.startTime,
    ...(a.startApprox ? { startApprox: true } : {}),
    distanceM: a.distanceM,
    bbox: a.bbox,
    trackDetail: a.trackDetail,
    importedAt: a.importedAt,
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
 * A recorded track ("full") beats a simplified preview ("summary"); otherwise first come, first
 * kept. Works across sources: an Apple Health import and a Strava sync of the same run do not
 * produce two entries.
 */
export function mergeDecision(
  incoming: ActivityLite,
  existing: readonly ActivityLite[],
): MergeDecision {
  const better = (o: ActivityLite) =>
    incoming.trackDetail === 'full' && o.trackDetail === 'summary';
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
