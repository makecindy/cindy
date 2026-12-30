import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';

import {
  DEFAULT_MULTIBOX_UPDATE_INTERVAL_MS,
  runMultiboxAutoUpdateCheck,
  startMultiboxAutoUpdate,
  stopMultiboxAutoUpdate,
} from '../multiboxAutoUpdate';
import { WORKTREE_RECYCLE_STARTUP_DELAY_MS, WorktreeRecycleMaintenance } from '../recycleMaintenanceCore';

const maxDelay = 2_147_483_647;
const month = 30 * 86_400_000;

it('waits for the persisted cooldown across a clock rollback without repeating checks between segments', async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'maintenance-clock-'));
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const timer = vi.spyOn(globalThis, 'setTimeout');
  try {
    const start = Date.UTC(2026, 0, 1);
    const probeVersion = vi.fn(async () => ({ available: false, version: null }));
    const checkOptions = { allowInTest: true, env: {}, isBusy: () => false, probeVersion };
    vi.setSystemTime(start + month);
    await runMultiboxAutoUpdateCheck({ ...checkOptions, stateDir });
    vi.setSystemTime(start);
    const complete = vi.fn();
    startMultiboxAutoUpdate({ getStateDir: () => stateDir, startupDelayMs: 1, checkOptions, onPassComplete: complete });
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitUntil(() => complete.mock.calls.length === 1);
    expect(complete).toHaveBeenCalledWith(expect.objectContaining({ outcome: { status: 'skipped-cooldown' } }));
    expect(timer.mock.calls.at(-1)?.[1]).toBe(maxDelay);
    await vi.advanceTimersToNextTimerAsync();
    expect(complete).toHaveBeenCalledTimes(1);
    const remaining = start + month + DEFAULT_MULTIBOX_UPDATE_INTERVAL_MS - Date.now();
    expect(timer.mock.calls.at(-1)?.[1]).toBe(remaining);
    await vi.advanceTimersByTimeAsync(remaining - 1);
    expect(probeVersion).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitUntil(() => complete.mock.calls.length === 2);
    expect(probeVersion).toHaveBeenCalledTimes(2);
  } finally {
    stopMultiboxAutoUpdate();
    timer.mockRestore();
    vi.useRealTimers();
    await fs.rm(stateDir, { recursive: true, force: true });
  }
});

it('rechecks the recycle startup deadline after clock changes and cancels the current segment on stop', async () => {
  vi.useFakeTimers();
  const timer = vi.spyOn(globalThis, 'setTimeout');
  const maintenance = new WorktreeRecycleMaintenance({
    isReady: () => false, recycleCurrentSession: async () => {},
  }, { physicalFs: fs, recycleManagedWorktree: async () => false });
  try {
    const start = Date.now();
    vi.setSystemTime(start + month);
    await maintenance.start(WORKTREE_RECYCLE_STARTUP_DELAY_MS);
    vi.setSystemTime(start);
    await vi.advanceTimersByTimeAsync(WORKTREE_RECYCLE_STARTUP_DELAY_MS);
    expect(timer.mock.calls.at(-1)?.[1]).toBe(maxDelay);
    vi.setSystemTime(Date.now() - month);
    await vi.advanceTimersByTimeAsync(maxDelay);
    expect(timer.mock.calls.at(-1)?.[1]).toBe(maxDelay);
    expect(vi.getTimerCount()).toBe(1);
    maintenance.stop();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    maintenance.stop();
    timer.mockRestore();
    vi.useRealTimers();
  }
});
