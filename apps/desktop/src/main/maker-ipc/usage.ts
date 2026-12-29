import { captureScheduledBillingRecovery } from '../scheduler-host/billingHolds.js';
import type { MobileCodexRateLimitsResult } from '@cindy/maker-shared/device-link-contract';
import type { XaiSubscriptionUsageSnapshot } from '../../shared/xaiSubscriptionUsage.js';
import { createHash } from 'node:crypto';
import { readSubscriptionAccountUsage, triggerSubscriptionAccountUsage, syncSubscriptionAccountUsage, setSubscriptionAccountUsageBroadcaster } from '../usage/subscriptionAccountUsage.js';
import { broadcastSubscriptionAccountUsage, clearXaiRateLimitSnapshot } from '../usageBroadcaster.js';
import { subscriptionAccountKind } from '../maker-host/subscription-account-auth.js';
import { setClaudeRateLimitInfoListener, type Maker } from '@cindy/maker-core';
import { createLogger } from '../logger.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { cloudManagementProviderRegistry } from '../host-settings/managementCalls.js';
import {
  readClaudeAccountUsageSnapshot,
  readClaudeAccountQuotaClear,
  triggerClaudeAccountUsageRefresh,
} from '../usage/claudeAccountUsage.js';
import {
  parseClaudeOAuthUsageResponse,
  parseClaudeSdkRateLimitInfo,
} from '../../shared/claudeSubscriptionUsage.js';
import { createClaudeSubscriptionUsageReader } from '../usage/claudeSubscriptionUsageRefresh.js';
import {
  XaiSubscriptionUsageRateLimitedError,
  XaiSubscriptionUsageUnauthorizedError,
  fetchXaiSubscriptionUsageSnapshot,
} from '../usage/xaiSubscriptionUsage.js';
import { createXaiSubscriptionUsageReader } from '../usage/xaiSubscriptionUsageRefresh.js';
import { createCodexAccountUsageSnapshotReader } from '../usage/codexAccountUsageRefresh.js';
import { getGatewayModelPricing } from '../usage/modelPricing.js';
import { getDisplayReferenceModelPricing } from '../usage/referenceModelPricing.js';
import {
  CodexWebUsageUnauthorizedError,
  fetchCodexWebUsageSnapshot,
} from '../usage/codexWebUsage.js';
import { app } from 'electron';
import { onQuit } from '../lifecycle.js';
import { onPowerMonitorEvent } from '../powerMonitorHub.js';
import { getSystemPresence } from '../sleepAware.js';
import { requireAppCapability } from '../appCapabilities.js';
import { emptyUsageHistoryPayload, readUsageHistory } from '../usage/usageHistory.js';
import { createUsageTaskDeltaCache, readUsageDeviceRows } from '../usage/usageDeviceRows.js';
import {
  configurePeerUsageSync,
  peerUsageCacheFilePath,
  withPeerUsageAccessGate,
  readPeerUsageCacheFile,
  writePeerUsageCacheFile,
} from '../usage/peerUsageSync.js';
import { getAllSpendDays, localDayKey } from '../localDb/dailySpend.js';
import { currentProviderYears } from '../usage/providerPartyUsageStore.js';
import { getModelUsageSince } from '../localDb/dailyModelUsage.js';
import { getSessionUsageSince } from '../localDb/dailySessionUsage.js';
import { readRemoteBotSessionAccessBatch } from '../localDb/ipc/botRemoteSessionAccess.js';
import { getCurrentDbClientUserId } from '../localDb/client/current.js';
import { getSelfDeviceId, remoteBackgroundInvoke } from '../device-link/index.js';
import { handleListDevices, defaultDeps as deviceDirectoryDeps } from '../device-link/ipc.js';
import {
  clearClaudeSubscriptionUsageSnapshot,
  clearCodexAccountUsageSnapshot,
  clearXaiSubscriptionUsageSnapshot,
  readAgentTodayUsage,
  readClaudeSubscriptionUsageSnapshot,
  readCodexAccountUsageSnapshot,
  readXaiSubscriptionUsageSnapshot,
  recordClaudeSubscriptionUsageSnapshot,
  recordCodexAccountUsageSnapshot,
  recordXaiSubscriptionUsageSnapshot,
} from '../usageBroadcaster.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { isCodexAccountProvider } from '../maker-host/codex-account-auth.desktop.js';
import { desktopCodexAuthAdapter } from '../maker-host/auth-adapters.js';
import { hasClaudeNativeLogin } from '../maker-host/claude-native-auth.js';
import { peekClaudeCliLoginStatus } from '../maker-host/claude-native-cli-status.js';
import { readClaudeCliPlanUsage } from '../maker-host/claude-native-cli.desktop.js';
import {
  codexPoolResetAccountGone,
  codexResetProviderIdForAccount,
  observeSubscriptionAccountUsage,
  onSubscriptionAccountsChanged,
  pooledCodexResetTarget,
  refreshCodexSubscriptionAccountAfterReset,
} from '../subscription-accounts/runtime.js';
import { getGrokAccessToken, hasGrokOAuthLogin } from '../maker-host/grok-oauth-login.desktop.js';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';
import {
  CodexResetAutoUse,
  parseCodexResetAutoUse,
  resolveCodexAutoUseAccountChangeAction,
} from '../usage/codexResetAutoUse.js';
import {
  detachedDefaultCodexHome,
  readCodexWebUsageCredentials,
  readDefaultCodexHomeIdentity,
  withDetachedDefaultCodexHome,
} from '../usage/codexDefaultAccountHome.js';
import { codexResetAutoUseStore, codexResetAccountKey } from '../usage/codexResetAutoUseStore.js';
import { observeUsageChanges } from '../usageBroadcaster.js';
import type { CodexResetAutoUseSettings } from '@cindy/maker-shared/device-link-contract';
import { createCodexRateLimitResetService } from '../usage/codexRateLimitReset.js';

