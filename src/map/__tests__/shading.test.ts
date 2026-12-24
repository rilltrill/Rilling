import { describe, expect, it } from 'vitest';
import {
  LAP_OPACITY,
  MAP_BACKGROUND,
  TERRITORY_OPACITY,
  mix,
  shadeAfter,
  shadeColor,
  territoryFill,
} from '../shading';

/** How bright a #rrggbb colour is, 0 to 1 (the usual weighting of red, green and blue). */
function brightness(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  return (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
}

const THEMES = ['dark', 'light'] as const;

describe('mix', () => {
  it('goes from the first colour to the second', () => {
    expect(mix('#000000', '#ffffff', 0)).toBe('#000000');
    expect(mix('#000000', '#ffffff', 1)).toBe('#ffffff');
    expect(mix('#000000', '#ffffff', 0.5)).toBe('#808080');
    expect(mix('#102030', '#102030', 0.3)).toBe('#102030');
  });

  it('always answers with a full six-digit colour', () => {
    expect(mix('#000001', '#000003', 0.5)).toBe('#000002');
    expect(mix('#0b0d10', '#c6ff3d', 0.26)).toMatch(/^#[0-9a-f]{6}$/);
  });
});

describe('the "how often" shading', () => {
  it.each(THEMES)(
    'never shows ground circled once fainter than the ordinary view (%s map)',
    (theme) => {
      expect(shadeAfter(1, theme)).toBeGreaterThan(TERRITORY_OPACITY[theme]);
      // Ground in the territory that no current loop covers keeps its usual strength.
      expect(shadeAfter(0, theme)).toBeCloseTo(TERRITORY_OPACITY[theme], 10);
    },
  );

  it.each(THEMES)('gets stronger with every lap and never quite solid (%s map)', (theme) => {
    let previous = shadeAfter(0, theme);
    for (let laps = 1; laps <= 60; laps++) {
      const now = shadeAfter(laps, theme);
      expect(now).toBeGreaterThan(previous);
      expect(now).toBeLessThan(1);
      previous = now;
    }
    // One lap adds what one layer of loops adds on top of the territory.
    const one = shadeAfter(1, theme);
    expect(one).toBeCloseTo(
      TERRITORY_OPACITY[theme] + (1 - TERRITORY_OPACITY[theme]) * LAP_OPACITY[theme],
      10,
    );
  });

  it.each(THEMES)('keeps the three steps of the key well apart (%s map)', (theme) => {
    const [once, five, twenty] = [1, 5, 20].map((laps) => shadeAfter(laps, theme)) as [
      number,
      number,
      number,
    ];
    expect(five - once).toBeGreaterThan(0.15);
    expect(twenty - five).toBeGreaterThan(0.15);
  });

  it('treats nonsense lap counts as none', () => {
    expect(shadeAfter(-3, 'dark')).toBeCloseTo(TERRITORY_OPACITY.dark, 10);
    expect(shadeAfter(2.9, 'dark')).toBe(shadeAfter(2, 'dark'));
  });
});

describe('shadeColor', () => {
  it('moves from the map background towards the territory colour as laps add up', () => {
    const color = '#c6ff3d';
    const dark = [1, 5, 20].map((laps) => brightness(shadeColor(laps, color, 'dark')));
    expect(dark[0]!).toBeGreaterThan(brightness(MAP_BACKGROUND.dark));
    expect(dark[1]!).toBeGreaterThan(dark[0]!);
    expect(dark[2]!).toBeGreaterThan(dark[1]!);
    expect(dark[2]!).toBeLessThanOrEqual(brightness(color));
    // On the light map the colour is darker than the background, so the steps run the other way.
    const light = [1, 5, 20].map((laps) => brightness(shadeColor(laps, color, 'light')));
    expect(light[0]!).toBeLessThan(brightness(MAP_BACKGROUND.light));
    expect(light[1]!).toBeLessThan(light[0]!);
    expect(light[2]!).toBeLessThan(light[1]!);
  });

  it('deepens the colour a little on the light map only', () => {
    expect(territoryFill('#c6ff3d', 'dark')).toBe('#c6ff3d');
    expect(brightness(territoryFill('#c6ff3d', 'light'))).toBeLessThan(brightness('#c6ff3d'));
  });
});
