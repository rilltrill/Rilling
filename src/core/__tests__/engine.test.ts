import { describe, expect, it } from 'vitest';
import {
  CLEANER_VERSION,
  ENGINE_VERSION,
  computeLoops,
  decodeTrack,
  hashString,
  ingestActivity,
  isSameRun,
  loopCacheKey,
  mergeDecision,
  toLite,
} from '../engine';
import { NYC, densify, place, rect, stopAndGo, trimmed, type XY } from '../geo/__tests__/helpers';
import type { Activity, LngLat, ParsedActivity, RawSegment } from '../types';
import { DEFAULT_LOOP_PARAMS } from '../types';

function raw(pts: XY[], origin: LngLat = NYC, t0 = 1_700_000_000, dt = 1): RawSegment {
  const ll = place(pts, origin);
  return {
    lat: ll.map((p) => p[1]),
    lng: ll.map((p) => p[0]),
    time: ll.map((_, i) => t0 + i * dt),
  };
}

const NOW = 1_800_000_000_000;

function parsed(overrides: Partial<ParsedActivity> = {}, t0 = 1_700_000_000): ParsedActivity {
  return { segments: [raw(densify(rect(400, 300), 3), NYC, t0)], ...overrides };
}

describe('ingestActivity', () => {
  it('builds a complete activity from a bare track', () => {
    const a = ingestActivity(parsed(), 'file', NOW)!;
    expect(a).not.toBeNull();
    expect(a.id.startsWith('file:')).toBe(true);
    expect(a.sport).toBe('run');
    expect(a.sportGuessed).toBe(true);
    expect(a.startTime).toBe(1_700_000_000_000);
    expect(a.distanceM).toBeGreaterThan(1390);
    expect(a.distanceM).toBeLessThan(1410);
    expect(a.durationS).toBeGreaterThan(400);
    expect(a.trackDetail).toBe('full');
    expect(a.name.length).toBeGreaterThan(0);
    expect(a.importedAt).toBe(NOW);
    expect(a.bbox[0]).toBeLessThan(a.bbox[2]);
  });

  it('prefers what the source says', () => {
    const a = ingestActivity(
      parsed({
        sourceId: '123',
        name: '  Lunch loop ',
        sport: 'hike',
        startTime: 5_000,
        distanceM: 9999,
        durationS: 77,
        externalUrl: 'https://example.test/a/123',
        detail: 'summary',
      }),
      'strava',
      NOW,
    )!;
    expect(a).toMatchObject({
      id: 'strava:123',
      sourceId: '123',
      name: 'Lunch loop',
      sport: 'hike',
      sportGuessed: false,
      startTime: 5_000,
      distanceM: 9999,
      durationS: 77,
      externalUrl: 'https://example.test/a/123',
      trackDetail: 'summary',
    });
  });

  it('derives a stable id from content, so re-importing a file is a no-op', () => {
    const a = ingestActivity(parsed(), 'file', NOW)!;
    const b = ingestActivity(parsed(), 'file', NOW + 5)!;
    const c = ingestActivity(parsed({}, 1_700_000_777), 'file', NOW)!;
    expect(a.id).toBe(b.id);
    expect(a.id).not.toBe(c.id);
  });

  it('guesses walking and riding from speed', () => {
    const walk = ingestActivity({ segments: [raw(densify(rect(400, 300), 1.2))] }, 'file', NOW)!;
    const ride = ingestActivity({ segments: [raw(densify(rect(4000, 3000), 9))] }, 'file', NOW)!;
    expect(walk.sport).toBe('walk');
    expect(ride.sport).toBe('ride');
  });

  it('cleans a file that does not state its sport as what it turns out to be', () => {
    // Run 2 km east, pause, 3 km north by car in under four minutes, run home. With a ride's
    // limits the car is nothing unusual; the file is filed as a run, and for a run it is a lift.
    const leg = (from: XY, to: XY, t0: number): RawSegment => {
      const seg = raw(densify([from, to], 3), NYC, t0);
      return seg;
    };
    const out = leg([0, 0], [2000, 0], 1_700_000_000);
    const home = leg([2000, 3000], [0, 0], 1_700_000_000 + 667 + 230);
    const untyped = ingestActivity({ segments: [out, home] }, 'file', NOW)!;
    expect(untyped.sport).toBe('run');
    expect(untyped.sportGuessed).toBe(true);
    expect(untyped.track.length).toBe(2);
    expect(computeLoops(untyped, DEFAULT_LOOP_PARAMS).areaM2).toBe(0);
    // Stated as a ride, the same file is one line: a rider covers 3 km in four minutes.
    const ride = ingestActivity({ segments: [out, home], sport: 'ride' }, 'file', NOW)!;
    expect(ride.track.length).toBe(1);
  });

  it('judges the sport on the stretches that were recorded, not on what a pause skipped', () => {
    // A ride nobody typed stays a ride and stays whole.
    const ride = ingestActivity({ segments: [raw(densify(rect(4000, 3000), 9))] }, 'file', NOW)!;
    expect(ride.sport).toBe('ride');
    expect(ride.track.length).toBe(1);
    // A fast 10 km (33 minutes) is a run: quick on average, but never 30 km/h for a minute.
    const fast = ingestActivity({ segments: [raw(densify(rect(3000, 2000), 5.05))] }, 'file', NOW)!;
    expect(fast.sport).toBe('run');
  });

  it('files a "run" that never moved slower than traffic as a ride, not as nothing', () => {
    // 14 km at 32 km/h (9 m every second), recorded with the watch still set to "Run".
    const fast = raw(densify(rect(4000, 3000), 9));
    const mislabelled = ingestActivity({ segments: [fast], sport: 'run' }, 'file', NOW)!;
    expect(mislabelled).not.toBeNull();
    expect(mislabelled.sport).toBe('ride');
    // Marked as a guess, which the run's card says and lets the user correct.
    expect(mislabelled.sportGuessed).toBe(true);
    expect(mislabelled.track.length).toBe(1);
    expect(mislabelled.distanceM / 14000).toBeCloseTo(1, 1);
    // A run with a lift in it is still a run, less the lift: the label is only doubted when
    // nothing on foot is left of it.
    const out = raw(
      densify(
        [
          [0, 0],
          [2000, 0],
        ],
        3,
      ),
      NYC,
      1_700_000_000,
    );
    const driven = raw(
      densify(
        [
          [2000, 0],
          [2000, 6000],
        ],
        15,
      ),
      NYC,
      1_700_000_000 + 667,
    );
    const lifted = ingestActivity({ segments: [out, driven], sport: 'run' }, 'file', NOW)!;
    expect(lifted.sport).toBe('run');
    expect(lifted.sportGuessed).toBe(false);
    expect(lifted.distanceM).toBeLessThan(2100);
    // A file with no usable points is still nothing, whatever it says it was.
    expect(ingestActivity({ segments: [], sport: 'run' }, 'file', NOW)).toBeNull();
  });

  it('takes a ride through town for a ride, and a fast steady runner for a runner', () => {
    // No sport in the file. 14 km at 22 km/h between the stops, half a minute at a light every
    // 600 m: with the stops the average is a quick runner's.
    const town = ingestActivity(
      { segments: [raw(stopAndGo(rect(4000, 3000), 6.1, 600, 30))] },
      'file',
      NOW,
    )!;
    expect(town.sport).toBe('ride');
    expect(town.sportGuessed).toBe(true);
    expect(town.track.length).toBe(1);
    // 10 km in 30:52 and a half marathon in 70 minutes go no faster than their average.
    const ten = ingestActivity({ segments: [raw(densify(rect(3000, 2000), 5.4))] }, 'file', NOW)!;
    expect(ten.sport).toBe('run');
    expect(computeLoops(ten, DEFAULT_LOOP_PARAMS).areaM2 / 6_000_000).toBeCloseTo(1, 1);
    const half = ingestActivity({ segments: [raw(densify(rect(6000, 4550), 5.02))] }, 'file', NOW)!;
    expect(half.sport).toBe('run');
    // A runner who waits at the lights is a runner: 4 m/s between the stops.
    const waits = ingestActivity(
      { segments: [raw(stopAndGo(rect(3000, 2000), 4, 600, 30))] },
      'file',
      NOW,
    )!;
    expect(waits.sport).toBe('run');
  });

  it('files a "run" as a ride when no runner could have made the recording', () => {
    const typed = (pts: XY[]) =>
      ingestActivity({ segments: [raw(pts)], sport: 'run' }, 'file', NOW)!;
    // 20 km in 50 minutes on an e-bike, the watch set to "Run": never fast enough for long
    // enough to be cut out as driven, and nobody runs 2:29 per kilometre for 50 minutes.
    const steady = typed(densify(rect(6000, 4000), 6.7));
    expect(steady.sport).toBe('ride');
    expect(steady.sportGuessed).toBe(true);
    expect(steady.track.length).toBe(1);
    expect(steady.distanceM / 20_000).toBeCloseTo(1, 1);
    // The same through town, a stop every 900 m.
    expect(typed(stopAndGo(rect(6000, 4000), 6.7, 900, 20)).sport).toBe('ride');
    // 34 km/h with a stop every kilometre. Read as a run, all that is left of it are the places
    // it stood at; it is a ride, in one piece.
    const fast = typed(stopAndGo(rect(6000, 4000), 9.4, 1000, 25, 2));
    expect(fast.sport).toBe('ride');
    expect(fast.sportGuessed).toBe(true);
    expect(fast.track.length).toBe(1);
    expect(fast.distanceM / 20_000).toBeCloseTo(1, 1);
    // 30 km/h in legs of 400 m: too short for any of it to be cut out. Still not a run.
    expect(typed(stopAndGo(rect(6000, 4000), 8.3, 400, 20, 2)).sport).toBe('ride');
  });

  it('never files a run as a ride when its source calls it a run, however fast it is', () => {
    const typed = (pts: XY[]) =>
      ingestActivity({ segments: [raw(pts)], sport: 'run' }, 'file', NOW)!;
    const stays = (pts: XY[], label: string) => {
      const a = typed(pts);
      expect(a.sport, label).toBe('run');
      expect(a.sportGuessed, label).toBe(false);
      return a;
    };
    // The fastest there are: 10 km at 6.35 m/s, a half marathon at 6.1, a marathon at 5.8.
    stays(densify(rect(3000, 2000), 6.35), '10 km');
    stays(densify(rect(6000, 4550), 6.1), 'half marathon');
    stays(densify(rect(12000, 9100), 5.8), 'marathon');
    // Repeats: twelve times 400 m in 57 s, and ten times a kilometre in 2:45, with rests.
    stays(stopAndGo(densify(rect(1500, 900), 400).slice(0, 13), 7, 400, 90, 4), '400 m repeats');
    stays(stopAndGo(densify(rect(3000, 2000), 1000), 6.05, 1000, 75, 4), '1000 m repeats');
    // Sprints: ten times 200 m in 21 s.
    const there: XY[] = Array.from({ length: 11 }, (_, i): XY => [i % 2 ? 200 : 0, 0]);
    stays(stopAndGo(there, 9.5, 200, 120, 5), 'sprints');
    // A run of twenty minutes, then home by car through town with the watch still on. The
    // lights are 500 m apart, so none of the drive is fast for long enough to be cut out; the
    // recording as a whole is far beyond running. The run is in it, and it stays a run.
    const run = densify(
      [
        [0, 0],
        [3600, 0],
      ],
      3,
    );
    const drive = stopAndGo(
      [
        [3600, 0],
        [3600, 9000],
      ],
      13,
      500,
      20,
      3,
    );
    stays([...run, ...drive], 'run and drive');
    // Round one block in three and a half minutes, then the same drive.
    const block = densify(rect(300, 200), 4.8);
    const short = stays([...block, ...drive.map(([x, y]): XY => [x - 3600, y])], 'block and drive');
    expect(computeLoops(short, DEFAULT_LOOP_PARAMS).areaM2).toBeGreaterThan(50_000);
    // And with a drive that is cut out, the run is what is left.
    const motorway = densify(
      [
        [3600, 0],
        [3600, 30_000],
      ],
      25,
    );
    const cut = stays([...run, ...motorway], 'run and motorway');
    expect(cut.distanceM).toBeLessThan(4000);
    // The same from a watch that saves a position every half minute: how fast anything went in
    // between cannot be read, and what could have been run counts as run.
    const sparse = ingestActivity(
      {
        segments: [
          raw(
            [...run, ...motorway].filter((_, i) => i % 30 === 0),
            NYC,
            1_700_000_000,
            30,
          ),
        ],
        sport: 'run',
      },
      'file',
      NOW,
    )!;
    expect(sparse.sport).toBe('run');
    expect(sparse.sportGuessed).toBe(false);
  });

  it('gives a ride at a speed some runner could hold the benefit of the doubt', () => {
    // 22 km/h between the stops for 40 minutes, recorded as a run. Nothing in the recording
    // rules out a runner of the very first rank doing repeats, so the label stands. (Without a
    // label the same recording is taken for a ride: see above.)
    const a = ingestActivity(
      { segments: [raw(stopAndGo(rect(4000, 3000), 6.1, 600, 30))], sport: 'run' },
      'file',
      NOW,
    )!;
    expect(a.sport).toBe('run');
    expect(a.sportGuessed).toBe(false);
  });

  it('uses the distance the source reports to tell a lift from a straight road', () => {
    // What a synced run looks like: a line without times. 2 km east, a lift 6 km north during a
    // pause, then home. The source says 8.3 km were run; the line is 14.3 km long.
    const pts = densify(
      [
        [0, 0],
        [2000, 0],
      ],
      100,
    ).concat(
      densify(
        [
          [2000, 6000],
          [0, 0],
        ],
        100,
      ),
    );
    const { lat, lng } = raw(pts);
    const synced: ParsedActivity = {
      sourceId: '55',
      sport: 'run',
      detail: 'summary',
      startTime: 1_700_000_000_000,
      distanceM: 8325,
      segments: [{ lat, lng }],
    };
    const lifted = ingestActivity(synced, 'strava', NOW)!;
    expect(lifted.track.length).toBe(2);
    expect(computeLoops(lifted, DEFAULT_LOOP_PARAMS).areaM2).toBe(0);
    // When the source says all 14.3 km were covered, the long straight is a road and the
    // triangle is ground.
    const whole = ingestActivity({ ...synced, distanceM: 14_330 }, 'strava', NOW)!;
    expect(whole.track.length).toBe(1);
    expect(computeLoops(whole, DEFAULT_LOOP_PARAMS).areaM2).toBeGreaterThan(5_000_000);
  });

  it('keeps which ends of the route the source left out', () => {
    // Strava can leave the first and the last stretch of a run out of its line. The stored run
    // says so, for the loop finder; a run that came whole says nothing.
    expect(ingestActivity(parsed(), 'strava', NOW)).not.toHaveProperty('hiddenEnds');
    for (const hiddenEnds of ['start', 'finish', 'both'] as const) {
      expect(ingestActivity(parsed({ hiddenEnds }), 'strava', NOW)!.hiddenEnds).toBe(hiddenEnds);
    }
    // What the source says of the missing part goes with it, and with nothing else.
    const hiddenPart = { endsApartM: 12, wandersM: 340 };
    const kept = ingestActivity(parsed({ hiddenEnds: 'both', hiddenPart }), 'strava', NOW)!;
    expect(kept.hiddenPart).toEqual(hiddenPart);
    expect(ingestActivity(parsed({ hiddenEnds: 'both' }), 'strava', NOW)).not.toHaveProperty(
      'hiddenPart',
    );
    expect(ingestActivity(parsed({ hiddenPart }), 'strava', NOW)).not.toHaveProperty('hiddenPart');
  });

  it('returns null without a usable route', () => {
    expect(ingestActivity({ segments: [] }, 'file', NOW)).toBeNull();
    expect(ingestActivity({ segments: [{ lat: [1], lng: [1] }] }, 'file', NOW)).toBeNull();
  });

  it('stores a track that decodes back to the route', () => {
    const a = ingestActivity(parsed(), 'file', NOW)!;
    const track = decodeTrack(a);
    expect(track.length).toBe(1);
    expect(track[0]!.length).toBe(a.pointCount);
    expect(track[0]![0]![0]).toBeCloseTo(NYC[0], 4);
  });
});

