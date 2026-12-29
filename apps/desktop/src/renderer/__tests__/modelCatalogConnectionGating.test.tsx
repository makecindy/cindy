// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { createInstance } from 'i18next';
import { createElement, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PROVIDER_SHARE_GROUP_STATUS_REQUEST } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { SharedProviderGroupStatus } from '@/features/provider-share/SharedProviderGroupStatus';
import {
  evictAllRemoteCapabilities,
  evictDeviceCapabilities,
  getCachedCapabilities,
  prefetchDeviceCapabilities,
  subscribeDeviceCapabilities,
  useAgentCapabilities,
} from '@/hooks/useAgentCapabilities';
import {
  __resetAvailableAgentsCacheForTest,
  useAvailableAgents,
} from '@/hooks/useAvailableAgents';
import {
  resetControlledModelLocationsForTests,
  useControlledModelLocations,
} from '@/hooks/useControlledModelLocations';
import * as providers from '@/hooks/useDeviceProviders';
import {
  resetPluginEnginesStoreForTests,
  useDevicesPluginEngines,
  useRemotePluginEngines,
} from '@/hooks/usePluginEngines';
import { invalidateModelCatalogTransportProbe, MODEL_CATALOG_TARGET_ACCESS_REVOKED } from '@/lib/invokeModelCatalog';
import { refreshRemoteCatalogSnapshot } from '@/lib/remoteCatalogSnapshot';
import { requestRemoteDeviceProviderModelsAutoRefresh } from '@/lib/remoteProviderModelAutoRefresh';
import zhCN from '@/i18n/locales/zh-CN/common.json';
import {
  CONTROLLED_MODEL_CATALOG_CHANNEL,
  CONTROLLED_MODEL_CATALOG_CHANGED,
  modelCatalogKey,
} from '../../shared/controlledModelCatalog';
import { PLUGIN_ENGINES_INVOKE, type PluginEngineView } from '../../shared/pluginEngines';

vi.mock('@cindy/model-providers', () => ({ defaultEffortForCapabilities: () => null }));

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

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type StatusPayload = {
  status: 'stopped' | 'connecting' | 'online';
  directDataDeviceIds?: string[];
  dataPathChangedDeviceId?: string;
};
type PresencePayload = {
  deviceId: string;
  online: boolean;
  remoteControlEnabled: boolean;
};
type ControlTargetPayload = {
  deviceId: string;
  enabled: boolean;
  disabledControlDeviceIds: string[];
};
type PeerResetPayload = {
  deviceId: string;
  offline?: boolean;
};
type LinkStatePayload = {
  linkStatus: 'stopped' | 'connecting' | 'online';
  directDataDeviceIds?: string[];
  disabledControlDeviceIds?: string[];
  revokedByRemoteDeviceIds?: string[];
};

function createDeviceLinkHarness(options?: {
  initialState?: LinkStatePayload;
  omitGetState?: boolean;
  invoke?: (deviceId: string, channel: string, args: unknown[]) => Promise<unknown>;
}) {
  let state: LinkStatePayload = options?.initialState ?? {
    linkStatus: 'online',
    directDataDeviceIds: [],
    disabledControlDeviceIds: [],
    revokedByRemoteDeviceIds: [],
  };
  const statusListeners = new Set<(payload: StatusPayload) => void>();
  const presenceListeners = new Set<(payload: PresencePayload) => void>();
  const controlListeners = new Set<(payload: ControlTargetPayload) => void>();
  const peerResetListeners = new Set<(payload: PeerResetPayload) => void>();
  const peerReopenedListeners = new Set<(payload: { deviceId: string }) => void>();
  const accessRevokedListeners = new Set<(payload: { deviceId: string }) => void>();
  const remotePushListeners = new Set<(payload: { deviceId: string; channel: string; payload?: unknown }) => void>();

  const invoke = vi.fn(
    options?.invoke
      ?? (async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL) {
          const request = args[0] as { op?: string; channel?: string } | undefined;
          if (request?.op === 'locations') {
            return { status: 'complete', locations: [{ agentDeviceId: 'share:a', name: 'Share A' }] };
          }
          if (request?.op === 'read') {
            if (request.channel === 'maker:list-available-agents') return ['claude-code', 'codex'];
            if (request.channel === PLUGIN_ENGINES_INVOKE.LIST) return [samplePluginEngine];
            if (request.channel === 'maker:provider:list') return { providers: [sampleProvider('shared-a')] };
            return sampleCapabilities;
          }
        }
        if (channel === 'maker:list-available-agents') return ['claude-code'];
        if (channel === PLUGIN_ENGINES_INVOKE.LIST) return [samplePluginEngine];
        if (channel === 'maker:provider:list') return { providers: [sampleProvider('direct-a')] };
        return sampleCapabilities;
      }),
  );

  const getState = vi.fn<() => Promise<LinkStatePayload>>(async () => ({
    ...state,
    directDataDeviceIds: [...(state.directDataDeviceIds ?? [])],
    disabledControlDeviceIds: [...(state.disabledControlDeviceIds ?? [])],
    ...(state.revokedByRemoteDeviceIds !== undefined
      ? { revokedByRemoteDeviceIds: [...state.revokedByRemoteDeviceIds] }
      : {}),
  }));

  const deviceLink = {
    invoke,
    ...(options?.omitGetState ? {} : { getState }),
    onStatusChanged: (cb: (payload: StatusPayload) => void) => {
      statusListeners.add(cb);
      return () => { statusListeners.delete(cb); };
    },
    onPresenceChanged: (cb: (payload: PresencePayload) => void) => {
      presenceListeners.add(cb);
      return () => { presenceListeners.delete(cb); };
    },
    onControlTargetChanged: (cb: (payload: ControlTargetPayload) => void) => {
      controlListeners.add(cb);
      return () => { controlListeners.delete(cb); };
    },
    onPeerLinkReset: (cb: (payload: PeerResetPayload) => void) => {
      peerResetListeners.add(cb);
      return () => { peerResetListeners.delete(cb); };
    },
    onPeerLinkReopened: (cb: (payload: { deviceId: string }) => void) => {
      peerReopenedListeners.add(cb);
      return () => { peerReopenedListeners.delete(cb); };
    },
    onAccessRevoked: (cb: (payload: { deviceId: string }) => void) => {
      accessRevokedListeners.add(cb);
      return () => { accessRevokedListeners.delete(cb); };
    },
    onRemotePush: (cb: (payload: { deviceId: string; channel: string; payload?: unknown }) => void) => {
      remotePushListeners.add(cb);
      return () => { remotePushListeners.delete(cb); };
    },
  };

  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { deviceLink },
  });

  return {
    deviceLink,
    invoke,
    getState,
    setState: (next: LinkStatePayload) => { state = next; },
    emitStatus: (payload: StatusPayload) => {
      state = {
        ...state,
        linkStatus: payload.status,
        directDataDeviceIds: payload.directDataDeviceIds ?? [],
      };
      for (const listener of [...statusListeners]) listener(payload);
    },
    emitPresence: (payload: PresencePayload) => {
      for (const listener of [...presenceListeners]) listener(payload);
    },
    emitControlTarget: (payload: ControlTargetPayload) => {
      state = {
        ...state,
        disabledControlDeviceIds: payload.disabledControlDeviceIds,
      };
      for (const listener of [...controlListeners]) listener(payload);
    },
    emitPeerReset: (payload: PeerResetPayload) => {
      for (const listener of [...peerResetListeners]) listener(payload);
    },
    emitPeerReopened: (deviceId: string) => {
      for (const listener of [...peerReopenedListeners]) listener({ deviceId });
    },
    emitAccessRevoked: (deviceId: string) => {
      const nextRevoked = new Set(state.revokedByRemoteDeviceIds ?? []);
      nextRevoked.add(deviceId);
      state = { ...state, revokedByRemoteDeviceIds: [...nextRevoked] };
      for (const listener of [...accessRevokedListeners]) listener({ deviceId });
    },
    emitRemotePush: (payload: { deviceId: string; channel: string; payload?: unknown }) => {
      for (const listener of [...remotePushListeners]) listener(payload);
    },
    catalogReads: () =>
      invoke.mock.calls.filter(([, channel]) => channel === CONTROLLED_MODEL_CATALOG_CHANNEL),
  };
}

const sampleProvider = (id: string): ProviderView => ({
  id,
  name: id,
  source: 'builtin',
  agents: ['claude-code'],
  auth: { method: 'none' },
  routing: { 'claude-code': { upstream: 'https://example.invalid', authStrategy: 'none' } },
  models: { 'claude-code': [] },
  connected: true,
});

const sampleCapabilities = {
  availableModels: [{ id: 'model-1', displayName: 'Model 1', contextWindow: 128000, efforts: [], defaultEffort: null }],
  hasFastMode: false,
  effortLevels: [],
  permissionModes: [],
};

const samplePluginEngine: PluginEngineView = {
  key: 'test-plugin:engine',
  providerId: 'acp-plugin:test-plugin:engine',
  ghostId: 'test-plugin',
  harnessId: 'engine',
  name: 'Test Engine',
  availability: { state: 'available' },
  models: [],
  permissionModes: [],
  defaultPermissionMode: 'default',
  remoteUse: { supported: true, enabled: true },
};

const i18n = createInstance();

beforeEach(async () => {
  providers.evictAllDeviceProviders();
  evictAllRemoteCapabilities();
  resetControlledModelLocationsForTests();
  resetPluginEnginesStoreForTests();
  __resetAvailableAgentsCacheForTest();
  remoteProjectsStore.clear();
  revokedDevicesStore.clearAll();
  setDataOwnerGeneration('owner-1', 1);
  if (!i18n.isInitialized) {
    await i18n.init({
      lng: 'zh-CN',
      fallbackLng: false,
      defaultNS: 'common',
      resources: { 'zh-CN': { common: zhCN } },
      interpolation: { escapeValue: false },
    });
  }
});

afterEach(async () => {
  cleanup();
  for (const entry of [...mountedRoots]) await unmountElement(entry);
  providers.evictAllDeviceProviders();
  evictAllRemoteCapabilities();
  resetControlledModelLocationsForTests();
  resetPluginEnginesStoreForTests();
  __resetAvailableAgentsCacheForTest();
  remoteProjectsStore.clear();
  revokedDevicesStore.clearAll();
  vi.useRealTimers();
});

