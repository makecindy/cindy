import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { providerShareHostPeer } from '@cindy/device-link';
import { DEFAULT_MENUBAR_SETTINGS, type MenubarHelperMessage, type MenubarView } from '../../../shared/menubarQuota';
import type { DeviceLinkDeviceView } from '../../../shared/deviceLinkIpc';
import { emptyMenubarInputs } from '../collect';
import * as subscriptions from '../../device-link/subscriptions';
import type { AgentIslandSessionSnapshot } from '../../../shared/agentIsland';
import type { SubscriptionPoolView } from '../../../shared/subscriptionAccounts';
import type { MenubarCollectDeps } from '../collect';
import { buildUsageWidgetSnapshot } from '../../quota-overview/widgetSnapshot';
const mocks = vi.hoisted(() => ({
  app: { isPackaged: true },
  auth: { mode: 'cloud', dataOwnerId: 'owner' as string | null, ownerGeneration: 1, user: { id: 'member', membershipKind: 'org' } },
  authRealm: 'global',
  balanceEndpoint: 'https://credits.example.test',
  authListeners: new Set<(state: { isAuthenticated: boolean }) => void>(),
  usageListeners: new Set<() => void>(),
  sharedRead: vi.fn(), sharedChanged: null as null | (() => void), sharedAccessEpoch: 0,
  balanceFetch: vi.fn(),
  revision: 0, listeners: new Set<() => void>(), refresh: vi.fn(), collect: vi.fn(),
  quota: null as null | { spend: number; maxBudget: number; currency: string; fetchedAt: number; todaySpend: null },
  activities: [] as AgentIslandSessionSnapshot[], attentionListeners: new Set<() => void>(), publish: vi.fn(),
  openOverviewSession: vi.fn(), openLocalSession: vi.fn(),
  openDeviceManagement: vi.fn(), onHelperMessage: null as null | ((message: MenubarHelperMessage) => void),
  pool: null as SubscriptionPoolView | null, poolRead: vi.fn(), poolRefresh: vi.fn(),
  poolListeners: new Set<() => void>(),
  pluginEngines: [] as import('../../../shared/pluginEngines').PluginEngineView[],
  pluginAccountListeners: new Set<() => void>(), pluginQuotaModelListeners: new Set<() => void>(), pluginPoolRead: vi.fn(),
  pluginQuotaModels: [] as string[],
  pluginUsageRead: vi.fn(),
  pluginEngineListeners: new Set<() => void>(),
  presentationListeners: new Set<() => void>(),
  providerName: 'OpenAI',
  providerCustomName: false,
  applyDraftRoute: vi.fn(),
  settings: {} as Partial<typeof DEFAULT_MENUBAR_SETTINGS>, deviceLink: false, listDevices: vi.fn(), remoteInvoke: vi.fn(),
}));
vi.mock('electron', () => ({ app: mocks.app, Notification: class {} }));
vi.mock('../../agent-island/service.js', () => ({ getAgentIslandService: () => ({
  getTaskOverview: () => mocks.activities,
  openTaskOverviewSession: mocks.openOverviewSession,
  subscribeTaskOverview: (listener: () => void) => {
    mocks.attentionListeners.add(listener);
    return () => mocks.attentionListeners.delete(listener);
  },
  subscribeSessionActivity: () => () => {},
}) }));
vi.mock('../../appCapabilities.js', () => ({
  getAppCapabilities: () => ({ canUseCindyAccountServices: true, canUseDeviceLink: mocks.deviceLink }), requireAppCapability: () => {},
}));
vi.mock('../../appSessionState.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../appSessionState.js')>();
  return { ...actual,
    getActiveAppSession: () => ({ dataOwnerId: mocks.auth.dataOwnerId, mode: mocks.auth.mode, generation: mocks.auth.ownerGeneration }),
  };
});
vi.mock('../../authManager.js', () => ({ getActiveAuthRealm: () => mocks.authRealm, getAuthState: () => mocks.auth, onAuthStateChange: (changed: (state: { isAuthenticated: boolean }) => void) => {
  mocks.authListeners.add(changed); return () => { mocks.authListeners.delete(changed); };
} }));
vi.mock('../../billing/projection.js', async importOriginal => importOriginal());
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => mocks.balanceEndpoint }));
vi.mock('../../deepLink.js', () => ({ openMainWindowDeviceManagement: mocks.openDeviceManagement, openMainWindowSession: mocks.openLocalSession }));
vi.mock('../../device-link/providerShareGuest.js', () => ({
  providerShareAccessEpoch: () => mocks.sharedAccessEpoch,
  getReceivedShares: () => [{ shareId: 'share-one', memberId: 'member', providerId: 'anthropic', providerLabel: 'Claude', owner: { displayName: 'Private sharer' }, status: 'active', hostOnline: true, hostCapable: true }],
  onProviderShareReceivedChanged: (callback: () => void) => { mocks.sharedChanged = callback; return () => { mocks.sharedChanged = null; }; },
}));
vi.mock('../../device-link/providerShareRuntime.js', () => ({ readReceivedProviderShareQuota: (...args: unknown[]) => mocks.sharedRead(...args) }));
vi.mock('../../device-link/index.js', () => ({ getSelfDeviceId: () => 'self', remoteBackgroundInvoke: (...args: unknown[]) => mocks.remoteInvoke(...args) }));
vi.mock('../../device-link/dispatch.desktop.js', () => ({ getActiveControllers: () => subscriptions.getControlControllers() }));
vi.mock('../../device-link/ipc.js', () => ({ handleListDevices: () => mocks.listDevices(), defaultDeps: () => ({}) }));
vi.mock('../../device-link/deviceName.js', () => ({ deviceName: () => 'Fixture' }));
vi.mock('../../i18n.desktop.js', () => ({ getResolvedMainLocale: () => 'en', mainStringKeysUnder: () => [], rawMainString: (key: string) => key }));
vi.mock('../../localDb/ipc/sessions.js', () => ({}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: vi.fn(), info: vi.fn() }) }));
vi.mock('../../maker-host/createDesktopProviderService.js', () => ({ getDesktopProviderService: () => ({ listProviders: async () => mocks.pool ? [{
  id: mocks.pool.providerId, name: mocks.providerName, source: 'builtin', ...(mocks.providerCustomName ? { customName: true as const } : {}), subscriptionAccountPool: mocks.pool.kind, connected: true, auth: { method: 'oauth', native: 'codex' },
}] : [] }) }));
vi.mock('../../maker-host/provider-presentation-store.js', () => ({
  onProviderPresentationChanged: (listener: () => void) => {
    mocks.presentationListeners.add(listener);
    return () => mocks.presentationListeners.delete(listener);
  },
}));
vi.mock('../../subscription-accounts/runtime.js', () => ({
  readSubscriptionPool: (...args: unknown[]) => mocks.poolRead(...args),
  refreshSubscriptionPool: (...args: unknown[]) => mocks.poolRefresh(...args),
  onSubscriptionAccountsChanged: (listener: () => void) => { mocks.poolListeners.add(listener); return () => mocks.poolListeners.delete(listener); },
}));
vi.mock('../../plugin-engine-accounts/runtime.js', () => ({
  readPluginEnginePoolView: (...args: unknown[]) => mocks.pluginPoolRead(...args),
  readLocalPluginAccountQuotaModels: () => mocks.pluginQuotaModels,
  onLocalPluginAccountQuotaModelsChanged: (listener: () => void) => {
    mocks.pluginQuotaModelListeners.add(listener);
    return () => mocks.pluginQuotaModelListeners.delete(listener);
  },
  onPluginEngineAccountsChanged: (listener: () => void) => {
    mocks.pluginAccountListeners.add(listener);
    return () => mocks.pluginAccountListeners.delete(listener);
  },
}));
vi.mock('../../subscription-accounts/store.js', () => ({ readPool: (providerId: string) => providerId === 'openai' ? mocks.pool : null }));
vi.mock('../../cindy-brain/pluginHarnesses.js', () => ({
  readPluginHarnessUsage: (key: string) => mocks.pluginUsageRead(key),
}));
vi.mock('../../maker-ipc/pluginEnginesIpc.js', () => ({
  listPluginEngineViews: () => mocks.pluginEngines,
  onPluginEnginesChanged: (listener: () => void) => {
    mocks.pluginEngineListeners.add(listener);
    return () => mocks.pluginEngineListeners.delete(listener);
  },
}));
vi.mock('../../maker-ipc/appDefaultModelControl.js', () => ({}));
vi.mock('../../maker-ipc/register.js', () => ({ applyNewMakerDraftRoute: (route: unknown) => mocks.applyDraftRoute(route) }));
vi.mock('../../maker-ipc/usage.js', () => ({}));
vi.mock('../../notificationService.js', () => ({}));
vi.mock('../../serverApiClient.desktop.js', () => ({ serverApiFetch: (...args: unknown[]) => mocks.balanceFetch(...args) }));
vi.mock('../../usage/claudeAccountUsage.js', () => ({ readClaudeAccountUsageRevision: () => mocks.revision, observeClaudeAccountUsage: (listener: () => void) => { mocks.listeners.add(listener); return () => { mocks.listeners.delete(listener); }; }, triggerClaudeAccountUsageRefresh: () => mocks.refresh(), readClaudeAccountUsageSnapshot: () => mocks.quota }));
vi.mock('../../usage/ledgerCurrency.js', () => ({ currentLedgerCurrency: () => 'USD' }));
vi.mock('../../usage/usageHistory.js', () => ({}));
vi.mock('../../usageBroadcaster.js', () => ({
  observeUsageChanges: (listener: () => void) => {
    mocks.usageListeners.add(listener);
    return () => { mocks.usageListeners.delete(listener); };
  },
}));
vi.mock('../settingsStore.js', () => ({ readMenubarSettings: () => ({ ...DEFAULT_MENUBAR_SETTINGS, ...mocks.settings }), writeMenubarSettings: (value: object) => ({ ...DEFAULT_MENUBAR_SETTINGS, ...value }) }));
vi.mock('../MacMenubarNativeHost.js', () => ({ MacMenubarNativeHost: class {
  constructor(options: { onMessage: (message: MenubarHelperMessage) => void }) { mocks.onHelperMessage = options.onMessage; }
  resetFailure() {} prepare() {} suspend() {} stop() {} publish(view: unknown) { mocks.publish(view); }
} }));
vi.mock('../creditSamples.js', () => ({ CreditSampleStore: class { record() { return []; } }, estimateDailyBurn: () => null, largestCreditSample: () => null }));
vi.mock('../collect.js', async (importOriginal) => ({ ...await importOriginal<typeof import('../collect')>(), collectMenubarInputs: (...args: unknown[]) => mocks.collect(...args) }));
import { MenubarService } from '../service';
import { QuotaPanelController, refreshQuotaPanelsControlState } from '../../quota-overview/panelController';
import { acceptMenubarDeviceIconPrefs, resetMenubarDeviceIconPrefsForTests } from '../deviceIcons';
import { getQuotaOverviewService, QuotaOverviewService, readUsageWidgetSnapshot } from '../../quota-overview/service';
import { beginAppSessionBoundary } from '../../appSessionState';
import { registerMenubarRouteCatalogRefresh } from '../routeConfig';
const { collectMenubarInputs: collectActual } = await vi.importActual<typeof import('../collect')>('../collect');
let overview: QuotaOverviewService;
beforeEach(() => {
  overview = new QuotaOverviewService();
  mocks.app.isPackaged = true;
  vi.useFakeTimers(); mocks.revision = 0; mocks.listeners.clear(); mocks.refresh.mockReset(); mocks.collect.mockReset();
  mocks.sharedRead.mockReset(); mocks.sharedChanged = null; mocks.sharedAccessEpoch = 0;
  mocks.balanceFetch.mockReset(); mocks.auth.user.membershipKind = 'org';
  mocks.authRealm = 'global'; mocks.balanceEndpoint = 'https://credits.example.test';
  mocks.authListeners.clear(); mocks.usageListeners.clear();
  mocks.auth.mode = 'cloud'; mocks.auth.dataOwnerId = 'owner'; mocks.auth.ownerGeneration = 1;
  mocks.activities = []; mocks.attentionListeners.clear(); mocks.publish.mockReset();
  mocks.openOverviewSession.mockReset(); mocks.openLocalSession.mockReset();
  mocks.openDeviceManagement.mockReset(); mocks.onHelperMessage = null;
  mocks.pool = null; mocks.poolRead.mockReset(); mocks.poolRefresh.mockReset(); mocks.poolListeners.clear();
  mocks.pluginPoolRead.mockReset(); mocks.pluginAccountListeners.clear(); mocks.pluginQuotaModelListeners.clear(); mocks.pluginQuotaModels = [];
  mocks.pluginEngines = []; mocks.pluginUsageRead.mockReset(); mocks.pluginEngineListeners.clear();
  mocks.presentationListeners.clear(); mocks.providerName = 'OpenAI'; mocks.providerCustomName = false;
  mocks.applyDraftRoute.mockReset();
  mocks.settings = {}; mocks.deviceLink = false; mocks.listDevices.mockReset(); mocks.remoteInvoke.mockReset();
  subscriptions.__testing.reset();
  mocks.quota = { spend: 2, maxBudget: 10, currency: 'CNY', fetchedAt: Date.now(), todaySpend: null };
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); resetMenubarDeviceIconPrefsForTests(); });