describe('computeLoops', () => {
  it('finds the loop of a closed run and reports consistent areas', () => {
    const a = ingestActivity(parsed(), 'file', NOW)!;
    const loops = computeLoops(a, DEFAULT_LOOP_PARAMS);
    expect(loops.activityId).toBe(a.id);
    expect(loops.polygons.length).toBe(1);
    expect(loops.areaM2).toBeCloseTo(120000, -4);
    expect(loops.areasM2.reduce((s, v) => s + v, 0)).toBeCloseTo(loops.areaM2, 6);
    expect(loops.key).toBe(loopCacheKey(a, DEFAULT_LOOP_PARAMS));
  });

  it('changes its cache key when the rules or the track change', () => {
    const a = ingestActivity(parsed(), 'file', NOW)!;
    const b = ingestActivity(parsed({}, 1_700_000_500), 'file', NOW)!;
    const k = loopCacheKey(a, DEFAULT_LOOP_PARAMS);
    expect(loopCacheKey(a, { ...DEFAULT_LOOP_PARAMS, gapM: 40 })).not.toBe(k);
    expect(loopCacheKey(a, { ...DEFAULT_LOOP_PARAMS, finishSnapM: 10 })).not.toBe(k);
    expect(loopCacheKey(a, { ...DEFAULT_LOOP_PARAMS, minAreaM2: 1 })).not.toBe(k);
    // same route at a different time: same geometry, same key
    expect(loopCacheKey(b, DEFAULT_LOOP_PARAMS)).toBe(k);
  });

  it('changes its cache key with the ends of the route that are missing', () => {
    // The loop finder reads a route without its start or finish differently, so loops stored
    // for the same line with all of it there are not the loops of this run.
    const a = ingestActivity(parsed(), 'strava', NOW)!;
    const keys = [undefined, 'start', 'finish', 'both'].flatMap((hiddenEnds) =>
      [false, true].map((forceClose) =>
        loopCacheKey({ ...a, forceClose, hiddenEnds } as Activity, DEFAULT_LOOP_PARAMS),
      ),
    );
    expect(new Set(keys).size).toBe(8);
    // The same run gives the same key whenever it is asked for, a stored copy of it included.
    const missing = ingestActivity(parsed({ hiddenEnds: 'both' }), 'strava', NOW)!;
    const copy = JSON.parse(JSON.stringify(missing)) as Activity;
    expect(loopCacheKey(copy, DEFAULT_LOOP_PARAMS)).toBe(
      loopCacheKey(missing, DEFAULT_LOOP_PARAMS),
    );
    // A run with nothing missing keeps the key it always had.
    expect(loopCacheKey(a, DEFAULT_LOOP_PARAMS)).toBe(
      `${ENGINE_VERSION}:25:200:1000:-:${hashString(a.track.join('|'))}`,
    );
    // What is known of the missing part decides whether the two ends are joined: it is in the
    // key as well, and only on a run that has an end missing.
    const parts = [undefined, [0, 0], [0, 1], [1, 0], [250, 0], [0, 250]].map((part) =>
      loopCacheKey(
        {
          ...missing,
          ...(part ? { hiddenPart: { endsApartM: part[0]!, wandersM: part[1]! } } : {}),
        },
        DEFAULT_LOOP_PARAMS,
      ),
    );
    expect(new Set(parts).size).toBe(6);
    expect(parts[4]).toBe(
      `${ENGINE_VERSION}:25:200:1000:-:both~250~0:${hashString(missing.track.join('|'))}`,
    );
    expect(parts[0]).toBe(
      `${ENGINE_VERSION}:25:200:1000:-:both:${hashString(missing.track.join('|'))}`,
    );
    expect(
      loopCacheKey({ ...a, hiddenPart: { endsApartM: 250, wandersM: 0 } }, DEFAULT_LOOP_PARAMS),
    ).toBe(loopCacheKey(a, DEFAULT_LOOP_PARAMS));
  });

  it('tells the loop finder what is known of the missing part', () => {
    // A zigzag up a hill and the same way down, of which Strava shows the way up from the end
    // of the first leg and a few metres of the way down (see the loop finder's own tests). The
    // two ends of the line are 157 m apart, and joining them fences in the top of the hill.
    const hill: XY[] = [
      [0, 0],
      [594, -127],
      [611, -51],
      [16, 77],
      [33, 153],
      [627, 26],
    ];
    const run = trimmed([...hill, ...hill.slice(0, -1).reverse()], 0, 20);
    const line = trimmed(run, 605, 1935);
    const listed = { segments: [raw(densify(line, 3))], sport: 'run' as const };
    const blind = computeLoops(
      ingestActivity({ ...listed, hiddenEnds: 'both' }, 'strava', NOW)!,
      DEFAULT_LOOP_PARAMS,
    );
    expect(blind.bridge).not.toBeNull();
    expect(blind.areaM2).toBeGreaterThan(45_000);
    // 2,540 m of the run are missing where 1,220 m would do.
    const a = ingestActivity(
      { ...listed, hiddenEnds: 'both', hiddenPart: { endsApartM: 20, wandersM: 937 } },
      'strava',
      NOW,
    )!;
    const found = computeLoops(a, DEFAULT_LOOP_PARAMS);
    expect(found).toMatchObject({ areaM2: 0, polygons: [], bridge: null, unjoined: 'hidden' });
    expect(found.byHandM2! / blind.areaM2).toBeCloseTo(1, 2);
    expect(found.key).not.toBe(blind.key);
    // The same once the run was stored and read again.
    const copy = JSON.parse(JSON.stringify(a)) as Activity;
    expect(computeLoops(copy, DEFAULT_LOOP_PARAMS)).toEqual(found);
    // Closed by hand, the two ends are joined all the same.
    const byHand = computeLoops({ ...a, forceClose: true }, DEFAULT_LOOP_PARAMS);
    expect(byHand.bridge).not.toBeNull();
    expect(byHand.areaM2 / blind.areaM2).toBeCloseTo(1, 3);
  });

  it('tells the loop finder which ends of the route are missing', () => {
    // Out and back along a road that ends 35 m short of the corner it began round, as Strava
    // hands it over with that corner hidden: the line begins 5 m past the corner, and the far
    // end of the road lies straight behind it (see the loop finder's own tests).
    const road: XY[] = [
      [-300, 400],
      [0, 400],
      [0, 800],
      [400, 800],
      [400, 365],
      [0, 365],
    ];
    const line = trimmed([...road, ...road.slice(0, -1).reverse()], 305, 475);
    const segments = [raw(densify(line, 3))];
    // Taken for a whole run, the line is joined to the end of the road and fences in 17 ha.
    const whole = computeLoops(
      ingestActivity({ segments, sport: 'run' }, 'strava', NOW)!,
      DEFAULT_LOOP_PARAMS,
    );
    expect(whole.joins?.length).toBe(1);
    expect(whole.areaM2).toBeGreaterThan(170_000);
    for (const hiddenEnds of ['start', 'finish', 'both'] as const) {
      const a = ingestActivity({ segments, sport: 'run', hiddenEnds }, 'strava', NOW)!;
      const found = computeLoops(a, DEFAULT_LOOP_PARAMS);
      expect(found).toMatchObject({ areaM2: 0, polygons: [], unjoined: 'passed' });
      expect(found.joins).toBeUndefined();
      // Closing it by hand would draw the line the whole run got, and is worth as much.
      expect(found.byHandM2! / whole.areaM2).toBeCloseTo(1, 2);
      const closed = computeLoops({ ...a, forceClose: true }, DEFAULT_LOOP_PARAMS);
      expect(closed.joins?.length).toBe(1);
      expect(closed.areaM2 / whole.areaM2).toBeCloseTo(1, 3);
      // The same once the run was stored and read again.
      const copy = JSON.parse(JSON.stringify(a)) as Activity;
      expect(computeLoops(copy, DEFAULT_LOOP_PARAMS)).toEqual(found);
    }

    // "Close the loop" still joins the two ends of such a run, and the result still says what
    // that is worth. Out and back along the home street and round the home block, stopping
    // 45 m short of the street: a whole run is joined to it, one without its finish is not.
    const block: XY[] = [
      [0, 0],
      [1000, 0],
      [1000, 5],
      [-100, 5],
      [-100, 95],
      [150, 95],
      [150, 45],
    ];
    const lap = { segments: [raw(densify(block, 3))], sport: 'run' as const };
    const joined = computeLoops(ingestActivity(lap, 'strava', NOW)!, DEFAULT_LOOP_PARAMS);
    expect(joined.joins?.length).toBe(1);
    expect(joined.areaM2).toBeGreaterThan(23_000);
    const open = ingestActivity({ ...lap, hiddenEnds: 'finish' }, 'strava', NOW)!;
    const asItIs = computeLoops(open, DEFAULT_LOOP_PARAMS);
    expect(asItIs).toMatchObject({ areaM2: 0, polygons: [], unjoined: 'passed' });
    expect(asItIs.joins).toBeUndefined();
    expect(asItIs.byHandM2).toBeGreaterThan(20_000);
    const byHand = computeLoops({ ...open, forceClose: true }, DEFAULT_LOOP_PARAMS);
    expect(byHand.bridge).not.toBeNull();
    expect(byHand.areaM2 / asItIs.byHandM2!).toBeCloseTo(1, 2);
    expect(byHand.byHandM2! / asItIs.byHandM2!).toBeCloseTo(1, 2);
  });

  it('keeps what closing by hand is worth with the result', () => {
    // Three sides of a 400 x 300 m block: the ends are 400 m apart and stay apart.
    const open: XY[] = [
      [0, 0],
      [0, 300],
      [400, 300],
      [400, 0],
    ];
    const a = ingestActivity({ segments: [raw(densify(open, 3))] }, 'file', NOW)!;
    const asItIs = computeLoops(a, DEFAULT_LOOP_PARAMS);
    expect(asItIs.unjoined).toBe('far');
    expect(asItIs.areaM2).toBe(0);
    expect(asItIs.byHandM2! / 120000).toBeCloseTo(1, 1);
    const byHand = computeLoops({ ...a, forceClose: true }, DEFAULT_LOOP_PARAMS);
    expect(byHand.areaM2 / 120000).toBeCloseTo(1, 1);
    expect(byHand.byHandM2! / byHand.areaM2).toBeCloseTo(1, 2);
    // A closed run has no such figure.
    const closed = computeLoops(ingestActivity(parsed(), 'file', NOW)!, DEFAULT_LOOP_PARAMS);
    expect(closed.byHandM2).toBeUndefined();
  });

  it('keeps the loop of a run whose recording begins or ends on a wrong position', () => {
    // 4 km round a block, stopping 80 m short of the start: near enough to count. A position
    // 300 m away for the first eight seconds, or for the last eight, is not part of the route.
    // Joined on, it would put the two ends 250 m or more apart and the loop would be gone.
    const lap = densify(
      [
        [0, 0],
        [1200, 0],
        [1200, 800],
        [0, 800],
        [0, 80],
      ],
      3,
    );
    const away = Array.from({ length: 8 }, (_, i): XY => [-212 + (i % 3), -212 + (i % 2)]);
    const areaOf = (pts: XY[]) => {
      const a = ingestActivity({ segments: [raw(pts)], sport: 'run' }, 'file', NOW)!;
      return computeLoops(a, DEFAULT_LOOP_PARAMS).areaM2;
    };
    const clean = areaOf(lap);
    expect(clean / 960_000).toBeCloseTo(1, 2);
    expect(areaOf([...away, ...lap]) / clean).toBeCloseTo(1, 2);
    expect(areaOf([...lap, ...away]) / clean).toBeCloseTo(1, 2);
  });

  it('never throws, even on a corrupt stored track', () => {
    const a = ingestActivity(parsed(), 'file', NOW)!;
    const broken: Activity = { ...a, track: ['\u0000\u0001not a polyline', ''] };
    expect(() => computeLoops(broken, DEFAULT_LOOP_PARAMS)).not.toThrow();
    expect(computeLoops(broken, DEFAULT_LOOP_PARAMS).polygons).toEqual([]);
  });
});

