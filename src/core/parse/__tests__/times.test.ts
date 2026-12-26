import { describe, expect, it, vi } from 'vitest';
import type { ParsedActivity, RawSegment } from '../../types';
import {
  EARLIEST_RECORDING_MS,
  FUTURE_SLACK_MS,
  isRecordingTimeMs,
  keepRecordedTimes,
  settleTimes,
} from '../times';

// On a busy machine a test here can take many times longer than usual, so the limit on how long
// a test may run is a generous one. A test that hangs still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

/** The moment these tests are "run at": passed in, so that nothing depends on the real clock. */
const NOW = Date.UTC(2026, 11, 5, 9, 0, 0);
const DAY = 24 * 3600 * 1000;
/** A morning well in the past, epoch seconds. */
const RUN_S = Date.UTC(2024, 4, 1, 6, 30, 0) / 1000;

function segment(times: readonly number[] | undefined, points = times?.length ?? 3): RawSegment {
  const lat = Array.from({ length: points }, (_, i) => 48 + i * 0.001);
  const lng = Array.from({ length: points }, (_, i) => 11 + i * 0.001);
  return times ? { lat, lng, time: [...times] } : { lat, lng };
}

function activity(...segments: RawSegment[]): ParsedActivity {
  return { segments, detail: 'full' };
}

describe('isRecordingTimeMs', () => {
  it('accepts anything from 1990 to two days after now', () => {
    expect(isRecordingTimeMs(EARLIEST_RECORDING_MS, NOW)).toBe(true);
    expect(isRecordingTimeMs(Date.UTC(2009, 5, 1), NOW)).toBe(true);
    expect(isRecordingTimeMs(NOW, NOW)).toBe(true);
    expect(isRecordingTimeMs(NOW + FUTURE_SLACK_MS, NOW)).toBe(true);
  });

  it('refuses the zero of computer clocks, damaged years and the future', () => {
    expect(isRecordingTimeMs(0, NOW)).toBe(false); // 1970-01-01
    expect(isRecordingTimeMs(EARLIEST_RECORDING_MS - 1, NOW)).toBe(false);
    expect(isRecordingTimeMs(Date.UTC(1025, 4, 1), NOW)).toBe(false);
    expect(isRecordingTimeMs(-62_135_596_800_000, NOW)).toBe(false); // year 1
    expect(isRecordingTimeMs(NOW + FUTURE_SLACK_MS + 1, NOW)).toBe(false);
    expect(isRecordingTimeMs(Date.UTC(9999, 0, 1), NOW)).toBe(false);
  });

  it('refuses what is not a time at all', () => {
    for (const bad of [undefined, NaN, Infinity, -Infinity]) {
      expect(isRecordingTimeMs(bad, NOW), String(bad)).toBe(false);
    }
  });

  it('goes by the clock of the device when no moment is given', () => {
    expect(isRecordingTimeMs(Date.now())).toBe(true);
    expect(isRecordingTimeMs(Date.now() + 10 * DAY)).toBe(false);
  });
});

