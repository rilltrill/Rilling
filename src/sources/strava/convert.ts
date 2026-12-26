import { haversineM } from '../../core/geo/measure';
import { decodePolyline } from '../../core/geo/polyline';
import { sportFromLabel } from '../../core/parse/sport';
import type { HiddenEnds, HiddenPart, LngLat, ParsedActivity } from '../../core/types';

/** The fields of Strava's "SummaryActivity" that this app reads. Everything is optional: trust nothing. */
export interface StravaActivity {
  id?: number;
  id_str?: string;
  name?: string;
  sport_type?: string;
  /** Deprecated by Strava in favour of `sport_type`, still sent. */
  type?: string;
  /** ISO 8601, UTC. */
  start_date?: string;
  /** metres */
  distance?: number;
  /** seconds */
  moving_time?: number;
  elapsed_time?: number;
  /** Recorded on a treadmill or trainer. */
  trainer?: boolean;
  /** Typed in by hand, no recording. */
  manual?: boolean;
  /** [lat, lng]; null or an empty array when there is no GPS. */
  start_latlng?: number[] | null;
  end_latlng?: number[] | null;
  map?: { summary_polyline?: string | null } | null;
}

export type SkipReason = 'no-id' | 'no-route' | 'virtual';

export type Converted =
  | {
      parsed: ParsedActivity;
      id: string;
      /**
       * The line does not reach the start or the finish Strava reports (see HIDDEN_END_M). Which
       * of the two goes with the run itself, as `parsed.hiddenEnds`.
       */
      hiddenEnd: boolean;
    }
  | { skip: SkipReason };

/**
 * Strava can leave the first and last stretch of a run out of the preview line (the "hide start
 * and end" settings, a hidden area round an address) and still say where the run began and
 * ended. The line is taken as it comes and nothing is added to it. A straight line from the true
 * start to where the route comes into view can cut a corner and, with the way back, fence in
 * ground nobody ran round, and nothing in the list tells a loop with hidden ends from an
 * out-and-back with hidden ends: the two gaps look the same. Ends that are near each other are
 * joined by the loop finder under its own rules, where a straight line can stand for what is
 * missing between them, and a run can be closed by hand on its card.
 *
 * What is noticed is that an end is missing: the start or the finish Strava reports lies this
 * far or further from the end of the line. (A metre or two is the rounding of the format.) The
 * run is stored with that knowledge, because an end of the line that is not an end of the run
 * says nothing about where the runner stopped: the loop finder joins no such run to a street it
 * seems to stop short of. And the sync counts such runs, so that the Strava section can say what
 * to do about them.
 *
 * What else the list says of the missing part goes with the run too (`hiddenPart`): how far the
 * run's own start and finish are apart, and whether the distance Strava reports leaves more
 * unaccounted for than the shortest way through those two places needs. The loop finder joins
 * the two ends of the line to each other only when a straight line can stand for what is
 * missing, and both of these speak against it: a run that stopped far from where it began is
 * not closed, and a hidden part much longer than it need be goes somewhere the line knows
 * nothing of (back down the hill the visible part came up, say).
 */
const HIDDEN_END_M = 20;

/**
 * The share of the reported distance by which it may exceed the length of the line without that
 * meaning anything: the line is a simplified preview, and corners cut by it are metres lost.
 */
const DISTANCE_SLACK = 0.1;

/** See `HiddenPart`. `start` and `end` are the places Strava reports, where it reports them. */
function hiddenPartOf(
  line: LngLat[],
  start: LngLat | null,
  end: LngLat | null,
  distance: number | undefined,
): HiddenPart {
  const first = line[0]!;
  const last = line[line.length - 1]!;
  const began = start ?? first;
  const stopped = end ?? last;
  const endsApart = haversineM(stopped, began);
  let wanders = 0;
  if (distance !== undefined) {
    let length = 0;
    for (let i = 1; i < line.length; i++) length += haversineM(line[i - 1]!, line[i]!);
    const least = haversineM(last, stopped) + endsApart + haversineM(began, first);
    wanders = Math.max(0, distance - length - least - DISTANCE_SLACK * distance);
  }
  return { endsApartM: Math.round(endsApart), wandersM: Math.round(wanders) };
}

function point(latlng: number[] | null | undefined): LngLat | null {
  if (!Array.isArray(latlng) || latlng.length < 2) return null;
  const [lat, lng] = latlng as [number, number];
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180)
    return null;
  if (lat === 0 && lng === 0) return null;
  return [lng, lat];
}

/** Turn one entry of `GET /athlete/activities` into what the engine ingests. */
export function convertStravaActivity(a: StravaActivity): Converted {
  if (!a || typeof a !== 'object') return { skip: 'no-id' };
  // A number too large to be exact has already lost digits; it would name some other activity.
  const id =
    typeof a.id_str === 'string' && a.id_str
      ? a.id_str
      : typeof a.id === 'number' && Number.isSafeInteger(a.id)
        ? String(a.id)
        : '';
  if (!/^\d+$/.test(id)) return { skip: 'no-id' };
  const label = a.sport_type || a.type || '';
  // Virtual runs and rides are drawn on game maps laid over real islands: not ground you covered.
  if (/^virtual/i.test(label)) return { skip: 'virtual' };

  const encoded = a.map?.summary_polyline;
  const line = typeof encoded === 'string' && encoded ? decodePolyline(encoded, 5) : [];
  if (line.length < 2) return { skip: 'no-route' };

  const start = point(a.start_latlng);
  const end = point(a.end_latlng);
  const hiddenStart = start !== null && haversineM(start, line[0]!) >= HIDDEN_END_M;
  const hiddenFinish = end !== null && haversineM(end, line[line.length - 1]!) >= HIDDEN_END_M;
  const hiddenEnds: HiddenEnds | undefined =
    hiddenStart && hiddenFinish
      ? 'both'
      : hiddenStart
        ? 'start'
        : hiddenFinish
          ? 'finish'
          : undefined;

  const parsed: ParsedActivity = {
    sourceId: id,
    segments: [{ lat: line.map((p) => p[1]), lng: line.map((p) => p[0]) }],
    externalUrl: `https://www.strava.com/activities/${id}`,
    detail: 'summary',
  };
  const distance = Number.isFinite(a.distance) && a.distance! > 0 ? a.distance! : undefined;
  if (hiddenEnds) {
    parsed.hiddenEnds = hiddenEnds;
    parsed.hiddenPart = hiddenPartOf(line, start, end, distance);
  }
  // Cut on whole characters: half an emoji shows as a question mark and cannot be encoded.
  if (typeof a.name === 'string' && a.name.trim())
    parsed.name = Array.from(a.name.trim()).slice(0, 200).join('');
  // A treadmill or indoor trainer session can still carry a line (a watch drifting round the
  // living room, a trainer replaying a course). It is not ground covered.
  const sport = a.trainer === true ? 'other' : sportFromLabel(label);
  if (sport) parsed.sport = sport;
  const startTime = typeof a.start_date === 'string' ? Date.parse(a.start_date) : NaN;
  if (Number.isFinite(startTime)) parsed.startTime = startTime;
  if (distance !== undefined) parsed.distanceM = distance;
  const duration = a.moving_time ?? a.elapsed_time;
  if (Number.isFinite(duration) && duration! > 0) parsed.durationS = duration!;
  return { parsed, id, hiddenEnd: hiddenEnds !== undefined };
}
