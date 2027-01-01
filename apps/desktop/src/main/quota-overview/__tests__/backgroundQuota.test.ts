import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { QuotaOverviewService } from '../service';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { hasConnectedSubscriptionPool, readSubscriptionPoolClaudeModels, readSubscriptionPoolCodexModels, setSubscriptionPoolClaudeModelProbe } from '../../subscription-accounts/runtime';
import * as accountUsage from '../../maker-host/provider-account-usage.js';
import { userTokenRequests } from '../../maker-host/tokenRefreshBackoff.js';
import { getDesktopProviderService } from '../../maker-host/createDesktopProviderService';
import { resetClaudeNativeCliForTest } from '../../maker-host/claude-native-cli.desktop.js';

const native = vi.hoisted(() => ({
  generation: 0,
  root: '',
  claudeCli: false,
  codexProfile: '',
  pluginHarnesses: [] as Record<string, unknown>[],
  account: vi.fn(),
  usage: vi.fn(),
  claudeStatus: vi.fn(),
  codexStart: vi.fn(),
  pluginStatus: vi.fn(),
}));
vi.mock('../../subscription-accounts/nativeCli.js', async importOriginal => {
  const cli = await importOriginal<typeof import('../../subscription-accounts/nativeCli.js')>();
  return {
    ...cli,
    readNativeAccount: (...args: Parameters<typeof cli.readNativeAccount>) =>
      args[0] === 'openai' || native.claudeCli ? cli.readNativeAccount(...args) : native.account(...args),
    readNativeAccountUsage: (...args: Parameters<typeof cli.readNativeAccountUsage>) =>
      args[0] === 'openai' ? cli.readNativeAccountUsage(...args) : native.usage(...args),
  };
});
vi.mock('../../maker-host/claudeCliStatusWorkerClient.js', () => ({ readClaudeCliStatusInWorker: native.claudeStatus }));
vi.mock('../../agent-binaries/index.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../agent-binaries/index.js')>(),
  getReadyBinaryPath: (agent: string) => {
    if (agent === 'claude-code' && native.claudeCli) return '/fixture/claude';
    if (agent === 'codex' && native.codexProfile) return '/fixture/codex';
    return null;
  },
}));
vi.mock('../../maker-host/outbound-proxy-resolver.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../maker-host/outbound-proxy-resolver.js')>(),
  resolveDesktopOutboundProxy: async () => null,
}));
vi.mock('../../maker-host/cli-proxy-bridge.js', () => ({ ensureCliProxyBridge: async () => null }));
vi.mock('../../maker-host/codex-custom-context-catalog.js', () => ({ prepareCodexAccountReadCatalog: async () => [] }));
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: native.codexStart,
}));
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      const [file] = args;
      if (!native.codexProfile || file !== path.join(native.codexProfile, 'auth.json')) return fs.open(...args);
      return {
        stat: async (options?: Parameters<typeof statSync>[1]) => statSync(file, options),
        readFile: async () => readFileSync(file, 'utf8'),
        close: async () => {},
      };
    },
    readFile: (...args: Parameters<typeof fs.readFile>) => {
      if (native.codexProfile && args[0] === path.join(native.codexProfile, 'models_cache.json')) return Promise.resolve('{}');
      return fs.readFile(...args);
    },
  };
});
vi.mock('../../subscription-accounts/codexModelSnapshot.js', () => ({
  restoreCodexModelSnapshot: async () => undefined,
  readSavedCodexModelAccount: async () => undefined,
  saveCodexModelSnapshot: async () => true,
  clearCodexModelSnapshot: async () => {},
}));
vi.mock('../../cindy-brain/pluginHarnesses.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../cindy-brain/pluginHarnesses.js')>(),
  getPluginHarnessRegistry: () => ({ list: () => native.pluginHarnesses, onChange: () => () => {} }),
  readPluginHarnessAccountStatus: native.pluginStatus,
  readPluginHarnessUsage: async () => null,
}));
vi.mock('../../subscription-accounts/store.js', async importOriginal => {
  const store = await importOriginal<typeof import('../../subscription-accounts/store.js')>();
  const pool = store.defaultPool();
  return {
    ...store,
    readPool: (provider: string) => provider === 'anthropic' || (provider === 'openai' && native.codexProfile) ? pool : null,
    accountDirectory: (...args: Parameters<typeof store.accountDirectory>) => args[0] === 'openai'
      ? native.codexProfile : store.accountDirectory(...args),
    updatePool: async () => {},
  };
});
vi.mock('../../usage/accountUsageStorage.js', () => ({
  readStoredAccountUsage: async () => null,
  writeStoredAccountUsage: async () => {},
}));
vi.mock('../../maker-host/nativeProviderAuthBinding.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../maker-host/nativeProviderAuthBinding.js')>(),
  isNativeProviderAuthBound: (provider: string) => provider === 'anthropic' || (provider === 'openai' && !!native.codexProfile),
  isNativeProviderAuthSharedSystemCredential: (provider: string) => provider === 'openai' && !!native.codexProfile,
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
  ownerScopedUserDataPath: (...parts: string[]) => path.join(native.root, ...parts),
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
  native.root = mkdtempSync(path.join(tmpdir(), 'quota-overview-'));
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0);
  native.account.mockReset().mockResolvedValue({ authenticated: true, identity: 'first@example.test', plan: 'max' });
  native.usage.mockReset().mockImplementation(async () => ({
    claudeUsage: {
      source: 'oauth-endpoint', updatedAt: Date.now(), scoped: [],
      fiveHour: { utilization: 25, resetsAt: Date.now() / 1000 + 18_000 },
    },
  }));
  native.claudeStatus.mockReset().mockResolvedValue({ loggedIn: true, email: 'claude@example.test', subscriptionType: 'max' });
  native.pluginStatus.mockReset().mockResolvedValue({ state: 'signed-in', identity: { email: 'agy@example.test' } });
  setSubscriptionPoolClaudeModelProbe(discoverModels);
});

