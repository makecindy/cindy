import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitExecOpts } from '../gitExec';
import { refreshWorktreePackIndex } from '../worktreePackIndexCore';

const budget = vi.hoisted(() => {
  const release = vi.fn(async () => {});
  return { release, acquire: vi.fn(async () => ({ workers: 1, release })) };
});

vi.mock('../../../../../../scripts/shared/local-work-budget.mjs', () => ({
  acquireLocalWorkBudget: budget.acquire,
}));

describe('worktree pack index refresh', () => {
  let repo: string;
  let pack: string;
  const exec = vi.fn(async (_args: readonly string[], _cwd?: string, opts?: GitExecOpts) => {
    opts?.assertBeforeSpawn?.();
    return { stdout: 'true\n', stderr: '' };
  });

  beforeEach(async () => {
    exec.mockClear();
    budget.acquire.mockClear();
    budget.release.mockClear();
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'worktree-pack-index-'));
    pack = path.join(repo, '.git', 'objects', 'pack');
    await fs.mkdir(pack, { recursive: true });
    const header = Buffer.from('4d4944580101040000000001', 'hex');
    await fs.writeFile(path.join(pack, 'multi-pack-index'), header);
    await Promise.all(Array.from({ length: 129 }, (_, i) =>
      fs.writeFile(path.join(pack, 'pack-' + i.toString(16).padStart(40, '0') + '.idx'), '')));
  });

  afterEach(async () => {
    await fs.rm(repo, { recursive: true, force: true });
  });

  it('coalesces concurrent and recent requests and only writes a low priority index', async () => {
    const check = vi.fn();
    await Promise.all([refreshWorktreePackIndex(repo, check, exec), refreshWorktreePackIndex(repo, check, exec)]);
    await refreshWorktreePackIndex(repo, check, exec);
    expect(exec).toHaveBeenCalledTimes(2);
    expect(check).toHaveBeenCalledTimes(2);
    expect(budget.acquire).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      label: 'git', requested: 1, interactive: false, signal: expect.any(AbortSignal),
    }));
    expect(budget.release).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenLastCalledWith(['multi-pack-index', 'write', '--no-bitmap'], repo, expect.objectContaining({
      lowPriority: true, repairSafeDirectory: false, disableAutoMaintenance: true,
    }));
  });

  it.each(['multi-pack-index.d', 'multi-pack-index.lock', 'multi-pack-index-a.bitmap'])(
    'leaves repositories with %s to existing maintenance', async (marker) => {
      await fs.mkdir(path.join(pack, marker));
      await refreshWorktreePackIndex(repo, vi.fn(), exec);
      expect(exec).not.toHaveBeenCalled();
    },
  );

  it('does not invoke Git for small gaps', async () => {
    await fs.unlink(path.join(pack, 'pack-' + '0'.repeat(40) + '.idx'));
    await refreshWorktreePackIndex(repo, vi.fn(), exec);
    expect(exec).not.toHaveBeenCalled();
  });

  it('leaves maintenance to Git when its lock is held', async () => {
    await fs.writeFile(path.join(pack, '..', 'maintenance.lock'), '');
    await refreshWorktreePackIndex(repo, vi.fn(), exec);
    expect(exec).not.toHaveBeenCalled();
  });

  it('abandons index maintenance without a background slot', async () => {
    budget.acquire.mockRejectedValueOnce(new Error('full'));
    await refreshWorktreePackIndex(repo, vi.fn(), exec);
    expect(exec.mock.calls.map(([args]) => args[0])).toEqual(['config']);
    expect(budget.release).not.toHaveBeenCalled();
  });

  it('rechecks the index after waiting for a slot and releases it if a lock appeared', async () => {
    budget.acquire.mockImplementationOnce(async () => {
      await fs.writeFile(path.join(pack, 'multi-pack-index.lock'), '');
      return { workers: 1, release: budget.release };
    });
    await refreshWorktreePackIndex(repo, vi.fn(), exec);
    expect(exec.mock.calls.map(([args]) => args[0])).toEqual(['config']);
    expect(budget.release).toHaveBeenCalledTimes(1);
  });

  it('honours a disabled index', async () => {
    exec.mockResolvedValueOnce({ stdout: 'false\n', stderr: '' });
    await refreshWorktreePackIndex(repo, vi.fn(), exec);
    expect(exec.mock.calls.map(([args]) => args[0])).toEqual(['config']);
  });

  it('does not continue on lost ownership or surface a maintenance failure to creation', async () => {
    const check = vi.fn(() => { throw new Error('owner changed'); });
    await expect(refreshWorktreePackIndex(repo, check, exec)).resolves.toBeUndefined();
    expect(exec.mock.calls.map(([args]) => args[0])).toEqual(['config']);
  });
});
