import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { providerShareHostPeer } from '@cindy/device-link';
import { DEFAULT_MENUBAR_SETTINGS, type MenubarHelperMessage, type MenubarView } from '../../../shared/menubarQuota';
import type { DeviceLinkDeviceView } from '../../../shared/deviceLinkIpc';
import { emptyMenubarInputs } from '../collect';
import type { DeviceLinkConnectivitySignal } from '../../device-link/index';
import * as subscriptions from '../../device-link/subscriptions';
import type { AgentIslandSessionSnapshot } from '../../../shared/agentIsland';
import type { SubscriptionPoolView } from '../../../shared/subscriptionAccounts';
import type { MenubarCollectDeps } from '../collect';
import { buildUsageWidgetSnapshot } from '../../quota-overview/widgetSnapshot';
const mocks = vi.hoisted(() => ({
  app: { isPackaged: true },
  createTrayWindow: vi.fn(), showNotification: vi.fn(),
  auth: { mode: 'cloud', dataOwnerId: 'owner' as string | null, ownerGeneration: 1, user: { id: 'member', membershipKind: 'org' } },
  authRealm: 'global',
  balanceEndpoint: 'https://credits.example.test',
  authListeners: new Set<(state: { isAuthenticated: boolean }) => void>(),
  usageListeners: new Set<() => void>(),
  sharedRead: vi.fn(), sharedChanged: null as null | (() => void), sharedAccessEpoch: 0, sharedProviderId: 'anthropic',
  receivedNotes: {} as Record<string, string>, receivedNoteListeners: new Set<() => void>(),
  balanceFetch: vi.fn(),
  codexAccountState: vi.fn(),
  revision: 0, listeners: new Set<() => void>(), refresh: vi.fn(), collect: vi.fn(),
  quota: null as null | { spend: number; maxBudget: number; currency: string; fetchedAt: number; todaySpend: null },
  activities: [] as AgentIslandSessionSnapshot[], attentionListeners: new Set<() => void>(), publish: vi.fn(),
  openOverviewSession: vi.fn(), openLocalSession: vi.fn(),
  openDeviceManagement: vi.fn(), onHelperMessage: null as null | ((message: MenubarHelperMessage) => void),
  pool: null as SubscriptionPoolView | null, poolRead: vi.fn(), poolRefresh: vi.fn(), poolBackground: vi.fn(),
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
  connectivity: new Set<(signal: DeviceLinkConnectivitySignal) => void>(),
  settings: {} as Partial<typeof DEFAULT_MENUBAR_SETTINGS>, deviceLink: false, listDevices: vi.fn(), remoteInvoke: vi.fn(),
}));
vi.mock('electron', () => ({
  app: mocks.app, ipcMain: { on: vi.fn(), removeListener: vi.fn() },
  Notification: class extends EventEmitter {
    static isSupported() { return true; }
    constructor(private readonly options: Electron.NotificationConstructorOptions) { super(); }
    show() { mocks.showNotification(this.options); }
    close() { this.emit('close'); }
  },
}));
vi.mock('../../resource-usage-window/window.js', () => ({ createResourceUsageWindow: mocks.createTrayWindow }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ isTrustedAppRendererWindow: () => true, isTrustedAppRendererEvent: () => true }));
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
vi.mock('../../deepLink.js', () => ({ focusMainWindow: vi.fn(), openMainWindowDeviceManagement: mocks.openDeviceManagement, openMainWindowSession: mocks.openLocalSession }));
vi.mock('../../device-link/providerShareGuest.js', () => ({
  providerShareAccessEpoch: () => mocks.sharedAccessEpoch,
  getReceivedShares: () => [{ shareId: 'share-one', memberId: 'member', providerId: mocks.sharedProviderId, providerLabel: mocks.sharedProviderId === 'anthropic' ? 'Claude' : 'Google Gemini', owner: { displayName: 'Private sharer' }, status: 'active', hostOnline: true, hostCapable: true }],
  onProviderShareReceivedChanged: (callback: () => void) => { mocks.sharedChanged = callback; return () => { mocks.sharedChanged = null; }; },
}));
vi.mock('../../device-link/providerShareMemberNotes.js', () => ({ providerShareReceivedNotes: {
  read: () => mocks.receivedNotes,
  onChanged: (listener: () => void) => { mocks.receivedNoteListeners.add(listener); return () => mocks.receivedNoteListeners.delete(listener); },
} }));
vi.mock('../../device-link/providerShareRuntime.js', () => ({ readReceivedProviderShareQuota: (...args: unknown[]) => mocks.sharedRead(...args) }));
vi.mock('../../device-link/index.js', () => ({
  getSelfDeviceId: () => 'self',
  remoteBackgroundInvoke: (...args: unknown[]) => mocks.remoteInvoke(...args),
  onDeviceLinkConnectivitySignal: (listener: (signal: DeviceLinkConnectivitySignal) => void) => {
    mocks.connectivity.add(listener);
    return () => mocks.connectivity.delete(listener);
  },
}));
vi.mock('../../device-link/dispatch.desktop.js', () => ({ getActiveControllers: () => subscriptions.getControlControllers() }));
vi.mock('../../device-link/ipc.js', () => ({ handleListDevices: () => mocks.listDevices(), defaultDeps: () => ({}) }));
vi.mock('../../device-link/deviceName.js', () => ({ deviceName: () => 'Fixture' }));
vi.mock('../../i18n.desktop.js', () => ({ getResolvedMainLocale: () => 'en', mainStringKeysUnder: () => [], rawMainString: (key: string) => key }));
vi.mock('../../localDb/ipc/sessions.js', () => ({}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: vi.fn(), info: vi.fn() }) }));
vi.mock('../../maker-host/codex-account-auth.desktop.js', () => ({ codexAccountState: mocks.codexAccountState }));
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
  readSubscriptionPoolInBackground: (providerId: string, resetDue: boolean) => {
    mocks.poolBackground(providerId, resetDue);
    return resetDue ? mocks.poolRefresh(providerId, true) : mocks.poolRead(providerId);
  },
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
vi.mock('../../subscription-accounts/store.js', () => ({ readPool: (providerId: string) => providerId === (mocks.pool?.kind ?? 'openai') ? mocks.pool : null }));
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
vi.mock('../../notificationService.js', () => ({ getDesktopNotificationsEnabled: () => true }));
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
import { createLinuxQuotaPanelLifecycle } from '../../linuxTrayLifecycle';
import { WindowsQuotaPanel } from '../../quota-overview/windowsPanel';
import * as quotaOverview from '../../quota-overview/service';
import { acceptMenubarDeviceIconPrefs, resetMenubarDeviceIconPrefsForTests } from '../deviceIcons';
import {
  resetProviderAccountUsageForTest, setAccountUsageFetch, setAccountUsageKeyReader,
  setAccountUsageNow, setAccountUsageProviderReader,
} from '../../maker-host/provider-account-usage';
vi.mock('../../maker-host/remote-provider-access-store.js', () => ({
  isRemoteProviderInvocationAllowed: (id: string) => id !== 'blocked',
  remoteProviderAccessEpoch: () => 0,
}));
import { getQuotaOverviewService, QuotaOverviewService, readLocalProviderAccountUsage, readUsageWidgetSnapshot } from '../../quota-overview/service';
import { beginAppSessionBoundary } from '../../appSessionState';
import { registerMenubarRouteCatalogRefresh } from '../routeConfig';
const { collectMenubarInputs: collectActual } = await vi.importActual<typeof import('../collect')>('../collect');
let overview: QuotaOverviewService;
let nextClockStart = Date.now();
beforeEach(() => {
  overview = new QuotaOverviewService();
  mocks.app.isPackaged = true;
  vi.useFakeTimers({ now: nextClockStart }); mocks.revision = 0; mocks.listeners.clear(); mocks.refresh.mockReset(); mocks.collect.mockReset();
  mocks.sharedRead.mockReset(); mocks.sharedChanged = null; mocks.sharedAccessEpoch = 0; mocks.sharedProviderId = 'anthropic';
  mocks.receivedNotes = {}; mocks.receivedNoteListeners.clear();
  mocks.balanceFetch.mockReset(); mocks.auth.user.membershipKind = 'org';
  mocks.authRealm = 'global'; mocks.balanceEndpoint = 'https://credits.example.test';
  mocks.authListeners.clear(); mocks.usageListeners.clear();
  mocks.auth.mode = 'cloud'; mocks.auth.dataOwnerId = 'owner'; mocks.auth.ownerGeneration = 1;
  mocks.activities = []; mocks.attentionListeners.clear(); mocks.publish.mockReset();
  mocks.openOverviewSession.mockReset(); mocks.openLocalSession.mockReset();
  mocks.openDeviceManagement.mockReset(); mocks.onHelperMessage = null;
  mocks.pool = null; mocks.poolRead.mockReset(); mocks.poolRefresh.mockReset(); mocks.poolBackground.mockReset(); mocks.poolListeners.clear();
  mocks.pluginPoolRead.mockReset(); mocks.pluginAccountListeners.clear(); mocks.pluginQuotaModelListeners.clear(); mocks.pluginQuotaModels = [];
  mocks.pluginEngines = []; mocks.pluginUsageRead.mockReset(); mocks.pluginEngineListeners.clear();
  mocks.presentationListeners.clear(); mocks.providerName = 'OpenAI'; mocks.providerCustomName = false;
  mocks.applyDraftRoute.mockReset();
  mocks.connectivity.clear();
  mocks.settings = {}; mocks.deviceLink = false; mocks.listDevices.mockReset(); mocks.remoteInvoke.mockReset();
  subscriptions.__testing.reset();
  mocks.quota = { spend: 2, maxBudget: 10, currency: 'CNY', fetchedAt: Date.now(), todaySpend: null };
});
afterEach(() => {
  nextClockStart = Date.now();
  vi.clearAllTimers();
  vi.useRealTimers();
  resetMenubarDeviceIconPrefsForTests();
});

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

