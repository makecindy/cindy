import { afterEach, describe, expect, it, vi } from 'vitest';
import { isManagedWslPath } from '../wslPath.js';
import { deferWslTurn, startWslSnapshot, validatedWslRoot } from '../wslWorktree.js';
import type { WorktreeMeta } from '../types.js';

const store = vi.hoisted(() => new Map<string, WorktreeMeta>());
const run = vi.hoisted(() => vi.fn());
vi.mock('../worktreeStore.js', () => ({
  getForRead: (id: string) => store.get(id),
  captureOwnerStamp: () => ({ dataOwnerId: 'owner' }),
}));
vi.mock('../gitExec.js', () => ({ gitExec: run }));

function prepare(id: string) {
  const baseRepo = '//wsl.localhost/Ubuntu/tmp/example';
  const meta: WorktreeMeta = {
    sessionId: id, name: id, branch: 'cindy/' + id, sourceBranch: 'main', baseRepo,
    path: baseRepo + '/.cindy-worktrees/' + id, createdAt: new Date().toISOString(),
    pendingCommit: 'a'.repeat(40), generation: id, ownerStamp: { dataOwnerId: 'owner' },
  };
  store.set(id, meta);
  return meta;
}

afterEach(() => { store.clear(); run.mockReset(); });

describe('WSL checkout scope', () => {
  it('matches only a Windows managed WSL checkout root', () => {
    const dir = prepare('w').path;
    expect(isManagedWslPath(dir, 'win32')).toBe(true);
    expect(isManagedWslPath(dir.replace('wsl.localhost', 'wsl$').replaceAll('/', '\\'), 'win32')).toBe(true);
    expect(isManagedWslPath(dir, 'linux')).toBe(false);
    for (const value of [dir + '/nested', dir + ':ads', dir.replace('wsl.localhost', 'server'),
      'C:/repo/.cindy-worktrees/a', dir.replace('/tmp/', '/../'), '//?/UNC/' + dir.slice(2)]) {
      expect(isManagedWslPath(value, 'win32')).toBe(false);
    }
  });

  it.skipIf(process.platform !== 'win32')('separates concurrent sessions and discards a cancelled turn', async () => {
    const a = prepare('a'), b = prepare('b');
    const startA = vi.fn(), startB = vi.fn();
    const cancel = deferWslTurn('a', a.path, startA)!;
    const finish = deferWslTurn('b', b.path, startB)!;
    const { signal } = new AbortController();
    cancel();
    await startWslSnapshot(b, signal);
    await startWslSnapshot(a, signal);
    await startWslSnapshot(b, signal);
    finish();
    expect(startA).not.toHaveBeenCalled();
    expect(startB).toHaveBeenCalledExactlyOnceWith(signal);
  });

  it.skipIf(process.platform !== 'win32')('rejects a changed reservation, duplicate registration or signal cancellation', async () => {
    const c = prepare('c'), begin = vi.fn();
    const finish = deferWslTurn('c', c.path, begin)!;
    expect(() => deferWslTurn('c', c.path, begin)).toThrow();
    await expect(startWslSnapshot({ ...c, generation: 'other' }, new AbortController().signal)).rejects.toThrow();
    await expect(startWslSnapshot(c, AbortSignal.abort())).rejects.toThrow();
    finish();
    expect(begin).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== 'win32')('only allows an owned active checkout with a matching common directory', async () => {
    const meta = prepare('d');
    await expect(validatedWslRoot('d', meta.path)).resolves.toBeNull();
    delete meta.pendingCommit;
    await expect(validatedWslRoot('d', meta.path + '/other')).resolves.toBeNull();
    await expect(validatedWslRoot('other', meta.path)).resolves.toBeNull();
    expect(run).not.toHaveBeenCalled();
    const stdout = [meta.path, meta.baseRepo + '/.git', meta.baseRepo + '/.git/worktrees/d'].join('\n');
    run.mockResolvedValueOnce({ stdout: stdout.replace('example/.git', 'other/.git') });
    await expect(validatedWslRoot('d', meta.path)).resolves.toBeNull();
    run.mockResolvedValueOnce({ stdout });
    await expect(validatedWslRoot('d', meta.path)).resolves.toBe(meta.path.replaceAll('/', '\\'));
    meta.ownerStamp = { dataOwnerId: 'other' };
    await expect(validatedWslRoot('d', meta.path)).resolves.toBeNull();
  });
});
