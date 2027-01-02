// @vitest-environment jsdom

import { act, renderHook, waitFor } from '@testing-library/react';
import { onTestFinished, beforeEach, describe, expect, it, vi } from 'vitest';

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
    isChannelNotAllowedError: vi.fn(() => false),
    listDir: vi.fn(),
    readFile: vi.fn(),
    loadExpandedSet: vi.fn(
      (_workdir: string, _opts?: { showIgnoredDirs?: boolean }) => new Set<string>(),
    ),
    deviceSupportsRevealIgnoredDirs: vi.fn(
      async (): Promise<boolean | null> => true,
    ),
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
  isChannelNotAllowedError: mocks.isChannelNotAllowedError,
  onFileTreeEventFor: mocks.onFileTreeEventFor,
  startWatchFor: mocks.startWatchFor,
  stopWatchFor: mocks.stopWatchFor,
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ warn: vi.fn() }),
}));

vi.mock('@/features/device-link/useDeviceLinkReconnectEpoch', () => ({
  useDeviceLinkReconnectEpoch: () => mocks.reconnectEpoch.current,
}));

vi.mock('../../lib/expandedStore', () => ({
  loadExpandedSet: mocks.loadExpandedSet,
  saveExpandedSet: mocks.saveExpandedSet,
}));

