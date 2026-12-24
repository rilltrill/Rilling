import { describe, expect, it } from 'vitest';
import type { Activity } from '../../core/types';
import type { Verdict } from '../explain';
import {
  RUNS_FILTERS,
  gainRunsText,
  groupByMonth,
  matchesFilter,
  neighbour,
  type RunRow,
} from '../runsList';

const verdict = (state: Verdict['state']): Verdict => ({
  state,
  short: state,
  detail: state,
  canForceClose: false,
});

/** A row for a run on the given day; only what the list looks at is filled in. */
function row(id: string, year: number, month: number, day: number, state: Verdict['state']) {
  const activity = { id, startTime: Date.UTC(year, month - 1, day, 12) } as Activity;
  return { activity, verdict: verdict(state) } satisfies RunRow;
}

/** Month headings as plain "2026-06", so the tests do not depend on the machine's language. */
const monthOf = (ms: number) => new Date(ms).toISOString().slice(0, 7);

describe('matchesFilter', () => {
  const STATES = ['claimed', 'held', 'none', 'off', 'pending'] as const;

  it('lets every run through "All"', () => {
    for (const state of STATES) expect(matchesFilter('all', verdict(state))).toBe(true);
  });

  it('counts a run with loops that added nothing new as a run with loops', () => {
    expect(STATES.filter((s) => matchesFilter('claimed', verdict(s)))).toEqual(['claimed', 'held']);
  });

  it('keeps runs without a loop and runs that do not count apart', () => {
    expect(STATES.filter((s) => matchesFilter('none', verdict(s)))).toEqual(['none']);
    expect(STATES.filter((s) => matchesFilter('off', verdict(s)))).toEqual(['off']);
  });

  it('offers each filter once, "All" first', () => {
    expect(RUNS_FILTERS.map((f) => f.id)).toEqual(['all', 'claimed', 'none', 'off']);
  });
});

describe('groupByMonth', () => {
  // Newest first, as the list is kept.
  const rows = [
    row('j3', 2026, 6, 28, 'claimed'),
    row('j2', 2026, 6, 14, 'none'),
    row('j1', 2026, 6, 2, 'claimed'),
    row('m2', 2026, 5, 20, 'claimed'),
    row('m1', 2026, 5, 3, 'claimed'),
    row('old', 2025, 6, 9, 'claimed'),
  ];
  const gains: Record<string, number> = { j3: 100, j2: 0, j1: 40, m2: 7, m1: 5000, old: 9 };
  const gainOf = (id: string) => gains[id] ?? 0;

  it('puts the runs under their months, in the order given', () => {
    const groups = groupByMonth(rows, 100, monthOf, gainOf);
    expect(groups.map((g) => [g.month, g.rows.map((r) => r.activity.id)])).toEqual([
      ['2026-06', ['j3', 'j2', 'j1']],
      ['2026-05', ['m2', 'm1']],
      ['2025-06', ['old']],
    ]);
    expect(groups.map((g) => g.gained)).toEqual([140, 5007, 9]);
  });

  it('totals the whole month even when the page ends in the middle of it', () => {
    // Four rows shown: May is cut after its first run, but its heading still says what May
    // brought, including the big run that only shows after "Show older runs".
    const groups = groupByMonth(rows, 4, monthOf, gainOf);
    expect(groups.map((g) => g.rows.length)).toEqual([3, 1]);
    expect(groups[1]!.month).toBe('2026-05');
    expect(groups[1]!.gained).toBe(5007);
    // And the same total once the rest of the month is on show.
    expect(groupByMonth(rows, 5, monthOf, gainOf)[1]!.gained).toBe(5007);
  });

  it('keeps the same month of different years apart', () => {
    const groups = groupByMonth(rows, 100, monthOf, gainOf);
    expect(groups[0]!.gained).toBe(140);
    expect(groups[2]!.gained).toBe(9);
  });

  it('totals only the runs it was given, so a filtered list has filtered totals', () => {
    const claimed = rows.filter((r) => r.activity.id !== 'm1');
    expect(groupByMonth(claimed, 100, monthOf, gainOf)[1]!.gained).toBe(7);
  });

  it('shows nothing for an empty list or a page of no rows', () => {
    expect(groupByMonth([], 100, monthOf, gainOf)).toEqual([]);
    expect(groupByMonth(rows, 0, monthOf, gainOf)).toEqual([]);
    expect(groupByMonth(rows, -5, monthOf, gainOf)).toEqual([]);
  });
});

describe('neighbour', () => {
  const list = ['a', 'b', 'c', 'd', 'e'];

  it('steps one along the list in either direction', () => {
    expect(neighbour(list, 2, -1)).toBe('b');
    expect(neighbour(list, 2, 1)).toBe('d');
  });

  it('has nothing beyond either end', () => {
    expect(neighbour(list, 0, -1)).toBeUndefined();
    expect(neighbour(list, 4, 1)).toBeUndefined();
    expect(neighbour([], 0, 1)).toBeUndefined();
  });

  it('skips what the filter leaves out, so the arrows walk the list as it is shown', () => {
    const vowel = (x: string) => x === 'a' || x === 'e';
    expect(neighbour(list, 2, -1, vowel)).toBe('a');
    expect(neighbour(list, 2, 1, vowel)).toBe('e');
    expect(neighbour(list, 0, 1, vowel)).toBe('e');
    expect(neighbour(list, 4, 1, vowel)).toBeUndefined();
    // The run on show need not be in the filtered list itself (its verdict may just have changed).
    expect(neighbour(list, 1, 1, vowel)).toBe('e');
    expect(neighbour(list, 2, 1, () => false)).toBeUndefined();
  });

  it('does not loop or throw for a position that is not in the list', () => {
    expect(neighbour(list, 99, 1)).toBeUndefined();
    expect(neighbour(list, -7, -1)).toBeUndefined();
    expect(neighbour(list, NaN, 1)).toBeUndefined();
    expect(neighbour(list, 1.5, 1)).toBeUndefined();
  });
});

describe('gainRunsText', () => {
  it('names only the runs that added ground when others came in with them', () => {
    expect(gainRunsText(8, 14)).toBe('from 8 of 14 new runs');
    expect(gainRunsText(1, 3)).toBe('from 1 of 3 new runs');
  });

  it('says it simply when every new run added ground', () => {
    expect(gainRunsText(1, 1)).toBe('from 1 run');
    expect(gainRunsText(5, 5)).toBe('from 5 runs');
  });

  it('says nothing about runs when the ground did not come from a countable run', () => {
    expect(gainRunsText(0, 4)).toBe('');
    expect(gainRunsText(0, 0)).toBe('');
  });

  it('never says "3 of 0": a total lower than the runs that gained is left out', () => {
    expect(gainRunsText(3, 0)).toBe('from 3 runs');
    expect(gainRunsText(3, 2)).toBe('from 3 runs');
  });
});
