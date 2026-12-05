import type { BBox, LngLat, RawSegment, Sport, TrackDetail } from '../types';
import { bboxOfPoints, haversineM, makeLocalProjection, simplifyXY } from './measure';

/** A track after validation, glitch removal and light simplification. */
export interface CleanedTrack {
  /** Each segment has at least two points. Segments are in chronological order. */
  segments: LngLat[][];
  /** Length along the recorded samples (before simplification), metres. */
  distanceM: number;
  /** Time spent moving (gaps longer than two minutes excluded), or null without timestamps. */
  durationS: number | null;
  /** Epoch milliseconds of the first valid sample, or null without timestamps. */
  startTime: number | null;
  pointCount: number;
  bbox: BBox | null;
  /** distanceM / durationS when both are known and sensible. */
  avgSpeedMps: number | null;
}

/** A jump only counts as a teleport when it is at least this long (metres). */
const MIN_JUMP_M = 120;
/** Without timestamps we cannot judge speed; only split on hops no runner's route would contain. */
const MAX_UNTIMED_HOP_M = 2500;
/** Samples closer than this to the last kept sample are dropped (GPS shimmer while standing). */
const MIN_STEP_M = 2;
/** Storage simplification tolerance, metres. Invisible at street zoom. */
const STORE_TOLERANCE_M = 1.5;
/** Gaps longer than this are treated as a pause when summing moving time. */
const MAX_MOVING_GAP_S = 120;

function maxPlausibleSpeed(sport: Sport | undefined): number {
  // m/s. Generous on purpose: this is for spotting GPS teleports, not for judging the athlete.
  switch (sport) {
    case 'run':
    case 'trail-run':
    case 'walk':
    case 'hike':
      return 12;
    default:
      return 35;
  }
}

function validPoint(lat: number | undefined, lng: number | undefined): boolean {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lng) <= 180 &&
    // "Null island": what many devices write before they have a fix.
    !(Math.abs(lat) < 1e-9 && Math.abs(lng) < 1e-9)
  );
}

interface Sample {
  p: LngLat;
  /** epoch seconds, NaN when unknown */
  t: number;
}

/**
 * Turns raw parser output into a clean track:
 *  - drops impossible coordinates,
 *  - removes single-sample GPS spikes,
 *  - splits the track where the device teleported (so no fake straight line can close a loop),
 *  - drops shimmer while standing still,
 *  - lightly simplifies for storage.
 */