import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { fileTreeEventPaths, hasFileTreeWatcher, useFileTree, type DirEntry } from '../useFileTree';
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
    mocks.loadExpandedSet.mockImplementation(() => new Set<string>());
  });

  it('retries a failed first watch after access returns without needing a remount', async () => {
    vi.useFakeTimers();
    const workdir = '/watch-after-timeout';
    const deviceId = 'timeout-peer';
    mocks.listDir.mockResolvedValue([]);
    mocks.startWatchFor.mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT] timeout'));
    revokedDevicesStore.markRevoked(deviceId);
    const view = renderHook(() => useFileTree({ workdir, deviceId }));
    onTestFinished(() => {
      view.unmount();
      revokedDevicesStore.clearAll();
      vi.useRealTimers();
    });
    await act(async () => {
      revokedDevicesStore.clearRevoked(deviceId);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(hasFileTreeWatcher(workdir, null, deviceId)).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(mocks.startWatchFor).toHaveBeenCalledTimes(2);
    expect(hasFileTreeWatcher(workdir, null, deviceId)).toBe(true);
  });

  it('keeps the watch pending through a failed restoration and fences an older ACK', async () => {
    vi.useFakeTimers();
    const workdir = '/watch-recovery';
    const deviceId = 'peer';
    const ready = () => hasFileTreeWatcher(workdir, null, deviceId);
    const tick = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const old = deferred<undefined>();
    mocks.listDir.mockResolvedValue([]);
    mocks.startWatchFor.mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT] timeout'))
      .mockReturnValueOnce(old.promise).mockResolvedValue(undefined);
    revokedDevicesStore.markRevoked(deviceId);
    const view = renderHook(() => useFileTree({ workdir, deviceId }));
    onTestFinished(() => {
      view.unmount();
      revokedDevicesStore.clearAll();
      vi.useRealTimers();
    });
    await tick(0);
    expect(mocks.startWatchFor).not.toHaveBeenCalled();
    expect(mocks.listDir).not.toHaveBeenCalled();
    act(() => revokedDevicesStore.clearRevoked(deviceId));
    await tick(0);
    expect(mocks.startWatchFor).toHaveBeenCalledTimes(1);
    expect(ready()).toBe(false);
    await tick(20_000);
    expect(mocks.startWatchFor).toHaveBeenCalledTimes(2);
    act(() => revokedDevicesStore.markRevoked(deviceId));
    old.resolve(undefined);
    await tick(0);
    expect(ready()).toBe(false);
    act(() => revokedDevicesStore.clearRevoked(deviceId));
    await tick(0);
    expect(ready()).toBe(true);
    expect(mocks.startWatchFor).toHaveBeenCalledTimes(3);
    mocks.listDir.mockClear();
    act(() => mocks.eventCallbacks.forEach(cb => cb({ workdir, relPath: 'changed.txt' })));
    await tick(1000);
    expect(mocks.listDir).toHaveBeenCalledTimes(1);
    view.unmount();
    await tick(60_000);
    expect(mocks.startWatchFor).toHaveBeenCalledTimes(3);
  });

  it.each(['before', 'during'] as const)(
    'reports an unread root as failed when access is revoked %s the first load, then recovers',
    async (when) => {
      const deviceId = 'unread-peer';
      const file = (name: string): DirEntry => ({ name, relPath: name, type: 'file', size: 1, mtimeMs: 1 });
      const late = deferred<DirEntry[]>();
      mocks.startWatchFor.mockResolvedValue(undefined);
      mocks.listDir.mockReset().mockReturnValue(late.promise);
      if (when === 'before') revokedDevicesStore.markRevoked(deviceId);
      const view = renderHook(() => useFileTree({ workdir: `/revoked-${when}`, deviceId }));
      onTestFinished(() => {
        view.unmount();
        revokedDevicesStore.clearAll();
      });
      await act(async () => {});
      if (when === 'during') act(() => revokedDevicesStore.markRevoked(deviceId));
      const requested = when === 'before' ? 0 : 1;
      expect(view.result.current).toMatchObject({ initialLoading: false, loadError: 'load-failed' });

      await act(async () => {
        late.resolve([file('stale.txt')]);
        await view.result.current.refresh();
      });
      expect(mocks.listDir).toHaveBeenCalledTimes(requested);
      expect(view.result.current.entries.has('')).toBe(false);
      expect(view.result.current).toMatchObject({ initialLoading: false, loadError: 'load-failed' });

      mocks.listDir.mockResolvedValue([file('current.txt')]);
      await act(async () => revokedDevicesStore.clearRevoked(deviceId));
      expect(mocks.listDir).toHaveBeenCalledTimes(requested + 1);
      expect(view.result.current.entries.get('')).toEqual([file('current.txt')]);
      expect(view.result.current.loadError).toBeNull();
      expect(hasFileTreeWatcher(`/revoked-${when}`, null, deviceId)).toBe(true);
    },
  );

  it('drops an earlier revocation failure once a retry has read a subfolder', async () => {
    const deviceId = 'flapping-peer';
    const guide: DirEntry = { name: 'guide.txt', relPath: 'docs/guide.txt', type: 'file', size: 1, mtimeMs: 1 };
    mocks.startWatchFor.mockResolvedValue(undefined);
    mocks.loadExpandedSet.mockReturnValue(new Set(['docs']));
    mocks.listDir.mockReset().mockImplementation(({ relPath }: { relPath: string }) =>
      relPath === 'docs' ? Promise.resolve([guide]) : new Promise(() => {}));
    revokedDevicesStore.markRevoked(deviceId);
    const view = renderHook(() => useFileTree({ workdir: '/revoked-twice', deviceId }));
    onTestFinished(() => {
      view.unmount();
      revokedDevicesStore.clearAll();
    });
    await act(async () => {});
    expect(view.result.current.loadError).toBe('load-failed');
    await act(async () => revokedDevicesStore.clearRevoked(deviceId));
    expect(view.result.current.loadError).toBeNull();
    expect(view.result.current.loadingPaths.has('')).toBe(true);
    act(() => revokedDevicesStore.markRevoked(deviceId));
    expect(view.result.current.entries.get('docs')).toEqual([guide]);
    expect(view.result.current.loadError).toBeNull();
  });

  it('keeps directories that were read before access was revoked', async () => {
    const deviceId = 'read-peer';
    const root: DirEntry[] = [{ name: 'a.txt', relPath: 'a.txt', type: 'file', size: 1, mtimeMs: 1 }];
    mocks.startWatchFor.mockResolvedValue(undefined);
    mocks.listDir.mockReset().mockResolvedValue(root);
    const view = renderHook(() => useFileTree({ workdir: '/revoked-after-read', deviceId }));
    onTestFinished(() => {
      view.unmount();
      revokedDevicesStore.clearAll();
    });
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));
    await act(async () => {
      revokedDevicesStore.markRevoked(deviceId);
      await view.result.current.refresh();
    });
    expect(view.result.current.entries.get('')).toEqual(root);
    expect(view.result.current.loadError).toBeNull();
    expect(mocks.listDir).toHaveBeenCalledTimes(1);
  });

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

  it.each(['rejected', 'pending', 'confirmed after reads'])('rechecks cached previews when watch startup is %s', async (startup) => {
    const workdir = '/watch-start-' + startup;
    const pending = deferred<undefined>();
    if (startup === 'rejected') mocks.startWatchFor.mockRejectedValueOnce(new Error('ENOSPC'));
    else mocks.startWatchFor.mockReturnValueOnce(pending.promise);
    let version = 'old';
    mocks.listDir.mockResolvedValue([]);
    mocks.readFile.mockImplementation(async ({ relPath }) => ({ ok: true,
      data: { relPath, content: version, size: 3, mtimeMs: 1, truncated: false } }));
    const tree = renderHook(() => useFileTree({ workdir }));
    const view = renderHook(({ file, visible }) => useFileContent(workdir, file, null, null, visible),
      { initialProps: { file: 'other.txt', visible: true } });
    await waitFor(() => expect(view.result.current.content).toMatchObject({ content: 'old' }));
    view.rerender({ file: 'open.txt', visible: true });
    await waitFor(() => expect(view.result.current.content).toMatchObject({ relPath: 'open.txt', content: 'old' }));
    expect(hasFileTreeWatcher(workdir, null, null)).toBe(false);
    if (startup === 'confirmed after reads') {
      version = 'new';
      await act(async () => { pending.resolve(undefined); });
      expect(hasFileTreeWatcher(workdir, null, null)).toBe(true);
    }
    view.rerender({ file: 'open.txt', visible: false });
    version = 'new';
    await act(async () => {
      if (startup === 'pending') pending.resolve(undefined);
      await tree.result.current.refresh();
    });
    expect(mocks.readFile).toHaveBeenCalledTimes(2);
    view.rerender({ file: 'open.txt', visible: true });
    expect(view.result.current.autosaveReady).toBe(false);
    expect(view.result.current.content).toMatchObject({ relPath: 'open.txt', content: 'old' });
    await waitFor(() => expect(view.result.current.content).toMatchObject({ content: 'new' }));
    expect(view.result.current.autosaveReady).toBe(true);
    view.rerender({ file: 'other.txt', visible: true });
    await waitFor(() => expect(view.result.current.content).toMatchObject({ relPath: 'other.txt', content: 'new' }));
    expect(mocks.readFile).toHaveBeenCalledTimes(4);
    expect(mocks.startWatchFor).toHaveBeenCalledTimes(1);
    view.unmount();
    tree.unmount();
  });

  it.each(['rejected', 'ready'])('reuses text across visible file switches only with a confirmed watch (%s)', async (startup) => {
    const workdir = '/visible-switch-' + startup;
    if (startup === 'rejected') mocks.startWatchFor.mockRejectedValueOnce(new Error('ENOSPC'));
    mocks.listDir.mockResolvedValue([]);
    let version = 'old';
    mocks.readFile.mockImplementation(async ({ relPath }) => ({ ok: true,
      data: { relPath, content: version, size: 3, mtimeMs: 1, truncated: false } }));
    const view = renderHook(({ file }) => {
      useFileTree({ workdir });
      return useFileContent(workdir, file);
    }, { initialProps: { file: 'a.txt' } });
    await waitFor(() => expect(view.result.current.content).toMatchObject({ relPath: 'a.txt', content: 'old' }));
    await act(async () => { view.rerender({ file: 'b.txt' }); });
    expect(view.result.current.content).toMatchObject({ relPath: 'b.txt', content: 'old' });
    if (startup === 'rejected') version = 'new';
    await act(async () => { view.rerender({ file: 'a.txt' }); });
    expect(view.result.current.content).toMatchObject({ relPath: 'a.txt', content: version });
    expect(mocks.readFile).toHaveBeenCalledTimes(startup === 'rejected' ? 3 : 2);
    view.unmount();
  });

  it('ignores a late watch acknowledgement after a failed remount and isolates other devices', async () => {
    const workdir = '/watch-remount';
    const previous = deferred<undefined>();
    mocks.startWatchFor.mockReturnValueOnce(previous.promise).mockRejectedValueOnce(new Error('ENOSPC'));
    mocks.listDir.mockResolvedValue([]);
    const first = renderHook(() => useFileTree({ workdir }));
    first.unmount();
    const current = renderHook(() => useFileTree({ workdir }));
    const other = renderHook(() => useFileTree({ workdir, deviceId: 'other' }));
    await act(async () => { previous.resolve(undefined); });
    expect(hasFileTreeWatcher(workdir, null, null)).toBe(false);
    expect(hasFileTreeWatcher(workdir, null, 'other')).toBe(true);
    current.unmount();
    other.unmount();
  });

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

  it('ignores a pre-delete trailing scan and coalesces the acknowledgement with duplicate unlinks', async () => {
    vi.useFakeTimers();
    const workdir = '/delete-during-refresh';
    const file = { name: 'old.txt', relPath: 'old.txt', type: 'file', size: 1, mtimeMs: 1 } as const;
    const first = deferred<DirEntry[]>();
    const trailing = deferred<DirEntry[]>();
    const fresh = deferred<DirEntry[]>();
    mocks.listDir.mockResolvedValueOnce([file]).mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(trailing.promise).mockReturnValueOnce(fresh.promise);
    const view = renderHook(() => useFileTree({ workdir }));
    onTestFinished(() => {
      view.unmount();
      vi.useRealTimers();
    });
    const tick = async () => act(async () => { await vi.advanceTimersByTimeAsync(60); });
    await tick();
    const emit = mocks.eventCallbacks[0];
    emit({ workdir, relPath: file.relPath });
    await tick();
    emit({ workdir, relPath: file.relPath });
    await tick();
    await act(async () => { first.resolve([file]); });
    expect(mocks.listDir).toHaveBeenCalledTimes(3);
    act(() => view.result.current.onFileDeleted(file.relPath));
    expect(view.result.current.entries.get('')).toEqual([]);
    for (let i = 0; i < 10; i++) emit({ workdir, relPath: file.relPath, type: 'unlink' });
    await tick();
    expect(mocks.listDir).toHaveBeenCalledTimes(3);
    await act(async () => { trailing.resolve([file]); });
    expect(view.result.current.entries.get('')).toEqual([]);
    expect(mocks.listDir).toHaveBeenCalledTimes(4);
    const replacement = { ...file, mtimeMs: 2 };
    await act(async () => { fresh.resolve([replacement]); });
    expect(view.result.current.entries.get('')).toEqual([replacement]);
    expect(view.result.current.loadingPaths.size).toBe(0);
  });

  it.each([undefined, 'old-target.txt'])('reads the new content of a recreated file without an unlink event (link target %s)', async (symlinkTarget) => {
    const workdir = '/delete-and-recreate-' + (symlinkTarget ?? 'plain');
    const file = { name: 'note.txt', relPath: 'note.txt', type: 'file', size: 3, mtimeMs: 1 };
    const other = { ...file, name: 'other.txt', relPath: 'other.txt' };
    mocks.listDir.mockResolvedValueOnce([{ ...file, symlinkTarget }, other])
      .mockResolvedValueOnce([other]).mockResolvedValue([file, other]);
    let version = 'old';
    mocks.readFile.mockImplementation(async ({ relPath }) => ({ ok: true,
      data: { relPath, content: version, size: 3, mtimeMs: 1, truncated: false } }));
    const view = renderHook((path: string) => ({
      tree: useFileTree({ workdir }),
      content: useFileContent(workdir, path).content,
    }), { initialProps: file.relPath });
    onTestFinished(() => view.unmount());
    await waitFor(() => expect(view.result.current.content).toMatchObject({ content: 'old' }));
    expect(hasFileTreeWatcher(workdir, null, null)).toBe(true);
    view.rerender(other.relPath);
    await waitFor(() => expect(view.result.current.content).toMatchObject({ relPath: other.relPath }));
    act(() => view.result.current.tree.onFileDeleted(file.relPath));
    await waitFor(() => expect(mocks.listDir).toHaveBeenCalledTimes(2));
    version = 'new';
    await act(async () => { await view.result.current.tree.refresh(); });
    view.rerender(file.relPath);
    await waitFor(() => expect(view.result.current.content).toMatchObject({ relPath: file.relPath, content: 'new' }));
    expect(mocks.readFile).toHaveBeenCalledTimes(3);
  });

  it('discards late deletion acknowledgements after switching hosts or losing access', async () => {
    vi.useFakeTimers();
    const deviceId = 'delete-peer';
    const file = { name: 'keep.txt', relPath: 'keep.txt', type: 'file', size: 1, mtimeMs: 1 };
    mocks.listDir.mockResolvedValue([file]);
    const view = renderHook((remoteHostId: string) => useFileTree({ workdir: '/project', remoteHostId, deviceId }),
      { initialProps: 'first' });
    onTestFinished(() => {
      view.unmount();
      revokedDevicesStore.clearAll();
      vi.useRealTimers();
    });
    const tick = async () => act(async () => { await vi.advanceTimersByTimeAsync(60); });
    await tick();
    const previous = view.result.current.onFileDeleted;
    view.rerender('second');
    await tick();
    act(() => previous(file.relPath));
    await tick();
    expect(view.result.current.entries.get('')).toEqual([file]);
    act(() => revokedDevicesStore.markRevoked(deviceId));
    act(() => view.result.current.onFileDeleted(file.relPath));
    await tick();
    expect(view.result.current.entries.get('')).toEqual([file]);
    expect(mocks.listDir).toHaveBeenCalledTimes(2);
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

  it('joins repeated file events to aliases without revisiting ordinary entries in an unchanged listing', async () => {
    const workdir = '/repeated-alias-projection';
    const readOrdinaryType = vi.fn(() => 'file' as const);
    const plain: DirEntry = {
      name: 'ordinary.md', relPath: 'ordinary.md', size: 1, mtimeMs: 1, symlinkTarget: 'first',
      get type() { return readOrdinaryType(); },
    };
    const alias: DirEntry = {
      name: 'alias', relPath: 'alias', type: 'directory', size: 0, mtimeMs: 1, symlinkTarget: 'first',
    };
    mocks.listDir.mockResolvedValue([plain, alias]);
    const view = renderHook(() => useFileTree({ workdir }));
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));

    const resolve = (event: string) => [...fileTreeEventPaths(workdir, event, null, null)];
    expect(resolve('first/note.md')).toEqual(['first/note.md', 'alias/note.md']);
    readOrdinaryType.mockClear();
    expect(resolve('first/second.md')).toEqual(['first/second.md', 'alias/second.md']);
    expect(resolve('unrelated/note.md')).toEqual(['unrelated/note.md']);
    expect(readOrdinaryType).not.toHaveBeenCalled();

    mocks.listDir.mockResolvedValue([plain, { ...alias, symlinkTarget: 'second' }]);
    await act(() => view.result.current.refresh());
    expect(resolve('first/note.md')).toEqual(['first/note.md']);
    expect(resolve('second/note.md')).toEqual(['second/note.md', 'alias/note.md']);
    view.unmount();
  });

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

