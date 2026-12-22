// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { createInstance } from 'i18next';
import { createElement, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isProviderAccessDeniedError, sharedTaskHostPeer } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import {
  resetDeviceModelGroupsForTests,
  useDeviceModelGroups,
} from '@/features/model-groups/remoteModelGroups';
import { SharedProviderGroupStatus } from '@/features/provider-share/SharedProviderGroupStatus';
import {
  evictAllRemoteCapabilities,
  evictDeviceCapabilities,
  getCachedCapabilities,
  prefetchDeviceCapabilities,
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
import {
  resetCodexContextWindowProbesForTests,
  useCodexContextWindow,
} from '@/hooks/useCodexContextWindow';
import * as providers from '@/hooks/useDeviceProviders';
import { useDevicesProviders } from '@/hooks/useDevicesProviders';
import {
  evictDeviceGitSafetySettings,
  useGitSafetyAutoSnapshotEnabledForDevice,
} from '@/hooks/useGitSafetySettings';
import {
  resetPluginEnginesStoreForTests,
  useDevicesPluginEngines,
  useRemotePluginEngines,
} from '@/hooks/usePluginEngines';
import zhCN from '@/i18n/locales/zh-CN/common.json';
import {
  invokeModelCatalog,
  MODEL_CATALOG_TARGET_NOT_CONNECTED,
  MODEL_CATALOG_TARGET_REVOKED,
} from '@/lib/invokeModelCatalog';
import { refreshRemoteCatalogSnapshot } from '@/lib/remoteCatalogSnapshot';
import {
  requestRemoteDeviceProviderModelsAutoRefresh,
  resetRemoteDeviceProviderModelsAutoRefresh,
} from '@/lib/remoteProviderModelAutoRefresh';
import { CONTROLLED_MODEL_CATALOG_CHANNEL, modelCatalogKey } from '../../shared/controlledModelCatalog';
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

async function renderHookFixture<T, P = void>(
  hook: (props: P) => T,
  initialProps?: P,
): Promise<{
  result: { readonly current: T };
  rerender: (nextProps: P) => Promise<void>;
  unmount: () => Promise<void>;
}> {
  let current!: T;
  let activeProps = initialProps as P;
  function HookProbe() {
    current = hook(activeProps);
    return null;
  }
  const entry = await renderElement(createElement(HookProbe));
  return {
    result: { get current() { return current; } },
    rerender: async (nextProps: P) => {
      activeProps = nextProps;
      await act(async () => { entry.root.render(createElement(HookProbe)); });
    },
    unmount: () => unmountElement(entry),
  };
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  });
}

type LinkStatePayload = {
  linkStatus: 'stopped' | 'connecting' | 'online';
  directDataDeviceIds?: string[];
  disabledControlDeviceIds?: string[];
  revokedByRemoteDeviceIds?: string[];
};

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

