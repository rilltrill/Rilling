import { describe, expect, it, vi } from 'vitest';
import { ALL_SPORTS } from '../../core/types';
import type { Units } from '../../data/settings';
import {
  SPORT_LABEL,
  SPORT_PLURAL,
  areaText,
  comparisonText,
  dateText,
  dayText,
  distanceText,
  durationText,
  formatArea,
  formatDistance,
  monthText,
  plural,
  relativeTimeText,
  shortLengthText,
  type Quantity,
} from '../format';

// On a busy machine a test here can take many times longer than usual, so the limit on how long
// a test may run is a generous one. A test that hangs still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

/**
 * Numbers on screen. The tests read every formatted value back into SI units and compare it with
 * what went in, so they hold whatever the machine's locale uses for decimal and thousands marks,
 * and they catch the two ways a formatter lies: a wrong number, or the right number with the
 * wrong unit behind it.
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

const numberParts = new Intl.NumberFormat().formatToParts(12345.6);
const GROUP = numberParts.find((p) => p.type === 'group')?.value ?? ',';
const DECIMAL = numberParts.find((p) => p.type === 'decimal')?.value ?? '.';

/** The number a formatted value stands for. */
function read(value: string): number {
  return Number(value.split(GROUP).join('').replace(DECIMAL, '.'));
}

/** How many digits are shown after the decimal mark. */
function decimals(value: string): number {
  const at = value.lastIndexOf(DECIMAL);
  return at < 0 ? 0 : value.length - at - 1;
}

const M2_PER: Record<string, number> = {
  'm²': 1,
  ha: 10_000,
  'km²': 1_000_000,
  'ft²': 0.09290304,
  acres: 4046.8564224,
  'mi²': 2_589_988.110336,
};
const M_PER: Record<string, number> = { m: 1, km: 1000, ft: 0.3048, mi: 1609.344 };

/** What a displayed quantity amounts to in SI units, and the most it can be off by rounding. */
function si(q: Quantity, table: Record<string, number>): { value: number; halfStep: number } {
  const per = table[q.unit];
  if (per === undefined) throw new Error(`unexpected unit "${q.unit}"`);
  return { value: read(q.value) * per, halfStep: 0.5 * 10 ** -decimals(q.value) * per };
}

function split(text: string): Quantity {
  const at = text.lastIndexOf(' ');
  return { value: text.slice(0, at), unit: text.slice(at + 1) };
}

const SYSTEMS: Units[] = ['metric', 'imperial'];