describe('useFileTree showIgnoredDirs option', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.eventCallbacks.length = 0;
    mocks.listDir.mockResolvedValue([]);
    mocks.fileBrowserApiFor.mockReturnValue({ listDir: mocks.listDir });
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
    expect(mocks.listDir).toHaveBeenCalledTimes(2);
    expect(
      mocks.listDir.mock.calls.map((c) => c[0].showIgnoredDirs),
    ).toEqual([false, true]);
    hidden.unmount();
    revealed.unmount();
  });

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

  it('切开关继承整棵可见树，不回到 initialLoading 空白', async () => {
    const hiddenEntries: readonly DirEntry[] = [
      { name: 'src', relPath: 'src', type: 'directory', size: 0, mtimeMs: 1 },
    ];
    const revealedEntries: readonly DirEntry[] = [
      { name: 'node_modules', relPath: 'node_modules', type: 'directory', size: 0, mtimeMs: 1 },
      { name: 'src', relPath: 'src', type: 'directory', size: 0, mtimeMs: 1 },
    ];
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
    expect(view.result.current.initialLoading).toBe(false);
    expect(view.result.current.entries.get('')).toEqual(hiddenEntries);

    await act(async () => {
      pending.resolve(revealedEntries);
      await Promise.resolve();
    });
    await waitFor(() => expect(view.result.current.entries.get('')).toEqual(revealedEntries));

    view.unmount();
  });

  it('关开关首帧就滤掉被忽略目录,不等新数据', async () => {
    const revealedRoot: readonly DirEntry[] = [
      { name: 'src', relPath: 'src', type: 'directory', size: 0, mtimeMs: 1 },
      { name: 'node_modules', relPath: 'node_modules', type: 'directory', size: 0, mtimeMs: 1 },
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

    expect(view.result.current.entries.get('')?.map((e) => e.name)).toEqual(['src', 'README.md']);

    view.unmount();
  });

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

    const pendingRoot = deferred<readonly DirEntry[]>();
    mocks.listDir.mockImplementation((args: { showIgnoredDirs?: boolean }) => {
      if (args.showIgnoredDirs) return Promise.resolve(revealedRoot);
      return pendingRoot.promise;
    });
    mocks.listDir.mockClear();

    await act(async () => {
      view.rerender({ reveal: false });
    });

    expect(view.result.current.initialLoading).toBe(false);
    expect(view.result.current.entries.get('')?.map((e) => e.name)).toEqual(['src']);
    expect(view.result.current.entries.has('node_modules')).toBe(false);
    expect(view.result.current.expanded.has('node_modules')).toBe(false);
    const hiddenCalls = mocks.listDir.mock.calls.filter((c) => c[0].showIgnoredDirs === false);
    expect(hiddenCalls.map((c) => c[0].relPath)).toEqual(['']);

    await act(async () => {
      pendingRoot.resolve(hiddenRoot);
      await Promise.resolve();
    });
    await waitFor(() => expect(view.result.current.entries.get('')).toEqual(hiddenRoot));
    expect(view.result.current.expanded.has('node_modules')).toBe(false);

    view.unmount();
  });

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

    const hiddenWrites = mocks.saveExpandedSet.mock.calls
      .filter((call) => (call[2] as { showIgnoredDirs?: boolean } | undefined)?.showIgnoredDirs === false)
      .map((call) => call[1] as Set<string>);
    expect(hiddenWrites.length).toBeGreaterThan(0);
    const lastWrite = hiddenWrites.at(-1)!;
    expect(lastWrite.has('docs')).toBe(true);
    expect(lastWrite.has('node_modules')).toBe(false);

    expect(view.result.current.expanded.has('docs')).toBe(true);
    expect(view.result.current.expanded.has('node_modules')).toBe(false);

    view.unmount();
  });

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

    const revealWrites = mocks.saveExpandedSet.mock.calls
      .filter((call) => (call[2] as { showIgnoredDirs?: boolean } | undefined)?.showIgnoredDirs === true)
      .map((call) => call[1] as Set<string>);
    expect(revealWrites.every((set) => set.has('node_modules'))).toBe(true);
    expect(view.result.current.expanded.has('node_modules')).toBe(true);

    view.unmount();
  });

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
    mocks.loadExpandedSet.mockImplementation(
      (_workdir: string, opts?: { showIgnoredDirs?: boolean }) =>
        opts?.showIgnoredDirs ? new Set(['packages/node_modules']) : new Set<string>(),
    );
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
    expect(view.result.current.expanded.has('packages/node_modules')).toBe(true);

    await act(async () => {
      pendingRevealRoot.resolve(revealedRoot);
      await Promise.resolve();
    });
    await waitFor(() => expect(view.result.current.entries.get('')).toEqual(revealedRoot));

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
          : new Set(['packages']),
    );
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
    expect(view.result.current.expanded.has('packages/node_modules')).toBe(true);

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
          : new Set(['packages']),
    );
    const revealNodeModules = deferred<readonly DirEntry[]>();
    mocks.listDir.mockImplementation((args: { relPath?: string; showIgnoredDirs?: boolean }) => {
      if (args.showIgnoredDirs) {
        if ((args.relPath ?? '') === '') return Promise.resolve(revealedRoot);
        if (args.relPath === 'packages') return Promise.resolve(revealedPackages);
        return revealNodeModules.promise;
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
    await waitFor(() => expect(view.result.current.entries.get('')).toEqual(revealedRoot));
    expect(view.result.current.entries.has('src')).toBe(false);

    await act(async () => {
      view.rerender({ reveal: false });
    });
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

    await act(async () => {
      revealSrcPending.resolve(hiddenSrc);
      await Promise.resolve();
    });
    view.unmount();
  });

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

    expect(view.result.current.entries.get('packages')?.map((e) => e.name)).toEqual(['foo']);
    expect(view.result.current.entries.get('packages/foo')?.map((e) => e.name)).toEqual(['src']);

    await act(async () => {
      pendingRoot.resolve(revealedRoot);
      await Promise.resolve();
    });
    expect(view.result.current.expanded.has('packages/node_modules')).toBe(false);
    expect(view.result.current.expanded.has('packages/foo/node_modules')).toBe(false);
    expect(view.result.current.expanded.has('packages/foo')).toBe(true);

    view.unmount();
  });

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
    expect(mocks.listDir).toHaveBeenCalledWith(
      expect.objectContaining({ relPath: 'packages', showIgnoredDirs: true }),
    );

    view.unmount();
  });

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

    expect(view.result.current.entries.has('node_modules')).toBe(false);
    expect(view.result.current.entries.has('node_modules/pkg')).toBe(false);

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

    await act(async () => {
      view.rerender({ reveal: false });
    });
    expect(view.result.current.expanded.has('node_modules')).toBe(false);

    mocks.saveExpandedSet.mockClear();
    await act(async () => {
      view.result.current.toggleFolder('src');
    });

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

  it('创建隐藏 store 时即剪掉继承的 reveal-only 展开位(根请求失败也不残留)', async () => {
    const revealedRoot: readonly DirEntry[] = [
      { name: 'src', relPath: 'src', type: 'directory', size: 0, mtimeMs: 1 },
      { name: 'node_modules', relPath: 'node_modules', type: 'directory', size: 0, mtimeMs: 1 },
    ];
    const revealedChild: readonly DirEntry[] = [
      { name: 'pkg', relPath: 'node_modules/pkg', type: 'directory', size: 0, mtimeMs: 1 },
    ];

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

  it('切开关后根请求失败:清掉借来的旧树让错误可见', async () => {
    const hiddenRoot: readonly DirEntry[] = [
      { name: 'src', relPath: 'src', type: 'directory', size: 0, mtimeMs: 1 },
    ];
    mocks.listDir.mockImplementation((args: { relPath?: string; showIgnoredDirs?: boolean }) => {
      if (args.showIgnoredDirs) return Promise.reject(new Error('boom'));
      if (args.relPath) return Promise.resolve([]);
      return Promise.resolve(hiddenRoot);
    });

    const view = renderHook(
      ({ reveal }: { reveal: boolean }) =>
        useFileTree({ workdir: '/workdir-seed-fail', showIgnoredDirs: reveal }),
      { initialProps: { reveal: false } },
    );
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));

    await act(async () => {
      view.rerender({ reveal: true });
    });
    await waitFor(() => expect(view.result.current.loadError).toBe('load-failed'));
    expect(view.result.current.entries.size).toBe(0);
    expect(view.result.current.initialLoading).toBe(false);
    view.unmount();
  });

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

    await act(async () => {
      view.rerender({ reveal: true });
    });
    await waitFor(() => expect(view.result.current.entries.get('')).toHaveLength(2));

    failRevealRoot = true;
    await act(async () => {
      await view.result.current.refresh();
    });
    await waitFor(() => expect(view.result.current.loadError).toBe('load-failed'));
    expect(view.result.current.entries.get('')).toHaveLength(2);
    view.unmount();
  });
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

    await act(async () => {
      view.result.current.toggleFolder('src');
    });
    await waitFor(() => expect(view.result.current.entries.has('src')).toBe(true));
    await act(async () => {
      view.rerender({ reveal: true });
    });
    await act(async () => {
      expect(revealSrcResolvers.length).toBeGreaterThan(0);
      revealSrcResolvers[0]([srcFiles[0]]);
    });
    await waitFor(() => expect(view.result.current.entries.get('src')).toHaveLength(1));

    await act(async () => {
      rejectRevealRoot(new Error('boom'));
    });
    await waitFor(() => expect(view.result.current.loadError).toBe('load-failed'));
    expect(view.result.current.entries.size).toBe(0);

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

  it('瞬态失败保持未知并在重连后重探', async () => {
    mocks.reconnectEpoch.current = 0;
    mocks.deviceSupportsRevealIgnoredDirs.mockImplementation(async () => null);
    const view = renderHook(() =>
      useFileTree({ workdir: '/workdir-flaky', deviceId: 'device-flaky', showIgnoredDirs: true }),
    );
    await waitFor(() => expect(mocks.deviceSupportsRevealIgnoredDirs).toHaveBeenCalledTimes(1));
    expect(view.result.current.showIgnoredDirsSupported).toBe(null);
    await waitFor(() =>
      expect(mocks.listDir).toHaveBeenCalledWith(
        expect.objectContaining({ showIgnoredDirs: true }),
      ),
    );

    mocks.deviceSupportsRevealIgnoredDirs.mockImplementation(async () => true);
    mocks.reconnectEpoch.current = 1;
    view.rerender();
    await waitFor(() => expect(view.result.current.showIgnoredDirsSupported).toBe(true));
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

    mocks.deviceSupportsRevealIgnoredDirs.mockImplementation(async () => true);
    mocks.reconnectEpoch.current = 2;
    view.rerender();
    await waitFor(() => expect(view.result.current.showIgnoredDirsSupported).toBe(true));
    view.unmount();
  });
});

