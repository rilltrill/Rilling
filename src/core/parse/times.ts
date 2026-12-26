import type { ParsedActivity, RawSegment } from '../types';

/*
 * Which of the times in a file say when something happened?
 *
 * Every format has room for times, and every writer fills it with something. A watch writes the
 * time it got from the satellites. A route planner stamps every point with the moment of export,
 * or with 1 January 1970 (the zero of most computer clocks), or with a made-up schedule that
 * starts there. A damaged file holds whatever the damage left: one flipped bit turns 2025 into
 * 1025. Only the first of these is the time of a recording, and a route dated by any of the
 * others would be filed under a day on which nobody ran it.
 *
 * This is the one place that tells them apart, for every parser. A time counts as recorded when
 * it lies in a believable range and when the times of the track move forward along it. A track
 * that fails is still imported: its points lose their times (so that nothing judges speed by
 * them), and it is handed on as a route without a date, at most with the day its file was written
 * as an approximate place in the history.
 */

/**
 * Nothing was recorded before this. The first GPS receivers one could carry went on sale around
 * 1989, and the satellites only covered the whole day from 1993.
 */
export const EARLIEST_RECORDING_MS = Date.UTC(1990, 0, 1);

/**
 * How far ahead of this device's clock a time may lie and still be believed: enough for a clock
 * that is off by a little and for any confusion of time zones, not enough for a damaged year.
 */
export const FUTURE_SLACK_MS = 2 * 24 * 3600 * 1000;

/**
 * A start the file states (the `<Id>` of a TCX activity, the session of a FIT file) is only taken
 * over the track's own first time when the two are within this of each other. Further apart, one
 * of them is wrong, and it is the single stated value rather than the thousands of samples: a
 * watch whose clock was not set yet when the activity began, or one damaged digit.
 */
const MAX_START_DISAGREEMENT_MS = 24 * 3600 * 1000;

/** True when `ms` (epoch milliseconds) can be the time of a recording, seen from `nowMs`. */
export function isRecordingTimeMs(
  ms: number | undefined,
  nowMs: number = Date.now(),
): ms is number {
  // Written so that NaN fails: every comparison with it is false.
  return ms !== undefined && ms >= EARLIEST_RECORDING_MS && ms <= nowMs + FUTURE_SLACK_MS;
}

export interface TrackTimes {
  /** Some point of the track came with a time, believable or not. */
  hadTimes: boolean;
  /** The times that were kept move forward along the track: this is a recording. */
  advancing: boolean;
  /** Epoch ms of the first point that kept its time; undefined when no point did. */
  startMs: number | undefined;
  /**
   * Epoch ms of the first point time in the believable range, whether it was kept or not: for a
   * track whose points all carry the moment of export, that moment.
   */
  firstStatedMs: number | undefined;
}

/**
 * Removes, in place, the point times of `segments` that cannot be those of a recording, and says
 * what is left.
 *
 * - A segment with any time outside the believable range loses all of its times: `time` is all or
 *   nothing by contract, and a clock that was wrong once is not trusted for the rest.
 * - If the believable times do not move forward (every point stamped with the same moment, or a
 *   track written back to front), all segments lose their times. "Forward" is judged by majority,
 *   from one believable time to the next: real recordings contain the odd repeated or
 *   out-of-order second. The step from the last point of one segment to the first of the next
 *   counts like any other: a recording cut into segments of a single point each (some converters
 *   wrap every point in a track of its own) moves forward nowhere else.
 * - A time that cannot be real is passed over in this, like a point without a time: the others
 *   of its segment still show whether the file is a recording. One damaged time (a logger that
 *   stamps its first fix with 1980, a flipped bit) costs a run the times of that segment, not
 *   its date.
 *
 * `loose` holds the times of segments that could not keep them because some point had none (one
 * list per such segment, the times of its other points in order). There is nothing to remove from
 * them, but they are judged like the others: a track whose every point but one carries the moment
 * of export is no more a recording than one where every point does.
 */
