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
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { useDeviceLinkRemoteProjects } from '@/features/device-link/useDeviceLinkRemoteProjects';
import { getCachedCapabilities, useAgentCapabilities } from '@/hooks/useAgentCapabilities';
import { getCachedDeviceProviders } from '@/hooks/useDeviceProviders';
import { useDevicesProviders } from '@/hooks/useDevicesProviders';
import { invalidateRemoteCatalogSnapshots } from '@/lib/remoteCatalogSnapshot';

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
    readCapabilities = async () => capabilities;
    catalogReads = 0;
    listeners = {};
    const events = Object.fromEntries([
      'onResponsivenessChanged', 'onPresenceChanged', 'onRemotePush', 'onStatusChanged', 'onAccessRevoked',
      'onControlTargetChanged', 'onPeerLinkReset', 'onPeerLinkReopened', 'onDeviceDirectoryInvalidated',
    ].map((name) => [name, (listener: (event: unknown) => void) => {
      (listeners[name] ??= new Set()).add(listener);
      return () => { listeners[name]?.delete(listener); };
    }]));
    const invoke = vi.fn(async (_device: string, channel: string) => {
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
});