function creditUsageFixture(available = '7') {
  return {
    available,
    plan: { remaining: available, used: '0', total: available },
    purchased: { remaining: '0', used: '0', total: '0' },
    promotional: { remaining: '0', used: '0', total: '0' },
    promotionalGrants: [],
    promotionalGrantsComplete: true,
    promotionalGrantConsistency: 'OBSERVED' as const,
    ledgerUpdatedAt: null,
    scale: 9,
    observedAt: new Date().toISOString(),
  };
}

// Unit, engineering-conventions §3.2 & server-channel-review: acquire -> real collector -> balance read.
// Existing tests only checked 429 vs 404, missing 503/5xx/network amplification where a failing
// server got hit twice per rebuild (/credit-usage then /balance). Only 404/405/501 may fall back.
it.each([
  { statusCode: 429, fallback: false },
  { statusCode: 503, fallback: false },
  { statusCode: 500, fallback: false },
  { statusCode: 502, fallback: false },
  { statusCode: 504, fallback: false },
  { statusCode: 401, fallback: false },
  { statusCode: 0, fallback: false },
  { statusCode: 404, fallback: true },
  { statusCode: 405, fallback: true },
  { statusCode: 501, fallback: true },
])('handles credit usage HTTP $statusCode (fallback=$fallback)', async ({ statusCode, fallback }) => {
  mocks.auth.user.membershipKind = 'personal';
  mocks.balanceFetch.mockRejectedValueOnce(Object.assign(new Error('unavailable'), { statusCode }));
  mocks.balanceFetch.mockResolvedValue({ available: '7', planCredits: '7', purchasedCredits: '0', promotionalCredits: '0',
    scale: 9, observedAt: new Date().toISOString() });
  mocks.collect.mockImplementation((deps: MenubarCollectDeps) => collectActual({ ...deps,
    readUsage: async () => null, activities: () => [],
  }));
  const release = overview.acquire();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.balanceFetch.mock.calls.map(([path]) => path)).toEqual(fallback
      ? ['/api/model-access/credit-usage', '/api/model-access/balance'] : ['/api/model-access/credit-usage']);
    expect(overview.latest()?.input.sources.filter(source => source.kind === 'balance')).toHaveLength(fallback ? 1 : 0);
  } finally { release(); }
});

// Unit, server-channel-review: production 503 storm on ios12-mac_mini_m1 sent 10 rounds (20 GETs)
// in 32s because failed balance reads set no cooldown while usage broadcasts kept triggering rebuilds.
// Minimal failing input: one 503 followed by repeated usage broadcasts within 32s, then backoff & recovery.
it('backs off exponentially with jitter after 503 and resets cooldown after recovery', async () => {
  const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.5); // +10% jitter -> 33s, 66s
  mocks.auth.user.membershipKind = 'personal';
  mocks.collect.mockImplementation((deps: MenubarCollectDeps) => collectActual({ ...deps,
    readUsage: async () => null, activities: () => [],
  }));
  mocks.balanceFetch.mockRejectedValue(Object.assign(new Error('请求失败 (503)'), { statusCode: 503 }));
  const triggerUsageRebuild = async () => {
    for (const listener of mocks.usageListeners) listener();
    await vi.advanceTimersByTimeAsync(400);
  };
  const release = overview.acquire();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.balanceFetch.mock.calls.map(([path]) => path)).toEqual(['/api/model-access/credit-usage']);

    // Simulate 9 more rebuild triggers across 30s (within the 33s first backoff window).
    for (let i = 0; i < 9; i++) {
      await vi.advanceTimersByTimeAsync(2_600);
      await triggerUsageRebuild();
    }
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(1);

    // Advance past 33s first backoff -> 2nd attempt fires and gets 503 -> backs off 66s.
    await vi.advanceTimersByTimeAsync(6_000);
    await triggerUsageRebuild();
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(2);

    // Still inside 66s second backoff at +60s -> blocked.
    await vi.advanceTimersByTimeAsync(60_000);
    await triggerUsageRebuild();
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(2);

    // Advance past 66s -> 3rd attempt succeeds, populating balance and resetting backoff.
    mocks.balanceFetch.mockResolvedValueOnce(creditUsageFixture('12'));
    await vi.advanceTimersByTimeAsync(6_000);
    await triggerUsageRebuild();
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(3);
    expect(overview.latest()?.input.sources.filter(source => source.kind === 'balance')).toHaveLength(1);

    // After normal closed freshness expires (10 min), a new 503 starts fresh at 33s (not 132s)
    // and keeps showing the last known balance while backed off.
    mocks.balanceFetch.mockRejectedValueOnce(Object.assign(new Error('请求失败 (503)'), { statusCode: 503 }));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await triggerUsageRebuild();
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(4);
    expect(overview.latest()?.input.sources.filter(source => source.kind === 'balance')).toHaveLength(1);

    // Inside fresh 33s window -> skipped; past 33s -> retries (proving backoff reset on recovery).
    await vi.advanceTimersByTimeAsync(30_000);
    await triggerUsageRebuild();
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(4);
    mocks.balanceFetch.mockResolvedValueOnce(creditUsageFixture('11'));
    await vi.advanceTimersByTimeAsync(4_000);
    await triggerUsageRebuild();
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(5);
  } finally {
    release();
    randomSpy.mockRestore();
  }
});

