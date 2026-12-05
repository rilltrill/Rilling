/// <reference lib="webworker" />
import { demoActivities } from '../core/demo/demo';
import { computeLoops, ingestActivity, loopCacheKey, mergeDecision, toLite } from '../core/engine';
import { TerritoryBuilder, compareInputs } from '../core/geo/territory';
import { importFiles } from '../core/parse/import';
import type { ImportSink } from '../core/parse/types';
import type { LoopParams, ParsedActivity, SourceKind } from '../core/types';
import type {
  ExistingActivity,
  ImportSummary,
  IngestedActivity,
  KeyedTerritoryInput,
  TerritoryBase,
  WorkerEvent,
  WorkerMessage,
  WorkerRequest,
  WorkerResult,
} from './protocol';
import { inputSignature } from './protocol';

/**
 * The engine worker: everything slow (parsing files, finding loops, merging territory) happens
 * here so the map never stutters.
 */
const ctx = self as unknown as DedicatedWorkerGlobalScope;
const cancelled = new Set<number>();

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
          ingestor.summary.skipped.push(skip);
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
        territory: await buildTerritory(id, request.inputs, request.gapM, request.base),
      };
  }
}

/** Shared by every way activities arrive: clean, de-duplicate, find loops, send back in batches. */
class Ingestor {
  readonly summary: ImportSummary = {
    added: 0,
    replaced: 0,
    duplicates: 0,
    skipped: [],
    withoutRoute: 0,
    cancelled: false,
  };
  private readonly known: ExistingActivity[];
  private batch: IngestedActivity[] = [];
  private lastFlush = performance.now();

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
      if (decision.action === 'skip') {
        this.summary.duplicates++;
        return;
      }
      if (decision.action === 'replace') {
        replaced = this.known.find((k) => k.id === decision.existingId);
      }
    }
    if (this.cachedAt !== undefined) activity.cachedAt = this.cachedAt;
    if (replaced) {
      // What the user decided about the run outlives the copy it was decided on.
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

/**
 * The territory builder is kept between requests. When the new input list simply extends the last
 * one (the usual case: a new run was synced) only the new runs are merged in. A freshly started
 * worker can pick up in the same way from the territory the page has stored (`base`).
 */
let cache: { order: string[]; gapM: number; builder: TerritoryBuilder } | null = null;

function extendsOrder(earlier: readonly string[], order: readonly string[]): boolean {
  return earlier.length <= order.length && earlier.every((sig, i) => sig === order[i]);
}

async function buildTerritory(
  id: number,
  inputs: KeyedTerritoryInput[],
  gapM: number,
  base?: TerritoryBase,
) {
  const sorted = inputs.slice().sort(compareInputs);
  const order = sorted.map(inputSignature);
  let builder: TerritoryBuilder;
  let from = 0;
  if (cache && cache.gapM === gapM && extendsOrder(cache.order, order)) {
    builder = cache.builder;
    from = cache.order.length;
  } else if (
    base &&
    base.order.length > 0 &&
    base.territory.contributions.length === base.order.length &&
    extendsOrder(base.order, order)
  ) {
    // The loop keys in `order` cover the loop settings, so a matching prefix means the same gapM.
    const last = sorted[base.order.length - 1]!;
    builder = TerritoryBuilder.resume(base.territory, last, gapM);
    from = base.order.length;
  } else {
    builder = new TerritoryBuilder(gapM);
  }
  cache = null; // not reusable until this run completes
  const todo = sorted.length - from;
  let lastYield = performance.now();
  for (let i = from; i < sorted.length; i++) {
    builder.add(sorted[i]!);
    const now = performance.now();
    if (now - lastYield > 150) {
      if (todo > 40) {
        post({ id, type: 'progress', label: 'Merging territory', done: i + 1 - from, total: todo });
      }
      await breathe();
      lastYield = performance.now();
      if (cancelled.has(id)) throw new Error('cancelled');
    }
  }
  cache = { order, gapM, builder };
  return builder.snapshot();
}