describe('formatArea', () => {
  it.each([
    [0, 0, 0, 'm²'],
    [1, 1, 0, 'm²'],
    [0.6, 1, 0, 'm²'],
    [999.4, 999, 0, 'm²'],
    [1234, 1234, 0, 'm²'],
    [7140, 7140, 0, 'm²'],
    [10_000, 1, 2, 'ha'],
    [25_000, 2.5, 2, 'ha'],
    [98_700, 9.87, 2, 'ha'],
    [100_000, 0.1, 2, 'km²'],
    [1_000_000, 1, 2, 'km²'],
    [3_410_000, 3.41, 2, 'km²'],
    [12_340_000, 12.3, 1, 'km²'],
    [123_400_000, 123, 0, 'km²'],
    [5.1e14, 510_000_000, 0, 'km²'],
  ])('metric: %d m² reads as %d (%d decimals) %s', (m2, number, digits, unit) => {
    const q = formatArea(m2, 'metric');
    expect(q.unit).toBe(unit);
    expect(read(q.value)).toBeCloseTo(number, 6);
    expect(decimals(q.value)).toBe(digits);
    expect(areaText(m2, 'metric')).toBe(`${q.value} ${q.unit}`);
  });

  it.each([
    // Below a tenth of an acre in square feet: hundredths of an acre are steps of 40 m².
    [0, 0, 0, 'ft²'],
    [1, 11, 0, 'ft²'],
    [15, 161, 0, 'ft²'],
    [400, 4306, 0, 'ft²'],
    [404.7, 0.1, 2, 'acres'],
    [2023.43, 0.5, 2, 'acres'],
    [4046.8564224, 1, 2, 'acres'],
    [8093.71, 2, 2, 'acres'],
    [40_468.6, 10, 1, 'acres'],
    [100_000, 24.7, 1, 'acres'],
    [258_998.82, 0.1, 2, 'mi²'],
    [2_589_988.2, 1, 2, 'mi²'],
    [25_899_882, 10, 1, 'mi²'],
    [258_998_812, 100, 0, 'mi²'],
  ])('imperial: %d m² reads as %d (%d decimals) %s', (m2, number, digits, unit) => {
    const q = formatArea(m2, 'imperial');
    expect(q.unit).toBe(unit);
    expect(read(q.value)).toBeCloseTo(number, 6);
    expect(decimals(q.value)).toBe(digits);
    expect(areaText(m2, 'imperial')).toBe(`${q.value} ${q.unit}`);
  });

  it('groups the digits of large numbers', () => {
    expect(formatArea(9876, 'metric').value).toBe(`9${GROUP}876`);
    expect(formatArea(4.56e11, 'metric').value).toBe(`456${GROUP}000`);
    expect(formatArea(4046.8564224 * 1e7, 'imperial').value).toBe(`15${GROUP}625`);
  });

  it.each(SYSTEMS)('%s: the number shown is the area, to within the last digit shown', (units) => {
    const r = rng(11);
    for (let i = 0; i < 1500; i++) {
      // From a doormat to a continent, evenly over the orders of magnitude.
      const m2 = 10 ** (r() * 13);
      const q = formatArea(m2, units);
      const { value, halfStep } = si(q, M2_PER);
      expect(Math.abs(value - m2), `${m2} m² shown as ${q.value} ${q.unit}`).toBeLessThanOrEqual(
        halfStep * 1.0001,
      );
      expect(q.value).toMatch(/^[0-9]/);
      expect(units === 'metric' ? ['m²', 'ha', 'km²'] : ['ft²', 'acres', 'mi²']).toContain(q.unit);
    }
  });

  it.each(SYSTEMS)('%s: a larger area never reads as a smaller one', (units) => {
    const r = rng(12);
    const areas = Array.from({ length: 1500 }, () => 10 ** (r() * 12)).sort((a, b) => a - b);
    // Around every change of unit or precision, look closely.
    for (const edge of [
      1e4, 1e5, 1e6, 1e7, 1e8, 404.68564224, 4046.8564224, 40_468.564224, 258_998.8110336,
      25_899_881.10336, 258_998_811.0336,
    ]) {
      for (let k = -40; k <= 40; k++) areas.push(edge * (1 + k / 4000));
    }
    areas.sort((a, b) => a - b);
    let previous = -1;
    for (const m2 of areas) {
      const shown = si(formatArea(m2, units), M2_PER).value;
      expect(shown, `${m2} m²`).toBeGreaterThanOrEqual(previous * (1 - 1e-12));
      previous = shown;
    }
  });

  it('uses the unit a person would say for the size', () => {
    // A garden, a city block, a park, a town.
    expect(formatArea(600, 'metric').unit).toBe('m²');
    expect(formatArea(20_000, 'metric').unit).toBe('ha');
    expect(formatArea(3_410_000, 'metric').unit).toBe('km²');
    expect(formatArea(87_000_000, 'metric').unit).toBe('km²');
    expect(formatArea(20_000, 'imperial').unit).toBe('acres');
    expect(formatArea(3_410_000, 'imperial').unit).toBe('mi²');
    // Hectares never run into three digits, acres never past a tenth of a square mile.
    for (let m2 = 1000; m2 < 3e6; m2 *= 1.07) {
      const metric = formatArea(m2, 'metric');
      if (metric.unit === 'ha') expect(read(metric.value)).toBeLessThanOrEqual(10);
      const imperial = formatArea(m2, 'imperial');
      if (imperial.unit === 'acres') expect(read(imperial.value)).toBeLessThanOrEqual(64);
      if (imperial.unit === 'ft²') expect(read(imperial.value)).toBeLessThanOrEqual(4356);
    }
  });

  it.each(SYSTEMS)('%s: an area below zero is shown as zero, without a minus sign', (units) => {
    for (const m2 of [-0, -0.4, -3, -1e9]) {
      const q = formatArea(m2, units);
      expect(read(q.value)).toBe(0);
      expect(q.value).not.toMatch(/[-−]/);
    }
  });

  // Once a bug, since fixed (src/app/format.ts formatArea, imperial branch): there is no imperial
  // unit below the acre, and acres get two decimals, so the display moves in steps of about 40 m².
  // Any area under 20 m² reads "0.00 acres" (a positive gain shown as nothing), and areas up to a
  // few hundred m² are off by as much as a fifth. Metric shows the same areas to the square metre.
  it('imperial: a small area that is not zero does not read as zero', () => {
    for (const m2 of [1, 5, 15, 20]) {
      const q = formatArea(m2, 'imperial');
      expect(read(q.value), `${m2} m² shown as ${q.value} ${q.unit}`).toBeGreaterThan(0);
    }
  });
});

