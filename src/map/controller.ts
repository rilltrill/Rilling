import * as maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
// MapLibre 6 does its heavy lifting in a worker whose file the bundler must be told about.
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import type { BBox, LngLat } from '../core/types';
import type { MapTheme, ViewMode } from '../data/settings';
import { EMPTY, type FeatureCollection } from './geojson';
import {
  dotLook,
  dotZooms,
  joinAtDot,
  joinMarkPicture,
  joinMarkZooms,
  leavesRoom,
  dashSteps,
  lengthAtZoom0,
  type Dashes,
  type DotLook,
  type JoinAtDot,
  type Padding,
} from './layout';
import { LAP_OPACITY, TERRITORY_OPACITY, mix, territoryFill } from './shading';
import { blankStyle, labelLayerId, loadBasemap, wantsBlankMap } from './style';

export type { Padding };

maplibregl.setWorkerUrl(workerUrl);

export interface MapAppearance {
  theme: MapTheme;
  /** Territory colour, #rrggbb. */
  color: string;
  showRoutes: boolean;
  viewMode: ViewMode;
}

export interface MapData {
  territory: FeatureCollection;
  loops: FeatureCollection;
  routes: FeatureCollection;
  selected: FeatureCollection;
}

const SOURCES: Record<keyof MapData, string> = {
  territory: 'rl-territory',
  loops: 'rl-loops',
  routes: 'rl-routes',
  selected: 'rl-selected',
};

const RAD = Math.PI / 180;
/** How close (in screen pixels) a tap has to be to a route to mean that route. */
const TAP_RADIUS_PX = 14;

function kind(name: string): maplibregl.FilterSpecification {
  return ['==', ['get', 'kind'], name];
}

/** The start and finish dots at their usual size: the radius of the disc, the width of its edge. */
const DOTS = {
  finish: { radius: 6, stroke: 2.5 },
  start: { radius: 4.5, stroke: 2.5 },
} as const;

/**
 * The dashes of a closing line, in widths of the line: the usual ones, and finer ones for a line
 * that is only a few pixels long on screen (see `dashSteps`).
 */
const DASHES: Record<Dashes, [number, number]> = {
  usual: [1.2, 1.2],
  fine: [0.8, 0.8],
  finer: [0.57, 0.57],
};

/** The colour the selected run is drawn in, and the colour around it that sets it off. */
const INK: Record<MapTheme, string> = { dark: '#ffffff', light: '#14181d' };
const PAPER: Record<MapTheme, string> = { dark: '#0b0d10', light: '#ffffff' };

/**
 * The picture of the mark round a dot whose closing line is too short to be seen (see
 * `styleClosing`), by the name the map knows it under: one for each kind of map.
 */
const JOIN_MARK_PICTURE: Record<MapTheme, string> = {
  dark: 'rl-join-mark-dark',
  light: 'rl-join-mark-light',
};

/**
 * Our layers, bottom to top. Colours and visibility are filled in by `applyAppearance`.
 *
 * The selected run: the outline of its loops lies under everything else of it. Along the route it
 * is hidden by the route, and along a closing line by that line's dark band, on which the dashes
 * are drawn. (Drawn above them, as it once was, it filled the gaps between the dashes: the line
 * that closes the loop looked like more of the route.) The band lies under the route so that it
 * takes no bite out of the route where the two meet.
 */
