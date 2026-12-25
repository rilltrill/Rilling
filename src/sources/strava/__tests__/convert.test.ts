import { describe, expect, it, vi } from 'vitest';
import { growth, proportional } from '../../../core/__tests__/cost';
import { computeLoops, ingestActivity } from '../../../core/engine';
import { DEFAULT_LOOP_PARAMS } from '../../../core/types';
import { convertStravaActivity, type Converted, type StravaActivity } from '../convert';

// On a busy machine a test here can take many times longer than usual, so the limit on how long
// a test may run is a generous one. A test that hangs still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

/*
 * Adversarial tests for turning one entry of Strava's activity list into what the engine ingests.
 *
 * They are written from how Strava's API is documented to behave, not from the code:
 *  - `map.summary_polyline` is Google's "encoded polyline" with five decimals, latitude first;
 *  - activities without GPS carry `null` or `""` there, and `[]` or `null` as start/end position;
 *  - the preview line is often cut short at both ends by the athlete's privacy settings, while
 *    `start_latlng` / `end_latlng` ([latitude, longitude]) still hold the true positions. The
 *    line is taken as it is: what the loop finder makes of it is checked with the real engine;
 *  - ids outgrow what a JavaScript number can hold from June 2027, so `id_str` is the id to use;
 *  - virtual activities carry coordinates of a place the athlete never was.
 *
 * The polyline encoder and the distance formula below are written out here on purpose: the tests
 * must not share a mistake with the code they check.
 */

// ---------------------------------------------------------------------------------------------
// Test equipment
// ---------------------------------------------------------------------------------------------

type LatLng = [lat: number, lng: number];

/** A small repeatable random generator, so a failing case can be run again. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One signed whole number in Google's polyline alphabet. */
function encodeNumber(value: number): string {
  let v = value < 0 ? ~(value << 1) : value << 1;
  let out = '';
  while (v >= 0x20) {
    out += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
    v >>>= 5;
  }
  return out + String.fromCharCode(v + 63);
}

/**
 * Google's encoded polyline at five decimals: latitude first, each point as the step from the
 * last.
 */
function encode5(points: readonly LatLng[]): string {
  let out = '';
  let prevLat = 0;
  let prevLng = 0;
  for (const [lat, lng] of points) {
    const a = Math.round(lat * 1e5);
    const b = Math.round(lng * 1e5);
    out += encodeNumber(a - prevLat) + encodeNumber(b - prevLng);
    prevLat = a;
    prevLng = b;
  }
  return out;
}

const EARTH_M = 6_371_008.8;
const RAD = Math.PI / 180;

function distanceM(a: LatLng, b: LatLng): number {
  const dLat = (b[0] - a[0]) * RAD;
  const dLng = (b[1] - a[1]) * RAD;
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * RAD) * Math.cos(b[0] * RAD) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** The point `north` and `east` metres away, on the five-decimal grid a polyline can hold. */
function offset(from: LatLng, north: number, east: number): LatLng {
  const lat = from[0] + north / (EARTH_M * RAD);
  const lng = from[1] + east / (EARTH_M * RAD * Math.cos(from[0] * RAD));
  return [Math.round(lat * 1e5) / 1e5, Math.round(lng * 1e5) / 1e5];
}

/** A square loop walked from `home` and back to it, a point every `stepM` metres. */
function squareLoop(home: LatLng, sideM: number, stepM: number): LatLng[] {
  const perSide = Math.round(sideM / stepM);
  const points: LatLng[] = [];
  for (let i = 0; i < perSide; i++) points.push(offset(home, i * stepM, 0));
  for (let i = 0; i < perSide; i++) points.push(offset(home, sideM, i * stepM));
  for (let i = 0; i < perSide; i++) points.push(offset(home, sideM - i * stepM, sideM));
  for (let i = 0; i < perSide; i++) points.push(offset(home, 0, sideM - i * stepM));
  points.push(home);
  return points;
}

const MUNICH: LatLng = [48.1371, 11.5754];
/** Two kilometres of running that is not a loop, so nothing in it depends on the ends meeting. */
const STRAIGHT: LatLng[] = Array.from({ length: 41 }, (_, i) => offset(MUNICH, i * 50, i * 10));

function run(overrides: Partial<StravaActivity> = {}): StravaActivity {
  return {
    id: 14_382_905_671,
    id_str: '14382905671',
    name: 'Morning Run',
    sport_type: 'Run',
    type: 'Run',
    start_date: '2026-11-30T07:12:44Z',
    distance: 2039.6,
    moving_time: 612,
    elapsed_time: 655,
    trainer: false,
    manual: false,
    start_latlng: [...STRAIGHT[0]!],
    end_latlng: [...STRAIGHT[STRAIGHT.length - 1]!],
    map: { summary_polyline: encode5(STRAIGHT) },
    ...overrides,
  };
}

function parsedOf(out: Converted) {
  if ('skip' in out) throw new Error(`expected an activity, got skip "${out.skip}"`);
  return out;
}

function trackOf(out: Converted): LatLng[] {
  const { parsed } = parsedOf(out);
  expect(parsed.segments).toHaveLength(1);
  const seg = parsed.segments[0]!;
  expect(seg.lat).toHaveLength(seg.lng.length);
  return seg.lat.map((lat, i): LatLng => [lat, seg.lng[i]!]);
}

function expectSamePoint(actual: LatLng | undefined, expected: LatLng): void {
  expect(actual).toBeDefined();
  expect(Math.abs(actual![0] - expected[0])).toBeLessThan(1e-9);
  expect(Math.abs(actual![1] - expected[1])).toBeLessThan(1e-9);
}

// ---------------------------------------------------------------------------------------------
// The preview line
// ---------------------------------------------------------------------------------------------

