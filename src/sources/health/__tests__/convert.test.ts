import { describe, expect, it } from 'vitest';
import { appleWorkoutId } from '../../../core/parse/appleHealth';
import { checkWorkout, convertWorkout, isRouteSport, workoutSport } from '../convert';
import type { HealthRoute, HealthWorkout } from '../plugin';

/*
 * What crosses over from the native side is checked before the engine sees it: the two halves
 * are built separately (the Swift half only on a Mac), so a mismatch must show up as a workout
 * left out, never as a wrong point on the map.
 */

const START = Date.UTC(2026, 10, 30, 7, 12, 44);
const END = START + 45 * 60_000;

const workout = (over: Partial<HealthWorkout> = {}): HealthWorkout => ({
  id: 'E0A1F2B3-0000-4000-8000-000000000001',
  type: 'HKWorkoutActivityTypeRunning',
  start: START,
  end: END,
  ...over,
});

/** Degrees as the native side sends them: whole numbers, ten million to the degree. */
const e7 = (degrees: number) => Math.round(degrees * 1e7);

const route = (points: [number, number][], t0 = START): HealthRoute => ({
  segments: [
    {
      lat: points.map((p) => e7(p[0])),
      lng: points.map((p) => e7(p[1])),
      time: points.map((_, i) => t0 + i * 1000),
    },
  ],
});

describe('checkWorkout', () => {
  it('takes a workout as the native side describes it', () => {
    expect(
      checkWorkout({
        id: 'E0A1F2B3-0000-4000-8000-000000000001',
        type: 'HKWorkoutActivityTypeRunning',
        start: START,
        end: END,
        durationS: 2700,
        distanceM: 8123.4,
        source: 'Apple Watch',
        indoor: false,
      }),
    ).toEqual({
      id: 'E0A1F2B3-0000-4000-8000-000000000001',
      type: 'HKWorkoutActivityTypeRunning',
      start: START,
      end: END,
      durationS: 2700,
      distanceM: 8123.4,
    });
  });

  it.each([
    ['nothing', null],
    ['a string', 'workout'],
    ['no id', { type: 'x', start: START, end: END }],
    ['an empty id', { id: '', start: START, end: END }],
    ['an id that is not text', { id: 7, start: START, end: END }],
    ['an endless id', { id: 'x'.repeat(101), start: START, end: END }],
    ['no start', { id: 'a', end: END }],
    ['a start that is not a number', { id: 'a', start: '2026-11-30', end: END }],
    ['a start that is not finite', { id: 'a', start: Infinity, end: END }],
    ['a start that is NaN', { id: 'a', start: NaN, end: END }],
  ])('leaves out %s', (_, raw) => {
    expect(checkWorkout(raw)).toBeNull();
  });

  it('keeps a workout without a usable end, kind, duration or distance', () => {
    const checked = checkWorkout({
      id: 'a',
      start: START,
      end: 'later',
      type: 42,
      durationS: -5,
      distanceM: NaN,
      indoor: 'yes',
    });
    expect(checked).toEqual({ id: 'a', type: '', start: START, end: NaN });
  });

  it('marks an indoor session', () => {
    expect(checkWorkout({ id: 'a', start: START, end: END, indoor: true })?.indoor).toBe(true);
  });
});

describe('workoutSport', () => {
  it.each([
    ['HKWorkoutActivityTypeRunning', 'run'],
    ['HKWorkoutActivityTypeWalking', 'walk'],
    ['HKWorkoutActivityTypeHiking', 'hike'],
    ['HKWorkoutActivityTypeCycling', 'ride'],
  ])('reads %s as %s', (type, sport) => {
    expect(workoutSport(workout({ type }))).toBe(sport);
  });

  it.each([
    'HKWorkoutActivityTypeSwimming',
    'HKWorkoutActivityTypeOther37',
    'HKWorkoutActivityTypeYoga',
    '',
  ])('never guesses for %j: Health named the kind, and it is not one of ours', (type) => {
    expect(workoutSport(workout({ type }))).toBe('other');
  });

  it('never counts a treadmill run as ground covered', () => {
    expect(workoutSport(workout({ indoor: true }))).toBe('other');
  });

  it('says which sports are worth a word when they have no route', () => {
    expect(isRouteSport('run')).toBe(true);
    expect(isRouteSport('ride')).toBe(true);
    expect(isRouteSport('other')).toBe(false);
  });
});

