// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers/registry';
import { GOOGLE_GEMINI_MARK_DATA_URL } from '@cindy/maker-shared/branding';
import { MODEL_FAVORITES_GET, PROVIDER_GROUP_REMOTE_CHANNEL } from '@cindy/device-link';

const h = vi.hoisted(() => {
  const invoke = vi.fn();
  const subscribe = vi.fn();
  const unsubscribe = vi.fn();
  const actions = { invoke, subscribe, unsubscribe };
  return {
    asyncStore: new Map<string, string>(),
    invoke,
    status: 'online' as string,
    connectionEpoch: 1,
    appState: 'active' as string,
    changed: new Set<(deviceId: string) => void>(),
    favoritesChanged: new Set<(deviceId: string) => void>(),
    appListeners: new Set<(state: string) => void>(),
    subscribe,
    unsubscribe,
    actions,
  };
});

vi.mock('react-native', () => ({
  AppState: {
    get currentState() {
      return h.appState;
    },
    addEventListener: (_name: string, listener: (state: string) => void) => {
      h.appListeners.add(listener);
      return { remove: () => h.appListeners.delete(listener) };
    },
  },
}));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => h.asyncStore.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { h.asyncStore.set(key, value); }),
    removeItem: vi.fn(async (key: string) => { h.asyncStore.delete(key); }),
    getAllKeys: vi.fn(async () => [...h.asyncStore.keys()]),
  },
}));

vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({
    invoke: h.invoke,
    status: h.status,
    connectionEpoch: h.connectionEpoch,
  }),
  subscribeRemoteSubscriptionAccountsChanged: (cb: (deviceId: string) => void) => {
    h.changed.add(cb);
    return () => h.changed.delete(cb);
  },
  subscribeRemoteFavoritesChanged: (cb: (deviceId: string) => void) => {
    h.favoritesChanged.add(cb);
    return () => h.favoritesChanged.delete(cb);
  },
}));

vi.mock('@/device-link/deviceLinkStateStore', () => ({
  useDeviceLinkPeerConnection: () => ({
    connectionEpoch: h.connectionEpoch,
    status: h.status,
  }),
  useDeviceLinkPeerRecovery: () => ({
    connectionEpoch: h.connectionEpoch,
    status: h.status,
    recovering: false,
  }),
}));

vi.mock('@/device-link/useDeviceLinkActions', () => ({
  useDeviceLinkActions: () => h.actions,
}));

vi.mock('@/device-link/focusedTopicSubscription', () => ({
  startFocusedTopicSubscription: () => () => undefined,
}));

vi.mock('@/device-link/unresponsiveDevicesStore', () => ({
  useUnresponsiveDevices: () => new Set<string>(),
}));

import { __testing as authOwnerTesting, getMobileAuthOwner, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import {
  clearAllDeviceModelMeta,
  fetchDeviceApiKeyStatus,
  fetchDeviceModelPricing,
  getCachedDeviceApiKeyStatus,
  getCachedDeviceModelPricing,
  hasLiveDeviceApiKeyStatus,
  hasLiveDeviceModelPricing,
} from '@/device-link/deviceModelMetaCache';
import {
  clearAllProviderShareCatalogs,
  getCachedProviderShareCatalogs,
  isProviderShareCatalogComplete,
  refreshProviderShareCatalogs,
} from '@/device-link/providerShareCatalogCache';
import {
  getSelfHostedRelayRouteGeneration,
  setActiveSelfHostedRelay,
} from '@/device-link/selfHostedRelayRouting';
import {
  buildAgentCapabilitiesCacheKey,
  commitAgentCapabilities,
  getAgentCapabilitiesGeneration,
  getCachedAgentCapabilities,
  isAgentCapabilitiesFresh,
  markAgentCapabilitiesStaleForDevice,
  resetAgentCapabilitiesCache,
  subscribeAgentCapabilities,
} from '@/session/agentCapabilitiesCache';
import { normalizeMobileAgentCapabilities } from '@/session/agentCapabilities';
import { loadMobileAgentCapabilities } from '@/session/loadMobileAgentCapabilities';
import {
  cachedHostModelGroupsPayload,
  clearHostModelGroupsCache,
  readHostModelGroups,
} from '@/session/hostModelGroups';
import {
  activateColdStartScope,
  coldStartRelayKey,
  flushColdStartCache,
  installColdStartStorage,
} from '@/session/mobileColdStartCache';
import {
  clearMobileModelPreferencesMemory,
  hydrateMobileModelPreferences,
  useMobileModelPreferences,
} from '@/session/mobileModelPreferences';
import {
  activateModelQuotaScope,
  clearModelQuotaAccount,
  flushModelQuotaCache,
  getCachedModelQuota,
  getCachedPluginEngineUsage,
  getCachedRouteQuotaSamples,
  getCachedSubscriptionPool,
  installModelQuotaStorage,
  invalidateModelQuotaCacheForDevice,
  MODEL_QUOTA_SWR_TTL_MS,
  putCachedModelQuota,
  putCachedPluginEngineUsage,
  putCachedRouteQuotaSamples,
  resetMobileModelQuotaCacheForTests,
  ROUTE_QUOTA_SWR_TTL_MS,
  type CachedQuotaValue,
} from '@/session/mobileModelQuotaCache';
import {
  cacheNewSessionHostDefaults,
  clearNewSessionHostDefaults,
  getNewSessionHostDefaults,
  rememberNewSessionHostModelGroup,
} from '@/session/newSessionHostDefaultsCache';
import {
  clearPluginEngineCache,
  getCachedControlledPluginEngines,
  getCachedPluginEngines,
  loadControlledPluginEngineLocations,
  loadControlledPluginEngines,
  loadPluginEngines,
  normalizePluginEngines,
  pluginUsageReader,
  setCachedPluginEngines,
  type MobilePluginEngine,
} from '@/session/pluginEngines';
import { useBalancePools, useMixedBalanceSnapshot } from '@/session/useMobileMixedBalances';
import { useMobileModelQuotas } from '@/session/useMobileModelQuotas';
import {
  clearRemoteMobileFavoritesCache,
  useRemoteMobileFavorites,
} from '@/session/useRemoteMobileFavorites';
import {
  clearSessionProviderGroupCache,
  useSessionProviderGroup,
} from '@/session/useSessionProviderGroup';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const FAKE_SECRET_VALUE = ['sk', 'fixture', 'redaction', 'probe', '1234567890'].join('-');
const FAKE_BEARER_VALUE = ['Bearer', 'fixture', 'redaction', 'probe'].join(' ');

const RELAY_A = {
  relayId: 'relay-a',
  name: 'Relay A',
  baseUrl: 'https://relay-a.example.invalid',
  credential: 'cred-a',
  signing: null,
};

const RELAY_B = {
  relayId: 'relay-b',
  name: 'Relay B',
  baseUrl: 'https://relay-b.example.invalid',
  credential: 'cred-b',
  signing: null,
};

const OPENAI_PROVIDERS = [
  { id: 'openai', connected: true, auth: { method: 'oauth', native: 'codex' } },
] as ProviderView[];

function createMemoryPort() {
  const entries = new Map<string, string>();
  return {
    entries,
    port: {
      getItem: vi.fn(async (key: string) => entries.get(key) ?? null),
      setItem: vi.fn(async (key: string, value: string) => { entries.set(key, value); }),
      removeItem: vi.fn(async (key: string) => { entries.delete(key); }),
      getAllKeys: vi.fn(async () => [...entries.keys()]),
    },
  };
}

function makePoolReply(identity: string, usedPercent: number) {
  return {
    providerId: 'openai',
    configured: true,
    accounts: [{
      id: 'acct-1',
      identity,
      status: 'ready',
      paused: false,
      running: 0,
      limit: 4,
      usage: {
        codex: {
          buckets: {
            codex: {
              secondary: {
                windowMinutes: 10080,
                usedPercent,
                resetsAt: Math.floor((Date.now() + 4 * 86_400_000) / 1000),
              },
            },
          },
        },
      },
    }],
  };
}

let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-06-01T00:00:00Z'));
  h.asyncStore.clear();
  h.invoke.mockReset();
  h.status = 'online';
  h.connectionEpoch = 1;
  h.appState = 'active';
  h.changed.clear();
  h.favoritesChanged.clear();
  h.appListeners.clear();
  authOwnerTesting.reset();
  setActiveSelfHostedRelay(null);
  resetMobileModelQuotaCacheForTests();
  clearHostModelGroupsCache();
  clearPluginEngineCache();
  clearRemoteMobileFavoritesCache();
  clearMobileModelPreferencesMemory();
  clearNewSessionHostDefaults();
  clearAllProviderShareCatalogs();
  clearAllDeviceModelMeta();
  clearSessionProviderGroupCache();
  resetAgentCapabilitiesCache();
  root = createRoot(document.createElement('div'));
});

