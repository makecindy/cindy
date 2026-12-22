import { describe, expect, it } from 'vitest';

import {
  startWorktreeProbeMetric,
  withWorktreeProbeEntry,
  worktreeProbeMetrics,
  WorktreeProbeBudget,
} from '../worktreeProbeDemand';

function budgetAt(start = 0) {
  let now = start;
  const warnings: Array<{ message: string; details: Record<string, unknown> }> = [];
  const budget = new WorktreeProbeBudget(() => now, (message, details) => warnings.push({ message, details }));
  return {
    budget,
    warnings,
    advance(ms: number) { now += ms; },
  };
}

describe('WorktreeProbeBudget', () => {
  it('stays quiet while short probes stay under the per-minute limits', () => {
    const { budget, warnings, advance } = budgetAt();
    for (let i = 0; i < 299; i++) {
      budget.record('untagged:status', 100);
      advance(150);
    }
    expect(warnings).toEqual([]);
  });

  it('warns once with the busiest sources when a minute holds too many processes', () => {
    const { budget, warnings, advance } = budgetAt();
    for (let i = 0; i < 200; i++) budget.record('untagged:rev-parse', 10);
    for (let i = 0; i < 100; i++) budget.record('overview:status', 500);
    budget.record('auto-cleanup:status', 20);
    advance(30_000);
    for (let i = 0; i < 50; i++) budget.record('untagged:rev-parse', 10);

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toEqual({
      message: 'worktree probes exceeded budget',
      details: {
        windowMs: 60_000,
        processes: 300,
        busyMs: 52_000,
        top: [
          { key: 'overview:status', count: 100, busyMs: 50_000 },
          { key: 'untagged:rev-parse', count: 200, busyMs: 2_000 },
        ],
      },
    });
  });

  it('warns on sustained process time even when the process count is low', () => {
    const { budget, warnings } = budgetAt();
    budget.record('current-size:du', 90_000);
    budget.record('current-size:du', 90_000);

    expect(warnings).toHaveLength(1);
    expect(warnings[0].details).toMatchObject({ processes: 2, busyMs: 180_000 });
  });

  it('forgets usage older than one minute', () => {
    const { budget, warnings, advance } = budgetAt();
    for (let i = 0; i < 200; i++) budget.record('untagged:status', 10);
    advance(61_000);
    for (let i = 0; i < 200; i++) budget.record('untagged:status', 10);

    expect(warnings).toEqual([]);
  });

  it('waits ten minutes before warning again for a storm that keeps going', () => {
    const { budget, warnings, advance } = budgetAt();
    for (let minute = 0; minute < 11; minute++) {
      for (let i = 0; i < 300; i++) budget.record('untagged:status', 10);
      advance(60_000);
    }

    expect(warnings).toHaveLength(2);
  });
});

describe('startWorktreeProbeMetric', () => {
  it('keeps per-entry totals limited to tagged storage probes', () => {
    worktreeProbeMetrics.reset();
    startWorktreeProbeMetric('status')();
    expect(worktreeProbeMetrics.snapshot()).toEqual([]);

    withWorktreeProbeEntry('overview', () => startWorktreeProbeMetric('status'))();
    expect(worktreeProbeMetrics.snapshot()).toEqual([
      expect.objectContaining({ key: 'overview:status', count: 1 }),
    ]);
    worktreeProbeMetrics.reset();
  });
});