const LAYERS: maplibregl.AddLayerObject[] = [
  { id: 'rl-heat', type: 'fill', source: SOURCES.loops, paint: { 'fill-antialias': false } },
  { id: 'rl-territory-fill', type: 'fill', source: SOURCES.territory, paint: {} },
  {
    id: 'rl-routes',
    type: 'line',
    source: SOURCES.routes,
    layout: { 'line-join': 'round', 'line-cap': 'round' },
    paint: { 'line-width': ['interpolate', ['linear'], ['zoom'], 8, 0.6, 13, 1.2, 17, 2.4] },
  },
  {
    id: 'rl-territory-glow',
    type: 'line',
    source: SOURCES.territory,
    layout: { 'line-join': 'round' },
    paint: { 'line-width': 12, 'line-blur': 10 },
  },
  {
    id: 'rl-territory-line',
    type: 'line',
    source: SOURCES.territory,
    layout: { 'line-join': 'round' },
    paint: { 'line-width': ['interpolate', ['linear'], ['zoom'], 8, 1, 14, 1.8, 18, 2.6] },
  },
  {
    id: 'rl-sel-loops-fill',
    type: 'fill',
    source: SOURCES.selected,
    filter: kind('loops'),
    paint: {},
  },
  {
    id: 'rl-sel-loops-line',
    type: 'line',
    source: SOURCES.selected,
    filter: kind('loops'),
    layout: { 'line-join': 'round' },
    paint: { 'line-width': 2 },
  },
  {
    id: 'rl-sel-bridge-case',
    type: 'line',
    source: SOURCES.selected,
    filter: kind('bridge'),
    paint: { 'line-width': 6.5 },
  },
  {
    id: 'rl-sel-route-case',
    type: 'line',
    source: SOURCES.selected,
    filter: kind('route'),
    layout: { 'line-join': 'round', 'line-cap': 'round' },
    paint: { 'line-width': 6.5 },
  },
  {
    id: 'rl-sel-route',
    type: 'line',
    source: SOURCES.selected,
    filter: kind('route'),
    layout: { 'line-join': 'round', 'line-cap': 'round' },
    paint: { 'line-width': 3 },
  },
  {
    id: 'rl-sel-bridge',
    type: 'line',
    source: SOURCES.selected,
    filter: kind('bridge'),
    paint: { 'line-width': 2.5, 'line-dasharray': DASHES.usual },
  },
  // The mark round a dot whose closing line is too short to be seen: shown by `styleClosing`.
  // Never in the way of the names on the map, and never left out for them.
  ...(['finish', 'start'] as const).map((name): maplibregl.AddLayerObject => ({
    id: `rl-sel-${name}-join`,
    type: 'symbol',
    source: SOURCES.selected,
    filter: kind(name),
    layout: {
      'icon-image': JOIN_MARK_PICTURE.dark,
      'icon-allow-overlap': true,
      'icon-ignore-placement': true,
    },
    paint: { 'icon-opacity': 0 },
  })),
  // The dots are sized and placed by `styleClosing`: they give way to a closing line that ends
  // at them.
  {
    id: 'rl-sel-finish',
    type: 'circle',
    source: SOURCES.selected,
    filter: kind('finish'),
    paint: {
      'circle-radius': DOTS.finish.radius,
      'circle-stroke-width': DOTS.finish.stroke,
      'circle-translate-anchor': 'map',
    },
  },
  {
    id: 'rl-sel-start',
    type: 'circle',
    source: SOURCES.selected,
    filter: kind('start'),
    paint: {
      'circle-radius': DOTS.start.radius,
      'circle-stroke-width': DOTS.start.stroke,
      'circle-translate-anchor': 'map',
    },
  },
];

type Position = readonly [number, number];

/** The closing lines of the selected run, as far as they bear on how they and the dots are drawn. */
export interface Closing {
  /** The closing line that ends at each of the two dots, where one does. */
  finish: JoinAtDot | null;
  start: JoinAtDot | null;
  /** How long the shortest closing line is on screen at zoom 0, in pixels; null without any. */
  shortestPx0: number | null;
}

export function closingOf(selected: FeatureCollection): Closing {
  const dots: { finish: Position | null; start: Position | null } = { finish: null, start: null };
  const lines: [Position, Position][] = [];
  for (const feature of selected.features) {
    const name: unknown = feature.properties?.['kind'];
    const geometry = feature.geometry;
    if ((name === 'finish' || name === 'start') && geometry.type === 'Point') {
      dots[name] = [geometry.coordinates[0]!, geometry.coordinates[1]!];
    } else if (name === 'bridge') {
      const parts =
        geometry.type === 'LineString'
          ? [geometry.coordinates]
          : geometry.type === 'MultiLineString'
            ? geometry.coordinates
            : [];
      for (const part of parts) {
        const first = part[0];
        const last = part[part.length - 1];
        if (first && last && part.length >= 2) {
          lines.push([
            [first[0]!, first[1]!],
            [last[0]!, last[1]!],
          ]);
        }
      }
    }
  }
  const lengths = lines.map(([from, to]) => lengthAtZoom0(from, to)).filter((px0) => px0 > 0);
  return {
    finish: dots.finish ? joinAtDot(dots.finish, dots.start, lines) : null,
    start: dots.start ? joinAtDot(dots.start, dots.finish, lines) : null,
    shortestPx0: lengths.length ? Math.min(...lengths) : null,
  };
}

