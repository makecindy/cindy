// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorktreeCleanupCandidate, WorktreeCleanupCandidatesResponse } from '../../../../shared/worktreeWorkspaceClutter';
import { applyCandidateSize, candidatePathsToMeasure, MEASURE_BUDGET_MS, measureCandidateSizes } from '../worktreeCandidateSizes';

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60_000;
const item = (path: string, extra: Partial<WorktreeCleanupCandidate> = {}): WorktreeCleanupCandidate => ({
  path, name: path, managed: true, category: 'caution', dirtyFiles: 0, unpushedCommits: 0,
  merged: false, hasKeepSentinel: false, failedRecycle: false, idleDays: 0, ...extra,
});

describe('worktree candidate sizes', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('measures strictly one at a time and stops once an open panel has used its time budget', async () => {
    vi.useFakeTimers();
    let running = 0;
    let peak = 0;
    const read = vi.fn(async ({ path }: { path: string }) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise(resolve => setTimeout(resolve, 60_000));
      running -= 1;
      return { bytes: path.length, approximate: false, measuredAt: Date.now() };
    });
    Object.assign(window, { electronAPI: { worktreeCandidateSize: read } });
    const onSize = vi.fn();
    const done = measureCandidateSizes(Array.from({ length: 24 }, (_, index) => item(`/${index}`)), { viewId: 'view', isLive: () => true, onSize });
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    await done;
    expect(peak).toBe(1);
    expect(onSize).toHaveBeenCalledTimes(MEASURE_BUDGET_MS / 60_000);
  });

  it('measures missing and partial sizes first, then outdated ones', () => {
    const items = [
      item('/fresh', { sizeBytes: 1, sizeMeasuredAt: NOW - HOUR }),
      item('/old', { sizeBytes: 1, sizeMeasuredAt: NOW - 7 * HOUR }),
      item('/missing'),
      item('/partial', { sizeBytes: 1, sizeApproximate: true, sizeMeasuredAt: NOW }),
      item('/gone', { sizeBytes: 0 }),
    ];
    expect(candidatePathsToMeasure(items, NOW)).toEqual(['/missing', '/partial', '/old']);
    expect(candidatePathsToMeasure(items, NOW, NOW)).toEqual(['/missing', '/partial', '/fresh', '/old']);
  });

  it('updates one entry and every derived total', () => {
    const response: WorktreeCleanupCandidatesResponse = {
      baseRepo: '/repo', isMacOs: false, candidateCount: 3, measuredCount: 1, totalIdleBytes: 5, safeReclaimableBytes: 5,
      items: [item('/safe', { category: 'safe', sizeBytes: 5, sizeMeasuredAt: 20 }), item('/external', { managed: false }), item('/used', { category: 'protected' })],
    };
    const external = applyCandidateSize(response, '/external', { bytes: 7, approximate: false, measuredAt: 10 });
    expect(external).toMatchObject({ measuredCount: 2, sizeMeasuredAt: 10, totalIdleBytes: 12, safeReclaimableBytes: 5 });
    const used = applyCandidateSize(external, '/used', { bytes: 100, approximate: true, measuredAt: 30 });
    expect(used).toMatchObject({ measuredCount: 3, totalIdleBytes: 12 });
    expect(used.items[2]).toMatchObject({ sizeBytes: 100, sizeApproximate: true });
    expect(response.items[1].sizeBytes).toBeUndefined();
    expect(applyCandidateSize(response, '/elsewhere', { bytes: 1, approximate: false, measuredAt: 1 })).toBe(response);
  });
});