describe('useFileTree restore batching', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.eventCallbacks.length = 0;
    mocks.fileBrowserApiFor.mockReturnValue({ listDir: mocks.listDir, readFile: mocks.readFile });
    mocks.loadExpandedSet.mockImplementation(() => new Set<string>());
  });

  it('batches 200 restored directories into frame-paced renders instead of emitting per directory', async () => {
    vi.useFakeTimers();
    try {
      const dirs: DirEntry[] = Array.from({ length: 200 }, (_, i) => ({
        name: `dir-${i}`,
        relPath: `dir-${i}`,
        type: 'directory',
        size: 0,
        mtimeMs: 1,
      }));
      mocks.loadExpandedSet.mockReturnValue(new Set(dirs.map((d) => d.relPath)));
      mocks.listDir.mockImplementation(
        ({ relPath }: { relPath: string }) =>
          new Promise<readonly DirEntry[]>((resolve) => {
            setTimeout(() => {
              resolve(
                relPath === ''
                  ? dirs
                  : [
                      {
                        name: 'index.ts',
                        relPath: `${relPath}/index.ts`,
                        type: 'file',
                        size: 100,
                        mtimeMs: 1,
                      },
                    ],
              );
            }, 2);
          }),
      );

      let renders = 0;
      const view = renderHook(() => {
        renders += 1;
        return useFileTree({ workdir: '/restore-batch-200' });
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });

      expect(view.result.current.initialLoading).toBe(false);
      expect(view.result.current.entries.size).toBe(201);
      expect(view.result.current.loadingPaths.size).toBe(0);
      expect(view.result.current.entries.get('dir-199')?.[0]?.relPath).toBe('dir-199/index.ts');
      expect(renders).toBeLessThanOrEqual(20);
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('commits root immediately, coalesces non-root completions per frame, and flushes before interactive actions', async () => {
    vi.useFakeTimers();
    try {
      const rootEntries: DirEntry[] = [
        { name: 'a', relPath: 'a', type: 'directory', size: 0, mtimeMs: 1 },
        { name: 'b', relPath: 'b', type: 'directory', size: 0, mtimeMs: 1 },
        { name: 'c', relPath: 'c', type: 'directory', size: 0, mtimeMs: 1 },
      ];
      mocks.loadExpandedSet.mockReturnValue(new Set(['a', 'b', 'c']));
      const pending = new Map<string, Deferred<readonly DirEntry[]>>();
      mocks.listDir.mockImplementation(({ relPath }: { relPath: string }) => {
        const req = deferred<readonly DirEntry[]>();
        pending.set(relPath, req);
        return req.promise;
      });

      let renders = 0;
      const view = renderHook(() => {
        renders += 1;
        return useFileTree({ workdir: '/restore-batch-root-first' });
      });

      await act(async () => {
        pending.get('')!.resolve(rootEntries);
        await Promise.resolve();
      });
      expect(view.result.current.entries.get('')).toEqual(rootEntries);
      expect(view.result.current.loadingPaths.has('')).toBe(false);

      const rendersAfterRoot = renders;
      await act(async () => {
        pending.get('a')!.resolve([{ name: 'a.ts', relPath: 'a/a.ts', type: 'file', size: 1, mtimeMs: 1 }]);
        pending.get('b')!.resolve([{ name: 'b.ts', relPath: 'b/b.ts', type: 'file', size: 1, mtimeMs: 1 }]);
        await Promise.resolve();
      });
      expect(renders).toBe(rendersAfterRoot);

      act(() => {
        view.result.current.toggleFolder('a');
      });
      expect(view.result.current.entries.get('a')?.[0]?.name).toBe('a.ts');
      expect(view.result.current.entries.get('b')?.[0]?.name).toBe('b.ts');
      expect(view.result.current.loadingPaths.has('a')).toBe(false);
      expect(view.result.current.loadingPaths.has('b')).toBe(false);

      await act(async () => {
        pending.get('c')!.resolve([{ name: 'c.ts', relPath: 'c/c.ts', type: 'file', size: 1, mtimeMs: 1 }]);
        await Promise.resolve();
      });
      expect(view.result.current.initialLoading).toBe(false);
      expect(view.result.current.entries.get('c')?.[0]?.name).toBe('c.ts');
      expect(view.result.current.loadingPaths.size).toBe(0);
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('handles non-root ENOENT errors during batched restore and cancels pending flush on unmount', async () => {
    vi.useFakeTimers();
    try {
      mocks.loadExpandedSet.mockReturnValue(new Set(['gone', 'slow']));
      const slowReq = deferred<readonly DirEntry[]>();
      mocks.listDir.mockImplementation(({ relPath }: { relPath: string }) => {
        if (relPath === '') {
          return Promise.resolve([{ name: 'slow', relPath: 'slow', type: 'directory', size: 0, mtimeMs: 1 }]);
        }
        if (relPath === 'gone') {
          return Promise.reject(Object.assign(new Error('not found'), { code: 'ENOENT' }));
        }
        return slowReq.promise;
      });

      const view = renderHook(() => useFileTree({ workdir: '/restore-batch-enoent' }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
      });
      expect(view.result.current.entries.has('gone')).toBe(false);
      expect(view.result.current.loadingPaths.has('gone')).toBe(false);
      expect(view.result.current.loadError).toBeNull();

      view.unmount();
      await act(async () => {
        slowReq.resolve([]);
        await vi.advanceTimersByTimeAsync(50);
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops queued restore batch entries when root removes a seeded directory before flush', async () => {
    vi.useFakeTimers();
    try {
      const staleDir: DirEntry = { name: 'stale', relPath: 'stale', type: 'directory', size: 0, mtimeMs: 1 };
      const keepDir: DirEntry = { name: 'keep', relPath: 'keep', type: 'directory', size: 0, mtimeMs: 1 };
      const staleFile: DirEntry = { name: 'old.ts', relPath: 'stale/old.ts', type: 'file', size: 5, mtimeMs: 1 };
      const pendingRevealRoot = deferred<readonly DirEntry[]>();
      const pendingRevealStale = deferred<readonly DirEntry[]>();

      mocks.listDir.mockImplementation((args: { relPath?: string; showIgnoredDirs?: boolean }) => {
        if (!args.showIgnoredDirs) {
          if ((args.relPath ?? '') === '') return Promise.resolve([staleDir, keepDir]);
          if (args.relPath === 'stale') return Promise.resolve([staleFile]);
          return Promise.resolve([]);
        }
        if ((args.relPath ?? '') === '') return pendingRevealRoot.promise;
        if (args.relPath === 'stale') return pendingRevealStale.promise;
        return Promise.resolve([]);
      });

      const view = renderHook(
        ({ reveal }: { reveal: boolean }) =>
          useFileTree({ workdir: '/restore-batch-drop-removed', showIgnoredDirs: reveal }),
        { initialProps: { reveal: false } },
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(30);
      });
      expect(view.result.current.initialLoading).toBe(false);

      await act(async () => {
        view.result.current.toggleFolder('stale');
        await Promise.resolve();
      });
      expect(view.result.current.entries.get('stale')).toEqual([staleFile]);

      await act(async () => {
        view.rerender({ reveal: true });
        await Promise.resolve();
      });

      await act(async () => {
        pendingRevealStale.resolve([
          { name: 'fresh-before-delete.ts', relPath: 'stale/fresh-before-delete.ts', type: 'file', size: 9, mtimeMs: 2 },
        ]);
        await Promise.resolve();
      });

      await act(async () => {
        pendingRevealRoot.resolve([keepDir]);
        await Promise.resolve();
      });

      expect(view.result.current.entries.has('stale')).toBe(false);
      expect(view.result.current.expanded.has('stale')).toBe(false);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(view.result.current.entries.has('stale')).toBe(false);
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('discards queued restore batch entries and reloads when root retargets a symlink directory', async () => {
    vi.useFakeTimers();
    try {
      const aliasV1: DirEntry = {
        name: 'alias',
        relPath: 'alias',
        type: 'directory',
        size: 0,
        mtimeMs: 1,
        symlinkTarget: 'v1',
      };
      const aliasV2: DirEntry = { ...aliasV1, symlinkTarget: 'v2', mtimeMs: 2 };
      const v1File: DirEntry = { name: 'v1.ts', relPath: 'alias/v1.ts', type: 'file', size: 1, mtimeMs: 1 };
      const v2File: DirEntry = { name: 'v2.ts', relPath: 'alias/v2.ts', type: 'file', size: 2, mtimeMs: 2 };
      const pendingRevealRoot = deferred<readonly DirEntry[]>();
      const pendingFirstRevealAlias = deferred<readonly DirEntry[]>();
      let revealAliasCalls = 0;

      mocks.listDir.mockImplementation((args: { relPath?: string; showIgnoredDirs?: boolean }) => {
        if (!args.showIgnoredDirs) {
          return Promise.resolve((args.relPath ?? '') === '' ? [aliasV1] : [v1File]);
        }
        if ((args.relPath ?? '') === '') return pendingRevealRoot.promise;
        revealAliasCalls += 1;
        return revealAliasCalls === 1 ? pendingFirstRevealAlias.promise : Promise.resolve([v2File]);
      });

      const view = renderHook(
        ({ reveal }: { reveal: boolean }) =>
          useFileTree({ workdir: '/restore-batch-retarget', showIgnoredDirs: reveal }),
        { initialProps: { reveal: false } },
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(30);
      });
      await act(async () => {
        view.result.current.toggleFolder('alias');
        await Promise.resolve();
      });
      expect(view.result.current.entries.get('alias')).toEqual([v1File]);

      await act(async () => {
        view.rerender({ reveal: true });
        await Promise.resolve();
      });

      await act(async () => {
        pendingFirstRevealAlias.resolve([
          { name: 'stale-v1.ts', relPath: 'alias/stale-v1.ts', type: 'file', size: 3, mtimeMs: 2 },
        ]);
        await Promise.resolve();
      });

      await act(async () => {
        pendingRevealRoot.resolve([aliasV2]);
        await vi.advanceTimersByTimeAsync(50);
      });

      expect(revealAliasCalls).toBe(2);
      expect(view.result.current.entries.get('alias')).toEqual([v2File]);
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('useFileTree rereads after the watcher lost events', () => {
  const dir = (name: string): DirEntry => ({ name, relPath: name, type: 'directory' }) as DirEntry;
  const file = (relPath: string): DirEntry =>
    ({ name: relPath.split('/').pop()!, relPath, type: 'file' }) as DirEntry;

  async function openTree(workdir: string, holdRestore = false) {
    vi.clearAllMocks();
    mocks.eventCallbacks.length = 0;
    mocks.fileBrowserApiFor.mockReturnValue({ listDir: mocks.listDir, readFile: mocks.readFile });
    mocks.loadExpandedSet.mockImplementation(() => new Set<string>(['src']));
    const disk = new Map<string, DirEntry[]>([['', [dir('src')]], ['src', [file('src/a.ts')]]]);
    const listed: string[] = [];
    const held: Array<() => void> = [];
    const gate = { hold: holdRestore };
    mocks.listDir.mockImplementation(async (...args: unknown[]) => {
      const relPath = (args.find((a) => typeof a === 'object' && a !== null) as { relPath?: string } | undefined)?.relPath
        ?? (args[1] as string);
      listed.push(relPath);
      const result = disk.get(relPath) ?? [];
      if (gate.hold) await new Promise<void>((release) => held.push(release));
      return result;
    });
    const view = renderHook(() => useFileTree({ workdir }));
    onTestFinished(() => view.unmount());
    if (!holdRestore) {
      await waitFor(() => expect(view.result.current.entries.get('src')).toEqual([file('src/a.ts')]));
      listed.length = 0;
    }
    const emit = (type: string, relPath: string) =>
      act(() => { for (const cb of [...mocks.eventCallbacks]) cb({ workdir, type, relPath }); });
    return { view, disk, listed, held, gate, emit };
  }

  // real-wait: the hook coalesces file events on a real timer
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 150)); });

  it('shows files that never produced an event and keeps folders expanded', async () => {
    const tree = await openTree('/rescan-basic');
    tree.disk.set('src', [file('src/a.ts'), file('src/missed.ts')]);
    tree.emit('rescan', '');
    await waitFor(() => expect(tree.view.result.current.entries.get('src')).toEqual([file('src/a.ts'), file('src/missed.ts')]));
    expect([...tree.view.result.current.expanded]).toContain('src');
  });

  it('merges a burst of signals and never runs rereads side by side', async () => {
    const tree = await openTree('/rescan-burst');
    tree.gate.hold = true;
    tree.emit('rescan', '');
    await settle();
    for (let i = 1; i < 20; i += 1) tree.emit('rescan', '');
    await settle();
    expect([...tree.listed].sort()).toEqual(['', 'src']);
    tree.gate.hold = false;
    await act(async () => { for (const release of tree.held.splice(0)) release(); });
    await settle();
    expect(tree.listed.filter((p) => p === 'src')).toHaveLength(2);
  });

  it('rereads a directory whose trailing read started while waiting for another directory', async () => {
    const tree = await openTree('/rescan-trailing');
    tree.gate.hold = true;
    tree.emit('add', 'root.ts');
    await settle();
    tree.emit('rescan', '');
    tree.emit('add', 'src/b.ts');
    await settle();
    tree.emit('add', 'src/c.ts');
    await settle();
    expect(tree.listed).toEqual(['', 'src']);
    await act(async () => { tree.held.splice(1, 1)[0](); });
    expect(tree.listed).toEqual(['', 'src', 'src']);
    tree.disk.set('src', [file('src/missed.ts')]);
    tree.emit('rescan', '');
    tree.gate.hold = false;
    await act(async () => { tree.held.shift()!(); });
    await act(async () => { tree.held.shift()!(); });
    expect(tree.view.result.current.entries.get('src')).toEqual([file('src/missed.ts')]);
  });

  it('does not lose a signal that arrives during a reread', async () => {
    const tree = await openTree('/rescan-during');
    tree.gate.hold = true;
    tree.emit('rescan', '');
    await settle();
    tree.disk.set('src', [file('src/a.ts'), file('src/late.ts')]);
    tree.emit('rescan', '');
    await settle();
    tree.gate.hold = false;
    await act(async () => { for (const release of tree.held.splice(0)) release(); });
    await waitFor(() => expect(tree.view.result.current.entries.get('src')).toEqual([file('src/a.ts'), file('src/late.ts')]));
  });

  it.each([1, 3])('rereads once after the initial restore when %i signals arrive during it', async (signals) => {
    const tree = await openTree(`/rescan-restoring-${signals}`, true);
    await waitFor(() => expect([...tree.listed].sort()).toEqual(['', 'src']));
    tree.disk.set('src', [file('src/a.ts'), file('src/during-restore.ts')]);
    for (let i = 0; i < signals; i += 1) tree.emit('rescan', '');
    tree.gate.hold = false;
    await act(async () => { for (const release of tree.held.splice(0)) release(); });
    await waitFor(() => expect(tree.view.result.current.entries.get('src'))
      .toEqual([file('src/a.ts'), file('src/during-restore.ts')]));
    await settle();
    expect(tree.view.result.current.loadingPaths.size).toBe(0);
    expect(tree.listed.filter((p) => p === 'src')).toHaveLength(2);
  });

  it('reads nothing when the tree is closed while a reread waits for an earlier read', async () => {
    const tree = await openTree('/rescan-unmount');
    tree.gate.hold = true;
    tree.emit('add', 'src/b.ts');
    await settle();
    expect(tree.listed).toEqual(['src']);
    tree.emit('rescan', '');
    tree.view.unmount();
    tree.listed.length = 0;
    tree.gate.hold = false;
    await act(async () => { for (const release of tree.held.splice(0)) release(); });
    await settle();
    expect(tree.listed).toEqual([]);
  });
});