describe('formatDistance', () => {
  it.each([
    [0, 0, 2, 'km', 0, 2, 'mi'],
    [400, 0.4, 2, 'km', 0.25, 2, 'mi'],
    [1000, 1, 2, 'km', 0.62, 2, 'mi'],
    [1609.344, 1.61, 2, 'km', 1, 2, 'mi'],
    [5000, 5, 2, 'km', 3.11, 2, 'mi'],
    [10_000, 10, 1, 'km', 6.21, 2, 'mi'],
    [21_097.5, 21.1, 1, 'km', 13.1, 1, 'mi'],
    [42_195, 42.2, 1, 'km', 26.2, 1, 'mi'],
    [100_000, 100, 0, 'km', 62.1, 1, 'mi'],
    [160_934.4, 161, 0, 'km', 100, 0, 'mi'],
    [1_234_567, 1235, 0, 'km', 767, 0, 'mi'],
  ])(
    '%d m is %d (%d decimals) %s or %d (%d decimals) %s',
    (m, km, kmDigits, kmUnit, mi, miDigits, miUnit) => {
      const metric = formatDistance(m, 'metric');
      expect(metric.unit).toBe(kmUnit);
      expect(read(metric.value)).toBeCloseTo(km, 6);
      expect(decimals(metric.value)).toBe(kmDigits);
      expect(distanceText(m, 'metric')).toBe(`${metric.value} ${metric.unit}`);
      const imperial = formatDistance(m, 'imperial');
      expect(imperial.unit).toBe(miUnit);
      expect(read(imperial.value)).toBeCloseTo(mi, 6);
      expect(decimals(imperial.value)).toBe(miDigits);
      expect(distanceText(m, 'imperial')).toBe(`${imperial.value} ${imperial.unit}`);
    },
  );

  it.each(SYSTEMS)(
    '%s: true to within the last digit shown, and never going backwards',
    (units) => {
      const r = rng(21);
      const distances = Array.from({ length: 1500 }, () => 10 ** (r() * 7)).sort((a, b) => a - b);
      for (const edge of [10_000, 100_000, 16_093.44, 160_934.4]) {
        for (let k = -40; k <= 40; k++) distances.push(edge * (1 + k / 4000));
      }
      distances.sort((a, b) => a - b);
      let previous = -1;
      for (const m of distances) {
        const q = formatDistance(m, units);
        const { value, halfStep } = si(q, M_PER);
        expect(Math.abs(value - m), `${m} m shown as ${q.value} ${q.unit}`).toBeLessThanOrEqual(
          halfStep * 1.0001,
        );
        expect(value, `${m} m`).toBeGreaterThanOrEqual(previous * (1 - 1e-12));
        previous = value;
      }
    },
  );
});

describe('shortLengthText', () => {
  it.each([
    [0, '0 m', '0 ft'],
    [0.4, '0 m', '1 ft'],
    [3, '3 m', '10 ft'],
    [25, '25 m', '82 ft'],
    [200, '200 m', '656 ft'],
    [300, '300 m', '984 ft'],
    [999, '999 m', `0${DECIMAL}62 mi`],
    [1000, `1${DECIMAL}00 km`, `0${DECIMAL}62 mi`],
    [1609.344, `1${DECIMAL}61 km`, `1${DECIMAL}00 mi`],
    [4200, `4${DECIMAL}20 km`, `2${DECIMAL}61 mi`],
    [15_000, `15${DECIMAL}00 km`, `9${DECIMAL}32 mi`],
  ])('%d m is "%s" or "%s"', (m, metric, imperial) => {
    expect(shortLengthText(m, 'metric')).toBe(metric);
    expect(shortLengthText(m, 'imperial')).toBe(imperial);
  });

  it('stays in metres up to a kilometre and in feet up to 1,000 ft', () => {
    for (let m = 0; m < 3000; m += 7.3) {
      expect(split(shortLengthText(m, 'metric')).unit).toBe(m >= 1000 ? 'km' : 'm');
      expect(split(shortLengthText(m, 'imperial')).unit).toBe(m >= 304.8 ? 'mi' : 'ft');
    }
  });

  it.each(SYSTEMS)(
    '%s: true to within the last digit shown, and never going backwards',
    (units) => {
      const r = rng(31);
      const lengths = Array.from({ length: 1500 }, () => 10 ** (r() * 5)).sort((a, b) => a - b);
      for (const edge of [1000, 304.8]) for (let k = -40; k <= 40; k++) lengths.push(edge + k / 20);
      lengths.sort((a, b) => a - b);
      let previous = -1;
      for (const m of lengths) {
        const text = shortLengthText(m, units);
        const { value, halfStep } = si(split(text), M_PER);
        expect(Math.abs(value - m), `${m} m shown as ${text}`).toBeLessThanOrEqual(
          halfStep * 1.0001,
        );
        expect(value, `${m} m`).toBeGreaterThanOrEqual(previous * (1 - 1e-12));
        previous = value;
      }
    },
  );
});

