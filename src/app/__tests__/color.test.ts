import { describe, expect, it, vi } from 'vitest';
import { TERRITORY_COLORS } from '../../data/settings';
import { chartColor, inkOn } from '../color';

// On a busy machine a test here can take many times longer than usual, so the limit on how long
// a test may run is a generous one. A test that hangs still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

/**
 * Colour is checked here with yardsticks written out independently of the code under test:
 * OKLCH (lightness, colourfulness, hue; the published OKLab matrices) for "same hue, calmer
 * lightness", and for text legibility both the WCAG 2 contrast ratio and the newer APCA
 * lightness contrast, which disagree with each other on mid-tone backgrounds.
 */

const HEX = /^#[0-9a-f]{6}$/;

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

function randomHex(r: () => number): string {
  return `#${Math.floor(r() * 0x1000000)
    .toString(16)
    .padStart(6, '0')}`;
}

function channels(hex: string): [number, number, number] {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
}

const linear = (c8: number) => {
  const c = c8 / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};

/** OKLCH of an sRGB colour: lightness 0..1, chroma (0 = grey), hue in degrees. */
function oklch(hex: string): { L: number; C: number; h: number } {
  const [r, g, b] = channels(hex).map(linear) as [number, number, number];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return { L, C: Math.hypot(A, B), h: (Math.atan2(B, A) * 180) / Math.PI };
}

