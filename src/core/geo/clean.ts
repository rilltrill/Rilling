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
  /**
   * Speed while moving: the distance and time of the stretches that were recorded on the go,
   * leaving out what was covered while the recording was paused and the time spent standing
   * about. Null without usable timestamps.
   */
  avgSpeedMps: number | null;
  /** The fastest speed that was kept up for about a minute, as the crow flies, or null. */
  peakSpeedMps: number | null;
  /**
   * The speed it went at while it was going: for half of the time it was on the move it went
   * faster than this, for half slower, taken ten seconds at a time. Standing at a crossing and
   * slowing down for it pull the average down, a rider's more than a runner's, and leave this
   * where it is. Null without usable timestamps, and for a recording that stood about for
   * longer than it moved.
   */
  cruiseSpeedMps: number | null;
  /**
   * True when it kept a speed up for longer than any runner does (see BEYOND_RUNNING): that
   * much of it was not done on foot, whatever the source calls it.
   */
  beyondRunning: boolean;
  /**
   * The longest it was on the move in one go without ever going faster than a runner might
   * (RUNNER_MPS), in seconds: the run in a recording that also holds a drive. A ride is that
   * slow where it stops and sets off again, for seconds at a time. Where the positions are too
   * far apart in time to tell, a stretch counts if it could have been run. Null without usable
   * timestamps.
   */
  onFootS: number | null;
  /**
   * Metres of the recording that were cut out as driven: the lift home with the watch still on.
   * Not part of `distanceM`. 0 when nothing was cut.
   */
  drivenM: number;
}

export interface CleanOptions {
  /**
   * The distance the source itself reports for the activity, metres. It tells a straight road in
   * a line without timestamps from a lift during a pause: a lift is not in the reported distance.
   */
  reportedDistanceM?: number;
}

/** A jump only counts as a teleport when it is at least this long (metres). */
const MIN_JUMP_M = 120;
/**
 * Without timestamps speed cannot be judged, and a hop this short is never questioned: a straight
 * road simply has no point along it.
 */
const MIN_UNTIMED_LIFT_M = 2500;
/** ...and one longer than this is no road, whatever else is known. */
const MAX_UNTIMED_HOP_M = 20_000;
/**
 * In between, a line with no reported distance is judged by its own grain. A drawn route of a few
 * corner points has hops of kilometres throughout; in a recording stripped of its times a hop
 * twenty times the usual one is a gap nobody recorded.
 */
const UNTIMED_SPARSE_FACTOR = 20;
/** Two segments of an untimed file further apart than this are two separate routes. */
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
/** How many pieces back a stray is looked for; a real one is a piece or two. */
const MAX_STRAY_PIECES = 8;
/**
 * A piece at the very start or end of a recording has only one neighbour to be compared with, so
 * it is called a stray only when the longest piece is at least this many times longer.
 */
const EDGE_STRAY_RATIO = 10;
/**
 * ...and never when the track next to it passes this close to it within its last (or first) few
 * samples: then the runner was there, and it is the neighbour's end that wandered off.
 */
const ANCHOR_M = 60;
const ANCHOR_SAMPLES = 150;
/**
 * A jump of up to this many metres between samples no more than MAX_CORRECTION_GAP_S apart is the
 * receiver correcting itself (it drifted, say under a bridge, and snapped back): the recording
 * never stopped and the runner is where they were, so the route stays in one piece.
 */
const MAX_CORRECTION_M = 400;
const MAX_CORRECTION_GAP_S = 15;
/**
 * A piece has to get this far, as the crow flies, before it can be said to have been going
 * somewhere at a runner's speed (see `keptGoing`): a few times what a position shimmers by.
 */
const KEPT_GOING_M = 20;
/**
 * Which way a track was heading when it broke off is read over its last seconds: at least
 * HEADING_MIN_S of them, and no more than HEADING_MAX_S.
 */
const HEADING_MIN_S = 10;
const HEADING_MAX_S = 45;
/**
 * Two pieces that head less than this far apart are going the same way. A watch that draws
 * straight on past a corner leaves the runner by more: at a shallower fork it would be a minute
 * and more before the two were a jump apart.
 */
const SAME_WAY_DEG = 45;
/**
 * On foot, a long way covered during a pause at well above the pace of the rest of the recording
 * is a lift (a tram with its waiting time is slower than a sprint, but not than this runner).
 */
const LIFT_MIN_M = 1000;
const LIFT_PACE_FACTOR = 1.5;
const LIFT_FLOOR_MPS = 2.5;
/**
 * Nobody on foot keeps this up as the crow flies: a stretch faster than this for over a minute
 * was driven with the watch still running (the mile world record is run at 7.2 m/s, on a track,
 * which as the crow flies is slower still).
 */
const VEHICLE_MPS = 7;
/** Speed is measured over windows of this length, and has to hold for this long. */
const SPEED_WINDOW_S = 30;
const SUSTAINED_S = 45;

/** Slower than this is standing about (GPS shimmer included), not moving. */
const CRAWL_MPS = 0.5;
/** The speed a recording went at is read off stretches of this many seconds (see `speedProfile`). */
const PROFILE_WINDOW_S = 10;
/** ...leaving out those in which it got nowhere, as the crow flies: slower than this, m/s. */
const GOING_MPS = 1;
/**
 * Up to this speed a stretch may have been run by anybody who runs: 2:47 per kilometre. Faster
 * than that, it is not counted as time on foot for certain (it may still have been).
 */