// Unit, server-channel-review: a server Retry-After longer than local backoff must govern cooldown.
it('respects a server Retry-After longer than local balance backoff', async () => {
  const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
  mocks.auth.user.membershipKind = 'personal';
  mocks.collect.mockImplementation((deps: MenubarCollectDeps) => collectActual({ ...deps,
    readUsage: async () => null, activities: () => [],
  }));
  const release = overview.acquire();
  try {
    mocks.balanceFetch.mockRejectedValueOnce(
      Object.assign(new Error('请求失败 (503)'), { statusCode: 503, retryAt: Date.now() + 120_000 }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    for (const listener of mocks.usageListeners) listener();
    await vi.advanceTimersByTimeAsync(400);
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(1);

    mocks.balanceFetch.mockResolvedValueOnce(creditUsageFixture('9'));
    await vi.advanceTimersByTimeAsync(60_000);
    for (const listener of mocks.usageListeners) listener();
    await vi.advanceTimersByTimeAsync(400);
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(2);
  } finally {
    release();
    randomSpy.mockRestore();
  }
});

// Unit, PR #14306 Codex review: repeated explicit refreshes rejected locally by the shared
// Retry-After gate never hit the server and must not escalate local exponential backoff.
it('does not escalate balance backoff on transport-gated manual refreshes or shared deadlines', async () => {
  const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0); // 30s -> 60s -> 120s ...
  mocks.auth.user.membershipKind = 'personal';
  mocks.collect.mockImplementation((deps: MenubarCollectDeps) => collectActual({ ...deps,
    readUsage: async () => null, activities: () => [],
  }));
  const triggerUsageRebuild = async () => {
    for (const listener of mocks.usageListeners) listener();
    await vi.advanceTimersByTimeAsync(400);
  };
  const release = overview.acquire();
  try {
    // 1. Initial physical 503 with 45s Retry-After sets failures=1 and retryAt=+45s.
    const deadline = Date.now() + 45_000;
    mocks.balanceFetch.mockRejectedValueOnce(
      Object.assign(new Error('请求失败 (503)'), { statusCode: 503, retryAt: deadline }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(1);

    // 2. Five repeated manual refreshes during the 45s window are transport-gated before HTTP.
    mocks.balanceFetch.mockRejectedValue(
      Object.assign(new Error('Credit usage is temporarily unavailable'), {
        statusCode: 503, retryAt: deadline, transportGated: true,
      }),
    );
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(5_000);
      overview.refresh(true);
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(6);

    // 3. Ordinary rebuild right after the 45s Retry-After expires must immediately retry
    // (previously the 5 gated refreshes escalated retryAtMs up to the 10-minute cap).
    mocks.balanceFetch.mockResolvedValueOnce(creditUsageFixture('14'));
    await vi.advanceTimersByTimeAsync(20_000);
    await triggerUsageRebuild();
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(7);
    expect(overview.latest()?.input.sources.filter(source => source.kind === 'balance')).toHaveLength(1);

    // 4. Symmetric path: first encounter is transport-gated by another reader's 15s Retry-After.
    // Wait only the 15s server deadline, and keep failure count at 0 until a physical failure occurs.
    const sharedDeadline = Date.now() + 10 * 60_000 + 15_000;
    mocks.balanceFetch.mockRejectedValueOnce(
      Object.assign(new Error('Credit usage is temporarily unavailable'), {
        statusCode: 503, retryAt: sharedDeadline, transportGated: true,
      }),
    );
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await triggerUsageRebuild();
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(8);

    // Blocked at +10s, probes at +15s (not +30s). If that physical probe fails, next backoff is 30s (step 1).
    await vi.advanceTimersByTimeAsync(10_000);
    await triggerUsageRebuild();
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(8);

    mocks.balanceFetch.mockRejectedValueOnce(Object.assign(new Error('请求失败 (503)'), { statusCode: 503 }));
    await vi.advanceTimersByTimeAsync(5_000);
    await triggerUsageRebuild();
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(9);

    mocks.balanceFetch.mockResolvedValueOnce(creditUsageFixture('13'));
    await vi.advanceTimersByTimeAsync(30_000);
    await triggerUsageRebuild();
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(10);
  } finally {
    release();
    randomSpy.mockRestore();
  }
});

// Unit: concurrent callers for the same account share one in-flight read and one backoff step.
it('coalesces concurrent balance reads and increments backoff only once per failed attempt', async () => {
  const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0); // 30s for 1st failure, 60s for 2nd
  mocks.auth.user.membershipKind = 'personal';
  let rejectFetch!: (error: Error) => void;
  mocks.balanceFetch.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectFetch = reject; }));
  try {
    const first = overview['readBalance'](false, Date.now());
    const second = overview['readBalance'](false, Date.now());
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(1);
    rejectFetch(Object.assign(new Error('请求失败 (503)'), { statusCode: 503 }));
    expect(await Promise.all([first, second])).toEqual([null, null]);

    // Still backed off at +29s, retries at +30s (proving failure count is 1, not 2).
    expect(await overview['readBalance'](false, Date.now() + 29_000)).toBeNull();
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(1);
    mocks.balanceFetch.mockResolvedValueOnce(creditUsageFixture('8'));
    const recovered = await overview['readBalance'](false, Date.now() + 30_000);
    expect(recovered?.available).toBe(8);
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(2);
  } finally {
    randomSpy.mockRestore();
  }
});

// Unit: account/realm/endpoint switch, sign-out and manual refresh must not stay stuck in old cooldown.
it.each(['account', 'realm', 'endpoint', 'sign-out', 'manual-refresh'] as const)(
  'clears or bypasses balance 503 cooldown immediately on %s',
  async trigger => {
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
    mocks.auth.user.membershipKind = 'personal';
    mocks.collect.mockImplementation((deps: MenubarCollectDeps) => collectActual({ ...deps,
      readUsage: async () => null, activities: () => [],
    }));
    mocks.balanceFetch.mockRejectedValueOnce(Object.assign(new Error('请求失败 (503)'), { statusCode: 503 }));
    const release = overview.acquire();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.balanceFetch).toHaveBeenCalledTimes(1);

      mocks.balanceFetch.mockResolvedValueOnce(creditUsageFixture('15'));
      await vi.advanceTimersByTimeAsync(1_000);
      if (trigger === 'account') {
        mocks.auth.dataOwnerId = 'owner-b';
        mocks.auth.ownerGeneration++;
        for (const listener of mocks.authListeners) listener({ isAuthenticated: true });
        await vi.advanceTimersByTimeAsync(400);
      } else if (trigger === 'realm') {
        mocks.authRealm = 'cn';
        overview.rebuildSoon();
        await vi.advanceTimersByTimeAsync(0);
      } else if (trigger === 'endpoint') {
        mocks.balanceEndpoint = 'https://credits-cn.example.test';
        overview.rebuildSoon();
        await vi.advanceTimersByTimeAsync(0);
      } else if (trigger === 'sign-out') {
        for (const listener of mocks.authListeners) listener({ isAuthenticated: false });
        await vi.advanceTimersByTimeAsync(400);
        for (const listener of mocks.authListeners) listener({ isAuthenticated: true });
        await vi.advanceTimersByTimeAsync(400);
      } else {
        overview.refresh(true);
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(mocks.balanceFetch).toHaveBeenCalledTimes(2);
      expect(overview.latest()?.input.sources.filter(source => source.kind === 'balance')).toHaveLength(1);
    } finally {
      release();
      randomSpy.mockRestore();
    }
  },
);

// Same public collection path: a generation change during credit reading must
// stop the old collection before it asks /balance using the newer account state.
it('does not fall back to balance after the account generation changes during a credit read', async () => {
  mocks.auth.user.membershipKind = 'personal';
  let reject!: (reason: Error) => void;
  mocks.balanceFetch.mockImplementationOnce(() => new Promise((_resolve, no) => { reject = no; }));
  mocks.collect.mockImplementation((deps: MenubarCollectDeps) => collectActual({ ...deps,
    readUsage: async () => null, activities: () => [],
  }));
  const release = overview.acquire();
  try {
    await vi.advanceTimersByTimeAsync(0);
    mocks.auth.ownerGeneration++;
    reject(new Error('obsolete read'));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.balanceFetch.mock.calls.map(([path]) => path)).toEqual(['/api/model-access/credit-usage']);
    expect(overview.latest()).toBeNull();
  } finally { release(); }
});

// Unit (#13776): pausing an account changes its pool without changing the engine catalog.
it('removes a paused plugin account from the live overview on its pool notification', async () => {
  const providerId = 'acp-plugin:agy:agy';
  mocks.pluginEngines = [{ key: 'agy:agy', providerId, ghostId: 'agy', harnessId: 'agy', name: 'Antigravity',
    availability: { state: 'available' }, reportsUsage: true, models: [], permissionModes: [], defaultPermissionMode: 'ask',
    accounts: { methods: [{ id: 'login', label: 'Login', kind: 'browser' }] } }];
  const account = { id: 'extra', paused: false, limit: 1, weight: 1, directory: '', running: 0,
    status: 'ready' as const, usage: { plugin: { updatedAt: Date.now(), windows: [{ label: 'Weekly', remainingPercent: 61 }] } } };
  mocks.pluginPoolRead.mockResolvedValue({ providerId, configured: true, strategy: 'rotate', accounts: [account] });
  mocks.collect.mockImplementation((deps: MenubarCollectDeps) => collectActual({ ...deps,
    readUsage: async () => null, readBalance: async () => null, activities: () => [],
  }));
  const stop = overview.acquire();
  await vi.advanceTimersByTimeAsync(0);
  expect(overview.latest()?.view.sources).toMatchObject([{ id: providerId + ':account:extra', value: '61' }]);
  account.paused = true;
  for (const notify of mocks.pluginAccountListeners) notify();
  await vi.advanceTimersByTimeAsync(400);
  expect(overview.latest()?.view.sources).toEqual([]);
  stop();
  expect(mocks.pluginAccountListeners.size).toBe(0);
});

// Unit #14837: the real overview collector must repaint on evidence alone, even though
// the reserved lease already exists and neither the task list nor usage accounting emits.
it('coalesces plugin model evidence notifications into one overview and widget update', async () => {
  const providerId = 'acp-plugin:agy:agy';
  mocks.pluginEngines = [{ key: 'agy:agy', providerId, ghostId: 'agy', harnessId: 'agy', name: 'Antigravity',
    availability: { state: 'available' }, reportsUsage: true, models: [], permissionModes: [], defaultPermissionMode: 'ask',
    accounts: { methods: [{ id: 'login', label: 'Login', kind: 'browser' }] } }];
  const account = { id: 'default', paused: false, limit: 1, weight: 1, directory: '', running: 1,
    status: 'ready' as const, usage: { plugin: { updatedAt: Date.now(), windows: [
      { label: 'Gemini Models · weekly', models: ['gemini-neon'], remainingPercent: 91, windowMinutes: 10080 },
      { label: 'Claude and GPT models · weekly', models: ['claude-sonnet'], remainingPercent: 21, windowMinutes: 10080 },
    ] } } };
  mocks.pluginPoolRead.mockResolvedValue({ providerId, configured: true, strategy: 'rotate', accounts: [account] });
  mocks.pluginQuotaModels = ['gemini-neon'];
  mocks.collect.mockImplementation((deps: MenubarCollectDeps) => collectActual({ ...deps,
    readUsage: async () => null, readBalance: async () => null, activities: () => [],
  }));
  const stop = overview.acquire();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(overview.latest()?.view.sources[0]).toMatchObject({ id: providerId, value: '91' });
    const readsBefore = mocks.pluginPoolRead.mock.calls.length;
    mocks.pluginQuotaModels = ['claude-sonnet'];
    for (let i = 0; i < 3; i++) for (const notify of mocks.pluginQuotaModelListeners) notify();
    await vi.advanceTimersByTimeAsync(400);
    const view = overview.latest()?.view;
    expect(view?.sources[0]).toMatchObject({ id: providerId, value: '21' });
    expect(view && buildUsageWidgetSnapshot(view, Date.now(), () => null)?.sources[0]).toMatchObject({ id: providerId, value: '21' });
    expect(mocks.pluginPoolRead).toHaveBeenCalledTimes(readsBefore + 1);
  } finally { stop(); }
  expect(mocks.pluginQuotaModelListeners.size).toBe(0);
});

