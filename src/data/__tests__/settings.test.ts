import { afterEach, describe, expect, it, vi } from 'vitest';
import { ALL_SPORTS, DEFAULT_LOOP_PARAMS } from '../../core/types';
import type { Sport } from '../../core/types';
import {
  DEFAULT_SETTINGS,
  MAX_GAP_M,
  MAX_MIN_AREA_M2,
  TERRITORY_COLORS,
  loadSettings,
  sanitizeSettings,
  saveSettings,
  type Settings,
} from '../settings';

// On a busy machine a test here can take many times longer than usual, so the limit on how long
// a test may run is a generous one. A test that hangs still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

/**
 * Settings come back from places the app does not control: browser storage that an older or
 * newer version wrote, and backup files people open in a text editor. Whatever is in there, the
 * app must start with settings every other part of it can rely on.
 */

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

const KEYS = [
  'color',
  'countedSports',
  'loopParams',
  'mapTheme',
  'showRoutes',
  'units',
  'viewMode',
];

/** Checks, independently of the sanitiser, that `s` is something the rest of the app can use. */
function expectUsable(s: Settings, context = ''): void {
  expect(Object.keys(s).sort(), context).toEqual(KEYS);
  expect(['metric', 'imperial'], context).toContain(s.units);
  expect(s.color, context).toMatch(/^#[0-9a-f]{6}$/);
  expect(Array.isArray(s.countedSports), context).toBe(true);
  // Something always counts: with no sport switched on, the app would have nothing to show.
  expect(s.countedSports.length, context).toBeGreaterThan(0);
  for (const sport of s.countedSports) expect(ALL_SPORTS, context).toContain(sport);
  expect(new Set(s.countedSports).size, context).toBe(s.countedSports.length);
  expect(Object.keys(s.loopParams).sort(), context).toEqual(['finishSnapM', 'gapM', 'minAreaM2']);
  for (const value of Object.values(s.loopParams)) {
    expect(typeof value, context).toBe('number');
    expect(Number.isFinite(value), context).toBe(true);
  }
  // A gap tolerance has to be a real distance; the loop finder itself gives up above 150 m.
  expect(s.loopParams.gapM, context).toBeGreaterThan(0);
  expect(s.loopParams.gapM, context).toBeLessThanOrEqual(150);
  // 0 means "finish and start must meet"; the loop finder never looks further than 2 km.
  expect(s.loopParams.finishSnapM, context).toBeGreaterThanOrEqual(0);
  expect(s.loopParams.finishSnapM, context).toBeLessThanOrEqual(2000);
  expect(s.loopParams.minAreaM2, context).toBeGreaterThanOrEqual(0);
  expect(['dark', 'light'], context).toContain(s.mapTheme);
  expect(typeof s.showRoutes, context).toBe('boolean');
  expect(['territory', 'heat'], context).toContain(s.viewMode);
}

/** Valid settings in which every field differs from the default. */
const CUSTOM: Settings = {
  units: DEFAULT_SETTINGS.units === 'metric' ? 'imperial' : 'metric',
  color: '#35e0ff',
  countedSports: ['walk', 'ride'],
  loopParams: { gapM: 33, finishSnapM: 120, minAreaM2: 2500 },
  mapTheme: 'light',
  showRoutes: false,
  viewMode: 'heat',
};

describe('the defaults', () => {
  it('are usable settings themselves', () => {
    expectUsable(DEFAULT_SETTINGS);
    expect(TERRITORY_COLORS.map((c) => c.value)).toContain(DEFAULT_SETTINGS.color);
    expect(DEFAULT_SETTINGS.loopParams).toEqual(DEFAULT_LOOP_PARAMS);
    // Running is what the app is for: runs count out of the box, rides do not.
    expect(DEFAULT_SETTINGS.countedSports).toContain('run');
    expect(DEFAULT_SETTINGS.countedSports).not.toContain('ride');
  });

  it('offer territory colours that are all valid, distinct and named', () => {
    expect(TERRITORY_COLORS.length).toBeGreaterThanOrEqual(2);
    for (const c of TERRITORY_COLORS) {
      expect(c.value).toMatch(/^#[0-9a-f]{6}$/);
      expect(c.name.trim().length).toBeGreaterThan(0);
      // Each offered colour survives being stored and loaded again.
      expect(sanitizeSettings({ color: c.value }).color).toBe(c.value);
    }
    expect(new Set(TERRITORY_COLORS.map((c) => c.value)).size).toBe(TERRITORY_COLORS.length);
    expect(new Set(TERRITORY_COLORS.map((c) => c.name)).size).toBe(TERRITORY_COLORS.length);
  });

  it("do not share their loop rules with the loop finder's own defaults", () => {
    // Otherwise changing a rule in one place would silently change "the default" everywhere.
    expect(DEFAULT_SETTINGS.loopParams).not.toBe(DEFAULT_LOOP_PARAMS);
    expect(sanitizeSettings(null).loopParams).not.toBe(DEFAULT_SETTINGS.loopParams);
    expect(sanitizeSettings(null).loopParams).not.toBe(sanitizeSettings(null).loopParams);
  });
});

describe('sanitizeSettings: whatever comes in, usable settings come out', () => {
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['zero', 0],
    ['a number', 42],
    ['NaN', NaN],
    ['an empty string', ''],
    ['a string', 'units=metric'],
    ['true', true],
    ['an empty list', []],
    ['a list', [{ units: 'imperial' }]],
    ['a function', () => ({ units: 'imperial' })],
    ['a symbol', Symbol('settings')],
    ['a date', new Date(0)],
    ['a map', new Map([['units', 'imperial']])],
    ['an empty object', {}],
    ['settings wrapped in another object', { version: 2, settings: CUSTOM }],
    ['a different kind of record altogether', { id: 'file:1', sport: 'run', track: ['abc'] }],
  ])('%s gives the defaults', (_name, raw) => {
    const settings = sanitizeSettings(raw);
    expect(settings).toEqual(DEFAULT_SETTINGS);
    expectUsable(settings);
  });

  it('keeps valid settings exactly as they are', () => {
    expect(sanitizeSettings(CUSTOM)).toEqual(CUSTOM);
    expect(sanitizeSettings(DEFAULT_SETTINGS)).toEqual(DEFAULT_SETTINGS);
    // Every combination of the choices the settings screen offers.
    for (const units of ['metric', 'imperial'] as const) {
      for (const mapTheme of ['dark', 'light'] as const) {
        for (const viewMode of ['territory', 'heat'] as const) {
          for (const showRoutes of [true, false]) {
            for (const { value: color } of TERRITORY_COLORS) {
              const settings: Settings = {
                ...CUSTOM,
                units,
                mapTheme,
                viewMode,
                showRoutes,
                color,
              };
              expect(sanitizeSettings(settings)).toEqual(settings);
              expect(sanitizeSettings(JSON.parse(JSON.stringify(settings)))).toEqual(settings);
            }
          }
        }
      }
    }
  });

  it('keeps every value the three loop-rule sliders can be set to', () => {
    // The sliders in Settings: finish 0 to 300 m in steps of 10, near misses 5 m to MAX_GAP_M in
    // steps of 1, and eight fixed smallest-loop sizes.
    for (let finishSnapM = 0; finishSnapM <= 300; finishSnapM += 10) {
      for (let gapM = 5; gapM <= MAX_GAP_M; gapM++) {
        for (const minAreaM2 of [0, 250, 500, 1000, 2500, 5000, 10_000, 25_000]) {
          const loopParams = { gapM, finishSnapM, minAreaM2 };
          expect(sanitizeSettings({ ...CUSTOM, loopParams }).loopParams).toEqual(loopParams);
        }
      }
    }
    expect(
      sanitizeSettings({ loopParams: { gapM: 12.5, finishSnapM: 0.5, minAreaM2: 333.3 } })
        .loopParams,
    ).toEqual({
      gapM: 12.5,
      finishSnapM: 0.5,
      minAreaM2: 333.3,
    });
  });

  const badValues: [keyof Settings, unknown[]][] = [
    [
      'units',
      [
        'Imperial',
        'METRIC',
        'nautical',
        'us',
        '',
        ' metric',
        0,
        1,
        null,
        true,
        ['metric'],
        { metric: true },
      ],
    ],
    [
      'color',
      [
        '#fff',
        'c6ff3d',
        '#c6ff3',
        '#c6ff3d0',
        '#c6ff3d80',
        '#c6ff3g',
        '#ｃ６ｆｆ３ｄ',
        'red',
        '',
        ' #c6ff3d',
        '#c6ff3d ',
        '#c6ff3d\n',
        '#c6ff3d\n#000000',
        '#c6ff3d;--accent:url(x)',
        'rgb(198, 255, 61)',
        0xc6ff3d,
        null,
        true,
        ['#c6ff3d'],
        { value: '#c6ff3d' },
      ],
    ],
    ['mapTheme', ['Dark', 'LIGHT', 'auto', 'system', 'satellite', '', 0, null, true, ['dark']]],
    ['showRoutes', ['true', 'false', 'yes', '', 0, 1, null, [], {}]],
    ['viewMode', ['Heat', 'TERRITORY', 'satellite', 'globe', '', 3, null, true, ['heat']]],
    [
      'countedSports',
      [
        'run',
        'run,walk',
        null,
        0,
        true,
        {},
        { 0: 'run', length: 1 },
        [],
        ['swim'],
        ['RUN', 'Walk'],
        [' run', 'run '],
        [null, 1, {}, undefined, true],
        [['run'], ['walk']],
        [{ sport: 'run' }],
      ],
    ],
    ['loopParams', [null, 'strict', 25, true, [], [25, 200, 1000], {}]],
  ];

  it.each(badValues)(
    'a bad "%s" falls back to its default and disturbs nothing else',
    (field, values) => {
      for (const bad of values) {
        const what = `${field} = ${JSON.stringify(bad)}`;
        const settings = sanitizeSettings({ ...CUSTOM, [field]: bad });
        expect(settings, what).toEqual({ ...CUSTOM, [field]: DEFAULT_SETTINGS[field] });
        expectUsable(settings, what);
      }
      // Missing altogether is the same as bad.
      const { [field]: _dropped, ...rest } = CUSTOM;
      expect(sanitizeSettings(rest)).toEqual({ ...CUSTOM, [field]: DEFAULT_SETTINGS[field] });
    },
  );

  it('accepts an offered colour in upper case and stores it in lower case', () => {
    expect(sanitizeSettings({ color: '#Ff7A3d' }).color).toBe('#ff7a3d');
    for (const c of TERRITORY_COLORS) {
      expect(sanitizeSettings({ color: c.value.toUpperCase() }).color).toBe(c.value);
    }
  });

  it('takes only the colours the app offers, and the default for any other', () => {
    // A well-formed colour that is not on offer (a hand-edited backup, an older palette) could
    // be unreadable on the map or behind button labels, and could never be chosen again.
    for (const other of ['#abcdef', '#ABCDEF', '#000000', '#ffffff', '#c6ff3e', '#0b0d10']) {
      expect(TERRITORY_COLORS.map((c) => c.value)).not.toContain(other.toLowerCase());
      expect(sanitizeSettings({ ...CUSTOM, color: other }), other).toEqual({
        ...CUSTOM,
        color: DEFAULT_SETTINGS.color,
      });
    }
  });

  it('never hands out the list of default sports itself', () => {
    // Whoever gets settings may change them; the defaults must stay what they are.
    const before = [...DEFAULT_SETTINGS.countedSports];
    for (const raw of [null, {}, { countedSports: [] }, { countedSports: ['swim'] }, 'junk']) {
      const settings = sanitizeSettings(raw);
      expect(settings.countedSports).toEqual(before);
      expect(settings.countedSports).not.toBe(DEFAULT_SETTINGS.countedSports);
      settings.countedSports.push('ride');
      settings.countedSports.length = 0;
      expect(DEFAULT_SETTINGS.countedSports).toEqual(before);
      expect(sanitizeSettings(raw).countedSports).toEqual(before);
    }
  });

  describe('counted sports', () => {
    it('drops sports this version does not know and keeps the ones it does', () => {
      expect(
        sanitizeSettings({ countedSports: ['swim', 'run', 'yoga', 'hike', 'ski'] }).countedSports,
      ).toEqual(['run', 'hike']);
      expect(
        sanitizeSettings({ countedSports: ['ride', 42, null, 'e-bike'] }).countedSports,
      ).toEqual(['ride']);
    });

    it('lists each sport once however often it was stored', () => {
      expect(
        sanitizeSettings({ countedSports: ['walk', 'walk', 'run', 'walk', 'run'] }).countedSports,
      ).toEqual(['run', 'walk']);
    });

    it('keeps every possible choice of sports, in one fixed order whatever order they were stored in', () => {
      const r = rng(8);
      for (let mask = 1; mask < 1 << ALL_SPORTS.length; mask++) {
        const chosen = ALL_SPORTS.filter((_, i) => mask & (1 << i));
        const shuffled = chosen
          .map((sport) => ({ sport, key: r() }))
          .sort((a, b) => a.key - b.key)
          .map((x) => x.sport);
        const a = sanitizeSettings({ countedSports: chosen }).countedSports;
        const b = sanitizeSettings({ countedSports: shuffled }).countedSports;
        expect(new Set(a)).toEqual(new Set(chosen));
        expect(a).toHaveLength(chosen.length);
        // The app decides whether the rules changed by comparing these lists in order.
        expect(b).toEqual(a);
      }
    });

    it('never leaves the app with no sport that counts', () => {
      for (const none of [[], ['swim'], [''], [null], ['RUN']]) {
        const sports = sanitizeSettings({ ...CUSTOM, countedSports: none }).countedSports;
        expect(sports.length).toBeGreaterThan(0);
        expect(sports).toEqual(DEFAULT_SETTINGS.countedSports);
      }
    });

    it('copes with a very long list', () => {
      const long: unknown[] = Array.from({ length: 200_000 }, (_, i) => (i % 3 ? 'swim' : i));
      long.push('hike');
      expect(sanitizeSettings({ countedSports: long }).countedSports).toEqual(['hike']);
    });
  });

  describe('loop rules', () => {
    const rule = (name: keyof Settings['loopParams'], value: unknown) =>
      sanitizeSettings({ ...CUSTOM, loopParams: { ...CUSTOM.loopParams, [name]: value } })
        .loopParams;
    const names = ['gapM', 'finishSnapM', 'minAreaM2'] as const;

    it.each(names)(
      '"%s" that is not a number falls back to its default, the other two stay',
      (name) => {
        for (const bad of [
          null,
          undefined,
          'wide',
          '',
          true,
          false,
          [],
          [30],
          {},
          { value: 30 },
          NaN,
          Infinity,
          -Infinity,
        ]) {
          expect(rule(name, bad), `${name} = ${String(bad)}`).toEqual({
            ...CUSTOM.loopParams,
            [name]: DEFAULT_SETTINGS.loopParams[name],
          });
        }
        const { [name]: _dropped, ...rest } = CUSTOM.loopParams;
        expect(sanitizeSettings({ ...CUSTOM, loopParams: rest }).loopParams).toEqual({
          ...CUSTOM.loopParams,
          [name]: DEFAULT_SETTINGS.loopParams[name],
        });
      },
    );

    it.each(names)('"%s" written as text gives a usable number either way', (name) => {
      for (const text of ['30', '30.5', ' 30 ', '3e1', '0x1e', '-30']) {
        expectUsable(sanitizeSettings({ loopParams: { [name]: text } }), `${name} = "${text}"`);
      }
    });

    it('pulls numbers that make no sense back to ones that do', () => {
      const wild = [
        -1e308,
        -1e9,
        -1,
        -0.001,
        -0,
        0,
        1e-9,
        0.5,
        4.999,
        1e3,
        1e6,
        1e9,
        1e308,
        Number.MAX_SAFE_INTEGER,
      ];
      for (const value of wild) {
        for (const name of names) {
          const settings = sanitizeSettings({ loopParams: { [name]: value } });
          expectUsable(settings, `${name} = ${value}`);
          // Minus zero would print as "-0".
          expect(Object.is(settings.loopParams[name], -0), `${name} = ${value}`).toBe(false);
        }
      }
      // A negative distance or area is "none at all", not the default.
      expect(rule('finishSnapM', -50).finishSnapM).toBe(0);
      expect(rule('minAreaM2', -50).minAreaM2).toBe(0);
      // Nothing beyond what the "Smallest loop" slider offers: a larger value could be neither
      // shown nor undone there, and would quietly throw out every ordinary loop.
      expect(rule('minAreaM2', 50_000).minAreaM2).toBe(MAX_MIN_AREA_M2);
      expect(rule('minAreaM2', 1e12).minAreaM2).toBe(MAX_MIN_AREA_M2);
      expect(MAX_MIN_AREA_M2).toBe(25_000);
      // Numbers too large for JSON come back from JSON.parse as Infinity.
      const parsed: unknown = JSON.parse(
        '{"loopParams":{"gapM":1e999,"finishSnapM":-1e999,"minAreaM2":1e999}}',
      );
      expectUsable(sanitizeSettings(parsed));
    });

    it('never turns a larger stored value into a smaller rule than a smaller stored value', () => {
      const r = rng(9);
      for (const name of names) {
        const values = Array.from({ length: 400 }, () => (r() - 0.3) * 10 ** (r() * 7)).sort(
          (a, b) => a - b,
        );
        let previous = -Infinity;
        for (const value of values) {
          const out = rule(name, value)[name];
          expect(out, `${name} = ${value}`).toBeGreaterThanOrEqual(previous);
          previous = out;
        }
      }
    });

    it('ignores rules this version does not have', () => {
      const settings = sanitizeSettings({
        loopParams: {
          gapM: 30,
          finishSnapM: 100,
          minAreaM2: 500,
          maxAreaM2: 1e9,
          mode: 'strict',
          __proto__: { x: 1 },
        },
      });
      expect(settings.loopParams).toEqual({ gapM: 30, finishSnapM: 100, minAreaM2: 500 });
      expect(Object.keys(settings.loopParams).sort()).toEqual(['finishSnapM', 'gapM', 'minAreaM2']);
    });
  });

  it('takes what it understands from settings written by a newer version', () => {
    const fromTheFuture = {
      version: 7,
      units: 'imperial',
      color: '#FF7A3D',
      countedSports: ['run', 'swim', 'ski-tour', 'hike'],
      loopParams: { gapM: 30, finishSnapM: 100, minAreaM2: 500, simplify: 'auto' },
      mapTheme: 'satellite',
      showRoutes: false,
      viewMode: 'globe',
      language: 'de',
      privacyZones: [{ lat: 1, lng: 2, radiusM: 300 }],
    };
    const settings = sanitizeSettings(JSON.parse(JSON.stringify(fromTheFuture)));
    expectUsable(settings);
    expect(settings).toEqual({
      units: 'imperial',
      color: '#ff7a3d',
      countedSports: ['run', 'hike'],
      loopParams: { gapM: 30, finishSnapM: 100, minAreaM2: 500 },
      mapTheme: DEFAULT_SETTINGS.mapTheme,
      showRoutes: false,
      viewMode: DEFAULT_SETTINGS.viewMode,
    });
  });

  it('fills in what an older version did not store yet', () => {
    const old = { units: CUSTOM.units, color: CUSTOM.color };
    expect(sanitizeSettings(old)).toEqual({ ...DEFAULT_SETTINGS, ...old });
    const older = { loopParams: { gapM: 33 } };
    expect(sanitizeSettings(older)).toEqual({
      ...DEFAULT_SETTINGS,
      loopParams: { ...DEFAULT_SETTINGS.loopParams, gapM: 33 },
    });
  });

  it('brings a near-miss distance from an older version back onto the slider', () => {
    // Earlier versions offered up to 60 m. The slider now stops at MAX_GAP_M, and a stored value
    // beyond its end would sit at the end of the slider while the map used something else.
    expect(DEFAULT_SETTINGS.loopParams.gapM).toBeGreaterThanOrEqual(5);
    expect(DEFAULT_SETTINGS.loopParams.gapM).toBeLessThanOrEqual(MAX_GAP_M);
    for (const stored of [MAX_GAP_M + 0.001, MAX_GAP_M + 1, 59, 60, 150, 1e6]) {
      const settings = sanitizeSettings({
        ...CUSTOM,
        loopParams: { ...CUSTOM.loopParams, gapM: stored },
      });
      expect(settings.loopParams.gapM, `stored ${stored}`).toBe(MAX_GAP_M);
      // Only that one rule moves.
      expect(settings).toEqual({
        ...CUSTOM,
        loopParams: { ...CUSTOM.loopParams, gapM: MAX_GAP_M },
      });
    }
    for (const stored of [-3, 0, 1, 4.999]) {
      expect(
        sanitizeSettings({ loopParams: { gapM: stored } }).loopParams.gapM,
        `stored ${stored}`,
      ).toBe(5);
    }
  });

  it('is not fooled by keys with special meaning in JavaScript', () => {
    const hostile: unknown = JSON.parse(
      '{"__proto__":{"units":"imperial","polluted":true},"constructor":{"prototype":{"polluted":true}},' +
        '"toString":"x","hasOwnProperty":1,"units":"metric","loopParams":{"__proto__":{"gapM":99},"constructor":null}}',
    );
    const settings = sanitizeSettings(hostile);
    expectUsable(settings);
    expect(settings.units).toBe('metric');
    expect(settings.loopParams).toEqual(DEFAULT_SETTINGS.loopParams);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(Object.getPrototypeOf(settings)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(settings.loopParams)).toBe(Object.prototype);
  });

  it('gives back settings that do not change when the input is changed afterwards', () => {
    const input = {
      ...CUSTOM,
      countedSports: [...CUSTOM.countedSports],
      loopParams: { ...CUSTOM.loopParams },
    };
    const settings = sanitizeSettings(input);
    input.countedSports.push('other');
    input.loopParams.gapM = 99;
    input.color = '#000000';
    expect(settings).toEqual(CUSTOM);
  });

  it('does not change what it is given', () => {
    const input = JSON.parse(
      '{"units":"nautical","color":"#ABCDEF","countedSports":["swim","walk","walk"],"loopParams":{"gapM":-5,"extra":1},"junk":[1,2,3]}',
    ) as unknown;
    const before = JSON.stringify(input);
    sanitizeSettings(input);
    expect(JSON.stringify(input)).toBe(before);
    const frozen = Object.freeze({
      ...CUSTOM,
      countedSports: Object.freeze([...CUSTOM.countedSports]),
    });
    expect(() => sanitizeSettings(frozen)).not.toThrow();
  });

  it('holds for 500 heaps of random junk, and sanitising twice changes nothing more', () => {
    const r = rng(10);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(r() * items.length)]!;
    const junk = (depth = 0): unknown => {
      const kind = Math.floor(r() * (depth > 2 ? 9 : 12));
      switch (kind) {
        case 0:
          return null;
        case 1:
          return r() < 0.5;
        case 2:
          return (r() - 0.5) * 10 ** (r() * 12);
        case 3:
          return Math.floor(r() * 400) - 50;
        case 4:
          return pick([
            'metric',
            'imperial',
            'dark',
            'light',
            'heat',
            'territory',
            '',
            'run',
            '#c6ff3d',
            '#C6FF3D',
            '#12',
            'x',
          ]);
        case 5:
          return pick<unknown>([NaN, Infinity, -Infinity, -0, undefined]);
        case 6:
          return pick<Sport | string>([...ALL_SPORTS, 'swim', 'RUN']);
        case 7:
          return `#${Math.floor(r() * 0x1000000)
            .toString(16)
            .padStart(6, '0')}`;
        case 8:
          return pick(TERRITORY_COLORS).value;
        case 9:
          return Array.from({ length: Math.floor(r() * 5) }, () => junk(depth + 1));
        default: {
          const out: Record<string, unknown> = {};
          const keys = [...KEYS, 'gapM', 'finishSnapM', 'minAreaM2', 'version', 'x'];
          for (let i = Math.floor(r() * 8); i > 0; i--) out[pick(keys)] = junk(depth + 1);
          return out;
        }
      }
    };
    let interesting = 0;
    for (let i = 0; i < 500; i++) {
      const raw: Record<string, unknown> = {};
      for (const key of KEYS) if (r() < 0.8) raw[key] = junk();
      if (r() < 0.5)
        raw['loopParams'] = { gapM: junk(3), finishSnapM: junk(3), minAreaM2: junk(3) };
      if (r() < 0.5)
        raw['countedSports'] = Array.from({ length: Math.floor(r() * 6) }, () => junk(3));
      const context = JSON.stringify(raw);
      const once = sanitizeSettings(raw);
      expectUsable(once, context);
      expect(sanitizeSettings(once), context).toEqual(once);
      // What is stored and read back is what was meant.
      expect(sanitizeSettings(JSON.parse(JSON.stringify(once))), context).toEqual(once);
      if (JSON.stringify(once) !== JSON.stringify(DEFAULT_SETTINGS)) interesting++;
    }
    // The junk must contain enough valid pieces to exercise the "keep it" paths too.
    expect(interesting).toBeGreaterThan(150);
  });
});

