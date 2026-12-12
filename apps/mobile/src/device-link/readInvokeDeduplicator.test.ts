import { describe, expect, it, vi } from 'vitest';
import { createReadInvokeDeduplicator, isDeduplicatedReadInvoke } from './readInvokeDeduplicator';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('readInvokeDeduplicator', () => {
  it('marks only configured read channels as deduplicated', () => {
    expect(isDeduplicatedReadInvoke('git-context:pr-refs:list')).toBe(true);
    expect(isDeduplicatedReadInvoke('git-context:pr-status')).toBe(true);
    expect(isDeduplicatedReadInvoke('git-context:mr-status')).toBe(true);
    expect(isDeduplicatedReadInvoke('maker:get-new-maker-defaults')).toBe(true);
    expect(isDeduplicatedReadInvoke('worktree:detect-cwd')).toBe(true);
    expect(isDeduplicatedReadInvoke('maker:send')).toBe(false);
    expect(isDeduplicatedReadInvoke('maker:apply-new-maker-draft-pref')).toBe(false);
  });

  it('coalesces concurrent identical reads and serves short-ttl cache until expiry', async () => {
    let clock = 10_000;
    const dedup = createReadInvokeDeduplicator(() => clock);
    const pending = deferred<string[]>();
    const task = vi.fn(() => pending.promise);

    const first = dedup.run('host', 'git-context:pr-refs:list', ['s1'], task);
    const second = dedup.run('host', 'git-context:pr-refs:list', ['s1'], task);
    const third = dedup.run('host', 'git-context:pr-refs:list', ['s1'], task);
    expect(task).toHaveBeenCalledTimes(1);

    pending.resolve(['pr-1']);
    await expect(Promise.all([first, second, third])).resolves.toEqual([['pr-1'], ['pr-1'], ['pr-1']]);

    clock += 1_500;
    await expect(dedup.run('host', 'git-context:pr-refs:list', ['s1'], task)).resolves.toEqual(['pr-1']);
    expect(task).toHaveBeenCalledTimes(1);

    clock += 2_000;
    const refresh = vi.fn(async () => ['pr-2']);
    await expect(dedup.run('host', 'git-context:pr-refs:list', ['s1'], refresh)).resolves.toEqual(['pr-2']);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('respects noResultCache and never caches rejections', async () => {
    let clock = 20_000;
    const dedup = createReadInvokeDeduplicator(() => clock);
    const failing = vi.fn(async () => { throw new Error('boom'); });
    await expect(dedup.run('host', 'worktree:detect-cwd', [{ cwd: '/repo' }], failing)).rejects.toThrow('boom');

    const ok = vi.fn(async () => ({ repoRoot: '/repo' }));
    await expect(dedup.run('host', 'worktree:detect-cwd', [{ cwd: '/repo' }], ok)).resolves.toEqual({ repoRoot: '/repo' });
    expect(ok).toHaveBeenCalledTimes(1);

    const fresh = vi.fn(async () => ({ repoRoot: '/repo-2' }));
    await expect(
      dedup.run('host', 'worktree:detect-cwd', [{ cwd: '/repo' }], fresh, { noResultCache: true }),
    ).resolves.toEqual({ repoRoot: '/repo-2' });
    expect(fresh).toHaveBeenCalledTimes(1);
  });

  it('prevents an invalidated in-flight read from writing stale data into cache', async () => {
    let clock = 30_000;
    const dedup = createReadInvokeDeduplicator(() => clock);
    const stale = deferred<{ model: string }>();
    const first = dedup.run('host', 'maker:get-new-maker-defaults', ['codex'], () => stale.promise);

    dedup.invalidate('host', 'maker:get-new-maker-defaults');
    stale.resolve({ model: 'old' });
    await expect(first).resolves.toEqual({ model: 'old' });

    const next = vi.fn(async () => ({ model: 'new' }));
    await expect(dedup.run('host', 'maker:get-new-maker-defaults', ['codex'], next)).resolves.toEqual({ model: 'new' });
    expect(next).toHaveBeenCalledTimes(1);
  });
});