function createRevokedHarness(options?: {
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
  const statusListeners = new Set<(payload: { status: 'stopped' | 'connecting' | 'online'; directDataDeviceIds?: string[] }) => void>();
  const presenceListeners = new Set<(payload: { deviceId: string; online: boolean; remoteControlEnabled: boolean }) => void>();
  const controlListeners = new Set<(payload: { deviceId: string; enabled: boolean; disabledControlDeviceIds: string[] }) => void>();
  const peerReopenedListeners = new Set<(payload: { deviceId: string }) => void>();
  const accessRevokedListeners = new Set<(payload: { deviceId: string }) => void>();

  const invoke = vi.fn(
    options?.invoke
      ?? (async (deviceId: string, channel: string, args: unknown[]) => {
        if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL) {
          const request = args[0] as { op?: string; channel?: string; agentDeviceId?: string } | undefined;
          if (request?.op === 'locations') {
            return { status: 'complete', locations: [{ agentDeviceId: 'share:a', name: 'Share A' }] };
          }
          if (request?.op === 'read') {
            if (request.channel === 'maker:list-available-agents') return ['claude-code', 'codex'];
            if (request.channel === PLUGIN_ENGINES_INVOKE.LIST) return [samplePluginEngine];
            if (request.channel === 'maker:provider:list') return { providers: [sampleProvider(`routed-${request.agentDeviceId}`)] };
            return sampleCapabilities;
          }
        }
        if (channel === 'maker:list-available-agents') return ['claude-code'];
        if (channel === PLUGIN_ENGINES_INVOKE.LIST) return [samplePluginEngine];
        if (channel === 'maker:provider:list') return { providers: [sampleProvider(`prov-${deviceId}`)] };
        if (channel === 'model-groups:get') return { routes: [{ id: 'daily', name: 'Daily', strategy: 'order', candidates: [] }] };
        if (channel === 'maker:git-safety:get') {
          return { mode: 'all-projects', autoSnapshotEnabled: true, autoInitProjectGit: false, isCustomized: false, defaultAutoSnapshotEnabled: true };
        }
        if (channel === 'maker:model-context-limit:get') {
          return { codexContext: { contextWindow: 200_000, source: 'model', pendingApply: false } };
        }
        return sampleCapabilities;
      }),
  );

  const getState = vi.fn<() => Promise<LinkStatePayload>>(async () => ({
    ...state,
    directDataDeviceIds: [...(state.directDataDeviceIds ?? [])],
    disabledControlDeviceIds: [...(state.disabledControlDeviceIds ?? [])],
    revokedByRemoteDeviceIds: [...(state.revokedByRemoteDeviceIds ?? [])],
  }));

  const deviceLink = {
    invoke,
    ...(options?.omitGetState ? {} : { getState }),
    onStatusChanged: (cb: (payload: { status: 'stopped' | 'connecting' | 'online'; directDataDeviceIds?: string[] }) => void) => {
      statusListeners.add(cb);
      return () => { statusListeners.delete(cb); };
    },
    onPresenceChanged: (cb: (payload: { deviceId: string; online: boolean; remoteControlEnabled: boolean }) => void) => {
      presenceListeners.add(cb);
      return () => { presenceListeners.delete(cb); };
    },
    onControlTargetChanged: (cb: (payload: { deviceId: string; enabled: boolean; disabledControlDeviceIds: string[] }) => void) => {
      controlListeners.add(cb);
      return () => { controlListeners.delete(cb); };
    },
    onPeerLinkReopened: (cb: (payload: { deviceId: string }) => void) => {
      peerReopenedListeners.add(cb);
      return () => { peerReopenedListeners.delete(cb); };
    },
    onAccessRevoked: (cb: (payload: { deviceId: string }) => void) => {
      accessRevokedListeners.add(cb);
      return () => { accessRevokedListeners.delete(cb); };
    },
    onPeerLinkReset: () => () => {},
    onRemotePush: () => () => {},
    onOwnershipChanged: () => () => {},
  };

  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      deviceLink,
      maker: {
        gitSafetyGet: vi.fn(async () => ({ mode: 'off', autoSnapshotEnabled: false, autoInitProjectGit: false, isCustomized: false, defaultAutoSnapshotEnabled: false })),
      },
    },
  });

  return {
    deviceLink,
    invoke,
    getState,
    setState: (next: LinkStatePayload) => { state = next; },
    emitStatus: (payload: { status: 'stopped' | 'connecting' | 'online'; directDataDeviceIds?: string[] }) => {
      state = { ...state, linkStatus: payload.status, directDataDeviceIds: payload.directDataDeviceIds ?? [] };
      for (const listener of [...statusListeners]) listener(payload);
    },
    emitPresence: (payload: { deviceId: string; online: boolean; remoteControlEnabled: boolean }) => {
      for (const listener of [...presenceListeners]) listener(payload);
    },
    emitPeerReopened: (deviceId: string) => {
      for (const listener of [...peerReopenedListeners]) listener({ deviceId });
    },
    emitAccessRevoked: (deviceId: string) => {
      state = {
        ...state,
        revokedByRemoteDeviceIds: [...new Set([...(state.revokedByRemoteDeviceIds ?? []), deviceId])],
      };
      for (const listener of [...accessRevokedListeners]) listener({ deviceId });
    },
  };
}

const i18n = createInstance();