import { createElectronIpcHandlerRegistry } from './electronIpcRegistry.js';
import { registerMakerUsageHandlers } from './usageHandlers.js';
import {
  clearClaudeAccountCapacity,
  clearCodexProviderCapacityQuota,
  reconcileCodexProviderCapacityAccount,
  flushSubscriptionCapacityStore,
  observeClaudeCapacityQuota,
  observeCodexProviderCapacityQuota,
  observeXaiCapacityQuota,
  readSubscriptionCapacityForTarget,
} from '../usage/subscriptionCapacityQuota.js';

const log = createLogger('maker-ipc:usage');

function currentClaudeAccountFingerprint(): string | null {
  const email = peekClaudeCliLoginStatus()?.email;
  return email ? createHash('sha256').update(`claude-usage:${email}`).digest('hex').slice(0, 16) : null;
}

const claudeSubscriptionUsageReader = createClaudeSubscriptionUsageReader({
  readAccount: () => (hasClaudeNativeLogin() ? currentClaudeAccountFingerprint() ?? '' : null),
  fetchSnapshot: async () => {
    const usage = await readClaudeCliPlanUsage();
    if (!usage) return 'empty';
    const snapshot = parseClaudeOAuthUsageResponse(usage.rateLimits, Date.now());
    if (!snapshot) throw new Error('claude get_usage returned unrecognized rate_limits');
    const subscriptionType = usage.subscriptionType ?? peekClaudeCliLoginStatus()?.subscriptionType;
    const planTier = peekClaudeCliLoginStatus()?.planTier;
    const planDisplayName = peekClaudeCliLoginStatus()?.planDisplayName ?? null;
    return { ...snapshot, ...(subscriptionType ? { subscriptionType } : {}), ...(planTier ? { planTier } : {}), planDisplayName };
  },
  recordSnapshot: async (snapshot) => {
    observeClaudeCapacityQuota('default', snapshot, snapshot.updatedAt ?? Date.now());
    await recordClaudeSubscriptionUsageSnapshot(snapshot);
  },
  clearSnapshot: async () => {
    clearClaudeAccountCapacity('default', undefined, 'usage-snapshot-cleared');
    await clearClaudeSubscriptionUsageSnapshot();
  },
  readCachedSnapshot: readClaudeSubscriptionUsageSnapshot,
  now: () => Date.now(),
  presence: getSystemPresence,
  onRefreshError: (err) => {
    log.warn('claude subscription usage refresh failed:', err instanceof Error ? err.message : String(err));
  },
});

