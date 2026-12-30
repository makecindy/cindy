import { installNativeQuotas } from '../host-window-adapters/providerQuota.desktop.js';
import { isSessionActivityRunning } from '@cindy/maker-shared/session-activity';
import { PLUGIN_USAGE_READ_INTERVAL_MS, type GhostHarnessUsage } from '@cindy/plugin-protocol';
import type {
  MobileCodexRateLimitsResult,
  MobileUsageWidgetSnapshotResult,
  MobileUsageWidgetProviderBalance,
} from '@cindy/maker-shared/device-link-contract';

import type { ModelAccessCreditUsage } from '../../shared/modelAccess.js';
import type { DeviceLinkDeviceView } from '../../shared/deviceLinkIpc.js';
import type {
  MenubarGate,
  MenubarSettings,
  MenubarSettingsPatch,
  MenubarUsageScope,
  MenubarView,
} from '../../shared/menubarQuota.js';
import { CURRENT_CINDY_REGION } from '../../shared/brandRegion.js';
import { providerWeeklyQuotaSource } from '../../shared/providerQuotaSource.js';
import { isProviderShareAgentDeviceId, providerShareIdOfAgentDeviceId } from '../../shared/providerShare.js';
import { isSubscriptionProvider } from '../../shared/subscriptionAccounts.js';
import { getAgentIslandService } from '../agent-island/service.js';
import { getAppCapabilities, requireAppCapability } from '../appCapabilities.js';
import { getActiveAppSession, isAppSessionBoundaryPending, onAppSessionInvalidated, onAppSessionStable } from '../appSessionState.js';
import * as authManager from '../authManager.js';
import { projectModelAccessBalance, projectModelAccessCreditUsage } from '../billing/projection.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { onDeviceLinkConnectivitySignal, remoteBackgroundInvoke } from '../device-link/index.js';
import { handleListDevices, defaultDeps as deviceDirectoryDeps } from '../device-link/ipc.js';
import { getReceivedShares, onProviderShareReceivedChanged, providerShareAccessEpoch } from '../device-link/providerShareGuest.js';
import { providerShareReceivedNotes } from '../device-link/providerShareMemberNotes.js';
import { readReceivedProviderShareQuota } from '../device-link/providerShareRuntime.js';
import { deviceName } from '../device-link/deviceName.js';
import { getResolvedMainLocale, mainStringKeysUnder, rawMainString } from '../i18n.desktop.js';
import { getSessionRowSnapshot } from '../localDb/ipc/sessions.js';
import { createLogger } from '../logger.js';
import { markMainLoopOperation } from '../diagnostics/eventLoopLagMonitorCore.js';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService.js';
import { onActiveCatalogChanged } from '../maker-host/active-catalog.js';
import { onProviderDisableChange } from '../maker-host/model-disable-store.js';
import { onProviderPresentationChanged } from '../maker-host/provider-presentation-store.js';
import { onLocalPluginAccountQuotaModelsChanged, onPluginEngineAccountsChanged, readLocalPluginAccountQuotaModels, readPluginEnginePoolView } from '../plugin-engine-accounts/runtime.js';
import { readPluginHarnessUsage } from '../cindy-brain/pluginHarnesses.js';
import { listPluginEngineViews, onPluginEnginesChanged } from '../maker-ipc/pluginEnginesIpc.js';
import { isRemoteProviderInvocationAllowed, remoteProviderAccessEpoch } from '../maker-host/remote-provider-access-store.js';
import { supportsMeteredBalance, readProviderAccountUsage } from '../maker-host/provider-account-usage.js';
import { providerPlanUsageReaders } from './planReaders.js';
import { getSessionProvider, hasSessionProvider } from '../maker-host/session-provider-store.js';
import {
  readClaudeSubscriptionUsageSnapshotForDeviceLink,
  readCodexRateLimitsForHost,
  readXaiSubscriptionUsageSnapshotForDeviceLink,
  triggerClaudeSubscriptionUsageRefresh,
  triggerCodexAccountUsageRefresh,
  triggerXaiSubscriptionUsageRefresh,
} from '../maker-ipc/usage.js';
import { serverApiFetch } from '../serverApiClient.desktop.js';
import { isCreditUsageRateLimited, isCreditUsageTransportGated } from '../model-access/creditUsageRateLimit.js';
import { observeClaudeAccountUsage, readClaudeAccountUsageRevision, readClaudeAccountUsageSnapshot, triggerClaudeAccountUsageRefresh } from '../usage/claudeAccountUsage.js';
import { currentLedgerCurrency } from '../usage/ledgerCurrency.js';
import {
  observePluginEngineCapacityQuota,
  onSubscriptionCapacityChanged,
  readMenubarCapacityEstimates,
} from '../usage/subscriptionCapacityQuota.js';
import { readUsageHistory, type UsageHistoryPayload } from '../usage/usageHistory.js';
import { isReadableProviderQuotaSource } from '../subscription-accounts/quotaEligibility.js';
import { codexAccountState } from '../maker-host/codex-account-auth.desktop.js';
import { onSubscriptionAccountsChanged, readSubscriptionPool, readSubscriptionPoolInBackground, refreshSubscriptionPool } from '../subscription-accounts/runtime.js';
import { readPool } from '../subscription-accounts/store.js';
import { observeUsageChanges, readCodexQuotaSnapshot } from '../usageBroadcaster.js';
import { CreditSampleStore, estimateDailyBurn, largestCreditSample } from '../menubar/creditSamples.js';
import {
  collectMenubarInputs,
  emptyMenubarInputs,
  MENUBAR_USAGE_DAYS,
  type MenubarBalanceReading,
  type MenubarCollected,
} from '../menubar/collect.js';
import { MENUBAR_HARNESS_LOGOS } from '../menubar/logos.js';
import { OwnedInFlight } from '../menubar/ownedInFlight.js';
import { invalidateMenubarRemoteCatalog, needsMenubarRemoteCatalogRecovery, onMenubarRouteConfigChanged, readMenubarRouteConfig } from '../menubar/routeConfig.js';
import { isComputerPeer, isRemoteQuotaDevice, readRemoteSubscriptions, retainRemoteSubscriptions, type RemoteSeen } from '../menubar/remoteSubscriptions.js';
import { readMenubarSettings, writeMenubarSettings } from '../menubar/settingsStore.js';
import { SharedQuotaReader } from '../menubar/sharedSubscriptions.js';
import {
  buildMenubarView,
  type MenubarBuildInput,
  type MenubarResetCredits,
  type MenubarSourceInput,
  type MenubarSubscriptionInput,
  type QuotaRoutingPoolSummary,
  type QuotaRoutingSnapshot,
} from '../menubar/snapshot.js';
import { buildMenubarUiStrings, createMenubarTranslate } from '../menubar/strings.js';
import { nextResetDeadlineMs, quotaResetReads, type QuotaResetReads } from './resetDeadline.js';
import { projectProviderAccountUsage } from './providerAccountUsage.js';
import { buildUsageWidgetSnapshot } from './widgetSnapshot.js';

const log = createLogger('quota-overview');