describe('mounted catalog recovery without a locations watcher', () => {
  const pendingAuthorization = '[REMOTE_AGENT_UNAVAILABLE] [SHARED_TASK_RECOVERY_authorization] [SHARED_TASK_STAGE_owner] Shared task recovery failed';

  it('retains only display metadata on an authorization gap and recovers the visible share in place', async () => {
    vi.useFakeTimers();
    const h = createDeviceLinkHarness();
    const key = 'share:a';
    const hook = await renderHookFixture(() => ({
      providers: providers.useDeviceProviders(key),
      caps: useAgentCapabilities('claude-code', key),
    }));
    expect(hook.result.current.providers.providers[0]?.id).toBe('direct-a');
    h.invoke.mockRejectedValueOnce(new Error(pendingAuthorization)).mockRejectedValueOnce(new Error(pendingAuthorization));
    await act(async () => {
      providers.evictDeviceProviders(key, { retainDisplaySnapshot: true });
      evictDeviceCapabilities(key, { retainDisplaySnapshot: true });
      await Promise.all([providers.prefetchDeviceProviders(key), prefetchDeviceCapabilities(key, ['claude-code'])]);
    });
    expect(providers.getCachedDeviceProviders(key)).toBeNull();
    expect(hook.result.current.providers.error).toBe(pendingAuthorization);
    expect(hook.result.current.providers.providers[0]?.id).toBe('direct-a');
    expect(hook.result.current.caps.capabilities?.availableModels[0]?.id).toBe('model-1');
    h.invoke.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(h.invoke).toHaveBeenCalledTimes(2);
    expect(hook.result.current.providers.error).toBeNull();
    expect(hook.result.current.caps.error).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(h.invoke).toHaveBeenCalledTimes(2);
  });

  it('only retries failed routed reads for the reopened host and coalesces simultaneous network events', async () => {
    const key = modelCatalogKey('share:a', 'host')!;
    const h = createDeviceLinkHarness();
    h.invoke.mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT] timed out'))
      .mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT] timed out'));
    const hook = await renderHookFixture(() => ({
      providers: providers.useDeviceProviders(key),
      caps: useAgentCapabilities('claude-code', key),
    }));
    expect(hook.result.current.providers.error).toContain('TIMEOUT');
    expect(hook.result.current.caps.error).toContain('TIMEOUT');
    h.invoke.mockClear();
    await act(async () => { h.emitPeerReopened('other'); });
    expect(h.invoke).not.toHaveBeenCalled();
    await act(async () => {
      h.emitPeerReopened('host');
      h.emitStatus({ status: 'online' });
      window.dispatchEvent(new Event('online'));
    });
    expect(h.catalogReads()).toHaveLength(2);
    expect(hook.result.current.providers.providers[0]?.id).toBe('shared-a');
    expect(hook.result.current.caps.error).toBeNull();
  });

  it('bounds silent authorization retries and lets a fresh online signal recover after the budget', async () => {
    vi.useFakeTimers();
    const h = createDeviceLinkHarness();
    h.invoke.mockRejectedValue(new Error(pendingAuthorization));
    const first = await renderHookFixture(() => providers.useDeviceProviders('share:a'));
    await act(async () => { await vi.advanceTimersByTimeAsync(600_000); });
    expect(h.invoke).toHaveBeenCalledTimes(6);
    h.invoke.mockResolvedValue({ providers: [sampleProvider('back')] });
    await act(async () => { h.emitStatus({ status: 'online' }); });
    expect(first.result.current.providers[0]?.id).toBe('back');
    expect(h.invoke).toHaveBeenCalledTimes(7);
  });

  it.each(['unmount', 'owner', 'retire', 'revoked'] as const)('cancels delayed authorization recovery on %s', async (reason) => {
    vi.useFakeTimers();
    const h = createDeviceLinkHarness();
    h.invoke.mockRejectedValue(new Error(pendingAuthorization));
    const key = 'share:a';
    const hook = await renderHookFixture(() => providers.useDeviceProviders(key));
    expect(hook.result.current.error).toBe(pendingAuthorization);
    if (reason === 'unmount') await hook.unmount();
    if (reason === 'owner') setDataOwnerGeneration('owner-2', 2);
    if (reason === 'retire') act(() => { providers.evictDeviceProviders(key); });
    if (reason === 'revoked') {
      h.invoke.mockRejectedValue(new Error('[DEVICE_LINK_ACCESS_REVOKED] revoked after DEVICE_LINK_TIMEOUT'));
      await act(async () => { window.dispatchEvent(new Event('online')); });
      expect(hook.result.current.error).toContain('REVOKED');
    }
    h.invoke.mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600_000);
      window.dispatchEvent(new Event('online'));
    });
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it('recovers a direct share on network return and stops on a confirmed refusal', async () => {
    const h = createDeviceLinkHarness();
    h.invoke.mockRejectedValueOnce(new Error('[DEVICE_LINK_NOT_CONNECTED] sharing unavailable'));
    const hook = await renderHookFixture(() => providers.useDeviceProviders('share:a'));
    h.invoke.mockRejectedValueOnce(new Error('[REMOTE_AGENT_SHARE_REMOVED] removed'));
    await act(async () => { window.dispatchEvent(new Event('online')); });
    expect(hook.result.current.error).toContain('SHARE_REMOVED');
    await act(async () => {
      h.emitStatus({ status: 'online' });
      window.dispatchEvent(new Event('focus'));
    });
    expect(h.invoke).toHaveBeenCalledTimes(2);
  });

  it('surfaces an authorization gap instead of keeping cached routed catalog usable during keepCached revalidation', async () => {
    vi.useFakeTimers();
    const key = modelCatalogKey('share:a', 'host')!;
    const h = createDeviceLinkHarness();
    const hook = await renderHookFixture(() => ({
      providers: providers.useDeviceProviders(key),
      caps: useAgentCapabilities('claude-code', key),
    }));
    expect(hook.result.current.providers.providers[0]?.id).toBe('shared-a');
    expect(hook.result.current.caps.capabilities?.availableModels[0]?.id).toBe('model-1');
    const baseInvoke = h.invoke.getMockImplementation()!;
    let failRouted = true;
    h.invoke.mockImplementation(async (deviceId, channel, args) => {
      if (failRouted && channel === CONTROLLED_MODEL_CATALOG_CHANNEL) {
        const op = (args[0] as { channel?: string } | undefined)?.channel;
        if (op === 'maker:provider:list' || op === 'maker:get-capabilities') {
          throw new Error(pendingAuthorization);
        }
      }
      return baseInvoke(deviceId, channel, args);
    });
    h.invoke.mockClear();
    await act(async () => {
      await refreshRemoteCatalogSnapshot('host', undefined, { keepCached: true });
    });
    expect(providers.getCachedDeviceProviders(key)).toBeNull();
    expect(getCachedCapabilities('claude-code', key)).toBeNull();
    expect(hook.result.current.providers.error).toBe(pendingAuthorization);
    expect(hook.result.current.caps.error).toBe(pendingAuthorization);
    expect(hook.result.current.providers.providers[0]?.id).toBe('shared-a');
    expect(hook.result.current.caps.capabilities?.availableModels[0]?.id).toBe('model-1');
    failRouted = false;
    h.invoke.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(h.catalogReads()).toHaveLength(2);
    expect(hook.result.current.providers.error).toBeNull();
    expect(hook.result.current.caps.error).toBeNull();
    expect(providers.getCachedDeviceProviders(key)?.providers[0]?.id).toBe('shared-a');
    expect(getCachedCapabilities('claude-code', key)?.availableModels[0]?.id).toBe('model-1');
  });

  it('surfaces an authorization gap and schedules retry when a cached direct share revalidate fails', async () => {
    vi.useFakeTimers();
    const h = createDeviceLinkHarness();
    const key = 'share:a';
    const hook = await renderHookFixture(() => providers.useDeviceProviders(key));
    expect(hook.result.current.providers[0]?.id).toBe('direct-a');
    h.invoke.mockClear();
    h.invoke.mockRejectedValueOnce(new Error(pendingAuthorization));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16_000);
      await providers.prefetchDeviceProviders(key, { revalidate: true });
    });
    expect(providers.getCachedDeviceProviders(key)).toBeNull();
    expect(hook.result.current.error).toBe(pendingAuthorization);
    expect(hook.result.current.providers[0]?.id).toBe('direct-a');
    h.invoke.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(h.invoke).toHaveBeenCalledTimes(1);
    expect(hook.result.current.error).toBeNull();
    expect(providers.getCachedDeviceProviders(key)?.providers[0]?.id).toBe('direct-a');
  });
});