beforeEach(async () => {
  providers.evictAllDeviceProviders();
  evictAllRemoteCapabilities();
  resetControlledModelLocationsForTests();
  resetPluginEnginesStoreForTests();
  __resetAvailableAgentsCacheForTest();
  resetDeviceModelGroupsForTests();
  resetCodexContextWindowProbesForTests();
  resetRemoteDeviceProviderModelsAutoRefresh();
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
  resetDeviceModelGroupsForTests();
  resetCodexContextWindowProbesForTests();
  resetRemoteDeviceProviderModelsAutoRefresh();
  evictDeviceGitSafetySettings('revoked-peer');
  remoteProjectsStore.clear();
  revokedDevicesStore.clearAll();
  vi.useRealTimers();
});

describe('revoked peer model-catalog fail-fast gating and recovery', () => {
  it('reduces 10 revoked peers under idsKey jitter, remount, and focus from N*M invokes to 0 while preserving exact error copy and 0-delay recovery', async () => {
    const revokedIds = Array.from({ length: 10 }, (_, idx) => `revoked-${idx}`);
    for (const id of revokedIds) revokedDevicesStore.markRevoked(id);
    const h = createRevokedHarness({
      initialState: { linkStatus: 'online', revokedByRemoteDeviceIds: revokedIds },
    });

    const first = await renderHookFixture(
      (ids: string[]) => useDevicesProviders(ids),
      [...revokedIds, 'healthy-a'],
    );
    await flushMicrotasks();

    await first.rerender([...revokedIds, 'healthy-a', 'healthy-b']);
    await flushMicrotasks();
    await first.rerender([...revokedIds, 'healthy-a']);
    await flushMicrotasks();
    await first.rerender([...revokedIds, 'healthy-a', 'healthy-c']);
    await flushMicrotasks();
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await flushMicrotasks();

    const singleHook = await renderHookFixture(() => providers.useDeviceProviders('revoked-0'));
    await flushMicrotasks();
    expect(singleHook.result.current.error).toBe(MODEL_CATALOG_TARGET_REVOKED);
    expect(isProviderAccessDeniedError(new Error(singleHook.result.current.error ?? ''))).toBe(true);
    expect(first.result.current.get('revoked-0')?.error).toBe(MODEL_CATALOG_TARGET_REVOKED);
    expect(first.result.current.get('healthy-a')?.providers[0]?.id).toBe('prov-healthy-a');
    await first.unmount();

    const remounted = await renderHookFixture(
      (ids: string[]) => useDevicesProviders(ids),
      [...revokedIds, 'healthy-a'],
    );
    await flushMicrotasks();
    const revokedInvokes = h.invoke.mock.calls.filter(([deviceId]) => revokedIds.includes(deviceId));
    expect(revokedInvokes).toHaveLength(0);

    h.setState({ linkStatus: 'online', revokedByRemoteDeviceIds: revokedIds.slice(1) });
    let restored!: providers.DeviceProvidersPayload | null;
    await act(async () => {
      revokedDevicesStore.clearRevoked('revoked-0');
      restored = await providers.prefetchDeviceProviders('revoked-0');
    });
    await flushMicrotasks();
    expect(restored?.providers[0]?.id).toBe('prov-revoked-0');
    expect(remounted.result.current.get('revoked-0')?.providers[0]?.id).toBe('prov-revoked-0');
    expect(singleHook.result.current.error).toBeNull();
  });

  it('blocks all sibling model-catalog callers in a secondary/reloaded window when getState reports revokedByRemoteDeviceIds', async () => {
    vi.useFakeTimers();
    const peer = 'revoked-peer';
    const h = createRevokedHarness({
      initialState: { linkStatus: 'online', revokedByRemoteDeviceIds: [peer] },
    });

    const hook = await renderHookFixture(() => ({
      providers: providers.useDeviceProviders(peer),
      caps: useAgentCapabilities('claude-code', peer),
      pluginSingle: useRemotePluginEngines(peer, true, true),
      pluginMulti: useDevicesPluginEngines([peer], false),
      groups: useDeviceModelGroups(peer, true),
      agents: useAvailableAgents(peer),
      locations: useControlledModelLocations(peer, 'self'),
      gitSafety: useGitSafetyAutoSnapshotEnabledForDevice(peer),
      codexCtx: useCodexContextWindow({
        enabled: true,
        deviceId: peer,
        providerId: 'xd',
        modelId: 'gpt',
        sessionId: 's1',
      }),
    }));
    await act(async () => {
      hook.result.current.pluginMulti.read(peer);
      render(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(SharedProviderGroupStatus, {
            deviceId: peer,
            providerId: 'anthropic',
            initialSize: 2,
            compact: false,
          }),
        ),
      );
    });
    await flushMicrotasks();

    await expect(requestRemoteDeviceProviderModelsAutoRefresh(peer)).resolves.toBe(false);
    await expect(
      invokeModelCatalog(h.deviceLink, peer, 'maker:get-capabilities', ['claude-code']),
    ).rejects.toThrow(MODEL_CATALOG_TARGET_REVOKED);
    await expect(
      invokeModelCatalog(h.deviceLink, peer, 'maker:provider:list', []),
    ).rejects.toThrow(MODEL_CATALOG_TARGET_REVOKED);

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(60_000);
    });
    await flushMicrotasks();

    expect(h.invoke).not.toHaveBeenCalled();
    expect(hook.result.current.providers.error).toBe(MODEL_CATALOG_TARGET_REVOKED);
    expect(hook.result.current.caps.error).toBe(MODEL_CATALOG_TARGET_REVOKED);
    expect(hook.result.current.groups.settled).toBe(true);
    expect(hook.result.current.pluginSingle.settled).toBe(true);
    expect(hook.result.current.codexCtx).toBeNull();
    expect(hook.result.current.gitSafety).toBe(false);
  });

  it('blocks direct and task-routed targets without getState via revokedDevicesStore while keeping share:* and scoped peers unaffected', async () => {
    const h = createRevokedHarness({ omitGetState: true });
    revokedDevicesStore.markRevoked('revoked-host');
    const routedThroughRevoked = modelCatalogKey('share:a', 'revoked-host')!;

    await expect(providers.prefetchDeviceProviders('revoked-host')).resolves.toBeNull();
    await expect(providers.prefetchDeviceProviders(routedThroughRevoked)).resolves.toBeNull();
    await expect(
      invokeModelCatalog(h.deviceLink, 'revoked-host', 'maker:provider:list', []),
    ).rejects.toThrow(MODEL_CATALOG_TARGET_REVOKED);
    expect(h.invoke).not.toHaveBeenCalled();

    const scopedPeer = sharedTaskHostPeer('task-share-1', 'revoked-host');
    revokedDevicesStore.markRevoked('share:direct');
    revokedDevicesStore.markRevoked(scopedPeer);
    const shareRes = await providers.prefetchDeviceProviders('share:direct');
    const scopedRes = await invokeModelCatalog(h.deviceLink, scopedPeer, 'maker:provider:list', []);
    expect(shareRes?.providers[0]?.id).toBe('prov-share:direct');
    expect((scopedRes as { providers: ProviderView[] }).providers[0]?.id).toBe(`prov-${scopedPeer}`);
  });

  it('isolates fault radius so revoking peer-a never poisons routed catalog peer-a@peer-b on healthy host peer-b', async () => {
    const h = createRevokedHarness();
    const routedKey = modelCatalogKey('peer-a', 'peer-b')!;
    const hook = await renderHookFixture(() => ({
      directA: providers.useDeviceProviders('peer-a'),
      directACaps: useAgentCapabilities('claude-code', 'peer-a'),
      routedAB: providers.useDeviceProviders(routedKey),
      routedABCaps: useAgentCapabilities('claude-code', routedKey),
    }));
    await flushMicrotasks();
    expect(hook.result.current.directA.providers[0]?.id).toBe('prov-peer-a');
    expect(hook.result.current.routedAB.providers[0]?.id).toBe('routed-peer-a');

    h.invoke.mockClear();
    h.setState({ linkStatus: 'online', revokedByRemoteDeviceIds: ['peer-a'] });
    revokedDevicesStore.markRevoked('peer-a');
    await act(async () => {
      providers.evictDeviceProviders('peer-a', {
        keepIdle: true,
        error: MODEL_CATALOG_TARGET_REVOKED,
        routedScope: 'task-only',
      });
      evictDeviceCapabilities('peer-a', {
        keepIdle: true,
        error: MODEL_CATALOG_TARGET_REVOKED,
        routedScope: 'task-only',
      });
    });
    await flushMicrotasks();

    expect(hook.result.current.directA.error).toBe(MODEL_CATALOG_TARGET_REVOKED);
    expect(hook.result.current.directACaps.error).toBe(MODEL_CATALOG_TARGET_REVOKED);
    expect(hook.result.current.routedAB.error).toBeNull();
    expect(hook.result.current.routedAB.providers[0]?.id).toBe('routed-peer-a');
    expect(getCachedCapabilities('claude-code', routedKey)).not.toBeNull();

    await act(async () => {
      await refreshRemoteCatalogSnapshot('peer-a');
    });
    await flushMicrotasks();
    expect(h.invoke.mock.calls.filter(([deviceId]) => deviceId === 'peer-a')).toHaveLength(0);
    expect(h.invoke.mock.calls.filter(([deviceId]) => deviceId === 'peer-b').length).toBeGreaterThan(0);
    expect(hook.result.current.routedAB.error).toBeNull();
    expect(hook.result.current.routedAB.providers[0]?.id).toBe('routed-peer-a');
  });

  it('does not mark healthy host peer-b revoked in useAvailableAgents when routed source peer-a@peer-b returns ACCESS_REVOKED', async () => {
    const revokedSourceRoute = modelCatalogKey('peer-a', 'peer-b')!;
    const healthySourceRoute = modelCatalogKey('peer-c', 'peer-b')!;
    createRevokedHarness({
      initialState: { linkStatus: 'online', revokedByRemoteDeviceIds: [] },
      invoke: async (deviceId, channel, args) => {
        if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL) {
          const req = args[0] as { op?: string; channel?: string; agentDeviceId?: string };
          if (req?.op === 'read' && req.channel === 'maker:list-available-agents') {
            if (req.agentDeviceId === 'peer-a') {
              throw new Error('[DEVICE_LINK_ACCESS_REVOKED] The model computer has revoked access from the task computer');
            }
            return ['claude-code', 'codex'];
          }
        }
        if (deviceId === 'peer-b' && channel === 'maker:list-available-agents') {
          return ['claude-code'];
        }
        return sampleCapabilities;
      },
    });

    const failingRoute = await renderHookFixture(() => useAvailableAgents(revokedSourceRoute));
    await flushMicrotasks();
    expect(failingRoute.result.current.loaded).toBe(false);

    const healthyHost = await renderHookFixture(() => ({
      directB: useAvailableAgents('peer-b'),
      routedCB: useAvailableAgents(healthySourceRoute),
    }));
    await flushMicrotasks();
    expect(healthyHost.result.current.directB.loaded).toBe(true);
    expect(healthyHost.result.current.directB.availableVendors.has('cc')).toBe(true);
    expect(healthyHost.result.current.routedCB.loaded).toBe(true);
    expect(healthyHost.result.current.routedCB.availableVendors.has('codex')).toBe(true);
  });

  it('recovers standalone useControlledModelLocations and useAvailableAgents via getState without blind reopen on inbound reverse links', async () => {
    const h = createRevokedHarness({
      initialState: { linkStatus: 'online', revokedByRemoteDeviceIds: ['peer-a'] },
    });
    const hook = await renderHookFixture(() => ({
      locations: useControlledModelLocations('peer-a', 'self'),
      agents: useAvailableAgents('peer-a'),
    }));
    await flushMicrotasks();
    expect(h.invoke).not.toHaveBeenCalled();
    expect(hook.result.current.locations).toEqual([]);
    expect(hook.result.current.agents.loaded).toBe(false);

    await act(async () => {
      h.emitPeerReopened('peer-a');
      window.dispatchEvent(new Event('focus'));
    });
    await flushMicrotasks();
    expect(h.invoke).not.toHaveBeenCalled();

    h.setState({ linkStatus: 'online', revokedByRemoteDeviceIds: [] });
    await act(async () => {
      h.emitPeerReopened('peer-a');
    });
    await flushMicrotasks();
    expect(hook.result.current.locations?.map((loc) => loc.agentDeviceId)).toEqual(['share:a']);
    expect(hook.result.current.agents.loaded).toBe(true);
    expect(hook.result.current.agents.availableVendors.has('cc')).toBe(true);
  });

  it('cancels catalogRecovery retries upon revocation and clears revocation across owner generation switches', async () => {
    vi.useFakeTimers();
    const h = createRevokedHarness();
    h.invoke.mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT] timed out'));
    const hook = await renderHookFixture(() => providers.useDeviceProviders('peer-a'));
    await flushMicrotasks();
    expect(h.invoke).toHaveBeenCalledTimes(1);

    h.invoke.mockClear();
    h.setState({ linkStatus: 'online', revokedByRemoteDeviceIds: ['peer-a'] });
    revokedDevicesStore.markRevoked('peer-a');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
      window.dispatchEvent(new Event('online'));
      window.dispatchEvent(new Event('focus'));
    });
    await flushMicrotasks();
    expect(h.invoke).not.toHaveBeenCalled();

    h.setState({ linkStatus: 'online', revokedByRemoteDeviceIds: [] });
    await act(async () => {
      setDataOwnerGeneration('owner-2', 2);
    });
    expect(revokedDevicesStore.has('peer-a')).toBe(false);
    let restored!: providers.DeviceProvidersPayload | null;
    await act(async () => {
      restored = await providers.prefetchDeviceProviders('peer-a');
    });
    expect(restored?.providers[0]?.id).toBe('prov-peer-a');
    await hook.unmount();
  });

  it('aborts invokeModelCatalog without dispatching link.invoke when DataOwnerGeneration switches during an in-flight getState probe', async () => {
    let resolveState!: (value: LinkStatePayload) => void;
    const pendingState = new Promise<LinkStatePayload>((resolve) => {
      resolveState = resolve;
    });
    const h = createRevokedHarness();
    h.getState.mockReturnValueOnce(pendingState);

    const request = invokeModelCatalog(h.deviceLink, 'peer-a', 'maker:provider:list', []);
    await flushMicrotasks();
    expect(h.getState).toHaveBeenCalledTimes(1);
    expect(h.invoke).not.toHaveBeenCalled();

    setDataOwnerGeneration('owner-2', 2);
    resolveState({ linkStatus: 'online', revokedByRemoteDeviceIds: [] });

    await expect(request).rejects.toThrow(MODEL_CATALOG_TARGET_NOT_CONNECTED);
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it('keeps queued A@B refresh completing without stalling in loading when task-only eviction runs for revoked peer A, while invalidating B@A', async () => {
    const routeAB = modelCatalogKey('peer-a', 'peer-b')!;
    const routeBA = modelCatalogKey('peer-b', 'peer-a')!;
    let releaseFirstAB!: () => void;
    const firstABGate = new Promise<void>((resolve) => { releaseFirstAB = resolve; });
    let releaseFirstBA!: () => void;
    const firstBAGate = new Promise<void>((resolve) => { releaseFirstBA = resolve; });
    let holdRefresh = false;
    let abProviderReads = 0;
    let baProviderReads = 0;

    const h = createRevokedHarness({
      invoke: async (deviceId, channel, args) => {
        if (channel !== CONTROLLED_MODEL_CATALOG_CHANNEL) throw new Error('unexpected channel');
        const req = args[0] as { op?: string; channel?: string; agentDeviceId?: string };
        if (deviceId === 'peer-b' && req.agentDeviceId === 'peer-a') {
          if (req.channel === 'maker:provider:list') {
            abProviderReads += 1;
            const readNum = abProviderReads;
            if (holdRefresh && readNum === 2) await firstABGate;
            return { providers: [sampleProvider(`routed-ab-v${readNum}`)] };
          }
          return sampleCapabilities;
        }
        if (deviceId === 'peer-a' && req.agentDeviceId === 'peer-b') {
          if (req.channel === 'maker:provider:list') {
            baProviderReads += 1;
            const readNum = baProviderReads;
            if (holdRefresh && readNum === 2) await firstBAGate;
            return { providers: [sampleProvider(`routed-ba-v${readNum}`)] };
          }
          return sampleCapabilities;
        }
        return sampleCapabilities;
      },
    });

    const hook = await renderHookFixture(() => ({
      routedAB: providers.useDeviceProviders(routeAB),
      routedBA: providers.useDeviceProviders(routeBA),
    }));
    await flushMicrotasks();
    expect(abProviderReads).toBe(1);
    expect(baProviderReads).toBe(1);

    holdRefresh = true;
    let firstAB!: Promise<void>;
    let queuedAB!: Promise<void>;
    let firstBA!: Promise<void>;
    let queuedBA!: Promise<void>;
    await act(async () => {
      firstAB = refreshRemoteCatalogSnapshot(routeAB);
      firstBA = refreshRemoteCatalogSnapshot(routeBA);
    });
    await flushMicrotasks();
    expect(abProviderReads).toBe(2);
    expect(baProviderReads).toBe(2);
    await act(async () => {
      queuedAB = refreshRemoteCatalogSnapshot(routeAB);
      queuedBA = refreshRemoteCatalogSnapshot(routeBA);
    });
    await flushMicrotasks();

    h.setState({ linkStatus: 'online', revokedByRemoteDeviceIds: ['peer-a'] });
    await act(async () => {
      revokedDevicesStore.markRevoked('peer-a');
      providers.evictDeviceProviders('peer-a', {
        keepIdle: true,
        error: MODEL_CATALOG_TARGET_REVOKED,
        routedScope: 'task-only',
      });
      evictDeviceCapabilities('peer-a', {
        keepIdle: true,
        error: MODEL_CATALOG_TARGET_REVOKED,
        routedScope: 'task-only',
      });
    });

    await act(async () => {
      releaseFirstAB();
      releaseFirstBA();
      await Promise.all([firstAB, queuedAB, firstBA, queuedBA]);
    });
    await flushMicrotasks();

    expect(abProviderReads).toBe(3);
    expect(hook.result.current.routedAB.loading).toBe(false);
    expect(hook.result.current.routedAB.error).toBeNull();
    expect(hook.result.current.routedAB.providers[0]?.id).toBe('routed-ab-v3');

    expect(baProviderReads).toBe(2);
    expect(hook.result.current.routedBA.loading).toBe(false);
    expect(hook.result.current.routedBA.error).toBe(MODEL_CATALOG_TARGET_REVOKED);
  });

  it('ignores late in-flight SharedProviderGroupStatus replies after revocation without restarting polling, and recovers cleanly once restored', async () => {
    vi.useFakeTimers();
    let resolveInFlight!: (value: unknown) => void;
    const firstReply = new Promise<unknown>((resolve) => { resolveInFlight = resolve; });
    let invokeCount = 0;
    const healthyPayload = { providers: [{ id: 'anthropic', groupSize: 2, groupStatus: ['available', 'available'] }] };
    const h = createRevokedHarness({
      initialState: { linkStatus: 'online', revokedByRemoteDeviceIds: [] },
      invoke: async () => {
        invokeCount += 1;
        return invokeCount === 1 ? firstReply : healthyPayload;
      },
    });

    await act(async () => {
      render(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(SharedProviderGroupStatus, {
            deviceId: 'peer-a',
            providerId: 'anthropic',
            initialSize: 2,
            compact: false,
          }),
        ),
      );
    });
    await flushMicrotasks();
    expect(invokeCount).toBe(1);

    await act(async () => {
      h.emitAccessRevoked('peer-a');
      revokedDevicesStore.markRevoked('peer-a');
    });
    await flushMicrotasks();
    expect(screen.getByRole('status').textContent).toBe('电脑状态读取失败，请刷新重试');

    await act(async () => {
      resolveInFlight(healthyPayload);
      await vi.advanceTimersByTimeAsync(60_000);
    });
    await flushMicrotasks();
    expect(invokeCount).toBe(1);
    expect(screen.getByRole('status').textContent).toBe('电脑状态读取失败，请刷新重试');

    h.setState({ linkStatus: 'online', revokedByRemoteDeviceIds: [] });
    await act(async () => {
      revokedDevicesStore.clearRevoked('peer-a');
    });
    await flushMicrotasks();
    expect(invokeCount).toBe(2);
    expect(screen.getByRole('status').textContent).toBe('2 台中有 2 台可接任务');
  });
});