const REBUILD_DEBOUNCE_MS = 400;
const PERIODIC_REBUILD_MS = 5 * 60_000;
const INTERACTIVE_REFRESH_MS = 60_000;
const RESET_DEADLINE_GRACE_MS = 1_500;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const STALE_FOLLOW_UP_MS = 3_000;
const STALE_FOLLOW_UP_MAX = 5;
const BALANCE_FRESH_WHILE_OPEN_MS = 60_000;
const BALANCE_FRESH_WHILE_CLOSED_MS = 10 * 60_000;
const BALANCE_BACKOFF_BASE_MS = 30_000;
const BALANCE_BACKOFF_MAX_MS = BALANCE_FRESH_WHILE_CLOSED_MS;
const BALANCE_BACKOFF_JITTER_RATIO = 0.2;
const BALANCE_TIMEOUT_MS = 20_000;
const USAGE_FRESH_WHILE_OPEN_MS = 30_000;
const USAGE_FRESH_WHILE_CLOSED_MS = 5 * 60_000;
const REMOTE_FRESH_WHILE_OPEN_MS = 60_000;
const REMOTE_FRESH_WHILE_CLOSED_MS = 10 * 60_000;
const REMOTE_RETRY_BASE_MS = 60_000;
const REMOTE_RETRY_JITTER_RATIO = 0.2;
const DEVICE_DIRECTORY_MAX_AGE_MS = 2 * REMOTE_FRESH_WHILE_CLOSED_MS;
const RESETS_FRESH_WHILE_OPEN_MS = 3 * 60_000;
const RESETS_FRESH_WHILE_CLOSED_MS = 30 * 60_000;
const FRESH_BUILD_MS = PERIODIC_REBUILD_MS + 30_000;
const WIDGET_LEASE_MS = 30 * 60_000;
const WIDGET_WAIT_MS = 10_000;

export interface QuotaOverviewBuild {
  view: MenubarView;
  input: MenubarBuildInput;
  usage: MenubarCollected['usage'];
  localSubscriptions: MenubarCollected['localSubscriptions'];
  routing?: QuotaRoutingSnapshot;
  staleProviderIds?: MenubarCollected['staleProviderIds'];
  stale: boolean;
  builtAtMs: number;
  ownerId: string | null;
  devices?: readonly DeviceLinkDeviceView[] | null;
}

type BuildListener = (build: QuotaOverviewBuild) => void;

interface UsageCacheEntry {
  currency?: 'CNY' | 'USD';
  ownerId: string | null;
  payload: UsageHistoryPayload;
  readAtMs: number;
}

interface BalanceCache {
  accountKey: string;
  reading: MenubarBalanceReading | null;
  fetchedAtMs: number;
}

interface BalanceBackoff {
  accountKey: string;
  failures: number;
  retryAtMs: number;
}

interface TimedCache<T> {
  ownerId: string | null;
  value: T;
  readAtMs: number;
}

export class QuotaOverviewService {
  private readonly creditSamples = new CreditSampleStore();
  private currentSettings: MenubarSettings = readMenubarSettings();
  private started = false;
  private holders = 0;
  private leaseUntilMs = 0;
  private leaseTimer: ReturnType<typeof setTimeout> | null = null;
  private interactive = false;
  private lastBuild: QuotaOverviewBuild | null = null;
  private buildGeneration = -1;
  private readonly listeners = new Set<BuildListener>();
  private balance: BalanceCache | null = null;
  private balanceBackoff: BalanceBackoff | null = null;
  private readonly balanceInFlight = new OwnedInFlight<MenubarBalanceReading | null>();
  private readonly usageCache = new Map<MenubarUsageScope, UsageCacheEntry>();
  private usageOwnerId: string | null = null;
  private usageChain: Promise<unknown> = Promise.resolve();
  private remote: (TimedCache<{ sources: MenubarSubscriptionInput[]; pools: QuotaRoutingPoolSummary[] }>
    & { unreachable: Set<string>; incomplete: boolean; failures: number; retryAfterMs: number }) | null = null;
  private remoteSeen: TimedCache<Map<string, RemoteSeen>> | null = null;
  private deviceDirectory: (TimedCache<readonly DeviceLinkDeviceView[]> & { expiresAtMs: number }) | null = null;
  private readonly remoteInFlight = new OwnedInFlight<{ sources: MenubarSubscriptionInput[]; pools: QuotaRoutingPoolSummary[]; unreachable: Set<string>; incomplete: boolean }>();
  private readonly resets = new Map<string, TimedCache<MenubarResetCredits | null>>();
  private readonly pluginUsage = new Map<string, TimedCache<GhostHarnessUsage | null>>();
  private readonly pluginUsageInFlight = new Map<string, OwnedInFlight<GhostHarnessUsage | null>>();
  private sharedReader: SharedQuotaReader | null = null;
  private shared: { scope: string; sources: MenubarSubscriptionInput[]; routingPools: QuotaRoutingPoolSummary[] } | null = null;

  private rebuildTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly readyPeers = new Set<string | null>();
  private recentRecovery: { until: number; peers: Set<string | null> } | null = null;
  private remoteRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private periodicTimer: ReturnType<typeof setInterval> | null = null;
  private interactiveTimer: ReturnType<typeof setInterval> | null = null;
  private resetTimer: { handle: ReturnType<typeof setTimeout>; resetsAtMs: number; generation: number } | null = null;
  private resetReadsNext: QuotaResetReads | null = null;
  private building = false;
  private rebuildQueued = false;
  private collectionSeq = 0;
  private collectionEpoch = 0;
  private forceNext = false;
  private attendedNext = false;
  private remoteMaxAgeOverrideMs: number | null = null;
  private staleFollowUps = 0;
  private accountsRevision = 0;
  private disposers: (() => void)[] = [];

  get settings(): MenubarSettings {
    return this.currentSettings;
  }

  updateSettings(patch: MenubarSettingsPatch): MenubarSettings {
    this.currentSettings = writeMenubarSettings(patch);
    this.scheduleRebuild(0);
    return this.currentSettings;
  }

  cachedBalance(): MenubarBalanceReading | null {
    return this.balance && !isAppSessionBoundaryPending() && this.balance.accountKey === this.balanceAccountKey()
      ? this.balance.reading : null;
  }

  cachedSharedQuota(shareId: string) {
    return sharedQuotaScope() ? this.sharedReader?.cachedQuota(shareId) ?? null : null;
  }

  latest(): QuotaOverviewBuild | null {
    return this.currentBuild();
  }

  private currentBuild(): QuotaOverviewBuild | null {
    const build = this.lastBuild;
    const session = getActiveAppSession();
    if (!build || isAppSessionBoundaryPending() || build.ownerId !== session.dataOwnerId || this.buildGeneration !== session.generation) return null;
    return build;
  }

  subscribe(listener: BuildListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  acquire(): () => void {
    this.holders += 1;
    this.updateRunning();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.holders -= 1;
      this.updateRunning();
    };
  }

  lease(ms: number): void {
    const until = Date.now() + ms;
    if (until > this.leaseUntilMs) {
      this.leaseUntilMs = until;
      if (this.leaseTimer) clearTimeout(this.leaseTimer);
      this.leaseTimer = setTimeout(() => {
        this.leaseTimer = null;
        this.updateRunning();
      }, ms);
    }
    this.updateRunning();
  }

  setInteractive(open: boolean, refresh = true): void {
    this.interactive = open;
    this.syncInteractiveTimer();
    this.sharedReader?.repace();
    if (open && refresh) this.refresh(false);
    else if (open) this.scheduleRebuild(0);
  }

  private syncInteractiveTimer(): void {
    if (this.started && this.interactive) {
      if (!this.interactiveTimer) {
        this.interactiveTimer = setInterval(() => {
          markMainLoopOperation('timer:quota-refresh');
          this.refresh(false);
        }, INTERACTIVE_REFRESH_MS);
      }
    } else if (this.interactiveTimer) {
      clearInterval(this.interactiveTimer);
      this.interactiveTimer = null;
    }
  }

  rebuildSoon(): void {
    this.scheduleRebuild(0);
  }

  private isPeerRemoteStale(maxAgeMs: number): boolean {
    if (maxAgeMs <= 0 || !getAppCapabilities().canUseDeviceLink) return false;
    const ownerId = getActiveAppSession().dataOwnerId;
    const cached = this.remote?.ownerId === ownerId ? this.remote : null;
    return !cached || Date.now() - cached.readAtMs >= maxAgeMs;
  }

