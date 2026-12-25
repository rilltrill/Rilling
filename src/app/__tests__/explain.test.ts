import { describe, expect, it, vi } from 'vitest';
import { computeLoops, ingestActivity, loopCacheKey } from '../../core/engine';
import { makeLocalProjection } from '../../core/geo/measure';
import { buildTerritory } from '../../core/geo/territory';
import { ALL_SPORTS } from '../../core/types';
import type {
  Activity,
  ActivityContribution,
  ActivityLoops,
  LngLat,
  Polygon,
  Sport,
} from '../../core/types';
import type { Settings, Units } from '../../data/settings';
import { START_FINISH_HINT, explainRun, type Verdict } from '../explain';

// On a busy machine a test here can take many times longer than usual, so the limit on how long
// a test may run is a generous one. A test that hangs still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

/**
 * The sentence on a run's card is the app's answer to "why did this run (not) claim ground?".
 * These tests hold it to one standard: whatever it says must be true of the run. The first half
 * drives every branch with hand-made inputs; the second half runs real routes through the loop
 * finder and the territory builder and checks the sentence against what actually happened.
 */

type XY = [x: number, y: number];

const T0 = Date.UTC(2026, 5, 1, 8);
const DAY = 86_400_000;
const NYC: LngLat = [-73.9712, 40.7831];

/** Spelled out rather than taken from the defaults, which follow the machine's locale. */
const METRIC: Settings = {
  units: 'metric',
  color: '#c6ff3d',
  countedSports: ['run', 'trail-run'],
  loopParams: { gapM: 25, finishSnapM: 200, minAreaM2: 1000 },
  mapTheme: 'dark',
  showRoutes: true,
  viewMode: 'territory',
};
const IMPERIAL: Settings = { ...METRIC, units: 'imperial' };
const BOTH: [Units, Settings][] = [
  ['metric', METRIC],
  ['imperial', IMPERIAL],
];

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ------------------------------------------------------------------- reading the sentence back

const numberParts = new Intl.NumberFormat().formatToParts(12345.6);
const GROUP = numberParts.find((p) => p.type === 'group')?.value ?? ',';
const DECIMAL = numberParts.find((p) => p.type === 'decimal')?.value ?? '.';
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const NUMBER = `[0-9](?:[0-9]|${escapeRe(GROUP)}(?=[0-9]))*(?:${escapeRe(DECIMAL)}[0-9]+)?`;

function toNumber(text: string): number {
  return Number(text.split(GROUP).join('').replace(DECIMAL, '.'));
}

const M_PER: Record<string, number> = { m: 1, km: 1000, ft: 0.3048, mi: 1609.344 };
const M2_PER: Record<string, number> = {
  'm²': 1,
  ha: 10_000,
  'km²': 1_000_000,
  'ft²': 0.09290304,
  acre: 4046.8564224,
  acres: 4046.8564224,
  'mi²': 2_589_988.110336,
};

/** Every length quoted in `text`, in metres, in the order written. */
function lengthsIn(text: string): number[] {
  const re = new RegExp(`(${NUMBER})\\s(km|m|ft|mi)(?![a-z²])`, 'g');
  return [...text.matchAll(re)].map((m) => toNumber(m[1]!) * M_PER[m[2]!]!);
}

/** Every area quoted in `text`, in square metres, in the order written. */
function areasIn(text: string): number[] {
  const re = new RegExp(`(${NUMBER})\\s(km²|m²|mi²|ft²|ha|acres?)(?![a-z])`, 'g');
  return [...text.matchAll(re)].map((m) => toNumber(m[1]!) * M2_PER[m[2]!]!);
}

const METRIC_UNIT = new RegExp(`${NUMBER}\\s(km²|m²|ha|km|m)(?![a-z²])`);
const IMPERIAL_UNIT = new RegExp(`${NUMBER}\\s(mi²|ft²|acres?|ft|mi|yd)(?![a-z²])`);

/**
 * Close enough to be the same quantity after rounding for display. `step` is the smallest
 * difference the display can show at all: a metre or square metre, but a hundredth of an acre
 * (about 40 m²) for small imperial areas.
 */
function expectAbout(actual: number | undefined, expected: number, what: string, step = 1): void {
  expect(actual, what).toBeDefined();
  // Areas between 0.1 and 1 km² (or mi²) are shown to two digits: up to 5 % off at the low end.
  const slack = Math.max(expected * 0.055, step);
  expect(
    Math.abs(actual! - expected),
    `${what}: read ${actual}, expected ${expected}`,
  ).toBeLessThan(slack);
}
const HUNDREDTH_ACRE_M2 = 40.5;

/** The answer for a route that goes round nothing wide enough to count. */
const NOTHING_ROUND = /^The route never goes all the way round anything wider than about /;
/** Any sentence that says the two ends were left apart. */
const ENDS_APART = /Start and finish(,| are) [^.]* apart/;

// ----------------------------------------------------------------------------- hand-made inputs

const SQUARE: Polygon = [
  [
    [0, 0],
    [0.001, 0],
    [0.001, 0.001],
    [0, 0.001],
    [0, 0],
  ],
];

function runOf(patch: Partial<Activity> = {}): Activity {
  return {
    id: 'file:r1',
    source: 'file',
    sourceId: 'r1',
    name: 'Morning run',
    sport: 'run',
    sportGuessed: false,
    startTime: T0,
    distanceM: 8000,
    durationS: 2700,
    track: ['_p~iF~ps|U_ulLnnqC'],
    trackDetail: 'full',
    pointCount: 2,
    bbox: [-74, 40.7, -73.9, 40.8],
    importedAt: T0,
    ...patch,
  };
}

/** Loops worked out for `activity` under `settings` (so they are current, not stale). */
function loopsFor(
  activity: Activity,
  settings: Settings,
  patch: Partial<ActivityLoops> & { count?: number } = {},
): ActivityLoops {
  const { count = 1, ...rest } = patch;
  const areaM2 = rest.areaM2 ?? 40_000;
  return {
    activityId: activity.id,
    key: loopCacheKey(activity, settings.loopParams),
    polygons: Array.from({ length: count }, () => SQUARE),
    areasM2: Array.from({ length: count }, () => areaM2 / Math.max(1, count)),
    areaM2: count ? areaM2 : 0,
    endGapM: 0,
    bridge: null,
    ...rest,
  };
}

/**
 * What the loop finder reports for a route that encloses nothing and whose ends are `endGapM`
 * apart: no loops, and, when it left the ends apart, why, and what a line between them would add
 * (`byHandM2`: unless said otherwise the square on the gap, as for a block with one side left
 * out). The real thing is checked further down, under "checked against the real loop finder".
 */
const noLoops = (
  activity: Activity,
  settings: Settings,
  endGapM: number,
  byHandM2 = endGapM ** 2,
) => {
  const { finishSnapM, gapM } = settings.loopParams;
  const unjoined =
    activity.forceClose || endGapM <= gapM
      ? undefined
      : endGapM > finishSnapM
        ? 'far'
        : endGapM > 0.25 * activity.distanceM
          ? 'long'
          : undefined;
  return loopsFor(activity, settings, {
    count: 0,
    endGapM,
    ...(unjoined ? { unjoined, byHandM2 } : {}),
    ...(activity.forceClose ? { byHandM2: 0 } : {}),
  });
};

function gain(activity: Activity, loops: ActivityLoops, gainedM2: number): ActivityContribution {
  return {
    activityId: activity.id,
    loopAreaM2: loops.areaM2,
    loopCount: loops.polygons.length,
    gainedM2,
    totalAfterM2: 2_000_000 + gainedM2,
  };
}

const BRIDGE: [LngLat, LngLat] = [
  [0.001, 0],
  [0, 0],
];

/** The names in the "Type of activity" list on a run's card, written out as the user reads them. */
const SPORT_NAMES: Record<Sport, string> = {
  run: 'Run',
  'trail-run': 'Trail run',
  walk: 'Walk',
  hike: 'Hike',
  ride: 'Ride',
  other: 'Other',
};
const sportName = (sport: Sport): string => SPORT_NAMES[sport];

// -------------------------------------------------------------------------------- real routes

interface ImportOptions {
  startTime?: number;
  reportedDistanceM?: number;
  patch?: Partial<Activity>;
  /** `null`: the file does not say what kind of activity it was. */
  sport?: Sport | null;
  /** Seconds between samples (5 m apart), so 2 is a jog. `null`: the file has no times at all. */
  secondsPerSample?: number | null;
}

/** A run imported the way a file is: samples every 5 m along `shape` (metres from a corner in New York). */
function imported(id: string, shape: readonly XY[], options: ImportOptions = {}): Activity {
  const proj = makeLocalProjection(NYC);
  const dense: LngLat[] = [];
  for (let i = 0; i < shape.length - 1; i++) {
    const [x0, y0] = shape[i]!;
    const [x1, y1] = shape[i + 1]!;
    const n = Math.max(1, Math.round(Math.hypot(x1 - x0, y1 - y0) / 5));
    for (let k = 0; k < n; k++) {
      dense.push(proj.toLngLat(x0 + ((x1 - x0) * k) / n, y0 + ((y1 - y0) * k) / n));
    }
  }
  const end = shape[shape.length - 1]!;
  dense.push(proj.toLngLat(end[0], end[1]));
  const startTime = options.startTime ?? T0;
  const sport = options.sport === undefined ? 'run' : options.sport;
  const pace = options.secondsPerSample === undefined ? 2 : options.secondsPerSample;
  const activity = ingestActivity(
    {
      sourceId: id,
      ...(sport ? { sport } : {}),
      startTime,
      segments: [
        {
          lat: dense.map((p) => p[1]),
          lng: dense.map((p) => p[0]),
          ...(pace === null ? {} : { time: dense.map((_, i) => startTime / 1000 + i * pace) }),
        },
      ],
      ...(options.reportedDistanceM ? { distanceM: options.reportedDistanceM } : {}),
    },
    'file',
    startTime,
  );
  if (!activity) throw new Error('fixture run was rejected');
  return { ...activity, ...options.patch };
}

function pt(x: number, y: number): XY {
  return [x, y];
}

function rectXY(x0: number, y0: number, x1: number, y1: number): XY[] {
  return [pt(x0, y0), pt(x1, y0), pt(x1, y1), pt(x0, y1), pt(x0, y0)];
}

/**
 * Everything the app would work out for `runs` (oldest first): loops per run, then the territory
 * with each run's gain. Returns the verdict for the last run along with the facts behind it.
 */
function replay(runs: Activity[], settings: Settings) {
  const loops = runs.map((a) => computeLoops(a, settings.loopParams));
  const territory = buildTerritory(
    runs.map((a, i) => ({
      activityId: a.id,
      startTime: a.startTime,
      polygons: loops[i]!.polygons,
    })),
    undefined,
    settings.loopParams.gapM,
  );
  const last = runs[runs.length - 1]!;
  const lastLoops = loops[loops.length - 1]!;
  const contribution = territory.contributions.find((c) => c.activityId === last.id);
  return {
    loops: lastLoops,
    contribution,
    verdict: explainRun(last, lastLoops, contribution, settings),
  };
}

// =============================================================================================

describe('runs that do not count', () => {
  it('says a run the user set aside is set aside, whatever else is true of it', () => {
    for (const [, settings] of BOTH) {
      const variants: Activity[] = [
        runOf({ excluded: true }),
        runOf({ excluded: true, sport: 'ride' }),
        runOf({ excluded: true, forceClose: true }),
        runOf({ excluded: true, trackDetail: 'summary', sportGuessed: true }),
      ];
      for (const activity of variants) {
        const loops = loopsFor(activity, settings);
        for (const contribution of [undefined, gain(activity, loops, 40_000)]) {
          for (const l of [undefined, loops, noLoops(activity, settings, 900)]) {
            const verdict = explainRun(activity, l, contribution, settings);
            expect(verdict.state).toBe('off');
            expect(verdict.short).toBe('Not counted');
            expect(verdict.detail).toMatch(/^You set this one aside/);
            expect(verdict.detail).not.toMatch(/\brun\b/);
            expect(verdict.detail).toMatch(/no territory/);
            expect(verdict.canForceClose).toBe(false);
            // Nothing about gains, loops or sports it could be wrong about.
            expect(verdict.detail).not.toMatch(/\d/);
          }
        }
      }
    }
  });

  const plural: Record<Sport, string> = {
    run: 'Runs',
    'trail-run': 'Trail runs',
    walk: 'Walks',
    hike: 'Hikes',
    ride: 'Rides',
    other: 'Other activities',
  };

  it.each(ALL_SPORTS.map((s) => [s] as const))(
    'names the sport and both ways out when %ss are switched off',
    (sport) => {
      const settings: Settings = {
        ...METRIC,
        countedSports: ALL_SPORTS.filter((s) => s !== sport),
      };
      const stated = runOf({ sport });
      const verdict = explainRun(stated, loopsFor(stated, settings), undefined, settings);
      expect(verdict.state).toBe('off');
      expect(verdict.short).toBe('Not counted');
      expect(verdict.canForceClose).toBe(false);
      expect(verdict.detail.startsWith(`${plural[sport]} do not claim territory`)).toBe(true);
      expect(verdict.detail).toContain(`switch ${plural[sport].toLowerCase()} on in Settings`);
      expect(verdict.detail).toMatch(/Change the type below/);
      // The source said what this was: nothing was guessed.
      expect(verdict.detail).not.toMatch(/guess/i);
      // No other sport is named by mistake.
      for (const other of ALL_SPORTS) {
        if (other === sport || plural[sport].toLowerCase().includes(plural[other].toLowerCase()))
          continue;
        expect(verdict.detail.toLowerCase()).not.toContain(plural[other].toLowerCase());
      }

      const guessed = runOf({ sport, sportGuessed: true });
      const hint = explainRun(guessed, undefined, undefined, settings);
      expect(hint.state).toBe('off');
      expect(hint.detail).toMatch(/guessed from the pace/);
      expect(hint.detail).toMatch(/correct it below/);
      expect(hint.detail).toContain(`switch ${plural[sport].toLowerCase()} on in Settings`);
    },
  );

  describe('a route without any times whose guessed type is switched off', () => {
    // No times means no pace: the type is the fallback "Run", not something worked out.
    const settings: Settings = { ...METRIC, countedSports: ['walk', 'hike'] };
    const untimed = () =>
      imported('drawn-route', rectXY(0, 0, 400, 300), { sport: null, secondsPerSample: null });

    it('really has no duration, and is told its type can be corrected', () => {
      const activity = untimed();
      expect(activity.sportGuessed).toBe(true);
      expect(activity.sport).toBe('run');
      expect(activity.durationS ?? null).toBeNull();
      const verdict = explainRun(activity, undefined, undefined, settings);
      expect(verdict.state).toBe('off');
      expect(verdict.detail).toMatch(/guess/);
      expect(verdict.detail).toMatch(/correct it below/);
    });

    // Once a bug, since fixed: the "switched off" sentence always says "The type was guessed from
    // the pace", even for a route with no times at all, where no pace exists and "Run" is only the
    // fallback. The sentence for runs that do count leaves "from the pace" out in exactly this
    // case.
    it('is not told the type was worked out from a pace', () => {
      const verdict = explainRun(untimed(), undefined, undefined, settings);
      expect(verdict.detail).not.toMatch(/pace/);
    });
  });

  it('is "not counted" exactly when the run is set aside or its sport is off', () => {
    for (let mask = 0; mask < 1 << ALL_SPORTS.length; mask++) {
      const countedSports = ALL_SPORTS.filter((_, i) => mask & (1 << i));
      const settings: Settings = { ...METRIC, countedSports };
      for (const sport of ALL_SPORTS) {
        for (const excluded of [false, true]) {
          // Closing a run by hand does not make its sport count, nor undo setting it aside.
          for (const forceClose of [false, true]) {
            const activity = runOf({ sport, excluded, forceClose });
            const loops = loopsFor(activity, settings);
            const verdict = explainRun(activity, loops, gain(activity, loops, 40_000), settings);
            const off = excluded || !countedSports.includes(sport);
            const what = `${sport} ${excluded} ${forceClose} [${countedSports.join()}]`;
            expect(verdict.state === 'off', what).toBe(off);
            if (!off) expect(verdict.state).toBe('claimed');
          }
        }
      }
    }
  });

  it('counts a ride once rides are switched on', () => {
    const settings: Settings = { ...METRIC, countedSports: ['run', 'ride'] };
    const ride = runOf({ sport: 'ride' });
    const loops = loopsFor(ride, settings);
    expect(explainRun(ride, loops, gain(ride, loops, 40_000), settings).state).toBe('claimed');
  });
});

describe('while the answer is still being worked out', () => {
  const pendingLooks = (verdict: Verdict) => {
    expect(verdict.state).toBe('pending');
    expect(verdict.canForceClose).toBe(false);
    expect(verdict.detail.length).toBeGreaterThan(5);
    // No verdict yet means no numbers yet.
    expect(`${verdict.short} ${verdict.detail}`).not.toMatch(/\d/);
    expect(verdict.short).not.toMatch(/^\+/);
  };

  it('promises nothing before the loops are known', () => {
    const activity = runOf();
    pendingLooks(explainRun(activity, undefined, undefined, METRIC));
    // A gain left over from before must not be reported without loops to go with it.
    const stale = gain(activity, loopsFor(activity, METRIC), 40_000);
    pendingLooks(explainRun(activity, undefined, stale, METRIC));
  });

  it('does not report loops that were found under different rules or for a different route', () => {
    const activity = runOf();
    const old = loopsFor(activity, METRIC);
    const oldGain = gain(activity, old, 40_000);
    const changedRules: Settings[] = [
      { ...METRIC, loopParams: { ...METRIC.loopParams, gapM: 30 } },
      { ...METRIC, loopParams: { ...METRIC.loopParams, finishSnapM: 100 } },
      { ...METRIC, loopParams: { ...METRIC.loopParams, minAreaM2: 5000 } },
    ];
    for (const settings of changedRules) {
      pendingLooks(explainRun(activity, old, oldGain, settings));
      pendingLooks(explainRun(activity, noLoops(activity, METRIC, 500), undefined, settings));
    }
    // The user just asked for finish to be joined to start (or took that back).
    pendingLooks(explainRun({ ...activity, forceClose: true }, old, oldGain, METRIC));
    const forced = runOf({ forceClose: true });
    pendingLooks(
      explainRun({ ...forced, forceClose: false }, loopsFor(forced, METRIC), oldGain, METRIC),
    );
    // The route itself was replaced (a full recording arrived for a Strava preview).
    pendingLooks(explainRun({ ...activity, track: ['_p~iF~ps|U'] }, old, oldGain, METRIC));
    // Changing only how things are displayed leaves the loops valid.
    expect(explainRun(activity, old, oldGain, { ...METRIC, units: 'imperial' }).state).toBe(
      'claimed',
    );
    expect(explainRun({ ...activity, name: 'Renamed' }, old, oldGain, METRIC).state).toBe(
      'claimed',
    );
  });

  it('waits for the territory before saying what a loop added', () => {
    const activity = runOf();
    const verdict = explainRun(activity, loopsFor(activity, METRIC), undefined, METRIC);
    pendingLooks(verdict);
    expect(verdict.detail).toMatch(/territory/i);
  });

  it('does not wait for the territory to say there is no loop', () => {
    const activity = runOf();
    expect(explainRun(activity, noLoops(activity, METRIC, 3), undefined, METRIC).state).toBe(
      'none',
    );
  });
});