/**
 * Owns the MapLibre map. Knows nothing about runs or settings: it is handed GeoJSON and an
 * appearance, and reports taps.
 */
/**
 * How much smaller a run picked on the map may be drawn for all of it to show beside its card
 * (3 = to a third of its size). Beyond that the user is clearly looking at a detail of it.
 */
const MAX_ZOOM_OUT_ON_TAP = 3;

export class MapController {
  readonly map: maplibregl.Map;
  /** Called with the tapped position and how many metres of slack the tap deserves. */
  onTap: (point: LngLat, toleranceM: number) => void = () => undefined;
  /** Called when it is known whether a real background map could be loaded. */
  onBasemap: (online: boolean) => void = () => undefined;
  onLocateError: (reason: 'denied' | 'unavailable') => void = () => undefined;
  /** Called when the map has taken on a new size: the window was resized, a phone was turned. */
  onResize: () => void = () => undefined;

  private data: MapData = { territory: EMPTY, loops: EMPTY, routes: EMPTY, selected: EMPTY };
  private appearance: MapAppearance;
  private basemapRequest = 0;
  private readonly geolocate: maplibregl.GeolocateControl;
  private destroyed = false;
  /** True while the map is where `fit` or `reveal` last put it: nobody has moved it since. */
  private placed = false;
  /** True while the map is being told its new size by us (see `catchUpWithSize`). */
  private resizing = false;

  /** Throws when the browser cannot provide WebGL 2. */
  constructor(container: HTMLElement, appearance: MapAppearance) {
    this.appearance = appearance;
    const testing = wantsBlankMap();
    this.map = new maplibregl.Map({
      container,
      // Start on a plain background so the territory shows at once; the real map follows.
      style: blankStyle(appearance.theme),
      center: [0, 25],
      zoom: 1.2,
      attributionControl: { compact: true },
      dragRotate: false,
      pitchWithRotate: false,
      touchPitch: false,
      maxPitch: 0,
      fadeDuration: testing ? 0 : 300,
    });
    const map = this.map;
    map.touchZoomRotate.disableRotation();
    map.keyboard.disableRotation();

    this.geolocate = new maplibregl.GeolocateControl({
      positionOptions: { enableHighAccuracy: true, timeout: 15_000 },
      trackUserLocation: true,
      fitBoundsOptions: { maxZoom: 15 },
    });
    this.geolocate.on('error', (e: { code?: number }) =>
      this.onLocateError(e.code === 1 ? 'denied' : 'unavailable'),
    );
    // The control's own button is hidden by our stylesheet; `locate()` presses it for us.
    map.addControl(this.geolocate, 'top-right');

    map.on('style.load', () => this.ensureLayers());
    // Only a drag, pinch or key press carries the event that caused it: our own moves do not.
    map.on('movestart', (e) => {
      if ((e as { originalEvent?: unknown }).originalEvent) this.placed = false;
    });
    // A turn of the mouse wheel zooms without saying so there.
    map.on('wheel', () => {
      this.placed = false;
    });
    map.on('resize', () => {
      if (!this.resizing) this.onResize();
    });
    map.on('click', (e) => {
      const metresPerPixel =
        (40_075_016.686 * Math.cos(e.lngLat.lat * RAD)) / (512 * 2 ** map.getZoom());
      this.onTap([e.lngLat.lng, e.lngLat.lat], TAP_RADIUS_PX * metresPerPixel);
    });
    map.on('error', (e) => console.warn('Map error', e.error ?? e));

    void this.loadTheme(appearance.theme);
    if (testing) (window as unknown as { __rillingMap?: maplibregl.Map }).__rillingMap = map;
  }

  destroy(): void {
    this.destroyed = true;
    this.map.remove();
  }

  // -------------------------------------------------------------------------------------------
  // Style
  // -------------------------------------------------------------------------------------------

  private async loadTheme(theme: MapTheme): Promise<void> {
    const request = ++this.basemapRequest;
    const basemap = await loadBasemap(theme);
    if (this.destroyed || request !== this.basemapRequest) return;
    this.onBasemap(basemap.online);
    this.map.setStyle(basemap.style, { diff: false });
  }