  isRemoteStale(maxAgeMs: number): boolean {
    if (maxAgeMs <= 0) return false;
    return this.isPeerRemoteStale(maxAgeMs) || this.sharedReader?.isStale(maxAgeMs) === true;
  }

  async fresh(timeoutMs: number, options?: { maxRemoteAgeMs?: number; maxBuildAgeMs?: number }): Promise<QuotaOverviewBuild | null> {
    const deadline = Date.now() + timeoutMs;
    if (options?.maxRemoteAgeMs !== undefined && options.maxRemoteAgeMs > 0 && this.sharedReader?.isStale(options.maxRemoteAgeMs)) {
      this.sharedReader.refresh();
    }
    const build = await this.freshCollection(timeoutMs, options);
    const shared = this.sharedReader?.settled();
    const remaining = deadline - Date.now();
    if (!build || !shared || remaining <= 0) return build;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([shared, new Promise<void>((resolve) => { timer = setTimeout(resolve, remaining); })]);
    clearTimeout(timer);
    return this.currentBuild();
  }

  private async freshCollection(timeoutMs: number, options?: { maxRemoteAgeMs?: number; maxBuildAgeMs?: number }): Promise<QuotaOverviewBuild | null> {
    const build = this.currentBuild();
    const maxRemoteAgeMs = options?.maxRemoteAgeMs !== undefined && options.maxRemoteAgeMs > 0
      ? options.maxRemoteAgeMs
      : undefined;
    const maxBuildAgeMs = options?.maxBuildAgeMs !== undefined && options.maxBuildAgeMs >= 0
      ? Math.min(options.maxBuildAgeMs, FRESH_BUILD_MS)
      : FRESH_BUILD_MS;
    const peerRemoteStale = maxRemoteAgeMs !== undefined && this.isPeerRemoteStale(maxRemoteAgeMs);
    const buildFresh = !!build && !build.stale && Date.now() - build.builtAtMs < maxBuildAgeMs;
    if (buildFresh && !peerRemoteStale) return build;
    if (!this.started) return null;
    this.attendedNext = true;
    if (peerRemoteStale && maxRemoteAgeMs !== undefined) {
      this.remoteMaxAgeOverrideMs = Math.min(this.remoteMaxAgeOverrideMs ?? Number.POSITIVE_INFINITY, maxRemoteAgeMs);
    }
    const startSeq = this.collectionSeq;
    return await new Promise((resolve) => {
      const done = (value: QuotaOverviewBuild | null) => {
        clearTimeout(timer);
        off();
        resolve(value);
      };
      const timer = setTimeout(() => done(this.currentBuild()), timeoutMs);
      const off = this.subscribe((next) => {
        if (next.stale || next.ownerId !== getActiveAppSession().dataOwnerId) return;
        if (!buildFresh && this.collectionSeq === startSeq) return;
        if (peerRemoteStale && maxRemoteAgeMs !== undefined && this.isPeerRemoteStale(maxRemoteAgeMs)) return;
        done(next);
      });
      this.scheduleRebuild(0);
    });
  }

  rebuildLocalQuotaView(): void {
    this.accountsRevision += 1;
    this.lastBuild = null;
    this.scheduleRebuild(0);
  }

  refresh(force: boolean): void {
    if (!this.started) return;
    this.sharedReader?.refresh();
    if (!hasDataOwner()) {
      this.scheduleRebuild(0, force);
      return;
    }
    this.refreshLegacySubscriptions(force);
    this.scheduleRebuild(0, force);
  }

  private isBackgroundRead(): boolean {
    return !this.interactive && !this.attendedNext;
  }

  private refreshLegacySubscriptions(force: boolean, providersToRefresh?: ReadonlySet<string>): void {
    if (providersToRefresh?.size === 0) return;
    void listQuotaProviders(!force && this.isBackgroundRead(), providersToRefresh)
      .then((providers) => {
        for (const provider of providers) {
          if (!provider.connected || provider.suspended || provider.removed) continue;
          if (providersToRefresh && !providersToRefresh.has(provider.id)) continue;
          if (provider.subscriptionPoolAlias || provider.subscriptionPool || provider.subscriptionAccountPool
            || (isSubscriptionProvider(provider.id) && readPool(provider.id))) continue;
          const kind = providerWeeklyQuotaSource(provider);
          const source = force ? 'manual' : 'poll';
          if (kind === 'codex') triggerCodexAccountUsageRefresh(provider.id, { source });
          else if (kind === 'claude') triggerClaudeSubscriptionUsageRefresh(provider.id, { source });
          else if (kind === 'xai') triggerXaiSubscriptionUsageRefresh(provider.id, { source });
        }
      })
      .catch((error) => log.warn('quota refresh could not list providers', { error: errorMessage(error) }));
  }

  private updateRunning(): void {
    const wanted = this.holders > 0 || this.leaseUntilMs > Date.now();
    if (wanted) this.start();
    else this.halt();
  }

  private start(): void {
    if (this.started) return;
    this.started = true;
    this.currentSettings = readMenubarSettings();
    this.usageOwnerId = getActiveAppSession().dataOwnerId;
    const accountsChanged = () => this.rebuildLocalQuotaView();
    this.disposers.push(
      observeUsageChanges(() => this.scheduleRebuild()),
      onProviderPresentationChanged(accountsChanged),
      onActiveCatalogChanged(accountsChanged),
      onMenubarRouteConfigChanged(() => this.scheduleRebuild()),
      onAppSessionStable(() => {
        const ownerRestored = getActiveAppSession().dataOwnerId === this.usageOwnerId;
        if (ownerRestored) this.sharedReader?.refresh();
        if (ownerRestored || this.readyPeers.size) this.scheduleRebuild(0);
      }),
      onDeviceLinkConnectivitySignal(signal => {
        if (signal.kind === 'network-changed') return;
        const peer = signal.kind === 'peer-online' ? signal.deviceId : null;
        if (this.recentRecovery && Date.now() < this.recentRecovery.until && this.recentRecovery.peers.has(peer)) return;
        if (!this.building && !isAppSessionBoundaryPending() && !this.remoteRecovery(peer)) return;
        this.readyPeers.add(peer);
        this.scheduleRebuild();
      }),
      onProviderDisableChange(accountsChanged),
      onSubscriptionAccountsChanged(accountsChanged),
      onPluginEngineAccountsChanged(accountsChanged),
      onLocalPluginAccountQuotaModelsChanged(accountsChanged),
      onPluginEnginesChanged(() => {
        this.pluginUsage.clear();
        this.pluginUsageInFlight.clear();
        accountsChanged();
      }),
      observeClaudeAccountUsage(() => {
        if (!this.balanceAccountKey()?.startsWith('quota:')) return;
        this.balance = null;
        this.balanceBackoff = null;
        this.scheduleRebuild(0);
      }),
      onSubscriptionCapacityChanged(() => {
        this.scheduleRebuild();
      }),
      providerShareReceivedNotes.onChanged(() => this.republishCached(Date.now())),
      authManager.onAuthStateChange((state) => {
        if (!state.isAuthenticated) {
          this.balance = null;
          this.balanceBackoff = null;
        }
        const ownerId = getActiveAppSession().dataOwnerId;
        if (ownerId !== this.usageOwnerId) {
          this.usageOwnerId = ownerId;
          this.balanceBackoff = null;
          this.usageCache.clear();
          this.readyPeers.clear();
          this.recentRecovery = null;
          this.remote = null;
          this.remoteSeen = null;
          this.deviceDirectory = null;
          this.resetReadsNext = null;
          this.resets.clear();
          this.pluginUsage.clear();
        }
        this.scheduleRebuild();
      }),
    );
    const island = getAgentIslandService();
    if (island) {
      this.disposers.push(
        island.subscribeSessionActivity(({ previous, current }) => {
          const wasRunning = previous ? isSessionActivityRunning(previous) : false;
          const isRunning = current ? isSessionActivityRunning(current) : false;
          if (wasRunning !== isRunning) this.scheduleRebuild();
        }),
      );
    }
    this.periodicTimer = setInterval(() => {
      markMainLoopOperation('timer:quota-rebuild');
      this.scheduleRebuild();
    }, PERIODIC_REBUILD_MS);
    this.syncInteractiveTimer();
    this.sharedReader ??= new SharedQuotaReader({
      scope: sharedQuotaScope,
      shares: getReceivedShares,
      accessEpoch: providerShareAccessEpoch,
      read: readReceivedProviderShareQuota,
      subscribe: (changed) => {
        const offShares = onProviderShareReceivedChanged(changed);
        const offAuth = authManager.onAuthStateChange(changed);
        const offSession = onAppSessionInvalidated(changed);
        return () => { offShares(); offAuth(); offSession(); };
      },
      publish: (sources, routingPools) => this.updateShared(sources, routingPools),
      pollMs: () => (this.interactive ? REMOTE_FRESH_WHILE_OPEN_MS : REMOTE_FRESH_WHILE_CLOSED_MS),
    });
    this.sharedReader.setOpen(true);
    this.scheduleRebuild(0);
  }

