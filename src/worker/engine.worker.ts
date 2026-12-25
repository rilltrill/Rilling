/// <reference lib="webworker" />
import { demoActivities } from '../core/demo/demo';
import { computeLoops, ingestActivity, loopCacheKey, mergeDecision, toLite } from '../core/engine';
import { importFiles } from '../core/parse/import';
import type { ImportSink } from '../core/parse/types';
import type { LoopParams, ParsedActivity, SourceKind } from '../core/types';
import type {
  ExistingActivity,
  ImportSummary,
  IngestedActivity,
  WorkerEvent,
  WorkerMessage,
  WorkerRequest,
  WorkerResult,
} from './protocol';
import { MAX_SKIPS_KEPT, withNotes } from './protocol';
import { TerritorySession } from './territorySession';

/**
 * The engine worker: everything slow (parsing files, finding loops, merging territory) happens
 * here so the map never stutters.
 */
const ctx = self as unknown as DedicatedWorkerGlobalScope;
const cancelled = new Set<number>();
/** Kept between requests: see TerritorySession for what that saves. */
const territory = new TerritorySession();

function post(event: WorkerEvent): void {
  ctx.postMessage(event);
}

/** Let queued messages (such as a cancel) be delivered. */
function breathe(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

ctx.onmessage = (e: MessageEvent<WorkerMessage>) => {
  const msg = e.data;
  if (msg.type === 'cancel') {
    cancelled.add(msg.id);
    return;
  }
  handle(msg.id, msg.request)
    .then((result) => post({ id: msg.id, type: 'done', result }))
    .catch((err: unknown) =>
      post({
        id: msg.id,
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
      }),
    )
    .finally(() => cancelled.delete(msg.id));
};

async function handle(id: number, request: WorkerRequest): Promise<WorkerResult> {
  switch (request.kind) {
    case 'importFiles': {
      const ingestor = new Ingestor(id, request.existing, request.params);
      const sink: ImportSink = {
        activity: (parsed, source) => ingestor.take(parsed, source),
        skip: (skip) => {
          const { summary } = ingestor;
          summary.skippedCount++;
          if (summary.skipped.length < MAX_SKIPS_KEPT) summary.skipped.push(skip);
        },
        note: (note) => {
          const notes = withNotes(ingestor.summary.notes, [note]);
          if (notes) ingestor.summary.notes = notes;
        },
        progress: (p) => post({ id, type: 'progress', ...p }),
        cancelled: () => cancelled.has(id),
      };
      await importFiles(request.files, sink);
      return { kind: 'import', summary: ingestor.finish() };
    }
    case 'ingest': {
      const ingestor = new Ingestor(id, request.existing, request.params, request.cachedAt);
      await ingestor.takeAll(request.items, request.source, 'Finding loops');
      return { kind: 'import', summary: ingestor.finish() };
    }
    case 'demo': {
      const ingestor = new Ingestor(id, request.existing, request.params);
      await ingestor.takeAll(demoActivities(Date.now()), 'demo', 'Loading demo runs');
      return { kind: 'import', summary: ingestor.finish() };
    }
    case 'computeLoops': {
      const total = request.activities.length;
      let batch = [];
      let lastFlush = performance.now();
      for (let i = 0; i < total; i++) {
        if (cancelled.has(id)) break;
        batch.push(computeLoops(request.activities[i]!, request.params));
        const now = performance.now();
        if (batch.length >= 25 || now - lastFlush > 200 || i === total - 1) {
          post({ id, type: 'loops', items: batch });
          post({ id, type: 'progress', label: 'Finding loops', done: i + 1, total });
          batch = [];
          lastFlush = now;
          await breathe();
        }
      }
      if (batch.length) post({ id, type: 'loops', items: batch });
      return { kind: 'loops' };
    }
    case 'buildTerritory':
      return {
        kind: 'territory',
        territory: await territory.build(request.inputs, request.gapM, request.base, {
          progress: (done, total) =>
            post({ id, type: 'progress', label: 'Merging territory', done, total }),
          pause: breathe,
          cancelled: () => cancelled.has(id),
        }),
      };
  }
}

/** How long the worker goes on at most before it lets waiting messages in. */
const BREATHE_EVERY_MS = 100;

/** Shared by every way activities arrive: clean, de-duplicate, find loops, send back in batches. */
class Ingestor {
  readonly summary: ImportSummary = {
    added: 0,
    replaced: 0,
    duplicates: 0,
    skipped: [],
    skippedCount: 0,
    withoutRoute: 0,
    cancelled: false,
  };
  private readonly known: ExistingActivity[];
  private batch: IngestedActivity[] = [];
  private lastFlush = performance.now();
  private lastBreath = performance.now();

  constructor(
    private readonly id: number,
    existing: ExistingActivity[],
    private readonly params: LoopParams,
    private readonly cachedAt?: number,
  ) {
    this.known = existing.slice();
  }

  async takeAll(items: ParsedActivity[], source: SourceKind, label: string): Promise<void> {
    for (let i = 0; i < items.length; i++) {
      if (cancelled.has(this.id)) break;
      await this.take(items[i]!, source);
      if (i % 10 === 9 || i === items.length - 1) {
        post({ id: this.id, type: 'progress', label, done: i + 1, total: items.length });
      }
    }
  }

  async take(parsed: ParsedActivity, source: SourceKind): Promise<void> {
    // On the clock, not per stored run: a table of ten thousand treadmill sessions, or an export
    // imported for the second time, stores nothing for minutes on end, and a request to stop has
    // to get through all the same.
    if (performance.now() - this.lastBreath > BREATHE_EVERY_MS) {
      await breathe();
      this.lastBreath = performance.now();
    }
    const activity = ingestActivity(parsed, source, Date.now());
    if (!activity) {
      this.summary.withoutRoute++;
      return;
    }
    const lite = toLite(activity);
    const sameId = this.known.find((k) => k.id === activity.id);
    let replaced: ExistingActivity | undefined;
    let refreshed = false;

    if (this.cachedAt !== undefined && sameId?.cachedAt !== undefined) {
      // A Strava API record we already hold: refresh it in place (name, route and cache stamp).
      activity.importedAt = sameId.importedAt;
      replaced = sameId;
      refreshed = true;
    } else {
      const decision = mergeDecision(lite, this.known);
      const match =
        decision.action === 'add'
          ? undefined
          : this.known.find((k) => k.id === decision.existingId);
      if (match?.removed) {
        this.summary.deleted = (this.summary.deleted ?? 0) + 1;
        return;
      }
      if (decision.action === 'skip') {
        this.summary.duplicates++;
        if (match?.unasked && !this.summary.met?.includes(match.id)) {
          (this.summary.met ??= []).push(match.id);
        }
        return;
      }
      if (decision.action === 'replace') {
        replaced = this.known.find((k) => k.id === decision.existingId);
      }
    }
    if (this.cachedAt !== undefined) activity.cachedAt = this.cachedAt;
    if (replaced) {
      // What the user decided about the run outlives the copy it was decided on. Its name and
      // its link back do not, on purpose: where the copy that gives way came from Strava's API
      // they are Strava's data, which may be kept for a week, and the copy that takes its place
      // (a file, a workout from Apple Health) stays for good.
      if (replaced.excluded) activity.excluded = true;
      if (replaced.forceClose) activity.forceClose = true;
      if (replaced.userSport) {
        activity.sport = replaced.userSport;
        activity.sportGuessed = false;
        activity.sportEdited = true;
      }
    }
    const keepLoops =
      refreshed &&
      replaced?.loopKey !== undefined &&
      replaced.loopKey === loopCacheKey(activity, this.params);

    const item: IngestedActivity = { activity };
    if (!keepLoops) item.loops = computeLoops(activity, this.params);
    if (replaced) {
      item.replaces = replaced.id;
      const at = this.known.indexOf(replaced);
      if (at >= 0) this.known.splice(at, 1);
      // A silent refresh of an unchanged Strava record is not worth reporting.
      if (!keepLoops) this.summary.replaced++;
    } else {
      this.summary.added++;
    }
    const entry: ExistingActivity = { ...lite, importedAt: activity.importedAt };
    if (activity.cachedAt !== undefined) entry.cachedAt = activity.cachedAt;
    const loopKey = item.loops ? item.loops.key : replaced?.loopKey;
    if (loopKey !== undefined) entry.loopKey = loopKey;
    if (activity.excluded) entry.excluded = true;
    if (activity.forceClose) entry.forceClose = true;
    if (activity.sportEdited) entry.userSport = activity.sport;
    this.known.push(entry);

    this.batch.push(item);
    const now = performance.now();
    if (this.batch.length >= 20 || now - this.lastFlush > 250) {
      this.flush();
      // Yield so a cancel request can get through between activities.
      await breathe();
      this.lastBreath = performance.now();
    }
  }

  private flush(): void {
    if (this.batch.length) post({ id: this.id, type: 'activities', items: this.batch });
    this.batch = [];
    this.lastFlush = performance.now();
  }

  finish(): ImportSummary {
    this.flush();
    this.summary.cancelled = cancelled.has(this.id);
    return this.summary;
  }
}