// ------------------------------------------------------------------------------------- storage

/** A stand-in for the browser's storage, optionally failing the way browsers really do. */
function fakeStorage(options: { failRead?: Error; failWrite?: Error } = {}) {
  const data = new Map<string, string>();
  const storage = {
    getItem: vi.fn((key: string): string | null => {
      if (options.failRead) throw options.failRead;
      return data.get(key) ?? null;
    }),
    setItem: vi.fn((key: string, value: string): void => {
      if (options.failWrite) throw options.failWrite;
      data.set(key, String(value));
    }),
  };
  vi.stubGlobal('localStorage', storage);
  return { data, storage };
}

/** Puts `text` where the app keeps its settings, without knowing the name it uses. */
function storeRaw(data: Map<string, string>, text: string): void {
  fakeStorage(); // a throwaway store, to learn the key
  saveSettings(DEFAULT_SETTINGS);
  const learned = vi.mocked(localStorage.setItem).mock.calls[0]?.[0];
  if (typeof learned !== 'string') throw new Error('saveSettings stored nothing');
  data.set(learned, text);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('loadSettings and saveSettings', () => {
  it('start from the defaults when nothing has been stored', () => {
    fakeStorage();
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it('bring back exactly what was saved', () => {
    const { data } = fakeStorage();
    saveSettings(CUSTOM);
    expect(loadSettings()).toEqual(CUSTOM);
    // One entry, readable as JSON by a person looking at the browser's storage.
    expect(data.size).toBe(1);
    expect(JSON.parse([...data.values()][0]!)).toEqual(CUSTOM);
    // Saving again replaces, it does not pile up.
    saveSettings({ ...CUSTOM, viewMode: 'territory' });
    expect(data.size).toBe(1);
    expect(loadSettings().viewMode).toBe('territory');
  });

  it("leave other things in the browser's storage alone", () => {
    const { data } = fakeStorage();
    data.set('someone.else', 'keep me');
    saveSettings(CUSTOM);
    expect(data.get('someone.else')).toBe('keep me');
    expect(data.size).toBe(2);
  });

  it.each([
    ['nothing', ''],
    ['not JSON', 'units=imperial'],
    ['half a JSON object', '{"units":"imperial",'],
    ['JSON null', 'null'],
    ['a JSON number', '42'],
    ['a JSON string', '"imperial"'],
    ['a JSON list', '[1,2,3]'],
    ['an empty JSON object', '{}'],
    ['a web page (storage quota page of a captive portal)', '<!doctype html><html></html>'],
    ['the text "undefined"', 'undefined'],
    ['the text "[object Object]"', '[object Object]'],
  ])('fall back to the defaults when the stored text is %s', (_name, text) => {
    const { data } = fakeStorage();
    storeRaw(data, text);
    const { storage } = fakeStorage();
    for (const [key, value] of data) storage.setItem(key, value);
    expect(() => loadSettings()).not.toThrow();
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it('repair stored settings that are only partly usable', () => {
    const stored = new Map<string, string>();
    storeRaw(
      stored,
      '{"units":"imperial","color":"#FF4FD8","countedSports":["walk","swim"],"loopParams":{"gapM":-9,"finishSnapM":"far"},"mapTheme":"sepia","showRoutes":"no"}',
    );
    const { storage } = fakeStorage();
    for (const [key, value] of stored) storage.setItem(key, value);
    const settings = loadSettings();
    expectUsable(settings);
    expect(settings.units).toBe('imperial');
    expect(settings.color).toBe('#ff4fd8');
    expect(settings.countedSports).toEqual(['walk']);
    expect(settings.loopParams.finishSnapM).toBe(DEFAULT_SETTINGS.loopParams.finishSnapM);
    expect(settings.loopParams.minAreaM2).toBe(DEFAULT_SETTINGS.loopParams.minAreaM2);
    expect(settings.mapTheme).toBe(DEFAULT_SETTINGS.mapTheme);
    expect(settings.showRoutes).toBe(DEFAULT_SETTINGS.showRoutes);
  });

  it('work without storage: reading gives the defaults, saving does nothing, neither throws', () => {
    // Private windows and blocked site data make every access throw.
    fakeStorage({
      failRead: new DOMException('The operation is insecure.', 'SecurityError'),
      failWrite: new DOMException('The quota has been exceeded.', 'QuotaExceededError'),
    });
    expect(() => saveSettings(CUSTOM)).not.toThrow();
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);

    // Storage that reads fine but is full.
    const { storage } = fakeStorage({ failWrite: new DOMException('full', 'QuotaExceededError') });
    expect(() => saveSettings(CUSTOM)).not.toThrow();
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);

    // No storage object at all.
    vi.stubGlobal('localStorage', undefined);
    expect(() => saveSettings(CUSTOM)).not.toThrow();
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
  });
});

describe('units on first start', () => {
  /** The defaults as a browser set to `language` would get them on its very first visit. */
  async function unitsFor(navigatorValue: unknown): Promise<string> {
    vi.resetModules();
    vi.stubGlobal('navigator', navigatorValue);
    const fresh = await import('../settings');
    return fresh.DEFAULT_SETTINGS.units;
  }

  it.each([
    ['en-US', 'imperial'],
    ['es-US', 'imperial'],
    ['en-LR', 'imperial'],
    ['my-MM', 'imperial'],
    ['en-GB', 'metric'],
    ['en-CA', 'metric'],
    ['en-AU', 'metric'],
    ['de-DE', 'metric'],
    ['fr', 'metric'],
    ['ja-JP', 'metric'],
    ['pt-BR', 'metric'],
    ['es-419', 'metric'],
    ['zh-Hans-CN', 'metric'],
  ])('a browser set to %s starts in %s', async (language, units) => {
    expect(await unitsFor({ language })).toBe(units);
  });

  it.each([
    ['an empty language', { language: '' }],
    ['a language that is not one', { language: 'not a language!' }],
    ['no language', {}],
    ['a language that is not text', { language: 42 }],
    ['no navigator at all', undefined],
  ])('falls back to metric with %s, without failing to start', async (_name, navigatorValue) => {
    expect(await unitsFor(navigatorValue)).toBe('metric');
  });
});
