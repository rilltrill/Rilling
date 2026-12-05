import type { LngLat } from '../../types';
import { makeLocalProjection } from '../measure';

/** Deterministic pseudo-random numbers in [0, 1). */
export function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

export type XY = [number, number];

/** Insert points every `step` metres along a polyline given in metres. */
export function densify(pts: XY[], step = 5): XY[] {
  const out: XY[] = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const [x0, y0] = pts[i]!;
    const [x1, y1] = pts[i + 1]!;
    const n = Math.max(1, Math.round(Math.hypot(x1 - x0, y1 - y0) / step));
    for (let k = 0; k < n; k++) out.push([x0 + ((x1 - x0) * k) / n, y0 + ((y1 - y0) * k) / n]);
  }
  out.push(pts[pts.length - 1]!);
  return out;
}

/** Correlated noise resembling GPS drift (a mean-reverting random walk), `sigma` in metres. */
export function jitter(pts: XY[], sigma: number, seed = 1): XY[] {
  const r = rng(seed);
  let ex = 0;
  let ey = 0;
  return pts.map(([x, y]) => {
    ex = ex * 0.9 + (r() - 0.5) * 2 * sigma * 0.45;
    ey = ey * 0.9 + (r() - 0.5) * 2 * sigma * 0.45;
    return [x + ex, y + ey];
  });
}

/** Place a shape drawn in metres on the globe at `origin`. */
export function place(pts: XY[], origin: LngLat): LngLat[] {
  const proj = makeLocalProjection(origin);
  return pts.map(([x, y]) => proj.toLngLat(x, y));
}

export const NYC: LngLat = [-73.9712, 40.7831];
export const TROMSO: LngLat = [18.9553, 69.6492];
export const SYDNEY: LngLat = [151.2093, -33.8688];
export const QUITO: LngLat = [-78.4678, -0.1807];
export const FIJI_ANTIMERIDIAN: LngLat = [179.9995, -16.8];

export function rect(w: number, h: number, x0 = 0, y0 = 0): XY[] {
  return [
    [x0, y0],
    [x0 + w, y0],
    [x0 + w, y0 + h],
    [x0, y0 + h],
    [x0, y0],
  ];
}