// #10110 review, unit: real native refresh message -> overview -> collector ->
// panel/widget. A cached DTO alone never exercises the explicit-refresh path;
// runtime.test.ts separately covers the real 30s/180s cache and native reads.
// #10405 extends the same user entry to a named target; readPool only accepts kinds,
// so the old overview gate discarded it before the collector could show its accounts.
it.each(['openai', 'legacy-target'])('refreshes the %s account pool through the native refresh button', async providerId => {
  mocks.pool = { providerId, kind: 'openai', configured: true, strategy: 'rotate', accounts: [{
    id: 'extra', paused: false, limit: 4, weight: 1, directory: '/fixture/extra', running: 0,
    identity: 'extra@example.com', status: 'ready', usage: { codex: { credits: null, buckets: { codex: {
      limitId: 'codex', limitName: null, updatedAt: Date.now(), primary: null,
      secondary: { usedPercent: 20, windowMinutes: 10_080, resetsAt: Date.now() / 1000 + 86_400 },
    } } } },
  }] };
  const fresh = structuredClone(mocks.pool);
  fresh.accounts[0].usage!.codex!.buckets.codex.secondary!.usedPercent = 70;
  mocks.poolRead.mockImplementation(async () => mocks.pool);
  mocks.poolRefresh.mockImplementation(async (_provider, force) => force ? fresh : mocks.pool);
  mocks.collect.mockImplementation((deps: MenubarCollectDeps) => collectActual({ ...deps,
    readUsage: async () => null, readBalance: async () => null, activities: () => [],
  }));
  const service = new MenubarService({ openNewTask() {}, overview });
  service.init();
  await vi.advanceTimersByTimeAsync(0);
  expect(overview.latest()?.view.sources).toMatchObject([{ fill: 0.8 }]);
  mocks.onHelperMessage?.({ type: 'refresh' });
  await vi.advanceTimersByTimeAsync(400);
  const view = overview.latest()!.view;
  expect(view.sources).toMatchObject([{ fill: 0.3 }]);
  expect(buildUsageWidgetSnapshot(view, Date.now(), () => null)?.sources).toMatchObject([{ fill: 0.3 }]);
  service.stop();
});

// #10110, unit: the real overview -> collector -> panel/widget projection must react to
// account changes. Earlier tests mocked the collector and only covered ledger invalidation.
// Minimal input: one pooled account changes its quota, then is removed during a read.
it('refreshes pooled quota in panel and widgets and rejects a read overtaken by account removal', async () => {
  mocks.pool = { providerId: 'openai', configured: true, strategy: 'rotate', accounts: [{
    id: 'extra', paused: false, limit: 4, weight: 1, directory: '/fixture/extra', running: 0,
    identity: 'extra@example.com', plan: 'pro', status: 'ready', usage: { codex: { credits: null, buckets: {
      codex: { limitId: 'codex', limitName: null, updatedAt: Date.now(), primary: null,
        secondary: { usedPercent: 20, windowMinutes: 10_080, resetsAt: Date.now() / 1000 + 86_400 } },
    } } },
  }] };
  mocks.poolRead.mockImplementation(async () => mocks.pool);
  mocks.collect.mockImplementation((deps: MenubarCollectDeps) => collectActual({ ...deps,
    readUsage: async () => null, readBalance: async () => null, activities: () => [],
  }));
  const stop = overview.acquire();
  const published: number[] = [];
  const unsubscribe = overview.subscribe(build => published.push(build.view.sources.length));
  await vi.advanceTimersByTimeAsync(0);
  expect(overview.latest()?.view.sources).toMatchObject([{ id: 'openai:account:extra', fill: 0.8 }]);
  mocks.pool.accounts[0].usage!.codex!.buckets.codex.secondary!.usedPercent = 60;
  for (const listener of mocks.poolListeners) listener();
  await vi.advanceTimersByTimeAsync(400);
  const view = overview.latest()!.view;
  expect(view.sources).toMatchObject([{ fill: 0.4 }]);
  expect(buildUsageWidgetSnapshot(view, Date.now(), () => null)?.sources).toMatchObject([{ id: 'openai:account:extra', fill: 0.4 }]);
  let finish!: (pool: SubscriptionPoolView) => void;
  const old = mocks.pool;
  mocks.poolRead.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  overview.rebuildSoon();
  await vi.advanceTimersByTimeAsync(0);
  mocks.pool = { ...old, accounts: [] };
  for (const listener of mocks.poolListeners) listener();
  published.length = 0;
  finish(old);
  await vi.advanceTimersByTimeAsync(400);
  expect(published).toEqual([0]);
  unsubscribe(); stop();
  expect(mocks.poolListeners.size).toBe(0);
});

// Unit: unread updates bypass slow usage collection, survive rebuilds and detach on stop.
it('updates the native count immediately while a usage rebuild is still pending', async () => {
  const service = new MenubarService({ openNewTask() {}, overview });
  const collected = emptyMenubarInputs(Date.now(), 'Fixture');
  mocks.activities = [activity('one'), activity('two')];
  subscriptions.subscribe('phone', ['session:chat']);
  mocks.collect.mockResolvedValue(collected);
  service.init();
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.publish).toHaveBeenLastCalledWith(expect.objectContaining({ attentionCount: 2, remotelyControlled: true }));
  let resolve!: (value: typeof collected) => void;
  mocks.collect.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  overview.rebuildSoon();
  await vi.advanceTimersByTimeAsync(0);
  mocks.activities = [];
  for (const listener of mocks.attentionListeners) listener();
  subscriptions.clearAll();
  service.refreshControlState();
  expect(mocks.publish).toHaveBeenLastCalledWith(expect.objectContaining({ attentionCount: 0, remotelyControlled: false }));
  resolve(collected);
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.publish).toHaveBeenLastCalledWith(expect.objectContaining({ attentionCount: 0, remotelyControlled: false }));
  service.stop();
  expect(mocks.attentionListeners.size).toBe(0);
});

function activity(sessionId: string): AgentIslandSessionSnapshot {
  return {
    sessionId, title: sessionId, projectName: null, detail: 'Latest reply', compactDetail: 'Latest reply',
    messagePreview: { id: 'reply', kind: 'assistant', text: 'Latest reply' }, phase: 'completed',
    agentKind: 'codex', permissionAction: null, attention: true, activityLines: [], startedAt: 1, lastActivityAt: 2,
  };
}

// Unit: the old count-only subscription misses content changes and cannot route remote companions.
it('updates same-count unread content immediately and opens through the island handoff', async () => {
  const service = new MenubarService({ openNewTask() {}, overview });
  mocks.activities = [activity('remote-companion')];
  mocks.collect.mockResolvedValue(emptyMenubarInputs(Date.now(), 'Fixture'));
  service.init();
  await vi.advanceTimersByTimeAsync(0);
  mocks.activities = [{ ...activity('remote-companion'), messagePreview: { id: 'new', kind: 'assistant', text: 'New reply' } }];
  for (const listener of mocks.attentionListeners) listener();
  expect(mocks.publish).toHaveBeenLastCalledWith(expect.objectContaining({ attentionCount: 1,
    activities: [expect.objectContaining({ sessionId: 'remote-companion', preview: 'New reply' })],
  }));
  expect(mocks.activities[0]?.attention).toBe(true);
  mocks.onHelperMessage?.({ type: 'open-session', sessionId: 'remote-companion' });
  expect(mocks.openOverviewSession).toHaveBeenCalledWith('remote-companion');
  expect(mocks.openLocalSession).not.toHaveBeenCalled();
  mocks.onHelperMessage?.({ type: 'open-session', sessionId: 'usage-only' });
  expect(mocks.openLocalSession).toHaveBeenCalledWith('usage-only');
  service.stop();
});

// Unit: privacy applies to live message previews as well as the older usage list.
it('masks companion names and message bodies in privacy mode', async () => {
  const service = new MenubarService({ openNewTask() {}, overview });
  mocks.activities = [{ ...activity('companion'), companion: { name: 'Private name', hue: 'blue', glyph: 'P', glyphIsInitial: true } }];
  mocks.collect.mockResolvedValue(emptyMenubarInputs(Date.now(), 'Fixture'));
  service.init();
  await vi.advanceTimersByTimeAsync(0);
  mocks.onHelperMessage?.({ type: 'settings', patch: { privacy: true } });
  await vi.advanceTimersByTimeAsync(0);
  const view = mocks.publish.mock.calls.at(-1)?.[0];
  expect(view.activities[0]).toMatchObject({ title: 'menubar.ui.privateCompanion', preview: 'menubar.ui.activityCompleted' });
  expect(JSON.stringify(view)).not.toContain('Private name');
  expect(JSON.stringify(view)).not.toContain('Latest reply');
  service.stop();
});

/** Who the last published view says is controlling this computer, as its device rows name them. */
const controllingNames = () => (mocks.publish.mock.lastCall?.[0] as MenubarView | undefined)?.devices
  ?.filter(row => row.controlling).map(row => row.name);

// Unit regression: dev builds forced the native indicator on with no controllers.
// Existing coverage only used packaged builds; exercise the published state in both modes.
it.each([true, false])('lights only for active controllers and clears on exit (packaged=%s)', async (isPackaged) => {
  mocks.app.isPackaged = isPackaged;
  const service = new MenubarService({ openNewTask() {}, overview });
  mocks.collect.mockResolvedValue(emptyMenubarInputs(Date.now(), 'Fixture'));
  subscriptions.subscribe('phone', ['sessions', 'fs-watch:/repo']);
  service.init();
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.publish).toHaveBeenLastCalledWith(expect.objectContaining({ remotelyControlled: false }));
  subscriptions.subscribe('phone', ['session:chat']);
  subscriptions.updateControllerMetadata('phone', 'Dash’s iPhone');
  service.refreshControlState();
  expect(mocks.publish).toHaveBeenLastCalledWith(expect.objectContaining({ remotelyControlled: true }));
  expect(controllingNames()).toEqual(['Dash’s iPhone']);
  subscriptions.updateControllerMetadata('phone', 'Travel iPhone');
  service.refreshControlState();
  expect(controllingNames()).toEqual(['Travel iPhone']);
  mocks.onHelperMessage?.({ type: 'open-device-management' });
  expect(mocks.openDeviceManagement).toHaveBeenCalledOnce();
  mocks.publish.mockClear();
  subscriptions.subscribe('mac', ['*']);
  subscriptions.updateControllerMetadata('mac', 'MacBook Air');
  service.refreshControlState();
  expect(controllingNames()).toEqual(['MacBook Air', 'Travel iPhone']);
  subscriptions.clearController('phone');
  service.refreshControlState();
  expect(mocks.publish).toHaveBeenLastCalledWith(expect.objectContaining({ remotelyControlled: true }));
  expect(controllingNames()).toEqual(['MacBook Air']);
  mocks.publish.mockClear();
  service.refreshControlState();
  expect(mocks.publish).not.toHaveBeenCalled();
  subscriptions.clearController('mac');
  service.refreshControlState();
  // No directory was read and nothing controls this computer: no device chip.
  expect(mocks.publish).toHaveBeenLastCalledWith(expect.objectContaining({ remotelyControlled: false, devices: [] }));
  service.stop();
});

