/** @vitest-environment jsdom */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { ProviderView } from '@cindy/model-providers';

const mocks = vi.hoisted(() => ({
  authState: { dataOwnerId: 'owner-a' as string | null },
  cachedOwnerId: 'owner-a' as string | null,
  cachedOwnerGeneration: 1,
  cachedProviders: [] as ProviderView[],
  cachedProviderOrder: [] as string[],
  providerChangedListener: null as null | (() => void),
  onProvidersChanged: vi.fn(),
  latestListener: null as null | ((snapshot: {
    dataOwnerId: string | null;
    ownerGeneration: number;
    providers: ProviderView[];
    providerOrder: string[];
  } | null) => void),
  refreshLocalCatalogSnapshot: vi.fn(async () => true),
  getCachedProvidersSnapshot: vi.fn(),
  hasProvidersSnapshotLoadFailed: vi.fn(() => false),
  subscribeProvidersSnapshot: vi.fn(),
}));

vi.mock('@/contexts/dataOwnerGeneration', () => ({
  getDataOwnerGeneration: () => ({ dataOwnerId: mocks.authState.dataOwnerId, generation: 1 }),
}));

vi.mock('@/lib/localCatalogSnapshot', () => ({
  refreshLocalCatalogSnapshot: mocks.refreshLocalCatalogSnapshot,
}));

vi.mock('@/lib/providersSnapshotStore', () => ({
  getCachedProvidersSnapshot: mocks.getCachedProvidersSnapshot,
  hasProvidersSnapshotLoadFailed: mocks.hasProvidersSnapshotLoadFailed,
  subscribeProvidersSnapshot: mocks.subscribeProvidersSnapshot,
}));

import { useProviders } from '../useProviders';

describe('useProviders', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.hasProvidersSnapshotLoadFailed.mockReturnValue(false);
    mocks.authState.dataOwnerId = 'owner-a';
    mocks.cachedOwnerId = 'owner-a';
    mocks.cachedOwnerGeneration = 1;
    mocks.cachedProviders = [];
    mocks.cachedProviderOrder = [];
    mocks.providerChangedListener = null;
    mocks.onProvidersChanged.mockImplementation((listener: () => void) => {
      mocks.providerChangedListener = listener;
      return () => {
        if (mocks.providerChangedListener === listener) mocks.providerChangedListener = null;
      };
    });
    mocks.latestListener = null;
    mocks.getCachedProvidersSnapshot.mockImplementation(() =>
      mocks.cachedOwnerId === mocks.authState.dataOwnerId
        ? {
            dataOwnerId: mocks.cachedOwnerId,
            ownerGeneration: mocks.cachedOwnerGeneration,
            providers: mocks.cachedProviders,
            providerOrder: mocks.cachedProviderOrder,
          }
        : null,
    );
    mocks.subscribeProvidersSnapshot.mockImplementation(
      (listener: typeof mocks.latestListener) => {
        mocks.latestListener = listener;
        return () => {
          if (mocks.latestListener === listener) mocks.latestListener = null;
        };
      },
    );
    Object.assign(window, { electronAPI: { maker: { onProvidersChanged: mocks.onProvidersChanged } } });
  });

  it('returns the same empty lists on every render until the catalog arrives', () => {
    mocks.cachedOwnerId = 'another-owner';
    const hook = renderHook(() => useProviders());
    const first = hook.result.current;
    hook.rerender();

    expect(first.loading).toBe(true);
    expect(hook.result.current.providers).toBe(first.providers);
    expect(hook.result.current.providerOrder).toBe(first.providerOrder);
  });

  it('awaits the atomic providers and capabilities snapshot refresh', async () => {
    const { result } = renderHook(() => useProviders());

    await act(async () => {
      expect(await result.current.refetch()).toBe(true);
    });

    expect(mocks.refreshLocalCatalogSnapshot).toHaveBeenCalledOnce();
  });

  it('refreshes the local catalog when the main process reports provider changes', async () => {
    renderHook(() => useProviders());

    expect(mocks.onProvidersChanged).toHaveBeenCalledOnce();

    await act(async () => {
      mocks.providerChangedListener?.();
      await Promise.resolve();
    });

    expect(mocks.refreshLocalCatalogSnapshot).toHaveBeenCalledOnce();
  });

  it('does not expose the previous owner snapshot while the new owner is loading', () => {
    const ownerAProvider = { id: 'owner-a-provider' } as ProviderView;
    const ownerBProvider = { id: 'owner-b-provider' } as ProviderView;
    mocks.cachedProviders = [ownerAProvider];
    const { result } = renderHook(() => useProviders());
    expect(result.current.providers).toEqual([ownerAProvider]);
    expect(result.current.providerOrder).toEqual([]);
    expect(result.current.ownerGeneration).toBe(1);
    expect(result.current.loading).toBe(false);

    act(() => {
      mocks.authState.dataOwnerId = 'owner-b';
      mocks.latestListener?.(null);
    });
    expect(result.current.providers).toEqual([]);
    expect(result.current.ownerGeneration).toBeNull();
    expect(result.current.loading).toBe(true);

    act(() => {
      mocks.cachedOwnerId = 'owner-b';
      mocks.cachedOwnerGeneration = 2;
      mocks.cachedProviders = [ownerBProvider];
      mocks.cachedProviderOrder = ['owner-b-provider'];
      mocks.latestListener?.({
        dataOwnerId: 'owner-b',
        ownerGeneration: 2,
        providers: [ownerBProvider],
        providerOrder: ['owner-b-provider'],
      });
    });
    expect(result.current.providers).toEqual([ownerBProvider]);
    expect(result.current.providerOrder).toEqual(['owner-b-provider']);
    expect(result.current.ownerGeneration).toBe(2);
    expect(result.current.loading).toBe(false);
  });

  it('updates failure and retry status even when no snapshot has ever loaded', () => {
    mocks.getCachedProvidersSnapshot.mockReturnValue(null);
    const { result } = renderHook(() => useProviders());
    expect(result.current.loading).toBe(true);
    expect(result.current.loadFailed).toBe(false);

    act(() => {
      mocks.hasProvidersSnapshotLoadFailed.mockReturnValue(true);
      mocks.latestListener?.(null);
    });
    expect(result.current.loadFailed).toBe(true);
    expect(result.current.loading).toBe(true);

    act(() => {
      mocks.hasProvidersSnapshotLoadFailed.mockReturnValue(false);
      mocks.latestListener?.(null);
    });
    expect(result.current.loadFailed).toBe(false);
    expect(result.current.loading).toBe(true);
  });
});