describe('runs without a loop', () => {
  it.each(BOTH)(
    'a point-to-point run is told how far apart its ends were (%s)',
    (units, settings) => {
      // 12 km along a river: a line from finish to start would enclose the inside of the bend,
      // a tenth of the square on it. That is a way from A to B, not a loop with a piece missing.
      const activity = runOf({ distanceM: 12_000 });
      const loops = noLoops(activity, settings, 4200, 0.1 * 4200 ** 2);
      const verdict = explainRun(activity, loops, undefined, settings);
      expect(verdict.state).toBe('none');
      expect(verdict.short).toBe('No loop');
      expect(verdict.canForceClose).toBe(false);
      expect(verdict.detail).not.toMatch(/by hand/);
      // Kilometres against a limit in metres would explain nothing: the distance says it all.
      const [gap, ...more] = lengthsIn(verdict.detail);
      expectAbout(gap, 4200, 'distance between finish and start');
      expect(more).toEqual([]);
      expect(verdict.detail).toMatch(
        units === 'metric'
          ? /^Start and finish are 4\D20 km apart, too far to be joined for you\.$/
          : /^Start and finish are 2\D61 mi apart, too far to be joined for you\.$/,
      );
    },
  );

  it.each(BOTH)("quotes the user's own setting as the limit (%s)", (_units, base) => {
    for (const finishSnapM of [50, 100, 300]) {
      const settings: Settings = { ...base, loopParams: { ...base.loopParams, finishSnapM } };
      const activity = runOf();
      const verdict = explainRun(activity, noLoops(activity, settings, 700), undefined, settings);
      const [gap, limit] = lengthsIn(verdict.detail);
      expectAbout(gap, 700, 'gap');
      expectAbout(limit, finishSnapM, 'limit');
    }
  });

  it('does not blame the distance between finish and start when it is within the limit', () => {
    for (const [, settings] of BOTH) {
      // 8 km run finishing 150 m, or exactly 200 m, from its start: the ends were joined for it.
      for (const gap of [150, 199.6, 200]) {
        const activity = runOf({ distanceM: 8000 });
        const verdict = explainRun(activity, noLoops(activity, settings, gap), undefined, settings);
        expect(verdict.state).toBe('none');
        expect(verdict.detail, `gap ${gap}`).not.toMatch(ENDS_APART);
        expect(verdict.detail).toMatch(NOTHING_ROUND);
        expect(verdict.canForceClose).toBe(false);
        expect(verdict.detail).not.toMatch(/by hand/);
      }
    }
  });

  it.each(BOTH)(
    'a short horseshoe is told its ends are too far apart for its length (%s)',
    (_u, settings) => {
      // 500 m that end 150 m from the start: within the 200 m limit, but more than a quarter of
      // the whole route, so the ends were not joined.
      const activity = runOf({ distanceM: 500 });
      const verdict = explainRun(activity, noLoops(activity, settings, 150), undefined, settings);
      expect(verdict.state).toBe('none');
      expect(verdict.canForceClose).toBe(true);
      expect(verdict.detail).toMatch(
        /^Start and finish, \S+ (m|ft) apart, were not joined: that is more than a quarter of the whole route\. /,
      );
      expect(verdict.detail).toMatch(/close it by hand/);
      const lengths = lengthsIn(verdict.detail);
      expect(lengths).toHaveLength(1);
      expectAbout(lengths[0], 150, 'gap');
    },
  );

  it('offers closing by hand only when joining the ends was refused and would have added ground', () => {
    const r = rng(41);
    let offers = 0;
    for (let i = 0; i < 600; i++) {
      const settings = r() < 0.5 ? METRIC : IMPERIAL;
      // One run in five is a few dozen metres long: there, a gap can be a large share of the run
      // and still be one the "near misses" rule (25 m) joins anyway.
      const distanceM = r() < 0.2 ? 20 + r() * 80 : 200 + r() * 12_000;
      const gap = r() < 0.3 ? r() * 30 : r() * 600;
      // What a line between the ends would enclose, as a share of the square on it: nothing (it
      // runs back along the route), a sliver, a bend, a block with a side missing.
      const share = r() < 0.25 ? 0 : r() * 1.5;
      const activity = runOf({ distanceM });
      const loops = noLoops(activity, settings, gap, share * gap ** 2);
      const verdict = explainRun(activity, loops, undefined, settings);
      const tooFar = gap > 200;
      const tooMuchOfTheRun = gap > 0.25 * distanceM && gap > 25;
      // Beyond the finish setting the route has to look like a loop: two fifths of the square on
      // the line at least. (These routes are one straight stretch, so there is nothing else for
      // the line to run along.)
      const worthIt = share > 0 && (!tooFar || share >= 0.4);
      const what = `gap ${gap} of ${distanceM}, share ${share}`;
      expect(verdict.canForceClose, what).toBe((tooFar || tooMuchOfTheRun) && worthIt);
      expect(/by hand/.test(verdict.detail), what).toBe(verdict.canForceClose);
      // A line that would enclose nothing is not the reason there is no loop.
      if (share === 0) expect(verdict.detail, what).toMatch(NOTHING_ROUND);
      if (verdict.canForceClose) offers++;
    }
    expect(offers).toBeGreaterThan(100);
  });

  it('makes the same offer whatever distance the source reported', () => {
    // Three sides of a block, 300 m apart at the ends: the loop finder measured the route, and
    // the watch's own figure for the distance (short, long, none worth the name) changes nothing.
    for (const [, settings] of BOTH) {
      for (const byHandM2 of [0, 30_000, 75_000]) {
        const answers = [300, 800, 1300, 21_000].map((distanceM) => {
          const activity = runOf({ distanceM });
          const loops = loopsFor(activity, settings, {
            count: 0,
            endGapM: 300,
            unjoined: 'far',
            byHandM2,
          });
          return explainRun(activity, loops, undefined, settings);
        });
        expect(new Set(answers.map((v) => v.detail)).size).toBe(1);
        expect(answers.map((v) => v.canForceClose)).toEqual(answers.map(() => byHandM2 === 75_000));
      }
    }
  });

  it.each(BOTH)(
    'says so when the only ground it goes round is too small to count (%s)',
    (units, settings) => {
      const activity = runOf();
      const loops = { ...noLoops(activity, settings, 2), tooSmallM2: 640 };
      const verdict = explainRun(activity, loops, undefined, settings);
      expect(verdict.state).toBe('none');
      expect(verdict.canForceClose).toBe(false);
      expect(verdict.detail).not.toMatch(/never goes all the way round|out and back/);
      expect(verdict.detail).toMatch(/Smallest loop/);
      const [found, smallest, ...more] = areasIn(verdict.detail);
      expectAbout(found, 640, 'what the route goes round');
      expectAbout(smallest, 1000, 'smallest loop that counts');
      expect(more).toEqual([]);
      expect(verdict.detail).toMatch(units === 'metric' ? /640 m²/ : /0\D16 acres.*0\D25 acres/);
    },
  );

  it('gives the missing join as the reason first, and the small loop as an aside', () => {
    const activity = runOf({ distanceM: 9000 });
    const loops = { ...noLoops(activity, METRIC, 800), tooSmallM2: 300 };
    const verdict = explainRun(activity, loops, undefined, METRIC);
    expect(verdict.canForceClose).toBe(true);
    expect(verdict.detail).toMatch(
      /^Start and finish, 800 m apart, were not joined: the limit is 200 m\. On the way the route goes round 300 m², and loops smaller than 1,000 m² are left out \(“Smallest loop” in Settings\)\. If you did go all the way round, you can close it by hand\.$/,
    );
  });

  it('after closing by hand, says what little the route does go round', () => {
    const activity = runOf({ forceClose: true });
    const loops = { ...noLoops(activity, METRIC, 90), tooSmallM2: 420 };
    const verdict = explainRun(activity, loops, undefined, METRIC);
    expect(verdict.canForceClose).toBe(false);
    expect(verdict.detail).toMatch(
      /^Even with finish joined to start, the route only goes round 420 m²/,
    );
    expect(verdict.detail).not.toMatch(/by hand/);
  });

  it('believes the loop finder about the join, not the distance the source reported', () => {
    // The finder measured the route itself and refused the join as too long for it; a watch that
    // reports a longer distance does not change that. And the other way round: no reason given
    // means the ends were joined, whatever the reported distance would suggest.
    const long = runOf({ distanceM: 10_000 });
    const refused = { ...noLoops(long, METRIC, 150), unjoined: 'long' as const, byHandM2: 20_000 };
    expect(explainRun(long, refused, undefined, METRIC).canForceClose).toBe(true);
    const short = runOf({ distanceM: 400 });
    const joined = loopsFor(short, METRIC, { count: 0, endGapM: 150 });
    const verdict = explainRun(short, joined, undefined, METRIC);
    expect(verdict.canForceClose).toBe(false);
    expect(verdict.detail).toMatch(NOTHING_ROUND);
  });

  it('says why finish and start were not joined when the route already leads from one to the other', () => {
    // Started up a side street, out and back along the main street, on past the junction: the
    // ends are 137 m apart, and 190 m apart by the route. The reason given is the rule itself (a
    // line may be a quarter as long as the way it stands in for), which holds in every such case;
    // "it would cut a corner" does not, and the way round is the finder's estimate, so not quoted.
    for (const [units, settings] of BOTH) {
      const activity = runOf({ distanceM: 2200 });
      const loops = {
        ...loopsFor(activity, settings, { count: 0, endGapM: 137 }),
        unjoined: 'passed' as const,
        wayRoundM: 190,
        byHandM2: 4600,
      };
      const verdict = explainRun(activity, loops, undefined, settings);
      expect(verdict.state).toBe('none');
      expect(verdict.canForceClose).toBe(true);
      expect(verdict.detail).toMatch(
        /^Start and finish, \S+ (m|ft) apart, were not joined: that is more than a quarter of the way between them along the route\. If you did go all the way round, you can close it by hand\.$/,
      );
      expect(verdict.detail).not.toMatch(/corner/);
      const [gap, ...more] = lengthsIn(verdict.detail);
      expectAbout(gap, 137, `${units} gap`);
      expect(more).toEqual([]);
      // What the route does go round is still mentioned.
      const withSmall = explainRun(activity, { ...loops, tooSmallM2: 420 }, undefined, settings);
      expect(withSmall.detail).toMatch(/\. On the way the route goes round /);
      expect(withSmall.canForceClose).toBe(true);
    }
  });

  it('has nothing to say about a watch stopped a little past the start of an out-and-back', () => {
    // The ends are 60 m apart along the same street: the line would have run along the route.
    const activity = runOf({ distanceM: 6000 });
    const loops = {
      ...loopsFor(activity, METRIC, { count: 0, endGapM: 60 }),
      unjoined: 'passed' as const,
      wayRoundM: 62,
      byHandM2: 0,
    };
    const verdict = explainRun(activity, loops, undefined, METRIC);
    expect(verdict.canForceClose).toBe(false);
    expect(verdict.detail).toMatch(NOTHING_ROUND);
    expect(verdict.detail).not.toMatch(ENDS_APART);
    // The only length is the width that would have counted.
    expect(lengthsIn(verdict.detail)).toEqual([26]);
    // Closed by hand all the same, it says what came of that.
    const forced = runOf({ distanceM: 6000, forceClose: true });
    const after = explainRun(
      forced,
      loopsFor(forced, METRIC, { count: 0, endGapM: 60, byHandM2: 0 }),
      undefined,
      METRIC,
    );
    expect(after.detail).toMatch(/^Even with finish joined to start/);
  });

  it('stops offering once the user has closed it by hand, and says that did not help', () => {
    for (const [, settings] of BOTH) {
      for (const gap of [0, 90, 450, 6000]) {
        const activity = runOf({ forceClose: true, distanceM: 900 });
        const verdict = explainRun(activity, noLoops(activity, settings, gap), undefined, settings);
        expect(verdict.state).toBe('none');
        expect(verdict.short).toBe('No loop');
        expect(verdict.canForceClose).toBe(false);
        expect(verdict.detail).toMatch(/finish joined to start/);
        expect(verdict.detail).not.toMatch(/by hand|were not joined/);
      }
    }
  });

  it('says how wide ground must be to count, and names the setting when it decides that', () => {
    // A route that encloses nothing may still have gone round something: two pavements of one
    // street, a block no wider than the "near misses" distance. Nobody need have run out and back.
    for (const [units, base] of BOTH) {
      for (const gapM of [5, 10, 19, 20, 25, 40, 60]) {
        const settings: Settings = { ...base, loopParams: { ...base.loopParams, gapM } };
        const activity = runOf();
        const verdict = explainRun(activity, noLoops(activity, settings, 0), undefined, settings);
        expect(verdict.detail).toMatch(NOTHING_ROUND);
        expect(verdict.detail).not.toMatch(/out and back|street/);
        // A little more than the setting, and never less than about 21 m.
        const widths = lengthsIn(verdict.detail);
        expect(widths).toHaveLength(1);
        expectAbout(widths[0], Math.max(gapM, 20) + 1, `${units} width at ${gapM}`, 0.5);
        expect(/ \(“Near misses” in Settings\)\.$/.test(verdict.detail)).toBe(gapM >= 20);
        expect(verdict.canForceClose).toBe(false);
      }
    }
  });

  it('gives the gap and the limit in one unit, or the gap alone', () => {
    // Feet against miles (or metres against kilometres) cannot be compared at a glance.
    expect(
      explainRun(runOf(), noLoops(runOf(), IMPERIAL, 367), undefined, IMPERIAL).detail,
    ).toMatch(/^Start and finish, 1\D204 ft apart, were not joined: the limit is 656 ft\. /);
    const unit = new RegExp(`${NUMBER}\\s(km|m|ft|mi)(?![a-z²])`, 'g');
    for (const [, base] of BOTH) {
      for (const finishSnapM of [50, 200, 300]) {
        const settings: Settings = { ...base, loopParams: { ...base.loopParams, finishSnapM } };
        for (let gap = 301; gap < 3000; gap += 53) {
          const activity = runOf();
          const { detail } = explainRun(
            activity,
            noLoops(activity, settings, gap),
            undefined,
            settings,
          );
          const sentence = detail.split(/(?<=\.) /)[0]!;
          const units = [...sentence.matchAll(unit)].map((m) => m[1]);
          expect(new Set(units).size, sentence).toBe(1);
          // The limit is left out exactly when the gap no longer reads in its unit.
          const far = Math.round(gap * (base.units === 'metric' ? 1 : 3.28084));
          expect(units.length, sentence).toBe(
            far < (base.units === 'metric' ? 1000 : 5280) ? 2 : 1,
          );
        }
      }
    }
  });

  it('gives a small loop that reads the same as the smallest that counts as "just under" it', () => {
    const settings: Settings = {
      ...METRIC,
      loopParams: { ...METRIC.loopParams, minAreaM2: 25_000 },
    };
    const activity = runOf();
    const told = (tooSmallM2: number) =>
      explainRun(activity, { ...noLoops(activity, settings, 0), tooSmallM2 }, undefined, settings)
        .detail;
    expect(told(24_996)).toMatch(
      /^The route goes round just under 2\D50 ha, and loops smaller than 2\D50 ha are left out /,
    );
    expect(told(24_900)).toMatch(
      /^The route goes round 2\D49 ha, and loops smaller than 2\D50 ha /,
    );
    // Square metres against hectares: both in the smaller one's unit.
    expect(told(640)).toMatch(/^The route goes round 640 m², and loops smaller than 25,000 m² /);
  });

  it('mentions that a Strava preview is approximate, and only for previews', () => {
    for (const gap of [3, 150, 900]) {
      for (const distanceM of [400, 9000]) {
        const preview = runOf({ trackDetail: 'summary', distanceM });
        const full = runOf({ trackDetail: 'full', distanceM });
        const a = explainRun(preview, noLoops(preview, METRIC, gap), undefined, METRIC);
        const b = explainRun(full, noLoops(full, METRIC, gap), undefined, METRIC);
        expect(a.detail).toMatch(/simplified preview/);
        expect(b.detail).not.toMatch(/preview|approximate/);
        // The note is added to the explanation, it does not replace it.
        expect(a.detail.startsWith(b.detail)).toBe(true);
        expect(a.canForceClose).toBe(b.canForceClose);
      }
    }
  });
});

