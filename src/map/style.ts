import type { LayerSpecification, StyleSpecification } from 'maplibre-gl';
import type { MapTheme } from '../data/settings';
import { MAP_BACKGROUND } from './shading';

/**
 * Background maps. No API key anywhere: the app asks free public tile servers and, when none of
 * them answers, falls back to a plain background so the territory is still drawn (offline, on a
 * plane, or the day a free service shuts down).
 *
 * To use another map, change the addresses here; nothing else depends on them.
 */
const BASEMAPS: Record<MapTheme, string[]> = {
  dark: [
    'https://tiles.openfreemap.org/styles/dark',
    'https://tiles.versatiles.org/assets/styles/colorful-dark/style.json',
  ],
  light: [
    'https://tiles.openfreemap.org/styles/positron',
    'https://tiles.versatiles.org/assets/styles/colorful/style.json',
  ],
};

/** How long one map server gets to answer before the next is tried. */
const STYLE_TIMEOUT_MS = 7000;

export interface Basemap {
  style: StyleSpecification;
  /** False when no map server could be reached and only a plain background is shown. */
  online: boolean;
}

export function blankStyle(theme: MapTheme): StyleSpecification {
  return {
    version: 8,
    name: 'blank',
    sources: {},
    layers: [
      {
        id: 'background',
        type: 'background',
        paint: { 'background-color': MAP_BACKGROUND[theme] },
      },
    ],
  };
}

/** `?map=blank` in the address forces the plain background (used by the automated tests). */
export function wantsBlankMap(): boolean {
  return new URLSearchParams(location.search).get('map') === 'blank';
}

/** Where the style file itself lives, as a full address; null when that cannot be worked out. */
function styleBase(styleUrl: string): URL | null {
  try {
    return new URL(styleUrl);
  } catch {
    // Written relative to the app (a style file kept next to it): complete it from the page.
  }
  try {
    const page = typeof document !== 'undefined' ? document.baseURI : location.href;
    return new URL(styleUrl, page);
  } catch {
    return null;
  }
}

/**
 * Styles are handed to the map as objects, so addresses relative to the style file must be fixed
 * up. Done by hand rather than with `new URL(value, base)`, which would spell the {z}/{x}/{y}
 * placeholders the map fills in as %7Bz%7D and so on. Anything that is not an address, or that
 * cannot be completed because the style's own address is unknown, is handed back as it came.
 */
export function absolute(value: string, styleUrl: string): string {
  if (typeof value !== 'string' || value === '') return value;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return value;
  const base = styleBase(styleUrl);
  if (!base) return value;
  if (value.startsWith('//')) return `${base.protocol}${value}`;
  if (value.startsWith('/')) return `${base.origin}${value}`;
  return `${base.origin}${base.pathname.replace(/[^/]*$/, '')}${value}`;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * Check that what a map server sent is a style, and complete the addresses in it. Null when it is
 * not a style, or when one of the pieces looked at here is of the wrong kind (a source that is
 * not a source, a font address that is a number): the map would refuse such a style and show
 * nothing, so it is turned down here, on purpose, and the next server gets its chance.
 */
export function normalise(raw: unknown, styleUrl: string): StyleSpecification | null {
  if (!isRecord(raw) || raw['version'] !== 8 || !Array.isArray(raw['layers'])) return null;
  const { glyphs, sprite, sources } = raw;
  if (!isRecord(sources)) return null;

  if (glyphs !== undefined) {
    if (typeof glyphs !== 'string') return null;
    raw['glyphs'] = absolute(glyphs, styleUrl);
  }

  if (typeof sprite === 'string') raw['sprite'] = absolute(sprite, styleUrl);
  else if (Array.isArray(sprite)) {
    const entries: Record<string, unknown>[] = [];
    for (const entry of sprite as unknown[]) {
      if (!isRecord(entry) || typeof entry['url'] !== 'string') return null;
      entries.push({ ...entry, url: absolute(entry['url'], styleUrl) });
    }
    raw['sprite'] = entries;
  } else if (sprite !== undefined) return null;

  for (const source of Object.values(sources)) {
    if (!isRecord(source)) return null;
    const { url, tiles } = source;
    if (url !== undefined) {
      if (typeof url !== 'string') return null;
      source['url'] = absolute(url, styleUrl);
    }
    if (tiles !== undefined) {
      if (!Array.isArray(tiles) || tiles.some((t) => typeof t !== 'string')) return null;
      source['tiles'] = (tiles as string[]).map((t) => absolute(t, styleUrl));
    }
  }
  return raw as unknown as StyleSpecification;
}

export async function loadBasemap(theme: MapTheme): Promise<Basemap> {
  if (wantsBlankMap()) return { style: blankStyle(theme), online: false };
  for (const url of BASEMAPS[theme]) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(STYLE_TIMEOUT_MS) });
      if (!res.ok) continue;
      const style = normalise(await res.json(), url);
      if (style) return { style, online: true };
    } catch {
      // unreachable or too slow: try the next one
    }
  }
  return { style: blankStyle(theme), online: false };
}

/**
 * The layer our own layers go underneath, so that place and street names stay readable on top of
 * the territory. "The first symbol layer" is the usual recipe but is wrong for several styles
 * (their first symbol layer is a water label far down the stack, which would put roads and
 * buildings over the territory), hence: the first text layer that is not a water label.
 */
export function labelLayerId(layers: readonly LayerSpecification[]): string | undefined {
  const isText = (l: LayerSpecification) =>
    l.type === 'symbol' && !!(l.layout as Record<string, unknown> | undefined)?.['text-field'];
  const sourceLayer = (l: LayerSpecification) =>
    (l as { 'source-layer'?: string })['source-layer'] ?? '';
  const preferred = layers.find(
    (l) => isText(l) && !/water/i.test(sourceLayer(l)) && !/water/i.test(l.id),
  );
  return (preferred ?? layers.find(isText))?.id;
}