describe('duplicates', () => {
  const stravaSummary = ingestActivity(
    parsed({ sourceId: '1', detail: 'summary', name: 'Morning Run', sport: 'run' }),
    'strava',
    NOW,
  )!;
  const appleFull = ingestActivity(parsed({ sport: 'run' }, 1_700_000_030), 'apple-health', NOW)!;
  const other = ingestActivity(parsed({}, 1_700_090_000), 'file', NOW)!;

  it('recognises the same run arriving from two sources', () => {
    expect(isSameRun(stravaSummary, appleFull)).toBe(true);
    expect(isSameRun(stravaSummary, other)).toBe(false);
  });

  it('does not match runs of clearly different length or place', () => {
    const longer = ingestActivity(
      { segments: [raw(densify(rect(900, 700), 3), NYC, 1_700_000_030)], sport: 'run' },
      'file',
      NOW,
    )!;
    expect(isSameRun(stravaSummary, longer)).toBe(false);
    const elsewhere = ingestActivity(
      { segments: [raw(densify(rect(400, 300), 3), [2.35, 48.85])], sport: 'run' },
      'file',
      NOW,
    )!;
    expect(isSameRun(stravaSummary, elsewhere)).toBe(false);
  });

  it('adds new runs', () => {
    expect(mergeDecision(other, [stravaSummary])).toEqual({ action: 'add' });
  });

  it('skips an exact re-import', () => {
    expect(mergeDecision(stravaSummary, [stravaSummary])).toEqual({
      action: 'skip',
      existingId: 'strava:1',
    });
  });

  it('replaces a summary copy with a recorded track from another source', () => {
    expect(mergeDecision(appleFull, [stravaSummary])).toEqual({
      action: 'replace',
      existingId: 'strava:1',
    });
  });

  it('keeps the recorded track when a summary of the same run arrives later', () => {
    expect(mergeDecision(stravaSummary, [appleFull])).toEqual({
      action: 'skip',
      existingId: appleFull.id,
    });
  });

  it('replaces a same-id summary with its full version', () => {
    const full = ingestActivity(
      parsed({ sourceId: '1', name: 'Morning Run', sport: 'run' }),
      'strava',
      NOW + 1,
    )!;
    expect(mergeDecision(full, [stravaSummary])).toEqual({
      action: 'replace',
      existingId: 'strava:1',
    });
    expect(mergeDecision(stravaSummary, [full])).toEqual({
      action: 'skip',
      existingId: 'strava:1',
    });
  });

  it('works on the lightweight form too', () => {
    expect(mergeDecision(toLite(other), [toLite(stravaSummary)])).toEqual({ action: 'add' });
  });

  it('takes two copies that started in the same second for one recording, whatever their length', () => {
    // The same file read by an older cleaner, which left a drive home in the route.
    const drive = densify(
      [
        [0, 0],
        [0, -3000],
      ],
      15,
    );
    const file = { segments: [raw(densify(rect(400, 300), 3).concat(drive.slice(1)))] };
    const today = ingestActivity({ ...file, sport: 'run' }, 'file', NOW)!;
    const before: Activity = { ...ingestActivity({ ...file, sport: 'ride' }, 'file', NOW)! };
    delete before.cleaner;
    expect(before.distanceM).toBeGreaterThan(2 * today.distanceM);
    expect(before.id).not.toBe(today.id);
    expect(isSameRun(toLite(before), toLite(today))).toBe(true);
    // ...but a second apart, such a difference means two recordings, unless it is known to be
    // a drive that was cut out of one of them (see the next test).
    const unknown = { ...toLite(today), startTime: today.startTime + 1000 };
    delete unknown.drivenM;
    expect(isSameRun(toLite(before), unknown)).toBe(false);
  });

  it('knows a copy with its drive cut out from the copy nothing could be cut from', () => {
    // A run round a block and 3 km home by car, the watch still on. The file has the drive cut
    // out. The line Strava hands out for the same run has no times: the drive stays in it. Its
    // start is the moment the watch was started, a second or more before the first position.
    const drive = densify(
      [
        [0, 0],
        [0, -3000],
      ],
      15,
    );
    const route = densify(rect(400, 300), 3).concat(drive.slice(1));
    const file = ingestActivity({ segments: [raw(route)], sport: 'run' }, 'file', NOW)!;
    expect(file.distanceM).toBeLessThan(1500);
    expect(file.drivenM! / 3000).toBeCloseTo(1, 1);
    const ll = place(route, NYC);
    const summary = (secondsBefore: number) =>
      ingestActivity(
        {
          segments: [{ lat: ll.map((p) => p[1]), lng: ll.map((p) => p[0]) }],
          startTime: 1_700_000_000_000 - secondsBefore * 1000,
          sport: 'run',
          sourceId: '77',
          detail: 'summary',
        },
        'strava',
        NOW,
      )!;
    for (const secondsBefore of [1, 2, 30]) {
      const strava = summary(secondsBefore);
      expect(strava.drivenM).toBeUndefined();
      expect(strava.distanceM / (file.distanceM + file.drivenM!)).toBeCloseTo(1, 1);
      expect(isSameRun(toLite(strava), toLite(file))).toBe(true);
      // The file is the better copy whichever arrives first.
      expect(mergeDecision(toLite(file), [toLite(strava)])).toEqual({
        action: 'replace',
        existingId: strava.id,
      });
      expect(mergeDecision(toLite(strava), [toLite(file)]).action).toBe('skip');
    }
    // A recording that really was that much shorter is another recording: a second watch that
    // gave up after the first lap, say. Nothing was cut out of it.
    const lap = ingestActivity(
      { segments: [raw(densify(rect(400, 300), 3), NYC, 1_700_000_002)], sport: 'run' },
      'file',
      NOW,
    )!;
    expect(lap.drivenM).toBeUndefined();
    expect(isSameRun(toLite(summary(0)), toLite(lap))).toBe(false);
  });

  it('does not take another run that set off within two minutes for that copy', () => {
    // Three sides of a block on foot and the fourth, 1.5 km, by car: the file has the drive cut
    // out and is 4.5 km long.
    const onFoot: XY[] = [
      [0, 0],
      [0, 1500],
      [1500, 1500],
      [1500, 0],
    ];
    const drive = densify(
      [
        [1500, 0],
        [0, 0],
      ],
      15,
    );
    const route = densify(onFoot, 3).concat(drive.slice(1));
    const file = ingestActivity({ segments: [raw(route)], sport: 'run' }, 'file', NOW)!;
    expect(file.distanceM / 4500).toBeCloseTo(1, 1);
    expect(file.drivenM! / 1500).toBeCloseTo(1, 1);
    /** What Strava hands out for a route: every twelfth position, no times. */
    const preview = (pts: XY[], extra: Partial<ParsedActivity> = {}) => {
      const ll = place(
        pts.filter((_, i) => i % 12 === 0),
        NYC,
      );
      return ingestActivity(
        {
          segments: [{ lat: ll.map((p) => p[1]), lng: ll.map((p) => p[0]) }],
          startTime: 1_700_000_040_000,
          sport: 'run',
          sourceId: '78',
          detail: 'summary',
          ...extra,
        },
        'strava',
        NOW,
      )!;
    };
    // Somebody else's run from the same door 40 s later: 6 km round the block to the west. As
    // long as the file was before the cut, and one street is the same.
    const west: XY[] = [
      [0, 0],
      [-1500, 0],
      [-1500, 1500],
      [0, 1500],
      [0, 0],
    ];
    const other = preview(densify(west, 3));
    expect(other.distanceM / (file.distanceM + file.drivenM!)).toBeCloseTo(1, 1);
    expect(isSameRun(toLite(other), toLite(file))).toBe(false);
    expect(isSameRun(toLite(file), toLite(other))).toBe(false);
    expect(mergeDecision(toLite(other), [toLite(file)])).toEqual({ action: 'add' });
    expect(mergeDecision(toLite(file), [toLite(other)])).toEqual({ action: 'add' });
    // The preview of the run itself goes where the file goes, drive and all: the same run.
    const twin = preview(route);
    expect(isSameRun(toLite(twin), toLite(file))).toBe(true);
    expect(mergeDecision(toLite(file), [toLite(twin)]).action).toBe('replace');
    expect(mergeDecision(toLite(twin), [toLite(file)]).action).toBe('skip');
    // So is one that leaves out the first and last mile of the run. Most of the file then lies
    // nowhere near that line, and the two are told by their lengths, as before.
    const shown = route.filter(([x, y]) => Math.hypot(x, y) > 1600);
    const hidden = preview(shown, { hiddenEnds: 'both', distanceM: 6000 });
    expect(toLite(hidden).line).toBeUndefined();
    expect(isSameRun(toLite(hidden), toLite(file))).toBe(true);
    expect(mergeDecision(toLite(file), [toLite(hidden)]).action).toBe('replace');
  });
});

