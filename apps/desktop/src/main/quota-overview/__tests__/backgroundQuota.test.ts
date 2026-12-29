import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { QuotaOverviewService } from '../service';
import { hasConnectedSubscriptionPool, readSubscriptionPoolClaudeModels, setSubscriptionPoolClaudeModelProbe } from '../../subscription-accounts/runtime';
import { getDesktopProviderService } from '../../maker-host/createDesktopProviderService';

const native = vi.hoisted(() => ({
  generation: 0,
  account: vi.fn(),
  usage: vi.fn(),
}));
vi.mock('../../subscription-accounts/nativeCli.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../subscription-accounts/nativeCli.js')>(),
  readNativeAccount: native.account,
  readNativeAccountUsage: native.usage,
}));
vi.mock('../../subscription-accounts/store.js', async importOriginal => {
  const store = await importOriginal<typeof import('../../subscription-accounts/store.js')>();
  const pool = store.defaultPool();
  return {
    ...store,
    readPool: (provider: string) => provider === 'anthropic' ? pool : null,
    updatePool: async () => {},
  };
});
vi.mock('../../usage/accountUsageStorage.js', () => ({
  readStoredAccountUsage: async () => null,
  writeStoredAccountUsage: async () => {},
}));
vi.mock('../../maker-host/nativeProviderAuthBinding.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../maker-host/nativeProviderAuthBinding.js')>(),
  isNativeProviderAuthBound: (provider: string) => provider === 'anthropic',
}));
vi.mock('../../maker-host/auth-adapters.js', () => ({
  readClaudeApiKey: () => null,
  desktopCodexAuthAdapter: {
    hasCodexOAuthLoginReadOnly: () => false,
    readAccountPresentationState: async () => ({ authenticated: false }),
  },
}));
vi.mock('../../appSessionState.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../appSessionState.js')>(),
  getActiveAppSession: () => ({ mode: 'local', dataOwnerId: 'quota-test', generation: native.generation }),
  activeOwnerScopeKey: () => `local:quota-test:${native.generation}`,
}));
vi.mock('../../authManager.js', () => ({
  getAuthState: () => ({ mode: 'local', user: null }),
  onAuthStateChange: () => () => {},
}));
vi.mock('../../appCapabilities.js', () => ({ getAppCapabilities: () => ({}) }));
vi.mock('../../agent-island/service.js', () => ({ getAgentIslandService: () => null }));
vi.mock('../../device-link/index.js', () => ({ onDeviceLinkConnectivitySignal: () => () => {} }));
vi.mock('../../device-link/ipc.js', () => ({}));
vi.mock('../../device-link/providerShareGuest.js', () => ({
  getReceivedShares: () => [], onProviderShareReceivedChanged: () => () => {}, providerShareAccessEpoch: () => 0,
}));
vi.mock('../../device-link/providerShareRuntime.js', () => ({ readReceivedProviderShareQuota: vi.fn() }));
vi.mock('../../localDb/ipc/sessions.js', () => ({}));
vi.mock('../../maker-ipc/usage.js', () => ({}));
vi.mock('../../maker-ipc/pluginEnginesIpc.js', () => ({
  listPluginEngineViews: () => [], onPluginEnginesChanged: () => () => {},
}));
vi.mock('../../usage/usageHistory.js', async () => ({
  readUsageHistory: (await import('../../usage/usageHistoryCore.js')).emptyUsageHistoryPayload,
}));
vi.mock('../../usageBroadcaster.js', () => ({ observeUsageChanges: () => () => {} }));
vi.mock('../../menubar/routeConfig.js', () => ({
  readMenubarRouteConfig: async () => null, onMenubarRouteConfigChanged: () => () => {},
}));

const discoverModels = async () => [
  { id: 'test-model', name: 'Test', contextWindow: 200_000, efforts: [], defaultEffort: null },
];