describe('keepRecordedTimes', () => {
  it('keeps the times of a recording as they are', () => {
    const seg = segment([RUN_S, RUN_S + 1, RUN_S + 2.5]);
    expect(keepRecordedTimes([seg], NOW)).toEqual({
      hadTimes: true,
      advancing: true,
      startMs: RUN_S * 1000,
      firstStatedMs: RUN_S * 1000,
    });
    expect(seg.time).toEqual([RUN_S, RUN_S + 1, RUN_S + 2.5]);
  });

  it('has nothing to say about a track without times', () => {
    const seg = segment(undefined);
    expect(keepRecordedTimes([seg], NOW)).toEqual({
      hadTimes: false,
      advancing: false,
      startMs: undefined,
      firstStatedMs: undefined,
    });
    expect(seg).not.toHaveProperty('time');
  });

  it('strips times that stand still: every point stamped with the moment of export', () => {
    const a = segment([RUN_S, RUN_S, RUN_S, RUN_S]);
    const b = segment([RUN_S, RUN_S]);
    const verdict = keepRecordedTimes([a, b], NOW);
    expect(verdict).toEqual({
      hadTimes: true,
      advancing: false,
      startMs: undefined,
      firstStatedMs: RUN_S * 1000,
    });
    expect(a).not.toHaveProperty('time');
    expect(b).not.toHaveProperty('time');
    // The points themselves are untouched.
    expect(a.lat).toHaveLength(4);
  });

  it('strips times that run backwards: a track written back to front', () => {
    const seg = segment([RUN_S + 30, RUN_S + 20, RUN_S + 10, RUN_S]);
    expect(keepRecordedTimes([seg], NOW).advancing).toBe(false);
    expect(seg).not.toHaveProperty('time');
  });

  it('forgives a recording the odd repeated or out-of-order second', () => {
    const times = [0, 1, 1, 2, 3, 2.5, 4, 5, 6, 6, 7].map((t) => RUN_S + t);
    const seg = segment(times);
    expect(keepRecordedTimes([seg], NOW).advancing).toBe(true);
    expect(seg.time).toEqual(times);
  });

  it.each([
    ['1970, as planners write it', [0, 60, 120]],
    ['a schedule that starts in 1970', [3600, 3660, 3720]],
    ['the year 1025', [Date.UTC(1025, 4, 1) / 1000, Date.UTC(1025, 4, 1) / 1000 + 5]],
    ['next month', [(NOW + 30 * DAY) / 1000, (NOW + 30 * DAY) / 1000 + 5]],
  ])('strips every time of a segment holding %s', (_what, times) => {
    const seg = segment(times);
    const verdict = keepRecordedTimes([seg], NOW);
    expect(verdict.hadTimes).toBe(true);
    expect(verdict.advancing).toBe(false);
    expect(verdict.startMs).toBeUndefined();
    expect(seg).not.toHaveProperty('time');
  });

  it.each([
    ['one time that is not a number', [RUN_S, NaN, RUN_S + 2]],
    ['one damaged year among good times', [RUN_S, RUN_S + 1, RUN_S - 1000 * 365 * 86_400]],
    ['a first fix stamped 1980, before the clock was set', [315_964_800, RUN_S, RUN_S + 3]],
    ['a last time far in the future', [RUN_S, RUN_S + 3, (NOW + 30 * DAY) / 1000]],
  ])('strips every time of a segment holding %s, and still sees a recording', (_what, times) => {
    // The clock was wrong once, so nothing may judge speed by the times of this segment. The
    // others still move forward: the file is a recording, and keeps its date.
    const seg = segment(times);
    expect(keepRecordedTimes([seg], NOW)).toEqual({
      hadTimes: true,
      advancing: true,
      startMs: undefined,
      firstStatedMs: RUN_S * 1000,
    });
    expect(seg).not.toHaveProperty('time');
  });

  it('is not talked into a recording by one damaged time among stamps', () => {
    // A planner's stamp on every point, one of them damaged: passing the damaged one over
    // leaves nothing that moves.
    const seg = segment([RUN_S, 0, RUN_S, RUN_S]);
    expect(keepRecordedTimes([seg], NOW).advancing).toBe(false);
    expect(seg).not.toHaveProperty('time');
    // The step is taken across the damaged time, from the one before it to the one after.
    const back = segment([RUN_S + 9, 0, RUN_S + 5, NaN, RUN_S]);
    expect(keepRecordedTimes([back], NOW).advancing).toBe(false);
  });

  it('judges the range segment by segment, and forward movement for the file as a whole', () => {
    const damaged = segment([RUN_S, RUN_S + 1, 0]);
    const good = segment([RUN_S + 60, RUN_S + 61, RUN_S + 62]);
    const single = segment([RUN_S + 120]);
    const verdict = keepRecordedTimes([damaged, good, single], NOW);
    expect(damaged).not.toHaveProperty('time');
    expect(good.time).toEqual([RUN_S + 60, RUN_S + 61, RUN_S + 62]);
    // One point cannot move forward on its own, but it belongs to a recording that does.
    expect(single.time).toEqual([RUN_S + 120]);
    expect(verdict).toEqual({
      hadTimes: true,
      advancing: true,
      // The start is that of the first segment that kept its times...
      startMs: (RUN_S + 60) * 1000,
      // ...while the first believable time of the file was in the segment that lost them.
      firstStatedMs: RUN_S * 1000,
    });
  });

  it('counts the step from one segment into the next: a recording of one-point segments', () => {
    // Every point in a segment of its own, as some converters write a track. No two points of
    // one segment exist to compare, and still the times move forward along the track.
    const recording = [0, 5, 10, 15, 20].map((t) => segment([RUN_S + t]));
    const verdict = keepRecordedTimes(recording, NOW);
    expect(verdict).toEqual({
      hadTimes: true,
      advancing: true,
      startMs: RUN_S * 1000,
      firstStatedMs: RUN_S * 1000,
    });
    expect(recording.map((seg) => seg.time)).toEqual([0, 5, 10, 15, 20].map((t) => [RUN_S + t]));

    // The same cut of a route that stands still, or that was written back to front, is no
    // recording: nothing moves forward between its segments either.
    const standing = [0, 0, 0, 0].map(() => segment([RUN_S]));
    expect(keepRecordedTimes(standing, NOW).advancing).toBe(false);
    expect(standing.every((seg) => !('time' in seg))).toBe(true);
    const reversed = [20, 15, 10, 5, 0].map((t) => segment([RUN_S + t]));
    expect(keepRecordedTimes(reversed, NOW).advancing).toBe(false);
    expect(reversed.every((seg) => !('time' in seg))).toBe(true);
  });

  it('steps across a segment whose times are not believable, and across one without times', () => {
    const before = segment([RUN_S]);
    const damaged = segment([0]);
    const untimed = segment(undefined, 2);
    const after = segment([RUN_S + 60]);
    expect(keepRecordedTimes([before, damaged, untimed, after], NOW).advancing).toBe(true);
    expect(before.time).toEqual([RUN_S]);
    expect(damaged).not.toHaveProperty('time');
    expect(after.time).toEqual([RUN_S + 60]);
  });

  it('counts the steps between loose lists among themselves, not against the segments', () => {
    // Two segments that each lost a point's time, one time left of each: later in the second.
    const loose = keepRecordedTimes([segment(undefined, 2), segment(undefined, 2)], NOW, [
      [RUN_S],
      [RUN_S + 30],
    ]);
    expect(loose.advancing).toBe(true);
    // Where a loose list lay among the segments is not known, so its first time says nothing
    // for or against the last time of the segments that kept theirs.
    const kept = segment([RUN_S + 60, RUN_S + 60]);
    expect(keepRecordedTimes([kept], NOW, [[RUN_S + 120]]).advancing).toBe(false);
    const moving = segment([RUN_S + 60, RUN_S + 61]);
    expect(keepRecordedTimes([moving], NOW, [[RUN_S]]).advancing).toBe(true);
    expect(moving.time).toEqual([RUN_S + 60, RUN_S + 61]);
  });

  it('judges a segment that could not keep its times by the times it had', () => {
    // One point of four came without a time, so the segment has no `time`; the times of the
    // other three are handed over on their own.
    const standing = keepRecordedTimes([segment(undefined, 4)], NOW, [[RUN_S, RUN_S, RUN_S]]);
    expect(standing).toEqual({
      hadTimes: true,
      advancing: false,
      startMs: undefined,
      firstStatedMs: RUN_S * 1000,
    });
    const moving = keepRecordedTimes([segment(undefined, 4)], NOW, [[RUN_S, RUN_S + 5, RUN_S + 9]]);
    expect(moving).toEqual({
      hadTimes: true,
      advancing: true,
      startMs: undefined,
      firstStatedMs: RUN_S * 1000,
    });
    // They count together with the segments that kept theirs: the majority decides.
    const kept = segment([RUN_S + 60, RUN_S + 61, RUN_S + 62]);
    const mostlyBack = [RUN_S + 50, RUN_S + 40, RUN_S + 30, RUN_S + 20];
    expect(keepRecordedTimes([kept], NOW, [mostlyBack]).advancing).toBe(false);
    expect(kept).not.toHaveProperty('time');
    // A time that cannot be real among them is passed over; the others have their say.
    const damaged = keepRecordedTimes([segment(undefined, 4)], NOW, [[0, RUN_S, RUN_S + 5]]);
    expect(damaged).toEqual({
      hadTimes: true,
      advancing: true,
      startMs: undefined,
      firstStatedMs: RUN_S * 1000,
    });
    expect(keepRecordedTimes([segment(undefined, 4)], NOW, [[0, RUN_S, RUN_S]]).advancing).toBe(
      false,
    );
  });

  it('accepts a time up to two days ahead of the clock, for clocks and time zones that are off', () => {
    const ahead = (NOW + FUTURE_SLACK_MS) / 1000;
    const seg = segment([ahead - 2, ahead - 1, ahead]);
    expect(keepRecordedTimes([seg], NOW).advancing).toBe(true);
    const tooFar = segment([ahead + 1, ahead + 2, ahead + 3]);
    expect(keepRecordedTimes([tooFar], NOW).advancing).toBe(false);
    expect(tooFar).not.toHaveProperty('time');
    // One second beyond costs the segment its times all the same.
    const justOver = segment([ahead - 1, ahead, ahead + 1]);
    keepRecordedTimes([justOver], NOW);
    expect(justOver).not.toHaveProperty('time');
  });

  it('is linear work on a long recording: one pass, and the same answer again', () => {
    const times = Array.from({ length: 200_000 }, (_, i) => RUN_S + i);
    const seg = segment(times);
    const first = keepRecordedTimes([seg], NOW);
    expect(keepRecordedTimes([seg], NOW)).toEqual(first);
    expect(seg.time).toHaveLength(200_000);
  });
});