  private halt(): void {
    if (!this.started) return;
    this.started = false;
    this.collectionEpoch += 1;
    for (const dispose of this.disposers.splice(0)) {
      try {
        dispose();
      } catch {
      }
    }
    if (this.periodicTimer) clearInterval(this.periodicTimer);
    this.periodicTimer = null;
    if (this.interactiveTimer) clearInterval(this.interactiveTimer);
    this.interactiveTimer = null;
    if (this.resetTimer) clearTimeout(this.resetTimer.handle);
    this.resetTimer = null;
    this.resetReadsNext = null;
    if (this.rebuildTimer) clearTimeout(this.rebuildTimer);
    this.rebuildTimer = null;
    if (this.remoteRetryTimer) clearTimeout(this.remoteRetryTimer);
    this.remoteRetryTimer = null;
    this.interactive = false;
    this.attendedNext = false;
    this.sharedReader?.setOpen(false);
    this.shared = null;
    this.lastBuild = null;
    this.remoteMaxAgeOverrideMs = null;
    this.readyPeers.clear();
    this.recentRecovery = null;
    this.usageCache.clear();
    this.remote = null;
    this.deviceDirectory = null;
    this.resets.clear();
    this.pluginUsage.clear();
    this.pluginUsageInFlight.clear();
  }

  private updateShared(sources: MenubarSubscriptionInput[], routingPools: QuotaRoutingPoolSummary[]): void {
    const scope = sharedQuotaScope();
    this.shared = scope ? { scope, sources, routingPools } : null;
    this.republishCached(Date.now());
  }

  private republishCached(nowMs: number): void {
    if (!this.started) return;
    const build = this.currentBuild();
    if (!build || build.input.gate) return;
    this.publish({
      ...(build.staleProviderIds ? { staleProviderIds: build.staleProviderIds } : {}),
      localSubscriptions: build.localSubscriptions,
      sources: build.input.sources.filter((source) => !isSharedSource(source)),
      ...(build.input.routes?.length ? { routes: [...build.input.routes] } : {}),
      tasks: build.input.tasks,
      usage: build.usage,
      updatedAtMs: build.input.updatedAtMs,
      ...(build.routing ? {
        routing: {
          subscriptions: build.routing.subscriptions.filter((source) => !isSharedSource(source)),
          pools: build.routing.pools.filter(pool => !isProviderShareAgentDeviceId(pool.deviceId)),
        },
      } : {}),
    }, nowMs, build.stale);
  }

  private sharedSources(t: MenubarBuildInput['t']): MenubarSubscriptionInput[] {
    const shared = this.shared;
    if (!shared?.sources.length || shared.scope !== sharedQuotaScope()) return [];
    const notes = providerShareReceivedNotes.read();
    return shared.sources.map((source) => ({
      ...source,
      plan: source.sharedAccounts
        ? t('routing.accounts', { count: source.sharedAccounts.length, n: source.sharedAccounts.length })
        : t(source.shared?.highestWeekly ? 'shared.highestWeekly' : 'shared.label'),
      shared: {
        ...source.shared,
        label: notes[providerShareIdOfAgentDeviceId(source.id) ?? ''] || source.shared?.label || source.brand,
        note: t(!source.sharedAccounts && source.shared?.highestWeekly ? 'shared.highestWeeklyNote' : 'shared.note'),
      },
    }));
  }

  private scheduleRebuild(delayMs = REBUILD_DEBOUNCE_MS, force = false): void {
    if (!this.started) return;
    if (force) this.forceNext = true;
    if (this.building) {
      this.rebuildQueued = true;
      return;
    }
    if (this.rebuildTimer) {
      if (delayMs > 0) return;
      clearTimeout(this.rebuildTimer);
    }
    this.rebuildTimer = setTimeout(() => {
      this.rebuildTimer = null;
      void this.rebuild();
    }, delayMs);
  }

  private async rebuild(): Promise<void> {
    if (!this.started || this.building) return;
    this.building = true;
    const force = this.forceNext;
    this.forceNext = false;
    const background = this.isBackgroundRead();
    this.attendedNext = false;
    const resetReads = this.resetReadsNext;
    this.resetReadsNext = null;
    const remoteMaxAgeOverrideMs = this.remoteMaxAgeOverrideMs;
    this.remoteMaxAgeOverrideMs = null;
    let stale = false;
    try {
      const nowMs = Date.now();
      if (isAppSessionBoundaryPending()) {
      } else if (!hasDataOwner()) {
        this.readyPeers.clear();
        this.publish(emptyMenubarInputs(nowMs, deviceName()), nowMs, false, 'sign-in');
      } else {
        const recover = this.consumeRemoteRecovery(nowMs);
        await this.collectAndPublish(nowMs, force, () => {
          stale = true;
        }, recover ? 0 : remoteMaxAgeOverrideMs, resetReads, background);
      }
    } catch (error) {
      log.warn('quota overview rebuild failed', { error: errorMessage(error) });
    } finally {
      this.building = false;
    }
    if (stale && this.staleFollowUps < STALE_FOLLOW_UP_MAX) {
      this.staleFollowUps += 1;
      this.scheduleRebuild(STALE_FOLLOW_UP_MS);
    } else if (!stale) {
      this.staleFollowUps = 0;
    }
    if (this.rebuildQueued) {
      this.rebuildQueued = false;
      this.scheduleRebuild(this.remoteMaxAgeOverrideMs !== null ? 0 : REBUILD_DEBOUNCE_MS);
    }
  }

  private usageCurrency() {
    const currency = this.currentSettings.currency;
    return currency === 'auto' ? undefined : currency;
  }

