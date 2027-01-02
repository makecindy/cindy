// @vitest-environment jsdom
import { act, createElement, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ProviderShareReceived } from '@cindy/device-link';
import { PROVIDER_METADATA_TRUST_MS, REMOTE_CATALOG_FRESH_MS } from '../../../../../packages/device-link/src/metadataContinuity';
import type { ProviderView } from '@cindy/model-providers';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { refreshProviderShareFavoriteMembership, refreshProviderShareReceived, resetProviderShareStoreForTests, useProviderShareReceived } from '@/features/provider-share/providerShareStore';
import { invalidateRemoteCatalogSnapshots, refreshRemoteCatalogSnapshot } from '@/lib/remoteCatalogSnapshot';
import { installHiddenAnimationGate } from '@/lib/hiddenAnimationGate';
import * as providers from '@/hooks/useDeviceProviders';
import { useDevicesProviders } from '@/hooks/useDevicesProviders';
import {
  ROUTED_CATALOG_NEGATIVE_TTL_MS,
  isRoutedCatalogAuthoritativelyAbsent,
} from '@/lib/routedCatalogAvailability';
import {
  evictAllRemoteCapabilities,
  evictDeviceCapabilities,
  getCachedCapabilities,
  prefetchDeviceCapabilities,
  useAgentCapabilities,
} from '@/hooks/useAgentCapabilities';
import { CONTROLLED_MODEL_CATALOG_CHANNEL, CONTROLLED_MODEL_CATALOG_CHANGED, modelCatalogKey } from '../../shared/controlledModelCatalog';
import {
  invalidateDetachedControlledModelLocations,
  registerControlledCatalogPushWatcher,
  resetControlledModelLocationsForTests,
  useControlledModelLocations,
} from '@/hooks/useControlledModelLocations';
import {
  DEVICE_PLUGIN_ENGINES_PUSH_COALESCE_MS,
  retainActivePluginEnginePicker,
  useRemotePluginEngines,
} from '@/hooks/usePluginEngines';
import { CONTROLLED_PLUGIN_ENGINES_CHANGED_CHANNEL } from '@cindy/device-link';
import type { ProviderShareReceivedSnapshot, ProviderShareRegionBudget } from '../../shared/providerShare';

vi.mock('@cindy/model-providers', () => ({ defaultEffortForCapabilities: () => null }));

vi.mock('@cindy/device-link', async () => {
  const [metadata, protocol, favorites, topics] = await Promise.all([
    import('../../../../../packages/device-link/src/metadataContinuity'),
    import('../../../../../packages/device-link/src/protocol'),
    import('../../../../../packages/device-link/src/modelFavorites'),
    import('../../../../../packages/device-link/src/topics'),
  ]);
  return { ...metadata, ...protocol, ...favorites, ...topics, isSharedTaskPeer: () => false };
});

const provider = (id: string): ProviderView => ({
  id, name: id, source: 'builtin', agents: ['claude-code'], auth: { method: 'none' },
  routing: { 'claude-code': { upstream: 'https://example.invalid', authStrategy: 'none' } },
  models: { 'claude-code': [] }, connected: true,
});
const capabilities = {
  availableModels: [{ id: 'model', displayName: 'Model', contextWindow: 1, efforts: [], defaultEffort: null }],
  hasFastMode: false, effortLevels: [], permissionModes: [],
};
const receivedShare = (partial: Partial<ProviderShareReceived> = {}): ProviderShareReceived => ({
  shareId: 'a', memberId: 'm1', providerId: 'shared-provider', providerLabel: 'Shared',
  hostDeviceId: 'owner-mac', deviceName: 'Owner Mac',
  owner: { displayName: 'Owner', avatarUrl: null, region: 'global' },
  status: 'active', hostOnline: true, hostCapable: true, ...partial,
});
let nextBudgetOrder = 0;
const regionBudget = (
  id: string,
  remainingMs = PROVIDER_METADATA_TRUST_MS,
  generatedAt = Date.now(),
  order = ++nextBudgetOrder,
): ProviderShareRegionBudget => ({ id, order, remainingMs, generatedAt });

const receivedSnapshot = (
  received: readonly ProviderShareReceived[],
  confirmedRegions: ReadonlyArray<ProviderShareReceived['owner']['region']> = ['global'],
  active?: boolean,
  regionBudgetValue?: ProviderShareReceivedSnapshot['regionBudget'],
  shareBudgetRegions?: ProviderShareReceivedSnapshot['shareBudgetRegions'],
): ProviderShareReceivedSnapshot => ({
  ownerStamp: { dataOwnerId: 'owner', ownerGeneration: 1 }, confirmedRegions, received,
  ...(active === undefined ? {} : { active }),
  ...(regionBudgetValue === undefined ? {} : { regionBudget: regionBudgetValue }),
  ...(shareBudgetRegions === undefined ? {} : { shareBudgetRegions }),
});

type ActEnvironment = typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
(globalThis as ActEnvironment).IS_REACT_ACT_ENVIRONMENT = true;

interface MountedRoot {
  root: ReturnType<typeof createRoot>;
  container: HTMLDivElement;
}
const mountedRoots = new Set<MountedRoot>();

async function renderElement(element: ReactElement): Promise<MountedRoot> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const entry = { root, container };
  mountedRoots.add(entry);
  await act(async () => { root.render(element); });
  return entry;
}

async function unmountElement(entry: MountedRoot): Promise<void> {
  if (!mountedRoots.delete(entry)) return;
  await act(async () => { entry.root.unmount(); });
  entry.container.remove();
}

async function renderHookFixture<T>(hook: () => T): Promise<{
  result: { readonly current: T };
  unmount: () => Promise<void>;
}> {
  let current!: T;
  function HookProbe() {
    current = hook();
    return null;
  }
  const entry = await renderElement(createElement(HookProbe));
  return {
    result: { get current() { return current; } },
    unmount: () => unmountElement(entry),
  };
}

async function cleanupMounted(): Promise<void> {
  for (const entry of [...mountedRoots]) await unmountElement(entry);
}

beforeEach(() => {
  providers.evictAllDeviceProviders();
  resetControlledModelLocationsForTests();
  resetProviderShareStoreForTests();
  setDataOwnerGeneration('owner', 1);
});
afterEach(async () => {
  await cleanupMounted();
  providers.evictAllDeviceProviders();
  resetControlledModelLocationsForTests();
  resetProviderShareStoreForTests();
});

it('updates the supplier continuity stamp for the open tab and cross-device favorites', async () => {
  let stale = true;
  const invoke = vi.fn(async () => ({ providers: [provider('anthropic')], providerContinuity: { stale, remainingMs: 120000 } }));
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { deviceLink: { invoke } } });
  const { result } = await renderHookFixture(() => [
    providers.useDeviceProviders('supplier'),
    useDevicesProviders(['supplier'], { retainDisplaySnapshot: true }).get('supplier'),
  ]);
  await flushMounted();
  for (const snapshot of result.current) expect(snapshot).toMatchObject({ providerContinuity: { stale: true } });
  stale = false;
  await act(async () => {
    providers.evictDeviceProviders('supplier', { retainDisplaySnapshot: true });
    await providers.prefetchDeviceProviders('supplier', { revalidate: true });
  });
  expect(invoke).toHaveBeenCalledTimes(2);
  await flushMounted();
  for (const snapshot of result.current) expect(snapshot).toMatchObject({ providerContinuity: { stale: false } });
});

describe('mounted provider catalog permanent failures', () => {
  it('clears rows when a retained refresh discovers the share is gone', async () => {
    let phase: 'fresh' | 'removed' = 'fresh';
    const invoke = vi.fn(async (_device: string, channel: string) => {
      if (channel !== 'maker:provider:list') return capabilities;
      if (phase === 'fresh') return { providers: [provider('stale')] };
      throw Object.assign(new Error('[PRECONDITION_FAILED] Model source is no longer available'),
        { code: 'PRECONDITION_FAILED' });
    });
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { deviceLink: { invoke } } });
    await providers.prefetchDeviceProviders('share:gone');

    let latest: ReturnType<typeof providers.useDeviceProviders> | undefined;
    function Probe() {
      latest = providers.useDeviceProviders('share:gone');
      return null;
    }
    await renderElement(createElement(Probe));
    await flushMounted(); expect(latest?.providers).toHaveLength(1);
    phase = 'removed';
    await act(async () => { await refreshRemoteCatalogSnapshot('share:gone'); });

    await flushMounted(); expect(latest?.providers).toEqual([]);
    expect(latest?.error).toContain('PRECONDITION_FAILED');
  });

  it('keeps controlled model locations when relay signaling drops but the target data path is retained', async () => {
    let statusChanged: ((payload: { status: string; directDataDeviceIds?: string[] }) => void) | undefined;
    const invoke = vi.fn(async (_device: string, channel: string) => {
      if (channel !== CONTROLLED_MODEL_CATALOG_CHANNEL) throw new Error('unexpected channel');
      return { status: 'complete', locations: [{ agentDeviceId: 'share:a', name: 'A' }] };
    });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { deviceLink: {
        invoke,
        onStatusChanged: (callback: typeof statusChanged) => {
          statusChanged = callback;
          return () => undefined;
        },
        onPresenceChanged: () => () => undefined,
        onRemotePush: () => () => undefined,
        onPeerLinkReset: () => () => undefined,
        onControlTargetChanged: () => () => undefined,
      } },
    });
    const hook = await renderHookFixture(() => useControlledModelLocations('host', 'self'));
    await flushMounted();
    expect(hook.result.current).toHaveLength(1);

    await act(async () => {
      statusChanged?.({ status: 'connecting', directDataDeviceIds: ['host'] });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(hook.result.current).toHaveLength(1);
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});
async function flushMounted(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
  });
}

async function mountSharePicker(options: { deferInitial?: boolean } = {}) {
  let push: ((list: ProviderShareReceived[]) => void) | undefined;
  let remotePush: ((push: { deviceId: string; channel: string; payload?: unknown }) => void) | undefined;
  let currentSnapshot = receivedSnapshot([receivedShare()]);
  let phase: 'fresh' | 'pending' = 'fresh';
  let catalogProviders = [provider('shared-model-provider')];
  let catalogCapabilities = capabilities;
  let providerContinuity: { stale: boolean; remainingMs: number } | undefined;
  let capabilityContinuity: { stale: boolean; remainingMs: number } | undefined;
  let snapshotGate: Promise<ProviderShareReceivedSnapshot> | null = null;
  let resolveSnapshotGate: ((value: ProviderShareReceivedSnapshot) => void) | undefined;
  let snapshotFailure = false;
  let resolveInitial: ((list: ProviderShareReceived[]) => void) | undefined;
  const initial = options.deferInitial
    ? new Promise<ProviderShareReceived[]>((resolve) => { resolveInitial = resolve; })
    : null;
  const invoke = vi.fn(async (_device: string, channel: string) => {
    if (channel !== 'maker:provider:list') {
      return { ...catalogCapabilities, ...(capabilityContinuity ? { providerContinuity: capabilityContinuity } : {}) };
    }
    if (phase === 'pending') return new Promise<never>(() => undefined);
    return { providers: catalogProviders,
      ...(providerContinuity ? { providerContinuity } : {}) };
  });
  const command = vi.fn(async (request: { action: string }) => {
    if (request.action === 'received') return initial ?? [receivedShare()];
    if (snapshotFailure) throw new Error('provider share snapshot unavailable');
    if (snapshotGate) return snapshotGate;
    return currentSnapshot;
  });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      deviceLink: {
        invoke,
        onRemotePush: (callback: typeof remotePush) => {
          remotePush = callback;
          return () => undefined;
        },
      },
      providerShare: {
        command,
        onReceivedChanged: (callback: (list: ProviderShareReceived[]) => void) => {
          push = callback;
          return () => undefined;
        },
      },
    },
  });
  const store = await renderHookFixture(() => useProviderShareReceived());
  if (!options.deferInitial) {
    await flushMounted();
    expect(store.result.current.loaded).toBe(true);
  }
  let latest: ReturnType<typeof providers.useDeviceProviders> | undefined;
  function Probe() {
    latest = providers.useDeviceProviders('share:a');
    return null;
  }
  const catalogView = await renderElement(createElement(Probe));
  await flushMounted();
  expect(latest?.providers).toHaveLength(1);
  return {
    unmountCatalog: () => unmountElement(catalogView),
    command, store, invoke,
    setCapabilities: (next: typeof capabilities) => { catalogCapabilities = next; },
    setProviders: (next: ProviderView[]) => { catalogProviders = next; },
    latest: () => latest!,
    providerReads: () => invoke.mock.calls.filter(([, channel]) => channel === 'maker:provider:list').length,
    capabilityReads: () => invoke.mock.calls.filter(([, channel]) => channel === 'maker:get-capabilities').length,
    setContinuity: (next: { provider?: { stale: boolean; remainingMs: number };
      capabilities?: { stale: boolean; remainingMs: number } }) => {
      providerContinuity = next.provider;
      capabilityContinuity = next.capabilities;
    },
    remotePush: (next: { deviceId: string; channel: string; payload?: unknown }) => {
      if (!remotePush) throw new Error('remote push listener not registered');
      remotePush(next);
    },
    push: (list: ProviderShareReceived[]) => {
      if (!push) throw new Error('provider share push listener not registered');
      push(list);
    },
    setSnapshot: (next: ProviderShareReceivedSnapshot) => { currentSnapshot = next; },
    setPending: () => { phase = 'pending'; },
    setSnapshotPending: () => { snapshotGate = new Promise<ProviderShareReceivedSnapshot>((resolve) => { resolveSnapshotGate = resolve; }); },
    resolveSnapshot: () => { resolveSnapshotGate?.(currentSnapshot); resolveSnapshotGate = undefined; snapshotGate = null; },
    setSnapshotFailure: () => { snapshotFailure = true; },
    resolveInitial: (list: ProviderShareReceived[]) => { resolveInitial?.(list); },
  };
}