describe('runs cleaned by an older version', () => {
  const fresh = ingestActivity(parsed({ sport: 'run' }), 'file', NOW)!;
  /** The same run as it was stored before cleaner versions were recorded, cut differently. */
  const old: Activity = { ...fresh, id: 'file:older-cut', sourceId: 'older-cut' };
  delete old.cleaner;

  it('records which cleaner made the stored route', () => {
    expect(fresh.cleaner).toBe(CLEANER_VERSION);
    expect(toLite(fresh).cleaner).toBe(CLEANER_VERSION);
    expect('cleaner' in toLite(old)).toBe(false);
  });

  it('replaces them when the same file is imported again', () => {
    expect(mergeDecision(toLite(fresh), [toLite(old)])).toEqual({
      action: 'replace',
      existingId: 'file:older-cut',
    });
    // Also when the route came out the same, so that it is not offered again next time.
    expect(mergeDecision(toLite(fresh), [{ ...toLite(fresh), cleaner: 1 }])).toEqual({
      action: 'replace',
      existingId: fresh.id,
    });
  });

  it('never replaces a copy made by the same or a newer cleaner', () => {
    expect(mergeDecision(toLite(fresh), [toLite(fresh)]).action).toBe('skip');
    expect(mergeDecision(toLite(old), [toLite(fresh)]).action).toBe('skip');
    const newer = { ...toLite(fresh), cleaner: CLEANER_VERSION + 1 };
    expect(mergeDecision(toLite(fresh), [newer]).action).toBe('skip');
  });

  it('still prefers a recorded track over a preview line, whichever cleaner made them', () => {
    const preview = ingestActivity(
      parsed({ sourceId: '7', detail: 'summary', sport: 'run' }),
      'strava',
      NOW,
    )!;
    expect(mergeDecision(toLite(preview), [toLite(old)]).action).toBe('skip');
    expect(mergeDecision(toLite(old), [toLite(preview)]).action).toBe('replace');
  });
});

