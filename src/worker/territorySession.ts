import { TerritoryBuilder, compareInputs, type TerritoryCheckpoint } from '../core/geo/territory';
import type { MultiPolygon, Territory } from '../core/types';
import {
  MISSING_INPUT,
  inputSignature,
  type KeyedTerritoryInput,
  type TerritoryBase,
  type TerritoryInputRef,
} from './protocol';

interface Kept {
  /** The inputs the builder holds, oldest first. */
  order: string[];
  gapM: number;
  builder: TerritoryBuilder;
  /** Earlier states of the builder, by how many inputs they hold, oldest first. */
  checkpoints: TerritoryCheckpoint[];
}

export interface BuildHooks {
  /** Called now and then during a long build. */
  progress?(done: number, total: number): void;
  /** Called now and then to let other work in; rejecting (or `cancelled`) stops the build. */
  pause?(): Promise<void>;
  cancelled?(): boolean;
}

function sharedPrefix(a: readonly string[], b: readonly string[]): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  return i;
}

/**
 * Which earlier states are worth keeping when the builder holds `total` runs: every one of the
 * last few, every second one a little further back, every fourth further still, and so on (a
 * state after `size` runs is kept while it is within three times the largest power of two that
 * divides `size`). That is a few dozen states for thousands of runs, there is always one less
 * than twice as far back as any change, and the rule keeps itself up as runs are added one by one.
 */
function worthKeeping(size: number, total: number): boolean {
  return size > 0 && total - size <= 3 * (size & -size);
}

/**
 * Builds the territory for the engine worker, and remembers enough between requests not to start
 * from nothing every time:
 *
 *  - When the new list of runs simply extends the last one (a run was added at the end), only the
 *    new runs are merged in.
 *  - When it differs earlier (a run was taken out, switched off or back-dated), the build goes
 *    back to the last checkpoint before the difference. Checkpoints thin out with distance from
 *    the newest run, so undoing the newest run replays nothing, and a change n runs back
 *    replays fewer than 2n.
 *  - A worker that has just started can pick up from the territory the page has stored (`base`).
 *
 * It also remembers the loops it was sent, so the page need not send them again with every build.
 */
export class TerritorySession {
  private kept: Kept | null = null;
  private readonly remembered = new Map<string, MultiPolygon>();
  /** How many runs the last build merged in (the rest was reused). For tests and curiosity. */
  lastMerged = 0;

  async build(
    refs: readonly TerritoryInputRef[],
    gapM: number,
    base?: TerritoryBase,
    hooks: BuildHooks = {},
  ): Promise<Territory> {
    const inputs: KeyedTerritoryInput[] = [];
    for (const ref of refs) {
      const signature = inputSignature(ref);
      const polygons = ref.polygons ?? this.remembered.get(signature);
      // The page thought we had these loops and we do not: it will send everything again.
      if (!polygons) throw new Error(MISSING_INPUT);
      if (ref.polygons) this.remembered.set(signature, ref.polygons);
      inputs.push({ activityId: ref.activityId, startTime: ref.startTime, key: ref.key, polygons });
    }
    const sorted = inputs.sort(compareInputs);
    const order = sorted.map(inputSignature);

    let builder: TerritoryBuilder;
    let checkpoints: TerritoryCheckpoint[] = [];
    const kept = this.kept?.gapM === gapM ? this.kept : null;
    const shared = kept ? sharedPrefix(kept.order, order) : 0;
    const back = kept
      ? kept.checkpoints.filter((c) => c.size > 0 && c.size <= shared).at(-1)
      : undefined;
    if (kept && shared === kept.order.length) {
      builder = kept.builder;
      checkpoints = kept.checkpoints;
    } else if (kept && back) {
      builder = TerritoryBuilder.restore(back);
      checkpoints = kept.checkpoints.filter((c) => c.size <= back.size);
    } else if (
      !kept &&
      base &&
      base.order.length > 0 &&
      base.territory.contributions.length === base.order.length &&
      sharedPrefix(base.order, order) === base.order.length
    ) {
      // The loop keys in `order` cover the loop settings, so a matching prefix means the same gapM.
      builder = TerritoryBuilder.resume(base.territory, sorted[base.order.length - 1]!, gapM);
    } else {
      builder = new TerritoryBuilder(gapM);
    }
    const from = builder.size;
    const todo = sorted.length - from;
    this.kept = null; // the builder is about to change: not reusable until this build completes
    this.lastMerged = 0;

    let lastPause = performance.now();
    try {
      for (let i = from; i < sorted.length; i++) {
        if (worthKeeping(i, sorted.length) && checkpoints.at(-1)?.size !== i) {
          checkpoints.push(builder.checkpoint());
        }
        builder.add(sorted[i]!);
        this.lastMerged++;
        if (performance.now() - lastPause > 150) {
          if (todo > 40) hooks.progress?.(i + 1 - from, todo);
          await hooks.pause?.();
          lastPause = performance.now();
          if (hooks.cancelled?.()) throw new Error('cancelled');
        }
      }
    } catch (err) {
      // Stopped half-way: what was reached is lost, but the last checkpoint is still good.
      const last = checkpoints.at(-1);
      if (last) {
        this.kept = {
          order: order.slice(0, last.size),
          gapM,
          builder: TerritoryBuilder.restore(last),
          checkpoints: checkpoints.slice(0, -1),
        };
      }
      throw err;
    }

    this.kept = {
      order,
      gapM,
      builder,
      checkpoints: checkpoints.filter((c) => worthKeeping(c.size, sorted.length)),
    };
    const current = new Set(order);
    for (const signature of this.remembered.keys()) {
      if (!current.has(signature)) this.remembered.delete(signature);
    }
    return builder.snapshot();
  }
}
