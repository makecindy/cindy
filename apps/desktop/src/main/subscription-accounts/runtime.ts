import { requireProviderIdle, runDesktopProviderWork } from '../provider-group/writeBarrierCore.js';
import path from 'node:path';
import { revokeOpenAiAccounts } from './openAiPause.js';
import { parse as parseToml } from 'smol-toml';
import { hasSamePoolReplacement } from './sessionAccountReplacement.js';
import { subscriptionUsageFingerprint } from './usageFingerprint.js';
import { createHash, randomUUID } from 'node:crypto';
import { clearCodexModelSnapshot, readSavedCodexModelAccount, restoreCodexModelSnapshot, saveCodexModelSnapshot } from './codexModelSnapshot.js';
import { codexAccountDisplayKey } from '../maker-host/codex-auth-identity.js';
import { isDeepStrictEqual } from 'node:util';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import { subscriptionImageModelId } from '../cindy-media/sharedSubscriptionImage.js';
import { getActiveAppSession } from '../appSessionState.js';
import { legacyCodexAccountHome } from '../maker-host/codex-account-path.js';
import { getCodexHome } from '../maker-host/codex-home-path.js';
import { lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { hardenLocalCredentialDirectory } from '../security/localCredentialDirProtection.js';
import { type AgentSessionHandle, type AuthState, type NativeSubscriptionAccount } from '@cindy/maker-core';
import type { AgentKind } from '@cindy/model-providers';
import { readAccountBeforeSend } from './remotePreflight.js';
import { matchScopedWindowForModel, scopedWindowBelongsToFamily } from '@cindy/maker-shared/subscription-usage';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import {
  bindNativeProviderAuth,
  isNativeProviderAuthBound,
  isNativeProviderAuthRevoked,
  isNativeProviderAuthSharedSystemCredential,
} from '../maker-host/nativeProviderAuthBinding.js';
import { applyRouteWeightStep, pickRouteMember, routeMembersFull, routeSchedulingCandidates, type RouteWeightStep, type SchedulableMember } from '../provider-group/scheduler.js';
import { concurrencyLimitPatch, effectiveConcurrencyLimit } from '../../shared/providerGroup.js';
import { DEFAULT_ROUTE_STRATEGY } from '../../shared/routeStrategy.js';
import {
  FIVE_HOURS_MS,
  providerGroupMemberUsageState,
  providerGroupUsageSnapshot,
  PROVIDER_GROUP_USAGE_MAX_AGE_MS,
} from '../provider-group/usage.js';
import {
  coolingScope,
  currentCooling,
  PROVIDER_GROUP_COOLING_SCOPE_CAP,
  PROVIDER_GROUP_FAILURE_COOLDOWN_MS,
} from '../provider-group/cooling.js';
import { clearSubscriptionAccountCooling, readSubscriptionAccountCooling, writeSubscriptionAccountCooling } from '../provider-group/coolingStore.js';
import { PROVIDER_GROUP_DEFAULT_COOLDOWN_MS, PROVIDER_GROUP_LOCAL_PROVISIONAL_MS } from '../provider-group/router.js';
import { decideProviderGroupFailure, providerGroupFailureSignals } from '../provider-group/failurePolicy.js';
import { readProviderInsufficientQuotaResetAt } from '../../shared/usageLimitRecovery.js';
import { hasExplicitPaymentRequiredText, readProviderBillingCode } from '@cindy/maker-shared/error-redaction';
import { isPiSubscriptionModelId } from '@cindy/maker-shared/subscription-selection';
import { readTurnUsageResetAt } from '../goal-host/usageLimit.js';
import { providerGroupCodexUsageFromReads } from '../provider-group/usage.js';
import { providerGroupCodexUsageSnapshot } from '../provider-group/usage.js';
import { codexLimitBucketKey, GENERIC_BUCKET_KEYS, matchCodexBucketEntryForModel } from '@cindy/maker-shared/codex-usage-buckets';
import {
  hasLiveClaudeQuotaWindow,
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
  codexAccountErrorKeys,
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
  replaceTaskAccountBinding,
} from './store.js';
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
import {
  CodexAccountReadDeferred, AccountServiceUnreachableError, CodexAccountReadClosedError, isAccountServiceUnreachable,
  codexAccountReadRetryAttempt, codexAccountReadRetryIdentityChanged, type CodexAccountReadRetryIdentity,
} from './accountServiceError.js';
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
  shouldRefreshAdaptiveQuota,
} from '../usage/adaptiveQuotaRefresh.js';
import {
  classifyClaudeUsageFailure,
  effectiveClaudeUsageBackoffUntil,
  isClaudeUsageAuthHeld,
  isClaudeUsageHeldByPresence,
  jitterClaudeUsageTiming,
  nextClaudeUsageBackoff,
} from '../usage/claudeUsageRefreshPolicy.js';
import { getSystemPresence } from '../sleepAware.js';
import { subscriptionUsageView, SUBSCRIPTION_USAGE_TTL_MS } from './usageView.js';
import {
  apiKeyMemberForConnection, apiKeyPoolAllowsAutoSwitch, apiKeyPoolMember, apiKeyPoolMembers, poolSessionAccountNumber,
  clearLegacyApiKeyPoolBinding, detachApiKeyMembersOfRemovedProviders, legacyApiKeyPoolBinding, poolDispatchOrder, restoreStandaloneApiKeyMember, saveApiKeyPoolMembers,
} from './apiKeyMembers.js';
import { poolAccountModelAvailable, poolAccountModelQuotaAvailability, poolBoundBelowReserve, poolCoolingFor, poolProfileGroups, summarizePoolScheduling } from './poolSchedulingCore.js';
import { hasOpenAiGroupApiModel, isLocalOpenAiGroupAccountUsable, isOpenAiGroupAccountUnavailable, openAiGroupAccountResult } from '../provider-group/localOpenAiAccounts.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { getProviderRouteCredentialRevision, hasCustomProviderKey } from '../maker-host/provider-route.js';

const log = desktopMakerLogger.child('subscription-accounts');

const LONG_LIVED_TOKEN_LIFETIME_MS = 365 * 86_400_000;
const ACCOUNT_SNAPSHOT_TTL_MS = 30_000;
const NEAR_RESERVE_USAGE_TTL_MS = 30_000;
const NEAR_RESERVE_BUFFER_PERCENT = 10;
const ACCOUNT_SNAPSHOT_SWR_MAX_AGE_MS = 10 * 60_000;
const ACCOUNT_SNAPSHOT_FAILURE_TTL_MS = 3_000;
const CODEX_RETRY_CREDENTIAL_LOG_INTERVAL_MS = 60_000;
type CodexSelectionQuota = 'read' | 'recent' | 'known';
const CODEX_SELECTION_RECENT_QUOTA_MS = 5 * 60_000;
const SLOW_ACCOUNT_SELECTION_LOG_MS = 500;
const CODEX_MODEL_MAX_PAGES = 10;
const CODEX_MODEL_MAX_ITEMS = 1_000;
const OVERLOAD_PROACTIVE_HOLD_BASE_MS = 15 * 60_000;
const OVERLOAD_PROACTIVE_HOLD_MAX_MS = 60 * 60_000;
const OVERLOAD_PROACTIVE_DECAY_MS = 2 * 60 * 60_000;
const USAGE_RECOVERY_CLEAR_COOLING_MIN_PERCENT = 5;
const COOLING_WINDOW_RESET_MATCH_TOLERANCE_MS = 5 * 60_000;
const ACCOUNT_LIMIT_COOLING_SCOPE = 'model:__account_billing_limit__';

interface OverloadProbationEntry {
  until: number;
  count: number;
  lastAt: number;
}

interface CoolingScopeMeta {
  recordedAt?: number;
  explicitReset?: boolean;
  dedicatedBucket?: string;
  requiresScopedWindow?: boolean;
}

interface CoolingScopeProvenance {
  dedicatedBucket?: string;
  requiresScopedWindow?: boolean;
}

interface ReconcileUsageWindow {
  usedPercent: number;
  resetAtMs: number | null;
  longWindow: boolean;
}

type Usage = {
  claudeUsage?: ReturnType<typeof parseClaudeSdkRateLimitInfo>;
  codexUsage?: ReturnType<typeof providerGroupCodexUsageFromReads>;
  codexCredits?: NonNullable<SubscriptionAccountUsage['codex']>['credits'];
  codexResetCreditExpiries?: readonly number[];
  codexPlan?: string;
};
function codexAccountErrorReason(error: unknown): string | undefined {
  if (isAccountServiceUnreachable(error) && !(error instanceof CodexAccountReadClosedError)) return 'codex_unreachable';
  if (!(error instanceof Error)) return undefined;
  if (error.message === 'Codex CLI unavailable') return 'codex_binary_missing';
  return codexAccountErrorKeys.has(error.message) ? error.message : undefined;
}

interface AccountSnapshot {
  accountKey?: string;
  codexImageAuth?: true;
  codexErrorReason?: string;
  auth: NativeAccountState;
  usage?: Usage;
  storedLoginResets?: ClaudeQuotaWindowResets;
  storedLoginResetsSeq?: number;
  retryDelayMs?: number;
  unavailable?: boolean;
  unreachable?: boolean;
  lastConfirmed?: Pick<AccountSnapshot, 'auth' | 'accountKey'>;
  at: number;
  usageAt?: number;
  quotaPending?: true;
}
interface CodexModelSnapshot {
  auth: AccountSnapshot['auth'];
  accountKey?: string;
  models: CatalogModel[];
  retainedDisplay?: { models: CatalogModel[]; confirmedAt: number };
  confirmedAt?: number;
  failedAt?: number;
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
  flights: Map<string, { promise: Promise<AccountSnapshot>; forceUsage: ForceUsageMode; passiveUsage?: PassiveUsageRead; early?: Promise<AccountSnapshot | null> }>;
  running: Map<string, Set<string>>;
  pendingStarts: Map<string, { accountId: string; token: string; until: number }>;
  lastPicked: Map<string, string>;
  weightCounters: Map<string, Map<string, number>>;
  logins: Map<string, { abort: AbortController; accountId: string }>;
  invalidated: Map<string, { token: string; reason: string }>;
  tokenChecks: Map<string, symbol>;
  tokenMutationEpoch: Map<string, number>;
  storedLoginReadSeq: number;
  codexRetryCredentialLogAt: Map<string, number>;
  claudeUsageThrottle: Map<string, ClaudeUsageThrottle>;
  quotaCooling: Map<string, Record<string, number>>;
  quotaCoolingLoadedAt: number;
  quotaCoolingMeta: Map<string, Record<string, CoolingScopeMeta>>;
  authCoolingUntil: Map<string, number>;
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

requireProviderIdle('subscription', () => {
  if (runtime && (runtime.logins.size || runtime.tokenChecks.size || runtime.flights.size ||
    runtime.pendingStarts.size || runtime.claudeModelFlights.size || runtime.codexModelFlights.size ||
    [...runtime.running.values()].some(tokens => tokens.size))) {
    throw new Error('[PRECONDITION_FAILED] Subscription activity not drained');
  }
});
const listeners = new Set<(providerId: SubscriptionProvider, resetAccountId?: string, change?: 'usage' | 'load') => void>();
const codexModelListeners = new Set<() => void>();
const claudeModelListeners = new Set<() => void>();
const signInEvidenceListeners = new Set<(provider: SubscriptionProvider) => void>();
type ClaudeModelProbe = (account: NativeSubscriptionAccount, previous: readonly CatalogModel[]) => Promise<CatalogModel[] | null>;
let claudeModelProbe: ClaudeModelProbe | null = null;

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
    try { listener(); } catch { }
  }
}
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
    try { listener(); } catch { }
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
      codexRetryCredentialLogAt: new Map(),
      claudeUsageThrottle: new Map(),
      quotaCooling: loadCooling(),
      quotaCoolingLoadedAt: Date.now(),
      quotaCoolingMeta: new Map(),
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
  return subscriptionUsageFingerprint(provider, { accountKey: info.accountKey, identity: info.auth.identity });
}

function isCurrentRuntime(state: OwnerRuntime): boolean {
  return state === runtime && state.owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending();
}

function clearSlotCapacity(provider: SubscriptionProvider, id: string, reason: string): void {
  const cleared = provider === 'anthropic'
    ? clearClaudeAccountCapacity(id, undefined, reason)
    : clearCodexAccountCapacity(id, undefined, reason);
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
  await runDesktopProviderWork(() => writeStoredAccountUsage(provider, id, payload, () => accountStillPresent(state, provider, id)
    && state.cache.get(keyOf(provider, id)) === info)).catch(() => log.warn('Account quota persistence unavailable'));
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

function accountProfileGroups<T extends { id: string }>(
  state: OwnerRuntime, kind: SubscriptionProvider, accounts: readonly T[],
  identityOf?: (account: T) => string | undefined,
): T[][] {
  return poolProfileGroups(accounts, account => accountProviderId(kind, account.id), identityOf ?? (account => {
    const info = state.cache.get(keyOf(kind, account.id));
    return info?.auth.authenticated && !info.unavailable ? info.accountKey : undefined;
  }));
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
    const member = group.find(a => a.usable && !a.paused) ?? group[0];
    if (group.some(a => options.exclude?.has(a.id))) exclude.add(member.id);
    if (group.some(a => a.id === options.lastPicked)) lastPicked = member.id;
    return { ...member,
      running: group.reduce((sum, a) => sum + a.running, 0),
      limit: Math.min(...group.map(a => a.limit)),
      weight: group[0].weight,
    };
  });
  return { candidates, exclude, lastPicked };
}