describe('convertWorkout', () => {
  const corner: [number, number][] = [
    [48.14, 11.56],
    [48.1401, 11.5601],
    [48.1402, 11.5603],
  ];

  it('turns the whole numbers back into degrees and seconds', () => {
    const parsed = convertWorkout(workout({ durationS: 2700, distanceM: 8123.4 }), route(corner));
    expect(parsed).toMatchObject({
      sourceId: appleWorkoutId(START, END),
      sport: 'run',
      startTime: START,
      durationS: 2700,
      distanceM: 8123.4,
      detail: 'full',
    });
    expect(parsed.segments).toHaveLength(1);
    const segment = parsed.segments[0]!;
    expect(segment.lat).toEqual([48.14, 48.1401, 48.1402]);
    expect(segment.lng).toEqual([11.56, 11.5601, 11.5603]);
    // Seconds since 1970, as every importer gives them.
    expect(segment.time).toEqual([START / 1000, START / 1000 + 1, START / 1000 + 2]);
  });

  it('gives the workout the name it has in an export file, so the two are one run', () => {
    // The export file prints the start and end with the fraction of a second dropped, and the
    // importer names the workout by those whole seconds. Health itself knows the fraction.
    const parsed = convertWorkout(workout({ start: START + 400, end: END + 600 }), route(corner));
    expect(parsed.sourceId).toBe(appleWorkoutId(START, END));
    expect(parsed.sourceId).toMatch(/^workout-[0-9a-z]+-[0-9a-z]+$/);
    // Wherever in the second the workout started and ended.
    for (const fraction of [0, 1, 499, 500, 700, 999]) {
      const same = convertWorkout(
        workout({ start: START + fraction, end: END + 999 - fraction }),
        route(corner),
      );
      expect(same.sourceId).toBe(appleWorkoutId(START, END));
    }
  });

  it('has no name of its own: the list shows the sport and the day', () => {
    expect(convertWorkout(workout(), route(corner)).name).toBeUndefined();
  });

  it('yields an activity without segments when there is no route', () => {
    for (const none of [null, { segments: [] }, { segments: [], missing: true }]) {
      const parsed = convertWorkout(workout(), none);
      expect(parsed.segments).toEqual([]);
      expect(parsed.sport).toBe('run');
    }
  });

  it('keeps several stretches apart, in the order they came', () => {
    const second: [number, number][] = [
      [48.15, 11.57],
      [48.1501, 11.5701],
    ];
    const both: HealthRoute = {
      segments: [...route(corner).segments, ...route(second, START + 600_000).segments],
    };
    const parsed = convertWorkout(workout(), both);
    expect(parsed.segments.map((s) => s.lat.length)).toEqual([3, 2]);
    expect(parsed.segments[1]!.lat[0]).toBe(48.15);
  });

  it('drops points that are not on Earth and keeps the times in step', () => {
    const raw: HealthRoute = {
      segments: [
        {
          lat: [e7(48.14), e7(91), e7(48.1401), NaN, e7(48.1402)],
          lng: [e7(11.56), e7(11.56), e7(181), e7(11.56), e7(11.5603)],
          time: [START, START + 1000, START + 2000, START + 3000, START + 4000],
        },
      ],
    };
    const segment = convertWorkout(workout(), raw).segments[0]!;
    expect(segment.lat).toEqual([48.14, 48.1402]);
    expect(segment.lng).toEqual([11.56, 11.5603]);
    expect(segment.time).toEqual([START / 1000, START / 1000 + 4]);
  });

  it('takes lists of unequal length only as far as both go', () => {
    const raw = {
      segments: [{ lat: [e7(48.14), e7(48.1401), e7(48.1402)], lng: [e7(11.56), e7(11.5601)] }],
    } as unknown as HealthRoute;
    const segment = convertWorkout(workout(), raw).segments[0]!;
    expect(segment.lat).toEqual([48.14, 48.1401]);
    expect(segment.time).toBeUndefined();
  });

  it('gives a stretch no times at all when some are missing', () => {
    const raw = {
      segments: [
        {
          lat: [e7(48.14), e7(48.1401), e7(48.1402)],
          lng: [e7(11.56), e7(11.5601), e7(11.5603)],
          time: [START, 'soon', START + 2000],
        },
      ],
    } as unknown as HealthRoute;
    const segment = convertWorkout(workout(), raw).segments[0]!;
    expect(segment.lat).toHaveLength(3);
    expect(segment.time).toBeUndefined();
  });

  it('survives a route that is not one', () => {
    for (const junk of [
      { segments: 'none' },
      { segments: [null, 7, 'x', {}, { lat: 'a', lng: [] }, { lat: [], lng: [] }] },
      {},
    ]) {
      expect(convertWorkout(workout(), junk as unknown as HealthRoute).segments).toEqual([]);
    }
  });

  it('does not hand on times no recording can have', () => {
    // A clock that was never set: 1970.
    const raw: HealthRoute = {
      segments: [
        {
          lat: corner.map((p) => e7(p[0])),
          lng: corner.map((p) => e7(p[1])),
          time: [0, 1000, 2000],
        },
      ],
    };
    const parsed = convertWorkout(workout({ start: 0, end: 3000 }), raw);
    expect(parsed.startTime).toBeUndefined();
    expect(parsed.segments[0]!.lat).toHaveLength(3);
    expect(parsed.segments[0]!.time).toBeUndefined();
  });
});
