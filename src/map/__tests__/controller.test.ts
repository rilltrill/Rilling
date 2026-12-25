import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BBox } from '../../core/types';
import type { FeatureCollection } from '../geojson';
import { paddingFor, type Padding, type Rect } from '../layout';

/*
 * The map controller, run against a stand-in for the map library (which needs a graphics card).
 * The stand-in keeps what a real map keeps and these tests are about: the layers and their order,
 * the size the map believes it has (which trails the size of the page), and what it was asked to
 * fit and with how much room.
 */

type Handler = (event: Record<string, unknown>) => void;

interface FitCall {
  bounds: unknown;
  padding: unknown;
  duration: unknown;
  /** The size the map believed it had when it was asked. */
  mapSize: { width: number; height: number };
}

const lib = vi.hoisted(() => {
  class FakeSource {
    data: unknown;
    constructor(data: unknown) {
      this.data = data;
    }
    setData(data: unknown): void {
      this.data = data;
    }
  }

  class FakeMap {
    /** The page: what the map's container measures now. */
    page = { width: 375, height: 667 };
    /** The map: the size it was last told. */
    own = { width: 375, height: 667 };
    layers: { id: string; paint: Record<string, unknown>; layout: Record<string, unknown> }[] = [];
    sources = new Map<string, FakeSource>();
    /** The pictures the map was given, by name: gone with the background map, as the layers. */
    images = new Map<string, { width: number; height: number; pixelRatio: unknown }>();
    fits: FitCall[] = [];
    pans: unknown[] = [];
    log: string[] = [];
    private handlers = new Map<string, Handler[]>();
    touchZoomRotate = { disableRotation: () => undefined };
    keyboard = { disableRotation: () => undefined };

    constructor() {
      state.maps.push(this);
    }
    addControl(): void {}
    on(type: string, handler: Handler): void {
      this.handlers.set(type, [...(this.handlers.get(type) ?? []), handler]);
    }
    fire(type: string, event: Record<string, unknown> = {}): void {
      for (const handler of this.handlers.get(type) ?? []) handler(event);
    }
    /** A new background map has loaded: every layer of ours is gone, as on a real map. */
    styleLoaded(): void {
      this.layers = [];
      this.sources.clear();
      this.images.clear();
      this.fire('style.load');
    }
    hasImage(id: string): boolean {
      return this.images.has(id);
    }
    addImage(
      id: string,
      image: { width: number; height: number },
      options?: { pixelRatio?: number },
    ): void {
      if (this.images.has(id)) throw new Error(`An image named ${id} already exists`);
      this.images.set(id, {
        width: image.width,
        height: image.height,
        pixelRatio: options?.pixelRatio,
      });
    }
    getStyle(): { layers: unknown[] } {
      return { layers: [] };
    }
    setStyle(): void {}
    getSource(id: string): FakeSource | undefined {
      return this.sources.get(id);
    }
    addSource(id: string, spec: { data: unknown }): void {
      this.sources.set(id, new FakeSource(spec.data));
    }
    getLayer(id: string): unknown {
      return this.layers.find((layer) => layer.id === id);
    }
    addLayer(layer: {
      id: string;
      paint?: Record<string, unknown>;
      layout?: Record<string, unknown>;
    }): void {
      // As the real one: a layer that shows a picture the map does not have shows nothing.
      const picture = layer.layout?.['icon-image'];
      if (typeof picture === 'string' && !this.images.has(picture))
        throw new Error(`Layer ${layer.id} shows a picture the map was not given: ${picture}`);
      this.layers.push({ id: layer.id, paint: { ...layer.paint }, layout: { ...layer.layout } });
    }
    setPaintProperty(id: string, name: string, value: unknown): void {
      const layer = this.layers.find((l) => l.id === id);
      if (!layer) throw new Error(`No layer ${id}`);
      layer.paint[name] = value;
    }
    setLayoutProperty(id: string, name: string, value: unknown): void {
      const layer = this.layers.find((l) => l.id === id);
      if (!layer) throw new Error(`No layer ${id}`);
      layer.layout[name] = value;
    }
    getContainer(): { clientWidth: number; clientHeight: number; getBoundingClientRect(): object } {
      const { width, height } = this.page;
      return {
        clientWidth: width,
        clientHeight: height,
        getBoundingClientRect: () => ({ left: 0, top: 0, width, height }),
      };
    }
    getCanvas(): { clientWidth: number; clientHeight: number } {
      return { clientWidth: this.own.width, clientHeight: this.own.height };
    }
    /** As the real one: takes the size of its container, and says it moved and was resized. */
    resize(): this {
      this.own = { ...this.page };
      this.log.push('resize');
      this.fire('movestart');
      this.fire('resize');
      this.fire('moveend');
      return this;
    }
    private room(padding: unknown): { width: number; height: number } {
      const p =
        typeof padding === 'number'
          ? { top: padding, bottom: padding, left: padding, right: padding }
          : (padding as Padding);
      return {
        width: this.own.width - p.left - p.right,
        height: this.own.height - p.top - p.bottom,
      };
    }
    /** As the real one: no answer when the padding leaves nothing of the map as it knows itself. */
    cameraForBounds(_bounds: unknown, options: { padding: unknown }): object | undefined {
      const room = this.room(options.padding);
      return room.width > 0 && room.height > 0 ? {} : undefined;
    }
    fitBounds(bounds: unknown, options: { padding: unknown; duration: unknown }): this {
      this.log.push('fit');
      this.fits.push({
        bounds,
        padding: options.padding,
        duration: options.duration,
        mapSize: { ...this.own },
      });
      return this;
    }
    /** A flat little world: one degree is a thousand pixels, north is up. */
    project([lng, lat]: [number, number]): { x: number; y: number } {
      return { x: lng * 1000, y: -lat * 1000 };
    }
    panBy(by: unknown): void {
      this.pans.push(by);
    }
    easeTo(): void {}
    getZoom(): number {
      return 14;
    }
    remove(): void {}
  }

  class GeolocateControl {
    on(): void {}
    trigger(): void {}
  }

  const state = { maps: [] as FakeMap[] };
  return { FakeMap, GeolocateControl, state };
});

