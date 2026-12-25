// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ isAuthenticated: true, deviceId: 'self', dataOwnerId: 'test-owner' }),
}));
vi.mock('@/hooks/useGitSafetySettings', () => ({
  prefetchDeviceGitSafetySettings: vi.fn(),
  evictDeviceGitSafetySettings: vi.fn(),
}));
vi.mock('@/features/device-link/mirrorCacheClient', () => ({
  cancelSessionListPersist: vi.fn(),
  clearCachedDevice: vi.fn(),
  clearMirrorCacheAccountState: vi.fn(),
  readCachedSessionList: vi.fn(async () => []),
  scheduleSessionListPersist: vi.fn(),
  sessionListOwnerTokensReady: () => true,
}));
vi.mock('../../main/appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'test-owner', isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../main/clientEndpointsService.js', () => ({ getClientEndpoint: () => 'https://catalog.invalid' }));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { useDeviceLinkRemoteProjects } from '@/features/device-link/useDeviceLinkRemoteProjects';
import { getCachedCapabilities, prefetchDeviceCapabilities, useAgentCapabilities } from '@/hooks/useAgentCapabilities';
import { useControlledModelLocations } from '@/hooks/useControlledModelLocations';
import { getCachedDeviceProviders, prefetchDeviceProviders } from '@/hooks/useDeviceProviders';
import { useDevicesProviders } from '@/hooks/useDevicesProviders';
import { invalidateRemoteCatalogSnapshots } from '@/lib/remoteCatalogSnapshot';
import {
  expireProviderMetadataFreshness, invalidateProviderMetadataContinuity, invokeProviderMetadataContinuity,
} from '../../main/device-link/providerMetadataContinuity';
import { modelCatalogKey } from '../../shared/controlledModelCatalog';

type Catalog = Record<string, string[]>;
const DEVICE_IDS = ['supplier'];
const capabilities = { availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] };
const reply = (catalog: Catalog) => ({
  providers: Object.entries(catalog).map(([name, models], index) => ({
    id: `provider-${index}`,
    name,
    connected: true,
    agents: ['codex'],
    routing: { codex: {} },
    models: {
      codex: models.map((id) => ({ id, name: id, contextWindow: 200_000, efforts: [], defaultEffort: null })),
    },
  })),
  providerContinuity: { stale: false, remainingMs: 30 * 60_000 },
});