it('backs off exponentially with jitter after 503 and resets cooldown after recovery', async () => {
  const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.5);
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

    for (let i = 0; i < 9; i++) {
      await vi.advanceTimersByTimeAsync(2_600);
      await triggerUsageRebuild();
    }
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(6_000);
    await triggerUsageRebuild();
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(60_000);
    await triggerUsageRebuild();
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(2);

    mocks.balanceFetch.mockResolvedValueOnce(creditUsageFixture('12'));
    await vi.advanceTimersByTimeAsync(6_000);
    await triggerUsageRebuild();
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(3);
    expect(overview.latest()?.input.sources.filter(source => source.kind === 'balance')).toHaveLength(1);

    mocks.balanceFetch.mockRejectedValueOnce(Object.assign(new Error('请求失败 (503)'), { statusCode: 503 }));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await triggerUsageRebuild();
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(4);
    expect(overview.latest()?.input.sources.filter(source => source.kind === 'balance')).toHaveLength(1);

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

it('does not escalate balance backoff on transport-gated manual refreshes or shared deadlines', async () => {
  const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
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
    const deadline = Date.now() + 45_000;
    mocks.balanceFetch.mockRejectedValueOnce(
      Object.assign(new Error('请求失败 (503)'), { statusCode: 503, retryAt: deadline }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(1);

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

    mocks.balanceFetch.mockResolvedValueOnce(creditUsageFixture('14'));
    await vi.advanceTimersByTimeAsync(20_000);
    await triggerUsageRebuild();
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(7);
    expect(overview.latest()?.input.sources.filter(source => source.kind === 'balance')).toHaveLength(1);

    const sharedDeadline = Date.now() + 10 * 60_000 + 15_000;
    mocks.balanceFetch.mockRejectedValueOnce(
      Object.assign(new Error('Credit usage is temporarily unavailable'), {
        statusCode: 503, retryAt: sharedDeadline, transportGated: true,
      }),
    );
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await triggerUsageRebuild();
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(8);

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

it('coalesces concurrent balance reads and increments backoff only once per failed attempt', async () => {
  const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
  mocks.auth.user.membershipKind = 'personal';
  let rejectFetch!: (error: Error) => void;
  mocks.balanceFetch.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectFetch = reject; }));
  try {
    const first = overview['readBalance'](false, Date.now());
    const second = overview['readBalance'](false, Date.now());
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(1);
    rejectFetch(Object.assign(new Error('请求失败 (503)'), { statusCode: 503 }));
    expect(await Promise.all([first, second])).toEqual([null, null]);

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

it('coalesces plugin model evidence notifications into one overview and widget update', async () => {
  const providerId = 'acp-plugin:multi:pool';
  mocks.pluginEngines = [{ key: 'multi:pool', providerId, ghostId: 'multi', harnessId: 'pool', name: 'MultiPool',
    availability: { state: 'available' }, reportsUsage: true, models: [], permissionModes: [], defaultPermissionMode: 'ask',
    accounts: { methods: [{ id: 'login', label: 'Login', kind: 'browser' }] } }];
  const account = { id: 'default', paused: false, limit: 1, weight: 1, directory: '', running: 1,
    status: 'ready' as const, usage: { plugin: { updatedAt: Date.now(), windows: [
      { label: 'Nova Models · weekly', models: ['nova-pro'], remainingPercent: 91, windowMinutes: 10080 },
      { label: 'Orion Models · weekly', models: ['orion-sonnet'], remainingPercent: 21, windowMinutes: 10080 },
    ] } } };
  mocks.pluginPoolRead.mockResolvedValue({ providerId, configured: true, strategy: 'rotate', accounts: [account] });
  mocks.pluginQuotaModels = ['nova-pro'];
  mocks.collect.mockImplementation((deps: MenubarCollectDeps) => collectActual({ ...deps,
    readUsage: async () => null, readBalance: async () => null, activities: () => [],
  }));
  const stop = overview.acquire();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(overview.latest()?.view.sources[0]).toMatchObject({ id: providerId, value: '91' });
    const readsBefore = mocks.pluginPoolRead.mock.calls.length;
    mocks.pluginQuotaModels = ['orion-sonnet'];
    for (let i = 0; i < 3; i++) for (const notify of mocks.pluginQuotaModelListeners) notify();
    await vi.advanceTimersByTimeAsync(400);
    const view = overview.latest()?.view;
    expect(view?.sources[0]).toMatchObject({ id: providerId, value: '21' });
    expect(view && buildUsageWidgetSnapshot(view, Date.now(), () => null)?.sources[0]).toMatchObject({ id: providerId, value: '21' });
    expect(mocks.pluginPoolRead).toHaveBeenCalledTimes(readsBefore + 1);
  } finally { stop(); }
  expect(mocks.pluginQuotaModelListeners.size).toBe(0);
});

it('reads pooled quota as unattended work unless someone is looking at it', async () => {
  mocks.pool = { providerId: 'anthropic', kind: 'anthropic', configured: true, strategy: 'rotate', accounts: [] };
  mocks.poolRead.mockImplementation(async () => mocks.pool);
  mocks.collect.mockImplementation((deps: MenubarCollectDeps) => collectActual({ ...deps,
    readUsage: async () => null, readBalance: async () => null, activities: () => [],
  }));
  const reads = () => [mocks.poolBackground.mock.calls.length, mocks.poolRead.mock.calls.length];
  const release = overview.acquire();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(reads()).toEqual([1, 1]);
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 400);
    expect(reads()).toEqual([2, 2]);

    const requested = overview.fresh(1_000, { maxBuildAgeMs: 0 });
    await vi.advanceTimersByTimeAsync(0);
    await requested;
    expect(reads()).toEqual([2, 3]);

    overview.setInteractive(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(reads()).toEqual([2, 4]);
    overview.setInteractive(false);

    await vi.advanceTimersByTimeAsync(5 * 60_000 + 400);
    expect(reads()[0]).toBe(3);
  } finally { release(); }
});

it('uses reset mode instead of manual force when an attended quota window resets', async () => {
  const resetsAtSec = Math.floor((Date.now() + 60_000) / 1000);
  mocks.pool = { providerId: 'anthropic', kind: 'anthropic', configured: true, strategy: 'rotate', accounts: [{
    id: 'default', paused: false, limit: 4, weight: 1, directory: '/fixture/claude', running: 0,
    identity: 'claude@example.com', status: 'ready', usage: { claude: {
      fiveHour: { utilization: 80, resetsAt: resetsAtSec },
      sevenDay: null,
      updatedAt: Date.now(),
      source: 'cli-usage',
    } },
  }] };
  mocks.poolRead.mockImplementation(async () => mocks.pool);
  mocks.poolRefresh.mockImplementation(async () => mocks.pool);
  mocks.collect.mockImplementation((deps: MenubarCollectDeps) => collectActual({ ...deps,
    readUsage: async () => null, readBalance: async () => null, activities: () => [],
  }));
  const release = overview.acquire();
  try {
    overview.setInteractive(true);
    await vi.advanceTimersByTimeAsync(0);
    mocks.poolRefresh.mockClear();

    await vi.advanceTimersByTimeAsync(65_000);
    expect(mocks.poolRefresh).toHaveBeenCalledWith('anthropic', 'reset');
  } finally {
    overview.setInteractive(false);
    release();
  }
});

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

it('defers running previews while closed and refreshes them when the panel opens', async () => {
  const service = new MenubarService({ openNewTask() {}, overview });
  const running = { ...activity('stream'), phase: 'running' as const, attention: false };
  mocks.activities = [running];
  mocks.collect.mockResolvedValue(emptyMenubarInputs(Date.now(), 'Fixture'));
  service.init();
  await vi.advanceTimersByTimeAsync(0);
  mocks.publish.mockClear();
  mocks.activities = [{ ...running, lastActivityAt: 20, messagePreview: { id: 'next', kind: 'assistant', text: 'Fresh' } }];
  for (const listener of mocks.attentionListeners) listener();
  expect(mocks.publish).not.toHaveBeenCalled();
  mocks.onHelperMessage?.({ type: 'panel', open: true });
  expect(mocks.publish).toHaveBeenCalledWith(expect.objectContaining({
    activities: [expect.objectContaining({ sessionId: 'stream', preview: 'Fresh' })],
  }));
  service.stop();
});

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

it('publishes the shared group chat label instead of the group name in privacy mode', async () => {
  mocks.collect.mockResolvedValue(emptyMenubarInputs(Date.now(), 'Fixture'));
  mocks.activities = [{ ...activity('chat-group:one'), title: 'Private group', groupChat: { avatars: [] } }, activity('task')];
  const service = new MenubarService({ openNewTask() {}, overview });
  service.init();
  await vi.advanceTimersByTimeAsync(1500);
  mocks.onHelperMessage?.({ type: 'settings', patch: { privacy: true } });
  await vi.advanceTimersByTimeAsync(1500);
  const view = mocks.publish.mock.calls.at(-1)?.[0] as MenubarView;
  expect(view.activities?.map(row => row.title)).toEqual(['bots.groupChat.mask.catchup.main', 'menubar.tasks.private']);
  expect(JSON.stringify(view)).not.toContain('Private group');
  service.stop();
});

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

const controllingNames = () => (mocks.publish.mock.lastCall?.[0] as MenubarView | undefined)?.devices
  ?.filter(row => row.controlling).map(row => row.name);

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
  expect(mocks.publish).toHaveBeenLastCalledWith(expect.objectContaining({ remotelyControlled: false, devices: [] }));
  service.stop();
});

it('lists the account devices from the directory the overview already reads', async () => {
  overview = new QuotaOverviewService();
  mocks.deviceLink = true;
  const device = (deviceId: string, name: string, extra: Partial<DeviceLinkDeviceView> = {}): DeviceLinkDeviceView => ({
    deviceId, name, platform: 'darwin', appVersion: null, lastSeenAt: null, online: true, busy: false,
    remoteControlEnabled: true, controlEnabled: true, isSelf: false, ...extra,
  });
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
  const phoneIcon = () => published.at(-1)?.devices?.find(row => row.id === 'phone')?.icon;
  expect(phoneIcon()).not.toBe('preset:rocket');
  acceptMenubarDeviceIconPrefs({ dataOwnerId: 'owner', ownerGeneration: 1, icons: { phone: 'rocket' }, cloudIds: [] }, { dataOwnerId: 'owner', generation: 1 });
  refreshQuotaPanelsControlState();
  expect(phoneIcon()).toBe('preset:rocket');
  expect(published.at(-1)?.deviceIcons?.['preset:rocket']).toMatch(/^<svg /);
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
  mocks.listDevices.mockResolvedValue({ devices, stale: true, displayBudget: { remainingMs: 0 } });
  await vi.advanceTimersByTimeAsync(10 * 60_000 + 1_000);
  expect(mocks.listDevices.mock.calls.length).toBeGreaterThan(1);
  expect(published.at(-1)?.devices).toEqual([]);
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
  mocks.listDevices.mockResolvedValue({ devices });
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  expect(published.at(-1)?.devices).toHaveLength(5);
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

it('rechecks standalone Codex auth on cached menu readings without falling back to the default account', async () => {
  const { buildUserProvider } = await import('@cindy/model-providers');
  const placement = await import('../../subscription-accounts/placement');
  const provider = buildUserProvider({ id: 'codex-extra', name: 'Extra', auth: { method: 'oauth', native: 'codex' }, runtimes: {} });
  const now = Date.now(), resetsAt = Math.floor(now / 1000) + 3600;
  const readCodex = vi.fn(async () => ({ updatedAt: now, primary: { usedPercent: 23, windowMinutes: 300, resetsAt } }));
  const resolve = vi.spyOn(placement, 'resolveSubscriptionPoolProvider').mockReturnValue(null);
  mocks.codexAccountState.mockImplementation((id: string) => ({ authenticated: id === provider.id }));
  mocks.collect.mockImplementation((deps: MenubarCollectDeps) => collectActual({
    ...deps, listProviders: async () => [{ ...provider, connected: true }], readCodex,
    readUsage: async () => null, readBalance: async () => null, activities: () => [],
  }));
  const stop = getQuotaOverviewService().acquire();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(getQuotaOverviewService().latest()?.view.sources).toHaveLength(1);
    const all = await readLocalProviderAccountUsage();
    expect(all.accounts).toMatchObject([{ providerId: provider.id, windows: [{ usedPercent: 23, resetsAtMs: resetsAt * 1000 }] }]);
    expect(await readLocalProviderAccountUsage(provider.id)).toEqual(all);
    resolve.mockReturnValue({ kind: 'openai', providerId: provider.id, ownAccount: 'moved' });
    expect((await readLocalProviderAccountUsage(provider.id)).accounts).toEqual([]);
    resolve.mockReturnValue(null);
    mocks.codexAccountState.mockReturnValue({ authenticated: false });
    expect(await readLocalProviderAccountUsage(provider.id)).toEqual({ status: 'unavailable', accounts: [] });
    expect((await readLocalProviderAccountUsage()).accounts).toEqual([]);
    expect(readCodex).toHaveBeenCalledTimes(1);
  } finally {
    resolve.mockRestore();
    mocks.codexAccountState.mockReset();
    stop();
    await vi.advanceTimersByTimeAsync(60_000);
  }
});

it('keeps each provider queryable when the menu combines profiles for the same Claude account', async () => {
  const { buildUserProvider } = await import('@cindy/model-providers');
  const placement = await import('../../subscription-accounts/placement');
  const now = Date.now();
  const providers = ['one', 'two'].map(id => ({
    ...buildUserProvider({ id, name: id, auth: { method: 'apiKey' }, runtimes: {} }),
    connected: true, subscriptionAccountPool: 'anthropic' as const,
  }));
  const accounts = providers.map(({ id }, i) => ({
    id, paused: false, weight: 1, limit: 1, running: 0, status: 'ready' as const, directory: '/fixture/' + id,
    identity: 'shared@example.test', usageUpdatedAt: now, usage: { claude: { source: 'oauth-endpoint' as const, updatedAt: now,
      fiveHour: { utilization: 10 + 20 * i, resetsAt: now / 1000 + 3600 } } },
  }));
  mocks.pool = { kind: 'anthropic', providerId: 'anthropic', configured: true, strategy: 'rotate', accounts };
  const pool = mocks.pool;
  const membership = vi.spyOn(placement, 'accountProviderId').mockImplementation((_kind, id) => id);
  const readPool = vi.fn(async (id: string) => ({ ...pool, providerId: id, accounts: accounts.filter(account => account.id === id) }));
  mocks.collect.mockImplementation((deps: MenubarCollectDeps) => collectActual({
    ...deps, listProviders: async () => providers, readSubscriptionPool: readPool, readBalance: async () => null,
    readUsage: async () => null, activities: () => [],
  }));
  const service = getQuotaOverviewService();
  const stop = service.acquire();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(service.latest()?.view.sources).toHaveLength(1);
    const all = await readLocalProviderAccountUsage();
    expect(all.accounts.map(row => [row.providerId, row.windows[0]?.usedPercent])).toEqual([['one', 10], ['two', 30]]);
    expect((await readLocalProviderAccountUsage('two')).accounts).toEqual([all.accounts[1]]);
    mocks.pool = { ...pool, accounts: accounts.slice(0, 1) };
    expect((await readLocalProviderAccountUsage()).accounts).toEqual([all.accounts[0]]);
    expect((await readLocalProviderAccountUsage('two')).accounts).toEqual([]);
    expect(readPool.mock.calls).toEqual([['one'], ['two']]);
  } finally {
    membership.mockRestore();
    stop();
    await vi.advanceTimersByTimeAsync(60_000);
  }
});

it.each([true, false])('reuses local provider quota and drops invalidated readings (panel open: %s)', async panelOpen => {
  const now = Date.now(), reset = now + 86_400_000;
  const providerId = 'kimi-coding';
  const { buildUserProvider } = await import('@cindy/model-providers');
  const provider = buildUserProvider({ id: providerId, name: 'Kimi Code', auth: { method: 'apiKey' },
    runtimes: { pi: { baseUrl: 'https://api.kimi.com/coding/v1', wireProtocol: 'openai-chat',
      models: [{ id: 'kimi-for-coding', name: 'Kimi' }] } },
  });
  const readKimi: NonNullable<MenubarCollectDeps['readKimi']> = vi.fn(async () => ({
    status: 'ready' as const, stale: false, snapshot: { kind: 'kimi-coding-quota' as const, fetchedAt: now,
      windows: [{ id: 'limit_7d' as const, usedPercent: 35, resetsAt: reset }] },
  }));
  let connected = true;
  mocks.collect.mockImplementation((deps: MenubarCollectDeps) => collectActual({ ...deps, readKimi,
    listProviders: async () => [{ ...provider, connected }], readUsage: async () => null, activities: () => [],
  }));
  const service = getQuotaOverviewService();
  const release = panelOpen ? service.acquire() : undefined;
  const read = async (id?: string) => {
    const pending = readLocalProviderAccountUsage(id);
    await vi.advanceTimersByTimeAsync(0);
    return pending;
  };
  try {
    await vi.advanceTimersByTimeAsync(0);
    if (panelOpen) expect(service.latest()?.view.sources.find(s => s.id === providerId)).toMatchObject({ value: '65', resetsAtMs: reset });
    const all = await read();
    expect(all).toMatchObject({ accounts: [{ providerId, status: 'available',
      windows: [{ usedPercent: 35, resetsAtMs: reset, windowMinutes: 10080 }], updatedAtMs: now }] });
    expect(await read(providerId)).toEqual(all);
    expect(readKimi).toHaveBeenCalledOnce();
    connected = false;
    if (panelOpen) mocks.auth.ownerGeneration++;
    else for (const changed of mocks.presentationListeners) changed();
    expect(await read(providerId)).toMatchObject({ status: 'unavailable', accounts: [] });
  } finally {
    release?.();
    await vi.advanceTimersByTimeAsync(60_000);
  }
  expect(service.latest()).toBeNull();
});

it('answers a widget request with no panel running and stops collecting when the lease ends', async () => {
  mocks.collect.mockResolvedValue(emptyMenubarInputs(Date.now(), 'Fixture'));
  const pending = readUsageWidgetSnapshot();
  await vi.advanceTimersByTimeAsync(0);
  expect(await pending).toMatchObject({ ok: true, snapshot: { version: 1, sources: [] } });
  expect(mocks.collect).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(30 * 60_000);
  expect(getQuotaOverviewService().latest()).toBeNull();
});

it('refreshes only allowed official balances independently of cached widget sources', async () => {
  const now = Date.now();
  const collected = emptyMenubarInputs(now, 'Fixture');
  collected.sources.push(
    { kind: 'balance', id: 'balance', logoSvg: '', available: 80, fullAmount: 100,
      burnPerDay: 10, observedAtMs: now, currency: 'USD', quota: null },
    { kind: 'subscription', id: 'plan', providerId: 'plan', family: 'codex', logoSvg: '', brand: 'Codex',
      account: null, plan: null, credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: now,
      windows: [{ kind: 'week', label: 'weekly', usedPercent: 20, resetsAtMs: now + 60_000, windowMinutes: 10080 }] },
  );
  for (const id of ['ds', 'blocked', 'proxy']) {
    collected.sources.push({ kind: 'payg', id, providerId: id, name: 'DeepSeek', billing: 'api', logoSvg: '' });
  }
  mocks.collect.mockResolvedValue(collected);
  setAccountUsageProviderReader(id => ({
    id, name: 'DeepSeek', source: 'user', agents: ['codex'], auth: { method: 'apiKey' },
    routing: { codex: { upstream: id === 'proxy' ? 'https://example.org' : 'https://api.deepseek.com', authStrategy: 'api-key-header' } },
    models: {},
  }));
  setAccountUsageKeyReader(() => 'fixture-key');
  setAccountUsageNow(() => Date.now());
  const query = vi.fn().mockResolvedValueOnce(Response.json({ is_available: true, balance_infos: [
    { currency: 'CNY', total_balance: '8.20', granted_balance: '2', topped_up_balance: '6.20' },
    { currency: 'USD', total_balance: '0', granted_balance: '0', topped_up_balance: '0' },
  ] })).mockRejectedValue(new Error('offline'));
  setAccountUsageFetch(query);
  try {
    const pending = readUsageWidgetSnapshot();
    await vi.advanceTimersByTimeAsync(0);
    const first = await pending;
    expect(first.ok && first.snapshot.providerBalances).toEqual([
      { providerId: 'ds', name: 'DeepSeek', fetchedAtMs: now, currency: 'CNY', totalBalance: '8.20' },
      { providerId: 'ds', name: 'DeepSeek', fetchedAtMs: now, currency: 'USD', totalBalance: '0' },
    ]);
    expect(query).toHaveBeenCalledOnce();
    expect(String(query.mock.calls[0]![0])).toBe('https://api.deepseek.com/user/balance');
    expect(JSON.stringify(first)).not.toContain('fixture-key');
    await vi.advanceTimersByTimeAsync(16_000);
    const next = await readUsageWidgetSnapshot();
    expect(query).toHaveBeenCalledTimes(2);
    expect(next.ok && next.snapshot.providerBalances).toBeUndefined();
    expect(next.ok && next.snapshot.sources.map(source => source.kind).sort()).toEqual(['balance', 'subscription']);
  } finally {
    resetProviderAccountUsageForTest();
    await vi.advanceTimersByTimeAsync(30 * 60_000);
  }
});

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
    await vi.advanceTimersByTimeAsync(31 * 60_000);
    getQuotaOverviewService().acquire()();
  }
});