export function triggerClaudeSubscriptionUsageRefresh(
  providerId?: string,
  options?: { source?: 'turn' | 'poll' | 'manual' },
): void {
  if (providerId && providerId !== 'anthropic') { triggerSubscriptionAccountUsage(providerId, options); return; }
  const source = options?.source ?? 'turn';
  claudeSubscriptionUsageReader.triggerRefresh(
    source === 'manual' ? { manual: true } : { activity: source === 'turn' },
  );
}

export function syncClaudeSubscriptionUsageForAuthChange(providerId?: string): void {
  if (providerId && providerId !== 'anthropic') { void syncSubscriptionAccountUsage(providerId); return; }
  void claudeSubscriptionUsageReader.syncForCredentialChange().catch(() => {
  });
}

async function readXaiCredentialsInfo(): Promise<{ accessToken: string } | null> {
  if (!hasGrokOAuthLogin()) return null;
  try {
    const accessToken = await getGrokAccessToken();
    return accessToken ? { accessToken } : null;
  } catch {
    return null;
  }
}

let xaiSubscriptionReaderOwner = '';
let xaiSubscriptionUsageReader: ReturnType<typeof createXaiSubscriptionUsageReader> | null = null;

function getXaiSubscriptionUsageReader() {
  const scope = activeOwnerScopeKey();
  if (xaiSubscriptionUsageReader && scope === xaiSubscriptionReaderOwner) {
    return xaiSubscriptionUsageReader;
  }
  xaiSubscriptionReaderOwner = scope;
  const current = () => !isAppSessionBoundaryPending() && activeOwnerScopeKey() === scope;
  xaiSubscriptionUsageReader = createXaiSubscriptionUsageReader({
    captureBillingRecovery: () => (current() ? captureScheduledBillingRecovery('xai') : undefined),
    readCredentials: async () => {
      if (!current()) return null;
      const credentials = await readXaiCredentialsInfo();
      return current() ? credentials : null;
    },
    fetchSnapshot: (credentials) =>
      fetchXaiSubscriptionUsageSnapshot({
        accessToken: credentials.accessToken,
        fetchFn: outboundFetch,
      }),
    recordSnapshot: async (snapshot) => {
      if (!current()) return;
      observeXaiCapacityQuota('xai', snapshot, snapshot.updatedAt ?? Date.now());
      await recordXaiSubscriptionUsageSnapshot(snapshot);
    },
    clearSnapshot: async () => {
      if (!current()) return;
      await clearXaiSubscriptionUsageSnapshot();
    },
    readCachedSnapshot: async () => (current() ? readXaiSubscriptionUsageSnapshot() : null),
    now: () => Date.now(),
    isUnauthorizedError: (err) => err instanceof XaiSubscriptionUsageUnauthorizedError,
    isRateLimitedError: (err) => err instanceof XaiSubscriptionUsageRateLimitedError,
    onRefreshError: (err) => {
      log.warn(
        'xAI subscription usage refresh failed:',
        err instanceof Error ? err.message : String(err),
      );
    },
  });
  return xaiSubscriptionUsageReader;
}

export function triggerXaiSubscriptionUsageRefresh(
  providerId?: string,
  options?: { source?: 'turn' | 'poll' | 'manual' },
): void {
  if (providerId && providerId !== 'xai') { triggerSubscriptionAccountUsage(providerId, options); return; }
  if (isAppSessionBoundaryPending()) return;
  const source = options?.source ?? 'turn';
  getXaiSubscriptionUsageReader().triggerRefresh(
    source === 'manual' ? { manual: true } : { activity: source === 'turn' },
  );
}