vi.mock('maplibre-gl', () => ({
  Map: lib.FakeMap,
  GeolocateControl: lib.GeolocateControl,
  setWorkerUrl: () => undefined,
}));
vi.mock('maplibre-gl/dist/maplibre-gl.css', () => ({}));
vi.mock('maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url', () => ({ default: 'worker.js' }));
vi.mock('../style', () => ({
  blankStyle: () => ({ version: 8, sources: {}, layers: [] }),
  labelLayerId: () => undefined,
  // Never answers: these tests load their styles by hand.
  loadBasemap: () => new Promise(() => undefined),
  wantsBlankMap: () => false,
}));

const { MapController, closingOf } = await import('../controller');

const APPEARANCE = {
  theme: 'dark',
  color: '#c6ff3d',
  showRoutes: true,
  viewMode: 'territory',
} as const;

function start(size = { width: 375, height: 667 }) {
  const controller = new MapController({} as HTMLElement, APPEARANCE);
  const map = lib.state.maps[lib.state.maps.length - 1]!;
  map.page = { ...size };
  map.own = { ...size };
  map.styleLoaded();
  return { controller, map };
}

const rect = (left: number, top: number, right: number, bottom: number): Rect => ({
  left,
  top,
  right,
  bottom,
});

/** Three kilometres along a canal and back on the other bank: fifty times as wide as tall. */
const CANAL: BBox = [0, -0.0003, 0.03, 0.0003];

/** A 375x667 phone with the shortest card: a strip 52 pixels high is free under the map buttons. */
const SMALL_PHONE = {
  size: { width: 375, height: 667 },
  bounds: rect(10, 10, 365, 657),
  over: [
    rect(10, 10, 217, 101),
    rect(319, 10, 365, 100),
    rect(319, 108, 365, 242),
    rect(10, 294, 365, 587),
    rect(10, 595, 365, 657),
  ],
};

/** What is handed to the map for a selected run: route, closing lines, the two dots. */
function selected(
  finish: [number, number],
  startAt: [number, number],
  closing: [number, number][][] = [],
): FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        properties: { kind: 'route' },
        geometry: { type: 'MultiLineString', coordinates: [[startAt, [0.01, 51.51], finish]] },
      },
      ...closing.map((line) => ({
        type: 'Feature' as const,
        properties: { kind: 'bridge' },
        geometry: { type: 'LineString' as const, coordinates: line },
      })),
      {
        type: 'Feature',
        properties: { kind: 'finish' },
        geometry: { type: 'Point', coordinates: finish },
      },
      {
        type: 'Feature',
        properties: { kind: 'start' },
        geometry: { type: 'Point', coordinates: startAt },
      },
    ],
  };
}

