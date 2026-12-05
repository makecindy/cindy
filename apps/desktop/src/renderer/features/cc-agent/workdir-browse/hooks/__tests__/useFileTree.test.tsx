// @vitest-environment jsdom

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type FileTreeEvent = { workdir: string; relPath: string; type?: string };
type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

const mocks = vi.hoisted(() => {
  const eventCallbacks: Array<(event: FileTreeEvent) => void> = [];
  return {
    eventCallbacks,
    fileBrowserApiFor: vi.fn(),
    isDeviceTooOldError: vi.fn(() => false),
    listDir: vi.fn(),
    readFile: vi.fn(),
    loadExpandedSet: vi.fn(
      (_workdir: string, _opts?: { showIgnoredDirs?: boolean }) => new Set<string>(),
    ),
    deviceSupportsRevealIgnoredDirs: vi.fn(
      async (): Promise<boolean | null> => true,
    ),
    /** 重连代次:测试里改这个值 + rerender 就能驱动重探。 */
    reconnectEpoch: { current: 0 },
    onFileTreeEventFor: vi.fn(
      (_deviceId: string | null | undefined, cb: (event: FileTreeEvent) => void) => {
        eventCallbacks.push(cb);
        return () => {
          const index = eventCallbacks.indexOf(cb);
          if (index >= 0) eventCallbacks.splice(index, 1);
        };
      },
    ),
    saveExpandedSet: vi.fn(),
    startWatchFor: vi.fn(async () => undefined),
    stopWatchFor: vi.fn(async () => undefined),
  };
});

vi.mock('@/lib/fileBrowserTransport', () => ({
  deviceSupportsRevealIgnoredDirs: mocks.deviceSupportsRevealIgnoredDirs,
  fileBrowserApiFor: mocks.fileBrowserApiFor,
  isDeviceTooOldError: mocks.isDeviceTooOldError,
  onFileTreeEventFor: mocks.onFileTreeEventFor,
  startWatchFor: mocks.startWatchFor,
  stopWatchFor: mocks.stopWatchFor,
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ warn: vi.fn() }),
}));

// jsdom 里没有 window.electronAPI,真实 hook 会去订阅 presence —— 用可变代次替身。
vi.mock('@/features/device-link/useDeviceLinkReconnectEpoch', () => ({
  useDeviceLinkReconnectEpoch: () => mocks.reconnectEpoch.current,
}));

vi.mock('../../lib/expandedStore', () => ({
  loadExpandedSet: mocks.loadExpandedSet,
  saveExpandedSet: mocks.saveExpandedSet,
}));