export async function readXaiSubscriptionUsageSnapshotForDeviceLink(providerId?: string): Promise<XaiSubscriptionUsageSnapshot | null> {
  if (!providerId || providerId === 'xai') {
    if (isAppSessionBoundaryPending()) return null;
    return getXaiSubscriptionUsageReader().read();
  }
  if (subscriptionAccountKind(providerId) !== 'xai') return null;
  return await readSubscriptionAccountUsage(providerId) as XaiSubscriptionUsageSnapshot | null;
}

export async function readClaudeSubscriptionUsageSnapshotForDeviceLink(providerId?: string, options?: { fresh?: boolean; background?: boolean }): Promise<import('../../shared/claudeSubscriptionUsage.js').ClaudeSubscriptionUsageSnapshot | null> {
  if (!providerId || providerId === 'anthropic') return claudeSubscriptionUsageReader.read(options);
  if (subscriptionAccountKind(providerId) !== 'claude') return null;
  return await readSubscriptionAccountUsage(providerId) as import('../../shared/claudeSubscriptionUsage.js').ClaudeSubscriptionUsageSnapshot | null;
}

export function syncXaiSubscriptionUsageForAuthChange(providerId?: string): Promise<void> {
  if (providerId && providerId !== 'xai') return syncSubscriptionAccountUsage(providerId);
  if (isAppSessionBoundaryPending()) return Promise.resolve();
  return getXaiSubscriptionUsageReader().syncForCredentialChange().catch(() => {
  });
}

function normalizeCodexUsageProvider(providerId?: string): string | undefined {
  if (providerId === undefined || providerId === 'openai') return undefined;
  if (!isCodexAccountProvider(providerId)) throw new Error('Unknown OpenAI account provider');
  return providerId;
}
function normalizeCodexResetProvider(providerId?: string): string | undefined {
  if (providerId && pooledCodexResetTarget(providerId)) return providerId;
  return normalizeCodexUsageProvider(providerId);
}
let codexReadersOwner = '';
const codexUsageReaders = new Map<string, ReturnType<typeof createCodexAccountUsageSnapshotReader>>();
export function readCodexAccountUsageSnapshotWithWebRefresh(
  requestedProviderId?: string,
  options?: { fresh?: boolean; activity?: boolean; manual?: boolean },
) {
  const providerId = normalizeCodexUsageProvider(requestedProviderId);
  const scope = activeOwnerScopeKey();
  if (scope !== codexReadersOwner) { codexUsageReaders.clear(); codexReadersOwner = scope; }
  const key = providerId ?? 'openai';
  const existing = codexUsageReaders.get(key);
  if (existing) return existing(options);
  const reader = createCodexAccountUsageSnapshotReader({
    readCredentials: async () => {
      const current = () => scope === activeOwnerScopeKey() && !isAppSessionBoundaryPending();
      if (!current()) throw new Error('Account scope changed');
      const credentials = await readCodexWebUsageCredentials(providerId, desktopCodexAuthAdapter);
      if (!current()) throw new Error('Account scope changed');
      return credentials;
    },
    fetchWebUsageSnapshot: fetchCodexWebUsageSnapshot,
    recordSnapshot: (snapshot) => {
      if (scope !== activeOwnerScopeKey()) return Promise.resolve();
      observeCodexProviderCapacityQuota(providerId, snapshot, snapshot.updatedAt ?? Date.now());
      return recordCodexAccountUsageSnapshot(snapshot, providerId);
    },
    reconcileCapacityAccount: (accountId, cachedAccountId) =>
      scope === activeOwnerScopeKey() && reconcileCodexProviderCapacityAccount(providerId, accountId, cachedAccountId),
    clearSnapshot: (options) => {
      if (scope !== activeOwnerScopeKey()) return Promise.resolve();
      if (!options?.preserveCapacity) clearCodexProviderCapacityQuota(providerId);
      return clearCodexAccountUsageSnapshot(providerId);
    },
    readCachedSnapshot: () => !isAppSessionBoundaryPending() && scope === activeOwnerScopeKey() ? readCodexAccountUsageSnapshot(providerId) : Promise.resolve(null),
    now: () => Date.now(),
    isUnauthorizedError: (err) => err instanceof CodexWebUsageUnauthorizedError,
    onRefreshError: (err) => {
      log.warn('codex web usage refresh failed:', err instanceof Error ? err.message : String(err));
    },
  });

  codexUsageReaders.set(key, reader);
  return reader(options);
}