  /**
   * (Re)create our sources and layers. Everything that touches the style funnels through here, and
   * it runs after every style load: first load, theme switch, and the rebuild MapLibre does when a
   * phone takes the graphics context away from a backgrounded tab.
   */
  private ensureLayers(): void {
    const map = this.map;
    let before: string | undefined;
    try {
      before = labelLayerId(map.getStyle().layers);
    } catch {
      return; // style torn down under us; the next style.load comes back here
    }
    for (const key of Object.keys(SOURCES) as (keyof MapData)[]) {
      const id = SOURCES[key];
      const source = map.getSource(id) as maplibregl.GeoJSONSource | undefined;
      if (source) void source.setData(this.data[key]);
      else
        map.addSource(id, { type: 'geojson', data: this.data[key], maxzoom: 15, tolerance: 0.3 });
    }
    // Pictures go with the style too, and have to be there before the layers that show them.
    // Drawn at two pixels to the screen pixel at least: the map places a picture between pixels,
    // and one drawn pixel for pixel comes out blurred then.
    const ratio =
      typeof devicePixelRatio === 'number'
        ? Math.min(3, Math.max(2, Math.ceil(devicePixelRatio)))
        : 2;
    for (const theme of ['dark', 'light'] as const) {
      const id = JOIN_MARK_PICTURE[theme];
      if (!map.hasImage(id))
        map.addImage(id, joinMarkPicture(INK[theme], PAPER[theme], ratio), { pixelRatio: ratio });
    }
    for (const layer of LAYERS) {
      if (!map.getLayer(layer.id))
        map.addLayer(layer, before && map.getLayer(before) ? before : undefined);
    }
    this.applyAppearance();
  }

  setAppearance(next: MapAppearance): void {
    const themeChanged = next.theme !== this.appearance.theme;
    this.appearance = next;
    if (themeChanged) void this.loadTheme(next.theme);
    this.applyAppearance();
  }

  private applyAppearance(): void {
    const map = this.map;
    if (!map.getLayer('rl-territory-fill')) return;
    const { theme, color, showRoutes, viewMode } = this.appearance;
    const dark = theme === 'dark';
    // On a light map the bright territory colours wash out, so they are deepened a little.
    const fill = territoryFill(color, theme);
    const edge = dark ? color : mix(color, '#000000', 0.42);
    const ink = INK[theme];
    const paper = PAPER[theme];
    const paint = (layer: string, name: string, value: unknown) =>
      map.setPaintProperty(layer, name as never, value as never);
    const show = (layer: string, visible: boolean) =>
      map.setLayoutProperty(layer, 'visibility', visible ? 'visible' : 'none');

    paint('rl-territory-fill', 'fill-color', fill);
    paint('rl-territory-fill', 'fill-opacity', TERRITORY_OPACITY[theme]);
    paint('rl-heat', 'fill-color', fill);
    // Each run's loops are drawn separately here, over the territory, so ground circled often
    // comes out stronger and ground circled once is never fainter than in the ordinary view.
    paint('rl-heat', 'fill-opacity', LAP_OPACITY[theme]);
    paint('rl-territory-glow', 'line-color', edge);
    paint('rl-territory-glow', 'line-opacity', dark ? 0.5 : 0.3);
    paint('rl-territory-line', 'line-color', edge);
    paint('rl-routes', 'line-color', ink);
    this.styleRoutes();
    paint('rl-sel-loops-fill', 'fill-color', ink);
    paint('rl-sel-loops-fill', 'fill-opacity', dark ? 0.14 : 0.1);
    paint('rl-sel-loops-line', 'line-color', ink);
    paint('rl-sel-route-case', 'line-color', paper);
    paint('rl-sel-route-case', 'line-opacity', 0.85);
    paint('rl-sel-route', 'line-color', ink);
    paint('rl-sel-bridge-case', 'line-color', paper);
    paint('rl-sel-bridge', 'line-color', ink);
    paint('rl-sel-start', 'circle-color', paper);
    paint('rl-sel-start', 'circle-stroke-color', ink);
    paint('rl-sel-finish', 'circle-color', ink);
    paint('rl-sel-finish', 'circle-stroke-color', paper);
    for (const name of ['finish', 'start'] as const) {
      map.setLayoutProperty(`rl-sel-${name}-join`, 'icon-image', JOIN_MARK_PICTURE[theme]);
    }
    this.styleClosing();

    show('rl-heat', viewMode === 'heat');
    show('rl-routes', showRoutes);
  }