describe('settleTimes', () => {
  it('starts a recording at its first point when the file states nothing else', () => {
    const a = activity(segment([RUN_S, RUN_S + 5, RUN_S + 10]));
    settleTimes(a, {}, NOW);
    expect(a.startTime).toBe(RUN_S * 1000);
    expect(a).not.toHaveProperty('startApprox');
    expect(a.segments[0]?.time).toEqual([RUN_S, RUN_S + 5, RUN_S + 10]);
  });

  it('prefers the stated start of a recording, in the order given', () => {
    const a = activity(segment([RUN_S, RUN_S + 5]));
    settleTimes(a, { stated: [NaN, undefined, RUN_S * 1000 - 90_000, RUN_S * 1000 - 5] }, NOW);
    expect(a.startTime).toBe(RUN_S * 1000 - 90_000);
    expect(a).not.toHaveProperty('startApprox');
  });

  it('passes over a stated start that is not believable: 1025 gives way to the next', () => {
    const a = activity(segment([RUN_S, RUN_S + 5]));
    settleTimes(a, { stated: [Date.UTC(1025, 4, 1, 6, 30), 0, RUN_S * 1000 - 3000] }, NOW);
    expect(a.startTime).toBe(RUN_S * 1000 - 3000);
    expect(a).not.toHaveProperty('startApprox');
  });

  it('passes over a stated start more than a day from the recording itself', () => {
    // 2004 instead of 2024: one damaged digit, or a watch that did not know the date yet.
    const a = activity(segment([RUN_S, RUN_S + 5]));
    settleTimes(a, { stated: [Date.UTC(2004, 4, 1, 6, 30)] }, NOW);
    expect(a.startTime).toBe(RUN_S * 1000);
    expect(a).not.toHaveProperty('startApprox');

    // Within the day it stands: the timer was started hours before the first position.
    const b = activity(segment([RUN_S, RUN_S + 5]));
    settleTimes(b, { stated: [RUN_S * 1000 - 5 * 3600 * 1000] }, NOW);
    expect(b.startTime).toBe(RUN_S * 1000 - 5 * 3600 * 1000);
  });

  it('takes a believable stated start as it is when the track has no times at all', () => {
    const a = activity(segment(undefined));
    settleTimes(a, { stated: [RUN_S * 1000], written: NOW - DAY }, NOW);
    expect(a.startTime).toBe(RUN_S * 1000);
    expect(a).not.toHaveProperty('startApprox');
  });

  it('uses the date of the file only as an approximate start', () => {
    const a = activity(segment(undefined));
    settleTimes(a, { written: NOW - DAY }, NOW);
    expect(a.startTime).toBe(NOW - DAY);
    expect(a.startApprox).toBe(true);
  });

  it('leaves a route without any believable time undated', () => {
    const a = activity(segment([0, 60, 120]));
    settleTimes(a, { stated: [0, Date.UTC(1025, 0, 1)], written: NaN }, NOW);
    expect(a).not.toHaveProperty('startTime');
    expect(a).not.toHaveProperty('startApprox');
    expect(a.segments[0]).not.toHaveProperty('time');
  });

  it('calls the start approximate when the times were there but stand still', () => {
    // A planner: every point, and the stated start, carry the moment of export.
    const a = activity(segment([RUN_S, RUN_S, RUN_S]));
    settleTimes(a, { stated: [RUN_S * 1000] }, NOW);
    expect(a.startTime).toBe(RUN_S * 1000);
    expect(a.startApprox).toBe(true);
    expect(a.segments[0]).not.toHaveProperty('time');
  });

  it('calls the start approximate when all points but one carry the same moment', () => {
    // The segment lost its times to the one point without any, which must not make the moment
    // of export the start of a recording.
    const a = activity(segment(undefined, 4));
    settleTimes(a, { stated: [RUN_S * 1000], loose: [[RUN_S, RUN_S, RUN_S]] }, NOW);
    expect(a.startTime).toBe(RUN_S * 1000);
    expect(a.startApprox).toBe(true);
    // Nor a track written back to front, nor a single time among points without one.
    for (const loose of [[RUN_S, RUN_S - 5, RUN_S - 9], [RUN_S]]) {
      const b = activity(segment(undefined, 4));
      settleTimes(b, { stated: [RUN_S * 1000], loose: [loose] }, NOW);
      expect(b.startTime, String(loose)).toBe(RUN_S * 1000);
      expect(b.startApprox, String(loose)).toBe(true);
    }
    // Times of 1970 among them say no more than they do on a segment that kept them.
    const c = activity(segment(undefined, 4));
    settleTimes(c, { stated: [0], loose: [[0, 30, 60]] }, NOW);
    expect(c).not.toHaveProperty('startTime');
    expect(c).not.toHaveProperty('startApprox');
  });

  it('starts a recording exactly even when one of its points came without a time', () => {
    const a = activity(segment(undefined, 4));
    settleTimes(a, { stated: [RUN_S * 1000], loose: [[RUN_S, RUN_S + 5, RUN_S + 9]] }, NOW);
    expect(a.startTime).toBe(RUN_S * 1000);
    expect(a).not.toHaveProperty('startApprox');
  });

  it('starts a recording exactly even when one of its points carries a time that cannot be real', () => {
    // A logger that stamps its first fix with 1980 (the clock was not set yet): the file states
    // that as the start. The recording begins at its first believable time instead.
    const early = 315_964_800;
    const first = activity(segment([early, RUN_S + 3, RUN_S + 6, RUN_S + 9]));
    settleTimes(first, { stated: [early * 1000] }, NOW);
    expect(first.startTime).toBe((RUN_S + 3) * 1000);
    expect(first).not.toHaveProperty('startApprox');
    expect(first.segments[0]).not.toHaveProperty('time');

    // One damaged time in the middle: the stated start is the recording's own, and stays.
    const middle = activity(segment([RUN_S, RUN_S + 3, 0, RUN_S + 9]));
    settleTimes(middle, { stated: [RUN_S * 1000] }, NOW);
    expect(middle.startTime).toBe(RUN_S * 1000);
    expect(middle).not.toHaveProperty('startApprox');
    expect(middle.segments[0]).not.toHaveProperty('time');

    // A stamp on every other point does not become a start that way: approximate, as before.
    const stamped = activity(segment([early, RUN_S, RUN_S, RUN_S]));
    settleTimes(stamped, { stated: [early * 1000] }, NOW);
    expect(stamped.startTime).toBe(RUN_S * 1000);
    expect(stamped.startApprox).toBe(true);
  });

  it('falls back from 1970 point times to the date of the file, as an approximate start', () => {
    const a = activity(segment([0, 30, 60]));
    settleTimes(a, { stated: [0], written: NOW - 3 * DAY }, NOW);
    expect(a.startTime).toBe(NOW - 3 * DAY);
    expect(a.startApprox).toBe(true);
    expect(a.segments[0]).not.toHaveProperty('time');
  });

  it('falls back to the first believable point time when nothing else is', () => {
    const a = activity(segment([RUN_S, RUN_S]));
    settleTimes(a, {}, NOW);
    expect(a.startTime).toBe(RUN_S * 1000);
    expect(a.startApprox).toBe(true);
  });

  it('replaces whatever start the activity came with', () => {
    const a: ParsedActivity = { ...activity(segment([0, 1])), startTime: 0, startApprox: true };
    settleTimes(a, {}, NOW);
    expect(a).not.toHaveProperty('startTime');
    expect(a).not.toHaveProperty('startApprox');
  });

  it('hands on whole milliseconds', () => {
    const a = activity(segment([RUN_S + 0.1234567, RUN_S + 1]));
    settleTimes(a, {}, NOW);
    expect(Number.isInteger(a.startTime)).toBe(true);
    expect(a.startTime).toBe(Math.round((RUN_S + 0.1234567) * 1000));
  });
});
