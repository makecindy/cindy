// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelSettingsSourceContext, type ModelSettingsSource } from '@/components/settings/modelSettingsSource';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useModelCompactionSource } from '../useModelCompactionSource';

const mocks = vi.hoisted(() => ({
  get: vi.fn<() => Promise<{ pct: number; source: 'global' | 'default' }>>(),
  providersChanged: null as null | (() => void),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

const inherited = { pct: 70, isCustomized: false };
const customized = { pct: 80, isCustomized: true };

const remoteSource = { maker: {} } as unknown as ModelSettingsSource;

beforeEach(() => {
  vi.clearAllMocks();
  setDataOwnerGeneration('owner-a', 1);
  mocks.get.mockResolvedValue({ pct: 90, source: 'default' });
  mocks.providersChanged = null;
  Object.assign(window, {
    electronAPI: {
      maker: {
        getGlobalModelCompaction: mocks.get,
        onProvidersChanged: (listener: () => void) => {
          mocks.providersChanged = listener;
          return () => { mocks.providersChanged = null; };
        },
      },
    },
  });
});
afterEach(() => {
  cleanup();
});

describe('useModelCompactionSource', () => {
  it('resolves the global layer for a non-customized model and keeps custom on top', async () => {
    const hook = renderHook(() => useModelCompactionSource(inherited));
    await waitFor(() => expect(hook.result.current).toBe('default'));

    mocks.get.mockResolvedValue({ pct: 70, source: 'global' });
    await act(async () => { mocks.providersChanged?.(); });
    await waitFor(() => expect(hook.result.current).toBe('global'));
    hook.unmount();

    const overriding = renderHook(() => useModelCompactionSource(customized));
    await waitFor(() => expect(overriding.result.current).toBe('custom'));
    overriding.unmount();
  });

  it('falls back to the built-in default only when the preload lacks the global channel', async () => {
    Object.assign(window, { electronAPI: { maker: { onProvidersChanged: () => () => {} } } });
    const hook = renderHook(() => useModelCompactionSource(inherited));
    await act(async () => {});
    expect(hook.result.current).toBe('default');
    hook.unmount();
  });

  it('keeps source unknown while the global read is pending or fails, then recovers on broadcast', async () => {
    const pending = deferred<{ pct: number; source: 'global' | 'default' }>();
    mocks.get.mockReturnValueOnce(pending.promise);
    const hook = renderHook(() => useModelCompactionSource(inherited));
    await act(async () => {});
    expect(hook.result.current).toBeNull();
    await act(async () => { pending.resolve({ pct: 70, source: 'global' }); });
    await waitFor(() => expect(hook.result.current).toBe('global'));
    hook.unmount();

    mocks.get.mockRejectedValueOnce(new Error('bridge down'));
    const failed = renderHook(() => useModelCompactionSource(inherited));
    await act(async () => {});
    expect(failed.result.current).toBeNull();

    mocks.get.mockResolvedValue({ pct: 70, source: 'global' });
    await act(async () => { mocks.providersChanged?.(); });
    await waitFor(() => expect(failed.result.current).toBe('global'));
    failed.unmount();
  });

  it('follows another window’s global write via the providers broadcast and drops an older reply', async () => {
    const first = deferred<{ pct: number; source: 'global' | 'default' }>();
    mocks.get.mockReturnValueOnce(first.promise);
    const hook = renderHook(() => useModelCompactionSource(inherited));
    await act(async () => {});

    const stale = deferred<{ pct: number; source: 'global' | 'default' }>();
    const fresh = deferred<{ pct: number; source: 'global' | 'default' }>();
    mocks.get.mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise);
    await act(async () => { mocks.providersChanged?.(); });
    await act(async () => { mocks.providersChanged?.(); });
    await act(async () => { fresh.resolve({ pct: 90, source: 'default' }); });
    await waitFor(() => expect(hook.result.current).toBe('default'));
    await act(async () => { stale.resolve({ pct: 70, source: 'global' }); });
    expect(hook.result.current).toBe('default');

    mocks.get.mockResolvedValue({ pct: 70, source: 'global' });
    await act(async () => { first.resolve({ pct: 90, source: 'default' }); });
    await act(async () => { mocks.providersChanged?.(); });
    await waitFor(() => expect(hook.result.current).toBe('global'));
    hook.unmount();
  });

  it('discards the old account’s global value when the data owner switches', async () => {
    const oldOwnerRead = deferred<{ pct: number; source: 'global' | 'default' }>();
    mocks.get.mockReturnValueOnce(oldOwnerRead.promise);
    const hook = renderHook(() => useModelCompactionSource(inherited));
    await act(async () => {});

    const newOwnerRead = deferred<{ pct: number; source: 'global' | 'default' }>();
    mocks.get.mockReturnValueOnce(newOwnerRead.promise);
    await act(async () => { setDataOwnerGeneration('owner-b', 2); });
    expect(hook.result.current).toBeNull();

    await act(async () => { oldOwnerRead.resolve({ pct: 70, source: 'global' }); });
    expect(hook.result.current).toBeNull();
    await act(async () => { newOwnerRead.resolve({ pct: 90, source: 'default' }); });
    await waitFor(() => expect(hook.result.current).toBe('default'));
    hook.unmount();
  });

  it('never reads this machine’s global value for another device’s settings source', async () => {
    const hook = renderHook(() => useModelCompactionSource(inherited), {
      wrapper: ({ children }) => (
        <ModelSettingsSourceContext.Provider value={remoteSource}>{children}</ModelSettingsSourceContext.Provider>
      ),
    });
    await act(async () => {});
    expect(hook.result.current).toBeNull();
    expect(mocks.get).not.toHaveBeenCalled();
    hook.unmount();

    const overriding = renderHook(() => useModelCompactionSource(customized), {
      wrapper: ({ children }) => (
        <ModelSettingsSourceContext.Provider value={remoteSource}>{children}</ModelSettingsSourceContext.Provider>
      ),
    });
    await act(async () => {});
    expect(overriding.result.current).toBe('custom');
    overriding.unmount();
  });
});