export function cleanTrack(
  raw: readonly RawSegment[],
  detail: TrackDetail,
  sport?: Sport,
): CleanedTrack {
  const vmax = maxPlausibleSpeed(sport);
  const pieces: Sample[][] = [];
  let distanceM = 0;
  let movingS = 0;
  let sawTime = false;
  let startTime: number | null = null;

  // All raw segments are read as one stream: a segment boundary in a file usually just marks a
  // pause, and whether the route is continuous across it is decided by the same jump test as
  // everywhere else.
  let current: Sample[] = [];
  /** A sample that looked like a teleport; we wait one more sample to see if it was a spike. */
  let pending: Sample | null = null;

  const flush = () => {
    if (current.length >= 2) pieces.push(current);
    current = [];
  };

  const isJump = (a: Sample, b: Sample): boolean => {
    const d = haversineM(a.p, b.p);
    if (Number.isFinite(a.t) && Number.isFinite(b.t)) {
      if (d < MIN_JUMP_M) return false;
      const dt = b.t - a.t;
      return dt <= 0 || d / dt > vmax;
    }
    return d > MAX_UNTIMED_HOP_M;
  };

  const accept = (s: Sample) => {
    const last = current[current.length - 1];
    if (last) {
      distanceM += haversineM(last.p, s.p);
      if (Number.isFinite(last.t) && Number.isFinite(s.t)) {
        const dt = s.t - last.t;
        if (dt > 0 && dt <= MAX_MOVING_GAP_S) movingS += dt;
      }
    }
    current.push(s);
  };

  for (const seg of raw) {
    const n = Math.min(seg.lat.length, seg.lng.length);
    const times = seg.time && seg.time.length >= n ? seg.time : undefined;
    for (let i = 0; i < n; i++) {
      const lat = seg.lat[i];
      const lng = seg.lng[i];
      if (!validPoint(lat, lng)) continue;
      const tRaw = times ? times[i] : undefined;
      const t = typeof tRaw === 'number' && Number.isFinite(tRaw) ? tRaw : NaN;
      const s: Sample = { p: [lng as number, lat as number], t };
      if (Number.isFinite(t)) {
        sawTime = true;
        if (startTime === null || t * 1000 < startTime) startTime = t * 1000;
      }

      const last = current[current.length - 1];
      if (!last) {
        accept(s);
      } else if (pending) {
        if (!isJump(last, s)) {
          // The track came back: `pending` was a one-sample spike. Drop it.
          pending = null;
          accept(s);
        } else if (!isJump(pending, s)) {
          // The track really did move: start a new piece at `pending`.
          flush();
          accept(pending);
          accept(s);
          pending = null;
        } else {
          // Neither fits; the newest sample becomes the candidate.
          pending = s;
        }
      } else if (isJump(last, s)) {
        pending = s;
      } else {
        accept(s);
      }
    }
  }
  flush();

  const segments: LngLat[][] = [];
  for (const piece of pieces) {
    const thinned = detail === 'full' ? thin(piece.map((s) => s.p)) : piece.map((s) => s.p);
    const simplified = detail === 'full' ? simplifyForStorage(thinned) : dropRepeats(thinned);
    if (simplified.length >= 2) segments.push(simplified);
  }

  let pointCount = 0;
  for (const s of segments) pointCount += s.length;
  const durationS = sawTime && movingS > 0 ? movingS : null;
  const avgSpeedMps = durationS && durationS >= 60 && distanceM > 0 ? distanceM / durationS : null;

  return {
    segments,
    distanceM: segments.length ? distanceM : 0,
    durationS,
    startTime,
    pointCount,
    bbox: bboxOfPoints(segments),
    avgSpeedMps,
  };
}

/** Drop samples within MIN_STEP_M of the previously kept one, always keeping the last sample. */
function thin(points: LngLat[]): LngLat[] {
  if (points.length <= 2) return points;
  const out: LngLat[] = [points[0]!];
  for (let i = 1; i < points.length - 1; i++) {
    if (haversineM(out[out.length - 1]!, points[i]!) >= MIN_STEP_M) out.push(points[i]!);
  }
  out.push(points[points.length - 1]!);
  return out;
}

function dropRepeats(points: LngLat[]): LngLat[] {
  const out: LngLat[] = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (!last || last[0] !== p[0] || last[1] !== p[1]) out.push(p);
  }
  return out;
}

function simplifyForStorage(points: LngLat[]): LngLat[] {
  if (points.length <= 2) return dropRepeats(points);
  const proj = makeLocalProjection(points[0]!);
  // The flat projection is only trustworthy near its origin, so simplify long tracks in chunks.
  const CHUNK = 2000;
  const out: LngLat[] = [];
  for (let start = 0; start < points.length - 1; start += CHUNK - 1) {
    const chunk = points.slice(start, Math.min(points.length, start + CHUNK));
    const p = chunk.length && start > 0 ? makeLocalProjection(chunk[0]!) : proj;
    const keep = simplifyXY(
      chunk.map((q) => p.toXY(q)),
      STORE_TOLERANCE_M,
    );
    for (let k = out.length ? 1 : 0; k < keep.length; k++) out.push(chunk[keep[k]!]!);
  }
  return dropRepeats(out);
}

/**
 * Best guess at the sport when the source does not say. Thresholds: brisk walking tops out around
 * 2 m/s (7 km/h); sustained running faster than 6.5 m/s (23 km/h) is beyond world-record
 * marathon pace, so it is almost certainly a ride.
 */
export function guessSport(avgSpeedMps: number | null): Sport {
  if (avgSpeedMps === null) return 'run';
  if (avgSpeedMps < 2) return 'walk';
  if (avgSpeedMps < 6.5) return 'run';
  return 'ride';
}
