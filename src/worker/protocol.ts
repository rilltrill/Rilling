import type {
  Activity,
  ActivityLite,
  ActivityLoops,
  LoopParams,
  MultiPolygon,
  ParsedActivity,
  SourceKind,
  Sport,
  Territory,
} from '../core/types';
import type { ImportFile, ImportNote, ImportSkip } from '../core/parse/types';
import type { TerritoryInput } from '../core/geo/territory';

/** What the worker needs to know about a stored activity to merge new arrivals correctly. */
export type ExistingActivity = ActivityLite & {
  /** Present when the stored record came through the Strava API. */
  cachedAt?: number;
  /** Cache key of the loops stored for it, if any. */
  loopKey?: string;
  /** The user's own decisions about the run, carried over when a newer copy replaces it. */
  excluded?: boolean;
  forceClose?: boolean;
  /** Set when the user corrected the sport by hand. */
  userSport?: Sport;
  /**
   * Not a stored run but the memory of one the user deleted. A copy of it that arrives is left
   * out, whatever its detail and whichever cleaner made it: nothing replaces a deletion.
   */
  removed?: true;
  /**
   * Fetched by a source that reads by itself, at a time when the page could not know which runs
   * had been deleted (see `ImportSummary.met`).
   */
  unasked?: true;
};

/** A territory input plus the cache key of its loops, so the worker can tell what changed. */
export type KeyedTerritoryInput = TerritoryInput & { key: string };

/**
 * An input as it is sent to the worker. The loops may be left out when the worker was sent them
 * before for the same run and loop key: it remembers them for as long as they are part of the
 * territory, which saves copying every loop of every run across with each build.
 */
export type TerritoryInputRef = Omit<KeyedTerritoryInput, 'polygons'> & {
  polygons?: MultiPolygon;
};

/** What identifies one input of a territory build: the run and the exact loops used for it. */
export function inputSignature(input: { activityId: string; key: string }): string {
  return `${input.activityId}|${input.key}`;
}

/** The error a build ends with when loops were left out that the worker does not have. */
export const MISSING_INPUT = 'missing-input';

/**
 * A territory built earlier together with the inputs it was built from, in order. When a build
 * simply adds newer runs to it, the worker carries on from here instead of replaying history.
 */
export interface TerritoryBase {
  territory: Territory;
  order: string[];
}

/** Requests the page sends to the engine worker. Every request gets exactly one 'done' or 'error'. */
export type WorkerRequest =
  | {
      kind: 'importFiles';
      files: ImportFile[];
      existing: ExistingActivity[];
      params: LoopParams;
    }
  | {
      kind: 'ingest';
      items: ParsedActivity[];
      source: SourceKind;
      existing: ExistingActivity[];
      params: LoopParams;
      /**
       * Set when the items came through the Strava API (see Activity.cachedAt). Such records are
       * refreshed in place on every sync rather than treated as duplicates.
       */
      cachedAt?: number;
    }
  | { kind: 'demo'; existing: ExistingActivity[]; params: LoopParams }
  | { kind: 'computeLoops'; activities: Activity[]; params: LoopParams }
  | {
      kind: 'buildTerritory';
      inputs: TerritoryInputRef[];
      /** Gaps narrower than this between loops are sealed, metres (the "near misses" setting). */
      gapM: number;
      /** Sent when the worker may not remember the last build (it has just been started). */
      base?: TerritoryBase;
    };

export interface IngestedActivity {
  activity: Activity;
  /** Undefined means "the stored loops are still valid, keep them". */
  loops?: ActivityLoops;
  /** Set when this activity supersedes a stored one (a better copy of the same run). */
  replaces?: string;
}

/** How many skipped files an import report lists by name. */
export const MAX_SKIPS_KEPT = 100;
/** How many notes an import report keeps. Each is about a whole file or archive, so few arise. */
export const MAX_NOTES_KEPT = 20;

/** Adds notes to those a report holds already: none twice, and no more than it keeps. */
export function withNotes(
  held: readonly ImportNote[] | undefined,
  more: readonly ImportNote[] | undefined,
): ImportNote[] | undefined {
  if (!more?.length) return held ? [...held] : undefined;
  const notes = held ? [...held] : [];
  for (const note of more) {
    if (notes.length >= MAX_NOTES_KEPT) break;
    if (!notes.some((n) => n.name === note.name && n.text === note.text)) notes.push(note);
  }
  return notes;
}

export interface ImportSummary {
  added: number;
  /** Stored runs superseded by a better copy, or refreshed from the source. */
  replaced: number;
  duplicates: number;
  /** Left out because the user deleted the run earlier (counted apart from `duplicates`). */
  deleted?: number;
  /**
   * Files or archive members that could not be used, with the reason: the first MAX_SKIPS_KEPT of
   * them. A damaged table can name a million files that are not there; nobody reads that list,
   * and it would be copied between worker and page whole.
   */
  skipped: ImportSkip[];
  /** How many could not be used in all, including those `skipped` no longer lists. */
  skippedCount: number;
  /**
   * What the report has to say besides: a limit that cut the import short, a folder left out on
   * purpose. Not files that were skipped, so not counted with them, and not cut off with them.
   */
  notes?: ImportNote[];
  /** Activities that had no usable GPS route (treadmill runs and the like). */
  withoutRoute: number;
  cancelled: boolean;
  /**
   * The `unasked` runs of which a copy arrived and was left out as a duplicate. When the copy was
   * a file the user imported, the run is now here because the user wants it. Not part of the
   * report: it is for the page's own bookkeeping.
   */
  met?: string[];
}

export type WorkerResult =
  | { kind: 'import'; summary: ImportSummary }
  | { kind: 'loops' }
  | { kind: 'territory'; territory: Territory };

/** Messages the worker sends back. `id` matches the request. */
export type WorkerEvent =
  | { id: number; type: 'progress'; label: string; done: number; total: number }
  | { id: number; type: 'activities'; items: IngestedActivity[] }
  | { id: number; type: 'loops'; items: ActivityLoops[] }
  | { id: number; type: 'done'; result: WorkerResult }
  | { id: number; type: 'error'; message: string };

export type WorkerMessage =
  { id: number; type: 'request'; request: WorkerRequest } | { id: number; type: 'cancel' };