describe('controlled model locations connection gating and recovery', () => {
  it.each(['stopped', 'connecting'] as const)(
    'gates initial locations read while device-link is %s and recovers with one call on online',
    async (initialStatus) => {
      const h = createDeviceLinkHarness({
        initialState: { linkStatus: initialStatus, directDataDeviceIds: [], disabledControlDeviceIds: [] },
      });
      const hook = await renderHookFixture(() => useControlledModelLocations('host', 'self'));
      await flushMicrotasks();

      expect(h.catalogReads()).toHaveLength(0);
      expect(hook.result.current).toEqual([]);

      await act(async () => {
        h.emitStatus({ status: 'online', directDataDeviceIds: [] });
      });
      await flushMicrotasks();

      expect(h.catalogReads()).toHaveLength(1);
      expect(hook.result.current?.map((loc) => loc.agentDeviceId)).toEqual(['share:a']);
    },
  );

  it('allows locations read during connecting when target retains a direct data path and gates disabled targets', async () => {
    const h = createDeviceLinkHarness({
      initialState: {
        linkStatus: 'connecting',
        directDataDeviceIds: ['host-direct'],
        disabledControlDeviceIds: ['host-disabled'],
      },
    });
    const directHook = await renderHookFixture(() => useControlledModelLocations('host-direct', 'self'));
    const disabledHook = await renderHookFixture(() => useControlledModelLocations('host-disabled', 'self'));
    await flushMicrotasks();

    expect(directHook.result.current?.map((loc) => loc.agentDeviceId)).toEqual(['share:a']);
    expect(disabledHook.result.current).toEqual([]);
    expect(h.catalogReads().map(([deviceId]) => deviceId)).toEqual(['host-direct']);

    await act(async () => {
      h.emitControlTarget({ deviceId: 'host-disabled', enabled: true, disabledControlDeviceIds: [] });
      h.emitStatus({ status: 'online', directDataDeviceIds: ['host-direct'] });
    });
    await flushMicrotasks();

    expect(disabledHook.result.current?.map((loc) => loc.agentDeviceId)).toEqual(['share:a']);
    expect(h.catalogReads().filter(([deviceId]) => deviceId === 'host-disabled')).toHaveLength(1);
  });

  it('does not retry DEVICE_LINK_NOT_CONNECTED 3x when getState is absent and still recovers on online', async () => {
    vi.useFakeTimers();
    let online = false;
    const h = createDeviceLinkHarness({
      omitGetState: true,
      invoke: async (_deviceId, channel, args) => {
        if (channel !== CONTROLLED_MODEL_CATALOG_CHANNEL || (args[0] as { op?: string })?.op !== 'locations') {
          throw new Error('unexpected');
        }
        if (!online) {
          throw new Error("Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_NOT_CONNECTED] not connected to relay");
        }
        return { status: 'complete', locations: [{ agentDeviceId: 'share:a', name: 'Share A' }] };
      },
    });

    const hook = await renderHookFixture(() => useControlledModelLocations('host', 'self'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    await flushMicrotasks();

    expect(h.catalogReads()).toHaveLength(1);
    expect(hook.result.current).toEqual([]);

    online = true;
    await act(async () => {
      h.emitStatus({ status: 'online', directDataDeviceIds: [] });
    });
    await flushMicrotasks();

    expect(h.catalogReads()).toHaveLength(2);
    expect(hook.result.current?.map((loc) => loc.agentDeviceId)).toEqual(['share:a']);
  });

  it('prevents stale deferred getState responses from overwriting newer status pushes in both directions', async () => {
    const connectingFirst = deferred<LinkStatePayload>();
    const h1 = createDeviceLinkHarness();
    h1.getState.mockReturnValueOnce(connectingFirst.promise);

    const hook1 = await renderHookFixture(() => useControlledModelLocations('host-1', 'self'));
    await flushMicrotasks();
    expect(h1.catalogReads()).toHaveLength(0);

    await act(async () => {
      h1.emitStatus({ status: 'online', directDataDeviceIds: [] });
    });
    await flushMicrotasks();
    expect(h1.catalogReads()).toHaveLength(1);
    expect(hook1.result.current?.map((loc) => loc.agentDeviceId)).toEqual(['share:a']);

    await act(async () => {
      connectingFirst.resolve({ linkStatus: 'connecting', directDataDeviceIds: [], disabledControlDeviceIds: [] });
    });
    await flushMicrotasks();
    expect(hook1.result.current?.map((loc) => loc.agentDeviceId)).toEqual(['share:a']);
    await hook1.unmount();

    const onlineFirst = deferred<LinkStatePayload>();
    const h2 = createDeviceLinkHarness();
    h2.getState.mockReturnValueOnce(onlineFirst.promise);

    const hook2 = await renderHookFixture(() => useControlledModelLocations('host-2', 'self'));
    await flushMicrotasks();
    await act(async () => {
      h2.emitStatus({ status: 'stopped', directDataDeviceIds: [] });
    });
    await act(async () => {
      onlineFirst.resolve({ linkStatus: 'online', directDataDeviceIds: [], disabledControlDeviceIds: [] });
    });
    await flushMicrotasks();

    expect(h2.catalogReads()).toHaveLength(0);
    expect(hook2.result.current).toEqual([]);
  });

  it('preserves retained locations on connecting remount and does not fire routed agent reads on disconnect or offline peer reset', async () => {
    const h = createDeviceLinkHarness({
      initialState: { linkStatus: 'online', directDataDeviceIds: [], disabledControlDeviceIds: [] },
    });
    const routedKey = modelCatalogKey('share:a', 'host')!;

    const first = await renderHookFixture(() => ({
      locations: useControlledModelLocations('host', 'self'),
      agents: useAvailableAgents(routedKey),
    }));
    await flushMicrotasks();
    expect(first.result.current.locations?.map((loc) => loc.agentDeviceId)).toEqual(['share:a']);
    expect(first.result.current.agents.loaded).toBe(true);
    const readsAfterInitial = h.catalogReads().length;

    await act(async () => {
      h.emitStatus({ status: 'connecting', directDataDeviceIds: [] });
    });
    await flushMicrotasks();
    expect(h.catalogReads().length).toBe(readsAfterInitial);

    await act(async () => {
      h.emitStatus({ status: 'online', directDataDeviceIds: [] });
    });
    await flushMicrotasks();
    expect(first.result.current.locations?.map((loc) => loc.agentDeviceId)).toEqual(['share:a']);
    expect(first.result.current.agents.loaded).toBe(true);
    const readsBeforeOfflineReset = h.catalogReads().length;

    await act(async () => {
      h.emitPeerReset({ deviceId: 'host', offline: true });
    });
    await flushMicrotasks();
    expect(h.catalogReads().length).toBe(readsBeforeOfflineReset);

    await act(async () => {
      h.emitPeerReopened('host');
    });
    await flushMicrotasks();
    expect(first.result.current.locations?.map((loc) => loc.agentDeviceId)).toEqual(['share:a']);

    await first.unmount();

    h.setState({ linkStatus: 'connecting', directDataDeviceIds: [], disabledControlDeviceIds: [] });
    const readsBeforeConnectingRemount = h.catalogReads().length;
    const remounted = await renderHookFixture(() => useControlledModelLocations('host', 'self'));
    await flushMicrotasks();
    expect(remounted.result.current?.map((loc) => loc.agentDeviceId)).toEqual(['share:a']);
    expect(h.catalogReads().length).toBe(readsBeforeConnectingRemount);
  });

  it('gates locations when remoteProjectsStore marks host disconnected and recovers once reconnected', async () => {
    const h = createDeviceLinkHarness({
      initialState: { linkStatus: 'online', directDataDeviceIds: [], disabledControlDeviceIds: [] },
    });
    remoteProjectsStore.setDeviceSessions('host', 'Host', []);
    remoteProjectsStore.markDeviceDisconnected('host');

    const hook = await renderHookFixture(() => useControlledModelLocations('host', 'self'));
    await flushMicrotasks();
    expect(h.catalogReads()).toHaveLength(0);

    await act(async () => {
      remoteProjectsStore.setDeviceSessions('host', 'Host', []);
    });
    await flushMicrotasks();
    expect(h.catalogReads()).toHaveLength(1);
    expect(hook.result.current?.map((loc) => loc.agentDeviceId)).toEqual(['share:a']);
  });
});

describe('sibling model-catalog callers connection gating and recovery', () => {
  it('gates useAvailableAgents while connecting and isolates transport state across owner generation switches', async () => {
    const h = createDeviceLinkHarness({
      initialState: { linkStatus: 'connecting', directDataDeviceIds: [], disabledControlDeviceIds: [] },
    });
    const routedKey = modelCatalogKey('share:a', 'host')!;
    const agentReads = () =>
      h.catalogReads().filter(([, , args]) => (args[0] as { channel?: string })?.channel === 'maker:list-available-agents');

    const hook = await renderHookFixture(() => useAvailableAgents(routedKey));
    await flushMicrotasks();
    expect(h.catalogReads()).toHaveLength(0);
    expect(hook.result.current.loaded).toBe(false);

    await act(async () => {
      h.emitStatus({ status: 'online', directDataDeviceIds: [] });
    });
    await flushMicrotasks();
    expect(agentReads()).toHaveLength(1);
    expect(hook.result.current.loaded).toBe(true);
    expect(hook.result.current.availableVendors.has('cc')).toBe(true);
    const readsBeforeOwner2 = h.catalogReads().length;

    h.setState({ linkStatus: 'stopped', directDataDeviceIds: [], disabledControlDeviceIds: [] });
    await act(async () => {
      setDataOwnerGeneration('owner-2', 2);
    });
    await flushMicrotasks();
    expect(h.catalogReads()).toHaveLength(readsBeforeOwner2);
    expect(hook.result.current.loaded).toBe(false);

    h.setState({ linkStatus: 'online', directDataDeviceIds: [], disabledControlDeviceIds: [] });
    await act(async () => {
      setDataOwnerGeneration('owner-3', 3);
    });
    await flushMicrotasks();
    expect(agentReads()).toHaveLength(2);
    expect(hook.result.current.loaded).toBe(true);
  });

  it('gates routed plugin engines while connecting and recovers non-prefetch consumers even when reconnect beats an in-flight probe', async () => {
    vi.useFakeTimers();
    const firstProbe = deferred<LinkStatePayload>();
    const h = createDeviceLinkHarness({
      initialState: { linkStatus: 'connecting', directDataDeviceIds: [], disabledControlDeviceIds: [] },
    });
    h.getState
      .mockReturnValueOnce(firstProbe.promise)
      .mockReturnValueOnce(firstProbe.promise);
    const routedKey = modelCatalogKey('share:a', 'host')!;

    const hook = await renderHookFixture(() => ({
      locations: useControlledModelLocations('host', 'self'),
      remote: useRemotePluginEngines(routedKey, 'once', true),
      devices: useDevicesPluginEngines([routedKey], false),
    }));
    await act(async () => {
      hook.result.current.devices.read(routedKey);
    });
    await flushMicrotasks();
    expect(h.catalogReads()).toHaveLength(0);

    await act(async () => {
      h.emitStatus({ status: 'online', directDataDeviceIds: [] });
    });
    await flushMicrotasks();

    await act(async () => {
      firstProbe.resolve({ linkStatus: 'connecting', directDataDeviceIds: [], disabledControlDeviceIds: [] });
    });
    await flushMicrotasks();

    expect(hook.result.current.locations?.map((loc) => loc.agentDeviceId)).toEqual(['share:a']);
    expect(hook.result.current.remote.engines?.[0]?.providerId).toBe(samplePluginEngine.providerId);
    expect(hook.result.current.devices.catalogues.get(routedKey)?.[0]?.providerId).toBe(samplePluginEngine.providerId);
  });

  it('gates routed providers and capabilities during connecting without blocking direct shares, and never lets reconnect join a stale connecting probe', async () => {
    const staleProbe = deferred<LinkStatePayload>();
    const h = createDeviceLinkHarness({
      initialState: { linkStatus: 'connecting', directDataDeviceIds: [], disabledControlDeviceIds: [] },
    });
    h.getState.mockReturnValueOnce(staleProbe.promise);
    const routedKey = modelCatalogKey('share:a', 'host')!;

    const hook = await renderHookFixture(() => ({
      locations: useControlledModelLocations('host', 'self'),
      routedProviders: providers.useDeviceProviders(routedKey),
      routedCaps: useAgentCapabilities('claude-code', routedKey),
      directShareProviders: providers.useDeviceProviders('share:direct'),
    }));
    await flushMicrotasks();

    expect(h.catalogReads()).toHaveLength(0);
    expect(hook.result.current.directShareProviders.providers.map((p) => p.id)).toEqual(['direct-a']);

    await act(async () => {
      h.emitStatus({ status: 'online', directDataDeviceIds: [] });
    });
    await flushMicrotasks();

    await act(async () => {
      staleProbe.resolve({ linkStatus: 'connecting', directDataDeviceIds: [], disabledControlDeviceIds: [] });
    });
    await flushMicrotasks();

    expect(hook.result.current.locations?.map((loc) => loc.agentDeviceId)).toEqual(['share:a']);
    expect(hook.result.current.routedProviders.providers.map((p) => p.id)).toEqual(['shared-a']);
    expect(hook.result.current.routedCaps.capabilities?.availableModels[0]?.id).toBe('model-1');
  });

  it('gates SharedProviderGroupStatus for routed shares while connecting, pauses polling, and recovers compact mode when reconnect arrives mid-probe', async () => {
    vi.useFakeTimers();
    const pendingProbe = deferred<LinkStatePayload>();
    const h = createDeviceLinkHarness({
      initialState: { linkStatus: 'connecting', directDataDeviceIds: [], disabledControlDeviceIds: [] },
      invoke: async (_deviceId, channel, args) => {
        if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL && (args[0] as { op?: string })?.op === 'read') {
          return { providers: [{ id: 'anthropic', groupSize: 2, groupStatus: ['available', 'available'] }] };
        }
        return { providers: [] };
      },
    });
    const routedKey = modelCatalogKey('share:one', 'host')!;

    let nonCompact!: ReturnType<typeof render>;
    await act(async () => {
      nonCompact = render(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(SharedProviderGroupStatus, {
            deviceId: routedKey,
            providerId: 'anthropic',
            initialSize: 2,
            compact: false,
          }),
        ),
      );
    });
    await flushMicrotasks();
    expect(h.catalogReads()).toHaveLength(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(h.catalogReads()).toHaveLength(0);
    nonCompact.unmount();

    h.getState.mockReturnValueOnce(pendingProbe.promise);
    await act(async () => {
      render(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(SharedProviderGroupStatus, {
            deviceId: routedKey,
            providerId: 'anthropic',
            initialSize: 2,
            compact: true,
          }),
        ),
      );
    });
    await flushMicrotasks();
    expect(h.catalogReads()).toHaveLength(0);

    await act(async () => {
      h.emitStatus({ status: 'online', directDataDeviceIds: [] });
    });
    await act(async () => {
      pendingProbe.resolve({ linkStatus: 'connecting', directDataDeviceIds: [], disabledControlDeviceIds: [] });
    });
    await flushMicrotasks();

    expect(h.catalogReads()).toHaveLength(1);
    expect(screen.getByRole('status').textContent).toBe('2 台中有 2 台可接任务');
  });

  it('recovers a standalone non-prefetch useDevicesPluginEngines consumer after disconnect eviction both post-load and mid-read', async () => {
    let pendingList = deferred<PluginEngineView[]>();
    let holdList = false;
    let listReads = 0;
    const h = createDeviceLinkHarness({
      initialState: { linkStatus: 'online', directDataDeviceIds: [], disabledControlDeviceIds: [] },
      invoke: async (_deviceId, channel, args) => {
        if (channel !== CONTROLLED_MODEL_CATALOG_CHANNEL) throw new Error('unexpected');
        const request = args[0] as { op?: string; channel?: string } | undefined;
        if (request?.op === 'locations') {
          return { status: 'complete', locations: [{ agentDeviceId: 'share:a', name: 'Share A' }] };
        }
        if (request?.op === 'read' && request.channel === PLUGIN_ENGINES_INVOKE.LIST) {
          listReads += 1;
          if (holdList) return pendingList.promise;
          return [{ ...samplePluginEngine, name: `Engine v${listReads}` }];
        }
        return [];
      },
    });
    const routedKey = modelCatalogKey('share:a', 'host')!;

    const hook = await renderHookFixture(() => ({
      locations: useControlledModelLocations('host', 'self'),
      devices: useDevicesPluginEngines([routedKey], false),
    }));
    await act(async () => {
      hook.result.current.devices.read(routedKey);
    });
    await flushMicrotasks();
    expect(hook.result.current.devices.catalogues.get(routedKey)?.[0]?.name).toBe('Engine v1');

    await act(async () => {
      h.emitStatus({ status: 'connecting', directDataDeviceIds: [] });
    });
    await flushMicrotasks();
    expect(hook.result.current.devices.catalogues.get(routedKey)).toBeNull();

    await act(async () => {
      h.emitStatus({ status: 'online', directDataDeviceIds: [] });
    });
    await flushMicrotasks();
    expect(hook.result.current.devices.catalogues.get(routedKey)?.[0]?.name).toBe('Engine v2');

    holdList = true;
    pendingList = deferred<PluginEngineView[]>();
    await act(async () => {
      h.emitStatus({ status: 'connecting', directDataDeviceIds: [] });
      h.emitStatus({ status: 'online', directDataDeviceIds: [] });
    });
    await flushMicrotasks();
    expect(hook.result.current.devices.catalogues.get(routedKey)).toBeNull();

    await act(async () => {
      h.emitStatus({ status: 'connecting', directDataDeviceIds: [] });
    });
    await flushMicrotasks();

    holdList = false;
    await act(async () => {
      h.emitStatus({ status: 'online', directDataDeviceIds: [] });
    });
    await flushMicrotasks();
    expect(hook.result.current.devices.catalogues.get(routedKey)?.[0]?.name).toBe('Engine v4');

    await act(async () => {
      pendingList.resolve([{ ...samplePluginEngine, name: 'Stale v3' }]);
    });
    await flushMicrotasks();
    expect(hook.result.current.devices.catalogues.get(routedKey)?.[0]?.name).toBe('Engine v4');
  });

  it('keeps direct share SharedProviderGroupStatus interval polling active after DEVICE_LINK_NOT_CONNECTED', async () => {
    vi.useFakeTimers();
    let attempt = 0;
    const h = createDeviceLinkHarness({
      initialState: { linkStatus: 'stopped', directDataDeviceIds: [], disabledControlDeviceIds: [] },
      invoke: async (_deviceId, channel) => {
        if (channel !== 'maker:provider:list') throw new Error('unexpected');
        attempt += 1;
        if (attempt === 1) {
          throw new Error('[DEVICE_LINK_NOT_CONNECTED] share relay reconnecting');
        }
        return { providers: [{ id: 'anthropic', groupSize: 2, groupStatus: ['available', 'available'] }] };
      },
    });

    await act(async () => {
      render(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(SharedProviderGroupStatus, {
            deviceId: 'share:one',
            providerId: 'anthropic',
            initialSize: 2,
            compact: false,
          }),
        ),
      );
    });
    await flushMicrotasks();
    expect(attempt).toBe(1);
    expect(screen.getByText('电脑状态读取失败，请刷新重试')).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    await flushMicrotasks();
    expect(attempt).toBe(2);
    expect(screen.getByRole('status').textContent).toBe('2 台中有 2 台可接任务');
    expect(h.catalogReads()).toHaveLength(0);
  });

  it('deduplicates routed useAvailableAgents refreshes across host and routed keys within each recovery event', async () => {
    const routedKey = modelCatalogKey('share:a', 'host-1');
    const offlineHostRoute = modelCatalogKey('host-1', 'host-offline');
    let routedReads = 0;
    let offlineRouteReads = 0;

    const h = createDeviceLinkHarness({
      initialState: { linkStatus: 'online', directDataDeviceIds: [], disabledControlDeviceIds: [] },
      invoke: async (deviceId, channel, args) => {
        if (channel === 'maker:list-available-agents' && deviceId === 'host-1') {
          return ['claude-code'];
        }
        if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL) {
          const req = args[0] as { op?: string; channel?: string; agentDeviceId?: string };
          if (req.op === 'read' && req.channel === 'maker:list-available-agents') {
            if (deviceId === 'host-1' && req.agentDeviceId === 'share:a') {
              routedReads += 1;
              return routedReads === 1 ? ['claude-code'] : ['claude-code', 'codex'];
            }
            if (deviceId === 'host-offline' && req.agentDeviceId === 'host-1') {
              offlineRouteReads += 1;
              return ['codex'];
            }
          }
        }
        return sampleCapabilities;
      },
    });

    const hostHook = await renderHookFixture(() => useAvailableAgents('host-1'));
    await flushMicrotasks();
    expect(hostHook.result.current.availableVendors.has('cc')).toBe(true);
    await hostHook.unmount();

    await act(async () => {
      h.emitStatus({ status: 'connecting', directDataDeviceIds: [] });
    });

    const routedHook = await renderHookFixture(() => useAvailableAgents(routedKey));
    const offlineRouteHook = await renderHookFixture(() => useAvailableAgents(offlineHostRoute));
    await flushMicrotasks();
    expect(routedReads).toBe(0);
    expect(offlineRouteReads).toBe(0);

    await act(async () => {
      h.emitStatus({ status: 'connecting', directDataDeviceIds: ['host-1'] });
    });
    await flushMicrotasks();
    expect(routedReads).toBe(1);
    expect(offlineRouteReads).toBe(0);
    expect(routedHook.result.current.availableVendors.has('cc')).toBe(true);

    await act(async () => {
      h.emitControlTarget({ deviceId: 'host-1', enabled: true, disabledControlDeviceIds: [] });
    });
    await flushMicrotasks();
    expect(routedReads).toBe(2);
    expect(routedHook.result.current.availableVendors.has('codex')).toBe(true);

    await act(async () => {
      h.emitStatus({ status: 'online', directDataDeviceIds: ['host-1'] });
    });
    await flushMicrotasks();
    expect(routedReads).toBe(3);
    expect(offlineRouteReads).toBe(1);
    expect(offlineRouteHook.result.current.availableVendors.has('codex')).toBe(true);
  });

  it('rejects stale owner probe completions before reading refreshed cache in providers and capabilities', async () => {
    const owner1Probe = deferred<LinkStatePayload>();
    const h = createDeviceLinkHarness({
      initialState: { linkStatus: 'online', directDataDeviceIds: [], disabledControlDeviceIds: [] },
      invoke: async (_deviceId, channel) => {
        if (channel === 'maker:provider:list') {
          return { providers: [sampleProvider('owner-2-provider')] };
        }
        return sampleCapabilities;
      },
    });
    h.getState.mockImplementationOnce(() => owner1Probe.promise);

    const capEvents: string[] = [];
    const unsubscribeCaps = subscribeDeviceCapabilities('host-1', 'claude-code', (event) => {
      capEvents.push(event.status);
    });

    const staleProviderPromise = providers.prefetchDeviceProviders('host-1');
    const staleCapPromise = prefetchDeviceCapabilities('host-1', ['claude-code']);
    await flushMicrotasks();
    expect(h.getState).toHaveBeenCalledOnce();
    expect(h.invoke).not.toHaveBeenCalled();

    setDataOwnerGeneration('owner-2', 2);
    const freshProviderPromise = providers.prefetchDeviceProviders('host-1');
    const freshCapPromise = prefetchDeviceCapabilities('host-1', ['claude-code']);
    expect(h.getState).toHaveBeenCalledTimes(2);
    const [freshProviders] = await Promise.all([freshProviderPromise, freshCapPromise]);
    expect(freshProviders?.providers[0]?.id).toBe('owner-2-provider');
    expect(capEvents).toEqual(['ready']);
    const invocationsAfterOwner2 = h.invoke.mock.calls.length;

    owner1Probe.resolve({
      linkStatus: 'online',
      directDataDeviceIds: [],
      disabledControlDeviceIds: [],
    });
    await expect(staleProviderPromise).resolves.toBeNull();
    await expect(staleCapPromise).resolves.toBeUndefined();
    await flushMicrotasks();
    expect(h.invoke.mock.calls.length).toBe(invocationsAfterOwner2);
    expect(capEvents).toEqual(['ready']);
    unsubscribeCaps();
  });
});

