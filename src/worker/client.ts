import type { ActivityLoops, Territory } from '../core/types';
import type {
  ImportSummary,
  IngestedActivity,
  WorkerEvent,
  WorkerMessage,
  WorkerRequest,
  WorkerResult,
} from './protocol';

export interface JobHandlers {
  onProgress?(label: string, done: number, total: number): void;
  onActivities?(items: IngestedActivity[]): void | Promise<void>;
  onLoops?(items: ActivityLoops[]): void | Promise<void>;
}

export interface Job<T> {
  promise: Promise<T>;
  cancel(): void;
}

interface Pending {
  handlers: JobHandlers;
  resolve(result: WorkerResult): void;
  reject(err: Error): void;
  /** Handlers may be async (they write to the database); keep their work in order. */
  chain: Promise<void>;
}

/** Talks to the engine worker. One instance for the whole app. */
export class EngineClient {
  private worker: Worker | null = null;
  private nextId = 1;
  /** Goes up every time a new worker is started; a new worker remembers nothing. */
  generation = 0;
  private readonly pending = new Map<number, Pending>();

  /** Start the worker if it is not running, so `generation` describes the one about to be used. */
  ready(): number {
    this.ensure();
    return this.generation;
  }

  private ensure(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(new URL('./engine.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (e: MessageEvent<WorkerEvent>) => this.receive(e.data);
    worker.onerror = (e) => {
      // The worker died (out of memory on a huge file, most likely). Fail whatever was running
      // and start a fresh one on the next request.
      const error = new Error(e.message || 'The background engine stopped unexpectedly.');
      for (const p of this.pending.values()) p.reject(error);
      this.pending.clear();
      worker.terminate();
      if (this.worker === worker) this.worker = null;
    };
    this.worker = worker;
    this.generation++;
    return worker;
  }

  private receive(event: WorkerEvent): void {
    const p = this.pending.get(event.id);
    if (!p) return;
    switch (event.type) {
      case 'progress':
        p.handlers.onProgress?.(event.label, event.done, event.total);
        break;
      case 'activities':
        p.chain = p.chain.then(() => p.handlers.onActivities?.(event.items));
        break;
      case 'loops':
        p.chain = p.chain.then(() => p.handlers.onLoops?.(event.items));
        break;
      case 'done':
        this.pending.delete(event.id);
        p.chain.then(
          () => p.resolve(event.result),
          (err: unknown) => p.reject(err instanceof Error ? err : new Error(String(err))),
        );
        break;
      case 'error':
        this.pending.delete(event.id);
        p.reject(new Error(event.message));
        break;
    }
  }

  private run(request: WorkerRequest, handlers: JobHandlers): Job<WorkerResult> {
    const id = this.nextId++;
    const worker = this.ensure();
    const promise = new Promise<WorkerResult>((resolve, reject) => {
      this.pending.set(id, { handlers, resolve, reject, chain: Promise.resolve() });
    });
    const message: WorkerMessage = { id, type: 'request', request };
    worker.postMessage(message);
    return {
      promise,
      cancel: () => {
        const cancel: WorkerMessage = { id, type: 'cancel' };
        worker.postMessage(cancel);
      },
    };
  }

  /** Any request that produces activities: file import, Strava ingest, demo. */
  ingest(
    request: Extract<WorkerRequest, { kind: 'importFiles' | 'ingest' | 'demo' }>,
    handlers: JobHandlers,
  ): Job<ImportSummary> {
    const job = this.run(request, handlers);
    return {
      cancel: job.cancel,
      promise: job.promise.then((r) => {
        if (r.kind !== 'import') throw new Error('Unexpected engine reply');
        return r.summary;
      }),
    };
  }

  computeLoops(
    request: Extract<WorkerRequest, { kind: 'computeLoops' }>,
    handlers: JobHandlers,
  ): Job<void> {
    const job = this.run(request, handlers);
    return { cancel: job.cancel, promise: job.promise.then(() => undefined) };
  }

  buildTerritory(
    request: Extract<WorkerRequest, { kind: 'buildTerritory' }>,
    handlers: JobHandlers = {},
  ): Job<Territory> {
    const job = this.run(request, handlers);
    return {
      cancel: job.cancel,
      promise: job.promise.then((r) => {
        if (r.kind !== 'territory') throw new Error('Unexpected engine reply');
        return r.territory;
      }),
    };
  }
}
