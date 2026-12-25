import { useSyncExternalStore } from 'react';
import type { Activity, ActivityContribution, ActivityLoops, Territory } from '../core/types';
import { EMPTY_TERRITORY } from '../core/types';
import type { ImportSummary } from '../worker/protocol';
import { loadSettings, type Settings } from './settings';

export type Panel = 'none' | 'runs' | 'stats' | 'add' | 'settings';

export interface Toast {
  id: number;
  kind: 'info' | 'success' | 'error';
  text: string;
}

export interface JobState {
  label: string;
  done: number;
  /** 0 = unknown, show an indeterminate bar. */
  total: number;
  cancellable: boolean;
}

/** Shown as a banner after an import or sync added ground. */
export interface Gain {
  areaM2: number;
  /** How many of the runs that just came in added ground. */
  runs: number;
  /**
   * How many new runs came in altogether, with or without loops. The same as `runs` when one
   * of the runs that added ground is not new but a better copy of a run that was here.
   */
  imported: number;
  /** The runs that added ground, so the banner can show them on the map. */
  ids: string[];
}

/** Asks the map to move. `seq` changes on every request so the same target can be asked for twice. */
export interface Focus {
  target: 'territory' | 'everything' | 'run' | 'runs';
  id?: string;
  /** For 'runs': the runs to show together. */
  ids?: readonly string[];
  seq: number;
}

/** What the last import did, kept so the user can read why files were skipped. */
export interface ImportReport {
  title: string;
  at: number;
  summary: ImportSummary;
}

export interface StravaStatus {
  /** Client ID and secret have been entered. */
  configured: boolean;
  connected: boolean;
  athleteName: string | null;
  lastSyncAt: number | null;
  syncing: boolean;
  /** A message for the user when the last connect/sync failed. */
  error: string | null;
  /** What kind of failure that was (the Strava plugin's own names), so the card can offer the remedy. */
  errorKind: string | null;
  /**
   * A sign-in was started here and has not come back yet. On an installed iPhone app Strava's page
   * can end up in Safari, and the code it shows has to be pasted in by hand.
   */
  awaitingCode: boolean;
  /**
   * Set when Strava sent the browser back to a window that did not start the sign-in (typically
   * Safari, when the app is installed on the home screen): the code to paste into the app.
   */
  strandedCode: string | null;
}

/** Apple Health, read directly by the iPhone app (src/sources/health). */
export interface HealthStatus {
  /** True only in the iPhone app, on a device that has Apple Health. */
  available: boolean;
  connected: boolean;
  checking: boolean;
  lastCheckAt: number | null;
  /** How many workouts Health has shown Rilling so far, of every kind. */
  seen: number;
  /** How many of them came with a GPS route. */
  withRoute: number;
  /** How many were outdoor runs, walks, hikes or rides: the ones that should have a route. */
  outdoor: number;
  /** Runs, walks, hikes and rides whose route has not reached Health yet; asked for again. */
  waiting: number;
  /** The same, whose route Health could not hand over at the last read. */
  unreadable: number;
  /** A message for the user when the last read failed. */
  error: string | null;
}

export interface AppState {
  /** False until stored data has been read. */
  ready: boolean;
  /** Set when the browser refused us storage; the app then runs without saving. */
  storageError: string | null;
  /** Newest first. */
  activities: Activity[];
  loops: ReadonlyMap<string, ActivityLoops>;
  territory: Territory;
  contributions: ReadonlyMap<string, ActivityContribution>;
  settings: Settings;
  job: JobState | null;
  selectedId: string | null;
  panel: Panel;
  toasts: Toast[];
  gain: Gain | null;
  focus: Focus | null;
  importReport: ImportReport | null;
  /** Whether the browser promised not to evict our data; null until asked. */
  persistent: boolean | null;
  /**
   * 'ready': a new version of the app has been downloaded and waits for the user's go-ahead.
   * 'reload': it has taken over (from another window) and this page must be reloaded to match.
   */
  update: 'none' | 'ready' | 'reload';
  strava: StravaStatus;
  health: HealthStatus;
}

let state: AppState = {
  ready: false,
  storageError: null,
  activities: [],
  loops: new Map(),
  territory: EMPTY_TERRITORY,
  contributions: new Map(),
  settings: loadSettings(),
  job: null,
  selectedId: null,
  panel: 'none',
  toasts: [],
  gain: null,
  focus: null,
  importReport: null,
  persistent: null,
  update: 'none',
  strava: {
    configured: false,
    connected: false,
    athleteName: null,
    lastSyncAt: null,
    syncing: false,
    error: null,
    errorKind: null,
    awaitingCode: false,
    strandedCode: null,
  },
  health: {
    available: false,
    connected: false,
    checking: false,
    lastCheckAt: null,
    seen: 0,
    withRoute: 0,
    outdoor: 0,
    waiting: 0,
    unreadable: 0,
    error: null,
  },
};

const listeners = new Set<() => void>();

export function getState(): AppState {
  return state;
}

export function setState(patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)): void {
  const next = typeof patch === 'function' ? patch(state) : patch;
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Read a slice of app state in a component. The selector must return something referentially
 * stable for unchanged state (a field, not a freshly built object).
 */
export function useApp<T>(selector: (s: AppState) => T): T {
  return useSyncExternalStore(subscribe, () => selector(state));
}

let toastId = 1;

export function toast(
  text: string,
  kind: Toast['kind'] = 'info',
  ms = kind === 'error' ? 9000 : 5000,
): void {
  const id = toastId++;
  setState((s) => ({ toasts: [...s.toasts.slice(-2), { id, kind, text }] }));
  setTimeout(() => dismissToast(id), ms);
}

export function dismissToast(id: number): void {
  setState((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
}