export function keepRecordedTimes(
  segments: readonly RawSegment[],
  nowMs: number = Date.now(),
  loose: readonly (readonly number[])[] = [],
): TrackTimes {
  const earliestS = EARLIEST_RECORDING_MS / 1000;
  const latestS = (nowMs + FUTURE_SLACK_MS) / 1000;
  let hadTimes = false;
  let firstStatedS: number | undefined;
  let forward = 0;
  let backward = 0;
  /** The believable time seen last, while the lists follow one another along the track. */
  let previousS: number | undefined;

  /** Takes the times of one segment into account; false when one of them is not believable. */
  const judge = (time: readonly number[]): boolean => {
    if (time.length > 0) hadTimes = true;
    let believable = true;
    for (let i = 0; i < time.length; i++) {
      const t = time[i] as number;
      // Written so that NaN fails too.
      if (!(t >= earliestS && t <= latestS)) {
        believable = false;
        continue;
      }
      firstStatedS ??= t;
      // One step along the track: from the believable time before this one, wherever that was.
      if (previousS !== undefined) {
        if (t > previousS) forward++;
        else if (t < previousS) backward++;
      }
      previousS = t;
    }
    return believable;
  };

  for (const segment of segments) {
    if (segment.time && !judge(segment.time)) delete segment.time;
  }
  // Where the loose lists lay among the segments is not known: they only follow each other.
  previousS = undefined;
  for (const time of loose) judge(time);

  const advancing = forward > 0 && forward > backward;
  let startS: number | undefined;
  for (const segment of segments) {
    if (!segment.time) continue;
    if (!advancing) delete segment.time;
    else startS ??= segment.time[0];
  }
  return {
    hadTimes,
    advancing,
    startMs: startS === undefined ? undefined : startS * 1000,
    firstStatedMs: firstStatedS === undefined ? undefined : firstStatedS * 1000,
  };
}

export interface StartCandidates {
  /**
   * What the file states as the start of the activity (epoch ms), most trusted first. Entries
   * that are undefined or NaN are passed over.
   */
  stated?: readonly (number | undefined)[];
  /** When the FILE was written, if it says so (epoch ms). Only ever a stand-in for the start. */
  written?: number | undefined;
  /**
   * The point times (epoch seconds) of segments that could not keep them, one list per segment:
   * see `keepRecordedTimes`.
   */
  loose?: readonly (readonly number[])[];
}

/**
 * Settles what a freshly parsed activity says about time: strips point times that are not those of
 * a recording (see `keepRecordedTimes`) and sets `startTime` and `startApprox`, replacing whatever
 * the activity held there.
 *
 * - A track whose times move forward is a recording. It starts at the first stated start that is
 *   believable and agrees with the track to within a day, else at its own first time (the first
 *   believable time of a point, where no segment could keep its times).
 * - A track without any times says nothing against what the file states, so a believable stated
 *   start is taken as it is (a TCX activity's `<Id>` is its start by definition). A track of
 *   which only some points have a time is judged by those: it has times.
 * - A track whose times were there but are not believable gets no exact start at all. The first
 *   believable time found (stated, the file's own date, a point's) is handed on as approximate:
 *   good for a place in the history, never for recognising the run. Failing that, no start: the
 *   engine then files the route under the moment it was imported.
 */
export function settleTimes(
  activity: ParsedActivity,
  candidates: StartCandidates = {},
  nowMs: number = Date.now(),
): void {
  const real = (ms: number | undefined): ms is number => isRecordingTimeMs(ms, nowMs);
  const track = keepRecordedTimes(activity.segments, nowMs, candidates.loose);
  const stated = (candidates.stated ?? []).filter(real);
  delete activity.startTime;
  delete activity.startApprox;

  if (track.advancing || !track.hadTimes) {
    const trackStart = track.advancing ? track.startMs : undefined;
    const exact =
      stated.find(
        (ms) => trackStart === undefined || Math.abs(ms - trackStart) <= MAX_START_DISAGREEMENT_MS,
      ) ??
      trackStart ??
      // No segment kept its times and nothing believable is stated: the first believable time
      // of a point, in a track that is a recording all the same.
      (track.advancing ? track.firstStatedMs : undefined);
    if (exact !== undefined) {
      activity.startTime = Math.round(exact);
      return;
    }
  }
  const standIn = [...stated, candidates.written, track.firstStatedMs].find(real);
  if (standIn !== undefined) {
    activity.startTime = Math.round(standIn);
    activity.startApprox = true;
  }
}
