import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { clearCodexModelSnapshot, readSavedCodexModelAccount, restoreCodexModelSnapshot, saveCodexModelSnapshot } from './codexModelSnapshot.js';
import { codexAccountDisplayKey } from '../maker-host/codex-auth-identity.js';
import { isDeepStrictEqual } from 'node:util';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import { subscriptionImageModelId } from '../cindy-media/sharedSubscriptionImage.js';
import { getCodexHome } from '../maker-host/codex-home-path.js';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { hardenLocalCredentialDirectory } from '../security/localCredentialDirProtection.js';
import { type AuthState, type NativeSubscriptionAccount } from '@cindy/maker-core';
import type { AgentKind } from '@cindy/model-providers';
import { readAccountBeforeSend } from './remotePreflight.js';
import { matchScopedWindowForModel } from '@cindy/maker-shared/subscription-usage';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import {
  bindNativeProviderAuth,
  isNativeProviderAuthBound,
  isNativeProviderAuthRevoked,
  isNativeProviderAuthSharedSystemCredential,
} from '../maker-host/nativeProviderAuthBinding.js';
import { applyRouteWeightStep, fiveHourTightFor, pickRouteMember, routeMembersFull, routeSchedulingCandidates, type RouteWeightStep, type SchedulableMember } from '../provider-group/scheduler.js';
import { concurrencyLimitPatch, effectiveConcurrencyLimit } from '../../shared/providerGroup.js';
import { DEFAULT_ROUTE_STRATEGY } from '../../shared/routeStrategy.js';
import { providerGroupMemberUsageState, providerGroupUsageSnapshot } from '../provider-group/usage.js';
import {
  coolingScope,
  currentCooling,
  PROVIDER_GROUP_COOLING_SCOPE_CAP,
  PROVIDER_GROUP_FAILURE_COOLDOWN_MS,
} from '../provider-group/cooling.js';
import { clearSubscriptionAccountCooling, readSubscriptionAccountCooling, writeSubscriptionAccountCooling } from '../provider-group/coolingStore.js';
import { PROVIDER_GROUP_DEFAULT_COOLDOWN_MS, PROVIDER_GROUP_LOCAL_PROVISIONAL_MS } from '../provider-group/router.js';
import { decideProviderGroupFailure, providerGroupFailureSignals } from '../provider-group/failurePolicy.js';
import { readTurnUsageResetAt } from '../goal-host/usageLimit.js';
import { providerGroupCodexUsageFromReads } from '../provider-group/usage.js';
import { providerGroupCodexUsageSnapshot } from '../provider-group/usage.js';
import { codexLimitBucketKey } from '@cindy/maker-shared/codex-usage-buckets';
import {
  mergeClaudeSubscriptionUsageSnapshot,
  mergeClaudeSubscriptionUsageDuringRead,
  parseClaudeSdkRateLimitInfo,
} from '../../shared/claudeSubscriptionUsage.js';
import { subscriptionBrandName } from '../../shared/subscriptionProviderName.js';
import type {
  SubscriptionAccountCommand,
  SubscriptionAccountConfig,
  SubscriptionAccountUsage,
  SubscriptionProvider,
  SubscriptionPoolView,
  SubscriptionSessionAccountView,
  SubscriptionPoolScheduling,
} from '../../shared/subscriptionAccounts.js';
import {
  DEFAULT_SUBSCRIPTION_ACCOUNT,
  MAX_SUBSCRIPTION_ACCOUNTS,
  parseSubscriptionSessionAccountView,
  SUBSCRIPTION_ACCOUNTS_CHANNEL,
  CODEX_POOL_RESET_PREFIX,
  codexResetScope,
} from '../../shared/subscriptionAccounts.js';
import type { CodexRateLimitResetServiceDeps } from '../usage/codexRateLimitReset.js';
import {
  accountDirectory,
  accountOwnerPrefix,
  defaultPool,
  readPool,
  readLegacyCodexAccountId,
  readLegacyCodexProviderId,
  readAccountBinding,
  readProviderBoundAccountIds,
  readBoundSubscriptionAccountIds,
  updatePool as updateStoredPool,
  writeAccountBindings,
} from './store.js';
import {
  readExplicitSubscriptionSourceSelection,
  clearExplicitSubscriptionSourceSelection,
} from './sourceSelection.js';
import { legacyCodexAccountCanRun, subscriptionRouteAllowsModel } from './legacyAccountAccess.js';
import { apiKeyEngineModel } from './apiKeyModel.js';
import {
  accountOwnProvider,
  accountProviderId,
  accountSiblings,
  createSubscriptionProvider,
  deleteCreatedSubscriptionProvider,
  discardUnusedSubscriptionAccountPlacement,
  pinnedOwnAccount,
  placeSubscriptionAccount,
  providerAccounts,
  readProviderStrategy,
  readSubscriptionAccountName,
  renameCreatedSubscriptionProvider,
  resolveSubscriptionPoolProvider,
  writeProviderStrategy,
  writeSubscriptionAccountName,
  type SubscriptionPoolProviderRef,
} from './placement.js';
import {
  createNativeLongLivedToken,
  loginNativeAccount,
  readExistingLogin,
  readNativeAccount,
  removeNativeLongLivedToken,
  readNativeCodexAccountAndRateLimits,
  readNativeAccountUsage,
  readNativeCodexTokens,
  readLegacyCodexAccount,
  loginLegacyCodexAccount,
  readLegacyCodexProviderAccount,
  loginLegacyCodexProviderAccount,
  codexAccountRpc,
  type NativeAccountState,
} from './nativeCli.js';
import { claudeQuotaWindowResets, compareClaudeQuotaWindows, type ClaudeQuotaWindowResets } from './claudeTokenAccountCheck.js';
import { CodexAccountReadDeferred, AccountServiceUnreachableError, isAccountServiceUnreachable } from './accountServiceError.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { mapCodexAppServerModelsToCatalog, mapCodexModelsToCatalog } from '../maker-host/codexModelMapping.js';
import type { CatalogModel } from '@cindy/model-providers';
import type { CodexModelListItem } from '@cindy/maker-core';
import { readStoredAccountUsage, writeStoredAccountUsage } from '../usage/accountUsageStorage.js';
import {
  clearClaudeAccountCapacity,
  clearCodexAccountCapacity,
  flushSubscriptionCapacityStore,
  observeClaudeCapacityQuota,
  observeCodexCapacityQuota,
  readClaudeCapacityEstimates,
  readCodexCapacityEstimates,
} from '../usage/subscriptionCapacityQuota.js';
import {
  ADAPTIVE_QUOTA_TIERS,
  epochSecondsToMs,
  nextExponentialBackoffMs,
  shouldRefreshAdaptiveQuota,
} from '../usage/adaptiveQuotaRefresh.js';
import { subscriptionUsageView, SUBSCRIPTION_USAGE_TTL_MS } from './usageView.js';
import { apiKeyMemberForConnection, apiKeyPoolAllowsAutoSwitch, apiKeyPoolMember, apiKeyPoolMembers, apiKeySessionAccountNumber, poolDispatchOrder, restoreStandaloneApiKeyMember, saveApiKeyPoolMembers } from './apiKeyMembers.js';
import { hasOpenAiGroupApiModel, isLocalOpenAiGroupAccountUsable, isOpenAiGroupAccountUnavailable, openAiGroupAccountResult } from '../provider-group/localOpenAiAccounts.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { getProviderRouteCredentialRevision, hasCustomProviderKey } from '../maker-host/provider-route.js';

const log = desktopMakerLogger.child('subscription-accounts');

/** `claude setup-token` issues tokens for one year; shown as an estimate. */
const LONG_LIVED_TOKEN_LIFETIME_MS = 365 * 86_400_000;
/** 成功快照的复用窗口。 */
const ACCOUNT_SNAPSHOT_TTL_MS = 30_000;
/**
 * 读取失败只复用这么短：一次读不到**不是**「已登出」或「不可用」的证据。官方 CLI 冷启动、
 * app-server 抢占、owner 边界都可能让重启后的第一次读失败，按成功快照一样缓存 30 秒会把
 * 启动瞬间的一次抖动变成半分钟发不出去(2026-11-12 实测：OpenAI 池里第一个账号额度用尽时，
 * 第二个有额度的账号也被判不可用，整池无账号可选)。并发读取仍由 `state.flights` 合并，
 * 缩短失败窗口不会反复 spawn CLI。
 */
const ACCOUNT_SNAPSHOT_FAILURE_TTL_MS = 3_000;
/**
 * 选号时是否等 Codex 额度读完(2026-11-19 用户裁决)。ChatGPT 的请求准入属于上游，额度只用来给
 * 新分配排序(subscription-account-pools.md「ChatGPT credits 准入修复」)，所以启动任务只等登录读完，
 * 额度照常在同一次读取里接着读、读完写回缓存：
 * - `read`：照旧等完整读取(设置页、用量卡、分享与组查询、额度摘要等所有非选号调用)；
 * - `recent`：多账号新分配。同一登录的额度在 `CODEX_SELECTION_RECENT_QUOTA_MS` 内读到过，就先按它排序；
 * - `known`：额度改变不了结果(已绑定账号、只剩一个可选账号、启动认证)，登录读完即可。
 * 先放行的快照带 `quotaPending`；`read` 调用方不采用它，继续等这次读取的最终结果，所以它们看到的额度与
 * 改动前一致。只影响 OpenAI：Anthropic 的窗口仍决定能否启动。登录与模型检查不受影响。
 */
type CodexSelectionQuota = 'read' | 'recent' | 'known';
/**
 * 多账号新分配可先用来排序的额度的最长年龄。排序本身只信 10 分钟内的额度
 * (PROVIDER_GROUP_USAGE_MAX_AGE_MS)，这里留出余量；更旧时照旧在 2 秒窗口内等新读取。
 */
const CODEX_SELECTION_RECENT_QUOTA_MS = 5 * 60_000;
/** 选号本身超过这个耗时才记一条诊断日志(每次运行时启动最多一条，不记身份与目录)。 */
const SLOW_ACCOUNT_SELECTION_LOG_MS = 500;
// A broken CLI must not keep a provider read spawning fresh RPC processes.
const CODEX_MODEL_MAX_PAGES = 10;
const CODEX_MODEL_MAX_ITEMS = 1_000;
/**
 * Proactive `plan-exhausted` migration holdoff after upstream overload: keeps warm credit-backed
 * tasks from bouncing back onto a capacity-flapping plan-quota sibling every 2 minutes, while
 * still allowing new tasks and unusable-account failovers to probe after the 2-minute hard
 * cooldown. Escalates across repeated overloads and clears immediately on a successful turn.
 */
const OVERLOAD_PROACTIVE_HOLD_BASE_MS = 15 * 60_000;
const OVERLOAD_PROACTIVE_HOLD_MAX_MS = 60 * 60_000;
const OVERLOAD_PROACTIVE_DECAY_MS = 2 * 60 * 60_000;

interface OverloadProbationEntry {
  until: number;
  count: number;
  lastAt: number;
}

type Usage = {
  claudeUsage?: ReturnType<typeof parseClaudeSdkRateLimitInfo>;
  codexUsage?: ReturnType<typeof providerGroupCodexUsageFromReads>;
  codexCredits?: NonNullable<SubscriptionAccountUsage['codex']>['credits'];
  /** Expiry times (ms) of this account's banked Codex reset credits; ranking only, never shared or persisted. */
  codexResetCreditExpiries?: readonly number[];
  codexPlan?: string;
};
interface AccountSnapshot {
  /** Non-secret equality key; never a credential or execution authorization. */
  accountKey?: string;
  /** This login also supplied the host-only OAuth material needed by the Images adapter. */
  codexImageAuth?: true;
  auth: NativeAccountState;
  usage?: Usage;
  /**
   * Claude: quota window resets last read through the account's ordinary login. A long-lived
   * token's own task events are compared against them (claudeTokenAccountCheck.ts).
   */
  storedLoginResets?: ClaudeQuotaWindowResets;
  /** Monotonic sequence incremented each time ordinary-login Claude quota is freshly read. */
  storedLoginResetsSeq?: number;
  retryDelayMs?: number;
  unavailable?: boolean;
  /** The failed read could not reach the account service (not a CLI or file problem). */
  unreachable?: boolean;
  /**
   * While reads fail: the sign-in this slot last confirmed (in memory, or the saved model list
   * after a restart). It keeps the provider connected and its last model list on screen; it is
   * never execution authorization, so selection and dispatch still refuse the account
   * (2026-11-20: a short outage emptied the local model picker and showed "未登录").
   */
  lastConfirmed?: Pick<AccountSnapshot, 'auth' | 'accountKey'>;
  at: number;
  usageAt?: number;
  /**
   * Published once the login was read while this read still fetches Codex quota.
   * Selection and runtime authentication can use it before the final snapshot replaces it.
   */
  quotaPending?: true;
}
interface CodexModelSnapshot {
  auth: AccountSnapshot['auth'];
  accountKey?: string;
  models: CatalogModel[];
  /** Previously verified membership for display while a cacheless contraction is unconfirmed. */
  retainedDisplay?: { models: CatalogModel[]; confirmedAt: number };
  confirmedAt?: number;
  failedAt?: number;
  /** The failed read could not reach the account service; the picker says so instead of "not updated". */
  unreachable?: true;
  needsSave?: true;
}
interface CodexModelFlight {
  promise: Promise<void>;
  forced: boolean;
  saving?: Promise<void>;
}
function sameCodexModelAccount(snapshot: CodexModelSnapshot | undefined, info: Pick<AccountSnapshot, 'auth' | 'accountKey'>): boolean {
  return !!snapshot && (info.accountKey || snapshot.accountKey
    ? !!info.accountKey && snapshot.accountKey === info.accountKey : snapshot.auth === info.auth);
}
interface SubscriptionCatalogAccountOptions {
  includeBoundAccounts?: boolean;
  includeLastConfirmed?: boolean;
}

/**
 * The sign-in a provider's connection state and model list may show: the current one, or the
 * last confirmed one while the account cannot be read. Display only; never routes a task.
 */
function subscriptionCatalogSignIn(
  info: AccountSnapshot | undefined, options: SubscriptionCatalogAccountOptions,
): Pick<AccountSnapshot, 'auth' | 'accountKey'> | undefined {
  if (info?.auth.authenticated) return info;
  return info?.unavailable && options.includeLastConfirmed && !options.includeBoundAccounts ? info.lastConfirmed : undefined;
}

interface PublishedSubscriptionCatalog {
  models: readonly CatalogModel[] | null;
  unavailable: boolean;
  unreachable?: boolean;
  connected?: boolean;
  displayModels?: readonly CatalogModel[] | null;
  confirmedAt?: number;
  imageReady?: boolean;
}

interface OwnerRuntime {
  owner: string;
  cache: Map<string, AccountSnapshot>;
  /** `early` resolves with the selection snapshot once published, or null if the read has none. */
  flights: Map<string, { promise: Promise<AccountSnapshot>; forceUsage: boolean; early?: Promise<AccountSnapshot | null> }>;
  running: Map<string, Set<string>>;
  /** Pending reassignments still require admission after an abandoned reservation expires. */
  pendingStarts: Map<string, { accountId: string; token: string; until: number }>;
  /** Keyed by the provider that owns the picked accounts (subscription-account placement). */
  lastPicked: Map<string, string>;
  /** 「按权重」的计数，键与 lastPicked 相同。只在内存里，重启后重新开始。 */
  weightCounters: Map<string, Map<string, number>>;
  logins: Map<string, { abort: AbortController; accountId: string }>;
  invalidated: Map<string, { token: string; reason: string }>;
  /** Claude accounts whose long-lived token is being checked against their ordinary login right now. */
  tokenChecks: Map<string, symbol>;
  /** Incremented whenever a Claude account's long-lived token is created, replaced or removed. */
  tokenMutationEpoch: Map<string, number>;
  /** Monotonic sequence for fresh ordinary-login Claude quota reads. */
  storedLoginReadSeq: number;
  /** Per-account adaptive quota throttling & failure backoff for pooled Claude CLI `get_usage`. */
  claudeUsageThrottle: Map<string, {
    identity: string | undefined;
    backoffMs: number;
    backoffUntil: number;
    failedRetryAt: number;
    activitySeq: number;
    refreshedActivitySeq: number;
  }>;
  /** Actual account failures outrank optimistic cached quota for new assignments. */
  quotaCooling: Map<string, Record<string, number>>;
  /** Account-wide cooldowns caused by auth errors (distinguished from transient overload cooling). */
  authCoolingUntil: Map<string, number>;
  /**
   * Recent overload holdoff for proactive `plan-exhausted` failovers, keyed by `provider:accountId`
   * and normalized model scope. Separate from the 2-minute hard cooldown (`quotaCooling`).
   */
  overloadProbation: Map<string, Record<string, OverloadProbationEntry>>;
  codexModels: Map<string, CodexModelSnapshot>;
  codexModelFlights: Map<string, CodexModelFlight>;
  codexCatalogs?: Map<string, readonly CatalogModel[]>;
  publishedCodexCatalog?: Record<string, PublishedSubscriptionCatalog> | null;
  defaultCodexAuthEpoch: number;
  claudeModels: Map<string, { auth: AccountSnapshot['auth']; models: CatalogModel[]; confirmedAt?: number; failedAt?: number; unreachable?: true }>;
  claudeModelFlights: Map<string, { promise: Promise<void>; forced: boolean }>;
  claudeCatalogs?: Map<string, readonly CatalogModel[]>;
  publishedClaudeCatalog?: Record<string, PublishedSubscriptionCatalog> | null;
  defaultClaudeAuthEpoch: number;
}
let runtime: OwnerRuntime | undefined;
const listeners = new Set<(providerId: SubscriptionProvider, resetAccountId?: string, change?: 'usage' | 'load') => void>();
const codexModelListeners = new Set<() => void>();
const claudeModelListeners = new Set<() => void>();
const signInEvidenceListeners = new Set<(provider: SubscriptionProvider) => void>();
type ClaudeModelProbe = (account: NativeSubscriptionAccount, previous: readonly CatalogModel[]) => Promise<CatalogModel[] | null>;
let claudeModelProbe: ClaudeModelProbe | null = null;

/** Only the executing Maker can supply a native CLI probe; names never select accounts. */
export function setSubscriptionPoolClaudeModelProbe(probe: ClaudeModelProbe | null): void {
  claudeModelProbe = probe;
  runtime?.claudeModelFlights.clear();
}
export function onSubscriptionPoolClaudeModelsChanged(listener: () => void): () => void {
  claudeModelListeners.add(listener);
  return () => { claudeModelListeners.delete(listener); };
}
function subscriptionCatalogForPublication(
  providerId: string,
  readModels: typeof readSubscriptionPoolCodexModels,
): PublishedSubscriptionCatalog {
  const models = readModels(providerId);
  const unavailable = hasUnavailableSubscriptionPoolAccount(providerId);
  const confirmedAt = lastConfirmedSubscriptionModelsAt(providerId);
  if (!unavailable && confirmedAt === undefined) return { models, unavailable };
  // Either half can change independently when only some accounts are readable.
  return {
    models,
    unavailable,
    unreachable: isSubscriptionPoolReadUnreachable(providerId),
    connected: hasConnectedSubscriptionPool(providerId),
    displayModels: readModels(providerId, { includeLastConfirmed: true }),
    confirmedAt,
  };
}
function publishClaudeCatalogChange(state: OwnerRuntime): void {
  if (!isCurrentRuntime(state)) return;
  const pool = readPool('anthropic');
  const providers = new Set(['anthropic', ...pool?.accounts.map(account => accountProviderId('anthropic', account.id)) ?? []]);
  const models = pool ? Object.fromEntries([...providers].sort().map(providerId =>
    [providerId, subscriptionCatalogForPublication(providerId, readSubscriptionPoolClaudeModels)])) : null;
  if (isDeepStrictEqual(state.publishedClaudeCatalog ?? null, models)) return;
  state.publishedClaudeCatalog = models;
  for (const listener of claudeModelListeners) {
    try { listener(); } catch { /* Publishing cannot invalidate a completed account read. */ }
  }
}
/** Synchronous capability invalidation; listeners read the newly committed union. */
export function onSubscriptionPoolCodexModelsChanged(listener: () => void): () => void {
  codexModelListeners.add(listener);
  return () => { codexModelListeners.delete(listener); };
}
function publishCodexCatalogChange(state: OwnerRuntime, refreshId?: string): void {
  if (!isCurrentRuntime(state)) return;
  const pool = readPool('openai');
  const providers = new Set(['openai', ...pool?.accounts.map(account => accountProviderId('openai', account.id)) ?? []]);
  const models = pool ? Object.fromEntries([...providers].sort().map(providerId =>
    [providerId, {
      ...subscriptionCatalogForPublication(providerId, readSubscriptionPoolCodexModels),
      ...(providerId !== 'openai' && { imageReady: hasCreatedOpenAiImageAuth(providerId) }),
    }])) : null;
  if (isDeepStrictEqual(state.publishedCodexCatalog ?? null, models)) return;
  if (refreshId && models) {
    for (const [providerId, next] of Object.entries(models)) {
      const previous = state.publishedCodexCatalog?.[providerId];
      if (!isDeepStrictEqual(previous, next)) log.debug('subscription provider model list published', {
        refreshId, providerId, previousCount: previous?.models?.length, modelCount: next.models?.length,
        status: next.unreachable ? 'unreachable' : next.unavailable || next.confirmedAt !== undefined ? 'unconfirmed' : 'ready',
      });
    }
  }
  state.publishedCodexCatalog = models;
  for (const listener of codexModelListeners) {
    try { listener(); } catch { /* A view cannot invalidate a completed model read. */ }
  }
}
export function onSubscriptionAccountsChanged(
  listener: (providerId: SubscriptionProvider, resetAccountId?: string, change?: 'usage' | 'load') => void,
) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function changed(provider: SubscriptionProvider, resetAccountId?: string, change?: 'usage' | 'load') {
  if (provider === 'openai') publishCodexCatalogChange(currentRuntime());
  else publishClaudeCatalogChange(currentRuntime());
  for (const listener of listeners) {
    try {
      listener(provider, resetAccountId, change);
    } catch {
      /* Views cannot invalidate a completed account operation. */
    }
  }
}
function currentRuntime(): OwnerRuntime {
  const owner = activeOwnerScopeKey();
  if (runtime?.owner !== owner) {
    for (const login of runtime?.logins.values() ?? []) login.abort.abort();
    runtime = {
      owner,
      cache: new Map(),
      flights: new Map(),
      running: new Map(),
      pendingStarts: new Map(),
      lastPicked: new Map(),
      weightCounters: new Map(),
      logins: new Map(),
      invalidated: new Map(),
      tokenChecks: new Map(),
      tokenMutationEpoch: new Map(),
      storedLoginReadSeq: 0,
      claudeUsageThrottle: new Map(),
      quotaCooling: loadCooling(),
      authCoolingUntil: new Map(),
      overloadProbation: new Map(),
      codexModels: new Map(),
      codexModelFlights: new Map(),
      defaultCodexAuthEpoch: 0,
      claudeModels: new Map(),
      claudeModelFlights: new Map(),
      defaultClaudeAuthEpoch: 0,
    };
  }
  expirePendingStarts(runtime);
  return runtime;
}
const keyOf = (provider: SubscriptionProvider, id: string) => `${provider}:${id}`;
function usageFingerprint(provider: SubscriptionProvider, info: AccountSnapshot): string | undefined {
  return provider === 'openai' ? info.accountKey : info.auth.identity
    ? createHash('sha256').update(`claude-usage:${info.auth.identity}`).digest('hex').slice(0, 16) : undefined;
}

function isCurrentRuntime(state: OwnerRuntime): boolean {
  return state === runtime && state.owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending();
}

function clearSlotCapacity(provider: SubscriptionProvider, id: string): void {
  const cleared = provider === 'anthropic' ? clearClaudeAccountCapacity(id) : clearCodexAccountCapacity(id);
  if (cleared) flushSubscriptionCapacityStore();
}

function accountStillPresent(state: OwnerRuntime, provider: SubscriptionProvider, id: string): boolean {
  if (!isCurrentRuntime(state)) return false;
  const pool = readPool(provider);
  return pool ? pool.accounts.some(account => account.id === id) && !disconnectedFor(pool, provider, id)
    : id === 'default' && defaultAccountBound(provider);
}

async function persistUsage(state: OwnerRuntime, provider: SubscriptionProvider, id: string, info: AccountSnapshot): Promise<void> {
  if (!info.auth.authenticated || !info.usage || !accountStillPresent(state, provider, id)) return;
  const fingerprint = usageFingerprint(provider, info);
  const payload = provider === 'anthropic' ? info.usage.claudeUsage && {
    ...info.usage.claudeUsage, accountFingerprint: fingerprint,
    subscriptionType: info.auth.plan, planTier: info.auth.planTier, planDisplayName: info.auth.planDisplayName,
  } : info.usage.codexUsage && {
    ...info.usage.codexUsage, accountFingerprint: fingerprint,
    planType: info.auth.planType ?? info.auth.plan ?? info.usage.codexPlan,
    credits: info.usage.codexCredits, updatedAt: info.usageAt,
  };
  if (!payload) return;
  const observedAt = Date.now();
  if (provider === 'anthropic' && info.usage.claudeUsage) {
    observeClaudeCapacityQuota(id, info.usage.claudeUsage, observedAt);
  } else if (provider === 'openai' && info.usage.codexUsage) {
    observeCodexCapacityQuota(id, info.usage.codexUsage, observedAt);
  }
  await writeStoredAccountUsage(provider, id, payload, () => accountStillPresent(state, provider, id)
    && state.cache.get(keyOf(provider, id)) === info).catch(() => log.warn('Account quota persistence unavailable'));
}

function readSavedUsage(provider: SubscriptionProvider, id: string) {
  const legacy = id === 'default' ? [provider === 'anthropic' ? 'claude-code' : 'codex']
    : provider === 'openai' && readLegacyCodexProviderId(id) ? [`codex:${readLegacyCodexProviderId(id)}`] : [];
  return readStoredAccountUsage(provider, id, legacy).catch(() => null);
}

function restoreUsage(
  provider: SubscriptionProvider, info: AccountSnapshot, raw: Record<string, unknown> | null, fingerprint: string,
): AccountSnapshot {
  if (raw?.accountFingerprint !== fingerprint) return info;
  const usage: Usage = provider === 'anthropic'
    ? { claudeUsage: raw as unknown as NonNullable<Usage['claudeUsage']> }
    : { codexUsage: providerGroupCodexUsageSnapshot(raw),
      codexCredits: raw.credits as Usage['codexCredits'],
      codexPlan: typeof raw.planType === 'string' ? raw.planType : undefined };
  return { ...info, usage, usageAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : undefined };
}

/** One account can have several native homes. Only verified identities within the same provider
 * share presentation/admission; homes and historical bindings remain independent. Unknown or
 * signed-out identities stay separate. Equality never grants a profile access to a model/share. */
function accountProfileGroups<T extends { id: string }>(
  state: OwnerRuntime, kind: SubscriptionProvider, accounts: readonly T[],
  identityOf?: (account: T) => string | undefined,
): T[][] {
  const groups = new Map<string, T[]>();
  for (const account of accounts) {
    const info = state.cache.get(keyOf(kind, account.id));
    const identity = identityOf ? identityOf(account)
      : info?.auth.authenticated && !info.unavailable ? info.accountKey : undefined;
    const key = JSON.stringify([accountProviderId(kind, account.id), identity ? 'identity' : 'profile', identity ?? account.id]);
    const group = groups.get(key) ?? [];
    group.push(account);
    groups.set(key, group);
  }
  return [...groups.values()];
}

function accountProfilePeers(state: OwnerRuntime, kind: SubscriptionProvider, id: string): string[] {
  return accountProfileGroups(state, kind, readPool(kind)?.accounts ?? [])
    .find(group => group.some(account => account.id === id))?.map(account => account.id) ?? [id];
}

function accountCandidates<T extends SchedulableMember & { id: string; accountKey?: string }>(
  state: OwnerRuntime, kind: SubscriptionProvider, members: readonly T[],
  options: { exclude?: ReadonlySet<string>; lastPicked?: string } = {},
) {
  let lastPicked = options.lastPicked;
  const exclude = new Set(options.exclude);
  const candidates = accountProfileGroups(state, kind, members, member => member.accountKey).map(group => {
    // Check auth, model membership and grants on EACH native profile before choosing a home.
    const member = group.find(a => a.usable && !a.paused) ?? group[0];
    if (group.some(a => options.exclude?.has(a.id))) exclude.add(member.id);
    if (group.some(a => a.id === options.lastPicked)) lastPicked = member.id;
    return { ...member,
      running: group.reduce((sum, a) => sum + a.running, 0),
      limit: Math.min(...group.map(a => a.limit)),
      weight: group[0].weight,
    };
  });
  // The pool follows the chosen strategy exactly, as a smart route does; only "expiring" ranks by quota.
  return { candidates, exclude, lastPicked };
}

/** Management acts on the account shown by readSubscriptionPool, including its retained homes.
 * Reuse the normal coalesced snapshot cache; no new polling loop or forced quota reads. */
async function managedAccountProfiles(state: OwnerRuntime, kind: SubscriptionProvider, providerId: string, id: string): Promise<Set<string>> {
  const pool = readPool(kind);
  // Legacy native tasks can pause their default login before the pool file first exists.
  const accounts = providerAccounts(kind, pool?.accounts ?? (providerId === kind ? defaultPool().accounts : []), providerId);
  if (!accounts.some(account => account.id === id)) throw new Error('Account not found');
  await Promise.all(accounts.map(account => snapshot(state, kind, account.id)));
  assertOwner(state);
  const latest = readPool(kind);
  if ((latest && !latest.accounts.some(account => account.id === id))
    || accountProviderId(kind, id) !== providerId) throw new Error('Account not found');
  return new Set(accountProfilePeers(state, kind, id));
}