async function managedAccountProfiles(state: OwnerRuntime, kind: SubscriptionProvider, providerId: string, id: string): Promise<Set<string>> {
  const pool = readPool(kind);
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
  }
}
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
    else {
      state.quotaCooling.delete(key);
      state.quotaCoolingMeta.delete(key);
    }
    for (const [scope, until] of Object.entries(scopes)) {
      if (scope === ACCOUNT_LIMIT_COOLING_SCOPE) continue;
      merged[scope] = Math.max(merged[scope] ?? 0, until);
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}
function accountCooling(state: OwnerRuntime, provider: SubscriptionProvider, id: string, model?: string) {
  return poolCoolingFor(provider, model, accountCoolingScopes(state, provider, id));
}
function isFreshUsageTimestamp(updatedAt: unknown, now: number): updatedAt is number {
  return typeof updatedAt === 'number'
    && Number.isFinite(updatedAt)
    && updatedAt > 0
    && now - updatedAt <= PROVIDER_GROUP_USAGE_MAX_AGE_MS
    && updatedAt - now <= 60_000;
}
function reconcileClaudeWindow(
  window: { utilization: number; resetsAt?: number | null } | null | undefined,
  longWindow: boolean,
  now: number,
): ReconcileUsageWindow | null {
  if (!window || typeof window.utilization !== 'number' || !Number.isFinite(window.utilization)) return null;
  const resetAtMs = window.resetsAt != null && Number.isFinite(window.resetsAt) && window.resetsAt > 0
    ? window.resetsAt * 1000
    : null;
  if (resetAtMs !== null && resetAtMs <= now) return null;
  return { usedPercent: Math.min(100, Math.max(0, window.utilization)), resetAtMs, longWindow };
}
function claudeScopedWindowsForScope(
  usage: Usage | undefined,
  scope: string,
): NonNullable<NonNullable<Usage['claudeUsage']>['scoped']> {
  const scoped = usage?.claudeUsage?.scoped;
  if (!scoped?.length) return [];
  if (scope.startsWith('claude:')) {
    const family = scope.slice('claude:'.length);
    return scoped.filter(window => scopedWindowBelongsToFamily(window, family));
  }
  if (scope.startsWith('model:')) {
    const matched = matchScopedWindowForModel(scoped, scope.slice('model:'.length));
    return matched ? [matched] : [];
  }
  return [];
}
function coolingScopeProvenanceForUsages(
  provider: SubscriptionProvider,
  scope: string,
  usages: readonly (Usage | undefined)[],
  now: number,
): CoolingScopeProvenance {
  if (!scope) return {};
  if (provider === 'anthropic') {
    const requiresScopedWindow = usages.some(usage =>
      claudeScopedWindowsForScope(usage, scope).some(window => reconcileClaudeWindow(window, true, now) !== null),
    );
    return requiresScopedWindow ? { requiresScopedWindow: true } : {};
  }
  if (!scope.startsWith('model:')) return {};
  const modelId = scope.slice('model:'.length);
  for (const usage of usages) {
    const entry = matchCodexBucketEntryForModel(usage?.codexUsage?.appServerBuckets, modelId, now);
    if (entry && !GENERIC_BUCKET_KEYS.has(entry[0])) return { dedicatedBucket: entry[0] };
  }
  return {};
}
function liveCoolingUsageForScope(
  provider: SubscriptionProvider,
  usage: Usage | undefined,
  scope: string,
  now: number,
  provenance?: CoolingScopeProvenance,
): { updatedAt: number; liveWindows: ReconcileUsageWindow[] } | null {
  if (provider === 'anthropic') {
    const claudeUsage = usage?.claudeUsage;
    if (!claudeUsage || !isFreshUsageTimestamp(claudeUsage.updatedAt, now)) return null;
    if (claudeUsage.usingOverage === true || claudeUsage.rateLimitStatus?.trim().toLowerCase() === 'rejected') {
      return null;
    }
    if (!scope.startsWith('claude:') && !scope.startsWith('model:')) return null;
    const liveScopedWindows = claudeScopedWindowsForScope(usage, scope)
      .map(window => reconcileClaudeWindow(window, true, now))
      .filter((window): window is ReconcileUsageWindow => window !== null);
    if (provenance?.requiresScopedWindow && liveScopedWindows.length === 0) return null;
    const liveWindows: ReconcileUsageWindow[] = [
      ...[
        reconcileClaudeWindow(claudeUsage.fiveHour, false, now),
        reconcileClaudeWindow(claudeUsage.sevenDay, true, now),
      ].filter((window): window is ReconcileUsageWindow => window !== null),
      ...liveScopedWindows,
    ];
    return { updatedAt: claudeUsage.updatedAt, liveWindows };
  }
  if (!scope.startsWith('model:')) return null;
  const modelId = scope.slice('model:'.length);
  const entry = matchCodexBucketEntryForModel(usage?.codexUsage?.appServerBuckets, modelId, now);
  if (!entry) return null;
  const [bucketKey, bucket] = entry;
  if (!isFreshUsageTimestamp(bucket.updatedAt, now)) return null;
  if (provenance?.dedicatedBucket && bucketKey !== provenance.dedicatedBucket) return null;
  const liveWindows: ReconcileUsageWindow[] = [];
  for (const window of [bucket.primary, bucket.secondary]) {
    if (!window || typeof window.usedPercent !== 'number' || !Number.isFinite(window.usedPercent)) continue;
    const resetAtMs = window.resetsAt !== null && Number.isFinite(window.resetsAt) && window.resetsAt > 0
      ? window.resetsAt * 1000
      : null;
    if (resetAtMs !== null && resetAtMs <= now) continue;
    const longWindow = window.windowMinutes !== null && window.windowMinutes * 60_000 > FIVE_HOURS_MS;
    liveWindows.push({ usedPercent: Math.min(100, Math.max(0, window.usedPercent)), resetAtMs, longWindow });
  }
  return { updatedAt: bucket.updatedAt, liveWindows };
}
function reconcileCoolingWithUsage(
  state: OwnerRuntime,
  provider: SubscriptionProvider,
  id: string,
  usage: Usage | undefined,
  priorUsages: readonly (Usage | undefined)[],
  usageReadStartedAt: number,
  now: number,
): boolean {
  let clearedAny = false;
  for (const peerId of accountProfilePeers(state, provider, id)) {
    const key = keyOf(provider, peerId);
    const scopes = currentCooling(state.quotaCooling.get(key), now);
    const entries = Object.entries(scopes);
    if (!entries.length) continue;
    let metaByScope = state.quotaCoolingMeta.get(key);
    const peerUsage = peerId !== id ? state.cache.get(key)?.usage : undefined;
    const cleared: string[] = [];
    for (const [scope, until] of entries) {
      if (!scope || scope === ACCOUNT_LIMIT_COOLING_SCOPE) continue;
      let meta = metaByScope?.[scope];
      const observed = coolingScopeProvenanceForUsages(provider, scope, [usage, ...priorUsages, peerUsage], now);
      const nextDedicatedBucket = observed.dedicatedBucket ?? meta?.dedicatedBucket;
      const nextRequiresScopedWindow = observed.requiresScopedWindow || meta?.requiresScopedWindow;
      if (nextDedicatedBucket !== meta?.dedicatedBucket || nextRequiresScopedWindow !== meta?.requiresScopedWindow) {
        const nextMetaByScope = metaByScope ?? {};
        meta = {
          ...meta,
          ...(nextDedicatedBucket ? { dedicatedBucket: nextDedicatedBucket } : {}),
          ...(nextRequiresScopedWindow ? { requiresScopedWindow: true } : {}),
        };
        nextMetaByScope[scope] = meta;
        metaByScope = nextMetaByScope;
        state.quotaCoolingMeta.set(key, nextMetaByScope);
      }
      const inSession = meta?.recordedAt !== undefined;
      if (inSession && !meta?.explicitReset) continue;
      const resolved = liveCoolingUsageForScope(provider, usage, scope, now, meta);
      if (!resolved || resolved.liveWindows.length === 0) continue;
      const fresher = inSession
        ? usageReadStartedAt > meta!.recordedAt! && resolved.updatedAt > meta!.recordedAt!
        : usageReadStartedAt >= state.quotaCoolingLoadedAt && resolved.updatedAt >= state.quotaCoolingLoadedAt;
      if (!fresher) continue;
      if (!resolved.liveWindows.every(window => 100 - window.usedPercent >= USAGE_RECOVERY_CLEAR_COOLING_MIN_PERCENT)) {
        continue;
      }
      const baseAt = meta?.recordedAt ?? state.quotaCoolingLoadedAt;
      const longCooldown = until > baseAt + PROVIDER_GROUP_DEFAULT_COOLDOWN_MS;
      const matchedWindow = resolved.liveWindows.some(window =>
        window.resetAtMs !== null && Math.abs(until - window.resetAtMs) <= COOLING_WINDOW_RESET_MATCH_TOLERANCE_MS,
      );
      const windowAnchored = inSession ? (longCooldown || matchedWindow) : longCooldown;
      if (!windowAnchored) continue;
      const hasShortWindow = resolved.liveWindows.some(window => !window.longWindow);
      const hasLongWindow = resolved.liveWindows.some(window => window.longWindow);
      const hasCoveringWindows = until - baseAt > FIVE_HOURS_MS + COOLING_WINDOW_RESET_MATCH_TOLERANCE_MS
        ? hasLongWindow
        : hasShortWindow && hasLongWindow;
      if (!matchedWindow && !hasCoveringWindows) continue;
      cleared.push(scope);
    }
    if (!cleared.length) continue;
    clearedAny = true;
    for (const scope of cleared) {
      delete scopes[scope];
      if (metaByScope) delete metaByScope[scope];
    }
    if (Object.keys(scopes).length > 0) state.quotaCooling.set(key, scopes);
    else state.quotaCooling.delete(key);
    if (metaByScope && Object.keys(metaByScope).length === 0) state.quotaCoolingMeta.delete(key);
    void clearSubscriptionAccountCooling(provider, peerId, cleared);
  }
  return clearedAny;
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
function resolveCanonicalPath(target: string, depth = 0): string {
  const resolved = path.resolve(target);
  const tail: string[] = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = realpathSync.native(cursor);
      const full = tail.length ? path.join(real, ...tail.reverse()) : real;
      return process.platform === 'win32' ? full.toLowerCase() : full;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' && depth < 16) {
        try {
          if (lstatSync(cursor, { bigint: true }).isSymbolicLink()) {
            const linkTarget = path.resolve(path.dirname(cursor), readlinkSync(cursor));
            const next = tail.length ? path.join(linkTarget, ...tail.reverse()) : linkTarget;
            return resolveCanonicalPath(next, depth + 1);
          }
        } catch {
        }
      }
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      }
      tail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function samePhysicalPath(a: string, b: string): boolean {
  if (resolveCanonicalPath(a) === resolveCanonicalPath(b)) return true;
  try {
    const statA = statSync(a, { bigint: true });
    const statB = statSync(b, { bigint: true });
    return statA.ino !== 0n && statA.dev === statB.dev && statA.ino === statB.ino;
  } catch {
    return false;
  }
}

function isFileBackedCodexCredentialStore(directory: string): boolean {
  const readStore = (filePath: string): { store?: unknown; profile?: string; missing?: boolean } => {
    let text: string;
    try {
      text = readFileSync(filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { missing: true };
      throw error;
    }
    const parsed = parseToml(text) as Record<string, unknown>;
    const profileName = typeof parsed.profile === 'string' && parsed.profile.trim().length > 0
      ? parsed.profile.trim()
      : undefined;
    const profiles = parsed.profiles && typeof parsed.profiles === 'object'
      ? (parsed.profiles as Record<string, unknown>)
      : undefined;
    const profileTable = profileName && profiles?.[profileName] && typeof profiles[profileName] === 'object'
      ? (profiles[profileName] as Record<string, unknown>)
      : undefined;
    return {
      store: profileTable?.cli_auth_credentials_store ?? parsed.cli_auth_credentials_store,
      profile: profileName,
    };
  };
  try {
    const root = readStore(path.join(directory, 'config.toml'));
    let effectiveStore = root.store;
    if (root.profile && !root.profile.includes('/') && !root.profile.includes('\\') && !root.profile.includes('..')) {
      const layered = readStore(path.join(directory, `${root.profile}.config.toml`));
      if (!layered.missing && layered.store !== undefined) effectiveStore = layered.store;
    }
    return effectiveStore === undefined || effectiveStore === 'file';
  } catch {
    return false;
  }
}

function isolatedCodexHistoryDir(provider: SubscriptionProvider, id: string, authDir: string): string | undefined {
  if (provider !== 'openai') return undefined;
  const appHome = getCodexHome();
  if (id === 'default') {
    if (legacyCodexDefault(provider)) return undefined;
    const candidate = samePhysicalPath(appHome, authDir)
      ? legacyCodexAccountHome(path.dirname(appHome), getActiveAppSession().dataOwnerId, 'default-history')
      : appHome;
    return samePhysicalPath(candidate, authDir) ? undefined : candidate;
  }
  if (!readPool(provider)?.accounts.find(account => account.id === id)?.linkedLogin) return undefined;
  const key = createHash('sha256').update(JSON.stringify([id, authDir])).digest('hex').slice(0, 32);
  const candidate = legacyCodexAccountHome(path.dirname(appHome), getActiveAppSession().dataOwnerId, `linked-${key}`);
  return samePhysicalPath(candidate, authDir) ? undefined : candidate;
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
  await state.flights.get(keyOf('openai', id))?.promise.catch(() => {});
  assertCurrent();
  await snapshot(state, 'openai', id, true, true);
  assertCurrent();
  if (options?.announceReset === false) changed('openai', undefined, 'usage');
  else changed('openai', id);
}

export function pooledCodexResetTarget(
  scope: string,
): (CodexRateLimitResetServiceDeps & { refresh(options?: { announceReset?: boolean }): Promise<void> }) | null {
  if (!scope.startsWith(CODEX_POOL_RESET_PREFIX)) return null;
  const id = scope.slice(CODEX_POOL_RESET_PREFIX.length);
  if (readLegacyCodexProviderId(id)) throw new Error('PRECONDITION_FAILED: Use the original account connection');
  const state = currentRuntime();
  const directory = directoryFor('openai', id);
  const assertCurrent = () => {
    assertOwner(state);
    const pool = readPool('openai');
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
    },
    refresh: (options) => refreshCodexPoolQuotaAfterReset(state, id, assertCurrent, options),
  };
}

export function codexPoolResetAccountGone(scope: string): boolean {
  if (!scope.startsWith(CODEX_POOL_RESET_PREFIX)) return false;
  const id = scope.slice(CODEX_POOL_RESET_PREFIX.length);
  if (id === 'default' || readLegacyCodexProviderId(id)) return false;
  const pool = readPool('openai');
  if (!pool) return false;
  return !pool.accounts.some(a => a.id === id);
}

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
function canInferCodexAccount(taskId: string, id: string): boolean {
  return !apiKeyPoolMembers('openai').length && !legacyApiKeyPoolBinding(taskId, 'openai')
    && accountProviderId('openai', id) === 'openai';
}

export function isOrphanedCodexAccount(taskId: string, id: string): boolean {
  const pool = readPool('openai');
  if (!pool || pool.disconnected || !canInferCodexAccount(taskId, id)) return false;
  const original = pool.accounts.find(account => account.id === id);
  return original ? original.paused : id === 'default' || id.startsWith(`cindy-${accountOwnerPrefix()}-`);
}

