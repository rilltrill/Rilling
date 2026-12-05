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
/**
 * Without timestamps speed cannot be judged. Such a line (a drawn route, or the simplified preview
 * Strava provides) is continuous by construction, and a long straight road simply has no point
 * along it, so only a hop that no road could explain breaks it.
 */
const MAX_UNTIMED_HOP_M = 20_000;
/** ...except between two segments of a file, which may well be two separate routes. */
const MAX_UNTIMED_SEGMENT_GAP_M = 2500;
/** Samples closer than this to the last kept sample are dropped (GPS shimmer while standing). */
const MIN_STEP_M = 2;
/** Storage simplification tolerance, metres. Invisible at street zoom. */
const STORE_TOLERANCE_M = 1.5;
/** Gaps longer than this are treated as a pause when summing moving time. */
const MAX_MOVING_GAP_S = 120;
/**
 * A piece of track cut off by jumps on both sides that lasts no longer than this is a stray: the
 * receiver sat on a wrong fix for a while. Nobody visits a place for under two minutes by teleport.
 */
const MAX_STRAY_S = 120;
/**
 * A piece at the very start or end of a recording has only one neighbour to be compared with, so
 * it is called a stray only when the longest piece is at least this many times longer.
 */
const EDGE_STRAY_RATIO = 10;
/**
 * A jump of up to this many metres between samples no more than MAX_CORRECTION_GAP_S apart is the
 * receiver correcting itself (it drifted, say under a bridge, and snapped back): the recording
 * never stopped and the runner is where they were, so the route stays in one piece.
 */
const MAX_CORRECTION_M = 400;
const MAX_CORRECTION_GAP_S = 15;

/**
 * Fastest plausible speed in m/s over `dt` seconds. Generous on purpose: this is for spotting GPS
 * teleports and lifts in a car, not for judging the athlete. Across a pause the limit is what can
 * be kept up for minutes, as the crow flies: a sprint is no longer an explanation.
 */
function maxPlausibleSpeed(sport: Sport | undefined, dt: number): number {
  const paused = dt > MAX_MOVING_GAP_S;
  switch (sport) {
    case 'run':
    case 'trail-run':
    case 'walk':
    case 'hike':
      return paused ? 6 : 12;
    default:
      return paused ? 25 : 35;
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
  /** Which segment of the file the sample came from. */
  seg: number;
}

/**
 * Turns raw parser output into a clean track:
 *  - drops impossible coordinates,
 *  - removes GPS strays, whether one sample or a minute of them,
 *  - splits the track where the device really was moved (so no fake straight line can close a
 *    loop), but not where it merely corrected its own position,
 *  - drops shimmer while standing still,
 *  - lightly simplifies for storage.
 */
export function cleanTrack(
  raw: readonly RawSegment[],
  detail: TrackDetail,
  sport?: Sport,
): CleanedTrack {
  let pieces: Sample[][] = [];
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
      return dt <= 0 || d / dt > maxPlausibleSpeed(sport, dt);
    }
    return d > (a.seg === b.seg ? MAX_UNTIMED_HOP_M : MAX_UNTIMED_SEGMENT_GAP_M);
  };

  raw.forEach((seg, segIndex) => {
    const n = Math.min(seg.lat.length, seg.lng.length);
    const times = seg.time && seg.time.length >= n ? seg.time : undefined;
    for (let i = 0; i < n; i++) {
      const lat = seg.lat[i];
      const lng = seg.lng[i];
      if (!validPoint(lat, lng)) continue;
      const tRaw = times ? times[i] : undefined;
      const t = typeof tRaw === 'number' && Number.isFinite(tRaw) ? tRaw : NaN;
      const s: Sample = { p: [lng as number, lat as number], t, seg: segIndex };
      if (Number.isFinite(t) && (startTime === null || t * 1000 < startTime)) startTime = t * 1000;

      const last = current[current.length - 1];
      if (!last) {
        current.push(s);
      } else if (pending) {
        if (!isJump(last, s)) {
          // The track came back: `pending` was a one-sample spike. Drop it.
          pending = null;
          current.push(s);
        } else if (!isJump(pending, s)) {
          // The position really did move: start a new piece at `pending`.
          flush();
          current.push(pending, s);
          pending = null;
        } else {
          // Neither fits; the newest sample becomes the candidate.
          pending = s;
        }
      } else if (isJump(last, s)) {
        pending = s;
      } else {
        current.push(s);
      }
    }
  });
  flush();
  pieces = settle(pieces, isJump);

  // Length and moving time of what is kept, joins included: they are part of the route as drawn.
  let distanceM = 0;
  let movingS = 0;
  let sawTime = false;
  for (const piece of pieces) {
    for (let i = 0; i < piece.length; i++) {
      const s = piece[i]!;
      if (Number.isFinite(s.t)) sawTime = true;
      if (i === 0) continue;
      const before = piece[i - 1]!;
      distanceM += haversineM(before.p, s.p);
      const dt = s.t - before.t;
      if (dt > 0 && dt <= MAX_MOVING_GAP_S) movingS += dt;
    }
  }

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

