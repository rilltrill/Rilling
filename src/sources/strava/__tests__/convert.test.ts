import { describe, expect, it, vi } from 'vitest';
import { growth, proportional } from '../../../core/__tests__/cost';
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
 *    `start_latlng` / `end_latlng` ([latitude, longitude]) still hold the true positions;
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

describe('start and end repair', () => {
  it('closes a loop from home whose first and last 200 m Strava left out of the line', () => {
    const loop = squareLoop(MUNICH, 1000, 50);
    const trimmed = loop.slice(4, -4);
    const out = convertStravaActivity(
      run({
        map: { summary_polyline: encode5(trimmed) },
        start_latlng: [...MUNICH],
        end_latlng: [...MUNICH],
      }),
    );
    const track = trackOf(out);
    expect(track).toHaveLength(trimmed.length + 2);
    // [latitude, longitude] in, latitude and longitude out: swapped, Munich lands off Somalia.
    expectSamePoint(track[0], MUNICH);
    expectSamePoint(track[track.length - 1], MUNICH);
    for (let i = 0; i < trimmed.length; i++) expectSamePoint(track[i + 1], trimmed[i]!);
  });

  it('leaves a single missing end alone', () => {
    // One straight stitch on its own can cut a corner and, together with the way back, fence in
    // ground nobody ran around. A loop from home loses both ends to a privacy zone, and that is
    // the case worth mending; a line that already reaches one end is taken as it is.
    const loop = squareLoop(MUNICH, 1000, 50);
    const startOnly = trackOf(
      convertStravaActivity(
        run({
          map: { summary_polyline: encode5(loop.slice(4)) },
          start_latlng: [...MUNICH],
          end_latlng: [...MUNICH],
        }),
      ),
    );
    expect(startOnly).toHaveLength(loop.length - 4);
    expectSamePoint(startOnly[0], loop[4]!);

    const endOnly = trackOf(
      convertStravaActivity(
        run({
          map: { summary_polyline: encode5(loop.slice(0, -4)) },
          start_latlng: [...MUNICH],
          end_latlng: [...MUNICH],
        }),
      ),
    );
    expect(endOnly).toHaveLength(loop.length - 4);
    expectSamePoint(endOnly[endOnly.length - 1], loop[loop.length - 5]!);

    // Nor is one end mended when Strava does not say where the other was.
    for (const missing of ['start_latlng', 'end_latlng'] as const) {
      const track = trackOf(
        convertStravaActivity(
          run({
            map: { summary_polyline: encode5(loop.slice(4, -4)) },
            start_latlng: [...MUNICH],
            end_latlng: [...MUNICH],
            [missing]: null,
          }),
        ),
      );
      expect(track).toHaveLength(loop.length - 8);
    }
  });

  it('adds nothing when the line already starts and ends where the run did', () => {
    const track = trackOf(convertStravaActivity(run()));
    expect(track).toHaveLength(STRAIGHT.length);

    // A metre off is the rounding of the format, not a missing stretch.
    const nudged = trackOf(
      convertStravaActivity(
        run({
          start_latlng: [STRAIGHT[0]![0] + 0.000004, STRAIGHT[0]![1] - 0.000004],
          end_latlng: [STRAIGHT[40]![0] - 0.000004, STRAIGHT[40]![1] + 0.000004],
        }),
      ),
    );
    expect(nudged).toHaveLength(STRAIGHT.length);
  });

  it('stitches gaps the size of a privacy zone and ignores absurd ones, in every direction', () => {
    const random = seeded(424242);
    let mended = 0;
    for (let round = 0; round < 400; round++) {
      // Strava hides up to a mile (1,609 m) around a chosen address; the typical gap is ~100 m.
      // Both ends lose about as much: here the finish gap is within a fifth of the start gap.
      const absurdGap = () => 10_000 + random() * 500_000;
      const startInZone = random() < 0.7;
      const endInZone = random() < 0.7;
      const startBearing = random() * 2 * Math.PI;
      const endBearing = random() * 2 * Math.PI;
      const zoneGap = 80 + random() * 1300;
      const startGap = startInZone ? zoneGap : absurdGap();
      const endGap = endInZone ? zoneGap * (0.8 + random() * 0.4) : absurdGap();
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
      const track = trackOf(convertStravaActivity(run({ start_latlng: start, end_latlng: end })));
      if (startInZone && endInZone) {
        mended++;
        expect(track).toHaveLength(STRAIGHT.length + 2);
        expectSamePoint(track[0], start);
        expectSamePoint(track[track.length - 1], end);
      } else {
        // An end that makes no sense casts doubt on the other: the line is left as Strava drew it.
        expect(track).toHaveLength(STRAIGHT.length);
        expectSamePoint(track[0], STRAIGHT[0]!);
        expectSamePoint(track[track.length - 1], STRAIGHT[40]!);
      }
      // Whatever was added is a position Strava gave us, never an invented one, and never far.
      expect(distanceM(track[0]!, track[1]!)).toBeLessThan(1700);
      expect(distanceM(track[track.length - 2]!, track[track.length - 1]!)).toBeLessThan(1700);
    }
    expect(mended).toBeGreaterThan(100);
    expect(mended).toBeLessThan(300);
  });

  describe('ends cut by different amounts', () => {
    // An out-and-back along a road with a corner in it: 300 m north from home, then east for two
    // kilometres, and the same way back. It encloses nothing. If the line starts 300 m past the
    // corner (600 m of road hidden) but ends at the front door, a straight stitch from home to
    // the start of the line cuts the corner and fences in a triangle of 45,000 m² that nobody
    // ran around.
    const home = MUNICH;
    const corner = offset(home, 300, 0);
    const along = (fromEast: number, toEast: number): LatLng[] => {
      const steps = Math.round(Math.abs(toEast - fromEast) / 50);
      return Array.from({ length: steps + 1 }, (_, i) =>
        offset(home, 300, fromEast + ((toEast - fromEast) * i) / steps),
      );
    };
    /** The line as Strava draws it: from 300 m past the corner out, back, and down towards home. */
    const lineEndingShortOfHomeBy = (metres: number): LatLng[] => [
      ...along(300, 2300),
      ...along(2250, 0),
      corner,
      ...(metres < 300 ? [offset(home, metres, 0)] : []),
    ];
    const convertWithHomeAtBothEnds = (line: LatLng[]) =>
      trackOf(
        convertStravaActivity(
          run({
            map: { summary_polyline: encode5(line) },
            start_latlng: [...home],
            end_latlng: [...home],
          }),
        ),
      );

    for (const short of [25, 60, 200]) {
      it(`leaves the line alone when the start is 420 m from home and the finish ${short} m`, () => {
        const line = lineEndingShortOfHomeBy(short);
        expect(distanceM(home, line[0]!)).toBeGreaterThan(400);
        expect(distanceM(home, line[line.length - 1]!)).toBeLessThan(short + 5);
        const track = convertWithHomeAtBothEnds(line);
        expect(track).toHaveLength(line.length);
        expectSamePoint(track[0], line[0]!);
        expectSamePoint(track[track.length - 1], line[line.length - 1]!);
      });
    }

    it('still stitches when both ends are cut at the same place (a privacy circle round home)', () => {
      // Out and back along the same road: the line begins and ends where the road leaves the
      // circle. Both gaps are the same, the two stitches lie on top of each other, no ground.
      const line = [...along(300, 2300), ...along(2250, 300)];
      const track = convertWithHomeAtBothEnds(line);
      expect(track).toHaveLength(line.length + 2);
      expectSamePoint(track[0], home);
      expectSamePoint(track[track.length - 1], home);
    });

    it('still stitches short gaps that differ by a street or two', () => {
      // Hidden stretches are measured along the road, so the straight gaps they leave differ.
      const loop = squareLoop(home, 1000, 50);
      // 150 m missing at the start, 50 m at the finish: three times as much, but only 100 m more.
      const line = loop.slice(3, -1);
      const track = convertWithHomeAtBothEnds(line);
      expect(track).toHaveLength(line.length + 2);
      expectSamePoint(track[0], home);
      expectSamePoint(track[track.length - 1], home);
    });

    it('still stitches long gaps when one is up to twice the other', () => {
      const loop = squareLoop(home, 2000, 50);
      // 800 m missing at the start, 400 m at the finish.
      const line = loop.slice(16, -8);
      expect(convertWithHomeAtBothEnds(line)).toHaveLength(line.length + 2);
      // 800 m against 300 m is lopsided: left as Strava drew it.
      const lopsided = loop.slice(16, -6);
      expect(convertWithHomeAtBothEnds(lopsided)).toHaveLength(lopsided.length);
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
    const track = trackOf(
      convertStravaActivity(
        run({ map: { summary_polyline: encode5(fiji) }, start_latlng: start, end_latlng: end }),
      ),
    );
    expect(track).toHaveLength(fiji.length + 2);
    expectSamePoint(track[0], start);
    expectSamePoint(track[track.length - 1], end);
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
    it(`leaves the line alone when start/end is ${label}`, () => {
      const out = convertStravaActivity(
        run({ start_latlng: value as number[] | null, end_latlng: value as number[] | null }),
      );
      const track = trackOf(out);
      expect(track).toHaveLength(STRAIGHT.length);
      for (let i = 0; i < STRAIGHT.length; i++) expectSamePoint(track[i], STRAIGHT[i]!);
    });
  }

  it('does not stitch on a position that is no place on Earth, however close it seems', () => {
    // (0, 0) is what a device reports before it knows where it is; a latitude past the pole is
    // plain damage. Neither may become part of a route, even one that passes within reach.
    const gulfOfGuinea: LatLng[] = Array.from({ length: 10 }, (_, i): LatLng => [
      0.002 + i * 0.0005,
      0.002,
    ]);
    expect(distanceM([0, 0], gulfOfGuinea[0]!)).toBeLessThan(400);
    const nearNull = trackOf(
      convertStravaActivity(
        run({
          map: { summary_polyline: encode5(gulfOfGuinea) },
          start_latlng: [0, 0],
          end_latlng: [0, 0],
        }),
      ),
    );
    expect(nearNull).toHaveLength(gulfOfGuinea.length);

    const arctic: LatLng[] = Array.from({ length: 10 }, (_, i): LatLng => [
      89.999 - i * 0.0005,
      10,
    ]);
    const pastThePole = trackOf(
      convertStravaActivity(
        run({
          map: { summary_polyline: encode5(arctic) },
          start_latlng: [90.002, 10],
          end_latlng: null,
        }),
      ),
    );
    expect(pastThePole).toHaveLength(arctic.length);
    const wrapped: LatLng[] = Array.from({ length: 10 }, (_, i): LatLng => [
      10,
      179.999 - i * 0.0005,
    ]);
    const pastTheDateLine = trackOf(
      convertStravaActivity(
        run({
          map: { summary_polyline: encode5(wrapped) },
          start_latlng: [10, 180.002],
          end_latlng: null,
        }),
      ),
    );
    expect(pastTheDateLine).toHaveLength(wrapped.length);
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