async function retainUnconfirmedGlobal(f: Awaited<ReturnType<typeof mountSharePicker>>, budget: ProviderShareRegionBudget): Promise<void> {
  f.setSnapshot(receivedSnapshot([receivedShare()], ['global'], true, { global: budget }));
  await act(async () => { f.push([]); await Promise.resolve(); await Promise.resolve(); });
  f.setSnapshot(receivedSnapshot([], ['cn'], true));
  await act(async () => { f.push([]); await Promise.resolve(); await Promise.resolve(); });
}

describe('provider share catalog identity changes', () => {
  it('clears a mounted picker on an active member identity change before the refresh settles', async () => {
    const f = await mountSharePicker();
    const next = receivedShare({ memberId: 'm2' });
    f.setPending();
    f.setSnapshot(receivedSnapshot([next]));
    await act(() => f.push([next]));
    await flushMounted(); expect(f.latest().providers).toEqual([]);
    expect(f.latest().loading).toBe(true);
  });

  it('keeps the bounded display for an online-only change while its refresh is pending', async () => {
    const f = await mountSharePicker();
    const next = receivedShare({ hostOnline: false });
    f.setPending();
    f.setSnapshot(receivedSnapshot([next]));
    await act(() => f.push([next]));
    await flushMounted(); expect(f.providerReads()).toBe(2);
    expect(f.latest().providers).toHaveLength(1);
    expect(f.latest().loading).toBe(true);
  });

  it('clears the last explicitly removed share immediately', async () => {
    const f = await mountSharePicker();
    f.setPending();
    f.setSnapshot(receivedSnapshot([]));
    await act(() => f.push([]));
    await flushMounted(); expect(f.latest().providers).toEqual([]);
    expect(f.store.result.current.received).toEqual([]);
  });

  it('clears mounted rows when the share runtime reports an inactive boundary', async () => {
    const f = await mountSharePicker();
    f.setPending();
    f.setSnapshot(receivedSnapshot([], [], false));
    await act(() => f.push([]));
    await flushMounted(); expect(f.latest().providers).toEqual([]);
    expect(f.store.result.current.received).toEqual([]);
  });

  it('keeps the remaining catalog and deadline for an incomplete transient empty projection', async () => {
    const f = await mountSharePicker();
    f.setSnapshot(receivedSnapshot([], []));
    await act(async () => {
      f.push([]);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(f.store.result.current.received).toHaveLength(1);
    expect(f.latest().providers).toHaveLength(1);
    expect(f.providerReads()).toBe(1);
  });

  it('does not retain the previous account shares when the new owner has no confirmed regions', async () => {
    const f = await mountSharePicker();
    setDataOwnerGeneration('new-owner', 1);
    f.setPending();
    f.setSnapshot({
      ownerStamp: { dataOwnerId: 'new-owner', ownerGeneration: 1 },
      confirmedRegions: [], received: [], active: true,
    });
    await act(() => {
      invalidateRemoteCatalogSnapshots();
      refreshProviderShareFavoriteMembership();
    });
    await flushMounted(); expect(f.store.result.current.received).toEqual([]);
    await flushMounted(); expect(f.latest().providers).toEqual([]);
  });

  it.each(['pending', 'failure'] as const)('hides the previous account rows while the new owner snapshot is %s', async (mode) => {
    const f = await mountSharePicker();
    setDataOwnerGeneration('new-owner', 1);
    await act(() => { invalidateRemoteCatalogSnapshots(); });
    f.setPending();
    if (mode === 'pending') f.setSnapshotPending();
    else f.setSnapshotFailure();
    await act(() => f.push([]));
    await flushMounted(); expect(f.store.result.current.received).toEqual([]);
    await flushMounted(); expect(f.latest().providers).toEqual([]);
  });

  it('does not resurrect previous-owner rows after A to B to A without a share push', async () => {
    const f = await mountSharePicker();
    setDataOwnerGeneration('new-owner', 1);
    f.setPending();
    await act(() => {
      invalidateRemoteCatalogSnapshots();
      refreshProviderShareFavoriteMembership();
    });
    await flushMounted(); expect(f.store.result.current.received).toEqual([]);
    setDataOwnerGeneration('owner', 1);
    await act(() => {
      invalidateRemoteCatalogSnapshots();
      refreshProviderShareFavoriteMembership();
    });
    await flushMounted(); expect(f.store.result.current.received).toEqual([]);
  });

  it('restores a fresh A3 owner entry after B2 without a share push', async () => {
    const f = await mountSharePicker();
    setDataOwnerGeneration('new-owner', 2);
    f.setSnapshot({
      ownerStamp: { dataOwnerId: 'new-owner', ownerGeneration: 2 },
      confirmedRegions: ['global'], received: [], active: true,
    });
    await act(() => refreshProviderShareFavoriteMembership());
    await flushMounted();

    const freshA = receivedShare({ shareId: 'fresh-a3' });
    setDataOwnerGeneration('owner', 3);
    f.setSnapshot({
      ownerStamp: { dataOwnerId: 'owner', ownerGeneration: 3 },
      confirmedRegions: ['global'], received: [freshA], active: true,
    });
    await act(() => refreshProviderShareFavoriteMembership());
    await flushMounted();
    expect(f.store.result.current.received).toEqual([freshA]);
  });

  it('loads a confirmed new-owner snapshot through the owner entry without a share push', async () => {
    const f = await mountSharePicker();
    const next = receivedShare({ shareId: 'new-owner-share', memberId: 'new-owner-member' });
    f.setSnapshot({
      ownerStamp: { dataOwnerId: 'new-owner', ownerGeneration: 1 },
      confirmedRegions: ['global'], received: [next], active: true,
    });
    setDataOwnerGeneration('new-owner', 1);
    await act(() => {
      invalidateRemoteCatalogSnapshots();
      refreshProviderShareFavoriteMembership();
    });
    await flushMounted(); expect(f.store.result.current.received).toEqual([next]);
    expect(f.store.result.current.loaded).toBe(true);
  });

  it('expires same-owner unconfirmed-region rows and retires their mounted catalog', async () => {
    const f = await mountSharePicker();
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      const confirmedAt = Date.now();
      await retainUnconfirmedGlobal(f, regionBudget('global-list-1', PROVIDER_METADATA_TRUST_MS, confirmedAt));
      expect(f.store.result.current.received).toHaveLength(1);
      expect(f.latest().providers).toHaveLength(1);
      const reads = f.providerReads();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(PROVIDER_METADATA_TRUST_MS + 1);
        await Promise.resolve();
      });
      expect(f.store.result.current.received).toEqual([]);
      expect(f.latest().providers).toEqual([]);
      expect(f.providerReads()).toBe(reads);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['wall', 'mono'] as const)('expires when only the %s clock passes', async (clock) => {
    const f = await mountSharePicker();
    const wall = { now: Date.now() };
    const mono = { now: performance.now() };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const dateNow = vi.spyOn(Date, 'now').mockImplementation(() => wall.now);
    const monoNow = vi.spyOn(performance, 'now').mockImplementation(() => mono.now);
    try {
      await retainUnconfirmedGlobal(f, regionBudget('global-list-2', PROVIDER_METADATA_TRUST_MS, wall.now));
      if (clock === 'wall') wall.now += PROVIDER_METADATA_TRUST_MS + 1;
      else mono.now += PROVIDER_METADATA_TRUST_MS + 1;
      await act(async () => { await vi.advanceTimersByTimeAsync(PROVIDER_METADATA_TRUST_MS + 1); });
      expect(f.store.result.current.received).toEqual([]);
    } finally {
      dateNow.mockRestore();
      monoNow.mockRestore();
      vi.useRealTimers();
    }
  });

  it('does not renew on repeated partial snapshots, a failed refresh, or a remount', async () => {
    const f = await mountSharePicker();
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      const confirmedAt = Date.now();
      await retainUnconfirmedGlobal(f, regionBudget('global-list-3', PROVIDER_METADATA_TRUST_MS, confirmedAt));
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      f.setSnapshot(receivedSnapshot([], ['cn'], true));
      await act(async () => { f.push([]); await Promise.resolve(); await Promise.resolve(); });
      expect(f.store.result.current.received).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      f.setSnapshotFailure();
      await act(async () => { f.push([receivedShare()]); await Promise.resolve(); await Promise.resolve(); });
      expect(f.store.result.current.received).toHaveLength(1);
      await f.store.unmount();
      const remounted = await renderHookFixture(() => useProviderShareReceived());
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(remounted.result.current.received).toHaveLength(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60_000 + 1); });
      expect(remounted.result.current.received).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not revive a current-list row whose explicit budget is already zero on a manual refresh', async () => {
    const f = await mountSharePicker();
    f.setSnapshot(receivedSnapshot([receivedShare()], ['global'], true,
      { global: regionBudget('expired-list', 0, Date.now()) }));
    await act(async () => { refreshProviderShareReceived(); await Promise.resolve(); await Promise.resolve(); });
    expect(f.store.result.current.received).toEqual([]);
    expect(f.latest().providers).toEqual([]);
  });

  it('applies a budget received by the favorites entry without waiting for a share push', async () => {
    const f = await mountSharePicker();
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      f.setSnapshot(receivedSnapshot([receivedShare()], ['global'], true,
        { global: regionBudget('favorite-list', 1_000, Date.now()) }));
      await act(async () => {
        refreshProviderShareFavoriteMembership();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(f.store.result.current.received).toHaveLength(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(1_001); });
      expect(f.store.result.current.received).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not revive a cached push when the expiry timer has not run', async () => {
    const f = await mountSharePicker();
    const wall = { now: Date.now() };
    const mono = { now: performance.now() };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const dateNow = vi.spyOn(Date, 'now').mockImplementation(() => wall.now);
    const monoNow = vi.spyOn(performance, 'now').mockImplementation(() => mono.now);
    try {
      await retainUnconfirmedGlobal(f, regionBudget('global-list-timer', 1_000, wall.now));
      wall.now += 2_000;
      f.setSnapshotFailure();
      await act(async () => {
        f.push([receivedShare()]);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(f.store.result.current.received).toEqual([]);
      expect(f.latest().providers).toEqual([]);
    } finally {
      dateNow.mockRestore();
      monoNow.mockRestore();
      vi.useRealTimers();
    }
  });

  it('rejects an older source and accepts a newer source after a wall-clock rollback', async () => {
    const f = await mountSharePicker();
    const now = Date.now();
    const first = receivedShare({ shareId: 'first' });
    const stale = receivedShare({ shareId: 'stale' });
    const fresh = receivedShare({ shareId: 'fresh' });

    f.setSnapshot(receivedSnapshot([first], ['global'], true,
      { global: regionBudget('source-first', PROVIDER_METADATA_TRUST_MS, now, 10) }));
    await act(async () => { f.push([]); await Promise.resolve(); await Promise.resolve(); });
    expect(f.store.result.current.received.map(share => share.shareId)).toEqual(['first']);

    f.setSnapshot(receivedSnapshot([stale], ['global'], true,
      { global: regionBudget('source-stale', PROVIDER_METADATA_TRUST_MS, now + 60_000, 9) }));
    await act(() => refreshProviderShareFavoriteMembership());
    await flushMounted(); expect(f.store.result.current.received.map(share => share.shareId)).toEqual(['first']);

    f.setSnapshot(receivedSnapshot([fresh], ['global'], true,
      { global: regionBudget('source-fresh', PROVIDER_METADATA_TRUST_MS, now - 300_000, 11) }));
    await act(async () => { f.push([]); await Promise.resolve(); await Promise.resolve(); });
    expect(f.store.result.current.received.map(share => share.shareId)).toEqual(['fresh']);
  });

  it('inherits a shorter positive remaining for the same source', async () => {
    const f = await mountSharePicker();
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      const now = Date.now();
      const share = receivedShare({ shareId: 'same-source' });
      f.setSnapshot(receivedSnapshot([share], ['global'], true,
        { global: regionBudget('same-source', 30 * 60_000, now, 20) }));
      await act(async () => { f.push([]); await Promise.resolve(); await Promise.resolve(); });
      f.setSnapshot(receivedSnapshot([share], ['global'], true,
        { global: regionBudget('same-source', 10 * 60_000, Date.now(), 20) }));
      await act(async () => { f.push([]); await Promise.resolve(); await Promise.resolve(); });
      expect(f.store.result.current.received).toHaveLength(1);
      f.setSnapshotFailure();
      await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60_000 + 1); });
      expect(f.store.result.current.received).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps an expired source fenced against a late cached snapshot and a fallback list', async () => {
    const f = await mountSharePicker();
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      const share = receivedShare({ shareId: 'expired-source-row' });
      const source = regionBudget('expired-source', 1_000, Date.now(), 30);
      f.setSnapshot(receivedSnapshot([share], ['global'], true, { global: source }));
      await act(async () => { f.push([]); await Promise.resolve(); await Promise.resolve(); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1_001); });
      expect(f.store.result.current.received).toEqual([]);

      f.setSnapshot(receivedSnapshot([share], ['global'], true,
        { global: { ...source, remainingMs: PROVIDER_METADATA_TRUST_MS, generatedAt: Date.now() } }));
      await act(async () => { f.push([]); await Promise.resolve(); await Promise.resolve(); });
      expect(f.store.result.current.received).toEqual([]);

      f.setSnapshotFailure();
      await act(async () => { f.push([share]); await Promise.resolve(); await Promise.resolve(); });
      expect(f.store.result.current.received).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retires provider and capability caches after a synchronous expiry is latched', async () => {
    const f = await mountSharePicker();
    await act(async () => { await prefetchDeviceCapabilities('share:a'); });
    expect(getCachedCapabilities('claude-code', 'share:a')).not.toBeNull();
    const wall = { now: Date.now() };
    const mono = { now: performance.now() };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const dateNow = vi.spyOn(Date, 'now').mockImplementation(() => wall.now);
    const monoNow = vi.spyOn(performance, 'now').mockImplementation(() => mono.now);
    try {
      const share = receivedShare();
      f.setSnapshot(receivedSnapshot([share], ['global'], true,
        { global: regionBudget('retire-after-getter', 1_000, wall.now, 90) }));
      await act(async () => { f.push([]); await Promise.resolve(); await Promise.resolve(); });
      wall.now += 2_000;
      await f.store.unmount();
      const remounted = await renderHookFixture(() => useProviderShareReceived());
      await flushMounted();
      expect(remounted.result.current.received).toEqual([]);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(f.latest().providers).toEqual([]);
      expect(getCachedCapabilities('claude-code', 'share:a')).toBeNull();
    } finally {
      dateNow.mockRestore();
      monoNow.mockRestore();
      vi.useRealTimers();
    }
  });

  it('does not read expired rows through a remounted store when the timer has not run', async () => {
    const f = await mountSharePicker();
    const wall = { now: Date.now() };
    const mono = { now: performance.now() };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const dateNow = vi.spyOn(Date, 'now').mockImplementation(() => wall.now);
    const monoNow = vi.spyOn(performance, 'now').mockImplementation(() => mono.now);
    try {
      const share = receivedShare({ shareId: 'sync-read' });
      f.setSnapshot(receivedSnapshot([share], ['global'], true,
        { global: regionBudget('sync-read', 1_000, wall.now, 40) }));
      await act(async () => { f.push([]); await Promise.resolve(); await Promise.resolve(); });
      expect(f.store.result.current.received).toHaveLength(1);

      wall.now += 2_000;
      mono.now += 2_000;
      await f.store.unmount();
      const remounted = await renderHookFixture(() => useProviderShareReceived());
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(remounted.result.current.received).toEqual([]);
    } finally {
      dateNow.mockRestore();
      monoNow.mockRestore();
      vi.useRealTimers();
    }
  });

  it('recomputes the synchronous view when a second region expires without a timer', async () => {
    const f = await mountSharePicker();
    const wall = { now: Date.now() };
    const mono = { now: performance.now() };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const dateNow = vi.spyOn(Date, 'now').mockImplementation(() => wall.now);
    const monoNow = vi.spyOn(performance, 'now').mockImplementation(() => mono.now);
    try {
      const globalShare = receivedShare({ shareId: 'cache-global' });
      const cnShare: ProviderShareReceived = { ...receivedShare({ shareId: 'cache-cn' }),
        owner: { ...receivedShare().owner, region: 'cn' } };
      f.setSnapshot(receivedSnapshot([globalShare, cnShare], ['global', 'cn'], true, {
        global: regionBudget('cache-global', 20 * 60_000, wall.now, 70),
        cn: regionBudget('cache-cn', 10 * 60_000, wall.now, 71),
      }));
      await act(async () => { f.push([]); await Promise.resolve(); await Promise.resolve(); });
      expect(f.store.result.current.received).toHaveLength(2);

      wall.now += 10 * 60_000 + 1;
      mono.now += 10 * 60_000 + 1;
      await f.store.unmount();
      const first = await renderHookFixture(() => useProviderShareReceived());
      await flushMounted();
      expect(first.result.current.received.map(share => share.shareId)).toEqual(['cache-global']);
      await first.unmount();

      wall.now += 10 * 60_000 + 1;
      mono.now += 10 * 60_000 + 1;
      const second = await renderHookFixture(() => useProviderShareReceived());
      await flushMounted();
      expect(second.result.current.received).toEqual([]);
    } finally {
      dateNow.mockRestore();
      monoNow.mockRestore();
      vi.useRealTimers();
    }
  });

  it('latches an observed wall expiry when the timer is suspended and the wall clock rolls back', async () => {
    const f = await mountSharePicker();
    const wall = { now: Date.now() };
    const mono = { now: performance.now() };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const dateNow = vi.spyOn(Date, 'now').mockImplementation(() => wall.now);
    const monoNow = vi.spyOn(performance, 'now').mockImplementation(() => mono.now);
    try {
      const share = receivedShare({ shareId: 'wall-latched' });
      f.setSnapshot(receivedSnapshot([share], ['global'], true,
        { global: regionBudget('wall-latched', 1_000, wall.now, 72) }));
      await act(async () => { f.push([]); await Promise.resolve(); await Promise.resolve(); });
      wall.now += 2_000;
      await f.store.unmount();
      const first = await renderHookFixture(() => useProviderShareReceived());
      await flushMounted();
      expect(first.result.current.received).toEqual([]);
      await first.unmount();

      wall.now -= 2_000;
      const second = await renderHookFixture(() => useProviderShareReceived());
      await flushMounted();
      expect(second.result.current.received).toEqual([]);
    } finally {
      dateNow.mockRestore();
      monoNow.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each(['empty', 'inactive'] as const)(
    'applies an authoritative favorites %s snapshot without waiting for a push',
    async (mode) => {
      const f = await mountSharePicker();
      f.setSnapshot(mode === 'empty'
        ? receivedSnapshot([], ['global'], true,
          { global: regionBudget('favorites-empty', PROVIDER_METADATA_TRUST_MS, Date.now(), 73) })
        : receivedSnapshot([], [], false));
      await act(() => refreshProviderShareFavoriteMembership());
      await flushMounted();
      expect(f.store.result.current.received).toEqual([]);
      expect(f.latest().providers).toEqual([]);
    },
  );

  it('does not grant a fresh window when the first IPC budget arrives after Main mono expiry', async () => {
    const f = await mountSharePicker();
    const wall = { now: Date.now() };
    const mono = { now: performance.now() };
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    const dateNow = vi.spyOn(Date, 'now').mockImplementation(() => wall.now);
    const monoNow = vi.spyOn(performance, 'now').mockImplementation(() => mono.now);
    try {
      const share = receivedShare({ shareId: 'ipc-delayed' });
      f.setSnapshot(receivedSnapshot([share], ['global'], true,
        { global: regionBudget('ipc-delayed', 10 * 60_000, wall.now, 80) }));
      f.setSnapshotPending();
      await act(() => f.push([]));

      mono.now += 10 * 60_000 + 1;
      f.resolveSnapshot();
      await flushMounted();
      expect(f.store.result.current.received).toEqual([]);
      expect(f.latest().providers).toEqual([]);
    } finally {
      dateNow.mockRestore();
      monoNow.mockRestore();
      vi.useRealTimers();
    }
  });

  it('expires only the expired region and keeps a fresher neighbor', async () => {
    const f = await mountSharePicker();
    const cnShare: ProviderShareReceived = { ...receivedShare({ shareId: 'cn-share' }),
      owner: { ...receivedShare().owner, region: 'cn' } };
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      const confirmedAt = Date.now();
      f.setSnapshot(receivedSnapshot([receivedShare(), cnShare], ['global', 'cn'], true, {
        global: regionBudget('global-list-4', 60_000, confirmedAt),
        cn: regionBudget('cn-list-4', 15 * 60_000, confirmedAt),
      }));
      await act(async () => { f.push([]); await Promise.resolve(); await Promise.resolve(); });
      f.setSnapshot(receivedSnapshot([cnShare], ['cn'], true));
      await act(async () => { f.push([]); await Promise.resolve(); await Promise.resolve(); });
      expect(f.store.result.current.received.map(share => share.shareId).sort()).toEqual(['a', 'cn-share']);
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000 + 1); });
      expect(f.store.result.current.received.map(share => share.shareId)).toEqual(['cn-share']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a changed healthy neighbor catalog when another region expires', async () => {
    const f = await mountSharePicker();
    const cnShare: ProviderShareReceived = { ...receivedShare({ shareId: 'cn-share' }),
      owner: { ...receivedShare().owner, region: 'cn' } };
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      const confirmedAt = Date.now();
      f.setSnapshot(receivedSnapshot([receivedShare(), cnShare], ['global', 'cn'], true, {
        global: regionBudget('global-neighbor-1', 60_000, confirmedAt),
        cn: regionBudget('cn-neighbor-1', 60_000, confirmedAt),
      }));
      await act(async () => { f.push([]); await Promise.resolve(); await Promise.resolve(); });
      expect(f.latest().providers).toHaveLength(1);

      f.setSnapshot(receivedSnapshot([{ ...receivedShare(), hostOnline: false }, cnShare], ['global', 'cn'], true, {
        global: regionBudget('global-neighbor-2', 60_000, Date.now()),
        cn: regionBudget('cn-neighbor-2', 0, Date.now()),
      }));
      await act(async () => { f.push([]); await Promise.resolve(); await Promise.resolve(); });
      await flushMounted();
      expect(f.store.result.current.received.map(share => share.shareId)).toEqual(['a']);
      expect(f.latest().providers).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('restores a region after its old window expires when a new confirmation arrives', async () => {
    const f = await mountSharePicker();
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      const confirmedAt = Date.now();
      f.setSnapshot(receivedSnapshot([receivedShare()], ['global'], true,
        { global: regionBudget('global-list-5', 1_000, confirmedAt) }));
      await act(async () => { f.push([]); await Promise.resolve(); await Promise.resolve(); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1_001); });
      expect(f.store.result.current.received).toEqual([]);
      f.setSnapshot(receivedSnapshot([receivedShare()], ['global'], true,
        { global: regionBudget('global-list-6', PROVIDER_METADATA_TRUST_MS, Date.now()) }));
      await act(async () => { f.push([]); await Promise.resolve(); await Promise.resolve(); });
      expect(f.store.result.current.received).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('isolates a peer-region share mapped to the active realm budget from cross-region V1 expiry and confirmation', async () => {
    const f = await mountSharePicker();
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      const anGlobal = receivedShare({ shareId: 'a', owner: { displayName: 'Peer', avatarUrl: null, region: 'global' } });
      const v1Global = receivedShare({
        shareId: 'v1-global', memberId: 'm-v1', providerId: 'v1-provider', providerLabel: 'V1',
        hostDeviceId: 'v1-mac', owner: { displayName: 'Legacy', avatarUrl: null, region: 'global' },
      });
      const now = Date.now();
      f.setSnapshot(receivedSnapshot(
        [anGlobal, v1Global],
        ['cn', 'global'],
        true,
        {
          cn: regionBudget('cn-local-1', 10 * 60_000, now, 200),
          global: regionBudget('global-v1-1', 1_000, now, 201),
        },
        { a: 'cn' },
      ));
      await act(async () => { f.push([]); await Promise.resolve(); await Promise.resolve(); });
      expect(f.store.result.current.received.map(share => share.shareId)).toEqual(['a', 'v1-global']);
      expect(f.latest().providers).toHaveLength(1);

      await act(async () => { await vi.advanceTimersByTimeAsync(1_001); await Promise.resolve(); });
      expect(f.store.result.current.received.map(share => share.shareId)).toEqual(['a']);
      expect(f.latest().providers).toHaveLength(1);

      const renewedAt = Date.now();
      f.setSnapshot(receivedSnapshot(
        [anGlobal, v1Global],
        ['cn', 'global'],
        true,
        {
          cn: regionBudget('cn-local-2', 5_000, renewedAt, 202),
          global: regionBudget('global-v1-1', 0, renewedAt, 201),
        },
        { a: 'cn' },
      ));
      await act(async () => { f.push([]); await Promise.resolve(); await Promise.resolve(); });
      expect(f.store.result.current.received.map(share => share.shareId)).toEqual(['a']);

      const removedAt = Date.now();
      f.setSnapshot(receivedSnapshot(
        [],
        ['cn'],
        true,
        {
          cn: regionBudget('cn-local-3', 5_000, removedAt, 203),
          global: regionBudget('global-v1-1', 0, removedAt, 201),
        },
      ));
      await act(async () => { f.push([]); await Promise.resolve(); await Promise.resolve(); });
      expect(f.store.result.current.received).toEqual([]);

      const readdedAt = Date.now();
      f.setSnapshot(receivedSnapshot(
        [anGlobal],
        ['cn'],
        true,
        {
          cn: regionBudget('cn-local-4', 1_000, readdedAt, 204),
          global: regionBudget('global-v1-2', PROVIDER_METADATA_TRUST_MS, readdedAt, 205),
        },
        { a: 'cn' },
      ));
      await act(async () => { f.push([]); await Promise.resolve(); await Promise.resolve(); });
      expect(f.store.result.current.received.map(share => share.shareId)).toEqual(['a']);
      await act(async () => { await vi.advanceTimersByTimeAsync(1_001); await Promise.resolve(); });
      expect(f.store.result.current.received).toEqual([]);
      expect(f.latest().providers).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not reattribute the previous account healthy region when an old expiry timer fires', async () => {
    const f = await mountSharePicker();
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      const otherRegion = receivedShare({ shareId: 'other-region', memberId: 'm2',
        providerId: 'other-provider', providerLabel: 'Other', hostDeviceId: 'other-mac' });
      const cn = receivedShare({ owner: { displayName: 'Owner', avatarUrl: null, region: 'cn' } });
      const global: ProviderShareReceived = { ...otherRegion,
        owner: { displayName: 'Owner', avatarUrl: null, region: 'global' } };
      f.setSnapshot(receivedSnapshot([cn, global], ['cn', 'global'], true, {
        cn: regionBudget('cn-old', 1_000, Date.now(), 100),
        global: regionBudget('global-old', PROVIDER_METADATA_TRUST_MS, Date.now(), 101),
      }));
      await act(async () => { f.push([]); await Promise.resolve(); await Promise.resolve(); });
      expect(f.store.result.current.received).toHaveLength(2);

      await act(async () => { setDataOwnerGeneration('other-owner', 2); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1_100); await Promise.resolve(); });
      expect(f.store.result.current.received).toEqual([]);
      expect(f.store.result.current.loaded).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps same-owner rows across a generation repair entry', async () => {
    const f = await mountSharePicker();
    setDataOwnerGeneration('owner', 2);
    await act(() => { refreshProviderShareFavoriteMembership(); });
    await flushMounted(); expect(f.store.result.current.received).toHaveLength(1);
  });

  it('retires an explicitly denied share catalog without re-reading the denied target', async () => {
    const f = await mountSharePicker();
    expect(f.latest().providers).toHaveLength(1);
    await act(async () => {
      f.remotePush({ deviceId: 'share:a', channel: 'maker:provider:changed',
        payload: { providerContinuity: { stale: true, remainingMs: 0 } } });
      await Promise.resolve();
      await Promise.resolve();
    });
    await flushMounted();
    expect(f.latest().providers).toEqual([]);
    expect(f.providerReads()).toBe(1);
  });

  it('re-reads an expired provider and capability snapshot once for a mounted picker, then retires it', async () => {
    const f = await mountSharePicker();
    f.setContinuity({ provider: { stale: false, remainingMs: 1_000 },
      capabilities: { stale: false, remainingMs: 1_000 } });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(async () => {
        providers.evictDeviceProviders('share:a');
        await Promise.all([providers.prefetchDeviceProviders('share:a'), prefetchDeviceCapabilities('share:a')]);
      });
      const providerReads = f.providerReads();
      const capabilityReads = f.capabilityReads();
      await act(async () => { await vi.advanceTimersByTimeAsync(1_100); await Promise.resolve(); });
      await flushMounted();
      expect(f.providerReads()).toBe(providerReads + 1);
      expect(f.capabilityReads()).toBeGreaterThanOrEqual(capabilityReads);
      expect(f.latest().providers).toHaveLength(1);
      const rereadProviders = f.providerReads();
      const rereadCapabilities = f.capabilityReads();
      await act(async () => { await vi.advanceTimersByTimeAsync(1_100); await Promise.resolve(); });
      await flushMounted();
      expect(f.providerReads()).toBe(rereadProviders);
      expect(f.capabilityReads()).toBe(rereadCapabilities);
      expect(f.latest().providers).toEqual([]);
      expect(getCachedCapabilities('claude-code', 'share:a')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a fresh same-key capability result when an expired request fails late', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      evictAllRemoteCapabilities();
      let phase: 'warm' | 'pending' | 'fresh' = 'warm';
      let rejectPending!: (error: Error) => void;
      let reads = 0;
      const snapshot = (label: string, remainingMs: number) => ({
        ...capabilities,
        availableModels: [{ ...capabilities.availableModels[0], displayName: label }],
        providerContinuity: { stale: false, remainingMs },
      });
      const invoke = vi.fn((_device: string, _channel: string, args: unknown[]) => {
        reads += 1;
        const kind = String(args[0]);
        if (phase === 'warm') return Promise.resolve(snapshot('warm', kind === 'codex' ? 1_000 : 2_000));
        if (phase === 'pending') return new Promise((_resolve, reject) => { rejectPending = reject; });
        return Promise.resolve(snapshot('fresh', 30_000));
      });
      Object.defineProperty(window, 'electronAPI', {
        configurable: true,
        value: { deviceLink: { invoke } },
      });

      await prefetchDeviceCapabilities('host');
      phase = 'pending';
      evictDeviceCapabilities('host', { retainDisplaySnapshot: true, directOnly: true });
      const oldHook = await renderHookFixture(() => useAgentCapabilities('codex', 'host'));
      expect(oldHook.result.current.loading).toBe(true);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_001);
        getCachedCapabilities('codex', 'host');
      });
      expect(oldHook.result.current.error).toBe(
        '[MODEL_VISIBILITY_NOT_READY] Agent capabilities snapshot expired',
      );

      phase = 'fresh';
      const newHook = await renderHookFixture(() => useAgentCapabilities('codex', 'host'));
      await flushMounted();
      expect(oldHook.result.current).toMatchObject({
        error: null,
        capabilities: {
          availableModels: [expect.objectContaining({ displayName: 'fresh' })],
        },
      });
      expect(newHook.result.current.error).toBeNull();

      await act(async () => {
        rejectPending(new Error('late failure from retired capability request'));
        await Promise.resolve();
      });
      await flushMounted();

      expect(oldHook.result.current.error).toBeNull();
      expect(oldHook.result.current.capabilities?.availableModels[0]?.displayName).toBe('fresh');
      expect(newHook.result.current.error).toBeNull();
      expect(reads).toBe(5);
    } finally {
      await act(async () => { evictAllRemoteCapabilities(); });
      vi.useRealTimers();
    }
  });

  it('queues discovery-driven catalog reads behind a refresh from the share source', async () => {
    const target = modelCatalogKey('share:a', 'host')!;
    let finish!: () => void;
    const blocked = new Promise<void>(resolve => { finish = resolve; });
    let revision = 'initial';
    let remotePush: ((push: { deviceId: string; channel: string }) => void) | undefined;
    const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
      const request = args[0] as { op?: string; channel?: string } | undefined;
      if (request?.op === 'locations') {
        return { status: 'complete', locations: [{ agentDeviceId: 'share:a', name: 'A' }] };
      }
      const value = revision;
      if (request?.op === 'read' && value === 'blocked') await blocked;
      return (request?.channel ?? channel) === 'maker:provider:list'
        ? { providers: [provider(value)] }
        : capabilities;
    });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { deviceLink: { invoke, onRemotePush: (callback: typeof remotePush) => {
        remotePush = callback;
        return () => undefined;
      } } },
    });
    const locationHook = await renderHookFixture(() => useControlledModelLocations('host'));
    const catalogHook = await renderHookFixture(() => providers.useDeviceProviders(target));
    const routedReads = () => invoke.mock.calls.filter(([, channel, args]) =>
      channel === CONTROLLED_MODEL_CATALOG_CHANNEL && (args[0] as { op?: string })?.op === 'read');
    await flushMounted();
    expect(catalogHook.result.current.providers[0]?.id).toBe('initial');
    const initial = routedReads().length;
    revision = 'blocked';
    let pending!: Promise<void>;
    await act(async () => { pending = refreshRemoteCatalogSnapshot('share:a'); });
    try {
      expect(routedReads()).toHaveLength(initial + 4);
      revision = 'latest';
      await act(async () => { remotePush?.({ deviceId: 'host', channel: CONTROLLED_MODEL_CATALOG_CHANGED }); });
      await flushMounted();
      expect(locationHook.result.current).toHaveLength(1);
      expect(routedReads()).toHaveLength(initial + 4);
    } finally {
      await act(async () => { finish(); await pending; });
    }
    await flushMounted();
    expect(routedReads()).toHaveLength(initial + 5);
    expect(catalogHook.result.current.providers[0]?.id).toBe('latest');
  });

  it('retires a revoked controlled plugin share and drops an engine reply already in flight', async () => {
    let granted = true;
    let hold = false;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    let remotePush: ((push: { deviceId: string; channel: string }) => void) | undefined;
    const invoke = vi.fn(async (_device: string, _channel: string, args: unknown[]) => {
      const request = args[0] as { op: string };
      if (request.op === 'locations') {
        return { status: 'complete', locations: granted ? [{ agentDeviceId: 'share:plugin', name: 'Plugin' }] : [] };
      }
      if (hold) await blocked;
      return [{
        key: 'test-plugin:engine', providerId: 'acp-plugin:test-plugin:engine', name: 'Engine',
        availability: { state: 'available' }, models: [],
        remoteUse: { supported: true, enabled: true },
      }];
    });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { deviceLink: { invoke, onRemotePush: (callback: typeof remotePush) => {
        remotePush = callback;
        return () => undefined;
      } } },
    });
    const hook = await renderHookFixture(() => ({
      locations: useControlledModelLocations('host'),
      catalogue: useRemotePluginEngines(modelCatalogKey('share:plugin', 'host'), true),
    }));
    expect(hook.result.current.catalogue.engines?.[0]?.name).toBe('Engine');
    hold = true;
    await act(async () => { hook.result.current.catalogue.read(); });
    granted = false;
    await act(async () => { remotePush?.({ deviceId: 'host', channel: CONTROLLED_MODEL_CATALOG_CHANGED }); });
    expect(hook.result.current.locations).toEqual([]);
    expect(hook.result.current.catalogue.engines).toBeNull();
    await act(async () => { release(); });
    expect(hook.result.current.catalogue.engines).toBeNull();
  });

  it('retires only the denied route on a zero-budget provider push and keeps a healthy neighbor', async () => {
    const locations = [
      { agentDeviceId: 'share:a', name: 'A' },
      { agentDeviceId: 'share:b', name: 'B' },
    ];
    const reads = new Map<string, number>();
    let denyA = false;
    let remotePush: ((push: { deviceId: string; channel: string; payload?: unknown }) => void) | undefined;
    const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
      if (channel !== CONTROLLED_MODEL_CATALOG_CHANNEL) throw new Error('unexpected channel');
      const request = args[0] as { op?: string; agentDeviceId?: string } | undefined;
      if (request?.op === 'locations') return { status: 'complete', locations };
      if (request?.op === 'read') {
        const source = request.agentDeviceId!;
        reads.set(source, (reads.get(source) ?? 0) + 1);
        if (source === 'share:a' && denyA) throw new Error('[REMOTE_AGENT_SHARE_UNAVAILABLE] denied');
        return { providers: [provider(source === 'share:a' ? 'a-provider' : 'b-provider')] };
      }
      throw new Error('unexpected request');
    });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { deviceLink: {
        invoke,
        onRemotePush: (callback: typeof remotePush) => {
          remotePush = callback;
          return () => undefined;
        },
      } },
    });
    let current: {
      locations: ReturnType<typeof useControlledModelLocations>;
      a: ReturnType<typeof providers.useDeviceProviders>;
      b: ReturnType<typeof providers.useDeviceProviders>;
    } | undefined;
    function Probe() {
      current = {
        locations: useControlledModelLocations('host', 'self'),
        a: providers.useDeviceProviders(modelCatalogKey('share:a', 'host')),
        b: providers.useDeviceProviders(modelCatalogKey('share:b', 'host')),
      };
      return null;
    }
    await renderElement(createElement(Probe));
    await flushMounted();
    expect(current?.locations).toHaveLength(2);
    expect(current?.a.providers).toHaveLength(1);
    expect(current?.b.providers).toHaveLength(1);
    expect(reads.get('share:a')).toBe(1);
    expect(reads.get('share:b')).toBe(1);

    denyA = true;
    await act(async () => {
      remotePush?.({ deviceId: 'share:a', channel: 'maker:provider:changed',
        payload: { providerContinuity: { stale: true, remainingMs: 0 } } });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await flushMounted();

    expect(reads.get('share:a')).toBe(1);
    expect(reads.get('share:b')).toBe(1);
    expect(current?.a.providers).toEqual([]);
    expect(current?.b.providers).toHaveLength(1);

    await act(async () => {
      remotePush?.({ deviceId: 'host', channel: 'maker:provider:changed',
        payload: { providerContinuity: { stale: true, remainingMs: 0 } } });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(current?.locations).toHaveLength(2);
    expect(reads.get('share:b')).toBe(1);
    expect(current?.b.providers).toHaveLength(1);

    await act(async () => {
      remotePush?.({ deviceId: modelCatalogKey('share:b', 'host')!, channel: 'maker:provider:changed',
        payload: { providerContinuity: { stale: true, remainingMs: 0 } } });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(current?.locations).toHaveLength(2);
    expect(reads.get('share:b')).toBe(1);
    expect(current?.b.providers).toEqual([]);
  });

  it('caches controlled locations across remounts, revalidates non-destructively on focus, and isolates owners', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      let hostLocations = [
        { agentDeviceId: 'share:a', name: 'Share A' },
        { agentDeviceId: 'share:b', name: 'Share B' },
      ];
      let onPresence: ((presence: { deviceId: string; online: boolean; remoteControlEnabled: boolean }) => void) | undefined;
      const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
        if (channel !== CONTROLLED_MODEL_CATALOG_CHANNEL) throw new Error('unexpected channel');
        const request = args[0] as { op?: string; agentDeviceId?: string; channel?: string } | undefined;
        if (request?.op === 'locations') return { status: 'complete', locations: hostLocations };
        if (request?.op === 'read') {
          if (request.channel === 'maker:provider:list') {
            return { providers: [provider(request.agentDeviceId!)] };
          }
          return capabilities;
        }
        throw new Error('unexpected request');
      });
      Object.defineProperty(window, 'electronAPI', {
        configurable: true,
        value: {
          deviceLink: {
            invoke,
            onPresenceChanged: (callback: typeof onPresence) => {
              onPresence = callback;
              return () => undefined;
            },
            onStatusChanged: () => () => undefined,
            onRemotePush: () => () => undefined,
            onPeerLinkReset: () => () => undefined,
            onControlTargetChanged: () => () => undefined,
          },
        },
      });
      const routeA = modelCatalogKey('share:a', 'host')!;
      const routeB = modelCatalogKey('share:b', 'host')!;
      const locationReads = () => invoke.mock.calls.filter(([, , args]) =>
        (args[0] as { op?: string })?.op === 'locations').length;

      const first = await renderHookFixture(() => useControlledModelLocations('host', 'self'));
      await flushMounted();
      expect(first.result.current?.map(item => item.agentDeviceId)).toEqual(['share:a', 'share:b']);
      expect(locationReads()).toBe(1);

      await Promise.all([
        providers.prefetchDeviceProviders(routeA),
        providers.prefetchDeviceProviders(routeB),
        prefetchDeviceCapabilities(routeA),
        prefetchDeviceCapabilities(routeB),
      ]);
      expect(providers.getCachedDeviceProviders(routeA)).not.toBeNull();
      expect(providers.getCachedDeviceProviders(routeB)).not.toBeNull();

      await first.unmount();
      let initialOnRemount: ReturnType<typeof useControlledModelLocations> | undefined;
      function RemountProbe() {
        const value = useControlledModelLocations('host', 'self');
        if (initialOnRemount === undefined) initialOnRemount = value;
        return null;
      }
      const remounted = await renderElement(createElement(RemountProbe));
      expect(initialOnRemount?.map(item => item.agentDeviceId)).toEqual(['share:a', 'share:b']);
      await flushMounted();
      expect(locationReads()).toBe(2);
      expect(providers.getCachedDeviceProviders(routeA)).not.toBeNull();
      expect(providers.getCachedDeviceProviders(routeB)).not.toBeNull();
      expect(getCachedCapabilities('claude-code', routeB)).not.toBeNull();

      await act(async () => { window.dispatchEvent(new Event('focus')); });
      await flushMounted();
      expect(locationReads()).toBe(2);
      expect(providers.getCachedDeviceProviders(routeB)).not.toBeNull();

      await act(async () => {
        onPresence?.({ deviceId: 'unrelated-phone', online: false, remoteControlEnabled: false });
      });
      await flushMounted();
      expect(locationReads()).toBe(2);
      expect(providers.getCachedDeviceProviders(routeB)).not.toBeNull();

      hostLocations = [{ agentDeviceId: 'share:b', name: 'Share B' }];
      await vi.advanceTimersByTimeAsync(REMOTE_CATALOG_FRESH_MS);
      await act(async () => { window.dispatchEvent(new Event('focus')); });
      await flushMounted();
      expect(locationReads()).toBe(3);
      expect(providers.getCachedDeviceProviders(routeA)).toBeNull();
      expect(getCachedCapabilities('claude-code', routeA)).toBeNull();
      expect(providers.getCachedDeviceProviders(routeB)).not.toBeNull();
      expect(getCachedCapabilities('claude-code', routeB)).not.toBeNull();

      await unmountElement(remounted);
      setDataOwnerGeneration('other-owner', 2);
      hostLocations = [];
      let nextOwnerInitial: ReturnType<typeof useControlledModelLocations> | undefined;
      function NextOwnerProbe() {
        const value = useControlledModelLocations('host', 'self');
        if (nextOwnerInitial === undefined) nextOwnerInitial = value;
        return null;
      }
      await renderElement(createElement(NextOwnerProbe));
      expect(nextOwnerInitial).toEqual([]);
      await flushMounted();
    } finally {
      await act(async () => { evictAllRemoteCapabilities(); });
      vi.useRealTimers();
    }
  });

  it('keeps mounted controlled locations populated and synced after a retained host catalog refresh', async () => {
    const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
      if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL && (args[0] as { op?: string })?.op === 'locations') {
        return { status: 'complete', locations: [{ agentDeviceId: 'share:a', name: 'Share A' }] };
      }
      if (channel === 'maker:provider:list') return { providers: [provider('host-provider')] };
      return capabilities;
    });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        deviceLink: {
          invoke,
          onPresenceChanged: () => () => undefined,
          onStatusChanged: () => () => undefined,
          onRemotePush: () => () => undefined,
          onPeerLinkReset: () => () => undefined,
          onControlTargetChanged: () => () => undefined,
        },
      },
    });
    let latest: ReturnType<typeof useControlledModelLocations> | undefined;
    function Probe({ tick }: { tick: number }) {
      void tick;
      latest = useControlledModelLocations('host', 'self');
      return null;
    }
    const mounted = await renderElement(createElement(Probe, { tick: 0 }));
    await flushMounted();
    expect(latest?.map(item => item.agentDeviceId)).toEqual(['share:a']);

    await act(async () => { await refreshRemoteCatalogSnapshot('host'); });
    await flushMounted();
    expect(latest?.map(item => item.agentDeviceId)).toEqual(['share:a']);

    await act(async () => { mounted.root.render(createElement(Probe, { tick: 1 })); });
    await flushMounted();
    expect(latest?.map(item => item.agentDeviceId)).toEqual(['share:a']);
  });

  it('recovers the initial locations read when remounted while the first request is still in flight', async () => {
    let resolveFirst!: (value: unknown) => void;
    let calls = 0;
    const invoke = vi.fn((_device: string, channel: string, args: unknown[]) => {
      if (channel !== CONTROLLED_MODEL_CATALOG_CHANNEL || (args[0] as { op?: string })?.op !== 'locations') {
        throw new Error('unexpected request');
      }
      calls += 1;
      if (calls === 1) return new Promise((resolve) => { resolveFirst = resolve; });
      return Promise.resolve({ status: 'complete', locations: [{ agentDeviceId: 'share:a', name: 'Share A' }] });
    });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        deviceLink: {
          invoke,
          onPresenceChanged: () => () => undefined,
          onStatusChanged: () => () => undefined,
          onRemotePush: () => () => undefined,
          onPeerLinkReset: () => () => undefined,
          onControlTargetChanged: () => () => undefined,
        },
      },
    });
    const first = await renderHookFixture(() => useControlledModelLocations('host', 'self'));
    expect(calls).toBe(1);
    await first.unmount();

    const second = await renderHookFixture(() => useControlledModelLocations('host', 'self'));
    await act(async () => {
      resolveFirst({ status: 'complete', locations: [{ agentDeviceId: 'share:stale', name: 'Stale' }] });
      await Promise.resolve();
    });
    await flushMounted();

    expect(calls).toBe(2);
    expect(second.result.current?.map(item => item.agentDeviceId)).toEqual(['share:a']);
  });

  it('refreshes stale routed share models after detach both with and without a global push watcher', async () => {
    let version = 'v1';
    const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
      if (channel !== CONTROLLED_MODEL_CATALOG_CHANNEL) throw new Error('unexpected channel');
      const request = args[0] as { op?: string; channel?: string } | undefined;
      if (request?.op === 'locations') {
        return { status: 'complete', locations: [{ agentDeviceId: 'share:a', name: 'Share A' }] };
      }
      if (request?.op === 'read') {
        return request.channel === 'maker:provider:list' ? { providers: [provider(version)] } : capabilities;
      }
      throw new Error('unexpected request');
    });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        deviceLink: {
          invoke,
          onPresenceChanged: () => () => undefined,
          onStatusChanged: () => () => undefined,
          onRemotePush: () => () => undefined,
          onPeerLinkReset: () => () => undefined,
          onControlTargetChanged: () => () => undefined,
        },
      },
    });
    const routeA = modelCatalogKey('share:a', 'host')!;
    const readCount = () => invoke.mock.calls.filter(([, , args]) =>
      (args[0] as { op?: string; channel?: string })?.op === 'read'
      && (args[0] as { channel?: string })?.channel === 'maker:provider:list').length;

    const first = await renderHookFixture(() => useControlledModelLocations('host', 'self'));
    await flushMounted();
    await providers.prefetchDeviceProviders(routeA);
    expect(providers.getCachedDeviceProviders(routeA)?.providers[0]?.id).toBe('v1');
    await first.unmount();

    version = 'v2';
    const second = await renderHookFixture(() => useControlledModelLocations('host', 'self'));
    await flushMounted();
    expect(providers.getCachedDeviceProviders(routeA)?.providers[0]?.id).toBe('v2');
    await second.unmount();

    const offWatcher = registerControlledCatalogPushWatcher();
    try {
      const readsBeforeUnchanged = readCount();
      const third = await renderHookFixture(() => useControlledModelLocations('host', 'self'));
      await flushMounted();
      expect(readCount()).toBe(readsBeforeUnchanged);
      expect(providers.getCachedDeviceProviders(routeA)?.providers[0]?.id).toBe('v2');
      await third.unmount();

      version = 'v3';
      invalidateDetachedControlledModelLocations('host');
      expect(providers.getCachedDeviceProviders(routeA)).toBeNull();
      expect(readCount()).toBe(readsBeforeUnchanged);

      const fourth = await renderHookFixture(() => useControlledModelLocations('host', 'self'));
      await flushMounted();
      await providers.prefetchDeviceProviders(routeA);
      expect(providers.getCachedDeviceProviders(routeA)?.providers[0]?.id).toBe('v3');
      await fourth.unmount();
    } finally {
      offWatcher();
      await act(async () => { evictAllRemoteCapabilities(); });
    }
  });

  it('retains locations across rapid task-switch remounts while global push watcher is active, and detaches on change or grace expiry', async () => {
    vi.useFakeTimers();
    let onProvidersChanged: (() => void) | undefined;
    let detachCount = 0;
    let selfVersion = 'v1';
    const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
      if (channel !== CONTROLLED_MODEL_CATALOG_CHANNEL) throw new Error('unexpected channel');
      const request = args[0] as { op?: string; channel?: string } | undefined;
      if (request?.op === 'locations') {
        return { status: 'complete', locations: [{ agentDeviceId: 'self', name: 'Self' }] };
      }
      if (request?.op === 'read') {
        return request.channel === 'maker:provider:list' ? { providers: [provider(selfVersion)] } : capabilities;
      }
      throw new Error('unexpected request');
    });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        deviceLink: {
          invoke,
          onPresenceChanged: () => () => { detachCount += 1; },
          onStatusChanged: () => () => undefined,
          onRemotePush: () => () => undefined,
          onPeerLinkReset: () => () => undefined,
          onControlTargetChanged: () => () => undefined,
        },
        maker: {
          onProvidersChanged: (cb: () => void) => {
            onProvidersChanged = cb;
            return () => { onProvidersChanged = undefined; };
          },
          onAgentsChanged: () => () => undefined,
          onPluginEnginesChanged: () => () => undefined,
        },
      },
    });
    const offWatcher = registerControlledCatalogPushWatcher();
    const routeSelf = modelCatalogKey('self', 'host')!;
    const locationReads = () =>
      invoke.mock.calls.filter(
        ([, ch, args]) => ch === CONTROLLED_MODEL_CATALOG_CHANNEL && (args[0] as { op?: string })?.op === 'locations',
      ).length;
    const providerReads = () =>
      invoke.mock.calls.filter(
        ([, ch, args]) =>
          ch === CONTROLLED_MODEL_CATALOG_CHANNEL
          && (args[0] as { op?: string; channel?: string })?.op === 'read'
          && (args[0] as { channel?: string })?.channel === 'maker:provider:list',
      ).length;
    try {
      const first = await renderHookFixture(() => useControlledModelLocations('host', 'self'));
      await flushMounted();
      await providers.prefetchDeviceProviders(routeSelf);
      expect(locationReads()).toBe(1);
      expect(providerReads()).toBe(1);

      await first.unmount();
      expect(detachCount).toBe(0);

      const second = await renderHookFixture(() => useControlledModelLocations('host', 'self'));
      await flushMounted();
      expect(locationReads()).toBe(1);
      expect(providerReads()).toBe(1);
      expect(second.result.current?.map(item => item.agentDeviceId)).toEqual(['self']);

      await second.unmount();
      selfVersion = 'v2';
      act(() => { onProvidersChanged?.(); });
      expect(detachCount).toBe(1);

      const third = await renderHookFixture(() => useControlledModelLocations('host', 'self'));
      await flushMounted();
      expect(locationReads()).toBe(2);
      await providers.prefetchDeviceProviders(routeSelf);
      expect(providers.getCachedDeviceProviders(routeSelf)?.providers[0]?.id).toBe('v2');

      await third.unmount();
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      expect(detachCount).toBe(2);
    } finally {
      offWatcher();
      await act(async () => { evictAllRemoteCapabilities(); });
      vi.useRealTimers();
    }
  });

  it.each(['before', 'after'])(
    'restores locations when a task remounts %s an in-flight catalog refresh completes',
    async (remountTiming) => {
      vi.useFakeTimers();
      let remotePush: ((push: { deviceId: string; channel: string }) => void) | undefined;
      let finishRefresh!: (value: unknown) => void;
      const locationsResult = (name: string) => ({
        status: 'complete', locations: [{ agentDeviceId: 'host', name }],
      });
      const invoke = vi.fn().mockResolvedValue(locationsResult('Latest'))
        .mockResolvedValueOnce(locationsResult('Initial'))
        .mockReturnValueOnce(new Promise((resolve) => { finishRefresh = resolve; }));
      Object.defineProperty(window, 'electronAPI', {
        configurable: true,
        value: { deviceLink: {
          invoke,
          onRemotePush: (callback: typeof remotePush) => {
            remotePush = callback;
            return () => { remotePush = undefined; };
          },
        } },
      });
      const offWatcher = registerControlledCatalogPushWatcher();
      try {
        const first = await renderHookFixture(() => useControlledModelLocations('host'));
        expect(first.result.current?.map(({ name }) => name)).toEqual(['Initial']);
        await act(async () => {
          remotePush?.({ deviceId: 'host', channel: CONTROLLED_MODEL_CATALOG_CHANGED });
        });
        expect(first.result.current).toEqual([]);
        expect(invoke).toHaveBeenCalledTimes(2);
        await first.unmount();

        const completeRefresh = () => act(async () => { finishRefresh(locationsResult('Refreshed')); });
        if (remountTiming === 'after') await completeRefresh();
        const next = await renderHookFixture(() => useControlledModelLocations('host'));
        if (remountTiming === 'before') await completeRefresh();

        const keptRefresh = remountTiming === 'before';
        expect(invoke).toHaveBeenCalledTimes(keptRefresh ? 2 : 3);
        expect(next.result.current?.map(({ name }) => name)).toEqual([keptRefresh ? 'Refreshed' : 'Latest']);
        await next.unmount();
      } finally {
        offWatcher();
        vi.useRealTimers();
      }
    },
  );

  it('ignores a late initial share list from the previous owner', async () => {
    const f = await mountSharePicker({ deferInitial: true });
    setDataOwnerGeneration('new-owner', 1);
    f.setSnapshot({
      ownerStamp: { dataOwnerId: 'new-owner', ownerGeneration: 1 },
      confirmedRegions: ['global'], received: [], active: true,
    });
    await act(() => f.push([]));
    await flushMounted(); expect(f.store.result.current.loaded).toBe(true);
    await act(() => f.resolveInitial([receivedShare()]));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(f.store.result.current.received).toEqual([]);
  });
});