describe('durationText', () => {
  it.each([
    [1, '0:01'],
    [9, '0:09'],
    [59, '0:59'],
    [60, '1:00'],
    [61, '1:01'],
    [599, '9:59'],
    [600, '10:00'],
    [1725, '28:45'],
    [3599, '59:59'],
    [3600, '1:00:00'],
    [3661, '1:01:01'],
    [7384, '2:03:04'],
    [35_999, '9:59:59'],
    [36_000, '10:00:00'],
    [86_400, '24:00:00'],
    [360_000, '100:00:00'],
  ])('%d s is %s', (seconds, text) => {
    expect(durationText(seconds)).toBe(text);
  });

  it('rounds to whole seconds without ever showing 60 in a column', () => {
    expect(durationText(59.5)).toBe('1:00');
    expect(durationText(59.4)).toBe('0:59');
    expect(durationText(3599.5)).toBe('1:00:00');
    expect(durationText(3599.4)).toBe('59:59');
    expect(durationText(7199.9)).toBe('2:00:00');
  });

  it('is blank when there is no duration to show', () => {
    for (const nothing of [null, 0, -0, -1, -3600, NaN, Infinity, -Infinity]) {
      expect(durationText(nothing)).toBe('');
    }
  });

  it('reads back to the same number of seconds for 2,000 random durations', () => {
    const r = rng(41);
    for (let i = 0; i < 2000; i++) {
      const seconds = 0.5 + 10 ** (r() * 5.5);
      const text = durationText(seconds);
      expect(text, String(seconds)).toMatch(/^(?:[1-9]\d*:[0-5]\d|[1-5]?\d):[0-5]\d$/);
      const parts = text.split(':').map(Number);
      const total = parts.reduce((sum, p) => sum * 60 + p, 0);
      expect(total, `${seconds} s shown as ${text}`).toBe(Math.round(seconds));
      // Hours appear exactly when there is at least one.
      expect(parts.length).toBe(Math.round(seconds) >= 3600 ? 3 : 2);
    }
  });
});

// Dates are shown in the runner's own time zone. Whether a test can switch zones depends on how
// the test runner starts its workers, so that is found out first.
function inZone<T>(zone: string, body: () => T): T {
  const before = process.env['TZ'];
  process.env['TZ'] = zone;
  try {
    return body();
  } finally {
    if (before === undefined) delete process.env['TZ'];
    else process.env['TZ'] = before;
  }
}
const canSwitchZone =
  inZone('Pacific/Auckland', () => new Date(Date.UTC(2026, 0, 1)).getTimezoneOffset()) === -780 &&
  inZone('America/Los_Angeles', () => new Date(Date.UTC(2026, 0, 1)).getTimezoneOffset()) === 480;

