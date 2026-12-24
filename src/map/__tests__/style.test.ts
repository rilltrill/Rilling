import type { LayerSpecification, StyleSpecification } from 'maplibre-gl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  absolute,
  blankStyle,
  labelLayerId,
  loadBasemap,
  normalise,
  wantsBlankMap,
} from '../style';

/**
 * Background maps come from free public servers whose styles the app does not control. These
 * tests feed the style code layer lists shaped like the ones those servers publish (written out
 * here by hand, not copied from them), and servers that are down, slow to the point of an error
 * page, or answering with something that is not a style at all.
 */

// ------------------------------------------------------------------------------- layer builders

const layer = (spec: Record<string, unknown>) => spec as unknown as LayerSpecification;

const background = (id = 'background') => layer({ id, type: 'background', paint: {} });

const fill = (id: string, sourceLayer: string) =>
  layer({ id, type: 'fill', source: 'tiles', 'source-layer': sourceLayer, paint: {} });

const line = (id: string, sourceLayer: string) =>
  layer({ id, type: 'line', source: 'tiles', 'source-layer': sourceLayer, paint: {} });

/** A layer that writes names on the map. */
const label = (id: string, sourceLayer: string, textField: unknown = '{name}') =>
  layer({
    id,
    type: 'symbol',
    source: 'tiles',
    'source-layer': sourceLayer,
    layout: { 'text-field': textField, 'text-font': ['Noto Sans Regular'] },
  });

/** A symbol layer that only stamps pictures (one-way arrows, shop icons). */
const icon = (id: string, sourceLayer: string) =>
  layer({
    id,
    type: 'symbol',
    source: 'tiles',
    'source-layer': sourceLayer,
    layout: { 'icon-image': 'arrow', 'symbol-placement': 'line' },
  });

/**
 * A dark style in the manner of OpenFreeMap "dark" (OpenMapTiles data): the name of the sea is the
 * very first symbol layer, just above the water and below buildings and every road.
 */
const DARK_LIKE: LayerSpecification[] = [
  background(),
  fill('water', 'water'),
  fill('landcover_ice_shelf', 'landcover'),
  fill('landcover_glacier', 'landcover'),
  fill('landuse_residential', 'landuse'),
  fill('landcover_wood', 'landcover'),
  fill('landuse_park', 'landuse'),
  line('waterway', 'waterway'),
  label('water_name', 'water_name', ['get', 'name']),
  fill('building', 'building'),
  fill('aeroway-area', 'aeroway'),
  line('aeroway-runway', 'aeroway'),
  line('highway_path', 'transportation'),
  line('highway_minor', 'transportation'),
  line('highway_major_casing', 'transportation'),
  line('highway_major_inner', 'transportation'),
  line('highway_motorway_casing', 'transportation'),
  line('highway_motorway_inner', 'transportation'),
  line('railway', 'transportation'),
  line('highway_motorway_bridge_inner', 'transportation'),
  label('highway_name_other', 'transportation_name'),
  label('highway_name_motorway', 'transportation_name', '{ref}'),
  line('boundary_state', 'boundary'),
  line('boundary_country', 'boundary'),
  label('place_other', 'place'),
  label('place_suburb', 'place'),
  label('place_village', 'place'),
  label('place_town', 'place'),
  label('place_city', 'place'),
  label('place_country_major', 'place'),
];

/**
 * A light style in the manner of OpenFreeMap "positron": three separate water label layers low in
 * the stack, and a later label layer whose own name does not say "water" but whose data does.
 */
const POSITRON_LIKE: LayerSpecification[] = [
  background(),
  fill('park', 'park'),
  fill('water', 'water'),
  fill('landuse_residential', 'landuse'),
  fill('landcover_wood', 'landcover'),
  line('waterway', 'waterway'),
  label('waterway_line_label', 'waterway'),
  label('water_name_point_label', 'water_name'),
  label('water_name_line_label', 'water_name'),
  label('ocean_and_sea_names', 'water_name'),
  fill('building', 'building'),
  line('tunnel_motorway_casing', 'transportation'),
  line('highway_path', 'transportation'),
  line('highway_minor', 'transportation'),
  line('highway_major_inner', 'transportation'),
  line('highway_motorway_inner', 'transportation'),
  line('railway', 'transportation'),
  icon('road_oneway', 'transportation'),
  label('highway-name-path', 'transportation_name'),
  label('highway-name-minor', 'transportation_name'),
  label('highway-name-major', 'transportation_name'),
  label('highway-shield', 'transportation_name', '{ref}'),
  line('boundary_3', 'boundary'),
  line('boundary_2', 'boundary'),
  label('place_other', 'place'),
  label('place_city', 'place'),
  label('place_country', 'place'),
];

