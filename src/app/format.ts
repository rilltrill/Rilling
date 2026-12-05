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
 * Area in the unit a person would say out loud: small areas in m² / acres, block-sized in
 * hectares / acres, neighbourhood-sized and up in km² / mi².
 */
export function formatArea(m2: number, units: Units): Quantity {
  const a = Math.max(0, m2);
  if (units === 'imperial') {
    const mi2 = a / M2_PER_MI2;
    if (mi2 >= 0.1) return { value: trim(mi2, mi2 >= 100 ? 0 : mi2 >= 10 ? 1 : 2), unit: 'mi²' };
    const acres = a / M2_PER_ACRE;
    return {
      value: trim(acres, acres >= 100 ? 0 : acres >= 10 ? 1 : 2),
      unit: acres === 1 ? 'acre' : 'acres',
    };
  }
  const km2 = a / M2_PER_KM2;
  if (km2 >= 0.1) return { value: trim(km2, km2 >= 100 ? 0 : km2 >= 10 ? 1 : 2), unit: 'km²' };
  const ha = a / M2_PER_HA;
  if (ha >= 1) return { value: trim(ha, ha >= 10 ? 1 : 2), unit: 'ha' };
  return { value: trim(Math.round(a), 0), unit: 'm²' };
}

export function areaText(m2: number, units: Units): string {
  const q = formatArea(m2, units);
  return `${q.value} ${q.unit}`;
}

export function formatDistance(m: number, units: Units): Quantity {
  if (units === 'imperial') {
    const mi = m / M_PER_MI;
    return { value: trim(mi, mi >= 100 ? 0 : mi >= 10 ? 1 : 2), unit: 'mi' };
  }
  const km = m / 1000;
  return { value: trim(km, km >= 100 ? 0 : km >= 10 ? 1 : 2), unit: 'km' };
}

export function distanceText(m: number, units: Units): string {
  const q = formatDistance(m, units);
  return `${q.value} ${q.unit}`;
}

/** Short lengths (gaps, tolerances): metres or feet/yards. */
export function shortLengthText(m: number, units: Units): string {
  if (units === 'imperial') {
    const ft = m * 3.28084;
    return ft >= 1000 ? `${trim(m / M_PER_MI, 2)} mi` : `${Math.round(ft)} ft`;
  }
  return m >= 1000 ? `${trim(m / 1000, 2)} km` : `${Math.round(m)} m`;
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

export function dateText(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

export function dayText(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  });
}

export function monthText(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
}

export function relativeTimeText(ms: number, now: number): string {
  const diff = Math.max(0, now - ms);
  const min = Math.round(diff / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const hours = Math.round(min / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? 'yesterday' : `${days} days ago`;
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
  const pitches = m2 / 7140;
  if (pitches < 1) return null;
  if (pitches < 10) return `about ${trim(pitches, 1)} football pitches`;
  if (m2 < 3_410_000) return `about ${trim(Math.round(pitches), 0)} football pitches`;
  const parks = m2 / 3_410_000;
  return `about ${trim(parks, parks >= 10 ? 0 : 1)} × Central Park`;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}