describe('remote peer revocation fail-fast, routed settlement, and per-peer recovery', () => {
  it('fails fast across all catalog hooks without retrying on focus, online, visibility, or polling timers when a peer is revoked', async () => {
    vi.useFakeTimers();
    const h = createDeviceLinkHarness({
      initialState: {
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: ['peer-revoked'],
      },
    });
    revokedDevicesStore.markRevoked('peer-revoked');
    const routedShare = modelCatalogKey('share:one', 'peer-revoked')!;

    const hook = await renderHookFixture(() => ({
      providers: providers.useDeviceProviders('peer-revoked'),
      caps: useAgentCapabilities('claude-code', 'peer-revoked'),
      agents: useAvailableAgents('peer-revoked'),
      locations: useControlledModelLocations('peer-revoked', 'self'),
      engines: useRemotePluginEngines('peer-revoked', true, true),
    }));
    await act(async () => {
      render(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(SharedProviderGroupStatus, {
            deviceId: routedShare,
            providerId: 'anthropic',
            initialSize: 2,
            compact: false,
          }),
        ),
      );
    });
    await flushMicrotasks();

    expect(hook.result.current.providers.loading).toBe(false);
    expect(hook.result.current.providers.error).toBe(MODEL_CATALOG_TARGET_ACCESS_REVOKED);
    expect(hook.result.current.caps.loading).toBe(false);
    expect(hook.result.current.caps.error).toBe(MODEL_CATALOG_TARGET_ACCESS_REVOKED);
    expect(hook.result.current.agents.loaded).toBe(false);
    expect(hook.result.current.agents.loading).toBe(false);
    expect(hook.result.current.locations).toEqual([]);
    expect(await requestRemoteDeviceProviderModelsAutoRefresh('peer-revoked')).toBe(false);
    expect(h.invoke).not.toHaveBeenCalled();

    await act(async () => {
      hook.result.current.engines.refresh();
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('online'));
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(60_000);
    });
    await flushMicrotasks();

    expect(h.invoke).not.toHaveBeenCalled();
  });

  it('discards a capabilities read started before revocation so it cannot rewrite the cache or notify ready', async () => {
    const read = deferred<unknown>();
    const h = createDeviceLinkHarness({
      initialState: { linkStatus: 'online', directDataDeviceIds: [], disabledControlDeviceIds: [] },
      invoke: async () => read.promise,
    });
    const events: string[] = [];
    const unsubscribe = subscribeDeviceCapabilities('peer-late', 'claude-code', (event) => {
      events.push(event.status);
    });

    const startedBeforeRevoke = prefetchDeviceCapabilities('peer-late', ['claude-code']);
    await flushMicrotasks();
    expect(h.invoke).toHaveBeenCalledOnce();

    revokedDevicesStore.markRevoked('peer-late');
    await prefetchDeviceCapabilities('peer-late', ['claude-code']);
    await flushMicrotasks();

    read.resolve(sampleCapabilities);
    await startedBeforeRevoke;
    await flushMicrotasks();

    expect(getCachedCapabilities('claude-code', 'peer-late')).toBeNull();
    expect(events).not.toContain('ready');
    expect(events).toContain('error');
    unsubscribe();
  });

  it('keeps a capabilities read made after access is restored when a stale revoked probe resolves late', async () => {
    const staleProbe = deferred<LinkStatePayload>();
    const h = createDeviceLinkHarness({
      initialState: { linkStatus: 'online', directDataDeviceIds: [], disabledControlDeviceIds: [], revokedByRemoteDeviceIds: [] },
      invoke: async () => sampleCapabilities,
    });
    h.getState.mockReturnValueOnce(staleProbe.promise);
    const events: string[] = [];
    const unsubscribe = subscribeDeviceCapabilities('peer-restored', 'claude-code', (event) => {
      events.push(event.status);
    });

    const staleRead = prefetchDeviceCapabilities('peer-restored', ['claude-code']);
    await flushMicrotasks();
    invalidateModelCatalogTransportProbe('peer-restored');
    staleProbe.resolve({
      linkStatus: 'online',
      directDataDeviceIds: [],
      disabledControlDeviceIds: [],
      revokedByRemoteDeviceIds: ['peer-restored'],
    });
    await staleRead;
    await flushMicrotasks();

    expect(getCachedCapabilities('claude-code', 'peer-restored')).not.toBeNull();
    expect(events).toContain('ready');
    expect(events).not.toContain('error');
    unsubscribe();
  });

  it('keeps failing closed when only an unrelated peer invalidates the transport probe while a revoked probe is pending', async () => {
    const probe = deferred<LinkStatePayload>();
    const invoke = vi.fn(async () => sampleCapabilities);
    const h = createDeviceLinkHarness({
      initialState: { linkStatus: 'online', directDataDeviceIds: [], disabledControlDeviceIds: [], revokedByRemoteDeviceIds: [] },
      invoke,
    });
    h.getState.mockReturnValueOnce(probe.promise);
    const events: string[] = [];
    const unsubscribe = subscribeDeviceCapabilities('peer-still-revoked', 'claude-code', (event) => {
      events.push(event.status);
    });

    const read = prefetchDeviceCapabilities('peer-still-revoked', ['claude-code']);
    await flushMicrotasks();
    invalidateModelCatalogTransportProbe('some-other-peer');
    probe.resolve({
      linkStatus: 'online',
      directDataDeviceIds: [],
      disabledControlDeviceIds: [],
      revokedByRemoteDeviceIds: ['peer-still-revoked'],
    });
    await read;
    await flushMicrotasks();

    expect(h.getState).toHaveBeenCalledTimes(1);
    expect(invoke).not.toHaveBeenCalled();
    expect(getCachedCapabilities('claude-code', 'peer-still-revoked')).toBeNull();
    expect(events).toContain('error');
    expect(events).not.toContain('ready');
    unsubscribe();
  });

  it('never leaves routed B@A providers or capabilities stuck loading when A is revoked on initial getState, mid-flight, or under queued pushes, while preserving A@C', async () => {
    const initialProbe = deferred<LinkStatePayload>();
    const h = createDeviceLinkHarness({
      initialState: {
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: ['peer-a'],
      },
    });
    h.getState.mockReturnValueOnce(initialProbe.promise);
    const routeThroughA = modelCatalogKey('peer-b', 'peer-a')!;
    const routeThroughC = modelCatalogKey('peer-a', 'peer-c')!;

    const initialHook = await renderHookFixture(() => ({
      locationsA: useControlledModelLocations('peer-a', 'self'),
      providersBA: providers.useDeviceProviders(routeThroughA),
      capsBA: useAgentCapabilities('claude-code', routeThroughA),
    }));
    await flushMicrotasks();

    await act(async () => {
      initialProbe.resolve({
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: ['peer-a'],
      });
    });
    await flushMicrotasks();

    expect(initialHook.result.current.providersBA.loading).toBe(false);
    expect(initialHook.result.current.providersBA.error).toBe(MODEL_CATALOG_TARGET_ACCESS_REVOKED);
    expect(initialHook.result.current.capsBA.loading).toBe(false);
    expect(initialHook.result.current.capsBA.error).toBe(MODEL_CATALOG_TARGET_ACCESS_REVOKED);
    expect(h.invoke).not.toHaveBeenCalled();
    await initialHook.unmount();

    const holdMidFlightProvider = deferred<{ providers: ProviderView[] }>();
    const holdMidFlightCaps = deferred<typeof sampleCapabilities>();
    let holdBA = false;
    const h2 = createDeviceLinkHarness({
      initialState: {
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: [],
      },
      invoke: async (deviceId, channel, args) => {
        if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL) {
          const req = args[0] as { op?: string; channel?: string; agentDeviceId?: string };
          if (req.op === 'locations') {
            if (deviceId === 'peer-a') {
              return { status: 'complete', locations: [{ agentDeviceId: 'peer-b', name: 'Peer B' }] };
            }
            return { status: 'complete', locations: [{ agentDeviceId: 'peer-a', name: 'Peer A' }] };
          }
          if (req.op === 'read') {
            if (deviceId === 'peer-a' && req.agentDeviceId === 'peer-b' && holdBA) {
              return req.channel === 'maker:provider:list'
                ? holdMidFlightProvider.promise
                : holdMidFlightCaps.promise;
            }
            if (req.channel === 'maker:provider:list') {
              return { providers: [sampleProvider(deviceId === 'peer-c' ? 'via-c' : 'via-a')] };
            }
            return sampleCapabilities;
          }
        }
        return sampleCapabilities;
      },
    });
    providers.evictAllDeviceProviders();
    evictAllRemoteCapabilities();
    resetControlledModelLocationsForTests();

    holdBA = true;
    const midHook = await renderHookFixture(() => ({
      locationsA: useControlledModelLocations('peer-a', 'self'),
      locationsC: useControlledModelLocations('peer-c', 'self'),
      providersBA: providers.useDeviceProviders(routeThroughA),
      capsBA: useAgentCapabilities('claude-code', routeThroughA),
      providersAC: providers.useDeviceProviders(routeThroughC),
    }));
    await flushMicrotasks();

    expect(midHook.result.current.providersBA.loading).toBe(true);
    expect(midHook.result.current.providersAC.providers[0]?.id).toBe('via-c');

    await act(async () => {
      h2.emitAccessRevoked('peer-a');
      revokedDevicesStore.markRevoked('peer-a');
    });
    await flushMicrotasks();

    expect(midHook.result.current.providersBA.loading).toBe(false);
    expect(midHook.result.current.providersBA.error).toBe(MODEL_CATALOG_TARGET_ACCESS_REVOKED);
    expect(midHook.result.current.capsBA.loading).toBe(false);
    expect(midHook.result.current.capsBA.error).toBe(MODEL_CATALOG_TARGET_ACCESS_REVOKED);
    expect(midHook.result.current.providersAC.providers[0]?.id).toBe('via-c');
    expect(midHook.result.current.providersAC.error).toBeNull();

    const peerAInvokes = () => h2.invoke.mock.calls.filter(([id]) => id === 'peer-a').length;
    const peerAInvokesAfterRevoke = peerAInvokes();
    await act(async () => {
      h2.emitRemotePush({ deviceId: 'peer-a', channel: CONTROLLED_MODEL_CATALOG_CHANGED, payload: {} });
      h2.emitRemotePush({ deviceId: 'peer-a', channel: 'maker:provider:changed', payload: {} });
      holdMidFlightProvider.resolve({ providers: [sampleProvider('stale-ba')] });
      holdMidFlightCaps.resolve(sampleCapabilities);
    });
    await flushMicrotasks();

    expect(peerAInvokes()).toBe(peerAInvokesAfterRevoke);
    expect(midHook.result.current.providersBA.loading).toBe(false);
    expect(midHook.result.current.providersBA.error).toBe(MODEL_CATALOG_TARGET_ACCESS_REVOKED);
    expect(midHook.result.current.capsBA.loading).toBe(false);
    expect(midHook.result.current.capsBA.error).toBe(MODEL_CATALOG_TARGET_ACCESS_REVOKED);
    expect(midHook.result.current.providersAC.providers[0]?.id).toBe('via-c');
    expect(midHook.result.current.providersAC.error).toBeNull();

    holdBA = false;
    h2.setState({
      linkStatus: 'online',
      directDataDeviceIds: [],
      disabledControlDeviceIds: [],
      revokedByRemoteDeviceIds: [],
    });
    await act(async () => {
      h2.emitPeerReopened('peer-a');
    });
    await flushMicrotasks();

    expect(revokedDevicesStore.has('peer-a')).toBe(false);
    expect(midHook.result.current.locationsA?.map((loc) => loc.agentDeviceId)).toEqual(['peer-b']);
    expect(midHook.result.current.providersBA.loading).toBe(false);
    expect(midHook.result.current.providersBA.error).toBeNull();
    expect(midHook.result.current.providersBA.providers[0]?.id).toBe('via-a');
  });

  it('isolates useAvailableAgents revocation probes and revisions per peer across interleaving, dirty re-probes, delayed snapshots, and invocation fencing', async () => {
    const h = createDeviceLinkHarness({
      initialState: {
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: [],
      },
      invoke: async (deviceId, channel) => {
        if (channel === 'maker:list-available-agents') {
          return deviceId === 'peer-a' ? ['claude-code'] : ['codex'];
        }
        return sampleCapabilities;
      },
    });

    const hook = await renderHookFixture(() => ({
      a: useAvailableAgents('peer-a'),
      b: useAvailableAgents('peer-b'),
    }));
    await flushMicrotasks();
    expect(hook.result.current.a.loaded).toBe(true);
    expect(hook.result.current.b.loaded).toBe(true);

    await act(async () => {
      h.emitAccessRevoked('peer-a');
      h.emitAccessRevoked('peer-b');
    });
    await flushMicrotasks();
    expect(hook.result.current.a.loaded).toBe(false);
    expect(hook.result.current.b.loaded).toBe(false);

    const probeA = deferred<LinkStatePayload>();
    const probeB = deferred<LinkStatePayload>();
    h.getState
      .mockReturnValueOnce(probeA.promise)
      .mockReturnValueOnce(probeB.promise);

    await act(async () => {
      h.emitPeerReopened('peer-a');
      h.emitPeerReopened('peer-b');
    });
    await act(async () => {
      probeB.resolve({
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: ['peer-a'],
      });
    });
    await flushMicrotasks();

    expect(hook.result.current.b.loaded).toBe(true);
    expect(hook.result.current.b.availableVendors.has('codex')).toBe(true);
    expect(hook.result.current.a.loaded).toBe(false);

    await act(async () => {
      probeA.resolve({
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: [],
      });
    });
    await flushMicrotasks();
    expect(hook.result.current.a.loaded).toBe(true);

    await act(async () => {
      h.emitAccessRevoked('peer-b');
    });
    await flushMicrotasks();
    expect(hook.result.current.b.loaded).toBe(false);

    const probeBWhileARevoked = deferred<LinkStatePayload>();
    h.getState.mockReturnValueOnce(probeBWhileARevoked.promise);
    await act(async () => {
      h.emitPeerReopened('peer-b');
      h.emitAccessRevoked('peer-a');
    });
    await act(async () => {
      probeBWhileARevoked.resolve({
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: ['peer-a'],
      });
    });
    await flushMicrotasks();

    expect(hook.result.current.b.loaded).toBe(true);
    expect(hook.result.current.a.loaded).toBe(false);

    await act(async () => {
      h.emitAccessRevoked('peer-b');
    });
    await flushMicrotasks();
    const firstDirtyProbe = deferred<LinkStatePayload>();
    const secondDirtyProbe = deferred<LinkStatePayload>();
    h.getState
      .mockReturnValueOnce(firstDirtyProbe.promise)
      .mockReturnValueOnce(secondDirtyProbe.promise);

    await act(async () => {
      h.emitPeerReopened('peer-b');
      h.emitPeerReopened('peer-b');
    });
    await act(async () => {
      firstDirtyProbe.resolve({
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: ['peer-b'],
      });
    });
    await flushMicrotasks();
    expect(hook.result.current.b.loaded).toBe(false);

    await act(async () => {
      secondDirtyProbe.resolve({
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: [],
      });
    });
    await flushMicrotasks();
    expect(hook.result.current.b.loaded).toBe(true);
    await hook.unmount();

    __resetAvailableAgentsCacheForTest();
    const delayedInitial = deferred<LinkStatePayload>();
    const staleInvokeError = deferred<unknown>();
    let peerCAttempts = 0;
    const h3 = createDeviceLinkHarness({
      initialState: {
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: [],
      },
      invoke: async (deviceId, channel) => {
        if (deviceId === 'peer-c' && channel === 'maker:list-available-agents') {
          peerCAttempts += 1;
          if (peerCAttempts === 1) return staleInvokeError.promise;
          return ['pi'];
        }
        return ['claude-code'];
      },
    });
    h3.getState.mockReturnValueOnce(delayedInitial.promise);

    const hook3 = await renderHookFixture(() => useAvailableAgents('peer-c'));
    await act(async () => {
      h3.emitPeerReopened('peer-c');
      delayedInitial.resolve({
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: ['peer-c'],
      });
    });
    await flushMicrotasks();
    expect(peerCAttempts).toBe(1);

    await act(async () => {
      h3.emitAccessRevoked('peer-c');
      h3.setState({
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: [],
      });
      h3.emitPeerReopened('peer-c');
    });
    await flushMicrotasks();
    expect(hook3.result.current.loaded).toBe(true);
    expect(hook3.result.current.availableVendors.has('pi')).toBe(true);

    await act(async () => {
      staleInvokeError.reject(new Error('[DEVICE_LINK_ACCESS_REVOKED] stale denial'));
    });
    await flushMicrotasks();
    expect(hook3.result.current.loaded).toBe(true);

    const oldOwnerProbe = deferred<LinkStatePayload>();
    const newOwnerProbe = deferred<LinkStatePayload>();
    await act(async () => {
      h3.emitAccessRevoked('peer-c');
      revokedDevicesStore.markRevoked('peer-c');
    });
    await flushMicrotasks();
    h3.getState
      .mockReturnValueOnce(oldOwnerProbe.promise)
      .mockReturnValueOnce(newOwnerProbe.promise);

    await act(async () => {
      h3.emitPeerReopened('peer-c');
    });
    await act(async () => {
      setDataOwnerGeneration('owner-2', 2);
      h3.emitPeerReopened('peer-c');
    });
    await act(async () => {
      oldOwnerProbe.resolve({
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: ['peer-c'],
      });
    });
    await flushMicrotasks();
    expect(hook3.result.current.loaded).toBe(false);
    await act(async () => {
      newOwnerProbe.resolve({
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: [],
      });
    });
    await flushMicrotasks();
    expect(hook3.result.current.loaded).toBe(true);
  });

  it('issues at most one getState IPC per catalog hook on a healthy first load', async () => {
    const cases: Array<{ name: string; run: () => Promise<void> }> = [
      {
        name: 'useDeviceProviders',
        run: async () => {
          const hook = await renderHookFixture(() => providers.useDeviceProviders('healthy-1'));
          await flushMicrotasks();
          expect(hook.result.current.providers[0]?.id).toBe('direct-a');
          await hook.unmount();
        },
      },
      {
        name: 'useAgentCapabilities',
        run: async () => {
          const hook = await renderHookFixture(() => useAgentCapabilities('claude-code', 'healthy-2'));
          await flushMicrotasks();
          expect(hook.result.current.capabilities?.availableModels[0]?.id).toBe('model-1');
          await hook.unmount();
        },
      },
      {
        name: 'useAvailableAgents',
        run: async () => {
          const hook = await renderHookFixture(() => useAvailableAgents('healthy-3'));
          await flushMicrotasks();
          expect(hook.result.current.loaded).toBe(true);
          await hook.unmount();
        },
      },
      {
        name: 'useControlledModelLocations',
        run: async () => {
          const hook = await renderHookFixture(() => useControlledModelLocations('healthy-4', 'self'));
          await flushMicrotasks();
          expect(hook.result.current?.map((loc) => loc.agentDeviceId)).toEqual(['share:a']);
          await hook.unmount();
        },
      },
      {
        name: 'useRemotePluginEngines',
        run: async () => {
          const hook = await renderHookFixture(() => useRemotePluginEngines('healthy-5', true, true));
          await flushMicrotasks();
          expect(hook.result.current.engines?.[0]?.providerId).toBe(samplePluginEngine.providerId);
          await hook.unmount();
        },
      },
    ];

    for (const testCase of cases) {
      providers.evictAllDeviceProviders();
      evictAllRemoteCapabilities();
      resetControlledModelLocationsForTests();
      resetPluginEnginesStoreForTests();
      __resetAvailableAgentsCacheForTest();
      const h = createDeviceLinkHarness({
        initialState: {
          linkStatus: 'online',
          directDataDeviceIds: [],
          disabledControlDeviceIds: [],
          revokedByRemoteDeviceIds: [],
        },
      });
      await testCase.run();
      expect(h.getState, `${testCase.name} should call getState at most once`).toHaveBeenCalledTimes(1);
    }
  });

  it('settles routed plugin engines on mid-flight revocation, ignores pre-stopped agent revocations, avoids sharing pre-restoration transport probes, and fences late group-status successes', async () => {
    vi.useFakeTimers();
    const holdPluginRead = deferred<PluginEngineView[]>();
    const holdGroupStatus = deferred<{ providers: Array<{ id: string; groupSize: number; groupStatus: string[] }> }>();
    let holdEngines = true;
    let holdGroup = true;
    let groupReads = 0;

    const h = createDeviceLinkHarness({
      initialState: {
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: [],
      },
      invoke: async (deviceId, channel, args) => {
        if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL) {
          const req = args[0] as { op?: string; channel?: string; agentDeviceId?: string };
          if (req.op === 'locations') {
            return { status: 'complete', locations: [{ agentDeviceId: 'share:one', name: 'Share One' }] };
          }
          if (req.op === 'read' && req.channel === PLUGIN_ENGINES_INVOKE.LIST) {
            if (holdEngines) return holdPluginRead.promise;
            return [samplePluginEngine];
          }
          if (req.op === 'read' && req.channel === 'maker:provider:list') {
            groupReads += 1;
            if (holdGroup) return holdGroupStatus.promise;
            return { providers: [{ id: 'anthropic', groupSize: 2, groupStatus: ['available', 'available'] }] };
          }
        }
        if (channel === 'maker:list-available-agents') return ['codex'];
        return sampleCapabilities;
      },
    });
    const routedShare = modelCatalogKey('share:one', 'peer-a')!;

    const pluginHook = await renderHookFixture(() => ({
      locations: useControlledModelLocations('peer-a', 'self'),
      engines: useRemotePluginEngines(routedShare, true, true),
    }));
    await act(async () => {
      render(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(SharedProviderGroupStatus, {
            deviceId: routedShare,
            providerId: 'anthropic',
            initialSize: 2,
            compact: false,
          }),
        ),
      );
    });
    await flushMicrotasks();
    expect(pluginHook.result.current.engines.settled).toBe(false);
    expect(groupReads).toBe(1);

    await act(async () => {
      h.emitAccessRevoked('peer-a');
      revokedDevicesStore.markRevoked('peer-a');
    });
    await flushMicrotasks();

    expect(pluginHook.result.current.engines.settled).toBe(true);
    expect(pluginHook.result.current.engines.engines).toBeNull();
    expect(screen.getByText('电脑状态读取失败，请刷新重试')).toBeTruthy();

    await act(async () => {
      holdPluginRead.resolve([samplePluginEngine]);
      holdGroupStatus.resolve({ providers: [{ id: 'anthropic', groupSize: 2, groupStatus: ['available', 'available'] }] });
      await vi.advanceTimersByTimeAsync(45_000);
    });
    await flushMicrotasks();

    expect(pluginHook.result.current.engines.settled).toBe(true);
    expect(pluginHook.result.current.engines.engines).toBeNull();
    expect(screen.getByText('电脑状态读取失败，请刷新重试')).toBeTruthy();
    expect(groupReads).toBe(1);

    holdEngines = false;
    holdGroup = false;
    h.setState({
      linkStatus: 'online',
      directDataDeviceIds: [],
      disabledControlDeviceIds: [],
      revokedByRemoteDeviceIds: [],
    });
    await act(async () => {
      h.emitPeerReopened('peer-a');
    });
    await flushMicrotasks();

    expect(pluginHook.result.current.engines.engines?.[0]?.providerId).toBe(samplePluginEngine.providerId);
    expect(groupReads).toBe(2);
    expect(screen.getByRole('status').textContent).toBe('2 台中有 2 台可接任务');
    await pluginHook.unmount();
    cleanup();

    __resetAvailableAgentsCacheForTest();
    const preStopSnapshot = deferred<LinkStatePayload>();
    const hStop = createDeviceLinkHarness({
      initialState: {
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: [],
      },
    });
    hStop.getState.mockReturnValueOnce(preStopSnapshot.promise);
    const stopHook = await renderHookFixture(() => useAvailableAgents('peer-d'));
    await flushMicrotasks();

    await act(async () => {
      hStop.emitStatus({ status: 'stopped', directDataDeviceIds: [] });
      preStopSnapshot.resolve({
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: ['peer-d'],
      });
    });
    await flushMicrotasks();

    await act(async () => {
      hStop.emitStatus({ status: 'online', directDataDeviceIds: [] });
    });
    await flushMicrotasks();
    expect(stopHook.result.current.loaded).toBe(true);
    await stopHook.unmount();

    __resetAvailableAgentsCacheForTest();
    const preStopInvokeError = deferred<unknown>();
    let stopInvokeCount = 0;
    const hStopInvoke = createDeviceLinkHarness({
      initialState: {
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: [],
      },
      invoke: async (_deviceId, channel) => {
        if (channel === 'maker:list-available-agents') {
          stopInvokeCount += 1;
          if (stopInvokeCount === 1) return preStopInvokeError.promise;
          return ['codex'];
        }
        return sampleCapabilities;
      },
    });
    const stopInvokeHook = await renderHookFixture(() => useAvailableAgents('peer-stop-err'));
    await flushMicrotasks();
    expect(stopInvokeCount).toBe(1);

    await act(async () => {
      hStopInvoke.emitStatus({ status: 'stopped', directDataDeviceIds: [] });
      preStopInvokeError.reject(new Error('[DEVICE_LINK_ACCESS_REVOKED] pre-stop denial'));
    });
    await flushMicrotasks();
    await act(async () => {
      hStopInvoke.emitStatus({ status: 'online', directDataDeviceIds: [] });
    });
    await flushMicrotasks();
    expect(stopInvokeCount).toBe(2);
    expect(stopInvokeHook.result.current.loaded).toBe(true);
    await stopInvokeHook.unmount();

    evictAllRemoteCapabilities();
    revokedDevicesStore.clearAll();
    const peerCProbe = deferred<LinkStatePayload>();
    const peerEProbe = deferred<LinkStatePayload>();
    const hShare = createDeviceLinkHarness({
      initialState: {
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: ['peer-e'],
      },
    });
    hShare.getState
      .mockReturnValueOnce(peerCProbe.promise)
      .mockReturnValueOnce(peerEProbe.promise);
    revokedDevicesStore.markRevoked('peer-e');
    const cPrefetch = prefetchDeviceCapabilities('peer-c', ['claude-code']);
    await flushMicrotasks();

    revokedDevicesStore.clearRevoked('peer-e');
    const ePrefetch = prefetchDeviceCapabilities('peer-e', ['claude-code']);
    peerCProbe.resolve({
      linkStatus: 'online',
      directDataDeviceIds: [],
      disabledControlDeviceIds: [],
      revokedByRemoteDeviceIds: ['peer-e'],
    });
    peerEProbe.resolve({
      linkStatus: 'online',
      directDataDeviceIds: [],
      disabledControlDeviceIds: [],
      revokedByRemoteDeviceIds: [],
    });
    await Promise.all([cPrefetch, ePrefetch]);
    expect(hShare.invoke.mock.calls.some(([id, ch]) => id === 'peer-e' && ch === 'maker:get-capabilities')).toBe(true);
  });

  it('preserves healthy A@C capabilities and roster without sticking loading when directly revoked peer A recovers via PEER_LINK_REOPENED', async () => {
    const routeThroughC = modelCatalogKey('peer-a', 'peer-c')!;
    const routeThroughD = modelCatalogKey('peer-a', 'peer-d')!;
    const h = createDeviceLinkHarness({
      initialState: {
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: ['peer-a'],
      },
      invoke: async (deviceId, channel, args) => {
        if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL) {
          const req = args[0] as { op?: string; channel?: string };
          if (req.op === 'read' && req.channel === 'maker:list-available-agents') {
            return ['claude-code', 'codex'];
          }
          return sampleCapabilities;
        }
        if (channel === 'maker:list-available-agents') return ['claude-code'];
        return sampleCapabilities;
      },
    });

    const hook = await renderHookFixture(() => ({
      directA: useAvailableAgents('peer-a'),
      routedACAgents: useAvailableAgents(routeThroughC),
      routedACCaps: useAgentCapabilities('claude-code', routeThroughC),
      routedADCapsOnly: useAgentCapabilities('claude-code', routeThroughD),
    }));
    await flushMicrotasks();

    expect(hook.result.current.directA.loaded).toBe(false);
    expect(hook.result.current.routedACAgents.loaded).toBe(true);
    expect(hook.result.current.routedACCaps.loading).toBe(false);
    expect(hook.result.current.routedACCaps.error).toBeNull();
    expect(getCachedCapabilities('claude-code', routeThroughC)).not.toBeNull();
    expect(hook.result.current.routedADCapsOnly.loading).toBe(false);
    expect(hook.result.current.routedADCapsOnly.error).toBeNull();
    expect(getCachedCapabilities('claude-code', routeThroughD)).not.toBeNull();

    const healthyHostInvokesBeforeReopen = h.invoke.mock.calls.filter(([id]) => id === 'peer-c' || id === 'peer-d').length;
    h.setState({
      linkStatus: 'online',
      directDataDeviceIds: [],
      disabledControlDeviceIds: [],
      revokedByRemoteDeviceIds: [],
    });
    await act(async () => {
      h.emitPeerReopened('peer-a');
    });
    await flushMicrotasks();

    expect(hook.result.current.directA.loaded).toBe(true);
    expect(hook.result.current.routedACAgents.loaded).toBe(true);
    expect(hook.result.current.routedACCaps.loading).toBe(false);
    expect(hook.result.current.routedACCaps.error).toBeNull();
    expect(getCachedCapabilities('claude-code', routeThroughC)).not.toBeNull();
    expect(hook.result.current.routedADCapsOnly.loading).toBe(false);
    expect(hook.result.current.routedADCapsOnly.error).toBeNull();
    expect(getCachedCapabilities('claude-code', routeThroughD)).not.toBeNull();
    expect(h.invoke.mock.calls.filter(([id]) => id === 'peer-c' || id === 'peer-d')).toHaveLength(healthyHostInvokesBeforeReopen);
    await hook.unmount();
  });

  it('does not let a hanging pre-stop revocation probe swallow a post-restart PEER_LINK_REOPENED in useAvailableAgents or useControlledModelLocations', async () => {
    let failAgentsOnce = false;
    let failLocationsOnce = false;
    const h = createDeviceLinkHarness({
      initialState: {
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: [],
      },
      invoke: async (_deviceId, channel, args) => {
        if (channel === 'maker:list-available-agents') {
          if (failAgentsOnce) {
            failAgentsOnce = false;
            throw new Error('[DEVICE_LINK_NOT_CONNECTED] transient after restart');
          }
          return ['claude-code'];
        }
        if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL && (args[0] as { op?: string })?.op === 'locations') {
          if (failLocationsOnce) {
            failLocationsOnce = false;
            throw new Error('[DEVICE_LINK_NOT_CONNECTED] transient after restart');
          }
          return { status: 'complete', locations: [{ agentDeviceId: 'share:a', name: 'Share A' }] };
        }
        return sampleCapabilities;
      },
    });

    const hook = await renderHookFixture(() => ({
      agents: useAvailableAgents('peer-a'),
      locations: useControlledModelLocations('peer-a', 'self'),
    }));
    await flushMicrotasks();
    expect(hook.result.current.agents.loaded).toBe(true);
    expect(hook.result.current.locations?.map((loc) => loc.agentDeviceId)).toEqual(['share:a']);

    await act(async () => {
      h.emitAccessRevoked('peer-a');
    });
    await flushMicrotasks();
    expect(hook.result.current.agents.loaded).toBe(false);
    expect(hook.result.current.locations).toEqual([]);

    const hangingAgentsProbe = deferred<LinkStatePayload>();
    const hangingLocationsProbe = deferred<LinkStatePayload>();
    h.getState
      .mockReturnValueOnce(hangingAgentsProbe.promise)
      .mockReturnValueOnce(hangingLocationsProbe.promise);

    await act(async () => {
      h.emitPeerReopened('peer-a');
    });
    await flushMicrotasks();

    h.setState({
      linkStatus: 'online',
      directDataDeviceIds: [],
      disabledControlDeviceIds: [],
      revokedByRemoteDeviceIds: [],
    });
    failAgentsOnce = true;
    failLocationsOnce = true;
    await act(async () => {
      h.emitStatus({ status: 'stopped', directDataDeviceIds: [] });
      h.emitStatus({ status: 'online', directDataDeviceIds: [] });
    });
    await flushMicrotasks();
    expect(hook.result.current.agents.loaded).toBe(false);
    expect(hook.result.current.locations).toEqual([]);

    await act(async () => {
      h.emitPeerReopened('peer-a');
    });
    await flushMicrotasks();

    expect(hook.result.current.agents.loaded).toBe(true);
    expect(hook.result.current.locations?.map((loc) => loc.agentDeviceId)).toEqual(['share:a']);

    await act(async () => {
      hangingAgentsProbe.resolve({
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: ['peer-a'],
      });
      hangingLocationsProbe.resolve({
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: ['peer-a'],
      });
    });
    await flushMicrotasks();

    expect(hook.result.current.agents.loaded).toBe(true);
    expect(hook.result.current.locations?.map((loc) => loc.agentDeviceId)).toEqual(['share:a']);
    await hook.unmount();
  });

  it('keeps healthy A@C roster and capabilities untouched across direct A status, control, and disconnect recovery events, and retries a normal locations probe marked dirty by reopen', async () => {
    const routeThroughC = modelCatalogKey('peer-a', 'peer-c')!;
    const h = createDeviceLinkHarness({
      initialState: {
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: ['peer-a'],
      },
      invoke: async (_deviceId, channel, args) => {
        if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL) {
          const req = args[0] as { op?: string; channel?: string };
          if (req.op === 'read' && req.channel === 'maker:list-available-agents') {
            return ['claude-code', 'codex'];
          }
          return sampleCapabilities;
        }
        if (channel === 'maker:list-available-agents') return ['claude-code'];
        return sampleCapabilities;
      },
    });

    const hook = await renderHookFixture(() => ({
      directA: useAvailableAgents('peer-a'),
      routedACAgents: useAvailableAgents(routeThroughC),
      routedACCaps: useAgentCapabilities('claude-code', routeThroughC),
    }));
    await flushMicrotasks();
    expect(hook.result.current.directA.loaded).toBe(false);
    expect(hook.result.current.routedACAgents.loaded).toBe(true);
    expect(hook.result.current.routedACCaps.loading).toBe(false);
    const peerCInvokesBefore = h.invoke.mock.calls.filter(([id]) => id === 'peer-c').length;

    await act(async () => {
      h.emitStatus({ status: 'online', directDataDeviceIds: ['peer-a'] });
      h.emitControlTarget({ deviceId: 'peer-a', enabled: true, disabledControlDeviceIds: [] });
      remoteProjectsStore.setDeviceSessions('peer-a', 'Peer A', []);
      remoteProjectsStore.markDeviceDisconnected('peer-a');
      remoteProjectsStore.setDeviceSessions('peer-a', 'Peer A', []);
    });
    await flushMicrotasks();

    expect(hook.result.current.routedACAgents.loaded).toBe(true);
    expect(hook.result.current.routedACCaps.loading).toBe(false);
    expect(getCachedCapabilities('claude-code', routeThroughC)).not.toBeNull();
    expect(h.invoke.mock.calls.filter(([id]) => id === 'peer-c')).toHaveLength(peerCInvokesBefore);
    await hook.unmount();

    resetControlledModelLocationsForTests();
    let failInitialLocations = true;
    const hLoc = createDeviceLinkHarness({
      initialState: {
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: [],
      },
      invoke: async (_deviceId, channel, args) => {
        if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL && (args[0] as { op?: string })?.op === 'locations') {
          if (failInitialLocations) {
            failInitialLocations = false;
            throw new Error('[DEVICE_LINK_NOT_CONNECTED] transient');
          }
          return { status: 'complete', locations: [{ agentDeviceId: 'share:a', name: 'Share A' }] };
        }
        return sampleCapabilities;
      },
    });
    const locHook = await renderHookFixture(() => useControlledModelLocations('peer-q', 'self'));
    await flushMicrotasks();
    expect(locHook.result.current).toEqual([]);

    const failingNormalProbe = deferred<LinkStatePayload>();
    const retryNormalProbe = deferred<LinkStatePayload>();
    hLoc.getState
      .mockReturnValueOnce(failingNormalProbe.promise)
      .mockReturnValueOnce(retryNormalProbe.promise);

    await act(async () => {
      hLoc.emitPeerReopened('peer-q');
      hLoc.emitPeerReopened('peer-q');
    });
    await act(async () => {
      failingNormalProbe.reject(new Error('[DEVICE_LINK_TIMEOUT] transient probe error'));
    });
    await flushMicrotasks();
    await act(async () => {
      retryNormalProbe.resolve({
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: [],
      });
    });
    await flushMicrotasks();

    expect(locHook.result.current?.map((loc) => loc.agentDeviceId)).toEqual(['share:a']);
    await locHook.unmount();
  });

  it('discards a roster probe that began before PEER_LINK_REOPENED instead of trusting its stopped link status', async () => {
    const h = createDeviceLinkHarness({
      initialState: {
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: [],
      },
      invoke: async (_deviceId, channel) => {
        if (channel === 'maker:list-available-agents') return ['claude-code'];
        return sampleCapabilities;
      },
    });
    const staleProbe = deferred<LinkStatePayload>();
    h.getState.mockReturnValueOnce(staleProbe.promise);

    const hook = await renderHookFixture(() => useAvailableAgents('peer-a'));
    await flushMicrotasks();
    expect(hook.result.current.loaded).toBe(false);

    await act(async () => {
      h.emitPeerReopened('peer-a');
    });
    await act(async () => {
      staleProbe.resolve({
        linkStatus: 'stopped',
        directDataDeviceIds: [],
        disabledControlDeviceIds: ['peer-a'],
        revokedByRemoteDeviceIds: [],
      });
    });
    await flushMicrotasks();

    expect(hook.result.current.loaded).toBe(true);
    expect(hook.result.current.availableVendors.has('cc')).toBe(true);
    await hook.unmount();
  });

  it('retries a locations probe that began before PEER_LINK_REOPENED when its stale result reports the link unavailable', async () => {
    resetControlledModelLocationsForTests();
    let failInitialLocations = true;
    const hLoc = createDeviceLinkHarness({
      initialState: {
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: [],
      },
      invoke: async (_deviceId, channel, args) => {
        if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL && (args[0] as { op?: string })?.op === 'locations') {
          if (failInitialLocations) {
            failInitialLocations = false;
            throw new Error('[DEVICE_LINK_NOT_CONNECTED] transient');
          }
          return { status: 'complete', locations: [{ agentDeviceId: 'share:a', name: 'Share A' }] };
        }
        return sampleCapabilities;
      },
    });
    const locHook = await renderHookFixture(() => useControlledModelLocations('peer-q', 'self'));
    await flushMicrotasks();
    expect(locHook.result.current).toEqual([]);

    const staleProbe = deferred<LinkStatePayload>();
    hLoc.getState.mockReturnValueOnce(staleProbe.promise);
    await act(async () => {
      hLoc.emitPeerReopened('peer-q');
    });
    await act(async () => {
      hLoc.emitPeerReopened('peer-q');
    });
    await act(async () => {
      staleProbe.resolve({
        linkStatus: 'stopped',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: [],
      });
    });
    await flushMicrotasks();

    expect(locHook.result.current?.map((loc) => loc.agentDeviceId)).toEqual(['share:a']);
    await locHook.unmount();
  });

  it('re-probes locations when a dirty reopen lands during a revoked-peer probe that reports access restored', async () => {
    resetControlledModelLocationsForTests();
    const hLoc = createDeviceLinkHarness({
      initialState: {
        linkStatus: 'stopped',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: ['peer-q'],
      },
      invoke: async (_deviceId, channel, args) => {
        if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL && (args[0] as { op?: string })?.op === 'locations') {
          return { status: 'complete', locations: [{ agentDeviceId: 'share:a', name: 'Share A' }] };
        }
        return sampleCapabilities;
      },
    });
    const locHook = await renderHookFixture(() => useControlledModelLocations('peer-q', 'self'));
    await flushMicrotasks();
    expect(locHook.result.current).toEqual([]);

    const restoredProbe = deferred<LinkStatePayload>();
    hLoc.getState
      .mockReturnValueOnce(restoredProbe.promise)
      .mockResolvedValueOnce({
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: [],
      });
    await act(async () => {
      hLoc.emitPeerReopened('peer-q');
    });
    await act(async () => {
      hLoc.emitPeerReopened('peer-q');
    });
    await act(async () => {
      restoredProbe.resolve({
        linkStatus: 'stopped',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: [],
      });
    });
    await flushMicrotasks();

    expect(locHook.result.current?.map((loc) => loc.agentDeviceId)).toEqual(['share:a']);
    await locHook.unmount();
  });

  it('verifies a revoked peer on control re-enable after a reopen arrived while local control was disabled', async () => {
    resetControlledModelLocationsForTests();
    const hLoc = createDeviceLinkHarness({
      initialState: {
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: ['peer-q'],
        revokedByRemoteDeviceIds: ['peer-q'],
      },
      invoke: async (_deviceId, channel, args) => {
        if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL && (args[0] as { op?: string })?.op === 'locations') {
          return { status: 'complete', locations: [{ agentDeviceId: 'share:a', name: 'Share A' }] };
        }
        return sampleCapabilities;
      },
    });
    const locHook = await renderHookFixture(() => useControlledModelLocations('peer-q', 'self'));
    await flushMicrotasks();
    expect(locHook.result.current).toEqual([]);

    await act(async () => {
      hLoc.emitPeerReopened('peer-q');
    });
    await flushMicrotasks();
    hLoc.getState.mockResolvedValue({
      linkStatus: 'online',
      directDataDeviceIds: [],
      disabledControlDeviceIds: [],
      revokedByRemoteDeviceIds: [],
    });
    await act(async () => {
      hLoc.emitControlTarget({ deviceId: 'peer-q', enabled: true, disabledControlDeviceIds: [] });
    });
    await flushMicrotasks();

    expect(locHook.result.current?.map((loc) => loc.agentDeviceId)).toEqual(['share:a']);
    await locHook.unmount();
  });

  it('verifies a revoked peer again when it becomes reachable after the earlier verification was skipped as unreachable', async () => {
    resetControlledModelLocationsForTests();
    const hLoc = createDeviceLinkHarness({
      initialState: {
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: ['peer-q'],
      },
      invoke: async (_deviceId, channel, args) => {
        if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL && (args[0] as { op?: string })?.op === 'locations') {
          return { status: 'complete', locations: [{ agentDeviceId: 'share:a', name: 'Share A' }] };
        }
        return sampleCapabilities;
      },
    });
    const locHook = await renderHookFixture(() => useControlledModelLocations('peer-q', 'self'));
    await flushMicrotasks();
    expect(locHook.result.current).toEqual([]);

    await act(async () => {
      hLoc.emitPresence({ deviceId: 'peer-q', online: false, remoteControlEnabled: true });
    });
    await act(async () => {
      hLoc.emitPeerReopened('peer-q');
    });
    await flushMicrotasks();
    hLoc.getState.mockResolvedValue({
      linkStatus: 'online',
      directDataDeviceIds: [],
      disabledControlDeviceIds: [],
      revokedByRemoteDeviceIds: [],
    });
    await act(async () => {
      hLoc.emitPresence({ deviceId: 'peer-q', online: true, remoteControlEnabled: true });
    });
    await flushMicrotasks();

    expect(locHook.result.current?.map((loc) => loc.agentDeviceId)).toEqual(['share:a']);
    await locHook.unmount();
  });

  it('does not let reconnect or control re-enable join a stale in-flight transport probe', async () => {
    const staleConnecting = deferred<LinkStatePayload>();
    const hReconnect = createDeviceLinkHarness({
      initialState: {
        linkStatus: 'connecting',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: [],
      },
    });
    hReconnect.getState.mockReturnValueOnce(staleConnecting.promise);
    const routedKey = modelCatalogKey('share:a', 'host')!;

    const hookReconnect = await renderHookFixture(() => ({
      routedProviders: providers.useDeviceProviders(routedKey),
      routedCaps: useAgentCapabilities('claude-code', routedKey),
      locations: useControlledModelLocations('host', 'self'),
    }));
    await flushMicrotasks();
    expect(hReconnect.catalogReads()).toHaveLength(0);

    await act(async () => {
      hReconnect.emitStatus({ status: 'online', directDataDeviceIds: [] });
    });
    await flushMicrotasks();
    await act(async () => {
      staleConnecting.resolve({
        linkStatus: 'connecting',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: [],
      });
    });
    await flushMicrotasks();

    expect(hookReconnect.result.current.routedProviders.providers.map((p) => p.id)).toEqual(['shared-a']);
    expect(hookReconnect.result.current.routedCaps.capabilities?.availableModels[0]?.id).toBe('model-1');
    await hookReconnect.unmount();

    resetControlledModelLocationsForTests();
    providers.evictAllDeviceProviders();
    evictAllRemoteCapabilities();
    invalidateModelCatalogTransportProbe();

    const staleDisabled = deferred<LinkStatePayload>();
    const hControl = createDeviceLinkHarness({
      initialState: {
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: ['host'],
        revokedByRemoteDeviceIds: [],
      },
    });
    hControl.getState.mockReturnValueOnce(staleDisabled.promise);

    const hookControl = await renderHookFixture(() => ({
      routedProviders: providers.useDeviceProviders(routedKey),
      locations: useControlledModelLocations('host', 'self'),
    }));
    await flushMicrotasks();
    expect(hControl.catalogReads()).toHaveLength(0);

    await act(async () => {
      hControl.emitControlTarget({ deviceId: 'host', enabled: true, disabledControlDeviceIds: [] });
    });
    await flushMicrotasks();
    await act(async () => {
      staleDisabled.resolve({
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: ['host'],
        revokedByRemoteDeviceIds: [],
      });
    });
    await flushMicrotasks();

    expect(hookControl.result.current.routedProviders.providers.map((p) => p.id)).toEqual(['shared-a']);
    await hookControl.unmount();
  });

  it('invalidates a stale in-flight transport probe from another caller when SharedProviderGroupStatus recovers from needsTransportRecovery', async () => {
    const h = createDeviceLinkHarness({
      initialState: {
        linkStatus: 'connecting',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: [],
      },
      invoke: async (_deviceId, channel, args) => {
        if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL && (args[0] as { op?: string })?.op === 'read') {
          return {
            providers: [{ id: 'p1', groupSize: 2, groupStatus: ['available', 'available'] }],
          };
        }
        return {};
      },
    });
    const groupStatusReads = () => h.catalogReads().filter((call) => {
      const req = (call[2] as [{ args?: Array<Record<string, unknown>> }])[0];
      return req?.args?.[0]?.[PROVIDER_SHARE_GROUP_STATUS_REQUEST] === true;
    });
    const routedKey = modelCatalogKey('provider-share:s1', 'host')!;

    const entry = await renderElement(
      createElement(I18nextProvider, {
        i18n,
        children: createElement(SharedProviderGroupStatus, {
          deviceId: routedKey,
          providerId: 'p1',
          initialSize: 2,
          compact: true,
        }),
      }),
    );
    await flushMicrotasks();
    expect(groupStatusReads()).toHaveLength(0);

    const staleProbe = deferred<LinkStatePayload>();
    h.getState.mockReturnValueOnce(staleProbe.promise);
    const otherCaller = await renderHookFixture(() => providers.useDeviceProviders(routedKey));
    await flushMicrotasks();

    await act(async () => {
      h.emitStatus({ status: 'online', directDataDeviceIds: [] });
    });
    await flushMicrotasks();
    await act(async () => {
      staleProbe.resolve({
        linkStatus: 'connecting',
        directDataDeviceIds: [],
        disabledControlDeviceIds: [],
        revokedByRemoteDeviceIds: [],
      });
    });
    await flushMicrotasks();

    expect(groupStatusReads()).toHaveLength(1);
    expect(entry.container.querySelector('[role="status"]')?.textContent).toBe('2 台中有 2 台可接任务');
    await otherCaller.unmount();
    await unmountElement(entry);

    providers.evictAllDeviceProviders();
    invalidateModelCatalogTransportProbe();
    h.invoke.mockClear();
    h.emitControlTarget({ deviceId: 'host', enabled: false, disabledControlDeviceIds: ['host'] });

    const entryControl = await renderElement(
      createElement(I18nextProvider, {
        i18n,
        children: createElement(SharedProviderGroupStatus, {
          deviceId: routedKey,
          providerId: 'p1',
          initialSize: 2,
          compact: true,
        }),
      }),
    );
    await flushMicrotasks();
    expect(groupStatusReads()).toHaveLength(0);

    const staleControl = deferred<LinkStatePayload>();
    h.getState.mockReturnValueOnce(staleControl.promise);
    const otherControlCaller = await renderHookFixture(() => providers.useDeviceProviders(routedKey));
    await flushMicrotasks();

    await act(async () => {
      h.emitControlTarget({ deviceId: 'host', enabled: true, disabledControlDeviceIds: [] });
    });
    await flushMicrotasks();
    await act(async () => {
      staleControl.resolve({
        linkStatus: 'online',
        directDataDeviceIds: [],
        disabledControlDeviceIds: ['host'],
        revokedByRemoteDeviceIds: [],
      });
    });
    await flushMicrotasks();

    expect(groupStatusReads()).toHaveLength(1);
    expect(entryControl.container.querySelector('[role="status"]')?.textContent).toBe('2 台中有 2 台可接任务');
    await otherControlCaller.unmount();
    await unmountElement(entryControl);
  });
});
