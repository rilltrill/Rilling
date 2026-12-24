import { haversineM } from '../../core/geo/measure';
import { decodePolyline } from '../../core/geo/polyline';
import { sportFromLabel } from '../../core/parse/sport';
import type { LngLat, ParsedActivity } from '../../core/types';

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

export type Converted = { parsed: ParsedActivity; id: string } | { skip: SkipReason };

/**
 * Strava often trims the first and last stretch of the preview line (the "hide start and end"
 * setting). When the true start AND finish are both this far from the ends of the line (but not
 * absurdly far) they are stitched back on, so a loop that was closed on the road is closed on the
 * map. One end alone is left as it is: a single straight stitch can cut a corner and, with the
 * way back, enclose ground nobody ran around.
 *
 * The same goes for two ends cut by very different amounts (600 m missing at the start, 25 m at
 * the finish): that is one long stitch in all but name. Strava's hiding takes about as much off
 * both ends (a circle round an address, or the same distance at either end), so the two gaps
 * must be of similar size: the longer at most twice the shorter, or no more than SIMILAR_GAP_M
 * apart.
 */
const MIN_REPAIR_M = 20;
const MAX_REPAIR_M = 1800;
const SIMILAR_GAP_M = 150;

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
  if (start && end) {
    const repairable = (gap: number) => gap >= MIN_REPAIR_M && gap <= MAX_REPAIR_M;
    const startGap = haversineM(start, line[0]!);
    const endGap = haversineM(end, line[line.length - 1]!);
    const similar =
      Math.max(startGap, endGap) <= 2 * Math.min(startGap, endGap) ||
      Math.abs(startGap - endGap) <= SIMILAR_GAP_M;
    if (repairable(startGap) && repairable(endGap) && similar) {
      line.unshift(start);
      line.push(end);
    }
  }

  const parsed: ParsedActivity = {
    sourceId: id,
    segments: [{ lat: line.map((p) => p[1]), lng: line.map((p) => p[0]) }],
    externalUrl: `https://www.strava.com/activities/${id}`,
    detail: 'summary',
  };
  // Cut on whole characters: half an emoji shows as a question mark and cannot be encoded.
  if (typeof a.name === 'string' && a.name.trim())
    parsed.name = Array.from(a.name.trim()).slice(0, 200).join('');
  // A treadmill or indoor trainer session can still carry a line (a watch drifting round the
  // living room, a trainer replaying a course). It is not ground covered.
  const sport = a.trainer === true ? 'other' : sportFromLabel(label);
  if (sport) parsed.sport = sport;
  const startTime = typeof a.start_date === 'string' ? Date.parse(a.start_date) : NaN;
  if (Number.isFinite(startTime)) parsed.startTime = startTime;
  if (Number.isFinite(a.distance) && a.distance! > 0) parsed.distanceM = a.distance!;
  const duration = a.moving_time ?? a.elapsed_time;
  if (Number.isFinite(duration) && duration! > 0) parsed.durationS = duration!;
  return { parsed, id };
}
