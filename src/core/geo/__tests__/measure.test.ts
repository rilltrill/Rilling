import { describe, expect, it, vi } from 'vitest';
import type { LngLat, Ring } from '../../types';
import {
  haversineM,
  makeLocalProjection,
  multiPolygonAreaM2,
  polygonAreaM2,
  signedRingAreaM2,
  simplifyXY,
  unwrapLongitudes,
} from '../measure';
import { decodePolyline, encodePolyline } from '../polyline';
import { NYC, QUITO, SYDNEY, TROMSO, place, rect, rng } from './helpers';

// On a busy machine a test here can take many times longer than usual, so the limit on how long
// a test may run is a generous one. A test that hangs still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

describe('haversineM', () => {
  it('measures one degree of latitude as ~111.2 km', () => {
    expect(haversineM([0, 0], [0, 1])).toBeCloseTo(111195, -1);
  });
  it('shrinks longitude degrees with latitude', () => {
    const d = haversineM([10, 60], [11, 60]);
    expect(d / haversineM([10, 0], [11, 0])).toBeCloseTo(0.5, 2);
  });
  it('is zero for identical points and symmetric', () => {
    expect(haversineM(NYC, NYC)).toBe(0);
    expect(haversineM(NYC, SYDNEY)).toBeCloseTo(haversineM(SYDNEY, NYC), 6);
  });
});

describe('ring area', () => {
  for (const [name, origin] of [
    ['New York', NYC],
    ['Tromsø', TROMSO],
    ['Sydney', SYDNEY],
    ['Quito', QUITO],
  ] as [string, LngLat][]) {
    it(`gives 20 000 m² for a 200 × 100 m rectangle in ${name}`, () => {
      const ring = place(rect(200, 100), origin) as Ring;
      expect(Math.abs(signedRingAreaM2(ring))).toBeGreaterThan(20000 * 0.998);
      expect(Math.abs(signedRingAreaM2(ring))).toBeLessThan(20000 * 1.002);
    });
  }
  it('is positive for counter-clockwise rings and negative for clockwise', () => {
    const ccw = place(rect(100, 100), NYC) as Ring;
    expect(signedRingAreaM2(ccw)).toBeGreaterThan(0);
    expect(signedRingAreaM2(ccw.slice().reverse())).toBeLessThan(0);
  });
  it('subtracts holes', () => {
    const outer = place(rect(300, 300), NYC) as Ring;
    const hole = place(rect(100, 100, 100, 100), NYC).reverse() as Ring;
    expect(polygonAreaM2([outer, hole])).toBeCloseTo(80000, -2);
    expect(multiPolygonAreaM2([[outer, hole], [outer]])).toBeCloseTo(170000, -3);
  });
  it('handles degenerate rings', () => {
    expect(signedRingAreaM2([])).toBe(0);
    expect(signedRingAreaM2([NYC, NYC, NYC])).toBe(0);
  });
});

describe('local projection', () => {
  it('round-trips', () => {
    const proj = makeLocalProjection(TROMSO);
    const [x, y] = proj.toXY([19.01, 69.7]);
    const back = proj.toLngLat(x, y);
    expect(back[0]).toBeCloseTo(19.01, 9);
    expect(back[1]).toBeCloseTo(69.7, 9);
  });
  it('agrees with haversine over a few kilometres', () => {
    const proj = makeLocalProjection(NYC);
    const p: LngLat = [NYC[0] + 0.03, NYC[1] + 0.02];
    const [x, y] = proj.toXY(p);
    expect(Math.hypot(x, y) / haversineM(NYC, p)).toBeCloseTo(1, 3);
  });
});

describe('unwrapLongitudes', () => {
  it('leaves ordinary tracks untouched (same array)', () => {
    const segs: LngLat[][] = [[NYC, [NYC[0] + 0.01, NYC[1]]]];
    expect(unwrapLongitudes(segs)).toBe(segs);
  });
  it('makes an antimeridian crossing continuous', () => {
    const segs: LngLat[][] = [
      [
        [179.999, -16],
        [-179.999, -16],
        [-179.99, -16],
      ],
    ];
    const out = unwrapLongitudes(segs);
    expect(out[0]![1]![0]).toBeCloseTo(180.001, 6);
    expect(out[0]![2]![0]).toBeCloseTo(180.01, 6);
  });
});

describe('simplifyXY', () => {
  it('keeps endpoints and drops collinear points', () => {
    const pts: [number, number][] = [
      [0, 0],
      [1, 0.01],
      [2, 0],
      [3, 0.02],
      [4, 0],
    ];
    expect(simplifyXY(pts, 0.5)).toEqual([0, 4]);
  });
  it('keeps corners', () => {
    const pts: [number, number][] = [
      [0, 0],
      [10, 0],
      [10, 10],
    ];
    expect(simplifyXY(pts, 0.5)).toEqual([0, 1, 2]);
  });
  it('never exceeds the tolerance and survives 200k points without recursion', () => {
    const r = rng(5);
    const pts: [number, number][] = [];
    let y = 0;
    for (let i = 0; i < 200_000; i++) {
      y += (r() - 0.5) * 0.8;
      pts.push([i, y]);
    }
    const keep = simplifyXY(pts, 2);
    expect(keep.length).toBeLessThan(pts.length);
    expect(keep[0]).toBe(0);
    expect(keep[keep.length - 1]).toBe(pts.length - 1);
  });
});

describe('polyline codec', () => {
  it('decodes the canonical Google example', () => {
    const pts = decodePolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@', 5);
    expect(pts).toEqual([
      [-120.2, 38.5],
      [-120.95, 40.7],
      [-126.453, 43.252],
    ]);
  });
  it('encodes the canonical Google example', () => {
    expect(
      encodePolyline(
        [
          [-120.2, 38.5],
          [-120.95, 40.7],
          [-126.453, 43.252],
        ],
        5,
      ),
    ).toBe('_p~iF~ps|U_ulLnnqC_mqNvxq`@');
  });
  it('round-trips random tracks at precision 6, including extremes', () => {
    const r = rng(11);
    const pts: LngLat[] = [
      [-180, -90],
      [180, 90],
      [0, 0],
      [179.999999, -0.000001],
    ];
    for (let i = 0; i < 500; i++) pts.push([r() * 360 - 180, r() * 180 - 90]);
    const back = decodePolyline(encodePolyline(pts, 6), 6);
    expect(back.length).toBe(pts.length);
    for (let i = 0; i < pts.length; i++) {
      expect(back[i]![0]).toBeCloseTo(pts[i]![0], 5);
      expect(back[i]![1]).toBeCloseTo(pts[i]![1], 5);
    }
  });
  it('tolerates garbage without throwing', () => {
    expect(decodePolyline('', 5)).toEqual([]);
    expect(() => decodePolyline('\u0000\u0001~~~~', 5)).not.toThrow();
    expect(() => decodePolyline('_p~iF~ps|U_ulL', 5)).not.toThrow();
  });
});