describe('routes without a recorded start time', () => {
  /** A route file with no times at all: a planner export, a race course, a drawn route. */
  function timeless(w: number, h: number, x0 = 0): ParsedActivity {
    const { lat, lng } = raw(densify(rect(w, h, x0), 3));
    return { segments: [{ lat, lng }] };
  }

  it('keeps different routes imported in the same moment apart', () => {
    const a = ingestActivity(timeless(400, 300), 'file', NOW)!;
    const b = ingestActivity(timeless(420, 310, 30), 'file', NOW + 5)!;
    expect(a.startApprox).toBe(true);
    expect(a.startTime).toBe(NOW);
    expect(a.id).not.toBe(b.id);
    expect(isSameRun(toLite(a), toLite(b))).toBe(false);
    expect(mergeDecision(toLite(b), [toLite(a)])).toEqual({ action: 'add' });
  });

  it('recognises the same route when it is imported again on another day', () => {
    const first = ingestActivity(timeless(400, 300), 'file', NOW)!;
    const again = ingestActivity(timeless(400, 300), 'file', NOW + 3 * 86_400_000)!;
    expect(again.id).toBe(first.id);
    expect(mergeDecision(toLite(again), [toLite(first)])).toEqual({
      action: 'skip',
      existingId: first.id,
    });
  });

  it('treats a start time that is only the date of the file the same way', () => {
    const fileDate = { startTime: 1_700_000_000_000, startApprox: true };
    const a = ingestActivity({ ...timeless(400, 300), ...fileDate }, 'file', NOW)!;
    const b = ingestActivity({ ...timeless(420, 310, 30), ...fileDate }, 'file', NOW)!;
    expect(a.startTime).toBe(1_700_000_000_000);
    expect(a.startApprox).toBe(true);
    expect(mergeDecision(toLite(b), [toLite(a)])).toEqual({ action: 'add' });
    // The id does not depend on the date, which changes each time such a file is exported.
    const later = ingestActivity(
      { ...timeless(400, 300), startTime: 1_700_000_600_000, startApprox: true },
      'file',
      NOW,
    )!;
    expect(later.id).toBe(a.id);
  });

  it('recognises the same route exported by another tool', () => {
    // The same line to within half a metre (other rounding), and so another id.
    const a = ingestActivity(timeless(400, 300), 'file', NOW)!;
    const nudged = timeless(400, 300);
    nudged.segments[0]!.lat = nudged.segments[0]!.lat.map((v) => v + 4e-6);
    nudged.segments[0]!.lng = nudged.segments[0]!.lng.map((v) => v - 3e-6);
    const b = ingestActivity(nudged, 'file', NOW + 86_400_000)!;
    expect(b.id).not.toBe(a.id);
    expect(mergeDecision(toLite(b), [toLite(a)])).toEqual({ action: 'skip', existingId: a.id });
    // The recording of a planned route is another matter: it has a date, and both are kept.
    const recorded = ingestActivity(parsed({ sport: 'run' }), 'file', NOW)!;
    expect(mergeDecision(toLite(recorded), [toLite(a)])).toEqual({ action: 'add' });
    expect(mergeDecision(toLite(a), [toLite(recorded)])).toEqual({ action: 'add' });
  });

  describe('round the same blocks', () => {
    // A grid of 100 m blocks. Every route below is 1600 m long and reaches the same four edges.
    const blocks = (corners: [number, number][], step = 3): ParsedActivity => {
      const { lat, lng } = raw(
        densify(
          corners.map(([i, j]): XY => [i * 100, j * 100]),
          step,
        ),
      );
      return { segments: [{ lat, lng }] };
    };
    const square: [number, number][] = [
      [0, 0],
      [4, 0],
      [4, 4],
      [0, 4],
      [0, 0],
    ];
    // The same outer blocks with each corner block left out.
    const cross: [number, number][] = [
      [1, 0],
      [3, 0],
      [3, 1],
      [4, 1],
      [4, 3],
      [3, 3],
      [3, 4],
      [1, 4],
      [1, 3],
      [0, 3],
      [0, 1],
      [1, 1],
      [1, 0],
    ];
    // One corner block left out.
    const notched: [number, number][] = [
      [0, 0],
      [4, 0],
      [4, 3],
      [3, 3],
      [3, 4],
      [0, 4],
      [0, 0],
    ];
    const route = (corners: [number, number][], step?: number) =>
      ingestActivity(blocks(corners, step), 'file', NOW)!;

    it('keeps apart routes that differ only in the corners they take', () => {
      const whole = route(square);
      for (const other of [route(cross), route(notched)]) {
        expect(other.distanceM).toBeCloseTo(whole.distanceM, 0);
        other.bbox.forEach((edge, i) => expect(edge).toBeCloseTo(whole.bbox[i]!, 5));
        expect(isSameRun(toLite(whole), toLite(other))).toBe(false);
        // Whichever comes first, the other is added: neither is dropped as already here.
        expect(mergeDecision(toLite(whole), [toLite(other)])).toEqual({ action: 'add' });
        expect(mergeDecision(toLite(other), [toLite(whole)])).toEqual({ action: 'add' });
        // And a stored one from an older cleaner is not replaced by a route it is not.
        const { cleaner: _, ...stored } = toLite(other);
        expect(mergeDecision(toLite(whole), [stored])).toEqual({ action: 'add' });
      }
    });

    it('knows the same line drawn the other way round or from another corner', () => {
      const whole = route(square);
      const reversed = route(square.slice().reverse());
      const fromAnotherCorner = route([...square.slice(2), ...square.slice(1, 3)]);
      // The same line with points every 40 m instead of every 3 m.
      const sparse = route(square, 40);
      for (const again of [reversed, fromAnotherCorner, sparse]) {
        expect(isSameRun(toLite(whole), toLite(again))).toBe(true);
        expect(mergeDecision(toLite(again), [toLite(whole)])).toEqual({
          action: 'skip',
          existingId: whole.id,
        });
      }
    });

    it('does not take a route for one of which only the box and the length are known', () => {
      // All that is kept of a run the user deleted. The line is not: no twin can be told.
      const whole = route(square);
      const { line: _, ...boxOnly } = toLite(route(cross));
      expect(boxOnly.startApprox).toBe(true);
      expect(mergeDecision(toLite(whole), [boxOnly])).toEqual({ action: 'add' });
      const { line: __, ...sameBoxOnly } = toLite(whole);
      expect(isSameRun(toLite(whole), sameBoxOnly)).toBe(false);
    });

    it('carries the line of an undated route only', () => {
      const whole = route(square);
      expect(toLite(whole).line).toBe(whole.track);
      expect('line' in toLite(ingestActivity(parsed(), 'file', NOW)!)).toBe(false);
    });
  });

  it('does not flag recorded runs, nor runs whose source states the start', () => {
    expect(ingestActivity(parsed(), 'file', NOW)!.startApprox).toBeUndefined();
    const stated = ingestActivity({ ...timeless(400, 300), startTime: 5_000 }, 'strava', NOW)!;
    expect(stated.startApprox).toBeUndefined();
    expect('startApprox' in toLite(stated)).toBe(false);
  });
});

describe('hashString', () => {
  it('is stable and spreads', () => {
    expect(hashString('abc')).toBe(hashString('abc'));
    expect(hashString('abc')).not.toBe(hashString('abd'));
    expect(hashString('')).toMatch(/^[0-9a-z]+$/);
  });
});
