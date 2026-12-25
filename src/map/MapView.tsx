import { useEffect, useRef, useState } from 'react';
import { bboxOfPoints, unionBBox } from '../core/geo/measure';
import type { BBox, LngLat } from '../core/types';
import { closePanel, isCounted, selectRun } from '../data/actions';
import { isNative, isWideLayout } from '../data/platform';
import { getState, toast, useApp } from '../data/store';
import { onMapCommand } from './commands';
import { MapController } from './controller';
import { drawnLoops, loopsData, routesData, selectedData, territoryData, trackOf } from './geojson';
import { paddingChanged, paddingFor, type Padding, type Rect, type Size } from './layout';
import { runsAt } from './pick';

/**
 * Everything of the app that lies over the map: the headline card, the progress bar, whatever
 * sheet, card or banner is open, the dock, the map buttons and the key beside them.
 */
const OVER_THE_MAP = '.column > :not(.column-body), .column-body > *, .mapctl-group, .heat-key';

/**
 * Where an element sits on the page as laid out. Read from the layout rather than from what is
 * painted this instant, so a card caught sliding into place is measured where it will come to rest.
 */
function layoutRect(el: HTMLElement | null): Rect | null {
  // Nothing to keep clear of: hidden, or a note meant for screen readers only.
  if (!el || el.offsetWidth < 4 || el.offsetHeight < 4) return null;
  let left = el.offsetLeft;
  let top = el.offsetTop;
  for (
    let parent = el.offsetParent as HTMLElement | null;
    parent;
    parent = parent.offsetParent as HTMLElement | null
  ) {
    left += parent.offsetLeft + parent.clientLeft;
    top += parent.offsetTop + parent.clientTop;
  }
  return { left, top, right: left + el.offsetWidth, bottom: top + el.offsetHeight };
}

/**
 * Room to leave around `box` so that it lands on the part of the map that can really be seen.
 * Measured each time: how much the cards cover depends on the phone and on the text in them.
 */
function paddingAround(app: HTMLElement, box: BBox): Padding {
  const size = { width: app.clientWidth, height: app.clientHeight };
  const obstacles: Rect[] = [];
  for (const el of app.querySelectorAll<HTMLElement>(OVER_THE_MAP)) {
    const rect = layoutRect(el);
    if (rect) obstacles.push(rect);
  }
  // The cards keep clear of a phone's notch, rounded corners and home bar; so should what is
  // shown. Two fixtures in opposite corners say where that safe part of the screen ends: the dock
  // and the map buttons, which are there whatever is open. (The headline is not: it gives way to
  // a card on a low screen, and going by it the margin beside a notch then counted as free map.)
  const dock = layoutRect(app.querySelector<HTMLElement>('.dock'));
  const buttons = layoutRect(app.querySelector<HTMLElement>('.mapctl'));
  const bounds = {
    left: dock?.left ?? 0,
    top: buttons?.top ?? 0,
    right: buttons?.right ?? size.width,
    bottom: dock?.bottom ?? size.height,
  };
  return paddingFor(size, bounds, obstacles, box);
}

/**
 * What the map was last asked to show, and how: on a screen of which size, with what room left
 * around it (null when the map could not do it), and, for a run that was picked by tapping the map
 * and only slid into view, where the tap was.
 */
interface Shown {
  what: string;
  size: Size;
  padding: Padding | null;
  tap?: LngLat;
}

function sizeOf(app: HTMLElement): Size {
  return { width: app.clientWidth, height: app.clientHeight };
}

/** The box around some of the user's runs (all of them unless `only` says which). */
function runsBBox(only?: ReadonlySet<string>): BBox | null {
  let box: BBox | null = null;
  for (const a of getState().activities) {
    if (only && !only.has(a.id)) continue;
    // Runs across the antimeridian have a world-wide box; leave them out of "show everything".
    if (a.bbox[2] - a.bbox[0] <= 180) box = unionBBox(box, a.bbox);
  }
  return box;
}

/**
 * A build without the map (VITE_NO_MAP=1): everything else works, the map area stays empty.
 * For the iPhone build check, whose Simulator on a cloud Mac has no graphics card to draw with.
 */
const NO_MAP = import.meta.env.VITE_NO_MAP === '1';