const RUNNER_MPS = 6;
/**
 * What no runner does: a speed in m/s, and the seconds spent at it or faster in one recording.
 * In a race the world's best hold 6 m/s (2:47 per kilometre) for about an hour, 6.25 for half an
 * hour, 6.5 for 18 minutes, 6.75 for 9, 7 for 5 and 8 m/s for a minute and a half. In a session
 * of repeats with rests they add up to more: some 40 minutes at 6, 30 at 6.25, 20 at 6.5, 12 at
 * 6.75, 9 at 7 and 5 at 8 m/s. Each line leaves room above that. Anybody else is nowhere near.
 */
const BEYOND_RUNNING: readonly (readonly [mps: number, seconds: number])[] = [
  [6, 90 * 60],
  [6.25, 50 * 60],
  [6.5, 30 * 60],
  [6.75, 20 * 60],
  [7, 12 * 60],
  [7.5, 10 * 60],
  [8, 8 * 60],
  [9, 5 * 60],
  [10, 3 * 60],
];

export function onFoot(sport: Sport | undefined): boolean {
  return sport === 'run' || sport === 'trail-run' || sport === 'walk' || sport === 'hike';
}

/**
 * Fastest plausible speed in m/s over `dt` seconds. Generous on purpose: this is for spotting GPS
 * teleports and lifts in a car, not for judging the athlete. The longer the gap, the less a
 * sprint explains it: across a pause the limit is what can be kept up for minutes, as the crow
 * flies.
 */
function maxPlausibleSpeed(sport: Sport | undefined, dt: number): number {
  if (onFoot(sport)) return dt > MAX_MOVING_GAP_S ? 6 : dt > 20 ? 8 : 12;
  return dt > MAX_MOVING_GAP_S ? 25 : 35;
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
  /**
   * When the position this sample repeats was first reported. A receiver that has lost its signal
   * repeats its last position, so what happens next is judged from when it froze, not from the
   * last repeat: the runner had all that time to get where the track turns up again.
   */
  since: number;
  /** Position among the valid samples of the file. */
  i: number;
  /** No timestamps, and the hop that arrives here is one nobody recorded (see markLifts). */
  lift?: boolean;
}

/**
 * The valid samples of a file in order. Timestamps that never advance within a segment (some
 * planners stamp every point with the moment of export) say nothing about speed, so such a
 * segment is read as having none.
 */
function readSamples(raw: readonly RawSegment[]): { samples: Sample[]; startTime: number | null } {
  const samples: Sample[] = [];
  let startTime: number | null = null;
  raw.forEach((seg, segIndex) => {
    const n = Math.min(seg.lat.length, seg.lng.length);
    const times = seg.time && seg.time.length >= n ? seg.time : undefined;
    const from = samples.length;
    let advances = false;
    let lastT = NaN;
    for (let i = 0; i < n; i++) {
      const lat = seg.lat[i];
      const lng = seg.lng[i];
      if (!validPoint(lat, lng)) continue;
      const tRaw = times ? times[i] : undefined;
      const t = typeof tRaw === 'number' && Number.isFinite(tRaw) ? tRaw : NaN;
      if (Number.isFinite(t)) {
        if (startTime === null || t * 1000 < startTime) startTime = t * 1000;
        if (t > lastT) advances = true;
        lastT = t;
      }
      const before = samples.length > from ? samples[samples.length - 1]! : undefined;
      const frozen = before !== undefined && before.p[0] === lng && before.p[1] === lat;
      samples.push({
        p: [lng as number, lat as number],
        t,
        since: frozen && before.since <= t ? before.since : t,
        seg: segIndex,
        i: samples.length,
      });
    }
    if (!advances) {
      for (let k = from; k < samples.length; k++) samples[k]!.t = samples[k]!.since = NaN;
    }
  });
  return { samples, startTime };
}

/**
 * Decide which long hops of a line without timestamps are lifts rather than straight roads.
 *
 * When the source reports a distance, that settles it: a lift taken during a pause is in the line
 * but not in the distance, so the hops that account for the difference are the lifts. Otherwise
 * the line is judged by its own grain (see UNTIMED_SPARSE_FACTOR).
 */
function markLifts(samples: Sample[], reportedDistanceM: number | undefined): void {
  const candidates: { at: number; d: number }[] = [];
  const lengths: number[] = [];
  let total = 0;
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1]!;
    const b = samples[i]!;
    if (a.seg !== b.seg) continue;
    const d = haversineM(a.p, b.p);
    const untimed = !(Number.isFinite(a.t) && Number.isFinite(b.t));
    if (untimed && d > MAX_UNTIMED_HOP_M) {
      b.lift = true;
      continue;
    }
    total += d;
    if (!untimed) continue;
    if (d > 0) lengths.push(d);
    if (d > MIN_UNTIMED_LIFT_M) candidates.push({ at: i, d });
  }
  if (!candidates.length) return;

  if (reportedDistanceM !== undefined && reportedDistanceM > 0) {
    const excess = total - reportedDistanceM;
    if (excess <= 0) return;
    // The set of hops whose combined length best explains the excess; none, if that is closest.
    candidates.sort((x, y) => y.d - x.d);
    const few = candidates.slice(0, 12);
    let best = 0;
    let bestError = excess;
    for (let mask = 1; mask < 1 << few.length; mask++) {
      let sum = 0;
      for (let k = 0; k < few.length; k++) if (mask & (1 << k)) sum += few[k]!.d;
      const error = Math.abs(sum - excess);
      if (error < bestError) {
        best = mask;
        bestError = error;
      }
    }
    for (let k = 0; k < few.length; k++) if (best & (1 << k)) samples[few[k]!.at]!.lift = true;
    return;
  }

  lengths.sort((x, y) => x - y);
  const usual = lengths[lengths.length >> 1] ?? 0;
  for (const hop of candidates) {
    if (hop.d > UNTIMED_SPARSE_FACTOR * usual) samples[hop.at]!.lift = true;
  }
}