afterEach(async () => {
  act(() => root.unmount());
  await activateColdStartScope('', '');
  await activateModelQuotaScope('', '');
  resetMobileModelQuotaCacheForTests();
  setActiveSelfHostedRelay(null);
  authOwnerTesting.reset();
  vi.useRealTimers();
});

describe('mobileModelQuotaCache persistence, TTL, scrubbing & account/relay isolation', () => {
  it('persists scrubbed quotas, pools, plugin usage, and route samples, enforces TTL, and isolates account + relay', async () => {
    const { entries, port } = createMemoryPort();
    installModelQuotaStorage(port);
    setMobileAuthOwner('acct-1', 'global');
    const accountKey = getMobileAuthOwner().accountKey;
    await activateModelQuotaScope(accountKey, 'official');

    const owner = getMobileAuthOwner();
    const relayGen = getSelfHostedRelayRouteGeneration();
    const now = Date.now();
    putCachedModelQuota(owner, relayGen, 'mac-1', 'openai', undefined, 'spec-1', {
      source: 'codex',
      raw: {
        providerId: 'openai',
        rateLimitsByLimitId: {
          codex: {
            secondary: { windowMinutes: 10080, usedPercent: 25, resetsAt: Math.floor((now + 3600_000) / 1000) },
          },
        },
        secretToken: FAKE_SECRET_VALUE,
        apiKey: FAKE_BEARER_VALUE,
      },
      pool: {
        accounts: [{
          id: 'sub-1',
          identity: 'alice@example.test',
          paused: false,
          status: 'ready',
          usage: {
            codex: {
              buckets: {
                codex: {
                  secondary: { windowMinutes: 10080, usedPercent: 25, resetsAt: Math.floor((now + 3600_000) / 1000) },
                },
              },
            },
          },
        }],
      },
      accountIdentity: 'alice@example.test',
    }, now);

    putCachedPluginEngineUsage(owner, relayGen, 'mac-1', 'antigravity:ag', {
      updatedAt: now,
      windows: [{ label: 'Weekly', remainingPercent: 82, windowMinutes: 10080, resetsAt: now + 7200_000 }],
    }, now);

    const routeSamples = new Map([['r-key', new Map<number | null, number>([[now + 3_600_000, 64]])]]);
    putCachedRouteQuotaSamples(owner, relayGen, 'mac-1', 'route-daily', routeSamples, now);

    await flushModelQuotaCache();
    expect(entries.size).toBe(1);
    const serialized = [...entries.values()][0]!;
    expect(serialized).not.toContain(FAKE_SECRET_VALUE);
    expect(serialized).not.toContain(FAKE_BEARER_VALUE);
    expect(serialized).not.toContain('secretToken');
    expect(serialized).not.toContain('apiKey');

    await activateModelQuotaScope('', '');
    await activateModelQuotaScope(accountKey, 'official');

    const hydratedQuota = getCachedModelQuota('mac-1', 'openai', undefined, 'spec-1');
    expect(hydratedQuota?.fromDisk).toBe(true);
    expect(hydratedQuota?.value.accountIdentity).toBe('alice@example.test');
    expect(getCachedSubscriptionPool('mac-1', 'openai')?.pool.accounts[0]?.identity).toBe('alice@example.test');
    expect(getCachedPluginEngineUsage('mac-1', 'antigravity:ag')?.usage.windows?.[0]?.remainingPercent).toBe(82);
    expect(getCachedRouteQuotaSamples('mac-1', 'route-daily')?.samples.get('r-key')?.get(now + 3_600_000)).toBe(64);

    vi.advanceTimersByTime(ROUTE_QUOTA_SWR_TTL_MS + 1);
    expect(getCachedRouteQuotaSamples('mac-1', 'route-daily')).toBeNull();
    expect(getCachedModelQuota('mac-1', 'openai', undefined, 'spec-1')).not.toBeNull();

    setActiveSelfHostedRelay(RELAY_A);
    expect(getCachedModelQuota('mac-1', 'openai', undefined, 'spec-1')).toBeNull();
    putCachedModelQuota(owner, relayGen, 'mac-1', 'openai', undefined, 'spec-1', {
      source: 'codex',
      raw: null,
      accountIdentity: 'stale-write@example.test',
    });
    expect(getCachedModelQuota('mac-1', 'openai', undefined, 'spec-1')).toBeNull();

    setActiveSelfHostedRelay(null);
    await activateModelQuotaScope(accountKey, 'official');
    vi.advanceTimersByTime(MODEL_QUOTA_SWR_TTL_MS + 1);
    expect(getCachedModelQuota('mac-1', 'openai', undefined, 'spec-1')).toBeNull();
    expect(getCachedSubscriptionPool('mac-1', 'openai')).toBeNull();
    expect(getCachedPluginEngineUsage('mac-1', 'antigravity:ag')).toBeNull();

    await clearModelQuotaAccount(accountKey);
    expect(entries.size).toBe(0);
  });

  it('refreshes quota freshness in memory without rewriting storage for a byte-identical answer', async () => {
    const { entries, port } = createMemoryPort();
    installModelQuotaStorage(port);
    setMobileAuthOwner('acct-1', 'global');
    const accountKey = getMobileAuthOwner().accountKey;
    await activateModelQuotaScope(accountKey, 'official');
    const owner = getMobileAuthOwner();
    const relayGen = getSelfHostedRelayRouteGeneration();
    const start = Date.now();
    const resetsAt = Math.floor((start + 4 * 86_400_000) / 1000);
    const value = (usedPercent: number): CachedQuotaValue => ({
      source: 'codex',
      raw: {
        rateLimitsByLimitId: {
          codex: { secondary: { windowMinutes: 10080, usedPercent, resetsAt } },
        },
      },
      pool: { accounts: [{ id: 'sub-1', identity: 'alice@example.test', paused: false, status: 'ready' }] },
      accountIdentity: 'alice@example.test',
    });
    const persistedUsedPercent = () =>
      (JSON.parse([...entries.values()][0]!) as { quotas: Array<{ spec: string; value: { raw: { rateLimitsByLimitId: { codex: { secondary: { usedPercent: number } } } } } }> }).quotas[0]!;

    putCachedModelQuota(owner, relayGen, 'mac-1', 'openai', undefined, 'spec-1', value(25));
    await flushModelQuotaCache();
    expect(port.setItem).toHaveBeenCalledTimes(1);
    expect(persistedUsedPercent()).toMatchObject({ spec: 'spec-1', value: { raw: { rateLimitsByLimitId: { codex: { secondary: { usedPercent: 25 } } } } } });

    vi.advanceTimersByTime(30_000);
    putCachedModelQuota(owner, relayGen, 'mac-1', 'openai', undefined, 'spec-1', value(25));
    expect(getCachedModelQuota('mac-1', 'openai', undefined, 'spec-1')?.fetchedAt).toBe(start + 30_000);
    expect(getCachedSubscriptionPool('mac-1', 'openai')?.fetchedAt).toBe(start + 30_000);
    await flushModelQuotaCache();
    expect(port.setItem).toHaveBeenCalledTimes(1);

    putCachedModelQuota(owner, relayGen, 'mac-1', 'openai', undefined, 'spec-1', value(30));
    await flushModelQuotaCache();
    expect(port.setItem).toHaveBeenCalledTimes(2);
    expect(persistedUsedPercent().value.raw.rateLimitsByLimitId.codex.secondary.usedPercent).toBe(30);

    putCachedModelQuota(owner, relayGen, 'mac-1', 'openai', undefined, 'spec-2', value(30));
    await flushModelQuotaCache();
    expect(port.setItem).toHaveBeenCalledTimes(3);
    expect(persistedUsedPercent().spec).toBe('spec-2');
  });
});