describe('dates', () => {
  /** Whole numbers written in `text`, e.g. the day of the month and the year. */
  const numbersIn = (text: string) => (text.match(/\d+/g) ?? []).map(Number);

  it('shows day, month and year for a date; day without year for a day; month and year for a month', () => {
    const noon = new Date(2026, 11, 5, 12, 0, 0).getTime();
    expect(numbersIn(dateText(noon)).sort()).toEqual([2026, 5].sort());
    expect(numbersIn(dayText(noon))).toEqual([5]);
    expect(numbersIn(monthText(noon))).toEqual([2026]);
    // Each has words too (a month name; a weekday for the day form), not just digits.
    for (const text of [dateText(noon), dayText(noon), monthText(noon)]) {
      expect(text).toMatch(/\p{L}{3,}/u);
    }
    expect(dayText(noon).match(/\p{L}+/gu)?.length).toBeGreaterThanOrEqual(2);
    // The month is spelled the same in all three, long or short.
    const monthShort = dateText(noon).match(/\p{L}+/u)?.[0] ?? '';
    expect(monthText(noon).startsWith(monthShort.slice(0, 3))).toBe(true);
  });

  it("names the right weekday in a run's row, abbreviated so the row stays short", () => {
    const short = new Intl.DateTimeFormat(undefined, { weekday: 'short' });
    const long = new Intl.DateTimeFormat(undefined, { weekday: 'long' });
    const seen = new Set<string>();
    // 5 December 2026 is a Saturday; a week from there covers every weekday once.
    for (let day = 5; day < 12; day++) {
      const noon = new Date(2026, 11, day, 12).getTime();
      const text = dayText(noon);
      expect(text).toContain(short.format(noon));
      if (long.format(noon) !== short.format(noon)) expect(text).not.toContain(long.format(noon));
      expect(numbersIn(text)).toEqual([day]);
      seen.add(short.format(noon));
    }
    expect(seen.size).toBe(7);
    expect(new Date(2026, 11, 5, 12).getDay()).toBe(6);
  });

  it('changes at local midnight, not before and not after', () => {
    const lastSecond = new Date(2025, 11, 31, 23, 59, 59, 999).getTime();
    const firstSecond = new Date(2026, 0, 1, 0, 0, 0, 0).getTime();
    expect(numbersIn(dateText(lastSecond)).sort()).toEqual([2025, 31].sort());
    expect(numbersIn(dateText(firstSecond)).sort()).toEqual([1, 2026].sort());
    expect(numbersIn(dayText(lastSecond))).toEqual([31]);
    expect(numbersIn(dayText(firstSecond))).toEqual([1]);
    expect(monthText(lastSecond)).not.toBe(monthText(firstSecond));
    expect(numbersIn(monthText(lastSecond))).toEqual([2025]);
    // A leap day exists.
    expect(numbersIn(dateText(new Date(2028, 1, 29, 12).getTime())).sort()).toEqual(
      [2028, 29].sort(),
    );
  });

  it.skipIf(!canSwitchZone)('uses the date where the runner is, not the date in Greenwich', () => {
    // 18:00 on New Year's Eve in Greenwich: already 1 January in Auckland, still the 31st in LA.
    const instant = Date.UTC(2025, 11, 31, 18, 0, 0);
    inZone('Pacific/Auckland', () => {
      expect(numbersIn(dateText(instant)).sort()).toEqual([1, 2026].sort());
      expect(numbersIn(dayText(instant))).toEqual([1]);
      expect(numbersIn(monthText(instant))).toEqual([2026]);
    });
    inZone('America/Los_Angeles', () => {
      expect(numbersIn(dateText(instant)).sort()).toEqual([2025, 31].sort());
      expect(numbersIn(monthText(instant))).toEqual([2025]);
    });
    // 03:00 Greenwich on 1 March: the evening of 28 February in Los Angeles (2026 is no leap year).
    inZone('America/Los_Angeles', () => {
      expect(numbersIn(dateText(Date.UTC(2026, 2, 1, 3))).sort()).toEqual([2026, 28].sort());
    });
  });
});