/** Forty-odd metres apart in London. */
const FINISH: [number, number] = [-0.12, 51.5];
const START: [number, number] = [-0.1194, 51.5];

beforeEach(() => {
  lib.state.maps.length = 0;
});

describe('the layers of the selected run', () => {
  it('put the dashes of a closing line where nothing fills the gaps between them', () => {
    const { map } = start();
    const order = map.layers.map((layer) => layer.id).filter((id) => id.startsWith('rl-sel-'));
    expect(order).toEqual([
      'rl-sel-loops-fill',
      // The outline of the loops runs along every closing line, in the colour of the dashes.
      // It has to lie under the dark band the dashes are drawn on.
      'rl-sel-loops-line',
      'rl-sel-bridge-case',
      'rl-sel-route-case',
      'rl-sel-route',
      'rl-sel-bridge',
      // The marks for closing lines too short to be seen lie round the dots, under them.
      'rl-sel-finish-join',
      'rl-sel-start-join',
      'rl-sel-finish',
      'rl-sel-start',
    ]);
    const paint = (id: string) => map.layers.find((layer) => layer.id === id)!.paint;
    expect(paint('rl-sel-bridge')['line-dasharray']).toEqual([1.2, 1.2]);
    expect(paint('rl-sel-bridge-case')['line-dasharray']).toBeUndefined();
    // Dashes in the colour of the route, on a band of the colour around it, wide enough to
    // cover the outline underneath.
    expect(paint('rl-sel-bridge')['line-color']).toBe(paint('rl-sel-route')['line-color']);
    expect(paint('rl-sel-bridge-case')['line-color']).toBe(
      paint('rl-sel-route-case')['line-color'],
    );
    expect(paint('rl-sel-bridge-case')['line-color']).not.toBe(
      paint('rl-sel-bridge')['line-color'],
    );
    expect(paint('rl-sel-bridge-case')['line-width'] as number).toBeGreaterThan(
      (paint('rl-sel-loops-line')['line-width'] as number) + 2,
    );
  });
});