  /**
   * Route lines are for reading a street corner, not a whole city: with a long history they pile
   * up into a white carpet that hides the territory. So they fade when zoomed out, and the more
   * routes there are, the fainter each one is drawn. Runs that do not count are fainter still.
   */
  private styleRoutes(): void {
    if (!this.map.getLayer('rl-routes')) return;
    const dark = this.appearance.theme === 'dark';
    const count = Math.max(1, this.data.routes.features.length);
    const density = Math.min(1, Math.max(0.3, Math.sqrt(120 / count)));
    const counted = (dark ? 0.34 : 0.5) * density;
    const other = (dark ? 0.16 : 0.24) * density;
    const tone = (k: number) => ['case', ['==', ['get', 'c'], 1], counted * k, other * k];
    this.map.setPaintProperty('rl-routes', 'line-opacity', [
      'interpolate',
      ['linear'],
      ['zoom'],
      10,
      tone(0.35),
      14.5,
      tone(1),
    ] as never);
  }

  /**
   * A closing line (the run's card says it is drawn on the map) has to be told from the route by
   * its dashes, also when a whole run is fitted on a phone and the line is a dozen pixels long. So
   * at zooms where it is short on screen its dashes are finer, and the start and finish dots give
   * way to it: they are drawn smaller and step back from it (see `dotLook`). Without such a line
   * the dots are simply drawn at their usual size.
   *
   * Zoomed out further the line is too short for any of that: two or three pixels, under the dots.
   * There the dot at its end gets a ring of dashes round it instead, or nothing on the map would
   * say that the route was joined (see `joinMarkStrength`). One line between the two dots gets one
   * ring, round the start, which is the dot drawn on top.
   */
  private styleClosing(): void {
    if (!this.map.getLayer('rl-sel-finish')) return;
    const closing = closingOf(this.data.selected);
    this.map.setPaintProperty(
      'rl-sel-bridge',
      'line-dasharray',
      (closing.shortestPx0 === null
        ? DASHES.usual
        : [
            'step',
            ['zoom'],
            ['literal', DASHES.fine],
            ...dashSteps(closing.shortestPx0).flatMap((step) => [
              step.zoom,
              ['literal', DASHES[step.dashes]],
            ]),
          ]) as never,
    );
    for (const name of ['finish', 'start'] as const) {
      const join = closing[name];
      const zooms = dotZooms(join);
      const over = (pick: (look: DotLook) => unknown): unknown =>
        zooms.length
          ? [
              'interpolate',
              ['linear'],
              ['zoom'],
              ...zooms.flatMap((zoom) => [zoom, pick(dotLook(DOTS[name], join, zoom))]),
            ]
          : pick(dotLook(DOTS[name], null, 0));
      const paint = (property: string, value: unknown) =>
        this.map.setPaintProperty(`rl-sel-${name}`, property as never, value as never);
      paint(
        'circle-radius',
        over((look) => look.radius),
      );
      paint(
        'circle-stroke-width',
        over((look) => look.stroke),
      );
      paint(
        'circle-translate',
        over((look) => ['literal', look.shift]),
      );

      const other = closing[name === 'finish' ? 'start' : 'finish'];
      const marked = join && !(name === 'finish' && join.shared && other?.shared) ? join : null;
      const [shownUpTo, goneFrom] = joinMarkZooms(marked);
      this.map.setPaintProperty(
        `rl-sel-${name}-join`,
        'icon-opacity',
        (shownUpTo !== undefined && goneFrom !== undefined
          ? ['interpolate', ['linear'], ['zoom'], shownUpTo, 1, goneFrom, 0]
          : 0) as never,
      );
    }
  }

  // -------------------------------------------------------------------------------------------
  // Data and camera
  // -------------------------------------------------------------------------------------------

  setData(patch: Partial<MapData>): void {
    for (const key of Object.keys(patch) as (keyof MapData)[]) {
      const value = patch[key];
      if (!value || value === this.data[key]) continue;
      this.data[key] = value;
      // No source right now (style loading, or the graphics context was lost): `ensureLayers`
      // picks the data up when the style is back.
      const source = this.map.getSource(SOURCES[key]) as maplibregl.GeoJSONSource | undefined;
      if (source) void source.setData(value);
      if (key === 'routes') this.styleRoutes();
      if (key === 'selected') this.styleClosing();
    }
  }

