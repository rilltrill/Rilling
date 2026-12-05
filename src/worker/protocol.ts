import type {
  Activity,
  ActivityLite,
  ActivityLoops,
  LoopParams,
  ParsedActivity,
  SourceKind,
  Sport,
  Territory,
} from '../core/types';
import type { ImportFile, ImportSkip } from '../core/parse/types';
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
};

/** A territory input plus the cache key of its loops, so the worker can tell what changed. */
export type KeyedTerritoryInput = TerritoryInput & { key: string };

/** What identifies one input of a territory build: the run and the exact loops used for it. */
export function inputSignature(input: KeyedTerritoryInput): string {
  return `${input.activityId}|${input.key}`;
}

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
      inputs: KeyedTerritoryInput[];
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

export interface ImportSummary {
  added: number;
  /** Stored runs superseded by a better copy, or refreshed from the source. */
  replaced: number;
  duplicates: number;
  /** Files or archive members that could not be used, with the reason. */
  skipped: ImportSkip[];
  /** Activities that had no usable GPS route (treadmill runs and the like). */
  withoutRoute: number;
  cancelled: boolean;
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
