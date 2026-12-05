import type { LayerSpecification, StyleSpecification } from 'maplibre-gl';
import type { MapTheme } from '../data/settings';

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

const BACKGROUND: Record<MapTheme, string> = { dark: '#0b0d10', light: '#eef0ec' };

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
      { id: 'background', type: 'background', paint: { 'background-color': BACKGROUND[theme] } },
    ],
  };
}

/** `?map=blank` in the address forces the plain background (used by the automated tests). */
export function wantsBlankMap(): boolean {
  return new URLSearchParams(location.search).get('map') === 'blank';
}

/** Styles are handed to the map as objects, so addresses relative to the style file must be fixed up. */
function absolute(value: string, styleUrl: string): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return value;
  const base = new URL(styleUrl);
  if (value.startsWith('//')) return `${base.protocol}${value}`;
  if (value.startsWith('/')) return `${base.origin}${value}`;
  return `${base.origin}${base.pathname.replace(/[^/]*$/, '')}${value}`;
}

function normalise(raw: unknown, styleUrl: string): StyleSpecification | null {
  const style = raw as StyleSpecification | null;
  if (
    !style ||
    style.version !== 8 ||
    !Array.isArray(style.layers) ||
    typeof style.sources !== 'object'
  )
    return null;
  if (typeof style.glyphs === 'string') style.glyphs = absolute(style.glyphs, styleUrl);
  if (typeof style.sprite === 'string') style.sprite = absolute(style.sprite, styleUrl);
  else if (Array.isArray(style.sprite)) {
    style.sprite = style.sprite.map((s) => ({ ...s, url: absolute(s.url, styleUrl) }));
  }
  for (const source of Object.values(style.sources) as { url?: string; tiles?: string[] }[]) {
    if (typeof source.url === 'string') source.url = absolute(source.url, styleUrl);
    if (Array.isArray(source.tiles)) source.tiles = source.tiles.map((t) => absolute(t, styleUrl));
  }
  return style;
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