export function triggerCodexAccountUsageRefresh(
  providerId?: string,
  options?: { source?: 'turn' | 'poll' | 'manual' },
): void {
  if (providerId !== undefined && providerId !== 'openai' && !isCodexAccountProvider(providerId)) {
    return;
  }
  const source = options?.source ?? 'turn';
  const readOptions = source === 'manual'
    ? { manual: true }
    : source === 'turn'
      ? { activity: true }
      : undefined;
  void readCodexAccountUsageSnapshotWithWebRefresh(providerId, readOptions).catch(() => {
  });
}

type CodexRateLimitsReader = (providerId?: string) => Promise<MobileCodexRateLimitsResult>;
let codexRateLimitsReader: CodexRateLimitsReader | null = null;

export async function readCodexRateLimitsForHost(providerId?: string): Promise<MobileCodexRateLimitsResult | null> {
  return codexRateLimitsReader ? codexRateLimitsReader(providerId) : null;
}

const resetRestoredListeners = new Set<(providerId: string) => Promise<void>>();
export function onCodexAutoResetRestored(listener: (providerId: string) => Promise<void>): () => void {
  resetRestoredListeners.add(listener);
  return () => resetRestoredListeners.delete(listener);
}

export function registerMakerUsageIpc(maker: Maker): void {
  log.info('registering maker:usage:* IPC handlers');

  const resetServices = new Map<string, ReturnType<typeof createCodexRateLimitResetService>>();
  let resetServicesOwner = '';
  function getResetService(providerId?: string) {
    providerId = normalizeCodexResetProvider(providerId);
    const scope = activeOwnerScopeKey();
    if (scope !== resetServicesOwner) { resetServices.clear(); resetServicesOwner = scope; }
    const key = providerId ?? 'openai';
    const existing = resetServices.get(key);
    if (existing) return existing;
    const assertScope = () => {
      if (isAppSessionBoundaryPending() || scope !== activeOwnerScopeKey()) throw new Error('PRECONDITION_FAILED: Account scope changed');
    };
  const nativeTarget: Parameters<typeof withDetachedDefaultCodexHome>[0] = {
    readRateLimits: async () => {
      assertScope();
      const read = () => maker.readAgentAccountRateLimits('codex', providerId);
      const result = providerId ? await read()
        : await desktopCodexAuthAdapter.verifyRecoveryWithAccountRpc(read);
      assertScope();
      return result;
    },
    consumeResetCredit: async (params) => { assertScope(); const result = await maker.consumeAgentAccountRateLimitResetCredit('codex', params, providerId); assertScope(); return result; },
    readAccountIdentity: async () => {
      assertScope();
      const state = await desktopCodexAuthAdapter.getState({ providerId });
      assertScope();
      const accountId =
        state.authSource === 'oauth' ? await desktopCodexAuthAdapter.getAccountId(providerId) : null;
      const identity =
        state.authSource === 'oauth' && state.identity?.includes('@') ? state.identity : null;
      assertScope();
      return { email: identity, accountId };
    },
    recordRateLimitSnapshot: (snapshot) => {
      if (scope !== activeOwnerScopeKey()) return Promise.resolve();
      if (snapshot && typeof snapshot === 'object') {
        const typed = snapshot as Parameters<typeof observeCodexProviderCapacityQuota>[1] & { updatedAt?: number };
        observeCodexProviderCapacityQuota(providerId, typed, typed.updatedAt ?? Date.now());
      }
      return recordCodexAccountUsageSnapshot(snapshot, providerId);
    },
  };
  const service = createCodexRateLimitResetService(pooledCodexResetTarget(key)
    ?? (providerId ? nativeTarget : withDetachedDefaultCodexHome(nativeTarget, assertScope)));

    resetServices.set(key, service);
    return service;
  }

  async function accountKeyFor(providerId?: string): Promise<string> {
    const scope = activeOwnerScopeKey();
    const id = normalizeCodexResetProvider(providerId);
    const pooled = id && pooledCodexResetTarget(id);
    if (pooled) {
      const identity = await pooled.readAccountIdentity();
      return codexResetAccountKey(identity.email, identity.accountId);
    }
    const defaultHome = id ? null : await detachedDefaultCodexHome();
    if (defaultHome) {
      const identity = await readDefaultCodexHomeIdentity(defaultHome, async () => {
        if (await detachedDefaultCodexHome() !== defaultHome
          || scope !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) throw new Error('Account scope changed');
      });
      return codexResetAccountKey(identity.email, identity.accountId);
    }
    const state = await desktopCodexAuthAdapter.getState({ providerId: id });
    const accountId = state.authSource === 'oauth' ? await desktopCodexAuthAdapter.getAccountId(id) : null;
    if (scope !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) throw new Error('Account scope changed');
    return codexResetAccountKey(state.authSource === 'oauth' ? state.identity ?? null : null, accountId);
  }

  const readCodexRateLimits = async (providerId?: string, automatic = false): Promise<MobileCodexRateLimitsResult> => {
    const scope = activeOwnerScopeKey();
    const accountKey = await accountKeyFor(providerId);
    const service = getResetService(providerId);
    const result = await service.read(automatic);
    if (scope !== activeOwnerScopeKey()) throw new Error('PRECONDITION_FAILED: Account scope changed');
    if (accountKey !== await accountKeyFor(providerId)) throw new Error('ChatGPT account changed');
    return { ...result, providerId: providerId ?? 'openai', autoUse: codexResetAutoUseStore.read(providerId ?? 'openai', accountKey) };
  };
  codexRateLimitsReader = readCodexRateLimits;

  const selfRefreshingProviders = new Map<string, number>();
  const withSelfRefresh = async (providerId: string, fn: () => Promise<void>) => {
    selfRefreshingProviders.set(providerId, (selfRefreshingProviders.get(providerId) ?? 0) + 1);
    try {
      await fn();
    } finally {
      const remaining = (selfRefreshingProviders.get(providerId) ?? 1) - 1;
      if (remaining > 0) selfRefreshingProviders.set(providerId, remaining);
      else selfRefreshingProviders.delete(providerId);
    }
  };
  const automatic = new CodexResetAutoUse({
    scope: activeOwnerScopeKey, now: Date.now, read: providerId => readCodexRateLimits(providerId, true),
    authorized: (providerId, snapshot) => {
      if (isAppSessionBoundaryPending() || !snapshot.autoUse?.accountKey) return false;
      const current = codexResetAutoUseStore.read(providerId, snapshot.autoUse.accountKey);
      return current.settings.enabled && JSON.stringify(current.settings) === JSON.stringify(snapshot.autoUse.settings);
    },
    consume: (providerId, key, authorized) => getResetService(providerId).consume(key, authorized),
    record: (providerId, snapshot, at) => codexResetAutoUseStore.record(providerId, snapshot.autoUse!.accountKey, at),
    refreshWeb: async (providerId, options) => {
      await withSelfRefresh(providerId, async () => {
        const pooled = pooledCodexResetTarget(providerId);
        if (pooled) await pooled.refresh({ announceReset: options?.redeemed === true });
        else await readCodexAccountUsageSnapshotWithWebRefresh(providerId, { fresh: true });
      });
    },
    restored: async (providerId) => {
      for (const listener of resetRestoredListeners) await listener(providerId);
    },
    warn: (info) => {
      if (!info) {
        log.warn('Codex automatic reset check could not complete');
        return;
      }
      log.warn('Codex automatic reset check could not complete', {
        providerKind: info.providerId.startsWith('openai-account:')
          ? 'pooled'
          : info.providerId === 'openai'
            ? 'default'
            : 'legacy',
        stage: info.stage,
        category: info.category,
        failures: info.failures,
        backoffMs: info.backoffMs,
      });
    },
  });
  const checkProvider = (providerId: string) => {
    if (isAppSessionBoundaryPending()) return;
    if (codexPoolResetAccountGone(providerId)) {
      log.info('dropping stale Codex auto-reset rule for a deleted pool account', { providerId });
      codexResetAutoUseStore.remove(providerId)
        .then(() => automatic.resetFailureBackoff(providerId))
        .catch(() => { });
      return;
    }
    void automatic.check(providerId);
  };
  const checkEnabled = () => {
    if (isAppSessionBoundaryPending()) return;
    for (const providerId of codexResetAutoUseStore.providers()) {
      checkProvider(providerId);
    }
  };
  const timer = setInterval(checkEnabled, 60_000);
  timer.unref();
  const unobserve = observeUsageChanges(kind => { if (kind === 'codex') checkEnabled(); });
  const unobservePool = onSubscriptionAccountsChanged((provider, resetAccountId, change) => {
    const action = resolveCodexAutoUseAccountChangeAction(
      provider,
      resetAccountId,
      change,
      codexResetProviderIdForAccount,
    );
    if (action.kind === 'ignore') return;
    if (action.kind === 'reset-provider') {
      if (selfRefreshingProviders.has(action.providerId)) return;
      automatic.resetFailureBackoff(action.providerId);
      if (codexResetAutoUseStore.providers().includes(action.providerId)) {
        checkProvider(action.providerId);
      }
      return;
    }
    automatic.resetFailureBackoff();
  });
  const onResume = () => {
    automatic.resetFailureBackoff();
    checkEnabled();
  };
  const stopResume = onPowerMonitorEvent('resume', onResume);
  onQuit('maker-usage', () => {
    clearInterval(timer);
    unobserve();
    unobservePool();
    stopResume();
    flushSubscriptionCapacityStore();
  });
  checkEnabled();

  const usageTaskDeltaCache = createUsageTaskDeltaCache();
  setSubscriptionAccountUsageBroadcaster(broadcastSubscriptionAccountUsage, clearXaiRateLimitSnapshot);
  registerMakerUsageHandlers(cloudManagementProviderRegistry(createElectronIpcHandlerRegistry()), {
    readAgentTodayUsage,
    readCodexAccountUsageSnapshot: readCodexAccountUsageSnapshotWithWebRefresh,
    readCodexRateLimits,
    setCodexResetAutoUse: async (patch, expectedAccountKey, providerId = 'openai') => {
      const scope = activeOwnerScopeKey();
      const key = await accountKeyFor(providerId);
      if (!key || key !== expectedAccountKey) throw new Error('PRECONDITION_FAILED: ChatGPT account changed');
      if (patch !== null) parseCodexResetAutoUse({ ...codexResetAutoUseStore.read(providerId, key).settings, ...patch });
      await codexResetAutoUseStore.write(providerId, key, patch as Partial<CodexResetAutoUseSettings> | null);
      if (scope !== activeOwnerScopeKey() || key !== await accountKeyFor(providerId)) throw new Error('PRECONDITION_FAILED: Account changed');
      automatic.resetFailureBackoff(providerId);
      checkEnabled();
      return readCodexRateLimits(providerId);
    },
    consumeCodexRateLimitReset: async (key, providerId) => {
      const scope = activeOwnerScopeKey();
      const accountKey = await accountKeyFor(providerId);
      const result = await getResetService(providerId).consume(key);
      if (scope !== activeOwnerScopeKey()) throw new Error('PRECONDITION_FAILED: Account scope changed');
      if (accountKey !== await accountKeyFor(providerId)) throw new Error('PRECONDITION_FAILED: ChatGPT account changed');
      if (scope !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) throw new Error('PRECONDITION_FAILED: Account scope changed');
      if (result.outcome === 'reset' || result.outcome === 'alreadyRedeemed') {
        void refreshCodexSubscriptionAccountAfterReset(providerId).catch(() => {
          log.warn('Codex account quota refresh after reset could not complete');
        });
      }
      return { ...result, providerId: providerId ?? 'openai',
        rateLimits: result.rateLimits ? { ...result.rateLimits, providerId: providerId ?? 'openai',
          autoUse: codexResetAutoUseStore.read(providerId ?? 'openai', accountKey) } : null };
    },
    readClaudeSubscriptionUsageSnapshot: readClaudeSubscriptionUsageSnapshotForDeviceLink,
    readXaiSubscriptionUsageSnapshot: readXaiSubscriptionUsageSnapshotForDeviceLink,
    assertTrustedSender: (event) => {
      assertTrustedAppRendererEvent(event as Parameters<typeof assertTrustedAppRendererEvent>[0]);
    },
    readClaudeAccountUsageSnapshot,
  readClaudeAccountQuotaClear,
    triggerClaudeAccountUsageRefresh,
    readModelPricing: getGatewayModelPricing,
    readReferenceModelPricing: getDisplayReferenceModelPricing,
    readUsageHistory,
    emptyUsageHistory: emptyUsageHistoryPayload,
    readSubscriptionCapacity: (query) => readSubscriptionCapacityForTarget(query),
    readUsageDeviceRows: (request) =>
      readUsageDeviceRows(
        {
          getAllSpendDays,
          getModelUsageSince,
          getProviderYears: currentProviderYears,
          getSessionUsageSince,
          remoteVisibleTaskIds: async (ids) => {
            const access = await readRemoteBotSessionAccessBatch(ids, 'session');
            return new Set(ids.filter((id) => (access.get(id) ?? 'hidden') !== 'hidden'));
          },
          todayKey: () => localDayKey(),
          taskDeltaCache: usageTaskDeltaCache,
          scopeKey: activeOwnerScopeKey,
        },
        request,
      ),
  });

  configurePeerUsageSync(withPeerUsageAccessGate(() =>
    requireAppCapability('canUseDeviceLink', 'Device Link requires a Cindy account.'), {
    userId: getCurrentDbClientUserId,
    selfDeviceId: getSelfDeviceId,
    listDevices: () => handleListDevices(deviceDirectoryDeps()),
    invoke: (deviceId, channel, args) => remoteBackgroundInvoke(deviceId, channel, args),
    readCache: (userId) => readPeerUsageCacheFile(peerUsageCacheFilePath(app.getPath('userData'), userId)),
    writeCache: (userId, contents) =>
      writePeerUsageCacheFile(peerUsageCacheFilePath(app.getPath('userData'), userId), contents),
    now: () => Date.now(),
  }));

  setClaudeRateLimitInfoListener((info, account, longLivedTokenVersion) => {
    if (account) { observeSubscriptionAccountUsage(account, info, { claudeTokenVersion: longLivedTokenVersion }); return; }
    if (!hasClaudeNativeLogin()) return;
    const snapshot = parseClaudeSdkRateLimitInfo(info, Date.now());
    if (!snapshot) return;
    claudeSubscriptionUsageReader.markActivity();
    const fingerprint = currentClaudeAccountFingerprint();
    const subscriptionType = peekClaudeCliLoginStatus()?.subscriptionType;
    const planTier = peekClaudeCliLoginStatus()?.planTier;
    const planDisplayName = peekClaudeCliLoginStatus()?.planDisplayName ?? null;
    const fullSnapshot = {
      ...snapshot,
      ...(fingerprint ? { accountFingerprint: fingerprint } : {}),
      ...(subscriptionType ? { subscriptionType } : {}),
      ...(planTier ? { planTier } : {}),
      planDisplayName,
    };
    observeClaudeCapacityQuota('default', fullSnapshot, fullSnapshot.updatedAt ?? Date.now());
    void recordClaudeSubscriptionUsageSnapshot(fullSnapshot);
  });

  log.info('maker usage IPC handlers registered');
}