it('keeps Linux quota polling and low alerts after the main window closes until disabled', async () => {
  mocks.settings = { enabled: true, lowAlert: true };
  mocks.showNotification.mockClear();
  const service = new QuotaOverviewService();
  const getOverview = vi.spyOn(quotaOverview, 'getQuotaOverviewService').mockReturnValue(service);
  let available = 80;
  mocks.collect.mockImplementation(() => ({
    ...emptyMenubarInputs(Date.now(), 'Fixture'),
    sources: [{ kind: 'balance', id: 'balance', logoSvg: '', available, fullAmount: 100,
      burnPerDay: 10, observedAtMs: Date.now(), currency: 'USD', quota: null }],
  }));
  const win = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), { isDestroyed: () => false, send: vi.fn() }),
    isDestroyed: () => false, setSkipTaskbar: vi.fn(),
    setAlwaysOnTop: vi.fn(), setResizable: vi.fn(), setTitle: vi.fn(),
    destroy: vi.fn(() => win.emit('closed')),
  });
  mocks.createTrayWindow.mockReturnValueOnce(win);
  const lifecycle = createLinuxQuotaPanelLifecycle({
    isSupported: () => true, isQuitting: () => false, isTrayActive: () => true,
    hasStatusNotifierHost: () => true, hasLiveMainWindow: () => true,
    createPanel: () => new WindowsQuotaPanel(() => null, vi.fn()), onPanelCreated: vi.fn(),
  });
  try {
    const panel = lifecycle.ensure()!;
    lifecycle.markMainWindowPrewarmReady();
    lifecycle.onMainWindowClosed();
    expect(win.destroy).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(service.latest()?.input.sources).toContainEqual(expect.objectContaining({ available: 80 }));
    available = 5;
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(service.latest()?.input.sources).toContainEqual(expect.objectContaining({ available: 5 }));
    expect(mocks.showNotification).toHaveBeenCalledExactlyOnceWith({ title: 'menubar.notify.lowTitle', body: 'menubar.notify.lowBody' });

    expect(panel.setEnabled(false).enabled).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    mocks.collect.mockClear();
    for (const listener of mocks.usageListeners) listener();
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(mocks.collect).not.toHaveBeenCalled();
  } finally {
    lifecycle.dispose();
    getOverview.mockRestore();
  }
});