import { useFileTree, type DirEntry } from '../useFileTree';
import { useFileContent } from '../useFileContent';

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('useFileTree refresh scheduling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.eventCallbacks.length = 0;
    mocks.fileBrowserApiFor.mockReturnValue({ listDir: mocks.listDir, readFile: mocks.readFile });
    // clearAllMocks 不重置实现：用例自设的 loadExpandedSet 行为要在每个用例前复位。
    mocks.loadExpandedSet.mockImplementation(() => new Set<string>());
  });

  // PR #11392: two tabs can browse the same tree. Collapse must keep their listings
  // available without rescanning every previously opened directory (unit, real shared store).
  it('collapses the shared tree while retaining only directories used by open panes', async () => {
    const workdir = '/shared-directory-panes';
    const root = ['docs', 'src', 'other'].map(name => ({
      name, relPath: name, type: 'directory' as const, size: 0, mtimeMs: 1,
    }));
    mocks.listDir.mockImplementation(async ({ relPath }) => relPath
      ? [{ name: 'a.txt', relPath: relPath + '/a.txt', type: 'file', size: 1, mtimeMs: 1 }]
      : root);
    const docs = renderHook(() => useFileTree({ workdir, displayedDirectory: 'docs' }));
    const src = renderHook(() => useFileTree({ workdir, displayedDirectory: 'src' }));
    await waitFor(() => expect(docs.result.current.initialLoading).toBe(false));
    await act(async () => {
      for (const { relPath } of root) await docs.result.current.expandToPath(relPath, 'directory');
    });
    mocks.listDir.mockClear();
    act(() => src.result.current.collapseAll());
    expect([...docs.result.current.expanded]).toEqual(['']);
    expect(docs.result.current.entries.get('docs')?.[0].name).toBe('a.txt');
    expect(src.result.current.entries.get('src')?.[0].name).toBe('a.txt');
    expect(src.result.current.entries.has('other')).toBe(false);
    expect(mocks.listDir).not.toHaveBeenCalled();
    docs.unmount();
    act(() => src.result.current.collapseAll());
    expect(src.result.current.entries.has('docs')).toBe(false);
    src.unmount();
  });

  // PR #11392, unit: releasing a hidden consumer must not stop a visible
  // sibling. The final release must also cancel any queued trailing read.
  it('lets only visible tabs own a shared remote directory read', async () => {
    const pending = deferred<readonly DirEntry[]>();
    mocks.listDir.mockImplementationOnce(() => pending.promise).mockResolvedValue([]);
    const opts = { workdir: '/shared-visible', remoteHostId: 'ssh' };
    const first = renderHook(({ enabled }) => useFileTree({ ...opts, enabled }), { initialProps: { enabled: true } });
    const second = renderHook(({ enabled }) => useFileTree({ ...opts, enabled }), { initialProps: { enabled: true } });
    expect(mocks.listDir).toHaveBeenCalledTimes(1);
    first.rerender({ enabled: false });
    expect(mocks.stopWatchFor).not.toHaveBeenCalled();
    let refresh!: Promise<void>;
    act(() => { refresh = second.result.current.refresh(); });
    second.rerender({ enabled: false });
    expect(mocks.stopWatchFor).toHaveBeenCalledTimes(1);
    await act(async () => { pending.resolve([]); await refresh; });
    expect(mocks.listDir).toHaveBeenCalledTimes(1);
    first.rerender({ enabled: true });
    await waitFor(() => expect(first.result.current.initialLoading).toBe(false));
    second.rerender({ enabled: true });
    expect(mocks.listDir).toHaveBeenCalledTimes(2);
    first.unmount();
    second.unmount();
  });

  // #11392, unit: two retained tabs swap in the same React commit while the root
  // is loading. Sequential mounts miss the outgoing cleanup disposing the incoming reader.
  it('hands a pending directory read to the next visible tab in the same commit', async () => {
    const pending = deferred<readonly DirEntry[]>();
    const fresh: DirEntry[] = [{ name: 'new.md', relPath: 'new.md', type: 'file', size: 1, mtimeMs: 2 }];
    mocks.listDir.mockImplementationOnce(() => pending.promise).mockResolvedValue(fresh);
    const options = { workdir: '/tab-handoff', remoteHostId: 'ssh' };
    const view = renderHook(({ tab, extra }: { tab: string | null; extra: boolean }) => {
      useFileTree({ ...options, enabled: tab === 'first' });
      const second = useFileTree({ ...options, enabled: tab === 'second' });
      useFileTree({ ...options, enabled: extra });
      return second;
    }, { initialProps: { tab: 'first' as string | null, extra: false } });
    view.rerender({ tab: 'second', extra: false });
    view.rerender({ tab: 'second', extra: true });
    expect(mocks.startWatchFor).toHaveBeenCalledTimes(1);
    expect(mocks.stopWatchFor).not.toHaveBeenCalled();
    expect(mocks.listDir).toHaveBeenCalledTimes(1);

    view.rerender({ tab: null, extra: false });
    expect(mocks.stopWatchFor).toHaveBeenCalledTimes(1);
    view.rerender({ tab: 'second', extra: false });
    await waitFor(() => expect(view.result.current.entries.get('')).toEqual(fresh));
    await act(async () => { pending.resolve([]); });
    expect(view.result.current.entries.get('')).toEqual(fresh);
    expect(mocks.listDir).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  // #11392, unit: the old content cache survived the last directory watcher.
  // No event is delivered for edits made after the last watcher stops.
  it('revalidates text and sibling cache entries after a gap in workdir watching', async () => {
    const workdir = '/watch-gap';
    let version = 'old';
    mocks.listDir.mockResolvedValue([]);
    mocks.readFile.mockImplementation(async ({ relPath }) => ({ ok: true,
      data: { relPath, content: version, size: 3, mtimeMs: 1, truncated: false } }));
    const view = renderHook(({ file, visible }) => {
      useFileTree({ workdir, enabled: visible });
      return useFileContent(workdir, file, null, null, visible);
    }, { initialProps: { file: 'other.txt', visible: true } });
    await waitFor(() => expect(view.result.current.content).toMatchObject({ content: 'old' }));
    view.rerender({ file: 'open.txt', visible: true });
    await waitFor(() => expect(view.result.current.content).toMatchObject({ relPath: 'open.txt', content: 'old' }));
    const otherWatcher = renderHook(() => useFileTree({ workdir }));
    mocks.readFile.mockClear();
    view.rerender({ file: 'open.txt', visible: false });
    view.rerender({ file: 'open.txt', visible: true });
    expect(mocks.readFile).not.toHaveBeenCalled();
    otherWatcher.unmount();
    view.rerender({ file: 'open.txt', visible: false });
    version = 'new';
    view.rerender({ file: 'open.txt', visible: true });
    await waitFor(() => expect(view.result.current.content).toMatchObject({ content: 'new' }));
    expect(mocks.readFile).toHaveBeenCalledTimes(1);
    view.rerender({ file: 'other.txt', visible: true });
    await waitFor(() => expect(view.result.current.content).toMatchObject({ relPath: 'other.txt', content: 'new' }));
    view.unmount();
  });

  // #11392, unit: a renamed ancestor or a missing-path read must invalidate the
  // visible directory, including previously cached nested entries.
  it.each(['parent event', 'missing path'])('drops stale directory listings after a %s', async (signal) => {
    const workdir = '/directory-removal-' + signal;
    const folder: DirEntry = { name: 'docs', relPath: 'docs', type: 'directory', size: 0, mtimeMs: 1 };
    const nested: DirEntry = { ...folder, name: 'draft', relPath: 'docs/draft' };
    const item: DirEntry = { ...folder, type: 'file', name: 'a.txt', relPath: 'docs/draft/a.txt' };
    let deleted = false;
    mocks.listDir.mockImplementation(async ({ relPath }) => {
      if (!relPath) return deleted && signal === 'parent event' ? [] : [folder];
      if (deleted && signal === 'missing path') throw Object.assign(new Error('directory gone'), { code: 'ENOENT' });
      return relPath === 'docs' ? [nested] : [item];
    });
    const view = renderHook(() => useFileTree({ workdir, displayedDirectory: 'docs/draft' }));
    await waitFor(() => expect(view.result.current.entries.get('docs/draft')).toEqual([item]));
    deleted = true;
    if (signal === 'parent event') {
      act(() => { for (const cb of mocks.eventCallbacks) cb({ workdir, relPath: 'docs', type: 'unlinkDir' }); });
    } else {
      await act(async () => { await view.result.current.refresh(); });
    }
    await waitFor(() => expect(view.result.current.entries.has('docs/draft')).toBe(false));
    expect(view.result.current.loadError).toBeNull();
    view.unmount();
  });

  // PR #11392: a cached child can finish refreshing after its root failed. Only
  // a successful root read should clear the error. Existing tests use the opposite order.
  it('keeps a root error after a child succeeds and reloads both on retry', async () => {
    const folder: DirEntry = { name: 'docs', relPath: 'docs', type: 'directory', size: 0, mtimeMs: 1 };
    const file: DirEntry = { name: 'readme.md', relPath: 'docs/readme.md', type: 'file', size: 1, mtimeMs: 1 };
    mocks.listDir.mockImplementation(async ({ relPath }) => relPath ? [file] : [folder]);
    const view = renderHook(() => useFileTree({ workdir: '/retry-visible-folder', displayedDirectory: 'docs' }));
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));
    await act(async () => { await view.result.current.expandToPath('docs', 'directory'); });

    const child = deferred<readonly DirEntry[]>();
    mocks.listDir.mockImplementation(({ relPath }) => relPath ? child.promise : Promise.reject(new Error('offline')));
    let refresh!: Promise<void>;
    act(() => { refresh = view.result.current.refresh(); });
    await waitFor(() => expect(view.result.current.loadError).toBe('load-failed'));
    await act(async () => { child.resolve([file]); await refresh; });
    expect(view.result.current.loadError).toBe('load-failed');

    mocks.listDir.mockClear().mockImplementation(async ({ relPath }) =>
      relPath ? [{ ...file, size: 2 }] : [folder]);
    await act(async () => { await view.result.current.refresh(); });
    expect(mocks.listDir.mock.calls.map(([args]) => args.relPath).sort()).toEqual(['', 'docs']);
    expect(view.result.current.loadError).toBeNull();
    expect(view.result.current.entries.get('docs')?.[0].size).toBe(2);
    view.unmount();
  });

  // #8422: restored folders previously started all directory IPCs at once.
  // Unit through the real hook: bounded outstanding reads, complete final tree,
  // and no queued reads after leaving. Existing tests restore only a few folders.
  // Assert the eight-read budget and single-slot refill, not merely < all 13 reads.
  it.each([false, true])('bounds restored reads and cancels pending restore on unmount=%s', async (leave) => {
    const folders: DirEntry[] = Array.from({ length: 12 }, (_, i) => ({
      name: `pkg${i}`, relPath: `pkg${i}`, type: 'directory', size: 0, mtimeMs: 1,
    }));
    mocks.loadExpandedSet.mockReturnValue(new Set(folders.map((e) => e.relPath)));
    const pending: Array<{ path: string; request: Deferred<readonly DirEntry[]> }> = [];
    let active = 0;
    let peak = 0;
    mocks.listDir.mockImplementation(({ relPath }: { relPath: string }) => {
      const request = deferred<readonly DirEntry[]>();
      pending.push({ path: relPath, request });
      peak = Math.max(peak, ++active);
      return request.promise.finally(() => { active--; });
    });
    const view = renderHook(() => useFileTree({ workdir: `/restore-budget-${leave}` }));
    expect(pending[0].path).toBe('');
    expect(pending).toHaveLength(8);
    const startedBeforeLeaving = pending.length;
    if (leave) view.unmount();
    await act(async () => {
      pending[0].request.resolve(folders);
    });
    expect(pending).toHaveLength(leave ? startedBeforeLeaving : startedBeforeLeaving + 1);
    expect(active).toBe(leave ? 7 : 8);
    for (let i = 1; i < pending.length; i++) {
      await act(async () => {
        const { path: relPath, request } = pending[i];
        request.resolve(relPath === '' ? folders : []);
      });
    }
    expect(peak).toBeLessThanOrEqual(8);
    expect(active).toBe(0);
    if (leave) {
      expect(pending).toHaveLength(startedBeforeLeaving);
    } else {
      expect(view.result.current.entries.size).toBe(folders.length + 1);
      expect(view.result.current.loadingPaths.size).toBe(0);
      expect(view.result.current.initialLoading).toBe(false);
      view.unmount();
    }
  });

  // Focus recovery calls the public refresh while remote reads are outstanding.
  // Unit gap: queued restores must not start twice, while reads begun before
  // focus still need fresh data. Nine folders leave one queued after root settles.
  // Once a slot is free, the root retry must precede that untouched backlog.
  it.each([false, true])('shares the restore budget with focus refresh and unmount=%s', async (leave) => {
    const folders: DirEntry[] = Array.from({ length: 9 }, (_, i) => ({
      name: `pkg${i}`, relPath: `pkg${i}`, type: 'directory', size: 0, mtimeMs: 1,
    }));
    mocks.loadExpandedSet.mockReturnValue(new Set(folders.map((e) => e.relPath)));
    const pending: Array<{ path: string; phase: number; request: Deferred<readonly DirEntry[]> }> = [];
    let phase = 0;
    let active = 0;
    let peak = 0;
    mocks.listDir.mockImplementation(({ relPath }: { relPath: string }) => {
      const request = deferred<readonly DirEntry[]>();
      pending.push({ path: relPath, phase, request });
      peak = Math.max(peak, ++active);
      return request.promise.finally(() => { active--; });
    });
    const view = renderHook(() => useFileTree({ workdir: `/focus-restore-${leave}`, remoteHostId: 'test-remote' }));
    await act(async () => { pending[0].request.resolve(folders); });
    expect(pending).toHaveLength(9);
    phase = 1;
    let refreshed!: Promise<void[]>;
    act(() => {
      refreshed = Promise.all([view.result.current.refresh(), view.result.current.refresh()]);
    });
    expect(peak).toBeLessThanOrEqual(8);
    expect(pending).toHaveLength(9);
    if (leave) view.unmount();
    for (let i = 1; i < pending.length; i++) {
      await act(async () => {
        const item = pending[i];
        const entry: DirEntry = {
          name: `phase-${item.phase}.md`, relPath: `${item.path ? item.path + '/' : ''}phase-${item.phase}.md`,
          type: 'file', size: 1, mtimeMs: item.phase,
        };
        item.request.resolve(item.path === '' ? [...folders, entry] : [entry]);
      });
      if (!leave && pending[i].path === 'pkg0' && pending[i].phase === 1) {
        expect(pending.at(-1)?.path).toBe('');
        expect(pending.some((item) => item.path === 'pkg8')).toBe(false);
      }
    }
    await act(async () => { await refreshed; });
    expect(peak).toBeLessThanOrEqual(8);
    expect(active).toBe(0);
    expect(pending.filter((p) => p.path === '')).toHaveLength(leave ? 1 : 2);
    expect(pending.filter((p) => p.path === 'pkg8')).toHaveLength(leave ? 0 : 1);
    if (!leave) {
      expect(pending).toHaveLength(19);
      expect(view.result.current.entries.size).toBe(10);
      for (const folder of folders) {
        expect(view.result.current.entries.get(folder.relPath)?.[0].name).toBe('phase-1.md');
      }
      expect(view.result.current.entries.get('')?.at(-1)?.name).toBe('phase-1.md');
      expect(view.result.current.loadingPaths.size).toBe(0);
      expect(view.result.current.initialLoading).toBe(false);
      view.unmount();
    }
  });

  it('limits a directory refresh to one trailing scan during a watcher storm', async () => {
    const entries: readonly DirEntry[] = [
      { name: 'src', relPath: 'src', type: 'directory', size: 0, mtimeMs: 1 },
    ];
    const pending: Array<Deferred<readonly DirEntry[]>> = [];
    mocks.listDir.mockImplementation(() => {
      if (mocks.listDir.mock.calls.length === 1) return Promise.resolve(entries);
      const request = deferred<readonly DirEntry[]>();
      pending.push(request);
      return request.promise;
    });

    const view = renderHook(() => useFileTree({ workdir: '/workdir' }));
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));
    expect(mocks.listDir).toHaveBeenCalledTimes(1);
    const emitEvent = mocks.eventCallbacks[0];
    expect(emitEvent).toBeDefined();

    await act(async () => {
      emitEvent({ workdir: '/workdir', relPath: 'first.md' });
      await new Promise((resolve) => setTimeout(resolve, 70));
    });
    expect(mocks.listDir).toHaveBeenCalledTimes(2);

    await act(async () => {
      emitEvent({ workdir: '/workdir', relPath: 'second.md' });
      await new Promise((resolve) => setTimeout(resolve, 70));
    });
    pending[0].resolve(entries);
    await waitFor(() => expect(mocks.listDir).toHaveBeenCalledTimes(3));

    await act(async () => {
      for (let i = 0; i < 10; i += 1) {
        emitEvent({ workdir: '/workdir', relPath: `storm-${i}.md` });
      }
      await new Promise((resolve) => setTimeout(resolve, 70));
    });
    expect(mocks.listDir).toHaveBeenCalledTimes(3);

    await act(async () => {
      pending[1].resolve(entries);
      await Promise.resolve();
    });
    await waitFor(() => expect(view.result.current.loadingPaths.size).toBe(0));
    expect(mocks.listDir).toHaveBeenCalledTimes(3);

    view.unmount();
  });

  // #10863: a native watcher reports the physical target, leaving an expanded
  // alias stale. Unit tier through the real hook, with POSIX wire paths and a
  // synthetic event batch; verify visible content and no unrelated IPC reads.
  it('refreshes cached aliases on target changes and retargets without scanning unrelated folders', async () => {
    const root: DirEntry[] = [
      { name: 'alias', relPath: 'alias', type: 'directory', size: 0, mtimeMs: 1, symlinkTarget: 'documents' },
      { name: 'other', relPath: 'other', type: 'directory', size: 0, mtimeMs: 1 },
    ];
    mocks.loadExpandedSet.mockReturnValue(new Set(['alias', 'other']));
    let updated = false;
    mocks.listDir.mockImplementation(async ({ relPath }: { relPath: string }) => {
      if (relPath === '') return root;
      return updated && relPath === 'alias'
        ? [{ name: 'new.md', relPath: 'alias/new.md', type: 'file', size: 1, mtimeMs: 2 }]
        : [];
    });
    const view = renderHook(() => useFileTree({ workdir: '/alias-events' }));
    await waitFor(() => expect(view.result.current.entries.has('other')).toBe(true));
    const emit = mocks.eventCallbacks[0];
    vi.useFakeTimers();
    try {
      mocks.listDir.mockClear();
      updated = true;
      await act(async () => {
        emit({ workdir: '/alias-events', relPath: 'unrelated/file.md' });
        emit({ workdir: '/alias-events', relPath: 'documents/new.md' });
        emit({ workdir: '/alias-events', relPath: 'documents/new.md' });
        await vi.advanceTimersByTimeAsync(70);
      });
      expect(mocks.listDir.mock.calls.map(([p]) => p.relPath)).toEqual(['alias']);
      expect(view.result.current.entries.get('alias')?.[0]?.relPath).toBe('alias/new.md');
      mocks.listDir.mockClear();
      await act(async () => {
        emit({ workdir: '/alias-events', relPath: 'alias' });
        await vi.advanceTimersByTimeAsync(70);
      });
      expect(mocks.listDir.mock.calls.map(([p]) => p.relPath).sort()).toEqual(['', 'alias']);
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  // #10882 review; unit through production hooks. Existing alias tests only
  // change target contents, never the link identity with identical entry names.
  it.each(['watcher', 'manual refresh', 'root event after collapse'])('replaces alias mappings and descendant content after retarget via %s', async (source) => {
    const workdir = '/alias-retarget';
    const collapsed = source === 'root event after collapse';
    let target = 'a';
    let added = false;
    mocks.loadExpandedSet.mockReturnValue(new Set(['alias']));
    mocks.listDir.mockImplementation(async ({ relPath }: { relPath: string }) => relPath === ''
      ? [{ name: 'alias', relPath: 'alias', type: 'directory', size: 0, mtimeMs: 1, symlinkTarget: target }]
      : added ? [{ name: 'added.md', relPath: 'alias/added.md', type: 'file', size: 1, mtimeMs: 1 }] : []);
    mocks.readFile.mockImplementation(async ({ relPath }: { relPath: string }) => ({
      ok: true, data: { relPath, content: target, size: 1, mtimeMs: 1, truncated: false },
    }));
    const view = renderHook(({ file }) => ({
      tree: useFileTree({ workdir, displayedDirectory: collapsed ? 'alias' : undefined }),
      content: useFileContent(workdir, file).content,
    }), { initialProps: { file: 'alias/note.md' } });
    try {
      await waitFor(() => expect(view.result.current.content).toMatchObject({ content: 'a' }));
      view.rerender({ file: 'alias/second.md' });
      await waitFor(() => expect(view.result.current.content).toMatchObject({ relPath: 'alias/second.md' }));
      if (collapsed) act(() => view.result.current.tree.collapseAll());
      target = 'b';
      await act(async () => {
        if (source === 'manual refresh') await view.result.current.tree.refresh();
        else for (const cb of [...mocks.eventCallbacks]) cb({ workdir, relPath: collapsed ? 'sibling.md' : 'alias', type: 'change' });
      });
      await waitFor(() => expect(view.result.current.content).toMatchObject({ content: 'b' }));
      expect(view.result.current.tree.entries.has('alias')).toBe(true);
      view.rerender({ file: 'alias/note.md' });
      await waitFor(() => expect(view.result.current.content).toMatchObject({ content: 'b' }));
      await act(async () => { await view.result.current.tree.refresh(); });
      expect(view.result.current.tree.entries.get('')?.[0].symlinkTarget).toBe('b');
      vi.useFakeTimers();
      added = true;
      await act(async () => {
        for (const cb of [...mocks.eventCallbacks]) cb({ workdir, relPath: 'b/added.md', type: 'add' });
        await vi.advanceTimersByTimeAsync(70);
      });
      expect(view.result.current.tree.entries.get('alias')?.[0].relPath).toBe('alias/added.md');
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  // Same retarget bug, distinct race: a pre-retarget read completing late must
  // not overwrite the fresh preview or reinsert its old bytes into the LRU.
  it('discards a stale initial read after an ancestor changes target', async () => {
    const workdir = '/alias-retarget-race';
    mocks.listDir.mockResolvedValue([]);
    const old = deferred<unknown>();
    const response = (content: string, relPath = 'alias/note.md') => ({
      ok: true, data: { content, relPath, size: 1, mtimeMs: 1, truncated: false },
    });
    mocks.readFile.mockImplementation(async ({ relPath }: { relPath: string }) => response('B', relPath));
    mocks.readFile.mockImplementationOnce(() => old.promise);
    const view = renderHook(({ file }) => useFileContent(workdir, file),
      { initialProps: { file: 'alias/note.md' } });
    try {
      await act(async () => {
        for (const cb of [...mocks.eventCallbacks]) cb({ workdir, relPath: 'alias', type: 'change' });
      });
      expect(view.result.current.content).toMatchObject({ content: 'B' });
      await act(async () => { old.resolve(response('A')); });
      expect(view.result.current.content).toMatchObject({ content: 'B' });
      view.rerender({ file: 'other.md' });
      await waitFor(() => expect(view.result.current.content).toMatchObject({ relPath: 'other.md' }));
      view.rerender({ file: 'alias/note.md' });
      await waitFor(() => expect(view.result.current.content).toMatchObject({ content: 'B' }));
    } finally { view.unmount(); }
  });

  // #11392, unit: a watch event supersedes the new file's first read while the
  // previous video's replacement is still downloading, including on a return visit.
  it('reads the selected file independently of a previous video transfer', async () => {
    const workdir = '/remote-file-handoff';
    const video = 'clip.mp4';
    const note = 'notes.md';
    const copy = (revision: number) => ({ ok: true, cachePath: `/cache/clip-${revision}.mp4` });
    const noteResult = (content: string) => ({
      ok: true, data: { relPath: note, content, size: content.length, mtimeMs: 1, truncated: false },
    });
    const previousTransfer = deferred<ReturnType<typeof copy>>();
    const firstNoteRead = deferred<ReturnType<typeof noteResult>>();
    const readNote = vi.fn().mockReturnValueOnce(firstNoteRead.promise).mockResolvedValue(noteResult('latest note'));
    let videoRevision = 1;
    const fetchRemote = vi.fn(({ mtimeMs }: { mtimeMs: number }) =>
      mtimeMs === 2 ? previousTransfer.promise : Promise.resolve(copy(mtimeMs)));
    vi.stubGlobal('electronAPI', { fileBrowser: { fetchRemote, onTransferProgress: () => () => {}, cachePut: vi.fn() } });
    mocks.readFile.mockImplementation(({ relPath }) => relPath === video ? { ok: false, code: 'BINARY_FILE' } : readNote());
    mocks.fileBrowserApiFor.mockReturnValue({
      readFile: mocks.readFile,
      stat: async () => ({ relPath: video, type: 'file', size: 4096, mtimeMs: videoRevision }),
    });
    const notify = (relPath: string) => {
      for (const cb of mocks.eventCallbacks) cb({ workdir, relPath, type: 'change' });
    };
    const view = renderHook(({ file }) => useFileContent(workdir, file, 'ssh'), { initialProps: { file: video } });
    try {
      await waitFor(() => expect(view.result.current.content).toMatchObject({ cachePath: copy(1).cachePath }));
      videoRevision = 2;
      await act(async () => { notify(video); });
      expect(view.result.current.content).toMatchObject({ cachePath: copy(1).cachePath, progress: { kind: 'fetching' } });
      await act(async () => { notify(video); });

      view.rerender({ file: note });
      expect(readNote).toHaveBeenCalledTimes(1);
      await act(async () => { notify(note); notify(note); });
      expect(view.result.current.content).toMatchObject({ kind: 'text', relPath: note, content: 'latest note' });
      expect(readNote).toHaveBeenCalledTimes(2);
      await act(async () => { firstNoteRead.resolve(noteResult('obsolete note')); });
      expect(view.result.current.content).toMatchObject({ content: 'latest note' });

      videoRevision = 3;
      view.rerender({ file: video });
      await waitFor(() => expect(view.result.current.content).toMatchObject({ cachePath: copy(3).cachePath }));
      videoRevision = 4;
      await act(async () => { notify(video); });
      expect(view.result.current.content).toMatchObject({ cachePath: copy(4).cachePath });
      const reads = mocks.readFile.mock.calls.length;
      await act(async () => { previousTransfer.resolve(copy(2)); });
      expect(view.result.current.content).toMatchObject({ cachePath: copy(4).cachePath });
      expect(mocks.readFile).toHaveBeenCalledTimes(reads);
      expect(mocks.onFileTreeEventFor).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
      vi.unstubAllGlobals();
    }
  });

  // #10882 review follow-up: superseding an initial binary/error read used to
  // discard both results without reaching the normal stat/error terminal state.
  it.each(['BINARY_FILE', 'READ_FAILED'])('finishes initial %s loading after a directory event', async (code) => {
    const workdir = `/alias-initial-${code}`;
    const initial = deferred<unknown>();
    mocks.readFile.mockResolvedValue({ ok: false, code, message: 'read failed' });
    mocks.readFile.mockImplementationOnce(() => initial.promise);
    const stat = vi.fn(async () => ({ relPath: 'alias/image.png', type: 'file', size: 1, mtimeMs: 1 }));
    mocks.fileBrowserApiFor.mockReturnValue({ readFile: mocks.readFile, stat });
    const view = renderHook(() => useFileContent(workdir, 'alias/image.png'));
    try {
      await act(async () => {
        for (const cb of [...mocks.eventCallbacks]) cb({ workdir, relPath: 'alias', type: 'change' });
        initial.resolve({ ok: false, code });
      });
      await waitFor(() => expect(view.result.current.content.kind).toBe(code === 'BINARY_FILE' ? 'binary' : 'error'));
      if (code === 'BINARY_FILE') expect(view.result.current.content).toMatchObject({ stat: { relPath: 'alias/image.png' } });
    } finally { view.unmount(); }
  });

  // 测试价值
  // - 生产入口与可观察结果：右侧栏本地图片预览在页签隐藏再显示时不进入 loading，
  //   ImagePreview 与其 viewer-local 标注编辑器保持挂载。
  // - Bug／规则依据：#11952 follow-up review PRRT_kwDOTgdRUs7AK-T8。
  // - 现有覆盖缺口：useFileContent 只覆盖视频 resume 保留，图片重校验仍替换为 loading。
  // - 最小失败输入：binary 图片 -> visible=false -> visible=true；修复前 content.kind 变 loading。
  // - tier：unit；复用现有 jsdom renderHook，单独运行低于 5s。
  it('retains a displayed image across visibility revalidation', async () => {
    const workdir = '/image-visibility-revalidation';
    const relPath = 'photo.png';
    const stat = { relPath, type: 'file' as const, size: 12, mtimeMs: 7 };
    const readFile = vi.fn(async () => ({ ok: false, code: 'BINARY_FILE', message: 'binary' }));
    const statFn = vi.fn(async () => stat);
    mocks.fileBrowserApiFor.mockReturnValue({ readFile, stat: statFn });
    const view = renderHook(
      ({ visible }) => useFileContent(workdir, relPath, null, null, visible),
      { initialProps: { visible: true } },
    );
    try {
      await waitFor(() => expect(view.result.current.content).toMatchObject({ kind: 'binary', stat }));
      view.rerender({ visible: false });
      view.rerender({ visible: true });
      expect(view.result.current.content.kind).toBe('binary');
      await waitFor(() => expect(view.result.current.content).toMatchObject({ kind: 'binary', stat }));
      expect(readFile).toHaveBeenCalledTimes(2);
      expect(statFn).toHaveBeenCalledTimes(2);
    } finally {
      view.unmount();
    }
  });

  // Same #10863 event chain: tree refresh alone cannot invalidate preview LRU.
  // Unit through both real hooks; target-path changes must refresh the current
  // alias and evict a previously opened alias while another file is selected.
  it('refreshes alias previews and invalidates alias content cached while another file is open', async () => {
    const workdir = '/alias-content-events';
    mocks.listDir.mockResolvedValue([
      { name: 'alias', relPath: 'alias', type: 'directory', size: 0, mtimeMs: 1, symlinkTarget: 'documents' },
    ]);
    let text = 'initial';
    mocks.readFile.mockImplementation(async ({ relPath }: { relPath: string }) => ({
      ok: true, data: { relPath, content: text, size: text.length, mtimeMs: 1, truncated: false },
    }));
    const view = renderHook(({ file }) => {
      useFileTree({ workdir });
      return useFileContent(workdir, file);
    }, { initialProps: { file: 'alias/note.md' } });
    try {
      await waitFor(() => expect(view.result.current.content).toMatchObject({ kind: 'text', content: 'initial' }));
      text = 'live';
      await act(async () => {
        for (const cb of [...mocks.eventCallbacks]) cb({ workdir, relPath: 'documents/note.md', type: 'change' });
      });
      expect(view.result.current.content).toMatchObject({ kind: 'text', content: 'live', relPath: 'alias/note.md' });
      view.rerender({ file: 'other.md' });
      await waitFor(() => expect(view.result.current.content).toMatchObject({ relPath: 'other.md' }));
      text = 'while-away';
      await act(async () => {
        for (const cb of [...mocks.eventCallbacks]) cb({ workdir, relPath: 'documents/note.md', type: 'change' });
      });
      view.rerender({ file: 'alias/note.md' });
      await waitFor(() => expect(view.result.current.content).toMatchObject({ content: 'while-away' }));
    } finally {
      view.unmount();
    }
  });
});

/**
 * 「显示被忽略的目录」开关:作为 store key 的一部分,不同取值必须拿到各自
 * 的 store 与 listDir / watch 参数,不能互相污染。
 */
describe('useFileTree showIgnoredDirs option', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.eventCallbacks.length = 0;
    mocks.listDir.mockResolvedValue([]);
    mocks.fileBrowserApiFor.mockReturnValue({ listDir: mocks.listDir });
    // clearAllMocks 不重置实现：用例自设的 loadExpandedSet 行为要在每个用例前复位。
    mocks.loadExpandedSet.mockImplementation(() => new Set<string>());
  });

  it('listDir / startWatch 带上开关值', async () => {
    const view = renderHook(() =>
      useFileTree({ workdir: '/workdir-reveal', showIgnoredDirs: true }),
    );
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));
    expect(mocks.listDir).toHaveBeenCalledWith(
      expect.objectContaining({ workdir: '/workdir-reveal', showIgnoredDirs: true }),
    );
    expect(mocks.startWatchFor).toHaveBeenCalledWith(
      null,
      expect.objectContaining({ workdir: '/workdir-reveal', showIgnoredDirs: true }),
    );
    view.unmount();
  });

  it('开关不同 = 两份独立 store(互不共用 entries)', async () => {
    const hidden = renderHook(() => useFileTree({ workdir: '/workdir-split' }));
    const revealed = renderHook(() =>
      useFileTree({ workdir: '/workdir-split', showIgnoredDirs: true }),
    );
    await waitFor(() => expect(hidden.result.current.initialLoading).toBe(false));
    await waitFor(() => expect(revealed.result.current.initialLoading).toBe(false));
    // 两个 store 各自拉了一次根目录。
    expect(mocks.listDir).toHaveBeenCalledTimes(2);
    expect(
      mocks.listDir.mock.calls.map((c) => c[0].showIgnoredDirs),
    ).toEqual([false, true]);
    hidden.unmount();
    revealed.unmount();
  });

  /**
   * 展开态持久化同样按开关分片:否则放行态展开过 node_modules / Library 后切回
   * 隐藏态,init 会把它们当"已展开"并行 listDir(评审 P2)。
   */
  it('expanded 持久化按开关分片读取', async () => {
    const hidden = renderHook(() => useFileTree({ workdir: '/workdir-scope' }));
    await waitFor(() => expect(hidden.result.current.initialLoading).toBe(false));
    expect(mocks.loadExpandedSet).toHaveBeenCalledWith('/workdir-scope', {
      showIgnoredDirs: false,
    });
    hidden.unmount();

    const revealed = renderHook(() =>
      useFileTree({ workdir: '/workdir-scope', showIgnoredDirs: true }),
    );
    await waitFor(() => expect(revealed.result.current.initialLoading).toBe(false));
    expect(mocks.loadExpandedSet).toHaveBeenCalledWith('/workdir-scope', {
      showIgnoredDirs: true,
    });
    revealed.unmount();
  });

  /**
   * 切开关会换一份 store。新 store 若从空快照 + initialLoading 起步，FileTreeView
   * 会把整树替换成空白占位（本地 <300ms 连 spinner 都没有），视觉上闪一下；
   * 「刷新」按钮原地 refetch 所以不闪。新 store 必须继承兄弟 store 的整棵可见树，
   * 等新 matcher 的数据回来再整体替换（不是只借根列表，见下一条）。
   */
  it('切开关继承整棵可见树，不回到 initialLoading 空白', async () => {
    const hiddenEntries: readonly DirEntry[] = [
      { name: 'src', relPath: 'src', type: 'directory', size: 0, mtimeMs: 1 },
    ];
    const revealedEntries: readonly DirEntry[] = [
      { name: 'node_modules', relPath: 'node_modules', type: 'directory', size: 0, mtimeMs: 1 },
      { name: 'src', relPath: 'src', type: 'directory', size: 0, mtimeMs: 1 },
    ];
    // 切开关后钩住新 matcher 的 listDir：验证“数据还没回来”的那一帧。
    const pending = deferred<readonly DirEntry[]>();
    mocks.listDir.mockImplementation((args: { showIgnoredDirs?: boolean }) =>
      args.showIgnoredDirs ? pending.promise : Promise.resolve(hiddenEntries),
    );

    const view = renderHook(
      ({ reveal }: { reveal: boolean }) =>
        useFileTree({ workdir: '/workdir-seed', showIgnoredDirs: reveal }),
      { initialProps: { reveal: false } },
    );
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));
    expect(view.result.current.entries.get('')).toEqual(hiddenEntries);

    await act(async () => {
      view.rerender({ reveal: true });
    });
    // 新 matcher 的数据尚未回来：这一帧就该有 seed 的旧树且不在 loading。
    expect(view.result.current.initialLoading).toBe(false);
    expect(view.result.current.entries.get('')).toEqual(hiddenEntries);

    await act(async () => {
      pending.resolve(revealedEntries);
      await Promise.resolve();
    });
    await waitFor(() => expect(view.result.current.entries.get('')).toEqual(revealedEntries));

    view.unmount();
  });

  /**
   * 关开关的首帧就要滤掉内置忽略目录:慢通道下不能等新 matcher 的数据回来,
   * 否则「开关关了却还看得见 node_modules」会持续数秒。子树缓存与展开集合不
   * 动(父行不在根列表里 → 整棵子树同帧不可达,与「一次性消失」一致)。
   */
  it('关开关首帧就滤掉被忽略目录,不等新数据', async () => {
    const revealedRoot: readonly DirEntry[] = [
      { name: 'src', relPath: 'src', type: 'directory', size: 0, mtimeMs: 1 },
      { name: 'node_modules', relPath: 'node_modules', type: 'directory', size: 0, mtimeMs: 1 },
      // 大小写变体：matcher 的 ignorecase 默认让 BUILD 与 build 同义，首帧也该滤掉。
      { name: 'BUILD', relPath: 'BUILD', type: 'directory', size: 0, mtimeMs: 1 },
      { name: 'README.md', relPath: 'README.md', type: 'file', size: 10, mtimeMs: 1 },
    ];
    const pendingRoot = deferred<readonly DirEntry[]>();
    mocks.listDir.mockImplementation((args: { showIgnoredDirs?: boolean }) =>
      args.showIgnoredDirs ? Promise.resolve(revealedRoot) : pendingRoot.promise,
    );

    const view = renderHook(
      ({ reveal }: { reveal: boolean }) =>
        useFileTree({ workdir: '/workdir-seed-filter', showIgnoredDirs: reveal }),
      { initialProps: { reveal: true } },
    );
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));

    await act(async () => {
      view.rerender({ reveal: false });
    });

    // 数据还没回来,但被忽略目录已不在根列表;其余行照旧。
    expect(view.result.current.entries.get('')?.map((e) => e.name)).toEqual(['src', 'README.md']);

    view.unmount();
  });

  /**
   * 关开关的消失动作必须是一次性的：过渡期（hidden 数据还没回来）树保持不动
   * —— 展开态与子树缓存都还在 —— 而不是先丢子行再丢父行（那是「从最子级逐级
   * 折叠」）；被忽略的一级目录行由首帧过滤直接拿掉（见上一条），剩下的部分等
   * root 数据回来整体替换，并把借来的 reveal-only 展开位剪掉：hidden 树下
   * node_modules 已不在 root 列表里，留着会随下次操作写进 hidden scope 的
   * localStorage，下次启动白发一批 listDir。
   */
  it('关开关整树保持到数据回来，再一次性替换并剪掉 reveal-only 展开位', async () => {
    const revealedRoot: readonly DirEntry[] = [
      { name: 'src', relPath: 'src', type: 'directory', size: 0, mtimeMs: 1 },
      { name: 'node_modules', relPath: 'node_modules', type: 'directory', size: 0, mtimeMs: 1 },
    ];
    const revealedChild: readonly DirEntry[] = [
      { name: 'pkg', relPath: 'node_modules/pkg', type: 'directory', size: 0, mtimeMs: 1 },
    ];
    const hiddenRoot: readonly DirEntry[] = [
      { name: 'src', relPath: 'src', type: 'directory', size: 0, mtimeMs: 1 },
    ];
    mocks.listDir.mockImplementation((args: { relPath?: string; showIgnoredDirs?: boolean }) => {
      if (args.showIgnoredDirs) {
        return Promise.resolve(args.relPath === 'node_modules' ? revealedChild : revealedRoot);
      }
      return Promise.resolve(hiddenRoot);
    });

    const view = renderHook(
      ({ reveal }: { reveal: boolean }) =>
        useFileTree({ workdir: '/workdir-seed-swap', showIgnoredDirs: reveal }),
      { initialProps: { reveal: true } },
    );
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));
    await act(async () => {
      view.result.current.toggleFolder('node_modules');
    });
    expect(view.result.current.expanded.has('node_modules')).toBe(true);

    // 过渡期：挂住 hidden 侧的 root listDir，模拟慢通道。
    const pendingRoot = deferred<readonly DirEntry[]>();
    mocks.listDir.mockImplementation((args: { showIgnoredDirs?: boolean }) => {
      if (args.showIgnoredDirs) return Promise.resolve(revealedRoot);
      return pendingRoot.promise;
    });
    mocks.listDir.mockClear();

    await act(async () => {
      view.rerender({ reveal: false });
    });

    // 数据还没回来：被忽略行已由首帧过滤拿掉，它的整棵缓存与展开位也一起剪掉
    // （缓存留着会被 refresh() 按 entries key 重扫；展开位留着会被过渡窗口里的
    // 操作写进本 scope 的 localStorage）；树的其余部分保持不动 —— 不重新挂载、
    // 不逐级折叠。
    expect(view.result.current.initialLoading).toBe(false);
    expect(view.result.current.entries.get('')?.map((e) => e.name)).toEqual(['src']);
    expect(view.result.current.entries.has('node_modules')).toBe(false);
    expect(view.result.current.expanded.has('node_modules')).toBe(false);
    // 过渡期不 warm 借来的子树 —— 不给被忽略路径白发 listDir。
    const hiddenCalls = mocks.listDir.mock.calls.filter((c) => c[0].showIgnoredDirs === false);
    expect(hiddenCalls.map((c) => c[0].relPath)).toEqual(['']);

    await act(async () => {
      pendingRoot.resolve(hiddenRoot);
      await Promise.resolve();
    });
    await waitFor(() => expect(view.result.current.entries.get('')).toEqual(hiddenRoot));
    // 整体替换完成：借来的 reveal-only 展开位被剪掉。
    expect(view.result.current.expanded.has('node_modules')).toBe(false);

    view.unmount();
  });

  /**
   * 评审 P1（PR #4398 轮七）：创建 store 时借的是另一半 scope 的过渡快照，而剪枝
   * 会**同步回写本 scope 的 localStorage** —— 剪之前必须先读本 scope 自己的持久
   * 记录并豁免它，否则切回隐藏态时用户原有（本 scope）的展开位会被一起抹掉。
   */
  it('切回隐藏态时保留本 scope 已持久化的展开位', async () => {
    const revealedRoot: readonly DirEntry[] = [
      { name: 'src', relPath: 'src', type: 'directory', size: 0, mtimeMs: 1 },
      { name: 'docs', relPath: 'docs', type: 'directory', size: 0, mtimeMs: 1 },
      { name: 'node_modules', relPath: 'node_modules', type: 'directory', size: 0, mtimeMs: 1 },
    ];
    const hiddenRoot = revealedRoot.filter((entry) => entry.name !== 'node_modules');
    mocks.listDir.mockImplementation((args: { showIgnoredDirs?: boolean }) =>
      Promise.resolve(args.showIgnoredDirs ? revealedRoot : hiddenRoot),
    );
    // 上一次会话里 hidden scope 自己存过展开位：docs。
    mocks.loadExpandedSet.mockImplementation(
      (_workdir: string, opts?: { showIgnoredDirs?: boolean }) =>
        opts?.showIgnoredDirs ? new Set<string>() : new Set(['docs']),
    );

    const view = renderHook(
      ({ reveal }: { reveal: boolean }) =>
        useFileTree({ workdir: '/workdir-scope-keep', showIgnoredDirs: reveal }),
      { initialProps: { reveal: true } },
    );
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));
    await act(async () => {
      view.result.current.toggleFolder('node_modules');
    });
    expect(view.result.current.expanded.has('node_modules')).toBe(true);

    await act(async () => {
      view.rerender({ reveal: false });
    });

    // 剪枝回写必须保留本 scope 既有的 'docs'，同时仍然剪掉借来的 node_modules。
    const hiddenWrites = mocks.saveExpandedSet.mock.calls
      .filter((call) => (call[2] as { showIgnoredDirs?: boolean } | undefined)?.showIgnoredDirs === false)
      .map((call) => call[1] as Set<string>);
    expect(hiddenWrites.length).toBeGreaterThan(0);
    const lastWrite = hiddenWrites.at(-1)!;
    expect(lastWrite.has('docs')).toBe(true);
    expect(lastWrite.has('node_modules')).toBe(false);

    // 内存里也保留：切回后 docs 仍是展开态。
    expect(view.result.current.expanded.has('docs')).toBe(true);
    expect(view.result.current.expanded.has('node_modules')).toBe(false);

    view.unmount();
  });

  /**
   * 评审 P1（PR #4398 轮七）的另一半：反向切到放行态时，seed 是**隐藏态**的树
   * （本来就看不到被忽略目录），不能拿它判断放行态自己的展开位不可达 —— `keep`
   * 必须豁免本 scope 的持久记录，否则用户在放行态展开的 node_modules 会在切回时
   * 被剪掉。
   */
  it('切到放行态时保留本 scope 已持久化的展开位（借来的隐藏树判不了它）', async () => {
    const hiddenRoot: readonly DirEntry[] = [
      { name: 'src', relPath: 'src', type: 'directory', size: 0, mtimeMs: 1 },
    ];
    const revealedRoot: readonly DirEntry[] = [
      ...hiddenRoot,
      { name: 'node_modules', relPath: 'node_modules', type: 'directory', size: 0, mtimeMs: 2 },
    ];
    mocks.listDir.mockImplementation((args: { showIgnoredDirs?: boolean }) =>
      Promise.resolve(args.showIgnoredDirs ? revealedRoot : hiddenRoot),
    );
    // 放行态 scope 上次会话存过 node_modules 展开位。
    mocks.loadExpandedSet.mockImplementation(
      (_workdir: string, opts?: { showIgnoredDirs?: boolean }) =>
        opts?.showIgnoredDirs ? new Set(['node_modules']) : new Set<string>(),
    );

    const view = renderHook(
      ({ reveal }: { reveal: boolean }) =>
        useFileTree({ workdir: '/workdir-scope-keep-reveal', showIgnoredDirs: reveal }),
      { initialProps: { reveal: false } },
    );
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));

    await act(async () => {
      view.rerender({ reveal: true });
    });

    // 借来的隐藏树里没有 node_modules，不能因此把放行态自己的展开位剪掉：
    // 要么没回写，要么回写里必须带着它。
    const revealWrites = mocks.saveExpandedSet.mock.calls
      .filter((call) => (call[2] as { showIgnoredDirs?: boolean } | undefined)?.showIgnoredDirs === true)
      .map((call) => call[1] as Set<string>);
    expect(revealWrites.every((set) => set.has('node_modules'))).toBe(true);
    expect(view.result.current.expanded.has('node_modules')).toBe(true);

    view.unmount();
  });

  /**
   * 评审（切开关丢失展开记录）：seed 窗口内 root 先回、子目录列表还是兄弟 scope
   * 借来的（借来的 `packages` 列表没有 node_modules）。此时收尾剪枝不得用借来的
   * 列表否定本 scope 自己持久化的 `packages/node_modules` 展开位 —— 否则它被剪掉
   * 并覆盖 localStorage，之后子目录响应只更新列表、不会恢复展开位。
   */
  it('seed 窗口 root 先回、子目录还是借来的列表时，保留本 scope 自己的展开位', async () => {
    const hiddenRoot: readonly DirEntry[] = [
      { name: 'packages', relPath: 'packages', type: 'directory', size: 0, mtimeMs: 1 },
    ];
    const hiddenPackages: readonly DirEntry[] = [];
    const revealedRoot = hiddenRoot;
    const revealedPackages: readonly DirEntry[] = [
      {
        name: 'node_modules',
        relPath: 'packages/node_modules',
        type: 'directory',
        size: 0,
        mtimeMs: 2,
      },
    ];
    // 放行态 scope 上次会话存过 packages/node_modules 展开位。
    mocks.loadExpandedSet.mockImplementation(
      (_workdir: string, opts?: { showIgnoredDirs?: boolean }) =>
        opts?.showIgnoredDirs ? new Set(['packages/node_modules']) : new Set<string>(),
    );
    // 挂住放行态的首次 root listDir（模拟 root 先于子目录数据就绪的窗口）。
    const pendingRevealRoot = deferred<readonly DirEntry[]>();
    let revealRootCalls = 0;
    mocks.listDir.mockImplementation((args: { relPath?: string; showIgnoredDirs?: boolean }) => {
      if (!args.showIgnoredDirs) {
        return Promise.resolve((args.relPath ?? '') === '' ? hiddenRoot : hiddenPackages);
      }
      if ((args.relPath ?? '') === '') {
        revealRootCalls += 1;
        return revealRootCalls === 1
          ? pendingRevealRoot.promise
          : Promise.resolve(revealedRoot);
      }
      return Promise.resolve(revealedPackages);
    });

    const view = renderHook(
      ({ reveal }: { reveal: boolean }) =>
        useFileTree({ workdir: '/workdir-seed-root-first', showIgnoredDirs: reveal }),
      { initialProps: { reveal: false } },
    );
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));

    await act(async () => {
      view.rerender({ reveal: true });
    });
    // seed 窗口内：创建时 creation prune 已用 keep 保住本 scope 的展开位。
    expect(view.result.current.expanded.has('packages/node_modules')).toBe(true);

    // root 这才返回（此时 entries 里的 packages 列表仍是借来的空列表）。
    await act(async () => {
      pendingRevealRoot.resolve(revealedRoot);
      await Promise.resolve();
    });
    await waitFor(() => expect(view.result.current.entries.get('')).toEqual(revealedRoot));

    // 借来的 packages 列表缺 node_modules ≠ 本 scope 的展开位过期：不得剪掉、
    // 不得覆盖持久记录。
    expect(view.result.current.expanded.has('packages/node_modules')).toBe(true);
    const revealWrites = mocks.saveExpandedSet.mock.calls
      .filter(
        (call) =>
          (call[2] as { showIgnoredDirs?: boolean } | undefined)?.showIgnoredDirs === true,
      )
      .map((call) => call[1] as Set<string>);
    // 修好后的行为：借来的列表没有可剪的东西 → prune 早退、可能零回写；
    // 旧代码会剪掉并回写一份不含它的记录 —— 两种情况下这条都必须成立。
    expect(revealWrites.every((set) => set.has('packages/node_modules'))).toBe(true);

    view.unmount();
  });

  it('seed 结束后的第二次 root 刷新：借来的子列表不当剪枝证据，持久展开位不丢', async () => {
    const hiddenRoot: readonly DirEntry[] = [
      { name: 'packages', relPath: 'packages', type: 'directory', size: 0, mtimeMs: 1 },
    ];
    const hiddenPackages: readonly DirEntry[] = [];
    const revealedRoot = hiddenRoot;
    const revealedPackages: readonly DirEntry[] = [
      {
        name: 'node_modules',
        relPath: 'packages/node_modules',
        type: 'directory',
        size: 0,
        mtimeMs: 2,
      },
    ];
    mocks.loadExpandedSet.mockImplementation(
      (_workdir: string, opts?: { showIgnoredDirs?: boolean }) =>
        opts?.showIgnoredDirs
          ? new Set(['packages', 'packages/node_modules'])
          : new Set(['packages']), // 隐藏态缓存过 packages：借给放行态的空列表得留在 entries
    );
    // packages 的真实列表一直挂着不回：seed 借来的空列表始终留在 entries 里。
    mocks.listDir.mockImplementation((args: { relPath?: string; showIgnoredDirs?: boolean }) => {
      if (!args.showIgnoredDirs) {
        return Promise.resolve((args.relPath ?? '') === '' ? hiddenRoot : hiddenPackages);
      }
      if ((args.relPath ?? '') === '') return Promise.resolve(revealedRoot);
      return deferred<readonly DirEntry[]>().promise;
    });

    const view = renderHook(
      ({ reveal }: { reveal: boolean }) =>
        useFileTree({ workdir: '/workdir-second-prune', showIgnoredDirs: reveal }),
      { initialProps: { reveal: false } },
    );
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));
    await act(async () => {
      view.rerender({ reveal: true });
    });
    await waitFor(() => expect(view.result.current.entries.get('')).toEqual(revealedRoot));
    // 首次 root 成功已把 seeded 清掉（seeded 窗口结束）。
    expect(view.result.current.expanded.has('packages/node_modules')).toBe(true);

    // watch 事件触发第二次 root 刷新：此时 entries 里的 packages 列表仍是借来的
    // 空列表，不得当剪枝证据剪掉 packages/node_modules 并覆盖持久记录（评审 P2）。
    const emitEvent = mocks.eventCallbacks[mocks.eventCallbacks.length - 1];
    await act(async () => {
      emitEvent({ workdir: '/workdir-second-prune', relPath: 'other.md' });
      await new Promise((resolve) => setTimeout(resolve, 70));
    });
    await waitFor(() =>
      expect(mocks.listDir).toHaveBeenCalledWith(
        expect.objectContaining({ relPath: '', showIgnoredDirs: true }),
      ),
    );
    expect(view.result.current.expanded.has('packages/node_modules')).toBe(true);
    const revealWrites = mocks.saveExpandedSet.mock.calls
      .filter(
        (call) =>
          (call[2] as { showIgnoredDirs?: boolean } | undefined)?.showIgnoredDirs === true,
      )
      .map((call) => call[1] as Set<string>);
    expect(revealWrites.every((set) => set.has('packages/node_modules'))).toBe(true);

    view.unmount();
  });

  it('切回隐藏态：被忽略目录的展开位被剪掉，缺缓存补拉不再去扫它', async () => {
    const hiddenRoot: readonly DirEntry[] = [
      { name: 'packages', relPath: 'packages', type: 'directory', size: 0, mtimeMs: 1 },
    ];
    const hiddenPackages: readonly DirEntry[] = []; // 隐藏视图：node_modules 被滤掉
    const revealedRoot = hiddenRoot;
    const revealedPackages: readonly DirEntry[] = [
      {
        name: 'node_modules',
        relPath: 'packages/node_modules',
        type: 'directory',
        size: 0,
        mtimeMs: 2,
      },
    ];
    mocks.loadExpandedSet.mockImplementation(
      (_workdir: string, opts?: { showIgnoredDirs?: boolean }) =>
        opts?.showIgnoredDirs
          ? new Set(['packages', 'packages/node_modules'])
          : new Set(['packages']),
    );
    const revealNodeModules = deferred<readonly DirEntry[]>();
    mocks.listDir.mockImplementation((args: { relPath?: string; showIgnoredDirs?: boolean }) => {
      if (args.showIgnoredDirs) {
        if ((args.relPath ?? '') === '') return Promise.resolve(revealedRoot);
        if (args.relPath === 'packages') return Promise.resolve(revealedPackages);
        return revealNodeModules.promise; // node_modules 的列表挂在半路
      }
      if ((args.relPath ?? '') === '') return Promise.resolve(hiddenRoot);
      return Promise.resolve(hiddenPackages);
    });

    const view = renderHook(
      ({ reveal }: { reveal: boolean }) =>
        useFileTree({ workdir: '/workdir-hidden-prune', showIgnoredDirs: reveal }),
      { initialProps: { reveal: true } },
    );
    await waitFor(() => expect(view.result.current.entries.get('packages')).toEqual(revealedPackages));

    // 关开关：node_modules 是被忽略目录，隐藏视图里不可达 —— 借来的（已过滤）
    // packages 列表是权威证据，展开位要剪掉，也不能再为它补拉扫描（复审 P1）。
    await act(async () => {
      view.rerender({ reveal: false });
    });
    expect(view.result.current.expanded.has('packages/node_modules')).toBe(false);
    expect(
      mocks.listDir.mock.calls.some(
        (call) =>
          call[0].relPath === 'packages/node_modules' && call[0].showIgnoredDirs === false,
      ),
    ).toBe(false);

    // 收尾：放掉挂着的放行态请求。
    await act(async () => {
      revealNodeModules.resolve(hiddenPackages);
      await Promise.resolve();
    });
    view.unmount();
  });

  it('切回隐藏态时继承的展开目录缺缓存要补拉，不能一直「展开但空白」', async () => {
    const revealedRoot: readonly DirEntry[] = [
      { name: 'src', relPath: 'src', type: 'directory', size: 0, mtimeMs: 1 },
    ];
    const hiddenRoot = revealedRoot;
    const hiddenSrc: readonly DirEntry[] = [
      { name: 'a.ts', relPath: 'src/a.ts', type: 'file', size: 1, mtimeMs: 2 },
    ];
    // 放行态 scope 持久化过 src 展开位；src 的列表请求挂在半路（切开关前未回）。
    mocks.loadExpandedSet.mockImplementation(
      (_workdir: string, opts?: { showIgnoredDirs?: boolean }) =>
        opts?.showIgnoredDirs ? new Set(['src']) : new Set<string>(),
    );
    const revealSrcPending = deferred<readonly DirEntry[]>();
    mocks.listDir.mockImplementation((args: { relPath?: string; showIgnoredDirs?: boolean }) => {
      const root = (args.relPath ?? '') === '';
      if (args.showIgnoredDirs) {
        if (root) return Promise.resolve(revealedRoot);
        return revealSrcPending.promise;
      }
      if (root) return Promise.resolve(hiddenRoot);
      return Promise.resolve(hiddenSrc);
    });

    const view = renderHook(
      ({ reveal }: { reveal: boolean }) =>
        useFileTree({ workdir: '/workdir-missing-cache', showIgnoredDirs: reveal }),
      { initialProps: { reveal: true } },
    );
    // root 落地即可（src 的列表还挂在半路，所以 initialLoading 还不会落定）。
    await waitFor(() => expect(view.result.current.entries.get('')).toEqual(revealedRoot));
    expect(view.result.current.entries.has('src')).toBe(false); // 列表还在半路

    // 关开关：隐藏态 store 种子继承 src 展开位但没有它的缓存。
    await act(async () => {
      view.rerender({ reveal: false });
    });
    // 补拉：缺缓存的继承目录要发一次隐藏态 listDir（评审 P1）。
    await waitFor(() =>
      expect(mocks.listDir).toHaveBeenCalledWith(
        expect.objectContaining({ relPath: 'src', showIgnoredDirs: false }),
      ),
    );
    await act(async () => {
      revealSrcPending.resolve(hiddenSrc);
      await Promise.resolve();
    });
    await waitFor(() => expect(view.result.current.entries.get('src')).toEqual(hiddenSrc));
    expect(view.result.current.expanded.has('src')).toBe(true);

    // 收尾：把挂着的放行态 src 请求放掉，避免悬挂 promise 噪音。
    await act(async () => {
      revealSrcPending.resolve(hiddenSrc);
      await Promise.resolve();
    });
    view.unmount();
  });

  /**
   * 评审 P1：被忽略目录嵌在已展开的普通目录下时（`packages/foo/node_modules`），
   * 只滤根列表的实现会把它一直留在展开的父目录下 —— 而且 prune 拿过期的 reveal
   * 子列表判可达性，会把它保留到手动刷新。逐列表过滤后：首帧就不渲染它，prune 也
   * 按新判据把它从展开集合里剪掉，同时不重拉任何目录。
   */
  it('关开关首帧滤掉展开父目录下的嵌套被忽略目录,prune 不再把它当可达', async () => {
    const dir = (name: string, relPath: string): DirEntry => ({
      name,
      relPath,
      type: 'directory',
      size: 0,
      mtimeMs: 1,
    });
    const revealedRoot = [dir('packages', 'packages')];
    const revealedPackages = [dir('foo', 'packages/foo'), dir('node_modules', 'packages/node_modules')];
    const revealedFoo = [dir('src', 'packages/foo/src'), dir('node_modules', 'packages/foo/node_modules')];

    const pendingRoot = deferred<readonly DirEntry[]>();
    mocks.listDir.mockImplementation((args: { relPath?: string; showIgnoredDirs?: boolean }) => {
      if (!args.showIgnoredDirs) return pendingRoot.promise;
      if (args.relPath === 'packages') return Promise.resolve(revealedPackages);
      if (args.relPath === 'packages/foo') return Promise.resolve(revealedFoo);
      return Promise.resolve(revealedRoot);
    });

    const view = renderHook(
      ({ reveal }: { reveal: boolean }) =>
        useFileTree({ workdir: '/workdir-nested-filter', showIgnoredDirs: reveal }),
      { initialProps: { reveal: true } },
    );
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));
    await act(async () => {
      view.result.current.toggleFolder('packages');
    });
    await waitFor(() => expect(view.result.current.entries.get('packages')).toBeDefined());
    await act(async () => {
      view.result.current.toggleFolder('packages/foo');
    });
    await waitFor(() => expect(view.result.current.entries.get('packages/foo')).toBeDefined());

    await act(async () => {
      view.rerender({ reveal: false });
    });

    // 首帧：两层列表里的 node_modules 行都不再渲染。
    expect(view.result.current.entries.get('packages')?.map((e) => e.name)).toEqual(['foo']);
    expect(view.result.current.entries.get('packages/foo')?.map((e) => e.name)).toEqual(['src']);

    // root 数据回来后：prune 按过滤后的父列表判可达性，剪掉折叠位。
    await act(async () => {
      pendingRoot.resolve(revealedRoot);
      await Promise.resolve();
    });
    expect(view.result.current.expanded.has('packages/node_modules')).toBe(false);
    expect(view.result.current.expanded.has('packages/foo/node_modules')).toBe(false);
    expect(view.result.current.expanded.has('packages/foo')).toBe(true);

    view.unmount();
  });

  /**
   * 评审 P2：反方向（hidden → reveal）不能只靠过滤 —— hidden 态的数据**缺**了被
   * 忽略目录，不重拉的话开了开关也看不到 node_modules / build，一直到手动刷新。
   * 所以继承来的展开父目录要按新 matcher 重拉一遍。
   */
  it('开开关时重拉继承的展开父目录,让嵌套被忽略目录显示出来', async () => {
    const dir = (name: string, relPath: string): DirEntry => ({
      name,
      relPath,
      type: 'directory',
      size: 0,
      mtimeMs: 1,
    });
    const hiddenRoot: readonly DirEntry[] = [dir('packages', 'packages')];
    const hiddenChild = [dir('foo', 'packages/foo')];
    const revealedChild = [
      dir('foo', 'packages/foo'),
      dir('node_modules', 'packages/node_modules'),
    ];
    mocks.listDir.mockImplementation((args: { relPath?: string; showIgnoredDirs?: boolean }) => {
      if (!args.showIgnoredDirs) {
        return Promise.resolve(args.relPath === 'packages' ? hiddenChild : hiddenRoot);
      }
      return Promise.resolve(args.relPath === 'packages' ? revealedChild : hiddenRoot);
    });

    const view = renderHook(
      ({ reveal }: { reveal: boolean }) =>
        useFileTree({ workdir: '/workdir-reveal-refetch', showIgnoredDirs: reveal }),
      { initialProps: { reveal: false } },
    );
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));
    await act(async () => {
      view.result.current.toggleFolder('packages');
    });
    await waitFor(() => expect(view.result.current.entries.get('packages')).toEqual(hiddenChild));

    mocks.listDir.mockClear();
    await act(async () => {
      view.rerender({ reveal: true });
    });
    await waitFor(() =>
      expect(view.result.current.entries.get('packages')).toEqual(revealedChild),
    );
    // 重拉的确实是那个继承来的展开父目录。
    expect(mocks.listDir).toHaveBeenCalledWith(
      expect.objectContaining({ relPath: 'packages', showIgnoredDirs: true }),
    );

    view.unmount();
  });

  /**
   * 评审 P1：只过滤行、不丢缓存会让隐藏态的下一次 refresh() 重扫它们 —— refresh
   * 按 entries 的 key 逐个 listDir，node_modules 子树可能有数百个 key（SSH /
   * device-link 上就是数百条 RPC）。
   */
  it('关开关丢弃被移除目录的缓存子树,refresh 不再重扫它们', async () => {
    const dir = (name: string, relPath: string): DirEntry => ({
      name,
      relPath,
      type: 'directory',
      size: 0,
      mtimeMs: 1,
    });
    const revealedRoot = [dir('src', 'src'), dir('node_modules', 'node_modules')];
    const revealedNodeModules = [dir('pkg', 'node_modules/pkg')];
    const revealedPkg = [dir('deep', 'node_modules/pkg/deep')];

    const hiddenRoot: readonly DirEntry[] = [dir('src', 'src')];
    mocks.listDir.mockImplementation((args: { relPath?: string; showIgnoredDirs?: boolean }) => {
      if (!args.showIgnoredDirs) return Promise.resolve(hiddenRoot);
      if (args.relPath === 'node_modules') return Promise.resolve(revealedNodeModules);
      if (args.relPath === 'node_modules/pkg') return Promise.resolve(revealedPkg);
      return Promise.resolve(revealedRoot);
    });

    const view = renderHook(
      ({ reveal }: { reveal: boolean }) =>
        useFileTree({ workdir: '/workdir-drop-cache', showIgnoredDirs: reveal }),
      { initialProps: { reveal: true } },
    );
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));
    await act(async () => {
      view.result.current.toggleFolder('node_modules');
    });
    await waitFor(() => expect(view.result.current.entries.has('node_modules')).toBe(true));
    await act(async () => {
      view.result.current.toggleFolder('node_modules/pkg');
    });
    await waitFor(() => expect(view.result.current.entries.has('node_modules/pkg')).toBe(true));

    await act(async () => {
      view.rerender({ reveal: false });
    });

    // 整棵缓存都丢，不只是父列表里那一行。
    expect(view.result.current.entries.has('node_modules')).toBe(false);
    expect(view.result.current.entries.has('node_modules/pkg')).toBe(false);

    // 刷新只会扫仍然可达的 key。
    mocks.listDir.mockClear();
    await act(async () => {
      await view.result.current.refresh();
    });
    const rescanned = mocks.listDir.mock.calls
      .map((c) => c[0].relPath as string)
      .filter((p) => p === 'node_modules' || p.startsWith('node_modules/'));
    expect(rescanned).toEqual([]);
    expect(mocks.listDir).toHaveBeenCalledWith(expect.objectContaining({ relPath: '' }));

    view.unmount();
  });

  /**
   * 评审 P2（延续）：进入隐藏态时就把继承的 reveal-only 展开位剪掉，所以过渡窗口
   * 里的任何操作写下的集合都是干净的 —— 不再依赖「root 回来时回写」兜底（根请求
   * 失败时那条路径根本不执行）。
   */
  it('过渡窗口操作目录也不会把 reveal-only 展开位写进隐藏 scope', async () => {
    const revealedRoot: readonly DirEntry[] = [
      { name: 'src', relPath: 'src', type: 'directory', size: 0, mtimeMs: 1 },
      { name: 'node_modules', relPath: 'node_modules', type: 'directory', size: 0, mtimeMs: 1 },
    ];
    const revealedChild: readonly DirEntry[] = [
      { name: 'pkg', relPath: 'node_modules/pkg', type: 'directory', size: 0, mtimeMs: 1 },
    ];
    const hiddenRoot: readonly DirEntry[] = [
      { name: 'src', relPath: 'src', type: 'directory', size: 0, mtimeMs: 1 },
    ];

    const pendingRoot = deferred<readonly DirEntry[]>();
    mocks.listDir.mockImplementation((args: { relPath?: string; showIgnoredDirs?: boolean }) => {
      if (!args.showIgnoredDirs) {
        // 隐藏态的 root 故意挂起（慢通道），src 立刻返回避免测试悬空。
        return args.relPath === 'src' ? Promise.resolve([]) : pendingRoot.promise;
      }
      if (args.relPath === 'node_modules') return Promise.resolve(revealedChild);
      return Promise.resolve(revealedRoot);
    });

    const view = renderHook(
      ({ reveal }: { reveal: boolean }) =>
        useFileTree({ workdir: '/workdir-persist-prune', showIgnoredDirs: reveal }),
      { initialProps: { reveal: true } },
    );
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));
    await act(async () => {
      view.result.current.toggleFolder('node_modules');
    });
    await waitFor(() => expect(view.result.current.expanded.has('node_modules')).toBe(true));

    // 切到隐藏态：root 挂起，处于过渡窗口；创建时就已剪掉继承来的展开位。
    await act(async () => {
      view.rerender({ reveal: false });
    });
    expect(view.result.current.expanded.has('node_modules')).toBe(false);

    // 过渡窗口里操作普通目录 —— 写进隐藏 scope 的集合必须是干净的（旧实现会把
    // 继承来的 node_modules 一并写进去，之后只能靠 root 回来时的回写兜底）。
    mocks.saveExpandedSet.mockClear();
    await act(async () => {
      view.result.current.toggleFolder('src');
    });

    // root 数据回来也不该改变这个结论。
    await act(async () => {
      pendingRoot.resolve(hiddenRoot);
      await Promise.resolve();
    });
    expect(view.result.current.expanded.has('node_modules')).toBe(false);

    const persistedHidden = mocks.saveExpandedSet.mock.calls
      .filter((c) => c[2]?.showIgnoredDirs === false)
      .map((c) => c[1] as Set<string>)
      .at(-1);
    expect(persistedHidden?.has('node_modules')).toBe(false);
    expect(persistedHidden?.has('src')).toBe(true);

    view.unmount();
  });

  /**
   * 评审 P2：根请求**失败**时剪枝那条路径根本不会执行（它挂在 fetch 成功分支上），
   * 而继承来的 reveal-only 展开位仍会随用户操作写进本 scope 的 localStorage。
   * 所以创建 store 时就要按（可能已过滤的）继承树剪一次。
   */
  it('创建隐藏 store 时即剪掉继承的 reveal-only 展开位(根请求失败也不残留)', async () => {
    const revealedRoot: readonly DirEntry[] = [
      { name: 'src', relPath: 'src', type: 'directory', size: 0, mtimeMs: 1 },
      { name: 'node_modules', relPath: 'node_modules', type: 'directory', size: 0, mtimeMs: 1 },
    ];
    const revealedChild: readonly DirEntry[] = [
      { name: 'pkg', relPath: 'node_modules/pkg', type: 'directory', size: 0, mtimeMs: 1 },
    ];

    // 隐藏态的 listDir 全部失败（模拟根请求失败：剪枝没有第二次机会）。
    mocks.listDir.mockImplementation((args: { relPath?: string; showIgnoredDirs?: boolean }) => {
      if (!args.showIgnoredDirs) return Promise.reject(new Error('boom'));
      if (args.relPath === 'node_modules') return Promise.resolve(revealedChild);
      return Promise.resolve(revealedRoot);
    });

    const view = renderHook(
      ({ reveal }: { reveal: boolean }) =>
        useFileTree({ workdir: '/workdir-create-prune', showIgnoredDirs: reveal }),
      { initialProps: { reveal: true } },
    );
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));
    await act(async () => {
      view.result.current.toggleFolder('node_modules');
    });
    await waitFor(() => expect(view.result.current.expanded.has('node_modules')).toBe(true));

    mocks.saveExpandedSet.mockClear();
    await act(async () => {
      view.rerender({ reveal: false });
    });
    await waitFor(() => expect(view.result.current.loadError).toBe('load-failed'));

    // 即使根请求失败：隐藏 scope 已经写入了剪枝后的集合，且不含 node_modules。
    const persistedHidden = mocks.saveExpandedSet.mock.calls
      .filter((c) => c[2]?.showIgnoredDirs === false)
      .map((c) => c[1] as Set<string>)
      .at(-1);
    expect(persistedHidden).toBeDefined();
    expect(persistedHidden?.has('node_modules')).toBe(false);
    expect(view.result.current.expanded.has('node_modules')).toBe(false);

    view.unmount();
  });

  it('根请求失败后 refresh 仍会重新请求根目录', async () => {
    // 根失败会清空 entries（含根键）；只遍历现有键的 refresh 就永远不会重试根，
    // 连接恢复后点「重试 / 刷新」也没用。
    let failRoot = true;
    mocks.listDir.mockImplementation((args: { relPath?: string }) => {
      if (failRoot && (args.relPath ?? '') === '') return Promise.reject(new Error('boom'));
      return Promise.resolve([]);
    });

    const view = renderHook(() => useFileTree({ workdir: '/workdir-retry-root' }));
    await waitFor(() => expect(view.result.current.loadError).toBe('load-failed'));
    expect(view.result.current.entries.size).toBe(0);

    failRoot = false;
    mocks.listDir.mockClear();
    await act(async () => {
      await view.result.current.refresh();
    });

    expect(mocks.listDir).toHaveBeenCalledWith(expect.objectContaining({ relPath: '' }));
    await waitFor(() => expect(view.result.current.loadError).toBeNull());
    view.unmount();
  });

  /**
   * 评审 P2：切开关后新 matcher 的根请求失败时，seed 借来的树**不代表当前视图**
   * —— 留着它会让「开关已按下 + 树还是隐藏态旧数据」在 UI 上看起来像加载成功
   * （错误占位只在 entries 为空时显示）。失败要可见、可重试。
   */
  it('切开关后根请求失败:清掉借来的旧树让错误可见', async () => {
    const hiddenRoot: readonly DirEntry[] = [
      { name: 'src', relPath: 'src', type: 'directory', size: 0, mtimeMs: 1 },
    ];
    mocks.listDir.mockImplementation((args: { relPath?: string; showIgnoredDirs?: boolean }) => {
      if (args.showIgnoredDirs) return Promise.reject(new Error('boom')); // reveal 侧全失败
      if (args.relPath) return Promise.resolve([]);
      return Promise.resolve(hiddenRoot);
    });

    const view = renderHook(
      ({ reveal }: { reveal: boolean }) =>
        useFileTree({ workdir: '/workdir-seed-fail', showIgnoredDirs: reveal }),
      { initialProps: { reveal: false } },
    );
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));

    // 切到 reveal：先借隐藏态的树（首帧仍有旧数据），随后根请求失败。
    await act(async () => {
      view.rerender({ reveal: true });
    });
    await waitFor(() => expect(view.result.current.loadError).toBe('load-failed'));
    // 借来的旧树被清掉 → 走错误占位，而不是把旧数据当新视图。
    expect(view.result.current.entries.size).toBe(0);
    expect(view.result.current.initialLoading).toBe(false);
    view.unmount();
  });

  /**
   * 评审 P1：切开关后根请求**成功**落地就该结束「借来的树」标记 —— 否则之后任何
   * 一次根刷新失败（SSH / device-link 瞬时中断）都会把已属于本 scope 的树当成
   * 借来的清掉，丢掉最后一次成功的树。
   */
  it('切开关成功落地后再失败:保留已属于本 scope 的树', async () => {
    const hiddenRoot: readonly DirEntry[] = [
      { name: 'src', relPath: 'src', type: 'directory', size: 0, mtimeMs: 1 },
    ];
    const revealedRoot: readonly DirEntry[] = [
      { name: 'src', relPath: 'src', type: 'directory', size: 0, mtimeMs: 1 },
      { name: 'node_modules', relPath: 'node_modules', type: 'directory', size: 0, mtimeMs: 2 },
    ];
    let failRevealRoot = false;
    mocks.listDir.mockImplementation((args: { relPath?: string; showIgnoredDirs?: boolean }) => {
      if (args.showIgnoredDirs) {
        if (failRevealRoot && !args.relPath) return Promise.reject(new Error('boom'));
        if (args.relPath) return Promise.resolve([]);
        return Promise.resolve(revealedRoot);
      }
      if (args.relPath) return Promise.resolve([]);
      return Promise.resolve(hiddenRoot);
    });

    const view = renderHook(
      ({ reveal }: { reveal: boolean }) =>
        useFileTree({ workdir: '/workdir-seed-clear', showIgnoredDirs: reveal }),
      { initialProps: { reveal: false } },
    );
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));

    // 切 reveal：根请求成功 → 「借来的树」标记到此结束。
    await act(async () => {
      view.rerender({ reveal: true });
    });
    await waitFor(() => expect(view.result.current.entries.get('')).toHaveLength(2));

    // 之后的根刷新失败：entries 已属于本 scope，应保留而不是清空。
    failRevealRoot = true;
    await act(async () => {
      await view.result.current.refresh();
    });
    await waitFor(() => expect(view.result.current.loadError).toBe('load-failed'));
    expect(view.result.current.entries.get('')).toHaveLength(2);
    view.unmount();
  });
  /**
   * 评审 P1（#6990）：切开关后已展开的 src 请求先成功、根请求随后失败 —— 清空
   * entries 会把刚取得的子目录一并清掉而 expanded 保留；refresh 若只遍历现有
   * 键，src 永远不再被请求，重试后目录「已展开但空」。refresh 必须把缺缓存的
   * 展开目录一并补拉（反证：去掉 expanded 目标此用例必红）。root / src 都用
   * 手动 defer 钉死时序；root 只有 seed 那次 defer，refresh 的 root 立即拒。
   */
  it('根失败清空 entries 后，refresh 补拉缺缓存的展开目录', async () => {
    const hiddenRoot: readonly DirEntry[] = [
      { name: 'src', relPath: 'src', type: 'directory', size: 0, mtimeMs: 1 },
    ];
    const srcFiles: readonly DirEntry[] = [
      { name: 'a.ts', relPath: 'src/a.ts', type: 'file', size: 3, mtimeMs: 2 },
    ];
    let rejectRevealRoot!: (err: Error) => void;
    let rootDeferred = false;
    const revealSrcResolvers: Array<(v: readonly DirEntry[]) => void> = [];
    mocks.listDir.mockImplementation((args: { relPath?: string; showIgnoredDirs?: boolean }) => {
      if (args.showIgnoredDirs) {
        if (!args.relPath) {
          if (!rootDeferred) {
            rootDeferred = true;
            return new Promise((_, reject) => {
              rejectRevealRoot = reject;
            });
          }
          return Promise.reject(new Error('boom'));
        }
        return new Promise((resolve) => {
          revealSrcResolvers.push(resolve);
        });
      }
      if (!args.relPath) return Promise.resolve(hiddenRoot);
      return Promise.resolve([]);
    });

    const view = renderHook(
      ({ reveal }: { reveal: boolean }) =>
        useFileTree({ workdir: '/workdir-refresh-expanded', showIgnoredDirs: reveal }),
      { initialProps: { reveal: false } },
    );
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));

    // 隐藏态展开 src（进本 scope 持久化），再切 reveal：seed 继承 src 展开。
    await act(async () => {
      view.result.current.toggleFolder('src');
    });
    await waitFor(() => expect(view.result.current.entries.has('src')).toBe(true));
    await act(async () => {
      view.rerender({ reveal: true });
    });
    // src 先成功落地。
    await act(async () => {
      expect(revealSrcResolvers.length).toBeGreaterThan(0);
      revealSrcResolvers[0]([srcFiles[0]]);
    });
    await waitFor(() => expect(view.result.current.entries.get('src')).toHaveLength(1));

    // 根请求**随后**失败：清空 entries（含刚取得的 src），loadError 可见。
    await act(async () => {
      rejectRevealRoot(new Error('boom'));
    });
    await waitFor(() => expect(view.result.current.loadError).toBe('load-failed'));
    expect(view.result.current.entries.size).toBe(0);

    // 重试：refresh 必须把缺缓存的展开目录（src）一并补拉 —— 没有这一步，
    // src 会一直「已展开但空」。refresh 发起后 root 立即拒、src 落在手动
    // defer 上：先发起，再放行 src，最后等结果。
    let refreshSettled = false;
    await act(async () => {
      void view.result.current.refresh().then(() => {
        refreshSettled = true;
      });
    });
    await act(async () => {
      revealSrcResolvers[revealSrcResolvers.length - 1]([srcFiles[0]]);
    });
    await waitFor(() => expect(view.result.current.entries.get('src')).toHaveLength(1));
    await waitFor(() => expect(refreshSettled).toBe(true));
    view.unmount();
  });

  /**
   * 上面那条 P1 的另一半：根响应与借来的树**结构一致**时走 entriesStructurallyEqual
   * 的提前 return，同样必须结束「借来的树」标记。漏掉这条分支，store 会长久停在
   * seeded=true —— 之后一次瞬时失败仍然会把用户最后一次成功的树清掉。
   */
  it('根结构与 seed 一致（走等价短路）也同样结束「借来的树」', async () => {
    const sameRoot: readonly DirEntry[] = [
      { name: 'src', relPath: 'src', type: 'directory', size: 0, mtimeMs: 1 },
    ];
    let failRoot = false;
    mocks.listDir.mockImplementation((args: { relPath?: string }) => {
      if (failRoot && !args.relPath) return Promise.reject(new Error('boom'));
      if (args.relPath) return Promise.resolve([]);
      return Promise.resolve(sameRoot);
    });

    const view = renderHook(
      ({ reveal }: { reveal: boolean }) =>
        useFileTree({ workdir: '/workdir-seed-equal', showIgnoredDirs: reveal }),
      { initialProps: { reveal: false } },
    );
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));

    // 切 reveal：新 store 借隐藏态的树（同结构），根响应走结构化等价短路。
    await act(async () => {
      view.rerender({ reveal: true });
    });
    await waitFor(() => expect(view.result.current.entries.get('')).toHaveLength(1));

    failRoot = true;
    await act(async () => {
      await view.result.current.refresh();
    });
    await waitFor(() => expect(view.result.current.loadError).toBe('load-failed'));
    expect(view.result.current.entries.get('')).toHaveLength(1);
    view.unmount();
  });

  /**
   * 兄弟 store 还在首次 listDir 上（慢通道）时不能冒充「已加载」：没有可显示内容
   * 就保持 initialLoading，否则 FileTreeView 会把空 rows 渲染成「此文件夹为空」
   * 而不是延迟 loading 态。
   */
  it('兄弟 store 还没有首帧数据时保持 initialLoading', async () => {
    const pendingReveal = deferred<readonly DirEntry[]>();
    const pendingHidden = deferred<readonly DirEntry[]>();
    mocks.listDir.mockImplementation((args: { showIgnoredDirs?: boolean }) =>
      args.showIgnoredDirs ? pendingReveal.promise : pendingHidden.promise,
    );

    const view = renderHook(
      ({ reveal }: { reveal: boolean }) =>
        useFileTree({ workdir: '/workdir-seed-pending', showIgnoredDirs: reveal }),
      { initialProps: { reveal: true } },
    );
    expect(view.result.current.initialLoading).toBe(true);

    await act(async () => {
      view.rerender({ reveal: false });
    });
    // 兄弟 store 存在但没有可显示内容 → hidden 侧必须继续 loading。
    expect(view.result.current.initialLoading).toBe(true);

    await act(async () => {
      pendingHidden.resolve([
        { name: 'src', relPath: 'src', type: 'directory', size: 0, mtimeMs: 1 },
      ]);
      await Promise.resolve();
    });
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));

    view.unmount();
  });
});

