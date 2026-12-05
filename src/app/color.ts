/**
 * The territory colours are chosen to glow on a dark map, which makes them too bright for chart
 * marks on a panel. Charts use the same hue stepped down into a calmer lightness band (OKLCH
 * lightness 0.50 to 0.69), with chroma eased off until the colour fits the screen's gamut.
 */
const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toGamma = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

function toOklch(hex: string): [l: number, c: number, h: number] {
  const n = parseInt(hex.slice(1), 16);
  const r = toLinear(((n >> 16) & 255) / 255);
  const g = toLinear(((n >> 8) & 255) / 255);
  const b = toLinear((n & 255) / 255);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return [L, Math.hypot(A, B), Math.atan2(B, A)];
}

function toLinearRgb(L: number, C: number, h: number): [number, number, number] {
  const A = C * Math.cos(h);
  const B = C * Math.sin(h);
  const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
  const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
  const s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

const cache = new Map<string, string>();

/** The chart-mark version of a territory colour. */
export function chartColor(hex: string): string {
  const known = cache.get(hex);
  if (known) return known;
  let out = hex;
  if (/^#[0-9a-f]{6}$/i.test(hex)) {
    let [L, C] = toOklch(hex);
    const h = toOklch(hex)[2];
    L = Math.min(0.69, Math.max(0.5, L));
    for (let i = 0; i < 60; i++) {
      const rgb = toLinearRgb(L, C, h);
      if (rgb.every((v) => v >= -0.0005 && v <= 1.0005)) {
        out = `#${rgb
          .map((v) =>
            Math.round(toGamma(Math.min(1, Math.max(0, v))) * 255)
              .toString(16)
              .padStart(2, '0'),
          )
          .join('')}`;
        break;
      }
      C *= 0.96;
    }
  }
  cache.set(hex, out);
  return out;
}

/** Black or white, whichever reads better on the given background colour. */
export function inkOn(hex: string): string {
  const n = parseInt(hex.slice(1), 16);
  const lum =
    0.2126 * toLinear(((n >> 16) & 255) / 255) +
    0.7152 * toLinear(((n >> 8) & 255) / 255) +
    0.0722 * toLinear((n & 255) / 255);
  return lum > 0.4 ? '#0b0d10' : '#ffffff';
}
