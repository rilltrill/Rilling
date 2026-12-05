import type {
  Activity,
  ActivityLoops,
  LngLat,
  LoopParams,
  ParsedActivity,
  SourceKind,
  Sport,
} from './types';
import { cleanTrack, guessSport } from './geo/clean';
import { findLoops } from './geo/loops';
import { decodePolyline, encodePolyline } from './geo/polyline';

/** Bump when the loop algorithm changes in a way that should invalidate cached results. */
export const ENGINE_VERSION = 1;

const TRACK_PRECISION = 6;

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

/**
 * Turn what a parser produced into a stored activity: clean the track, fill in whatever the source
 * did not provide, and give it a stable id. Returns null when there is no usable route (indoor
 * workouts, files with fewer than two valid points).
 */
export function ingestActivity(
  parsed: ParsedActivity,
  source: SourceKind,
  now: number,
): Activity | null {
  const detail = parsed.detail ?? 'full';
  const cleaned = cleanTrack(parsed.segments, detail, parsed.sport);
  if (!cleaned.segments.length || !cleaned.bbox) return null;

  const track = cleaned.segments.map((s) => encodePolyline(s, TRACK_PRECISION));
  const startTime = parsed.startTime ?? cleaned.startTime ?? now;
  const durationS = parsed.durationS ?? cleaned.durationS;
  const distanceM = parsed.distanceM && parsed.distanceM > 0 ? parsed.distanceM : cleaned.distanceM;
  const speed =
    durationS && durationS >= 60 && distanceM > 0 ? distanceM / durationS : cleaned.avgSpeedMps;
  const sport: Sport = parsed.sport ?? guessSport(speed);
  const sourceId =
    parsed.sourceId ??
    // No id from the source: derive one from the content so re-importing the same file is a no-op.
    `${Math.round(startTime / 1000).toString(36)}-${hashString(track.join('|'))}`;

  return {
    id: `${source}:${sourceId}`,
    source,
    sourceId,
    name: parsed.name?.trim() || defaultName(sport, startTime),
    sport,
    sportGuessed: parsed.sport === undefined,
    startTime,
    distanceM,
    durationS: durationS ?? null,
    track,
    trackDetail: detail,
    pointCount: cleaned.pointCount,
    bbox: cleaned.bbox,
    importedAt: now,
    ...(parsed.externalUrl ? { externalUrl: parsed.externalUrl } : {}),
  };
}

const SPORT_NOUN: Record<Sport, string> = {
  run: 'Run',
  'trail-run': 'Trail run',
  walk: 'Walk',
  hike: 'Hike',
  ride: 'Ride',
  other: 'Activity',
};

function defaultName(sport: Sport, startTime: number): string {
  const hour = new Date(startTime).getHours();
  const part =
    hour < 5 ? 'Night' : hour < 12 ? 'Morning' : hour < 17 ? 'Afternoon' : hour < 21 ? 'Evening' : 'Night';
  return `${part} ${SPORT_NOUN[sport].toLowerCase()}`;
}

/** Identifies one (track, rules, algorithm) combination; cached loops are valid while it matches. */
export function loopCacheKey(activity: Pick<Activity, 'track'>, params: LoopParams): string {
  return [
    ENGINE_VERSION,
    params.gapM,
    params.finishSnapM,
    params.minAreaM2,
    hashString(activity.track.join('|')),
  ].join(':');
}

/** Find the loops of one activity. Never throws: a geometry failure yields "no loops". */
export function computeLoops(activity: Activity, params: LoopParams): ActivityLoops {
  const key = loopCacheKey(activity, params);
  try {
    const { polygons, areasM2 } = findLoops(decodeTrack(activity), params);
    return {
      activityId: activity.id,
      key,
      polygons,
      areasM2,
      areaM2: areasM2.reduce((a, b) => a + b, 0),
    };
  } catch (err) {
    console.warn(`Loop detection failed for ${activity.id}`, err);
    return { activityId: activity.id, key, polygons: [], areasM2: [], areaM2: 0 };
  }
}

/**
 * Two activities are "the same run" when they started within two minutes of each other, are of
 * similar length and overlap on the map. Happens when one workout arrives via two sources (for
 * example an Apple Watch run that Strava also imported).
 */
export function isSameRun(a: Activity, b: Activity): boolean {
  if (Math.abs(a.startTime - b.startTime) > 120_000) return false;
  const longer = Math.max(a.distanceM, b.distanceM);
  if (longer > 0 && Math.abs(a.distanceM - b.distanceM) / longer > 0.2) return false;
  const overlap =
    a.bbox[0] <= b.bbox[2] && b.bbox[0] <= a.bbox[2] && a.bbox[1] <= b.bbox[3] && b.bbox[1] <= a.bbox[3];
  return overlap;
}

export type MergeDecision =
  | { action: 'add' }
  | { action: 'skip'; existingId: string }
  | { action: 'replace-track'; existingId: string; merged: Activity };

/**
 * Decide what to do with a freshly ingested activity given what is already stored.
 *  - same id            -> replace only if the new track is better (full beats summary)
 *  - same run elsewhere -> keep the existing record, but upgrade its track if the new one is better
 */
export function mergeDecision(incoming: Activity, existing: readonly Activity[]): MergeDecision {
  const better = (n: Activity, o: Activity) =>
    n.trackDetail === 'full' && o.trackDetail === 'summary';
  const same = existing.find((e) => e.id === incoming.id);
  if (same) {
    if (better(incoming, same)) {
      return {
        action: 'replace-track',
        existingId: same.id,
        merged: { ...incoming, importedAt: same.importedAt },
      };
    }
    return { action: 'skip', existingId: same.id };
  }
  const twin = existing.find((e) => isSameRun(e, incoming));
  if (twin) {
    if (better(incoming, twin)) {
      return {
        action: 'replace-track',
        existingId: twin.id,
        merged: {
          ...twin,
          track: incoming.track,
          trackDetail: incoming.trackDetail,
          pointCount: incoming.pointCount,
          bbox: incoming.bbox,
        },
      };
    }
    return { action: 'skip', existingId: twin.id };
  }
  return { action: 'add' };
}