describe('relativeTimeText', () => {
  const MIN = 60_000;
  const HOUR = 60 * MIN;
  const DAY = 24 * HOUR;
  /** Local noon, so that "a day ago" is also "yesterday" on the calendar. */
  const now = new Date(2026, 11, 5, 12, 0, 0).getTime();

  it.each([
    [0, 'just now'],
    [20_000, 'just now'],
    [MIN, '1 min ago'],
    [5 * MIN, '5 min ago'],
    [44 * MIN, '44 min ago'],
    [59 * MIN, '59 min ago'],
    [HOUR, '1 h ago'],
    [3 * HOUR, '3 h ago'],
    [11 * HOUR, '11 h ago'],
    [DAY, 'yesterday'],
    [3 * DAY, '3 days ago'],
    [30 * DAY, '30 days ago'],
    [400 * DAY, '400 days ago'],
  ])('%d ms ago is "%s"', (ago, text) => {
    expect(relativeTimeText(now - ago, now)).toBe(text);
  });

  it('treats a time in the future (a clock that was set back) as now', () => {
    for (const ahead of [1, 30_000, HOUR, 400 * DAY]) {
      expect(relativeTimeText(now + ahead, now)).toBe('just now');
    }
  });

  /** How long ago the text says it was, in minutes. */
  function minutesSaid(text: string): { minutes: number; halfStep: number } {
    if (text === 'just now') return { minutes: 0, halfStep: 1 };
    if (text === 'yesterday') return { minutes: 1440, halfStep: 720 };
    const m = /^(\d+) (min|h|days) ago$/.exec(text);
    if (!m) throw new Error(`unexpected text "${text}"`);
    const per = m[2] === 'min' ? 1 : m[2] === 'h' ? 60 : 1440;
    return { minutes: Number(m[1]) * per, halfStep: per / 2 };
  }

  it('is never off by more than half its own unit, and never makes older look newer', () => {
    const r = rng(51);
    const ages = Array.from({ length: 1500 }, () => 10 ** (r() * 8.5)).sort((a, b) => a - b);
    let previous = -1;
    for (const ago of ages) {
      const text = relativeTimeText(now - ago, now);
      const { minutes, halfStep } = minutesSaid(text);
      // The value is rounded to minutes, then to hours, then to days, so "35 h 30 min" can end
      // up as two days: allow each coarser unit the rounding of the finer ones beneath it.
      const slack = halfStep === 720 ? 30.5 : halfStep === 30 ? 0.5 : 0;
      expect(Math.abs(minutes - ago / MIN), `${ago} ms shown as "${text}"`).toBeLessThanOrEqual(
        halfStep + slack,
      );
      expect(minutes, `${ago} ms shown as "${text}"`).toBeGreaterThanOrEqual(previous);
      previous = minutes;
      expect(text).not.toMatch(/^1 days|^0 /);
    }
  });

  it('goes by the calendar from a day back, and by the clock within the last day', () => {
    const at = (day: number, hour: number, minute = 0) =>
      new Date(2026, 11, day, hour, minute).getTime();
    // Late last night, seen this morning: hours, like anything else less than a day ago.
    expect(relativeTimeText(at(4, 22), at(5, 9))).toBe('11 h ago');
    // The far ends of "yesterday": a minute past midnight, seen a minute before the next one.
    expect(relativeTimeText(at(4, 0, 1), at(5, 23, 59))).toBe('yesterday');
    expect(relativeTimeText(at(4, 23, 0), at(5, 23, 30))).toBe('yesterday');
    // Two dates back is two days ago, even when it is only a day and a half on the clock.
    expect(relativeTimeText(at(3, 23, 30), at(5, 10))).toBe('2 days ago');
    expect(relativeTimeText(at(1, 12), at(5, 12))).toBe('4 days ago');
    // Across the night the clocks go back (25 hours in the day), still whole days.
    const before = new Date(2026, 9, 24, 12).getTime();
    const after = new Date(2026, 9, 26, 12).getTime();
    expect(relativeTimeText(before, after)).toBe('2 days ago');
  });

  it('says "yesterday" for the day before today', () => {
    // Half past ten in the morning; yesterday afternoon and yesterday morning.
    const morning = new Date(2026, 11, 5, 10, 30).getTime();
    expect(relativeTimeText(new Date(2026, 11, 4, 9, 0).getTime(), morning)).toBe('yesterday');
    expect(relativeTimeText(new Date(2026, 11, 4, 2, 0).getTime(), morning)).toBe('yesterday');
  });

  // Once a bug, since fixed (src/app/format.ts relativeTimeText): "yesterday" is used for anything
  // that rounds to one day (23.5 to 36 hours ago), not for the previous calendar day. At 23:50,
  // something done at 00:20 the same day is "yesterday"; at 10:00 on Saturday, something done at
  // 23:30 on Thursday (34.5 hours earlier, two calendar days back) is "yesterday" too. Seen as
  // "Last sync yesterday."
  it('does not say "yesterday" for earlier today or for the day before yesterday', () => {
    const lateEvening = new Date(2026, 11, 5, 23, 50).getTime();
    const justAfterMidnight = new Date(2026, 11, 5, 0, 20).getTime();
    expect(relativeTimeText(justAfterMidnight, lateEvening)).not.toBe('yesterday');
    const saturdayMorning = new Date(2026, 11, 5, 10, 0).getTime();
    const thursdayNight = new Date(2026, 11, 3, 23, 30).getTime();
    expect(relativeTimeText(thursdayNight, saturdayMorning)).not.toBe('yesterday');
  });
});