describe('remote model catalog after a missed change notice', () => {
  let catalog: Catalog;
  let readCatalog: () => Promise<unknown>;
  let readCapabilities: () => Promise<unknown>;
  let catalogReads: number;
  let routedCatalog: Catalog;
  let readRoutedCatalog: () => Promise<unknown>;
  let readRoutedCapabilities: () => Promise<unknown>;
  let routedReads: number;
  let routedCapabilityReads: number;
  let listeners: Record<string, Set<(event: unknown) => void>>;

  const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
  const emit = async (name: string, event: unknown) => {
    await act(async () => {
      for (const listener of [...(listeners[name] ?? [])]) listener(event);
      await vi.advanceTimersByTimeAsync(0);
    });
    await settle();
  };
  const reconnect = {
    'the controller connection returns': async () => {
      await emit('onStatusChanged', { status: 'connecting' });
      return () => emit('onStatusChanged', { status: 'online' });
    },
    'the supplier link reopens': async () => {
      await emit('onPeerLinkReset', { deviceId: 'supplier' });
      return () => emit('onPeerLinkReopened', { deviceId: 'supplier' });
    },
  };
  const cases = Object.keys(reconnect) as Array<keyof typeof reconnect>;
  const mount = async () => {
    const hook = renderHook(() => {
      useDeviceLinkRemoteProjects();
      return useDevicesProviders(DEVICE_IDS, { retainDisplaySnapshot: true }).get('supplier');
    });
    await settle();
    await settle();
    return () => Object.fromEntries((hook.result.current?.providers ?? [])
      .map((provider) => [provider.name, provider.models.codex?.map((model) => model.id)]));
  };

  beforeEach(() => {
    vi.useFakeTimers();
    setDataOwnerGeneration('test-owner', 1);
    catalog = { Main: ['old'], Extra: ['kept'] };
    readCatalog = async () => reply(catalog);
    readCapabilities = async () => ({ ...capabilities });
    catalogReads = 0;
    routedCatalog = { Routed: ['old'] };
    readRoutedCatalog = async () => reply(routedCatalog);
    readRoutedCapabilities = async () => ({ ...capabilities });
    routedReads = 0;
    routedCapabilityReads = 0;
    listeners = {};
    const events = Object.fromEntries([
      'onResponsivenessChanged', 'onPresenceChanged', 'onRemotePush', 'onStatusChanged', 'onAccessRevoked',
      'onControlTargetChanged', 'onPeerLinkReset', 'onPeerLinkReopened', 'onDeviceDirectoryInvalidated',
    ].map((name) => [name, (listener: (event: unknown) => void) => {
      (listeners[name] ??= new Set()).add(listener);
      return () => { listeners[name]?.delete(listener); };
    }]));
    const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
      if (channel === 'maker:model-catalog:read') {
        const request = args[0] as { op: string; channel?: string };
        if (request.op === 'locations') {
          return { status: 'complete', locations: [{ agentDeviceId: 'source', name: 'Source' }] };
        }
        if (request.channel === 'maker:get-capabilities') {
          routedCapabilityReads += 1;
          return readRoutedCapabilities();
        }
        routedReads += 1;
        return readRoutedCatalog();
      }
      if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [] };
      if (channel === 'maker:get-capabilities') return readCapabilities();
      if (channel !== 'maker:provider:list') return [];
      catalogReads += 1;
      return readCatalog();
    });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        maker: {},
        deviceLink: {
          ...events,
          invoke,
          subscribe: vi.fn(async () => ({})),
          unsubscribe: vi.fn(async () => {}),
          getState: vi.fn(async () => ({ linkStatus: 'online', disabledControlDeviceIds: [] })),
          listDevices: vi.fn(async () => ({ devices: [{
            deviceId: 'supplier', name: 'supplier', platform: 'darwin', appVersion: null, lastSeenAt: null,
            online: true, remoteControlEnabled: true, busy: false, controlEnabled: true, isSelf: false,
          }] })),
        },
      },
    });
  });
  afterEach(() => {
    cleanup();
    invalidateRemoteCatalogSnapshots();
    remoteProjectsStore.clear();
    setDataOwnerGeneration(null);
    vi.useRealTimers();
  });

  it.each(cases)('shows added, deleted and renamed entries once %s', async (kind) => {
    const shown = await mount();
    expect(shown()).toEqual({ Main: ['old'], Extra: ['kept'] });
    expect(catalogReads).toBe(1);

    const updates: Catalog[] = [
      { Main: ['old', 'added'], Extra: ['kept'], Another: ['other'] },
      { Main: ['added'] },
      { Renamed: ['added'] },
    ];
    for (const next of updates) {
      const readsBefore = catalogReads;
      const restore = await reconnect[kind]();
      catalog = next;
      await restore();
      expect(shown()).toEqual(next);
      expect(catalogReads).toBe(readsBefore + 1);
    }
  });

  it.each(cases)('keeps the last list when the read fails after %s and recovers on focus', async (kind) => {
    const shown = await mount();
    const restore = await reconnect[kind]();
    catalog = { Main: ['new'] };
    readCatalog = async () => { throw new Error('[DEVICE_LINK_TIMEOUT] timed out'); };
    await restore();
    expect(shown()).toEqual({ Main: ['old'], Extra: ['kept'] });

    readCatalog = async () => reply(catalog);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(shown()).toEqual({ Main: ['new'] });
  });

  it.each(cases)('drops a reply requested before %s when it arrives last', async (kind) => {
    const shown = await mount();
    const old = Promise.withResolvers<unknown>();
    readCatalog = () => old.promise;
    await emit('onRemotePush', { deviceId: 'supplier', channel: 'maker:provider:changed', payload: {} });
    const restore = await reconnect[kind]();
    catalog = { Main: ['new'] };
    readCatalog = async () => reply(catalog);
    await restore();
    old.resolve(reply({ Main: ['late'] }));
    await settle();
    await settle();
    expect(shown()).toEqual({ Main: ['new'] });
  });

  const failRead = async () => { throw new Error('[DEVICE_LINK_TIMEOUT] timed out'); };
  const usable = () => getCachedDeviceProviders('supplier')?.providers.map((provider) => provider.name) ?? null;

  it.each(cases)('keeps the unexpired catalog usable while the read after %s waits and fails', async (kind) => {
    await mount();
    const restore = await reconnect[kind]();
    const slow = Promise.withResolvers<unknown>();
    readCatalog = () => slow.promise;
    await restore();
    expect(usable()).toEqual(['Main', 'Extra']);
    expect(getCachedCapabilities('codex', 'supplier')).not.toBeNull();
    slow.reject(new Error('[DEVICE_LINK_TIMEOUT] timed out'));
    readCapabilities = failRead;
    await settle();
    expect(usable()).toEqual(['Main', 'Extra']);
    expect(getCachedCapabilities('codex', 'supplier')).not.toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(30 * 60_000); });
    expect(usable()).toBeNull();
  });

  it.each(cases)('keeps checking after %s when only the remembered catalog came back', async (kind) => {
    const shown = await mount();
    const restore = await reconnect[kind]();
    readCatalog = async () => ({ ...reply(catalog), providerContinuity: { stale: true, remainingMs: 60_000 } });
    await restore();
    expect(usable()).toEqual(['Main', 'Extra']);
    catalog = { Main: ['new'] };
    readCatalog = async () => reply(catalog);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(shown()).toEqual({ Main: ['new'] });
    const reads = catalogReads;
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(catalogReads).toBe(reads);
  });

  it.each(cases)('does not revive a catalog withdrawn before %s', async (kind) => {
    await mount();
    readCatalog = failRead;
    await emit('onRemotePush', { deviceId: 'supplier', channel: 'maker:provider:changed', payload: {} });
    expect(usable()).toBeNull();
    const restore = await reconnect[kind]();
    await restore();
    expect(usable()).toBeNull();
  });

  it.each(cases)('drops the catalog when access is refused after %s', async (kind) => {
    const shown = await mount();
    const restore = await reconnect[kind]();
    readCatalog = async () => { throw new Error('[REMOTE_AGENT_SHARE_UNAVAILABLE] revoked'); };
    await restore();
    expect(usable()).toBeNull();
    expect(shown()).toEqual({});
  });

  it.each(cases)('rereads capabilities after %s and recovers them on focus', async (kind) => {
    await mount();
    const caps = renderHook(() => useAgentCapabilities('codex', 'supplier'));
    await settle();
    const restore = await reconnect[kind]();
    readCapabilities = failRead;
    await restore();
    expect(caps.result.current).toMatchObject({ capabilities: { hasFastMode: false }, loading: false, error: null });
    readCapabilities = async () => ({ ...capabilities, hasFastMode: true });
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(caps.result.current.capabilities?.hasFastMode).toBe(true);
  });

  const ROUTE = modelCatalogKey('source', 'supplier')!;
  const ROUTES = [ROUTE];
  const names = (key: string) => getCachedDeviceProviders(key)?.providers.map((provider) => provider.name) ?? null;
  const mountRoute = async () => {
    const hook = renderHook(() => ({
      locations: useControlledModelLocations('supplier', 'self'),
      catalog: useDevicesProviders(ROUTES, { retainDisplaySnapshot: true }).get(ROUTE),
      capabilities: useAgentCapabilities('codex', ROUTE),
    }));
    await settle();
    await settle();
    return hook;
  };
  const leaveRoute = async (hook: { unmount: () => void }) => {
    hook.unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
  };

  it.each(cases)('rereads a detached controlled catalog on return after %s', async (kind) => {
    await mount();
    await leaveRoute(await mountRoute());
    const readsBefore = routedReads;
    const capabilityReadsBefore = routedCapabilityReads;
    const restore = await reconnect[kind]();
    routedCatalog = { Routed: ['new'] };
    readRoutedCapabilities = async () => ({ ...capabilities, hasFastMode: true });
    await restore();
    expect(names(ROUTE)).toBeNull();
    expect(getCachedCapabilities('codex', ROUTE)).toBeNull();
    expect(routedReads).toBe(readsBefore);

    const back = await mountRoute();
    expect(back.result.current.catalog?.providers[0]?.models.codex?.map((model) => model.id)).toEqual(['new']);
    expect(back.result.current.capabilities.capabilities?.hasFastMode).toBe(true);
    expect(routedReads).toBe(readsBefore + 1);
    expect(routedCapabilityReads).toBe(capabilityReadsBefore + 1);
  });

  it.each(cases)('drops a detached controlled catalog refused on return after %s', async (kind) => {
    await mount();
    await leaveRoute(await mountRoute());
    const restore = await reconnect[kind]();
    readRoutedCatalog = async () => { throw new Error('[REMOTE_AGENT_SHARE_UNAVAILABLE] revoked'); };
    readRoutedCapabilities = readRoutedCatalog;
    await restore();
    const back = await mountRoute();
    expect(names(ROUTE)).toBeNull();
    expect(back.result.current.catalog?.providers).toEqual([]);
    expect(back.result.current.capabilities.capabilities).toBeNull();
  });

  it.each(cases)('serves a detached controlled catalog from a new read to a plain prefetch after %s', async (kind) => {
    await mount();
    await leaveRoute(await mountRoute());
    const restore = await reconnect[kind]();
    routedCatalog = { Renamed: ['new'] };
    await restore();
    const readsBefore = routedReads;
    await act(async () => {
      await Promise.all([prefetchDeviceProviders(ROUTE), prefetchDeviceProviders(ROUTE)]);
    });
    expect(names(ROUTE)).toEqual(['Renamed']);
    expect(routedReads).toBe(readsBefore + 1);
  });

  it.each(cases)('keeps a mounted controlled catalog usable while it is reread after %s', async (kind) => {
    await mount();
    const hook = renderHook(() => useDevicesProviders(ROUTES, { retainDisplaySnapshot: true }).get(ROUTE));
    await settle();
    await settle();
    const readsBefore = routedReads;
    const restore = await reconnect[kind]();
    const slow = Promise.withResolvers<unknown>();
    readRoutedCatalog = () => slow.promise;
    await restore();
    expect(names(ROUTE)).toEqual(['Routed']);
    expect(routedReads).toBe(readsBefore + 1);
    slow.resolve(reply({ Renamed: ['new'] }));
    await settle();
    expect(hook.result.current?.providers.map((provider) => provider.name)).toEqual(['Renamed']);
  });

  it.each(cases)('rechecks on return when the read after %s failed before leaving', async (kind) => {
    await mount();
    const view = await mountRoute();
    const restore = await reconnect[kind]();
    readRoutedCatalog = failRead;
    readRoutedCapabilities = failRead;
    await restore();
    await leaveRoute(view);
    routedCatalog = { Renamed: ['new'] };
    readRoutedCatalog = async () => reply(routedCatalog);
    readRoutedCapabilities = async () => ({ ...capabilities, hasFastMode: true });
    const back = await mountRoute();
    expect(back.result.current.catalog?.providers.map((provider) => provider.name)).toEqual(['Renamed']);
    expect(back.result.current.capabilities.capabilities?.hasFastMode).toBe(true);
  });

  it.each(cases)('rechecks a direct catalog on return when the read after %s failed before leaving', async (kind) => {
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    await settle();
    const open = async () => {
      const hook = renderHook(() => ({
        catalog: useDevicesProviders(DEVICE_IDS, { retainDisplaySnapshot: true }).get('supplier'),
        capabilities: useAgentCapabilities('codex', 'supplier'),
      }));
      await settle();
      await settle();
      return hook;
    };
    const view = await open();
    const restore = await reconnect[kind]();
    readCatalog = failRead;
    readCapabilities = failRead;
    await restore();
    view.unmount();
    expect(usable()).toEqual(['Main', 'Extra']);
    catalog = { Main: ['new'] };
    readCatalog = async () => reply(catalog);
    readCapabilities = async () => ({ ...capabilities, hasFastMode: true });
    const readsBefore = catalogReads;
    const back = await open();
    expect(back.result.current.catalog?.providers.map((provider) => provider.name)).toEqual(['Main']);
    expect(back.result.current.capabilities.capabilities?.hasFastMode).toBe(true);
    expect(catalogReads).toBe(readsBefore + 1);

    back.unmount();
    readCatalog = async () => { throw new Error('[REMOTE_AGENT_SHARE_UNAVAILABLE] revoked'); };
    await open();
    expect(catalogReads).toBe(readsBefore + 1);
    expect(usable()).toEqual(['Main']);
  });

  const remembered = (value: object) => ({ ...value, providerContinuity: { stale: true, remainingMs: 30 * 60_000 } });
  const focus = () => act(async () => {
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(0);
  });
  const routedReadsDuring = async (run: () => Promise<unknown>) => {
    const before = [routedReads, routedCapabilityReads];
    await run();
    await settle();
    return [routedReads - before[0]!, routedCapabilityReads - before[1]!];
  };
  const fastMode = () => getCachedCapabilities('codex', ROUTE)?.hasFastMode ?? null;
  const prefetchRoute = () => act(async () => {
    await Promise.all([
      prefetchDeviceProviders(ROUTE), prefetchDeviceProviders(ROUTE),
      prefetchDeviceCapabilities(ROUTE, ['codex']), prefetchDeviceCapabilities(ROUTE, ['codex']),
    ]);
  });
  const returnToRemembered = async (kind: keyof typeof reconnect) => {
    await mount();
    await leaveRoute(await mountRoute());
    const restore = await reconnect[kind]();
    await restore();
    readRoutedCatalog = async () => remembered(reply(routedCatalog));
    readRoutedCapabilities = async () => remembered(capabilities);
    let view!: Awaited<ReturnType<typeof mountRoute>>;
    expect(await routedReadsDuring(async () => { view = await mountRoute(); })).toEqual([1, 1]);
    expect(names(ROUTE)).toEqual(['Routed']);
    expect(fastMode()).toBe(false);
    return view;
  };

  it.each(cases)('rechecks a controlled catalog first returned from memory after %s without polling', async (kind) => {
    const view = await returnToRemembered(kind);
    expect(await routedReadsDuring(() => act(async () => { await vi.advanceTimersByTimeAsync(10 * 60_000); }))).toEqual([0, 0]);
    expect(await routedReadsDuring(focus)).toEqual([1, 1]);
    expect(await routedReadsDuring(prefetchRoute)).toEqual([1, 1]);
    expect(await routedReadsDuring(async () => {
      view.unmount();
      await mountRoute();
    })).toEqual([1, 1]);
    expect(names(ROUTE)).toEqual(['Routed']);

    routedCatalog = { Renamed: ['new'] };
    readRoutedCatalog = async () => reply(routedCatalog);
    readRoutedCapabilities = async () => ({ ...capabilities, hasFastMode: true });
    expect(await routedReadsDuring(focus)).toEqual([1, 1]);
    expect(names(ROUTE)).toEqual(['Renamed']);
    expect(fastMode()).toBe(true);
    expect(await routedReadsDuring(async () => { await focus(); await prefetchRoute(); })).toEqual([0, 0]);
  });

  it.each(cases)('clears a remembered controlled catalog when the recheck is refused after %s', async (kind) => {
    const view = await returnToRemembered(kind);
    readRoutedCatalog = async () => { throw new Error('[REMOTE_AGENT_SHARE_UNAVAILABLE] revoked'); };
    readRoutedCapabilities = readRoutedCatalog;
    expect(await routedReadsDuring(focus)).toEqual([1, 1]);
    expect(names(ROUTE)).toBeNull();
    expect(fastMode()).toBeNull();
    expect(view.result.current.catalog?.providers).toEqual([]);
    expect(view.result.current.capabilities.capabilities).toBeNull();
    expect(await routedReadsDuring(focus)).toEqual([0, 0]);
  });

  const boundaries = {
    'access is revoked': () => emit('onAccessRevoked', { deviceId: 'supplier' }),
    'the account changes': () => act(async () => {
      invalidateRemoteCatalogSnapshots();
      setDataOwnerGeneration('other-owner', 2);
      await vi.advanceTimersByTimeAsync(0);
    }),
  };
  it.each(cases.flatMap((kind) => (Object.keys(boundaries) as Array<keyof typeof boundaries>)
    .map((boundary) => [boundary, kind] as const)),
  )('does not restore a controlled catalog from a late recheck when %s after %s', async (boundary, kind) => {
    await returnToRemembered(kind);
    const lateCatalog = Promise.withResolvers<unknown>();
    const lateCapabilities = Promise.withResolvers<unknown>();
    readRoutedCatalog = () => lateCatalog.promise;
    readRoutedCapabilities = () => lateCapabilities.promise;
    expect(await routedReadsDuring(focus)).toEqual([1, 1]);
    readRoutedCatalog = failRead;
    readRoutedCapabilities = failRead;
    await boundaries[boundary]();
    expect(names(ROUTE)).toBeNull();
    expect(fastMode()).toBeNull();
    lateCatalog.resolve(reply({ Late: ['late'] }));
    lateCapabilities.resolve({ ...capabilities, hasFastMode: true });
    await settle();
    await settle();
    expect(names(ROUTE)).toBeNull();
    expect(fastMode()).toBeNull();
  });

  it('checks the supplier again when its link reopens inside the fresh window while the relay stays online', async () => {
    invalidateProviderMetadataContinuity();
    const physical: Record<string, number> = { supplier: 0, bystander: 0 };
    const throughMain = async (device: string) => {
      const result = await invokeProviderMetadataContinuity(device, 'maker:provider:list', [], async () => {
        physical[device]! += 1;
        return { ok: true, result: reply(catalog) };
      });
      if (!result.ok) throw new Error(result.error.message);
      return result.result;
    };
    readCatalog = () => throughMain('supplier');
    const shown = await mount();
    await throughMain('bystander');
    expect(physical).toEqual({ supplier: 1, bystander: 1 });
    catalog = { Renamed: ['new'] };
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expireProviderMetadataFreshness('supplier');
    await emit('onPeerLinkReopened', { deviceId: 'supplier' });
    await throughMain('bystander');
    const afterAccept = { ...physical };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
      await prefetchDeviceProviders('supplier', { revalidate: true });
    });
    expect(shown()).toEqual({ Renamed: ['new'] });
    expect(physical.supplier).toBe(2);
    expect(afterAccept).toEqual({ supplier: 2, bystander: 1 });
  });
});