describe('mobileModelQuotaCache device invalidation', () => {
  it('drops plugin usage of the invalidated device from memory and from the persisted payload', async () => {
    const { entries, port } = createMemoryPort();
    installModelQuotaStorage(port);
    setMobileAuthOwner('acct-1', 'global');
    const accountKey = getMobileAuthOwner().accountKey;
    await activateModelQuotaScope(accountKey, 'official');
    const owner = getMobileAuthOwner();
    const relayGen = getSelfHostedRelayRouteGeneration();
    const now = Date.now();
    const usage = { updatedAt: now, windows: [{ label: 'Weekly', remainingPercent: 82, windowMinutes: 10080, resetsAt: now + 7200_000 }] };
    putCachedPluginEngineUsage(owner, relayGen, 'mac-1', 'antigravity:ag', usage, now);
    putCachedPluginEngineUsage(owner, relayGen, 'mac-2', 'antigravity:ag', usage, now);
    await flushModelQuotaCache();

    invalidateModelQuotaCacheForDevice('mac-1');
    await flushModelQuotaCache();

    expect(getCachedPluginEngineUsage('mac-1', 'antigravity:ag')).toBeNull();
    expect(getCachedPluginEngineUsage('mac-2', 'antigravity:ag')).not.toBeNull();
    await activateModelQuotaScope('', '');
    await activateModelQuotaScope(accountKey, 'official');
    expect(getCachedPluginEngineUsage('mac-1', 'antigravity:ag')).toBeNull();
    expect(getCachedPluginEngineUsage('mac-2', 'antigravity:ag')).not.toBeNull();
    expect(entries.size).toBe(1);
  });
});

