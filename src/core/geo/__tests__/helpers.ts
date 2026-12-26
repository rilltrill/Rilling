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

/**
 * One position a second of something that goes along `route` at `cruise` m/s and stands for
 * `stopS` seconds every `legM` metres. While it stands the position shimmers by a metre or two,
 * as a receiver's does, and it gains `gain` m/s every second when it sets off again.
 */
export function stopAndGo(
  route: XY[],
  cruise: number,
  legM: number,
  stopS: number,
  gain = 1,
): XY[] {
  const line = densify(route, 1);
  const end = line.length - 1;
  const out: XY[] = [line[0]!];
  let at = 0;
  let sinceStop = 0;
  let v = 0;
  while (at < end) {
    v = Math.min(cruise, v + gain);
    at = Math.min(end, at + v);
    sinceStop += v;
    const [x0, y0] = line[Math.floor(at)]!;
    const [x1, y1] = line[Math.min(end, Math.floor(at) + 1)]!;
    const x = x0 + (x1 - x0) * (at % 1);
    const y = y0 + (y1 - y0) * (at % 1);
    out.push([x, y]);
    if (sinceStop >= legM && at < end) {
      for (let k = 1; k <= stopS; k++) out.push([x + (k % 2), y + ((k * 7) % 3) - 1]);
      sinceStop = 0;
      v = 0;
    }
  }
  return out;
}

/**
 * A route given in metres with `fromStart` metres cut off its beginning and `fromEnd` metres off
 * its end, the way Strava leaves the first and the last stretch of a run out of its line.
 */
export function trimmed(route: XY[], fromStart: number, fromEnd = 0): XY[] {
  const cut = (pts: XY[], metres: number): XY[] => {
    const out = pts.slice();
    let left = metres;
    while (left > 0 && out.length > 1) {
      const [x0, y0] = out[0]!;
      const [x1, y1] = out[1]!;
      const length = Math.hypot(x1 - x0, y1 - y0);
      if (length > left) {
        out[0] = [x0 + ((x1 - x0) * left) / length, y0 + ((y1 - y0) * left) / length];
        break;
      }
      left -= length;
      out.shift();
    }
    return out;
  };
  return cut(cut(route, fromStart).reverse(), fromEnd).reverse();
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