  private async collectAndPublish(
    nowMs: number,
    force: boolean,
    markStale: () => void,
    remoteMaxAgeOverrideMs: number | null = null,
    resetReads: QuotaResetReads | null = null,
    background = false,
  ): Promise<void> {
    const generation = getActiveAppSession().generation;
    const accountsRevision = this.accountsRevision;
    const currency = this.usageCurrency();
    const quotaRevision = readClaudeAccountUsageRevision();
    let stale = false;
    let remotePromise: Promise<{ sources: MenubarSubscriptionInput[]; pools: QuotaRoutingPoolSummary[] }> | null = null;
    const readRemoteOnce = () => {
      remotePromise ??= this.readRemote(force, nowMs, remoteMaxAgeOverrideMs, resetReads?.remote);
      return remotePromise;
    };
    const forceProvider = (providerId: string) => force || resetReads?.providers.has(providerId) === true;
    const collected = await collectMenubarInputs({
      nowMs,
      now: Date.now,
      listProviders: () => listQuotaProviders(background && !force, resetReads?.providers),
      listPluginEngines: () => listPluginEngineViews(),
      readPluginEnginePool: (providerId) => readPluginEnginePoolView(
        providerId, undefined, forceProvider(providerId) || (background ? 'background' : false),
      ),
      readLocalPluginAccountQuotaModels,
      readSubscriptionCapacity: readMenubarCapacityEstimates,
      readPluginEngineUsage: (key, providerId) => this.readPluginUsage(key, forceProvider(providerId), nowMs),
      readSubscriptionPool: (providerId) => {
        if (force) return refreshSubscriptionPool(providerId, true);
        const resetDue = resetReads?.providers.has(providerId) === true;
        if (background) return readSubscriptionPoolInBackground(providerId, resetDue);
        return resetDue ? refreshSubscriptionPool(providerId, 'reset') : readSubscriptionPool(providerId);
      },
      ...providerPlanUsageReaders(forceProvider),
      readCodex: (providerId) => readCodexQuotaSnapshot(providerId),
      readClaude: (providerId) => readClaudeSubscriptionUsageSnapshotForDeviceLink(providerId, { background }),
      readXai: (providerId) => readXaiSubscriptionUsageSnapshotForDeviceLink(providerId),
      readCodexResets: (providerId) => this.readCodexResets(providerId, force, nowMs),
      readRemoteSubscriptions: () => readRemoteOnce().then((result) => result.sources),
      readRemoteRoutingPools: () => readRemoteOnce().then((result) => result.pools),
      readRoutes: () => readMenubarRouteConfig({ remoteMaxAgeMs: this.remoteMaxAgeMs(remoteMaxAgeOverrideMs, force) }),
      readBalance: () => this.readBalance(force, nowMs, resetReads?.periodQuota),
      readUsage: async (scope: MenubarUsageScope) => {
        const payload = await this.readUsage(scope, force, nowMs, currency);
        if (payload.stale) {
          stale = true;
          markStale();
        }
        return payload;
      },
      activities: () => getAgentIslandService()?.getSessionActivitySnapshots() ?? [],
      sessionRow: async (sessionId) => {
        const row = await getSessionRowSnapshot(sessionId);
        return row
          ? {
              title: row.title,
              model: row.model ?? null,
              agentKind: row.agentKind ?? null,
              source: row.source ?? null,
              providerId: hasSessionProvider(sessionId) ? getSessionProvider(sessionId) : (row.providerId ?? null),
            }
          : null;
      },
      selfDeviceName: deviceName(),
      onError: (scope, error) => log.warn('quota source failed', { scope, error: errorMessage(error) }),
    });
    const after = getActiveAppSession();
    if (!this.started || isAppSessionBoundaryPending() || after.generation !== generation) return;
    if (currency !== this.usageCurrency() || readClaudeAccountUsageRevision() !== quotaRevision || this.accountsRevision !== accountsRevision) {
      this.scheduleRebuild(0);
      return;
    }
    this.collectionSeq += 1;
    this.scheduleResetRefresh(collected.sources, nowMs);
    this.publish(collected, nowMs, stale);
  }

  private publish(collected: MenubarCollected, nowMs: number, stale: boolean, gate?: MenubarGate): void {
    const locale = getResolvedMainLocale();
    const raw = (key: string) => rawMainString(key, locale);
    const t = createMenubarTranslate(locale, raw);
    const shared = gate ? [] : this.sharedSources(t);
    const sharedRoutingPools = !gate && this.shared?.scope === sharedQuotaScope() ? this.shared.routingPools : [];
    const input: MenubarBuildInput = {
      nowMs,
      locale,
      moneySymbol: (collected.usage.scopes[this.currentSettings.scope].currency ?? this.usageCurrency() ?? currentLedgerCurrency()) === 'CNY' ? '¥' : '$',
      settings: this.currentSettings,
      sources: gate ? collected.sources : [...collected.sources, ...shared],
      ...(!gate && collected.routes?.length ? { routes: collected.routes } : {}),
      tasks: collected.tasks,
      usage: collected.usage,
      updatedAtMs: collected.updatedAtMs,
      harnessLogos: MENUBAR_HARNESS_LOGOS,
      uiStrings: buildMenubarUiStrings(mainStringKeysUnder('menubar.ui'), raw, locale),
      t,
      ...(gate ? { gate } : {}),
    };
    const routing: QuotaRoutingSnapshot | undefined = !gate && collected.routing
      ? {
          subscriptions: [...collected.routing.subscriptions, ...shared],
          pools: [...collected.routing.pools, ...sharedRoutingPools],
        }
      : undefined;
    const build: QuotaOverviewBuild = {
      view: buildMenubarView(input),
      localSubscriptions: collected.localSubscriptions,
      ...(collected.staleProviderIds ? { staleProviderIds: collected.staleProviderIds } : {}),
      input,
      usage: collected.usage,
      ...(routing ? { routing } : {}),
      stale,
      builtAtMs: Date.now(),
      ownerId: getActiveAppSession().dataOwnerId,
      devices: !gate && this.deviceDirectory?.ownerId === getActiveAppSession().dataOwnerId
        && Date.now() < this.deviceDirectory.expiresAtMs ? this.deviceDirectory.value : null,
    };
    this.lastBuild = build;
    this.buildGeneration = getActiveAppSession().generation;
    for (const listener of [...this.listeners]) {
      try {
        listener(build);
      } catch (error) {
        log.warn('quota overview listener failed', { error: errorMessage(error) });
      }
    }
  }

  private scheduleResetRefresh(sources: readonly MenubarSourceInput[], readStartedAtMs: number): void {
    const now = Date.now();
    const { generation } = getActiveAppSession();
    if (this.resetTimer?.generation === generation && this.resetTimer.resetsAtMs <= now) return;
    if (this.resetTimer) clearTimeout(this.resetTimer.handle);
    this.resetTimer = null;
    if (!this.started) return;
    const nextReset = nextResetDeadlineMs(sources, readStartedAtMs);
    if (nextReset === null) return;
    const deadline = nextReset + RESET_DEADLINE_GRACE_MS;
    const delayMs = Math.min(Math.max(1_000, deadline - now), MAX_TIMER_DELAY_MS);
    const handle = setTimeout(() => {
      this.resetTimer = null;
      if (!this.started || isAppSessionBoundaryPending() || getActiveAppSession().generation !== generation) return;
      const firedAtMs = Date.now();
      if (firedAtMs < deadline) {
        this.scheduleResetRefresh(sources, readStartedAtMs);
        return;
      }
      const reads = quotaResetReads(sources, nextReset, firedAtMs);
      if (reads.providers.size === 0 && !reads.remote && !reads.periodQuota) {
        this.scheduleResetRefresh(sources, firedAtMs);
        this.republishCached(firedAtMs);
        return;
      }
      this.resetReadsNext = reads;
      this.refreshLegacySubscriptions(false, this.resetReadsNext.providers);
      this.scheduleRebuild(0);
    }, delayMs);
    this.resetTimer = { handle, resetsAtMs: nextReset, generation };
  }

  private async readUsage(scope: MenubarUsageScope, force: boolean, nowMs: number, currency?: 'CNY' | 'USD'): Promise<UsageHistoryPayload> {
    const ownerId = getActiveAppSession().dataOwnerId;
    const entry = this.usageCache.get(scope);
    const cached = entry?.ownerId === ownerId && entry.currency === currency ? entry : null;
    const maxAge = this.interactive ? USAGE_FRESH_WHILE_OPEN_MS : USAGE_FRESH_WHILE_CLOSED_MS;
    if (cached && !force && !cached.payload.stale && nowMs - cached.readAtMs < maxAge) return cached.payload;
    const read = this.usageChain.then(() =>
      readUsageHistory({
        currency,
        days: MENUBAR_USAGE_DAYS,
        modelDays: MENUBAR_USAGE_DAYS,
        device: scope,
        includeTasks: scope === 'local',
        ...(force ? { forceRefresh: true } : {}),
      }),
    );
    this.usageChain = read.catch(() => undefined);
    const payload = await read;
    if (getActiveAppSession().dataOwnerId === ownerId) this.usageCache.set(scope, { ownerId, currency, payload, readAtMs: Date.now() });
    return payload;
  }