describe('runs with loops', () => {
  it.each(BOTH)(
    'a loop over ground already held claims nothing and says so (%s)',
    (units, settings) => {
      const activity = runOf();
      const loops = loopsFor(activity, settings, { areaM2: 40_000 });
      for (const gained of [0, -0, -3.5]) {
        const verdict = explainRun(activity, loops, gain(activity, loops, gained), settings);
        expect(verdict.state).toBe('held');
        expect(verdict.short).toBe('Nothing new');
        expect(verdict.canForceClose).toBe(false);
        expect(verdict.detail).toMatch(/^One loop around /);
        expect(verdict.detail).toMatch(/already held/);
        expect(verdict.detail).not.toMatch(/new ground/);
        const areas = areasIn(verdict.detail);
        expect(areas).toHaveLength(1);
        expectAbout(areas[0], 40_000, 'loop area');
        expect(verdict.detail).toContain(units === 'metric' ? ' ha' : ' acres');
      }
    },
  );

  it.each(BOTH)('a loop over fresh ground claims all of it (%s)', (units, settings) => {
    const activity = runOf();
    const loops = loopsFor(activity, settings, { areaM2: 40_000 });
    // The territory builder measures the same loop on its own grid: allow it a hair's difference.
    for (const gained of [40_000, 39_999.2, 40_003]) {
      const verdict = explainRun(activity, loops, gain(activity, loops, gained), settings);
      expect(verdict.state).toBe('claimed');
      expect(verdict.canForceClose).toBe(false);
      expect(verdict.detail).toMatch(/^One loop around .*, all of it new ground\.$/);
      expect(verdict.short).toBe(units === 'metric' ? '+4.00 ha' : '+9.88 acres');
      expectAbout(areasIn(verdict.detail)[0], 40_000, 'loop area');
    }
  });

  it.each(BOTH)('a loop partly over held ground says how much was new (%s)', (_units, settings) => {
    const activity = runOf();
    const loops = loopsFor(activity, settings, { areaM2: 40_000 });
    const verdict = explainRun(activity, loops, gain(activity, loops, 12_500), settings);
    expect(verdict.state).toBe('claimed');
    expect(verdict.detail).not.toMatch(/all of it/);
    expect(verdict.detail).toMatch(/of that was new ground\.$/);
    const [around, fresh, ...more] = areasIn(verdict.detail);
    expectAbout(around, 40_000, 'loop area');
    expectAbout(fresh, 12_500, 'new ground');
    expect(more).toEqual([]);
    expectAbout(areasIn(verdict.short)[0], 12_500, 'gain in the list');
    expect(verdict.short.startsWith('+')).toBe(true);
  });

  it.each(BOTH)(
    'a gain beyond the loop itself is explained as joined-up street (%s)',
    (_units, settings) => {
      const activity = runOf();
      const loops = loopsFor(activity, settings, { areaM2: 40_000 });
      const verdict = explainRun(activity, loops, gain(activity, loops, 43_000), settings);
      expect(verdict.state).toBe('claimed');
      // How the 43,000 splits between new ground inside the loop and street is not known from
      // these two numbers (part of the loop may have been held already), so only the total is
      // stated, and nothing is called "all new".
      const [around, total, ...more] = areasIn(verdict.detail);
      expectAbout(around, 40_000, 'loop area');
      expectAbout(total, 43_000, 'everything gained');
      expect(more).toEqual([]);
      expect(verdict.detail).not.toMatch(/all of it new/);
      // The rule behind it is quoted with the user's own "near misses" distance.
      expectAbout(lengthsIn(verdict.detail)[0], 25, 'gap rule');
      expect(verdict.detail).toMatch(
        /: gaps under \S+ (m|ft) wide, such as a street, are filled in\.$/,
      );
      // Nothing is said about ground held before: there may have been none (see the first run
      // further down, whose own two loops lie a street apart).
      expect(verdict.detail).not.toMatch(/held/);
      // The list shows everything gained, street included.
      expectAbout(areasIn(verdict.short)[0], 43_000, 'gain in the list');
    },
  );

  it('quotes the "near misses" distance the user actually set', () => {
    const settings: Settings = { ...METRIC, loopParams: { ...METRIC.loopParams, gapM: 40 } };
    const activity = runOf();
    const loops = loopsFor(activity, settings, { areaM2: 40_000 });
    const verdict = explainRun(activity, loops, gain(activity, loops, 43_000), settings);
    expect(lengthsIn(verdict.detail)).toEqual([40]);
  });

  it('counts the loops in words that fit the number', () => {
    for (const [, settings] of BOTH) {
      for (const count of [1, 2, 3, 12]) {
        const activity = runOf();
        const loops = loopsFor(activity, settings, { count, areaM2: 90_000 });
        const expected = count === 1 ? /^One loop around / : new RegExp(`^${count} loops around `);
        for (const gained of [0, 30_000, 90_000, 95_000]) {
          const verdict = explainRun(activity, loops, gain(activity, loops, gained), settings);
          expect(verdict.detail).toMatch(expected);
          expect(verdict.detail).not.toMatch(/\b1 loops\b|\bOne loops\b/);
        }
      }
    }
  });

  it.each(BOTH)(
    'says when finish and start were joined, and how far apart they were (%s)',
    (_units, settings) => {
      const activity = runOf();
      const plain = loopsFor(activity, settings, { areaM2: 40_000, endGapM: 120 });
      const joined = loopsFor(activity, settings, { areaM2: 40_000, endGapM: 120, bridge: BRIDGE });
      for (const gained of [0, 12_500, 40_000, 43_000]) {
        const without = explainRun(activity, plain, gain(activity, plain, gained), settings);
        const withBridge = explainRun(activity, joined, gain(activity, joined, gained), settings);
        // A run whose ends met on their own says nothing about joining, whatever the gap figure.
        expect(without.detail).not.toMatch(/joined|straight line|on the map/);
        expect(withBridge.detail).toMatch(/joined with a straight line \(drawn on the map\)\.$/);
        expect(withBridge.detail.startsWith(without.detail)).toBe(true);
        const added = withBridge.detail.slice(without.detail.length);
        const lengths = lengthsIn(added);
        expect(lengths).toHaveLength(1);
        expectAbout(lengths[0], 120, 'joined distance');
        expect(withBridge.state).toBe(without.state);
        expect(withBridge.short).toBe(without.short);
      }
    },
  );

  it.each(BOTH)(
    'says which end was joined to ground covered at another time, and over what distance (%s)',
    (_units, settings) => {
      const activity = runOf();
      const line: [LngLat, LngLat] = [
        [0.0004, 0],
        [0, 0],
      ];
      const finish = { end: 'finish' as const, line, lengthM: 42 };
      const start = { end: 'start' as const, line, lengthM: 31 };
      // The same loops from a run whose ends met on their own: the sentence to compare with.
      const plain = loopsFor(activity, settings, { endGapM: 12 });
      const passed = loopsFor(activity, settings, {
        endGapM: 160,
        unjoined: 'passed',
        wayRoundM: 620,
      });
      for (const gained of [0, 12_500, 40_000]) {
        const base = explainRun(activity, plain, gain(activity, plain, gained), settings);
        const told = (joins: (typeof finish | typeof start)[]) => {
          const loops = { ...passed, joins };
          const verdict = explainRun(activity, loops, gain(activity, loops, gained), settings);
          expect(verdict.detail.startsWith(base.detail)).toBe(true);
          expect(verdict.canForceClose).toBe(false);
          expect(verdict.state).toBe(base.state);
          const added = verdict.detail.slice(base.detail.length);
          expect(added).toMatch(/\(drawn on the map\)\.$/);
          // The distance between finish and start is not what was joined, and is not quoted.
          for (const length of lengthsIn(added)) expect(Math.abs(length - 160)).toBeGreaterThan(20);
          return added;
        };
        const atFinish = told([finish]);
        expect(atFinish).toMatch(/^ You stopped .* short of ground you had already covered/);
        expectAbout(lengthsIn(atFinish)[0], 42, 'finish join');
        expect(lengthsIn(atFinish)).toHaveLength(1);

        const atStart = told([start]);
        expect(atStart).toMatch(/^ The recording starts .* from ground you covered later/);
        expectAbout(lengthsIn(atStart)[0], 31, 'start join');
        expect(lengthsIn(atStart)).toHaveLength(1);

        const both = told([finish, start]);
        expect(both).toMatch(/both gaps were joined with straight lines/);
        const [first, second] = lengthsIn(both);
        expectAbout(first, 31, 'start join, named first');
        expectAbout(second, 42, 'finish join');
      }
    },
  );

  it('says a run was closed by hand, and never quotes a gap of nothing', () => {
    const activity = runOf({ forceClose: true });
    const joined = loopsFor(activity, METRIC, { endGapM: 430, bridge: BRIDGE, byHandM2: 31_000 });
    const verdict = explainRun(activity, joined, gain(activity, joined, 40_000), METRIC);
    expect(verdict.detail).toMatch(
      / You closed this one by hand: the 430 m between finish and start was joined with a straight line \(drawn on the map\)\.$/,
    );
    expect(verdict.canForceClose).toBe(false);
    // Closed by hand although the ends already met: there is no line to speak of.
    const met = loopsFor(activity, METRIC, { endGapM: 0.3, bridge: BRIDGE });
    const quiet = explainRun(activity, met, gain(activity, met, 40_000), METRIC);
    expect(quiet.detail).toMatch(/^One loop around 4\D00 ha, all of it new ground\.$/);
    expect(quiet.canForceClose).toBe(false);
  });

  it('says that a closing line is drawn on the map, and not how it looks there', () => {
    // The map breaks such a line into dashes where it is long enough on screen. A 30 m join in a
    // run of some kilometres, fitted to the screen, is a stub of a few pixels: "dashed" was not
    // true of it.
    const finish = { end: 'finish' as const, line: BRIDGE, lengthM: 30 };
    const start = { end: 'start' as const, line: BRIDGE, lengthM: 45 };
    const lines: [Partial<ActivityLoops>, Partial<Activity>][] = [
      [{ endGapM: 120, bridge: BRIDGE }, {}],
      [{ endGapM: 430, bridge: BRIDGE, byHandM2: 31_000 }, { forceClose: true }],
      [{ endGapM: 430, unjoined: 'far', byHandM2: 0, joins: [finish] }, {}],
      [{ endGapM: 150, unjoined: 'passed', wayRoundM: 300, byHandM2: 0, joins: [start] }, {}],
      [{ endGapM: 150, unjoined: 'long', byHandM2: 0, joins: [start, finish] }, {}],
    ];
    for (const [, settings] of BOTH) {
      for (const [patch, run] of lines) {
        const activity = runOf(run);
        const loops = loopsFor(activity, settings, patch);
        const { detail } = explainRun(activity, loops, gain(activity, loops, 40_000), settings);
        expect(detail).toMatch(
          / joined with (a straight line|straight lines) \(drawn on the map\)\.$/,
        );
        expect(detail).not.toMatch(/dash|dotted|broken/);
      }
    }
  });

  it('says so when closing a run by hand added nothing', () => {
    // The line runs back along the street the run went out on, or would have been drawn anyway:
    // the loops are what they were, and the card does not present the line as an achievement.
    for (const [, settings] of BOTH) {
      for (const gained of [0, 12_500, 40_000]) {
        const activity = runOf({ forceClose: true });
        const loops = loopsFor(activity, settings, { endGapM: 260, bridge: BRIDGE, byHandM2: 0 });
        const verdict = explainRun(activity, loops, gain(activity, loops, gained), settings);
        expect(verdict.detail).toMatch(
          / You closed this one by hand, but that added no ground to speak of\.$/,
        );
        expect(verdict.detail).not.toMatch(/straight line|on the map/);
        expect(lengthsIn(verdict.detail)).toEqual([]);
        expect(verdict.canForceClose).toBe(false);
      }
    }
  });

  it('says that closing by hand is not needed where the line may be drawn anyway', () => {
    // Ends within the finish setting, closed by hand, and the asking made no difference to the
    // ground: the line may be one that is drawn anyway, and the loop there only through it. The
    // card says the ends are joined, in no more words than it once took to say "that added no
    // ground to speak of".
    for (const [, settings] of BOTH) {
      for (const gained of [0, 12_500, 40_000]) {
        const activity = runOf({ forceClose: true });
        const loops = loopsFor(activity, settings, { endGapM: 190, bridge: BRIDGE, byHandM2: 0 });
        const verdict = explainRun(activity, loops, gain(activity, loops, gained), settings);
        const said = ' Finish and start are joined on the map; closing by hand is not needed.';
        expect(verdict.detail.endsWith(said)).toBe(true);
        expect(verdict.detail).not.toMatch(/You closed|no ground/);
        expect(lengthsIn(verdict.detail)).toEqual([]);
        expect(said.trim().split(' ')).toHaveLength(
          'You closed this one by hand, but that added no ground to speak of.'.split(' ').length,
        );
        expect(verdict.canForceClose).toBe(false);
        // The same run under a setting the ends are beyond: the line is there by hand alone.
        for (const finishSnapM of [0, 100, 189]) {
          const lower: Settings = {
            ...settings,
            loopParams: { ...settings.loopParams, finishSnapM },
          };
          const then = loopsFor(activity, lower, { endGapM: 190, bridge: BRIDGE, byHandM2: 0 });
          expect(explainRun(activity, then, gain(activity, then, gained), lower).detail).toMatch(
            / You closed this one by hand, but that added no ground to speak of\.$/,
          );
        }
      }
    }
    // Closed by hand over next to nothing: no line to speak of, whatever the setting.
    const activity = runOf({ forceClose: true });
    const met = loopsFor(activity, METRIC, { endGapM: 0.3, bridge: BRIDGE, byHandM2: 0 });
    expect(explainRun(activity, met, gain(activity, met, 40_000), METRIC).detail).toMatch(
      /all of it new ground\. You closed this one by hand, but that added no ground to speak of\.$/,
    );
  });

  describe('a run with a loop whose own ends were left apart', () => {
    // A lap of a park on the way, say: the park is claimed, the route as a whole is not closed.
    const told = (
      settings: Settings,
      patch: Partial<ActivityLoops>,
      run: Partial<Activity> = {},
      gained = 40_000,
    ): Verdict => {
      const activity = runOf(run);
      const loops = loopsFor(activity, settings, patch);
      return explainRun(activity, loops, gain(activity, loops, gained), settings);
    };

    it.each(BOTH)('offers closing by hand after a near miss (%s)', (units, settings) => {
      for (const gained of [0, 40_000]) {
        const verdict = told(
          settings,
          { endGapM: 260, unjoined: 'far', byHandM2: 300_000 },
          {},
          gained,
        );
        expect(verdict.canForceClose).toBe(true);
        expect(verdict.state).toBe(gained ? 'claimed' : 'held');
        expect(verdict.detail).toMatch(/ Start and finish, \S+ (m|ft) apart, were not joined: /);
        expect(verdict.detail).toMatch(/ If you went round more, you can close it by hand\.$/);
        const lengths = lengthsIn(verdict.detail.slice(verdict.detail.indexOf('Start and finish')));
        expectAbout(lengths[0], 260, `${units} gap`);
        expectAbout(lengths[1], 200, `${units} limit`);
      }
    });

    it('says so too when joining is switched off, or the run is too short for its gap', () => {
      const off: Settings = { ...METRIC, loopParams: { ...METRIC.loopParams, finishSnapM: 0 } };
      const unjoinedOff = told(off, { endGapM: 90, unjoined: 'far', byHandM2: 6000 });
      expect(unjoinedOff.canForceClose).toBe(true);
      expect(unjoinedOff.detail).toMatch(
        / Start and finish, 90 m apart, were not joined: that is switched off \(“Start and finish” in Settings\)\. /,
      );
      expect(unjoinedOff.detail).not.toMatch(/ 0 m/);

      const short = told(
        METRIC,
        { endGapM: 150, unjoined: 'long', byHandM2: 20_000 },
        { distanceM: 520 },
      );
      expect(short.canForceClose).toBe(true);
      expect(short.detail).toMatch(
        / Start and finish, 150 m apart, were not joined: that is more than a quarter of the whole route\. If you went round more, you can close it by hand\.$/,
      );

      const corner = told(METRIC, {
        endGapM: 150,
        unjoined: 'passed',
        wayRoundM: 480,
        byHandM2: 9000,
      });
      expect(corner.canForceClose).toBe(true);
      expect(corner.detail).toMatch(
        / Start and finish, 150 m apart, were not joined: that is more than a quarter of the way between them along the route\. /,
      );
    });

    it('has nothing to add when the ends are simply somewhere else', () => {
      const quiet = (patch: Partial<ActivityLoops>, run: Partial<Activity> = {}) => {
        const verdict = told(METRIC, patch, run);
        expect(verdict.detail, JSON.stringify(patch)).toMatch(
          /^One loop around 4\D00 ha, all of it new ground\.$/,
        );
        expect(verdict.canForceClose, JSON.stringify(patch)).toBe(false);
      };
      // From one town to the next, with a lap of a park on the way: a line home would enclose
      // the inside of a bend, far less than two fifths of the square on it.
      quiet({ endGapM: 3200, unjoined: 'far', byHandM2: 900_000 }, { distanceM: 21_000 });
      quiet({ endGapM: 450, unjoined: 'far', byHandM2: 60_000 }, { distanceM: 1500 });
      // Stopped the watch 60 m past the front door, or 260 m short of it on the street the run
      // went out on: the line would run along the route and add nothing.
      quiet({ endGapM: 60, unjoined: 'passed', wayRoundM: 61, byHandM2: 0 });
      quiet({ endGapM: 40, unjoined: 'passed', wayRoundM: 300, byHandM2: 0 });
      quiet({ endGapM: 260, unjoined: 'far', byHandM2: 0 });
      quiet({ endGapM: 150, unjoined: 'long', byHandM2: 0 }, { distanceM: 520 });
      // Ends that met on their own.
      quiet({ endGapM: 12 });
      // Already closed by hand: nothing more to offer.
      quiet({ endGapM: 260, unjoined: 'far' }, { forceClose: true });
    });

    it('goes by what a line between the ends would enclose, not by how far apart they are', () => {
      // Beyond the finish setting: offered from two fifths of the square on the line up, at any
      // distance and whatever the source says the run's length was.
      for (const finishSnapM of [0, 200, 600]) {
        const settings: Settings = { ...METRIC, loopParams: { ...METRIC.loopParams, finishSnapM } };
        for (const endGapM of [700, 1100, 1300, 5000]) {
          for (const distanceM of [0.9 * endGapM, 3 * endGapM, 40 * endGapM]) {
            const offered = (share: number) =>
              told(
                settings,
                { endGapM, unjoined: 'far', byHandM2: share * endGapM ** 2 },
                { distanceM },
              ).canForceClose;
            expect(offered(0.4)).toBe(true);
            expect(offered(2)).toBe(true);
            expect(offered(0.39)).toBe(false);
            expect(offered(0)).toBe(false);
          }
        }
      }
      // Within it the ends are near each other by the user's own rule: any ground will do.
      for (const unjoined of ['long', 'passed'] as const) {
        expect(told(METRIC, { endGapM: 150, unjoined, byHandM2: 600 }).canForceClose).toBe(true);
        expect(told(METRIC, { endGapM: 150, unjoined, byHandM2: 0 }).canForceClose).toBe(false);
      }
    });
  });

  it('adds the Strava preview note last, and only for previews', () => {
    const preview = runOf({ trackDetail: 'summary' });
    const full = runOf();
    for (const gained of [0, 12_500, 40_000, 43_000]) {
      for (const bridge of [null, BRIDGE]) {
        const lp = loopsFor(preview, METRIC, { endGapM: 80, bridge });
        const lf = loopsFor(full, METRIC, { endGapM: 80, bridge });
        const a = explainRun(preview, lp, gain(preview, lp, gained), METRIC);
        const b = explainRun(full, lf, gain(full, lf, gained), METRIC);
        expect(b.detail).not.toMatch(/preview|approximate/);
        expect(a.detail.startsWith(b.detail)).toBe(true);
        expect(a.detail.slice(b.detail.length)).toMatch(/^ This route is the simplified preview/);
        expect(a.short).toBe(b.short);
      }
    }
  });

  it('never says "all of it new" about a loop that was partly held, across 600 random cases', () => {
    const r = rng(2026);
    let nearlyAll = 0;
    let twoFigures = 0;
    for (let i = 0; i < 600; i++) {
      const settings = r() < 0.5 ? METRIC : IMPERIAL;
      const areaM2 = 10 ** (3 + r() * 4.5);
      const count = 1 + Math.floor(r() * 3);
      // Share of the loop that was already territory; no street was joined up in these cases.
      const held = r() < 0.2 ? 0 : r() < 0.2 ? 1 : r();
      const gained = areaM2 * (1 - held);
      const activity = runOf({ trackDetail: r() < 0.3 ? 'summary' : 'full' });
      const loops = loopsFor(activity, settings, { areaM2, count });
      const verdict = explainRun(
        activity,
        loops,
        gain(activity, loops, gained < 0.5 ? 0 : gained),
        settings,
      );
      const step = settings.units === 'imperial' ? HUNDREDTH_ACRE_M2 : 1;
      const what = `loop ${areaM2.toFixed(0)} m², ${(held * 100).toFixed(1)} % held: "${verdict.detail}"`;

      if (gained < 0.5) {
        expect(verdict.state, what).toBe('held');
        expect(verdict.detail, what).toMatch(/all of it ground you already held/);
        expect(verdict.short, what).not.toMatch(/\+/);
        continue;
      }
      expect(verdict.state, what).toBe('claimed');
      expect(verdict.short.startsWith('+'), what).toBe(true);
      expectAbout(areasIn(verdict.short)[0], gained, `gain in the list (${what})`, step);
      const areas = areasIn(verdict.detail);
      expectAbout(areas[0], areaM2, `loop area (${what})`, step);
      if (held >= 0.01) {
        // At least 1 % was already held: claiming the whole loop as new would be false.
        expect(verdict.detail, what).not.toMatch(/(?<!nearly )all of it new/);
        if (/, nearly all of it new ground\./.test(verdict.detail)) {
          // Written out, the new ground would have read the same as the loop: one figure, then.
          nearlyAll++;
          expect(areas, what).toHaveLength(1);
          expect(held, what).toBeLessThan(0.1);
        } else {
          expectAbout(areas[1], gained, `new ground (${what})`, step);
          // Two figures side by side read as two different amounts.
          expect(areas[1]!, what).toBeLessThan(areas[0]!);
          twoFigures++;
        }
      }
      if (held === 0) expect(verdict.detail, what).toMatch(/[^y] all of it new ground/);
      // Nothing was joined up, so no street may be mentioned.
      expect(verdict.detail, what).not.toMatch(/street/);
    }
    expect(nearlyAll).toBeGreaterThan(0);
    expect(twoFigures).toBeGreaterThan(300);
  });

  it('does not put two figures side by side that read the same', () => {
    // A 400 x 400 m lap with a 40 x 40 m corner already held: 159,982 m² and 158,435 m² both
    // round to 0.16 km².
    const activity = runOf();
    const loops = loopsFor(activity, METRIC, { areaM2: 159_982 });
    expect(explainRun(activity, loops, gain(activity, loops, 158_435), METRIC).detail).toBe(
      'One loop around 0.16 km², nearly all of it new ground.',
    );
    // The same lap across a 12 m street from ground already held: 164,695 m² gained.
    expect(explainRun(activity, loops, gain(activity, loops, 164_695), METRIC).detail).toBe(
      'One loop around 0.16 km². It added a little more than that: gaps under 25 m wide, such as a street, are filled in.',
    );
    // Across a 20 m street the difference shows, and is shown.
    expect(explainRun(activity, loops, gain(activity, loops, 167_718), METRIC).detail).toMatch(
      /^One loop around 0\D16 km²\. It added 0\D17 km²: gaps under /,
    );
  });

  it('writes two areas that are compared in one unit where that reads well', () => {
    const told = (areaM2: number, gained: number, settings: Settings) => {
      const activity = runOf();
      const loops = loopsFor(activity, settings, { areaM2 });
      return explainRun(activity, loops, gain(activity, loops, gained), settings).detail;
    };
    // Hectares and square metres: both in square metres.
    expect(told(12_000, 3400, METRIC)).toMatch(/^One loop around 12,000 m²; 3,400 m² of that /);
    // Square kilometres and hectares: both in hectares.
    expect(told(160_000, 62_000, METRIC)).toMatch(/^One loop around 16\D0 ha; 6\D20 ha of that /);
    expect(told(98_000, 104_000, METRIC)).toMatch(
      /^One loop around 9\D80 ha\. It added 10\D4 ha: /,
    );
    expect(told(8000, 300, IMPERIAL)).toMatch(/^One loop around 86,111 ft²; 3,229 ft² of that /);
    // A number too long to take in is worse than two units: 3.2 km² is not 3,200,000 m².
    expect(told(3_200_000, 4000, METRIC)).toMatch(/^One loop around 3\D20 km²; 4,000 m² of that /);
  });
});

