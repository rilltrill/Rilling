import { decodeTrack } from '../core/keys';
import { unwrapLongitudes } from '../core/geo/measure';
import type { Activity, ActivityLoops, LngLat, Territory } from '../core/types';
import type { Feature, FeatureCollection } from 'geojson';

export type { FeatureCollection };

/** GeoJSON builders for the map. Decoded tracks are cached per stored run (runs are immutable). */

export const EMPTY: FeatureCollection = { type: 'FeatureCollection', features: [] };

const tracks = new WeakMap<Activity, LngLat[][]>();

/** The run's route as drawn on the map (continuous across the antimeridian). */
export function trackOf(activity: Activity): LngLat[][] {
  let track = tracks.get(activity);
  if (!track) {
    track = unwrapLongitudes(decodeTrack(activity).filter((s) => s.length >= 2));
    tracks.set(activity, track);
  }
  return track;
}

const territoryCache = new WeakMap<Territory, FeatureCollection>();

export function territoryData(territory: Territory): FeatureCollection {
  let data = territoryCache.get(territory);
  if (!data) {
    data = territory.polygons.length
      ? {
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              properties: {},
              geometry: { type: 'MultiPolygon', coordinates: territory.polygons },
            },
          ],
        }
      : EMPTY;
    territoryCache.set(territory, data);
  }
  return data;
}

/** Every run's route. `c` is 1 for runs that count toward territory, 0 for the rest. */
export function routesData(
  activities: readonly Activity[],
  counted: (a: Activity) => boolean,
): FeatureCollection {
  const features: Feature[] = [];
  for (const a of activities) {
    const track = trackOf(a);
    if (!track.length) continue;
    features.push({
      type: 'Feature',
      properties: { id: a.id, c: counted(a) ? 1 : 0 },
      geometry: { type: 'MultiLineString', coordinates: track },
    });
  }
  return { type: 'FeatureCollection', features };
}

/** The loops of every counted run, one feature per run (for the "heat" view). */
export function loopsData(
  activities: readonly Activity[],
  loops: ReadonlyMap<string, ActivityLoops>,
  counted: (a: Activity) => boolean,
): FeatureCollection {
  const features: Feature[] = [];
  for (const a of activities) {
    if (!counted(a)) continue;
    const l = loops.get(a.id);
    if (!l || !l.polygons.length) continue;
    features.push({
      type: 'Feature',
      properties: { id: a.id },
      geometry: { type: 'MultiPolygon', coordinates: l.polygons },
    });
  }
  return { type: 'FeatureCollection', features };
}

/** Everything drawn for the selected run: route, loops, closing line, start and finish. */
export function selectedData(
  activity: Activity | null,
  loops: ActivityLoops | undefined,
): FeatureCollection {
  if (!activity) return EMPTY;
  const track = trackOf(activity);
  if (!track.length) return EMPTY;
  const features: Feature[] = [
    {
      type: 'Feature',
      properties: { kind: 'route' },
      geometry: { type: 'MultiLineString', coordinates: track },
    },
  ];
  if (loops?.polygons.length) {
    features.push({
      type: 'Feature',
      properties: { kind: 'loops' },
      geometry: { type: 'MultiPolygon', coordinates: loops.polygons },
    });
  }
  if (loops?.bridge) {
    features.push({
      type: 'Feature',
      properties: { kind: 'bridge' },
      geometry: { type: 'LineString', coordinates: loops.bridge },
    });
  }
  const first = track[0]![0]!;
  const lastSegment = track[track.length - 1]!;
  const last = lastSegment[lastSegment.length - 1]!;
  features.push(
    {
      type: 'Feature',
      properties: { kind: 'finish' },
      geometry: { type: 'Point', coordinates: last },
    },
    {
      type: 'Feature',
      properties: { kind: 'start' },
      geometry: { type: 'Point', coordinates: first },
    },
  );
  return { type: 'FeatureCollection', features };
}
