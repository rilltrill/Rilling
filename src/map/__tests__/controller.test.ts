import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BBox } from '../../core/types';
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
    layers: { id: string; paint: Record<string, unknown> }[] = [];
    sources = new Map<string, FakeSource>();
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
      this.fire('style.load');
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
    addLayer(layer: { id: string; paint?: Record<string, unknown> }): void {
      this.layers.push({ id: layer.id, paint: { ...layer.paint } });
    }
    setPaintProperty(id: string, name: string, value: unknown): void {
      const layer = this.layers.find((l) => l.id === id);
      if (!layer) throw new Error(`No layer ${id}`);
      layer.paint[name] = value;
    }
    setLayoutProperty(): void {}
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

const { MapController } = await import('../controller');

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

beforeEach(() => {
  lib.state.maps.length = 0;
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