describe('useMobileModelQuotas, useBalancePools & useMixedBalanceSnapshot SWR', () => {
  it('renders cached quotas with poolsReady=true on frame 0 upon reopen, shares pool with useBalancePools, and revalidates on invalidation', async () => {
    setMobileAuthOwner('acct-swr', 'global');
    h.invoke.mockResolvedValue(makePoolReply('alice@example.test', 20));

    const frames: Array<{ ready: boolean; remaining: number | undefined; identity: string | null | undefined }> = [];
    function QuotaProbe({ visible }: { visible: boolean }) {
      const view = useMobileModelQuotas('["acct-swr","host-1"]', visible, OPENAI_PROVIDERS, []);
      frames.push({
        ready: view.poolsReady,
        remaining: view.quotas.openai?.remaining,
        identity: view.quotas.openai?.accountIdentity,
      });
      return null;
    }

    await act(async () => root.render(createElement(QuotaProbe, { visible: true })));
    expect(h.invoke).toHaveBeenCalledTimes(1);
    expect(frames.at(-1)).toEqual({ ready: true, remaining: 80, identity: 'alice@example.test' });

    await act(async () => root.render(createElement(QuotaProbe, { visible: false })));
    frames.length = 0;

    await act(async () => root.render(createElement(QuotaProbe, { visible: true })));
    expect(frames[0]).toEqual({ ready: true, remaining: 80, identity: 'alice@example.test' });
    expect(h.invoke).toHaveBeenCalledTimes(1);

    let poolResult: ReturnType<typeof useBalancePools> | null = null;
    function BalancePoolProbe() {
      poolResult = useBalancePools('host-1', [{ deviceId: null, providerId: 'openai' }], true);
      return null;
    }
    const poolRoot = createRoot(document.createElement('div'));
    await act(async () => poolRoot.render(createElement(BalancePoolProbe)));
    expect(poolResult!.settled).toBe(true);
    expect(poolResult!.pools.get('\u0000openai')?.accounts[0]?.identity).toBe('alice@example.test');
    expect(h.invoke).toHaveBeenCalledTimes(1);
    act(() => poolRoot.unmount());

    h.invoke.mockResolvedValueOnce(makePoolReply('alice@example.test', 45));
    await act(async () => {
      for (const listener of h.changed) listener('host-1');
      await Promise.resolve();
    });
    expect(h.invoke).toHaveBeenCalledTimes(2);
    expect(frames.at(-1)).toEqual({ ready: true, remaining: 55, identity: 'alice@example.test' });
  });

  it('renders plugin engine quotas on frame 0 from persisted plugin usage cache and clears on relay switch', async () => {
    const { port } = createMemoryPort();
    installModelQuotaStorage(port);
    setMobileAuthOwner('acct-plugin', 'global');
    const accountKey = getMobileAuthOwner().accountKey;
    await activateModelQuotaScope(accountKey, 'official');

    const now = Date.now();
    putCachedPluginEngineUsage(
      getMobileAuthOwner(),
      getSelfHostedRelayRouteGeneration(),
      'host-1',
      '_ns__local__antigravity:ag',
      {
        updatedAt: now,
        windows: [{ label: 'Weekly', remainingPercent: 77, windowMinutes: 10080, resetsAt: now + 86_400_000 }],
      },
      now,
    );
    await flushModelQuotaCache();
    await activateModelQuotaScope('', '');
    await activateModelQuotaScope(accountKey, 'official');

    const engines = normalizePluginEngines([{
      providerId: 'acp-plugin:_ns__local__antigravity:ag',
      ghostId: '_ns__local__antigravity',
      name: 'Antigravity',
      reportsUsage: true,
      availability: { state: 'available' },
      models: [{ id: 'gemini-3.1-pro', displayName: 'Gemini 3.1 Pro', efforts: ['high'] }],
      permissionModes: [{ id: 'ask', displayName: 'Ask' }],
    }]);

    h.invoke.mockImplementation(() => new Promise(() => undefined));
    const frameQuotas: Array<number | undefined> = [];
    function PluginProbe() {
      const view = useMobileModelQuotas('["acct-plugin","host-1"]', true, [], [], undefined, engines);
      frameQuotas.push(view.pluginEngineQuotas[engines[0]!.providerId]?.windows?.[0]?.remainingPercent);
      return null;
    }

    await act(async () => root.render(createElement(PluginProbe)));
    expect(frameQuotas[0]).toBe(77);

    await act(async () => {
      setActiveSelfHostedRelay(RELAY_A);
    });
    expect(frameQuotas.at(-1)).toBeUndefined();
  });

  it('keeps showing fallback plugin engine usage on read failure without renewing persisted TTL', async () => {
    const { entries, port } = createMemoryPort();
    installModelQuotaStorage(port);
    setMobileAuthOwner('acct-plugin-fail-ttl', 'global');
    const accountKey = getMobileAuthOwner().accountKey;
    await activateModelQuotaScope(accountKey, 'official');

    const engines = normalizePluginEngines([{
      providerId: 'acp-plugin:_ns__local__antigravity:ag',
      ghostId: '_ns__local__antigravity',
      name: 'Antigravity',
      reportsUsage: true,
      availability: { state: 'available' },
      models: [{ id: 'gemini-3.1-pro', displayName: 'Gemini 3.1 Pro', efforts: ['high'] }],
      permissionModes: [{ id: 'ask', displayName: 'Ask' }],
    }]);
    const engineKey = engines[0]!.key;

    const baseNow = 1_750_000_000_000;
    let fakeNow = baseNow;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    const observed: Array<number | undefined> = [];
    function PluginProbe({ visible }: { visible: boolean }) {
      const view = useMobileModelQuotas('["acct-plugin-fail-ttl","host-1"]', visible, [], [], undefined, engines);
      observed.push(view.pluginEngineQuotas[engines[0]!.providerId]?.windows?.[0]?.remainingPercent);
      return null;
    }

    try {
      h.invoke.mockResolvedValueOnce({
        updatedAt: baseNow,
        windows: [{ label: 'Weekly', remainingPercent: 80, windowMinutes: 10080, resetsAt: baseNow + 86_400_000 }],
      });
      await act(async () => root.render(createElement(PluginProbe, { visible: true })));
      await flushModelQuotaCache();
      expect(observed.at(-1)).toBe(80);
      const initialCached = getCachedPluginEngineUsage('host-1', engineKey, fakeNow);
      expect(initialCached?.fetchedAt).toBe(baseNow);
      expect(initialCached?.expiresAt).toBe(baseNow + MODEL_QUOTA_SWR_TTL_MS);
      expect(entries.size).toBe(1);

      port.setItem.mockClear();
      fakeNow = baseNow + 10 * 60_000;
      h.invoke.mockRejectedValueOnce(new Error('offline'));
      await act(async () => root.render(createElement(PluginProbe, { visible: false })));
      await act(async () => root.render(createElement(PluginProbe, { visible: true })));
      await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });
      await flushModelQuotaCache();

      expect(h.invoke).toHaveBeenCalledTimes(2);
      expect(observed.at(-1)).toBe(80);
      const afterReject = getCachedPluginEngineUsage('host-1', engineKey, fakeNow);
      expect(afterReject?.fetchedAt).toBe(baseNow);
      expect(afterReject?.expiresAt).toBe(baseNow + MODEL_QUOTA_SWR_TTL_MS);
      expect(port.setItem).not.toHaveBeenCalled();

      fakeNow = baseNow + 15 * 60_000;
      h.invoke.mockResolvedValueOnce({
        readFailed: true,
        updatedAt: baseNow,
        windows: [{ label: 'Weekly', remainingPercent: 80, windowMinutes: 10080, resetsAt: baseNow + 86_400_000 }],
      });
      await act(async () => root.render(createElement(PluginProbe, { visible: false })));
      await act(async () => root.render(createElement(PluginProbe, { visible: true })));
      await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });
      await flushModelQuotaCache();

      expect(h.invoke).toHaveBeenCalledTimes(3);
      expect(observed.at(-1)).toBe(80);
      const afterHostReadFailed = getCachedPluginEngineUsage('host-1', engineKey, fakeNow);
      expect(afterHostReadFailed?.fetchedAt).toBe(baseNow);
      expect(afterHostReadFailed?.expiresAt).toBe(baseNow + MODEL_QUOTA_SWR_TTL_MS);
      expect(port.setItem).not.toHaveBeenCalled();

      expect(getCachedPluginEngineUsage('host-1', engineKey, baseNow + MODEL_QUOTA_SWR_TTL_MS + 1)).toBeNull();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('renders cached RouteQuotaSamples on frame 0 in useMixedBalanceSnapshot and refreshes in background', async () => {
    setMobileAuthOwner('acct-route', 'global');
    const now = Date.now();
    let resolveBg!: (value: unknown) => void;
    h.invoke
      .mockResolvedValueOnce({
        trace: [{
          providerId: 'openai',
          accountId: 'sub-1',
          model: 'gpt-5',
          quota: { usedPercent: 30, resetAtMs: now + 3_600_000 },
        }],
      })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveBg = resolve; }))
      .mockImplementation(() => new Promise(() => undefined));

    const observed: Array<number | null> = [];
    const calculate = (_nowMs: number, readings: ReadonlyMap<string, number>) => ({
      value: readings.size > 0 ? [...readings.values()][0]! : null,
      nextResetAtMs: null,
    });
    function MixedProbe({ visible }: { visible: boolean }) {
      const value = useMixedBalanceSnapshot('host-1', ['route-1'], visible, calculate);
      observed.push(value);
      return null;
    }

    await act(async () => root.render(createElement(MixedProbe, { visible: true })));
    expect(observed.at(-1)).toBe(70);

    await act(async () => root.render(createElement(MixedProbe, { visible: false })));
    observed.length = 0;

    await act(async () => root.render(createElement(MixedProbe, { visible: true })));
    expect(observed[0]).toBe(70);

    await act(async () => {
      resolveBg({
        trace: [{
          providerId: 'openai',
          accountId: 'sub-1',
          model: 'gpt-5',
          quota: { usedPercent: 50, resetAtMs: now + 3_600_000 },
        }],
      });
      for (let i = 0; i < 6; i++) await Promise.resolve();
    });
    expect(observed.at(-1)).toBe(50);

    await act(async () => {
      setActiveSelfHostedRelay(RELAY_A);
    });
    expect(observed.at(-1)).toBeNull();
  });

  it('does not read cold-start favorites while the auth owner has no account key', async () => {
    const { port } = createMemoryPort();
    installColdStartStorage(port);
    setMobileAuthOwner('acct-fav-gate', 'global');
    const accountKey = getMobileAuthOwner().accountKey;
    await activateColdStartScope(accountKey, 'official');
    h.invoke.mockResolvedValueOnce([{ uid: 'fav-1', providerId: 'openai', modelId: 'gpt-5', agent: 'codex', effort: 'high' }]);
    function FavProbe() {
      useRemoteMobileFavorites('["acct-fav-gate","mac-1"]', true);
      return null;
    }
    await act(async () => root.render(createElement(FavProbe)));
    act(() => root.unmount());
    root = createRoot(document.createElement('div'));
    await flushColdStartCache();
    clearRemoteMobileFavoritesCache();

    setMobileAuthOwner(null);
    expect(getMobileAuthOwner().accountKey).toBe('');
    h.invoke.mockImplementation(() => new Promise(() => undefined));
    const frames: string[][] = [];
    function ColdProbe() {
      frames.push(useRemoteMobileFavorites('["","mac-1"]', true).items.map((item) => item.uid));
      return null;
    }
    await act(async () => root.render(createElement(ColdProbe)));
    expect(frames.every((uids) => uids.length === 0)).toBe(true);
  });

  function SessionPools({ visible = true, onIdentity }: { visible?: boolean; onIdentity?(value: string | null): void }) {
    const { pools } = useBalancePools('host-1', [{ deviceId: null, providerId: 'openai' }], visible);
    onIdentity?.(pools.get('\u0000openai')?.accounts[0]?.identity ?? null);
    return null;
  }

  function changeAppState(state: string) {
    h.appState = state;
    for (const listener of h.appListeners) listener(state);
  }

  it('resumes an initial session pool read once without polling on every foreground transition', async () => {
    setMobileAuthOwner('acct-pool', 'global');
    h.appState = 'background';
    h.invoke.mockResolvedValue(makePoolReply('current', 25));
    await act(async () => root.render(createElement(SessionPools)));
    expect(h.invoke).not.toHaveBeenCalled();
    await act(async () => changeAppState('active'));
    expect(h.invoke).toHaveBeenCalledTimes(1);
    expect(getCachedSubscriptionPool('host-1', 'openai')?.pool.accounts[0]?.identity).toBe('current');
    await act(async () => changeAppState('inactive'));
    await act(async () => changeAppState('active'));
    expect(h.invoke).toHaveBeenCalledTimes(1);
  });

  it('coalesces background account changes and never caches the superseded session pool reply', async () => {
    setMobileAuthOwner('acct-pool', 'global');
    const onIdentity = vi.fn();
    const first = Promise.withResolvers<ReturnType<typeof makePoolReply>>();
    h.invoke.mockReturnValueOnce(first.promise).mockResolvedValueOnce(makePoolReply('new', 50));
    await act(async () => root.render(createElement(SessionPools, { onIdentity })));
    await act(async () => {
      changeAppState('background');
      for (const listener of h.changed) {
        listener('host-1');
        listener('host-1');
      }
      first.resolve(makePoolReply('old', 10));
    });
    expect(h.invoke).toHaveBeenCalledTimes(1);
    expect(getCachedSubscriptionPool('host-1', 'openai')).toBeNull();
    await act(async () => changeAppState('active'));
    expect(h.invoke).toHaveBeenCalledTimes(2);
    expect(getCachedSubscriptionPool('host-1', 'openai')?.pool.accounts[0]?.identity).toBe('new');
    expect(onIdentity).not.toHaveBeenCalledWith('old');
    expect(onIdentity).toHaveBeenLastCalledWith('new');
  });

  it('keeps a forced session pool read across a background reconnect even with a fresh cache', async () => {
    setMobileAuthOwner('acct-pool', 'global');
    const onIdentity = vi.fn();
    h.invoke.mockResolvedValueOnce(makePoolReply('first', 25)).mockResolvedValueOnce(makePoolReply('next', 30));
    await act(async () => root.render(createElement(SessionPools, { onIdentity })));
    expect(onIdentity).toHaveBeenLastCalledWith('first');
    await act(async () => {
      changeAppState('background');
      h.connectionEpoch++;
      root.render(createElement(SessionPools, { onIdentity }));
    });
    expect(h.invoke).toHaveBeenCalledTimes(1);
    await act(async () => changeAppState('active'));
    expect(h.invoke).toHaveBeenCalledTimes(2);
    expect(onIdentity).toHaveBeenLastCalledWith('next');
  });

  it('does not resume a deferred session pool refresh after closing the menu', async () => {
    setMobileAuthOwner('acct-pool', 'global');
    h.invoke.mockResolvedValue(makePoolReply('current', 25));
    await act(async () => root.render(createElement(SessionPools)));
    await act(async () => {
      changeAppState('background');
      for (const listener of h.changed) listener('host-1');
    });
    await act(async () => root.render(createElement(SessionPools, { visible: false })));
    await act(async () => changeAppState('active'));
    expect(h.appListeners.size).toBe(0);
    expect(h.invoke).toHaveBeenCalledTimes(1);
  });

  it('keeps cached pools when the background refresh fails', async () => {
    setMobileAuthOwner('acct-pool-fail', 'global');
    h.invoke.mockResolvedValueOnce(makePoolReply('alice@example.test', 20));
    let poolResult: ReturnType<typeof useBalancePools> | null = null;
    function BalancePoolProbe({ visible }: { visible: boolean }) {
      poolResult = useBalancePools('host-1', [{ deviceId: null, providerId: 'openai' }], visible);
      return null;
    }
    await act(async () => root.render(createElement(BalancePoolProbe, { visible: true })));
    expect(poolResult!.pools.get('\u0000openai')?.accounts[0]?.identity).toBe('alice@example.test');

    h.invoke.mockRejectedValueOnce(new Error('offline'));
    const realNow = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(realNow + 30_000);
    try {
      await act(async () => root.render(createElement(BalancePoolProbe, { visible: false })));
      await act(async () => root.render(createElement(BalancePoolProbe, { visible: true })));
      await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });
      expect(h.invoke).toHaveBeenCalledTimes(2);
      expect(poolResult!.pools.get('\u0000openai')?.accounts[0]?.identity).toBe('alice@example.test');
    } finally { nowSpy.mockRestore(); }
  });

  it('keeps cached route samples when a background refresh fails', async () => {
    setMobileAuthOwner('acct-route-fail', 'global');
    const now = Date.now();
    h.invoke
      .mockResolvedValueOnce({ trace: [{ providerId: 'openai', accountId: 'sub-1', model: 'gpt-5', quota: { usedPercent: 30, resetAtMs: now + 3_600_000 } }] })
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementation(() => new Promise(() => undefined));
    const observed: Array<number | null> = [];
    const calculate = (_nowMs: number, readings: ReadonlyMap<string, number>) => ({
      value: readings.size > 0 ? [...readings.values()][0]! : null,
      nextResetAtMs: null,
    });
    function MixedProbe({ visible }: { visible: boolean }) {
      observed.push(useMixedBalanceSnapshot('host-1', ['route-1'], visible, calculate));
      return null;
    }
    await act(async () => root.render(createElement(MixedProbe, { visible: true })));
    expect(observed.at(-1)).toBe(70);
    await act(async () => root.render(createElement(MixedProbe, { visible: false })));
    await act(async () => root.render(createElement(MixedProbe, { visible: true })));
    await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });
    expect(observed.at(-1)).toBe(70);
  });
});