it('shows one low-quota notification without creating a never-hovered Windows tray window', async () => {
  mocks.settings = { enabled: true, lowAlert: true };
  mocks.createTrayWindow.mockClear();
  mocks.showNotification.mockClear();
  const service = new QuotaOverviewService();
  const getOverview = vi.spyOn(quotaOverview, 'getQuotaOverviewService').mockReturnValue(service);
  let available = 80;
  mocks.collect.mockImplementation(() => ({
    ...emptyMenubarInputs(Date.now(), 'Fixture'),
    sources: [{ kind: 'balance', id: 'balance', logoSvg: '', available, fullAmount: 100,
      burnPerDay: 10, observedAtMs: Date.now(), currency: 'USD', quota: null }],
  }));
  const platform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  let panel: WindowsQuotaPanel | undefined;
  try {
    const owner = { isDestroyed: () => false, webContents: {} } as Electron.BrowserWindow;
    panel = new WindowsQuotaPanel(() => owner, vi.fn());
    panel.start();
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(service.latest()?.input.sources).toContainEqual(expect.objectContaining({ available: 80 }));
    expect(mocks.createTrayWindow).not.toHaveBeenCalled();
    expect(mocks.showNotification).not.toHaveBeenCalled();

    const refreshUsage = async () => {
      for (const listener of mocks.usageListeners) listener();
      await vi.advanceTimersByTimeAsync(400);
    };
    available = 5;
    await refreshUsage();
    expect(mocks.showNotification).toHaveBeenCalledTimes(1);
    expect(mocks.showNotification).toHaveBeenCalledWith({ title: 'menubar.notify.lowTitle', body: 'menubar.notify.lowBody' });
    available = 4;
    await refreshUsage();
    expect(service.latest()?.input.sources).toContainEqual(expect.objectContaining({ available: 4 }));
    expect(mocks.showNotification).toHaveBeenCalledTimes(1);
    expect(mocks.createTrayWindow).not.toHaveBeenCalled();
  } finally {
    panel?.dispose();
    Object.defineProperty(process, 'platform', { value: platform });
    getOverview.mockRestore();
  }
});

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
  expect(mocks.sharedRead).toHaveBeenCalledTimes(1);
  expect(overview.latest()?.input.sources).toContainEqual(expect.objectContaining({ id: 'share:share-one', providerId: 'anthropic' }));
  expect(mocks.publish.mock.lastCall?.[0].sources).toContainEqual(expect.objectContaining({ id: 'share:share-one', value: '64', accountCount: 2 }));
  expect(mocks.publish.mock.lastCall?.[0].details['share:share-one']).toMatchObject({
    plan: 'menubar.routing.accounts_other', saySecondary: 'menubar.shared.note',
  });
  expect(buildUsageWidgetSnapshot(overview.latest()!.view, Date.now(), () => null)?.sources)
    .toContainEqual(expect.objectContaining({ id: 'share:share-one', logo: 'claude' }));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(mocks.sharedRead).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(mocks.sharedRead).toHaveBeenCalledTimes(2);
  mocks.onHelperMessage?.({ type: 'panel', open: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.sharedRead).toHaveBeenCalledTimes(3);
  let finishRefresh!: (value: unknown) => void;
  mocks.sharedRead.mockImplementationOnce(() => new Promise(done => { finishRefresh = done; }));
  const beforeRefresh = mocks.publish.mock.calls.length;
  mocks.onHelperMessage?.({ type: 'refresh' });
  await vi.advanceTimersByTimeAsync(400);
  for (const [view] of mocks.publish.mock.calls.slice(beforeRefresh)) {
    expect(view.details['share:share-one']).toBeDefined();
  }
  finishRefresh(response);
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.publish.mock.lastCall?.[0].details['share:share-one']).toBeDefined();
  mocks.sharedRead.mockRejectedValueOnce(new Error('access denied'));
  mocks.sharedAccessEpoch++;
  mocks.sharedChanged?.();
  expect(overview.latest()?.input.sources).not.toContainEqual(expect.objectContaining({ id: 'share:share-one' }));
  expect(mocks.publish.mock.lastCall?.[0].details['share:share-one']).toBeUndefined();
  service.stop();
  expect(mocks.sharedChanged).toBeNull();
  const calls = mocks.sharedRead.mock.calls.length;
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(mocks.sharedRead).toHaveBeenCalledTimes(calls);
});

