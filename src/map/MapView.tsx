import { useEffect, useRef, useState } from 'react';
import { bboxOfPoints, unionBBox } from '../core/geo/measure';
import type { BBox } from '../core/types';
import { isCounted, selectRun } from '../data/actions';
import { isWideLayout } from '../data/platform';
import { getState, setState, toast, useApp } from '../data/store';
import { onMapCommand } from './commands';
import { MapController, type Padding } from './controller';
import { loopsData, routesData, selectedData, territoryData, trackOf } from './geojson';
import { runsAt } from './pick';

/** Room to leave around whatever the map is asked to show, so the app's own cards do not cover it. */
function padding(): Padding {
  const s = getState();
  if (isWideLayout()) {
    // A phone held sideways has no room above or below the cards: stay beside them.
    if (window.innerHeight < 560) return { top: 30, bottom: 30, left: 470, right: 90 };
    const sideOpen = s.panel !== 'none' || s.selectedId !== null;
    return { top: 150, bottom: 60, left: sideOpen ? 470 : 60, right: 90 };
  }
  return { top: 150, bottom: s.selectedId ? 330 : 120, left: 28, right: 28 };
}

function everythingBBox(): BBox | null {
  let box: BBox | null = null;
  for (const a of getState().activities) {
    // Runs across the antimeridian have a world-wide box; leave them out of "show everything".
    if (a.bbox[2] - a.bbox[0] <= 180) box = unionBBox(box, a.bbox);
  }
  return box;
}

export default function MapView() {
  const container = useRef<HTMLDivElement>(null);
  const controllerRef = useRef<MapController | null>(null);
  const [failed, setFailed] = useState(false);
  /** Whether this map has been pointed at the user's ground yet. */
  const opened = useRef(false);

  const ready = useApp((s) => s.ready);
  const activities = useApp((s) => s.activities);
  const loops = useApp((s) => s.loops);
  const territory = useApp((s) => s.territory);
  const settings = useApp((s) => s.settings);
  const selectedId = useApp((s) => s.selectedId);
  const focus = useApp((s) => s.focus);

  // Create the map once.
  useEffect(() => {
    const s = getState().settings;
    let controller: MapController;
    try {
      controller = new MapController(container.current!, {
        theme: s.mapTheme,
        color: s.color,
        showRoutes: s.showRoutes,
        viewMode: s.viewMode,
      });
    } catch (err) {
      console.error('Map could not start', err);
      setFailed(true);
      return;
    }
    controllerRef.current = controller;
    controller.onTap = (point, toleranceM) => {
      const now = getState();
      const ids = runsAt(point, toleranceM, now.activities, now.loops);
      if (!ids.length) {
        if (now.selectedId) selectRun(null);
        else if (now.panel !== 'none' && !isWideLayout()) setState({ panel: 'none' });
        return;
      }
      // Tapping the same place again steps through the runs that pass there.
      const at = now.selectedId ? ids.indexOf(now.selectedId) : -1;
      selectRun(ids[(at + 1) % ids.length]!, false);
    };
    controller.onBasemap = (online) => {
      if (
        !online &&
        navigator.onLine !== false &&
        !new URLSearchParams(location.search).has('map')
      ) {
        toast(
          'The background map could not be loaded, so your territory is shown on a plain background.',
          'info',
          9000,
        );
      }
    };
    controller.onLocateError = (reason) =>
      toast(
        reason === 'denied'
          ? 'Location access is switched off for this site. Allow it in your browser settings to see where you are.'
          : 'Could not find your position.',
        'error',
      );
    const stop = onMapCommand((command) => {
      if (command.type === 'zoom') controller.zoomBy(command.delta);
      else controller.locate();
    });
    return () => {
      stop();
      controllerRef.current = null;
      // A new map (React remounts effects in development) starts from the default view again.
      opened.current = false;
      controller.destroy();
    };
  }, []);

  useEffect(() => {
    controllerRef.current?.setAppearance({
      theme: settings.mapTheme,
      color: settings.color,
      showRoutes: settings.showRoutes,
      viewMode: settings.viewMode,
    });
  }, [settings.mapTheme, settings.color, settings.showRoutes, settings.viewMode]);

  useEffect(() => {
    controllerRef.current?.setData({ territory: territoryData(territory) });
  }, [territory]);

  // Routes and loops can change many times a second during an import: let them settle.
  useEffect(() => {
    const timer = setTimeout(() => {
      const counted = (a: (typeof activities)[number]) => isCounted(a, settings);
      controllerRef.current?.setData({
        routes: routesData(activities, counted),
        loops: loopsData(activities, loops, counted),
      });
    }, 120);
    return () => clearTimeout(timer);
  }, [activities, loops, settings]);

  useEffect(() => {
    const activity = selectedId ? (activities.find((a) => a.id === selectedId) ?? null) : null;
    controllerRef.current?.setData({
      selected: selectedData(activity, activity ? loops.get(activity.id) : undefined),
    });
  }, [selectedId, activities, loops]);

  // Open on the territory (or, without any, on the runs).
  useEffect(() => {
    if (!ready || opened.current || !controllerRef.current) return;
    opened.current = true;
    const box = getState().territory.bbox ?? everythingBBox();
    if (box) controllerRef.current.fit(box, padding(), false);
  }, [ready, failed]);

  useEffect(() => {
    const controller = controllerRef.current;
    if (!focus || !controller) return;
    const s = getState();
    let box: BBox | null = null;
    if (focus.target === 'run') {
      const activity = s.activities.find((a) => a.id === focus.id);
      box = activity ? bboxOfPoints(trackOf(activity)) : null;
    } else if (focus.target === 'territory') {
      box = s.territory.bbox ?? everythingBBox();
    } else {
      box = everythingBBox();
    }
    if (box) controller.fit(box, padding(), opened.current);
    opened.current = true;
  }, [focus]);

  return (
    <>
      <div ref={container} className="map" aria-label="Map of your territory" role="application" />
      {failed && (
        <div className="map-failed">
          <p>
            <strong>The map cannot be drawn in this browser</strong> (it needs WebGL&nbsp;2). Your
            runs and statistics still work; try a current version of Safari, Chrome or Firefox to
            see the map.
          </p>
        </div>
      )}
    </>
  );
}