export default function MapView() {
  const container = useRef<HTMLDivElement>(null);
  const controllerRef = useRef<MapController | null>(null);
  const [failed, setFailed] = useState(false);
  /** Whether this map has been pointed at the user's ground yet. */
  const opened = useRef(false);
  const lastFit = useRef<Shown | null>(null);
  /** A run just picked by tapping the map, and where the tap was. */
  const tapped = useRef<{ id: string; point: LngLat } | null>(null);
  /** What the loops last handed to the map were made from (see the "how often" view below). */
  const loopsSent = useRef<readonly unknown[] | null>(null);

  const ready = useApp((s) => s.ready);
  const activities = useApp((s) => s.activities);
  const loops = useApp((s) => s.loops);
  const territory = useApp((s) => s.territory);
  const settings = useApp((s) => s.settings);
  const selectedId = useApp((s) => s.selectedId);
  const focus = useApp((s) => s.focus);

  /** Show `box` on the free part of the map. `what` names it, so a later re-fit knows its own. */
  const fitTo = (what: string, box: BBox, durationMs: number): void => {
    const controller = controllerRef.current;
    const app = container.current?.closest<HTMLElement>('.app');
    if (!controller || !app) return;
    const padding = paddingAround(app, box);
    const done = controller.fit(box, padding, durationMs);
    lastFit.current = { what, size: sizeOf(app), padding: done ? padding : null };
  };

  // Create the map once.
  useEffect(() => {
    if (NO_MAP) return;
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
        else if (now.panel !== 'none' && !isWideLayout()) closePanel();
        return;
      }
      // Tapping the same place again steps through the runs that pass there.
      const at = now.selectedId ? ids.indexOf(now.selectedId) : -1;
      const id = ids[(at + 1) % ids.length]!;
      tapped.current = id === now.selectedId ? null : { id, point };
      selectRun(id, false);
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
          ? isNative()
            ? 'Rilling was not allowed to see where you are. Allow it in Settings → Privacy & Security → Location Services → Rilling. If it is allowed there already, close Rilling, open it again and allow the question that comes up.'
            : 'Location access is switched off for this site. Allow it in your browser settings to see where you are.'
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
      lastFit.current = null;
      loopsSent.current = null;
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

  // Handing thousands of routes to the map is the slowest thing the app does on the main thread,
  // so it happens only when something about them has really changed: the runs themselves, which of
  // them count, or the loop rules. Units, colour and the map's look change no coordinate. The
  // settings object is new after every change, hence these plain values to compare.
  const countedSports = settings.countedSports.join(',');
  const rules = `${settings.loopParams.gapM}:${settings.loopParams.finishSnapM}:${settings.loopParams.minAreaM2}`;
  const heat = settings.viewMode === 'heat';

  // Routes and loops can change many times a second during an import: let them settle.
  useEffect(() => {
    const timer = setTimeout(() => {
      controllerRef.current?.setData({
        routes: routesData(activities, (a) => isCounted(a, settings)),
      });
    }, 120);
    return () => clearTimeout(timer);
  }, [activities, countedSports]);

  // Each run's loops are only drawn in the "how often" view. They are handed over when that view
  // is first switched on, and from then on only while it is on and they have changed. Switching
  // it off leaves them with the map, hidden, so that switching it on again costs nothing.
  useEffect(() => {
    if (!heat) return;
    const from: readonly unknown[] = [activities, loops, countedSports, rules];
    const sent = loopsSent.current;
    if (sent && from.every((value, i) => value === sent[i])) return;
    const timer = setTimeout(() => {
      if (!controllerRef.current) return;
      controllerRef.current.setData({
        loops: loopsData(activities, loops, (a) => isCounted(a, settings), settings.loopParams),
      });
      loopsSent.current = from;
    }, 120);
    return () => clearTimeout(timer);
  }, [heat, activities, loops, countedSports, rules]);

  useEffect(() => {
    const activity = selectedId ? (activities.find((a) => a.id === selectedId) ?? null) : null;
    const shown = activity
      ? drawnLoops(
          activity,
          loops.get(activity.id),
          isCounted(activity, settings),
          settings.loopParams,
        )
      : undefined;
    controllerRef.current?.setData({ selected: selectedData(activity, shown) });
  }, [selectedId, activities, loops, countedSports, rules]);

  // Open on the territory (or, without any, on the runs).
  useEffect(() => {
    if (!ready || opened.current || !controllerRef.current) return;
    opened.current = true;
    const box = getState().territory.bbox ?? runsBBox();
    if (box) fitTo('territory', box, 0);
  }, [ready, failed]);

  useEffect(() => {
    if (!focus || !controllerRef.current) return;
    const s = getState();
    let box: BBox | null = null;
    let what: string = focus.target;
    if (focus.target === 'run') {
      const activity = s.activities.find((a) => a.id === focus.id);
      box = activity ? bboxOfPoints(trackOf(activity)) : null;
      what = `run:${focus.id}`;
    } else if (focus.target === 'runs') {
      box = runsBBox(new Set(focus.ids ?? []));
    } else if (focus.target === 'territory') {
      box = s.territory.bbox ?? runsBBox();
    } else {
      box = runsBBox();
    }
    // Being sent somewhere outranks an earlier tap that has not been acted on.
    tapped.current = null;
    if (box) fitTo(what, box, opened.current ? 800 : 0);
    opened.current = true;
  }, [focus]);

  // Keep the selected run clear of its own card. How tall the card is depends on its text, and
  // changes when the run is closed by hand, set aside or swapped for the next one; a phone turned
  // on its side changes everything. (Declared after the effect above, so it sees that fit.)
  useEffect(() => {
    const controller = controllerRef.current;
    const app = container.current?.closest<HTMLElement>('.app');
    if (!selectedId || !controller || !app) return;
    const what = `run:${selectedId}`;
    const runBox = (): BBox | null => {
      const activity = getState().activities.find((a) => a.id === selectedId);
      return activity ? bboxOfPoints(trackOf(activity)) : null;
    };
    // Picked by tapping the map: the user is looking at the run already, so the map moves only as
    // far as it takes to bring the run out from under its card. When that took a fresh fit, the
    // run is kept fitted from then on, like one picked from the list.
    const reveal = (box: BBox, point: LngLat): void => {
      const padding = paddingAround(app, box);
      const fitted = controller.reveal(box, point, padding);
      lastFit.current = { what, size: sizeOf(app), padding, ...(fitted ? {} : { tap: point }) };
    };

    const tap = tapped.current;
    tapped.current = null;
    if (tap && tap.id === selectedId) {
      const box = runBox();
      if (box) reveal(box, tap.point);
    }

    const again = (): void => {
      const shown = lastFit.current;
      // Only while the map still shows this run as it was put there: once the user has moved the
      // map, it is theirs.
      if (!shown || shown.what !== what || !controller.standsAsPlaced()) return;
      const box = runBox();
      if (!box) return;
      const padding = paddingAround(app, box);
      const size = sizeOf(app);
      // The paddings are measured from the edges of the screen, so on a screen of another size
      // the same numbers mean another place.
      const same =
        shown.padding !== null &&
        !paddingChanged(padding, shown.padding) &&
        size.width === shown.size.width &&
        size.height === shown.size.height;
      if (same) return;
      if (shown.tap) reveal(box, shown.tap);
      else fitTo(what, box, 300);
    };
    const card = app.querySelector<HTMLElement>('.runcard');
    const observer =
      card && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(again) : null;
    if (card) observer?.observe(card);
    // The map says when it has taken on a new size. (The window says so earlier, before the map
    // knows; a fit made then went by the old size.)
    controller.onResize = again;
    return () => {
      observer?.disconnect();
      controller.onResize = () => undefined;
    };
  }, [selectedId]);

  return (
    <>
      <div ref={container} className="map" aria-label="Map of your territory" role="application" />
      {failed && (
        <div className="map-failed">
          {isNative() ? (
            <p>
              <strong>The map cannot be drawn on this device</strong> (it needs WebGL&nbsp;2). Your
              runs and statistics still work.
            </p>
          ) : (
            <p>
              <strong>The map cannot be drawn in this browser</strong> (it needs WebGL&nbsp;2). Your
              runs and statistics still work; try a current version of Safari, Chrome or Firefox to
              see the map.
            </p>
          )}
        </div>
      )}
    </>
  );
}