afterEach(() => {
  resetClaudeNativeCliForTest();
  native.claudeCli = false;
  native.pluginHarnesses = [];
  native.codexStart.mockReset();
  rmSync(native.root, { recursive: true, force: true });
  native.codexProfile = '';
  setSubscriptionPoolClaudeModelProbe(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const AGY_PROVIDER = 'acp-plugin:antigravity:agy';
const MINUTE_MS = 60_000;
const IDLE_REBUILDS_BEFORE_FIX = 5;

async function elapseIdleSample() {
  for (let minute = 0; minute < 27; minute++) await vi.advanceTimersByTimeAsync(MINUTE_MS);
  await vi.advanceTimersByTimeAsync(59_000);
}

async function acquireOverviewWithAccount(overview: QuotaOverviewService, id: string, email: string) {
  const release = overview.acquire();
  try {
    await vi.waitFor(() => expect(hasConnectedSubscriptionPool(id)).toBe(true));
    overview.rebuildSoon();
    const account = expect.objectContaining({ id, account: email, pooled: true });
    await vi.waitFor(() => expect(overview.latest()?.input.sources).toContainEqual(account));
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

it('does not launch a Claude login check on every idle overview rebuild while the account stays signed in', async () => {
  native.claudeCli = true;
  const overview = new QuotaOverviewService();
  const release = await acquireOverviewWithAccount(overview, 'anthropic', 'claude@example.test');
  try {
    expect(native.claudeStatus).toHaveBeenCalled();
    const initialChecks = native.claudeStatus.mock.calls.length;
    await elapseIdleSample();
    expect(overview.latest()?.input.sources).toContainEqual(expect.objectContaining({ id: 'anthropic', account: 'claude@example.test' }));
    expect(native.claudeStatus.mock.calls.length - initialChecks).toBeLessThan(IDLE_REBUILDS_BEFORE_FIX);
  } finally {
    release();
  }
});

it.each(['locked', 'empty', 'failed'])('limits idle Claude login checks across quota intervals when usage is %s', async scenario => {
  native.claudeCli = true;
  const presence = vi.spyOn(await import('../../sleepAware.js'), 'getSystemPresence');
  if (scenario === 'empty') native.usage.mockResolvedValue({ claudeUsage: null });
  if (scenario === 'failed') native.usage.mockRejectedValue(new Error('usage unavailable'));
  const overview = new QuotaOverviewService();
  const release = await acquireOverviewWithAccount(overview, 'anthropic', 'claude@example.test');
  try {
    if (scenario === 'locked') presence.mockReturnValue('locked');
    const initialReads = native.usage.mock.calls.length;
    for (let interval = 0; interval < 6; interval++) {
      const before = native.claudeStatus.mock.calls.length;
      for (let minute = 0; minute < 30; minute++) await vi.advanceTimersByTimeAsync(MINUTE_MS);
      const checks = native.claudeStatus.mock.calls.length - before;
      expect(checks).toBeGreaterThan(0);
      expect(checks).toBeLessThan(5);
      expect(overview.latest()?.input.sources).toContainEqual(expect.objectContaining({
        id: 'anthropic', account: 'claude@example.test',
      }));
    }
    if (scenario === 'locked') {
      expect(native.usage).toHaveBeenCalledTimes(initialReads);
      presence.mockReturnValue('active');
      await vi.advanceTimersByTimeAsync(5 * MINUTE_MS);
      expect(native.usage).toHaveBeenCalledTimes(initialReads + 1);
    } else {
      expect(native.usage.mock.calls.length).toBeGreaterThan(initialReads);
    }
  } finally {
    release();
  }
});

it('shows the changed Claude identity after the user explicitly refreshes the overview', async () => {
  native.claudeCli = true;
  const overview = new QuotaOverviewService();
  const release = await acquireOverviewWithAccount(overview, 'anthropic', 'claude@example.test');
  try {
    native.claudeStatus.mockResolvedValue({ loggedIn: true, email: 'different@example.test', subscriptionType: 'max' });
    overview.refresh(true);
    await vi.waitFor(() => expect(overview.latest()?.input.sources).toContainEqual(expect.objectContaining({
      id: 'anthropic', account: 'different@example.test',
    })));
  } finally {
    release();
  }
});

it('does not launch an Antigravity account check on every idle overview rebuild with a stable login', async () => {
  native.pluginHarnesses = [{
    key: 'antigravity:agy', ghostId: 'antigravity', harnessId: 'agy', name: 'Antigravity', protocol: 'acp',
    availability: { state: 'available' }, reportsUsage: true,
    accounts: { methods: [{ id: 'browser', label: 'Browser', kind: 'browser' }] },
  }];
  const overview = new QuotaOverviewService();
  const release = overview.acquire();
  const pool = expect.objectContaining({
    providerId: AGY_PROVIDER,
    accounts: [expect.objectContaining({ id: 'default', status: 'ready' })],
  });
  try {
    await vi.waitFor(() => expect(overview.latest()?.routing?.pools).toContainEqual(pool));
    expect(native.pluginStatus).toHaveBeenCalled();
    const initialChecks = native.pluginStatus.mock.calls.length;
    await elapseIdleSample();
    expect(overview.latest()?.routing?.pools).toContainEqual(pool);
    expect(native.pluginStatus.mock.calls.length - initialChecks).toBeLessThan(IDLE_REBUILDS_BEFORE_FIX);
  } finally {
    release();
  }
});

function mockCodexAppServer() {
  native.codexProfile = native.root;
  writeFileSync(path.join(native.codexProfile, 'auth.json'), JSON.stringify({ tokens: { access_token: 'fixture-token', account_id: 'fixture-account' } }));
  const results = {
    initialize: {},
    'account/read': { account: { type: 'chatgpt', email: 'codex@example.test', planType: 'plus' } },
    'account/rateLimits/read': { rateLimits: { planType: 'plus', primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: Date.now() / 1000 + 18_000 } } },
    'model/list': { data: [{ id: 'test-codex' }] },
  };
  native.codexStart.mockImplementation(() => {
    const stdout = new EventEmitter();
    const stdin = Object.assign(new EventEmitter(), {
      write(line: string) {
        const request = JSON.parse(line) as { id?: number; method: keyof typeof results };
        if (request.id === undefined) return;
        const response = { id: request.id, result: results[request.method] };
        queueMicrotask(() => stdout.emit('data', Buffer.from(`${JSON.stringify(response)}\n`)));
      },
      end() { child.emit('close', 0, null); },
    });
    const child = Object.assign(new EventEmitter(), {
      stdin, stdout, stderr: new EventEmitter(), exitCode: null, signalCode: null,
      kill() { child.emit('close', null, 'SIGTERM'); },
      unref() {},
    });
    return child;
  });
  return results;
}

it('reduces short-lived Codex app-servers during idle overview rebuilds and keeps the discovered account and model', async () => {
  mockCodexAppServer();
  const overview = new QuotaOverviewService();
  const release = await acquireOverviewWithAccount(overview, 'openai', 'codex@example.test');
  const account = expect.objectContaining({ id: 'openai', account: 'codex@example.test', pooled: true });
  const model = expect.objectContaining({ id: 'test-codex' });
  try {
    await vi.waitFor(() => expect(readSubscriptionPoolCodexModels()).toContainEqual(model));
    expect(native.codexStart).toHaveBeenCalled();
    const initialStarts = native.codexStart.mock.calls.length;
    await elapseIdleSample();
    expect(overview.latest()?.input.sources).toContainEqual(account);
    expect(readSubscriptionPoolCodexModels()).toContainEqual(model);
    expect(native.codexStart.mock.calls.length - initialStarts).toBeLessThan(3 * IDLE_REBUILDS_BEFORE_FIX);
  } finally {
    release();
  }
});

it('rechecks a bound Claude login without a pool less often than every idle rebuild', async () => {
  native.claudeCli = true;
  const store = await import('../../subscription-accounts/store.js');
  vi.spyOn(store, 'readPool').mockReturnValue(null);
  const overview = new QuotaOverviewService();
  const release = overview.acquire();
  try {
    await vi.waitFor(() => expect(native.claudeStatus).toHaveBeenCalled());
    const before = native.claudeStatus.mock.calls.length;
    await elapseIdleSample();
    const checks = native.claudeStatus.mock.calls.length - before;
    expect(checks).toBeGreaterThan(0);
    expect(checks).toBeLessThan(IDLE_REBUILDS_BEFORE_FIX);
  } finally {
    release();
  }
});

it('periodically discovers changed Codex models and retries a malformed listing while idle', async () => {
  const { refreshSubscriptionPoolCodexModels } = await import('../../subscription-accounts/runtime.js');
  const results: { 'model/list': { data?: { id: string }[] } } = mockCodexAppServer();
  const overview = new QuotaOverviewService();
  const release = await acquireOverviewWithAccount(overview, 'openai', 'codex@example.test');
  const models = () => readSubscriptionPoolCodexModels()?.map(model => model.id);
  try {
    await vi.waitFor(() => expect(models()).toContain('test-codex'));
    results['model/list'] = { data: [{ id: 'new-model' }] };
    const before = native.codexStart.mock.calls.length;
    await elapseIdleSample();
    expect(models()).toContain('new-model');
    expect(native.codexStart.mock.calls.length - before).toBeLessThan(3 * IDLE_REBUILDS_BEFORE_FIX);
    results['model/list'] = {};
    await refreshSubscriptionPoolCodexModels(true, 'openai');
    expect(models()).toContain('new-model');
    results['model/list'] = { data: [{ id: 'recovered-model' }] };
    await elapseIdleSample();
    expect(models()).toContain('recovered-model');
  } finally {
    release();
  }
});

it.each(['picker', 'overview'])('limits device %s checks and notices external Claude logout without a local overview', async source => {
  mockCodexAppServer();
  native.claudeCli = true;
  const service = getDesktopProviderService();
  const list = () => source === 'picker'
    ? service.listProviders({ allowSideEffects: false, picker: { scope: 'available' } })
    : runDeviceLinkInvokeContext({ controllerDeviceId: 'desktop', channel: 'maker:provider:list' },
      () => service.listProviders({ allowSideEffects: false }));
  await list();
  await vi.waitFor(() => {
    expect(readSubscriptionPoolClaudeModels()?.map(model => model.id)).toContain('test-model');
    expect(readSubscriptionPoolCodexModels()?.map(model => model.id)).toContain('test-codex');
  });
  const starts = native.codexStart.mock.calls.length;
  const checks = native.claudeStatus.mock.calls.length;
  for (let i = 0; i < 9; i++) {
    await vi.advanceTimersByTimeAsync(61_000);
    await list();
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(native.codexStart.mock.calls.length - starts).toBeLessThan(21);
  expect(native.claudeStatus.mock.calls.length - checks).toBeLessThan(9);
  native.claudeStatus.mockResolvedValue({ loggedIn: false });
  await vi.advanceTimersByTimeAsync(10 * MINUTE_MS);
  await list();
  await vi.waitFor(() => expect(hasConnectedSubscriptionPool('anthropic')).toBe(false));
  expect((await list()).find(provider => provider.id === 'anthropic')?.connected).toBe(false);
  expect(readSubscriptionPoolClaudeModels() ?? []).toHaveLength(0);
});

it('reduces Codex checks while a device polls the account list and still honors explicit refresh', async () => {
  mockCodexAppServer();
  const { runSubscriptionAccountCommand } = await import('../../subscription-accounts/runtime.js');
  const read = (forceRefresh = false) => runSubscriptionAccountCommand(
    { action: 'read', providerId: 'openai', forceRefresh }, undefined, undefined, { staleWhileRevalidate: true },
  );
  await read();
  const before = native.codexStart.mock.calls.length;
  for (let i = 0; i < 20; i++) {
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await read()).accounts[0]?.identity).toBe('codex@example.test');
    await vi.advanceTimersByTimeAsync(0);
  }
  const after = native.codexStart.mock.calls.length;
  expect(after - before).toBeLessThan(6);
  await read(true);
  expect(native.codexStart.mock.calls.length).toBeGreaterThan(after);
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

it('refreshes Kimi at its reset without counting it as a user action, unlike a manual refresh', async () => {
  const provider = {
    id: 'kimi-plan', displayName: 'Kimi', connected: true, models: [],
    auth: { method: 'oauth', oauth: { tokenUrl: 'https://auth.kimi.com/api/oauth/token' } },
    routing: { pi: { upstream: 'https://api.kimi.com/coding/v1', authStrategy: 'oauth-passthrough' } },
  };
  vi.spyOn(getDesktopProviderService(), 'listProviders').mockResolvedValue([provider] as never);
  accountUsage.setAccountUsageProviderReader(() => provider as never);
  accountUsage.setAccountUsageOAuthReader(() => 'fixture-token', async () => {});
  const fetchUsage = vi.fn<typeof fetch>(async () => Response.json({
    usages: { limit_5h: { used_ratio: '0.8', reset_time: new Date(Date.now() + 6.5 * MINUTE_MS).toISOString() } },
  }));
  accountUsage.setAccountUsageFetch(fetchUsage);
  accountUsage.setAccountUsageNow(() => Date.now());
  const overview = new QuotaOverviewService();
  const release = overview.acquire();
  try {
    await vi.advanceTimersByTimeAsync(5 * MINUTE_MS + 500);
    const reads = fetchUsage.mock.calls.length;
    expect(reads).toBeGreaterThan(0);
    const before = userTokenRequests();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetchUsage.mock.calls.length).toBeGreaterThan(reads);
    expect(userTokenRequests()).toBe(before);
    overview.refresh(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(userTokenRequests()).toBe(before + 1);
  } finally {
    release();
    accountUsage.resetProviderAccountUsageForTest();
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
