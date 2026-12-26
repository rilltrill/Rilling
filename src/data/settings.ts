import { DEFAULT_LOOP_PARAMS, type LoopParams, type Sport } from '../core/types';

/**
 * The widest "near miss" on offer. The same distance is the narrowest loop that still counts
 * (see MIN_WIDTH_M in core/geo/loops.ts), and city blocks 40 to 60 m wide are common, so the
 * setting stops short of them.
 */
export const MAX_GAP_M = 40;
/** The largest "Smallest loop" on offer: a setting beyond it could not be shown or undone. */
export const MAX_MIN_AREA_M2 = 25_000;

export type Units = 'metric' | 'imperial';
export type MapTheme = 'dark' | 'light';
export type ViewMode = 'territory' | 'heat';

export interface Settings {
  units: Units;
  /** Territory colour (also the app's accent), as #rrggbb. */
  color: string;
  /** Which sports claim territory. */
  countedSports: Sport[];
  loopParams: LoopParams;
  mapTheme: MapTheme;
  showRoutes: boolean;
  viewMode: ViewMode;
}

export const TERRITORY_COLORS: { name: string; value: string }[] = [
  { name: 'Volt', value: '#c6ff3d' },
  { name: 'Cyan', value: '#35e0ff' },
  { name: 'Magenta', value: '#ff4fd8' },
  { name: 'Ember', value: '#ff7a3d' },
  { name: 'Violet', value: '#a78bff' },
  { name: 'Mint', value: '#3dffb0' },
];

export const DEFAULT_SETTINGS: Settings = {
  units: defaultUnits(),
  color: TERRITORY_COLORS[0]!.value,
  countedSports: ['run', 'trail-run'],
  loopParams: { ...DEFAULT_LOOP_PARAMS },
  mapTheme: 'dark',
  showRoutes: true,
  viewMode: 'territory',
};

function defaultUnits(): Units {
  try {
    const region = new Intl.Locale(navigator.language).maximize().region;
    return region === 'US' || region === 'LR' || region === 'MM' ? 'imperial' : 'metric';
  } catch {
    return 'metric';
  }
}

const KEY = 'rilling.settings.v1';
/** Where the settings are kept, for whoever needs to know when another tab changes them. */
export const SETTINGS_KEY = KEY;
const SPORTS: Sport[] = ['run', 'trail-run', 'walk', 'hike', 'ride', 'other'];

function num(v: unknown, fallback: number, lo: number, hi: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : fallback;
}

/** Accepts anything (old versions, hand-edited backups) and returns valid settings. */
export function sanitizeSettings(raw: unknown): Settings {
  const d = DEFAULT_SETTINGS;
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const lp = (r.loopParams && typeof r.loopParams === 'object' ? r.loopParams : {}) as Record<
    string,
    unknown
  >;
  const sports = Array.isArray(r.countedSports)
    ? SPORTS.filter((s) => (r.countedSports as unknown[]).includes(s))
    : [];
  // Only the colours on offer: every one of them was checked for legible text and map shading,
  // and any other colour (a hand-edited backup, say) could not be picked again once changed.
  const stored = typeof r.color === 'string' ? r.color.toLowerCase() : '';
  const color = TERRITORY_COLORS.find((c) => c.value === stored)?.value ?? d.color;
  return {
    units: r.units === 'imperial' || r.units === 'metric' ? r.units : d.units,
    color,
    // A copy, so that nobody who changes the list they were given changes the defaults with it.
    countedSports: sports.length ? sports : [...d.countedSports],
    loopParams: {
      gapM: num(lp.gapM, d.loopParams.gapM, 5, MAX_GAP_M),
      finishSnapM: num(lp.finishSnapM, d.loopParams.finishSnapM, 0, 300),
      minAreaM2: num(lp.minAreaM2, d.loopParams.minAreaM2, 0, MAX_MIN_AREA_M2),
    },
    mapTheme: r.mapTheme === 'light' || r.mapTheme === 'dark' ? r.mapTheme : d.mapTheme,
    showRoutes: typeof r.showRoutes === 'boolean' ? r.showRoutes : d.showRoutes,
    viewMode: r.viewMode === 'heat' || r.viewMode === 'territory' ? r.viewMode : d.viewMode,
  };
}

export function loadSettings(): Settings {
  try {
    const text = localStorage.getItem(KEY);
    return sanitizeSettings(text ? JSON.parse(text) : null);
  } catch {
    return sanitizeSettings(null);
  }
}

export function saveSettings(settings: Settings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(settings));
  } catch {
    // Private browsing or a full disk: the app still works, it just forgets on reload.
  }
}
