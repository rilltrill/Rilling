import type {
  Activity,
  ActivityLoops,
  LoopParams,
  ParsedActivity,
  SourceKind,
  Sport,
} from './types';
import { cleanTrack, guessSport } from './geo/clean';
import { findLoops } from './geo/loops';
import { encodePolyline } from './geo/polyline';
import { TRACK_PRECISION, decodeTrack, hashString, loopCacheKey } from './keys';

export * from './keys';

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
  // A recorded start: stated by the source, or the time of the first sample. Failing that, the
  // date of the file or the moment of import stands in, for ordering only.
  const recorded = parsed.startApprox
    ? undefined
    : (parsed.startTime ?? cleaned.startTime ?? undefined);
  const startTime = recorded ?? parsed.startTime ?? now;
  const durationS = parsed.durationS ?? cleaned.durationS;
  const distanceM = parsed.distanceM && parsed.distanceM > 0 ? parsed.distanceM : cleaned.distanceM;
  const speed =
    durationS && durationS >= 60 && distanceM > 0 ? distanceM / durationS : cleaned.avgSpeedMps;
  const sport: Sport = parsed.sport ?? guessSport(speed, durationS ?? null);
  // No id from the source: derive one from the content so re-importing the same file is a no-op.
  // The start is part of it only when it was recorded; a stand-in changes from import to import.
  const content = hashString(track.join('|'));
  const sourceId =
    parsed.sourceId ??
    (recorded === undefined
      ? `route-${content}-${hashString(`~${track.join('|')}`)}`
      : `${Math.round(startTime / 1000).toString(36)}-${content}`);

  return {
    id: `${source}:${sourceId}`,
    source,
    sourceId,
    // "Evening run" would only describe the hour of the import.
    name: parsed.name?.trim() || (recorded === undefined ? 'Route' : defaultName(sport, startTime)),
    sport,
    sportGuessed: parsed.sport === undefined,
    startTime,
    ...(recorded === undefined ? { startApprox: true } : {}),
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
    hour < 5
      ? 'Night'
      : hour < 12
        ? 'Morning'
        : hour < 17
          ? 'Afternoon'
          : hour < 21
            ? 'Evening'
            : 'Night';
  return `${part} ${SPORT_NOUN[sport].toLowerCase()}`;
}

/** Find the loops of one activity. Never throws: a geometry failure yields "no loops". */
export function computeLoops(activity: Activity, params: LoopParams): ActivityLoops {
  const key = loopCacheKey(activity, params);
  try {
    const found = findLoops(decodeTrack(activity), params, { forceClose: !!activity.forceClose });
    return {
      activityId: activity.id,
      key,
      polygons: found.polygons,
      areasM2: found.areasM2,
      areaM2: found.areasM2.reduce((a, b) => a + b, 0),
      endGapM: found.endGapM,
      bridge: found.bridge,
      ...(found.unjoined ? { unjoined: found.unjoined } : {}),
      ...(found.tooSmallM2 ? { tooSmallM2: found.tooSmallM2 } : {}),
    };
  } catch (err) {
    console.warn(`Loop detection failed for ${activity.id}`, err);
    return {
      activityId: activity.id,
      key,
      polygons: [],
      areasM2: [],
      areaM2: 0,
      endGapM: 0,
      bridge: null,
    };
  }
}