function expirePendingStarts(state: OwnerRuntime): void {
  for (const [key, pending] of state.pendingStarts) {
    if (pending.until > Date.now()) continue;
    const provider = key.slice(0, key.indexOf(':')) as SubscriptionProvider;
    if (state.running.get(keyOf(provider, pending.accountId))?.delete(pending.token)) changed(provider, undefined, 'load');
    // Keep the task's admission marker until takeover: an expired reassignment
    // must not use the ordinary existing-task exemption to exceed the limit.
  }
}
/** Persisted like provider group cooling, so a restart does not first retry a failed account. */
function loadCooling(): Map<string, Record<string, number>> {
  const loaded = new Map<string, Record<string, number>>();
  try {
    const now = Date.now();
    for (const [provider, accounts] of Object.entries(readSubscriptionAccountCooling())) {
      if (provider !== 'anthropic' && provider !== 'openai') continue;
      for (const [id, value] of Object.entries(accounts)) {
        const scopes = currentCooling(value, now);
        if (Object.keys(scopes).length) loaded.set(keyOf(provider, id), scopes);
      }
    }
  } catch {
    /* Cooling is an optimization; an unreadable file must not block assignment. */
  }
  return loaded;
}
function persistCooling(state: OwnerRuntime): void {
  if (state.owner !== activeOwnerScopeKey()) return;
  const cooling: Record<string, Record<string, Record<string, number>>> = {};
  for (const [key, scopes] of state.quotaCooling) {
    const split = key.indexOf(':');
    (cooling[key.slice(0, split)] ??= {})[key.slice(split + 1)] = scopes;
  }
  void writeSubscriptionAccountCooling(cooling);
}
function accountCoolingScopes(
  state: OwnerRuntime,
  provider: SubscriptionProvider,
  id: string,
  now = Date.now(),
): Record<string, number> | undefined {
  const merged: Record<string, number> = {};
  for (const accountId of accountProfilePeers(state, provider, id)) {
    const key = keyOf(provider, accountId);
    const scopes = currentCooling(state.quotaCooling.get(key), now);
    if (Object.keys(scopes).length) state.quotaCooling.set(key, scopes);
    else state.quotaCooling.delete(key);
    for (const [scope, until] of Object.entries(scopes)) {
      merged[scope] = Math.max(merged[scope] ?? 0, until);
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}
function accountCooling(state: OwnerRuntime, provider: SubscriptionProvider, id: string, model?: string) {
  const scope = coolingScope(provider === 'openai' ? model?.replace(/^chatgpt\//, '') : model);
  const scopes = accountCoolingScopes(state, provider, id);
  if (!scopes) return undefined;
  const until = Math.max(scopes[''] ?? 0, scopes[scope] ?? 0);
  return until ? { until, modelLimited: Boolean(scope && scopes[scope]) } : undefined;
}
function overloadProbationScope(provider: SubscriptionProvider, model?: string): string {
  return coolingScope(provider === 'openai' ? model?.replace(/^chatgpt\//, '') : model);
}
function pruneOverloadProbation(
  scopes: Record<string, OverloadProbationEntry> | undefined,
  now: number,
): Record<string, OverloadProbationEntry> {
  if (!scopes) return {};
  return Object.fromEntries(
    Object.entries(scopes).filter(([, entry]) => entry.until > now || now - entry.lastAt < OVERLOAD_PROACTIVE_DECAY_MS),
  );
}
function accountOverloadProbation(
  state: OwnerRuntime,
  provider: SubscriptionProvider,
  id: string,
  model?: string,
): boolean {
  const now = Date.now();
  const scope = overloadProbationScope(provider, model);
  for (const accountId of accountProfilePeers(state, provider, id)) {
    const key = keyOf(provider, accountId);
    const scopes = pruneOverloadProbation(state.overloadProbation.get(key), now);
    if (Object.keys(scopes).length) state.overloadProbation.set(key, scopes);
    else state.overloadProbation.delete(key);
    if ((scopes['']?.until ?? 0) > now) return true;
    if (scope && (scopes[scope]?.until ?? 0) > now) return true;
  }
  return false;
}
function recordOverloadProbation(
  state: OwnerRuntime,
  provider: SubscriptionProvider,
  id: string,
  model: string | undefined,
  now: number,
): void {
  const key = keyOf(provider, id);
  const scope = overloadProbationScope(provider, model);
  const scopes = pruneOverloadProbation(state.overloadProbation.get(key), now);
  const previous = scopes[scope];
  const repeated = previous && (previous.until > now || now - previous.lastAt < OVERLOAD_PROACTIVE_DECAY_MS);
  // Concurrent failures within the same 2-minute overload burst do not escalate backoff;
  // a fresh failure after that window doubles the proactive-migration holdoff up to 60 minutes.
  const count = !repeated
    ? 1
    : now >= previous.lastAt + PROVIDER_GROUP_FAILURE_COOLDOWN_MS
      ? previous.count + 1
      : previous.count;
  const holdMs = Math.min(
    OVERLOAD_PROACTIVE_HOLD_MAX_MS,
    OVERLOAD_PROACTIVE_HOLD_BASE_MS * (2 ** Math.min(count - 1, 2)),
  );
  delete scopes[scope];
  scopes[scope] = {
    until: Math.max(previous?.until ?? 0, now + holdMs),
    count,
    lastAt: now,
  };
  state.overloadProbation.set(key, Object.fromEntries(Object.entries(scopes).slice(-PROVIDER_GROUP_COOLING_SCOPE_CAP)));
}
function clearOverloadProbation(
  state: OwnerRuntime,
  provider: SubscriptionProvider,
  id: string,
  model?: string,
): void {
  const scope = overloadProbationScope(provider, model);
  for (const accountId of accountProfilePeers(state, provider, id)) {
    const key = keyOf(provider, accountId);
    const existing = state.overloadProbation.get(key);
    if (!existing) continue;
    const next = { ...existing };
    delete next[''];
    if (scope) delete next[scope];
    if (Object.keys(next).length) state.overloadProbation.set(key, next);
    else state.overloadProbation.delete(key);
  }
}
function legacyCodexDefault(provider: SubscriptionProvider): boolean {
  if (provider !== 'openai') return false;
  const pool = readPool(provider);
  return pool
    ? pool.legacyCodexDefault === true
    : isNativeProviderAuthBound(provider) && !isNativeProviderAuthSharedSystemCredential(provider);
}
function directoryFor(provider: SubscriptionProvider, id: string): string {
  return id === 'default' && legacyCodexDefault(provider)
    ? getCodexHome()
    : accountDirectory(provider, id);
}

export async function refreshCodexSubscriptionAccountAfterReset(scope = 'openai'): Promise<void> {
  const target = pooledCodexResetTarget(scope);
  if (target) return target.refresh();

  const resolveAccountId = () => scope === 'openai' ? 'default' : readLegacyCodexAccountId(scope);
  const id = resolveAccountId();
  if (!id) return;
  const state = currentRuntime();
  if (!accountStillPresent(state, 'openai', id)) return;
  const directory = directoryFor('openai', id);
  await refreshCodexPoolQuotaAfterReset(state, id, () => {
    if (!accountStillPresent(state, 'openai', id) || resolveAccountId() !== id
      || directoryFor('openai', id) !== directory || (id === 'default' && !defaultAccountBound('openai'))
      || [...state.logins].some(([key, login]) => key.startsWith('openai:') && login.accountId === id))
      throw new Error('PRECONDITION_FAILED: Subscription account unavailable');
  });
}

/** Reset/auto-use provider key for a saved OpenAI pool account id (preserves legacy connection ids). */
export function codexResetProviderIdForAccount(accountId: string): string {
  return readLegacyCodexProviderId(accountId) ?? codexResetScope(accountId);
}

async function refreshCodexPoolQuotaAfterReset(
  state: OwnerRuntime,
  id: string,
  assertCurrent: () => void,
  options?: { announceReset?: boolean },
): Promise<void> {
  assertCurrent();
  // A forced read already in progress may still have observed the pre-reset quota.
  await state.flights.get(keyOf('openai', id))?.promise.catch(() => {});
  assertCurrent();
  await snapshot(state, 'openai', id, true, true);
  assertCurrent();
  if (options?.announceReset === false) changed('openai', undefined, 'usage');
  else changed('openai', id);
}

/** Resolve only a saved account of this owner. Default/legacy connections retain their adapters. */
export function pooledCodexResetTarget(
  scope: string,
): (CodexRateLimitResetServiceDeps & { refresh(options?: { announceReset?: boolean }): Promise<void> }) | null {
  if (!scope.startsWith(CODEX_POOL_RESET_PREFIX)) return null;
  const id = scope.slice(CODEX_POOL_RESET_PREFIX.length);
  // The old target must remain the sole lock/settings owner of an imported connection.
  if (readLegacyCodexProviderId(id)) throw new Error('PRECONDITION_FAILED: Use the original account connection');
  const state = currentRuntime();
  const directory = directoryFor('openai', id);
  const assertCurrent = () => {
    assertOwner(state);
    const pool = readPool('openai');
    // Turning off the built-in provider affects only its own accounts (2026-11-13).
    if (!pool || disconnectedFor(pool, 'openai', id) || id === 'default' || !pool.accounts.some(a => a.id === id)
      || directoryFor('openai', id) !== directory
      || state.invalidated.has(keyOf('openai', id))
      || [...state.logins].some(([key, login]) => key.startsWith('openai:') && login.accountId === id))
      throw new Error('PRECONDITION_FAILED: Subscription account unavailable');
  };
  assertCurrent();
  let credentialCurrent = () => false;
  const readAccountIdentity = async () => {
    assertCurrent();
    const auth = await readNativeAccount('openai', directory);
    const tokens = await readNativeCodexTokens(directory);
    assertCurrent();
    if (!auth.authenticated || !auth.identity || !tokens.canDispatch())
      throw new Error('PRECONDITION_FAILED: ChatGPT account changed');
    credentialCurrent = tokens.canDispatch;
    return { email: auth.identity, accountId: tokens.chatgptAccountId };
  };
  return {
    readAccountIdentity,
    readAccountAndRateLimits: () => readNativeCodexAccountAndRateLimits(directory, assertCurrent),
    readRateLimits: async () => {
      assertCurrent();
      const result = await codexAccountRpc(directory, 'account/rateLimits/read', {});
      assertCurrent();
      return result as Awaited<ReturnType<CodexRateLimitResetServiceDeps['readRateLimits']>>;
    },
    consumeResetCredit: async params => {
      // Re-check membership after the reset service has revalidated its account-bound offer.
      assertCurrent();
      const credential = credentialCurrent;
      const canDispatch = () => {
        try { assertCurrent(); return credential(); } catch { return false; }
      };
      if (!canDispatch()) throw new Error('PRECONDITION_FAILED: ChatGPT account changed');
      const result = await codexAccountRpc(directory, 'account/rateLimitResetCredit/consume', params, canDispatch);
      assertCurrent();
      return result as Awaited<ReturnType<CodexRateLimitResetServiceDeps['consumeResetCredit']>>;
    },
    recordRateLimitSnapshot: async () => {
      assertCurrent();
      // The reset service projects only the default bucket. The pool retains its
      // full model table, refreshed once after redemption rather than on every read.
    },
    refresh: (options) => refreshCodexPoolQuotaAfterReset(state, id, assertCurrent, options),
  };
}

/**
 * True when a pool-prefixed reset scope points at a saved pool account that no longer exists
 * (deleted from the pool). Such scopes make every automatic-reset probe fail permanently
 * (#12390: one failed probe plus a warn log per backoff window, capped at 15 minutes — it
 * never self-heals because the account is gone). Imported legacy connections keep their
 * original provider id as the sole settings owner, so they are never "gone"; an unreadable
 * pool file likewise must not be treated as "no accounts" — fail closed and keep the rule.
 */
export function codexPoolResetAccountGone(scope: string): boolean {
  if (!scope.startsWith(CODEX_POOL_RESET_PREFIX)) return false;
  const id = scope.slice(CODEX_POOL_RESET_PREFIX.length);
  if (id === 'default' || readLegacyCodexProviderId(id)) return false;
  const pool = readPool('openai');
  if (!pool) return false;
  return !pool.accounts.some(a => a.id === id);
}

/** Exact task affinity and known fresh quota are both required to wake an existing wait. */
export async function hasRestoredPooledCodexQuota(scope: string, taskId: string, nativeId: string | null | undefined, model?: string | null): Promise<boolean | null> {
  if (!scope.startsWith(CODEX_POOL_RESET_PREFIX)) return null;
  const id = scope.slice(CODEX_POOL_RESET_PREFIX.length);
  const bound = () => (readAccountBinding(`task:${taskId}`, 'openai')
    ?? (nativeId ? readAccountBinding(`native:${nativeId}`, 'openai') : undefined))?.accountId === id;
  if (!bound()) return false;
  const target = pooledCodexResetTarget(scope);
  if (!target) return false;
  const state = currentRuntime();
  const info = await snapshot(state, 'openai', id);
  assertOwner(state);
  const pool = readPool('openai');
  if (!bound() || !pool || disconnectedFor(pool, 'openai', id) || !pool.accounts.some(a => a.id === id && !a.paused)
    || !info.auth.authenticated || info.unavailable) return false;
  const usage = providerGroupMemberUsageState(info.usage ?? {}, model?.replace(/^chatgpt\//, ''), Date.now(), 'codex');
  return usage.quota !== null && !usage.limited;
}
/** Recover affinity from host-owned history metadata, never from pool order or quota.
 * Retain removed aliases so an old task fails closed instead of switching accounts.
 */
export function codexSubscriptionAccountForHistoryHome(historyHome: string): string | undefined {
  const pool = readPool('openai');
  if (!pool) return;
  const ids = new Set([...pool.accounts.map(a => a.id), ...Object.values(pool.legacyCodexAccounts ?? {})]);
  const matches = [...ids].filter(id => path.resolve(directoryFor('openai', id)) === path.resolve(historyHome));
  if (matches.length > 1) throw new Error('Codex history account is ambiguous');
  return matches[0];
}
function updatePool(
  provider: SubscriptionProvider,
  edit: Parameters<typeof updateStoredPool>[1],
): Promise<void> {
  const preserveLegacy = legacyCodexDefault(provider);
  return updateStoredPool(provider, (pool) =>
    edit({
      ...pool,
      ...(preserveLegacy ? { legacyCodexDefault: true } : {}),
    }),
  );
}
function defaultAccountBound(provider: SubscriptionProvider): boolean {
  // Placement is never authorization. A moved CLI profile still needs its owner's existing
  // native binding, and explicit revocation must also stop the profile at its new provider.
  return (
    isNativeProviderAuthBound(provider) &&
    (provider !== 'openai' ||
      legacyCodexDefault(provider) ||
      isNativeProviderAuthSharedSystemCredential(provider))
  );
}
/**
 * Disconnecting the built-in provider stops only the accounts that belong to it. An account that
 * belongs to its own connection again (placement.ts) keeps running under that connection's switch.
 */
function disconnectedFor(
  pool: { disconnected?: boolean } | null | undefined,
  provider: SubscriptionProvider,
  accountId: string,
): boolean {
  return pool?.disconnected === true && accountProviderId(provider, accountId) === provider;
}
/** Explicit reconnect of the existing default CLI route; private legacy Codex logins do not call this. */
export async function attachDefaultSubscriptionPool(provider: SubscriptionProvider): Promise<void> {
  const state = currentRuntime();
  assertOwner(state);
  if (!readPool(provider)?.accounts.some(account => account.id === 'default')) {
    await placeSubscriptionAccount(provider, 'default', provider);
    assertOwner(state);
  }
  await updatePool(provider, (pool) => ({ ...pool, disconnected: false,
    accounts: pool.accounts.some(account => account.id === 'default') ? pool.accounts
      : [...pool.accounts, { ...DEFAULT_SUBSCRIPTION_ACCOUNT }],
  }));
  assertOwner(state);
  state.cache.delete(keyOf(provider, 'default'));
  changed(provider);
}
function assertOwner(state: OwnerRuntime): void {
  if (isAppSessionBoundaryPending() || state.owner !== activeOwnerScopeKey())
    throw new Error('Subscription account owner changed');
}
export function observeSubscriptionAccountUsage(
  account: NativeSubscriptionAccount,
  raw: unknown,
  options?: { claudeTokenVersion?: string | null },
): void {
  try {
    account.assertCurrent();
  } catch {
    return;
  } // Ignore late events after an owner/account disconnect.
  const state = currentRuntime();
  const key = account.id.slice(account.id.indexOf(':') + 1);
  const cached = state.cache.get(key);
  if (!cached) return;
  const provider = key.startsWith('anthropic:') ? 'anthropic' : 'openai';
  const incoming = provider === 'anthropic' ? parseClaudeSdkRateLimitInfo(raw, Date.now()) : null;
  const codexEvent =
    provider === 'openai' && raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : null;
  const previousCodex = cached.usage?.codexUsage;
  const bucketKey = codexLimitBucketKey({
    limitId: typeof codexEvent?.limitId === 'string' ? codexEvent.limitId : null,
  });
  // Notifications contain one bucket directly. Merge it before sanitizing, retaining
  // omitted fields and unrelated model buckets instead of treating it as an RPC reply.
  let codexUsage =
    codexEvent && ('primary' in codexEvent || 'secondary' in codexEvent)
      ? providerGroupCodexUsageSnapshot({
          appServerBuckets: {
            ...previousCodex?.appServerBuckets,
            [bucketKey]: {
              ...previousCodex?.appServerBuckets?.[bucketKey],
              ...codexEvent,
              updatedAt: Date.now(),
            },
          },
          webSnapshot: previousCodex?.webSnapshot,
        })
      : previousCodex;
  if (codexUsage !== previousCodex && codexUsage?.appServerBuckets?.[bucketKey] && codexEvent) {
    const bucket = codexUsage.appServerBuckets[bucketKey];
    const previous = previousCodex?.appServerBuckets?.[bucketKey];
    // Preserve references for fields the event did not observe. This makes the
    // concurrent delta distinguish a repeated 100% event from an omitted window.
    codexUsage = { ...codexUsage, appServerBuckets: {
      ...previousCodex?.appServerBuckets,
      [bucketKey]: { ...bucket,
        primary: 'primary' in codexEvent ? bucket.primary : previous?.primary ?? null,
        secondary: 'secondary' in codexEvent ? bucket.secondary : previous?.secondary ?? null,
      },
    } };
  }
  // Once the ordinary login beside a long-lived token has ended, nothing refreshes the endpoint
  // figures any more: the token's own task events own the percentages from then on.
  const previousClaude = provider === 'anthropic' && cached.auth.longLivedToken?.storedLogin === false
    ? eventOwnedClaudeUsage(cached.usage?.claudeUsage) : cached.usage?.claudeUsage;
  const usage: Usage =
    provider === 'anthropic'
      ? {
          claudeUsage: incoming
            ? mergeClaudeSubscriptionUsageSnapshot(previousClaude ?? null, incoming)
            : cached.usage?.claudeUsage,
        }
      : { ...cached.usage, codexUsage,
        ...(typeof codexEvent?.planType === 'string' ? { codexPlan: codexEvent.planType } : {}),
      };
  // The event updates usage, not the last account/endpoint read. Renewing `at`
  // here lets a stream of SDK events postpone authoritative polling indefinitely.
  // Model discovery uses the auth object to fence outstanding reads. A usage
  // update on the same plan is not a new login or a change of entitlement.
  const plan = usage.codexPlan;
  const planChanged = plan && (plan !== cached.auth.plan || plan !== cached.auth.planType);
  const next = { ...cached, usage,
    // A pending read owns the auth object used by model discovery and applies the final
    // plan. The event's quota is still merged into the pending read.
    ...(planChanged && !cached.quotaPending
      ? { auth: { ...cached.auth, plan, planType: plan } } : {}),
  };
  state.cache.set(key, next);
  if (provider === 'anthropic' && incoming) {
    const throttle = state.claudeUsageThrottle.get(key);
    if (throttle && throttle.identity === cached.auth.identity) {
      throttle.activitySeq += 1;
    } else {
      state.claudeUsageThrottle.set(key, {
        identity: cached.auth.identity,
        backoffMs: 0,
        backoffUntil: 0,
        failedRetryAt: 0,
        activitySeq: 1,
        refreshedActivitySeq: 0,
      });
    }
  }
  void persistUsage(state, provider, key.slice(provider.length + 1), next);
  changed(provider, undefined, 'usage');
  const currentTokenVersion = provider === 'anthropic' && cached.auth.authenticated
    ? cached.auth.longLivedToken?.version : undefined;
  if (provider === 'anthropic' && incoming && currentTokenVersion
    && typeof options?.claudeTokenVersion === 'string' && options.claudeTokenVersion === currentTokenVersion) {
    checkLongLivedTokenAccount(state, key.slice(provider.length + 1), cached, currentTokenVersion, claudeQuotaWindowResets(incoming));
  }
}
function eventOwnedClaudeUsage(usage: NonNullable<Usage['claudeUsage']> | null | undefined) {
  if (!usage) return usage;
  const owned = <T extends { utilizationSource?: string }>(window: T | null | undefined) =>
    window ? { ...window, utilizationSource: 'unified-headers' as const } : window;
  return { ...usage, fiveHour: owned(usage.fiveHour), sevenDay: owned(usage.sevenDay), source: 'unified-headers' as const };
}
/**
 * The first task a long-lived token runs says which account it spends: its quota windows either
 * match the ordinary login kept beside it or they do not. The verdict is kept with the account
 * until the token is replaced. A mismatch is confirmed against a fresh read before it is recorded,
 * so one stale reading never takes an account out of use.
 */
function checkLongLivedTokenAccount(
  state: OwnerRuntime,
  id: string,
  cached: AccountSnapshot,
  expectedTokenVersion: string,
  token: ClaudeQuotaWindowResets | undefined,
): void {
  if (state.tokenChecks.has(id)) return;
  const record = readPool('anthropic')?.accounts.find(account => account.id === id)?.longLivedToken;
  if (record?.verification) return;
  const first = compareClaudeQuotaWindows(token, cached.storedLoginResets, Date.now());
  if (first === 'unknown') return;
  const runToken = Symbol('token-check');
  const mutationEpoch = state.tokenMutationEpoch.get(id) ?? 0;
  const expectedMintedAt = record?.mintedAt;
  const beforeSeq = cached.storedLoginResetsSeq ?? 0;
  state.tokenChecks.set(id, runToken);
  const stillSameToken = (latest?: AccountSnapshot | null): boolean => {
    if (!isCurrentRuntime(state)) return false;
    if ((state.tokenMutationEpoch.get(id) ?? 0) !== mutationEpoch) return false;
    const currentRecord = readPool('anthropic')?.accounts.find(account => account.id === id)?.longLivedToken;
    if (currentRecord?.verification || currentRecord?.mintedAt !== expectedMintedAt) return false;
    const snap = latest ?? state.cache.get(keyOf('anthropic', id));
    return snap?.auth.authenticated === true && snap.auth.longLivedToken?.version === expectedTokenVersion;
  };
  void (async () => {
    let verdict: ReturnType<typeof compareClaudeQuotaWindows> = first;
    if (verdict === 'different') {
      // Finish any earlier read before starting a fresh forced read of both account and ordinary-login quota.
      await state.flights.get(keyOf('anthropic', id))?.promise.catch(() => {});
      if (!stillSameToken()) return;
      const fresh = await snapshot(state, 'anthropic', id, true, true).catch(() => null);
      if (!fresh || !stillSameToken(fresh)) return;
      // Do not mark mismatch if the re-read fell back to cached quota rather than fetching fresh windows.
      if ((fresh.storedLoginResetsSeq ?? 0) <= beforeSeq) return;
      verdict = compareClaudeQuotaWindows(token, fresh.storedLoginResets, Date.now());
    }
    if (verdict === 'unknown') return;
    assertOwner(state);
    if (!stillSameToken()) return;
    let wrote = false;
    await updatePool('anthropic', (pool) => {
      assertOwner(state);
      if ((state.tokenMutationEpoch.get(id) ?? 0) !== mutationEpoch) return pool;
      return { ...pool, accounts: pool.accounts.map(account => {
        if (account.id !== id) return account;
        if (account.longLivedToken?.verification || account.longLivedToken?.mintedAt !== expectedMintedAt) return account;
        if (state.cache.get(keyOf('anthropic', id))?.auth.longLivedToken?.version !== expectedTokenVersion) return account;
        wrote = true;
        return { ...account, longLivedToken: { ...account.longLivedToken, verification: verdict === 'same' ? 'verified' as const : 'mismatch' as const } };
      }) };
    });
    if (!wrote) return;
    assertOwner(state);
    if (verdict === 'different') {
      log.warn('long-lived token does not match the account', { accountId: id });
      // The next read reports the mismatch and stops assigning the account.
      await state.flights.get(keyOf('anthropic', id))?.promise.catch(() => {});
      if ((state.tokenMutationEpoch.get(id) ?? 0) === mutationEpoch) {
        state.cache.delete(keyOf('anthropic', id));
      }
    }
    changed('anthropic');
  })().catch(() => {}).finally(() => {
    if (state.tokenChecks.get(id) === runToken) state.tokenChecks.delete(id);
  });
}
/**
 * Keep the owner-local notes of a long-lived token in step with what the official CLI reports,
 * and apply a recorded account mismatch: such a token spends some other account's quota, so the
 * account is not assigned until the token is replaced or removed.
 */
async function settleLongLivedTokenRecord(
  state: OwnerRuntime,
  id: string,
  auth: AccountSnapshot['auth'],
): Promise<AccountSnapshot['auth']> {
  const record = readPool('anthropic')?.accounts.find((account) => account.id === id)?.longLivedToken;
  const token = auth.authenticated ? auth.longLivedToken : undefined;
  if (!token) {
    // The token is gone (removed here, or by hand): its notes go with it.
    if (record && !auth.errorReason) {
      await updatePool('anthropic', (pool) => {
        assertOwner(state);
        return { ...pool, accounts: pool.accounts.map((account) => {
          if (account.id !== id) return account;
          const rest = { ...account };
          delete rest.longLivedToken;
          return rest;
        }) };
      });
      assertOwner(state);
    }
    return auth;
  }
  if (token.storedLogin && (record?.plan !== auth.plan || record?.planTier !== auth.planTier
    || record?.planDisplayName !== auth.planDisplayName)) {
    await updatePool('anthropic', (pool) => {
      assertOwner(state);
      return { ...pool, accounts: pool.accounts.map((account) => account.id === id
        ? { ...account, longLivedToken: { ...account.longLivedToken,
          plan: auth.plan, planTier: auth.planTier, planDisplayName: auth.planDisplayName } }
        : account) };
    });
    assertOwner(state);
  }
  return record?.verification === 'mismatch'
    ? { authenticated: false, ...(auth.identity ? { identity: auth.identity } : {}),
      errorReason: 'token_account_mismatch', longLivedToken: token }
    : auth;
}
function settingsTokenWithoutLogin(auth: AccountSnapshot['auth']): boolean {
  return auth.longLivedToken?.source === 'settings' && auth.longLivedToken.storedLogin !== true;
}
/** Whether account selection may start on a snapshot whose Codex quota is still being read. */
function selectionMayUseSnapshot(entry: AccountSnapshot, quota: CodexSelectionQuota, now: number): boolean {
  return quota === 'known' || (quota === 'recent' && !!entry.usage?.codexUsage
    && entry.usageAt !== undefined && now - entry.usageAt < CODEX_SELECTION_RECENT_QUOTA_MS);
}
function claudeUsageResetTimesMs(snapshot: Usage['claudeUsage'] | null | undefined): number[] {
  if (!snapshot) return [];
  const out: number[] = [];
  const fiveHour = epochSecondsToMs(snapshot.fiveHour?.resetsAt);
  const sevenDay = epochSecondsToMs(snapshot.sevenDay?.resetsAt);
  if (fiveHour !== null) out.push(fiveHour);
  if (sevenDay !== null) out.push(sevenDay);
  for (const item of snapshot.scoped ?? []) {
    const resetAt = epochSecondsToMs(item.resetsAt);
    if (resetAt !== null) out.push(resetAt);
  }
  return out;
}

function hasLiveClaudeQuotaWindow(snapshot: Usage['claudeUsage'] | null | undefined, nowMs: number): boolean {
  if (!snapshot) return false;
  const live = (w: { utilization?: unknown; resetsAt?: number | null } | null | undefined) =>
    typeof w?.utilization === 'number'
    && Number.isFinite(w.utilization)
    && (w.resetsAt == null || !Number.isFinite(w.resetsAt) || w.resetsAt <= 0 || w.resetsAt * 1000 > nowMs);
  return live(snapshot.fiveHour) || live(snapshot.sevenDay)
    || (snapshot.scoped ?? []).some((w) => live(w));
}

function claudeUsageThrottleFor(state: OwnerRuntime, key: string, identity: string | undefined) {
  const existing = state.claudeUsageThrottle.get(key);
  if (existing && existing.identity === identity) return existing;
  const created = { identity, backoffMs: 0, backoffUntil: 0, failedRetryAt: 0, activitySeq: 0, refreshedActivitySeq: 0 };
  state.claudeUsageThrottle.set(key, created);
  return created;
}

function deferredSnapshot() {
  let resolve!: (value: AccountSnapshot | null) => void;
  const promise = new Promise<AccountSnapshot | null>((done) => { resolve = done; });
  return { promise, resolve };
}
async function snapshot(
  state: OwnerRuntime,
  provider: SubscriptionProvider,
  id: string,
  force = false,
  forceUsage = false,
  /** Only account selection and runtime authentication can proceed with pending quota. */
  quota: CodexSelectionQuota = 'read',
  /** Passive display callers (shared quota polling) use adaptive idle throttling & backoff. */
  passiveUsage = false,
): Promise<AccountSnapshot> {
  assertOwner(state);
  const key = keyOf(provider, id);
  const cached = state.cache.get(key);
  const ttl = cached?.unavailable ? cached.retryDelayMs ?? ACCOUNT_SNAPSHOT_FAILURE_TTL_MS : ACCOUNT_SNAPSHOT_TTL_MS;
  // Quota consumers join the read for its full result.
  if (!force && cached && Date.now() - cached.at < ttl
    && (!cached.quotaPending || selectionMayUseSnapshot(cached, quota, Date.now()))
    && (id !== 'default' || defaultAccountBound(provider))) return cached;
  const readCurrent = async (reading: Promise<AccountSnapshot>): Promise<AccountSnapshot> => {
    const result = await reading;
    // The first native status read can publish a login notification before it
    // returns. That invalidates this old read without installing a signed-out
    // snapshot. Re-read the new generation for every joined caller; a logout
    // installs an explicit false snapshot and must never take this branch.
    if (provider === 'anthropic' && id === 'default')
      return state.cache.get(key) ?? snapshot(state, provider, id, false, forceUsage);
    return result;
  };
  const usableEarly = (entry: AccountSnapshot | null): entry is AccountSnapshot => {
    assertOwner(state);
    return !!entry && state.cache.get(key)?.auth === entry.auth
      && (id !== 'default' || defaultAccountBound(provider))
      && selectionMayUseSnapshot(entry, quota, Date.now());
  };
  const pending = state.flights.get(key);
  if (pending) {
    if (pending.early && quota !== 'read' && !force && !forceUsage) {
      const early = await pending.early;
      if (usableEarly(early)) return early;
    }
    if (!forceUsage || pending.forceUsage) return readCurrent(pending.promise);
    // A normal read may reuse its cached quota. A manual refresh waits for it,
    // then starts one fresh read shared by any other concurrent refreshes.
    await pending.promise;
    return snapshot(state, provider, id, force, forceUsage, quota);
  }
  const directory = directoryFor(provider, id);
  const defaultCodexAuthEpoch = state.defaultCodexAuthEpoch;
  const defaultClaudeAuthEpoch = state.defaultClaudeAuthEpoch;
  // Ordinary Codex reads may publish the login before their quota read (CodexSelectionQuota).
  // Forced reads (login confirmation, manual refresh) keep publishing only their final result.
  const early = provider === 'openai' && !force && !forceUsage ? deferredSnapshot() : undefined;
  let earlySnapshot: AccountSnapshot | undefined;
  let beforeEarly: AccountSnapshot | undefined;
  const flight = (async (): Promise<AccountSnapshot> => {
    const startedAt = Date.now();
    let result: AccountSnapshot;
    let observedUsage = false;
    if (id === 'default' && !defaultAccountBound(provider)) {
      result = { auth: { authenticated: false }, at: Date.now() };
    } else {
      try {
        const imported = provider === 'openai' ? readLegacyCodexProviderId(id) : undefined;
        const linked = readPool(provider)?.accounts.find(account => account.id === id)?.linkedLogin;
        const expectedIdentity = linked?.identity ?? (provider === 'anthropic'
          ? readPool(provider)?.accounts.find((account) => account.id === id)?.reloginIdentity
          : undefined);
        let auth: AccountSnapshot['auth'] = imported
          ? await readLegacyCodexProviderAccount(imported, directory)
          : id === 'default' && legacyCodexDefault(provider)
            ? await readLegacyCodexAccount()
            : expectedIdentity || (provider === 'anthropic' && force)
              ? await readNativeAccount(provider, directory, { force: true })
              : await readNativeAccount(provider, directory);
        if (provider === 'anthropic' && auth.authenticated && auth.longLivedToken && !auth.identity) {
          // A long-lived token cannot say whose it is. Once the ordinary login beside it has ended,
          // the account keeps the identity and plan that login last confirmed.
          const saved = readPool(provider)?.accounts.find((account) => account.id === id);
          const identity = saved?.reloginIdentity ?? saved?.lastConfirmedIdentity;
          auth = { ...auth, ...(identity ? { identity } : {}),
            plan: auth.plan ?? saved?.longLivedToken?.plan,
            planTier: auth.planTier ?? saved?.longLivedToken?.planTier,
            planDisplayName: auth.planDisplayName ?? saved?.longLivedToken?.planDisplayName };
        }
        if (expectedIdentity && (!auth.authenticated
          || auth.identity?.trim().toLowerCase() !== expectedIdentity.toLowerCase())) {
          // A cancelled/wrong browser login may already have changed the native profile.
          // Keep the original identity until that same account has been confirmed again.
          auth = {
            authenticated: false,
            identity: expectedIdentity,
            ...(auth.authenticated ? { errorReason: 'account_mismatch' } : {}),
          };
        }
        if (provider === 'anthropic') {
          assertOwner(state);
          const confirmedIdentity = auth.authenticated ? auth.identity?.trim() : undefined;
          const saved = readPool(provider)?.accounts.find((account) => account.id === id);
          if (confirmedIdentity && confirmedIdentity.length <= 320
            && saved && saved.lastConfirmedIdentity !== confirmedIdentity) {
            await updatePool(provider, (pool) => {
              assertOwner(state);
              return { ...pool, accounts: pool.accounts.map((account) => account.id === id
                && (!account.reloginIdentity || account.reloginIdentity.toLowerCase() === confirmedIdentity.toLowerCase())
                ? { ...account, lastConfirmedIdentity: confirmedIdentity } : account) };
            });
            assertOwner(state);
          } else if (!auth.authenticated && !auth.identity && saved?.lastConfirmedIdentity) {
            auth = { ...auth, identity: saved.lastConfirmedIdentity };
          }
          auth = await settleLongLivedTokenRecord(state, id, auth);
        }
        // Email alone cannot distinguish ChatGPT workspaces. Reuse the host-only native
        // auth reader and publish only a digest, never the account id or credential.
        let accountKey: string | undefined;
        let codexImageAuth: true | undefined;
        if (provider === 'openai' && auth.authenticated) {
          try {
            const native = await readNativeCodexTokens(directory);
            if (native.canDispatch()) {
              if (auth.identity) accountKey = codexAccountDisplayKey(auth.identity, native.chatgptAccountId);
              if (native.accessToken?.trim() && native.chatgptAccountId?.trim()) codexImageAuth = true;
            }
          } catch { /* Chat can use native login even when the media bridge has no credentials. */ }
        }
        if (linked?.accountKey && auth.authenticated && accountKey !== linked.accountKey) {
          auth = { authenticated: false, identity: linked.identity, errorReason: 'account_mismatch' };
          accountKey = undefined;
          codexImageAuth = undefined;
        }
        const invalidated = state.invalidated.get(key);
        if (provider === 'openai' && invalidated && auth.authenticated) {
          const current = await readNativeCodexTokens(directory);
          if (current.accessToken === invalidated.token)
            auth = { ...auth, authenticated: false, errorReason: invalidated.reason };
          else if (state.invalidated.get(key) === invalidated) state.invalidated.delete(key);
        }
        // Auth reads yield: quota events may have replaced the captured cache.
        let current = state.cache.get(key);
        const confirmed = { auth, accountKey, at: Date.now() };
        const fingerprint = auth.authenticated ? usageFingerprint(provider, confirmed) : undefined;
        let previousFingerprint = current?.auth.authenticated ? usageFingerprint(provider, current) : undefined;
        if (!current?.usage && fingerprint) {
          const beforeRestore = current;
          const savedUsage = await readSavedUsage(provider, id);
          assertOwner(state);
          // A task event may have arrived while SQLite was answering.
          const afterRestore = state.cache.get(key);
          if (afterRestore?.auth.authenticated) previousFingerprint = usageFingerprint(provider, afterRestore);
          previousFingerprint ??= typeof savedUsage?.accountFingerprint === 'string' ? savedUsage.accountFingerprint : undefined;
          const restored = restoreUsage(provider, confirmed, savedUsage, fingerprint);
          current = afterRestore !== beforeRestore ? afterRestore ?? restored : restored;
        }
        if (fingerprint && previousFingerprint !== fingerprint
          && accountStillPresent(state, provider, id)) clearSlotCapacity(provider, id);
        const sameAccount = (previous: AccountSnapshot | undefined) => previous?.auth.identity === auth.identity
          && (provider !== 'openai' || (!!accountKey && previous?.accountKey === accountKey));
        const claudeThrottle = provider === 'anthropic' && auth.authenticated
          ? claudeUsageThrottleFor(state, key, auth.identity)
          : undefined;
        const claudeAttemptSeq = claudeThrottle?.activitySeq ?? 0;
        const reuseUsage =
          !forceUsage &&
          sameAccount(current) &&
          (provider === 'anthropic' && claudeThrottle
            ? passiveUsage
              ? !shouldRefreshAdaptiveQuota({
                  now: Date.now(),
                  lastRefreshAt: current?.usageAt ?? 0,
                  hasActivitySinceRefresh: claudeThrottle.activitySeq > claudeThrottle.refreshedActivitySeq,
                  resetsAtMs: claudeUsageResetTimesMs(current?.usage?.claudeUsage),
                  backoffUntil: claudeThrottle.backoffUntil,
                  timing: ADAPTIVE_QUOTA_TIERS.claudeCli,
                })
              : (claudeThrottle.failedRetryAt > Date.now()
                || (current?.usageAt !== undefined && Date.now() - current.usageAt < SUBSCRIPTION_USAGE_TTL_MS))
            : current?.usageAt !== undefined &&
              Date.now() - current.usageAt < SUBSCRIPTION_USAGE_TTL_MS);
        // The login is settled; only the Codex quota read remains. Let account selection start on
        // the login now while this read continues. A legacy login has no plan metadata until
        // quota arrives. Keep its auth object stable for the model read started with this login.
        if (early && auth.authenticated && !reuseUsage
          && !(id === 'default' && state.defaultCodexAuthEpoch !== defaultCodexAuthEpoch)) {
          assertOwner(state);
          const known = sameAccount(current) ? current : undefined;
          beforeEarly = state.cache.get(key);
          earlySnapshot = {
            ...(accountKey ? { accountKey } : {}),
            ...(codexImageAuth ? { codexImageAuth } : {}),
            auth: { ...auth, planType: auth.planType ?? auth.plan },
            ...(known?.usage ? { usage: known.usage } : {}),
            at: Date.now(),
            ...(known?.usageAt !== undefined ? { usageAt: known.usageAt } : {}),
            quotaPending: true,
          };
          state.cache.set(key, earlySnapshot);
          early.resolve(earlySnapshot);
        }
        let readSucceeded = false;
        let storedLoginResets = sameAccount(current) ? current?.storedLoginResets : undefined;
        let storedLoginResetsSeq = sameAccount(current) ? current?.storedLoginResetsSeq : undefined;
        let usage = auth.authenticated
          ? reuseUsage
            ? current?.usage
            : await readNativeAccountUsage(provider, directory).catch(() => undefined).then(value => {
                if (!value || (provider === 'anthropic' && value.claudeUsage === null)) {
                  if (claudeThrottle) {
                    const failedNow = Date.now();
                    claudeThrottle.backoffMs = nextExponentialBackoffMs(
                      claudeThrottle.backoffMs,
                      ADAPTIVE_QUOTA_TIERS.claudeCli,
                    );
                    claudeThrottle.backoffUntil = failedNow + claudeThrottle.backoffMs;
                    claudeThrottle.failedRetryAt = failedNow + SUBSCRIPTION_USAGE_TTL_MS;
                  }
                  const latest = state.cache.get(key);
                  const prior = sameAccount(latest) && latest?.usage ? latest
                    : sameAccount(current) ? current : undefined;
                  if (!value) return prior?.usage;
                  // An empty reply also needs a retry, even when no live window can be shown.
                  if (prior?.usage?.claudeUsage && auth.plan === prior.auth.plan
                    && hasLiveClaudeQuotaWindow(prior.usage.claudeUsage, Date.now())) {
                    return prior.usage;
                  }
                  storedLoginResets = undefined;
                  return value;
                }
                readSucceeded = true;
                observedUsage = true;
                if (provider === 'anthropic') {
                  if (claudeThrottle) {
                    claudeThrottle.backoffMs = 0;
                    claudeThrottle.backoffUntil = 0;
                    claudeThrottle.failedRetryAt = 0;
                    claudeThrottle.refreshedActivitySeq = Math.max(
                      claudeThrottle.refreshedActivitySeq,
                      claudeAttemptSeq,
                    );
                  }
                  storedLoginResets = claudeQuotaWindowResets(value.claudeUsage);
                  storedLoginResetsSeq = ++state.storedLoginReadSeq;
                }
                return value;
              })
          : undefined;
        const latest = state.cache.get(key);
        // Startup can invalidate this login while quota is in flight. A late quota reply
        // cannot restore that login, and must not leave quota readers on an unfinished entry.
        if (earlySnapshot && latest?.auth !== earlySnapshot.auth) {
          assertOwner(state);
          return latest ?? { auth: { authenticated: false }, at: 0 };
        }
        const eventDuringRead = auth.authenticated && sameAccount(latest)
          && latest?.usage !== current?.usage;
        // A successful read owns the full snapshot; overlay only concurrent
        // events, not the old endpoint fields carried along in the event cache.
        if (eventDuringRead && usage !== latest?.usage) {
          if (provider === 'anthropic' && latest?.usage?.claudeUsage) {
            usage = { ...usage, claudeUsage: usage?.claudeUsage ? mergeClaudeSubscriptionUsageDuringRead(
              current?.usage?.claudeUsage, usage.claudeUsage, latest.usage.claudeUsage,
            ) : latest.usage.claudeUsage };
          } else if (provider === 'openai' && latest?.usage?.codexUsage) {
            const buckets = { ...usage?.codexUsage?.appServerBuckets };
            for (const [id, bucket] of Object.entries(latest.usage.codexUsage.appServerBuckets ?? {})) {
              const previous = current?.usage?.codexUsage?.appServerBuckets?.[id];
              if (bucket === previous) continue;
              // Omitted event fields still belong to the fresh RPC result.
              const delta = Object.fromEntries(Object.entries(bucket).filter(([field, value]) => {
                if (value === previous?.[field as keyof typeof previous]) return false;
                if (field === 'primary' || field === 'secondary') {
                  const eventReset = bucket[field]?.resetsAt;
                  const readReset = buckets[id]?.[field]?.resetsAt;
                  if (eventReset != null && readReset != null && eventReset < readReset) return false;
                }
                return true;
              }));
              buckets[id] = { ...buckets[id], ...delta,
                updatedAt: Math.max(bucket.updatedAt ?? 0, buckets[id]?.updatedAt ?? 0) } as typeof bucket;
            }
            usage = { ...usage, codexUsage: providerGroupCodexUsageSnapshot({
              ...usage?.codexUsage, appServerBuckets: buckets,
            }) };
          }
        }
        const plan = auth.plan ?? usage?.codexPlan
          ?? (earlySnapshot && eventDuringRead ? latest?.usage?.codexPlan : undefined);
        const planType = auth.planType ?? plan;
        if (earlySnapshot) {
          earlySnapshot.auth.plan = plan;
          earlySnapshot.auth.planType = planType;
        }
        result = {
          ...(accountKey ? { accountKey } : {}),
          ...(codexImageAuth ? { codexImageAuth } : {}),
          auth: earlySnapshot?.auth ?? { ...auth, plan, ...(provider === 'openai' ? { planType } : {}) },
          usage: provider === 'openai' && usage ? { ...usage, codexPlan: planType } : usage,
          ...(storedLoginResets ? { storedLoginResets } : {}),
          ...(storedLoginResetsSeq !== undefined ? { storedLoginResetsSeq } : {}),
          at: Date.now(),
          usageAt: usage?.claudeUsage === null ? undefined
            : reuseUsage || !readSucceeded ? current?.usageAt
            : eventDuringRead && usage === latest?.usage ? latest?.usageAt : Date.now(),
        };
        observedUsage ||= !!current?.usage && (current.auth.plan !== result.auth.plan
          || current.auth.planTier !== result.auth.planTier || current.auth.planDisplayName !== result.auth.planDisplayName
          || current.auth.planType !== result.auth.planType);
      } catch (error) {
        assertOwner(state);
        const account = provider === 'anthropic'
          ? readPool(provider)?.accounts.find((account) => account.id === id) : undefined;
        // A failed read says nothing about who is signed in: keep the identity this owner last
        // saw for the same slot, so the row does not turn into a nameless, signed-out-looking one.
        const lastRead = state.cache.get(key);
        const identity = account?.reloginIdentity ?? account?.lastConfirmedIdentity
          ?? (lastRead?.auth.authenticated || lastRead?.unavailable ? lastRead.auth.identity : undefined);
        // 这条日志是「重启后发不出去」唯一可查的线索。**不记 error.message**：读取链里有
        // auth.json 的 JSON.parse，解析失败的 message 会带上文件片段(可能含 token)。
        // 耗时与错误类型已足够分辨：近 0ms 多为 CLI 未就绪 / spawn 失败，15s 是读超时，
        // SyntaxError 指向 auth.json 损坏。
        log.warn('subscription account read failed', {
          provider,
          accountId: id,
          elapsedMs: Date.now() - startedAt,
          error: error instanceof Error ? error.name : typeof error,
          unreachable: isAccountServiceUnreachable(error),
        });
        // Keep showing the sign-in this slot last confirmed. After a restart there is none in
        // memory; a Codex model list saved for this slot is that evidence (cleared on sign-out).
        // A pending re-login has not confirmed anyone yet, so it keeps nothing.
        const lastConfirmed = account?.reloginIdentity ? undefined
          : lastRead ? (lastRead.unavailable ? lastRead.lastConfirmed
            : lastRead.auth.authenticated ? { auth: lastRead.auth, accountKey: lastRead.accountKey } : undefined)
          : provider === 'openai' ? await savedCodexSignIn(id, identity) : undefined;
        result = {
          auth: { authenticated: false, ...(identity ? { identity } : {}) },
          unavailable: true,
          ...(isAccountServiceUnreachable(error) ? {
            unreachable: true,
            ...(provider === 'openai' ? { retryDelayMs: Math.min(60_000,
              lastRead?.retryDelayMs ? 2 * lastRead.retryDelayMs : ACCOUNT_SNAPSHOT_FAILURE_TTL_MS) } : {}),
          } : {}),
          ...(lastConfirmed ? { lastConfirmed } : {}),
          at: Date.now(),
        };
      }
    }
    assertOwner(state);
    if (provider === 'openai' && id === 'default' && state.defaultCodexAuthEpoch !== defaultCodexAuthEpoch)
      return state.cache.get(key) ?? { auth: { authenticated: false }, at: 0 };
    if (provider === 'anthropic' && id === 'default' && state.defaultClaudeAuthEpoch !== defaultClaudeAuthEpoch)
      return state.cache.get(key) ?? { auth: { authenticated: false }, at: 0 };
    if (result.usage?.claudeUsage) result = { ...result, usage: { ...result.usage, claudeUsage: {
      ...result.usage.claudeUsage, subscriptionType: result.auth.plan,
      planTier: result.auth.planTier, planDisplayName: result.auth.planDisplayName,
      accountFingerprint: usageFingerprint(provider, result),
    } } };
    // The early snapshot (or a quota event applied to it) is this read's own intermediate state:
    // announcements compare against what was cached before the read, exactly as without it.
    const latestEntry = state.cache.get(key);
    const previous = earlySnapshot && latestEntry?.quotaPending && latestEntry.auth === earlySnapshot.auth
      ? beforeEarly : latestEntry;
    state.cache.set(key, result);
    if (!result.auth.authenticated && !result.unavailable && (!previous || previous.auth.authenticated)) {
      await writeStoredAccountUsage(provider, id, null, () => accountStillPresent(state, provider, id)
        && state.cache.get(key) === result).catch(() => log.warn('Account quota persistence unavailable'));
    } else if (observedUsage) await persistUsage(state, provider, id, result);
    // A confirmed sign-out ends the saved list's role as offline sign-in evidence, also after an
    // outage (previous unreadable) or at the first read after a restart.
    if (provider === 'openai' && !result.auth.authenticated && !result.unavailable
      && (!previous || previous.auth.authenticated || previous.unavailable)) {
      await clearSignedOutCodexModels(state, id, () => state.cache.get(key) === result);
    }
    assertOwner(state);
    // Only a change between readable and unreadable is announced, so every open view follows a
    // recovered (or lost) connection; repeated failures within the failure TTL stay quiet.
    const availabilityChanged = !!cached && (previous?.unavailable === true) !== (result.unavailable === true);
    if (provider === 'anthropic') publishClaudeCatalogChange(state);
    else if (!availabilityChanged) publishCodexCatalogChange(state);
    if (availabilityChanged) changed(provider);
    noteSignInEvidence(state, provider, previous, result);
    return result;
  })();
  state.flights.set(key, { promise: flight, forceUsage, ...(early ? { early: early.promise } : {}) });
  void flight
    .finally(() => {
      state.flights.delete(key);
      early?.resolve(null);
    })
    .catch(() => {});
  if (early && quota !== 'read') {
    const value = await early.promise;
    if (usableEarly(value)) return value;
  }
  return readCurrent(flight);
}

/**
 * The pool behind a provider id (placement.ts): built-in providers, providers Cindy created for
 * subscription accounts and registered legacy Codex connections. `off` is the built-in provider's
 * own disconnect switch, which never stops the accounts of other providers.
 */
function poolFor(providerId: string) {
  const ref = resolveSubscriptionPoolProvider(providerId);
  if (!ref) return null;
  const pool = readPool(ref.kind);
  return pool ? { ref, kind: ref.kind, pool, off: pool.disconnected === true && ref.providerId === ref.kind } : null;
}
/**
 * The accounts a provider serves its tasks with: its own, or — once merged into another provider
 * with none left — the account it pins for its old tasks (placement.ts pinnedOwnAccount). Without
 * this a merged created provider read as disconnected and its old tasks could not send
 * (found in an isolated sandbox with two real Codex accounts, 2026-11-13).
 */
function servingAccounts(found: NonNullable<ReturnType<typeof poolFor>>) {
  const { kind, pool, ref } = found;
  const pinned = ref.providerId === kind ? undefined : pinnedOwnAccount(ref);
  return pinned
    ? pool.accounts.filter((account) => account.id === pinned && !disconnectedFor(pool, kind, account.id))
    : providerAccounts(kind, pool.accounts, ref.providerId);
}
/** Read-only cached aggregate for provider catalog/auth gates; no account identity leaves it. */
export function hasConnectedSubscriptionPool(
  providerId: string,
  options: { includeBoundAccounts?: boolean } = {},
): boolean {
  const found = poolFor(providerId);
  if (!found || (found.off && !options.includeBoundAccounts)) return false;
  const state = currentRuntime();
  const historical = options.includeBoundAccounts ? readProviderBoundAccountIds(found.kind, providerId) : new Set<string>();
  const serving = new Set(servingAccounts(found).map(account => account.id));
  return found.pool.accounts.filter(account => (serving.has(account.id) || historical.has(account.id))
    && !disconnectedFor(found.pool, found.kind, account.id))
    .some(account => state.cache.get(keyOf(found.kind, account.id))?.auth.authenticated === true);
}

/** Settings readiness: direct, usable members with image OAuth, not chat or historical aliases. */
export function hasCreatedOpenAiImageAuth(providerId: string): boolean {
  const state = runtime;
  if (!state || !isCurrentRuntime(state)) return false;
  const found = poolFor(providerId);
  if (found?.kind !== 'openai' || !found.ref.created) return false;
  return providerAccounts('openai', found.pool.accounts, providerId).some(account => {
    const cached = state.cache.get(keyOf('openai', account.id));
    const legacy = readLegacyCodexProviderId(account.id);
    return !account.paused && cached?.auth.authenticated === true && cached.codexImageAuth === true
      && !cached.unavailable && (account.id !== 'default' || defaultAccountBound('openai'))
      && ![...state.logins].some(([key, login]) => key.startsWith('openai:') && login.accountId === account.id)
      && (!legacy || legacyCodexAccountCanRun(legacy, subscriptionImageModelId(legacy), { remote: false, newRoute: true }));
  });
}

/**
 * What the last completed read of an account showed, without reading again. A failed read is
 * cached as signed out with `unavailable`; that is not evidence of a sign-out, so it is unknown.
 */
export function subscriptionAccountSignInEvidence(kind: SubscriptionProvider, accountId: string): 'signed-in' | 'signed-out' | 'unknown' {
  return signInEvidenceOf(currentRuntime().cache.get(keyOf(kind, accountId)));
}
type CachedAccount = ReturnType<OwnerRuntime['cache']['get']>;
function signInEvidenceOf(cached: CachedAccount): 'signed-in' | 'signed-out' | 'unknown' {
  if (!cached || cached.unavailable) return 'unknown';
  return cached.auth.authenticated ? 'signed-in' : 'signed-out';
}
/** Notified when a read changes what {@link subscriptionAccountSignInEvidence} reports for an account. */
export function onSubscriptionAccountSignInEvidenceChanged(listener: (provider: SubscriptionProvider) => void): () => void {
  signInEvidenceListeners.add(listener);
  return () => { signInEvidenceListeners.delete(listener); };
}
function noteSignInEvidence(state: OwnerRuntime, provider: SubscriptionProvider, previous: CachedAccount, next: CachedAccount): void {
  if (state !== runtime || state.owner !== activeOwnerScopeKey() || signInEvidenceOf(previous) === signInEvidenceOf(next)) return;
  for (const listener of signInEvidenceListeners) {
    try { listener(provider); } catch { /* Observers cannot invalidate a completed account read. */ }
  }
}

export interface LocalSubscriptionAccountSource {
  id: string;
  label: string;
  accountKey?: string;
  paused: boolean;
  usable: boolean;
  running: number;
  supportedModelIds?: ReadonlySet<string>;
  apiConnectionId?: string;
}

/**
 * Synchronous, side-effect-free projection of a local subscription pool's individual accounts
 * (plus any OpenAI API key members merged into it) for Smart Routing flat source expansion.
 */
export function listSubscriptionPoolSources(providerId: string): LocalSubscriptionAccountSource[] | null {
  const found = poolFor(providerId);
  if (!found || found.off) return null;
  const state = currentRuntime();
  const nativeRaw = providerAccounts(found.kind, found.pool.accounts, found.ref.providerId);
  const nativeItems = nativeRaw
    .filter((account) => {
      if (account.id !== 'default') return true;
      if (!defaultAccountBound(found.kind) && !account.lastConfirmedIdentity) return false;
      const cached = state.cache.get(keyOf(found.kind, account.id));
      const unusedDefault = cached !== undefined
        && !account.lastConfirmedIdentity
        && !cached.auth.authenticated
        && !cached.auth.identity
        && !cached.unavailable;
      return !unusedDefault;
    })
    .map((account) => {
      const cached = state.cache.get(keyOf(found.kind, account.id));
      const disconnected = disconnectedFor(found.pool, found.kind, account.id);
      const accountKey = cached?.auth.authenticated && !cached.unavailable && cached.accountKey ? cached.accountKey : undefined;
      const label = readSubscriptionAccountName(found.kind, account.id)?.trim()
        || cached?.auth.identity?.trim()
        || account.lastConfirmedIdentity?.trim()
        || '';
      const codexCatalog = found.kind === 'openai' && !readLegacyCodexProviderId(account.id)
        ? state.codexModels.get(account.id)
        : undefined;
      const supportedModelIds = codexCatalog && cached?.auth.authenticated
        && sameCodexModelAccount(codexCatalog, cached)
        && codexCatalog.failedAt === undefined
        ? new Set(codexCatalog.models.map((entry) => entry.id))
        : undefined;
      return {
        id: account.id,
        label,
        ...(accountKey ? { accountKey } : {}),
        paused: account.paused,
        running: state.running.get(keyOf(found.kind, account.id))?.size ?? 0,
        usable: !account.paused && !disconnected && (!cached || (cached.auth.authenticated && !cached.unavailable)),
        ...(supportedModelIds ? { supportedModelIds } : {}),
      };
    });
  const groupedNative = accountProfileGroups(state, found.kind, nativeItems, (item) => item.accountKey).map((group) => {
    if (group.length === 1) return group[0];
    const primary = group.find((item) => item.usable) ?? group[0];
    return {
      ...primary,
      paused: group.every((item) => item.paused),
      running: group.reduce((sum, item) => sum + item.running, 0),
      usable: group.some((item) => item.usable),
    };
  });
  const apiItems: LocalSubscriptionAccountSource[] = found.kind === 'openai'
    ? apiKeyPoolMembers(found.ref.providerId).map((member) => {
        const connection = getActiveCatalog().providers.find((row) => row.id === member.connectionId);
        const checks = connection ? openAiGroupAccountResult(connection).checks ?? [] : [];
        return {
          id: member.id,
          label: connection?.name ?? member.connectionId,
          paused: member.paused,
          running: state.running.get(keyOf(found.kind, member.id))?.size ?? 0,
          usable: !member.paused && (checks.length === 0 || checks.some((check) => !check.blocked)),
          apiConnectionId: member.connectionId,
        };
      })
    : [];
  const all = apiItems.length > 0
    ? poolDispatchOrder(found.ref.providerId, [...groupedNative, ...apiItems])
    : groupedNative;
  return all;
}

/** Synchronous check of whether a pooled subscription account is currently in failure/limit cooling for a model. */
export function isSubscriptionPoolAccountCooling(providerId: string, accountId: string, model?: string): boolean {
  const found = poolFor(providerId);
  if (!found || found.off) return false;
  if (found.kind === 'openai' && apiKeyPoolMember(accountId)) return false;
  return accountCooling(currentRuntime(), found.kind, accountId, model) !== undefined;
}

/** Synchronous read of active cooling scopes for a pooled subscription account (`''` = account-wide, else `claude:*` / `model:*`). */
export function readSubscriptionPoolAccountCoolingScopes(
  providerId: string,
  accountId: string,
  now = Date.now(),
): Record<string, number> | undefined {
  const found = poolFor(providerId);
  if (!found || found.off) return undefined;
  if (found.kind === 'openai' && apiKeyPoolMember(accountId)) return undefined;
  return accountCoolingScopes(currentRuntime(), found.kind, accountId, now);
}

/** Synchronous, side-effect-free read of an account's cached quota snapshot (cold-start fallback for Smart Routing). */
export function readCachedSubscriptionPoolUsage(
  providerId: string,
  accountId: string,
): SubscriptionAccountUsage | null {
  const found = poolFor(providerId);
  if (!found || found.off) return null;
  if (found.kind === 'openai' && apiKeyPoolMember(accountId)) return null;
  if (disconnectedFor(found.pool, found.kind, accountId)) return null;
  const cached = currentRuntime().cache.get(keyOf(found.kind, accountId));
  if (!cached || !cached.auth.authenticated || cached.unavailable) return null;
  return accountUsage(cached.usage).usage ?? null;
}

/** The account this task is bound to in a provider's pool (its saved `task:` binding), if any. */
export function readSessionBoundSubscriptionAccount(sessionId: string, providerId: string): string | undefined {
  const ref = resolveSubscriptionPoolProvider(providerId);
  return ref ? readAccountBinding(`task:${sessionId}`, ref.kind)?.accountId : undefined;
}

/**
 * Pins a task to a specific account chosen by Smart Routing before dispatch so the local
 * subscription pool executes directly on that account without running a second auto-picker.
 * A task already bound to another account keeps it: its native history lives in that account's
 * home. Only an agent switch that has just retired the native session passes `replace`.
 */
export async function bindSessionSubscriptionAccount(
  sessionId: string,
  providerId: string,
  accountId: string,
  options: { replace?: boolean } = {},
): Promise<boolean> {
  const ref = resolveSubscriptionPoolProvider(providerId);
  if (!ref) return false;
  const bound = readAccountBinding(`task:${sessionId}`, ref.kind);
  if (bound && bound.accountId !== accountId && !options.replace) return false;
  if (bound?.accountId === accountId && (bound.via ?? ref.kind) === ref.providerId) return true;
  const pool = readPool(ref.kind);
  const nativeMatch = pool
    ? providerAccounts(ref.kind, pool.accounts, ref.providerId).some((account) => account.id === accountId)
    : false;
  const apiMatch = ref.kind === 'openai'
    && apiKeyPoolMembers(ref.providerId).some((member) => member.id === accountId);
  if (!nativeMatch && !apiMatch) return false;
  await writeAccountBindings([`task:${sessionId}`], ref.kind, accountId, ref.providerId);
  return true;
}

/** Complete cached identity set of this provider, for presentation on the owner's devices.
 * Unknown, paused, signed-out and historical-only accounts never imply equivalence.
 */
export function subscriptionProviderAccountKeys(providerId: string): string[] | undefined {
  const found = poolFor(providerId);
  if (!found || found.off) return undefined;
  const accounts = providerAccounts(found.kind, found.pool.accounts, found.ref.providerId);
  if (!accounts.length || accounts.some(account => account.paused)) return undefined;
  const state = currentRuntime();
  const keys: string[] = [];
  for (const account of accounts) {
    const cached = state.cache.get(keyOf(found.kind, account.id));
    if (!cached?.auth.authenticated || cached.unavailable || !cached.accountKey) return undefined;
    keys.push(cached.accountKey);
  }
  return [...new Set(keys)].sort();
}

/** The legacy default adapter's auth boundary invalidates only its own pool slot. */
export function resetDefaultSubscriptionCodexDiscovery(authenticated: boolean): void {
  if (!readPool('openai')) return;
  const state = currentRuntime();
  state.defaultCodexAuthEpoch += 1;
  state.codexModels.delete('default');
  const previous = state.cache.get(keyOf('openai', 'default'));
  if (authenticated) state.cache.delete(keyOf('openai', 'default'));
  else {
    const signedOut = { auth: { authenticated: false }, at: Date.now() };
    state.cache.set(keyOf('openai', 'default'), signedOut);
    void clearSignedOutCodexModels(state, 'default', () => state.cache.get(keyOf('openai', 'default')) === signedOut);
  }
  publishCodexCatalogChange(state);
  noteSignInEvidence(state, 'openai', previous, state.cache.get(keyOf('openai', 'default')));
}

/** The native CLI login listener owns only the default profile, even when it was moved. */
export function resetDefaultSubscriptionClaudeDiscovery(authenticated: boolean): void {
  if (!readPool('anthropic')) return;
  const state = currentRuntime();
  state.defaultClaudeAuthEpoch += 1;
  state.claudeModels.delete('default');
  const previous = state.cache.get(keyOf('anthropic', 'default'));
  if (authenticated) state.cache.delete(keyOf('anthropic', 'default'));
  else state.cache.set(keyOf('anthropic', 'default'), { auth: { authenticated: false }, at: Date.now() });
  publishClaudeCatalogChange(state);
  noteSignInEvidence(state, 'anthropic', previous, state.cache.get(keyOf('anthropic', 'default')));
}

/** Read SDK membership on every saved Claude profile, without borrowing the default login or
 * reserving task concurrency. Only the same owner/login may retain its last successful result. */
export async function refreshSubscriptionPoolClaudeModels(force = false, providerId?: string): Promise<boolean> {
  const state = currentRuntime();
  const probe = claudeModelProbe;
  const pool = readPool('anthropic');
  if (!probe || !pool) return false;
  const found = providerId ? poolFor(providerId) : null;
  if (providerId && (!found || found.kind !== 'anthropic')) return false;
  const historical = providerId ? readProviderBoundAccountIds('anthropic', providerId) : readBoundSubscriptionAccountIds('anthropic');
  const serving = found ? new Set(servingAccounts(found).map(account => account.id)) : null;
  const accounts = pool.accounts.filter(account => (!serving || serving.has(account.id) || historical.has(account.id))
    && (!account.paused || historical.has(account.id)) && !disconnectedFor(pool, 'anthropic', account.id));
  const refreshAccount = async (id: string): Promise<void> => {
    const loggingIn = () => [...state.logins].some(([key, login]) => key.startsWith('anthropic:') && login.accountId === id);
    if (loggingIn()) return;
    const info = await snapshot(state, 'anthropic', id);
    assertOwner(state);
    if (!info.auth.authenticated || loggingIn()) {
      if (!info.unavailable) state.claudeModels.delete(id);
      return;
    }
    const auth = info.auth;
    const previous = state.claudeModels.get(id);
    const sameLogin = previous?.auth === auth || (!!auth.identity && previous?.auth.identity === auth.identity);
    if (!force && previous && sameLogin && (previous.failedAt === undefined
      || Date.now() - previous.failedAt < ACCOUNT_SNAPSHOT_FAILURE_TTL_MS)) {
      if (previous.auth !== auth) state.claudeModels.set(id, { ...previous, auth });
      return;
    }
    const pending = state.claudeModelFlights.get(id);
    if (pending) {
      await pending.promise;
      if (probe === claudeModelProbe && state === runtime
        && readPool('anthropic')?.accounts.some(account => account.id === id)
        && ((force && !pending.forced) || state.claudeModels.get(id)?.auth !== auth)) await refreshAccount(id);
      return;
    }
    const directory = directoryFor('anthropic', id);
    const placement = accountProviderId('anthropic', id);
    const isCurrent = () => isCurrentRuntime(state)
      && probe === claudeModelProbe && !loggingIn()
      && !disconnectedFor(readPool('anthropic'), 'anthropic', id)
      && readPool('anthropic')?.accounts.some(account => account.id === id && (!account.paused || historical.has(id))) === true
      && (id !== 'default' || defaultAccountBound('anthropic'))
      && state.cache.get(keyOf('anthropic', id))?.auth === auth
      && directoryFor('anthropic', id) === directory && accountProviderId('anthropic', id) === placement;
    const assertCurrent = () => { if (!isCurrent()) throw new Error('Subscription account changed during model discovery'); };
    const flight = (async () => {
      try {
        assertCurrent();
        const models = await probe({ id: `${accountOwnerPrefix()}:anthropic:${id}`, configDir: directory,
          defaultProfile: id === 'default', assertCurrent, readState: async () => { assertCurrent(); return auth; } },
        sameLogin ? previous?.models ?? [] : []);
        assertCurrent();
        if (models === null) throw new Error('Claude model probe did not return a current list');
        state.claudeModels.set(id, { auth, models, confirmedAt: Date.now() });
      } catch (error) {
        if (isCurrent()) {
          state.claudeModels.set(id, { auth, models: sameLogin ? previous?.models ?? [] : [],
            ...(sameLogin && previous?.confirmedAt !== undefined ? { confirmedAt: previous.confirmedAt } : {}), failedAt: Date.now(),
            ...(isAccountServiceUnreachable(error) ? { unreachable: true as const } : {}) });
          log.warn('subscription account model read failed', { accountId: id, error: error instanceof Error ? error.name : typeof error });
        }
      }
    })();
    state.claudeModelFlights.set(id, { promise: flight, forced: force });
    try { await flight; } finally { if (state.claudeModelFlights.get(id)?.promise === flight) state.claudeModelFlights.delete(id); }
  };
  await Promise.all(accounts.map(account => refreshAccount(account.id)));
  publishClaudeCatalogChange(state);
  return isCurrentRuntime(state)
    && probe === claudeModelProbe && accounts.some(account => {
    const result = state.claudeModels.get(account.id);
    return result?.failedAt === undefined && !!result && result.auth === state.cache.get(keyOf('anthropic', account.id))?.auth
      && readPool('anthropic')?.accounts.some(current => current.id === account.id) === true;
  });
}

/** null preserves existing native metadata before a usable account discovery;
 * [] means there is no authenticated account eligible to publish membership. */
export function readSubscriptionPoolClaudeModels(
  providerId = 'anthropic', options: SubscriptionCatalogAccountOptions = {},
): readonly CatalogModel[] | null {
  const found = poolFor(providerId);
  if (!found || found.kind !== 'anthropic') return null;
  const state = currentRuntime();
  const historical = options.includeBoundAccounts ? readProviderBoundAccountIds('anthropic', providerId) : new Set<string>();
  const serving = new Set(servingAccounts(found).map(account => account.id));
  const models = new Map<string, CatalogModel>();
  let discoveryUnavailable = false;
  if (!found.off || options.includeBoundAccounts) for (const account of found.pool.accounts) {
    if ((!serving.has(account.id) && !historical.has(account.id)) || (account.paused && !historical.has(account.id))
      || disconnectedFor(found.pool, 'anthropic', account.id)) continue;
    if (account.id === 'default' && !defaultAccountBound('anthropic')) continue;
    if ([...state.logins].some(([key, login]) => key.startsWith('anthropic:') && login.accountId === account.id)) continue;
    const auth = subscriptionCatalogSignIn(state.cache.get(keyOf('anthropic', account.id)), options)?.auth;
    const snapshot = state.claudeModels.get(account.id);
    if (!auth?.authenticated) continue;
    if (!snapshot || !(snapshot.auth === auth || (!!auth.identity && snapshot.auth.identity === auth.identity))
      || (snapshot.failedAt !== undefined && snapshot.models.length === 0)) {
      discoveryUnavailable = true;
      continue;
    }
    for (const model of snapshot.models) if (!models.has(model.id)) models.set(model.id, model);
  }
  // An upgrade has no per-account memory cache yet. Retain the provider's existing
  // metadata until discovery succeeds, rather than turning a pending/failed SDK read
  // into an empty allowlist for remote task recovery. This does not bypass auth/grants.
  if (models.size === 0 && discoveryUnavailable) return null;
  const next = [...models.values()];
  const catalogs = state.claudeCatalogs ??= new Map();
  const cacheKey = `${providerId}:${options.includeBoundAccounts ? 'bound' : options.includeLastConfirmed ? 'display' : 'current'}`;
  const previous = catalogs.get(cacheKey);
  if (previous && previous.length === next.length && next.every((model, index) => previous[index] === model)) return previous;
  catalogs.set(cacheKey, next);
  return next;
}

/** Owner-local model/list discovery; shares the account snapshot lifetime and in-flight work.
 * No inference or credential copying. Never publish a partial pagination result or a late login.
 */
export async function refreshSubscriptionPoolCodexModels(
  force = false,
  providerId?: string,
  accountIds?: ReadonlySet<string>,
): Promise<void> {
  const state = currentRuntime();
  const pool = readPool('openai');
  if (!pool) { publishCodexCatalogChange(state); return; }
  const historical = readBoundSubscriptionAccountIds('openai');
  const found = providerId ? poolFor(providerId) : null;
  if (providerId && (!found || found.kind !== 'openai')) return;
  const serving = found ? new Set(servingAccounts(found).map(account => account.id)) : null;
  let refreshId: string | undefined;
  const refreshAccount = async (id: string): Promise<void> => {
    if (!isCurrentRuntime(state)) return;
    const loggingIn = () => [...state.logins].some(([key, login]) => key.startsWith('openai:') && login.accountId === id);
    const info = state.cache.get(keyOf('openai', id));
    if (info?.unavailable && info.lastConfirmed && !loggingIn()) {
      // model/list would fail the same way: keep the confirmed list, or restore the saved one.
      await restoreConfirmedCodexModels(state, id, info);
      return;
    }
    if (!info?.auth.authenticated || loggingIn()) { state.codexModels.delete(id); return; }
    const { auth } = info;
    const previous = state.codexModels.get(id);
    if (!force && previous?.auth === auth && (previous.failedAt === undefined
      || Date.now() - previous.failedAt < ACCOUNT_SNAPSHOT_FAILURE_TTL_MS)) return;
    const pending = state.codexModelFlights.get(id);
    if (pending) {
      await pending.promise;
      if ((force && !pending.forced) || state.codexModels.get(id)?.auth !== state.cache.get(keyOf('openai', id))?.auth)
        await refreshAccount(id);
      return;
    }
    const directory = directoryFor('openai', id);
    const isCurrent = () => {
      if (!isCurrentRuntime(state)) return false;
      const currentPool = readPool('openai');
      return currentPool?.accounts.some(a => a.id === id && (!a.paused || historical.has(id))) === true
        && !disconnectedFor(currentPool, 'openai', id)
        && !loggingIn()
        && state.cache.get(keyOf('openai', id))?.auth === auth
        && directoryFor('openai', id) === directory;
    };
    refreshId ??= randomUUID();
    const startedAt = Date.now();
    const sameAccount = sameCodexModelAccount(previous, info);
    const lastSnapshot = async () => {
      if (sameAccount && previous?.confirmedAt !== undefined) return previous;
      if (info.accountKey) {
        try { return await restoreCodexModelSnapshot(id, info.accountKey); }
        catch { log.warn('could not restore Codex model snapshot', { refreshId }); }
      }
      return undefined;
    };
    const readModels = async () => {
      try {
        // Publish only an owner/workspace-bound successful snapshot while the native
        // probe is pending. A CLI cache alone cannot establish this account's membership.
        const restored = await lastSnapshot();
        if (!isCurrent()) return;
        if (restored && (!sameAccount || previous?.confirmedAt === undefined)) {
          state.codexModels.set(id, { ...restored, auth, accountKey: info.accountKey, failedAt: startedAt });
          publishCodexCatalogChange(state, refreshId);
        }
        const models: CodexModelListItem[] = [];
        const cursors = new Set<string>();
        let pages = 0;
        let cursor: string | null = null;
        do {
          if (!isCurrent()) return;
          if (pages >= CODEX_MODEL_MAX_PAGES) throw new Error('Codex model page budget exceeded');
          const page = await codexAccountRpc(directory, 'model/list', { cursor, limit: 100, includeHidden: false }, isCurrent, refreshId) as {
            data: CodexModelListItem[]; nextCursor?: string | null;
          };
          if (!Array.isArray(page?.data)) throw new Error('Invalid Codex model list');
          pages += 1;
          if (models.length + page.data.length > CODEX_MODEL_MAX_ITEMS) throw new Error('Codex model item budget exceeded');
          models.push(...page.data);
          const next: string | null = typeof page.nextCursor === 'string' && page.nextCursor ? page.nextCursor : null;
          if (next && cursors.has(next)) throw new Error('Repeated Codex model cursor');
          if (next) cursors.add(next);
          cursor = next;
        } while (cursor !== null);
        // model/list owns membership/tiers; only this same profile's cache can
        // supply windows and image inputs that the live protocol does not report.
        const nativeCache = await readFile(path.join(directory, 'models_cache.json'), 'utf8')
          .then(raw => JSON.parse(raw)).catch(() => null);
        const cached = new Map(mapCodexModelsToCatalog(nativeCache).map(model => [model.id, model]));
        if (!isCurrent()) return;
        const mapped = mapCodexAppServerModelsToCatalog(models).map(model => {
          const known = cached.get(model.id);
          if (!known) return model;
          return { ...model,
            ...(known.contextWindowVerified ? { contextWindow: known.contextWindow, contextWindowVerified: true,
              contextWindowMax: known.contextWindowMax } : {}),
            ...(known.supportsImageInput !== undefined ? { supportsImageInput: known.supportsImageInput } : {}),
            discoveredMetadata: {
              ...model.discoveredMetadata,
              ...(known.contextWindowVerified ? { contextWindow: known.contextWindow } : {}),
              ...(known.supportsImageInput !== undefined ? { supportsImageInput: known.supportsImageInput } : {}),
            },
          };
        });
        const confirmedAt = Date.now();
        // Repeated fallback RPC replies are not independent proof of removal.
        // Keep the last account-bound success while the native cache contradicts
        // a nonempty response; a later consistent response can confirm contraction.
        // An explicit empty RPC list retains its authoritative empty semantics.
        const reported = new Set(mapped.map(model => model.id));
        // The last displayed catalog includes live additions discovered while older
        // removals were still unconfirmed. Prefer current entries within the snapshot budget.
        let displayBaseline = restored;
        if (restored?.retainedDisplay) {
          const currentIds = new Set(restored.models.map(model => model.id));
          const historical = restored.retainedDisplay.models.filter(model => !currentIds.has(model.id));
          displayBaseline = {
            models: [...restored.models, ...historical].slice(0, CODEX_MODEL_MAX_ITEMS),
            confirmedAt: restored.retainedDisplay.confirmedAt,
          };
        }
        const priorIds = new Set(displayBaseline?.models.map(model => model.id));
        const cachelessContraction = nativeCache === null && reported.size > 0
          && reported.size < priorIds.size && [...reported].every(id => priorIds.has(id));
        const differsFromDisk = mapped.length > 0 && [...cached.keys()].some(model => !reported.has(model));
        const needsConfirmation = differsFromDisk && (restored
          ? restored.models.some(model => cached.has(model.id) && !reported.has(model.id))
          : Number.isFinite(Date.parse(nativeCache?.fetched_at)));
        const displayContradicted = differsFromDisk && restored?.retainedDisplay?.models
          .some(model => cached.has(model.id) && !reported.has(model.id));
        const retainedDisplay = displayBaseline?.confirmedAt !== undefined && (cachelessContraction || displayContradicted)
          ? { models: displayBaseline.models, confirmedAt: displayBaseline.confirmedAt } : undefined;
        if (needsConfirmation) {
          // An uncertain removal does not invalidate additions present in both
          // the live reply and this profile's cache. Keep the durable baseline
          // until we can confirm the whole list.
          const restoredIds = new Set(restored?.models.map(model => model.id));
          const visible = restored
            ? [...restored.models, ...mapped.filter(model => cached.has(model.id) && !restoredIds.has(model.id))]
            : mapped;
          state.codexModels.set(id, { auth, accountKey: info.accountKey, models: visible, retainedDisplay,
            confirmedAt: restored?.confirmedAt, failedAt: confirmedAt });
          log.info('Codex model list differs from cached membership; awaiting confirmation', { refreshId,
            reportedCount: mapped.length, publishedCount: visible.length, confirmedAt: restored?.confirmedAt });
          return;
        }
        // Keep one previous catalog for display. The persisted top-level list is
        // still the latest RPC membership, including after a restart or downgrade.
        const snapshot: CodexModelSnapshot & { confirmedAt: number } = {
          auth, accountKey: info.accountKey, models: mapped, confirmedAt, retainedDisplay,
        };
        state.codexModels.set(id, snapshot);
        if (info.accountKey && (!sameAccount || !isDeepStrictEqual(previous?.models, mapped)
          || previous?.confirmedAt === undefined || previous.failedAt !== undefined || previous.needsSave
          || !isDeepStrictEqual(previous.retainedDisplay, retainedDisplay))) {
          // A live success and a durable save have separate outcomes. Retry only on an existing refresh.
          snapshot.needsSave = true;
          flight.saving = saveCodexModelSnapshot(id, info.accountKey, snapshot, isCurrent)
            .then(saved => { if (saved) delete snapshot.needsSave; })
            .catch(() => { log.warn('could not save Codex model snapshot', { refreshId }); });
          await flight.saving;
        }
        log.debug('subscription model discovery finished', { refreshId, source: 'model/list', force, pages,
          previousCount: sameAccount ? previous?.models.length : undefined, publishedCount: mapped.length,
          cachedCount: cached.size, elapsedMs: confirmedAt - startedAt });
      } catch (error) {
        // Failure is retryable evidence, not an authoritative empty list. Only
        // this same login may retain its verified list or its last live report.
        if (!isCurrent()) return;
        const retained = await lastSnapshot() ?? (sameAccount ? previous : undefined);
        if (!isCurrent()) return;
        const source = !retained ? 'unconfirmed' : retained === previous ? 'memory' : 'disk';
        const unreachable = isAccountServiceUnreachable(error);
        state.codexModels.set(id, { auth, accountKey: info.accountKey, models: retained?.models ?? [],
          retainedDisplay: retained?.retainedDisplay,
          confirmedAt: retained?.confirmedAt, failedAt: Date.now(), ...(unreachable ? { unreachable: true as const } : {}) });
        log.warn('subscription account model read failed', {
          refreshId, source, publishedCount: retained?.models.length ?? 0, confirmedAt: retained?.confirmedAt,
          elapsedMs: Date.now() - startedAt, error: error instanceof Error ? error.name : typeof error, unreachable,
        });
      }
    };
    const flight: CodexModelFlight = { promise: readModels(), forced: force };
    state.codexModelFlights.set(id, flight);
    try { await flight.promise; } finally { if (state.codexModelFlights.get(id) === flight) state.codexModelFlights.delete(id); }
  };
  await Promise.all(pool.accounts.filter(account => (!serving || serving.has(account.id))
    && (!accountIds || accountIds.has(account.id))
    && (!account.paused || historical.has(account.id)) && !disconnectedFor(pool, 'openai', account.id)
    && !readLegacyCodexProviderId(account.id))
    .map(account => refreshAccount(account.id)));
  publishCodexCatalogChange(state, refreshId);
}

/** null preserves pre-pool discovery; [] is authoritative empty membership.
 * Imported connections are projected separately with their original route authorization.
 */
export function readSubscriptionPoolCodexModels(
  providerId = 'openai', options: SubscriptionCatalogAccountOptions = {},
): readonly CatalogModel[] | null {
  const found = poolFor(providerId);
  if (!found || found.kind !== 'openai') return null;
  const state = currentRuntime();
  const models = new Map<string, CatalogModel>();
  const retainedDisplayModels = new Map<string, CatalogModel>();
  const historical = options.includeBoundAccounts ? readProviderBoundAccountIds('openai', providerId) : new Set<string>();
  const serving = new Set(servingAccounts(found).map(account => account.id));
  const accounts = found.pool.accounts.filter(account => serving.has(account.id) || historical.has(account.id));
  if (!found.off || options.includeBoundAccounts) for (const account of accounts) {
    if (disconnectedFor(found.pool, 'openai', account.id)) continue;
    if ((account.paused && !historical.has(account.id)) || readLegacyCodexProviderId(account.id)) continue;
    if ([...state.logins].some(([key, login]) => key.startsWith('openai:') && login.accountId === account.id)) continue;
    const shown = subscriptionCatalogSignIn(state.cache.get(keyOf('openai', account.id)), options);
    const snapshot = state.codexModels.get(account.id);
    if (!shown?.auth.authenticated || !snapshot || !sameCodexModelAccount(snapshot, shown)) continue;
    const display = options.includeLastConfirmed && !options.includeBoundAccounts
      ? snapshot.retainedDisplay : undefined;
    for (const model of snapshot.models) if (!models.has(model.id)) models.set(model.id, model);
    for (const model of display?.models ?? []) {
      if (!retainedDisplayModels.has(model.id)) retainedDisplayModels.set(model.id, model);
    }
  }
  for (const [id, model] of retainedDisplayModels) if (!models.has(id)) models.set(id, model);
  const next = [...models.values()];
  const catalogs = state.codexCatalogs ??= new Map();
  const cacheKey = `${providerId}:${options.includeBoundAccounts ? 'bound' : options.includeLastConfirmed ? 'display' : 'current'}`;
  const previous = catalogs.get(cacheKey);
  if (previous && previous.length === next.length && next.every((model, index) => previous[index] === model)) return previous;
  catalogs.set(cacheKey, next);
  return next;
}
/** Oldest confirmed list still contributing to a partial provider snapshot, including a list kept
 * while its account cannot be read. */
export function lastConfirmedSubscriptionModelsAt(providerId: string): number | undefined {
  const found = poolFor(providerId);
  if (!found || found.off) return;
  const state = currentRuntime();
  const times: number[] = [];
  for (const account of servingAccounts(found)) {
    if (account.paused || disconnectedFor(found.pool, found.kind, account.id)) continue;
    const info = state.cache.get(keyOf(found.kind, account.id));
    const shown = subscriptionCatalogSignIn(info, { includeLastConfirmed: true });
    if (!shown?.auth.authenticated) continue;
    if (found.kind === 'openai') {
      const models = state.codexModels.get(account.id);
      const retained = models?.retainedDisplay;
      if (retained && sameCodexModelAccount(models, shown)) {
        times.push(retained.confirmedAt);
        continue;
      }
      if ((models?.failedAt !== undefined || info?.unavailable) && models?.confirmedAt !== undefined
        && sameCodexModelAccount(models, shown)) times.push(models.confirmedAt);
    } else {
      const models = state.claudeModels.get(account.id);
      if ((models?.failedAt !== undefined || info?.unavailable) && models?.confirmedAt !== undefined
        && (models.auth === shown.auth || (!!shown.auth.identity && models.auth.identity === shown.auth.identity)))
        times.push(models.confirmedAt);
    }
  }
  return times.length ? Math.min(...times) : undefined;
}

/** Cached read evidence only; disconnected/unconfigured/paused pools never request UI recovery. */
export function hasUnavailableSubscriptionPoolAccount(providerId: string): boolean {
  return subscriptionPoolReadIssues(providerId).length > 0;
}

/** Every account whose models could not be read failed to reach its service (network, DNS, proxy). */
export function isSubscriptionPoolReadUnreachable(providerId: string): boolean {
  const issues = subscriptionPoolReadIssues(providerId);
  return issues.length > 0 && issues.every(issue => issue === 'unreachable');
}

/** One entry per serving account whose model list is not current: why it is not. */
function subscriptionPoolReadIssues(providerId: string): Array<'unreachable' | 'unconfirmed'> {
  const found = poolFor(providerId);
  if (!found || found.off) return [];
  const state = currentRuntime();
  const issues: Array<'unreachable' | 'unconfirmed'> = [];
  for (const account of servingAccounts(found)) {
    if (account.paused || disconnectedFor(found.pool, found.kind, account.id)) continue;
    const info = state.cache.get(keyOf(found.kind, account.id));
    let failed: { unreachable?: boolean } | undefined;
    if (!info?.auth.authenticated) failed = info?.unavailable === true ? info : undefined;
    else if (found.kind === 'anthropic') {
      const models = state.claudeModels.get(account.id);
      failed = models?.failedAt !== undefined ? models : undefined;
    } else if (!readLegacyCodexProviderId(account.id)) {
      const models = state.codexModels.get(account.id);
      failed = !sameCodexModelAccount(models, info) ? {} : models?.failedAt !== undefined ? models : undefined;
    }
    if (failed) issues.push(failed.unreachable === true ? 'unreachable' : 'unconfirmed');
  }
  return issues;
}

/** Native account membership is independent of the supplier's union. Imported
 * connections retain their original route/permission gate instead of this list.
 */
function codexAccountSupportsModel(state: OwnerRuntime, id: string, model: string | undefined): boolean {
  if (!model || readLegacyCodexProviderId(id)) return true;
  const info = state.cache.get(keyOf('openai', id));
  const catalog = state.codexModels.get(id);
  return !!info?.auth.authenticated && !!catalog
    && sameCodexModelAccount(catalog, info)
    && catalog.models.some(entry => entry.id === model.replace(/^chatgpt\//, ''));
}
/** Keep the list confirmed for an unreadable account; after a restart, load the one saved for it. */
async function restoreConfirmedCodexModels(state: OwnerRuntime, id: string, info: AccountSnapshot): Promise<void> {
  const confirmed = info.lastConfirmed!;
  if (sameCodexModelAccount(state.codexModels.get(id), confirmed) || !confirmed.accountKey) return;
  let saved: Awaited<ReturnType<typeof restoreCodexModelSnapshot>>;
  try { saved = await restoreCodexModelSnapshot(id, confirmed.accountKey); }
  catch { log.warn('could not restore Codex model snapshot'); return; }
  if (!saved || !isCurrentRuntime(state) || state.cache.get(keyOf('openai', id)) !== info) return;
  state.codexModels.set(id, { auth: confirmed.auth, accountKey: confirmed.accountKey, models: saved.models,
    confirmedAt: saved.confirmedAt, retainedDisplay: saved.retainedDisplay, failedAt: Date.now() });
}

/** The saved list of a slot that is now signed out must not reappear as an offline sign-in. */
async function clearSignedOutCodexModels(state: OwnerRuntime, id: string, stillSignedOut: () => boolean): Promise<void> {
  // Wait for an already-started rename before removing its destination.
  await state.codexModelFlights.get(id)?.saving;
  if (!isCurrentRuntime(state) || !stillSignedOut()) return;
  try { await clearCodexModelSnapshot(id); }
  catch { log.warn('could not clear signed-out Codex account model snapshot'); }
}

/** After a restart, a list saved for this slot stands in for the sign-in it was read with. */
async function savedCodexSignIn(id: string, identity: string | undefined): Promise<AccountSnapshot['lastConfirmed']> {
  try {
    const accountKey = await readSavedCodexModelAccount(id);
    return accountKey ? { auth: { authenticated: true, ...(identity ? { identity } : {}) }, accountKey } : undefined;
  } catch {
    log.warn('could not read saved Codex model snapshot');
    return undefined;
  }
}

async function discardRemovedAccountModels(state: OwnerRuntime, provider: SubscriptionProvider, id: string): Promise<void> {
  if (provider !== 'openai') return;
  state.codexModels.delete(id);
  // Wait for an already-started rename before removing its destination.
  await state.codexModelFlights.get(id)?.saving;
  assertOwner(state);
  if (readPool('openai')?.accounts.some(account => account.id === id)) return;
  try { await clearCodexModelSnapshot(id); }
  catch { log.warn('could not clear removed Codex account model snapshot'); }
}

export async function disconnectSubscriptionPool(provider: SubscriptionProvider): Promise<void> {
  const pool = readPool(provider);
  if (!pool || pool.disconnected) return;
  const state = currentRuntime();
  for (const [key, login] of state.logins) if (key.startsWith(provider + ':')) login.abort.abort();
  await updatePool(provider, (pool) => ({ ...pool, disconnected: true }));
  assertOwner(state);
  changed(provider);
}
export function refreshSubscriptionPool(
  providerId: string,
  forceUsage = false,
): Promise<SubscriptionPoolView> {
  return readSubscriptionPoolView(providerId, false, undefined, forceUsage);
}
/** Outer groups see the next usable account's quota, not an exhausted default.
 * No identity, directory, credentials, or account identifiers cross this boundary.
 */
export function readLegacySubscriptionPoolUsage(
  provider: SubscriptionProvider,
  providerId?: string,
): Promise<Usage | null | undefined> {
  const target = providerId ?? provider;
  const found = poolFor(target);
  if (!found || found.kind !== provider) return Promise.resolve(undefined);
  if (found.off) return Promise.resolve(null);
  if (found.ref.providerId !== provider && pinnedOwnAccount(found.ref)) {
    return readSubscriptionTaskUsage(provider, { providerId: target });
  }
  return readSubscriptionPoolUsage(target);
}

/** Quota errors belong to a task's pinned account, including paused accounts.
 * Unbound pre-pool sessions retain their original default reader; removed or
 * disconnected bound accounts must never borrow another account's reset time.
 */
export async function readSubscriptionSessionUsage(provider: SubscriptionProvider, nativeSessionId: string): Promise<Usage | null | undefined> {
  const state = currentRuntime();
  assertOwner(state);
  const binding = readAccountBinding(`native:${nativeSessionId}`, provider);
  if (!binding) return undefined;
  const current = () => {
    const pool = readPool(provider);
    return pool && !disconnectedFor(pool, provider, binding.accountId) && pool.accounts.some(a => a.id === binding.accountId)
      && (binding.accountId !== 'default' || defaultAccountBound(provider))
      && readAccountBinding(`native:${nativeSessionId}`, provider)?.accountId === binding.accountId;
  };
  if (!current()) return null;
  const info = await snapshot(state, provider, binding.accountId);
  assertOwner(state);
  if (!current() || !info.auth.authenticated) return null;
  return info.usage ?? null;
}

/**
 * Local task-scoped usage snapshot for usage-limit reset lookup.
 * Follows the same binding order as resume (task id -> native session id ->
 * pinned merged account), and falls back to the provider's own pool only when
 * the task has no recorded account binding yet.
 */
export async function readSubscriptionTaskUsage(
  provider: SubscriptionProvider,
  keys: { sessionId?: string | null; nativeSessionId?: string | null; providerId?: string | null },
  options: { fresh?: boolean } = {},
): Promise<Usage | null | undefined> {
  const state = currentRuntime();
  assertOwner(state);
  const bindingKey = [
    keys.sessionId ? `task:${keys.sessionId}` : '',
    keys.nativeSessionId ? `native:${keys.nativeSessionId}` : '',
  ].find((key) => !!key && !!readAccountBinding(key, provider));
  const binding = bindingKey ? readAccountBinding(bindingKey, provider) : undefined;
  const fresh = options.fresh === true;
  if (binding && bindingKey) {
    const current = () => {
      const pool = readPool(provider);
      return !!pool && !disconnectedFor(pool, provider, binding.accountId)
        && pool.accounts.some(a => a.id === binding.accountId)
        && (binding.accountId !== 'default' || defaultAccountBound(provider))
        && readAccountBinding(bindingKey, provider)?.accountId === binding.accountId;
    };
    if (!current()) return null;
    const info = await snapshot(state, provider, binding.accountId, fresh, fresh);
    assertOwner(state);
    if (!current() || !info.auth.authenticated) return null;
    return info.usage ?? null;
  }
  const routeId = keys.providerId || provider;
  const found = poolFor(routeId);
  if (!found || found.kind !== provider || found.ref.apiKey) return undefined;
  if (found.off) return null;
  const pinned = found.ref.providerId === provider ? undefined : pinnedOwnAccount(found.ref);
  if (pinned) {
    const current = () => {
      const latest = poolFor(routeId);
      return !!latest && !latest.off && latest.kind === provider
        && pinnedOwnAccount(latest.ref) === pinned
        && !disconnectedFor(latest.pool, provider, pinned)
        && latest.pool.accounts.some(a => a.id === pinned)
        && (pinned !== 'default' || defaultAccountBound(provider));
    };
    if (!current()) return null;
    const info = await snapshot(state, provider, pinned, fresh, fresh);
    assertOwner(state);
    if (!current() || !info.auth.authenticated) return null;
    return info.usage ?? null;
  }
  // Pre-pool sessions on a built-in provider carry a native session id without a pool
  // binding and keep resuming on the CLI default account. Return undefined so callers
  // use the default account reader instead of picking another pool member.
  if (routeId === provider && keys.nativeSessionId) return undefined;
  return readSubscriptionPoolUsage(routeId, options);
}

/**
 * Why a bound account should give up this model before the next send:
 * - `unusable`: it remembers a real failure (cooling), is signed out, lacks the model, or its
 *   Claude quota snapshot is exhausted;
 * - `plan-exhausted`: a ChatGPT account whose trusted plan window for the model is used up. Upstream
 *   may still run it on credits, so it only moves to an account with plan quota left and otherwise
 *   keeps the task (subscription-account-pools.md「ChatGPT 套餐用完先换号」, 2026-11-24).
 * Unknown quota is not exhaustion. Paused or removed accounts are not judged here.
 * Runs before every send, so it only reads what this owner already knows (failures, the cached
 * snapshot kept fresh by quota events and list reads) and never waits for the native CLI.
 */
export function readSubscriptionAccountBlockReason(
  provider: SubscriptionProvider,
  accountId: string,
  model: string | undefined,
  agent?: AgentKind,
): 'unusable' | 'plan-exhausted' | null {
  const api = provider === 'openai' ? apiKeyPoolMember(accountId) : undefined;
  if (api) return isOpenAiGroupAccountUnavailable(api.connectionId, agent ?? (model?.startsWith('chatgpt/') ? 'pi' : 'codex')) ? 'unusable' : null;
  const pool = readPool(provider);
  // Only accounts sharing the task account's provider can take over; a provider with a single
  // account (an independent connection) never moves its tasks (subscription-account-pools.md).
  if (!pool || disconnectedFor(pool, provider, accountId)) return null;
  if (!pool.accounts.some((account) => account.id === accountId && !account.paused)) return null;
  const state = currentRuntime();
  const siblings = accountSiblings(provider, pool.accounts, accountId).filter((account) => !account.paused);
  const keys = provider === 'openai'
    ? apiKeyPoolMembers(accountProviderId(provider, accountId)).filter((member) => !member.paused)
    : [];
  // The allocator separately confirms the replacement's grants and admission.
  if (accountProfileGroups(state, provider, [...siblings, ...keys]).length < 2) return null;
  if (accountCooling(state, provider, accountId, model)) return 'unusable';
  const info = state.cache.get(keyOf(provider, accountId));
  if (!info || info.unavailable) return null;
  if (!info.auth.authenticated) return 'unusable';
  if (provider === 'openai' && model && state.codexModels.has(accountId)
    && state.codexModels.get(accountId)?.failedAt === undefined
    && !codexAccountSupportsModel(state, accountId, model)) return 'unusable';
  const limited = providerGroupMemberUsageState(info.usage ?? {},
    provider === 'openai' ? model?.replace(/^chatgpt\//, '') : model,
    Date.now(), provider === 'openai' ? 'codex' : 'claude-code').limited;
  if (!limited) return null;
  return provider === 'openai' ? 'plan-exhausted' : 'unusable';
}

/** Whether the bound account should hand this task to another account before sending. */
export function readSubscriptionAccountBlocked(
  provider: SubscriptionProvider,
  accountId: string,
  model: string | undefined,
  agent?: AgentKind,
): boolean {
  return readSubscriptionAccountBlockReason(provider, accountId, model, agent) !== null;
}

/** A positive result can retire a member/model cooldown, so unknown quota is
 * not enough. This never selects/binds an account or changes an existing task. */
export async function readSubscriptionPoolModelAvailability(
  providerId: string,
  model: string,
  /** ownComputer：远程读取来自自己的其他电脑(不是受邀者)。 */
  options: { remote?: boolean; ownComputer?: boolean } = {},
): Promise<boolean | null> {
  const found = poolFor(providerId);
  if (!found) return null;
  const { kind: provider, pool, ref } = found;
  // The provider's own accounts only, as new assignments use them.
  const members = providerAccounts(provider, pool.accounts, ref.providerId);
  if (members.length < 2) return null;
  if (found.off) return false;
  const state = currentRuntime();
  const infos = await Promise.all(members.map((a) => snapshot(state, provider, a.id)));
  // Match new-account allocation without loading remote-access dependencies for
  // unrelated providers. Check current grants after the asynchronous quota read.
  const legacyAccess = provider === 'openai' ? await import('./legacyAccountAccess.js') : null;
  if (provider === 'openai') await refreshSubscriptionPoolCodexModels(false, undefined, new Set(members.map(account => account.id)));
  assertOwner(state);
  const latest = readPool(provider);
  if (!latest || (latest.disconnected && ref.providerId === provider)) return false;
  const current = providerAccounts(provider, latest.accounts, ref.providerId);
  if (current.length < 2) return false;
  if (accountProfileGroups(state, provider, current).length < 2) return null;
  return current.some((account) => {
    const index = members.findIndex((a) => a.id === account.id);
    if (index < 0) return false;
    const info = infos[index];
    if (account.paused || !info?.auth.authenticated || info.unavailable
      || accountCooling(state, provider, account.id, model)
      || [...state.logins].some(([key, login]) => key.startsWith(provider + ':') && login.accountId === account.id)
      || (account.id === 'default' && !defaultAccountBound(provider))) return false;
    const imported = provider === 'openai' ? readLegacyCodexProviderId(account.id) : undefined;
    if (provider === 'openai' && !codexAccountSupportsModel(state, account.id, model)) return false;
    if (imported && !legacyAccess?.legacyCodexAccountCanRun(imported, model, {
      remote: options.remote === true, ownComputer: options.ownComputer === true, newRoute: true,
    })) return false;
    const now = Date.now();
    const usage = providerGroupMemberUsageState(info.usage ?? {},
      provider === 'openai' ? model.replace(/^chatgpt\//, '') : model,
      now, provider === 'openai' ? 'codex' : 'claude-code');
    if (provider === 'openai') return usage.quota !== null;
    if (usage.limited) return false;
    if (usage.quota !== null) return true;
    // Ranking needs a general week. A fresh window for this model can independently confirm quota.
    const snapshot = providerGroupUsageSnapshot(info.usage?.claudeUsage, now);
    const scoped = matchScopedWindowForModel(snapshot?.scoped, model);
    return !!scoped && scoped.utilization < 100 && scoped.resetsAt != null && scoped.resetsAt * 1000 > now;
  });
}

const ACCOUNT_SWITCH_PROBE_BUDGET_MS = 2_000;

/**
 * The account an existing task is pinned to, for the task's usage display (model list and
 * the usage under the composer). Bindings are looked up in the same order a resume uses, so the
 * display never names the default or the next pool pick instead of the task's own account.
 */
export async function readSubscriptionSessionAccount(
  provider: SubscriptionProvider,
  keys: { sessionId?: string; nativeSessionId?: string; model?: string; legacyProviderId?: string; routeProviderId?: string },
  /** ownComputer：远程读取来自自己的其他电脑(不是受邀者)。 */
  options: { remote?: boolean; ownComputer?: boolean } = {},
): Promise<SubscriptionSessionAccountView> {
  // Replacement admission is optional. Share a short budget with the original bound-account
  // read so a slow original read never starts another long CLI wait before returning its view.
  const switchDeadline = performance.now() + ACCOUNT_SWITCH_PROBE_BUDGET_MS;
  const state = currentRuntime();
  assertOwner(state);
  const pool = readPool(provider);
  if (!pool) return { providerId: provider, state: 'legacy' };
  const requestedRoute = keys.routeProviderId ?? keys.legacyProviderId ?? provider;
  const requestedRef = resolveSubscriptionPoolProvider(requestedRoute);
  if (!requestedRef || requestedRef.kind !== provider) return { providerId: provider, state: 'unavailable' };
  const routeEcho = keys.routeProviderId || keys.legacyProviderId ? { routeProviderId: requestedRoute } : {};
  const legacyAccountId = provider === 'openai' && keys.legacyProviderId
    ? readLegacyCodexAccountId(keys.legacyProviderId) : undefined;
  const apiAlias = provider === 'openai' && keys.legacyProviderId ? apiKeyMemberForConnection(requestedRoute) : undefined;
  // Only a connection still merged into OpenAI may be offered the merged route; a connection whose
  // account belongs to it again is an independent provider and keeps its tasks (2026-11-13).
  const pinnedLegacyAccountId = legacyAccountId && !providerAccounts(provider, pool.accounts, requestedRoute).length
    ? legacyAccountId : undefined;
  // Only the executing computer can resolve its aliases. Both the original route and the
  // merged destination must still admit this own-computer task; old or unrelated ids do not.
  const legacyRouteAdmits = () => !!keys.legacyProviderId && !!keys.model
    && options.remote === true && options.ownComputer === true && (apiAlias
      ? apiKeyMemberForConnection(requestedRoute)?.id === apiAlias.id
        && subscriptionRouteAllowsModel(requestedRoute, keys.model, options)
      : !!legacyAccountId && readLegacyCodexAccountId(keys.legacyProviderId) === legacyAccountId
        && legacyCodexAccountCanRun(keys.legacyProviderId, keys.model, { remote: true, ownComputer: true, newRoute: false }));
  if (keys.legacyProviderId && !legacyRouteAdmits())
    return { providerId: provider, state: 'unavailable' };
  const canReplace = async (accountId: string, selectedDestination?: string, planQuotaOnly = false): Promise<boolean> => {
    const originalOwner = accountProviderId(provider, accountId);
    const destination = selectedDestination ?? originalOwner;
    const admits = () => accountProviderId(provider, accountId) === originalOwner
      && subscriptionRouteAllowsModel(destination, keys.model, options)
      && (!options.remote || (keys.legacyProviderId ? legacyRouteAdmits() : subscriptionRouteAllowsModel(requestedRoute, keys.model, options)));
    const apiMembers = provider === 'openai' ? apiKeyPoolMembers(destination) : [];
    if (apiMembers.length && !apiKeyPoolAllowsAutoSwitch(destination)) return false;
    const minimum = !selectedDestination && (pool.accounts.some(account => account.id === accountId)
      || apiMembers.some(member => member.id === accountId)) ? 2 : 1;
    if (providerAccounts(provider, pool.accounts, destination).length + apiMembers.length < minimum || !admits()) return false;
    const budget = switchDeadline - performance.now();
    if (budget <= 0) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const available = await Promise.race([
        acquireSubscriptionAccount(destination, keys.model, [], false, {
          remote: options.remote === true, ownComputer: options.ownComputer === true,
          includeApiKeys: true, exclude: new Set([accountId]), planQuotaOnly, dryRun: true,
        }).then(() => true),
        new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), budget); }),
      ]);
      return available && admits();
    } catch {
      return false;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      assertOwner(state);
    }
  };
  const resolveBinding = () => [
    keys.sessionId ? `task:${keys.sessionId}` : '',
    keys.nativeSessionId ? `native:${keys.nativeSessionId}` : '',
  ]
    .filter(Boolean)
    .map((key) => readAccountBinding(key, provider))
    .find(Boolean) ?? (legacyAccountId ? { accountId: legacyAccountId } : undefined)
    ?? ((requestedRef.providerId !== provider || keys.nativeSessionId) && pinnedOwnAccount(requestedRef)
      ? { accountId: pinnedOwnAccount(requestedRef)! } : undefined);
  const binding = resolveBinding();
  if (pinnedLegacyAccountId && binding?.accountId !== pinnedLegacyAccountId
    && (!binding || !('via' in binding) || binding.via !== requestedRoute))
    return { providerId: provider, state: 'unavailable' };
  if (binding && !pinnedLegacyAccountId && (keys.routeProviderId || keys.legacyProviderId) && requestedRoute !== (('via' in binding ? binding.via : undefined) ?? provider)
    && accountProviderId(provider, binding.accountId) !== requestedRoute)
    return { providerId: provider, state: 'unavailable', ...routeEcho,
      ...(await canReplace(binding.accountId, requestedRoute) ? { replacementProviderId: requestedRoute } : {}) };
  // With only the ordinary CLI default, the original readers are the task's account.
  const members = providerAccounts(provider, pool.accounts, requestedRoute);
  const onlyDefault =
    !pool.disconnected && members.length === 1 && members[0].id === 'default' && !members[0].paused;
  // A pre-pool task resumes on the default account; a task that never ran is assigned next turn.
  if (!binding)
    return {
      providerId: provider,
      ...routeEcho,
      state: onlyDefault || keys.nativeSessionId ? 'legacy' : 'unassigned',
    };
  const api = provider === 'openai' ? apiKeyPoolMember(binding.accountId) : undefined;
  if (api) {
    if (options.remote && api.providerId === api.connectionId && requestedRoute !== api.connectionId)
      return { providerId: provider, state: 'unavailable' };
    if (options.remote && (!(apiAlias ? legacyRouteAdmits() : subscriptionRouteAllowsModel(requestedRoute, keys.model, options))
      || !subscriptionRouteAllowsModel(api.connectionId, keys.model, options))) {
      return { providerId: provider, state: 'unavailable' };
    }
    const blocked = !api.paused && !!keys.model && readSubscriptionAccountBlocked(provider, api.id, keys.model);
    const sameAccountAlias = apiAlias?.id === api.id && legacyRouteAdmits();
    const switchAvailable = (blocked || api.paused) && (api.providerId === requestedRoute || sameAccountAlias) && await canReplace(api.id);
    if (resolveBinding()?.accountId !== api.id || apiKeyPoolMember(api.id)?.providerId !== api.providerId)
      return { providerId: provider, state: 'unavailable' };
    return { providerId: provider, state: 'bound', ...routeEcho,
      ...(switchAvailable && sameAccountAlias && api.providerId !== requestedRoute ? { replacementProviderId: api.providerId } : {}),
      account: { kind: 'apiKey', isDefault: false, number: apiKeySessionAccountNumber(api.id, members.length, apiKeyPoolMembers(api.providerId)),
        paused: api.paused, status: blocked ? 'unavailable' : 'ready',
        ...(blocked ? { blocked: true, switchAvailable } : api.paused ? { switchAvailable } : {}) } };
  }
  // The task keeps its account wherever that account belongs now; number it among its own provider.
  const config = pool.accounts.find((a) => a.id === binding.accountId);
  // This fallback number identifies the retained native history slot; computing a logical
  // account ordinal would depend on unrelated cached identities (or require quota fan-out).
  const index = config ? accountSiblings(provider, pool.accounts, config.id).findIndex(a => a.id === config.id) : -1;
  if (disconnectedFor(pool, provider, binding.accountId)) return { providerId: provider, state: 'unavailable' };
  if (
    !config || index < 0 ||
    (binding.accountId === 'default' && !defaultAccountBound(provider))
  ) {
    const destination = pinnedLegacyAccountId ? accountProviderId(provider, binding.accountId)
      : options.remote && keys.routeProviderId && keys.model ? requestedRoute : undefined;
    const replacement = destination && await canReplace(binding.accountId, pinnedLegacyAccountId ? undefined : destination)
      && resolveBinding()?.accountId === binding.accountId;
    return { providerId: provider, state: 'unavailable', ...routeEcho,
      ...(replacement ? { replacementProviderId: destination } : {}) };
  }
  const info = await snapshot(state, provider, config.id);
  assertOwner(state);
  const usage = providerGroupMemberUsageState(
    info.usage ?? {},
    undefined,
    Date.now(),
    provider === 'openai' ? 'codex' : 'claude-code',
  );
  // The controller hands the task off only when a fresh start here would take another account
  // (same judgment as the local pre-send failover). Accounts merged from a legacy connection move
  // too (2026-11-13): a task on the `openai` route bound to one is an ordinary pool task.
  const blockReason = keys.model !== undefined && !config.paused
    ? readSubscriptionAccountBlockReason(provider, config.id, keys.model) : null;
  const blocked = blockReason !== null;
  // Quota alone cannot authorize retiring native history. Probe actual replacement admission
  // without reserving or rebinding, within the original query's shared budget.
  const switchAvailable = (blocked || config.paused)
    && await canReplace(config.id, undefined, blockReason === 'plan-exhausted');
  const latestPool = readPool(provider);
  if (!latestPool || disconnectedFor(latestPool, provider, config.id)
    || !latestPool.accounts.some(account => account.id === config.id)
    || resolveBinding()?.accountId !== config.id
    || (config.id === 'default' && !defaultAccountBound(provider)))
    return { providerId: provider, state: 'unavailable' };
  const destination = accountProviderId(provider, config.id);
  return {
    providerId: provider,
    state: 'bound',
    ...routeEcho,
    ...(switchAvailable && destination !== requestedRoute ? { replacementProviderId: destination } : {}),
    account: {
      ...(provider === 'openai' ? { kind: 'subscription' as const } : {}),
      isDefault: config.id === 'default',
      number: index + 1,
      ...(info.auth.identity ? { identity: info.auth.identity } : {}),
      ...(info.auth.plan ? { plan: info.auth.plan } : {}),
      ...(info.auth.planTier ? { planTier: info.auth.planTier } : {}),
      ...(info.auth.planDisplayName ? { planDisplayName: info.auth.planDisplayName } : {}),
      ...(info.auth.planType ? { planType: info.auth.planType } : {}),
      paused: config.paused,
      status: info.unavailable
        ? 'unavailable'
        : !info.auth.authenticated
          ? 'signed-out'
          : usage.limited
            ? 'limited'
            : 'ready',
      ...(info.auth.authenticated ? accountUsage(info.usage) : {}),
      ...(info.auth.authenticated && info.usageAt !== undefined ? { usageUpdatedAt: info.usageAt } : {}),
      ...(blocked ? { blocked: true as const, switchAvailable } : {}),
      ...((keys.routeProviderId || keys.legacyProviderId) && config.paused ? { switchAvailable } : {}),
      // The task follows its account (subscription-account-pools.md 任务跟着账号走). Tell the local
      // composer where the account lives now so an emptied source is not shown as disconnected for
      // this task; remote replies keep their existing shape.
      ...(!options.remote && destination !== requestedRoute ? { ownerProviderId: destination } : {}),
    },
  };
}

/** A share stays on its published provider, even when its original account was merged elsewhere. */
export async function canSwitchHostedSubscriptionAccount(
  providerId: string, sessionId: string, model: string,
): Promise<boolean> {
  const ref = resolveSubscriptionPoolProvider(providerId);
  if (!ref) return false;
  const view = await readSubscriptionSessionAccount(ref.kind, {
    sessionId, model, routeProviderId: providerId,
  }, { remote: true });
  if (view.state === 'bound') {
    return (view.account.blocked === true || view.account.paused === true)
      && view.account.switchAvailable === true
      && (!view.replacementProviderId || view.replacementProviderId === providerId);
  }
  return view.state === 'unavailable' && view.replacementProviderId === providerId;
}

export async function readSubscriptionPoolUsage(
  providerId: string,
  options: { fresh?: boolean } = {},
): Promise<Usage | null | undefined> {
  const found = poolFor(providerId);
  if (!found) return undefined;
  if (found.off) return null;
  const { kind: provider, pool, ref } = found;
  const state = currentRuntime();
  // A provider's quota comes from its own accounts only.
  const members = providerAccounts(provider, pool.accounts, ref.providerId);
  const fresh = options.fresh === true;
  const infos = await Promise.all(members.map((a) => snapshot(state, provider, a.id, fresh, fresh)));
  assertOwner(state);
  const latest = readPool(provider);
  if (!latest || (latest.disconnected && ref.providerId === provider)) return null;
  const current = providerAccounts(provider, latest.accounts, ref.providerId);
  const accounts = members.map(a => current.find(entry => entry.id === a.id));
  const now = Date.now();
  const choose = (
    usageOf: (info: AccountSnapshot) => ReturnType<typeof providerGroupMemberUsageState>,
  ) => {
    const candidates = accounts.flatMap((a, i) => {
      if (!a) return [];
      const usage = usageOf(infos[i]);
      return [{
        ...a,
        key: a.id,
        accountKey: infos[i].auth.authenticated && !infos[i].unavailable ? infos[i].accountKey : undefined,
        usable: infos[i].auth.authenticated && !usage.limited,
        running: state.running.get(keyOf(provider, a.id))?.size ?? 0,
        // Quota reads reserve nothing: busy accounts still have quota. Only
        // acquireSubscriptionAccount applies the hard concurrency admission.
        limit: Number.POSITIVE_INFINITY,
        urgency: usage.urgency,
        fiveHourTight: usage.fiveHourTight,
        fiveHourLeft: usage.fiveHourLeft,
        headroom: usage.headroom,
      }];
    });
    const grouped = accountCandidates(state, provider, candidates, {
      lastPicked: state.lastPicked.get(ref.providerId),
    });
    const id = pickRouteMember(grouped.candidates, providerStrategy(ref.providerId, provider, latest),
      { ...grouped, weightCounters: state.weightCounters.get(ref.providerId) }).key;
    return id
      ? members.findIndex((a) => a.id === id)
      : accounts.findIndex((a, i) => a && !a.paused && infos[i].auth.authenticated);
  };
  const base = choose((info) =>
    providerGroupMemberUsageState(
      info.usage ?? {},
      undefined,
      now,
      provider === 'openai' ? 'codex' : 'claude-code',
    ),
  );
  if (base < 0) return null;
  if (provider === 'anthropic') {
    const usage = infos[base].usage?.claudeUsage;
    if (!usage) return null;
    const models = new Set(
      infos.flatMap(
        (info) =>
          info.usage?.claudeUsage?.scoped?.map((w) => w.modelId ?? w.modelDisplayName) ?? [],
      ),
    );
    const scoped = [...models].flatMap((model) => {
      const selected = choose((info) =>
        providerGroupMemberUsageState(info.usage ?? {}, model, now, 'claude-code'),
      );
      const window = matchScopedWindowForModel(infos[selected]?.usage?.claudeUsage?.scoped, model);
      return window ? [window] : [];
    });
    return { claudeUsage: { ...usage, scoped } };
  }
  // Each bucket keeps both windows from one eligible account. Do not publish a
  // single account's exhausted model bucket as the whole provider's quota.
  const keys = new Set(
    infos.flatMap((info) => Object.keys(info.usage?.codexUsage?.appServerBuckets ?? {})),
  );
  const buckets = Object.fromEntries(
    [...keys].flatMap((key) => {
      const selected = choose((info) =>
        providerGroupMemberUsageState(
          {
            codexUsage: {
              appServerBuckets: null,
              webSnapshot: info.usage?.codexUsage?.appServerBuckets?.[key] ?? null,
            },
          },
          undefined,
          now,
          'pi',
        ),
      );
      const bucket = infos[selected]?.usage?.codexUsage?.appServerBuckets?.[key];
      return bucket ? [[key, bucket]] : [];
    }),
  );
  return {
    codexUsage: {
      appServerBuckets: buckets,
      webSnapshot: buckets.codex ?? buckets.__default__ ?? null,
      nativeAccountPool: true,
    },
  };
}
/** Assignable signed-in accounts in pool order, for owner-enabled quota sharing.
 * Includes the pinned serving account of a merged subscription provider, and returns the
 * authoritative pool kind alongside each snapshot so callers never re-guess the provider family.
 */
export async function readSubscriptionPoolAccountUsages(
  providerId: string,
): Promise<Array<{ kind: SubscriptionProvider; usage: Usage | undefined }> | undefined> {
  const found = poolFor(providerId);
  if (!found || found.off || found.ref.apiKey) return undefined;
  const { kind: provider } = found;
  const state = currentRuntime();
  const accounts = servingAccounts(found).filter((account) => !account.paused);
  const infos = await Promise.all(
    accounts.map((a) => snapshot(state, provider, a.id, false, false, 'read', true)),
  );
  assertOwner(state);
  const latestFound = poolFor(providerId);
  if (!latestFound || latestFound.off || latestFound.ref.apiKey || latestFound.kind !== provider) return [];
  const latestServing = new Set(
    servingAccounts(latestFound).filter((account) => !account.paused).map((account) => account.id),
  );
  const available = accounts.flatMap((account, index) =>
    latestServing.has(account.id) && infos[index].auth.authenticated
      ? [{ id: account.id, usage: infos[index].usage,
        accountKey: !infos[index].unavailable ? infos[index].accountKey : undefined }]
      : [],
  );
  return accountProfileGroups(state, provider, available, account => account.accountKey).map(group => ({
    kind: provider,
    usage: group[0].usage,
  }));
}
function accountUsage(usage: Usage | undefined): { usage?: SubscriptionAccountUsage } {
  if (usage?.claudeUsage) return { usage: { claude: usage.claudeUsage } };
  const buckets = usage?.codexUsage?.appServerBuckets;
  return buckets && Object.keys(buckets).length > 0
    ? { usage: { codex: { buckets, planType: usage?.codexPlan, credits: usage?.codexCredits ?? null } } }
    : {};
}
/** Owner-local read for plugins and Agent tools. Uses the UI's per-account reader/cache, not SQL. */
export async function readSubscriptionUsage(providerId?: string) {
  const state = currentRuntime();
  assertOwner(state);
  const targets = (['anthropic', 'openai'] as const).flatMap(provider =>
    (readPool(provider) ?? defaultPool()).accounts
      .filter(account => accountStillPresent(state, provider, account.id)
        && (account.id !== 'default' || defaultAccountBound(provider))
        && (!providerId || accountProviderId(provider, account.id) === providerId))
      .map(account => ({ provider, id: account.id, providerId: accountProviderId(provider, account.id) })));
  await Promise.all(targets.map(account => snapshot(state, account.provider, account.id)));
  assertOwner(state);
  // Reads yield to removal, movement, native revocation and login. Recheck membership and use
  // the latest owned cache, never an earlier result retained across another account's await.
  const current = targets.filter(target => {
    if (!accountStillPresent(state, target.provider, target.id)
      || (target.id === 'default' && !defaultAccountBound(target.provider))
      || accountProviderId(target.provider, target.id) !== target.providerId) return false;
    return state.cache.has(keyOf(target.provider, target.id));
  });
  const accounts = (['anthropic', 'openai'] as const).flatMap(provider =>
    accountProfileGroups(state, provider, current.filter(target => target.provider === provider)).map(group => {
      const target = group[0];
      const info = state.cache.get(keyOf(provider, target.id))!;
      return subscriptionUsageView({ providerId: target.providerId, provider, accountId: target.id,
        authenticated: info.auth.authenticated, unavailable: info.unavailable, plan: info.auth.plan,
        planTier: info.auth.planTier, planDisplayName: info.auth.planDisplayName, planType: info.auth.planType,
        ...accountUsage(info.usage), updatedAt: info.usageAt }, Date.now());
    }));
  return { scope: 'local', accounts };
}
export function readSubscriptionPool(
  providerId: string,
  previewDefault = false,
  taskId?: string,
  /** Owner service only: native binding resolved from an older task's saved metadata. */
  nativeSessionId?: string,
): Promise<SubscriptionPoolView> {
  return readSubscriptionPoolView(providerId, previewDefault, taskId, false, nativeSessionId);
}

async function readSubscriptionPoolView(
  providerId: string,
  previewDefault: boolean,
  taskId?: string,
  forceUsage = false,
  nativeSessionId?: string,
): Promise<SubscriptionPoolView> {
  const state = currentRuntime();
  const ref = resolveSubscriptionPoolProvider(providerId);
  if (!ref) throw new Error('Unknown subscription provider');
  const provider = ref.kind;
  // Only built-in providers have the CLI default slot before any account exists.
  const pool = readPool(provider) ?? (ref.providerId === provider ? defaultPool() : { ...defaultPool(), accounts: [] });
  // A candidate source shows the task's bound account only when that account belongs
  // there now. The source it was originally bound through is not enough: after the
  // account is taken out, browsing the original source must preview that source's
  // remaining accounts, not the moved one (2026-12-01, #14460). The task-level
  // binding (readTaskPoolAccount) still names the original account until an explicit
  // source reselection hands the task over.
  const binding = (taskId ? readAccountBinding(`task:${taskId}`, provider) : undefined)
    ?? (nativeSessionId ? readAccountBinding(`native:${nativeSessionId}`, provider) : undefined);
  const bound = binding && accountProviderId(provider, binding.accountId) === ref.providerId
    ? binding.accountId : undefined;
  // A provider lists its own accounts. A task's read also keeps the task's own account when it now
  // belongs to another provider, so the task never shows someone else's account.
  const previewAccounts = previewDefault && !pool.accounts.some(account => account.id === 'default')
    ? [{ ...DEFAULT_SUBSCRIPTION_ACCOUNT }, ...pool.accounts] : pool.accounts;
  const listed = previewAccounts.filter(
    (account) => (previewDefault && account.id === 'default')
      || accountProviderId(provider, account.id) === ref.providerId || account.id === bound,
  );
  const accounts = await Promise.all(
    listed.map(async (account) => {
      // The add-provider wizard may present an unbound CLI login, but detection
      // must never populate the authorized dispatch cache or fetch its quota.
      const preview = previewDefault && account.id === 'default';
      const info: AccountSnapshot = preview
        ? await (
            legacyCodexDefault(provider)
              ? readLegacyCodexAccount()
              : readNativeAccount(provider, directoryFor(provider, 'default'))
          )
            .then((auth) => ({ auth, at: Date.now() }))
            .catch(() => ({ auth: { authenticated: false }, unavailable: true, at: Date.now() }))
        : await snapshot(state, provider, account.id, forceUsage, forceUsage);
      const usage = providerGroupMemberUsageState(
        info.usage ?? {},
        undefined,
        Date.now(),
        provider === 'openai' ? 'codex' : 'claude-code',
      );
      const { lastConfirmedIdentity: _lastIdentity, reloginIdentity: _renewalIdentity, linkedLogin: _linkedLogin, longLivedToken: tokenRecord, ...visibleAccount } = account;
      const customLabel = !preview ? readSubscriptionAccountName(provider, account.id) : undefined;
      return {
        ...visibleAccount,
        directory: directoryFor(provider, account.id),
        ...(provider === 'openai' ? { codexResetProviderId: codexResetProviderIdForAccount(account.id) } : {}),
        ...(account.id === 'default' && legacyCodexDefault(provider) ? { legacy: true } : {}),
        ...(customLabel ? { label: customLabel } : {}),
        identity: info.auth.identity,
        ...(info.auth.authenticated && !info.unavailable && info.accountKey ? { accountKey: info.accountKey } : {}),
        plan: info.auth.plan,
        planTier: info.auth.planTier,
        planDisplayName: info.auth.planDisplayName,
        planType: info.auth.planType,
        ...(provider === 'anthropic' && !disconnectedFor(pool, provider, account.id) && info.auth.authenticated
          && info.auth.loginExpiresAt ? { loginExpiresAt: info.auth.loginExpiresAt } : {}),
        ...(provider === 'anthropic' && !disconnectedFor(pool, provider, account.id) && !info.unavailable
          && info.auth.longLivedToken ? { longLivedToken: {
            ...(tokenRecord?.mintedAt
              ? { expiresAt: new Date(tokenRecord.mintedAt + LONG_LIVED_TOKEN_LIFETIME_MS).toISOString() } : {}),
            storedLogin: info.auth.longLivedToken.storedLogin === true,
            verification: tokenRecord?.verification ?? ('pending' as const),
            ...(info.auth.longLivedToken.source === 'settings' ? { settingsOnly: true as const } : {}),
          } } : {}),
        ...(info.auth.errorReason === 'codex_provider_managed_auth'
          ? { authIssue: 'codex-provider-managed-auth' as const }
          : info.auth.errorReason === 'account_mismatch'
            ? { authIssue: provider === 'anthropic' ? 'claude-account-mismatch' as const : 'account-mismatch' as const }
            : info.auth.errorReason === 'token_account_mismatch'
              ? { authIssue: 'claude-token-account-mismatch' as const }
              : {}),
        status:
          disconnectedFor(pool, provider, account.id) && !preview
            ? ('signed-out' as const)
            : info.unavailable
              ? ('unavailable' as const)
              : !info.auth.authenticated
                ? ('signed-out' as const)
                : usage.limited
                  ? ('limited' as const)
                  : ('ready' as const),
        running: state.running.get(keyOf(provider, account.id))?.size ?? 0,
        ...(!disconnectedFor(pool, provider, account.id) && info.auth.authenticated ? accountUsage(info.usage) : {}),
        ...(!preview && !disconnectedFor(pool, provider, account.id) && info.auth.authenticated && info.usage
          ? (() => {
              const capacity = provider === 'anthropic'
                ? readClaudeCapacityEstimates(account.id, info.usage.claudeUsage, undefined, undefined, { includeShort: true })
                : readCodexCapacityEstimates(account.id, info.usage.codexUsage, undefined, undefined, { includeShort: true });
              return capacity.length > 0 ? { capacity } : {};
            })()
          : {}),
        ...(!preview && !disconnectedFor(pool, provider, account.id) && info.auth.authenticated
          ? (() => {
              const coolingScopes = accountCoolingScopes(state, provider, account.id);
              return coolingScopes ? { coolingScopes } : {};
            })()
          : {}),
      };
    }),
  );
  assertOwner(state);
  const visibleAccounts = accountProfileGroups(state, provider, accounts, account => account.accountKey).map(group => {
    // A task-scoped picker must still find its exact bound profile, even when another home is
    // preferred for new tasks. Otherwise retain the provider's stable account order.
    const representative = group.find(account => account.id === bound) ?? group[0];
    if (group.length === 1) return representative;
    const limit = Math.min(...group.map(effectiveConcurrencyLimit));
    return { ...representative, ...concurrencyLimitPatch(Number.isFinite(limit) ? limit : null),
      paused: group.every(account => account.paused), weight: group[0].weight,
      running: group.reduce((sum, account) => sum + account.running, 0),
    };
  });
  const apiAccounts = provider === 'openai' && !previewDefault ? apiKeyPoolMembers(ref.providerId).map(member => {
    const connection = getActiveCatalog().providers.find(row => row.id === member.connectionId);
    const checks = connection ? openAiGroupAccountResult(connection).checks ?? [] : [];
    return { id: member.id, paused: member.paused, limit: member.limit, limitSet: member.limitSet, weight: member.weight,
      identity: connection?.name ?? member.connectionId, directory: '',
      apiKey: { connectionId: member.connectionId, checks },
      status: (checks.length && checks.some(check => !check.blocked) ? 'ready' : 'unavailable') as 'ready' | 'unavailable',
      running: state.running.get(keyOf(provider, member.id))?.size ?? 0 };
  }) : [];
  return {
    providerId: ref.providerId,
    kind: provider,
    configured: readPool(provider) !== null,
    strategy: providerStrategy(ref.providerId, provider, pool),
    ...(taskId ? { boundAccountId: bound ?? null } : {}),
    accounts: apiAccounts.length ? poolDispatchOrder(providerId, [...visibleAccounts, ...apiAccounts]) : visibleAccounts,
    ...(previewDefault
      ? { defaultAdded: defaultLoginAdded(state, provider, accounts.find((account) => account.id === 'default')) }
      : {}),
  };
}

/**
 * Add-provider preview (2026-11-14 user decision): the CLI's own login is already in Cindy when the
 * built-in provider uses it, or when the same identity is already signed in as another account of
 * this kind. The wizard then offers no shortcut for it. Saved records and cached identities only:
 * no extra CLI or quota reads.
 */
function defaultLoginAdded(
  state: OwnerRuntime,
  provider: SubscriptionProvider,
  cli: SubscriptionPoolView['accounts'][number] | undefined,
): boolean {
  const saved = readPool(provider);
  // Older connected providers use an implicit default slot before any pool is saved.
  if ((!saved || saved.accounts.some((account) => account.id === 'default'))
    && !disconnectedFor(saved, provider, 'default') && defaultAccountBound(provider)) return true;
  const identity = cli && (cli.status === 'ready' || cli.status === 'limited')
    ? cli.identity?.trim().toLowerCase() : undefined;
  if (!identity) return false;
  return (saved?.accounts ?? []).some((account) => account.id !== 'default'
    && !disconnectedFor(saved, provider, account.id)
    && [account.lastConfirmedIdentity, state.cache.get(keyOf(provider, account.id))?.auth.identity]
      .some((value) => value?.trim().toLowerCase() === identity));
}

/** Each provider assigns among its own accounts with its own policy; built-ins keep the pool's. */
function providerStrategy(
  providerId: string,
  kind: SubscriptionProvider,
  pool: { strategy: SubscriptionPoolView['strategy'] },
): SubscriptionPoolView['strategy'] {
  return providerId === kind ? pool.strategy : readProviderStrategy(providerId) ?? DEFAULT_ROUTE_STRATEGY;
}

/** Every assignable account is at its concurrency limit (2026-11-11: full accounts take no new task). */
export const SUBSCRIPTION_ACCOUNTS_FULL_ERROR =
  '[SUBSCRIPTION_ACCOUNTS_FULL] every available subscription account has reached its concurrency limit';

export type RemoteSubscriptionInvoke = (
  deviceId: string,
  channel: string,
  args: unknown[],
  options: { preSend: () => void },
) => Promise<{ ok: boolean; result?: unknown }>;

interface RemoteTaskAccountRow {
  providerId?: string | null; agentKind: string; sdkSessionId?: string | null;
  agentDeviceId?: string | null; remoteHostId?: string | null; model?: string | null;
}

function taskSubscriptionProvider(row: RemoteTaskAccountRow): SubscriptionProvider | null {
  const id = row.providerId ?? '';
  return (id === 'anthropic' || /^anthropic-sub-[a-f0-9]{8}$/.test(id)) && ['cc', 'claude-code'].includes(row.agentKind)
    ? 'anthropic' : (id === 'openai' || /^openai-sub-[a-f0-9]{8}$/.test(id))
      && ['codex', 'cc', 'claude-code', 'pi'].includes(row.agentKind) ? 'openai' : null;
}

/**
 * Same-account remote Agent: the executing computer owns the task's account binding, quota and new
 * route grants, so ask it through the existing owner-only reads. One `session` read per send (as
 * before); a blocked account includes the executor's actual replacement admission in that reply.
 * The separate quota read remains only for the pre-existing paused-account recovery. Older hosts
 * never report replacement admission, and a missing/old reply never authorizes retiring context.
 */
async function readRemoteTaskAccount(
  provider: SubscriptionProvider,
  row: RemoteTaskAccountRow & { agentDeviceId: string },
  invokeRemote: RemoteSubscriptionInvoke,
): Promise<{ number: number; paused: boolean; blocked: boolean; available: boolean; replacementProviderId?: string } | null> {
  const state = currentRuntime();
  const preSend = () => assertOwner(state);
  const legacyProviderId = provider === 'openai' && row.providerId && !taskSubscriptionProvider(row)
    ? row.providerId : undefined;
  const routeProviderId = legacyProviderId ? undefined : row.providerId ?? undefined;
  const read = readAccountBeforeSend(invokeRemote, state);
  const reply = await read(row.agentDeviceId, SUBSCRIPTION_ACCOUNTS_CHANNEL, [{
    action: 'session', providerId: provider,
    ...(row.sdkSessionId ? { nativeSessionId: row.sdkSessionId } : {}),
    ...(row.model ? { model: row.model } : {}),
    ...(legacyProviderId ? { legacyProviderId } : {}),
    ...(routeProviderId ? { routeProviderId } : {}),
  }], { preSend });
  assertOwner(state);
  const view = reply.ok ? parseSubscriptionSessionAccountView(reply.result, provider) : null;
  // Old hosts may ignore the alias field and report a blocked binding. Only the new explicit
  // destination admission permits changing a legacy task's saved source after its handoff.
  if (legacyProviderId && !view?.routeProviderId) return view?.replacementProviderId === 'openai'
    ? { number: view.state === 'bound' ? view.account.number : 0, paused: false, blocked: true, available: true,
      replacementProviderId: view.replacementProviderId }
    : null;
  // Older hosts ignore routeProviderId. Their kind-only reply cannot authorize changing a
  // created provider's native context; built-in routes retain their original compatibility path.
  const requestedRoute = routeProviderId ?? legacyProviderId;
  if (requestedRoute !== provider && view?.routeProviderId !== requestedRoute) return null;
  if (view?.routeProviderId !== undefined && view.routeProviderId !== requestedRoute) return null;
  if (view?.state === 'unavailable' && view.replacementProviderId)
    return { number: 0, paused: false, blocked: true, available: true, replacementProviderId: view.replacementProviderId };
  // Older hosts lack the query. Do not guess another computer's account from local state.
  if (view?.state !== 'bound') return null;
  const { number, paused } = view.account;
  const blocked = view.account.blocked === true;
  const replacement = view.replacementProviderId ? { replacementProviderId: view.replacementProviderId } : {};
  if (!paused || view.routeProviderId !== undefined) return { number, paused, blocked, ...replacement,
    available: (blocked || paused) && view.account.switchAvailable === true };
  if (!row.model) return { number, paused, blocked, available: false };
  const availableReply = await read(row.agentDeviceId, 'maker:subscription-pool:quota',
    [provider, row.model], { preSend });
  assertOwner(state);
  const available = availableReply.ok
    ? availableReply.result as { providerId?: unknown; model?: unknown; available?: unknown } | null : null;
  return {
    number, paused, blocked,
    available: available?.providerId === provider && available.model === row.model && available.available === true,
  };
}

/**
 * Account failover for a same-account remote Agent task (subscription-account-pools.md 账号间自动换号):
 * a token for the executing computer's bound account when it cannot take the task model now and
 * that computer's pool can serve the model with another account; otherwise null. Read-only.
 */
export async function readRemoteSubscriptionAccountSwitch(
  row: RemoteTaskAccountRow,
  invokeRemote: RemoteSubscriptionInvoke,
): Promise<string | null> {
  const remote = await readRemoteSubscriptionAccountHandoff(row, invokeRemote);
  return remote?.available && (remote.blocked || remote.paused) ? `${row.agentDeviceId}#${remote.number}` : null;
}

/** Executor-confirmed destination for a saved source that was merged into another provider. */
export async function readRemoteSubscriptionAccountHandoff(
  row: RemoteTaskAccountRow,
  invokeRemote: RemoteSubscriptionInvoke,
): ReturnType<typeof readRemoteTaskAccount> {
  const standardProvider = taskSubscriptionProvider(row);
  const legacy = !standardProvider && !!row.providerId
    && row.providerId !== 'openai' && row.providerId !== 'anthropic'
    && ['codex', 'cc', 'claude-code', 'pi'].includes(row.agentKind);
  const provider = standardProvider ?? (legacy ? 'openai' : null);
  if (!provider || row.remoteHostId || !row.agentDeviceId || isProviderShareAgentDeviceId(row.agentDeviceId)
    || (!row.sdkSessionId && !legacy && row.providerId === provider) || !row.model) return null;
  const remote = await readRemoteTaskAccount(provider,
    { ...row, agentDeviceId: row.agentDeviceId, sdkSessionId: row.sdkSessionId }, invokeRemote);
  return remote;
}

/** Pre-send probe only: preserve native history bindings until the host has durably
 * handed off the transcript and starts a fresh context. Never reserve a task here. */
export async function needsSubscriptionAccountHandoff(
  sessionId: string,
  row: RemoteTaskAccountRow,
  invokeRemote?: RemoteSubscriptionInvoke,
): Promise<boolean> {
  if (row.remoteHostId || (row.agentDeviceId && isProviderShareAgentDeviceId(row.agentDeviceId))) return false;
  // Other computers resolve their own providers. Registered legacy targets can own several
  // accounts too; their source-switch admission is confirmed by the executing computer.
  const resolved = !row.agentDeviceId ? resolveSubscriptionPoolProvider(row.providerId) : null;
  const local = resolved;
  const provider = row.agentDeviceId
    ? taskSubscriptionProvider(row) ?? (row.providerId && ['codex', 'cc', 'claude-code', 'pi'].includes(row.agentKind) ? 'openai' : null)
    : local && (local.kind === 'openai' || ['cc', 'claude-code'].includes(row.agentKind)) ? local.kind : null;
  if (!provider || !row.sdkSessionId) return false;
  if (row.agentDeviceId) {
    if (!invokeRemote) throw new Error('Remote subscription account query is not configured');
    const remote = await readRemoteTaskAccount(provider,
      { ...row, agentDeviceId: row.agentDeviceId, sdkSessionId: row.sdkSessionId }, invokeRemote);
    if (!remote) return false;
    // A paused account must not take the next turn: no replacement fails the send.
    if (remote.paused) {
      if (!remote.available) throw new Error('No subscription account is available');
      return true;
    }
    // A blocked account (usage limit, sign-in, overload) gives way only when that computer can
    // continue with another account; otherwise the message goes to the original account as before.
    return remote.blocked && remote.available;
  }
  const pool = readPool(provider);
  if (!pool) return false;
  const binding = readAccountBinding(`task:${sessionId}`, provider)
    ?? readAccountBinding(`native:${row.sdkSessionId}`, provider);
  if (!binding && provider === 'openai' && !legacyCodexDefault(provider)) return false;
  // The user switched this task to another provider of this kind than its account was bound
  // through (2026-11-13; switching closes the runtime, see setModel). The next turn continues on
  // that provider's accounts with the handed-off context, unless its account already belongs there.
  // Reselecting the same source id after the account was taken out of it is also a switch:
  // binding.via is omitted for the built-in provider, so the id still matches, but the account
  // no longer belongs there (2026-12-01, #14460). Ordinary continue and history forks without
  // that explicit selection keep following the account.
  const sourceSwitched = binding && local
    && accountProviderId(provider, binding.accountId) !== local.providerId
    && (local.providerId !== (binding.via ?? provider)
      || readExplicitSubscriptionSourceSelection(sessionId) === local.providerId);
  if (sourceSwitched) {
    // Fail before closing the old runtime if the new provider cannot serve the model.
    const candidate = await acquireSubscriptionAccount(local.providerId, row.model ?? undefined, [], false, { resuming: false });
    candidate?.release();
    return true;
  }
  const id = binding?.accountId ?? 'default';
  if (!id || !pool.accounts.some(a => a.id === id && a.paused)) return false;
  // Pausing hands a task to another account of the provider that account belongs to now; a
  // provider with a single account (an independent one) has nowhere to hand it.
  const owner = accountProviderId(provider, id);
  if ((pool.disconnected && owner === provider) || providerAccounts(provider, pool.accounts, owner).length < 2) return false;
  // Fail before closing the old runtime if the remaining pool cannot serve the model.
  const candidate = await acquireSubscriptionAccount(owner, row.model ?? undefined, [], false, { resuming: false });
  candidate?.release();
  return true;
}

export interface SubscriptionAccountLease {
  account?: NativeSubscriptionAccount;
  /** Private execution route selected by the owner; never accepted from the controller. */
  apiConnectionId?: string;
  /** New turns must not reuse a disabled, renewing or unverified account. */
  assertDispatchable(model?: string): void;
  verifyLinkedLogin?(): Promise<void>;
  /** Resolve an authenticated private Pi wire request to the live task model. */
  logicalModel?(wireModel: string): string;
  /** Pool account id (not the owner-scoped capability id). */
  accountId: string;
  /** Selected from an existing task binding or an explicit legacy route rather than by the pool policy. */
  pinned: boolean;
  /**
   * Records the failure like a provider group member (usage limit until reset, auth/overload
   * briefly) and returns whether the group policy would move this work to another member.
   */
  observeFailure(error: unknown, model: string | undefined, phase: 'start' | 'run'): boolean;
  /** Clears recent overload probation for this account/model once a real turn succeeds. */
  observeSuccess?(model?: string): void;
  changeModel(model: string, apply: () => Promise<void>): Promise<void>;
  bind(keys: string[]): Promise<void>;
  /** Transfer this reservation to a task until its next runtime takes over. */
  reserveForTask(taskId: string): void;
  running(active: boolean): void;
  release(): void;
}

/** Read exactly the admission/selection used by a new task, without reserving,
 * binding or advancing either cursor. Quota previews deliberately remain separate. */
export async function readSubscriptionPoolScheduling(
  providerId: string, model: string,
  options: { remote?: boolean; ownComputer?: boolean; capability?: 'image.generate'; agent?: AgentKind; excludeCreditsFallback?: boolean } = {},
): Promise<SubscriptionPoolScheduling | null> {
  let summary: SubscriptionPoolScheduling | null = null;
  await acquireSubscriptionAccount(providerId, model, [], false, {
    ...options, includeApiKeys: true, resuming: false, dryRun: true,
    reportScheduling: value => { summary = value; },
  });
  return summary;
}
interface AccountAcquireOptions {
    remote?: boolean;
    agent?: AgentKind;
    /** Images use the media catalog, but still require an exact model ID for remote grants. */
    capability?: 'image.generate';
    /** 远程调用来自自己的其他电脑(不是受邀者)。 */
    ownComputer?: boolean;
    accountId?: string;
    resuming?: boolean;
    /** A local history operation, never send admission or an unpinned pool pick. */
    forkHistoryGuard?: () => void;
    /** Accounts already tried for this start (provider group: each member at most once per round). */
    exclude?: ReadonlySet<string>;
    /**
     * Moving a task off a ChatGPT account whose plan window is used up: only an account with plan
     * quota left may take it. Without this, credits-only accounts are a last resort for new picks.
     */
    planQuotaOnly?: boolean;
    excludeCreditsFallback?: boolean;
    /** Only check that the policy can select an account (throws otherwise); reserve nothing, return null. */
    dryRun?: boolean;
    /** Internal read-only projection, delivered only with dryRun before admission errors. */
    reportScheduling?(value: SubscriptionPoolScheduling): void;
    /**
     * False for sessions the CLI starts without the user's settings (device-hosted tasks, isolated
     * teammates, reviews). A long-lived token kept in user settings is invisible to them, so such an
     * account can only serve them while its ordinary login is still signed in.
     */
    userSettingsLoaded?: boolean;
}

/** A single restored Key is a direct provider, not a pool to dispatch explicitly through. */
export function isStandaloneApiKeyPoolConnection(connectionId: string): boolean {
  const members = apiKeyPoolMembers(connectionId);
  const pool = readPool('openai');
  return members.length === 1 && members[0]?.connectionId === connectionId
    && providerAccounts('openai', pool?.accounts ?? [], connectionId).length === 0;
}

export function acquireSubscriptionAccount(providerId: string, model: string | undefined, keys: string[],
  control: boolean, options: AccountAcquireOptions & { includeApiKeys: true }): Promise<SubscriptionAccountLease | null>;
export function acquireSubscriptionAccount(providerId: string, model: string | undefined, keys: string[],
  control?: boolean, options?: AccountAcquireOptions): Promise<(SubscriptionAccountLease & { account: NativeSubscriptionAccount }) | null>;
/** Await status first; selection and reservation then happen in one synchronous segment. */
export async function acquireSubscriptionAccount(
  providerId: string,
  model: string | undefined,
  keys: string[],
  control = false,
  options: AccountAcquireOptions & { includeApiKeys?: true } = {},
): Promise<SubscriptionAccountLease | null> {
  const ref = resolveSubscriptionPoolProvider(providerId);
  if (!ref) return null;
  const provider = ref.kind;
  const createdImage = ref.created && provider === 'openai' && options.capability === 'image.generate';
  if (createdImage && model !== subscriptionImageModelId(providerId))
    throw new Error('No subscription account is available');
  const pool = readPool(provider);
  if (!pool) return null;
  const state = currentRuntime();
  const agent = options.agent ?? (model?.startsWith('chatgpt/') ? 'pi' : 'codex');
  // The selected member inherits the group's model range. Both the named
  // source and the selected route must admit the original logical ID.
  const apiRouteAdmits = (id: string, requestedModel: string) =>
    (!options.remote || id === ref.providerId || subscriptionRouteAllowsModel(ref.providerId, requestedModel, options))
    && subscriptionRouteAllowsModel(id, requestedModel, options);
  const apiAllowed = (id: string, boundFork: boolean) => !options.capability && !!model
    && hasCustomProviderKey(id, agent)
    && (boundFork ? hasOpenAiGroupApiModel(id, apiKeyEngineModel(model, agent), agent)
      : !control && isLocalOpenAiGroupAccountUsable(id, id, apiKeyEngineModel(model, agent), agent))
    && apiRouteAdmits(id, model);
  const accountsFor = (accounts: SubscriptionAccountConfig[], owner: string): SubscriptionAccountConfig[] => {
    const native = providerAccounts(provider, accounts, owner);
    return provider === 'openai' && options.includeApiKeys ? poolDispatchOrder(owner, [...native, ...apiKeyPoolMembers(owner)]) : native;
  };
  const bindings = keys.map((key) => readAccountBinding(key, provider)).filter(Boolean);
  let binding = bindings[0];
  // A stale caller may still carry the pre-switch native id. Never resume it in
  // the newly bound task account's home or overwrite its historical ownership.
  if (bindings.some(entry => entry?.accountId !== binding?.accountId))
    throw new Error('The task subscription account changed');
  // A task naming another provider of this kind than the one its account was bound through was
  // switched there by the user (2026-11-13). A task whose account was moved still names the provider
  // it was bound through and keeps following its account; so does one whose account already belongs
  // to the named provider. An explicit reselection of that same source after the account left it
  // is also a switch (2026-12-01, #14460). Otherwise a fresh native session picks within the named
  // provider, and a resume (its history lives in the old account's directory) stops instead of
  // using the wrong one.
  const taskKey = keys.find(key => key.startsWith('task:'));
  const explicitSource = taskKey
    ? readExplicitSubscriptionSourceSelection(taskKey.slice('task:'.length))
    : undefined;
  if (binding && !options.accountId && accountProviderId(provider, binding.accountId) !== ref.providerId
    && (ref.providerId !== (binding.via ?? provider) || explicitSource === ref.providerId)) {
    if (options.resuming !== false) throw new Error('The task subscription account changed');
    binding = undefined;
    // Keep the explicit selection until bind() succeeds. A full remaining account,
    // failed credential read, or failed start must still hand off on retry (#14486).
  } else if (taskKey && binding && accountProviderId(provider, binding.accountId) === ref.providerId
    && explicitSource === ref.providerId) {
    clearExplicitSubscriptionSourceSelection(taskKey.slice('task:'.length));
  }
  // A provider merged away with no accounts left keeps pinning its own account for old tasks.
  if (!createdImage && !binding && !options.accountId) {
    const own = pinnedOwnAccount(ref);
    if (own && (ref.providerId !== provider || options.resuming === true))
      options = { ...options, accountId: own };
  }
  // Accounts are chosen within one provider (placement.ts): the provider the task's account belongs
  // to now, or the provider this request names. A task follows its account; an account that belongs
  // to an independent connection again therefore never hands its task to another account.
  const pinnedTarget = options.accountId ?? binding?.accountId;
  const selectionProvider = pinnedTarget && !createdImage ? accountProviderId(provider, pinnedTarget) : ref.providerId;
  const pinnedKey = provider === 'openai' && pinnedTarget ? apiKeyPoolMember(pinnedTarget) : undefined;
  // An old group grant cannot follow a Key that has been restored to an
  // independent connection, even if that connection has its own valid grant.
  const boundFork = control && options.forkHistoryGuard && pinnedKey && pinnedKey.id === binding?.accountId;
  if (options.forkHistoryGuard && !boundFork)
    throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task API key account is unavailable');
  if (boundFork && options.remote && (selectionProvider !== ref.providerId || !subscriptionRouteAllowsModel(ref.providerId, model, options)))
    throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task API key account is unavailable');
  if (options.remote && pinnedKey && pinnedKey.providerId === pinnedKey.connectionId
    && ref.providerId !== pinnedKey.connectionId)
    throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task API key account is unavailable');
  if (pool.disconnected && selectionProvider === provider) throw new Error('Subscription provider was disconnected');
  const scoped = accountsFor(pool.accounts, selectionProvider);
  const needsModelMembership = provider === 'openai' && !control && !!model
    && options.resuming !== true && options.capability !== 'image.generate';
  // A task resumes only its own home. For fresh assignment each profile completes its own
  // auth + model discovery; one slow sibling must not put a barrier in front of healthy peers.
  const snapshots = new Map<string, AccountSnapshot>();
  const pendingReads = new Set<Promise<unknown>>();
  const trackRead = (read: Promise<unknown>) => {
    if (pendingReads.has(read)) return;
    pendingReads.add(read);
    void read.finally(() => pendingReads.delete(read)).catch(() => {});
  };
  // Diagnostics only: the slowest account (login) read and model read of this selection.
  const selectionStartedAt = performance.now();
  let accountReadMs = 0;
  let modelReadMs = 0;
  const prepareAccount = async (id: string, quota: CodexSelectionQuota) => {
    if (apiKeyPoolMember(id)) return;
    const readStartedAt = performance.now();
    // Read-only previews (anonymous group summaries, switch probes) keep waiting for quota: an
    // outer group ranks computers by the urgency they report.
    const verifyLinked = !options.dryRun && scoped.some(account => account.id === id && account.linkedLogin);
    const info = await snapshot(state, provider, id, verifyLinked, false, options.dryRun ? 'read' : quota);
    const modelsStartedAt = performance.now();
    accountReadMs = Math.max(accountReadMs, modelsStartedAt - readStartedAt);
    if (needsModelMembership) {
      await refreshSubscriptionPoolCodexModels(false, undefined, new Set([id]));
      modelReadMs = Math.max(modelReadMs, performance.now() - modelsStartedAt);
    }
    assertOwner(state);
    snapshots.set(id, info);
  };
  const boundConfig = binding && scoped.find(account => account.id === binding.accountId);
  const pausedBinding = options.resuming === false && !options.accountId && !!binding
    && (!boundConfig || boundConfig.paused);
  // The task's own account is chosen without comparing quota (a blocked binding falls back to it
  // only when no other account can take the task), so a known quota is never re-read for its start.
  if (pinnedTarget && !pausedBinding) await prepareAccount(pinnedTarget, 'known');
  const currentBoundConfig = binding && accountsFor(readPool(provider)?.accounts ?? [], selectionProvider)
    .find(account => account.id === binding.accountId);
  const rebind = options.resuming === false && !options.accountId && !!binding
    && (!currentBoundConfig || currentBoundConfig.paused
      || (!control && readSubscriptionAccountBlocked(provider, binding.accountId, model, agent)));
  if (!pinnedTarget || rebind) {
    const reads = scoped.filter(account => !snapshots.has(account.id) && (control || !account.paused)
      && ![...state.logins].some(([key, login]) => key.startsWith(provider + ':') && login.accountId === account.id));
    // Quota only orders a choice between at least two accounts that may still take this task;
    // accounts already tried this round are read for identity, never ranked.
    const ranked = reads.filter(account => !options.exclude?.has(account.id)).length > 1;
    for (const account of reads) {
      trackRead(prepareAccount(account.id, ranked && !options.exclude?.has(account.id) ? 'recent' : 'known'));
    }
    // Fairness uses all ready profiles after the same window, never whichever CLI replies first.
    // Leave native timeouts and coalesced flights intact. With no admissible candidate we keep
    // waiting for the original reads, so a cold single account does not fail at this deadline.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all([...pendingReads]),
        new Promise<void>(resolve => { timer = setTimeout(resolve, ACCOUNT_SWITCH_PROBE_BUDGET_MS); }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  /** The weighted step of the latest pick; recorded only when that pick is actually used. */
  let weightStep: RouteWeightStep | undefined;
  const selectAccount = () => {
    assertOwner(state);
    // Settings may change while the official CLI is answering.
    const latest = readPool(provider);
    if (!latest || (latest.disconnected && selectionProvider === provider)) throw new Error('Subscription accounts changed');
    const group = accountsFor(latest.accounts, selectionProvider);
    // Paused siblings cannot take over a cooled account; count only unpaused distinct accounts
    // so pausing every sibling never lets cooling lock out the sole active account.
    const distinctAccounts = accountProfileGroups(state, provider, group.filter((a) => !a.paused)).length;
    expirePendingStarts(state);
    const pendingKey = !control ? keys.map(key => keyOf(provider, key)).find(key => state.pendingStarts.has(key)) : undefined;
    const pending = pendingKey ? state.pendingStarts.get(pendingKey) : undefined;
    const boundAccount = binding && group.find(a => a.id === binding.accountId);
    const freshPausedBinding = options.resuming === false && !!binding
      && (!boundAccount || boundAccount.paused === true);
    // A fresh native session (handoff after a computer or account switch, a cleared task) carries no
    // history on the bound account. When that account cannot take this model now (remembered
    // failure, exhausted trusted quota or signed out), the pool policy picks another one, like a
    // paused binding; with nowhere else to go the task keeps its account and admission. Resumes and
    // explicit account routes (a legacy connection id pins its own account) never move here; an
    // `openai` task bound to an account merged from a legacy connection does (2026-11-13).
    const freshBlockReason = options.resuming === false && !control && !freshPausedBinding
      && !!boundAccount && !options.accountId
      ? readSubscriptionAccountBlockReason(provider, boundAccount.id, model, agent) : null;
    const freshBlockedBinding = freshBlockReason !== null;
    // Leaving an account that could still spend credits only pays off for an account with plan quota.
    const planQuotaOnly = options.planQuotaOnly === true || freshBlockReason === 'plan-exhausted';
    const buildMembers = (rebind: boolean, credits: boolean) => {
      const now = Date.now();
      return group.map((a) => {
      const api = provider === 'openai' ? apiKeyPoolMember(a.id) : undefined;
      if (api) {
        const usable = !planQuotaOnly && apiAllowed(api.connectionId, !!boundFork && a.id === pinnedTarget);
        return { ...a, key: a.id, isApiKey: true, usable, auth: { authenticated: usable } as AuthState,
          unavailable: !usable, loggingIn: false, cooling: undefined, planQuotaCooling: false,
          usage: providerGroupMemberUsageState({}, undefined, now, agent),
          running: state.running.get(keyOf(provider, a.id))?.size ?? 0, limit: effectiveConcurrencyLimit(a) };
      }
      const imported = provider === 'openai' ? readLegacyCodexProviderId(a.id) : undefined;
      const info = snapshots.has(a.id) ? state.cache.get(keyOf(provider, a.id)) : undefined;
      // Cached equality is only for duplicate-home capacity/cooling, never for admission.
      const known = info ?? state.cache.get(keyOf(provider, a.id));
      const usage = providerGroupMemberUsageState(
        info?.usage ?? {},
        provider === 'openai' ? model?.replace(/^chatgpt\//, '') : model,
        now,
        provider === 'openai' ? 'codex' : 'claude-code',
      );
      const loggingIn = [...state.logins].some(
        ([key, login]) => key.startsWith(provider + ':') && login.accountId === a.id,
      );
      const cooling = !control && info?.auth.authenticated && (!binding || rebind) && distinctAccounts >= 2
        ? accountCooling(state, provider, a.id, model) : undefined;
      const baseAdmissible = !loggingIn && info?.auth.authenticated === true
        && !(options.userSettingsLoaded === false && settingsTokenWithoutLogin(info.auth))
        && (!createdImage || (info.codexImageAuth === true && !info.unavailable))
        && (!needsModelMembership || codexAccountSupportsModel(state, a.id, model))
        && (control || !imported || legacyCodexAccountCanRun(imported, createdImage ? subscriptionImageModelId(imported) : model, {
          remote: options.remote === true, ownComputer: options.ownComputer === true,
          newRoute: (!binding || rebind) && !options.resuming,
        }) === true);
      const authCooled = cooling !== undefined
        && accountProfilePeers(state, provider, a.id).some(peer => (state.authCoolingUntil.get(keyOf(provider, peer)) ?? 0) > now);
      // An authenticated ChatGPT account with plan quota remaining that is only in brief
      // non-limit (overload) cooling must not trigger a fallback to spend credits on an
      // exhausted sibling account and pin tasks onto it.
      const planQuotaCooling = provider === 'openai' && !control && !a.paused && baseAdmissible
        && !usage.limited && cooling !== undefined && !cooling.modelLimited && !authCooled;
      const overloadHold = !control && planQuotaOnly && baseAdmissible && (!binding || rebind) && distinctAccounts >= 2
        && accountOverloadProbation(state, provider, a.id, model);
      return {
        ...a,
        cooling,
        planQuotaCooling,
        isApiKey: false,
        paused: control ? false : a.paused,
        key: a.id,
        accountKey: known?.auth.authenticated && !known.unavailable ? known.accountKey : undefined,
        loggingIn,
        auth: info?.auth,
        unavailable: info?.unavailable,
        usage,
        // A used-up ChatGPT plan window does not prove upstream rejects the request (it may spend
        // credits), so with `credits` such an account stays admissible; real failures still cool it.
        usable: baseAdmissible && (control || ((!usage.limited
          || (provider === 'openai' && credits)) && !cooling && !overloadHold)),
        running: state.running.get(keyOf(provider, a.id))?.size ?? 0,
        // Control leases reserve no slot. Pinned tasks never re-pick, so the limit only gates new assignments.
        limit: control ? Number.POSITIVE_INFINITY : effectiveConcurrencyLimit(a),
        urgency: usage.urgency,
        fiveHourTight: usage.fiveHourTight,
        fiveHourLeft: usage.fiveHourLeft,
        headroom: usage.headroom,
      };
    });
    };
    // Reopening an old task without a recorded binding must keep its original default home.
    if (binding && options.accountId && binding.accountId !== options.accountId)
      throw new Error('The task subscription account changed');
    const rebinding = freshPausedBinding || freshBlockedBinding;
    let pinned = (rebinding ? undefined : binding?.accountId) ?? options.accountId;
    const exclude = freshBlockedBinding
      ? new Set([...(options.exclude ?? []), boundAccount!.id])
      : options.exclude;
    // A pinned account keeps running on credits. A new pick prefers ChatGPT accounts with plan quota
    // left and falls back to credits-only accounts only when none can take the task (2026-11-24).
    const candidateOptions = { lastPicked: state.lastPicked.get(selectionProvider), exclude };
    const strategy = providerStrategy(selectionProvider, provider, latest);
    const weightCounters = state.weightCounters.get(selectionProvider);
    let members = buildMembers(rebinding, pinned !== undefined);
    const groupCandidates = (entries: typeof members) => ({ ...accountCandidates(state, provider, entries, candidateOptions),
      keepUnknownQuota: options.includeApiKeys === true && provider === 'openai' && apiKeyPoolMembers(selectionProvider).length > 0 });
    let grouped = groupCandidates(members);
    // Do not fall back to spending credits on an exhausted account when another account still
    // has plan quota left and is merely at its concurrency limit or in transient overload cooling.
    const planQuotaProtected = routeMembersFull(grouped.candidates.filter(m => !m.isApiKey), grouped)
      || members.some(m => m.planQuotaCooling);
    if (provider === 'openai' && !control && pinned === undefined
      && !planQuotaProtected
      && routeSchedulingCandidates(grouped.candidates, strategy, grouped).length === 0) {
      const creditMembers = buildMembers(rebinding, true);
      const creditGroup = groupCandidates(creditMembers);
      // Account preparation can finish before its quota flight when it used a recent snapshot.
      // Join those flights before falling back to credits or giving up on a quota-only handoff.
      // A completed refresh that opens a plan slot can win immediately on the next selection.
      for (const candidate of creditGroup.candidates) {
        if (!candidate.usable || candidate.paused || creditGroup.exclude.has(candidate.key)
          || candidate.running >= candidate.limit) continue;
        for (const id of accountProfilePeers(state, provider, candidate.id)) {
          if (!creditMembers.some(member => member.id === id && member.usable && !member.paused)) continue;
          const key = keyOf(provider, id);
          const flight = state.flights.get(key);
          if (flight && state.cache.get(key)?.quotaPending) trackRead(flight.promise);
        }
      }
      if (!planQuotaOnly && !options.excludeCreditsFallback && pendingReads.size === 0) {
        members = creditMembers;
        grouped = creditGroup;
      }
    }
    if (options.dryRun && options.reportScheduling) {
      // A weighted pool's next account depends on picks that are not committed yet.
      // Keep the physical-member fallback rather than overriding weights.
      if (strategy === 'weighted') return { scheduling: true as const };
      // A legacy alias with no own accounts is pinned for history, not new capacity.
      // The summary also cannot count the ungranted CLI default as an extra account.
      const eligible = grouped.candidates.map(m => ({ ...m,
        usable: m.usable && !m.unavailable && (m.id !== 'default' || defaultAccountBound(provider)),
      }));
      const open = routeSchedulingCandidates(eligible, strategy, grouped);
      const selected = pickRouteMember(eligible, strategy, { ...grouped, weightCounters }).key;
      const next = open.find(m => m.key === selected);
      if (!next && pendingReads.size) return null;
      options.reportScheduling({ version: 1, accounts: next && !pinned ? open.length : 0,
        running: next?.running ?? 0,
        totalRunning: grouped.candidates.reduce((sum, m) => sum + m.running, 0),
        full: !pinned && routeMembersFull(eligible, grouped),
        // 快满按这个账号自己正在跑的任务平摊后算好再报，组所在电脑不用知道剩余百分比(协议不变)。
        urgency: next?.urgency ?? null, fiveHourTight: next ? fiveHourTightFor(next) : false,
        headroom: next?.headroom ?? null,
      });
      return { scheduling: true as const };
    }
    const picked = pinned === undefined ? pickRouteMember(grouped.candidates, strategy, { ...grouped, weightCounters }) : null;
    weightStep = picked?.weightStep;
    let choice = pinned ?? picked?.key ?? null;
    if (!choice && pendingReads.size) return null;
    if (freshBlockedBinding && !choice) {
      // Every other account is blocked, full or already tried: stay on the bound account.
      members = buildMembers(false, true);
      pinned = boundAccount!.id;
      choice = pinned;
    }
    const selected = choice;
    const member = members.find((a) => a.id === selected);
    const capacity = selected && grouped.candidates.find(a => accountProfilePeers(state, provider, selected).includes(a.id));
    const reserved = pending && pending.accountId === selected && state.running.get(keyOf(provider, pending.accountId))?.has(pending.token) ? 1 : 0;
    if (pending && capacity && capacity.running - reserved >= capacity.limit)
      throw new Error(SUBSCRIPTION_ACCOUNTS_FULL_ERROR);
    if (!selected && !pinned && routeMembersFull(grouped.candidates, grouped))
      throw new Error(SUBSCRIPTION_ACCOUNTS_FULL_ERROR);
    if (!selected || !member || !member.usable || (!control && member.paused)) {
      if (provider === 'openai' && agent === 'codex' && !control && !options.remote && !options.dryRun && !options.capability) {
        const candidates = pinned ? members.filter(a => a.id === pinned)
          : members.filter(a => !a.paused && !grouped.exclude.has(a.id));
        const deadlines = candidates.map(a => {
          const cached = state.cache.get(keyOf(provider, a.id));
          return !a.paused && !a.loggingIn && a.unavailable && cached?.retryDelayMs
            ? cached.at + cached.retryDelayMs : undefined;
        });
        if (deadlines.length && deadlines.every((at): at is number => at !== undefined))
          throw new CodexAccountReadDeferred(Math.min(...deadlines));
      }
      if (!pinned) {
        // Only describe reasons proven for this request. Shared/remote callers retain
        // their opaque failure and must not learn about the owner's other accounts.
        if (provider === 'anthropic' && !control && !options.remote) {
          const active = grouped.candidates.filter(a => !a.paused && !grouped.exclude.has(a.id));
          const signedOut = active.filter(a => !a.loggingIn && !a.unavailable && a.auth?.authenticated === false && !a.auth.errorReason);
          const limited = active.filter(a => !a.loggingIn && !a.unavailable && a.auth?.authenticated
            && (a.usage.limited || a.cooling?.modelLimited));
          if (limited.length && limited.length + signedOut.length === active.length) {
            const retries = limited.map(a => a.usage.limited && !a.usage.resetAtMs ? Infinity
              : Math.max(a.cooling?.until ?? 0, a.usage.resetAtMs ?? 0));
            const retryAt = Math.min(...retries);
            throw new Error('[SUBSCRIPTION_POOL_MODEL_LIMITED] Subscription usage limit for this model'
              + (Number.isFinite(retryAt) ? `\nresetAtMs=${retryAt}` : '')
              + (signedOut.length ? '\notherAccountSignedOut=true' : ''));
          }
        }
        throw new Error('No subscription account is available');
      }
      // Keep account affinity and admission unchanged; report the actual reason.
      // Do not include identity or configDir: errors also reach shared viewers.
      if (!member || member.unavailable || !member.auth || member.auth.errorReason === 'codex_provider_managed_auth')
        throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
      if (member.loggingIn)
        throw new Error('[SUBSCRIPTION_ACCOUNT_SIGNING_IN] The task subscription account is signing in');
      if (!member.auth.authenticated
        || (options.userSettingsLoaded === false && settingsTokenWithoutLogin(member.auth)))
        throw new Error('[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The task subscription account requires login');
      if (!control && provider !== 'openai' && member.usage.limited) {
        const reset = member.usage.resetAtMs;
        throw new Error('[SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset'
          + (reset && Number.isFinite(reset) && reset > Date.now() ? `\nresetAtMs=${reset}` : ''));
      }
      throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account cannot be used for this request');
    }
    return { selected, pinned, pending, pendingKey };
  };
  let selection = selectAccount();
  while (!selection) {
    await Promise.race(pendingReads);
    selection = selectAccount();
  }
  const selectionMs = performance.now() - selectionStartedAt;
  // One line per slow runtime start, so a reported pause can be attributed to login or model reads.
  if (!control && !options.dryRun && selectionMs >= SLOW_ACCOUNT_SELECTION_LOG_MS) {
    log.info('subscription account selection was slow', {
      provider,
      pinned: !!pinnedTarget && !rebind,
      accounts: snapshots.size,
      elapsedMs: Math.round(selectionMs),
      accountReadMs: Math.round(accountReadMs),
      modelReadMs: Math.round(modelReadMs),
    });
  }
  if ('scheduling' in selection) return null;
  const { selected, pinned, pending, pendingKey } = selection;
  if (options.dryRun) return null;
  const api = provider === 'openai' ? apiKeyPoolMember(selected) : undefined;
  const credentialRevision = api ? getProviderRouteCredentialRevision(api.connectionId) : undefined;
  const token = randomUUID();
  const key = keyOf(provider, selected);
  const active = state.running.get(key) ?? new Set<string>();
  state.running.set(key, active);
  if (!control) {
    if (pending && pendingKey) {
      state.running.get(keyOf(provider, pending.accountId))?.delete(pending.token);
      state.pendingStarts.delete(pendingKey);
    }
    active.add(token);
    state.lastPicked.set(selectionProvider, selected);
    if (weightStep?.pickedKey === selected)
      state.weightCounters.set(selectionProvider, applyRouteWeightStep(state.weightCounters.get(selectionProvider), weightStep));
    changed(provider, undefined, 'load');
  }
  let released = false;
  let handedOff = false;
  let currentModel = model;
  const assertCurrent = (targetModel = currentModel, modelSwitch = false) => {
    assertOwner(state);
    const current = readPool(provider);
    if (api) {
      const member = apiKeyPoolMember(selected);
      if (boundFork) {
        options.forkHistoryGuard!();
        if (member?.providerId !== selectionProvider || !apiAllowed(api.connectionId, true)
          || (options.remote && !subscriptionRouteAllowsModel(ref.providerId, currentModel, options))
          || !keys.every(key => {
            const current = readAccountBinding(key, provider);
            return current?.accountId === selected && current.via === binding!.via;
          })) throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task API key account is unavailable');
      }
      // The owner can continue the exact native history on its bound Key
      // after removal. Never apply this exception to group grants or new picks.
      const detachedLocalBinding = !options.remote && member?.providerId === api.connectionId
        && keys.some(key => readAccountBinding(key, provider)?.accountId === selected);
      if ((member?.providerId !== selectionProvider && !detachedLocalBinding) || !targetModel
        || getProviderRouteCredentialRevision(api.connectionId) !== credentialRevision || !hasCustomProviderKey(api.connectionId, agent)
        || !apiRouteAdmits(api.connectionId, targetModel)
        || (modelSwitch && !isLocalOpenAiGroupAccountUsable(api.connectionId, api.connectionId, apiKeyEngineModel(targetModel, agent), agent))) {
        throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task API key account is unavailable');
      }
      return;
    }
    if (!current || disconnectedFor(current, provider, selected) || !current.accounts.some((a) => a.id === selected))
      throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Subscription account was disconnected');
    if (createdImage && (accountProviderId('openai', selected) !== providerId
      || !resolveSubscriptionPoolProvider(providerId)?.created))
      throw new Error('Subscription image account was moved or disconnected');
    if (selected === 'default' && !defaultAccountBound(provider))
      throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Subscription account was disconnected');
    const imported = provider === 'openai' ? readLegacyCodexProviderId(selected) : undefined;
    if (imported && (options.remote || modelSwitch || createdImage)
      && !legacyCodexAccountCanRun(imported, createdImage ? subscriptionImageModelId(imported) : targetModel, {
        remote: options.remote === true, ownComputer: options.ownComputer === true,
        newRoute: createdImage === true, modelSwitch,
      }))
      throw new Error(options.remote ? 'Subscription account remote access was revoked' : 'Subscription account does not allow this model');
  };
  const logicalModel = api && agent === 'pi' ? (wireModel: string) => {
    if (!currentModel || wireModel !== apiKeyEngineModel(currentModel, agent))
      throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task API key account does not offer this model');
    return currentModel;
  } : undefined;
  return {
    logicalModel,
    ...(scoped.find(account => account.id === selected)?.linkedLogin ? {
      verifyLinkedLogin: async () => {
        assertCurrent();
        const linked = readPool(provider)?.accounts.find(account => account.id === selected)?.linkedLogin;
        if (!linked) throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Subscription account was disconnected');
        const current = await readExistingLogin(provider, linked.directory);
        assertCurrent();
        if (!current || current.login.identity.toLowerCase() !== linked.identity.toLowerCase()
          || current.login.accountKey !== linked.accountKey) {
          state.cache.delete(key);
          changed(provider);
          throw new Error('[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The selected account changed');
        }
      },
    } : {}),
    assertDispatchable: (dispatchModel) => {
      const requestedModel = dispatchModel !== undefined && logicalModel ? logicalModel(dispatchModel) : dispatchModel;
      assertCurrent(requestedModel, requestedModel !== undefined && requestedModel !== currentModel);
      const account = api ? apiKeyPoolMember(selected) : readPool(provider)?.accounts.find(a => a.id === selected);
      if (account?.paused)
        throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is disabled; retry to switch accounts');
      if (api && isOpenAiGroupAccountUnavailable(api.connectionId, agent))
        throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task API key account is unavailable');
      if ([...state.logins].some(([key, login]) => key.startsWith(provider + ':') && login.accountId === selected))
        throw new Error('[SUBSCRIPTION_ACCOUNT_SIGNING_IN] The task subscription account is signing in');
      const pinnedIdentity = account && 'linkedLogin' in account ? account.linkedLogin?.identity : undefined;
      const expected = pinnedIdentity ?? (provider === 'anthropic' ? account?.reloginIdentity : undefined);
      if (expected) {
        const confirmed = state.cache.get(keyOf(provider, selected));
        if (!confirmed?.auth.authenticated
          || confirmed.auth.identity?.trim().toLowerCase() !== expected.toLowerCase())
          throw new Error('[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The task subscription account requires login');
      }
      // Claude Extra Usage / Usage Credits: never dispatch a new turn on a live handle whose
      // plan window is already exhausted (100% or active overage). Anthropic does not return 429
      // when Extra Usage is enabled, so pre-dispatch enforcement is required to avoid silent credit burn.
      if (!control && !api && provider === 'anthropic') {
        const cached = state.cache.get(keyOf(provider, selected));
        if (cached && !cached.unavailable) {
          const usage = providerGroupMemberUsageState(
            cached.usage ?? {},
            requestedModel ?? currentModel,
            Date.now(),
            'claude-code',
          );
          if (usage.limited) {
            const reset = usage.resetAtMs;
            throw new Error('[SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset'
              + (reset && Number.isFinite(reset) && reset > Date.now() ? `\nresetAtMs=${reset}` : ''));
          }
        }
      }
    },
    accountId: selected,
    pinned: pinned !== undefined,
    observeFailure(error, failedModel, phase) {
      try { assertCurrent(); } catch { return false; } // Ignore late failures after owner/account removal.
      const signals = providerGroupFailureSignals(error);
      const decision = decideProviderGroupFailure(signals, phase);
      if (decision.action !== 'switch') return false;
      if (api) return decision.cause === 'auth' || decision.cause === 'usage-limit' || decision.cause === 'overload';
      // Same causes and durations as a group member (provider-groups.md §5 冷却): the task model
      // until its quota resets; login or overload failures cool the whole account briefly.
      if (!decision.cool) return true;
      const now = Date.now();
      const usageLimit = decision.cause === 'usage-limit';
      const resetAt = usageLimit ? readTurnUsageResetAt(signals, now) : null;
      const scope = usageLimit
        ? coolingScope(provider === 'openai' ? failedModel?.replace(/^chatgpt\//, '') : failedModel)
        : '';
      const scopes = currentCooling(state.quotaCooling.get(key), now);
      const until = !usageLimit
        ? now + PROVIDER_GROUP_FAILURE_COOLDOWN_MS
        : resetAt !== null && resetAt > now ? resetAt : now + PROVIDER_GROUP_DEFAULT_COOLDOWN_MS;
      // Refresh the scope's insertion order and bound remembered model failures.
      const previous = scopes[scope] ?? 0;
      delete scopes[scope];
      scopes[scope] = Math.max(previous, until);
      state.quotaCooling.set(key, Object.fromEntries(Object.entries(scopes).slice(-PROVIDER_GROUP_COOLING_SCOPE_CAP)));
      if (decision.cause === 'auth') {
        state.authCoolingUntil.set(key, Math.max(state.authCoolingUntil.get(key) ?? 0, until));
      }
      persistCooling(state);
      if (decision.cause === 'overload') {
        recordOverloadProbation(state, provider, selected, failedModel, now);
      }
      return true;
    },
    observeSuccess(succeededModel) {
      try { assertCurrent(); } catch { return; }
      if (api) return;
      clearOverloadProbation(state, provider, selected, succeededModel);
    },
    ...(api ? { apiConnectionId: api.connectionId } : { account: {
      id: `${accountOwnerPrefix()}:${provider}:${selected}`,
      ...(provider === 'anthropic' ? { contextProviderId: ref.providerId } : {}),
      configDir: directoryFor(provider, selected),
      defaultProfile: selected === 'default',
      assertCurrent,
      readState: async () => {
        assertCurrent();
        // The native host checks the login after acquiring this lease. Quota is only
        // needed by account ranking and quota views, not by Codex authentication.
        const result = await snapshot(state, provider, selected, false, false, 'known');
        assertCurrent();
        // Preserve read failure evidence for request-time auth checks. A failed
        // CLI read is not proof of logout and must not cool this account as auth.
        if (result.unavailable)
          throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
        return result.auth;
      },
      invalidateAuth: (reason, token) => {
        assertCurrent();
        state.invalidated.set(key, { token, reason });
        const cached = state.cache.get(key);
        if (cached)
          state.cache.set(key, {
            ...cached,
            auth: { ...cached.auth, authenticated: false, errorReason: reason },
            at: Date.now(),
            quotaPending: undefined,
          });
        changed(provider);
      },
      ...(provider === 'openai'
        ? {
            readCodexTokens: async (refresh?: boolean) => {
              assertCurrent();
              const tokens = await readNativeCodexTokens(directoryFor(provider, selected), refresh);
              assertCurrent();
              const linked = readPool(provider)?.accounts.find(account => account.id === selected)?.linkedLogin;
              if (linked && codexAccountDisplayKey(linked.identity, tokens.chatgptAccountId) !== linked.accountKey)
                throw new Error('Subscription account changed');
              return {
                ...tokens,
                canDispatch: () => {
                  try {
                    assertCurrent();
                    return (
                      (!state.invalidated.has(key) ||
                        state.invalidated.get(key)?.token !== tokens.accessToken) &&
                      (tokens.canDispatch?.() ?? true)
                    );
                  } catch {
                    return false;
                  }
                },
              };
            },
          }
        : {}),
    } }),
    changeModel: async (nextModel, apply) => {
      if (provider === 'openai' && !api && !control && !readLegacyCodexProviderId(selected)) {
        await snapshot(state, provider, selected);
        await refreshSubscriptionPoolCodexModels(false, undefined, new Set([selected]));
        if (!codexAccountSupportsModel(state, selected, nextModel))
          throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account does not offer this model');
      }
      assertCurrent(nextModel, true);
      const previous = currentModel;
      currentModel = nextModel;
      try {
        await apply();
      } catch (error) {
        currentModel = previous;
        throw error;
      }
      // A successful switch must keep the new model even if its grant was
      // revoked during the operation; all later sends must fail against it.
      assertCurrent();
    },
    bind: async (ids) => {
      assertCurrent();
      await writeAccountBindings(ids, provider, selected, ref.providerId, boundFork ? () => assertCurrent() : undefined);
      assertCurrent();
      for (const id of ids) {
        if (!id.startsWith('task:')) continue;
        const sessionId = id.slice('task:'.length);
        if (readExplicitSubscriptionSourceSelection(sessionId) === ref.providerId) {
          clearExplicitSubscriptionSourceSelection(sessionId);
        }
      }
    },
    reserveForTask: (taskId) => {
      assertCurrent();
      if (released || control || readAccountBinding(`task:${taskId}`, provider)?.accountId !== selected)
        throw new Error('Cannot transfer the subscription account reservation');
      const taskKey = keyOf(provider, `task:${taskId}`);
      const previous = state.pendingStarts.get(taskKey);
      if (previous) state.running.get(keyOf(provider, previous.accountId))?.delete(previous.token);
      active.add(token);
      state.pendingStarts.set(taskKey, { accountId: selected, token, until: Date.now() + PROVIDER_GROUP_LOCAL_PROVISIONAL_MS });
      handedOff = true;
    },
    running: (value) => {
      const wasActive = active.has(token);
      if (!released) {
        if (value) active.add(token);
        else active.delete(token);
      }
      if (wasActive !== active.has(token)) {
        changed(provider, undefined, 'load');
      }
    },
    release: () => {
      released = true;
      if (!handedOff && active.delete(token)) changed(provider, undefined, 'load');
    },
  };
}

export function offerSystemLogin(provider: SubscriptionProvider, manual: boolean) {
  const pool = readPool(provider);
  if (legacyCodexDefault(provider) || accountProviderId(provider, 'default') !== provider) return false;
  if (manual) return true;
  if (pool?.disconnected || isNativeProviderAuthRevoked(provider)) return false;
  return (!pool || pool.accounts.some(a => a.id === 'default')) && !defaultAccountBound(provider);
}

export function alreadyUsesLogin(provider: SubscriptionProvider, login: import('../../shared/subscriptionAccounts.js').LinkedLogin) {
  const state = currentRuntime();
  return (readPool(provider) ?? defaultPool()).accounts.some(account => {
    if (account.id === 'default' && !defaultAccountBound(provider)) return false;
    const cached = state.cache.get(keyOf(provider, account.id));
    return provider === 'openai'
      ? !!login.accountKey && (account.linkedLogin?.accountKey ?? cached?.accountKey) === login.accountKey
      : (account.linkedLogin?.identity ?? account.lastConfirmedIdentity ?? cached?.auth.identity)?.toLowerCase() === login.identity.toLowerCase();
  });
}

/** Attach only the login verified by the execution host. Reuse native default authorization
 * separately; a custom directory never grants access to the system login. */
export async function attachExternalLogin(provider: SubscriptionProvider,
  login: import('../../shared/subscriptionAccounts.js').LinkedLogin, assertCurrent: () => void) {
  const state = currentRuntime();
  const accountId = `cindy-${accountOwnerPrefix()}-${randomUUID()}`;
  await updatePool(provider, pool => {
    assertCurrent();
    const existing = pool.accounts.find(account => account.linkedLogin?.directory === login.directory)?.linkedLogin;
    if (existing) {
      if (existing.identity.toLowerCase() !== login.identity.toLowerCase() || existing.accountKey !== login.accountKey)
        throw new Error('account_mismatch');
      return pool;
    }
    if (pool.accounts.length >= MAX_SUBSCRIPTION_ACCOUNTS) throw new Error('Too many subscription accounts');
    return { ...pool, disconnected: false, accounts: [...pool.accounts,
      { ...DEFAULT_SUBSCRIPTION_ACCOUNT, id: accountId, linkedLogin: login }] };
  });
  assertOwner(state);
  changed(provider);
}

export async function runSubscriptionAccountCommand(
  command: SubscriptionAccountCommand,
  assertCanMerge?: () => void,
  reviewedDefault?: import('../../shared/subscriptionAccounts.js').LinkedLogin,
): Promise<SubscriptionPoolView> {
  const state = currentRuntime();
  assertOwner(state);
  const ref = resolveSubscriptionPoolProvider(command.providerId);
  if (!ref) throw new Error('Unknown subscription provider');
  // `provider` is the pool kind (CLI, directories, bindings); `owned` is the provider whose own
  // accounts this command manages (placement.ts, 2026-11-13).
  const provider = ref.kind;
  const owned = ref.providerId;
  if (command.action === 'read') return readSubscriptionPool(owned, false, command.taskId);
  if (command.action === 'preview') return readSubscriptionPool(provider, true);
  if (command.action === 'reorder') {
    const members = () => [
      ...providerAccounts(provider, readPool(provider)?.accounts ?? [], owned),
      ...(provider === 'openai' ? apiKeyPoolMembers(owned) : []),
    ];
    const display = await readSubscriptionPool(owned);
    const listed = new Set(display.accounts.map(account => account.id));
    const current = members();
    if (command.accountIds.length !== listed.size || command.accountIds.some(id => !listed.has(id)))
      throw new Error('Subscription accounts changed');
    const order = command.accountIds.flatMap(id => accountProfilePeers(state, provider, id));
    await saveApiKeyPoolMembers(owned, [], () => {
      assertOwner(state);
      if (!isDeepStrictEqual(members(), current)) throw new Error('Subscription accounts changed');
    }, order);
    changed(provider);
    return readSubscriptionPool(owned);
  }
  if (command.action === 'cancel') {
    state.logins.get(`${provider}:${command.loginKey}`)?.abort.abort();
    return readSubscriptionPool(owned);
  }
  // A provider manages only its own accounts. An account that belongs to another provider is
  // paused, signed in, moved or removed through that provider.
  const target = command.action === 'configure' || command.action === 'remove' || command.action === 'login'
    || command.action === 'place' || command.action === 'token-login' || command.action === 'token-remove'
    ? command.accountId : undefined;
  if (target && accountProviderId(provider, target) !== owned) throw new Error('Account not found');
  const api = provider === 'openai' && target ? apiKeyPoolMember(target) : undefined;
  if (api) {
    if (command.action === 'configure' && !command.strategy) {
      await saveApiKeyPoolMembers(owned, [{ connectionId: api.connectionId,
        ...(command.limit === undefined ? {} : concurrencyLimitPatch(command.limit)),
        ...(command.weight === undefined ? {} : { weight: command.weight }),
        ...(command.paused === undefined ? {} : { paused: command.paused }) }], () => assertOwner(state));
    } else if (command.action === 'remove') {
      await restoreStandaloneApiKeyMember(api, () => assertOwner(state));
      assertOwner(state);
      await syncCreatedSubscriptionProviderDefaultName(state, provider, owned);
      assertOwner(state);
    } else throw new Error('Unsupported API key account action');
    changed(provider);
    return readSubscriptionPool(owned);
  }
  if (command.action === 'token-login' || command.action === 'token-remove') {
    await changeLongLivedToken(state, provider, command);
    assertOwner(state);
    const view = await readSubscriptionPool(owned);
    changed(provider);
    return view;
  }
  const managed = target && command.action !== 'login'
    ? await managedAccountProfiles(state, provider, owned, target) : new Set<string>();
  if (command.action === 'place' || command.action === 'merge' || command.action === 'remove-provider') {
    await changeAccountPlacement(state, ref, command, managed, assertCanMerge);
    assertOwner(state);
    changed(provider);
    // A deleted provider no longer resolves; answer with the built-in one of its kind.
    return readSubscriptionPool(command.action === 'merge' ? command.target
      : command.action === 'place' && command.target ? command.target
        : command.action === 'remove-provider' ? provider : owned);
  }
  let resultProviderId = owned;
  if (command.action === 'configure') {
    if (command.strategy && owned !== provider) await writeProviderStrategy(owned, command.strategy);
    if (command.label !== undefined && managed.size > 0)
      await writeSubscriptionAccountName(provider, [...managed], command.label);
    await updatePool(provider, (pool) => ({
      ...pool,
      ...(command.strategy && owned === provider ? { strategy: command.strategy } : {}),
      accounts: pool.accounts.map((a) =>
        !managed.has(a.id)
          ? a
          : {
              ...a,
              ...(command.paused !== undefined ? { paused: command.paused } : {}),
              ...(command.limit !== undefined ? concurrencyLimitPatch(command.limit) : {}),
              ...(command.weight !== undefined ? { weight: command.weight } : {}),
            },
      ),
    }));
    assertOwner(state);
    // A legacy connection that now hosts other accounts has a provider-wide switch of its own.
    // Pausing its original account must not disable those other accounts as well.
    if (provider === 'openai' && command.paused !== undefined) {
      const imported = new Set([...managed].flatMap(id => {
        const connection = readLegacyCodexProviderId(id);
        return connection ? [connection] : [];
      }));
      if (imported.size) {
        const { setLegacyCodexAccountPaused } = await import('./legacyAccountAccess.js');
        assertOwner(state);
        for (const connection of imported) {
          const members = providerAccounts(provider, readPool(provider)?.accounts ?? [], connection);
          if (!members.some(account => !managed.has(account.id))) setLegacyCodexAccountPaused(connection, command.paused);
        }
      }
    }
  } else if (command.action === 'remove') {
    if ([...managed].some(id => state.running.get(keyOf(provider, id))?.size))
      throw new Error('Account is in use');
    if ([...state.logins.values()].some((login) => managed.has(login.accountId)))
      throw new Error('login_in_progress');
    await updatePool(provider, (pool) => ({
      ...pool,
      accounts: pool.accounts.filter((a) => !managed.has(a.id)),
    }));
    assertOwner(state);
    for (const removedId of managed) clearSlotCapacity(provider, removedId);
    // The removal is already committed; a broken placement file must not skip the cleanup below.
    await writeSubscriptionAccountName(provider, [...managed], null).catch((error: unknown) => {
      log.warn('failed to clear removed subscription account names', {
        provider,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    for (const id of managed) {
      assertOwner(state);
      state.cache.delete(keyOf(provider, id));
      await discardRemovedAccountModels(state, provider, id);
      assertOwner(state);
      await writeStoredAccountUsage(provider, id, null);
      assertOwner(state);
      state.quotaCooling.delete(keyOf(provider, id));
      state.authCoolingUntil.delete(keyOf(provider, id));
      state.overloadProbation.delete(keyOf(provider, id));
      await clearSubscriptionAccountCooling(provider, id);
    }
    await syncCreatedSubscriptionProviderDefaultName(state, provider, owned);
    assertOwner(state);
  } else {
    const initial = readPool(provider);
    const adding = command.action === 'add' || command.action === 'connect' || command.action === 'create';
    // The CLI default login always belongs to the built-in provider: only an Add to the built-in
    // provider may attach it; a separate provider and other providers always use a new directory.
    const builtinAdd = command.action === 'add' && owned === provider;
    const useDefault =
      command.action === 'connect'
        ? command.target === 'default'
        : builtinAdd && !initial && !defaultAccountBound(provider)
          && !readBoundSubscriptionAccountIds(provider).has('default');
    let accountId = adding
      ? useDefault
        ? 'default'
        : `cindy-${accountOwnerPrefix()}-${randomUUID()}`
      : command.accountId;
    // Native browser logins may share a callback port. Reserve before the first await.
    if ([...state.logins.keys()].some((key) => key.startsWith(provider + ':')))
      throw new Error('login_in_progress');
    if (state.running.get(keyOf(provider, accountId))?.size) throw new Error('Account is in use');
    const abort = new AbortController();
    const key = `${provider}:${command.loginKey}`;
    state.logins.set(key, { abort, accountId });
    let createdProviderId: string | undefined;
    let attachDetectedDefault = false;
    let previousInvalidation: { token: string; reason: string } | undefined;
    if (provider === 'openai') publishCodexCatalogChange(state);
    try {
      if (builtinAdd && useDefault) {
        // Explicit Add may inspect an unbound default, while ordinary snapshots
        // intentionally hide its native auth until the user connects it.
        // Inspect before starting the CLI, which may create its own state files.
        const empty = await readdir(directoryFor(provider, 'default')).then(entries => entries.length === 0)
          .catch(error => (error as NodeJS.ErrnoException).code === 'ENOENT');
        assertOwner(state);
        if (abort.signal.aborted) throw new Error('login_cancelled');
        const firstAuth = await (legacyCodexDefault(provider)
          ? readLegacyCodexAccount()
          : readNativeAccount(provider, directoryFor(provider, 'default'))).catch(() => null);
        assertOwner(state);
        if (abort.signal.aborted) throw new Error('login_cancelled');
        if (!firstAuth?.authenticated) {
          // Legacy first-use Add may initialize a genuinely empty CLI home. Saved accounts,
          // authorization and task history never lend their home to a different account;
          // unreadable auth or directory state is not evidence that the home is empty.
          if (!empty || !firstAuth || firstAuth.errorReason || firstAuth.identity)
            accountId = `cindy-${accountOwnerPrefix()}-${randomUUID()}`;
        } else attachDetectedDefault = true;
        state.logins.set(key, { abort, accountId });
        if (state.running.get(keyOf(provider, accountId))?.size)
          throw new Error('Account is in use');
      }
      // Record where a new account belongs before it joins the pool, so it never shows up in (or is
      // assigned by) the built-in provider in between (subscription-account-pools.md 合并与拿出).
      if (command.action === 'create') {
        createdProviderId = await createSubscriptionProvider(
          provider, accountId, providerBrandName(provider), () => randomUUID().replaceAll('-', '').slice(0, 8),
        );
        assertOwner(state);
      } else if (adding) {
        if (accountId === 'default' && initial?.accounts.some(account => account.id === 'default')
          && accountProviderId(provider, accountId) !== owned) throw new Error('Account already belongs to another provider');
        // Adding inside a provider is an explicit merge, including into the built-in provider.
        // Without this record an upgrade would mistake it for an old automatically pooled account.
        await placeSubscriptionAccount(provider, accountId, owned);
        assertOwner(state);
      }
      let isCindyCreatedDir = false;
      if (adding) {
        await updatePool(provider, (pool) => {
          const existing = pool.accounts.find((a) => a.id === accountId);
          if (pool.accounts.length >= MAX_SUBSCRIPTION_ACCOUNTS && !existing)
            throw new Error('Too many subscription accounts');
          isCindyCreatedDir = accountId !== 'default' && !existing?.linkedLogin;
          return {
            ...pool,
            accounts: existing
              ? pool.accounts
              : [...pool.accounts, { ...DEFAULT_SUBSCRIPTION_ACCOUNT, id: accountId }],
          };
        });
      } else {
        await updatePool(provider, (pool) => {
          const existing = pool.accounts.find((a) => a.id === accountId);
          if (!existing) throw new Error('Account not found');
          isCindyCreatedDir = accountId !== 'default' && !existing.linkedLogin;
          return pool;
        });
      }
      assertOwner(state);
      if (abort.signal.aborted) throw new Error('login_cancelled');
      const directory = directoryFor(provider, accountId);
      const currentAccount = readPool(provider)?.accounts.find((account) => account.id === accountId);
      if (provider === 'openai') state.codexModels.delete(accountId);
      else state.claudeModels.delete(accountId);
      // Only harden directories Cindy itself owns; never rewrite permissions, backup flags, or
      // ACLs on the user's default CLI home or an externally linked CLI directory.
      if (isCindyCreatedDir && currentAccount && !currentAccount.linkedLogin) {
        await hardenLocalCredentialDirectory(directory, { writeMarkers: false });
      } else {
        await mkdir(directory, { recursive: true, mode: 0o700 });
      }
      assertOwner(state);
      if (abort.signal.aborted) throw new Error('login_cancelled');
      // Only an explicit default-account choice (or legacy Add) may attach the
      // detected login. "New" always uses a fresh, host-generated directory.
      const legacy = accountId === 'default' && legacyCodexDefault(provider);
      const renewClaude = provider === 'anthropic' && command.action === 'login';
      const currentAuth =
        (adding && accountId === 'default') || (provider === 'openai' && !legacy) || renewClaude
          ? await (legacy
              ? readLegacyCodexAccount()
              : readNativeAccount(provider, directory)
          ).catch((error: unknown) => {
            // Signing in a known account again, or a fresh directory, does not depend on this
            // pre-read: the browser login decides the account and is verified afterwards. A
            // network failure must not block the very sign-in meant to fix the account
            // (2026-11-18). Attaching the default login and Claude renewal still need the answer.
            if (isAccountServiceUnreachable(error) && !(adding && accountId === 'default') && !renewClaude)
              return undefined;
            throw error;
          })
          : undefined;
      assertOwner(state);
      if (abort.signal.aborted) throw new Error('login_cancelled');
      if (currentAuth?.errorReason === 'codex_provider_managed_auth')
        throw new Error('codex_provider_managed_auth');
      // Legacy Add may attach a detected login, but a later failed read must not turn that
      // read-only compatibility path into a browser login over an existing native history.
      if (reviewedDefault) {
        if (legacy || !currentAuth?.authenticated || currentAuth.identity?.trim().toLowerCase() !== reviewedDefault.identity.toLowerCase())
          throw new Error('account_mismatch');
        if (reviewedDefault.accountKey) {
          const tokens = await readNativeCodexTokens(directory);
          assertOwner(state);
          if (!tokens.canDispatch() || codexAccountDisplayKey(reviewedDefault.identity, tokens.chatgptAccountId) !== reviewedDefault.accountKey)
            throw new Error('account_mismatch');
        }
      }
      if (attachDetectedDefault && !currentAuth?.authenticated) throw new Error('login_failed');
      // Derive identity on the execution computer; the caller only supplies the account ID.
      const savedAccount = readPool(provider)?.accounts.find((account) => account.id === accountId);
      const expectedEmail = renewClaude
        ? savedAccount?.reloginIdentity
          ?? savedAccount?.lastConfirmedIdentity
          ?? state.cache.get(keyOf(provider, accountId))?.auth.identity
          ?? currentAuth?.identity
        : undefined;
      if (renewClaude && !expectedEmail?.trim()) throw new Error('account_identity_unknown');
      if (expectedEmail) {
        await updatePool(provider, (pool) => ({
          ...pool,
          accounts: pool.accounts.map((account) => account.id === accountId
            ? { ...account, reloginIdentity: expectedEmail } : account),
        }));
        assertOwner(state);
        if (abort.signal.aborted) throw new Error('login_cancelled');
      }
      const attachDefault = adding && accountId === 'default' && currentAuth?.authenticated;
      if (!attachDefault) {
        const imported = provider === 'openai' ? readLegacyCodexProviderId(accountId) : undefined;
        if (imported) await loginLegacyCodexProviderAccount(imported, abort.signal);
        else if (accountId === 'default' && legacyCodexDefault(provider))
          await loginLegacyCodexAccount(abort.signal);
        else if (renewClaude)
          await loginNativeAccount(provider, directory, abort.signal, { renew: true, expectedEmail });
        else await loginNativeAccount(provider, directory, abort.signal);
      }
      assertOwner(state);
      if (abort.signal.aborted) throw new Error('login_cancelled');
      if (accountId === 'default' && !legacyCodexDefault(provider))
        bindNativeProviderAuth(provider, { sharedSystem: true });
      // Do not let a pre-login read land after the post-login identity check.
      await state.flights.get(keyOf(provider, accountId))?.promise.catch(() => {});
      assertOwner(state);
      state.cache.delete(keyOf(provider, accountId));
      // Codex's previous rejected credential must not invalidate the newly logged-in account.
      previousInvalidation = state.invalidated.get(keyOf(provider, accountId));
      state.invalidated.delete(keyOf(provider, accountId));
      const verified = await snapshot(state, provider, accountId, true);
      assertOwner(state);
      if (abort.signal.aborted) throw new Error('login_cancelled');
      if (verified.unavailable)
        // Still not a completed sign-in; only the reported cause differs when the CLI was offline.
        throw verified.unreachable
          ? new AccountServiceUnreachableError('Sign-in could not be confirmed')
          : new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
      if (verified.auth.errorReason === 'account_mismatch') throw new Error('account_mismatch');
      if (!verified.auth.authenticated) throw new Error('login_failed');
      previousInvalidation = undefined;
      if (expectedEmail) {
        await updatePool(provider, (pool) => ({
          ...pool,
          accounts: pool.accounts.map((account) => {
            if (account.id !== accountId) return account;
            const { reloginIdentity: _expected, ...confirmed } = account;
            return confirmed;
          }),
        }));
        assertOwner(state);
      }
      // Signing in reconnects only the built-in provider's own switch.
      if (accountProviderId(provider, accountId) === provider)
        await updatePool(provider, (pool) => ({ ...pool, disconnected: false }));
      assertOwner(state);
      await clearSubscriptionAccountCooling(provider, accountId);
      assertOwner(state);
      state.quotaCooling.delete(keyOf(provider, accountId));
      state.authCoolingUntil.delete(keyOf(provider, accountId));
      state.overloadProbation.delete(keyOf(provider, accountId));
      // A separate provider is named after its account once the official CLI confirms who it is;
      // when it holds multiple accounts its auto-generated default name stays on the clean brand.
      if (createdProviderId && verified.auth.identity?.trim()) {
        await renameCreatedSubscriptionProvider(createdProviderId,
          `${providerBrandName(provider)} · ${verified.auth.identity.trim()}`);
        assertOwner(state);
      } else if (!createdProviderId) {
        await syncCreatedSubscriptionProviderDefaultName(state, provider, owned);
        assertOwner(state);
      }
    } catch (error) {
      // The CLI owns its credentials even on failure/cancel. Re-read only this slot;
      // its persisted identity guard prevents a wrong account becoming usable later.
      await state.flights.get(keyOf(provider, accountId))?.promise.catch(() => {});
      state.cache.delete(keyOf(provider, accountId));
      // Unconfirmed login must not rehabilitate a previously rejected credential. Keep newer
      // invalidations, and never copy this evidence into another owner's runtime.
      if (previousInvalidation && state.owner === activeOwnerScopeKey()
        && !state.invalidated.has(keyOf(provider, accountId)))
        state.invalidated.set(keyOf(provider, accountId), previousInvalidation);
      // A separate provider whose first sign-in did not finish is not created: its account leaves
      // the pool (the CLI directory and any login stay), so no empty provider remains.
      if (adding && accountId !== 'default' && !initial?.accounts.some(account => account.id === accountId)
        && state.owner === activeOwnerScopeKey()) {
        await updatePool(provider, (pool) => ({
          ...pool, accounts: pool.accounts.filter((account) => account.id !== accountId),
        })).catch(() => {});
        await discardUnusedSubscriptionAccountPlacement(provider, accountId).catch(() => {});
        if (createdProviderId) await deleteCreatedSubscriptionProvider(createdProviderId).catch(() => {});
      }
      if (state.owner === activeOwnerScopeKey()) changed(provider);
      throw error;
    } finally {
      state.logins.delete(key);
    }
    if (createdProviderId) resultProviderId = createdProviderId;
  }
  assertOwner(state);
  const view = await readSubscriptionPool(resultProviderId);
  changed(provider);
  return view;
}

/**
 * Move a signed-in Claude account onto a long-lived token, or take the token away again.
 *
 * Only an account whose ordinary login is signed in can get one: the token cannot say whose it is,
 * so the identity the row shows comes from that login. The browser authorization is the official
 * CLI's; the user has to choose the same account there, which the first task then checks.
 */
async function changeLongLivedToken(
  state: OwnerRuntime,
  provider: SubscriptionProvider,
  command: Extract<SubscriptionAccountCommand, { action: 'token-login' | 'token-remove' }>,
): Promise<void> {
  if (provider !== 'anthropic') throw new Error('token_unsupported');
  const accountId = command.accountId;
  const key = keyOf(provider, accountId);
  if (!readPool(provider)?.accounts.some((account) => account.id === accountId)) throw new Error('Account not found');
  const directory = directoryFor(provider, accountId);
  const bumpTokenEpoch = () => {
    state.tokenMutationEpoch.set(accountId, (state.tokenMutationEpoch.get(accountId) ?? 0) + 1);
    state.tokenChecks.delete(accountId);
  };
  const reread = async () => {
    await state.flights.get(key)?.promise.catch(() => {});
    assertOwner(state);
    state.cache.delete(key);
    state.claudeModels.delete(accountId);
  };
  if (command.action === 'token-remove') {
    bumpTokenEpoch();
    await removeNativeLongLivedToken(directory);
    assertOwner(state);
    bumpTokenEpoch();
    await reread();
    await snapshot(state, provider, accountId, true);
    return;
  }
  // On Windows the token lives in user settings. The CLI's default directory is shared with the
  // terminal, where the token would silently replace the user's own login.
  if (process.platform === 'win32' && accountId === 'default') throw new Error('token_unsupported');
  // Browser authorizations share the CLI's callback handling; one at a time, like sign-ins.
  if ([...state.logins.keys()].some((login) => login.startsWith(provider + ':'))) throw new Error('login_in_progress');
  const abort = new AbortController();
  const loginKey = `${provider}:${command.loginKey}`;
  state.logins.set(loginKey, { abort, accountId });
  try {
    const before = await snapshot(state, provider, accountId, true);
    assertOwner(state);
    if (abort.signal.aborted) throw new Error('login_cancelled');
    if (before.unavailable)
      throw before.unreachable
        ? new AccountServiceUnreachableError('The account could not be read')
        : new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
    // A token recorded as another account's takes the row out of use, and a new authorization is
    // what repairs it: that state counts as signed in here.
    const signedIn = before.auth.authenticated || before.auth.errorReason === 'token_account_mismatch';
    // A row that already runs on a token needs its ordinary login back first, to be identified by.
    if (!signedIn || !before.auth.identity?.trim()
      || (before.auth.longLivedToken && before.auth.longLivedToken.storedLogin !== true))
      throw new Error('not_signed_in');
    await createNativeLongLivedToken(directory, abort.signal);
    assertOwner(state);
    bumpTokenEpoch();
    await updatePool(provider, (pool) => {
      assertOwner(state);
      return { ...pool, accounts: pool.accounts.map((account) => account.id === accountId
        // A new token starts unchecked: the previous verdict belonged to the token it replaces.
        ? { ...account, longLivedToken: { mintedAt: Date.now(), plan: before.auth.plan,
          planTier: before.auth.planTier, planDisplayName: before.auth.planDisplayName } }
        : account) };
    });
    assertOwner(state);
    await reread();
    const after = await snapshot(state, provider, accountId, true, true);
    assertOwner(state);
    if (!after.auth.authenticated || !after.auth.longLivedToken) throw new Error('login_failed');
  } catch (error) {
    if (state.owner === activeOwnerScopeKey()) {
      await reread().catch(() => {});
      changed(provider);
    }
    throw error;
  } finally {
    state.logins.delete(loginKey);
  }
}

/** Display name of a provider's brand; a created provider is renamed after its account. */
function providerBrandName(kind: SubscriptionProvider): string {
  return subscriptionBrandName(kind);
}

/**
 * Keep a created subscription provider's auto-generated default name aligned with its
 * current membership: clean brand ("OpenAI" / "Claude") once it holds 2+ accounts so a
 * multi-account pool never carries a stale single-account email, and "Brand · identity"
 * when back down to a single identified account. Explicit user renames live in
 * providerPresentation and always override this default name.
 */
async function syncCreatedSubscriptionProviderDefaultName(
  state: OwnerRuntime,
  kind: SubscriptionProvider,
  providerId: string,
): Promise<void> {
  const ref = resolveSubscriptionPoolProvider(providerId);
  if (!ref?.created) return;
  const pool = readPool(kind);
  const native = pool ? providerAccounts(kind, pool.accounts, providerId) : [];
  const apiMembers = kind === 'openai' ? apiKeyPoolMembers(providerId) : [];
  const total = native.length + apiMembers.length;
  if (total === 0) return;
  const identities = native
    .map((account) => state.cache.get(keyOf(kind, account.id))?.auth.identity?.trim() || account.lastConfirmedIdentity?.trim())
    .filter((value): value is string => Boolean(value));
  const brand = providerBrandName(kind);
  const desired = total >= 2
    ? brand
    : native.length === 1 && identities[0]
      ? `${brand} · ${identities[0]}`
      : brand;
  await renameCreatedSubscriptionProvider(providerId, desired, { onlyIfGenerated: true, identities });
}

/**
 * Move accounts between providers of one kind (subscription-account-pools.md 合并与拿出由用户决定).
 * Only the record of where an account belongs changes: directories, logins, task bindings and
 * native histories stay, so running tasks are untouched and tasks follow their account.
 */
async function changeAccountPlacement(
  state: OwnerRuntime,
  ref: SubscriptionPoolProviderRef,
  command: Extract<SubscriptionAccountCommand, { action: 'place' | 'merge' | 'remove-provider' }>,
  managed: ReadonlySet<string>,
  assertCanMerge?: () => void,
): Promise<void> {
  const kind = ref.kind;
  const pool = readPool(kind);
  if (!pool) throw new Error('Account not found');
  const destination = (providerId: string) => {
    const target = resolveSubscriptionPoolProvider(providerId);
    if (!target || target.kind !== kind) throw new Error('Unknown subscription provider');
    return target.providerId;
  };
  if (command.action === 'place') {
    const move = async (target: string) => {
      assertOwner(state);
      await placeSubscriptionAccount(kind, [...managed], target);
      assertOwner(state);
      await syncCreatedSubscriptionProviderDefaultName(state, kind, ref.providerId);
      assertOwner(state);
      if (target !== ref.providerId) {
        await syncCreatedSubscriptionProviderDefaultName(state, kind, target);
        assertOwner(state);
      }
    };
    if (command.target !== null) {
      await move(destination(command.target));
      return;
    }
    // Taking an account out returns it to the provider it was made with, or gives it its own.
    const own = accountOwnProvider(kind, command.accountId);
    const { copyProviderDisableOverrides } = await import('../maker-host/model-disable-store.js');
    assertOwner(state);
    const copyOverrides = (target: string) => {
      if (kind !== 'openai') return copyProviderDisableOverrides(ref.providerId, target);
      copyProviderDisableOverrides(ref.providerId, target, {
        source: subscriptionImageModelId(ref.providerId),
        target: subscriptionImageModelId(target),
      });
    };
    if (own && own !== kind && own !== ref.providerId) {
      copyOverrides(own);
      await move(own);
      return;
    }
    if (ref.providerId !== kind && providerAccounts(kind, pool.accounts, ref.providerId).every(account => managed.has(account.id)))
      throw new Error('The account already has its own provider');
    const identity = state.cache.get(keyOf(kind, command.accountId))?.auth.identity?.trim()
      ?? pool.accounts.find((account) => account.id === command.accountId)?.lastConfirmedIdentity;
    await createSubscriptionProvider(kind, command.accountId,
      identity ? `${providerBrandName(kind)} · ${identity}` : providerBrandName(kind),
      () => randomUUID().replaceAll('-', '').slice(0, 8),
      copyOverrides,
      [...managed].filter(id => id !== command.accountId));
    assertOwner(state);
    await syncCreatedSubscriptionProviderDefaultName(state, kind, ref.providerId);
    assertOwner(state);
    return;
  }
  const accounts = providerAccounts(kind, pool.accounts, ref.providerId);
  if (command.action === 'merge') {
    const target = destination(command.target);
    if (target === ref.providerId) throw new Error('Unknown subscription provider');
    // The built-in provider holds the CLI default login and is never merged away as a whole, even
    // when its pool has no default account (a pool migrated without one); move accounts instead.
    if (ref.providerId === kind) throw new Error('The built-in provider cannot be merged into another provider');
    if (assertCanMerge && (accounts.length !== 1 || accounts[0]?.id !== ref.ownAccount))
      throw new Error('Subscription upgrade repair no longer applies');
    await placeSubscriptionAccount(kind, accounts.map(account => account.id), target, assertCanMerge);
    assertOwner(state);
    await syncCreatedSubscriptionProviderDefaultName(state, kind, target);
    assertOwner(state);
    return;
  }
  // Deleting a created provider stops using its accounts; their CLI logins and histories stay.
  if (!ref.created) throw new Error('Only providers created for subscription accounts can be deleted here');
  if (accounts.some((account) => state.running.get(keyOf(kind, account.id))?.size)) throw new Error('Account is in use');
  const removed = new Set(accounts.map((account) => account.id));
  await updatePool(kind, (current) => ({
    ...current, accounts: current.accounts.filter((account) => !removed.has(account.id)),
  }));
  assertOwner(state);
  for (const id of removed) {
    assertOwner(state);
    state.cache.delete(keyOf(kind, id));
    await discardRemovedAccountModels(state, kind, id);
    assertOwner(state);
    await writeStoredAccountUsage(kind, id, null);
    assertOwner(state);
    state.quotaCooling.delete(keyOf(kind, id));
    state.authCoolingUntil.delete(keyOf(kind, id));
    state.overloadProbation.delete(keyOf(kind, id));
    await clearSubscriptionAccountCooling(kind, id);
  }
  // The provider leaves the catalog; tasks that named it show the source as unavailable.
  assertOwner(state);
  await deleteCreatedSubscriptionProvider(ref.providerId);
}
