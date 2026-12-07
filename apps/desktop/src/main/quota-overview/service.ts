/**
 * Quota and usage overview: what every subscription has left, the Cindy balance and recent
 * usage, collected once and shared by every surface that shows it.
 *
 * Platform independent. The macOS menu bar panel holds it while it is enabled; the iPhone
 * widgets lease it for a while each time a phone asks (on any platform, panel or not); a
 * future tray panel on another platform holds it the same way. Nothing is read while nobody
 * holds it.
 *
 * Rebuilds are debounced and coalesced. They run on usage broadcasts, running-task
 * transitions, settings and locale changes and a slow timer. A panel on screen
 * (`setInteractive`) shortens every cadence and asks each subscription reader to refresh.
 * Subscription pools reuse their runtime's cached, coalesced account reads; other local
 * usage comes from existing caches. Additional reads cover the Cindy balance (at most once
 * a minute), other computers, received shares the sharer lets this account see, and Codex
 * reset credits.
 */

import { isSessionActivityRunning } from '@cindy/maker-shared/session-activity';
import { PLUGIN_USAGE_READ_INTERVAL_MS, type GhostHarnessUsage } from '@cindy/plugin-protocol';
import type {
  MobileCodexRateLimitsResult,
  MobileUsageWidgetSnapshotResult,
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
import { isSubscriptionProvider } from '../../shared/subscriptionAccounts.js';
import { getAgentIslandService } from '../agent-island/service.js';
import { getAppCapabilities, requireAppCapability } from '../appCapabilities.js';
import { getActiveAppSession, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../appSessionState.js';
import * as authManager from '../authManager.js';
import { projectModelAccessBalance, projectModelAccessCreditUsage } from '../billing/projection.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { remoteBackgroundInvoke } from '../device-link/index.js';
import { handleListDevices, defaultDeps as deviceDirectoryDeps } from '../device-link/ipc.js';
import { getReceivedShares, onProviderShareReceivedChanged, providerShareAccessEpoch } from '../device-link/providerShareGuest.js';
import { readReceivedProviderShareQuota } from '../device-link/providerShareRuntime.js';
import { deviceName } from '../device-link/deviceName.js';
import { getResolvedMainLocale, mainStringKeysUnder, rawMainString } from '../i18n.desktop.js';
import { getSessionRowSnapshot } from '../localDb/ipc/sessions.js';
import { createLogger } from '../logger.js';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService.js';
import { onActiveCatalogChanged } from '../maker-host/active-catalog.js';
import { onProviderDisableChange } from '../maker-host/model-disable-store.js';
import { onProviderPresentationChanged } from '../maker-host/provider-presentation-store.js';
import { onLocalPluginAccountQuotaModelsChanged, onPluginEngineAccountsChanged, readLocalPluginAccountQuotaModels, readPluginEnginePoolView } from '../plugin-engine-accounts/runtime.js';
import { readPluginHarnessUsage } from '../cindy-brain/pluginHarnesses.js';
import { listPluginEngineViews, onPluginEnginesChanged } from '../maker-ipc/pluginEnginesIpc.js';
import { readProviderAccountUsage, readKimiCodingAccountUsage, readOpenCodeGoAccountUsage, readZhipuCodingPlanAccountUsage } from '../maker-host/provider-account-usage.js';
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
import { onSubscriptionAccountsChanged, readSubscriptionPool, refreshSubscriptionPool } from '../subscription-accounts/runtime.js';
import { readPool } from '../subscription-accounts/store.js';
import { observeUsageChanges, readCodexAccountUsageSnapshot } from '../usageBroadcaster.js';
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
import { onMenubarRouteConfigChanged, readMenubarRouteConfig } from '../menubar/routeConfig.js';
import { readRemoteSubscriptions, retainRemoteSubscriptions, type RemoteSeen } from '../menubar/remoteSubscriptions.js';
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
import { buildUsageWidgetSnapshot } from './widgetSnapshot.js';

const log = createLogger('quota-overview');

const REBUILD_DEBOUNCE_MS = 400;
const PERIODIC_REBUILD_MS = 5 * 60_000;
/** While a panel stays open on screen, refresh sources whose while-open TTL (60s) has elapsed. */
const INTERACTIVE_REFRESH_MS = 60_000;
/** Small grace past a window's reset deadline so the upstream counter has rolled over before re-reading. */
const RESET_DEADLINE_GRACE_MS = 1_500;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
/** A usage payload marked stale is being re-aggregated; look again shortly. */
const STALE_FOLLOW_UP_MS = 3_000;
const STALE_FOLLOW_UP_MAX = 5;
const BALANCE_FRESH_WHILE_OPEN_MS = 60_000;
const BALANCE_FRESH_WHILE_CLOSED_MS = 10 * 60_000;
/** Exponential backoff for failed balance/quota reads so rebuild bursts do not hammer an unavailable server. */
const BALANCE_BACKOFF_BASE_MS = 30_000;
const BALANCE_BACKOFF_MAX_MS = BALANCE_FRESH_WHILE_CLOSED_MS;
const BALANCE_BACKOFF_JITTER_RATIO = 0.2;
const BALANCE_TIMEOUT_MS = 20_000;
/**
 * Usage history keeps a single cache slot, and the two device ranges evict each other, so
 * every read recomputes the history. Re-read on this cadence instead of on every token tick.
 */
const USAGE_FRESH_WHILE_OPEN_MS = 30_000;
const USAGE_FRESH_WHILE_CLOSED_MS = 5 * 60_000;
/**
 * Other computers are read over a background device link, and Codex reset credits through the
 * Codex account RPC. Both are slower and costlier than the local caches, so they keep their own
 * longer cadence; opening the panel shortens it.
 */
const REMOTE_FRESH_WHILE_OPEN_MS = 60_000;
const REMOTE_FRESH_WHILE_CLOSED_MS = 10 * 60_000;
/**
 * After a failed read (a computer still connecting, a timeout) try again sooner. Reads that keep
 * failing back off exponentially with jitter, up to the closed-panel cadence; an open panel retries
 * at its own cadence.
 */
const REMOTE_RETRY_BASE_MS = 60_000;
const REMOTE_RETRY_JITTER_RATIO = 0.2;
/**
 * The panel's devices page stops showing a directory this old: two closed-panel reads in a row have
 * failed (this computer offline, say), and its Online and Busy states can no longer be vouched for.
 */
const DEVICE_DIRECTORY_MAX_AGE_MS = 2 * REMOTE_FRESH_WHILE_CLOSED_MS;
const RESETS_FRESH_WHILE_OPEN_MS = 3 * 60_000;
const RESETS_FRESH_WHILE_CLOSED_MS = 30 * 60_000;
/** A build this recent answers a remote request without waiting for another. */
const FRESH_BUILD_MS = PERIODIC_REBUILD_MS + 30_000;
/** Phones refresh their widgets every few minutes while open; keep collecting in between. */
const WIDGET_LEASE_MS = 30 * 60_000;
/** Below the phone's invoke timeout, so a slow first build still answers with what it has. */
const WIDGET_WAIT_MS = 10_000;

/** One published overview. */
export interface QuotaOverviewBuild {
  /** Panel view without the panel's own parts (task activity, remote-control state). */
  view: MenubarView;
  input: MenubarBuildInput;
  usage: MenubarCollected['usage'];
  /** Pre-deduplication subscription readings and full per-account pool summaries for Smart Routing. */
  routing?: QuotaRoutingSnapshot;
  /** Usage history was still being aggregated; a follow-up build is on its way. */
  stale: boolean;
  builtAtMs: number;
  /** Data owner the build was read for; a build never outlives an account switch. */
  ownerId: string | null;
  /**
   * The account's device directory from the last remote-account read, for the panel's devices page;
   * null until one has been read for this owner. The panel never reads the directory on its own.
   */
  devices?: readonly DeviceLinkDeviceView[] | null;
}

type BuildListener = (build: QuotaOverviewBuild) => void;

interface UsageCacheEntry {
  currency?: 'CNY' | 'USD';
  /** Data owner the history belongs to; a read that outlives an account switch is dropped. */
  ownerId: string | null;
  payload: UsageHistoryPayload;
  readAtMs: number;
}

interface BalanceCache {
  /** Account the reading belongs to; a different signed-in user invalidates it. */
  accountKey: string;
  reading: MenubarBalanceReading | null;
  fetchedAtMs: number;
}

interface BalanceBackoff {
  /** Account, realm and endpoint the cooldown belongs to; any switch clears it immediately. */
  accountKey: string;
  failures: number;
  retryAtMs: number;
}

interface TimedCache<T> {
  /** Data owner the reading belongs to; another owner invalidates it. */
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
  private readonly listeners = new Set<BuildListener>();
  private balance: BalanceCache | null = null;
  private balanceBackoff: BalanceBackoff | null = null;
  private readonly balanceInFlight = new OwnedInFlight<MenubarBalanceReading | null>();
  private readonly usageCache = new Map<MenubarUsageScope, UsageCacheEntry>();
  private usageOwnerId: string | null = null;
  /** Serializes history reads so the two ranges never recompute at the same time. */
  private usageChain: Promise<unknown> = Promise.resolve();
  /** `failures` counts incomplete reads in a row; `retryAfterMs` is how long the last one stays current. */
  private remote: (TimedCache<{ sources: MenubarSubscriptionInput[]; pools: QuotaRoutingPoolSummary[] }>
    & { incomplete: boolean; failures: number; retryAfterMs: number }) | null = null;
  /** Last reading of every remote account, so an offline computer keeps showing it. */
  private remoteSeen: TimedCache<Map<string, RemoteSeen>> | null = null;
  /** Device directory that read went through, kept for the panel's devices page. */
  /** Shown until `expiresAtMs`: the directory's own display budget, capped at the local maximum age. */
  private deviceDirectory: (TimedCache<readonly DeviceLinkDeviceView[]> & { expiresAtMs: number }) | null = null;
  private readonly remoteInFlight = new OwnedInFlight<{ sources: MenubarSubscriptionInput[]; pools: QuotaRoutingPoolSummary[]; incomplete: boolean }>();
  private readonly resets = new Map<string, TimedCache<MenubarResetCredits | null>>();
  private readonly pluginUsage = new Map<string, TimedCache<GhostHarnessUsage | null>>();
  private readonly pluginUsageInFlight = new Map<string, OwnedInFlight<GhostHarnessUsage | null>>();
  /** Received shares' quotas, read only through each share's own authorization. */
  private sharedReader: SharedQuotaReader | null = null;
  /** The reader's latest result and the owner generation it was read for. */
  private shared: { scope: string; sources: MenubarSubscriptionInput[] } | null = null;

  private rebuildTimer: ReturnType<typeof setTimeout> | null = null;
  private remoteRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private periodicTimer: ReturnType<typeof setInterval> | null = null;
  private interactiveTimer: ReturnType<typeof setInterval> | null = null;
  private resetTimer: { handle: ReturnType<typeof setTimeout>; resetsAtMs: number; generation: number } | null = null;
  private resetReadsNext: QuotaResetReads | null = null;
  private building = false;
  private rebuildQueued = false;
  private collectionSeq = 0;
  /** Bumped when collection stops, so a read still in flight cannot bring back its cache or retry. */
  private collectionEpoch = 0;
  private forceNext = false;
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

  /** The latest build, or null while nobody holds the overview or nothing is built yet. */
  latest(): QuotaOverviewBuild | null {
    return this.currentBuild();
  }

  /** The last build, unless it belongs to a previous account or an account switch is under way. */
  private currentBuild(): QuotaOverviewBuild | null {
    const build = this.lastBuild;
    if (!build || isAppSessionBoundaryPending() || build.ownerId !== getActiveAppSession().dataOwnerId) return null;
    return build;
  }

  subscribe(listener: BuildListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Keeps collecting until the returned release is called. */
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

  /** Keeps collecting for at least `ms` from now. */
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

  /**
   * A panel is on screen: shorter cadences, and opening it refreshes every source. A panel that
   * opens on mere hover passes `refresh: false` when it refreshed a moment ago; the rebuild then
   * re-reads only what has outlived its while-open cadence.
   */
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
        this.interactiveTimer = setInterval(() => this.refresh(false), INTERACTIVE_REFRESH_MS);
      }
    } else if (this.interactiveTimer) {
      clearInterval(this.interactiveTimer);
      this.interactiveTimer = null;
    }
  }

  /** Locale or presentation changed; rebuild from the caches. */
  rebuildSoon(): void {
    this.scheduleRebuild(0);
  }

  private isPeerRemoteStale(maxAgeMs: number): boolean {
    if (maxAgeMs <= 0 || !getAppCapabilities().canUseDeviceLink) return false;
    const ownerId = getActiveAppSession().dataOwnerId;
    const cached = this.remote?.ownerId === ownerId ? this.remote : null;
    return !cached || Date.now() - cached.readAtMs >= maxAgeMs;
  }

  /** True when peer devices or active online received shares are missing or older than `maxAgeMs`. */
  isRemoteStale(maxAgeMs: number): boolean {
    if (maxAgeMs <= 0) return false;
    return this.isPeerRemoteStale(maxAgeMs) || this.sharedReader?.isStale(maxAgeMs) === true;
  }

  /**
   * A recent settled build, building one if needed; resolves with whatever exists after `timeoutMs`.
   * Received shares are read apart from the collection, so the same wait also covers the share batch
   * in flight (the first one when collection has just started) rather than answering without it.
   */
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
    // The share batch republishes the build it lands in; an owner switch meanwhile yields nothing.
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
    this.scheduleRebuild(0);
  }

  /** Asks every subscription reader to refresh; their broadcasts trigger the rebuild. */
  refresh(force: boolean): void {
    if (!this.started) return;
    // Received shares refresh through their own reader; same-identity calls join its read.
    this.sharedReader?.refresh();
    // Behind the sign-in gate nothing is read, so there is nothing to refresh either.
    if (!hasDataOwner()) {
      this.scheduleRebuild(0, force);
      return;
    }
    this.refreshLegacySubscriptions(force);
    this.scheduleRebuild(0, force);
  }

  private refreshLegacySubscriptions(force: boolean, providersToRefresh?: ReadonlySet<string>): void {
    if (providersToRefresh?.size === 0) return;
    void getDesktopProviderService()
      .listProviders({ allowSideEffects: false })
      .then((providers) => {
        for (const provider of providers) {
          if (!provider.connected || provider.suspended || provider.removed) continue;
          if (providersToRefresh && !providersToRefresh.has(provider.id)) continue;
          // Pool reads below own their refresh; the legacy readers update a
          // different cache and may refer to a migrated provider alias.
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
    const accountsChanged = () => {
      this.accountsRevision += 1;
      this.scheduleRebuild();
    };
    this.disposers.push(
      observeUsageChanges(() => this.scheduleRebuild()),
      onProviderPresentationChanged(() => this.scheduleRebuild(0)),
      onActiveCatalogChanged(() => this.scheduleRebuild()),
      onMenubarRouteConfigChanged(() => this.scheduleRebuild()),
      onProviderDisableChange(() => this.scheduleRebuild()),
      onSubscriptionAccountsChanged(accountsChanged),
      onPluginEngineAccountsChanged(accountsChanged),
      onLocalPluginAccountQuotaModelsChanged(accountsChanged),
      onPluginEnginesChanged(() => {
        this.accountsRevision += 1;
        this.pluginUsage.clear();
        this.scheduleRebuild();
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
      authManager.onAuthStateChange((state) => {
        if (!state.isAuthenticated) {
          this.balance = null;
          this.balanceBackoff = null;
        }
        // Usage history belongs to the data owner; token refreshes keep the cache.
        const ownerId = getActiveAppSession().dataOwnerId;
        if (ownerId !== this.usageOwnerId) {
          this.usageOwnerId = ownerId;
          this.balanceBackoff = null;
          this.usageCache.clear();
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
    this.periodicTimer = setInterval(() => this.scheduleRebuild(), PERIODIC_REBUILD_MS);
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
      publish: (sources) => this.updateShared(sources),
      // Same cadence as the user's other computers: both are background device-link reads.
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
        // Listener already gone.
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
    this.sharedReader?.setOpen(false);
    this.shared = null;
    this.lastBuild = null;
    this.remoteMaxAgeOverrideMs = null;
    this.usageCache.clear();
    this.remote = null;
    this.deviceDirectory = null;
    this.resets.clear();
    this.pluginUsage.clear();
    this.pluginUsageInFlight.clear();
  }

  /**
   * A share was read, revoked, refused or its window expired: show it now from the last build
   * rather than waiting for a full collection, so a removed quota disappears at once.
   */
  private updateShared(sources: MenubarSubscriptionInput[]): void {
    const scope = sharedQuotaScope();
    this.shared = scope ? { scope, sources } : null;
    this.republishCached(Date.now());
  }

  private republishCached(nowMs: number): void {
    if (!this.started) return;
    const build = this.currentBuild();
    if (!build || build.input.gate) return;
    this.publish({
      sources: build.input.sources.filter((source) => !isSharedSource(source)),
      ...(build.input.routes?.length ? { routes: [...build.input.routes] } : {}),
      tasks: build.input.tasks,
      usage: build.usage,
      updatedAtMs: build.input.updatedAtMs,
      ...(build.routing ? {
        routing: {
          subscriptions: build.routing.subscriptions.filter((source) => !isSharedSource(source)),
          pools: build.routing.pools,
        },
      } : {}),
    }, nowMs, build.stale);
  }

  /** Received shares for the current owner, labelled in the panel's language. */
  private sharedSources(t: MenubarBuildInput['t']): MenubarSubscriptionInput[] {
    const shared = this.shared;
    if (!shared || shared.scope !== sharedQuotaScope()) return [];
    return shared.sources.map((source) => ({
      ...source,
      plan: t(source.shared?.highestWeekly ? 'shared.highestWeekly' : 'shared.label'),
      shared: {
        ...source.shared,
        label: source.shared?.label ?? source.brand,
        note: t(source.shared?.highestWeekly ? 'shared.highestWeeklyNote' : 'shared.note'),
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
    const resetReads = this.resetReadsNext;
    this.resetReadsNext = null;
    const remoteMaxAgeOverrideMs = this.remoteMaxAgeOverrideMs;
    this.remoteMaxAgeOverrideMs = null;
    let stale = false;
    try {
      const nowMs = Date.now();
      // Until the user signs in or skips sign-in there is no data owner: read nothing and
      // show the prompt. A pending owner switch keeps the last view; its commit rebuilds.
      if (isAppSessionBoundaryPending()) {
        // Nothing to publish yet.
      } else if (!hasDataOwner()) {
        this.publish(emptyMenubarInputs(nowMs, deviceName()), nowMs, false, 'sign-in');
      } else {
        await this.collectAndPublish(nowMs, force, () => {
          stale = true;
        }, remoteMaxAgeOverrideMs, resetReads);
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
      listProviders: () => getDesktopProviderService().listProviders({ allowSideEffects: false }),
      listPluginEngines: () => listPluginEngineViews(),
      readPluginEnginePool: (providerId) => readPluginEnginePoolView(providerId, undefined, forceProvider(providerId)),
      readLocalPluginAccountQuotaModels,
      readSubscriptionCapacity: readMenubarCapacityEstimates,
      readPluginEngineUsage: (key, providerId) => this.readPluginUsage(key, forceProvider(providerId), nowMs),
      readSubscriptionPool: (providerId) => forceProvider(providerId) ? refreshSubscriptionPool(providerId, true) : readSubscriptionPool(providerId),
      readKimi: (providerId, agent) => readKimiCodingAccountUsage({ providerId, agent, forceRefresh: forceProvider(providerId) }),
      readQianfanPersonal: (providerId) => readProviderAccountUsage({ providerId, forceRefresh: forceProvider(providerId) }),
      readBailianPersonal: (providerId, agent) => readProviderAccountUsage({ providerId, agent, forceRefresh: forceProvider(providerId) }),
      readBailianCoding: (providerId) => readProviderAccountUsage({ providerId, forceRefresh: forceProvider(providerId) }),
      readPlanUsage: (providerId, agent) => readProviderAccountUsage({ providerId, agent, forceRefresh: forceProvider(providerId) }),
      readOpenCodeGo: (providerId, agent) => readOpenCodeGoAccountUsage({ providerId, agent, forceRefresh: forceProvider(providerId) }),
      readZhipu: (providerId, agent) => readZhipuCodingPlanAccountUsage({ providerId, agent, forceRefresh: forceProvider(providerId) }),
      readCodex: (providerId) => readCodexAccountUsageSnapshot(providerId),
      readClaude: (providerId) => readClaudeSubscriptionUsageSnapshotForDeviceLink(providerId),
      readXai: (providerId) => readXaiSubscriptionUsageSnapshotForDeviceLink(providerId),
      readCodexResets: (providerId) => this.readCodexResets(providerId, force, nowMs),
      readRemoteSubscriptions: () => readRemoteOnce().then((result) => result.sources),
      readRemoteRoutingPools: () => readRemoteOnce().then((result) => result.pools),
      // Merged providers come from the other computers' catalogs; read them at the same cadence as their quotas.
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
              // The in-memory route is newer than the row (a provider switched this turn).
              providerId: hasSessionProvider(sessionId) ? getSessionProvider(sessionId) : (row.providerId ?? null),
            }
          : null;
      },
      selfDeviceName: deviceName(),
      onError: (scope, error) => log.warn('quota source failed', { scope, error: errorMessage(error) }),
    });
    // An owner switch that started during the reads makes them the old owner's data.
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
    const input: MenubarBuildInput = {
      nowMs,
      locale,
      moneySymbol: (collected.usage.scopes[this.currentSettings.scope].currency ?? this.usageCurrency() ?? currentLedgerCurrency()) === 'CNY' ? '¥' : '$',
      settings: this.currentSettings,
      // Shares have no disclosed account identity, so they are never merged with other accounts.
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
          pools: collected.routing.pools,
        }
      : undefined;
    const build: QuotaOverviewBuild = {
      view: buildMenubarView(input),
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
    for (const listener of [...this.listeners]) {
      try {
        listener(build);
      } catch (error) {
        log.warn('quota overview listener failed', { error: errorMessage(error) });
      }
    }
  }

  /** Automatically re-reads right after the earliest subscription/quota reset passes, so tubes roll over without a manual refresh button. */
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

  /** Cached usage history; a stale payload is re-read on the next build. */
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

  // ── Other computers and Codex resets ───────────────────────────────────────

  /** Subscription accounts on the user's other computers; deduplicated later against local ones. */
  private async readRemote(
    force: boolean,
    nowMs: number,
    maxAgeOverrideMs: number | null = null,
    resetDue = false,
  ): Promise<{ sources: MenubarSubscriptionInput[]; pools: QuotaRoutingPoolSummary[] }> {
    // Same gate as the device-link IPC: no device directory or peer link without an account.
    if (!getAppCapabilities().canUseDeviceLink) {
      this.remote = null;
      this.remoteSeen = null;
      this.deviceDirectory = null;
      return { sources: [], pools: [] };
    }
    const ownerId = getActiveAppSession().dataOwnerId;
    const cached = this.remote?.ownerId === ownerId ? this.remote : null;
    const maxAge = this.remoteMaxAgeMs(maxAgeOverrideMs, false, cached);
    // A reset that just passed reads at once, even inside a backoff window: another computer's tubes roll over.
    if (cached && !force && !resetDue && nowMs - cached.readAtMs < maxAge) {
      // A rebuild inside the backoff window keeps the window's retry scheduled (the panel may have closed).
      if (cached.incomplete && !this.remoteRetryTimer) this.scheduleRemoteRetry(cached.readAtMs + maxAge - Date.now());
      return cached.value;
    }
    const epoch = this.collectionEpoch;
    // Joined only by callers of the same account; after a switch the new account reads its own.
    const { incomplete, ...value } = await this.remoteInFlight.run(ownerId, async () => {
      const read = await readRemoteSubscriptions({
        nowMs,
        listDevices: async () => {
          requireAppCapability('canUseDeviceLink', 'Device Link requires a Cindy account.');
          const directory = await handleListDevices(deviceDirectoryDeps());
          if (getActiveAppSession().dataOwnerId === ownerId) {
            // A cached or retained directory carries what is left of its source window (0 once it has
            // ended); re-reading it must not restart the clock. The remainder is taken as the read
            // completes, so it counts from now: anchoring it at the request start would charge a slow
            // read's round trip twice. Old endpoints send no budget.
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
      return { sources: retained.sources, pools: retained.pools, incomplete: read.incomplete };
    });
    if (getActiveAppSession().dataOwnerId !== ownerId) return { sources: [], pools: [] };
    // Collection stopped during the read: keep neither the reading nor its retry, so collecting again starts over.
    if (epoch !== this.collectionEpoch) return value;
    // An explicit refresh starts the backoff over; a complete read ends it. A reset read is no sign the
    // failing computer is back, so it keeps the count.
    const failures = incomplete ? (!force && cached?.incomplete ? cached.failures : 0) + 1 : 0;
    const retryAfterMs = incomplete ? remoteRetryDelayMs(failures) : 0;
    this.remote = { ownerId, value, readAtMs: Date.now(), incomplete, failures, retryAfterMs };
    if (incomplete) this.scheduleRemoteRetry(this.remoteMaxAgeMs(null, false, this.remote));
    else if (this.remoteRetryTimer) {
      clearTimeout(this.remoteRetryTimer);
      this.remoteRetryTimer = null;
    }
    return value;
  }

  /**
   * How old a remote reading may be: the panel's cadence, sooner while the last read was incomplete
   * (its backoff), and no older than a caller's own bound. An explicit refresh accepts the open-panel age.
   */
  private remoteMaxAgeMs(
    maxAgeOverrideMs: number | null,
    force: boolean,
    cached: { incomplete: boolean; retryAfterMs: number } | null = null,
  ): number {
    const cadence = this.interactive || force ? REMOTE_FRESH_WHILE_OPEN_MS : REMOTE_FRESH_WHILE_CLOSED_MS;
    const base = cached?.incomplete ? Math.min(cached.retryAfterMs, cadence) : cadence;
    return maxAgeOverrideMs !== null ? Math.min(base, maxAgeOverrideMs) : base;
  }

  /** Rebuilds when an incomplete remote reading falls due, so a failed computer is retried without another trigger. */
  private scheduleRemoteRetry(delayMs: number): void {
    if (this.remoteRetryTimer) clearTimeout(this.remoteRetryTimer);
    this.remoteRetryTimer = setTimeout(() => {
      this.remoteRetryTimer = null;
      this.scheduleRebuild();
    }, Math.max(0, delayMs));
  }

  /** Codex reset credits for one account; a failed read keeps the last known count. */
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
      // Do not retry on every rebuild; the next window of the cadence tries again.
      this.resets.set(providerId, { ownerId, value: cached?.value ?? null, readAtMs: Date.now() });
      return cached?.value ?? null;
    }
  }

  /** One plugin engine's account usage, cached per owner and bypassed on explicit refresh. */
  private async readPluginUsage(key: string, force: boolean, nowMs: number): Promise<GhostHarnessUsage | null> {
    const ownerId = getActiveAppSession().dataOwnerId;
    const entry = this.pluginUsage.get(key);
    const cached = entry?.ownerId === ownerId ? entry : null;
    const maxAge = this.interactive ? PLUGIN_USAGE_READ_INTERVAL_MS : BALANCE_FRESH_WHILE_CLOSED_MS;
    if (cached && !force && nowMs - cached.readAtMs < maxAge) return cached.value;
    let inFlight = this.pluginUsageInFlight.get(key);
    if (!inFlight) {
      inFlight = new OwnedInFlight<GhostHarnessUsage | null>();
      this.pluginUsageInFlight.set(key, inFlight);
    }
    const readOwner = `${ownerId ?? ''}:${force ? 'force' : 'cached'}`;
    try {
      const value = await inFlight.run(readOwner, () =>
        force ? readPluginHarnessUsage(key, undefined, { force: true }) : readPluginHarnessUsage(key),
      );
      if (getActiveAppSession().dataOwnerId !== ownerId) return null;
      if (value) observePluginEngineCapacityQuota(key, 'default', value, Date.now());
      this.pluginUsage.set(key, { ownerId, value, readAtMs: Date.now() });
      return value;
    } catch (error) {
      log.info('quota plugin usage unavailable', { key, error: errorMessage(error) });
      if (getActiveAppSession().dataOwnerId !== ownerId) return null;
      this.pluginUsage.set(key, { ownerId, value: cached?.value ?? null, readAtMs: Date.now() });
      return cached?.value ?? null;
    }
  }

  // ── Cindy balance ──────────────────────────────────────────────────────────

  /**
   * Personal accounts have a wallet; organization accounts and a hand-entered gateway key have a
   * period quota instead (what Settings shows as "本期剩余额度"). Null when there is neither.
   */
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
    // A read still out for the previous account cannot answer for this one.
    // Cache and backoff updates run inside single-flight so concurrent waiters record one attempt.
    return await this.balanceInFlight.run(accountKey, async () => {
      try {
        const reading = accountKey.startsWith('quota:')
          ? await this.fetchQuota(accountKey, force || refreshPeriod)
          : await this.fetchBalance(accountKey);
        // A sign-out or account switch while the request was out drops the result.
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
        // Keep showing the last known amount; its "updated" time tells the age.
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
    // A read rejected locally by the shared Retry-After gate never hit the server;
    // keep waiting for its deadline without escalating the exponential failure counter.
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

  /** The gateway's period quota; the same reading Settings shows, refreshed through its throttle. */
  private async fetchQuota(accountKey: string, force: boolean): Promise<MenubarBalanceReading | null> {
    await triggerClaudeAccountUsageRefresh(force);
    // Samples go to the signed-in account's folder; a switch mid-read must not file them there.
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
    // The request used the old account's token; its amount must not land in the new account's samples.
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

/**
 * Read by device-link for the iPhone widgets, on every platform and whether or not a panel is
 * enabled: each request keeps the overview collecting for a while.
 */
export async function readUsageWidgetSnapshot(): Promise<MobileUsageWidgetSnapshotResult> {
  const overview = getQuotaOverviewService();
  overview.lease(WIDGET_LEASE_MS);
  const build = await overview.fresh(WIDGET_WAIT_MS);
  if (!build) return { ok: false, reason: 'unavailable' };
  const locale = getResolvedMainLocale();
  const series = build.usage.scopes[build.view.settings.scope]?.modelSeries;
  const snapshot = buildUsageWidgetSnapshot(build.view, Date.now(), key => rawMainString(key, locale), series, 'mobile', build.input.sources);
  return snapshot ? { ok: true, snapshot } : { ok: false, reason: 'unavailable' };
}

/** Owner generation a share reading belongs to; null while there is none or it is changing. */
function sharedQuotaScope(): string | null {
  const session = getActiveAppSession();
  return isAppSessionBoundaryPending() || !session.dataOwnerId ? null : `${session.dataOwnerId}:${session.generation}`;
}

function isSharedSource(source: MenubarSourceInput): boolean {
  return source.kind === 'subscription' && !!source.shared;
}

/** Signed in or sign-in skipped: there is an owner whose data may be read. */
function hasDataOwner(): boolean {
  const session = getActiveAppSession();
  return session.mode !== 'signed-out' && session.dataOwnerId !== null;
}

/** Backoff after `failures` incomplete remote reads in a row: 1 min, doubling with jitter, at most the closed-panel cadence. */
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

/** The active gift that runs out first while it still has money left. */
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

/**
 * Only fall back to legacy `/api/model-access/balance` when `/credit-usage` is genuinely
 * unsupported by an older server (404 / 405 / 501). Never fall back on 429, 5xx (such as 503),
 * auth/precondition failures, or network/timeout errors — those hit the same server and would
 * double load during outages or deploys.
 */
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
