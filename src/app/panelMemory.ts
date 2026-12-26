import { useSyncExternalStore } from 'react';
import { getState, subscribe, type Panel } from '../data/store';
import type { RunsFilter } from './runsList';

/**
 * How a section looked when a run's card was opened over it, so that closing the card brings the
 * list (or the statistics) back as it was left: same filter, opened as far, scrolled as far.
 *
 * This lasts only while the section stays open underneath. Once it is closed or swapped for
 * another it is forgotten: opened afresh, the list starts at the top with the newest runs, which
 * is what someone coming back to look at this week's run wants.
 */

/** How many runs the list shows before "Show older runs". */
export const RUNS_PAGE = 150;

export interface RunsView {
  filter: RunsFilter;
  /** How many rows are shown. */
  limit: number;
}

const FRESH: RunsView = { filter: 'all', limit: RUNS_PAGE };

let runsView = FRESH;
const scrolls = new Map<Panel, number>();
const listeners = new Set<() => void>();
let lastRun: string | null = null;
/** True when the latest thing to happen to the card was closing it over a section still open. */
let cardJustClosed = false;

function emit(): void {
  for (const listener of listeners) listener();
}

let seenPanel = getState().panel;
let seenSelected = getState().selectedId;
subscribe(() => {
  const s = getState();
  if (s.selectedId !== seenSelected) {
    cardJustClosed = s.selectedId === null && s.panel === seenPanel;
    if (s.selectedId) lastRun = s.selectedId;
    seenSelected = s.selectedId;
  }
  if (s.panel === seenPanel) return;
  cardJustClosed = false;
  scrolls.delete(seenPanel);
  const leftRuns = seenPanel === 'runs';
  seenPanel = s.panel;
  if (leftRuns && runsView !== FRESH) {
    runsView = FRESH;
    emit();
  }
});

export function getRunsView(): RunsView {
  return runsView;
}

export function setRunsView(patch: Partial<RunsView>): void {
  runsView = { ...runsView, ...patch };
  emit();
}

export function useRunsView(): RunsView {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, getRunsView);
}

/** How far down a section was scrolled when it was last on screen; 0 when opened afresh. */
export function rememberedScroll(panel: Panel): number {
  return scrolls.get(panel) ?? 0;
}

export function rememberScroll(panel: Panel, top: number): void {
  scrolls.set(panel, top);
}

/**
 * The run whose card has just been closed over a section that stayed open, so that the list can
 * put the keyboard back on that run's row. Null when the section was opened in any other way.
 */
export function runJustClosed(): string | null {
  return cardJustClosed ? lastRun : null;
}