/**
 * device-link 能力探测:老被控端的 listDir 会静默忽略 showIgnoredDirs ——
 * 开关看起来按下去了、树里什么也不变。探到不支持就按隐藏态建 store,并把结论
 * expose 给标题行(禁用 + 说明原因)。
 */
describe('useFileTree device 的 showIgnoredDirs 能力探测', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.eventCallbacks.length = 0;
    mocks.listDir.mockResolvedValue([]);
    mocks.fileBrowserApiFor.mockReturnValue({ listDir: mocks.listDir });
    mocks.loadExpandedSet.mockImplementation(() => new Set<string>());
    mocks.deviceSupportsRevealIgnoredDirs.mockImplementation(async () => true);
    mocks.reconnectEpoch.current = 0;
  });

  it('老被控端:按隐藏态建 store,并 expose supported=false', async () => {
    mocks.deviceSupportsRevealIgnoredDirs.mockImplementation(async () => false);
    const view = renderHook(() =>
      useFileTree({ workdir: '/workdir-old-device', deviceId: 'device-1', showIgnoredDirs: true }),
    );
    await waitFor(() => expect(view.result.current.showIgnoredDirsSupported).toBe(false));

    expect(mocks.deviceSupportsRevealIgnoredDirs).toHaveBeenCalledWith(
      'device-1',
      '/workdir-old-device',
    );
    await waitFor(() =>
      expect(mocks.listDir).toHaveBeenCalledWith(
        expect.objectContaining({ showIgnoredDirs: false }),
      ),
    );
    // 探测返回前可能已用偏好值乐观拉过一次;落定之后不能再发无效字段。
    const calls = mocks.listDir.mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    expect(calls[calls.length - 1][0].showIgnoredDirs).toBe(false);
    view.unmount();
  });

  it('支持的被控端:开关照常生效,supported=true', async () => {
    const view = renderHook(() =>
      useFileTree({ workdir: '/workdir-new-device', deviceId: 'device-2', showIgnoredDirs: true }),
    );
    await waitFor(() => expect(view.result.current.showIgnoredDirsSupported).toBe(true));
    await waitFor(() =>
      expect(mocks.listDir).toHaveBeenCalledWith(
        expect.objectContaining({ showIgnoredDirs: true }),
      ),
    );
    view.unmount();
  });

  it('本地会话不做探测,supported 恒为 true', async () => {
    const view = renderHook(() => useFileTree({ workdir: '/workdir-local' }));
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));
    expect(view.result.current.showIgnoredDirsSupported).toBe(true);
    expect(mocks.deviceSupportsRevealIgnoredDirs).not.toHaveBeenCalled();
    view.unmount();
  });

  /**
   * 瞬态失败(隧道不可达 / 重连中)不能被当成「对方版本过旧」:那会把开关错误地
   * 禁用并显示升级提示，而连接恢复后也不会自愈。保持「未知」(不禁用) + 由
   * 重连代次驱动重探。
   */
  it('瞬态失败保持未知并在重连后重探', async () => {
    mocks.reconnectEpoch.current = 0;
    mocks.deviceSupportsRevealIgnoredDirs.mockImplementation(async () => null);
    const view = renderHook(() =>
      useFileTree({ workdir: '/workdir-flaky', deviceId: 'device-flaky', showIgnoredDirs: true }),
    );
    await waitFor(() => expect(mocks.deviceSupportsRevealIgnoredDirs).toHaveBeenCalledTimes(1));
    expect(view.result.current.showIgnoredDirsSupported).toBe(null);
    // 未知 = 不禁用：树仍按用户偏好(开)建 store。
    await waitFor(() =>
      expect(mocks.listDir).toHaveBeenCalledWith(
        expect.objectContaining({ showIgnoredDirs: true }),
      ),
    );

    // 连接恢复 → 重连代次自增 → 重新探测并落定。
    mocks.deviceSupportsRevealIgnoredDirs.mockImplementation(async () => true);
    mocks.reconnectEpoch.current = 1;
    view.rerender();
    await waitFor(() => expect(view.result.current.showIgnoredDirsSupported).toBe(true));
    // 重连代次驱动的「重问」;缓存是否命中由 transport 自己按全局 reconnect 流记账
    // (不依赖 hook 生命周期,见 fileBrowserTransport 的进程级重连代次)。
    expect(mocks.deviceSupportsRevealIgnoredDirs).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  it('已定的「不支持」不会被重连代次重置成未知(开关不闪)', async () => {
    mocks.reconnectEpoch.current = 0;
    mocks.deviceSupportsRevealIgnoredDirs.mockImplementation(async () => false);
    const view = renderHook(() =>
      useFileTree({ workdir: '/workdir-old2', deviceId: 'device-old2', showIgnoredDirs: true }),
    );
    await waitFor(() => expect(view.result.current.showIgnoredDirsSupported).toBe(false));

    mocks.reconnectEpoch.current = 1;
    view.rerender();
    await waitFor(() => expect(mocks.deviceSupportsRevealIgnoredDirs).toHaveBeenCalledTimes(2));
    expect(view.result.current.showIgnoredDirsSupported).toBe(false);

    // 旧端升级后重连 → 结论改成支持。
    mocks.deviceSupportsRevealIgnoredDirs.mockImplementation(async () => true);
    mocks.reconnectEpoch.current = 2;
    view.rerender();
    await waitFor(() => expect(view.result.current.showIgnoredDirsSupported).toBe(true));
    view.unmount();
  });
});
