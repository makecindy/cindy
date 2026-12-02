// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '../contexts/dataOwnerGeneration';
import { invalidateOfficialModelPlugin, useOfficialModelPlugins } from '../components/settings/useOfficialModelPlugins';
import type { OfficialModelPluginPage } from '../../shared/pluginMarket';

// Unit: real discovery hook lifecycle (engineering-conventions §8.3–8.4).
// Wizard tests cover selection, not close/reopen, owner changes or expired page batches.
// Minimal regressions: two consumers, a delayed response, or advancing the five-minute clock.
const item = (id: string) => ({ pluginId: id, ghostId: id, name: id, description: '' });
const page = (ids: string[], nextCursor: string | null = null): OfficialModelPluginPage => ({
  items: ids.map(item), officialIds: ids, nextCursor, totalOfficial: null,
});
const read = vi.fn<(...args: unknown[]) => Promise<OfficialModelPluginPage>>();
const hiddenListeners = new Set<(hidden: boolean) => void>();
function setWindowHidden(hidden: boolean) {
  document.documentElement.toggleAttribute('data-app-hidden', hidden);
  for (const listener of hiddenListeners) listener(hidden);
}
const cancel = vi.fn(async () => undefined);
const flush = () => act(async () => { await Promise.resolve(); });

describe('official model discovery cache', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T00:00:00Z'));
    setDataOwnerGeneration('owner');
    hiddenListeners.clear();
    document.documentElement.removeAttribute('data-app-hidden');
    read.mockReset().mockResolvedValue(page(['one'], 'next'));
    cancel.mockClear();
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
      pluginMarket: { officialModelPlugins: read, cancelOfficialModelPlugins: cancel },
      onWindowHiddenChange: (listener: (hidden: boolean) => void) => {
        hiddenListeners.add(listener);
        return () => hiddenListeners.delete(listener);
      },
    } });
  });
  afterEach(() => { cleanup(); setDataOwnerGeneration(null); document.documentElement.removeAttribute('data-app-hidden'); vi.useRealTimers(); });

  // Regression: cloud AddProviderWizard disables this feature and forbids local bridges.
  // The existing cloud setup test catches the crash; this unit case also proves a disabled
  // consumer cannot replace the active local catalog or cancel its pending request.
  it('does not touch the local bridge or active catalog when disabled', async () => {
    let finish!: (value: OfficialModelPluginPage) => void;
    read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const local = renderHook(() => useOfficialModelPlugins(true, 'en'));
    const api = window.electronAPI;
    const forbidden = vi.fn(() => { throw new Error('LOCAL_API_FORBIDDEN pluginMarket'); });
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: new Proxy(api, {
      get(target, key) { return key === 'pluginMarket' ? forbidden() : Reflect.get(target, key); },
    }) });
    const cloud = renderHook(() => useOfficialModelPlugins(false, 'zh-CN'));
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: api });
    await act(async () => finish(page(['local'])));
    expect(cloud.result.current.items).toEqual([]);
    expect(local.result.current.items).toEqual([item('local')]);
    expect(forbidden).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  });

  it('shares a pending read and retains its completed page across closing and reopening', async () => {
    let resolve!: (value: OfficialModelPluginPage) => void;
    read.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const first = renderHook(() => useOfficialModelPlugins(true, 'en'));
    const second = renderHook(() => useOfficialModelPlugins(true, 'en'));
    expect(read).toHaveBeenCalledTimes(1);
    first.unmount();
    expect(cancel).not.toHaveBeenCalled();
    await act(async () => resolve(page(['one'])));
    expect(second.result.current.items).toEqual([item('one')]);
    second.unmount();
    const reopened = renderHook(() => useOfficialModelPlugins(true, 'en'));
    expect(reopened.result.current.items).toEqual([item('one')]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('refreshes a retained catalog after reconnect and visible reopen (hidden: %s)', async hidden => {
    const picker = renderHook(() => useOfficialModelPlugins(true, 'en'));
    await flush();
    picker.unmount();

    await act(async () => window.dispatchEvent(new Event('online')));
    expect(read).toHaveBeenCalledTimes(1);

    read.mockResolvedValueOnce(page(['fresh']));
    if (hidden) setWindowHidden(true);
    const reopened = renderHook(() => useOfficialModelPlugins(true, 'en'));
    if (hidden) {
      expect(read).toHaveBeenCalledTimes(1);
      await act(async () => setWindowHidden(false));
    }
    await flush();
    expect(read.mock.calls).toEqual([[null], [null]]);
    expect(reopened.result.current.items).toEqual([item('fresh')]);
  });

  it('replaces an expired batch instead of appending with its stale cursor', async () => {
    const hook = renderHook(() => useOfficialModelPlugins(true, 'en'));
    await flush();
    read.mockResolvedValueOnce(page(['two'], 'next-two'));
    await act(async () => hook.result.current.loadMore());
    expect(hook.result.current.items).toEqual([item('one'), item('two')]);
    vi.setSystemTime(Date.now() + 300_000);
    read.mockResolvedValueOnce(page(['new']));
    await act(async () => hook.result.current.loadMore());
    expect(read.mock.calls).toEqual([[null], ['next'], [null]]);
    expect(hook.result.current.items).toEqual([item('new')]);
    expect(hook.result.current.hasMore).toBe(false);
  });

  it('discards late responses across owner changes and isolates locale', async () => {
    let resolve!: (value: OfficialModelPluginPage) => void;
    read.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const hook = renderHook(({ locale }) => useOfficialModelPlugins(true, locale), { initialProps: { locale: 'en' } });
    await act(async () => setDataOwnerGeneration('another'));
    await act(async () => resolve(page(['old-owner'])));
    expect(hook.result.current.items).toEqual([item('one')]);
    expect(cancel).toHaveBeenCalledTimes(1);
    read.mockResolvedValueOnce(page(['localized']));
    hook.rerender({ locale: 'zh-CN' });
    await flush();
    expect(hook.result.current.items).toEqual([item('localized')]);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('retires a pending locale without cancelling the replacement read or notifying during render', async () => {
    const errors = vi.spyOn(console, 'error');
    let finishOld!: (value: OfficialModelPluginPage) => void;
    let finishNew!: (value: OfficialModelPluginPage) => void;
    read.mockImplementationOnce(() => new Promise(done => { finishOld = done; }))
      .mockImplementationOnce(() => new Promise(done => { finishNew = done; }));
    const hook = renderHook(({ locale }) => useOfficialModelPlugins(true, locale), { initialProps: { locale: 'en' } });
    hook.rerender({ locale: 'zh-CN' });
    expect(cancel).not.toHaveBeenCalled();
    await act(async () => finishOld(page(['old-locale'])));
    expect(hook.result.current.items).toEqual([]);
    await act(async () => finishNew(page(['new-locale'])));
    expect(hook.result.current.items).toEqual([item('new-locale')]);
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it.each(['PERMISSION_DENIED', 'PRECONDITION_FAILED', 'NETWORK_ERROR'])('handles %s without leaking or losing the wrong batch', async code => {
    const hook = renderHook(() => useOfficialModelPlugins(true, 'en'));
    await flush();
    read.mockRejectedValueOnce(Object.assign(new Error('unavailable'), { code }));
    await act(async () => hook.result.current.loadMore());
    expect(hook.result.current.failed).toBe(true);
    expect(hook.result.current.items).toEqual(code === 'NETWORK_ERROR' ? [item('one')] : []);
  });

  it('restarts a changed server cursor once and stops on a first-page failure', async () => {
    const hook = renderHook(() => useOfficialModelPlugins(true, 'en'));
    await flush();
    read.mockRejectedValue(Object.assign(new Error('changed'), { code: 'PLUGIN_LIST_CHANGED' }));
    await act(async () => hook.result.current.loadMore());
    expect(read.mock.calls).toEqual([[null], ['next'], [null]]);
    expect(hook.result.current.failed).toBe(true);
  });

  it('throttles paired foreground recovery and refreshes on reconnect', async () => {
    const hook = renderHook(() => useOfficialModelPlugins(true, 'en'));
    await flush();
    read.mockRejectedValue(new Error('offline'));
    vi.setSystemTime(Date.now() + 300_000);
    await act(async () => { window.dispatchEvent(new Event('focus')); document.dispatchEvent(new Event('visibilitychange')); });
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(read).toHaveBeenCalledTimes(2);
    expect(hook.result.current.items).toEqual([item('one')]);
    read.mockResolvedValue(page(['online']));
    await act(async () => window.dispatchEvent(new Event('online')));
    expect(hook.result.current.items).toEqual([item('online')]);
  });

  // A reconnect can arrive before the previous network read has settled. Preserve one
  // recovery request, coalesce repeated events, and cancel it when the picker closes.
  it.each(['failed', 'succeeded', 'closed'] as const)('handles reconnect overlapping a %s pending read', async outcome => {
    let finish!: (value: OfficialModelPluginPage) => void;
    let fail!: (error: Error) => void;
    read.mockImplementationOnce(() => new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
    const hook = renderHook(() => useOfficialModelPlugins(true, 'en'));
    act(() => { window.dispatchEvent(new Event('online')); window.dispatchEvent(new Event('online')); });
    expect(read).toHaveBeenCalledTimes(1);
    if (outcome === 'closed') hook.unmount();
    await act(async () => outcome === 'succeeded' ? finish(page(['fresh'])) : fail(new Error('offline interval')));
    expect(read).toHaveBeenCalledTimes(outcome === 'failed' ? 2 : 1);
    if (outcome !== 'closed') expect(hook.result.current.items).toEqual([item(outcome === 'failed' ? 'one' : 'fresh')]);
  });

  // A successful continuation appends to the old batch and cannot absorb a reconnect.
  it('refreshes page one after an overlapping continuation succeeds', async () => {
    const hook = renderHook(() => useOfficialModelPlugins(true, 'en'));
    await flush();
    let finish!: (value: OfficialModelPluginPage) => void;
    read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    read.mockResolvedValueOnce(page(['fresh']));
    act(() => { void hook.result.current.loadMore(); });
    act(() => window.dispatchEvent(new Event('online')));
    await act(async () => finish(page(['old-next'])));
    expect(read.mock.calls.map(([cursor]) => cursor)).toEqual([null, 'next', null]);
    expect(hook.result.current.items).toEqual([item('fresh')]);
  });

  it.each(['before', 'after'])('refreshes an expired first page if a continuation finishes %s native restore', async timing => {
    const hook = renderHook(() => useOfficialModelPlugins(true, 'en'));
    await flush();
    vi.setSystemTime(Date.now() + 299_000);
    let finish!: (value: OfficialModelPluginPage) => void;
    read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    read.mockResolvedValueOnce(page(['restored']));
    act(() => { void hook.result.current.loadMore(); });
    act(() => setWindowHidden(true));
    vi.setSystemTime(Date.now() + 1_000);
    if (timing === 'before') await act(async () => finish(page(['old-next'])));
    expect(read.mock.calls).toEqual([[null], ['next']]);

    await act(async () => setWindowHidden(false));
    if (timing === 'after') {
      expect(read).toHaveBeenCalledTimes(2);
      await act(async () => finish(page(['old-next'])));
    }
    expect(read.mock.calls).toEqual([[null], ['next'], [null]]);
    expect(hook.result.current.items).toEqual([item('restored')]);
  });

  // Electron may keep document.visibilityState visible in a minimized window.
  it.each([true, false])('defers native-hidden foreground reads until shown (reconnect %s)', async reconnect => {
    const hook = renderHook(() => useOfficialModelPlugins(true, 'en'));
    await flush();
    act(() => setWindowHidden(true));
    vi.setSystemTime(Date.now() + 300_000);
    await act(async () => {
      if (reconnect) window.dispatchEvent(new Event('online'));
      window.dispatchEvent(new Event('focus'));
    });
    expect(read).toHaveBeenCalledTimes(1);
    read.mockResolvedValueOnce(page(['restored']));
    await act(async () => setWindowHidden(false));
    expect(read).toHaveBeenCalledTimes(2);
    expect(hook.result.current.items).toEqual([item('restored')]);
  });

  it('refreshes an expired page when document visibility follows native restore', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    try {
      const hook = renderHook(() => useOfficialModelPlugins(true, 'en'));
      await flush();
      act(() => setWindowHidden(true));
      vi.setSystemTime(Date.now() + 300_000);
      await act(async () => window.dispatchEvent(new Event('focus')));
      visibility.mockReturnValue('hidden');
      act(() => setWindowHidden(false));
      expect(read).toHaveBeenCalledTimes(1);
      read.mockResolvedValueOnce(page(['restored']));
      visibility.mockReturnValue('visible');
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      expect(read.mock.calls).toEqual([[null], [null]]);
      expect(hook.result.current.items).toEqual([item('restored')]);
    } finally {
      visibility.mockRestore();
    }
  });

  it('defers a rejected cursor restart until the window is restored', async () => {
    const hook = renderHook(() => useOfficialModelPlugins(true, 'en'));
    await flush();
    let reject!: (error: Error) => void;
    read.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    act(() => { void hook.result.current.loadMore(); });
    act(() => setWindowHidden(true));
    await act(async () => reject(Object.assign(new Error('changed'), { code: 'PLUGIN_LIST_CHANGED' })));
    expect(read.mock.calls).toEqual([[null], ['next']]);
    read.mockResolvedValueOnce(page(['restored']));
    await act(async () => setWindowHidden(false));
    expect(read.mock.calls).toEqual([[null], ['next'], [null]]);
    expect(hook.result.current.items).toEqual([item('restored')]);
  });

  it('runs a deferred reconnect when document visibility follows native restore', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    try {
      renderHook(() => useOfficialModelPlugins(true, 'en'));
      await flush();
      visibility.mockReturnValue('hidden');
      act(() => {
        setWindowHidden(true);
        window.dispatchEvent(new Event('online'));
        setWindowHidden(false);
      });
      expect(read).toHaveBeenCalledTimes(1);
      visibility.mockReturnValue('visible');
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      expect(read.mock.calls.map(([cursor]) => cursor)).toEqual([null, null]);
    } finally {
      visibility.mockRestore();
    }
  });

  it('keeps an overlapping reconnect deferred if the window hides before the old read fails', async () => {
    let fail!: (error: Error) => void;
    read.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    const hook = renderHook(() => useOfficialModelPlugins(true, 'en'));
    act(() => { window.dispatchEvent(new Event('online')); setWindowHidden(true); });
    await act(async () => fail(new Error('offline interval')));
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => setWindowHidden(false));
    expect(hook.result.current.items).toEqual([item('one')]);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('invalidates a removed detail and reloads on return to the picker', async () => {
    const hook = renderHook(({ enabled }) => useOfficialModelPlugins(enabled, 'en'), { initialProps: { enabled: true } });
    await flush();
    hook.rerender({ enabled: false });
    act(() => invalidateOfficialModelPlugin(getDataOwnerGeneration(), 'one'));
    read.mockResolvedValue(page(['replacement']));
    hook.rerender({ enabled: true });
    await flush();
    expect(hook.result.current.items).toEqual([item('replacement')]);
    expect(read.mock.calls).toEqual([[null], [null]]);
  });
});