describe('the start and finish dots', () => {
  const look = (map: InstanceType<typeof lib.FakeMap>, id: string) =>
    map.layers.find((layer) => layer.id === id)!.paint;

  it('are drawn at their usual size and in their place when no closing line ends at them', () => {
    const { controller, map } = start();
    controller.setData({ selected: selected(FINISH, [-0.11, 51.5]) });
    expect(look(map, 'rl-sel-finish')).toMatchObject({
      'circle-radius': 6,
      'circle-stroke-width': 2.5,
      'circle-translate': ['literal', [0, 0]],
    });
    expect(look(map, 'rl-sel-start')).toMatchObject({
      'circle-radius': 4.5,
      'circle-stroke-width': 2.5,
      'circle-translate': ['literal', [0, 0]],
    });
  });

  it('give way to a closing line between them: smaller and stepped back while it is short', () => {
    const { controller, map } = start();
    controller.setData({ selected: selected(FINISH, START, [[FINISH, START]]) });
    for (const [id, radius] of [
      ['rl-sel-finish', 6],
      ['rl-sel-start', 4.5],
    ] as const) {
      const size = look(map, id)['circle-radius'] as unknown[];
      expect(size.slice(0, 3)).toEqual(['interpolate', ['linear'], ['zoom']]);
      const stops = size.slice(3) as number[];
      const zooms = stops.filter((_, i) => i % 2 === 0);
      const radii = stops.filter((_, i) => i % 2 === 1);
      // The stops rise, as the map demands. The dot is full-sized at both ends of them (far out,
      // where the line is too short to show a dash and a gap, and close in) and small in between.
      for (let i = 1; i < zooms.length; i++) expect(zooms[i]!).toBeGreaterThan(zooms[i - 1]!);
      expect(radii[0]!).toBeCloseTo(radius, 5);
      expect(Math.min(...radii)).toBeCloseTo(radius * 0.6, 5);
      expect(radii[radii.length - 1]!).toBeCloseTo(radius, 5);

      const moved = look(map, id)['circle-translate'] as unknown[];
      const shifts = moved
        .slice(3)
        .filter((_, i) => i % 2 === 1)
        .map((stop) => (stop as ['literal', [number, number]])[1]);
      // Far out the dot is on its place: the ring of the start is centred on the start.
      expect(Math.hypot(...shifts[0]!)).toBeCloseTo(0, 5);
      // While the line is short but can be seen, the dot stands back from it by its whole (small)
      // radius, away from the other dot, which lies due east or west of it here. Zoomed in it is
      // back in place.
      const furthest = shifts.reduce((a, b) => (Math.abs(b[0]) > Math.abs(a[0]) ? b : a));
      expect(Math.abs(furthest[0])).toBeCloseTo((radius + 2.5) * 0.6, 5);
      expect(furthest[1]).toBeCloseTo(0, 5);
      expect(Math.sign(furthest[0])).toBe(id === 'rl-sel-finish' ? -1 : 1);
      expect(shifts[shifts.length - 1]).toEqual([0, 0]);
    }
  });

  it('leave a short closing line finer dashes to be seen by', () => {
    const { controller, map } = start();
    controller.setData({ selected: selected(FINISH, START, [[FINISH, START]]) });
    const dashes = look(map, 'rl-sel-bridge')['line-dasharray'] as unknown[];
    expect(dashes.slice(0, 3)).toEqual(['step', ['zoom'], ['literal', [0.8, 0.8]]]);
    const zooms = dashes.slice(3).filter((_, i) => i % 2 === 0) as number[];
    const patterns = dashes.slice(3).filter((_, i) => i % 2 === 1);
    for (let i = 1; i < zooms.length; i++) expect(zooms[i]!).toBeGreaterThan(zooms[i - 1]!);
    // The usual dashes from the zoom at which these 0.0006 degrees are 30 pixels long; finer
    // ones, of two kinds in turn, below it.
    expect(patterns[patterns.length - 1]).toEqual(['literal', [1.2, 1.2]]);
    const px0 = (0.0006 / 360) * 512;
    expect(px0 * 2 ** zooms[zooms.length - 1]!).toBeCloseTo(30, 6);
    expect(patterns.slice(0, -1).map((p) => (p as [string, number[]])[1][0])).toEqual(
      zooms.slice(0, -1).map((zoom) => (Number.isInteger(zoom) ? 0.8 : 0.57)),
    );
    // The next run has no closing line: nothing to step for.
    controller.setData({ selected: selected(FINISH, [-0.11, 51.5]) });
    expect(look(map, 'rl-sel-bridge')['line-dasharray']).toEqual([1.2, 1.2]);
  });

  it('are back to normal for the next run, and stay as they are when the background map changes', () => {
    const { controller, map } = start();
    controller.setData({ selected: selected(FINISH, START, [[FINISH, START]]) });
    const giving = look(map, 'rl-sel-finish')['circle-radius'];
    // A phone took the graphics away from the tab, or the theme was switched: all layers are new.
    map.styleLoaded();
    expect(look(map, 'rl-sel-finish')['circle-radius']).toEqual(giving);
    controller.setData({ selected: selected(FINISH, [-0.11, 51.5]) });
    expect(look(map, 'rl-sel-finish')['circle-radius']).toBe(6);
  });

  it('get a ring of dashes while the closing line between them is too short to be seen', () => {
    const { controller, map } = start();
    controller.setData({ selected: selected(FINISH, START, [[FINISH, START]]) });
    // One line, one ring: round the start, which is drawn on top. None round the finish.
    expect(look(map, 'rl-sel-finish-join')['icon-opacity']).toBe(0);
    const ring = look(map, 'rl-sel-start-join')['icon-opacity'] as unknown[];
    expect(ring.slice(0, 3)).toEqual(['interpolate', ['linear'], ['zoom']]);
    const [shownUpTo, full, goneFrom, none] = ring.slice(3) as number[];
    expect([full, none]).toEqual([1, 0]);
    // These 0.0006 degrees are 3.6 pixels long at the first zoom and 4.2 at the second: the ring
    // is there for as long as the dots lie on the line, and gone where they have stepped aside
    // and the line shows its own dashes.
    const px0 = (0.0006 / 360) * 512;
    expect(px0 * 2 ** shownUpTo!).toBeCloseTo(3.6, 6);
    expect(px0 * 2 ** goneFrom!).toBeCloseTo(4.2, 6);
    const dot = (look(map, 'rl-sel-start')['circle-radius'] as unknown[]).slice(3) as number[];
    const small = dot.findIndex((value, i) => i % 2 === 1 && Math.abs(value - 4.5 * 0.6) < 1e-6);
    expect(dot[small - 1]!).toBeCloseTo(goneFrom!, 6);

    // The next run came back to its very start: no ring for it.
    controller.setData({ selected: selected(FINISH, [-0.11, 51.5]) });
    expect(look(map, 'rl-sel-start-join')['icon-opacity']).toBe(0);
    expect(look(map, 'rl-sel-finish-join')['icon-opacity']).toBe(0);
  });

  it('get the ring at the end that was joined, when the line ends on the route', () => {
    const { controller, map } = start();
    // Stopped short of a street run earlier: the line goes from the finish to that street.
    const street: [number, number] = [FINISH[0], 51.4996];
    controller.setData({ selected: selected(FINISH, [-0.11, 51.5], [[FINISH, street]]) });
    expect(look(map, 'rl-sel-start-join')['icon-opacity']).toBe(0);
    const ring = look(map, 'rl-sel-finish-join')['icon-opacity'] as unknown[];
    expect(ring.slice(0, 3)).toEqual(['interpolate', ['linear'], ['zoom']]);
    expect((ring.slice(3) as number[]).filter((_, i) => i % 2 === 1)).toEqual([1, 0]);
  });

  it('keep the ring when the background map changes, in the colours of the new one', () => {
    const { controller, map } = start();
    const pictures = () => [...map.images.keys()].sort();
    expect(pictures()).toEqual(['rl-join-mark-dark', 'rl-join-mark-light']);
    const shown = (id: string) => map.layers.find((layer) => layer.id === id)!.layout['icon-image'];
    expect(shown('rl-sel-start-join')).toBe('rl-join-mark-dark');
    controller.setData({ selected: selected(FINISH, START, [[FINISH, START]]) });
    const ring = look(map, 'rl-sel-start-join')['icon-opacity'];

    // A new background map takes the pictures with it, as it takes the layers.
    map.styleLoaded();
    expect(pictures()).toEqual(['rl-join-mark-dark', 'rl-join-mark-light']);
    expect(look(map, 'rl-sel-start-join')['icon-opacity']).toEqual(ring);
    // Layers that were only lost (the graphics came back with the same map) find the pictures
    // still there: nothing is given twice.
    map.layers = [];
    map.fire('style.load');
    expect(look(map, 'rl-sel-start-join')['icon-opacity']).toEqual(ring);

    controller.setAppearance({ ...APPEARANCE, theme: 'light' });
    for (const id of ['rl-sel-start-join', 'rl-sel-finish-join']) {
      expect(shown(id)).toBe('rl-join-mark-light');
    }
    expect(look(map, 'rl-sel-start-join')['icon-opacity']).toEqual(ring);
  });

  it('know which closing line is theirs', () => {
    // Closed from finish to start: one line, a dot at each end.
    const both = closingOf(selected(FINISH, START, [[FINISH, START]]));
    expect(both.finish?.shared).toBe(true);
    expect(both.start?.shared).toBe(true);
    expect(both.finish!.away[0]).toBeCloseTo(-1, 5);
    expect(both.start!.away[0]).toBeCloseTo(1, 5);

    // Stopped short of a street run earlier: a line from the finish to that street, due south.
    const street: [number, number] = [FINISH[0], 51.4996];
    const one = closingOf(selected(FINISH, [-0.11, 51.5], [[FINISH, street]]));
    expect(one.start).toBeNull();
    expect(one.finish?.shared).toBe(false);
    // The dot lies north of the line's other end: up the screen.
    expect(one.finish!.away[0]).toBeCloseTo(0, 5);
    expect(one.finish!.away[1]).toBeCloseTo(-1, 5);

    // The lines of a run joined at both ends come as one feature.
    const two: FeatureCollection = selected(FINISH, START);
    two.features.push({
      type: 'Feature',
      properties: { kind: 'bridge' },
      geometry: {
        type: 'MultiLineString',
        coordinates: [
          [FINISH, street],
          [START, [START[0], 51.5004]],
        ],
      },
    });
    const each = closingOf(two);
    expect(each.finish!.away[1]).toBeCloseTo(-1, 5);
    expect(each.start!.away[1]).toBeCloseTo(1, 5);
    expect(each.finish!.shared || each.start!.shared).toBe(false);

    expect(closingOf({ type: 'FeatureCollection', features: [] })).toEqual({
      finish: null,
      start: null,
      shortestPx0: null,
    });
  });
});