// 2026-12-05 owner request (the remote-control strip leaves the overview for a header device chip),
// unit: real QuotaPanelController -> overview -> device directory. The chip and its page list the
// account's devices from the directory the overview already reads for shared quota, so they add no
// server read; another person's share device stays out, and Hide personal information names each
// device by its kind. Minimal input: this computer, a phone, an offline PC and a share host; then
// every directory read failing for half an hour.
it('lists the account devices from the directory the overview already reads', async () => {
  overview = new QuotaOverviewService();
  mocks.deviceLink = true;
  const device = (deviceId: string, name: string, extra: Partial<DeviceLinkDeviceView> = {}): DeviceLinkDeviceView => ({
    deviceId, name, platform: 'darwin', appVersion: null, lastSeenAt: null, online: true, busy: false,
    remoteControlEnabled: true, controlEnabled: true, isSelf: false, ...extra,
  });
  // Phones and tablets report no model (mobile hello has no deviceInfo); only names tell a tablet.
  const devices = [
    device('pc', 'Office PC', { platform: 'win32', online: false, lastSeenAt: new Date(Date.now() - 3_600_000).toISOString() }),
    device(providerShareHostPeer('share-one', 'host'), 'Friend’s Mac'),
    device('phone', 'Dash’s iPhone', { platform: 'ios', deviceInfo: { modelLabel: 'iPhone 17' } }),
    device('ipad', 'Kitchen', { platform: 'ios', selfName: 'iPad' }),
    device('tab', 'Galaxy Tab S9', { platform: 'android' }),
    device('self', 'Studio', { isSelf: true }),
  ];
  mocks.listDevices.mockResolvedValue({ devices });
  mocks.collect.mockImplementation(async (deps: MenubarCollectDeps) => {
    await deps.readRemoteSubscriptions?.();
    return emptyMenubarInputs(Date.now(), 'Fixture');
  });
  const published: MenubarView[] = [];
  const panel = new QuotaPanelController({ publish: view => published.push(view), open() {} }, { openNewTask() {}, overview });
  panel.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(published.at(-1)?.devices).toEqual([
    expect.objectContaining({ id: 'self', name: 'Studio', isSelf: true, system: 'macOS' }),
    expect.objectContaining({ id: 'phone', name: 'Dash’s iPhone', kind: 'phone', system: 'iOS', online: true }),
    expect.objectContaining({ id: 'tab', name: 'Galaxy Tab S9', kind: 'tablet', system: 'Android' }),
    expect.objectContaining({ id: 'ipad', name: 'Kitchen', kind: 'tablet', system: 'iPadOS' }),
    expect.objectContaining({ id: 'pc', name: 'Office PC', system: 'Windows', online: false, lastSeenAtMs: Date.now() - 3_600_000 }),
  ]);
  // 2026-12-05 owner report: the page ignored the icons chosen in Cindy. A push from the main window
  // reaches the open panel at once, without waiting for the next build.
  const phoneIcon = () => published.at(-1)?.devices?.find(row => row.id === 'phone')?.icon;
  expect(phoneIcon()).not.toBe('preset:rocket');
  acceptMenubarDeviceIconPrefs({ dataOwnerId: 'owner', ownerGeneration: 1, icons: { phone: 'rocket' }, cloudIds: [] }, { dataOwnerId: 'owner', generation: 1 });
  refreshQuotaPanelsControlState();
  expect(phoneIcon()).toBe('preset:rocket');
  expect(published.at(-1)?.deviceIcons?.['preset:rocket']).toMatch(/^<svg /);
  // A new picture keeps the row's key (`image:phone`); only the icon table changes.
  for (const fill of ['A', 'B']) {
    const picture = `data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAw${fill.repeat(44)}`;
    acceptMenubarDeviceIconPrefs({ dataOwnerId: 'owner', ownerGeneration: 1, icons: { phone: picture }, cloudIds: [] }, { dataOwnerId: 'owner', generation: 1 });
    refreshQuotaPanelsControlState();
    expect(phoneIcon()).toBe('image:phone');
    expect(published.at(-1)?.deviceIcons?.['image:phone']).toBe(picture);
  }
  panel.handle({ type: 'settings', patch: { privacy: true } });
  await vi.advanceTimersByTimeAsync(0);
  expect(published.at(-1)?.devices?.map(row => row.kind)).toEqual(['computer', 'phone', 'tablet', 'tablet', 'computer']);
  expect(JSON.stringify(published.at(-1))).not.toMatch(/Studio|iPhone|Office PC|Kitchen|Galaxy/);
  expect(mocks.listDevices).toHaveBeenCalledTimes(1);
  // Review (2026-12-05): a cached directory whose source window had already ended (budget 0) was
  // stamped as freshly read and shown for another 20 minutes.
  mocks.listDevices.mockResolvedValue({ devices, stale: true, displayBudget: { remainingMs: 0 } });
  await vi.advanceTimersByTimeAsync(10 * 60_000 + 1_000);
  expect(mocks.listDevices.mock.calls.length).toBeGreaterThan(1);
  expect(published.at(-1)?.devices).toEqual([]);
  // Review (2026-12-05): the remainder is what is left when the read returns; counting it from the
  // request start hid a directory whose read took longer than its remaining window.
  let slowReadPublish = -1;
  mocks.listDevices.mockImplementation(() => new Promise(resolve => {
    setTimeout(() => {
      if (slowReadPublish < 0) slowReadPublish = published.length;
      resolve({ devices, partial: true, displayBudget: { remainingMs: 30_000 } });
    }, 40_000);
  }));
  await vi.advanceTimersByTimeAsync(11 * 60_000);
  expect(slowReadPublish).toBeGreaterThan(0);
  expect(published[slowReadPublish]?.devices).toHaveLength(5);
  // The slow read moved the overview's next read to its next 5-minute build past the interval.
  mocks.listDevices.mockResolvedValue({ devices });
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  expect(published.at(-1)?.devices).toHaveLength(5);
  // Review (2026-12-05): reads failing for good (this computer offline) kept republishing the last
  // directory, so the chip went on counting devices as online. Past two closed-panel reads it goes.
  const calls = mocks.listDevices.mock.calls.length;
  mocks.listDevices.mockRejectedValue(new Error('offline'));
  await vi.advanceTimersByTimeAsync(31 * 60_000);
  expect(mocks.listDevices.mock.calls.length).toBeGreaterThan(calls);
  expect(published.at(-1)?.devices).toEqual([]);
  panel.stop();
});
function clearQuota() {
  mocks.quota = null; mocks.revision++;
  for (const listener of mocks.listeners) listener();
}
it.each(['unlimited', 'invalidated'])('evicts cached quota and schedules rebuilding on %s clear', async () => {
  const service = new MenubarService({ openNewTask() {}, overview });
  const schedule = vi.spyOn(overview as never, 'scheduleRebuild' as never).mockImplementation(() => undefined);
  service.init();
  expect((await overview['readBalance'](false, Date.now()))?.available).toBe(8);
  schedule.mockClear();
  clearQuota();
  expect(schedule).toHaveBeenCalledWith(0);
  expect(await overview['readBalance'](false, Date.now())).toBeNull();
  service.stop(); expect(mocks.listeners.size).toBe(0);
});
it('rejects the cache even when the clear happened while the menu bar was stopped', async () => {
  const service = new MenubarService({ openNewTask() {}, overview });
  expect((await overview['readBalance'](false, Date.now()))?.available).toBe(8);
  clearQuota();
  expect(await overview['readBalance'](false, Date.now())).toBeNull();
});
it('does not restore the captured cache after an in-flight read fails across clear', async () => {
  const service = new MenubarService({ openNewTask() {}, overview });
  await overview['readBalance'](false, Date.now());
  let reject!: (error: Error) => void;
  mocks.refresh.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }));
  const pending = overview['readBalance'](true, Date.now());
  clearQuota(); reject(new Error('unavailable'));
  expect(await pending).toBeNull();
  expect(await overview['readBalance'](false, Date.now())).toBeNull();
});
it('does not publish a view collected before clear', async () => {
  const service = new MenubarService({ openNewTask() {}, overview });
  const schedule = vi.spyOn(overview as never, 'scheduleRebuild' as never).mockImplementation(() => undefined);
  const publish = vi.spyOn(overview as never, 'publish' as never).mockImplementation(() => undefined);
  service.init();
  let resolve!: (value: unknown) => void;
  mocks.collect.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const pending = overview['collectAndPublish'](Date.now(), false, () => {});
  clearQuota(); resolve({}); await pending;
  expect(publish).not.toHaveBeenCalled(); expect(schedule).toHaveBeenCalledWith(0);
  service.stop();
});

it('rebuilds when finite quota arrives after invalidation cached a temporary null', async () => {
  const service = new MenubarService({ openNewTask() {}, overview });
  const schedule = vi.spyOn(overview as never, 'scheduleRebuild' as never).mockImplementation(() => undefined);
  service.init();
  expect((await overview['readBalance'](false, Date.now()))?.available).toBe(8);
  clearQuota();
  expect(await overview['readBalance'](false, Date.now())).toBeNull();
  schedule.mockClear();
  mocks.quota = { spend: 3, maxBudget: 20, currency: 'CNY', fetchedAt: Date.now(), todaySpend: null };
  mocks.revision++;
  for (const listener of mocks.listeners) listener();
  expect(schedule).toHaveBeenCalledWith(0);
  expect((await overview['readBalance'](false, Date.now()))?.available).toBe(17);
  service.stop();
});

// Regression: the widgets only had data while the macOS panel ran, so other platforms and a
// disabled panel answered nothing. A request alone now collects, then stops after its lease.
it('answers a widget request with no panel running and stops collecting when the lease ends', async () => {
  mocks.collect.mockResolvedValue(emptyMenubarInputs(Date.now(), 'Fixture'));
  const pending = readUsageWidgetSnapshot();
  await vi.advanceTimersByTimeAsync(0);
  expect(await pending).toMatchObject({ ok: true, snapshot: { version: 1, sources: [] } });
  expect(mocks.collect).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(30 * 60_000);
  expect(getQuotaOverviewService().latest()).toBeNull();
});

