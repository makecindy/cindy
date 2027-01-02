import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { once: vi.fn() },
}));

vi.mock('../../logger.js', () => ({
  createLogger: vi.fn(() => ({ warn: vi.fn() })),
}));

import { canRecreateOwnerWorkingDirectory, createWorkingDirectoryRecovery } from '../../maker-ipc/workingDirectoryRecovery.js';
import { MainProcessWorkdirProbeClient } from '../MainProcessWorkdirProbeClient.js';
import { findSimilarWorkingDirectory, mkdirWorkingDirectory, realpathWorkingDirectory, statWorkingDirectory, workdirProbeHostClient } from '../index.js';

describe('workdir probe wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(workdirProbeHostClient, 'probe').mockResolvedValue({ ok: true, isDirectory: true });
  });
  afterEach(() => vi.restoreAllMocks());

  it('normalizes equivalent paths before single-flight deduplication', async () => {
    const dir = path.join('relative', '..', 'workspace');

    await expect(statWorkingDirectory(dir)).resolves.toMatchObject({
      isDirectory: expect.any(Function),
    });

    expect(workdirProbeHostClient.probe).toHaveBeenCalledWith(dir, path.resolve(dir), 5_000, 'probe', undefined);
  });

  it.each(['realpath', 'similar'] as const)('recovers the same workspace after an earlier %s timeout', async kind => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workdir-retry-'));
    const parent = path.join(root, 'active');
    const link = path.join(root, 'alias');
    const dir = path.join(parent, 'notes');
    const alias = path.join(link, 'notes');
    const similar = path.join(parent, ' notes');
    const gate = Promise.withResolvers<void>();
    const readdir = vi.fn(async (folder: string) => {
      if (kind === 'similar') await gate.promise;
      return fs.readdir(folder);
    });
    const realpath = vi.fn(async (folder: string) => {
      if (kind === 'realpath' && folder === alias) await gate.promise;
      return fs.realpath(folder);
    });
    const mkdir = vi.fn(async (folder: string) => { await fs.mkdir(folder, { recursive: true }); });
    const client = new MainProcessWorkdirProbeClient({
      log: { warn: vi.fn() }, fs: { stat: folder => fs.stat(folder), mkdir, realpath, readdir },
    });
    let requests = 0;
    vi.mocked(workdirProbeHostClient.probe).mockImplementation((...args) => {
      const result = client.probe(...args);
      if (args[3] === kind && args[0] === (kind === 'similar' ? dir : alias) && ++requests === 2) gate.resolve();
      return result;
    });
    try {
      await fs.mkdir(similar, { recursive: true });
      await fs.symlink(parent, link, 'junction');
      vi.useFakeTimers();
      const first = kind === 'similar' ? findSimilarWorkingDirectory(dir) : realpathWorkingDirectory(alias);
      const failure = first.catch(error => error);
      await vi.advanceTimersByTimeAsync(5000);
      await expect(failure).resolves.toMatchObject({ code: 'WORKDIR_PROBE_TIMEOUT' });
      const recovery = createWorkingDirectoryRecovery({
        stat: statWorkingDirectory, mkdir: mkdirWorkingDirectory, realpath: realpathWorkingDirectory,
      });
      const recovered = await recovery.recover('task', dir, () => findSimilarWorkingDirectory(dir).catch(() => null), [
        { id: 'linked', workingDir: alias },
      ]);
      expect(recovered).toBe(true);
      expect(requests).toBe(2);
      expect(mkdir).toHaveBeenCalledExactlyOnceWith(dir);
      expect(readdir).toHaveBeenCalledExactlyOnceWith(parent);
      expect(realpath.mock.calls.filter(([folder]) => folder === alias)).toHaveLength(1);
      const note = recovery.peek('task', dir);
      expect(note).toContain(JSON.stringify(similar));
      expect(recovery.peek('linked', alias)).toBe(note);
      expect(await fs.realpath(alias)).toBe(await fs.realpath(dir));
      expect(await fs.readdir(dir)).toEqual([]);
    } finally {
      gate.resolve();
      vi.useRealTimers();
      client.dispose();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  describe.each(['original', 'fallback'] as const)('queued %s recreation', (kind) => {
    it.each(['clear', 'owner-switch', 'unchanged'] as const)('checks %s at write dispatch', async (change) => {
      const root = path.resolve('test-profile');
      let owner = path.join(root, 'owners', 'first');
      const original = path.join(owner, 'bots', 'buddy', 'workspace');
      const fallback = path.join(owner, 'dialogues', 'recovery');
      const target = kind === 'original' ? original : fallback;
      const blockingDir = path.join(root, 'slow');
      const slot = Promise.withResolvers<{ isDirectory(): boolean }>();
      const queued = Promise.withResolvers<void>();
      const mkdir = vi.fn(async () => {});
      let blocker: Promise<unknown> | undefined;
      const client = new MainProcessWorkdirProbeClient({
        log: { warn: vi.fn() }, maxInFlight: 1,
        fs: {
          stat: async (dir) => {
            if (dir === blockingDir) return slot.promise;
            if (dir === target) {
              blocker ??= client.probe(blockingDir, blockingDir, 5_000);
              throw Object.assign(new Error('missing'), { code: 'ENOENT' });
            }
            return { isDirectory: () => true };
          },
          mkdir, realpath: async (dir) => dir, readdir: async () => [],
        },
      });
      vi.mocked(workdirProbeHostClient.probe).mockImplementation((...args) => {
        const result = client.probe(...args);
        if (args[3] === 'mkdir') queued.resolve();
        return result;
      });
      const recovery = createWorkingDirectoryRecovery({
        stat: statWorkingDirectory, mkdir: mkdirWorkingDirectory,
        canRecreateDirectory: (dir) => canRecreateOwnerWorkingDirectory(root, owner, dir),
      }, kind === 'fallback' ? async () => fallback : undefined);
      try {
        if (kind === 'fallback') {
          expect(await recovery.recover('task', original, null, [], 'unrestored-worktree')).toBe(true);
        }
        const recovering = recovery.recover('task', original);
        await queued.promise;
        expect(mkdir).not.toHaveBeenCalled();
        if (change === 'clear') recovery.clear();
        if (change === 'owner-switch') owner = path.join(root, 'owners', 'second');
        slot.resolve({ isDirectory: () => true });
        expect(await recovering).toBe(change === 'unchanged');
        expect(mkdir.mock.calls).toEqual(change === 'unchanged' ? [[target]] : []);
        if (change === 'clear') expect(recovery.peek('task')).toBeNull();
      } finally {
        slot.resolve({ isDirectory: () => true });
        client.dispose();
        await blocker;
      }
    });
  });
});
