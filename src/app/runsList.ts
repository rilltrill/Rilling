import type { Activity } from '../core/types';
import type { Verdict } from './explain';

/** The pieces of the Runs list that can be worked out without a screen (and so can be tested). */

export type RunsFilter = 'all' | 'claimed' | 'none' | 'off';

export const RUNS_FILTERS: { id: RunsFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'claimed', label: 'With loops' },
  { id: 'none', label: 'No loop' },
  { id: 'off', label: 'Not counted' },
];

export function matchesFilter(filter: RunsFilter, verdict: Verdict): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'claimed':
      return verdict.state === 'claimed' || verdict.state === 'held';
    case 'none':
      return verdict.state === 'none';
    case 'off':
      return verdict.state === 'off';
  }
}

export interface RunRow {
  activity: Activity;
  verdict: Verdict;
}

export interface MonthGroup {
  month: string;
  /** Ground gained by every listed run of this month, including runs further down than shown. */
  gained: number;
  rows: RunRow[];
}

/**
 * The first `limit` rows under month headings. A month cut in two by the end of the page still
 * shows the total of all its runs: a heading that said less would simply be wrong for that month.
 */
export function groupByMonth(
  rows: readonly RunRow[],
  limit: number,
  monthOf: (startTime: number) => string,
  gainOf: (activityId: string) => number,
): MonthGroup[] {
  const totals = new Map<string, number>();
  for (const row of rows) {
    const month = monthOf(row.activity.startTime);
    totals.set(month, (totals.get(month) ?? 0) + gainOf(row.activity.id));
  }
  const out: MonthGroup[] = [];
  for (const row of rows.slice(0, Math.max(0, limit))) {
    const month = monthOf(row.activity.startTime);
    let group = out[out.length - 1];
    if (!group || group.month !== month) {
      group = { month, gained: totals.get(month) ?? 0, rows: [] };
      out.push(group);
    }
    group.rows.push(row);
  }
  return out;
}

/**
 * The nearest item before (`step` -1) or after (`step` 1) position `index` that `accept` lets
 * through: the run a card's arrows step to, which under a filter is the next one in that list.
 */
export function neighbour<T>(
  list: readonly T[],
  index: number,
  step: 1 | -1,
  accept: (item: T) => boolean = () => true,
): T | undefined {
  if (!Number.isInteger(index)) return undefined;
  for (let i = index + step; i >= 0 && i < list.length; i += step) {
    const item = list[i]!;
    if (accept(item)) return item;
  }
  return undefined;
}

/** What the banner says after new runs added ground: how much, and from how many of them. */
export function gainRunsText(runs: number, imported: number): string {
  const n = (count: number) => count.toLocaleString();
  if (!(runs > 0)) return '';
  // "from 14 runs" would credit the six that went round nothing.
  if (imported > runs) return `from ${n(runs)} of ${n(imported)} new runs`;
  return `from ${n(runs)} ${runs === 1 ? 'run' : 'runs'}`;
}