describe('when the file did not say what kind of activity it was', () => {
  const settingsFor = (sport: Sport, base: Settings): Settings => ({
    ...base,
    countedSports: [sport],
  });

  it.each(ALL_SPORTS.map((s) => [s] as const))(
    'a %s that claims or covers ground is told its type is a guess, by the name the card uses',
    (sport) => {
      for (const [, base] of BOTH) {
        const settings = settingsFor(sport, base);
        const known = runOf({ sport });
        const guessed = runOf({ sport, sportGuessed: true });
        for (const gained of [0, 12_500, 40_000, 43_000]) {
          for (const bridge of [null, BRIDGE]) {
            for (const trackDetail of ['full', 'summary'] as const) {
              const a = { ...known, trackDetail };
              const b = { ...guessed, trackDetail };
              const la = loopsFor(a, settings, { endGapM: 80, bridge });
              const lb = loopsFor(b, settings, { endGapM: 80, bridge });
              const plain = explainRun(a, la, gain(a, la, gained), settings);
              const hinted = explainRun(b, lb, gain(b, lb, gained), settings);
              // Everything said about the ground stays as it was; the note is only added.
              expect(plain.detail).not.toMatch(/guess/i);
              expect(hinted.state).toBe(plain.state);
              expect(hinted.short).toBe(plain.short);
              expect(hinted.canForceClose).toBe(false);
              expect(hinted.detail.startsWith(`${plain.detail} `)).toBe(true);
              const note = hinted.detail.slice(plain.detail.length + 1);
              // One sentence, naming the type the way the list on the card does.
              expect(note).toMatch(/^[A-Z][^.]*\.$/);
              expect(note).toContain(`"${sportName(sport)}"`);
              expect(note).toMatch(/guess/);
              expect(note).toMatch(/correct/);
              // The other types are not dragged in.
              for (const other of ALL_SPORTS) {
                if (other !== sport) expect(note).not.toContain(`"${sportName(other)}"`);
              }
            }
          }
        }
      }
    },
  );

  it('claims the pace as the reason only when there was a time to work a pace out from', () => {
    for (const [, settings] of BOTH) {
      const timed = runOf({ sportGuessed: true, durationS: 2700 });
      const lt = loopsFor(timed, settings);
      expect(explainRun(timed, lt, gain(timed, lt, 40_000), settings).detail).toMatch(/pace/);
      // A route drawn by hand or stripped of its times: there never was a pace.
      for (const durationS of [null, 0]) {
        const untimed = runOf({ sportGuessed: true, durationS });
        const lu = loopsFor(untimed, settings);
        for (const gained of [0, 40_000]) {
          const detail = explainRun(untimed, lu, gain(untimed, lu, gained), settings).detail;
          expect(detail, `duration ${durationS}`).toMatch(/guess/);
          expect(detail, `duration ${durationS}`).not.toMatch(/pace|speed|fast|slow/);
        }
      }
    }
  });

  it('says nothing about guessing once the user has confirmed or corrected the type', () => {
    // Choosing a type on the card clears the "guessed" mark, whatever was chosen.
    for (const sport of ALL_SPORTS) {
      const settings = settingsFor(sport, METRIC);
      const activity = runOf({ sport, sportGuessed: false });
      const loops = loopsFor(activity, settings);
      for (const gained of [0, 40_000]) {
        expect(
          explainRun(activity, loops, gain(activity, loops, gained), settings).detail,
        ).not.toMatch(/guess|does not say/i);
      }
    }
  });

  it('does not say what the file says: a type is also a guess when the file named another', () => {
    // A file that says "run" but only ever moved at the speed of traffic is filed as a ride,
    // marked as a guess. "The file does not say what kind of activity this was" is false of it.
    for (const [, base] of BOTH) {
      const settings = settingsFor('ride', base);
      const ride = runOf({ sport: 'ride', sportGuessed: true });
      const loops = loopsFor(ride, settings);
      for (const gained of [0, 40_000]) {
        const { detail } = explainRun(ride, loops, gain(ride, loops, gained), settings);
        expect(detail).toMatch(
          / The type "Ride" is a guess from the pace, which you can correct below\.$/,
        );
        expect(detail).not.toMatch(/file|does not say/);
      }
    }
  });

  it('keeps the note out of answers that are not about ground', () => {
    const guessed = runOf({ sportGuessed: true });
    // Set aside by the user: the type no longer matters.
    expect(
      explainRun({ ...guessed, excluded: true }, undefined, undefined, METRIC).detail,
    ).not.toMatch(/guess/i);
    // Still working: nothing to qualify yet.
    expect(explainRun(guessed, undefined, undefined, METRIC).detail).not.toMatch(/guess/i);
    const loops = loopsFor(guessed, METRIC);
    expect(explainRun(guessed, loops, undefined, METRIC).detail).not.toMatch(/guess/i);
  });
});

describe('whatever kind of activity it was', () => {
  // "Run" is one of eight types. The card speaks of the route, or of "this one".
  it.each(ALL_SPORTS.map((s) => [s] as const))('type "%s": the card never says "run"', (sport) => {
    for (const [, base] of BOTH) {
      for (const finishSnapM of [0, 200]) {
        const settings: Settings = {
          ...base,
          countedSports: [sport],
          loopParams: { ...base.loopParams, finishSnapM },
        };
        const apart: Partial<ActivityLoops>[] = [
          { endGapM: 260, unjoined: 'far', byHandM2: 300_000 },
          { endGapM: 2600, unjoined: 'far', byHandM2: 300_000 },
          { endGapM: 150, unjoined: 'long', byHandM2: 20_000 },
          { endGapM: 150, unjoined: 'passed', wayRoundM: 480, byHandM2: 9000 },
          { endGapM: 60, unjoined: 'passed', wayRoundM: 61, byHandM2: 0 },
          { endGapM: 6 },
        ];
        const said: string[] = [];
        for (const forceClose of [false, true]) {
          for (const excluded of [false, true]) {
            const activity = runOf({ sport, forceClose, excluded });
            for (const patch of forceClose ? [{ endGapM: 260, byHandM2: 0 }] : apart) {
              for (const tooSmallM2 of [0, 420]) {
                const none = loopsFor(activity, settings, {
                  count: 0,
                  ...patch,
                  ...(tooSmallM2 ? { tooSmallM2 } : {}),
                });
                said.push(explainRun(activity, none, undefined, settings).detail);
              }
              for (const gained of [0, 12_500, 40_000, 43_000]) {
                const some = loopsFor(activity, settings, {
                  ...patch,
                  ...(forceClose ? { bridge: BRIDGE } : {}),
                });
                said.push(
                  explainRun(activity, some, gain(activity, some, gained), settings).detail,
                );
              }
            }
          }
        }
        expect(new Set(said).size).toBeGreaterThan(20);
        for (const detail of said) expect(detail).not.toMatch(/\brun\b/i);
      }
    }
  });
});

describe('a run that came from Strava without its start or its finish', () => {
  // Strava left the first or the last stretch out of the line. The card knows the two ends of
  // that line, not where the run began and stopped; the loop may close in the part left out.
  const PARTS = [
    ['start', ' Strava’s preview lacks the start; your Strava export has it.'],
    ['finish', ' Strava’s preview lacks the finish; your Strava export has it.'],
    ['both', ' Strava’s preview lacks the start and finish; your Strava export has both.'],
  ] as const;
  // Words that say more than is known: where the run began or stopped, or a share of a route
  // that is not the whole route. (“Start and finish” in quotes is the name of the setting.)
  const TOO_MUCH =
    /(^|[^“])Start and finish|finish and start|finish joined to start|You stopped|recording starts|a quarter of|approximate/;
  const off: Settings = { ...METRIC, loopParams: { ...METRIC.loopParams, finishSnapM: 0 } };

  it.each(PARTS)('speaks of the ends of the route (%s left out)', (hiddenEnds, note) => {
    const told = (
      settings: Settings,
      patch: Partial<ActivityLoops> & { count?: number },
      run: Partial<Activity> = {},
    ) => {
      const activity = runOf({
        source: 'strava',
        cachedAt: T0,
        trackDetail: 'summary',
        hiddenEnds,
        ...run,
      });
      const loops = loopsFor(activity, settings, patch);
      const gained = patch.count === 0 ? undefined : gain(activity, loops, 40_000);
      const verdict = explainRun(activity, loops, gained, settings);
      expect(verdict.detail).not.toMatch(TOO_MUCH);
      // What is missing and where the whole route is to be had: said once, last.
      expect(verdict.detail.endsWith(note)).toBe(true);
      expect(verdict.detail.match(/Strava’s preview/g)).toHaveLength(1);
      return { ...verdict, detail: verdict.detail.slice(0, -note.length) };
    };
    const far = { endGapM: 260, unjoined: 'far', byHandM2: 300_000 } as const;
    const offer = ' If you did go all the way round, you can close it by hand.';

    // No loop, the two ends apart. The distance is given as the reason where it is the reason.
    expect(told(METRIC, { count: 0, ...far })).toMatchObject({
      detail: `The route’s ends, 260 m apart, were not joined: the limit is 200 m.${offer}`,
      canForceClose: true,
    });
    expect(told(off, { count: 0, ...far }).detail).toBe(
      `The route’s ends, 260 m apart, were not joined: that is switched off (“Start and finish” in Settings).${offer}`,
    );
    expect(told(METRIC, { count: 0, endGapM: 3200, unjoined: 'far', byHandM2: 900_000 })).toEqual(
      expect.objectContaining({
        detail: 'The route’s ends are 3.20 km apart, too far to be joined for you.',
        canForceClose: false,
      }),
    );
    // A quarter of a route that is not the whole route explains nothing: not said.
    for (const unjoined of ['long', 'passed'] as const) {
      expect(told(METRIC, { count: 0, endGapM: 150, unjoined, byHandM2: 9000 }).detail).toBe(
        `The route’s ends, 150 m apart, were not joined.${offer}`,
      );
    }
    // Near enough, but what is known of the part left out speaks against a line between them.
    expect(told(METRIC, { count: 0, endGapM: 150, unjoined: 'hidden', byHandM2: 9000 })).toEqual(
      expect.objectContaining({
        detail: `The route’s ends, 150 m apart, were not joined: what Strava left out may lead elsewhere.${offer}`,
        canForceClose: true,
      }),
    );
    // Nothing to do with the ends.
    expect(told(METRIC, { count: 0, endGapM: 300, unjoined: 'far', byHandM2: 0 }).detail).toMatch(
      NOTHING_ROUND,
    );
    expect(
      told(METRIC, { count: 0, endGapM: 150, unjoined: 'hidden', byHandM2: 0 }).detail,
    ).toMatch(NOTHING_ROUND);
    expect(
      told(METRIC, { count: 0, endGapM: 300, byHandM2: 0 }, { forceClose: true }).detail,
    ).toMatch(/^Even with its ends joined, the route never goes all the way round /);

    // With a loop.
    const loop = 'One loop around 4.00 ha, all of it new ground.';
    const drawn = 'was joined with a straight line (drawn on the map)';
    expect(told(METRIC, { endGapM: 6 }).detail).toBe(loop);
    expect(told(METRIC, { endGapM: 180, bridge: BRIDGE }).detail).toBe(
      `${loop} The 180 m between the route’s ends ${drawn}.`,
    );
    expect(
      told(METRIC, { endGapM: 950, bridge: BRIDGE, byHandM2: 31_000 }, { forceClose: true }).detail,
    ).toBe(`${loop} You closed this one by hand: the 950 m between the route’s ends ${drawn}.`);
    // Closed by hand, such a route also gets the lines to a street that a whole run would have
    // got: every line on the map is told.
    const join = (end: 'finish' | 'start', lengthM: number) => ({ end, line: BRIDGE, lengthM });
    const byHand = (joins: ReturnType<typeof join>[], settings = METRIC) =>
      told(
        settings,
        { endGapM: 270, bridge: BRIDGE, byHandM2: 31_000, joins },
        { forceClose: true },
      ).detail;
    expect(byHand([join('finish', 58)])).toBe(
      `${loop} You closed this one by hand: the 270 m between the route’s ends was joined with a straight line, and so was a 58 m gap to ground the route covers at another time (both drawn on the map).`,
    );
    expect(byHand([join('start', 41), join('finish', 58)])).toBe(
      `${loop} You closed this one by hand: the 270 m between the route’s ends was joined with a straight line, and so were gaps of 41 m and 58 m to ground the route covers at another time (all drawn on the map).`,
    );
    expect(
      told(METRIC, { endGapM: 180, bridge: BRIDGE, byHandM2: 0 }, { forceClose: true }).detail,
    ).toBe(`${loop} The route’s ends are joined on the map; closing by hand is not needed.`);
    expect(told(METRIC, far).detail).toBe(
      `${loop} The route’s ends, 260 m apart, were not joined: the limit is 200 m. If you went round more, you can close it by hand.`,
    );
    expect(told(METRIC, { endGapM: 150, unjoined: 'passed', byHandM2: 9000 }).detail).toBe(
      `${loop} The route’s ends, 150 m apart, were not joined. If you went round more, you can close it by hand.`,
    );
  });

  it('says nothing of the kind of a preview that has both its ends', () => {
    const activity = runOf({ source: 'strava', cachedAt: T0, trackDetail: 'summary' });
    const loops = loopsFor(activity, METRIC, {
      count: 0,
      endGapM: 260,
      unjoined: 'far',
      byHandM2: 300_000,
    });
    expect(explainRun(activity, loops, undefined, METRIC).detail).toBe(
      'Start and finish, 260 m apart, were not joined: the limit is 200 m. If you did go all the way round, you can close it by hand. This route is the simplified preview Strava provides, so edges are approximate.',
    );
  });

  it('takes no more words than the card of the same route with both its ends', () => {
    const words = (text: string) => text.trim().split(/\s+/).length;
    const cases: [Partial<ActivityLoops> & { count?: number }, Partial<Activity>][] = [
      [{ count: 0, endGapM: 260, unjoined: 'far', byHandM2: 300_000 }, {}],
      [{ count: 0, endGapM: 3200, unjoined: 'far', byHandM2: 900_000 }, {}],
      [{ count: 0, endGapM: 150, unjoined: 'long', byHandM2: 9000 }, {}],
      [{ count: 0, endGapM: 150, unjoined: 'passed', wayRoundM: 400, byHandM2: 9000 }, {}],
      [{ count: 0, endGapM: 150, unjoined: 'passed', byHandM2: 9000, tooSmallM2: 800 }, {}],
      [{ count: 0, endGapM: 300, unjoined: 'far', byHandM2: 0 }, {}],
      [{ count: 0, endGapM: 300, byHandM2: 0 }, { forceClose: true }],
      [{ count: 0, endGapM: 300, byHandM2: 0, tooSmallM2: 800 }, { forceClose: true }],
      [{ endGapM: 6 }, {}],
      [{ endGapM: 180, bridge: BRIDGE }, {}],
      [{ endGapM: 950, bridge: BRIDGE, byHandM2: 31_000 }, { forceClose: true }],
      [{ endGapM: 180, bridge: BRIDGE, byHandM2: 0 }, { forceClose: true }],
      [{ endGapM: 950, bridge: BRIDGE, byHandM2: 0 }, { forceClose: true }],
      [{ endGapM: 260, unjoined: 'far', byHandM2: 300_000 }, {}],
      [{ endGapM: 150, unjoined: 'passed', wayRoundM: 400, byHandM2: 9000 }, {}],
    ];
    const lengths: number[] = [];
    for (const [, base] of BOTH) {
      for (const finishSnapM of [0, 200]) {
        const settings: Settings = { ...base, loopParams: { ...base.loopParams, finishSnapM } };
        for (const [patch, run] of cases) {
          const card = (hiddenEnds?: 'start' | 'finish' | 'both') => {
            const activity = runOf({
              trackDetail: 'summary',
              ...run,
              ...(hiddenEnds && { hiddenEnds }),
            });
            const loops = loopsFor(activity, settings, patch);
            const gained = patch.count === 0 ? undefined : gain(activity, loops, 40_000);
            return words(explainRun(activity, loops, gained, settings).detail);
          };
          for (const [hiddenEnds] of PARTS) {
            expect(card(hiddenEnds), JSON.stringify([patch, run, hiddenEnds])).toBeLessThanOrEqual(
              card(),
            );
            lengths.push(card(hiddenEnds));
          }
        }
      }
    }
    expect(lengths).toHaveLength(2 * 2 * cases.length * PARTS.length);
  });
});