function hueDifference(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/** WCAG 2 relative luminance, 0 (black) to 1 (white). */
function luminance(hex: string): number {
  const [r, g, b] = channels(hex).map(linear) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2 contrast ratio, 1 (none) to 21 (black on white). */
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * APCA lightness contrast (the method proposed for WCAG 3), as an absolute value: roughly 45 is
 * the least for large bold text such as a button label, 60 for ordinary text, 75 for body copy.
 */
function apca(text: string, background: string): number {
  const y = (hex: string) => {
    const [r, g, b] = channels(hex).map((c) => (c / 255) ** 2.4) as [number, number, number];
    const raw = 0.2126729 * r + 0.7151522 * g + 0.072175 * b;
    return raw > 0.022 ? raw : raw + (0.022 - raw) ** 1.414;
  };
  const yt = y(text);
  const yb = y(background);
  const s = yb > yt ? (yb ** 0.56 - yt ** 0.57) * 1.14 : (yb ** 0.65 - yt ** 0.62) * 1.14;
  return Math.abs(s) < 0.1 ? 0 : (Math.abs(s) - 0.027) * 100;
}

const PALETTE = TERRITORY_COLORS.map((c) => [c.name, c.value] as const);

describe('chartColor', () => {
  it.each(PALETTE)('%s keeps its hue and comes out calmer', (_name, hex) => {
    const out = chartColor(hex);
    expect(out).toMatch(HEX);
    const before = oklch(hex);
    const after = oklch(out);
    // Every territory colour glows (lightness above 0.69); the chart version must not.
    expect(before.L).toBeGreaterThan(0.69);
    expect(after.L).toBeGreaterThan(0.495);
    expect(after.L).toBeLessThan(0.695);
    expect(hueDifference(before.h, after.h)).toBeLessThan(2.5);
    // Still clearly that colour, not a grey with a tint.
    expect(after.C).toBeGreaterThan(0.1);
    expect(after.C).toBeLessThanOrEqual(before.C + 0.005);
  });

  it('gives six colours that can still be told apart', () => {
    const outs = PALETTE.map(([, hex]) => chartColor(hex));
    expect(new Set(outs).size).toBe(outs.length);
    for (let i = 0; i < outs.length; i++) {
      for (let j = i + 1; j < outs.length; j++) {
        const before = hueDifference(oklch(PALETTE[i]![1]).h, oklch(PALETTE[j]![1]).h);
        const after = hueDifference(oklch(outs[i]!).h, oklch(outs[j]!).h);
        expect(Math.abs(after - before), `${PALETTE[i]![0]} / ${PALETTE[j]![0]}`).toBeLessThan(5);
        expect(after).toBeGreaterThan(15);
      }
    }
  });

  it('lands in the readable lightness band for 2,000 random colours, hue intact', () => {
    const r = rng(1);
    let hueChecked = 0;
    for (let i = 0; i < 2000; i++) {
      const hex = randomHex(r);
      const out = chartColor(hex);
      expect(out, hex).toMatch(HEX);
      const before = oklch(hex);
      const after = oklch(out);
      // The band is 0.50 to 0.69; half a percent of slack for rounding to 8-bit channels.
      expect(after.L, `${hex} -> ${out}`).toBeGreaterThan(0.494);
      expect(after.L, `${hex} -> ${out}`).toBeLessThan(0.696);
      // Never more vivid than what was asked for.
      expect(after.C, `${hex} -> ${out}`).toBeLessThanOrEqual(before.C + 0.012);
      // Hue only means something for colours that are not nearly grey.
      if (before.C > 0.06 && after.C > 0.06) {
        expect(hueDifference(before.h, after.h), `${hex} -> ${out}`).toBeLessThan(4);
        hueChecked++;
      }
    }
    expect(hueChecked).toBeGreaterThan(1200);
  });

  it('does not wash a vivid colour out to grey when there is room for it', () => {
    // Saturated primaries and secondaries: each still has plenty of colour at a mid lightness.
    for (const hex of ['#ff0000', '#00ff00', '#0000ff', '#ffff00', '#00ffff', '#ff00ff']) {
      const out = chartColor(hex);
      expect(oklch(out).C, `${hex} -> ${out}`).toBeGreaterThan(0.09);
      expect(hueDifference(oklch(hex).h, oklch(out).h), `${hex} -> ${out}`).toBeLessThan(3);
    }
  });

  it('leaves a colour that is already calm (almost) alone', () => {
    const r = rng(2);
    let checked = 0;
    for (let i = 0; i < 3000 && checked < 300; i++) {
      const hex = randomHex(r);
      const { L } = oklch(hex);
      if (L < 0.52 || L > 0.67) continue;
      const before = channels(hex);
      const after = channels(chartColor(hex));
      for (let k = 0; k < 3; k++) {
        expect(
          Math.abs(after[k]! - before[k]!),
          `${hex} -> ${chartColor(hex)}`,
        ).toBeLessThanOrEqual(1);
      }
      checked++;
    }
    expect(checked).toBe(300);
  });

  it('keeps greys grey, and brings black and white into the band too', () => {
    for (const hex of [
      '#000000',
      '#ffffff',
      '#808080',
      '#0b0d10',
      '#eef0ec',
      '#404040',
      '#c8c8c8',
    ]) {
      const out = chartColor(hex);
      const [r, g, b] = channels(out);
      const [r0, g0, b0] = channels(hex);
      const tint = Math.max(r0, g0, b0) - Math.min(r0, g0, b0);
      expect(Math.max(r, g, b) - Math.min(r, g, b), `${hex} -> ${out}`).toBeLessThanOrEqual(
        tint + 2,
      );
      expect(oklch(out).L).toBeGreaterThan(0.494);
      expect(oklch(out).L).toBeLessThan(0.696);
    }
  });

  it('reads upper-case hex the same as lower-case, and always answers in lower-case', () => {
    for (const [, hex] of PALETTE) {
      expect(chartColor(hex.toUpperCase())).toBe(chartColor(hex));
      expect(chartColor(hex.toUpperCase())).toMatch(HEX);
    }
    expect(chartColor('#AbCdEf')).toBe(chartColor('#abcdef'));
  });

  it('gives the same answer every time it is asked', () => {
    const r = rng(3);
    const asked = Array.from({ length: 50 }, () => randomHex(r));
    const first = asked.map((hex) => chartColor(hex));
    // Asked again in another order, with other colours in between.
    for (const hex of asked.slice().reverse()) (chartColor(randomHex(r)), chartColor(hex));
    expect(asked.map((hex) => chartColor(hex))).toEqual(first);
  });

  it.each([
    '',
    '#',
    '#fff',
    '#ffff',
    '#12345',
    '#1234567',
    '#gggggg',
    '##c6ff3d',
    ' #c6ff3d',
    '#c6ff3d ',
    '#c6ff3d\n',
    'c6ff3d',
    'red',
    'rgb(198, 255, 61)',
    'var(--accent)',
    'transparent',
    '#c6ff3d;background:url(x)',
  ])('hands back %j untouched rather than guessing or throwing', (garbage) => {
    // The result is written into a style sheet variable: something that is not #rrggbb is passed
    // on as it came, for the browser to accept or ignore, never "repaired" into another colour.
    expect(() => chartColor(garbage)).not.toThrow();
    expect(chartColor(garbage)).toBe(garbage);
    expect(chartColor(garbage)).toBe(garbage);
  });

  it('does not throw on things that are not even text, and still works afterwards', () => {
    for (const junk of [undefined, null, 42, NaN, {}, [], true]) {
      expect(() => chartColor(junk as unknown as string)).not.toThrow();
    }
    expect(chartColor('#c6ff3d')).toMatch(HEX);
    expect(oklch(chartColor('#c6ff3d')).L).toBeLessThan(0.696);
  });
});

describe('inkOn', () => {
  const DARK_INK = '#0b0d10';
  const LIGHT_INK = '#ffffff';

  it('answers with one of two inks, one really dark and one really light', () => {
    const r = rng(4);
    const seen = new Set<string>();
    for (let i = 0; i < 500; i++) seen.add(inkOn(randomHex(r)));
    expect([...seen].sort()).toEqual([DARK_INK, LIGHT_INK].sort());
    expect(luminance(DARK_INK)).toBeLessThan(0.01);
    expect(luminance(LIGHT_INK)).toBe(1);
  });

  it('is light on clearly dark backgrounds and dark on clearly light ones', () => {
    for (const dark of [
      '#000000',
      '#0b0d10',
      '#001f3f',
      '#1b4d1b',
      '#5c0a0a',
      '#2d2d2d',
      '#3a1c71',
    ]) {
      expect(inkOn(dark), dark).toBe(LIGHT_INK);
      expect(contrast(inkOn(dark), dark), dark).toBeGreaterThan(7);
    }
    for (const light of [
      '#ffffff',
      '#eef0ec',
      '#ffff00',
      '#c6ff3d',
      '#35e0ff',
      '#3dffb0',
      '#ffd9b3',
    ]) {
      expect(inkOn(light), light).toBe(DARK_INK);
      expect(contrast(inkOn(light), light), light).toBeGreaterThan(7);
    }
  });

  it('switches from light ink to dark ink exactly once as a grey background gets lighter', () => {
    let switches = 0;
    let previous = inkOn('#000000');
    for (let v = 1; v <= 255; v++) {
      const grey = `#${v.toString(16).padStart(2, '0').repeat(3)}`;
      const ink = inkOn(grey);
      if (ink !== previous) switches++;
      previous = ink;
    }
    expect(inkOn('#000000')).toBe(LIGHT_INK);
    expect(previous).toBe(DARK_INK);
    expect(switches).toBe(1);
  });

  it.each(PALETTE)('picks a legible ink for %s', (_name, hex) => {
    const ink = inkOn(hex);
    const other = ink === DARK_INK ? LIGHT_INK : DARK_INK;
    // Labels on the accent colour are short and bold: APCA 45 is the floor for that kind of text.
    expect(apca(ink, hex)).toBeGreaterThan(45);
    // The six offered colours are all bright: each takes the dark ink, at a ratio fit for body
    // text. (White on the pink, the orange and the violet would be under 3:1.)
    expect(ink).toBe(DARK_INK);
    expect(contrast(ink, hex)).toBeGreaterThan(6.5);
    expect(contrast(ink, hex)).toBeGreaterThan(contrast(other, hex));
  });

  it('always takes the ink with the higher contrast ratio, on any background colour at all', () => {
    const r = rng(5);
    let worst = Infinity;
    for (let i = 0; i < 4000; i++) {
      const hex = i < 256 ? `#${i.toString(16).padStart(2, '0').repeat(3)}` : randomHex(r);
      const ink = inkOn(hex);
      const other = ink === DARK_INK ? LIGHT_INK : DARK_INK;
      const ratio = contrast(ink, hex);
      worst = Math.min(worst, ratio);
      expect(ratio, `${ink} on ${hex}`).toBeGreaterThanOrEqual(contrast(other, hex));
      // The hardest background is the mid-tone where both inks do equally well: about 4.4:1,
      // comfortably above the 3:1 asked of large or bold text.
      expect(ratio, `${ink} on ${hex}`).toBeGreaterThan(4.3);
      // The newer yardstick may prefer the other ink on a mid-tone, but never calls the chosen
      // one unreadable for a short bold label.
      expect(apca(ink, hex), `${ink} on ${hex}`).toBeGreaterThan(30);
    }
    expect(worst).toBeLessThan(5); // the yardstick does bite: mid-tones are the hard case
  });

  it('reads the short form of a colour as the browser does', () => {
    expect(inkOn('#fff')).toBe(DARK_INK);
    expect(inkOn('#FFF')).toBe(DARK_INK);
    expect(inkOn('#ff0')).toBe(inkOn('#ffff00'));
    expect(inkOn('#000')).toBe(LIGHT_INK);
    expect(inkOn('#00f')).toBe(inkOn('#0000ff'));
    const r = rng(7);
    for (let i = 0; i < 300; i++) {
      const short = Math.floor(r() * 0x1000)
        .toString(16)
        .padStart(3, '0');
      const long = short.replace(/./g, '$&$&');
      expect(inkOn(`#${short}`), short).toBe(inkOn(`#${long}`));
    }
  });

  it('reads upper-case hex the same as lower-case', () => {
    const r = rng(6);
    for (let i = 0; i < 200; i++) {
      const hex = randomHex(r);
      expect(inkOn(hex.toUpperCase())).toBe(inkOn(hex));
    }
  });

  it.each([
    '',
    '#',
    '#fff',
    'red',
    'c6ff3d',
    '#gggggg',
    'rgb(1, 2, 3)',
    '#c6ff3d80',
    'var(--accent)',
  ])('does not throw on %j and still answers with an ink', (garbage) => {
    expect(() => inkOn(garbage)).not.toThrow();
    expect([DARK_INK, LIGHT_INK]).toContain(inkOn(garbage));
  });
});