it('renames a received share in the menu bar and phone widget as soon as its private note changes', async () => {
  mocks.sharedRead.mockResolvedValue({ version: 1, capabilities: { quota: true, usage: false },
    status: { quota: 'ready', usage: 'disabled' }, usage: null,
    quota: { group: false, partial: false, accounts: [{ state: 'ready', updatedAt: Date.now(), balance: null,
      windows: [{ kind: 'week', remainingPercent: 46, resetsAt: Date.now() + 86_400_000, windowMinutes: 10080, label: null }] }] },
  });
  mocks.collect.mockResolvedValue(emptyMenubarInputs(Date.now(), 'Fixture'));
  const service = new MenubarService({ openNewTask() {}, overview });
  service.init();
  await vi.advanceTimersByTimeAsync(0);
  const names = () => [
    mocks.publish.mock.lastCall?.[0].sources.find((source: { id: string }) => source.id === 'share:share-one')?.name,
    buildUsageWidgetSnapshot(overview.latest()!.view, Date.now(), () => null)?.sources.find(source => source.id === 'share:share-one')?.name,
  ];
  const setNotes = (notes: Record<string, string>) => {
    mocks.receivedNotes = notes;
    for (const listener of mocks.receivedNoteListeners) listener();
  };
  expect(names()).toEqual(['Private sharer', 'Private sharer']);
  setNotes({ 'share-one': 'Studio plan', 'share-two': 'Other plan' });
  expect(names()).toEqual(['Studio plan', 'Studio plan']);
  mocks.onHelperMessage?.({ type: 'settings', patch: { privacy: true } });
  await vi.advanceTimersByTimeAsync(400);
  expect(names()).toEqual(['Claude', 'Claude']);
  mocks.onHelperMessage?.({ type: 'settings', patch: { privacy: false } });
  await vi.advanceTimersByTimeAsync(400);
  expect(names()).toEqual(['Studio plan', 'Studio plan']);
  setNotes({ 'share-two': 'Other plan' });
  expect(names()).toEqual(['Private sharer', 'Private sharer']);
  expect(mocks.sharedRead).toHaveBeenCalledTimes(1);
  service.stop();
  expect(mocks.receivedNoteListeners.size).toBe(0);
});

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