describe('summary polyline', () => {
  it("decodes the example from Google's own description of the format", () => {
    // Published reference: (38.5, -120.2), (40.7, -120.95), (43.252, -126.453).
    const out = convertStravaActivity(
      run({
        map: { summary_polyline: '_p~iF~ps|U_ulLnnqC_mqNvxq`@' },
        start_latlng: null,
        end_latlng: null,
      }),
    );
    const track = trackOf(out);
    expect(track).toHaveLength(3);
    expectSamePoint(track[0], [38.5, -120.2]);
    expectSamePoint(track[1], [40.7, -120.95]);
    expectSamePoint(track[2], [43.252, -126.453]);
  });

  it('keeps latitude and longitude apart and at five decimals, anywhere on Earth', () => {
    const random = seeded(20261205);
    for (let round = 0; round < 150; round++) {
      // All four hemispheres, the poles' neighbourhood and both sides of the date line.
      const start: LatLng = [
        Math.round((random() * 170 - 85) * 1e5) / 1e5,
        Math.round((random() * 358 - 179) * 1e5) / 1e5,
      ];
      const length = 2 + Math.floor(random() * 60);
      const truth: LatLng[] = [start];
      for (let i = 1; i < length; i++) {
        const prev = truth[i - 1]!;
        // Steps of up to about a kilometre, the odd one a long jump (a paused watch on a train).
        const scale = random() < 0.05 ? 0.5 : 0.01;
        const lat = Math.max(-89.9, Math.min(89.9, prev[0] + (random() - 0.5) * scale));
        const lng = Math.max(-179.9, Math.min(179.9, prev[1] + (random() - 0.5) * scale));
        truth.push([Math.round(lat * 1e5) / 1e5, Math.round(lng * 1e5) / 1e5]);
      }
      const out = convertStravaActivity(
        run({ map: { summary_polyline: encode5(truth) }, start_latlng: null, end_latlng: null }),
      );
      const track = trackOf(out);
      expect(track).toHaveLength(truth.length);
      for (let i = 0; i < truth.length; i++) expectSamePoint(track[i], truth[i]!);
    }
  });

  it('marks the route as preview quality and links back to the activity on Strava', () => {
    const { parsed, id } = parsedOf(convertStravaActivity(run()));
    expect(parsed.detail).toBe('summary');
    expect(id).toBe('14382905671');
    expect(parsed.sourceId).toBe('14382905671');
    expect(parsed.externalUrl).toBe('https://www.strava.com/activities/14382905671');
    // A preview line has no timestamps; inventing some would let the engine compute nonsense
    // speeds.
    expect(parsed.segments[0]!.time).toBeUndefined();
  });

  it('handles a very long line at a cost in proportion to its length', async () => {
    const POINTS = 64_000;
    /** A wandering line of `points` points, encoded as Strava sends it. */
    const lineOf = (points: number): string => {
      const random = seeded(7);
      const long: LatLng[] = [MUNICH];
      for (let i = 1; i < points; i++) {
        const prev = long[i - 1]!;
        long.push([
          Math.round((prev[0] + (random() - 0.5) * 0.001) * 1e5) / 1e5,
          Math.round((prev[1] + (random() - 0.5) * 0.001) * 1e5) / 1e5,
        ]);
      }
      return encode5(long);
    };
    const convert = (encoded: string): Converted =>
      convertStravaActivity(run({ map: { summary_polyline: encoded } }));
    const encoded = lineOf(POINTS);
    expect(trackOf(convert(encoded)).length).toBeGreaterThanOrEqual(POINTS);
    // 64 times the points, about 64 times the work: not 64 x 64 times.
    const cost = await growth(
      [POINTS / 64, POINTS],
      (points) => (points === POINTS ? encoded : lineOf(points)),
      convert,
    );
    expect(cost.ratio).toBeLessThan(proportional(64));
  }, 120_000);
});

// ---------------------------------------------------------------------------------------------
// Activities with nothing to draw
// ---------------------------------------------------------------------------------------------

describe('activities without a route', () => {
  const maps: [string, StravaActivity['map'] | undefined][] = [
    ['no map field', undefined],
    ['map: null', null],
    ['map: {}', {}],
    ['summary_polyline: null (how Strava sent it until about 2022)', { summary_polyline: null }],
    ['summary_polyline: "" (how Strava sends it now)', { summary_polyline: '' }],
    ['a line of a single point', { summary_polyline: encode5([MUNICH]) }],
    ['a polyline that is not a string', { summary_polyline: 12345 as unknown as string }],
    ['a polyline of characters outside the alphabet', { summary_polyline: '\u0000\u0001 \n' }],
  ];
  const positions: [string, number[] | null | undefined][] = [
    ['missing', undefined],
    ['null', null],
    ['[] (the treadmill case)', []],
    ['a real position', [...MUNICH]],
    ['half a position', [48.1]],
  ];

  for (const [mapLabel, map] of maps) {
    for (const [positionLabel, position] of positions) {
      it(`skips as "no-route": ${mapLabel}; start/end ${positionLabel}`, () => {
        const activity = run({ trainer: true });
        if (map === undefined) delete activity.map;
        else activity.map = map;
        if (position === undefined) {
          delete activity.start_latlng;
          delete activity.end_latlng;
        } else {
          activity.start_latlng = position;
          activity.end_latlng = position;
        }
        expect(convertStravaActivity(activity)).toEqual({ skip: 'no-route' });
      });
    }
  }

  it('does not turn a manual entry into a route out of its start and end position alone', () => {
    // Two positions and no line: joining them would draw a straight edge nobody ran.
    const out = convertStravaActivity(
      run({
        manual: true,
        map: { summary_polyline: '' },
        start_latlng: [...MUNICH],
        end_latlng: [...offset(MUNICH, 900, 300)],
      }),
    );
    expect(out).toEqual({ skip: 'no-route' });
  });
});