describe('comparisonText', () => {
  const PITCH = 105 * 68; // a full-size football pitch, m²
  const CENTRAL_PARK = 3.41e6; // 843 acres, m²

  it('offers no comparison for less than one pitch', () => {
    for (const m2 of [0, 1, 500, PITCH - 1, -PITCH, -1e9]) expect(comparisonText(m2)).toBeNull();
  });

  it.each([
    [PITCH, 1, 1, 'football pitches'],
    [2.5 * PITCH, 2.5, 1, 'football pitches'],
    [9.4 * PITCH, 9.4, 1, 'football pitches'],
    [10 * PITCH, 10, 0, 'football pitches'],
    [35.4 * PITCH, 35, 0, 'football pitches'],
    [400 * PITCH, 400, 0, 'football pitches'],
    [CENTRAL_PARK, 1, 1, '× Central Park'],
    [2.5 * CENTRAL_PARK, 2.5, 1, '× Central Park'],
    [10 * CENTRAL_PARK, 10, 0, '× Central Park'],
    [1234 * CENTRAL_PARK, 1234, 0, '× Central Park'],
  ])('%d m² is about %d (%d decimals) %s', (m2, number, digits, what) => {
    const text = comparisonText(m2);
    expect(text).not.toBeNull();
    const m = /^about (\S+) (.+)$/.exec(text!);
    expect(m).not.toBeNull();
    expect(read(m![1]!)).toBeCloseTo(number, 6);
    expect(decimals(m![1]!)).toBe(digits);
    expect(m![2]).toBe(what);
  });

  it('is true to within the last digit shown, and a larger area never compares as smaller', () => {
    const r = rng(61);
    const areas = Array.from({ length: 1500 }, () => PITCH * 10 ** (r() * 7)).sort((a, b) => a - b);
    for (const edge of [10 * PITCH, CENTRAL_PARK, 10 * CENTRAL_PARK]) {
      for (let k = -40; k <= 40; k++) areas.push(edge * (1 + k / 4000));
    }
    areas.sort((a, b) => a - b);
    let previous = -1;
    for (const m2 of areas) {
      const text = comparisonText(m2);
      const m = /^about (\S+) (football pitches|× Central Park)$/.exec(text ?? '');
      expect(m, `${m2} m²: "${text}"`).not.toBeNull();
      const per = m![2] === 'football pitches' ? PITCH : CENTRAL_PARK;
      const shown = read(m![1]!) * per;
      const halfStep = 0.5 * 10 ** -decimals(m![1]!) * per;
      expect(Math.abs(shown - m2), `${m2} m²: "${text}"`).toBeLessThanOrEqual(halfStep * 1.0001);
      expect(shown, `${m2} m²: "${text}"`).toBeGreaterThanOrEqual(previous * (1 - 1e-12));
      previous = shown;
      // Central Park is only brought in once the area is at least one of it.
      if (m![2] === '× Central Park') expect(m2).toBeGreaterThanOrEqual(CENTRAL_PARK);
    }
  });
});

describe('just under a change of precision or unit', () => {
  // The number of decimals follows the value as it reads, so there is never a "10.00" next to
  // "10.0", and a length of 999.6 m is not "1000 m" one step before "1.00 km".
  it('does not show more digits than its neighbours', () => {
    expect(distanceText(9996, 'metric')).toBe(`10${DECIMAL}0 km`);
    expect(distanceText(9994, 'metric')).toBe(`9${DECIMAL}99 km`);
    expect(distanceText(99_960, 'metric')).toBe('100 km');
    expect(distanceText(99_940, 'metric')).toBe(`99${DECIMAL}9 km`);
    expect(areaText(99_960, 'metric')).toBe(`10${DECIMAL}0 ha`);
    expect(areaText(9_996_000, 'metric')).toBe(`10${DECIMAL}0 km²`);
    expect(areaText(9999.6, 'metric')).toBe(`1${DECIMAL}00 ha`);
    expect(areaText(9999.4, 'metric')).toBe(`9${GROUP}999 m²`);
    expect(shortLengthText(999.6, 'metric')).toBe(`1${DECIMAL}00 km`);
    expect(shortLengthText(999.4, 'metric')).toBe('999 m');
    expect(shortLengthText(304.75, 'imperial')).toBe(`0${DECIMAL}19 mi`);
    expect(shortLengthText(304.6, 'imperial')).toBe('999 ft');
    expect(comparisonText(9.96 * 7140)).toBe('about 10 football pitches');
    expect(comparisonText(9.94 * 7140)).toBe(`about 9${DECIMAL}9 football pitches`);
  });

  it('never calls an acre and a bit "1.00 acre" and the exact acre something else', () => {
    for (const m2 of [4030.7, 4046.8564224, 4062.9]) {
      expect(areaText(m2, 'imperial')).toBe(`1${DECIMAL}00 acres`);
    }
  });
});