/**
 * A colourful style in the manner of OpenFreeMap "liberty" / "bright": water names sit high up,
 * above the roads, followed by points of interest that carry both an icon and a name.
 */
const BRIGHT_LIKE: LayerSpecification[] = [
  background(),
  fill('landcover-wood', 'landcover'),
  fill('landuse-residential', 'landuse'),
  fill('water', 'water'),
  line('waterway-river', 'waterway'),
  fill('building', 'building'),
  line('tunnel-minor', 'transportation'),
  line('highway-minor-casing', 'transportation'),
  line('highway-minor', 'transportation'),
  line('highway-primary', 'transportation'),
  line('highway-motorway', 'transportation'),
  line('railway', 'transportation'),
  line('bridge-motorway', 'transportation'),
  line('boundary-land-level-4', 'boundary'),
  line('boundary-land-level-2', 'boundary'),
  label('waterway-name', 'waterway'),
  label('water-name-lakeline', 'water_name'),
  label('water-name-ocean', 'water_name'),
  label('water-name-other', 'water_name'),
  layer({
    id: 'poi-level-1',
    type: 'symbol',
    source: 'tiles',
    'source-layer': 'poi',
    layout: {
      'icon-image': '{class}_11',
      'text-field': ['coalesce', ['get', 'name:en'], ['get', 'name']],
    },
  }),
  icon('road_oneway', 'transportation'),
  label('highway-name-minor', 'transportation_name'),
  label('highway-shield', 'transportation_name', '{ref}'),
  label('place-village', 'place'),
  label('place-city', 'place'),
  label('place-country-1', 'place'),
];

/**
 * A style in the manner of VersaTiles "colorful" (Shortbread data, different layer vocabulary):
 * icon-only markings among the streets, then a block of "label-" layers, then transit and shop
 * symbols.
 */
const VERSATILES_LIKE: LayerSpecification[] = [
  background(),
  fill('water-ocean', 'ocean'),
  fill('land-residential', 'land'),
  fill('land-forest', 'land'),
  line('water-river', 'water_lines'),
  fill('water-area', 'water_polygons'),
  fill('site-hospital', 'sites'),
  fill('building', 'buildings'),
  line('tunnel-street-residential', 'streets'),
  line('street-residential:outline', 'streets'),
  line('street-residential', 'streets'),
  line('street-primary', 'streets'),
  line('street-motorway', 'streets'),
  line('transport-rail', 'streets'),
  line('bridge-street-motorway', 'streets'),
  icon('marking-oneway', 'streets'),
  icon('marking-oneway-reverse', 'streets'),
  line('boundary-country', 'boundaries'),
  line('boundary-state', 'boundaries'),
  label('label-address-housenumber', 'addresses', '{housenumber}'),
  label('label-motorway-shield', 'street_labels', '{ref}'),
  label('label-street-residential', 'street_labels'),
  label('label-street-primary', 'street_labels'),
  label('label-place-neighbourhood', 'place_labels'),
  label('label-place-city', 'place_labels'),
  label('label-boundary-country-large', 'boundary_labels'),
  label('symbol-transit-station', 'public_transport'),
  icon('poi-amenity', 'pois'),
];

const sourceLayerOf = (l: LayerSpecification) =>
  (l as { 'source-layer'?: string })['source-layer'] ?? '';
const hasText = (l: LayerSpecification) =>
  l.type === 'symbol' && !!(l.layout as Record<string, unknown> | undefined)?.['text-field'];
/** Ground-level things that must stay under the territory, by what data they draw. */
const GROUND =
  /^(water|waterway|ocean|water_lines|water_polygons|land|landuse|landcover|park|sites|building|buildings|transportation|streets|aeroway)$/;