beforeEach(() => {
  native.generation++;
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0);
  native.account.mockReset().mockResolvedValue({ authenticated: true, identity: 'first@example.test', plan: 'max' });
  native.usage.mockReset().mockImplementation(async () => ({
    claudeUsage: {
      source: 'oauth-endpoint', updatedAt: Date.now(), scoped: [],
      fiveHour: { utilization: 25, resetsAt: Date.now() / 1000 + 18_000 },
    },
  }));
  setSubscriptionPoolClaudeModelProbe(discoverModels);
});

afterEach(() => {
  setSubscriptionPoolClaudeModelProbe(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each([true, false])('keeps idle Claude usage throttled across discovery and collection with model snapshot=%s', async hasModels => {
  if (!hasModels) setSubscriptionPoolClaudeModelProbe(null);
  const overview = new QuotaOverviewService();
  const release = overview.acquire();
  try {
    await vi.advanceTimersByTimeAsync(500);
    expect(hasConnectedSubscriptionPool('anthropic')).toBe(true);
    expect(readSubscriptionPoolClaudeModels()?.map(model => model.id) ?? []).toEqual(hasModels ? ['test-model'] : []);
    expect(native.usage).toHaveBeenCalledTimes(1);
    for (let tick = 1; tick <= 5; tick++) {
      const lastBuild = overview.latest()?.builtAtMs ?? 0;
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(overview.latest()?.builtAtMs).toBeGreaterThan(lastBuild);
      expect(overview.latest()?.input.sources).toContainEqual(expect.objectContaining({ id: 'anthropic', pooled: true }));
      expect(native.usage).toHaveBeenCalledTimes(1);
    }
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(native.usage).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    overview.setInteractive(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(native.usage).toHaveBeenCalledTimes(3);
  } finally {
    release();
  }
  await vi.advanceTimersByTimeAsync(4 * 60_000);
  await getDesktopProviderService().listProviders({ allowSideEffects: false });
  await vi.advanceTimersByTimeAsync(0);
  expect(native.usage).toHaveBeenCalledTimes(4);
});

it.each([true, false])('reads a due quota reset only once with model snapshot=%s', async hasModels => {
  if (!hasModels) setSubscriptionPoolClaudeModelProbe(null);
  native.usage.mockResolvedValueOnce({
    claudeUsage: {
      source: 'oauth-endpoint', updatedAt: Date.now(), scoped: [],
      fiveHour: { utilization: 80, resetsAt: Date.now() / 1000 + 6 * 60 },
    },
  });
  const overview = new QuotaOverviewService();
  const release = overview.acquire();
  try {
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 500);
    expect(native.usage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(65_000);
    expect(native.usage).toHaveBeenCalledTimes(2);
    if (!hasModels) {
      setSubscriptionPoolClaudeModelProbe(discoverModels);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(readSubscriptionPoolClaudeModels()?.map(model => model.id)).toEqual(['test-model']);
      expect(native.usage).toHaveBeenCalledTimes(2);
    }
  } finally {
    release();
  }
});

it('invalidates idle quota on identity change, holds failed reads and permits a manual retry', async () => {
  const overview = new QuotaOverviewService();
  const release = overview.acquire();
  try {
    await vi.advanceTimersByTimeAsync(500);
    expect(native.usage).toHaveBeenCalledTimes(1);
    native.account.mockResolvedValue({ authenticated: true, identity: 'second@example.test', plan: 'max' });
    native.usage.mockRejectedValueOnce(new Error('Request failed with status code 401'));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(native.usage).toHaveBeenCalledTimes(2);
    expect(overview.latest()?.input.sources).toContainEqual(expect.objectContaining({
      id: 'anthropic', account: 'second@example.test', windows: [],
    }));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(native.usage).toHaveBeenCalledTimes(2);
    overview.refresh(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(native.usage).toHaveBeenCalledTimes(3);
    expect(overview.latest()?.input.sources).toContainEqual(expect.objectContaining({
      id: 'anthropic', account: 'second@example.test', windows: [expect.objectContaining({ usedPercent: 25 })],
    }));
  } finally {
    release();
  }
});