describe('cold-start disk persistence and account/relay isolation', () => {
  it('keeps the persisted plugin engine catalogue when the first refresh after a cold start fails', async () => {
    const { port } = createMemoryPort();
    installColdStartStorage(port);
    setMobileAuthOwner('acct-engines', 'global');
    const accountKey = getMobileAuthOwner().accountKey;
    await activateColdStartScope(accountKey, 'official');
    setCachedPluginEngines('mac-1', normalizePluginEngines([{
      providerId: 'acp-plugin:_ns__local__antigravity:ag',
      ghostId: '_ns__local__antigravity',
      name: 'Antigravity',
      reportsUsage: true,
      remoteUse: { supported: true, enabled: true },
      availability: { state: 'available' },
      models: [{ id: 'gemini-3.1-pro', displayName: 'Gemini 3.1 Pro', efforts: ['high'] }],
      permissionModes: [{ id: 'ask', displayName: 'Ask' }],
    }]), true);
    await flushColdStartCache();
    const coldStart = async () => {
      await activateColdStartScope('', '');
      clearPluginEngineCache();
      await activateColdStartScope(accountKey, 'official');
    };
    await coldStart();
    expect(getCachedPluginEngines('mac-1')).toHaveLength(1);

    await loadPluginEngines('mac-1', {
      listPluginEngines: async () => { throw new Error('offline'); },
      refreshPluginEngines: async () => undefined,
    });
    expect(getCachedPluginEngines('mac-1')).toHaveLength(1);
    await flushColdStartCache();
    await coldStart();
    expect(getCachedPluginEngines('mac-1')).toHaveLength(1);
  });

  it('persists and hydrates hostModelGroups, pluginEngines, favorites, defaults.selectedModelGroup, providerShares, and deviceModelMeta', async () => {
    const { entries, port } = createMemoryPort();
    installColdStartStorage(port);
    setMobileAuthOwner('acct-disk', 'global');
    const accountKey = getMobileAuthOwner().accountKey;
    await activateColdStartScope(accountKey, 'official');

    await readHostModelGroups('mac-1', {
      listModelGroups: async () => ({
        routes: [{
          id: 'route-daily',
          name: 'Daily Mix',
          pick: 'expiring',
          candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-5' }],
        }],
        sourceRoutes: [{ id: 'auto:openai', name: 'OpenAI', sources: [{ providerId: 'openai' }] }],
        expandedRoutes: [{
          id: 'exp:1',
          name: 'GPT-5',
          parent: { id: 'auto:openai', name: 'OpenAI', model: 'gpt-5' },
          candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-5' }],
        }],
      }),
    });

    const agEngine = normalizePluginEngines([{
      providerId: 'acp-plugin:_ns__local__antigravity:ag',
      ghostId: '_ns__local__antigravity',
      name: 'Antigravity',
      description: 'should-be-stripped-from-disk',
      reportsUsage: true,
      remoteUse: { supported: true, enabled: true },
      availability: { state: 'available' },
      models: [{ id: 'gemini-3.1-pro', displayName: 'Gemini 3.1 Pro', description: 'strip-me', efforts: ['high'] }],
      permissionModes: [{ id: 'ask', displayName: 'Ask' }],
    }]);
    setCachedPluginEngines('mac-1', agEngine, true);

    const controlledInvoke = vi.fn(async (_dev: string, _channel: string, args: unknown[]) => {
      const payload = (args[0] ?? {}) as { op?: string };
      if (payload.op === 'locations') {
        return { locations: [{ agentDeviceId: 'studio-2', name: 'Studio 2' }] };
      }
      return [{
        providerId: 'acp-plugin:_ns__local__antigravity:ag',
        ghostId: '_ns__local__antigravity',
        name: 'Antigravity',
        remoteUse: { supported: true, enabled: true },
        availability: { state: 'available' },
        models: [{ id: 'gemini-3.1-pro', displayName: 'Gemini 3.1 Pro', efforts: ['high'] }],
        permissionModes: [{ id: 'ask', displayName: 'Ask' }],
      }];
    });
    await loadControlledPluginEngineLocations('mac-1', controlledInvoke as never);
    await loadControlledPluginEngines('mac-1', 'studio-2', controlledInvoke as never, { deviceName: 'Studio 2' });

    cacheNewSessionHostDefaults({
      deviceId: 'mac-1',
      byAgent: { codex: { agentKind: 'codex', model: 'gpt-5', providerId: 'openai', effort: 'high' } },
      selectedModelGroup: { type: 'route', id: 'route-daily' },
    }, null);
    rememberNewSessionHostModelGroup('mac-1', { type: 'route', id: 'route-daily' });

    await refreshProviderShareCatalogs('mac-1', async () => ({
      ready: true,
      shares: [{
        agentDeviceId: 'share:sh-1',
        shareId: 'sh-1',
        providerId: 'anthropic',
        providerLabel: 'Anthropic',
        deviceName: "Magi's Mac Mini",
        owner: { displayName: 'Magi', avatarUrl: null },
        status: 'active',
        hostOnline: true,
        catalog: {
          providers: [{
            id: 'anthropic',
            name: 'Anthropic',
            source: 'builtin',
            connected: true,
            remoteInvocationEnabled: true,
            agents: ['claude-code'],
            routing: { 'claude-code': { wireProtocol: 'anthropic-messages' } },
            models: { 'claude-code': [{ id: 'claude-4', name: 'Claude 4', efforts: ['high'], contextWindow: 200_000 }] },
          }],
        },
      }],
    }));

    await fetchDeviceModelPricing('mac-1', async () => ({ 'gpt-5': { inputUsdPerMtok: 2, outputUsdPerMtok: 10 } }));
    await fetchDeviceApiKeyStatus('mac-1', async () => ({ present: true }));

    h.invoke.mockResolvedValueOnce([{
      uid: 'fav-1',
      providerId: 'openai',
      modelId: 'gpt-5',
      agent: 'codex',
      effort: 'high',
    }]);
    let favView: ReturnType<typeof useRemoteMobileFavorites> | null = null;
    function FavProbe() {
      favView = useRemoteMobileFavorites('["acct-disk","mac-1"]', true);
      return null;
    }
    await act(async () => root.render(createElement(FavProbe)));
    expect(favView!.items.map((item) => item.uid)).toEqual(['fav-1']);
    act(() => root.unmount());
    root = createRoot(document.createElement('div'));

    await flushColdStartCache();
    expect(entries.size).toBe(1);
    const rawDisk = [...entries.values()][0]!;
    expect(rawDisk).not.toContain('should-be-stripped-from-disk');
    expect(rawDisk).not.toContain('https://secret.invalid');
    expect(rawDisk).not.toContain('"description"');
    expect(rawDisk).not.toContain('"iconDataUrl"');

    await activateColdStartScope('', '');
    clearHostModelGroupsCache();
    clearPluginEngineCache();
    clearRemoteMobileFavoritesCache();
    clearNewSessionHostDefaults();
    clearAllProviderShareCatalogs();
    clearAllDeviceModelMeta();
    await activateColdStartScope(accountKey, 'official');

    expect(cachedHostModelGroupsPayload('mac-1')?.groups[0]?.id).toBe('route-daily');
    expect(getCachedPluginEngines('mac-1')[0]?.iconDataUrl).toBe(GOOGLE_GEMINI_MARK_DATA_URL);
    expect(getCachedControlledPluginEngines('mac-1', 'studio-2')[0]?.key).toBe('_ns__local__antigravity:ag');
    expect(getNewSessionHostDefaults('mac-1')?.selectedModelGroup).toEqual({ type: 'route', id: 'route-daily' });
    expect(getCachedProviderShareCatalogs('mac-1')?.[0]?.shareId).toBe('sh-1');
    expect(isProviderShareCatalogComplete('mac-1')).toBe(false);
    expect(getCachedDeviceModelPricing('mac-1')).toEqual({ 'gpt-5': { inputUsdPerMtok: 2, outputUsdPerMtok: 10 } });
    expect(hasLiveDeviceModelPricing('mac-1')).toBe(false);
    expect(getCachedDeviceApiKeyStatus('mac-1')).toBe('present');
    expect(hasLiveDeviceApiKeyStatus('mac-1')).toBe(false);

    h.invoke.mockImplementation(() => new Promise(() => undefined));
    const favFrames: string[][] = [];
    function ColdFavProbe() {
      const view = useRemoteMobileFavorites('["acct-disk","mac-1"]', true);
      favFrames.push(view.items.map((item) => item.uid));
      return null;
    }
    await act(async () => root.render(createElement(ColdFavProbe)));
    expect(favFrames[0]).toEqual(['fav-1']);

    await act(async () => {
      setActiveSelfHostedRelay(RELAY_A);
    });
    expect(cachedHostModelGroupsPayload('mac-1')).toBeNull();
    expect(getCachedPluginEngines('mac-1')).toEqual([]);
    expect(getCachedControlledPluginEngines('mac-1', 'studio-2')).toEqual([]);
    expect(getCachedProviderShareCatalogs('mac-1')).toBeUndefined();
    expect(getCachedDeviceModelPricing('mac-1')).toBeUndefined();
    expect(getCachedDeviceApiKeyStatus('mac-1')).toBeUndefined();

    const relayBKey = coldStartRelayKey(RELAY_B);
    await act(async () => {
      await activateColdStartScope(accountKey, relayBKey);
    });
    expect(cachedHostModelGroupsPayload('mac-1')).toBeNull();
  });

  it('invalidates pluginUsageReader on self-hosted relay switch', async () => {
    setMobileAuthOwner('acct-usage', 'global');
    const owner = getMobileAuthOwner();
    const engines: MobilePluginEngine[] = normalizePluginEngines([{
      providerId: 'acp-plugin:_ns__local__antigravity:ag',
      ghostId: '_ns__local__antigravity',
      name: 'Antigravity',
      reportsUsage: true,
      availability: { state: 'available' },
      models: [{ id: 'gemini-3.1-pro', displayName: 'Gemini 3.1 Pro', efforts: ['high'] }],
      permissionModes: [{ id: 'ask', displayName: 'Ask' }],
    }]);
    setCachedPluginEngines('mac-1', engines, true);
    await pluginUsageReader.read(owner, 'mac-1', engines[0]!.key, async () => ({
      updatedAt: Date.now(),
      windows: [{ label: 'Weekly', remainingPercent: 90, windowMinutes: 10080 }],
    })).result;
    expect(pluginUsageReader.peek(owner, 'mac-1', engines[0]!.key)?.windows?.[0]?.remainingPercent).toBe(90);

    setActiveSelfHostedRelay(RELAY_A);
    expect(pluginUsageReader.peek(owner, 'mac-1', engines[0]!.key)).toBeNull();
  });

  it('hydrates mobileModelPreferences synchronously on frame 0 without empty flash and isolates account + relay', async () => {
    setMobileAuthOwner('u1', 'global');
    const accountKey = getMobileAuthOwner().accountKey;
    const storageKey = `cindy:mobileModelPicker:v1:${accountKey}:["u1","mac-1"]`;
    h.asyncStore.set(storageKey, JSON.stringify({ favorites: [], engines: { 'openai:gpt-5': 'codex' } }));
    h.invoke.mockResolvedValue([]);

    await hydrateMobileModelPreferences(accountKey);

    const frames: Array<{ ready: boolean; engines: Record<string, string> }> = [];
    function PrefsProbe() {
      const prefs = useMobileModelPreferences('["u1","mac-1"]', true);
      frames.push({ ready: prefs.ready, engines: prefs.value.engines });
      return null;
    }

    await act(async () => root.render(createElement(PrefsProbe)));
    expect(frames[0]).toEqual({ ready: true, engines: { 'openai:gpt-5': 'codex' } });

    await act(async () => {
      setActiveSelfHostedRelay(RELAY_A);
    });
    await act(async () => {
      setMobileAuthOwner('u2', 'global');
    });
    expect(frames.at(-1)?.engines).toEqual({});
  });

  it('preserves session provider group across session switches via SWR cache and isolates account + relay', async () => {
    setMobileAuthOwner('acct-pg', 'global');
    h.invoke.mockResolvedValueOnce({
      group: {
        groupDeviceId: null,
        providerId: 'openai',
      },
    });

    const frames: Array<string | null> = [];
    function GroupProbe({ sessionId }: { sessionId: string }) {
      const entry = useSessionProviderGroup({
        enabled: true,
        hostDeviceId: 'mac-1',
        sessionId,
        routeKey: 'r-1',
      });
      frames.push(entry?.providerId ?? null);
      return null;
    }

    await act(async () => root.render(createElement(GroupProbe, { sessionId: 'sess-1' })));
    expect(h.invoke).toHaveBeenCalledWith('mac-1', PROVIDER_GROUP_REMOTE_CHANNEL, [
      { action: 'session-group', sessionId: 'sess-1' },
    ]);
    expect(frames.at(-1)).toBe('openai');

    h.invoke.mockImplementationOnce(() => new Promise(() => undefined));
    await act(async () => root.render(createElement(GroupProbe, { sessionId: 'sess-2' })));
    expect(frames.at(-1)).toBeNull();

    h.invoke.mockImplementationOnce(() => new Promise(() => undefined));
    frames.length = 0;
    await act(async () => root.render(createElement(GroupProbe, { sessionId: 'sess-1' })));
    expect(frames[0]).toBe('openai');

    h.invoke.mockImplementation(() => new Promise(() => undefined));
    await act(async () => {
      setActiveSelfHostedRelay(RELAY_A);
    });
    expect(frames.at(-1)).toBeNull();
  });
});

