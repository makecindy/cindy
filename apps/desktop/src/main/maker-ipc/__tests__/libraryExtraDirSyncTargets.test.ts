import { describe, expect, it, vi } from 'vitest';
import { createLibraryExtraDirSyncCoalescer, libraryExtraDirSyncTargets } from '../libraryExtraDirSyncTargets.js';

describe('in-flight Library directory synchronization', () => {
  const key = [{}, '/library', 'focused', {}, {}];

  it.each(['granted', new Error('grant failed')] as const)('only shares a matching pending result: %s', async (outcome) => {
    const sync = createLibraryExtraDirSyncCoalescer<string>();
    const start = vi.fn(async () => {
      if (outcome instanceof Error) throw outcome;
      return outcome;
    });
    const first = sync.run(key, start);
    const second = sync.run([...key], start);
    expect(second).toBe(first);
    expect(start).toHaveBeenCalledOnce();
    if (outcome instanceof Error) await expect(second).rejects.toThrow('grant failed');
    else await expect(second).resolves.toBe('granted');
    const fresh = sync.run(key, async () => 'not-granted');
    expect(fresh).not.toBe(first);
    await expect(fresh).resolves.toBe('not-granted');
  });

  it.each([
    ['owner', [{}, ...key.slice(1)]],
    ['root', [key[0], '/other-library', ...key.slice(2)]],
    ['focus', [...key.slice(0, 2), 'different', ...key.slice(3)]],
    ['focused runtime', [...key.slice(0, 3), {}, key[4]]],
    ['active runtimes', [...key, {}]],
    ['revocation', null],
  ] as const)('starts fresh work when %s changes', async (_change, nextKey) => {
    const sync = createLibraryExtraDirSyncCoalescer<string>();
    let finishNext: (result: string) => void = () => {};
    const nextResult = new Promise<string>((resolve) => { finishNext = resolve; });
    const start = vi.fn(async () => 'granted').mockReturnValueOnce(Promise.resolve('granted'))
      .mockReturnValueOnce(nextResult);
    const first = sync.run(key, start);
    const next = sync.run(nextKey, start);
    expect(next).not.toBe(first);
    expect(start).toHaveBeenCalledTimes(2);
    await first;
    if (nextKey) expect(sync.run(nextKey, start)).toBe(next);
    else expect(sync.run(null, start)).not.toBe(next);
    finishNext('granted');
    await next;
  });

  it('does not share pending work across a directory update', async () => {
    const sync = createLibraryExtraDirSyncCoalescer<string>();
    const start = vi.fn(async () => 'granted');
    const first = sync.run(key, start);
    sync.invalidate();
    const second = sync.run(key, start);
    expect(second).not.toBe(first);
    expect(start).toHaveBeenCalledTimes(2);
    await Promise.all([first, second]);
  });
});

describe('Library directory synchronization targets', () => {
  it('includes live tasks omitted by the visible active DB query without waking dormant tasks', () => {
    const rows = Array.from({ length: 2026 }, (_, i) => ({ id: `dormant-${i}`, extraDirs: '[]' }));
    const live = new Set(['archived-live', 'deleted-live', 'hidden-live']);
    expect([...libraryExtraDirSyncTargets([], live, null)]).toEqual([...live]);
    expect([...libraryExtraDirSyncTargets(rows, live, 'focused')]).toEqual([...live, 'focused']);
  });

  it('does not rewrite 2026 dormant empty tasks on a focus report', () => {
    const rows = Array.from({ length: 2026 }, (_, i) => ({ id: `task-${i}`, extraDirs: '[]' }));
    expect([...libraryExtraDirSyncTargets(rows, new Set(), null)]).toEqual([]);
    expect([...libraryExtraDirSyncTargets(rows, new Set(), 'task-10')]).toEqual(['task-10']);
  });

  it('keeps persisted old grants after restart and live runtimes that may need revocation', () => {
    const rows = [
      { id: 'old-focus', extraDirs: '["cindy-library:/old","/user"]' },
      { id: 'live', extraDirs: '[]' },
      { id: 'user-only', extraDirs: '["/user"]' },
      { id: 'empty', extraDirs: null },
    ];
    expect([...libraryExtraDirSyncTargets(rows, new Set(['live']), 'new-focus')])
      .toEqual(['old-focus', 'live', 'new-focus']);
  });

  it('does not let malformed legacy grants bypass normal cleanup', () => {
    expect([...libraryExtraDirSyncTargets([{ id: 'legacy', extraDirs: '[' }], new Set(), null)])
      .toEqual(['legacy']);
  });
});