function prepareAccountSwitchPanel() {
  mocks.auth.user.membershipKind = 'personal';
  mocks.balanceFetch.mockImplementation(async () => creditUsageFixture('7'));
  mocks.sharedRead.mockImplementation(async () => ({ version: 1, capabilities: { quota: true, usage: false },
    status: { quota: 'ready', usage: 'disabled' }, usage: null,
    quota: { group: false, partial: false, accounts: [{ state: 'ready', updatedAt: Date.now(), balance: null,
      windows: [{ kind: 'week', remainingPercent: 82, resetsAt: Date.now() + 60 * 60_000, windowMinutes: 10080, label: null }] }] },
  }));
  mocks.collect.mockImplementation((deps: MenubarCollectDeps) => collectActual({ ...deps,
    readUsage: async () => null, activities: () => [],
  }));
}
const presentedSourceIds = () => (mocks.publish.mock.lastCall?.[0] as MenubarView).sources.map(source => source.id).sort();

it.each(['idle', 'usage-changed', 'collecting'])('restores the original account quota as soon as a failed account switch rolls back (%s)', async during => {
  prepareAccountSwitchPanel();
  const service = new MenubarService({ openNewTask() {}, overview });
  let releaseBoundary: (() => void) | undefined;
  try {
    service.init();
    await vi.advanceTimersByTimeAsync(0);
    const original = presentedSourceIds();
    expect(original).toEqual(['cindy', 'share:share-one']);

    let finishCollect: (() => void) | undefined;
    if (during === 'collecting') {
      mocks.collect.mockImplementationOnce(async () => {
        await new Promise<void>(done => { finishCollect = done; });
        return emptyMenubarInputs(Date.now(), 'Fixture');
      });
      overview.rebuildSoon();
      await vi.advanceTimersByTimeAsync(0);
    }
    releaseBoundary = beginAppSessionBoundary();
    expect(presentedSourceIds()).toEqual([]);
    if (during === 'usage-changed') for (const listener of mocks.usageListeners) listener();
    finishCollect?.();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(presentedSourceIds()).toEqual([]);

    const collects = mocks.collect.mock.calls.length;
    releaseBoundary();
    await vi.advanceTimersByTimeAsync(0);
    expect(presentedSourceIds()).toEqual(original);
    expect(mocks.collect).toHaveBeenCalledTimes(collects + 1);
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(1);
    expect(mocks.sharedRead).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(presentedSourceIds()).toEqual(original);
    expect(mocks.collect).toHaveBeenCalledTimes(collects + 1);
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(1);
    expect(mocks.sharedRead).toHaveBeenCalledTimes(2);
  } finally {
    service.stop();
    releaseBoundary?.();
  }
});

it('reads the new account once after a successful switch and keeps serving its cached quota', async () => {
  prepareAccountSwitchPanel();
  const service = new MenubarService({ openNewTask() {}, overview });
  let releaseBoundary: (() => void) | undefined;
  try {
    service.init();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.collect).toHaveBeenCalledTimes(1);
    releaseBoundary = beginAppSessionBoundary();
    mocks.auth.dataOwnerId = 'other';
    mocks.auth.ownerGeneration++;
    releaseBoundary();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(presentedSourceIds()).toEqual([]);
    expect(mocks.collect).toHaveBeenCalledTimes(1);
    expect(mocks.sharedRead).toHaveBeenCalledTimes(1);

    mocks.balanceFetch.mockImplementation(async () => creditUsageFixture('3'));
    for (const changed of [...mocks.authListeners]) changed({ isAuthenticated: true });
    await vi.advanceTimersByTimeAsync(400);
    expect(presentedSourceIds()).toEqual(['cindy', 'share:share-one']);
    expect(overview.latest()).toMatchObject({ ownerId: 'other' });
    expect(overview.cachedBalance()?.available).toBe(3);
    expect(mocks.collect).toHaveBeenCalledTimes(2);
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(2);
    expect(mocks.sharedRead).toHaveBeenCalledTimes(2);

    for (const listener of mocks.usageListeners) listener();
    await vi.advanceTimersByTimeAsync(400);
    expect(mocks.collect).toHaveBeenCalledTimes(3);
    expect(mocks.balanceFetch).toHaveBeenCalledTimes(2);
    expect(mocks.sharedRead).toHaveBeenCalledTimes(2);
  } finally {
    service.stop();
    releaseBoundary?.();
  }
});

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