describe('fit', () => {
  it('uses the low strip the layout picked for a long flat run on a small phone', () => {
    const { controller, map } = start(SMALL_PHONE.size);
    const padding = paddingFor(SMALL_PHONE.size, SMALL_PHONE.bounds, SMALL_PHONE.over, CANAL);
    // The strip between the map buttons and the card: 24 pixels to draw in, under 40.
    expect(padding).toEqual({ top: 256, bottom: 387, left: 24, right: 24 });
    expect(controller.fit(CANAL, padding, 0)).toBe(true);
    // It used to be turned down here for an even 24 all round, which put the run behind the card.
    expect(map.fits).toHaveLength(1);
    expect(map.fits[0]!.padding).toEqual(padding);
  });

  it('falls back to a small even padding only when the padding leaves no room to draw in', () => {
    const { controller, map } = start(SMALL_PHONE.size);
    controller.fit(CANAL, { top: 300, bottom: 360, left: 24, right: 24 }, 0);
    expect(map.fits[0]!.padding).toBe(24);
  });

  it('tells the map its new size first when the phone has just been turned', () => {
    const { controller, map } = start({ width: 375, height: 667 });
    const resized = vi.fn();
    controller.onResize = resized;
    // Turned on its side: the page is laid out anew at once, the map has not heard yet.
    map.page = { width: 667, height: 375 };
    const sideways = { top: 24, bottom: 280, left: 240, right: 70 };
    expect(controller.fit(CANAL, sideways, 300)).toBe(true);
    expect(map.log).toEqual(['resize', 'fit']);
    expect(map.fits[0]!.mapSize).toEqual({ width: 667, height: 375 });
    expect(map.fits[0]!.padding).toEqual(sideways);
    // Whoever asked for the fit knows about the new size already.
    expect(resized).not.toHaveBeenCalled();

    // When the map then notices the new size by itself, nothing has changed for it.
    map.log.length = 0;
    controller.fit(CANAL, sideways, 300);
    expect(map.log).toEqual(['fit']);
  });

  it('says so when the map cannot do it, and does not pretend the run was placed', () => {
    const { controller, map } = start({ width: 40, height: 40 });
    expect(controller.fit(CANAL, { top: 24, bottom: 24, left: 24, right: 24 }, 0)).toBe(false);
    expect(map.fits).toHaveLength(0);
    expect(controller.standsAsPlaced()).toBe(false);
    expect(controller.fit([NaN, 0, 1, 1], { top: 0, bottom: 0, left: 0, right: 0 }, 0)).toBe(false);
  });
});