/**
 * Second look at the pieces the jumps cut the recording into, now that all of it is known.
 *
 * A receiver that loses the plot does one of two things. It sits on a wrong fix for a few seconds
 * and then returns: the short piece in between is a stray, recognisable because the track on
 * either side of it fits together again, and it is thrown away. Or it drifts off smoothly and then
 * snaps back in one step: nothing is thrown away, the two sides are simply joined. A recording
 * may also start or end on a wrong fix; there is nothing to fit that against, so only a piece
 * that is a small fraction of the whole is called a stray there. What is left split is what a
 * jump really means: the device was carried somewhere else.
 */
function settle(pieces: Sample[][], isJump: (a: Sample, b: Sample) => boolean): Sample[][] {
  if (pieces.length < 2) return pieces;
  // (Untimed pieces have no span, compare false below, and are never strays.)
  const spanOf = (piece: Sample[]) => piece[piece.length - 1]!.t - piece[0]!.t;
  const endOf = (piece: Sample[]) => piece[piece.length - 1]!;
  const append = (to: Sample[], piece: Sample[]) => {
    for (const s of piece) to.push(s);
  };

  // 1. Strays in the middle: does a piece carry on from an earlier one once the short pieces
  //    between them (together no longer than MAX_STRAY_S) are taken out?
  const kept: Sample[][] = [];
  for (const piece of pieces) {
    let at = kept.length - 1;
    let straySpan = 0;
    let joined = false;
    while (at >= 1) {
      straySpan += spanOf(kept[at]!);
      if (!(straySpan <= MAX_STRAY_S)) break;
      at--;
      if (!isJump(endOf(kept[at]!), piece[0]!)) {
        kept.length = at + 1;
        append(kept[at]!, piece);
        joined = true;
        break;
      }
    }
    if (!joined) kept.push(piece);
  }

  // 2. A wrong fix at the very start or end.
  let longest = 0;
  for (const piece of kept) longest = Math.max(longest, spanOf(piece) || 0);
  const strayAtEdge = (piece: Sample[]) => {
    const span = spanOf(piece);
    return span <= MAX_STRAY_S && span * EDGE_STRAY_RATIO <= longest;
  };
  if (kept.length > 1 && strayAtEdge(kept[0]!)) kept.shift();
  if (kept.length > 1 && strayAtEdge(kept[kept.length - 1]!)) kept.pop();

  // 3. The receiver correcting itself: a modest jump from one sample to the next.
  const out: Sample[][] = [];
  for (const piece of kept) {
    const before = out[out.length - 1];
    if (before && isCorrection(endOf(before), piece[0]!)) append(before, piece);
    else out.push(piece);
  }
  return out;
}

function isCorrection(a: Sample, b: Sample): boolean {
  const dt = b.t - a.t;
  return dt > 0 && dt <= MAX_CORRECTION_GAP_S && haversineM(a.p, b.p) <= MAX_CORRECTION_M;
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
 * Best guess at the sport when the source does not say. Walking and jogging overlap around
 * 6 km/h; the line is drawn low, at 1.7 m/s, because a walk filed as a run is easy to spot and
 * correct while a jog filed as a walk silently claims nothing. Nobody averages 5 m/s (3:20 per
 * kilometre) for twenty minutes or more outside elite racing, so that is taken for a ride, as is
 * anything faster than 6.5 m/s however short.
 */
export function guessSport(avgSpeedMps: number | null, durationS: number | null = null): Sport {
  if (avgSpeedMps === null) return 'run';
  if (avgSpeedMps < 1.7) return 'walk';
  if (avgSpeedMps >= 6.5) return 'ride';
  if (avgSpeedMps >= 5 && durationS !== null && durationS >= 20 * 60) return 'ride';
  return 'run';
}