describe('agent capability cache hits', () => {
  it('clears inherited loading state when the capability cache hits', async () => {
    const invoke = vi.fn(async (deviceId: string, channel: string) => {
      if (channel !== 'maker:get-capabilities') throw new Error('unexpected ' + channel);
      if (deviceId === 'pending') return new Promise<never>(() => undefined);
      return { ...capabilities, availableModels: [
        { ...capabilities.availableModels[0], displayName: 'cached' },
      ] };
    });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { deviceLink: { invoke } },
    });
    let entry: MountedRoot | undefined;
    try {
      await prefetchDeviceCapabilities('cached');

      let latest: ReturnType<typeof useAgentCapabilities> | undefined;
      function Probe({ deviceId }: { deviceId: string }) {
        latest = useAgentCapabilities('codex', deviceId);
        return null;
      }

      const mounted = await renderElement(createElement(Probe, { deviceId: 'pending' }));
      entry = mounted;
      await flushMounted();
      expect(latest?.loading).toBe(true);
      expect(latest?.capabilities).toBeNull();

      await act(async () => {
        mounted.root.render(createElement(Probe, { deviceId: 'cached' }));
      });
      await flushMounted();
      expect(latest?.loading).toBe(false);
      expect(latest?.error).toBeNull();
      expect(latest?.capabilities?.availableModels[0]?.displayName).toBe('cached');
    } finally {
      if (entry) await unmountElement(entry);
      await act(async () => { evictAllRemoteCapabilities(); });
    }
  });
});

