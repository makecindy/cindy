/**
 * Shared Host usage service consumed by BOTH the local Desktop client IPC route
 * (`apps/host/src/ipc-bindings/maker-usage.ts`) and Device Link remote invoke
 * (`apps/host/src/device-link-usage-plugins.ts`).
 *
 * Keeping one owner-scoped instance in `main.ts` ensures:
 * - local client mode works even when Device Link is disabled;
 * - Codex rate-limit reset idempotency offers and `usage:device-rows` task-delta
 *   caches are shared cleanly across local and remote callers without duplication.
 */

import path from 'node:path';
import type {
  AgentKind,
  AccountRateLimitsResponse,
  ConsumeAccountRateLimitResetCreditParams,
  ConsumeAccountRateLimitResetCreditResponse,
} from '@cindy/maker-core';
import type { Catalog } from '@cindy/model-providers';
import type {
  MobileCodexRateLimitAccount,
  MobileCodexRateLimitResetResult,
  MobileCodexRateLimitsResult,
} from '@cindy/maker-shared/device-link-contract';
import type { SubscriptionCapacityEstimate } from '@cindy/maker-shared/subscription-capacity';
import { CLAUDE_QUOTA_STATE_READ, type ClaudeQuotaClear } from '../../../desktop/src/shared/claudeQuotaState.js';
import type { ClaudeSubscriptionUsageSnapshot } from '../../../desktop/src/shared/claudeSubscriptionUsage.js';
import type { XaiSubscriptionUsageSnapshot } from '../../../desktop/src/shared/xaiSubscriptionUsage.js';
import { SUBSCRIPTION_ACCOUNTS_CHANGED } from '../../../desktop/src/shared/subscriptionAccounts.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientUserId } from '../../../desktop/src/main/localDb/client/current.js';
import { getAllSpendDays, localDayKey } from '../../../desktop/src/main/localDb/dailySpend.js';
import { getModelUsageSince } from '../../../desktop/src/main/localDb/dailyModelUsage.js';
import { getSessionUsageSince, getUsageTaskMeta } from '../../../desktop/src/main/localDb/dailySessionUsage.js';
import { readRemoteBotSessionAccessBatch } from '../../../desktop/src/main/localDb/ipc/botRemoteSessionAccess.js';
import { getActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { codexAccountDisplayKey } from '../../../desktop/src/main/maker-host/codex-auth-identity.js';
import { readCodexLocalAuthState } from '../../../desktop/src/main/maker-host/codex-local-auth-state.js';
import {
  providerGroupCodexUsageFromReads,
  providerGroupCodexUsageSnapshot,
} from '../../../desktop/src/main/provider-group/usage.js';
import {
  accountDirectory,
  readLegacyCodexProviderId,
  readPool,
} from '../../../desktop/src/main/subscription-accounts/store.js';
import {
  accountProviderId,
  resolveSubscriptionPoolProvider,
} from '../../../desktop/src/main/subscription-accounts/placement.js';
import {
  readStoredAccountUsage,
  writeStoredAccountUsage,
} from '../../../desktop/src/main/usage/accountUsageStorage.js';
import type { ClaudeAccountUsageSnapshot } from '../../../desktop/src/main/usage/organizationAccountUsageCore.js';
import {
  CodexRateLimitResetRejectedError,
  createCodexRateLimitResetService,
  type CodexRateLimitAccountIdentity,
} from '../../../desktop/src/main/usage/codexRateLimitReset.js';
import { codexResetAccountKey } from '../../../desktop/src/main/usage/codexResetAutoUseStore.js';
import type { ModelPricingMap } from '../../../desktop/src/main/usage/modelPricingCore.js';
import {
  getReferenceModelPricing,
  readModelPriceOverridesSnapshot,
} from '../../../desktop/src/main/usage/referenceModelPricingCore.js';
import { readSubscriptionCapacityForTarget } from '../../../desktop/src/main/usage/subscriptionCapacityQuota.js';
import {
  createUsageTaskDeltaCache,
  parseUsageDeviceRowsRequest,
  readUsageDeviceRows,
  type UsageDeviceRowsResponse,
} from '../../../desktop/src/main/usage/usageDeviceRows.js';
import type { PeerUsageSync } from '../../../desktop/src/main/usage/peerUsageSync.js';
import {
  createCachedUsageHistoryReader,
  localTaskUsage,
  type UsageHistoryPayload,
  type UsageHistoryReadOptions,
} from '../../../desktop/src/main/usage/usageHistoryCore.js';
import {
  readAgentTodayUsage,
  readClaudeSubscriptionUsageSnapshot,
  readCodexAccountUsageSnapshot,
  readXaiSubscriptionUsageSnapshot,
  recordCodexAccountUsageSnapshot,
  type AgentTodayUsage,
  type RateLimitSnapshot,
} from '../../../desktop/src/main/usageBroadcasterCore.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { requireString, throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

const log = createLogger('host-usage-service');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CODEX_RESET_AUTO_USE_KEYS = new Set(['enabled', 'lowQuota', 'minimumDays', 'expiring', 'expiryMinutes']);
export const CODEX_POOL_RESET_PREFIX = 'openai-account:';

/**
 * Resolve `openai-account:<accountId>` strictly against the current owner's saved OpenAI
 * subscription pool. Never accepts caller-supplied paths and never falls back to default.
 */
export function resolveHostPooledCodexResetAccount(
  providerId: string,
): { accountId: string; directory: string } | null {
  if (!providerId.startsWith(CODEX_POOL_RESET_PREFIX)) return null;
  const accountId = providerId.slice(CODEX_POOL_RESET_PREFIX.length);
  if (!accountId || accountId === 'default') {
    throwIpcError('PRECONDITION_FAILED', 'Subscription account unavailable');
  }
  if (readLegacyCodexProviderId(accountId)) {
    throwIpcError('PRECONDITION_FAILED', 'Use the original account connection');
  }
  const pool = readPool('openai');
  const placedProvider = accountProviderId('openai', accountId);
  const disconnected = placedProvider === 'openai' && Boolean(pool?.disconnected);
  if (!pool || disconnected || !pool.accounts.some(account => account.id === accountId)) {
    throwIpcError('PRECONDITION_FAILED', 'Subscription account unavailable');
  }
  let directory: string;
  try {
    directory = accountDirectory('openai', accountId);
  } catch {
    throwIpcError('PRECONDITION_FAILED', 'Subscription account unavailable');
  }
  return { accountId, directory };
}

/**
 * Auth-adapter `getState` helper for `openai-account:<accountId>` (used by Host's
 * `createCodexLocalCliAuth` so Codex preflight checks resolve the exact same pool member
 * directory as `getAuthEnv` and `readHostCodexAccountIdentity`).
 */
export async function resolveHostPooledCodexAuthState(providerId: string) {
  try {
    const resolved = resolveHostPooledCodexResetAccount(providerId);
    if (!resolved) return { authenticated: false as const, errorReason: 'not_connected' };
    return await readCodexLocalAuthState(resolved.directory);
  } catch {
    return { authenticated: false as const, errorReason: 'not_connected' };
  }
}

/** Auth-adapter `getAuthEnv` helper for `openai-account:<accountId>`. */
export function resolveHostPooledCodexAuthEnv(providerId: string): { CODEX_HOME: string } {
  const resolved = resolveHostPooledCodexResetAccount(providerId);
  if (!resolved) throwIpcError('PRECONDITION_FAILED', 'Subscription account unavailable');
  return { CODEX_HOME: resolved.directory };
}

export interface HostCodexRateLimitsPorts {
  readRateLimits(providerId?: string): Promise<AccountRateLimitsResponse>;
  consumeResetCredit(
    params: ConsumeAccountRateLimitResetCreditParams,
    providerId?: string,
  ): Promise<ConsumeAccountRateLimitResetCreditResponse>;
  readAccountIdentity(providerId?: string): Promise<CodexRateLimitAccountIdentity>;
  isOpenAiSubscriptionProviderId?(providerId: string): boolean;
}

export interface HostUsagePorts {
  readApiKey?(): string | null;
  readClaudeAccountUsageSnapshot?(): ClaudeAccountUsageSnapshot | null;
  readClaudeAccountQuotaClear?(): ClaudeQuotaClear | null;
  triggerClaudeAccountUsageRefresh?(force: boolean): Promise<void>;
  readClaudeSubscriptionUsageSnapshot?(
    providerId?: string,
    options?: { fresh?: boolean },
  ): Promise<ClaudeSubscriptionUsageSnapshot | null>;
  readXaiSubscriptionUsageSnapshot?(
    providerId?: string,
    options?: { fresh?: boolean },
  ): Promise<XaiSubscriptionUsageSnapshot | null>;
  codexRateLimits?: HostCodexRateLimitsPorts;
  readGatewayModelPricing?(): Promise<ModelPricingMap | null>;
  readReferenceModelPricing?(): ModelPricingMap;
  isModelPricingRefreshInFlight?(): boolean;
  getUsageCatalog?(): Catalog;
  readSelfDeviceId?(): string | null;
  getPeerUsageSync?(): PeerUsageSync | null;
  profileDir?: string;
  getUserId?(): string | null;
  readAllSpendDays?: typeof getAllSpendDays;
  readModelUsageSince?: typeof getModelUsageSince;
  readSessionUsageSince?: typeof getSessionUsageSince;
  readUsageTaskMeta?: typeof getUsageTaskMeta;
}

export interface HostUsageServiceArgs {
  current(): boolean;
  assertCurrent(): void;
  refuseWhileHeld(): void;
  isProfileHeld(): boolean;
  emitScoped(channel: string, payload: unknown): void;
  usage?: HostUsagePorts;
  readSubscriptionPoolUsage?(
    providerId: string,
  ): Promise<{ claudeUsage?: ClaudeSubscriptionUsageSnapshot | null } | null | undefined>;
}

export type HostUsageAccountResult =
  | (RateLimitSnapshot & { providerId?: string })
  | ClaudeAccountUsageSnapshot
  | ClaudeQuotaClear
  | null;

export interface HostUsageService {
  readApiKeyPresent(): { present: boolean };
  readToday(agentKind: unknown): Promise<AgentTodayUsage>;
  readAccount(agentKind: unknown, providerId?: unknown): Promise<HostUsageAccountResult>;
  readDeviceRows(request: unknown): Promise<UsageDeviceRowsResponse>;
  readCodexRateLimits(providerId?: unknown): Promise<MobileCodexRateLimitsResult>;
  consumeCodexRateLimitReset(
    idempotencyKey: unknown,
    providerId?: unknown,
    assertExtraAuthorized?: () => void,
  ): Promise<MobileCodexRateLimitResetResult>;
  setCodexResetAutoUse(
    patch: unknown,
    accountKey: unknown,
    providerId?: unknown,
  ): Promise<MobileCodexRateLimitsResult>;
  readClaudeSubscription(
    providerId?: unknown,
    options?: { fresh?: boolean },
  ): Promise<ClaudeSubscriptionUsageSnapshot | null>;
  readXaiSubscription(
    providerId?: unknown,
    options?: { fresh?: boolean },
  ): Promise<XaiSubscriptionUsageSnapshot | null>;
  readUsageHistory(opts?: unknown): Promise<UsageHistoryPayload>;
  readSubscriptionCapacity(query?: unknown): SubscriptionCapacityEstimate[];
}

function maskCodexEmail(email: string | null): string | null {
  if (!email) return null;
  const at = email.indexOf('@');
  if (at <= 0 || at === email.length - 1) return null;
  const local = email.slice(0, at);
  return `${local.slice(0, Math.min(2, local.length))}***${email.slice(at)}`;
}

function maskCodexAccountId(accountId: string | null): string | null {
  if (!accountId) return null;
  return `…${accountId.slice(-6)}`;
}

function buildReadOnlyHeldCodexRateLimits(
  providerId: string,
  identity: CodexRateLimitAccountIdentity,
  cached: unknown,
): MobileCodexRateLimitsResult {
  const projected = providerGroupCodexUsageSnapshot(cached);
  const buckets = projected?.appServerBuckets ?? null;
  const general = buckets?.codex ?? buckets?.__default__ ?? projected?.webSnapshot ?? null;
  const rawPlanType = cached && typeof cached === 'object' && typeof (cached as { planType?: unknown }).planType === 'string'
    ? (cached as { planType: string }).planType
    : null;
  const planType = general?.planType ?? rawPlanType ?? null;
  const account: MobileCodexRateLimitAccount = {
    email: maskCodexEmail(identity.email),
    accountId: maskCodexAccountId(identity.accountId),
    planType,
  };
  const toDisplayWindow = (w: { usedPercent?: number | null; windowMinutes?: number | null; resetsAt?: number | null } | null | undefined) => (
    w
      ? {
          usedPercent: typeof w.usedPercent === 'number' ? w.usedPercent : 0,
          windowMinutes: w.windowMinutes ?? null,
          resetsAt: w.resetsAt ?? null,
        }
      : null
  );
  const toDisplaySnapshot = (bucket: NonNullable<typeof general>) => ({
    limitId: bucket.limitId ?? null,
    limitName: bucket.limitName ?? null,
    primary: toDisplayWindow(bucket.primary),
    secondary: toDisplayWindow(bucket.secondary),
    planType: bucket.planType ?? null,
  });
  return {
    providerId,
    account,
    rateLimits: general
      ? toDisplaySnapshot(general)
      : { limitId: null, limitName: null, primary: null, secondary: null, planType },
    rateLimitsByLimitId: buckets
      ? Object.fromEntries(Object.entries(buckets).map(([k, v]) => [k, toDisplaySnapshot(v)]))
      : null,
    rateLimitResetCredits: null,
    resetOffer: null,
  };
}

function parseUsageHistoryReadOptions(opts: unknown): UsageHistoryReadOptions | undefined {
  const raw = (opts ?? {}) as {
    days?: unknown;
    modelDays?: unknown;
    device?: unknown;
    currency?: unknown;
    includeTasks?: unknown;
    forceRefresh?: unknown;
  };
  const days =
    raw.days === 'all'
      ? ('all' as const)
      : typeof raw.days === 'number' && Number.isFinite(raw.days)
        ? raw.days
        : undefined;
  const modelDays =
    raw.modelDays === 'all'
      ? ('all' as const)
      : typeof raw.modelDays === 'number' && Number.isFinite(raw.modelDays)
        ? raw.modelDays
        : undefined;
  const forceRefresh = raw.forceRefresh === true;
  const device =
    raw.device === 'all' || raw.device === 'local'
      ? raw.device
      : typeof raw.device === 'string' && raw.device.length > 0 && raw.device.length <= 128
        ? raw.device
        : undefined;
  const readOpts: UsageHistoryReadOptions = {
    ...(raw.currency === 'USD' || raw.currency === 'CNY' ? { currency: raw.currency } : {}),
    ...(days === undefined ? {} : { days }),
    ...(modelDays === undefined ? {} : { modelDays }),
    ...(device === undefined ? {} : { device }),
    ...(raw.includeTasks === true ? { includeTasks: true } : {}),
    ...(forceRefresh ? { forceRefresh: true } : {}),
  };
  return Object.keys(readOpts).length === 0 ? undefined : readOpts;
}

export function createHostUsageService(args: HostUsageServiceArgs): HostUsageService {
  const { current, assertCurrent, refuseWhileHeld, isProfileHeld, emitScoped } = args;
  const usagePorts = args.usage;
  const usageTaskDeltaCache = createUsageTaskDeltaCache();
  const resetServices = new Map<string, ReturnType<typeof createCodexRateLimitResetService>>();
  let resetServicesOwner = '';

  const normalizeCodexProvider = (providerId?: string): string | undefined => {
    if (providerId === undefined || providerId === 'openai') return undefined;
    if (providerId.startsWith(CODEX_POOL_RESET_PREFIX)) {
      resolveHostPooledCodexResetAccount(providerId);
      return providerId;
    }
    if (
      usagePorts?.codexRateLimits?.isOpenAiSubscriptionProviderId
      && !usagePorts.codexRateLimits.isOpenAiSubscriptionProviderId(providerId)
    ) {
      throwIpcError('INVALID_PARAMS', 'Unknown OpenAI account provider');
    }
    return providerId;
  };

  const getResetService = (rawProviderId?: string) => {
    const codexPorts = usagePorts?.codexRateLimits;
    if (!codexPorts) throwIpcError('PRECONDITION_FAILED', 'Codex rate limits are unavailable');
    const providerId = normalizeCodexProvider(rawProviderId);
    const isPooledAccount = Boolean(providerId?.startsWith(CODEX_POOL_RESET_PREFIX));
    const scope = activeOwnerScopeKey();
    if (scope !== resetServicesOwner) {
      resetServices.clear();
      resetServicesOwner = scope;
    }
    const key = providerId ?? 'openai';
    const existing = resetServices.get(key);
    if (existing) return existing;
    const assertScope = () => {
      if (!current() || isAppSessionBoundaryPending() || scope !== activeOwnerScopeKey()) {
        throwIpcError('PRECONDITION_FAILED', 'Account scope changed');
      }
      if (isPooledAccount) {
        resolveHostPooledCodexResetAccount(providerId!);
      }
    };
    const service = createCodexRateLimitResetService({
      readRateLimits: async () => {
        assertScope();
        const result = await codexPorts.readRateLimits(providerId);
        assertScope();
        return result;
      },
      consumeResetCredit: async (params) => {
        assertScope();
        refuseWhileHeld();
        const result = await codexPorts.consumeResetCredit(params, providerId);
        assertScope();
        return result;
      },
      readAccountIdentity: async () => {
        assertScope();
        const identity = await codexPorts.readAccountIdentity(providerId);
        assertScope();
        return identity;
      },
      // Coexistence plan A: never write shared SQLite while a desktop holds this profile
      // (even if the hold began mid-flight). Pooled accounts keep their own table (Desktop parity).
      recordRateLimitSnapshot: (snapshot) =>
        !isPooledAccount && scope === activeOwnerScopeKey() && current() && !isProfileHeld()
          ? recordCodexAccountUsageSnapshot(snapshot, providerId)
          : Promise.resolve(),
    });
    resetServices.set(key, service);
    return service;
  };

  const accountIdentityFor = async (providerId?: string): Promise<CodexRateLimitAccountIdentity> => {
    const codexPorts = usagePorts?.codexRateLimits;
    if (!codexPorts) return { email: null, accountId: null };
    const scope = activeOwnerScopeKey();
    const id = normalizeCodexProvider(providerId);
    const identity = await codexPorts.readAccountIdentity(id);
    if (!current() || scope !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) {
      throwIpcError('PRECONDITION_FAILED', 'Account scope changed');
    }
    return identity;
  };

  const accountKeyFor = async (providerId?: string): Promise<string> => {
    const { email, accountId } = await accountIdentityFor(providerId);
    return codexResetAccountKey(email, accountId);
  };

  const persistPooledCodexRateLimits = async (
    providerId: string,
    rateLimits: unknown,
    identity: CodexRateLimitAccountIdentity,
    scope: string,
  ): Promise<string | null> => {
    const stillCurrent = () =>
      current() && scope === activeOwnerScopeKey() && !isAppSessionBoundaryPending() && !isProfileHeld();
    if (!stillCurrent() || !identity.email || !identity.accountId) return null;
    const accountFingerprint = codexAccountDisplayKey(identity.email, identity.accountId);
    if (!accountFingerprint) return null;
    const pooled = resolveHostPooledCodexResetAccount(providerId);
    if (!pooled) return null;
    const now = Date.now();
    const projected = providerGroupCodexUsageFromReads(null, rateLimits, now);
    if (!projected) return null;
    await writeStoredAccountUsage('openai', pooled.accountId, {
      ...projected, accountFingerprint, updatedAt: now,
    }, stillCurrent);
    return stillCurrent() ? pooled.accountId : null;
  };

  const readCodexRateLimitsImpl = async (providerId?: string): Promise<MobileCodexRateLimitsResult> => {
    const scope = activeOwnerScopeKey();
    const normalizedId = normalizeCodexProvider(providerId);
    // Coexistence plan A: while held, answer strictly from read-only cache without issuing
    // app-server RPCs or writing account_usage_snapshots to shared SQLite.
    if (isProfileHeld()) {
      const codexPorts = usagePorts?.codexRateLimits;
      const identity: CodexRateLimitAccountIdentity = codexPorts
        ? await codexPorts.readAccountIdentity(normalizedId)
        : { email: null, accountId: null };
      if (!current() || scope !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) {
        throwIpcError('PRECONDITION_FAILED', 'Account scope changed');
      }
      const pooled = normalizedId?.startsWith(CODEX_POOL_RESET_PREFIX)
        ? resolveHostPooledCodexResetAccount(normalizedId)
        : null;
      const cached = pooled
        ? await readStoredAccountUsage('openai', pooled.accountId).catch(() => null)
        : null;
      const accountFingerprint = identity.email && identity.accountId
        ? codexAccountDisplayKey(identity.email, identity.accountId)
        : undefined;
      const snapshot = pooled
        ? (cached?.accountFingerprint && cached.accountFingerprint !== accountFingerprint ? null : cached)
        : await readCodexAccountUsageSnapshot(normalizedId);
      if (!current() || scope !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) {
        throwIpcError('PRECONDITION_FAILED', 'Account scope changed');
      }
      return buildReadOnlyHeldCodexRateLimits(providerId ?? 'openai', identity, snapshot);
    }
    const accountKey = await accountKeyFor(providerId);
    const service = getResetService(providerId);
    const result = await service.read(false);
    if (!current() || scope !== activeOwnerScopeKey()) throwIpcError('PRECONDITION_FAILED', 'Account scope changed');
    const identity = await accountIdentityFor(providerId);
    if (accountKey !== codexResetAccountKey(identity.email, identity.accountId)) {
      throwIpcError('PRECONDITION_FAILED', 'ChatGPT account changed');
    }
    if (normalizedId?.startsWith(CODEX_POOL_RESET_PREFIX)) {
      try {
        await persistPooledCodexRateLimits(normalizedId, result, identity, scope);
      } catch (error) {
        log.warn('pooled Codex rate limit snapshot persist failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return {
      ...result,
      providerId: providerId ?? 'openai',
    };
  };

  const cachedUsageHistory = createCachedUsageHistoryReader({
    historyDeps: {
      getUsageCatalog: () => usagePorts?.getUsageCatalog?.() ?? getActiveCatalog(),
      getAllSpendDays: () => (usagePorts?.readAllSpendDays ?? getAllSpendDays)(),
      getModelUsageSince: (sinceDayKey) => (usagePorts?.readModelUsageSince ?? getModelUsageSince)(sinceDayKey),
      getTaskUsageSince: async (sinceDayKey) =>
        localTaskUsage(await (usagePorts?.readSessionUsageSince ?? getSessionUsageSince)(sinceDayKey)),
      getGatewayModelPricing: () => usagePorts?.readGatewayModelPricing?.() ?? Promise.resolve(null),
      getReferenceModelPricing: () => usagePorts?.readReferenceModelPricing?.() ?? getReferenceModelPricing(),
      getModelPriceOverridesSnapshot: readModelPriceOverridesSnapshot,
      isModelPricingRefreshInFlight: () => usagePorts?.isModelPricingRefreshInFlight?.() ?? false,
      todayKey: () => localDayKey(),
    },
    getUserId: () => usagePorts?.getUserId?.() ?? getCurrentDbClientUserId(),
    getUsageTaskMeta: () => (usagePorts?.readUsageTaskMeta ?? getUsageTaskMeta)(),
    getPeerUsageSync: () => usagePorts?.getPeerUsageSync?.() ?? null,
    getSelfDeviceId: () => usagePorts?.readSelfDeviceId?.() ?? null,
    diskCachePath: () =>
      usagePorts?.profileDir ? path.join(usagePorts.profileDir, 'cache', 'usage-history.json') : null,
    canWriteDiskCache: () => !isProfileHeld(),
    isOwnerCurrent: () => current() && !isAppSessionBoundaryPending(),
    log,
  });

  return {
    readApiKeyPresent() {
      assertCurrent();
      return { present: Boolean(usagePorts?.readApiKey?.()) };
    },

    async readToday(agentKind: unknown): Promise<AgentTodayUsage> {
      assertCurrent();
      const kind = requireString(agentKind, 'agentKind') as AgentKind;
      const result = await readAgentTodayUsage(kind);
      assertCurrent();
      return result;
    },

    async readAccount(agentKind: unknown, providerId?: unknown): Promise<HostUsageAccountResult> {
      assertCurrent();
      const kind = requireString(agentKind, 'agentKind');
      if (kind === 'codex') {
        const id = providerId === undefined ? undefined : requireString(providerId, 'providerId');
        const snapshot = await readCodexAccountUsageSnapshot(id);
        assertCurrent();
        return snapshot && id && id !== 'openai' ? { ...snapshot, providerId: id } : snapshot;
      }
      if (kind === 'claude-code') {
        if (usagePorts?.triggerClaudeAccountUsageRefresh) {
          const cached = usagePorts.readClaudeAccountUsageSnapshot?.() ?? null;
          const clear = usagePorts.readClaudeAccountQuotaClear?.() ?? null;
          await usagePorts.triggerClaudeAccountUsageRefresh(
            cached === null && clear?.quotaState !== 'unlimited',
          );
          assertCurrent();
        }
        const snapshot = usagePorts?.readClaudeAccountUsageSnapshot?.() ?? null;
        return snapshot
          ?? (providerId === CLAUDE_QUOTA_STATE_READ ? usagePorts?.readClaudeAccountQuotaClear?.() ?? null : null);
      }
      return null;
    },

    async readDeviceRows(request: unknown): Promise<UsageDeviceRowsResponse> {
      assertCurrent();
      const parsed = parseUsageDeviceRowsRequest(request);
      if (!parsed) throwIpcError('INVALID_PARAMS', 'sinceDay must be YYYY-MM-DD');
      const result = await readUsageDeviceRows(
        {
          getAllSpendDays,
          getModelUsageSince,
          getSessionUsageSince,
          remoteVisibleTaskIds: async (ids) => {
            const access = await readRemoteBotSessionAccessBatch(ids, 'session');
            return new Set(ids.filter((id) => (access.get(id) ?? 'hidden') !== 'hidden'));
          },
          todayKey: () => localDayKey(),
          taskDeltaCache: usageTaskDeltaCache,
          scopeKey: activeOwnerScopeKey,
        },
        parsed,
      );
      assertCurrent();
      return result;
    },

    async readCodexRateLimits(providerId?: unknown): Promise<MobileCodexRateLimitsResult> {
      assertCurrent();
      const id = providerId === undefined ? undefined : requireString(providerId, 'providerId');
      try {
        const result = await readCodexRateLimitsImpl(id);
        assertCurrent();
        return result;
      } catch (err) {
        if (err instanceof CodexRateLimitResetRejectedError) {
          throwIpcError('PRECONDITION_FAILED', `${err.reason}: ${err.message}`);
        }
        throw err;
      }
    },

    async consumeCodexRateLimitReset(
      idempotencyKey: unknown,
      providerId?: unknown,
      assertExtraAuthorized?: () => void,
    ): Promise<MobileCodexRateLimitResetResult> {
      const assertResetAuthorized = () => {
        assertCurrent();
        assertExtraAuthorized?.();
        refuseWhileHeld();
      };
      assertResetAuthorized();
      const key = requireString(idempotencyKey, 'idempotencyKey');
      if (!UUID_RE.test(key)) {
        throwIpcError('INVALID_PARAMS', 'idempotencyKey must be a UUID');
      }
      const id = providerId === undefined ? undefined : requireString(providerId, 'providerId');
      try {
        const scope = activeOwnerScopeKey();
        const accountKey = await accountKeyFor(id);
        assertResetAuthorized();
        // Pre-dispatch guard ensures revocation or a mid-flight profile hold aborts BEFORE
        // offer.attempted=true and BEFORE dispatching irreversible consumeResetCredit.
        const result = await getResetService(id).consume(key, () => {
          if (scope !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) {
            throwIpcError('PRECONDITION_FAILED', 'Account scope changed');
          }
          assertResetAuthorized();
          return true;
        });
        if (!current() || scope !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) {
          throwIpcError('PRECONDITION_FAILED', 'Account scope changed');
        }
        if (accountKey !== await accountKeyFor(id)) {
          throwIpcError('PRECONDITION_FAILED', 'ChatGPT account changed');
        }
        if (
          id?.startsWith(CODEX_POOL_RESET_PREFIX)
          && (result.outcome === 'reset' || result.outcome === 'alreadyRedeemed')
          && current()
          && !isProfileHeld()
        ) {
          try {
            const codexPorts = usagePorts?.codexRateLimits;
            if (codexPorts) {
              const refreshed = await codexPorts.readRateLimits(id);
              const identity = await accountIdentityFor(id);
              if (accountKey === codexResetAccountKey(identity.email, identity.accountId)) {
                const resetAccountId = await persistPooledCodexRateLimits(id, refreshed, identity, scope);
                if (resetAccountId) emitScoped(SUBSCRIPTION_ACCOUNTS_CHANGED, { providerId: 'openai', resetAccountId });
              }
            }
          } catch (refreshError) {
            log.warn('pooled Codex post-reset bucket refresh failed', {
              error: refreshError instanceof Error ? refreshError.message : String(refreshError),
            });
          }
        }
        return {
          ...result,
          providerId: id ?? 'openai',
          rateLimits: result.rateLimits
            ? {
                ...result.rateLimits,
                providerId: id ?? 'openai',
              }
            : null,
        };
      } catch (err) {
        if (err instanceof CodexRateLimitResetRejectedError) {
          throwIpcError('PRECONDITION_FAILED', `${err.reason}: ${err.message}`);
        }
        throw err;
      }
    },

    async setCodexResetAutoUse(
      patch: unknown,
      accountKey: unknown,
      providerId?: unknown,
    ): Promise<MobileCodexRateLimitsResult> {
      refuseWhileHeld();
      assertCurrent();
      if (
        patch !== null
        && (!patch || typeof patch !== 'object' || Array.isArray(patch)
          || Object.keys(patch).some(key => !CODEX_RESET_AUTO_USE_KEYS.has(key)))
      ) {
        throwIpcError('INVALID_PARAMS', 'Invalid reset settings');
      }
      requireString(accountKey, 'accountKey');
      if (providerId !== undefined) requireString(providerId, 'providerId');
      // The Node Host does not run Desktop's CodexResetAutoUse background checker, so never persist
      // rules or claim automatic redemption is enabled without an active executor.
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Automatic reset settings unavailable');
    },

    async readClaudeSubscription(
      providerId?: unknown,
      options?: { fresh?: boolean },
    ): Promise<ClaudeSubscriptionUsageSnapshot | null> {
      assertCurrent();
      const id = providerId === undefined ? undefined : requireString(providerId, 'providerId');
      if (!id || id === 'anthropic') {
        if (usagePorts?.readClaudeSubscriptionUsageSnapshot) {
          const result = await usagePorts.readClaudeSubscriptionUsageSnapshot(id, options);
          assertCurrent();
          return result;
        }
        if (options?.fresh === true) return null;
        const cached = await readClaudeSubscriptionUsageSnapshot();
        assertCurrent();
        return cached;
      }
      if (usagePorts?.readClaudeSubscriptionUsageSnapshot) {
        const direct = await usagePorts.readClaudeSubscriptionUsageSnapshot(id, options);
        assertCurrent();
        if (direct !== null) return direct;
      }
      if (options?.fresh === true) return null;
      const ref = resolveSubscriptionPoolProvider(id);
      if (ref?.kind === 'anthropic' && args.readSubscriptionPoolUsage) {
        const pooled = (await args.readSubscriptionPoolUsage(id))?.claudeUsage ?? null;
        assertCurrent();
        return pooled;
      }
      return null;
    },

    async readXaiSubscription(
      providerId?: unknown,
      options?: { fresh?: boolean },
    ): Promise<XaiSubscriptionUsageSnapshot | null> {
      assertCurrent();
      const id = providerId === undefined ? undefined : requireString(providerId, 'providerId');
      if (usagePorts?.readXaiSubscriptionUsageSnapshot) {
        const result = await usagePorts.readXaiSubscriptionUsageSnapshot(id, options);
        assertCurrent();
        return result;
      }
      if (options?.fresh === true) return null;
      if (!id || id === 'xai') {
        const cached = await readXaiSubscriptionUsageSnapshot();
        assertCurrent();
        return cached;
      }
      return null;
    },

    async readUsageHistory(opts?: unknown): Promise<UsageHistoryPayload> {
      assertCurrent();
      const readOpts = parseUsageHistoryReadOptions(opts);
      const ownerScope = activeOwnerScopeKey();
      const isSameOwner = () => current() && !isAppSessionBoundaryPending() && activeOwnerScopeKey() === ownerScope;
      const payload = await cachedUsageHistory.readUsageHistory(readOpts);
      if (!isSameOwner()) {
        throwIpcError('PRECONDITION_FAILED', 'Account scope changed');
      }
      return payload;
    },

    readSubscriptionCapacity(query?: unknown): SubscriptionCapacityEstimate[] {
      assertCurrent();
      const raw = query && typeof query === 'object' && !Array.isArray(query)
        ? (query as { providerId?: unknown; sessionId?: unknown })
        : {};
      const providerId = typeof raw.providerId === 'string' && raw.providerId.length <= 320 ? raw.providerId : null;
      const sessionId = typeof raw.sessionId === 'string' && raw.sessionId.length <= 160 ? raw.sessionId : null;
      return readSubscriptionCapacityForTarget({ providerId, sessionId });
    },
  };
}