describe('labelLayerId on layer lists like those of the public map styles', () => {
  const styles: [string, LayerSpecification[], string][] = [
    ['OpenFreeMap dark', DARK_LIKE, 'highway_name_other'],
    ['OpenFreeMap positron', POSITRON_LIKE, 'highway-name-path'],
    ['OpenFreeMap bright', BRIGHT_LIKE, 'poi-level-1'],
    ['VersaTiles colorful', VERSATILES_LIKE, 'label-address-housenumber'],
  ];

  it.each(styles)(
    '%s: the territory goes under the first street or place name',
    (_n, layers, id) => {
      expect(labelLayerId(layers)).toBe(id);
    },
  );

  it.each(styles)(
    '%s: no road, building, land or water is drawn over the territory',
    (_n, layers) => {
      const id = labelLayerId(layers);
      const from = layers.findIndex((l) => l.id === id);
      expect(from).toBeGreaterThan(0);
      // Our layers are inserted just below `id`: everything from there up is drawn over them.
      for (const above of layers.slice(from)) {
        const what = `${above.id} (${above.type})`;
        expect(['fill', 'fill-extrusion', 'background', 'raster', 'hillshade'], what).not.toContain(
          above.type,
        );
        if (above.type === 'line') expect(sourceLayerOf(above), what).not.toMatch(GROUND);
      }
    },
  );

  it.each(styles)(
    '%s: every street and place name stays readable above the territory',
    (_n, layers) => {
      const id = labelLayerId(layers);
      const from = layers.findIndex((l) => l.id === id);
      for (const below of layers.slice(0, from)) {
        // The only names allowed to end up underneath are those of water.
        if (hasText(below)) expect(`${below.id} ${sourceLayerOf(below)}`).toMatch(/water/i);
      }
    },
  );

  it('is not the first symbol layer when that is a water name far down the stack', () => {
    const firstSymbol = DARK_LIKE.find((l) => l.type === 'symbol');
    expect(firstSymbol?.id).toBe('water_name');
    expect(labelLayerId(DARK_LIKE)).not.toBe('water_name');
    // Putting the territory under "water_name" would put it under these:
    const buried = DARK_LIKE.slice(DARK_LIKE.findIndex((l) => l.id === 'water_name'));
    expect(buried.some((l) => l.id === 'building')).toBe(true);
  });
});

describe('labelLayerId on awkward layer lists', () => {
  it('has no answer when the style writes no names at all', () => {
    expect(labelLayerId([])).toBeUndefined();
    expect(labelLayerId([background()])).toBeUndefined();
    expect(
      labelLayerId([background(), fill('water', 'water'), line('roads', 'streets')]),
    ).toBeUndefined();
    // Icons alone are not names.
    expect(
      labelLayerId([background(), icon('marking-oneway', 'streets'), icon('poi', 'pois')]),
    ).toBeUndefined();
  });

  it('skips symbol layers that only stamp icons', () => {
    const layers = [
      background(),
      line('street', 'streets'),
      icon('marking-oneway', 'streets'),
      icon('poi-amenity', 'pois'),
      label('label-street', 'street_labels'),
    ];
    expect(labelLayerId(layers)).toBe('label-street');
  });

  it('settles for a water name when water names are all there is', () => {
    const layers = [
      background(),
      fill('water', 'water'),
      label('water_name_line', 'water_name'),
      label('water_name_point', 'water_name'),
      line('roads', 'transportation'),
    ];
    expect(labelLayerId(layers)).toBe('water_name_line');
  });

  it('knows a water name by its data when its own name does not say so, and the other way round', () => {
    expect(
      labelLayerId([
        label('label-lake', 'water_polygons_labels'),
        label('label-river', 'water_lines_labels'),
        label('label-street', 'street_labels'),
      ]),
    ).toBe('label-street');
    // A layer on a source without named data layers (for instance GeoJSON) has only its id.
    expect(
      labelLayerId([
        layer({
          id: 'Sea-Water-Names',
          type: 'symbol',
          source: 'seas',
          layout: { 'text-field': '{name}' },
        }),
        layer({
          id: 'cities',
          type: 'symbol',
          source: 'cities',
          layout: { 'text-field': '{name}' },
        }),
      ]),
    ).toBe('cities');
    expect(
      labelLayerId([
        label('WATERWAY_NAMES', 'Rivers'),
        label('names', 'WaterBodies'),
        label('towns', 'place'),
      ]),
    ).toBe('towns');
  });

  it.each([
    ['a plain string', 'Main Street'],
    ['a {token}', '{name:latin}'],
    ['a get expression', ['get', 'name']],
    ['a coalesce expression', ['coalesce', ['get', 'name_en'], ['get', 'name']]],
    ['a format expression', ['format', ['get', 'name'], { 'font-scale': 0.8 }]],
    [
      'a zoom function (old syntax)',
      {
        stops: [
          [0, '{abbr}'],
          [6, '{name}'],
        ],
      },
    ],
  ])('recognises a name written as %s', (_name, textField) => {
    const layers = [background(), icon('arrows', 'streets'), label('names', 'place', textField)];
    expect(labelLayerId(layers)).toBe('names');
  });

  it('does not take a symbol layer with an empty or missing text for a name', () => {
    const layers = [
      background(),
      layer({ id: 'no-layout', type: 'symbol', source: 'tiles', 'source-layer': 'place' }),
      label('empty-text', 'place', ''),
      layer({
        id: 'layout-without-text',
        type: 'symbol',
        source: 'tiles',
        layout: { visibility: 'visible' },
      }),
      label('real', 'place'),
    ];
    expect(labelLayerId(layers)).toBe('real');
  });

  it('ignores a text setting that strayed onto a layer that cannot draw text', () => {
    const layers = [
      background(),
      layer({
        id: 'odd-line',
        type: 'line',
        source: 'tiles',
        'source-layer': 'streets',
        layout: { 'text-field': '{name}' },
      }),
      line('streets', 'streets'),
      label('names', 'street_labels'),
    ];
    expect(labelLayerId(layers)).toBe('names');
  });

  it('counts a name layer that is switched off for now: it may be switched on later', () => {
    const hidden = layer({
      id: 'street-names',
      type: 'symbol',
      source: 'tiles',
      'source-layer': 'transportation_name',
      layout: { 'text-field': '{name}', visibility: 'none' },
    });
    expect(
      labelLayerId([
        background(),
        line('roads', 'transportation'),
        hidden,
        label('places', 'place'),
      ]),
    ).toBe('street-names');
  });

  it('always answers with a layer from the list, and leaves the list alone', () => {
    for (const layers of [DARK_LIKE, POSITRON_LIKE, BRIGHT_LIKE, VERSATILES_LIKE]) {
      const before = JSON.stringify(layers);
      const frozen = Object.freeze(layers.slice());
      const id = labelLayerId(frozen);
      expect(layers.map((l) => l.id)).toContain(id);
      expect(JSON.stringify(layers)).toBe(before);
    }
  });
});