describe('plural', () => {
  it('uses the singular for exactly one, the plural for everything else', () => {
    expect(plural(0, 'run')).toBe('0 runs');
    expect(plural(1, 'run')).toBe('1 run');
    expect(plural(2, 'run')).toBe('2 runs');
    expect(plural(11, 'loop')).toBe('11 loops');
    expect(plural(21, 'loop')).toBe('21 loops');
    expect(plural(1234, 'loop')).toBe(`1${GROUP}234 loops`);
    expect(plural(1, 'activity', 'activities')).toBe('1 activity');
    expect(plural(3, 'activity', 'activities')).toBe('3 activities');
    expect(plural(0, 'activity', 'activities')).toBe('0 activities');
  });
});

describe('sport names', () => {
  it('has a singular and a plural for every sport, distinct and capitalised', () => {
    expect(Object.keys(SPORT_LABEL).sort()).toEqual([...ALL_SPORTS].sort());
    expect(Object.keys(SPORT_PLURAL).sort()).toEqual([...ALL_SPORTS].sort());
    for (const sport of ALL_SPORTS) {
      expect(SPORT_LABEL[sport]).toMatch(/^[A-Z][a-z]+( [a-z]+)*$/);
      expect(SPORT_PLURAL[sport]).toMatch(/^[A-Z][a-z]+( [a-z]+)*s$/);
      expect(SPORT_PLURAL[sport]).not.toBe(SPORT_LABEL[sport]);
    }
    expect(new Set(Object.values(SPORT_LABEL)).size).toBe(ALL_SPORTS.length);
    expect(new Set(Object.values(SPORT_PLURAL)).size).toBe(ALL_SPORTS.length);
  });
});

describe('numbers that are not numbers', () => {
  const BROKEN = /NaN|Infinity|∞|Invalid|undefined|null/;

  it('a duration that is not a number is simply left out', () => {
    for (const bad of [NaN, Infinity, -Infinity]) expect(durationText(bad)).toBe('');
  });

  it('nothing throws on them', () => {
    for (const bad of [NaN, Infinity, -Infinity]) {
      for (const units of SYSTEMS) {
        expect(() => formatArea(bad, units)).not.toThrow();
        expect(() => formatDistance(bad, units)).not.toThrow();
        expect(() => shortLengthText(bad, units)).not.toThrow();
      }
      expect(() => comparisonText(bad)).not.toThrow();
      expect(() => relativeTimeText(bad, Date.now())).not.toThrow();
      expect(() => relativeTimeText(Date.now(), bad)).not.toThrow();
      expect(() => dateText(bad)).not.toThrow();
      expect(() => dayText(bad)).not.toThrow();
      expect(() => monthText(bad)).not.toThrow();
      expect(() => plural(bad, 'run')).not.toThrow();
    }
  });

  // Once a bug, since fixed (src/app/format.ts): only durationText checks for values that are not
  // finite numbers. The others print them: formatArea(NaN) is "NaN m²" (its Math.max(0, ...) guard
  // lets NaN through), formatDistance(NaN) "NaN km", shortLengthText(NaN) "NaN m",
  // comparisonText(NaN) falls through every comparison to "about NaN × Central Park",
  // relativeTimeText(NaN, now) is "NaN days ago" and dateText(NaN) "Invalid Date". A negative
  // distance prints "-0.00 mi". One way there needs no broken arithmetic at all: a start time that
  // is a perfectly finite number but further off than a date can express (beyond ±8.64e15 ms), as a
  // hand-edited backup can hold, gives "Invalid Date" for the day, the date and the month heading.
  it('never puts "NaN", "∞" or "Invalid Date" on screen', () => {
    const shown: string[] = [];
    const beyondAnyCalendar = 8.64e15 + 1;
    shown.push(dateText(beyondAnyCalendar), dayText(beyondAnyCalendar), monthText(1e17));
    for (const bad of [NaN, Infinity]) {
      for (const units of SYSTEMS) {
        shown.push(areaText(bad, units), distanceText(bad, units), shortLengthText(bad, units));
      }
      shown.push(comparisonText(bad) ?? '');
      shown.push(relativeTimeText(bad, Date.now()), relativeTimeText(Date.now(), bad));
      shown.push(dateText(bad), dayText(bad), monthText(bad));
    }
    for (const units of SYSTEMS) shown.push(distanceText(-5, units));
    for (const text of shown) {
      expect(text).not.toMatch(BROKEN);
      expect(text).not.toMatch(/^[-−]/);
    }
  });
});
