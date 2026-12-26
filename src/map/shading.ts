import type { MapTheme } from '../data/settings';

/**
 * How the territory is shaded on the map. Kept apart from the map itself (which is a large,
 * separately loaded file) so that the key beside the map buttons can show the very same shades.
 */

/** The plain colour behind everything, also what is shown when no background map can be loaded. */
export const MAP_BACKGROUND: Record<MapTheme, string> = { dark: '#0b0d10', light: '#eef0ec' };

/** How solid the territory is drawn. */
export const TERRITORY_OPACITY: Record<MapTheme, number> = { dark: 0.26, light: 0.34 };

/**
 * In the "how often" view every run's loops are laid over the territory once more, each this
 * solid, so ground circled many times builds up. The territory itself stays underneath at its
 * usual strength: ground circled once is never fainter than in the ordinary view.
 */
export const LAP_OPACITY: Record<MapTheme, number> = { dark: 0.1, light: 0.12 };

/** Blend two #rrggbb colours: t = 0 gives `a`, t = 1 gives `b`. */
export function mix(a: string, b: string, t: number): string {
  const pa = parseInt(a.slice(1), 16);
  const pb = parseInt(b.slice(1), 16);
  const ch = (shift: number) => {
    const x = (pa >> shift) & 255;
    const y = (pb >> shift) & 255;
    return Math.round(x + (y - x) * t);
  };
  return `#${((1 << 24) | (ch(16) << 16) | (ch(8) << 8) | ch(0)).toString(16).slice(1)}`;
}

/** The colour the territory is filled with: on a light map the bright colours are deepened a little. */
export function territoryFill(color: string, theme: MapTheme): string {
  return theme === 'dark' ? color : mix(color, '#000000', 0.18);
}

/** How solid ground looks in the "how often" view after being circled `laps` times. */
export function shadeAfter(laps: number, theme: MapTheme): number {
  const n = Math.max(0, Math.floor(laps));
  return 1 - (1 - TERRITORY_OPACITY[theme]) * (1 - LAP_OPACITY[theme]) ** n;
}

/** That shade as a plain colour, as it comes out on the plain map background. */
export function shadeColor(laps: number, color: string, theme: MapTheme): string {
  return mix(MAP_BACKGROUND[theme], territoryFill(color, theme), shadeAfter(laps, theme));
}