it('retires cached and in-flight browser quotas when a local connection is disconnected', async () => {
  const now = Date.now();
  const inFlight = Promise.withResolvers<ReturnType<typeof emptyMenubarInputs>>();
  const collected = emptyMenubarInputs(now, 'Fixture');
  const oldSource = {
    kind: 'subscription' as const, id: 'personal-a', providerId: 'personal-a', family: 'bailian-personal' as const,
    logoSvg: '', brand: 'Bailian Token Plan', account: null, plan: null, credits: null, creditsUnlimited: false,
    prepaidUsd: null, updatedAtMs: now,
    windows: [{ kind: 'period' as const, label: 'monthly', usedPercent: 20, resetsAtMs: now + 60_000, windowMinutes: 0 }],
  };
  const other = { ...oldSource, id: 'personal-b', providerId: 'personal-b', family: 'qianfan-personal' as const, brand: 'Qianfan' };
  const before = { ...collected, sources: [oldSource, other], localSubscriptions: [oldSource, other] };
  const after = { ...collected, sources: [other], localSubscriptions: [other] };
  mocks.collect.mockResolvedValueOnce(before).mockReturnValueOnce(inFlight.promise).mockResolvedValue(after);
  const service = getQuotaOverviewService();
  const seen: string[][] = [];
  const off = service.subscribe(build => { seen.push(build.view.sources.map(source => source.id)); });
  const release = service.acquire();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect((await readLocalProviderAccountUsage('personal-a')).status).toBe('available');
    service.rebuildSoon();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.collect).toHaveBeenCalledTimes(2);
    service.rebuildLocalQuotaView();
    const pending = readLocalProviderAccountUsage('personal-a');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await pending).toMatchObject({ status: 'unavailable', accounts: [] });
    inFlight.resolve(before);
    await vi.advanceTimersByTimeAsync(500);
    expect(seen).toEqual([['personal-a', 'personal-b'], ['personal-b']]);
    expect((await readLocalProviderAccountUsage()).accounts.map(row => row.providerId)).toEqual(['personal-b']);
  } finally {
    inFlight.resolve(before);
    off();
    release();
    await vi.advanceTimersByTimeAsync(60_000);
  }
});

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

const QUOTA_PEER: DeviceLinkDeviceView = {
  deviceId: 'peer', name: 'Peer', platform: 'darwin', appVersion: '0.0.0', lastSeenAt: null, online: true, busy: false,
  remoteControlEnabled: true, controlEnabled: true, isSelf: false,
};
const peerCatalogReads = () => mocks.remoteInvoke.mock.calls.filter(([, channel]) => channel === 'maker:provider:list').length;
function readRemoteAndRoutes(routeAges: (number | undefined)[], invalidate = vi.fn(), needsRemoteCatalogRecovery = () => false) {
  registerMenubarRouteCatalogRefresh(async ({ remoteMaxAgeMs }) => { routeAges.push(remoteMaxAgeMs); }, {
    invalidateRemoteCatalogs: invalidate, needsRemoteCatalogRecovery,
  });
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

function signalConnectivity(signal: DeviceLinkConnectivitySignal) {
  for (const listener of mocks.connectivity) listener(signal);
}

it('recovers the first failed provider read and route catalog together on connection, without polling healthy peers again', async () => {
  mocks.deviceLink = true;
  mocks.listDevices.mockResolvedValue({ devices: [QUOTA_PEER, { ...QUOTA_PEER, deviceId: 'phone', platform: 'ios' }] });
  mocks.remoteInvoke.mockResolvedValueOnce({ ok: false, error: { code: 'IPC_ERROR', message: 'Metadata scope changed' } });
  mocks.remoteInvoke.mockImplementation(async (_deviceId: string, channel: string) => (
    channel === 'maker:provider:list' ? { ok: true, result: { providers: [] } } : { ok: true, result: [] }));
  const invalidate = vi.fn();
  readRemoteAndRoutes([], invalidate);
  const release = overview.acquire();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(peerCatalogReads()).toBe(1);
    signalConnectivity({ kind: 'peer-online', deviceId: 'phone' });
    await vi.advanceTimersByTimeAsync(500);
    expect(peerCatalogReads()).toBe(1);
    signalConnectivity({ kind: 'relay-online' });
    signalConnectivity({ kind: 'peer-online', deviceId: QUOTA_PEER.deviceId });
    await vi.advanceTimersByTimeAsync(500);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(peerCatalogReads()).toBe(2);
    await vi.advanceTimersByTimeAsync(75_000);
    signalConnectivity({ kind: 'relay-online' });
    signalConnectivity({ kind: 'peer-online', deviceId: QUOTA_PEER.deviceId });
    await vi.advanceTimersByTimeAsync(500);
    expect(peerCatalogReads()).toBe(2);
    expect(invalidate).toHaveBeenCalledTimes(1);
  } finally { release(); registerMenubarRouteCatalogRefresh(async () => undefined); }
  expect(mocks.connectivity.size).toBe(0);
});

it.each([true, false])('recovers a second computer after directory failure (previously listed: %s)', async (listed) => {
  mocks.deviceLink = true;
  const other = { ...QUOTA_PEER, deviceId: 'second' };
  mocks.listDevices.mockRejectedValueOnce(new Error('not ready'))
    .mockResolvedValueOnce({ devices: listed ? [QUOTA_PEER, { ...other, online: false }] : [QUOTA_PEER] })
    .mockResolvedValue({ devices: [QUOTA_PEER, other] });
  mocks.remoteInvoke.mockImplementation(async (_deviceId: string, channel: string) => (
    channel === 'maker:provider:list' ? { ok: true, result: { providers: [] } } : { ok: true, result: [] }));
  mocks.collect.mockImplementation(collectActual);
  const release = overview.acquire();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(peerCatalogReads()).toBe(0);
    signalConnectivity({ kind: 'relay-online' });
    await vi.advanceTimersByTimeAsync(500);
    expect(peerCatalogReads()).toBe(1);
    signalConnectivity({ kind: 'peer-online', deviceId: other.deviceId });
    await vi.advanceTimersByTimeAsync(500);
    expect(mocks.remoteInvoke).toHaveBeenCalledWith(other.deviceId, 'maker:provider:list', expect.any(Array));
    expect(mocks.listDevices).toHaveBeenCalledTimes(3);
  } finally { release(); }
});

it('refreshes the route catalog when a route-only computer reconnects but ignores phones', async () => {
  mocks.deviceLink = true;
  mocks.listDevices.mockResolvedValue({ devices: [QUOTA_PEER, { ...QUOTA_PEER, deviceId: 'older', appVersion: '0.1.0', online: false, remoteControlEnabled: false }, { ...QUOTA_PEER, deviceId: 'phone', platform: 'ios' }, { ...QUOTA_PEER, deviceId: 'harmony', platform: 'harmonyos' }] });
  mocks.remoteInvoke.mockImplementation(async (_deviceId: string, channel: string) => (
    channel === 'maker:provider:list' ? { ok: true, result: { providers: [] } } : { ok: true, result: [] }));
  const invalidate = vi.fn();
  readRemoteAndRoutes([], invalidate, () => true);
  const release = overview.acquire();
  try {
    await vi.advanceTimersByTimeAsync(0);
    signalConnectivity({ kind: 'peer-online', deviceId: 'phone' });
    signalConnectivity({ kind: 'peer-online', deviceId: 'harmony' });
    await vi.advanceTimersByTimeAsync(500);
    expect(invalidate).not.toHaveBeenCalled();
    signalConnectivity({ kind: 'peer-online', deviceId: 'older' });
    await vi.advanceTimersByTimeAsync(500);
    expect(invalidate).toHaveBeenCalledTimes(1);
  } finally { release(); registerMenubarRouteCatalogRefresh(async () => undefined); }
});

it('defers route-only reconnects until the session stabilizes and reuses healthy quota readings', async () => {
  mocks.deviceLink = true;
  mocks.listDevices.mockResolvedValue({ devices: [QUOTA_PEER] });
  mocks.remoteInvoke.mockImplementation(async (_deviceId: string, channel: string) => (
    channel === 'maker:provider:list' ? { ok: true, result: { providers: [] } } : { ok: true, result: [] }));
  const invalidate = vi.fn();
  readRemoteAndRoutes([], invalidate, () => true);
  const release = overview.acquire();
  let stable: (() => void) | undefined;
  try {
    await vi.advanceTimersByTimeAsync(0);
    stable = beginAppSessionBoundary();
    signalConnectivity({ kind: 'peer-online', deviceId: QUOTA_PEER.deviceId });
    await vi.advanceTimersByTimeAsync(500);
    expect(invalidate).not.toHaveBeenCalled();
    stable();
    await vi.advanceTimersByTimeAsync(500);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(peerCatalogReads()).toBe(1);
  } finally { stable?.(); release(); registerMenubarRouteCatalogRefresh(async () => undefined); }
});

