// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetRemoteComposerGhostsCacheForTests,
  useRemoteComposerGhosts,
} from '../useRemoteComposerGhosts';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { sharedTaskHostPeer } from '@cindy/device-link';

const invoke = vi.fn();
// The hook installs one module-level push listener for the cache's lifetime.
let pushListener: ((push: unknown, stamp?: unknown) => void) | undefined;
const catalog = (id: string) => [{ manifest: { id, name: id, command: id }, enabled: true }];
function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
beforeEach(() => {
  invoke.mockReset();
  setDataOwnerGeneration('owner');
  Object.assign(window, {
    electronAPI: {
      deviceLink: {
        invoke,
        onRemotePush: (listener: typeof pushListener) => {
          pushListener = listener;
          return () => {};
        },
      },
    },
  });
});
afterEach(cleanup);

describe('remote composer plugins', () => {
  it('sends an empty directory for a folderless remote draft', async () => {
    invoke.mockResolvedValue(catalog('remote'));
    const { result } = renderHook(() => useRemoteComposerGhosts('a', undefined, true, 0));
    await waitFor(() => expect(result.current.ghosts[0]?.manifest.id).toBe('remote'));
    // JSON transport would turn [undefined] into [null], which the host rejects.
    expect(invoke).toHaveBeenCalledExactlyOnceWith('a', 'ghosts:composer-list', ['', { iconRefs: 1 }]);
  });
  it('reports held icons and fills the icons a new host omitted', async () => {
    const ref = 'a'.repeat(32);
    const icon = 'data:image/png;base64,AA==';
    const entry = { manifest: { id: 'art', name: 'art' }, enabled: true, iconRef: ref };
    invoke
      .mockResolvedValueOnce([{ ...entry, iconDataUrl: icon }])
      .mockResolvedValue([entry]);
    const { result, rerender } = renderHook(
      ({ dir }) => useRemoteComposerGhosts('icons', dir, false, 0),
      { initialProps: { dir: '/one' } },
    );
    await waitFor(() => expect(result.current.ghosts[0]?.iconDataUrl).toBe(icon));
    rerender({ dir: '/two' });
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
    expect(invoke).toHaveBeenLastCalledWith('icons', 'ghosts:composer-list', [
      '/two',
      { iconRefs: 1, knownIcons: [ref] },
    ]);
    await waitFor(() => expect(result.current.ghosts[0]?.iconDataUrl).toBe(icon));
  });
  it('renders immediately and drops late responses after switching device or directory', async () => {
    const old = deferred();
    const next = deferred();
    invoke
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(next.promise)
      .mockResolvedValue(catalog('project'));
    const { result, rerender } = renderHook(
      ({ device, dir }) => useRemoteComposerGhosts(device, dir, false, 0),
      { initialProps: { device: 'a', dir: '/a' } },
    );
    expect(result.current.ghosts).toEqual([]);
    rerender({ device: 'b', dir: '/b' });
    await act(async () => {
      next.resolve(catalog('b'));
    });
    expect(result.current.ghosts[0]?.manifest.id).toBe('b');
    await act(async () => {
      old.resolve(catalog('a'));
    });
    expect(result.current.ghosts[0]?.manifest.id).toBe('b');
    rerender({ device: 'b', dir: '/project' });
    expect(result.current.ghosts).toEqual([]);
    await waitFor(() => expect(result.current.ghosts[0]?.manifest.id).toBe('project'));
    expect(invoke).toHaveBeenLastCalledWith('b', 'ghosts:composer-list', ['/project', { iconRefs: 1 }]);
  });

  it('retries failed/old-host responses, refreshes a minute-old catalog on open/reconnect, and does not fetch on close', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    invoke
      .mockRejectedValueOnce(new Error('CHANNEL_NOT_ALLOWED'))
      .mockResolvedValue(catalog('remote'));
    const { result, rerender } = renderHook(
      ({ open, epoch }) => useRemoteComposerGhosts('a', undefined, open, epoch),
      { initialProps: { open: false, epoch: 0 } },
    );
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.ghosts).toEqual([]);
    act(() => result.current.reload());
    await waitFor(() => expect(result.current.ghosts[0]?.manifest.id).toBe('remote'));
    // A fresh catalog is reused when the menu opens or the link reconnects.
    rerender({ open: true, epoch: 0 });
    rerender({ open: false, epoch: 1 });
    expect(invoke).toHaveBeenCalledTimes(2);
    now += 60_000;
    rerender({ open: true, epoch: 1 });
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(3));
    rerender({ open: false, epoch: 1 });
    expect(invoke).toHaveBeenCalledTimes(3);
    now += 60_000;
    rerender({ open: false, epoch: 2 });
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(4));
    vi.restoreAllMocks();
  });

  // 2026-11-04: the ~1 MB catalog was read again on every remote composer mount (twice:
  // mount and its first connected epoch), and the transfer cache rarely held it. Mounts
  // share one read; a host "plugins" change re-reads at once.
  it('shares one catalog read across composer mounts and re-reads when the host plugins change', async () => {
    invoke.mockResolvedValue(catalog('remote'));
    const first = renderHook(({ epoch }) => useRemoteComposerGhosts('a', '/a', false, epoch), {
      initialProps: { epoch: 0 },
    });
    first.rerender({ epoch: 1 });
    await waitFor(() => expect(first.result.current.ghosts[0]?.manifest.id).toBe('remote'));
    first.unmount();
    const second = renderHook(() => useRemoteComposerGhosts('a', '/a', false, 1));
    expect(second.result.current.ghosts[0]?.manifest.id).toBe('remote');
    expect(invoke).toHaveBeenCalledTimes(1);

    invoke.mockResolvedValue(catalog('updated'));
    act(() =>
      pushListener?.({
        deviceId: 'b',
        channel: 'maker:remote-resources:changed',
        payload: { collectionId: 'plugins' },
      }),
    );
    act(() =>
      pushListener?.({
        deviceId: 'a',
        channel: 'maker:remote-resources:changed',
        payload: { collectionId: 'teammates' },
      }),
    );
    expect(invoke).toHaveBeenCalledTimes(1);
    act(() =>
      pushListener?.({
        deviceId: 'a',
        channel: 'maker:remote-resources:changed',
        payload: { collectionId: 'plugins' },
      }),
    );
    await waitFor(() => expect(second.result.current.ghosts[0]?.manifest.id).toBe('updated'));
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  // PR #8808 review: a read started before a plugin change must not be cached as the
  // new list, and a copy kept after its composer unmounted must still be dropped.
  it('drops a pre-change read and an unmounted copy when the host plugins change', async () => {
    const pluginsChanged = () =>
      act(() =>
        pushListener?.({
          deviceId: 'c',
          channel: 'maker:remote-resources:changed',
          payload: { collectionId: 'plugins' },
        }),
      );
    const before = deferred();
    invoke.mockReturnValueOnce(before.promise).mockResolvedValue(catalog('after'));
    const first = renderHook(() => useRemoteComposerGhosts('c', '/c', false, 0));
    pluginsChanged();
    await waitFor(() => expect(first.result.current.ghosts[0]?.manifest.id).toBe('after'));
    await act(async () => {
      before.resolve(catalog('before'));
    });
    expect(first.result.current.ghosts[0]?.manifest.id).toBe('after');
    expect(first.result.current.failed).toBe(false);
    first.unmount();

    // Changed while no composer for this computer is mounted.
    invoke.mockResolvedValue(catalog('later'));
    pluginsChanged();
    const second = renderHook(() => useRemoteComposerGhosts('c', '/c', false, 0));
    await waitFor(() => expect(second.result.current.ghosts[0]?.manifest.id).toBe('later'));
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it('rejects malformed payloads and does not fall back to local plugins', async () => {
    invoke.mockResolvedValue({ ghosts: catalog('local') });
    const { result } = renderHook(() => useRemoteComposerGhosts('a', '/a', false, 0));
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.ghosts).toEqual([]);
  });

  it('ignores an in-flight response after the account changes', async () => {
    const pending = deferred();
    invoke.mockReturnValue(pending.promise);
    const { result } = renderHook(() => useRemoteComposerGhosts('a', '/a', false, 0));
    setDataOwnerGeneration('another-owner');
    await act(async () => {
      pending.resolve(catalog('private'));
    });
    expect(result.current.ghosts).toEqual([]);
  });

  it('does not request a local or unresolved device catalog', () => {
    const { rerender } = renderHook(
      ({ device }: { device: string | null | undefined }) =>
        useRemoteComposerGhosts(device, '/a', true, 0),
      { initialProps: { device: null as string | null | undefined } },
    );
    rerender({ device: undefined });
    rerender({ device: sharedTaskHostPeer('task', 'host') });
    expect(invoke).not.toHaveBeenCalled();
  });

  it('hydrates persisted plugin icons before the first remote catalog read and persists new icons', async () => {
    __resetRemoteComposerGhostsCacheForTests();
    const refCached = 'c'.repeat(32);
    const refNew = 'd'.repeat(32);
    const cachedDataUrl = 'data:image/png;base64,CC==';
    const newDataUrl = 'data:image/png;base64,DD==';
    const getPluginIcons = vi.fn(async () => ({
      refs: [refCached],
      icons: { [refCached]: cachedDataUrl },
    }));
    const putPluginIcons = vi.fn(async () => ({ ok: true as const }));
    Object.assign(window, {
      electronAPI: {
        deviceLink: {
          invoke,
          onRemotePush: (listener: typeof pushListener) => {
            pushListener = listener;
            return () => {};
          },
          mirrorCache: { getPluginIcons, putPluginIcons },
        },
      },
    });
    invoke.mockResolvedValueOnce([
      { manifest: { id: 'cached-plug', name: 'Cached' }, enabled: true, iconRef: refCached },
      { manifest: { id: 'new-plug', name: 'New' }, enabled: true, iconRef: refNew, iconDataUrl: newDataUrl },
    ]);

    const { result } = renderHook(() => useRemoteComposerGhosts('persisted-dev', '/repo', false, 0));
    await waitFor(() => expect(result.current.ghosts).toHaveLength(2));
    expect(getPluginIcons).toHaveBeenCalledExactlyOnceWith('persisted-dev');
    expect(invoke).toHaveBeenCalledExactlyOnceWith('persisted-dev', 'ghosts:composer-list', [
      '/repo',
      { iconRefs: 1, knownIcons: [refCached] },
    ]);
    expect(result.current.ghosts[0]?.iconDataUrl).toBe(cachedDataUrl);
    expect(result.current.ghosts[1]?.iconDataUrl).toBe(newDataUrl);
    expect(putPluginIcons).toHaveBeenCalledWith(
      'persisted-dev',
      [refCached, refNew],
      { [refNew]: newDataUrl },
    );
  });
});