describe('loadMobileAgentCapabilities isolation & auth/relay reset', () => {
  const rawCaps = (id: string) => ({ availableModels: [{ id, label: id }], hasFastMode: true });

  it('awaits a fresh read once the snapshot is stale, notifies subscribers and resets on account + relay switch', async () => {
    setMobileAuthOwner('acct-caps', 'global');
    const key = buildAgentCapabilitiesCacheKey('mac-1', 'codex');
    commitAgentCapabilities('mac-1', 'codex', getAgentCapabilitiesGeneration('mac-1'), normalizeMobileAgentCapabilities(rawCaps('gpt-5-old'))!);
    markAgentCapabilitiesStaleForDevice('mac-1');
    expect(isAgentCapabilitiesFresh(key)).toBe(false);

    const listener = vi.fn();
    const off = subscribeAgentCapabilities('mac-1', 'codex', listener);
    const getCapabilities = vi.fn(async () => rawCaps('gpt-5-fresh'));

    const result = await loadMobileAgentCapabilities({ deviceId: 'mac-1', agentKind: 'codex', getCapabilities });
    expect(result.availableModels[0]?.id).toBe('gpt-5-fresh');
    expect(getCapabilities).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({
      availableModels: [expect.objectContaining({ id: 'gpt-5-fresh' })],
    }));
    expect(isAgentCapabilitiesFresh(key)).toBe(true);

    setActiveSelfHostedRelay(RELAY_A);
    expect(getCachedAgentCapabilities(key)).toBeNull();

    commitAgentCapabilities('mac-1', 'codex', getAgentCapabilitiesGeneration('mac-1'), normalizeMobileAgentCapabilities(rawCaps('relay-a-model'))!);
    expect(getCachedAgentCapabilities(key)?.availableModels[0]?.id).toBe('relay-a-model');

    setMobileAuthOwner('acct-other', 'global');
    expect(getCachedAgentCapabilities(key)).toBeNull();
    off();
  });

  it.each(['account', 'relay'])('stops a pending capability retry when the %s changes', async scope => {
    setMobileAuthOwner('acct-caps', 'global');
    const openLink = vi.fn(async () => {});
    const getCapabilities = vi.fn().mockRejectedValueOnce(new Error('[DEVICE_OFFLINE] offline'))
      .mockResolvedValue(rawCaps('previous-scope'));
    const pending = loadMobileAgentCapabilities({ deviceId: 'mac-1', agentKind: 'codex', openLink, getCapabilities });
    await vi.advanceTimersByTimeAsync(1);
    expect(getCapabilities).toHaveBeenCalledTimes(1);
    if (scope === 'account') setMobileAuthOwner('acct-other', 'global');
    else setActiveSelfHostedRelay(RELAY_A);
    const rejected = expect(pending).rejects.toThrow('Capabilities read superseded');
    await vi.advanceTimersByTimeAsync(2_000);
    await rejected;
    expect(openLink).toHaveBeenCalledTimes(1);
    expect(getCapabilities).toHaveBeenCalledTimes(1);
    expect(getCachedAgentCapabilities(buildAgentCapabilitiesCacheKey('mac-1', 'codex'))).toBeNull();
  });

  it('rejects and does not cache a read that finishes after the account switched', async () => {
    setMobileAuthOwner('acct-caps', 'global');
    const key = buildAgentCapabilitiesCacheKey('mac-1', 'codex');
    let resolveRead!: (raw: unknown) => void;
    const pending = loadMobileAgentCapabilities({
      deviceId: 'mac-1',
      agentKind: 'codex',
      getCapabilities: () => new Promise((resolve) => { resolveRead = resolve; }),
    });
    await Promise.resolve();
    setMobileAuthOwner('acct-other', 'global');
    resolveRead(rawCaps('previous-account-model'));
    await expect(pending).rejects.toThrow('Capabilities read superseded');
    expect(getCachedAgentCapabilities(key)).toBeNull();
  });

  it('rejects and does not cache a read that finishes after the self-hosted relay changed', async () => {
    setMobileAuthOwner('acct-caps', 'global');
    const key = buildAgentCapabilitiesCacheKey('mac-1', 'codex');
    let resolveRead!: (raw: unknown) => void;
    const pending = loadMobileAgentCapabilities({
      deviceId: 'mac-1',
      agentKind: 'codex',
      getCapabilities: () => new Promise((resolve) => { resolveRead = resolve; }),
    });
    await Promise.resolve();
    setActiveSelfHostedRelay(RELAY_A);
    resolveRead(rawCaps('official-route-model'));
    await expect(pending).rejects.toThrow('Capabilities read superseded');
    expect(getCachedAgentCapabilities(key)).toBeNull();
  });
});