// ---------------------------------------------------------------------------------- blank style

/** Relative luminance of #rrggbb (0 black, 1 white). */
function luminance(hex: string): number {
  const channel = (i: number) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function backgroundColor(style: StyleSpecification): string {
  const first = style.layers[0];
  if (!first || first.type !== 'background') throw new Error('expected a background layer');
  return String(first.paint?.['background-color']);
}

describe('blankStyle', () => {
  it('is a complete style that needs nothing from the network', () => {
    for (const theme of ['dark', 'light'] as const) {
      const style = blankStyle(theme);
      expect(style.version).toBe(8);
      expect(style.sources).toEqual({});
      // No fonts, no icons: either would be a request that fails when offline.
      expect(style.glyphs).toBeUndefined();
      expect(style.sprite).toBeUndefined();
      expect(style.layers).toHaveLength(1);
      expect(style.layers[0]!.type).toBe('background');
      expect(JSON.stringify(style)).not.toMatch(/https?:|\/\//);
      // Nothing to put the territory under: it simply goes on top.
      expect(labelLayerId(style.layers)).toBeUndefined();
    }
  });

  it('is dark for the dark theme and light for the light theme', () => {
    const dark = backgroundColor(blankStyle('dark'));
    const light = backgroundColor(blankStyle('light'));
    expect(dark).toMatch(/^#[0-9a-f]{6}$/i);
    expect(light).toMatch(/^#[0-9a-f]{6}$/i);
    expect(luminance(dark)).toBeLessThan(0.05);
    expect(luminance(light)).toBeGreaterThan(0.7);
  });

  it('hands out a fresh style every time, so the map may scribble on the one it got', () => {
    const first = blankStyle('dark');
    const untouched = JSON.stringify(first);
    first.layers.push({ id: 'rl-territory-fill', type: 'fill', source: 'rl-territory' });
    first.sources['rl-territory'] = {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    };
    // Recolour the background in place: a shared nested object would carry this over as well.
    const background = first.layers[0];
    if (background?.type !== 'background' || !background.paint) {
      throw new Error('fixture: the blank style should start with a painted background layer');
    }
    background.paint['background-color'] = '#ff00ff';
    expect(JSON.stringify(first)).not.toBe(untouched);
    expect(JSON.stringify(blankStyle('dark'))).toBe(untouched);
  });
});

// ------------------------------------------------------------------------------ loading a style

interface FakeResponse {
  ok: boolean;
  json: () => Promise<unknown>;
}
type Answer = (url: string) => FakeResponse | Promise<FakeResponse>;

const ok = (body: unknown): FakeResponse => ({ ok: true, json: async () => body });
const httpError: FakeResponse = {
  ok: false,
  json: async () => ({ message: 'Service Unavailable' }),
};

/** Replaces the network: every style request is answered by `answer`. Returns the addresses asked. */
function network(answer: Answer, search = ''): { asked: string[]; signals: unknown[] } {
  const asked: string[] = [];
  const signals: unknown[] = [];
  vi.stubGlobal('location', { search });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: { signal?: unknown }) => {
      asked.push(String(input));
      signals.push(init?.signal);
      return answer(String(input));
    }),
  );
  return { asked, signals };
}

/** A small but valid style, a new copy each time (loading may rewrite addresses in place). */
function serverStyle(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 8,
    name: 'served',
    sources: { tiles: { type: 'vector', url: 'https://tiles.example/planet.json' } },
    layers: [{ id: 'background', type: 'background' }],
    ...patch,
  };
}