  private consumeRemoteRecovery(nowMs: number): boolean {
    if (!this.readyPeers.size) return false;
    const peers = new Set(this.readyPeers);
    this.readyPeers.clear();
    const recovery = [...peers].map(peer => this.remoteRecovery(peer));
    if (!recovery.some(Boolean)) return false;
    peers.add(null);
    for (const device of this.deviceDirectory?.value ?? []) {
      if (isRemoteQuotaDevice(device)) peers.add(device.deviceId);
    }
    this.recentRecovery = { until: nowMs + REMOTE_RETRY_BASE_MS, peers };
    invalidateMenubarRemoteCatalog();
    return recovery.includes('quota');
  }

  private remoteRecovery(peer: string | null): 'quota' | 'catalog' | null {
    if (!getAppCapabilities().canUseDeviceLink) return null;
    const cached = this.remote;
    if (!cached) return hasDataOwner() ? 'quota' : null;
    if (cached.ownerId !== getActiveAppSession().dataOwnerId) return null;
    const devices = this.deviceDirectory?.value;
    if (!devices?.length) return 'quota';
    if (peer !== null) {
      const device = devices.find(item => item.deviceId === peer);
      if (!device || cached.unreachable.has(peer)) return 'quota';
      if (!isComputerPeer(device)) return null;
    } else if (cached.incomplete) return 'quota';
    return needsMenubarRemoteCatalogRecovery(peer) ? 'catalog' : null;
  }

  private async readRemote(
    force: boolean,
    nowMs: number,
    maxAgeOverrideMs: number | null = null,
    resetDue = false,
  ): Promise<{ sources: MenubarSubscriptionInput[]; pools: QuotaRoutingPoolSummary[] }> {
    if (!getAppCapabilities().canUseDeviceLink) {
      this.remote = null;
      this.remoteSeen = null;
      this.deviceDirectory = null;
      return { sources: [], pools: [] };
    }
    const ownerId = getActiveAppSession().dataOwnerId;
    const cached = this.remote?.ownerId === ownerId ? this.remote : null;
    const maxAge = this.remoteMaxAgeMs(maxAgeOverrideMs, false, cached);
    if (cached && !force && !resetDue && nowMs - cached.readAtMs < maxAge) {
      if (cached.incomplete && !this.remoteRetryTimer) this.scheduleRemoteRetry(cached.readAtMs + maxAge - Date.now());
      return cached.value;
    }
    const epoch = this.collectionEpoch;
    const { incomplete, unreachable, ...value } = await this.remoteInFlight.run(ownerId, async () => {
      const read = await readRemoteSubscriptions({
        nowMs,
        ...(force ? { forceRefresh: true } : {}),
        listDevices: async () => {
          requireAppCapability('canUseDeviceLink', 'Device Link requires a Cindy account.');
          const directory = await handleListDevices(deviceDirectoryDeps());
          if (getActiveAppSession().dataOwnerId === ownerId) {
            const readAtMs = Date.now();
            const budgetMs = Math.min(directory.displayBudget?.remainingMs ?? DEVICE_DIRECTORY_MAX_AGE_MS, DEVICE_DIRECTORY_MAX_AGE_MS);
            this.deviceDirectory = { ownerId, value: directory.devices, readAtMs, expiresAtMs: readAtMs + budgetMs };
          }
          return directory;
        },
        invoke: (deviceId, channel, args) => remoteBackgroundInvoke(deviceId, channel, args),
        onError: (scope, error) => log.info('quota remote source failed', { scope, error: errorMessage(error) }),
      });
      const previous = this.remoteSeen?.ownerId === ownerId ? this.remoteSeen.value : new Map<string, RemoteSeen>();
      const retained = retainRemoteSubscriptions(previous, read, Date.now());
      if (getActiveAppSession().dataOwnerId === ownerId) this.remoteSeen = { ownerId, value: retained.seen, readAtMs: Date.now() };
      return { sources: retained.sources, pools: retained.pools, unreachable: read.unreachable, incomplete: read.incomplete };
    });
    if (getActiveAppSession().dataOwnerId !== ownerId) return { sources: [], pools: [] };
    if (epoch !== this.collectionEpoch) return value;
    const failures = incomplete ? (!force && cached?.incomplete ? cached.failures : 0) + 1 : 0;
    const retryAfterMs = incomplete ? remoteRetryDelayMs(failures) : 0;
    this.remote = { ownerId, value, readAtMs: Date.now(), unreachable, incomplete, failures, retryAfterMs };
    if (incomplete) this.scheduleRemoteRetry(this.remoteMaxAgeMs(null, false, this.remote));
    else if (this.remoteRetryTimer) {
      clearTimeout(this.remoteRetryTimer);
      this.remoteRetryTimer = null;
    }
    return value;
  }

  private remoteMaxAgeMs(
    maxAgeOverrideMs: number | null,
    force: boolean,
    cached: { incomplete: boolean; retryAfterMs: number } | null = null,
  ): number {
    const cadence = this.interactive || force ? REMOTE_FRESH_WHILE_OPEN_MS : REMOTE_FRESH_WHILE_CLOSED_MS;
    const base = cached?.incomplete ? Math.min(cached.retryAfterMs, cadence) : cadence;
    return maxAgeOverrideMs !== null ? Math.min(base, maxAgeOverrideMs) : base;
  }

  private scheduleRemoteRetry(delayMs: number): void {
    if (this.remoteRetryTimer) clearTimeout(this.remoteRetryTimer);
    this.remoteRetryTimer = setTimeout(() => {
      this.remoteRetryTimer = null;
      this.scheduleRebuild();
    }, Math.max(0, delayMs));
  }

  private async readCodexResets(providerId: string, force: boolean, nowMs: number): Promise<MenubarResetCredits | null> {
    const ownerId = getActiveAppSession().dataOwnerId;
    const entry = this.resets.get(providerId);
    const cached = entry?.ownerId === ownerId ? entry : null;
    const maxAge = this.interactive ? RESETS_FRESH_WHILE_OPEN_MS : RESETS_FRESH_WHILE_CLOSED_MS;
    if (cached && !force && nowMs - cached.readAtMs < maxAge) return cached.value;
    try {
      const result = await readCodexRateLimitsForHost(providerId);
      const value = resetCreditsOf(result, nowMs);
      if (getActiveAppSession().dataOwnerId !== ownerId) return null;
      this.resets.set(providerId, { ownerId, value, readAtMs: Date.now() });
      return value;
    } catch (error) {
      log.info('quota codex resets unavailable', { providerId, error: errorMessage(error) });
      this.resets.set(providerId, { ownerId, value: cached?.value ?? null, readAtMs: Date.now() });
      return cached?.value ?? null;
    }
  }

