import type {
  Activity,
  ActivityLoops,
  LoopParams,
  ParsedActivity,
  SourceKind,
  Sport,
} from './types';
import { cleanTrack, guessSport, type CleanedTrack } from './geo/clean';
import { findLoops } from './geo/loops';
import { encodePolyline } from './geo/polyline';
import { CLEANER_VERSION, TRACK_PRECISION, decodeTrack, hashString, loopCacheKey } from './keys';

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
  const hint =
    parsed.distanceM && parsed.distanceM > 0 ? { reportedDistanceM: parsed.distanceM } : {};
  let cleaned = cleanTrack(parsed.segments, detail, parsed.sport, hint);
  let guessed: Sport | undefined;
  if (parsed.sport === undefined) {
    // The speed limits that tell a lift from running depend on the sport. When the source does
    // not state it, guess from a first reading, and read the track again as what it turned out
    // to be: a file that ends up filed as a run must be cleaned as one.
    guessed = guessFrom(parsed, cleaned);
    if (guessed !== 'ride') {
      cleaned = cleanTrack(parsed.segments, detail, guessed, hint);
      if (cleaned.segments.length) guessed = guessFrom(parsed, cleaned);
    }
  }
  let relabelled = false;
  if (!cleaned.segments.length && parsed.sport !== undefined && parsed.sport !== 'ride') {
    // The source says it was on foot, and every stretch of it went at the speed of traffic: a
    // ride (or a drive) recorded under the wrong label. Dropping it would leave the user
    // wondering where it went; it is filed as a ride instead, marked as a guess to be corrected.
    const asRide = cleanTrack(parsed.segments, detail, 'ride', hint);
    if (asRide.segments.length && guessFrom(parsed, asRide) === 'ride') {
      cleaned = asRide;
      guessed = 'ride';
      relabelled = true;
    }
  }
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
  const sport: Sport = relabelled ? 'ride' : (parsed.sport ?? guessed ?? 'run');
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
    sportGuessed: parsed.sport === undefined || relabelled,
    startTime,
    ...(recorded === undefined ? { startApprox: true } : {}),
    distanceM,
    durationS: durationS ?? null,
    track,
    trackDetail: detail,
    pointCount: cleaned.pointCount,
    bbox: cleaned.bbox,
    importedAt: now,
    cleaner: CLEANER_VERSION,
    ...(parsed.externalUrl ? { externalUrl: parsed.externalUrl } : {}),
  };
}

/**
 * The sport a track without a stated one most likely was. Judged on the stretches that were
 * recorded while moving: what was covered during a pause would make a runner look like a rider.
 */
function guessFrom(parsed: ParsedActivity, cleaned: CleanedTrack): Sport {
  const durationS = parsed.durationS ?? cleaned.durationS;
  const stated =
    durationS && durationS >= 60 && parsed.distanceM && parsed.distanceM > 0
      ? parsed.distanceM / durationS
      : null;
  return guessSport(
    cleaned.avgSpeedMps ?? stated,
    durationS ?? null,
    cleaned.peakSpeedMps,
    cleaned.cruiseSpeedMps,
  );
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
      ...(found.wayRoundM !== undefined ? { wayRoundM: found.wayRoundM } : {}),
      ...(found.joins ? { joins: found.joins } : {}),
      ...(found.tooSmallM2 ? { tooSmallM2: found.tooSmallM2 } : {}),
      ...(found.byHandM2 !== undefined ? { byHandM2: found.byHandM2 } : {}),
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