describe('what counts as the user moving the map', () => {
  it('is a drag or a pinch, not the map taking on a new size', () => {
    const { controller, map } = start();
    const resized = vi.fn();
    controller.onResize = resized;
    controller.fit(CANAL, { top: 24, bottom: 24, left: 24, right: 24 }, 0);
    expect(controller.standsAsPlaced()).toBe(true);

    // The window was resized: the map follows by itself, and says so.
    map.page = { width: 667, height: 375 };
    map.resize();
    expect(resized).toHaveBeenCalledTimes(1);
    expect(controller.standsAsPlaced()).toBe(true);

    map.fire('movestart', { originalEvent: {} });
    expect(controller.standsAsPlaced()).toBe(false);
  });

  it('is a turn of the mouse wheel too, though the move it starts does not say who started it', () => {
    const { controller, map } = start();
    controller.fit(CANAL, { top: 24, bottom: 24, left: 24, right: 24 }, 0);
    map.fire('wheel');
    map.fire('movestart');
    expect(controller.standsAsPlaced()).toBe(false);
    // Fitting a run puts the map in our hands again.
    controller.fit(CANAL, { top: 24, bottom: 24, left: 24, right: 24 }, 0);
    expect(controller.standsAsPlaced()).toBe(true);
  });

  it('leaves a run that was slid out from under its card in a state to be slid again', () => {
    const { controller, map } = start({ width: 375, height: 667 });
    // The run lies 100..130 across and 380..400 down; the card covers everything below 300.
    const run: BBox = [0.1, -0.4, 0.13, -0.38];
    const padding = { top: 110, bottom: 367, left: 24, right: 70 };
    expect(controller.reveal(run, [0.11, -0.39], padding)).toBe(false);
    expect(map.pans).toEqual([[0, 100]]);
    expect(controller.standsAsPlaced()).toBe(true);
    map.fire('movestart', { originalEvent: {} });
    expect(controller.standsAsPlaced()).toBe(false);
  });
});