  /**
   * The map hears of a new size (a window resized, a phone turned) a moment after the page does.
   * A padding measured on the page as it is now must not be applied to the map as it was: that
   * puts the run in the wrong place, or leaves no room at all. So before the map is asked to show
   * something, it is told its size.
   */
  private catchUpWithSize(): void {
    const container = this.map.getContainer();
    const canvas = this.map.getCanvas();
    if (
      canvas.clientWidth === container.clientWidth &&
      canvas.clientHeight === container.clientHeight
    ) {
      return;
    }
    // Whoever asked for this is fitting already: no need to tell them about the new size.
    this.resizing = true;
    try {
      this.map.resize();
    } finally {
      this.resizing = false;
    }
  }

  /**
   * Never let the padding eat the whole map (small windows, tall cards). The rule is the one the
   * layout goes by when it picks a free patch, so a patch it picked is never turned down here.
   */
  private usable(padding: Padding): boolean {
    const container = this.map.getContainer();
    return leavesRoom({ width: container.clientWidth, height: container.clientHeight }, padding);
  }

  /**
   * Show all of `bbox` inside the padding. `durationMs` 0 jumps there without animation. False
   * when the map could not do it (no camera shows that much on a map this small).
   */
  fit(bbox: BBox, padding: Padding, durationMs: number): boolean {
    const [w, s, e, n] = bbox;
    if (![w, s, e, n].every(Number.isFinite)) return false;
    this.catchUpWithSize();
    const bounds: [[number, number], [number, number]] = [
      [w, Math.max(-85, s)],
      [e, Math.min(85, n)],
    ];
    const room = { padding: this.usable(padding) ? padding : 24, maxZoom: 16.5 };
    if (!this.map.cameraForBounds(bounds, room)) return false;
    this.map.fitBounds(bounds, { ...room, duration: durationMs });
    this.placed = true;
    return true;
  }

  /** Whether the map is still where `fit` or `reveal` last put it: nobody has moved it since. */
  standsAsPlaced(): boolean {
    return this.placed;
  }

  /**
   * Bring a run that was picked on the map out from under its card, disturbing the view as little
   * as possible. Returns true when the run was fitted afresh (so the caller can keep it fitted).
   *
   *  - It fits beside the card at this zoom: the map slides until all of it shows (or stays put).
   *  - It is a little too big: the map zooms out just enough to show all of it.
   *  - It is far too big, because the user has zoomed right in on a detail: the zoom is theirs,
   *    and only `point` (the place that was tapped) is slid into view.
   */
  reveal(bbox: BBox, point: LngLat, padding: Padding): boolean {
    this.catchUpWithSize();
    if (!this.usable(padding)) return false;
    const [w, s, e, n] = bbox;
    if (![w, s, e, n, point[0], point[1]].every(Number.isFinite)) return false;
    const size = this.map.getContainer().getBoundingClientRect();
    const free = {
      left: padding.left,
      top: padding.top,
      right: size.width - padding.right,
      bottom: size.height - padding.bottom,
    };
    const a = this.map.project([w, Math.min(85, n)]);
    const b = this.map.project([e, Math.max(-85, s)]);
    let box = { left: a.x, top: a.y, right: b.x, bottom: b.y };
    const tooBig = Math.max(
      (box.right - box.left) / (free.right - free.left),
      (box.bottom - box.top) / (free.bottom - free.top),
    );
    if (tooBig > 1 && tooBig <= MAX_ZOOM_OUT_ON_TAP) return this.fit(bbox, padding, 300);
    if (tooBig > 1) {
      const p = this.map.project(point);
      box = { left: p.x, top: p.y, right: p.x, bottom: p.y };
    }
    const shift = (lo: number, hi: number, freeLo: number, freeHi: number) =>
      lo < freeLo ? lo - freeLo : hi > freeHi ? hi - freeHi : 0;
    const dx = shift(box.left, box.right, free.left, free.right);
    const dy = shift(box.top, box.bottom, free.top, free.bottom);
    // The view is the user's own, moved (if at all) only as far as the run needed. Until they
    // move it again it can be put right the same way when the card grows or the phone is turned.
    this.placed = true;
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return false;
    this.map.panBy([dx, dy], { duration: 300 });
    return false;
  }

  zoomBy(delta: number): void {
    this.placed = false;
    this.map.easeTo({ zoom: this.map.getZoom() + delta, duration: 250 });
  }

  /** Show (and follow) the user's position. Asks for permission the first time. */
  locate(): void {
    this.placed = false;
    this.geolocate.trigger();
  }
}