/** The speed of the recording while it was moving, m/s, or null when there is too little to go on. */
function movingPace(samples: readonly Sample[]): number | null {
  let distance = 0;
  let time = 0;
  for (let i = 1; i < samples.length; i++) {
    const dt = samples[i]!.t - samples[i - 1]!.t;
    if (!(dt > 0 && dt <= MAX_MOVING_GAP_S)) continue;
    const d = haversineM(samples[i - 1]!.p, samples[i]!.p);
    // Standing at a crossing is not pace, and neither is a teleport.
    if (d / dt < CRAWL_MPS || d / dt > 12) continue;
    distance += d;
    time += dt;
  }
  return time >= 60 ? distance / time : null;
}

/**
 * Turns raw parser output into a clean track:
 *  - drops impossible coordinates,
 *  - removes GPS strays, whether one sample or a minute of them,
 *  - splits the track where the device really was moved (so no fake straight line can close a
 *    loop), but not where it merely corrected its own position,
 *  - on foot, cuts out a stretch that was plainly driven with the recording still running,
 *  - drops shimmer while standing still,
 *  - lightly simplifies for storage.
 */
export function cleanTrack(
  raw: readonly RawSegment[],
  detail: TrackDetail,
  sport?: Sport,
  options: CleanOptions = {},
): CleanedTrack {
  const { samples, startTime } = readSamples(raw);
  markLifts(samples, options.reportedDistanceM);
  const foot = onFoot(sport);
  const pace = foot ? movingPace(samples) : null;
  // What this recording could cover between two samples, as the crow flies: well above its own
  // pace on foot, and for anything else whatever a vehicle keeps up.
  const reachMps =
    pace !== null
      ? Math.max(LIFT_FLOOR_MPS, LIFT_PACE_FACTOR * pace)
      : maxPlausibleSpeed(sport, MAX_MOVING_GAP_S + 1);

  const isJump = (a: Sample, b: Sample): boolean => {
    const d = haversineM(a.p, b.p);
    if (Number.isFinite(a.t) && Number.isFinite(b.t)) {
      if (d < MIN_JUMP_M) return false;
      const dt = b.t - Math.min(a.since, a.t);
      if (dt <= 0) return true;
      const speed = d / dt;
      if (speed > maxPlausibleSpeed(sport, dt)) return true;
      return (
        pace !== null &&
        dt > MAX_MOVING_GAP_S &&
        d >= LIFT_MIN_M &&
        speed > Math.max(LIFT_FLOOR_MPS, LIFT_PACE_FACTOR * pace)
      );
    }
    if (a.seg !== b.seg) return d > MAX_UNTIMED_SEGMENT_GAP_M;
    // Neighbours in the file: decided for the line as a whole. Otherwise (a point was skipped):
    if (b.i === a.i + 1) return b.lift === true;
    return d > MIN_UNTIMED_LIFT_M;
  };

  // All raw segments are read as one stream: a segment boundary in a file usually just marks a
  // pause, and whether the route is continuous across it is decided by the same jump test as
  // everywhere else.
  let pieces: Sample[][] = [];
  let current: Sample[] = [];
  /** A sample that looked like a teleport; we wait one more sample to see if it was a spike. */
  let pending: Sample | null = null;
  const flush = () => {
    if (current.length >= 2) pieces.push(current);
    current = [];
  };
  for (const s of samples) {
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
  flush();
  pieces = settle(pieces, isJump, reachMps);

  const speeds = pieces.map(windowSpeeds);
  let drivenM = 0;
  if (foot) {
    const whole = wayM(pieces);
    pieces = cutDriven(pieces, speeds);
    drivenM = Math.max(0, whole - wayM(pieces));
  }
  let peak = 0;
  for (const sustained of speeds) {
    if (sustained) for (const v of sustained) if (v > peak) peak = v;
  }

  // Length and moving time of what is kept, joins included: they are part of the route as drawn.
  let distanceM = 0;
  let movingS = 0;
  let paceM = 0;
  let paceS = 0;
  let sawTime = false;
  for (const piece of pieces) {
    for (let i = 0; i < piece.length; i++) {
      const s = piece[i]!;
      if (Number.isFinite(s.t)) sawTime = true;
      if (i === 0) continue;
      const before = piece[i - 1]!;
      const d = haversineM(before.p, s.p);
      distanceM += d;
      const dt = s.t - before.t;
      if (dt > 0 && dt <= MAX_MOVING_GAP_S) {
        movingS += dt;
        // Speed is judged on the go: waiting at a crossing with the watch running is not pace.
        if (d / dt >= CRAWL_MPS) {
          paceS += dt;
          paceM += d;
        }
      }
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
  const avgSpeedMps = paceS >= 60 && paceM > 0 ? paceM / paceS : null;
  const profile = speedProfile(pieces);

  return {
    segments,
    distanceM: segments.length ? distanceM : 0,
    durationS,
    startTime,
    pointCount,
    bbox: bboxOfPoints(segments),
    avgSpeedMps,
    peakSpeedMps: peak > 0 ? peak : null,
    cruiseSpeedMps: profile.cruiseMps,
    beyondRunning: profile.beyondRunning,
    onFootS: profile.onFootS,
    drivenM,
  };
}

/** The way along all the pieces, from sample to sample, in metres. */
function wayM(pieces: readonly Sample[][]): number {
  let sum = 0;
  for (const piece of pieces) {
    for (let i = 1; i < piece.length; i++) sum += haversineM(piece[i - 1]!.p, piece[i]!.p);
  }
  return sum;
}

/**
 * How fast a recording went, read off every PROFILE_WINDOW_S of it along the route (so a bend
 * or a lap of a track counts very nearly in full): the speed it was above for half of the time it
 * was going, whether any speed was kept up for longer than a runner could, and the longest it
 * went in one go at no more than a runner's speed.
 */
function speedProfile(pieces: readonly Sample[][]): {
  cruiseMps: number | null;
  beyondRunning: boolean;
  onFootS: number | null;
} {
  const BIN = 0.05;
  const secondsAt = new Float64Array(Math.ceil(25 / BIN) + 1);
  const secondsFrom = BEYOND_RUNNING.map(() => 0);
  let watched = 0;
  let going = 0;
  let onFootS = 0;
  let timed = false;
  for (const piece of pieces) {
    const n = piece.length;
    if (n < 2 || !Number.isFinite(piece[0]!.t) || !Number.isFinite(piece[n - 1]!.t)) continue;
    timed = true;
    let j = 0;
    let half = 0;
    /** Time on the move since this piece began or last went faster than a runner. */
    let calm = 0;
    for (let i = 0; i < n - 1; i++) {
      if (j < i) j = i;
      while (j < n - 1 && piece[j]!.t - piece[i]!.t < PROFILE_WINDOW_S) j++;
      const dt = piece[j]!.t - piece[i]!.t;
      if (dt > 2 * PROFILE_WINDOW_S) {
        // A hole: a pause, or a log with more than twenty seconds between its positions. How
        // fast it went in there cannot be read. That it may have been on foot can: it got
        // somewhere, and no faster than a runner as the crow flies.
        if (j === i + 1) {
          const crow = haversineM(piece[i]!.p, piece[j]!.p) / dt;
          if (crow >= RUNNER_MPS) calm = 0;
          else if (crow >= GOING_MPS) {
            calm += dt;
            if (calm > onFootS) onFootS = calm;
          }
        }
        continue;
      }
      if (dt < PROFILE_WINDOW_S) continue;
      // Measured in two strides, by way of the sample halfway: from sample to sample every
      // shimmer of the position would add to the way, and make a noisy recording a fast one.
      if (half < i) half = i;
      while (half < j && piece[half]!.t - piece[i]!.t < dt / 2) half++;
      const way = haversineM(piece[i]!.p, piece[half]!.p) + haversineM(piece[half]!.p, piece[j]!.p);
      const speed = way / dt;
      if (speed >= RUNNER_MPS) calm = 0;
      // The stretch stands for the time until the next one begins.
      const lasts = piece[i + 1]!.t - piece[i]!.t;
      if (!(lasts > 0)) continue;
      watched += lasts;
      // Standing still, the position shimmers and adds up to a walk along the route: whether
      // anyone got anywhere is told as the crow flies.
      if (haversineM(piece[i]!.p, piece[j]!.p) < GOING_MPS * dt) continue;
      secondsAt[Math.min(secondsAt.length - 1, Math.floor(speed / BIN))]! += lasts;
      going += lasts;
      BEYOND_RUNNING.forEach(([mps], k) => {
        if (speed >= mps) secondsFrom[k]! += lasts;
      });
      if (speed < RUNNER_MPS) {
        calm += lasts;
        if (calm > onFootS) onFootS = calm;
      }
    }
  }
  let cruiseMps: number | null = null;
  // Somebody who stands for longer than they move is not on the way somewhere: repeats on a
  // track, with rests. The speed of the repeats says little about what the recording was.
  if (going >= 60 && going >= watched / 2) {
    let below = 0;
    for (let b = 0; b < secondsAt.length; b++) {
      const here = secondsAt[b]!;
      if (below + here >= going / 2) {
        cruiseMps = (b + (here > 0 ? (going / 2 - below) / here : 0)) * BIN;
        break;
      }
      below += here;
    }
  }
  return {
    cruiseMps,
    beyondRunning: BEYOND_RUNNING.some(([, limit], k) => secondsFrom[k]! >= limit),
    onFootS: timed ? onFootS : null,
  };
}

/**
 * Second look at the pieces the jumps cut the recording into, now that all of it is known.
 *
 * A receiver that loses the plot does one of two things. It sits on a wrong fix for a while and
 * then returns: the piece in between is a stray, recognisable because the track on either side of
 * it fits together again, and it is thrown away. Or it drifts off smoothly and then snaps back in
 * one step: nothing is thrown away, the two sides are simply joined. A recording may also start
 * or end on a wrong fix; there is nothing beyond it to fit that against, so a short piece there
 * that is a small fraction of the whole is called a stray unless something speaks for it: the
 * track next to it plainly went wrong, or the runner could have run from one to the other and the
 * piece brings the recording back towards its other end. What is left split is what a jump really
 * means: the device was carried somewhere else.
 */
function settle(
  pieces: Sample[][],
  isJump: (a: Sample, b: Sample) => boolean,
  reachMps: number,
): Sample[][] {
  if (pieces.length < 2) return pieces;
  const endOf = (piece: Sample[]) => piece[piece.length - 1]!;
  const append = <T>(to: T[], items: readonly T[]) => {
    for (const item of items) to.push(item);
  };

  // 1. Strays in the middle: does a piece carry on from an earlier one once the pieces between
  //    them are taken out? Those may together last MAX_STRAY_S; a fix that never moved from its
  //    wrong spot is a stray however long it sat there (nobody stands still by teleport).
  const kept: Sample[][] = [];
  for (const piece of pieces) {
    let at = kept.length - 1;
    let straySpan = 0;
    let joined = false;
    for (let steps = 0; at >= 1 && steps < MAX_STRAY_PIECES; steps++) {
      const between = kept[at]!;
      const span = spanOf(between);
      if (!(span >= 0)) break;
      if (!stoodStill(between)) straySpan += span;
      if (straySpan > MAX_STRAY_S) break;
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

  // 2. A stray with a jump on one side only: the fix wanders off step by step and snaps back,
  //    or jumps away and glides back. The track then returns, by teleport, to where it was a
  //    moment ago, and the stretch in between is taken out.
  // 3. Failing that, the receiver correcting itself: a modest jump from one sample to the next,
  //    after drifting off or standing still while the runner ran on. Nothing is taken out; the
  //    two sides are joined.
  //    Both come before the edges are judged, so that the true first or last minute of a run is
  //    not taken for a stray because the receiver wandered off just before or after it. But a
  //    short piece at the very start or end is as likely a wrong fix as the truth, and is not
  //    joined on trust: see `believed` and `mend`.
  const doubtful = doubtfulEnds(kept, reachMps);
  const out: Sample[][] = [];
  for (const piece of kept) {
    const before = out[out.length - 1];
    if (before && mend(before, piece, doubtful)) continue;
    if (
      before &&
      isCorrection(endOf(before), piece[0]!) &&
      believed(before, piece, doubtful, reachMps)
    ) {
      append(before, piece);
    } else {
      out.push(piece);
    }
  }

  // 4. A wrong fix at the very start or end. It can arrive in steps (a stale position, then a
  //    nearer one, then the right one), so the test is repeated within the same two minutes.
  //    (A minute of real running cut off by a lift goes the same way. That costs a short line
  //    on the map; keeping a wrong fix that moved along with the runner would cost the loop.)
  let longest = 0;
  for (const piece of out) longest = Math.max(longest, spanOf(piece) || 0);
  const stray = (piece: Sample[], budget: number) => edgeStray(piece, budget, longest);
  let budget = MAX_STRAY_S;
  while (out.length > 1 && stray(out[0]!, budget) && !anchored(out[0]!, out[1]!, true, reachMps)) {
    budget -= spanOf(out[0]!);
    out.shift();
  }
  budget = MAX_STRAY_S;
  while (
    out.length > 1 &&
    stray(lastOf(out), budget) &&
    !anchored(lastOf(out), out[out.length - 2]!, false, reachMps)
  ) {
    budget -= spanOf(lastOf(out));
    out.pop();
  }
  return out;
}

function lastOf<T>(list: T[]): T {
  return list[list.length - 1]!;
}

/** How long a piece lasted, seconds. (Untimed pieces have none, compare false, and are never strays.) */
function spanOf(piece: readonly Sample[]): number {
  return piece[piece.length - 1]!.t - piece[0]!.t;
}

/** Short enough, and a small enough part of the recording, to be a wrong fix at one of its ends. */
function edgeStray(piece: readonly Sample[], budget: number, longest: number): boolean {
  const span = spanOf(piece);
  return longest > 0 && span <= budget && span * EDGE_STRAY_RATIO <= longest;
}

/**
 * The pieces at the start and at the end of a recording that the rule for its edges (step 4 of
 * `settle`) would throw away if nothing were joined to them, each with the other end of the
 * recording to judge it by: where the route ends without the doubtful pieces there, for a piece at
 * the start, and where it begins, for a piece at the end.
 */
function doubtfulEnds(pieces: readonly Sample[][], reachMps: number): DoubtfulEnds {
  const leading = new Map<Sample[], Sample>();
  const trailing = new Map<Sample[], Sample>();
  let longest = 0;
  for (const piece of pieces) longest = Math.max(longest, spanOf(piece) || 0);
  // The part between the pieces short enough to be in doubt. (The longest piece never is.)
  let first = 0;
  let last = pieces.length - 1;
  for (let budget = MAX_STRAY_S; first < last; first++) {
    if (!edgeStray(pieces[first]!, budget, longest)) break;
    budget -= spanOf(pieces[first]!);
  }
  for (let budget = MAX_STRAY_S; last > first; last--) {
    if (!edgeStray(pieces[last]!, budget, longest)) break;
    budget -= spanOf(pieces[last]!);
  }
  const begins = pieces[first]![0]!;
  const ends = lastOf(pieces[last]!);
  for (let i = 0; i < first && !anchored(pieces[i]!, pieces[i + 1]!, true, reachMps); i++) {
    leading.set(pieces[i]!, ends);
  }
  for (let i = pieces.length - 1; i > last; i--) {
    if (anchored(pieces[i]!, pieces[i - 1]!, false, reachMps)) break;
    trailing.set(pieces[i]!, begins);
  }
  return { leading, trailing };
}

interface DoubtfulEnds {
  leading: Map<Sample[], Sample>;
  trailing: Map<Sample[], Sample>;
}

/**
 * May `next` be joined onto `before` as a correction of the receiver? Between two pieces in the
 * middle of a recording, always. A doubtful piece at its very start or end is as likely a wrong
 * fix, and joining one on moves the end of the route to a place the runner never was: the route
 * then no longer ends where it began, and the loop is lost. So such a piece is joined only when
 * both of these hold.
 *
 *  - The runner could have run from one piece to the other (see `ranOn`).
 *  - It brings the two ends of the recording nearer together. A run mostly ends where it began; a
 *    position that hung at the front door while the runner set off is where the run will end,
 *    and a wrong fix has no reason to be.
 *
 * The receiver is taken to have been lost for no longer than the doubtful piece lasts, with one
 * exception, at the very end (see `foundAgain`): the watch drew straight on past the last corner
 * for a minute and found the runner again a few seconds before they stopped. Those seconds are
 * short, but a wrong fix does not run for home.
 */
function believed(
  before: Sample[],
  next: Sample[],
  doubtful: DoubtfulEnds,
  reachMps: number,
): boolean {
  const ends = doubtful.leading.get(before);
  const begins = doubtful.trailing.get(next);
  if (ends === undefined && begins === undefined) return true;
  if (ends !== undefined && !nearer(ends, before[0]!, next[0]!)) return false;
  if (begins !== undefined && !nearer(begins, lastOf(next), lastOf(before))) return false;
  // (A piece that is in doubt itself is nothing to find the runner again after.)
  const found =
    begins !== undefined && !doubtful.trailing.has(before) && foundAgain(before, next, reachMps);
  return ranOn(before, next, reachMps, found);
}

/**
 * Did the watch draw on in a wrong direction at the end of `before` and then find the runner
 * again at `next`? Yes when `next` is somebody on their way at a runner's speed (see `keptGoing`)
 * and `before` was on its way like that too when it broke off (see `drewOn`), to somewhere else:
 * the two head more than SAME_WAY_DEG apart.
 *
 * A position that is out by the same distance for the last seconds of a run is the other thing
 * that moves like a runner. It moves exactly as the runner does, so it sets off the way the track
 * was heading before the jump, and it is not believed.
 */
function foundAgain(before: readonly Sample[], next: readonly Sample[], reachMps: number): boolean {
  const way = keptGoing(next, reachMps);
  if (way === null) return false;
  const was = drewOn(before, reachMps);
  if (was === null) return false;
  // Which way `next` sets off, and which way it gets in the end.
  const first = next[0]!;
  for (const s of next) {
    if (s.t > way.t) break;
    if (s.t - first.t >= HEADING_MIN_S && haversineM(first.p, s.p) >= KEPT_GOING_M) {
      if (sameWay(was, heading(first.p, s.p))) return false;
      break;
    }
  }
  return !sameWay(was, heading(first.p, way.p));
}

/**
 * Which way a track was heading when it broke off, if it was on its way at a runner's speed
 * then (the speeds of `keptGoing`): read over its last seconds, far enough back to have got
 * somewhere. Null for a track that stood there at the end or crept along, and for one whose last
 * seconds hold a jump that was joined up: neither is a watch drawing on.
 */
function drewOn(before: readonly Sample[], reachMps: number): [number, number] | null {
  const end = before[before.length - 1]!;
  for (let k = before.length - 2; k >= 0; k--) {
    const s = before[k]!;
    const span = end.t - s.t;
    if (!(span <= HEADING_MAX_S)) return null;
    const step = haversineM(s.p, before[k + 1]!.p);
    if (step >= MIN_JUMP_M && step > reachMps * (before[k + 1]!.t - s.t)) return null;
    const way = haversineM(s.p, end.p);
    if (span >= HEADING_MIN_S && way >= KEPT_GOING_M) {
      return way >= (reachMps / 2) * span && way <= reachMps * span ? heading(s.p, end.p) : null;
    }
  }
  return null;
}

/** Do two headings (see `heading`) lie less than SAME_WAY_DEG apart? */
function sameWay(a: readonly [number, number], b: readonly [number, number]): boolean {
  const cos = (a[0] * b[0] + a[1] * b[1]) / (Math.hypot(a[0], a[1]) * Math.hypot(b[0], b[1]));
  return cos > Math.cos((SAME_WAY_DEG * Math.PI) / 180);
}

/** The way from `a` to `b` as metres east and north: near enough over a few hundred metres. */
function heading(a: LngLat, b: LngLat): [number, number] {
  return [(b[0] - a[0]) * Math.cos((a[1] * Math.PI) / 180), b[1] - a[1]];
}

/**
 * Is this piece somebody on their way at a runner's speed? As the crow flies it gets somewhere
 * (KEPT_GOING_M) at between half of `reachMps` and all of it, which on foot is from three quarters
 * of the pace of the recording to one and a half times it, and halfway through its time it is
 * about halfway there. A fix that sits in a wrong place does none of that, one that slides away
 * is slower, and one that sits in two places is nowhere near halfway at half time.
 *
 * A runner who has arrived stands there for some seconds before the recording is stopped, or
 * walks the last few steps. So the end of the piece may be left out of this, for as long as it
 * stays within KEPT_GOING_M of where the piece ends. Returns the last sample of the part that
 * was on its way, or null.
 */
function keptGoing(piece: readonly Sample[], reachMps: number): Sample | null {
  const end = piece[piece.length - 1]!;
  let arrived = piece.length - 1;
  while (arrived > 0 && haversineM(piece[arrived - 1]!.p, end.p) <= KEPT_GOING_M) arrived--;
  for (let last = piece.length - 1; last >= arrived && last >= 1; last--) {
    if (onItsWay(piece, last, reachMps)) return piece[last]!;
  }
  return null;
}

/** `keptGoing` for the samples of a piece up to and including `to`. */
function onItsWay(piece: readonly Sample[], to: number, reachMps: number): boolean {
  const first = piece[0]!;
  const last = piece[to]!;
  const span = last.t - first.t;
  const way = haversineM(first.p, last.p);
  if (!(span > 0) || way < KEPT_GOING_M) return false;
  if (way < (reachMps / 2) * span || way > reachMps * span) return false;
  let mid = 0;
  while (piece[mid]!.t - first.t < span / 2) mid++;
  const half = piece[mid]!;
  const share = (half.t - first.t) / span;
  // (Two samples, or a hole in the middle, show nothing of how it got there.)
  if (share > 0.75) return false;
  return (
    Math.abs(haversineM(first.p, half.p) - share * way) <= way / 4 &&
    Math.abs(haversineM(half.p, last.p) - (1 - share) * way) <= way / 4
  );
}

/**
 * Could the runner have got from `before` to the start of `next` on foot, although the two are a
 * jump apart? Yes when the receiver may have lost them for the last stretch of `before`: it hung
 * where it was or drew on in the wrong direction, and the runner ran on meanwhile. Then some
 * sample of `before` is a place they could have left for the start of `next` in the time between,
 * at `reachMps` as the crow flies. A wrong fix that sits a few hundred metres away for a few
 * seconds does not pass: nobody gets there, or back from there, that fast.
 *
 * The stretch the receiver is taken to have been lost for is the shorter story here too: it may
 * not outlast `next`, unless the caller has a reason to believe `next` anyway (`mayOutlast`).
 */
function ranOn(
  before: readonly Sample[],
  next: readonly Sample[],
  reachMps: number,
  mayOutlast = false,
): boolean {
  const end = before[before.length - 1]!;
  const first = next[0]!;
  const nextSpan = next[next.length - 1]!.t - first.t;
  for (let k = before.length - 1; k >= 0; k--) {
    const from = before[k]!;
    const lost = end.t - from.t;
    if (!(lost <= MAX_STRAY_S && (mayOutlast || lost <= nextSpan))) break;
    if (haversineM(from.p, first.p) <= reachMps * (first.t - from.t)) return true;
  }
  return false;
}

/** True when a piece never left a circle one jump wide. */
function stoodStill(piece: readonly Sample[]): boolean {
  let west = Infinity;
  let east = -Infinity;
  let south = Infinity;
  let north = -Infinity;
  for (const { p } of piece) {
    if (p[0] < west) west = p[0];
    if (p[0] > east) east = p[0];
    if (p[1] < south) south = p[1];
    if (p[1] > north) north = p[1];
  }
  return haversineM([west, south], [east, north]) <= MIN_JUMP_M;
}

/**
 * Is the piece at the edge of a recording somewhere the runner really was? Yes when the track
 * next to it was within ANCHOR_M of it close to where the two meet, and from there went off to
 * the jump faster than the runner could have: the jump between them is then the neighbour's end
 * wandering off (a wrong fix that slid away, say), not this piece being in the wrong place.
 *
 * A neighbour that ran there at its own pace proves nothing. The runner was at that spot a minute
 * ago and has run on since; a fix that lands on it now is as wrong as one that lands anywhere
 * else.
 */
function anchored(
  edge: readonly Sample[],
  neighbour: readonly Sample[],
  edgeIsFirst: boolean,
  reachMps: number,
): boolean {
  const inner = edgeIsFirst ? edge[edge.length - 1]! : edge[0]!;
  const facing = edgeIsFirst ? neighbour[0]! : neighbour[neighbour.length - 1]!;
  const from = edgeIsFirst ? 0 : Math.max(0, neighbour.length - ANCHOR_SAMPLES);
  const to = edgeIsFirst ? Math.min(neighbour.length, ANCHOR_SAMPLES) : neighbour.length;
  for (let k = from; k < to; k++) {
    const s = neighbour[k]!;
    if (haversineM(inner.p, s.p) > ANCHOR_M) continue;
    if (haversineM(s.p, facing.p) > reachMps * Math.abs(facing.t - s.t)) return true;
  }
  return false;
}

/**
 * Join `next` onto `before` when one of them holds a short stray at the place they meet: either
 * `next` starts within ANCHOR_M of where `before` was up to MAX_STRAY_S before its end (the end of
 * `before` is the stray), or `next` comes back that close to the end of `before` within its first
 * MAX_STRAY_S (its beginning is). Nothing real leaves a place and is back there by teleport.
 *
 * The stretch taken out has to be the shorter story: it must not outlast the piece on the other
 * side of the jump, or that piece (two samples of a wrong fix, say, that the route happens to
 * pass later) would be the likelier stray. When that piece is a doubtful one at the very start or
 * end, with no track beyond it to bear it out, shorter is not enough: a wrong fix that sits for
 * a minute where the runner was half a minute ago would pass. The stretch taken out must then be
 * shorter by as much as an edge stray is (EDGE_STRAY_RATIO), or keeping the piece must bring the
 * two ends of the recording nearer together (see `believed`).
 */
function mend(before: Sample[], next: Sample[], doubtful: DoubtfulEnds): boolean {
  const end = before[before.length - 1]!;
  const first = next[0]!;
  const nextSpan = next[next.length - 1]!.t - first.t;
  const begins = doubtful.trailing.get(next);
  for (let k = before.length - 2; k >= 0 && before.length - 1 - k <= ANCHOR_SAMPLES; k--) {
    const tailSpan = end.t - before[k + 1]!.t;
    if (!(tailSpan <= MAX_STRAY_S && tailSpan <= nextSpan)) break;
    if (haversineM(before[k]!.p, first.p) > ANCHOR_M) continue;
    if (
      begins !== undefined &&
      tailSpan * EDGE_STRAY_RATIO > nextSpan &&
      !nearer(begins, lastOf(next), end)
    ) {
      break;
    }
    before.length = k + 1;
    for (const s of next) before.push(s);
    return true;
  }
  const beforeSpan = end.t - before[0]!.t;
  const ends = doubtful.leading.get(before);
  for (let k = 1; k < next.length && k <= ANCHOR_SAMPLES; k++) {
    const headSpan = next[k - 1]!.t - first.t;
    if (!(headSpan <= MAX_STRAY_S && headSpan <= beforeSpan)) break;
    if (haversineM(end.p, next[k]!.p) > ANCHOR_M) continue;
    if (
      ends !== undefined &&
      headSpan * EDGE_STRAY_RATIO > beforeSpan &&
      !nearer(ends, before[0]!, first)
    ) {
      break;
    }
    for (let i = k; i < next.length; i++) before.push(next[i]!);
    return true;
  }
  return false;
}

/** Is `a` nearer to `to` than `b` is? */
function nearer(to: Sample, a: Sample, b: Sample): boolean {
  return haversineM(to.p, a.p) < haversineM(to.p, b.p);
}

function isCorrection(a: Sample, b: Sample): boolean {
  const dt = b.t - a.t;
  return dt > 0 && dt <= MAX_CORRECTION_GAP_S && haversineM(a.p, b.p) <= MAX_CORRECTION_M;
}

/**
 * For each sample of a piece, the speed that was kept up from there: the slowest
 * SPEED_WINDOW_S-window (as the crow flies) among those starting in the next SUSTAINED_S. One
 * jump of the receiver makes a few windows fast, never three quarters of a minute of them. Null
 * for a piece without timestamps.
 */
function windowSpeeds(piece: readonly Sample[]): Float64Array | null {
  const n = piece.length;
  if (n < 3 || !Number.isFinite(piece[0]!.t) || !Number.isFinite(piece[n - 1]!.t)) return null;
  const window = new Float64Array(n);
  let j = 0;
  for (let i = 0; i < n; i++) {
    if (j < i) j = i;
    while (j < n - 1 && piece[j]!.t - piece[i]!.t < SPEED_WINDOW_S) j++;
    const dt = piece[j]!.t - piece[i]!.t;
    // A window with a hole in it (a pause) says nothing about how fast anyone went.
    window[i] =
      dt >= SPEED_WINDOW_S && dt <= 2 * SPEED_WINDOW_S
        ? haversineM(piece[i]!.p, piece[j]!.p) / dt
        : 0;
  }
  const sustained = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let slowest = window[i]!;
    let k = i;
    while (slowest > 0 && k < n - 1 && piece[k]!.t - piece[i]!.t < SUSTAINED_S) {
      k++;
      if (window[k]! < slowest) slowest = window[k]!;
    }
    sustained[i] = piece[k]!.t - piece[i]!.t >= SUSTAINED_S ? slowest : 0;
  }
  return sustained;
}

/**
 * Cut out of each piece what was driven: from the first sample that began a sustained fast
 * stretch to the end of the last fast window. What is left on either side stays, as two pieces,
 * so the drive draws no line and encloses nothing.
 */
function cutDriven(pieces: Sample[][], speeds: (Float64Array | null)[]): Sample[][] {
  const out: Sample[][] = [];
  pieces.forEach((piece, index) => {
    const sustained = speeds[index];
    let driven: Uint8Array | null = null;
    if (sustained) {
      for (let i = 0; i < piece.length; i++) {
        if (sustained[i]! <= VEHICLE_MPS) continue;
        driven ??= new Uint8Array(piece.length);
        const until = piece[i]!.t + SUSTAINED_S + SPEED_WINDOW_S;
        for (let k = i; k < piece.length && piece[k]!.t <= until; k++) driven[k] = 1;
      }
    }
    if (!driven) {
      out.push(piece);
      return;
    }
    let run: Sample[] = [];
    for (let i = 0; i < piece.length; i++) {
      if (!driven[i]) {
        run.push(piece[i]!);
      } else {
        if (run.length >= 2) out.push(run);
        run = [];
      }
    }
    if (run.length >= 2) out.push(run);
  });
  return out;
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
 * correct while a jog filed as a walk silently claims nothing. At the other end average speed
 * alone cannot tell a town ride from a fast runner (a 33-minute 10 km is 5 m/s), so the fastest
 * minute decides where it is known: no runner holds 8.5 m/s for a minute, most rides do somewhere.
 * Without that, only a pace nobody runs for twenty minutes (about 3:00 per kilometre) is taken for a
 * ride, as is anything faster than 6.5 m/s however short.
 *
 * A fast runner is steady; a ride through town stands at every other crossing and takes a while
 * to get going again, which makes its average a runner's. So where the speed between the stops
 * is known (`cruiseSpeedMps`), it is what these lines are held against: a recording that goes
 * 22 km/h whenever it goes is a ride, whatever its stops make of the average. A runner who does
 * 5.4 m/s goes 5.4 m/s, and is still a runner.
 */
export function guessSport(
  avgSpeedMps: number | null,
  durationS: number | null = null,
  peakSpeedMps: number | null = null,
  cruiseSpeedMps: number | null = null,
): Sport {
  if (avgSpeedMps === null) return 'run';
  if (avgSpeedMps < 1.7) return 'walk';
  const going = Math.max(avgSpeedMps, cruiseSpeedMps ?? 0);
  if (going >= 6.5) return 'ride';
  // (Below 15 km/h a fast minute is more likely a lift in a car during a run than a ride.)
  if (going >= 4.2 && peakSpeedMps !== null && peakSpeedMps >= 8.5) return 'ride';
  if (going >= 5.5 && durationS !== null && durationS >= 20 * 60) return 'ride';
  return 'run';
}