// Regression: a build is the account's data; after a switch a phone must get nothing rather than it.
it('never serves a build read for the previous account', async () => {
  mocks.collect.mockResolvedValue(emptyMenubarInputs(Date.now(), 'Fixture'));
  const pending = readUsageWidgetSnapshot();
  await vi.advanceTimersByTimeAsync(0);
  expect(await pending).toMatchObject({ ok: true });
  const old = getQuotaOverviewService().latest();
  expect(old).not.toBeNull();
  mocks.auth.dataOwnerId = 'other';
  try {
    expect(getQuotaOverviewService().latest()).toBeNull();
    const next = getQuotaOverviewService().fresh(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(await next).not.toBe(old);
  } finally {
    mocks.auth.dataOwnerId = 'owner';
  }
});

// #11277 review (hidden card kept reading), engineering-conventions §8.3, unit: real
// QuotaPanelController -> overview -> collector and share reader. The Windows tray card shows
// nothing while closed, yet it held the overview from prewarm on, so quota and received shares
// were read for as long as the app ran; cases above only cover the always-visible macOS item.
// Minimal input: start a closed card, wait, open, close. The low-quota alert is raised from
// background builds, so it is the one reader a closed card has. Without a hold there is no build,
// which a token refresh used to take for an owner change and blank the first frame.
it.each([{ lowAlert: false }, { lowAlert: true }])('a closed hover card reads for its first frame, then only while open or for the alert (lowAlert $lowAlert)', async ({ lowAlert }) => {
  mocks.settings = { lowAlert };
  overview = new QuotaOverviewService();
  mocks.collect.mockImplementation(async () => emptyMenubarInputs(Date.now(), 'Fixture'));
  const panel = new QuotaPanelController({ publish() {}, open() {} }, { openNewTask() {}, overview, hoverCard: true });
  const readsDuring = async (ms: number) => {
    mocks.collect.mockClear(); mocks.sharedRead.mockClear();
    await vi.advanceTimersByTimeAsync(ms);
    return mocks.collect.mock.calls.length + mocks.sharedRead.mock.calls.length;
  };
  panel.start();
  expect(await readsDuring(0)).toBeGreaterThan(0);
  expect(panel.view).not.toBeNull();
  expect(await readsDuring(30 * 60_000) > 0).toBe(lowAlert);
  const firstFrame = panel.view;
  for (const tokenRefreshed of [...mocks.authListeners]) tokenRefreshed({ isAuthenticated: true });
  expect(panel.view).toBe(firstFrame);
  panel.handle({ type: 'panel', open: true });
  expect(await readsDuring(0)).toBeGreaterThan(0);
  panel.handle({ type: 'panel', open: false });
  expect(await readsDuring(30 * 60_000) > 0).toBe(lowAlert);
  panel.stop();
});

// #11277 review (hover re-requests the server), server-channel-review, unit: real
// QuotaPanelController -> overview -> share reader and reader of the other computers. The card
// opens when the pointer rests on the tray icon, and every opening refreshed all sources, so
// sweeping the pointer along the taskbar set the request rate. Minimal input: five openings a
// few seconds apart, then one a minute later. Openings inside a minute must reuse the readings.
it('refreshes a hover card at most once a minute however often the pointer reopens it', async () => {
  mocks.settings = { lowAlert: false };
  overview = new QuotaOverviewService();
  mocks.deviceLink = true;
  mocks.listDevices.mockResolvedValue({ devices: [] });
  mocks.collect.mockImplementation(async (deps: MenubarCollectDeps) => {
    await deps.readRemoteSubscriptions?.();
    return emptyMenubarInputs(Date.now(), 'Fixture');
  });
  const panel = new QuotaPanelController({ publish() {}, open() {} }, { openNewTask() {}, overview, hoverCard: true });
  const sweep = async () => {
    panel.handle({ type: 'panel', open: true });
    await vi.advanceTimersByTimeAsync(2_000);
    panel.handle({ type: 'panel', open: false });
    await vi.advanceTimersByTimeAsync(2_000);
  };
  panel.start();
  await vi.advanceTimersByTimeAsync(0);
  await sweep();
  const reads = () => [mocks.sharedRead.mock.calls.length, mocks.listDevices.mock.calls.length];
  const afterFirstOpening = reads();
  for (let again = 0; again < 4; again++) await sweep();
  expect(reads()).toEqual(afterFirstOpening);
  await vi.advanceTimersByTimeAsync(60_000);
  await sweep();
  expect(reads()).toEqual(afterFirstOpening.map(count => count + 1));
  panel.stop();
});

// 2026-11-16 user decision: received shares are a standard overview source, so the panel,
// phone widgets and model groups read one copy. Real panel -> overview -> reader; the old
// contract kept them panel-only, which left the widget and model-group routing without them.
it('collects authorized shared quota into the overview for every consumer and drops a revoked share at once', async () => {
  const response = { version: 1, capabilities: { quota: true, usage: false },
    status: { quota: 'ready', usage: 'disabled' }, usage: null,
    quota: { group: true, partial: false, accounts: [{ state: 'ready', updatedAt: Date.now(), balance: null,
      windows: [{ kind: 'week', remainingPercent: 46, resetsAt: Date.now() + 30 * 60_000, windowMinutes: 10080, label: null }] }] },
  };
  response.quota.accounts.push({ ...response.quota.accounts[0], windows: [
    { ...response.quota.accounts[0].windows[0], remainingPercent: 82 },
  ] });
  mocks.sharedRead.mockResolvedValue(response);
  mocks.collect.mockResolvedValue(emptyMenubarInputs(Date.now(), 'Fixture'));
  const service = new MenubarService({ openNewTask() {}, overview });
  service.init();
  await vi.advanceTimersByTimeAsync(0);
  // Collected with the panel closed, into the overview itself.
  expect(mocks.sharedRead).toHaveBeenCalledTimes(1);
  expect(overview.latest()?.input.sources).toContainEqual(expect.objectContaining({ id: 'share:share-one', providerId: 'anthropic' }));
  expect(mocks.publish.mock.lastCall?.[0].sources).toContainEqual(expect.objectContaining({ id: 'share:share-one', value: '82' }));
  expect(mocks.publish.mock.lastCall?.[0].details['share:share-one']).toMatchObject({
    plan: 'menubar.shared.highestWeekly', saySecondary: 'menubar.shared.highestWeeklyNote',
  });
  expect(buildUsageWidgetSnapshot(overview.latest()!.view, Date.now(), () => null)?.sources)
    .toContainEqual(expect.objectContaining({ id: 'share:share-one', logo: 'claude' }));
  // Background cadence matches the other computers' reads, not the old 5s panel poll.
  await vi.advanceTimersByTimeAsync(5_000);
  expect(mocks.sharedRead).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(mocks.sharedRead).toHaveBeenCalledTimes(2);
  // Opening the panel reads at once; a refresh keeps the detail mounted until the reply.
  mocks.onHelperMessage?.({ type: 'panel', open: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.sharedRead).toHaveBeenCalledTimes(3);
  let finishRefresh!: (value: unknown) => void;
  mocks.sharedRead.mockImplementationOnce(() => new Promise(done => { finishRefresh = done; }));
  const beforeRefresh = mocks.publish.mock.calls.length;
  mocks.onHelperMessage?.({ type: 'refresh' });
  await vi.advanceTimersByTimeAsync(400);
  // The helper resets .detail to .main if any intermediate publication removes this id.
  for (const [view] of mocks.publish.mock.calls.slice(beforeRefresh)) {
    expect(view.details['share:share-one']).toBeDefined();
  }
  finishRefresh(response);
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.publish.mock.lastCall?.[0].details['share:share-one']).toBeDefined();
  // Revocation removes it from the overview and the panel without waiting for a collection.
  mocks.sharedRead.mockRejectedValueOnce(new Error('access denied'));
  mocks.sharedAccessEpoch++;
  mocks.sharedChanged?.();
  expect(overview.latest()?.input.sources).not.toContainEqual(expect.objectContaining({ id: 'share:share-one' }));
  expect(mocks.publish.mock.lastCall?.[0].details['share:share-one']).toBeUndefined();
  service.stop();
  // Released overview: no listener, no further reads.
  expect(mocks.sharedChanged).toBeNull();
  const calls = mocks.sharedRead.mock.calls.length;
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(mocks.sharedRead).toHaveBeenCalledTimes(calls);
});

// #10851 review (P1): a model group starting the overview cold took the first collection,
// published before the share batch, so that one pick ranked the share as unknown. The same
// bounded wait now covers the share batch; a reply slower than the wait still returns on time.
it.each([[500, true], [5_000, false]])('waits for the share batch within the fresh() limit (reply %ims)', async (delayMs, included) => {
  mocks.collect.mockResolvedValue(emptyMenubarInputs(Date.now(), 'Fixture'));
  mocks.sharedRead.mockImplementation(() => new Promise(done => setTimeout(() => done({ version: 1,
    capabilities: { quota: true, usage: false }, status: { quota: 'ready', usage: 'disabled' }, usage: null,
    quota: { group: false, partial: false, accounts: [{ state: 'ready', updatedAt: Date.now(), balance: null,
      windows: [{ kind: 'week', remainingPercent: 82, resetsAt: Date.now() + 60 * 60_000, windowMinutes: 10080, label: null }] }] },
  }), delayMs)));
  overview.lease(60_000);
  let result: Awaited<ReturnType<QuotaOverviewService['fresh']>> | undefined;
  void overview.fresh(2_000).then(build => { result = build; });
  await vi.advanceTimersByTimeAsync(Math.min(delayMs, 2_000) + 1);
  expect(result).toBeDefined();
  expect(result!.input.sources.some(source => source.id === 'share:share-one')).toBe(included);
  await vi.advanceTimersByTimeAsync(60_000);
});

// Unit regression for provider-sharing §7.5: the reader cleared memory on auth changes,
// but a null overview suppressed the native update. Hold an old collection unresolved.
// A pending boundary always starts with the real invalidation signal ('session-invalidated').
it.each(['logout', 'owner', 'session-invalidated'])('clears the presented share immediately on %s while overview is unavailable', async kind => {
  const collected = emptyMenubarInputs(Date.now(), 'Fixture');
  mocks.collect.mockResolvedValue(collected);
  mocks.activities = [activity('private-task')];
  mocks.sharedRead.mockResolvedValue({ version: 1, capabilities: { quota: true, usage: false },
    status: { quota: 'ready', usage: 'disabled' }, usage: null,
    quota: { group: false, partial: false, accounts: [{ state: 'ready', updatedAt: Date.now(), balance: null,
      windows: [{ kind: 'week', remainingPercent: 82, resetsAt: Date.now() + 60_000, windowMinutes: 10080, label: null }] }] },
  });
  const service = new MenubarService({ openNewTask() {}, overview });
  let finishOverview: ((value: typeof collected) => void) | undefined;
  let releaseBoundary: (() => void) | undefined;
  try {
    service.init();
    await vi.advanceTimersByTimeAsync(0);
    expect(JSON.stringify(mocks.publish.mock.lastCall?.[0])).toContain('Private sharer');
    mocks.collect.mockImplementationOnce(() => new Promise(done => { finishOverview = done; }));
    overview.rebuildSoon();
    await vi.advanceTimersByTimeAsync(400);
    expect(finishOverview).toBeDefined();
    if (kind === 'session-invalidated') {
      // Real synchronous boundary signal: no synthetic auth/share notification or owner change.
      const reads = mocks.sharedRead.mock.calls.length;
      releaseBoundary = beginAppSessionBoundary();
      expect(mocks.sharedRead).toHaveBeenCalledTimes(reads);
    } else {
      mocks.auth.dataOwnerId = kind === 'logout' ? null : 'other';
      if (kind === 'logout') mocks.auth.mode = 'signed-out';
      mocks.auth.ownerGeneration++;
      for (const changed of [...mocks.authListeners]) changed({ isAuthenticated: kind !== 'logout' });
    }
    expect(overview.latest()).toBeNull();
    const cleared = mocks.publish.mock.lastCall?.[0];
    expect(cleared.sources).toEqual([]);
    expect(cleared.details).toEqual({});
    expect(cleared.activities ?? []).toEqual([]);
    expect(JSON.stringify(cleared)).not.toContain('Private sharer');
    expect(JSON.stringify(cleared)).not.toContain('private-task');
    expect(cleared.gate).toBe(kind === 'logout' ? 'sign-in' : undefined);
    finishOverview!(collected);
    await vi.advanceTimersByTimeAsync(0);
    expect(JSON.stringify(mocks.publish.mock.lastCall?.[0])).not.toContain('Private sharer');
  } finally {
    finishOverview?.(collected);
    service.stop();
    releaseBoundary?.();
  }
});

// Unit: QuotaOverviewService must collect plugin engine usage, bypass its cache on explicit
// refresh, react to engine changes, project into widget snapshots, and preselect the plugin
// engine when the panel's detail CTA is clicked.
it('collects, refreshes and launches plugin engine quota sources through the overview and panel controller', async () => {
  mocks.pluginEngines = [{
    key: 'dsh:dsh',
    providerId: 'acp-plugin:dsh:dsh',
    ghostId: 'dsh',
    harnessId: 'dsh',
    name: 'DeepSeek Harness',
    availability: { state: 'available' },
    reportsUsage: true,
    models: [{ id: 'deepseek-v4', displayName: 'DeepSeek V4' }],
    permissionModes: [],
    defaultPermissionMode: 'ask',
  }];
  let remaining = 75;
  mocks.pluginUsageRead.mockImplementation(async () => ({
    updatedAt: Date.now(),
    windows: [{ label: 'Weekly', remainingPercent: remaining, resetsAt: Date.now() + 86_400_000 }],
  }));
  mocks.collect.mockImplementation((deps: MenubarCollectDeps) => collectActual({
    ...deps,
    readUsage: async () => null,
    readBalance: async () => null,
    activities: () => [],
  }));
  const openNewTask = vi.fn();
  const service = new MenubarService({ openNewTask, overview });
  service.init();
  await vi.advanceTimersByTimeAsync(0);
  expect(overview.latest()?.view.sources).toMatchObject([{ id: 'acp-plugin:dsh:dsh', value: '75', fill: 0.75 }]);
  expect(buildUsageWidgetSnapshot(overview.latest()!.view, Date.now(), () => null)?.sources).toMatchObject([
    { id: 'acp-plugin:dsh:dsh', value: '75', unit: '%', fill: 0.75 },
  ]);

  remaining = 40;
  mocks.onHelperMessage?.({ type: 'refresh' });
  await vi.advanceTimersByTimeAsync(400);
  expect(overview.latest()?.view.sources).toMatchObject([{ id: 'acp-plugin:dsh:dsh', value: '40', fill: 0.4 }]);

  mocks.onHelperMessage?.({ type: 'detail-action', sourceId: 'acp-plugin:dsh:dsh' });
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.applyDraftRoute).toHaveBeenCalledWith({
    harness: 'acp',
    providerId: 'acp-plugin:dsh:dsh',
    model: 'default',
    effort: '',
    fastMode: false,
  });
  expect(openNewTask).toHaveBeenCalledTimes(1);

  mocks.pluginEngines = [];
  for (const listener of mocks.pluginEngineListeners) listener();
  await vi.advanceTimersByTimeAsync(400);
  expect(overview.latest()?.view.sources).toEqual([]);
  service.stop();
  expect(mocks.pluginEngineListeners.size).toBe(0);
});

