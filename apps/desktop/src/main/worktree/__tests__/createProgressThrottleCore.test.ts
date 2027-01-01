import { describe, expect, it, vi } from 'vitest';
import type { WorktreeProvisioningProgress } from '../../../shared/worktreeProvisioning.js';
import {
  WORKTREE_CREATE_PROGRESS_THROTTLE_MS,
  createWorktreeCreateProgressEmitter,
} from '../createProgressThrottleCore.js';

describe('createWorktreeCreateProgressEmitter', () => {
  it('throttles repeated same-phase updates while passing phase changes and 100% completion immediately', () => {
    let clock = 1_000;
    const emitted: WorktreeProvisioningProgress[] = [];
    const emit = createWorktreeCreateProgressEmitter((progress) => {
      emitted.push(progress);
    }, () => clock);

    emit({ phase: 'cloning', filesTotal: 300_000 });
    clock += 100;
    emit({ phase: 'cloning', percent: 12, filesDone: 36_000, filesTotal: 300_000, bytesText: '10.0/82.0 GiB' });
    clock += WORKTREE_CREATE_PROGRESS_THROTTLE_MS - 100;
    emit({ phase: 'cloning', percent: 25, filesDone: 75_000, filesTotal: 300_000, bytesText: '20.5/82.0 GiB' });
    clock += 50;
    emit({ phase: 'cloning', percent: 100, filesDone: 300_000, filesTotal: 300_000, bytesText: '82.0/82.0 GiB' });
    clock += 50;
    emit({ phase: 'cloning', percent: 100, filesDone: 300_000, filesTotal: 300_000, bytesText: '82.0/82.0 GiB' });
    clock += 10;
    emit({ phase: 'checkout' });
    clock += 10;
    emit({ phase: 'refreshing' });

    expect(emitted).toEqual([
      { phase: 'cloning', filesTotal: 300_000 },
      { phase: 'cloning', percent: 25, filesDone: 75_000, filesTotal: 300_000, bytesText: '20.5/82.0 GiB' },
      { phase: 'cloning', percent: 100, filesDone: 300_000, filesTotal: 300_000, bytesText: '82.0/82.0 GiB' },
      { phase: 'checkout' },
      { phase: 'refreshing' },
    ]);
  });

  it('uses Date.now by default', () => {
    const sink = vi.fn();
    const emit = createWorktreeCreateProgressEmitter(sink);
    emit({ phase: 'cloning', percent: 5 });
    expect(sink).toHaveBeenCalledExactlyOnceWith({ phase: 'cloning', percent: 5 });
  });
});
