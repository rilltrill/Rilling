import type { Sport } from '../core/types';
import type { Units } from '../data/settings';

const M2_PER_KM2 = 1_000_000;
const M2_PER_MI2 = 2_589_988.110336;
const M2_PER_ACRE = 4046.8564224;
const M2_PER_HA = 10_000;
const M_PER_MI = 1609.344;

export interface Quantity {
  value: string;
  unit: string;
}

function trim(n: number, digits: number): string {
  return n.toLocaleString(undefined, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

/**
 * Three significant digits or so: two decimals under ten, one under a hundred, none above. The
 * number of decimals is chosen from the value as it will read, so 9.996 is "10.0", not "10.00".
 */
function tiered(n: number): string {
  return trim(n, n >= 99.95 ? 0 : n >= 9.995 ? 1 : 2);
}

/** A quantity that cannot be negative; anything that is not a number at all counts as nothing. */
function amount(n: number): number {
  return Number.isFinite(n) ? Math.max(0, n) : 0;
}

const FT2_PER_M2 = 10.763910416709722;

/**
 * Area in the unit a person would say out loud: small areas in m² / ft², block-sized in
 * hectares / acres, neighbourhood-sized and up in km² / mi².
 */
export function formatArea(m2: number, units: Units): Quantity {
  const a = amount(m2);
  if (units === 'imperial') {
    const mi2 = a / M2_PER_MI2;
    if (mi2 >= 0.1) return { value: tiered(mi2), unit: 'mi²' };
    const acres = a / M2_PER_ACRE;
    // Hundredths of an acre are steps of 40 m²: too coarse for a small loop or a small gain,
    // which would read "0.00 acres".
    if (acres < 0.1) return { value: trim(Math.round(a * FT2_PER_M2), 0), unit: 'ft²' };
    return { value: tiered(acres), unit: 'acres' };
  }
  const km2 = a / M2_PER_KM2;
  if (km2 >= 0.1) return { value: tiered(km2), unit: 'km²' };
  if (Math.round(a) >= M2_PER_HA) return { value: tiered(a / M2_PER_HA), unit: 'ha' };
  return { value: trim(Math.round(a), 0), unit: 'm²' };
}

export function areaText(m2: number, units: Units): string {
  const q = formatArea(m2, units);
  return `${q.value} ${q.unit}`;
}

export function formatDistance(m: number, units: Units): Quantity {
  const d = amount(m);
  if (units === 'imperial') return { value: tiered(d / M_PER_MI), unit: 'mi' };
  return { value: tiered(d / 1000), unit: 'km' };
}

export function distanceText(m: number, units: Units): string {
  const q = formatDistance(m, units);
  return `${q.value} ${q.unit}`;
}

/** Short lengths (gaps, tolerances): metres or feet, and kilometres or miles from a thousand up. */
export function shortLengthText(m: number, units: Units): string {
  const d = amount(m);
  if (units === 'imperial') {
    const ft = Math.round(d * 3.28084);
    return ft >= 1000 ? `${trim(d / M_PER_MI, 2)} mi` : `${ft} ft`;
  }
  return Math.round(d) >= 1000 ? `${trim(d / 1000, 2)} km` : `${Math.round(d)} m`;
}

export function durationText(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return '';
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
    : `${m}:${String(sec).padStart(2, '0')}`;
}

/** Shown in place of a date that no calendar can express (a damaged backup, say). */
const NO_DATE = 'Undated';

function dateWith(ms: number, options: Intl.DateTimeFormatOptions): string {
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? NO_DATE : date.toLocaleDateString(undefined, options);
}

export function dateText(ms: number): string {
  return dateWith(ms, { day: 'numeric', month: 'short', year: 'numeric' });
}

export function dayText(ms: number): string {
  return dateWith(ms, { weekday: 'short', day: 'numeric', month: 'short' });
}

export function monthText(ms: number): string {
  return dateWith(ms, { month: 'long', year: 'numeric' });
}

/** Whole days between the calendar dates of two moments, as the device's clock counts days. */
function calendarDaysBetween(earlier: number, later: number): number {
  const midnight = (ms: number) => {
    const d = new Date(ms);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  };
  // Rounded: a day is 23 or 25 hours long when the clocks change.
  return Math.round((midnight(later) - midnight(earlier)) / 86_400_000);
}

export function relativeTimeText(ms: number, now: number): string {
  if (Number.isNaN(new Date(ms).getTime()) || Number.isNaN(new Date(now).getTime())) {
    return 'some time ago';
  }
  const diff = Math.max(0, now - ms);
  const min = Math.round(diff / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const hours = Math.round(min / 60);
  // "Yesterday" is the day before today on the calendar, not "about 24 hours ago": late in the
  // evening this morning is not yesterday, and Thursday night is not Saturday's yesterday.
  const days = calendarDaysBetween(ms, now);
  if (days <= 0 || hours < 24) return `${hours} h ago`;
  return days === 1 ? 'yesterday' : `${days.toLocaleString()} days ago`;
}

export const SPORT_LABEL: Record<Sport, string> = {
  run: 'Run',
  'trail-run': 'Trail run',
  walk: 'Walk',
  hike: 'Hike',
  ride: 'Ride',
  other: 'Other',
};

export const SPORT_PLURAL: Record<Sport, string> = {
  run: 'Runs',
  'trail-run': 'Trail runs',
  walk: 'Walks',
  hike: 'Hikes',
  ride: 'Rides',
  other: 'Other activities',
};

/** Something to picture: how many football pitches (7,140 m²) the area is. */
export function comparisonText(m2: number): string | null {
  if (!Number.isFinite(m2)) return null;
  const pitches = m2 / 7140;
  if (pitches < 1) return null;
  if (pitches < 9.95) return `about ${trim(pitches, 1)} football pitches`;
  if (m2 < 3_410_000) return `about ${trim(Math.round(pitches), 0)} football pitches`;
  const parks = m2 / 3_410_000;
  return `about ${trim(parks, parks >= 9.95 ? 0 : 1)} × Central Park`;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}