/* 测试价值：QuotaOverviewService 此前未订阅供应商展示名变更，设置页重命名供应商后菜单栏仍停留在旧的邮箱前缀。
 * 真实入口：MenubarService + QuotaOverviewService -> collectMenubarInputs -> buildMenubarView / buildUsageWidgetSnapshot。
 * 可观察结果：触发 onProviderPresentationChanged 后菜单栏与小组件立即从邮箱前缀切换为自定义名称，恢复默认后回到邮箱前缀，停止后退订监听。
 * 最小失败输入：单账号池 pricky@gmail.com 重命名供应商为 Work OpenAI 再恢复默认。tier：unit。 */
it('rebuilds menu bar and widget labels immediately when a subscription provider is renamed or reset', async () => {
  mocks.pool = {
    providerId: 'openai',
    kind: 'openai',
    configured: true,
    strategy: 'expiring',
    accounts: [{
      id: 'default',
      paused: false,
      limit: 4,
      weight: 1,
      directory: '/fixture/.codex',
      running: 0,
      identity: 'pricky@gmail.com',
      planType: 'pro',
      status: 'ready',
      usage: {
        codex: {
          credits: null,
          buckets: {
            codex: {
              limitId: 'codex',
              limitName: null,
              updatedAt: Date.now(),
              primary: null,
              secondary: { usedPercent: 22, windowMinutes: 10_080, resetsAt: Date.now() / 1000 + 86_400 },
            },
          },
        },
      },
    }],
  };
  mocks.poolRead.mockImplementation(async () => mocks.pool);
  mocks.collect.mockImplementation((deps: MenubarCollectDeps) => collectActual({
    ...deps,
    readUsage: async () => null,
    readBalance: async () => null,
    activities: () => [],
  }));
  const service = new MenubarService({ openNewTask() {}, overview });
  service.init();
  await vi.advanceTimersByTimeAsync(0);
  expect(overview.latest()?.view.sources).toMatchObject([{ id: 'openai', name: 'pricky' }]);

  mocks.providerName = 'Work OpenAI';
  mocks.providerCustomName = true;
  for (const listener of mocks.presentationListeners) listener();
  await vi.advanceTimersByTimeAsync(0);
  expect(overview.latest()?.view.sources).toMatchObject([{ id: 'openai', name: 'Work OpenAI' }]);
  expect(buildUsageWidgetSnapshot(overview.latest()!.view, Date.now(), () => null)?.sources).toMatchObject([
    { id: 'openai', name: 'Work OpenAI' },
  ]);

  mocks.providerName = 'OpenAI';
  mocks.providerCustomName = false;
  for (const listener of mocks.presentationListeners) listener();
  await vi.advanceTimersByTimeAsync(0);
  expect(overview.latest()?.view.sources).toMatchObject([{ id: 'openai', name: 'pricky' }]);

  service.stop();
  expect(mocks.presentationListeners.size).toBe(0);
});

/* 测试价值：面板关闭时远端电脑与接收分享的配额缓存长达 10 分钟，撞配额横幅需要按 maxRemoteAgeMs 同时刷新两类远端读数而不重复打余额接口，且 updateShared 与并发重建期间不得丢弃 routing 快照。
 * 真实入口：QuotaOverviewService.acquire -> isRemoteStale / fresh(timeoutMs, { maxRemoteAgeMs }) -> SharedQuotaReader + collectMenubarInputs。
 * 可观察结果：初始读入分享后 build.routing 含 share:share-one；2 分钟后 isRemoteStale(60_000) 为 true；fresh(..., { maxRemoteAgeMs: 60_000 }) 同时刷新远端设备列表与接收分享、不重打 balanceFetch，并在有非覆盖重建进行中时仍触发覆盖刷新。
 * 最小失败输入：开启 Device Link + 1 个有效接收分享，推进 2 分钟后分别测试空闲与重建进行中调用 fresh(2_000, { maxRemoteAgeMs: 60_000 })。tier：unit。 */
it('refreshes stale remote peers and received shares via fresh({ maxRemoteAgeMs }) without invalidating warm balance cache and preserves routing', async () => {
  const sharePayload = (remainingPercent: number) => ({
    version: 1,
    capabilities: { quota: true, usage: false },
    status: { quota: 'ready', usage: 'disabled' },
    usage: null,
    quota: {
      group: false,
      partial: false,
      accounts: [{
        state: 'ready',
        updatedAt: Date.now(),
        balance: null,
        windows: [{ kind: 'week', remainingPercent, resetsAt: Date.now() + 60 * 60_000, windowMinutes: 10080, label: null }],
      }],
    },
  });
  mocks.deviceLink = true;
  mocks.auth.user.membershipKind = 'personal';
  mocks.balanceFetch.mockResolvedValue(creditUsageFixture('10'));
  mocks.listDevices.mockResolvedValue({ ok: true, devices: [] });
  mocks.sharedRead.mockResolvedValueOnce(sharePayload(80)).mockResolvedValueOnce(sharePayload(0));
  mocks.collect.mockImplementation((deps: MenubarCollectDeps) => collectActual({
    ...deps,
    readUsage: async () => null,
    activities: () => [],
  }));
  const release = overview.acquire();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.listDevices).toHaveBeenCalledTimes(1);
    expect(mocks.sharedRead).toHaveBeenCalledTimes(1);
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(1);
    expect(overview.isRemoteStale(60_000)).toBe(false);
    expect(overview.latest()?.routing?.subscriptions).toMatchObject([
      { id: 'share:share-one', windows: [{ usedPercent: 20 }] },
    ]);

    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(overview.isRemoteStale(60_000)).toBe(true);

    const freshPromise = overview.fresh(2_000, { maxRemoteAgeMs: 60_000 });
    await vi.advanceTimersByTimeAsync(0);
    const refreshed = await freshPromise;
    expect(mocks.listDevices).toHaveBeenCalledTimes(2);
    expect(mocks.sharedRead).toHaveBeenCalledTimes(2);
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(1);
    expect(overview.isRemoteStale(60_000)).toBe(false);
    expect(refreshed?.routing?.subscriptions).toMatchObject([
      { id: 'share:share-one', windows: [{ usedPercent: 100 }] },
    ]);

    // While a non-override rebuild is already in flight, fresh({ maxRemoteAgeMs }) queues an immediate follow-up override rebuild.
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    mocks.sharedRead.mockResolvedValueOnce(sharePayload(50));
    let releaseSlowCollect!: () => void;
    const slowCollect = new Promise<void>((resolve) => { releaseSlowCollect = resolve; });
    mocks.collect.mockImplementationOnce(async (deps: MenubarCollectDeps) => {
      await slowCollect;
      return collectActual({ ...deps, readUsage: async () => null, activities: () => [] });
    });
    overview.rebuildSoon();
    await vi.advanceTimersByTimeAsync(0);
    const concurrentFresh = overview.fresh(2_000, { maxRemoteAgeMs: 60_000 });
    releaseSlowCollect();
    await vi.advanceTimersByTimeAsync(0);
    const concurrentRefreshed = await concurrentFresh;
    expect(mocks.listDevices).toHaveBeenCalledTimes(3);
    expect(mocks.sharedRead).toHaveBeenCalledTimes(3);
    expect(concurrentRefreshed?.routing?.subscriptions).toMatchObject([
      { id: 'share:share-one', windows: [{ usedPercent: 50 }] },
    ]);
  } finally {
    release();
  }
});

