import { describe, expect, it } from 'vitest';
import type { LngLat, MultiPolygon, Polygon, Ring } from '../../types';
import { cutAtAntimeridian } from '../antimeridian';
import { findLoops } from '../loops';
import { multiPolygonAreaM2, polygonAreaM2, signedRingAreaM2 } from '../measure';
import { TerritoryBuilder } from '../territory';
import { NYC, densify, jitter, place, rect, rng, type XY } from './helpers';

/** A closed ring through the given corners, anticlockwise as given. */
const ring = (...corners: LngLat[]): Ring => [...corners, corners[0]!];
/** A box between two longitudes and two latitudes, anticlockwise. */
const box = (west: number, east: number, south: number, north: number): Ring =>
  ring([west, south], [east, south], [east, north], [west, north]);
const clockwise = (r: Ring): Ring => r.slice().reverse();

/** Every ring closed, of at least a triangle, and every longitude within ±180. */
function expectWithin(polygons: MultiPolygon, label = ''): void {
  for (const polygon of polygons) {
    expect(polygon.length, label).toBeGreaterThan(0);
    polygon.forEach((r, i) => {
      expect(r.length, label).toBeGreaterThanOrEqual(4);
      expect(r[r.length - 1], label).toEqual(r[0]);
      for (const [lng, lat] of r) {
        expect(Math.abs(lng), `${label} lng ${lng}`).toBeLessThanOrEqual(180);
        expect(Math.abs(lat), label).toBeLessThanOrEqual(90);
      }
      // The outline one way round, its holes the other: what readers of GeoJSON expect.
      const outer = signedRingAreaM2(polygon[0]!);
      if (i > 0) expect(Math.sign(signedRingAreaM2(r)), label).toBe(-Math.sign(outer));
    });
  }
}

const lngs = (polygon: Polygon): number[] => polygon[0]!.map((p) => p[0]);