describe('received-share model catalog freshness', () => {
  it.each(['providers', 'capabilities'] as const)('refreshes routed %s after direct details close', async (consumer) => {
    const f = await mountSharePicker();
    await f.unmountCatalog();
    const original = f.invoke.getMockImplementation()!;
    const routedReads: string[] = [];
    f.invoke.mockImplementation(async (device, channel, ...args: unknown[]) => {
      if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL) {
        const request = (args[0] as { channel: string; agentDeviceId: string }[])[0];
        routedReads.push(request.agentDeviceId);
        return original(device, request.channel);
      }
      return original(device, channel);
    });
    const target = modelCatalogKey('share:a', 'task-host')!;
    const hook = await renderHookFixture(() => consumer === 'providers'
      ? providers.useDeviceProviders(target) : useAgentCapabilities('claude-code', target));
    await flushMounted();
    const reads = routedReads.length;
    f.setProviders([provider('updated-route')]);
    f.setCapabilities({ ...capabilities, availableModels: [{ ...capabilities.availableModels[0], id: 'updated-route' }] });
    await act(async () => { f.push([receivedShare()]); });
    await flushMounted();
    expect(hook.result.current.loading).toBe(false);
    expect(providers.getCachedDeviceProviders(target)?.providers[0]?.id).toBe('updated-route');
    expect(getCachedCapabilities('claude-code', target)?.availableModels[0]?.id).toBe('updated-route');
    expect(routedReads.length).toBeGreaterThan(reads);
    expect(routedReads.every(source => source === 'share:a')).toBe(true);
  });

  it('updates mounted and cached catalogs on unchanged membership, including empty → restored', async () => {
    const f = await mountSharePicker();
    const reads = f.providerReads();
    f.setProviders([]);
    f.setCapabilities({ ...capabilities, availableModels: [] });
    await act(async () => { f.push([receivedShare()]); });
    await flushMounted();
    expect(f.latest().providers).toEqual([]);
    expect(providers.getCachedDeviceProviders('share:a')?.providers).toEqual([]);
    expect(f.providerReads()).toBe(reads + 1);
    expect(getCachedCapabilities('claude-code', 'share:a')?.availableModels).toEqual([]);
    const restored = provider('restored');
    restored.models['claude-code'] = [{ id: 'restored-model', name: 'Restored', contextWindow: 32000, efforts: [], defaultEffort: null }];
    f.setProviders([restored]);
    f.setCapabilities({ ...capabilities, availableModels: [{ ...capabilities.availableModels[0], id: 'restored-model' }] });
    await act(async () => { f.push([receivedShare()]); });
    await flushMounted();
    expect(f.latest().providers[0]?.models['claude-code']?.[0]?.id).toBe('restored-model');
    expect(providers.getCachedDeviceProviders('share:a')?.providers[0]?.id).toBe('restored');
    expect(getCachedCapabilities('claude-code', 'share:a')?.availableModels[0]?.id).toBe('restored-model');
    expect(f.providerReads()).toBe(reads + 2);
    expect(f.capabilityReads()).toBe(6);
  });

  it('does not prefetch unopened shares or reread unchanged offline/paused shares', async () => {
    const f = await mountSharePicker();
    const unavailable = [receivedShare({ shareId: 'offline', hostOnline: false }), receivedShare({ shareId: 'paused', status: 'paused' })];
    const snapshot = receivedSnapshot([receivedShare(), receivedShare({ shareId: 'unopened' }), ...unavailable]);
    f.setSnapshot(snapshot);
    await providers.prefetchDeviceProviders('share:offline');
    await providers.prefetchDeviceProviders('share:paused');
    await act(async () => { f.push([...snapshot.received]); });
    await flushMounted();
    const reads = f.providerReads();
    await act(async () => { f.push([...snapshot.received]); });
    await flushMounted();
    expect(f.providerReads()).toBe(reads + 1);
    expect(providers.getCachedDeviceProviders('share:unopened')).toBeNull();
  });
  it('coalesces repeated unchanged pushes during a slow read and keeps the last catalog', async () => {
    const f = await mountSharePicker();
    const original = f.invoke.getMockImplementation()!;
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    let hold = true;
    f.invoke.mockImplementation(async (device, channel) => {
      if (hold) await pending;
      return original(device, channel);
    });
    const reads = f.providerReads();
    await act(async () => { f.push([receivedShare()]); });
    expect(f.providerReads()).toBe(reads + 1);
    for (let n = 0; n < 8; n++) {
      await act(async () => { f.push([receivedShare()]); });
    }
    expect(f.providerReads()).toBe(reads + 1);
    f.setProviders([provider('last')]);
    hold = false;
    await act(async () => { finish(); });
    await flushMounted();
    expect(f.providerReads()).toBe(reads + 2);
    expect(f.latest().providers[0]?.id).toBe('last');
  });

  it.each(['direct', 'routed'])('invalidates a loaded but unused empty %s catalog without background polling', async (route) => {
    const f = await mountSharePicker();
    const cached = receivedShare({ shareId: 'cached' });
    const snapshot = receivedSnapshot([receivedShare(), cached]);
    f.setSnapshot(snapshot);
    await act(async () => { f.push([...snapshot.received]); });
    await flushMounted();
    const original = f.invoke.getMockImplementation()!;
    f.invoke.mockImplementation(async (device, channel) => channel === CONTROLLED_MODEL_CATALOG_CHANNEL
      || (device === 'share:cached' && channel === 'maker:provider:list')
      ? { providers: [] } : original(device, channel));
    const target = route === 'routed' ? modelCatalogKey('share:cached', 'task-host')! : 'share:cached';
    await providers.prefetchDeviceProviders(target);
    expect(providers.getCachedDeviceProviders(target)?.providers).toEqual([]);
    const reads = f.providerReads();
    await act(async () => { f.push([...snapshot.received]); });
    await flushMounted();
    expect(providers.getCachedDeviceProviders(target)).toBeNull();
    expect(f.providerReads()).toBe(reads + 1);
  });

  describe('while nobody can see the window', () => {
    let uninstallGate: (() => void) | undefined;
    afterEach(() => {
      uninstallGate?.();
      uninstallGate = undefined;
      delete (window as { __xdtHiddenAnimationGateLastHidden?: boolean }).__xdtHiddenAnimationGateLastHidden;
      vi.useRealTimers();
    });

    async function mountRoutedShare() {
      vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
      const f = await mountSharePicker();
      const original = f.invoke.getMockImplementation()!;
      const routed: string[] = [];
      f.invoke.mockImplementation(async (device, channel, ...args: unknown[]) => {
        if (channel !== CONTROLLED_MODEL_CATALOG_CHANNEL) return original(device, channel);
        const request = (args[0] as { channel: string }[])[0];
        routed.push(request.channel);
        return original(device, request.channel);
      });
      let hiddenChanged: (hidden: boolean, physicalHidden?: boolean) => void = () => undefined;
      Object.assign(window.electronAPI, {
        onWindowHiddenChange: (listener: typeof hiddenChanged) => {
          hiddenChanged = listener;
          return () => undefined;
        },
      });
      uninstallGate = installHiddenAnimationGate();
      const target = modelCatalogKey('share:a', 'task-host')!;
      const hook = await renderHookFixture(() => providers.useDeviceProviders(target));
      await flushMounted();
      return {
        f, hook, routed,
        reads: () => f.invoke.mock.calls.length,
        lock: async () => { await act(async () => { hiddenChanged(true, false); }); await flushMounted(); },
        unlock: async () => { await act(async () => { hiddenChanged(false); }); await flushMounted(); },
        pollFor: async (minutes: number, next: () => ProviderShareReceived[] = () => [receivedShare()]) => {
          for (let minute = 0; minute < minutes; minute += 1) {
            await act(async () => { await vi.advanceTimersByTimeAsync(60_000); f.push(next()); });
            await flushMounted();
          }
        },
      };
    }

    it('stops rereading an unchanged share every minute while locked and catches up once on unlock', async () => {
      const r = await mountRoutedShare();
      await r.pollFor(1);
      expect(r.routed.slice(-4).sort()).toEqual([
        'maker:get-capabilities', 'maker:get-capabilities', 'maker:get-capabilities', 'maker:provider:list',
      ]);

      await r.lock();
      const lockedFrom = r.routed.length;
      await r.pollFor(20);
      expect(r.routed.length).toBe(lockedFrom);

      r.f.setProviders([provider('after-unlock')]);
      await r.unlock();
      expect(r.routed.length).toBe(lockedFrom + 4);
      expect(r.hook.result.current.providers[0]?.id).toBe('after-unlock');

      await r.lock();
      await r.unlock();
      expect(r.routed.length).toBe(lockedFrom + 4);
    });

    it('keeps the visible cadence for an hour and only renews expiring snapshots over a locked hour', async () => {
      const r = await mountRoutedShare();
      const trusted = { stale: false, remainingMs: PROVIDER_METADATA_TRUST_MS };
      r.f.setContinuity({ provider: trusted, capabilities: trusted });
      const start = r.routed.length;
      await r.pollFor(60);
      const visible = r.routed.length - start;
      await r.lock();
      const lockedFrom = r.routed.length;
      await r.pollFor(60);
      const locked = r.routed.length - lockedFrom;
      expect(visible).toBe(240);
      expect(locked).toBeGreaterThan(0);
      expect(locked).toBeLessThanOrEqual(8);
      expect(r.hook.result.current.providers[0]?.id).toBe('shared-model-provider');
    });

    it('still applies a pause immediately and does not reread it on unlock', async () => {
      const r = await mountRoutedShare();
      await r.lock();
      await r.pollFor(1);
      const beforePause = r.routed.length;
      r.f.setProviders([]);
      r.f.setSnapshot(receivedSnapshot([receivedShare({ status: 'paused' })]));
      await r.pollFor(1, () => [receivedShare({ status: 'paused' })]);
      expect(r.routed.length).toBeGreaterThan(beforePause);
      expect(r.hook.result.current.providers).toEqual([]);
      const reads = r.reads();
      await r.unlock();
      expect(r.reads()).toBe(reads);
    });

    it('drops the owed reread when the account changes before unlock', async () => {
      const r = await mountRoutedShare();
      await r.lock();
      await r.pollFor(1);
      await act(async () => { setDataOwnerGeneration('next-owner', 9); });
      await flushMounted();
      const reads = r.reads();
      await r.unlock();
      expect(r.reads()).toBe(reads);
    });
  });

  it('refreshes the model capability consumer after the settings catalog unmounts', async () => {
    const f = await mountSharePicker();
    await f.unmountCatalog();
    const hook = await renderHookFixture(() => useAgentCapabilities('claude-code', 'share:a'));
    await flushMounted();
    f.setCapabilities({ ...capabilities, availableModels: [{ ...capabilities.availableModels[0], id: 'new-capability-model' }] });
    await act(async () => { f.push([receivedShare()]); });
    await flushMounted();
    expect(hook.result.current.capabilities?.availableModels[0]?.id).toBe('new-capability-model');
  });

  it('revalidates locations on unscoped controlled plugin invalidation when picker only captures task host refresh', async () => {
    vi.useFakeTimers();
    try {
      let onRemotePush: ((event: { deviceId: string; channel: string; payload?: unknown }) => void) | undefined;
      let locations: Array<{ agentDeviceId: string; name: string }> = [];
      const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL && (args[0] as { op?: string })?.op === 'locations') {
          return { status: 'ok', locations };
        }
        return [];
      });
      Object.defineProperty(window, 'electronAPI', {
        configurable: true,
        writable: true,
        value: {
          deviceLink: {
            invoke,
            onRemotePush: (cb: typeof onRemotePush) => {
              onRemotePush = cb;
              return () => { onRemotePush = undefined; };
            },
          },
        },
      });

      const hook = await renderHookFixture(() => ({
        locations: useControlledModelLocations('task-host'),
        remoteEngines: useRemotePluginEngines('task-host', false, true),
      }));
      await act(async () => { await Promise.resolve(); });
      expect(hook.result.current.locations).toEqual([]);
      const initialLocationReads = invoke.mock.calls.filter(
        ([, ch, args]) => ch === CONTROLLED_MODEL_CATALOG_CHANNEL && (args[0] as { op?: string })?.op === 'locations',
      ).length;
      expect(initialLocationReads).toBe(1);

      locations = [{ agentDeviceId: 'studio-new', name: 'Studio New' }];
      act(() => {
        onRemotePush?.({
          deviceId: 'task-host',
          channel: CONTROLLED_PLUGIN_ENGINES_CHANGED_CHANNEL,
          payload: {},
        });
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(DEVICE_PLUGIN_ENGINES_PUSH_COALESCE_MS + 50); });
      expect(hook.result.current.locations).toEqual([]);

      const releasePicker = retainActivePluginEnginePicker(() => {
        hook.result.current.remoteEngines.refresh();
      });
      try {
        await act(async () => { await vi.advanceTimersByTimeAsync(DEVICE_PLUGIN_ENGINES_PUSH_COALESCE_MS + 50); });
        expect(hook.result.current.locations).toEqual([{ agentDeviceId: 'studio-new', name: 'Studio New' }]);

        let releaseInFlight!: () => void;
        const holdNext = new Promise<void>((resolve) => { releaseInFlight = resolve; });
        let blockedOnce = false;
        invoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
          if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL && (args[0] as { op?: string })?.op === 'locations') {
            if (!blockedOnce) {
              blockedOnce = true;
              const snapshot = [...locations];
              await holdNext;
              return { status: 'ok', locations: snapshot };
            }
            return { status: 'ok', locations };
          }
          return [];
        });
        act(() => {
          onRemotePush?.({
            deviceId: 'task-host',
            channel: CONTROLLED_PLUGIN_ENGINES_CHANGED_CHANNEL,
            payload: { sourceDeviceId: 'studio-mid' },
          });
        });
        await act(async () => { await vi.advanceTimersByTimeAsync(DEVICE_PLUGIN_ENGINES_PUSH_COALESCE_MS + 10); });
        locations = [
          { agentDeviceId: 'studio-new', name: 'Studio New' },
          { agentDeviceId: 'studio-later', name: 'Studio Later' },
        ];
        act(() => {
          onRemotePush?.({
            deviceId: 'task-host',
            channel: CONTROLLED_PLUGIN_ENGINES_CHANGED_CHANNEL,
            payload: { sourceDeviceId: 'studio-later' },
          });
        });
        releaseInFlight();
        await act(async () => { await Promise.resolve(); });
        await act(async () => { await vi.advanceTimersByTimeAsync(DEVICE_PLUGIN_ENGINES_PUSH_COALESCE_MS + 50); });
        expect(hook.result.current.locations).toEqual([
          { agentDeviceId: 'studio-new', name: 'Studio New' },
          { agentDeviceId: 'studio-later', name: 'Studio Later' },
        ]);

        let failingReads = 0;
        invoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
          if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL && (args[0] as { op?: string })?.op === 'locations') {
            failingReads += 1;
            throw new Error('temporary network outage');
          }
          return [];
        });
        act(() => {
          onRemotePush?.({
            deviceId: 'task-host',
            channel: CONTROLLED_PLUGIN_ENGINES_CHANGED_CHANNEL,
            payload: { sourceDeviceId: 'studio-offline' },
          });
        });
        await act(async () => { await vi.advanceTimersByTimeAsync(DEVICE_PLUGIN_ENGINES_PUSH_COALESCE_MS + 5_000); });
        const readsAfterFailure = failingReads;
        expect(readsAfterFailure).toBeGreaterThanOrEqual(1);
        expect(readsAfterFailure).toBeLessThanOrEqual(3);
        await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
        expect(failingReads).toBe(readsAfterFailure);
      } finally {
        releasePicker();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops background received-share polls and focus retries for a routed share absent from authoritative task-host locations until task-host catalog changes', async () => {
    const f = await mountSharePicker();
    await f.unmountCatalog();
    let onRemotePush: ((event: { deviceId: string; channel: string; payload?: unknown }) => void) | undefined;
    let hostShares: Array<{ agentDeviceId: string; name: string }> = [];
    const original = f.invoke.getMockImplementation()!;
    const routedReads: Array<{ agentDeviceId: string; channel: string }> = [];
    f.invoke.mockImplementation(async (device, channel, ...args: unknown[]) => {
      if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL) {
        const request = (args[0] as Array<{ op?: string; agentDeviceId?: string; channel?: string }>)[0];
        if (request?.op === 'locations') {
          return { status: 'complete', locations: hostShares } as never;
        }
        if (request?.op === 'read' && request.agentDeviceId && request.channel) {
          routedReads.push({ agentDeviceId: request.agentDeviceId, channel: request.channel });
          if (!hostShares.some((loc) => loc.agentDeviceId === request.agentDeviceId)) {
            throw new Error('[PRECONDITION_FAILED] Model source is unavailable on the task computer');
          }
          return original(device, request.channel);
        }
      }
      return original(device, channel);
    });
    const deviceLink = (window as unknown as { electronAPI: { deviceLink: Record<string, unknown> } }).electronAPI.deviceLink;
    deviceLink.onRemotePush = (cb: typeof onRemotePush) => {
      onRemotePush = cb;
      return () => { onRemotePush = undefined; };
    };

    const target = modelCatalogKey('share:a', 'task-host')!;
    const hook = await renderHookFixture(() => ({
      locations: useControlledModelLocations('task-host'),
      providers: providers.useDeviceProviders(target),
      capabilities: useAgentCapabilities('claude-code', target),
    }));
    await flushMounted();
    expect(hook.result.current.locations).toEqual([]);
    expect(hook.result.current.providers.loading).toBe(false);
    expect(hook.result.current.capabilities.loading).toBe(false);

    const readsAfterMount = routedReads.length;
    for (let i = 0; i < 4; i++) {
      await act(async () => { f.push([receivedShare()]); });
      await flushMounted();
    }
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await flushMounted();
    expect(routedReads.length).toBe(readsAfterMount);
    expect(hook.result.current.providers.loading).toBe(false);
    expect(hook.result.current.capabilities.loading).toBe(false);

    hostShares = [{ agentDeviceId: 'share:a', name: 'Share A' }];
    f.setProviders([provider('restored-on-host')]);
    await act(async () => {
      onRemotePush?.({ deviceId: 'task-host', channel: CONTROLLED_MODEL_CATALOG_CHANGED, payload: {} });
    });
    await flushMounted();
    expect(hook.result.current.locations).toEqual([{ agentDeviceId: 'share:a', name: 'Share A' }]);
    expect(hook.result.current.providers.loading).toBe(false);
    expect(hook.result.current.providers.providers[0]?.id).toBe('restored-on-host');
    expect(routedReads.length).toBeGreaterThan(readsAfterMount);
  });

  it('recovers a mounted routed share on focus when it reappears in authoritative task-host locations without a catalog push, without re-reading unchanged locations', async () => {
    vi.useFakeTimers();
    try {
      const f = await mountSharePicker();
      await f.unmountCatalog();
      let hostShares: Array<{ agentDeviceId: string; name: string }> = [{ agentDeviceId: 'share:a', name: 'Share A' }];
      f.setProviders([provider('initial-on-host')]);
      const original = f.invoke.getMockImplementation()!;
      const routedReads: Array<{ agentDeviceId: string; channel: string }> = [];
      f.invoke.mockImplementation(async (device, channel, ...args: unknown[]) => {
        if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL) {
          const request = (args[0] as Array<{ op?: string; agentDeviceId?: string; channel?: string }>)[0];
          if (request?.op === 'locations') {
            return { status: 'complete', locations: hostShares } as never;
          }
          if (request?.op === 'read' && request.agentDeviceId && request.channel) {
            routedReads.push({ agentDeviceId: request.agentDeviceId, channel: request.channel });
            if (!hostShares.some((loc) => loc.agentDeviceId === request.agentDeviceId)) {
              throw new Error('[PRECONDITION_FAILED] Model source is unavailable on the task computer');
            }
            return original(device, request.channel);
          }
        }
        return original(device, channel);
      });

      const target = modelCatalogKey('share:a', 'task-host')!;
      const hook = await renderHookFixture(() => ({
        locations: useControlledModelLocations('task-host'),
        providers: providers.useDeviceProviders(target),
        capabilities: useAgentCapabilities('claude-code', target),
      }));
      await flushMounted();
      expect(hook.result.current.locations).toEqual([{ agentDeviceId: 'share:a', name: 'Share A' }]);
      expect(hook.result.current.providers.providers[0]?.id).toBe('initial-on-host');
      expect(hook.result.current.providers.error).toBeNull();
      expect(hook.result.current.capabilities.capabilities).not.toBeNull();
      expect(hook.result.current.capabilities.error).toBeNull();

      hostShares = [];
      await act(async () => { await vi.advanceTimersByTimeAsync(REMOTE_CATALOG_FRESH_MS + 1_000); });
      await act(async () => { window.dispatchEvent(new Event('focus')); });
      await flushMounted();
      expect(hook.result.current.locations).toEqual([]);
      expect(hook.result.current.providers.loading).toBe(false);
      expect(hook.result.current.providers.error).toContain('Model source is unavailable on the task computer');
      expect(hook.result.current.capabilities.loading).toBe(false);
      expect(hook.result.current.capabilities.error).toContain('Model source is unavailable on the task computer');

      const readsWhileAbsent = routedReads.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(REMOTE_CATALOG_FRESH_MS + 1_000); });
      await act(async () => { window.dispatchEvent(new Event('focus')); });
      await flushMounted();
      expect(routedReads.length).toBe(readsWhileAbsent);

      hostShares = [{ agentDeviceId: 'share:a', name: 'Share A' }];
      f.setProviders([provider('reappeared-on-host')]);
      const providerReadsBeforeReappear = routedReads.filter((entry) => entry.channel === 'maker:provider:list').length;
      await act(async () => { await vi.advanceTimersByTimeAsync(REMOTE_CATALOG_FRESH_MS + 1_000); });
      await act(async () => { window.dispatchEvent(new Event('focus')); });
      await flushMounted();
      expect(hook.result.current.locations).toEqual([{ agentDeviceId: 'share:a', name: 'Share A' }]);
      expect(hook.result.current.providers.loading).toBe(false);
      expect(hook.result.current.providers.error).toBeNull();
      expect(hook.result.current.providers.providers[0]?.id).toBe('reappeared-on-host');
      expect(hook.result.current.capabilities.loading).toBe(false);
      expect(hook.result.current.capabilities.error).toBeNull();
      expect(hook.result.current.capabilities.capabilities).not.toBeNull();
      expect(routedReads.filter((entry) => entry.channel === 'maker:provider:list').length).toBe(
        providerReadsBeforeReappear + 1,
      );

      const readsAfterRecovery = routedReads.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(REMOTE_CATALOG_FRESH_MS + 1_000); });
      await act(async () => { window.dispatchEvent(new Event('focus')); });
      await flushMounted();
      expect(routedReads.length).toBe(readsAfterRecovery);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops the authoritative absence of a route when the task-host provider invalidation discards the locations snapshot', async () => {
    vi.useFakeTimers();
    try {
      const f = await mountSharePicker();
      await f.unmountCatalog();
      let hostShares: Array<{ agentDeviceId: string; name: string }> = [{ agentDeviceId: 'share:a', name: 'Share A' }];
      let holdLocations = false;
      const original = f.invoke.getMockImplementation()!;
      f.invoke.mockImplementation(async (device, channel, ...args: unknown[]) => {
        if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL) {
          const request = (args[0] as Array<{ op?: string; agentDeviceId?: string; channel?: string }>)[0];
          if (request?.op === 'locations') {
            if (holdLocations) return new Promise<never>(() => {});
            return { status: 'complete', locations: hostShares } as never;
          }
          if (request?.op === 'read' && request.agentDeviceId && request.channel) {
            if (!hostShares.some((loc) => loc.agentDeviceId === request.agentDeviceId)) {
              throw new Error('[PRECONDITION_FAILED] Model source is unavailable on the task computer');
            }
            return original(device, request.channel);
          }
        }
        return original(device, channel);
      });

      const target = modelCatalogKey('share:a', 'task-host')!;
      await renderHookFixture(() => ({
        locations: useControlledModelLocations('task-host'),
        providers: providers.useDeviceProviders(target),
      }));
      await flushMounted();

      hostShares = [];
      await act(async () => { await vi.advanceTimersByTimeAsync(REMOTE_CATALOG_FRESH_MS + 1_000); });
      await act(async () => { window.dispatchEvent(new Event('focus')); });
      await flushMounted();
      expect(isRoutedCatalogAuthoritativelyAbsent(target)).toBe(true);

      holdLocations = true;
      await act(async () => { providers.evictDeviceProviders('task-host'); });
      expect(isRoutedCatalogAuthoritativelyAbsent(target)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves a refused routed share negative cache across unchanged complete and degraded focus refreshes until TTL expiry while recovering genuinely added sources', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      const f = await mountSharePicker();
      await f.unmountCatalog();
      let locationsStatus: 'complete' | 'degraded' = 'complete';
      let hostShares: Array<{ agentDeviceId: string; name: string }> = [
        { agentDeviceId: 'share:a', name: 'Share A' },
      ];
      let shareARefused = true;
      const original = f.invoke.getMockImplementation()!;
      const routedReads: Array<{ agentDeviceId: string; channel: string }> = [];
      f.invoke.mockImplementation(async (device, channel, ...args: unknown[]) => {
        if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL) {
          const request = (args[0] as Array<{ op?: string; agentDeviceId?: string; channel?: string }>)[0];
          if (request?.op === 'locations') {
            return { status: locationsStatus, locations: hostShares } as never;
          }
          if (request?.op === 'read' && request.agentDeviceId && request.channel) {
            routedReads.push({ agentDeviceId: request.agentDeviceId, channel: request.channel });
            if (!hostShares.some((loc) => loc.agentDeviceId === request.agentDeviceId)) {
              throw new Error('[PRECONDITION_FAILED] Model source is unavailable on the task computer');
            }
            if (request.agentDeviceId === 'share:a' && shareARefused) {
              throw new Error('[REMOTE_AGENT_SHARE_PAUSED] the owner has paused this share');
            }
            if (request.channel === 'maker:provider:list') {
              return { providers: [provider(request.agentDeviceId === 'share:b' ? 'restored-b' : 'restored-a')] };
            }
            return capabilities;
          }
        }
        return original(device, channel);
      });

      const shareA = receivedShare({ shareId: 'a' });
      const shareB = receivedShare({ shareId: 'b' });
      const routeA = modelCatalogKey('share:a', 'task-host')!;
      const routeB = modelCatalogKey('share:b', 'task-host')!;
      f.setSnapshot(receivedSnapshot([shareA, shareB]));

      const hook = await renderHookFixture(() => ({
        locations: useControlledModelLocations('task-host'),
        providersA: providers.useDeviceProviders(routeA),
        providersB: providers.useDeviceProviders(routeB),
      }));
      await flushMounted();

      const readsForA = () => routedReads.filter((entry) => entry.agentDeviceId === 'share:a').length;
      const readsForB = () => routedReads.filter((entry) => entry.agentDeviceId === 'share:b').length;
      expect(hook.result.current.providersA.error).toContain('REMOTE_AGENT_SHARE_PAUSED');
      const initialReadsA = readsForA();
      expect(initialReadsA).toBeGreaterThan(0);

      await act(async () => { await vi.advanceTimersByTimeAsync(REMOTE_CATALOG_FRESH_MS + 1_000); });
      await act(async () => { window.dispatchEvent(new Event('focus')); });
      await flushMounted();

      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      await act(async () => { f.push([shareA, shareB]); });
      await flushMounted();
      expect(readsForA()).toBe(initialReadsA);

      locationsStatus = 'degraded';
      await act(async () => { await vi.advanceTimersByTimeAsync(REMOTE_CATALOG_FRESH_MS + 1_000); });
      await act(async () => { window.dispatchEvent(new Event('focus')); });
      await flushMounted();

      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      await act(async () => { f.push([shareA, shareB]); });
      await flushMounted();
      expect(readsForA()).toBe(initialReadsA);

      const readsBBeforeAdd = readsForB();
      locationsStatus = 'complete';
      hostShares = [
        { agentDeviceId: 'share:a', name: 'Share A' },
        { agentDeviceId: 'share:b', name: 'Share B' },
      ];
      await act(async () => { await vi.advanceTimersByTimeAsync(REMOTE_CATALOG_FRESH_MS + 1_000); });
      await act(async () => { window.dispatchEvent(new Event('focus')); });
      await flushMounted();
      expect(readsForB()).toBeGreaterThan(readsBBeforeAdd);
      expect(hook.result.current.providersB.providers[0]?.id).toBe('restored-b');

      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      await act(async () => { f.push([shareA, shareB]); });
      await flushMounted();
      expect(readsForA()).toBe(initialReadsA);

      shareARefused = false;
      await act(async () => { await vi.advanceTimersByTimeAsync(ROUTED_CATALOG_NEGATIVE_TTL_MS); });
      await act(async () => { f.push([shareA, shareB]); });
      await flushMounted();
      expect(readsForA()).toBeGreaterThan(initialReadsA);
      expect(hook.result.current.providersA.providers[0]?.id).toBe('restored-a');
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears a brief absence refusal on unchanged complete and degraded focus refreshes while keeping co-listed access refusals suppressed', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      const f = await mountSharePicker();
      await f.unmountCatalog();
      let locationsStatus: 'complete' | 'degraded' = 'complete';
      const hostShares = [
        { agentDeviceId: 'share:a', name: 'Share A' },
        { agentDeviceId: 'share:b', name: 'Share B' },
      ];
      let shareBAbsent = false;
      let shareBProviderId = 'initial-b';
      const original = f.invoke.getMockImplementation()!;
      const routedReads: Array<{ agentDeviceId: string; channel: string }> = [];
      f.invoke.mockImplementation(async (device, channel, ...args: unknown[]) => {
        if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL) {
          const request = (args[0] as Array<{ op?: string; agentDeviceId?: string; channel?: string }>)[0];
          if (request?.op === 'locations') {
            return { status: locationsStatus, locations: hostShares } as never;
          }
          if (request?.op === 'read' && request.agentDeviceId && request.channel) {
            routedReads.push({ agentDeviceId: request.agentDeviceId, channel: request.channel });
            if (request.agentDeviceId === 'share:a') {
              throw new Error('[REMOTE_AGENT_SHARE_PAUSED] the owner has paused this share');
            }
            if (request.agentDeviceId === 'share:b') {
              if (shareBAbsent) {
                throw new Error('[PRECONDITION_FAILED] Model source is unavailable on the task computer');
              }
              if (request.channel === 'maker:provider:list') {
                return { providers: [provider(shareBProviderId)] };
              }
              return capabilities;
            }
          }
        }
        return original(device, channel);
      });

      const shareA = receivedShare({ shareId: 'a' });
      const shareB = receivedShare({ shareId: 'b' });
      const routeA = modelCatalogKey('share:a', 'task-host')!;
      const routeB = modelCatalogKey('share:b', 'task-host')!;
      f.setSnapshot(receivedSnapshot([shareA, shareB]));

      const hook = await renderHookFixture(() => ({
        locations: useControlledModelLocations('task-host'),
        providersA: providers.useDeviceProviders(routeA),
        providersB: providers.useDeviceProviders(routeB),
      }));
      await flushMounted();

      const readsForA = () => routedReads.filter((entry) => entry.agentDeviceId === 'share:a').length;
      const readsForB = () => routedReads.filter((entry) => entry.agentDeviceId === 'share:b').length;
      expect(hook.result.current.providersA.error).toContain('REMOTE_AGENT_SHARE_PAUSED');
      expect(hook.result.current.providersB.providers[0]?.id).toBe('initial-b');
      const initialReadsA = readsForA();

      shareBAbsent = true;
      await act(async () => { await refreshRemoteCatalogSnapshot('share:b'); });
      await flushMounted();
      expect(hook.result.current.providersB.error).toContain('Model source is unavailable on the task computer');

      shareBAbsent = false;
      shareBProviderId = 'restored-b-complete';
      const readsBBeforeCompleteFocus = readsForB();
      await act(async () => { await vi.advanceTimersByTimeAsync(REMOTE_CATALOG_FRESH_MS + 1_000); });
      await act(async () => { window.dispatchEvent(new Event('focus')); });
      await flushMounted();

      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      await act(async () => { f.push([shareA, shareB]); });
      await flushMounted();
      expect(readsForB()).toBeGreaterThan(readsBBeforeCompleteFocus);
      expect(hook.result.current.providersB.providers[0]?.id).toBe('restored-b-complete');
      expect(readsForA()).toBe(initialReadsA);

      shareBAbsent = true;
      await act(async () => { await refreshRemoteCatalogSnapshot('share:b'); });
      await flushMounted();
      expect(hook.result.current.providersB.error).toContain('Model source is unavailable on the task computer');

      locationsStatus = 'degraded';
      shareBAbsent = false;
      shareBProviderId = 'restored-b-degraded';
      const readsBBeforeDegradedFocus = readsForB();
      await act(async () => { await vi.advanceTimersByTimeAsync(REMOTE_CATALOG_FRESH_MS + 1_000); });
      await act(async () => { window.dispatchEvent(new Event('focus')); });
      await flushMounted();

      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      await act(async () => { f.push([shareA, shareB]); });
      await flushMounted();
      expect(readsForB()).toBeGreaterThan(readsBBeforeDegradedFocus);
      expect(hook.result.current.providersB.providers[0]?.id).toBe('restored-b-degraded');
      expect(readsForA()).toBe(initialReadsA);
    } finally {
      vi.useRealTimers();
    }
  });

});