// 2026-12-06 auto triage (fingerprint 84885d813b13dea5), unit: real overview -> remote reader ->
// device-link invoke, and the route catalog refresh the panel's merged providers come from. With the
// panel closed all night, every background rebuild (usage broadcasts from running tasks) asked the
// other computers for their model catalogs again once a minute, and a computer that stayed online
// but unreadable was re-read every minute; the Mac Studio sent ~2,500 such reads and logged 3.8 MB
// in 12 hours. Minimal input: one online computer whose catalog read times out, a usage broadcast
// every 20s, then the panel opening and closing.
const QUOTA_PEER: DeviceLinkDeviceView = {
  deviceId: 'peer', name: 'Peer', platform: 'darwin', appVersion: '0.0.0', lastSeenAt: null, online: true, busy: false,
  remoteControlEnabled: true, controlEnabled: true, isSelf: false,
};
const peerCatalogReads = () => mocks.remoteInvoke.mock.calls.filter(([, channel]) => channel === 'maker:provider:list').length;
function readRemoteAndRoutes(routeAges: (number | undefined)[]) {
  registerMenubarRouteCatalogRefresh(async ({ remoteMaxAgeMs }) => { routeAges.push(remoteMaxAgeMs); });
  mocks.collect.mockImplementation(async (deps: MenubarCollectDeps) => {
    await deps.readRemoteSubscriptions?.();
    await deps.readRoutes?.();
    return emptyMenubarInputs(Date.now(), 'Fixture');
  });
}
async function broadcastUsageFor(ms: number) {
  for (let elapsed = 0; elapsed < ms; elapsed += 20_000) {
    for (const listener of mocks.usageListeners) listener();
    await vi.advanceTimersByTimeAsync(Math.min(20_000, ms - elapsed));
  }
}

it('backs off remote reads that keep failing and reads other computers at the closed-panel cadence', async () => {
  const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
  mocks.deviceLink = true;
  mocks.listDevices.mockResolvedValue({ devices: [QUOTA_PEER] });
  mocks.remoteInvoke.mockResolvedValue({ ok: false, error: { code: 'TIMEOUT', message: 'timed out' } });
  const routeAges: (number | undefined)[] = [];
  readRemoteAndRoutes(routeAges);
  const release = overview.acquire();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(peerCatalogReads()).toBe(1);
    // 1, 2, 4, 8 minutes, then the closed-panel cadence; broadcasts inside a window read nothing.
    const readsAt = [] as number[];
    for (let minute = 1; minute <= 60; minute++) {
      const before = peerCatalogReads();
      await broadcastUsageFor(60_000);
      if (peerCatalogReads() > before) readsAt.push(minute);
    }
    expect(readsAt).toEqual([2, 4, 8, 16, 26, 36, 46, 56]);
    // Every background rebuild accepts route catalogs as old as the closed-panel cadence.
    expect(routeAges.length).toBeGreaterThan(100);
    expect(new Set(routeAges)).toEqual(new Set([10 * 60_000]));

    // Opening the panel reads at once and retries at the panel's one-minute cadence while it stays open.
    routeAges.length = 0;
    const opened = peerCatalogReads();
    overview.setInteractive(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(peerCatalogReads()).toBe(opened + 1);
    await vi.advanceTimersByTimeAsync(3 * 60_000 + 1_000);
    expect(peerCatalogReads()).toBe(opened + 4);
    expect(new Set(routeAges)).toEqual(new Set([60_000]));
    // Closing it resumes the backoff where it was rather than starting over at a minute.
    overview.setInteractive(false);
    const closed = peerCatalogReads();
    await broadcastUsageFor(9 * 60_000);
    expect(peerCatalogReads()).toBe(closed);
    await broadcastUsageFor(2 * 60_000);
    expect(peerCatalogReads()).toBe(closed + 1);
  } finally { release(); registerMenubarRouteCatalogRefresh(async () => undefined); randomSpy.mockRestore(); }
});

it('restarts the remote backoff on an explicit refresh and stops retrying once a read completes or collection stops', async () => {
  const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
  mocks.deviceLink = true;
  mocks.listDevices.mockResolvedValue({ devices: [QUOTA_PEER] });
  mocks.remoteInvoke.mockResolvedValue({ ok: false, error: { code: 'TIMEOUT', message: 'timed out' } });
  const routeAges: (number | undefined)[] = [];
  readRemoteAndRoutes(routeAges);
  let release = overview.acquire();
  try {
    await vi.advanceTimersByTimeAsync(0);
    await broadcastUsageFor(16 * 60_000 + 2_000);
    expect(peerCatalogReads()).toBe(5);
    // Explicit refresh: reads now and the next retry is a minute away again.
    routeAges.length = 0;
    overview.refresh(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(peerCatalogReads()).toBe(6);
    expect(routeAges).toEqual([60_000]);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(peerCatalogReads()).toBe(7);

    // The computer answers: the retry ends and the next read waits for the closed-panel cadence.
    mocks.remoteInvoke.mockImplementation(async (_deviceId: string, channel: string) => (
      channel === 'maker:provider:list' ? { ok: true, result: { providers: [] } } : { ok: true, result: [] }));
    await vi.advanceTimersByTimeAsync(121_000);
    expect(peerCatalogReads()).toBe(8);
    await broadcastUsageFor(9 * 60_000);
    expect(peerCatalogReads()).toBe(8);
    await broadcastUsageFor(2 * 60_000);
    expect(peerCatalogReads()).toBe(9);

    // A release while a failed read waits for its retry leaves nothing behind.
    mocks.remoteInvoke.mockResolvedValue({ ok: false, error: { code: 'TIMEOUT', message: 'timed out' } });
    await broadcastUsageFor(9 * 60_000 + 30_000);
    expect(peerCatalogReads()).toBe(10);
    release();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(peerCatalogReads()).toBe(10);
    // Collecting again (or for another account) starts without the old backoff.
    release = overview.acquire();
    await vi.advanceTimersByTimeAsync(0);
    expect(peerCatalogReads()).toBe(11);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(peerCatalogReads()).toBe(12);
  } finally { release(); registerMenubarRouteCatalogRefresh(async () => undefined); randomSpy.mockRestore(); }
});

it('reads at once when another computer\'s quota resets inside the backoff, keeping the backoff count', async () => {
  const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
  mocks.deviceLink = true;
  mocks.listDevices.mockResolvedValue({ devices: [QUOTA_PEER] });
  mocks.remoteInvoke.mockResolvedValue({ ok: false, error: { code: 'TIMEOUT', message: 'timed out' } });
  // A computer still shown from its last reading, whose weekly window resets 20 minutes from now.
  const resetsAtMs = Date.now() + 20 * 60_000;
  registerMenubarRouteCatalogRefresh(async () => undefined);
  mocks.collect.mockImplementation(async (deps: MenubarCollectDeps) => {
    await deps.readRemoteSubscriptions?.();
    const collected = emptyMenubarInputs(Date.now(), 'Fixture');
    collected.sources.push({
      kind: 'subscription', id: 'remote:peer', providerId: 'anthropic', family: 'claude', logoSvg: '', brand: 'Claude',
      account: null, plan: 'Max', windows: [{ kind: 'week', usedPercent: 90, resetsAtMs, windowMinutes: 10_080 }],
      credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: Date.now(), device: { id: 'peer', name: 'Peer' },
    });
    return collected;
  });
  const release = overview.acquire();
  try {
    await vi.advanceTimersByTimeAsync(0);
    await broadcastUsageFor(16 * 60_000 + 2_000);
    // 0, 2, 4, 8, 16 minutes; the next retry is due at 26.
    expect(peerCatalogReads()).toBe(5);
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(peerCatalogReads()).toBe(6);
    // Still failing: the reset read counted as one more failure, so the next retry is 10 minutes on.
    await vi.advanceTimersByTimeAsync(8 * 60_000);
    expect(peerCatalogReads()).toBe(6);
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(peerCatalogReads()).toBe(7);
  } finally { release(); registerMenubarRouteCatalogRefresh(async () => undefined); randomSpy.mockRestore(); }
});

it('does not carry a read that settles after collection stops into the next collection', async () => {
  const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
  mocks.deviceLink = true;
  mocks.listDevices.mockResolvedValue({ devices: [QUOTA_PEER] });
  mocks.remoteInvoke.mockResolvedValue({ ok: false, error: { code: 'TIMEOUT', message: 'timed out' } });
  readRemoteAndRoutes([]);
  let release = overview.acquire();
  try {
    await vi.advanceTimersByTimeAsync(0);
    await broadcastUsageFor(8 * 60_000 + 2_000);
    expect(peerCatalogReads()).toBe(4);
    // The 16-minute retry hangs; collection stops before it settles as another failure.
    let settle!: (reply: unknown) => void;
    mocks.remoteInvoke.mockImplementationOnce(() => new Promise((done) => { settle = done; }));
    await vi.advanceTimersByTimeAsync(8 * 60_000);
    expect(peerCatalogReads()).toBe(5);
    release();
    settle({ ok: false, error: { code: 'TIMEOUT', message: 'timed out' } });
    await vi.advanceTimersByTimeAsync(0);
    // Collecting again reads at once and retries a minute later, not inside the stopped collection's window.
    release = overview.acquire();
    await vi.advanceTimersByTimeAsync(0);
    expect(peerCatalogReads()).toBe(6);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(peerCatalogReads()).toBe(7);
  } finally { release(); registerMenubarRouteCatalogRefresh(async () => undefined); randomSpy.mockRestore(); }
});