/** What a browser would make of `value` found in a document at `base`. */
const resolved = (value: string, base: string) => new URL(value, base).href;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('loadBasemap', () => {
  it('uses the first server that answers with a style', async () => {
    const { asked, signals } = network(() => ok(serverStyle()));
    const basemap = await loadBasemap('dark');
    expect(basemap.online).toBe(true);
    expect(basemap.style.name).toBe('served');
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/^https:\/\//);
    // The request can be given up on: a server that never answers must not hang the map forever.
    expect(signals[0]).toBeInstanceOf(AbortSignal);
  });

  it('asks for a different style for the dark and the light theme', async () => {
    const dark = network(() => ok(serverStyle()));
    await loadBasemap('dark');
    vi.unstubAllGlobals();
    const light = network(() => ok(serverStyle()));
    await loadBasemap('light');
    expect(dark.asked[0]).not.toBe(light.asked[0]);
  });

  it.each([
    ['answers with an error page', () => httpError],
    ['cannot be reached', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['takes too long', () => Promise.reject(new DOMException('timed out', 'TimeoutError'))],
    [
      'sends something that is not JSON',
      () => ({ ok: true, json: () => Promise.reject(new SyntaxError('Unexpected token <')) }),
    ],
  ] as [string, () => FakeResponse | Promise<FakeResponse>][])(
    'moves on to the next server when the first %s',
    async (_name, failure) => {
      let calls = 0;
      const { asked } = network(() =>
        calls++ === 0 ? failure() : ok(serverStyle({ name: 'second' })),
      );
      const basemap = await loadBasemap('light');
      expect(basemap.online).toBe(true);
      expect(basemap.style.name).toBe('second');
      expect(asked).toHaveLength(2);
      expect(asked[1]).not.toBe(asked[0]);
    },
  );

  it('takes a server that reports an error at its word, even if a map came with the error', async () => {
    let calls = 0;
    const { asked } = network(() =>
      calls++ === 0
        ? { ok: false, json: async () => serverStyle({ name: 'sent with an error' }) }
        : ok(serverStyle({ name: 'second' })),
    );
    const basemap = await loadBasemap('dark');
    expect(basemap.style.name).toBe('second');
    expect(asked).toHaveLength(2);
  });

  it.each([
    ['null', null],
    ['a number', 42],
    ['a string', 'ok'],
    ['a list', []],
    ['an empty object', {}],
    ['an error message', { error: 'rate limited' }],
    ['a style of another version', serverStyle({ version: 7 })],
    ['a style whose version is text', serverStyle({ version: '8' })],
    ['a style without layers', serverStyle({ layers: undefined })],
    ['a style whose layers are not a list', serverStyle({ layers: { background: {} } })],
    ['a style without sources', serverStyle({ sources: undefined })],
    ['a style whose sources are null', serverStyle({ sources: null })],
    ['a style whose sources are text', serverStyle({ sources: 'none' })],
    ['a style whose sources are a number', serverStyle({ sources: 2 })],
    ['a style with a null source', serverStyle({ sources: { tiles: null } })],
    [
      'a style whose sprite list has an entry without an address',
      serverStyle({ sprite: [{ id: 'default' }] }),
    ],
  ])('does not hand the map %s, and tries the next server instead', async (_name, body) => {
    let calls = 0;
    const { asked } = network(() => ok(calls++ === 0 ? body : serverStyle({ name: 'second' })));
    const basemap = await loadBasemap('dark');
    expect(basemap.style.name).toBe('second');
    expect(basemap.online).toBe(true);
    expect(asked).toHaveLength(2);
  });

  it.each(['dark', 'light'] as const)(
    'falls back to the plain %s background when no server has a usable style',
    async (theme) => {
      let calls = 0;
      const { asked } = network(() => {
        calls++;
        if (calls % 3 === 0) return httpError;
        if (calls % 3 === 1) return Promise.reject(new TypeError('Failed to fetch'));
        return ok({ version: 3 });
      });
      const basemap = await loadBasemap(theme);
      expect(basemap.online).toBe(false);
      expect(basemap.style).toEqual(blankStyle(theme));
      // Every server got its one chance; none was hammered.
      expect(asked.length).toBeGreaterThanOrEqual(2);
      expect(new Set(asked).size).toBe(asked.length);
    },
  );

  it('asks no server at all when the address says ?map=blank', async () => {
    for (const search of ['?map=blank', '?foo=1&map=blank', '?map=blank&strava=off']) {
      const { asked } = network(() => ok(serverStyle()), search);
      expect(wantsBlankMap()).toBe(true);
      const basemap = await loadBasemap('light');
      expect(basemap).toEqual({ style: blankStyle('light'), online: false });
      expect(asked).toEqual([]);
      vi.unstubAllGlobals();
    }
    for (const search of ['', '?', '?map=', '?map=blanket', '?mapx=blank', '?blank']) {
      const { asked } = network(() => ok(serverStyle()), search);
      expect(wantsBlankMap(), search).toBe(false);
      expect((await loadBasemap('light')).online, search).toBe(true);
      expect(asked).toHaveLength(1);
      vi.unstubAllGlobals();
    }
  });

  it('leaves complete addresses in the style exactly as they are', async () => {
    const glyphs = 'https://fonts.example/{fontstack}/{range}.pbf';
    const sprite = 'https://sprites.example/dark@2x';
    const tiles = [
      'https://a.example/{z}/{x}/{y}.pbf?key={key}',
      'HTTP://B.example/{z}/{x}/{y}.pbf',
    ];
    network(() =>
      ok(
        serverStyle({
          glyphs,
          sprite,
          sources: {
            a: { type: 'vector', url: 'https://tiles.example/planet.json' },
            b: { type: 'vector', tiles: tiles.slice() },
            c: { type: 'vector', url: 'pmtiles://https://example.com/planet.pmtiles' },
            d: { type: 'raster', url: 'mapbox://mapbox.satellite' },
          },
        }),
      ),
    );
    const { style } = await loadBasemap('dark');
    const sources = style.sources as Record<string, { url?: string; tiles?: string[] }>;
    expect(style.glyphs).toBe(glyphs);
    expect(style.sprite).toBe(sprite);
    expect(sources['a']!.url).toBe('https://tiles.example/planet.json');
    expect(sources['b']!.tiles).toEqual(tiles);
    expect(sources['c']!.url).toBe('pmtiles://https://example.com/planet.pmtiles');
    expect(sources['d']!.url).toBe('mapbox://mapbox.satellite');
  });

  it('completes addresses written relative to the style file, as a browser would', async () => {
    // The style is given to the map as an object, so the map no longer knows where it came from:
    // anything relative would be looked for next to the app instead of on the map server.
    const relative = {
      glyphs: '/fonts/{fontstack}/{range}.pbf',
      sprite: 'sprites/basics',
      sourceUrl: 'planet.json',
      tiles: [
        '/tiles/osm/{z}/{x}/{y}',
        '../tiles/{z}/{x}/{y}.pbf',
        './local/{z}/{x}/{y}.pbf',
        '//cdn.example/{z}/{x}/{y}.pbf',
        'deep/er/{z}/{x}/{y}.pbf?v=2',
      ],
    };
    const { asked } = network(() =>
      ok(
        serverStyle({
          glyphs: relative.glyphs,
          sprite: relative.sprite,
          sources: {
            a: { type: 'vector', url: relative.sourceUrl },
            b: { type: 'vector', tiles: relative.tiles.slice() },
          },
        }),
      ),
    );
    const { style } = await loadBasemap('dark');
    const base = asked[0]!;
    const sources = style.sources as Record<string, { url?: string; tiles?: string[] }>;

    const check = (actual: unknown, value: string) => {
      expect(typeof actual).toBe('string');
      const got = actual as string;
      expect(got, value).toMatch(/^https?:\/\//);
      // Same address a browser would work out from the style's own location...
      expect(new URL(got).href, value).toBe(resolved(value, base));
      // ...with the {placeholders} the map fills in still spelled with braces.
      for (const token of value.match(/\{[a-z]+\}/g) ?? []) expect(got, value).toContain(token);
    };
    check(style.glyphs, relative.glyphs);
    check(style.sprite, relative.sprite);
    check(sources['a']!.url, relative.sourceUrl);
    expect(sources['b']!.tiles).toHaveLength(relative.tiles.length);
    relative.tiles.forEach((value, i) => check(sources['b']!.tiles![i], value));
  });

  it('completes relative addresses against the server that actually answered', async () => {
    let calls = 0;
    const { asked } = network(() =>
      calls++ === 0
        ? httpError
        : ok(serverStyle({ glyphs: 'fonts/{fontstack}/{range}.pbf', sprite: '/sprites/a' })),
    );
    const { style } = await loadBasemap('dark');
    expect(asked).toHaveLength(2);
    expect(new URL(asked[0]!).href).not.toBe(new URL(asked[1]!).href);
    expect(new URL(style.glyphs!).href).toBe(resolved('fonts/{fontstack}/{range}.pbf', asked[1]!));
    expect(new URL(String(style.sprite)).href).toBe(resolved('/sprites/a', asked[1]!));
    if (new URL(asked[0]!).origin !== new URL(asked[1]!).origin) {
      expect(new URL(String(style.sprite)).origin).not.toBe(new URL(asked[0]!).origin);
    }
  });

  it('completes every entry of a sprite list and keeps their names', async () => {
    const { asked } = network(() =>
      ok(
        serverStyle({
          sprite: [
            { id: 'basics', url: 'sprites/basics/sprites' },
            { id: 'shields', url: '/assets/shields' },
            { id: 'elsewhere', url: 'https://sprites.example/x' },
          ],
        }),
      ),
    );
    const { style } = await loadBasemap('light');
    const sprite = style.sprite as { id: string; url: string }[];
    expect(sprite.map((s) => s.id)).toEqual(['basics', 'shields', 'elsewhere']);
    expect(new URL(sprite[0]!.url).href).toBe(resolved('sprites/basics/sprites', asked[0]!));
    expect(new URL(sprite[1]!.url).href).toBe(resolved('/assets/shields', asked[0]!));
    expect(sprite[2]!.url).toBe('https://sprites.example/x');
  });

  it('keeps the layers and everything else in the style as served', async () => {
    const served = serverStyle({
      layers: DARK_LIKE,
      metadata: { 'maputnik:renderer': 'mlgljs' },
      center: [8.54, 47.37],
      zoom: 11,
    });
    const copy = JSON.parse(JSON.stringify(served)) as Record<string, unknown>;
    network(() => ok(served));
    const { style } = await loadBasemap('dark');
    expect(style.layers).toEqual(copy['layers']);
    expect(style.metadata).toEqual(copy['metadata']);
    expect(style.center).toEqual(copy['center']);
    expect(style.zoom).toBe(11);
    expect(labelLayerId(style.layers)).toBe('highway_name_other');
  });
});

describe('absolute', () => {
  const STYLE = 'https://maps.example/styles/dark/style.json';

  it('completes an address against the style file, braces left as they are', () => {
    expect(absolute('tiles/{z}/{x}/{y}.pbf', STYLE)).toBe(
      'https://maps.example/styles/dark/tiles/{z}/{x}/{y}.pbf',
    );
    expect(absolute('/fonts/{fontstack}/{range}.pbf', STYLE)).toBe(
      'https://maps.example/fonts/{fontstack}/{range}.pbf',
    );
    expect(absolute('//cdn.example/{z}/{x}/{y}.pbf', STYLE)).toBe(
      'https://cdn.example/{z}/{x}/{y}.pbf',
    );
  });

  it('leaves complete addresses of any kind alone', () => {
    for (const value of [
      'https://tiles.example/planet.json',
      'http://tiles.example/{z}/{x}/{y}.png',
      'pmtiles://https://example.com/planet.pmtiles',
      'mapbox://mapbox.satellite',
      'data:application/json,{}',
    ]) {
      expect(absolute(value, STYLE)).toBe(value);
    }
  });

  it('hands back what it cannot complete instead of throwing', () => {
    // No page to go by (as in these tests) and a style address that is itself relative: there is
    // nothing to complete the address from, so it stays as written.
    expect(() => absolute('tiles/{z}/{x}/{y}.pbf', 'styles/dark.json')).not.toThrow();
    expect(absolute('tiles/{z}/{x}/{y}.pbf', 'styles/dark.json')).toBe('tiles/{z}/{x}/{y}.pbf');
    expect(absolute('/fonts/a.pbf', '')).toBe('/fonts/a.pbf');
    expect(absolute('', STYLE)).toBe('');
  });

  it('completes against the page when the style file sits next to the app', () => {
    vi.stubGlobal('document', { baseURI: 'https://runner.example/rilling/index.html' });
    expect(absolute('tiles/{z}/{x}/{y}.pbf', 'styles/dark.json')).toBe(
      'https://runner.example/rilling/styles/tiles/{z}/{x}/{y}.pbf',
    );
    expect(absolute('/fonts/a.pbf', 'styles/dark.json')).toBe('https://runner.example/fonts/a.pbf');
  });

  it('passes through things that are not text at all', () => {
    for (const junk of [undefined, null, 42, {}, ['a']]) {
      expect(() => absolute(junk as unknown as string, STYLE)).not.toThrow();
      expect(absolute(junk as unknown as string, STYLE)).toBe(junk);
    }
  });
});

describe('normalise', () => {
  const STYLE = 'https://maps.example/styles/dark/style.json';
  const valid = (patch: Record<string, unknown> = {}) => ({
    version: 8,
    sources: {},
    layers: [{ id: 'background', type: 'background' }],
    ...patch,
  });

  it.each([
    ['nothing', null],
    ['nothing at all', undefined],
    ['a text', 'Service Unavailable'],
    ['a number', 503],
    ['a list', [1, 2, 3]],
    ['an error message', { message: 'Too many requests' }],
    ['a style of another version', valid({ version: 7 })],
    ['a style without layers', valid({ layers: undefined })],
    ['a style whose layers are not a list', valid({ layers: {} })],
    ['a style without sources', valid({ sources: undefined })],
    ['a style whose sources are a list', valid({ sources: [] })],
    ['a style whose sources are a text', valid({ sources: 'none' })],
  ])('does not take %s for a style', (_what, raw) => {
    expect(() => normalise(raw, STYLE)).not.toThrow();
    expect(normalise(raw, STYLE)).toBeNull();
  });

  it('accepts a style with no sources, fonts or pictures at all', () => {
    const style = normalise(valid(), STYLE);
    expect(style).not.toBeNull();
    expect(style!.layers).toHaveLength(1);
    expect(style!.glyphs).toBeUndefined();
    expect(style!.sprite).toBeUndefined();
  });

  it.each([
    ['a font address that is a number', valid({ glyphs: 42 })],
    ['pictures that are neither an address nor a list', valid({ sprite: { url: 'x' } })],
    ['a picture entry that is nothing', valid({ sprite: [{ id: 'a', url: 'a' }, null] })],
    ['a picture entry that is loose text', valid({ sprite: ['loose'] })],
    ['a picture entry without an address', valid({ sprite: [{ id: 'nameless' }] })],
    ['a picture entry whose address is a number', valid({ sprite: [{ id: 'n', url: 7 }] })],
    ['a source that is nothing', valid({ sources: { a: null } })],
    ['a source that is text', valid({ sources: { a: 'not a source' } })],
    ['a source that is a list', valid({ sources: { a: [] } })],
    ['a source whose address is not text', valid({ sources: { a: { url: { href: 'x' } } } })],
    ['a source whose tiles are not a list', valid({ sources: { a: { tiles: 't/{z}.png' } } })],
    ['a source with a tile address that is a number', valid({ sources: { a: { tiles: [5] } } })],
  ])('turns down a style with %s, without throwing', (_what, raw) => {
    // The map would refuse such a style and stay empty; turned down here, the next server (or
    // the plain background) is used instead.
    expect(() => normalise(raw, STYLE)).not.toThrow();
    expect(normalise(raw, STYLE)).toBeNull();
  });

  it('completes every address and leaves everything else as it came', () => {
    const style = normalise(
      valid({
        glyphs: '/fonts/{fontstack}/{range}.pbf',
        sprite: [
          { id: 'basics', url: 'sprites/basics' },
          { id: 'elsewhere', url: 'https://sprites.example/x' },
        ],
        sources: {
          good: { type: 'vector', url: 'planet.json', tiles: ['t/{z}/{x}/{y}.pbf'] },
          noAddress: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
        },
        center: [8.54, 47.37],
      }),
      STYLE,
    );
    expect(style).not.toBeNull();
    expect(style!.glyphs).toBe('https://maps.example/fonts/{fontstack}/{range}.pbf');
    expect(style!.sprite).toEqual([
      { id: 'basics', url: 'https://maps.example/styles/dark/sprites/basics' },
      { id: 'elsewhere', url: 'https://sprites.example/x' },
    ]);
    expect(style!.sources['good']).toEqual({
      type: 'vector',
      url: 'https://maps.example/styles/dark/planet.json',
      tiles: ['https://maps.example/styles/dark/t/{z}/{x}/{y}.pbf'],
    });
    expect(style!.sources['noAddress']).toEqual({
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    });
    expect(style!.center).toEqual([8.54, 47.37]);
  });

  it('keeps a style usable when its own address cannot be made sense of', () => {
    const raw = valid({
      glyphs: 'fonts/{fontstack}/{range}.pbf',
      sources: { a: { type: 'vector', url: 'https://tiles.example/planet.json' } },
    });
    const style = normalise(raw, 'not an address');
    expect(style).not.toBeNull();
    expect(style!.glyphs).toBe('fonts/{fontstack}/{range}.pbf');
    expect((style!.sources['a'] as { url: string }).url).toBe('https://tiles.example/planet.json');
  });
});