it('remembers a peer coming online during the first read but limits repeated recovery on sustained failures', async () => {
  mocks.deviceLink = true;
  mocks.listDevices.mockResolvedValue({ devices: [QUOTA_PEER] });
  const failure = { ok: false, error: { code: 'TIMEOUT', message: 'timed out' } };
  let settle!: (reply: unknown) => void;
  mocks.remoteInvoke.mockImplementationOnce(() => new Promise((done) => { settle = done; })).mockResolvedValue(failure);
  readRemoteAndRoutes([]);
  const release = overview.acquire();
  try {
    await vi.advanceTimersByTimeAsync(0);
    signalConnectivity({ kind: 'peer-online', deviceId: QUOTA_PEER.deviceId });
    settle(failure);
    await vi.advanceTimersByTimeAsync(500);
    expect(peerCatalogReads()).toBe(2);
    for (let i = 0; i < 4; i++) {
      signalConnectivity({ kind: 'peer-online', deviceId: QUOTA_PEER.deviceId });
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(peerCatalogReads()).toBe(2);
  } finally { release(); registerMenubarRouteCatalogRefresh(async () => undefined); }
});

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
    const readsAt = [] as number[];
    for (let minute = 1; minute <= 60; minute++) {
      const before = peerCatalogReads();
      await broadcastUsageFor(60_000);
      if (peerCatalogReads() > before) readsAt.push(minute);
    }
    expect(readsAt).toEqual([2, 4, 8, 16, 26, 36, 46, 56]);
    expect(routeAges.length).toBeGreaterThan(100);
    expect(new Set(routeAges)).toEqual(new Set([10 * 60_000]));

    routeAges.length = 0;
    const opened = peerCatalogReads();
    overview.setInteractive(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(peerCatalogReads()).toBe(opened + 1);
    await vi.advanceTimersByTimeAsync(3 * 60_000 + 1_000);
    expect(peerCatalogReads()).toBe(opened + 4);
    expect(new Set(routeAges)).toEqual(new Set([60_000]));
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
    routeAges.length = 0;
    overview.refresh(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(peerCatalogReads()).toBe(6);
    expect(routeAges).toEqual([60_000]);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(peerCatalogReads()).toBe(7);

    mocks.remoteInvoke.mockImplementation(async (_deviceId: string, channel: string) => (
      channel === 'maker:provider:list' ? { ok: true, result: { providers: [] } } : { ok: true, result: [] }));
    await vi.advanceTimersByTimeAsync(121_000);
    expect(peerCatalogReads()).toBe(8);
    await broadcastUsageFor(9 * 60_000);
    expect(peerCatalogReads()).toBe(8);
    await broadcastUsageFor(2 * 60_000);
    expect(peerCatalogReads()).toBe(9);

    mocks.remoteInvoke.mockResolvedValue({ ok: false, error: { code: 'TIMEOUT', message: 'timed out' } });
    await broadcastUsageFor(9 * 60_000 + 30_000);
    expect(peerCatalogReads()).toBe(10);
    release();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(peerCatalogReads()).toBe(10);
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
    expect(peerCatalogReads()).toBe(5);
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(peerCatalogReads()).toBe(6);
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
    let settle!: (reply: unknown) => void;
    mocks.remoteInvoke.mockImplementationOnce(() => new Promise((done) => { settle = done; }));
    await vi.advanceTimersByTimeAsync(8 * 60_000);
    expect(peerCatalogReads()).toBe(5);
    release();
    settle({ ok: false, error: { code: 'TIMEOUT', message: 'timed out' } });
    await vi.advanceTimersByTimeAsync(0);
    release = overview.acquire();
    await vi.advanceTimersByTimeAsync(0);
    expect(peerCatalogReads()).toBe(6);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(peerCatalogReads()).toBe(7);
  } finally { release(); registerMenubarRouteCatalogRefresh(async () => undefined); randomSpy.mockRestore(); }
});

it('keeps all readable Antigravity share account windows in routing across republish, expiry and access refusal', async () => {
  const now = Date.now();
  const providerId = 'acp-plugin:_root__cindy-antigravity-acp:agy';
  const gemini = 'gemini-4-neon';
  const opus = 'claude-opus-4-6-thinking';
  mocks.sharedProviderId = providerId;
  const account = (geminiLeft: number, opusLeft: number, opusReset: number) => ({
    state: 'ready', updatedAt: now, balance: null, routing: { models: [gemini, opus], coolingScopes: { '': now + 500 } }, windows: [
      { kind: 'week', label: 'Gemini Models · weekly', models: [gemini], remainingPercent: geminiLeft, resetsAt: now + 60_000, windowMinutes: 10_080 },
      { kind: 'week', label: 'Claude and GPT models · weekly', models: [opus], remainingPercent: opusLeft, resetsAt: opusReset, windowMinutes: 10_080 },
    ],
  });
  mocks.sharedRead.mockResolvedValue({ version: 1, capabilities: { quota: true, usage: false }, status: { quota: 'ready', usage: 'disabled' }, usage: null,
    quota: { group: true, partial: true, accounts: [account(90, 0, now + 60_000), account(0, 90, now + 1_000), { ...account(100, 100, now + 60_000), state: 'offline' }] },
  });
  const ownPool = { providerId: 'anthropic', accounts: [] };
  mocks.collect.mockResolvedValue({ ...emptyMenubarInputs(now, 'Fixture'), routing: { subscriptions: [], pools: [ownPool] } });
  const release = overview.acquire();
  try {
    await vi.advanceTimersByTimeAsync(0);
    const snapshot = () => overview.latest()?.routing;
    const sharePool = () => snapshot()?.pools.find(pool => pool.deviceId === 'share:share-one');
    expect(snapshot()?.pools).toHaveLength(2);
    expect(sharePool()).toMatchObject({ providerId, accounts: [
      { windows: [{ models: [gemini], usedPercent: 10 }, { models: [opus], usedPercent: 100 }] },
      { windows: [{ models: [gemini], usedPercent: 100 }, { models: [opus], usedPercent: 10 }] },
    ] });
    expect(overview.latest()?.input.sources).toMatchObject([{ id: 'share:share-one', windows: [{ usedPercent: 10 }, { usedPercent: 100 }] }]);
    expect(mocks.sharedRead).toHaveBeenCalledTimes(1);
    expect(sharePool()?.accounts[0]?.coolingScopes).toEqual({ '': now + 500 });
    await vi.advanceTimersByTimeAsync(500);
    expect(sharePool()?.accounts[0]?.coolingScopes).toEqual({});
    expect(mocks.sharedRead).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(snapshot()?.pools).toHaveLength(2);
    expect(sharePool()?.accounts[1]?.windows).toMatchObject([{ models: [gemini], usedPercent: 100 }]);
    expect(mocks.sharedRead).toHaveBeenCalledTimes(1);
    mocks.sharedRead.mockRejectedValueOnce(new Error('access denied'));
    mocks.sharedAccessEpoch++;
    mocks.sharedChanged?.();
    expect(snapshot()?.pools).toEqual([ownPool]);
    expect(snapshot()?.subscriptions.some(source => source.id === 'share:share-one')).toBe(false);
  } finally { release(); }
});
