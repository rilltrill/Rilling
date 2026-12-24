/*
 * How tests measure what a piece of work costs, so that a busy machine cannot fail them.
 *
 * "This takes less than two seconds" is a statement about the machine as much as about the code:
 * on a small shared runner, or next to anything else that wants the processor, good code misses
 * the limit and the test fails for no reason. Three things hold still where a stopwatch does not.
 * In order of preference:
 *
 *  1. Counting the work itself (bytes read, pieces handed over, steps taken) wherever it shows.
 *  2. Asking how long the processor worked for THIS process (`cpuMs`) instead of how long one
 *     had to wait: time spent queueing behind other programs is not in it.
 *  3. Comparing two measurements taken back to back instead of one with a number: whatever
 *     slows the machine down slows both. `growth` does this for two sizes of the same input,
 *     which is what "does not get slower than its input gets longer" means; `cost` is for
 *     comparing a piece of work with a reference chosen by the test.
 *
 * Tests that use these still fail when the code hangs: by the test's time limit, which is set
 * generously in the files concerned (`vi.setConfig({ testTimeout })`) for the same reason.
 */

/** Processor time this process has used so far, in milliseconds: its own and the system's for it. */
export function cpuMs(): number {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
}

/** Processor time `work` takes, in milliseconds. What `work` returns is awaited. */
export async function cost(work: () => unknown): Promise<number> {
  const before = cpuMs();
  await work();
  return cpuMs() - before;
}

export interface Growth {
  /** Processor time one run of the small input took (least of all rounds), in milliseconds. */
  small: number;
  /** The same for the large input. */
  large: number;
  /** How many times more the large input cost than the small one. */
  ratio: number;
}

/** Below this a measurement says more about the clock than about the work (milliseconds). */
const MEASURABLE_MS = 0.25;

/**
 * Measures how the cost of `work` grows between two sizes of input.
 *
 * `make(size)` builds an input (not measured), `work(input)` is what is measured. The small input
 * is run as many times in a row as the large one is larger, so that both measurements are of the
 * same amount of data and neither is too short to measure; the cost of one such run is what
 * counts. Both sizes are run in turn, `rounds` times over, and the least time of each is taken:
 * the first round pays for warming up, and a round that was disturbed only ever takes longer.
 */
export async function growth<T>(
  sizes: readonly [small: number, large: number],
  make: (size: number) => T | Promise<T>,
  work: (input: T) => unknown,
  rounds = 3,
): Promise<Growth> {
  const smallInput = await make(sizes[0]);
  const largeInput = await make(sizes[1]);
  const repeats = Math.max(1, Math.round(sizes[1] / sizes[0]));
  let smallRuns = Infinity;
  let large = Infinity;
  for (let round = 0; round < rounds; round++) {
    const before = cpuMs();
    for (let run = 0; run < repeats; run++) await work(smallInput);
    const between = cpuMs();
    await work(largeInput);
    smallRuns = Math.min(smallRuns, between - before);
    large = Math.min(large, cpuMs() - between);
  }
  // Two times too short to measure say nothing about each other: the floor keeps their ratio
  // at or below what proportional work would give.
  const ratio = (large * repeats) / Math.max(smallRuns, MEASURABLE_MS);
  return { small: smallRuns / repeats, large, ratio };
}

/**
 * The most that work "in proportion to its input" may cost more when the input grows `factor`
 * times: factor to the power of one and a half.
 *
 * Proportional work costs `factor` times more, and in practice up to three times that: data that
 * no longer fits the processor's own memory is slower to go through. Work that looks at
 * everything once per item (the mistake these tests are there to catch) costs `factor` squared
 * times more. The limit lies halfway between the two. The room on both sides grows with the
 * factor, so take a large one: for 64, proportional work measures 64 to 200, the limit is 512
 * and the mistake gives 4096.
 */
export function proportional(factor: number): number {
  return factor ** 1.5;
}