export function codexSubscriptionAccountForHistoryHome(historyHome: string, localTaskId?: string): string | undefined {
  const pool = readPool('openai');
  if (!pool) return;
  const ids = new Set([...pool.accounts.map(a => a.id), ...Object.values(pool.legacyCodexAccounts ?? {})]);
  const matches = [...ids].filter(id => path.resolve(directoryFor('openai', id)) === path.resolve(historyHome));
  if (matches.length > 1) throw new Error('Codex history account is ambiguous');
  if (matches.length || !localTaskId || pool.disconnected) return matches[0];
  if (!samePhysicalPath(historyHome, getCodexHome()) || !canInferCodexAccount(localTaskId, 'default')) return;
  const system = pool.accounts.find(account => account.id === 'default');
  if (!system || system.paused) return 'default';
  if (ids.size === 1 && !system.linkedLogin && !legacyCodexDefault('openai') && defaultAccountBound('openai')) return 'default';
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
  return (
    isNativeProviderAuthBound(provider) &&
    (provider !== 'openai' ||
      legacyCodexDefault(provider) ||
      isNativeProviderAuthSharedSystemCredential(provider))
  );
}
export function disconnectedFor(
  pool: { disconnected?: boolean } | null | undefined,
  provider: SubscriptionProvider,
  accountId: string,
): boolean {
  return pool?.disconnected === true && accountProviderId(provider, accountId) === provider;
}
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
  }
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
    codexUsage = { ...codexUsage, appServerBuckets: {
      ...previousCodex?.appServerBuckets,
      [bucketKey]: { ...bucket,
        primary: 'primary' in codexEvent ? bucket.primary : previous?.primary ?? null,
        secondary: 'secondary' in codexEvent ? bucket.secondary : previous?.secondary ?? null,
      },
    } };
  }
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
  const plan = usage.codexPlan;
  const planChanged = plan && (plan !== cached.auth.plan || plan !== cached.auth.planType);
  const next = { ...cached, usage,
    ...(planChanged && !cached.quotaPending
      ? { auth: { ...cached.auth, plan, planType: plan } } : {}),
  };
  state.cache.set(key, next);
  if (provider === 'anthropic' && incoming) {
    const throttle = state.claudeUsageThrottle.get(key);
    if (throttle && throttle.identity === cached.auth.identity) {
      throttle.activitySeq += 1;
    } else {
      state.claudeUsageThrottle.set(key, { ...createClaudeUsageThrottle(cached.auth.identity), activitySeq: 1 });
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
  return {
    ...usage,
    fiveHour: owned(usage.fiveHour),
    sevenDay: owned(usage.sevenDay),
    ...(usage.scoped
      ? { scoped: usage.scoped.map(window => ({ ...window, utilizationSource: 'unified-headers' as const })) }
      : {}),
    source: 'unified-headers' as const,
  };
}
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
      await state.flights.get(keyOf('anthropic', id))?.promise.catch(() => {});
      if (!stillSameToken()) return;
      const fresh = await snapshot(state, 'anthropic', id, true, true).catch(() => null);
      if (!fresh || !stillSameToken(fresh)) return;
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
async function settleLongLivedTokenRecord(
  state: OwnerRuntime,
  id: string,
  auth: AccountSnapshot['auth'],
): Promise<AccountSnapshot['auth']> {
  const record = readPool('anthropic')?.accounts.find((account) => account.id === id)?.longLivedToken;
  const token = auth.authenticated ? auth.longLivedToken : undefined;
  if (!token) {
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

interface ClaudeUsageThrottle {
  identity: string | undefined;
  backoffMs: number;
  backoffUntil: number;
  failedRetryAt: number;
  activitySeq: number;
  refreshedActivitySeq: number;
  authFailedSeq?: number;
  jitterSample: number;
}

type PassiveUsageRead = 'attended' | 'background';
type ForceUsageMode = boolean | 'reset';

function passiveUsageRank(passive?: PassiveUsageRead): number {
  return passive === 'background' ? 2 : passive === 'attended' ? 1 : 0;
}

function createClaudeUsageThrottle(identity: string | undefined): ClaudeUsageThrottle {
  return {
    identity, backoffMs: 0, backoffUntil: 0, failedRetryAt: 0,
    activitySeq: 0, refreshedActivitySeq: 0, jitterSample: 0,
  };
}

function claudeUsageThrottleFor(state: OwnerRuntime, key: string, identity: string | undefined): ClaudeUsageThrottle {
  const existing = state.claudeUsageThrottle.get(key);
  if (existing && existing.identity === identity) return existing;
  const created = createClaudeUsageThrottle(identity);
  state.claudeUsageThrottle.set(key, created);
  return created;
}

function claudeUsageEffectiveBackoffUntil(throttle: ClaudeUsageThrottle): number {
  return effectiveClaudeUsageBackoffUntil({
    authFailedSeq: throttle.authFailedSeq,
    activitySeq: throttle.activitySeq,
    backoffUntil: throttle.backoffUntil,
  });
}

function claudeUsageEffectiveFailedRetryAt(throttle: ClaudeUsageThrottle): number {
  return effectiveClaudeUsageBackoffUntil({
    authFailedSeq: throttle.authFailedSeq,
    activitySeq: throttle.activitySeq,
    backoffUntil: throttle.failedRetryAt,
  });
}

function claudeUsageRefreshHeld(throttle: ClaudeUsageThrottle, passive: PassiveUsageRead): boolean {
  return isClaudeUsageAuthHeld(throttle.authFailedSeq, throttle.activitySeq)
    || claudeUsageEffectiveBackoffUntil(throttle) > Date.now()
    || isClaudeUsageHeldByPresence({
      presence: getSystemPresence(),
      background: passive === 'background',
      hasActivity: throttle.activitySeq > throttle.refreshedActivitySeq,
    });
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
  forceUsage: ForceUsageMode = false,
  quota: CodexSelectionQuota = 'read',
  passiveUsage?: PassiveUsageRead,
  staleWhileRevalidate = false,
  notifyUsageChange = false,
  recheckUsage = false,
  nearReservePercent = 0,
): Promise<AccountSnapshot> {
  assertOwner(state);
  const key = keyOf(provider, id);
  const cached = state.cache.get(key);
  const now = Date.now();
  const passiveOpenAiUsageFresh = passiveUsage && provider === 'openai' && cached?.auth.authenticated === true
    && !cached.unavailable && !cached.quotaPending && cached.usageAt !== undefined
    && now - cached.usageAt < SUBSCRIPTION_USAGE_TTL_MS;
  const ttl = cached?.unavailable ? cached.retryDelayMs ?? ACCOUNT_SNAPSHOT_FAILURE_TTL_MS
    : passiveOpenAiUsageFresh ? SUBSCRIPTION_USAGE_TTL_MS : ACCOUNT_SNAPSHOT_TTL_MS;
  if (!force && !forceUsage && !recheckUsage && cached && now - cached.at < ttl
    && (!cached.quotaPending || selectionMayUseSnapshot(cached, quota, now))
    && (id !== 'default' || defaultAccountBound(provider))) return cached;
  if (!force && !forceUsage && staleWhileRevalidate && cached && !cached.unavailable
    && (!cached.quotaPending
      || selectionMayUseSnapshot(cached, quota, now)
      || (cached.usageAt !== undefined && now - cached.usageAt < ACCOUNT_SNAPSHOT_SWR_MAX_AGE_MS))
    && (id !== 'default' || defaultAccountBound(provider))
    && now - cached.at < ACCOUNT_SNAPSHOT_SWR_MAX_AGE_MS) {
    if (!state.flights.has(key)) {
      void snapshot(state, provider, id, false, false, quota, passiveUsage, false, true).catch(() => undefined);
    }
    return cached;
  }
  const readCurrent = async (reading: Promise<AccountSnapshot>): Promise<AccountSnapshot> => {
    const result = await reading;
    if (provider === 'anthropic' && id === 'default')
      return state.cache.get(key) ?? snapshot(state, provider, id, false, forceUsage, quota, passiveUsage);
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
    const pendingStricter = provider === 'anthropic'
      && pending.forceUsage !== true
      && passiveUsageRank(pending.passiveUsage) > passiveUsageRank(passiveUsage);
    const pendingCoversUsage = !pendingStricter && (
      !forceUsage
      || pending.forceUsage === true
      || (forceUsage === 'reset' && pending.forceUsage === 'reset')
    );
    if (pendingCoversUsage) return readCurrent(pending.promise);
    await pending.promise;
    return snapshot(state, provider, id, force, forceUsage, quota, passiveUsage, false, notifyUsageChange, pendingStricter);
  }
  const directory = directoryFor(provider, id);
  const defaultCodexAuthEpoch = state.defaultCodexAuthEpoch;
  const defaultClaudeAuthEpoch = state.defaultClaudeAuthEpoch;
  const early = provider === 'openai' && !force && !forceUsage ? deferredSnapshot() : undefined;
  let earlySnapshot: AccountSnapshot | undefined;
  let beforeEarly: AccountSnapshot | undefined;
  const flight = (async (): Promise<AccountSnapshot> => {
    const startedAt = Date.now();
    let result: AccountSnapshot;
    let observedUsage = false;
    let readSucceeded = false;
    let usageReadStartedAt = 0;
    let restoredUsage: Usage | undefined;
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
          const saved = readPool(provider)?.accounts.find((account) => account.id === id);
          const identity = saved?.reloginIdentity ?? saved?.lastConfirmedIdentity;
          auth = { ...auth, ...(identity ? { identity } : {}),
            plan: auth.plan ?? saved?.longLivedToken?.plan,
            planTier: auth.planTier ?? saved?.longLivedToken?.planTier,
            planDisplayName: auth.planDisplayName ?? saved?.longLivedToken?.planDisplayName };
        }
        if (expectedIdentity && (!auth.authenticated
          || auth.identity?.trim().toLowerCase() !== expectedIdentity.toLowerCase())) {
          auth = {
            authenticated: false,
            identity: expectedIdentity,
            ...(auth.authenticated ? { errorReason: 'account_mismatch' }
              : auth.errorReason === 'codex_auth_mode_apikey' ? { errorReason: auth.errorReason } : {}),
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
        let accountKey: string | undefined;
        let codexImageAuth: true | undefined;
        if (provider === 'openai' && auth.authenticated) {
          try {
            const native = await readNativeCodexTokens(directory);
            if (native.canDispatch()) {
              if (auth.identity) accountKey = codexAccountDisplayKey(auth.identity, native.chatgptAccountId);
              if (native.accessToken?.trim() && native.chatgptAccountId?.trim()) codexImageAuth = true;
            }
          } catch { }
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
        let current = state.cache.get(key);
        const confirmed = { auth, accountKey, at: Date.now() };
        const fingerprint = auth.authenticated ? usageFingerprint(provider, confirmed) : undefined;
        let previousFingerprint = current?.auth.authenticated ? usageFingerprint(provider, current) : undefined;
        if (!current?.usage && fingerprint) {
          const beforeRestore = current;
          const savedUsage = await readSavedUsage(provider, id);
          assertOwner(state);
          const afterRestore = state.cache.get(key);
          if (afterRestore?.auth.authenticated) previousFingerprint = usageFingerprint(provider, afterRestore);
          previousFingerprint ??= typeof savedUsage?.accountFingerprint === 'string' ? savedUsage.accountFingerprint : undefined;
          const restored = restoreUsage(provider, confirmed, savedUsage, fingerprint);
          if (restored.usage) restoredUsage = restored.usage;
          current = afterRestore !== beforeRestore ? afterRestore ?? restored : restored;
        }
        if (fingerprint && previousFingerprint !== fingerprint
          && accountStillPresent(state, provider, id)) clearSlotCapacity(provider, id, 'account-identity-changed');
        const sameAccount = (previous: AccountSnapshot | undefined) => previous?.auth.identity === auth.identity
          && (provider !== 'openai' || (!!accountKey && previous?.accountKey === accountKey));
        const claudeThrottle = provider === 'anthropic' && auth.authenticated
          ? claudeUsageThrottleFor(state, key, auth.identity)
          : undefined;
        const claudeAttemptSeq = claudeThrottle?.activitySeq ?? 0;
        const manualForceUsage = forceUsage === true;
        const resetDueUsage = forceUsage === 'reset';
        const claudeHeld = !manualForceUsage && provider === 'anthropic' && !!claudeThrottle && (
          passiveUsage || resetDueUsage
            ? claudeUsageRefreshHeld(claudeThrottle, passiveUsage ?? 'attended')
              || (resetDueUsage && !passiveUsage && claudeUsageEffectiveFailedRetryAt(claudeThrottle) > Date.now())
            : getSystemPresence() === 'asleep'
        );
        const nearReserveActive = provider === 'anthropic' && nearReservePercent > 0 && !!claudeThrottle
          && claudeThrottle.activitySeq > claudeThrottle.refreshedActivitySeq
          && sameAccount(current) && current?.usage?.claudeUsage != null
          && (() => {
            const now = Date.now();
            const threshold = nearReservePercent + NEAR_RESERVE_BUFFER_PERCENT;
            const globalLeft = providerGroupMemberUsageState(current.usage, undefined, now, 'claude-code').minWindowLeft;
            if (globalLeft != null && globalLeft <= threshold) return true;
            const scoped = current.usage.claudeUsage.scoped ?? [];
            return scoped.some(window =>
              Number.isFinite(window.utilization)
              && (!window.resetsAt || window.resetsAt * 1000 > now)
              && Math.max(0, Math.min(100, 100 - window.utilization)) <= threshold,
            );
          })();
        const claudeUsageReuseTtlMs = nearReserveActive ? NEAR_RESERVE_USAGE_TTL_MS : SUBSCRIPTION_USAGE_TTL_MS;
        const reuseUsage = claudeHeld || (
          !manualForceUsage &&
          sameAccount(current) &&
          (provider === 'anthropic' && claudeThrottle
            ? resetDueUsage
              ? false
              : passiveUsage
                ? !shouldRefreshAdaptiveQuota({
                    now: Date.now(),
                    lastRefreshAt: current?.usageAt ?? 0,
                    hasActivitySinceRefresh: claudeThrottle.activitySeq > claudeThrottle.refreshedActivitySeq,
                    resetsAtMs: claudeUsageResetTimesMs(current?.usage?.claudeUsage),
                    backoffUntil: claudeUsageEffectiveBackoffUntil(claudeThrottle),
                    timing: jitterClaudeUsageTiming(ADAPTIVE_QUOTA_TIERS.claudeCli, claudeThrottle.jitterSample),
                  })
                : (claudeUsageEffectiveFailedRetryAt(claudeThrottle) > Date.now()
                  || (current?.usageAt !== undefined && Date.now() - current.usageAt < claudeUsageReuseTtlMs))
            : !resetDueUsage &&
              current?.usageAt !== undefined &&
              Date.now() - current.usageAt < (nearReservePercent > 0 ? NEAR_RESERVE_USAGE_TTL_MS : SUBSCRIPTION_USAGE_TTL_MS))
        );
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
        let storedLoginResets = sameAccount(current) ? current?.storedLoginResets : undefined;
        let storedLoginResetsSeq = sameAccount(current) ? current?.storedLoginResetsSeq : undefined;
        let usage: Usage | undefined;
        let codexErrorReason: string | undefined;
        if (auth.authenticated) {
          if (reuseUsage) {
            usage = sameAccount(current) ? current?.usage : undefined;
            codexErrorReason = sameAccount(current) ? current?.codexErrorReason : undefined;
          } else {
            usageReadStartedAt = Date.now();
            let claudeFailure: ReturnType<typeof classifyClaudeUsageFailure> = 'other';
            if (claudeThrottle) claudeThrottle.jitterSample = Math.random();
            usage = await readNativeAccountUsage(provider, directory).catch((error: unknown) => {
              if (provider === 'openai') codexErrorReason = codexAccountErrorReason(error);
              else claudeFailure = classifyClaudeUsageFailure(error);
              return undefined;
            }).then(value => {
                const throttleStillCurrent = !!claudeThrottle
                  && state.claudeUsageThrottle.get(key) === claudeThrottle
                  && !(id === 'default' && state.defaultClaudeAuthEpoch !== defaultClaudeAuthEpoch);
                if (!value || (provider === 'anthropic' && value.claudeUsage === null)) {
                  if (throttleStillCurrent) {
                    const failedNow = Date.now();
                    const next = nextClaudeUsageBackoff({
                      kind: claudeFailure,
                      backoffMs: claudeThrottle.backoffMs,
                      timing: ADAPTIVE_QUOTA_TIERS.claudeCli,
                      sample: Math.random(),
                    });
                    claudeThrottle.backoffMs = next.backoffMs;
                    claudeThrottle.backoffUntil = failedNow + next.delayMs;
                    claudeThrottle.failedRetryAt = claudeFailure === 'other'
                      ? failedNow + SUBSCRIPTION_USAGE_TTL_MS : claudeThrottle.backoffUntil;
                    claudeThrottle.authFailedSeq = claudeFailure === 'auth' ? claudeAttemptSeq : undefined;
                  }
                  const latest = state.cache.get(key);
                  const prior = sameAccount(latest) && latest?.usage ? latest
                    : sameAccount(current) ? current : undefined;
                  if (!value) return prior?.usage;
                  if (prior?.usage?.claudeUsage && auth.plan === prior.auth.plan
                    && hasLiveClaudeQuotaWindow(prior.usage.claudeUsage, Date.now())) {
                    return prior.usage;
                  }
                  storedLoginResets = undefined;
                  return value;
                }
                readSucceeded = true;
                observedUsage = true;
                const probeStartedAt = 'probeStartedAt' in value ? value.probeStartedAt : undefined;
                if (typeof probeStartedAt === 'number' && Number.isFinite(probeStartedAt) && probeStartedAt > 0) {
                  usageReadStartedAt = probeStartedAt;
                }
                if (provider === 'anthropic') {
                  if (throttleStillCurrent) {
                    claudeThrottle.backoffMs = 0;
                    claudeThrottle.backoffUntil = 0;
                    claudeThrottle.failedRetryAt = 0;
                    claudeThrottle.authFailedSeq = undefined;
                    claudeThrottle.refreshedActivitySeq = Math.max(
                      claudeThrottle.refreshedActivitySeq,
                      claudeAttemptSeq,
                    );
                  }
                  storedLoginResets = claudeQuotaWindowResets(value.claudeUsage);
                  storedLoginResetsSeq = ++state.storedLoginReadSeq;
                }
                if ('probeStartedAt' in value) {
                  const { probeStartedAt: _probeStartedAt, ...usageValue } = value;
                  return usageValue;
                }
                return value;
              });
          }
        }
        const latest = state.cache.get(key);
        if (earlySnapshot && latest?.auth !== earlySnapshot.auth) {
          assertOwner(state);
          return latest ?? { auth: { authenticated: false }, at: 0 };
        }
        const eventDuringRead = auth.authenticated && sameAccount(latest)
          && latest?.usage !== current?.usage;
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
          ...(codexErrorReason ? { codexErrorReason } : {}),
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
        const lastRead = state.cache.get(key);
        const identity = account?.reloginIdentity ?? account?.lastConfirmedIdentity
          ?? (lastRead?.auth.authenticated || lastRead?.unavailable ? lastRead.auth.identity : undefined);
        log.warn('subscription account read failed', {
          provider,
          accountId: id,
          elapsedMs: Date.now() - startedAt,
          error: error instanceof Error ? error.name : typeof error,
          unreachable: isAccountServiceUnreachable(error),
        });
        const lastConfirmed = account?.reloginIdentity ? undefined
          : lastRead ? (lastRead.unavailable ? lastRead.lastConfirmed
            : lastRead.auth.authenticated ? { auth: lastRead.auth, accountKey: lastRead.accountKey } : undefined)
          : provider === 'openai' ? await savedCodexSignIn(id, identity) : undefined;
        const errorReason = provider === 'openai' ? codexAccountErrorReason(error) : undefined;
        result = {
          auth: { authenticated: false, ...(identity ? { identity } : {}) },
          ...(errorReason ? { codexErrorReason: errorReason } : {}),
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
    const latestEntry = state.cache.get(key);
    const previous = earlySnapshot && latestEntry?.quotaPending && latestEntry.auth === earlySnapshot.auth
      ? beforeEarly : latestEntry;
    state.cache.set(key, result);
    const previousUsage = previous
      && previous.auth.identity === result.auth.identity
      && (provider !== 'openai' || (!!result.accountKey && previous.accountKey === result.accountKey))
      ? previous.usage
      : undefined;
    const coolingCleared = readSucceeded && result.auth.authenticated && !result.unavailable
      ? reconcileCoolingWithUsage(
        state,
        provider,
        id,
        result.usage,
        [previousUsage, restoredUsage],
        usageReadStartedAt,
        Date.now(),
      )
      : false;
    if (!result.auth.authenticated && !result.unavailable && (!previous || previous.auth.authenticated)) {
      await writeStoredAccountUsage(provider, id, null, () => accountStillPresent(state, provider, id)
        && state.cache.get(key) === result).catch(() => log.warn('Account quota persistence unavailable'));
    } else if (observedUsage) await persistUsage(state, provider, id, result);
    if (provider === 'openai' && !result.auth.authenticated && !result.unavailable
      && (!previous || previous.auth.authenticated || previous.unavailable)) {
      await clearSignedOutCodexModels(state, id, () => state.cache.get(key) === result);
    }
    assertOwner(state);
    const availabilityChanged = !!cached && (previous?.unavailable === true) !== (result.unavailable === true);
    if (provider === 'anthropic') publishClaudeCatalogChange(state);
    else if (!availabilityChanged) publishCodexCatalogChange(state);
    if (availabilityChanged) changed(provider);
    else if (coolingCleared || (notifyUsageChange && observedUsage && !isDeepStrictEqual(previousUsage, result.usage))) {
      changed(provider, undefined, 'usage');
    }
    noteSignInEvidence(state, provider, previous, result);
    return result;
  })();
  state.flights.set(key, { promise: flight, forceUsage, passiveUsage, ...(early ? { early: early.promise } : {}) });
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

function poolFor(providerId: string) {
  const ref = resolveSubscriptionPoolProvider(providerId);
  if (!ref) return null;
  const pool = readPool(ref.kind);
  return pool ? { ref, kind: ref.kind, pool, off: pool.disconnected === true && ref.providerId === ref.kind } : null;
}
function servingAccounts(found: NonNullable<ReturnType<typeof poolFor>>) {
  const { kind, pool, ref } = found;
  const pinned = ref.providerId === kind ? undefined : pinnedOwnAccount(ref);
  return pinned
    ? pool.accounts.filter((account) => account.id === pinned && !disconnectedFor(pool, kind, account.id))
    : providerAccounts(kind, pool.accounts, ref.providerId);
}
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

function codexCreditsAvailable(credits: Usage['codexCredits']): boolean {
  if (!credits) return false;
  if (credits.unlimited) return true;
  if (!credits.hasCredits) return false;
  const balance = credits.balance === null ? Number.NaN : Number(credits.balance);
  return !Number.isFinite(balance) || balance > 0;
}

export function readSubscriptionAccountCreditsAvailable(providerId: string, accountId: string): boolean {
  const state = runtime;
  if (!state || !isCurrentRuntime(state)) return false;
  const found = poolFor(providerId);
  if (found?.kind !== 'openai' || found.off || apiKeyPoolMember(accountId)) return false;
  return accountProfilePeers(state, 'openai', accountId)
    .some((id) => codexCreditsAvailable(state.cache.get(keyOf('openai', id))?.usage?.codexCredits));
}

export function subscriptionAccountSignInEvidence(kind: SubscriptionProvider, accountId: string): 'signed-in' | 'signed-out' | 'unknown' {
  return signInEvidenceOf(currentRuntime().cache.get(keyOf(kind, accountId)));
}
type CachedAccount = ReturnType<OwnerRuntime['cache']['get']>;
function signInEvidenceOf(cached: CachedAccount): 'signed-in' | 'signed-out' | 'unknown' {
  if (!cached || cached.unavailable) return 'unknown';
  return cached.auth.authenticated ? 'signed-in' : 'signed-out';
}
export function onSubscriptionAccountSignInEvidenceChanged(listener: (provider: SubscriptionProvider) => void): () => void {
  signInEvidenceListeners.add(listener);
  return () => { signInEvidenceListeners.delete(listener); };
}
function noteSignInEvidence(state: OwnerRuntime, provider: SubscriptionProvider, previous: CachedAccount, next: CachedAccount): void {
  if (state !== runtime || state.owner !== activeOwnerScopeKey() || signInEvidenceOf(previous) === signInEvidenceOf(next)) return;
  for (const listener of signInEvidenceListeners) {
    try { listener(provider); } catch { }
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
        usable: !account.paused && !disconnected
          && (account.id !== 'default' || defaultAccountBound(found.kind))
          && (!cached || (cached.auth.authenticated && !cached.unavailable)),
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
  return poolDispatchOrder(found.ref.providerId, [...groupedNative, ...apiItems]);
}

export function isSubscriptionPoolAccountCooling(providerId: string, accountId: string, model?: string): boolean {
  const found = poolFor(providerId);
  if (!found || found.off) return false;
  if (found.kind === 'openai' && apiKeyPoolMember(accountId)) return false;
  return accountCooling(currentRuntime(), found.kind, accountId, model) !== undefined;
}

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

export { bindSessionSubscriptionAccount, readSessionBoundSubscriptionAccount } from './taskAccount.js';

export function validateRoutedSubscriptionAccount(providerId: string, accountId: string): boolean {
  const ref = resolveSubscriptionPoolProvider(providerId);
  const api = apiKeyPoolMember(accountId);
  const pool = ref && readPool(ref.kind);
  if (!pool && ref && ref.providerId === ref.kind && accountId === 'default' && defaultAccountBound(ref.kind)) {
    return true;
  }
  const native = ref && pool && providerAccounts(ref.kind, pool.accounts, providerId).find(account => account.id === accountId);
  const cached = native && currentRuntime().cache.get(keyOf(ref.kind, accountId));
  const status = api?.providerId === providerId ? (api.paused ? 'unavailable' : null)
    : !native ? 'not-in-target-pool'
      : cached?.unavailable ? 'account-read-failed'
        : native.paused || disconnectedFor(pool, ref.kind, accountId) || cached?.auth.authenticated === false
          || (accountId === 'default' && !defaultAccountBound(ref.kind))
          ? 'unavailable' : null;
  if (status) log.warn('subscription route account could not be selected', { reason: status });
  return status === null;
}

export async function resetRoutedTaskSubscriptionAccount(
  sessionId: string, providerId: string, accountId?: string,
): Promise<() => Promise<void>> {
  const state = currentRuntime();
  const ref = resolveSubscriptionPoolProvider(providerId);
  const target = accountId ?? (ref?.apiKey && isStandaloneApiKeyPoolConnection(providerId) ? ref.ownAccount : undefined);
  if (target && !validateRoutedSubscriptionAccount(providerId, target)) {
    throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
  }
  const assertCurrent = () => assertOwner(state);
  const restoreTask = await replaceTaskAccountBinding(sessionId, target && ref && readPool(ref.kind) ? {
    providerId: ref.kind, accountId: target, ...(ref.providerId !== ref.kind ? { via: ref.providerId } : {}),
  } : undefined, assertCurrent);
  try {
    const restoreLegacy = await clearLegacyApiKeyPoolBinding(sessionId, assertCurrent);
    if (!restoreLegacy) return restoreTask;
    return async () => {
      await restoreTask();
      await restoreLegacy();
    };
  } catch (error) {
    await restoreTask().catch(() => log.warn('subscription task binding rollback failed', { sessionId }));
    throw error;
  }
}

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

export function resetDefaultSubscriptionClaudeDiscovery(authenticated: boolean): void {
  if (!readPool('anthropic')) return;
  const state = currentRuntime();
  state.defaultClaudeAuthEpoch += 1;
  state.claudeModels.delete('default');
  state.claudeUsageThrottle.delete(keyOf('anthropic', 'default'));
  const previous = state.cache.get(keyOf('anthropic', 'default'));
  if (authenticated) state.cache.delete(keyOf('anthropic', 'default'));
  else state.cache.set(keyOf('anthropic', 'default'), { auth: { authenticated: false }, at: Date.now() });
  publishClaudeCatalogChange(state);
  noteSignInEvidence(state, 'anthropic', previous, state.cache.get(keyOf('anthropic', 'default')));
}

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
  if (models.size === 0 && discoveryUnavailable) return null;
  const next = [...models.values()];
  const catalogs = state.claudeCatalogs ??= new Map();
  const cacheKey = `${providerId}:${options.includeBoundAccounts ? 'bound' : options.includeLastConfirmed ? 'display' : 'current'}`;
  const previous = catalogs.get(cacheKey);
  if (previous && previous.length === next.length && next.every((model, index) => previous[index] === model)) return previous;
  catalogs.set(cacheKey, next);
  return next;
}

interface CodexSourceModelRefreshOptions {
  providerId: string;
  credentialMode: 'oauth-bearer';
  assertCurrent?: () => void;
}

export async function refreshCodexSourceModels(
  options: CodexSourceModelRefreshOptions,
  refresh: (options: CodexSourceModelRefreshOptions) => Promise<boolean>,
): Promise<boolean> {
  const { providerId } = options;
  const ref = resolveSubscriptionPoolProvider(providerId);
  const pool = readPool('openai');
  if (!pool || ref?.kind !== 'openai' || ref.apiKey || providerId === 'openai') return refresh(options);
  const members = providerAccounts('openai', pool.accounts, providerId);
  const usesExistingPath = ref.created
    ? !members.some(account => readLegacyCodexProviderId(account.id))
    : members.every(account => readLegacyCodexProviderId(account.id) === providerId);
  if (usesExistingPath) return refresh(options);

  const state = currentRuntime();
  await refreshSubscriptionPool(providerId);
  assertOwner(state);
  options.assertCurrent?.();
  const bound = readBoundSubscriptionAccountIds('openai');
  const canQueryPaused = (id: string) => {
    const legacyId = readLegacyCodexProviderId(id);
    return legacyId ? legacyId === providerId : ref.created === true && bound.has(id);
  };
  const availableAccount = (id: string) => {
    const latest = readPool('openai');
    const info = state.cache.get(keyOf('openai', id));
    const loggingIn = [...state.logins].some(([key, login]) => key.startsWith('openai:') && login.accountId === id);
    return latest?.accounts.some(account => account.id === id && (!account.paused || canQueryPaused(id)))
      && !disconnectedFor(latest, 'openai', id) && accountProviderId('openai', id) === providerId
      && info?.auth.authenticated && !info.unavailable && !loggingIn ? info : undefined;
  };
  const targets = providerAccounts('openai', readPool('openai')?.accounts ?? [], providerId).flatMap(({ id }) => {
    const info = availableAccount(id);
    if (!info) return [];
    const legacyId = readLegacyCodexProviderId(id);
    const assertCurrent = () => {
      assertOwner(state);
      options.assertCurrent?.();
      const latest = availableAccount(id);
      if (!isCurrentRuntime(state) || !latest || latest.auth.identity !== info.auth.identity
        || latest.accountKey !== info.accountKey || readLegacyCodexProviderId(id) !== legacyId)
        throw new Error('Subscription account changed during model discovery');
    };
    return [{ id, legacyId, assertCurrent }];
  });
  const nativeIds = ref.created ? undefined
    : new Set(targets.filter(target => !target.legacyId).map(target => target.id));
  const results = await Promise.allSettled([
    ...(!nativeIds || nativeIds.size ? [refreshSubscriptionPoolCodexModels(true, providerId, nativeIds).then(() => true)] : []),
    ...targets.flatMap(({ legacyId, assertCurrent }) => legacyId
      ? [refresh({ ...options, providerId: legacyId, assertCurrent })] : []),
  ]);
  for (const target of targets) target.assertCurrent();
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
  return targets.length > 0 && results.every(result => result.status === 'fulfilled' && result.value)
    && !hasUnavailableSubscriptionPoolAccount(providerId);
}

export async function rediscoverSubscriptionPoolCodexModels(
  providerId: string,
  refreshLegacy: (providerId: string, assertCurrent: () => void) => Promise<boolean>,
): Promise<boolean> {
  const state = currentRuntime();
  await refreshSubscriptionPool(providerId);
  assertOwner(state);
  const found = poolFor(providerId);
  if (!found || found.kind !== 'openai' || found.off) return false;
  const available = (id: string) => {
    const info = state.cache.get(keyOf('openai', id));
    return info?.auth.authenticated && !info.unavailable &&
      ![...state.logins].some(([key, login]) => key.startsWith('openai:') && login.accountId === id);
  };
  const historical = readBoundSubscriptionAccountIds('openai');
  const active = servingAccounts(found).filter(account => {
    const legacyId = readLegacyCodexProviderId(account.id);
    return (!account.paused || (!legacyId && historical.has(account.id)))
      && !disconnectedFor(found.pool, 'openai', account.id)
      && accountProviderId('openai', account.id) === providerId && available(account.id);
  });
  const legacy = active.flatMap(({ id }) => {
    const original = readLegacyCodexProviderId(id);
    if (!original) return [];
    const auth = state.cache.get(keyOf('openai', id))?.auth;
    const directory = directoryFor('openai', id);
    const assertCurrent = () => {
      assertOwner(state);
      const pool = readPool('openai');
      if (!isCurrentRuntime(state) || !pool?.accounts.some(account => account.id === id && !account.paused)
        || disconnectedFor(pool, 'openai', id) || accountProviderId('openai', id) !== providerId
        || readLegacyCodexProviderId(id) !== original || directoryFor('openai', id) !== directory
        || !available(id) || state.cache.get(keyOf('openai', id))?.auth !== auth)
        throw new Error('Subscription account changed during model discovery');
    };
    return [{ original, assertCurrent }];
  });
  const [, ...applied] = await Promise.all([
    refreshSubscriptionPoolCodexModels(true, providerId),
    ...legacy.map(({ original, assertCurrent }) => refreshLegacy(original, assertCurrent)),
  ]);
  assertOwner(state);
  for (const account of legacy) account.assertCurrent();
  return active.length > 0 && applied.every(Boolean)
    && hasConnectedSubscriptionPool(providerId) && !hasUnavailableSubscriptionPoolAccount(providerId);
}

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
        const nativeCache = await readFile(path.join(directory, 'models_cache.json'), 'utf8')
          .then(raw => JSON.parse(raw)).catch(() => null);
        const cached = new Map(mapCodexModelsToCatalog(nativeCache).map(model => [model.id, model]));
        if (!isCurrent()) return;
        const mapped = mapCodexAppServerModelsToCatalog(models).map(model => {
          const known = cached.get(model.id);
          if (!known) return model;
          const supportsAudioInput = model.supportsAudioInput ?? known.supportsAudioInput;
          return { ...model,
            ...(known.contextWindowVerified ? { contextWindow: known.contextWindow, contextWindowVerified: true,
              contextWindowMax: known.contextWindowMax } : {}),
            ...(known.supportsImageInput !== undefined ? { supportsImageInput: known.supportsImageInput } : {}),
            ...(supportsAudioInput !== undefined ? { supportsAudioInput } : {}),
            discoveredMetadata: {
              ...model.discoveredMetadata,
              ...(known.contextWindowVerified ? { contextWindow: known.contextWindow } : {}),
              ...(known.supportsImageInput !== undefined ? { supportsImageInput: known.supportsImageInput } : {}),
              ...(supportsAudioInput !== undefined ? { supportsAudioInput } : {}),
            },
          };
        });
        const confirmedAt = Date.now();
        const reported = new Set(mapped.map(model => model.id));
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
        const snapshot: CodexModelSnapshot & { confirmedAt: number } = {
          auth, accountKey: info.accountKey, models: mapped, confirmedAt, retainedDisplay,
        };
        state.codexModels.set(id, snapshot);
        if (info.accountKey && (!sameAccount || !isDeepStrictEqual(previous?.models, mapped)
          || previous?.confirmedAt === undefined || previous.failedAt !== undefined || previous.needsSave
          || !isDeepStrictEqual(previous.retainedDisplay, retainedDisplay))) {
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

export function hasUnavailableSubscriptionPoolAccount(providerId: string): boolean {
  return subscriptionPoolReadIssues(providerId).length > 0;
}

export function isSubscriptionPoolReadUnreachable(providerId: string): boolean {
  const issues = subscriptionPoolReadIssues(providerId);
  return issues.length > 0 && issues.every(issue => issue === 'unreachable');
}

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

function codexAccountModel(state: OwnerRuntime, id: string, model: string): CatalogModel | undefined {
  const info = state.cache.get(keyOf('openai', id));
  const catalog = state.codexModels.get(id);
  if (!info?.auth.authenticated || !catalog || !sameCodexModelAccount(catalog, info)) return undefined;
  const modelId = model.replace(/^chatgpt\//, '');
  return catalog.models.find(entry => entry.id === modelId);
}

function codexAccountSupportsModel(state: OwnerRuntime, id: string, model: string | undefined): boolean {
  if (!model || readLegacyCodexProviderId(id)) return true;
  return !!codexAccountModel(state, id, model);
}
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

async function clearSignedOutCodexModels(state: OwnerRuntime, id: string, stillSignedOut: () => boolean): Promise<void> {
  await state.codexModelFlights.get(id)?.saving;
  if (!isCurrentRuntime(state) || !stillSignedOut()) return;
  try { await clearCodexModelSnapshot(id); }
  catch { log.warn('could not clear signed-out Codex account model snapshot'); }
}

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
  if (provider === 'openai') {
    const members = providerAccounts(provider, readPool(provider)?.accounts ?? [], provider);
    revokeOpenAiAccounts(state.owner, new Set(members.map(account => account.id)));
  }
  changed(provider);
}
export function refreshSubscriptionPool(
  providerId: string,
  forceUsage: ForceUsageMode = false,
): Promise<SubscriptionPoolView> {
  return readSubscriptionPoolView(providerId, false, undefined, forceUsage);
}
export function readSubscriptionPoolInBackground(
  providerId: string,
  resetDue = false,
): Promise<SubscriptionPoolView> {
  return readSubscriptionPoolView(providerId, false, undefined, resetDue ? 'reset' : false, undefined, false, true);
}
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

export async function readSubscriptionTaskUsage(
  provider: SubscriptionProvider,
  keys: { sessionId?: string | null; nativeSessionId?: string | null; providerId?: string | null },
  options: { fresh?: boolean; boundOnly?: boolean; nearReservePercent?: number } = {},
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
    const route = options.boundOnly ? resolveSubscriptionPoolProvider(keys.providerId) : null;
    if (options.boundOnly && (!route || route.kind !== provider
      || (route.providerId !== (binding.via ?? provider)
        && route.providerId !== accountProviderId(provider, binding.accountId)))) return undefined;
    const current = () => {
      const pool = readPool(provider);
      return !!pool && !disconnectedFor(pool, provider, binding.accountId)
        && pool.accounts.some(a => a.id === binding.accountId)
        && (binding.accountId !== 'default' || defaultAccountBound(provider))
        && readAccountBinding(bindingKey, provider)?.accountId === binding.accountId;
    };
    if (!current()) return null;
    const info = await snapshot(state, provider, binding.accountId, fresh, fresh, 'read', undefined, false, false, false, options.nearReservePercent ?? 0);
    assertOwner(state);
    if (!current() || !info.auth.authenticated) return null;
    return info.usage ?? null;
  }
  if (options.boundOnly) return undefined;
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
  if (routeId === provider && keys.nativeSessionId) return undefined;
  return readSubscriptionPoolUsage(routeId, options);
}

export async function readBoundSubscriptionBelowReserve(
  providerId: string, sessionId: string, model: string, reservePercent: number, nativeSessionId?: string | null,
): Promise<boolean | undefined> {
  const ref = resolveSubscriptionPoolProvider(providerId);
  if (!ref) return undefined;
  if (ref.apiKey) return false;
  if (ref.kind === 'openai') {
    const binding = readAccountBinding(`task:${sessionId}`, ref.kind)
      ?? (nativeSessionId ? readAccountBinding(`native:${nativeSessionId}`, ref.kind) : undefined);
    const api = binding ? apiKeyPoolMember(binding.accountId) : undefined;
    if (api?.providerId === ref.providerId) return false;
  }
  const usage = await readSubscriptionTaskUsage(ref.kind, {
    sessionId, nativeSessionId, providerId,
  }, { boundOnly: true, nearReservePercent: reservePercent });
  if (!usage) return undefined;
  return poolBoundBelowReserve(ref.kind, usage, model, reservePercent, Date.now());
}

export async function readLegacySubscriptionBelowReserve(
  provider: SubscriptionProvider,
  model: string | undefined,
  reservePercent: number,
): Promise<boolean | undefined> {
  if (reservePercent <= 0) return false;
  const state = currentRuntime();
  assertOwner(state);
  const info = await snapshot(state, provider, 'default', false, false, 'read', undefined, false, false, false, reservePercent);
  assertOwner(state);
  if (!info.auth.authenticated || !info.usage) return undefined;
  return poolBoundBelowReserve(provider, info.usage, model ?? '', reservePercent, Date.now());
}

function runtimeWithSwitchableSibling(provider: SubscriptionProvider, accountId: string): OwnerRuntime | null {
  const pool = readPool(provider);
  if (!pool || disconnectedFor(pool, provider, accountId)) return null;
  if (!pool.accounts.some((account) => account.id === accountId && !account.paused)) return null;
  const state = currentRuntime();
  const siblings = accountSiblings(provider, pool.accounts, accountId).filter((account) => !account.paused);
  const keys = provider === 'openai'
    ? apiKeyPoolMembers(accountProviderId(provider, accountId)).filter((member) => !member.paused)
    : [];
  return accountProfileGroups(state, provider, [...siblings, ...keys]).length < 2 ? null : state;
}

export function readSubscriptionAccountBlockReason(
  provider: SubscriptionProvider,
  accountId: string,
  model: string | undefined,
  agent?: AgentKind,
): 'unusable' | 'plan-exhausted' | null {
  const api = provider === 'openai' ? apiKeyPoolMember(accountId) : undefined;
  if (api) return isOpenAiGroupAccountUnavailable(api.connectionId, agent ?? (model?.startsWith('chatgpt/') ? 'pi' : 'codex')) ? 'unusable' : null;
  const state = runtimeWithSwitchableSibling(provider, accountId);
  if (!state) return null;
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

export function prepareClaudeUsageRefreshForFailover(accountId: string): (() => Promise<void>) | undefined {
  const state = runtimeWithSwitchableSibling('anthropic', accountId);
  if (!state) return undefined;
  const usage = state.cache.get(keyOf('anthropic', accountId))?.usage?.claudeUsage;
  if (providerGroupUsageSnapshot(usage, Date.now())) return undefined;
  return async () => { await snapshot(state, 'anthropic', accountId); };
}

export function readSubscriptionAccountBlocked(
  provider: SubscriptionProvider,
  accountId: string,
  model: string | undefined,
  agent?: AgentKind,
): boolean {
  return readSubscriptionAccountBlockReason(provider, accountId, model, agent) !== null;
}

async function evaluateSubscriptionPoolModelAvailability(
  providerId: string,
  model: string,
  options: { remote?: boolean; ownComputer?: boolean },
  quotaOnly: boolean,
): Promise<boolean | null> {
  const found = poolFor(providerId);
  if (!found) return null;
  const { kind: provider, pool, ref } = found;
  const members = providerAccounts(provider, pool.accounts, ref.providerId);
  if (members.length < 2) return null;
  if (found.off) return false;
  const state = currentRuntime();
  const infos = await Promise.all(members.map((a) => snapshot(state, provider, a.id)));
  const legacyAccess = provider === 'openai' ? await import('./legacyAccountAccess.js') : null;
  if (provider === 'openai') await refreshSubscriptionPoolCodexModels(false, undefined, new Set(members.map(account => account.id)));
  assertOwner(state);
  const latest = readPool(provider);
  if (!latest || (latest.disconnected && ref.providerId === provider)) return false;
  const current = providerAccounts(provider, latest.accounts, ref.providerId);
  if (current.length < 2) return false;
  if (accountProfileGroups(state, provider, current).length < 2) return null;
  const now = Date.now();
  const inputFor = (account: SubscriptionAccountConfig, info: AccountSnapshot | undefined) => ({
    provider, model, now, paused: account.paused,
    facts: info ? { authenticated: info.auth.authenticated, unavailable: info.unavailable, usage: info.usage } : null,
    cooled: () => !!accountCooling(state, provider, account.id, model),
    signingIn: () => [...state.logins].some(([key, login]) => key.startsWith(provider + ':') && login.accountId === account.id),
    defaultUnbound: () => account.id === 'default' && !defaultAccountBound(provider),
    supportsModel: () => codexAccountSupportsModel(state, account.id, model),
    legacyAllowed: () => {
      const imported = provider === 'openai' ? readLegacyCodexProviderId(account.id) : undefined;
      return !imported || !!legacyAccess?.legacyCodexAccountCanRun(imported, model, {
        remote: options.remote === true, ownComputer: options.ownComputer === true, newRoute: true,
      });
    },
  });
  if (quotaOnly) {
    let hasUnknown = false;
    for (const account of current) {
      const index = members.findIndex((a) => a.id === account.id);
      if (index < 0) {
        hasUnknown = true;
        continue;
      }
      const status = poolAccountModelQuotaAvailability(inputFor(account, infos[index]));
      if (status === true) return true;
      if (status === null) hasUnknown = true;
    }
    return hasUnknown ? null : false;
  }
  return current.some((account) => {
    const index = members.findIndex((a) => a.id === account.id);
    if (index < 0) return false;
    return poolAccountModelAvailable(inputFor(account, infos[index]));
  });
}

export async function readSubscriptionPoolModelAvailability(
  providerId: string,
  model: string,
  options: { remote?: boolean; ownComputer?: boolean } = {},
): Promise<boolean | null> {
  return evaluateSubscriptionPoolModelAvailability(providerId, model, options, false);
}

export async function readSubscriptionPoolModelQuotaAvailability(
  providerId: string,
  model: string,
  options: { remote?: boolean; ownComputer?: boolean } = {},
): Promise<boolean | null> {
  return evaluateSubscriptionPoolModelAvailability(providerId, model, options, true);
}

const ACCOUNT_SWITCH_PROBE_BUDGET_MS = 2_000;

export async function readSubscriptionSessionAccount(
  provider: SubscriptionProvider,
  keys: { sessionId?: string; nativeSessionId?: string; model?: string; legacyProviderId?: string; routeProviderId?: string; bindingOnly?: true },
  options: { remote?: boolean; ownComputer?: boolean; reservePercent?: number } = {},
): Promise<SubscriptionSessionAccountView> {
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
  const pinnedLegacyAccountId = legacyAccountId && !providerAccounts(provider, pool.accounts, requestedRoute).length
    ? legacyAccountId : undefined;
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
          ...(options.reservePercent ? { reservePercent: options.reservePercent } : {}),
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
    .find(Boolean) ?? (keys.bindingOnly ? undefined : inferredBinding());
  const inferredBinding = () => (legacyAccountId ? { accountId: legacyAccountId } : undefined)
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
  const members = providerAccounts(provider, pool.accounts, requestedRoute);
  const isLoneDefault = (accounts: SubscriptionAccountConfig[]) =>
    !pool.disconnected && accounts.length === 1 && accounts[0].id === 'default' && !accounts[0].paused;
  const onlyDefault = isLoneDefault(members) || (!!keys.bindingOnly && isLoneDefault(pool.accounts));
  if (!binding)
    return {
      providerId: provider,
      ...routeEcho,
      state: onlyDefault || (keys.nativeSessionId && !keys.bindingOnly) ? 'legacy' : 'unassigned',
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
      account: { kind: 'apiKey', isDefault: false, number: poolSessionAccountNumber(api.providerId, api.id, members, apiKeyPoolMembers(api.providerId)),
        paused: api.paused, status: blocked ? 'unavailable' : 'ready',
        ...(blocked ? { blocked: true, switchAvailable } : api.paused ? { switchAvailable } : {}) } };
  }
  const config = pool.accounts.find((a) => a.id === binding.accountId);
  if (disconnectedFor(pool, provider, binding.accountId)) return { providerId: provider, state: 'unavailable' };
  if (
    !config ||
    (binding.accountId === 'default' && !defaultAccountBound(provider))
  ) {
    const destination = pinnedLegacyAccountId ? accountProviderId(provider, binding.accountId)
      : options.remote && keys.routeProviderId && keys.model ? requestedRoute : undefined;
    const replacement = destination && await canReplace(binding.accountId, pinnedLegacyAccountId ? undefined : destination)
      && resolveBinding()?.accountId === binding.accountId;
    return { providerId: provider, state: 'unavailable', ...routeEcho,
      ...(replacement ? { replacementProviderId: destination } : {}) };
  }
  const info = await snapshot(state, provider, config.id, false, false, 'read', undefined, false, false, false, options.reservePercent ?? 0);
  assertOwner(state);
  const usage = providerGroupMemberUsageState(
    info.usage ?? {},
    undefined,
    Date.now(),
    provider === 'openai' ? 'codex' : 'claude-code',
  );
  const blockReason = keys.model !== undefined && !config.paused
    ? readSubscriptionAccountBlockReason(provider, config.id, keys.model) : null;
  const boundReserve = options.reservePercent && options.reservePercent > 0 && keys.model !== undefined
    ? poolBoundBelowReserve(provider, info.usage ?? {}, keys.model, options.reservePercent, Date.now()) === true
    : false;
  const blocked = blockReason !== null || boundReserve;
  const switchAvailable = (blocked || config.paused)
    && await canReplace(config.id, undefined, blockReason === 'plan-exhausted');
  const latestPool = readPool(provider);
  if (!latestPool || disconnectedFor(latestPool, provider, config.id)
    || !latestPool.accounts.some(account => account.id === config.id)
    || resolveBinding()?.accountId !== config.id
    || (config.id === 'default' && !defaultAccountBound(provider)))
    return { providerId: provider, state: 'unavailable' };
  const destination = accountProviderId(provider, config.id);
  const number = poolSessionAccountNumber(destination, config.id, providerAccounts(provider, latestPool.accounts, destination),
    provider === 'openai' ? apiKeyPoolMembers(destination) : []);
  if (!number) return { providerId: provider, state: 'unavailable' };
  return {
    providerId: provider,
    state: 'bound',
    ...routeEcho,
    ...(switchAvailable && destination !== requestedRoute ? { replacementProviderId: destination } : {}),
    account: {
      ...(provider === 'openai' ? { kind: 'subscription' as const } : {}),
      isDefault: config.id === 'default',
      number,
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
      ...(!options.remote && destination !== requestedRoute ? { ownerProviderId: destination } : {}),
    },
  };
}

export async function canSwitchHostedSubscriptionAccount(
  providerId: string, sessionId: string, model: string, reservePercent?: number, nativeSessionId?: string,
): Promise<boolean> {
  const ref = resolveSubscriptionPoolProvider(providerId);
  if (!ref) return false;
  const view = await readSubscriptionSessionAccount(ref.kind, {
    sessionId, model, routeProviderId: providerId,
    ...(ref.kind === 'anthropic' && nativeSessionId && readAccountBinding(`native:${nativeSessionId}`, ref.kind)
      ? { nativeSessionId } : {}),
  }, { remote: true, ...(reservePercent ? { reservePercent } : {}) });
  return hasSamePoolReplacement(view, providerId);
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
  const members = poolDispatchOrder(ref.providerId, providerAccounts(provider, pool.accounts, ref.providerId))
    .filter(account => provider !== 'openai' || !account.paused);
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
  ): { index: number; allLimited: boolean; earliestResetMs: number | null } => {
    const usages = accounts.map((a, i) => (a ? usageOf(infos[i]) : null));
    const candidates = accounts.flatMap((a, i) => {
      const usage = usages[i];
      if (!a || !usage) return [];
      return [{
        ...a,
        key: a.id,
        accountKey: infos[i].auth.authenticated && !infos[i].unavailable ? infos[i].accountKey : undefined,
        usable: infos[i].auth.authenticated && !usage.limited,
        running: state.running.get(keyOf(provider, a.id))?.size ?? 0,
        limit: Number.POSITIVE_INFINITY,
        urgency: usage.urgency,
        fiveHourTight: usage.fiveHourTight,
        fiveHourLeft: usage.fiveHourLeft,
        ...(usage.minWindowLeft !== undefined ? { minWindowLeft: usage.minWindowLeft } : {}),
        headroom: usage.headroom,
      }];
    });
    const grouped = accountCandidates(state, provider, candidates, {
      lastPicked: state.lastPicked.get(ref.providerId),
    });
    const id = pickRouteMember(grouped.candidates, providerStrategy(ref.providerId, provider, latest),
      { ...grouped, weightCounters: state.weightCounters.get(ref.providerId) }).key;
    if (id) return { index: members.findIndex((a) => a.id === id), allLimited: false, earliestResetMs: null };
    let earliestIndex = -1;
    let earliestReset = Number.POSITIVE_INFINITY;
    for (let i = 0; i < accounts.length; i++) {
      const a = accounts[i];
      const usage = usages[i];
      if (!a || a.paused || !infos[i].auth.authenticated || !usage) continue;
      if (usage.resetAtMs !== null && usage.resetAtMs < earliestReset) {
        earliestReset = usage.resetAtMs;
        earliestIndex = i;
      }
    }
    const fallbackIndex = earliestIndex >= 0
      ? earliestIndex
      : accounts.findIndex((a, i) => a && !a.paused && infos[i].auth.authenticated);
    return {
      index: fallbackIndex,
      allLimited: true,
      earliestResetMs: Number.isFinite(earliestReset) ? earliestReset : null,
    };
  };
  const base = choose((info) =>
    providerGroupMemberUsageState(
      info.usage ?? {},
      undefined,
      now,
      provider === 'openai' ? 'codex' : 'claude-code',
    ),
  );
  if (base.index < 0) return null;
  if (provider === 'anthropic') {
    const usage = infos[base.index].usage?.claudeUsage;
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
      const window = matchScopedWindowForModel(infos[selected.index]?.usage?.claudeUsage?.scoped, model);
      if (selected.allLimited) {
        const template = window
          ?? infos.map((info) => matchScopedWindowForModel(info.usage?.claudeUsage?.scoped, model)).find(Boolean);
        if (!template) return [];
        const resetSec = selected.earliestResetMs !== null ? Math.round(selected.earliestResetMs / 1000) : null;
        if (template.utilization < 100 || (resetSec !== null && template.resetsAt !== resetSec)) {
          return [{ ...template, utilization: 100, resetsAt: resetSec }];
        }
        return [template];
      }
      return window ? [window] : [];
    });
    return { claudeUsage: { ...usage, scoped } };
  }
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
      const bucket = infos[selected.index]?.usage?.codexUsage?.appServerBuckets?.[key];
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

export async function readSubscriptionPoolResetAt(
  provider: SubscriptionProvider,
  keys: { providerId?: string | null; agentKind: string; modelId?: string | null },
  options: { fresh?: boolean; onAvailable?: () => void } = {},
): Promise<number | null> {
  const routeId = keys.providerId || provider;
  const found = poolFor(routeId);
  if (!found || found.kind !== provider || found.off || found.ref.apiKey) return null;
  const state = currentRuntime();
  assertOwner(state);
  const members = servingAccounts(found).filter((account) => !account.paused);
  if (members.length < 2) return null;
  const fresh = options.fresh === true;
  const infos = await Promise.all(members.map((a) => snapshot(state, provider, a.id, fresh, fresh)));
  if (provider === 'openai' && keys.modelId) {
    await refreshSubscriptionPoolCodexModels(false, undefined, new Set(members.map((account) => account.id)));
  }
  assertOwner(state);
  const latest = poolFor(routeId);
  if (!latest || latest.kind !== provider || latest.off || latest.ref.apiKey) return null;
  const current = new Set(servingAccounts(latest).filter((account) => !account.paused).map((account) => account.id));
  const modelForSupport = provider === 'openai' ? keys.modelId ?? undefined : undefined;
  const active = members.flatMap((account, index) =>
    current.has(account.id) && infos[index].auth.authenticated && !infos[index].unavailable
      && !(modelForSupport && state.codexModels.has(account.id)
        && state.codexModels.get(account.id)?.failedAt === undefined
        && !codexAccountSupportsModel(state, account.id, modelForSupport))
      ? [{ id: account.id, info: infos[index], accountKey: infos[index].accountKey }]
      : [],
  );
  if (accountProfileGroups(state, provider, active, (entry) => entry.accountKey).length < 2) return null;
  const now = Date.now();
  const normalizedModel = provider === 'openai' ? keys.modelId?.replace(/^chatgpt\//, '') : keys.modelId ?? undefined;
  const agent = provider === 'openai' ? 'codex' : 'claude-code';
  let earliest: number | null = null;
  for (const entry of active) {
    const usage = providerGroupMemberUsageState(entry.info.usage ?? {}, normalizedModel, now, agent);
    const cooling = accountCooling(state, provider, entry.id, keys.modelId ?? undefined);
    if (!usage.limited && !cooling) {
      options.onAvailable?.();
      return null;
    }
    const resetAt = usage.limited
      ? (usage.resetAtMs !== null ? Math.max(usage.resetAtMs, cooling?.until ?? 0) : null)
      : cooling!.until;
    if (resetAt !== null && Number.isFinite(resetAt) && resetAt > now) {
      earliest = earliest === null ? resetAt : Math.min(earliest, resetAt);
    }
  }
  return earliest;
}
export async function readSubscriptionPoolAccountUsages(
  providerId: string,
): Promise<Array<{
  kind: SubscriptionProvider; usage: Usage | undefined;
  account?: Pick<AccountSnapshot['auth'], 'plan' | 'planTier' | 'planDisplayName' | 'planType'>;
}> | undefined> {
  const found = poolFor(providerId);
  if (!found || found.off || found.ref.apiKey) return undefined;
  const { kind: provider } = found;
  const state = currentRuntime();
  const accounts = servingAccounts(found).filter((account) => !account.paused);
  const infos = await Promise.all(
    accounts.map((a) => snapshot(state, provider, a.id, false, false, 'read', 'attended')),
  );
  assertOwner(state);
  const latestFound = poolFor(providerId);
  if (!latestFound || latestFound.off || latestFound.ref.apiKey || latestFound.kind !== provider) return [];
  const latestServing = new Set(
    servingAccounts(latestFound).filter((account) => !account.paused).map((account) => account.id),
  );
  const available = accounts.flatMap((account, index) =>
    latestServing.has(account.id) && infos[index].auth.authenticated
      ? [{ id: account.id, usage: infos[index].usage, auth: infos[index].auth,
        accountKey: !infos[index].unavailable ? infos[index].accountKey : undefined }]
      : [],
  );
  return accountProfileGroups(state, provider, available, account => account.accountKey).map(([{ usage, auth }]) => ({
    kind: provider,
    usage,
    account: { plan: auth.plan, planTier: auth.planTier, planDisplayName: auth.planDisplayName, planType: auth.planType },
  }));
}
function accountUsage(usage: Usage | undefined): { usage?: SubscriptionAccountUsage } {
  if (usage?.claudeUsage) return { usage: { claude: usage.claudeUsage } };
  const buckets = usage?.codexUsage?.appServerBuckets;
  return buckets && Object.keys(buckets).length > 0
    ? { usage: { codex: { buckets, planType: usage?.codexPlan, credits: usage?.codexCredits ?? null } } }
    : {};
}
function normalizeEvaluationModel(model: string | undefined): string | undefined {
  const trimmed = model?.trim();
  return trimmed ? trimmed.replace(/^chatgpt\//, '').replace(/\[1m\]$/, '') : undefined;
}
function usageQuotaExhausted(usage: ReturnType<typeof providerGroupMemberUsageState>): boolean {
  return usage.limited || ('quotaSpent' in usage && usage.quotaSpent === true);
}
function evaluationAccountCooling(
  state: OwnerRuntime,
  id: string,
  model: string | undefined,
  now = Date.now(),
): boolean {
  if (accountCooling(state, 'openai', id, model)) return true;
  return accountProfilePeers(state, 'openai', id).some(peer => {
    const peerKey = keyOf('openai', peer);
    if ((state.authCoolingUntil.get(peerKey) ?? 0) > now) return true;
    const scopes = currentCooling(state.quotaCooling.get(peerKey), now);
    return (scopes[ACCOUNT_LIMIT_COOLING_SCOPE] ?? 0) > now;
  });
}
function evaluationTokensMatch(
  tokens: { identity?: string; chatgptAccountId: string | null },
  expectedAccountKey: string,
): boolean {
  return !!tokens.identity
    && !!tokens.chatgptAccountId
    && codexAccountDisplayKey(tokens.identity, tokens.chatgptAccountId) === expectedAccountKey;
}
export function evaluationAccountInfo(providerId: string, accountId: string, model?: string) {
  const state = currentRuntime();
  assertOwner(state);
  const pool = readPool('openai');
  if (!pool || disconnectedFor(pool, 'openai', accountId) || apiKeyPoolMember(accountId)) return undefined;
  const config = pool.accounts.find(account => account.id === accountId);
  if (!config || config.paused) return undefined;
  if (accountId === 'default' && !defaultAccountBound('openai')) return undefined;
  if (accountProviderId('openai', accountId) !== providerId) return undefined;
  const key = keyOf('openai', accountId);
  if (state.invalidated.has(key)
    || [...state.logins].some(([loginKey, login]) => loginKey.startsWith('openai:') && login.accountId === accountId)) {
    return undefined;
  }
  const info = state.cache.get(key);
  if (!info?.accountKey || !info.auth.authenticated || info.unavailable
    || info.auth.errorReason === 'codex_provider_managed_auth') return undefined;
  const normalizedModel = normalizeEvaluationModel(model);
  const now = Date.now();
  if (evaluationAccountCooling(state, accountId, normalizedModel, now)) return undefined;
  const usage = providerGroupMemberUsageState(info.usage ?? {}, normalizedModel, now, 'codex');
  if (usageQuotaExhausted(usage)) return undefined;
  if (normalizedModel) {
    const imported = readLegacyCodexProviderId(accountId);
    if (imported && legacyCodexAccountCanRun(imported, normalizedModel, {
      remote: false, ownComputer: false, newRoute: true,
    }) !== true) return undefined;
    const catalog = state.codexModels.get(accountId);
    if (catalog && sameCodexModelAccount(catalog, info)
      && (catalog.confirmedAt !== undefined || catalog.failedAt === undefined)
      && !codexAccountSupportsModel(state, accountId, normalizedModel)) {
      return undefined;
    }
  }
  return { identity: info.accountKey, label: info.auth.identity };
}

async function readSubscriptionUsageEntries(providerId: string | undefined, preferAvailable: boolean) {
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
  const current = targets.filter(target => {
    if (!accountStillPresent(state, target.provider, target.id)
      || (target.id === 'default' && !defaultAccountBound(target.provider))
      || accountProviderId(target.provider, target.id) !== target.providerId) return false;
    return state.cache.has(keyOf(target.provider, target.id));
  });
  const accounts = (['anthropic', 'openai'] as const).flatMap(provider => {
    const pool = preferAvailable ? readPool(provider) : undefined;
    const isActive = (entry: (typeof current)[number]) =>
      !pool?.accounts.find(account => account.id === entry.id)?.paused;
    const isReady = (entry: (typeof current)[number]) => {
      const key = keyOf(provider, entry.id);
      const info = state.cache.get(key);
      return isActive(entry)
        && !state.invalidated.has(key)
        && ![...state.logins].some(([loginKey, login]) => loginKey.startsWith(provider + ':') && login.accountId === entry.id)
        && info?.auth.authenticated === true
        && !info.unavailable;
    };
    return accountProfileGroups(state, provider, current.filter(target => target.provider === provider)).map(group => {
      const target = preferAvailable ? group.find(isReady) ?? group.find(isActive) ?? group[0] : group[0];
      const info = state.cache.get(keyOf(provider, target.id))!;
      return subscriptionUsageView({ providerId: target.providerId, provider, accountId: target.id,
        authenticated: info.auth.authenticated, unavailable: info.unavailable, plan: info.auth.plan,
        planTier: info.auth.planTier, planDisplayName: info.auth.planDisplayName, planType: info.auth.planType,
        ...accountUsage(info.usage), updatedAt: info.usageAt }, Date.now());
    });
  });
  return { scope: 'local', accounts };
}
export function readSubscriptionUsage(providerId?: string) {
  return readSubscriptionUsageEntries(providerId, false);
}
export function readEvaluationSubscriptionUsage(providerId: string) {
  return readSubscriptionUsageEntries(providerId, true);
}
export function readSubscriptionPool(
  providerId: string,
  previewDefault = false,
  taskId?: string,
  nativeSessionId?: string,
  options?: { staleWhileRevalidate?: boolean; forceRefresh?: boolean },
): Promise<SubscriptionPoolView> {
  const forceUsage = options?.forceRefresh === true;
  const staleWhileRevalidate = options?.staleWhileRevalidate === true && !forceUsage;
  return readSubscriptionPoolView(providerId, previewDefault, taskId, forceUsage, nativeSessionId, staleWhileRevalidate);
}

async function readSubscriptionPoolView(
  providerId: string,
  previewDefault: boolean,
  taskId?: string,
  forceUsage: ForceUsageMode = false,
  nativeSessionId?: string,
  staleWhileRevalidate = false,
  background = false,
): Promise<SubscriptionPoolView> {
  const state = currentRuntime();
  const ref = resolveSubscriptionPoolProvider(providerId);
  if (!ref) throw new Error('Unknown subscription provider');
  const provider = ref.kind;
  const pool = readPool(provider) ?? (ref.providerId === provider ? defaultPool() : { ...defaultPool(), accounts: [] });
  const binding = (taskId ? readAccountBinding(`task:${taskId}`, provider) : undefined)
    ?? (nativeSessionId ? readAccountBinding(`native:${nativeSessionId}`, provider) : undefined);
  const bound = binding && (ref.providerId === (binding.via ?? provider)
    || accountProviderId(provider, binding.accountId) === ref.providerId) ? binding.accountId : undefined;
  const previewAccounts = previewDefault && !pool.accounts.some(account => account.id === 'default')
    ? [{ ...DEFAULT_SUBSCRIPTION_ACCOUNT }, ...pool.accounts] : pool.accounts;
  const listed = previewAccounts.filter(
    (account) => (previewDefault && account.id === 'default')
      || accountProviderId(provider, account.id) === ref.providerId || account.id === bound,
  );
  const passiveUsage: PassiveUsageRead | undefined = background && provider === 'anthropic' ? 'background'
    : staleWhileRevalidate ? 'attended' : undefined;
  const accounts = await Promise.all(
    listed.map(async (account) => {
      const preview = previewDefault && account.id === 'default';
      const info: AccountSnapshot = preview
        ? await (
            legacyCodexDefault(provider)
              ? readLegacyCodexAccount()
              : readNativeAccount(provider, directoryFor(provider, 'default'))
          )
            .then((auth) => ({ auth, at: Date.now() }))
            .catch((error: unknown) => {
              const errorReason = provider === 'openai' ? codexAccountErrorReason(error) : undefined;
              return { auth: { authenticated: false }, codexErrorReason: errorReason, unavailable: true, at: Date.now() };
            })
        : await snapshot(
            state, provider, account.id, forceUsage === true, forceUsage, 'read', passiveUsage, staleWhileRevalidate,
          );
      const usage = providerGroupMemberUsageState(
        info.usage ?? {},
        undefined,
        Date.now(),
        provider === 'openai' ? 'codex' : 'claude-code',
      );
      const { lastConfirmedIdentity: _lastIdentity, reloginIdentity: _renewalIdentity, linkedLogin: _linkedLogin, longLivedToken: tokenRecord, ...visibleAccount } = account;
      const customLabel = !preview ? readSubscriptionAccountName(provider, account.id) : undefined;
      const codexErrorReason = info.codexErrorReason ?? info.auth.errorReason;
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
        ...(provider === 'openai' && (preview || !disconnectedFor(pool, provider, account.id))
          && codexErrorReason && codexAccountErrorKeys.has(codexErrorReason)
          ? { codexErrorReason } : {}),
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
    accounts: previewDefault ? visibleAccounts : poolDispatchOrder(ref.providerId, [...visibleAccounts, ...apiAccounts]),
    ...(previewDefault
      ? { defaultAdded: defaultLoginAdded(state, provider, accounts.find((account) => account.id === 'default')) }
      : {}),
  };
}

function defaultLoginAdded(
  state: OwnerRuntime,
  provider: SubscriptionProvider,
  cli: SubscriptionPoolView['accounts'][number] | undefined,
): boolean {
  const saved = readPool(provider);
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

function providerStrategy(
  providerId: string,
  kind: SubscriptionProvider,
  pool: { strategy: SubscriptionPoolView['strategy'] },
): SubscriptionPoolView['strategy'] {
  return providerId === kind ? pool.strategy : readProviderStrategy(providerId) ?? DEFAULT_ROUTE_STRATEGY;
}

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
  if (legacyProviderId && !view?.routeProviderId) return view?.replacementProviderId === 'openai'
    ? { number: view.state === 'bound' ? view.account.number : 0, paused: false, blocked: true, available: true,
      replacementProviderId: view.replacementProviderId }
    : null;
  const requestedRoute = routeProviderId ?? legacyProviderId;
  if (requestedRoute !== provider && view?.routeProviderId !== requestedRoute) return null;
  if (view?.routeProviderId !== undefined && view.routeProviderId !== requestedRoute) return null;
  if (view?.state === 'unavailable' && view.replacementProviderId)
    return { number: 0, paused: false, blocked: true, available: true, replacementProviderId: view.replacementProviderId };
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

export async function readRemoteSubscriptionAccountSwitch(
  row: RemoteTaskAccountRow,
  invokeRemote: RemoteSubscriptionInvoke,
): Promise<string | null> {
  const remote = await readRemoteSubscriptionAccountHandoff(row, invokeRemote);
  return remote?.available && (remote.blocked || remote.paused) ? `${row.agentDeviceId}#${remote.number}` : null;
}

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

function handoffAgentKind(agentKind: string): AgentKind | undefined {
  if (agentKind === 'cc' || agentKind === 'claude-code') return 'claude-code';
  if (agentKind === 'codex' || agentKind === 'pi') return agentKind;
  return undefined;
}

export async function needsSubscriptionAccountHandoff(
  sessionId: string,
  row: RemoteTaskAccountRow,
  invokeRemote?: RemoteSubscriptionInvoke,
): Promise<boolean> {
  if (row.remoteHostId || (row.agentDeviceId && isProviderShareAgentDeviceId(row.agentDeviceId))) return false;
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
    if (remote.paused) {
      if (!remote.available) throw new Error('No subscription account is available');
      return true;
    }
    return remote.blocked && remote.available;
  }
  const pool = readPool(provider);
  if (!pool) return false;
  const binding = readAccountBinding(`task:${sessionId}`, provider)
    ?? readAccountBinding(`native:${row.sdkSessionId}`, provider);
  if (!binding && provider === 'openai' && !legacyCodexDefault(provider)) return false;
  const agent = handoffAgentKind(row.agentKind);
  const apiKeyAgent = provider === 'openai' && (agent === 'codex' || agent === 'pi') ? agent : undefined;
  const acquireCandidate = (providerId: string) => apiKeyAgent
    ? acquireSubscriptionAccount(providerId, row.model ?? undefined, [], false, {
      includeApiKeys: true, agent: apiKeyAgent, resuming: false,
    })
    : acquireSubscriptionAccount(providerId, row.model ?? undefined, [], false, {
      ...(agent ? { agent } : {}), resuming: false,
    });
  if (binding && local && local.providerId !== (binding.via ?? provider)
    && accountProviderId(provider, binding.accountId) !== local.providerId) {
    const candidate = await acquireCandidate(local.providerId);
    candidate?.release();
    return true;
  }
  const id = binding?.accountId ?? 'default';
  const pausedBound = !!id && (pool.accounts.some(a => a.id === id && a.paused)
    || (!!apiKeyAgent && apiKeyPoolMember(id)?.paused === true));
  if (!pausedBound) return false;
  const owner = accountProviderId(provider, id);
  const memberCount = providerAccounts(provider, pool.accounts, owner).length
    + (apiKeyAgent ? apiKeyPoolMembers(owner).length : 0);
  if ((pool.disconnected && owner === provider) || memberCount < 2) return false;
  const candidate = await acquireCandidate(owner);
  candidate?.release();
  return true;
}

export interface SubscriptionAccountLease {
  account?: NativeSubscriptionAccount;
  apiConnectionId?: string;
  assertDispatchable(model?: string): void;
  assertCodexAccountReadRetryStartup?(): void;
  revalidateCodexAccountReadRetry?(identity: CodexAccountReadRetryIdentity): Promise<() => void>;
  verifyLinkedLogin?(): Promise<void>;
  logicalModel?(wireModel: string): string;
  accountId: string;
  pinned: boolean;
  observeFailure(error: unknown, model: string | undefined, phase: 'start' | 'run'): boolean;
  observeSuccess?(model?: string): void;
  changeModel(model: string, apply: () => Promise<void>, handle?: Pick<AgentSessionHandle, 'id' | 'model'>): Promise<void>;
  bind(keys: string[], beforeWrite?: () => void): Promise<void>;
  reserveForTask(taskId: string): void;
  running(active: boolean): void;
  release(): void;
}

export async function readSubscriptionPoolScheduling(
  providerId: string, model: string,
  options: { remote?: boolean; ownComputer?: boolean; capability?: 'image.generate'; agent?: AgentKind; excludeCreditsFallback?: boolean; reservePercent?: number } = {},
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
    capability?: 'image.generate';
    ownComputer?: boolean;
    accountId?: string;
    evaluationIdentity?: string;
    resuming?: boolean;
    forkHistoryGuard?: () => void;
    exclude?: ReadonlySet<string>;
    planQuotaOnly?: boolean;
    excludeCreditsFallback?: boolean;
    reservePercent?: number;
    dryRun?: boolean;
    reportScheduling?(value: SubscriptionPoolScheduling): void;
    userSettingsLoaded?: boolean;
}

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
    const members = provider === 'openai' && options.includeApiKeys ? [...native, ...apiKeyPoolMembers(owner)] : native;
    return poolDispatchOrder(owner, members);
  };
  const bindings = keys.map((key) => readAccountBinding(key, provider)).filter(Boolean);
  let binding = bindings[0];
  if (bindings.some(entry => entry?.accountId !== binding?.accountId))
    throw new Error('The task subscription account changed');
  if (binding && !options.accountId && ref.providerId !== (binding.via ?? provider)
    && accountProviderId(provider, binding.accountId) !== ref.providerId) {
    if (options.resuming !== false) throw new Error('The task subscription account changed');
    binding = undefined;
  }
  if (!createdImage && !binding && !options.accountId) {
    const own = pinnedOwnAccount(ref);
    if (own && (ref.providerId !== provider || options.resuming === true))
      options = { ...options, accountId: own };
  }
  const pinnedTarget = options.accountId ?? binding?.accountId;
  const retryIdentity = !control && !options.dryRun ? codexAccountReadRetryAttempt.getStore()?.identity : undefined;
  if (retryIdentity && (provider !== 'openai' || agent !== 'codex' || options.remote || !options.resuming
    || retryIdentity.owner !== state.owner || retryIdentity.providerId !== ref.providerId
    || retryIdentity.accountId !== pinnedTarget || !keys.includes(retryIdentity.nativeKey))) {
    throw codexAccountReadRetryIdentityChanged();
  }
  const selectionProvider = pinnedTarget && !createdImage ? accountProviderId(provider, pinnedTarget) : ref.providerId;
  const evaluation = options.evaluationIdentity !== undefined;
  if (evaluation && (!options.evaluationIdentity || !options.accountId || provider !== 'openai'
    || selectionProvider !== providerId || control || keys.length || options.remote
    || options.includeApiKeys || options.dryRun || options.capability || options.resuming === true
    || apiKeyPoolMember(options.accountId))) {
    throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Invalid evaluation account');
  }
  const evaluationModel = evaluation ? normalizeEvaluationModel(model) : model;
  const pinnedKey = provider === 'openai' && pinnedTarget ? apiKeyPoolMember(pinnedTarget) : undefined;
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
  if (evaluation) {
    const evaluationConfig = scoped.find(account => account.id === options.accountId);
    if (!evaluationConfig
      || disconnectedFor(pool, provider, evaluationConfig.id)
      || (evaluationConfig.id === 'default' && !defaultAccountBound(provider))) {
      throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Evaluation account is unavailable');
    }
    if (evaluationConfig.paused) {
      throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Evaluation account is paused');
    }
    if ([...state.logins].some(([loginKey, login]) => loginKey.startsWith(provider + ':') && login.accountId === evaluationConfig.id)) {
      throw new Error('[SUBSCRIPTION_ACCOUNT_SIGNING_IN] The task subscription account is signing in');
    }
  }
  const needsModelMembership = provider === 'openai' && !control && !!model
    && options.resuming !== true && options.capability !== 'image.generate';
  const snapshots = new Map<string, AccountSnapshot>();
  const pendingReads = new Set<Promise<unknown>>();
  const trackRead = (read: Promise<unknown>) => {
    if (pendingReads.has(read)) return;
    pendingReads.add(read);
    void read.finally(() => pendingReads.delete(read)).catch(() => {});
  };
  const selectionStartedAt = performance.now();
  let accountReadMs = 0;
  let modelReadMs = 0;
  const readRetryCredentialGuard = async (id: string, accountKey: string) => {
    const tokens = await readNativeCodexTokens(directoryFor(provider, id)).catch((error: unknown) => {
      const errno = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
      if (errno === 'ENOENT' || !isCurrentRuntime(state)) return null;
      const code = errno === 'EACCES' || errno === 'EPERM' ? 'CODEX_RETRY_CREDENTIAL_PERMISSION_DENIED'
        : error instanceof SyntaxError ? 'CODEX_RETRY_CREDENTIAL_JSON_INVALID' : 'CODEX_RETRY_CREDENTIAL_READ_FAILED';
      const now = performance.now();
      const previous = state.codexRetryCredentialLogAt.get(code);
      if (previous === undefined || now - previous >= CODEX_RETRY_CREDENTIAL_LOG_INTERVAL_MS) {
        state.codexRetryCredentialLogAt.set(code, now);
        log.warn('Codex retry credential check failed', { code });
      }
      return null;
    });
    if (tokens?.identity && codexAccountDisplayKey(tokens.identity, tokens.chatgptAccountId) === accountKey) {
      return tokens.canDispatch;
    }
  };
  let retryCredentialCurrent: (() => boolean) | undefined;
  let evaluationTokenGuard: (() => boolean) | undefined;
  const verifyEvaluationDiskTokens = async (id: string) => {
    const tokens = await readNativeCodexTokens(directoryFor(provider, id)).catch(() => null);
    assertOwner(state);
    if (!tokens) {
      throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Evaluation account is unavailable');
    }
    if (!evaluationTokensMatch(tokens, options.evaluationIdentity!) || !tokens.canDispatch()) {
      throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Evaluation account changed');
    }
    evaluationTokenGuard = tokens.canDispatch;
  };
  const prepareAccount = async (id: string, quota: CodexSelectionQuota) => {
    if (apiKeyPoolMember(id)) return;
    const readStartedAt = performance.now();
    const forceRead = evaluation || (!options.dryRun && scoped.some(account => account.id === id && account.linkedLogin));
    const info = await snapshot(
      state, provider, id, forceRead, false,
      options.dryRun || options.planQuotaOnly ? 'read' : quota,
      undefined, false, false, false, options.reservePercent ?? 0,
    );
    if (evaluation) {
      if (info.unavailable) {
        throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Evaluation account is unavailable');
      }
      if (!info.auth.authenticated) {
        throw new Error(info.auth.errorReason === 'account_mismatch'
          ? '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Evaluation account changed'
          : '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The task subscription account requires login');
      }
      if (info.accountKey !== options.evaluationIdentity) {
        throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Evaluation account changed');
      }
      await verifyEvaluationDiskTokens(id);
    }
    if (retryIdentity && id === retryIdentity.accountId && info.auth.authenticated
      && !info.unavailable && info.accountKey === retryIdentity.accountKey) {
      retryCredentialCurrent = await readRetryCredentialGuard(id, retryIdentity.accountKey);
    }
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
  if (pinnedTarget && !pausedBinding) await prepareAccount(pinnedTarget, 'known');
  const boundFreshUnusable = (account: { id: string } | undefined): boolean => {
    if (!account || control || options.resuming !== false || options.accountId) return false;
    if (options.exclude?.has(account.id)) return true;
    if (provider === 'openai' && apiKeyPoolMember(account.id)) return false;
    if ([...state.logins].some(([key, login]) => key.startsWith(provider + ':') && login.accountId === account.id)) return true;
    const info = snapshots.has(account.id) ? state.cache.get(keyOf(provider, account.id)) : undefined;
    if (!info || info.unavailable || !info.auth.authenticated) return true;
    if (options.userSettingsLoaded === false && settingsTokenWithoutLogin(info.auth)) return true;
    if (createdImage && !info.codexImageAuth) return true;
    if (needsModelMembership && !codexAccountSupportsModel(state, account.id, model)) return true;
    const imported = provider === 'openai' ? readLegacyCodexProviderId(account.id) : undefined;
    if (imported && legacyCodexAccountCanRun(imported, createdImage ? subscriptionImageModelId(imported) : model, {
      remote: options.remote === true, ownComputer: options.ownComputer === true, newRoute: true,
    }) !== true) return true;
    const boundReserve = options.reservePercent ?? 0;
    if (boundReserve > 0 && info.usage) {
      const usage = providerGroupMemberUsageState(
        info.usage,
        provider === 'openai' ? model?.replace(/^chatgpt\//, '') : model,
        Date.now(),
        agent,
      );
      if (usage.limited || (usage.minWindowLeft != null && usage.minWindowLeft <= boundReserve)) return true;
    }
    return false;
  };
  const currentBoundConfig = binding && accountsFor(readPool(provider)?.accounts ?? [], selectionProvider)
    .find(account => account.id === binding.accountId);
  const rebind = options.resuming === false && !options.accountId && !!binding
    && (!currentBoundConfig || currentBoundConfig.paused
      || (!control && (readSubscriptionAccountBlocked(provider, binding.accountId, model, agent)
        || boundFreshUnusable(currentBoundConfig))));
  if (!pinnedTarget || rebind) {
    const reads = scoped.filter(account => !snapshots.has(account.id) && (control || !account.paused)
      && ![...state.logins].some(([key, login]) => key.startsWith(provider + ':') && login.accountId === account.id));
    const ranked = reads.filter(account => !options.exclude?.has(account.id)).length > 1;
    for (const account of reads) {
      trackRead(prepareAccount(account.id, ranked && !options.exclude?.has(account.id) ? 'recent' : 'known'));
    }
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
  let weightStep: RouteWeightStep | undefined;
  const selectAccount = () => {
    assertOwner(state);
    const latest = readPool(provider);
    if (!latest || (latest.disconnected && selectionProvider === provider)) throw new Error('Subscription accounts changed');
    const group = accountsFor(latest.accounts, selectionProvider);
    const distinctAccounts = accountProfileGroups(state, provider, group.filter((a) => !a.paused)).length;
    expirePendingStarts(state);
    const pendingKey = !control ? keys.map(key => keyOf(provider, key)).find(key => state.pendingStarts.has(key)) : undefined;
    const pending = pendingKey ? state.pendingStarts.get(pendingKey) : undefined;
    const boundAccount = binding && group.find(a => a.id === binding.accountId);
    const freshPausedBinding = options.resuming === false && !!binding
      && (!boundAccount || boundAccount.paused === true);
    const freshBlockReason = options.resuming === false && !control && !freshPausedBinding
      && !!boundAccount && !options.accountId
      ? readSubscriptionAccountBlockReason(provider, boundAccount.id, model, agent) : null;
    const freshExcludedBinding = options.resuming === false && !control && !freshPausedBinding
      && !!boundAccount && !options.accountId && options.exclude?.has(boundAccount.id) === true;
    const freshBlockedBinding = !freshPausedBinding
      && (freshBlockReason !== null || freshExcludedBinding || boundFreshUnusable(boundAccount));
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
      const known = info ?? state.cache.get(keyOf(provider, a.id));
      const usage = providerGroupMemberUsageState(
        info?.usage ?? {},
        provider === 'openai' ? (evaluation ? evaluationModel : model?.replace(/^chatgpt\//, '')) : model,
        now,
        provider === 'openai' ? 'codex' : 'claude-code',
      );
      const loggingIn = [...state.logins].some(
        ([key, login]) => key.startsWith(provider + ':') && login.accountId === a.id,
      );
      const cooling = !control && info?.auth.authenticated && (!binding || rebind) && distinctAccounts >= 2
        ? accountCooling(state, provider, a.id, evaluation ? evaluationModel : model) : undefined;
      const accountReady = !loggingIn && info?.auth.authenticated === true
        && !(options.userSettingsLoaded === false && settingsTokenWithoutLogin(info.auth))
        && (!createdImage || (info.codexImageAuth === true && !info.unavailable));
      const missingModel = accountReady && needsModelMembership && !codexAccountSupportsModel(state, a.id, evaluation ? evaluationModel : model);
      const baseAdmissible = accountReady && !missingModel
        && (control || !imported || legacyCodexAccountCanRun(imported, createdImage ? subscriptionImageModelId(imported) : model, {
          remote: options.remote === true, ownComputer: options.ownComputer === true,
          newRoute: (!binding || rebind) && !options.resuming,
        }) === true);
      const authCooled = cooling !== undefined
        && accountProfilePeers(state, provider, a.id).some(peer => (state.authCoolingUntil.get(keyOf(provider, peer)) ?? 0) > now);
      const accountLimitCooled = cooling !== undefined
        && accountProfilePeers(state, provider, a.id).some(peer => {
          const scopes = state.quotaCooling.get(keyOf(provider, peer));
          return (scopes?.[ACCOUNT_LIMIT_COOLING_SCOPE] ?? 0) > now
            || (scopes?.[''] ?? 0) > now + PROVIDER_GROUP_FAILURE_COOLDOWN_MS;
        });
      const planQuotaCooling = provider === 'openai' && !control && !a.paused && baseAdmissible
        && !usage.limited && cooling !== undefined && !cooling.modelLimited && !authCooled && !accountLimitCooled;
      const overloadHold = !control && planQuotaOnly && baseAdmissible && (!binding || rebind) && distinctAccounts >= 2
        && accountOverloadProbation(state, provider, a.id, model);
      const reservePercent = options.reservePercent ?? 0;
      const belowReserve = reservePercent > 0 && (usage.limited
        || (usage.minWindowLeft != null && usage.minWindowLeft <= reservePercent));
      return {
        ...a,
        cooling,
        planQuotaCooling,
        belowReserve,
        missingModel,
        isApiKey: false,
        paused: control ? false : a.paused,
        key: a.id,
        accountKey: known?.auth.authenticated && !known.unavailable ? known.accountKey : undefined,
        loggingIn,
        auth: info?.auth,
        unavailable: info?.unavailable,
        usage,
        usable: baseAdmissible && (control || (!belowReserve && (!usage.limited
          || (provider === 'openai' && credits)) && !cooling && !overloadHold)),
        running: state.running.get(keyOf(provider, a.id))?.size ?? 0,
        limit: control ? Number.POSITIVE_INFINITY : effectiveConcurrencyLimit(a),
        urgency: usage.urgency,
        fiveHourTight: usage.fiveHourTight,
        fiveHourLeft: usage.fiveHourLeft,
        ...(usage.minWindowLeft !== undefined ? { minWindowLeft: usage.minWindowLeft } : {}),
        headroom: usage.headroom,
      };
    });
    };
    if (binding && options.accountId && binding.accountId !== options.accountId)
      throw new Error('The task subscription account changed');
    const rebinding = freshPausedBinding || freshBlockedBinding;
    let pinned = (rebinding ? undefined : binding?.accountId) ?? options.accountId;
    const exclude = freshBlockedBinding
      ? new Set([...(options.exclude ?? []), boundAccount!.id])
      : options.exclude;
    const candidateOptions = { lastPicked: state.lastPicked.get(selectionProvider), exclude };
    const strategy = providerStrategy(selectionProvider, provider, latest);
    const weightCounters = state.weightCounters.get(selectionProvider);
    let members = buildMembers(rebinding, pinned !== undefined && !options.excludeCreditsFallback && !evaluation);
    const groupCandidates = (entries: typeof members) => ({ ...accountCandidates(state, provider, entries, candidateOptions),
      keepUnknownQuota: options.includeApiKeys === true && provider === 'openai' && apiKeyPoolMembers(selectionProvider).length > 0 });
    let grouped = groupCandidates(members);
    const planQuotaProtected = routeMembersFull(grouped.candidates.filter(m => !m.isApiKey), grouped)
      || members.some(m => m.planQuotaCooling);
    if (provider === 'openai' && !control && pinned === undefined
      && !planQuotaProtected
      && routeSchedulingCandidates(grouped.candidates, strategy, grouped).length === 0) {
      const creditMembers = buildMembers(rebinding, true);
      const creditGroup = groupCandidates(creditMembers);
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
      const result = summarizePoolScheduling({ candidates: grouped.candidates, strategy, grouped, weightCounters,
        pinned: !!pinned, reservePercent: options.reservePercent, pending: pendingReads.size > 0,
        defaultAccountBound: () => defaultAccountBound(provider) });
      if (result.wait) return null;
      if (result.summary) options.reportScheduling(result.summary);
      return { scheduling: true as const };
    }
    const picked = pinned === undefined ? pickRouteMember(grouped.candidates, strategy, { ...grouped, weightCounters }) : null;
    weightStep = picked?.weightStep;
    let choice = pinned ?? picked?.key ?? null;
    if (!choice && pendingReads.size) return null;
    if (freshBlockedBinding && !freshExcludedBinding && !choice) {
      members = buildMembers(false, true);
      pinned = boundAccount!.id;
      choice = pinned;
    }
    const selected = choice;
    const member = members.find((a) => a.id === selected);
    const capacity = selected && grouped.candidates.find(a => accountProfilePeers(state, provider, selected).includes(a.id));
    const reserved = pending && pending.accountId === selected && state.running.get(keyOf(provider, pending.accountId))?.has(pending.token) ? 1 : 0;
    if (evaluation) {
      const latestConfig = latest.accounts.find(a => a.id === selected);
      if (!member || !capacity || !latestConfig
        || disconnectedFor(latest, provider, selected)
        || (selected === 'default' && !defaultAccountBound(provider))) {
        throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Evaluation account is unavailable');
      }
      if (latestConfig.paused) {
        throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Evaluation account is paused');
      }
      if (member.loggingIn) {
        throw new Error('[SUBSCRIPTION_ACCOUNT_SIGNING_IN] The task subscription account is signing in');
      }
      if (member.unavailable) {
        throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Evaluation account is unavailable');
      }
      if (!member.auth?.authenticated) {
        throw new Error(member.auth?.errorReason === 'account_mismatch'
          ? '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Evaluation account changed'
          : '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The task subscription account requires login');
      }
      if (state.invalidated.has(keyOf(provider, selected))) {
        throw new Error('[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The task subscription account requires login');
      }
      if (accountProviderId(provider, selected) !== providerId
        || !('accountKey' in member) || member.accountKey !== options.evaluationIdentity
        || !evaluationTokenGuard?.()) {
        throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Evaluation account changed');
      }
      if (usageQuotaExhausted(member.usage)) {
        throw new Error('[SUBSCRIPTION_ACCOUNT_LIMITED] Evaluation account quota is exhausted');
      }
      if ('belowReserve' in member && member.belowReserve) {
        throw new Error('[SUBSCRIPTION_ACCOUNT_LIMITED] Evaluation account is below reserve');
      }
      if (member.cooling || evaluationAccountCooling(state, selected, evaluationModel)) {
        throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Evaluation account is cooling');
      }
      if (capacity.running >= capacity.limit) throw new Error(SUBSCRIPTION_ACCOUNTS_FULL_ERROR);
      if (!member.usable) {
        throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Evaluation account cannot be used for this request');
      }
    }
    if (pending && capacity && capacity.running - reserved >= capacity.limit)
      throw new Error(SUBSCRIPTION_ACCOUNTS_FULL_ERROR);
    if (!selected && !pinned && routeMembersFull(grouped.candidates, grouped))
      throw new Error(SUBSCRIPTION_ACCOUNTS_FULL_ERROR);
    if (retryIdentity && member?.auth?.authenticated && !member.unavailable
      && (state.cache.get(keyOf(provider, member.id))?.accountKey !== retryIdentity.accountKey || !retryCredentialCurrent?.())) {
      throw codexAccountReadRetryIdentityChanged();
    }
    if (!selected || !member || !member.usable || (!control && member.paused)) {
      const reserveCandidates = member ? [member] : members.filter(a => !a.paused && !grouped.exclude.has(a.id));
      if (!control && reserveCandidates.some(a => 'belowReserve' in a && a.belowReserve)) {
        throw new Error('[MODEL_SELECTION_UNAVAILABLE] Route unavailable: {"name":"","reasons":["belowReserve"]}');
      }
      if (needsModelMembership && options.agent === 'pi' && options.resuming === false && !options.dryRun
        && isPiSubscriptionModelId(model)
        && reserveCandidates.length && reserveCandidates.every(a => {
          if (!('missingModel' in a) || !a.missingModel || a.paused || a.unavailable) return false;
          const catalog = state.codexModels.get(a.id);
          const info = state.cache.get(keyOf(provider, a.id));
          return info && catalog?.confirmedAt !== undefined && catalog.models.length > 0
            && sameCodexModelAccount(catalog, info);
        })) {
        throw new Error(`Model '${model}' is unavailable in the current Pi catalog.`);
      }
      if (provider === 'openai' && agent === 'codex' && !control && !options.remote && !options.dryRun && !options.capability) {
        const candidates = pinned ? members.filter(a => a.id === pinned)
          : members.filter(a => !a.paused && !grouped.exclude.has(a.id));
        const deadlines = candidates.map(a => {
          const cached = state.cache.get(keyOf(provider, a.id));
          return !a.paused && !a.loggingIn && a.unavailable && cached?.retryDelayMs
            ? cached.at + cached.retryDelayMs : undefined;
        });
        if (deadlines.length && deadlines.every((at): at is number => at !== undefined)) {
          const retryAt = Math.min(...deadlines);
          if (!options.resuming) throw new CodexAccountReadDeferred(retryAt);
          const nativeKey = keys.find(key => key.startsWith('native:'));
          const accountKey = pinned ? state.cache.get(keyOf(provider, pinned))?.lastConfirmed?.accountKey : undefined;
          const identity = retryIdentity ?? (pinned && nativeKey && accountKey
            ? { owner: state.owner, providerId: ref.providerId, accountId: pinned, nativeKey, accountKey }
            : undefined);
          throw new CodexAccountReadDeferred(identity ? retryAt : undefined, identity);
        }
      }
      if (!pinned) {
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
      if (!member || member.unavailable || !member.auth || member.auth.errorReason === 'codex_provider_managed_auth') {
        if (!member || (member.unavailable && !member.isApiKey)) {
          log.warn('subscription account admission failed', { reason: !member ? 'not-in-target-pool' : 'account-read-failed' });
        }
        throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
      }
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
    if (!evaluation) state.lastPicked.set(selectionProvider, selected);
    if (!evaluation && weightStep?.pickedKey === selected)
      state.weightCounters.set(selectionProvider, applyRouteWeightStep(state.weightCounters.get(selectionProvider), weightStep));
    changed(provider, undefined, 'load');
  }
  const liveCodexAccountKey = provider === 'openai' && !api && agent === 'codex' && !control
    && !options.remote && options.resuming && pinnedTarget === selected
    ? snapshots.get(selected)?.accountKey : undefined;
  let released = false;
  let handedOff = false;
  let currentModel = model;
  const assertRetryCredential = (accountKey: string, credentialCurrent: (() => boolean) | undefined) => {
    const cached = state.cache.get(key);
    if (released || !cached?.auth.authenticated || cached.unavailable || cached.accountKey !== accountKey
      || !credentialCurrent?.()) throw codexAccountReadRetryIdentityChanged();
  };
  const assertCurrent = (targetModel = currentModel, modelSwitch = false) => {
    assertOwner(state);
    const current = readPool(provider);
    if (evaluation) {
      const cached = state.cache.get(key);
      if (!current || disconnectedFor(current, provider, selected)
        || (selected === 'default' && !defaultAccountBound(provider))) {
        throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Evaluation account is unavailable');
      }
      const currentAccount = current.accounts.find(a => a.id === selected);
      if (!currentAccount) {
        throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Evaluation account is unavailable');
      }
      if (currentAccount.paused) {
        throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Evaluation account is paused');
      }
      if ([...state.logins].some(([loginKey, login]) => loginKey.startsWith(provider + ':') && login.accountId === selected)) {
        throw new Error('[SUBSCRIPTION_ACCOUNT_SIGNING_IN] The task subscription account is signing in');
      }
      if (cached?.unavailable) {
        throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Evaluation account is unavailable');
      }
      if (!cached?.auth.authenticated) {
        throw new Error(cached?.auth.errorReason === 'account_mismatch'
          ? '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Evaluation account changed'
          : '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The task subscription account requires login');
      }
      if (state.invalidated.has(key)) {
        throw new Error('[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The task subscription account requires login');
      }
      if (accountProviderId(provider, selected) !== providerId
        || cached.accountKey !== options.evaluationIdentity) {
        throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Evaluation account changed');
      }
    }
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
  const accountConfigDir = api ? undefined : directoryFor(provider, selected);
  let accountHistoryDir = accountConfigDir
    ? isolatedCodexHistoryDir(provider, selected, accountConfigDir)
    : undefined;
  if (accountHistoryDir && accountConfigDir) {
    const fileBackedStore = isFileBackedCodexCredentialStore(accountConfigDir);
    const bridged = fileBackedStore
      ? await readNativeCodexTokens(accountConfigDir)
          .then((tokens) => {
            if (!tokens.canDispatch()) return false;
            const accountEntry = readPool(provider)?.accounts.find((a) => a.id === selected);
            const linked = accountEntry?.linkedLogin;
            if (linked?.accountKey
              && codexAccountDisplayKey(linked.identity, tokens.chatgptAccountId) !== linked.accountKey) {
              return false;
            }
            const probedIdentity = (
              state.cache.get(key)?.auth.identity
              ?? linked?.identity
              ?? accountEntry?.lastConfirmedIdentity
            )?.trim().toLowerCase();
            if (probedIdentity && tokens.identity && tokens.identity.trim().toLowerCase() !== probedIdentity) {
              return false;
            }
            return true;
          })
          .catch(() => false)
      : false;
    try {
      assertCurrent();
    } catch (error) {
      if (!control) {
        active.delete(token);
        changed(provider, undefined, 'load');
      }
      throw error;
    }
    if (!bridged) accountHistoryDir = undefined;
  }
  const assertDispatchable = (dispatchModel?: string) => {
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
    if (evaluation) {
      const targetModel = normalizeEvaluationModel(requestedModel ?? currentModel);
      if (!evaluationTokenGuard?.()) {
        throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Evaluation account changed');
      }
      if (evaluationAccountCooling(state, selected, targetModel)) {
        throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Evaluation account is cooling');
      }
      const cached = state.cache.get(key);
      const usage = providerGroupMemberUsageState(cached?.usage ?? {}, targetModel, Date.now(), 'codex');
      if (usageQuotaExhausted(usage)) {
        throw new Error('[SUBSCRIPTION_ACCOUNT_LIMITED] Evaluation account quota is exhausted');
      }
      const reservePercent = options.reservePercent ?? 0;
      if (reservePercent > 0 && usage.minWindowLeft != null && usage.minWindowLeft <= reservePercent) {
        throw new Error('[SUBSCRIPTION_ACCOUNT_LIMITED] Evaluation account is below reserve');
      }
    }
  };
  const revalidateLiveCodexAccount = async (accountKey: string) => {
    const assertBindingCurrent = () => {
      assertDispatchable();
      if (released || directoryFor(provider, selected) !== accountConfigDir || keys.some(key => {
        const binding = readAccountBinding(key, provider);
        return binding?.accountId !== selected || (binding.via ?? provider) !== ref.providerId;
      })) throw codexAccountReadRetryIdentityChanged();
    };
    assertBindingCurrent();
    const credentialCurrent = await readRetryCredentialGuard(selected, accountKey);
    return () => {
      assertBindingCurrent();
      assertRetryCredential(accountKey, credentialCurrent);
    };
  };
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
    assertDispatchable,
    ...(retryIdentity ? {
      assertCodexAccountReadRetryStartup: () => {
        const credentialCurrent = retryCredentialCurrent;
        retryCredentialCurrent = undefined;
        assertDispatchable();
        assertRetryCredential(retryIdentity.accountKey, credentialCurrent);
      },
    } : {}),
    ...(liveCodexAccountKey ? {
      revalidateCodexAccountReadRetry: async (identity: CodexAccountReadRetryIdentity) => {
        if (identity.owner !== state.owner || identity.providerId !== ref.providerId || identity.accountId !== selected
          || identity.accountKey !== liveCodexAccountKey || !keys.includes(identity.nativeKey)) {
          throw codexAccountReadRetryIdentityChanged();
        }
        const assertLive = await revalidateLiveCodexAccount(identity.accountKey);
        assertLive();
        return assertLive;
      },
    } : {}),
    accountId: selected,
    pinned: pinned !== undefined,
    observeFailure(error, failedModel, phase) {
      try { assertCurrent(); } catch { return false; }
      const signals = providerGroupFailureSignals(error);
      const decision = decideProviderGroupFailure(signals, phase);
      if (decision.action !== 'switch') return false;
      if (api) return decision.cause === 'auth' || decision.cause === 'usage-limit' || decision.cause === 'overload';
      if (!decision.cool) return true;
      const now = Date.now();
      const usageLimit = decision.cause === 'usage-limit';
      const paymentRequired = usageLimit && (
        readProviderBillingCode(signals.errorStatus, signals.message ?? '') === 'payment_required'
        || hasExplicitPaymentRequiredText(signals.message ?? '')
      );
      const resetAt = usageLimit
        ? readTurnUsageResetAt(signals, now) ?? readProviderInsufficientQuotaResetAt(signals.message, signals.errorStatus, now)
        : null;
      const scope = usageLimit && !paymentRequired
        ? coolingScope(provider === 'openai' ? failedModel?.replace(/^chatgpt\//, '') : failedModel)
        : '';
      const scopes = currentCooling(state.quotaCooling.get(key), now);
      const hasExplicitReset = usageLimit && resetAt !== null && resetAt > now;
      const until = !usageLimit
        ? now + PROVIDER_GROUP_FAILURE_COOLDOWN_MS
        : hasExplicitReset ? resetAt : now + PROVIDER_GROUP_DEFAULT_COOLDOWN_MS;
      const previous = scopes[scope] ?? 0;
      delete scopes[scope];
      scopes[scope] = Math.max(previous, until);
      if (usageLimit && scope === '') {
        const previousAccountLimit = scopes[ACCOUNT_LIMIT_COOLING_SCOPE] ?? 0;
        delete scopes[ACCOUNT_LIMIT_COOLING_SCOPE];
        scopes[ACCOUNT_LIMIT_COOLING_SCOPE] = Math.max(previousAccountLimit, until);
      }
      const trimmed = Object.fromEntries(Object.entries(scopes).slice(-PROVIDER_GROUP_COOLING_SCOPE_CAP));
      state.quotaCooling.set(key, trimmed);
      const prevMeta = state.quotaCoolingMeta.get(key) ?? {};
      const nextMeta: Record<string, CoolingScopeMeta> = {};
      const peerUsages = accountProfilePeers(state, provider, selected)
        .map(peerId => state.cache.get(keyOf(provider, peerId))?.usage);
      const cachedProvenance = coolingScopeProvenanceForUsages(provider, scope, peerUsages, now);
      for (const keptScope of Object.keys(trimmed)) {
        if (keptScope === scope) {
          const previousExplicit = prevMeta[keptScope]?.explicitReset
            ?? previous > state.quotaCoolingLoadedAt + PROVIDER_GROUP_DEFAULT_COOLDOWN_MS;
          const dedicatedBucket = cachedProvenance.dedicatedBucket ?? prevMeta[keptScope]?.dedicatedBucket;
          const requiresScopedWindow = cachedProvenance.requiresScopedWindow || prevMeta[keptScope]?.requiresScopedWindow;
          nextMeta[keptScope] = {
            recordedAt: now,
            explicitReset: until > previous
              ? hasExplicitReset
              : until === previous
                ? hasExplicitReset || previousExplicit
                : previousExplicit,
            ...(dedicatedBucket ? { dedicatedBucket } : {}),
            ...(requiresScopedWindow ? { requiresScopedWindow: true } : {}),
          };
        } else if (prevMeta[keptScope] !== undefined) {
          nextMeta[keptScope] = prevMeta[keptScope];
        }
      }
      if (Object.keys(nextMeta).length > 0) state.quotaCoolingMeta.set(key, nextMeta);
      else state.quotaCoolingMeta.delete(key);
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
      configDir: accountConfigDir!,
      ...(accountHistoryDir ? { historyDir: accountHistoryDir } : {}),
      defaultProfile: selected === 'default',
      assertCurrent,
      readState: async () => {
        assertCurrent();
        const result = await snapshot(state, provider, selected, evaluation, false, 'known');
        assertCurrent();
        if (result.unavailable)
          throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
        if (evaluation) {
          if (!result.auth.authenticated && result.auth.errorReason === 'account_mismatch')
            throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Evaluation account changed');
          if (result.auth.authenticated) {
            if (result.accountKey !== options.evaluationIdentity)
              throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Evaluation account changed');
            await verifyEvaluationDiskTokens(selected);
          }
        }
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
            readCodexModelEfforts: (modelId: string) => {
              if (!isCurrentRuntime(state)) return undefined;
              return codexAccountModel(state, selected, modelId)?.discoveredMetadata?.efforts;
            },
            readCodexTokens: async (refresh?: boolean) => {
              assertCurrent();
              const dir = directoryFor(provider, selected);
              if (evaluation) {
                assertDispatchable();
                if (refresh) await verifyEvaluationDiskTokens(selected);
              }
              const tokens = await readNativeCodexTokens(dir, refresh);
              assertCurrent();
              const linked = readPool(provider)?.accounts.find(account => account.id === selected)?.linkedLogin;
              if (linked && codexAccountDisplayKey(linked.identity, tokens.chatgptAccountId) !== linked.accountKey)
                throw new Error('Subscription account changed');
              if (evaluation) {
                if (!evaluationTokensMatch(tokens, options.evaluationIdentity!) || !tokens.canDispatch()) {
                  throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Evaluation account changed');
                }
                evaluationTokenGuard = tokens.canDispatch;
                assertDispatchable();
              }
              return {
                ...tokens,
                canDispatch: () => {
                  try {
                    if (evaluation) {
                      assertDispatchable();
                    } else {
                      assertCurrent();
                      if (readPool(provider)?.accounts.find(a => a.id === selected)?.paused) return false;
                    }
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
    changeModel: async (nextModel, apply, handle) => {
      let assertReapplication: (() => void) | undefined;
      if (provider === 'openai' && !api && !control && !readLegacyCodexProviderId(selected)) {
        await snapshot(state, provider, selected);
        await refreshSubscriptionPoolCodexModels(false, undefined, new Set([selected]));
        if (!codexAccountSupportsModel(state, selected, nextModel)) {
          const catalog = state.codexModels.get(selected);
          const localResume = agent === 'codex' && !options.remote && options.resuming && ref.providerId === 'openai';
          if (!localResume || !catalog?.unreachable || catalog.confirmedAt !== undefined)
            throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account does not offer this model');
          const sameLiveModel = () => currentModel === nextModel && handle?.model === nextModel
            && keys.includes(`native:${handle.id}`);
          if (!liveCodexAccountKey || binding?.accountId !== selected || (binding.via ?? provider) !== ref.providerId
            || !keys.some(id => id.startsWith('task:')) || !sameLiveModel())
            throw new CodexAccountReadDeferred(undefined);
          const assertLive = await revalidateLiveCodexAccount(liveCodexAccountKey);
          assertReapplication = () => {
            assertLive();
            if (catalog.accountKey !== liveCodexAccountKey || state.invalidated.has(key)
              || accountProviderId(provider, selected) !== ref.providerId) throw codexAccountReadRetryIdentityChanged();
            if (!sameLiveModel() || (state.codexModels.get(selected) !== catalog && !codexAccountSupportsModel(state, selected, nextModel)))
              throw new CodexAccountReadDeferred(undefined);
            const cooling = accountCooling(state, provider, selected, nextModel);
            const usage = providerGroupMemberUsageState(state.cache.get(key)?.usage ?? {}, nextModel, Date.now(), 'codex');
            if (cooling?.modelLimited || usage.limited)
              throw new Error('[SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset');
            if (cooling) throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
          };
          assertReapplication();
        }
      }
      assertCurrent(nextModel, true);
      const previous = currentModel;
      currentModel = nextModel;
      try {
        await apply();
        assertReapplication?.();
      } catch (error) {
        currentModel = previous;
        throw error;
      }
      assertCurrent();
    },
    bind: async (ids, beforeWrite) => {
      assertCurrent();
      await writeAccountBindings(ids, provider, selected, ref.providerId, boundFork || beforeWrite ? () => {
        assertCurrent();
        beforeWrite?.();
      } : undefined);
      assertCurrent();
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
  options?: { staleWhileRevalidate?: boolean },
): Promise<SubscriptionPoolView> {
  if (command.action === 'accept-sign-in') throw new Error('Account not found');
  const state = currentRuntime();
  assertOwner(state);
  const ref = resolveSubscriptionPoolProvider(command.providerId);
  if (!ref) throw new Error('Unknown subscription provider');
  const provider = ref.kind;
  const owned = ref.providerId;
  if (command.action === 'read') {
    const forceRefresh = command.forceRefresh === true;
    const swr = options?.staleWhileRevalidate === true && !forceRefresh;
    return readSubscriptionPool(
      owned,
      false,
      command.taskId,
      undefined,
      forceRefresh || swr ? { forceRefresh, staleWhileRevalidate: swr } : undefined,
    );
  }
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
    if (provider === 'openai' && command.paused !== undefined) {
      if (command.paused) revokeOpenAiAccounts(state.owner, managed);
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
    if (provider === 'openai') revokeOpenAiAccounts(state.owner, managed);
    for (const removedId of managed) clearSlotCapacity(provider, removedId, 'account-removed');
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
      state.quotaCoolingMeta.delete(keyOf(provider, id));
      state.authCoolingUntil.delete(keyOf(provider, id));
      state.overloadProbation.delete(keyOf(provider, id));
      await clearSubscriptionAccountCooling(provider, id);
    }
    await syncCreatedSubscriptionProviderDefaultName(state, provider, owned);
    assertOwner(state);
  } else {
    const initial = readPool(provider);
    const adding = command.action === 'add' || command.action === 'connect' || command.action === 'create';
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
          if (!empty || !firstAuth || firstAuth.errorReason || firstAuth.identity)
            accountId = `cindy-${accountOwnerPrefix()}-${randomUUID()}`;
        } else attachDetectedDefault = true;
        state.logins.set(key, { abort, accountId });
        if (state.running.get(keyOf(provider, accountId))?.size)
          throw new Error('Account is in use');
      }
      if (command.action === 'create') {
        createdProviderId = await createSubscriptionProvider(
          provider, accountId, providerBrandName(provider), () => randomUUID().replaceAll('-', '').slice(0, 8),
        );
        assertOwner(state);
      } else if (adding) {
        if (accountId === 'default' && initial?.accounts.some(account => account.id === 'default')
          && accountProviderId(provider, accountId) !== owned) throw new Error('Account already belongs to another provider');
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
      if (isCindyCreatedDir && currentAccount && !currentAccount.linkedLogin) {
        await hardenLocalCredentialDirectory(directory, { writeMarkers: false });
      } else {
        await mkdir(directory, { recursive: true, mode: 0o700 });
      }
      assertOwner(state);
      if (abort.signal.aborted) throw new Error('login_cancelled');
      const legacy = accountId === 'default' && legacyCodexDefault(provider);
      const renewClaude = provider === 'anthropic' && command.action === 'login';
      const renewCodex = provider === 'openai' && command.action === 'login' && isFileBackedCodexCredentialStore(directory);
      const currentAuth =
        (adding && accountId === 'default') || (provider === 'openai' && !legacy) || renewClaude
          ? await (legacy
              ? readLegacyCodexAccount()
              : readNativeAccount(provider, directory)
          ).catch((error: unknown) => {
            if (isAccountServiceUnreachable(error) && !(adding && accountId === 'default') && !renewClaude)
              return undefined;
            throw error;
          })
          : undefined;
      assertOwner(state);
      if (abort.signal.aborted) throw new Error('login_cancelled');
      if (currentAuth?.errorReason === 'codex_provider_managed_auth')
        throw new Error('codex_provider_managed_auth');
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
        else if (renewCodex) await loginNativeAccount(provider, directory, abort.signal, { renew: true });
        else await loginNativeAccount(provider, directory, abort.signal);
      }
      assertOwner(state);
      if (abort.signal.aborted) throw new Error('login_cancelled');
      if (accountId === 'default' && !legacyCodexDefault(provider))
        bindNativeProviderAuth(provider, { sharedSystem: true });
      await state.flights.get(keyOf(provider, accountId))?.promise.catch(() => {});
      assertOwner(state);
      state.cache.delete(keyOf(provider, accountId));
      if (provider === 'anthropic') state.claudeUsageThrottle.delete(keyOf(provider, accountId));
      previousInvalidation = state.invalidated.get(keyOf(provider, accountId));
      state.invalidated.delete(keyOf(provider, accountId));
      const verified = await snapshot(state, provider, accountId, true, true);
      assertOwner(state);
      if (abort.signal.aborted) throw new Error('login_cancelled');
      if (verified.unavailable)
        throw verified.unreachable && (!verified.codexErrorReason || verified.codexErrorReason === 'codex_unreachable')
          ? new AccountServiceUnreachableError('Sign-in could not be confirmed')
          : new Error(verified.codexErrorReason ?? '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
      if (verified.auth.errorReason === 'account_mismatch' || verified.auth.errorReason === 'codex_auth_mode_apikey')
        throw new Error(verified.auth.errorReason);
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
      if (accountProviderId(provider, accountId) === provider)
        await updatePool(provider, (pool) => ({ ...pool, disconnected: false }));
      assertOwner(state);
      await clearSubscriptionAccountCooling(provider, accountId);
      assertOwner(state);
      state.quotaCooling.delete(keyOf(provider, accountId));
      state.quotaCoolingMeta.delete(keyOf(provider, accountId));
      state.authCoolingUntil.delete(keyOf(provider, accountId));
      state.overloadProbation.delete(keyOf(provider, accountId));
      if (createdProviderId && verified.auth.identity?.trim()) {
        await renameCreatedSubscriptionProvider(createdProviderId,
          `${providerBrandName(provider)} · ${verified.auth.identity.trim()}`);
        assertOwner(state);
      } else if (!createdProviderId) {
        await syncCreatedSubscriptionProviderDefaultName(state, provider, owned);
        assertOwner(state);
      }
    } catch (error) {
      await state.flights.get(keyOf(provider, accountId))?.promise.catch(() => {});
      state.cache.delete(keyOf(provider, accountId));
      if (previousInvalidation && state.owner === activeOwnerScopeKey()
        && !state.invalidated.has(keyOf(provider, accountId)))
        state.invalidated.set(keyOf(provider, accountId), previousInvalidation);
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
    if (provider === 'anthropic') state.claudeUsageThrottle.delete(key);
    state.claudeModels.delete(accountId);
  };
  if (command.action === 'token-remove') {
    bumpTokenEpoch();
    await removeNativeLongLivedToken(directory);
    assertOwner(state);
    bumpTokenEpoch();
    await reread();
    await snapshot(state, provider, accountId, true, true);
    return;
  }
  if (process.platform === 'win32' && accountId === 'default') throw new Error('token_unsupported');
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
    const signedIn = before.auth.authenticated || before.auth.errorReason === 'token_account_mismatch';
    if (!signedIn || !before.auth.identity?.trim()
      || (before.auth.longLivedToken && before.auth.longLivedToken.storedLogin !== true))
      throw new Error('not_signed_in');
    await createNativeLongLivedToken(directory, abort.signal);
    assertOwner(state);
    bumpTokenEpoch();
    await updatePool(provider, (pool) => {
      assertOwner(state);
      return { ...pool, accounts: pool.accounts.map((account) => account.id === accountId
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

function providerBrandName(kind: SubscriptionProvider): string {
  return subscriptionBrandName(kind);
}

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

async function changeAccountPlacement(
  state: OwnerRuntime,
  ref: SubscriptionPoolProviderRef,
  command: Extract<SubscriptionAccountCommand, { action: 'place' | 'merge' | 'remove-provider' }>,
  managed: ReadonlySet<string>,
  assertCanMerge?: () => void,
): Promise<void> {
  const kind = ref.kind;
  const destination = (providerId: string) => {
    const target = resolveSubscriptionPoolProvider(providerId);
    if (!target || target.kind !== kind) throw new Error('Unknown subscription provider');
    return target.providerId;
  };
  let pool = readPool(kind);
  if (!pool && command.action === 'place' && ref.providerId === kind
    && command.accountId === 'default' && defaultAccountBound(kind)) {
    if (command.target !== null) destination(command.target);
    await updatePool(kind, current => {
      assertOwner(state);
      return current;
    });
    assertOwner(state);
    pool = readPool(kind);
  }
  if (!pool) throw new Error('Account not found');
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
    if (ref.providerId === kind) throw new Error('The built-in provider cannot be merged into another provider');
    if (assertCanMerge && (accounts.length !== 1 || accounts[0]?.id !== ref.ownAccount))
      throw new Error('Subscription upgrade repair no longer applies');
    await placeSubscriptionAccount(kind, accounts.map(account => account.id), target, assertCanMerge);
    assertOwner(state);
    await syncCreatedSubscriptionProviderDefaultName(state, kind, target);
    assertOwner(state);
    return;
  }
  if (!ref.created) throw new Error('Only providers created for subscription accounts can be deleted here');
  const members = [...accounts, ...(kind === 'openai' ? apiKeyPoolMembers(ref.providerId) : [])];
  if (members.some((account) => state.running.get(keyOf(kind, account.id))?.size)) throw new Error('Account is in use');
  await detachApiKeyMembersOfRemovedProviders(providerId => providerId === ref.providerId, () => assertOwner(state));
  assertOwner(state);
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
    state.quotaCoolingMeta.delete(keyOf(kind, id));
    state.authCoolingUntil.delete(keyOf(kind, id));
    state.overloadProbation.delete(keyOf(kind, id));
    await clearSubscriptionAccountCooling(kind, id);
  }
  assertOwner(state);
  await deleteCreatedSubscriptionProvider(ref.providerId);
}