describe('cutAtAntimeridian', () => {
  it('hands ordinary territory back as it is', () => {
    const polygons: MultiPolygon = [
      [box(-73.98, -73.97, 40.78, 40.79), clockwise(box(-73.978, -73.975, 40.782, 40.785))],
      [box(151.2, 151.21, -33.87, -33.86)],
      // Up to the line and no further is still within ±180.
      [box(179.99, 180, -16.81, -16.8)],
      [box(-180, -179.99, -16.81, -16.8)],
    ];
    const before = JSON.stringify(polygons);
    const out = cutAtAntimeridian(polygons);
    expect(out).toBe(polygons);
    expect(JSON.stringify(out)).toBe(before);
    expect(cutAtAntimeridian([])).toEqual([]);
  });

  it('cuts a block across the line in two, which together are the block', () => {
    const block: MultiPolygon = [[box(179.99, 180.01, -16.81, -16.8)]];
    const out = cutAtAntimeridian(block);
    expectWithin(out);
    expect(out.length).toBe(2);
    const [west, east] = out as [Polygon, Polygon];
    expect(Math.min(...lngs(west))).toBe(179.99);
    expect(Math.max(...lngs(west))).toBe(180);
    expect(Math.min(...lngs(east))).toBe(-180);
    expect(Math.max(...lngs(east))).toBe(-179.99);
    expect(multiPolygonAreaM2(out)).toBeCloseTo(multiPolygonAreaM2(block), 0);
    // Half each: the line runs down the middle of this one.
    expect(polygonAreaM2(west) / polygonAreaM2(east)).toBeCloseTo(1, 6);
    // What was not across the line is not touched, and what was is not changed where it stands.
    expect(JSON.stringify(block)).toBe(JSON.stringify([[box(179.99, 180.01, -16.81, -16.8)]]));
  });

  it('writes a block wholly beyond the line under its other spelling', () => {
    const block: MultiPolygon = [
      [box(180.01, 180.02, 66.99, 67), clockwise(box(180.012, 180.015, 66.992, 66.995))],
    ];
    const out = cutAtAntimeridian(block);
    expectWithin(out);
    expect(out).toEqual([
      [box(-179.99, -179.98, 66.99, 67), clockwise(box(-179.988, -179.985, 66.992, 66.995))],
    ]);
    expect(multiPolygonAreaM2(out)).toBeCloseTo(multiPolygonAreaM2(block), 3);
    // One that begins on the line itself is wholly beyond it too.
    expect(cutAtAntimeridian([[box(180, 180.01, 0, 0.01)]])).toEqual([
      [box(-180, -179.99, 0, 0.01)],
    ]);
    // And one written the other way, below -180.
    const below = cutAtAntimeridian([[box(-180.02, -180.01, 0, 0.01)]]);
    expectWithin(below);
    expect(below).toEqual([[box(179.98, 179.99, 0, 0.01)]]);
  });

  it('cuts a block with a hole across the line into two parts round the hole', () => {
    const block: MultiPolygon = [
      [box(179.98, 180.02, -16.82, -16.8), clockwise(box(179.99, 180.01, -16.815, -16.805))],
    ];
    const out = cutAtAntimeridian(block);
    expectWithin(out);
    // A C on either side: the hole has become a bay in each, and neither has a hole left.
    expect(out.length).toBe(2);
    expect(out.map((p) => p.length)).toEqual([1, 1]);
    expect(multiPolygonAreaM2(out)).toBeCloseTo(multiPolygonAreaM2(block), 0);
    expect(polygonAreaM2(out[0]!) / polygonAreaM2(out[1]!)).toBeCloseTo(1, 6);
    // The bay reaches the line between the latitudes of the hole and nowhere else.
    const onLine = out[0]![0]!.filter((p) => p[0] === 180).map((p) => p[1]);
    expect([...new Set(onLine)].sort()).toEqual([-16.82, -16.815, -16.805, -16.8].sort());
  });

  it('keeps a hole that the line does not touch in the part it lies in', () => {
    const westHole = clockwise(box(179.982, 179.988, -16.815, -16.805));
    const eastHole = clockwise(box(180.012, 180.018, -16.815, -16.805));
    const block: MultiPolygon = [[box(179.98, 180.02, -16.82, -16.8), westHole, eastHole]];
    const out = cutAtAntimeridian(block);
    expectWithin(out);
    expect(out.length).toBe(2);
    expect(out[0]![1]).toEqual(westHole);
    expect(out[1]![1]).toEqual(clockwise(box(-179.988, -179.982, -16.815, -16.805)));
    expect(multiPolygonAreaM2(out)).toBeCloseTo(multiPolygonAreaM2(block), 0);
    // The same when the hole goes the same way round as the outline (some tools write that).
    const sameWay: MultiPolygon = [
      [box(179.98, 180.02, -16.82, -16.8), box(179.99, 180.01, -16.815, -16.805)],
    ];
    const cut = cutAtAntimeridian(sameWay);
    expect(cut.map((p) => p.length)).toEqual([1, 1]);
    expect(Math.max(...cut.flat(2).map((p) => Math.abs(p[0])))).toBe(180);
  });

  it('cuts a shape that goes back and forth over the line into all its parts', () => {
    // A comb with its back west of the line and three teeth across it.
    const comb: MultiPolygon = [
      [
        ring(
          [179.99, 0],
          [180.01, 0],
          [180.01, 0.002],
          [179.995, 0.002],
          [179.995, 0.004],
          [180.01, 0.004],
          [180.01, 0.006],
          [179.995, 0.006],
          [179.995, 0.008],
          [180.01, 0.008],
          [180.01, 0.01],
          [179.99, 0.01],
        ),
      ],
    ];
    for (const shape of [comb, [[clockwise(comb[0]![0]!)]]]) {
      const out = cutAtAntimeridian(shape);
      expectWithin(out);
      // The back with three stubs, and the three ends of the teeth.
      expect(out.length).toBe(4);
      expect(out.filter((p) => Math.min(...lngs(p)) === -180).length).toBe(3);
      expect(multiPolygonAreaM2(out)).toBeCloseTo(multiPolygonAreaM2(shape), 0);
    }
  });

  it('copes with corners that lie on the line', () => {
    // A corner of the outline on the line with the shape going on across it...
    const through: MultiPolygon = [
      [ring([179.99, 0], [180, -0.005], [180.01, 0], [180.01, 0.01], [180, 0.015], [179.99, 0.01])],
    ];
    // ...a shape beyond the line that reaches back to touch it from the far side...
    const touching: MultiPolygon = [
      [
        ring(
          [179.99, 0],
          [180.02, 0],
          [180.02, 0.01],
          [180, 0.005],
          [180.01, 0.02],
          [179.99, 0.02],
        ),
      ],
    ];
    // ...and one with a stretch of its outline along the line.
    const along: MultiPolygon = [
      [ring([179.99, 0], [180.01, 0], [180.01, 0.02], [180, 0.02], [180, 0.01], [179.99, 0.01])],
    ];
    for (const [name, anticlockwise] of Object.entries({ through, touching, along })) {
      // Whichever way round the outline was drawn.
      for (const shape of [anticlockwise, [[clockwise(anticlockwise[0]![0]!)]]]) {
        const out = cutAtAntimeridian(shape);
        expectWithin(out, name);
        expect(multiPolygonAreaM2(out), name).toBeCloseTo(multiPolygonAreaM2(shape), 0);
      }
    }
    // No part keeps a point in the middle of an edge along the line.
    for (const part of cutAtAntimeridian(along)) {
      const outline = part[0]!.slice(0, -1);
      outline.forEach((p, i) => {
        const before = outline[(i + outline.length - 1) % outline.length]!;
        const after = outline[(i + 1) % outline.length]!;
        expect(Math.abs(p[0]) === 180 && before[0] === p[0] && after[0] === p[0]).toBe(false);
      });
    }
  });

  it('leaves a shape it cannot cut cleanly as it came', () => {
    // A ring that crosses itself on the line is nothing the app makes. Not guessed at.
    const bow: MultiPolygon = [[ring([179.99, 0], [180.01, 0.01], [180.01, 0], [179.99, 0.01])]];
    expect(cutAtAntimeridian(bow)).toBe(bow);
    const odd: MultiPolygon = [[[]], [[[180.5, 1]]], [box(179.99, 180.01, 0, 0.01), []]];
    expect(() => cutAtAntimeridian(odd)).not.toThrow();
  });

  it('cuts real territory at the line: every longitude within ±180, the same ground', () => {
    const P = { gapM: 30, finishSnapM: 0, minAreaM2: 500 };
    const wrap = (p: LngLat): LngLat => [p[0] > 180 ? p[0] - 360 : p[0], p[1]];
    for (const lat of [-16.8, 67, 0]) {
      const r = rng(Math.round(Math.abs(lat) * 10) + 3);
      const builder = new TerritoryBuilder(P.gapM);
      let added = 0;
      for (let i = 0; added < 40 && i < 400; i++) {
        // Blocks of all sizes scattered a kilometre and a half either side of the line, some
        // drawn with a shaky hand, some with a block left out of the middle of an earlier one.
        const w = 80 + r() * 900;
        const h = 80 + r() * 900;
        const shape: XY[] = rect(w, h, (r() - 0.5) * 3000 - w / 2, (r() - 0.5) * 3000 - h / 2);
        const pts = r() < 0.5 ? jitter(densify(shape), 3, i + 1) : densify(shape);
        const polygons = findLoops([place(pts, [180, lat]).map(wrap)], P).polygons;
        if (!polygons.length) continue;
        builder.add({ activityId: `a${i}`, startTime: i, polygons });
        added++;
      }
      const territory = builder.snapshot();
      const past = territory.polygons.flat(2).filter((p) => Math.abs(p[0]) > 180).length;
      expect(past, `${lat}: the territory lies across the line`).toBeGreaterThan(0);
      const out = cutAtAntimeridian(territory.polygons);
      expectWithin(out, `${lat}`);
      expect(out.length).toBeGreaterThan(territory.polygons.length);
      // The same ground to the square metre in several square kilometres.
      expect(Math.abs(multiPolygonAreaM2(out) - territory.areaM2), `${lat}`).toBeLessThan(1);
      // Shapes the line does not touch are the very same ones.
      const untouched = territory.polygons.filter((p) => Math.max(...lngs(p)) <= 180);
      for (const polygon of untouched) expect(out).toContain(polygon);
    }
  });

  it('does the same for the loops of one run, and nothing for a run elsewhere', () => {
    const P = { gapM: 30, finishSnapM: 0, minAreaM2: 500 };
    const wrap = (p: LngLat): LngLat => [p[0] > 180 ? p[0] - 360 : p[0], p[1]];
    const lap = densify(rect(600, 400, -300, -200));
    const across = findLoops([place(lap, [180, -16.8]).map(wrap)], P);
    expect(Math.max(...across.polygons.flat(2).map((p) => p[0]))).toBeGreaterThan(180);
    const out = cutAtAntimeridian(across.polygons);
    expectWithin(out);
    expect(out.length).toBe(2);
    expect(multiPolygonAreaM2(out)).toBeCloseTo(multiPolygonAreaM2(across.polygons), 0);
    const home = findLoops([place(lap, NYC)], P);
    expect(cutAtAntimeridian(home.polygons)).toBe(home.polygons);
  });
});