  private async readPluginUsage(key: string, force: boolean, nowMs: number): Promise<GhostHarnessUsage | null> {
    const ownerId = sharedQuotaScope();
    if (!ownerId) return null;
    const entry = this.pluginUsage.get(key);
    const cached = entry?.ownerId === ownerId ? entry : null;
    const maxAge = this.interactive ? PLUGIN_USAGE_READ_INTERVAL_MS : BALANCE_FRESH_WHILE_CLOSED_MS;
    if (cached && !force && nowMs - cached.readAtMs < maxAge) return cached.value;
    let inFlight = this.pluginUsageInFlight.get(key);
    if (!inFlight) {
      inFlight = new OwnedInFlight<GhostHarnessUsage | null>();
      this.pluginUsageInFlight.set(key, inFlight);
    }
    const readOwner = `${ownerId}:${force ? 'force' : 'cached'}`;
    const current = () => sharedQuotaScope() === ownerId && this.pluginUsageInFlight.get(key) === inFlight;
    try {
      const value = await inFlight.run(readOwner, () =>
        force ? readPluginHarnessUsage(key, undefined, { force: true }) : readPluginHarnessUsage(key),
      );
      if (!current()) return null;
      if (value) observePluginEngineCapacityQuota(key, 'default', value, Date.now());
      this.pluginUsage.set(key, { ownerId, value, readAtMs: Date.now() });
      return value;
    } catch (error) {
      log.info('quota plugin usage unavailable', { key, error: errorMessage(error) });
      if (!current()) return null;
      this.pluginUsage.set(key, { ownerId, value: cached?.value ?? null, readAtMs: Date.now() });
      return cached?.value ?? null;
    }
  }

  private balanceAccountKey(): string | null {
    const auth = authManager.getAuthState();
    if (auth.mode === 'local') return auth.dataOwnerId ? `quota:local:${auth.dataOwnerId}:${auth.ownerGeneration}:${readClaudeAccountUsageRevision()}` : null;
    if (!getAppCapabilities().canUseCindyAccountServices) return null;
    const user = auth.user;
    if (!user) return null;
    if (user.membershipKind === 'org') return auth.dataOwnerId ? `quota:cloud:${auth.dataOwnerId}:${auth.ownerGeneration}:${readClaudeAccountUsageRevision()}` : null;
    if (user.membershipKind !== 'personal') return null;
    return JSON.stringify([auth.dataOwnerId, auth.ownerGeneration, user.id, authManager.getActiveAuthRealm(), CURRENT_CINDY_REGION,
      getClientEndpoint('modelAccessApiBaseUrl')]);
  }

  private async readBalance(force: boolean, nowMs: number, resetDue = false): Promise<MenubarBalanceReading | null> {
    const accountKey = this.balanceAccountKey();
    if (!accountKey) {
      this.balance = null;
      this.balanceBackoff = null;
      return null;
    }
    const cached = this.balance?.accountKey === accountKey ? this.balance : null;
    const maxAge = this.interactive ? BALANCE_FRESH_WHILE_OPEN_MS : BALANCE_FRESH_WHILE_CLOSED_MS;
    const refreshPeriod = resetDue && accountKey.startsWith('quota:');
    if (cached && !force && !refreshPeriod && nowMs - cached.fetchedAtMs < maxAge) return cached.reading;
    if (this.balanceBackoff && this.balanceBackoff.accountKey !== accountKey) {
      this.balanceBackoff = null;
    }
    if (!force && this.balanceBackoff && nowMs < this.balanceBackoff.retryAtMs) {
      return cached?.reading ?? null;
    }
    return await this.balanceInFlight.run(accountKey, async () => {
      try {
        const reading = accountKey.startsWith('quota:')
          ? await this.fetchQuota(accountKey, force || refreshPeriod)
          : await this.fetchBalance(accountKey);
        if (this.balanceAccountKey() !== accountKey) return null;
        this.balance = { accountKey, reading, fetchedAtMs: Date.now() };
        this.balanceBackoff = null;
        return reading;
      } catch (error) {
        if (this.balanceAccountKey() !== accountKey) return null;
        const retryAtMs = this.recordBalanceFailure(accountKey, error);
        log.warn('quota balance read failed', {
          error: errorMessage(error),
          retryInMs: Math.max(0, retryAtMs - Date.now()),
        });
        return this.balance?.accountKey === accountKey ? this.balance.reading : null;
      }
    });
  }

  private recordBalanceFailure(accountKey: string, error: unknown): number {
    const nowMs = Date.now();
    const existing = this.balanceBackoff?.accountKey === accountKey ? this.balanceBackoff : null;
    const serverRetryAt =
      error && typeof error === 'object' && typeof (error as { retryAt?: unknown }).retryAt === 'number'
      && Number.isFinite((error as { retryAt: number }).retryAt)
        ? (error as { retryAt: number }).retryAt
        : 0;
    if (isCreditUsageTransportGated(error)) {
      const retryAtMs = Math.max(existing?.retryAtMs ?? 0, serverRetryAt);
      if (retryAtMs > nowMs) {
        this.balanceBackoff = { accountKey, failures: existing?.failures ?? 0, retryAtMs };
      }
      return retryAtMs;
    }
    const failures = (existing?.failures ?? 0) + 1;
    const baseDelay = Math.min(
      BALANCE_BACKOFF_MAX_MS,
      BALANCE_BACKOFF_BASE_MS * 2 ** Math.min(failures - 1, 10),
    );
    const jitterUnit = Math.min(Math.max(Math.random(), 0), 1);
    const localRetryAtMs = nowMs + baseDelay + Math.round(baseDelay * BALANCE_BACKOFF_JITTER_RATIO * jitterUnit);
    const retryAtMs = Math.max(localRetryAtMs, serverRetryAt);
    this.balanceBackoff = { accountKey, failures, retryAtMs };
    return retryAtMs;
  }

  private async fetchQuota(accountKey: string, force: boolean): Promise<MenubarBalanceReading | null> {
    await triggerClaudeAccountUsageRefresh(force);
    if (this.balanceAccountKey() !== accountKey) return null;
    const quota = readClaudeAccountUsageSnapshot();
    if (!quota || !(quota.maxBudget > 0)) return null;
    const available = Math.max(0, quota.maxBudget - quota.spend);
    const samples = this.creditSamples.record(`quota:${CURRENT_CINDY_REGION}:${quota.currency}`, available, quota.fetchedAt);
    const resetsAtMs = quota.budgetResetAt ? Date.parse(quota.budgetResetAt) : NaN;
    return {
      available,
      fullAmount: quota.maxBudget,
      burnPerDay: estimateDailyBurn(samples, quota.fetchedAt),
      observedAtMs: quota.fetchedAt,
      currency: quota.currency,
      quota: {
        resetsAtMs: Number.isFinite(resetsAtMs) ? resetsAtMs : null,
        todaySpend: Number.isFinite(quota.todaySpend) ? quota.todaySpend : null,
        dailyLimitEnabled: quota.dailyLimitEnabled,
      },
    };
  }

  private async fetchBalance(accountKey: string): Promise<MenubarBalanceReading | null> {
    const baseUrl = () => getClientEndpoint('modelAccessApiBaseUrl');
    const options = { timeoutMs: BALANCE_TIMEOUT_MS, redactErrorDetails: true, baseUrl };
    let available: number;
    let pools: number | null = null;
    let usage: ModelAccessCreditUsage | null = null;
    let observedAt: string;
    try {
      usage = projectModelAccessCreditUsage(
        await serverApiFetch<unknown>('/api/model-access/credit-usage', options),
      );
      available = Number(usage.available);
      observedAt = usage.observedAt;
      const totals = [usage.plan.total, usage.purchased.total, usage.promotional.total];
      if (totals.every((total) => total !== null)) {
        pools = totals.reduce((sum, total) => sum + Number(total), 0);
      }
    } catch (error) {
      if (this.balanceAccountKey() !== accountKey) return null;
      if (!shouldFallbackToLegacyBalance(error)) throw error;
      log.info('credit usage unavailable, falling back to balance', { error: errorMessage(error) });
      const balance = projectModelAccessBalance(await serverApiFetch<unknown>('/api/model-access/balance', options));
      available = Number(balance.available);
      observedAt = balance.observedAt;
    }
    if (!Number.isFinite(available)) return null;
    if (this.balanceAccountKey() !== accountKey) return null;
    const observedAtMs = Date.parse(observedAt);
    const atMs = Number.isFinite(observedAtMs) ? observedAtMs : Date.now();
    const currency = CURRENT_CINDY_REGION === 'global' ? 'USD' : 'CNY';
    const samples = this.creditSamples.record(`${CURRENT_CINDY_REGION}:${currency}`, available, atMs);
    const largest = largestCreditSample(samples);
    const fullAmount = pools !== null && Number.isFinite(pools) && pools > 0 ? pools : largest;
    return {
      available,
      fullAmount: fullAmount !== null && fullAmount >= available ? fullAmount : available,
      burnPerDay: estimateDailyBurn(samples, atMs),
      observedAtMs: Number.isFinite(observedAtMs) ? observedAtMs : null,
      currency,
      quota: null,
      pools: usage ? walletPools(usage) : null,
      promoExpiry: usage ? nearestPromoExpiry(usage, atMs) : null,
    };
  }
}