describe('virtual activities', () => {
  // Zwift and friends attach the coordinates of a game map laid over a real island.
  for (const label of ['VirtualRun', 'VirtualRide', 'VirtualRow']) {
    it(`never draws a ${label}, although it carries a route`, () => {
      expect(convertStravaActivity(run({ sport_type: label, type: label }))).toEqual({
        skip: 'virtual',
      });
    });
  }

  it('recognises a virtual activity from the old "type" field when "sport_type" is missing', () => {
    const activity = run({ type: 'VirtualRide' });
    delete activity.sport_type;
    expect(convertStravaActivity(activity)).toEqual({ skip: 'virtual' });
  });

  it('skips a virtual activity without a route too, for whichever reason', () => {
    const out = convertStravaActivity(
      run({ sport_type: 'VirtualRun', map: { summary_polyline: null } }),
    );
    expect('skip' in out).toBe(true);
  });

  // Once a bug, since fixed (convert.ts, convertStravaActivity): the `trainer` flag is declared on
  // StravaActivity and never read. An activity Strava marks as recorded on a treadmill or indoor
  // trainer that still carries a line (a watch left on "outdoor" mode drifting around the living
  // room, or a smart trainer replaying a recorded course) is handed to the engine as an ordinary
  // run and claims ground. Everywhere else in the app (see NOT_ON_REAL_GROUND in
  // core/parse/sport.ts) such sessions are 'other'.
  it('does not let a treadmill or trainer session claim ground as a run', () => {
    const drift = [
      MUNICH,
      offset(MUNICH, 6, 4),
      offset(MUNICH, -3, 7),
      offset(MUNICH, 2, -5),
      MUNICH,
    ];
    const out = convertStravaActivity(
      run({
        trainer: true,
        sport_type: 'Run',
        type: 'Run',
        map: { summary_polyline: encode5(drift) },
        start_latlng: [...MUNICH],
        end_latlng: [...MUNICH],
      }),
    );
    const claimsGround = 'parsed' in out && out.parsed.sport !== 'other';
    expect(claimsGround).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// Ids
// ---------------------------------------------------------------------------------------------

describe('activity ids', () => {
  it('uses id_str, not the number, once ids no longer fit a JavaScript number', () => {
    // What JSON.parse makes of a 64-bit id: the number is silently rounded, the string is exact.
    const wire =
      '{"id":9007199254740993,"id_str":"9007199254740993","sport_type":"Run","map":{"summary_polyline":' +
      JSON.stringify(encode5(STRAIGHT)) +
      '}}';
    const activity = JSON.parse(wire) as StravaActivity;
    expect(String(activity.id)).not.toBe('9007199254740993'); // the premise: precision is gone
    const { parsed, id } = parsedOf(convertStravaActivity(activity));
    expect(id).toBe('9007199254740993');
    expect(parsed.sourceId).toBe('9007199254740993');
    expect(parsed.externalUrl).toBe('https://www.strava.com/activities/9007199254740993');
  });

  it('keeps the largest 64-bit id exactly', () => {
    const { parsed, id } = parsedOf(
      convertStravaActivity(run({ id: 18446744073709552000, id_str: '18446744073709551615' })),
    );
    expect(id).toBe('18446744073709551615');
    expect(parsed.externalUrl).toBe('https://www.strava.com/activities/18446744073709551615');
  });

  it('falls back to the numeric id for replies without id_str, as a string', () => {
    // A real reply from before November 2026: an eleven-digit number and no id_str.
    const activity = run({ id: 14_382_905_671 });
    delete activity.id_str;
    const { parsed, id } = parsedOf(convertStravaActivity(activity));
    expect(id).toBe('14382905671');
    expect(typeof parsed.sourceId).toBe('string');
    expect(parsed.sourceId).toBe('14382905671');

    const empty = parsedOf(convertStravaActivity(run({ id: 77, id_str: '' })));
    expect(empty.id).toBe('77');
  });

  it('refuses a numeric id too large to be exact when there is no id_str to go by', () => {
    // The digits are already lost; whatever is left names some other activity.
    for (const id of [2 ** 53, 9007199254740993, 1e21]) {
      const activity = run({ id });
      delete activity.id_str;
      expect(convertStravaActivity(activity)).toEqual({ skip: 'no-id' });
    }
    const largestExact = run({ id: Number.MAX_SAFE_INTEGER });
    delete largestExact.id_str;
    expect(parsedOf(convertStravaActivity(largestExact)).id).toBe('9007199254740991');
  });

  it('gives two activities whose numeric ids were rounded to the same value different ids', () => {
    const a = parsedOf(convertStravaActivity(run({ id: 2 ** 53, id_str: '9007199254740992' })));
    const b = parsedOf(convertStravaActivity(run({ id: 2 ** 53, id_str: '9007199254740993' })));
    expect(a.id).not.toBe(b.id);
  });

  const unusable: [string, Partial<StravaActivity>][] = [
    ['no id at all', {}],
    ['NaN', { id: NaN }],
    ['Infinity', { id: Infinity }],
    ['a negative number', { id: -5 }],
    ['a fraction', { id: 12.5 }],
    ['a number so large it prints as 1e+21', { id: 1e21 }],
    ['a string in the numeric field', { id: '123' as unknown as number }],
    ['null', { id: null as unknown as number }],
    ['id_str with a path in it', { id_str: '123/../../athletes/1' }],
    ['id_str with a query in it', { id_str: '123?utm=x' }],
    ['id_str with spaces', { id_str: ' 123 ' }],
    ['id_str with a sign', { id_str: '-123' }],
    ['id_str in exponent form', { id_str: '1e5' }],
    ['id_str with markup', { id_str: '<img src=x onerror=alert(1)>' }],
    ['id_str that is not a string', { id_str: { toString: () => '123' } as unknown as string }],
  ];
  for (const [label, fields] of unusable) {
    it(`skips as "no-id": ${label}`, () => {
      const activity = run();
      delete activity.id;
      delete activity.id_str;
      expect(convertStravaActivity({ ...activity, ...fields })).toEqual({ skip: 'no-id' });
    });
  }

  it('only ever builds a link out of digits', () => {
    const random = seeded(99);
    const alphabet = '0123456789abcdef-+. /?#%&<>"\'\\eE\u0660\uff11';
    for (let round = 0; round < 400; round++) {
      let idStr = '';
      const length = Math.floor(random() * 24);
      for (let i = 0; i < length; i++) {
        // Mostly digits, so that plenty of candidates are nearly valid.
        idStr +=
          random() < 0.8
            ? String(Math.floor(random() * 10))
            : alphabet[Math.floor(random() * alphabet.length)]!;
      }
      const activity = run({ id_str: idStr });
      delete activity.id;
      const out = convertStravaActivity(activity);
      if ('skip' in out) {
        expect(out.skip).toBe('no-id');
        expect(idStr).not.toMatch(/^[0-9]+$/);
      } else {
        expect(idStr).toMatch(/^[0-9]+$/);
        expect(out.id).toBe(idStr);
        expect(out.parsed.externalUrl).toBe(`https://www.strava.com/activities/${idStr}`);
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Start and finish cut off by privacy settings
// ---------------------------------------------------------------------------------------------

describe('a start or finish that Strava left out of the line', () => {
  const HOME = MUNICH;

  /** What the loop finder makes of a converted run, under the rules the app starts with. */
  function claimed(out: Converted, forceClose = false) {
    const activity = ingestActivity(parsedOf(out).parsed, 'strava', Date.UTC(2026, 11, 1))!;
    expect(activity).not.toBeNull();
    if (forceClose) activity.forceClose = true;
    const loops = computeLoops(activity, DEFAULT_LOOP_PARAMS);
    return {
      areaM2: Math.round(loops.areaM2),
      loops: loops.polygons.length,
      unjoined: loops.unjoined,
    };
  }

  /** A route through `corners` (metres north and east of home), a point every `stepM` metres. */
  function along(corners: readonly [north: number, east: number][], stepM = 40): LatLng[] {
    const points: LatLng[] = [offset(HOME, ...corners[0]!)];
    for (let i = 1; i < corners.length; i++) {
      const [aN, aE] = corners[i - 1]!;
      const [bN, bE] = corners[i]!;
      const steps = Math.max(1, Math.round(Math.hypot(bN - aN, bE - aE) / stepM));
      for (let k = 1; k <= steps; k++) {
        points.push(offset(HOME, aN + ((bN - aN) * k) / steps, aE + ((bE - aE) * k) / steps));
      }
    }
    return points;
  }

  /** The corners of a route with `metres` of road taken off each end, as Strava's hiding does. */
  function hidden(corners: readonly [number, number][], metres: number): [number, number][] {
    const cut = (route: [number, number][]): [number, number][] => {
      let left = metres;
      const out = route.slice();
      while (out.length > 1) {
        const [aN, aE] = out[0]!;
        const [bN, bE] = out[1]!;
        const length = Math.hypot(bN - aN, bE - aE);
        if (length > left) {
          out[0] = [aN + ((bN - aN) * left) / length, aE + ((bE - aE) * left) / length];
          return out;
        }
        left -= length;
        out.shift();
      }
      return out;
    };
    return cut(cut(corners.slice()).reverse()).reverse();
  }

  /** The run as Strava lists it: `line` is what it shows, start and finish are where they were. */
  const listedAs = (line: LatLng[], start: LatLng, end: LatLng) =>
    convertStravaActivity(
      run({
        map: { summary_polyline: encode5(line) },
        start_latlng: [...start],
        end_latlng: [...end],
      }),
    );

  it('adds nothing to the line, and notices that the ends are missing', () => {
    // A loop from home whose first and last 200 m Strava left out.
    const loop = squareLoop(HOME, 1000, 50);
    const trimmed = loop.slice(4, -4);
    const out = listedAs(trimmed, HOME, HOME);
    const track = trackOf(out);
    expect(track).toHaveLength(trimmed.length);
    // [latitude, longitude] in, latitude and longitude out: swapped, Munich lands off Somalia.
    for (let i = 0; i < trimmed.length; i++) expectSamePoint(track[i], trimmed[i]!);
    expect(parsedOf(out).hiddenEnd).toBe(true);
    // Which ends are missing goes with the run, for the loop finder.
    expect(parsedOf(out).parsed.hiddenEnds).toBe('both');
  });

  it('says what the list tells of the missing part', () => {
    // A loop of 1 km a side from home, 4 km in all, of which Strava left out the first and the
    // last 200 m. Start and finish are the same place, and the 400 m that are missing are no
    // more than the way through home needs: nothing wanders.
    const loop = squareLoop(HOME, 1000, 50);
    const part = (line: LatLng[], start: LatLng, end: LatLng, distance?: number) =>
      parsedOf(
        convertStravaActivity(
          run({
            map: { summary_polyline: encode5(line) },
            start_latlng: [...start],
            end_latlng: [...end],
            distance,
          }),
        ),
      ).parsed.hiddenPart;
    expect(part(loop.slice(4, -4), HOME, HOME, 4000)).toEqual({ endsApartM: 0, wandersM: 0 });
    // The watch stopped 300 m before home: that is how far the run's own ends are apart.
    const stopped = loop[loop.length - 7]!;
    const short = part(loop.slice(4, -10), HOME, stopped, 3700)!;
    expect(short.endsApartM).toBeGreaterThanOrEqual(299);
    expect(short.endsApartM).toBeLessThanOrEqual(301);
    expect(short.wandersM).toBe(0);
    // Strava says the run was 6 km long. The line shows 3.6 km of it, and the way through home
    // needs 400 m: 2,000 m are over, less the 600 m (a tenth) that a distance may be out by.
    const wanders = part(loop.slice(4, -4), HOME, HOME, 6000)!;
    expect(wanders.endsApartM).toBe(0);
    expect(wanders.wandersM).toBeGreaterThanOrEqual(1395);
    expect(wanders.wandersM).toBeLessThanOrEqual(1405);
    // Within that tenth nothing is over, and without a distance nothing is known.
    expect(part(loop.slice(4, -4), HOME, HOME, 4400)!.wandersM).toBe(0);
    expect(part(loop.slice(4, -4), HOME, HOME, undefined)).toEqual({
      endsApartM: 0,
      wandersM: 0,
    });
    expect(part(loop.slice(4, -4), HOME, HOME, NaN)!.wandersM).toBe(0);
    // One end missing: the other is taken from where Strava reports it, next to the line's.
    expect(part(loop.slice(4), HOME, HOME, 4000)).toEqual({ endsApartM: 0, wandersM: 0 });
    // Whole metres, so that the same run gives the same key for its loops every time.
    expect(Number.isInteger(short.endsApartM) && Number.isInteger(wanders.wandersM)).toBe(true);
    // A run that came whole says nothing.
    const whole = listedAs(loop, loop[0]!, loop[loop.length - 1]!);
    expect(parsedOf(whole).parsed).not.toHaveProperty('hiddenEnds');
    expect(parsedOf(whole).parsed).not.toHaveProperty('hiddenPart');
  });

  it('notices a single missing end, and one whose other end Strava does not give', () => {
    const loop = squareLoop(HOME, 1000, 50);
    const startOnly = listedAs(loop.slice(4), HOME, HOME);
    expect(trackOf(startOnly)).toHaveLength(loop.length - 4);
    expect(parsedOf(startOnly).hiddenEnd).toBe(true);
    expect(parsedOf(startOnly).parsed.hiddenEnds).toBe('start');

    const endOnly = listedAs(loop.slice(0, -4), HOME, HOME);
    expect(trackOf(endOnly)).toHaveLength(loop.length - 4);
    expect(parsedOf(endOnly).hiddenEnd).toBe(true);
    expect(parsedOf(endOnly).parsed.hiddenEnds).toBe('finish');

    for (const missing of ['start_latlng', 'end_latlng'] as const) {
      const out = convertStravaActivity(
        run({
          map: { summary_polyline: encode5(loop.slice(4, -4)) },
          start_latlng: [...HOME],
          end_latlng: [...HOME],
          [missing]: null,
        }),
      );
      expect(trackOf(out)).toHaveLength(loop.length - 8);
      expect(parsedOf(out).hiddenEnd).toBe(true);
      // Only the end Strava does give can be seen to be missing.
      expect(parsedOf(out).parsed.hiddenEnds).toBe(missing === 'start_latlng' ? 'finish' : 'start');
    }
  });

  it('notices nothing when the line already starts and ends where the run did', () => {
    const whole = convertStravaActivity(run());
    expect(trackOf(whole)).toHaveLength(STRAIGHT.length);
    expect(parsedOf(whole).hiddenEnd).toBe(false);
    expect(parsedOf(whole).parsed).not.toHaveProperty('hiddenEnds');

    // A metre off is the rounding of the format, not a missing stretch.
    const nudged = convertStravaActivity(
      run({
        start_latlng: [STRAIGHT[0]![0] + 0.000004, STRAIGHT[0]![1] - 0.000004],
        end_latlng: [STRAIGHT[40]![0] - 0.000004, STRAIGHT[40]![1] + 0.000004],
      }),
    );
    expect(trackOf(nudged)).toHaveLength(STRAIGHT.length);
    expect(parsedOf(nudged).hiddenEnd).toBe(false);
    expect(parsedOf(nudged).parsed).not.toHaveProperty('hiddenEnds');
  });

  it('takes an end 20 m or more from the line as missing, and a nearer one as there', () => {
    const last = STRAIGHT[STRAIGHT.length - 1]!;
    for (const [metres, missing] of [
      [5, false],
      [17, false],
      [23, true],
      [150, true],
    ] as const) {
      const atStart = convertStravaActivity(
        run({ start_latlng: offset(STRAIGHT[0]!, 0, -metres) }),
      );
      expect(parsedOf(atStart).hiddenEnd, `start ${metres} m off`).toBe(missing);
      expect(parsedOf(atStart).parsed.hiddenEnds, `start ${metres} m off`).toBe(
        missing ? 'start' : undefined,
      );
      const atEnd = convertStravaActivity(run({ end_latlng: offset(last, metres, 0) }));
      expect(parsedOf(atEnd).hiddenEnd, `finish ${metres} m off`).toBe(missing);
      expect(parsedOf(atEnd).parsed.hiddenEnds, `finish ${metres} m off`).toBe(
        missing ? 'finish' : undefined,
      );
    }
  });

  it('never adds a point, wherever Strava says the run began and ended', () => {
    const random = seeded(424242);
    let noticed = 0;
    for (let round = 0; round < 400; round++) {
      // Strava hides up to a mile (1,609 m) round a chosen address; the typical gap is ~100 m.
      // A position hundreds of kilometres off is damage, and no more a part of the route.
      const gap = () => {
        const kind = random();
        if (kind < 0.25) return random() * 15;
        if (kind < 0.8) return 25 + random() * 1600;
        return 10_000 + random() * 500_000;
      };
      const startBearing = random() * 2 * Math.PI;
      const endBearing = random() * 2 * Math.PI;
      const startGap = gap();
      const endGap = gap();
      const start = offset(
        STRAIGHT[0]!,
        Math.cos(startBearing) * startGap,
        Math.sin(startBearing) * startGap,
      );
      const end = offset(
        STRAIGHT[40]!,
        Math.cos(endBearing) * endGap,
        Math.sin(endBearing) * endGap,
      );
      const out = convertStravaActivity(run({ start_latlng: start, end_latlng: end }));
      const track = trackOf(out);
      expect(track).toHaveLength(STRAIGHT.length);
      expectSamePoint(track[0], STRAIGHT[0]!);
      expectSamePoint(track[track.length - 1], STRAIGHT[40]!);
      const missing = startGap >= 25 || endGap >= 25;
      expect(parsedOf(out).hiddenEnd).toBe(missing);
      if (missing) noticed++;
    }
    expect(noticed).toBeGreaterThan(200);
    expect(noticed).toBeLessThan(400);
  });

  describe('claims no ground that nobody ran round', () => {
    // An out-and-back along a road with a corner in it: north from home, then east, and the same
    // way back. It encloses nothing, whatever Strava hides of it. A straight line from home to
    // where the route comes into view cuts the corner; with the way back it fenced in up to
    // twelve hectares, which is why no such line is drawn any more.
    it('for the whole out-and-back, to begin with', () => {
      const route: [number, number][] = [
        [0, 0],
        [300, 0],
        [300, 2300],
        [300, 0],
        [0, 0],
      ];
      expect(claimed(listedAs(along(route), HOME, HOME))).toMatchObject({ areaM2: 0, loops: 0 });
    });

    it('when 600 m of road are hidden at the start and 215 m at the finish', () => {
      const visible = along([
        [300, 300],
        [300, 2300],
        [300, 300],
        [300, 0],
        [215, 0],
      ]);
      const out = listedAs(visible, HOME, HOME);
      expect(trackOf(out)).toHaveLength(visible.length);
      expect(parsedOf(out).hiddenEnd).toBe(true);
      expect(claimed(out)).toMatchObject({ areaM2: 0, loops: 0 });
    });

    for (const metres of [200, 400, 800, 1600]) {
      it(`when Strava hides ${metres} m at each end and the watch was stopped ${metres / 2} m before home`, () => {
        // The same distance off both ends is Strava's ordinary setting; 1,600 m is the most.
        const stop = metres / 2;
        // The corner lies inside the hidden stretch.
        const corner = metres * 0.75;
        const route: [number, number][] = [
          [0, 0],
          [corner, 0],
          [corner, metres * 6],
          [corner, 0],
          [stop, 0],
        ];
        const finish = offset(HOME, stop, 0);
        expect(claimed(listedAs(along(route), HOME, finish))).toMatchObject({ areaM2: 0 });
        const visible = along(hidden(route, metres));
        const out = listedAs(visible, HOME, finish);
        expect(trackOf(out)).toHaveLength(visible.length);
        expect(parsedOf(out).hiddenEnd).toBe(true);
        expect(claimed(out)).toMatchObject({ areaM2: 0, loops: 0 });
      });
    }

    it('when 170 m are hidden round a corner at the start and 25 m at the finish', () => {
      const visible = along(
        [
          [120, 50],
          [120, 1500],
          [120, 50],
          [120, 0],
          [25, 0],
        ],
        15,
      );
      const out = listedAs(visible, HOME, HOME);
      expect(parsedOf(out).hiddenEnd).toBe(true);
      expect(claimed(out)).toMatchObject({ areaM2: 0, loops: 0 });
    });

    it('leaves a true loop with hidden ends open, for the user to close by hand', () => {
      // The price of drawing nothing: 400 m hidden at each end of a loop round a block leaves
      // the two ends of the line 800 m apart, and the loop finder does not join ends that far.
      const route: [number, number][] = [
        [0, 0],
        [800, 0],
        [800, 1500],
        [0, 1500],
        [0, 0],
      ];
      const whole = claimed(listedAs(along(route), HOME, HOME));
      expect(whole.loops).toBe(1);
      expect(whole.areaM2).toBeGreaterThan(1_150_000);

      const out = listedAs(along(hidden(route, 400)), HOME, HOME);
      expect(parsedOf(out).hiddenEnd).toBe(true);
      expect(claimed(out)).toEqual({ areaM2: 0, loops: 0, unjoined: 'far' });
      // "Close the loop" on the run's card joins the two ends that are there: a little less
      // than the whole loop, and nothing outside it.
      const byHand = claimed(out, true);
      expect(byHand.loops).toBe(1);
      expect(byHand.areaM2).toBeGreaterThan(1_000_000);
      expect(byHand.areaM2).toBeLessThanOrEqual(whole.areaM2);
    });

    it('still closes a loop whose hidden ends leave the line nearly closed', () => {
      // 50 m off each end of a loop: the two ends are 100 m apart, which the loop finder joins
      // under its own rule for a finish near the start.
      const route: [number, number][] = [
        [0, 0],
        [800, 0],
        [800, 1500],
        [0, 1500],
        [0, 0],
      ];
      const out = listedAs(along(hidden(route, 50)), HOME, HOME);
      expect(parsedOf(out).hiddenEnd).toBe(true);
      const found = claimed(out);
      expect(found.loops).toBe(1);
      expect(found.unjoined).toBeUndefined();
      expect(found.areaM2).toBeGreaterThan(1_150_000);
      expect(found.areaM2).toBeLessThanOrEqual(1_200_000 + 2000);
    });
  });

  it('measures the gap on the globe, so it also works across the date line', () => {
    const fiji: LatLng[] = Array.from({ length: 20 }, (_, i): LatLng => [
      -16.8,
      179.9995 - i * 0.0005,
    ]);
    const start: LatLng = [-16.8, -179.9995]; // about 105 m east of the first point, across 180°
    const end: LatLng = [-16.8, 179.989]; // about 105 m west of the last point
    expect(distanceM(start, fiji[0]!)).toBeGreaterThan(60);
    expect(distanceM(start, fiji[0]!)).toBeLessThan(200);
    const out = convertStravaActivity(
      run({ map: { summary_polyline: encode5(fiji) }, start_latlng: start, end_latlng: end }),
    );
    expect(trackOf(out)).toHaveLength(fiji.length);
    expect(parsedOf(out).hiddenEnd).toBe(true);
    // Ten metres from the first point, across 180°: no gap, although the longitudes differ by
    // nearly 360.
    const closer: LatLng[] = fiji.map(([lat, lng]): LatLng => [lat, lng + 0.00045]);
    const justAcross: LatLng = [-16.8, -179.99995];
    expect(distanceM(justAcross, closer[0]!)).toBeLessThan(15);
    const near = convertStravaActivity(
      run({
        map: { summary_polyline: encode5(closer) },
        start_latlng: justAcross,
        end_latlng: [...closer[closer.length - 1]!],
      }),
    );
    expect(parsedOf(near).hiddenEnd).toBe(false);
  });

  const junk: [string, unknown][] = [
    ['null', null],
    ['[]', []],
    ['one number', [48.1371]],
    ['NaN', [NaN, NaN]],
    ['Infinity', [Infinity, 11.5754]],
    ['latitude beyond the pole', [91, 11.5754]],
    ['longitude beyond 180', [48.1371, 181]],
    ['"null island" (0, 0), what devices report before the first fix', [0, 0]],
    ['numbers as text', ['48.1375', '11.5754']],
    ['nulls', [null, null]],
    ['an object', { lat: 48.1375, lng: 11.5754 }],
    ['a string', '48.1375,11.5754'],
    ['nested arrays', [[48.1375, 11.5754]]],
  ];
  for (const [label, value] of junk) {
    it(`leaves the line alone and notices nothing when start/end is ${label}`, () => {
      const out = convertStravaActivity(
        run({ start_latlng: value as number[] | null, end_latlng: value as number[] | null }),
      );
      const track = trackOf(out);
      expect(track).toHaveLength(STRAIGHT.length);
      for (let i = 0; i < STRAIGHT.length; i++) expectSamePoint(track[i], STRAIGHT[i]!);
      expect(parsedOf(out).hiddenEnd).toBe(false);
    });
  }

  it('does not take a position that is no place on Earth for a start, however close it seems', () => {
    // (0, 0) is what a device reports before it knows where it is; a latitude past the pole is
    // plain damage. Neither says anything about where the run began.
    const gulfOfGuinea: LatLng[] = Array.from({ length: 10 }, (_, i): LatLng => [
      0.002 + i * 0.0005,
      0.002,
    ]);
    expect(distanceM([0, 0], gulfOfGuinea[0]!)).toBeLessThan(400);
    const nearNull = convertStravaActivity(
      run({
        map: { summary_polyline: encode5(gulfOfGuinea) },
        start_latlng: [0, 0],
        end_latlng: [0, 0],
      }),
    );
    expect(trackOf(nearNull)).toHaveLength(gulfOfGuinea.length);
    expect(parsedOf(nearNull).hiddenEnd).toBe(false);

    const arctic: LatLng[] = Array.from({ length: 10 }, (_, i): LatLng => [
      89.999 - i * 0.0005,
      10,
    ]);
    const pastThePole = convertStravaActivity(
      run({
        map: { summary_polyline: encode5(arctic) },
        start_latlng: [90.002, 10],
        end_latlng: null,
      }),
    );
    expect(trackOf(pastThePole)).toHaveLength(arctic.length);
    expect(parsedOf(pastThePole).hiddenEnd).toBe(false);
    const wrapped: LatLng[] = Array.from({ length: 10 }, (_, i): LatLng => [
      10,
      179.999 - i * 0.0005,
    ]);
    const pastTheDateLine = convertStravaActivity(
      run({
        map: { summary_polyline: encode5(wrapped) },
        start_latlng: [10, 180.002],
        end_latlng: null,
      }),
    );
    expect(trackOf(pastTheDateLine)).toHaveLength(wrapped.length);
    expect(parsedOf(pastTheDateLine).hiddenEnd).toBe(false);
  });

  it('does not change the activity it was given', () => {
    const loop = squareLoop(MUNICH, 600, 50);
    const activity = run({
      map: { summary_polyline: encode5(loop.slice(3, -3)) },
      start_latlng: [...MUNICH],
      end_latlng: [...MUNICH],
    });
    const before = structuredClone(activity);
    Object.freeze(activity.start_latlng);
    Object.freeze(activity.end_latlng);
    Object.freeze(activity.map);
    Object.freeze(activity);
    convertStravaActivity(activity);
    expect(activity).toEqual(before);
  });
});

// ---------------------------------------------------------------------------------------------
// The other fields
// ---------------------------------------------------------------------------------------------

describe('details', () => {
  it('reads start_date as the UTC instant and ignores the misleading start_date_local', () => {
    // start_date_local is wall-clock time with a "Z" stuck on; reading it as UTC is hours off.
    const activity = {
      ...run({ start_date: '2026-11-30T07:12:44Z' }),
      start_date_local: '2026-11-30T18:12:44Z',
      timezone: '(GMT+11:00) Australia/Sydney',
    };
    const { parsed } = parsedOf(convertStravaActivity(activity));
    expect(parsed.startTime).toBe(Date.UTC(2026, 10, 30, 7, 12, 44));
  });

  it('leaves the start time out when the date is missing or unreadable, rather than NaN', () => {
    for (const value of [
      undefined,
      null,
      '',
      'yesterday',
      1_764_486_764,
      {},
      '2026-13-45T99:99:99Z',
    ]) {
      const { parsed } = parsedOf(
        convertStravaActivity(run({ start_date: value as unknown as string })),
      );
      expect(parsed.startTime, String(value)).toBeUndefined();
      expect('startTime' in parsed, String(value)).toBe(false);
    }
  });

  it('passes on distance in metres and prefers moving time over elapsed time', () => {
    const { parsed } = parsedOf(convertStravaActivity(run()));
    expect(parsed.distanceM).toBe(2039.6);
    expect(parsed.durationS).toBe(612);

    const noMoving = run({ elapsed_time: 655 });
    delete noMoving.moving_time;
    expect(parsedOf(convertStravaActivity(noMoving)).parsed.durationS).toBe(655);
    const nullMoving = run({ moving_time: null as unknown as number, elapsed_time: 655 });
    expect(parsedOf(convertStravaActivity(nullMoving)).parsed.durationS).toBe(655);
  });

  it('leaves out distance and duration that are not usable numbers', () => {
    for (const value of [0, -1, NaN, '5000', null, undefined, {}, [5000]]) {
      const { parsed } = parsedOf(
        convertStravaActivity(
          run({
            distance: value as unknown as number,
            moving_time: value as unknown as number,
            elapsed_time: value as unknown as number,
          }),
        ),
      );
      expect(parsed.distanceM, JSON.stringify(value)).toBeUndefined();
      expect(parsed.durationS, JSON.stringify(value)).toBeUndefined();
    }
  });

  // Once a bug, since fixed (convert.ts, convertStravaActivity, distance and duration): "a number
  // greater than zero" also lets Infinity through, and JSON can carry it:
  // JSON.parse('{"distance":1e999}') is Infinity. The engine trusts a reported distance
  // (core/engine.ts), so one such entry turns every total into "Infinity km", and a backup made
  // afterwards writes it as null, which restoring then rejects. Strava itself will not send this; a
  // custom API address (Advanced) or a broken proxy can.
  it('does not pass on a distance or duration that JSON turned into Infinity', () => {
    const wire = JSON.parse('{"distance":1e999,"moving_time":1e999}') as StravaActivity;
    const { parsed } = parsedOf(convertStravaActivity(run(wire)));
    expect(parsed.distanceM === undefined || Number.isFinite(parsed.distanceM)).toBe(true);
    expect(parsed.durationS === undefined || Number.isFinite(parsed.durationS)).toBe(true);
  });

  it('tidies the name and survives names that are not text', () => {
    expect(parsedOf(convertStravaActivity(run({ name: '  Lunch loop \n' }))).parsed.name).toBe(
      'Lunch loop',
    );
    for (const value of ['', '   ', null, undefined, 42, {}, ['x']]) {
      const { parsed } = parsedOf(convertStravaActivity(run({ name: value as unknown as string })));
      expect('name' in parsed, JSON.stringify(value)).toBe(false);
    }
    const long = parsedOf(convertStravaActivity(run({ name: 'x'.repeat(5000) }))).parsed.name!;
    expect(long.length).toBeLessThanOrEqual(200);
    expect(long.length).toBeGreaterThan(50);
  });

  it('keeps markup in a name as plain text (the page must escape it, not this function)', () => {
    const name = '<img src=x onerror=alert(1)> & "friends"';
    expect(parsedOf(convertStravaActivity(run({ name }))).parsed.name).toBe(name);
  });

  // Once a bug, since fixed (convert.ts, convertStravaActivity, the name): `name.trim().slice(0,
  // 200)` counts UTF-16 units, so a long name is cut through the middle of an emoji whenever the
  // cut lands inside one. What is left ends in half a character, which shows as "�" in the run list
  // and makes encodeURIComponent throw. Emoji in activity names are everyday on Strava; names this
  // long are rare, hence low severity.
  it('does not cut a long name in the middle of an emoji', () => {
    const name = `a${'🏃'.repeat(150)}`; // the 200th unit is the first half of an emoji
    const out = parsedOf(convertStravaActivity(run({ name }))).parsed.name!;
    // Counted in characters, so that a fix cutting on whole characters passes as well.
    expect(Array.from(out).length).toBeLessThanOrEqual(200);
    // encodeURIComponent refuses half an emoji, which makes it a handy detector for one.
    expect(() => encodeURIComponent(out)).not.toThrow();
  });

  it('maps the outdoor foot sports and prefers sport_type over the deprecated type', () => {
    const sportOf = (sport_type: string | undefined, type?: string) => {
      const activity = run();
      delete activity.sport_type;
      delete activity.type;
      if (sport_type !== undefined) activity.sport_type = sport_type;
      if (type !== undefined) activity.type = type;
      return parsedOf(convertStravaActivity(activity)).parsed.sport;
    };
    expect(sportOf('Run', 'Run')).toBe('run');
    // The old "type" list has no TrailRun: Strava sends type "Run" next to sport_type "TrailRun".
    expect(sportOf('TrailRun', 'Run')).toBe('trail-run');
    expect(sportOf('Walk', 'Walk')).toBe('walk');
    expect(sportOf('Hike', 'Hike')).toBe('hike');
    expect(sportOf('Ride', 'Ride')).toBe('ride');
    expect(sportOf(undefined, 'Run')).toBe('run');
    expect(sportOf('Swim', 'Swim')).toBe('other');
    expect(sportOf('AlpineSki', 'AlpineSki')).toBe('other');
  });

  it('accepts every sport Strava lists, and ones it has not invented yet', () => {
    const sports =
      'AlpineSki BackcountrySki Badminton Basketball Canoeing Cricket Crossfit Dance EBikeRide Elliptical EMountainBikeRide Golf GravelRide Handcycle HighIntensityIntervalTraining Hike IceSkate InlineSkate Kayaking Kitesurf MountainBikeRide NordicSki Padel PhysicalTherapy Pickleball Pilates Racquetball Ride RockClimbing RollerSki Rowing Run Sail Skateboard Snowboard Snowshoe Soccer Squash StairStepper StandUpPaddling Surfing Swim TableTennis Tennis TrailRun Velomobile VirtualRide VirtualRow VirtualRun Volleyball Walk WeightTraining Wheelchair Windsurf Workout Yoga Frobnication2027';
    const allowed = [undefined, 'run', 'trail-run', 'walk', 'hike', 'ride', 'other'];
    for (const sport of sports.split(' ')) {
      const out = convertStravaActivity(run({ sport_type: sport, type: sport }));
      if (sport.startsWith('Virtual')) {
        expect(out, sport).toEqual({ skip: 'virtual' });
      } else {
        expect(allowed, sport).toContain(parsedOf(out).parsed.sport);
      }
    }
    for (const value of [null, 42, {}, ['Run'], '']) {
      const out = convertStravaActivity(
        run({ sport_type: value as unknown as string, type: value as unknown as string }),
      );
      expect(allowed, JSON.stringify(value)).toContain(parsedOf(out).parsed.sport);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Anything at all
// ---------------------------------------------------------------------------------------------

describe('hostile input', () => {
  const POLYLINE_CHARS = Array.from({ length: 64 }, (_, i) => String.fromCharCode(63 + i)).join('');

  function randomValue(random: () => number, depth = 0): unknown {
    const pick = Math.floor(random() * (depth > 1 ? 9 : 12));
    switch (pick) {
      case 0:
        return null;
      case 1:
        return undefined;
      case 2:
        return random() < 0.5;
      case 3:
        return Math.round((random() - 0.5) * 400 * 1e5) / 1e5;
      case 4:
        return [NaN, Infinity, -Infinity, 0, -0, 2 ** 53, 1e21, -1][Math.floor(random() * 8)];
      case 5:
        return [
          '',
          'Run',
          'VirtualRide',
          '123',
          '2026-11-30T07:12:44Z',
          '🏃'.repeat(120),
          '\u0000',
        ][Math.floor(random() * 7)];
      case 6: {
        let s = '';
        const n = Math.floor(random() * 40);
        for (let i = 0; i < n; i++) s += POLYLINE_CHARS[Math.floor(random() * 64)];
        return s;
      }
      case 7:
        return encode5(STRAIGHT.slice(0, 2 + Math.floor(random() * 30)));
      case 8:
        return String.fromCharCode(
          ...Array.from({ length: 12 }, () => Math.floor(random() * 0xffff)),
        );
      case 9:
        return Array.from({ length: Math.floor(random() * 4) }, () =>
          randomValue(random, depth + 1),
        );
      case 10:
        return {
          summary_polyline: randomValue(random, depth + 1),
          id: randomValue(random, depth + 1),
        };
      default:
        return {};
    }
  }

  const FIELDS = [
    'id',
    'id_str',
    'name',
    'sport_type',
    'type',
    'start_date',
    'distance',
    'moving_time',
    'elapsed_time',
    'trainer',
    'manual',
    'start_latlng',
    'end_latlng',
    'map',
  ] as const;

  it('never throws on an entry built from random field values, and never emits a broken result', () => {
    const random = seeded(31337);
    let converted = 0;
    for (let round = 0; round < 4000; round++) {
      // Start from a good activity and spoil a few fields, so that many cases get far into the
      // code.
      const activity: Record<string, unknown> = { ...run() };
      const spoil = 1 + Math.floor(random() * 4);
      for (let i = 0; i < spoil; i++) {
        const field = FIELDS[Math.floor(random() * FIELDS.length)]!;
        const value = randomValue(random);
        // Non-finite distance and duration have a test (and a bug report) of their own above.
        if ((field === 'distance' || field.endsWith('_time')) && value === Infinity) continue;
        if (value === undefined) delete activity[field];
        else activity[field] = value;
      }
      let out: Converted;
      try {
        out = convertStravaActivity(activity as StravaActivity);
      } catch (err) {
        throw new Error(`threw on ${JSON.stringify(activity)}: ${String(err)}`, { cause: err });
      }
      if ('skip' in out) {
        expect(['no-id', 'no-route', 'virtual']).toContain(out.skip);
        continue;
      }
      converted++;
      const { parsed, id } = out;
      expect(id).toMatch(/^[0-9]+$/);
      expect(parsed.sourceId).toBe(id);
      expect(parsed.externalUrl).toBe(`https://www.strava.com/activities/${id}`);
      expect(parsed.segments).toHaveLength(1);
      const seg = parsed.segments[0]!;
      expect(seg.lat.length).toBeGreaterThanOrEqual(2);
      expect(seg.lng).toHaveLength(seg.lat.length);
      for (const key of ['startTime', 'distanceM', 'durationS'] as const) {
        if (key in parsed) expect(Number.isFinite(parsed[key]), key).toBe(true);
      }
      if ('name' in parsed) {
        expect(typeof parsed.name).toBe('string');
        expect(parsed.name!.length).toBeGreaterThan(0);
        expect(Array.from(parsed.name!).length).toBeLessThanOrEqual(200);
      }
    }
    // The generator must not be so hostile that nothing gets through.
    expect(converted).toBeGreaterThan(500);
  });

  it('answers quickly on polylines built to make a decoder spin or overflow', async () => {
    // Each at `n` 64ths of its full length.
    const cases: ((n: number) => string)[] = [
      (n) => '~'.repeat(3125 * n), // one number that never ends
      (n) => '_'.repeat(3125 * n), // the same with zero payload
      (n) => '?'.repeat(3125 * n), // a hundred thousand points on top of each other
      (n) => `${encode5(STRAIGHT)}${'~'.repeat(80 * n)}`, // good data with an endless tail
      (n) => `${'~'.repeat(12)}?${'~'.repeat(12)}?`.repeat(32 * n), // far beyond any coordinate
      () => encode5(STRAIGHT).slice(0, -1), // cut off in the middle of the last number
      () => encode5(STRAIGHT).split('').reverse().join(''),
    ];
    const convert = (polyline: string): Converted =>
      convertStravaActivity(run({ map: { summary_polyline: polyline } }));
    for (const build of cases) {
      const out = convert(build(64));
      if ('parsed' in out) {
        const seg = out.parsed.segments[0]!;
        expect(seg.lng).toHaveLength(seg.lat.length);
      }
      // "Quickly": a decoder that spins costs more per character the longer the line is. 64
      // times the line must cost about 64 times as much, not 64 x 64 times.
      const cost = await growth([1, 64], build, convert);
      expect(cost.ratio, build(1).slice(0, 12)).toBeLessThan(proportional(64));
    }
  }, 120_000);

  // Once a bug, since fixed (convert.ts, convertStravaActivity, first use of `a`): an entry of the
  // list that is not an object makes the function throw a TypeError ("Cannot read properties of
  // null"). The sync loop in index.ts converts the entries one after the other without a guard, so
  // a single `null` in a page of 200 aborts the whole sync with that raw message as the error shown
  // to the user. The interface's own comment says "trust nothing".
  it('skips an entry that is not an object instead of throwing', () => {
    for (const entry of [null, undefined, 42, 'activity', true]) {
      const out = convertStravaActivity(entry as unknown as StravaActivity);
      expect('skip' in out).toBe(true);
    }
  });

  it('skips arrays and empty objects without throwing', () => {
    expect(convertStravaActivity([] as unknown as StravaActivity)).toEqual({ skip: 'no-id' });
    expect(convertStravaActivity({})).toEqual({ skip: 'no-id' });
  });
});
