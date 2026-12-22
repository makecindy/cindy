import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const watchRecycleJournalMock = vi.hoisted(() => vi.fn());

vi.mock('../recycleJournal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../recycleJournal')>()),
  watchRecycleJournal: watchRecycleJournalMock,
}));

import { isEmptiedWorktree } from '../emptiedWorktree';
import { createManagedRecycler, WorktreeRecycleMaintenance } from '../recycleMaintenanceCore';

afterEach(() => {
  watchRecycleJournalMock.mockReset();
  vi.useRealTimers();
});

it('uses the selected physical filesystem for directory contents, including an asar-named file', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'physical-recycle-'));
  try {
    await fs.mkdir(path.join(root, 'nested'));
    expect(await isEmptiedWorktree(root, fs)).toBe(true);
    await fs.writeFile(path.join(root, 'nested', 'saved.asar'), 'content');
    expect(await isEmptiedWorktree(root, fs)).toBe(false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('propagates a refused packaged-instance barrier before entering the managed recycler', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'barrier-recycle-'));
  try {
    const tree = path.join(root, 'checkout');
    await fs.mkdir(tree);
    await fs.writeFile(path.join(tree, 'sentinel'), 'keep');
    const recycler = createManagedRecycler({
      fs, withLegacyWorktreeRuntimeGuard: async () => { throw new Error('old instance'); },
      verifyResidualArchive: async () => { throw new Error('unexpected archive access'); },
    });
    await expect(recycler.recycleManagedWorktree({
      sessionId: 's', name: 'checkout', path: tree, baseRepo: root,
      branch: 'feature', sourceBranch: 'main', createdAt: new Date(0).toISOString(),
    }, {})).rejects.toThrow('old instance');
    expect(await fs.readFile(path.join(tree, 'sentinel'), 'utf8')).toBe('keep');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('keeps a pre-resolution watcher failure retryable', async () => {
  vi.useFakeTimers();
  const close = vi.fn();
  watchRecycleJournalMock.mockImplementationOnce(async (_onChange, onError) => {
    onError(Object.assign(new Error('temporarily unavailable'), { code: 'EBUSY' }));
    return close;
  });
  const maintenance = new WorktreeRecycleMaintenance({
    isReady: () => true,
    recycleCurrentSession: async () => {},
  }, {
    recycleManagedWorktree: async () => true,
    physicalFs: fs,
  });

  await (maintenance as unknown as { ensureWatcher(): Promise<void> }).ensureWatcher();

  expect(close).toHaveBeenCalledTimes(1);
  expect((maintenance as unknown as { stopWatching: unknown }).stopWatching).toBeNull();
  expect((maintenance as unknown as { watchFailures: number }).watchFailures).toBe(1);
  expect((maintenance as unknown as { watchRetryAt: number }).watchRetryAt).toBeGreaterThan(Date.now());
  maintenance.stop();
});