describe('every verdict, in both unit systems', () => {
  interface Case {
    name: string;
    activity: Activity;
    loops: (a: Activity, s: Settings) => ActivityLoops | undefined;
    gained?: number;
  }
  const withLoops =
    (patch: Partial<ActivityLoops> & { count?: number } = {}) =>
    (a: Activity, s: Settings) =>
      loopsFor(a, s, patch);
  const without = (gap: number) => (a: Activity, s: Settings) => noLoops(a, s, gap);

  const cases: Case[] = [
    { name: 'set aside', activity: runOf({ excluded: true }), loops: withLoops(), gained: 40_000 },
    { name: 'sport off', activity: runOf({ sport: 'ride' }), loops: withLoops(), gained: 40_000 },
    {
      name: 'sport off, guessed',
      activity: runOf({ sport: 'walk', sportGuessed: true }),
      loops: () => undefined,
    },
    { name: 'no loops yet', activity: runOf(), loops: () => undefined },
    { name: 'no territory yet', activity: runOf(), loops: withLoops() },
    { name: 'ends far apart', activity: runOf(), loops: without(2345) },
    { name: 'ends 10 miles apart', activity: runOf({ distanceM: 16_500 }), loops: without(16_093) },
    { name: 'short horseshoe', activity: runOf({ distanceM: 420 }), loops: without(140) },
    {
      name: 'ends far apart, a bend',
      activity: runOf(),
      loops: (a, s) => noLoops(a, s, 2345, 0.1 * 2345 ** 2),
    },
    { name: 'out and back', activity: runOf(), loops: without(6) },
    { name: 'closed by hand, no use', activity: runOf({ forceClose: true }), loops: without(800) },
    { name: 'nothing new', activity: runOf(), loops: withLoops({ count: 2 }), gained: 0 },
    { name: 'all new', activity: runOf(), loops: withLoops(), gained: 40_000 },
    { name: 'all new, tiny', activity: runOf(), loops: withLoops({ areaM2: 1200 }), gained: 1200 },
    {
      name: 'all new, huge',
      activity: runOf(),
      loops: withLoops({ areaM2: 3.2e7 }),
      gained: 3.2e7,
    },
    { name: 'partly new', activity: runOf(), loops: withLoops({ count: 3 }), gained: 9_876 },
    {
      name: 'all new, type guessed',
      activity: runOf({ sportGuessed: true }),
      loops: withLoops(),
      gained: 40_000,
    },
    {
      name: 'nothing new, type guessed, no times',
      activity: runOf({ sportGuessed: true, durationS: null }),
      loops: withLoops({ endGapM: 60, bridge: BRIDGE }),
      gained: 0,
    },
    {
      name: 'no loop, type guessed',
      activity: runOf({ sportGuessed: true }),
      loops: without(900),
    },
    { name: 'with street', activity: runOf(), loops: withLoops(), gained: 41_800 },
    {
      name: 'joined ends',
      activity: runOf(),
      loops: withLoops({ endGapM: 180, bridge: BRIDGE }),
      gained: 40_000,
    },
    {
      name: 'closed by hand, worked',
      activity: runOf({ forceClose: true }),
      loops: withLoops({ endGapM: 950, bridge: BRIDGE, byHandM2: 31_000 }),
      gained: 22_000,
    },
    {
      name: 'closed by hand, nothing added',
      activity: runOf({ forceClose: true }),
      loops: withLoops({ endGapM: 260, bridge: BRIDGE, byHandM2: 0 }),
      gained: 40_000,
    },
    {
      name: 'loops and a street, ends left apart, type guessed',
      activity: runOf({ sportGuessed: true }),
      loops: withLoops({ count: 2, endGapM: 260, unjoined: 'far', byHandM2: 300_000 }),
      gained: 43_000,
    },
    {
      name: 'both ends joined to the route',
      activity: runOf(),
      loops: withLoops({
        endGapM: 150,
        unjoined: 'passed',
        byHandM2: 0,
        joins: [
          { end: 'start', line: BRIDGE, lengthM: 31 },
          { end: 'finish', line: BRIDGE, lengthM: 64 },
        ],
      }),
      gained: 12_500,
    },
  ];
  const matrix = cases.flatMap((c) =>
    BOTH.flatMap(([units, settings]) =>
      (['full', 'summary'] as const).map(
        (trackDetail) => [c.name, units, trackDetail, c, settings] as const,
      ),
    ),
  );

  it.each(matrix)('%s (%s, %s track)', (_name, units, trackDetail, c, settings) => {
    const activity: Activity = { ...c.activity, trackDetail };
    const loops = c.loops(activity, settings);
    const contribution =
      c.gained === undefined || !loops ? undefined : gain(activity, loops, c.gained);
    const verdict = explainRun(activity, loops, contribution, settings);
    const text = `${verdict.short} | ${verdict.detail}`;

    expect(['claimed', 'held', 'none', 'off', 'pending']).toContain(verdict.state);
    // Fit for a list row, and a finished sentence for the card.
    expect(verdict.short.length).toBeGreaterThan(0);
    expect(verdict.short.length).toBeLessThanOrEqual(14);
    expect(verdict.detail).toMatch(/[.…]$/);
    expect(verdict.detail).not.toMatch(/\s\s|\s[.,;]|\.\.$/);
    expect(text).not.toMatch(/NaN|undefined|null|Infinity|\[object/);
    expect(text).not.toMatch(/-\d/);
    // Units of the other system never slip in.
    expect(text, text).not.toMatch(units === 'metric' ? IMPERIAL_UNIT : METRIC_UNIT);
    // A "+" in the list means ground was gained, and only then.
    expect(verdict.short.startsWith('+')).toBe(verdict.state === 'claimed');
    // Closing by hand is only ever offered for a run that has not tried it yet.
    if (verdict.canForceClose) expect(activity.forceClose).toBeFalsy();
    expect(/close it by hand/.test(verdict.detail)).toBe(verdict.canForceClose);
    // No sentence sets feet against miles, or metres against kilometres.
    const length = new RegExp(`${NUMBER}\\s(km|m|ft|mi)(?![a-z²])`, 'g');
    for (const sentence of verdict.detail.split(/(?<=\.) /)) {
      const written = new Set([...sentence.matchAll(length)].map((m) => m[1]));
      expect(written.size, sentence).toBeLessThanOrEqual(1);
    }
    // The preview note belongs to verdicts about geometry, on preview tracks only.
    const geometric = ['claimed', 'held', 'none'].includes(verdict.state);
    expect(/simplified preview/.test(verdict.detail)).toBe(trackDetail === 'summary' && geometric);
    // Asking again gives the same answer and changes nothing.
    expect(explainRun(activity, loops, contribution, settings)).toEqual(verdict);
  });
});

describe('how long the card gets', () => {
  const words = (text: string) => text.trim().split(/\s+/).length;
  const off = (base: Settings): Settings => ({
    ...base,
    loopParams: { ...base.loopParams, finishSnapM: 0 },
  });
  // Everything that can be said about the two ends of a run with loops.
  const ENDS: [string, Partial<ActivityLoops>, Partial<Activity>][] = [
    ['nothing', { endGapM: 6 }, {}],
    ['joined', { endGapM: 180, bridge: BRIDGE }, {}],
    ['by hand', { endGapM: 950, bridge: BRIDGE, byHandM2: 31_000 }, { forceClose: true }],
    ['by hand, nothing added', { endGapM: 260, bridge: BRIDGE, byHandM2: 0 }, { forceClose: true }],
    ['by hand, not needed', { endGapM: 180, bridge: BRIDGE, byHandM2: 0 }, { forceClose: true }],
    ['by hand, at a loss', { endGapM: 180, bridge: BRIDGE, byHandM2: -4680 }, { forceClose: true }],
    ['finish joined', { joins: [{ end: 'finish', line: BRIDGE, lengthM: 64 }] }, {}],
    [
      'both joined',
      {
        joins: [
          { end: 'start', line: BRIDGE, lengthM: 31 },
          { end: 'finish', line: BRIDGE, lengthM: 64 },
        ],
      },
      {},
    ],
    ['apart', { endGapM: 260, unjoined: 'far', byHandM2: 300_000 }, {}],
    ['apart, long', { endGapM: 150, unjoined: 'long', byHandM2: 20_000 }, {}],
    ['apart, passed', { endGapM: 150, unjoined: 'passed', wayRoundM: 480, byHandM2: 9000 }, {}],
    [
      'finish joined, more to close',
      {
        endGapM: 260,
        unjoined: 'far',
        byHandM2: 300_000,
        joins: [{ end: 'finish', line: BRIDGE, lengthM: 64 }],
      },
      {},
    ],
    [
      'both joined, more to close',
      {
        endGapM: 260,
        unjoined: 'far',
        byHandM2: 300_000,
        joins: [
          { end: 'start', line: BRIDGE, lengthM: 31 },
          { end: 'finish', line: BRIDGE, lengthM: 64 },
        ],
      },
      {},
    ],
  ];

  it('takes 58 words at most for loops and the two ends, and a dozen or so for each note', () => {
    // Every way of saying what the loops added: nothing, part, all, nearly all, more (a figure,
    // or "a little more than that" where the figure would read the same as the loop's).
    const HEADS = [
      [40_000, 0],
      [40_000, 12_500],
      [40_000, 40_000],
      [40_000, 43_000],
      [159_982, 158_435],
      [159_982, 164_695],
    ] as const;
    let longest = '';
    for (const [, base] of BOTH) {
      for (const settings of [base, off(base)]) {
        for (const [name, patch, run] of ENDS) {
          for (const count of [1, 3]) {
            for (const [areaM2, gained] of HEADS) {
              const told = (more: Partial<Activity>) => {
                const activity = runOf({ ...run, ...more });
                const loops = loopsFor(activity, settings, { count, areaM2, ...patch });
                return explainRun(activity, loops, gain(activity, loops, gained), settings).detail;
              };
              const plain = told({});
              expect(words(plain), `${name}: ${plain}`).toBeLessThanOrEqual(58);
              if (words(plain) > words(longest)) longest = plain;
              const noted = told({
                trackDetail: 'summary',
                sportGuessed: true,
                sport: 'trail-run',
              });
              expect(words(noted) - words(plain), noted).toBe(12 + 15);
            }
          }
        }
      }
    }
    // The bound is the longest there is, not a round number above it.
    expect(longest).toBe(
      'One loop around 0.16 km². It added a little more than that: gaps under 25 m wide, such as a street, are filled in. Start and finish, 150 m apart, were not joined: that is more than a quarter of the way between them along the route. If you went round more, you can close it by hand.',
    );
    expect(words(longest)).toBe(58);
  });

  it('takes 61 words at most without a loop', () => {
    // The reason, what little the route does go round, the offer.
    let longest = '';
    for (const [, base] of BOTH) {
      for (const settings of [base, off(base)]) {
        const coarse: Settings = {
          ...settings,
          loopParams: { ...settings.loopParams, minAreaM2: 25_000 },
        };
        for (const [rules, tooSmallM2] of [
          [settings, 0],
          [settings, 420],
          [coarse, 24_996],
        ] as const) {
          for (const [, patch] of [['touching', { endGapM: 6 }, {}] as const, ...ENDS.slice(7)]) {
            for (const endGapM of [patch.endGapM!, 10 * patch.endGapM!]) {
              const activity = runOf();
              const loops = loopsFor(activity, rules, {
                count: 0,
                ...patch,
                endGapM,
                ...(tooSmallM2 ? { tooSmallM2 } : {}),
              });
              const { detail } = explainRun(activity, loops, undefined, rules);
              expect(words(detail), detail).toBeLessThanOrEqual(61);
              if (words(detail) > words(longest)) longest = detail;
            }
          }
        }
      }
    }
    expect(longest).toBe(
      'Start and finish, 150 m apart, were not joined: that is more than a quarter of the way between them along the route. On the way the route goes round just under 2.50 ha, and loops smaller than 2.50 ha are left out (“Smallest loop” in Settings). If you did go all the way round, you can close it by hand.',
    );
    expect(words(longest)).toBe(61);
  });

  it('says a block across a street from old ground, its ends left apart, in 46 words', () => {
    // Once 68 words, and 91 with the note on a guessed type (now 60).
    const told = (run: Partial<Activity>) => {
      const activity = runOf(run);
      const loops = loopsFor(activity, METRIC, {
        endGapM: 230,
        unjoined: 'far',
        byHandM2: 60_000,
      });
      return explainRun(activity, loops, gain(activity, loops, 42_900), METRIC).detail;
    };
    expect(told({})).toBe(
      'One loop around 4.00 ha. It added 4.29 ha: gaps under 25 m wide, such as a street, are filled in. Start and finish, 230 m apart, were not joined: the limit is 200 m. If you went round more, you can close it by hand.',
    );
    expect(words(told({}))).toBe(46);
    expect(words(told({ sportGuessed: true }))).toBe(60);
  });
});

// =============================================================================================
// From here on nothing is hand-made: routes go through import, loop finding and territory
// building exactly as in the app, and the sentence is compared with what really happened.
// =============================================================================================

describe('checked against the real loop finder', () => {
  it('a square lap on fresh ground: one loop, all of it new', () => {
    const lap = imported('lap', rectXY(0, 0, 400, 300));
    const { loops, contribution, verdict } = replay([lap], METRIC);
    expect(loops.polygons).toHaveLength(1);
    expect(verdict.state).toBe('claimed');
    expect(verdict.detail).toBe('One loop around 0.12 km², all of it new ground.');
    expect(verdict.short).toBe('+0.12 km²');
    expectAbout(contribution?.gainedM2, 120_000, 'gain');
  });

  it('the same lap again a day later: only the sliver of difference is new', () => {
    const first = imported('first', rectXY(0, 0, 400, 300));
    const again = imported('again', rectXY(1, 1, 401, 301), { startTime: T0 + DAY });
    const { contribution, verdict } = replay([first, again], METRIC);
    expect(verdict.state).toBe('claimed');
    expect(verdict.detail).not.toMatch(/all of it new/);
    const [around, fresh] = areasIn(verdict.detail);
    expectAbout(around, 120_000, 'loop');
    expectAbout(fresh, contribution!.gainedM2, 'new ground');
    expect(fresh!).toBeLessThan(2000);
  });

  it('exactly the same lap again: nothing new', () => {
    const first = imported('first', rectXY(0, 0, 400, 300));
    const again = imported('again', rectXY(0, 0, 400, 300), { startTime: T0 + DAY });
    const { verdict } = replay([first, again], METRIC);
    expect(verdict.state).toBe('held');
    expect(verdict.detail).toBe('One loop around 0.12 km², all of it ground you already held.');
  });

  it('a block next to ground already held, across one street: the street comes with it', () => {
    const held = imported('held', rectXY(0, 0, 200, 200));
    // 15 m of street between the two blocks: narrower than the 25 m that gets closed up.
    const next = imported('next', rectXY(215, 0, 415, 200), { startTime: T0 + DAY });
    const { loops, contribution, verdict } = replay([held, next], METRIC);
    expect(verdict.state).toBe('claimed');
    expect(contribution!.gainedM2).toBeGreaterThan(loops.areaM2 + 2000);
    expect(verdict.detail).toMatch(
      /^One loop around 4\D00 ha\. It added 4\D2\d ha: gaps under 25 m wide, such as a street, are filled in\.$/,
    );
    const [around, total] = areasIn(verdict.detail);
    expectAbout(around, 40_000, 'loop');
    expectAbout(total, contribution!.gainedM2, 'everything gained');
    // 15 m x 200 m of street, give or take the rounding of corners.
    expect(contribution!.gainedM2 - loops.areaM2).toBeGreaterThan(2400);
    expect(contribution!.gainedM2 - loops.areaM2).toBeLessThan(3100);
  });

  it('an out-and-back along one street: no loop, and no pointless offer to close it', () => {
    const outAndBack = imported('oab', [pt(0, 0), pt(600, 0), pt(900, 80), pt(600, 4), pt(0, 3)]);
    const { loops, verdict } = replay([outAndBack], METRIC);
    expect(loops.polygons).toHaveLength(0);
    expect(verdict.state).toBe('none');
    expect(verdict.detail).toBe(
      'The route never goes all the way round anything wider than about 26 m, the least that counts (“Near misses” in Settings).',
    );
    expect(verdict.canForceClose).toBe(false);
  });

  it.each(BOTH)(
    'a run from A to B is offered closing by hand, and closing by hand works (%s)',
    (_u, settings) => {
      // Three sides of a 400 m square: finish 400 m from the start.
      const shape = [pt(0, 0), pt(0, 400), pt(400, 400), pt(400, 0)];
      const open = imported('open', shape);
      const { loops, verdict } = replay([open], settings);
      expect(loops.polygons).toHaveLength(0);
      expect(verdict.state).toBe('none');
      expect(verdict.canForceClose).toBe(true);
      const [gap, limit] = lengthsIn(verdict.detail);
      expectAbout(gap, 400, 'gap');
      expectAbout(limit, 200, 'limit');

      const closed = replay([imported('open', shape, { patch: { forceClose: true } })], settings);
      expect(closed.verdict.state).toBe('claimed');
      expect(closed.verdict.detail).toMatch(/joined with a straight line/);
      const joined = lengthsIn(closed.verdict.detail);
      expectAbout(joined[joined.length - 1], 400, 'joined distance');
    },
  );

  it('a lap that stops 60 m short of its start is closed for the runner, and told so', () => {
    const lap = imported('lap', [pt(0, 0), pt(400, 0), pt(400, 300), pt(0, 300), pt(0, 60)]);
    const { loops, verdict } = replay([lap], METRIC);
    expect(loops.bridge).not.toBeNull();
    expect(verdict.state).toBe('claimed');
    expect(verdict.detail).toMatch(
      /^One loop around 0\D12 km², all of it new ground\. The 60 m between finish and start was joined/,
    );
  });

  describe('a run that comes home past its start', () => {
    // Out and back along the home street, on past home to the corner, then round the home block
    // (250 x 95 m), stopping 45 m before the home street: every side of the block was run.
    const home = [
      pt(0, 0),
      pt(1000, 0),
      pt(1000, 5),
      pt(-100, 5),
      pt(-100, 95),
      pt(150, 95),
      pt(150, 45),
    ];

    it.each(BOTH)('claims the home block, and says which gap it closed (%s)', (units, settings) => {
      const { loops, verdict } = replay([imported('home', home)], settings);
      expect(loops.joins?.map((j) => j.end)).toEqual(['finish']);
      expect(loops.bridge).toBeNull();
      expect(verdict.state).toBe('claimed');
      expect(verdict.canForceClose).toBe(false);
      expectAbout(areasIn(verdict.detail)[0], 250 * 92.5, `${units} block`, HUNDREDTH_ACRE_M2);
      expect(verdict.detail).toMatch(
        / You stopped .* short of ground you had already covered; that gap was joined with a straight line \(drawn on the map\)\.$/,
      );
      const lengths = lengthsIn(verdict.detail);
      expect(lengths).toHaveLength(1);
      expectAbout(lengths[0], loops.joins![0]!.lengthM, `${units} join`);
      expect(lengths[0]!).toBeGreaterThan(35);
      expect(lengths[0]!).toBeLessThan(48);
    });

    it('does the same at the start for the route run the other way', () => {
      const { loops, verdict } = replay([imported('emoh', home.slice().reverse())], METRIC);
      expect(loops.joins?.map((j) => j.end)).toEqual(['start']);
      expect(verdict.state).toBe('claimed');
      expect(verdict.detail).toMatch(
        / The recording starts \d+ m from ground you covered later; that gap was joined/,
      );
    });

    it('a start up a side street is told why its ends were not joined, and can be closed by hand', () => {
      const tee = [pt(0, 100), pt(0, 0), pt(1000, 0), pt(1000, 6), pt(-100, 6)];
      const { loops, verdict } = replay([imported('tee', tee)], METRIC);
      expect(loops.polygons).toHaveLength(0);
      expect(loops.unjoined).toBe('passed');
      expect(verdict.state).toBe('none');
      expect(verdict.canForceClose).toBe(true);
      expect(verdict.detail).toMatch(
        /^Start and finish, 1[34]\d m apart, were not joined: that is more than a quarter of the way between them along the route\. If you did go all the way round, you can close it by hand\.$/,
      );

      const closed = replay([imported('tee', tee, { patch: { forceClose: true } })], METRIC);
      expect(closed.verdict.state).toBe('claimed');
      expect(closed.verdict.detail).toMatch(
        / You closed this one by hand: the 1[34]\d m between finish and start was joined with a straight line/,
      );
      expect(closed.verdict.canForceClose).toBe(false);
    });

    it('an out-and-back that overshoots its start is just an out-and-back', () => {
      const overshoot = [pt(0, 0), pt(900, 0), pt(900, 5), pt(-60, 5)];
      const { loops, verdict } = replay([imported('overshoot', overshoot)], METRIC);
      expect(loops.unjoined).toBe('passed');
      expect(verdict.state).toBe('none');
      expect(verdict.canForceClose).toBe(false);
      expect(verdict.detail).toMatch(NOTHING_ROUND);
      expect(verdict.detail).not.toMatch(ENDS_APART);
    });
  });

  describe('an end that already lies on ground the route covers at another time', () => {
    // Once the card said "You stopped 80 m short of ground you had already covered" of a finish
    // on a street already run, and a dashed line crossed the block from there. The loop finder
    // no longer joins such an end to anything: it stopped short of nothing. The card then has no
    // line to report, and none to offer, since a line home would run along the route.
    const ON_THE_ROUTE: [string, XY[]][] = [
      [
        'the finish, 160 m along the first side of a block just lapped',
        [pt(0, 0), pt(300, 0), pt(300, 80), pt(0, 80), pt(0, 0), pt(160, 0)],
      ],
      [
        'the start, on the home street the run comes back along before rounding the home block',
        [pt(0, 0), pt(840, 0), pt(840, 5), pt(-147, 5), pt(-147, 71), pt(134, 71), pt(134, 13)],
      ],
    ];

    it.each(ON_THE_ROUTE)('%s: no line, and no word about stopping short', (name, shape) => {
      for (const [, settings] of BOTH) {
        const { loops, verdict } = replay([imported(name, shape)], settings);
        expect(loops.polygons).toHaveLength(1);
        expect(loops.joins).toBeUndefined();
        expect(loops.bridge).toBeNull();
        expect(verdict.detail).toMatch(/^One loop around \S+ (ha|acres), all of it new ground\.$/);
        expect(verdict.canForceClose).toBe(false);
      }
    });

    it('an out-and-back on two pavements is not closed across the block it passes', () => {
      // Up a side street, along the main street, round a corner and back the same way on the
      // other pavement: the finish is 4 m from the way out. A line from there across to the
      // turning point once claimed 1.6 ha that nobody went round.
      const shape = [
        pt(0, -120),
        pt(0, 0),
        pt(300, 0),
        pt(300, 80),
        pt(100, 80),
        pt(300, 80),
        pt(300, 4),
        pt(100, 4),
      ];
      const { loops, verdict } = replay([imported('pavements', shape)], METRIC);
      expect(loops.polygons).toHaveLength(0);
      expect(loops.joins).toBeUndefined();
      expect(verdict.state).toBe('none');
      expect(verdict.detail).not.toMatch(/short of ground|joined with/);
      expect(verdict.detail).toMatch(/^Start and finish, 159 m apart, were not joined: /);
    });
  });

  it('a lap of a park on the way does not hide that the route itself nearly closed', () => {
    // Round a 200 x 150 m park first, then three sides of a 600 x 500 m block, stopping 260 m
    // from the start: beyond the 200 m at which the ends are joined.
    const shape = [
      pt(0, 0),
      pt(-200, 0),
      pt(-200, -150),
      pt(0, -150),
      pt(0, 0),
      pt(0, 500),
      pt(600, 500),
      pt(600, 0),
      pt(260, 0),
    ];
    const open = replay([imported('park', shape)], METRIC);
    expect(open.loops.polygons).toHaveLength(1);
    expect(open.loops.unjoined).toBe('far');
    expect(open.verdict.state).toBe('claimed');
    expect(open.verdict.canForceClose).toBe(true);
    expect(open.verdict.detail).toMatch(
      /^One loop around 3\D00 ha, all of it new ground\. Start and finish, 260 m apart, were not joined: the limit is 200 m\. If you went round more, you can close it by hand\.$/,
    );

    const closed = replay([imported('park', shape, { patch: { forceClose: true } })], METRIC);
    expect(closed.loops.areaM2).toBeGreaterThan(open.loops.areaM2 + 290_000);
    expect(closed.verdict.canForceClose).toBe(false);
    expect(closed.verdict.detail).toMatch(/You closed this one by hand: the 260 m between/);
  });

  it('a short horseshoe is told why its ends were not joined', () => {
    // 730 m that end 190 m from the start: inside the 200 m limit, but over a quarter of the
    // route.
    const horseshoe = imported('horseshoe', [pt(0, 0), pt(0, 270), pt(190, 270), pt(190, 0)]);
    const { loops, verdict } = replay([horseshoe], METRIC);
    expect(loops.polygons).toHaveLength(0);
    expect(verdict.detail).toBe(
      'Start and finish, 190 m apart, were not joined: that is more than a quarter of the whole route. If you did go all the way round, you can close it by hand.',
    );
    expect(verdict.canForceClose).toBe(true);
  });

  it('a run closed by hand that still encloses nothing is told so', () => {
    const outAndBack = imported('oab', [pt(0, 0), pt(600, 0), pt(900, 80), pt(600, 4), pt(0, 3)], {
      patch: { forceClose: true },
    });
    const { verdict } = replay([outAndBack], METRIC);
    expect(verdict.state).toBe('none');
    expect(verdict.detail).toMatch(/^Even with finish joined to start/);
    expect(verdict.canForceClose).toBe(false);
  });

  it('a run closed by hand that would enclose more left to itself is told how much', () => {
    // Round a 248 x 126 m block and on along the home street, the recording starting 57 m up
    // the side street. Left to itself the start is joined to the street: the whole block.
    // Closed by hand, the line from finish to start cuts a corner of it off.
    const home = [
      pt(183, 62),
      pt(183, 126),
      pt(-65, 126),
      pt(-65, 5),
      pt(495, 5),
      pt(495, 0),
      pt(0, 0),
    ];
    for (const shape of [home, home.slice().reverse()]) {
      const open = replay([imported('home', shape)], METRIC);
      const closed = replay([imported('home', shape, { patch: { forceClose: true } })], METRIC);
      expect(open.loops.joins).toHaveLength(1);
      expect(open.verdict.canForceClose).toBe(false);
      expect(open.verdict.detail).toMatch(/^One loop around 3\.10 ha, all of it new ground\./);
      const lost = open.loops.areaM2 - closed.loops.areaM2;
      expect(lost).toBeGreaterThan(4500);
      expect(lost).toBeLessThan(4900);
      expect(closed.loops.byHandM2! / -lost).toBeCloseTo(1, 1);
      expect(closed.verdict.canForceClose).toBe(false);
      expect(closed.verdict.detail).toBe(
        'One loop around 2.64 ha, all of it new ground. You closed this one by hand, but it would enclose about 4,600 m² more without that.',
      );
    }
  });

  it('a run closed by hand whose line is now drawn anyway is told the line is there', () => {
    // Three sides: 290 m up, 190 m across, 290 m down. With "Start and finish" at 100 m the ends
    // are too far apart and the run was closed by hand. Back at 200 m the same line is drawn
    // without being asked for: the loop is there through the line, not through the asking.
    const three = imported('three', [pt(0, 0), pt(0, 290), pt(190, 290), pt(190, 0)], {
      patch: { forceClose: true },
    });
    const low: Settings = { ...METRIC, loopParams: { ...METRIC.loopParams, finishSnapM: 100 } };
    const byHand = replay([three], low);
    expect(byHand.loops.byHandM2).toBeGreaterThan(50_000);
    expect(byHand.verdict.detail).toBe(
      'One loop around 5.51 ha, all of it new ground. You closed this one by hand: the 190 m between finish and start was joined with a straight line (drawn on the map).',
    );
    const anyway = replay([three], METRIC);
    expect(anyway.loops.byHandM2).toBe(0);
    expect(anyway.loops.areaM2).toBeCloseTo(byHand.loops.areaM2, 0);
    expect(anyway.verdict.detail).toBe(
      'One loop around 5.51 ha, all of it new ground. Finish and start are joined on the map; closing by hand is not needed.',
    );
    // And it is not: left to itself the run has the same loop, through the same line.
    const alone = replay([{ ...three, forceClose: false }], METRIC);
    expect(alone.loops.areaM2).toBeCloseTo(anyway.loops.areaM2, 0);
    expect(alone.verdict.detail).toBe(
      'One loop around 5.51 ha, all of it new ground. The 190 m between finish and start was joined with a straight line (drawn on the map).',
    );
  });

  describe('a run that came from Strava without its start or its finish', () => {
    const hiddenRun = (id: string, shape: XY[], hiddenEnds: 'start' | 'finish' | 'both') =>
      imported(id, shape, { patch: { trackDetail: 'summary', hiddenEnds } });

    it('a lap whose first and last 300 m are hidden is left open, and can be closed by hand', () => {
      // A 500 x 500 m lap from a corner; what Strava gives ends 424 m apart, round that corner.
      const lap = [pt(300, 0), pt(500, 0), pt(500, 500), pt(0, 500), pt(0, 300)];
      const open = replay([hiddenRun('lap', lap, 'both')], METRIC);
      expect(open.loops.polygons).toHaveLength(0);
      expect(open.verdict.canForceClose).toBe(true);
      expect(open.verdict.detail).toBe(
        'The route’s ends, 424 m apart, were not joined: the limit is 200 m. If you did go all the way round, you can close it by hand. Strava’s preview lacks the start and finish; your Strava export has both.',
      );
      const closed = replay([{ ...hiddenRun('lap', lap, 'both'), forceClose: true }], METRIC);
      expect(closed.verdict.detail).toBe(
        'One loop around 0.21 km², all of it new ground. You closed this one by hand: the 424 m between the route’s ends was joined with a straight line (drawn on the map). Strava’s preview lacks the start and finish; your Strava export has both.',
      );
    });

    it('a run that seems to stop 45 m short of its home street is not told that it stopped there', () => {
      // The home block of "a run that comes home past its start". Whole, its finish is joined to
      // the street it stops short of. Without its finish, nothing says the runner stopped there:
      // no line is drawn, and the card speaks of the ends of the route.
      const home = [
        pt(0, 0),
        pt(1000, 0),
        pt(1000, 5),
        pt(-100, 5),
        pt(-100, 95),
        pt(150, 95),
        pt(150, 45),
      ];
      expect(replay([imported('home', home)], METRIC).verdict.detail).toMatch(/ You stopped /);
      for (const [shape, hiddenEnds] of [
        [home, 'finish'],
        [home.slice().reverse(), 'start'],
      ] as const) {
        const { loops, verdict } = replay([hiddenRun('home', [...shape], hiddenEnds)], METRIC);
        expect(loops.polygons).toHaveLength(0);
        expect(loops.joins).toBeUndefined();
        expect(loops.unjoined).toBe('passed');
        expect(verdict.canForceClose).toBe(true);
        expect(verdict.detail).toBe(
          `The route’s ends, 157 m apart, were not joined. If you did go all the way round, you can close it by hand. Strava’s preview lacks the ${hiddenEnds}; your Strava export has it.`,
        );
        // Closed by hand, the route also gets the line to the street that the whole run got, and
        // the card tells of both lines that are now on the map.
        const closed = replay(
          [{ ...hiddenRun('home', [...shape], hiddenEnds), forceClose: true }],
          METRIC,
        );
        expect(closed.loops.bridge).not.toBeNull();
        expect(closed.loops.joins).toHaveLength(1);
        // (To the nearer side of the street, which the route ran up and down 5 m apart.)
        expect(closed.loops.joins![0]!.lengthM).toBeCloseTo(40, 0);
        expect(closed.verdict.detail).toBe(
          `One loop around 2.34 ha, all of it new ground. You closed this one by hand: the 157 m between the route’s ends was joined with a straight line, and so was a 40 m gap to ground the route covers at another time (both drawn on the map). Strava’s preview lacks the ${hiddenEnds}; your Strava export has it.`,
        );
      }
    });

    it('a lap without its last 120 m is closed between the ends of the route', () => {
      const lap = [pt(0, 0), pt(400, 0), pt(400, 300), pt(0, 300), pt(0, 120)];
      const { loops, verdict } = replay([hiddenRun('lap', lap, 'finish')], METRIC);
      expect(loops.bridge).not.toBeNull();
      expect(verdict.detail).toBe(
        'One loop around 0.12 km², all of it new ground. The 120 m between the route’s ends was joined with a straight line (drawn on the map). Strava’s preview lacks the finish; your Strava export has it.',
      );
    });

    it('a lap without its last 120 m is left open when the run itself ended far from its start', () => {
      // The same line as above. This time Strava reports that the run began and stopped 600 m
      // apart: the 120 m between the ends of the line is not where the runner closed anything.
      const lap = [pt(0, 0), pt(400, 0), pt(400, 300), pt(0, 300), pt(0, 120)];
      const run = imported('lap', lap, {
        patch: {
          trackDetail: 'summary',
          hiddenEnds: 'finish',
          hiddenPart: { endsApartM: 600, wandersM: 0 },
        },
      });
      const open = replay([run], METRIC);
      expect(open.loops.unjoined).toBe('hidden');
      expect(open.loops.polygons).toHaveLength(0);
      expect(open.verdict.canForceClose).toBe(true);
      expect(open.verdict.detail).toBe(
        'The route’s ends, 120 m apart, were not joined: what Strava left out may lead elsewhere. If you did go all the way round, you can close it by hand. Strava’s preview lacks the finish; your Strava export has it.',
      );
      // The user knows better: pressed, the run has the loop the whole line would have had.
      const closed = replay([{ ...run, forceClose: true }], METRIC);
      expect(closed.verdict.detail).toBe(
        'One loop around 0.12 km², all of it new ground. You closed this one by hand: the 120 m between the route’s ends was joined with a straight line (drawn on the map). Strava’s preview lacks the finish; your Strava export has it.',
      );
    });

    it('a park lap far from home that seems to stop short of its street gets no line without its finish', () => {
      // Whole, the finish is joined to the street it stops 60 m short of, a kilometre from the
      // start. Without its finish nothing says the runner stopped there.
      const lap = [pt(0, 0), pt(900, 0), pt(900, 200), pt(1150, 200), pt(1150, 0), pt(960, 0)];
      const whole = replay([imported('park', lap)], METRIC);
      expect(whole.loops.joins).toHaveLength(1);
      const cut = replay(
        [imported('park', lap, { patch: { trackDetail: 'summary', hiddenEnds: 'finish' } })],
        METRIC,
      );
      expect(cut.loops.joins).toBeUndefined();
      expect(cut.loops.polygons).toHaveLength(0);
      expect(cut.verdict.detail).not.toMatch(/You stopped/);
    });

    it('a way from A to B without its finish is told where the whole route is, with no offer', () => {
      const { verdict } = replay(
        [hiddenRun('ab', [pt(0, 0), pt(3000, 0), pt(3000, 900)], 'finish')],
        METRIC,
      );
      expect(verdict.canForceClose).toBe(false);
      expect(verdict.detail).toBe(
        'The route’s ends are 3.13 km apart, too far to be joined for you. Strava’s preview lacks the finish; your Strava export has it.',
      );
    });
  });

  describe('the offer to close a run by hand', () => {
    // What the card says and offers as the run was imported, and what becomes of the run when
    // the button is pressed.
    const pressed = (id: string, shape: XY[], settings: Settings = METRIC) => {
      const open = replay([imported(id, shape)], settings);
      const closed = replay([imported(id, shape, { patch: { forceClose: true } })], settings);
      return { open, closed, addedM2: closed.loops.areaM2 - open.loops.areaM2 };
    };

    // Runs with a loop whose ends are apart on a street they had already been along: the line
    // from finish to start lies on the route.
    const NOTHING_TO_ADD: [string, XY[]][] = [
      [
        'a lollipop with the watch stopped 260 m before home',
        [
          pt(0, 0),
          pt(700, 0),
          pt(700, 90),
          pt(980, 90),
          pt(980, -90),
          pt(700, -90),
          pt(700, 0),
          pt(260, 0),
        ],
      ],
      [
        'a lap of a block and 230 m more along its first side',
        [pt(0, 0), pt(400, 0), pt(400, 250), pt(0, 250), pt(0, 0), pt(230, 0)],
      ],
      [
        'an out-and-back round a park, stopped 240 m past the start',
        [
          pt(0, 0),
          pt(900, 0),
          pt(900, 150),
          pt(1100, 150),
          pt(1100, 0),
          pt(900, 0),
          pt(900, 4),
          pt(-240, 4),
        ],
      ],
    ];

    it.each(NOTHING_TO_ADD)('is not made for %s: the line would add nothing', (name, shape) => {
      const { open, closed, addedM2 } = pressed(name, shape);
      expect(open.verdict.state).toBe('claimed');
      expect(open.loops.unjoined).toBeDefined();
      expect(Math.abs(addedM2)).toBeLessThan(5);
      expect(open.verdict.canForceClose).toBe(false);
      expect(open.verdict.detail).toMatch(/^One loop around \S+ ha, all of it new ground\.$/);
      // Closed by hand all the same, the card says what came of it.
      expect(closed.verdict.detail).toBe(
        `${open.verdict.detail} You closed this one by hand, but that added no ground to speak of.`,
      );
      expect(closed.verdict.canForceClose).toBe(false);
    });

    it('is not made for a run from A to B, however it bends', () => {
      // 18 km along a river bend; 3 km east, then 4 km north; a dead-straight 5 km.
      const bow: XY[] = [];
      for (let i = 0; i <= 40; i++) {
        bow.push(pt((18_000 * i) / 40, 2500 * Math.sin((Math.PI * i) / 40)));
      }
      const corner = [pt(0, 0), pt(3000, 0), pt(3000, 4000)];
      const straight = [pt(0, 0), pt(5000, 0)];
      for (const [, settings] of BOTH) {
        for (const shape of [bow, corner, straight]) {
          const { open, addedM2 } = pressed('ab', shape, settings);
          expect(open.loops.polygons).toHaveLength(0);
          expect(open.loops.unjoined).toBe('far');
          expect(open.verdict.state).toBe('none');
          expect(open.verdict.canForceClose).toBe(false);
          expect(open.verdict.detail).not.toMatch(/by hand|all the way round,/);
          // Not for want of ground the line would take in: the bend holds square kilometres.
          if (shape !== straight) expect(addedM2).toBeGreaterThan(5_000_000);
        }
      }
    });

    it('is made for three sides of a block, with or without a small loop on the way', () => {
      // 250 m up, 300 m across, 250 m down: the ends are 300 m apart, beyond the 200 m at which
      // they are joined. The second run laps a 60 x 60 m playground before setting off.
      const horseshoe = [pt(0, 0), pt(0, 250), pt(300, 250), pt(300, 0)];
      const playground = [pt(0, 0), pt(-60, 0), pt(-60, -60), pt(0, -60)];
      const plain = pressed('plain', horseshoe);
      const withLoop = pressed('playground', [...playground, ...horseshoe]);
      expect(plain.open.loops.polygons).toHaveLength(0);
      expect(withLoop.open.loops.polygons).toHaveLength(1);
      for (const { open, closed, addedM2 } of [plain, withLoop]) {
        expect(open.loops.unjoined).toBe('far');
        expect(open.verdict.canForceClose).toBe(true);
        expect(open.verdict.detail).toMatch(/you can close it by hand\.$/);
        expectAbout(lengthsIn(open.verdict.detail)[0], 300, 'gap');
        expect(addedM2).toBeGreaterThan(70_000);
        expect(closed.verdict.detail).toMatch(/ You closed this one by hand: the 300 m between /);
      }
    });

    it('is made for a lap stopped a little short with both settings turned down', () => {
      // A lap of a 200 x 120 m block, stopped on its last side. With "Near misses" and "Start
      // and finish" both low, neither closes it: the block is not claimed, the card says which
      // setting left the ends apart, and by hand the block is claimed.
      const lap = (shortM: number) => [
        pt(0, 0),
        pt(200, 0),
        pt(200, 120),
        pt(0, 120),
        pt(0, shortM),
      ];
      const off = 'that is switched off (“Start and finish” in Settings)';
      const cases: [gapM: number, finishSnapM: number, shortM: number, said: string][] = [
        // Further apart than "Near misses".
        [5, 0, 7, `7 m apart, were not joined: ${off}`],
        [10, 0, 12, `12 m apart, were not joined: ${off}`],
        [20, 0, 21, `21 m apart, were not joined: ${off}`],
        [15, 10, 16, '16 m apart, were not joined: the limit is 10 m'],
        [5, 10, 12, '12 m apart, were not joined: the limit is 10 m'],
        [5, 10, 10.5, 'just over 10 m apart, were not joined: the limit is 10 m'],
        // Just within "Near misses", where the two ends do not quite touch by themselves.
        [5, 0, 5, `5 m apart, were not joined: ${off}`],
        [15, 0, 15, `15 m apart, were not joined: ${off}`],
        [15, 10, 15, '15 m apart, were not joined: the limit is 10 m'],
        [25, 0, 25, `25 m apart, were not joined: ${off}`],
        [25, 20, 25, '25 m apart, were not joined: the limit is 20 m'],
        [40, 0, 40, `40 m apart, were not joined: ${off}`],
        [40, 30, 40, '40 m apart, were not joined: the limit is 30 m'],
      ];
      for (const [gapM, finishSnapM, shortM, said] of cases) {
        const name = `near misses ${gapM} m, start and finish ${finishSnapM} m, ${shortM} m short`;
        const settings: Settings = {
          ...METRIC,
          loopParams: { gapM, finishSnapM, minAreaM2: 1000 },
        };
        const { open, closed, addedM2 } = pressed('lap', lap(shortM), settings);
        expect(open.loops.polygons, name).toHaveLength(0);
        expect(open.loops.unjoined, name).toBe('far');
        expect(open.verdict.detail, name).toBe(
          `Start and finish, ${said}. If you did go all the way round, you can close it by hand.`,
        );
        expect(open.verdict.canForceClose, name).toBe(true);
        expect(open.loops.byHandM2, name).toBeGreaterThan(23_900);
        expect(addedM2, name).toBeGreaterThan(23_800);
        expect(closed.verdict.detail, name).toMatch(
          /^One loop around 2\.(39|40) ha, all of it new ground\. You closed this one by hand: the \d+ m between finish and start was joined with a straight line \(drawn on the map\)\.$/,
        );
      }
      // Well within "Near misses" the ends touch as they are: the block is claimed, and there
      // is nothing to say or to offer.
      for (const [gapM, shortM] of [
        [25, 20],
        [15, 12],
        [40, 36],
      ] as const) {
        const settings: Settings = {
          ...METRIC,
          loopParams: { gapM, finishSnapM: 0, minAreaM2: 1000 },
        };
        const { open } = pressed('lap', lap(shortM), settings);
        expect(open.verdict.detail).toMatch(/^One loop around 2\.\d\d ha, all of it new ground\.$/);
        expect(open.verdict.canForceClose).toBe(false);
      }
    });

    it('is made for a lap that stops short of the street it set out on, far from the start', () => {
      // Out along a street, round a 250 x 200 m park at the end of it, and stopped before the
      // street is reached again. The line from finish to start runs back along the street: the
      // piece that is missing is what was left to the street, not the whole line, and the park is
      // far more than the square on that piece (and far less than the square on the line).
      const park = (street: number, short: number, back = 0) => [
        pt(0, 0),
        pt(street, 0),
        pt(street, 200),
        pt(street + 250, 200),
        pt(street + 250, back),
        pt(street + short, back),
      ];
      const off: Settings = { ...METRIC, loopParams: { ...METRIC.loopParams, finishSnapM: 0 } };
      const low: Settings = { ...METRIC, loopParams: { ...METRIC.loopParams, finishSnapM: 100 } };
      const cases: [string, XY[], Settings][] = [
        // Too far from the street to be joined to it: that is half of 200 m at most.
        ['140 m short, 400 m of street', park(400, 140), METRIC],
        ['140 m short, 900 m of street', park(900, 140), METRIC],
        ['140 m short, back on the other pavement', park(400, 140, 8), METRIC],
        // Near enough at the usual setting, where the loop finder joins it; not at these.
        ['30 m short, joining switched off', park(400, 30), off],
        ['60 m short, finish setting 100 m', park(400, 60), low],
      ];
      for (const [name, shape, settings] of cases) {
        const { open, closed, addedM2 } = pressed('park', shape, settings);
        expect(open.loops.polygons, name).toHaveLength(0);
        expect(open.loops.unjoined, name).toBe('far');
        expect(open.loops.joins, name).toBeUndefined();
        expect(addedM2, name).toBeGreaterThan(47_000);
        expect(addedM2, name).toBeLessThan(0.3 * open.loops.endGapM ** 2);
        expect(open.verdict.canForceClose, name).toBe(true);
        expect(open.verdict.detail, name).toMatch(
          /^Start and finish[, ].* If you did go all the way round, you can close it by hand\.$/,
        );
        expect(closed.verdict.detail, name).toMatch(
          /^One loop around \S+ ha, all of it new ground\./,
        );
      }
      // The same lap at the usual setting, 30 m short: joined to the street, nothing to offer.
      const joined = pressed('park', park(400, 30)).open;
      expect(joined.loops.joins).toHaveLength(1);
      expect(joined.verdict.canForceClose).toBe(false);
    });

    it('is made for that lap however long the street is', () => {
      // The line from finish to start lies on the street for all of its length but the piece
      // that is missing. Nothing is taken off what the line adds for each metre of street: at
      // 12.5 m² a metre that was the whole park after 4 km.
      const park = (street: number, short: number, wide = 250, deep = 200) => [
        pt(0, 0),
        pt(street, 0),
        pt(street, deep),
        pt(street + wide, deep),
        pt(street + wide, 0),
        pt(street + short, 0),
      ];
      const off: Settings = { ...METRIC, loopParams: { ...METRIC.loopParams, finishSnapM: 0 } };
      const cases: [string, XY[], Settings, number][] = [
        ['140 m short, 1.5 km of street', park(1500, 140), METRIC, 47_000],
        ['140 m short, 4 km of street', park(4000, 140), METRIC, 47_000],
        ['140 m short, 6 km of street', park(6000, 140), METRIC, 47_000],
        // Within half the finish setting, but the 160 m run towards the street are less than
        // twice the 90 m missing: the loop finder leaves that to the runner.
        ['90 m short, 4 km of street', park(4000, 90), METRIC, 47_000],
        ['90 m short of a 200 x 100 m park, 4 km', park(4000, 90, 200, 100), METRIC, 18_000],
        ['60 m short of a 120 x 90 m park, 2.5 km', park(2500, 60, 120, 90), METRIC, 9_500],
        ['30 m short, joining switched off, 4 km', park(4000, 30), off, 47_000],
      ];
      for (const [name, shape, settings, least] of cases) {
        for (const route of [shape, shape.slice().reverse()]) {
          const { open, closed, addedM2 } = pressed('park', route, settings);
          expect(open.loops.polygons, name).toHaveLength(0);
          expect(open.loops.unjoined, name).toBe('far');
          expect(open.loops.joins, name).toBeUndefined();
          expect(addedM2, name).toBeGreaterThan(least);
          expect(open.verdict.canForceClose, name).toBe(true);
          expect(open.verdict.detail, name).toMatch(
            /^Start and finish[, ].* If you did go all the way round, you can close it by hand\.$/,
          );
          expect(closed.verdict.detail, name).toMatch(
            /^One loop around \S+ ha, all of it new ground\./,
          );
        }
      }
      expect(pressed('park', park(4000, 140)).open.verdict.detail).toBe(
        'Start and finish are 4.14 km apart, too far to be joined for you. If you did go all the way round, you can close it by hand.',
      );
    });

    it('is not made for a road with a shallow bulge in it, however long the road', () => {
      // A road from A to B that goes round three sides of a block on the way. Where the block
      // is less than two fifths as deep as it is long, the line along the road adds a strip.
      const detour = (before: number, deep: number, long: number, after: number) => [
        pt(0, 0),
        pt(before, 0),
        pt(before, deep),
        pt(before + long, deep),
        pt(before + long, 0),
        pt(before + long + after, 0),
      ];
      for (const [deep, long] of [
        [40, 200],
        [60, 200],
        [60, 300],
        [100, 300],
      ] as const) {
        for (const [before, after] of [
          [60, 60],
          [1000, 1000],
          [300, 4000],
        ] as const) {
          const { open, addedM2 } = pressed('road', detour(before, deep, long, after));
          const name = `${deep} x ${long} m after ${before} m`;
          expect(open.loops.unjoined, name).toBe('far');
          expect(addedM2, name).toBeGreaterThan(5000);
          expect(open.verdict.canForceClose, name).toBe(false);
          expect(open.verdict.detail, name).not.toMatch(/by hand/);
        }
      }
      // Three sides of a block half as deep as it is long are a loop with a piece missing,
      // with a road leading up to them as without one.
      for (const [before, after] of [
        [0, 0],
        [60, 60],
        [1000, 1000],
      ] as const) {
        const { open } = pressed('road', detour(before, 150, 300, after));
        expect(open.verdict.canForceClose, `${before}`).toBe(true);
      }
    });

    it('is made on top of a join, where the line between the ends would close more', () => {
      // Three sides of a 400 x 300 m block, on along the street, round a 250 x 200 m park at the
      // end of it, stopped 30 m before the street is reached again: 930 m from the start. The
      // park is joined. The line from finish to start would close the block as well.
      const run = (deep: number): XY[] => [
        pt(0, 0),
        pt(0, deep),
        pt(400, deep),
        pt(400, 0),
        pt(900, 0),
        pt(900, 200),
        pt(1150, 200),
        pt(1150, 0),
        pt(930, 0),
      ];
      const { open, closed, addedM2 } = pressed('two', run(300));
      expect(open.loops.unjoined).toBe('far');
      expect(open.loops.joins?.map((j) => j.end)).toEqual(['finish']);
      expect(open.loops.areaM2 / 50_000).toBeCloseTo(1, 1);
      expect(open.loops.byHandM2! / 120_000).toBeCloseTo(1, 1);
      expect(addedM2 / 120_000).toBeCloseTo(1, 1);
      expect(open.verdict.canForceClose).toBe(true);
      expect(open.verdict.detail).toBe(
        'One loop around 5.01 ha, all of it new ground. You stopped 30 m short of ground you had already covered; that gap was joined with a straight line (drawn on the map). If you went round more, you can close it by hand.',
      );
      expect(closed.verdict.detail).toMatch(
        /^2 loops around 0\.17 km², all of it new ground\. You closed this one by hand: the 930 m between finish and start was joined with a straight line \(drawn on the map\)\.$/,
      );
      // The other way round the join is at the start.
      const back = pressed('two', run(300).reverse()).open;
      expect(back.loops.joins?.map((j) => j.end)).toEqual(['start']);
      expect(back.verdict.canForceClose).toBe(true);
      expect(back.verdict.detail).toMatch(
        /^One loop around 5\.01 ha, all of it new ground\. The recording starts 30 m from ground you covered later; that gap was joined with a straight line \(drawn on the map\)\. If you went round more, you can close it by hand\.$/,
      );
      // Round a block 60 m deep the same line would add a strip, a seventh as deep as the 400 m
      // that are missing: no loop with a piece missing, and no button.
      const strip = pressed('two', run(60));
      expect(strip.open.loops.joins).toHaveLength(1);
      expect(strip.addedM2).toBeGreaterThan(15_000);
      expect(strip.open.verdict.canForceClose).toBe(false);
      expect(strip.open.verdict.detail).not.toMatch(/by hand/);
    });

    it('is made for three sides of a block up to twice as long as it is deep', () => {
      // The long side is the one left out, so the line is as long as it can be for the ground.
      // The third side may stop a little short as well (429 x 203 m, 28 m short).
      for (const shape of [
        [pt(0, 0), pt(0, 150), pt(300, 150), pt(300, 0)],
        [pt(0, 0), pt(0, 203), pt(429, 203), pt(429, 28)],
        [pt(0, 0), pt(0, 250), pt(600, 250), pt(600, 0)],
      ]) {
        const { open, addedM2 } = pressed('three', shape);
        expect(open.loops.unjoined).toBe('far');
        expect(addedM2).toBeLessThan(0.51 * open.loops.endGapM ** 2);
        expect(open.verdict.canForceClose).toBe(true);
      }
      // Not for a block three and a half times as long as deep, nor for half a circle: that is
      // half way round. A little more of the circle, and it is offered.
      const arc = (turn: number) => {
        const shape: XY[] = [];
        for (let i = 0; i <= 100; i++) {
          const a = (2 * Math.PI * turn * i) / 100;
          shape.push(pt(300 * Math.cos(a), 300 * Math.sin(a)));
        }
        return shape;
      };
      const strip = [pt(0, 0), pt(0, 80), pt(274, 80), pt(274, 0)];
      for (const shape of [strip, arc(0.45), arc(0.5)]) {
        const { open, addedM2 } = pressed('half', shape);
        expect(open.loops.unjoined).toBe('far');
        expect(addedM2).toBeGreaterThan(20_000);
        expect(open.verdict.canForceClose).toBe(false);
        expect(open.verdict.detail).toMatch(
          /^Start and finish, \d+ m apart, were not joined: the limit is 200 m\.$/,
        );
      }
      expect(pressed('more', arc(0.55)).open.verdict.canForceClose).toBe(true);
    });

    it('is not made for half a circle however small: leaving the line is not running along it', () => {
      // Every route is beside the line from finish to start for a few metres at each end. Counted
      // as "along the route", those metres made the missing piece of a small half circle shorter
      // than the line, and the button was offered at a low "Start and finish".
      const arc = (radiusM: number, turn: number) => {
        const shape: XY[] = [];
        const steps = Math.round((2 * Math.PI * radiusM * turn) / 10);
        for (let i = 0; i <= steps; i++) {
          const a = (2 * Math.PI * turn * i) / steps;
          shape.push(pt(radiusM * Math.cos(a), radiusM * Math.sin(a)));
        }
        return shape;
      };
      for (const [radiusM, finishSnapM] of [
        [60, 100],
        [60, 0],
        [120, 200],
        [120, 0],
        [500, 200],
      ] as const) {
        const name = `radius ${radiusM} m, start and finish ${finishSnapM} m`;
        const settings: Settings = { ...METRIC, loopParams: { ...METRIC.loopParams, finishSnapM } };
        const { open, addedM2 } = pressed('half', arc(radiusM, 0.5), settings);
        expect(open.loops.unjoined, name).toBe('far');
        expect(addedM2, name).toBeGreaterThan(0.37 * open.loops.endGapM ** 2);
        expect(addedM2, name).toBeLessThan(0.4 * open.loops.endGapM ** 2);
        expect(open.verdict.canForceClose, name).toBe(false);
      }
      // Two streets at a right angle, where the line leaves both at 45 degrees: no button either.
      for (const legM of [150, 400]) {
        const { open } = pressed('corner', [pt(0, 0), pt(legM, 0), pt(legM, legM)]);
        expect(open.loops.unjoined).toBe('far');
        expect(open.verdict.canForceClose).toBe(false);
      }
    });

    it('is not made for a way from A to B that the line would run back along', () => {
      // 3 km along a road with a lap of a park on the way, ending a little to one side of the
      // road; a kilometre along a road and 60 m up a side street; a start up a side street, out
      // and back along the road and 31 m past the corner. The line home runs along the road for
      // most of its length and encloses a sliver beside it, which is no loop.
      const shapes: XY[][] = [
        [
          pt(0, 0),
          pt(3000, 0),
          pt(3000, 250),
          pt(3280, 250),
          pt(3280, 0),
          pt(3000, 0),
          pt(3000, -3),
          pt(3400, -3),
          pt(3650, -40),
        ],
        [pt(0, 0), pt(1000, 0), pt(1000, 60)],
        [pt(0, 215), pt(0, 0), pt(926, 0), pt(926, 6), pt(-31, 6)],
        // The same road and park, ending 15 m to one side: the line home passes the park 13 m
        // off and would move its edge out that far, 3,000 m² and more beside a piece of some
        // 60 m that is not along the route. That strip is the park's, not a loop with a piece
        // missing.
        [
          pt(0, 0),
          pt(2983, 0),
          pt(2983, 246),
          pt(3263, 246),
          pt(3263, 0),
          pt(2983, 0),
          pt(2983, -3),
          pt(3368, -3),
          pt(3613, -15.5),
        ],
      ];
      for (const shape of shapes) {
        const { open, addedM2 } = pressed('ab', shape);
        expect(open.loops.unjoined).toBe('far');
        expect(addedM2).toBeGreaterThan(1000);
        expect(open.verdict.canForceClose).toBe(false);
        expect(open.verdict.detail).not.toMatch(/by hand/);
      }
    });

    it('does not depend on the distance the source reported', () => {
      // A park lap, then three sides of a 330 x 400 m block: 1,830 m of route.
      const shape = [
        pt(0, 0),
        pt(-200, 0),
        pt(-200, -150),
        pt(0, -150),
        pt(0, 0),
        pt(0, 400),
        pt(330, 400),
        pt(330, 0),
      ];
      const told = [undefined, 1700, 1300].map((reportedDistanceM) => {
        const run = imported('park', shape, reportedDistanceM ? { reportedDistanceM } : {});
        return replay([run], METRIC).verdict;
      });
      for (const verdict of told) {
        expect(verdict.canForceClose).toBe(true);
        expect(verdict.detail).toBe(told[0]!.detail);
      }
    });
  });

  // ------------------------------------------------------------------ where the sentence is false

  describe('files that do not say what kind of activity they hold', () => {
    const everything: Settings = { ...METRIC, countedSports: [...ALL_SPORTS] };
    const lap = rectXY(0, 0, 400, 300);

    it('a lap at jogging pace counts as a run, and says that this is a guess from the pace', () => {
      const jog = imported('jog', lap, { sport: null, secondsPerSample: 2 });
      expect(jog.sport).toBe('run');
      const { verdict } = replay([jog], METRIC);
      expect(verdict.state).toBe('claimed');
      expect(verdict.detail).toMatch(/^One loop around 0\.12 km², all of it new ground\. /);
      expect(verdict.detail).toMatch(/"Run" is a guess from the pace/);
    });

    it('the same lap at cycling speed is not taken for a run', () => {
      // 5 m every half second is 36 km/h.
      const fast = imported('fast', lap, { sport: null, secondsPerSample: 0.5 });
      expect(fast.sport).toBe('ride');
      const off = replay([fast], METRIC).verdict;
      expect(off.state).toBe('off');
      expect(off.detail).toMatch(/^Rides do not claim territory/);
      expect(off.detail).toMatch(/guessed from the pace/);
      // With rides switched on it claims ground, and still owns up to the guess.
      const on = replay([fast], everything).verdict;
      expect(on.state).toBe('claimed');
      expect(on.detail).toMatch(/"Ride" is a guess from the pace/);
    });

    it('a lap with no times at all is called a guess, with no pace to blame', () => {
      const drawn = imported('drawn', lap, { sport: null, secondsPerSample: null });
      const { verdict } = replay([drawn], METRIC);
      expect(verdict.state).toBe('claimed');
      expect(verdict.detail).toMatch(/"Run" is a guess,/);
      expect(verdict.detail).not.toMatch(/pace/);
    });

    it('a file that does say is taken at its word', () => {
      // 5 m every 0.75 s is 24 km/h: a ride, going by the pace alone.
      expect(imported('quick', lap, { sport: null, secondsPerSample: 0.75 }).sport).toBe('ride');
      const stated = imported('stated', lap, { sport: 'run', secondsPerSample: 0.75 });
      expect(stated.sport).toBe('run');
      const { verdict } = replay([stated], METRIC);
      expect(verdict.state).toBe('claimed');
      expect(verdict.detail).toBe('One loop around 0.12 km², all of it new ground.');
    });

    it('a "run" that only ever moved at the speed of traffic is filed as a ride, and says so', () => {
      // 5 m every half second is 36 km/h, all the way round.
      const stated = imported('driven', lap, { sport: 'run', secondsPerSample: 0.5 });
      expect(stated.sport).toBe('ride');
      const off = replay([stated], METRIC).verdict;
      expect(off.state).toBe('off');
      expect(off.detail).toMatch(/^Rides do not claim territory/);
      expect(off.detail).toMatch(/guessed from the pace; correct it below if it is wrong/);
      // With rides switched on it claims ground, and the note does not pretend the file was
      // silent: it said "run".
      const on = replay([stated], { ...METRIC, countedSports: ['ride'] }).verdict;
      expect(on.state).toBe('claimed');
      expect(on.detail).toMatch(
        / The type "Ride" is a guess from the pace, which you can correct below\.$/,
      );
      expect(on.detail).not.toMatch(/does not say/);
    });
  });

  describe('a loop that overlaps old ground and also joins up a street', () => {
    // Three blocks in a row, west to east. A and C were run on earlier days. Today's block B lies
    // between them: its west side was run on the far pavement, 10 m inside A (so a 10 m x 200 m
    // strip of B, about 2,000 m², was already held), and its east side faces C across a 15 m
    // street (which gets closed up: about 2,900 m² that is not inside B at all).
    const a = imported('a', rectXY(0, 0, 200, 200));
    const c = imported('c', rectXY(300, 0, 500, 200), { startTime: T0 + DAY });
    const b = imported('b', rectXY(190, 0, 285, 200), { startTime: T0 + 2 * DAY });

    it('really did have part of the loop held already (checked without the street)', () => {
      const alone = replay([a, b], METRIC);
      expect(alone.loops.areaM2).toBeGreaterThan(18_500);
      expect(alone.loops.areaM2).toBeLessThan(19_500);
      const alreadyHeld = alone.loops.areaM2 - alone.contribution!.gainedM2;
      expect(alreadyHeld).toBeGreaterThan(1500);
      expect(alreadyHeld).toBeLessThan(2500);
      // On its own that case is described truthfully.
      expect(alone.verdict.detail).not.toMatch(/all of it new/);
      // With the street joined up as well, the total gain comes out larger than the loop.
      const both = replay([a, c, b], METRIC);
      expect(both.contribution!.gainedM2).toBeGreaterThan(both.loops.areaM2 + 300);
    });

    // Once a bug, since fixed (src/app/explain.ts, the `extra > ...` branch of a claimed run):
    // whenever the gain is larger than the loop, the sentence asserts "all of it new ground, plus
    // <gain - loop> of street". But gain = (new part of the loop) + (street closed up), so a loop
    // that was partly held and also joined a street gets a sentence that is wrong twice: here "One
    // loop around 1.90 ha, all of it new ground, plus 895 m² of street ..." when about 2,000 m² of
    // the loop was already held and the street was about 2,900 m². The two numbers the function is
    // given (loop area, total gain) cannot tell these cases apart.
    it('does not call the whole loop new ground', () => {
      const { verdict } = replay([a, c, b], METRIC);
      expect(verdict.detail).not.toMatch(/all of it new ground/);
    });
  });

  describe('a lap around ground smaller than the "smallest loop" setting', () => {
    const strict: Settings = {
      ...METRIC,
      loopParams: { ...METRIC.loopParams, minAreaM2: 100_000 },
    };
    const anySize: Settings = { ...METRIC, loopParams: { ...METRIC.loopParams, minAreaM2: 0 } };
    // A 300 m square (9 ha) with the smallest loop set to 10 ha, and three laps of a 30 m square
    // (900 m²) under the default 1,000 m².
    const block = imported('block', rectXY(0, 0, 300, 300));
    const laps = [
      ...rectXY(0, 0, 30, 30),
      ...rectXY(0, 0, 30, 30).slice(1),
      ...rectXY(0, 0, 30, 30).slice(1),
    ];
    const playground = imported('playground', laps);

    it('really is a closed loop that only the size rule throws out', () => {
      expect(replay([block], METRIC).verdict.state).toBe('claimed');
      expect(replay([block], strict).loops.polygons).toHaveLength(0);
      expect(replay([block], strict).loops.endGapM).toBeLessThan(1);
      expect(replay([playground], anySize).verdict.state).toBe('claimed');
      expect(replay([playground], METRIC).loops.polygons).toHaveLength(0);
    });

    // Once a bug, since fixed (src/app/explain.ts, the final `else` of the no-loop branch): every
    // run without loops that is not explained by its finish gap was told "The route never goes all
    // the way round anything: out and back along the same streets encloses no ground." That is
    // false for a route that does go all the way round something which the "Smallest loop" setting
    // then discards, and it hides the one thing the user could change.
    it('is not told that the route never went round anything', () => {
      for (const { verdict } of [replay([block], strict), replay([playground], METRIC)]) {
        expect(verdict.state).toBe('none');
        expect(verdict.detail).not.toMatch(/never goes all the way round|out and back/);
        expect(verdict.detail).toMatch(
          /^The route goes round .* \(“Smallest loop” in Settings\)\.$/,
        );
      }
    });
  });

  describe('a lap stopped short after a warm-up along one of its sides', () => {
    // 250 m out and back to warm up, then round a 250 x 150 m block, stopping 180 m before the
    // start. From finish to start along the route is the three sides just run, 550 m and more:
    // the line was refused as too long for that way, not because it would cut a corner.
    const shape = [
      pt(0, 0),
      pt(-250, 0),
      pt(0, 0),
      pt(0, 150),
      pt(250, 150),
      pt(250, 0),
      pt(180, 0),
    ];

    it('is told the rule that kept its ends apart, not that a line would cut a corner', () => {
      for (const [units, settings] of BOTH) {
        const { loops, verdict } = replay([imported('warm', shape)], settings);
        expect(loops.polygons).toHaveLength(0);
        expect(loops.unjoined).toBe('passed');
        expect(loops.wayRoundM).toBeGreaterThan(3 * loops.endGapM);
        expect(verdict.detail).toBe(
          `Start and finish, ${units === 'metric' ? '180 m' : '591 ft'} apart, were not joined: that is more than a quarter of the way between them along the route. If you did go all the way round, you can close it by hand.`,
        );
        expect(verdict.canForceClose).toBe(true);
      }
      // The offer is good: by hand, the block is claimed.
      const closed = replay([imported('warm', shape, { patch: { forceClose: true } })], METRIC);
      expect(closed.verdict.detail).toMatch(/^One loop around 3\D75 ha, all of it new ground\. /);
    });

    it('is given the same rule as the same lap without the warm-up', () => {
      const { loops, verdict } = replay([imported('cold', shape.slice(2))], METRIC);
      expect(loops.unjoined).toBe('long');
      expect(verdict.detail).toBe(
        'Start and finish, 180 m apart, were not joined: that is more than a quarter of the whole route. If you did go all the way round, you can close it by hand.',
      );
    });
  });

  describe('the hint under "Start and finish" in Settings', () => {
    // The hint once promised a closed loop within the distance "unless that line would only cut
    // a corner". A lap stopped more than a quarter short is left open too, and no setting of the
    // slider will close it: the hint has to say so where the number is tuned.
    const lapShortBy = (shortM: number) =>
      imported('lap', [pt(0, 0), pt(0, 150), pt(250, 150), pt(250, 0), pt(shortM, 0)]);

    it('names the quarter rule and the half for the shorter join', () => {
      expect(START_FINISH_HINT).toMatch(/at most a quarter as long as the way it stands in for/);
      expect(START_FINISH_HINT).toMatch(
        /the whole route, not counting what you ran there and back, or a shorter way back where the route has one/,
      );
      expect(START_FINISH_HINT).toMatch(
        /When that line is not drawn, wherever you finished, the last stretch straight on to ground you had already covered can be joined instead, up to half this distance\.$/,
      );
      expect(START_FINISH_HINT).not.toMatch(/corner|\brun\b|refused/);
    });

    it('is right that what is run there and back does not count', () => {
      // Three sides of a 100 x 145 m block: 390 m of route, the ends 100 m apart. That is over a
      // quarter, and the ends are not joined. With 20 or 40 m up the street and back first, the
      // route is 430 or 470 m, and 100 m is under a quarter of that: not joined all the same,
      // at the default 200 m or with the slider at its top.
      const threeSides = (w: number, h: number, warmUpM: number) =>
        imported('three', [
          ...(warmUpM ? [pt(0, 0), pt(-warmUpM, 0)] : []),
          pt(0, 0),
          pt(0, h),
          pt(w, h),
          pt(w, 0),
        ]);
      for (const finishSnapM of [200, 300]) {
        const settings: Settings = { ...METRIC, loopParams: { ...METRIC.loopParams, finishSnapM } };
        for (const warmUpM of [0, 20, 40]) {
          const open = replay([threeSides(100, 145, warmUpM)], settings);
          expect(open.loops.polygons, `${warmUpM}`).toHaveLength(0);
          expect(open.loops.bridge, `${warmUpM}`).toBeNull();
          expect(open.verdict.detail, `${warmUpM}`).toMatch(
            /^Start and finish, 100 m apart, were not joined: that is more than a quarter of (the whole route|the way between them along the route)\./,
          );
          expect(open.verdict.canForceClose).toBe(true);
        }
      }
      // 190 x 290 m: 770 m of route, and 190 m is under a quarter of it. Joined, with the
      // warm-up as without it.
      for (const warmUpM of [0, 40]) {
        const closed = replay([threeSides(190, 290, warmUpM)], METRIC);
        expect(closed.loops.bridge, `${warmUpM}`).not.toBeNull();
        expect(closed.verdict.detail).toMatch(/ The 190 m between finish and start was joined /);
      }
    });

    it('is right about the quarter: of the whole route for a plain lap', () => {
      // 250 x 150 m, stopped 180 m short: 620 m of route, 180 m of line. Not joined, at the
      // default 200 m or with the slider at its top.
      for (const finishSnapM of [200, 300]) {
        const settings: Settings = { ...METRIC, loopParams: { ...METRIC.loopParams, finishSnapM } };
        const open = replay([lapShortBy(180)], settings);
        expect(open.loops.unjoined).toBe('long');
        expect(open.verdict.detail).toMatch(/that is more than a quarter of the whole route\./);
      }
      // Stopped 150 m short: 650 m of route, and 150 m is under a quarter of it. Joined.
      const closed = replay([lapShortBy(150)], METRIC);
      expect(closed.loops.bridge).not.toBeNull();
      expect(closed.verdict.detail).toMatch(/ The 150 m between finish and start was joined /);
    });

    it('is right about the half: a join is at most half the distance set', () => {
      // Out and back along the home street, past home, round the home block (250 x 170 m), and
      // the watch stopped 110 m before the home street: 189 m from the start as the crow flies.
      const home = [
        pt(0, 0),
        pt(1000, 0),
        pt(1000, 5),
        pt(-100, 5),
        pt(-100, 175),
        pt(150, 175),
        pt(150, 115),
      ];
      const at = (finishSnapM: number) =>
        replay([imported('home', home)], {
          ...METRIC,
          loopParams: { ...METRIC.loopParams, finishSnapM },
        }).loops;
      // Half of 200 m is too short for those 110 m; half of 300 m is not.
      expect(at(200).unjoined).toBe('passed');
      expect(at(200).joins).toBeUndefined();
      expect(at(300).joins?.map((j) => [j.end, Math.round(j.lengthM)])).toEqual([['finish', 110]]);
    });

    it('is right that the last stretch is joined wherever the run finished', () => {
      // 400 m out along a street, round a 250 x 200 m park at the end of it, and stopped 30 m
      // before the street is reached again: 430 m from the start, far beyond the distance set.
      // No line between finish and start, at any setting; the 30 m are joined all the same,
      // while they are no more than half the distance set.
      const park = imported('park', [
        pt(0, 0),
        pt(400, 0),
        pt(400, 200),
        pt(650, 200),
        pt(650, 0),
        pt(430, 0),
      ]);
      const at = (finishSnapM: number) =>
        replay([park], { ...METRIC, loopParams: { ...METRIC.loopParams, finishSnapM } });
      for (const finishSnapM of [300, 200, 80]) {
        const { loops, verdict } = at(finishSnapM);
        expect(loops.endGapM).toBeGreaterThan(finishSnapM + 100);
        expect(loops.bridge).toBeNull();
        expect(loops.joins?.map((j) => [j.end, Math.round(j.lengthM)])).toEqual([['finish', 30]]);
        expect(verdict.detail).toBe(
          'One loop around 5.00 ha, all of it new ground. You stopped 30 m short of ground you had already covered; that gap was joined with a straight line (drawn on the map).',
        );
      }
      // Half of 50 m is too short for those 30 m, and with the distance at nothing there is no
      // joining at all: the lap is left open, to be closed by hand.
      for (const finishSnapM of [50, 0]) {
        const { loops, verdict } = at(finishSnapM);
        expect(loops.joins).toBeUndefined();
        expect(loops.polygons).toHaveLength(0);
        expect(verdict.canForceClose).toBe(true);
      }
    });
  });

  describe('a full lap of a block too narrow to count', () => {
    const lapOf = (widthM: number) => imported('narrow', rectXY(0, 0, widthM, 250));
    const wide: Settings = { ...METRIC, loopParams: { ...METRIC.loopParams, gapM: 40 } };

    it('is told how wide the block would have to be, and which setting says so', () => {
      for (const [settings, widthM, least] of [
        [METRIC, 25, '26 m'],
        [wide, 38, '41 m'],
        [wide, 40, '41 m'],
      ] as const) {
        const { loops, verdict } = replay([lapOf(widthM)], settings);
        expect(loops.polygons).toHaveLength(0);
        expect(loops.endGapM).toBeLessThan(1);
        expect(verdict.detail).toBe(
          `The route never goes all the way round anything wider than about ${least}, the least that counts (“Near misses” in Settings).`,
        );
        expect(verdict.canForceClose).toBe(false);
      }
    });

    it('is right about the width: a little wider, and the block counts', () => {
      expect(replay([lapOf(28)], METRIC).verdict.state).toBe('claimed');
      expect(replay([lapOf(43)], wide).verdict.state).toBe('claimed');
      // With the setting low, the least width stays at about 21 m.
      const low: Settings = { ...METRIC, loopParams: { ...METRIC.loopParams, gapM: 10 } };
      expect(replay([lapOf(19)], low).verdict.detail).toBe(
        'The route never goes all the way round anything wider than about 21 m, the least that counts.',
      );
      expect(replay([lapOf(23)], low).verdict.state).toBe('claimed');
    });
  });

  describe('a horseshoe whose recorded distance is a little longer than its route', () => {
    // The same 730 m horseshoe as above, but the source reports 770 m (watches add up stride
    // counts and GPS wobble; 5 % over the cleaned-up route is ordinary).
    const shape = [pt(0, 0), pt(0, 270), pt(190, 270), pt(190, 0)];
    const measured = imported('horseshoe', shape);
    const reported = imported('horseshoe', shape, { reportedDistanceM: 770 });

    it('is refused for the same reason either way, and closing by hand would work', () => {
      expect(reported.distanceM).toBe(770);
      expect(measured.distanceM).toBeGreaterThan(720);
      expect(measured.distanceM).toBeLessThan(740);
      for (const run of [measured, reported]) {
        const { loops } = replay([run], METRIC);
        expect(loops.polygons).toHaveLength(0);
        expect(loops.endGapM).toBeGreaterThan(189);
        expect(loops.endGapM).toBeLessThan(191);
      }
      expect(replay([measured], METRIC).verdict.canForceClose).toBe(true);
      expect(replay([{ ...reported, forceClose: true }], METRIC).verdict.state).toBe('claimed');
    });

    // Once a bug, since fixed (src/app/explain.ts, the "too much of a run this short" test): the
    // loop finder refuses to join the ends when the gap is more than a quarter of the ROUTE it
    // measured itself (730 m here, so anything over 182 m). The explanation re-derives that
    // decision from `activity.distanceM` instead, which can be the distance the source reported
    // (770 m: a quarter is 192 m, so 190 m looks fine). The two disagreed, and the run was told
    // "out and back along the same streets encloses no ground" with no offer to close it by
    // hand, although closing it by hand is exactly what would work.
    it('is still offered closing by hand, not told it went round nothing', () => {
      const { verdict } = replay([reported], METRIC);
      expect(verdict.detail).not.toMatch(NOTHING_ROUND);
      expect(verdict.detail).toBe(replay([measured], METRIC).verdict.detail);
      expect(verdict.canForceClose).toBe(true);
    });
  });

  describe('with "start and finish" set tighter than "near misses"', () => {
    // Settings the sliders allow: ends are joined within 10 m, but any two parts of a route
    // within 25 m count as touching anyway. So a finish 15 m from the start still closes a loop.
    const tight: Settings = { ...METRIC, loopParams: { ...METRIC.loopParams, finishSnapM: 10 } };
    const lap = imported('lap', [pt(0, 0), pt(200, 0), pt(200, 200), pt(0, 200), pt(0, 15)]);
    const outAndBack = imported('oab', [pt(0, 0), pt(400, 0), pt(800, 100), pt(400, 4), pt(0, 15)]);

    it('a lap ending 15 m from its start is a loop all the same', () => {
      const { loops, verdict } = replay([lap], tight);
      expect(loops.endGapM).toBeGreaterThan(14);
      expect(loops.endGapM).toBeLessThan(16);
      expect(loops.polygons).toHaveLength(1);
      expect(verdict.state).toBe('claimed');
      // And closing the out-and-back by hand changes nothing.
      const forced = replay([{ ...outAndBack, forceClose: true }], tight);
      expect(forced.loops.polygons).toHaveLength(0);
    });

    // Once a bug, since fixed (src/app/explain.ts, first test of the no-loop branch): `gap > snap`
    // is tested without also requiring the gap to exceed the "near misses" distance (the next
    // branch does require it). An out-and-back that ends 15 m from its start was told "You
    // finished 15 m from where you started; a loop closes when that gap is 10 m or less. If you did
    // go all the way round, you can close it by hand." Both halves are wrong: a 15 m gap does close
    // (see the lap above), and closing by hand cannot help. With the slider at 0 the sentence read
    // "... when that gap is 0 m or less".
    it('does not blame a 15 m finish gap for an out-and-back', () => {
      const { loops, verdict } = replay([outAndBack], tight);
      expect(loops.polygons).toHaveLength(0);
      expect(verdict.detail).not.toMatch(ENDS_APART);
      expect(verdict.detail).toMatch(NOTHING_ROUND);
      expect(verdict.canForceClose).toBe(false);
    });
  });
});

describe('numbers that read wrongly once rounded', () => {
  it('quotes a finish gap that reads as larger than the limit when it is clearly larger', () => {
    for (const [, settings] of BOTH) {
      for (const over of [2, 5, 40, 900]) {
        const activity = runOf();
        const verdict = explainRun(
          activity,
          noLoops(activity, settings, 200 + over),
          undefined,
          settings,
        );
        const [gap, limit] = lengthsIn(verdict.detail);
        // From a kilometre (a mile) up the gap is given without the limit.
        if (limit === undefined) expect(verdict.detail).toMatch(/ apart, too far to be joined /);
        else expect(gap!, verdict.detail).toBeGreaterThan(limit);
        expect(limit === undefined, verdict.detail).toBe(over === 900 && settings === METRIC);
      }
    }
  });

  // Once a bug, since fixed (src/app/explain.ts, the sentence that gives the gap and the limit):
  // both lengths are rounded to whole metres (or feet) before being put side by side, so a run
  // that finishes 200.4 m from its start with the limit at 200 m read "You finished 200 m from
  // where you started; a loop closes when that gap is 200 m or less." The loop finder reports
  // gaps to the centimetre, so this is not a contrived input.
  it('never quotes a gap equal to the limit it supposedly exceeds', () => {
    const r = rng(5);
    for (let i = 0; i < 200; i++) {
      const base = r() < 0.5 ? METRIC : IMPERIAL;
      const finishSnapM = 10 * (1 + Math.floor(r() * 30));
      const settings: Settings = { ...base, loopParams: { ...base.loopParams, finishSnapM } };
      const gap = finishSnapM + 0.02 + r() * 0.45;
      const activity = runOf();
      const verdict = explainRun(activity, noLoops(activity, settings, gap), undefined, settings);
      if (gap <= settings.loopParams.gapM) {
        // Ends this close count as touching under the "near misses" rule: the gap is not blamed.
        expect(verdict.detail).not.toMatch(ENDS_APART);
        continue;
      }
      const [quotedGap, quotedLimit] = lengthsIn(verdict.detail);
      // Where the two would read the same, the gap is given as "just over" the limit.
      if (/^Start and finish, just over /.test(verdict.detail)) {
        expect(quotedGap!, verdict.detail).toBe(quotedLimit!);
      } else {
        expect(quotedGap!, verdict.detail).toBeGreaterThan(quotedLimit!);
      }
    }
  });

  it('says "just over" only when the two lengths would otherwise read the same', () => {
    const activity = runOf();
    const text = (gap: number, settings: Settings) =>
      explainRun(activity, noLoops(activity, settings, gap), undefined, settings).detail;
    expect(text(200.3, METRIC)).toMatch(
      /^Start and finish, just over 200 m apart, were not joined: the limit is 200 m\./,
    );
    expect(text(200.6, METRIC)).toMatch(/^Start and finish, 201 m apart, were not joined/);
    expect(text(4200, METRIC)).not.toMatch(/just over/);
  });

  it('does not quote "0 m or less" when joining finish to start is switched off', () => {
    for (const [, base] of BOTH) {
      const settings: Settings = { ...base, loopParams: { ...base.loopParams, finishSnapM: 0 } };
      const activity = runOf();
      const verdict = explainRun(activity, noLoops(activity, settings, 120), undefined, settings);
      expect(verdict.canForceClose).toBe(true);
      expect(verdict.detail).not.toMatch(/or less/);
      expect(verdict.detail).toMatch(/switched off/);
      expect(verdict.detail).toMatch(/Start and finish/);
      expectAbout(lengthsIn(verdict.detail)[0], 120, 'gap');
    }
  });

  it('a metric gain always reads as more than nothing', () => {
    // The territory builder reports gains under half a square metre as zero, so 0.5 m² is the
    // smallest gain there is.
    for (const gained of [0.5, 0.7, 3, 49.6]) {
      const activity = runOf();
      const loops = loopsFor(activity, METRIC, { areaM2: 40_000 });
      const verdict = explainRun(activity, loops, gain(activity, loops, gained), METRIC);
      expect(verdict.state).toBe('claimed');
      expect(areasIn(verdict.short)[0]!, verdict.short).toBeGreaterThan(0);
    }
  });

  // Once a bug, since fixed (src/app/format.ts formatArea, imperial branch, seen through
  // explain.ts): imperial areas have no unit below the acre, shown to two decimals, so any gain
  // under about 20 m² (0.005 acres) reads "+0.00 acres" in the list and "0.00 acres of that was new
  // ground" on the card, for a run that is marked as having claimed ground. In metric the same gain
  // reads "+15 m²".
  it('an imperial gain always reads as more than nothing', () => {
    for (const gained of [0.5, 3, 15, 20]) {
      const activity = runOf();
      const loops = loopsFor(activity, IMPERIAL, { areaM2: 40_000 });
      const verdict = explainRun(activity, loops, gain(activity, loops, gained), IMPERIAL);
      expect(verdict.state).toBe('claimed');
      expect(areasIn(verdict.short)[0]!, verdict.short).toBeGreaterThan(0);
    }
  });
});