let service: QuotaOverviewService | null = null;

export function getQuotaOverviewService(): QuotaOverviewService {
  service ??= new QuotaOverviewService();
  return service;
}

async function readWidgetBalances(sources: readonly MenubarSourceInput[]): Promise<MobileUsageWidgetProviderBalance[]> {
  const readings = await Promise.all(sources.map(async source => {
    if (source.kind !== 'payg' || source.billing !== 'api') return null;
    const { providerId, name } = source;
    try {
      if (!isRemoteProviderInvocationAllowed(providerId) || !supportsMeteredBalance(providerId)) return null;
      const epoch = remoteProviderAccessEpoch(providerId);
      const result = await readProviderAccountUsage({ providerId, forceRefresh: true }, undefined, false);
      if (result.status !== 'ready' || result.stale || result.snapshot.kind !== 'deepseek-balance') return null;
      const { balances, fetchedAt } = result.snapshot;
      return { providerId, epoch, rows: balances.map(({ currency, totalBalance }) => ({
        providerId, name, fetchedAtMs: fetchedAt, currency, totalBalance,
      })) };
    } catch {
      log.warn('widget provider balance unavailable');
      return null;
    }
  }));
  return readings.flatMap(item => item && isRemoteProviderInvocationAllowed(item.providerId)
    && remoteProviderAccessEpoch(item.providerId) === item.epoch ? item.rows : []);
}

export async function readLocalProviderAccountUsage(providerId?: string) {
  const overview = getQuotaOverviewService();
  overview.lease(PLUGIN_USAGE_READ_INTERVAL_MS);
  const owner = getActiveAppSession();
  const build = await overview.fresh(WIDGET_WAIT_MS);
  const now = Date.now();
  if (!build || overview.latest() !== build || build.input.gate || !owner.dataOwnerId || build.ownerId !== owner.dataOwnerId
    || isAppSessionBoundaryPending() || getActiveAppSession().generation !== owner.generation) {
    return projectProviderAccountUsage([], providerId, now);
  }
  const codexAccountConnected = (id: string) => codexAccountState(id).authenticated;
  const sources = build.localSubscriptions.filter(source => isReadableProviderQuotaSource(source, codexAccountConnected));
  return projectProviderAccountUsage(sources, providerId, now, now - build.builtAtMs >= FRESH_BUILD_MS, build.staleProviderIds);
}

export async function readUsageWidgetSnapshot(): Promise<MobileUsageWidgetSnapshotResult> {
  const overview = getQuotaOverviewService();
  overview.lease(WIDGET_LEASE_MS);
  const build = await overview.fresh(WIDGET_WAIT_MS);
  const scope = sharedQuotaScope();
  if (!build || build.view.gate || !scope || build.ownerId !== getActiveAppSession().dataOwnerId) {
    return { ok: false, reason: 'unavailable' };
  }
  const balances = await readWidgetBalances(build.input.sources);
  if (scope !== sharedQuotaScope()) return { ok: false, reason: 'unavailable' };
  const locale = getResolvedMainLocale();
  const series = build.usage.scopes[build.view.settings.scope]?.modelSeries;
  const snapshot = buildUsageWidgetSnapshot(build.view, Date.now(), key => rawMainString(key, locale), series, 'mobile', build.input.sources, build.usage.scopes.local, balances);
  return snapshot ? { ok: true, snapshot } : { ok: false, reason: 'unavailable' };
}

function sharedQuotaScope(): string | null {
  const session = getActiveAppSession();
  return isAppSessionBoundaryPending() || !session.dataOwnerId ? null : `${session.dataOwnerId}:${session.generation}`;
}

function isSharedSource(source: MenubarSourceInput): boolean {
  return source.kind === 'subscription' && !!source.shared;
}

function listQuotaProviders(background: boolean, resetProviders?: ReadonlySet<string>) {
  return getDesktopProviderService().listProviders({
    allowSideEffects: false,
    ...(background ? { backgroundQuota: { resetProviders } } : {}),
  });
}

function hasDataOwner(): boolean {
  const session = getActiveAppSession();
  return session.mode !== 'signed-out' && session.dataOwnerId !== null;
}

function remoteRetryDelayMs(failures: number): number {
  const base = Math.min(REMOTE_FRESH_WHILE_CLOSED_MS, REMOTE_RETRY_BASE_MS * 2 ** Math.min(failures - 1, 10));
  const jitter = Math.round(base * REMOTE_RETRY_JITTER_RATIO * Math.min(Math.max(Math.random(), 0), 1));
  return Math.min(REMOTE_FRESH_WHILE_CLOSED_MS, base + jitter);
}

function resetCreditsOf(result: MobileCodexRateLimitsResult | null, nowMs: number): MenubarResetCredits | null {
  const credits = result?.rateLimitResetCredits;
  if (!credits) return null;
  const count = Number.isFinite(credits.availableCount) ? Math.max(0, Math.floor(credits.availableCount)) : 0;
  let earliestExpiryMs: number | null = null;
  for (const credit of credits.credits ?? []) {
    if (credit.status !== 'available' || credit.expiresAt === null) continue;
    const expiresAtMs = credit.expiresAt * 1000;
    if (expiresAtMs <= nowMs) continue;
    if (earliestExpiryMs === null || expiresAtMs < earliestExpiryMs) earliestExpiryMs = expiresAtMs;
  }
  return { count, earliestExpiryMs };
}

function walletPools(usage: ModelAccessCreditUsage): MenubarBalanceReading['pools'] {
  const plan = Number(usage.plan.remaining);
  const purchased = Number(usage.purchased.remaining);
  const promotional = Number(usage.promotional.remaining);
  if (![plan, purchased, promotional].every(Number.isFinite)) return null;
  return { plan, purchased, promotional };
}

function nearestPromoExpiry(usage: ModelAccessCreditUsage, nowMs: number): MenubarBalanceReading['promoExpiry'] {
  let nearest: { amount: number; expiresAtMs: number } | null = null;
  for (const grant of usage.promotionalGrants) {
    if (grant.state !== 'active') continue;
    const amount = Number(grant.remainingAmount);
    const expiresAtMs = Date.parse(grant.expiresAt);
    if (!(amount > 0) || !Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) continue;
    if (!nearest || expiresAtMs < nearest.expiresAtMs) nearest = { amount, expiresAtMs };
  }
  return nearest;
}

function shouldFallbackToLegacyBalance(error: unknown): boolean {
  if (isCreditUsageRateLimited(error)) return false;
  if (!error || typeof error !== 'object') return false;
  const row = error as { statusCode?: unknown; httpStatus?: unknown };
  const status =
    typeof row.statusCode === 'number'
      ? row.statusCode
      : typeof row.httpStatus === 'number'
        ? row.httpStatus
        : null;
  return status === 404 || status === 405 || status === 501;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

installNativeQuotas(() => getQuotaOverviewService().rebuildLocalQuotaView());
