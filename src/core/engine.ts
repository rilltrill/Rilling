import type {
  Activity,
  ActivityLoops,
  LoopParams,
  ParsedActivity,
  SourceKind,
  Sport,
} from './types';
import { cleanTrack, guessSport, onFoot, type CleanedTrack } from './geo/clean';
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
  if (parsed.sport !== undefined && parsed.sport !== 'ride' && doubted(parsed.sport, cleaned)) {
    // The source says it was on foot, and the recording went at the speed of traffic: a ride (or
    // a drive) recorded under the wrong label. Dropping it would leave the user wondering where
    // it went, and keeping it as a run would let a ride claim ground; it is filed as a ride
    // instead, whole, marked as a guess to be corrected.
    const asRide = cleanTrack(parsed.segments, detail, 'ride', hint);
    if (
      asRide.segments.length &&
      guessFrom(parsed, asRide) === 'ride' &&
      notOnFoot(cleaned, asRide)
    ) {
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
    ...(cleaned.drivenM >= 1 ? { drivenM: Math.round(cleaned.drivenM) } : {}),
    ...(parsed.externalUrl ? { externalUrl: parsed.externalUrl } : {}),
    ...(parsed.hiddenEnds ? { hiddenEnds: parsed.hiddenEnds } : {}),
    ...(parsed.hiddenEnds && parsed.hiddenPart ? { hiddenPart: parsed.hiddenPart } : {}),
  };
}

/**
 * A recording holds a run (or a walk) when it was on the move for this many seconds in one go
 * without ever going faster than a runner might. A ride is that slow where it stops and sets off
 * again, for up to half a minute at a time.
 */
const ON_FOOT_MIN_S = 60;

/**
 * Whether there is any reason to look again at a recording whose source says what it was. For a
 * label that is not on foot there is one only when nothing of it could be kept. On foot, a label
 * is taken at its word as long as there is a run in what is kept: see `notOnFoot`.
 */
function doubted(stated: Sport, kept: CleanedTrack): boolean {
  if (!kept.segments.length) return true;
  return onFoot(stated) && kept.onFootS !== null && kept.onFootS < ON_FOOT_MIN_S;
}

/**
 * Whether a recording labelled as on foot was plainly not: `kept` is what reading it as on foot
 * left of it, `asRide` the whole of it. The label stands whenever a runner could have made the
 * recording, the fastest there are included. It is overruled only when both of these hold:
 *
 *  - There is no run in it: nothing is left, or what is left was never on the move for a minute
 *    in one go at a runner's speed. A run with a drive home has its run, and stays one.
 *  - It was not done on foot: more than half of the way was cut out as driven, or some speed was
 *    kept up for longer than anyone runs it (see BEYOND_RUNNING in the cleaner: half an hour at
 *    2:34 per kilometre or faster, for one).
 *
 * So a ride at a speed some runner could hold for as long stays what the label says, as does a
 * ride that crawled somewhere for a minute, and a session of sprints however fast its repeats.
 * What is given up: a run of less than a minute with a longer drive in the same recording is
 * filed as a ride, and so is one faster than 2:47 per kilometre from the first step to the last
 * with a drive in the same recording.
 */
function notOnFoot(kept: CleanedTrack, asRide: CleanedTrack): boolean {
  if (!kept.segments.length) return true;
  if (kept.onFootS === null || kept.onFootS >= ON_FOOT_MIN_S) return false;
  return asRide.beyondRunning || kept.distanceM < asRide.distanceM / 2;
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
    const found = findLoops(decodeTrack(activity), params, {
      forceClose: !!activity.forceClose,
      ...(activity.hiddenEnds ? { hiddenEnds: activity.hiddenEnds } : {}),
      ...(activity.hiddenEnds && activity.hiddenPart ? { hiddenPart: activity.hiddenPart } : {}),
    });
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
